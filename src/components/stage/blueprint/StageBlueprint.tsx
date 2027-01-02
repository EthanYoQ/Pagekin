import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { BookOpen, ListChecks, MoreHorizontal, ScanSearch, Sparkles } from 'lucide-react'
import { blueprintWritePrefill } from '../../../services/chapter-write-launch'
import { blueprintRenameRefreshRequiredError, type ChapterBlueprint, type DirectoryWorkflowParams } from '../../../services/workflows/directory-workflow'
import {
  pendingRippleProposalsCount,
  useBlueprintRippleDraftStore,
  type BlueprintRippleDraftProposal,
} from '../../../stores/blueprint-ripple-draft-store'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useEditorStore } from '../../../stores/editor-store'
import { useProjectStore } from '../../../stores/project-store'
import { useStageStore } from '../../../stores/navigation/stage-store'
import { CHAPTER_CARD_TAB_ID, discardChapterCardProjectDraft, getChapterCardProjectDraft, parseChapterCardDraftLedger, persistChapterCardDraftLedger } from '../../editor/chapter-card-draft-ledger'
import { useChapterBlueprints } from '../../editor/use-chapter-blueprints'
import { Button } from '../../ui/Button'
import { DangerConfirm } from '../../ui/DangerConfirm'
import { EmptyState } from '../../ui/EmptyState'
import { InlineConfirm } from '../../ui/InlineConfirm'
import { Menu } from '../../ui/Menu'
import { Notice } from '../../ui/Notice'
import { InkDialog } from '../InkDialog'
import { runBlueprintSingleFieldPatch } from '../shared/run-targeted-patch'
import { useStageView } from '../use-stage-work'
import WriteChapterPopover from '../write/WriteChapterPopover'
import BlueprintContinuityNotices from './BlueprintContinuityNotices'
import { useBlueprintContinuityNotice } from './use-blueprint-continuity-notice'
import { useBlueprintAiCheck, type AiFinding } from './use-blueprint-ai-check'
import { BlueprintAiSummary } from './BlueprintAiCheckParts'
import BatchWriteDialog from './BatchWriteDialog'
import BlueprintCard from './BlueprintCard'
import BlueprintPlanList from './BlueprintPlanList'
import { defaultRippleBatchRange, type BlueprintRippleField } from '../../../shared/blueprint-ripple-patch'
import BlueprintRippleDialog from './BlueprintRippleDialog'
import GapNotice, { type GapTrash } from './GapNotice'
import { useChapterTrash, type ChapterTrash } from '../trash/use-chapter-trash'
import GenerateBlueprintsDialog from './GenerateBlueprintsDialog'
import InferFinalizedBlueprintsDialog from './InferFinalizedBlueprintsDialog'
import { useFinalizedBlueprintInference } from './use-finalized-blueprint-inference'
import { pluralEn } from '../../../shared/plural-en'
import { acknowledgeBlueprintRenameRefresh, armBlueprintRenameReconcilerRetry, clearFailedBlueprintRenameReconcilers, getPendingBlueprintRenameRefreshSnapshot, isBlueprintEditorLockedForRename, markBlueprintEditorRefreshFailed, registerMountedBlueprintEditor, subscribeBlueprintRenameRefresh } from '../../../shared/blueprint-rename-refresh'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import {
  projectSessionContextFromProject,
  sameProjectPathKey,
  sameProjectSessionContext,
} from '../../../shared/project-session-context'
import type { ChapterGap } from '../../../shared/chapter-sequence'

function activePendingRevision(session: ProjectSessionContext | null): number | null {
  const snapshot = session ? getPendingBlueprintRenameRefreshSnapshot() : null
  return snapshot && sameProjectSessionContext(snapshot.projectSession, session) ? snapshot.revision : null
}

function hasDirtyChapterCardLedgerDraft(rawLedger: string | undefined, projectKey: string): boolean {
  const ledger = parseChapterCardDraftLedger(rawLedger)
  const draft = getChapterCardProjectDraft(ledger, projectKey) ?? ledger.projects.find(project => sameProjectPathKey(project.projectKey, projectKey))
  return Boolean(draft && draft.dirtyChapterNumbers.length > 0)
}

function trashedInGap(gap: ChapterGap, trash: ChapterTrash | null): GapTrash {
  if (!trash) return 'unknown'
  for (let chapterNumber = gap.from; chapterNumber <= gap.to; chapterNumber++) {
    const entry = trash.byChapter.get(chapterNumber)
    if (entry) return entry
  }
  return trash.stale ? 'unknown' : null
}

type Ask =
  | { kind: 'overwrite' | 'warning'; message?: string; resolve: (ok: boolean) => void }
  | { kind: 'delete'; chapterNumber: number }
  | { kind: 'clear' | 'legacy' | 'discard-rename-draft' }

