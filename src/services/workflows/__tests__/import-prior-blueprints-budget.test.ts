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

    const cases: Array<{ label: string; batches: number[][]; includeCandidates: boolean }> = [
      { label: 'single-call full slot with candidates', batches: [[6, 7, 8]], includeCandidates: true },
      { label: 'multi-call slot with candidates', batches: [[6, 7], [8]], includeCandidates: true },
      { label: 'removed model with empty artifacts view', batches: [[6, 7, 8]], includeCandidates: false },
    ]

    for (const scenario of cases) {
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
              return { view, modelId: 'deleted-128k-model', frozenContext: frozen }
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
      expect(context.data.importRecoveryView).toBeUndefined()
      expect(context.data.importRecoveryRemovedModel).toBeUndefined()
    }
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
})
