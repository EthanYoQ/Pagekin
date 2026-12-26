import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../project-session-gate'
import { useProjectStore } from '../../stores/project-store'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { authorError, caughtFailure, displayedErrorMessage, failureText, titledFailure, titledFallback } from '../../i18n/app-errors'
import { note } from '../../shared/failure'
import { ipc } from '../../services/ipc-client'
import { parseResourceUri } from '../../shared/project-paths'
import { assessPostReviewDrift } from '../../shared/post-review-drift'
import { useChapterDraftEphemeralTarget, useChapterEphemeralDraftStore } from '../../stores/chapter-ephemeral-draft-store'
import type { ReviewCycleProjection } from '../../shared/review-cycle'
import {
  confirmationSourceReviewId,
  hasIncludedReviewItems,
  parseHumanConfirmedReviewSnapshot,
  type HumanConfirmedReviewSnapshot,
} from '../../shared/human-confirmed-review'
import {
  editableItemsFromReview,
  hasFollowUpMark,
  isReviewId,
  parseReport,
  refreshEditableItemsWithCycle,
  reopenChecklistItem,
  sameChecklistSlotIdentity,
  type ChecklistSlotIdentity,
  type ConfirmedChecklist,
  type EditableReviewItem,
} from './review-checklist-model'
import {
  captureTabSnapshot,
  ensureDraftSaved,
  ensureLiveDraftCleanAndUnchanged,
  executeReviewRevision,
  launchConfirmedRevisionFromSource,
  loadAndConfirmChecklist,
  validateChecklistActionPreconditions,
  type RevisionLaunchResult,
} from './review-checklist-revision'

export {
  includedCount, isReviewId, itemFinding, normalizeSeverity, reviewSession, severityCopy, shownFindingStatus,
  type ConfirmedChecklist, type EditableReviewItem, type ReviewIssue,
} from './review-checklist-model'

export interface ReviewChecklistInput {
  reportText: string
  draftPath?: string
  draftId?: number
  chapterNumber?: number
  chapterDir?: string
  reviewId?: number
  reviewSourceContent?: string | null
  currentDraftContent?: string
  projectKey: string
  initialSnapshot: HumanConfirmedReviewSnapshot | null
  cycle?: ReviewCycleProjection | null
  readonly?: boolean
  recheckAllowed?: boolean
  saveDraft?: () => Promise<void>
}

