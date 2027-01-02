import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { ignoreFailureSync } from '../../src/shared/ignore-failure'
import { rootBudgetExhausted } from '../../src/shared/generation-contract'
import {
  characterContractFailure,
  hasReusableFinalizationCandidate,
  type FinalizationGenerationChannels,
  type FinalizationGenerationContext,
  type FinalizationGenerationEffect,
  type FinalizationGenerationRefreshAttempt,
  type FinalizationGenerationRunSnapshot,
  type FinalizationGenerationSlot,
} from '../../src/shared/finalization-generation'
import {
  FINALIZATION_CONTENT_FILTERED,
  POST_PROCESS_INTERRUPTED,
  describeFinalizedCharacterRejectionReason,
} from '../../src/shared/finalization-step-error'
import {
  finalizedCharacterRepairProposalId,
  truncateFinalizedCharacterRepairExcerpt,
  type FinalizedCharacterPartialRepairSummary,
  type FinalizedCharacterRepairFailedItem,
} from '../../src/shared/finalization-character-repair'
import type { FinalizedCharacterArtifact } from '../../src/shared/finalized-character-generation'
import {
  parseFinalizedCharacterStateResponse,
  type FinalizedCharacterRejectedItem,
  type FinalizedSourceIdentity,
} from '../../src/shared/finalized-continuity'
import { characterRosterIdentityKey } from '../../src/shared/character-roster'
import type { MainGenerationRunHandle, MainGenerationRunView } from '../../src/services/generation/generation-runtime'
import type { GenerationTask } from '../../src/services/generation/generation-harness'
import {
  GenerationRunRepository,
  textHash,
  type DurableGenerationRun,
  type GenerationExecutionReceipt,
} from '../repositories/generation-run-repository'
import { inNonceChain, runIndexOf } from '../repositories/generation-run-index'
import { refreshCharacterStateProjection } from '../repositories/character-roster-repository'
import { finalizationSlotClick, finalizationSlotKey, readFinalizationGenerationContext, finalizationNotesBaseline } from './finalization-generation-source'
import {
  activeCharacterRow,
  isFinalizedProposalOutdated,
  readFinalizedNotesStatus,
  stateSnapshot,
} from '../repositories/finalized-character-state-helpers'
import { SummaryRepository } from '../repositories/summary-repository'
import { BlueprintRepository } from '../repositories/blueprint-repository'
import { parseDependencies } from '../repositories/draft-repository'
import { reopenedFinal } from '../../src/shared/chapter-reopen'
import { buildFinalizedContinuityFacts } from '../../src/shared/finalized-continuity-facts'
import {
  proveFinalizedCharacterGeneration,
  withPartialFinalizedCharacterCommitScope,
} from './finalized-character-generation-proof'
import {
  clearFinalizedCharacterRepair,
  hasOpenFinalizedCharacterRepair,
  hasRecordedFinalizedCharacterRepair,
  upsertFinalizedCharacterRepair,
} from './finalized-character-repair-store'
import type { CharacterProposalService } from './character-proposal-service'

export { characterContractFailure }

function legacyPostProcessStepSucceeded(
  db: Database.Database,
  source: FinalizedSourceIdentity,
  stepKey: 'chapter_notes' | 'character_cards',
): boolean {
  const hasRuns = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name='post_process_runs'").get())
  if (!hasRuns) return false
  const runId = (db.prepare(`
    SELECT id FROM post_process_runs
    WHERE trigger_source_type = 'chapter_finalize' AND trigger_source_id = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).pluck().get(`finalization:${source.finalizationId}`)
    ?? db.prepare(`
      SELECT id FROM post_process_runs
      WHERE trigger_source_type = 'chapter_finalize' AND trigger_source_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).pluck().get(String(source.chapterNumber))) as string | undefined
  if (!runId) return false
  return db.prepare('SELECT ok FROM post_process_steps WHERE run_id = ? AND step_key = ?').pluck().get(runId, stepKey) === 1
}

function notesGeneratedAlongReopenChain(db: Database.Database, draftId: number, chapterNumber: number): string | undefined {
  const notesOf = db.prepare("SELECT chapter_notes FROM summary_snapshots WHERE draft_id=? AND trim(chapter_notes)<>''").pluck()
  const dependenciesOf = db.prepare('SELECT source_dependencies FROM drafts WHERE id=?').pluck()
  const seen = new Set<number>()
  for (let id: number | undefined = draftId; id !== undefined && !seen.has(id);) {
    seen.add(id)
    const notes = notesOf.get(id) as string | undefined
    if (notes !== undefined) return notes
    id = reopenedFinal({ chapterNumber, sourceDependencies: parseDependencies(dependenciesOf.get(id)).dependencies })?.draftId
  }
  return undefined
}

interface SavedEffect { version: 1; artifact: FinalizedCharacterArtifact; contextHash: string; receipt: FinalizationGenerationEffect; receiptHash: string }

export interface FinalizationSlotInspection {
  latest?: DurableGenerationRun
  latestInForce?: DurableGenerationRun
  latestNonRefresh?: DurableGenerationRun
  latestPendingRefresh?: DurableGenerationRun
  hasSealed: boolean
}

export interface FinalizationRefreshAttemptHelpers {
  assertModelSettingsReadable: (run: DurableGenerationRun) => void
  viewOf: (run: DurableGenerationRun) => MainGenerationRunView
  modelIdOf: (run: DurableGenerationRun) => string
  attemptCount: (runId: string) => number
  latestReceipt: (run: DurableGenerationRun) => GenerationExecutionReceipt | undefined
  finishedResultCurrent: (run: DurableGenerationRun) => boolean
  finalizationPromptOutdated: (run: DurableGenerationRun) => boolean
  pendingRunIds: () => readonly string[]
}

