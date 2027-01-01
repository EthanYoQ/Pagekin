import { useEffect, useState } from 'react'
import type { LocalizedText } from '../../../i18n/core'
import { failureText, reasonOf } from '../../../i18n/app-errors'
import { runFinalizationGeneration } from '../../../services/finalization-generation'
import { ipc } from '../../../services/ipc-client'
import { getChapterFinalizeScope } from '../../../services/workflows/workflow-utils'
import { globalEventBus } from '../../../shared/event-bus'
import type { FinalizedCharacterRepairKind, FinalizedCharacterRepairRecord } from '../../../shared/finalization-character-repair'
import { describeFinalizationRefreshError, finalizationStepErrorCode } from '../../../shared/finalization-step-error'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import { availableGenerationModelId, routeStageModel } from '../../../shared/model-stage-routing'
import { pluralEn } from '../../../shared/plural-en'
import { projectSessionContextFromProject, sameProjectSessionContext } from '../../../shared/project-session-context'
import { useLLMStore } from '../../../stores/llm-store'
import { activeInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { captureProjectSession, isProjectSessionCurrent } from '../../project-session-gate'
import { toast } from '../../ui/Toast'

const REPAIR_BATCH_CIRCUIT_BREAKER_THRESHOLD = 3
const HARD_STOP_CODES = new Set(['GENERATION_MODEL_REQUIRED', 'GENERATION_PROVIDER_AUTH_FAILED', 'GENERATION_PROVIDER_NO_BALANCE', 'GENERATION_WORKFLOW_CANCELLED'])

export interface CharacterRepairProgress { readonly completed: number; readonly total: number; readonly currentChapter: number | null }

export interface CharacterRepairsState {
  readonly records: readonly FinalizedCharacterRepairRecord[]
  readonly loading: boolean
  readonly batchRunning: boolean
  readonly pauseRequested: boolean
  readonly activeFinalizationId: string | null
  readonly handlingFinalizationId: string | null
  readonly progress: CharacterRepairProgress | null
  readonly selectedModelId: string
  readonly setSelectedModelId: (modelId: string) => void
  readonly repairAll: () => Promise<void>
  readonly requestPause: () => void
  readonly repairOne: (record: FinalizedCharacterRepairRecord) => Promise<void>
  readonly markHandled: (record: FinalizedCharacterRepairRecord) => Promise<void>
  readonly reload: () => Promise<void>
}

interface StoreState {
  sessionKey: string | null
  session: ProjectSessionContext | null
  records: readonly FinalizedCharacterRepairRecord[]
  loading: boolean
  batchRunning: boolean
  pauseRequested: boolean
  activeFinalizationId: string | null
  handlingFinalizationId: string | null
  progress: CharacterRepairProgress | null
  selectedModelId: string
}

const EMPTY_STATE: StoreState = {
  sessionKey: null, session: null, records: [], loading: false, batchRunning: false,
  pauseRequested: false, activeFinalizationId: null, handlingFinalizationId: null, progress: null, selectedModelId: '',
}

let state: StoreState = { ...EMPTY_STATE }
let requestSeq = 0
let stopWatchers: (() => void) | null = null
const listeners = new Set<() => void>()

const emit = () => { for (const listener of listeners) listener() }
const updateState = (patch: Partial<StoreState>) => { state = { ...state, ...patch }; emit() }
const sessionKeyOf = (session: ProjectSessionContext | null) => session ? `${session.projectId}:${session.leaseId}:${session.projectPath}` : null
const sortRepairs = (records: readonly FinalizedCharacterRepairRecord[]) => [...records].sort((l, r) => l.chapterNumber - r.chapterNumber || l.finalizationId.localeCompare(r.finalizationId, 'en-US'))
const isBusy = () => state.batchRunning || state.activeFinalizationId !== null || state.handlingFinalizationId !== null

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
    const next = Array.isArray(list) ? sortRepairs(list) : []
    updateState({ records: next, loading: false })
    return next
  } catch {
    if (seq === requestSeq && state.sessionKey === key) updateState({ records: [], loading: false })
    return null
  }
}

function attachWatchers(session: ProjectSessionContext): () => void {
  const same = (candidate: ProjectSessionContext | undefined) => Boolean(candidate && sameProjectSessionContext(candidate, session))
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
  stopWatchers?.()
  stopWatchers = null
  requestSeq += 1
  state = { ...EMPTY_STATE }
}

function activateSession(session: ProjectSessionContext | null): void {
  const nextKey = sessionKeyOf(session)
  if (state.sessionKey === nextKey) return
  stopWatchers?.()
  stopWatchers = null
  requestSeq += 1
  if (!session || !nextKey) { state = { ...EMPTY_STATE }; emit(); return }
  state = { ...EMPTY_STATE, sessionKey: nextKey, session, loading: true }
  stopWatchers = attachWatchers(session)
  emit()
  void fetchRepairs(session)
}

function resolveRepairModelId(overrideModelId: string): string {
  const llm = useLLMStore.getState()
  const resolved = availableGenerationModelId(llm.models, overrideModelId) ?? routeStageModel('finalization', llm).modelId
  if (!resolved) throw new Error('GENERATION_MODEL_REQUIRED')
  return resolved
}

