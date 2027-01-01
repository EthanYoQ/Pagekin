import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProjectData, ProjectSessionContext } from '../../../shared/ipc-channels'
import type { MainGenerationRunView } from '../../generation/generation-runtime'
import { useLLMStore } from '../../../stores/llm-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore, type WorkflowContext, type WorkflowDefinition, type WorkflowRun } from '../../../stores/workflow-store'
import { shown } from '../../../i18n/__tests__/shown-locale'
import { createArchitectureWorkflow } from '../architecture-workflow'
import { GeneratePlotArchitectureCommand } from '../commands/architecture.command'
import { createDirectoryWorkflow, resolveDirectoryContinuation } from '../directory-workflow'
import { launchCreativeWorkflow } from '../creative-workflow-launcher'
import { createWorkflowMainGenerationRuntime, type WorkflowMainGenerationSelection } from '../workflow-main-generation'
import type { createMainGenerationTransport } from '../../generation/main-generation-transport'

const mocks = vi.hoisted(() => ({
  invokeWithProjectSession: vi.fn(),
  guardArchitectureGeneration: vi.fn(() => ({ ok: true })),
  guardDirectoryGeneration: vi.fn(async () => ({ ok: true })),
}))

vi.mock('../../ipc-client', () => ({
  ipc: {
    invokeWithProjectSession: mocks.invokeWithProjectSession,
  },
}))

vi.mock('../../workflow-guards', async importOriginal => {
  const actual = await importOriginal<typeof import('../../workflow-guards')>()
  return {
    ...actual,
    guardArchitectureGeneration: mocks.guardArchitectureGeneration,
    guardDirectoryGeneration: mocks.guardDirectoryGeneration,
  }
})

const SESSION: ProjectSessionContext = { projectId: 'novel-1635', leaseId: 'lease-1635', projectPath: 'C:/novels/n1635' }
const HANDLE = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-1635', runId: 'run-1635' }
const VIEW: MainGenerationRunView = { handle: HANDLE, status: 'running', nonReplayable: false, artifacts: [] }
const CALLBACKS = { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() }

const PROJECT: ProjectData = {
  id: SESSION.projectId,
  sessionLease: SESSION.leaseId,
  name: '灯塔',
  path: SESSION.projectPath,
  novelConfig: {
    genre: '悬疑',
    subGenre: '',
    targetAudience: '全龄',
    totalChapters: 20,
    wordsPerChapter: 3000,
    plotStructure: 'three_act',
    narrativePOV: 'third_limited',
    coreOutline: '旧港灯塔故事',
    worldSetting: '',
    goldenFinger: '',
    protagonistProfile: '',
    globalGuidance: '',
  },
  characterStates: '',
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
}

const originalLLM = useLLMStore.getState()
const originalLocale = useLocaleStore.getState()
const originalProject = useProjectStore.getState()
const originalWorkflow = useWorkflowStore.getState()

function transport(overrides: Record<string, unknown> = {}) {
  const begin = vi.fn<(session: ProjectSessionContext, request: { modelId: string }) => Promise<MainGenerationRunView>>(async () => VIEW)
  return {
    begin,
    value: {
      begin,
      pause: vi.fn(async () => VIEW),
      read: vi.fn(async () => VIEW),
      subscribe: vi.fn(() => () => {}),
      ...overrides,
    } as unknown as ReturnType<typeof createMainGenerationTransport>,
  }
}

beforeEach(() => {
  mocks.invokeWithProjectSession.mockReset()
  mocks.guardArchitectureGeneration.mockReturnValue({ ok: true })
  mocks.guardDirectoryGeneration.mockResolvedValue({ ok: true })
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: PROJECT })
  useLLMStore.setState({
    loaded: true,
    models: [
      { id: 'default-model', name: 'Default', purposes: ['generation'] },
      { id: 'planner-model', name: 'Planner', purposes: ['generation'] },
      { id: 'backup-model', name: 'Backup', purposes: ['generation'] },
    ] as never,
    defaultModelId: 'default-model',
    stageModelIds: { planning: 'planner-model' },
  })
  useWorkflowStore.setState({ activeRuns: [], history: [], globalLogs: [], waitingRuns: {} })
})

afterEach(() => {
  vi.restoreAllMocks()
  useLLMStore.setState(originalLLM, true)
  useLocaleStore.setState(originalLocale, true)
  useProjectStore.setState(originalProject, true)
  useWorkflowStore.setState(originalWorkflow, true)
})

