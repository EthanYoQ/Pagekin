import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import type { BeginGenerationRequest } from '../../src/shared/generation-owner-contract'
import type { ImportGenerationContext, ImportGenerationSlot } from '../../src/shared/import-generation'
import type { ModelProfile } from '../../src/shared/ipc-channels'
import { isGenerationModel } from '../../src/shared/model-stage-routing'
import { sameProviderDirective } from '../../src/shared/reasoning-policy'
import { REASONING_STAGES, type CreativeStrategy, type GenerationReasoningStage, type ProviderReasoningDirective } from '../../src/shared/reasoning-types'
import { GenerationRunRepository, type DurableGenerationRun, type GenerationBudgetReceipt } from '../repositories/generation-run-repository'
import { clickOfRootKey, runIndexOf, type GenerationClick } from '../repositories/generation-run-index'
import { ImportRunRepository } from '../repositories/import-run-repository'
import { parseImportRunChapterBatchCheckpointId, type ImportRunExecutionAuthority } from '../../src/shared/import-run'
import { recordedModelName, type SafeGenerationModelReceipt } from './generation-source-binding'
import { REASONING_REJECTED } from './generation-run-service'
import { captureImportGenerationContext, importGenerationSlotKey, importSlotClick, IMPORT_STAGE_OPERATION } from './import-generation-source'
import { evaluateImportModelTransition, hasUnderlyingModelIdentityChanged, type ImportModelTransition } from './import-generation-model'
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

function omittedReasoningKey(rootActionId: string, receipt: SafeGenerationModelReceipt): string {
  return JSON.stringify([rootActionId, receipt.modelId, receipt.provider, receipt.protocol, receipt.endpointFingerprint, recordedModelName(receipt.modelName)])
}

