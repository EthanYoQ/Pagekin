import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import '../../../index.css'
import { copyLocale } from '../../../i18n/core'
import type { InterfaceLocale } from '../../../i18n/types'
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

describe('导出格式', () => {
  it('重新打开时焦点落在上次选择的格式', async () => {
    await renderDialog()
    await act(async () => page.getByText('分章 Markdown').click())
    await act(async () => root.render(<ExportDialog isOpen={false} onClose={vi.fn()} />))
    await renderDialog()
    const selected = page.getByRole('radio', { name: '分章 Markdown' })
    await expect.element(selected).toBeChecked()
    expect(selected.element()).toBe(document.activeElement)
  })

  it('Tab 只停一次，方向键切换格式，空格选中后按该格式导出', async () => {
    mockSuccessfulExport()
    await renderDialog()
    const formats = page.getByRole('radiogroup', { name: '导出格式' })
    expect(formats.query()).not.toBeNull()
    const merged = formats.getByRole('radio', { name: '合并 Markdown' })
    const split = formats.getByRole('radio', { name: '分章 Markdown' })
    const txt = formats.getByRole('radio', { name: '纯文本 TXT' })
    expect(document.getElementById(merged.element().getAttribute('aria-describedby')!)?.textContent).toBe('全书合并为单个 .md 文件')
    expect(document.getElementById(split.element().getAttribute('aria-describedby')!)?.textContent).toBe('每章一个独立 .md 文件')
    expect(document.getElementById(txt.element().getAttribute('aria-describedby')!)?.textContent).toBe('去除格式标记的纯文本')
    const outline = page.getByRole('checkbox')
    await expect.element(merged).toBeChecked()
    await act(async () => outline.click())
    await userEvent.tab({ shift: true })
    await expect.element(merged).toHaveFocus()
    await userEvent.tab()
    await expect.element(outline).toHaveFocus()
    await userEvent.tab({ shift: true })
    await act(async () => userEvent.keyboard('{ArrowDown}'))
    await expect.element(split).toHaveFocus()
    await expect.element(split).toBeChecked()
    await expect.element(outline).toBeVisible()
    await expect.element(outline).not.toBeChecked()
    await act(async () => userEvent.keyboard('{ArrowRight}'))
    await expect.element(txt).toHaveFocus()
    await expect.element(txt).toBeChecked()
    await expect.element(outline).toBeVisible()
    await expect.element(outline).not.toBeChecked()
    await act(async () => userEvent.keyboard('{ArrowRight}'))
    await expect.element(merged).toHaveFocus()
    await expect.element(outline).not.toBeChecked()
    txt.element().focus()
    await act(async () => userEvent.keyboard(' '))
    await expect.element(txt).toBeChecked()
    await userEvent.tab()
    await expect.element(outline).toHaveFocus()
    await userEvent.tab()
    await expect.element(page.getByRole('button', { name: '选择目录并导出' })).toHaveFocus()
    await act(async () => userEvent.keyboard('{Enter}'))
    expectExport({ format: 'txt', grantId: 'export-grant', includeOutline: false })
  })

  it('写出期间锁定格式和大纲，写完后恢复', async () => {
    let finish!: () => void
    vi.mocked(exportNovel).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ success: true, path: '书.md' })
    }))
    await renderDialog()
    await act(async () => page.getByRole('button', { name: '选择目录并导出' }).click())
    const options = page.getByRole('radio').all()
    expect(options).toHaveLength(3)
    for (const option of options) await expect.element(option).toBeDisabled()
    await expect.element(page.getByRole('checkbox')).toBeDisabled()
    const labels = [options[1], page.getByRole('checkbox')].map(option => option.element().closest('label')!)
    for (const label of labels) expect(getComputedStyle(label).cursor).not.toBe('pointer')
    await act(async () => finish())
    for (const option of options) await expect.element(option).toBeEnabled()
    await expect.element(page.getByRole('checkbox')).toBeEnabled()
    for (const label of labels) expect(getComputedStyle(label).cursor).toBe('pointer')
  })

  it.each([
    ['en-US', 'Export format', 'Merged Markdown', 'Combine the novel into one .md file', 'Chapter Markdown', 'Create one .md file per chapter'],
    ['ja-JP', '書き出し形式', 'Markdown（全章をまとめる）', '全章を1つの.mdファイルにまとめます。', 'Markdown（章ごと）', '章ごとに個別の.mdファイルを作成します。'],
  ] as const)('%s 界面下导出格式单选组、说明与方向键切换使用对应语言', async (interfaceLocale: InterfaceLocale, groupLabel, firstLabel, firstDesc, secondLabel, secondDesc) => {
    useLocaleStore.setState({ interfaceLocale, locale: copyLocale(interfaceLocale) })
    await renderDialog()
    const formats = page.getByRole('radiogroup', { name: groupLabel })
    const first = formats.getByRole('radio', { name: firstLabel })
    const second = formats.getByRole('radio', { name: secondLabel })
    expect(document.getElementById(first.element().getAttribute('aria-describedby')!)?.textContent).toBe(firstDesc)
    expect(document.getElementById(second.element().getAttribute('aria-describedby')!)?.textContent).toBe(secondDesc)
    await expect.element(first).toBeChecked()
    first.element().focus()
    await act(async () => userEvent.keyboard('{ArrowDown}'))
    await expect.element(second).toBeChecked()
    await expect.element(second).toHaveFocus()
  })
})

