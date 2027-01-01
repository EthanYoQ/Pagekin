import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import '../../../index.css'
import '../../../styles/paper-ink/index.css'
import '../../stage/stage.css'
import type { ModelProfile, ProjectData } from '../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../shared/project-session-context'
import { useCharacterStore } from '../../../stores/character-store'
import { useLayoutStore } from '../../../stores/layout-store'
import { useLLMStore } from '../../../stores/llm-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useStageStore } from '../../../stores/navigation/stage-store'
import { useWorkflowStore, type WorkflowDefinition } from '../../../stores/workflow-store'
import ArchitectureConfirmDialog from '../ArchitectureConfirmDialog'
import { RunModelField } from '../RunModelField'
import ArchitectureGenerateDialog from '../../stage/architecture/ArchitectureGenerateDialog'
import StageArchitecture from '../../stage/architecture/StageArchitecture'
import GenerateBlueprintsDialog from '../../stage/blueprint/GenerateBlueprintsDialog'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NO_OUTLINE = { synopsis: '', totalChapters: 12, writingLanguage: 'zh-CN' as const }
const SESSION = { projectId: 'model-pick', leaseId: 'lease-model-pick', projectPath: 'C:\\novels\\model-pick' }

const DEFAULT_MODEL: ModelProfile = {
  id: 'default-model',
  name: '默认模型',
  provider: 'openai',
  protocol: 'openai',
  apiKey: 'sk-default',
  baseUrl: 'https://example.invalid/v1',
  modelName: 'gpt-default',
  purposes: ['generation'],
  temperature: 0.7,
  maxTokens: 4096,
}

const PLANNER_MODEL: ModelProfile = {
  id: 'planner-model',
  name: '规划专用模型',
  provider: 'openai',
  protocol: 'openai',
  apiKey: 'sk-planner',
  baseUrl: 'https://example.invalid/v1',
  modelName: 'gpt-planner',
  purposes: ['generation'],
  temperature: 0.7,
  maxTokens: 4096,
}

const BACKUP_MODEL: ModelProfile = {
  id: 'backup-model',
  name: '备用强模型',
  provider: 'openai',
  protocol: 'openai',
  apiKey: 'sk-backup',
  baseUrl: 'https://example.invalid/v1',
  modelName: 'gpt-backup',
  purposes: ['generation'],
  temperature: 0.7,
  maxTokens: 4096,
}

const EMBEDDER_MODEL: ModelProfile = {
  id: 'embedder-model',
  name: '向量检索模型',
  provider: 'openai',
  protocol: 'openai',
  apiKey: 'sk-embed',
  baseUrl: 'https://example.invalid/v1',
  modelName: 'text-embedding-3',
  purposes: ['embedding'],
  temperature: 0,
  maxTokens: 1024,
}

