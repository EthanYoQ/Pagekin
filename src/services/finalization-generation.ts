import { ipc } from './ipc-client'
import { ignoreFailure } from '../shared/ignore-failure'
import type { ProjectSessionContext } from '../shared/ipc-channels'
import {
  characterContractFailure,
  hasReusableFinalizationCandidate,
  latestFinalizationCandidate,
  refreshRetryRunId,
  type FinalizationGenerationSlot,
  type FinalizationGenerationRecovery,
} from '../shared/finalization-generation'
import type { FinalizedCharacterContext } from '../shared/finalized-continuity'
import { FINALIZATION_CONTENT_FILTERED, FINALIZATION_REQUEST_REJECTED } from '../shared/finalization-step-error'
import type { FinalizedCharacterArtifact } from '../shared/finalized-character-generation'
import type { MainGenerationRunHandle } from './generation/generation-runtime'
import { isNonRetryableGenerationFailure, isNonTransientProviderHttpStatus, isRootBudgetExhaustedFailure } from '../shared/generation-contract'
import { throwIfTerminalProviderFailure } from './generation/generation-harness'

export interface RunFinalizationGenerationOptions {
  session: ProjectSessionContext
  slot: FinalizationGenerationSlot
  modelId: () => string
  parentRootActionId?: string
  retryOf?: FinalizedCharacterArtifact
  retryRunId?: string
  refreshMode?: boolean
  allowPartialCommit?: boolean
  cancelled: () => boolean
  onHandle?: (handle: MainGenerationRunHandle, modelId: string) => void
}

function isCharacterContextSnapshot(value: unknown): value is FinalizedCharacterContext {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  const source = candidate.source
  return typeof candidate.content === 'string'
    && Array.isArray(candidate.characters)
    && (candidate.identityStatus === 'bound' || candidate.identityStatus === 'legacy')
    && Boolean(source)
    && typeof source === 'object'
    && typeof (source as Record<string, unknown>).chapterNumber === 'number'
}

function canReuseExistingModel(existing: FinalizationGenerationRecovery): boolean {
  if (existing.attemptCount <= 0) return false
  if (existing.view.status === 'cancelled' || existing.sourceStatus !== 'current') return false
  if (existing.view.ledger?.blockedCode) return false
  if (existing.latestAttempt?.inFlight) return true
  if (existing.view.budgetDiagnostics?.some(item => isRootBudgetExhaustedFailure(item.failureCode))) return false
  if (!hasReusableFinalizationCandidate(existing)) return false
  if (existing.context.slot.stepKey === 'character_cards') {
    const rawIdentity: unknown = existing.context.identity
    if (isCharacterContextSnapshot(rawIdentity)) {
      const latestCandidate = latestFinalizationCandidate(existing.view)
      if (!latestCandidate || characterContractFailure(latestCandidate.text, rawIdentity)) {
        return false
      }
    }
  }
  return true
}

