import { useCallback, useEffect, useRef, useState } from 'react'
import { appErrorMessage, failureText, reasonOf, resultFailure, titledFailure } from '../../../i18n/app-errors'
import { ipc } from '../../../services/ipc-client'
import {
  planningImportConflicts,
  selectPlanningMaterials,
  unwrapKnowledgeValue,
  type KBDocument, type KBStatsData, type SearchResult, type VectorRebuildStatus,
} from '../../../services/knowledge-service'
import {
  createPlanningMaterialCharacterExtractionWorkflow,
  createPlanningMaterialWorkflow,
} from '../../../services/workflows/planning-material-workflow'
import { globalEventBus } from '../../../shared/event-bus'
import type {
  ClearPlanningMaterialsResult,
  FinalChapterRestoreFailure,
  MissingFinalChapter,
  ModelProfile,
  ProjectSessionContext,
} from '../../../shared/ipc-channels'
import type { InterfaceLocale } from '../../../i18n/types'
import type { ReferenceArchiveSummary } from '../../../shared/import-run'
import { ignoreFailure } from '../../../shared/ignore-failure'
import { LatestRequestGate } from '../../../shared/latest-request-gate'
import type { PlanningImportConflict, PlanningImportOutcome, PlanningReplacement, SameNameChoice } from '../../../shared/planning-import'
import { projectPathKey, projectSessionContextFromProject, sameProjectPathKey, sameProjectSessionContext } from '../../../shared/project-session-context'
import { knowledgeDraftDirty, type KnowledgeDraft } from '../../../stores/editor-store'
import { useLLMStore } from '../../../stores/llm-store'
import { routeModelId } from '../../../services/model-routing'
import {
  getKnowledgeRebuild,
  isKnowledgeBackfillRunning,
  knowledgeRebuildRevision,
  setKnowledgeBackfillRunning,
  showKnowledgeRebuild,
  useKnowledgeRebuild,
  useKnowledgeRebuildStore,
} from '../../../stores/knowledge-rebuild-store'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { navigate } from '../../../stores/navigation/navigation-intents'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore, workflowResourceConflictMessage, workflowResourceKey } from '../../../stores/workflow-store'
import { captureProjectSession, isProjectSessionCurrent } from '../../project-session-gate'
import { toast } from '../../ui/Toast'
import { pushToast } from '../../ui/ToastStack'
import { markUsed } from '../../usage-stats/usage-stats-store'
import { pluralEn } from '../../../shared/plural-en'
import { authorOwned, note, type AuthorNote, type Failure } from '../../../shared/failure'

const EMPTY_STATS: KBStatsData = { documentCount: 0, totalChunks: 0, vectorDimension: 0 }
export const EMPTY_DRAFT: KnowledgeDraft = { docId: null, copy: null, content: '' }
export const VISIBLE_RESTORE_FAILURE_LIMIT = 5

const CHAPTER_LIST_SEPARATOR: Record<InterfaceLocale, string> = {
  'zh-CN': '、',
  'en-US': ', ',
  'ja-JP': '・',
}

interface RestoreActionToastHandle {
  session: ProjectSessionContext
  dismiss: () => void
  cleanup: () => void
}

let activeRestoreActionToast: RestoreActionToastHandle | null = null

function matchesProjectSession(
  project: ReturnType<typeof useProjectStore.getState>['currentProject'],
  session: ProjectSessionContext,
): boolean {
  const current = projectSessionContextFromProject(project)
  return current !== null && sameProjectSessionContext(current, session) && isProjectSessionCurrent(session)
}

function dismissRestoreActionToast(session?: ProjectSessionContext): void {
  const current = activeRestoreActionToast
  if (!current) return
  if (session && !sameProjectSessionContext(current.session, session)) return
  activeRestoreActionToast = null
  current.cleanup()
  current.dismiss()
}

function showRestoreActionToast(
  session: ProjectSessionContext,
  input: { message: string; actionLabel: string; onAction: () => void },
): void {
  dismissRestoreActionToast()
  let active = true
  let unsubscribeProject = () => {}
  let unsubscribeRebuild = () => {}
  const cleanup = () => {
    if (!active) return
    active = false
    unsubscribeProject()
    unsubscribeRebuild()
    if (activeRestoreActionToast?.cleanup === cleanup) activeRestoreActionToast = null
  }
  const rebuildKey = projectPathKey(session.projectPath)
  unsubscribeProject = useProjectStore.subscribe(state => {
    if (!matchesProjectSession(state.currentProject, session)) {
      dismissRestoreActionToast(session)
    }
  })
  unsubscribeRebuild = useKnowledgeRebuildStore.subscribe(state => {
    if ((rebuildKey && state.byProject.has(rebuildKey)) || isKnowledgeBackfillRunning(session)) {
      dismissRestoreActionToast(session)
    }
  })
  const dismiss = pushToast({
    tone: 'ok',
    message: input.message,
    duration: 8000,
    onDismiss: cleanup,
    actions: [{
      label: input.actionLabel,
      emphasis: 'secondary',
      onClick: () => {
        if (!active) return
        if (isProjectSessionCurrent(session)) input.onAction()
      },
    }],
  })
  activeRestoreActionToast = { session, dismiss, cleanup }
  if (!matchesProjectSession(useProjectStore.getState().currentProject, session)) {
    dismissRestoreActionToast(session)
  }
}

