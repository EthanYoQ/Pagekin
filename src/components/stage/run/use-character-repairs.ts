import { useEffect, useState } from 'react'
import type { LocalizedText } from '../../../i18n/core'
import { failureText, reasonOf } from '../../../i18n/app-errors'
import { runFinalizationGeneration } from '../../../services/finalization-generation'
import { ipc } from '../../../services/ipc-client'
import { isCharacterRepairRunningForSession, recordCharacterFailedRepair, setActiveCharacterRepairSession, whitelistedCharacterValidationCode } from '../../../services/workflows/character-repair-diagnostics'
import { getChapterFinalizeScope } from '../../../services/workflows/workflow-utils'
import { globalEventBus } from '../../../shared/event-bus'
import type { FinalizedCharacterRepairKind, FinalizedCharacterRepairRecord } from '../../../shared/finalization-character-repair'
import { describeFinalizationRefreshError, finalizationStepErrorCode } from '../../../shared/finalization-step-error'
import type { FinalizedCharacterValidationErrorCode } from '../../../shared/finalized-continuity'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import { availableGenerationModelId, routeStageModel } from '../../../shared/model-stage-routing'
import { pluralEn } from '../../../shared/plural-en'
import { projectSessionContextFromProject, sameProjectPathKey, sameProjectSessionContext } from '../../../shared/project-session-context'
import { useLLMStore } from '../../../stores/llm-store'
import { activeInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore, type WorkflowRun } from '../../../stores/workflow-store'
import { captureProjectSession, isProjectSessionCurrent } from '../../project-session-gate'
import { toast } from '../../ui/Toast'

export { isCharacterRepairRunningForSession }

const REPAIR_BATCH_CIRCUIT_BREAKER_THRESHOLD = 3
const ACTIVE_WORKFLOW_STATUSES = new Set<WorkflowRun['status']>(['running', 'waiting', 'paused', 'cancelling'])

export function hasRunningProjectWorkflow(activeRuns: readonly WorkflowRun[], projectPath: string | undefined): boolean {
  return Boolean(projectPath && activeRuns.some(run => sameProjectPathKey(run.projectPath, projectPath) && ACTIVE_WORKFLOW_STATUSES.has(run.status)))
}

export interface CharacterRepairProgress { readonly completed: number; readonly total: number; readonly currentChapter: number | null }

export interface CharacterRepairsState {
  readonly records: readonly FinalizedCharacterRepairRecord[]
  readonly loading: boolean; readonly loadError: boolean; readonly batchRunning: boolean; readonly batchHandling: boolean
  readonly pauseRequested: boolean; readonly activeFinalizationId: string | null; readonly handlingFinalizationId: string | null
  readonly progress: CharacterRepairProgress | null; readonly selectedModelId: string
  readonly setSelectedModelId: (modelId: string) => void; readonly repairAll: () => Promise<void>; readonly requestPause: () => void
  readonly repairOne: (record: FinalizedCharacterRepairRecord) => Promise<void>
  readonly markHandled: (record: FinalizedCharacterRepairRecord) => Promise<void>
  readonly markAllHandled: () => Promise<void>; readonly reload: () => Promise<void>
}

interface StoreState {
  sessionKey: string | null; session: ProjectSessionContext | null; records: readonly FinalizedCharacterRepairRecord[]
  loading: boolean; loadError: boolean; batchRunning: boolean; batchHandling: boolean; pauseRequested: boolean
  activeFinalizationId: string | null; handlingFinalizationId: string | null; progress: CharacterRepairProgress | null
  selectedModelId: string; activeOpToken: number | null
}

const EMPTY_STATE: StoreState = {
  sessionKey: null, session: null, records: [], loading: false, loadError: false, batchRunning: false,
  batchHandling: false, pauseRequested: false, activeFinalizationId: null, handlingFinalizationId: null,
  progress: null, selectedModelId: '', activeOpToken: null,
}

let state: StoreState = { ...EMPTY_STATE }
let requestSeq = 0
let nextOpToken = 0
let stopWatchers: (() => void) | null = null
const listeners = new Set<() => void>()

