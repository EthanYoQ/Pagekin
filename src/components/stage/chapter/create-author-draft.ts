import type { DraftMeta } from '../../../../electron/repositories/draft-repository'
import type { LocalizedText } from '../../../i18n/core'
import { caughtFailure, failureText, resultFailure, titledFallback } from '../../../i18n/app-errors'
import { tryReserveChapterStart } from '../../../services/chapter-start-reservation'
import { draftWriteFailure } from '../../../services/draft-write-failure'
import { ipc } from '../../../services/ipc-client'
import { draftAIResourceClaims } from '../../../services/workflows/chapter-workflow'
import { WORKING_DRAFT_STATUSES } from '../../../shared/draft-status'
import { globalEventBus } from '../../../shared/event-bus'
import { note } from '../../../shared/failure'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import { sameProjectSessionContext } from '../../../shared/project-session-context'
import { useDraftStore } from '../../../stores/draft-store'
import { currentInterfaceLocale } from '../../../stores/locale-store'
import { refreshChapterFacts } from '../../../stores/navigation/chapter-facts'
import { useWorkflowStore } from '../../../stores/workflow-store'
import { isProjectSessionCurrent } from '../../project-session-gate'
import { toast } from '../../ui/Toast'
import { explainChapterOccupied } from './chapter-occupied'
import { openDraftInChapterView, swapChapterTab } from './chapter-tab-routing'

const CREATE_DRAFT_FAILED = note('新建草稿失败', 'Could not create the draft.', '草稿を作成できませんでした。')
const OPEN_DRAFT_FAILED = note('草稿已新建，但没能打开。请再点一次打开。', 'The draft was created, but could not be opened. Try again to open it.', '草稿は作成されましたが開けませんでした。もう一度押して開いてください。')

export interface AuthorDraftStartOptions {
  chapterNumber: number
  chapterTitle: string
  tabId: string
  session: ProjectSessionContext
  text: LocalizedText
  existingDraft?: DraftMeta | null
  recoveredDraftId?: number | null
  onDraftCreated?: (draftId: number | null) => void
  canSwapTab: () => boolean
}

function draftsInSession(chapterNumber: number, session: ProjectSessionContext): DraftMeta[] {
  const store = useDraftStore.getState()
  return sameProjectSessionContext(store.dataProjectSession, session)
    ? (store.draftsByChapter[chapterNumber] ?? [])
    : []
}

type DraftLookupOutcome =
  | { kind: 'stale-session' }
  | { kind: 'found'; targetMeta: DraftMeta; drafts: DraftMeta[] }
  | { kind: 'confirmed-missing' }
  | { kind: 'failed' }

async function loadTargetDraftForChapter(
  draftId: number,
  chapterNumber: number,
  session: ProjectSessionContext,
): Promise<DraftLookupOutcome> {
  const [listResult, metaResult] = await Promise.allSettled([
    ipc.invokeWithProjectSession(session, 'db:draft-list', chapterNumber, session.projectPath),
    ipc.invokeWithProjectSession(session, 'db:draft-get-meta', draftId, session.projectPath),
  ])
  if (!isProjectSessionCurrent(session)) return { kind: 'stale-session' }
  const strictListOk = listResult.status === 'fulfilled' && Array.isArray(listResult.value)
  const sortedList = strictListOk ? [...listResult.value].sort((a, b) => b.version - a.version) : null
  if (sortedList) {
    useDraftStore.setState(state => ({
      draftsByChapter: {
        ...(sameProjectSessionContext(state.dataProjectSession, session) ? state.draftsByChapter : {}),
        [chapterNumber]: sortedList,
      },
      dataProjectKey: session.projectPath,
      dataProjectSession: session,
    }))
  }
  const createdMeta = metaResult.status === 'fulfilled' ? metaResult.value : null
  const targetMeta = createdMeta ?? sortedList?.find(candidate => candidate.id === draftId) ?? null
  if (targetMeta) {
    return { kind: 'found', targetMeta, drafts: sortedList ?? draftsInSession(chapterNumber, session) }
  }
  if (
    strictListOk
    && metaResult.status === 'fulfilled'
    && metaResult.value === null
    && !sortedList!.some(candidate => candidate.id === draftId)
  ) {
    return { kind: 'confirmed-missing' }
  }
  return { kind: 'failed' }
}

