import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { translate } from '../../../../i18n/core'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  confirm: vi.fn(async () => true),
  toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() },
}))

vi.mock('../../../../services/ipc-client', () => ({
  ipc: { invokeWithProjectSession: mocks.invoke },
}))
vi.mock('../../../ui/Confirm', () => ({ confirm: mocks.confirm }))
vi.mock('../../../ui/Toast', () => ({ toast: mocks.toast }))
vi.mock('../../../project-session-gate', () => ({
  captureProjectSession: () => ({ projectId: 'p1', projectPath: 'C:/novels/book', leaseId: 'lease-1' }),
  isProjectSessionCurrent: () => true,
  isProjectSessionPath: () => true,
}))

import { globalEventBus } from '../../../../shared/event-bus'
import {
  makeChapterDraftEphemeralTarget,
  useChapterEphemeralDraftStore,
} from '../../../../stores/chapter-ephemeral-draft-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { deleteDraftVersion } from '../draft-deletion'
import { deleteFinalizedChapter } from '../finalized-chapter-deletion'

const originalLocale = useLocaleStore.getState().locale
const input = {
  project: { id: 'p1', path: 'C:/novels/book', sessionLease: 'lease-1' },
  projectPath: 'C:/novels/book',
  draftId: 7,
  chapterNumber: 3,
  displayName: '第3章',
  tabFilePath: 'draft:7',
  surface: 'manuscript' as const,
}

beforeEach(() => { vi.clearAllMocks() })
afterEach(() => {
  useLocaleStore.setState({ locale: originalLocale })
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
})

describe('删除定稿失败时的说明', () => {
  it.each([
    ['zh-CN', '删除失败', '没有执行，作品切换或重新打开过'],
    ['en-US', 'Delete failed', 'Nothing was done: the book was switched or reopened'],
  ] as const)('%s 界面：会话失效码显示登记的说明，未登记的码和没有原因时用通用说明', async (locale, heading, stale) => {
    useLocaleStore.setState({ locale })
    for (const [error, detail] of [
      ['PROJECT_SESSION_STALE', stale],
      ['SOMETHING_NEW_FROM_MAIN', translate(locale, 'error.unregisteredCode')],
      [undefined, translate(locale, 'error.unregisteredCode')],
    ] as const) {
      mocks.toast.error.mockClear()
      mocks.invoke.mockResolvedValue({ committed: false, success: false, ...(error ? { failure: { code: error } } : {}) })
      await deleteFinalizedChapter(input)
      const [message] = mocks.toast.error.mock.calls[0] as [string]
      expect(message.startsWith(`${heading}\n\n${detail}`)).toBe(true)
      expect(message).not.toMatch(/PROJECT_SESSION_STALE|SOMETHING_NEW_FROM_MAIN/)
    }
  })
})

describe('删除定稿章之后的提示用作者看得懂的话', () => {
  const JARGON = /投影|projection/i
  const committed = (result: Record<string, unknown>) => mocks.invoke.mockImplementation(async (_session: unknown, channel: string) => (
    channel === 'chapter:delete-finalized' ? { committed: true, ...result } : []
  ))

  it.each([
    ['zh-CN', 'manuscript', '重试清理'],
    ['zh-CN', 'draft', '重试清理'],
    ['en-US', 'manuscript', 'Retry cleanup'],
    ['en-US', 'draft', 'Retry cleanup'],
  ] as const)('%s 界面的 %s 入口：清理没做完时说明章节已进回收站、去哪里重试，不出现内部术语', async (locale, surface, retry) => {
    useLocaleStore.setState({ locale })
    committed({ success: false, failure: { code: 'CHAPTER_DELETE_CLEANUP_INCOMPLETE' } })
    await deleteFinalizedChapter({ ...input, surface })
    const [message] = mocks.toast.warning.mock.calls[0] as [string]
    expect(message).toContain(retry)
    expect(message).toMatch(/已进回收站，正文文件或知识库没清完|Moved to the trash, but the manuscript file or knowledge base is not fully cleaned up/u)
    expect(message).not.toMatch(JARGON)
  })

  it.each(['zh-CN', 'en-US'] as const)('%s 界面：删除正文成功的提示不出现内部术语', async (locale) => {
    useLocaleStore.setState({ locale })
    committed({ success: true })
    await deleteFinalizedChapter(input)
    const [message] = mocks.toast.success.mock.calls[0] as [string]
    expect(message).toContain('第3章')
    expect(message).not.toMatch(JARGON)
  })

  it.each(['zh-CN', 'en-US'] as const)('%s 界面：旧定稿要先人工核对知识库时，确认框的标题与说明不出现内部术语', async (locale) => {
    useLocaleStore.setState({ locale })
    mocks.invoke.mockResolvedValue({ committed: false, operation: { operationId: 'op-1', legacyKnowledgeAuthorization: 'required' } })
    mocks.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await deleteFinalizedChapter(input)
    const [message, options] = mocks.confirm.mock.calls[1] as unknown as [string, { title: string }]
    expect(message).not.toMatch(JARGON)
    expect(options.title).not.toMatch(JARGON)
  })
})