function hasLatestCompletedCandidate(
  view: MainGenerationRunView,
  receipt: GenerationExecutionReceipt | undefined,
): boolean {
  if (!receipt || !receipt.artifact?.text.trim()) {
    return false
  }
  return hasReusableFinalizationCandidate(
    {
      view,
      latestAttempt: {
        attemptId: receipt.attempt.attemptId,
        inFlight: ['reserved', 'dispatch-marked'].includes(receipt.attempt.status),
        finishReason: receipt.result?.finishReason ?? null,
        failureCode: receipt.failureCode || null,
      },
    },
    { expectedArtifactId: receipt.artifact.artifactId },
  )
}

export interface FinalizationBeginPlanHelpers {
  viewOf: (run: DurableGenerationRun) => MainGenerationRunView
  latestReceipt: (run: DurableGenerationRun) => GenerationExecutionReceipt | undefined
  attemptCount: (runId: string) => number
  pendingRunIds: () => readonly string[]
  modelIdOf: (run: DurableGenerationRun) => string
  modelRemoved: (run: DurableGenerationRun) => boolean
  replaceableModelRemoved: (run: DurableGenerationRun) => boolean
  finalizationOpen: (run: DurableGenerationRun) => boolean
  finalizationPromptOutdated: (run: DurableGenerationRun) => boolean
  finalizationRetriesWithNewRun: (run: DurableGenerationRun) => boolean
  finishedResultCurrent: (run: DurableGenerationRun) => boolean
  validateExplicitBatchParent: (
    requestedRootId: string,
    slot: FinalizationGenerationSlot,
    inferredRootId: string | undefined,
  ) => { parentRootActionId: string; selectedModelId: string }
}

export type FinalizationBeginPlan =
  | { kind: 'reuse'; run: DurableGenerationRun; latestPendingRefresh?: DurableGenerationRun }
  | {
      kind: 'begin'
      refreshMode: boolean
      uiActionNonce: string
      selectedModelId: string
      parentRootActionId: string | undefined
    }

export class FinalizationGeneration {
  constructor(private readonly db: Database.Database, private readonly runs: GenerationRunRepository, private readonly projectId: string, private readonly characters: CharacterProposalService,
    private readonly transferOrigin: () => string | undefined = () => undefined) {}

  inspect(slot: FinalizationGenerationSlot): FinalizationSlotInspection {
    const key = finalizationSlotKey(slot), nonce = `finalization:${key}`
    if (this.runs.sealedClaims(click => click.projectId === this.projectId && inNonceChain(nonce)(click))) throw new Error('GENERATION_LEDGER_UNREADABLE')
    const slotClick = finalizationSlotClick(slot)
    const { hits, unidentified } = runIndexOf(this.db).lookup(click => click.projectId === this.projectId && slotClick(click))
    if (unidentified.some(entry => this.runs.get(entry.runId).binding.sourceManifest?.finalizationGenerationSlotKey === key))
      throw new Error('GENERATION_FINALIZATION_SLOT_CONFLICT')
    let latest: DurableGenerationRun | undefined
    let latestInForce: DurableGenerationRun | undefined
    let latestNonRefresh: DurableGenerationRun | undefined
    let hasSealed = false
    for (const entry of hits) {
      const run = this.runs.get(entry.runId)
      const context = readFinalizationGenerationContext(run)
      if (!isDeepStrictEqual(context.slot, slot)) throw new Error('GENERATION_FINALIZATION_SLOT_CONFLICT')
      const uiNonce = entry.click!.uiActionNonce
      const isRefresh = context.refreshMode === true
      if (!latest) {
        const validFirst = isRefresh ? uiNonce === `${nonce}:refresh` : uiNonce === nonce
        if (!validFirst) throw new Error('GENERATION_FINALIZATION_SLOT_CONFLICT')
      } else if (uiNonce === `${nonce}:refresh:${latest.runId}`) {
        if (!isRefresh || !this.sealedEffect(latest)) throw new Error('GENERATION_FINALIZATION_SLOT_CONFLICT')
      } else if (uiNonce === `${nonce}:retry:${latest.runId}`) {
        if (this.effectInForce(latest)) throw new Error('GENERATION_FINALIZATION_SLOT_CONFLICT')
      } else {
        throw new Error('GENERATION_FINALIZATION_SLOT_CONFLICT')
      }
      latest = run
      if (!isRefresh) latestNonRefresh = run
      const inForce = this.effectInForce(run)
      if (inForce) {
        hasSealed = true
        latestInForce = run
      } else if (this.sealedEffect(run)) {
        hasSealed = true
        latestInForce = undefined
      }
    }
    const latestPendingRefresh = latest
      && readFinalizationGenerationContext(latest).refreshMode === true
      && !this.sealedEffect(latest)
      && (!hasSealed || latestInForce !== undefined)
      ? latest
      : undefined
    return { latest, latestInForce, latestNonRefresh, latestPendingRefresh, hasSealed }
  }

  private characterFieldConflict(
    run: DurableGenerationRun,
    context: FinalizationGenerationContext,
    receipt: GenerationExecutionReceipt | undefined,
  ): boolean {
    if (context.slot.stepKey !== 'character_cards') return false
    return ignoreFailureSync(
      `Failed to inspect character field conflict for run ${run.runId}`,
      () => {
        const parsedUpdates = receipt?.result?.finishReason === 'stop' && receipt.artifact?.text
          ? parseFinalizedCharacterStateResponse(receipt.artifact.text, context.identity).updates
          : []
        const updatedByChar = new Map(parsedUpdates.map(item => [item.characterId, item]))
        return context.identity.characters.some(character => {
          const row = activeCharacterRow(this.db, character.characterId)
          if (!row) return false
          const update = updatedByChar.get(character.characterId)
          return character.fields.some(base => {
            const actual = stateSnapshot(row, base.field, context.identity)
            const changed = actual.revision !== base.revision
              || actual.valueHash !== base.valueHash
              || !isDeepStrictEqual(actual.provenance, base.provenance)
            if (!changed) return false
            const baseOwnedBySelf = base.provenance.kind === 'derived'
              && base.provenance.source.finalizationId === context.slot.source.finalizationId
            const actualOwnedBySelf = actual.provenance.kind === 'derived'
              && actual.provenance.source.finalizationId === context.slot.source.finalizationId
            if (baseOwnedBySelf || actualOwnedBySelf) return true
            const touchesField = update !== undefined && (
              Object.hasOwn(update.currentState, base.field)
              || (base.field === 'keyItems' && Boolean(update.keyItemsDelta?.length))
            )
            if (!touchesField) return false
            if (actual.provenance.kind === 'author' && actual.provenance.chapterNumber >= context.slot.source.chapterNumber) return false
            if (actual.provenance.kind === 'legacy' && actual.value !== '') return false
            if (actual.provenance.kind === 'derived' && actual.provenance.source.chapterNumber > context.slot.source.chapterNumber) return false
            return true
          })
        })
      },
    ) ?? false
  }