const emit = () => { for (const listener of listeners) listener() }
const isBusy = () => state.batchRunning || state.batchHandling || state.activeFinalizationId !== null || state.handlingFinalizationId !== null
const syncActiveRepairLock = () => setActiveCharacterRepairSession(isBusy() ? state.session : null)
const updateState = (patch: Partial<StoreState>) => { state = { ...state, ...patch }; syncActiveRepairLock(); emit() }
const sessionKeyOf = (session: ProjectSessionContext | null) => session ? `${session.projectId}:${session.leaseId}:${session.projectPath}` : null
const sortRepairs = (records: readonly FinalizedCharacterRepairRecord[]) => [...records].sort((l, r) => l.chapterNumber - r.chapterNumber || l.finalizationId.localeCompare(r.finalizationId, 'en-US'))
const ownsOp = (key: string | null, token: number) => state.sessionKey === key && state.activeOpToken === token
const stepSyncFailCopy = (n: number, text: LocalizedText) => text(`第 ${n} 章步骤状态同步失败，请重试`, `Chapter ${n} step status failed to sync; retry.`, `第${n}章のステップ同期に失敗しました。再試行してください`)

function emitRepairUpdated(session: ProjectSessionContext, chapterNumber: number): void {
  globalEventBus.emit('REFRESH_RESOURCE', { resources: ['characterCards'], projectPath: session.projectPath, projectSession: session })
  globalEventBus.emit('POST_PROCESS_UPDATED', { projectPath: session.projectPath, projectSession: session, scope: getChapterFinalizeScope(chapterNumber) })
}

async function fetchRepairs(session: ProjectSessionContext): Promise<readonly FinalizedCharacterRepairRecord[] | null> {
  const key = sessionKeyOf(session)
  const seq = ++requestSeq
  try {
    const list = await ipc.invokeWithProjectSession(session, 'finalization:character-repairs-list')
    if (seq !== requestSeq || state.sessionKey !== key || !isProjectSessionCurrent(session)) return null
    if (list === undefined) { updateState({ loading: false, loadError: false }); return state.records }
    if (!Array.isArray(list)) { updateState({ loading: false, loadError: true }); return null }
    const next = sortRepairs(list)
    updateState({ records: next, loading: false, loadError: false })
    return next
  } catch {
    if (seq === requestSeq && state.sessionKey === key) updateState({ loading: false, loadError: true })
    return null
  }
}

function attachWatchers(session: ProjectSessionContext): () => void {
  const same = (c: ProjectSessionContext | undefined) => Boolean(c && sameProjectSessionContext(c, session))
  const refresh = () => { void fetchRepairs(session) }
  const stops = [
    globalEventBus.on('REFRESH_RESOURCE', ({ projectSession, resources }) => {
      if (same(projectSession) && (resources.includes('characterCards') || resources.includes('all') || resources.includes('drafts'))) refresh()
    }),
    globalEventBus.on('POST_PROCESS_UPDATED', ({ projectSession }) => { if (same(projectSession)) refresh() }),
    globalEventBus.on('FINALIZE_COMPLETE', ({ projectSession }) => { if (same(projectSession)) refresh() }),
    globalEventBus.on('CHAPTER_DELETION_UPDATED', ({ projectSession }) => { if (same(projectSession)) refresh() }),
    globalEventBus.on('WORKFLOW_COMPLETE', ({ projectSession }) => { if (same(projectSession)) refresh() }),
  ]
  return () => { for (const stop of stops) stop() }
}

function resetStore(): void {
  stopWatchers?.(); stopWatchers = null; requestSeq += 1; state = { ...EMPTY_STATE }; syncActiveRepairLock()
}

function activateSession(session: ProjectSessionContext | null): void {
  const nextKey = sessionKeyOf(session)
  if (state.sessionKey === nextKey) return
  stopWatchers?.(); stopWatchers = null; requestSeq += 1
  if (!session || !nextKey) { state = { ...EMPTY_STATE }; syncActiveRepairLock(); emit(); return }
  state = { ...EMPTY_STATE, sessionKey: nextKey, session, loading: true }
  syncActiveRepairLock(); stopWatchers = attachWatchers(session); emit()
  void fetchRepairs(session)
}

