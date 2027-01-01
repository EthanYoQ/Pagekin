import { parseImportRunChapterBatchCheckpointId, type ImportRunExecutionAuthority } from '../../src/shared/import-run'
import { resolveAutoProbeFingerprint } from '../../src/shared/reasoning-auto-probe'
import { resolveModelProfileReasoningSource } from '../../src/shared/provider-presets'
import { applyLearnedReasoning, readinessWaitMs, type ReasoningReadiness, type ReadinessResult } from '../llm/auto-reasoning-probe'
import { resolveGenerationParameters } from '../llm/generation-parameter-policy'
import { hasFreshProbedReasoning } from './import-generation-model'
import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ignoreFailureSync } from '../../src/shared/ignore-failure'
import type { BeginGenerationRequest, ExecuteGenerationRequest, BeginGenerationBatchRequest, GenerationDraftCommitRequest, GenerationRecoveryContext, MaterialAdmission, MaterialDecisionReceipt, VisibleCompositionAlgorithm, GenerationBatchHistory, GenerationBatchModelSwitch, GenerationBatchStall, GenerationOwnerChannels, GenerationRecoveryList, ShortOutlineRetry, PlanningContinuation, PlanningDraftStanding } from '../../src/shared/generation-owner-contract'
import { isGenerationModel } from '../../src/shared/model-stage-routing'
import { planningRecoverable } from '../../src/shared/planning-recovery'
import { editorCanContinue, reviewCanResume } from '../../src/shared/recovery-actions'
import { isDraftVisibleTextVersion, splitDraftReply, splitsReply } from '../../src/shared/draft-visible-text'
import { generationOutputContract, generationOutputFor, tightenMaterialBudget, type GenerationAuthorInput } from '../../src/shared/generation-owner-contract'
import type { MainGenerationExecuteReceipt, MainGenerationRunHandle, MainGenerationRunSummary, MainGenerationRunView, MainGenerationSnapshot } from '../../src/services/generation/generation-runtime'
import type { ModelProfile, ModelExecutionLeaseReceipt, LLMFinishReason, TokenUsage } from '../../src/shared/ipc-channels'
import type { CreativeStrategy, ProviderReasoningDirective } from '../../src/shared/reasoning-types'
import { GENERATION_FAILURE_CODES, rootBudgetExhausted, tokenLiability, transportTimedOut, type GenerationFailureCode } from '../../src/shared/generation-contract'
import { PROVIDER_CONTENT_FILTERED, type ProviderFailureCode } from '../llm/provider-context-length'
import { DRAFT_RECONCILE_PURPOSE, stripDraftReconciliationBlock, withoutDraftReconciliationArtifacts } from '../../src/shared/draft-reconciliation'
import { createOutlineStreamLimit } from './draft-outline-stream'
import { DRAFT_SHORT_OUTLINE_PURPOSE, draftShortOutlineBlock, legacyDraftShortOutlineBlock, isDraftShortOutlinePlan, legacyDraftShortOutlinePrompt, renderDraftShortOutlineBlock, savedDraftShortOutlineBlock, stripDraftShortOutlineBlock } from '../../src/shared/draft-short-outline'
import { GenerationRunRepository, UNSEALED_ROOT, textHash, type DurableGenerationRun, type RunBinding, type GenerationExecutionReceipt } from '../repositories/generation-run-repository'
import { candidateRunIds, runIndexOf } from '../repositories/generation-run-index'
import { isLedgerUnreadable } from '../repositories/generation-ledger-admission'
import { getCurrentProjectPath } from '../database'
import { ModelExecutionLeaseRegistry, createModelExecutionLeaseReceipt } from './model-execution-lease'
import { createGenerationRunService, REASONING_REJECTED, type GenerationAttemptSettledEvent, type GenerationProviderUsage, type GenerationRunServiceDependencies } from './generation-run-service'
import { LLMHistoryRepository } from '../repositories/llm-repository'
import { REVIEW_REVISION_OPERATIONS } from './review-revision-context'
import { decodeCharacterIdentityManifest } from '../../src/shared/character-proposal-parser'
import { assertSemanticGenerationTask, buildMainGenerationPlan, characterRosterBudget, MAIN_GENERATION_POLICY, newMainGenerationPolicy, planningGenerationScope, readMainGenerationPolicy, resolveMaterialBudget, type MainGenerationPlan, type MainGenerationPolicy } from './main-generation-plan'
import { LLMFactory } from '../llm/llm-factory'
import type { GenerationAttemptReceipt, GenerationTask } from '../../src/services/generation/generation-harness'
import type { ProviderUsageEvidence } from '../llm/provider.interface'
import { BlueprintRepository, type BlueprintRangeCommitReceipt, type BlueprintRangeCommitRequest } from '../repositories/blueprint-repository'
import { candidateBlueprintsByChapter, decodeBlueprintAuthorPayload } from '../../src/shared/blueprint-semantic-contract'
import { recoveryBridgeOrigins } from '../../src/shared/blueprint-bridge-fields'
import { GenerationDraftEffects, assertGenerationBatchIntent } from './generation-draft-effects'
import { CharacterProposalService } from './character-proposal-service'
import { proveCharacterProposal } from './generation-character-proposal-proof'
import { compareGenerationSourceBindings, planningBlueprintSourceHash, projectCoreSource, recordedModelName } from './generation-source-binding'
import { isKnowledgeQuery } from '../../src/shared/knowledge-query'
import { knowledgeInPrompt, type GenerationKnowledgeSnapshot, type GenerationKnowledgeSnapshotV2 } from '../../src/shared/generation-knowledge'
import type { PrepareDraftContextRequest, PreparedDraftContext } from '../../src/shared/generation-owner-contract'
import { FinalizedCharacterGeneration } from './finalized-character-generation'
import type { FinalizedCharacterGenerationCommit } from '../../src/shared/finalized-character-generation'
import type { ReviewRevisionContext, PrepareReviewRevisionRequest, ReviewGenerationCommitRequest, RevisionGenerationCommitRequest } from '../../src/shared/review-revision-generation'
import { ReviewRevisionGeneration, ReviewSourceDeletedError } from './review-revision-generation'
import { AgentGeneration } from './agent-generation'
import { ImportGeneration, importSlotNonce } from './import-generation'
import { IMPORT_SLOT_MAX_REQUESTS, type ImportGenerationSlot } from '../../src/shared/import-generation'
import { importGenerationSlotKey } from './import-generation-source'
import type { ApproveCharacterProposalRequest, ResolveFinalizedCharacterGroupRequest } from '../../src/shared/character-proposal'
import { canStartEditorInline, type EditorInlineInput, type EditorInlineRecovery, type EditorInlineGenerationChannels } from '../../src/shared/editor-inline-generation'
import { validateEditorInlineInput, readEditorInlineContext, readEditorInlineTask } from './editor-inline-generation'
import type { FinalizationGenerationChannels, FinalizationGenerationSlot, FinalizationGenerationRecovery } from '../../src/shared/finalization-generation'
import { FinalizationGeneration, characterContractFailure } from './finalization-generation'
import { buildFinalizationRepairTask, finalizationGenerationTask, finalizationSlotKey, readFinalizationGenerationContext } from './finalization-generation-source'
import { proveFinalizedCharacterGeneration } from './finalized-character-generation-proof'
import type { GraphGenerationChannels, GraphGenerationInput, GraphGenerationRecovery } from '../../src/shared/graph-generation'
import { GraphGeneration, readStateCheckRuns } from './graph-generation'
import { SummaryRepository } from '../repositories/summary-repository'
import { continuityCheckChapter } from '../../src/shared/blueprint-continuity-check'
import { stateFindings, type StateFinding } from '../../src/shared/blueprint-state-check'
import { BlueprintSuggestionRepository, patchedFields } from '../repositories/blueprint-suggestion-repository'
import type { ContinuitySuggestionList } from '../../src/shared/blueprint-continuity-suggest'
import type { LegacyRosterGenerationChannels, LegacyRosterGenerationRecovery } from '../../src/shared/legacy-roster-generation'
import { LegacyRosterGeneration } from './legacy-roster-generation'
import { readLegacyRosterGenerationProof } from './legacy-roster-generation-proof'
import { readLegacyRosterGenerationContext } from './legacy-roster-generation-context'
import { readPortableRuntimeFreeze } from './portable-runtime-freeze'
import { readLegacyRosterSource, adoptLegacyCards } from './legacy-roster-source'
import { buildLegacyRosterJsonRepairTask, buildLegacyRosterReplacementTask, parseLegacyRosterJson } from '../../src/shared/legacy-roster-generation-pure'
import { finalizedChapters, graphGenerationOperations, validateGraphGenerationInput, readGraphGenerationContext } from './graph-generation-source'
import { plotOutlineFailureDetails, planningTargetInstruction, parsePlanningTargetUnits, parsePlotOutlinePurpose, renderPlotOutlineRange, plotOutlineRecoveryDraft, plotOutlineSourceInvalid, validPlotOutlineAuthorPrefix, type PlotOutlineSource, type PlotOutlineProgress, type PlotOutlineRecovery, type PlotOutlineFailure, type PlotOutlineAuthorEditReceipt } from '../../src/shared/plot-outline-contract'
import { ProjectCoreRepository, type ProjectCoreSynopsisExpected, type ProjectCoreSynopsisCommitRequest } from '../repositories/project-core-repository'
const ATTEMPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const FINALIZATION_CHARACTER_MAX_REPAIR_ROUNDS = 1
const FINALIZATION_CHARACTER_MAX_REPLAY_ORDINAL = 2
const graphOperations = graphGenerationOperations
const RECOVERY_KIND: ReadonlyMap<string, 'planning' | 'review' | 'editor' | 'draft'> = new Map([
  ['generate-plot-outline', 'planning'], ['chapter-blueprint-directory', 'planning'],
  ['review-chapter', 'review'], ['refine-draft', 'review'], ['refine-from-review', 'review'],
  ['editor-inline', 'editor'], ['chapter-draft', 'draft'],
] as const)

const BATCH_STALL_CAUSE: ReadonlyMap<string | undefined, GenerationBatchStall['cause']> = new Map([
  ['GENERATION_PROVIDER_FAILED', 'provider-failed'], ['GENERATION_PROVIDER_AUTH_FAILED', 'auth-failed'],
  ['GENERATION_PROVIDER_NO_BALANCE', 'no-balance'],
] as const)

export type SafeGenerationModelReceipt = Omit<ModelExecutionLeaseReceipt, 'leaseId' | 'createdAt' | 'expiresAt'>
export function safeGenerationModelReceipt(receipt: ModelExecutionLeaseReceipt): SafeGenerationModelReceipt {
  return { modelId: receipt.modelId, provider: receipt.provider, protocol: receipt.protocol, modelName: receipt.modelName,
    modelRevision: receipt.modelRevision, endpointFingerprint: receipt.endpointFingerprint, capabilityEvidence: structuredClone(receipt.capabilityEvidence) }
}
function withFrozenWindowEvidence(current: SafeGenerationModelReceipt, frozen: SafeGenerationModelReceipt): SafeGenerationModelReceipt {
  if (current.modelRevision !== frozen.modelRevision) return current
  const { contextWindowTokens, maxOutputTokens, source } = frozen.capabilityEvidence
  return { ...current, capabilityEvidence: { ...current.capabilityEvidence, contextWindowTokens, maxOutputTokens,
    source: { ...current.capabilityEvidence.source, contextWindowTokens: source.contextWindowTokens, maxOutputTokens: source.maxOutputTokens } } }
}
export interface MainGenerationOwnerDependencies {
  database: Database.Database
  projectId: string
  epoch: string
  assertCurrent: () => void
  leases: ModelExecutionLeaseRegistry
  loadModel: (id: string) => ModelProfile | null
  rememberContextWindow?: (model: ModelProfile, windowTokens: number) => void
  buildBinding: (selection: BeginGenerationRequest & { knowledgeSnapshot?: GenerationKnowledgeSnapshot; finalizedCharacterContextHash?: string; reviewRevisionContext?: ReviewRevisionContext; editorInlineInput?: EditorInlineInput; editorInlineInputTokens?: number; finalizationGenerationSlot?: FinalizationGenerationSlot; graphGenerationInput?: GraphGenerationInput; graphGenerationKey?: string; legacyRosterKey?: string }, model: SafeGenerationModelReceipt, policy: MainGenerationPolicy) => RunBinding
  rebuildBinding: (previous: RunBinding, model: SafeGenerationModelReceipt) => RunBinding
  onSnapshot?: (snapshot: MainGenerationSnapshot) => void
  reasoningReadiness?: ReasoningReadiness
  onRunIdle?: () => void
  onReasoning?: (event: { projectId: string; epoch: string; rootActionId: string; runId: string; attemptId: string; text: string }) => void
  dispatch?: GenerationRunServiceDependencies['dispatch']
  transferOrigin?: () => string | undefined
}

interface ProviderRequest { runId: string; conversationId: string; model: ModelProfile; task: GenerationTask; plan: MainGenerationPlan }

export class ProviderContextLengthError extends Error {
  constructor(readonly windowTokens: number) { super('GENERATION_CONTEXT_LENGTH_EXCEEDED') }
}

const PROVIDER_FAILURE_GENERATION_CODES: Readonly<Record<ProviderFailureCode, GenerationFailureCode>> = {
  LLM_CONTEXT_LENGTH_EXCEEDED: 'GENERATION_CONTEXT_LENGTH_EXCEEDED',
  LLM_AUTH_FAILED: 'GENERATION_PROVIDER_AUTH_FAILED',
  LLM_NO_BALANCE: 'GENERATION_PROVIDER_NO_BALANCE',
  LLM_REQUEST_FAILED: 'GENERATION_PROVIDER_FAILED',
}

const SAFE_CALL_FAILURE_CODES: ReadonlySet<string> = new Set([
  ...GENERATION_FAILURE_CODES,
  REASONING_REJECTED,
  'GENERATION_STREAM_INVALID',
  'GENERATION_PROJECT_CLOSED',
  'GENERATION_CANCELLED',
])

function resolveCallErrorMessage(event: Pick<GenerationAttemptSettledEvent, 'finishReason' | 'failureCode' | 'diagnostics'>): string | undefined {
  const { failureCode, finishReason, diagnostics } = event
  if (!failureCode) {
    return finishReason === 'stop' ? undefined : `finish:${finishReason ?? 'unknown'}`
  }
  if (failureCode === 'GENERATION_PROVIDER_FAILED') {
    if (diagnostics?.errorCode === 'STREAM_INVALID') return 'GENERATION_STREAM_INVALID'
    if (diagnostics?.errorCode === 'PROVIDER_STREAM_ERROR') return 'LLM_STREAM_PROVIDER_ERROR'
    const status = diagnostics?.httpStatus
    if (typeof status === 'number' && Number.isSafeInteger(status) && status >= 400 && status <= 599) {
      return `HTTP_${status}`
    }
    return 'GENERATION_PROVIDER_FAILED'
  }
  return SAFE_CALL_FAILURE_CODES.has(failureCode) ? failureCode : 'GENERATION_PROVIDER_FAILED'
}

export function providerStreamFailureCode(error: string): GenerationFailureCode {
  if (Object.hasOwn(PROVIDER_FAILURE_GENERATION_CODES, error)) return PROVIDER_FAILURE_GENERATION_CODES[error as ProviderFailureCode]
  return error === 'LLM_STREAM_NETWORK_FAILED' || error === 'LLM_STREAM_UNREADABLE' || error === 'LLM_STREAM_INCOMPLETE'
    || transportTimedOut({ errorCode: error, errorName: error })
    || /fetch failed|failed to fetch|network|ECONNRESET|ETIMEDOUT/iu.test(error)
    ? 'NETWORK_ERROR' : 'GENERATION_PROVIDER_FAILED'
}
function toProviderUsage(
  evidence: ProviderUsageEvidence,
  model: ModelProfile,
  plan: MainGenerationPlan,
): GenerationProviderUsage {
  return {
    ...evidence.usage,
    reasoningTokens: evidence.reasoningTokens,
    accounting: evidence.accounting,
    totalIncludesReasoning: evidence.totalIncludesReasoning,
    trusted: plan.trustedUsage && evidence.protocol === model.protocol,
  }
}

async function dispatchProvider(value: unknown, options: Parameters<GenerationRunServiceDependencies['dispatch']>[1]) {
  const { model, task, plan, conversationId } = value as ProviderRequest
  let evidence: ProviderUsageEvidence | null = null
  let finishReason: LLMFinishReason | null = null
  let failureCode: string | null = null
  let rejected = false
  let windowTokens: number | null = null
  const limit = task.purpose === DRAFT_SHORT_OUTLINE_PURPOSE && task.output === 'structured-data'
    ? { controller: new AbortController(), ...createOutlineStreamLimit() } : undefined
  await LLMFactory.getProvider(model).generateStream(model, task.messages.map(message => ({ ...message })), {
    ...plan.options, conversationId, signal: limit ? AbortSignal.any([options.signal, limit.controller.signal]) : options.signal, visibleOnly: true,
    onChunk: text => {
      if (limit?.exceeded(text)) {
        limit.controller.abort()
        limit.controller.signal.throwIfAborted()
      }
      options.onVisible({ kind: 'delta', text })
    },
    onReasoning: options.onReasoning,
    ...(splitsReply(task.purpose) ? { onFinalStart: (offset: number) => {
      limit?.onFinalStart(offset)
      options.onFinalStart?.(offset)
    } } : {}),
    onDiagnostics: options.onDiagnostics,
    onUsageEvidence: value => {
      evidence = value
      options.onUsage?.(toProviderUsage(value, model, plan))
      if (value.reasoningTokens) options.onReasoningUsage?.()
    },
    onReasoningRejected: () => { rejected = true },
    onContextWindow: tokens => { windowTokens = tokens },
    onDone: (text, _usage, reason) => { options.onVisible({ kind: 'cumulative', text }); finishReason = reason },
    onError: error => {
      if (error === PROVIDER_CONTENT_FILTERED && task.purpose.startsWith('finalized-')) finishReason = 'content_filter'
      else failureCode = providerStreamFailureCode(error)
    },
  })
  if (limit?.controller.signal.aborted && !options.signal.aborted) {
    failureCode = null
    finishReason = 'length'
  }
  if (rejected) throw new Error(REASONING_REJECTED)
  if (failureCode === 'GENERATION_CONTEXT_LENGTH_EXCEEDED' && windowTokens !== null) throw new ProviderContextLengthError(windowTokens)
  if (failureCode || finishReason === null) throw new Error(failureCode ?? 'GENERATION_PROVIDER_FAILED')
  const usageEvidence = evidence as ProviderUsageEvidence | null
  return { finishReason, usage: usageEvidence ? toProviderUsage(usageEvidence, model, plan) : null }
}

export function parsePendingRunKey(key: unknown): string | undefined {
  if (typeof key !== 'string') return undefined
  try {
    const parsed: unknown = JSON.parse(key)
    return Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].length > 0 ? parsed[0] : undefined
  } catch {
    return undefined
  }
}

