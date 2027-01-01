import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureArtifact } from '../../../../test/helpers/generation-outcome'
import type { BlueprintRangeCommitReceipt, BlueprintRangeCommitRequest } from '../../../../electron/repositories/blueprint-repository'
import type { ImportGenerationContext, ImportGenerationSlot, PriorImportBlueprintSummary } from '../../../shared/import-generation'
import type { ModelProfile, ProjectSessionContext } from '../../../shared/ipc-channels'
import { useLLMStore } from '../../../stores/llm-store'
import { useProjectStore } from '../../../stores/project-store'
import type { StepCallbacks, WorkflowContext } from '../../../stores/workflow-store'
import { shown } from '../../../i18n/__tests__/shown-locale'
import {
  mergePriorBlueprints,
  planImportBlueprintBatches,
} from '../blueprint-inference-task'
import { InferBlueprintsPerChapterCommand } from '../commands/import-novel.command'
import {
  useFakeModelStream,
  workflowRuntimeDependencies,
  type FakeGenerateStream,
} from '../commands/__tests__/workflow-generation-runtime.fixture'
import type { GenerationAttemptReceipt, GenerationTask } from '../../generation/generation-harness'

const originalProject = useProjectStore.getState().currentProject
const originalLLM = useLLMStore.getState()
const originalGenerateStream = useFakeModelStream.getState().generateStream

const SESSION: ProjectSessionContext = {
  projectId: 'proj-1651-pr2',
  leaseId: 'lease-1651-pr2',
  projectPath: 'C:/import-1651-pr2',
}

function makeModel(overrides: Partial<ModelProfile> & { id: string; name: string }): ModelProfile {
  return {
    provider: 'openai',
    protocol: 'openai',
    modelName: overrides.id,
    apiKey: 'sk-test',
    baseUrl: 'https://api.example.com/v1',
    temperature: 0.7,
    maxTokens: 4096,
    purposes: ['generation'],
    capabilities: {
      contextWindowTokens: 16_384,
      maxOutputTokens: 4096,
      reasoning: false,
      structuredOutput: true,
      usage: true,
    },
    ...overrides,
  }
}

function makeFrozenContext(
  slot: ImportGenerationSlot,
  chapters: Array<{ number: number; title: string; content: string }>,
  options?: {
    priorBlueprints?: PriorImportBlueprintSummary[]
    coreOutline?: string
    templateContent?: string
  },
): ImportGenerationContext {
  return {
    slot,
    manifestFingerprint: 'a'.repeat(64),
    totalChapters: chapters.length,
    totalWords: chapters.reduce((sum, chapter) => sum + chapter.content.length, 0),
    core: {
      projectName: '前导预算测试书',
      writingLanguage: 'zh-CN',
      creativeStrategy: 'auto',
      narrativeThreadDormantChapterThreshold: 5,
      genre: '悬疑',
      subGenre: '',
      targetAudience: '',
      totalChapters: chapters.length,
      wordsPerChapter: 2000,
      plotStructure: 'three_act',
      narrativePov: 'third_limited',
      writingStyle: '',
      referenceWorks: '',
      globalGuidance: '',
      goldenFinger: '',
      coreOutline: options?.coreOutline ?? '',
      worldSetting: '',
      protagonistProfile: '',
      premise: '',
      worldbuilding: '',
      charactersArch: '',
      synopsis: '',
      characterStates: '',
    },
    prompts: {
      infer_single_chapter_blueprint: {
        key: 'infer_single_chapter_blueprint',
        writingLanguage: 'zh-CN',
        name: '单章蓝图',
        description: '',
        variables: {},
        content: options?.templateContent ?? '{{novel_config_summary}}\n{{chapter_content}}',
        systemRole: '结构分析师',
      },
    },
    chapters: chapters.map(chapter => ({
      ...chapter,
      wordCount: chapter.content.length,
      contentFingerprint: String(chapter.number).repeat(64).slice(0, 64),
    })),
    ...(options?.priorBlueprints ? { priorBlueprints: options.priorBlueprints } : {}),
  }
}

function makeBlueprintJson(numbers: readonly number[], suffix = ''): string {
  return JSON.stringify({
    blueprints: numbers.map(chapterNumber => ({
      chapterNumber,
      title: `第${chapterNumber}章`,
      role: 'setup',
      purpose: `推进第${chapterNumber}章`,
      keyEvents: `第${chapterNumber}章新生成事件${suffix}`,
      characters: ['林岚'],
      relationships: [],
      suspenseHook: '悬念延续',
    })),
  })
}

