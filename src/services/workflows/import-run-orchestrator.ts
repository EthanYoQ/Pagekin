import type {
  ImportRunChapterSnapshot,
  ImportRunDirectCheckpointStage,
  ImportRunEffectCommitResult,
  ImportRunEffectKind,
  ImportRunEffectReceipt,
  ImportRunExecutionAuthority,
  ImportRunExecutionLease,
  ImportRunLocale,
  ImportRunSnapshot,
  ImportRunStartResult,
  ImportRunStage,
} from '../../shared/import-run'
import {
  createImportRunChapterBatchCheckpointId,
  importStagesFor,
  IMPORT_RUN_BLUEPRINT_BATCH_SIZE,
  IMPORT_RUN_KNOWLEDGE_BATCH_SIZE,
  parseImportRunChapterBatchCheckpointId,
} from '../../shared/import-run'
import {
  classifyStyleSampleChapter,
  selectStyleSampleChapterNumbers,
  type StyleSampleChapterMeta,
} from '../../shared/style-sample-selection'
import type { StepCallbacks } from '../../stores/workflow-store'
import type { FinalizedDraftImportDraftReceipt, FinalizedDraftImportReceipt } from '../../shared/finalized-draft-import'
import { authorError, catalogNote, errorCodeOf, importFailureRecordOf, importStopFailure, reasonOf } from '../../i18n/app-errors'
import { errorLocaleForRun, localize, selectCopy } from '../../i18n/core'
import type { MessageKey } from '../../i18n/messages/en-US'
import type { ErrorDisplayLocale } from '../../i18n/types'
import { note, type AuthorError, type AuthorNote, type NoteParams, type WireFailure } from '../../shared/failure'
import { pluralEn } from '../../shared/plural-en'
import { isWorkflowCancellation, WorkflowCancelledError } from './workflow-cancellation'

export const IMPORT_CHAPTER_PAGE_SIZE = 100
export const IMPORT_KNOWLEDGE_BATCH_SIZE = IMPORT_RUN_KNOWLEDGE_BATCH_SIZE
export const IMPORT_BLUEPRINT_BATCH_SIZE = IMPORT_RUN_BLUEPRINT_BATCH_SIZE
const IMPORT_RUN_HEARTBEAT_MAX_INTERVAL_MS = 60_000

export class ImportBlueprintBatchSplitRequestedError extends Error {
  constructor(readonly splitAt: number) {
    super(`IMPORT_BLUEPRINT_BATCH_SPLIT:${splitAt}`)
    this.name = 'ImportBlueprintBatchSplitRequestedError'
  }
}

export function isImportBlueprintBatchSplitRequestedError(
  error: unknown,
): error is ImportBlueprintBatchSplitRequestedError {
  return error instanceof ImportBlueprintBatchSplitRequestedError
}

export function deriveBlueprintSplitBatchCap(batchLength: number, splitAt: number): number {
  return Math.max(1, Math.min(batchLength - 1, Math.max(splitAt, batchLength - splitAt)))
}

class ImportSafePauseRequestedError extends WorkflowCancelledError {
  constructor(message: string, notice?: AuthorNote) {
    super(message, notice)
    this.name = 'ImportSafePauseRequestedError'
  }
}

export interface ImportRunExecutionContext {
  cancelled: boolean
  cancelRequested?: boolean
  cancellationRequest?: Promise<void>
  pauseRequested?: boolean
  data?: Record<string, unknown>
}

interface ImportRunExecutionState {
  current: ImportRunExecutionLease
  lost?: unknown
}

export type ImportRunGeneratedEffectCommitter<T> = (payload: unknown) => Promise<T>

export interface ImportRunOrchestratorDependencies {
  interfaceLocale: ErrorDisplayLocale
  getRun: (runId: string) => Promise<ImportRunSnapshot | null>
  startOrResume: (runId: string, owner: string) => Promise<ImportRunStartResult>
  renewExecution: (runId: string, execution: ImportRunExecutionLease) => Promise<ImportRunExecutionLease>
  getEffectReceipt: (
    runId: string,
    stage: ImportRunStage,
    batchId: string,
  ) => Promise<ImportRunEffectReceipt | null>
  prepareEffectReceipt: (
    request: {
      runId: string
      stage: ImportRunStage
      batchId: string
      effectKey: string
      kind: ImportRunEffectKind
      payload: unknown
    },
    execution: ImportRunExecutionLease,
  ) => Promise<ImportRunEffectReceipt>
  commitEffectReceipt: (
    runId: string,
    stage: ImportRunStage,
    batchId: string,
    execution: ImportRunExecutionLease,
  ) => Promise<ImportRunEffectCommitResult>
  replayCommittedEffect: (receipt: ImportRunEffectReceipt, run: ImportRunSnapshot) => Promise<void>
  listChapters: (
    runId: string,
    afterChapterNumber: number,
    limit: number,
  ) => Promise<ImportRunChapterSnapshot[]>
  importReference: (
    chapter: ImportRunChapterSnapshot,
    run: ImportRunSnapshot,
    executionAuthority: ImportRunExecutionAuthority,
  ) => Promise<void>
  inferGlobal: (
    chapters: ImportRunChapterSnapshot[],
    stats: {
      totalChapters: number
      totalWords: number
      quantileChapters?: ImportRunChapterSnapshot[]
    },
    run: ImportRunSnapshot,
    commit: ImportRunGeneratedEffectCommitter<unknown>,
  ) => Promise<void>
  analyzeStyle: (
    chapters: ImportRunChapterSnapshot[],
    run: ImportRunSnapshot,
    commit: ImportRunGeneratedEffectCommitter<unknown>,
  ) => Promise<void>
  inferBlueprints: (
    chapters: ImportRunChapterSnapshot[],
    batchId: string,
    run: ImportRunSnapshot,
    commit: ImportRunGeneratedEffectCommitter<unknown>,
  ) => Promise<void>
  prepareBlueprintPlanning?: (
    run: ImportRunSnapshot,
    firstPendingChapter?: number,
  ) => Promise<void>
  planBlueprintBatches?: (
    chapters: ImportRunChapterSnapshot[],
    priorPlannedChapterNumbers?: readonly number[],
    maxBatchSize?: number,
    options?: { onlyFirstBatch?: boolean },
  ) => ImportRunChapterSnapshot[][]
  resolveInitialBlueprintBatchCap?: (
    run: ImportRunSnapshot,
  ) => number | undefined
  commitAuthorManuscript?: (
    run: ImportRunSnapshot,
    commit: ImportRunGeneratedEffectCommitter<unknown>,
  ) => Promise<void>
  getAuthorCommitReceipt?: (runId: string) => Promise<FinalizedDraftImportReceipt | null>
  publishAuthorChapter?: (
    chapter: ImportRunChapterSnapshot,
    draft: FinalizedDraftImportDraftReceipt,
    run: ImportRunSnapshot,
  ) => Promise<void>
  postprocessAuthorChapter?: (
    chapter: ImportRunChapterSnapshot,
    draft: FinalizedDraftImportDraftReceipt,
    run: ImportRunSnapshot,
  ) => Promise<void>
  listBlueprintChapterNumbers: () => Promise<ReadonlySet<number>>
  isAuthorDraftReplaced: (draft: FinalizedDraftImportDraftReceipt) => Promise<boolean>
  refresh: (run: ImportRunSnapshot) => Promise<void>
  completeBatch: (
    runId: string,
    stage: ImportRunDirectCheckpointStage,
    batchId: string,
    execution: ImportRunExecutionLease,
  ) => Promise<{ cancelApplied: boolean; run: ImportRunSnapshot }>
  advanceStage: (
    runId: string,
    completedStage: ImportRunStage,
    nextStage: ImportRunStage,
    execution: ImportRunExecutionLease,
  ) => Promise<ImportRunSnapshot>
  fail: (runId: string, stage: ImportRunStage, failure: WireFailure, execution: ImportRunExecutionLease) => Promise<ImportRunSnapshot>
  cancelAtBoundary: (runId: string, execution: ImportRunExecutionLease) => Promise<ImportRunSnapshot>
  complete: (runId: string, execution: ImportRunExecutionLease) => Promise<ImportRunSnapshot>
}

