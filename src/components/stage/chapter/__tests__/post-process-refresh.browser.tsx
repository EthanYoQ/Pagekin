import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { globalEventBus } from '../../../../shared/event-bus'
import { draftResourceUri } from '../../../../shared/project-paths'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { FINALIZATION_SHARED_WRITE_RESOURCE_KINDS } from '../../../../shared/workflow-resource-claims'
import { getChapterFinalizeScope } from '../../../../services/workflows/workflow-utils'
import { useDraftStore } from '../../../../stores/draft-store'
import { useEditorStore, type EditorTab } from '../../../../stores/editor-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore, workflowResourceKey, type WorkflowRun } from '../../../../stores/workflow-store'
import ChapterView from '../ChapterView'
import PostProcessSteps from '../PostProcessSteps'
import { useChapterBlueprint } from '../use-chapter-blueprint'
import { BLUEPRINT, ORIGINAL, SESSION, chapterProject, createChapterBackend, generationModel } from './chapter-fixture'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const originalProject = useProjectStore.getState()
const originalLocale = useLocaleStore.getState()
const originalEditor = useEditorStore.getState()
const originalDrafts = useDraftStore.getState()
const originalStage = useStageStore.getState()
const originalLlm = useLLMStore.getState()
const originalWorkflow = useWorkflowStore.getState()

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(turns = 6) {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve()
  }
}
let root: Root | undefined
let host: HTMLDivElement | undefined
let backend: ReturnType<typeof createChapterBackend>

const render = (busy: boolean, publication: 'pending' | 'published' | undefined = undefined) => act(async () => root!.render(
  <PostProcessSteps chapterNumber={3} publication={publication} busy={busy} onRetryStep={vi.fn()} onRetryFailed={vi.fn()} onRetryPublication={vi.fn()} />,
))

const KB_UNAVAILABLE = '知识库用不了，书童缺少组件。请重新安装书童。'
const SESSION_STALE = '没有执行，作品切换或重新打开过。请在当前作品里再试。'
const failedWith = (errorMsg: string) => ({ steps: [
  { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true },
  { stepKey: 'character_cards', label: '角色状态更新', ok: false, attemptCount: 1, errorMsg },
] })

beforeEach(() => {
  backend = createChapterBackend()
  backend.install()
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: chapterProject() })
  setActiveProjectSessionContext(SESSION)
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useProjectStore.setState(originalProject, true)
  useLocaleStore.setState(originalLocale, true)
  useEditorStore.setState(originalEditor, true)
  useDraftStore.setState(originalDrafts, true)
  useStageStore.setState(originalStage, true)
  useLLMStore.setState(originalLlm, true)
  useWorkflowStore.setState(originalWorkflow, true)
})

it('#420 修复失败后不发 WORKFLOW_COMPLETE：本章由忙转闲时重读，失败说明换成最新一次的原因', async () => {
  backend.state.postProcess = failedWith('KNOWLEDGE_BASE_NATIVE_UNAVAILABLE')
  await render(false)
  await expect.element(page.getByText(KB_UNAVAILABLE)).toBeVisible()

  await render(true)
  backend.state.postProcess = failedWith('PROJECT_SESSION_STALE')
  await render(false)

  await expect.element(page.getByText(SESSION_STALE)).toBeVisible()
  expect(host!.textContent).not.toContain(KB_UNAVAILABLE)
})

it('批量自动定稿停在后处理：这一批结束时重读，写出哪一步没完成并能重试', async () => {
  onTestFinished(() => useWorkflowStore.setState({ history: [] }))
  await render(false)
  await vi.waitFor(() => expect(backend.state.calls.some(call => call.channel === 'db:post-process-get-latest-run')).toBe(true))
  expect(host!.textContent).not.toContain('角色状态更新')

  backend.state.postProcess = failedWith('FINALIZED_CHARACTER_UPDATES_INVALID')
  await act(async () => useWorkflowStore.setState({ history: [{ id: '批量', status: 'failed' } as unknown as WorkflowRun] }))
  await expect.element(page.getByText('定稿已保存，返回格式不完整。请重试或换「定稿后处理」模型。')).toBeVisible()
  await expect.element(page.getByRole('button', { name: '重试失败步骤' })).toBeVisible()
})

