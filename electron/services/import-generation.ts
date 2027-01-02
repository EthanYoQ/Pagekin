import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import type { BeginGenerationRequest } from '../../src/shared/generation-owner-contract'
import type { ImportGenerationContext, ImportGenerationSlot } from '../../src/shared/import-generation'
import type { ModelProfile } from '../../src/shared/ipc-channels'
import { isGenerationModel } from '../../src/shared/model-stage-routing'
import { sameProviderDirective } from '../../src/shared/reasoning-policy'
import {
  isGeminiThinkingLevel,
  REASONING_STAGES,
  type CreativeStrategy,
  type GenerationReasoningStage,
  type ProviderReasoningDirective,
} from '../../src/shared/reasoning-types'
import { GenerationRunRepository, type DurableGenerationRun, type GenerationBudgetReceipt } from '../repositories/generation-run-repository'
import { clickOfRootKey, runIndexOf, type GenerationClick } from '../repositories/generation-run-index'
import { ImportRunRepository } from '../repositories/import-run-repository'
import { parseImportRunChapterBatchCheckpointId, type ImportRunExecutionAuthority } from '../../src/shared/import-run'
import type { SafeGenerationModelReceipt } from './generation-source-binding'
import { REASONING_REJECTED } from './generation-run-service'
import { ModelExecutionLeaseError } from './model-execution-lease'
import { captureImportGenerationContext, importGenerationSlotKey, importSlotClick, IMPORT_STAGE_OPERATION } from './import-generation-source'
import {
  effectiveRunMaxOutputTokens,
  evaluateImportModelTransition,
  hasUnderlyingModelIdentityChanged,
  type ImportModelTransition,
} from './import-generation-model'
import { rootBudgetExhausted } from '../../src/shared/generation-contract'
import { IMPORT_CARD_RECOVERY_PURPOSE } from '../../src/services/workflows/commands/import-inference-contract'

export function importSlotNonce(slotKey: string, retryOf?: DurableGenerationRun): string {
  return `import:${slotKey}${retryOf ? `:retry:${retryOf.runId}` : ''}`
}

const IMPORT_OPERATIONS: ReadonlySet<string> = new Set(Object.values(IMPORT_STAGE_OPERATION))
const SINGLE_BATCH_STAGE: Readonly<Record<string, 'global' | 'style'>> = { 'import-global-facts': 'global', 'analyze-writing-style': 'style' }

function anotherImport(root: GenerationClick | undefined, importRunId: string): boolean {
  const stage = root && SINGLE_BATCH_STAGE[root.operation]
  return !!stage && root.uiActionNonce.startsWith('import:')
    && root.uiActionNonce.slice('import:'.length).split(':')[0] !== importGenerationSlotKey({ runId: importRunId, stage, batchId: 'done' })
}

function pushUniqueDirective(target: ProviderReasoningDirective[], directive: ProviderReasoningDirective): void {
  if (!target.some(existing => sameProviderDirective(existing, directive))) {
    target.push(directive)
  }
}

function parseJson(raw: string | null | undefined): unknown {
  if (typeof raw !== 'string') return undefined
  try { return JSON.parse(raw) } catch { return undefined }
}

const SILICONFLOW_EFFORTS: ReadonlySet<unknown> = new Set(['off', 'high', 'max'])
const DEEPSEEK_EFFORTS: ReadonlySet<unknown> = new Set(['low', 'high', 'max'])
const OPENAI_EFFORT_WIRE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every(key => allowed.includes(key))
}

const DIRECTIVE_VALIDATORS: Readonly<Record<ProviderReasoningDirective['adapter'], (record: Record<string, unknown>) => boolean>> = {
  'openai-reasoning-effort': record =>
    hasOnlyKeys(record, ['adapter', 'reasoningEffort'])
    && typeof record.reasoningEffort === 'string'
    && OPENAI_EFFORT_WIRE.test(record.reasoningEffort),
  'siliconflow-v4-thinking': record =>
    hasOnlyKeys(record, ['adapter', 'reasoningEffort'])
    && SILICONFLOW_EFFORTS.has(record.reasoningEffort),
  'gemini-thinking-budget': record =>
    hasOnlyKeys(record, ['adapter', 'thinkingBudget'])
    && isNonNegativeSafeInt(record.thinkingBudget),
  'openai-thinking-budget': record =>
    hasOnlyKeys(record, ['adapter', 'thinkingBudget'])
    && isNonNegativeSafeInt(record.thinkingBudget),
  'gemini-thinking-level': record =>
    hasOnlyKeys(record, ['adapter', 'thinkingLevel'])
    && isGeminiThinkingLevel(record.thinkingLevel),
  'deepseek-v4-thinking': record => {
    if (record.thinking === 'disabled') return hasOnlyKeys(record, ['adapter', 'thinking'])
    return record.thinking === 'enabled'
      && hasOnlyKeys(record, ['adapter', 'thinking', 'reasoningEffort'])
      && (record.reasoningEffort === undefined || DEEPSEEK_EFFORTS.has(record.reasoningEffort))
  },
}