function notifyClearedPlanningMaterials(
  result: ClearPlanningMaterialsResult,
  text: (zh: string, en: string, ja: string) => string,
): void {
  const retainedFinal = result.retainedFinalCount
  const retainedProtected = result.retainedProtectedCount ?? 0
  if (retainedProtected > 0) {
    const removed = result.removedCount ?? 0
    if (removed === 0) {
      if (typeof retainedFinal === 'number') {
        toast.info(retainedFinal > 0
          ? text(
              `无可清理的创作资料，已保留 ${retainedProtected} 份受保护资料与 ${retainedFinal} 篇定稿章节。`,
              `No planning material was removed. Kept ${retainedProtected} protected ${pluralEn(retainedProtected, 'item')} and ${retainedFinal} final ${pluralEn(retainedFinal, 'chapter')}.`,
              `削除対象の創作資料はありませんでした。保護された資料${retainedProtected}件と定稿済みの章${retainedFinal}件を保持しています。`,
            )
          : text(
              `无可清理的创作资料，已保留 ${retainedProtected} 份受保护资料，当前无已入库定稿章节，正文不受影响。`,
              `No planning material was removed. Kept ${retainedProtected} protected ${pluralEn(retainedProtected, 'item')}. No final chapters are stored here yet, and your manuscript is untouched.`,
              `削除対象の創作資料はありませんでした。保護された資料${retainedProtected}件を保持しています。登録済みの定稿の章はなく、本文に影響はありません。`,
            ))
        return
      }
      toast.info(text(
        `无可清理的创作资料，已保留 ${retainedProtected} 份受保护资料，正文和定稿章节不受影响。`,
        `No planning material was removed. Kept ${retainedProtected} protected ${pluralEn(retainedProtected, 'item')}. Your manuscript and final chapters are untouched.`,
        `削除対象の創作資料はありませんでした。保護された資料${retainedProtected}件を保持しています。本文と定稿済みの章に影響はありません。`,
      ))
      return
    }
    if (typeof retainedFinal === 'number') {
      toast.success(retainedFinal > 0
        ? text(
            `已清理 ${removed} 份创作资料，保留 ${retainedProtected} 份受保护资料与 ${retainedFinal} 篇定稿章节。`,
            `Removed ${removed} planning ${pluralEn(removed, 'material')}. Kept ${retainedProtected} protected ${pluralEn(retainedProtected, 'item')} and ${retainedFinal} final ${pluralEn(retainedFinal, 'chapter')}.`,
            `創作資料を${removed}件削除し、保護された資料${retainedProtected}件と定稿済みの章${retainedFinal}件を保持しました。`,
          )
        : text(
            `已清理 ${removed} 份创作资料，保留 ${retainedProtected} 份受保护资料，当前无已入库定稿章节，正文不受影响。`,
            `Removed ${removed} planning ${pluralEn(removed, 'material')}. Kept ${retainedProtected} protected ${pluralEn(retainedProtected, 'item')}. No final chapters are stored here yet, and your manuscript is untouched.`,
            `創作資料を${removed}件削除し、保護された資料${retainedProtected}件を保持しました。登録済みの定稿の章はなく、本文に影響はありません。`,
          ))
      return
    }
    toast.success(text(
      `已清理 ${removed} 份创作资料，保留 ${retainedProtected} 份受保护资料，正文和定稿章节不受影响。`,
      `Removed ${removed} planning ${pluralEn(removed, 'material')}. Kept ${retainedProtected} protected ${pluralEn(retainedProtected, 'item')}. Your manuscript and final chapters are untouched.`,
      `創作資料を${removed}件削除し、保護された資料${retainedProtected}件を保持しました。本文と定稿済みの章に影響はありません。`,
    ))
    return
  }
  if (typeof retainedFinal === 'number') {
    toast.success(retainedFinal > 0
      ? text(
          `已清空创作资料，已保留 ${retainedFinal} 篇定稿章节。`,
          `Planning material cleared. Kept ${retainedFinal} final ${pluralEn(retainedFinal, 'chapter')}.`,
          `創作資料を消去しました。定稿済みの章${retainedFinal}件を保持しています。`,
        )
      : text(
          '已清空创作资料，当前无已入库定稿章节，正文不受影响。',
          'Planning material cleared. No final chapters are stored here yet, and your manuscript is untouched.',
          '創作資料を消去しました。登録済みの定稿の章はなく、本文に影響はありません。',
        ))
    return
  }
  toast.success(text(
    '已清空创作资料，正文和定稿章节不受影响。',
    'Planning material cleared. Your manuscript and final chapters are untouched.',
    '創作資料を消去しました。本文と定稿済みの章に影響はありません。',
  ))
}

function knowledgeFailureMessage(result: { error?: string; errorCode?: string; failure?: Failure }, summary: AuthorNote): string {
  return failureText(currentInterfaceLocale(), titledFailure(summary, resultFailure(result)))
}

function restoreFailureSummary(failed: readonly FinalChapterRestoreFailure[], locale: InterfaceLocale): AuthorNote {
  const [first] = failed
  if (failed.length === 1 && first) {
    return note(
      '第 {chapter} 章定稿恢复失败',
      'Could not restore final chapter {chapter}.',
      '第{chapter}章の定稿検索を復元できませんでした。',
      { chapter: first.chapterNumber },
    )
  }
  const separator = CHAPTER_LIST_SEPARATOR[locale]
  const shown = failed.slice(0, VISIBLE_RESTORE_FAILURE_LIMIT).map(item => item.chapterNumber).join(separator)
  if (failed.length <= VISIBLE_RESTORE_FAILURE_LIMIT) {
    return note(
      '第 {chapters} 章定稿恢复失败',
      'Could not restore final chapters {chapters}.',
      '第{chapters}章の定稿検索を復元できませんでした。',
      { chapters: authorOwned(shown) },
    )
  }
  return note(
    '第 {chapters} 等 {count} 章定稿恢复失败',
    'Could not restore final chapters {chapters} ({count} total).',
    '第{chapters}章など{count}章の定稿検索を復元できませんでした。',
    { chapters: authorOwned(shown), count: failed.length },
  )
}

function isUnconfiguredArchiveChannelError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message.includes('未配置调用')
    || message.includes('No handler registered for')
    || message.includes('unexpected db:import-run-list-reference-archives')
}

export type KnowledgeDraftSlot = readonly [KnowledgeDraft, (next: KnowledgeDraft) => void, () => KnowledgeDraft]

function onKnowledgeChange(refresh: () => void) {
  const refreshCurrent = ({ projectSession }: { projectSession: ProjectSessionContext }) => {
    const current = captureProjectSession(useProjectStore.getState().currentProject)
    if (current && sameProjectSessionContext(current, projectSession)) refresh()
  }
  const offRefresh = globalEventBus.on('REFRESH_RESOURCE', payload => {
    if (payload.resources.includes('all') || payload.resources.includes('fileTree')) refreshCurrent(payload)
  })
  const offFinalize = globalEventBus.on('FINALIZE_COMPLETE', refreshCurrent)
  return () => { offRefresh(); offFinalize() }
}

