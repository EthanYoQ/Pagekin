import {
  CHAPTER_CARD_TAB_ID,
  discardChapterCardProjectDraft,
  parseChapterCardDraftLedger,
  persistChapterCardDraftLedger,
} from '../components/editor/chapter-card-draft-ledger'
import { parseResourceUri } from '../shared/project-paths'
import { useChapterEphemeralDraftStore } from './chapter-ephemeral-draft-store'
import { useCharacterStore } from './character-store'
import { useEditorStore, type EditorTab } from './editor-store'
import { useProjectStore } from './project-store'
import {
  CHARACTER_DRAFT_TAB,
  CONFIG_DRAFT_TAB,
  createEmptyProjectEditorDraftLedger,
  parseProjectEditorDraftLedger,
} from './project-editor-draft-ledger'
import type { ProjectSessionContext } from '../shared/ipc-channels'
import {
  projectSessionContextFromProject,
  sameProjectPathKey,
  sameProjectSessionContext,
} from '../shared/project-session-context'

function isExpectedProjectSessionCurrent(
  projectKey: string,
  expectedProjectSession: ProjectSessionContext,
): boolean {
  return sameProjectPathKey(projectKey, expectedProjectSession.projectPath)
    && sameProjectSessionContext(
      expectedProjectSession,
      projectSessionContextFromProject(useProjectStore.getState().currentProject),
    )
}

function draftIdOfChapterTab(tab: Pick<EditorTab, 'type' | 'draftId' | 'filePath'>): number | null {
  if (tab.type !== 'chapter') return null
  if (typeof tab.draftId === 'number' && Number.isSafeInteger(tab.draftId) && tab.draftId > 0) {
    return tab.draftId
  }
  const parsed = tab.filePath ? parseResourceUri(tab.filePath) : null
  return parsed?.kind === 'draft' ? parsed.id : null
}

function clearDirtyChapterTabAnnotations(
  tabs: readonly EditorTab[],
  session: ProjectSessionContext | null | undefined,
  filterBySessionPath = false,
): void {
  if (!session) return
  const ephemeralStore = useChapterEphemeralDraftStore.getState()
  for (const tab of tabs) {
    if (filterBySessionPath && tab.projectKey && !sameProjectPathKey(tab.projectKey, session.projectPath)) continue
    const draftId = draftIdOfChapterTab(tab)
    if (draftId !== null) {
      ephemeralStore.clearDraftInlineAnnotations(session, draftId)
    }
  }
}

function discardDirtyTabs(dirtyTabIds: ReadonlySet<string>): void {
  useEditorStore.setState((state) => {
    const tabs = state.tabs
      .filter(tab => !dirtyTabIds.has(tab.id) || tab.pinned)
      .map(tab => (
        dirtyTabIds.has(tab.id) && tab.pinned
          ? {
              ...tab,
              content: tab.savedContent ?? tab.content,
              dirty: false,
            }
          : tab
      ))
    const activeTabId = state.activeTabId && dirtyTabIds.has(state.activeTabId)
      && !tabs.some(tab => tab.id === state.activeTabId)
      ? (tabs[tabs.length - 1]?.id ?? null)
      : state.activeTabId
    return { tabs, activeTabId }
  })
}

export function discardAndCloseEditorTab(
  tabId: string,
  expectedProjectSession: ProjectSessionContext,
): void {
  const editor = useEditorStore.getState()
  const tab = editor.tabs.find(candidate => candidate.id === tabId)
  if (!tab || tab.pinned) return

  const projectKey = tab.projectKey
  if (projectKey) {
    if (
      !isExpectedProjectSessionCurrent(projectKey, expectedProjectSession)
      || (
        tab.projectSessionLease !== undefined
        && tab.projectSessionLease !== expectedProjectSession.leaseId
      )
    ) return
    if (tab.type === 'character') {
      useCharacterStore.getState().discardDraft(projectKey, expectedProjectSession)
    } else if (tab.type === 'config') {
      useProjectStore.getState().discardNovelConfigDraft(projectKey, expectedProjectSession)
    } else if (tab.type === 'chapter-card' && !tab.planningRecovery) {
      const ledger = parseChapterCardDraftLedger(
        useEditorStore.getState().draftLedgers[CHAPTER_CARD_TAB_ID],
      )
      persistChapterCardDraftLedger(
        useEditorStore.getState(),
        discardChapterCardProjectDraft(ledger, projectKey),
      )
    } else if (tab.type === 'chapter') {
      const draftId = draftIdOfChapterTab(tab)
      if (draftId !== null) {
        useChapterEphemeralDraftStore.getState().clearDraftInlineAnnotations(expectedProjectSession, draftId)
      }
    }
  }

  useEditorStore.getState().closeTab(tabId)
}

