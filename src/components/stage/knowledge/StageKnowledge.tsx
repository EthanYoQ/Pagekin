import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { BookOpen, ChevronRight, FileText, FileUp, Library, MoreHorizontal, RefreshCw, Search, TriangleAlert, X } from 'lucide-react'
import { failureText, resultFailure } from '../../../i18n/app-errors'
import type { KBDocument } from '../../../services/knowledge-service'
import type { FinalChapterRestoreFailure, ModelProfile, ProjectSessionContext } from '../../../shared/ipc-channels'
import type { PlanningImportConflict, SameNameChoice } from '../../../shared/planning-import'
import { countDraftUnits } from '../../../shared/draft-units'
import type { KnowledgeDocumentRole } from '../../../shared/knowledge-document-role'
import { registerEditorExitSaveHandler, useEditorStore, type KnowledgeDraft } from '../../../stores/editor-store'
import { useLLMStore } from '../../../stores/llm-store'
import { activeInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { navigate } from '../../../stores/navigation/navigation-intents'
import { useProjectStore } from '../../../stores/project-store'
import { captureProjectSession } from '../../project-session-gate'
import { Button } from '../../ui/Button'
import { DangerConfirm } from '../../ui/DangerConfirm'
import { EmptyState } from '../../ui/EmptyState'
import { Menu } from '../../ui/Menu'
import { Notice } from '../../ui/Notice'
import { InkDialog } from '../InkDialog'
import { StopRebuildButton } from '../run/KnowledgeRebuildCard'
import { rebuildProgressText, rebuildTitle } from '../run/run-format'
import { commandLabel } from '../shortcut-keys'
import { ReferenceArchiveReader } from './ReferenceArchiveReader'
import { SameNameDialog } from './SameNameDialog'
import { highlight } from './search-highlight'
import { EMPTY_DRAFT, VISIBLE_RESTORE_FAILURE_LIMIT, useKnowledgeBase } from './use-knowledge-base'
import { pluralEn } from '../../../shared/plural-en'
import { useDraftUnits } from '../../../hooks/useDraftUnits'

const TOP_K_OPTIONS = [5, 10, 20, 50] as const
const DOCUMENT_RENDER_PAGE_SIZE = 100

const SHELF_KEYS: Record<string, (index: number, count: number) => number> = {
  ArrowRight: (index, count) => (index + 1) % count,
  ArrowDown: (index, count) => (index + 1) % count,
  ArrowLeft: (index, count) => (index - 1 + count) % count,
  ArrowUp: (index, count) => (index - 1 + count) % count,
  Home: () => 0,
  End: (_, count) => count - 1,
}

function documentName(document: KBDocument): string {
  return document.fileName.replace(/\.[^.]+$/, '')
}

function useQuestion<Subject, Answer>(answerWhenLeft: Answer) {
  const [subject, setSubject] = useState<Subject | null>(null)
  const settle = useRef<((answer: Answer) => void) | null>(null)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      settle.current?.(answerWhenLeft)
    }
  }, [answerWhenLeft])
  const ask = (next: Subject) => new Promise<Answer>(resolve => {
    if (!mounted.current) return resolve(answerWhenLeft)
    settle.current = resolve
    setSubject(next)
  })
  const answer = (given: Answer) => {
    settle.current?.(given)
    setSubject(null)
  }
  return { subject, ask, answer }
}