function resolveRepairModelId(overrideModelId: string): string {
  const llm = useLLMStore.getState()
  const resolved = availableGenerationModelId(llm.models, overrideModelId) ?? routeStageModel('finalization', llm).modelId
  if (!resolved) throw new Error('GENERATION_MODEL_REQUIRED')
  return resolved
}

function repairFailureCopy(error: unknown): string {
  const localeStore = useLocaleStore.getState()
  const raw = error instanceof Error ? error.message : String(error)
  return describeFinalizationRefreshError(finalizationStepErrorCode(raw) ?? raw, localeStore.text)
    ?? failureText(activeInterfaceLocale(localeStore), reasonOf(error))
}

function beginOp(patch: Partial<StoreState>): { session: ProjectSessionContext; key: string; opToken: number; text: LocalizedText } | null {
  if (isBusy()) return null
  const session = captureProjectSession(useProjectStore.getState().currentProject)
  if (!session) return null
  const text = useLocaleStore.getState().text
  if (hasRunningProjectWorkflow(useWorkflowStore.getState().activeRuns, session.projectPath)) {
    toast.info(text('当前有正在进行的任务，完成后即可补修', 'Another task is running; repair is available once it finishes.', '実行中のタスクがあります。完了後に補修できます'))
    return null
  }
  const key = sessionKeyOf(session)!
  const opToken = ++nextOpToken
  updateState({ ...patch, activeOpToken: opToken })
  return { session, key, opToken, text }
}

function releaseOp(key: string | null, opToken: number): void {
  if (!ownsOp(key, opToken)) return
  updateState({ batchRunning: false, batchHandling: false, pauseRequested: false, activeFinalizationId: null, handlingFinalizationId: null, progress: null, activeOpToken: null })
  if (listeners.size === 0) resetStore()
}

type PostProcessStepSyncResult = 'synced' | 'failed' | 'stale-session'

async function markPostProcessCharacterStepOkIfFailed(session: ProjectSessionContext, chapterNumber: number): Promise<PostProcessStepSyncResult> {
  try {
    const latestRun = await ipc.invokeWithProjectSession(session, 'db:post-process-get-latest-run', 'chapter_finalize', String(chapterNumber), session.projectPath)
    if (!isProjectSessionCurrent(session)) return 'stale-session'
    if (!latestRun) return 'synced'
    const steps = await ipc.invokeWithProjectSession(session, 'db:post-process-get-steps', latestRun.id, session.projectPath)
    if (!isProjectSessionCurrent(session)) return 'stale-session'
    if (!Array.isArray(steps)) return 'failed'
    const cardStep = steps.find(step => step.stepKey === 'character_cards')
    if (!cardStep || cardStep.ok) return 'synced'
    const res = await ipc.invokeWithProjectSession(session, 'db:post-process-mark-step-ok', latestRun.id, 'character_cards', session.projectPath)
    if (!isProjectSessionCurrent(session)) return 'stale-session'
    return res?.success ? 'synced' : 'failed'
  } catch {
    return isProjectSessionCurrent(session) ? 'failed' : 'stale-session'
  }
}

type ChapterRepairOutcome =
  | { kind: 'repaired'; stepSynced: boolean } | { kind: 'partial'; failedCount: number; stepSynced: boolean }
  | { kind: 'stale-source' | 'stale-session' } | { kind: 'validation-failed'; code: FinalizedCharacterValidationErrorCode; summary: string }