const IMPORT_GENERATION_STAGES = new Set<ImportRunStage>(['global', 'style', 'blueprints'])
type ImportStagePlanRun = Pick<
  ImportRunSnapshot,
  | 'purpose'
  | 'authorInference'
  | 'blueprintsBeforeGlobal'
  | 'styleOnly'
  | 'referenceIsolated'
  | 'skipKnowledge'
  | 'skipStyle'
  | 'skipGlobal'
  | 'skipBlueprints'
>

function stageIndex(run: ImportStagePlanRun, stage: ImportRunStage): number {
  return importStagesFor(run).indexOf(stage)
}

function nextStage(run: ImportStagePlanRun, stage: ImportRunStage): ImportRunStage {
  return importStagesFor(run)[stageIndex(run, stage) + 1]!
}

function requiredDependency<T>(value: T | undefined, name: string): T {
  // i18n-exempt: 生产依赖（import-workflow.ts 的 productionDependencies）总会提供这些可选依赖，缺了是接线错误
  if (!value) throw new Error(`Import dependency is unavailable: ${name}.`)
  return value
}

function cancellationRequested(context: ImportRunExecutionContext): boolean {
  return context.cancelled || context.cancelRequested === true
}

function pauseRequested(context: ImportRunExecutionContext): boolean {
  return !cancellationRequested(context) && context.pauseRequested === true
}

function markPausedAtSafeBoundary(context: ImportRunExecutionContext): void {
  if (context.data) context.data.pausedAtSafeBoundary = true
}

function stopIfCancelled(context: ImportRunExecutionContext, locale: ImportRunLocale): void {
  if (cancellationRequested(context)) {
    const notice = note('导入已取消，停在了已保存的进度处。', 'Import cancelled at a safe boundary.', 'インポートをキャンセルしました。保存済みの進捗は残っています。')
    throw new WorkflowCancelledError(localize(locale, '导入已取消，停在了已保存的进度处。', 'Import cancelled at a safe boundary.'), notice)
  }
}

function stopIfPaused(context: ImportRunExecutionContext, locale: ImportRunLocale): void {
  if (pauseRequested(context)) {
    const notice = note(
      '导入已停在安全断点，已完成的部分已保存。',
      'Import paused at a safe checkpoint; completed parts are saved.',
      '安全な中断箇所で一時停止しました。完了済みの部分は保存済みです。',
    )
    throw new ImportSafePauseRequestedError(
      localize(
        locale,
        '导入已停在安全断点，已完成的部分已保存。',
        'Import paused at a safe checkpoint; completed parts are saved.',
      ),
      notice,
    )
  }
}

function countBlueprintRemainingCalls(
  pendingChapterNumbers: readonly number[],
  adaptiveMaxBatchSize: number,
  splitBatches: ReadonlyMap<string, number>,
  activeBatchId?: string,
): number {
  if (pendingChapterNumbers.length === 0) return 0
  const cap = Math.max(1, adaptiveMaxBatchSize)
  const cuts = blueprintSegmentCuts(splitBatches, activeBatchId)
  const activeRange = activeBatchId
    ? parseImportRunChapterBatchCheckpointId(activeBatchId)
    : null
  let calls = 0
  let segmentStart = pendingChapterNumbers[0]!
  let segmentPrevious = segmentStart
  let segmentLength = 1
  const flushSegment = () => {
    if (
      activeRange
      && segmentStart === activeRange.startChapter
      && segmentPrevious === activeRange.endChapter
    ) {
      calls += 1
    } else {
      calls += Math.ceil(segmentLength / cap)
    }
  }
  for (let index = 1; index < pendingChapterNumbers.length; index += 1) {
    const current = pendingChapterNumbers[index]!
    if (current !== segmentPrevious + 1 || cuts.has(segmentPrevious)) {
      flushSegment()
      segmentStart = current
      segmentPrevious = current
      segmentLength = 1
    } else {
      segmentPrevious = current
      segmentLength += 1
    }
  }
  flushSegment()
  return Math.max(1, calls)
}

function formatBlueprintBatchActivityText(
  locale: ErrorDisplayLocale,
  batch: readonly ImportRunChapterSnapshot[],
  adaptiveMaxBatchSize: number,
  remainingCalls: number,
  downscaled = false,
): string {
  const first = batch[0]!.number
  const last = batch.at(-1)!.number
  const isSingle = first === last
  const zhRange = isSingle ? `第 ${first} 章` : `第 ${first}–${last} 章`
  const enRange = isSingle ? `ch. ${first}` : `ch. ${first}–${last}`
  const jaRange = isSingle ? `第${first}章` : `第${first}〜${last}章`
  if (downscaled) {
    return selectCopy(
      locale,
      `已降至每批 ${adaptiveMaxBatchSize} 章 · 正在反推${zhRange}蓝图 · 剩余约 ${remainingCalls} 次调用`,
      `Downscaled to ${adaptiveMaxBatchSize}/batch · Inferring blueprints for ${enRange} · ~${remainingCalls} ${pluralEn(remainingCalls, 'call')} left`,
      `${adaptiveMaxBatchSize}章/回に調整 · ${jaRange}のブループリントを抽出中 · 残り約${remainingCalls}回`,
    )
  }
  return selectCopy(
    locale,
    `正在反推${zhRange}蓝图 · 当前每批 ${adaptiveMaxBatchSize} 章 · 剩余约 ${remainingCalls} 次调用`,
    `Inferring blueprints for ${enRange} · ${adaptiveMaxBatchSize}/batch · ~${remainingCalls} ${pluralEn(remainingCalls, 'call')} left`,
    `${jaRange}のブループリントを抽出中 · 現在${adaptiveMaxBatchSize}章/回 · 残り約${remainingCalls}回`,
  )
}