export class ImportGeneration {
  private readonly runExecutionEpochs = new Map<string, number>()
  private readonly omittedReasoningByRoot = new Map<string, ProviderReasoningDirective[]>()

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
  recordOmittedReasoning(rootActionId: string, receipt: SafeGenerationModelReceipt, directive: ProviderReasoningDirective): void {
    const key = omittedReasoningKey(rootActionId, receipt)
    const list = this.omittedReasoningByRoot.get(key) ?? []
    pushUniqueDirective(list, directive)
    this.omittedReasoningByRoot.set(key, list)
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
  private readRunAttemptReasoning(run: DurableGenerationRun): {
    latest: {
      reasoning: ProviderReasoningDirective | null
      reasoningStage?: GenerationReasoningStage
      reasoningTokens: number | null
    } | null
    rejectedDirectives: ProviderReasoningDirective[]
  } {
    const budget = this.runs.budget(run.rootActionId)
    const attemptIds = this.attemptIds(run)
    let latest: {
      reasoning: ProviderReasoningDirective | null
      reasoningStage?: GenerationReasoningStage
      reasoningTokens: number | null
    } | null = null
    const rejectedDirectives: ProviderReasoningDirective[] = []
    for (let index = attemptIds.length - 1; index >= 0; index -= 1) {
      const attemptId = attemptIds[index]!
      let receipt
      try {
        receipt = this.runs.receipt(attemptId, budget)
      } catch {
        continue
      }
      const row = this.db.prepare(
        "SELECT json_extract(usage_receipt_json,'$.reasoning') AS reasoning, json_extract(usage_receipt_json,'$.replayTask.reasoningStage') AS stage FROM generation_attempts WHERE attempt_id=?",
      ).get(attemptId) as { reasoning: string | null; stage: string | null } | undefined
      let parsedReasoning: ProviderReasoningDirective | null = null
      if (typeof row?.reasoning === 'string') {
        try {
          parsedReasoning = JSON.parse(row.reasoning) as ProviderReasoningDirective
        } catch {
          parsedReasoning = null
        }
      }
      if ((receipt.attempt.supersededByCompatibilityRetry || receipt.failureCode === REASONING_REJECTED) && parsedReasoning) {
        pushUniqueDirective(rejectedDirectives, parsedReasoning)
      }
      if (receipt.attempt.supersededByCompatibilityRetry || latest !== null) continue
      const parsedStage = row?.stage && REASONING_STAGES.includes(row.stage as GenerationReasoningStage)
        ? row.stage as GenerationReasoningStage
        : undefined
      const reasoningTokens = typeof receipt.result?.usage?.reasoningTokens === 'number'
        ? receipt.result.usage.reasoningTokens
        : null
      latest = { reasoning: parsedReasoning, reasoningStage: parsedStage, reasoningTokens }
    }
    return { latest, rejectedDirectives }
  }
  private reasoningEvidenceFor(run: DurableGenerationRun): {
    previousReasoning: ProviderReasoningDirective | null
    previousReasoningTokens: number | null
    previousReasoningObserved: boolean
    rejectedDirectives: ProviderReasoningDirective[]
    reasoningStage: GenerationReasoningStage
  } {
    const slot = this.context(run).slot
    const defaultStage = this.defaultReasoningStage(run)
    const targetReceipt = run.binding.sourceManifest.modelReceipt as SafeGenerationModelReceipt | undefined
    const sameRootAndUnderlyingModel = (prior: DurableGenerationRun): boolean => {
      if (prior.rootActionId !== run.rootActionId) return false
      const priorReceipt = prior.binding.sourceManifest.modelReceipt as SafeGenerationModelReceipt | undefined
      return Boolean(
        targetReceipt
        && priorReceipt
        && priorReceipt.modelId === targetReceipt.modelId
        && !hasUnderlyingModelIdentityChanged(priorReceipt, targetReceipt),
      )
    }
    const rejectedDirectives: ProviderReasoningDirective[] = []
    const mergeRejected = (directives: readonly ProviderReasoningDirective[]) => {
      for (const directive of directives) pushUniqueDirective(rejectedDirectives, directive)
    }
    if (targetReceipt) {
      const omitted = this.omittedReasoningByRoot.get(omittedReasoningKey(run.rootActionId, targetReceipt))
      if (omitted) mergeRejected(omitted)
    }
    const direct = this.readRunAttemptReasoning(run)
    mergeRejected(direct.rejectedDirectives)
    let active = direct.latest
    let stageFallback: typeof active = null
    const slotKey = importGenerationSlotKey(slot)
    const rootRunIds = this.db.prepare('SELECT run_id FROM generation_runs WHERE root_action_id=? ORDER BY rowid')
      .pluck().all(run.rootActionId) as string[]
    for (let index = rootRunIds.length - 1; index >= 0; index -= 1) {
      const priorId = rootRunIds[index]!
      if (priorId === run.runId) continue
      const prior = this.runs.get(priorId)
      if (!sameRootAndUnderlyingModel(prior)) continue
      const found = this.readRunAttemptReasoning(prior)
      mergeRejected(found.rejectedDirectives)
      if (active || !found.latest) continue
      if (prior.binding.sourceManifest.importSlotKey === slotKey) {
        active = found.latest
        continue
      }
      if (stageFallback) continue
      if (!IMPORT_OPERATIONS.has(String(prior.binding.sourceManifest.operation))
        || !prior.binding.sourceManifest.importSlot
        || typeof prior.binding.sourceManifest.importSlotKey !== 'string') continue
      const priorSlot = this.context(prior).slot
      if (priorSlot.runId !== slot.runId || priorSlot.stage !== slot.stage) continue
      stageFallback = found.latest
    }
    const resolved = active ?? stageFallback
    if (resolved) {
      return {
        previousReasoning: resolved.reasoning,
        previousReasoningTokens: resolved.reasoningTokens,
        previousReasoningObserved: true,
        rejectedDirectives,
        reasoningStage: resolved.reasoningStage ?? defaultStage,
      }
    }
    return {
      previousReasoning: null,
      previousReasoningTokens: null,
      previousReasoningObserved: false,
      rejectedDirectives,
      reasoningStage: defaultStage,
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
    const rejectedReasoningDirectives = [...evidence.rejectedDirectives]
    if (this.rejectedDirectivesForModel) {
      const previousModelId = (run.binding.sourceManifest.modelReceipt as { modelId?: string } | undefined)?.modelId
      const targetModel = (previousModelId ? this.loadModel(previousModelId) : null)
        ?? (candidateModelId ? this.loadModel(candidateModelId) : null)
      if (targetModel) {
        for (const directive of this.rejectedDirectivesForModel(targetModel)) {
          pushUniqueDirective(rejectedReasoningDirectives, directive)
        }
      }
    }
    return evaluateImportModelTransition({
      previousRun: run,
      candidateModelId,
      allowModelSwitch,
      loadModel: this.loadModel,
      previousReasoning: evidence.previousReasoning,
      previousReasoningTokens: evidence.previousReasoningTokens,
      previousReasoningObserved: evidence.previousReasoningObserved,
      rejectedReasoningDirectives,
      reasoningStage: evidence.reasoningStage,
      creativeStrategy: this.creativeStrategy(),
    })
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
    try { this.runs.receipt(attemptId, budget); return true } catch { return false }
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
    if (this.modelTransition(run, preferredModelId, true).kind !== 'unchanged') return false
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
    return structuredClone(context)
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
    const resetCompactSingle = existingTransition.kind !== 'unchanged' || latestTransition.kind !== 'unchanged'
    const assertReplacementGenerationModel = () => {
      if (!this.loadModel) return
      const candidate = this.loadModel(selection.modelId)
      if (candidate && (candidate.id !== selection.modelId || !isGenerationModel(candidate))) {
        throw new Error('GENERATION_MODEL_MISSING')
      }
    }
    if (splitLineage && lineage) {
      const budget = this.runs.budget(lineage.rootActionId)
      if (!budget.attempts.every(attempt => this.readable(attempt.attemptId, budget))) {
        throw new Error('GENERATION_LEDGER_UNREADABLE')
      }
      if (budget.blockedCode && budget.blockedCode !== 'ROOT_BUDGET_EXHAUSTED') {
        throw new Error(budget.blockedCode)
      }
      if (unlockedByModelOrCapacity) {
        return { retryOf: existing, modelId: unlockedModelId, chapterCount: totalChapters, resetCompactSingle: true }
      }
      if (!['active', 'paused'].includes(budget.root.status) || budget.blockedCode
        || rootBudgetExhausted(budget.policy, budget.attempts, budget.activeElapsedMs)) {
        throw new Error(budget.blockedCode ?? 'ROOT_BUDGET_EXHAUSTED')
      }
      if (latestTransition.kind === 'previous-model-removed') {
        assertReplacementGenerationModel()
        return { retryOf: existing, chapterCount: totalChapters, resetCompactSingle: true }
      }
      return {
        retryOf: existing,
        parentRootActionId: selection.parentRootActionId ?? lineage.rootActionId,
        modelId: latest && modelOf(latest),
        ...(resetCompactSingle ? { resetCompactSingle: true } : {}),
      }
    }
    if (unlockedByModelOrCapacity) {
      return { retryOf: existing, modelId: unlockedModelId, chapterCount: totalChapters, resetCompactSingle: true }
    }
    if (latestTransition.kind === 'previous-model-removed') {
      assertReplacementGenerationModel()
      return { retryOf: existing, chapterCount: totalChapters, resetCompactSingle: true }
    }
    const parentRootActionId = selection.parentRootActionId
      ?? (lineage && this.rootCanDispatch(lineage.rootActionId) ? lineage.rootActionId : undefined)
    return {
      retryOf: existing,
      parentRootActionId,
      modelId: latest && modelOf(latest),
      chapterCount: parentRootActionId ? undefined : totalChapters,
      ...(resetCompactSingle ? { resetCompactSingle: true } : {}),
    }
  }
}
