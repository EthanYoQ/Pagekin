import type { MainGenerationRunHandle, MainGenerationRunView, MainGenerationExecuteReceipt } from '../services/generation/generation-runtime'
import type { FinalizedCharacterContext, FinalizedSourceIdentity } from './finalized-continuity'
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
export function isReusableCompletedRefresh(
  latestRefresh: FinalizationGenerationRefreshAttempt | undefined,
): boolean {
  if (latestRefresh?.state !== 'failed' || latestRefresh.failureCode !== null || latestRefresh.attemptCount <= 0) {
    return false
  }
  if (
    latestRefresh.latestAttempt
    && (
      latestRefresh.latestAttempt.inFlight
      || latestRefresh.latestAttempt.failureCode !== null
      || latestRefresh.latestAttempt.finishReason !== 'stop'
    )
  ) {
    return false
  }
  const latestCandidate = (latestRefresh.view.candidates ?? latestRefresh.view.artifacts).at(-1)
  return latestCandidate?.status === 'completed' && latestCandidate.compositionEligible === true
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
  return Boolean(recovery.effect)
}
export interface FinalizationGenerationChannels {
  'finalization-generation:read': { args: [{ slot: FinalizationGenerationSlot }]; return: FinalizationGenerationRecovery | null }
  'finalization-generation:begin': { args: [{ slot: FinalizationGenerationSlot; modelId: string; parentRootActionId?: string; retryRunId?: string; refreshMode?: boolean }]; return: FinalizationGenerationRecovery }
  'finalization-generation:execute': { args: [{ handle: MainGenerationRunHandle; retryOf?: FinalizedCharacterArtifact; recoverFrom?: string }]; return: MainGenerationExecuteReceipt }
  'finalization-generation:commit': { args: [{ handle: MainGenerationRunHandle; artifact: FinalizedCharacterArtifact }]; return: FinalizationGenerationEffect }
  'finalization-generation:cancel': { args: [{ handle: MainGenerationRunHandle }]; return: MainGenerationRunView }
}