async function executeChapterRepair(record: FinalizedCharacterRepairRecord, session: ProjectSessionContext, overrideModelId: string, text: LocalizedText): Promise<ChapterRepairOutcome> {
  const sourceRead = await ipc.invokeWithProjectSession(session, 'db:continuity-read-source', record.draftId, session.projectPath)
  if (!isProjectSessionCurrent(session)) return { kind: 'stale-session' }
  if (!sourceRead || sourceRead.status !== 'valid' || sourceRead.snapshot.source.finalizationId !== record.finalizationId) {
    await fetchRepairs(session)
    return isProjectSessionCurrent(session) ? { kind: 'stale-source' } : { kind: 'stale-session' }
  }
  const finalizedSource = sourceRead.snapshot.source
  let effect: Awaited<ReturnType<typeof runFinalizationGeneration>>
  try {
    effect = await runFinalizationGeneration({
      session, slot: { source: finalizedSource, stepKey: 'character_cards' },
      modelId: () => resolveRepairModelId(overrideModelId), refreshMode: true, allowPartialCommit: true,
      cancelled: () => !isProjectSessionCurrent(session),
    })
  } catch (error) {
    if (!isProjectSessionCurrent(session)) return { kind: 'stale-session' }
    const validationCode = whitelistedCharacterValidationCode(error)
    if (!validationCode) throw error
    const details = await recordCharacterFailedRepair(session, finalizedSource, record.chapterTitle, validationCode, text, record)
    if (!isProjectSessionCurrent(session)) return { kind: 'stale-session' }
    emitRepairUpdated(session, record.chapterNumber)
    await fetchRepairs(session)
    if (!isProjectSessionCurrent(session)) return { kind: 'stale-session' }
    return { kind: 'validation-failed', code: validationCode, summary: details.summary }
  }
  if (!isProjectSessionCurrent(session)) return { kind: 'stale-session' }
  const stepSync = await markPostProcessCharacterStepOkIfFailed(session, record.chapterNumber)
  if (stepSync === 'stale-session' || !isProjectSessionCurrent(session)) return { kind: 'stale-session' }
  emitRepairUpdated(session, record.chapterNumber)
  await fetchRepairs(session)
  if (!isProjectSessionCurrent(session)) return { kind: 'stale-session' }
  const stepSynced = stepSync === 'synced'
  return effect.stepKey === 'character_cards' && effect.partialRepair
    ? { kind: 'partial', failedCount: effect.partialRepair.failedCount, stepSynced }
    : { kind: 'repaired', stepSynced }
}

const setSelectedModelId = (modelId: string) => updateState({ selectedModelId: modelId })
const requestPause = () => { if (state.batchRunning && !state.pauseRequested) updateState({ pauseRequested: true }) }

async function repairOne(record: FinalizedCharacterRepairRecord): Promise<void> {
  const overrideModelId = state.selectedModelId
  const op = beginOp({ activeFinalizationId: record.finalizationId })
  if (!op) return
  try {
    const outcome = await executeChapterRepair(record, op.session, overrideModelId, op.text)
    if (outcome.kind === 'stale-session' || !isProjectSessionCurrent(op.session)) return
    if (outcome.kind === 'repaired') {
      if (outcome.stepSynced) toast.success(op.text(`第 ${record.chapterNumber} 章角色状态已补修`, `Chapter ${record.chapterNumber} character states repaired`, `第${record.chapterNumber}章の人物状態を補修しました`))
      else toast.error(stepSyncFailCopy(record.chapterNumber, op.text))
    } else if (outcome.kind === 'partial') {
      const c = outcome.failedCount
      if (outcome.stepSynced) toast.info(op.text(`第 ${record.chapterNumber} 章已保存有效更新，仍有 ${c} 项待补修`, `Chapter ${record.chapterNumber} kept valid updates; ${c} ${pluralEn(c, 'item')} left`, `第${record.chapterNumber}章の有効な更新を反映しました。残り${c}件です`))
      else toast.error(stepSyncFailCopy(record.chapterNumber, op.text))
    } else if (outcome.kind === 'validation-failed') {
      toast.error(op.text(`第 ${record.chapterNumber} 章补修失败：${outcome.summary}`, `Chapter ${record.chapterNumber} repair failed: ${outcome.summary}`, `第${record.chapterNumber}章の補修に失敗：${outcome.summary}`))
    } else {
      toast.info(op.text(`第 ${record.chapterNumber} 章定稿已变更，已刷新待修清单`, `Chapter ${record.chapterNumber} changed; repair list refreshed`, `第${record.chapterNumber}章の定稿が更新されたため、一覧を更新しました`))
    }
  } catch (error) {
    if (isProjectSessionCurrent(op.session)) { toast.error(repairFailureCopy(error)); await fetchRepairs(op.session) }
  } finally { releaseOp(op.key, op.opToken) }
}

