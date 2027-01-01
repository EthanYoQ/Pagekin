import type { MainGenerationRunHandle, MainGenerationRunView, MainGenerationExecuteReceipt, MainGenerationSnapshot } from '../services/generation/generation-runtime'
import { parseFinalizedCharacterStateResponse, parseFinalizedCharacterStateResponsePartial, type FinalizedCharacterContext, type FinalizedSourceIdentity } from './finalized-continuity'
import type { FinalizedCharacterArtifact, FinalizedCharacterGenerationReceipt } from './finalized-character-generation'
import type { FinalizedCharacterPartialRepairSummary } from './finalization-character-repair'
import type { RegenerableFinalizationStepKey } from './finalization-step-error'
import type { PromptTemplate } from '../services/builtin-prompt-templates'
import type { WritingLanguage } from './writing-language'

export interface FinalizationGenerationSlot {
  source: FinalizedSourceIdentity
  stepKey: RegenerableFinalizationStepKey
}
export interface FinalizationGenerationContext {
  slot: FinalizationGenerationSlot
  identity: FinalizedCharacterContext
  chapterTitle: string
  chapterEntities: string[]
  writingLanguage: WritingLanguage
  template: PromptTemplate
  notesBaseline: { blueprint: { exists: boolean; notes: string }; continuityHash: string }
  refreshMode?: true
}
export type FinalizationGenerationEffect = {
  success: true
  stepKey: 'chapter_notes'
  chapterNotes: string
  factCount: number
  blueprintUpdated: boolean
} | (FinalizedCharacterGenerationReceipt & {
  success: true
  stepKey: 'character_cards'
  partialRepair?: FinalizedCharacterPartialRepairSummary
})
export interface FinalizationGenerationRunSnapshot {
  attemptCount: number
  latestAttempt?: { attemptId: string; inFlight: boolean; finishReason: string | null; failureCode: string | null }
  view: MainGenerationRunView
  modelId: string
  context: FinalizationGenerationContext
  sourceStatus: 'current' | 'conflict'
}
export type FinalizationGenerationRefreshAttempt = FinalizationGenerationRunSnapshot & (
  | { state: 'running'; failureCode?: never }
  | { state: 'cancelled'; failureCode?: never }
  | { state: 'failed'; failureCode: string | null }
)
export interface FinalizationGenerationRecovery extends FinalizationGenerationRunSnapshot {
  effect?: FinalizationGenerationEffect
  latestRefresh?: FinalizationGenerationRefreshAttempt
}
export function latestFinalizationCandidate(
  view: Pick<MainGenerationRunView, 'candidates' | 'artifacts'>,
): MainGenerationSnapshot | undefined {
  return (view.candidates ?? view.artifacts).at(-1)
}
export function hasReusableFinalizationCandidate(
  snapshot: Pick<FinalizationGenerationRunSnapshot, 'view' | 'latestAttempt'>,
  options?: { expectedArtifactId?: string },
): boolean {
  if (
    snapshot.latestAttempt
    && (
      snapshot.latestAttempt.inFlight
      || snapshot.latestAttempt.failureCode !== null
      || snapshot.latestAttempt.finishReason !== 'stop'
    )
  ) {
    return false
  }
  const latestCandidate = latestFinalizationCandidate(snapshot.view)
  if (latestCandidate?.status !== 'completed' || latestCandidate.compositionEligible !== true) {
    return false
  }
  if (options?.expectedArtifactId !== undefined && latestCandidate.artifactId !== options.expectedArtifactId) {
    return false
  }
  return true
}
export function characterContractFailure(text: string, identity: FinalizedCharacterContext): Error | undefined {
  try {
    parseFinalizedCharacterStateResponse(text, identity)
    return undefined
  } catch (error) {
    if (
      error instanceof SyntaxError
      || (error instanceof Error
        && /^FINALIZED_CHARACTER_(UPDATES_INVALID|UPDATE_INVALID|EVIDENCE_MISSING|EVIDENCE_NOT_UNIQUE|EVIDENCE_INVALID|FIELD_INVALID|IDENTITY_REQUIRED|DUPLICATE_ID)$/.test(error.message))
    ) {
      return error
    }
    throw error
  }
}
export function isReusableCompletedRefresh(
  latestRefresh: FinalizationGenerationRefreshAttempt | undefined,
): boolean {
  if (latestRefresh?.state !== 'failed' || latestRefresh.failureCode !== null || latestRefresh.attemptCount <= 0) {
    return false
  }
  return hasReusableFinalizationCandidate(latestRefresh)
}
export function refreshRetryRunId(
  recovery: FinalizationGenerationRecovery | null | undefined,
): string | undefined {
  const latestRefresh = recovery?.latestRefresh
  if (!latestRefresh || latestRefresh.state === 'running' || isReusableCompletedRefresh(latestRefresh)) {
    return undefined
  }
  return latestRefresh.view.handle.runId
}
export function canRegenerateFinalizationStep(
  recovery: FinalizationGenerationRecovery | null | undefined,
  stepOk: boolean | undefined,
): boolean {
  if (recovery === undefined) return false
  if (recovery === null || (recovery.context.refreshMode === true && !recovery.effect && recovery.latestRefresh !== undefined)) {
    return Boolean(stepOk)
  }
  if (!recovery.effect && String(recovery.view.status) !== 'sealed' && recovery.context.slot.stepKey === 'character_cards' && recovery.context.refreshMode !== true && recovery.latestAttempt?.inFlight !== true) {
    const candidate = latestFinalizationCandidate(recovery.view)
    if (!hasReusableFinalizationCandidate(recovery) || !candidate || !parseFinalizedCharacterStateResponsePartial(candidate.text, recovery.context.identity).ok) {
      return Boolean(stepOk)
    }
  }
  return Boolean(recovery.effect)
}
export interface FinalizationGenerationChannels {
  'finalization-generation:read': { args: [{ slot: FinalizationGenerationSlot }]; return: FinalizationGenerationRecovery | null }
  'finalization-generation:begin': { args: [{ slot: FinalizationGenerationSlot; modelId: string; parentRootActionId?: string; retryRunId?: string; refreshMode?: boolean }]; return: FinalizationGenerationRecovery }
  'finalization-generation:execute': { args: [{ handle: MainGenerationRunHandle; retryOf?: FinalizedCharacterArtifact; recoverFrom?: string }]; return: MainGenerationExecuteReceipt }
  'finalization-generation:commit': { args: [{ handle: MainGenerationRunHandle; artifact: FinalizedCharacterArtifact; allowPartialCommit?: boolean }]; return: FinalizationGenerationEffect }
  'finalization-generation:cancel': { args: [{ handle: MainGenerationRunHandle }]; return: MainGenerationRunView }
}