it('几次重读乱序返回：先发的旧结果后到，界面仍是最新一次的结果', async () => {
  onTestFinished(() => useWorkflowStore.setState({ history: [] }))
  const api = (window as unknown as { aiNovelAPI: { invoke: (...args: unknown[]) => Promise<unknown> } }).aiNovelAPI
  const invoke = api.invoke
  const held: (() => void)[] = []
  api.invoke = async (...args) => {
    const reply = await invoke(...args)
    if (args.some(arg => arg === 'db:post-process-get-latest-run')) await new Promise<void>(resolve => held.push(resolve))
    return reply
  }
  const ended = (id: string) => act(async () => useWorkflowStore.setState({ history: [{ id, status: 'failed' } as unknown as WorkflowRun] }))
  await render(false)
  await vi.waitFor(() => expect(held).toHaveLength(1))
  backend.state.postProcess = failedWith('PROJECT_SESSION_STALE')
  await ended('先')
  await vi.waitFor(() => expect(held).toHaveLength(2))

  await act(async () => held[1]())
  await expect.element(page.getByText(SESSION_STALE)).toBeVisible()
  await act(async () => held[0]())
  await act(async () => new Promise(resolve => setTimeout(resolve, 50)))
  expect(host!.textContent).toContain(SESSION_STALE)
})

it('从提示点「去重试」过来时没读到状态：后来读到了再滚过去', async () => {
  onTestFinished(() => useWorkflowStore.setState({ history: [] }))
  const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView')
  onTestFinished(() => scrolled.mockRestore())
  await render(false)
  await vi.waitFor(() => expect(backend.state.calls.some(call => call.channel === 'db:post-process-get-latest-run')).toBe(true))
  await act(async () => useStageStore.setState({ postProcessRequest: { session: SESSION, chapterNumber: 3 } }))
  expect(scrolled).not.toHaveBeenCalled()

  backend.state.postProcess = failedWith('PROJECT_SESSION_STALE')
  await act(async () => useWorkflowStore.setState({ history: [{ id: '后来', status: 'completed' } as unknown as WorkflowRun] }))
  await expect.element(page.getByText(SESSION_STALE)).toBeVisible()
  expect(scrolled).toHaveBeenCalledOnce()
  expect(useStageStore.getState().postProcessRequest).toBeNull()
})

it('从提示点「去重试」过来：滚到这一章的定稿后处理区；别的章的请求不理会', async () => {
  backend.state.postProcess = failedWith('FINALIZATION_GENERATION_CONTENT_FILTERED')
  const scroller = document.createElement('div')
  scroller.style.cssText = 'height: 200px; overflow: auto;'
  const above = document.createElement('div')
  above.style.height = '1200px'
  host!.replaceWith(scroller)
  scroller.append(above, host!)
  onTestFinished(() => scroller.remove())
  await render(false)
  await expect.element(page.getByText('内容被模型服务拦截。请给「定稿后处理」换模型再重试。')).toBeInTheDocument()

  await act(async () => useStageStore.setState({ postProcessRequest: { session: SESSION, chapterNumber: 9 } }))
  expect(scroller.scrollTop).toBe(0)
  expect(useStageStore.getState().postProcessRequest).not.toBeNull()

  await act(async () => useStageStore.setState({ postProcessRequest: { session: SESSION, chapterNumber: 3 } }))
  expect(scroller.scrollTop).toBeGreaterThan(900)
  expect(useStageStore.getState().postProcessRequest).toBeNull()
})

it('#702 步骤表外、已登记的码：落库的裸码和带 IPC 包装的码都显示报错目录文案，不露码名', async () => {
  for (const [errorMsg, shownText] of [
    ['KNOWLEDGE_BASE_NATIVE_UNAVAILABLE', KB_UNAVAILABLE],
    ["Error invoking remote method 'project-session:invoke': Error: PROJECT_SESSION_STALE", SESSION_STALE],
  ]) {
    backend.state.postProcess = failedWith(errorMsg)
    await render(true)
    await render(false)
    await expect.element(page.getByText(shownText)).toBeVisible()
    expect(host!.textContent).not.toMatch(/[A-Z]+_[A-Z_]+|Error invoking/u)
  }
})

