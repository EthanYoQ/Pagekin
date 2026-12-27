import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DraftMeta } from '../../../../../electron/repositories/draft-repository'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { useDraftStore } from '../../../../stores/draft-store'
import { useEditorStore } from '../../../../stores/editor-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import { toast } from '../../../ui/Toast'
import { createAuthorDraft } from '../create-author-draft'

const PROJECT_PATH = 'C:\\novels\\author-draft-recovery'
const SESSION = { projectId: 'author-draft-recovery', leaseId: 'lease-recovery', projectPath: PROJECT_PATH }
const originalProject = useProjectStore.getState()
const originalDraft = useDraftStore.getState()
const originalEditor = useEditorStore.getState()
const originalWorkflow = useWorkflowStore.getState()

function draftMeta(id: number): DraftMeta {
  return {
    id,
    chapterNumber: 3,
    version: 1,
    status: 'draft',
    source: 'author',
    contentId: id,
    wordCount: 0,
    sourceDependencies: [],
    dependenciesStale: false,
    finalizationId: null,
    createdAt: '2026-12-27 00:00:00',
    updatedAt: '2026-12-27 00:00:00',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
  useProjectStore.setState({
    currentProject: {
      id: SESSION.projectId,
      sessionLease: SESSION.leaseId,
      name: '雾港',
      path: PROJECT_PATH,
    } as never,
  })
  setActiveProjectSessionContext(SESSION)
  useDraftStore.setState({
    draftsByChapter: {},
    dataProjectKey: PROJECT_PATH,
    dataProjectSession: SESSION,
    loading: false,
  })
  useEditorStore.setState({
    tabs: [{
      id: 'tab-plan',
      title: '第 3 章',
      filePath: 'ai-novel://chapter-plan/3',
      content: '',
      isDirty: false,
      type: 'chapter',
      chapterNumber: 3,
    } as never],
    activeTabId: 'tab-plan',
  })
  useWorkflowStore.setState({ activeRuns: [], history: [] })
})

afterEach(() => {
  vi.restoreAllMocks()
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useProjectStore.setState(originalProject, true)
  useDraftStore.setState(originalDraft, true)
  useEditorStore.setState(originalEditor, true)
  useWorkflowStore.setState(originalWorkflow, true)
})

describe('createAuthorDraft recovery behavior', () => {
  it('clears stale recoveredDraftId and creates + opens a fresh draft in the same click when draft is confirmed missing', async () => {
    const freshDraft = draftMeta(88)
    let created = false
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:draft-list') return created ? [freshDraft] : []
      if (channel === 'db:draft-get-meta') {
        const draftId = args[0] as number
        return draftId === 88 ? freshDraft : null
      }
      if (channel === 'db:draft-create') {
        created = true
        return { success: true, id: 88 }
      }
      if (channel === 'db:draft-get-full') return { ...freshDraft, content: '' }
      if (channel === 'db:draft-get-all') return created ? [freshDraft] : []
      if (channel === 'db:blueprint-get-all') return []
      throw new Error(`unexpected IPC ${channel}`)
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => undefined)
    const draftIdCalls: Array<number | null> = []

    const opened = await createAuthorDraft({
      chapterNumber: 3,
      chapterTitle: '北堤夜雾',
      tabId: 'tab-plan',
      session: SESSION,
      text: zh => zh,
      recoveredDraftId: 42,
      onDraftCreated: id => draftIdCalls.push(id),
      canSwapTab: () => true,
    })

    expect(opened).toBe(true)
    expect(draftIdCalls).toEqual([null, 88])
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:draft-create')).toHaveLength(1)
    expect(toastError).not.toHaveBeenCalled()
    expect(useEditorStore.getState().tabs[0]?.filePath).toBe('ai-novel://draft/88')
  })

  it('preserves recoveredDraftId without creating a duplicate draft when meta lookup hits a transient IPC rejection', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:draft-list') return []
      if (channel === 'db:draft-get-meta') throw new Error('SQLITE_BUSY')
      if (channel === 'db:draft-create') return { success: true, id: 99 }
      throw new Error(`unexpected IPC ${channel}`)
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => undefined)
    const draftIdCalls: Array<number | null> = []

    const opened = await createAuthorDraft({
      chapterNumber: 3,
      chapterTitle: '北堤夜雾',
      tabId: 'tab-plan',
      session: SESSION,
      text: zh => zh,
      recoveredDraftId: 42,
      onDraftCreated: id => draftIdCalls.push(id),
      canSwapTab: () => true,
    })

    expect(opened).toBe(false)
    expect(draftIdCalls).toEqual([])
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:draft-create')).toHaveLength(0)
    expect(toastError).toHaveBeenCalledTimes(1)
  })

  it('preserves recoveredDraftId without creating a duplicate draft when db:draft-list rejects while db:draft-get-meta returns null', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:draft-list') throw new Error('SQLITE_BUSY')
      if (channel === 'db:draft-get-meta') return null
      if (channel === 'db:draft-create') return { success: true, id: 99 }
      throw new Error(`unexpected IPC ${channel}`)
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => undefined)
    const draftIdCalls: Array<number | null> = []

    const opened = await createAuthorDraft({
      chapterNumber: 3,
      chapterTitle: '北堤夜雾',
      tabId: 'tab-plan',
      session: SESSION,
      text: zh => zh,
      recoveredDraftId: 42,
      onDraftCreated: id => draftIdCalls.push(id),
      canSwapTab: () => true,
    })

    expect(opened).toBe(false)
    expect(draftIdCalls).toEqual([])
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:draft-create')).toHaveLength(0)
    expect(toastError).toHaveBeenCalledTimes(1)
  })

  it('creates and opens chapter 1 cleanly with an empty title when the project has zero blueprints', async () => {
    const ch1Draft: DraftMeta = { ...draftMeta(101), chapterNumber: 1 }
    let created = false
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:draft-create') {
        created = true
        return { success: true, id: 101 }
      }
      if (channel === 'db:draft-list') return created ? [ch1Draft] : []
      if (channel === 'db:draft-get-meta') return created ? ch1Draft : null
      if (channel === 'db:draft-get-full') return { ...ch1Draft, content: '' }
      if (channel === 'db:draft-get-all') return created ? [ch1Draft] : []
      if (channel === 'db:blueprint-get-all') return []
      throw new Error(`unexpected IPC ${channel}`)
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => undefined)
    useEditorStore.setState({
      tabs: [{
        id: 'tab-plan-ch1',
        name: '第 1 章',
        type: 'chapter',
        chapterNumber: 1,
        projectKey: PROJECT_PATH,
        projectSessionLease: SESSION.leaseId,
      } as never],
      activeTabId: 'tab-plan-ch1',
    })

    const opened = await createAuthorDraft({
      chapterNumber: 1,
      chapterTitle: '',
      tabId: 'tab-plan-ch1',
      session: SESSION,
      text: zh => zh,
      canSwapTab: () => true,
    })

    expect(opened).toBe(true)
    expect(toastError).not.toHaveBeenCalled()
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:draft-create')).toHaveLength(1)
    expect(useEditorStore.getState().tabs[0]).toMatchObject({
      filePath: 'ai-novel://draft/101',
      chapterNumber: 1,
    })
  })
})
