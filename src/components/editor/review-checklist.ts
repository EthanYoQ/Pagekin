import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../project-session-gate'
import { useProjectStore } from '../../stores/project-store'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { authorError, caughtFailure, displayedErrorMessage, failureText, resultFailure, titledFailure, titledFallback } from '../../i18n/app-errors'
import { note } from '../../shared/failure'
import { useLLMStore } from '../../stores/llm-store'
import { ipc } from '../../services/ipc-client'
import { requireIpcSuccess } from '../../services/ipc-result'
import { availableGenerationModelId } from '../../services/chapter-write-launch'
import { parseResourceUri } from '../../shared/project-paths'
import { sameProjectPathKey } from '../../shared/project-session-context'
import { assessPostReviewDrift, formatPostReviewRefinePrompt } from '../../shared/post-review-drift'
import { resolveWritingLanguage } from '../../shared/writing-language'
import { useEditorStore } from '../../stores/editor-store'
import { useChapterDraftEphemeralTarget, useChapterEphemeralDraftStore } from '../../stores/chapter-ephemeral-draft-store'
import type { ReviewCycleProjection } from '../../shared/review-cycle'
import {
  confirmationSourceReviewId, createHumanConfirmedReviewSnapshot, hasIncludedReviewItems,
  parseHumanConfirmedReviewSnapshot, serializeHumanConfirmedReviewSnapshot, type HumanConfirmedReviewSnapshot,
} from '../../shared/human-confirmed-review'
import {
  editableItemsFromReview, hasFollowUpMark, isReviewId, matchesReviewSource, parseReport,
  refreshEditableItemsWithCycle, reopenChecklistItem, sameChecklistSlotIdentity, toConfirmedReviewItems,
  type ChecklistSlotIdentity, type ConfirmedChecklist, type EditableReviewItem,
} from './review-checklist-model'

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

  const findDraftTab = (projectPath: string) => useEditorStore.getState().tabs.find(
    tab => sameProjectPathKey(tab.projectKey, projectPath) && tab.filePath === draftPath,
  )

  const ensureDraftSaved = async (
    projectSession: NonNullable<ReturnType<typeof captureProjectSession>>,
    stillCurrent: () => boolean,
  ): Promise<{ ok: true } | { ok: false; blockedText: string | null }> => {
    const isDirty = () => Boolean(findDraftTab(projectSession.projectPath)?.dirty)
    if (!isDirty()) return { ok: true }
    if (!saveDraft) {
      return {
        ok: false,
        blockedText: text(
          '正文有未保存修改，请先保存再试。',
          'The draft has unsaved changes. Save first, then try again.',
          '本文に未保存の変更があります。保存してからやり直してください。',
        ),
      }
    }
    try {
      await saveDraft()
    } catch (error) {
      if (!stillCurrent()) return { ok: false, blockedText: null }
      return {
        ok: false,
        blockedText: failureText(
          currentInterfaceLocale(),
          titledFallback(
            note('草稿保存失败，未启动修稿。', 'Could not save the draft; revision did not start.', '草稿を保存できず、改稿を開始できませんでした。'),
            caughtFailure(error),
          ),
        ),
      }
    }
    if (!stillCurrent()) return { ok: false, blockedText: null }
    if (isDirty()) {
      return {
        ok: false,
        blockedText: text(
          '正文仍有未保存修改，请先保存再试。',
          'The draft still has unsaved changes. Save first, then try again.',
          '本文に未保存の変更が残っています。保存してからやり直してください。',
        ),
      }
    }
    return { ok: true }
  }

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

  const confirmChecklist = async (): Promise<ConfirmedChecklist | null> => {
    if (isReadonlyChecklist) return null
    if (!draftPath || !chapterDir) {
      setChecklistError(text(
        '此审稿报告未关联到可修稿的草稿，无法确认清单。',
        'This review is not linked to a revisable draft, so its checklist cannot be confirmed.',
        'レビューレポートに改稿できる草稿が紐付いていないため、チェックリストを確定できません。',
      ))
      return null
    }
    if (!isReviewId(sourceReviewId)) {
      setChecklistError(text(
        '这份审稿缺原始记录，确认不了。请点「整章重审」。',
        'This review has no source record, so it can’t be confirmed. Choose “Full review”.',
        'このレビューには元の記録がなく、確認できません。「章全体をレビュー」を選んでください。',
      ))
      return null
    }

    if (items.some(item => item.origin === 'author' && !item.description.trim())) {
      setChecklistError(text(
        '请填写或移除空白的人工问题后再确认。',
        'Fill in or remove blank author-added issues before confirming.',
        '空欄の指摘を記入するか削除してから確定してください。',
      ))
      return null
    }

    const projectSession = captureProjectSession(useProjectStore.getState().currentProject)
    if (!projectSession || !isProjectSessionPath(projectSession, projectKey)) {
      setChecklistError(text(
        '当前项目会话已失效，请重新打开该项目后再确认。',
        'The current project session is no longer active. Reopen the project and try again.',
        'プロジェクトのセッションが切れました。プロジェクトを開き直してから確定してください。',
      ))
      return null
    }

    const requestId = ++confirmSequenceRef.current
    const confirmGeneration = editGenerationRef.current
    const confirmSlotIdentity = slotIdentityRef.current
    const confirmTarget = ephemeralTarget
    const expectedRevision = confirmTarget
      ? (useChapterEphemeralDraftStore.getState().getReviewDraft(confirmTarget, sourceReviewId)?.revision ?? null)
      : null
    const isSlotStillCurrent = () => (
      mountedRef.current
      && isProjectSessionCurrent(projectSession)
      && sameChecklistSlotIdentity(slotIdentityRef.current, confirmSlotIdentity)
    )
    const isConfirmRequestCurrent = () => isSlotStillCurrent() && confirmSequenceRef.current === requestId
    const abortIfStaleBeforeWrite = (): boolean => {
      if (!isConfirmRequestCurrent()) return true
      if (editGenerationRef.current !== confirmGeneration) {
        setChecklistError(confirmRequiredError())
        return true
      }
      return false
    }
    setConfirming(true)
    try {
      const savedDraft = await ensureDraftSaved(projectSession, isConfirmRequestCurrent)
      if (!savedDraft.ok) {
        if (savedDraft.blockedText) setChecklistError(savedDraft.blockedText)
        return null
      }
      if (abortIfStaleBeforeWrite()) return null
      const { parseDraftMeta } = await import('../../services/workflows/chapter-workflow')
      if (abortIfStaleBeforeWrite()) return null
      const draftMeta = await parseDraftMeta(
        draftPath,
        projectSession.projectPath,
        projectSession,
      )
      if (abortIfStaleBeforeWrite()) return null
      if (!draftMeta) {
        setChecklistError(text(
          '找不到关联草稿，无法确认审稿清单。',
          'The associated draft could not be found, so the review checklist cannot be confirmed.',
          '紐付いた草稿が見つからず、レビューのチェックリストを確定できません。',
        ))
        return null
      }

      const sourceReview = await ipc.invokeWithProjectSession(
        projectSession,
        'db:review-get-full',
        sourceReviewId,
        projectSession.projectPath,
      )
      if (abortIfStaleBeforeWrite()) return null
      const { readResourceContent } = await import('../../services/resource-protocol')
      if (abortIfStaleBeforeWrite()) return null
      const currentDraftContent = await readResourceContent(draftPath, projectSession)
      if (abortIfStaleBeforeWrite()) return null
      if (
        !sourceReview
        || sourceReview.id !== sourceReviewId
        || sourceReview.baseDraftId !== draftMeta.id
        || !sourceReview.sourceDraft
        || !matchesReviewSource(sourceReview.sourceDraft, draftMeta, currentDraftContent)
      ) {
        setChecklistError(text(
          '源草稿已变化，无法确认这份旧审稿；请点「整章重审」。',
          'The source draft changed, so this stale review cannot be confirmed. Choose “Full review”.',
          '元の草稿が変わったため、このレビューは確定できません。「章全体をレビュー」を選んでください。',
        ))
        return null
      }

      const snapshot = createHumanConfirmedReviewSnapshot({
        sourceReviewId,
        sourceDraft: sourceReview.sourceDraft,
        ...(cycle?.cycleId || initialSnapshot?.cycleId
          ? { cycleId: cycle?.cycleId ?? initialSnapshot?.cycleId }
          : {}),
        summary,
        authorGuidance,
        ...(goalReview ? { goalReview } : {}),
        items: toConfirmedReviewItems(items, cycle),
      })
      if (!snapshot) {
        setChecklistError(text(
          '审稿清单包含未填写的分类、问题或严重程度；请补充后再确认。',
          'The checklist has an empty category, issue, or severity. Complete it before confirming.',
          'チェックリストに分類、指摘、深刻度の空欄があります。記入してから確定してください。',
        ))
        return null
      }

      const reviewIndex = await ipc.invokeWithProjectSession(
        projectSession,
        'db:review-next-index',
        draftMeta.id,
        projectSession.projectPath,
      )
      if (abortIfStaleBeforeWrite()) return null
      const content = serializeHumanConfirmedReviewSnapshot(snapshot)
      const createResponse = await ipc.invokeWithProjectSession(projectSession, 'db:review-create', {
        baseDraftId: draftMeta.id,
        reviewIndex,
        content,
        expectedSource: sourceReview.sourceDraft,
        ...(cycle?.cycleId ? { reviewCycleId: cycle.cycleId } : {}),
      }, projectSession.projectPath)
      if (resultFailure(createResponse)?.code === 'SOURCE_DRAFT_CHANGED') {
        throw authorError(currentInterfaceLocale(), { note: note('确认期间源草稿已变化，清单未保存；请点「整章重审」。', 'The source draft changed during confirmation, so the checklist was not saved. Choose “Full review”.', '確認中に元の草稿が変わったため、チェックリストは保存されませんでした。「章全体をレビュー」を選んでください。') })
      }
      const createResult = requireIpcSuccess(
        createResponse,
        ['确认审稿清单', 'confirm the review checklist', 'レビューのチェックリストの確認'],
      )
      if (!isReviewId(createResult.id)) {
        throw authorError(currentInterfaceLocale(), { note: note('确认审稿清单未返回记录标识。', 'The confirmed checklist did not return a record identifier.', '確認したチェックリストの記録 ID が返されませんでした。') })
      }

      const saved: ConfirmedChecklist = { reviewSourceId: createResult.id, content, snapshot }
      const sameSlot = sameChecklistSlotIdentity(slotIdentityRef.current, confirmSlotIdentity)
      const unchangedDuringConfirm = editGenerationRef.current === confirmGeneration
      if (isProjectSessionCurrent(projectSession) && confirmTarget && (!sameSlot || unchangedDuringConfirm)) {
        useChapterEphemeralDraftStore.getState().clearReviewDraft(confirmTarget, { expectedRevision })
      }
      if (!isConfirmRequestCurrent()) return null
      if (!unchangedDuringConfirm) {
        hasUserEditsRef.current = true
        latestConfirmedRef.current = null
        setDraftState(prev => ({ ...prev, hasUserEdits: true }))
        setChecklistError(confirmRequiredError())
        return null
      }
      hasUserEditsRef.current = false
      latestConfirmedRef.current = { slotIdentity: confirmSlotIdentity, reviewSourceId: saved.reviewSourceId, checklist: saved }
      setDraftState(prev => ({ ...prev, confirmed: saved, hasUserEdits: false }))
      setChecklistError(null)
      return saved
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
    if (!isCurrentConfirmedChecklist(targetChecklist)) {
      return confirmRequiredError()
    }
    if (!hasIncludedReviewItems(targetChecklist.snapshot)) {
      const error = text(
        '没有要改的意见，不能修稿。请恢复至少一条再确认。',
        'There is nothing to revise. Restore at least one item, then confirm again.',
        '対象の指摘がなく、改稿できません。1件以上戻して、もう一度確定してください。',
      )
      setChecklistError(error)
      return error
    }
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
      const savedDraft = await ensureDraftSaved(projectSession, isRevisionRequestCurrent)
      if (!savedDraft.ok) return savedDraft.blockedText
      const { readResourceContent } = await import('../../services/resource-protocol')
      const draftContent = await readResourceContent(draftPath, projectSession)
      if (!isProjectSessionCurrent(projectSession)) return null
      if (!draftContent) {
        return text(
          '关联草稿为空或无法读取，未启动修稿。',
          'The associated draft is empty or unreadable; revision was not started.',
          '紐付いた草稿が空か読み込めないため、改稿を開始できませんでした。',
        )
      }

      const currentModelId = availableGenerationModelId(
        useLLMStore.getState().models,
        generationModelId,
      )
      if (!currentModelId) {
        return text(
          '所选修稿模型已不可用。请选择一项可用于文本生成的模型后再试。',
          'The selected revision model is no longer available. Select a compatible generation model and try again.',
          '選択した改稿用のモデルは利用できません。テキスト生成に対応するモデルを選んで再試行してください。',
        )
      }

      const { createRefineFromReviewWorkflow, parseDraftMeta } = await import('../../services/workflows/chapter-workflow')
      const draftMeta = await parseDraftMeta(
        draftPath,
        projectSession.projectPath,
        projectSession,
      )
      if (!isProjectSessionCurrent(projectSession)) return null
      if (!draftMeta) {
        return text(
          '找不到关联草稿，未启动修稿。',
          'The associated draft could not be found; revision was not started.',
          '紐付いた草稿が見つからず、改稿を開始できませんでした。',
        )
      }
      if (
        !targetChecklist.snapshot.sourceDraft
        || !matchesReviewSource(targetChecklist.snapshot.sourceDraft, draftMeta, draftContent)
      ) {
        return text(
          '源草稿已变化，未启动修稿；请点「整章重审」，再确认清单。',
          'The source draft changed, so revision was not started. Choose “Full review”, then confirm the checklist.',
          '元の草稿が変わったため、改稿を開始できませんでした。「章全体をレビュー」を選び、チェックリストを確定してください。',
        )
      }

      const frozenGenerationModelId = availableGenerationModelId(
        useLLMStore.getState().models,
        currentModelId,
      )
      if (!frozenGenerationModelId) {
        return text(
          '所选修稿模型已不可用。请选择一项可用于文本生成的模型后再试。',
          'The selected revision model is no longer available. Select a compatible generation model and try again.',
          '選択した改稿用のモデルは利用できません。テキスト生成に対応するモデルを選んで再試行してください。',
        )
      }

      const chapterNum = draftMeta.chapterNumber || chapterNumber || 0
      const { useWorkflowStore } = await import('../../stores/workflow-store')
      if (!isProjectSessionCurrent(projectSession)) return null
      if (!isCurrentConfirmedChecklist(targetChecklist)) {
        return confirmRequiredError()
      }
      useWorkflowStore.getState().startWorkflow(createRefineFromReviewWorkflow({
        projectPath: projectSession.projectPath,
        chapterNumber: chapterNum,
        draftPath,
        draftContent,
        confirmedReviewContent: targetChecklist.content,
        reviewSourceId: targetChecklist.reviewSourceId,
        generationModelId: frozenGenerationModelId,
      }, projectSession), false)
      setChecklistError(null)
      return null
    } catch (error) {
      if (!isProjectSessionCurrent(projectSession)) return null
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

  const runRevision = async (generationModelId: string): Promise<{ started: boolean; error: string | null }> => {
    const fail = (error: string | null) => ({ started: false, error })
    if (isReadonlyChecklist) return fail(null)
    if (!draftPath || !chapterDir) {
      return fail(text(
        '此审稿报告未关联到可修稿的草稿。',
        'This review is not linked to a revisable draft.',
        'レビューレポートに改稿できる草稿が紐付いていません。',
      ))
    }
    if (!isReviewId(sourceReviewId)) {
      return fail(text(
        '这份审稿缺原始记录，确认不了。请点「整章重审」。',
        'This review has no source record, so it can’t be confirmed. Choose “Full review”.',
        'このレビューには元の記録がなく、確認できません。「章全体をレビュー」を選んでください。',
      ))
    }
    if (items.some(item => item.origin === 'author' && !item.description.trim())) {
      return fail(text(
        '请填写或移除空白的人工问题后再确认。',
        'Fill in or remove blank author-added issues before confirming.',
        '空欄の指摘を記入するか削除してから確定してください。',
      ))
    }
    const projectSession = captureProjectSession(useProjectStore.getState().currentProject)
    if (!projectSession || !isProjectSessionPath(projectSession, projectKey)) {
      return fail(text(
        '当前项目会话已失效，请重新打开该项目后再试。',
        'The current project session is no longer active. Reopen the project and try again.',
        'プロジェクトのセッションが切れました。プロジェクトを開き直して再試行してください。',
      ))
    }
    const initialModelId = availableGenerationModelId(useLLMStore.getState().models, generationModelId)
    if (!initialModelId) {
      return fail(text(
        '所选修稿模型已不可用。请选择一项可用于文本生成的模型后再试。',
        'The selected revision model is no longer available. Select a compatible generation model and try again.',
        '選択した改稿用のモデルは利用できません。テキスト生成に対応するモデルを選んで再試行してください。',
      ))
    }

    const startGeneration = editGenerationRef.current
    const runSlotIdentity = slotIdentityRef.current
    const runRequestId = ++processingSequenceRef.current
    const isRunCurrent = () => (
      mountedRef.current
      && isProjectSessionCurrent(projectSession)
      && sameChecklistSlotIdentity(slotIdentityRef.current, runSlotIdentity)
      && processingSequenceRef.current === runRequestId
    )
    setProcessing(true)
    let routeToM03 = false
    try {
      const savedDraft = await ensureDraftSaved(projectSession, isRunCurrent)
      if (!savedDraft.ok) return fail(savedDraft.blockedText)

      const [{ parseDraftMeta, createRefineOnlyWorkflow }, { readResourceContent }] = await Promise.all([
        import('../../services/workflows/chapter-workflow'),
        import('../../services/resource-protocol'),
      ])
      if (!isRunCurrent()) return fail(null)
      const [draftMeta, sourceReview, savedBody] = await Promise.all([
        parseDraftMeta(draftPath, projectSession.projectPath, projectSession),
        ipc.invokeWithProjectSession(projectSession, 'db:review-get-full', sourceReviewId, projectSession.projectPath),
        readResourceContent(draftPath, projectSession),
      ])
      if (!isRunCurrent()) return fail(null)
      if (editGenerationRef.current !== startGeneration) return fail(confirmRequiredError())
      if (!draftMeta || !savedBody) {
        return fail(text(
          '找不到关联草稿，未启动修稿。',
          'The associated draft could not be found; revision was not started.',
          '紐付いた草稿が見つからず、改稿を開始できませんでした。',
        ))
      }
      const liveTab = findDraftTab(projectSession.projectPath)
      if (liveTab?.dirty) {
        return fail(text(
          '正文仍有未保存修改，请先保存再试。',
          'The draft still has unsaved changes. Save first, then try again.',
          '本文に未保存の変更が残っています。保存してからやり直してください。',
        ))
      }
      if (
        !sourceReview
        || sourceReview.id !== sourceReviewId
        || sourceReview.baseDraftId !== draftMeta.id
        || !sourceReview.sourceDraft
        || sourceReview.sourceDraft.id !== draftMeta.id
        || sourceReview.sourceDraft.chapterNumber !== draftMeta.chapterNumber
        || sourceReview.sourceDraft.version !== draftMeta.version
        || sourceReview.sourceDraft.status !== draftMeta.status
      ) {
        return fail(text(
          '源草稿已变化，无法确认这份旧审稿；请点「整章重审」。',
          'The source draft changed, so this stale review cannot be confirmed. Choose “Full review”.',
          '元の草稿が変わったため、このレビューは確定できません。「章全体をレビュー」を選んでください。',
        ))
      }

      if (sourceReview.sourceDraft.content === savedBody) {
        routeToM03 = true
      } else {
        const liveDrift = assessPostReviewDrift(sourceReview.sourceDraft.content, savedBody, items)
        const trimmedGuidance = authorGuidance.trim()
        if (liveDrift.survivingApplied.length === 0 && !trimmedGuidance) {
          return fail(text(
            '所选意见对应原文已改动，请点「整章重审」。',
            'Selected quotes changed. Choose “Full review”.',
            '選んだ引用箇所が変更されました。「章全体をレビュー」を押してください。',
          ))
        }
        const frozenModelId = availableGenerationModelId(useLLMStore.getState().models, initialModelId)
        if (!frozenModelId) {
          return fail(text(
            '所选修稿模型已不可用。请选择一项可用于文本生成的模型后再试。',
            'The selected revision model is no longer available. Select a compatible generation model and try again.',
            '選択した改稿用のモデルは利用できません。テキスト生成に対応するモデルを選んで再試行してください。',
          ))
        }
        const writingLanguage = resolveWritingLanguage(useProjectStore.getState().currentProject?.novelConfig.writingLanguage)
        const userRefinePrompt = formatPostReviewRefinePrompt({
          survivingItems: liveDrift.survivingApplied,
          authorGuidance: trimmedGuidance,
          writingLanguage,
        })
        const { useWorkflowStore } = await import('../../stores/workflow-store')
        if (!isRunCurrent()) return fail(null)
        if (editGenerationRef.current !== startGeneration) return fail(confirmRequiredError())
        const finalTab = findDraftTab(projectSession.projectPath)
        if (finalTab?.dirty) {
          return fail(text(
            '正文仍有未保存修改，请先保存再试。',
            'The draft still has unsaved changes. Save first, then try again.',
            '本文に未保存の変更が残っています。保存してからやり直してください。',
          ))
        }
        useWorkflowStore.getState().startWorkflow(createRefineOnlyWorkflow({
          projectPath: projectSession.projectPath,
          chapterNumber: draftMeta.chapterNumber || chapterNumber || 0,
          draftPath,
          draftContent: savedBody,
          sourceDraft: {
            id: draftMeta.id,
            chapterNumber: draftMeta.chapterNumber,
            version: draftMeta.version,
            status: draftMeta.status,
            contentRevision: finalTab?.contentRevision ?? 0,
          },
          userRefinePrompt,
          generationModelId: frozenModelId,
        }, projectSession), false)
        setChecklistError(null)
        return { started: true, error: null }
      }
    } catch (error) {
      if (!isRunCurrent()) return fail(null)
      return fail(failureText(currentInterfaceLocale(), titledFallback(
        note('启动审稿修稿时发生错误。', 'An error occurred while starting the review-driven revision.', 'レビューに基づく改稿の開始中にエラーが発生しました。'),
        caughtFailure(error),
      )))
    } finally {
      if (mountedRef.current && sameChecklistSlotIdentity(slotIdentityRef.current, runSlotIdentity) && processingSequenceRef.current === runRequestId) {
        setProcessing(false)
      }
    }

    if (!routeToM03) return fail(null)
    const targetConfirmed = editingChecklist || !confirmed
      ? await confirmChecklist()
      : confirmed
    if (!targetConfirmed) return fail(null)
    const startError = await startConfirmedRevision(generationModelId, targetConfirmed)
    return startError ? fail(startError) : { started: true, error: null }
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
      const [{ parseDraftMeta }, { readResourceContent }, { useEditorStore }, { startFollowUp }] = await Promise.all([
        import('../../services/workflows/chapter-workflow'),
        import('../../services/resource-protocol'),
        import('../../stores/editor-store'),
        import('../../services/workflows/review-follow-up-run'),
      ])
      if (!isRecheckRequestCurrent()) return
      const tabDirty = () => useEditorStore.getState().tabs.find(tab => tab.projectKey === projectSession.projectPath && tab.filePath === draftPath)?.dirty
      const unsavedError = () => authorError(currentInterfaceLocale(), { note: note(
        '正文还有未保存的修改，请先保存再复查。',
        'The draft still has unsaved changes. Save first, then retry the follow-up review.',
        '本文に未保存の変更があります。保存してから再確認してください。',
      ) })
      if (tabDirty()) {
        if (saveDraft) await saveDraft()
        if (!isRecheckRequestCurrent()) return
        if (tabDirty()) throw unsavedError()
      }
      const [draftMeta, draftContent] = await Promise.all([
        parseDraftMeta(draftPath, projectSession.projectPath, projectSession),
        readResourceContent(draftPath, projectSession),
      ])
      if (!isRecheckRequestCurrent()) return
      if (!draftMeta || !draftContent) throw authorError(currentInterfaceLocale(), { note: note('读不到合并后的正文，没能复查。', 'The merged text could not be read, so the follow-up review did not start.', 'マージ後の本文を読み込めず、再確認できませんでした。') })
      const draftTab = useEditorStore.getState().tabs.find(tab => tab.projectKey === projectSession.projectPath && tab.filePath === draftPath)
      if (draftTab?.dirty) throw unsavedError()
      await startFollowUp({
        projectPath: projectSession.projectPath,
        chapterNumber: draftMeta.chapterNumber,
        draftPath,
        draftContent,
        sourceDraft: { id: draftMeta.id, chapterNumber: draftMeta.chapterNumber, version: draftMeta.version,
          status: draftMeta.status, contentRevision: draftTab?.contentRevision ?? 0 },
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