it('两张表都有的码仍按后处理步骤说明，英文界面同样', async () => {
  backend.state.postProcess = failedWith('KNOWLEDGE_BASE_VOLUME_UNSUPPORTED')
  await render(false)
  await expect.element(page.getByText(/把作品移到 NTFS\/APFS 盘/u)).toBeVisible()

  useLocaleStore.setState({ locale: 'en-US' })
  backend.state.postProcess = failedWith('FINALIZATION_GENERATION_INCOMPLETE')
  await render(true)
  await render(false)
  await expect.element(page.getByText(/This step did not finish generating/u)).toBeVisible()
})

it('定稿进行中尚未建出后处理步骤时显示处理中，收到 POST_PROCESS_UPDATED 后实时推进计数并忽略其他章事件', async () => {
  onTestFinished(() => useWorkflowStore.setState({ activeRuns: [], history: [] }))
  const finalizeRun = {
    id: 'finalize-3',
    projectPath: SESSION.projectPath,
    resourceKeys: [
      workflowResourceKey('chapter', 3),
      ...FINALIZATION_SHARED_WRITE_RESOURCE_KINDS.map(kind => workflowResourceKey(kind)),
    ],
  } as unknown as WorkflowRun
  useWorkflowStore.setState({ activeRuns: [finalizeRun] })
  await render(false, 'published')

  const head = () => host!.querySelector('.stage-ch-post-title small')?.textContent
  await vi.waitFor(() => expect(head()).toBe('处理中'))
  expect(host!.textContent).not.toContain('1 / 1 完成')

  const latestRunCalls = () => backend.state.calls.filter(call => call.channel === 'db:post-process-get-latest-run').length
  const callsBeforeOther = latestRunCalls()
  await act(async () => {
    globalEventBus.emit('POST_PROCESS_UPDATED', {
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      scope: getChapterFinalizeScope(4),
    })
  })
  expect(latestRunCalls()).toBe(callsBeforeOther)

  backend.state.postProcess = {
    steps: [
      { stepKey: 'kb_import', label: '导入知识库', ok: false, attemptCount: 0 },
      { stepKey: 'chapter_notes', label: '章节剧情要点', ok: false, attemptCount: 0 },
      { stepKey: 'character_cards', label: '角色状态更新', ok: false, attemptCount: 0 },
    ],
  }
  await act(async () => {
    globalEventBus.emit('POST_PROCESS_UPDATED', {
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      scope: getChapterFinalizeScope(3),
    })
  })
  await vi.waitFor(() => expect(head()).toBe('1 / 4 完成'))
  expect([...host!.querySelectorAll('.stage-ch-post-step[data-state="pending"]')]).toHaveLength(3)

  backend.state.postProcess = {
    steps: [
      { stepKey: 'kb_import', label: '导入知识库', ok: true, attemptCount: 1 },
      { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true, attemptCount: 1 },
      { stepKey: 'character_cards', label: '角色状态更新', ok: true, attemptCount: 1 },
    ],
  }
  await act(async () => {
    globalEventBus.emit('POST_PROCESS_UPDATED', {
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      scope: getChapterFinalizeScope(3),
    })
  })
  await vi.waitFor(() => expect(head()).toBe('4 / 4 完成'))
})

it('定稿检索检查失败时不把历史导入计作完成，保留本稿已知缺失', async () => {
  backend.state.postProcess = { steps: [{ stepKey: 'kb_import', label: '导入知识库', ok: true, attemptCount: 1 }] }
  const base = backend.invoke.getMockImplementation()!
  let check: '缺失' | '失败' | '恢复' = '缺失'
  backend.invoke.mockImplementation(async (channel, ...args) => {
    if (channel !== 'kb:missing-final-chapters') return base(channel, ...args)
    if (check === '失败') return { success: false, errorCode: 'KNOWLEDGE_BASE_OPERATION_FAILED' }
    return check === '缺失' ? [{ chapterNumber: 3, draftId: 17, status: 'recoverable' }] : []
  })
  const refresh = () => act(async () => globalEventBus.emit('REFRESH_RESOURCE', {
    resources: ['all'], projectPath: SESSION.projectPath, projectSession: SESSION,
  }))
  const show = (draftId: number) => act(async () => root!.render(
    <PostProcessSteps chapterNumber={3} draftId={draftId} publication={undefined} busy={false} onRetryStep={vi.fn()} onRetryFailed={vi.fn()} onRetryPublication={vi.fn()} />,
  ))
  await show(17)
  await vi.waitFor(() => expect(host?.textContent).toContain('请到知识库恢复检索'))
  check = '失败'
  await refresh()
  expect(host?.textContent).toContain('请到知识库恢复检索')
  expect(host?.textContent).not.toContain('1 / 1 完成')
  await show(18)
  expect(host?.textContent).not.toContain('请到知识库恢复检索')
  expect(host?.textContent).toContain('暂时无法确认定稿检索状态')
  expect(host?.textContent).not.toContain('1 / 1 完成')
  check = '恢复'
  await refresh()
  expect(host?.textContent).toContain('1 / 1 完成')
  check = '失败'
  await refresh()
  expect(host?.textContent).not.toContain('定稿时已导入')
})