export default function StageBlueprint({ projectKey, initialChapterNumber, selectRequest }: {
  projectKey: string
  initialChapterNumber?: number
  selectRequest?: number
}) {
  const text = useLocaleStore(s => s.text)
  const continuity = useBlueprintContinuityNotice(projectKey)
  const { clear: clearContinuity } = continuity
  const currentProject = useProjectStore(s => s.currentProject)
  const pendingRenameRefresh = useSyncExternalStore(subscribeBlueprintRenameRefresh, getPendingBlueprintRenameRefreshSnapshot)
  const editorId = useId()
  const latestRef = useRef<{ session: ProjectSessionContext | null; blueprints: ChapterBlueprint[]; ready: boolean }>({ session: null, blueprints: [], ready: false })
  const [reloadAttemptSeq, setReloadAttemptSeq] = useState(0)
  const refreshAttemptRef = useRef<{ revision: number | null; baselineBlueprints: ChapterBlueprint[]; projectDataReadyAtStart: boolean; adoptedRemote: boolean } | null>(null)
  const lastSettledRef = useRef<{ session: ProjectSessionContext; revision: number } | null>(null)
  const startRefreshAttempt = useCallback(() => {
    const { session, blueprints, ready } = latestRef.current
    refreshAttemptRef.current = { revision: activePendingRevision(session), baselineBlueprints: blueprints, projectDataReadyAtStart: ready, adoptedRemote: false }
    setReloadAttemptSeq(seq => seq + 1)
  }, [])
  const handleExternalRefresh = useCallback(() => { clearContinuity(); startRefreshAttempt() }, [clearContinuity, startRefreshAttempt])
  const plan = useChapterBlueprints({ projectKey, initialChapterNumber, selectRequest, onSaved: (session, saved) => void continuity.check(session, saved), onExternalRefresh: handleExternalRefresh })
  const resolveLiveSession = useCallback((fallback: ProjectSessionContext | null = latestRef.current.session) => {
    const live = projectSessionContextFromProject(useProjectStore.getState().currentProject)
    return live && sameProjectPathKey(live.projectPath, projectKey) ? live : fallback
  }, [projectKey])
  const reloadPlan = plan.reload
  const reloadBlueprints = useCallback(() => { startRefreshAttempt(); return reloadPlan() }, [reloadPlan, startRefreshAttempt])
  const manualReloadBlueprints = useCallback(() => {
    const session = resolveLiveSession()
    if (session) armBlueprintRenameReconcilerRetry(session)
    return reloadBlueprints()
  }, [resolveLiveSession, reloadBlueprints])
  const recoverFromRenameReconciliationFailure = useCallback((discardDraft: boolean) => {
    const session = resolveLiveSession()
    if (!session) return
    const store = useEditorStore.getState()
    if (discardDraft) {
      const ledger = parseChapterCardDraftLedger(store.draftLedgers[CHAPTER_CARD_TAB_ID])
      const nextLedger = ledger.projects
        .filter(project => sameProjectPathKey(project.projectKey, projectKey))
        .reduce((current, project) => discardChapterCardProjectDraft(current, project.projectKey), ledger)
      persistChapterCardDraftLedger(store, nextLedger)
    } else if (hasDirtyChapterCardLedgerDraft(store.draftLedgers[CHAPTER_CARD_TAB_ID], projectKey)) {
      return
    }
    clearFailedBlueprintRenameReconcilers(session)
    void reloadBlueprints()
  }, [projectKey, resolveLiveSession, reloadBlueprints])
  const effectiveStateCoverage = useMemo(() => {
    if (plan.unsavedChapterNumbers.size === 0) return continuity.stateCoverage
    const dropUnsaved = <T,>(source: ReadonlyMap<number, T>) =>
      new Map([...source].filter(([chapter]) => !plan.unsavedChapterNumbers.has(chapter)))
    return {
      coveredByChapter: dropUnsaved(continuity.stateCoverage.coveredByChapter),
      visibleByChapter: dropUnsaved(continuity.stateCoverage.visibleByChapter),
    }
  }, [continuity.stateCoverage, plan.unsavedChapterNumbers])
  const ai = useBlueprintAiCheck(projectKey, plan.blueprints, effectiveStateCoverage)
  const inference = useFinalizedBlueprintInference({
    projectKey,
    blueprints: plan.blueprints,
    unsavedChapterNumbers: plan.unsavedChapterNumbers,
    nextWriteChapter: plan.nextWriteChapter,
    chapterGaps: plan.chapterGaps,
  })
  const trash = useChapterTrash()
  const { chapters } = useStageView()
  const rows = useMemo(() => new Map(chapters.map(row => [row.number, row])), [chapters])
  const writeRequest = useStageStore(s => s.writeRequest)
  const rippleDraftSession = useBlueprintRippleDraftStore(s => s.session)
  const rippleDraft = useBlueprintRippleDraftStore(s => s.draft)
  const [generateOpen, setGenerateOpen] = useState(false)
  const [batchOpen, setBatchOpen] = useState(false)
  const [rippleRange, setRippleRange] = useState<{
    start: number
    end: number
    instruction?: string
    targetField?: BlueprintRippleField | null
    restoreSavedDraft?: boolean
  } | null>(null)
  const [discardingRippleDraft, setDiscardingRippleDraft] = useState<BlueprintRippleDraftProposal | null>(null)
  const discardRippleDraftRef = useRef<HTMLButtonElement | null>(null)
  const [ask, setAsk] = useState<Ask | null>(null)

  const currentProjectSession = useMemo(() => {
    const session = projectSessionContextFromProject(currentProject)
    return session && sameProjectPathKey(session.projectPath, projectKey) ? session : null
  }, [currentProject, projectKey])
  const sessionProjectId = currentProjectSession?.projectId ?? null
  const sessionLeaseId = currentProjectSession?.leaseId ?? null
  const sessionProjectPath = currentProjectSession?.projectPath ?? null

  useEffect(() => {
    if (!sessionProjectId || !sessionLeaseId || !sessionProjectPath) return
    return registerMountedBlueprintEditor({ projectId: sessionProjectId, leaseId: sessionLeaseId, projectPath: sessionProjectPath }, editorId).unregister
  }, [editorId, sessionProjectId, sessionLeaseId, sessionProjectPath])

  useEffect(() => {
    latestRef.current = { session: currentProjectSession, blueprints: plan.blueprints, ready: plan.projectDataReady }
    if (plan.loading) {
      if (!refreshAttemptRef.current) {
        refreshAttemptRef.current = { revision: activePendingRevision(currentProjectSession), baselineBlueprints: plan.blueprints, projectDataReadyAtStart: plan.projectDataReady, adoptedRemote: false }
      } else if (plan.projectDataReady && (!refreshAttemptRef.current.projectDataReadyAtStart || plan.blueprints !== refreshAttemptRef.current.baselineBlueprints)) {
        refreshAttemptRef.current.adoptedRemote = true
      }
      return
    }
    const latestSnapshot = currentProjectSession ? getPendingBlueprintRenameRefreshSnapshot() : null
    const latestForSession = latestSnapshot && currentProjectSession && sameProjectSessionContext(latestSnapshot.projectSession, currentProjectSession)
      ? latestSnapshot
      : null
    if (!currentProjectSession || !latestForSession) {
      refreshAttemptRef.current = null
      lastSettledRef.current = null
      return
    }
    const latestRevision = latestForSession.revision
    const attempt = refreshAttemptRef.current
    if (!attempt) {
      const settled = lastSettledRef.current
      if (
        settled
        && sameProjectSessionContext(settled.session, currentProjectSession)
        && latestRevision > settled.revision
        && !latestForSession.hasFailedReconciler
        && isBlueprintEditorLockedForRename(currentProjectSession, editorId)
      ) {
        void reloadBlueprints()
      }
      return
    }
    refreshAttemptRef.current = null
    if (attempt.revision === null) return
    if (latestRevision > attempt.revision && isBlueprintEditorLockedForRename(currentProjectSession, editorId)) {
      void reloadBlueprints()
      return
    }
    lastSettledRef.current = { session: currentProjectSession, revision: attempt.revision }
    const adoptedRemote = attempt.adoptedRemote || (plan.projectDataReady && (!attempt.projectDataReadyAtStart || plan.blueprints !== attempt.baselineBlueprints))
    if (adoptedRemote) acknowledgeBlueprintRenameRefresh(currentProjectSession, editorId, attempt.revision)
    else markBlueprintEditorRefreshFailed(currentProjectSession, editorId, attempt.revision)
  }, [plan.loading, plan.blueprints, plan.projectDataReady, pendingRenameRefresh, currentProjectSession, editorId, reloadAttemptSeq, reloadBlueprints])

  const staleForRename = useSyncExternalStore(subscribeBlueprintRenameRefresh, () => isBlueprintEditorLockedForRename(currentProjectSession, editorId))
  const isStaleForRename = () => isBlueprintEditorLockedForRename(resolveLiveSession(currentProjectSession), editorId)
  const unlessStale = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => { if (!isStaleForRename()) fn(...args) }
  const chapterCardDraftLedgerRaw = useEditorStore(s => s.draftLedgers[CHAPTER_CARD_TAB_ID])
  const hasUnsavedBlueprintDraft = useMemo(() => plan.dirty || hasDirtyChapterCardLedgerDraft(chapterCardDraftLedgerRaw, projectKey), [plan.dirty, chapterCardDraftLedgerRaw, projectKey])
  const pendingForCurrentSession = Boolean(currentProjectSession && pendingRenameRefresh && sameProjectSessionContext(pendingRenameRefresh.projectSession, currentProjectSession))
  const renameReconciliationExhausted = Boolean(pendingForCurrentSession && pendingRenameRefresh!.hasExhaustedReconciler)
  const renameRefreshFailed = Boolean(pendingForCurrentSession && (pendingRenameRefresh!.failedEditorIds.has(editorId) || pendingRenameRefresh!.hasFailedReconciler))

  const savedRippleDraft = useMemo(() => {
    if (!currentProjectSession || !rippleDraft || !sameProjectSessionContext(rippleDraftSession, currentProjectSession)) {
      return null
    }
    return pendingRippleProposalsCount(rippleDraft) > 0 ? rippleDraft : null
  }, [currentProjectSession, rippleDraft, rippleDraftSession])

  const savedRipplePendingCount = pendingRippleProposalsCount(savedRippleDraft)
  const confirmDiscardRippleDraft = savedRippleDraft !== null && discardingRippleDraft === savedRippleDraft

  const finalizedChapters = useMemo(() => new Set(chapters.filter(row => row.hasFinal).map(row => row.number)), [chapters])
  const draftedChapters = useMemo(() => new Set(chapters.filter(row => row.draft && row.draft.status !== 'finalized').map(row => row.number)), [chapters])
  const warnChapters = useMemo(() => {
    const chaptersWithWarnings = new Set<number>()
    for (const finding of ai.findings) chaptersWithWarnings.add(finding.chapterNumber)
    for (const blueprint of plan.blueprints) {
      const ch = blueprint.chapterNumber
      if (continuity.findings(ch).length > 0) chaptersWithWarnings.add(ch)
      if (!plan.unsavedChapterNumbers.has(ch) && continuity.stateFindings(ch).length > 0) chaptersWithWarnings.add(ch)
    }
    return chaptersWithWarnings
  }, [ai.findings, continuity, plan.blueprints, plan.unsavedChapterNumbers])

  const openToolbarRipple = () => {
    if (isStaleForRename()) return
    if (savedRippleDraft) {
      setDiscardingRippleDraft(null)
      setRippleRange({
        start: savedRippleDraft.startChapter,
        end: savedRippleDraft.endChapter,
        restoreSavedDraft: true,
      })
      return
    }
    const range = defaultRippleBatchRange(
      plan.blueprints.map(item => item.chapterNumber),
      selected?.chapterNumber,
    )
    if (range) setRippleRange(range)
  }

  const resumeSavedRipple = () => {
    if (isStaleForRename() || !savedRippleDraft) return
    setDiscardingRippleDraft(null)
    setRippleRange({
      start: savedRippleDraft.startChapter,
      end: savedRippleDraft.endChapter,
      restoreSavedDraft: true,
    })
  }

  const discardSavedRipple = () => {
    setDiscardingRippleDraft(null)
    if (currentProjectSession) {
      useBlueprintRippleDraftStore.getState().clearDraft(currentProjectSession)
    }
  }

  const openFindingRipple = (finding: AiFinding) => {
    if (isStaleForRename()) return
    const range = defaultRippleBatchRange(
      plan.blueprints.map(item => item.chapterNumber),
      finding.chapterNumber,
    )
    const start = range?.start ?? finding.chapterNumber
    const end = range?.end ?? finding.chapterNumber
    const detail = finding.points
      .map(point => text(
        `${point.issue}（建议：${point.suggestion}）`,
        `${point.issue} (Suggestion: ${point.suggestion})`,
        `${point.issue}（提案：${point.suggestion}）`,
      ))
      .join(text('；', '; ', '；'))
    const instruction = text(
      `修正第 ${finding.chapterNumber} 章问题：${detail}`,
      `Fix chapter ${finding.chapterNumber} issue: ${detail}`,
      `第${finding.chapterNumber}章の指摘を修正：${detail}`,
    )
    setRippleRange({ start, end, instruction })
  }

  const next = plan.nextWritableBlueprint
  const count = plan.blueprints.length
  const selected = plan.selected
  const deleting = ask?.kind === 'delete' ? ask.chapterNumber : null
  const writable = useMemo(() => new Set(plan.writableChapters), [plan.writableChapters])
  const firstUnexplainedGap = plan.chapterGaps.find(gap => gap.cause === 'unexplained')

  const { clearExempted } = continuity
  const clearAiExempted = ai.clearExempted
  useEffect(() => { clearExempted(); clearAiExempted() }, [clearExempted, clearAiExempted, selected?.chapterNumber])

  useEffect(() => {
    if (plan.loading || !writeRequest || writable.has(writeRequest.chapterNumber)) return
    useStageStore.setState({ writeRequest: null })
  }, [plan.loading, writeRequest, writable])

  const confirmWith = (kind: 'overwrite' | 'warning', message?: string) =>
    new Promise<boolean>(resolve => setAsk({ kind, message, resolve }))

  const settle = (ok: boolean) => {
    if (ask && 'resolve' in ask) ask.resolve(ok)
    setAsk(null)
  }

  const generate = async (params: DirectoryWorkflowParams) => {
    if (isStaleForRename()) return false
    setGenerateOpen(false)
    try {
      const started = params.mode === 'full' && count > 0 && !(await confirmWith('overwrite'))
        ? false
        : await plan.generateBlueprints(params, message => confirmWith('warning', message))
      if (!started) setGenerateOpen(true)
      return started
    } catch (error) {
      setGenerateOpen(true)
      throw error
    }
  }

  if (plan.loading && !plan.projectDataReady) {
    return <div className="stage-bp-loading" role="status">{text('正在读取章节蓝图…', 'Loading chapter blueprints…', '章のブループリントを読み込み中…')}</div>
  }

  if (!plan.projectMatches) {
    return (
      <EmptyState
        icon={<BookOpen aria-hidden />}
        heading={text('这个标签属于另一部作品', 'This tab belongs to another book', 'このタブは別の作品のものです')}
        description={text('切回原来的作品后继续编辑蓝图。', 'Switch back to that book to keep editing its blueprints.', '元の作品に戻ると、ブループリントの編集を続けられます。')}
        action={null}
      />
    )
  }

  const generateButton = (
    <Button
      variant={next ? 'secondary' : 'primary'}
      disabled={staleForRename || !plan.projectDataReady || Boolean(plan.authorityError)}
      onClick={() => { if (!isStaleForRename()) setGenerateOpen(true) }}
    >
      <Sparkles size={15} aria-hidden />{text('AI 生成蓝图', 'Generate blueprints', 'AIでブループリントを生成')}
    </Button>
  )

  return (
    <div className="stage-bp" aria-busy={plan.loading}>
      <header className="stage-bp-head">
        <div className="stage-bp-heading">
          <div className="stage-bp-kicker">
            <span className="stage-bp-numeral" aria-hidden="true">iii</span>
            <span className="stage-bp-eyebrow">{text('第三步 · 蓝图', 'Step three · Blueprint', 'ステップ3 · ブループリント')}</span>
          </div>
          <h1 className="stage-bp-h1">{text('逐章规划', 'Chapter by chapter', '章ごとの計画')}</h1>
        </div>
        <div className="stage-bp-actions">
          <Menu
            label={text('更多蓝图操作', 'More blueprint actions', 'ブループリントのその他の操作')}
            icon={<MoreHorizontal size={16} aria-hidden />}
            align="end"
            groups={[
              { id: 'edit', items: [
                { id: 'add', label: text('新建章节', 'New chapter', '章を新規作成'), onSelect: unlessStale(plan.addChapter),
                  disabled: staleForRename || !plan.projectDataReady || plan.nextWriteChapter === null || Boolean(plan.authorityError) },
                { id: 'ripple-multi', label: text('按指令微调多章…', 'Ripple-patch chapters…', '指示で複数章を部分調整…'), onSelect: openToolbarRipple,
                  disabled: staleForRename || count === 0 || !plan.projectDataReady || plan.saving },
                { id: 'save-all', label: text('保存全部', 'Save all', 'すべて保存'), onSelect: unlessStale(() => void plan.saveAll()), disabled: staleForRename || !plan.dirty || plan.saving },
                { id: 'reload', label: text('重新加载蓝图', 'Reload blueprints', 'ブループリントを再読み込み'), onSelect: () => void manualReloadBlueprints() },
                {
                  id: 'infer-finalized',
                  label: inference.running
                    ? text('反推缺蓝图的定稿章中…', 'Inferring missing finalized blueprints…', '定稿章の不足ブループリントを推定中…')
                    : text('为缺蓝图的定稿章反推蓝图…', 'Infer blueprints for finalized chapters…', '定稿章の不足ブループリントを推定…'),
                  onSelect: unlessStale(() => void inference.open()),
                  disabled:
                    staleForRename
                    || !plan.projectDataReady
                    || Boolean(plan.authorityError)
                    || inference.missingChapterNumbers.length === 0
                    || plan.dirty
                    || plan.saving
                    || inference.running,
                },
              ] },
              { id: 'danger', tone: 'danger', label: text('危险', 'Danger', '危険な操作'), items: [
                { id: 'clear', label: text('清空全部蓝图…', 'Clear all blueprints…', 'ブループリントをすべて消去…'), onSelect: unlessStale(() => setAsk({ kind: 'clear' })),
                  disabled: staleForRename || plan.saving || count === 0 || !plan.projectDataReady },
              ] },
            ]}
          />
          {count > 0 && plan.dirty && (
            <span className="stage-bp-ai-note">
              {text('先保存蓝图，再做 AI 检查', 'Save your blueprints before an AI check', 'ブループリントを保存してから「AIチェック」を選んでください。')}
            </span>
          )}
          {count > 0 && (
            <Button variant="secondary" disabled={staleForRename || !plan.projectDataReady || plan.dirty || ai.status.kind === 'running'} onClick={unlessStale(() => void ai.run())}>
              <ScanSearch size={15} aria-hidden />{ai.status.kind === 'running' ? text('检查中…', 'Checking…', 'チェック中…') : text('AI 检查', 'AI check', 'AIチェック')}
            </Button>
          )}
          {count > 0 && generateButton}
          {next && (
            <Button variant="secondary" disabled={staleForRename} onClick={unlessStale(() => setBatchOpen(true))}>
              <ListChecks size={15} aria-hidden />{text('批量创作…', 'Batch write…', '一括執筆…')}
            </Button>
          )}
          {next && (
            <WriteChapterPopover
              key={next.chapterNumber}
              chapterNumber={next.chapterNumber}
              blueprint={blueprintWritePrefill(next)}
              label={text(`写第 ${next.chapterNumber} 章`, `Write chapter ${next.chapterNumber}`, `第${next.chapterNumber}章を執筆`)}
              disabled={staleForRename}
            />
          )}
        </div>
      </header>

      {savedRippleDraft && !rippleRange && (
        <Notice
          tone="info"
          title={savedRippleDraft.startChapter === savedRippleDraft.endChapter
            ? text(
                `有一份待确认的蓝图微调提案（第 ${savedRippleDraft.startChapter} 章）`,
                `An unapplied blueprint patch proposal is ready (Chapter ${savedRippleDraft.startChapter})`,
                `未適用のブループリント調整提案があります（第${savedRippleDraft.startChapter}章）`,
              )
            : text(
                `有一份待确认的蓝图微调提案（第 ${savedRippleDraft.startChapter}–${savedRippleDraft.endChapter} 章，待确认 ${savedRipplePendingCount} 章）`,
                `An unapplied blueprint patch proposal is ready (Chapters ${savedRippleDraft.startChapter}–${savedRippleDraft.endChapter}, ${savedRipplePendingCount} pending)`,
                `未適用のブループリント調整提案があります（第${savedRippleDraft.startChapter}〜${savedRippleDraft.endChapter}章、未確認${savedRipplePendingCount}章）`,
              )}
          actions={confirmDiscardRippleDraft ? (
            <InlineConfirm
              message={text(
                '放弃后这份未应用的蓝图微调提案将清空。',
                'Discarding clears this unapplied blueprint patch proposal.',
                '破棄すると、この未適用のブループリント調整提案は消去されます。',
              )}
              cancelLabel={text('保留', 'Keep', '残す')}
              confirmLabel={text('放弃提案', 'Discard proposal', '提案を破棄')}
              onConfirm={discardSavedRipple}
              onCancel={() => setDiscardingRippleDraft(null)}
              returnFocusRef={discardRippleDraftRef}
            />
          ) : (
            <>
              <Button variant="secondary" size="sm" disabled={staleForRename} onClick={resumeSavedRipple}>
                {text('继续查看提案', 'Resume proposal', '提案を再開')}
              </Button>
              <Button
                ref={discardRippleDraftRef}
                variant="text"
                size="sm"
                onClick={() => setDiscardingRippleDraft(savedRippleDraft)}
              >
                {text('放弃提案…', 'Discard proposal…', '提案を破棄…')}
              </Button>
            </>
          )}
        >
          {text(
            '切换去核对正文、角色或设定后，提案和已勾选字段都会保留。',
            'Your proposal and field selections stay saved while you check drafts, characters, or setup.',
            '本文や人物、設定を確認してから戻っても、提案と選択した項目はそのまま保持されます。',
          )}
        </Notice>
      )}

      {plan.planningRecovery && (
        <Notice
          tone="info"
          title={text('有一份蓝图恢复稿', 'A blueprint recovery draft is available', 'ブループリントの復元稿があります')}
          actions={<Button variant="secondary" size="sm" disabled={staleForRename} onClick={unlessStale(plan.openPlanningRecovery)}>{text('编辑恢复稿', 'Edit recovery draft', '復元稿を編集')}</Button>}
        >
          {text('上次生成蓝图时中断，恢复出了一部分。保存恢复稿才会替换现有蓝图，也可以在恢复稿里接着生成缺的章节。',
            'The last blueprint generation stopped partway. Saving the recovery draft replaces the current blueprints; you can also generate the missing chapters from it.',
            '前回の生成が中断し、ブループリントの一部を復元しました。既存のブループリントは復元稿を保存した時点で置き換わり、不足分は復元稿から続けて生成できます。')}
        </Notice>
      )}

      {plan.chapterGaps.map(gap => (
        <GapNotice
          key={gap.from}
          gap={gap}
          blueprint={plan.blueprints.find(blueprint => blueprint.chapterNumber === gap.from) ?? null}
          unsaved={plan.unsavedChapterNumbers.has(gap.from)}
          trashed={trashedInGap(gap, trash)}
          disabled={staleForRename}
          onWrite={unlessStale(plan.writeChapter)}
          onAddBlueprint={unlessStale(plan.addGapBlueprint)}
          clearAction={gap === firstUnexplainedGap && (
            <Button variant="text" size="sm" disabled={staleForRename || plan.recoveringLegacyImportedText} onClick={unlessStale(() => setAsk({ kind: 'legacy' }))}>
              {plan.recoveringLegacyImportedText ? text('清除中…', 'Clearing…', '消去中…') : text('清除误导入正文…', 'Clear imported text…', '誤って取り込んだ本文を消去…')}
            </Button>
          )}
        />
      ))}

      {renameReconciliationExhausted ? (
        <Notice
          tone="warn"
          title={text(
            '角色已改名，草稿同步未完成',
            'A character was renamed, and draft sync could not finish',
            '人物名の変更後、草稿の同期が完了していません',
          )}
          actions={(
            <>
              <Button variant="secondary" size="sm" disabled={plan.loading} onClick={() => void manualReloadBlueprints()}>
                {text('重新加载蓝图', 'Reload blueprints', 'ブループリントを再読み込み')}
              </Button>
              {hasUnsavedBlueprintDraft ? (
                <Button variant="text" size="sm" disabled={plan.loading} onClick={() => setAsk({ kind: 'discard-rename-draft' })}>
                  {text('放弃未保存草稿…', 'Discard unsaved draft…', '未保存の草稿を破棄…')}
                </Button>
              ) : (
                <Button variant="text" size="sm" disabled={plan.loading} onClick={() => recoverFromRenameReconciliationFailure(false)}>
                  {text('载入最新蓝图', 'Load latest blueprints', '最新のブループリントを読み込む')}
                </Button>
              )}
            </>
          )}
        >
          {hasUnsavedBlueprintDraft
            ? text(
                '草稿未同步新名，已暂停保存。请重新加载或放弃草稿。',
                'Draft sync failed, so saving is paused. Reload or discard the draft.',
                '草稿に新名を反映できず保存を停止中です。再読み込みか草稿破棄を選んでください。',
              )
            : text(
                '改名同步未完成，已暂停保存。请重新加载或载入最新蓝图。',
                'Rename sync did not finish, so saving is paused. Reload or load the latest blueprints.',
                '名前変更の同期が未完了のため保存を停止中です。再読み込みか最新版を読み込んでください。',
              )}
        </Notice>
      ) : renameRefreshFailed ? (
        <Notice
          tone="warn"
          title={text('角色已改名，请先重新加载蓝图', 'A character was renamed. Reload blueprints first', '人物名が変更されました。先にブループリントを再読み込みしてください')}
          actions={(
            <Button variant="secondary" size="sm" disabled={plan.loading} onClick={() => void manualReloadBlueprints()}>
              {text('重新加载蓝图', 'Reload blueprints', 'ブループリントを再読み込み')}
            </Button>
          )}
        >
          {text(
            '蓝图刷新未成功，已暂停编辑与保存以免旧名覆盖。请先重新加载。',
            'Blueprint refresh failed, so editing and saving are paused to protect updated names. Reload first.',
            '再読み込みに失敗したため編集と保存を一時停止しています。先に再読み込みしてください。',
          )}
        </Notice>
      ) : plan.projectDataReady && plan.authorityError && (
        <Notice tone="warn" title={text('暂时无法确定下一章', 'The next chapter cannot be determined', '次の章をまだ特定できません')}>{plan.authorityError}</Notice>
      )}

      <BlueprintAiSummary ai={ai} onSelectChapter={chapter => plan.setSelectedIdx(plan.blueprints.findIndex(blueprint => blueprint.chapterNumber === chapter))} />

      {count === 0 ? (
        <div className="stage-bp-empty">
          <EmptyState
            icon={<BookOpen aria-hidden />}
            heading={text('还没有章节蓝图', 'No chapter blueprints yet', '章のブループリントはまだありません')}
            description={inference.missingChapterNumbers.length > 0
              ? text('作品已有定稿章节。可以按已定稿正文反推缺失蓝图，或按情节大纲让 AI 逐章规划。',
                'This book already has finalized chapters. Infer missing blueprints from their finished text, or let AI plan from the plot outline.',
                'この作品には定稿済みの章があります。定稿済みの本文から不足ブループリントを推定するか、アウトラインからAIに計画させられます。')
              : text('按情节大纲让 AI 逐章规划；也可以在「更多蓝图操作」里自己新建第一章。',
                'Let AI plan each chapter from the plot outline, or add the first chapter yourself from “More blueprint actions”.',
                'プロットのアウトラインに沿ってAIに章ごとの計画を任せるか、「ブループリントのその他の操作」から第1章を自分で作成できます。')}
            action={inference.missingChapterNumbers.length > 0 ? (
              <div className="stage-bp-empty-actions">
                {generateButton}
                <Button
                  variant="secondary"
                  disabled={staleForRename || !plan.projectDataReady || Boolean(plan.authorityError) || plan.dirty || plan.saving || inference.running}
                  onClick={unlessStale(() => void inference.open())}
                >
                  {inference.running
                    ? text('反推缺蓝图的定稿章中…', 'Inferring missing finalized blueprints…', '定稿章の不足ブループリントを推定中…')
                    : text('为缺蓝图的定稿章反推蓝图…', 'Infer blueprints for finalized chapters…', '定稿章の不足ブループリントを推定…')}
                </Button>
              </div>
            ) : generateButton}
          />
        </div>
      ) : (
        <div className="stage-bp-body">
          <BlueprintPlanList
            blueprints={plan.blueprints}
            rows={rows}
            selectedIdx={plan.selectedIdx}
            writableChapters={writable}
            warnChapters={warnChapters}
            onSelect={plan.setSelectedIdx}
          />
          {selected && (
            <BlueprintCard
              projectKey={projectKey}
              blueprint={selected}
              previous={plan.blueprints.find(item => item.chapterNumber === selected.chapterNumber - 1)}
              row={rows.get(selected.chapterNumber)}
              saving={plan.saving}
              locked={staleForRename}
              notices={(
                <BlueprintContinuityNotices
                  chapterNumber={selected.chapterNumber}
                  notice={continuity}
                  ai={ai}
                  unsavedChapterNumbers={plan.unsavedChapterNumbers}
                  onRipplePatch={staleForRename ? undefined : openFindingRipple}
                />
              )}
              onField={unlessStale(plan.updateField)}
              onSave={unlessStale(() => void plan.saveOne())}
              onDelete={unlessStale(() => setAsk({ kind: 'delete', chapterNumber: selected.chapterNumber }))}
              onRipplePatch={() => {
                if (isStaleForRename()) return
                const sameSingleChapter = savedRippleDraft
                  && savedRippleDraft.startChapter === selected.chapterNumber
                  && savedRippleDraft.endChapter === selected.chapterNumber
                setRippleRange({
                  start: selected.chapterNumber,
                  end: selected.chapterNumber,
                  ...(sameSingleChapter ? { restoreSavedDraft: true } : {}),
                })
              }}
              onPatchField={(field, instruction, modelId, signal) => isStaleForRename()
                ? Promise.reject(blueprintRenameRefreshRequiredError(currentInterfaceLocale()))
                : runBlueprintSingleFieldPatch({
                    projectKey,
                    chapterNumber: selected.chapterNumber,
                    field,
                    instruction,
                    allBlueprints: plan.blueprints,
                    finalizedChapters,
                    modelId,
                    signal,
                  })}
            />
          )}
        </div>
      )}

      <GenerateBlueprintsDialog
        isOpen={generateOpen && !staleForRename}
        onClose={() => setGenerateOpen(false)}
        existingCount={count}
        onConfirm={generate}
      />
      <InferFinalizedBlueprintsDialog inference={inference} />
      <BatchWriteDialog
        isOpen={batchOpen && !staleForRename}
        startChapterNumber={next?.chapterNumber ?? null}
        onClose={() => setBatchOpen(false)}
      />
      {rippleRange && !staleForRename && (
        <BlueprintRippleDialog
          open
          onClose={() => setRippleRange(null)}
          projectKey={projectKey}
          blueprints={plan.blueprints}
          initialStart={rippleRange.start}
          initialEnd={rippleRange.end}
          initialInstruction={rippleRange.instruction}
          initialTargetField={rippleRange.targetField ?? null}
          restoreSavedDraft={Boolean(rippleRange.restoreSavedDraft)}
          finalizedChapters={finalizedChapters}
          draftedChapters={draftedChapters}
          unsavedChapterNumbers={plan.unsavedChapterNumbers}
        />
      )}

      <DangerConfirm
        open={ask?.kind === 'overwrite'}
        onOpenChange={open => { if (!open) settle(false) }}
        title={text('覆盖已有蓝图？', 'Overwrite existing blueprints?', '既存のブループリントを上書きしますか？')}
        consequence={text(`将从第 1 章起重新生成，已有的 ${count} 章蓝图会被新蓝图替换。草稿与正文不受影响。`,
          `Generation restarts from chapter 1 and replaces the ${count} existing ${pluralEn(count, 'blueprint')}. Drafts and manuscript chapters are not affected.`,
          `第1章から再生成し、既存の${count}章分のブループリントを置き換えます。草稿と本文はそのまま残ります。`)}
        recoverability={text('被替换的蓝图无法恢复。只想补空缺时，选「保留，只补空缺」。', 'Replaced blueprints cannot be recovered. To fill gaps only, keep existing blueprints instead.', '置き換えたブループリントは復元できません。不足分だけを補うには「既存分を残して不足分だけ生成」を選んでください。')}
        confirmLabel={text('覆盖并生成', 'Overwrite and generate', '上書きして生成')}
        cancelLabel={text('取消', 'Cancel', 'キャンセル')}
        onConfirm={() => settle(true)}
      />
      <InkDialog
        open={ask?.kind === 'warning'}
        onOpenChange={open => { if (!open) settle(false) }}
        title={text('架构还不完整', 'The architecture is incomplete', '物語の構成がまだ完成していません')}
        description={<span className="stage-bp-prewrap">{ask?.kind === 'warning' ? ask.message : ''}</span>}
        footer={(
          <>
            <Button variant="secondary" onClick={() => settle(false)}>{text('取消', 'Cancel', 'キャンセル')}</Button>
            <Button variant="primary" onClick={() => settle(true)}>{text('继续生成', 'Continue', '生成を続ける')}</Button>
          </>
        )}
      />
      <DangerConfirm
        open={ask?.kind === 'clear'}
        onOpenChange={open => { if (!open) setAsk(null) }}
        title={text('清空全部蓝图？', 'Clear all blueprints?', 'ブループリントをすべて消去しますか？')}
        consequence={text(`将删除全部 ${count} 章蓝图。草稿与正文章节会保留。`, `The ${count} chapter ${pluralEn(count, 'blueprint')} will be deleted. Drafts and manuscript chapters remain.`, `全${count}章のブループリントを削除します。草稿と各章の本文はそのまま残ります。`)}
        recoverability={text('清空后无法恢复。想留底请先在设置的「项目备份」里导出存档。', 'This cannot be undone. Export an archive from Project backup in Settings first if you may need them.', '消去後は復元できません。控えが必要な場合は、先に設定の「プロジェクトのバックアップ」から書き出してください。')}
        confirmLabel={text('清空全部', 'Clear all', 'すべて消去')}
        cancelLabel={text('取消', 'Cancel', 'キャンセル')}
        onConfirm={() => { if (!isStaleForRename()) void plan.clearAll() }}
      />
      <DangerConfirm
        open={deleting !== null}
        onOpenChange={open => { if (!open) setAsk(null) }}
        title={text(`删除第 ${deleting ?? ''} 章蓝图？`, `Delete the chapter ${deleting ?? ''} blueprint?`, `第${deleting ?? ''}章のブループリントを削除しますか？`)}
        consequence={text('只删除这一章的蓝图，草稿与正文保留。', 'Only this chapter’s blueprint is deleted. Drafts and manuscript text remain.', 'この章のブループリントだけを削除します。草稿と本文はそのまま残ります。')}
        recoverability={text('删除后无法恢复。', 'This cannot be undone.', '削除後は復元できません。')}
        confirmLabel={text('删除此章', 'Delete chapter', 'この章を削除')}
        cancelLabel={text('取消', 'Cancel', 'キャンセル')}
        onConfirm={() => { if (deleting !== null && !isStaleForRename()) void plan.deleteChapter(deleting) }}
      />
      <DangerConfirm
        open={ask?.kind === 'discard-rename-draft'}
        onOpenChange={open => { if (!open) setAsk(null) }}
        title={text('放弃未保存的蓝图草稿？', 'Discard unsaved blueprint draft?', '未保存のブループリント草稿を破棄しますか？')}
        consequence={text(
          '将放弃当前未保存的蓝图改动，并重新载入已保存的最新蓝图（包含改名后的新角色名）。正文和角色档案不受影响。',
          'This discards your unsaved blueprint edits and reloads the latest saved blueprints with the updated character names. Manuscript text and character profiles are not affected.',
          '未保存のブループリント変更を破棄し、新しい人物名が反映された保存済みブループリントを再読み込みします。本文と人物プロフィールはそのまま残ります。',
        )}
        recoverability={text('被放弃的未保存蓝图改动无法恢复。', 'Discarded unsaved blueprint edits cannot be recovered.', '破棄した未保存のブループリント変更は復元できません。')}
        confirmLabel={text('放弃未保存草稿', 'Discard unsaved draft', '未保存の草稿を破棄')}
        cancelLabel={text('取消', 'Cancel', 'キャンセル')}
        onConfirm={() => { recoverFromRenameReconciliationFailure(true) }}
      />
      <DangerConfirm
        open={ask?.kind === 'legacy'}
        onOpenChange={open => { if (!open) setAsk(null) }}
        title={text('清除误导入正文？', 'Clear incorrectly imported text?', '誤って取り込んだ本文を消去しますか？')}
        consequence={text('会清空全书所有章节的正文，包括回收站里的，不只是缺的那一章。角色、架构、蓝图和知识库保留。只是删了某一章的话，请取消，从回收站恢复它。',
          'This clears the text of every chapter, including the trash, not just the missing one. Characters, architecture, blueprints and the knowledge base are kept. If you only deleted a chapter, cancel and restore it from the trash.',
          'ゴミ箱内を含む全章の本文を消去しますが、人物、物語の構成、ブループリント、ナレッジベースは残ります。特定の章を削除しただけなら、キャンセルしてゴミ箱から復元してください。')}
        recoverability={text('清除后无法恢复。', 'This cannot be undone.', '消去後は復元できません。')}
        confirmLabel={text('清除误导入正文', 'Clear imported text', '誤って取り込んだ本文を消去')}
        cancelLabel={text('取消', 'Cancel', 'キャンセル')}
        onConfirm={() => void plan.clearLegacyImportedText()}
      />
    </div>
  )
}
