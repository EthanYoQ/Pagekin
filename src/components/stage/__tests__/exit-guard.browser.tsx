/* eslint-disable react-refresh/only-export-components */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { page } from 'vitest/browser'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore } from '../../../stores/workflow-store'
import {
  registerEditorExitSaveHandler,
  useEditorStore,
} from '../../../stores/editor-store'
import {
  makeChapterDraftEphemeralTarget,
  useChapterEphemeralDraftStore,
} from '../../../stores/chapter-ephemeral-draft-store'
import {
  claimUnsavedEdits,
  stopUnsavedEditsMirror,
} from '../../../stores/unsaved-edits-mirror'
import { useWindowCloseGuard } from '../../layout/use-window-close-guard'
import ExitGuardDialog from '../ExitGuardDialog'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function GuardedExit() {
  return <ExitGuardDialog guard={useWindowCloseGuard()} />
}

const PROJECT = 'C:\\novels\\native-exit'
const originalEditorState = useEditorStore.getState()
const originalProjectState = useProjectStore.getState()
const originalLocaleState = useLocaleStore.getState()

let root: Root
let container: HTMLDivElement
let invoke: ReturnType<typeof vi.fn>
let closeRequested: ((payload: { requestId: string }) => void) | undefined

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(next => { resolve = next })
  return { promise, resolve }
}