export function useReviewChecklist({
  reportText,
  draftPath,
  draftId,
  chapterNumber,
  chapterDir,
  projectKey,
  reviewId,
  reviewSourceContent,
  currentDraftContent,
  initialSnapshot,
  cycle,
  readonly = false,
  recheckAllowed = true,
  saveDraft,
}: ReviewChecklistInput) {
  const text = useLocaleStore(s => s.text)
  const fallbackCategory = text('综合检查', 'General review', '総合チェック')
  const parsedReport = useMemo(
    () => parseReport(reportText, fallbackCategory),
    [reportText, fallbackCategory],
  )
  const sourceReviewId = confirmationSourceReviewId(initialSnapshot, reviewId)
  const parsedDraftUri = draftPath ? parseResourceUri(draftPath) : null
  const resolvedDraftId = draftId ?? (parsedDraftUri?.kind === 'draft' ? parsedDraftUri.id : undefined)
  const isReadonlyChecklist = readonly || cycle?.restoredHistory === true
  const ephemeralTarget = useChapterDraftEphemeralTarget({
    projectKey,
    chapterNumber,
    draftId: resolvedDraftId,
    enabled: !isReadonlyChecklist && isReviewId(sourceReviewId),
  })
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const buildChecklistDraftState = () => {
    const restored = ephemeralTarget && isReviewId(sourceReviewId)
      ? useChapterEphemeralDraftStore.getState().getReviewDraft(ephemeralTarget, sourceReviewId)
      : null
    return {
      hasUserEdits: Boolean(restored),
      items: restored
        ? refreshEditableItemsWithCycle(restored.items, cycle)
        : editableItemsFromReview(parsedReport.issues, initialSnapshot, cycle),
      authorGuidance: restored?.overallGuidance ?? initialSnapshot?.authorGuidance ?? '',
      confirmed: initialSnapshot && isReviewId(reviewId)
        ? {
          reviewSourceId: reviewId,
          content: reportText,
          snapshot: initialSnapshot,
        }
        : null,
    }
  }
  const [draftState, setDraftState] = useState(buildChecklistDraftState)
  const [checklistError, setChecklistError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [processing, setProcessing] = useState(false)
  const [rechecking, setRechecking] = useState(false)
  const [recheckMessage, setRecheckMessage] = useState<{ kind: 'error' | 'success'; text: string } | null>(null)
  const editGenerationRef = useRef(0)
  const confirmSequenceRef = useRef(0)
  const processingSequenceRef = useRef(0)
  const recheckSequenceRef = useRef(0)
  const slotIdentity: ChecklistSlotIdentity = {
    target: ephemeralTarget,
    projectKey,
    chapterNumber,
    draftId: resolvedDraftId,
    sourceReviewId,
    reviewId,
    readOnly: isReadonlyChecklist,
  }
  const slotIdentityRef = useRef(slotIdentity)
  const hasUserEditsRef = useRef(draftState.hasUserEdits)
  const latestConfirmedEntry = (slot: ChecklistSlotIdentity, value: ConfirmedChecklist | null, edited: boolean) => (
    !edited && value ? { slotIdentity: slot, reviewSourceId: value.reviewSourceId, checklist: value } : null
  )
  const latestConfirmedRef = useRef(latestConfirmedEntry(slotIdentity, draftState.confirmed, draftState.hasUserEdits))
  useLayoutEffect(() => {
    const slotChanged = !sameChecklistSlotIdentity(slotIdentityRef.current, slotIdentity)
    slotIdentityRef.current = slotIdentity
    if (slotChanged) {
      confirmSequenceRef.current += 1
      processingSequenceRef.current += 1
      recheckSequenceRef.current += 1
      hasUserEditsRef.current = draftState.hasUserEdits
      latestConfirmedRef.current = latestConfirmedEntry(slotIdentity, draftState.confirmed, draftState.hasUserEdits)
    }
  })
  const [trackedSlotIdentity, setTrackedSlotIdentity] = useState(slotIdentity)
  if (!sameChecklistSlotIdentity(trackedSlotIdentity, slotIdentity)) {
    setTrackedSlotIdentity(slotIdentity)
    setDraftState(buildChecklistDraftState())
    if (checklistError !== null) setChecklistError(null)
    if (confirming) setConfirming(false)
    if (processing) setProcessing(false)
    if (rechecking) setRechecking(false)
  }

  const { hasUserEdits, items, authorGuidance, confirmed } = draftState
  const editingChecklist = !isReadonlyChecklist && (hasUserEdits || confirmed === null)
  const resolvedReviewSourceContent = reviewSourceContent ?? confirmed?.snapshot.sourceDraft?.content ?? initialSnapshot?.sourceDraft?.content ?? null
  const drift = useMemo(
    () => isReadonlyChecklist
      ? assessPostReviewDrift(null, undefined, items)
      : assessPostReviewDrift(resolvedReviewSourceContent, currentDraftContent, items),
    [currentDraftContent, isReadonlyChecklist, items, resolvedReviewSourceContent],
  )

  const markChecklistEdited = () => {
    editGenerationRef.current += 1
    hasUserEditsRef.current = true
    latestConfirmedRef.current = null
  }

  const setAuthorGuidance = (value: string) => {
    if (isReadonlyChecklist) return
    markChecklistEdited()
    setDraftState(prev => ({ ...prev, authorGuidance: value, hasUserEdits: true }))
  }
  const canRetryFollowUp = Boolean(
    recheckAllowed
    && cycle
    && cycle.revisionStatus === 'merge-committed'
    && cycle.recheckCount === 0
    && cycle.recheckDisposition !== 'completed'
    && cycle.followUp === 'none'
    && !cycle.restoredHistory
    && draftPath,
  )
  const retryableCycleKey = canRetryFollowUp ? `${cycle!.cycleId}:${draftPath}` : null
  const [trackedRecheckCycleKey, setTrackedRecheckCycleKey] = useState(retryableCycleKey)
  if (trackedRecheckCycleKey !== retryableCycleKey) {
    setTrackedRecheckCycleKey(retryableCycleKey)
    if (recheckMessage !== null) setRecheckMessage(null)
  }
  const summary = initialSnapshot?.summary ?? parsedReport.summary
  const goalReview = confirmed?.snapshot.goalReview ?? initialSnapshot?.goalReview ?? parsedReport.goalReview
  const reportRead = parsedReport.structured || items.length > 0
  const followUp = parsedReport.followUp === true || items.some(hasFollowUpMark)
  const canManageChecklist = Boolean(draftPath && chapterDir)

  useEffect(() => {
    if (isReadonlyChecklist || !ephemeralTarget || !isReviewId(sourceReviewId)) return
    const store = useChapterEphemeralDraftStore.getState()
    const existing = store.getReviewDraft(ephemeralTarget)
    if (existing && existing.reviewSourceId !== sourceReviewId) {
      store.clearReviewDraft(ephemeralTarget)
    }
    if (!hasUserEdits) return
    store.setReviewDraft(ephemeralTarget, {
      reviewSourceId: sourceReviewId,
      items,
      overallGuidance: authorGuidance,
    })
  }, [authorGuidance, ephemeralTarget, hasUserEdits, isReadonlyChecklist, items, sourceReviewId])

  useEffect(() => {
    if (hasUserEdits || confirmed !== null || initialSnapshot || !draftPath || !chapterDir || !isReviewId(sourceReviewId)) return

    const projectSession = captureProjectSession(useProjectStore.getState().currentProject)
    if (!projectSession || !isProjectSessionPath(projectSession, projectKey)) return

    const loadGeneration = editGenerationRef.current
    const loadConfirmSequence = confirmSequenceRef.current
    const loadSlotIdentity = slotIdentityRef.current
    let cancelled = false
    void (async () => {
      const { parseDraftMeta } = await import('../../services/workflows/chapter-workflow')
      if (cancelled || !isProjectSessionCurrent(projectSession)) return
      const draftMeta = await parseDraftMeta(
        draftPath,
        projectSession.projectPath,
        projectSession,
      )
      if (cancelled || !isProjectSessionCurrent(projectSession) || !draftMeta) return

      const latestReview = await ipc.invokeWithProjectSession(
        projectSession,
        'db:review-get-latest',
        draftMeta.id,
        projectSession.projectPath,
      )
      if (cancelled || !mountedRef.current || !isProjectSessionCurrent(projectSession) || !latestReview) return
      if (!sameChecklistSlotIdentity(slotIdentityRef.current, loadSlotIdentity)) return

      const restoredSnapshot = parseHumanConfirmedReviewSnapshot(latestReview.content)
      if (!restoredSnapshot || restoredSnapshot.sourceReviewId !== sourceReviewId) return
      if (ephemeralTarget && useChapterEphemeralDraftStore.getState().getReviewDraft(ephemeralTarget, sourceReviewId)) return
      if (hasUserEditsRef.current || editGenerationRef.current !== loadGeneration || confirmSequenceRef.current !== loadConfirmSequence) return

      const restoredConfirmed: ConfirmedChecklist = {
        reviewSourceId: latestReview.id,
        content: latestReview.content,
        snapshot: restoredSnapshot,
      }
      latestConfirmedRef.current = {
        slotIdentity: loadSlotIdentity,
        reviewSourceId: latestReview.id,
        checklist: restoredConfirmed,
      }
      setDraftState(prev => prev.hasUserEdits ? prev : {
        ...prev,
        items: editableItemsFromReview([], restoredSnapshot, cycle),
        authorGuidance: restoredSnapshot.authorGuidance,
        confirmed: restoredConfirmed,
      })
    })()

    return () => {
      cancelled = true
    }
  }, [chapterDir, confirmed, cycle, draftPath, ephemeralTarget, hasUserEdits, initialSnapshot, projectKey, sourceReviewId])

  const updateItem = (itemId: string, patch: Partial<EditableReviewItem>) => {
    if (isReadonlyChecklist) return
    markChecklistEdited()
    setDraftState(prev => ({
      ...prev,
      hasUserEdits: true,
      items: prev.items.map(item => item.id === itemId ? { ...item, ...patch } : item),
    }))
    setChecklistError(null)
  }

  const markOpen = (itemId: string) => {
    if (isReadonlyChecklist) return
    markChecklistEdited()
    setDraftState(prev => ({
      ...prev,
      hasUserEdits: true,
      items: prev.items.map(item => item.id === itemId ? reopenChecklistItem(item, goalReview) : item),
    }))
  }

  const removeItem = (itemId: string) => {
    if (isReadonlyChecklist) return
    markChecklistEdited()
    setDraftState(prev => ({
      ...prev,
      hasUserEdits: true,
      items: prev.items.filter(candidate => candidate.id !== itemId),
    }))
  }

  const addAuthorItem = () => {
    if (isReadonlyChecklist) return
    markChecklistEdited()
    setDraftState(prev => {
      const authorItemCount = prev.items.filter(item => item.origin === 'author').length
      return {
        ...prev,
        hasUserEdits: true,
        items: [
          ...prev.items,
          {
            id: 'author-' + Date.now() + '-' + (authorItemCount + 1),
            reviewItemIndex: prev.items.length,
            category: text('作者补充', 'Author note', '作者による補足'),
            severity: 'warning',
            description: '',
            decision: 'apply',
            origin: 'author',
          },
        ],
      }
    })
  }

  const confirmRequiredError = () => text(
    '请先确认审稿清单，再修稿。',
    'Confirm the review checklist before starting a revision.',
    'レビューのチェックリストを確定してから改稿を開始してください。',
  )

  const settleConfirmedWrite = (params: {
    saved: ConfirmedChecklist
    projectSession: NonNullable<ReturnType<typeof captureProjectSession>>
    slot: ChecklistSlotIdentity
    confirmTarget: typeof ephemeralTarget
    expectedRevision: number | null
    confirmGeneration: number
    isRequestCurrent: () => boolean
  }): { accepted: boolean; blockedText: string | null } => {
    const { saved, projectSession, slot, confirmTarget, expectedRevision, confirmGeneration, isRequestCurrent } = params
    const sameSlot = sameChecklistSlotIdentity(slotIdentityRef.current, slot)
    const unchangedDuringConfirm = editGenerationRef.current === confirmGeneration
    if (isProjectSessionCurrent(projectSession) && confirmTarget && (!sameSlot || unchangedDuringConfirm)) {
      useChapterEphemeralDraftStore.getState().clearReviewDraft(confirmTarget, { expectedRevision })
    }
    if (!isRequestCurrent()) return { accepted: false, blockedText: null }
    if (!unchangedDuringConfirm) {
      hasUserEditsRef.current = true
      latestConfirmedRef.current = null
      setDraftState(prev => ({ ...prev, hasUserEdits: true }))
      return { accepted: false, blockedText: confirmRequiredError() }
    }
    hasUserEditsRef.current = false
    latestConfirmedRef.current = { slotIdentity: slot, reviewSourceId: saved.reviewSourceId, checklist: saved }
    setDraftState(prev => ({ ...prev, confirmed: saved, hasUserEdits: false }))
    setChecklistError(null)
    return { accepted: true, blockedText: null }
  }

  const confirmChecklist = async (): Promise<ConfirmedChecklist | null> => {
    if (isReadonlyChecklist) return null
    const ready = validateChecklistActionPreconditions({
      draftPath,
      chapterDir,
      sourceReviewId,
      items,
      projectKey,
      action: 'confirm',
      text,
    })
    if (!ready.ok) {
      setChecklistError(ready.blockedText)
      return null
    }
    const { projectSession } = ready
    const requestId = ++confirmSequenceRef.current
    const confirmGeneration = editGenerationRef.current
    const confirmSlotIdentity = slotIdentityRef.current
    const confirmTarget = ephemeralTarget
    const expectedRevision = confirmTarget
      ? (useChapterEphemeralDraftStore.getState().getReviewDraft(confirmTarget, ready.sourceReviewId)?.revision ?? null)
      : null
    const isConfirmRequestCurrent = () => (
      mountedRef.current
      && isProjectSessionCurrent(projectSession)
      && sameChecklistSlotIdentity(slotIdentityRef.current, confirmSlotIdentity)
      && confirmSequenceRef.current === requestId
    )
    setConfirming(true)
    try {
      const result = await loadAndConfirmChecklist({
        projectSession,
        draftPath: ready.draftPath,
        sourceReviewId: ready.sourceReviewId,
        items,
        summary,
        authorGuidance,
        goalReview,
        cycle,
        initialSnapshot,
        saveDraft,
        isStillCurrent: isConfirmRequestCurrent,
        hasChecklistChanged: () => editGenerationRef.current !== confirmGeneration,
        confirmRequiredError,
        onConfirmedWrite: saved => settleConfirmedWrite({
          saved,
          projectSession,
          slot: confirmSlotIdentity,
          confirmTarget,
          expectedRevision,
          confirmGeneration,
          isRequestCurrent: isConfirmRequestCurrent,
        }),
        text,
      })
      if (!result.confirmed) {
        if (result.blockedText) setChecklistError(result.blockedText)
        return null
      }
      return result.confirmed
    } catch (error) {
      if (!isConfirmRequestCurrent()) return null
      setChecklistError(failureText(currentInterfaceLocale(), titledFallback(
        note('确认审稿清单时发生错误。', 'An error occurred while confirming the review checklist.', 'レビューのチェックリストの確認中にエラーが発生しました。'),
        caughtFailure(error),
      )))
    } finally {
      if (mountedRef.current && sameChecklistSlotIdentity(slotIdentityRef.current, confirmSlotIdentity) && confirmSequenceRef.current === requestId) {
        setConfirming(false)
      }
    }
    return null
  }

  const resolveActiveConfirmedChecklist = (): ConfirmedChecklist | null => {
    if (!mountedRef.current || hasUserEditsRef.current) return null
    const activeConfirmed = latestConfirmedRef.current
    return activeConfirmed && sameChecklistSlotIdentity(activeConfirmed.slotIdentity, slotIdentityRef.current)
      ? activeConfirmed.checklist
      : null
  }

  const isCurrentConfirmedChecklist = (candidate: ConfirmedChecklist | null): candidate is ConfirmedChecklist => {
    const activeChecklist = resolveActiveConfirmedChecklist()
    return Boolean(candidate && activeChecklist && activeChecklist.reviewSourceId === candidate.reviewSourceId)
  }

  const startConfirmedRevision = async (
    generationModelId: string,
    checklist?: ConfirmedChecklist | null,
  ): Promise<string | null> => {
    const targetChecklist = checklist === undefined ? resolveActiveConfirmedChecklist() : checklist
    if (!isCurrentConfirmedChecklist(targetChecklist)) return confirmRequiredError()
    if (!draftPath || !chapterDir) {
      return text(
        '此审稿报告未关联到可修稿的草稿。',
        'This review is not linked to a revisable draft.',
        'レビューレポートに改稿できる草稿が紐付いていません。',
      )
    }

    const projectSession = captureProjectSession(useProjectStore.getState().currentProject)
    if (!projectSession || !isProjectSessionPath(projectSession, projectKey)) {
      return text(
        '当前项目会话已失效，请重新打开该项目后再试。',
        'The current project session is no longer active. Reopen the project and try again.',
        'プロジェクトのセッションが切れました。プロジェクトを開き直して再試行してください。',
      )
    }

    const revisionSlotIdentity = slotIdentityRef.current
    const revisionRequestId = ++processingSequenceRef.current
    const isRevisionRequestCurrent = () => (
      mountedRef.current
      && isProjectSessionCurrent(projectSession)
      && sameChecklistSlotIdentity(slotIdentityRef.current, revisionSlotIdentity)
      && processingSequenceRef.current === revisionRequestId
    )
    setProcessing(true)
    try {
      const outcome = await launchConfirmedRevisionFromSource({
        projectSession,
        draftPath,
        chapterNumber,
        generationModelId,
        targetChecklist,
        saveDraft,
        isStillCurrent: isRevisionRequestCurrent,
        isChecklistStillCurrent: isCurrentConfirmedChecklist,
        confirmRequiredError,
        text,
      })
      if (outcome.started) {
        setChecklistError(null)
        return null
      }
      if (outcome.blockedText && !hasIncludedReviewItems(targetChecklist.snapshot)) {
        setChecklistError(outcome.blockedText)
      }
      return outcome.blockedText
    } catch (error) {
      if (!isRevisionRequestCurrent()) return null
      return failureText(currentInterfaceLocale(), titledFallback(
        note('启动审稿修稿时发生错误。', 'An error occurred while starting the review-driven revision.', 'レビューに基づく改稿の開始中にエラーが発生しました。'),
        caughtFailure(error),
      ))
    } finally {
      if (mountedRef.current && sameChecklistSlotIdentity(slotIdentityRef.current, revisionSlotIdentity) && processingSequenceRef.current === revisionRequestId) {
        setProcessing(false)
      }
    }
  }

  const runRevision = async (
    generationModelId: string,
    options?: { isViewCurrent?: () => boolean },
  ): Promise<RevisionLaunchResult> => {
    const fail = (error: string | null): RevisionLaunchResult => ({ started: false, error })
    if (isReadonlyChecklist) return fail(null)
    const ready = validateChecklistActionPreconditions({
      draftPath,
      chapterDir,
      sourceReviewId,
      items,
      projectKey,
      action: 'revise',
      text,
    })
    if (!ready.ok) return fail(ready.blockedText)
    const { projectSession } = ready

    const startGeneration = editGenerationRef.current
    const runSlotIdentity = slotIdentityRef.current
    const runRequestId = ++processingSequenceRef.current
    const confirmRequestId = ++confirmSequenceRef.current
    const confirmTarget = ephemeralTarget
    const expectedRevision = confirmTarget
      ? (useChapterEphemeralDraftStore.getState().getReviewDraft(confirmTarget, ready.sourceReviewId)?.revision ?? null)
      : null
    const isRunCurrent = () => (
      mountedRef.current
      && isProjectSessionCurrent(projectSession)
      && sameChecklistSlotIdentity(slotIdentityRef.current, runSlotIdentity)
      && processingSequenceRef.current === runRequestId
      && confirmSequenceRef.current === confirmRequestId
      && (!options?.isViewCurrent || options.isViewCurrent())
    )
    const hasChecklistChanged = () => editGenerationRef.current !== startGeneration
    setProcessing(true)
    try {
      const outcome = await executeReviewRevision({
        projectSession,
        draftPath: ready.draftPath,
        chapterNumber,
        sourceReviewId: ready.sourceReviewId,
        generationModelId,
        items,
        summary,
        authorGuidance,
        goalReview,
        cycle,
        initialSnapshot,
        confirmed,
        editingChecklist,
        saveDraft,
        isStillCurrent: isRunCurrent,
        hasChecklistChanged,
        isChecklistStillCurrent: isCurrentConfirmedChecklist,
        confirmRequiredError,
        onConfirmedWrite: saved => settleConfirmedWrite({
          saved,
          projectSession,
          slot: runSlotIdentity,
          confirmTarget,
          expectedRevision,
          confirmGeneration: startGeneration,
          isRequestCurrent: isRunCurrent,
        }),
        text,
      })
      if (outcome.started) {
        setChecklistError(null)
      } else if (outcome.blockedText && isRunCurrent()) {
        setChecklistError(outcome.blockedText)
      }
      return { started: outcome.started, error: outcome.blockedText }
    } catch (error) {
      if (!isRunCurrent()) return fail(null)
      const message = failureText(currentInterfaceLocale(), titledFallback(
        note('启动审稿修稿时发生错误。', 'An error occurred while starting the review-driven revision.', 'レビューに基づく改稿の開始中にエラーが発生しました。'),
        caughtFailure(error),
      ))
      setChecklistError(message)
      return fail(message)
    } finally {
      if (mountedRef.current && sameChecklistSlotIdentity(slotIdentityRef.current, runSlotIdentity) && processingSequenceRef.current === runRequestId) {
        setProcessing(false)
      }
    }
  }

  const retryFollowUp = async () => {
    if (!canRetryFollowUp || !cycle || !draftPath) return
    const projectSession = captureProjectSession(useProjectStore.getState().currentProject)
    if (!projectSession || !isProjectSessionPath(projectSession, projectKey)) {
      setRecheckMessage({ kind: 'error', text: text(
        '项目会话已失效，请重新打开项目再复查。',
        'The project session is no longer active. Reopen the project, then retry the follow-up review.',
        'プロジェクトのセッションが切れました。開き直してから再確認してください。',
      ) })
      return
    }
    const liveTab = captureTabSnapshot(projectSession.projectPath, draftPath)
    if (liveTab && (liveTab.content ?? '').trim().length === 0) {
      setRecheckMessage({ kind: 'error', text: text(
        '正文还是空白，写下内容后再审稿',
        'Write some text before reviewing.',
        '本文を書いてからレビューしてください。',
      ) })
      return
    }
    const recheckSlotIdentity = slotIdentityRef.current
    const recheckRequestId = ++recheckSequenceRef.current
    const isRecheckRequestCurrent = () => (
      mountedRef.current
      && isProjectSessionCurrent(projectSession)
      && sameChecklistSlotIdentity(slotIdentityRef.current, recheckSlotIdentity)
      && recheckSequenceRef.current === recheckRequestId
    )
    setRechecking(true)
    setRecheckMessage(null)
    try {
      const savedDraft = await ensureDraftSaved({
        projectSession,
        draftPath,
        saveDraft,
        stillCurrent: isRecheckRequestCurrent,
        saveFailedNote: note('草稿保存失败，未启动复查。', 'Could not save the draft; follow-up review did not start.', '草稿を保存できず、再確認を開始できませんでした。'),
        text,
      })
      if (!savedDraft.ok) {
        if (savedDraft.blockedText && isRecheckRequestCurrent()) {
          setRecheckMessage({ kind: 'error', text: savedDraft.blockedText })
        }
        return
      }
      const initialTab = captureTabSnapshot(projectSession.projectPath, draftPath)
      const [{ parseDraftMeta }, { readResourceContent }, { startFollowUp }] = await Promise.all([
        import('../../services/workflows/chapter-workflow'),
        import('../../services/resource-protocol'),
        import('../../services/workflows/review-follow-up-run'),
      ])
      if (!isRecheckRequestCurrent()) return
      const [draftMeta, draftContent] = await Promise.all([
        parseDraftMeta(draftPath, projectSession.projectPath, projectSession),
        readResourceContent(draftPath, projectSession),
      ])
      if (!isRecheckRequestCurrent()) return
      if (!draftMeta || draftContent == null) throw authorError(currentInterfaceLocale(), { note: note('读不到合并后的正文，没能复查。', 'The merged text could not be read, so the follow-up review did not start.', 'マージ後の本文を読み込めず、再確認できませんでした。') })
      if (!draftContent.trim()) throw authorError(currentInterfaceLocale(), { note: note('正文还是空白，写下内容后再审稿', 'Write some text before reviewing.', '本文を書いてからレビューしてください。') })
      const liveCheck = ensureLiveDraftCleanAndUnchanged(projectSession.projectPath, draftPath, initialTab, text)
      if (!liveCheck.ok) {
        setRecheckMessage({ kind: 'error', text: liveCheck.blockedText })
        return
      }
      await startFollowUp({
        projectPath: projectSession.projectPath,
        chapterNumber: draftMeta.chapterNumber,
        draftPath,
        draftContent,
        sourceDraft: {
          id: draftMeta.id,
          chapterNumber: draftMeta.chapterNumber,
          version: draftMeta.version,
          status: draftMeta.status,
          contentRevision: liveCheck.tab?.contentRevision ?? 0,
        },
        cycleId: cycle.cycleId,
      }, projectSession)
    } catch (error) {
      if (isRecheckRequestCurrent()) {
        const locale = currentInterfaceLocale()
        setRecheckMessage({ kind: 'error', text: displayedErrorMessage(locale, error, failureText(locale, titledFailure(note('复查没有启动。', 'The follow-up review did not start.', '再確認を開始できませんでした。'), undefined))) })
      }
    } finally {
      if (mountedRef.current && sameChecklistSlotIdentity(slotIdentityRef.current, recheckSlotIdentity) && recheckSequenceRef.current === recheckRequestId) {
        setRechecking(false)
      }
    }
  }

  return {
    items, authorGuidance, setAuthorGuidance, confirmed, editingChecklist, drift,
    readOnly: isReadonlyChecklist,
    checklistError, setChecklistError, confirming, processing, rechecking, canRetryFollowUp,
    recheckMessage: canRetryFollowUp ? recheckMessage : null,
    summary, goalReview, reportRead, canManageChecklist, cycle, followUp,
    updateItem, markOpen, removeItem, addAuthorItem, confirmChecklist, startConfirmedRevision, runRevision, retryFollowUp,
  }
}