it('历史导入成功但缺少原定稿副本时，提示去知识库恢复，不重跑后处理', async () => {
  backend.state.postProcess = { steps: [{ stepKey: 'kb_import', label: '导入知识库', ok: true, attemptCount: 1 }] }
  const base = backend.invoke.getMockImplementation()!
  backend.invoke.mockImplementation(async (channel, ...args) => channel === 'kb:missing-final-chapters' ? [{ chapterNumber: 3, draftId: 17, status: 'recoverable' }] : base(channel, ...args))
  const show = (draftId: number) => act(async () => root!.render(
    <PostProcessSteps chapterNumber={3} draftId={draftId} publication={undefined} busy={false} onRetryStep={vi.fn()} onRetryFailed={vi.fn()} onRetryPublication={vi.fn()} />,
  ))
  await show(17)
  await vi.waitFor(() => expect(host?.textContent).toContain('请到知识库恢复检索'))
  expect(host?.textContent).not.toContain('重试失败步骤')
  expect(host?.textContent).not.toContain('1 / 1 完成')
  await show(18)
  expect(host?.textContent).not.toContain('请到知识库恢复检索')
})

it('加载中带正文文件时不伪报 1 / 1 完成，三语显示正在读取并挂 aria-busy，回包后更新计数并清除', async () => {
  backend.state.postProcess = {
    steps: [
      { stepKey: 'kb_import', label: '导入知识库', ok: true, attemptCount: 1 },
      { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true, attemptCount: 1 },
      { stepKey: 'character_cards', label: '角色状态更新', ok: false, attemptCount: 1, errorMsg: 'FINALIZED_CHARACTER_ID_RETIRED' },
    ],
  }
  const latestRunGate = createDeferred<void>()
  const base = backend.invoke.getMockImplementation()!
  backend.invoke.mockImplementation(async (channel, ...args) => {
    if (channel === 'db:post-process-get-latest-run') await latestRunGate.promise
    return base(channel, ...args)
  })

  await act(async () => root!.render(
    <PostProcessSteps chapterNumber={3} draftId={17} publication="published" busy={false} onRetryStep={vi.fn()} onRetryFailed={vi.fn()} onRetryPublication={vi.fn()} />,
  ))

  const section = () => host!.querySelector<HTMLElement>('.stage-ch-post')
  const summary = () => host!.querySelector('.stage-ch-post-title small')?.textContent
  expect(section()?.getAttribute('aria-busy')).toBe('true')
  expect(summary()).toBe('正在读取…')
  expect(host!.textContent).not.toContain('1 / 1 完成')

  await act(async () => useLocaleStore.setState({ interfaceLocale: 'en-US', locale: 'en-US' }))
  expect(summary()).toBe('Loading…')
  await act(async () => useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: 'en-US' }))
  expect(summary()).toBe('読み込み中…')
  await act(async () => useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' }))

  await act(async () => {
    latestRunGate.resolve()
    await flushMicrotasks()
  })

  await vi.waitFor(() => {
    expect(summary()).toBe('3 / 4 完成')
    expect(section()?.getAttribute('aria-busy')).toBeNull()
  })
  expect(host!.textContent).toContain('有角色被删了')
})