  refreshAttempt(run: DurableGenerationRun, helpers: FinalizationRefreshAttemptHelpers): FinalizationGenerationRefreshAttempt {
    helpers.assertModelSettingsReadable(run)
    const context = readFinalizationGenerationContext(run)
    const view = helpers.viewOf(run)
    const budget = this.runs.budget(run.rootActionId)
    const attemptCount = helpers.attemptCount(run.runId)
    const receipt = helpers.latestReceipt(run)
    const current = ignoreFailureSync(
      `Failed to check finalization refresh sources for run ${run.runId}, keeping history readable`,
      () => budget.root.status !== 'cancelled' && helpers.finishedResultCurrent(run),
    ) ?? false
    const inFlight = helpers.pendingRunIds().includes(run.runId)
      || budget.attempts.some(attempt => ['reserved', 'dispatch-marked'].includes(attempt.status))
    const cancelled = view.status === 'cancelled' || budget.root.status === 'cancelled'
    const running = !cancelled && inFlight
    const snapshot: FinalizationGenerationRunSnapshot = {
      view,
      context,
      modelId: helpers.modelIdOf(run),
      sourceStatus: current ? 'current' : 'conflict',
      attemptCount,
      ...(receipt ? {
        latestAttempt: {
          attemptId: receipt.attempt.attemptId,
          inFlight: ['reserved', 'dispatch-marked'].includes(receipt.attempt.status),
          finishReason: receipt.result?.finishReason ?? null,
          failureCode: receipt.failureCode ?? null,
        },
      } : {}),
    }
    if (cancelled) return { ...snapshot, state: 'cancelled' }
    if (running) return { ...snapshot, state: 'running' }

    let failureCode: string | null = null
    if (receipt?.failureCode) failureCode = receipt.failureCode
    else if (budget.blockedCode) failureCode = budget.blockedCode
    else if (receipt?.result?.finishReason === 'content_filter') failureCode = FINALIZATION_CONTENT_FILTERED
    else if (receipt?.result?.finishReason && receipt.result.finishReason !== 'stop') failureCode = 'FINALIZATION_GENERATION_INCOMPLETE'
    else if (receipt?.result?.finishReason === 'stop') {
      if (!hasLatestCompletedCandidate(view, receipt)) failureCode = 'FINALIZATION_GENERATION_RESULT_UNUSABLE'
      else if (context.slot.stepKey === 'character_cards') {
        const contractErr = characterContractFailure(receipt.artifact!.text, context.identity)
        if (contractErr) failureCode = contractErr instanceof SyntaxError ? 'FINALIZED_CHARACTER_UPDATES_INVALID' : contractErr.message
      }
    }
    if (!failureCode && context.slot.stepKey === 'chapter_notes'
      && !isDeepStrictEqual(finalizationNotesBaseline(this.db, context.slot), context.notesBaseline)) {
      failureCode = 'GENERATION_FINALIZATION_NOTES_CHANGED'
    }
    if (!failureCode && context.slot.stepKey === 'character_cards') {
      const notesStatus = readFinalizedNotesStatus(this.db, context.slot.source.draftId)
      if (notesStatus.kind === 'stale'
        || (notesStatus.kind === 'current' && notesStatus.row.projectionGeneration !== context.identity.projectionGeneration)) {
        failureCode = 'CONTINUITY_GENERATION_STALE'
      } else if (attemptCount > 0 && this.characterFieldConflict(run, context, receipt)) {
        failureCode = 'FINALIZED_CHARACTER_FIELD_CONFLICT'
      }
    }
    if (!failureCode && !current) failureCode = 'GENERATION_SOURCE_CHANGED'
    if (!failureCode && helpers.finalizationPromptOutdated(run)) failureCode = 'GENERATION_SOURCE_CHANGED'
    if (!failureCode && (attemptCount === 0 || !receipt?.result?.finishReason)) failureCode = POST_PROCESS_INTERRUPTED
    return { ...snapshot, state: 'failed', failureCode }
  }

  private hasReusableUnsealedCandidate(
    prior: DurableGenerationRun,
    priorContext: FinalizationGenerationContext,
    notesStatus: ReturnType<typeof readFinalizedNotesStatus>,
    helpers: FinalizationBeginPlanHelpers,
  ): boolean {
    const priorBudget = this.runs.budget(prior.rootActionId)
    const priorBlocked = Boolean(priorBudget.blockedCode)
    const priorCurrent = ignoreFailureSync(
      `Failed to check finalization refresh candidate reuse for run ${prior.runId}, opening a fresh run`,
      () => helpers.finishedResultCurrent(prior),
    ) ?? false
    const priorView = helpers.viewOf(prior)
    const priorReceipt = helpers.latestReceipt(prior)
    const priorContinuityStale = priorContext.slot.stepKey === 'character_cards'
      && (notesStatus.kind !== 'current' || notesStatus.row.projectionGeneration !== priorContext.identity.projectionGeneration)
    return !priorBlocked
      && priorBudget.root.status !== 'cancelled'
      && prior.status !== 'cancelled'
      && !this.retryable(prior)
      && !helpers.finalizationPromptOutdated(prior)
      && priorCurrent
      && !priorContinuityStale
      && helpers.attemptCount(prior.runId) > 0
      && hasLatestCompletedCandidate(priorView, priorReceipt)
      && !helpers.finalizationRetriesWithNewRun(prior)
      && !this.characterFieldConflict(prior, priorContext, priorReceipt)
  }