describe('架构与蓝图单次临时模型透传与中断恢复绑定（#1635）', () => {
  it('createArchitectureWorkflow 与 createDirectoryWorkflow 均透传 generationModelId 且不修改全局模型配置', () => {
    const arch = createArchitectureWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      selectedSteps: ['premise'],
      generationModelId: ' backup-model ',
    })
    const dir = createDirectoryWorkflow(
      { mode: 'full', startChapter: 1, count: 5, generationModelId: ' backup-model ' },
      SESSION.projectPath,
      SESSION,
    )
    expect(arch.generationModelId).toBe('backup-model')
    expect(dir.generationModelId).toBe('backup-model')
    expect(useLLMStore.getState().defaultModelId).toBe('default-model')
    expect(useLLMStore.getState().stageModelIds).toEqual({ planning: 'planner-model' })
  })

  it('launchCreativeWorkflow 把架构与蓝图选中的临时模型写入工作流定义并透传给 startWorkflow', async () => {
    const captured: WorkflowDefinition[] = []
    useWorkflowStore.setState({
      startWorkflow: vi.fn(async (definition: WorkflowDefinition) => {
        captured.push(definition)
        useWorkflowStore.setState({
          activeRuns: [{ id: definition.runId!, projectPath: definition.projectPath, status: 'running', steps: [] } as unknown as WorkflowRun],
        })
        return definition.runId!
      }),
    })

    await launchCreativeWorkflow(
      { workflow: 'generate_architecture', selectedSteps: ['premise'] },
      SESSION,
      { generationModelId: 'backup-model' },
    )
    await launchCreativeWorkflow(
      { workflow: 'generate_blueprint', params: { mode: 'full', startChapter: 1, count: 5, generationModelId: 'backup-model' } },
      SESSION,
    )

    expect(captured.map(item => item.generationModelId)).toEqual(['backup-model', 'backup-model'])
    expect(useLLMStore.getState().stageModelIds).toEqual({ planning: 'planner-model' })
  })

  it('launchCreativeWorkflow 对蓝图保留 params.generationModelId 优先级，不让 options.generationModelId 反覆盖', async () => {
    const captured: WorkflowDefinition[] = []
    useWorkflowStore.setState({
      startWorkflow: vi.fn(async (definition: WorkflowDefinition) => {
        captured.push(definition)
        useWorkflowStore.setState({
          activeRuns: [{ id: definition.runId!, projectPath: definition.projectPath, status: 'running', steps: [] } as unknown as WorkflowRun],
        })
        return definition.runId!
      }),
    })

    await launchCreativeWorkflow(
      { workflow: 'generate_blueprint', params: { mode: 'full', startChapter: 1, count: 5, generationModelId: 'backup-model' } },
      SESSION,
      { generationModelId: 'planner-model' },
    )
    await launchCreativeWorkflow(
      { workflow: 'generate_blueprint', params: { mode: 'full', startChapter: 1, count: 5, generationModelId: '   ' } },
      SESSION,
      { generationModelId: 'planner-model' },
    )

    expect(captured.map(item => item.generationModelId)).toEqual(['backup-model', 'planner-model'])
  })

  it('恢复 chapter-draft 且上下文已有 generationModelId 时不额外调用 generation:read-context', async () => {
    const main = transport({
      read: vi.fn(async () => VIEW),
    })
    const context: WorkflowContext = {
      runId: 'wf-draft-resume',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      generationModelId: 'planner-model',
      data: {},
      cancelled: false,
    }
    const selection: WorkflowMainGenerationSelection = {
      operation: 'chapter-draft',
      chapterNumber: 1,
      promptKeys: [],
      skillStages: ['drafting'],
      output: 'visible-text',
      resumeHandle: HANDLE,
    }
    const runtime = await createWorkflowMainGenerationRuntime({ context, callbacks: CALLBACKS, selection }, main.value)
    await runtime.close()

    expect(mocks.invokeWithProjectSession).not.toHaveBeenCalledWith(SESSION, 'generation:read-context', expect.anything())
    expect(context.generationModelId).toBe('planner-model')
  })

  it('createArchitectureWorkflow 已知临时模型和 synopsis 指导时不额外读取 continuation 上下文', async () => {
    const executeSpy = vi.spyOn(GeneratePlotArchitectureCommand.prototype, 'execute').mockResolvedValue('ok')
    const workflow = createArchitectureWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      restartFrom: HANDLE,
      generationModelId: 'backup-model',
      stepGuidance: { synopsis: '保持紧凑节奏' },
    })
    const context: WorkflowContext = {
      runId: 'wf-arch-restart',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      generationModelId: workflow.generationModelId,
      data: {},
      cancelled: false,
    }
    await workflow.steps[0].executor({ id: 'synopsis', name: { key: 'architecture.synopsis' }, status: 'running', logs: [] }, context, CALLBACKS)

    expect(executeSpy).toHaveBeenCalledOnce()
    expect(mocks.invokeWithProjectSession).not.toHaveBeenCalledWith(SESSION, 'generation:read-context', expect.anything())
    expect(context.generationModelId).toBe('backup-model')
    expect((context.data.stepGuidance as Record<string, unknown>).synopsis).toBe('保持紧凑节奏')
  })

  it('createArchitectureWorkflow 缺少 synopsis 指导或临时模型时按需读取 continuation 上下文', async () => {
    const executeSpy = vi.spyOn(GeneratePlotArchitectureCommand.prototype, 'execute').mockResolvedValue('ok')
    mocks.invokeWithProjectSession.mockResolvedValue({
      modelId: 'backup-model',
      authorInputs: [{ id: 'architecture:step-guidance:synopsis', text: '旧的大纲指导' }],
    })
    const workflow = createArchitectureWorkflow({
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      restartFrom: HANDLE,
    })
    const context: WorkflowContext = {
      runId: 'wf-arch-restart-missing',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      data: {},
      cancelled: false,
    }
    await workflow.steps[0].executor({ id: 'synopsis', name: { key: 'architecture.synopsis' }, status: 'running', logs: [] }, context, CALLBACKS)

    expect(executeSpy).toHaveBeenCalledOnce()
    expect(mocks.invokeWithProjectSession).toHaveBeenCalledWith(SESSION, 'generation:read-context', { handle: HANDLE })
    expect(context.generationModelId).toBe('backup-model')
    expect((context.data.stepGuidance as Record<string, unknown>).synopsis).toBe('旧的大纲指导')
  })

  it('恢复已存在的 resumeHandle 时，即使上下文带了不同临时模型也以账本原模型为准并回写到运行记录', async () => {
    useWorkflowStore.setState({ activeRuns: [{ id: 'wf-resume', status: 'running', generationModelId: 'backup-model' } as WorkflowRun] })
    mocks.invokeWithProjectSession.mockImplementation(async (_session: unknown, channel: string) => (
      channel === 'generation:read-context' ? { modelId: 'planner-model' } : undefined
    ))
    const main = transport({
      read: vi.fn(async () => ({ ...VIEW, nonReplayable: true })),
      resume: vi.fn(async () => VIEW),
    })
    const context: WorkflowContext = {
      runId: 'wf-resume',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      generationModelId: 'backup-model',
      data: {},
      cancelled: false,
    }
    const selection: WorkflowMainGenerationSelection = {
      operation: 'chapter-blueprint-directory',
      promptKeys: [],
      skillStages: [],
      output: 'structured-data',
      resumeHandle: HANDLE,
    }
    const runtime = await createWorkflowMainGenerationRuntime({ context, callbacks: CALLBACKS, selection }, main.value)
    await runtime.advance({
      operation: 'chapter-blueprint-directory',
      promptKeys: [],
      skillStages: [],
      output: 'structured-data',
    })
    await runtime.close()

    expect(context.generationModelId).toBe('planner-model')
    expect(useWorkflowStore.getState().activeRuns.find(run => run.id === 'wf-resume')?.generationModelId).toBe('planner-model')
    expect(main.begin.mock.calls.map(([, request]) => request.modelId)).toEqual(['planner-model'])
  })

  it('resolveDirectoryContinuation 从恢复稿续写时沿用中断运行的临时模型；原模型已删除时回退', async () => {
    mocks.invokeWithProjectSession.mockResolvedValue({
      modelId: 'backup-model',
      authorInputs: [{ id: 'directory:pacing-guidance', text: '快节奏' }],
      planningContinuation: { sourceHandle: HANDLE, remainingRange: { from: 4, to: 5 }, targetUnits: 600, state: 'ready' },
    })
    const inherited = await resolveDirectoryContinuation({ mode: 'append', restartFrom: HANDLE }, SESSION, 'zh-CN')
    expect(inherited.generationModelId).toBe('backup-model')

    useLLMStore.setState({
      models: [
        { id: 'default-model', name: 'Default', purposes: ['generation'] },
        { id: 'planner-model', name: 'Planner', purposes: ['generation'] },
      ] as never,
    })
    const fallenBack = await resolveDirectoryContinuation({ mode: 'append', restartFrom: HANDLE }, SESSION, 'zh-CN')
    expect(fallenBack.generationModelId).toBeUndefined()
  })

  it('resolveDirectoryContinuation 重复点击已续接的恢复稿时沿用 nextHandle 的原模型以保持幂等', async () => {
    const nextHandle = { ...HANDLE, rootActionId: 'root-2', runId: 'run-2' }
    mocks.invokeWithProjectSession.mockImplementation(async (_session: unknown, _channel: string, req: { handle: typeof HANDLE }) => (
      req.handle.runId === 'run-2'
        ? { modelId: 'deleted-continued-model', authorInputs: [{ id: 'directory:pacing-guidance', text: '' }] }
        : { modelId: 'backup-model', authorInputs: [], planningContinuation: { sourceHandle: HANDLE, nextHandle, state: 'continued' } }
    ))
    const repeated = await resolveDirectoryContinuation({ mode: 'append', restartFrom: HANDLE }, SESSION, 'zh-CN')
    expect(repeated.generationModelId).toBe('deleted-continued-model')
  })
})
