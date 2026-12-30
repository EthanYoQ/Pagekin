import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'

import { exportNovel } from '../../../services/export-service'
import type { ProjectData } from '../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../shared/project-session-context'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore } from '../../../stores/workflow-store'
import ExportDialog from '../ExportDialog'

vi.mock('../../../services/export-service', { spy: true })

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const project: ProjectData = {
  id: 'export-dialog-project',
  name: '导出测试项目',
  path: 'C:\\novels\\export-dialog-project',
  sessionLease: 'export-dialog-lease',
  novelConfig: {
    genre: '奇幻', subGenre: '', targetAudience: '通用', totalChapters: 1, wordsPerChapter: 1000,
    plotStructure: 'three_act', narrativePOV: 'third_limited', coreOutline: '', worldSetting: '',
    goldenFinger: '', protagonistProfile: '', globalGuidance: '', writingLanguage: 'zh-CN',
  },
  characterStates: '',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

let root: Root
let container: HTMLDivElement
let invoke: ReturnType<typeof vi.fn>
const originalWorkflow = useWorkflowStore.getState()

beforeEach(() => {
  vi.clearAllMocks()
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: project })
  setActiveProjectSessionContext({ projectId: project.id, projectPath: project.path, leaseId: project.sessionLease! })
  invoke = vi.fn().mockResolvedValue({ grantId: 'export-grant', displayName: '导出目录' })
  Object.defineProperty(window, 'aiNovelAPI', {
    configurable: true,
    value: { invoke, on: vi.fn(() => () => {}), once: vi.fn(), send: vi.fn() },
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useProjectStore.setState({ currentProject: null })
  useWorkflowStore.setState(originalWorkflow)
})

async function renderDialog() {
  await act(async () => root.render(<ExportDialog isOpen onClose={vi.fn()} />))
}

function mockSuccessfulExport(synopsis = '') {
  invoke.mockImplementation(async (channel: string) => {
    if (channel === 'dialog:select-export-directory') return { grantId: 'export-grant', displayName: '导出目录' }
    if (channel === 'db:draft-export-snapshot') return [{
      draftId: 1, chapterNumber: 1, version: 1, title: '第一章', content: '正文',
      finalizationId: 'finalization-1', contentHash: 'a'.repeat(64),
    }]
    if (channel === 'db:project-core-get') return { synopsis }
    if (channel === 'db:draft-export-authority-current') return true
    return { success: true }
  })
}

function expectExport(options: Parameters<typeof exportNovel>[0]) {
  expect(exportNovel).toHaveBeenCalledOnce()
  const [sent, snapshot, session] = vi.mocked(exportNovel).mock.calls[0]
  expect(sent).toStrictEqual(options)
  expect(session).toEqual({ projectId: project.id, projectPath: project.path, leaseId: project.sessionLease })
  expect(snapshot).toMatchObject({ id: project.id, path: project.path, sessionLease: project.sessionLease, name: project.name })
  expect(Object.isFrozen(snapshot)).toBe(true)
  expect(Object.isFrozen(snapshot.novelConfig)).toBe(true)
}

describe('导出故事大纲', () => {
  it.each([
    ['分章 Markdown', 'split-md'],
    ['纯文本 TXT', 'txt'],
  ] as const)('%s 不显示或提交大纲选项', async (label, format) => {
    mockSuccessfulExport('测试大纲')
    await renderDialog()
    await act(async () => page.getByText(label).click())
    expect.soft(page.getByRole('checkbox', { name: '包含故事大纲' }).query()).toBeNull()

    await act(async () => page.getByRole('button', { name: '选择目录并导出' }).click())
    const content = invoke.mock.calls.find(([channel]) => channel === 'fs:grant-write-file')?.[3]
    expect(content).toContain('正文')
    expect(content).not.toContain('测试大纲')
    expectExport({ format, grantId: 'export-grant' })
  })

  it.each([true, false])('切回合并 Markdown 后保留并使用大纲选择 %s', async includeOutline => {
    mockSuccessfulExport('测试大纲')
    await renderDialog()
    const outline = page.getByRole('checkbox', { name: '包含故事大纲' })
    await expect.element(outline).toBeChecked()
    if (!includeOutline) await act(async () => outline.click())
    await act(async () => page.getByText('纯文本 TXT').click())
    await act(async () => page.getByText('合并 Markdown').click())
    await expect.element(outline).toHaveProperty('checked', includeOutline)

    await act(async () => page.getByRole('button', { name: '选择目录并导出' }).click())
    const content = invoke.mock.calls.find(([channel]) => channel === 'fs:grant-write-file')?.[3]
    expect(content).toContain('正文')
    expect(content.includes('测试大纲')).toBe(includeOutline)
    expectExport({ format: 'merged-md', grantId: 'export-grant', includeOutline })
  })
})

describe('ExportDialog failure handling', () => {
  it('shows a retryable picker failure without entering exporting', async () => {
    invoke.mockRejectedValueOnce(new Error('picker unavailable'))
    await renderDialog()

    await act(async () => page.getByRole('button', { name: '选择目录并导出' }).click())

    await expect.element(page.getByText('选择导出目录失败，请重试。')).toBeVisible()
    await expect.element(page.getByRole('button', { name: '选择目录并导出' })).toBeEnabled()
    expect(invoke).toHaveBeenCalledOnce()
  })

  it('shows a retryable export rejection without an unhandled promise', async () => {
    useWorkflowStore.setState({ addLog: undefined as never })
    await renderDialog()

    await act(async () => page.getByRole('button', { name: '选择目录并导出' }).click())

    await expect.element(page.getByText('导出失败，请重试。')).toBeVisible()
    await expect.element(page.getByRole('button', { name: '选择目录并导出' })).toBeEnabled()
  })

  it('preserves exportNovel success and failure results', async () => {
    mockSuccessfulExport()
    await renderDialog()
    await act(async () => page.getByRole('button', { name: '选择目录并导出' }).click())
    const success = page.getByRole('status')
    await expect.element(success).toBeVisible()
    await expect.element(success).toHaveTextContent('已导出到：导出目录/导出测试项目.md')

    await act(async () => root.render(<ExportDialog isOpen onClose={vi.fn()} />))
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'dialog:select-export-directory') return { grantId: 'export-grant', displayName: '导出目录' }
      if (channel === 'db:draft-export-snapshot') return [{
        draftId: 1, chapterNumber: 1, version: 1, title: '第一章', content: '正文',
        finalizationId: 'finalization-1', contentHash: 'a'.repeat(64),
      }]
      if (channel === 'db:project-core-get') return { synopsis: '' }
      if (channel === 'db:draft-export-authority-current') return true
      if (channel === 'fs:grant-write-file') return { success: false, commitState: 'not_committed', failure: { code: 'SECURE_FS_TARGET_IN_USE', note: { key: 'error.exportTargetInUse' } } }
      return { success: true }
    })
    await act(async () => page.getByRole('button', { name: '选择目录并导出' }).click())
    const failure = page.getByRole('alert')
    await expect.element(failure).toBeVisible()
    await expect.element(failure).toHaveTextContent('没有导出，文件正被别的程序打开。请关掉它再试。')
  })

  it('does not report success after the picker session expires', async () => {
    let resolvePicker!: (value: { grantId: string; displayName: string }) => void
    invoke.mockReturnValueOnce(new Promise(resolve => { resolvePicker = resolve }))
    await renderDialog()

    await act(async () => page.getByRole('button', { name: '选择目录并导出' }).click())
    expect(invoke.mock.calls[0][0]).toBe('dialog:select-export-directory')
    setActiveProjectSessionContext(null)
    await act(async () => {
      resolvePicker({ grantId: 'stale-grant', displayName: '过期目录' })
    })

    expect(exportNovel).not.toHaveBeenCalled()
    expect(invoke.mock.calls.some(([channel]) => channel === 'fs:grant-write-file')).toBe(false)
    expect(document.body.textContent).not.toContain('已导出到：')
  })
})