export function useKnowledgeIndex() {
  const text = useLocaleStore(s => s.text)
  const [status, setStatus] = useState<VectorRebuildStatus | null>(null)
  const [statusError, setStatusError] = useState('')
  const [backfillingLocal, setBackfillingLocal] = useState(false)
  const statusReads = useRef(new LatestRequestGate())
  const refreshStatus = useRef<() => void>(() => {})

  const loadStatus = useCallback(async () => {
    const projectSession = captureProjectSession(useProjectStore.getState().currentProject)
    if (!projectSession) return
    const request = statusReads.current.begin()
    const progressRevision = knowledgeRebuildRevision(projectSession.projectPath)
    const latest = () => statusReads.current.isLatest(request) && isProjectSessionCurrent(projectSession)
    try {
      const result = await ipc.invokeWithProjectSession(projectSession, 'kb:get-vector-rebuild-status', projectSession.projectPath)
      if (!latest()) return
      const next = unwrapKnowledgeValue(result)
      setStatus(next)
      setStatusError('')
      if (knowledgeRebuildRevision(projectSession.projectPath) === progressRevision) {
        const hadProgress = getKnowledgeRebuild(projectSession.projectPath) !== undefined
        showKnowledgeRebuild(next.rebuilding ?? { projectPath: projectSession.projectPath, ended: true })
        if (next.rebuilding !== undefined && !hadProgress) refreshStatus.current()
      } else if (getKnowledgeRebuild(projectSession.projectPath) === undefined && !isKnowledgeBackfillRunning(projectSession)) {
        refreshStatus.current()
      }
    } catch (error) {
      if (!latest()) return
      setStatus(null)
      setStatusError(appErrorMessage(currentInterfaceLocale(), error))
    }
  }, [])

  const currentProject = useProjectStore(s => s.currentProject)
  const projectPath = currentProject?.path
  const sessionLease = currentProject?.sessionLease
  const currentSession = projectSessionContextFromProject(currentProject)
  const backfillActive = useKnowledgeRebuildStore(() => isKnowledgeBackfillRunning(currentSession))
  const backfilling = backfillingLocal || backfillActive
  const models = useLLMStore(s => s.models)
  const embeddingModelId = useLLMStore(s => s.defaultEmbeddingModelId)
  const rebuilding = useKnowledgeRebuild()
  useEffect(() => {
    const reads = statusReads.current
    const key = projectPathKey(projectPath)
    let reading = false
    let pending = false
    async function refresh() {
      if (reading) {
        pending = true
        return
      }
      reading = true
      do {
        pending = false
        await loadStatus()
      } while (pending)
      reading = false
    }
    refreshStatus.current = () => { void refresh() }
    const unsubscribe = onKnowledgeChange(refresh)
    const offProgress = useKnowledgeRebuildStore.subscribe((next, prev) => {
      if (!key) return
      if (next.revisions.get(key) === prev.revisions.get(key)) return
      if (!prev.byProject.has(key) || next.byProject.has(key)) return
      const session = captureProjectSession(useProjectStore.getState().currentProject)
      if (!session || session.leaseId !== sessionLease || projectPathKey(session.projectPath) !== key) return
      if (!isKnowledgeBackfillRunning(session)) refreshStatus.current()
    })
    void refresh()
    return () => {
      unsubscribe()
      offProgress()
      pending = false
      refreshStatus.current = () => {}
      reads.begin()
    }
  }, [loadStatus, projectPath, sessionLease, models, embeddingModelId])

  const refreshIndexStatus = useCallback(() => {
    refreshStatus.current()
  }, [])

  const backfill = useCallback(async () => {
    const projectSession = captureProjectSession(useProjectStore.getState().currentProject)
    if (!projectSession) return
    dismissRestoreActionToast(projectSession)
    if (isKnowledgeBackfillRunning(projectSession) || getKnowledgeRebuild(projectSession.projectPath)) return
    const expectedProjectPath = projectSession.projectPath
    setKnowledgeBackfillRunning(projectSession, true)
    setBackfillingLocal(true)
    try {
      const result = await ipc.invokeWithProjectSession(projectSession, 'kb:backfill-vectors', expectedProjectPath)
      if (!isProjectSessionCurrent(projectSession)) return
      if (result.stopped) {
        toast.info(text('已停下，以后可以在检索模型设置里继续。', 'Stopped. Continue later in the retrieval model settings.', '停止しました。検索モデルの設定から続きを再開できます。'))
      } else if (result.success) {
        toast.success(result.processed === 0
          ? text('检查完成，当前检索模型不需要重建', 'Check complete. The current retrieval model needs no rebuild.', '確認が完了しました。現在の検索モデルではインデックスの再構築は不要です。')
          : text(`检索已重建：处理了 ${result.processed} 段资料`, `Search rebuilt: ${result.processed} ${pluralEn(result.processed, 'passage')} processed`, `検索インデックスを再構築しました。資料の${result.processed}件を処理しました。`))
      } else {
        toast.error(knowledgeFailureMessage(result, note('重建检索失败', 'Could not rebuild search.', '検索を再構築できませんでした。')))
      }
    } catch (error) {
      if (!isProjectSessionCurrent(projectSession)) return
      toast.error(appErrorMessage(currentInterfaceLocale(), error))
    } finally {
      setKnowledgeBackfillRunning(projectSession, false)
      if (isProjectSessionCurrent(projectSession)) {
        setBackfillingLocal(false)
        globalEventBus.emit('REFRESH_RESOURCE', { resources: ['all'], projectPath: expectedProjectPath, projectSession })
      }
    }
  }, [text])

  const reset = useCallback(() => {
    setStatus(null)
    setStatusError('')
    setBackfillingLocal(false)
  }, [])

  return { status, statusError, backfilling, rebuilding, loadStatus, refreshIndexStatus, backfill, reset }
}