  planBegin(
    request: FinalizationGenerationChannels['finalization-generation:begin']['args'][0],
    helpers: FinalizationBeginPlanHelpers,
  ): FinalizationBeginPlan {
    if (
      !request
      || Object.keys(request).some(key => !['slot', 'modelId', 'parentRootActionId', 'retryRunId', 'refreshMode'].includes(key))
      || (request.refreshMode !== undefined && typeof request.refreshMode !== 'boolean')
    ) throw new Error('GENERATION_FINALIZATION_SLOT_INVALID')
    const { slot } = request
    const slotKey = finalizationSlotKey(slot)
    const slotState = this.inspect(slot)
    const prior = slotState.latest
    const priorContext = prior ? readFinalizationGenerationContext(prior) : undefined
    const priorIsRefresh = priorContext?.refreshMode === true
    const priorIsPendingRefresh = prior !== undefined && slotState.latestPendingRefresh?.runId === prior.runId
    const explicitRetry = prior !== undefined && request.retryRunId === prior.runId
    if (request.refreshMode === false && explicitRetry && priorIsPendingRefresh) throw new Error('GENERATION_FINALIZATION_SLOT_INVALID')
    const refreshMode = request.refreshMode === true || (explicitRetry && priorIsPendingRefresh)
    if (refreshMode && request.parentRootActionId !== undefined) throw new Error('GENERATION_FINALIZATION_PARENT_INVALID')
    const siblingState = this.inspect({ source: slot.source, stepKey: slot.stepKey === 'chapter_notes' ? 'character_cards' : 'chapter_notes' })
    const sibling = siblingState.latestInForce ?? siblingState.latestNonRefresh
    const hasOpenRepair = slot.stepKey === 'character_cards' && hasOpenFinalizedCharacterRepair(this.db, slot.source.finalizationId)
    const hasRecordedRepair = hasOpenRepair || (slot.stepKey === 'character_cards' && hasRecordedFinalizedCharacterRepair(this.db, slot.source.finalizationId))

    if (refreshMode) {
      if (!request.modelId) throw new Error('GENERATION_MODEL_REQUIRED')
      const notesStatus = readFinalizedNotesStatus(this.db, slot.source.draftId)
      if (slot.stepKey === 'character_cards' && ((sibling && !this.effectInForce(sibling)) || notesStatus.kind !== 'current')) {
        throw new Error('GENERATION_FINALIZATION_PREDECESSOR_REQUIRED')
      }
      let uiActionNonce: string
      if (!prior) {
        if (notesStatus.kind !== 'current') throw new Error('GENERATION_FINALIZATION_SLOT_CONFLICT')
        if (
          slot.stepKey === 'character_cards'
          && !hasRecordedRepair
          && (siblingState.latestNonRefresh !== undefined || !legacyPostProcessStepSucceeded(this.db, slot.source, 'character_cards'))
        ) {
          throw new Error('GENERATION_FINALIZATION_SLOT_CONFLICT')
        }
        uiActionNonce = `finalization:${slotKey}:refresh`
      } else if (this.effectInForce(prior)) {
        uiActionNonce = `finalization:${slotKey}:refresh:${prior.runId}`
      } else if (
        !priorIsRefresh
        && slot.stepKey === 'character_cards'
        && !slotState.hasSealed
        && notesStatus.kind === 'current'
      ) {
        const priorInFlight = !helpers.finalizationOpen(prior) || helpers.pendingRunIds().includes(prior.runId)
        const priorFailed = this.retryable(prior) || helpers.finalizationRetriesWithNewRun(prior)
        if (priorInFlight || !hasRecordedRepair || (!hasOpenRepair && !priorFailed)) {
          throw new Error('GENERATION_FINALIZATION_SLOT_CONFLICT')
        }
        if (hasOpenRepair && !explicitRetry && this.hasReusableUnsealedCandidate(prior, priorContext!, notesStatus, helpers)) {
          return { kind: 'reuse', run: prior }
        }
        uiActionNonce = `finalization:${slotKey}:retry:${prior.runId}`
      } else if (
        !priorIsRefresh
        || this.sealedEffect(prior)
        || (slotState.hasSealed && !slotState.latestInForce)
        || (slot.stepKey !== 'character_cards' && slotState.latestNonRefresh !== undefined && !slotState.latestInForce)
        || notesStatus.kind === 'stale'
      ) {
        throw new Error('GENERATION_FINALIZATION_SLOT_CONFLICT')
      } else {
        const inFlight = !helpers.finalizationOpen(prior) || helpers.pendingRunIds().includes(prior.runId)
        if (inFlight) return { kind: 'reuse', run: prior }
        if (!explicitRetry && this.hasReusableUnsealedCandidate(prior, priorContext!, notesStatus, helpers)) {
          return { kind: 'reuse', run: prior }
        }
        uiActionNonce = `finalization:${slotKey}:retry:${prior.runId}`
      }
      return {
        kind: 'begin',
        refreshMode: true,
        uiActionNonce,
        selectedModelId: request.modelId,
        parentRootActionId: undefined,
      }
    }

    if (slotState.latestInForce) {
      return { kind: 'reuse', run: slotState.latestInForce, latestPendingRefresh: slotState.latestPendingRefresh }
    }
    if (priorIsPendingRefresh) {
      const priorInFlight = !helpers.finalizationOpen(prior) || helpers.pendingRunIds().includes(prior.runId)
      if (priorInFlight) return { kind: 'reuse', run: prior }
      const notesStatus = readFinalizedNotesStatus(this.db, slot.source.draftId)
      if (!explicitRetry && this.hasReusableUnsealedCandidate(prior, priorContext!, notesStatus, helpers)) {
        return { kind: 'reuse', run: prior }
      }
      if (hasOpenRepair) {
        if (request.refreshMode === false) throw new Error('GENERATION_FINALIZATION_SLOT_INVALID')
        if (request.parentRootActionId !== undefined) throw new Error('GENERATION_FINALIZATION_PARENT_INVALID')
        if (!request.modelId) throw new Error('GENERATION_MODEL_REQUIRED')
        if (slot.stepKey === 'character_cards' && ((sibling && !this.effectInForce(sibling)) || notesStatus.kind !== 'current')) {
          throw new Error('GENERATION_FINALIZATION_PREDECESSOR_REQUIRED')
        }
        return {
          kind: 'begin',
          refreshMode: true,
          uiActionNonce: `finalization:${slotKey}:retry:${prior.runId}`,
          selectedModelId: request.modelId,
          parentRootActionId: undefined,
        }
      }
    }
    const nonRefreshPrior = prior && !priorIsRefresh ? prior : undefined
    const priorNotInFlight = nonRefreshPrior !== undefined
      && helpers.finalizationOpen(nonRefreshPrior)
      && !helpers.pendingRunIds().includes(nonRefreshPrior.runId)
    const priorIsBatch = nonRefreshPrior !== undefined
      && this.runs.budget(nonRefreshPrior.rootActionId).root.operation === 'batch-chapters'
    const authorRetry = explicitRetry && nonRefreshPrior !== undefined
      && (helpers.finalizationRetriesWithNewRun(nonRefreshPrior) || (helpers.finalizationOpen(nonRefreshPrior) && helpers.finalizationPromptOutdated(nonRefreshPrior)))
    const unsentModelRemoved = Boolean(nonRefreshPrior) && helpers.attemptCount(nonRefreshPrior!.runId) === 0 && helpers.modelRemoved(nonRefreshPrior!)
    const switchedModelOnFailedPrior = request.parentRootActionId === undefined
      && nonRefreshPrior !== undefined
      && !priorIsBatch
      && priorNotInFlight
      && (helpers.finalizationRetriesWithNewRun(nonRefreshPrior) || this.retryable(nonRefreshPrior))
      && (!this.sealedEffect(nonRefreshPrior) || hasOpenRepair)
      && Boolean(request.modelId)
      && request.modelId !== helpers.modelIdOf(nonRefreshPrior)
    if (nonRefreshPrior && !authorRetry && !this.retryable(nonRefreshPrior) && !unsentModelRemoved && !switchedModelOnFailedPrior) {
      return { kind: 'reuse', run: nonRefreshPrior }
    }
    const predecessor = nonRefreshPrior ?? slotState.latestNonRefresh ?? siblingState.latestNonRefresh
    const predecessorIsBatch = predecessor !== undefined
      && this.runs.budget(predecessor.rootActionId).root.operation === 'batch-chapters'
    const modelReplaced = request.parentRootActionId === undefined && Boolean(predecessor) && helpers.replaceableModelRemoved(predecessor!)
    const predecessorCanSwitchModel = predecessor !== undefined
      && !predecessorIsBatch
      && (
        ((predecessor === nonRefreshPrior || predecessor === slotState.latestNonRefresh) && !this.sealedEffect(predecessor))
        || hasOpenRepair
      )
    const modelSwitched = request.parentRootActionId === undefined
      && predecessorCanSwitchModel
      && Boolean(request.modelId)
      && request.modelId !== helpers.modelIdOf(predecessor!)
    let parentRootActionId = predecessor && this.runs.budget(predecessor.rootActionId).root.status !== 'cancelled' ? predecessor.rootActionId : undefined
    let selectedModelId = predecessor && !explicitRetry && !modelReplaced && !modelSwitched ? helpers.modelIdOf(predecessor) : request.modelId
    if (request.parentRootActionId !== undefined) {
      const validated = helpers.validateExplicitBatchParent(request.parentRootActionId, slot, parentRootActionId)
      parentRootActionId = validated.parentRootActionId
      selectedModelId = validated.selectedModelId
    }
    if (modelSwitched) parentRootActionId = undefined
    const target = (authorRetry || modelReplaced || unsentModelRemoved) && parentRootActionId ? this.runs.budget(parentRootActionId) : undefined
    const blockedCode = target && (target.blockedCode ?? (rootBudgetExhausted(target.policy, target.attempts, target.activeElapsedMs) ? 'ROOT_BUDGET_EXHAUSTED' : null))
    if (blockedCode) throw new Error(blockedCode)
    if (modelReplaced) parentRootActionId = undefined
    if (!selectedModelId) throw new Error('GENERATION_MODEL_REQUIRED')
    if (slot.stepKey === 'character_cards' && sibling && !this.effectInForce(sibling)) throw new Error('GENERATION_FINALIZATION_PREDECESSOR_REQUIRED')
    return {
      kind: 'begin',
      refreshMode: false,
      uiActionNonce: `finalization:${slotKey}${prior ? `:retry:${prior.runId}` : ''}`,
      selectedModelId,
      parentRootActionId,
    }
  }