async function repairAll(): Promise<void> {
  const queue = sortRepairs(state.records)
  if (queue.length === 0) return
  const overrideModelId = state.selectedModelId
  const op = beginOp({ batchRunning: true, pauseRequested: false, progress: { completed: 0, total: queue.length, currentChapter: queue[0]!.chapterNumber } })
  if (!op) return
  let completed = 0, consecutiveFailures = 0, stepSyncFailures = 0, stoppedEarly = false
  const validationFailures: Array<{ chapterNumber: number; summary: string }> = []
  try {
    for (const record of queue) {
      if (!ownsOp(op.key, op.opToken) || state.pauseRequested || !isProjectSessionCurrent(op.session)) break
      if (hasRunningProjectWorkflow(useWorkflowStore.getState().activeRuns, op.session.projectPath)) {
        toast.info(op.text('检测到其他任务开始，已暂停补修', 'Another task started; repair paused.', '別のタスクが開始されたため補修を一時停止しました'))
        stoppedEarly = true; break
      }
      updateState({ activeFinalizationId: record.finalizationId, progress: { completed, total: queue.length, currentChapter: record.chapterNumber } })
      try {
        const outcome = await executeChapterRepair(record, op.session, overrideModelId, op.text)
        if (outcome.kind === 'stale-session' || !ownsOp(op.key, op.opToken) || !isProjectSessionCurrent(op.session)) break
        if (outcome.kind === 'validation-failed') {
          consecutiveFailures += 1; validationFailures.push({ chapterNumber: record.chapterNumber, summary: outcome.summary })
          if (consecutiveFailures >= REPAIR_BATCH_CIRCUIT_BREAKER_THRESHOLD) {
            toast.warning(op.text('连续 3 章补修失败，已暂停，建议换模型再继续', 'Stopped after 3 consecutive failures. Try another model.', '3章連続で失敗したため一時停止しました。別モデルをお試しください'))
            stoppedEarly = true; break
          }
        } else {
          consecutiveFailures = 0
          if ((outcome.kind === 'repaired' || outcome.kind === 'partial') && !outcome.stepSynced) stepSyncFailures += 1
        }
      } catch (error) {
        if (!isProjectSessionCurrent(op.session) || !ownsOp(op.key, op.opToken)) break
        toast.error(repairFailureCopy(error)); stoppedEarly = true; await fetchRepairs(op.session); break
      }
      completed += 1
      if (ownsOp(op.key, op.opToken)) updateState({ progress: { completed, total: queue.length, currentChapter: record.chapterNumber } })
    }
    if (!isProjectSessionCurrent(op.session) || !ownsOp(op.key, op.opToken)) return
    const remainingList = await fetchRepairs(op.session)
    if (!isProjectSessionCurrent(op.session) || !ownsOp(op.key, op.opToken)) return
    if (stoppedEarly) return
    if (remainingList === null) {
      toast.error(op.text('待修清单刷新失败，请重新加载确认', 'Could not refresh the repair list. Reload to verify.', '補修一覧の更新に失敗しました。再読み込みして確認してください'))
      return
    }
    const remaining = remainingList.length
    if (stepSyncFailures > 0) toast.error(op.text(`有 ${stepSyncFailures} 章步骤状态同步失败，请重试`, `${stepSyncFailures} ${pluralEn(stepSyncFailures, 'chapter')} failed to sync step status; retry.`, `${stepSyncFailures}章のステップ同期に失敗しました。再試行してください`))
    else if (state.pauseRequested) toast.info(op.text(`已暂停补修，仍有 ${remaining} 章待补修`, `Repair paused; ${remaining} ${pluralEn(remaining, 'chapter')} left`, `補修を一時停止しました。残り${remaining}章です`))
    else if (validationFailures.length > 0) {
      const chapters = validationFailures.map(item => item.chapterNumber).join(op.text('、', ', ', '、'))
      toast.warning(op.text(`第 ${chapters} 章补修失败：${validationFailures[0]!.summary}`, `Repair failed for Ch. ${chapters}: ${validationFailures[0]!.summary}`, `第${chapters}章の補修に失敗：${validationFailures[0]!.summary}`))
    } else if (remaining === 0) toast.success(op.text('全部待修章节已补修完成', 'All character repairs are complete', '未補修の章をすべて補修しました'))
    else toast.info(op.text(`本次补修结束，仍有 ${remaining} 章待补修`, `Repair finished; ${remaining} ${pluralEn(remaining, 'chapter')} still pending`, `補修が終了しました。残り${remaining}章です`))
  } finally { releaseOp(op.key, op.opToken) }
}