beforeEach(() => {
  useEditorStore.getState().clearTabs()
  useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
  useProjectStore.setState({
    currentProject: {
      id: 'native-exit',
      sessionLease: 'native-exit-lease',
      name: 'Native exit',
      path: PROJECT,
      novelConfig: {},
    } as never,
  })
  useLocaleStore.setState({ locale: 'zh-CN' })
  useWorkflowStore.setState({ activeRuns: [] })
  invoke = vi.fn(async () => ({ success: true }))
  closeRequested = undefined
  Object.defineProperty(window, 'aiNovelAPI', {
    configurable: true,
    value: {
      invoke,
      on: vi.fn((channel: string, callback: (payload: { requestId: string }) => void) => {
        if (channel === 'window:close-requested') closeRequested = callback
        return () => { closeRequested = undefined }
      }),
      once: vi.fn(),
      send: vi.fn(),
      setZoomLevel: vi.fn(),
      setZoomFactor: vi.fn(),
      getZoomLevel: vi.fn(() => 0),
    },
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  stopUnsavedEditsMirror()
  useChapterEphemeralDraftStore.getState().clearAllEphemeralDrafts()
  useEditorStore.setState(originalEditorState)
  useProjectStore.setState(originalProjectState)
  useLocaleStore.setState(originalLocaleState)
  Reflect.deleteProperty(window, 'aiNovelAPI')
})

describe('关窗时的退出确认', () => {
  it('lets a clean system close proceed without prompting', async () => {
    await act(async () => root.render(<GuardedExit />))

    await act(async () => closeRequested?.({ requestId: 'close-clean' }))

    expect(invoke).toHaveBeenCalledWith('window:resolve-close', 'close-clean', 'proceed')
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
  })

  it('有未保存内容时告诉主进程，保存后撤回', async () => {
    await act(async () => root.render(<GuardedExit />))
    expect(invoke).not.toHaveBeenCalled()

    await act(async () => useEditorStore.setState({
      tabs: [{ id: 'draft-a', name: '第一章', type: 'chapter', projectKey: PROJECT, content: 'AB', contentRevision: 2, dirty: true }],
    }))
    expect(invoke).toHaveBeenLastCalledWith('window:hold-session-end', '有未保存的修改')

    const reported = invoke.mock.calls.length
    await act(async () => useEditorStore.getState().updateTabContent('draft-a', 'ABC'))
    expect(invoke).toHaveBeenCalledTimes(reported)

    await act(async () => useEditorStore.setState({ tabs: [] }))
    expect(invoke).toHaveBeenLastCalledWith('window:hold-session-end', null)
  })

  it('继续打字时不重新解析其他编辑器的草稿账本', async () => {
    useEditorStore.setState({
      tabs: [{ id: 'draft-a', name: '第一章', type: 'chapter', projectKey: PROJECT, content: 'AB', contentRevision: 2, dirty: true }],
      draftLedgers: { config: JSON.stringify({ version: 1, projects: [{ projectKey: PROJECT }] }) },
    })
    await act(async () => root.render(<GuardedExit />))
    const parse = vi.spyOn(JSON, 'parse')
    onTestFinished(() => { parse.mockRestore() })

    await act(async () => useEditorStore.getState().updateTabContent('draft-a', 'ABC'))
    expect(parse.mock.calls.filter(([text]) => text === useEditorStore.getState().draftLedgers.config)).toEqual([])

    await act(async () => useEditorStore.setState({ tabs: [] }))
    expect(invoke).not.toHaveBeenCalledWith('window:hold-session-end', null)
  })

  it('supports cancel, save, and discard without losing a failed or newly edited draft', async () => {
    useEditorStore.setState({
      tabs: [{
        id: 'draft-a',
        name: '第一章',
        type: 'chapter',
        projectKey: PROJECT,
        content: 'AB',
        contentRevision: 2,
        dirty: true,
      }],
    })
    await act(async () => root.render(<GuardedExit />))

    await act(async () => closeRequested?.({ requestId: 'close-cancel' }))
    await expect.element(page.getByRole('dialog')).toBeVisible()
    await act(async () => page.getByRole('button', { name: '取消' }).click())
    expect(invoke).toHaveBeenCalledWith('window:resolve-close', 'close-cancel', 'cancel')
    expect(useEditorStore.getState().tabs[0]?.dirty).toBe(true)

    registerEditorExitSaveHandler({
      tabId: 'draft-a',
      type: 'chapter',
      projectKey: PROJECT,
      save: async () => {
        useEditorStore.getState().updateTabContent('draft-a', 'ABC')
        useEditorStore.getState().settleTabSave('draft-a', { content: 'AB', contentRevision: 2 })
      },
    })
    await act(async () => closeRequested?.({ requestId: 'close-save-race' }))
    await act(async () => page.getByRole('button', { name: '保存并退出' }).click())
    await expect.element(page.getByText('保存期间仍有未保存修改，已取消退出')).toBeVisible()
    expect(invoke).not.toHaveBeenCalledWith('window:resolve-close', 'close-save-race', 'proceed')
    expect(useEditorStore.getState().tabs[0]).toMatchObject({ content: 'ABC', dirty: true })
    useEditorStore.setState({
      draftLedgers: {
        config: JSON.stringify({
          version: 1,
          projects: [{ projectKey: PROJECT, baseValue: {}, draftValue: { genre: '未保存配置' } }],
        }),
      },
    })
    await act(async () => page.getByRole('button', { name: '放弃并退出' }).click())
    expect(invoke).toHaveBeenCalledWith('window:resolve-close', 'close-save-race', 'proceed')
    expect(invoke).not.toHaveBeenCalledWith('window:resolve-close', 'close-save-race', 'cancel')
    expect(invoke).not.toHaveBeenCalledWith('window:close')
    expect(useEditorStore.getState().tabs.some(tab => tab.dirty)).toBe(false)
    expect(JSON.parse(useEditorStore.getState().draftLedgers.config).projects).toEqual([])
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
  })

  it.each([
    ['business failure', () => Promise.resolve({ success: false }), '退出请求已失效，请重试'],
    ['transport rejection', () => Promise.reject(new Error('IPC unavailable')), '出了意外问题，暂时说不清原因。请再试一次。'],
  ] as const)('keeps unsaved changes when discard-and-exit hits a %s', async (_label, failure, errorText) => {
    useEditorStore.setState({
      tabs: [{
        id: 'draft-a',
        name: '第一章',
        type: 'chapter',
        projectKey: PROJECT,
        content: '未保存正文',
        dirty: true,
      }],
    })
    await act(async () => root.render(<GuardedExit />))
    invoke.mockImplementationOnce(failure)

    await act(async () => closeRequested?.({ requestId: 'close-rejected' }))
    await act(async () => page.getByRole('button', { name: '放弃并退出' }).click())

    expect(useEditorStore.getState().tabs[0]).toMatchObject({
      content: '未保存正文',
      dirty: true,
    })
    await expect.element(page.getByText(errorText)).toBeVisible()
  })

  it('日文界面：放弃并退出失败时说明用日文（#722）', async () => {
    useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: 'en-US' })
    useEditorStore.setState({
      tabs: [{ id: 'draft-a', name: '第一章', type: 'chapter', projectKey: PROJECT, content: '未保存正文', dirty: true }],
    })
    await act(async () => root.render(<GuardedExit />))
    invoke.mockImplementationOnce(() => Promise.resolve({ success: false }))

    await act(async () => closeRequested?.({ requestId: 'close-rejected-ja' }))
    await act(async () => page.getByRole('button', { name: '変更を破棄して終了' }).click())

    await expect.element(page.getByText('終了の要求が無効になりました。もう一度お試しください。')).toBeVisible()
    expect(useEditorStore.getState().tabs[0]).toMatchObject({ content: '未保存正文', dirty: true })
  })

  it('locks every exit action while cancellation is settling', async () => {
    useEditorStore.setState({
      tabs: [{ id: 'draft-a', name: '第一章', type: 'chapter', projectKey: PROJECT, dirty: true }],
    })
    const cancellation = deferred<{ success: boolean }>()
    await act(async () => root.render(<GuardedExit />))
    invoke.mockReturnValueOnce(cancellation.promise)
    await act(async () => closeRequested?.({ requestId: 'close-busy' }))

    await act(async () => page.getByRole('button', { name: '取消' }).click())

    await expect.element(page.getByRole('button', { name: '取消' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '放弃并退出' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '正在处理…' })).toBeDisabled()
    await act(async () => cancellation.resolve({ success: true }))
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())
  })

  it('blocks native close while the current project has an active workflow', async () => {
    useEditorStore.setState({ tabs: [], draftLedgers: {} })
    useWorkflowStore.setState({
      activeRuns: [{ projectPath: PROJECT, status: 'running' }] as never,
    })
    await act(async () => root.render(<GuardedExit />))

    await act(async () => closeRequested?.({ requestId: 'close-workflow' }))

    await expect.element(page.getByText('创作任务仍在运行')).toBeVisible()
    await expect.element(page.getByText('请等当前任务完成，或在运行侧页里取消任务后再退出。')).toBeVisible()
    expect(invoke).not.toHaveBeenCalled()
    expect(useWorkflowStore.getState().activeRuns).toHaveLength(1)
    expect(useWorkflowStore.getState().activeRuns[0]?.status).toBe('running')
    await expect.element(page.getByRole('button', { name: '放弃并退出' })).not.toBeInTheDocument()
    await act(async () => page.getByRole('button', { name: '知道了' }).click())
    expect(invoke).toHaveBeenCalledWith('window:resolve-close', 'close-workflow', 'cancel')
  })

  it('无脏页签但有待落盘批注时，关窗先等 flush 完成再放行，写盘失败则弹窗提供重试或放弃', async () => {
    const session = { projectId: 'native-exit', leaseId: 'native-exit-lease', projectPath: PROJECT }
    claimUnsavedEdits(session)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('unsaved-edits:write', 'native-exit', null))
    invoke.mockClear()

    useChapterEphemeralDraftStore.getState().syncSession(session)
    const target = makeChapterDraftEphemeralTarget(session, 3, 3)!
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      target,
      [{ id: 'ann-close', from: 0, to: 2, selectedText: '原文', instruction: '补氛围' }],
      '原文',
      '原文',
    )

    const writeGate = deferred<{ success: boolean }>()
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'unsaved-edits:write') return writeGate.promise
      return { success: true }
    })

    await act(async () => root.render(<GuardedExit />))
    await act(async () => closeRequested?.({ requestId: 'close-anno-wait' }))
    expect(invoke).toHaveBeenCalledWith('unsaved-edits:write', 'native-exit', expect.objectContaining({
      chapterAnnotations: [expect.objectContaining({ draftId: 3 })],
    }))
    expect(invoke).not.toHaveBeenCalledWith('window:resolve-close', 'close-anno-wait', 'proceed')

    await act(async () => writeGate.resolve({ success: false }))
    await expect.element(page.getByRole('dialog')).toBeVisible()
    await expect.element(page.getByText('未执行批注留存失败')).toBeVisible()
    await expect.element(page.getByText('未执行批注写入失败，请重试或放弃后退出。')).toBeVisible()
    expect(invoke).not.toHaveBeenCalledWith('window:resolve-close', 'close-anno-wait', 'proceed')

    invoke.mockImplementation(async () => ({ success: true }))
    await act(async () => page.getByRole('button', { name: '重试并退出' }).click())
    expect(invoke).toHaveBeenCalledWith('window:resolve-close', 'close-anno-wait', 'proceed')
  })

  it('保存并退出时若批注写盘失败，阻止静默关窗并允许显式放弃后退出', async () => {
    const session = { projectId: 'native-exit', leaseId: 'native-exit-lease', projectPath: PROJECT }
    claimUnsavedEdits(session)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('unsaved-edits:write', 'native-exit', null))
    invoke.mockClear()

    useEditorStore.setState({
      tabs: [{
        id: 'draft-a',
        name: '第 1 章',
        type: 'chapter',
        filePath: 'ai-novel://draft/1',
        draftId: 1,
        chapterNumber: 1,
        projectKey: PROJECT,
        content: '新正文',
        savedContent: '旧正文',
        contentRevision: 1,
        dirty: true,
      }],
    })
    useChapterEphemeralDraftStore.getState().syncSession(session)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(session, 1, 1)!,
      [{ id: 'ann-save', from: 0, to: 3, selectedText: '新正文', instruction: '顺句' }],
      '新正文',
      '旧正文',
    )
    registerEditorExitSaveHandler({
      tabId: 'draft-a',
      type: 'chapter',
      projectKey: PROJECT,
      save: async () => {
        useEditorStore.getState().markTabSaved('draft-a', '新正文')
      },
    })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'unsaved-edits:write') throw new Error('ENOSPC')
      return { success: true }
    })

    await act(async () => root.render(<GuardedExit />))
    await act(async () => closeRequested?.({ requestId: 'close-save-fail' }))
    await act(async () => page.getByRole('button', { name: '保存并退出' }).click())

    await expect.element(page.getByText('未执行批注留存失败')).toBeVisible()
    expect(invoke).not.toHaveBeenCalledWith('window:resolve-close', 'close-save-fail', 'proceed')

    await act(async () => page.getByRole('button', { name: '放弃并退出' }).click())
    expect(invoke).toHaveBeenCalledWith('window:resolve-close', 'close-save-fail', 'proceed')
  })

  it('放弃并退出时先按确定性结果刷盘，丢掉脏章批注与只读副本标签，保留干净章批注', async () => {
    const session = { projectId: 'native-exit', leaseId: 'native-exit-lease', projectPath: PROJECT }
    claimUnsavedEdits(session)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('unsaved-edits:write', 'native-exit', null))
    invoke.mockClear()

    useEditorStore.setState({
      tabs: [
        {
          id: 'ai-novel://draft/3',
          name: '第 3 章',
          type: 'chapter',
          filePath: 'ai-novel://draft/3',
          draftId: 3,
          chapterNumber: 3,
          projectKey: PROJECT,
          content: '脏正文',
          savedContent: '原文',
          dirty: true,
        },
        {
          id: 'unsaved-copy:1',
          name: '第 2 章 · 未保存副本',
          type: 'chapter',
          projectKey: PROJECT,
          content: '旧副本',
          dirty: true,
          unsavedCopy: true,
        },
      ],
    })
    useChapterEphemeralDraftStore.getState().syncSession(session)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(session, 3, 3)!,
      [{ id: 'ann-dirty', from: 0, to: 3, selectedText: '脏正文', instruction: '放弃' }],
      '脏正文',
      '原文',
    )
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(session, 4, 4)!,
      [{ id: 'ann-clean', from: 0, to: 2, selectedText: '原文', instruction: '保留' }],
      '原文',
      '原文',
    )

    await act(async () => root.render(<GuardedExit />))
    await act(async () => closeRequested?.({ requestId: 'close-discard-clean' }))
    await act(async () => page.getByRole('button', { name: '放弃并退出' }).click())

    const writeCalls = invoke.mock.calls.filter(([channel]) => channel === 'unsaved-edits:write')
    expect(writeCalls.at(-1)).toEqual([
      'unsaved-edits:write',
      'native-exit',
      {
        version: 1,
        tabs: [],
        ledgers: [],
        chapterAnnotations: [{
          draftId: 4,
          chapterNumber: 4,
          docText: '原文',
          savedContent: '原文',
          annotations: [{ id: 'ann-clean', from: 0, to: 2, selectedText: '原文', instruction: '保留' }],
        }],
      },
    ])
    expect(invoke).toHaveBeenCalledWith('window:resolve-close', 'close-discard-clean', 'proceed')
  })

  it('放弃并退出时若干净章批注写盘失败，点重试仍走放弃刷盘不混入脏页签，且允许再次点放弃强退', async () => {
    const session = { projectId: 'native-exit', leaseId: 'native-exit-lease', projectPath: PROJECT }
    claimUnsavedEdits(session)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('unsaved-edits:write', 'native-exit', null))
    invoke.mockClear()

    useEditorStore.setState({
      tabs: [
        {
          id: 'ai-novel://draft/3',
          name: '第 3 章',
          type: 'chapter',
          filePath: 'ai-novel://draft/3',
          draftId: 3,
          chapterNumber: 3,
          projectKey: PROJECT,
          content: '脏正文',
          savedContent: '原文',
          dirty: true,
        },
      ],
    })
    useChapterEphemeralDraftStore.getState().syncSession(session)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(session, 3, 3)!,
      [{ id: 'ann-dirty', from: 0, to: 3, selectedText: '脏正文', instruction: '放弃' }],
      '脏正文',
      '原文',
    )
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(session, 4, 4)!,
      [{ id: 'ann-clean', from: 0, to: 2, selectedText: '原文', instruction: '保留' }],
      '原文',
      '原文',
    )

    let failWrite = true
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'unsaved-edits:write' && failWrite) return { success: false }
      return { success: true }
    })

    await act(async () => root.render(<GuardedExit />))
    await act(async () => closeRequested?.({ requestId: 'close-discard-retry' }))
    await act(async () => page.getByRole('button', { name: '放弃并退出' }).click())

    await expect.element(page.getByText('未执行批注留存失败')).toBeVisible()
    expect(invoke).not.toHaveBeenCalledWith('window:resolve-close', 'close-discard-retry', 'proceed')
    expect(useEditorStore.getState().tabs[0]?.dirty).toBe(true)

    failWrite = false
    await act(async () => page.getByRole('button', { name: '重试并退出' }).click())

    const writeCalls = invoke.mock.calls.filter(([channel]) => channel === 'unsaved-edits:write')
    expect(writeCalls.at(-1)).toEqual([
      'unsaved-edits:write',
      'native-exit',
      {
        version: 1,
        tabs: [],
        ledgers: [],
        chapterAnnotations: [{
          draftId: 4,
          chapterNumber: 4,
          docText: '原文',
          savedContent: '原文',
          annotations: [{ id: 'ann-clean', from: 0, to: 2, selectedText: '原文', instruction: '保留' }],
        }],
      },
    ])
    expect(invoke).toHaveBeenCalledWith('window:resolve-close', 'close-discard-retry', 'proceed')
    expect(useEditorStore.getState().tabs.some(tab => tab.dirty)).toBe(false)
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
  })

  it('放弃并退出写盘持续失败时，再次点放弃并退出可直接放行不被卡死', async () => {
    const session = { projectId: 'native-exit', leaseId: 'native-exit-lease', projectPath: PROJECT }
    claimUnsavedEdits(session)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('unsaved-edits:write', 'native-exit', null))
    invoke.mockClear()

    useEditorStore.setState({
      tabs: [{
        id: 'ai-novel://draft/3',
        name: '第 3 章',
        type: 'chapter',
        filePath: 'ai-novel://draft/3',
        draftId: 3,
        chapterNumber: 3,
        projectKey: PROJECT,
        content: '脏正文',
        savedContent: '原文',
        dirty: true,
      }],
    })
    useChapterEphemeralDraftStore.getState().syncSession(session)
    useChapterEphemeralDraftStore.getState().setInlineAnnotations(
      makeChapterDraftEphemeralTarget(session, 4, 4)!,
      [{ id: 'ann-clean', from: 0, to: 2, selectedText: '原文', instruction: '保留' }],
      '原文',
      '原文',
    )
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'unsaved-edits:write') return { success: false }
      return { success: true }
    })

    await act(async () => root.render(<GuardedExit />))
    await act(async () => closeRequested?.({ requestId: 'close-discard-force' }))
    await act(async () => page.getByRole('button', { name: '放弃并退出' }).click())
    await expect.element(page.getByText('未执行批注留存失败')).toBeVisible()

    await act(async () => page.getByRole('button', { name: '放弃并退出' }).click())
    expect(invoke).toHaveBeenCalledWith('window:resolve-close', 'close-discard-force', 'proceed')
    expect(useEditorStore.getState().tabs.some(tab => tab.dirty)).toBe(false)
  })
})