  find(slot: FinalizationGenerationSlot): DurableGenerationRun | undefined {
    return this.inspect(slot).latest
  }

  retryable(run: DurableGenerationRun): boolean {
    if (this.effectInForce(run)) return false
    const context = readFinalizationGenerationContext(run), budget = this.runs.budget(run.rootActionId)
    if (budget.attempts.some(attempt => ['reserved', 'dispatch-marked'].includes(attempt.status))) return false
    return budget.root.status === 'cancelled' || this.sealedEffect(run) !== undefined || context.slot.stepKey === 'chapter_notes'
      && !isDeepStrictEqual(finalizationNotesBaseline(this.db, context.slot), context.notesBaseline)
  }

  require(handle: MainGenerationRunHandle): DurableGenerationRun {
    if (!handle || Object.keys(handle).some(key => !['projectId', 'epoch', 'rootActionId', 'runId'].includes(key))) throw new Error('GENERATION_RUN_IDENTITY_MISMATCH')
    const run = this.runs.get(handle.runId), context = readFinalizationGenerationContext(run)
    if (handle.projectId !== this.projectId || run.binding.projectId !== this.projectId || handle.rootActionId !== run.rootActionId
      || handle.epoch !== run.binding.epoch && handle.epoch !== context.identity.epoch) throw new Error('GENERATION_RUN_IDENTITY_MISMATCH')
    return run
  }