it('定稿检索副本核对期暴露 aria-busy 且保持 fail-closed，核对完成后清除 aria-busy 并计入完成数', async () => {
  backend.state.postProcess = {
    steps: [
      { stepKey: 'kb_import', label: '导入知识库', ok: true, attemptCount: 1 },
      { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true, attemptCount: 1 },
      { stepKey: 'character_cards', label: '角色状态更新', ok: false, attemptCount: 1, errorMsg: 'FINALIZED_CHARACTER_ID_RETIRED' },
    ],
  }
  const missingCheckGate = createDeferred<void>()
  const base = backend.invoke.getMockImplementation()!
  backend.invoke.mockImplementation(async (channel, ...args) => {
    if (channel === 'kb:missing-final-chapters') {
      await missingCheckGate.promise
      return []
    }
    return base(channel, ...args)
  })

  await act(async () => root!.render(
    <PostProcessSteps chapterNumber={3} draftId={17} publication="published" busy={false} onRetryStep={vi.fn()} onRetryFailed={vi.fn()} onRetryPublication={vi.fn()} />,
  ))

  const section = () => host!.querySelector<HTMLElement>('.stage-ch-post')
  const summary = () => host!.querySelector('.stage-ch-post-title small')?.textContent
  await vi.waitFor(() => expect(host!.textContent).toContain('正在检查定稿检索状态…'))
  expect(section()?.getAttribute('aria-busy')).toBe('true')
  expect(summary()).toBe('2 / 4 完成')
  expect(host!.textContent).not.toContain('3 / 4 完成')

  await act(async () => {
    missingCheckGate.resolve()
    await flushMicrotasks()
  })

  await vi.waitFor(() => {
    expect(section()?.getAttribute('aria-busy')).toBeNull()
    expect(summary()).toBe('3 / 4 完成')
  })
  expect(host!.textContent).toContain('定稿时已导入')
  expect(host!.textContent).toContain('有角色被删了')
})