function formatBlueprintDownscaleActivityText(
  locale: ErrorDisplayLocale,
  adaptiveMaxBatchSize: number,
  remainingCalls: number,
): string {
  return selectCopy(
    locale,
    `单次输出接近上限，已降至每批 ${adaptiveMaxBatchSize} 章 · 剩余约 ${remainingCalls} 次调用`,
    `Output limit reached; downscaled to ${adaptiveMaxBatchSize}/batch · ~${remainingCalls} ${pluralEn(remainingCalls, 'call')} left`,
    `出力上限に近づいたため${adaptiveMaxBatchSize}章/回へ調整 · 残り約${remainingCalls}回`,
  )
}

function formatBlueprintDownscaleLog(
  locale: ImportRunLocale,
  adaptiveMaxBatchSize: number,
  remainingCalls: number,
): string {
  return localize(
    locale,
    `已自动降至每批 ${adaptiveMaxBatchSize} 章继续推演，剩余约 ${remainingCalls} 次调用`,
    `Downscaled to ${adaptiveMaxBatchSize} ${pluralEn(adaptiveMaxBatchSize, 'chapter')} per batch; ~${remainingCalls} ${pluralEn(remainingCalls, 'call')} remaining.`,
  )
}

export type ImportRecordKey = Extract<MessageKey, `error.importRecord${string}`>

export function importRecordError(locale: ErrorDisplayLocale, key: ImportRecordKey, params?: NoteParams): AuthorError {
  return authorError(locale, { note: catalogNote(key, params) })
}

function splitContiguousBatches(
  chapters: ImportRunChapterSnapshot[],
  maxBatchSize: number,
): ImportRunChapterSnapshot[][] {
  const batches: ImportRunChapterSnapshot[][] = []
  let current: ImportRunChapterSnapshot[] = []
  for (const chapter of chapters) {
    const previous = current.at(-1)
    if (current.length >= maxBatchSize || (previous && chapter.number !== previous.number + 1)) {
      batches.push(current)
      current = []
    }
    current.push(chapter)
  }
  if (current.length > 0) batches.push(current)
  return batches
}

function blueprintSegmentCuts(
  splitBatches: ReadonlyMap<string, number>,
  activeBatchId?: string,
): Set<number> {
  const cuts = new Set<number>()
  for (const [batchId, splitAt] of splitBatches) {
    const parsed = parseImportRunChapterBatchCheckpointId(batchId)
    if (!parsed || parsed.contentFingerprintPrefixes.length <= 1) continue
    if (splitAt <= 0 || splitAt >= parsed.contentFingerprintPrefixes.length) continue
    if (parsed.startChapter > 1) cuts.add(parsed.startChapter - 1)
    cuts.add(parsed.startChapter + splitAt - 1)
    cuts.add(parsed.endChapter)
  }
  const activeRange = activeBatchId
    ? parseImportRunChapterBatchCheckpointId(activeBatchId)
    : null
  if (activeRange) {
    if (activeRange.startChapter > 1) cuts.add(activeRange.startChapter - 1)
    cuts.add(activeRange.endChapter)
  }
  return cuts
}

function nextPendingBlueprintSegment(
  chapters: readonly ImportRunChapterSnapshot[],
  cuts: ReadonlySet<number>,
): ImportRunChapterSnapshot[] {
  const segment: ImportRunChapterSnapshot[] = []
  for (const chapter of chapters) {
    const previous = segment.at(-1)
    if (previous && (chapter.number !== previous.number + 1 || cuts.has(previous.number))) {
      break
    }
    segment.push(chapter)
  }
  return segment
}

function planPendingBlueprintBatches(
  chapters: ImportRunChapterSnapshot[],
  options: {
    splitBatches: ReadonlyMap<string, number>
    activeBatchId?: string
    planSegment: (
      segment: ImportRunChapterSnapshot[],
      priorPlannedChapterNumbers: readonly number[],
    ) => ImportRunChapterSnapshot[][]
    priorPlannedChapterNumbers?: readonly number[]
  },
): ImportRunChapterSnapshot[][] {
  const cuts = blueprintSegmentCuts(options.splitBatches, options.activeBatchId)

  const segments: ImportRunChapterSnapshot[][] = []
  let current: ImportRunChapterSnapshot[] = []
  for (const chapter of chapters) {
    const previous = current.at(-1)
    if (previous && (chapter.number !== previous.number + 1 || cuts.has(previous.number))) {
      segments.push(current)
      current = []
    }
    current.push(chapter)
  }
  if (current.length > 0) segments.push(current)

  const priorPlanned = [...(options.priorPlannedChapterNumbers ?? [])]
  const batches: ImportRunChapterSnapshot[][] = []
  for (const segment of segments) {
    if (options.activeBatchId && createImportRunChapterBatchCheckpointId(segment) === options.activeBatchId) {
      batches.push(segment)
      for (const chapter of segment) priorPlanned.push(chapter.number)
      continue
    }
    batches.push(...options.planSegment(segment, priorPlanned))
    for (const chapter of segment) priorPlanned.push(chapter.number)
  }
  return batches
}

export class ImportRunOrchestrator {
  constructor(private readonly dependencies: ImportRunOrchestratorDependencies) {}

