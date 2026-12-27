import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { countDraftUnits } from '../../../../shared/draft-units'
import { formatResourceUri } from '../../../../shared/project-paths'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { tryReserveChapterStart } from '../../../../services/chapter-start-reservation'
import { blueprintWritePrefill, chapterWriteFormFromPrefill, launchChapterWrite } from '../../../../services/chapter-write-launch'
import { useDraftStore } from '../../../../stores/draft-store'
import { useEditorStore } from '../../../../stores/editor-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { openChapterPlan, stageNavigate } from '../../../../stores/navigation/stage-navigation'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import { actionToast } from '../../../ui/ActionToast'
import { toast } from '../../../ui/Toast'
import { resizeViewport } from '../../../ui/__tests__/viewport'
import StageWorkspace from '../../StageWorkspace'
import { chapterStatusText } from '../../stage-text'
import { AI_REVIEW, BLUEPRINT, ORIGINAL, SESSION, chapterProject, createChapterBackend, generationModel } from './chapter-fixture'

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

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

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
  it('未配模型时点「自己起笔」零模型调用新建空稿并切入单章视图，只查一次草稿列表，空正文阻止审稿/修稿/定稿，写字后恢复可用', async () => {
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => undefined)
    await mount()
    await act(async () => openChapterPlan(3, BLUEPRINT.title, SESSION))

    await expect.element(page.getByRole('button', { name: '写作此章', exact: true })).toBeVisible()
    await expect.element(page.getByRole('button', { name: '自己起笔', exact: true })).toBeVisible()
    await expect.element(page.getByText(/点「写作此章」.*点「自己起笔」/)).toBeVisible()

    const draftListsBefore = backend.state.calls.filter(call => call.channel === 'db:draft-list').length
    await click('自己起笔')

    await vi.waitFor(() => expect(activeTab()?.filePath).toMatch(/^ai-novel:\/\/draft\//u))
    expect(backend.writes('db:draft-create')).toEqual([
      [
        { chapterNumber: 3, version: 1, source: 'author', content: '', wordCount: 0 },
        SESSION.projectPath,
        SESSION,
      ],
    ])
    expect(activeTab()?.filePath).toBe(formatResourceUri({ kind: 'draft', id: backend.state.drafts[0]!.id }))
    const draftListsAfter = backend.state.calls.filter(call => call.channel === 'db:draft-list').length
    expect(draftListsAfter - draftListsBefore).toBe(1)
    expect(useWorkflowStore.getState().startWorkflow).not.toHaveBeenCalled()
    expect(backend.state.calls.some(call => call.channel.startsWith('generation:'))).toBe(false)
    await expect.element(page.getByRole('button', { name: 'AI 审稿', exact: true })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '检查维度', exact: true })).toBeEnabled()
    await expect.element(page.getByText('写下正文后可审稿')).toBeVisible()
    await expect.element(page.getByText('从这里开始写')).toBeVisible()
    const lifeSteps = [...document.querySelectorAll<HTMLElement>('.pi-life-step')]
    expect(lifeSteps[0]?.dataset.state).toBe('current')
    expect(lifeSteps[0]?.textContent).toBe('写作')

    await click('检查维度')
    await expect.element(page.getByText('重点检查维度')).toBeVisible()
    await click('检查维度')

    await click('更多操作')
    await expect.element(page.getByRole('menuitem', { name: '直接修稿…' })).toBeDisabled()
    await expect.element(page.getByRole('menuitem', { name: '定稿…' })).toBeDisabled()
    await click('更多操作')
    expect(warning).not.toHaveBeenCalled()

    await typeBody('   \n\t  ')
    await expect.element(page.getByRole('button', { name: 'AI 审稿', exact: true })).toBeDisabled()
    expect(useWorkflowStore.getState().startWorkflow).not.toHaveBeenCalled()

    useLLMStore.setState({ models: [generationModel('grok')], defaultModelId: 'grok', loaded: true })
    await typeBody('雨夜的站台只剩一盏昏黄的灯。')
    await expect.element(page.getByRole('button', { name: 'AI 审稿', exact: true })).toBeEnabled()
    expect(document.querySelectorAll<HTMLElement>('.pi-life-step')[1]?.dataset.state).toBe('current')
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

  it('批量创作占用本章时弹出带操作按钮的冲突提示；无蓝图或读蓝图失败时仍保留自己起笔入口', async () => {
    const showAction = vi.spyOn(actionToast, 'show').mockImplementation(() => () => undefined)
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
    expect(showAction).toHaveBeenCalledTimes(1)
    const toastArg = showAction.mock.calls[0]![0]
    expect(toastArg.type).toBe('warning')
    expect(toastArg.message).toContain('第 3 章还不能起笔')
    expect(toastArg.message).not.toContain('正文保持原样')
    expect(toastArg.actions?.map(action => action.label)).toEqual(['取消批量创作', '查看运行'])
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
    await expect.element(page.getByRole('button', { name: '自己起笔', exact: true })).toBeEnabled()
    await expect.element(page.getByRole('button', { name: '规划章节蓝图', exact: true })).toBeEnabled()
    expect([...document.querySelectorAll('button')].some(button => button.textContent?.includes('写作此章'))).toBe(false)

    const base = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel, ...args) => channel === 'db:blueprint-get'
      ? Promise.reject(new Error('DB_READ_FAILED'))
      : base(channel, ...args))
    await act(async () => openChapterPlan(5, '第五章', SESSION))
    await expect.element(page.getByText('读取本章蓝图失败')).toBeVisible()
    await expect.element(page.getByRole('button', { name: '自己起笔', exact: true })).toBeEnabled()
    expect(document.querySelector('.stage-ch-hint')).toBeNull()
    expect(document.body.textContent).not.toContain('无需蓝图或 AI 模型即可直接手写')
    expect([...document.querySelectorAll('button')].some(button => button.textContent?.includes('写作此章'))).toBe(false)
  })

  it('零蓝图且未配置任何模型时，点正文打开第 1 章并通过「自己起笔」创建、编辑与保存正文', async () => {
    backend.state.blueprint = null
    backend.state.laterBlueprints = []
    useStageStore.setState({
      work: { session: SESSION, architecture: {}, blueprints: [] },
      spineFacts: SESSION,
      chapterRequest: null,
      writeRequest: null,
      sheet: null,
    })
    useLLMStore.setState({ models: [], defaultModelId: null, loaded: true })

    await mount()
    await act(async () => stageNavigate({ kind: 'stage', stage: 'manuscript' }))

    await vi.waitFor(() => expect(activeTab()?.chapterNumber).toBe(1))
    await expect.element(page.getByText('这一章还没有蓝图')).toBeVisible()
    await expect.element(page.getByRole('button', { name: '自己起笔', exact: true })).toBeVisible()
    await expect.element(page.getByRole('button', { name: '规划章节蓝图', exact: true })).toBeVisible()

    await click('自己起笔')

    await vi.waitFor(() => expect(activeTab()?.filePath).toMatch(/^ai-novel:\/\/draft\//u))
    expect(backend.writes('db:draft-create')).toEqual([
      [
        { chapterNumber: 1, version: 1, source: 'author', content: '', wordCount: 0 },
        SESSION.projectPath,
        SESSION,
      ],
    ])
    expect(useWorkflowStore.getState().startWorkflow).not.toHaveBeenCalled()
    expect(backend.state.calls.some(call => call.channel.startsWith('generation:'))).toBe(false)

    await expect.element(page.getByRole('heading', { name: '第 1 章', exact: true })).toBeVisible()
    const currentDraft = () => useDraftStore.getState().draftsByChapter[1]?.[0] ?? null
    expect(currentDraft()?.wordCount).toBe(0)
    expect(chapterStatusText({ phase: 'draft', running: false, draft: currentDraft() }, useLocaleStore.getState().text)).toBe('写作中')
    const edited = '风从渡口吹进来，船灯一盏盏亮了。'
    const draftId = backend.state.drafts[0]!.id
    await vi.waitFor(() => expect(document.querySelector('.cm-line')).not.toBeNull())
    await userEvent.click(document.querySelector('.cm-line')!)
    await userEvent.keyboard(edited)
    await vi.waitFor(() => expect(activeTab()?.content).toBe(edited))
    expect(activeTab()?.dirty).toBe(true)

    await userEvent.keyboard('{Control>}s{/Control}')

    await vi.waitFor(() => expect(backend.writes('db:draft-update-content')).toHaveLength(1))
    expect(backend.writes('db:draft-update-content')).toEqual([
      [draftId, edited, countDraftUnits(edited), SESSION.projectPath, SESSION],
    ])
    await vi.waitFor(() => expect(activeTab()?.dirty).toBe(false))
    expect(backend.state.drafts[0]!.content).toBe(edited)
    expect(currentDraft()?.wordCount).toBe(countDraftUnits(edited))
    expect(chapterStatusText({ phase: 'draft', running: false, draft: currentDraft() }, useLocaleStore.getState().text)).toBe('待审稿')

    await act(async () => useEditorStore.getState().closeTab(activeTab()!.id))
    expect(activeTab()).toBeUndefined()
    await act(async () => stageNavigate({ kind: 'stage', stage: 'manuscript' }))
    await vi.waitFor(() => expect(activeTab()?.filePath).toBe(formatResourceUri({ kind: 'draft', id: draftId })))
    expect(activeTab()?.content).toBe(edited)
    await expect.element(page.getByText(edited)).toBeVisible()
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

  it('建稿成功后后续读取失败时，重试直接打开已建草稿而不重复新建 v2', async () => {
    const error = vi.spyOn(toast, 'error').mockImplementation(() => undefined)
    let failReads = true
    const base = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel, ...args) => {
      if (failReads && (channel === 'db:draft-list' || channel === 'db:draft-get-meta')) {
        throw new Error('READ_TEMPORARILY_FAILED')
      }
      return base(channel, ...args)
    })
    await mount()
    await act(async () => openChapterPlan(3, BLUEPRINT.title, SESSION))

    await click('自己起笔')
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1))
    expect(String(error.mock.calls[0]![0])).toContain('草稿已新建')
    expect(backend.writes('db:draft-create')).toHaveLength(1)
    expect(backend.state.drafts).toHaveLength(1)
    expect(activeTab()?.filePath).toBeUndefined()

    failReads = false
    await click('自己起笔')
    await vi.waitFor(() => expect(activeTab()?.filePath).toBe(formatResourceUri({ kind: 'draft', id: backend.state.drafts[0]!.id })))
    expect(backend.writes('db:draft-create')).toHaveLength(1)
    expect(backend.state.drafts).toHaveLength(1)
  })

  it('建稿期间切到其他标签页后，建稿完成不会抢回焦点', async () => {
    const gate = deferred<void>()
    let createEntered = false
    const base = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'db:draft-create') {
        createEntered = true
        await gate.promise
      }
      return base(channel, ...args)
    })
    await mount()
    await act(async () => openChapterPlan(3, BLUEPRINT.title, SESSION))
    await expect.element(page.getByRole('button', { name: '自己起笔', exact: true })).toBeVisible()

    try {
      await click('自己起笔')
      await vi.waitFor(() => expect(createEntered).toBe(true))

      await act(async () => openChapterPlan(4, '第四章', SESSION))
      const otherTabId = activeTab()!.id
      expect(otherTabId).toContain('chapter-plan:4')

      gate.resolve()
      await vi.waitFor(() => expect(useDraftStore.getState().draftsByChapter[3]).toHaveLength(1))
      expect(activeTab()?.id).toBe(otherTabId)
      expect(useEditorStore.getState().tabs.some(tab => tab.filePath?.startsWith('ai-novel://draft/'))).toBe(false)
    } finally {
      gate.resolve()
    }
  })

  it('建稿中禁用写作此章并互斥拦截并发 AI 起草；AI 占用启动锁时禁用自己起笔', async () => {
    const gate = deferred<void>()
    let createEntered = false
    const base = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'db:draft-create') {
        createEntered = true
        await gate.promise
      }
      return base(channel, ...args)
    })
    useLLMStore.setState({ models: [generationModel('grok')], defaultModelId: 'grok', loaded: true })
    await mount()
    await act(async () => openChapterPlan(3, BLUEPRINT.title, SESSION))

    try {
      await click('自己起笔')
      await vi.waitFor(() => expect(createEntered).toBe(true))

      await expect.element(page.getByRole('button', { name: '写作此章', exact: true })).toBeDisabled()
      await expect.element(page.getByRole('button', { name: '本次写作选项', exact: true })).toBeDisabled()

      const blockedWrite = await launchChapterWrite({
        session: SESSION,
        form: chapterWriteFormFromPrefill({ ...blueprintWritePrefill(BLUEPRINT), chapterNumber: 3 }, 2000),
        generationModelId: 'grok',
        wordsPerChapter: 2000,
        ignoreFindingsOnce: false,
        locale: 'zh-CN',
      })
      expect(blockedWrite).toEqual({ kind: 'blocked', message: '这一章正在建稿或启动写作，请稍候。' })
    } finally {
      gate.resolve()
    }
    await vi.waitFor(() => expect(activeTab()?.filePath).toMatch(/^ai-novel:\/\/draft\//u))

    backend.state.laterBlueprints = [{ ...BLUEPRINT, chapterNumber: 4, title: '第四章' }]
    await act(async () => openChapterPlan(4, '第四章', SESSION))
    await expect.element(page.getByRole('button', { name: '自己起笔', exact: true })).toBeEnabled()
    const releaseWrite = tryReserveChapterStart(SESSION.projectPath, 4)
    try {
      await expect.element(page.getByRole('button', { name: '自己起笔', exact: true })).toBeDisabled()
    } finally {
      releaseWrite?.()
    }
    await expect.element(page.getByRole('button', { name: '自己起笔', exact: true })).toBeEnabled()
  })

  it('定稿确认后蓝图读取期间把正文改为空白时，重新校验并阻止空正文定稿', async () => {
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => undefined)
    const draft = backend.addDraft({
      chapterNumber: 3, version: 1, status: 'draft', source: 'author', content: ORIGINAL,
      createdAt: '2026-10-13 21:00:00', updatedAt: '2026-10-13 21:00:00',
    })
    const blueprintGate = deferred<void>()
    let delayBlueprint = false
    const base = backend.invoke.getMockImplementation()!
    backend.invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'db:blueprint-get' && delayBlueprint) await blueprintGate.promise
      return base(channel, ...args)
    })
    await mount()
    const filePath = formatResourceUri({ kind: 'draft', id: draft.id })
    await act(async () => {
      await useDraftStore.getState().loadChapterDrafts(3, SESSION.projectPath, SESSION)
      useEditorStore.getState().openFile({
        id: filePath, name: '第 3 章 雨夜车站', type: 'chapter', filePath,
        content: ORIGINAL, savedContent: ORIGINAL, draftId: draft.id, chapterNumber: 3,
        draftStatus: 'draft', projectKey: SESSION.projectPath, projectSessionLease: SESSION.leaseId,
      })
    })
    await expect.element(page.getByRole('button', { name: '更多操作', exact: true })).toBeVisible()

    await click('更多操作')
    await act(async () => page.getByRole('menuitem', { name: '定稿…' }).click())
    await expect.element(page.getByRole('dialog', { name: '定稿第 3 章？' })).toBeVisible()

    delayBlueprint = true
    await click('确认定稿')
    await typeBody('   \n\t  ')
    blueprintGate.resolve()

    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith('正文还是空白，写下内容后再定稿'))
    expect(useWorkflowStore.getState().startWorkflow).not.toHaveBeenCalled()
  })

  it('已审稿改稿与合并后重新复查都会拦截纯空白正文', async () => {
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => undefined)
    useLLMStore.setState({ models: [generationModel('grok')], defaultModelId: 'grok', loaded: true })

    const reviewedDraft = backend.addDraft({
      chapterNumber: 3, version: 1, status: 'draft', source: 'author', content: ORIGINAL,
      createdAt: '2026-10-13 21:00:00', updatedAt: '2026-10-13 21:00:00',
    })
    backend.addReview(reviewedDraft, AI_REVIEW)
    await mount()
    const reviewedPath = formatResourceUri({ kind: 'draft', id: reviewedDraft.id })
    await act(async () => {
      await useDraftStore.getState().loadChapterDrafts(3, SESSION.projectPath, SESSION)
      useEditorStore.getState().openFile({
        id: reviewedPath, name: '第 3 章 雨夜车站', type: 'chapter', filePath: reviewedPath,
        content: ORIGINAL, savedContent: ORIGINAL, draftId: reviewedDraft.id, chapterNumber: 3,
        draftStatus: 'draft', projectKey: SESSION.projectPath, projectSessionLease: SESSION.leaseId,
      })
    })
    await expect.element(page.getByRole('button', { name: /按 \d+ 项意见修稿/u })).toBeVisible()
    await typeBody('   \n  ')
    await click(/按 \d+ 项意见修稿/u)
    expect(warning).toHaveBeenLastCalledWith('正文还是空白，写下内容后再修稿')
    expect(useWorkflowStore.getState().startWorkflow).not.toHaveBeenCalled()

    warning.mockClear()
    const revisedDraft = backend.addDraft({
      chapterNumber: 4, version: 1, status: 'revised', source: 'author', content: ORIGINAL,
      createdAt: '2026-10-13 21:05:00', updatedAt: '2026-10-13 21:05:00',
    })
    backend.state.laterBlueprints = [{ ...BLUEPRINT, chapterNumber: 4, title: '第四章' }]
    const review = backend.addReview(revisedDraft, AI_REVIEW)
    backend.state.cycles.set(review.id, {
      cycleId: `cycle-${review.id}`,
      reviewId: review.id,
      revisionStatus: 'merge-committed',
      recheckCount: 0,
      followUp: 'none',
      recheckDisposition: 'required',
      findings: [],
    })
    const revisedPath = formatResourceUri({ kind: 'draft', id: revisedDraft.id })
    await act(async () => {
      await useDraftStore.getState().loadChapterDrafts(4, SESSION.projectPath, SESSION)
      useEditorStore.getState().openFile({
        id: revisedPath, name: '第 4 章 第四章', type: 'chapter', filePath: revisedPath,
        content: ORIGINAL, savedContent: ORIGINAL, draftId: revisedDraft.id, chapterNumber: 4,
        draftStatus: 'revised', projectKey: SESSION.projectPath, projectSessionLease: SESSION.leaseId,
      })
    })
    await expect.element(page.getByRole('button', { name: '重新复查', exact: true })).toBeVisible()
    await typeBody('   \n\t ')
    await click('重新复查')
    expect(warning).toHaveBeenLastCalledWith('正文还是空白，写下内容后再审稿')
    expect(backend.writes('db:draft-update-content')).toEqual([])
    expect(useWorkflowStore.getState().startWorkflow).not.toHaveBeenCalled()

    warning.mockClear()
    await click('更多操作')
    await act(async () => page.getByRole('menuitem', { name: '审稿报告' }).click())
    const sheetButtons = page.getByRole('button', { name: '重新复查', exact: true })
    await expect.element(sheetButtons.nth(1)).toBeVisible()
    await act(async () => sheetButtons.nth(1).click())
    expect(warning).toHaveBeenLastCalledWith('正文还是空白，写下内容后再审稿')
    expect(backend.writes('db:draft-update-content')).toEqual([])
    expect(useWorkflowStore.getState().startWorkflow).not.toHaveBeenCalled()
  })
})
