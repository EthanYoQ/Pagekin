import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { formatResourceUri } from '../../../../shared/project-paths'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { useDraftStore } from '../../../../stores/draft-store'
import { useEditorStore } from '../../../../stores/editor-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { openChapterPlan } from '../../../../stores/navigation/stage-navigation'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import { toast } from '../../../ui/Toast'
import { resizeViewport } from '../../../ui/__tests__/viewport'
import StageWorkspace from '../../StageWorkspace'
import { BLUEPRINT, SESSION, chapterProject, createChapterBackend, generationModel } from './chapter-fixture'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const original = {
  editor: useEditorStore.getState(),
  project: useProjectStore.getState(),
  drafts: useDraftStore.getState(),
  stage: useStageStore.getState(),
  llm: useLLMStore.getState(),
  workflow: useWorkflowStore.getState(),
}

let root: Root | undefined
let host: HTMLDivElement | undefined
let backend: ReturnType<typeof createChapterBackend>

async function mount() {
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'display:flex;flex-direction:column;height:900px;width:1028px'
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(<StageWorkspace library={false} focus={false} />))
}

const activeTab = () => useEditorStore.getState().tabs.find(tab => tab.id === useEditorStore.getState().activeTabId)
const click = (name: string | RegExp) => act(async () => page.getByRole('button', { name, exact: typeof name === 'string' }).click())
const typeBody = (content: string) => act(async () => useEditorStore.getState().updateTabContent(activeTab()!.id, content))