function makeAttemptReceipt(ordinal: number, content: string, finishReason: 'stop' | 'length'): GenerationAttemptReceipt {
  return {
    purpose: 'import-chapter-blueprints',
    visibleArtifact: fixtureArtifact(ordinal + 1, content),
    model: {
      id: 'model-16k',
      configurationRevision: 'rev-1',
      endpointFingerprint: 'fp-1',
    },
    capabilities: {
      contextWindowTokens: 16_384,
      maxOutputTokens: 4096,
      reasoning: false,
      structuredOutput: true,
      usage: true,
      source: {
        contextWindowTokens: 'unknown',
        maxOutputTokens: 'user-operational-cap',
        featureFlags: 'unknown',
      },
    },
    budget: {
      attempt: ordinal + 1,
      maxAttempts: 8,
      requestedOutputTokens: 4096,
      cumulativeRequestedOutputTokens: (ordinal + 1) * 4096,
      maxRequestedOutputTokens: 100_000,
      maxRequestedOutputTokensPerAttempt: 4096,
      deadlineAt: 9_999_999_999_999,
    },
    finishReason,
  }
}

function makeCommitMock() {
  return vi.fn(async (request: BlueprintRangeCommitRequest) => ({
    operationId: request.operationId,
    idempotent: false,
    startChapter: request.startChapter,
    endChapter: request.endChapter,
    snapshot: request.blueprints.map(blueprint => ({ ...blueprint })),
    characterSyncOperation: { operationId: 'sync-pr2', status: 'already-satisfied' },
  }) as unknown as BlueprintRangeCommitReceipt)
}

function stubPromptIpc() {
  vi.stubGlobal('window', {
    aiNovelAPI: {
      invoke: vi.fn((channel: string, ...args: unknown[]) => Promise.resolve(
        channel === 'prompt:load-global' ? { templates: [], diagnostics: [] }
          : channel === 'fs:check-exists' && String(args[0]).endsWith('/.ai-novel/prompts') ? false
            : channel === 'db:blueprint-character-sync-get'
              ? {
                  operationId: 'sync-pr2',
                  status: 'completed',
                  completionReceipt: {
                    blueprintCommitOperationId: 'op-pr2',
                    operationId: 'sync-pr2',
                    status: 'already-satisfied',
                  },
                }
              : undefined,
      )),
      on: vi.fn(),
      once: vi.fn(),
      send: vi.fn(),
      setZoomLevel: vi.fn(),
      setZoomFactor: vi.fn(),
      getZoomLevel: vi.fn(),
    },
  })
}

const callbacks: StepCallbacks = {
  log: vi.fn(),
  setProgress: vi.fn(),
  appendText: vi.fn(),
}

