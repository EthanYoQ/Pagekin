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
import type { MissingFinalChapter, ModelProfile, ProjectSessionContext } from '../../../shared/ipc-channels'
import type { ReferenceArchiveSummary } from '../../../shared/import-run'
import { ignoreFailure } from '../../../shared/ignore-failure'
import { LatestRequestGate } from '../../../shared/latest-request-gate'
import type { PlanningImportConflict, PlanningImportOutcome, PlanningReplacement, SameNameChoice } from '../../../shared/planning-import'
import { projectPathKey, sameProjectPathKey, sameProjectSessionContext } from '../../../shared/project-session-context'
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
import { markUsed } from '../../usage-stats/usage-stats-store'
import { pluralEn } from '../../../shared/plural-en'
import { note, type AuthorNote, type Failure } from '../../../shared/failure'

const EMPTY_STATS: KBStatsData = { documentCount: 0, totalChunks: 0, vectorDimension: 0 }
export const EMPTY_DRAFT: KnowledgeDraft = { docId: null, copy: null, content: '' }

function knowledgeFailureMessage(result: { error?: string; errorCode?: string; failure?: Failure }, summary: AuthorNote): string {
  return failureText(currentInterfaceLocale(), titledFailure(summary, resultFailure(result)))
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
  const [backfilling, setBackfilling] = useState(false)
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

  const projectPath = useProjectStore(s => s.currentProject?.path)
  const sessionLease = useProjectStore(s => s.currentProject?.sessionLease)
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
    const expectedProjectPath = projectSession.projectPath
    setKnowledgeBackfillRunning(projectSession, true)
    setBackfilling(true)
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
        setBackfilling(false)
        globalEventBus.emit('REFRESH_RESOURCE', { resources: ['all'], projectPath: expectedProjectPath, projectSession })
      }
    }
  }, [text])

  const reset = useCallback(() => {
    setStatus(null)
    setStatusError('')
    setBackfilling(false)
  }, [])

  return { status, statusError, backfilling, rebuilding, loadStatus, refreshIndexStatus, backfill, reset }
}

export function useKnowledgeBase(draftSlot?: KnowledgeDraftSlot) {
  const projectPath = useProjectStore(s => s.currentProject?.path)
  const sessionLease = useProjectStore(s => s.currentProject?.sessionLease)
  const text = useLocaleStore(s => s.text)
  const index = useKnowledgeIndex()
  const { loadStatus, refreshIndexStatus, reset: resetIndex } = index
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
  const [restoring, setRestoring] = useState(false)
  const [finalCheck, setFinalCheck] = useState<{ session: ProjectSessionContext; items: MissingFinalChapter[]; failed: boolean }>()
  const currentCheck = finalCheck?.session.leaseId === sessionLease ? finalCheck : undefined
  const missingFinals = currentCheck?.items ?? []
  const recoverable = missingFinals.filter(item => item.status === 'recoverable')
  const blocked = missingFinals.filter(item => item.status !== 'recoverable')
  const [protectedCopy, setProtectedCopy] = useState<{ chapterNumber: number; content: string; leaseId: string } | null>(null)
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
    if (!projectPath || !sessionLease) return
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
        setRestoring(false)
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
    if (!isProjectSessionCurrent(session)) return
    try {
      const content = unwrapKnowledgeValue(await ipc.invokeWithProjectSession(session, 'kb:read-protected-final-copy', draftId, session.projectPath))
      if (!isProjectSessionCurrent(session)) return
      if (content === null) {
        void loadData()
        return
      }
      setProtectedCopy({ chapterNumber, content, leaseId: session.leaseId })
    } catch (error) {
      if (isProjectSessionCurrent(session)) toast.error(failureText(currentInterfaceLocale(), reasonOf(error)))
    }
  }

  const restoreFinalChapters = async () => {
    const projectSession = currentCheck?.session
    if (!isProjectSessionCurrent(projectSession) || restoring || !recoverable.length) return
    const projectPath = projectSession.projectPath
    setRestoring(true)
    try {
      const result = await ipc.invokeWithProjectSession(projectSession, 'kb:restore-final-chapters', projectPath, recoverable.map(item => item.draftId))
      if (!isProjectSessionCurrent(projectSession)) return
      if (result.restored > 0) {
        toast.success(text(`已恢复 ${result.restored} 章定稿的字词检索`, `Restored keyword search for ${result.restored} final ${pluralEn(result.restored, 'chapter')}.`, `定稿済みの${result.restored}章のキーワード検索を復元しました。`))
      }
      if (!result.success) {
        toast.error(knowledgeFailureMessage(result, note('恢复定稿检索失败', 'Could not restore final chapter search.', '定稿の検索を復元できませんでした。')))
      }
    } catch (error) {
      if (isProjectSessionCurrent(projectSession)) toast.error(failureText(currentInterfaceLocale(), reasonOf(error)))
    } finally {
      if (isProjectSessionCurrent(projectSession)) {
        setRestoring(false)
        clearResults()
        globalEventBus.emit('REFRESH_RESOURCE', { resources: ['all'], projectPath, projectSession })
      }
    }
  }

  const clearAll = async (projectSession: ProjectSessionContext, confirmedIds: string[]) => {
    if (!isProjectSessionCurrent(projectSession)) {
      toast.error(text('项目已切换，本次清空操作已取消', 'The project changed, so the clear operation was cancelled', 'プロジェクトが切り替わったため、今回の消去をキャンセルしました。'))
      return
    }
    const expectedProjectPath = projectSession.projectPath
    setClearing(true)
    try {
      const result = await ipc.invokeWithProjectSession(projectSession, 'kb:clear-all', expectedProjectPath, confirmedIds)
      if (!isProjectSessionCurrent(projectSession)) return
      if (result.success) {
        const open = readDraft()
        if (open.docId && confirmedIds.includes(open.docId) && !knowledgeDraftDirty(open)) setDraft(EMPTY_DRAFT)
        clearResults()
        toast.success(text('已删除所选创作资料', 'Selected planning material removed.', '対象の創作資料を削除しました。'))
      } else {
        toast.error(knowledgeFailureMessage(result, note('清空创作资料失败', 'Could not clear planning material.', '創作資料を消去できませんでした。')))
      }
    } catch (error) {
      if (!isProjectSessionCurrent(projectSession)) return
      toast.error(appErrorMessage(currentInterfaceLocale(), error))
    } finally {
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
    clearing, clearAll, restoring, restoreFinalChapters, missingCount: recoverable.length, blocked, finalCheckFailed: currentCheck?.failed,
    viewProtectedCopy, protectedCopy: protectedCopy?.leaseId === sessionLease ? protectedCopy : null, closeProtectedCopy: () => setProtectedCopy(null),
    importing, importPlanningMaterials,
  }
}