export function useKnowledgeBase(draftSlot?: KnowledgeDraftSlot) {
  const projectPath = useProjectStore(s => s.currentProject?.path)
  const sessionLease = useProjectStore(s => s.currentProject?.sessionLease)
  const text = useLocaleStore(s => s.text)
  const index = useKnowledgeIndex()
  const { loadStatus, refreshIndexStatus, reset: resetIndex, backfill } = index
  const [documents, setDocuments] = useState<KBDocument[]>([])
  const [referenceArchives, setReferenceArchives] = useState<ReferenceArchiveSummary[]>([])
  const [archiveError, setArchiveError] = useState('')
  const [staleDocIds, setStaleDocIds] = useState<readonly string[]>([])
  const listReads = useRef(new LatestRequestGate())
  const [documentsLoaded, setDocumentsLoaded] = useState(false)
  const [stats, setStats] = useState<KBStatsData>(EMPTY_STATS)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<SearchResult[]>([])
  const [searchedQuery, setSearchedQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const searchReads = useRef(new LatestRequestGate())
  const submittedQuery = useRef('')
  const resetResults = useCallback(() => {
    setSearchResults([])
    setSearchedQuery('')
  }, [])
  const clearResults = useCallback(() => {
    searchReads.current.begin()
    submittedQuery.current = ''
    setSearching(false)
    resetResults()
  }, [resetResults])
  const [topK, setTopK] = useState(10)
  const [clearing, setClearing] = useState(false)
  const clearTokenRef = useRef<symbol | null>(null)
  const [restoringAll, setRestoringAll] = useState(false)
  const [restoringDraftIds, setRestoringDraftIds] = useState<ReadonlySet<number>>(() => new Set())
  const restoring = restoringAll || restoringDraftIds.size > 0
  const restoreTokenRef = useRef<symbol | null>(null)
  const [resolvingProtectedCopy, setResolvingProtectedCopy] = useState(false)
  const resolveTokenRef = useRef<symbol | null>(null)
  const isFinalMutationBusy = () => (
    restoreTokenRef.current !== null || resolveTokenRef.current !== null || clearTokenRef.current !== null
  )
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      dismissRestoreActionToast()
    }
  }, [])
  const [restoreFailuresState, setRestoreFailuresState] = useState<{ session: ProjectSessionContext; items: FinalChapterRestoreFailure[] } | null>(null)
  const [finalCheck, setFinalCheck] = useState<{ session: ProjectSessionContext; items: MissingFinalChapter[]; failed: boolean }>()
  const currentCheck = finalCheck?.session.leaseId === sessionLease ? finalCheck : undefined
  const missingFinals = currentCheck?.items ?? []
  const recoverable = missingFinals.filter(item => item.status === 'recoverable')
  const recoverableIds = new Set(recoverable.map(item => item.draftId))
  const restoreFailures = restoreFailuresState !== null && restoreFailuresState.session.leaseId === sessionLease
    ? restoreFailuresState.items.filter(item => recoverableIds.has(item.draftId))
    : []
  const blocked = missingFinals.filter(item => item.status !== 'recoverable')
  const [protectedCopy, setProtectedCopy] = useState<{
    draftId: number
    chapterNumber: number
    content: string
    session: ProjectSessionContext
    reloadFailed?: boolean
    reloadError?: string
  } | null>(null)
  const [importing, setImporting] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [localDraft, setLocalDraft] = useState<KnowledgeDraft>(EMPTY_DRAFT)
  const localDraftRef = useRef(localDraft)
  const writeLocalDraft = useCallback((next: KnowledgeDraft) => { localDraftRef.current = next; setLocalDraft(next) }, [])
  const readLocalDraft = useCallback(() => localDraftRef.current, [])
  const draft = draftSlot ? draftSlot[0] : localDraft
  const setDraft = draftSlot ? draftSlot[1] : writeLocalDraft
  const readDraft = draftSlot ? draftSlot[2] : readLocalDraft
  const openedSession = useRef<string | null>(null)
  const restoredDraft = useRef<KnowledgeDraft | null>(draft)
  const selectedDocId = draft.docId
  const documentCopy = draft.copy
  const draftContent = draft.content
  const beingReplaced = useWorkflowStore(s => selectedDocId !== null && s.activeRuns.some(run =>
    sameProjectPathKey(run.projectPath, projectPath) && run.resourceKeys?.includes(workflowResourceKey('knowledge-document', selectedDocId))))
  const documentBusy = Boolean(draft.busy) || beingReplaced

  const replaceDraft = (expected: KnowledgeDraft, next: KnowledgeDraft) => {
    if (readDraft() === expected) setDraft(next)
  }

  const loadData = useCallback(async () => {
    const projectSession = captureProjectSession(useProjectStore.getState().currentProject)
    if (!projectSession) return
    const expectedProjectPath = projectSession.projectPath
    const read = listReads.current.begin()
    const archivesLoad = (async () => {
      try {
        const archives = await ipc.invokeWithProjectSession(projectSession, 'db:import-run-list-reference-archives', expectedProjectPath)
        if (!listReads.current.isLatest(read) || !isProjectSessionCurrent(projectSession)) return
        if (Array.isArray(archives)) {
          setReferenceArchives(archives)
          setArchiveError('')
        } else if (archives === undefined) {
          setArchiveError('')
        } else {
          setArchiveError(failureText(currentInterfaceLocale(), reasonOf(archives)))
        }
      } catch (error) {
        if (!listReads.current.isLatest(read) || !isProjectSessionCurrent(projectSession)) return
        if (isUnconfiguredArchiveChannelError(error)) {
          setArchiveError('')
          return
        }
        setArchiveError(failureText(currentInterfaceLocale(), reasonOf(error)))
      }
    })()
    try {
      const documentsResult = await ipc.invokeWithProjectSession(projectSession, 'kb:list-documents', expectedProjectPath)
      const latest = () => listReads.current.isLatest(read) && isProjectSessionCurrent(projectSession)
      if (!latest()) return
      setDocuments(unwrapKnowledgeValue(documentsResult))
      setLoadError('')
      void ignoreFailure('未读到检索统计', async () =>
        unwrapKnowledgeValue(await ipc.invokeWithProjectSession(projectSession, 'kb:stats', expectedProjectPath))
      ).then(value => { if (latest()) setStats(value ?? EMPTY_STATS) })
      void ignoreFailure('未读到定稿检索状态', async () =>
        unwrapKnowledgeValue(await ipc.invokeWithProjectSession(projectSession, 'kb:missing-final-chapters', expectedProjectPath))
      ).then(value => {
        if (!latest()) return
        setFinalCheck(previous => ({
          session: projectSession,
          items: value ?? (previous && sameProjectSessionContext(previous.session, projectSession) ? previous.items : []),
          failed: value === undefined,
        }))
        if (value !== undefined) {
          const validRecoverableIds = new Set(value.filter(item => item.status === 'recoverable').map(item => item.draftId))
          setRestoreFailuresState(previous => {
            if (!previous || !sameProjectSessionContext(previous.session, projectSession)) return null
            const kept = previous.items.filter(item => validRecoverableIds.has(item.draftId))
            return kept.length > 0 ? { session: projectSession, items: kept } : null
          })
        }
      })
      void ignoreFailure('Could not read which materials search has not caught up with; the list shows no marks', async () => {
        const stale = unwrapKnowledgeValue(await ipc.invokeWithProjectSession(projectSession, 'kb:list-stale-documents', expectedProjectPath))
        if (listReads.current.isLatest(read) && isProjectSessionCurrent(projectSession)) setStaleDocIds(stale)
      })
    } catch (error) {
      if (!listReads.current.isLatest(read) || !isProjectSessionCurrent(projectSession)) return
      setLoadError(appErrorMessage(currentInterfaceLocale(), error))
    }
    await archivesLoad
    if (!isProjectSessionCurrent(projectSession)) return
    setDocumentsLoaded(true)
  }, [])

  const openDocument = async (docId: string, reload = false) => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    if (!session) return
    if (!reload && docId === readDraft().docId) return
    const loading: KnowledgeDraft = { docId, copy: null, content: '' }
    setDraft(loading)
    try {
      const result = unwrapKnowledgeValue(await ipc.invokeWithProjectSession(session, 'kb:read-document-copy', docId, session.projectPath))
      if (isProjectSessionCurrent(session)) replaceDraft(loading, { docId, copy: result, content: result.content ?? '' })
    } catch (error) {
      if (!isProjectSessionCurrent(session) || readDraft() !== loading) return
      setDraft(EMPTY_DRAFT)
      toast.error(appErrorMessage(currentInterfaceLocale(), error))
    }
  }
  const openDocumentRef = useRef(openDocument)
  useEffect(() => { openDocumentRef.current = openDocument })

  useEffect(() => {
    if (!projectPath || !sessionLease) {
      dismissRestoreActionToast()
      return
    }
    const sessionKey = JSON.stringify([projectPath, sessionLease])
    const switched = openedSession.current !== null && openedSession.current !== sessionKey
    openedSession.current = sessionKey
    let mounted = true
    Promise.resolve().then(() => {
      if (!mounted) return
      if (switched) {
        setDocuments([])
        setReferenceArchives([])
        setArchiveError('')
        setStaleDocIds([])
        setDocumentsLoaded(false)
        setStats(EMPTY_STATS)
        clearResults()
        setDraft(EMPTY_DRAFT)
        resetIndex()
        setLoadError('')
        setClearing(false)
        clearTokenRef.current = null
        restoreTokenRef.current = null
        resolveTokenRef.current = null
        dismissRestoreActionToast()
        setRestoringAll(false)
        setRestoringDraftIds(new Set())
        setResolvingProtectedCopy(false)
        setRestoreFailuresState(null)
        setFinalCheck(undefined)
        setProtectedCopy(null)
      } else if (restoredDraft.current) {
        const restored = restoredDraft.current
        if (restored.docId && !restored.busy && !knowledgeDraftDirty(restored)) void openDocumentRef.current(restored.docId, true)
      }
      restoredDraft.current = null
      void loadData()
    })
    return () => { mounted = false }
  }, [projectPath, sessionLease, loadData, resetIndex, setDraft, clearResults])

  useEffect(() => onKnowledgeChange(loadData), [loadData])

  const dirty = knowledgeDraftDirty(draft)
  const setDraftContent = (content: string) => setDraft({ ...draft, content })
  const discardDraft = useCallback(() => {
    setDraft(EMPTY_DRAFT)
  }, [setDraft])

  const fillDocumentVectors = async (session: ProjectSessionContext, docId: string) => {
    await ignoreFailure('Saved material is searchable by words only; its passages stay counted as missing', () =>
      ipc.invokeWithProjectSession(session, 'kb:fill-document-vectors', docId, session.projectPath))
    if (isProjectSessionCurrent(session)) refreshIndexStatus()
  }

  const saveDocument = async () => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    const current = readDraft()
    const { docId, copy, content } = current
    if (current.busy || !session || !docId || !copy?.available || copy.contentHash === undefined) return
    const edited = knowledgeDraftDirty(current)
    if (!edited && copy.indexStatus === 'current') return
    const saving = { ...current, busy: true }
    setDraft(saving)
    try {
      const result = unwrapKnowledgeValue(await ipc.invokeWithProjectSession(session, 'kb:save-document-copy', docId, content, copy.contentHash, session.projectPath))
      if (!isProjectSessionCurrent(session)) return
      if (!result.success || !result.copy) { toast.error(knowledgeFailureMessage(result, note('保存失败', 'Save failed.', '保存できませんでした。'))); return }
      const { copy: saved } = result
      replaceDraft(saving, { docId, copy: saved, content })
      setStaleDocIds(ids => [...ids.filter(id => id !== docId), ...(saved.indexStatus === 'stale' ? [docId] : [])])
      clearResults()
      void loadData()
      if (!content.trim()) {
        toast.success(text('已保存', 'Saved.', '保存しました。'))
        return
      }
      if (result.searchError) {
        toast.warning(knowledgeFailureMessage({ error: result.searchError }, note('已保存，还查不到', 'Saved, but it can’t be found yet.', '保存しましたが、まだ検索できません。')))
        return
      }
      toast.success(edited
        ? text('已保存，现在能查到新内容', 'Saved. The new text can now be found.', '保存しました。新しい内容を検索できます。')
        : text('现在能查到这份资料了', 'This material can now be found.', 'この資料を検索できるようになりました。'))
      void fillDocumentVectors(session, docId)
    } catch (error) {
      if (isProjectSessionCurrent(session)) toast.error(appErrorMessage(currentInterfaceLocale(), error))
    } finally {
      replaceDraft(saving, current)
    }
  }

  const search = async (query = searchQuery, limit = topK) => {
    const projectSession = captureProjectSession(useProjectStore.getState().currentProject)
    if (!projectSession) return
    const request = searchReads.current.begin()
    submittedQuery.current = query
    const latest = () => searchReads.current.isLatest(request) && isProjectSessionCurrent(projectSession)
    setSearching(true)
    try {
      const result = await ipc.invokeWithProjectSession(projectSession, 'kb:search', query, limit, projectSession.projectPath)
      const hits = unwrapKnowledgeValue(result)
      markUsed('usedKnowledgeSearch')
      if (!latest()) return
      setSearchResults(hits)
      setSearchedQuery(query)
    } catch (error) {
      if (!latest()) return
      resetResults()
      toast.error(appErrorMessage(currentInterfaceLocale(), error))
    } finally {
      if (latest()) setSearching(false)
    }
  }

  const changeLimit = (limit: number) => {
    setTopK(limit)
    if (submittedQuery.current) void search(submittedQuery.current, limit)
  }

  const viewProtectedCopy = async ({ chapterNumber, draftId }: MissingFinalChapter) => {
    const session = currentCheck?.session
    if (!isProjectSessionCurrent(session) || isFinalMutationBusy()) return
    try {
      const content = unwrapKnowledgeValue(await ipc.invokeWithProjectSession(session, 'kb:read-protected-final-copy', draftId, session.projectPath))
      if (!isProjectSessionCurrent(session)) return
      if (content === null) {
        void loadData()
        return
      }
      setProtectedCopy({ draftId, chapterNumber, content, session })
    } catch (error) {
      if (isProjectSessionCurrent(session)) toast.error(failureText(currentInterfaceLocale(), reasonOf(error)))
    }
  }

  const notifySearchRestored = async (projectSession: ProjectSessionContext, summary: string) => {
    const freshStatus = await ignoreFailure('未读到恢复后的检索索引状态', async () =>
      unwrapKnowledgeValue(await ipc.invokeWithProjectSession(projectSession, 'kb:get-vector-rebuild-status', projectSession.projectPath)),
    )
    if (!mountedRef.current || !isProjectSessionCurrent(projectSession)) return
    const canBackfill = freshStatus?.embeddingConfigured === true
      && freshStatus.vectorlessCount > 0
      && !freshStatus.rebuilding
      && !getKnowledgeRebuild(projectSession.projectPath)
      && !isKnowledgeBackfillRunning(projectSession)
    if (!canBackfill) {
      toast.success(summary)
      return
    }
    const detail = text(
      '当前已启用检索模型，可顺手补全语义索引。',
      'A retrieval model is enabled. Complete semantic search now if needed.',
      '検索モデルが有効です。このまま意味検索のインデックスも補完できます。',
    )
    showRestoreActionToast(projectSession, {
      message: `${summary}\n\n${detail}`,
      actionLabel: text('补全语义索引', 'Complete semantic index', '意味索引を補完'),
      onAction: () => {
        void backfill()
      },
    })
  }

  const notifyRestoredFinalChapters = async (projectSession: ProjectSessionContext, restored: number) => {
    const summary = text(
      `已恢复 ${restored} 章定稿的字词检索`,
      `Restored keyword search for ${restored} final ${pluralEn(restored, 'chapter')}.`,
      `定稿済みの${restored}章のキーワード検索を復元しました。`,
    )
    await notifySearchRestored(projectSession, summary)
  }

  const resolveProtectedCopy = async () => {
    const current = protectedCopy && protectedCopy.session.leaseId === sessionLease ? protectedCopy : null
    if (!current || current.reloadFailed || !isProjectSessionCurrent(current.session) || isFinalMutationBusy()) return
    const { draftId, chapterNumber, content: expectedOldContent, session } = current
    const expectedProjectPath = session.projectPath
    const token = Symbol()
    resolveTokenRef.current = token
    dismissRestoreActionToast(session)
    setResolvingProtectedCopy(true)
    try {
      const result = await ipc.invokeWithProjectSession(
        session,
        'kb:resolve-protected-final-copy',
        expectedProjectPath,
        draftId,
        expectedOldContent,
      )
      if (!isProjectSessionCurrent(session)) return
      if (result.success) {
        if (mountedRef.current) {
          setProtectedCopy(previous => (previous === current ? null : previous))
          clearResults()
        }
        globalEventBus.emit('REFRESH_RESOURCE', { resources: ['all'], projectPath: expectedProjectPath, projectSession: session })
        if (result.alreadyResolved) {
          toast.info(text(
            `第 ${chapterNumber} 章定稿已同步，无需重复处理。`,
            `Chapter ${chapterNumber} is already synced. No action needed.`,
            `第${chapterNumber}章の定稿はすでに同期済みです。再処理は不要です。`,
          ))
          return
        }
        const summary = result.backupSkippedEmpty || !result.backupFileName
          ? text(
              `已用当前定稿重新同步第 ${chapterNumber} 章检索。`,
              `Resynced search for final chapter ${chapterNumber}.`,
              `第${chapterNumber}章の定稿検索を再同期しました。`,
            )
          : text(
              `已将旧副本另存为「${result.backupFileName}」，并完成第 ${chapterNumber} 章定稿同步。`,
              `Saved the old copy as “${result.backupFileName}” and resynced final chapter ${chapterNumber}.`,
              `旧コピーを「${result.backupFileName}」として保存し、第${chapterNumber}章の定稿を同期しました。`,
            )
        await notifySearchRestored(session, summary)
        return
      }
      if (result.error === 'KNOWLEDGE_BASE_COPY_CHANGED') {
        let latestContent: string | null | undefined
        let reloadFailure: unknown
        try {
          latestContent = unwrapKnowledgeValue(
            await ipc.invokeWithProjectSession(session, 'kb:read-protected-final-copy', draftId, expectedProjectPath),
          )
        } catch (error) {
          reloadFailure = error
        }
        if (!isProjectSessionCurrent(session)) return
        globalEventBus.emit('REFRESH_RESOURCE', { resources: ['all'], projectPath: expectedProjectPath, projectSession: session })
        if (typeof latestContent === 'string') {
          if (mountedRef.current) {
            setProtectedCopy(previous => (
              previous === current ? { ...current, content: latestContent, reloadFailed: false, reloadError: undefined } : previous
            ))
          }
          toast.warning(text(
            `第 ${chapterNumber} 章旧副本已变化，已重新读取，请核对后再操作。`,
            `The old copy of chapter ${chapterNumber} changed. Reloaded it. Review before continuing.`,
            `第${chapterNumber}章の旧コピーが変更されました。再読み込みした内容を確認してください。`,
          ))
          return
        }
        if (latestContent === null) {
          if (mountedRef.current) {
            setProtectedCopy(previous => (previous === current ? null : previous))
          }
          toast.info(text(
            `第 ${chapterNumber} 章旧副本状态已变，请回到列表查看。`,
            `Chapter ${chapterNumber} is no longer in conflict. Check the list for its latest state.`,
            `第${chapterNumber}章の旧コピーの状態が変わりました。一覧で最新状態を確認してください。`,
          ))
          return
        }
        const errorMessage = reloadFailure !== undefined
          ? failureText(currentInterfaceLocale(), titledFailure(
              note(
                '第 {chapter} 章旧副本已变化，未能重读最新内容',
                'The old copy of chapter {chapter} changed and could not be reloaded.',
                '第{chapter}章の旧コピーが変更されましたが、最新内容を読み込めませんでした。',
                { chapter: chapterNumber },
              ),
              reasonOf(reloadFailure),
            ))
          : text(
              `第 ${chapterNumber} 章旧副本已变化，未能重读最新内容。`,
              `The old copy of chapter ${chapterNumber} changed and could not be reloaded.`,
              `第${chapterNumber}章の旧コピーが変更されましたが、最新内容を読み込めませんでした。`,
            )
        if (mountedRef.current) {
          setProtectedCopy(previous => (
            previous === current ? { ...current, reloadFailed: true, reloadError: errorMessage } : previous
          ))
        }
        toast.error(errorMessage)
        return
      }
      if (result.backupDocId) {
        globalEventBus.emit('REFRESH_RESOURCE', { resources: ['all'], projectPath: expectedProjectPath, projectSession: session })
      }
      toast.error(knowledgeFailureMessage(
        result,
        note(
          '同步第 {chapter} 章定稿失败',
          'Could not sync final chapter {chapter}.',
          '第{chapter}章の定稿を同期できませんでした。',
          { chapter: chapterNumber },
        ),
      ))
    } catch (error) {
      if (isProjectSessionCurrent(session)) toast.error(failureText(currentInterfaceLocale(), reasonOf(error)))
    } finally {
      if (resolveTokenRef.current === token) resolveTokenRef.current = null
      if (mountedRef.current && isProjectSessionCurrent(session)) {
        setResolvingProtectedCopy(false)
      }
    }
  }

  const restoreFinalChapters = async (draftIds?: readonly number[]) => {
    const projectSession = currentCheck?.session
    if (!isProjectSessionCurrent(projectSession) || isFinalMutationBusy()) return
    const targets = draftIds === undefined
      ? recoverable.map(item => item.draftId)
      : [...new Set(draftIds)].filter(id => recoverableIds.has(id))
    if (targets.length === 0) return
    const projectPath = projectSession.projectPath
    const isBatch = draftIds === undefined
    const token = Symbol()
    restoreTokenRef.current = token
    dismissRestoreActionToast(projectSession)
    if (isBatch) setRestoringAll(true)
    else setRestoringDraftIds(new Set(targets))
    try {
      const result = await ipc.invokeWithProjectSession(projectSession, 'kb:restore-final-chapters', projectPath, targets)
      if (!isProjectSessionCurrent(projectSession)) return
      const failedItems = Array.isArray(result.failed) ? result.failed : []
      const attemptedSet = new Set(targets)
      const restoredSet = new Set(result.restoredDraftIds ?? [])
      if (mountedRef.current) {
        setRestoreFailuresState(previous => {
          const kept = previous && sameProjectSessionContext(previous.session, projectSession)
            ? previous.items.filter(item => !attemptedSet.has(item.draftId) && !restoredSet.has(item.draftId))
            : []
          const merged = [...kept, ...failedItems].sort((left, right) => left.chapterNumber - right.chapterNumber)
          return merged.length > 0 ? { session: projectSession, items: merged } : null
        })
      }
      if (result.restored > 0) {
        await notifyRestoredFinalChapters(projectSession, result.restored)
        if (!isProjectSessionCurrent(projectSession)) return
      }
      if (!result.success) {
        const summary = failedItems.length > 0
          ? restoreFailureSummary(failedItems, currentInterfaceLocale())
          : note('恢复定稿检索失败', 'Could not restore final chapter search.', '定稿の検索を復元できませんでした。')
        const firstFailure = failedItems[0] ? { error: failedItems[0].error } : result
        toast.error(knowledgeFailureMessage(firstFailure, summary))
      }
    } catch (error) {
      if (isProjectSessionCurrent(projectSession)) toast.error(failureText(currentInterfaceLocale(), reasonOf(error)))
    } finally {
      if (restoreTokenRef.current === token) restoreTokenRef.current = null
      if (isProjectSessionCurrent(projectSession)) {
        if (mountedRef.current) {
          setRestoringAll(false)
          setRestoringDraftIds(new Set())
          clearResults()
        }
        globalEventBus.emit('REFRESH_RESOURCE', { resources: ['all'], projectPath, projectSession })
      }
    }
  }

  const clearAll = async (projectSession: ProjectSessionContext, confirmedIds: string[]) => {
    if (!isProjectSessionCurrent(projectSession)) {
      toast.error(text('项目已切换，本次清空操作已取消', 'The project changed, so the clear operation was cancelled', 'プロジェクトが切り替わったため、今回の消去をキャンセルしました。'))
      return
    }
    if (isFinalMutationBusy()) return
    dismissRestoreActionToast(projectSession)
    const expectedProjectPath = projectSession.projectPath
    const token = Symbol()
    clearTokenRef.current = token
    setClearing(true)
    try {
      const result = await ipc.invokeWithProjectSession(projectSession, 'kb:clear-all', expectedProjectPath, confirmedIds)
      if (!isProjectSessionCurrent(projectSession)) return
      if (result.success) {
        const open = readDraft()
        if (open.docId && confirmedIds.includes(open.docId) && !knowledgeDraftDirty(open)) setDraft(EMPTY_DRAFT)
        clearResults()
        notifyClearedPlanningMaterials(result, text)
      } else {
        toast.error(knowledgeFailureMessage(result, note('清空创作资料失败', 'Could not clear planning material.', '創作資料を消去できませんでした。')))
      }
    } catch (error) {
      if (!isProjectSessionCurrent(projectSession)) return
      toast.error(appErrorMessage(currentInterfaceLocale(), error))
    } finally {
      if (clearTokenRef.current === token) clearTokenRef.current = null
      if (isProjectSessionCurrent(projectSession)) {
        setClearing(false)
        globalEventBus.emit('REFRESH_RESOURCE', { resources: ['all'], projectPath: expectedProjectPath, projectSession })
      }
    }
  }

  const markUnsavedEdits = (conflicts: PlanningImportConflict[]): PlanningImportConflict[] => {
    const open = readDraft()
    if (!knowledgeDraftDirty(open)) return conflicts
    return conflicts.map(conflict => ({ ...conflict, documents: conflict.documents.map(document => document.id === open.docId ? { ...document, edited: true } : document) }))
  }

  const importPlanningMaterials = async (
    chooseForSameName: (conflicts: PlanningImportConflict[]) => Promise<SameNameChoice>,
    confirmExtraction: (model: ModelProfile) => Promise<boolean>,
  ) => {
    const projectSession = captureProjectSession(useProjectStore.getState().currentProject)
    if (!projectSession || importing) return
    setImporting(true)
    try {
      const materials = await selectPlanningMaterials()
      if (materials.length === 0 || !isProjectSessionCurrent(projectSession)) return
      const conflicts = markUnsavedEdits(await planningImportConflicts(projectSession, materials))
      if (!isProjectSessionCurrent(projectSession)) return
      const choice = conflicts.length === 0 ? 'keep' : await chooseForSameName(conflicts)
      if (choice === 'cancel' || !isProjectSessionCurrent(projectSession)) return
      const replacements = new Map<number, PlanningReplacement[]>(choice === 'replace'
        ? conflicts.map(({ materialIndex, documents }) => [materialIndex, documents.map(({ id, contentHash }) => ({ id, contentHash }))])
        : [])
      const notReplaced: string[] = []
      let unchangedCount = 0
      const onImported = (index: number, { docId, replaced = [], contentUnchanged }: PlanningImportOutcome) => {
        if (contentUnchanged) unchangedCount += 1
        if (replacements.get(index)?.some(({ id }) => !replaced.includes(id))) notReplaced.push(materials[index].fileName)
        if (!isProjectSessionCurrent(projectSession)) return
        const open = readDraft()
        if (!open.docId) return
        if (replaced.includes(open.docId)) setDraft(EMPTY_DRAFT)
        else if (open.docId === docId && !open.busy && !knowledgeDraftDirty(open)) {
          void openDocument(open.docId, true)
        }
      }
      const workflowStore = useWorkflowStore.getState()
      const localRunId = await workflowStore.startWorkflow(createPlanningMaterialWorkflow({ projectSession, materials, replacements, onImported }))
      if (!isProjectSessionCurrent(projectSession)) return
      if (notReplaced.length > 0) {
        const names = notReplaced.join(currentInterfaceLocale() === 'en-US' ? ', ' : '、')
        toast.warning(text(`没能替换「${names}」，两份都留着。`, `Could not replace "${names}". Both copies are kept.`, `「${names}」を置き換えられませんでした。両方残しています。`))
      }
      const localRun = useWorkflowStore.getState().history.find(run => run.id === localRunId)
      if (localRun?.status !== 'completed') {
        void loadData()
        return
      }

      if (unchangedCount === materials.length) {
        toast.info(text('资料已存在，内容没有变化。', 'This material is already in the knowledge base and has not changed.', '資料はすでに登録されており、内容に変更はありません。'))
        return
      }
      const modelId = routeModelId('planning-material-character-extraction')
      const model = useLLMStore.getState().models.find(candidate => candidate.id === modelId)
      if (!model) {
        toast.success(text(
          '资料已导入。要提取角色卡，先到「设置 → AI 模型」配置。',
          'Material imported. To extract character cards, set up a model in Settings > AI models.',
          '資料をインポートしました。人物カードを抽出するには「設定 → AIモデル」で設定してください。',
        ))
        return
      }
      const shouldExtract = await confirmExtraction(model)
      if (!shouldExtract || !isProjectSessionCurrent(projectSession)) return

      const extractionWorkflow = createPlanningMaterialCharacterExtractionWorkflow({ projectSession, materials, generationModelId: model.id })
      const conflict = useWorkflowStore.getState().getResourceConflict(extractionWorkflow)
      if (conflict) {
        toast.warning(workflowResourceConflictMessage(useLocaleStore.getState().locale, conflict.title))
        return
      }
      navigate({ kind: 'run', facet: 'tasks' })
      await useWorkflowStore.getState().startWorkflow(extractionWorkflow, true)
    } catch (error) {
      if (isProjectSessionCurrent(projectSession)) toast.error(appErrorMessage(currentInterfaceLocale(), error))
    } finally {
      setImporting(false)
    }
  }

  const latestCompletedImportMarker = useWorkflowStore(s => {
    const latest = s.history.find(run => (
      run.type === 'novel_import'
      && run.status === 'completed'
      && sameProjectPathKey(run.projectPath, projectPath)
    ))
    return latest ? `${latest.id}:${latest.completedAt ?? ''}` : ''
  })
  const previousCompletedImportMarker = useRef(latestCompletedImportMarker)
  useEffect(() => {
    if (previousCompletedImportMarker.current === latestCompletedImportMarker) return
    previousCompletedImportMarker.current = latestCompletedImportMarker
    if (latestCompletedImportMarker) void Promise.resolve().then(() => loadData())
  }, [latestCompletedImportMarker, loadData])

  const reload = useCallback(async () => {
    await Promise.all([loadData(), loadStatus()])
  }, [loadData, loadStatus])

  return {
    index, reload,
    documents, referenceArchives, archiveError, staleDocIds, documentsLoaded, stats, loadError,
    selectedDocId, documentCopy, draftContent, setDraftContent, discardDraft, documentBusy, dirty,
    openDocument, saveDocument,
    searchQuery, setSearchQuery, topK, setTopK, changeLimit, searchResults, setSearchResults, searchedQuery, clearResults, searching, search,
    clearing, clearAll, restoring, restoringAll, restoringDraftIds, restoreFailures, restoreFinalChapters, missingCount: recoverable.length, blocked, finalCheckFailed: currentCheck?.failed,
    viewProtectedCopy, resolvingProtectedCopy, resolveProtectedCopy,
    protectedCopy: protectedCopy?.session.leaseId === sessionLease ? protectedCopy : null,
    closeProtectedCopy: () => { if (resolveTokenRef.current === null) setProtectedCopy(null) },
    importing, importPlanningMaterials,
  }
}