beforeEach(() => {
  vi.clearAllMocks()
  useProjectStore.setState({
    currentProject: {
      id: SESSION.projectId,
      sessionLease: SESSION.leaseId,
      name: '前导预算测试书',
      path: SESSION.projectPath,
      novelConfig: {
        genre: '悬疑',
        subGenre: '',
        targetAudience: '',
        totalChapters: 9,
        wordsPerChapter: 2000,
        plotStructure: 'three_act',
        narrativePOV: 'third_limited',
        coreOutline: '',
        worldSetting: '',
        goldenFinger: '',
        protagonistProfile: '',
        globalGuidance: '',
      },
      characterStates: '',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  })
  useLLMStore.setState({
    models: [makeModel({ id: 'model-16k', name: 'Plan 16K' })],
    defaultModelId: 'model-16k',
    stageModelIds: { planning: 'model-16k' },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useProjectStore.setState({ currentProject: originalProject })
  useLLMStore.setState(originalLLM, true)
  useFakeModelStream.setState({ generateStream: originalGenerateStream })
})

describe('#1651 PR-2 prior blueprints & budget estimator integration', () => {
  it('merges, deduplicates with validatedPrefix precedence, filters future chapters, and sorts prior blueprints ascending', () => {
    const merged = mergePriorBlueprints(
      [
        { chapterNumber: 5, title: '旧5', keyEvents: '旧5事件' },
        { chapterNumber: 3, title: '旧3', keyEvents: '旧3事件' },
        { chapterNumber: 7, title: '未来7', keyEvents: '不应保留' },
      ],
      [
        { chapterNumber: 5, title: '新5', keyEvents: '新5覆盖事件' },
        { chapterNumber: 6, title: '新6', keyEvents: '新6事件' },
      ],
      7,
    )
    expect(merged).toEqual([
      { chapterNumber: 3, title: '旧3', keyEvents: '旧3事件' },
      { chapterNumber: 5, title: '新5', keyEvents: '新5覆盖事件' },
      { chapterNumber: 6, title: '新6', keyEvents: '新6事件' },
    ])
  })

  it('shrinks import blueprint batch size and flags oversized chapters when configSummary, priorBlueprints, template, or planningSkillContent consume the context window', () => {
    const chapters = [
      { number: 6, content: '章节正文内容。'.repeat(320) },
      { number: 7, content: '章节正文内容。'.repeat(320) },
      { number: 8, content: '章节正文内容。'.repeat(320) },
    ]
    const bare = planImportBlueprintBatches(chapters, 'model-16k')
    expect(bare.oversizedChapters).toEqual([])
    expect(bare.batches.map(batch => batch.map(item => item.number))).toEqual([[6, 7, 8]])

    const heavyPrior: PriorImportBlueprintSummary[] = [1, 2, 3, 4, 5].map(number => ({
      chapterNumber: number,
      title: `前章${number}`,
      keyEvents: '历史蓝图核心剧情脉络与伏笔。'.repeat(25),
    }))
    const withBudget = planImportBlueprintBatches(chapters, 'model-16k', {
      configSummary: '设定大纲与人物世界观。'.repeat(320),
      savedBlueprints: heavyPrior,
      planningSkillContent: '规划技巧细则。'.repeat(320),
      templateContent: '{{novel_config_summary}}\n{{chapter_content}}',
      systemRole: '结构分析师',
      writingLanguage: 'zh-CN',
    })
    expect(withBudget.oversizedChapters).toEqual([])
    expect(withBudget.batches.map(batch => batch.map(item => item.number))).toEqual([[6], [7], [8]])

    const overflowed = planImportBlueprintBatches(chapters, 'model-16k', {
      configSummary: '超大设定说明。'.repeat(2000),
      savedBlueprints: heavyPrior,
      planningSkillContent: '超大规划技能。'.repeat(500),
      templateContent: '{{novel_config_summary}}\n{{chapter_content}}',
      writingLanguage: 'zh-CN',
    })
    expect(overflowed.oversizedChapters.map(item => item.number)).toEqual([6, 7, 8])
  })

  it('injects frozen priorBlueprints merged with validatedPrefix into both buildTask and buildCompactSingleTask and sizes batches with frozen prompt overhead', async () => {
    stubPromptIpc()
    const slot: ImportGenerationSlot = {
      runId: 'run-pr2-main',
      stage: 'blueprints',
      batchId: 'chapters:7-8:77777777,88888888',
    }
    const frozenPrior: PriorImportBlueprintSummary[] = [2, 3, 4, 5, 6].map(number => ({
      chapterNumber: number,
      title: `前导${number}`,
      keyEvents: `冻结前导第${number}章事件`,
    }))
    const frozen = makeFrozenContext(
      slot,
      [
        { number: 7, title: '第七章', content: '第七章正文内容。'.repeat(320) },
        { number: 8, title: '第八章', content: '第八章正文内容。'.repeat(320) },
      ],
      {
        priorBlueprints: frozenPrior,
        coreOutline: '全书主线设定与核心冲突。'.repeat(340),
      },
    )

    const observedPrompts: string[] = []
    let callCount = 0
    const runtimeDeps = {
      createRuntime: vi.fn(async (_options, main) => {
        main!.context.data.importGenerationContext = frozen
        main!.context.generationModelId = 'model-16k'
        return {
          mainOwned: false,
          close: vi.fn(async () => {}),
          execute: async <T>(operation: (input: { session: { complete: (task: GenerationTask) => Promise<unknown> } }) => Promise<T>) => operation({
            session: {
              complete: async (task: GenerationTask) => {
                callCount += 1
                const userPrompt = task.messages.find(message => message.role === 'user')?.content ?? ''
                observedPrompts.push(userPrompt)
                if (callCount === 1) {
                  const content = makeBlueprintJson([7])
                  return { status: 'completed' as const, content, finishReason: 'stop' as const, receipt: makeAttemptReceipt(0, content, 'stop') }
                }
                if (callCount === 2) {
                  return { status: 'incomplete' as const, content: '{"blueprints":[', finishReason: 'length' as const, receipt: makeAttemptReceipt(1, '{"blueprints":[', 'length') }
                }
                const content = makeBlueprintJson([8], '精简版')
                return { status: 'completed' as const, content, finishReason: 'stop' as const, receipt: makeAttemptReceipt(2, content, 'stop') }
              },
            },
          }),
        }
      }),
    }

    const commit = makeCommitMock()
    const planningContent = '规划方法细则。'.repeat(280)
    const context: WorkflowContext = {
      runId: 'wf-pr2-main',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      writingSkills: {
        planning: {
          skillId: 'project:outline-skill',
          name: '大纲规划',
          stage: 'planning',
          source: 'project',
          writingLanguage: 'zh-CN',
          content: planningContent,
          utf8Bytes: Buffer.byteLength(planningContent, 'utf8'),
        },
      },
      generationModelId: 'model-16k',
      cancelled: false,
      data: {
        importRunPurpose: 'author-manuscript',
        importGenerationSlot: slot,
        importRunExecution: { owner: 'importer-pr2', epoch: 1 },
      },
    }

    await new InferBlueprintsPerChapterCommand(runtimeDeps as never, commit).execute({
      step: {},
      context,
      callbacks,
    })

    expect(observedPrompts).toHaveLength(3)
    for (const number of [2, 3, 4, 5, 6]) {
      expect(observedPrompts[0]).toContain(`冻结前导第${number}章事件`)
    }
    expect(observedPrompts[0]).not.toContain('第7章新生成事件')

    for (const number of [2, 3, 4, 5, 6]) {
      expect(observedPrompts[1]).toContain(`冻结前导第${number}章事件`)
    }
    expect(observedPrompts[1]).toContain('第7章新生成事件')
    expect(observedPrompts[1]!.indexOf('冻结前导第6章事件')).toBeLessThan(
      observedPrompts[1]!.indexOf('第7章新生成事件'),
    )

    expect(observedPrompts[2]).toContain('精简输出要求')
    for (const number of [2, 3, 4, 5, 6]) {
      expect(observedPrompts[2]).toContain(`冻结前导第${number}章事件`)
    }
    expect(observedPrompts[2]).toContain('第7章新生成事件')
    expect(commit).toHaveBeenCalledTimes(1)
  })

  it('falls back safely to context.data.priorBlueprints in non-main mode and rejects genuinely oversized chapters during precheck', async () => {
    stubPromptIpc()
    const observed: string[] = []
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
        observed.push(messages.find(message => message.role === 'user')?.content ?? '')
        streamCallbacks.onDone?.(makeBlueprintJson([4]), undefined, 'stop')
        return 'fallback-prior-stream'
      }),
    })

    const commit = makeCommitMock()
    const context: WorkflowContext = {
      runId: 'wf-pr2-fallback',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      writingSkills: {},
      generationModelId: 'model-16k',
      cancelled: false,
      data: {
        novelConfigSummary: '类型: 悬疑',
        priorBlueprints: [
          { chapterNumber: 3, title: '第三章', keyEvents: '回退路径前导第3章事件' },
          { chapterNumber: 4, title: '第四章旧', keyEvents: '同章不应注入前导' },
        ],
        chapters: [{ number: 4, title: '第四章', content: '第四章正常正文。', wordCount: 8 }],
      },
    }

    await new InferBlueprintsPerChapterCommand(workflowRuntimeDependencies, commit).execute({
      step: {},
      context,
      callbacks,
    })

    expect(observed).toHaveLength(1)
    expect(observed[0]).toContain('回退路径前导第3章事件')
    expect(observed[0]).not.toContain('同章不应注入前导')

    const oversizedContext: WorkflowContext = {
      ...context,
      data: {
        novelConfigSummary: '超大设定内容。'.repeat(3000),
        chapters: [{ number: 4, title: '第四章', content: '第四章正常正文。', wordCount: 8 }],
      },
    }
    await expect(
      new InferBlueprintsPerChapterCommand(workflowRuntimeDependencies, commit).execute({
        step: {},
        context: oversizedContext,
        callbacks,
      }),
    ).rejects.toThrow(/第 4 章超模型上限/u)
  })
})