it('并发切章乱序回包：第 4 章旧回包晚于第 3 章到达时，不闪旧蓝图且不覆盖第 3 章蓝图与后处理结果', async () => {
  const ch4Blueprint = { ...BLUEPRINT, chapterNumber: 4, title: '雾钟' }
  backend.state.laterBlueprints = [ch4Blueprint]
  const stepsByRun: Record<string, { stepKey: string; label: string; ok: boolean; errorMsg?: string; attemptCount?: number }[]> = {
    'run-ch4': [
      { stepKey: 'kb_import', label: '导入知识库', ok: true, attemptCount: 1 },
      { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true, attemptCount: 1 },
      { stepKey: 'character_cards', label: '角色状态更新', ok: true, attemptCount: 1 },
    ],
    'run-ch3': [
      { stepKey: 'kb_import', label: '导入知识库', ok: true, attemptCount: 1 },
      { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true, attemptCount: 1 },
      { stepKey: 'character_cards', label: '角色状态更新', ok: false, attemptCount: 1, errorMsg: 'FINALIZED_CHARACTER_ID_RETIRED' },
    ],
  }

  const ch4BlueprintRefreshGate = createDeferred<void>()
  const ch4RunRefreshGate = createDeferred<void>()
  const ch4MissingGate = createDeferred<void>()
  const ch3BlueprintGate = createDeferred<void>()
  let ch4BlueprintCalls = 0
  let ch4RunCalls = 0
  let ch4MissingEntered = false
  let ch4BlueprintRefreshEntered = false
  let ch4RunRefreshEntered = false
  let ch3BlueprintEntered = false

  const base = backend.invoke.getMockImplementation()!
  backend.invoke.mockImplementation(async (channel, ...args) => {
    if (channel === 'db:blueprint-get') {
      const chapter = Number(args[0])
      if (chapter === 4) {
        ch4BlueprintCalls += 1
        if (ch4BlueprintCalls >= 2) {
          ch4BlueprintRefreshEntered = true
          await ch4BlueprintRefreshGate.promise
          return { ...ch4Blueprint, title: '雾钟旧回包' }
        }
        return ch4Blueprint
      }
      if (chapter === 3) {
        ch3BlueprintEntered = true
        await ch3BlueprintGate.promise
        return BLUEPRINT
      }
    }
    if (channel === 'db:post-process-get-latest-run') {
      const chapter = String(args[1])
      if (chapter === '4') {
        ch4RunCalls += 1
        if (ch4RunCalls >= 2) {
          ch4RunRefreshEntered = true
          await ch4RunRefreshGate.promise
        }
        return { id: 'run-ch4', sourceLabel: '第4章定稿', createdAt: '', updatedAt: '', allCriticalPassed: true }
      }
      if (chapter === '3') {
        return { id: 'run-ch3', sourceLabel: '第3章定稿', createdAt: '', updatedAt: '', allCriticalPassed: false }
      }
    }
    if (channel === 'db:post-process-get-steps') {
      const runId = String(args[0])
      return (stepsByRun[runId] ?? []).map(step => ({ critical: false, completedAt: step.ok ? '2026-10-13 22:00:00' : '', ...step }))
    }
    if (channel === 'kb:missing-final-chapters') {
      const draftId = Number(args[1])
      if (draftId === 40) {
        ch4MissingEntered = true
        await ch4MissingGate.promise
        return [{ chapterNumber: 4, draftId: 40, status: 'recoverable' }]
      }
      return []
    }
    return base(channel, ...args)
  })

  function ChapterReadHarness({ chapterNumber, draftId }: { chapterNumber: number; draftId: number }) {
    const { blueprint } = useChapterBlueprint(chapterNumber, SESSION.projectPath)
    return (
      <div>
        <h1 data-testid="chapter-blueprint-title">{blueprint?.title ?? ''}</h1>
        <PostProcessSteps
          chapterNumber={chapterNumber}
          draftId={draftId}
          publication="published"
          busy={false}
          onRetryStep={vi.fn()}
          onRetryFailed={vi.fn()}
          onRetryPublication={vi.fn()}
        />
      </div>
    )
  }

  await act(async () => root!.render(<ChapterReadHarness chapterNumber={4} draftId={40} />))
  await vi.waitFor(() => {
    expect(host!.querySelector('[data-testid="chapter-blueprint-title"]')?.textContent).toBe('雾钟')
    expect(ch4MissingEntered).toBe(true)
  })

  await act(async () => {
    globalEventBus.emit('REFRESH_RESOURCE', { resources: ['blueprints'], projectPath: SESSION.projectPath, projectSession: SESSION })
    globalEventBus.emit('POST_PROCESS_UPDATED', { projectPath: SESSION.projectPath, projectSession: SESSION, scope: getChapterFinalizeScope(4) })
  })
  await vi.waitFor(() => {
    expect(ch4BlueprintRefreshEntered).toBe(true)
    expect(ch4RunRefreshEntered).toBe(true)
  })

  await act(async () => root!.render(<ChapterReadHarness chapterNumber={3} draftId={30} />))
  await vi.waitFor(() => expect(ch3BlueprintEntered).toBe(true))
  expect(host!.querySelector('[data-testid="chapter-blueprint-title"]')?.textContent).toBe('')

  await act(async () => {
    ch3BlueprintGate.resolve()
    await flushMicrotasks()
  })
  await vi.waitFor(() => {
    expect(host!.querySelector('[data-testid="chapter-blueprint-title"]')?.textContent).toBe('雨夜车站')
    expect(host!.querySelector('.stage-ch-post')?.getAttribute('aria-busy')).toBeNull()
    expect(host!.querySelector('.stage-ch-post-title small')?.textContent).toBe('3 / 4 完成')
  })
  expect(host!.textContent).toContain('有角色被删了')

  await act(async () => {
    ch4BlueprintRefreshGate.resolve()
    ch4RunRefreshGate.resolve()
    ch4MissingGate.resolve()
    await flushMicrotasks()
  })
  expect(host!.querySelector('[data-testid="chapter-blueprint-title"]')?.textContent).toBe('雨夜车站')
  expect(host!.querySelector('.stage-ch-post')?.getAttribute('aria-busy')).toBeNull()
  expect(host!.querySelector('.stage-ch-post-title small')?.textContent).toBe('3 / 4 完成')
  expect(host!.textContent).toContain('有角色被删了')
  expect(host!.textContent).not.toContain('雾钟')
  expect(host!.textContent).not.toContain('4 / 4 完成')
  expect(host!.textContent).not.toContain('请到知识库恢复检索')
})