const errorCodeOfFailure = (error: unknown) => {
  const raw = error instanceof Error ? error.message : String(error)
  return finalizationStepErrorCode(raw) ?? raw
}

function repairFailureCopy(error: unknown): string {
  const localeStore = useLocaleStore.getState()
  return describeFinalizationRefreshError(errorCodeOfFailure(error), localeStore.text)
    ?? failureText(activeInterfaceLocale(localeStore), reasonOf(error))
}

async function markPostProcessCharacterStepOkIfFailed(session: ProjectSessionContext, chapterNumber: number): Promise<void> {
  const latestRun = await ipc.invokeWithProjectSession(session, 'db:post-process-get-latest-run', 'chapter_finalize', String(chapterNumber), session.projectPath).catch(() => null)
  if (!latestRun || !isProjectSessionCurrent(session)) return
  const steps = await ipc.invokeWithProjectSession(session, 'db:post-process-get-steps', latestRun.id, session.projectPath).catch(() => [])
  const cardStep = Array.isArray(steps) ? steps.find(step => step.stepKey === 'character_cards') : undefined
  if (cardStep && !cardStep.ok) {
    await ipc.invokeWithProjectSession(session, 'db:post-process-mark-step-ok', latestRun.id, 'character_cards', session.projectPath).catch(() => undefined)
  }
}

type ChapterRepairOutcome = { kind: 'repaired' | 'stale-source' | 'stale-session' } | { kind: 'partial'; failedCount: number }

async function executeChapterRepair(record: FinalizedCharacterRepairRecord, session: ProjectSessionContext, overrideModelId: string): Promise<ChapterRepairOutcome> {
  const sourceRead = await ipc.invokeWithProjectSession(session, 'db:continuity-read-source', record.draftId, session.projectPath)
  if (!isProjectSessionCurrent(session)) return { kind: 'stale-session' }
  if (sourceRead.status !== 'valid' || sourceRead.snapshot.source.finalizationId !== record.finalizationId) {
    await fetchRepairs(session)
    return { kind: 'stale-source' }
  }
  const effect = await runFinalizationGeneration({
    session,
    slot: { source: sourceRead.snapshot.source, stepKey: 'character_cards' },
    modelId: () => resolveRepairModelId(overrideModelId),
    refreshMode: true,
    allowPartialCommit: true,
    cancelled: () => !isProjectSessionCurrent(session),
  })
  if (!isProjectSessionCurrent(session)) return { kind: 'stale-session' }
  if (effect.stepKey === 'character_cards' && effect.partialRepair) {
    emitRepairUpdated(session, record.chapterNumber)
    await fetchRepairs(session)
    return { kind: 'partial', failedCount: effect.partialRepair.failedCount }
  }
  await markPostProcessCharacterStepOkIfFailed(session, record.chapterNumber)
  emitRepairUpdated(session, record.chapterNumber)
  await fetchRepairs(session)
  return { kind: 'repaired' }
}

const setSelectedModelId = (modelId: string) => updateState({ selectedModelId: modelId })
const requestPause = () => { if (state.batchRunning && !state.pauseRequested) updateState({ pauseRequested: true }) }

async function repairOne(record: FinalizedCharacterRepairRecord): Promise<void> {
  if (isBusy()) return
  const session = captureProjectSession(useProjectStore.getState().currentProject)
  if (!session) return
  const text = useLocaleStore.getState().text
  const overrideModelId = state.selectedModelId
  updateState({ activeFinalizationId: record.finalizationId })
  try {
    const outcome = await executeChapterRepair(record, session, overrideModelId)
    if (outcome.kind === 'stale-session') return
    if (outcome.kind === 'repaired') {
      toast.success(text(`第 ${record.chapterNumber} 章角色状态已补修`, `Chapter ${record.chapterNumber} character states repaired`, `第${record.chapterNumber}章の人物状態を補修しました`))
    } else if (outcome.kind === 'partial') {
      const count = outcome.failedCount
      toast.info(text(`第 ${record.chapterNumber} 章已保存有效更新，仍有 ${count} 项待补修`, `Chapter ${record.chapterNumber} kept valid updates; ${count} ${pluralEn(count, 'item')} left`, `第${record.chapterNumber}章の有効な更新を反映しました。残り${count}件です`))
    } else {
      toast.info(text(`第 ${record.chapterNumber} 章定稿已变更，已刷新待修清单`, `Chapter ${record.chapterNumber} changed; repair list refreshed`, `第${record.chapterNumber}章の定稿が更新されたため、一覧を更新しました`))
    }
  } catch (error) {
    if (isProjectSessionCurrent(session)) { toast.error(repairFailureCopy(error)); await fetchRepairs(session) }
  } finally {
    if (state.activeFinalizationId === record.finalizationId) updateState({ activeFinalizationId: null })
    if (listeners.size === 0 && !state.batchRunning) resetStore()
  }
}

