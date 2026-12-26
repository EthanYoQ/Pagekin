import { captureProjectSession, isProjectSessionPath } from '../project-session-gate'
import { authorError, caughtFailure, failureText, resultFailure, titledFallback } from '../../i18n/app-errors'
import type { LocalizedText } from '../../i18n/core'
import { availableGenerationModelId } from '../../services/chapter-write-launch'
import { ipc } from '../../services/ipc-client'
import { requireIpcSuccess } from '../../services/ipc-result'
import type { ChapterGoalReview } from '../../shared/chapter-goal-review'
import { note, type AuthorNote } from '../../shared/failure'
import {
  createHumanConfirmedReviewSnapshot,
  hasIncludedReviewItems,
  serializeHumanConfirmedReviewSnapshot,
  type HumanConfirmedReviewSnapshot,
} from '../../shared/human-confirmed-review'
import type { ExpectedDraftSource, ProjectSessionContext } from '../../shared/ipc-channels'
import { assessPostReviewDrift, formatPostReviewRefinePrompt } from '../../shared/post-review-drift'
import { sameProjectPathKey } from '../../shared/project-session-context'
import type { ReviewCycleProjection } from '../../shared/review-cycle'
import { resolveWritingLanguage } from '../../shared/writing-language'
import { useEditorStore, type EditorTab } from '../../stores/editor-store'
import { useLLMStore } from '../../stores/llm-store'
import { currentInterfaceLocale } from '../../stores/locale-store'
import { useProjectStore } from '../../stores/project-store'
import { useWorkflowStore, type WorkflowDefinition } from '../../stores/workflow-store'
import {
  isReviewId,
  matchesReviewSource,
  matchesReviewSourceIdentity,
  toConfirmedReviewItems,
  type ConfirmedChecklist,
  type EditableReviewItem,
} from './review-checklist-model'

export type RevisionDraftMeta = Pick<ExpectedDraftSource, 'id' | 'chapterNumber' | 'version' | 'status'>

export interface LoadedReviewSource {
  readonly draftMeta: RevisionDraftMeta
  readonly sourceReview: {
    readonly id: number
    readonly baseDraftId: number
    readonly sourceDraft?: Readonly<ExpectedDraftSource> | null
  } | null
  readonly savedBody: string
}

export interface RevisionLaunchResult {
  readonly started: boolean
  readonly error: string | null
}

export interface InternalRevisionLaunchResult {
  readonly started: boolean
  readonly blockedText: string | null
}

export interface ConfirmFromLoadedSourceResult {
  readonly confirmed: ConfirmedChecklist | null
  readonly blockedText: string | null
}

export function findDraftTab(projectPath: string, draftPath: string | undefined): EditorTab | undefined {
  if (!draftPath) return undefined
  return useEditorStore.getState().tabs.find(
    tab => tab.type === 'chapter' && sameProjectPathKey(tab.projectKey, projectPath) && tab.filePath === draftPath,
  )
}