it('ChapterView 同会话切章换 filePath 时不复用旧章状态，新章元数据读取期间不显示旧章后处理卡片', async () => {
  const ch4Blueprint = { ...BLUEPRINT, chapterNumber: 4, title: '雾钟' }
  backend.state.laterBlueprints = [ch4Blueprint]
  const draft3 = backend.addDraft({ status: 'finalized', chapterNumber: 3, chapterTitle: '雨夜车站' })
  const draft4 = backend.addDraft({ status: 'finalized', chapterNumber: 4, chapterTitle: '雾钟' })
  const stepsByRun: Record<string, { stepKey: string; label: string; ok: boolean; errorMsg?: string; attemptCount?: number }[]> = {
    'run-ch4': [
      { stepKey: 'kb_import', label: '导入知识库', ok: true, attemptCount: 1 },
      { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true, attemptCount: 1 },
      { stepKey: 'character_cards', label: '角色状态更新', ok: true, attemptCount: 1 },
    ],
    'run-ch3': [
      { stepKey: 'kb_import', label: '导入知识库', ok: true, attemptCount: 1 },
      { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true, attemptCount: 1 },
      { stepKey: 'character_cards', label: '角色状态更新', ok: false, attemptCount: 1, errorMsg: 'FINALIZED_CHARACTER_ID_RETIRED' },
    ],
  }

  const meta3Gate = createDeferred<void>()
  let meta3Entered = false
  const base = backend.invoke.getMockImplementation()!
  backend.invoke.mockImplementation(async (channel, ...args) => {
    if (channel === 'db:draft-get-meta' && Number(args[0]) === draft3.id) {
      meta3Entered = true
      await meta3Gate.promise
    }
    if (channel === 'db:post-process-get-latest-run') {
      const chapter = String(args[1])
      if (chapter === '4') {
        return { id: 'run-ch4', sourceLabel: '第4章定稿', createdAt: '', updatedAt: '', allCriticalPassed: true }
      }
      if (chapter === '3') {
        return { id: 'run-ch3', sourceLabel: '第3章定稿', createdAt: '', updatedAt: '', allCriticalPassed: false }
      }
    }
    if (channel === 'db:post-process-get-steps') {
      const runId = String(args[0])
      return (stepsByRun[runId] ?? []).map(step => ({ critical: false, completedAt: step.ok ? '2026-10-13 22:00:00' : '', ...step }))
    }
    return base(channel, ...args)
  })

  const tab4: EditorTab = {
    id: `draft-${draft4.id}`,
    name: '第 4 章 · 雾钟',
    type: 'chapter',
    chapterNumber: 4,
    draftId: draft4.id,
    draftStatus: 'finalized',
    filePath: draftResourceUri(draft4.id),
    content: ORIGINAL,
    projectKey: SESSION.projectPath,
    projectSessionLease: SESSION.leaseId,
    finalizationPublication: 'published',
  }
  const tab3: EditorTab = {
    id: `draft-${draft3.id}`,
    name: '第 3 章 · 雨夜车站',
    type: 'chapter',
    chapterNumber: 3,
    draftId: draft3.id,
    draftStatus: 'finalized',
    filePath: draftResourceUri(draft3.id),
    content: ORIGINAL,
    projectKey: SESSION.projectPath,
    projectSessionLease: SESSION.leaseId,
    finalizationPublication: 'published',
  }

  useEditorStore.setState({ tabs: [tab4, tab3], activeTabId: tab4.id, draftLedgers: {} })
  useStageStore.setState({
    work: {
      session: SESSION,
      architecture: {},
      blueprints: [
        { chapterNumber: 3, title: '雨夜车站' },
        { chapterNumber: 4, title: '雾钟' },
      ],
    },
    spineFacts: SESSION,
    chapterRequest: null,
    writeRequest: null,
    sheet: null,
  })
  useLLMStore.setState({ models: [generationModel('glm')], defaultModelId: 'glm', loaded: true })
  useWorkflowStore.setState({ activeRuns: [], history: [] })
  await act(async () => {
    await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION)
  })

  await act(async () => root!.render(<ChapterView tab={tab4} />))
  await vi.waitFor(() => {
    const post = host!.querySelector('.stage-ch-post')
    expect(post).not.toBeNull()
    expect(post?.getAttribute('aria-busy')).toBeNull()
    expect(post?.textContent).toContain('4 / 4 完成')
  })

  useEditorStore.setState({ activeTabId: tab3.id })
  await act(async () => root!.render(<ChapterView tab={tab3} />))
  await vi.waitFor(() => expect(meta3Entered).toBe(true))
  expect(host!.querySelector('.stage-ch-post')).toBeNull()
  expect(host!.textContent).not.toContain('4 / 4 完成')

  await act(async () => {
    meta3Gate.resolve()
    await flushMicrotasks()
  })
  await vi.waitFor(() => {
    const post = host!.querySelector('.stage-ch-post')
    expect(post).not.toBeNull()
    expect(post?.getAttribute('aria-busy')).toBeNull()
    expect(post?.textContent).toContain('3 / 4 完成')
  })
  expect(host!.textContent).toContain('有角色被删了')
})