export async function createAuthorDraft({
  chapterNumber,
  chapterTitle,
  tabId,
  session,
  text,
  existingDraft,
  recoveredDraftId,
  onDraftCreated,
  canSwapTab,
}: AuthorDraftStartOptions): Promise<boolean> {
  const conflict = useWorkflowStore.getState().getResourceConflict({
    projectPath: session.projectPath,
    ...draftAIResourceClaims(chapterNumber),
  })
  if (conflict) {
    explainChapterOccupied(conflict, chapterNumber, 'start', text, true)
    return false
  }
  const releaseReservation = tryReserveChapterStart(session.projectPath, chapterNumber)
  if (!releaseReservation) {
    toast.warning(text(
      '这一章正在启动写作，请稍候。',
      'This chapter is already starting. Please wait.',
      'この章はすでに執筆を開始しています。少しお待ちください。',
    ))
    return false
  }
  let targetDraftId = recoveredDraftId ?? null
  const openTargetDraft = async (targetMeta: DraftMeta, drafts: DraftMeta[]): Promise<boolean> => {
    await refreshChapterFacts(drafts.length > 0 ? drafts : [targetMeta], session)
    if (!isProjectSessionCurrent(session)) return false
    globalEventBus.emit('REFRESH_RESOURCE', { resources: ['drafts'], projectPath: session.projectPath, projectSession: session })
    if (!canSwapTab()) return true
    const opened = await swapChapterTab(
      tabId,
      () => openDraftInChapterView(targetMeta, chapterTitle, session, canSwapTab),
    )
    if (!opened && isProjectSessionCurrent(session) && canSwapTab()) {
      toast.error(failureText(currentInterfaceLocale(), { note: OPEN_DRAFT_FAILED }))
    }
    return opened
  }
  try {
    if (targetDraftId !== null) {
      const lookup = await loadTargetDraftForChapter(targetDraftId, chapterNumber, session)
      if (lookup.kind === 'stale-session') return false
      if (lookup.kind === 'found') return await openTargetDraft(lookup.targetMeta, lookup.drafts)
      if (lookup.kind === 'confirmed-missing') {
        targetDraftId = null
        onDraftCreated?.(null)
      } else {
        toast.error(failureText(currentInterfaceLocale(), { note: OPEN_DRAFT_FAILED }))
        return false
      }
    }
    if (existingDraft && existingDraft.id !== recoveredDraftId) {
      targetDraftId = existingDraft.id
      onDraftCreated?.(existingDraft.id)
      const drafts = draftsInSession(chapterNumber, session)
      return await openTargetDraft(existingDraft, drafts.length > 0 ? drafts : [existingDraft])
    }
    const created = await ipc.invokeWithProjectSession(
      session,
      'db:draft-create',
      { chapterNumber, version: 1, source: 'author', content: '', wordCount: 0 },
      session.projectPath,
    )
    if (!isProjectSessionCurrent(session)) return false
    if (!created.success || created.id === undefined) {
      if (resultFailure(created)?.code === 'DRAFT_AUTHOR_WORKING_EXISTS') {
        await useDraftStore.getState().loadChapterDrafts(chapterNumber, session.projectPath, session)
        if (!isProjectSessionCurrent(session)) return false
        const drafts = draftsInSession(chapterNumber, session)
        const existing = drafts.find(candidate => (WORKING_DRAFT_STATUSES as readonly string[]).includes(candidate.status))
        if (existing) {
          targetDraftId = existing.id
          onDraftCreated?.(existing.id)
          return await openTargetDraft(existing, drafts)
        }
      }
      toast.error(failureText(currentInterfaceLocale(), titledFallback(CREATE_DRAFT_FAILED, draftWriteFailure(created))))
      return false
    }
    targetDraftId = created.id
    onDraftCreated?.(targetDraftId)
    const lookup = await loadTargetDraftForChapter(targetDraftId, chapterNumber, session)
    if (lookup.kind === 'stale-session') return false
    if (lookup.kind !== 'found') {
      toast.error(failureText(currentInterfaceLocale(), { note: OPEN_DRAFT_FAILED }))
      return false
    }
    return await openTargetDraft(lookup.targetMeta, lookup.drafts)
  } catch (error) {
    if (isProjectSessionCurrent(session)) {
      toast.error(failureText(
        currentInterfaceLocale(),
        titledFallback(targetDraftId !== null ? OPEN_DRAFT_FAILED : CREATE_DRAFT_FAILED, caughtFailure(error)),
      ))
    }
    return false
  } finally {
    releaseReservation()
  }
}