function isDirectiveRecord(value: unknown): value is ProviderReasoningDirective {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.adapter !== 'string' || !Object.hasOwn(DIRECTIVE_VALIDATORS, record.adapter)) return false
  return DIRECTIVE_VALIDATORS[record.adapter as ProviderReasoningDirective['adapter']](record)
}

function parsePersistedReasoning(rawUsage: unknown): {
  reasoning: ProviderReasoningDirective | null
  omitted: ProviderReasoningDirective[]
  stage?: GenerationReasoningStage
  unreadable: boolean
} {
  const parsed = typeof rawUsage === 'string' ? parseJson(rawUsage) : undefined
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { reasoning: null, omitted: [], unreadable: true }
  }
  const usage = parsed as Record<string, unknown>
  let reasoning: ProviderReasoningDirective | null = null
  if (usage.reasoning !== undefined && usage.reasoning !== null) {
    if (!isDirectiveRecord(usage.reasoning)) return { reasoning: null, omitted: [], unreadable: true }
    reasoning = usage.reasoning
  }
  const omitted: ProviderReasoningDirective[] = []
  if (usage.omittedReasoning !== undefined) {
    if (!Array.isArray(usage.omittedReasoning)) return { reasoning: null, omitted: [], unreadable: true }
    for (const directive of usage.omittedReasoning) {
      if (!isDirectiveRecord(directive)) return { reasoning: null, omitted: [], unreadable: true }
      pushUniqueDirective(omitted, directive)
    }
  }
  const replayTask = usage.replayTask
  const rawStage = replayTask && typeof replayTask === 'object' && !Array.isArray(replayTask)
    ? (replayTask as Record<string, unknown>).reasoningStage
    : undefined
  const stage = typeof rawStage === 'string' && REASONING_STAGES.includes(rawStage as GenerationReasoningStage)
    ? rawStage as GenerationReasoningStage
    : undefined
  return { reasoning, omitted, stage, unreadable: false }
}

export class ImportGeneration {
  private readonly runExecutionEpochs = new Map<string, number>()