it('由忙转闲刷新后处理状态期间保留旧计数并挂 aria-busy，回包或异常返回 null 后清除 aria-busy 并展示最新状态', async () => {
  backend.state.postProcess = {
    steps: [
      { stepKey: 'kb_import', label: '导入知识库', ok: true, attemptCount: 1 },
      { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true, attemptCount: 1 },
      { stepKey: 'character_cards', label: '角色状态更新', ok: false, attemptCount: 1, errorMsg: 'FINALIZED_CHARACTER_ID_RETIRED' },
    ],
  }
  const refreshSuccessGate = createDeferred<void>()
  const refreshFailureGate = createDeferred<void>()
  onTestFinished(() => {
    refreshSuccessGate.resolve()
    refreshFailureGate.resolve()
  })
  let latestRunCalls = 0
  let refreshSuccessEntered = false
  let refreshFailureEntered = false

  const base = backend.invoke.getMockImplementation()!
  backend.invoke.mockImplementation(async (channel, ...args) => {
    if (channel === 'db:post-process-get-latest-run') {
      latestRunCalls += 1
      if (latestRunCalls === 2) {
        refreshSuccessEntered = true
        await refreshSuccessGate.promise
      } else if (latestRunCalls === 3) {
        refreshFailureEntered = true
        await refreshFailureGate.promise
      }
    }
    return base(channel, ...args)
  })

  const show = (busy: boolean, postProcessStatus?: Parameters<typeof PostProcessSteps>[0]['postProcessStatus']) => act(async () => root!.render(
    <PostProcessSteps
      chapterNumber={3}
      draftId={17}
      publication="published"
      busy={busy}
      postProcessStatus={postProcessStatus}
      onRetryStep={vi.fn()}
      onRetryFailed={vi.fn()}
      onRetryPublication={vi.fn()}
    />,
  ))

  const section = () => host!.querySelector<HTMLElement>('.stage-ch-post')
  const summary = () => host!.querySelector('.stage-ch-post-title small')?.textContent

  await show(false)
  await vi.waitFor(() => {
    expect(summary()).toBe('3 / 4 完成')
    expect(section()?.getAttribute('aria-busy')).toBeNull()
  })

  await show(true)
  backend.state.postProcess = {
    steps: [
      { stepKey: 'kb_import', label: '导入知识库', ok: true, attemptCount: 1 },
      { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true, attemptCount: 1 },
      { stepKey: 'character_cards', label: '角色状态更新', ok: true, attemptCount: 1 },
    ],
  }
  await show(false)
  await vi.waitFor(() => expect(refreshSuccessEntered).toBe(true))
  expect(summary()).toBe('3 / 4 完成')
  expect(section()?.getAttribute('aria-busy')).toBe('true')

  await act(async () => {
    refreshSuccessGate.resolve()
    await flushMicrotasks()
  })
  await vi.waitFor(() => {
    expect(summary()).toBe('4 / 4 完成')
    expect(section()?.getAttribute('aria-busy')).toBeNull()
  })

  await show(true)
  await show(false)
  await vi.waitFor(() => expect(refreshFailureEntered).toBe(true))
  expect(summary()).toBe('4 / 4 完成')
  expect(section()?.getAttribute('aria-busy')).toBe('true')

  await act(async () => {
    refreshFailureGate.reject(new Error('POST_PROCESS_READ_FAILED'))
    await flushMicrotasks()
  })
  await vi.waitFor(() => {
    expect(summary()).toBe('1 / 1 完成')
    expect(section()?.getAttribute('aria-busy')).toBeNull()
  })
  expect(host!.textContent).not.toContain('角色状态更新')

  await show(false, { status: null, loading: false, refreshing: true, steps: [] })
  expect(section()?.getAttribute('aria-busy')).toBe('true')
  await show(false, { status: null, loading: false, refreshing: false, steps: [] })
  expect(section()?.getAttribute('aria-busy')).toBeNull()
})