export async function runFinalizationGeneration(options: RunFinalizationGenerationOptions) {
  const session = Object.freeze({ ...options.session })
  let cancellableHandle: MainGenerationRunHandle | null = null
  const cancelByRunId = new Map<string, Promise<unknown>>()
  const cancel = () => {
    if (!cancellableHandle) return undefined
    const targetHandle = cancellableHandle
    let pending = cancelByRunId.get(targetHandle.runId)
    if (!pending) {
      pending = ipc.invokeWithProjectSession(session, 'finalization-generation:cancel', { handle: targetHandle })
      cancelByRunId.set(targetHandle.runId, pending)
    }
    return pending
  }
  const validate = (value: FinalizationGenerationRecovery) => {
    const actual = value.context.slot
    if (value.view.handle.projectId !== session.projectId || actual.stepKey !== options.slot.stepKey
      || (['finalizationId', 'draftId', 'chapterNumber', 'contentHash'] as const).some(key => actual.source[key] !== options.slot.source[key])
      || value.effect && value.effect.stepKey !== options.slot.stepKey) throw new Error('FINALIZATION_GENERATION_IDENTITY_MISMATCH')
  }
  const timer = setInterval(() => {
    if (!options.cancelled()) return
    const targetHandle = cancellableHandle
    const pending = cancel()
    if (!pending || !targetHandle) return
    clearInterval(timer)
    void ignoreFailure(`Failed to cancel finalization generation for run ${targetHandle.runId}`, () => pending)
  }, 25)
  try {
    const existing = await ipc.invokeWithProjectSession(session, 'finalization-generation:read', { slot: options.slot })
    if (existing) validate(existing)
    if (!options.refreshMode && existing?.effect) return existing.effect
    if (options.cancelled()) throw new Error('GENERATION_WORKFLOW_CANCELLED')
    const retryRunId = options.retryRunId ?? (options.refreshMode ? refreshRetryRunId(existing) : undefined)
    const recovery = await ipc.invokeWithProjectSession(session, 'finalization-generation:begin', {
      slot: options.slot,
      modelId: options.refreshMode
        ? options.modelId()
        : !retryRunId && existing && canReuseExistingModel(existing)
          ? existing.modelId
          : options.modelId(),
      ...(options.parentRootActionId ? { parentRootActionId: options.parentRootActionId } : {}),
      ...(retryRunId ? { retryRunId } : {}),
      ...(options.refreshMode ? { refreshMode: true } : {}),
    })
    validate(recovery)
    if (!recovery.effect) {
      cancellableHandle = Object.freeze({ ...recovery.view.handle })
    }
    options.onHandle?.(recovery.view.handle, recovery.modelId)
    if (options.cancelled()) { await cancel(); throw new Error('GENERATION_WORKFLOW_CANCELLED') }
    if (recovery.effect) return recovery.effect
    if (recovery.sourceStatus !== 'current' || recovery.view.status === 'cancelled') throw new Error('FINALIZATION_GENERATION_SOURCE_CHANGED')
    const latestFailure = recovery.latestAttempt?.failureCode
    if (isNonRetryableGenerationFailure(latestFailure)) throw new Error(latestFailure)
    if (recovery.latestAttempt?.finishReason === 'content_filter') throw new Error(FINALIZATION_CONTENT_FILTERED)
    let candidates = recovery.view.candidates ?? recovery.view.artifacts
    let candidate = candidates.at(-1)
    const requested = options.retryOf
    const retryOf = requested && candidates.some(item => item.artifactId === requested.artifactId) ? requested : undefined
    let executed = false
    if (retryOf || !candidate || options.slot.stepKey === 'character_cards' && candidate.status === 'completed' && candidate.compositionEligible === true) {
      if (!candidate && recovery.attemptCount > 0) throw new Error('FINALIZATION_GENERATION_OUTCOME_UNKNOWN')
      const previous = recovery.view.handle
      executed = true
      const receipt = await ipc.invokeWithProjectSession(session, 'finalization-generation:execute', { handle: previous, ...(retryOf ? { retryOf } : {}) })
      if (receipt.run.handle.projectId !== previous.projectId || receipt.run.handle.rootActionId !== previous.rootActionId || receipt.run.handle.runId !== previous.runId) throw new Error('FINALIZATION_GENERATION_IDENTITY_MISMATCH')
      recovery.view = receipt.run
      if (options.cancelled()) { await cancel(); throw new Error('GENERATION_WORKFLOW_CANCELLED') }
      throwIfTerminalProviderFailure(receipt.outcome.receipt)
      if (isRootBudgetExhaustedFailure(receipt.outcome.receipt.failureCode)) throw new Error(receipt.outcome.receipt.failureCode)
      if (receipt.outcome.finishReason === 'content_filter') throw new Error(FINALIZATION_CONTENT_FILTERED)
      if (receipt.outcome.status !== 'completed' || receipt.outcome.finishReason !== 'stop') {
        throw new Error(
          isNonTransientProviderHttpStatus(receipt.outcome.receipt.diagnostics?.httpStatus)
            ? FINALIZATION_REQUEST_REJECTED
            : 'FINALIZATION_GENERATION_INCOMPLETE',
        )
      }
      candidates = receipt.run.candidates ?? receipt.run.artifacts
      const reference = receipt.outcome.receipt.visibleArtifact
      candidate = candidates.find(item => item.artifactId === reference.artifactId && item.revision === reference.revision && item.textHash === reference.textHash)
    }
    if (!candidate || candidate.status !== 'completed' || candidate.compositionEligible !== true) {
      throw new Error(executed || candidate?.status === 'completed' ? 'FINALIZATION_GENERATION_RESULT_UNUSABLE' : 'FINALIZATION_GENERATION_ARTIFACT_REQUIRED')
    }
    return await ipc.invokeWithProjectSession(session, 'finalization-generation:commit', {
      handle: recovery.view.handle,
      artifact: { artifactId: candidate.artifactId, revision: candidate.revision, textHash: candidate.textHash },
      ...(options.allowPartialCommit ? { allowPartialCommit: true } : {}),
    })
  } finally {
    clearInterval(timer)
    await Promise.all([...cancelByRunId.values()])
  }
}