  private async withLeaseHeartbeat<T>(
    run: Pick<ImportRunSnapshot, 'id' | 'locale'>,
    execution: ImportRunExecutionState,
    operation: (lease: {
      authority: ImportRunExecutionAuthority
      renew: () => Promise<ImportRunExecutionLease>
    }) => Promise<T>,
  ): Promise<{ value: T; execution: ImportRunExecutionLease }> {
    const initialAuthority = {
      owner: execution.current.owner,
      epoch: execution.current.epoch,
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    let heartbeatError: unknown
    let renewalTail = Promise.resolve()

    const renew = (): Promise<ImportRunExecutionLease> => {
      const renewal = renewalTail.then(async () => {
        if (heartbeatError) throw heartbeatError
        try {
          const renewed = await this.dependencies.renewExecution(run.id, execution.current)
          if (renewed.owner !== initialAuthority.owner || renewed.epoch !== initialAuthority.epoch) {
            throw authorError(this.dependencies.interfaceLocale, { code: 'IMPORT_RUN_EXECUTION_STALE' })
          }
          execution.current = renewed
          return execution.current
        } catch (error) {
          heartbeatError = error
          execution.lost = error
          throw error
        }
      })
      renewalTail = renewal.then(() => undefined, () => undefined)
      return renewal
    }

    const schedule = () => {
      if (stopped || heartbeatError) return
      const remaining = Math.max(1, execution.current.expiresAt - Date.now())
      const delay = Math.max(1, Math.min(
        IMPORT_RUN_HEARTBEAT_MAX_INTERVAL_MS,
        Math.floor(remaining / 3),
      ))
      timer = setTimeout(() => {
        if (stopped || heartbeatError) return
        void renew()
          .then(() => {
            schedule()
          })
          .catch(() => undefined)
      }, delay)
    }

    await renew()
    schedule()
    let outcome: { ok: true; value: T } | { ok: false; error: unknown }
    try {
      outcome = {
        ok: true,
        value: await operation({
          authority: initialAuthority,
          renew,
        }),
      }
    } catch (error) {
      outcome = { ok: false, error }
    } finally {
      stopped = true
      if (timer) clearTimeout(timer)
      await renewalTail
    }
    if (heartbeatError) throw heartbeatError
    if (!outcome.ok) throw outcome.error
    return { value: outcome.value, execution: execution.current }
  }

  async executeStage(
    runId: string,
    requestedStage: Exclude<ImportRunStage, 'completed'>,
    executionOwner: string,
    context: ImportRunExecutionContext,
    callbacks: StepCallbacks,
  ): Promise<void> {
    const existing = await this.dependencies.getRun(runId)
    // i18n-exempt: 导入运行只在 parsing 阶段被删（import-run-repository 的两处 DELETE），工作流从解析之后的阶段起步，执行中没有删除路径
    if (!existing) throw new Error('Import run does not exist.')
    const requestedIndex = stageIndex(existing, requestedStage)
    if (requestedIndex < 0) {
      // i18n-exempt: createImportWorkflow 按运行的 purpose 排步骤，阶段不属于这个 purpose 只会是接线错误
      throw new Error(`Import stage ${requestedStage} does not belong to ${existing.purpose}.`)
    }
    if (existing.status === 'completed' || stageIndex(existing, existing.stage) > requestedIndex) return
    const started = await this.dependencies.startOrResume(runId, executionOwner)
    const run = started.run
    const execution: ImportRunExecutionState = { current: started.execution }
    if (run.status === 'completed' || stageIndex(run, run.stage) > stageIndex(run, requestedStage)) return
    // i18n-exempt: 步骤按阶段顺序执行，前一步不推进阶段就会抛错停下工作流，阶段只进不退，到不了这里
    if (run.stage !== requestedStage) throw new Error(`Import run is waiting at ${run.stage}, not ${requestedStage}.`)

    const stageTracker: { current: ImportRunStage } = { current: requestedStage }
    try {
      switch (requestedStage) {
        case 'knowledge':
          await this.executeKnowledge(run, execution, context, callbacks, stageTracker)
          return
        case 'global':
          await this.executeGlobal(run, execution, context, callbacks, stageTracker)
          return
        case 'style':
          await this.executeStyle(run, execution, context, callbacks, stageTracker)
          return
        case 'blueprints':
          await this.executeBlueprints(run, execution, context, callbacks, stageTracker)
          return
        case 'author-commit':
          await this.executeAuthorCommit(run, execution, context, callbacks, stageTracker)
          return
        case 'author-publish':
        case 'author-postprocess':
          await this.executeAuthorProjection(run, execution, context, callbacks, requestedStage, stageTracker)
          return
        case 'refresh':
          await this.executeRefresh(run, execution, context, callbacks)
      }
    } catch (error) {
      if (execution.lost) throw error
      const isCancelStop = cancellationRequested(context) && isWorkflowCancellation(error)
      const isPauseStop = !isCancelStop && error instanceof ImportSafePauseRequestedError && pauseRequested(context)
      if (isCancelStop || isPauseStop) {
        if (isCancelStop) await context.cancellationRequest?.catch(() => undefined)
        try {
          const durableRun = await this.dependencies.getRun(runId)
          if (durableRun?.status !== 'cancelled') {
            execution.current = await this.dependencies.renewExecution(runId, execution.current)
            await this.dependencies.cancelAtBoundary(runId, execution.current)
          }
          if (context.data) context.data.importBoundaryCancelled = true
        } catch (leaseError) {
          execution.lost = leaseError
          if (isPauseStop) {
            if (context.data) {
              delete context.data.pausedAtSafeBoundary
              delete context.data.importBoundaryCancelled
            }
            try {
              execution.current = await this.dependencies.renewExecution(runId, execution.current)
              await this.dependencies.fail(runId, stageTracker.current, importFailureRecordOf(reasonOf(leaseError)), execution.current)
            } catch (failError) {
              execution.lost = failError
            }
            throw leaseError
          }
          throw error
        }
        if (cancellationRequested(context)) {
          await context.cancellationRequest?.catch(() => undefined)
          if (context.data) delete context.data.pausedAtSafeBoundary
          stopIfCancelled(context, run.locale)
        }
        if (isPauseStop) {
          markPausedAtSafeBoundary(context)
          stopIfPaused(context, run.locale)
        }
      } else {
        const failedStage = stageTracker.current
        const code = IMPORT_GENERATION_STAGES.has(failedStage) ? errorCodeOf(error instanceof Error ? error.message : error) : undefined
        const stopped = code ? importStopFailure(code, false, run.purpose) : undefined
        if (stopped) callbacks.log(localize(run.locale, `导入停止原因：${code}`, `Import stop reason: ${code}`))
        const failure = stopped ? authorError(this.dependencies.interfaceLocale, stopped) : error
        try {
          execution.current = await this.dependencies.renewExecution(runId, execution.current)
          await this.dependencies.fail(runId, failedStage, importFailureRecordOf(reasonOf(failure)), execution.current)
        } catch (leaseError) {
          execution.lost = leaseError
          throw failure
        }
        throw failure
      }
      throw error
    }
  }

  private async advanceStageAndPauseIfRequested(
    run: ImportRunSnapshot,
    completedStage: Exclude<ImportRunStage, 'parsing' | 'prepared' | 'completed' | 'refresh'>,
    stageTracker: { current: ImportRunStage },
    execution: ImportRunExecutionState,
    context: ImportRunExecutionContext,
    callbacks: StepCallbacks,
  ): Promise<void> {
    const next = nextStage(run, completedStage)
    await this.dependencies.advanceStage(run.id, completedStage, next, execution.current)
    stageTracker.current = next
    if (next === 'refresh' || next === 'completed') return
    stopIfCancelled(context, run.locale)
    if (!pauseRequested(context)) return
    try {
      execution.current = await this.dependencies.renewExecution(run.id, execution.current)
      await this.dependencies.cancelAtBoundary(run.id, execution.current)
    } catch (pauseError) {
      if (context.data) {
        delete context.data.pausedAtSafeBoundary
        delete context.data.importBoundaryCancelled
      }
      throw pauseError
    }
    if (context.data) context.data.importBoundaryCancelled = true
    if (cancellationRequested(context)) {
      await context.cancellationRequest?.catch(() => undefined)
      if (context.data) delete context.data.pausedAtSafeBoundary
      stopIfCancelled(context, run.locale)
    }
    markPausedAtSafeBoundary(context)
    callbacks.log(localize(
      run.locale,
      '已完成当前阶段并保存进度，导入已停在安全断点。',
      'Current stage saved; import paused at a safe checkpoint.',
    ))
  }

  private async executeKnowledge(
    initialRun: ImportRunSnapshot,
    execution: ImportRunExecutionState,
    context: ImportRunExecutionContext,
    callbacks: StepCallbacks,
    stageTracker: { current: ImportRunStage },
  ): Promise<void> {
    let run = initialRun
    let after = 0
    let visited = 0
    let page = await this.dependencies.listChapters(run.id, after, IMPORT_CHAPTER_PAGE_SIZE)
    while (page.length > 0) {
      for (const batch of splitContiguousBatches(page, IMPORT_KNOWLEDGE_BATCH_SIZE)) {
        const checkpoint = createImportRunChapterBatchCheckpointId(batch)
        if (!run.completedBatches.knowledge?.includes(checkpoint)) {
          stopIfCancelled(context, run.locale)
          stopIfPaused(context, run.locale)
          for (const chapter of batch) {
            execution.current = await this.dependencies.renewExecution(run.id, execution.current)
            await this.withLeaseHeartbeat(
              run,
              execution,
              lease => this.dependencies.importReference(
                chapter,
                run,
                lease.authority,
              ),
            )
          }
          execution.current = await this.dependencies.renewExecution(run.id, execution.current)
          const completed = await this.dependencies.completeBatch(
            run.id, 'knowledge', checkpoint, execution.current,
          )
          run = completed.run
        }
        visited += batch.length
        callbacks.setProgress(Math.min(99, Math.round((visited / run.totalChapters) * 100)))
        stopIfCancelled(context, run.locale)
        if (visited < run.totalChapters) {
          stopIfPaused(context, run.locale)
        }
      }
      const nextAfter = page.at(-1)!.number
      if (nextAfter <= after) break
      after = nextAfter
      page = await this.dependencies.listChapters(run.id, after, IMPORT_CHAPTER_PAGE_SIZE)
    }
    execution.current = await this.dependencies.renewExecution(run.id, execution.current)
    stopIfCancelled(context, run.locale)
    await this.advanceStageAndPauseIfRequested(run, 'knowledge', stageTracker, execution, context, callbacks)
  }

  private async representativeChapters(
    runId: string,
    includeEndpoints = false,
  ): Promise<{ chapters: ImportRunChapterSnapshot[]; quantileChapters: ImportRunChapterSnapshot[] }> {
    const metadata: StyleSampleChapterMeta[] = []
    let firstChapter: ImportRunChapterSnapshot | undefined
    let lastChapter: ImportRunChapterSnapshot | undefined
    let singlePageCache: Map<number, ImportRunChapterSnapshot> | null = null
    let pageCount = 0
    let after = 0
    let page = await this.dependencies.listChapters(runId, after, IMPORT_CHAPTER_PAGE_SIZE)
    while (page.length > 0) {
      pageCount += 1
      if (pageCount === 1) {
        firstChapter = page[0]
        singlePageCache = new Map(page.map(chapter => [chapter.number, chapter]))
      } else {
        singlePageCache = null
      }
      lastChapter = page.at(-1)
      for (const chapter of page) {
        metadata.push(classifyStyleSampleChapter(chapter))
      }
      after = page.at(-1)!.number
      page = await this.dependencies.listChapters(runId, after, IMPORT_CHAPTER_PAGE_SIZE)
    }
    if (metadata.length === 0) return { chapters: [], quantileChapters: [] }

    const quantileNumbers = selectStyleSampleChapterNumbers(metadata, 5)
    const retained = new Map<number, ImportRunChapterSnapshot>()
    if (firstChapter) retained.set(firstChapter.number, firstChapter)
    if (lastChapter) retained.set(lastChapter.number, lastChapter)

    for (const number of quantileNumbers) {
      if (retained.has(number)) continue
      const cached = singlePageCache?.get(number)
      if (cached) {
        retained.set(number, cached)
        continue
      }
      const fetched = await this.dependencies.listChapters(runId, Math.max(0, number - 1), 1)
      const match = fetched.find(chapter => chapter.number === number)
      if (match) retained.set(number, match)
    }

    const quantileChapters = quantileNumbers
      .map(number => retained.get(number))
      .filter((chapter): chapter is ImportRunChapterSnapshot => chapter !== undefined)
    if (!includeEndpoints) {
      return { chapters: quantileChapters, quantileChapters }
    }
    const combined = new Map<number, ImportRunChapterSnapshot>()
    if (firstChapter) combined.set(firstChapter.number, firstChapter)
    for (const chapter of quantileChapters) combined.set(chapter.number, chapter)
    if (lastChapter) combined.set(lastChapter.number, lastChapter)
    return {
      quantileChapters,
      chapters: [...combined.values()].sort((left, right) => left.number - right.number),
    }
  }

  private async executeDurableEffect(
    run: ImportRunSnapshot,
    execution: ImportRunExecutionState,
    stage: ImportRunStage,
    batchId: string,
    effectKey: string,
    kind: ImportRunEffectKind,
    generate: (commit: ImportRunGeneratedEffectCommitter<unknown>) => Promise<void>,
  ): Promise<{ run: ImportRunSnapshot; execution: ImportRunExecutionLease }> {
    const existing = await this.dependencies.getEffectReceipt(run.id, stage, batchId)
    if (existing) {
      execution.current = await this.dependencies.renewExecution(run.id, execution.current)
      const committed = await this.dependencies.commitEffectReceipt(
        run.id, stage, batchId, execution.current,
      )
      await this.withLeaseHeartbeat(
        run,
        execution,
        () => this.dependencies.replayCommittedEffect(committed.receipt, committed.run),
      )
      return { run: committed.run, execution: execution.current }
    }
    const keptAlive = await this.withLeaseHeartbeat(run, execution, lease => {
      const commit: ImportRunGeneratedEffectCommitter<unknown> = async payload => {
        execution.current = await lease.renew()
        await this.dependencies.prepareEffectReceipt({
          runId: run.id, stage, batchId, effectKey, kind, payload,
        }, execution.current)
        execution.current = await lease.renew()
        const committed = await this.dependencies.commitEffectReceipt(
          run.id, stage, batchId, execution.current,
        )
        run = committed.run
        return committed.receipt.effectReceipt
      }
      return generate(commit).catch((error: unknown) => {
        if (errorCodeOf(error) !== 'GENERATION_MODEL_MISSING') throw error
        return generate(commit)
      })
    })
    execution.current = keptAlive.execution
    const committedReceipt = await this.dependencies.getEffectReceipt(run.id, stage, batchId)
    if (!committedReceipt || committedReceipt.state !== 'committed') {
      throw importRecordError(
        this.dependencies.interfaceLocale,
        'error.importRecordStepUnsaved',
      )
    }
    return { run, execution: execution.current }
  }

  private async replayCheckpointedEffect(
    run: ImportRunSnapshot,
    execution: ImportRunExecutionState,
    stage: ImportRunStage,
    batchId: string,
  ): Promise<{ run: ImportRunSnapshot; execution: ImportRunExecutionLease }> {
    const existing = await this.dependencies.getEffectReceipt(run.id, stage, batchId)
    if (!existing) {
      throw importRecordError(
        this.dependencies.interfaceLocale,
        'error.importRecordBatchMissing',
      )
    }
    execution.current = await this.dependencies.renewExecution(run.id, execution.current)
    const committed = await this.dependencies.commitEffectReceipt(
      run.id, stage, batchId, execution.current,
    )
    await this.withLeaseHeartbeat(
      run,
      execution,
      () => this.dependencies.replayCommittedEffect(committed.receipt, committed.run),
    )
    return { run: committed.run, execution: execution.current }
  }

  private async executeGlobal(
    run: ImportRunSnapshot,
    execution: ImportRunExecutionState,
    context: ImportRunExecutionContext,
    callbacks: StepCallbacks,
    stageTracker: { current: ImportRunStage },
  ) {
    if (!run.completedBatches.global?.includes('done')) {
      stopIfCancelled(context, run.locale)
      stopIfPaused(context, run.locale)
      const sample = await this.representativeChapters(run.id, true)
      const committed = await this.executeDurableEffect(
        run, execution, 'global', 'done', 'global-facts', 'project-global-facts',
        commit => this.dependencies.inferGlobal(sample.chapters, {
          totalChapters: run.manifestChapterCount,
          totalWords: run.manifestWordCount,
          quantileChapters: sample.quantileChapters,
        }, run, commit),
      )
      run = committed.run
      execution.current = committed.execution
    }
    callbacks.setProgress(100)
    stopIfCancelled(context, run.locale)
    execution.current = await this.dependencies.renewExecution(run.id, execution.current)
    stopIfCancelled(context, run.locale)
    await this.advanceStageAndPauseIfRequested(run, 'global', stageTracker, execution, context, callbacks)
  }

  private async executeStyle(
    run: ImportRunSnapshot,
    execution: ImportRunExecutionState,
    context: ImportRunExecutionContext,
    callbacks: StepCallbacks,
    stageTracker: { current: ImportRunStage },
  ) {
    if (!run.completedBatches.style?.includes('done')) {
      stopIfCancelled(context, run.locale)
      stopIfPaused(context, run.locale)
      const sample = await this.representativeChapters(run.id)
      const committed = await this.executeDurableEffect(
        run, execution, 'style', 'done', 'writing-style', 'project-writing-style',
        commit => this.dependencies.analyzeStyle(sample.quantileChapters, run, commit),
      )
      run = committed.run
      execution.current = committed.execution
    }
    callbacks.setProgress(100)
    stopIfCancelled(context, run.locale)
    execution.current = await this.dependencies.renewExecution(run.id, execution.current)
    stopIfCancelled(context, run.locale)
    await this.advanceStageAndPauseIfRequested(run, 'style', stageTracker, execution, context, callbacks)
  }

  private async blueprintChapterFilter(): Promise<(chapter: ImportRunChapterSnapshot) => boolean> {
    const existing = await this.dependencies.listBlueprintChapterNumbers()
    return chapter => !existing.has(chapter.number)
  }

  private async executeBlueprints(
    run: ImportRunSnapshot,
    execution: ImportRunExecutionState,
    context: ImportRunExecutionContext,
    callbacks: StepCallbacks,
    stageTracker: { current: ImportRunStage },
  ) {
    const initialSplitBatches = run.splitBlueprintBatches
    const initialActiveBatch = run.activeBlueprintBatch
    const initialDownscaledCaps = run.downscaledBlueprintBatchCaps
    const committedIds = run.completedBatches.blueprints ?? []
    const committedSet = new Set(committedIds)
    const preparedIds = (run.preparedBlueprintBatches ?? []).filter(checkpoint => !committedSet.has(checkpoint))
    const checkpointed = [...committedIds, ...preparedIds].flatMap(checkpoint => {
      const range = parseImportRunChapterBatchCheckpointId(checkpoint)
      return range ? [{ checkpoint, range }] : []
    })
    let visited = 0
    for (const { checkpoint, range } of checkpointed) {
      const replayed = await this.replayCheckpointedEffect(run, execution, 'blueprints', checkpoint)
      run = replayed.run
      execution.current = replayed.execution
      visited += range.endChapter - range.startChapter + 1
      callbacks.setProgress(Math.min(99, Math.round((visited / run.totalChapters) * 100)))
      stopIfCancelled(context, run.locale)
    }
    const needsBlueprint = run.referenceIsolated === true
      ? () => true
      : await this.blueprintChapterFilter()
    const uncommitted = (chapter: ImportRunChapterSnapshot) => !checkpointed
      .some(({ range }) => range.startChapter <= chapter.number && chapter.number <= range.endChapter)
    const splitBatches = new Map(Object.entries(run.splitBlueprintBatches ?? initialSplitBatches ?? {}))
    const checkpointedSet = new Set(checkpointed.map(({ checkpoint }) => checkpoint))
    const candidateActiveBatch = run.activeBlueprintBatch ?? initialActiveBatch
    let activeBatchId = candidateActiveBatch && !checkpointedSet.has(candidateActiveBatch)
      ? candidateActiveBatch
      : undefined
    const runWithInitialLedger: ImportRunSnapshot = {
      ...run,
      ...(initialSplitBatches && !run.splitBlueprintBatches ? { splitBlueprintBatches: initialSplitBatches } : {}),
      ...(initialActiveBatch && !run.activeBlueprintBatch ? { activeBlueprintBatch: initialActiveBatch } : {}),
      ...(initialDownscaledCaps && !run.downscaledBlueprintBatchCaps
        ? { downscaledBlueprintBatchCaps: initialDownscaledCaps }
        : {}),
    }
    const isPending = (chapter: ImportRunChapterSnapshot) => uncommitted(chapter) && needsBlueprint(chapter)
    let after = 0
    let page = await this.dependencies.listChapters(run.id, after, IMPORT_CHAPTER_PAGE_SIZE)
    let firstPagePending = page.filter(isPending)
    while (page.length > 0 && firstPagePending.length === 0) {
      stopIfCancelled(context, run.locale)
      if (page.length < IMPORT_CHAPTER_PAGE_SIZE) {
        page = []
        break
      }
      const nextAfter = page.at(-1)!.number
      if (nextAfter <= after) {
        page = []
        break
      }
      after = nextAfter
      page = await this.dependencies.listChapters(run.id, after, IMPORT_CHAPTER_PAGE_SIZE)
      firstPagePending = page.filter(isPending)
    }
    const displayLocale = errorLocaleForRun(run.locale, this.dependencies.interfaceLocale)
    let remainingPendingNumbers = firstPagePending.map(chapter => chapter.number)
    let contiguousPending = firstPagePending.length > 0
    let lastPendingNumber = firstPagePending[0]?.number ?? 0
    for (let index = 1; index < firstPagePending.length; index += 1) {
      const chapterNumber = firstPagePending[index]!.number
      if (chapterNumber !== lastPendingNumber + 1) {
        contiguousPending = false
      }
      lastPendingNumber = chapterNumber
    }
    if (page.length === IMPORT_CHAPTER_PAGE_SIZE) {
      let scanAfter = page.at(-1)!.number
      let scanPage = await this.dependencies.listChapters(run.id, scanAfter, IMPORT_CHAPTER_PAGE_SIZE)
      while (scanPage.length > 0) {
        stopIfCancelled(context, run.locale)
        stopIfPaused(context, run.locale)
        for (const chapter of scanPage) {
          if (!isPending(chapter)) continue
          remainingPendingNumbers.push(chapter.number)
          if (contiguousPending && chapter.number !== lastPendingNumber + 1) {
            contiguousPending = false
          }
          lastPendingNumber = chapter.number
        }
        if (scanPage.length < IMPORT_CHAPTER_PAGE_SIZE) break
        const nextAfter = scanPage.at(-1)!.number
        if (nextAfter <= scanAfter) break
        scanAfter = nextAfter
        scanPage = await this.dependencies.listChapters(run.id, scanAfter, IMPORT_CHAPTER_PAGE_SIZE)
      }
    }
    if (page.length > 0 && this.dependencies.prepareBlueprintPlanning) {
      await this.dependencies.prepareBlueprintPlanning(
        runWithInitialLedger,
        contiguousPending ? firstPagePending[0]!.number : undefined,
      )
    }
    const resolvedInitialCap = page.length > 0
      ? this.dependencies.resolveInitialBlueprintBatchCap?.(runWithInitialLedger)
      : undefined
    let adaptiveMaxBatchSize = typeof resolvedInitialCap === 'number'
      && Number.isSafeInteger(resolvedInitialCap)
      && resolvedInitialCap >= 1
      ? Math.min(IMPORT_BLUEPRINT_BATCH_SIZE, resolvedInitialCap)
      : IMPORT_BLUEPRINT_BATCH_SIZE
    const planSegment = (
      segment: ImportRunChapterSnapshot[],
      priorPlannedChapterNumbers: readonly number[],
      onlyFirstBatch = false,
    ) => (
      this.dependencies.planBlueprintBatches
        ? this.dependencies.planBlueprintBatches(
            segment,
            priorPlannedChapterNumbers,
            adaptiveMaxBatchSize,
            onlyFirstBatch ? { onlyFirstBatch: true } : undefined,
          )
        : splitContiguousBatches(segment, adaptiveMaxBatchSize)
    )
    if (this.dependencies.planBlueprintBatches && page.length > 0) {
      const preflightPriorPlanned: number[] = []
      planPendingBlueprintBatches(
        firstPagePending,
        { splitBatches, activeBatchId, planSegment, priorPlannedChapterNumbers: preflightPriorPlanned },
      )
      for (const chapter of firstPagePending) preflightPriorPlanned.push(chapter.number)
      if (page.length === IMPORT_CHAPTER_PAGE_SIZE) {
        let preflightAfter = page.at(-1)!.number
        let preflightPage = await this.dependencies.listChapters(run.id, preflightAfter, IMPORT_CHAPTER_PAGE_SIZE)
        while (preflightPage.length > 0) {
          stopIfCancelled(context, run.locale)
          stopIfPaused(context, run.locale)
          const pendingPreflight = preflightPage.filter(isPending)
          planPendingBlueprintBatches(
            pendingPreflight,
            { splitBatches, activeBatchId, planSegment, priorPlannedChapterNumbers: preflightPriorPlanned },
          )
          for (const chapter of pendingPreflight) preflightPriorPlanned.push(chapter.number)
          if (preflightPage.length < IMPORT_CHAPTER_PAGE_SIZE) break
          const nextPreflightAfter = preflightPage.at(-1)!.number
          if (nextPreflightAfter <= preflightAfter) break
          preflightAfter = nextPreflightAfter
          preflightPage = await this.dependencies.listChapters(run.id, preflightAfter, IMPORT_CHAPTER_PAGE_SIZE)
        }
      }
    }
    let recentlyDownscaled = false
    try {
      while (page.length > 0) {
        let remainingInPage = page.filter(isPending)
        const trackedPending = new Set(remainingPendingNumbers)
        let mergedPending = false
        for (const chapter of remainingInPage) {
          if (!trackedPending.has(chapter.number)) {
            remainingPendingNumbers.push(chapter.number)
            trackedPending.add(chapter.number)
            mergedPending = true
          }
        }
        if (mergedPending) remainingPendingNumbers.sort((left, right) => left - right)
        while (remainingInPage.length > 0) {
          stopIfCancelled(context, run.locale)
          stopIfPaused(context, run.locale)
          const cuts = blueprintSegmentCuts(splitBatches, activeBatchId)
          const firstSegment = nextPendingBlueprintSegment(remainingInPage, cuts)
          let batch: ImportRunChapterSnapshot[]
          if (activeBatchId && createImportRunChapterBatchCheckpointId(firstSegment) === activeBatchId) {
            batch = firstSegment
          } else {
            const candidate = firstSegment.slice(0, adaptiveMaxBatchSize)
            const planned = planSegment(candidate, [], true)
            batch = planned[0] && planned[0].length > 0 ? planned[0] : candidate
          }
          const checkpoint = createImportRunChapterBatchCheckpointId(batch)
          const remainingCalls = countBlueprintRemainingCalls(
            remainingPendingNumbers,
            adaptiveMaxBatchSize,
            splitBatches,
            activeBatchId,
          )
          callbacks.setActivityText?.(formatBlueprintBatchActivityText(
            displayLocale,
            batch,
            adaptiveMaxBatchSize,
            remainingCalls,
            recentlyDownscaled,
          ))
          try {
            const result = await this.executeDurableEffect(
              run,
              execution,
              'blueprints',
              checkpoint,
              `blueprints:${checkpoint}`,
              'chapter-blueprint-range',
              commit => this.dependencies.inferBlueprints(batch, checkpoint, run, commit),
            )
            run = result.run
            execution.current = result.execution
            recentlyDownscaled = false
            if (checkpoint === activeBatchId) activeBatchId = undefined
            const committedNumbers = new Set(batch.map(item => item.number))
            remainingInPage = remainingInPage.filter(item => !committedNumbers.has(item.number))
            remainingPendingNumbers = remainingPendingNumbers.filter(number => !committedNumbers.has(number))
            visited += batch.length
            callbacks.setProgress(Math.min(99, Math.round((visited / run.totalChapters) * 100)))
            stopIfCancelled(context, run.locale)
            if (remainingPendingNumbers.length > 0) {
              stopIfPaused(context, run.locale)
            }
          } catch (error) {
            if (
              isImportBlueprintBatchSplitRequestedError(error)
              && batch.length > 1
              && error.splitAt > 0
              && error.splitAt < batch.length
            ) {
              stopIfCancelled(context, run.locale)
              splitBatches.set(checkpoint, error.splitAt)
              adaptiveMaxBatchSize = Math.min(
                adaptiveMaxBatchSize,
                deriveBlueprintSplitBatchCap(batch.length, error.splitAt),
              )
              if (checkpoint === activeBatchId) activeBatchId = undefined
              recentlyDownscaled = true
              const nextCalls = countBlueprintRemainingCalls(
                remainingPendingNumbers,
                adaptiveMaxBatchSize,
                splitBatches,
                activeBatchId,
              )
              callbacks.setActivityText?.(formatBlueprintDownscaleActivityText(
                displayLocale,
                adaptiveMaxBatchSize,
                nextCalls,
              ))
              callbacks.log(formatBlueprintDownscaleLog(
                run.locale,
                adaptiveMaxBatchSize,
                nextCalls,
              ))
              stopIfPaused(context, run.locale)
              continue
            }
            throw error
          }
        }
        const nextAfter = page.at(-1)!.number
        if (nextAfter <= after) break
        after = nextAfter
        page = await this.dependencies.listChapters(run.id, after, IMPORT_CHAPTER_PAGE_SIZE)
      }
    } finally {
      callbacks.setActivityText?.(undefined)
    }
    execution.current = await this.dependencies.renewExecution(run.id, execution.current)
    stopIfCancelled(context, run.locale)
    await this.advanceStageAndPauseIfRequested(run, 'blueprints', stageTracker, execution, context, callbacks)
  }

  private async executeAuthorCommit(
    initialRun: ImportRunSnapshot,
    execution: ImportRunExecutionState,
    context: ImportRunExecutionContext,
    callbacks: StepCallbacks,
    stageTracker: { current: ImportRunStage },
  ): Promise<void> {
    let run = initialRun
    if (!run.completedBatches['author-commit']?.includes('done')) {
      stopIfCancelled(context, run.locale)
      stopIfPaused(context, run.locale)
      const commitAuthorManuscript = requiredDependency(
        this.dependencies.commitAuthorManuscript,
        'commitAuthorManuscript',
      )
      const committed = await this.executeDurableEffect(
        run,
        execution,
        'author-commit',
        'done',
        'author-finalized-batch',
        'author-finalized-batch',
        commit => commitAuthorManuscript(run, commit),
      )
      run = committed.run
      execution.current = committed.execution
    }
    callbacks.setProgress(100)
    stopIfCancelled(context, run.locale)
    execution.current = await this.dependencies.renewExecution(run.id, execution.current)
    stopIfCancelled(context, run.locale)
    await this.advanceStageAndPauseIfRequested(run, 'author-commit', stageTracker, execution, context, callbacks)
  }

  private async executeAuthorProjection(
    initialRun: ImportRunSnapshot,
    execution: ImportRunExecutionState,
    context: ImportRunExecutionContext,
    callbacks: StepCallbacks,
    stage: 'author-publish' | 'author-postprocess',
    stageTracker: { current: ImportRunStage },
  ): Promise<void> {
    let run = initialRun
    const getReceipt = requiredDependency(
      this.dependencies.getAuthorCommitReceipt,
      'getAuthorCommitReceipt',
    )
    const projectChapter = stage === 'author-publish'
      ? requiredDependency(this.dependencies.publishAuthorChapter, 'publishAuthorChapter')
      : requiredDependency(this.dependencies.postprocessAuthorChapter, 'postprocessAuthorChapter')
    const receipt = await getReceipt(run.id)
    if (!receipt) {
      throw importRecordError(
        this.dependencies.interfaceLocale,
        'error.importRecordAuthorUnreadable',
      )
    }
    const draftsByChapter = new Map(receipt.drafts.map(draft => [draft.chapterNumber, draft]))
    let after = 0
    let visited = 0
    let page = await this.dependencies.listChapters(run.id, after, IMPORT_CHAPTER_PAGE_SIZE)
    while (page.length > 0) {
      for (const chapter of page) {
        const checkpoint = `chapter:${chapter.number}`
        if (!run.completedBatches[stage]?.includes(checkpoint)) {
          stopIfCancelled(context, run.locale)
          stopIfPaused(context, run.locale)
          const draft = draftsByChapter.get(chapter.number)
          if (!draft) {
            throw importRecordError(
              this.dependencies.interfaceLocale,
              'error.importRecordAuthorChapterMissing', { number: chapter.number },
            )
          }
          execution.current = await this.dependencies.renewExecution(run.id, execution.current)
          if (await this.dependencies.isAuthorDraftReplaced(draft)) {
            callbacks.log(localize(
              run.locale,
              `第 ${chapter.number} 章已重新定稿，跳过导入稿`,
              `Chapter ${chapter.number} was refinalized; skipping the imported draft`,
            ))
          } else {
            await this.withLeaseHeartbeat(
              run,
              execution,
              () => projectChapter(chapter, draft, run),
            )
          }
          execution.current = await this.dependencies.renewExecution(run.id, execution.current)
          const completed = await this.dependencies.completeBatch(
            run.id,
            stage,
            checkpoint,
            execution.current,
          )
          run = completed.run
        }
        visited += 1
        callbacks.setProgress(Math.min(99, Math.round((visited / run.totalChapters) * 100)))
        stopIfCancelled(context, run.locale)
        if (visited < run.totalChapters) {
          stopIfPaused(context, run.locale)
        }
      }
      const nextAfter = page.at(-1)!.number
      if (nextAfter <= after) break
      after = nextAfter
      page = await this.dependencies.listChapters(run.id, after, IMPORT_CHAPTER_PAGE_SIZE)
    }
    execution.current = await this.dependencies.renewExecution(run.id, execution.current)
    stopIfCancelled(context, run.locale)
    await this.advanceStageAndPauseIfRequested(run, stage, stageTracker, execution, context, callbacks)
  }

  private async executeRefresh(run: ImportRunSnapshot, execution: ImportRunExecutionState, context: ImportRunExecutionContext, callbacks: StepCallbacks) {
    if (!run.completedBatches.refresh?.includes('done')) {
      stopIfCancelled(context, run.locale)
      await this.withLeaseHeartbeat(run, execution, () => this.dependencies.refresh(run))
      execution.current = await this.dependencies.renewExecution(run.id, execution.current)
      await this.dependencies.completeBatch(run.id, 'refresh', 'done', execution.current)
    }
    callbacks.setProgress(100)
    stopIfCancelled(context, run.locale)
    execution.current = await this.dependencies.renewExecution(run.id, execution.current)
    stopIfCancelled(context, run.locale)
    await this.dependencies.complete(run.id, execution.current)
  }
}
