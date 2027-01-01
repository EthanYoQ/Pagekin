import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { shown } from '../../../i18n/__tests__/shown-locale'
import { useLLMStore } from '../../../stores/llm-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import type { StepCallbacks, WorkflowContext } from '../../../stores/workflow-store'
import type { BlueprintData } from '../../../../electron/repositories/blueprint-repository'
import { createFinalizedBlueprintInferenceWorkflow } from '../finalized-blueprint-inference-workflow'

const { executeBatchMock, mockInvokeWithSession } = vi.hoisted(() => ({
  executeBatchMock: vi.fn(),
  mockInvokeWithSession: vi.fn(),
}))

vi.mock('../../ipc-client', () => ({
  ipc: {
    invoke: vi.fn(),
    invokeWithProjectSession: mockInvokeWithSession,
  },
}))

vi.mock('../commands/infer-finalized-blueprints.command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../commands/infer-finalized-blueprints.command')>()
  return {
    ...actual,
    InferFinalizedBlueprintsCommand: class {
      constructor(
        _deps?: unknown,
        _commit?: unknown,
        private readonly batchInput?: import('../commands/infer-finalized-blueprints.command').FinalizedBlueprintBatchInput,
      ) {}
      async execute(params: { context: WorkflowContext; callbacks: StepCallbacks }) {
        return executeBatchMock({ ...params, batchInput: this.batchInput })
      }
    },
  }
})

const PROJECT_PATH = 'C:\\tmp\\b18-bpinf-wf'
const PROJECT_SESSION = Object.freeze({
  projectId: 'project-wf-1',
  leaseId: 'lease-wf-1',
  projectPath: PROJECT_PATH,
})

const callbacks: StepCallbacks = {
  log: vi.fn(),
  setProgress: vi.fn(),
  appendText: vi.fn(),
}

const originalModels = useLLMStore.getState().models
const originalDefaultModelId = useLLMStore.getState().defaultModelId
const originalStageModelIds = useLLMStore.getState().stageModelIds
const originalLocale = useLocaleStore.getState().locale
const originalInterfaceLocale = useLocaleStore.getState().interfaceLocale
const originalProject = useProjectStore.getState().currentProject

function savedBlueprint(chapterNumber: number): BlueprintData {
  return {
    chapterNumber,
    title: `已存第${chapterNumber}章`,
    role: '推进',
    purpose: `第${chapterNumber}章目的`,
    keyEvents: `第${chapterNumber}章事件`,
    characters: ['沈砚'],
    suspenseHook: `第${chapterNumber}章钩子`,
    userGuidance: '',
    notes: '',
    notesUpdatedAt: '',
  }
}

function createRunContext(): WorkflowContext {
  return {
    runId: 'wf-bpinf-run-1',
    projectPath: PROJECT_PATH,
    projectSession: PROJECT_SESSION,
    writingLanguage: 'zh-CN',
    uiLocale: 'zh-CN',
    interfaceLocale: shown('zh-CN'),
    writingSkills: {},
    data: {},
    cancelled: false,
  }
}