const PROJECT: ProjectData = {
  id: SESSION.projectId,
  sessionLease: SESSION.leaseId,
  name: '灯塔长夜',
  path: SESSION.projectPath,
  novelConfig: {
    genre: '悬疑',
    subGenre: '',
    targetAudience: '全龄',
    totalChapters: 12,
    wordsPerChapter: 3000,
    plotStructure: 'three_act',
    narrativePOV: 'third_limited',
    coreOutline: '旧港灯塔的守塔人在风暴前夕收到三十年前的值班日志。',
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
const originalLayout = useLayoutStore.getState()
const originalProject = useProjectStore.getState()
const originalStage = useStageStore.getState()
const originalWorkflow = useWorkflowStore.getState()
const originalCharacter = useCharacterStore.getState()

let root: Root
let container: HTMLDivElement
let invoke: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>>
let directoryProgress: unknown[]

function seedModels(overrides: Partial<ReturnType<typeof useLLMStore.getState>> = {}) {
  useLLMStore.setState({
    loaded: true,
    models: [DEFAULT_MODEL, PLANNER_MODEL, BACKUP_MODEL, EMBEDDER_MODEL],
    defaultModelId: DEFAULT_MODEL.id,
    stageModelIds: { planning: PLANNER_MODEL.id },
    ...overrides,
  })
}

beforeEach(() => {
  directoryProgress = []
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: PROJECT })
  setActiveProjectSessionContext(SESSION)
  useLayoutStore.setState({ settingsOpen: false, settingsSection: 'llm', addModelRequested: false })
  useWorkflowStore.setState({ activeRuns: [], history: [], globalLogs: [], waitingRuns: {} })
  seedModels()

  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)

  invoke = vi.fn(async (channel: string) => {
    if (channel === 'config:get') return { outlineTargetUnits: 600, blueprintTargetUnits: 600 }
    if (channel === 'config:set') return { success: true }
    if (channel === 'generation:list-directory-progress') return { progress: directoryProgress, diagnostics: [] }
    if (channel === 'db:blueprint-character-sync-list-pending') return []
    if (channel === 'db:blueprint-get-all') return []
    if (channel === 'db:project-core-get') return { premise: '', worldbuilding: '', synopsis: '', totalChapters: 12, writingLanguage: 'zh-CN' }
    if (channel === 'fs:read-json') return { success: false, error: 'not found' }
    if (channel === 'db:character-roster-read') return { schemaVersion: 1, revision: 1, migrationState: 'ready', status: 'empty', entries: [], renderedMarkdown: '', projectionHash: 'p', factHash: 'f' }
    if (channel === 'generation:list') return []
    if (channel === 'generation:read-context') return null
    if (channel === 'generation:read-visible-composition') return null
    if (channel === 'db:draft-authority-sequence') {
      return {
        status: 'empty',
        lastChapterNumber: 0,
        nextChapterNumber: 1,
        gaps: [],
        duplicateChapterNumbers: [],
        authorityFingerprint: 'a'.repeat(64),
      }
    }
    return { success: true }
  })

  Object.defineProperty(window, 'aiNovelAPI', {
    configurable: true,
    value: {
      invoke,
      on: vi.fn(() => () => {}),
      once: vi.fn(),
      send: vi.fn(),
      setZoomLevel: vi.fn(),
      setZoomFactor: vi.fn(),
      getZoomLevel: vi.fn(() => 0),
    },
  })
})

afterEach(async () => {
  for (const close of document.querySelectorAll<HTMLButtonElement>('.pi-toast button[aria-label="关闭通知"]')) {
    await act(async () => close.click())
  }
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)) })
  await act(async () => root.unmount())
  container.remove()
  setActiveProjectSessionContext(null)
  useLLMStore.setState(originalLLM, true)
  useLocaleStore.setState(originalLocale, true)
  useLayoutStore.setState(originalLayout, true)
  useProjectStore.setState(originalProject, true)
  useStageStore.setState(originalStage, true)
  useWorkflowStore.setState(originalWorkflow, true)
  useCharacterStore.setState(originalCharacter, true)
  Reflect.deleteProperty(window, 'aiNovelAPI')
})

const ONLY_PREMISE_PENDING = { premise: false, characters: true, worldbuilding: true, synopsis: true }

