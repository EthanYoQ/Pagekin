import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import type { BeginGenerationRequest } from '../../src/shared/generation-owner-contract'
import type { ImportGenerationContext, ImportGenerationSlot } from '../../src/shared/import-generation'
import { GenerationRunRepository, type DurableGenerationRun, type GenerationBudgetReceipt } from '../repositories/generation-run-repository'
import { clickOfRootKey, runIndexOf, type GenerationClick } from '../repositories/generation-run-index'
import { ImportRunRepository } from '../repositories/import-run-repository'
import { parseImportRunChapterBatchCheckpointId, type ImportRunExecutionAuthority } from '../../src/shared/import-run'
import { captureImportGenerationContext, importGenerationSlotKey, importSlotClick, IMPORT_STAGE_OPERATION } from './import-generation-source'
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

export class ImportGeneration {
  constructor(
    private readonly db: Database.Database,
    private readonly runs: GenerationRunRepository,
    private readonly projectId: string,
    private readonly sourcesCurrent: (run: DurableGenerationRun) => boolean = () => true,
    private readonly modelRemoved: (run: DurableGenerationRun) => boolean = () => false,
  ) {}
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
  pendingBlueprintLengthRecovery(run: DurableGenerationRun): boolean {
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
  retryable(run: DurableGenerationRun): boolean {
    if (this.splitRetired(run)) return false
    if (this.runs.importRetired(run.runId)) return true
    const slot = this.context(run).slot
    if (ImportRunRepository.getEffectReceipt(slot.runId, slot.stage, slot.batchId)) return false
    const budget = this.runs.budget(run.rootActionId)
    if (budget.attempts.some(attempt => ['reserved', 'dispatch-marked'].includes(attempt.status))) return false
    if (this.rejected(run)) return true
    if (!this.sourcesCurrent(run)) return true
    return this.hasAttempts(run) ? budget.root.status === 'cancelled' : !this.rootCanDispatch(run.rootActionId) || this.modelRemoved(run)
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
  admit(selection: BeginGenerationRequest): { existing?: DurableGenerationRun; retryOf?: DurableGenerationRun; parentRootActionId?: string; modelId?: string; chapterCount?: number } | undefined {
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
      if (!this.retryable(existing)) {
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
    if (splitLineage && lineage) {
      const budget = this.runs.budget(lineage.rootActionId)
      if (!['active', 'paused'].includes(budget.root.status) || budget.blockedCode
        || rootBudgetExhausted(budget.policy, budget.attempts, budget.activeElapsedMs)) {
        throw new Error(budget.blockedCode ?? 'ROOT_BUDGET_EXHAUSTED')
      }
      if (!budget.attempts.every(attempt => this.readable(attempt.attemptId, budget))) {
        throw new Error('GENERATION_LEDGER_UNREADABLE')
      }
      if (latest && this.modelRemoved(latest)) return { retryOf: existing, chapterCount: totalChapters }
      return {
        retryOf: existing,
        parentRootActionId: selection.parentRootActionId ?? lineage.rootActionId,
        modelId: latest && modelOf(latest),
      }
    }
    if (latest && this.modelRemoved(latest)) return { retryOf: existing, chapterCount: totalChapters }
    const parentRootActionId = selection.parentRootActionId
      ?? (lineage && this.rootCanDispatch(lineage.rootActionId) ? lineage.rootActionId : undefined)
    return { retryOf: existing, parentRootActionId, modelId: latest && modelOf(latest),
      chapterCount: parentRootActionId ? undefined : totalChapters }
  }
}