describe('createFinalizedBlueprintInferenceWorkflow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
    useLLMStore.setState({
      models: [
        {
          id: 'plan-128k',
          name: 'Plan 128K',
          provider: 'openai',
          protocol: 'openai',
          apiKey: 'k',
          baseUrl: 'https://api.openai.com/v1',
          modelName: 'plan-128k',
          capabilities: { contextWindowTokens: 131_072, maxOutputTokens: 16_384, reasoning: false, structuredOutput: true, usage: true },
          capabilitySources: { contextWindowTokens: 'manual' },
          maxTokens: 16_384,
          temperature: 0.3,
          purposes: ['generation'],
        },
      ],
      defaultModelId: 'plan-128k',
      stageModelIds: { planning: 'plan-128k' },
    })
    useProjectStore.setState({
      currentProject: {
        id: PROJECT_SESSION.projectId,
        sessionLease: PROJECT_SESSION.leaseId,
        name: '雾港档案',
        path: PROJECT_PATH,
        characterStates: '',
        createdAt: '2026-12-24T00:00:00Z',
        updatedAt: '2026-12-24T00:00:00Z',
        novelConfig: {
          genre: '悬疑',
          subGenre: '',
          targetAudience: '',
          totalChapters: 25,
          wordsPerChapter: 3000,
          plotStructure: 'three_act',
          narrativePOV: 'third_limited',
          goldenFinger: '',
          writingStyle: '',
          globalGuidance: '',
          coreOutline: '',
          worldSetting: '',
          protagonistProfile: '',
        },
      },
    })
  })

  afterEach(() => {
    useLLMStore.setState({
      models: originalModels,
      defaultModelId: originalDefaultModelId,
      stageModelIds: originalStageModelIds,
    })
    useLocaleStore.setState({ interfaceLocale: originalInterfaceLocale, locale: originalLocale })
    useProjectStore.setState({ currentProject: originalProject })
  })

  it('loads prior saved blueprints before each batch (chapters 1..19 existing for chapter 20, and non-contiguous missing 2, 5, 9)', async () => {
    const dbBlueprints = new Map<number, BlueprintData>(
      [1, 3, 4, 6, 7, 8].map(n => [n, savedBlueprint(n)]),
    )
    const missingRows = () =>
      [2, 5, 9]
        .filter(n => !dbBlueprints.has(n))
        .map(chapterNumber => ({
          draftId: 100 + chapterNumber,
          chapterNumber,
          title: `第${chapterNumber}章真名`,
          wordCount: 500,
          contentBytes: 1500,
          contentHash: String(chapterNumber).repeat(64),
        }))

    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'db:project-core-get') {
        return {
          genre: '悬疑',
          premise: '雾港钟楼的秘密在潮汐之夜揭开。',
          worldbuilding: '海雾笼罩的近代孤岛港口。',
          charactersArch: '沈砚：守钟人传人。',
          synopsis: '第 1-10 章大纲。',
          coreOutline: '',
          worldSetting: '',
          protagonistProfile: '',
        }
      }
      if (channel === 'db:finalized-chapters-without-blueprint') {
        return missingRows()
      }
      if (channel === 'db:blueprint-get-all') {
        return [...dbBlueprints.values()].sort((a, b) => a.chapterNumber - b.chapterNumber)
      }
      if (channel === 'db:draft-list-all') {
        return [1, 2, 3, 4, 5, 6, 7, 8, 9].map(chapterNumber => ({
          id: 100 + chapterNumber,
          chapterNumber,
          chapterTitle: `第${chapterNumber}章真名`,
          version: 1,
          status: 'finalized',
        }))
      }
      if (channel === 'db:draft-get-full') {
        const draftId = args[0] as number
        const chapterNumber = draftId - 100
        return {
          id: draftId,
          chapterNumber,
          chapterTitle: `第${chapterNumber}章真名`,
          version: 1,
          status: 'finalized',
          content: `第 ${chapterNumber} 章完整定稿正文。`,
          wordCount: 500,
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    const observedBatches: Array<{ chapters: number[]; priorChapters: number[] }> = []
    executeBatchMock.mockImplementation(async ({
      context,
      batchInput,
    }: {
      context: WorkflowContext
      batchInput?: import('../commands/infer-finalized-blueprints.command').FinalizedBlueprintBatchInput
    }) => {
      const batchChapters = (batchInput?.chapters ?? []).map(c => c.number)
      const priorChapters = (batchInput?.existingBlueprints ?? []).map(b => b.chapterNumber)
      observedBatches.push({ chapters: batchChapters, priorChapters })
      context.mainGenerationRootHandle = {
        projectId: PROJECT_SESSION.projectId,
        epoch: PROJECT_SESSION.leaseId,
        rootActionId: `root-${batchChapters.join('-')}`,
        runId: `run-${batchChapters.join('-')}`,
      }
      for (const n of batchChapters) {
        dbBlueprints.set(n, savedBlueprint(n))
      }
      return {
        chapterNumbers: batchChapters,
        characterSyncInput: batchChapters.map(n => savedBlueprint(n)),
      }
    })

    const definition = createFinalizedBlueprintInferenceWorkflow(PROJECT_PATH, PROJECT_SESSION, 'zh-CN')
    const context = createRunContext()
    await definition.steps[0]!.executor(
      { id: 'step-1', name: definition.steps[0]!.name, status: 'running', logs: [] },
      context,
      callbacks,
    )

    expect(observedBatches).toEqual([
      { chapters: [2], priorChapters: [1] },
      { chapters: [5], priorChapters: [1, 2, 3, 4] },
      { chapters: [9], priorChapters: [1, 2, 3, 4, 5, 6, 7, 8] },
    ])

    dbBlueprints.clear()
    for (let n = 1; n <= 19; n += 1) dbBlueprints.set(n, savedBlueprint(n))
    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string) => {
      if (channel === 'db:project-core-get') {
        return { genre: '悬疑', premise: '雾港钟楼的秘密' }
      }
      if (channel === 'db:finalized-chapters-without-blueprint') {
        return dbBlueprints.has(20)
          ? []
          : [{
              draftId: 120,
              chapterNumber: 20,
              title: '终章回响',
              wordCount: 800,
              contentBytes: 2400,
              contentHash: '9'.repeat(64),
            }]
      }
      if (channel === 'db:blueprint-get-all') {
        return [...dbBlueprints.values()].sort((a, b) => a.chapterNumber - b.chapterNumber)
      }
      if (channel === 'db:draft-list-all') {
        return Array.from({ length: 20 }, (_, i) => ({
          id: 101 + i,
          chapterNumber: i + 1,
          chapterTitle: i + 1 === 20 ? '终章回响' : `第${i + 1}章`,
          version: 1,
          status: 'finalized',
        }))
      }
      if (channel === 'db:draft-get-full') {
        return {
          id: 120,
          chapterNumber: 20,
          chapterTitle: '终章回响',
          version: 1,
          status: 'finalized',
          content: '第二十章完整正文。',
          wordCount: 800,
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    observedBatches.length = 0
    await definition.steps[0]!.executor(
      { id: 'step-2', name: definition.steps[0]!.name, status: 'running', logs: [] },
      createRunContext(),
      callbacks,
    )
    expect(observedBatches).toEqual([
      {
        chapters: [20],
        priorChapters: Array.from({ length: 19 }, (_, index) => index + 1),
      },
    ])
  })

  it('deduplicates historical finalized drafts of the same chapter so refinalization does not falsely mark titles as repeated', async () => {
    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string) => {
      if (channel === 'db:project-core-get') {
        return { genre: '悬疑', coreOutline: '核心大纲已填写' }
      }
      if (channel === 'db:finalized-chapters-without-blueprint') {
        return [
          {
            draftId: 12,
            chapterNumber: 1,
            title: '雾夜钟声',
            wordCount: 600,
            contentBytes: 1800,
            contentHash: '1'.repeat(64),
          },
        ]
      }
      if (channel === 'db:blueprint-get-all') return []
      if (channel === 'db:draft-list-all') {
        return [
          { id: 11, chapterNumber: 1, chapterTitle: '雾夜钟声', version: 1, status: 'finalized' },
          { id: 12, chapterNumber: 1, chapterTitle: '雾夜钟声', version: 2, status: 'finalized' },
        ]
      }
      if (channel === 'db:draft-get-full') {
        return {
          id: 12,
          chapterNumber: 1,
          chapterTitle: '雾夜钟声',
          version: 2,
          status: 'finalized',
          content: '第一章重定稿后的最新完整正文。',
          wordCount: 600,
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    let capturedRepeatFlag: unknown
    executeBatchMock.mockImplementation(async ({
      batchInput,
    }: {
      batchInput?: import('../commands/infer-finalized-blueprints.command').FinalizedBlueprintBatchInput
    }) => {
      capturedRepeatFlag = batchInput?.finalizedBlueprintTitlesRepeat === true
      return { chapterNumbers: [1], characterSyncInput: [] }
    })

    const definition = createFinalizedBlueprintInferenceWorkflow(PROJECT_PATH, PROJECT_SESSION, 'zh-CN')
    await definition.steps[0]!.executor(
      { id: 'step-1', name: definition.steps[0]!.name, status: 'running', logs: [] },
      createRunContext(),
      callbacks,
    )

    expect(capturedRepeatFlag).toBe(false)
  })

  it('marks titles as repeated when two distinct finalized chapters share the same title, and supports mid-run cancellation + resumption', async () => {
    const saved = new Set<number>()
    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'db:project-core-get') {
        return { genre: '悬疑', premise: '雾港钟楼谜案' }
      }
      if (channel === 'db:finalized-chapters-without-blueprint') {
        return [1, 2, 3, 4]
          .filter(chapterNumber => !saved.has(chapterNumber))
          .map(chapterNumber => ({
            draftId: 300 + chapterNumber,
            chapterNumber,
            title: '未命名章节',
            wordCount: 500,
            contentBytes: 1500,
            contentHash: String(chapterNumber).repeat(64),
          }))
      }
      if (channel === 'db:blueprint-get-all') {
        return [...saved].sort((a, b) => a - b).map(n => savedBlueprint(n))
      }
      if (channel === 'db:draft-list-all') {
        return [1, 2, 3, 4].map(chapterNumber => ({
          id: 300 + chapterNumber,
          chapterNumber,
          chapterTitle: '未命名章节',
          version: 1,
          status: 'finalized',
        }))
      }
      if (channel === 'db:draft-get-full') {
        const draftId = args[0] as number
        const chapterNumber = draftId - 300
        return {
          id: draftId,
          chapterNumber,
          chapterTitle: '未命名章节',
          version: 1,
          status: 'finalized',
          content: `第 ${chapterNumber} 章正文`,
          wordCount: 500,
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    const batchesRun: number[][] = []
    let observedRepeat = false
    const firstRunContext = createRunContext()
    executeBatchMock.mockImplementation(async ({
      batchInput,
    }: {
      batchInput?: import('../commands/infer-finalized-blueprints.command').FinalizedBlueprintBatchInput
    }) => {
      observedRepeat = batchInput?.finalizedBlueprintTitlesRepeat === true
      const nums = (batchInput?.chapters ?? []).map(c => c.number)
      batchesRun.push(nums)
      for (const n of nums) saved.add(n)
      firstRunContext.cancelled = true
      return {
        chapterNumbers: nums,
        characterSyncInput: nums.map(n => savedBlueprint(n)),
      }
    })

    const definition = createFinalizedBlueprintInferenceWorkflow(PROJECT_PATH, PROJECT_SESSION, 'zh-CN')
    await expect(
      definition.steps[0]!.executor(
        { id: 'step-1', name: definition.steps[0]!.name, status: 'running', logs: [] },
        firstRunContext,
        callbacks,
      ),
    ).rejects.toThrow(/取消/)

    expect(observedRepeat).toBe(true)
    expect(batchesRun).toEqual([[1, 2, 3]])
    expect([...saved]).toEqual([1, 2, 3])

    executeBatchMock.mockImplementation(async ({
      batchInput,
    }: {
      batchInput?: import('../commands/infer-finalized-blueprints.command').FinalizedBlueprintBatchInput
    }) => {
      const nums = (batchInput?.chapters ?? []).map(c => c.number)
      batchesRun.push(nums)
      for (const n of nums) saved.add(n)
      return {
        chapterNumbers: nums,
        characterSyncInput: nums.map(n => savedBlueprint(n)),
      }
    })

    const resumeResult = await definition.steps[0]!.executor(
      { id: 'step-2', name: definition.steps[0]!.name, status: 'running', logs: [] },
      createRunContext(),
      callbacks,
    )
    expect(resumeResult).toBe('已补齐 1 章蓝图')
    expect(batchesRun).toEqual([[1, 2, 3], [4]])
  })

  it.each([
    ['all empty', '   '],
    ['default genre only without substantive setting/architecture fields', '悬疑'],
  ] as const)('rejects upfront before calling any command when project_core is %s', async (_label, genre) => {
    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string) => {
      if (channel === 'db:project-core-get') {
        return {
          genre,
          premise: '',
          worldbuilding: '',
          charactersArch: '',
          synopsis: '',
          coreOutline: '',
          worldSetting: '',
          protagonistProfile: '',
        }
      }
      if (channel === 'db:finalized-chapters-without-blueprint') {
        return [
          {
            draftId: 101,
            chapterNumber: 1,
            title: '第一章',
            wordCount: 500,
            contentBytes: 1500,
            contentHash: '1'.repeat(64),
          },
        ]
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    const definition = createFinalizedBlueprintInferenceWorkflow(PROJECT_PATH, PROJECT_SESSION, 'zh-CN')
    await expect(
      definition.steps[0]!.executor(
        { id: 'step-1', name: definition.steps[0]!.name, status: 'running', logs: [] },
        createRunContext(),
        callbacks,
      ),
    ).rejects.toThrow(/设定/)
    expect(executeBatchMock).not.toHaveBeenCalled()
  })

  it('re-reads db:project-core-get before each batch, avoids O(B*N) finalized-chapters-without-blueprint re-hashing, and stops if settings are cleared mid-run', async () => {
    const saved = new Set<number>([1, 3])
    let currentPremise = '第一批使用的初始前提'
    let missingQueryCount = 0

    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'db:project-core-get') {
        return { genre: '悬疑', premise: currentPremise }
      }
      if (channel === 'db:finalized-chapters-without-blueprint') {
        missingQueryCount += 1
        return [2, 4, 6].map(chapterNumber => ({
          draftId: 500 + chapterNumber,
          chapterNumber,
          title: `第${chapterNumber}章`,
          wordCount: 400,
          contentBytes: 1200,
          contentHash: String(chapterNumber).repeat(64),
        }))
      }
      if (channel === 'db:blueprint-get-all') {
        return [...saved].sort((a, b) => a - b).map(savedBlueprint)
      }
      if (channel === 'db:draft-list-all') {
        return [1, 2, 3, 4, 6].map(chapterNumber => ({
          id: 500 + chapterNumber,
          chapterNumber,
          chapterTitle: `第${chapterNumber}章`,
          version: 1,
          status: 'finalized',
        }))
      }
      if (channel === 'db:draft-get-full') {
        const draftId = args[0] as number
        const chapterNumber = draftId - 500
        return {
          id: draftId,
          chapterNumber,
          chapterTitle: `第${chapterNumber}章`,
          version: 1,
          status: 'finalized',
          content: `第${chapterNumber}章正文`,
          wordCount: 400,
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    const summariesSeen: string[] = []
    executeBatchMock.mockImplementation(async ({
      batchInput,
    }: {
      batchInput?: import('../commands/infer-finalized-blueprints.command').FinalizedBlueprintBatchInput
    }) => {
      summariesSeen.push(batchInput?.novelConfigSummary ?? '')
      const nums = (batchInput?.chapters ?? []).map(c => c.number)
      for (const n of nums) saved.add(n)
      if (nums[0] === 2) currentPremise = '作者在运行途中保存的新前提'
      if (nums[0] === 4) currentPremise = '   '
      return {
        chapterNumbers: nums,
        characterSyncInput: nums.map(savedBlueprint),
      }
    })

    const definition = createFinalizedBlueprintInferenceWorkflow(PROJECT_PATH, PROJECT_SESSION, 'zh-CN')
    await expect(
      definition.steps[0]!.executor(
        { id: 'step-1', name: definition.steps[0]!.name, status: 'running', logs: [] },
        createRunContext(),
        callbacks,
      ),
    ).rejects.toThrow(/设定/)

    expect(missingQueryCount).toBe(1)
    expect(summariesSeen).toHaveLength(2)
    expect(summariesSeen[0]).toContain('第一批使用的初始前提')
    expect(summariesSeen[1]).toContain('作者在运行途中保存的新前提')
  })

  it('keeps workflow run records in en-US while rendering author error notes in Japanese when interfaceLocale is ja-JP', async () => {
    useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: 'en-US' })
    const saved = new Set<number>()
    let draftStatus: 'finalized' | 'draft' = 'finalized'
    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string) => {
      if (channel === 'db:project-core-get') {
        return { genre: '悬疑', premise: '霧港時計塔の秘密' }
      }
      if (channel === 'db:finalized-chapters-without-blueprint') {
        return saved.has(2)
          ? []
          : [{
              draftId: 702,
              chapterNumber: 2,
              title: '潮風',
              wordCount: 500,
              contentBytes: 1500,
              contentHash: '2'.repeat(64),
            }]
      }
      if (channel === 'db:blueprint-get-all') return []
      if (channel === 'db:draft-list-all') {
        return [{ id: 702, chapterNumber: 2, chapterTitle: '潮風', version: 1, status: 'finalized' }]
      }
      if (channel === 'db:draft-get-full') {
        return {
          id: 702,
          chapterNumber: 2,
          chapterTitle: '潮風',
          version: 1,
          status: draftStatus,
          content: '第2章の本文。',
          wordCount: 500,
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })
    executeBatchMock.mockImplementation(async () => {
      saved.add(2)
      return { chapterNumbers: [2], characterSyncInput: [savedBlueprint(2)] }
    })

    const definition = createFinalizedBlueprintInferenceWorkflow(PROJECT_PATH, PROJECT_SESSION)
    expect(definition.title).toBe('Infer blueprints for finalized chapters without one')
    expect(definition.uiLocale).toBe('en-US')
    expect(definition.onComplete?.message).toBe('Missing blueprints for finalized chapters have been inferred.')

    const jaContext: WorkflowContext = {
      ...createRunContext(),
      uiLocale: 'en-US',
      interfaceLocale: shown('ja-JP'),
    }
    const result = await definition.steps[0]!.executor(
      { id: 'step-ja-1', name: definition.steps[0]!.name, status: 'running', logs: [] },
      jaContext,
      callbacks,
    )
    expect(callbacks.log).toHaveBeenCalledWith('Inferring missing blueprints for 1 finalized chapter across 1 batch...')
    expect(result).toBe('Inferred 1 missing chapter blueprint')

    const emptyResult = await definition.steps[0]!.executor(
      { id: 'step-ja-2', name: definition.steps[0]!.name, status: 'running', logs: [] },
      jaContext,
      callbacks,
    )
    expect(emptyResult).toBe('All finalized chapters already have blueprints')

    saved.clear()
    draftStatus = 'draft'
    await expect(
      definition.steps[0]!.executor(
        { id: 'step-ja-changed', name: definition.steps[0]!.name, status: 'running', logs: [] },
        jaContext,
        callbacks,
      ),
    ).rejects.toThrow('推定中に定稿章が変更されました。ダイアログを開き直してもう一度お試しください。')

    expect(() =>
      createFinalizedBlueprintInferenceWorkflow(PROJECT_PATH, {
        ...PROJECT_SESSION,
        leaseId: 'stale-lease',
      }),
    ).toThrow('作品が切り替わったため、ブループリントの推定を開始できませんでした。')
  })

  it('shrinks planned batches when project_core summary and frozen planning skill consume context budget', async () => {
    useLLMStore.setState({
      models: [
        {
          id: 'plan-16k',
          name: 'Plan 16K',
          provider: 'openai',
          protocol: 'openai',
          apiKey: 'k',
          baseUrl: 'https://api.openai.com/v1',
          modelName: 'plan-16k',
          capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
          capabilitySources: { contextWindowTokens: 'manual' },
          maxTokens: 4096,
          temperature: 0.3,
          purposes: ['generation'],
        },
      ],
      defaultModelId: 'plan-16k',
      stageModelIds: { planning: 'plan-16k' },
    })

    const bodyBytes = Buffer.byteLength('海雾漫过石堤。'.repeat(400), 'utf8')
    const saved = new Set<number>()
    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'db:project-core-get') {
        return {
          genre: '悬疑',
          premise: '详尽世界观与人物设定。'.repeat(300),
        }
      }
      if (channel === 'db:finalized-chapters-without-blueprint') {
        return [1, 2, 3].map(chapterNumber => ({
          draftId: 900 + chapterNumber,
          chapterNumber,
          title: `第${chapterNumber}章`,
          wordCount: 2800,
          contentBytes: bodyBytes,
          contentHash: String(chapterNumber).repeat(64),
        }))
      }
      if (channel === 'db:blueprint-get-all') {
        return [...saved].sort((a, b) => a - b).map(savedBlueprint)
      }
      if (channel === 'db:draft-list-all') {
        return [1, 2, 3].map(chapterNumber => ({
          id: 900 + chapterNumber,
          chapterNumber,
          chapterTitle: `第${chapterNumber}章`,
          version: 1,
          status: 'finalized',
        }))
      }
      if (channel === 'db:draft-get-full') {
        const draftId = args[0] as number
        const chapterNumber = draftId - 900
        return {
          id: draftId,
          chapterNumber,
          chapterTitle: `第${chapterNumber}章`,
          version: 1,
          status: 'finalized',
          content: '海雾漫过石堤。'.repeat(400),
          wordCount: 2800,
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    const observedBatches: number[][] = []
    executeBatchMock.mockImplementation(async ({
      batchInput,
    }: {
      batchInput?: import('../commands/infer-finalized-blueprints.command').FinalizedBlueprintBatchInput
    }) => {
      const nums = (batchInput?.chapters ?? []).map(c => c.number)
      observedBatches.push(nums)
      for (const n of nums) saved.add(n)
      return {
        chapterNumbers: nums,
        characterSyncInput: nums.map(savedBlueprint),
      }
    })

    const skillContent = '细密结构分析规则。'.repeat(500)
    const contextWithSkill: WorkflowContext = {
      ...createRunContext(),
      writingSkills: Object.freeze({
        planning: Object.freeze({
          skillId: 'user:dense-outline-skill',
          name: 'Dense Outline Skill',
          stage: 'planning',
          source: 'user',
          writingLanguage: 'zh-CN',
          content: skillContent,
          utf8Bytes: Buffer.byteLength(skillContent, 'utf8'),
        }),
      }),
    }

    const definition = createFinalizedBlueprintInferenceWorkflow(PROJECT_PATH, PROJECT_SESSION, 'zh-CN')
    await definition.steps[0]!.executor(
      { id: 'step-overhead', name: definition.steps[0]!.name, status: 'running', logs: [] },
      contextWithSkill,
      callbacks,
    )
    expect(observedBatches).toEqual([[1], [2], [3]])
  })

  it('does not charge Chapter 1 for lengthy later blueprints (50-59) and avoids redundant first-batch reads', async () => {
    useLLMStore.setState({
      models: [
        {
          id: 'plan-16k',
          name: 'Plan 16K',
          provider: 'openai',
          protocol: 'openai',
          apiKey: 'k',
          baseUrl: 'https://api.openai.com/v1',
          modelName: 'plan-16k',
          capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
          capabilitySources: { contextWindowTokens: 'manual' },
          maxTokens: 4096,
          temperature: 0.3,
          purposes: ['generation'],
        },
      ],
      defaultModelId: 'plan-16k',
      stageModelIds: { planning: 'plan-16k' },
    })

    const laterBlueprints = Array.from({ length: 10 }, (_, index) => ({
      ...savedBlueprint(50 + index),
      keyEvents: `第${50 + index}章超长后序蓝图摘要。`.repeat(150),
    }))
    const chapter1Body = '第一章正文内容。'.repeat(600)
    const chapter1Bytes = Buffer.byteLength(chapter1Body, 'utf8')
    let coreReadCount = 0
    let blueprintReadCount = 0

    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string) => {
      if (channel === 'db:project-core-get') {
        coreReadCount += 1
        return { genre: '悬疑', premise: '雾港钟楼的秘密。' }
      }
      if (channel === 'db:finalized-chapters-without-blueprint') {
        return [{
          draftId: 101,
          chapterNumber: 1,
          title: '第一章',
          wordCount: chapter1Body.length,
          contentBytes: chapter1Bytes,
          contentHash: '1'.repeat(64),
        }]
      }
      if (channel === 'db:blueprint-get-all') {
        blueprintReadCount += 1
        return laterBlueprints
      }
      if (channel === 'db:draft-list-all') {
        return [{ id: 101, chapterNumber: 1, chapterTitle: '第一章', version: 1, status: 'finalized' }]
      }
      if (channel === 'db:draft-get-full') {
        return {
          id: 101,
          chapterNumber: 1,
          chapterTitle: '第一章',
          version: 1,
          status: 'finalized',
          content: chapter1Body,
          wordCount: chapter1Body.length,
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    const observed: Array<{ chapters: number[]; priorChapters: number[] }> = []
    executeBatchMock.mockImplementation(async ({
      batchInput,
    }: {
      batchInput?: import('../commands/infer-finalized-blueprints.command').FinalizedBlueprintBatchInput
    }) => {
      const chapters = (batchInput?.chapters ?? []).map(c => c.number)
      const priorChapters = (batchInput?.existingBlueprints ?? []).map(b => b.chapterNumber)
      observed.push({ chapters, priorChapters })
      return { chapterNumbers: chapters, characterSyncInput: chapters.map(savedBlueprint) }
    })

    const definition = createFinalizedBlueprintInferenceWorkflow(PROJECT_PATH, PROJECT_SESSION, 'zh-CN')
    await definition.steps[0]!.executor(
      { id: 'step-later-bp', name: definition.steps[0]!.name, status: 'running', logs: [] },
      createRunContext(),
      callbacks,
    )

    expect(observed).toEqual([{ chapters: [1], priorChapters: [] }])
    expect(coreReadCount).toBe(1)
    expect(blueprintReadCount).toBe(1)
  })

  it('accounts for earlier missing chapters evicting old blueprints from the 10-slot rolling window before checking later chapters', async () => {
    useLLMStore.setState({
      models: [
        {
          id: 'plan-16k',
          name: 'Plan 16K',
          provider: 'openai',
          protocol: 'openai',
          apiKey: 'k',
          baseUrl: 'https://api.openai.com/v1',
          modelName: 'plan-16k',
          capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
          capabilitySources: { contextWindowTokens: 'manual' },
          maxTokens: 4096,
          temperature: 0.3,
          purposes: ['generation'],
        },
      ],
      defaultModelId: 'plan-16k',
      stageModelIds: { planning: 'plan-16k' },
    })

    const dbBlueprints = new Map<number, BlueprintData>()
    dbBlueprints.set(1, {
      ...savedBlueprint(1),
      keyEvents: '第一章极长前序蓝图摘要。'.repeat(650),
    })
    for (let n = 2; n <= 10; n += 1) {
      dbBlueprints.set(n, savedBlueprint(n))
    }

    const ch11Body = '第十一章短正文。'.repeat(120)
    const ch12Body = '第十二章较长正文内容。'.repeat(750)
    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'db:project-core-get') {
        return { genre: '悬疑', premise: '雾港钟楼的秘密。' }
      }
      if (channel === 'db:finalized-chapters-without-blueprint') {
        return [
          {
            draftId: 111,
            chapterNumber: 11,
            title: '第十一章',
            wordCount: ch11Body.length,
            contentBytes: Buffer.byteLength(ch11Body, 'utf8'),
            contentHash: '1'.repeat(64),
          },
          {
            draftId: 112,
            chapterNumber: 12,
            title: '第十二章',
            wordCount: ch12Body.length,
            contentBytes: Buffer.byteLength(ch12Body, 'utf8'),
            contentHash: '2'.repeat(64),
          },
        ]
      }
      if (channel === 'db:blueprint-get-all') {
        return [...dbBlueprints.values()].sort((left, right) => left.chapterNumber - right.chapterNumber)
      }
      if (channel === 'db:draft-list-all') {
        return Array.from({ length: 12 }, (_, index) => ({
          id: 101 + index,
          chapterNumber: index + 1,
          chapterTitle: `第${index + 1}章`,
          version: 1,
          status: 'finalized',
        }))
      }
      if (channel === 'db:draft-get-full') {
        const draftId = args[0] as number
        const chapterNumber = draftId - 100
        const content = chapterNumber === 11 ? ch11Body : ch12Body
        return {
          id: draftId,
          chapterNumber,
          chapterTitle: `第${chapterNumber}章`,
          version: 1,
          status: 'finalized',
          content,
          wordCount: content.length,
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    const observed: Array<{ chapters: number[]; priorTail: number[] }> = []
    executeBatchMock.mockImplementation(async ({
      batchInput,
    }: {
      batchInput?: import('../commands/infer-finalized-blueprints.command').FinalizedBlueprintBatchInput
    }) => {
      const chapters = (batchInput?.chapters ?? []).map(chapter => chapter.number)
      const priorTail = (batchInput?.existingBlueprints ?? []).slice(-10).map(bp => bp.chapterNumber)
      observed.push({ chapters, priorTail })
      for (const chapterNumber of chapters) {
        dbBlueprints.set(chapterNumber, savedBlueprint(chapterNumber))
      }
      return {
        chapterNumbers: chapters,
        characterSyncInput: chapters.map(savedBlueprint),
      }
    })

    const definition = createFinalizedBlueprintInferenceWorkflow(PROJECT_PATH, PROJECT_SESSION, 'zh-CN')
    await definition.steps[0]!.executor(
      { id: 'step-rolling-evict', name: definition.steps[0]!.name, status: 'running', logs: [] },
      createRunContext(),
      callbacks,
    )

    expect(observed).toEqual([
      { chapters: [11], priorTail: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
      { chapters: [12], priorTail: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
    ])
  })

  it('keeps older surviving saved blueprints (2-11) when an even earlier missing chapter (1) will not enter chapter 12 rolling window', async () => {
    useLLMStore.setState({
      models: [
        {
          id: 'plan-16k',
          name: 'Plan 16K',
          provider: 'openai',
          protocol: 'openai',
          apiKey: 'k',
          baseUrl: 'https://api.openai.com/v1',
          modelName: 'plan-16k',
          capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
          capabilitySources: { contextWindowTokens: 'manual' },
          maxTokens: 4096,
          temperature: 0.3,
          purposes: ['generation'],
        },
      ],
      defaultModelId: 'plan-16k',
      stageModelIds: { planning: 'plan-16k' },
    })

    const saved = [
      { ...savedBlueprint(2), keyEvents: '第二章极长前序蓝图摘要。'.repeat(650) },
      ...Array.from({ length: 9 }, (_, index) => savedBlueprint(3 + index)),
    ]
    const ch1Body = '第一章短正文。'.repeat(120)
    const ch12Body = '第十二章较长正文内容。'.repeat(750)
    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string) => {
      if (channel === 'db:project-core-get') {
        return { genre: '悬疑', premise: '雾港钟楼的秘密。' }
      }
      if (channel === 'db:finalized-chapters-without-blueprint') {
        return [
          {
            draftId: 101,
            chapterNumber: 1,
            title: '第一章',
            wordCount: ch1Body.length,
            contentBytes: Buffer.byteLength(ch1Body, 'utf8'),
            contentHash: '1'.repeat(64),
          },
          {
            draftId: 112,
            chapterNumber: 12,
            title: '第十二章',
            wordCount: ch12Body.length,
            contentBytes: Buffer.byteLength(ch12Body, 'utf8'),
            contentHash: '2'.repeat(64),
          },
        ]
      }
      if (channel === 'db:blueprint-get-all') return saved
      throw new Error(`unexpected channel ${channel}`)
    })

    const definition = createFinalizedBlueprintInferenceWorkflow(PROJECT_PATH, PROJECT_SESSION, 'zh-CN')
    await expect(
      definition.steps[0]!.executor(
        { id: 'step-keep-surviving', name: definition.steps[0]!.name, status: 'running', logs: [] },
        createRunContext(),
        callbacks,
      ),
    ).rejects.toThrow(/第 12 章.*设置 → AI 模型/)
    expect(executeBatchMock).not.toHaveBeenCalled()
  })

  it('shrinks initial batch size for low maxOutputTokens and default-reasoning models like Qwen/Qwen3.8-27B', async () => {
    const scenarios = [
      {
        label: '4K output model caps at 1 chapter per batch',
        model: {
          id: 'low-4k',
          name: 'Low 4K',
          provider: 'openai' as const,
          protocol: 'openai' as const,
          apiKey: 'k',
          baseUrl: 'https://api.openai.com/v1',
          modelName: 'gpt-4-turbo',
          maxTokens: 4_096,
          temperature: 0.3,
          purposes: ['generation'] as ['generation'],
        },
        expectedBatches: [[1], [2], [3]],
      },
      {
        label: 'Qwen/Qwen3.8-27B default reasoning (unsupported status) caps 16K output at 2 chapters per batch',
        model: {
          id: 'qwen-auto',
          name: 'Qwen 3.8 27B',
          provider: 'siliconflow' as const,
          protocol: 'openai' as const,
          apiKey: 'k',
          baseUrl: 'https://api.siliconflow.cn/v1',
          modelName: 'Qwen/Qwen3.8-27B',
          reasoningOverride: 'auto' as const,
          maxTokens: 16_384,
          temperature: 0.3,
          purposes: ['generation'] as ['generation'],
        },
        expectedBatches: [[1, 2], [3]],
      },
      {
        label: 'Qwen/Qwen3.8-27B with reasoningOverride off restores full 3 chapters per batch',
        model: {
          id: 'qwen-off',
          name: 'Qwen 3.8 27B Off',
          provider: 'siliconflow' as const,
          protocol: 'openai' as const,
          apiKey: 'k',
          baseUrl: 'https://api.siliconflow.cn/v1',
          modelName: 'Qwen/Qwen3.8-27B',
          reasoningOverride: 'off' as const,
          maxTokens: 16_384,
          temperature: 0.3,
          purposes: ['generation'] as ['generation'],
        },
        expectedBatches: [[1, 2, 3]],
      },
    ]

    for (const scenario of scenarios) {
      useLLMStore.setState({
        models: [scenario.model],
        defaultModelId: scenario.model.id,
        stageModelIds: { planning: scenario.model.id },
      })
      const saved = new Set<number>()
      mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string, ...args: unknown[]) => {
        if (channel === 'db:project-core-get') return { genre: '悬疑', premise: '雾港钟楼的秘密。' }
        if (channel === 'db:finalized-chapters-without-blueprint') {
          return [1, 2, 3].map(chapterNumber => ({
            draftId: 400 + chapterNumber,
            chapterNumber,
            title: `第${chapterNumber}章`,
            wordCount: 300,
            contentBytes: 900,
            contentHash: String(chapterNumber).repeat(64),
          }))
        }
        if (channel === 'db:blueprint-get-all') {
          return [...saved].sort((a, b) => a - b).map(savedBlueprint)
        }
        if (channel === 'db:draft-list-all') {
          return [1, 2, 3].map(chapterNumber => ({
            id: 400 + chapterNumber,
            chapterNumber,
            chapterTitle: `第${chapterNumber}章`,
            version: 1,
            status: 'finalized',
          }))
        }
        if (channel === 'db:draft-get-full') {
          const draftId = args[0] as number
          const chapterNumber = draftId - 400
          return {
            id: draftId,
            chapterNumber,
            chapterTitle: `第${chapterNumber}章`,
            version: 1,
            status: 'finalized',
            content: `第${chapterNumber}章短正文。`,
            wordCount: 300,
          }
        }
        throw new Error(`unexpected channel ${channel}`)
      })

      const observedBatches: number[][] = []
      executeBatchMock.mockImplementation(async ({
        batchInput,
      }: {
        batchInput?: import('../commands/infer-finalized-blueprints.command').FinalizedBlueprintBatchInput
      }) => {
        const nums = (batchInput?.chapters ?? []).map(chapter => chapter.number)
        observedBatches.push(nums)
        for (const num of nums) saved.add(num)
        return { chapterNumbers: nums, characterSyncInput: nums.map(savedBlueprint) }
      })

      const definition = createFinalizedBlueprintInferenceWorkflow(PROJECT_PATH, PROJECT_SESSION, 'zh-CN')
      await definition.steps[0]!.executor(
        { id: `step-${scenario.model.id}`, name: definition.steps[0]!.name, status: 'running', logs: [] },
        createRunContext(),
        callbacks,
      )

      expect(observedBatches, scenario.label).toEqual(scenario.expectedBatches)
    }
  })
})