  task(run: DurableGenerationRun): GenerationTask {
    readFinalizationGenerationContext(run)
    const task = run.binding.sourceManifest.finalizationGenerationTask as GenerationTask | undefined
    if (!task || textHash(JSON.stringify(task)) !== run.binding.sourceManifest.finalizationGenerationTaskHash) throw new Error('GENERATION_FINALIZATION_TASK_INVALID')
    return structuredClone(task)
  }

  artifact(run: DurableGenerationRun, ref: FinalizedCharacterArtifact) {
    if (!ref || Object.keys(ref).some(key => !['artifactId', 'revision', 'textHash'].includes(key))) throw new Error('GENERATION_FINALIZATION_ARTIFACT_INVALID')
    const row = this.db.prepare('SELECT run_id,attempt_id,status FROM generation_artifacts WHERE artifact_id=?').get(ref.artifactId) as { run_id: string; attempt_id: string; status: string } | undefined
    if (!row || row.run_id !== run.runId || row.status === 'discarded') throw new Error('GENERATION_FINALIZATION_ARTIFACT_INVALID')
    const receipt = this.runs.receipt(row.attempt_id), artifact = receipt.artifact
    if (!artifact || artifact.revision !== ref.revision || artifact.textHash !== ref.textHash || textHash(artifact.text) !== ref.textHash || !artifact.text.trim()
      || receipt.failureCode || !['settled', 'unknown'].includes(receipt.attempt.status) || receipt.result?.finishReason !== 'stop') throw new Error('GENERATION_FINALIZATION_ARTIFACT_INVALID')
    return { artifact, attemptId: row.attempt_id, receipt }
  }

  effectInForce(run: DurableGenerationRun): FinalizationGenerationEffect | undefined {
    const sealed = this.sealedEffect(run), context = readFinalizationGenerationContext(run)
    if (!sealed) return undefined
    if (sealed.stepKey === 'chapter_notes') {
      return SummaryRepository.currentNotesGeneration(context.slot.source.draftId, this.db) !== context.identity.projectionGeneration
        ? undefined
        : sealed
    }
    if (sealed.stepKey === 'character_cards' && sealed.proposalBatchId) {
      const batch = this.characters.readSealed(sealed.proposalBatchId)
      if (batch.status === 'pending-approval'
        && isFinalizedProposalOutdated(this.db, context.slot.source.draftId, context.identity.projectionGeneration)) {
        return undefined
      }
    }
    return sealed
  }

  sealedEffect(run: DurableGenerationRun): FinalizationGenerationEffect | undefined {
    const context = readFinalizationGenerationContext(run)
    const rows = this.db.prepare('SELECT attempt_id,usage_receipt_json FROM generation_attempts WHERE run_id=? ORDER BY rowid').all(run.runId) as { attempt_id: string; usage_receipt_json: string }[]
    const effects = rows.map(row => ({ attemptId: row.attempt_id, effect: JSON.parse(row.usage_receipt_json).finalizationEffect as SavedEffect | undefined })).filter(item => Boolean(item.effect))
    if (effects.length > 1) throw new Error('GENERATION_FINALIZATION_EFFECT_INVALID')
    const saved = effects[0]?.effect
    if (!saved) return undefined
    if (this.artifact(run, saved.artifact).attemptId !== effects[0].attemptId) throw new Error('GENERATION_FINALIZATION_EFFECT_INVALID')
    if (saved.version !== 1 || saved.contextHash !== textHash(JSON.stringify(context)) || saved.receipt?.stepKey !== context.slot.stepKey || saved.receipt.success !== true
      || textHash(JSON.stringify(saved.receipt)) !== saved.receiptHash) throw new Error('GENERATION_FINALIZATION_EFFECT_INVALID')
    if (saved.receipt.stepKey === 'character_cards') {
      const isPartial = Boolean(saved.receipt.partialRepair)
      const proof = proveFinalizedCharacterGeneration(this.db, this.runs, this.projectId,
        { projectId: this.projectId, epoch: run.binding.epoch, rootActionId: run.rootActionId, runId: run.runId }, saved.artifact,
        isPartial ? { allowLegacySealedReplay: false, allowPartial: true } : { allowLegacySealedReplay: true, allowPartial: false })
      if (saved.receipt.proposalBatchId) {
        const batch = this.characters.readSealed(saved.receipt.proposalBatchId)
        if (!isDeepStrictEqual(batch.source, { kind: 'finalized-generation', handle: proof.sourceHandle, artifact: saved.artifact })) throw new Error('GENERATION_FINALIZATION_EFFECT_INVALID')
      }
    }
    return structuredClone(saved.receipt)
  }

  assertMutable(run: DurableGenerationRun): void {
    if (!run.binding.sourceManifest.finalizationGenerationContext) return
    if (this.sealedEffect(run)) throw new Error('GENERATION_FINALIZATION_EFFECT_SEALED')
    if (this.find(readFinalizationGenerationContext(run).slot)?.runId !== run.runId) throw new Error('GENERATION_FINALIZATION_SUPERSEDED')
  }