export function discardCurrentProjectEditorChanges(
  projectKey: string,
  expectedProjectSession: ProjectSessionContext,
): void {
  if (!isExpectedProjectSessionCurrent(projectKey, expectedProjectSession)) return
  const dirtyTabs = useEditorStore.getState().tabs.filter(tab => (
    tab.dirty
    && (tab.projectKey === projectKey || tab.projectKey === undefined)
  ))
  const dirtyTabIds = new Set(dirtyTabs.map(tab => tab.id))
  clearDirtyChapterTabAnnotations(dirtyTabs, expectedProjectSession)
  useCharacterStore.getState().discardDraft(projectKey, expectedProjectSession)
  useProjectStore.getState().discardNovelConfigDraft(projectKey, expectedProjectSession)

  const editor = useEditorStore.getState()
  const chapterLedger = parseChapterCardDraftLedger(
    editor.draftLedgers[CHAPTER_CARD_TAB_ID],
  )
  persistChapterCardDraftLedger(
    editor,
    discardChapterCardProjectDraft(chapterLedger, projectKey),
  )

  discardDirtyTabs(dirtyTabIds)
}

export function discardAllEditorChanges(): void {
  const editorBeforeDiscard = useEditorStore.getState()
  const dirtyTabs = editorBeforeDiscard.tabs.filter(tab => tab.dirty)
  const dirtyTabIds = new Set(dirtyTabs.map(tab => tab.id))
  const characterLedger = parseProjectEditorDraftLedger<unknown>(
    editorBeforeDiscard.draftLedgers[CHARACTER_DRAFT_TAB.id],
  )
  const configLedger = parseProjectEditorDraftLedger<unknown>(
    editorBeforeDiscard.draftLedgers[CONFIG_DRAFT_TAB.id],
  )
  const chapterLedger = parseChapterCardDraftLedger(
    editorBeforeDiscard.draftLedgers[CHAPTER_CARD_TAB_ID],
  )

  const currentProjectSession = projectSessionContextFromProject(
    useProjectStore.getState().currentProject,
  )
  if (currentProjectSession) {
    if (characterLedger.projects.some(project => (
      sameProjectPathKey(project.projectKey, currentProjectSession.projectPath)
    ))) {
      useCharacterStore.getState().discardDraft(
        currentProjectSession.projectPath,
        currentProjectSession,
      )
    }
    if (configLedger.projects.some(project => (
      sameProjectPathKey(project.projectKey, currentProjectSession.projectPath)
    ))) {
      useProjectStore.getState().discardNovelConfigDraft(
        currentProjectSession.projectPath,
        currentProjectSession,
      )
    }
  }

  const editor = useEditorStore.getState()
  editor.setDraftLedger(
    CHARACTER_DRAFT_TAB.id,
    JSON.stringify(createEmptyProjectEditorDraftLedger()),
  )
  editor.setDraftLedger(
    CONFIG_DRAFT_TAB.id,
    JSON.stringify(createEmptyProjectEditorDraftLedger()),
  )
  persistChapterCardDraftLedger(editor, {
    ...chapterLedger,
    projects: [],
  })

  clearDirtyChapterTabAnnotations(
    dirtyTabs,
    currentProjectSession ?? useChapterEphemeralDraftStore.getState().session,
    true,
  )

  discardDirtyTabs(dirtyTabIds)
}