describe('生成故事架构与 AI 生成蓝图弹窗的单次临时换模型（#1635）', () => {
  it('ArchitectureGenerateDialog 默认选中 planning 分工模型，临时换备用模型仅作用于本次运行且不改全局配置', async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()
    await act(async () => root.render(
      <ArchitectureGenerateDialog
        isOpen
        onClose={onClose}
        archStatus={ONLY_PREMISE_PENDING}
        synopsisSource={NO_OUTLINE}
        initialSelectedSteps={['premise']}
        onConfirm={onConfirm}
      />,
    ))

    const select = page.getByLabelText(/本次模型/)
    await expect.element(select).toBeVisible()
    await expect.element(select).toHaveValue(PLANNER_MODEL.id)
    const options = [...(select.element() as HTMLSelectElement).options].map(option => option.textContent)
    expect(options).toEqual(['请选择 AI 模型', '默认模型（默认）', '规划专用模型', '备用强模型'])

    await act(async () => select.selectOptions(BACKUP_MODEL.id))
    await expect.element(select).toHaveValue(BACKUP_MODEL.id)
    expect(useLLMStore.getState().defaultModelId).toBe(DEFAULT_MODEL.id)
    expect(useLLMStore.getState().stageModelIds).toEqual({ planning: PLANNER_MODEL.id })

    await act(async () => page.getByRole('button', { name: '开始生成 1 项' }).click())
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledOnce())
    expect(onConfirm).toHaveBeenCalledWith(['premise'], {}, undefined, undefined, BACKUP_MODEL.id)
    expect(useLLMStore.getState().defaultModelId).toBe(DEFAULT_MODEL.id)
    expect(useLLMStore.getState().stageModelIds).toEqual({ planning: PLANNER_MODEL.id })
    expect(invoke.mock.calls.some(([channel]) => channel.startsWith('llm:set-'))).toBe(false)

    await act(async () => root.render(
      <ArchitectureGenerateDialog
        isOpen={false}
        onClose={onClose}
        archStatus={ONLY_PREMISE_PENDING}
        synopsisSource={NO_OUTLINE}
        initialSelectedSteps={['premise']}
        onConfirm={onConfirm}
      />,
    ))
    await act(async () => root.render(
      <ArchitectureGenerateDialog
        isOpen
        onClose={onClose}
        archStatus={ONLY_PREMISE_PENDING}
        synopsisSource={NO_OUTLINE}
        initialSelectedSteps={['premise']}
        onConfirm={onConfirm}
      />,
    ))
    await expect.element(page.getByLabelText(/本次模型/)).toHaveValue(PLANNER_MODEL.id)
  })

  it('planning 分工未配置时回退全局默认生成模型，无生成模型时阻止启动并提供去设置入口', async () => {
    seedModels({ stageModelIds: {} })
    await act(async () => root.render(
      <ArchitectureGenerateDialog
        isOpen
        onClose={vi.fn()}
        archStatus={ONLY_PREMISE_PENDING}
        synopsisSource={NO_OUTLINE}
        initialSelectedSteps={['premise']}
        onConfirm={vi.fn().mockResolvedValue(undefined)}
      />,
    ))
    await expect.element(page.getByLabelText(/本次模型/)).toHaveValue(DEFAULT_MODEL.id)

    const onClose = vi.fn()
    seedModels({ models: [EMBEDDER_MODEL], defaultModelId: null, stageModelIds: {} })
    await act(async () => root.render(
      <ArchitectureGenerateDialog
        isOpen
        onClose={onClose}
        archStatus={ONLY_PREMISE_PENDING}
        synopsisSource={NO_OUTLINE}
        initialSelectedSteps={['premise']}
        onConfirm={vi.fn().mockResolvedValue(undefined)}
      />,
    ))
    await expect.element(page.getByRole('button', { name: '开始生成 1 项' })).toBeDisabled()
    await expect.element(page.getByRole('alert')).toBeVisible()
    await act(async () => page.getByRole('button', { name: '去设置' }).click())
    expect(onClose).toHaveBeenCalledOnce()
    expect(useLayoutStore.getState().settingsOpen).toBe(true)
    expect(useLayoutStore.getState().settingsSection).toBe('llm')
    expect(useLayoutStore.getState().addModelRequested).toBe(true)
  })

  it('弹窗打开期间所选备用模型被删除时立即提示不可用并禁止启动，改选其他模型后恢复', async () => {
    await act(async () => root.render(
      <ArchitectureGenerateDialog
        isOpen
        onClose={vi.fn()}
        archStatus={ONLY_PREMISE_PENDING}
        synopsisSource={NO_OUTLINE}
        initialSelectedSteps={['premise']}
        onConfirm={vi.fn().mockResolvedValue(undefined)}
      />,
    ))
    await act(async () => page.getByLabelText(/本次模型/).selectOptions(BACKUP_MODEL.id))
    await act(async () => {
      useLLMStore.setState({ models: [DEFAULT_MODEL, PLANNER_MODEL] })
    })
    await expect.element(page.getByRole('button', { name: '开始生成 1 项' })).toBeDisabled()
    await expect.element(page.getByRole('alert')).toBeVisible()
    await act(async () => page.getByLabelText(/本次模型/).selectOptions(DEFAULT_MODEL.id))
    await expect.element(page.getByRole('button', { name: '开始生成 1 项' })).toBeEnabled()
  })

  it('StageArchitecture 端到端：从生成架构弹窗临时切备用模型后，工作流拿到备用模型且全局分工不变', async () => {
    const launched: WorkflowDefinition[] = []
    useWorkflowStore.setState({
      startWorkflow: vi.fn(async (definition: WorkflowDefinition) => {
        launched.push(definition)
        useWorkflowStore.setState({
          activeRuns: [{
            id: definition.runId!,
            type: definition.type,
            title: definition.title,
            projectPath: definition.projectPath,
            projectSession: definition.projectSession,
            status: 'running',
            currentStepIndex: 0,
            createdAt: new Date().toISOString(),
            writingLanguage: 'zh-CN',
            uiLocale: 'zh-CN',
            generationModelId: definition.generationModelId,
            steps: [],
          }],
        })
        return definition.runId!
      }),
    })
    useCharacterStore.setState({ dataProjectKey: PROJECT.path, loadingProjectKey: null, characters: [], lastError: null })

    await act(async () => root.render(<StageArchitecture projectKey={PROJECT.path} />))
    await vi.waitFor(() => expect(container.querySelector('.arch-page[data-loading]')).toBeNull())
    await act(async () => page.getByRole('button', { name: 'AI 生成架构' }).click())

    const select = page.getByLabelText(/本次模型/)
    await expect.element(select).toHaveValue(PLANNER_MODEL.id)
    await act(async () => select.selectOptions(BACKUP_MODEL.id))
    await act(async () => page.getByRole('button', { name: /开始生成/ }).click())

    await vi.waitFor(() => expect(launched).toHaveLength(1))
    expect(launched[0]?.generationModelId).toBe(BACKUP_MODEL.id)
    expect(useLLMStore.getState().stageModelIds).toEqual({ planning: PLANNER_MODEL.id })
    expect(useLLMStore.getState().defaultModelId).toBe(DEFAULT_MODEL.id)
  })

  it('ArchitectureConfirmDialog 也默认选中 planning 分工模型并支持临时切模型', async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined)
    await act(async () => root.render(
      <ArchitectureConfirmDialog
        isOpen
        onClose={vi.fn()}
        archStatus={ONLY_PREMISE_PENDING}
        synopsisSource={NO_OUTLINE}
        initialSelectedSteps={['premise']}
        onConfirm={onConfirm}
      />,
    ))

    const select = page.getByLabelText(/本次模型/)
    await expect.element(select).toHaveValue(PLANNER_MODEL.id)
    await act(async () => select.selectOptions(BACKUP_MODEL.id))
    await act(async () => page.getByRole('button', { name: /确认生成/ }).click())

    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledOnce())
    expect(onConfirm).toHaveBeenCalledWith(['premise'], {}, undefined, undefined, BACKUP_MODEL.id)
    expect(useLLMStore.getState().stageModelIds).toEqual({ planning: PLANNER_MODEL.id })
  })

  it('GenerateBlueprintsDialog 默认选中 planning 分工模型，临时切备用模型仅用于本次，重开恢复且不改全局配置', async () => {
    const onConfirm = vi.fn().mockResolvedValue(true)
    const onClose = vi.fn()
    await act(async () => root.render(
      <GenerateBlueprintsDialog isOpen onClose={onClose} existingCount={0} onConfirm={onConfirm} />,
    ))

    const select = page.getByLabelText(/本次模型/)
    await expect.element(select).toBeVisible()
    await expect.element(select).toHaveValue(PLANNER_MODEL.id)
    const options = [...(select.element() as HTMLSelectElement).options].map(option => option.textContent)
    expect(options).toEqual(['请选择 AI 模型', '默认模型（默认）', '规划专用模型', '备用强模型'])

    await act(async () => select.selectOptions(BACKUP_MODEL.id))
    await act(async () => page.getByRole('button', { name: '开始生成' }).click())

    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledOnce())
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'full',
      startChapter: 1,
      count: 5,
      generationModelId: BACKUP_MODEL.id,
    }))
    expect(useLLMStore.getState().defaultModelId).toBe(DEFAULT_MODEL.id)
    expect(useLLMStore.getState().stageModelIds).toEqual({ planning: PLANNER_MODEL.id })
    expect(invoke.mock.calls.some(([channel]) => channel.startsWith('llm:set-'))).toBe(false)

    await act(async () => root.render(
      <GenerateBlueprintsDialog isOpen={false} onClose={onClose} existingCount={0} onConfirm={onConfirm} />,
    ))
    await act(async () => root.render(
      <GenerateBlueprintsDialog isOpen onClose={onClose} existingCount={0} onConfirm={onConfirm} />,
    ))
    await expect.element(page.getByLabelText(/本次模型/)).toHaveValue(PLANNER_MODEL.id)
  })

  it('GenerateBlueprintsDialog 首次续接未完成蓝图进度时携带所选模型且受模型校验保护，已有 continuationHandle 时不传模型也不被禁用', async () => {
    const handle = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-bp', runId: 'run-bp' }
    const continuationHandle = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-bp', runId: 'run-bp-child' }
    directoryProgress = [
      {
        operationId: 'terminal-bp',
        payloadHash: 'a'.repeat(64),
        sourceHandle: handle,
        requestedRange: { startChapter: 1, endChapter: 10 },
        committedRange: { startChapter: 1, endChapter: 6 },
        remainingRange: { startChapter: 7, endChapter: 10 },
      },
      {
        operationId: 'resumed-bp',
        payloadHash: 'b'.repeat(64),
        sourceHandle: { ...handle, rootActionId: 'root-bp-2', runId: 'run-bp-2' },
        continuationHandle,
        requestedRange: { startChapter: 11, endChapter: 16 },
        committedRange: { startChapter: 11, endChapter: 12 },
        remainingRange: { startChapter: 13, endChapter: 16 },
      },
    ]
    const onConfirm = vi.fn().mockResolvedValue(true)
    await act(async () => root.render(
      <GenerateBlueprintsDialog isOpen onClose={vi.fn()} existingCount={6} onConfirm={onConfirm} />,
    ))
    await expect.element(page.getByRole('button', { name: '继续第 7～10 章' })).toBeVisible()
    await expect.element(page.getByRole('button', { name: '继续第 13～16 章' })).toBeVisible()
    await expect.element(page.getByText(/按下方「本次模型」接着生成/)).toBeVisible()
    await expect.element(page.getByText(/不受下方「本次模型」影响/)).toBeVisible()

    await act(async () => page.getByLabelText(/本次模型/).selectOptions(BACKUP_MODEL.id))
    await act(async () => page.getByRole('button', { name: '继续第 7～10 章' }).click())
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1))
    expect(onConfirm).toHaveBeenNthCalledWith(1, {
      mode: 'append',
      continueDirectoryOperationId: 'terminal-bp',
      generationModelId: BACKUP_MODEL.id,
    })

    await act(async () => page.getByRole('button', { name: '继续第 13～16 章' }).click())
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2))
    expect(onConfirm).toHaveBeenNthCalledWith(2, {
      mode: 'append',
      continueDirectoryOperationId: 'resumed-bp',
    })
    expect('generationModelId' in onConfirm.mock.calls[1][0]).toBe(false)

    seedModels({ models: [], defaultModelId: null, stageModelIds: {} })
    await act(async () => root.render(
      <GenerateBlueprintsDialog isOpen onClose={vi.fn()} existingCount={6} onConfirm={onConfirm} />,
    ))
    await expect.element(page.getByRole('button', { name: '开始生成' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '继续第 7～10 章' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '继续第 13～16 章' })).toBeEnabled()
    await expect.element(page.getByRole('alert')).toBeVisible()

    await act(async () => page.getByRole('button', { name: '继续第 13～16 章' }).click())
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(3))
    expect(onConfirm).toHaveBeenNthCalledWith(3, {
      mode: 'append',
      continueDirectoryOperationId: 'resumed-bp',
    })
    expect('generationModelId' in onConfirm.mock.calls[2][0]).toBe(false)
  })

  it('GenerateBlueprintsDialog 提交流程等待慢权威 IPC 期间立即禁用模型下拉与主按钮，异常与校验早退均恢复可操作', async () => {
    let pendingAuthority: {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
    } | null = null
    let holdNextAuthority = false
    let authorityReads = 0
    const baseInvoke = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:draft-authority-sequence') {
        authorityReads += 1
        if (holdNextAuthority) {
          holdNextAuthority = false
          return new Promise((resolve, reject) => {
            pendingAuthority = { resolve, reject }
          })
        }
      }
      return baseInvoke(channel, ...args)
    })

    const onConfirm = vi.fn().mockResolvedValue(true)
    const onClose = vi.fn()
    await act(async () => root.render(
      <GenerateBlueprintsDialog isOpen onClose={onClose} existingCount={0} onConfirm={onConfirm} />,
    ))
    await expect.element(page.getByRole('button', { name: '开始生成' })).toBeEnabled()
    await act(async () => page.getByLabelText(/本次模型/).selectOptions(BACKUP_MODEL.id))

    holdNextAuthority = true
    const readsBeforeClick = authorityReads
    const confirmClick = act(async () => {
      await page.getByRole('button', { name: '开始生成' }).click()
    })
    await vi.waitFor(() => expect(authorityReads).toBe(readsBeforeClick + 1))

    await expect.element(page.getByLabelText(/本次模型/)).toBeDisabled()
    const startingButton = page.getByRole('button', { name: '启动中…' })
    await expect.element(startingButton).toBeDisabled()
    await expect.element(startingButton).toHaveAttribute('aria-busy', 'true')
    await expect.element(page.getByRole('button', { name: '取消' })).toBeDisabled()
    expect(onConfirm).not.toHaveBeenCalled()

    await act(async () => {
      pendingAuthority!.resolve({
        status: 'empty',
        lastChapterNumber: 0,
        nextChapterNumber: 1,
        gaps: [],
        duplicateChapterNumbers: [],
        authorityFingerprint: 'a'.repeat(64),
      })
    })
    await confirmClick
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledOnce())
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({
      generationModelId: BACKUP_MODEL.id,
    }))
    expect(onClose).toHaveBeenCalledOnce()

    onConfirm.mockClear()
    await act(async () => root.render(
      <GenerateBlueprintsDialog isOpen={false} onClose={onClose} existingCount={0} onConfirm={onConfirm} />,
    ))
    await act(async () => root.render(
      <GenerateBlueprintsDialog isOpen onClose={onClose} existingCount={0} onConfirm={onConfirm} />,
    ))
    await expect.element(page.getByRole('button', { name: '开始生成' })).toBeEnabled()
    await act(async () => page.getByRole('spinbutton', { name: '本次蓝图章数' }).fill('200'))

    holdNextAuthority = true
    const readsBeforeInvalidClick = authorityReads
    const invalidClick = act(async () => {
      await page.getByRole('button', { name: '开始生成' }).click()
    })
    await vi.waitFor(() => expect(authorityReads).toBe(readsBeforeInvalidClick + 1))
    await expect.element(page.getByLabelText(/本次模型/)).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '启动中…' })).toBeDisabled()

    await act(async () => {
      pendingAuthority!.resolve({
        status: 'empty',
        lastChapterNumber: 0,
        nextChapterNumber: 1,
        gaps: [],
        duplicateChapterNumbers: [],
        authorityFingerprint: 'a'.repeat(64),
      })
    })
    await invalidClick
    await expect.element(page.getByRole('button', { name: '开始生成' })).toBeEnabled()
    await expect.element(page.getByLabelText(/本次模型/)).toBeEnabled()
    await expect.element(page.getByRole('alert')).toBeVisible()
    expect(onConfirm).not.toHaveBeenCalled()

    holdNextAuthority = true
    const readsBeforeFailClick = authorityReads
    const failClick = act(async () => {
      await page.getByRole('button', { name: '开始生成' }).click()
    })
    await vi.waitFor(() => expect(authorityReads).toBe(readsBeforeFailClick + 1))
    await expect.element(page.getByLabelText(/本次模型/)).toBeDisabled()
    await act(async () => {
      pendingAuthority!.reject(new Error('authority read failed'))
    })
    await failClick
    await expect.element(page.getByLabelText(/本次模型/)).toBeEnabled()
    await expect.element(page.getByRole('button', { name: '取消' })).toBeEnabled()
    await expect.element(page.getByRole('button', { name: '开始生成' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '开始生成' })).not.toHaveAttribute('aria-busy')
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it.each([
    ['models 为空', []],
    ['loadModels 先返回导致 models 非空', [DEFAULT_MODEL, PLANNER_MODEL, BACKUP_MODEL, EMBEDDER_MODEL]],
  ] as const)('useLLMStore 未初始化完成（%s）时禁用三个弹窗的新提交，保留 continuationHandle 续接，并在 loaded 就绪后自动选中规划模型', async (_caseLabel, preloadedModels) => {
    useLLMStore.setState({ loaded: false, models: [...preloadedModels], defaultModelId: null, stageModelIds: {} })
    const onArchConfirm = vi.fn().mockResolvedValue(undefined)
    await act(async () => root.render(
      <ArchitectureGenerateDialog
        isOpen
        onClose={vi.fn()}
        archStatus={ONLY_PREMISE_PENDING}
        synopsisSource={NO_OUTLINE}
        initialSelectedSteps={['premise']}
        onConfirm={onArchConfirm}
      />,
    ))
    await expect.element(page.getByLabelText(/本次模型/)).toBeDisabled()
    await expect.element(page.getByLabelText(/本次模型/)).toHaveValue('')
    await expect.element(page.getByRole('button', { name: '开始生成 1 项' })).toBeDisabled()
    await expect.element(page.getByRole('alert')).toBeVisible()
    await expect.element(page.getByRole('button', { name: '去设置' })).toBeVisible()
    expect(onArchConfirm).not.toHaveBeenCalled()

    await act(async () => root.render(
      <ArchitectureConfirmDialog
        isOpen
        onClose={vi.fn()}
        archStatus={ONLY_PREMISE_PENDING}
        synopsisSource={NO_OUTLINE}
        initialSelectedSteps={['premise']}
        onConfirm={onArchConfirm}
      />,
    ))
    await expect.element(page.getByLabelText(/本次模型/)).toBeDisabled()
    await expect.element(page.getByLabelText(/本次模型/)).toHaveValue('')
    await expect.element(page.getByRole('button', { name: /确认生成/ })).toBeDisabled()
    await expect.element(page.getByRole('alert')).toBeVisible()

    const handle = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-uninit', runId: 'run-uninit' }
    const continuationHandle = { ...handle, runId: 'run-uninit-child' }
    directoryProgress = [
      {
        operationId: 'terminal-uninit',
        payloadHash: 'a'.repeat(64),
        sourceHandle: handle,
        requestedRange: { startChapter: 1, endChapter: 10 },
        committedRange: { startChapter: 1, endChapter: 6 },
        remainingRange: { startChapter: 7, endChapter: 10 },
      },
      {
        operationId: 'resumed-uninit',
        payloadHash: 'b'.repeat(64),
        sourceHandle: { ...handle, rootActionId: 'root-uninit-2', runId: 'run-uninit-2' },
        continuationHandle,
        requestedRange: { startChapter: 11, endChapter: 16 },
        committedRange: { startChapter: 11, endChapter: 12 },
        remainingRange: { startChapter: 13, endChapter: 16 },
      },
    ]
    const onBlueprintConfirm = vi.fn().mockResolvedValue(true)
    await act(async () => root.render(
      <GenerateBlueprintsDialog isOpen onClose={vi.fn()} existingCount={6} onConfirm={onBlueprintConfirm} />,
    ))
    await expect.element(page.getByLabelText(/本次模型/)).toBeDisabled()
    await expect.element(page.getByLabelText(/本次模型/)).toHaveValue('')
    await expect.element(page.getByRole('button', { name: '开始生成' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '继续第 7～10 章' })).toBeDisabled()
    await expect.element(page.getByRole('button', { name: '继续第 13～16 章' })).toBeEnabled()
    await expect.element(page.getByRole('alert')).toBeVisible()

    await act(async () => page.getByRole('button', { name: '继续第 13～16 章' }).click())
    await vi.waitFor(() => expect(onBlueprintConfirm).toHaveBeenCalledOnce())
    expect(onBlueprintConfirm).toHaveBeenCalledWith({
      mode: 'append',
      continueDirectoryOperationId: 'resumed-uninit',
    })
    expect('generationModelId' in onBlueprintConfirm.mock.calls[0][0]).toBe(false)

    await act(async () => {
      seedModels()
    })
    await expect.element(page.getByLabelText(/本次模型/)).toBeEnabled()
    await expect.element(page.getByLabelText(/本次模型/)).toHaveValue(PLANNER_MODEL.id)
    await expect.element(page.getByRole('button', { name: '开始生成' })).toBeEnabled()
    await expect.element(page.getByRole('button', { name: '继续第 7～10 章' })).toBeEnabled()
    expect(document.querySelector('[role="alert"]')).toBeNull()

    await act(async () => page.getByRole('button', { name: '开始生成' }).click())
    await vi.waitFor(() => expect(onBlueprintConfirm).toHaveBeenCalledTimes(2))
    expect(onBlueprintConfirm).toHaveBeenNthCalledWith(2, expect.objectContaining({
      generationModelId: PLANNER_MODEL.id,
    }))
  })

  it('提交流程等待慢权威 IPC 期间 useLLMStore.loaded 回落为 false 时，resolveForSubmit 拒绝误提交', async () => {
    let pendingAuthority: { resolve: (value: unknown) => void } | null = null
    let holdNextAuthority = false
    let authorityReads = 0
    const baseInvoke = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:draft-authority-sequence') {
        authorityReads += 1
        if (holdNextAuthority) {
          holdNextAuthority = false
          return new Promise(resolve => { pendingAuthority = { resolve } })
        }
      }
      return baseInvoke(channel, ...args)
    })

    const onConfirm = vi.fn().mockResolvedValue(true)
    await act(async () => root.render(
      <GenerateBlueprintsDialog isOpen onClose={vi.fn()} existingCount={0} onConfirm={onConfirm} />,
    ))
    await expect.element(page.getByRole('button', { name: '开始生成' })).toBeEnabled()

    holdNextAuthority = true
    const readsBeforeClick = authorityReads
    const click = act(async () => {
      await page.getByRole('button', { name: '开始生成' }).click()
    })
    await vi.waitFor(() => expect(authorityReads).toBe(readsBeforeClick + 1))

    await act(async () => {
      useLLMStore.setState({ loaded: false })
      pendingAuthority!.resolve({
        status: 'empty',
        lastChapterNumber: 0,
        nextChapterNumber: 1,
        gaps: [],
        duplicateChapterNumbers: [],
        authorityFingerprint: 'a'.repeat(64),
      })
    })
    await click
    expect(onConfirm).not.toHaveBeenCalled()
    await expect.element(page.getByRole('alert').first()).toBeVisible()
  })

  it('RunModelField 在禁用态下同时禁用无模型时的去设置按钮', async () => {
    const onOpenSettings = vi.fn()
    await act(async () => root.render(
      <RunModelField
        generationModels={[]}
        defaultModelId={null}
        selectedModelId={null}
        error="请先配置模型"
        disabled
        onSelect={vi.fn()}
        onOpenSettings={onOpenSettings}
      />,
    ))
    await expect.element(page.getByRole('button', { name: '去设置' })).toBeDisabled()
    expect(onOpenSettings).not.toHaveBeenCalled()
  })

  it.each([
    ['en-US', 'Model for this run This run only'],
    ['ja-JP', '今回使うモデル 今回のみ'],
  ] as const)('%s 界面下架构与蓝图弹窗模型标签本地化正确', async (interfaceLocale, labelText) => {
    useLocaleStore.setState({ interfaceLocale, locale: 'en-US' })
    await act(async () => root.render(
      <ArchitectureGenerateDialog
        isOpen
        onClose={vi.fn()}
        archStatus={{}}
        synopsisSource={NO_OUTLINE}
        initialSelectedSteps={['premise']}
        onConfirm={vi.fn().mockResolvedValue(undefined)}
      />,
    ))
    const archLabel = document.querySelector('[role="dialog"] .pi-field label')?.textContent?.replace(/\s+/g, ' ').trim()
    expect(archLabel).toBe(labelText)

    await act(async () => root.render(
      <GenerateBlueprintsDialog isOpen onClose={vi.fn()} existingCount={0} onConfirm={vi.fn().mockResolvedValue(true)} />,
    ))
    const bpLabel = [...document.querySelectorAll('[role="dialog"] .pi-field label')]
      .map(node => node.textContent?.replace(/\s+/g, ' ').trim())
    expect(bpLabel).toContain(labelText)
  })
})