  private buildPartialRepairPayload(
    context: FinalizationGenerationContext,
    appliedCharacterIds: readonly string[],
    rejected: readonly FinalizedCharacterRejectedItem[],
    rawArtifactText: string,
  ): {
    summary: FinalizedCharacterPartialRepairSummary
    recordInput: {
      finalizationId: string
      draftId: number
      chapterNumber: number
      chapterTitle: string
      kind: 'partial'
      failureCode: string
      summary: string
      failedItems: FinalizedCharacterRepairFailedItem[]
      appliedCharacterNames: string[]
      rawExcerpt?: string
    }
  } {
    const english = context.writingLanguage === 'en-US'
    const localize = (zhText: string, enText: string) => english ? enText : zhText
    const byId = new Map(context.identity.characters.map(item => [item.characterId, item.displayNameSnapshot]))
    const failedItems: FinalizedCharacterRepairFailedItem[] = rejected.map(item => {
      const characterName = item.characterName?.trim()
        || (item.characterId ? byId.get(item.characterId) : undefined)
        || item.characterId
        || localize('未识别角色', 'Unidentified character')
      return {
        ...(item.characterId ? { characterId: item.characterId } : {}),
        characterName,
        code: item.code,
        ...(item.field ? { field: item.field } : {}),
        reason: describeFinalizedCharacterRejectionReason(item.code, item.reasonKind, localize),
      }
    })
    const appliedCharacterNames = [...new Set(
      appliedCharacterIds.map(id => byId.get(id)?.trim()).filter((name): name is string => Boolean(name)),
    )]
    const summaryText = appliedCharacterNames.length > 0
      ? localize(
        `已更新 ${appliedCharacterNames.length} 位角色，另有 ${failedItems.length} 项待补修`,
        `Updated ${appliedCharacterNames.length} character(s); ${failedItems.length} item(s) still need repair`,
      )
      : localize(
        `已保留有效部分，暂无新增字段变更，另有 ${failedItems.length} 项待补修`,
        `Saved valid entries with no new field changes; ${failedItems.length} item(s) still need repair`,
      )
    const rawExcerpt = truncateFinalizedCharacterRepairExcerpt(rawArtifactText)
    const finalizationId = context.slot.source.finalizationId
    return {
      summary: {
        recordId: finalizedCharacterRepairProposalId(finalizationId),
        failedCount: failedItems.length,
        failedItems,
      },
      recordInput: {
        finalizationId,
        draftId: context.slot.source.draftId,
        chapterNumber: context.slot.source.chapterNumber,
        chapterTitle: context.chapterTitle,
        kind: 'partial',
        failureCode: rejected[0]!.code,
        summary: summaryText,
        failedItems,
        appliedCharacterNames,
        ...(rawExcerpt !== undefined ? { rawExcerpt } : {}),
      },
    }
  }