beforeEach(async () => {
  await resizeViewport(1280, 900)
  backend = createChapterBackend()
  backend.install()
  useLocaleStore.setState({ locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: chapterProject() })
  setActiveProjectSessionContext(SESSION)
  useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
  useStageStore.setState({
    work: { session: SESSION, architecture: {}, blueprints: [{ chapterNumber: 3, title: BLUEPRINT.title }] },
    spineFacts: SESSION,
    chapterRequest: null,
    writeRequest: null,
    sheet: null,
  })
  useDraftStore.setState({
    draftsByChapter: {},
    dataProjectKey: SESSION.projectPath,
    dataProjectSession: SESSION,
    loading: false,
  })
  useLLMStore.setState({ models: [], defaultModelId: null, loaded: true })
  useWorkflowStore.setState({
    activeRuns: [],
    history: [],
    startWorkflow: vi.fn(async () => 'run') as never,
    addLog: vi.fn() as never,
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useEditorStore.setState(original.editor, true)
  useProjectStore.setState(original.project, true)
  useDraftStore.setState(original.drafts, true)
  useStageStore.setState(original.stage, true)
  useLLMStore.setState(original.llm, true)
  useWorkflowStore.setState(original.workflow, true)
})

describe('自己起笔与空正文守卫', () => {
  it('未配模型时点「自己起笔」零模型调用新建空稿并切入单章视图，空正文阻止审稿/修稿/定稿，写字后恢复可用', async () => {
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => undefined)
    await mount()
    await act(async () => openChapterPlan(3, BLUEPRINT.title, SESSION))

    await expect.element(page.getByRole('button', { name: '写作此章', exact: true })).toBeVisible()
    await expect.element(page.getByRole('button', { name: '自己起笔', exact: true })).toBeVisible()
    await expect.element(page.getByText(/点「写作此章」.*点「自己起笔」/)).toBeVisible()

    await click('自己起笔')

    await vi.waitFor(() => expect(activeTab()?.filePath).toMatch(/^ai-novel:\/\/draft\//u))
    expect(backend.writes('db:draft-create')).toEqual([
      [
        { chapterNumber: 3, version: 1, source: 'author', content: '', wordCount: 0 },
        SESSION.projectPath,
        SESSION,
      ],
    ])
    expect(useWorkflowStore.getState().startWorkflow).not.toHaveBeenCalled()
    expect(backend.state.calls.some(call => call.channel.startsWith('generation:'))).toBe(false)
    await expect.element(page.getByRole('button', { name: 'AI 审稿', exact: true })).toBeVisible()

    await click('AI 审稿')
    expect(warning).toHaveBeenLastCalledWith('正文还是空白，写下内容后再审稿')
    expect(useWorkflowStore.getState().startWorkflow).not.toHaveBeenCalled()

    await click('更多操作')
    await act(async () => page.getByRole('menuitem', { name: '直接修稿…' }).click())
    expect(warning).toHaveBeenLastCalledWith('正文还是空白，写下内容后再修稿')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(useWorkflowStore.getState().startWorkflow).not.toHaveBeenCalled()

    await click('更多操作')
    await act(async () => page.getByRole('menuitem', { name: '定稿…' }).click())
    expect(warning).toHaveBeenLastCalledWith('正文还是空白，写下内容后再定稿')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(useWorkflowStore.getState().startWorkflow).not.toHaveBeenCalled()

    await typeBody('   \n\t  ')
    await click('AI 审稿')
    expect(warning).toHaveBeenLastCalledWith('正文还是空白，写下内容后再审稿')

    useLLMStore.setState({ models: [generationModel('grok')], defaultModelId: 'grok', loaded: true })
    await typeBody('雨夜的站台只剩一盏昏黄的灯。')
    await click('AI 审稿')
    await vi.waitFor(() => expect(useWorkflowStore.getState().startWorkflow).toHaveBeenCalledTimes(1))
    expect(backend.writes('db:draft-update-content').map(args => args.slice(0, 2))).toEqual([
      [backend.state.drafts[0]!.id, '雨夜的站台只剩一盏昏黄的灯。'],
    ])

    await click('更多操作')
    await act(async () => page.getByRole('menuitem', { name: '直接修稿…' }).click())
    await expect.element(page.getByRole('dialog', { name: '直接修稿' })).toBeVisible()
    await click('取消')

    await click('更多操作')
    await act(async () => page.getByRole('menuitem', { name: '定稿…' }).click())
    await expect.element(page.getByRole('dialog', { name: '定稿第 3 章？' })).toBeVisible()
    await click('再看看')
  })

  it('批量创作占用本章时禁用并阻止竞态起笔；无蓝图或读蓝图失败时不显示入口', async () => {
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => undefined)
    await mount()
    await act(async () => openChapterPlan(3, BLUEPRINT.title, SESSION))
    await expect.element(page.getByRole('button', { name: '自己起笔', exact: true })).toBeVisible()

    await act(async () => useWorkflowStore.setState({
      activeRuns: [{
        id: 'batch-1',
        type: 'batch_generate',
        title: '批量创作 · 第 3 至 4 章',
        status: 'paused',
        projectPath: SESSION.projectPath,
        resourceKeys: ['chapter:3', 'chapter:4'],
        steps: [],
      } as never],
    }))
    await click('自己起笔')
    expect(warning).toHaveBeenCalledTimes(1)
    expect(backend.writes('db:draft-create')).toEqual([])

    await act(async () => useWorkflowStore.setState({
      activeRuns: [{
        id: 'ch-3-run',
        type: 'chapter_creation',
        title: '写作第 3 章',
        status: 'running',
        projectPath: SESSION.projectPath,
        resourceKeys: ['chapter:3'],
        steps: [],
      } as never],
    }))
    await expect.element(page.getByRole('button', { name: '自己起笔', exact: true })).toBeDisabled()

    await act(async () => useWorkflowStore.setState({ activeRuns: [] }))
    backend.state.blueprint = null
    await act(async () => openChapterPlan(4, '第四章', SESSION))
    await expect.element(page.getByText('这一章还没有蓝图')).toBeVisible()
    expect([...document.querySelectorAll('button')].some(button => button.textContent?.includes('自己起笔'))).toBe(false)

    const base = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel, ...args) => channel === 'db:blueprint-get'
      ? Promise.reject(new Error('DB_READ_FAILED'))
      : base(channel, ...args))
    await act(async () => openChapterPlan(5, '第五章', SESSION))
    await expect.element(page.getByText('读取本章蓝图失败')).toBeVisible()
    expect([...document.querySelectorAll('button')].some(button => button.textContent?.includes('自己起笔'))).toBe(false)
  })

  it('建稿通道返回失败时用作者可读提示报错并停留在规划页', async () => {
    const error = vi.spyOn(toast, 'error').mockImplementation(() => undefined)
    const base = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel, ...args) => channel === 'db:draft-create'
      ? { success: false, failure: { code: 'DRAFT_WRITE_FAILED' } }
      : base(channel, ...args))
    await mount()
    await act(async () => openChapterPlan(3, BLUEPRINT.title, SESSION))

    await click('自己起笔')

    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1))
    expect(String(error.mock.calls[0]![0])).not.toMatch(/DRAFT_WRITE_FAILED/u)
    expect(activeTab()?.filePath).toBeUndefined()
    await expect.element(page.getByRole('button', { name: '自己起笔', exact: true })).toBeEnabled()
  })

  it('新建空稿后切入的标签路径指向新草稿资源 URI', async () => {
    await mount()
    await act(async () => openChapterPlan(3, BLUEPRINT.title, SESSION))
    await click('自己起笔')
    await vi.waitFor(() => expect(backend.state.drafts).toHaveLength(1))
    expect(activeTab()?.filePath).toBe(formatResourceUri({ kind: 'draft', id: backend.state.drafts[0]!.id }))
  })
})