async function markHandled(record: FinalizedCharacterRepairRecord): Promise<void> {
  const op = beginOp({ handlingFinalizationId: record.finalizationId })
  if (!op) return
  try {
    const stepSync = await markPostProcessCharacterStepOkIfFailed(op.session, record.chapterNumber)
    if (stepSync === 'stale-session' || !isProjectSessionCurrent(op.session)) return
    if (stepSync === 'failed') { toast.error(stepSyncFailCopy(record.chapterNumber, op.text)); return }
    await ipc.invokeWithProjectSession(op.session, 'finalization:character-repairs-mark-handled', record.finalizationId)
    if (!isProjectSessionCurrent(op.session)) return
    emitRepairUpdated(op.session, record.chapterNumber)
    await fetchRepairs(op.session)
    if (!isProjectSessionCurrent(op.session)) return
    toast.success(op.text(`已将第 ${record.chapterNumber} 章标记为已处理`, `Marked Chapter ${record.chapterNumber} as handled`, `第${record.chapterNumber}章を処理済みにしました`))
  } catch {
    if (isProjectSessionCurrent(op.session)) toast.error(op.text('未能标记为已处理，请重试', 'Could not mark as handled. Try again.', '処理済みにできませんでした。再試行してください'))
  } finally { releaseOp(op.key, op.opToken) }
}

async function markAllHandled(): Promise<void> {
  const queue = sortRepairs(state.records)
  if (queue.length === 0) return
  const op = beginOp({ batchHandling: true })
  if (!op) return
  let marked = 0, failed = 0
  try {
    for (const record of queue) {
      if (!ownsOp(op.key, op.opToken) || !isProjectSessionCurrent(op.session)) return
      try {
        const stepSync = await markPostProcessCharacterStepOkIfFailed(op.session, record.chapterNumber)
        if (stepSync === 'stale-session' || !isProjectSessionCurrent(op.session)) return
        if (stepSync === 'failed') { failed += 1; continue }
        await ipc.invokeWithProjectSession(op.session, 'finalization:character-repairs-mark-handled', record.finalizationId)
        if (!isProjectSessionCurrent(op.session)) return
        marked += 1
        emitRepairUpdated(op.session, record.chapterNumber)
      } catch { failed += 1 }
    }
    if (!isProjectSessionCurrent(op.session) || !ownsOp(op.key, op.opToken)) return
    const refreshed = await fetchRepairs(op.session)
    if (!isProjectSessionCurrent(op.session) || !ownsOp(op.key, op.opToken)) return
    if (failed > 0 || refreshed === null) toast.error(op.text('部分章节未能完成处理，请重试', 'Some chapters could not be marked handled. Try again.', '一部の章を処理済みにできませんでした。再試行してください'))
    else toast.success(op.text(`已将 ${marked} 章全部标记为已处理`, `Marked all ${marked} ${pluralEn(marked, 'chapter')} as handled`, `${marked}章すべてを処理済みにしました`))
  } finally { releaseOp(op.key, op.opToken) }
}