async function repairAll(): Promise<void> {
  if (isBusy()) return
  const session = captureProjectSession(useProjectStore.getState().currentProject)
  if (!session) return
  const queue = sortRepairs(state.records)
  if (queue.length === 0) return
  const text = useLocaleStore.getState().text
  const overrideModelId = state.selectedModelId
  updateState({ batchRunning: true, pauseRequested: false, progress: { completed: 0, total: queue.length, currentChapter: queue[0]!.chapterNumber } })
  let completed = 0
  let consecutiveFailures = 0
  let stoppedEarly = false
  try {
    for (const record of queue) {
      if (state.pauseRequested || !isProjectSessionCurrent(session)) break
      updateState({ activeFinalizationId: record.finalizationId, progress: { completed, total: queue.length, currentChapter: record.chapterNumber } })
      try {
        const outcome = await executeChapterRepair(record, session, overrideModelId)
        if (outcome.kind === 'stale-session') break
        consecutiveFailures = 0
      } catch (error) {
        if (!isProjectSessionCurrent(session)) break
        if (HARD_STOP_CODES.has(errorCodeOfFailure(error))) {
          toast.error(repairFailureCopy(error))
          stoppedEarly = true
          await fetchRepairs(session)
          break
        }
        consecutiveFailures += 1
        await fetchRepairs(session)
        if (consecutiveFailures >= REPAIR_BATCH_CIRCUIT_BREAKER_THRESHOLD) {
          toast.warning(text('连续 3 章补修失败，已暂停，建议换模型再继续', 'Stopped after 3 consecutive failures. Try another model.', '3章連続で失敗したため一時停止しました。別モデルをお試しください'))
          stoppedEarly = true
          break
        }
      }
      completed += 1
      updateState({ progress: { completed, total: queue.length, currentChapter: record.chapterNumber } })
    }
    if (!isProjectSessionCurrent(session)) return
    const remainingList = await fetchRepairs(session)
    const remaining = remainingList ? remainingList.length : state.records.length
    if (!stoppedEarly) {
      if (state.pauseRequested) toast.info(text(`已暂停补修，仍有 ${remaining} 章待补修`, `Repair paused; ${remaining} ${pluralEn(remaining, 'chapter')} left`, `補修を一時停止しました。残り${remaining}章です`))
      else if (remaining === 0) toast.success(text('全部待修章节已补修完成', 'All character repairs are complete', '未補修の章をすべて補修しました'))
      else toast.info(text(`本次补修结束，仍有 ${remaining} 章待补修`, `Repair finished; ${remaining} ${pluralEn(remaining, 'chapter')} still pending`, `補修が終了しました。残り${remaining}章です`))
    }
  } finally {
    updateState({ batchRunning: false, pauseRequested: false, activeFinalizationId: null, progress: null })
    if (listeners.size === 0) resetStore()
  }
}

async function markHandled(record: FinalizedCharacterRepairRecord): Promise<void> {
  if (isBusy()) return
  const session = captureProjectSession(useProjectStore.getState().currentProject)
  if (!session) return
  const text = useLocaleStore.getState().text
  updateState({ handlingFinalizationId: record.finalizationId })
  try {
    await ipc.invokeWithProjectSession(session, 'finalization:character-repairs-mark-handled', record.finalizationId)
    if (!isProjectSessionCurrent(session)) return
    emitRepairUpdated(session, record.chapterNumber)
    await fetchRepairs(session)
    toast.success(text(`已将第 ${record.chapterNumber} 章标记为已处理`, `Marked Chapter ${record.chapterNumber} as handled`, `第${record.chapterNumber}章を処理済みにしました`))
  } catch {
    if (isProjectSessionCurrent(session)) toast.error(text('未能标记为已处理，请重试', 'Could not mark as handled. Try again.', '処理済みにできませんでした。再試行してください'))
  } finally {
    if (state.handlingFinalizationId === record.finalizationId) updateState({ handlingFinalizationId: null })
    if (listeners.size === 0 && !state.batchRunning) resetStore()
  }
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
    for (const item of record.failedItems) {
      lines.push(`- ${item.characterName}${item.field ? ` [${item.field}]` : ''} (${item.code}): ${item.reason}`)
    }
  }
  if (record.rawExcerpt) {
    lines.push(`${text('模型原始返回摘录', 'Raw model excerpt', 'モデルの応答抜粋')}:`, record.rawExcerpt)
  }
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
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0 && !isBusy()) resetStore()
    }
  }, [projectId, leaseId, projectPath])

  const currentKey = projectId && leaseId && projectPath ? `${projectId}:${leaseId}:${projectPath}` : null
  const active = currentKey !== null && state.sessionKey === currentKey ? state : EMPTY_STATE
  return {
    records: active.records, loading: active.loading, batchRunning: active.batchRunning,
    pauseRequested: active.pauseRequested, activeFinalizationId: active.activeFinalizationId,
    handlingFinalizationId: active.handlingFinalizationId, progress: active.progress,
    selectedModelId: active.selectedModelId, setSelectedModelId, repairAll, requestPause, repairOne, markHandled, reload,
  }
}