export function createMainGenerationOwner(deps: MainGenerationOwnerDependencies) {
  const runtimeFreeze = readPortableRuntimeFreeze(getCurrentProjectPath())
  const repository = new GenerationRunRepository(() => deps.database, Date.now, (table, recordId) => runtimeFreeze.isFrozen(table, recordId))
  const draftEffects = new GenerationDraftEffects(deps.database, repository)
  const runLeases = new Map<string, string>()
  const volatileReceipts = new Map<string, GenerationExecutionReceipt>()
  const observedReasoningTokens = new Map<string, number>()
  const pending = new Map<string, { hash: string; operation: unknown; promise: Promise<MainGenerationExecuteReceipt> }>()
  const pendingRunIds = () => [...pending.keys()].flatMap(key => {
    const runId = parsePendingRunKey(key)
    return runId ? [runId] : []
  })
  const preparations = new Map<string, { binding: RunBinding; knowledgeSnapshot: GenerationKnowledgeSnapshotV2 }>()
  const learnedWindows = new Map<string, number>()
  const pendingOmittedReasoning = new Map<string, { invocationNonce: string; directives: readonly ProviderReasoningDirective[] }>()
  let closed = false
  const assertCurrent = () => {
    if (closed || !deps.database.open) throw new Error('GENERATION_OWNER_CLOSED')
    deps.assertCurrent()
  }
  const modelReceipt = (binding: RunBinding): SafeGenerationModelReceipt => {
    const value = binding.sourceManifest.modelReceipt as SafeGenerationModelReceipt | undefined
    if (!value || typeof value.modelId !== 'string' || !/^[a-f0-9]{64}$/u.test(value.modelRevision)) throw new Error('GENERATION_MODEL_BINDING_INVALID')
    return value
  }
  const finalizedCharacters = new FinalizedCharacterGeneration(deps.database, repository, { projectId: deps.projectId, epoch: deps.epoch }, assertCurrent, deps.transferOrigin)
  const reviewRevisions = new ReviewRevisionGeneration(deps.database, repository, { projectId: deps.projectId, epoch: deps.epoch }, assertCurrent)
  const handleOf = (run: DurableGenerationRun): MainGenerationRunHandle => ({ projectId: run.binding.projectId,
    epoch: run.binding.epoch, rootActionId: run.rootActionId, runId: run.runId })
  const rootPolicy = (rootActionId: string): MainGenerationPolicy => {
    const runId = runIndexOf(deps.database).runsOfRoot(rootActionId)[0]?.runId
    if (typeof runId !== 'string') throw new Error('GENERATION_ROOT_MISSING')
    const policy = readMainGenerationPolicy(repository.get(runId).binding.sourceManifest.policy)
    if (policy.version !== MAIN_GENERATION_POLICY.version && !isDeepStrictEqual(policy.budget, repository.frozenBudget(rootActionId))
      || repository.characterRosters(rootActionId).some(roster => !isDeepStrictEqual(roster.budget,
        characterRosterBudget(policy, readMainGenerationPolicy(repository.get(roster.runId).binding.sourceManifest.policy), roster.characters))))
      throw new Error('GENERATION_POLICY_BUDGET_MISMATCH')
    return policy
  }
  const sizeCharacterDetails = (run: DurableGenerationRun) => {
    if (repository.characterRosters(run.rootActionId).some(roster => roster.runId === run.runId)) return
    const manifest = runAttempts(run.runId).filter(attempt => attempt.purpose === 'character-architecture-manifest')
      .map(attempt => repository.receipt(attempt.attemptId))
      .filter(receipt => ['settled', 'unknown'].includes(receipt.attempt.status) && receipt.result?.finishReason === 'stop').at(-1)?.artifact
    if (!manifest) return
    const policy = readMainGenerationPolicy(run.binding.sourceManifest.policy)
    if (policy.planning?.kind !== 'architecture') return
    let characters: number
    try { characters = decodeCharacterIdentityManifest(manifest.text).length } catch { return }
    repository.recordCharacterRoster(run.runId, { manifestArtifactId: manifest.artifactId, characters, budget: characterRosterBudget(rootPolicy(run.rootActionId), policy, characters) })
  }
  const requireRun = (handle: MainGenerationRunHandle, execution = false) => {
    assertCurrent()
    const run = repository.get(handle.runId)
    if (run.binding.projectId !== deps.projectId || !isDeepStrictEqual(handleOf(run), handle)) throw new Error('GENERATION_RUN_IDENTITY_MISMATCH')
    if (execution) {
      repository.assertBlueprintRecoveryWritable(run.runId)
      repository.assertPlotOutlineWritable(run.runId)
    }
    if (execution && run.binding.epoch !== deps.epoch) throw new Error('GENERATION_EPOCH_STALE')
    if (repository.isPrivatePlanningHistory(run.runId)) return run
    const policy = readMainGenerationPolicy(run.binding.sourceManifest.policy)
    if (policy.version !== MAIN_GENERATION_POLICY.version && !isDeepStrictEqual(policy.budget, rootPolicy(run.rootActionId).budget))
      throw new Error('GENERATION_POLICY_BUDGET_MISMATCH')
    return run
  }
  const attemptPurpose = (attemptId: string): string => {
    const row = deps.database.prepare('SELECT usage_receipt_json FROM generation_attempts WHERE attempt_id=?').pluck().get(attemptId) as string | undefined
    return row ? String(JSON.parse(row).purpose ?? 'unknown') : 'unknown'
  }
  const runAttempts = (runId: string) => (deps.database.prepare('SELECT attempt_id,invocation_nonce,attempt_json,usage_receipt_json FROM generation_attempts WHERE run_id=? ORDER BY rowid').all(runId) as { attempt_id: string; invocation_nonce: string; attempt_json: string; usage_receipt_json: string }[])
    .filter(row => !JSON.parse(row.attempt_json).supersededByCompatibilityRetry)
    .map(row => ({ attemptId: row.attempt_id, invocationNonce: row.invocation_nonce, status: String(JSON.parse(row.attempt_json).status),
      purpose: String(JSON.parse(row.usage_receipt_json).purpose ?? 'unknown') }))
  const readFailedShortOutlineTask = (run: DurableGenerationRun, failedAttemptId: string): GenerationTask => {
    const decision = run.binding.sourceManifest.materialDecision as MaterialDecisionReceipt | undefined
    const first = runAttempts(run.runId)[0]
    if (run.binding.sourceManifest.operation !== 'chapter-draft' || !decision?.shortOutlinePromptHash
      || !first || first.attemptId !== failedAttemptId || first.purpose !== DRAFT_SHORT_OUTLINE_PURPOSE)
      throw new Error('GENERATION_DRAFT_SHORT_OUTLINE_RETRY_UNAVAILABLE')
    const receipt = volatileReceipts.get(failedAttemptId) ?? repository.receipt(failedAttemptId)
    if (receipt.attempt.status !== 'settled' || receipt.failureCode || receipt.unsavedTail || !receipt.artifact
      || !(receipt.result?.finishReason === 'length' || receipt.result?.finishReason === 'stop' && !receipt.artifact.text.trim()))
      throw new Error('GENERATION_DRAFT_SHORT_OUTLINE_RETRY_UNAVAILABLE')
    const usage: { replayTask?: GenerationTask; requestHash?: string } = JSON.parse(deps.database.prepare('SELECT usage_receipt_json FROM generation_attempts WHERE attempt_id=?').pluck().get(failedAttemptId) as string)
    const task = usage.replayTask
    if (!task) throw new Error('GENERATION_DRAFT_SHORT_OUTLINE_TASK_INVALID')
    assertSemanticGenerationTask(task)
    const prompts = task.messages.filter(message => message.role === 'user')
    if (task.purpose !== DRAFT_SHORT_OUTLINE_PURPOSE || task.output !== 'visible-text' || prompts.length !== 1
      || textHash(prompts[0]!.content) !== decision.shortOutlinePromptHash
      || textHash(JSON.stringify([task, run.binding.fingerprint.modelLeaseRevision, run.binding.fingerprint.policyHash])) !== usage.requestHash)
      throw new Error('GENERATION_DRAFT_SHORT_OUTLINE_TASK_INVALID')
    if (!compareGenerationSourceBindings(run.binding, deps.rebuildBinding(run.binding, currentModelReceipt(run.binding))))
      throw new Error('GENERATION_SOURCE_CHANGED')
    return task
  }
  const assertShortOutlineRetryAvailable = (run: DurableGenerationRun, failedAttemptId: string) => {
    const task = readFailedShortOutlineTask(run, failedAttemptId)
    const budget = repository.budget(run.rootActionId)
    if (runAttempts(run.runId).length !== 1 || repository.readVisibleComposition(run.runId) || draftEffects.readCommit(run.runId)
      || !['running', 'paused', 'failed'].includes(run.status) || !['active', 'paused'].includes(budget.root.status)
      || budget.blockedCode || budget.attempts.some(attempt => ['reserved', 'dispatch-marked'].includes(attempt.status))
      || budget.attempts.filter(attempt => attempt.status !== 'cancelled-before-dispatch').length >= budget.policy.maxPhysicalRequests
      || budget.activeElapsedMs >= budget.policy.maxActiveElapsedMs)
      throw new Error('GENERATION_DRAFT_SHORT_OUTLINE_RETRY_UNAVAILABLE')
    return task
  }
  const shortOutlineRetry = (run: DurableGenerationRun): ShortOutlineRetry => {
    const failedAttemptId = runAttempts(run.runId)[0]?.attemptId
    if (failedAttemptId) {
      try { assertShortOutlineRetryAvailable(run, failedAttemptId); return { kind: 'available', failedAttemptId } }
      catch { return { kind: 'unavailable' } }
    }
    return { kind: 'unavailable' }
  }
  const completedReconciliationOutput = (runId: string): string | null => {
    for (const attempt of runAttempts(runId).filter(item => item.purpose === DRAFT_RECONCILE_PURPOSE).reverse()) {
      const receipt = volatileReceipts.get(attempt.attemptId) ?? repository.receipt(attempt.attemptId)
      if (!receipt.failureCode && receipt.result?.finishReason === 'stop' && receipt.artifact?.text) return receipt.artifact.text
    }
    return null
  }
  const shortOutlineContext = (run: DurableGenerationRun): GenerationRecoveryContext['draftShortOutline'] => {
    const decision = run.binding.sourceManifest.materialDecision as MaterialDecisionReceipt | undefined
    if (!decision?.shortOutlinePromptHash) return undefined
    const attempts = runAttempts(run.runId).filter(attempt => attempt.status !== 'cancelled-before-dispatch')
    const outlines = attempts.filter(attempt => attempt.purpose === DRAFT_SHORT_OUTLINE_PURPOSE)
    const receipts = outlines.map(attempt => repository.receipt(attempt.attemptId))
    const structured = generationOutputFor(run.binding.sourceManifest.outputContract, DRAFT_SHORT_OUTLINE_PURPOSE) === 'structured-data'
    const finished = receipts.filter(receipt => ['settled', 'unknown'].includes(receipt.attempt.status)
      && !receipt.failureCode && !receipt.unsavedTail && receipt.artifact)
    const completed = finished.find(receipt => receipt.result?.finishReason === 'stop' && receipt.artifact?.text.trim())
    const firstDraft = attempts.find(attempt => attempt.purpose === 'chapter-draft')
    const usage = firstDraft ? deps.database.prepare('SELECT usage_receipt_json FROM generation_attempts WHERE attempt_id=?').pluck().get(firstDraft.attemptId) as string : null
    const saved = usage ? JSON.parse(usage) as { replayTask?: GenerationTask; requestHash?: string } : null
    const initialDraftTask = saved?.replayTask
    const { modelLeaseRevision, policyHash } = run.binding.fingerprint
    if (initialDraftTask && textHash(JSON.stringify([initialDraftTask, modelLeaseRevision, policyHash])) !== saved.requestHash)
      throw new Error('GENERATION_MATERIAL_PROMPT_MISMATCH')
    const output = completed?.artifact && splitDraftReply(completed.artifact, DRAFT_SHORT_OUTLINE_PURPOSE)
    const skipped = structured && finished.some(receipt => receipt.result?.finishReason === 'length'
      || receipt.result?.finishReason === 'stop' && !isDraftShortOutlinePlan(output?.kept ?? ''))
    return { artifactIds: receipts.flatMap(receipt => receipt.artifact ? [receipt.artifact.artifactId] : []),
      completedOutput: skipped ? null : output?.kept ?? null, promptHash: decision.shortOutlinePromptHash,
      ...(structured ? { structured: true, skipped } : {}), retry: structured ? { kind: 'unavailable' } : shortOutlineRetry(run),
      ...(initialDraftTask && output?.legacyKept ? { legacyCompletedOutput: output.legacyKept } : {}),
      ...(initialDraftTask ? { initialDraftTask } : {}) }
  }
  const persistedOutlineBlock = (task: GenerationTask, outline: NonNullable<GenerationRecoveryContext['draftShortOutline']>,
    promptHash: string, use: 'replay' | 'retry' | 'continue') => {
    const users = task.messages.filter(message => message.role === 'user')
    if (users.length !== 1) return null
    const prompt = users[0]!.content
    if (outline.skipped) return textHash(prompt) === promptHash ? '' : null
    if (!outline.completedOutput) return null
    const skill = task.promptBudget?.sections.find(section => section.sectionName === 'writing-skill')
    const prefix = skill ? skill.finalText + '\n\n' : ''
    if (!prompt.startsWith(prefix)) return null
    for (const language of ['zh-CN', 'en-US'] as const) {
      const block = outline.structured ? draftShortOutlineBlock(language, outline.completedOutput)
        : savedDraftShortOutlineBlock(language, prompt, outline.completedOutput, outline.legacyCompletedOutput, use === 'retry' ? 'retry' : 'restore')
      const suffix = '\n\n' + (block ?? renderDraftShortOutlineBlock(language, outline.legacyCompletedOutput ?? outline.completedOutput))
      if (!prompt.endsWith(suffix)) continue
      const base = prompt.slice(0, -suffix.length)
      if (textHash(base) !== promptHash) return null
      if (use !== 'replay' && textHash(prefix + legacyDraftShortOutlinePrompt(language, base.slice(prefix.length))) === outline.promptHash)
        return legacyDraftShortOutlineBlock(language, outline.completedOutput)
      return block
    }
    return null
  }
  const legacyBatchRetryTask = (run: DurableGenerationRun, outline: NonNullable<GenerationRecoveryContext['draftShortOutline']>, nonce: string) => {
    const original = outline.initialDraftTask
    if (!original || !outline.completedOutput || !run.binding.sourceManifest.batchId) return null
    const drafts = runAttempts(run.runId).filter(item => item.status !== 'cancelled-before-dispatch' && item.purpose === 'chapter-draft')
    const existing = drafts.findIndex(item => item.invocationNonce === nonce)
    if (existing < 0 && (repository.readVisibleComposition(run.runId) || draftEffects.readCommit(run.runId))) return null
    const previous = existing < 0 ? drafts : drafts.slice(0, existing)
    if (!previous.length || previous.some(item => {
      const receipt = volatileReceipts.get(item.attemptId) ?? repository.receipt(item.attemptId)
      return receipt.unsavedTail || !receipt.artifact || receipt.artifact.text.trim() || receipt.result?.finishReason != null
        || receipt.failureCode !== 'NETWORK_ERROR' && receipt.failureCode !== 'GENERATION_PROVIDER_FAILED'
    })) return null
    const expected = structuredClone(original)
    const users = expected.messages.filter(message => message.role === 'user')
    if (users.length !== 1) return null
    const user = users[0]!
    const skill = expected.promptBudget?.sections.find(section => section.sectionName === 'writing-skill')
    const prefix = skill ? skill.finalText + '\n\n' : ''
    const bytes = () => new TextEncoder().encode(expected.messages.map(message => message.content).join('')).byteLength
    if (!user.content.startsWith(prefix) || expected.promptBudget && (!skill || expected.promptBudget.limitUtf8Bytes !== bytes())) return null
    for (const language of ['zh-CN', 'en-US'] as const) {
      const suffix = '\n\n' + renderDraftShortOutlineBlock(language, outline.legacyCompletedOutput ?? outline.completedOutput)
      if (!user.content.endsWith(suffix)) continue
      const base = user.content.slice(prefix.length, -suffix.length)
      if (textHash(prefix + legacyDraftShortOutlinePrompt(language, base)) !== outline.promptHash) return null
      user.content = prefix + base + '\n\n' + legacyDraftShortOutlineBlock(language, outline.completedOutput)
      if (expected.promptBudget) expected.promptBudget.limitUtf8Bytes = bytes()
      return expected
    }
    return null
  }
  const snapshotOf = (receipt: GenerationExecutionReceipt, visiblePurpose?: { purpose: string }): MainGenerationSnapshot | null => {
    const artifact = receipt.artifact
    if (!artifact) return null
    const terminal = ['settled', 'unknown', 'cancelled-before-dispatch'].includes(receipt.attempt.status)
    const status = !terminal ? 'running' : receipt.failureCode ? 'failed' : receipt.result?.finishReason === 'stop' ? 'completed'
      : receipt.attempt.status === 'cancelled-before-dispatch' || receipt.run.status === 'cancelled' ? 'cancelled'
        : receipt.result?.finishReason ? 'failed' : 'unknown'
    const compositionEligible = ['settled', 'unknown'].includes(receipt.attempt.status) && !receipt.failureCode
      && receipt.run.status !== 'cancelled' && ['stop', 'length'].includes(receipt.result?.finishReason ?? '')
      && Boolean(artifact.text.trim()) && (visiblePurpose !== undefined || deps.database.prepare("SELECT 1 FROM generation_artifacts WHERE artifact_id=? AND status<>'discarded'").pluck().get(artifact.artifactId) === 1)
      && ![DRAFT_RECONCILE_PURPOSE, DRAFT_SHORT_OUTLINE_PURPOSE].includes((visiblePurpose?.purpose ?? attemptPurpose(receipt.attempt.attemptId)) as typeof DRAFT_RECONCILE_PURPOSE)
    return { ...handleOf(receipt.run), epoch: artifact.epoch, artifactId: artifact.artifactId, attemptId: artifact.attemptId,
      ...(receipt.diagnostics ? { diagnostics: receipt.diagnostics } : {}),
      revision: artifact.revision, durableRevision: artifact.revision, text: artifact.text, textHash: artifact.textHash, status, compositionEligible,
      ...(artifact.finalStart !== undefined ? { finalStart: artifact.finalStart } : {}) }
  }
  const providerDispatch = deps.dispatch ?? dispatchProvider
  const learnContextWindow = ({ runId, task, model }: ProviderRequest, windowTokens: number) => {
    deps.rememberContextWindow?.(model, windowTokens)
    const budget = (repository.get(runId).binding.sourceManifest.materialDecision as MaterialDecisionReceipt | undefined)?.budget
    if (budget && [DRAFT_SHORT_OUTLINE_PURPOSE, 'chapter-draft'].includes(task.purpose)
      && tightenMaterialBudget(budget, windowTokens).inputTokens < budget.inputTokens) learnedWindows.set(runId, windowTokens)
  }
  const recordedDispatch: GenerationRunServiceDependencies['dispatch'] = async (request, options) => {
    const { runId, model } = request as ProviderRequest
    const omitted = pendingOmittedReasoning.get(runId)
    if (omitted) {
      pendingOmittedReasoning.delete(runId)
      ignoreFailureSync('Failed to persist omitted reasoning directives', () =>
        imports.recordOmittedReasoningByInvocation(runId, omitted.invocationNonce, omitted.directives))
    }
    try {
      let observed = false
      const observe = () => {
        if (observed || options.signal.aborted || !deps.reasoningReadiness) return
        observed = true
        const fingerprint = resolveAutoProbeFingerprint(model)
        if (fingerprint) deps.reasoningReadiness.invalidateNegativeCache(model.id, fingerprint, model.apiKey)
      }
      const result = await providerDispatch(request, { ...options, onReasoningUsage: observe, onReasoning: text => {
        if (text.trim()) observe()
        options.onReasoning?.(text)
      } })
      if (result.usage) options.onUsage?.(result.usage)
      if (result.usage?.reasoningTokens) observe()
      return result
    } catch (error) {
      if (error instanceof ProviderContextLengthError) learnContextWindow(request as ProviderRequest, error.windowTokens)
      throw error
    }
  }
  const recordSettledCall = (event: GenerationAttemptSettledEvent) => {
    const { model, task } = event.providerRequest as ProviderRequest
    const usage = event.usage
    const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
    const observedReasoning = usage === null ? null : count(usage.reasoningTokens)
    if (observedReasoning !== null && observedReasoning > 0) {
      if (observedReasoningTokens.size >= 256) observedReasoningTokens.delete(observedReasoningTokens.keys().next().value!)
      observedReasoningTokens.set(event.attemptId, observedReasoning)
    }
    const completion = usage === null ? null : count(usage.completionTokens)
    const reasoning = usage?.accounting !== 'separately-billed' || usage.reasoningTokens === null ? 0 : count(usage.reasoningTokens)
    const completionTokens = completion === null || reasoning === null ? null : completion + reasoning
    const errorMessage = resolveCallErrorMessage(event)
    const success = errorMessage === undefined
    if (!success) {
      const httpStatus = event.diagnostics?.httpStatus
      console.warn(
        '[AI Novel Writer] LLM call did not complete.',
        httpStatus !== undefined
          ? { purpose: task.purpose, code: errorMessage, httpStatus }
          : { purpose: task.purpose, code: errorMessage },
      )
    }
    try {
      LLMHistoryRepository.logCall({
        modelId: model.id,
        modelName: model.name || recordedModelName(model.modelName),
        purpose: task.purpose,
        promptTokens: usage?.promptTokens ?? null,
        completionTokens,
        totalTokens: usage?.totalTokens ?? null,
        durationMs: Math.max(0, event.endedAt - event.startedAt),
        success,
        errorMessage,
      }, deps.database)
    } catch (error) { console.warn('[AI Novel Writer] LLM call statistics were not recorded.', error) }
  }
  const service = createGenerationRunService({ repository, dispatch: recordedDispatch, onAttemptSettled: recordSettledCall,
    onReasoning: event => deps.onReasoning?.({ projectId: deps.projectId, epoch: deps.epoch, ...event }),
    validateRecovery: async (previous, next) => {
      assertCurrent()
      const current = deps.rebuildBinding(previous, currentModelReceipt(previous))
      return isDeepStrictEqual(current, next)
    },
    onSnapshot: event => {
      if (closed || event.storageFailed) return
      const snapshot = snapshotOf(repository.receipt(event.attemptId))
      if (snapshot) deps.onSnapshot?.({ ...snapshot, ...(event.diagnostics ? { diagnostics: event.diagnostics } : {}) })
    },
  })
  service.recoverInterrupted()
  const stopRootOf = (run: DurableGenerationRun, stop: (rootActionId: string) => void) => { if (run.status !== 'cancelled') stop(run.rootActionId) }
  function currentModelReceipt(binding: RunBinding): SafeGenerationModelReceipt {
    const model = deps.loadModel(modelReceipt(binding).modelId)
    if (!model) throw new Error('GENERATION_MODEL_MISSING')
    return withFrozenWindowEvidence(safeGenerationModelReceipt(createModelExecutionLeaseReceipt(model, { leaseId: 'read-only-evidence', createdAt: 0, expiresAt: 0 })), modelReceipt(binding))
  }
  const modelRemoved = (run: DurableGenerationRun): boolean => !deps.loadModel(modelReceipt(run.binding).modelId)
  const assertModelSettingsReadable = (run: DurableGenerationRun): void => { deps.loadModel(modelReceipt(run.binding).modelId) }
  const replaceableModelRemoved = (run: DurableGenerationRun): boolean => modelRemoved(run) && (!!run.binding.sourceManifest.importSlot
    || !!run.binding.sourceManifest.finalizationGenerationContextHash && repository.budget(run.rootActionId).root.operation !== 'batch-chapters')
  const rebuildForFinishedResult = (run: DurableGenerationRun): RunBinding =>
    deps.rebuildBinding(run.binding, replaceableModelRemoved(run) ? modelReceipt(run.binding) : currentModelReceipt(run.binding))
  const finishedResultCurrent = (run: DurableGenerationRun): boolean => compareGenerationSourceBindings(run.binding, rebuildForFinishedResult(run))
  const readRunOutputs = (run: DurableGenerationRun) => {
    const { budget, plotOutline, attempts } = repository.readRunView(run.runId)
    const visibleIds = new Map(attempts.filter(item => item.candidate).map(item => [item.receipt.artifact!.artifactId, { purpose: item.usage.purpose ?? 'unknown' }]))
    const receipts = attempts.map(item => volatileReceipts.get(item.receipt.attempt.attemptId) ?? item.receipt)
    const candidates = receipts
      .filter(receipt => receipt.run.runId === run.runId && receipt.artifact && visibleIds.has(receipt.artifact.artifactId))
      .map(receipt => ({ ...snapshotOf(receipt, visibleIds.get(receipt.artifact!.artifactId))!, fingerprint: receipt.artifact!.fingerprint, nonReplayable: true as const }))
    return { budget, plotOutline, receipts, candidates }
  }
  const viewOf = (run: DurableGenerationRun): MainGenerationRunView => {
    const { budget, plotOutline, receipts, candidates } = readRunOutputs(run)
    const artifacts = candidates.filter(artifact => artifact.epoch === run.binding.epoch)
    const budgetDiagnostics: NonNullable<MainGenerationRunView['budgetDiagnostics']> = receipts.map(receipt => {
      const attempt = receipt.attempt
      const usage = receipt.result?.usage
      return {
        attemptId: attempt.attemptId, runId: receipt.run.runId, plannerVersion: receipt.budgetDecision?.policyVersion,
        requestedOutputTokens: attempt.requestedOutputTokens,
        reservedTokens: attempt.reservedTokens,
        actualState: attempt.status === 'cancelled-before-dispatch' ? 'not-dispatched' : attempt.status === 'settled' ? 'settled' : ['reserved', 'dispatch-marked'].includes(attempt.status) ? 'reserved' : 'unknown',
        actual: usage?.trusted ? { input: usage.inputTokens ?? null, completion: usage.completionTokens ?? null,
          reasoning: usage.reasoningTokens ?? null, total: usage.actualTokens ?? null } : null,
        finishReason: receipt.result?.finishReason ?? null, failureCode: receipt.failureCode ?? budget.blockedCode,
        reasons: receipt.budgetDecision?.reasons ?? [],
      }
    })
    return { handle: handleOf(run), status: run.status as MainGenerationRunView['status'], operation: run.binding.sourceManifest.operation as string,
      ...(plotOutline ? { plotOutline } : {}),
      budgetDiagnostics,
      nonReplayable: run.binding.epoch !== deps.epoch || run.status !== 'running' || !!budget.blockedCode
        || repository.isPrivatePlanningHistory(run.runId) || !!repository.readPlanningContinuation(run.runId)
        || !!(plotOutline && repository.readPlotOutlineAuthorEdit(run.runId)),
      ledger: { policy: budget.policy, tokenLiability: budget.attempts.reduce((sum, attempt) => sum + tokenLiability(attempt), 0),
        physicalRequests: budget.attempts.filter(attempt => attempt.status !== 'cancelled-before-dispatch').length,
        activeElapsedMs: budget.activeElapsedMs, blockedCode: budget.blockedCode }, artifacts, candidates,
      unsavedTails: service.readUnsavedTails().filter(tail => budget.attempts.some(attempt => attempt.attemptId === tail.attemptId)) }
  }
  const newestFirst = (candidates: string) => deps.database.prepare('SELECT run_id FROM generation_runs WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY created_at_ms DESC, rowid DESC')
    .pluck().all(candidates) as string[]
  const runSummaries = (operations: readonly string[], skip?: ReadonlySet<string>, unreadable?: () => void) =>
    newestFirst(candidateRunIds(runIndexOf(deps.database).lookup(click => operations.includes(click.operation)), { skip, unidentified: 'include' })).flatMap(runId => {
      const run = repository.runIdentity(runId)
      if (!run) { unreadable?.(); return [] }
      const { projectId, epoch, operation } = run
      if (projectId !== deps.projectId || epoch === undefined || operation === undefined || !operations.includes(operation)) return []
      return { handle: { projectId, epoch, rootActionId: run.rootActionId, runId }, status: run.status as MainGenerationRunView['status'],
        operation, batchId: run.batchId, batchRoot: run.batchRoot }
    })
  const sameClick = (uiActionNonce: string, operations: readonly string[]) => deps.database.prepare(`SELECT r.run_id FROM generation_runs r
      JOIN generation_roots g ON g.root_action_id=r.root_action_id WHERE json_extract(g.action_json,'$.projectId')=?
      AND json_extract(g.action_json,'$.uiActionNonce')=? AND json_extract(g.action_json,'$.operation') IN (SELECT value FROM json_each(?))`)
    .pluck().all(deps.projectId, uiActionNonce, JSON.stringify(operations)) as string[]
  const list = (operations: readonly string[]): MainGenerationRunSummary[] => {
    assertCurrent()
    if (!Array.isArray(operations) || !operations.length || operations.length > 16 || operations.some(operation => typeof operation !== 'string' || !operation))
      throw new Error('GENERATION_LIST_OPERATIONS_INVALID')
    return runSummaries(operations).map(({ handle, status, operation }) => ({ handle, status, operation }))
  }
  const preparationProjection = (binding: RunBinding, excludeKnowledge = false) => ({
    manifest: Object.fromEntries(Object.entries(binding.sourceManifest).filter(([key]) => !['selectedDraftIds', 'selectedFinalizedDraftIds', 'materialDecision', 'materialDecisionHash', ...(excludeKnowledge ? ['knowledgeSnapshot'] : [])].includes(key))),
    fingerprint: Object.fromEntries(Object.entries(binding.fingerprint).filter(([key]) => !['contextSnapshotHash', 'dependencyHash'].includes(key))),
    sources: binding.sourceRefs.filter(ref => !/^(draft|finalized):/.test(ref.sourceId) && (!excludeKnowledge || !/^(kb:|knowledge-selection$)/.test(ref.sourceId))),
  })
  const materialDecisionProjection = (binding: RunBinding) => ({
    manifest: Object.fromEntries(Object.entries(binding.sourceManifest)
      .filter(([key]) => key !== 'materialDecision' && key !== 'materialDecisionHash')),
    fingerprint: Object.fromEntries(Object.entries(binding.fingerprint).filter(([key]) => key !== 'contextSnapshotHash')),
    sources: binding.sourceRefs,
  })
  const preparationMatches = (previous: RunBinding, current: RunBinding, excludeKnowledge = false) =>
    isDeepStrictEqual(preparationProjection(previous, excludeKnowledge), preparationProjection(current, excludeKnowledge))
    && previous.sourceRefs.filter(ref => /^(draft|finalized):/.test(ref.sourceId))
      .every(ref => isDeepStrictEqual(ref, current.sourceRefs.find(candidate => candidate.sourceId === ref.sourceId)))
  const preparedKnowledge = (preparationId: string): GenerationKnowledgeSnapshot => {
    assertCurrent()
    const prepared = preparations.get(preparationId)
    if (!prepared) throw new Error('GENERATION_DRAFT_PREPARATION_REQUIRED')
    return structuredClone(prepared.knowledgeSnapshot)
  }
  const draftPreparation = (request: PrepareDraftContextRequest, knowledgeSnapshot?: GenerationKnowledgeSnapshotV2): { binding: RunBinding; model: ModelProfile } => {
    assertCurrent()
    if (!request || !isKnowledgeQuery(request.query) || knowledgeSnapshot && !isDeepStrictEqual(request.query, knowledgeSnapshot.query)
      || Object.keys(request).some(key => !['chapterNumber', 'modelId', 'promptKeys', 'skillStages', 'authorInputs', 'query', 'selectedDraftIds', 'batchId', 'characterRosterRevision', 'contextWindowRetryOf', 'outputOverrides'].includes(key))) throw new Error('GENERATION_DRAFT_PREPARATION_INVALID')
    if (request.characterRosterRevision !== undefined
      && request.characterRosterRevision !== deps.database.prepare("SELECT revision FROM character_roster_meta WHERE id='main'").pluck().get()) throw new Error('GENERATION_DRAFT_PREPARATION_CHANGED')
    const model = deps.loadModel(request.modelId)
    if (!model) throw new Error('GENERATION_MODEL_MISSING')
    const receipt = safeGenerationModelReceipt(createModelExecutionLeaseReceipt(model, { leaseId: 'read-only-evidence', createdAt: 0, expiresAt: 0 }))
    const selection = { operation: 'chapter-draft', uiActionNonce: 'prepare-only', modelId: request.modelId, chapterNumber: request.chapterNumber,
      selectedDraftIds: request.selectedDraftIds, selectedFinalizedDraftIds: [], selectedBlueprintChapterNumbers: Array.from({ length: 6 }, (_, index) => request.chapterNumber + index),
      promptKeys: request.promptKeys, skillStages: request.skillStages, authorInputs: request.authorInputs, output: 'visible-text' as const, outputOverrides: request.outputOverrides,
      ...(request.batchId ? { batchId: request.batchId } : {}), ...(knowledgeSnapshot ? { knowledgeSnapshot: structuredClone(knowledgeSnapshot) } : {}) }
    const policy = request.batchId ? rootPolicy(draftEffects.readBatch(request.batchId, deps.projectId).rootHandle.rootActionId)
      : newMainGenerationPolicy(selection, model)
    return { binding: deps.buildBinding(selection, receipt, policy), model }
  }
  const draftPreparationBinding = (request: PrepareDraftContextRequest, knowledgeSnapshot?: GenerationKnowledgeSnapshotV2): RunBinding => draftPreparation(request, knowledgeSnapshot).binding
  const prepareDraftContext = (request: PrepareDraftContextRequest, knowledgeSnapshot: GenerationKnowledgeSnapshotV2, beforeKnowledgeRead?: RunBinding): PreparedDraftContext => {
    const { binding, model, selectedDrafts } = deps.database.transaction(() => {
      const { binding, model } = draftPreparation(request, knowledgeSnapshot)
      if (beforeKnowledgeRead && !preparationMatches(beforeKnowledgeRead, binding, true)) throw new Error('GENERATION_DRAFT_PREPARATION_CHANGED')
      const selectedDrafts = request.selectedDraftIds.map(draftId => {
        const row = deps.database.prepare('SELECT d.chapter_number,d.version,c.body FROM drafts d JOIN contents c ON c.id=d.content_id WHERE d.id=?').get(draftId) as { chapter_number: number; version: number; body: string }
        return { draftId, chapterNumber: row.chapter_number, version: row.version, contentHash: textHash(row.body), content: row.body }
      })
      return { binding, model, selectedDrafts }
    })()
    const budget = resolveMaterialBudget(model, (binding.sourceManifest.policy as MainGenerationPolicy).budget.maxOutputPerRequest)
    const learned = request.contextWindowRetryOf ? learnedWindows.get(requireRun(request.contextWindowRetryOf).runId) : undefined
    const materialBudget = learned === undefined ? budget : tightenMaterialBudget(budget, learned)
    const preparationId = randomUUID()
    if (preparations.size >= 64) preparations.delete(preparations.keys().next().value!)
    preparations.set(preparationId, { binding, knowledgeSnapshot: structuredClone(knowledgeSnapshot) })
    return { preparationId, knowledgeSnapshot: structuredClone(knowledgeSnapshot), selectedDrafts, materialBudget }
  }
  const begin = (selection: BeginGenerationRequest & { editorInlineInput?: EditorInlineInput; finalizationGenerationSlot?: FinalizationGenerationSlot; finalizationRefreshMode?: boolean; graphGenerationInput?: GraphGenerationInput; graphGenerationKey?: string; legacyRosterKey?: string }, batchInitialization = false, editorInitialization = false, finalizationInitialization = false, graphInitialization = false, legacyInitialization = false): MainGenerationRunView => {
    assertCurrent()
    if (!selection || typeof selection.operation !== 'string' || !/^[a-z0-9][a-z0-9:_-]{0,127}$/u.test(selection.operation)
      || !Array.isArray(selection.promptKeys) || selection.promptKeys.length === 0
      || Object.hasOwn(selection, 'parentRootActionId') && (typeof selection.parentRootActionId !== 'string' || !selection.parentRootActionId.trim())
      || selection.replacesRunId !== undefined && !selection.batchId
      || typeof selection.uiActionNonce !== 'string' || !selection.uiActionNonce.trim() || selection.uiActionNonce.length > 256
      || Object.keys(selection).some(key => !['operation', 'uiActionNonce', 'modelId', 'chapterNumber', 'selectedDraftIds', 'selectedFinalizedDraftIds', 'selectedBlueprintChapterNumbers', 'promptKeys', 'skillStages', 'authorInputs', 'output', 'outputOverrides', 'parentRootActionId', 'continueDirectoryOperationId', 'batchId', 'batchIntent', 'replacesRunId', 'preparationId', 'finalizedCharacterContextId', 'reviewRevisionContextId', 'materialDecision', 'importSlot', 'importExecution', 'importBlueprintRetryMode', ...(editorInitialization ? ['editorInlineInput'] : []), ...(finalizationInitialization ? ['finalizationGenerationSlot', 'finalizationRefreshMode'] : []), ...(graphInitialization ? ['graphGenerationInput', 'graphGenerationKey'] : []), ...(legacyInitialization ? ['legacyRosterKey'] : [])].includes(key))) throw new Error('GENERATION_BEGIN_INVALID')
    if (selection.operation === 'editor-inline' && !editorInitialization) throw new Error('GENERATION_EDITOR_ADMISSION_REQUIRED')
    if (['finalized-chapter-notes', 'finalized-character-state'].includes(selection.operation) && !finalizationInitialization) throw new Error('GENERATION_FINALIZATION_ADMISSION_REQUIRED')
    if (Object.values(graphOperations).includes(selection.operation as typeof graphOperations[keyof typeof graphOperations]) && !graphInitialization) throw new Error('GENERATION_GRAPH_ADMISSION_REQUIRED')
    if (selection.operation === 'legacy-character-roster-repair' && !legacyInitialization) throw new Error('GENERATION_LEGACY_ADMISSION_REQUIRED')
    const importAdmission = imports.admit(selection)
    if (importAdmission?.existing) return viewOf(importAdmission.existing)
    if (importAdmission) selection = { ...selection, uiActionNonce: importSlotNonce(importGenerationSlotKey(selection.importSlot!), importAdmission.retryOf),
      parentRootActionId: importAdmission.parentRootActionId, ...(importAdmission.modelId ? { modelId: importAdmission.modelId } : {}) }
    if (selection.operation === 'agent-round') throw new Error('GENERATION_AGENT_ADMISSION_REQUIRED')
    if (selection.parentRootActionId && repository.budget(selection.parentRootActionId).root.operation === 'agent-round') throw new Error('GENERATION_AGENT_REGISTRATION_REQUIRED')
    if (selection.parentRootActionId && repository.budget(selection.parentRootActionId).root.operation === 'editor-inline') throw new Error('GENERATION_EDITOR_CHILD_FORBIDDEN')
    if (selection.parentRootActionId && Object.values(graphOperations).includes(repository.budget(selection.parentRootActionId).root.operation as typeof graphOperations[keyof typeof graphOperations])) throw new Error('GENERATION_GRAPH_CHILD_FORBIDDEN')
    if (selection.parentRootActionId && repository.budget(selection.parentRootActionId).root.operation === 'legacy-character-roster-repair') throw new Error('GENERATION_LEGACY_CHILD_FORBIDDEN')
    generationOutputContract(selection)
    const finalizedCharacterContextHash = finalizedCharacters.admit(selection)
    const reviewRevision = reviewRevisions.admit(selection)
    if (selection.batchIntent && !batchInitialization) throw new Error('GENERATION_BATCH_INTENT_MAIN_ONLY')
    const batch = selection.batchId ? draftEffects.readBatch(selection.batchId, deps.projectId) : undefined
    if (batch) {
      if (selection.parentRootActionId !== batch.rootHandle.rootActionId || selection.operation !== 'chapter-draft'
        || selection.modelId !== batch.models.drafting || selection.chapterNumber !== batch.nextChapterNumber || selection.batchIntent || selection.continueDirectoryOperationId
        || batch.completedChapters.some(item => item.chapterNumber === selection.chapterNumber)) throw new Error('GENERATION_BATCH_PROGRESS_CONFLICT')
      const predecessor = batch.completedChapters.find(item => item.chapterNumber === selection.chapterNumber! - 1)
      if (selection.selectedDraftIds.some(id => id !== predecessor?.draftId || batch.mode !== 'draft_review')) throw new Error('GENERATION_BATCH_LINEAGE_INVALID')
      if (predecessor && batch.mode === 'draft_review' && !selection.selectedDraftIds.includes(predecessor.draftId)) throw new Error('GENERATION_BATCH_LINEAGE_INVALID')
      if (predecessor && batch.mode === 'auto_finalize' && !selection.selectedFinalizedDraftIds.includes(predecessor.draftId)) throw new Error('GENERATION_BATCH_LINEAGE_INVALID')
      for (const input of batch.authorInputs) {
        if (!isDeepStrictEqual(input, selection.authorInputs?.find(item => item.id === input.id))) throw new Error('GENERATION_BATCH_AUTHOR_INPUT_CHANGED')
      }
    }
    const continuation = selection.continueDirectoryOperationId === undefined ? undefined
      : repository.readDirectoryProgress(selection.continueDirectoryOperationId)
    if (selection.continueDirectoryOperationId !== undefined && (!continuation?.remainingRange || selection.parentRootActionId
      || selection.output !== 'structured-data'
      || Array.from({ length: continuation.remainingRange.endChapter - continuation.remainingRange.startChapter + 1 }, (_, index) => continuation.remainingRange!.startChapter + index)
        .some(chapter => !selection.selectedBlueprintChapterNumbers?.includes(chapter)))) throw new Error('GENERATION_DIRECTORY_CONTINUATION_INVALID')
    if (continuation) {
      const originalInputs = repository.get(continuation.sourceHandle.runId).binding.sourceManifest.authorInputs as GenerationAuthorInput[] | undefined
      for (const id of ['directory:author-config', 'directory:pacing-guidance']) {
        const original = originalInputs?.find(input => input.id === id)
        if (!original || !isDeepStrictEqual(original, selection.authorInputs?.find(input => input.id === id)))
          throw new Error('GENERATION_DIRECTORY_AUTHOR_INPUT_CHANGED')
      }
    }
    const lease = deps.leases.begin(selection.modelId)
    try {
      const parentRootActionId = continuation?.sourceHandle.rootActionId ?? selection.parentRootActionId
      const scope = planningGenerationScope(selection)
      if (scope) {
        const rangeEnd = scope.kind === 'directory' ? scope.requestedRange.endChapter : scope.intent.synopsisRange?.to
        if (rangeEnd !== undefined && rangeEnd > (ProjectCoreRepository.get(deps.database)?.totalChapters ?? 0))
          throw new Error('GENERATION_PLANNING_RANGE_INVALID')
        const targets = selection.authorInputs?.filter(input => input.id === 'planning:target-units') ?? []
        if (targets.length > 1) throw new Error('GENERATION_PLANNING_TARGET_INVALID')
        const targetUnits = parsePlanningTargetUnits(targets.length ? Number(targets[0].text) : undefined)
        selection = { ...selection, authorInputs: [...(selection.authorInputs ?? []).filter(input => input.id !== 'planning:target-units'),
          { id: 'planning:target-units', text: String(targetUnits) }] }
      }
      const policy = parentRootActionId ? rootPolicy(parentRootActionId) : newMainGenerationPolicy(selection, deps.leases.resolve(lease.leaseId), importAdmission?.chapterCount)
      if (parentRootActionId && policy.planning) {
        if (continuation && policy.planning.kind === 'directory' && scope?.kind === 'directory') {
          if (!isDeepStrictEqual(continuation.remainingRange, { startChapter: scope.requestedRange.startChapter, endChapter: scope.requestedRange.endChapter }))
            throw new Error('GENERATION_DIRECTORY_CONTINUATION_RANGE_CHANGED')
        } else if (scope?.kind === 'architecture' && policy.planning.kind === 'architecture'
          ? !isDeepStrictEqual(scope.intent, policy.planning.intent) : !isDeepStrictEqual(scope, policy.planning)) throw new Error('GENERATION_PLANNING_INTENT_CHANGED')
        const rootRunId = deps.database.prepare('SELECT run_id FROM generation_runs WHERE root_action_id=? ORDER BY rowid LIMIT 1').pluck().get(parentRootActionId) as string
        const target = (repository.get(rootRunId).binding.sourceManifest.authorInputs as GenerationAuthorInput[] | undefined)?.find(input => input.id === 'planning:target-units')
        if (target && !isDeepStrictEqual(target, selection.authorInputs?.find(input => input.id === target.id))) throw new Error('GENERATION_PLANNING_TARGET_CHANGED')
      }
      const prepared = selection.preparationId ? preparations.get(selection.preparationId) : undefined
      if (selection.preparationId && (!prepared || selection.operation !== 'chapter-draft')) throw new Error('GENERATION_DRAFT_PREPARATION_REQUIRED')
      if (selection.operation === 'chapter-draft' && selection.preparationId && !selection.materialDecision)
        throw new Error('GENERATION_MATERIAL_DECISION_REQUIRED')
      const frozenKnowledge = prepared?.knowledgeSnapshot ?? reviewRevision?.knowledgeSnapshot
      const binding = deps.buildBinding({ ...selection, ...(frozenKnowledge ? { knowledgeSnapshot: frozenKnowledge } : {}),
        ...(finalizedCharacterContextHash ? { finalizedCharacterContextHash } : {}),
        ...(reviewRevision ? { reviewRevisionContext: reviewRevision.context } : {}),
        ...(selection.editorInlineInput ? { editorInlineInputTokens: resolveMaterialBudget(deps.leases.resolve(lease.leaseId), policy.budget.maxOutputPerRequest).inputTokens } : {}) }, safeGenerationModelReceipt(lease), policy)
      if (!isDeepStrictEqual(binding.sourceManifest.policy, policy)) throw new Error('GENERATION_POLICY_BINDING_MISMATCH')
      if (prepared && !preparationMatches(prepared.binding, binding)) throw new Error('GENERATION_DRAFT_PREPARATION_CHANGED')
      if (binding.projectId !== deps.projectId || binding.epoch !== deps.epoch) throw new Error('GENERATION_BINDING_INVALID')
      const run = deps.database.transaction(() => {
      if (selection.importSlot) {
        const existing = imports.find(selection.importSlot)
        if (existing && imports.splitRetired(existing)) throw new Error('GENERATION_IMPORT_SLOT_SPLIT')
        if (existing && !imports.retryable(existing, selection.modelId)) {
          if (selection.modelId !== modelReceipt(existing.binding).modelId) throw new Error('GENERATION_IMPORT_MODEL_CHANGED')
          return existing
        }
      }
      if (selection.finalizationGenerationSlot) {
        const slotKey = finalizationSlotKey(selection.finalizationGenerationSlot)
        const existing = finalizations.find(selection.finalizationGenerationSlot)
        const appendsToExisting = existing && (
          selection.uiActionNonce === `finalization:${slotKey}:retry:${existing.runId}`
          || selection.finalizationRefreshMode === true && selection.uiActionNonce === `finalization:${slotKey}:refresh:${existing.runId}`
        )
        if (existing && !finalizations.retryable(existing) && !appendsToExisting) return existing
        if (selection.parentRootActionId) repository.activateRootForCommittedStage(selection.parentRootActionId, binding)
      }
      if (batch) repository.activateRootForCommittedStage(batch.rootHandle.rootActionId, binding)
      const superseding = batch?.currentChapterRunHandle?.runId === selection.replacesRunId ? selection.replacesRunId : undefined
      if (superseding) repository.supersedeBatchChapterWithinTransaction(superseding)
      if (importAdmission?.parentRootActionId) repository.activateRootForCommittedStage(importAdmission.parentRootActionId, binding)
      if (continuation && !continuation.continuationHandle) repository.activateRootForCommittedStage(continuation.sourceHandle.rootActionId, binding)
      const budget = parentRootActionId ? repository.frozenBudget(parentRootActionId) : policy.budget
      const next = service.open({ ...binding, operation: selection.operation, uiActionNonce: selection.uiActionNonce,
        frozenInputHash: textHash(JSON.stringify([binding.fingerprint, binding.contextSnapshotId, selection.output])),
        budget, parentRootActionId, reopenParent: reviewRevision?.parentRootActionId !== undefined })
      if (parentRootActionId && repository.readPlotOutline(next.runId)) {
        const rows = deps.database.prepare('SELECT run_id FROM generation_runs WHERE root_action_id=?').all(parentRootActionId) as { run_id: string }[]
        if (rows.some(row => row.run_id !== next.runId && repository.readPlotOutline(row.run_id))) throw new Error('GENERATION_PLOT_OUTLINE_RECOVERY_REQUIRED')
      }
      if (continuation?.continuationHandle && continuation.continuationHandle.runId !== next.runId) throw new Error('GENERATION_DIRECTORY_CONTINUATION_EXISTS')
      if (batch?.currentChapterRunHandle && !superseding && batch.currentChapterRunHandle.runId !== next.runId) throw new Error('GENERATION_BATCH_RECOVERY_REQUIRED')
      if (continuation && !continuation.continuationHandle) repository.bindDirectoryContinuation(continuation.operationId, handleOf(next))
      if (importAdmission?.retryOf && !importAdmission.resetCompactSingle) {
        const inheritCompactSingle = !repository.importRetired(importAdmission.retryOf.runId)
          && repository.importBlueprintRetryMode(importAdmission.retryOf.runId) === 'compact-single'
        if (selection.importBlueprintRetryMode === 'compact-single' || inheritCompactSingle) {
          repository.recordImportBlueprintRetryModeWithinTransaction(next.runId, 'compact-single')
        }
      }
      return next
      }).immediate()
      if (selection.importSlot && selection.importExecution) {
        imports.recordRunExecutionEpoch(run.runId, selection.importExecution.epoch)
      }
      if (run.binding.epoch === deps.epoch && !runLeases.has(run.runId)) runLeases.set(run.runId, lease.leaseId)
      else deps.leases.close(lease.leaseId)
      return viewOf(run)
    } catch (error) { deps.leases.close(lease.leaseId); throw error }
  }
  const outcomeOf = (receipt: GenerationExecutionReceipt, task: Pick<GenerationTask, 'purpose'>): MainGenerationExecuteReceipt => {
    const frozenModel = modelReceipt(receipt.run.binding), budget = receipt.budget
    const artifact = receipt.artifact!
    const stored = receipt.result?.finishReason
    const finishReason: LLMFinishReason = receipt.failureCode ? 'error'
      : ['stop', 'length', 'content_filter', 'error', 'unknown'].includes(stored ?? '') ? stored as LLMFinishReason : 'unknown'
    const evidence = frozenModel.capabilityEvidence
    const safeFailureCode = receipt.failureCode === REASONING_REJECTED ? 'GENERATION_PROVIDER_FAILED'
      : GENERATION_FAILURE_CODES.find(code => code === receipt.failureCode)
    const storedUsage = receipt.result?.usage
    const trustedUsage = storedUsage?.trusted ? storedUsage : undefined
    const observedReasoning = !receipt.failureCode && ['settled', 'unknown'].includes(receipt.attempt.status)
      ? observedReasoningTokens.get(receipt.attempt.attemptId)
      : undefined
    const usage: TokenUsage | undefined = trustedUsage
      ? {
          promptTokens: trustedUsage.inputTokens ?? null,
          completionTokens: trustedUsage.completionTokens ?? null,
          totalTokens: trustedUsage.actualTokens ?? null,
          ...(typeof trustedUsage.reasoningTokens === 'number' ? { reasoningTokens: trustedUsage.reasoningTokens } : {}),
        }
      : observedReasoning !== undefined
        ? { promptTokens: null, completionTokens: null, totalTokens: null, reasoningTokens: observedReasoning }
        : undefined
    const details: GenerationAttemptReceipt = { purpose: task.purpose,
      ...(receipt.diagnostics ? { diagnostics: receipt.diagnostics } : {}),
      ...(usage ? { usage } : {}),
      ...(safeFailureCode ? { failureCode: safeFailureCode } : {}),
      ...(safeFailureCode === 'GENERATION_CONTEXT_LENGTH_EXCEEDED' && learnedWindows.has(receipt.run.runId) ? { retryWithLearnedWindow: true as const } : {}),
      visibleArtifact: { artifactId: artifact.artifactId, attemptId: receipt.attempt.attemptId,
        revision: artifact.revision, textHash: artifact.textHash, ...(artifact.finalStart !== undefined ? { finalStart: artifact.finalStart } : {}) },
      model: { id: frozenModel.modelId, configurationRevision: frozenModel.modelRevision, endpointFingerprint: frozenModel.endpointFingerprint },
      capabilities: { contextWindowTokens: evidence.contextWindowTokens, maxOutputTokens: evidence.maxOutputTokens,
        reasoning: evidence.reasoning, structuredOutput: evidence.structuredOutput, usage: evidence.usage, source: evidence.source },
      budget: { attempt: budget.attempts.findIndex(attempt => attempt.attemptId === receipt.attempt.attemptId) + 1,
        maxAttempts: budget.policy.maxPhysicalRequests, requestedOutputTokens: receipt.attempt.requestedOutputTokens,
        cumulativeRequestedOutputTokens: budget.attempts.reduce((sum, attempt) => sum + (attempt.status === 'cancelled-before-dispatch' ? 0 : attempt.requestedOutputTokens), 0),
        maxRequestedOutputTokens: budget.policy.maxTokenLiability, maxRequestedOutputTokensPerAttempt: budget.policy.maxOutputPerRequest,
        deadlineAt: Date.now() + Math.max(0, budget.policy.maxActiveElapsedMs - budget.activeElapsedMs) }, finishReason }
    const content = artifact.text
    return { outcome: finishReason === 'stop' ? { status: 'completed', content, finishReason, receipt: details }
      : { status: 'incomplete', content, finishReason, receipt: details }, run: viewOf(repository.get(receipt.run.runId)) }
  }
  const execute = async (request: ExecuteGenerationRequest, importExecution: ImportRunExecutionAuthority | false = false, editorExecution = false, finalizationExecution = false, graphExecution = false, legacyExecution = false, shortOutlineRetryAttemptId?: string): Promise<MainGenerationExecuteReceipt> => {
    const run = requireRun(request.handle, true)
    if (run.binding.sourceManifest.operation === 'agent-round') throw new Error('GENERATION_AGENT_ADMISSION_REQUIRED')
    if (run.binding.sourceManifest.importSlot && !importExecution) throw new Error('GENERATION_IMPORT_ADMISSION_REQUIRED')
    if (run.binding.sourceManifest.operation === 'editor-inline' && !editorExecution) throw new Error('GENERATION_EDITOR_ADMISSION_REQUIRED')
    if (['finalized-chapter-notes', 'finalized-character-state'].includes(run.binding.sourceManifest.operation as string) && !finalizationExecution) throw new Error('GENERATION_FINALIZATION_ADMISSION_REQUIRED')
    if (Object.values(graphOperations).includes(run.binding.sourceManifest.operation as typeof graphOperations[keyof typeof graphOperations]) && !graphExecution) throw new Error('GENERATION_GRAPH_ADMISSION_REQUIRED')
    if (run.binding.sourceManifest.operation === 'legacy-character-roster-repair' && !legacyExecution) throw new Error('GENERATION_LEGACY_ADMISSION_REQUIRED')
    assertSemanticGenerationTask(request.task)
    const task = structuredClone(request.task)
    if (['generate-plot-outline', 'chapter-blueprint-directory'].includes(String(run.binding.sourceManifest.operation))
      && (run.binding.sourceManifest.authorInputs as GenerationAuthorInput[] | undefined)?.some(input => input.id === 'planning:target-units')) {
      const target = (run.binding.sourceManifest.authorInputs as GenerationAuthorInput[]).find(input => input.id === 'planning:target-units')!
      const language = deps.database.prepare("SELECT writing_language FROM project_core WHERE id='main'").pluck().get() === 'en-US' ? 'en-US' : 'zh-CN'
      const instruction = planningTargetInstruction(run.binding.sourceManifest.operation === 'generate-plot-outline' ? 'outline' : 'blueprint', parsePlanningTargetUnits(Number(target.text)), language)
      if (!task.messages.some(message => message.role === 'system' && message.content.includes(instruction)))
        task.messages = [...task.messages, { role: 'system', content: instruction }]
    }
    const materialDecision = run.binding.sourceManifest.materialDecision as MaterialDecisionReceipt | undefined
    const materialOperation = String(run.binding.sourceManifest.operation)
    if ((!materialDecision && ['review-chapter', 'refine-draft', 'refine-from-review'].includes(materialOperation))
      || !materialDecision && materialOperation === 'chapter-draft' && run.binding.sourceManifest.preparationId)
      throw new Error('GENERATION_MATERIAL_DECISION_REQUIRED')
    const batchId = run.binding.sourceManifest.batchId as string | undefined
    if (batchId && repository.recoveryAbandonment(batchId)) repository.clearRecoveryAbandonment(batchId)
    let reconciliationInjected = false
    if (materialDecision) {
      const prior = runAttempts(run.runId).filter(attempt => attempt.status !== 'cancelled-before-dispatch')
      const userMessages = task.messages.filter(message => message.role === 'user')
      const userPrompt = userMessages.length === 1 ? userMessages[0]!.content : null
      const reconciliationHash = materialOperation === 'chapter-draft' ? materialDecision.reconciliationPromptHash : undefined
      const onlyReconciled = !!reconciliationHash && prior.length > 0 && prior.every(attempt => attempt.purpose === DRAFT_RECONCILE_PURPOSE)
      if (materialDecision.shortOutlinePromptHash) {
        const outline = shortOutlineContext(run)!
        if (materialOperation !== 'chapter-draft') throw new Error('GENERATION_MATERIAL_PROMPT_MISMATCH')
        if (task.purpose === DRAFT_SHORT_OUTLINE_PURPOSE) {
          if (userPrompt === null || textHash(userPrompt) !== materialDecision.shortOutlinePromptHash)
            throw new Error('GENERATION_MATERIAL_PROMPT_MISMATCH')
        } else {
          if (!outline.completedOutput && !outline.skipped) throw new Error('GENERATION_DRAFT_SHORT_OUTLINE_REQUIRED')
          const original = outline.initialDraftTask
          const persisted = original && persistedOutlineBlock(original, outline, materialDecision.promptHash,
            task.purpose !== 'chapter-draft' ? 'continue'
              : prior.find(attempt => attempt.purpose === 'chapter-draft')?.invocationNonce === request.invocationNonce ? 'replay' : 'retry')
          if (original && persisted === null) throw new Error('GENERATION_MATERIAL_PROMPT_MISMATCH')
          if (task.purpose === 'chapter-draft') {
            const stripped = outline.skipped ? userPrompt
              : !original && userPrompt !== null && outline.completedOutput ? stripDraftShortOutlineBlock(userPrompt, outline.completedOutput,
                outline.structured ? draftShortOutlineBlock : legacyDraftShortOutlineBlock) : null
            const matches = original
              ? (outline.skipped || userPrompt?.endsWith('\n\n' + persisted)) && (isDeepStrictEqual(original, task)
                || isDeepStrictEqual(legacyBatchRetryTask(run, outline, request.invocationNonce), task))
              : stripped !== null && textHash(stripped) === materialDecision.promptHash
            if (!matches) throw new Error('GENERATION_MATERIAL_PROMPT_MISMATCH')
          } else if (!original || persisted == null || !['chapter-draft-continuation', 'chapter-draft-no-progress-recovery', 'chapter-draft-condense'].includes(task.purpose)
            || !task.messages.some(message => message.role === 'user' && (outline.skipped || message.content.includes(persisted)))
            || !isDeepStrictEqual(task.messages.filter(message => message.role === 'system'), original.messages.filter(message => message.role === 'system')))
            throw new Error('GENERATION_MATERIAL_PROMPT_MISMATCH')
        }
      } else if (task.purpose === DRAFT_SHORT_OUTLINE_PURPOSE) {
        throw new Error('GENERATION_MATERIAL_PROMPT_MISMATCH')
      } else if (task.purpose === DRAFT_RECONCILE_PURPOSE) {
        const replay = prior.length === 1 && prior[0]!.invocationNonce === request.invocationNonce
        if (!reconciliationHash || prior.length && !replay || userPrompt === null || textHash(userPrompt) !== reconciliationHash)
          throw new Error('GENERATION_MATERIAL_PROMPT_MISMATCH')
      } else if (!prior.length || onlyReconciled) {
        const reconciliationOutput = onlyReconciled ? completedReconciliationOutput(run.runId) : null
        const stripped = userPrompt !== null && reconciliationOutput !== null ? stripDraftReconciliationBlock(userPrompt, reconciliationOutput) : null
        if (task.purpose !== run.binding.sourceManifest.operation || userPrompt === null
          || textHash(userPrompt) !== materialDecision.promptHash && (stripped === null || textHash(stripped) !== materialDecision.promptHash))
          throw new Error('GENERATION_MATERIAL_PROMPT_MISMATCH')
        reconciliationInjected = userPrompt !== null && textHash(userPrompt) !== materialDecision.promptHash
      }
    }
    const expectedOutput = generationOutputFor(run.binding.sourceManifest.outputContract, task.purpose)
    if (task.output !== expectedOutput) throw new Error('GENERATION_OUTPUT_CONTRACT_CHANGED')
    const requestHash = textHash(JSON.stringify([task, run.binding.fingerprint.modelLeaseRevision, run.binding.fingerprint.policyHash]))
    const key = JSON.stringify([run.runId, request.invocationNonce])
    const inFlight = pending.get(key)
    if (inFlight) {
      if (inFlight.hash !== requestHash) throw new Error('GENERATION_INVOCATION_CONFLICT')
      return inFlight.promise
    }
    const existing = repository.findInvocation(run.runId, request.invocationNonce, requestHash)
    if (existing && (task.purpose === DRAFT_SHORT_OUTLINE_PURPOSE || existing.attempt.status !== 'dispatch-marked' && existing.attempt.status !== 'reserved')) return outcomeOf(volatileReceipts.get(existing.attempt.attemptId) ?? existing, task)
    repository.assertPlotOutlineRequest(run.runId, task.purpose, task)
    if (task.purpose === DRAFT_SHORT_OUTLINE_PURPOSE && runAttempts(run.runId).length) {
      if (!shortOutlineRetryAttemptId) throw new Error('GENERATION_DRAFT_SHORT_OUTLINE_ALREADY_ATTEMPTED')
      const original = assertShortOutlineRetryAvailable(run, shortOutlineRetryAttemptId)
      if (request.invocationNonce !== `draft-short-outline-retry:${shortOutlineRetryAttemptId}` || !isDeepStrictEqual(task, original))
        throw new Error('GENERATION_DRAFT_SHORT_OUTLINE_TASK_INVALID')
    }
    reviewRevisions.assertMutable(run.runId)
    imports.assertMutable(run)
    finalizations.assertMutable(run)
    graphs.assertMutable(run)
    legacyRosters.assertMutable(run)
    if (run.binding.sourceManifest.operation === 'character-architecture') sizeCharacterDetails(run)
    const operation = (async () => {
      const validate = () => {
        assertCurrent()
        const latestRun = repository.get(run.runId)
        const latestBudget = repository.budget(run.rootActionId)
        if (latestBudget.blockedCode) throw new Error('GENERATION_DISPATCH_BLOCKED')
        if (latestRun.status === 'cancelled' || latestBudget.root.status === 'cancelled') {
          throw new Error('GENERATION_ACTION_CANCELLED')
        }
        if (rootBudgetExhausted(latestBudget.policy, latestBudget.attempts, latestBudget.activeElapsedMs)) throw new Error('ROOT_BUDGET_EXHAUSTED')
        if (latestRun.status !== 'running' || latestBudget.root.status !== 'active') throw new Error('GENERATION_DISPATCH_BLOCKED')
        const current = deps.rebuildBinding(run.binding, currentModelReceipt(run.binding))
        if (!isDeepStrictEqual(current, run.binding)) throw new Error(isDeepStrictEqual(deps.rebuildBinding(run.binding, modelReceipt(run.binding)), run.binding)
          ? 'GENERATION_SOURCE_CHANGED_MODEL' : 'GENERATION_SOURCE_CHANGED')
        const leaseId = runLeases.get(run.runId)
        if (!leaseId) throw new Error('GENERATION_RESUME_REQUIRED')
        return deps.leases.resolve(leaseId)
      }
      const leased = validate()
      const gate = deps.reasoningReadiness
      const capturedKey = gate && deps.loadModel(leased.id)?.apiKey
      const readiness = gate && await service.waitForReadiness(run.rootActionId, signal =>
        gate.ensureReady(leased, { signal, waitMs: readinessWaitMs(leased) }))
      if (readiness?.kind === 'cancelled') {
        validate()
        throw new Error('GENERATION_CANCELLED')
      }
      const dispatch = async (resolution?: ReadinessResult, compatibilityRetryOf?: string): Promise<GenerationExecutionReceipt> => {
        const snapshot = resolution ? validate() : leased
        const latest = resolution && deps.loadModel(snapshot.id)
        if (resolution) {
          if (latest?.apiKey !== capturedKey) throw new Error('GENERATION_SOURCE_CHANGED_MODEL')
          reviewRevisions.assertMutable(run.runId)
          imports.assertMutable(run)
          if (importExecution) imports.assertExecution(run, importExecution)
          finalizations.assertMutable(run)
          graphs.assertMutable(run)
          legacyRosters.assertMutable(run)
        }
        const preReadinessModel = resolution ? { ...snapshot, reasoningAutoProbe: latest?.reasoningAutoProbe } : snapshot
        const model = resolution ? applyLearnedReasoning(preReadinessModel, resolution) : snapshot
        const creativeStrategy = deps.database.prepare("SELECT creative_strategy FROM project_core WHERE id='main'").pluck().get() as CreativeStrategy | undefined
        const plan = buildMainGenerationPlan(model, modelReceipt(run.binding), task, repository.budget(run.rootActionId), creativeStrategy)
        const omittedReasoning: ProviderReasoningDirective[] = []
        if (run.binding.sourceManifest.importSlot && resolution) {
          if (resolution.kind === 'uncontrolled'
            && !plan.options.reasoning
            && (resolution.reason === 'quarantined'
              || resolveModelProfileReasoningSource(preReadinessModel) !== 'probed'
              || hasFreshProbedReasoning(preReadinessModel))) {
            const stages = task.reasoningStage
              ? [task.reasoningStage]
              : [imports.defaultReasoningStage(run), task.output === 'visible-text' ? 'drafting' as const : 'planning' as const]
            for (const reasoningStage of stages) {
              try {
                const omitted = resolveGenerationParameters(preReadinessModel, { creativeStrategy, reasoningStage }).reasoning
                if (omitted) omittedReasoning.push(omitted)
              } catch { void 0 }
            }
          }
          if (gate?.rejectedDirectives) omittedReasoning.push(...gate.rejectedDirectives(preReadinessModel))
        }
        assertCurrent()
        if (omittedReasoning.length > 0) pendingOmittedReasoning.set(run.runId, { invocationNonce: request.invocationNonce, directives: omittedReasoning })
        const receipt = await service.execute({ runId: run.runId, invocationNonce: request.invocationNonce, requestHash, compatibilityRetryOf,
          trackPreAnswerTime: Boolean(importExecution),
          providerRequest: { runId: run.runId, model, task, plan, conversationId: run.rootActionId } satisfies ProviderRequest, reservedTokens: plan.reservedTokens,
          ...(resolution?.kind === 'failed' ? { preDispatchFailureCode: resolution.failureCode } : {}),
          requestedOutputTokens: plan.requestedOutputTokens, inputUpperBoundTokens: plan.inputUpperBoundTokens,
          reasoningUpperBoundTokens: plan.reasoningUpperBoundTokens, usagePolicy: plan.usagePolicy, purpose: task.purpose,
          reasoning: plan.options.reasoning ?? null,
          ...(plan.budgetDecision ? { budgetDecision: plan.budgetDecision } : {}),
          ...(run.binding.sourceManifest.importSlot || materialDecision?.shortOutlinePromptHash || repository.readPlotOutline(run.runId) ? { replayTask: task } : {}),
          ...(reconciliationInjected ? { reconciliationInjected } : {}) }).finally(() => pendingOmittedReasoning.delete(run.runId))
        if (omittedReasoning.length > 0 && receipt.failureCode !== 'GENERATION_STORAGE_FAILED') {
          ignoreFailureSync('Failed to persist omitted reasoning directives', () =>
            imports.recordOmittedReasoning(receipt.attempt.attemptId, omittedReasoning))
        }
        if (receipt.failureCode === REASONING_REJECTED && !compatibilityRetryOf && gate && plan.options.reasoning && !receipt.artifact?.text.trim()) {
          assertCurrent()
          const fingerprint = resolveAutoProbeFingerprint(model)
          if (fingerprint) gate.quarantineDirective(model.id, fingerprint, plan.options.reasoning, model.apiKey)
          const budget = receipt.budget
          if (!rootBudgetExhausted(budget.policy, budget.attempts, budget.activeElapsedMs)
            && budget.attempts.reduce((sum, item) => sum + tokenLiability(item), 0) + plan.reservedTokens <= budget.policy.maxTokenLiability) {
            return dispatch({ kind: 'uncontrolled', reason: 'quarantined' }, receipt.attempt.attemptId)
          }
        }
        return receipt
      }
      const receipt = await dispatch(readiness)
      if (receipt.failureCode || receipt.unsavedTail) volatileReceipts.set(receipt.attempt.attemptId, receipt)
      assertCurrent()
      const snapshot = snapshotOf(receipt)
      if (snapshot) deps.onSnapshot?.(snapshot)
      return outcomeOf(receipt, task)
    })()
    pending.set(key, { hash: requestHash, operation: run.binding.sourceManifest.operation, promise: operation })
    try { return await operation } finally {
      pending.delete(key)
      try { deps.onRunIdle?.() } catch { void 0 }
    }
  }
  const retryDraftShortOutline = async (request: GenerationOwnerChannels['generation:retry-draft-short-outline']['args'][0]) => {
    const run = requireRun(request.handle, true)
    const task = readFailedShortOutlineTask(run, request.failedAttemptId)
    return execute({ handle: request.handle, invocationNonce: `draft-short-outline-retry:${request.failedAttemptId}`, task },
      false, false, false, false, false, request.failedAttemptId)
  }
  const resume = async (handle: MainGenerationRunHandle) => {
    const run = requireRun(handle)
    repository.assertBlueprintRecoveryWritable(run.runId)
    repository.assertPlotOutlineWritable(run.runId)
    if (plotOutlineAlreadyCurrent(run)) return viewOf(run)
    imports.assertMutable(run)
    finalizations.assertMutable(run)
    graphs.assertMutable(run)
    legacyRosters.assertMutable(run)
    const outline = repository.readPlotOutline(run.runId)
    if (outline && plotOutlineSourceInvalid(outline)) throw new Error('GENERATION_PLOT_OUTLINE_PREFIX_INVALID')
    const receipt = currentModelReceipt(run.binding)
    const next = deps.rebuildBinding(run.binding, receipt)
    const lease = deps.leases.begin(receipt.modelId)
    try {
      if (!isDeepStrictEqual(withFrozenWindowEvidence(safeGenerationModelReceipt(lease), receipt), receipt)) throw new Error('GENERATION_MODEL_CHANGED')
      const resumed = await service.resume(run.runId, next)
      assertCurrent()
      const previous = runLeases.get(run.runId)
      if (previous) deps.leases.close(previous)
      runLeases.set(run.runId, lease.leaseId)
      return viewOf(resumed)
    } catch (error) { deps.leases.close(lease.leaseId); throw error }
  }
  const bindMaterialDecision = (handle: MainGenerationRunHandle, materialDecision: MaterialDecisionReceipt): MainGenerationRunView => {
    const run = requireRun(handle, true)
    const operation = run.binding.sourceManifest.operation
    if (!['review-chapter', 'refine-draft', 'refine-from-review'].includes(String(operation)))
      throw new Error('GENERATION_MATERIAL_DECISION_INVALID')
    const existing = run.binding.sourceManifest.materialDecision
    if (existing !== undefined) {
      if (!isDeepStrictEqual(existing, materialDecision)) throw new Error('GENERATION_MATERIAL_DECISION_CONFLICT')
      return viewOf(run)
    }
    const candidate = deps.rebuildBinding({ ...run.binding,
      sourceManifest: { ...run.binding.sourceManifest, materialDecision } }, currentModelReceipt(run.binding))
    if (!isDeepStrictEqual(materialDecisionProjection(run.binding), materialDecisionProjection(candidate)))
      throw new Error('GENERATION_SOURCE_CHANGED')
    return viewOf(repository.replaceUnstartedBinding(run.runId, run.binding, candidate))
  }
  const assertSourcesCurrent = (handle: MainGenerationRunHandle, blueprintRange?: { startChapter: number; endChapter: number }) => {
      const run = requireRun(handle, true)
      if (run.status === 'cancelled') throw new Error('GENERATION_ACTION_CANCELLED')
      if (blueprintRange) {
        const continued = repository.assertBlueprintRecoveryWritable(run.runId).predecessor
        if (continued && !isDeepStrictEqual(continued.remainingRange, blueprintRange)) throw new Error('GENERATION_DIRECTORY_CONTINUATION_RANGE_CHANGED')
        const selected = run.binding.sourceManifest.selectedBlueprintChapterNumbers as number[] | undefined
        if (!selected || !Number.isSafeInteger(blueprintRange.startChapter) || !Number.isSafeInteger(blueprintRange.endChapter)
          || blueprintRange.startChapter < 1 || blueprintRange.endChapter < blueprintRange.startChapter
          || blueprintRange.endChapter - blueprintRange.startChapter >= 10000
          || Array.from({ length: blueprintRange.endChapter - blueprintRange.startChapter + 1 }, (_, index) => blueprintRange.startChapter + index).some(chapter => !selected.includes(chapter)))
          throw new Error('GENERATION_FORMAL_RANGE_NOT_SELECTED')
      }
      const current = deps.rebuildBinding(run.binding, currentModelReceipt(run.binding))
      if (!isDeepStrictEqual(current, run.binding)) throw new Error('GENERATION_SOURCE_CHANGED')
    }
  const plotOutlineTargetCurrent = (run: DurableGenerationRun, outline: PlotOutlineProgress, target: string): boolean => {
    const raw = deps.database.prepare("SELECT * FROM project_core WHERE id='main'").get() as Record<string, unknown> | undefined
    if (!raw || raw.synopsis !== target) return false
    const core = projectCoreSource(raw)
    const origin = run.binding.sourceManifest.plotOutlineSource as PlotOutlineSource
    if (!isDeepStrictEqual({ ...core, synopsis: outline.sourceExpected.synopsis }, origin.core)) throw new Error('GENERATION_SOURCE_CHANGED')
    const current = deps.rebuildBinding(run.binding, currentModelReceipt(run.binding))
    const refs = (binding: RunBinding) => binding.sourceRefs.filter(ref => ref.sourceId !== 'project-core:main').map(ref => ({ ...ref, epoch: undefined }))
    const unchangedFingerprint = (binding: RunBinding) => Object.fromEntries(Object.entries(binding.fingerprint)
      .filter(([key]) => !['authorGuidanceHash', 'contextSnapshotHash'].includes(key)))
    if (current.projectId !== run.binding.projectId || !isDeepStrictEqual(current.sourceManifest, run.binding.sourceManifest)
      || !isDeepStrictEqual(refs(current), refs(run.binding)) || !isDeepStrictEqual(unchangedFingerprint(current), unchangedFingerprint(run.binding)))
      throw new Error('GENERATION_SOURCE_CHANGED')
    return true
  }
  const plotOutlineAlreadyCurrent = (run: DurableGenerationRun): boolean => {
    const outline = repository.readPlotOutline(run.runId)
    if (outline?.cursor.kind !== 'complete' || !outline.composition) return false
    return plotOutlineTargetCurrent(run, outline, renderPlotOutlineRange(outline.composition.text, outline.range, outline.sourceExpected))
  }
  const projectGenerationInFlight = () => {
    if ([...pending.values()].some(entry => entry.operation !== graphOperations['state-check'])) return true
    const candidateRoots = deps.database.prepare(`SELECT root_action_id FROM generation_roots
      WHERE ${UNSEALED_ROOT} AND json_extract(action_json,'$.operation') IS NOT ? AND json_extract(action_json,'$.status') IS NOT 'sealed'`)
      .pluck().all(graphOperations['state-check']) as string[]
    if (!candidateRoots.length) return false
    const byRoot = runIndexOf(deps.database).runsOfRoots(candidateRoots)
    const runIds = [...byRoot.values()].flatMap(entries => entries.map(entry => entry.runId))
    if (!runIds.length) return false
    return !!deps.database.prepare(`SELECT 1 FROM generation_attempts
      WHERE run_id IN (SELECT value FROM json_each(?)) AND json_extract(attempt_json,'$.status') IN ('reserved','dispatch-marked') LIMIT 1`)
      .get(JSON.stringify(runIds))
  }
  const planningContinuation = (run: DurableGenerationRun): PlanningContinuation | undefined => {
    if (repository.isPrivatePlanningHistory(run.runId)) return undefined
    const outline = repository.readPlotOutline(run.runId)
    const inputs = run.binding.sourceManifest.authorInputs as GenerationAuthorInput[] | undefined
    const directoryRange = run.binding.sourceManifest.operation === 'chapter-blueprint-directory'
      ? inputs?.find(input => input.id === 'directory:requested-range') : undefined
    if (!outline && !directoryRange) return undefined
    const scope = directoryRange ? JSON.parse(directoryRange.text) as { startChapter: number; endChapter: number } : undefined
    const saved = outline ? repository.readPlotOutlineAuthorEdit(run.runId) : null
    const recovery = scope ? repository.readBlueprintRecovery(run.runId) : null
    if (recovery && recovery.kind !== 'available') return undefined
    if (recovery && recovery.progress.length > 1) throw new Error('GENERATION_DIRECTORY_PROGRESS_INVALID')
    const blueprintSaved = recovery?.authorEdit
    const progress = recovery?.progress[0]
    const unsavedNext = outline ? outline.range.from + (outline.composition?.chapters?.length ?? 0) + (outline.cursor.kind === 'accept' ? 1 : 0) : 0
    const remainingRange = outline ? saved ? saved.remainingRange : unsavedNext <= outline.range.to ? { from: unsavedNext, to: outline.range.to } : outline.range
      : blueprintSaved ? blueprintSaved.remainingRange : progress ? progress.remainingRange ? { from: progress.remainingRange.startChapter, to: progress.remainingRange.endChapter } : null
        : { from: scope!.startChapter, to: scope!.endChapter }
    const target = inputs?.find(input => input.id === 'planning:target-units')
    const base = { sourceHandle: handleOf(run), remainingRange, targetUnits: parsePlanningTargetUnits(target ? Number(target.text) : undefined) }
    const continued = repository.readPlanningContinuation(run.runId)
    if (continued) return { ...base, state: 'continued', nextHandle: continued.nextHandle }
    if (outline && plotOutlineSourceInvalid(outline)) return { ...base, state: 'source-invalid' }
    if (projectGenerationInFlight()) return { ...base, state: 'in-flight' }
    let current = false
    try {
      if (outline && saved) {
        const synopsis = ProjectCoreRepository.get(deps.database)?.synopsis
        current = synopsis !== undefined && textHash(synopsis) === saved.synopsisHash && plotOutlineTargetCurrent(run, outline, synopsis)
      } else if (progress || blueprintSaved) {
        const committed = [progress?.operationId, blueprintSaved?.operationId].filter((id): id is string => !!id).flatMap(id => {
          const row = deps.database.prepare('SELECT character_sync_input FROM blueprint_commit_operations WHERE operation_id=?').pluck().get(id)
          return JSON.parse(String(row)) as import('../repositories/blueprint-repository').BlueprintData[]
        })
        const stored = new Map(BlueprintRepository.getAll(deps.database).map(item => [item.chapterNumber, item]))
        const fields = ['chapterNumber', 'title', 'role', 'purpose', 'keyEvents', 'characters', 'suspenseHook', 'userGuidance'] as const
        current = committed.every(item => fields.every(key => isDeepStrictEqual(item[key], stored.get(item.chapterNumber)?.[key])))
        const projection = (binding: RunBinding) => ({ manifest: binding.sourceManifest,
          fingerprint: Object.fromEntries(Object.entries(binding.fingerprint).filter(([key]) => !['contextSnapshotHash', 'chapterBriefHash'].includes(key))),
          refs: binding.sourceRefs.filter(ref => !committed.some(item => ref.sourceId === `blueprint:${item.chapterNumber}`)).map(ref => ({ ...ref, epoch: undefined })) })
        current = current && isDeepStrictEqual(projection(run.binding), projection(deps.rebuildBinding(run.binding, currentModelReceipt(run.binding))))
      } else current = compareGenerationSourceBindings(run.binding, deps.rebuildBinding(run.binding, currentModelReceipt(run.binding)))
    } catch { return { ...base, state: 'source-changed' } }
    if (!current) return { ...base, state: 'source-changed' }
    if (!remainingRange) return { ...base, state: 'complete' }
    if (outline && !saved && (outline.composition?.chapters?.length || outline.cursor.kind === 'accept')) return { ...base, state: 'save-prefix' }
    return { ...base, state: 'ready' }
  }
  const plotOutlineBatchInFormalOutline = (outline: PlotOutlineProgress): boolean => {
    const batch = outline.cursor.kind === 'complete' ? outline.composition?.text.trim() : undefined
    return !!batch && (ProjectCoreRepository.get(deps.database)?.synopsis ?? '').includes(batch)
  }
  const planningRunInFlight = (runId: string) => [...pending.keys()].some(key => parsePendingRunKey(key) === runId) || !!deps.database.prepare(
    "SELECT 1 FROM generation_attempts WHERE run_id=? AND json_extract(attempt_json,'$.status') IN ('reserved','dispatch-marked') LIMIT 1").get(runId)
  const planningSuperseded = (run: DurableGenerationRun, outline: PlotOutlineProgress | null, remaining: PlanningContinuation['remainingRange']): boolean => {
    if (!remaining) return true
    if (outline) return repository.plotOutlineCommitted(run.runId) || plotOutlineBatchInFormalOutline(outline)
    const chapters = Array.from({ length: remaining.to - remaining.from + 1 }, (_, index) => remaining.from + index)
    const matchesCommit = BlueprintRepository.commitMatcherAfter(remaining, repository.createdAtMs(run.runId), deps.database)
    return chapters.every(chapter => matchesCommit(chapter)
      && planningBlueprintSourceHash(deps.database, chapter) !== run.binding.sourceRefs.find(ref => ref.sourceId === `blueprint:${chapter}`)?.contentHash)
  }
  const planningDraft = (run: DurableGenerationRun, outline: PlotOutlineProgress | null, continuation: PlanningContinuation | undefined): PlanningDraftStanding | undefined => {
    const inputs = run.binding.sourceManifest.authorInputs as GenerationAuthorInput[] | undefined
    const directory = run.binding.sourceManifest.operation === 'chapter-blueprint-directory'
      ? inputs?.find(input => input.id === 'directory:requested-range') : undefined
    const scope = directory ? JSON.parse(directory.text) as { startChapter: number; endChapter: number } : undefined
    const requestedRange = outline ? { from: outline.range.from, to: outline.range.to } : scope ? { from: scope.startChapter, to: scope.endChapter } : null
    if (!requestedRange) return undefined
    const base = { requestedRange, createdAtMs: repository.createdAtMs(run.runId) }
    if (planningRunInFlight(run.runId)) return { ...base, standing: 'open' }
    if (recoveryAbandoned(run)) return { ...base, standing: 'dismissed' }
    if (continuation && planningSuperseded(run, outline, continuation.remainingRange)) return { ...base, standing: 'superseded' }
    return { ...base, standing: 'open' }
  }
  const recoveryOutputs = (run: DurableGenerationRun): Record<string, number> => {
    const view = viewOf(run), shown: Record<string, number> = {}
    for (const item of [...view.artifacts, ...view.candidates ?? [], ...view.unsavedTails ?? []]) shown[item.artifactId] = Math.max(shown[item.artifactId] ?? 0, item.text.length)
    return shown
  }
  const recoveryAbandoned = (run: DurableGenerationRun): boolean => {
    const shown = repository.recoveryAbandonment(run.runId)
    return shown !== null && Object.entries(recoveryOutputs(run)).every(([id, length]) => length <= (shown[id] ?? 0))
  }
  const setRecoveryAbandoned = ({ handle, abandoned }: { handle: MainGenerationRunHandle; abandoned: boolean }) => {
    const run = requireRun(handle)
    if (!abandoned) return repository.clearRecoveryAbandonment(run.runId)
    if (planningRunInFlight(run.runId) && readContext(handle).planningDraft) throw new Error('GENERATION_PLANNING_RECOVERY_IN_FLIGHT')
    repository.recordRecoveryAbandonment(run.runId, recoveryOutputs(run))
  }
  const plotOutlineRecovery = (run: DurableGenerationRun, outline: PlotOutlineProgress): PlotOutlineRecovery => {
    const saved = repository.readPlotOutlineAuthorEdit(run.runId)
    const cursor = outline.cursor
    const { receipts, candidates } = readRunOutputs(run)
    const failedPreDispatch = new Set(receipts.filter(item => item.attempt.status === 'cancelled-before-dispatch' && Boolean(item.failureCode))
      .map(item => item.attempt.attemptId))
    const currentAttempts = cursor.kind === 'request' || cursor.kind === 'stopped'
      ? runAttempts(run.runId).filter(attempt => (attempt.status !== 'cancelled-before-dispatch' || failedPreDispatch.has(attempt.attemptId))
        && parsePlotOutlinePurpose(attempt.purpose)?.chapterNumber === cursor.chapterNumber).map(attempt => attempt.attemptId) : []
    const latest = candidates.reverse().find(candidate => currentAttempts.includes(candidate.attemptId))
    let failure: PlotOutlineFailure = {}
    let draft = plotOutlineRecoveryDraft(outline)
    let writeState: PlotOutlineRecovery['writeState'] = { kind: 'blocked', reason: 'source-changed' }
    ignoreFailureSync(`Failed to check outline write access for run ${run.runId}, keeping frozen proposal read-only`, () => {
      if (plotOutlineSourceInvalid(outline)) writeState = { kind: 'blocked', reason: 'source-invalid' }
      else if (saved) {
        const current = ProjectCoreRepository.get(deps.database)?.synopsis
        if (current !== undefined && textHash(current) === saved.synopsisHash && plotOutlineTargetCurrent(run, outline, current)) {
          draft = current
          writeState = { kind: 'blocked', reason: 'author-saved' }
        }
      } else if (!repository.readPlanningContinuation(run.runId) && compareGenerationSourceBindings(run.binding, deps.rebuildBinding(run.binding, currentModelReceipt(run.binding)))) {
        const busy = projectGenerationInFlight()
        writeState = busy ? { kind: 'blocked', reason: 'in-flight' } : { kind: 'ready' }
        const attemptId = currentAttempts.at(-1)
        if (busy || !attemptId || run.status === 'cancelled' || cursor.kind !== 'stopped' || cursor.reason !== 'unknown-completion') return
        const receipt = receipts.find(item => item.attempt.attemptId === attemptId)
        failure = plotOutlineFailureDetails(receipt?.failureCode, receipt?.diagnostics?.httpStatus)
      }
    })
    return { sourceHandle: handleOf(run), leaseEpoch: deps.epoch, draft, rejectedReply: latest?.text.trim() || null, inFormalOutline: plotOutlineBatchInFormalOutline(outline),
      ...failure,
      completeChapters: [...(outline.composition?.chapters?.map(chapter => chapter.chapterNumber) ?? []),
        ...(outline.cursor.kind === 'accept' ? [outline.cursor.chapterNumber] : [])],
      writeState, saved }
  }
  const commitPlotOutlineAuthorEdit = (request: ProjectCoreSynopsisCommitRequest): PlotOutlineAuthorEditReceipt => {
    if (!deps.database.inTransaction) throw new Error('GENERATION_PLOT_OUTLINE_TRANSACTION_REQUIRED')
    const author = request.authorRecovery
    if (!author || request.generationRunHandle || typeof request.synopsis !== 'string') throw new Error('GENERATION_PLOT_OUTLINE_AUTHOR_EDIT_INVALID')
    if (author.leaseEpoch !== deps.epoch) throw new Error('GENERATION_EPOCH_STALE')
    const run = requireRun(author.sourceHandle), outline = repository.readPlotOutline(run.runId)
    if (!outline || !isDeepStrictEqual(request.expected, outline.sourceExpected)) throw new Error('GENERATION_PLOT_OUTLINE_AUTHOR_EDIT_INVALID')
    const receipt = repository.plotOutlineAuthorEditReceipt(run.runId, author.operationId, author.committedRange, textHash(request.synopsis))
    const saved = repository.readPlotOutlineAuthorEdit(run.runId)
    if (saved) {
      if (!isDeepStrictEqual(saved, receipt)) throw new Error('GENERATION_PLOT_OUTLINE_AUTHOR_RECEIPT_CONFLICT')
      if (!plotOutlineTargetCurrent(run, outline, request.synopsis)) throw new Error('GENERATION_SOURCE_CHANGED')
      return { ...saved, idempotent: true }
    }
    if (plotOutlineSourceInvalid(outline)) throw new Error('GENERATION_PLOT_OUTLINE_PREFIX_INVALID')
    if (!validPlotOutlineAuthorPrefix(request.synopsis, outline, author.committedRange)) throw new Error('GENERATION_PLOT_OUTLINE_AUTHOR_EDIT_INVALID')
    repository.assertPlotOutlineWritable(run.runId)
    if (projectGenerationInFlight()) throw new Error('GENERATION_PLOT_OUTLINE_AUTHOR_IN_FLIGHT')
    if (!compareGenerationSourceBindings(run.binding, deps.rebuildBinding(run.binding, currentModelReceipt(run.binding)))) throw new Error('GENERATION_SOURCE_CHANGED')
    if (!ProjectCoreRepository.commitSynopsis(request, deps.database)) throw new Error('GENERATION_SOURCE_CHANGED')
    repository.recordPlotOutlineAuthorEdit(receipt)
    return receipt
  }
  const blueprintRecoveryDraft = (run: DurableGenerationRun) => viewOf(run).candidates?.at(-1)?.text ?? ''
  const commitBlueprintAuthorEdit = (request: BlueprintRangeCommitRequest): BlueprintRangeCommitReceipt => {
    if (!deps.database.inTransaction) throw new Error('GENERATION_DIRECTORY_TRANSACTION_REQUIRED')
    const author = request.authorRecovery
    if (!author || request.generationRunHandle || request.mode !== 'replace-range' || author.leaseEpoch !== deps.epoch)
      throw new Error('GENERATION_BLUEPRINT_AUTHOR_EDIT_INVALID')
    const run = requireRun(author.sourceHandle)
    repository.assertBlueprintRecoveryWritable(run.runId)
    const recovery = planningContinuation(run)
    if (run.binding.sourceManifest.operation !== 'chapter-blueprint-directory' || !recovery
      || !Number.isSafeInteger(request.startChapter) || !Number.isSafeInteger(request.endChapter) || request.startChapter < 1 || request.endChapter < request.startChapter
      || request.endChapter - request.startChapter >= 10000
      || Buffer.byteLength(JSON.stringify(request.blueprints), 'utf8') > 8 * 1024 * 1024) throw new Error('GENERATION_BLUEPRINT_AUTHOR_EDIT_INVALID')
    const chapters = Array.from({ length: request.endChapter - request.startChapter + 1 }, (_, index) => request.startChapter + index)
    const blueprints = decodeBlueprintAuthorPayload(request.blueprints, chapters)
    const modelByChapter = candidateBlueprintsByChapter(blueprintRecoveryDraft(run))
    const bridgeOrigins = new Map(blueprints.map(item => [item.chapterNumber, recoveryBridgeOrigins(item, modelByChapter.get(item.chapterNumber))] as const))
    const saved = repository.readBlueprintAuthorEdit(run.runId)
    if (saved) {
      if (saved.operationId !== request.operationId || saved.committedRange.from !== request.startChapter || saved.committedRange.to !== request.endChapter)
        throw new Error('GENERATION_BLUEPRINT_AUTHOR_RECEIPT_CONFLICT')
      if (recovery.state === 'source-changed') throw new Error('GENERATION_SOURCE_CHANGED')
      return { ...BlueprintRepository.commitRange({ ...request, blueprints }, undefined, deps.database, 'replace', bridgeOrigins), authorEdit: saved }
    }
    repository.assertPlotOutlineWritable(run.runId)
    if (recovery.state !== 'ready' || !recovery.remainingRange || request.startChapter !== recovery.remainingRange.from || request.endChapter > recovery.remainingRange.to)
      throw new Error(`GENERATION_BLUEPRINT_AUTHOR_${recovery.state.toUpperCase().replaceAll('-', '_')}`)
    const receipt = BlueprintRepository.commitRange({ ...request, blueprints }, () => {
      if (planningContinuation(run)?.state !== 'ready') throw new Error('GENERATION_SOURCE_CHANGED')
    }, deps.database, 'replace', bridgeOrigins)
    const input = (run.binding.sourceManifest.authorInputs as GenerationAuthorInput[]).find(item => item.id === 'directory:requested-range')!
    const range = JSON.parse(input.text) as { startChapter: number; endChapter: number }
    const authorEdit = { kind: 'blueprint-author-edit' as const, operationId: request.operationId, sourceHandle: handleOf(run),
      requestedRange: { from: range.startChapter, to: range.endChapter }, committedRange: { from: request.startChapter, to: request.endChapter },
      remainingRange: request.endChapter < range.endChapter ? { from: request.endChapter + 1, to: range.endChapter } : null, payloadHash: receipt.payloadHash }
    repository.recordBlueprintAuthorEdit(authorEdit)
    return { ...receipt, authorEdit }
  }
  const assertSynopsisCommit = (handle: MainGenerationRunHandle, synopsis: string, expected: ProjectCoreSynopsisExpected): boolean => {
    const run = requireRun(handle), outline = repository.readPlotOutline(run.runId)
    repository.assertPlotOutlineWritable(run.runId)
    if (outline) {
      if (outline.cursor.kind !== 'complete' || !outline.composition
        || synopsis !== renderPlotOutlineRange(outline.composition.text, outline.range, outline.sourceExpected)
        || !isDeepStrictEqual(expected, outline.sourceExpected)) throw new Error('GENERATION_PLOT_OUTLINE_COMMIT_INVALID')
      if (plotOutlineAlreadyCurrent(run)) return true
    }
    assertSourcesCurrent(handle)
    return false
  }
  const materialAdmissionOf = (run: DurableGenerationRun): MaterialAdmission | undefined => {
    const manifest = run.binding.sourceManifest, decision = manifest.materialDecision as MaterialDecisionReceipt | undefined
    if (decision) return decision.budget ? { kind: 'budget', budget: decision.budget }
      : { kind: 'frozen', optionalContentHashes: decision.included.filter(item => !item.required).map(item => item.contentHash) }
    if (!REVIEW_REVISION_OPERATIONS.includes(manifest.operation as ReviewRevisionContext['operation'])) return undefined
    const model = deps.loadModel(modelReceipt(run.binding).modelId)
    return model ? { kind: 'fresh', budget: resolveMaterialBudget(model, (manifest.policy as MainGenerationPolicy).budget.maxOutputPerRequest) } : undefined
  }
  const readKnowledgeInPrompt = (handle: MainGenerationRunHandle): GenerationKnowledgeSnapshot | undefined => {
    const { knowledgeSnapshot, materialDecision } = requireRun(handle).binding.sourceManifest
    return knowledgeSnapshot ? knowledgeInPrompt(knowledgeSnapshot as GenerationKnowledgeSnapshot, (materialDecision as MaterialDecisionReceipt | undefined)?.included) : undefined
  }
  const readContext = (handle: MainGenerationRunHandle): GenerationRecoveryContext => {
    const run = requireRun(handle), manifest = run.binding.sourceManifest, composition = repository.isPrivatePlanningHistory(run.runId) ? null : repository.readVisibleComposition(run.runId)
    const plotOutline = repository.readPlotOutline(run.runId)
    const continuation = planningContinuation(run)
    const draft = planningDraft(run, plotOutline, continuation)
    const blueprint = manifest.operation === 'chapter-blueprint-directory' ? repository.readBlueprintRecovery(run.runId) : null
    const blueprintSaved = blueprint?.kind === 'available' ? blueprint.authorEdit : null
    const draftSave = draftEffects.readRecovery(run.runId)
    const materialDecision = manifest.materialDecision as MaterialDecisionReceipt | undefined
    const materialAdmission = materialAdmissionOf(run)
    const requiredCandidateDraftIds = new Set((materialDecision?.included ?? [])
      .filter(item => item.required && /^candidate:\d+$/u.test(item.sourceId))
      .map(item => Number(item.sourceId.slice('candidate:'.length))))
    const selectedDrafts = (manifest.selectedDraftIds as number[] ?? []).map(draftId => {
      const row = deps.database.prepare('SELECT d.chapter_number,d.version,c.body FROM drafts d JOIN contents c ON c.id=d.content_id WHERE d.id=?').get(draftId) as { chapter_number: number; version: number; body: string } | undefined
      const ref = run.binding.sourceRefs.find(source => source.sourceId === `draft:${draftId}`)
      return row && ref && row.version === ref.revision && textHash(row.body) === ref.contentHash
        ? { draftId, chapterNumber: row.chapter_number, version: row.version, contentHash: ref.contentHash, content: row.body,
            ...(requiredCandidateDraftIds.has(draftId) ? { required: true } : {}) } : null
    })
    const frozenModel = modelReceipt(run.binding)
    const rows = deps.database.prepare('SELECT attempt_id,usage_receipt_json FROM generation_attempts WHERE run_id=? ORDER BY rowid').all(run.runId) as { attempt_id: string; usage_receipt_json: string }[]
    const last = composition ? deps.database.prepare('SELECT attempt_id FROM generation_artifacts WHERE artifact_id=?').pluck().get(composition.artifactIds.at(-1)) as string : undefined
    return { modelId: frozenModel.modelId, modelReasoning: typeof frozenModel.capabilityEvidence?.reasoning === 'boolean' ? frozenModel.capabilityEvidence.reasoning : null, handle: handleOf(run), operation: manifest.operation as string, chapterNumber: manifest.chapterNumber as number | undefined,
      ...(plotOutline ? { plotOutline, plotOutlineRecovery: plotOutlineRecovery(run, plotOutline) } : {}),
      ...(continuation ? { planningContinuation: continuation } : {}),
      ...(draft ? { planningDraft: draft } : {}),
      ...(blueprint && blueprint.kind !== 'available' ? { blueprintRecovery: {
        sourceHandle: handleOf(run), leaseEpoch: deps.epoch, draft: blueprintRecoveryDraft(run),
        editRange: null, saved: null, writeState: 'unavailable' as const, diagnostic: blueprint.diagnostic,
      } } : manifest.operation === 'chapter-blueprint-directory' && continuation ? { blueprintRecovery: {
        sourceHandle: handleOf(run), leaseEpoch: deps.epoch, draft: blueprintRecoveryDraft(run),
        editRange: continuation.remainingRange, saved: blueprintSaved,
        writeState: blueprintSaved ? 'author-saved' as const : continuation.state === 'save-prefix' ? 'ready' as const : continuation.state as Exclude<PlanningContinuation['state'], 'save-prefix' | 'source-invalid'>,
      } } : {}),
      authorInputs: structuredClone(manifest.authorInputs as GenerationAuthorInput[] ?? []),
      selectedDraftIds: structuredClone(manifest.selectedDraftIds as number[] ?? []), selectedFinalizedDraftIds: structuredClone(manifest.selectedFinalizedDraftIds as number[] ?? []),
      selectedBlueprintChapterNumbers: structuredClone(manifest.selectedBlueprintChapterNumbers as number[] ?? []), composition,
      lastCompositionFinishReason: last ? repository.receipt(last).result?.finishReason ?? null : null,
      attemptedPurposes: rows.map(row => JSON.parse(row.usage_receipt_json).purpose ?? 'unknown'),
      ...(materialDecision?.shortOutlinePromptHash ? { draftShortOutline: shortOutlineContext(run) } : {}),
      ...(rows.some(row => JSON.parse(row.usage_receipt_json).purpose === DRAFT_RECONCILE_PURPOSE) ? { draftReconciliation: {
        artifactIds: rows.filter(row => JSON.parse(row.usage_receipt_json).purpose === DRAFT_RECONCILE_PURPOSE)
          .flatMap(row => { const artifact = repository.receipt(row.attempt_id).artifact; return artifact ? [artifact.artifactId] : [] }),
        completedOutput: (() => {
          const firstDraft = rows.find(row => JSON.parse(row.usage_receipt_json).purpose === 'chapter-draft')
          return !firstDraft || JSON.parse(firstDraft.usage_receipt_json).reconciliationInjected === true ? completedReconciliationOutput(run.runId) : null
        })() } } : {}),
      draftSave,
      ...(manifest.knowledgeSnapshot ? { knowledgeSnapshot: structuredClone(manifest.knowledgeSnapshot) as GenerationKnowledgeSnapshot } : {}),
      ...(selectedDrafts.every(item => item !== null) ? { selectedDrafts } : {}),
      ...(manifest.batchId ? { batchId: manifest.batchId as string } : {}),
      ...(materialAdmission ? { materialAdmission } : {}) }
  }
  const readBatch = (batchId: string) => { assertCurrent(); return draftEffects.readBatch(batchId, deps.projectId) }
  const characters = new CharacterProposalService(deps.database, deps.projectId, (source, forWrite, version) => {
    assertCurrent(); return proveCharacterProposal(deps.database, repository, deps.projectId, source, forWrite, (handle, committedBlueprintChapters) => {
      const run = requireRun(handle)
      if (repository.budget(run.rootActionId).root.status === 'cancelled') throw new Error('CHARACTER_PROPOSAL_SOURCE_CHANGED')
      if (source.kind === 'finalized-generation' && run.binding.sourceManifest.finalizationGenerationContextHash) return
      const current = rebuildForFinishedResult(run)
      const projection = (binding: RunBinding) => ({ sourceManifest: binding.sourceManifest,
        fingerprint: Object.fromEntries(Object.entries(binding.fingerprint).filter(([key]) => !['contextSnapshotHash', 'chapterBriefHash'].includes(key))),
        sources: binding.sourceRefs.filter(ref => !committedBlueprintChapters?.some(chapter => ref.sourceId === `blueprint:${chapter}`))
          .map(({ epoch: _epoch, ...ref }) => { void _epoch; return ref }) })
      const matches = committedBlueprintChapters ? isDeepStrictEqual(projection(run.binding), projection(current)) : compareGenerationSourceBindings(run.binding, current)
      if (!matches) throw new Error('CHARACTER_PROPOSAL_SOURCE_CHANGED')
    }, version)
  }, deps.transferOrigin)
  const imports = new ImportGeneration(
    deps.database,
    repository,
    deps.projectId,
    finishedResultCurrent,
    modelRemoved,
    deps.loadModel,
    deps.epoch,
    target => deps.reasoningReadiness?.rejectedDirectives?.(target) ?? [],
  )
  const legacyRosters = new LegacyRosterGeneration(deps.database, repository, deps.projectId, characters)
  const graphs = new GraphGeneration(deps.database, repository, deps.projectId)
  const finalizations = new FinalizationGeneration(deps.database, repository, deps.projectId, characters, deps.transferOrigin)
  const agents = new AgentGeneration(deps.database, repository, deps.projectId, {
    current: (run, expected) => { try { return compareGenerationSourceBindings(expected ?? run.binding, deps.rebuildBinding(run.binding, currentModelReceipt(run.binding))) } catch { return false } },
    capture: run => deps.rebuildBinding(run.binding, currentModelReceipt(run.binding)),
  })
  const requireEditorInlineRun = (handle: MainGenerationRunHandle) => {
    assertCurrent()
    if (!handle || Object.keys(handle).some(key => !['projectId', 'epoch', 'rootActionId', 'runId'].includes(key))
      || handle.projectId !== deps.projectId || typeof handle.epoch !== 'string' || !handle.epoch) throw new Error('GENERATION_RUN_IDENTITY_MISMATCH')
    const run = repository.get(handle.runId)
    const context = readEditorInlineContext(run)
    if (run.binding.projectId !== handle.projectId || run.rootActionId !== handle.rootActionId
      || handle.epoch !== run.binding.epoch && handle.epoch !== run.binding.sourceManifest.editorInlineOriginEpoch) throw new Error('GENERATION_RUN_IDENTITY_MISMATCH')
    return { run, context }
  }
  const readEditorInlineRecovery = (handle: MainGenerationRunHandle): EditorInlineRecovery => {
    const { run, context } = requireEditorInlineRun(handle)
    const view = viewOf(run)
    const outputs = view.candidates ?? view.artifacts
    const hasFinishedCandidate = outputs.some(item => item.status === 'completed' && item.compositionEligible === true && item.text.trim().length > 0)
    const current = ignoreFailureSync(`Failed to check inline generation sources for run ${run.runId}, keeping original text`, () =>
      repository.budget(run.rootActionId).root.status !== 'cancelled'
      && compareGenerationSourceBindings(
        run.binding,
        deps.rebuildBinding(run.binding, hasFinishedCandidate ? modelReceipt(run.binding) : currentModelReceipt(run.binding)),
      )) ?? false
    return { view, modelId: modelReceipt(run.binding).modelId, context, sourceStatus: current ? 'current' : 'conflict' }
  }
  const readReviewRevisionRecovery = (handle: MainGenerationRunHandle) => reviewRevisions.readRecovery(handle,
    (run, hasFinishedCandidate) => compareGenerationSourceBindings(
      run.binding,
      deps.rebuildBinding(run.binding, hasFinishedCandidate ? modelReceipt(run.binding) : currentModelReceipt(run.binding)),
    ),
    run => viewOf(run).candidates?.at(-1))
  const latestReceipt = (run: DurableGenerationRun) => {
    const last = runAttempts(run.runId).at(-1)
    return last && (volatileReceipts.get(last.attemptId) ?? repository.receipt(last.attemptId))
  }
  const batchStall = (batch: GenerationBatchHistory): GenerationBatchStall | undefined => {
    const pendingCharacters = batch.completedChapters.find(chapter => chapter.characterStatePending)
    const chapterNumber = pendingCharacters?.chapterNumber ?? batch.nextChapterNumber!
    const saved = pendingCharacters ?? batch.completedChapters.find(chapter => chapter.chapterNumber === chapterNumber)
    const stage = saved ? 'finalization' : 'drafting', modelId = batch.models[stage]
    if (!deps.loadModel(modelId)) return { stage, chapterNumber, modelId, cause: 'model-missing' }
    const finalizationId = saved?.finalizationId ?? saved?.pendingFinalizationId
    const slotInspection = saved && finalizationId
      ? finalizations.inspect({ source: { finalizationId, draftId: saved.draftId, chapterNumber, contentHash: saved.contentHash }, stepKey: pendingCharacters ? 'character_cards' : 'chapter_notes' })
      : undefined
    const run = !saved ? batch.currentChapterRunHandle && repository.get(batch.currentChapterRunHandle.runId)
      : slotInspection && (slotInspection.latestInForce ?? slotInspection.latestNonRefresh)
    if (!run || modelReceipt(run.binding).modelId !== modelId || saved && Boolean(slotInspection?.latestInForce)) return { stage, chapterNumber, modelId, cause: 'other' }
    const receipt = latestReceipt(run)
    const finishReason = receipt?.result?.finishReason
    const unusable = saved && (finishReason === 'stop' || finishReason === 'length') && finalizationRetriesWithNewRun(run)
    const cause = finishReason === 'content_filter' ? 'content-blocked' : BATCH_STALL_CAUSE.get(receipt?.failureCode) ?? (unusable ? 'reply-unusable' : undefined)
    return { stage, chapterNumber, modelId, cause: cause ?? 'other' }
  }
  const listRecovery = (): GenerationRecoveryList => {
    assertCurrent()
    const list: GenerationRecoveryList = { planning: [], editors: [], reviews: [], batches: [], drafts: [], partial: false }
    const hasText = (item: { text: string }) => item.text.trim().length > 0
    const attemptRun = deps.database.prepare('SELECT run_id FROM generation_attempts WHERE attempt_id=?').pluck()
    const tailedRuns = new Set(service.readUnsavedTails().filter(hasText)
      .flatMap(tail => { const runId = attemptRun.get(tail.attemptId); return typeof runId === 'string' ? [runId] : [] }))
    const collect = {
      planning: (handle: MainGenerationRunHandle) => {
        const recovery = readContext(handle)
        if (planningRecoverable(recovery)) list.planning.push(recovery)
      },
      review: (handle: MainGenerationRunHandle) => {
        const recovery = readReviewRevisionRecovery(handle)
        const view = viewOf(requireRun(handle))
        if (!tailedRuns.has(handle.runId) && recovery.allSkipped && repository.revisionNoopAcknowledged(handle.runId)) return
        if (tailedRuns.has(handle.runId) || reviewCanResume(view, recovery) || (view.candidates ?? view.artifacts).some(hasText)) list.reviews.push({ view, recovery })
      },
      editor: (handle: MainGenerationRunHandle) => {
        const recovery = readEditorInlineRecovery(handle), outputs = recovery.view.candidates ?? recovery.view.artifacts
        const settled = recovery.view.status === 'cancelled' || !repository.editorInlineAwaitingDelivery(handle.runId)
          && outputs.some(item => item.status === 'completed' && item.compositionEligible === true)
        if (tailedRuns.has(handle.runId) || !settled && (editorCanContinue(recovery) || outputs.some(hasText))) list.editors.push(recovery)
      },
      draft: (handle: MainGenerationRunHandle) => {
        const view = viewOf(requireRun(handle))
        if (draftEffects.readRecovery(handle.runId).kind !== 'absent') {
          list.drafts.push({ view, recovery: readContext(handle) })
          return
        }
        const recovery = readContext(handle)
        if (!recovery.composition && repository.budget(handle.rootActionId).root.status === 'cancelled'
          && view.budgetDiagnostics?.at(-1)?.failureCode === 'GENERATION_CONTEXT_LENGTH_EXCEEDED') return
        const outlineOnly = recovery.attemptedPurposes.every(purpose => purpose === DRAFT_SHORT_OUTLINE_PURPOSE)
          && (recovery.draftShortOutline?.skipped || recovery.draftShortOutline?.completedOutput || recovery.draftShortOutline?.retry?.kind === 'available')
        if (recovery.composition || outlineOnly
          || withoutDraftReconciliationArtifacts([...view.artifacts, ...(view.candidates ?? [])], recovery).some(hasText)
          || view.unsavedTails?.some(hasText)) list.drafts.push({ view, recovery })
      },
    }
    const candidates = candidateRunIds(runIndexOf(deps.database).lookup(click => RECOVERY_KIND.has(click.operation)), { unidentified: 'include' })
    const saved = deps.database.prepare(`SELECT run_id FROM generation_attempts WHERE run_id IN (SELECT value FROM json_each(?))
      AND (json_type(usage_receipt_json,'$.reviewRevisionEffect')='object' OR json_type(usage_receipt_json,'$.draftCommit')='object')`).pluck().all(candidates) as string[]
    for (const run of runSummaries([...RECOVERY_KIND.keys()], new Set(saved.filter(runId => !tailedRuns.has(runId))), () => { list.partial = true })) {
      const kind = RECOVERY_KIND.get(run.operation ?? '')
      if (!kind || (kind === 'draft' && run.batchId)) continue
      try {
        if (!recoveryAbandoned(repository.get(run.handle.runId))) collect[kind](run.handle)
      } catch (error) {
        if (!(error instanceof ReviewSourceDeletedError)) list.partial = true
      }
    }
    if (repository.hasSealedRoot()) list.partial = true
    const batchIds = draftEffects.resumableBatchIds(deps.projectId, () => { list.partial = true })
    if (!batchIds.length) return list
    const commits = draftEffects.batchCommitsForRoots(batchIds)
    for (const batchId of batchIds) {
      try {
        const batch = draftEffects.readBatchHistory(batchId, deps.projectId, commits)
        if (!batch.sourceCurrent || batch.nextChapterNumber === null) continue
        const stalled = ignoreFailureSync(`Failed to read why batch ${batchId} stopped, offering a plain resume`, () => batchStall(batch))
        list.batches.push({ ...batch, ...(stalled ? { stalled } : {}) })
      } catch { list.partial = true }
    }
    return list
  }
  const findBlueprintRecovery = (): GenerationRecoveryContext | null => {
    assertCurrent()
    for (const run of runSummaries(['chapter-blueprint-directory'])) {
      let recovery: GenerationRecoveryContext
      try { recovery = readContext(run.handle) } catch { continue }
      if (recovery.blueprintRecovery && recovery.blueprintRecovery.writeState !== 'complete' && planningRecoverable(recovery)) return recovery
    }
    return null
  }
  const finalizationRecovery = (
    run: DurableGenerationRun,
    latestPendingRefresh?: DurableGenerationRun,
    allowEffect = true,
  ): FinalizationGenerationRecovery => {
    assertCurrent()
    const context = readFinalizationGenerationContext(run), effect = allowEffect ? finalizations.effectInForce(run) : undefined
    if (!effect) assertModelSettingsReadable(run)
    const current = ignoreFailureSync(`Failed to check finalization sources for run ${run.runId}, keeping history readable`, () =>
      repository.budget(run.rootActionId).root.status !== 'cancelled' && finishedResultCurrent(run)) ?? false
    const receipt = latestReceipt(run)
    const latestRefresh = latestPendingRefresh
      ? finalizations.refreshAttempt(latestPendingRefresh, {
          assertModelSettingsReadable,
          viewOf,
          modelIdOf: target => modelReceipt(target.binding).modelId,
          attemptCount: targetRunId => runAttempts(targetRunId).length,
          latestReceipt,
          finishedResultCurrent,
          finalizationPromptOutdated,
          pendingRunIds,
        })
      : undefined
    return { view: viewOf(run), context, modelId: modelReceipt(run.binding).modelId, sourceStatus: current ? 'current' : 'conflict',
      attemptCount: runAttempts(run.runId).length, ...(effect ? { effect } : {}),
      ...(latestRefresh ? { latestRefresh } : {}),
      ...(receipt ? { latestAttempt: { attemptId: receipt.attempt.attemptId, inFlight: ['reserved', 'dispatch-marked'].includes(receipt.attempt.status),
        finishReason: receipt.result?.finishReason ?? null, failureCode: receipt.failureCode ?? null } } : {}) }
  }
  const assertFinalizationSources = (run: DurableGenerationRun) => {
    assertCurrent()
    if (repository.budget(run.rootActionId).root.status === 'cancelled') throw new Error('GENERATION_ACTION_CANCELLED')
    if (!finishedResultCurrent(run)) throw new Error('GENERATION_SOURCE_CHANGED')
  }
  const assertFinishedReviewRevisionSources = (handle: MainGenerationRunHandle) => {
    const run = requireRun(handle, false)
    if (run.status === 'cancelled' || repository.budget(run.rootActionId).root.status === 'cancelled') throw new Error('GENERATION_ACTION_CANCELLED')
    const current = deps.rebuildBinding(run.binding, modelReceipt(run.binding))
    if (!compareGenerationSourceBindings(run.binding, current)) throw new Error('GENERATION_SOURCE_CHANGED')
  }
  const activeRunSummaries = () => {
    const byRun = new Map<string, { runId: string; operation: string; status: string; inFlight: boolean }>()
    for (const [key, entry] of pending.entries()) {
      const runId = parsePendingRunKey(key)
      if (!runId) continue
      byRun.set(runId, { runId, operation: String(entry.operation), status: 'running', inFlight: true })
    }
    for (const runId of runLeases.keys()) {
      if (byRun.has(runId)) continue
      const identity = ignoreFailureSync(`Failed to read active run identity ${runId}`, () => repository.runIdentity(runId))
      if (identity && identity.status === 'running') {
        byRun.set(runId, { runId, operation: identity.operation ?? 'unknown', status: identity.status, inFlight: false })
      }
    }
    return [...byRun.values()]
  }
  const finalizationOpen = (run: DurableGenerationRun): boolean => !finalizations.effectInForce(run)
    && !repository.budget(run.rootActionId).attempts.some(attempt => ['reserved', 'dispatch-marked'].includes(attempt.status))
  const finalizationPromptOutdated = (run: DurableGenerationRun): boolean =>
    ignoreFailureSync(`Failed to check the finalization prompt for run ${run.runId}, keeping the saved result`, () => {
      const context = readFinalizationGenerationContext(run)
      const latest = readFinalizationGenerationContext({ ...run, binding: deps.rebuildBinding(run.binding, modelReceipt(run.binding)) })
      const template = latest.writingLanguage === context.writingLanguage ? latest.template : context.template
      return !isDeepStrictEqual(finalizationGenerationTask({ ...context, template }, deps.transferOrigin?.()), finalizations.task(run))
    }) ?? false
  const finalizationRetriesWithNewRun = (run: DurableGenerationRun): boolean => {
    if (!finalizationOpen(run)) return false
    if (repository.budget(run.rootActionId).root.operation === 'batch-chapters' && modelRemoved(run)) return true
    const candidate = viewOf(run).candidates?.at(-1)
    if (candidate?.status !== 'completed' || !candidate.compositionEligible) return true
    const context = readFinalizationGenerationContext(run)
    return context.slot.stepKey === 'character_cards' && !!characterContractFailure(candidate.text, context.identity)
  }
  const graphRecovery = (run: DurableGenerationRun): GraphGenerationRecovery => {
    assertCurrent()
    const context = readGraphGenerationContext(run), effects = graphs.effects(run)
    const attempts = runAttempts(run.runId)
    if (attempts.length > 1) throw new Error('GENERATION_GRAPH_ATTEMPT_CONFLICT')
    let artifact: GraphGenerationRecovery['artifact'], result: GraphGenerationRecovery['result']
    if (attempts[0]) {
      const candidate = repository.receipt(attempts[0].attemptId).artifact
      if (candidate) {
        const reference = { artifactId: candidate.artifactId, revision: candidate.revision, textHash: candidate.textHash }
        ignoreFailureSync(`Failed to read graph result for run ${run.runId}, keeping raw output`, () => {
          result = graphs.result(run, reference)
          artifact = reference
        })
      }
    }
    const current = ignoreFailureSync(`Failed to check graph sources for run ${run.runId}, keeping historical result`, () => {
      assertFinalizationSources(run)
      return true
    }) ?? false
    return { view: viewOf(run), modelId: modelReceipt(run.binding).modelId, context, effects, attemptCount: attempts.length,
      sourceStatus: current ? 'current' : 'conflict', ...(artifact && result ? { artifact, result } : {}) }
  }
  const legacyRosterRecovery = (run: DurableGenerationRun): LegacyRosterGenerationRecovery => {
    assertCurrent()
    const context = readLegacyRosterGenerationContext(run), proposal = legacyRosters.proposal(run), artifact = legacyRosters.artifactFor(run)
    const current = ignoreFailureSync(`Failed to check legacy roster sources for run ${run.runId}, keeping candidate and proposal`, () => {
      assertFinalizationSources(run)
      return true
    }) ?? false
    return { view: viewOf(run), modelId: modelReceipt(run.binding).modelId, context, sourceStatus: current ? 'current' : 'conflict',
      attemptCount: runAttempts(run.runId).length,
      ...(artifact ? {artifact} : {}), ...(proposal ? {proposal} : {}) }
  }
  return { begin: (selection: BeginGenerationRequest) => begin(selection), bindMaterialDecision, execute: (request: ExecuteGenerationRequest) => execute(request), resume, list, assertSourcesCurrent,
    readLegacyRosterSource: () => { assertCurrent(); return readLegacyRosterSource(deps.database) },
    adoptLegacyCards: (request: LegacyRosterGenerationChannels['legacy-roster:adopt-existing']['args'][0]) => { assertCurrent(); return adoptLegacyCards(deps.database, request) },
    beginLegacyRosterGeneration: (request: LegacyRosterGenerationChannels['legacy-roster:begin']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => !['modelId','uiActionNonce'].includes(key)) || typeof request.uiActionNonce !== 'string'
        || !request.uiActionNonce.trim() || request.uiActionNonce.length > 256) throw new Error('GENERATION_LEGACY_REQUEST_INVALID')
      const rows = sameClick(request.uiActionNonce, ['legacy-character-roster-repair'])
      if (rows.length > 1) throw new Error('GENERATION_NONCE_CONFLICT')
      if (rows[0]) return legacyRosterRecovery(repository.get(rows[0]))
      const view = begin({operation:'legacy-character-roster-repair',uiActionNonce:request.uiActionNonce,modelId:request.modelId,
        selectedDraftIds:[],selectedFinalizedDraftIds:[],promptKeys:['legacy-roster'],skillStages:[],output:'structured-data',legacyRosterKey:randomUUID()},false,false,false,false,true)
      return legacyRosterRecovery(repository.get(view.handle.runId))
    },
    readLegacyRosterGeneration: (request: LegacyRosterGenerationChannels['legacy-roster:read']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => key !== 'handle')) throw new Error('GENERATION_LEGACY_REQUEST_INVALID')
      return legacyRosterRecovery(legacyRosters.require(request.handle))
    },
    executeLegacyRosterGeneration: async (request: LegacyRosterGenerationChannels['legacy-roster:execute']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => key !== 'handle')) throw new Error('GENERATION_LEGACY_REQUEST_INVALID')
      let run = legacyRosters.require(request.handle)
      const context = readLegacyRosterGenerationContext(run), initialTask = legacyRosters.task(run)
      let stageTask = initialTask, total = 0
      for (const stage of ['initial','repair'] as const) {
        let previousText: string | undefined
        for (let ordinal = 0; ordinal < 3; ordinal++, total++) {
          const task = previousText === undefined ? stageTask : buildLegacyRosterReplacementTask(stageTask, previousText, context.source.writingLanguage)
          const invocationNonce = `legacy:${stage}:${ordinal}`
          const requestHash = textHash(JSON.stringify([task,run.binding.fingerprint.modelLeaseRevision,run.binding.fingerprint.policyHash]))
          const prior = repository.findInvocation(run.runId,invocationNonce,requestHash)
          let result: MainGenerationExecuteReceipt
          if (prior) result = await (pending.get(JSON.stringify([run.runId,invocationNonce]))?.promise ?? outcomeOf(volatileReceipts.get(prior.attempt.attemptId) ?? prior,task))
          else {
            legacyRosters.assertMutable(run)
            if (runAttempts(run.runId).length !== total) throw new Error('GENERATION_LEGACY_ATTEMPT_CONFLICT')
            const current = viewOf(run).nonReplayable ? await resume(handleOf(run)) : viewOf(run)
            result = await execute({handle:current.handle,invocationNonce,task},false,false,false,false,true)
          }
          run = repository.get(run.runId)
          const reference = result.outcome.receipt.visibleArtifact
          const candidate = (result.run.candidates ?? result.run.artifacts).find(item => item.artifactId === reference.artifactId)
          if (!candidate?.compositionEligible || repository.budget(run.rootActionId).root.status === 'cancelled') return result
          if (textHash(candidate.text) !== candidate.textHash) throw new Error('GENERATION_LEGACY_ARTIFACT_INVALID')
          if (result.outcome.finishReason === 'length') {
            if (ordinal === 2) return result
            previousText = candidate.text
            continue
          }
          if (result.outcome.finishReason !== 'stop' || result.outcome.status !== 'completed') return result
          try { parseLegacyRosterJson(candidate.text); return result } catch {
            if (stage === 'repair') return result
            stageTask = buildLegacyRosterJsonRepairTask(candidate.text)
            total++
            break
          }
        }
      }
      throw new Error('GENERATION_LEGACY_ATTEMPT_CONFLICT')
    },
    stageLegacyRosterGeneration: (request: LegacyRosterGenerationChannels['legacy-roster:stage']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => !['handle','artifact'].includes(key))) throw new Error('GENERATION_LEGACY_REQUEST_INVALID')
      return legacyRosters.stage(request.handle,request.artifact,assertFinalizationSources)
    },
    cancelLegacyRosterGeneration: (request: LegacyRosterGenerationChannels['legacy-roster:cancel']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => key !== 'handle')) throw new Error('GENERATION_LEGACY_REQUEST_INVALID')
      const run = legacyRosters.require(request.handle); service.cancel(run.rootActionId); return viewOf(repository.get(run.runId))
    },
    beginGraphGeneration: (request: GraphGenerationChannels['graph-generation:begin']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => !['input', 'modelId', 'uiActionNonce'].includes(key))
        || typeof request.uiActionNonce !== 'string' || !request.uiActionNonce.trim() || request.uiActionNonce.length > 256) throw new Error('GENERATION_GRAPH_INPUT_INVALID')
      const input = validateGraphGenerationInput(request.input)
      const rows = sameClick(request.uiActionNonce, Object.values(graphOperations))
      if (rows.length > 1) throw new Error('GENERATION_NONCE_CONFLICT')
      if (rows[0]) {
        const run = repository.get(rows[0])
        if (!isDeepStrictEqual(readGraphGenerationContext(run).input, input)) throw new Error('GENERATION_NONCE_CONFLICT')
        return graphRecovery(run)
      }
      const view = begin({ operation: graphOperations[input.kind], uiActionNonce: request.uiActionNonce, modelId: request.modelId,
        selectedDraftIds: [], selectedFinalizedDraftIds: [], promptKeys: [`graph-${input.kind}`], skillStages: [], output: 'structured-data',
        graphGenerationInput: input, graphGenerationKey: randomUUID() }, false, false, false, true)
      return graphRecovery(repository.get(view.handle.runId))
    },
    readGraphGeneration: (request: GraphGenerationChannels['graph-generation:read']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => key !== 'handle')) throw new Error('GENERATION_GRAPH_REQUEST_INVALID')
      return graphRecovery(graphs.require(request.handle))
    },
    readLatestContinuityCheck: (): GraphGenerationRecovery | null => {
      assertCurrent()
      const rows = newestFirst(candidateRunIds(runIndexOf(deps.database).lookup(click => click.projectId === deps.projectId && click.operation === graphOperations.continuity), { unidentified: 'include' }))
      for (const runId of rows) {
        let recovery: GraphGenerationRecovery
        try {
          const run = repository.get(runId)
          if (run.binding.projectId !== deps.projectId || run.binding.sourceManifest?.operation !== graphOperations.continuity) continue
          recovery = graphRecovery(run)
        } catch { continue }
        if (recovery.result) return recovery
      }
      return null
    },
    listContinuitySuggestions: (request: GraphGenerationChannels['graph-generation:suggestions']['args'][0]): ContinuitySuggestionList | null => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => key !== 'finalizationId') || typeof request.finalizationId !== 'string') throw new Error('GENERATION_GRAPH_REQUEST_INVALID')
      const rows = newestFirst(candidateRunIds(runIndexOf(deps.database).lookup(click => click.projectId === deps.projectId && click.operation === graphOperations['continuity-suggest']), { unidentified: 'include' }))
      for (const runId of rows) {
        let recovery: GraphGenerationRecovery
        try {
          const run = repository.get(runId)
          if ((run.binding.sourceManifest?.graphGenerationInput as { finalizationId?: unknown } | undefined)?.finalizationId !== request.finalizationId) continue
          recovery = graphRecovery(run)
        } catch { continue }
        const { context, result } = recovery
        if (context.kind !== 'continuity-suggest' || result?.kind !== 'continuity-suggest') continue
        const statuses = BlueprintSuggestionRepository.materialize(deps.database, request.finalizationId, runId, context.chapters, result)
        if (!statuses) return null
        const nodes = new Map(context.nodes.map(node => [node.eventId, node]))
        return { runId, checkedChapters: context.chapters.map(chapter => chapter.chapterNumber), droppedSuggestions: result.droppedSuggestions,
          suggestions: result.suggestions.flatMap(suggestion => {
            const status = statuses.get(suggestion.chapterNumber)
            const chapter = context.chapters.find(item => item.chapterNumber === suggestion.chapterNumber)!
            return status ? [{ suggestionId: `${runId}:${suggestion.chapterNumber}`, chapterNumber: suggestion.chapterNumber, status, issues: suggestion.issues,
              basis: suggestion.eventIds.map(id => nodes.get(id)!), before: patchedFields(chapter, suggestion.patch), after: suggestion.patch }] : []
          }) }
      }
      return null
    },
    listStateFindings: (): StateFinding[] => {
      assertCurrent()
      const runIds = repository.runsOfOperation(graphOperations['state-check'], deps.projectId)
      if (runIds.length === 0) return []
      const finalized = finalizedChapters(deps.database)
      const blueprints = BlueprintRepository.getAll(deps.database)
      const matchingChapters = new Map(blueprints.filter(row => !finalized.has(row.chapterNumber))
        .map(row => [row.chapterNumber, continuityCheckChapter(row)]))
      if (matchingChapters.size === 0) return []
      const runs = readStateCheckRuns(deps.database, deps.projectId, { matchingChapters, runIds })
      if (!runs.some(run => run.result.findings.length > 0)) return []
      return stateFindings(runs, { blueprints, finalized, nodes: SummaryRepository.readContinuityNodesForPreflight(deps.database) })
    },
    decideContinuitySuggestion: (request: GraphGenerationChannels['graph-generation:decide-suggestion']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => !['suggestionId', 'decision'].includes(key)) || typeof request.suggestionId !== 'string'
        || !['accept', 'reject'].includes(request.decision)) throw new Error('GENERATION_GRAPH_REQUEST_INVALID')
      return BlueprintSuggestionRepository.decide(deps.database, request.suggestionId, request.decision)
    },
    executeGraphGeneration: async (request: GraphGenerationChannels['graph-generation:execute']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => key !== 'handle')) throw new Error('GENERATION_GRAPH_REQUEST_INVALID')
      const run = graphs.require(request.handle), task = graphs.task(run), invocationNonce = 'graph:0'
      const requestHash = textHash(JSON.stringify([task, run.binding.fingerprint.modelLeaseRevision, run.binding.fingerprint.policyHash]))
      const prior = repository.findInvocation(run.runId, invocationNonce, requestHash)
      if (prior) return pending.get(JSON.stringify([run.runId, invocationNonce]))?.promise ?? outcomeOf(volatileReceipts.get(prior.attempt.attemptId) ?? prior, task)
      graphs.assertMutable(run)
      legacyRosters.assertMutable(run)
      if (runAttempts(run.runId).length !== 0) throw new Error('GENERATION_GRAPH_ATTEMPT_CONFLICT')
      const current = viewOf(run).nonReplayable ? await resume(handleOf(run)) : viewOf(run)
      return execute({ handle: current.handle, invocationNonce, task }, false, false, false, true)
    },
    confirmGraphGeneration: (request: GraphGenerationChannels['graph-generation:confirm']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => !['handle', 'artifact', 'index'].includes(key))) throw new Error('GENERATION_GRAPH_REQUEST_INVALID')
      return graphs.confirm(request.handle, request.artifact, request.index, assertFinalizationSources)
    },
    cancelGraphGeneration: (request: GraphGenerationChannels['graph-generation:cancel']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => key !== 'handle')) throw new Error('GENERATION_GRAPH_REQUEST_INVALID')
      const run = graphs.require(request.handle)
      service.cancel(run.rootActionId)
      return viewOf(repository.get(run.runId))
    },
    readFinalizationGeneration: (request: FinalizationGenerationChannels['finalization-generation:read']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => key !== 'slot')) throw new Error('GENERATION_FINALIZATION_SLOT_INVALID')
      const slotState = finalizations.inspect(request.slot)
      const baseRun = slotState.latestInForce ?? slotState.latestNonRefresh ?? slotState.latest
      return baseRun ? finalizationRecovery(baseRun, slotState.latestPendingRefresh, slotState.latestInForce?.runId === baseRun.runId) : null
    },
    beginFinalizationGeneration: (request: FinalizationGenerationChannels['finalization-generation:begin']['args'][0]) => {
      assertCurrent()
      const plan = finalizations.planBegin(request, {
        viewOf,
        latestReceipt,
        attemptCount: targetRunId => runAttempts(targetRunId).length,
        pendingRunIds,
        modelIdOf: target => modelReceipt(target.binding).modelId,
        modelRemoved,
        replaceableModelRemoved,
        finalizationOpen,
        finalizationPromptOutdated,
        finalizationRetriesWithNewRun,
        finishedResultCurrent,
        validateExplicitBatchParent: (requestedRootId, slot, inferredRootId) => {
          const root = repository.budget(requestedRootId).root
          if (root.operation !== 'batch-chapters' || root.projectId !== deps.projectId || (inferredRootId && inferredRootId !== requestedRootId)) {
            throw new Error('GENERATION_FINALIZATION_PARENT_INVALID')
          }
          const runs = runIndexOf(deps.database).runsOfRoot(root.rootActionId).map(entry => repository.get(entry.runId))
          const batchRoot = runs.find(run => run.binding.sourceManifest.operation === 'batch-chapters')
          const committed = runs.filter(run => run.binding.sourceManifest.operation === 'chapter-draft')
            .map(run => draftEffects.readCommit(run.runId)).find(receipt => receipt?.id === slot.source.draftId)
          if (!batchRoot || !committed || committed.contentHash !== slot.source.contentHash) throw new Error('GENERATION_FINALIZATION_PARENT_INVALID')
          return { parentRootActionId: root.rootActionId, selectedModelId: draftEffects.batchModels(batchRoot).finalization }
        },
      })
      if (plan.kind === 'reuse') return finalizationRecovery(plan.run, plan.latestPendingRefresh)
      const { slot } = request
      const prepared = finalizedCharacters.readContext(slot.source.draftId, plan.refreshMode ? { refreshMode: true } : undefined)
      if (!isDeepStrictEqual(prepared.context.source, slot.source)) throw new Error('GENERATION_FINALIZATION_SOURCE_CHANGED')
      const characterStep = slot.stepKey === 'character_cards'
      const view = begin({
        operation: characterStep ? 'finalized-character-state' : 'finalized-chapter-notes',
        uiActionNonce: plan.uiActionNonce,
        modelId: plan.selectedModelId,
        chapterNumber: slot.source.chapterNumber,
        selectedDraftIds: [],
        selectedFinalizedDraftIds: [slot.source.draftId],
        promptKeys: [characterStep ? 'update_character_cards' : 'generate_chapter_notes'],
        skillStages: [],
        output: characterStep ? 'structured-data' : 'visible-text',
        authorInputs: [{ id: 'finalized-character-context', text: JSON.stringify(prepared.context) }],
        ...(characterStep ? { finalizedCharacterContextId: prepared.contextId } : {}),
        ...(plan.parentRootActionId ? { parentRootActionId: plan.parentRootActionId } : {}),
        finalizationGenerationSlot: slot,
        ...(plan.refreshMode ? { finalizationRefreshMode: true } : {}),
      }, false, false, true)
      return finalizationRecovery(repository.get(view.handle.runId))
    },
    executeFinalizationGeneration: async (request: FinalizationGenerationChannels['finalization-generation:execute']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => !['handle', 'retryOf', 'recoverFrom'].includes(key))
        || request.recoverFrom !== undefined && (request.retryOf !== undefined || typeof request.recoverFrom !== 'string' || !ATTEMPT_ID.test(request.recoverFrom))) throw new Error('GENERATION_FINALIZATION_REQUEST_INVALID')
      let run = finalizations.require(request.handle)
      const initialTask = finalizations.task(run), context = readFinalizationGenerationContext(run)
      const replay = (attempt: ReturnType<typeof runAttempts>[number]) => pending.get(JSON.stringify([run.runId, attempt.invocationNonce]))?.promise
        ?? outcomeOf(volatileReceipts.get(attempt.attemptId) ?? repository.receipt(attempt.attemptId), { purpose: attempt.purpose })
      const failureOf = (text: string) => characterContractFailure(text, context.identity)
      const repairTask = (invalidText: string | undefined, ordinal: number | string, error?: Error): GenerationTask =>
        buildFinalizationRepairTask(initialTask, context.writingLanguage, invalidText, ordinal, error, context.refreshMode === true)
      const assertRootIdle = () => {
        const budget = repository.budget(run.rootActionId)
        if (budget.blockedCode) throw new Error(budget.blockedCode)
        if (service.readUnsavedTails().some(tail => repository.receipt(tail.attemptId).run.rootActionId === run.rootActionId)) throw new Error('GENERATION_FINALIZATION_ARTIFACT_INVALID')
        if (!['active', 'paused'].includes(budget.root.status)
          || budget.attempts.some(attempt => ['reserved', 'dispatch-marked'].includes(attempt.status))
          || pendingRunIds().some(runId => repository.get(runId).rootActionId === run.rootActionId)) throw new Error('GENERATION_DISPATCH_BLOCKED')
      }
      const explicitExecute = async (invocationNonce: string, assertAvailable: () => void, task: () => GenerationTask) => {
        if (viewOf(run).nonReplayable) {
          try { await resume(handleOf(run)) } catch (error) {
            const existing = runAttempts(run.runId).find(attempt => attempt.invocationNonce === invocationNonce)
            if (existing) return replay(existing)
            if (!(error instanceof Error) || error.message !== 'GENERATION_RESUME_REFUSED' || viewOf(repository.get(run.runId)).nonReplayable) throw error
          }
        }
        run = repository.get(run.runId)
        const existing = runAttempts(run.runId).find(attempt => attempt.invocationNonce === invocationNonce)
        if (existing) return replay(existing)
        assertAvailable()
        return execute({ handle: handleOf(run), invocationNonce, task: task() }, false, false, true)
      }
      const isReplayableAttempt = (attempt: ReturnType<typeof runAttempts>[number]) =>
        !['reserved', 'dispatch-marked'].includes(attempt.status) || pending.has(JSON.stringify([run.runId, attempt.invocationNonce]))
      const generateWithRepairs = async (nonceOf: (ordinal: number) => string, first: () => Promise<MainGenerationExecuteReceipt>) => {
        let invalidText: string | undefined, failure: Error | undefined
        for (let ordinal = 0; ordinal <= FINALIZATION_CHARACTER_MAX_REPLAY_ORDINAL; ordinal++) {
          const invocationNonce = nonceOf(ordinal)
          const prior = runAttempts(run.runId).find(attempt => attempt.invocationNonce === invocationNonce)
          let result: MainGenerationExecuteReceipt
          if (prior) {
            if (!isReplayableAttempt(prior)) throw new Error('GENERATION_DISPATCH_BLOCKED')
            result = await replay(prior)
          }
          else if (ordinal === 0) result = await first()
          else {
            if (runAttempts(run.runId).at(-1)?.invocationNonce !== nonceOf(ordinal - 1)) throw new Error('GENERATION_FINALIZATION_ATTEMPT_CONFLICT')
            const current = viewOf(run).nonReplayable ? await resume(handleOf(run)) : viewOf(run)
            result = await execute({ handle: current.handle, invocationNonce, task: repairTask(invalidText, invocationNonce.slice('finalization:'.length), failure) }, false, false, true)
          }
          run = repository.get(run.runId)
          if (context.slot.stepKey === 'character_cards' && ordinal < FINALIZATION_CHARACTER_MAX_REPLAY_ORDINAL
            && runAttempts(run.runId).some(attempt => attempt.invocationNonce === nonceOf(ordinal + 1) && isReplayableAttempt(attempt))) continue
          if (context.slot.stepKey !== 'character_cards' || result.outcome.status !== 'completed' || ordinal >= FINALIZATION_CHARACTER_MAX_REPAIR_ROUNDS
            || repository.budget(run.rootActionId).root.status === 'cancelled') return result
          const reference = result.outcome.receipt.visibleArtifact
          const candidate = (result.run.candidates ?? result.run.artifacts).find(item => item.artifactId === reference.artifactId)
          if (!candidate?.compositionEligible) return result
          if (textHash(candidate.text) !== candidate.textHash) throw new Error('GENERATION_FINALIZATION_ARTIFACT_INVALID')
          failure = failureOf(result.outcome.content)
          if (!failure) return result
          invalidText = result.outcome.content
        }
        throw new Error('GENERATION_FINALIZATION_ATTEMPT_CONFLICT')
      }
      const failedAttemptId = request.recoverFrom
      const recoverNonce = (ordinal: number) => `finalization:recover:${failedAttemptId}${ordinal ? `:${ordinal}` : ''}`
      if (failedAttemptId !== undefined && runAttempts(run.runId).some(attempt => attempt.attemptId === failedAttemptId || attempt.invocationNonce === recoverNonce(0))) {
        const assertAvailable = () => {
          finalizations.assertMutable(run)
          assertFinalizationSources(run)
          if (runAttempts(run.runId).at(-1)?.attemptId !== failedAttemptId) throw new Error('GENERATION_FINALIZATION_RECOVERY_UNAVAILABLE')
          const receipt = volatileReceipts.get(failedAttemptId) ?? repository.receipt(failedAttemptId)
          if (['reserved', 'dispatch-marked'].includes(receipt.attempt.status)
            || !receipt.failureCode && !receipt.unsavedTail && receipt.result?.finishReason === 'stop' && !!receipt.artifact?.text.trim()) throw new Error('GENERATION_FINALIZATION_RECOVERY_UNAVAILABLE')
          assertRootIdle()
        }
        return generateWithRepairs(recoverNonce, () => { assertAvailable(); return explicitExecute(recoverNonce(0), assertAvailable, () => initialTask) })
      }
      if (request.retryOf !== undefined) {
        if (context.slot.stepKey !== 'character_cards') throw new Error('GENERATION_FINALIZATION_REQUEST_INVALID')
        const retryOf = structuredClone(request.retryOf)
        const proof = finalizations.artifact(run, retryOf)
        const invocationNonce = `finalization:retry:${proof.attemptId}`
        const prior = runAttempts(run.runId).find(attempt => attempt.invocationNonce === invocationNonce)
        if (prior) return replay(prior)
        const assertAvailable = () => {
          finalizations.assertMutable(run)
          assertFinalizationSources(run)
          if (runAttempts(run.runId).at(-1)?.attemptId !== proof.attemptId) throw new Error('GENERATION_FINALIZATION_ATTEMPT_CONFLICT')
          const currentProof = finalizations.artifact(run, retryOf)
          const receipt = volatileReceipts.get(proof.attemptId) ?? currentProof.receipt
          if (receipt.failureCode || receipt.unsavedTail) throw new Error('GENERATION_FINALIZATION_ARTIFACT_INVALID')
          assertRootIdle()
        }
        assertAvailable()
        const failure = failureOf(proof.artifact.text)
        if (!failure) return outcomeOf(proof.receipt, { purpose: attemptPurpose(proof.attemptId) })
        return explicitExecute(invocationNonce, assertAvailable, () => repairTask(proof.artifact.text, proof.attemptId, failure))
      }
      const latestExplicit = runAttempts(run.runId).reverse().find(attempt => /^finalization:(retry|recover):/.test(attempt.invocationNonce))
      if (latestExplicit) return replay(latestExplicit)
      return generateWithRepairs(ordinal => `finalization:${ordinal}`, async () => {
        if (runAttempts(run.runId).length !== 0) throw new Error('GENERATION_FINALIZATION_ATTEMPT_CONFLICT')
        const current = viewOf(run).nonReplayable ? await resume(handleOf(run)) : viewOf(run)
        return execute({ handle: current.handle, invocationNonce: 'finalization:0', task: initialTask }, false, false, true)
      })
    },
    commitFinalizationGeneration: (request: FinalizationGenerationChannels['finalization-generation:commit']['args'][0]) => {
      assertCurrent()
      if (
        !request
        || typeof request !== 'object'
        || Array.isArray(request)
        || Object.keys(request).some(key => !['handle', 'artifact', 'allowPartialCommit'].includes(key))
        || (request.allowPartialCommit !== undefined && typeof request.allowPartialCommit !== 'boolean')
      ) throw new Error('GENERATION_FINALIZATION_REQUEST_INVALID')
      return finalizations.commit(request.handle, request.artifact, characters, assertFinalizationSources, {
        allowPartialCommit: request.allowPartialCommit === true,
      })
    },
    cancelFinalizationGeneration: (request: FinalizationGenerationChannels['finalization-generation:cancel']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => key !== 'handle')) throw new Error('GENERATION_FINALIZATION_REQUEST_INVALID')
      const run = finalizations.require(request.handle)
      if (!finalizations.sealedEffect(run)) {
        service.cancel(run.rootActionId)
      }
      return viewOf(repository.get(run.runId))
    },
    readEditorInlineRecovery,
    cancelEditorInline: (handle: MainGenerationRunHandle) => {
      const { run } = requireEditorInlineRun(handle)
      service.cancel(run.rootActionId)
      return viewOf(repository.get(run.runId))
    },
    beginEditorInline: (request: EditorInlineGenerationChannels['editor-inline:begin']['args'][0]) => {
      assertCurrent()
      if (!request || Object.keys(request).some(key => !['input', 'modelId', 'uiActionNonce'].includes(key))
        || typeof request.uiActionNonce !== 'string' || !request.uiActionNonce.trim() || request.uiActionNonce.length > 256) throw new Error('GENERATION_EDITOR_INPUT_INVALID')
      const input = validateEditorInlineInput(request.input)
      const rows = deps.database.prepare("SELECT r.run_id FROM generation_runs r JOIN generation_roots g ON g.root_action_id=r.root_action_id WHERE json_extract(g.action_json,'$.operation')='editor-inline' AND json_extract(g.action_json,'$.projectId')=? AND json_extract(g.action_json,'$.uiActionNonce')=?").all(deps.projectId, request.uiActionNonce) as { run_id: string }[]
      if (rows.length > 1) throw new Error('GENERATION_NONCE_CONFLICT')
      if (rows[0]) {
        const prior = repository.get(rows[0].run_id)
        if (!isDeepStrictEqual(input, prior.binding.sourceManifest.editorInlineInput) || request.modelId !== modelReceipt(prior.binding).modelId) throw new Error('GENERATION_NONCE_CONFLICT')
        return readEditorInlineRecovery(handleOf(prior))
      }
      if (!canStartEditorInline(input)) throw new Error('GENERATION_EDITOR_INPUT_INVALID')
      const view = begin({ operation: 'editor-inline', uiActionNonce: request.uiActionNonce, modelId: request.modelId,
        selectedDraftIds: [], selectedFinalizedDraftIds: [], promptKeys: ['edit_selected_text'], skillStages: [], output: 'visible-text', editorInlineInput: input }, false, true)
      return readEditorInlineRecovery(view.handle)
    },
    executeEditorInline: async (handle: MainGenerationRunHandle) => {
      const { run, context } = requireEditorInlineRun(handle)
      const task = readEditorInlineTask(run)
      const invocationNonce = 'editor-inline:0'
      const requestHash = textHash(JSON.stringify([task, run.binding.fingerprint.modelLeaseRevision, run.binding.fingerprint.policyHash]))
      const prior = repository.findInvocation(run.runId, invocationNonce, requestHash)
      if (prior) {
        const running = pending.get(JSON.stringify([run.runId, invocationNonce]))
        return running ? running.promise : outcomeOf(volatileReceipts.get(prior.attempt.attemptId) ?? prior, task)
      }
      if (runAttempts(run.runId).length !== 0) throw new Error('GENERATION_EDITOR_ATTEMPT_CONFLICT')
      if (!canStartEditorInline(context)) throw new Error('GENERATION_EDITOR_INPUT_INVALID')
      const current = viewOf(run).nonReplayable ? await resume(handleOf(run)) : viewOf(run)
      repository.markEditorInlineAwaitingDelivery(run.runId)
      return execute({ handle: current.handle, invocationNonce, task }, false, true)
    },
    acknowledgeEditorInline: (handle: MainGenerationRunHandle) => {
      const { run } = requireEditorInlineRun(handle)
      repository.recordEditorInlineDelivery(run.runId)
    },
    readImportGeneration: (slot: ImportGenerationSlot, runId?: string, options?: { recoverPendingBlueprintSplit?: boolean; preferredModelId?: string }) => {
      assertCurrent()
      const run = imports.find(slot)
      if (!run) return null
      const retryMode = repository.importBlueprintRetryMode(run.runId)
      const payload = () => ({
        view: viewOf(run),
        modelId: modelReceipt(run.binding).modelId,
        frozenContext: imports.context(run),
        ...(retryMode ? { blueprintRetryMode: retryMode } : {}),
      })
      if (run.runId === runId) return payload()
      if (imports.splitRetired(run)) return null
      if (options?.recoverPendingBlueprintSplit && imports.pendingBlueprintLengthRecovery(run, options.preferredModelId)) return payload()
      if (imports.retryable(run, options?.preferredModelId)) return null
      return payload()
    },
    assertImportGenerationSources: (handle: MainGenerationRunHandle, slot?: ImportGenerationSlot, allowLegacyStyle = false) => {
      const run = requireRun(handle)
      if (!run.binding.sourceManifest.importSlot) {
        if (!allowLegacyStyle || !slot || slot.stage !== 'style' || run.binding.sourceManifest.operation !== 'analyze-writing-style'
          || !repository.budget(run.rootActionId).attempts.some(attempt => { const receipt = repository.receipt(attempt.attemptId); return receipt.run.runId === run.runId && receipt.result?.finishReason === 'stop' }))
          throw new Error('GENERATION_IMPORT_EFFECT_SLOT_CHANGED')
        assertSourcesCurrent(handle); return
      }
      if (!slot || !isDeepStrictEqual(imports.context(run).slot, slot)) throw new Error('GENERATION_IMPORT_EFFECT_SLOT_CHANGED')
      if (imports.find(slot)?.runId !== run.runId || repository.importRetired(run.runId) || repository.budget(run.rootActionId).root.status === 'cancelled'
        || !imports.hasAttempts(run) || imports.rejected(run))
        throw new Error('GENERATION_IMPORT_EFFECT_STALE')
      if (!finishedResultCurrent(run))
        throw new Error(compareGenerationSourceBindings(run.binding, deps.rebuildBinding(run.binding, modelReceipt(run.binding))) ? 'GENERATION_IMPORT_EFFECT_MODEL_CHANGED' : 'GENERATION_IMPORT_EFFECT_SOURCE_CHANGED')
    },
    executeImportGeneration: async (request: import('../../src/shared/import-generation').ImportGenerationChannels['import-generation:execute']['args'][0]) => {
      const run = requireRun(request.handle)
      if (!Number.isSafeInteger(request.ordinal) || request.ordinal < 0 || request.ordinal >= IMPORT_SLOT_MAX_REQUESTS) throw new Error('GENERATION_IMPORT_ORDINAL_INVALID')
      imports.context(run)
      const invocationNonce = `import:${request.ordinal}`
      const prior = deps.database.prepare('SELECT attempt_id,usage_receipt_json FROM generation_attempts WHERE run_id=? AND invocation_nonce=?').get(run.runId, invocationNonce) as { attempt_id: string; usage_receipt_json: string } | undefined
      if (prior) {
        const usage = JSON.parse(prior.usage_receipt_json) as { replayTask?: GenerationTask; requestHash?: string }
        if (!usage.replayTask || textHash(JSON.stringify([usage.replayTask, run.binding.fingerprint.modelLeaseRevision, run.binding.fingerprint.policyHash])) !== usage.requestHash) throw new Error('GENERATION_IMPORT_TASK_INVALID')
        const running = pending.get(JSON.stringify([run.runId, invocationNonce]))
        return running ? running.promise : outcomeOf(repository.receipt(prior.attempt_id), usage.replayTask)
      }
      const count = runAttempts(run.runId).length
      if (count !== request.ordinal) throw new Error('GENERATION_IMPORT_ORDINAL_GAP')
      imports.assertMutable(run)
      imports.assertExecution(run, request.execution)
      const previous = runAttempts(run.runId).map(attempt => repository.receipt(attempt.attemptId))
      if (previous.some(receipt => receipt.result?.finishReason !== 'stop')) throw new Error('GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE')
      imports.abandonIfUnableToRequest(run)
      const current = viewOf(run).nonReplayable ? await resume(request.handle) : viewOf(run)
      return execute({ handle: current.handle, invocationNonce, task: request.task }, request.execution)
    },
    splitImportBlueprintSlot: (request: import('../../src/shared/import-generation').ImportGenerationChannels['import-generation:split-blueprint-slot']['args'][0]) => {
      assertCurrent()
      const run = requireRun(request.handle)
      const slot = imports.context(run).slot
      if (slot.stage !== 'blueprints' || run.binding.sourceManifest.operation !== 'import-blueprints') {
        throw new Error('GENERATION_IMPORT_STAGE_INVALID')
      }
      const range = parseImportRunChapterBatchCheckpointId(slot.batchId)
      if (!range || range.contentFingerprintPrefixes.length <= 1) {
        throw new Error('GENERATION_IMPORT_SPLIT_NOT_ALLOWED')
      }
      const splitAt = Math.floor(range.contentFingerprintPrefixes.length / 2)
      return deps.database.transaction(() => {
        imports.assertMutable(run)
        imports.assertExecution(run, request.execution)
        const budget = repository.budget(run.rootActionId)
        if (budget.root.status === 'cancelled') {
          throw new Error('GENERATION_ACTION_CANCELLED')
        }
        if (budget.blockedCode || rootBudgetExhausted(budget.policy, budget.attempts, budget.activeElapsedMs)) {
          throw new Error(budget.blockedCode ?? 'ROOT_BUDGET_EXHAUSTED')
        }
        const attempts = runAttempts(run.runId)
        if (attempts.length === 0 || attempts.some(attempt => ['reserved', 'dispatch-marked'].includes(attempt.status))) {
          throw new Error('GENERATION_IMPORT_SPLIT_NOT_ALLOWED')
        }
        const latest = repository.receipt(attempts.at(-1)!.attemptId)
        if (latest.failureCode || latest.result?.finishReason !== 'length') {
          throw new Error('GENERATION_IMPORT_SPLIT_NOT_ALLOWED')
        }
        const chain = imports.findChain(slot)
        repository.retireSplitImportBlueprintRunsWithinTransaction(
          chain.map(entry => entry.runId),
          run.runId,
          splitAt,
        )
        return { retired: true as const, splitAt }
      }).immediate()
    },
    characterProposals: characters,
    approveCharacterProposal: (request: ApproveCharacterProposalRequest) => {
      assertCurrent()
      return deps.database.transaction(() => {
        const batch = characters.read(request.proposalBatchId)
        if (batch.status === 'approved') return characters.approve(request)
        const source = batch.source
        const directoryOperation = source.kind === 'directory' ? deps.database.prepare(
          'SELECT blueprint_commit_operation_id FROM blueprint_character_sync_operations WHERE operation_id=?').pluck().get(source.operationId) : undefined
        if (source.kind === 'directory' && typeof directoryOperation !== 'string') throw new Error('CHARACTER_PROPOSAL_SOURCE_MISSING')
        const handle = source.kind === 'finalized-generation' ? proveFinalizedCharacterGeneration(deps.database, repository, deps.projectId, source.handle, source.artifact).currentHandle
          : source.kind === 'legacy-roster-generation' ? readLegacyRosterGenerationProof(deps.database, repository, deps.projectId, source).currentHandle : source.kind === 'generation' ? source.handle
          : typeof directoryOperation === 'string' ? repository.readDirectoryProgress(directoryOperation)?.sourceHandle : undefined
        return handle ? agents.withChildEffect(handle, () => characters.approve(request)) : characters.approve(request)
      }).immediate()
    },
    resolveFinalizedCharacterGroup: (request: ResolveFinalizedCharacterGroupRequest) => {
      assertCurrent()
      return characters.resolveFinalizedGroup(request)
    },
    readFinalizedCharacterContext: (draftId: number) => finalizedCharacters.readContext(draftId),
    commitFinalizedCharacterStates: (request: FinalizedCharacterGenerationCommit) => finalizedCharacters.commit(request, characters, assertSourcesCurrent),
    listPendingFinalizedCharacterStateCandidates: () => finalizedCharacters.listPendingStateCandidates(),
    readPendingFinalizedCharacterStateCandidate: (request: { draftId: number; candidateKey: string }) => finalizedCharacters.readPendingStateCandidate(request),
    decideFinalizedCharacterStateCandidate: (request: import('../../src/shared/finalized-continuity').FinalizedCharacterStateDecisionRequest) => finalizedCharacters.decideStateCandidate(request),
    listPendingFinalizedRelationCandidates: () => finalizedCharacters.listPendingRelationCandidates(),
    decideFinalizedRelationCandidate: (request: import('../../src/shared/finalized-continuity').FinalizedRelationDecisionRequest) => finalizedCharacters.decideRelationCandidate(request),
    prepareReviewRevision: (request: PrepareReviewRevisionRequest) => reviewRevisions.prepare(request),
    attachReviewKnowledge: (contextId: string, knowledgeSnapshot: GenerationKnowledgeSnapshotV2) => reviewRevisions.attachKnowledge(contextId, knowledgeSnapshot),
    preparedReviewKnowledge: (contextId: string) => reviewRevisions.preparedKnowledge(contextId),
    isReviewRevisionSaved: (handle: MainGenerationRunHandle) => reviewRevisions.isSaved(handle),
    commitReview: (request: ReviewGenerationCommitRequest) => reviewRevisions.commitReview(request, assertFinishedReviewRevisionSources),
    commitRevision: (request: RevisionGenerationCommitRequest) => reviewRevisions.commitRevision(request, assertFinishedReviewRevisionSources),
    acknowledgeReviewRevisionNoop: (handle: MainGenerationRunHandle) => reviewRevisions.acknowledgeNoop(handle, run => viewOf(run).candidates?.at(-1), assertFinishedReviewRevisionSources),
    activeRunSummaries,
    readReviewRevisionRecovery, listRecovery, findBlueprintRecovery, setRecoveryAbandoned,
    readContext, knowledgeInPrompt: readKnowledgeInPrompt, readBatch, prepareDraftContext, preparedKnowledge, draftPreparationBinding, retryDraftShortOutline,
    beginBatch: (request: BeginGenerationBatchRequest) => {
      assertGenerationBatchIntent(request)
      const { mode, range, targetUnits, ...intent } = request
      const run = begin({ ...intent, operation: 'batch-chapters', selectedDraftIds: [], selectedFinalizedDraftIds: [],
        output: 'visible-text', batchIntent: { mode, range, targetUnits } }, true)
      return readBatch(run.handle.runId)
    },
    listBatches: () => {
      assertCurrent()
      const batchRuns = runSummaries(['batch-chapters']).filter(run => run.batchRoot)
      if (!batchRuns.length) return []
      const commits = draftEffects.batchCommitsForRoots(batchRuns.map(run => run.handle.runId))
      return batchRuns.flatMap(run => {
        try { return [draftEffects.readBatchHistory(run.handle.runId, deps.projectId, commits)] }
        catch (error) {
          if (isLedgerUnreadable(error)) return []
          throw error
        }
      })
    },
    switchBatchModel: (request: { batchId: string } & GenerationBatchModelSwitch) => {
      if (!request || Object.keys(request).some(key => !['batchId', 'stage', 'modelId'].includes(key)) || !['drafting', 'finalization'].includes(request.stage)) throw new Error('GENERATION_BATCH_INTENT_INVALID')
      const batch = readBatch(request.batchId), model = deps.loadModel(request.modelId)
      if (!model || !isGenerationModel(model)) throw new Error('GENERATION_MODEL_MISSING')
      if (request.stage === 'drafting' && batch.currentChapterRun?.composed) throw new Error('GENERATION_BATCH_RECOVERY_REQUIRED')
      const { finalization } = batch.models, models = request.stage === 'drafting' && !deps.loadModel(finalization)
        ? { drafting: repository.batchModels(batch.batchId).drafting } : { ...repository.batchModels(batch.batchId), finalization }
      repository.recordBatchModels(batch.batchId, { ...models, [request.stage]: request.modelId })
    },
    confirmBatchFinalization: (request: { batchId: string; chapterNumber: number; finalizationId: string }) => {
      const batch = readBatch(request.batchId)
      if (!batch.completedChapters.some(item => item.chapterNumber === request.chapterNumber && item.finalizationId === request.finalizationId && item.postProcessComplete)) throw new Error('GENERATION_BATCH_FINALIZATION_REQUIRED')
      return batch
    },
    commitDraft: (request: GenerationDraftCommitRequest) => {
      requireRun(request.handle)
      return deps.database.transaction(() => {
        if (draftEffects.readCommit(request.handle.runId)) return draftEffects.commit(request, () => { throw new Error('GENERATION_DRAFT_REPLAY_NOT_SAVED') })
        return agents.withChildEffect(request.handle, () => draftEffects.commit(request, () => assertSourcesCurrent(request.handle)))
      }).immediate()
    },
    assertSynopsisCommit, commitPlotOutlineAuthorEdit, commitBlueprintAuthorEdit,
    recordPlotOutlineCommit: (handle: MainGenerationRunHandle) => repository.recordPlotOutlineCommitWithinTransaction(requireRun(handle).runId),
    withAgentChildEffect: <T>(handle: MainGenerationRunHandle, effect: () => T): T => { requireRun(handle); return agents.withChildEffect(handle, effect) },
    read: (handle: MainGenerationRunHandle) => viewOf(requireRun(handle)),
    listDirectoryProgress: () => {
      assertCurrent()
      const catalog = repository.listDirectoryProgress()
      return { ...catalog, progress: catalog.progress.map(progress => ({ ...progress,
        authorInputs: structuredClone(repository.get(progress.sourceHandle.runId).binding.sourceManifest.authorInputs as GenerationAuthorInput[] | undefined) })) }
    },
    recordDirectoryCommit: (handle: MainGenerationRunHandle, requestedRange: { startChapter: number; endChapter: number }, receipt: BlueprintRangeCommitReceipt) => {
      const run = requireRun(handle, true)
      if (readMainGenerationPolicy(run.binding.sourceManifest.policy).version === 's07-capacity-v2' && receipt.mode !== 'replace-range')
        throw new Error('GENERATION_DIRECTORY_RANGE_REPLACE_REQUIRED')
      const existing = repository.readDirectoryProgress(receipt.operationId)
      if (existing) {
        if (existing.payloadHash !== receipt.payloadHash || existing.sourceHandle.runId !== handle.runId || !isDeepStrictEqual(existing.requestedRange, requestedRange)) throw new Error('GENERATION_DIRECTORY_PROGRESS_CONFLICT')
        return existing
      }
      const progress = { operationId: receipt.operationId, payloadHash: receipt.payloadHash, sourceHandle: handle,
        requestedRange, committedRange: { startChapter: receipt.startChapter, endChapter: receipt.endChapter },
        remainingRange: receipt.endChapter < requestedRange.endChapter ? { startChapter: receipt.endChapter + 1, endChapter: requestedRange.endChapter } : null }
      repository.recordDirectoryProgress(progress)
      return progress
    },
    composeVisible: (handle: MainGenerationRunHandle, artifactIds: string[], expectedTextHash: string | undefined, algorithm?: VisibleCompositionAlgorithm) => {
      if (requireRun(handle).binding.sourceManifest.operation === 'agent-round') throw new Error('GENERATION_AGENT_CONTROL_IMMUTABLE')
      reviewRevisions.assertMutable(requireRun(handle).runId)
      imports.assertMutable(requireRun(handle))
      finalizations.assertMutable(requireRun(handle))
      graphs.assertMutable(requireRun(handle))
      legacyRosters.assertMutable(requireRun(handle))
      const run = requireRun(handle, true)
      if (run.status === 'cancelled') throw new Error('GENERATION_ACTION_CANCELLED')
      if (isDraftVisibleTextVersion(algorithm) && requireRun(handle).binding.sourceManifest.operation !== 'chapter-draft') throw new Error('GENERATION_COMPOSITION_ALGORITHM_INVALID')
      return repository.composeVisible(handle.runId, artifactIds, expectedTextHash, algorithm)
    },
    readVisibleComposition: (handle: MainGenerationRunHandle) => {
      const run = requireRun(handle), composition = repository.readVisibleComposition(run.runId)
      return composition ? { ...composition, authorInputs: structuredClone(run.binding.sourceManifest.authorInputs as GenerationAuthorInput[] | undefined) } : null
    },
    pause: (handle: MainGenerationRunHandle) => {
      const run = requireRun(handle, true)
      stopRootOf(run, service.pause)
      for (const entry of runIndexOf(deps.database).runsOfRoot(run.rootActionId)) {
        const leaseId = runLeases.get(entry.runId)
        if (leaseId) {
          deps.leases.close(leaseId)
          runLeases.delete(entry.runId)
        }
      }
      return viewOf(repository.get(run.runId))
    },
    cancel: (handle: MainGenerationRunHandle) => {
      const run = requireRun(handle)
      stopRootOf(run, service.cancel)
      for (const entry of runIndexOf(deps.database).runsOfRoot(run.rootActionId)) {
        const leaseId = runLeases.get(entry.runId)
        if (leaseId) {
          deps.leases.close(leaseId)
          runLeases.delete(entry.runId)
        }
      }
      return viewOf(repository.get(run.runId))
    },
    restart: (handle: MainGenerationRunHandle, selection: BeginGenerationRequest) => {
      const old = requireRun(handle)
      repository.assertBlueprintRecoveryWritable(old.runId)
      imports.assertMutable(old)
      finalizations.assertMutable(old)
      graphs.assertMutable(old)
      legacyRosters.assertMutable(old)
      if (old.binding.sourceManifest.legacyRosterContext) throw new Error('GENERATION_LEGACY_ADMISSION_REQUIRED')
      if (old.binding.sourceManifest.graphGenerationContext) throw new Error('GENERATION_GRAPH_ADMISSION_REQUIRED')
      if (selection.parentRootActionId || selection.uiActionNonce === repository.budget(old.rootActionId).root.uiActionNonce) throw new Error('GENERATION_RESTART_NEW_NONCE_REQUIRED')
      const continuation = planningContinuation(old)
      if (continuation) return deps.database.transaction(() => {
        const { uiActionNonce: _nonce, ...restartIntent } = selection
        void _nonce
        const requestHash = textHash(JSON.stringify(restartIntent))
        const existing = repository.readPlanningContinuation(old.runId)
        if (existing) {
          if (existing.requestHash !== requestHash) throw new Error('GENERATION_PLANNING_CONTINUATION_EXISTS')
          return viewOf(repository.get(existing.nextHandle.runId))
        }
        const current = planningContinuation(old)!
        if (current.state !== 'ready') throw new Error(`GENERATION_PLANNING_CONTINUATION_${current.state.toUpperCase().replaceAll('-', '_')}`)
        const scope = planningGenerationScope(selection)
        const range = scope?.kind === 'architecture' ? scope.intent.synopsisRange
          : scope?.kind === 'directory' ? { from: scope.requestedRange.startChapter, to: scope.requestedRange.endChapter } : null
        if (selection.operation !== old.binding.sourceManifest.operation || !isDeepStrictEqual(range, current.remainingRange)
          || scope?.kind === 'architecture' && scope.intent.priorSteps.length
          || selection.continueDirectoryOperationId)
          throw new Error('GENERATION_PLANNING_CONTINUATION_RANGE_CHANGED')
        const next = begin(selection)
        stopRootOf(old, service.cancel)
        repository.recordPlanningContinuation({ kind: 'planning-continuation', sourceHandle: handleOf(old), nextHandle: next.handle, requestHash })
        return next
      }).immediate()
      const next = begin(selection)
      stopRootOf(old, service.cancel)
      return next
    },
    discardCandidate: (handle: MainGenerationRunHandle, artifactId: string) => {
      const run = requireRun(handle)
      if (run.binding.sourceManifest.operation === 'agent-round') throw new Error('GENERATION_AGENT_CONTROL_IMMUTABLE')
      reviewRevisions.assertMutable(run.runId)
      imports.assertMutable(run)
      finalizations.assertMutable(run)
      graphs.assertMutable(run)
      legacyRosters.assertMutable(run)
      const artifact = viewOf(run).candidates?.find(item => item.artifactId === artifactId)
      if (!artifact || artifact.status === 'running') throw new Error('GENERATION_CANDIDATE_NOT_DISCARDABLE')
      service.discardCandidate(artifactId)
      volatileReceipts.delete(artifact.attemptId)
      observedReasoningTokens.delete(artifact.attemptId)
      return viewOf(run)
    },
    hasActiveRunForModel: (modelId: string): boolean => {
      if (closed || !deps.database.open) return false
      return repository.hasActiveRunForModel(modelId, pendingRunIds())
    },
    hasInFlightRunForModel: (modelId: string): boolean => {
      if (closed || !deps.database.open) return false
      return repository.hasInFlightRunForModel(modelId, pendingRunIds())
    },
    suspendForProjectClose: () => {
      preparations.clear()
      observedReasoningTokens.clear()
      finalizedCharacters.close()
      reviewRevisions.close()
      if (closed) return
      service.suspendForProjectClose()
      closed = true
      for (const leaseId of runLeases.values()) deps.leases.close(leaseId)
      runLeases.clear()
    },
  }
}