describe('删除定稿章前的确认说明（#564）', () => {
  const zh = ['移到回收站，可以随时恢复', '后面的章节', '可能要跟着改', '「重新打开修改」']
  const en = ['move to the trash and can be restored', 'Later chapters', 'may need changes', '“Reopen to edit”']
  it.each([
    ['zh-CN', 'manuscript', zh],
    ['zh-CN', 'draft', zh],
    ['en-US', 'manuscript', en],
    ['en-US', 'draft', en],
  ] as const)('%s 界面的 %s 入口：短短几行写明进回收站可恢复、后面章节可能要改、只想修改用重新打开修改，不再说无法恢复或要点待更新；取消后不删', async (locale, surface, phrases) => {
    useLocaleStore.setState({ locale })
    mocks.confirm.mockResolvedValueOnce(false)
    await deleteFinalizedChapter({ ...input, surface })
    const [message] = mocks.confirm.mock.calls[0] as unknown as [string]
    for (const phrase of phrases) expect(message).toContain(phrase)
    expect(message.split('\n')).toHaveLength(4)
    expect(message).not.toMatch(/投影|定稿事实|无法恢复|待更新|projection|finalized fact|cannot be undone|out of date/)
    expect(mocks.invoke).not.toHaveBeenCalled()
  })
})

describe('删除定稿章成功后的说明（#564）', () => {
  it('角色名单跟着重读：这一章整理出的状态已经作废', async () => {
    const refreshed = vi.fn()
    const off = globalEventBus.on('REFRESH_RESOURCE', refreshed)
    mocks.invoke.mockResolvedValue({ committed: true, success: true, operation: { legacyKnowledgeAuthorization: 'not_required' } })
    try { await deleteFinalizedChapter(input) } finally { off() }
    expect(refreshed.mock.calls[0]?.[0].resources).toContain('characterCards')
  })

  it('侧栏删除定稿章或单稿版本成功后清理对应章节/草稿的会话暂存状态', async () => {
    const session = { projectId: 'p1', projectPath: 'C:/novels/book', leaseId: 'lease-1' }
    const store = useChapterEphemeralDraftStore.getState()
    store.syncSession(session)
    const ch3Draft7 = makeChapterDraftEphemeralTarget(session, 3, 7)!
    const ch3Draft8 = makeChapterDraftEphemeralTarget(session, 3, 8)!
    const ch4Draft9 = makeChapterDraftEphemeralTarget(session, 4, 9)!
    store.setInlineAnnotations(ch3Draft7, [{ id: 'a7', from: 0, to: 2, selectedText: '正文', instruction: '修' }])
    store.setInlineAnnotations(ch3Draft8, [{ id: 'a8', from: 0, to: 2, selectedText: '重开', instruction: '修' }])
    store.setInlineAnnotations(ch4Draft9, [{ id: 'a9', from: 0, to: 2, selectedText: '下章', instruction: '修' }])

    mocks.invoke.mockImplementation(async (_s: unknown, channel: string) => (
      channel === 'db:draft-delete' ? { success: true } : []
    ))
    const deletedDraft = await deleteDraftVersion({
      draft: {
        id: 8,
        chapterNumber: 3,
        version: 2,
        status: 'draft',
        source: 'write',
        contentId: 8,
        wordCount: 100,
        finalizationId: null,
        createdAt: '',
        updatedAt: '',
        sourceDependencies: [],
        dependenciesStale: false,
      },
      displayName: '第3章 v2',
      projectKey: session.projectPath,
      project: {
        ...input.project,
        name: '测试作品',
        novelConfig: {
          genre: '悬疑',
          subGenre: '',
          targetAudience: '成人',
          totalChapters: 12,
          wordsPerChapter: 3000,
          plotStructure: 'three_act',
          narrativePOV: 'third_limited',
          coreOutline: '',
          worldSetting: '',
          goldenFinger: '',
          protagonistProfile: '',
          globalGuidance: '',
        },
        characterStates: '',
        createdAt: '',
        updatedAt: '',
      },
    })
    expect(deletedDraft).toBe(true)
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(ch3Draft8)).toEqual([])
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(ch3Draft7)).toHaveLength(1)

    mocks.invoke.mockImplementation(async (_s: unknown, channel: string) => (
      channel === 'chapter:delete-finalized' ? { committed: true, success: true, operation: { legacyKnowledgeAuthorization: 'not_required' } } : []
    ))
    await deleteFinalizedChapter(input)
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(ch3Draft7)).toEqual([])
    expect(useChapterEphemeralDraftStore.getState().getInlineAnnotations(ch4Draft9)).toHaveLength(1)
  })

  it.each([
    ['zh-CN', ['「第3章」', '移到回收站', '可以随时恢复']],
    ['en-US', ['“第3章”', 'to the trash', 'restore it']],
  ] as const)('%s 界面：提示移到了回收站、可以恢复', async (locale, phrases) => {
    useLocaleStore.setState({ locale })
    mocks.invoke.mockResolvedValue({ committed: true, success: true, operation: { legacyKnowledgeAuthorization: 'not_required' } })
    await deleteFinalizedChapter(input)
    const [message] = mocks.toast.success.mock.calls[0] as unknown as [string]
    for (const phrase of phrases) expect(message).toContain(phrase)
  })
})