export default function StageKnowledge({ tabId }: { tabId: string }) {
  const text = useLocaleStore(s => s.text)
  const locale = useLocaleStore(activeInterfaceLocale)
  const draftUnits = useDraftUnits()
  const project = useProjectStore(s => s.currentProject)
  const tabDraft = useEditorStore(s => s.tabs.find(tab => tab.id === tabId)?.knowledgeDraft)
  const setTabDraft = useCallback((draft: KnowledgeDraft) => useEditorStore.getState().setKnowledgeDraft(tabId, draft), [tabId])
  const readTabDraft = useCallback(() => useEditorStore.getState().tabs.find(tab => tab.id === tabId)?.knowledgeDraft ?? EMPTY_DRAFT, [tabId])
  const kb = useKnowledgeBase([tabDraft ?? EMPTY_DRAFT, setTabDraft, readTabDraft])
  const { documents, referenceArchives, stats, documentCopy, draftContent, dirty, documentBusy, searchResults, index } = kb
  const [shelf, setShelf] = useState<KnowledgeDocumentRole>('author-material')
  const [docPagination, setDocPagination] = useState<{ shelfKey: string; limit: number }>({
    shelfKey: '',
    limit: DOCUMENT_RENDER_PAGE_SIZE,
  })
  const [selectedArchiveRunId, setSelectedArchiveRunId] = useState<string | null>(null)
  const [archiveDirty, setArchiveDirty] = useState(false)
  const [pendingDocId, setPendingDocId] = useState<string | null>(null)
  const [pendingArchiveRunId, setPendingArchiveRunId] = useState<string | null>(null)
  const [clearRequest, setClearRequest] = useState<{ session: ProjectSessionContext; ids: string[] } | null>(null)
  const clearable = documents.filter(doc => doc.role === 'author-material' && !doc.protectedMaterial)
  const clearCount = clearRequest?.ids.length ?? 0
  const shelfButtons = useRef<(HTMLButtonElement | null)[]>([])
  const sameName = useQuestion<PlanningImportConflict[], SameNameChoice>('cancel')
  const extraction = useQuestion<ModelProfile, boolean>(false)
  const saveRef = useRef(kb.saveDocument)
  useEffect(() => { saveRef.current = kb.saveDocument })
  useEffect(() => {
    registerEditorExitSaveHandler({ tabId, type: 'knowledge', save: () => saveRef.current() })
  }, [tabId])

  const shelves = useMemo(() => {
    const of = (role: KnowledgeDocumentRole) => documents.filter(document => document.role === role)
    const references = of('reference')
    const referenceCount = references.length + referenceArchives.length
    return [
      {
        role: 'author-material' as const, Icon: FileText, documents: of('author-material'),
        count: of('author-material').length,
        name: text('创作资料', 'Planning material', '創作資料'),
        use: text('写作、审稿、修稿时会查这里', 'Looked up while drafting, reviewing and revising', '執筆・レビュー・改稿時に参照します'),
        empty: text('还没有导入资料。', 'No material imported yet.', '資料はまだインポートされていません。'),
      },
      {
        role: 'finalized-chapter' as const, Icon: BookOpen,
        documents: of('finalized-chapter').sort((left, right) => (left.finalizedChapter ?? Number.MAX_SAFE_INTEGER) - (right.finalizedChapter ?? Number.MAX_SAFE_INTEGER)),
        count: of('finalized-chapter').length,
        name: text('定稿章节', 'Final chapters', '定稿済みの章'),
        use: text('定稿后自动收进来，写后面的章时会查', 'Added when finalized, looked up for later chapters', '定稿時に自動で追加され、後の章の執筆時に参照します'),
        empty: text('这里还没有章节。', 'No chapters here yet.', 'ここにはまだ章がありません。'),
      },
      ...(referenceCount === 0 && !kb.archiveError ? [] : [{
        role: 'reference' as const, Icon: Library, documents: references,
        count: referenceCount,
        name: text('拆书参考', 'Analyzed novels', '分析した小説'),
        use: text('拆书得来的参考档案与原文，写作、审稿、修稿都不引用', 'Saved reference archives and texts, never used for drafting, reviewing or revising', '小説の分析アーカイブと資料です。執筆・レビュー・改稿には使いません'),
        empty: text('还没有参考书拆解档案。', 'No reference archives yet.', '参考書アーカイブはまだありません。'),
      }]),
    ]
  }, [documents, kb.archiveError, referenceArchives.length, text])
  const current = shelves.find(candidate => candidate.role === shelf) ?? shelves[0]
  const staleDocIdSet = useMemo(() => new Set(kb.staleDocIds), [kb.staleDocIds])
  const activeArchive = selectedArchiveRunId
    ? referenceArchives.find(item => item.runId === selectedArchiveRunId) ?? null
    : null
  const shelfPaginationKey = `${project?.sessionLease ?? ''}:${current.role}`
  const requestedVisibleCount = docPagination.shelfKey === shelfPaginationKey
    ? docPagination.limit
    : DOCUMENT_RENDER_PAGE_SIZE
  const selectedIndex = activeArchive === null && kb.selectedDocId !== null
    ? current.documents.findIndex(document => document.id === kb.selectedDocId)
    : -1
  const effectiveVisibleCount = Math.min(
    current.documents.length,
    Math.max(requestedVisibleCount, selectedIndex >= 0 ? selectedIndex + 1 : 0),
  )
  const visibleDocuments = useMemo(
    () => current.documents.slice(0, effectiveVisibleCount),
    [current.documents, effectiveVisibleCount],
  )
  const remainingDocumentCount = current.documents.length - effectiveVisibleCount
  const selected = activeArchive ? null : (documents.find(document => document.id === kb.selectedDocId) ?? null)
  const editable = selected?.role === 'author-material'
  const pendingName = documents.find(document => document.id === pendingDocId)
  const pendingArchive = pendingArchiveRunId
    ? referenceArchives.find(item => item.runId === pendingArchiveRunId) ?? null
    : null
  const hasMeaningSearch = index.status?.embeddingConfigured === true && stats.vectorDimension > 0
    && !index.status.resumable && index.status.vectorlessCount < index.status.totalChunks
  const suggestRetrievalModel = useLLMStore(s => s.defaultModelId !== null) && !hasMeaningSearch && index.status?.embeddingConfigured === false
  const vectorless = index.status?.embeddingConfigured ? index.status.vectorlessCount : 0
  const loadError = kb.loadError || index.statusError
  const documentsKnown = kb.documentsLoaded && !kb.loadError

  const copyEmpty = documentCopy?.content?.trim() === ''
  const staleNotice = documentCopy?.indexStatus === 'stale' && !dirty && (
    <Notice
      tone="warn"
      title={text('还查不到这份资料', 'This material can’t be found yet', 'この資料はまだ検索できません')}
      actions={!copyEmpty && <Button variant="secondary" size="sm" disabled={documentBusy} onClick={() => void kb.saveDocument()}>{text('重试', 'Retry', '再試行')}</Button>}
    >
      {copyEmpty && text('内容是空的，写好再保存。', 'It is empty. Add text and save.', '内容が空です。入力して保存してください。')}
    </Notice>
  )

  const pick = (docId: string) => {
    if (docId === kb.selectedDocId && selectedArchiveRunId === null) return
    if (effectiveVisibleCount > requestedVisibleCount) {
      setDocPagination({ shelfKey: shelfPaginationKey, limit: effectiveVisibleCount })
    }
    if (dirty || archiveDirty) {
      setPendingArchiveRunId(null)
      setPendingDocId(docId)
    } else {
      setSelectedArchiveRunId(null)
      void kb.openDocument(docId)
    }
  }

  const selectShelf = (nextRole: KnowledgeDocumentRole) => {
    if (nextRole !== current.role) {
      setDocPagination({
        shelfKey: `${project?.sessionLease ?? ''}:${nextRole}`,
        limit: DOCUMENT_RENDER_PAGE_SIZE,
      })
    }
    setShelf(nextRole)
    if (!archiveDirty && selectedArchiveRunId !== null && nextRole !== 'reference') {
      setSelectedArchiveRunId(null)
    }
    if (!dirty && kb.selectedDocId !== null) {
      const openDoc = documents.find(document => document.id === kb.selectedDocId)
      if (!openDoc || openDoc.role !== nextRole) {
        kb.discardDraft()
      }
    }
  }

  const onShelfKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const move = SHELF_KEYS[event.key]
    if (!move || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (shelves.length <= 1) return
    event.preventDefault()
    const currentIndex = Math.max(0, shelves.findIndex(item => item.role === current.role))
    const nextIndex = move(currentIndex, shelves.length)
    selectShelf(shelves[nextIndex].role)
    shelfButtons.current[nextIndex]?.focus()
  }

  const shelfNameForRole = (role: KnowledgeDocumentRole) => {
    if (role === 'finalized-chapter') return text('定稿章节', 'Final chapters', '定稿済みの章')
    if (role === 'reference') return text('拆书参考', 'Analyzed novels', '分析した小説')
    return text('创作资料', 'Planning material', '創作資料')
  }

  const pickArchive = (runId: string) => {
    if (runId === selectedArchiveRunId) return
    if (dirty || archiveDirty) {
      setPendingDocId(null)
      setPendingArchiveRunId(runId)
    } else {
      setSelectedArchiveRunId(runId)
    }
  }

  const runSearch = (event: FormEvent) => {
    event.preventDefault()
    if (!kb.searchQuery.trim()) return
    void kb.search()
  }

  const clearSearch = () => {
    kb.setSearchQuery('')
    kb.clearResults()
  }

  const startImport = () => void kb.importPlanningMaterials(sameName.ask, extraction.ask)

  const openSettings = () => navigate({ kind: 'settings', section: 'embedding' })

  const visibleRestoreFailures = kb.restoreFailures.slice(0, VISIBLE_RESTORE_FAILURE_LIMIT)
  const collapsedRestoreFailures = kb.restoreFailures.slice(VISIBLE_RESTORE_FAILURE_LIMIT)
  const renderRestoreFailure = (item: FinalChapterRestoreFailure) => {
    const n = item.chapterNumber
    const reason = failureText(locale, resultFailure({ error: item.error }))
    const retrying = kb.restoringDraftIds.has(item.draftId)
    return (
      <p key={item.draftId} className="stage-kb-restore-failure">
        <span>{text(`第 ${n} 章恢复失败：${reason}`, `Chapter ${n} failed: ${reason}`, `第${n}章の復元に失敗しました：${reason}`)}</span>
        <Button variant="text" size="sm" disabled={kb.restoring || kb.clearing || kb.resolvingProtectedCopy} onClick={() => void kb.restoreFinalChapters([item.draftId])}>
          {retrying ? text('重试中…', 'Retrying…', '再試行中…') : text(`重试第 ${n} 章`, `Retry chapter ${n}`, `第${n}章を再試行`)}
        </Button>
      </p>
    )
  }

  return (
    <div className="stage-kb-frame">
      <div className="stage-kb">
        <nav className="stage-kb-col stage-kb-docs" aria-label={text('资料', 'Materials', '資料')}>
          <div className="stage-kb-head">
            <h1 className="stage-kb-title">{text('知识库', 'Knowledge base', 'ナレッジベース')}</h1>
            <div className="stage-kb-head-actions">
              <Button variant="icon" size="sm" aria-label={text('刷新资料', 'Refresh materials', '資料を更新')} onClick={() => void kb.reload()}>
                <RefreshCw size={14} aria-hidden="true" />
              </Button>
              <Menu
                label={text('更多操作', 'More actions', 'その他の操作')}
                icon={<MoreHorizontal size={14} aria-hidden="true" />}
                size="sm"
                align="end"
                groups={[
                  {
                    id: 'refresh',
                    items: [{
                      id: 'refresh-materials',
                      label: text('刷新资料', 'Refresh materials', '資料を更新'),
                      onSelect: () => void kb.reload(),
                    }],
                  },
                  {
                    id: 'danger',
                    tone: 'danger',
                    items: [{
                      id: 'clear-kb',
                      label: text('清空创作资料…', 'Clear planning material…', '創作資料を消去…'),
                      disabled: !documentsKnown || kb.clearing || kb.restoring || kb.resolvingProtectedCopy || kb.importing || dirty || documentBusy || clearable.length === 0,
                      onSelect: () => {
                        const session = captureProjectSession(project)
                        if (session) setClearRequest({ session, ids: clearable.map(doc => doc.id) })
                      },
                    }],
                  },
                ]}
              />
            </div>
          </div>
          <p className="stage-kb-help">{text('写作、审稿、修稿时，AI 会查创作资料；写作时还会查定稿章节。', 'AI looks up planning material while drafting, reviewing and revising, plus final chapters while drafting.', '執筆・レビュー・改稿時に、AIが創作資料を参照します。執筆時は定稿済みの章も参照します。')}</p>
          <Button variant="secondary" className="stage-kb-import" disabled={kb.importing} onClick={startImport}>
            <FileUp size={14} aria-hidden="true" />{kb.importing ? text('导入中…', 'Importing…', 'インポート中…') : text('导入创作资料', 'Import material', '創作資料をインポート')}
          </Button>
          <div className="stage-kb-shelf-section">
            <p className="stage-kb-group-label" aria-hidden="true">{text('书架', 'Shelves', '本棚')}</p>
            <div
              className="stage-kb-shelves"
              role="radiogroup"
              aria-label={text('资料书架', 'Material shelves', '資料の本棚')}
              onKeyDown={onShelfKeyDown}
            >
              {shelves.map(({ role, Icon, name, count, use }, index) => {
                const isCurrent = role === current.role
                const showCount = documentsKnown && !(role === 'reference' && kb.archiveError)
                return (
                  <div key={role} className="stage-kb-shelf-entry">
                    <button
                      ref={element => { shelfButtons.current[index] = element }}
                      type="button"
                      role="radio"
                      aria-checked={isCurrent}
                      tabIndex={isCurrent ? 0 : -1}
                      className="stage-kb-shelf"
                      onClick={() => selectShelf(role)}
                    >
                      <Icon size={14} aria-hidden="true" />
                      <span className="stage-kb-shelf-name">{name}</span>
                      {showCount && <>
                        {' '}
                        <span className="stage-kb-shelf-count">{text(`${count}`, `${count}`, `${count}件`)}</span>
                      </>}
                    </button>
                    {isCurrent && <p className="stage-kb-help stage-kb-shelf-use">{use}</p>}
                  </div>
                )
              })}
            </div>
          </div>
          <p className="stage-kb-group-label stage-kb-group-label--docs" aria-hidden="true">{text('资料', 'Materials', '資料')}</p>
          <ul className="stage-kb-list">
            {current.role === 'reference' && referenceArchives.length > 0 && (
              <>
                {current.documents.length > 0 && (
                  <li className="stage-kb-list-group">{text('参考书档案', 'Reference archives', '参考書アーカイブ')}</li>
                )}
                {referenceArchives.map(archive => (
                  <li key={`archive:${archive.runId}`}>
                    <button
                      type="button"
                      className="stage-kb-doc"
                      data-testid={`kb-reference-archive-${archive.runId}`}
                      aria-current={archive.runId === activeArchive?.runId ? 'true' : undefined}
                      onClick={() => pickArchive(archive.runId)}
                    >
                      <Library size={14} aria-hidden="true" />
                      <span>{archive.sourceTitle}</span>
                      <span className="stage-kb-doc-badge">
                        {archive.styleOnly
                          ? text('文风', 'Style', '文体')
                          : text(`${archive.totalChapters}章`, `${archive.totalChapters} ch`, `${archive.totalChapters}章`)}
                      </span>
                    </button>
                  </li>
                ))}
                {current.documents.length > 0 && (
                  <li className="stage-kb-list-group">{text('参考原文', 'Reference texts', '参考原文')}</li>
                )}
              </>
            )}
            {visibleDocuments.map(document => (
              <li key={document.id}>
                <button
                  type="button"
                  className="stage-kb-doc"
                  aria-current={activeArchive === null && document.id === kb.selectedDocId ? 'true' : undefined}
                  onClick={() => pick(document.id)}
                >
                  <current.Icon size={14} aria-hidden="true" />
                  <span>{documentName(document)}</span>
                  {staleDocIdSet.has(document.id) && <span className="stage-kb-doc-stale"><TriangleAlert size={12} aria-hidden="true" />{text('还查不到', 'Not found yet', '未反映')}</span>}
                </button>
                {document.protectedMaterial && <p className="stage-kb-help">{text('旧版资料，批量清空时保留', 'Legacy material kept when clearing', '一括消去の対象外の旧版資料')}</p>}
              </li>
            ))}
            {remainingDocumentCount > 0 && (
              <li className="stage-kb-list-more">
                <Button
                  variant="text"
                  size="sm"
                  onClick={() => setDocPagination({
                    shelfKey: shelfPaginationKey,
                    limit: effectiveVisibleCount + DOCUMENT_RENDER_PAGE_SIZE,
                  })}
                >
                  {text(
                    `加载更多（剩余 ${remainingDocumentCount} 项）`,
                    `Show more (${remainingDocumentCount} left)`,
                    `さらに表示（残り${remainingDocumentCount}件）`,
                  )}
                </Button>
              </li>
            )}
            {current.documents.length === 0 && (current.role !== 'reference' || (referenceArchives.length === 0 && !kb.archiveError)) && !kb.loadError && (
              <li className="stage-kb-help">{kb.documentsLoaded ? current.empty : text('正在读取…', 'Loading…', '読み込み中…')}</li>
            )}
          </ul>
        </nav>

        <section className="stage-kb-col stage-kb-reader" aria-label={text('资料原文', 'Material text', '資料の原文')}>
          {loadError && <Notice tone="danger" title={text('读取知识库失败', 'Could not read the knowledge base', 'ナレッジベースを読み込めませんでした。')}>{loadError}</Notice>}
          {kb.finalCheckFailed && !kb.loadError && (
            <Notice
              tone="warn"
              title={text('暂时无法确认定稿检索状态', 'Could not check search for final chapters', '定稿済みの章の検索状態を確認できませんでした')}
              actions={<Button variant="secondary" size="sm" onClick={() => void kb.reload()}>{text('重新检查', 'Check again', '再確認')}</Button>}
            />
          )}
          {kb.missingCount > 0 && !kb.loadError && (
            <Notice
              tone="warn"
              title={text(`有 ${kb.missingCount} 章定稿还查不到`, `${kb.missingCount} final ${pluralEn(kb.missingCount, 'chapter')} missing from search`, `定稿済みの${kb.missingCount}章が検索できません`)}
              actions={<Button variant="secondary" size="sm" disabled={kb.restoring || kb.clearing || kb.resolvingProtectedCopy} onClick={() => void kb.restoreFinalChapters()}>
                {kb.restoringAll ? text('恢复中…', 'Restoring…', '復元中…') : text('恢复定稿检索', 'Restore search', '検索を復元')}
              </Button>}
            >
              <p>{text('从当前定稿恢复字词检索。正文和版本不变。', 'Restore keyword search from the current final text. Manuscript and versions stay unchanged.', '現在の定稿からキーワード検索を復元します。本文や版は変わりません。')}</p>
              {visibleRestoreFailures.map(renderRestoreFailure)}
              {collapsedRestoreFailures.length > 0 && (
                <details className="stage-kb-restore-more">
                  <summary>
                    <ChevronRight size={12} aria-hidden="true" />
                    {text(
                      `查看其余 ${collapsedRestoreFailures.length} 章失败原因`,
                      `Show ${collapsedRestoreFailures.length} more failed ${pluralEn(collapsedRestoreFailures.length, 'chapter')}`,
                      `ほか${collapsedRestoreFailures.length}章の失敗理由を表示`,
                    )}
                  </summary>
                  {collapsedRestoreFailures.map(renderRestoreFailure)}
                </details>
              )}
            </Notice>
          )}
          {kb.blocked.length > 0 && !kb.loadError && (
            <Notice title={text('部分定稿无法自动恢复检索', 'Some final chapters need attention', '検索を自動復元できない章があります')}>
              {kb.blocked.map(item => {
                const n = item.chapterNumber
                if (item.status === 'conflict') return (
                  <p key={item.draftId}>
                    {text('旧副本有改动，已保留。', 'The edited copy was kept.', '変更のある旧コピーを残しました。')}
                    <Button variant="text" size="sm" disabled={kb.restoring || kb.clearing || kb.resolvingProtectedCopy} onClick={() => void kb.viewProtectedCopy(item)}>
                      {text(`查看第 ${n} 章旧副本`, `View old copy of chapter ${n}`, `第${n}章の旧コピーを表示`)}
                    </Button>
                  </p>
                )
                return <p key={item.draftId}>{item.status === 'unreadable'
                  ? text(`第 ${n} 章旧副本无法读取，已保留。请检查作品备份。`, `The old copy of chapter ${n} could not be read. It was kept. Check your backups.`, `第${n}章の旧コピーを読み込めないため残しました。バックアップを確認してください。`)
                  : text(`无法核实第 ${n} 章的定稿记录，请核对版本历史。`, `Could not verify chapter ${n}. Check version history.`, `第${n}章の定稿記録を確認できません。版の履歴を確認してください。`)}</p>
              })}
            </Notice>
          )}
          {kb.archiveError && (
            <Notice
              tone="danger"
              title={text('读取参考书档案失败', 'Could not read reference archives', '参考書アーカイブを読み込めませんでした。')}
              actions={<Button variant="secondary" size="sm" onClick={() => void kb.reload()}>{text('重试', 'Retry', '再試行')}</Button>}
            >
              {kb.archiveError}
            </Notice>
          )}
          {activeArchive ? (
            <ReferenceArchiveReader
              key={`${project?.sessionLease ?? ''}:${activeArchive.runId}`}
              runId={activeArchive.runId}
              onDirtyChange={setArchiveDirty}
              onDeleted={deletedId => {
                setArchiveDirty(false)
                setSelectedArchiveRunId(currentId => (currentId === deletedId ? null : currentId))
                void kb.reload()
              }}
            />
          ) : !selected ? (
            !kb.documentsLoaded ? <p className="stage-kb-help stage-kb-hint" role="status">{text('正在读取资料…', 'Loading materials…', '資料を読み込み中…')}</p>
            : kb.loadError ? null
            : documents.length === 0 && referenceArchives.length === 0 && !kb.archiveError ? (
              <EmptyState
                icon={<BookOpen />}
                heading={text('知识库里还没有资料', 'No material yet', 'ナレッジベースにはまだ資料がありません。')}
                description={text('人物小传、设定笔记都能导入，写作、审稿、修稿时 AI 会查。', 'Import character or world notes. AI looks them up while drafting, reviewing and revising.', '人物の略歴や設定メモをインポートすると、執筆・レビュー・改稿時にAIが参照します。')}
                action={<Button variant="primary" disabled={kb.importing} onClick={startImport}>{text('导入创作资料', 'Import planning material', '創作資料をインポート')}</Button>}
              />
            ) : (documents.length > 0 || referenceArchives.length > 0) ? (
              <p className="stage-kb-help stage-kb-hint">{text('从左边选一份资料查看原文。', 'Pick a material on the left to read it.', '左側で資料を選ぶと、原文を読めます。')}</p>
            ) : null
          ) : (
            <>
              <header className="stage-kb-reader-head">
                <div className="stage-kb-eyebrow">{`${shelfNameForRole(selected.role)} · ${text('知识库', 'Knowledge base', 'ナレッジベース')}`}</div>
                {editable && documentCopy?.available && (
                  <div className="stage-kb-save">
                    {dirty && <span className="stage-kb-dirty">{text('有未保存的修改', 'Unsaved changes', '未保存の変更あり')}</span>}
                    <Button variant="primary" disabled={documentBusy || !dirty} onClick={() => void kb.saveDocument()} title={commandLabel('s')}>
                      {text('保存副本', 'Save copy', 'コピーを保存')}
                    </Button>
                  </div>
                )}
              </header>
              <h2 className="stage-kb-doc-title">{documentName(selected)}</h2>
              {selected.role === 'finalized-chapter' && (
                <Notice title={text('这一章由定稿自动收入', 'Added automatically when finalized', '定稿時に自動で追加された章')}>
                  {text('这里只能查看。要修改，在正文里重新打开这一章，改完再定稿，新的定稿会替换这一份。', 'You can only read it here. To change it, reopen the chapter in the manuscript, edit it and finalize it again. The new final replaces this entry.', 'ここでは閲覧のみできます。「本文」でこの章を開き直して編集し、再び定稿すると、新しい定稿に差し替わります。')}
                </Notice>
              )}
              {staleNotice}
              {!documentCopy ? <p className="stage-kb-help">{text('正在读取…', 'Loading…', '読み込み中…')}</p>
                : !documentCopy.available ? (
                  selected.role === 'reference' ? (
                    <>
                      <p className="stage-kb-meta">{text('拆书参考 · 只保存要点，不保存原文', 'Analyzed novel · Stores key points only, not full text', '分析した小説 · 要点のみ保存され、原文は保存されません')}</p>
                      <p className="stage-kb-help stage-kb-hint">{text('可以在右边的查找里搜到它的内容。', 'You can search its contents in the panel on the right.', '右側の検索欄から内容を検索できます。')}</p>
                    </>
                  ) : (
                    <Notice title={text('完整原文不可用', 'The full text is unavailable', '原文を全文表示できません。')}>
                      {text('这份资料的原文没有存进作品，不能在这里查看或修改；它仍能用来查找。', 'This material’s text was not stored in the book, so it cannot be read or edited here. It can still be searched.', '原文が作品に保存されていないため、ここでの閲覧や編集はできません。検索には引き続き使えます。')}
                    </Notice>
                  )
                ) : !editable ? (
                  <>
                    {documentCopy.edited && <p className="stage-kb-meta">{text('以前改过的项目副本', 'Previously edited project copy', '以前編集したプロジェクト内のコピー')}</p>}
                    <div className="stage-kb-editor stage-kb-original" role="document" aria-label={selected.role === 'reference' ? text('参考原文', 'Reference text', '参考資料の原文') : text('定稿原文', 'Finalized text', '定稿の原文')}>{documentCopy.content}</div>
                  </>
                ) : <>
                  <p className="stage-kb-meta">
                    {documentCopy.edited ? text('已改过的项目副本', 'Edited project copy', '編集済みのプロジェクト内のコピー') : text('项目副本', 'Project copy', 'プロジェクト内のコピー')}
                    {' · '}{draftUnits.amount(countDraftUnits(draftContent))}
                    {' · '}{text('修改不会影响你电脑上的原文件', 'Edits never change the original file on your computer', '編集してもパソコン上の元ファイルには影響しません。')}
                  </p>
                  <textarea
                    className="stage-kb-editor"
                    aria-label={text('项目副本内容', 'Project copy content', 'プロジェクト内のコピーの内容')}
                    value={draftContent}
                    disabled={documentBusy}
                    onChange={event => kb.setDraftContent(event.target.value)}
                  />
                </>}
            </>
          )}
        </section>

        <aside className="stage-kb-col stage-kb-search" aria-label={text('在资料里查找', 'Find in materials', '資料内を検索')}>
          <h2 className="stage-kb-search-title">{text('在资料里查找', 'Find in materials', '資料内を検索')}</h2>
          <form className="stage-kb-search-box" role="search" onSubmit={runSearch}>
            <Search size={14} aria-hidden="true" />
            <input
              className="stage-kb-search-input"
              aria-label={text('查找内容', 'Search text', '検索する内容')}
              placeholder={text('人物、地点、事件……', 'People, places, events…', '人物、場所、出来事など')}
              value={kb.searchQuery}
              onChange={event => kb.setSearchQuery(event.target.value)}
            />
            {kb.searchQuery && (
              <Button variant="icon" size="sm" aria-label={text('清除查找', 'Clear search', '検索語を消去')} onClick={clearSearch}>
                <X size={13} aria-hidden="true" />
              </Button>
            )}
            <Button type="submit" variant="secondary" size="sm" disabled={kb.searching || !kb.searchQuery.trim()}>{text('查找', 'Find', '検索')}</Button>
          </form>
          <p className="stage-kb-help">
            {hasMeaningSearch && text('可以按意思和字词查找。', 'Search by meaning and by words.', '意味や語句で検索できます。')}
            {!hasMeaningSearch && !suggestRetrievalModel && text('可以按字词查找。', 'Search by words.', '語句で検索できます。')}
            {suggestRetrievalModel && (
              <>
                {text('可以按字词查找。配置检索模型后，还能按意思查找。', 'Search by words. Set up a retrieval model to also search by meaning.', '語句で検索できます。検索モデルを設定すると、意味でも検索できます。')}
                <span className="stage-kb-search-link">
                  <Button variant="text" size="sm" onClick={openSettings}>{text('去设置', 'Open settings', '設定を開く')}</Button>
                </span>
              </>
            )}
          </p>
          {index.rebuilding ? (
            <Notice
              tone="info"
              title={rebuildTitle(text)}
              actions={<StopRebuildButton variant="secondary" projectPath={index.rebuilding.projectPath} />}
            >
              {rebuildProgressText(index.rebuilding, text, locale)}
            </Notice>
          ) : vectorless > 0 && (
            <Notice
              tone="warn"
              title={text(`有 ${vectorless} 段资料还不能按意思查找`, `${vectorless} ${pluralEn(vectorless, 'passage')} cannot be searched by meaning yet`, `資料のうち${vectorless}件はまだ意味で検索できません。`)}
              actions={(
                <>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={index.backfilling || kb.restoring || kb.clearing || kb.resolvingProtectedCopy}
                    aria-busy={index.backfilling || undefined}
                    onClick={() => void index.backfill()}
                  >
                    {index.backfilling
                      ? text('补全中…', 'Completing…', '補完中…')
                      : text('补全语义索引', 'Complete semantic index', '意味索引を補完')}
                  </Button>
                  <Button variant="text" size="sm" onClick={openSettings}>
                    {text('模型设置', 'Model settings', 'モデル設定')}
                  </Button>
                </>
              )}
            />
          )}
          {searchResults.length > 0 && (
            <div className="stage-kb-results-head">
              <span>{text(`找到 ${searchResults.length} 条`, `${searchResults.length} found`, `${searchResults.length}件見つかりました。`)}</span>
              <label>
                {text('最多显示', 'Show up to', '表示上限：')}
                <select className="pi-input stage-kb-topk" value={kb.topK} onChange={event => kb.changeLimit(Number(event.target.value))}>
                  {TOP_K_OPTIONS.map(value => <option key={value} value={value}>{text(`${value} 条`, `${value}`, `${value}件`)}</option>)}
                </select>
              </label>
            </div>
          )}
          {searchResults.length === 0 && kb.searchedQuery && !kb.searching && (
            <p className="stage-kb-help">{text('没有找到相关的资料。', 'Nothing related was found.', '関連する資料は見つかりませんでした。')}</p>
          )}
          {searchResults[0]?.rerankFallback && (
            <p className="stage-kb-help" role="status">{text('这次没能重排，结果按原顺序显示。', 'Reranking was unavailable this time, so results are in their original order.', '今回は検索結果を並べ替えられなかったため、元の順序で表示します。')}</p>
          )}
          <ol className="stage-kb-results" aria-label={text('查找结果', 'Search results', '検索結果')}>
            {searchResults.map((result, position) => {
              const from = shelves.find(({ role }) => role === result.role)
              const ShelfIcon = from?.Icon ?? FileText
              return (
                <li key={position} className="stage-kb-result">
                  <div className="stage-kb-result-source">
                    <ShelfIcon size={12} aria-hidden="true" />
                    <span>{result.fileName.replace(/\.[^.]+$/, '')}</span>
                    {from && <span className="stage-kb-result-shelf">{from.name}</span>}
                  </div>
                  <p>{highlight(result.text, kb.searchedQuery)}</p>
                </li>
              )
            })}
          </ol>
        </aside>

        <DangerConfirm
          open={pendingDocId !== null || pendingArchiveRunId !== null}
          onOpenChange={open => {
            if (!open) {
              setPendingDocId(null)
              setPendingArchiveRunId(null)
            }
          }}
          title={archiveDirty && activeArchive
            ? text('放弃未应用的文风修改？', 'Discard unapplied style edits?', '未適用の文体編集を破棄しますか？')
            : text('放弃未保存的修改？', 'Discard unsaved changes?', '未保存の変更を破棄しますか？')}
          consequence={archiveDirty && activeArchive
            ? text(
                `「${activeArchive.sourceTitle}」里的文风草稿尚未应用到本书，切换到「${pendingName ? documentName(pendingName) : (pendingArchive?.sourceTitle ?? '')}」后这些修改会丢失。`,
                `The style draft in “${activeArchive.sourceTitle}” has not been applied to this book. Switching to “${pendingName ? documentName(pendingName) : (pendingArchive?.sourceTitle ?? '')}” discards those edits.`,
                `「${activeArchive.sourceTitle}」の文体下書きはまだ作品に適用されていません。「${pendingName ? documentName(pendingName) : (pendingArchive?.sourceTitle ?? '')}」に切り替えると、その編集は失われます。`,
              )
            : text(
                `「${selected ? documentName(selected) : ''}」的项目副本有未保存的修改，切换到「${pendingName ? documentName(pendingName) : (pendingArchive?.sourceTitle ?? '')}」后这些修改会丢失。`,
                `The project copy of “${selected ? documentName(selected) : ''}” has unsaved changes. Switching to “${pendingName ? documentName(pendingName) : (pendingArchive?.sourceTitle ?? '')}” discards them.`,
                `「${selected ? documentName(selected) : ''}」のプロジェクト内のコピーに未保存の変更があります。「${pendingName ? documentName(pendingName) : (pendingArchive?.sourceTitle ?? '')}」に切り替えると、その変更は失われます。`,
              )}
          recoverability={archiveDirty && activeArchive
            ? text('丢弃后无法恢复。想保留就选「继续编辑」，再应用到本书文风。', 'This cannot be undone. Choose “Keep editing” and apply the style to keep your edits.', '破棄した編集は復元できません。残すには「編集を続ける」を選び、作品の文体に適用してください。')
            : text(`丢弃后无法恢复。想保留就选「继续编辑」，再按 ${commandLabel('s')} 保存。`, `This cannot be undone. Choose “Keep editing” and press ${commandLabel('s')} to keep them.`, `破棄した変更は復元できません。残すには「編集を続ける」を選び、${commandLabel('s')}で保存してください。`)}
          confirmLabel={text('放弃并切换', 'Discard and switch', '変更を破棄して切り替え')}
          cancelLabel={text('继续编辑', 'Keep editing', '編集を続ける')}
          onConfirm={() => {
            if (pendingArchiveRunId) {
              if (dirty) kb.discardDraft()
              setArchiveDirty(false)
              setSelectedArchiveRunId(pendingArchiveRunId)
              setPendingArchiveRunId(null)
              return
            }
            if (pendingDocId) {
              setArchiveDirty(false)
              setSelectedArchiveRunId(null)
              setPendingDocId(null)
              void kb.openDocument(pendingDocId)
            }
          }}
        />
        <DangerConfirm
          open={clearRequest !== null && clearRequest.session.leaseId === project?.sessionLease}
          onOpenChange={open => { if (!open) setClearRequest(null) }}
          title={text('清空创作资料？', 'Clear planning material?', '創作資料を消去しますか？')}
          consequence={text(
            `删除 ${clearCount} 份创作资料的副本和检索记录，包括转存的序章。保留原文件、正文、定稿检索、拆书原文和档案，以及来源不明的旧版资料。`,
            `Delete ${clearCount} planning material ${pluralEn(clearCount, 'copy', 'copies')} and their search records, including any saved prologues. Original files, manuscript, final chapters and their search records, reference texts and archives, and unidentified legacy material stay intact.`,
            `創作資料${clearCount}件のコピーと検索記録を削除します。移した序章も対象です。元ファイル、本文、定稿の検索記録、参考書の原文とアーカイブ、出所不明の旧版資料は残ります。`,
          )}
          recoverability={text(
            '无法撤销。资料不会随正文导出。要保留序章或仅在副本里做的修改，请先取消，打开资料复制全文。',
            'This cannot be undone. Materials are excluded from manuscript exports. To keep a prologue or edits made only here, cancel and copy the full text first.',
            '取り消せません。資料は本文と一緒に書き出されません。序章やコピーだけの変更を残すには、キャンセルして資料の全文をコピーしてください。',
          )}
          confirmLabel={text('清空创作资料', 'Clear planning material', '創作資料を消去')}
          cancelLabel={text('取消', 'Cancel', 'キャンセル')}
          onConfirm={() => {
            if (clearRequest) void kb.clearAll(clearRequest.session, clearRequest.ids)
          }}
        />
        <SameNameDialog conflicts={sameName.subject} onChoose={sameName.answer} />
        {kb.protectedCopy && (() => {
          const protectedCopyEmpty = !kb.protectedCopy.content.trim()
          const chapterNumber = kb.protectedCopy.chapterNumber
          return (
            <InkDialog
              open
              keepOnOutsideClick={kb.resolvingProtectedCopy}
              onOpenChange={open => { if (!open && !kb.resolvingProtectedCopy) kb.closeProtectedCopy() }}
              title={text(`第 ${chapterNumber} 章旧副本`, `Chapter ${chapterNumber} · Old copy`, `第${chapterNumber}章の旧コピー`)}
              description={protectedCopyEmpty
                ? text(
                    `这份旧副本内容为空，可直接用当前定稿重新同步第 ${chapterNumber} 章检索并消除告警。原定稿正文不变。`,
                    `This old copy is empty. You can resync search for chapter ${chapterNumber} directly from the current final text and clear this warning. Your manuscript stays unchanged.`,
                    `この旧コピーは空のため、そのまま現在の定稿で第${chapterNumber}章の検索を再同期して警告を解消できます。元の定稿本文は変わりません。`,
                  )
                : text(
                    `可将这份旧副本另存到「创作资料」书架（写作、审稿时会参考，不需要时可随时编辑或清空），再用当前定稿重新同步第 ${chapterNumber} 章检索并消除告警。原定稿正文不变。`,
                    `Save this old copy to Planning material (used during drafting and review; you can edit or clear it anytime), then resync search for chapter ${chapterNumber} from the current final text and clear this warning. Your manuscript stays unchanged.`,
                    `この旧コピーを「創作資料」の本棚に保存し（執筆・レビューで参照され、不要なときはいつでも編集・消去できます）、現在の定稿で第${chapterNumber}章の検索を再同期して警告を解消します。元の定稿本文は変わりません。`,
                  )}
              footer={(
                <>
                  <Button variant="secondary" disabled={kb.resolvingProtectedCopy} onClick={kb.closeProtectedCopy}>
                    {text('关闭', 'Close', '閉じる')}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={kb.resolvingProtectedCopy || kb.restoring || kb.clearing || Boolean(kb.protectedCopy.reloadFailed)}
                    aria-busy={kb.resolvingProtectedCopy || undefined}
                    onClick={() => void kb.resolveProtectedCopy()}
                  >
                    {kb.resolvingProtectedCopy
                      ? text('同步中…', 'Syncing…', '同期中…')
                      : protectedCopyEmpty
                        ? text('覆盖同步定稿', 'Overwrite and sync', '定稿で上書き同期')
                        : text('另存为创作资料并覆盖同步', 'Save to planning material and sync', '創作資料に保存して上書き同期')}
                  </Button>
                </>
              )}
            >
              {kb.protectedCopy.reloadError && (
                <Notice tone="danger" title={text('旧副本已变化，未能重新读取', 'Could not reload the latest old copy', '旧コピーを再読み込みできませんでした')}>
                  {kb.protectedCopy.reloadError}
                </Notice>
              )}
              <textarea className="stage-kb-editor" readOnly rows={10} aria-label={text('旧副本全文', 'Old copy text', '旧コピーの全文')} value={kb.protectedCopy.content} />
            </InkDialog>
          )
        })()}
        <InkDialog
          open={extraction.subject !== null}
          onOpenChange={open => { if (!open) extraction.answer(false) }}
          title={text('把资料发给模型提取角色卡？', 'Send the material to extract character cards?', '資料をモデルに送信して人物カードを抽出しますか？')}
          description={text('资料已存进这部作品的本地知识库。', 'The material is now stored in this book’s local knowledge base.', '資料はこの作品のローカルのナレッジベースに保存されました。')}
          footer={(
            <>
              <Button variant="secondary" onClick={() => extraction.answer(false)}>{text('取消', 'Cancel', 'キャンセル')}</Button>
              <Button variant="primary" onClick={() => extraction.answer(true)}>{text('发送并提取', 'Send and extract', '送信して抽出')}</Button>
            </>
          )}
        >
          <p className="pi-dialog-text">{text(
            `继续的话，本次选中的全部文字会发给「${extraction.subject?.name ?? ''}」（${extraction.subject?.modelName ?? ''}，${extraction.subject?.baseUrl ?? ''}），用来提取可编辑的角色卡。`,
            `If you continue, all selected text is sent to “${extraction.subject?.name ?? ''}” (${extraction.subject?.modelName ?? ''}, ${extraction.subject?.baseUrl ?? ''}) to extract editable character cards.`,
            `続けると、今回選択した全文を「${extraction.subject?.name ?? ''}」（${extraction.subject?.modelName ?? ''}、${extraction.subject?.baseUrl ?? ''}）に送信し、編集可能な人物カードを抽出します。`,
          )}</p>
        </InkDialog>
      </div>
    </div>
  )
}
