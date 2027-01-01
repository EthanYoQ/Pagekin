import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureArtifact } from '../../../../../test/helpers/generation-outcome'
import type { BlueprintRangeCommitReceipt, BlueprintRangeCommitRequest } from '../../../../../electron/repositories/blueprint-repository'
import { failureText, importFailureRecordOf, reasonOf, wireFailure } from '../../../../i18n/app-errors'
import { enUS } from '../../../../i18n/messages/en-US'
import { jaJP } from '../../../../i18n/messages/ja-JP'
import { zhCN } from '../../../../i18n/messages/zh-CN'
import { shown } from '../../../../i18n/__tests__/shown-locale'
import type { InterfaceLocale } from '../../../../i18n/types'
import type { ImportGenerationContext, ImportGenerationSlot } from '../../../../shared/import-generation'
import type { ModelProfile, ProjectSessionContext } from '../../../../shared/ipc-channels'
import { useLLMStore } from '../../../../stores/llm-store'
import { useProjectStore } from '../../../../stores/project-store'
import type { WorkflowContext } from '../../../../stores/workflow-store'
import type { GenerationAttemptReceipt } from '../../../generation/generation-harness'
import { ImportBlueprintBatchSplitRequestedError } from '../../import-run-orchestrator'
import { InferBlueprintsPerChapterCommand } from '../import-novel.command'

const originalProject = useProjectStore.getState().currentProject
const originalLLM = useLLMStore.getState()

const SESSION: ProjectSessionContext = {
  projectId: 'proj-1651',
  leaseId: 'lease-1651',
  projectPath: 'C:/import-1651',
}

const HAN = /\p{Script=Han}/u
const BARE_CODE = /\b[a-z]+_[a-z_]+\b|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/u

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
      contextWindowTokens: 32768,
      maxOutputTokens: 8192,
      reasoning: false,
      structuredOutput: true,
      usage: true,
    },
    ...overrides,
  }
}

function makeView(runId: string, rootActionId = 'root-1') {
  return {
    handle: {
      projectId: SESSION.projectId,
      epoch: SESSION.leaseId,
      rootActionId,
      runId,
    },
    status: 'running' as const,
    nonReplayable: false,
    artifacts: [],
  }
}

function makeFrozenContext(
  slot: ImportGenerationSlot,
  chapters: Array<{ number: number; title: string; content: string }>,
): ImportGenerationContext {
  return {
    slot,
    manifestFingerprint: 'a'.repeat(64),
    totalChapters: chapters.length,
    totalWords: chapters.reduce((sum, chapter) => sum + chapter.content.length, 0),
    core: {
      projectName: '测试书',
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
      coreOutline: '',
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
        content: '{{novel_config_summary}}\n{{chapter_content}}',
        systemRole: '结构分析师',
      },
    },
    chapters: chapters.map(chapter => ({
      ...chapter,
      wordCount: chapter.content.length,
      contentFingerprint: String(chapter.number).repeat(64).slice(0, 64),
    })),
  }
}

function makeBlueprintJson(numbers: readonly number[]): string {
  return JSON.stringify({
    blueprints: numbers.map(chapterNumber => ({
      chapterNumber,
      title: `第${chapterNumber}章`,
      role: 'setup',
      purpose: '推进主线冲突',
      keyEvents: `第${chapterNumber}章事件完成`,
      characters: ['主角'],
      relationships: [],
      suspenseHook: '留下悬念',
    })),
  })
}

function makeAttemptReceipt(
  ordinal: number,
  content: string,
  finishReason: 'stop' | 'length',
  options: {
    modelId: string
    maxRequestedOutputTokensPerAttempt: number
    capabilityMaxOutputTokens: number
    reasoning?: boolean | null
    reasoningTokens?: number
    reasoningEvents?: number
  },
): GenerationAttemptReceipt {
  return {
    purpose: 'import-chapter-blueprints',
    visibleArtifact: fixtureArtifact(ordinal + 1, content),
    model: {
      id: options.modelId,
      configurationRevision: 'rev-1',
      endpointFingerprint: 'fp-1',
    },
    capabilities: {
      contextWindowTokens: 32768,
      maxOutputTokens: options.capabilityMaxOutputTokens,
      reasoning: options.reasoning === undefined ? false : options.reasoning,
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
      requestedOutputTokens: Math.min(options.maxRequestedOutputTokensPerAttempt, options.capabilityMaxOutputTokens),
      cumulativeRequestedOutputTokens: (ordinal + 1) * Math.min(options.maxRequestedOutputTokensPerAttempt, options.capabilityMaxOutputTokens),
      maxRequestedOutputTokens: 200000,
      maxRequestedOutputTokensPerAttempt: options.maxRequestedOutputTokensPerAttempt,
      deadlineAt: 9999999999999,
    },
    finishReason,
    ...(options.reasoningEvents !== undefined
      ? {
          diagnostics: {
            startedAt: 1,
            elapsedMs: 1200,
            firstResponseMs: 100,
            lastResponseMs: 1200,
            lastOutputMs: 1200,
            phase: 'complete' as const,
            visibleEvents: 3,
            reasoningEvents: options.reasoningEvents,
          },
        }
      : {}),
    ...(options.reasoningTokens !== undefined
      ? {
          usage: {
            promptTokens: 1000,
            completionTokens: 4000,
            totalTokens: 5000,
            reasoningTokens: options.reasoningTokens,
          },
        }
      : {}),
  }
}

function makeContext(
  slot: ImportGenerationSlot,
  options?: {
    locale?: InterfaceLocale
    purpose?: 'reference' | 'author-manuscript'
    generationModelId?: string
    epoch?: number
  },
): WorkflowContext {
  const locale = options?.locale ?? 'zh-CN'
  return {
    runId: 'workflow-1651',
    projectPath: SESSION.projectPath,
    projectSession: SESSION,
    writingLanguage: 'zh-CN',
    uiLocale: locale === 'zh-CN' ? 'zh-CN' : 'en-US',
    interfaceLocale: shown(locale),
    writingSkills: {},
    cancelled: false,
    ...(options?.generationModelId ? { generationModelId: options.generationModelId } : {}),
    data: {
      importRunPurpose: options?.purpose ?? 'reference',
      importGenerationSlot: slot,
      importRunExecution: { owner: 'importer-1651', epoch: options?.epoch ?? 2 },
    },
  }
}