async function reload(): Promise<void> {
  const session = captureProjectSession(useProjectStore.getState().currentProject)
  if (session) await fetchRepairs(session)
}

export function refreshCharacterRepairs(): void {
  const session = projectSessionContextFromProject(useProjectStore.getState().currentProject)
  if (session && state.sessionKey === sessionKeyOf(session)) void fetchRepairs(session)
}

export function repairKindLabel(kind: FinalizedCharacterRepairKind, text: LocalizedText): string {
  if (kind === 'partial') return text('部分完成 · 有待修项', 'Partially complete · Needs repair', '一部完了・要補修')
  if (kind === 'chapter-failed') return text('整章失败待补修', 'Chapter failed · Needs repair', '章全体が失敗・要補修')
  return text('已熔断跳过待补修', 'Skipped after circuit break · Needs repair', '自動一時停止でスキップ・要補修')
}

export function formatRepairDiagnostics(record: FinalizedCharacterRepairRecord, text: LocalizedText): string {
  const titleSuffix = record.chapterTitle.trim() ? ` (${record.chapterTitle.trim()})` : ''
  const lines = [
    `${text('章节', 'Chapter', '章')}: ${text(`第 ${record.chapterNumber} 章`, `Chapter ${record.chapterNumber}`, `第${record.chapterNumber}章`)}${titleSuffix}`,
    `${text('状态', 'Kind', '状態')}: ${record.kind}`,
    `${text('错误码', 'Failure code', 'エラーコード')}: ${record.failureCode}`,
    `${text('摘要', 'Summary', '概要')}: ${record.summary}`,
  ]
  if (record.failedItems.length > 0) {
    lines.push(`${text('失败明细', 'Failed items', '失敗明細')}:`)
    for (const item of record.failedItems) lines.push(`- ${item.characterName}${item.field ? ` [${item.field}]` : ''} (${item.code}): ${item.reason}`)
  }
  if (record.rawExcerpt) lines.push(`${text('模型原始返回摘录', 'Raw model excerpt', 'モデルの応答抜粋')}:`, record.rawExcerpt)
  return lines.join('\n')
}

export async function copyRepairDiagnostics(record: FinalizedCharacterRepairRecord, text: LocalizedText): Promise<void> {
  try {
    await navigator.clipboard.writeText(formatRepairDiagnostics(record, text))
    toast.success(text('已复制诊断信息', 'Diagnostics copied', '診断情報をコピーしました'))
  } catch {
    toast.error(text('无法复制诊断信息', 'Could not copy diagnostics', '診断情報をコピーできませんでした'))
  }
}

export function useCharacterRepairs(): CharacterRepairsState {
  const projectId = useProjectStore(s => s.currentProject?.id)
  const leaseId = useProjectStore(s => s.currentProject?.sessionLease)
  const projectPath = useProjectStore(s => s.currentProject?.path)
  const [, setTick] = useState(0)

  useEffect(() => {
    const listener = () => setTick(value => value + 1)
    listeners.add(listener)
    const session = projectId && leaseId && projectPath ? Object.freeze({ projectId, leaseId, projectPath }) : null
    activateSession(session)
    return () => { listeners.delete(listener); if (listeners.size === 0 && !isBusy()) resetStore() }
  }, [projectId, leaseId, projectPath])

  const currentKey = projectId && leaseId && projectPath ? `${projectId}:${leaseId}:${projectPath}` : null
  const active = currentKey !== null && state.sessionKey === currentKey ? state : EMPTY_STATE
  return {
    records: active.records, loading: active.loading, loadError: active.loadError,
    batchRunning: active.batchRunning, batchHandling: active.batchHandling,
    pauseRequested: active.pauseRequested, activeFinalizationId: active.activeFinalizationId,
    handlingFinalizationId: active.handlingFinalizationId, progress: active.progress,
    selectedModelId: active.selectedModelId, setSelectedModelId,
    repairAll, requestPause, repairOne, markHandled, markAllHandled, reload,
  }
}