  constructor(
    private readonly db: Database.Database,
    private readonly runs: GenerationRunRepository,
    private readonly projectId: string,
    private readonly sourcesCurrent: (run: DurableGenerationRun) => boolean = () => true,
    private readonly modelRemoved: (run: DurableGenerationRun) => boolean = () => false,
    private readonly loadModel?: (id: string) => ModelProfile | null,
    private readonly currentProjectEpoch?: string,
    private readonly rejectedDirectivesForModel?: (model: ModelProfile) => readonly ProviderReasoningDirective[],
  ) {}
  recordRunExecutionEpoch(runId: string, epoch: number): void {
    if (!this.runExecutionEpochs.has(runId)) this.runExecutionEpochs.set(runId, epoch)
  }
  recordOmittedReasoningByInvocation(runId: string, invocationNonce: string, directives: readonly ProviderReasoningDirective[]): void {
    if (directives.length === 0 || !this.db.open) return
    const attemptId = this.db.prepare('SELECT attempt_id FROM generation_attempts WHERE run_id=? AND invocation_nonce=?')
      .pluck().get(runId, invocationNonce) as string | undefined
    if (attemptId) this.recordOmittedReasoning(attemptId, directives)
  }
  recordOmittedReasoning(attemptId: string, directives: readonly ProviderReasoningDirective[]): void {
    if (directives.length === 0 || !this.db.open) return
    const parsed = parseJson(this.db.prepare('SELECT usage_receipt_json FROM generation_attempts WHERE attempt_id=?').pluck().get(attemptId) as string | undefined)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const usage = parsed as Record<string, unknown>
    if (usage.omittedReasoning !== undefined && !Array.isArray(usage.omittedReasoning)) return
    const existing = Array.isArray(usage.omittedReasoning) ? usage.omittedReasoning.filter(isDirectiveRecord) : []
    if (Array.isArray(usage.omittedReasoning) && existing.length !== usage.omittedReasoning.length) return
    const merged: ProviderReasoningDirective[] = [...existing]
    for (const directive of directives) pushUniqueDirective(merged, directive)
    if (Array.isArray(usage.omittedReasoning) && merged.length === existing.length) return
    this.db.prepare('UPDATE generation_attempts SET usage_receipt_json=? WHERE attempt_id=?')
      .run(JSON.stringify({ ...usage, omittedReasoning: merged }), attemptId)
  }
  defaultReasoningStage(run: DurableGenerationRun): GenerationReasoningStage {
    const slot = this.context(run).slot
    return slot.stage === 'blueprints' ? 'extraction' : slot.stage === 'style' ? 'review' : 'planning'
  }
  private isNewExecution(run: DurableGenerationRun, execution: ImportRunExecutionAuthority): boolean {
    if (this.currentProjectEpoch !== undefined && run.binding.epoch !== this.currentProjectEpoch) return true
    const recorded = this.runExecutionEpochs.get(run.runId)
    return recorded !== undefined && execution.epoch > recorded
  }
  private creativeStrategy(): CreativeStrategy | undefined {
    return this.db.prepare("SELECT creative_strategy FROM project_core WHERE id='main'").pluck().get() as CreativeStrategy | undefined
  }
  private readRunAttemptReasoning(attemptIds: readonly string[], budget: GenerationBudgetReceipt) {
    let latest: { reasoning: ProviderReasoningDirective | null; reasoningStage?: GenerationReasoningStage; reasoningTokens: number | null } | null = null
    const executedDirectives: ProviderReasoningDirective[] = []
    let observedNullReasoning = false
    let maxReasoningTokens: number | null = null
    const rejectedDirectives: ProviderReasoningDirective[] = []
    let observedRejected = false
    let observedRejectedStage: GenerationReasoningStage | undefined
    let unreadable = false
    let corruptDirective = false
    for (let index = attemptIds.length - 1; index >= 0; index -= 1) {
      const attemptId = attemptIds[index]!
      let receipt
      try { receipt = this.runs.receipt(attemptId, budget) } catch { unreadable = true; continue }
      const rawUsage = this.db.prepare('SELECT usage_receipt_json FROM generation_attempts WHERE attempt_id=?').pluck().get(attemptId)
      const persisted = parsePersistedReasoning(rawUsage)
      if (persisted.unreadable) {
        unreadable = true
        corruptDirective = true
        continue
      }
      for (const directive of persisted.omitted) pushUniqueDirective(rejectedDirectives, directive)
      const parsedReasoning = persisted.reasoning
      const parsedStage = persisted.stage
      if (receipt.failureCode === REASONING_REJECTED) {
        observedRejected = true
        observedRejectedStage ??= parsedStage
        if (parsedReasoning) pushUniqueDirective(rejectedDirectives, parsedReasoning)
        continue
      }
      if (receipt.attempt.supersededByCompatibilityRetry || receipt.attempt.status === 'cancelled-before-dispatch') {
        continue
      }
      const reasoningTokens = typeof receipt.result?.usage?.reasoningTokens === 'number' ? receipt.result.usage.reasoningTokens : null
      if (reasoningTokens !== null) {
        maxReasoningTokens = maxReasoningTokens === null ? reasoningTokens : Math.max(maxReasoningTokens, reasoningTokens)
      }
      if (parsedReasoning) pushUniqueDirective(executedDirectives, parsedReasoning)
      else observedNullReasoning = true
      if (latest === null) {
        latest = { reasoning: parsedReasoning, reasoningStage: parsedStage, reasoningTokens }
      }
    }
    return {
      latest,
      executedDirectives,
      observedNullReasoning,
      maxReasoningTokens,
      rejectedDirectives,
      observedRejected,
      observedRejectedStage,
      unreadable,
      corruptDirective,
    }
  }
  private reasoningEvidenceFor(run: DurableGenerationRun) {
    const slot = this.context(run).slot
    const defaultStage = this.defaultReasoningStage(run)
    const targetReceipt = run.binding.sourceManifest.modelReceipt as SafeGenerationModelReceipt | undefined
    const sameRootAndUnderlyingModel = (prior: DurableGenerationRun): boolean => {
      if (prior.rootActionId !== run.rootActionId) return false
      const priorReceipt = prior.binding.sourceManifest.modelReceipt as SafeGenerationModelReceipt | undefined
      return Boolean(targetReceipt && priorReceipt && !hasUnderlyingModelIdentityChanged(priorReceipt, targetReceipt))
    }
    const budget = this.runs.budget(run.rootActionId)
    const attemptIdsByRun = new Map<string, string[]>()
    for (const row of this.db.prepare('SELECT run_id, attempt_id FROM generation_attempts WHERE root_action_id=? ORDER BY rowid')
      .all(run.rootActionId) as { run_id: string; attempt_id: string }[]) {
      const list = attemptIdsByRun.get(row.run_id)
      if (list) list.push(row.attempt_id)
      else attemptIdsByRun.set(row.run_id, [row.attempt_id])
    }
    const rejectedDirectives: ProviderReasoningDirective[] = []
    const mergeRejected = (directives: readonly ProviderReasoningDirective[]) => {
      for (const directive of directives) pushUniqueDirective(rejectedDirectives, directive)
    }
    const executedReasoningBaselines: (ProviderReasoningDirective | null)[] = []
    let observedNullReasoning = false
    const mergeExecuted = (directives: readonly ProviderReasoningDirective[], hadNull: boolean) => {
      for (const directive of directives) {
        if (!executedReasoningBaselines.some(existing => existing !== null && sameProviderDirective(existing, directive))) {
          executedReasoningBaselines.push(directive)
        }
      }
      if (hadNull && !observedNullReasoning) {
        observedNullReasoning = true
        executedReasoningBaselines.push(null)
      }
    }
    const direct = this.readRunAttemptReasoning(attemptIdsByRun.get(run.runId) ?? [], budget)
    let unreadable = direct.unreadable
    let corruptDirective = direct.corruptDirective
    mergeRejected(direct.rejectedDirectives)
    mergeExecuted(direct.executedDirectives, direct.observedNullReasoning)
    let maxReasoningTokens = direct.maxReasoningTokens
    let highestEffectiveMaxOutput = effectiveRunMaxOutputTokens(run)
    let active = direct.latest, stageFallback: typeof active = null
    let observedRejected = direct.observedRejected, rejectedStage = direct.observedRejectedStage
    const slotKey = importGenerationSlotKey(slot)
    const rootRunIds = this.db.prepare('SELECT run_id FROM generation_runs WHERE root_action_id=? ORDER BY rowid')
      .pluck().all(run.rootActionId) as string[]
    for (let index = rootRunIds.length - 1; index >= 0; index -= 1) {
      const priorId = rootRunIds[index]!
      if (priorId === run.runId) continue
      const prior = this.runs.get(priorId)
      if (!sameRootAndUnderlyingModel(prior)) continue
      const priorMaxOutput = effectiveRunMaxOutputTokens(prior)
      if (priorMaxOutput !== undefined) {
        highestEffectiveMaxOutput = highestEffectiveMaxOutput === undefined
          ? priorMaxOutput
          : Math.max(highestEffectiveMaxOutput, priorMaxOutput)
      }
      const priorAttemptIds = attemptIdsByRun.get(priorId)
      if (!priorAttemptIds?.length) continue
      const found = this.readRunAttemptReasoning(priorAttemptIds, budget)
      if (found.unreadable) unreadable = true
      if (found.corruptDirective) corruptDirective = true
      mergeRejected(found.rejectedDirectives)
      const sameSlot = prior.binding.sourceManifest.importSlotKey === slotKey
      const sameStage = sameSlot || (
        IMPORT_OPERATIONS.has(String(prior.binding.sourceManifest.operation))
        && Boolean(prior.binding.sourceManifest.importSlot)
        && typeof prior.binding.sourceManifest.importSlotKey === 'string'
        && (() => {
          const priorSlot = this.context(prior).slot
          return priorSlot.runId === slot.runId && priorSlot.stage === slot.stage
        })()
      )
      if (!sameStage) continue
      if (found.observedRejected) {
        observedRejected = true
        rejectedStage ??= found.observedRejectedStage
      }
      mergeExecuted(found.executedDirectives, found.observedNullReasoning)
      if (found.maxReasoningTokens !== null) {
        maxReasoningTokens = maxReasoningTokens === null ? found.maxReasoningTokens : Math.max(maxReasoningTokens, found.maxReasoningTokens)
      }
      if (active || !found.latest) continue
      if (sameSlot) active = found.latest
      else if (!stageFallback) stageFallback = found.latest
    }
    const resolved = active ?? stageFallback
    if (resolved) {
      return {
        previousReasoning: resolved.reasoning,
        previousReasoningTokens: maxReasoningTokens ?? resolved.reasoningTokens,
        previousReasoningObserved: true,
        executedReasoningBaselines,
        highestEffectiveMaxOutput,
        rejectedDirectives,
        reasoningStage: resolved.reasoningStage ?? defaultStage,
        unreadable,
        corruptDirective,
      }
    }
    return {
      previousReasoning: null,
      previousReasoningTokens: null,
      previousReasoningObserved: observedRejected,
      executedReasoningBaselines,
      highestEffectiveMaxOutput,
      rejectedDirectives,
      reasoningStage: rejectedStage ?? defaultStage,
      unreadable,
      corruptDirective,
    }
  }
  modelTransition(
    run: DurableGenerationRun,
    candidateModelId: string | undefined,
    allowModelSwitch: boolean,
  ): ImportModelTransition {
    if (!this.loadModel) {
      return this.modelRemoved(run) ? { kind: 'previous-model-removed' } : { kind: 'unchanged' }
    }
    const evidence = this.reasoningEvidenceFor(run)
    if (evidence.corruptDirective) {
      throw new Error('GENERATION_LEDGER_UNREADABLE')
    }
    const rejectedReasoningDirectives = [...evidence.rejectedDirectives]
    if (this.rejectedDirectivesForModel) {
      const previousModelId = (run.binding.sourceManifest.modelReceipt as { modelId?: string } | undefined)?.modelId
      const normalizedCandidateId = allowModelSwitch ? candidateModelId?.trim() || undefined : undefined
      const modelIds = [previousModelId, normalizedCandidateId !== previousModelId ? normalizedCandidateId : undefined]
      for (const modelId of modelIds) {
        const targetModel = modelId ? this.loadModel(modelId) : null
        if (!targetModel) continue
        if (modelId === normalizedCandidateId && (targetModel.id !== modelId || !isGenerationModel(targetModel))) continue
        for (const directive of this.rejectedDirectivesForModel(targetModel)) {
          pushUniqueDirective(rejectedReasoningDirectives, directive)
        }
      }
    }
    const transition = evaluateImportModelTransition({
      previousRun: run,
      candidateModelId,
      allowModelSwitch,
      loadModel: this.loadModel,
      previousReasoning: evidence.previousReasoning,
      previousReasoningTokens: evidence.previousReasoningTokens,
      previousReasoningObserved: evidence.previousReasoningObserved,
      executedReasoningBaselines: evidence.executedReasoningBaselines,
      highestEffectiveMaxOutput: evidence.highestEffectiveMaxOutput,
      rejectedReasoningDirectives,
      reasoningStage: evidence.reasoningStage,
      creativeStrategy: this.creativeStrategy(),
    })
    if (evidence.unreadable && (
      transition.kind === 'capacity-upgraded'
      || transition.kind === 'switched-model'
      || transition.kind === 'switched-same-underlying-model'
    )) {
      throw new Error('GENERATION_LEDGER_UNREADABLE')
    }
    return transition
  }
  findChain(slot: ImportGenerationSlot): DurableGenerationRun[] {
    const key = importGenerationSlotKey(slot)
    if (this.runs.sealedClaims((click, root) => click.projectId === this.projectId && IMPORT_OPERATIONS.has(click.operation)
      && click.uiActionNonce.startsWith('import:') && !anotherImport(root, slot.runId))) throw new Error('GENERATION_LEDGER_UNREADABLE')
    const { hits, unidentified } = runIndexOf(this.db).lookup(click => click.projectId === this.projectId && importSlotClick(slot)(click))
    if (unidentified.some(entry => !this.notThisImport(entry.runId, slot.runId)
      && this.runs.get(entry.runId).binding.sourceManifest?.importSlotKey === key)) throw new Error('GENERATION_IMPORT_SLOT_AMBIGUOUS')
    const chain: DurableGenerationRun[] = []
    let previous: DurableGenerationRun | undefined
    for (const entry of hits) {
      const run = this.runs.get(entry.runId)
      if (previous && entry.click!.uiActionNonce !== importSlotNonce(key, previous)) throw new Error('GENERATION_IMPORT_SLOT_AMBIGUOUS')
      chain.push(run)
      previous = run
    }
    return chain
  }
  find(slot: ImportGenerationSlot): DurableGenerationRun | undefined {
    return this.findChain(slot).at(-1)
  }
  splitRetired(run: DurableGenerationRun): boolean {
    return this.runs.importRetirementReason(run.runId) === 'blueprint-batch-split'
  }
  private notThisImport(runId: string, importRunId: string): boolean {
    const root = clickOfRootKey(this.db.prepare('SELECT g.idempotency_key FROM generation_runs r JOIN generation_roots g ON g.root_action_id=r.root_action_id WHERE r.run_id=?').pluck().get(runId))
    return root !== undefined && (!root.uiActionNonce.startsWith('import:') || anotherImport(root, importRunId))
  }
  private rootCanDispatch(rootActionId: string): boolean {
    const budget = this.runs.budget(rootActionId)
    return ['active', 'paused'].includes(budget.root.status) && !budget.blockedCode
      && !rootBudgetExhausted(budget.policy, budget.attempts, budget.activeElapsedMs)
      && budget.attempts.every(attempt => this.readable(attempt.attemptId, budget))
  }
  private readable(attemptId: string, budget: GenerationBudgetReceipt): boolean {
    try { this.runs.receipt(attemptId, budget) } catch { return false }
    const rawUsage = this.db.prepare('SELECT usage_receipt_json FROM generation_attempts WHERE attempt_id=?').pluck().get(attemptId)
    return !parsePersistedReasoning(rawUsage).unreadable
  }
  private attemptIds(run: DurableGenerationRun): string[] {
    return this.db.prepare('SELECT attempt_id FROM generation_attempts WHERE run_id=? ORDER BY rowid').pluck().all(run.runId) as string[]
  }
  rejected(run: DurableGenerationRun): boolean {
    const budget = this.runs.budget(run.rootActionId)
    const attemptIds = this.attemptIds(run)
    const outputs = attemptIds.map((attemptId, index): 'usable' | 'blank' | 'rejected' | 'skipped' => {
      let receipt
      try { receipt = this.runs.receipt(attemptId, budget) } catch { return 'rejected' }
      if (receipt.attempt.supersededByCompatibilityRetry) return 'skipped'
      if (index === attemptIds.length - 1 && receipt.result?.finishReason !== 'stop' && this.purpose(attemptId) === IMPORT_CARD_RECOVERY_PURPOSE) return 'skipped'
      const artifact = receipt.artifact
      if (receipt.result?.finishReason !== 'stop') return 'rejected'
      if (!artifact?.text.trim()) return 'blank'
      return this.db.prepare("SELECT 1 FROM generation_artifacts WHERE artifact_id=? AND status<>'discarded'").pluck().get(artifact.artifactId) === 1 ? 'usable' : 'rejected'
    })
    return outputs.includes('rejected') || outputs.includes('blank') && !outputs.includes('usable')
  }
  private purpose(attemptId: string): unknown {
    return this.db.prepare("SELECT json_extract(usage_receipt_json,'$.purpose') FROM generation_attempts WHERE attempt_id=?").pluck().get(attemptId)
  }
  hasAttempts(run: DurableGenerationRun): boolean {
    return this.runs.attemptCount(run.runId) > 0
  }
  pendingBlueprintLengthRecovery(run: DurableGenerationRun, preferredModelId?: string): boolean {
    if (this.runs.importRetired(run.runId)) return false
    const slot = this.context(run).slot
    if (slot.stage !== 'blueprints') return false
    const parsed = parseImportRunChapterBatchCheckpointId(slot.batchId)
    if (!parsed || parsed.contentFingerprintPrefixes.length === 0) return false
    const singleChapter = parsed.contentFingerprintPrefixes.length === 1
    if (singleChapter && this.runs.importBlueprintRetryMode(run.runId) === 'compact-single') return false
    if (ImportRunRepository.getEffectReceipt(slot.runId, slot.stage, slot.batchId)) return false
    if (!this.rootCanDispatch(run.rootActionId)) return false
    const budget = this.runs.budget(run.rootActionId)
    if (budget.attempts.some(attempt => ['reserved', 'dispatch-marked'].includes(attempt.status))) return false
    if (!this.sourcesCurrent(run) || this.modelRemoved(run)) return false
    const transition = this.modelTransition(run, preferredModelId, true)
    if (transition.kind !== 'unchanged' && transition.kind !== 'switched-same-underlying-model') return false
    const activeAttempts = this.attemptIds(run).flatMap(attemptId => {
      try {
        const receipt = this.runs.receipt(attemptId, budget)
        return receipt.attempt.supersededByCompatibilityRetry ? [] : [{ attemptId, receipt }]
      } catch {
        return []
      }
    })
    if (activeAttempts.length === 0) return false
    const latest = activeAttempts.at(-1)!
    if (latest.receipt.failureCode || latest.receipt.result?.finishReason !== 'length') return false
    if (singleChapter) {
      if (activeAttempts.length === 1) return true
      return activeAttempts.length === 2 && String(this.purpose(latest.attemptId) ?? '').endsWith(':structured-syntax-repair')
    }
    return true
  }
  retryable(run: DurableGenerationRun, preferredModelId?: string): boolean {
    if (this.splitRetired(run)) return false
    if (this.runs.importRetired(run.runId)) return true
    const slot = this.context(run).slot
    if (ImportRunRepository.getEffectReceipt(slot.runId, slot.stage, slot.batchId)) return false
    const budget = this.runs.budget(run.rootActionId)
    if (budget.attempts.some(attempt => ['reserved', 'dispatch-marked'].includes(attempt.status))) return false
    if (this.rejected(run)) return true
    if (!this.sourcesCurrent(run)) return true
    if (this.hasAttempts(run)) return budget.root.status === 'cancelled'
    if (!this.rootCanDispatch(run.rootActionId)) return true
    return this.modelTransition(run, preferredModelId, true).kind !== 'unchanged'
  }
  abandonIfUnableToRequest(run: DurableGenerationRun): void {
    if (this.rootCanDispatch(run.rootActionId) && !this.modelRemoved(run)) return
    const artifactIds = this.db.prepare("SELECT artifact_id FROM generation_artifacts WHERE run_id=? AND status<>'discarded'").pluck().all(run.runId) as string[]
    for (const artifactId of artifactIds) this.runs.discardCandidate(artifactId)
  }
  context(run: DurableGenerationRun): ImportGenerationContext {
    const context = run.binding.sourceManifest.importContext as ImportGenerationContext | undefined
    if (!context || importGenerationSlotKey(context.slot) !== run.binding.sourceManifest.importSlotKey) throw new Error('GENERATION_IMPORT_CONTEXT_REQUIRED')
    const cloned = structuredClone(context)
    const modelReceipt = run.binding.sourceManifest.modelReceipt as SafeGenerationModelReceipt | undefined
    const contextWindowTokens = modelReceipt?.capabilityEvidence?.contextWindowTokens
    if (typeof contextWindowTokens === 'number' && Number.isFinite(contextWindowTokens) && contextWindowTokens > 0) {
      cloned.modelContextWindowTokens = contextWindowTokens
    }
    return cloned
  }
  assertMutable(run: DurableGenerationRun): void {
    if (!run.binding.sourceManifest.importSlot) return
    const slot = this.context(run).slot
    if (ImportRunRepository.getEffectReceipt(slot.runId, slot.stage, slot.batchId)) throw new Error('GENERATION_IMPORT_EFFECT_SEALED')
    if (this.find(slot)?.runId !== run.runId || this.runs.importRetired(run.runId)) throw new Error('GENERATION_IMPORT_EFFECT_STALE')
  }
  private assertSlotRunning(slot: ImportGenerationSlot): void {
    const state = this.db.prepare('SELECT stage,status,cancel_requested FROM import_runs WHERE id=?').get(slot.runId) as { stage: string; status: string; cancel_requested: number } | undefined
    if (!state || state.stage !== slot.stage || state.status !== 'running') throw new Error('GENERATION_IMPORT_EXECUTION_STALE')
    if (state.cancel_requested) throw new Error('GENERATION_ACTION_CANCELLED')
  }
  assertExecution(run: DurableGenerationRun, execution?: ImportRunExecutionAuthority): void {
    const slot = this.context(run).slot
    if (!execution) throw new Error('GENERATION_IMPORT_EXECUTION_REQUIRED')
    ImportRunRepository.assertExecutionAuthority(slot.runId, execution)
    this.assertSlotRunning(slot)
  }
  admit(selection: BeginGenerationRequest): { existing?: DurableGenerationRun; retryOf?: DurableGenerationRun; parentRootActionId?: string; modelId?: string; chapterCount?: number; resetCompactSingle?: boolean } | undefined {
    const slot = selection.importSlot
    if (!slot) {
      if (selection.importExecution || selection.importBlueprintRetryMode !== undefined || ['import-global-facts', 'import-blueprints'].includes(selection.operation)) throw new Error('GENERATION_IMPORT_SLOT_REQUIRED')
      return undefined
    }
    const existing = this.find(slot)
    const operation = IMPORT_STAGE_OPERATION[slot.stage]
    const promptKeys = slot.stage === 'global' ? ['infer_novel_config_with_vectors', 'infer_novel_config'] : slot.stage === 'style' ? ['analyze_writing_style'] : ['infer_single_chapter_blueprint']
    if (selection.operation !== operation || !selection.importExecution || selection.batchId || selection.batchIntent
      || selection.continueDirectoryOperationId
      || !isDeepStrictEqual(selection.promptKeys, promptKeys) || !isDeepStrictEqual(selection.skillStages, slot.stage === 'style' ? [] : ['planning'])
      || selection.output !== (slot.stage === 'style' ? 'visible-text' : 'structured-data')) throw new Error('GENERATION_IMPORT_STAGE_INVALID')
    if (selection.importBlueprintRetryMode !== undefined) {
      const parsed = slot.stage === 'blueprints' ? parseImportRunChapterBatchCheckpointId(slot.batchId) : null
      if (selection.importBlueprintRetryMode !== 'compact-single' || !parsed || parsed.contentFingerprintPrefixes.length !== 1 || !existing) {
        throw new Error('GENERATION_IMPORT_STAGE_INVALID')
      }
    }
    ImportRunRepository.assertExecutionAuthority(slot.runId, selection.importExecution)
    const modelOf = (run: DurableGenerationRun) => (run.binding.sourceManifest.modelReceipt as { modelId: string }).modelId
    if (existing) {
      if (this.splitRetired(existing)) throw new Error('GENERATION_IMPORT_SLOT_SPLIT')
      if (!this.retryable(existing, selection.modelId)) {
        if (selection.modelId !== modelOf(existing)) throw new Error('GENERATION_IMPORT_MODEL_CHANGED')
        return { existing }
      }
    }
    this.assertSlotRunning(slot)
    const { totalChapters } = captureImportGenerationContext(this.db, slot)
    const key = importGenerationSlotKey(slot)
    const records = this.runs.recognizedRuns(click => click.projectId === this.projectId && IMPORT_OPERATIONS.has(click.operation) && click.uiActionNonce.startsWith('import:'),
      binding => binding.projectId === this.projectId && IMPORT_OPERATIONS.has(String(binding.sourceManifest?.operation)),
      entry => { if (entry.sealed || this.notThisImport(entry.runId, slot.runId)) return []; throw new Error('GENERATION_LEDGER_UNREADABLE') })
      .filter(run => (run.binding.sourceManifest?.importSlot as { runId?: unknown } | undefined)?.runId === slot.runId)
    for (const run of records) {
      const prior = this.context(run).slot
      if (importGenerationSlotKey(prior) === key || this.runs.importRetired(run.runId)) continue
      const receipt = ImportRunRepository.getEffectReceipt(prior.runId, prior.stage, prior.batchId)
      if (receipt?.state !== 'committed') throw new Error('GENERATION_IMPORT_PREVIOUS_EFFECT_REQUIRED')
    }
    const latest = records.at(-1)
    const latestSplitRetired = latest !== undefined && this.splitRetired(latest)
    const lineage = latest && (!this.runs.importRetired(latest.runId) || latestSplitRetired) ? latest : undefined
    const rootRecords = lineage ? records.filter(run => run.rootActionId === lineage.rootActionId) : []
    const splitLineage = lineage !== undefined
      && rootRecords.some(run => this.splitRetired(run))
      && !rootRecords.some(run => {
        const prior = this.context(run).slot
        return prior.stage === 'blueprints'
          && !this.runs.importRetired(run.runId)
          && ImportRunRepository.getEffectReceipt(prior.runId, prior.stage, prior.batchId)?.state === 'committed'
      })
    if (selection.parentRootActionId && selection.parentRootActionId !== lineage?.rootActionId) throw new Error('GENERATION_IMPORT_ROOT_CHANGED')
    const allowModelSwitch = latest !== undefined && (
      this.isNewExecution(latest, selection.importExecution)
      || existing !== undefined
    )
    const latestTransition = latest ? this.modelTransition(latest, selection.modelId, allowModelSwitch) : { kind: 'unchanged' as const }
    if (latestTransition.kind === 'identity-changed-disallowed') {
      throw new Error('GENERATION_IMPORT_MODEL_CHANGED')
    }
    const existingTransition = existing
      ? (existing.runId === latest?.runId ? latestTransition : this.modelTransition(existing, selection.modelId, true))
      : { kind: 'unchanged' as const }
    const unlockedByModelOrCapacity = latestTransition.kind === 'switched-model' || latestTransition.kind === 'capacity-upgraded'
    const unlockedModelId = latestTransition.kind === 'switched-model'
      ? latestTransition.nextModelId
      : latestTransition.kind === 'capacity-upgraded'
        ? latestTransition.modelId
        : undefined
    const resetsCompact = (transition: ImportModelTransition) =>
      transition.kind === 'switched-model'
      || transition.kind === 'capacity-upgraded'
    const resetCompactSingle = resetsCompact(existingTransition) || resetsCompact(latestTransition)
    const retainedModelId = latestTransition.kind === 'switched-same-underlying-model'
      ? latestTransition.nextModelId
      : latest && modelOf(latest)
    const assertReplacementGenerationModel = () => {
      if (!this.loadModel) return
      if (typeof selection.modelId !== 'string' || !selection.modelId.trim()) {
        throw new ModelExecutionLeaseError('MODEL_NOT_FOUND')
      }
      const candidate = this.loadModel(selection.modelId)
      if (!candidate) {
        throw new ModelExecutionLeaseError('MODEL_NOT_FOUND')
      }
      if (candidate.id !== selection.modelId || !isGenerationModel(candidate)) {
        throw new Error('GENERATION_MODEL_MISSING')
      }
    }
    const assertReadableAndUnblocked = (rootActionId: string) => {
      const budget = this.runs.budget(rootActionId)
      if (!budget.attempts.every(attempt => this.readable(attempt.attemptId, budget))) {
        throw new Error('GENERATION_LEDGER_UNREADABLE')
      }
      if (budget.blockedCode && budget.blockedCode !== 'ROOT_BUDGET_EXHAUSTED') {
        throw new Error(budget.blockedCode)
      }
      return budget
    }
    if (splitLineage && lineage) {
      const budget = assertReadableAndUnblocked(lineage.rootActionId)
      if (unlockedByModelOrCapacity) {
        return { retryOf: existing, modelId: unlockedModelId, chapterCount: totalChapters, resetCompactSingle: true }
      }
      if (!['active', 'paused'].includes(budget.root.status) || budget.blockedCode
        || rootBudgetExhausted(budget.policy, budget.attempts, budget.activeElapsedMs)) {
        throw new Error(budget.blockedCode ?? 'ROOT_BUDGET_EXHAUSTED')
      }
      if (latestTransition.kind === 'previous-model-removed') {
        assertReplacementGenerationModel()
        return { retryOf: existing, chapterCount: totalChapters, ...(resetCompactSingle ? { resetCompactSingle: true } : {}) }
      }
      return {
        retryOf: existing,
        parentRootActionId: selection.parentRootActionId ?? lineage.rootActionId,
        modelId: retainedModelId,
        ...(resetCompactSingle ? { resetCompactSingle: true } : {}),
      }
    }
    if (unlockedByModelOrCapacity) {
      const rootToCheck = lineage ?? latest
      if (rootToCheck) assertReadableAndUnblocked(rootToCheck.rootActionId)
      return { retryOf: existing, modelId: unlockedModelId, chapterCount: totalChapters, resetCompactSingle: true }
    }
    if (latestTransition.kind === 'previous-model-removed') {
      assertReplacementGenerationModel()
      return { retryOf: existing, chapterCount: totalChapters, ...(resetCompactSingle ? { resetCompactSingle: true } : {}) }
    }
    const parentRootActionId = selection.parentRootActionId
      ?? (lineage && this.rootCanDispatch(lineage.rootActionId) ? lineage.rootActionId : undefined)
    return {
      retryOf: existing,
      parentRootActionId,
      modelId: retainedModelId,
      chapterCount: parentRootActionId ? undefined : totalChapters,
      ...(resetCompactSingle ? { resetCompactSingle: true } : {}),
    }
  }
}