  commit(
    handle: MainGenerationRunHandle,
    reference: FinalizedCharacterArtifact,
    characters: CharacterProposalService,
    assertSources: (run: DurableGenerationRun) => void,
    options?: { allowPartialCommit?: boolean },
  ): FinalizationGenerationEffect {
    const allowPartialCommit = options?.allowPartialCommit === true
    return this.db.transaction(() => {
      const run = this.require(handle), context = readFinalizationGenerationContext(run), proof = this.artifact(run, reference)
      const usage = JSON.parse(this.db.prepare('SELECT usage_receipt_json FROM generation_attempts WHERE attempt_id=?').pluck().get(proof.attemptId) as string) as Record<string, unknown>
      const saved = this.sealedEffect(run)
      if (saved) {
        if (!isDeepStrictEqual((usage.finalizationEffect as SavedEffect | undefined)?.artifact, reference)) throw new Error('GENERATION_FINALIZATION_EFFECT_CONFLICT')
        return saved
      }
      this.assertMutable(run)
      assertSources(run)
      let receipt: FinalizationGenerationEffect
      if (context.slot.stepKey === 'chapter_notes') {
        if (!isDeepStrictEqual(finalizationNotesBaseline(this.db, context.slot), context.notesBaseline)) throw new Error('GENERATION_FINALIZATION_NOTES_CHANGED')
        const chapterNotes = proof.artifact.text.trim(), { source } = context.slot
        const facts = buildFinalizedContinuityFacts(source.chapterNumber, chapterNotes, context.identity.content, context.chapterEntities, context.identity)
        const notesLastGenerated = notesGeneratedAlongReopenChain(this.db, source.draftId, source.chapterNumber)
        const blueprintNotes = context.notesBaseline.blueprint.notes
        const authorEditedBlueprintNotes = notesLastGenerated !== undefined && blueprintNotes.trim() !== '' && blueprintNotes !== notesLastGenerated
        if (context.refreshMode) {
          SummaryRepository.refreshFinalizedContinuity({ draftId: source.draftId, chapterNumber: source.chapterNumber, source, chapterNotes, facts, projectionGeneration: context.identity.projectionGeneration }, this.db)
        } else {
          SummaryRepository.saveFinalizedContinuity({ draftId: source.draftId, chapterNumber: source.chapterNumber, source, chapterNotes, facts, projectionGeneration: context.identity.projectionGeneration }, this.db)
        }
        const blueprintUpdated = !authorEditedBlueprintNotes && BlueprintRepository.updateNotes(source.chapterNumber, chapterNotes, this.db)
        receipt = { success: true, stepKey: 'chapter_notes', chapterNotes, factCount: facts.length, blueprintUpdated }
      } else {
        const characterProof = proveFinalizedCharacterGeneration(this.db, this.runs, this.projectId, handle, reference, {
          allowLegacySealedReplay: false,
          allowPartial: allowPartialCommit,
        })
        const hasPartialRejections = characterProof.rejected.length > 0
        const hasStageableUnresolved = characterProof.response.unresolved.some(item => item.displayName.trim())
        const stageProposals = () => {
          if (!hasStageableUnresolved) return undefined
          const stage = () => characters.stage({ kind: 'finalized-generation', handle: characterProof.currentHandle, artifact: reference })
          return hasPartialRejections
            ? withPartialFinalizedCharacterCommitScope(this.db, run.runId, reference, stage)
            : stage()
        }
        let partialRepair: FinalizedCharacterPartialRepairSummary | undefined
        if (context.refreshMode) {
          const applied = SummaryRepository.commitRefreshedFinalizedCharacterStates(
            characterProof.context,
            characterProof.response,
            this.db,
            this.transferOrigin(),
            `${run.runId}:${proof.attemptId}`,
            hasPartialRejections ? { preserveUnmentionedCharacters: true } : undefined,
          )
          let cancelledProposals = false
          if (!hasPartialRejections) {
            cancelledProposals = characters.cancelPendingFinalizedForSource(context.slot.source.finalizationId)
          } else if (hasStageableUnresolved || characterProof.response.updates.length > 0) {
            const labelCounts = new Map<string, number>()
            const characterLabelKeysById = new Map<string, Set<string>>()
            for (const character of characterProof.context.characters) {
              const keys = new Set<string>()
              const primaryKey = characterRosterIdentityKey(character.displayNameSnapshot)
              if (primaryKey) keys.add(primaryKey)
              for (const alias of character.aliases) {
                const aliasKey = characterRosterIdentityKey(alias)
                if (aliasKey) keys.add(aliasKey)
              }
              characterLabelKeysById.set(character.characterId, keys)
              for (const key of keys) {
                labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1)
              }
            }
            const replacedByUnresolvedKeys = new Set(
              characterProof.response.unresolved
                .map(item => characterRosterIdentityKey(item.displayName))
                .filter(Boolean),
            )
            const acceptedUpdateIds = new Set(characterProof.response.updates.map(item => item.characterId))
            const uniqueUpdatedLabelKeys = new Set<string>()
            for (const characterId of acceptedUpdateIds) {
              const keys = characterLabelKeysById.get(characterId)
              if (!keys) continue
              for (const key of keys) {
                if (labelCounts.get(key) === 1) {
                  uniqueUpdatedLabelKeys.add(key)
                }
              }
            }
            if (replacedByUnresolvedKeys.size > 0 || acceptedUpdateIds.size > 0) {
              const revision = characters.identitySnapshot().revision
              for (const group of characters.listPendingFinalizedGroups()) {
                const replacedByUnresolved = replacedByUnresolvedKeys.has(group.groupKey)
                const replacedByUniqueUpdatedLabel = uniqueUpdatedLabelKeys.has(group.groupKey)
                const items = group.occurrences
                  .filter(occurrence => {
                    if (occurrence.finalizationId !== context.slot.source.finalizationId) return false
                    if (replacedByUnresolved) return true
                    if (occurrence.candidateIds.length === 1) {
                      return acceptedUpdateIds.has(occurrence.candidateIds[0]!)
                    }
                    if (occurrence.candidateIds.length > 1) return false
                    return replacedByUniqueUpdatedLabel
                  })
                  .map(occurrence => ({
                    proposalBatchId: occurrence.proposalBatchId,
                    selectionKey: occurrence.selectionKey,
                  }))
                if (!items.length) continue
                try {
                  characters.resolveFinalizedGroup({
                    action: 'reject',
                    expectedRevision: revision,
                    operationId: `partial-refresh-replace:${textHash(JSON.stringify([run.runId, proof.attemptId, group.groupKey]))}`,
                    items,
                  })
                  cancelledProposals = true
                } catch (error) {
                  if (!(error instanceof Error) || error.message !== 'CHARACTER_PROPOSAL_SOURCE_CHANGED') throw error
                }
              }
            }
          }
          const batch = stageProposals()
          if ((cancelledProposals || batch !== undefined) && applied.applied === 0) {
            refreshCharacterStateProjection(this.db)
          }
          if (hasPartialRejections) {
            const payload = this.buildPartialRepairPayload(
              context,
              applied.appliedCharacterIds ?? [],
              characterProof.rejected,
              characterProof.artifact.text,
            )
            upsertFinalizedCharacterRepair(this.db, payload.recordInput)
            partialRepair = payload.summary
          } else {
            clearFinalizedCharacterRepair(this.db, context.slot.source.finalizationId)
          }
          receipt = {
            success: true,
            stepKey: 'character_cards',
            ...applied,
            unresolved: structuredClone(characterProof.response.unresolved),
            ...(batch ? { proposalBatchId: batch.proposalBatchId } : {}),
            ...(partialRepair ? { partialRepair } : {}),
          }
        } else {
          const applied = SummaryRepository.commitFinalizedCharacterStates(characterProof.context, characterProof.response, this.db, this.transferOrigin())
          const batch = stageProposals()
          if (hasPartialRejections) {
            const payload = this.buildPartialRepairPayload(
              context,
              applied.appliedCharacterIds ?? [],
              characterProof.rejected,
              characterProof.artifact.text,
            )
            upsertFinalizedCharacterRepair(this.db, payload.recordInput)
            partialRepair = payload.summary
          } else {
            clearFinalizedCharacterRepair(this.db, context.slot.source.finalizationId)
          }
          receipt = {
            success: true,
            stepKey: 'character_cards',
            ...applied,
            unresolved: structuredClone(characterProof.response.unresolved),
            ...(batch ? { proposalBatchId: batch.proposalBatchId } : {}),
            ...(partialRepair ? { partialRepair } : {}),
          }
        }
      }
      const effect: SavedEffect = { version: 1, artifact: structuredClone(reference), contextHash: textHash(JSON.stringify(context)), receipt, receiptHash: textHash(JSON.stringify(receipt)) }
      this.db.prepare('UPDATE generation_attempts SET usage_receipt_json=? WHERE attempt_id=?').run(JSON.stringify({ ...usage, finalizationEffect: effect }), proof.attemptId)
      this.runs.settleCommittedRoot(run.rootActionId)
      return structuredClone(receipt)
    }).immediate()
  }
}