export async function ensureDraftSaved(params: {
  projectSession: ProjectSessionContext
  draftPath: string | undefined
  saveDraft?: () => Promise<void>
  stillCurrent: () => boolean
  saveFailedNote: AuthorNote
  text: LocalizedText
}): Promise<{ ok: true } | { ok: false; blockedText: string | null }> {
  const { projectSession, draftPath, saveDraft, stillCurrent, saveFailedNote, text } = params
  const isDirty = () => Boolean(findDraftTab(projectSession.projectPath, draftPath)?.dirty)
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
        titledFallback(saveFailedNote, caughtFailure(error)),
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

export interface LiveTabSnapshot {
  readonly content: string | undefined
  readonly contentRevision: number
}

export function captureTabSnapshot(projectPath: string, draftPath: string | undefined): LiveTabSnapshot | null {
  const tab = findDraftTab(projectPath, draftPath)
  if (!tab) return null
  return { content: tab.content, contentRevision: tab.contentRevision ?? 0 }
}

export function ensureLiveDraftCleanAndUnchanged(
  projectPath: string,
  draftPath: string | undefined,
  baseline: LiveTabSnapshot | null,
  text: LocalizedText,
): { ok: true; tab: EditorTab | undefined } | { ok: false; blockedText: string } {
  const tab = findDraftTab(projectPath, draftPath)
  if (tab?.dirty) {
    return {
      ok: false,
      blockedText: text(
        '正文仍有未保存修改，请先保存再试。',
        'The draft still has unsaved changes. Save first, then try again.',
        '本文に未保存の変更が残っています。保存してからやり直してください。',
      ),
    }
  }
  if (
    tab
    && baseline
    && (tab.content !== baseline.content || (tab.contentRevision ?? 0) !== baseline.contentRevision)
  ) {
    return {
      ok: false,
      blockedText: text(
        '正文在准备期间已变化，请重试。',
        'The draft changed while preparing. Try again.',
        '準備中に本文が変わりました。もう一度お試しください。',
      ),
    }
  }
  return { ok: true, tab }
}

export function checkWorkflowResourceConflict(
  definition: Pick<WorkflowDefinition, 'projectPath' | 'resourceKeys' | 'readResourceKeys'>,
  text: LocalizedText,
): string | null {
  const conflict = useWorkflowStore.getState().getResourceConflict(definition)
  if (!conflict) return null
  if (conflict.status === 'cancelling') {
    return text(
      '本章任务正在取消，请稍后再修稿。',
      'This chapter task is cancelling. Try revising again shortly.',
      'この章のタスクをキャンセル中です。少し待ってから改稿してください。',
    )
  }
  if (conflict.type === 'batch_generate') {
    return text(
      '批量创作正占用本章，取消后才能修稿。',
      'A batch run holds this chapter. Cancel it before revising.',
      '一括執筆がこの章を使用中です。キャンセルしてから改稿してください。',
    )
  }
  return text(
    '本章另有任务进行中，结束后再修稿。',
    'Another task is running on this chapter. Revise after it finishes.',
    'この章で別のタスクが実行中です。終了後に改稿してください。',
  )
}

function modelUnavailableError(text: LocalizedText): string {
  return text(
    '所选修稿模型已不可用。请选择一项可用于文本生成的模型后再试。',
    'The selected revision model is no longer available. Select a compatible generation model and try again.',
    '選択した改稿用のモデルは利用できません。テキスト生成に対応するモデルを選んで再試行してください。',
  )
}

function incompleteChecklistError(text: LocalizedText): string {
  return text(
    '审稿清单包含未填写的分类、问题或严重程度；请补充后再确认。',
    'The checklist has an empty category, issue, or severity. Complete it before confirming.',
    'チェックリストに分類、指摘、深刻度の空欄があります。記入してから確定してください。',
  )
}

export function validateChecklistActionPreconditions(params: {
  draftPath: string | undefined
  chapterDir: string | undefined
  sourceReviewId: number | undefined
  items: readonly EditableReviewItem[]
  projectKey: string
  action: 'confirm' | 'revise'
  text: LocalizedText
}): { ok: true; draftPath: string; sourceReviewId: number; projectSession: ProjectSessionContext } | { ok: false; blockedText: string } {
  const { draftPath, chapterDir, sourceReviewId, items, projectKey, action, text } = params
  if (!draftPath || !chapterDir) {
    return {
      ok: false,
      blockedText: action === 'confirm'
        ? text(
            '此审稿报告未关联到可修稿的草稿，无法确认清单。',
            'This review is not linked to a revisable draft, so its checklist cannot be confirmed.',
            'レビューレポートに改稿できる草稿が紐付いていないため、チェックリストを確定できません。',
          )
        : text(
            '此审稿报告未关联到可修稿的草稿。',
            'This review is not linked to a revisable draft.',
            'レビューレポートに改稿できる草稿が紐付いていません。',
          ),
    }
  }
  if (!isReviewId(sourceReviewId)) {
    return {
      ok: false,
      blockedText: text(
        '这份审稿缺原始记录，确认不了。请点「整章重审」。',
        'This review has no source record, so it can’t be confirmed. Choose “Full review”.',
        'このレビューには元の記録がなく、確認できません。「章全体をレビュー」を選んでください。',
      ),
    }
  }
  if (items.some(item => item.origin === 'author' && !item.description.trim())) {
    return {
      ok: false,
      blockedText: text(
        '请填写或移除空白的人工问题后再确认。',
        'Fill in or remove blank author-added issues before confirming.',
        '空欄の指摘を記入するか削除してから確定してください。',
      ),
    }
  }
  const projectSession = captureProjectSession(useProjectStore.getState().currentProject)
  if (!projectSession || !isProjectSessionPath(projectSession, projectKey)) {
    return {
      ok: false,
      blockedText: action === 'confirm'
        ? text(
            '当前项目会话已失效，请重新打开该项目后再确认。',
            'The current project session is no longer active. Reopen the project and try again.',
            'プロジェクトのセッションが切れました。プロジェクトを開き直してから確定してください。',
          )
        : text(
            '当前项目会话已失效，请重新打开该项目后再试。',
            'The current project session is no longer active. Reopen the project and try again.',
            'プロジェクトのセッションが切れました。プロジェクトを開き直して再試行してください。',
          ),
    }
  }
  return { ok: true, draftPath, sourceReviewId, projectSession }
}

export async function loadAndConfirmChecklist(params: {
  projectSession: ProjectSessionContext
  draftPath: string
  sourceReviewId: number
  items: readonly EditableReviewItem[]
  summary: string
  authorGuidance: string
  goalReview?: ChapterGoalReview
  cycle?: ReviewCycleProjection | null
  initialSnapshot: HumanConfirmedReviewSnapshot | null
  saveDraft?: () => Promise<void>
  isStillCurrent: () => boolean
  hasChecklistChanged: () => boolean
  confirmRequiredError: () => string
  onConfirmedWrite: (saved: ConfirmedChecklist) => { accepted: boolean; blockedText: string | null }
  text: LocalizedText
}): Promise<ConfirmFromLoadedSourceResult> {
  const { projectSession, draftPath, sourceReviewId, saveDraft, isStillCurrent, hasChecklistChanged, confirmRequiredError, text } = params
  const savedDraft = await ensureDraftSaved({
    projectSession,
    draftPath,
    saveDraft,
    stillCurrent: isStillCurrent,
    saveFailedNote: note('草稿保存失败，未确认清单。', 'Could not save the draft; checklist was not confirmed.', '草稿を保存できず、チェックリストを確定できませんでした。'),
    text,
  })
  if (!savedDraft.ok) return { confirmed: null, blockedText: savedDraft.blockedText }
  if (!isStillCurrent()) return { confirmed: null, blockedText: null }
  if (hasChecklistChanged()) return { confirmed: null, blockedText: confirmRequiredError() }
  const initialTab = captureTabSnapshot(projectSession.projectPath, draftPath)

  const [{ parseDraftMeta }, { readResourceContent }] = await Promise.all([
    import('../../services/workflows/chapter-workflow'),
    import('../../services/resource-protocol'),
  ])
  if (!isStillCurrent()) return { confirmed: null, blockedText: null }
  if (hasChecklistChanged()) return { confirmed: null, blockedText: confirmRequiredError() }

  const [draftMeta, sourceReview, savedBody] = await Promise.all([
    parseDraftMeta(draftPath, projectSession.projectPath, projectSession),
    ipc.invokeWithProjectSession(projectSession, 'db:review-get-full', sourceReviewId, projectSession.projectPath),
    readResourceContent(draftPath, projectSession),
  ])
  if (!isStillCurrent()) return { confirmed: null, blockedText: null }
  if (hasChecklistChanged()) return { confirmed: null, blockedText: confirmRequiredError() }
  if (!draftMeta) {
    return {
      confirmed: null,
      blockedText: text(
        '找不到关联草稿，无法确认审稿清单。',
        'The associated draft could not be found, so the review checklist cannot be confirmed.',
        '紐付いた草稿が見つからず、レビューのチェックリストを確定できません。',
      ),
    }
  }
  const liveCheck = ensureLiveDraftCleanAndUnchanged(projectSession.projectPath, draftPath, initialTab, text)
  if (!liveCheck.ok) return { confirmed: null, blockedText: liveCheck.blockedText }

  return confirmChecklistFromSource({
    ...params,
    initialTab,
    loaded: { draftMeta, sourceReview, savedBody },
  })
}

export async function confirmChecklistFromSource(params: {
  projectSession: ProjectSessionContext
  draftPath: string
  sourceReviewId: number
  initialTab: LiveTabSnapshot | null
  loaded: LoadedReviewSource
  items: readonly EditableReviewItem[]
  summary: string
  authorGuidance: string
  goalReview?: ChapterGoalReview
  cycle?: ReviewCycleProjection | null
  initialSnapshot: HumanConfirmedReviewSnapshot | null
  isStillCurrent: () => boolean
  hasChecklistChanged: () => boolean
  confirmRequiredError: () => string
  onConfirmedWrite: (saved: ConfirmedChecklist) => { accepted: boolean; blockedText: string | null }
  text: LocalizedText
}): Promise<ConfirmFromLoadedSourceResult> {
  const {
    projectSession, draftPath, sourceReviewId, initialTab, loaded, items, summary, authorGuidance,
    goalReview, cycle, initialSnapshot, isStillCurrent, hasChecklistChanged, confirmRequiredError, onConfirmedWrite, text,
  } = params
  const { draftMeta, sourceReview, savedBody } = loaded
  if (
    !sourceReview
    || sourceReview.id !== sourceReviewId
    || sourceReview.baseDraftId !== draftMeta.id
    || !sourceReview.sourceDraft
    || !matchesReviewSource(sourceReview.sourceDraft, draftMeta, savedBody)
  ) {
    return {
      confirmed: null,
      blockedText: text(
        '源草稿已变化，无法确认这份旧审稿；请点「整章重审」。',
        'The source draft changed, so this stale review cannot be confirmed. Choose “Full review”.',
        '元の草稿が変わったため、このレビューは確定できません。「章全体をレビュー」を選んでください。',
      ),
    }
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
    return { confirmed: null, blockedText: incompleteChecklistError(text) }
  }

  const reviewIndex = await ipc.invokeWithProjectSession(
    projectSession,
    'db:review-next-index',
    draftMeta.id,
    projectSession.projectPath,
  )
  if (!isStillCurrent()) return { confirmed: null, blockedText: null }
  if (hasChecklistChanged()) return { confirmed: null, blockedText: confirmRequiredError() }
  const liveBeforeCreate = ensureLiveDraftCleanAndUnchanged(projectSession.projectPath, draftPath, initialTab, text)
  if (!liveBeforeCreate.ok) return { confirmed: null, blockedText: liveBeforeCreate.blockedText }

  const content = serializeHumanConfirmedReviewSnapshot(snapshot)
  const createResponse = await ipc.invokeWithProjectSession(projectSession, 'db:review-create', {
    baseDraftId: draftMeta.id,
    reviewIndex,
    content,
    expectedSource: sourceReview.sourceDraft,
    ...(cycle?.cycleId ? { reviewCycleId: cycle.cycleId } : {}),
  }, projectSession.projectPath)
  if (resultFailure(createResponse)?.code === 'SOURCE_DRAFT_CHANGED') {
    throw authorError(currentInterfaceLocale(), {
      note: note(
        '确认期间源草稿已变化，清单未保存；请点「整章重审」。',
        'The source draft changed during confirmation, so the checklist was not saved. Choose “Full review”.',
        '確認中に元の草稿が変わったため、チェックリストは保存されませんでした。「章全体をレビュー」を選んでください。',
      ),
    })
  }
  const createResult = requireIpcSuccess(
    createResponse,
    ['确认审稿清单', 'confirm the review checklist', 'レビューのチェックリストの確認'],
  )
  if (!isReviewId(createResult.id)) {
    throw authorError(currentInterfaceLocale(), {
      note: note(
        '确认审稿清单未返回记录标识。',
        'The confirmed checklist did not return a record identifier.',
        '確認したチェックリストの記録 ID が返されませんでした。',
      ),
    })
  }

  const saved: ConfirmedChecklist = { reviewSourceId: createResult.id, content, snapshot }
  const settled = onConfirmedWrite(saved)
  return settled.accepted
    ? { confirmed: saved, blockedText: null }
    : { confirmed: null, blockedText: settled.blockedText }
}

export async function launchConfirmedRevisionFromSource(params: {
  projectSession: ProjectSessionContext
  draftPath: string
  chapterNumber?: number
  generationModelId: string
  targetChecklist: ConfirmedChecklist
  initialTab?: LiveTabSnapshot | null
  loaded?: { readonly draftMeta: RevisionDraftMeta; readonly savedBody: string; readonly reverifyDiskBody?: boolean }
  saveDraft?: () => Promise<void>
  isStillCurrent: () => boolean
  isChecklistStillCurrent: (candidate: ConfirmedChecklist) => boolean
  confirmRequiredError: () => string
  text: LocalizedText
}): Promise<InternalRevisionLaunchResult> {
  const {
    projectSession, draftPath, chapterNumber, generationModelId, targetChecklist, initialTab, loaded,
    saveDraft, isStillCurrent, isChecklistStillCurrent, confirmRequiredError, text,
  } = params
  const fail = (blockedText: string | null): InternalRevisionLaunchResult => ({ started: false, blockedText })

  if (!hasIncludedReviewItems(targetChecklist.snapshot)) {
    return fail(text(
      '没有要改的意见，不能修稿。请恢复至少一条再确认。',
      'There is nothing to revise. Restore at least one item, then confirm again.',
      '対象の指摘がなく、改稿できません。1件以上戻して、もう一度確定してください。',
    ))
  }

  const initialModelId = availableGenerationModelId(useLLMStore.getState().models, generationModelId)
  if (!initialModelId) return fail(modelUnavailableError(text))

  let draftMeta: RevisionDraftMeta | null = loaded?.draftMeta ?? null
  let savedBody: string | null = loaded?.savedBody ?? null
  let baselineTab: LiveTabSnapshot | null = initialTab ?? null

  if (!loaded) {
    const savedDraft = await ensureDraftSaved({
      projectSession,
      draftPath,
      saveDraft,
      stillCurrent: isStillCurrent,
      saveFailedNote: note('草稿保存失败，未启动修稿。', 'Could not save the draft; revision did not start.', '草稿を保存できず、改稿を開始できませんでした。'),
      text,
    })
    if (!savedDraft.ok) return fail(savedDraft.blockedText)
    if (!isStillCurrent()) return fail(null)
    baselineTab = captureTabSnapshot(projectSession.projectPath, draftPath)

    const [{ parseDraftMeta }, { readResourceContent }] = await Promise.all([
      import('../../services/workflows/chapter-workflow'),
      import('../../services/resource-protocol'),
    ])
    if (!isStillCurrent()) return fail(null)
    const [loadedMeta, loadedBody] = await Promise.all([
      parseDraftMeta(draftPath, projectSession.projectPath, projectSession),
      readResourceContent(draftPath, projectSession),
    ])
    if (!isStillCurrent()) return fail(null)
    if (!loadedBody) {
      return fail(text(
        '关联草稿为空或无法读取，未启动修稿。',
        'The associated draft is empty or unreadable; revision was not started.',
        '紐付いた草稿が空か読み込めないため、改稿を開始できませんでした。',
      ))
    }
    if (!loadedMeta) {
      return fail(text(
        '找不到关联草稿，未启动修稿。',
        'The associated draft could not be found; revision was not started.',
        '紐付いた草稿が見つからず、改稿を開始できませんでした。',
      ))
    }
    draftMeta = loadedMeta
    savedBody = loadedBody
  } else if (loaded.reverifyDiskBody) {
    const { readResourceContent } = await import('../../services/resource-protocol')
    if (!isStillCurrent()) return fail(null)
    const refreshedBody = await readResourceContent(draftPath, projectSession)
    if (!isStillCurrent()) return fail(null)
    if (!refreshedBody) {
      return fail(text(
        '关联草稿为空或无法读取，未启动修稿。',
        'The associated draft is empty or unreadable; revision was not started.',
        '紐付いた草稿が空か読み込めないため、改稿を開始できませんでした。',
      ))
    }
    savedBody = refreshedBody
  }

  if (
    !draftMeta
    || !savedBody
    || !targetChecklist.snapshot.sourceDraft
    || !matchesReviewSource(targetChecklist.snapshot.sourceDraft, draftMeta, savedBody)
  ) {
    return fail(text(
      '源草稿已变化，未启动修稿；请点「整章重审」，再确认清单。',
      'The source draft changed, so revision was not started. Choose “Full review”, then confirm the checklist.',
      '元の草稿が変わったため、改稿を開始できませんでした。「章全体をレビュー」を選び、チェックリストを確定してください。',
    ))
  }

  const frozenGenerationModelId = availableGenerationModelId(useLLMStore.getState().models, initialModelId)
  if (!frozenGenerationModelId) return fail(modelUnavailableError(text))

  const { createRefineFromReviewWorkflow } = await import('../../services/workflows/chapter-workflow')
  if (!isStillCurrent()) return fail(null)
  if (!isChecklistStillCurrent(targetChecklist)) return fail(confirmRequiredError())
  const liveCheck = ensureLiveDraftCleanAndUnchanged(projectSession.projectPath, draftPath, baselineTab, text)
  if (!liveCheck.ok) return fail(liveCheck.blockedText)

  const definition = createRefineFromReviewWorkflow({
    projectPath: projectSession.projectPath,
    chapterNumber: draftMeta.chapterNumber || chapterNumber || 0,
    draftPath,
    draftContent: savedBody,
    confirmedReviewContent: targetChecklist.content,
    reviewSourceId: targetChecklist.reviewSourceId,
    generationModelId: frozenGenerationModelId,
  }, projectSession)
  const conflictError = checkWorkflowResourceConflict(definition, text)
  if (conflictError) return fail(conflictError)

  useWorkflowStore.getState().startWorkflow(definition, false)
  return { started: true, blockedText: null }
}

export async function executeReviewRevision(params: {
  projectSession: ProjectSessionContext
  draftPath: string
  chapterNumber?: number
  sourceReviewId: number
  generationModelId: string
  items: readonly EditableReviewItem[]
  summary: string
  authorGuidance: string
  goalReview?: ChapterGoalReview
  cycle?: ReviewCycleProjection | null
  initialSnapshot: HumanConfirmedReviewSnapshot | null
  confirmed: ConfirmedChecklist | null
  editingChecklist: boolean
  saveDraft?: () => Promise<void>
  isStillCurrent: () => boolean
  hasChecklistChanged: () => boolean
  isChecklistStillCurrent: (candidate: ConfirmedChecklist) => boolean
  confirmRequiredError: () => string
  onConfirmedWrite: (saved: ConfirmedChecklist) => { accepted: boolean; blockedText: string | null }
  text: LocalizedText
}): Promise<InternalRevisionLaunchResult> {
  const {
    projectSession, draftPath, chapterNumber, sourceReviewId, generationModelId,
    items, summary, authorGuidance, goalReview, cycle, initialSnapshot, confirmed, editingChecklist,
    saveDraft, isStillCurrent, hasChecklistChanged, isChecklistStillCurrent, confirmRequiredError, onConfirmedWrite, text,
  } = params
  const fail = (blockedText: string | null): InternalRevisionLaunchResult => ({ started: false, blockedText })

  const initialModelId = availableGenerationModelId(useLLMStore.getState().models, generationModelId)
  if (!initialModelId) return fail(modelUnavailableError(text))

  const savedDraft = await ensureDraftSaved({
    projectSession,
    draftPath,
    saveDraft,
    stillCurrent: isStillCurrent,
    saveFailedNote: note('草稿保存失败，未启动修稿。', 'Could not save the draft; revision did not start.', '草稿を保存できず、改稿を開始できませんでした。'),
    text,
  })
  if (!savedDraft.ok) return fail(savedDraft.blockedText)
  if (!isStillCurrent()) return fail(null)
  if (hasChecklistChanged()) return fail(confirmRequiredError())
  const initialTab = captureTabSnapshot(projectSession.projectPath, draftPath)

  const [{ parseDraftMeta, createRefineOnlyWorkflow }, { readResourceContent }] = await Promise.all([
    import('../../services/workflows/chapter-workflow'),
    import('../../services/resource-protocol'),
  ])
  if (!isStillCurrent()) return fail(null)
  if (hasChecklistChanged()) return fail(confirmRequiredError())

  const [draftMeta, sourceReview, savedBody] = await Promise.all([
    parseDraftMeta(draftPath, projectSession.projectPath, projectSession),
    ipc.invokeWithProjectSession(projectSession, 'db:review-get-full', sourceReviewId, projectSession.projectPath),
    readResourceContent(draftPath, projectSession),
  ])
  if (!isStillCurrent()) return fail(null)
  if (hasChecklistChanged()) return fail(confirmRequiredError())
  if (!draftMeta || !savedBody) {
    return fail(text(
      '找不到关联草稿，未启动修稿。',
      'The associated draft could not be found; revision was not started.',
      '紐付いた草稿が見つからず、改稿を開始できませんでした。',
    ))
  }
  const liveAfterLoad = ensureLiveDraftCleanAndUnchanged(projectSession.projectPath, draftPath, initialTab, text)
  if (!liveAfterLoad.ok) return fail(liveAfterLoad.blockedText)

  if (
    !sourceReview
    || sourceReview.id !== sourceReviewId
    || sourceReview.baseDraftId !== draftMeta.id
    || !sourceReview.sourceDraft
    || !matchesReviewSourceIdentity(sourceReview.sourceDraft, draftMeta)
  ) {
    return fail(text(
      '源草稿已变化，无法确认这份旧审稿；请点「整章重审」。',
      'The source draft changed, so this stale review cannot be confirmed. Choose “Full review”.',
      '元の草稿が変わったため、このレビューは確定できません。「章全体をレビュー」を選んでください。',
    ))
  }

  if (sourceReview.sourceDraft.content === savedBody) {
    let targetConfirmed = confirmed
    let confirmedJustNow = false
    if (editingChecklist || !targetConfirmed) {
      const confirmedResult = await confirmChecklistFromSource({
        projectSession,
        draftPath,
        sourceReviewId,
        initialTab,
        loaded: { draftMeta, sourceReview, savedBody },
        items,
        summary,
        authorGuidance,
        goalReview,
        cycle,
        initialSnapshot,
        isStillCurrent,
        hasChecklistChanged,
        confirmRequiredError,
        onConfirmedWrite,
        text,
      })
      if (!confirmedResult.confirmed) return fail(confirmedResult.blockedText)
      targetConfirmed = confirmedResult.confirmed
      confirmedJustNow = true
    }
    if (!isStillCurrent()) return fail(null)
    return launchConfirmedRevisionFromSource({
      projectSession,
      draftPath,
      chapterNumber,
      generationModelId: initialModelId,
      targetChecklist: targetConfirmed,
      initialTab,
      loaded: { draftMeta, savedBody, reverifyDiskBody: confirmedJustNow },
      isStillCurrent,
      isChecklistStillCurrent,
      confirmRequiredError,
      text,
    })
  }

  const liveDrift = assessPostReviewDrift(sourceReview.sourceDraft.content, savedBody, items)
  if (liveDrift.survivingApplied.some(({ item }) => !item.description.trim() || !item.category.trim() || !item.severity.trim())) {
    return fail(incompleteChecklistError(text))
  }
  const trimmedGuidance = authorGuidance.trim()
  if (liveDrift.survivingApplied.length === 0 && !trimmedGuidance) {
    return fail(text(
      '所选意见对应原文已改动，请点「整章重审」。',
      'Selected quotes changed. Choose “Full review”.',
      '選んだ引用箇所が変更されました。「章全体をレビュー」を押してください。',
    ))
  }

  const frozenModelId = availableGenerationModelId(useLLMStore.getState().models, initialModelId)
  if (!frozenModelId) return fail(modelUnavailableError(text))

  const writingLanguage = resolveWritingLanguage(useProjectStore.getState().currentProject?.novelConfig.writingLanguage)
  const userRefinePrompt = formatPostReviewRefinePrompt({
    survivingItems: liveDrift.survivingApplied,
    authorGuidance: trimmedGuidance,
    writingLanguage,
  })
  if (!isStillCurrent()) return fail(null)
  if (hasChecklistChanged()) return fail(confirmRequiredError())
  const finalCheck = ensureLiveDraftCleanAndUnchanged(projectSession.projectPath, draftPath, initialTab, text)
  if (!finalCheck.ok) return fail(finalCheck.blockedText)

  const definition = createRefineOnlyWorkflow({
    projectPath: projectSession.projectPath,
    chapterNumber: draftMeta.chapterNumber || chapterNumber || 0,
    draftPath,
    draftContent: savedBody,
    sourceDraft: {
      id: draftMeta.id,
      chapterNumber: draftMeta.chapterNumber,
      version: draftMeta.version,
      status: draftMeta.status,
      contentRevision: finalCheck.tab?.contentRevision ?? 0,
    },
    userRefinePrompt,
    generationModelId: frozenModelId,
  }, projectSession)
  const conflictError = checkWorkflowResourceConflict(definition, text)
  if (conflictError) return fail(conflictError)

  useWorkflowStore.getState().startWorkflow(definition, false)
  return { started: true, blockedText: null }
}