describe('导出故事大纲', () => {
  it.each([
    ['合并 Markdown', 'merged-md', true],
    ['合并 Markdown', 'merged-md', false],
    ['分章 Markdown', 'split-md', true],
    ['分章 Markdown', 'split-md', false],
    ['纯文本 TXT', 'txt', true],
    ['纯文本 TXT', 'txt', false],
  ] as const)('%s 始终显示并透传包含故事大纲 %s', async (label, format, includeOutline) => {
    mockSuccessfulExport('# 情节大纲\n\n测试大纲')
    await renderDialog()
    const outline = page.getByRole('checkbox', { name: '包含故事大纲' })
    await expect.element(outline).toBeVisible()
    await expect.element(outline).toBeChecked()
    if (!includeOutline) await act(async () => outline.click())
    await act(async () => page.getByText(label, { exact: true }).click())
    await expect.element(outline).toBeVisible()
    await expect.element(outline).toHaveProperty('checked', includeOutline)

    await act(async () => page.getByRole('button', { name: '选择目录并导出' }).click())
    const writes = invoke.mock.calls.filter(([channel]) => channel === 'fs:grant-write-file')
    expectExport({ format, grantId: 'export-grant', includeOutline })
    if (format === 'split-md') {
      const outlineWrite = writes.find(([, , filePath]) => String(filePath).endsWith('/00_故事大纲.md'))
      expect(Boolean(outlineWrite)).toBe(includeOutline)
      if (includeOutline) expect(outlineWrite?.[3]).toContain('测试大纲')
      const chapterWrite = writes.find(([, , filePath]) => String(filePath).endsWith('/chapter_1.md'))
      expect(chapterWrite?.[3]).toContain('正文')
    } else {
      const content = String(writes[0]?.[3] ?? '')
      expect(content).toContain('正文')
      expect(content.includes('测试大纲')).toBe(includeOutline)
    }
  })

  it.each([true, false])('在三种格式间来回切换时保留大纲勾选状态 %s', async includeOutline => {
    mockSuccessfulExport('三幕结构梗概')
    await renderDialog()
    const outline = page.getByRole('checkbox', { name: '包含故事大纲' })
    if (!includeOutline) await act(async () => outline.click())
    for (const label of ['分章 Markdown', '纯文本 TXT', '合并 Markdown', '纯文本 TXT'] as const) {
      await act(async () => page.getByText(label, { exact: true }).click())
      await expect.element(outline).toBeVisible()
      await expect.element(outline).toHaveProperty('checked', includeOutline)
    }

    await act(async () => page.getByRole('button', { name: '选择目录并导出' }).click())
    const content = String(invoke.mock.calls.find(([channel]) => channel === 'fs:grant-write-file')?.[3] ?? '')
    expect(content).toContain('正文')
    expect(content.includes('三幕结构梗概')).toBe(includeOutline)
    expectExport({ format: 'txt', grantId: 'export-grant', includeOutline })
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
