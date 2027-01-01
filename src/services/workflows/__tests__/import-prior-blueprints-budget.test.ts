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
  createBlueprintInferenceBudgetEstimator,
  ESTIMATED_PLANNED_PRIOR_BLUEPRINT_BYTES,
  mergePriorBlueprints,
  planImportBlueprintBatches,
  resolveBlueprintModelBatchProfile,
} from '../blueprint-inference-task'
import { IMPORT_PRIOR_BLUEPRINT_WINDOW } from '../../../shared/import-generation'
import { ImportRunOrchestrator, type ImportRunOrchestratorDependencies } from '../import-run-orchestrator'
import type { ImportRunChapterSnapshot, ImportRunEffectReceipt, ImportRunSnapshot, ImportRunStage } from '../../../shared/import-run'
import { InferBlueprintsPerChapterCommand } from '../commands/import-novel.command'
import {
  useFakeModelStream,
  workflowRuntimeDependencies,
  type FakeGenerateStream,
} from '../commands/__tests__/workflow-generation-runtime.fixture'
import type { GenerationAttemptReceipt, GenerationTask } from '../../generation/generation-harness'
import type { MainGenerationRunView } from '../../generation/generation-runtime'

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
    modelContextWindowTokens?: number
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
    ...(options?.modelContextWindowTokens !== undefined
      ? { modelContextWindowTokens: options.modelContextWindowTokens }
      : {}),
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
    const bare = planImportBlueprintBatches(chapters, 'model-16k', { maxOutputTokens: null })
    expect(bare.oversizedChapters).toEqual([])
    expect(bare.batches.map(batch => batch.map(item => item.number))).toEqual([[6, 7, 8]])

    const heavyPrior: PriorImportBlueprintSummary[] = [1, 2, 3, 4, 5].map(number => ({
      chapterNumber: number,
      title: `前章${number}`,
      keyEvents: '历史蓝图核心剧情脉络与伏笔。'.repeat(25),
    }))
    const withBudget = planImportBlueprintBatches(chapters, 'model-16k', {
      maxOutputTokens: null,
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
      maxOutputTokens: null,
      configSummary: '超大设定说明。'.repeat(2000),
      savedBlueprints: heavyPrior,
      planningSkillContent: '超大规划技能。'.repeat(500),
      templateContent: '{{novel_config_summary}}\n{{chapter_content}}',
      writingLanguage: 'zh-CN',
    })
    expect(overflowed.oversizedChapters.map(item => item.number)).toEqual([6, 7, 8])
  })

  it('reserves conservative summary bytes in forPlannedChapters for unsaved earlier planned chapters across zh-CN and en-US and honors maxPriorBlueprints and priorPlannedChapterNumbers', () => {
    for (const writingLanguage of ['zh-CN', 'en-US'] as const) {
      const perChapter = ESTIMATED_PLANNED_PRIOR_BLUEPRINT_BYTES[writingLanguage]
      const estimator = createBlueprintInferenceBudgetEstimator({
        configSummary: 'brief-config',
        maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
        templateContent: '{{novel_config_summary}}\n{{chapter_content}}',
        writingLanguage,
      })
      const base = estimator.extraPromptBytesForBatch(1)
      const planned = estimator.forPlannedChapters([1, 2, 3, 4, 5, 6, 7, 8])

      expect(planned(1)).toBe(base)
      expect(planned(2)).toBe(base + perChapter)
      expect(planned(3)).toBe(base + 2 * perChapter + 1)
      expect(planned(6)).toBe(base + 5 * perChapter + 4)
      expect(planned(8)).toBe(base + 5 * perChapter + 4)

      const omittedConfig = createBlueprintInferenceBudgetEstimator({
        configSummary: 'brief-config',
        maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
        templateContent: '{{chapter_content}}',
        writingLanguage,
      })
      expect(omittedConfig.forPlannedChapters([1, 2, 3, 4, 5, 6])(6)).toBe(0)
    }

    const chapterBody = '章节正文内容。'.repeat(1050)
    const page2Chapter = [{ number: 101, content: chapterBody }]
    const configOverhead = '设定细节。'.repeat(800)
    const withoutEarlier = planImportBlueprintBatches(page2Chapter, 'model-16k', {
      configSummary: configOverhead,
      maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
      templateContent: '{{novel_config_summary}}\n{{chapter_content}}',
      writingLanguage: 'zh-CN',
    })
    const withEarlier = planImportBlueprintBatches(page2Chapter, 'model-16k', {
      configSummary: configOverhead,
      maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
      priorPlannedChapterNumbers: [96, 97, 98, 99, 100],
      templateContent: '{{novel_config_summary}}\n{{chapter_content}}',
      writingLanguage: 'zh-CN',
    })
    expect(withoutEarlier.oversizedChapters).toEqual([])
    expect(withEarlier.oversizedChapters.map(item => item.number)).toEqual([101])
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

    for (const number of [3, 4, 5, 6]) {
      expect(observedPrompts[1]).toContain(`冻结前导第${number}章事件`)
    }
    expect(observedPrompts[1]).not.toContain('冻结前导第2章事件')
    expect(observedPrompts[1]).toContain('第7章新生成事件')
    expect(observedPrompts[1]!.indexOf('冻结前导第6章事件')).toBeLessThan(
      observedPrompts[1]!.indexOf('第7章新生成事件'),
    )

    expect(observedPrompts[2]).toContain('精简输出要求')
    for (const number of [3, 4, 5, 6]) {
      expect(observedPrompts[2]).toContain(`冻结前导第${number}章事件`)
    }
    expect(observedPrompts[2]).not.toContain('冻结前导第2章事件')
    expect(observedPrompts[2]).toContain('第7章新生成事件')
    expect(commit).toHaveBeenCalledTimes(1)
  })

  it('plans budget-aligned independent slots in mainOwned + allowSlotSplitHandoff mode so a length truncation on chapter 7 retries compact-single without calling split-blueprint-slot or discarding chapter 6', async () => {
    const splitCalls: unknown[] = []
    vi.stubGlobal('window', {
      aiNovelAPI: {
        invoke: vi.fn((channel: string, ...args: unknown[]) => {
          if (channel === 'import-generation:split-blueprint-slot') {
            splitCalls.push(args)
            return Promise.resolve({ retired: true, splitAt: 1 })
          }
          if (channel === 'db:blueprint-character-sync-get') {
            return Promise.resolve({
              operationId: 'sync-pr2',
              status: 'completed',
              completionReceipt: {
                blueprintCommitOperationId: 'op-pr2',
                operationId: 'sync-pr2',
                status: 'already-satisfied',
              },
            })
          }
          return Promise.resolve(undefined)
        }),
        on: vi.fn(),
        once: vi.fn(),
        send: vi.fn(),
        setZoomLevel: vi.fn(),
        setZoomFactor: vi.fn(),
        getZoomLevel: vi.fn(),
      },
    })

    const chapterBody = '章节正文内容。'.repeat(320)
    const allChapters: ImportRunChapterSnapshot[] = [6, 7, 8].map(number => ({
      number,
      title: `第${number}章`,
      content: chapterBody,
      contentFingerprint: String(number).padStart(64, '0'),
      contentSize: Buffer.byteLength(chapterBody, 'utf8'),
    }))
    const frozenPriorBase: PriorImportBlueprintSummary[] = [1, 2, 3, 4, 5].map(number => ({
      chapterNumber: number,
      title: `前章${number}`,
      keyEvents: '历史蓝图核心剧情脉络与伏笔。'.repeat(25),
    }))
    const coreOutline = '全书主线设定与核心冲突。'.repeat(320)
    const planningSkill = '规划技巧细则。'.repeat(320)
    const sampleCoreJson = JSON.stringify(makeFrozenContext(
      { runId: 'run-main-slot', stage: 'blueprints', batchId: '6-6-00000000' },
      [{ number: 6, title: '第6章', content: chapterBody }],
      { coreOutline },
    ).core)

    const committedChapters = new Map<number, PriorImportBlueprintSummary>(
      frozenPriorBase.map(item => [item.chapterNumber, item]),
    )
    const dispatchedCalls: Array<{ batchId: string; chapters: number[]; compact: boolean }> = []
    let chapter7TruncatedOnce = false

    const makeEnforcingMainDeps = (slot: ImportGenerationSlot, slotChapters: ImportRunChapterSnapshot[]) => {
      let attemptCount = 0
      let previousFinishReasons: string[] = []
      const priorWindow = [...committedChapters.values()]
        .filter(item => item.chapterNumber < slotChapters[0]!.number)
        .sort((left, right) => left.chapterNumber - right.chapterNumber)
        .slice(-IMPORT_PRIOR_BLUEPRINT_WINDOW)
      const frozen = makeFrozenContext(
        slot,
        slotChapters.map(chapter => ({ number: chapter.number, title: chapter.title, content: chapter.content })),
        { priorBlueprints: priorWindow, coreOutline },
      )
      return {
        createRuntime: async (_options: unknown, main?: { context: WorkflowContext }) => {
          if (main?.context) {
            main.context.data.importGenerationContext = frozen
            main.context.generationModelId = 'model-16k'
            main.context.mainGenerationRunHandle = Object.freeze({
              projectId: SESSION.projectId,
              epoch: SESSION.leaseId,
              rootActionId: 'root-main-slot',
              runId: `run-${slot.batchId}-initial`,
            })
          }
          return {
            mainOwned: true as const,
            advance: async (selection: { importBlueprintRetryMode?: 'compact-single' }) => {
              previousFinishReasons = []
              if (main?.context) {
                main.context.data.importBlueprintRetryMode = selection.importBlueprintRetryMode
                main.context.mainGenerationRunHandle = Object.freeze({
                  projectId: SESSION.projectId,
                  epoch: SESSION.leaseId,
                  rootActionId: 'root-main-slot',
                  runId: `run-${slot.batchId}-retry`,
                })
              }
            },
            close: async () => {},
            execute: async <T>(operation: (input: { session: { complete: (task: GenerationTask) => Promise<unknown> } }) => Promise<T>) => operation({
              session: {
                complete: async (task: GenerationTask) => {
                  if (previousFinishReasons.some(reason => reason !== 'stop')) {
                    throw new Error('GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE')
                  }
                  const userPrompt = task.messages.find(message => message.role === 'user')?.content ?? ''
                  const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(userPrompt)
                  const requested = match ? match[1]!.split('、').map(Number) : []
                  const compact = userPrompt.includes('【精简输出要求】')
                  dispatchedCalls.push({ batchId: slot.batchId, chapters: requested, compact })
                  const ordinal = attemptCount
                  attemptCount += 1
                  if (requested.length === 1 && requested[0] === 7 && !chapter7TruncatedOnce) {
                    chapter7TruncatedOnce = true
                    previousFinishReasons.push('length')
                    return {
                      status: 'incomplete' as const,
                      content: '{"blueprints":[{"chapterNumber":7',
                      finishReason: 'length' as const,
                      receipt: makeAttemptReceipt(ordinal, '{"blueprints":[{"chapterNumber":7', 'length'),
                    }
                  }
                  const content = makeBlueprintJson(requested, compact ? '精简版' : '')
                  previousFinishReasons.push('stop')
                  return {
                    status: 'completed' as const,
                    content,
                    finishReason: 'stop' as const,
                    receipt: makeAttemptReceipt(ordinal, content, 'stop'),
                  }
                },
              },
            }),
          }
        },
      }
    }

    let runState: ImportRunSnapshot = {
      id: 'run-main-slot',
      purpose: 'author-manuscript',
      authorInference: true,
      rootRunId: 'run-main-slot',
      effectNamespace: 'import:author-manuscript:run-main-slot',
      sourceDisplay: [{ displayName: 'book.txt', mediaType: 'text/plain', size: 100 }],
      locale: 'zh-CN',
      stage: 'blueprints',
      status: 'running',
      completedBatches: {},
      resumable: true,
      cancelRequested: false,
      totalChapters: 8,
      totalContentSize: 100,
      manifestChapterCount: 8,
      manifestContentSize: 100,
      manifestWordCount: 100,
      completedChapters: 5,
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    }
    const executionLease = { owner: 'importer-main', epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }
    const receipts = new Map<string, ImportRunEffectReceipt>()
    const receiptKey = (stage: ImportRunStage, batchId: string) => `${stage}:${batchId}`
    const wfContext: WorkflowContext = {
      runId: 'wf-main-slot',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      writingSkills: {
        planning: {
          skillId: 'project:plan-skill',
          name: '大纲规划',
          stage: 'planning',
          source: 'project',
          writingLanguage: 'zh-CN',
          content: planningSkill,
          utf8Bytes: Buffer.byteLength(planningSkill, 'utf8'),
        },
      },
      generationModelId: 'model-16k',
      cancelled: false,
      data: {
        importRunPurpose: 'author-manuscript',
        importRunExecution: { owner: 'importer-main', epoch: 1 },
      },
    }

    const deps: ImportRunOrchestratorDependencies = {
      interfaceLocale: shown('zh-CN'),
      getRun: async () => runState,
      startOrResume: async () => ({ run: runState, execution: executionLease }),
      renewExecution: async () => executionLease,
      getEffectReceipt: async (_runId, stage, batchId) => receipts.get(receiptKey(stage, batchId)) ?? null,
      prepareEffectReceipt: async request => {
        const receipt: ImportRunEffectReceipt = {
          schemaVersion: 1,
          runId: request.runId,
          effectNamespace: runState.effectNamespace,
          effectKey: request.effectKey,
          stage: request.stage,
          batchId: request.batchId,
          kind: request.kind,
          payloadHash: 'f'.repeat(64),
          state: 'prepared',
          payload: request.payload,
          createdAt: '2026-01-01',
          updatedAt: '2026-01-01',
        }
        receipts.set(receiptKey(request.stage, request.batchId), receipt)
        return receipt
      },
      commitEffectReceipt: async (_runId, stage, batchId) => {
        const prepared = receipts.get(receiptKey(stage, batchId))!
        const payload = prepared.payload as BlueprintRangeCommitRequest
        const effectReceipt = {
          operationId: payload.operationId,
          idempotent: false,
          startChapter: payload.startChapter,
          endChapter: payload.endChapter,
          snapshot: payload.blueprints,
          characterSyncOperation: { operationId: 'sync-pr2', status: 'already-satisfied' },
        } as unknown as BlueprintRangeCommitReceipt
        for (const bp of payload.blueprints) {
          committedChapters.set(bp.chapterNumber, {
            chapterNumber: bp.chapterNumber,
            title: bp.title,
            keyEvents: bp.keyEvents,
          })
        }
        const committed: ImportRunEffectReceipt = { ...prepared, state: 'committed', effectReceipt }
        receipts.set(receiptKey(stage, batchId), committed)
        runState = {
          ...runState,
          completedBatches: {
            ...runState.completedBatches,
            [stage]: [...(runState.completedBatches[stage] ?? []), batchId],
          },
        }
        return { receipt: committed, run: runState, cancelApplied: false }
      },
      replayCommittedEffect: async () => {},
      listChapters: async (_runId, after) => allChapters.filter(chapter => chapter.number > after),
      importReference: async () => {},
      inferGlobal: async () => {},
      analyzeStyle: async () => {},
      planBlueprintBatches: chapters => {
        const planned = planImportBlueprintBatches(chapters, 'model-16k', {
          configSummary: sampleCoreJson,
          savedBlueprints: [...committedChapters.values()],
          maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
          planningSkillContent: planningSkill,
          templateContent: '{{novel_config_summary}}\n{{chapter_content}}',
          systemRole: '结构分析师',
          writingLanguage: 'zh-CN',
        })
        expect(planned.oversizedChapters).toEqual([])
        return planned.batches
      },
      inferBlueprints: async (slotChapters, checkpoint, _run, commit) => {
        const slot: ImportGenerationSlot = { runId: runState.id, stage: 'blueprints', batchId: checkpoint }
        wfContext.data.importGenerationSlot = slot
        wfContext.data.importBlueprintRetryMode = undefined
        await new InferBlueprintsPerChapterCommand(
          makeEnforcingMainDeps(slot, slotChapters) as never,
          async request => (await commit(request)) as BlueprintRangeCommitReceipt,
          false,
          true,
        ).execute({ step: {}, context: wfContext, callbacks })
      },
      listBlueprintChapterNumbers: async () => new Set([1, 2, 3, 4, 5]),
      isAuthorDraftReplaced: async () => false,
      refresh: async () => {},
      completeBatch: async () => ({ cancelApplied: false, run: runState }),
      advanceStage: async (_runId, _from, next) => {
        runState = { ...runState, stage: next }
        return runState
      },
      fail: async () => runState,
      cancelAtBoundary: async () => runState,
      complete: async () => runState,
    }

    await new ImportRunOrchestrator(deps).executeStage('run-main-slot', 'blueprints', 'importer-main', wfContext, callbacks)

    expect(splitCalls).toHaveLength(0)
    expect(dispatchedCalls).toEqual([
      { batchId: '6-6-00000000', chapters: [6], compact: false },
      { batchId: '7-7-00000000', chapters: [7], compact: false },
      { batchId: '7-7-00000000', chapters: [7], compact: true },
      { batchId: '8-8-00000000', chapters: [8], compact: false },
    ])
    expect([6, 7, 8].every(number => committedChapters.has(number))).toBe(true)
    expect(committedChapters.get(7)?.keyEvents).toContain('精简版')
    expect(runState.stage).toBe('refresh')
  })

  it('replays a completed 3-chapter slot from a deleted 128K model after switching default to 16K without rejecting as oversized or splitting ordinal 0', async () => {
    const model16k = makeModel({ id: 'model-16k-fallback', name: 'Fallback 16K' })
    useLLMStore.setState({
      models: [model16k],
      defaultModelId: model16k.id,
      stageModelIds: { planning: model16k.id },
    })

    const heavyBody = '大窗口已完成章节正文内容。'.repeat(700)
    const slot: ImportGenerationSlot = {
      runId: 'run-deleted-128k',
      stage: 'blueprints',
      batchId: '6-8-66666666.77777777.88888888',
    }
    const frozen = makeFrozenContext(
      slot,
      [6, 7, 8].map(number => ({ number, title: `第${number}章`, content: heavyBody })),
      {
        coreOutline: '超长全书设定大纲。'.repeat(1200),
        priorBlueprints: [1, 2, 3, 4, 5].map(number => ({
          chapterNumber: number,
          title: `前章${number}`,
          keyEvents: '历史剧情摘要。'.repeat(25),
        })),
      },
    )

    const cases: Array<{
      label: string
      batches: number[][]
      includeCandidates: boolean
      modelContextWindowTokens?: number
    }> = [
      {
        label: 'single-call full slot with persisted 128K window',
        batches: [[6, 7, 8]],
        includeCandidates: true,
        modelContextWindowTokens: 131_072,
      },
      {
        label: 'multi-call slot with persisted 40K window',
        batches: [[6, 7], [8]],
        includeCandidates: true,
        modelContextWindowTokens: 40_960,
      },
      {
        label: 'removed model without persisted window falls back to full slot',
        batches: [[6, 7, 8]],
        includeCandidates: false,
      },
    ]

    for (const scenario of cases) {
      const scenarioFrozen = scenario.modelContextWindowTokens !== undefined
        ? { ...frozen, modelContextWindowTokens: scenario.modelContextWindowTokens }
        : frozen
      const handle = {
        projectId: SESSION.projectId,
        epoch: SESSION.leaseId,
        rootActionId: 'root-deleted-128k',
        runId: `run-${scenario.label}`,
      }
      const payloads = scenario.batches.map(batch => makeBlueprintJson(batch))
      const view: MainGenerationRunView = {
        handle,
        status: 'completed',
        nonReplayable: true,
        artifacts: [],
        ...(scenario.includeCandidates
          ? {
              candidates: payloads.map((text, index) => ({
                ...handle,
                artifactId: `art-${index}`,
                attemptId: `att-${index}`,
                revision: 1,
                durableRevision: 1,
                text,
                textHash: '0'.repeat(64),
                status: 'completed' as const,
                fingerprint: {} as never,
                nonReplayable: true as const,
              })),
            }
          : {}),
      }
      const executedOrdinals: Array<{ ordinal: number; chapters: number[] }> = []
      const beginCalls: unknown[] = []
      vi.stubGlobal('window', {
        aiNovelAPI: {
          on: () => () => {},
          invoke: vi.fn(async (channel: string, request: unknown) => {
            if (channel === 'import-generation:read') {
              return { view, modelId: 'deleted-128k-model', frozenContext: scenarioFrozen }
            }
            if (channel === 'generation:read') return view
            if (channel === 'generation:begin') {
              beginCalls.push(request)
              return view
            }
            if (channel === 'import-generation:execute') {
              const req = request as { ordinal: number; task: GenerationTask }
              const userText = req.task.messages.find(message => message.role === 'user')?.content ?? ''
              const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(userText)
              const requested = match ? match[1]!.split('、').map(Number) : []
              executedOrdinals.push({ ordinal: req.ordinal, chapters: requested })
              const content = payloads[req.ordinal]!
              return {
                run: view,
                outcome: {
                  status: 'completed',
                  content,
                  finishReason: 'stop',
                  receipt: makeAttemptReceipt(req.ordinal, content, 'stop'),
                },
              }
            }
            if (channel === 'db:blueprint-character-sync-get') {
              return {
                operationId: 'sync-pr2',
                status: 'completed',
                completionReceipt: {
                  blueprintCommitOperationId: 'op-pr2',
                  operationId: 'sync-pr2',
                  status: 'already-satisfied',
                },
              }
            }
            throw new Error(`unexpected channel: ${channel}`)
          }),
        },
      })

      const commit = makeCommitMock()
      const context: WorkflowContext = {
        runId: `wf-deleted-${scenario.label}`,
        projectPath: SESSION.projectPath,
        projectSession: SESSION,
        writingLanguage: 'zh-CN',
        uiLocale: 'zh-CN',
        interfaceLocale: shown('zh-CN'),
        writingSkills: {
          planning: {
            skillId: 'project:plan-skill',
            name: '规划技能',
            stage: 'planning',
            source: 'project',
            writingLanguage: 'zh-CN',
            content: '规划技巧细则。'.repeat(400),
            utf8Bytes: 8400,
          },
        },
        cancelled: false,
        data: {
          importRunPurpose: 'author-manuscript',
          importGenerationSlot: slot,
          importRunExecution: { owner: 'importer-replay', epoch: 2 },
        },
      }

      await new InferBlueprintsPerChapterCommand(undefined, commit, false, true).execute({
        step: {},
        context,
        callbacks,
      })

      expect(beginCalls, scenario.label).toHaveLength(0)
      expect(executedOrdinals, scenario.label).toEqual(
        scenario.batches.map((chapters, ordinal) => ({ ordinal, chapters })),
      )
      expect(commit, scenario.label).toHaveBeenCalledOnce()
      expect(context.data.importRecoveryRemovedModel).toBeUndefined()
    }
  })

  it('replays a missing_item split ([6,7,8] -> [6] triggers [6] + [7,8]) cleanly without ordinal drift on both same-model and deleted-model recovery', async () => {
    const model128k = makeModel({
      id: 'model-128k',
      name: 'Model 128K',
      capabilities: {
        contextWindowTokens: 131_072,
        maxOutputTokens: 4096,
        reasoning: false,
        structuredOutput: true,
        usage: true,
      },
    })
    const model16k = makeModel({ id: 'model-16k-live', name: 'Model 16K' })
    const slot: ImportGenerationSlot = {
      runId: 'run-missing-item-split',
      stage: 'blueprints',
      batchId: '6-8-66666666.77777777.88888888',
    }
    const body = '缺章重放测试正文。'.repeat(120)
    const storedReplies = [
      makeBlueprintJson([6]),
      makeBlueprintJson([6]),
      makeBlueprintJson([7, 8]),
    ]

    const scenarios: Array<{
      label: string
      models: ModelProfile[]
      defaultModelId: string
      recoveryModelId: string
      modelContextWindowTokens?: number
    }> = [
      {
        label: 'same model present',
        models: [model128k],
        defaultModelId: model128k.id,
        recoveryModelId: model128k.id,
        modelContextWindowTokens: 131_072,
      },
      {
        label: 'deleted model with persisted window',
        models: [model16k],
        defaultModelId: model16k.id,
        recoveryModelId: 'deleted-128k',
        modelContextWindowTokens: 131_072,
      },
      {
        label: 'deleted model without persisted window',
        models: [model16k],
        defaultModelId: model16k.id,
        recoveryModelId: 'deleted-128k',
      },
    ]

    for (const scenario of scenarios) {
      useLLMStore.setState({
        models: scenario.models,
        defaultModelId: scenario.defaultModelId,
        stageModelIds: { planning: scenario.defaultModelId },
      })
      const frozen = makeFrozenContext(
        slot,
        [6, 7, 8].map(number => ({ number, title: `第${number}章`, content: body })),
        {
          coreOutline: '全书大纲。'.repeat(200),
          ...(scenario.modelContextWindowTokens !== undefined
            ? { modelContextWindowTokens: scenario.modelContextWindowTokens }
            : {}),
        },
      )
      const handle = {
        projectId: SESSION.projectId,
        epoch: SESSION.leaseId,
        rootActionId: 'root-missing-item',
        runId: `run-${scenario.label}`,
      }
      const view: MainGenerationRunView = {
        handle,
        status: 'completed',
        nonReplayable: true,
        artifacts: [],
        candidates: storedReplies.map((text, index) => ({
          ...handle,
          artifactId: `art-${index}`,
          attemptId: `att-${index}`,
          revision: 1,
          durableRevision: 1,
          text,
          textHash: '0'.repeat(64),
          status: 'completed' as const,
          fingerprint: {} as never,
          nonReplayable: true as const,
        })),
      }
      const executed: Array<{ ordinal: number; chapters: number[] }> = []
      const discardCalls: unknown[] = []
      vi.stubGlobal('window', {
        aiNovelAPI: {
          on: () => () => {},
          invoke: vi.fn(async (channel: string, request: unknown) => {
            if (channel === 'import-generation:read') {
              return { view, modelId: scenario.recoveryModelId, frozenContext: frozen }
            }
            if (channel === 'generation:read') return view
            if (channel === 'generation:discard-candidate') {
              discardCalls.push(request)
              return view
            }
            if (channel === 'import-generation:execute') {
              const req = request as { ordinal: number; task: GenerationTask }
              if (req.ordinal >= storedReplies.length) {
                throw new Error(`unexpected extra request ordinal=${req.ordinal}`)
              }
              const userText = req.task.messages.find(message => message.role === 'user')?.content ?? ''
              const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(userText)
              const requested = match ? match[1]!.split('、').map(Number) : []
              executed.push({ ordinal: req.ordinal, chapters: requested })
              const content = storedReplies[req.ordinal]!
              return {
                run: view,
                outcome: {
                  status: 'completed',
                  content,
                  finishReason: 'stop',
                  receipt: makeAttemptReceipt(req.ordinal, content, 'stop'),
                },
              }
            }
            if (channel === 'db:blueprint-character-sync-get') {
              return {
                operationId: 'sync-pr2',
                status: 'completed',
                completionReceipt: {
                  blueprintCommitOperationId: 'op-pr2',
                  operationId: 'sync-pr2',
                  status: 'already-satisfied',
                },
              }
            }
            throw new Error(`unexpected channel: ${channel}`)
          }),
        },
      })

      const commit = makeCommitMock()
      const context: WorkflowContext = {
        runId: `wf-missing-${scenario.label}`,
        projectPath: SESSION.projectPath,
        projectSession: SESSION,
        writingLanguage: 'zh-CN',
        uiLocale: 'zh-CN',
        interfaceLocale: shown('zh-CN'),
        writingSkills: {},
        cancelled: false,
        data: {
          importRunPurpose: 'author-manuscript',
          importGenerationSlot: slot,
          importRunExecution: { owner: 'importer-missing', epoch: 1 },
        },
      }

      await new InferBlueprintsPerChapterCommand(undefined, commit, false, true).execute({
        step: {},
        context,
        callbacks,
      })

      expect(executed, scenario.label).toEqual([
        { ordinal: 0, chapters: [6, 7, 8] },
        { ordinal: 1, chapters: [6] },
        { ordinal: 2, chapters: [7, 8] },
      ])
      expect(discardCalls, scenario.label).toHaveLength(0)
      expect(commit, scenario.label).toHaveBeenCalledOnce()
    }
  })

  it('replays same-model [[6],[7],[8]] after ordinal 0 broken JSON syntax repair without errors or discarding paid output', async () => {
    const slot: ImportGenerationSlot = {
      runId: 'run-same-model-repair',
      stage: 'blueprints',
      batchId: '6-8-66666666.77777777.88888888',
    }
    const chapterBody = '章节正文内容。'.repeat(320)
    const frozen = makeFrozenContext(
      slot,
      [6, 7, 8].map(number => ({ number, title: `第${number}章`, content: chapterBody })),
      {
        coreOutline: '全书主线设定与核心冲突。'.repeat(320),
        priorBlueprints: [1, 2, 3, 4, 5].map(number => ({
          chapterNumber: number,
          title: `前章${number}`,
          keyEvents: '历史蓝图核心剧情脉络与伏笔。'.repeat(25),
        })),
        modelContextWindowTokens: 16_384,
      },
    )
    const validCh6 = makeBlueprintJson([6])
    const brokenCh6 = validCh6.slice(0, -2)
    const storedReplies = [
      brokenCh6,
      validCh6,
      makeBlueprintJson([7]),
      makeBlueprintJson([8]),
    ]
    const handle = {
      projectId: SESSION.projectId,
      epoch: SESSION.leaseId,
      rootActionId: 'root-same-model-repair',
      runId: 'run-same-model-repair-1',
    }
    const view: MainGenerationRunView = {
      handle,
      status: 'completed',
      nonReplayable: true,
      artifacts: [],
      candidates: storedReplies.map((text, index) => ({
        ...handle,
        artifactId: `art-${index}`,
        attemptId: `att-${index}`,
        revision: 1,
        durableRevision: 1,
        text,
        textHash: '0'.repeat(64),
        status: 'completed' as const,
        fingerprint: {} as never,
        nonReplayable: true as const,
      })),
    }
    const executedOrdinals: number[] = []
    const discardCalls: unknown[] = []
    vi.stubGlobal('window', {
      aiNovelAPI: {
        on: () => () => {},
        invoke: vi.fn(async (channel: string, request: unknown) => {
          if (channel === 'import-generation:read') {
            return { view, modelId: 'model-16k', frozenContext: frozen }
          }
          if (channel === 'generation:read') return view
          if (channel === 'generation:discard-candidate') {
            discardCalls.push(request)
            return view
          }
          if (channel === 'import-generation:execute') {
            const req = request as { ordinal: number }
            if (req.ordinal >= storedReplies.length) {
              throw new Error(`unexpected extra request ordinal=${req.ordinal}`)
            }
            executedOrdinals.push(req.ordinal)
            const content = storedReplies[req.ordinal]!
            return {
              run: view,
              outcome: {
                status: 'completed',
                content,
                finishReason: 'stop',
                receipt: makeAttemptReceipt(req.ordinal, content, 'stop'),
              },
            }
          }
          if (channel === 'db:blueprint-character-sync-get') {
            return {
              operationId: 'sync-pr2',
              status: 'completed',
              completionReceipt: {
                blueprintCommitOperationId: 'op-pr2',
                operationId: 'sync-pr2',
                status: 'already-satisfied',
              },
            }
          }
          throw new Error(`unexpected channel: ${channel}`)
        }),
      },
    })

    const commit = makeCommitMock()
    const planningSkill = '规划技巧细则。'.repeat(320)
    const context: WorkflowContext = {
      runId: 'wf-same-model-repair',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      writingSkills: {
        planning: {
          skillId: 'project:plan-skill',
          name: '规划技能',
          stage: 'planning',
          source: 'project',
          writingLanguage: 'zh-CN',
          content: planningSkill,
          utf8Bytes: Buffer.byteLength(planningSkill, 'utf8'),
        },
      },
      cancelled: false,
      data: {
        importRunPurpose: 'author-manuscript',
        importGenerationSlot: slot,
        importRunExecution: { owner: 'importer-repair', epoch: 1 },
      },
    }

    await new InferBlueprintsPerChapterCommand(undefined, commit, false, true).execute({
      step: {},
      context,
      callbacks,
    })

    expect(executedOrdinals).toEqual([0, 1, 2, 3])
    expect(discardCalls).toHaveLength(0)
    expect(commit).toHaveBeenCalledOnce()
    expect(commit.mock.calls[0]![0].blueprints.map(item => item.chapterNumber)).toEqual([6, 7, 8])
  })

  it('replays deleted-model [[6,7],[8]] with chapter_number alias and first-batch syntax repair via persisted contextWindowTokens', async () => {
    const model16k = makeModel({ id: 'model-16k-live', name: 'Live 16K' })
    useLLMStore.setState({
      models: [model16k],
      defaultModelId: model16k.id,
      stageModelIds: { planning: model16k.id },
    })

    const heavyBody = '大窗口已完成章节正文内容。'.repeat(700)
    const slot: ImportGenerationSlot = {
      runId: 'run-deleted-alias-repair',
      stage: 'blueprints',
      batchId: '6-8-66666666.77777777.88888888',
    }
    const frozen = makeFrozenContext(
      slot,
      [6, 7, 8].map(number => ({ number, title: `第${number}章`, content: heavyBody })),
      {
        coreOutline: '超长全书设定大纲。'.repeat(1200),
        priorBlueprints: [1, 2, 3, 4, 5].map(number => ({
          chapterNumber: number,
          title: `前章${number}`,
          keyEvents: '历史剧情摘要。'.repeat(25),
        })),
        modelContextWindowTokens: 40_960,
      },
    )
    const aliasBatch67 = JSON.stringify({
      blueprints: [6, 7].map(chapterNumber => ({
        chapter_number: chapterNumber,
        title: `第${chapterNumber}章`,
        role: 'setup',
        purpose: `推进第${chapterNumber}章`,
        keyEvents: `别名第${chapterNumber}章事件`,
        characters: ['林岚'],
        relationships: [],
        suspenseHook: '悬念延续',
      })),
    })
    const brokenBatch67 = aliasBatch67.slice(0, -2)
    const storedReplies = [brokenBatch67, aliasBatch67, makeBlueprintJson([8])]
    const handle = {
      projectId: SESSION.projectId,
      epoch: SESSION.leaseId,
      rootActionId: 'root-deleted-alias',
      runId: 'run-deleted-alias-1',
    }
    const view: MainGenerationRunView = {
      handle,
      status: 'completed',
      nonReplayable: true,
      artifacts: [],
      candidates: storedReplies.map((text, index) => ({
        ...handle,
        artifactId: `art-${index}`,
        attemptId: `att-${index}`,
        revision: 1,
        durableRevision: 1,
        text,
        textHash: '0'.repeat(64),
        status: 'completed' as const,
        fingerprint: {} as never,
        nonReplayable: true as const,
      })),
    }
    const executed: Array<{ ordinal: number; chapters: number[]; isRepair: boolean }> = []
    vi.stubGlobal('window', {
      aiNovelAPI: {
        on: () => () => {},
        invoke: vi.fn(async (channel: string, request: unknown) => {
          if (channel === 'import-generation:read') {
            return { view, modelId: 'deleted-40k-model', frozenContext: frozen }
          }
          if (channel === 'generation:read') return view
          if (channel === 'import-generation:execute') {
            const req = request as { ordinal: number; task: GenerationTask }
            if (req.ordinal >= storedReplies.length) {
              throw new Error(`unexpected extra request ordinal=${req.ordinal}`)
            }
            const userText = req.task.messages.find(message => message.role === 'user')?.content ?? ''
            const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(userText)
            const requested = match ? match[1]!.split('、').map(Number) : []
            executed.push({
              ordinal: req.ordinal,
              chapters: requested,
              isRepair: req.task.purpose.endsWith(':structured-syntax-repair'),
            })
            const content = storedReplies[req.ordinal]!
            return {
              run: view,
              outcome: {
                status: 'completed',
                content,
                finishReason: 'stop',
                receipt: makeAttemptReceipt(req.ordinal, content, 'stop'),
              },
            }
          }
          if (channel === 'db:blueprint-character-sync-get') {
            return {
              operationId: 'sync-pr2',
              status: 'completed',
              completionReceipt: {
                blueprintCommitOperationId: 'op-pr2',
                operationId: 'sync-pr2',
                status: 'already-satisfied',
              },
            }
          }
          throw new Error(`unexpected channel: ${channel}`)
        }),
      },
    })

    const commit = makeCommitMock()
    const context: WorkflowContext = {
      runId: 'wf-deleted-alias',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      writingSkills: {
        planning: {
          skillId: 'project:plan-skill',
          name: '规划技能',
          stage: 'planning',
          source: 'project',
          writingLanguage: 'zh-CN',
          content: '规划技巧细则。'.repeat(400),
          utf8Bytes: 8400,
        },
      },
      cancelled: false,
      data: {
        importRunPurpose: 'author-manuscript',
        importGenerationSlot: slot,
        importRunExecution: { owner: 'importer-alias', epoch: 1 },
      },
    }

    await new InferBlueprintsPerChapterCommand(undefined, commit, false, true).execute({
      step: {},
      context,
      callbacks,
    })

    expect(executed).toEqual([
      { ordinal: 0, chapters: [6, 7], isRepair: false },
      { ordinal: 1, chapters: [6, 7], isRepair: true },
      { ordinal: 2, chapters: [8], isRepair: false },
    ])
    expect(commit).toHaveBeenCalledOnce()
    expect(commit.mock.calls[0]![0].blueprints.map(item => item.chapterNumber)).toEqual([6, 7, 8])
  })

  it('replays a blank completed snapshot on same-model [[6,7]] via normal split without consuming compactFallback', async () => {
    const slot: ImportGenerationSlot = {
      runId: 'run-blank-completed',
      stage: 'blueprints',
      batchId: '6-7-66666666.77777777',
    }
    const frozen = makeFrozenContext(
      slot,
      [6, 7].map(number => ({ number, title: `第${number}章`, content: '短章正文。'.repeat(40) })),
      { modelContextWindowTokens: 16_384 },
    )
    const storedReplies = ['   ', makeBlueprintJson([6]), makeBlueprintJson([7])]
    const handle = {
      projectId: SESSION.projectId,
      epoch: SESSION.leaseId,
      rootActionId: 'root-blank-completed',
      runId: 'run-blank-completed-1',
    }
    const view: MainGenerationRunView = {
      handle,
      status: 'completed',
      nonReplayable: true,
      artifacts: [],
      candidates: storedReplies.map((text, index) => ({
        ...handle,
        artifactId: `art-${index}`,
        attemptId: `att-${index}`,
        revision: 1,
        durableRevision: 1,
        text,
        textHash: '0'.repeat(64),
        status: 'completed' as const,
        fingerprint: {} as never,
        nonReplayable: true as const,
      })),
    }
    const executed: Array<{ ordinal: number; chapters: number[]; compact: boolean }> = []
    vi.stubGlobal('window', {
      aiNovelAPI: {
        on: () => () => {},
        invoke: vi.fn(async (channel: string, request: unknown) => {
          if (channel === 'import-generation:read') {
            return { view, modelId: 'model-16k', frozenContext: frozen }
          }
          if (channel === 'generation:read') return view
          if (channel === 'import-generation:execute') {
            const req = request as { ordinal: number; task: GenerationTask }
            const userText = req.task.messages.find(message => message.role === 'user')?.content ?? ''
            const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(userText)
            const requested = match ? match[1]!.split('、').map(Number) : []
            executed.push({
              ordinal: req.ordinal,
              chapters: requested,
              compact: userText.includes('【精简输出要求】'),
            })
            const content = storedReplies[req.ordinal]!
            return {
              run: view,
              outcome: {
                status: 'completed',
                content,
                finishReason: 'stop',
                receipt: makeAttemptReceipt(req.ordinal, content, 'stop'),
              },
            }
          }
          if (channel === 'db:blueprint-character-sync-get') {
            return {
              operationId: 'sync-pr2',
              status: 'completed',
              completionReceipt: {
                blueprintCommitOperationId: 'op-pr2',
                operationId: 'sync-pr2',
                status: 'already-satisfied',
              },
            }
          }
          throw new Error(`unexpected channel: ${channel}`)
        }),
      },
    })

    const commit = makeCommitMock()
    const context: WorkflowContext = {
      runId: 'wf-blank-completed',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      writingSkills: {},
      cancelled: false,
      data: {
        importRunPurpose: 'author-manuscript',
        importGenerationSlot: slot,
        importRunExecution: { owner: 'importer-blank', epoch: 1 },
      },
    }

    await new InferBlueprintsPerChapterCommand(undefined, commit, false, true).execute({
      step: {},
      context,
      callbacks,
    })

    expect(executed).toEqual([
      { ordinal: 0, chapters: [6, 7], compact: false },
      { ordinal: 1, chapters: [6], compact: false },
      { ordinal: 2, chapters: [7], compact: false },
    ])
    expect(commit).toHaveBeenCalledOnce()
  })

  it('aligns inner InferBlueprintsPerChapterCommand maxPriorBlueprints with IMPORT_PRIOR_BLUEPRINT_WINDOW under multi-placeholder templates', async () => {
    stubPromptIpc()
    const multiPlaceholderTemplate = '{{novel_config_summary}}\n---\n{{novel_config_summary}}\n---\n{{novel_config_summary}}\n{{chapter_content}}'
    const slot: ImportGenerationSlot = {
      runId: 'run-multi-placeholder',
      stage: 'blueprints',
      batchId: '11-11-11111111',
    }
    const tenPriors: PriorImportBlueprintSummary[] = Array.from({ length: 10 }, (_, index) => ({
      chapterNumber: index + 1,
      title: `前章${index + 1}`,
      keyEvents: '重复占位符窗口对齐测试事件内容。'.repeat(18),
    }))
    const chapter11Body = '第十一章正文内容。'.repeat(620)
    const frozen = makeFrozenContext(
      slot,
      [{ number: 11, title: '第十一章', content: chapter11Body }],
      {
        priorBlueprints: tenPriors,
        templateContent: multiPlaceholderTemplate,
      },
    )
    const configJson = JSON.stringify(frozen.core)
    const withWindow5 = planImportBlueprintBatches(
      [{ number: 11, content: chapter11Body }],
      'model-16k',
      {
        configSummary: configJson,
        savedBlueprints: tenPriors,
        maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
        templateContent: multiPlaceholderTemplate,
        systemRole: '结构分析师',
        writingLanguage: 'zh-CN',
      },
    )
    const withDefault10 = planImportBlueprintBatches(
      [{ number: 11, content: chapter11Body }],
      'model-16k',
      {
        configSummary: configJson,
        savedBlueprints: tenPriors,
        templateContent: multiPlaceholderTemplate,
        systemRole: '结构分析师',
        writingLanguage: 'zh-CN',
      },
    )
    expect(withWindow5.oversizedChapters).toEqual([])
    expect(withDefault10.oversizedChapters.map(item => item.number)).toEqual([11])

    const observedPrompts: string[] = []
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
                const userPrompt = task.messages.find(message => message.role === 'user')?.content ?? ''
                observedPrompts.push(userPrompt)
                const content = makeBlueprintJson([11])
                return { status: 'completed' as const, content, finishReason: 'stop' as const, receipt: makeAttemptReceipt(0, content, 'stop') }
              },
            },
          }),
        }
      }),
    }
    const commit = makeCommitMock()
    const context: WorkflowContext = {
      runId: 'wf-multi-placeholder',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      writingSkills: {},
      generationModelId: 'model-16k',
      cancelled: false,
      data: {
        importRunPurpose: 'author-manuscript',
        importGenerationSlot: slot,
        importRunExecution: { owner: 'importer-multi', epoch: 1 },
      },
    }

    await new InferBlueprintsPerChapterCommand(runtimeDeps as never, commit).execute({
      step: {},
      context,
      callbacks,
    })

    expect(observedPrompts).toHaveLength(1)
    for (const number of [6, 7, 8, 9, 10]) {
      expect(observedPrompts[0]).toContain(`前章${number}`)
    }
    expect(observedPrompts[0]).not.toContain('前章5')
    expect(commit).toHaveBeenCalledOnce()
  })

  it('ignores non-main context.data.priorBlueprints and rejects genuinely oversized chapters during non-main precheck', async () => {
    stubPromptIpc()
    const observed: string[] = []
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
        observed.push(messages.find(message => message.role === 'user')?.content ?? '')
        streamCallbacks.onDone?.(makeBlueprintJson([4]), undefined, 'stop')
        return 'non-main-stream'
      }),
    })

    const commit = makeCommitMock()
    const context: WorkflowContext = {
      runId: 'wf-pr2-non-main',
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
          { chapterNumber: 3, title: '第三章', keyEvents: '不应被读取的死回退事件' },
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
    expect(observed[0]).not.toContain('不应被读取的死回退事件')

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

  it('admits chapter 2 into current batch [1, 2] before rejecting standalone chapter 2 as oversized under multi-placeholder prior overhead', () => {
    const templateWith12ConfigPlaceholders = `${Array.from({ length: 12 }, () => '{{novel_config_summary}}').join('\n')}\n{{chapter_content}}`
    const configSummary = 'x'.repeat(600)
    const chapter1 = { number: 1, content: 'a' }
    const chapter2 = { number: 2, content: 'b'.repeat(22_000) }

    const combined = planImportBlueprintBatches([chapter1, chapter2], 'model-16k', {
      contextWindowTokens: 16_384,
      maxOutputTokens: null,
      configSummary,
      maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
      templateContent: templateWith12ConfigPlaceholders,
      writingLanguage: 'zh-CN',
    })
    expect(combined.oversizedChapters).toEqual([])
    expect(combined.batches.map(batch => batch.map(item => item.number))).toEqual([[1, 2]])

    const standaloneChapter2 = planImportBlueprintBatches([chapter2], 'model-16k', {
      contextWindowTokens: 16_384,
      maxOutputTokens: null,
      configSummary,
      maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
      priorPlannedChapterNumbers: [1],
      templateContent: templateWith12ConfigPlaceholders,
      writingLanguage: 'zh-CN',
    })
    expect(standaloneChapter2.oversizedChapters.map(item => item.number)).toEqual([2])

    const cannotFitCombined = planImportBlueprintBatches(
      [{ number: 1, content: 'a'.repeat(12_000) }, chapter2],
      'model-16k',
      {
        contextWindowTokens: 16_384,
        maxOutputTokens: null,
        configSummary,
        maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
        templateContent: templateWith12ConfigPlaceholders,
        writingLanguage: 'zh-CN',
      },
    )
    expect(cannotFitCombined.oversizedChapters.map(item => item.number)).toEqual([2])
    expect(cannotFitCombined.batches.map(batch => batch.map(item => item.number))).toEqual([[1], [2]])

    const genuinelyOversized = planImportBlueprintBatches(
      [chapter1, { number: 2, content: 'b'.repeat(40_000) }],
      'model-16k',
      {
        contextWindowTokens: 16_384,
        maxOutputTokens: null,
        configSummary,
        maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
        templateContent: templateWith12ConfigPlaceholders,
        writingLanguage: 'zh-CN',
      },
    )
    expect(genuinelyOversized.oversizedChapters.map(item => item.number)).toEqual([2])
  })

  it('reserves conservative prior bytes for missing window slots without overcharging filled windows when reserveMissingPriorSlots is enabled', () => {
    const lineBytes = ESTIMATED_PLANNED_PRIOR_BLUEPRINT_BYTES['zh-CN']
    const emptyEstimator = createBlueprintInferenceBudgetEstimator({
      maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
      reserveMissingPriorSlots: true,
      writingLanguage: 'zh-CN',
    })
    const emptyPlanned = emptyEstimator.forPlannedChapters([6, 7])
    expect(emptyPlanned(1)).toBe(0)
    expect(emptyPlanned(3)).toBe(2 * lineBytes + 1)
    expect(emptyPlanned(6)).toBe(5 * lineBytes + 4)

    const filledPrior: PriorImportBlueprintSummary[] = [96, 97, 98, 99, 100].map(chapterNumber => ({
      chapterNumber,
      title: `第${chapterNumber}章`,
      keyEvents: '真实摘要',
    }))
    const filledPlain = createBlueprintInferenceBudgetEstimator({
      savedBlueprints: filledPrior,
      maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
      writingLanguage: 'zh-CN',
    })
    const filledReserved = createBlueprintInferenceBudgetEstimator({
      savedBlueprints: filledPrior,
      maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
      reserveMissingPriorSlots: true,
      writingLanguage: 'zh-CN',
    })
    expect(filledReserved.forPlannedChapters([101])(101)).toBe(filledPlain.forPlannedChapters([101])(101))

    const hugeOlderSaved: PriorImportBlueprintSummary = {
      chapterNumber: 10,
      title: '第十章',
      keyEvents: '超长旧摘要内容。'.repeat(120),
    }
    const hugeEstimator = createBlueprintInferenceBudgetEstimator({
      savedBlueprints: [hugeOlderSaved],
      maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
      reserveMissingPriorSlots: true,
      writingLanguage: 'zh-CN',
    })
    const hugePlain = createBlueprintInferenceBudgetEstimator({
      savedBlueprints: [hugeOlderSaved],
      maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
      writingLanguage: 'zh-CN',
    })
    expect(hugeEstimator.forPlannedChapters([50])(50)).toBe(
      hugePlain.extraPromptBytesForBatch(50) + 4 * lineBytes + 4,
    )

    const tinyOlderSaved: PriorImportBlueprintSummary = {
      chapterNumber: 10,
      title: '十',
      keyEvents: '短',
    }
    const tinyEstimator = createBlueprintInferenceBudgetEstimator({
      savedBlueprints: [tinyOlderSaved],
      maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
      reserveMissingPriorSlots: true,
      writingLanguage: 'zh-CN',
    })
    expect(tinyEstimator.forPlannedChapters([50])(50)).toBe(5 * lineBytes + 4)
  })

  it('detects reasoningActive accurately for unsupported default-reasoning models like Qwen/Qwen3.8-27B and DeepSeek-R1 without misclassifying standard models', () => {
    const qwenOfficialAuto: ModelProfile = {
      id: 'qwen-official-auto',
      name: 'Qwen 3.8 27B',
      provider: 'siliconflow',
      protocol: 'openai',
      modelName: 'Qwen/Qwen3.8-27B',
      apiKey: 'sk-test',
      baseUrl: 'https://api.siliconflow.cn/v1',
      temperature: 0.7,
      maxTokens: 16_384,
      reasoningOverride: 'auto',
      purposes: ['generation'],
    }
    const qwenOfficialOff: ModelProfile = {
      ...qwenOfficialAuto,
      id: 'qwen-official-off',
      reasoningOverride: 'off',
    }
    const qwenProxyAuto: ModelProfile = {
      ...qwenOfficialAuto,
      id: 'qwen-proxy-auto',
      provider: 'custom',
      baseUrl: 'https://proxy.example.com/v1',
      maxTokens: 8_192,
    }
    const deepseekR1: ModelProfile = {
      id: 'deepseek-r1',
      name: 'DeepSeek R1',
      provider: 'custom',
      protocol: 'openai',
      modelName: 'deepseek-ai/DeepSeek-R1',
      apiKey: 'sk-test',
      baseUrl: 'https://relay.example.com/v1',
      temperature: 0.7,
      maxTokens: 16_384,
      purposes: ['generation'],
    }
    const deepseekV4Official: ModelProfile = {
      id: 'deepseek-v4-flash',
      name: 'DeepSeek V4 Flash',
      provider: 'deepseek',
      protocol: 'openai',
      modelName: 'deepseek-v4-flash',
      apiKey: 'sk-test',
      baseUrl: 'https://api.deepseek.com',
      temperature: 0.7,
      maxTokens: 32_768,
      reasoningOverride: 'auto',
      purposes: ['generation'],
    }
    const gpt41: ModelProfile = {
      id: 'gpt-4.1',
      name: 'GPT 4.1',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'gpt-4.1',
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com',
      temperature: 0.7,
      maxTokens: 16_384,
      purposes: ['generation'],
    }
    const qwen3Instruct: ModelProfile = {
      id: 'qwen3-instruct',
      name: 'Qwen3 Instruct',
      provider: 'custom',
      protocol: 'openai',
      modelName: 'Qwen/Qwen3-235B-A22B-Instruct-2507',
      apiKey: 'sk-test',
      baseUrl: 'https://relay.example.com/v1',
      temperature: 0.7,
      maxTokens: 16_384,
      purposes: ['generation'],
    }
    const gpt4Turbo4k: ModelProfile = {
      id: 'gpt-4-turbo-4k',
      name: 'GPT 4 Turbo',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'gpt-4-turbo',
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com',
      temperature: 0.7,
      maxTokens: 4_096,
      purposes: ['generation'],
    }
    const grokForced: ModelProfile = {
      id: 'grok-4.5',
      name: 'Grok 4.5',
      provider: 'xai',
      protocol: 'openai',
      modelName: 'grok-4.5',
      apiKey: 'sk-test',
      baseUrl: 'https://api.x.ai/v1',
      temperature: 0.7,
      maxTokens: 8_192,
      reasoningOverride: 'auto',
      purposes: ['generation'],
    }

    useLLMStore.setState({
      models: [
        qwenOfficialAuto,
        qwenOfficialOff,
        qwenProxyAuto,
        deepseekR1,
        deepseekV4Official,
        gpt41,
        qwen3Instruct,
        gpt4Turbo4k,
        grokForced,
      ],
      defaultModelId: gpt41.id,
      stageModelIds: {},
    })

    expect(resolveBlueprintModelBatchProfile(qwenOfficialAuto.id, { writingLanguage: 'zh-CN' })).toMatchObject({
      modelId: qwenOfficialAuto.id,
      maxOutputTokens: 16_384,
      reasoningActive: true,
      initialBatchSize: 2,
    })
    expect(resolveBlueprintModelBatchProfile(qwenOfficialOff.id, { writingLanguage: 'zh-CN' })).toMatchObject({
      modelId: qwenOfficialOff.id,
      maxOutputTokens: 16_384,
      reasoningActive: false,
      initialBatchSize: 3,
    })
    expect(resolveBlueprintModelBatchProfile(qwenProxyAuto.id, { writingLanguage: 'zh-CN' })).toMatchObject({
      modelId: qwenProxyAuto.id,
      maxOutputTokens: 8_192,
      reasoningActive: true,
      initialBatchSize: 1,
    })
    expect(resolveBlueprintModelBatchProfile(deepseekR1.id, { writingLanguage: 'zh-CN' })).toMatchObject({
      modelId: deepseekR1.id,
      maxOutputTokens: 16_384,
      reasoningActive: true,
      initialBatchSize: 2,
    })
    expect(resolveBlueprintModelBatchProfile(deepseekV4Official.id, { writingLanguage: 'zh-CN' })).toMatchObject({
      modelId: deepseekV4Official.id,
      reasoningActive: false,
      initialBatchSize: 3,
    })
    expect(resolveBlueprintModelBatchProfile(gpt41.id, { writingLanguage: 'zh-CN' })).toMatchObject({
      modelId: gpt41.id,
      maxOutputTokens: 16_384,
      reasoningActive: false,
      initialBatchSize: 3,
    })
    expect(resolveBlueprintModelBatchProfile(qwen3Instruct.id, { writingLanguage: 'zh-CN' })).toMatchObject({
      modelId: qwen3Instruct.id,
      reasoningActive: false,
      initialBatchSize: 3,
    })
    expect(resolveBlueprintModelBatchProfile(gpt4Turbo4k.id, { writingLanguage: 'zh-CN' })).toMatchObject({
      modelId: gpt4Turbo4k.id,
      maxOutputTokens: 4_096,
      reasoningActive: false,
      initialBatchSize: 1,
    })
    expect(resolveBlueprintModelBatchProfile(grokForced.id, { writingLanguage: 'zh-CN' })).toMatchObject({
      modelId: grokForced.id,
      maxOutputTokens: 8_192,
      reasoningActive: true,
      initialBatchSize: 1,
    })

    const sixShortChapters = [1, 2, 3, 4, 5, 6].map(number => ({ number, content: '短正文。'.repeat(20) }))
    expect(planImportBlueprintBatches(sixShortChapters, qwenOfficialAuto.id, { writingLanguage: 'zh-CN' })
      .batches.map(b => b.map(c => c.number))).toEqual([[1, 2], [3, 4], [5, 6]])
    expect(planImportBlueprintBatches(sixShortChapters, gpt41.id, { writingLanguage: 'zh-CN', maxBatchSize: 2 })
      .batches.map(b => b.map(c => c.number))).toEqual([[1, 2], [3, 4], [5, 6]])
    expect(planImportBlueprintBatches(sixShortChapters, gpt4Turbo4k.id, { writingLanguage: 'zh-CN' })
      .batches.map(b => b.map(c => c.number))).toEqual([[1], [2], [3], [4], [5], [6]])
  })

  it('classifies Ollama colon tags as default-reasoning while excluding non-reasoning Qwen3 variants and tolerates malformed store/model mocks', () => {
    const customModel = (id: string, modelName: string): ModelProfile => ({
      id,
      name: id,
      provider: 'custom',
      protocol: 'openai',
      modelName,
      apiKey: 'sk-test',
      baseUrl: 'https://relay.example.com/v1',
      temperature: 0.7,
      maxTokens: 16_384,
      purposes: ['generation'],
    })
    const reasoningModels = [
      customModel('qwen3-bare', 'qwen3'),
      customModel('qwen38-27b', 'Qwen/Qwen3.8-27B'),
      customModel('qwen3-32b', 'qwen3-32b'),
      customModel('qwen3-235b-a22b', 'qwen3-235b-a22b'),
      customModel('qwen3-ollama-8b', 'qwen3:8b'),
      customModel('qwen3-ollama-14b', 'qwen3:14b'),
      customModel('qwen3-ollama-32b', 'qwen3:32b'),
      customModel('deepseek-r1-ollama', 'deepseek-r1:14b'),
      customModel('o3-ollama', 'o3:latest'),
      customModel('o4-mini', 'o4-mini'),
      customModel('qwen3-max-thinking', 'qwen3-max-thinking'),
    ]
    const nonReasoningModels = [
      customModel('qwen3-coder-plus', 'qwen3-coder-plus'),
      customModel('qwen3-max', 'qwen3-max'),
      customModel('qwen3-vl-plus', 'qwen3-vl-plus'),
      customModel('qwen3-turbo', 'qwen3-turbo'),
      customModel('qwen3-coder-30b', 'qwen3-coder-30b'),
      customModel('qwen3-ollama-instruct', 'qwen3:14b-instruct'),
      customModel('qwen3-no-think', 'qwen3-32b-no-think'),
    ]

    useLLMStore.setState({
      models: [...reasoningModels, ...nonReasoningModels],
      defaultModelId: 'qwen3-max',
      stageModelIds: {},
    })

    for (const model of reasoningModels) {
      expect(
        resolveBlueprintModelBatchProfile(model.id, { writingLanguage: 'zh-CN' }),
        model.modelName,
      ).toMatchObject({
        modelId: model.id,
        reasoningActive: true,
        initialBatchSize: 2,
      })
    }
    for (const model of nonReasoningModels) {
      expect(
        resolveBlueprintModelBatchProfile(model.id, { writingLanguage: 'zh-CN' }),
        model.modelName,
      ).toMatchObject({
        modelId: model.id,
        reasoningActive: false,
        initialBatchSize: 3,
      })
    }

    const malformed = resolveBlueprintModelBatchProfile({ bad: true } as unknown as string, {
      writingLanguage: 'zh-CN',
      modelState: {
        models: [
          null as unknown as ModelProfile,
          { id: 123 } as unknown as ModelProfile,
          { id: 'partial-only', name: 'Partial', purposes: ['generation'] } as unknown as ModelProfile,
        ],
        defaultModelId: { success: true } as unknown as string,
        stageModelIds: [] as unknown as Record<string, string>,
      },
    })
    expect(malformed).toMatchObject({
      modelId: null,
      modelRevision: null,
      reasoningActive: false,
      initialBatchSize: 3,
    })

    const partialRouted = resolveBlueprintModelBatchProfile('partial-only', {
      writingLanguage: 'zh-CN',
      modelState: {
        models: [
          { id: 'partial-only', name: 'Partial', purposes: ['generation'] } as unknown as ModelProfile,
        ],
        defaultModelId: 'partial-only',
        stageModelIds: { planning: { bad: true } } as unknown as Record<string, string>,
      },
    })
    expect(partialRouted).toMatchObject({
      modelId: 'partial-only',
      modelRevision: null,
      reasoningActive: false,
      initialBatchSize: 3,
    })
  })

  it('downscales a 9-chapter mainOwned run through split-blueprint-slot handoff without committing after length or repeating 3-chapter collisions', async () => {
    const modelLarge = makeModel({
      id: 'model-128k-adaptive',
      name: 'Adaptive 128K',
      maxTokens: 16_384,
      capabilities: {
        contextWindowTokens: 131_072,
        maxOutputTokens: 16_384,
        reasoning: false,
        structuredOutput: true,
        usage: true,
      },
    })
    useLLMStore.setState({
      models: [modelLarge],
      defaultModelId: modelLarge.id,
      stageModelIds: { planning: modelLarge.id },
    })

    const splitRequests: string[] = []
    vi.stubGlobal('window', {
      aiNovelAPI: {
        invoke: vi.fn((channel: string, ...args: unknown[]) => {
          if (channel === 'import-generation:split-blueprint-slot') {
            const payload = args[0] as { handle: { runId: string } }
            splitRequests.push(payload.handle.runId)
            return Promise.resolve({ retired: true, splitAt: 1 })
          }
          if (channel === 'db:blueprint-character-sync-get') {
            return Promise.resolve({
              operationId: 'sync-pr3b',
              status: 'completed',
              completionReceipt: {
                blueprintCommitOperationId: 'op-pr3b',
                operationId: 'sync-pr3b',
                status: 'already-satisfied',
              },
            })
          }
          return Promise.resolve(undefined)
        }),
        on: vi.fn(),
        once: vi.fn(),
        send: vi.fn(),
        setZoomLevel: vi.fn(),
        setZoomFactor: vi.fn(),
        getZoomLevel: vi.fn(),
      },
    })

    const allChapters: ImportRunChapterSnapshot[] = Array.from({ length: 9 }, (_, index) => {
      const number = index + 1
      const content = `第${number}章正文内容。`.repeat(40)
      return {
        number,
        title: `第${number}章`,
        content,
        contentFingerprint: String(number).padStart(64, '0'),
        contentSize: Buffer.byteLength(content, 'utf8'),
      }
    })
    const committedChapters = new Map<number, PriorImportBlueprintSummary>()
    const dispatchedSlots: number[][] = []
    const lengthSlots = new Set<string>()
    const committedAfterLength: string[] = []

    const makeEnforcingMainDeps = (slot: ImportGenerationSlot, slotChapters: ImportRunChapterSnapshot[]) => {
      let attemptCount = 0
      const previousFinishReasons: string[] = []
      const priorWindow = [...committedChapters.values()]
        .filter(item => item.chapterNumber < slotChapters[0]!.number)
        .sort((left, right) => left.chapterNumber - right.chapterNumber)
        .slice(-IMPORT_PRIOR_BLUEPRINT_WINDOW)
      const frozen = makeFrozenContext(
        slot,
        slotChapters.map(chapter => ({ number: chapter.number, title: chapter.title, content: chapter.content })),
        { priorBlueprints: priorWindow },
      )
      return {
        createRuntime: async (_options: unknown, main?: { context: WorkflowContext }) => {
          if (main?.context) {
            main.context.data.importGenerationContext = frozen
            main.context.generationModelId = modelLarge.id
            main.context.mainGenerationRunHandle = Object.freeze({
              projectId: SESSION.projectId,
              epoch: SESSION.leaseId,
              rootActionId: 'root-adaptive-9ch',
              runId: `run-${slot.batchId}`,
            })
          }
          return {
            mainOwned: true as const,
            close: async () => {},
            execute: async <T>(operation: (input: { session: { complete: (task: GenerationTask) => Promise<unknown> } }) => Promise<T>) => operation({
              session: {
                complete: async (task: GenerationTask) => {
                  if (previousFinishReasons.some(reason => reason !== 'stop')) {
                    throw new Error('GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE')
                  }
                  const userPrompt = task.messages.find(message => message.role === 'user')?.content ?? ''
                  const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(userPrompt)
                  const requested = match ? match[1]!.split('、').map(Number) : []
                  dispatchedSlots.push(requested)
                  const ordinal = attemptCount
                  attemptCount += 1
                  if (requested.length >= 2) {
                    lengthSlots.add(slot.batchId)
                    previousFinishReasons.push('length')
                    return {
                      status: 'incomplete' as const,
                      content: '{"blueprints":[{"chapterNumber":1',
                      finishReason: 'length' as const,
                      receipt: makeAttemptReceipt(ordinal, '{"blueprints":[{"chapterNumber":1', 'length'),
                    }
                  }
                  const content = makeBlueprintJson(requested)
                  previousFinishReasons.push('stop')
                  return {
                    status: 'completed' as const,
                    content,
                    finishReason: 'stop' as const,
                    receipt: makeAttemptReceipt(ordinal, content, 'stop'),
                  }
                },
              },
            }),
          }
        },
      }
    }

    let runState: ImportRunSnapshot = {
      id: 'run-adaptive-9ch',
      purpose: 'author-manuscript',
      authorInference: true,
      rootRunId: 'run-adaptive-9ch',
      effectNamespace: 'import:author-manuscript:run-adaptive-9ch',
      sourceDisplay: [{ displayName: 'nine.txt', mediaType: 'text/plain', size: 100 }],
      locale: 'zh-CN',
      stage: 'blueprints',
      status: 'running',
      completedBatches: {},
      resumable: true,
      cancelRequested: false,
      totalChapters: 9,
      totalContentSize: 100,
      manifestChapterCount: 9,
      manifestContentSize: 100,
      manifestWordCount: 100,
      completedChapters: 0,
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    }
    const executionLease = { owner: 'importer-adaptive', epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }
    const receipts = new Map<string, ImportRunEffectReceipt>()
    const receiptKey = (stage: ImportRunStage, batchId: string) => `${stage}:${batchId}`
    const wfContext: WorkflowContext = {
      runId: 'wf-adaptive-9ch',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      writingSkills: {},
      generationModelId: modelLarge.id,
      cancelled: false,
      data: {
        importRunPurpose: 'author-manuscript',
        importRunExecution: { owner: 'importer-adaptive', epoch: 1 },
      },
    }

    const deps: ImportRunOrchestratorDependencies = {
      interfaceLocale: shown('zh-CN'),
      getRun: async () => runState,
      startOrResume: async () => ({ run: runState, execution: executionLease }),
      renewExecution: async () => executionLease,
      getEffectReceipt: async (_runId, stage, batchId) => receipts.get(receiptKey(stage, batchId)) ?? null,
      prepareEffectReceipt: async request => {
        if (lengthSlots.has(request.batchId)) committedAfterLength.push(request.batchId)
        const receipt: ImportRunEffectReceipt = {
          schemaVersion: 1,
          runId: request.runId,
          effectNamespace: runState.effectNamespace,
          effectKey: request.effectKey,
          stage: request.stage,
          batchId: request.batchId,
          kind: request.kind,
          payloadHash: 'f'.repeat(64),
          state: 'prepared',
          payload: request.payload,
          createdAt: '2026-01-01',
          updatedAt: '2026-01-01',
        }
        receipts.set(receiptKey(request.stage, request.batchId), receipt)
        return receipt
      },
      commitEffectReceipt: async (_runId, stage, batchId) => {
        const prepared = receipts.get(receiptKey(stage, batchId))!
        const payload = prepared.payload as BlueprintRangeCommitRequest
        const effectReceipt = {
          operationId: payload.operationId,
          idempotent: false,
          startChapter: payload.startChapter,
          endChapter: payload.endChapter,
          snapshot: payload.blueprints,
          characterSyncOperation: { operationId: 'sync-pr3b', status: 'already-satisfied' },
        } as unknown as BlueprintRangeCommitReceipt
        for (const bp of payload.blueprints) {
          committedChapters.set(bp.chapterNumber, {
            chapterNumber: bp.chapterNumber,
            title: bp.title,
            keyEvents: bp.keyEvents,
          })
        }
        const committed: ImportRunEffectReceipt = { ...prepared, state: 'committed', effectReceipt }
        receipts.set(receiptKey(stage, batchId), committed)
        runState = {
          ...runState,
          completedBatches: {
            ...runState.completedBatches,
            [stage]: [...(runState.completedBatches[stage] ?? []), batchId],
          },
        }
        return { receipt: committed, run: runState, cancelApplied: false }
      },
      replayCommittedEffect: async () => {},
      listChapters: async (_runId, after) => allChapters.filter(chapter => chapter.number > after),
      importReference: async () => {},
      inferGlobal: async () => {},
      analyzeStyle: async () => {},
      planBlueprintBatches: (chapters, priorPlanned, maxBatchSize) => {
        const planned = planImportBlueprintBatches(chapters, modelLarge.id, {
          savedBlueprints: [...committedChapters.values()],
          maxPriorBlueprints: IMPORT_PRIOR_BLUEPRINT_WINDOW,
          ...(priorPlanned?.length ? { priorPlannedChapterNumbers: priorPlanned } : {}),
          ...(maxBatchSize !== undefined ? { maxBatchSize } : {}),
          writingLanguage: 'zh-CN',
        })
        expect(planned.oversizedChapters).toEqual([])
        return planned.batches
      },
      inferBlueprints: async (slotChapters, checkpoint, _run, commit) => {
        const slot: ImportGenerationSlot = { runId: runState.id, stage: 'blueprints', batchId: checkpoint }
        wfContext.data.importGenerationSlot = slot
        wfContext.data.importBlueprintRetryMode = undefined
        await new InferBlueprintsPerChapterCommand(
          makeEnforcingMainDeps(slot, slotChapters) as never,
          async request => (await commit(request)) as BlueprintRangeCommitReceipt,
          false,
          true,
        ).execute({ step: {}, context: wfContext, callbacks })
      },
      listBlueprintChapterNumbers: async () => new Set(),
      isAuthorDraftReplaced: async () => false,
      refresh: async () => {},
      completeBatch: async () => ({ cancelApplied: false, run: runState }),
      advanceStage: async (_runId, _from, next) => {
        runState = { ...runState, stage: next }
        return runState
      },
      fail: async () => runState,
      cancelAtBoundary: async () => runState,
      complete: async () => runState,
    }

    await new ImportRunOrchestrator(deps).executeStage('run-adaptive-9ch', 'blueprints', 'importer-adaptive', wfContext, callbacks)

    expect(splitRequests).toHaveLength(2)
    expect(committedAfterLength).toEqual([])
    expect(dispatchedSlots).toEqual([
      [1, 2, 3],
      [1],
      [2, 3],
      [2],
      [3],
      [4],
      [5],
      [6],
      [7],
      [8],
      [9],
    ])
    expect([...committedChapters.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(runState.stage).toBe('refresh')
  })
})