function makeCommitMock() {
  return vi.fn(async (request: BlueprintRangeCommitRequest) => ({
    operationId: request.operationId,
    idempotent: false,
    startChapter: request.startChapter,
    endChapter: request.endChapter,
    snapshot: request.blueprints.map(blueprint => ({ ...blueprint })),
    characterSyncOperation: { operationId: 'sync-1651', status: 'already-satisfied' },
  }) as unknown as BlueprintRangeCommitReceipt)
}

beforeEach(() => {
  vi.clearAllMocks()
  useProjectStore.setState({
    currentProject: {
      id: SESSION.projectId,
      sessionLease: SESSION.leaseId,
      name: '测试书',
      path: SESSION.projectPath,
      novelConfig: {} as never,
      characterStates: '',
      createdAt: '',
      updatedAt: '',
    },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useProjectStore.setState({ currentProject: originalProject })
  useLLMStore.setState(originalLLM, true)
})

describe('Issue #1651 PR-1B: 渲染端续跑透传最新模型 + 防旧槽毒化 + resetCompactSingle 传播 + 单章超限三语报错', () => {
  it.each([
    ['pendingBlueprintLengthRecovery', true],
    ['empty-slot', false],
  ] as const)('原模型仍注册时在 %s 状态下切换新模型继续导入：透传 preferredModelId 并向 generation:begin 提交新模型', async (_mode, allowSplitHandoff) => {
    const modelA = makeModel({ id: 'model-small', name: 'Small 4K', maxTokens: 4096 })
    const modelB = makeModel({ id: 'model-large', name: 'Large 16K', maxTokens: 16384, capabilities: { contextWindowTokens: 128000, maxOutputTokens: 32768, reasoning: false, structuredOutput: true, usage: true } })
    useLLMStore.setState({
      models: [modelA, modelB],
      defaultModelId: modelA.id,
      stageModelIds: { planning: modelB.id },
    })
    const slot: ImportGenerationSlot = { runId: 'import-run-1', stage: 'blueprints', batchId: '1-1-11111111' }
    const frozen = makeFrozenContext(slot, [{ number: 1, title: '夜雨', content: '第一章正文。' }])
    const readCalls: Array<Record<string, unknown>> = []
    const beginCalls: Array<Record<string, unknown>> = []
    const newView = makeView('run-model-b', 'root-model-b')

    const invoke = vi.fn(async (channel: string, request: unknown) => {
      if (channel === 'import-generation:read') {
        const req = request as { slot: ImportGenerationSlot; runId?: string; recoverPendingBlueprintSplit?: boolean; preferredModelId?: string }
        readCalls.push(req)
        if (!req.runId) return null
        return { view: newView, modelId: modelB.id, frozenContext: frozen }
      }
      if (channel === 'generation:begin') {
        const req = request as Record<string, unknown>
        beginCalls.push(req)
        return newView
      }
      if (channel === 'generation:read') return newView
      if (channel === 'import-generation:execute') {
        const content = makeBlueprintJson([1])
        return {
          run: newView,
          outcome: {
            status: 'completed',
            content,
            finishReason: 'stop',
            receipt: makeAttemptReceipt(0, content, 'stop', {
              modelId: modelB.id,
              maxRequestedOutputTokensPerAttempt: 16384,
              capabilityMaxOutputTokens: 32768,
            }),
          },
        }
      }
      if (channel === 'db:blueprint-character-sync-get') {
        return { status: 'completed', completionReceipt: { operationId: 'sync-1651', status: 'committed' } }
      }
      throw new Error(`unexpected channel: ${channel}`)
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })

    const context = makeContext(slot)
    const commit = makeCommitMock()
    await new InferBlueprintsPerChapterCommand(undefined, commit, false, allowSplitHandoff).execute({
      step: {},
      context,
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    })

    expect(readCalls[0]).toEqual({
      slot,
      ...(allowSplitHandoff ? { recoverPendingBlueprintSplit: true } : {}),
      preferredModelId: modelB.id,
    })
    expect(beginCalls).toHaveLength(1)
    expect(beginCalls[0]?.modelId).toBe(modelB.id)
    expect(context.generationModelId).toBe(modelB.id)
    expect(context.data.importRecoveryModelId).toBeUndefined()
    expect(commit).toHaveBeenCalledOnce()
  })

  it('批 1 为旧模型已完成零网络恢复槽时，按旧模型规划重放且不毒化 context，批 2 切到新模型完成', async () => {
    const modelA = makeModel({
      id: 'model-a-narrow',
      name: 'Narrow 8K',
      maxTokens: 4096,
      capabilities: { contextWindowTokens: 8192, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
    })
    const modelB = makeModel({
      id: 'model-b-wide',
      name: 'Wide 128K',
      maxTokens: 16384,
      capabilities: { contextWindowTokens: 128000, maxOutputTokens: 32768, reasoning: false, structuredOutput: true, usage: true },
    })
    useLLMStore.setState({
      models: [modelA, modelB],
      defaultModelId: modelB.id,
      stageModelIds: {},
    })

    const mediumContent = '甲'.repeat(2800)
    const slot1: ImportGenerationSlot = { runId: 'import-run-2', stage: 'blueprints', batchId: '1-2-11111111.22222222' }
    const slot2: ImportGenerationSlot = { runId: 'import-run-2', stage: 'blueprints', batchId: '3-3-33333333' }
    const frozen1 = makeFrozenContext(slot1, [
      { number: 1, title: '首章', content: mediumContent },
      { number: 2, title: '次章', content: mediumContent },
    ])
    const frozen2 = makeFrozenContext(slot2, [
      { number: 3, title: '三章', content: '第三章正文。' },
    ])
    const slot1View = makeView('run-slot1-model-a', 'root-slot1-a')
    const slot2View = makeView('run-slot2-model-b', 'root-slot2-b')
    const slot1ExecutedOrdinals: Array<{ ordinal: number; chapters: number[] }> = []
    const beginModels: string[] = []
    const readPreferredModels: Array<{ batchId: string; preferredModelId?: string; runId?: string }> = []

    const invoke = vi.fn(async (channel: string, request: unknown) => {
      if (channel === 'import-generation:read') {
        const req = request as { slot: ImportGenerationSlot; runId?: string; preferredModelId?: string }
        readPreferredModels.push({ batchId: req.slot.batchId, preferredModelId: req.preferredModelId, runId: req.runId })
        if (req.slot.batchId === slot1.batchId) {
          return { view: slot1View, modelId: modelA.id, frozenContext: frozen1 }
        }
        if (req.slot.batchId === slot2.batchId) {
          return req.runId ? { view: slot2View, modelId: modelB.id, frozenContext: frozen2 } : null
        }
      }
      if (channel === 'generation:begin') {
        const req = request as { modelId: string }
        beginModels.push(req.modelId)
        return slot2View
      }
      if (channel === 'generation:read') {
        const handle = request as { runId: string }
        return handle.runId === slot1View.handle.runId ? slot1View : slot2View
      }
      if (channel === 'import-generation:execute') {
        const req = request as { handle: { runId: string }; ordinal: number; task: { messages: Array<{ role: string; content: string }> } }
        const userText = req.task.messages.find(message => message.role === 'user')?.content ?? ''
        const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(userText)
        const chapters = match ? match[1]!.split('、').map(Number) : []
        if (req.handle.runId === slot1View.handle.runId) {
          slot1ExecutedOrdinals.push({ ordinal: req.ordinal, chapters })
          const content = makeBlueprintJson(chapters)
          return {
            run: slot1View,
            outcome: {
              status: 'completed',
              content,
              finishReason: 'stop',
              receipt: makeAttemptReceipt(req.ordinal, content, 'stop', {
                modelId: modelA.id,
                maxRequestedOutputTokensPerAttempt: 4096,
                capabilityMaxOutputTokens: 4096,
              }),
            },
          }
        }
        const content = makeBlueprintJson(chapters)
        return {
          run: slot2View,
          outcome: {
            status: 'completed',
            content,
            finishReason: 'stop',
            receipt: makeAttemptReceipt(req.ordinal, content, 'stop', {
              modelId: modelB.id,
              maxRequestedOutputTokensPerAttempt: 16384,
              capabilityMaxOutputTokens: 32768,
            }),
          },
        }
      }
      if (channel === 'db:blueprint-character-sync-get') {
        return { status: 'completed', completionReceipt: { operationId: 'sync-1651', status: 'committed' } }
      }
      throw new Error(`unexpected channel: ${channel}`)
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })

    const sharedContext = makeContext(slot1)
    const commit1 = makeCommitMock()
    await new InferBlueprintsPerChapterCommand(undefined, commit1, false, true).execute({
      step: {},
      context: sharedContext,
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    })

    expect(slot1ExecutedOrdinals).toEqual([
      { ordinal: 0, chapters: [1] },
      { ordinal: 1, chapters: [2] },
    ])
    expect(beginModels).toEqual([])
    expect(sharedContext.generationModelId).toBeUndefined()
    expect(sharedContext.data.importRecoveryModelId).toBeUndefined()

    sharedContext.data.importGenerationSlot = slot2
    const commit2 = makeCommitMock()
    await new InferBlueprintsPerChapterCommand(undefined, commit2, false, true).execute({
      step: {},
      context: sharedContext,
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    })

    expect(readPreferredModels.filter(entry => !entry.runId)).toEqual([
      { batchId: slot1.batchId, preferredModelId: modelB.id, runId: undefined },
      { batchId: slot2.batchId, preferredModelId: modelB.id, runId: undefined },
    ])
    expect(beginModels).toEqual([modelB.id])
    expect(sharedContext.generationModelId).toBe(modelB.id)
    expect(sharedContext.data.importRecoveryModelId).toBeUndefined()
    expect(commit1).toHaveBeenCalledOnce()
    expect(commit2).toHaveBeenCalledOnce()
  })

  it('advanceMainGenerationRun 命中主进程 resetCompactSingle 后以正常契约重试，不白烧 compact-single', async () => {
    const modelA = makeModel({ id: 'model-upgradable', name: 'Upgradable Model', maxTokens: 16384, capabilities: { contextWindowTokens: 65536, maxOutputTokens: 32768, reasoning: false, structuredOutput: true, usage: true } })
    useLLMStore.setState({ models: [modelA], defaultModelId: modelA.id, stageModelIds: {} })
    const slot: ImportGenerationSlot = { runId: 'import-run-3', stage: 'blueprints', batchId: '1-1-11111111' }
    const frozen = makeFrozenContext(slot, [{ number: 1, title: '升配章', content: '第一章正文。' }])
    const initialView = makeView('run-initial', 'root-old')
    const upgradedView = makeView('run-upgraded', 'root-new')
    const promptsSent: string[] = []
    const beginRequests: Array<Record<string, unknown>> = []
    let readBeforeBeginCount = 0

    const invoke = vi.fn(async (channel: string, request: unknown) => {
      if (channel === 'import-generation:read') {
        const req = request as { slot: ImportGenerationSlot; runId?: string }
        if (!req.runId) {
          readBeforeBeginCount += 1
          return readBeforeBeginCount === 1
            ? { view: initialView, modelId: modelA.id, frozenContext: frozen }
            : null
        }
        return {
          view: upgradedView,
          modelId: modelA.id,
          frozenContext: frozen,
        }
      }
      if (channel === 'generation:begin') {
        beginRequests.push(request as Record<string, unknown>)
        return upgradedView
      }
      if (channel === 'generation:read') {
        const handle = request as { runId: string }
        return handle.runId === initialView.handle.runId ? initialView : upgradedView
      }
      if (channel === 'import-generation:execute') {
        const req = request as { handle: { runId: string }; ordinal: number; task: { messages: Array<{ role: string; content: string }> } }
        promptsSent.push(req.task.messages.map(message => message.content).join('\n'))
        if (req.handle.runId === initialView.handle.runId) {
          return {
            run: initialView,
            outcome: {
              status: 'incomplete',
              content: '{"blueprints":[{"chapterNumber":1',
              finishReason: 'length',
              receipt: makeAttemptReceipt(0, '{"blueprints":[{"chapterNumber":1', 'length', {
                modelId: modelA.id,
                maxRequestedOutputTokensPerAttempt: 4096,
                capabilityMaxOutputTokens: 32768,
              }),
            },
          }
        }
        const content = makeBlueprintJson([1])
        return {
          run: upgradedView,
          outcome: {
            status: 'completed',
            content,
            finishReason: 'stop',
            receipt: makeAttemptReceipt(0, content, 'stop', {
              modelId: modelA.id,
              maxRequestedOutputTokensPerAttempt: 16384,
              capabilityMaxOutputTokens: 32768,
            }),
          },
        }
      }
      if (channel === 'db:blueprint-character-sync-get') {
        return { status: 'completed', completionReceipt: { operationId: 'sync-1651', status: 'committed' } }
      }
      throw new Error(`unexpected channel: ${channel}`)
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })

    const log = vi.fn()
    const commit = makeCommitMock()
    await new InferBlueprintsPerChapterCommand(undefined, commit, false, true).execute({
      step: {},
      context: makeContext(slot),
      callbacks: { log, appendText: vi.fn(), setProgress: vi.fn() },
    })

    expect(beginRequests).toHaveLength(1)
    expect(beginRequests[0]?.importBlueprintRetryMode).toBe('compact-single')
    expect(promptsSent).toHaveLength(2)
    expect(promptsSent[1]).not.toContain('【精简输出要求】')
    expect(log.mock.calls.flat().join('\n')).not.toContain('执行精简重试')
    expect(commit).toHaveBeenCalledOnce()
  })

  it.each([
    ['zh-CN', 'author-manuscript', '第3章', 'DeepSeek-R1', '输出上限（4096）', '含思考', '到设置', '原稿已保存，还差蓝图'],
    ['en-US', 'reference', 'Chapter 3', 'DeepSeek-R1', '4096', 'reasoning', 'Continue import', 'Some blueprints are still missing'],
    ['ja-JP', 'author-manuscript', '第3章', 'DeepSeek-R1', '4096', '思考', '取り込みを再開', 'ブループリントが一部未作成です'],
  ] as const)('单章超限在 %s（%s）返回精准三语报错（含章号、模型名、实际单次输出上限、思考原因与设置入口），不退回泛化文案', async (
    locale,
    purpose,
    expectedChapter,
    expectedModel,
    expectedLimit,
    expectedReasoning,
    expectedAction,
    forbiddenFallback,
  ) => {
    const model = makeModel({
      id: 'ds-r1',
      name: 'DeepSeek-R1',
      maxTokens: 4096,
      capabilities: {
        contextWindowTokens: 65536,
        maxOutputTokens: 16384,
        reasoning: true,
        structuredOutput: true,
        usage: true,
      },
    })
    useLLMStore.setState({ models: [model], defaultModelId: model.id, stageModelIds: {} })
    const slot: ImportGenerationSlot = { runId: 'import-run-4', stage: 'blueprints', batchId: '3-3-33333333' }
    const frozen = makeFrozenContext(slot, [{ number: 3, title: '深渊', content: '第三章正文。' }])
    const view1 = makeView('run-r1-1', 'root-r1')
    const view2 = makeView('run-r1-2', 'root-r1')
    let beginCount = 0

    const invoke = vi.fn(async (channel: string, request: unknown) => {
      if (channel === 'import-generation:read') {
        const req = request as { runId?: string }
        if (!req.runId) return null
        return {
          view: req.runId === view2.handle.runId ? view2 : view1,
          modelId: model.id,
          frozenContext: frozen,
          ...(req.runId === view2.handle.runId ? { blueprintRetryMode: 'compact-single' as const } : {}),
        }
      }
      if (channel === 'generation:begin') {
        beginCount += 1
        return beginCount === 1 ? view1 : view2
      }
      if (channel === 'generation:read') {
        const handle = request as { runId: string }
        return handle.runId === view2.handle.runId ? view2 : view1
      }
      if (channel === 'import-generation:execute') {
        const req = request as { handle: { runId: string } }
        const activeView = req.handle.runId === view2.handle.runId ? view2 : view1
        return {
          run: activeView,
          outcome: {
            status: 'incomplete',
            content: '{"blueprints":[{"chapterNumber":3',
            finishReason: 'length',
            receipt: makeAttemptReceipt(0, '{"blueprints":[{"chapterNumber":3', 'length', {
              modelId: model.id,
              maxRequestedOutputTokensPerAttempt: 4096,
              capabilityMaxOutputTokens: 16384,
              reasoning: true,
              reasoningEvents: 14,
            }),
          },
        }
      }
      throw new Error(`unexpected channel: ${channel}`)
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })

    const log = vi.fn()
    const caught = await new InferBlueprintsPerChapterCommand(undefined, undefined, false, true).execute({
      step: {},
      context: makeContext(slot, { locale, purpose }),
      callbacks: { log, appendText: vi.fn(), setProgress: vi.fn() },
    }).then(() => null, error => error)

    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toContain(expectedChapter)
    expect(message).toContain(expectedModel)
    expect(message).toContain(expectedLimit)
    expect(message).toContain(expectedReasoning)
    expect(message).toContain(expectedAction)
    expect(message).not.toContain(forbiddenFallback)
    expect(message).not.toMatch(/[{}]/u)
    if (locale === 'zh-CN') {
      expect(message).not.toContain('/')
      expect(message).toContain('关思考')
      expect(message).toContain('换模型')
      expect(message).not.toContain('思考占额')
    }
    if (locale === 'en-US') {
      expect(message).not.toMatch(HAN)
      expect(message).not.toMatch(BARE_CODE)
    }

    const persisted = wireFailure(importFailureRecordOf(reasonOf(caught)))
    expect(failureText(shown(locale), persisted)).toBe(message)

    const logText = log.mock.calls.flat().join('\n')
    expect(logText).toContain(locale === 'zh-CN' ? '第 3 章' : 'Chapter 3')
    expect(logText).toContain('4096')
    expect(logText).toContain('DeepSeek-R1')
  })

  it('单章超限按 min(capabilities.maxOutputTokens, maxTokens) 展示真实生效上限，且非思考模型不误报关思考', async () => {
    const model = makeModel({
      id: 'std-model',
      name: 'Standard 8K',
      maxTokens: 16384,
      capabilities: {
        contextWindowTokens: 65536,
        maxOutputTokens: 8192,
        reasoning: false,
        structuredOutput: true,
        usage: true,
      },
    })
    useLLMStore.setState({ models: [model], defaultModelId: model.id, stageModelIds: {} })
    const slot: ImportGenerationSlot = { runId: 'import-run-5', stage: 'blueprints', batchId: '2-2-22222222' }
    const frozen = makeFrozenContext(slot, [{ number: 2, title: '山谷', content: '第二章正文。' }])
    const view = makeView('run-compact-already', 'root-std')

    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'import-generation:read') {
        return { view, modelId: model.id, frozenContext: frozen, blueprintRetryMode: 'compact-single' as const }
      }
      if (channel === 'generation:read') return view
      if (channel === 'import-generation:execute') {
        return {
          run: view,
          outcome: {
            status: 'incomplete',
            content: '{"blueprints":[{"chapterNumber":2',
            finishReason: 'length',
            receipt: makeAttemptReceipt(0, '{"blueprints":[{"chapterNumber":2', 'length', {
              modelId: model.id,
              maxRequestedOutputTokensPerAttempt: 16384,
              capabilityMaxOutputTokens: 8192,
              reasoning: false,
              reasoningEvents: 0,
            }),
          },
        }
      }
      throw new Error(`unexpected channel: ${channel}`)
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })

    const caught = await new InferBlueprintsPerChapterCommand(undefined, undefined, false, true).execute({
      step: {},
      context: makeContext(slot, { locale: 'zh-CN' }),
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    }).then(() => null, error => error)

    expect((caught as Error).message).toContain('第2章')
    expect((caught as Error).message).toContain('Standard 8K')
    expect((caught as Error).message).toContain('输出上限（8192）')
    expect((caught as Error).message).toContain('到设置')
    expect((caught as Error).message).not.toContain('16384')
    expect((caught as Error).message).not.toContain('关思考')
    expect((caught as Error).message).not.toContain('含思考')
  })

  it.each([
    [
      '硅基流动/自定义思考模型（usage 缺失、capabilities.reasoning=null、diagnostics.reasoningEvents=12）命中思考分支',
      { reasoning: null, reasoningEvents: 12, reasoningOverride: 'auto' as const },
      true,
    ],
    [
      '官方预设思考模型已关思考（usage 缺失、capabilities.reasoning=true、diagnostics.reasoningEvents=0、reasoningOverride=off）走标准分支',
      { reasoning: true, reasoningEvents: 0, reasoningOverride: 'off' as const },
      false,
    ],
    [
      '官方预设思考模型缺少单次尝试思考证据（usage 缺失、capabilities.reasoning=true、diagnostics 缺失）走标准分支',
      { reasoning: true, reasoningEvents: undefined, reasoningOverride: 'auto' as const },
      false,
    ],
  ] as const)('按主进程真实 outcomeOf 回执判定思考分支：%s', async (_label, scenario, expectReasoning) => {
    const model = makeModel({
      id: 'siliconflow-v4',
      name: 'DeepSeek-V4-Flash',
      maxTokens: 4096,
      reasoningOverride: scenario.reasoningOverride,
      capabilities: {
        contextWindowTokens: 65536,
        maxOutputTokens: 16384,
        reasoning: scenario.reasoning === true,
        structuredOutput: true,
        usage: true,
      },
    })
    useLLMStore.setState({ models: [model], defaultModelId: model.id, stageModelIds: {} })
    const slot: ImportGenerationSlot = { runId: 'import-run-reasoning', stage: 'blueprints', batchId: '4-4-44444444' }
    const frozen = makeFrozenContext(slot, [{ number: 4, title: '迷雾', content: '第四章正文。' }])
    const view = makeView('run-reasoning-evidence', 'root-reasoning')

    vi.stubGlobal('window', {
      aiNovelAPI: {
        on: () => () => {},
        invoke: vi.fn(async (channel: string) => {
          if (channel === 'import-generation:read') {
            return { view, modelId: model.id, frozenContext: frozen, blueprintRetryMode: 'compact-single' as const }
          }
          if (channel === 'generation:read') return view
          if (channel === 'import-generation:execute') {
            return {
              run: view,
              outcome: {
                status: 'incomplete',
                content: '{"blueprints":[{"chapterNumber":4',
                finishReason: 'length',
                receipt: makeAttemptReceipt(0, '{"blueprints":[{"chapterNumber":4', 'length', {
                  modelId: model.id,
                  maxRequestedOutputTokensPerAttempt: 4096,
                  capabilityMaxOutputTokens: 16384,
                  reasoning: scenario.reasoning,
                  ...(scenario.reasoningEvents !== undefined ? { reasoningEvents: scenario.reasoningEvents } : {}),
                }),
              },
            }
          }
          throw new Error(`unexpected channel: ${channel}`)
        }),
      },
    })

    const caught = await new InferBlueprintsPerChapterCommand(undefined, undefined, false, true).execute({
      step: {},
      context: makeContext(slot, { locale: 'zh-CN' }),
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    }).then(() => null, error => error)

    const message = (caught as Error).message
    expect(message).toContain('第4章')
    expect(message).toContain('DeepSeek-V4-Flash')
    expect(message).toContain('输出上限（4096）')
    expect(message).toContain('到设置')
    if (expectReasoning) {
      expect(message).toContain('含思考')
      expect(message).toContain('关思考')
      expect(message).toContain('换模型')
      expect(message).not.toContain('思考占额')
    } else {
      expect(message).not.toContain('含思考')
      expect(message).not.toContain('关思考')
    }
  })

  it.each([
    ['隐藏思考模型（outcomeOf 无 usage、reasoningEvents=0、budgetDiagnostics.actual 按 Gemini 分别计费为 completion=0, reasoning=4096, total=4996）回填 usage 并命中思考超限文案', 0, 4096, true],
    ['非隐藏思考模型（outcomeOf 无 usage、reasoningEvents=0、budgetDiagnostics.actual 为 completion=4096, reasoning=0, total=4996）走标准超限文案', 4096, 0, false],
  ] as const)('从 receipt.run.budgetDiagnostics 回填 usage：%s', async (_label, actualCompletion, actualReasoning, expectReasoning) => {
    const model = makeModel({
      id: 'gemini-2.5-flash',
      name: 'Gemini 2.5 Flash',
      provider: 'gemini',
      protocol: 'gemini',
      maxTokens: 4096,
      capabilities: {
        contextWindowTokens: 128000,
        maxOutputTokens: 8192,
        reasoning: true,
        structuredOutput: true,
        usage: true,
      },
    })
    useLLMStore.setState({ models: [model], defaultModelId: model.id, stageModelIds: {} })
    const slot: ImportGenerationSlot = { runId: 'import-run-hidden-reasoning', stage: 'blueprints', batchId: '5-5-55555555' }
    const frozen = makeFrozenContext(slot, [{ number: 5, title: '暗涌', content: '第五章正文。' }])
    const attemptReceipt = makeAttemptReceipt(0, actualCompletion === 0 ? '' : '{"blueprints":[{"chapterNumber":5', 'length', {
      modelId: model.id,
      maxRequestedOutputTokensPerAttempt: 4096,
      capabilityMaxOutputTokens: 8192,
      reasoning: true,
      reasoningEvents: 0,
    })
    const viewWithBudgetDiagnostics = {
      ...makeView('run-hidden-reasoning', 'root-hidden-reasoning'),
      budgetDiagnostics: [
        {
          attemptId: attemptReceipt.visibleArtifact.attemptId,
          runId: 'run-hidden-reasoning',
          requestedOutputTokens: 4096,
          reservedTokens: 4096,
          actual: {
            input: 900,
            completion: actualCompletion,
            reasoning: actualReasoning,
            total: 900 + actualCompletion + actualReasoning,
          },
          actualState: 'settled' as const,
          finishReason: 'length',
          failureCode: null,
          reasons: [],
        },
      ],
    }

    vi.stubGlobal('window', {
      aiNovelAPI: {
        on: () => () => {},
        invoke: vi.fn(async (channel: string) => {
          if (channel === 'import-generation:read') {
            return { view: viewWithBudgetDiagnostics, modelId: model.id, frozenContext: frozen, blueprintRetryMode: 'compact-single' as const }
          }
          if (channel === 'generation:read') return viewWithBudgetDiagnostics
          if (channel === 'import-generation:execute') {
            return {
              run: viewWithBudgetDiagnostics,
              outcome: {
                status: 'incomplete',
                content: '{"blueprints":[{"chapterNumber":5',
                finishReason: 'length',
                receipt: attemptReceipt,
              },
            }
          }
          throw new Error(`unexpected channel: ${channel}`)
        }),
      },
    })

    const caught = await new InferBlueprintsPerChapterCommand(undefined, undefined, false, true).execute({
      step: {},
      context: makeContext(slot, { locale: 'zh-CN' }),
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    }).then(() => null, error => error)

    const message = (caught as Error).message
    expect(message).toContain('第5章')
    expect(message).toContain('Gemini 2.5 Flash')
    expect(message).toContain('输出上限（4096）')
    if (expectReasoning) {
      expect(message).toContain('含思考')
      expect(message).toContain('关思考')
      expect(message).toContain('换模型')
    } else {
      expect(message).not.toContain('含思考')
      expect(message).not.toContain('关思考')
    }
  })

  it('多批 50 章导入在第 4 章单章超限时精准报第4章而非第4–50章', async () => {
    const model = makeModel({
      id: 'batch-50-model',
      name: 'Batch 8K',
      maxTokens: 8192,
      capabilities: {
        contextWindowTokens: 128000,
        maxOutputTokens: 8192,
        reasoning: false,
        structuredOutput: true,
        usage: true,
      },
    })
    useLLMStore.setState({ models: [model], defaultModelId: model.id, stageModelIds: {} })
    const chapters = Array.from({ length: 50 }, (_, index) => ({
      number: index + 1,
      title: `第${index + 1}章`,
      content: `第${index + 1}章正文。`,
      wordCount: 8,
    }))
    let callCount = 0
    const complete = vi.fn(async (task: { messages: readonly { role: string; content: string }[] }) => {
      callCount += 1
      const userText = task.messages.find(message => message.role === 'user')?.content ?? ''
      const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(userText)
      const requested = match ? match[1]!.split('、').map(Number) : []
      if (requested.every(number => number <= 3)) {
        const content = makeBlueprintJson(requested)
        return {
          status: 'completed' as const,
          content,
          finishReason: 'stop' as const,
          receipt: makeAttemptReceipt(callCount - 1, content, 'stop', {
            modelId: model.id,
            maxRequestedOutputTokensPerAttempt: 8192,
            capabilityMaxOutputTokens: 8192,
            reasoning: false,
            reasoningEvents: 0,
          }),
        }
      }
      return {
        status: 'incomplete' as const,
        content: '{"blueprints":[',
        finishReason: 'length' as const,
        receipt: makeAttemptReceipt(callCount - 1, '{"blueprints":[', 'length', {
          modelId: model.id,
          maxRequestedOutputTokensPerAttempt: 8192,
          capabilityMaxOutputTokens: 8192,
          reasoning: false,
          reasoningEvents: 0,
        }),
      }
    })
    const slot50: ImportGenerationSlot = { runId: 'import-run-50', stage: 'blueprints', batchId: '1-50-batch' }
    const frozen50 = makeFrozenContext(slot50, chapters)
    const context: WorkflowContext = {
      runId: 'workflow-50-chapters',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      writingSkills: {},
      cancelled: false,
      generationModelId: model.id,
      data: {
        importRunPurpose: 'reference',
        importGenerationSlot: slot50,
        importRunExecution: { owner: 'importer-50', epoch: 1 },
        importGenerationContext: frozen50,
        chapters,
      },
    }

    const caught = await new InferBlueprintsPerChapterCommand({
      createRuntime: async () => ({
        execute: operation => operation({ session: { complete } }),
        close: async () => {},
      }),
    }).execute({
      step: {},
      context,
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    }).then(() => null, error => error)

    const message = (caught as Error).message
    expect(message).toContain('第4章')
    expect(message).not.toContain('4–50')
    expect(message).not.toContain('第4–')
    expect(message).toContain('Batch 8K')
    expect(message).toContain('输出上限（8192）')
    expect(message).toContain('到设置')
  })

  it.each([
    ['zh-CN', '第1–3章', '到设置'],
    ['en-US', 'Chapters 1–3', 'Continue import'],
    ['ja-JP', '第1–3章', '取り込みを再開'],
  ] as const)('多章未交接超限在 %s 下精准显示章区间（%s）并可持久化往返', async (locale, expectedRange, expectedAction) => {
    const model = makeModel({ id: 'range-model', name: 'Range 4K', maxTokens: 4096 })
    useLLMStore.setState({ models: [model], defaultModelId: model.id, stageModelIds: {} })
    const slot: ImportGenerationSlot = { runId: 'import-run-range', stage: 'blueprints', batchId: '1-3-11111111.22222222.33333333' }
    const frozen = makeFrozenContext(slot, [
      { number: 1, title: '一', content: '一章。' },
      { number: 2, title: '二', content: '二章。' },
      { number: 3, title: '三', content: '三章。' },
    ])
    const view = makeView('run-range', 'root-range')

    vi.stubGlobal('window', {
      aiNovelAPI: {
        on: () => () => {},
        invoke: vi.fn(async (channel: string) => {
          if (channel === 'import-generation:read') return { view, modelId: model.id, frozenContext: frozen }
          if (channel === 'generation:read') return view
          if (channel === 'import-generation:execute') {
            return {
              run: view,
              outcome: {
                status: 'incomplete',
                content: '{"blueprints":[',
                finishReason: 'length',
                receipt: makeAttemptReceipt(0, '{"blueprints":[', 'length', {
                  modelId: model.id,
                  maxRequestedOutputTokensPerAttempt: 4096,
                  capabilityMaxOutputTokens: 8192,
                  reasoningEvents: 0,
                }),
              },
            }
          }
          throw new Error(`unexpected channel: ${channel}`)
        }),
      },
    })

    const caught = await new InferBlueprintsPerChapterCommand(undefined, undefined, false, false).execute({
      step: {},
      context: makeContext(slot, { locale }),
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    }).then(() => null, error => error)

    const message = (caught as Error).message
    expect(message).toContain(expectedRange)
    expect(message).toContain('Range 4K')
    expect(message).toContain('4096')
    expect(message).toContain(expectedAction)
    if (locale === 'zh-CN') {
      expect(message).toContain('输出上限（4096）')
      expect(message).not.toContain('/')
    }
    const persisted = wireFailure(importFailureRecordOf(reasonOf(caught)))
    expect(failureText(shown(locale), persisted)).toBe(message)
  })

  it('全部 16 条蓝图输出超限中文文案满足 30 字内、零斜杠、含输出上限与到设置，且三语占位符严格对齐', () => {
    const keys = Object.keys(zhCN).filter(key => key.startsWith('error.importBlueprintOutputLimit')) as Array<keyof typeof zhCN>
    expect(keys).toHaveLength(16)
    const placeholdersOf = (copy: string) => [...copy.matchAll(/\{(\w+)\}/gu)].map(match => match[1]!).sort()
    const copyLength = (copy: string) => [...copy.replace(/\$?\{[^{}]*\}/gu, 'x')].length

    for (const key of keys) {
      const zh = zhCN[key]
      const en = enUS[key]
      const ja = jaJP[key]
      expect(copyLength(zh), `${key}: ${zh}`).toBeLessThanOrEqual(30)
      expect(zh, key).toContain('输出上限')
      expect(zh, key).toContain('到设置')
      expect(zh, key).not.toContain('/')
      expect(zh, key).not.toContain('思考占额')
      if (key.endsWith('Reasoning')) {
        expect(zh, key).toContain('含思考')
        expect(zh, key).toContain('关思考')
        expect(zh, key).toContain('换模型')
      }
      if (key.slice('error.importBlueprintOutputLimit'.length).includes('Limit')) expect(zh, key).toContain('（{limit}）')
      expect(placeholdersOf(en), key).toEqual(placeholdersOf(zh))
      expect(placeholdersOf(ja), key).toEqual(placeholdersOf(zh))
    }
  })

  it('同模型未升配场景回归：保留 #1622 多章拆批交接、单章 compact-single 与同底层模型防绕过语义', async () => {
    const modelA = makeModel({ id: 'model-a', name: 'Model A', maxTokens: 4096 })
    const modelACopy = makeModel({ id: 'model-a-copy', name: 'Model A Copy', modelName: 'model-a', maxTokens: 4096 })
    useLLMStore.setState({ models: [modelA, modelACopy], defaultModelId: modelA.id, stageModelIds: {} })

    const multiSlot: ImportGenerationSlot = { runId: 'import-run-6', stage: 'blueprints', batchId: '1-3-11111111.22222222.33333333' }
    const multiFrozen = makeFrozenContext(multiSlot, [
      { number: 1, title: '一', content: '一章。' },
      { number: 2, title: '二', content: '二章。' },
      { number: 3, title: '三', content: '三章。' },
    ])
    const multiView = makeView('run-multi', 'root-multi')
    const splitCalls: unknown[] = []

    vi.stubGlobal('window', {
      aiNovelAPI: {
        on: () => () => {},
        invoke: vi.fn(async (channel: string, request: unknown) => {
          if (channel === 'import-generation:read') return { view: multiView, modelId: modelA.id, frozenContext: multiFrozen }
          if (channel === 'generation:read') return multiView
          if (channel === 'import-generation:execute') {
            return {
              run: multiView,
              outcome: {
                status: 'incomplete',
                content: '{"blueprints":[',
                finishReason: 'length',
                receipt: makeAttemptReceipt(0, '{"blueprints":[', 'length', {
                  modelId: modelA.id,
                  maxRequestedOutputTokensPerAttempt: 4096,
                  capabilityMaxOutputTokens: 8192,
                }),
              },
            }
          }
          if (channel === 'import-generation:split-blueprint-slot') {
            splitCalls.push(request)
            return { retired: true, splitAt: 1 }
          }
          throw new Error(`unexpected channel: ${channel}`)
        }),
      },
    })

    const splitError = await new InferBlueprintsPerChapterCommand(undefined, undefined, false, true).execute({
      step: {},
      context: makeContext(multiSlot),
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    }).then(() => null, error => error)
    expect(splitError).toBeInstanceOf(ImportBlueprintBatchSplitRequestedError)
    expect((splitError as ImportBlueprintBatchSplitRequestedError).splitAt).toBe(1)
    expect(splitCalls).toHaveLength(1)

    useLLMStore.setState({ models: [modelA, modelACopy], defaultModelId: modelACopy.id, stageModelIds: {} })
    const singleSlot: ImportGenerationSlot = { runId: 'import-run-6', stage: 'blueprints', batchId: '1-1-11111111' }
    const singleFrozen = makeFrozenContext(singleSlot, [{ number: 1, title: '一', content: '一章。' }])
    const pendingView = makeView('run-single-old', 'root-single')
    const compactView = makeView('run-single-compact', 'root-single')
    const singlePrompts: string[] = []
    const singleBegins: Array<Record<string, unknown>> = []
    let singleReads = 0

    vi.stubGlobal('window', {
      aiNovelAPI: {
        on: () => () => {},
        invoke: vi.fn(async (channel: string, request: unknown) => {
          if (channel === 'import-generation:read') {
            const req = request as { runId?: string }
            if (!req.runId) {
              singleReads += 1
              return singleReads === 1
                ? { view: pendingView, modelId: modelA.id, frozenContext: singleFrozen }
                : null
            }
            return {
              view: compactView,
              modelId: modelACopy.id,
              frozenContext: singleFrozen,
              blueprintRetryMode: 'compact-single' as const,
            }
          }
          if (channel === 'generation:begin') {
            singleBegins.push(request as Record<string, unknown>)
            return compactView
          }
          if (channel === 'generation:read') {
            const handle = request as { runId: string }
            return handle.runId === pendingView.handle.runId ? pendingView : compactView
          }
          if (channel === 'import-generation:execute') {
            const req = request as { handle: { runId: string }; task: { messages: Array<{ role: string; content: string }> } }
            singlePrompts.push(req.task.messages.map(message => message.content).join('\n'))
            if (req.handle.runId === pendingView.handle.runId) {
              return {
                run: pendingView,
                outcome: {
                  status: 'incomplete',
                  content: '{"blueprints":[{"chapterNumber":1',
                  finishReason: 'length',
                  receipt: makeAttemptReceipt(0, '{"blueprints":[{"chapterNumber":1', 'length', {
                    modelId: modelA.id,
                    maxRequestedOutputTokensPerAttempt: 4096,
                    capabilityMaxOutputTokens: 8192,
                  }),
                },
              }
            }
            const content = makeBlueprintJson([1])
            return {
              run: compactView,
              outcome: {
                status: 'completed',
                content,
                finishReason: 'stop',
                receipt: makeAttemptReceipt(0, content, 'stop', {
                  modelId: modelACopy.id,
                  maxRequestedOutputTokensPerAttempt: 4096,
                  capabilityMaxOutputTokens: 8192,
                }),
              },
            }
          }
          if (channel === 'db:blueprint-character-sync-get') {
            return { status: 'completed', completionReceipt: { operationId: 'sync-1651', status: 'committed' } }
          }
          throw new Error(`unexpected channel: ${channel}`)
        }),
      },
    })

    const commit = makeCommitMock()
    await new InferBlueprintsPerChapterCommand(undefined, commit, false, true).execute({
      step: {},
      context: makeContext(singleSlot),
      callbacks: { log: vi.fn(), appendText: vi.fn(), setProgress: vi.fn() },
    })

    expect(singleBegins).toHaveLength(1)
    expect(singleBegins[0]).toMatchObject({
      modelId: modelACopy.id,
      importBlueprintRetryMode: 'compact-single',
    })
    expect(singlePrompts).toHaveLength(2)
    expect(singlePrompts[1]).toContain('【精简输出要求】')
    expect(commit).toHaveBeenCalledOnce()
  })
})
