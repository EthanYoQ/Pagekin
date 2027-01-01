import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useProjectStore } from '../../../../stores/project-store'
import { globalEventBus } from '../../../../shared/event-bus'
import { decodeBlueprintSemanticPayload } from '../../../../shared/blueprint-semantic-contract'
import { buildManuscriptCastIndex } from '../../../../shared/import-cast-index'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import type { StepCallbacks, WorkflowContext } from '../../../../stores/workflow-store'
import {
  InferBlueprintsPerChapterCommand as RuntimeInferBlueprintsPerChapterCommand,
  InferGlobalSettingsCommand as RuntimeInferGlobalSettingsCommand,
} from '../import-novel.command'
import { ImportBlueprintBatchSplitRequestedError } from '../../import-run-orchestrator'
import { IMPORT_CARD_RECOVERY_PURPOSE } from '../import-inference-contract'
import { fakeLeaseModelId, useFakeModelStream, workflowRuntimeDependencies, type FakeGenerateStream } from './workflow-generation-runtime.fixture'
import { failureText, importStopFailure } from '../../../../i18n/app-errors'
import { contextLengthRejectingDependencies } from './context-length-runtime.fixture'
import { isWorkflowCancellation } from '../../workflow-cancellation'
import { GenerationHarnessError } from '../../../generation/generation-harness'
import { closedNovelConfig, unclosedNovelConfig } from '../../__tests__/import-inference-syntax.fixture'
import { shown } from '../../../../i18n/__tests__/shown-locale'
import type { BlueprintRangeCommitReceipt, BlueprintRangeCommitRequest } from '../../../../../electron/repositories/blueprint-repository'

class InferBlueprintsPerChapterCommand extends RuntimeInferBlueprintsPerChapterCommand {
  constructor() { super(workflowRuntimeDependencies) }
}

class InferGlobalSettingsCommand extends RuntimeInferGlobalSettingsCommand {
  constructor() { super(workflowRuntimeDependencies) }
}

const callbacks: StepCallbacks = {
  log: vi.fn(),
  setProgress: vi.fn(),
  appendText: vi.fn(),
}
const originalGenerateStream = useFakeModelStream.getState().generateStream
const originalDefaultModelId = useLLMStore.getState().defaultModelId
const originalLocale = useLocaleStore.getState().locale
const CJK_TEXT = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u

function stripExactPayloads(request: string, payloads: readonly string[]): string {
  return payloads.reduce(
    (copy, payload) => payload ? copy.replaceAll(payload, '<USER_OR_MODEL_PAYLOAD>') : copy,
    request,
  )
}

function createContext(): WorkflowContext {
  return {
    runId: 'test-run',
    projectPath: 'C:\\tmp\\vela-import-test',
    projectSession: {
      projectId: 'project-1',
      leaseId: 'lease-project-1',
      projectPath: 'C:\\tmp\\vela-import-test',
    },
    writingLanguage: 'zh-CN',
    uiLocale: 'zh-CN', interfaceLocale: shown('zh-CN'),
    writingSkills: {},
    data: {
      novelConfigSummary: '类型: 玄幻',
      chapters: [
        {
          number: 1,
          title: '启程',
          content: '主角在雨夜发现异常，并踏上旅程。',
          wordCount: 18,
        },
      ],
    },
    cancelled: false,
  }
}

function validInference() {
  const card = (name: string, role: 'protagonist' | 'supporting' | 'antagonist') => ({
    name,
    role,
    gender: '未知',
    age: 18,
    appearance: '外貌明确',
    personality: '性格明确',
    background: '背景明确',
    abilities: '能力明确',
    motivation: '动机明确',
    relationships: [],
    arc: '角色弧光',
    notes: '待确认',
    currentState: {
      location: '城中',
      powerLevel: '普通',
      physicalState: '正常',
      mentalState: '警觉',
      keyItems: '无',
      recentEvents: '启程',
      updatedAtChapter: 1,
    },
  })
  return {
    novelConfig: {
      genre: '现实',
      subGenre: '讽刺',
      targetAudience: '通用',
      plotStructure: 'three_act',
      narrativePOV: 'third_limited',
      coreOutline: '主角在冲突中逐步认识世界。',
      worldSetting: '现实社会。',
      goldenFinger: '无。',
      protagonistProfile: '敏感而倔强。',
      globalGuidance: '保持克制叙事。',
    },
    architectureFiles: {
      premise: '个人与环境持续冲突。',
      worldbuilding: '现实社会结构。',
      synopsis: '主角经历挫折并作出选择。',
    },
    characterCards: [
      card('陆舟', 'protagonist'),
      card('苏绾', 'supporting'),
      card('顾岩', 'antagonist'),
    ],
  }
}

function successfulInferenceIpc() {
  return stubIpcInvoke(acceptGlobalFacts)
}

function acceptGlobalFacts(channel: string, request?: unknown) {
  if (channel === 'kb:search') return []
  if (channel === 'db:character-roster-read') return { status: 'ready', revision: 7, entries: [] }
  if (channel === 'db:import-global-facts-commit') {
    const candidate = request as {
      operationId: string
      core: object
      characterEntries: unknown[]
    }
    return {
      success: true,
      receipt: {
        operationId: candidate.operationId,
        payloadHash: 'f'.repeat(64),
        idempotent: false,
        core: candidate.core,
        roster: { snapshot: { status: 'ready', entries: candidate.characterEntries } },
      },
    }
  }
  throw new Error(`unexpected IPC ${channel}`)
}

function stubIpcInvoke(handler: (channel: string, ...args: unknown[]) => unknown) {
  const invoke = vi.fn((channel: string, ...args: unknown[]) => Promise.resolve(
    channel === 'prompt:load-global' ? { templates: [], diagnostics: [] }
      : channel === 'fs:check-exists' && String(args[0]).endsWith('/.ai-novel/prompts') ? false
        : handler(channel, ...args),
  ))
  vi.stubGlobal('window', {
    aiNovelAPI: {
      invoke,
      on: vi.fn(),
      once: vi.fn(),
      send: vi.fn(),
      setZoomLevel: vi.fn(),
      setZoomFactor: vi.fn(),
      getZoomLevel: vi.fn(),
    },
  })
  return invoke
}

beforeEach(() => {
  vi.clearAllMocks()
  useLocaleStore.setState({ locale: 'zh-CN' })
  useProjectStore.setState({
    currentProject: {
      id: 'project-1',
      name: '导入项目',
      path: 'C:\\tmp\\vela-import-test',
      sessionLease: 'lease-project-1',
      novelConfig: {
        genre: '玄幻',
        subGenre: '',
        targetAudience: '男频',
        totalChapters: 1,
        wordsPerChapter: 3000,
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
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  useProjectStore.setState({ currentProject: null })
  useLLMStore.setState({ defaultModelId: originalDefaultModelId })
  useFakeModelStream.setState({ generateStream: originalGenerateStream })
  useLocaleStore.setState({ locale: originalLocale })
})

describe('InferBlueprintsPerChapterCommand', () => {
  it('keeps imported UTF-8 intact in English blueprint inference and its syntax-repair request', async () => {
    const importedText = 'At “夜航 Café”, Mara sees 招牌写着“回家” and hears déjà vu in the rain.'
    const valid = JSON.stringify({
      blueprints: [{
        chapterNumber: 1,
        title: 'Night Café 夜航',
        role: 'setup',
        purpose: 'Trace the repeated signal.',
        keyEvents: 'Mara enters “夜航 Café” and hears the same warning twice.',
        characters: ['Mara'],
        relationships: [],
        suspenseHook: 'The clock resets to midnight.',
      }],
    })
    const malformed = valid.slice(0, -2)
    const observed: Array<Array<{ role: string; content: string }>> = []
    stubIpcInvoke((channel) => {
      if (channel === 'db:blueprint-commit-range') return { success: false, failure: { code: 'BLUEPRINT_WRITE_FAILED', note: { key: 'error.blueprintWriteFailed' } } }
      throw new Error(`unexpected IPC ${channel}`)
    })
    useProjectStore.setState(state => ({
      currentProject: state.currentProject
        ? {
            ...state.currentProject,
            novelConfig: { ...state.currentProject.novelConfig, writingLanguage: 'en-US' },
          }
        : null,
    }))
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
        observed.push(messages)
        streamCallbacks.onDone?.(observed.length === 1 ? malformed : valid, undefined, 'stop')
        return `import-blueprint-language-${observed.length}`
      }) })
    const context = createContext()
    context.writingLanguage = 'en-US'
    context.uiLocale = 'zh-CN'
    context.interfaceLocale = shown('zh-CN')
    const configSummary = 'A time-loop mystery at “夜航 Café”.'
    context.data.novelConfigSummary = configSummary
    context.data.chapters = [{
      number: 1,
      title: 'Night Café 夜航',
      content: importedText,
      wordCount: importedText.length,
    }]

    await expect(new InferBlueprintsPerChapterCommand().execute({
      step: {},
      context,
      callbacks,
    })).rejects.toThrow('导入的蓝图没保存')

    expect(observed).toHaveLength(2)
    expect(observed[0]?.[0]?.content).toContain('professional fiction-structure analyst')
    expect(observed[0]?.[1]?.content).toContain(importedText)
    expect(observed[0]?.map(message => message.content).join('\n')).not.toContain('【最终不可变输出合同】')
    expect(observed[1]?.[0]?.content).toContain('You repair JSON syntax only')
    expect(observed[1]?.[1]?.content).toContain('Malformed candidate')
    expect(observed[1]?.[1]?.content).toContain('Night Café 夜航')
    const initialBuiltIn = stripExactPayloads(
      observed[0]?.map(message => message.content).join('\n') ?? '',
      [importedText, 'Night Café 夜航', configSummary],
    )
    const repairBuiltIn = stripExactPayloads(
      observed[1]?.map(message => message.content).join('\n') ?? '',
      [malformed, importedText, 'Night Café 夜航', configSummary],
    )
    expect(initialBuiltIn).not.toMatch(CJK_TEXT)
    expect(repairBuiltIn).not.toMatch(CJK_TEXT)
    expect(callbacks.log).toHaveBeenCalledWith('开始分批推演蓝图（共 1 章，预计至多 1 次调用）...')
    expect(callbacks.log).toHaveBeenCalledWith('  正在推演第 1–1 章...')
  })

  it.each([
    ['zh-CN', '【第1章】\n雨夜来信。', '【第2章 启程】\n渡河之后。'],
    ['en-US', '[Chapter 1]\n雨夜来信。', '[Chapter 2: 启程]\n渡河之后。'],
  ] as const)('%s 反推蓝图：没有章名的章只写章号，有章名的照写', async (writingLanguage, untitled, titled) => {
    const requests: string[] = []
    stubIpcInvoke(() => { throw new Error('unexpected IPC') })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
      requests.push(messages.map(message => message.content).join('\n'))
      streamCallbacks.onDone?.('', undefined, 'content_filter')
      return 'untitled-import'
    }) })
    const context = createContext()
    context.writingLanguage = writingLanguage
    context.data.chapters = [
      { number: 1, title: '', content: '雨夜来信。', wordCount: 5 },
      { number: 2, title: '启程', content: '渡河之后。', wordCount: 5 },
    ]

    await expect(new InferBlueprintsPerChapterCommand().execute({ step: {}, context, callbacks })).rejects.toThrow()

    expect(requests[0]).toContain(`${untitled}\n\n${titled}`)
    expect(requests[0]).not.toMatch(/无标题|Untitled/)
  })

  async function inferTitles(purpose: 'author-manuscript' | 'reference', titles: readonly string[], writingLanguage: 'zh-CN' | 'en-US' = 'zh-CN') {
    const requests: string[] = []
    stubIpcInvoke(() => { throw new Error('unexpected IPC') })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
      const prompt = messages.map(message => message.content).join('\n')
      requests.push(prompt)
      const numbers = /(?:以下 chapterNumber：|these chapterNumber values: )([\d、, ]+)/u.exec(prompt)![1]!.split(/[、,]/u).map(Number)
      streamCallbacks.onDone?.(JSON.stringify({ blueprints: numbers.map(chapterNumber => ({
        chapterNumber, title: `AI 拟名${chapterNumber}`, role: '发展', purpose: '推进', keyEvents: `事件${chapterNumber}`, characters: ['主角'], relationships: [], suspenseHook: '门外有人',
      })) }), undefined, 'stop')
      return `titles-${requests.length}`
    }) })
    const context = createContext()
    context.writingLanguage = writingLanguage
    context.data.importRunPurpose = purpose
    context.data.chapters = titles.map((title, index) => ({ number: index + 1, title, content: `正文${index + 1}`, wordCount: 3 }))
    const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>().mockRejectedValue(new Error('captured-commit'))
    await expect(new RuntimeInferBlueprintsPerChapterCommand(workflowRuntimeDependencies, commit).execute({ step: {}, context, callbacks })).rejects.toThrow('captured-commit')
    return { requests, committed: commit.mock.calls[0]![0].blueprints.map(blueprint => blueprint.title) }
  }

  it('作者原稿有章名的章写原章名，没有章名的章用 AI 拟的，跨批次也一样', async () => {
    const { requests, committed } = await inferTitles('author-manuscript',
      ['匿名信', '', '第3章', '第三章的秘密', '## 第五章', '第6章 茶馆', 'Chapter 7', '  河对岸  '])

    expect(requests).toHaveLength(3)
    expect(committed).toEqual(['匿名信', 'AI 拟名2', 'AI 拟名3', '第三章的秘密', 'AI 拟名5', '茶馆', 'AI 拟名7', '河对岸'])
  })

  it('参考小说的章名不写进当前作品的蓝图', async () => {
    const { requests, committed } = await inferTitles('reference', ['匿名信', '第2章', '第3章 茶馆'])

    expect(committed).toEqual(['AI 拟名1', 'AI 拟名2', 'AI 拟名3'])
    expect(requests[0]).toContain('【第1章 匿名信】\n正文1\n\n【第2章】\n正文2\n\n【第3章 第3章 茶馆】\n正文3')
  })

  it('导入蓝图阶段强制清空 newCharacterCandidates，避免在角色页刷出空壳目录提议', async () => {
    stubIpcInvoke(() => { throw new Error('unexpected IPC') })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn<FakeGenerateStream>(async (_messages, streamCallbacks) => {
      streamCallbacks.onDone?.(JSON.stringify({
        blueprints: [{
          chapterNumber: 1,
          title: '启程',
          role: '建置',
          purpose: '出发',
          keyEvents: '林岚与陈九碰面',
          characters: ['林岚', '陈九'],
          newCharacterCandidates: [{ name: '陈九', role: 'supporting' }],
          relationships: [{ from: '林岚', to: '陈九', relation: '合作' }],
          suspenseHook: '密信丢失',
        }],
      }), undefined, 'stop')
      return 'import-blueprint-empty-candidates'
    }) })
    const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>()
      .mockRejectedValue(new Error('captured-commit'))

    await expect(new RuntimeInferBlueprintsPerChapterCommand(workflowRuntimeDependencies, commit).execute({
      step: {}, context: createContext(), callbacks,
    })).rejects.toThrow('captured-commit')

    expect(commit.mock.calls[0]![0].blueprints[0]).toMatchObject({
      characters: ['林岚', '陈九'],
      newCharacterCandidates: [],
    })
  })

  it('旧顺序运行（importBlueprintsBeforeGlobal 为 false）续跑蓝图阶段时保留 newCharacterCandidates', async () => {
    stubIpcInvoke(() => { throw new Error('unexpected IPC') })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    const prompts: string[] = []
    useFakeModelStream.setState({ generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
      prompts.push(messages.map(message => message.content).join('\n'))
      streamCallbacks.onDone?.(JSON.stringify({
        blueprints: [{
          chapterNumber: 1,
          title: '启程',
          role: '建置',
          purpose: '出发',
          keyEvents: '林岚与陈九碰面',
          characters: ['林岚', '陈九'],
          newCharacterCandidates: [{ name: '陈九', role: 'supporting' }],
          relationships: [{ from: '林岚', to: '陈九', relation: '合作' }],
          suspenseHook: '密信丢失',
        }],
      }), undefined, 'stop')
      return 'import-blueprint-legacy-candidates'
    }) })
    const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>()
      .mockRejectedValue(new Error('captured-commit'))
    const context = createContext()
    context.data.importBlueprintsBeforeGlobal = false

    await expect(new RuntimeInferBlueprintsPerChapterCommand(workflowRuntimeDependencies, commit).execute({
      step: {}, context, callbacks,
    })).rejects.toThrow('captured-commit')

    expect(prompts[0]).not.toContain('newCharacterCandidates 必须固定返回 []')
    expect(commit.mock.calls[0]![0].blueprints[0]).toMatchObject({
      characters: ['林岚', '陈九'],
      newCharacterCandidates: [{ name: '陈九', role: 'supporting' }],
    })
  })

  it.each([
    ['zh-CN', '第2章', '【第1章 匿名信】', '【第2章】', '第2章 第2章'],
    ['en-US', 'Chapter 2', '[Chapter 1: 匿名信]', '[Chapter 2]', 'Chapter 2: Chapter 2'],
  ] as const)('%s 只写章号的章在提示词里只写一次章号，有章名的逐字照写', async (writingLanguage, title, titled, untitled, doubled) => {
    const { requests } = await inferTitles('author-manuscript', ['匿名信', title], writingLanguage)

    expect(requests[0]).toContain(titled)
    expect(requests[0]).toContain(untitled)
    expect(requests[0]).not.toContain(doubled)
    expect(requests[0]).not.toContain(`匿名信, ${title}`)
  })

  it('有章名的章发给模型的文字不变：前一批的摘要仍是模型自己的输出', async () => {
    const { requests } = await inferTitles('author-manuscript', ['匿名信', '茶馆', '河对岸', '雨夜', '第5章 卷宗', '口供'])

    expect(requests[0]).toContain('匿名信, 茶馆, 河对岸')
    expect(requests[0]).not.toContain('第5章 卷宗')
    expect(requests[1]).toContain('【第5章 第5章 卷宗】')
    expect(requests[1]).toContain('雨夜, 第5章 卷宗, 口供')
    expect(requests[1]).toContain('第1章 AI 拟名1：事件1')
  })

  it('超过 10000 字的长章节全文进入提示词不截断，且默认每批最多 3 章', async () => {
    const requests: string[] = []
    stubIpcInvoke(() => { throw new Error('unexpected IPC') })
    const previousModels = useLLMStore.getState().models
    useLLMStore.setState({
      defaultModelId: 'model-64k',
      models: [{
        id: 'model-64k',
        name: '64K 模型',
        provider: 'openai',
        protocol: 'openai',
        modelName: 'gpt-4.1',
        apiKey: 'k',
        baseUrl: 'https://api.openai.com/v1',
        temperature: 0.7,
        maxTokens: 16_384,
        purposes: ['generation'],
        capabilities: { contextWindowTokens: 65_536, maxOutputTokens: 16_384, reasoning: false, structuredOutput: true, usage: true },
        capabilitySources: { contextWindowTokens: 'manual', maxOutputTokens: 'manual', reasoning: 'manual', structuredOutput: 'manual', usage: 'manual' },
      }],
    })
    try {
      useFakeModelStream.setState({ generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
        const prompt = messages.map(message => message.content).join('\n')
        requests.push(prompt)
        const numbers = /(?:以下 chapterNumber：|these chapterNumber values: )([\d、, ]+)/u.exec(prompt)![1]!.split(/[、,]/u).map(Number)
        streamCallbacks.onDone?.(JSON.stringify({ blueprints: numbers.map(chapterNumber => ({
          chapterNumber, title: `第${chapterNumber}章`, role: '发展', purpose: '推进', keyEvents: `事件${chapterNumber}`, characters: ['主角'], relationships: [], suspenseHook: '门外有人',
        })) }), undefined, 'stop')
        return `full-text-${requests.length}`
      }) })
      const context = createContext()
      context.data.chapters = [1, 2, 3, 4, 5].map(number => ({
        number,
        title: `第${number}章`,
        content: `${'正文'.repeat(5200)}长章末尾标记${number}`,
        wordCount: 10406,
      }))
      const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>().mockRejectedValue(new Error('captured-commit'))

      await expect(new RuntimeInferBlueprintsPerChapterCommand(workflowRuntimeDependencies, commit).execute({ step: {}, context, callbacks }))
        .rejects.toThrow('captured-commit')

      expect(requests).toHaveLength(2)
      expect(requests[0]).toContain('长章末尾标记1')
      expect(requests[0]).toContain('长章末尾标记3')
      expect(requests[0]).not.toContain('长章末尾标记4')
      expect(requests[1]).toContain('长章末尾标记4')
      expect(requests[1]).toContain('长章末尾标记5')
    } finally {
      useLLMStore.setState({ models: previousModels })
    }
  })

  it('小上下文模型（16K）自动把 3 章长正文缩批为逐章单批调用，并在齐备后一次原子提交', async () => {
    const requests: string[] = []
    stubIpcInvoke(() => { throw new Error('unexpected IPC') })
    const previousModels = useLLMStore.getState().models
    useLLMStore.setState({
      defaultModelId: 'model-16k',
      models: [{
        id: 'model-16k',
        name: '16K 模型',
        provider: 'openai',
        protocol: 'openai',
        modelName: 'local-16k',
        apiKey: 'k',
        baseUrl: 'https://api.openai.com/v1',
        temperature: 0.7,
        maxTokens: 4096,
        purposes: ['generation'],
        capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
        capabilitySources: { contextWindowTokens: 'manual', maxOutputTokens: 'manual', reasoning: 'manual', structuredOutput: 'manual', usage: 'manual' },
      }],
    })
    try {
      useFakeModelStream.setState({ generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
        const prompt = messages.map(message => message.content).join('\n')
        requests.push(prompt)
        const numbers = /(?:以下 chapterNumber：|these chapterNumber values: )([\d、, ]+)/u.exec(prompt)![1]!.split(/[、,]/u).map(Number)
        streamCallbacks.onDone?.(JSON.stringify({ blueprints: numbers.map(chapterNumber => ({
          chapterNumber, title: `第${chapterNumber}章`, role: '发展', purpose: '推进', keyEvents: `事件${chapterNumber}`, characters: ['主角'], relationships: [], suspenseHook: '门外有人',
        })) }), undefined, 'stop')
        return `shrunk-${requests.length}`
      }) })
      const context = createContext()
      context.data.chapters = [1, 2, 3].map(number => ({
        number,
        title: `第${number}章`,
        content: `${'雾港潮汐'.repeat(2250)}尾标${number}`,
        wordCount: 9003,
      }))
      const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>().mockRejectedValue(new Error('captured-commit'))

      await expect(new RuntimeInferBlueprintsPerChapterCommand(workflowRuntimeDependencies, commit).execute({ step: {}, context, callbacks }))
        .rejects.toThrow('captured-commit')

      expect(requests).toHaveLength(3)
      expect(requests[0]).toContain('尾标1')
      expect(requests[0]).not.toContain('尾标2')
      expect(requests[1]).toContain('尾标2')
      expect(requests[1]).toContain('事件1')
      expect(requests[2]).toContain('尾标3')
      expect(requests[2]).toContain('事件2')
      expect(commit).toHaveBeenCalledOnce()
      expect(commit.mock.calls[0]![0]).toMatchObject({ startChapter: 1, endChapter: 3 })
      expect(commit.mock.calls[0]![0].blueprints.map(item => item.chapterNumber)).toEqual([1, 2, 3])
    } finally {
      useLLMStore.setState({ models: previousModels })
    }
  })

  it('单章全文超过当前模型上下文窗口时前置报错提示切换模型，不截断也不请求模型', async () => {
    stubIpcInvoke(() => { throw new Error('unexpected IPC') })
    const previousModels = useLLMStore.getState().models
    const stream = vi.fn<FakeGenerateStream>()
    useLLMStore.setState({
      defaultModelId: 'model-16k',
      models: [{
        id: 'model-16k',
        name: '16K 模型',
        provider: 'openai',
        protocol: 'openai',
        modelName: 'local-16k',
        apiKey: 'k',
        baseUrl: 'https://api.openai.com/v1',
        temperature: 0.7,
        maxTokens: 4096,
        purposes: ['generation'],
        capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
        capabilitySources: { contextWindowTokens: 'manual', maxOutputTokens: 'manual', reasoning: 'manual', structuredOutput: 'manual', usage: 'manual' },
      }],
    })
    try {
      useFakeModelStream.setState({ generateStream: stream })
      const context = createContext()
      context.data.chapters = [{
        number: 2,
        title: '超长章',
        content: '雾港长夜'.repeat(4000),
        wordCount: 16000,
      }]
      const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>()

      await expect(new RuntimeInferBlueprintsPerChapterCommand(workflowRuntimeDependencies, commit).execute({ step: {}, context, callbacks }))
        .rejects.toThrow(/第 2 章.*设置 → AI 模型/)
      expect(stream).not.toHaveBeenCalled()
      expect(commit).not.toHaveBeenCalled()
    } finally {
      useLLMStore.setState({ models: previousModels })
    }
  })

  it('fails with the registered code when the provider rejects blueprint inference as too long', async () => {
    stubIpcInvoke(() => ({ success: true }))
    const context = createContext()
    context.data.chapters = [{ number: 1, title: '启程', content: '主角走出家门。', wordCount: 7 }]
    const failure = await new RuntimeInferBlueprintsPerChapterCommand(contextLengthRejectingDependencies(workflowRuntimeDependencies)).execute({ step: {}, context, callbacks })
      .then(() => null, error => error as Error & { code?: string })
    expect(failure?.message).toBe('GENERATION_CONTEXT_LENGTH_EXCEEDED')
    expect(failure?.code).toBe('GENERATION_CONTEXT_LENGTH_EXCEEDED')
  })

  it('preserves GENERATION_CONTEXT_LENGTH_EXCEEDED on multi-chapter import without issuing a second ordinal attempt', async () => {
    stubIpcInvoke(() => ({ success: true }))
    const context = createContext()
    context.data.chapters = [
      { number: 1, title: '启程', content: '主角走出家门。', wordCount: 7 },
      { number: 2, title: '夜渡', content: '潮水漫过码头。', wordCount: 7 },
    ]
    const baseDeps = contextLengthRejectingDependencies(workflowRuntimeDependencies)
    let calls = 0
    const strictImportDeps: typeof workflowRuntimeDependencies = {
      createRuntime: async (options, main) => {
        const inner = await baseDeps.createRuntime(options, main)
        return {
          close: () => inner.close(),
          execute: operation => inner.execute(scope => operation({
            session: {
              complete: async (task, execution) => {
                calls += 1
                if (calls > 1) throw new Error('GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE')
                return scope.session.complete(task, execution)
              },
            },
          })),
        }
      },
    }

    const failure = await new RuntimeInferBlueprintsPerChapterCommand(strictImportDeps)
      .execute({ step: {}, context, callbacks })
      .then(() => null, error => error as Error & { code?: string })
    expect(failure?.message).toBe('GENERATION_CONTEXT_LENGTH_EXCEEDED')
    expect(failure?.code).toBe('GENERATION_CONTEXT_LENGTH_EXCEEDED')
    expect(calls).toBe(1)
  })

  function createImportSlotEnforcingDeps(options?: {
    preSplitChapters?: number
    mainOwned?: boolean
  }) {
    let totalAttempts = 0
    let advances = 0
    const advanceSelections: unknown[] = []
    let previousFinishReasons: string[] = []
    return {
      attempts: () => totalAttempts,
      advances: () => advances,
      advanceSelections: () => [...advanceSelections],
      deps: {
        createRuntime: async (
          runtimeOptions: Parameters<typeof workflowRuntimeDependencies.createRuntime>[0],
          main: Parameters<typeof workflowRuntimeDependencies.createRuntime>[1],
        ) => {
          totalAttempts = 0
          advances = 0
          advanceSelections.length = 0
          previousFinishReasons = []
          const inner = await workflowRuntimeDependencies.createRuntime(runtimeOptions, main)
          return {
            ...(options?.mainOwned ? {
              mainOwned: true as const,
              advance: async (selection?: unknown) => {
                advances += 1
                advanceSelections.push(selection)
                previousFinishReasons = []
                if (main?.context) {
                  main.context.mainGenerationRunHandle = Object.freeze({
                    projectId: 'project-1',
                    epoch: 'lease-1',
                    rootActionId: 'import-root',
                    runId: `import-run-retry-${advances}`,
                  })
                }
              },
            } : {}),
            close: () => inner.close(),
            execute: <T>(operation: Parameters<typeof inner.execute<T>>[0]) => inner.execute(scope => {
              if (options?.mainOwned && main?.context) {
                main.context.mainGenerationRunHandle = Object.freeze({
                  projectId: 'project-1',
                  epoch: 'lease-1',
                  rootActionId: 'import-root',
                  runId: 'import-run-initial',
                })
              }
              return operation({
                session: {
                  complete: async (task, execution) => {
                    if (
                      options?.preSplitChapters !== undefined
                      && task.budgetDemand?.kind === 'structured-items'
                      && task.budgetDemand.requestedItems > options.preSplitChapters
                    ) {
                      throw new Error(`Error invoking remote method 'import-generation:execute': Error: TASK_BUDGET_SCOPE_SPLIT_REQUIRED:${options.preSplitChapters}`)
                    }
                    if (previousFinishReasons.some(reason => reason !== 'stop')) {
                      throw new Error("Error invoking remote method 'import-generation:execute': Error: GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE")
                    }
                    totalAttempts += 1
                    const outcome = await scope.session.complete(task, execution)
                    previousFinishReasons.push(outcome.finishReason)
                    return outcome
                  },
                },
              })
            }),
          }
        },
      } satisfies typeof workflowRuntimeDependencies,
    }
  }

  it('stops multi-chapter length truncation without same-slot advance in main-owned standalone mode', async () => {
    stubIpcInvoke(() => ({ success: true }))
    useLLMStore.setState({ defaultModelId: 'model-a' })
    const requestedChapters: number[][] = []
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
        const userText = messages.find(message => message.role === 'user')?.content ?? ''
        const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(userText)
        const chapters = match ? match[1]!.split('、').map(Number) : []
        requestedChapters.push(chapters)
        streamCallbacks.onDone?.('{"blueprints":[', undefined, 'length')
        return 'length-multi'
      }),
    })
    const slot = { runId: 'import-run-1', stage: 'blueprints' as const, batchId: '1-3-11111111.22222222.33333333' }
    const { deps, attempts, advances } = createImportSlotEnforcingDeps({ mainOwned: true })
    const context = createContext()
    context.data.importGenerationSlot = slot
    context.data.importRunExecution = { owner: 'owner-1', epoch: 1 }
    const frozenGenerationContext = {
      slot,
      manifestFingerprint: 'a'.repeat(64),
      totalChapters: 3,
      totalWords: 15,
      core: {
        projectName: '测试书',
        writingLanguage: 'zh-CN',
        creativeStrategy: 'balanced',
        narrativeThreadDormantChapterThreshold: 5,
        genre: '玄幻',
        subGenre: '',
        targetAudience: '',
        totalChapters: 3,
        wordsPerChapter: 1000,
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
          name: '单章蓝图',
          content: '{{novel_config_summary}}\n{{chapter_content}}',
          systemRole: '结构分析师',
          isCustom: false,
        },
      },
      chapters: [
        { number: 1, title: '启程', content: '主角走出家门。', contentFingerprint: '1'.repeat(64), wordCount: 7 },
        { number: 2, title: '夜渡', content: '潮水漫过码头。', contentFingerprint: '2'.repeat(64), wordCount: 7 },
        { number: 3, title: '北塔', content: '钟声回荡山谷。', contentFingerprint: '3'.repeat(64), wordCount: 7 },
      ],
    }
    context.data.importGenerationContext = frozenGenerationContext

    const standaloneLog = vi.fn()
    await expect(new RuntimeInferBlueprintsPerChapterCommand(deps).execute({
      step: {},
      context,
      callbacks: { ...callbacks, log: standaloneLog },
    })).rejects.toThrow()

    expect(requestedChapters).toEqual([[1, 2, 3]])
    expect(attempts()).toBe(1)
    expect(advances()).toBe(0)
    expect(standaloneLog.mock.calls.flat().join('\n')).not.toContain('正在自动拆分为更小批次继续推演')
  })

  it('hands off multi-chapter slot split when an internal sub-batch hits length after consuming its compact validation retry', async () => {
    for (const mode of ['direct-length', 'syntax-repair-length'] as const) {
      const invoke = stubIpcInvoke(channel => {
        if (channel === 'import-generation:split-blueprint-slot') return { retired: true, splitAt: 1 }
        return { success: true }
      })
      useLLMStore.setState({ defaultModelId: 'model-a' })
      let call = 0
      useFakeModelStream.setState({
        generateStream: vi.fn<FakeGenerateStream>(async (_messages, streamCallbacks) => {
          call += 1
          if (call === 1) {
            streamCallbacks.onDone?.('plain-invalid-non-json', undefined, 'stop')
            return `stop-invalid-batch-${mode}`
          }
          if (call === 2) {
            streamCallbacks.onDone?.(JSON.stringify({
              blueprints: [{
                chapterNumber: 1,
                title: '启程',
                role: '建置',
                purpose: '引出主角目标',
                keyEvents: '主角发现异常',
                characters: ['主角', '故人'],
                relationships: [{ from: '主角', to: '故人' }],
                suspenseHook: '门外有人',
              }],
            }), undefined, 'stop')
            return `stop-schema-invalid-${mode}`
          }
          if (mode === 'syntax-repair-length' && call === 3) {
            streamCallbacks.onDone?.('{"blueprints":[broken', undefined, 'stop')
            return `stop-compact-broken-${mode}`
          }
          streamCallbacks.onDone?.('{"blueprints":[', undefined, 'length')
          return `compact-length-${mode}`
        }),
      })
      const slot = { runId: 'import-run-1', stage: 'blueprints' as const, batchId: '1-2-11111111.22222222' }
      const { deps, attempts, advances } = createImportSlotEnforcingDeps({ mainOwned: true })
      const context = createContext()
      context.data.importGenerationSlot = slot
      context.data.importRunExecution = { owner: 'owner-1', epoch: 1 }
      context.data.importGenerationContext = {
        slot,
        manifestFingerprint: 'a'.repeat(64),
        totalChapters: 2,
        totalWords: 14,
        core: {
          projectName: '测试书',
          writingLanguage: 'zh-CN',
          creativeStrategy: 'balanced',
          narrativeThreadDormantChapterThreshold: 5,
          genre: '玄幻',
          subGenre: '',
          targetAudience: '',
          totalChapters: 2,
          wordsPerChapter: 1000,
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
            name: '单章蓝图',
            content: '{{novel_config_summary}}\n{{chapter_content}}',
            systemRole: '结构分析师',
            isCustom: false,
          },
        },
        chapters: [
          { number: 1, title: '启程', content: '主角走出家门。', contentFingerprint: '1'.repeat(64), wordCount: 7 },
          { number: 2, title: '夜渡', content: '潮水漫过码头。', contentFingerprint: '2'.repeat(64), wordCount: 7 },
        ],
      }

      const command = new RuntimeInferBlueprintsPerChapterCommand(deps, undefined, false, true)
      await expect(command.execute({
        step: {},
        context,
        callbacks,
      })).rejects.toBeInstanceOf(ImportBlueprintBatchSplitRequestedError)

      expect(invoke).toHaveBeenCalledWith(
        'import-generation:split-blueprint-slot',
        expect.objectContaining({
          handle: expect.objectContaining({ runId: 'import-run-initial' }),
        }),
        expect.anything(),
      )
      expect(advances()).toBe(0)
      expect(attempts()).toBe(mode === 'direct-length' ? 3 : 4)
    }
  })

  it('persists compact-single retry mode on advanceMainGenerationRun and resumes in compact mode after crash before request 0', async () => {
    stubIpcInvoke(channel => {
      if (channel === 'db:blueprint-character-sync-get') {
        return { status: 'completed', completionReceipt: { operationId: 'sync-1', status: 'committed' } }
      }
      return { success: true }
    })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    const slot = { runId: 'import-run-1', stage: 'blueprints' as const, batchId: '1-1-11111111' }
    const frozenSingleContext = {
      slot,
      manifestFingerprint: 'a'.repeat(64),
      totalChapters: 1,
      totalWords: 5,
      core: {
        projectName: '测试书',
        writingLanguage: 'zh-CN',
        creativeStrategy: 'balanced',
        narrativeThreadDormantChapterThreshold: 5,
        genre: '悬疑',
        subGenre: '',
        targetAudience: '',
        totalChapters: 1,
        wordsPerChapter: 1000,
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
          name: '单章蓝图',
          content: '{{novel_config_summary}}\n{{chapter_content}}',
          systemRole: '结构分析师',
          isCustom: false,
        },
      },
      chapters: [{ number: 1, title: '匿名信', content: '雨夜来信。', contentFingerprint: '1'.repeat(64), wordCount: 5 }],
    }

    let firstRunCalls = 0
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (_messages, streamCallbacks) => {
        firstRunCalls += 1
        if (firstRunCalls === 1) {
          streamCallbacks.onDone?.('{"blueprints":[{"chapterNumber":1', undefined, 'length')
          return 'length-1'
        }
        throw new Error('SIMULATED_CRASH_BEFORE_REPLACEMENT_REQUEST_0')
      }),
    })
    const first = createImportSlotEnforcingDeps({ mainOwned: true })
    const firstContext = createContext()
    firstContext.data.importGenerationSlot = slot
    firstContext.data.importRunExecution = { owner: 'owner-1', epoch: 1 }
    firstContext.data.importGenerationContext = frozenSingleContext

    await expect(new RuntimeInferBlueprintsPerChapterCommand(first.deps).execute({
      step: {},
      context: firstContext,
      callbacks,
    })).rejects.toThrow()

    expect(first.advances()).toBe(1)
    expect(first.advanceSelections()[0]).toMatchObject({
      operation: 'import-blueprints',
      importBlueprintRetryMode: 'compact-single',
    })

    const resumedPrompts: string[] = []
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
        resumedPrompts.push(messages.map(message => message.content).join('\n'))
        streamCallbacks.onDone?.(JSON.stringify({
          blueprints: [{
            chapterNumber: 1,
            title: '匿名信',
            role: '起',
            purpose: '引出悬案',
            keyEvents: '主角收到雨夜匿名信。',
            characters: ['主角'],
            relationships: [],
            suspenseHook: '门外脚步声停住。',
          }],
        }), undefined, 'stop')
        return 'resumed-compact-stop'
      }),
    })
    const resumed = createImportSlotEnforcingDeps({ mainOwned: true })
    const resumedContext = createContext()
    resumedContext.data.importGenerationSlot = slot
    resumedContext.data.importRunExecution = { owner: 'owner-2', epoch: 2 }
    resumedContext.data.importGenerationContext = frozenSingleContext
    resumedContext.data.importBlueprintRetryMode = 'compact-single'
    const resumedLog = vi.fn()
    const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>()
      .mockResolvedValue({
        operationId: 'op-compact-resumed',
        startChapter: 1,
        endChapter: 1,
        snapshot: [{ chapterNumber: 1, title: '匿名信', role: '起', purpose: '引出悬案', keyEvents: '主角收到雨夜匿名信。', characters: ['主角'], suspenseHook: '门外脚步声停住。', userGuidance: '', notes: '', notesUpdatedAt: '' }],
        characterSyncOperation: { operationId: 'sync-1', status: 'already-satisfied' },
      } as unknown as BlueprintRangeCommitReceipt)

    await new RuntimeInferBlueprintsPerChapterCommand(resumed.deps, commit).execute({
      step: {},
      context: resumedContext,
      callbacks: { ...callbacks, log: resumedLog },
    })

    expect(resumed.attempts()).toBe(1)
    expect(resumed.advances()).toBe(0)
    expect(resumedPrompts).toHaveLength(1)
    expect(resumedPrompts[0]).toContain('【精简输出要求】')
    expect(resumedLog.mock.calls.flat().join('\n')).toContain('正在为第 1 章执行精简重试')
    expect(commit).toHaveBeenCalledOnce()

    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.('{"blueprints":[{"chapterNumber":1', undefined, 'length')
        return 'resumed-compact-still-length'
      }),
    })
    const truncatedResumed = createImportSlotEnforcingDeps({ mainOwned: true })
    const truncatedContext = createContext()
    truncatedContext.data.importGenerationSlot = slot
    truncatedContext.data.importRunExecution = { owner: 'owner-3', epoch: 3 }
    truncatedContext.data.importGenerationContext = frozenSingleContext
    truncatedContext.data.importBlueprintRetryMode = 'compact-single'

    const truncatedLog = vi.fn()
    await expect(new RuntimeInferBlueprintsPerChapterCommand(truncatedResumed.deps).execute({
      step: {},
      context: truncatedContext,
      callbacks: { ...callbacks, log: truncatedLog },
    })).rejects.toThrow('第1章超输出上限（8192）')
    expect(truncatedLog.mock.calls.flat().join('\n')).toContain('内容太长写不下')
    expect(truncatedResumed.attempts()).toBe(1)
    expect(truncatedResumed.advances()).toBe(0)
  })

  it('hands off multi-chapter slot split instead of advancing same slot when length occurs after internal stop split or syntax repair', async () => {
    const invoke = stubIpcInvoke(channel => {
      if (channel === 'import-generation:split-blueprint-slot') return { retired: true, splitAt: 1 }
      return { success: true }
    })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    let call = 0
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (_messages, streamCallbacks) => {
        call += 1
        if (call === 1) {
          streamCallbacks.onDone?.('{"blueprints":[broken', undefined, 'stop')
          return 'stop-malformed-1'
        }
        streamCallbacks.onDone?.('{"blueprints":[', undefined, 'length')
        return 'repair-length-2'
      }),
    })
    const slot = { runId: 'import-run-1', stage: 'blueprints' as const, batchId: '1-3-11111111.22222222.33333333' }
    const { deps, attempts, advances } = createImportSlotEnforcingDeps({ mainOwned: true })
    const context = createContext()
    context.data.importGenerationSlot = slot
    context.data.importRunExecution = { owner: 'owner-1', epoch: 1 }
    const frozenGenerationContext = {
      slot,
      manifestFingerprint: 'a'.repeat(64),
      totalChapters: 3,
      totalWords: 15,
      core: {
        projectName: '测试书',
        writingLanguage: 'zh-CN',
        creativeStrategy: 'balanced',
        narrativeThreadDormantChapterThreshold: 5,
        genre: '玄幻',
        subGenre: '',
        targetAudience: '',
        totalChapters: 3,
        wordsPerChapter: 1000,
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
          name: '单章蓝图',
          content: '{{novel_config_summary}}\n{{chapter_content}}',
          systemRole: '结构分析师',
          isCustom: false,
        },
      },
      chapters: [
        { number: 1, title: '启程', content: '主角走出家门。', contentFingerprint: '1'.repeat(64), wordCount: 7 },
        { number: 2, title: '夜渡', content: '潮水漫过码头。', contentFingerprint: '2'.repeat(64), wordCount: 7 },
        { number: 3, title: '北塔', content: '钟声回荡山谷。', contentFingerprint: '3'.repeat(64), wordCount: 7 },
      ],
    }
    context.data.importGenerationContext = frozenGenerationContext

    const caught = await new RuntimeInferBlueprintsPerChapterCommand(deps, undefined, false, true)
      .execute({ step: {}, context, callbacks })
      .then(() => null, error => error as Error & { splitAt?: number })

    expect(caught?.name).toBe('ImportBlueprintBatchSplitRequestedError')
    expect(caught?.splitAt).toBe(1)
    expect(attempts()).toBe(2)
    expect(advances()).toBe(0)
    expect(invoke).toHaveBeenCalledWith('import-generation:split-blueprint-slot', {
      handle: expect.objectContaining({ runId: 'import-run-initial' }),
      execution: { owner: 'owner-1', epoch: 1 },
    }, expect.anything())

    let subSplitCall = 0
    invoke.mockClear()
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (_messages, streamCallbacks) => {
        subSplitCall += 1
        if (subSplitCall === 1) {
          streamCallbacks.onDone?.('{"blueprints":[]}', undefined, 'stop')
          return 'stop-empty-1'
        }
        if (subSplitCall === 2) {
          streamCallbacks.onDone?.(JSON.stringify({
            blueprints: [{
              chapterNumber: 1,
              title: '启程',
              role: '起',
              purpose: '开端',
              keyEvents: '主角走出家门。',
              characters: ['主角'],
              relationships: [],
              suspenseHook: '夜色降临。',
            }],
          }), undefined, 'stop')
          return 'stop-ch1-2'
        }
        streamCallbacks.onDone?.('{"blueprints":[{"chapterNumber":2', undefined, 'length')
        return 'length-ch2-3'
      }),
    })
    const twoChapterSlot = { runId: 'import-run-1', stage: 'blueprints' as const, batchId: '1-2-11111111.22222222' }
    const secondRun = createImportSlotEnforcingDeps({ mainOwned: true })
    const secondContext = createContext()
    secondContext.data.importGenerationSlot = twoChapterSlot
    secondContext.data.importRunExecution = { owner: 'owner-1', epoch: 1 }
    secondContext.data.importGenerationContext = {
      ...frozenGenerationContext,
      slot: twoChapterSlot,
      totalChapters: 2,
      chapters: frozenGenerationContext.chapters.slice(0, 2),
    }

    const subCaught = await new RuntimeInferBlueprintsPerChapterCommand(secondRun.deps, undefined, false, true)
      .execute({ step: {}, context: secondContext, callbacks })
      .then(() => null, error => error as Error & { splitAt?: number })

    expect(subCaught?.name).toBe('ImportBlueprintBatchSplitRequestedError')
    expect(subCaught?.splitAt).toBe(1)
    expect(secondRun.advances()).toBe(0)
    expect(invoke).toHaveBeenCalledWith('import-generation:split-blueprint-slot', {
      handle: expect.objectContaining({ runId: 'import-run-initial' }),
      execution: { owner: 'owner-1', epoch: 1 },
    }, expect.anything())
  })

  it('retires the multi-chapter import slot and hands off split to orchestrator when allowSlotSplitHandoff is enabled', async () => {
    const invoke = stubIpcInvoke(channel => {
      if (channel === 'import-generation:split-blueprint-slot') return { retired: true, splitAt: 1 }
      return { success: true }
    })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.('{"blueprints":[', undefined, 'length')
        return 'length-handoff'
      }),
    })
    const slot = { runId: 'import-run-1', stage: 'blueprints' as const, batchId: '1-3-11111111.22222222.33333333' }
    const { deps, attempts } = createImportSlotEnforcingDeps({ mainOwned: true })
    const context = createContext()
    context.data.importGenerationSlot = slot
    context.data.importRunExecution = { owner: 'owner-1', epoch: 1 }
    context.data.importGenerationContext = {
      slot,
      manifestFingerprint: 'a'.repeat(64),
      totalChapters: 3,
      totalWords: 15,
      core: {
        projectName: '测试书',
        writingLanguage: 'zh-CN',
        creativeStrategy: 'balanced',
        narrativeThreadDormantChapterThreshold: 5,
        genre: '玄幻',
        subGenre: '',
        targetAudience: '',
        totalChapters: 3,
        wordsPerChapter: 1000,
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
          name: '单章蓝图',
          content: '{{novel_config_summary}}\n{{chapter_content}}',
          systemRole: '结构分析师',
          isCustom: false,
        },
      },
      chapters: [
        { number: 1, title: '启程', content: '主角走出家门。', contentFingerprint: '1'.repeat(64), wordCount: 7 },
        { number: 2, title: '夜渡', content: '潮水漫过码头。', contentFingerprint: '2'.repeat(64), wordCount: 7 },
        { number: 3, title: '北塔', content: '钟声回荡山谷。', contentFingerprint: '3'.repeat(64), wordCount: 7 },
      ],
    }

    const caught = await new RuntimeInferBlueprintsPerChapterCommand(deps, undefined, false, true)
      .execute({ step: {}, context, callbacks })
      .then(() => null, error => error as Error & { splitAt?: number })

    expect(caught?.name).toBe('ImportBlueprintBatchSplitRequestedError')
    expect(caught?.splitAt).toBe(1)
    expect(attempts()).toBe(1)
    expect(invoke).toHaveBeenCalledWith('import-generation:split-blueprint-slot', {
      handle: expect.objectContaining({ runId: 'import-run-initial' }),
      execution: { owner: 'owner-1', epoch: 1 },
    }, expect.anything())
  })

  it('retries single-chapter length truncation in a fresh compliant run with compact output and stops with OUTPUT_TOO_LONG if compact retry still truncates', async () => {
    stubIpcInvoke(() => ({ success: true }))
    useLLMStore.setState({ defaultModelId: 'model-a' })
    const promptsSeen: string[] = []
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
        promptsSeen.push(messages.find(message => message.role === 'user')?.content ?? '')
        streamCallbacks.onDone?.('{"blueprints":[{"chapterNumber":1,"title":"匿名信"', undefined, 'length')
        return `length-single-${promptsSeen.length}`
      }),
    })
    const slot = { runId: 'import-run-1', stage: 'blueprints' as const, batchId: '1-1-11111111' }
    const { deps, attempts, advances } = createImportSlotEnforcingDeps({ mainOwned: true })
    const log = vi.fn()
    const context = createContext()
    context.uiLocale = 'en-US'
    context.interfaceLocale = shown('en-US')
    context.data.importRunPurpose = 'author-manuscript'
    context.data.importGenerationSlot = slot
    context.data.importRunExecution = { owner: 'owner-1', epoch: 1 }
    context.data.importGenerationContext = {
      slot,
      manifestFingerprint: 'a'.repeat(64),
      totalChapters: 1,
      totalWords: 5,
      core: {
        projectName: '测试书',
        writingLanguage: 'zh-CN',
        creativeStrategy: 'balanced',
        narrativeThreadDormantChapterThreshold: 5,
        genre: '悬疑',
        subGenre: '',
        targetAudience: '',
        totalChapters: 1,
        wordsPerChapter: 1000,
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
          name: '单章蓝图',
          content: '{{novel_config_summary}}\n{{chapter_content}}',
          systemRole: '结构分析师',
          isCustom: false,
        },
      },
      chapters: [{ number: 1, title: '匿名信', content: '雨夜来信。', contentFingerprint: '1'.repeat(64), wordCount: 5 }],
    }

    await expect(new RuntimeInferBlueprintsPerChapterCommand(deps).execute({
      step: {},
      context,
      callbacks: { ...callbacks, log },
    })).rejects.toThrow()

    const lines = log.mock.calls.map(([line]) => String(line))
    expect(attempts()).toBe(2)
    expect(advances()).toBe(1)
    expect(promptsSeen[1]).toContain('精简')
    expect(lines).toContain('Blueprint inference did not finish: Too long for the model. In Settings, raise its max output or use another model.')
    expect(lines.some(line => line.includes('GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE'))).toBe(false)
    expect(lines.some(line => line.includes('Retrying Chapter 1 with validation feedback'))).toBe(false)
  })

  it('completes and commits a single chapter when compact retry succeeds after initial length truncation', async () => {
    stubIpcInvoke(channel => {
      if (channel === 'db:blueprint-character-sync-get') {
        return { status: 'completed', completionReceipt: { operationId: 'sync-1', status: 'committed' } }
      }
      return { success: true }
    })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    let call = 0
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (_messages, streamCallbacks) => {
        call += 1
        if (call === 1) {
          streamCallbacks.onDone?.('{"blueprints":[{"chapterNumber":1,"title":"匿名信"', undefined, 'length')
          return 'length-single-1'
        }
        streamCallbacks.onDone?.(JSON.stringify({
          blueprints: [{
            chapterNumber: 1,
            title: '匿名信',
            role: '起',
            purpose: '引出悬案',
            keyEvents: '主角收到雨夜匿名信。',
            characters: ['主角'],
            relationships: [],
            suspenseHook: '门外脚步声停住。',
          }],
        }), undefined, 'stop')
        return 'stop-compact-2'
      }),
    })
    const slot = { runId: 'import-run-1', stage: 'blueprints' as const, batchId: '1-1-11111111' }
    const { deps, attempts, advances } = createImportSlotEnforcingDeps({ mainOwned: true })
    const context = createContext()
    context.data.importGenerationSlot = slot
    context.data.importRunExecution = { owner: 'owner-1', epoch: 1 }
    context.data.importGenerationContext = {
      slot,
      manifestFingerprint: 'a'.repeat(64),
      totalChapters: 1,
      totalWords: 5,
      core: {
        projectName: '测试书',
        writingLanguage: 'zh-CN',
        creativeStrategy: 'balanced',
        narrativeThreadDormantChapterThreshold: 5,
        genre: '悬疑',
        subGenre: '',
        targetAudience: '',
        totalChapters: 1,
        wordsPerChapter: 1000,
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
          name: '单章蓝图',
          content: '{{novel_config_summary}}\n{{chapter_content}}',
          systemRole: '结构分析师',
          isCustom: false,
        },
      },
      chapters: [{ number: 1, title: '匿名信', content: '雨夜来信。', contentFingerprint: '1'.repeat(64), wordCount: 5 }],
    }
    const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>()
      .mockResolvedValue({
        operationId: 'op-compact-1',
        startChapter: 1,
        endChapter: 1,
        snapshot: [{ chapterNumber: 1, title: '匿名信', role: '起', purpose: '引出悬案', keyEvents: '主角收到雨夜匿名信。', characters: ['主角'], suspenseHook: '门外脚步声停住。', userGuidance: '', notes: '', notesUpdatedAt: '' }],
        characterSyncOperation: { operationId: 'sync-1', status: 'already-satisfied' },
      } as unknown as BlueprintRangeCommitReceipt)

    await new RuntimeInferBlueprintsPerChapterCommand(deps, commit).execute({
      step: {},
      context,
      callbacks,
    })

    expect(attempts()).toBe(2)
    expect(advances()).toBe(1)
    expect(commit).toHaveBeenCalledOnce()
    expect(commit.mock.calls[0]?.[0].generationRunHandle?.runId).toBe('import-run-retry-1')
  })

  it('advances single-chapter slot for compact retry when syntax repair after stop malformed JSON returns length', async () => {
    stubIpcInvoke(channel => {
      if (channel === 'db:blueprint-character-sync-get') {
        return { status: 'completed', completionReceipt: { operationId: 'sync-1', status: 'committed' } }
      }
      return { success: true }
    })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    let call = 0
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (_messages, streamCallbacks) => {
        call += 1
        if (call === 1) {
          streamCallbacks.onDone?.('{"blueprints":[broken', undefined, 'stop')
          return 'stop-malformed-single-1'
        }
        if (call === 2) {
          streamCallbacks.onDone?.('{"blueprints":[{"chapterNumber":1', undefined, 'length')
          return 'repair-length-single-2'
        }
        streamCallbacks.onDone?.(JSON.stringify({
          blueprints: [{
            chapterNumber: 1,
            title: '匿名信',
            role: '起',
            purpose: '引出悬案',
            keyEvents: '主角收到雨夜匿名信。',
            characters: ['主角'],
            relationships: [],
            suspenseHook: '门外脚步声停住。',
          }],
        }), undefined, 'stop')
        return 'stop-compact-single-3'
      }),
    })
    const slot = { runId: 'import-run-1', stage: 'blueprints' as const, batchId: '1-1-11111111' }
    const { deps, attempts, advances } = createImportSlotEnforcingDeps({ mainOwned: true })
    const context = createContext()
    context.data.importGenerationSlot = slot
    context.data.importRunExecution = { owner: 'owner-1', epoch: 1 }
    context.data.importGenerationContext = {
      slot,
      manifestFingerprint: 'a'.repeat(64),
      totalChapters: 1,
      totalWords: 5,
      core: {
        projectName: '测试书',
        writingLanguage: 'zh-CN',
        creativeStrategy: 'balanced',
        narrativeThreadDormantChapterThreshold: 5,
        genre: '悬疑',
        subGenre: '',
        targetAudience: '',
        totalChapters: 1,
        wordsPerChapter: 1000,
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
          name: '单章蓝图',
          content: '{{novel_config_summary}}\n{{chapter_content}}',
          systemRole: '结构分析师',
          isCustom: false,
        },
      },
      chapters: [{ number: 1, title: '匿名信', content: '雨夜来信。', contentFingerprint: '1'.repeat(64), wordCount: 5 }],
    }
    const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>()
      .mockResolvedValue({
        operationId: 'op-compact-repair-1',
        startChapter: 1,
        endChapter: 1,
        snapshot: [{ chapterNumber: 1, title: '匿名信', role: '起', purpose: '引出悬案', keyEvents: '主角收到雨夜匿名信。', characters: ['主角'], suspenseHook: '门外脚步声停住。', userGuidance: '', notes: '', notesUpdatedAt: '' }],
        characterSyncOperation: { operationId: 'sync-1', status: 'already-satisfied' },
      } as unknown as BlueprintRangeCommitReceipt)

    await new RuntimeInferBlueprintsPerChapterCommand(deps, commit).execute({
      step: {},
      context,
      callbacks,
    })

    expect(attempts()).toBe(3)
    expect(advances()).toBe(1)
    expect(commit).toHaveBeenCalledOnce()
    expect(commit.mock.calls[0]?.[0].generationRunHandle?.runId).toBe('import-run-retry-1')
  })

  it('still runs syntax repair and compact validation retry when previous attempts finish with stop', async () => {
    stubIpcInvoke(() => { throw new Error('unexpected IPC') })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    const invalidSchemaJson = JSON.stringify({
      blueprints: [{
        chapterNumber: 1,
        title: '启程',
        role: '建置',
        purpose: '引出主角目标',
        keyEvents: '主角发现异常',
        characters: ['主角', '故人'],
        relationships: [{ from: '主角', to: '故人' }],
        suspenseHook: '门外有人',
      }],
    })
    const validBlueprintJson = JSON.stringify({
      blueprints: [{
        chapterNumber: 1,
        title: '启程',
        role: '建置',
        purpose: '引出主角目标',
        keyEvents: '主角发现异常',
        characters: ['主角', '故人'],
        relationships: [{ from: '主角', to: '故人', relation: '旧识' }],
        suspenseHook: '门外有人',
      }],
    })
    const malformedJson = invalidSchemaJson.slice(0, -2)
    let call = 0
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (_messages, streamCallbacks) => {
        call += 1
        const payload = call === 1 ? malformedJson : call === 2 ? invalidSchemaJson : validBlueprintJson
        streamCallbacks.onDone?.(payload, undefined, 'stop')
        return `stop-retry-${call}`
      }),
    })
    const { deps, attempts } = createImportSlotEnforcingDeps()
    const log = vi.fn()
    const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>()
      .mockRejectedValue(new Error('captured-commit'))

    await expect(new RuntimeInferBlueprintsPerChapterCommand(deps, commit).execute({
      step: {},
      context: createContext(),
      callbacks: { ...callbacks, log },
    })).rejects.toThrow('captured-commit')

    expect(attempts()).toBe(3)
    expect(log).toHaveBeenCalledWith('  正在按校验诊断重试第 1 章...')
    expect(commit.mock.calls[0]?.[0].blueprints).toMatchObject([{
      chapterNumber: 1,
      relationshipHints: [{ from: '主角', to: '故人', relation: '旧识' }],
    }])
  })

  it('performs zero per-chapter writes and throws when the one range commit fails', async () => {
    const invoke = stubIpcInvoke((channel) => {
      if (channel === 'db:blueprint-commit-range') return { success: false, failure: { code: 'BLUEPRINT_WRITE_FAILED', note: { key: 'error.blueprintWriteFailed' } } }
      return { success: true }
    })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(JSON.stringify({
          blueprints: [{
            chapterNumber: 1,
            title: '启程',
            role: '建置',
            purpose: '引出主角目标',
            keyEvents: '主角发现异常',
            characters: ['主角'],
            relationshipHints: [],
            suspenseHook: '门外有人',
          }],
        }), undefined, 'stop')
        return 'import-blueprint-request'
      }) })
    const command = new InferBlueprintsPerChapterCommand()

    await expect(command.execute({ step: {}, context: createContext(), callbacks })).rejects.toThrow('导入的蓝图没保存')
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('db:blueprint-upsert')
  })

  it('explains a request-limit stop without the code and records the code in the diagnostics log', async () => {
    stubIpcInvoke(() => ({ success: true }))
    const session = { complete: vi.fn(async () => { throw new Error('ROOT_BUDGET_EXHAUSTED') }) }
    const runtime = { execute: (operation: (scope: { session: typeof session }) => Promise<unknown>) => operation({ session }) }
    const log = vi.fn()

    const failure = await new RuntimeInferBlueprintsPerChapterCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context: createContext(), callbacks: { ...callbacks, log } })
      .catch((error: Error) => error)

    expect((failure as Error).message).toBe(failureText(shown('zh-CN'), importStopFailure('ROOT_BUDGET_EXHAUSTED')))
    expect((failure as Error).message).not.toContain('ROOT_BUDGET_EXHAUSTED')
    expect(log.mock.calls.flat().some(line => String(line).includes('ROOT_BUDGET_EXHAUSTED'))).toBe(true)
  })

  it.each([
    ['主进程拒绝已取消的请求', () => new Error('GENERATION_ACTION_CANCELLED')],
    ['会话因取消中止', () => new GenerationHarnessError('CANCELLED', '生成请求已取消。')],
  ])('作者在两批蓝图推演之间取消（%s）：抛出的仍是取消', async (_label, rejection) => {
    stubIpcInvoke(() => ({ success: true }))
    const context = createContext()
    const session = { complete: vi.fn(async () => { context.cancelled = true; throw rejection() }) }
    const runtime = { execute: (operation: (scope: { session: typeof session }) => Promise<unknown>) => operation({ session }) }

    const failure = await new RuntimeInferBlueprintsPerChapterCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })
      .catch((error: Error) => error)

    expect(isWorkflowCancellation(failure)).toBe(true)
  })

  it('取消请求之后蓝图推演遇到真实的预算用完：仍是失败，不算取消', async () => {
    stubIpcInvoke(() => ({ success: true }))
    const context = createContext()
    const session = { complete: vi.fn(async () => { context.cancelled = true; throw new Error('ROOT_BUDGET_EXHAUSTED') }) }
    const runtime = { execute: (operation: (scope: { session: typeof session }) => Promise<unknown>) => operation({ session }) }

    const failure = await new RuntimeInferBlueprintsPerChapterCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })
      .catch((error: Error) => error)

    expect(isWorkflowCancellation(failure)).toBe(false)
    expect((failure as Error).message).toBe(failureText(shown('zh-CN'), importStopFailure('ROOT_BUDGET_EXHAUSTED')))
  })

  it('does not point an English request-limit stop at the token settings', async () => {
    stubIpcInvoke(() => ({ success: true }))
    const session = { complete: vi.fn(async () => { throw new Error('ROOT_BUDGET_EXHAUSTED') }) }
    const runtime = { execute: (operation: (scope: { session: typeof session }) => Promise<unknown>) => operation({ session }) }
    const context = createContext()
    context.uiLocale = 'en-US'
    context.interfaceLocale = shown('en-US')

    const failure = await new RuntimeInferBlueprintsPerChapterCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })
      .catch((error: Error) => error)

    expect((failure as Error).message).toContain(failureText(shown('en-US'), importStopFailure('ROOT_BUDGET_EXHAUSTED')))
    expect((failure as Error).message).not.toMatch(/token/iu)
  })

  it('explains a storage failure during blueprint inference with the import storage message', async () => {
    stubIpcInvoke(() => ({ success: true }))
    const receipt = { purpose: 'import-inference', finishReason: 'error', failureCode: 'GENERATION_STORAGE_FAILED', budget: { requestedOutputTokens: 1 } }
    const session = { complete: vi.fn(async () => ({ status: 'incomplete', finishReason: 'error', content: '', receipt })) }
    const runtime = { execute: (operation: (scope: { session: typeof session }) => Promise<unknown>) => operation({ session }) }

    const failure = await new RuntimeInferBlueprintsPerChapterCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context: createContext(), callbacks })
      .catch((error: Error) => error)

    expect((failure as Error).message).toBe(failureText(shown('zh-CN'), importStopFailure('GENERATION_STORAGE_FAILED')))
    expect((failure as Error).message).toContain('继续导入')
  })

  it('explains a blueprint stop of an author-manuscript inference without Start over', async () => {
    stubIpcInvoke(() => ({ success: true }))
    const session = { complete: vi.fn(async () => { throw new Error('ROOT_BUDGET_EXHAUSTED') }) }
    const runtime = { execute: (operation: (scope: { session: typeof session }) => Promise<unknown>) => operation({ session }) }
    const context = createContext()
    context.data.importRunPurpose = 'author-manuscript'

    const failure = await new RuntimeInferBlueprintsPerChapterCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })
      .catch((error: Error) => error)

    expect((failure as Error).message).toBe(failureText(shown('zh-CN'), importStopFailure('ROOT_BUDGET_EXHAUSTED', false, 'author-manuscript')))
    expect((failure as Error).message).not.toContain('重新开始')
  })

  it('logs the content filter finish reason for a Japanese interface', async () => {
    stubIpcInvoke(() => ({ success: true }))
    const receipt = { purpose: 'import-inference', finishReason: 'content_filter', budget: { requestedOutputTokens: 1 } }
    const session = { complete: vi.fn(async () => ({ status: 'incomplete', finishReason: 'content_filter', content: '', receipt })) }
    const runtime = { execute: (operation: (scope: { session: typeof session }) => Promise<unknown>) => operation({ session }) }
    const context = createContext()
    context.uiLocale = 'en-US'
    context.interfaceLocale = shown('ja-JP')

    await expect(new RuntimeInferBlueprintsPerChapterCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })).rejects.toThrow()

    const lines = vi.mocked(callbacks.log).mock.calls.map(([line]) => line)
    expect(lines).toContain('Blueprint inference diagnostic: finishReason=content_filter')
    for (const line of lines) expect(line).not.toMatch(/结构化|蓝图推演/u)
  })

  function mockBlueprintWithoutRelation() {
    const invoke = stubIpcInvoke((channel) => {
      throw new Error(`unexpected mutation ${channel}`)
    })
    const generateStream = vi.fn<FakeGenerateStream>(
      async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(JSON.stringify({
          blueprints: [{
            chapterNumber: 1,
            title: '启程',
            role: '建置',
            purpose: '引出主角目标',
            keyEvents: '主角发现异常',
            characters: ['主角', '故人'],
            relationships: [{ from: '主角', to: '故人' }],
            suspenseHook: '门外有人',
          }],
        }), undefined, 'stop')
        return 'import-blueprint-request'
      },
    )
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream })
    return { invoke, generateStream }
  }

  it('fails closed with a stable relationship diagnostic when relation is missing', async () => {
    const { invoke, generateStream } = mockBlueprintWithoutRelation()

    await expect(new InferBlueprintsPerChapterCommand().execute({
      step: {},
      context: createContext(),
      callbacks,
    })).rejects.toThrow(/^已导入的都在，还差蓝图。请到「小说拆解与仿写」继续导入。$/u)
    expect(vi.mocked(callbacks.log)).toHaveBeenCalledWith(expect.stringContaining('code=missing_field path=blueprints[0].relationships[0].relation field=relation'))

    expect(generateStream).toHaveBeenCalledTimes(2)
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('db:blueprint-commit-range')
  })

  const letterBlueprint = {
    chapterNumber: 1, title: '戏箱', role: '发展', purpose: '核对旧戏箱账目',
    keyEvents: '沈青梧翻查戏箱，发现提及顾怀瑾的旧信。',
    characters: ['沈青梧'],
    relationships: [{ from: '沈青梧', to: '顾怀瑾', relation: '旧识' }],
    suspenseHook: '信封背面留着另一枚印章。',
  }

  function mockImportResponses(...responses: unknown[]) {
    const commits: BlueprintRangeCommitRequest[] = []
    const invoke = stubIpcInvoke((channel, request) => {
      if (channel === 'db:blueprint-commit-range') {
        const range = request as BlueprintRangeCommitRequest
        commits.push(range)
        return { success: true, receipt: {
          operationId: range.operationId, snapshot: range.blueprints, characterSyncOperation: { operationId: 'sync' },
        } }
      }
      if (channel === 'db:blueprint-character-sync-get') {
        return { status: 'completed', completionReceipt: { operationId: 'sync', status: 'committed' } }
      }
      return acceptGlobalFacts(channel, request)
    })
    const prompts: string[] = []
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
      prompts.push(messages.map(message => message.content).join('\n'))
      streamCallbacks.onDone?.(JSON.stringify(responses[prompts.length - 1]), undefined, 'stop')
      return `import-request-${prompts.length}`
    }) })
    return { commits, prompts, invoke }
  }

  it('ignores an off-stage hint on the first response and logs only counts in English', async () => {
    const { commits, prompts } = mockImportResponses({ blueprints: [letterBlueprint] })
    const context = createContext()
    context.uiLocale = 'en-US'
    context.interfaceLocale = shown('en-US')
    await new InferBlueprintsPerChapterCommand().execute({ step: {}, context, callbacks })

    expect(prompts).toHaveLength(1)
    expect(commits).toHaveLength(1)
    expect(commits[0]!.blueprints).toMatchObject([{
      chapterNumber: 1, characters: ['沈青梧'], keyEvents: letterBlueprint.keyEvents,
      relationshipHints: [], newCharacterCandidates: [],
    }])
    const lines = vi.mocked(callbacks.log).mock.calls.map(([line]) => line)
    expect(lines.filter(line => line.includes('off-stage'))).toEqual([
      'Chapter 1: ignored 1 relationship hint referencing off-stage characters (0 kept).',
    ])
    for (const line of lines) expect(line).not.toMatch(/\p{Script=Han}/u)
  })

  it('keeps strict endpoint diagnostics and compact retry for the legacy order', async () => {
    const { commits, prompts } = mockImportResponses(
      { blueprints: [letterBlueprint] },
      { blueprints: [{ ...letterBlueprint, relationships: [] }] },
    )
    const context = createContext()
    context.data.importBlueprintsBeforeGlobal = false
    await new InferBlueprintsPerChapterCommand().execute({ step: {}, context, callbacks })

    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('code=relationship_endpoint_not_in_characters')
    expect(prompts[1]).toContain('path=blueprints[0].relationships[0]')
    expect(commits).toHaveLength(1)
    expect(callbacks.log).not.toHaveBeenCalledWith(expect.stringContaining('关系提示'))
  })

  it('commits all three chapters once and proceeds to global inference with only supported hints', async () => {
    const common = { role: '发展', purpose: '核对账目', suspenseHook: '谁改了账目？' }
    const kept = { from: '陆舟', to: '苏绾', relation: '同行' }
    const blueprints = [
      { ...common, chapterNumber: 1, title: '启程', keyEvents: '陆舟拜访顾岩。', characters: ['陆舟', '顾岩'],
        relationships: [{ from: '陆舟', to: '顾岩', relation: '旧识' }] },
      { ...common, chapterNumber: 2, title: '来信', keyEvents: '陆舟与苏绾读到顾岩的信。', characters: ['陆舟', '苏绾'],
        newCharacterCandidates: [{ name: '苏绾', role: 'supporting' }],
        relationships: [{ from: '顾岩', to: '陆舟', relation: '旧识' }, kept, { from: '苏绾', to: '顾岩', relation: '师徒' }] },
      { ...common, chapterNumber: 3, title: '追查', keyEvents: '苏绾独自查账。', characters: ['苏绾'], relationships: [] },
    ]
    const { commits, prompts, invoke } = mockImportResponses({ blueprints }, validInference())
    const context = createContext()
    const chapters = blueprints.map(item => ({
      number: item.chapterNumber, title: item.title, content: item.keyEvents, wordCount: item.keyEvents.length,
    }))
    context.data.chapters = chapters
    await new InferBlueprintsPerChapterCommand().execute({ step: {}, context, callbacks })

    expect(prompts).toHaveLength(1)
    expect(commits).toHaveLength(1)
    expect(commits[0]).toMatchObject({ startChapter: 1, endChapter: 3 })
    const committed = commits[0]!.blueprints
    expect(committed).toMatchObject(blueprints.map(({ relationships, ...item }) => ({
      ...item, newCharacterCandidates: [], relationshipHints: item.chapterNumber === 2 ? [kept] : relationships,
    })))
    const lines = vi.mocked(callbacks.log).mock.calls.map(([line]) => line)
    expect(lines.filter(line => line.includes('关系提示'))).toEqual([
      '第 2 章有 2 条关系提示涉及未出场人物，已忽略（保留 1 条）。',
    ])
    expect(lines.join('\n')).not.toMatch(/已丢弃 \d+ 条关系/u)

    context.data.importCastIndex = buildManuscriptCastIndex({
      blueprints: decodeBlueprintSemanticPayload(committed, [1, 2, 3]), chapters,
    })
    await new InferGlobalSettingsCommand().execute({ step: {}, context, callbacks })
    expect(prompts).toHaveLength(2)
    expect(invoke.mock.calls.map(([channel]) => channel)).toContain('db:import-global-facts-commit')
  })

  it('logs the missing relationship field in English without Han characters', async () => {
    mockBlueprintWithoutRelation()
    const context = createContext()
    context.uiLocale = 'en-US'
    context.interfaceLocale = shown('en-US')

    await expect(new InferBlueprintsPerChapterCommand().execute({ step: {}, context, callbacks })).rejects.toThrow()

    const lines = vi.mocked(callbacks.log).mock.calls.map(([line]) => line)
    expect(lines).toContain('Blueprint inference diagnostic: code=missing_field path=blueprints[0].relationships[0].relation field=relation')
    for (const line of lines) expect(line).not.toMatch(/\p{Script=Han}/u)
  })

  it('records the atomic commit receipt and completes its durable character-sync operation before success', async () => {
    const workflowContext = createContext()
    const snapshot = [{
      chapterNumber: 1,
      title: '启程',
      role: '建置',
      purpose: '引出主角目标',
      keyEvents: '主角发现异常',
      characters: ['主角'],
      relationshipHints: [],
      suspenseHook: '门外有人',
      userGuidance: '',
      notes: '',
      notesUpdatedAt: '',
    }]
    const invoke = stubIpcInvoke((channel) => {
      if (channel === 'db:blueprint-commit-range') {
        return {
          success: true,
          receipt: {
            mode: 'replace-range',
            operationId: 'import-commit',
            payloadHash: 'payload',
            idempotent: false,
            startChapter: 1,
            endChapter: 1,
            chapterNumbers: [1],
            snapshot,
            characterSyncInput: snapshot,
            characterSyncOperation: {
              operationId: 'import-sync',
              blueprintCommitOperationId: 'import-commit',
              blueprintCommitPayloadHash: 'payload',
              status: 'pending',
              startChapter: 1,
              endChapter: 1,
              characterSyncInput: snapshot,
              createdAt: '2026-01-01',
              updatedAt: '2026-01-01',
            },
          },
        }
      }
      if (channel === 'db:blueprint-character-sync-get') {
        return {
          operationId: 'import-sync',
          status: 'pending',
          characterSyncInput: snapshot,
        }
      }
      if (channel === 'character-proposal:stage') return { proposalBatchId: 'import-proposal', revision: 0, status: 'pending-approval', items: [], source: { kind: 'directory', operationId: 'import-sync' } }
      if (channel === 'db:character-roster-read') {
        return {
          status: 'ready',
          revision: 1,
          entries: [{ name: '主角' }],
        }
      }
      if (channel === 'db:blueprint-character-sync-complete') {
        return {
          success: true,
          operation: {
            status: 'completed',
            completionReceipt: {
              blueprintCommitOperationId: 'import-commit',
              operationId: 'import-sync',
              status: 'committed',
            },
          },
        }
      }
      throw new Error(`unexpected ${channel}`)
    })
    let generationPrompt = ''
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (
        messages: Parameters<FakeGenerateStream>[0],
        streamCallbacks: Parameters<FakeGenerateStream>[1],
      ) => {
        generationPrompt = messages.map(message => message.content).join('\n')
        streamCallbacks.onDone?.(JSON.stringify({
          blueprints: [{
            chapterNumber: 1,
            title: '启程',
            role: '建置',
            purpose: '引出主角目标',
            keyEvents: '主角发现异常',
            characters: ['主角'],
            relationships: [],
            suspenseHook: '门外有人',
            endState: '主角推门出去',
            mustAvoid: '不要写门外是谁',
          }],
        }), undefined, 'stop')
        return 'import-blueprint-request'
      }) })

    await new InferBlueprintsPerChapterCommand().execute({
      step: {},
      context: workflowContext,
      callbacks,
    })

    expect(workflowContext.data.blueprintCommitReceipt).toMatchObject({ operationId: 'import-commit' })
    expect(workflowContext.data.blueprintCharacterSyncReceipt).toMatchObject({ operationId: 'import-sync' })
    expect(generationPrompt).toContain('relationships 必须是数组')
    expect(generationPrompt).toContain('每项必须含非空 from、to、relation')
    expect(generationPrompt).not.toContain('relationshipHints（无关系时为空数组）')
    expect(generationPrompt).not.toContain('章节衔接字段')
    const [imported] = (invoke.mock.calls.find(([channel]) => channel === 'db:blueprint-commit-range')?.[1] as { blueprints: Record<string, unknown>[] }).blueprints
    expect(imported).toMatchObject({ chapterNumber: 1, suspenseHook: '门外有人' })
    expect(imported).not.toHaveProperty('endState')
    expect(imported).not.toHaveProperty('mustAvoid')
    expect(invoke.mock.calls.map(([channel]) => channel)).toContain('db:blueprint-character-sync-complete')
    expect(invoke.mock.calls.map(([channel]) => channel)).toContain('character-proposal:stage')
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('db:character-roster-commit')
  })
})

describe('InferGlobalSettingsCommand', () => {
  it('uses the frozen full manifest chapter count instead of the bounded sample size', async () => {
    successfulInferenceIpc()
    const workflowContext = createContext()
    workflowContext.data.chapters = Array.from({ length: 5 }, (_, index) => ({
      number: index + 1,
      title: `样本 ${index + 1}`,
      content: `有界样本 ${index + 1}`,
      wordCount: 6,
    }))
    workflowContext.data.importRunTotalChapters = 23
    let prompt = ''
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
        prompt = messages.map(message => message.content).join('\n')
        streamCallbacks.onDone?.(JSON.stringify(validInference()), undefined, 'stop')
        return 'full-manifest-count'
      }) })

    await new InferGlobalSettingsCommand().execute({
      step: {}, context: workflowContext, callbacks,
    })

    expect(prompt).toContain('【总章数】23 章')
    expect(prompt).not.toContain('【总章数】5 章')
  })

  it('uses the frozen English writing language for inference and syntax repair without rewriting imported UTF-8', async () => {
    const invoke = successfulInferenceIpc()
    const importedText = 'The sign reads “夜航 Café” — déjà vu.'
    const inferred = validInference()
    inferred.novelConfig.coreOutline = 'Preserve “夜航 Café” exactly.'
    const valid = JSON.stringify(inferred)
    const malformed = valid.slice(0, -1)
    const observed: Array<Array<{ role: string; content: string }>> = []
    const generateStream = vi.fn<FakeGenerateStream>(
      async (messages, streamCallbacks) => {
        observed.push(messages)
        streamCallbacks.onDone?.(observed.length === 1 ? malformed : valid, undefined, 'stop')
        return `import-language-${observed.length}`
      },
    )
    useProjectStore.setState(state => ({
      currentProject: state.currentProject
        ? {
            ...state.currentProject,
            novelConfig: { ...state.currentProject.novelConfig, writingLanguage: 'en-US' },
          }
        : null,
    }))
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream })
    const context = createContext()
    context.writingLanguage = 'en-US'
    context.uiLocale = 'en-US'
    context.interfaceLocale = shown('en-US')
    context.writingSkills = Object.freeze({
      planning: Object.freeze({
        skillId: 'user:import-planning', name: 'Import planning', stage: 'planning' as const,
        source: 'user' as const, writingLanguage: 'en-US' as const,
        content: 'Preserve imported causal facts.', utf8Bytes: 31,
      }),
    })
    context.data.chapters = [{
      number: 1,
      title: 'Night Café 夜航',
      content: importedText,
      wordCount: importedText.length,
    }]

    await new InferGlobalSettingsCommand().execute({ step: {}, context, callbacks })

    expect(observed).toHaveLength(2)
    expect(observed[0]?.[0]?.content).toContain('senior fiction editor')
    expect(observed[0]?.[1]?.content).toContain('[Supplemental writing skill: Import planning]')
    expect(observed[1]?.[1]?.content).toContain('[Supplemental writing skill: Import planning]')
    expect(observed[0]?.[1]?.content).toContain(importedText)
    expect(observed[0]?.map(message => message.content).join('\n')).not.toContain('【小说全文采样】')
    expect(observed[1]?.[0]?.content).toContain('You repair JSON syntax only')
    expect(observed[1]?.[1]?.content).toContain('Malformed candidate')
    expect(observed[1]?.[1]?.content).toContain('Preserve “夜航 Café” exactly.')
    expect(context.data.novelConfigSummary).toBe(
      `Genre: ${inferred.novelConfig.genre} | Subgenre: ${inferred.novelConfig.subGenre} | Audience: ${inferred.novelConfig.targetAudience}\n`
      + `Outline: ${inferred.novelConfig.coreOutline}\n`
      + `World: ${inferred.novelConfig.worldSetting}\n`
      + `Central advantage: ${inferred.novelConfig.goldenFinger}\n`
      + `Protagonist: ${inferred.novelConfig.protagonistProfile}`,
    )
    const initialBuiltIn = stripExactPayloads(
      observed[0]?.map(message => message.content).join('\n') ?? '',
      [importedText],
    )
    const repairBuiltIn = stripExactPayloads(
      observed[1]?.map(message => message.content).join('\n') ?? '',
      [malformed],
    )
    expect(initialBuiltIn).not.toMatch(CJK_TEXT)
    expect(repairBuiltIn).not.toMatch(CJK_TEXT)
    expect(callbacks.log).toHaveBeenCalledWith('Retrieving key passages from the vector knowledge base...')
    expect(callbacks.log).toHaveBeenCalledWith('Running AI inference for the global novel configuration...')
    expect(callbacks.log).toHaveBeenCalledWith(
      `The novel configuration, non-character architecture, and ${inferred.characterCards.length} character cards were committed atomically`,
    )
    const commitCalls = invoke.mock.calls.filter(([channel]) => channel === 'db:import-global-facts-commit')
    expect(commitCalls).toHaveLength(1)
    const committedCore = (commitCalls[0]?.[1] as { core: { coreOutline: string } }).core
    expect(committedCore.coreOutline).toBe(inferred.novelConfig.coreOutline)
    expect(new TextEncoder().encode(committedCore.coreOutline))
      .toEqual(new TextEncoder().encode(inferred.novelConfig.coreOutline))
  })

  it('repairs one direct malformed JSON response on the same lease before writing', async () => {
    const invoke = successfulInferenceIpc()
    const valid = JSON.stringify(validInference())
    const malformed = valid.slice(0, -1)
    const generateStream = vi.fn<FakeGenerateStream>(
      async (_messages, streamCallbacks, _modelId, options) => {
        expect(invoke.mock.calls.filter(([channel]) => channel === 'kb:search')).toHaveLength(4)
        streamCallbacks.onDone?.(generateStream.mock.calls.length === 1 ? malformed : valid, undefined, 'stop')
        return String(options?.modelExecutionLeaseId)
      },
    )
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream })
    const promptBudgetLog = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    let repairReport: Record<string, unknown> | undefined

    try {
      await new InferGlobalSettingsCommand().execute({ step: {}, context: createContext(), callbacks })
      repairReport = promptBudgetLog.mock.calls
        .find(([label]) => label === '[GenerationPromptBudget]')?.[1] as Record<string, unknown> | undefined
    } finally {
      promptBudgetLog.mockRestore()
    }

    expect(generateStream).toHaveBeenCalledTimes(2)
    const leaseIds = generateStream.mock.calls.map(call => call[3]?.modelExecutionLeaseId)
    expect(fakeLeaseModelId(leaseIds[0])).toBe('model-a')
    expect(leaseIds).toEqual([leaseIds[0], leaseIds[0]])
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:import-global-facts-commit')).toHaveLength(1)
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('project:save')
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('db:project-core-update')
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('db:character-roster-commit')
    expect(repairReport).toBeDefined()
    expect(Object.keys(repairReport!)).toEqual([
      'totalUtf8Bytes',
      'limitUtf8Bytes',
      'contextWindowTokens',
      'estimatedInputTokens',
      'reservedOutputTokens',
      'sections',
      'modelId',
      'errorCode',
    ])
    expect(repairReport!.sections).toEqual(expect.arrayContaining([
      expect.objectContaining({ sectionName: 'repair-contract' }),
      expect.objectContaining({ sectionName: 'repair-candidate' }),
    ]))
    expect(JSON.stringify(repairReport)).not.toContain(malformed)
  })

  it('routes an oversized direct-repair candidate through the typed shared preflight', async () => {
    const invoke = successfulInferenceIpc()
    const oversizedCandidate = '{'.repeat(32_769)
    const generateStream = vi.fn<FakeGenerateStream>(
      async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(oversizedCandidate, undefined, 'stop')
        return 'initial-import-inference'
      },
    )
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream })
    const diagnostic = vi.spyOn(console, 'info').mockImplementation(() => undefined)

    let failure: unknown
    try {
      await new InferGlobalSettingsCommand().execute({ step: {}, context: createContext(), callbacks })
    } catch (error) {
      failure = error
    } finally {
      diagnostic.mockRestore()
    }

    expect(failure).toMatchObject({
      name: 'PromptBudgetExceededError',
      code: 'PROMPT_BUDGET_EXHAUSTED',
      report: {
        sections: expect.arrayContaining([
          { sectionName: 'repair-candidate', utf8Bytes: 32_769 },
        ]),
      },
    })
    expect(failure).not.toHaveProperty('receipt')
    expect(generateStream).toHaveBeenCalledOnce()
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('db:import-global-facts-commit')
  })

  it('does not repair parseable semantic omissions and performs zero writes', async () => {
    const invoke = stubIpcInvoke((channel) => {
      if (channel === 'kb:search') return []
      throw new Error(`unexpected mutation ${channel}`)
    })
    const valid = validInference()
    const architectureFiles: Record<string, string> = { ...valid.architectureFiles }
    Reflect.deleteProperty(architectureFiles, 'synopsis')
    const invalid = { ...valid, architectureFiles }
    const generateStream = vi.fn<FakeGenerateStream>(
      async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(JSON.stringify(invalid), undefined, 'stop')
        return 'request'
      },
    )
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream })

    await expect(new InferGlobalSettingsCommand().execute({ step: {}, context: createContext(), callbacks }))
      .rejects.toThrow('推演没写入')
    expect(vi.mocked(callbacks.log)).toHaveBeenCalledWith(expect.stringContaining('code=missing_field path=architectureFiles.synopsis'))
    expect(generateStream).toHaveBeenCalledOnce()
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
      'kb:search', 'kb:search', 'kb:search', 'kb:search',
    ])
  })

  it('samples the same prompt text when reranking fell back', async () => {
    const hit = { text: '陆舟登上了雾港。', score: 0.8, fileName: '正文.txt' }
    const promptFor = async (searchHit: Record<string, unknown>) => {
      stubIpcInvoke((channel) => {
        if (channel === 'kb:search') return [searchHit]
        throw new Error(`unexpected IPC ${channel}`)
      })
      const generateStream = vi.fn<FakeGenerateStream>(
        async (_messages, streamCallbacks) => {
          streamCallbacks.onDone?.('{}', undefined, 'stop')
          return 'request'
        },
      )
      useLLMStore.setState({ defaultModelId: 'model-a' })
      useFakeModelStream.setState({ generateStream })
      await expect(new InferGlobalSettingsCommand().execute({ step: {}, context: createContext(), callbacks })).rejects.toThrow()
      return generateStream.mock.calls[0]![0]
    }

    const plain = await promptFor(hit)
    expect(JSON.stringify(plain)).toContain('陆舟登上了雾港。')
    await expect(promptFor({ ...hit, rerankFallback: 'http-error' })).resolves.toEqual(plain)
  })

  it('fails closed when the replacement is incomplete', async () => {
    const invoke = stubIpcInvoke((channel) => {
      if (channel === 'kb:search') return []
      throw new Error(`unexpected mutation ${channel}`)
    })
    const valid = JSON.stringify(validInference())
    const generateStream = vi.fn<FakeGenerateStream>(
      async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(generateStream.mock.calls.length === 1 ? valid.slice(0, -1) : valid, undefined,
          generateStream.mock.calls.length === 1 ? 'stop' : 'length')
        return 'request'
      },
    )
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream })

    await expect(new InferGlobalSettingsCommand().execute({ step: {}, context: createContext(), callbacks }))
      .rejects.toThrow(/内容太长没写完/)
    expect(generateStream).toHaveBeenCalledTimes(2)
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
      'kb:search', 'kb:search', 'kb:search', 'kb:search',
    ])
  })

  it('explains a storage failure of the global inference with the import storage message and logs the code', async () => {
    successfulInferenceIpc()
    const receipt = { purpose: 'import-inference', finishReason: 'error', failureCode: 'GENERATION_STORAGE_FAILED' }
    const session = { complete: vi.fn(async () => ({ status: 'incomplete', finishReason: 'error', content: '', receipt })) }
    const runtime = { execute: (operation: (scope: { session: typeof session }) => Promise<unknown>) => operation({ session }) }
    const log = vi.fn()

    const failure = await new RuntimeInferGlobalSettingsCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context: createContext(), callbacks: { ...callbacks, log } })
      .catch((error: Error) => error)

    expect((failure as Error).message).toBe(failureText(shown('zh-CN'), importStopFailure('GENERATION_STORAGE_FAILED', true)))
    expect((failure as Error).message).toContain('继续导入')
    expect(log.mock.calls.flat().some(line => String(line).includes('GENERATION_STORAGE_FAILED'))).toBe(true)
  })

  it('explains an in-flight active-time stop of the global inference as an active-time stop and logs the code', async () => {
    successfulInferenceIpc()
    const receipt = { purpose: 'import-inference', finishReason: 'error', failureCode: 'ROOT_BUDGET_EXHAUSTED' }
    const session = { complete: vi.fn(async () => ({ status: 'incomplete', finishReason: 'error', content: '', receipt })) }
    const runtime = { execute: (operation: (scope: { session: typeof session }) => Promise<unknown>) => operation({ session }) }
    const log = vi.fn()

    const failure = await new RuntimeInferGlobalSettingsCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context: createContext(), callbacks: { ...callbacks, log } })
      .catch((error: Error) => error)

    expect((failure as Error).message).toBe(failureText(shown('zh-CN'), importStopFailure('ROOT_BUDGET_EXHAUSTED', true)))
    expect(log.mock.calls.flat().some(line => String(line).includes('ROOT_BUDGET_EXHAUSTED'))).toBe(true)
  })

  it('accepts a valid response in one call', async () => {
    successfulInferenceIpc()
    const generateStream = vi.fn<FakeGenerateStream>(
      async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(JSON.stringify(validInference()), undefined, 'stop')
        return 'request'
      },
    )
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream })
    await new InferGlobalSettingsCommand().execute({ step: {}, context: createContext(), callbacks })
    expect(generateStream).toHaveBeenCalledOnce()
  })

  it('accepts a merged roster receipt when every inferred character is present with existing characters', async () => {
    const inferred = validInference()
    stubIpcInvoke((channel, request) => {
      if (channel === 'kb:search') return []
      if (channel === 'db:character-roster-read') return { status: 'ready', revision: 7, entries: [{ name: '旧角色' }] }
      if (channel === 'db:import-global-facts-commit') {
        const candidate = request as { operationId: string; core: object; characterEntries: unknown[] }
        return {
          success: true,
          receipt: {
            operationId: candidate.operationId,
            payloadHash: 'f'.repeat(64),
            idempotent: false,
            core: candidate.core,
            roster: {
              snapshot: {
                status: 'ready',
                entries: [{ name: '旧角色' }, ...candidate.characterEntries],
              },
            },
          },
        }
      }
      throw new Error(`unexpected IPC ${channel}`)
    })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(JSON.stringify(inferred), undefined, 'stop')
        return 'merged-roster-receipt'
      }) })

    await expect(new InferGlobalSettingsCommand().execute({
      step: {}, context: createContext(), callbacks,
    })).resolves.toBeUndefined()
  })

  it('rejects inferred free-text relationships before any roster commit', async () => {
    const invoke = stubIpcInvoke((channel) => {
      if (channel === 'kb:search') return []
      throw new Error(`unexpected IPC ${channel}`)
    })
    const invalid = validInference()
    invalid.characterCards[0].relationships = '与旧友苏绾保持复杂关系' as never
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(JSON.stringify(invalid), undefined, 'stop')
        return 'request'
      }) })

    await expect(new InferGlobalSettingsCommand().execute({ step: {}, context: createContext(), callbacks }))
      .rejects.toThrow('推演没写入')
    expect(vi.mocked(callbacks.log)).toHaveBeenCalledWith(expect.stringContaining('code=invalid_type path=characterCards[0].relationships'))

    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
      'kb:search',
      'kb:search',
      'kb:search',
      'kb:search',
    ])
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('db:character-roster-commit')
  })

  it('commits structurally complete inferred relationships through the atomic global-facts seam', async () => {
    const invoke = stubIpcInvoke((channel, request) => {
      if (channel === 'kb:search') return []
      if (channel === 'db:character-roster-read') return { status: 'ready', revision: 7, entries: [] }
      if (channel === 'db:import-global-facts-commit') {
        const candidate = request as { operationId: string; core: object; characterEntries: unknown[] }
        return {
          success: true,
          receipt: {
            operationId: candidate.operationId,
            payloadHash: 'f'.repeat(64),
            idempotent: false,
            core: candidate.core,
            roster: { snapshot: { status: 'ready', entries: candidate.characterEntries } },
          },
        }
      }
      throw new Error(`unexpected IPC ${channel}`)
    })
    const valid = validInference()
    ;(valid.characterCards[0].relationships as Array<{ target: string; relation: string }>).push({
      target: '苏绾',
      relation: '旧友',
    })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(JSON.stringify(valid), undefined, 'stop')
        return 'request'
      }) })

    await new InferGlobalSettingsCommand().execute({ step: {}, context: createContext(), callbacks })

    expect(invoke).toHaveBeenLastCalledWith(
      'db:import-global-facts-commit',
      expect.objectContaining({
        expectedRosterRevision: 7,
        characterEntries: expect.arrayContaining([
          expect.objectContaining({
            name: '陆舟',
            relationships: [{ target: '苏绾', relation: '旧友' }],
          }),
          expect.objectContaining({ name: '苏绾' }),
        ]),
      }),
      'C:\\tmp\\vela-import-test',
      expect.objectContaining({ projectId: 'project-1' }),
    )
  })

  it('stops and keeps renderer config unchanged when the atomic global-facts commit fails', async () => {
    stubIpcInvoke((channel) => {
      if (channel === 'kb:search') return []
      if (channel === 'db:character-roster-read') return { status: 'ready', revision: 7, entries: [] }
      if (channel === 'db:import-global-facts-commit') return { success: false, failure: { code: 'IMPORT_RUN_CHECK_FAILED' } }
      throw new Error(`unexpected IPC ${channel}`)
    })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(JSON.stringify(validInference()), undefined, 'stop')
        return 'request'
      }) })

    await expect(new InferGlobalSettingsCommand().execute({
      step: {},
      context: createContext(),
      callbacks,
    })).rejects.toThrow('导入没能继续，已导入的都在。请重试，还不行请反馈。')
    expect(useProjectStore.getState().currentProject?.novelConfig.genre).toBe('玄幻')
  })

  it('shows the atomic global-facts commit failure in Japanese for a ja-JP interface', async () => {
    stubIpcInvoke((channel) => {
      if (channel === 'kb:search') return []
      if (channel === 'db:character-roster-read') return { status: 'ready', revision: 7, entries: [] }
      if (channel === 'db:import-global-facts-commit') return { success: false, failure: { code: 'IMPORT_RUN_CHECK_FAILED' } }
      throw new Error(`unexpected IPC ${channel}`)
    })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(JSON.stringify(validInference()), undefined, 'stop')
        return 'request'
      }) })
    const context = createContext()
    context.interfaceLocale = shown('ja-JP')

    const failure = await new InferGlobalSettingsCommand().execute({ step: {}, context, callbacks }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toContain('取り込み済みの内容は残っています。')
    expect((failure as Error).message).not.toMatch(/[A-Za-z]{4}/u)
  })
})

describe('M02 text-import proposal receipts', () => {
  function proposalReceipt(request: import('../../../../shared/import-global-facts').ImportGlobalFactsRequest) {
    const domainRequest = { ...request }
    delete domainRequest.generationRunHandle
    return { operationId: request.operationId, payloadHash: 'f'.repeat(64), idempotent: false, core: structuredClone(request.core),
      characterProposal: { proposalBatchId: 'import-proposal', sourceHash: 'a'.repeat(64) }, proposalSource: structuredClone(domainRequest) }
  }
  function arrange(mutate?: (receipt: ReturnType<typeof proposalReceipt>) => void) {
    const invoke = stubIpcInvoke((channel, request) => {
      if (channel === 'kb:search' || channel === 'kb:search-writing-context') return []
      if (channel === 'db:character-roster-read') return { status: 'ready', revision: 7, entries: [] }
      if (channel === 'db:import-global-facts-commit') {
        const receipt = proposalReceipt(request as import('../../../../shared/import-global-facts').ImportGlobalFactsRequest)
        mutate?.(receipt)
        return { success: true, receipt }
      }
      throw new Error(`unexpected IPC ${channel}`)
    })
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (_messages, streamCallbacks) => {
      streamCallbacks.onDone?.(JSON.stringify(validInference()), undefined, 'stop'); return 'candidate-request'
    }) })
    return invoke
  }
  it('records source-exact proposals and does not report candidate count as created characters', async () => {
    const invoke = arrange(), context = createContext()
    context.mainGenerationRunHandle = { projectId: context.projectSession!.projectId, epoch: context.projectSession!.leaseId,
      rootActionId: 'import-root', runId: 'import-generation' }
    await new InferGlobalSettingsCommand().execute({ step: {}, context, callbacks })
    expect(context.data.importGlobalFactsReceipt).toMatchObject({ characterProposal: { proposalBatchId: 'import-proposal' } })
    expect(context.data.importGlobalInferenceCandidate).toBe(JSON.stringify(validInference()))
    expect(vi.mocked(callbacks.log)).toHaveBeenCalledWith(expect.stringContaining('3 条角色提议已原子保存'))
    expect(vi.mocked(callbacks.log)).toHaveBeenCalledWith(expect.stringContaining('尚未创建角色'))
    expect(invoke.mock.calls.some(([channel]) => channel === 'character-proposal:approve' || channel === 'db:character-roster-commit')).toBe(false)
  })
  it.each(['missing-entry', 'same-name-changed-field', 'changed-dynamic', 'changed-relationship', 'reordered', 'changed-operation', 'changed-core', 'mixed-lanes', 'invalid-hash'] as const)(
    'rejects %s instead of accepting name-only coverage', async mutation => {
      arrange(receipt => {
        const entries = receipt.proposalSource.characterEntries
        if (mutation === 'missing-entry') entries.pop()
        if (mutation === 'same-name-changed-field') entries[0].notes = '另一来源的备注'
        if (mutation === 'changed-dynamic') entries[0].currentState!.updatedAtChapter = 99
        if (mutation === 'changed-relationship') entries[0].relationships.push({ target: entries[1].name, relation: '伪造关系' })
        if (mutation === 'reordered') entries.reverse()
        if (mutation === 'changed-operation') receipt.proposalSource.operationId = 'other'
        if (mutation === 'changed-core') receipt.core.premise = 'other'
        if (mutation === 'mixed-lanes') Object.assign(receipt, { roster: { snapshot: { status: 'ready', entries } } })
        if (mutation === 'invalid-hash') receipt.characterProposal.sourceHash = 'invalid'
      })
      const context = createContext()
      await expect(new InferGlobalSettingsCommand().execute({ step: {}, context, callbacks })).rejects.toThrow('提交收据无效或覆盖不完整')
      expect(context.data.importGlobalFactsReceipt).toBeUndefined()
      expect(context.data.importGlobalInferenceCandidate).toBe(JSON.stringify(validInference()))
    },
  )
  it.each(['', '旧前提'])('原稿反推发布设定，不触发作者手改提醒，原前提为 %s', async premise => {
    arrange()
    const context = createContext()
    const slot = { runId: 'author-run', stage: 'global', batchId: 'done' }
    context.data.importGenerationSlot = slot
    context.data.importRunExecution = { owner: 'author', epoch: 1 }
    context.data.importGenerationContext = {
      slot, chapters: context.data.chapters, totalChapters: 1, totalWords: 18, core: { premise },
      prompts: { infer_novel_config_with_vectors: { content: '按原稿反推设定 {{sample_text}}', systemRole: '编辑' } },
    }
    const saved = vi.fn()
    const off = globalEventBus.on('STORY_FACTS_SAVED', saved)
    try {
      await new RuntimeInferGlobalSettingsCommand(workflowRuntimeDependencies, async request => ({
        ...proposalReceipt(request), mode: 'fill-empty', suggestions: [],
      }), true).execute({ step: {}, context, callbacks })
      expect(useProjectStore.getState().currentProject?.novelConfig.coreOutline).toBe(validInference().novelConfig.coreOutline)
      expect(saved).not.toHaveBeenCalled()
    } finally {
      off()
    }
  })

  it('作者原稿补空收据保留已有设定：命令接受它，界面显示实际保存的值并提示建议数', async () => {
    arrange(receipt => {
      Object.assign(receipt, {
        mode: 'fill-empty',
        suggestions: [{ field: 'genre', current: '作者的类型', inferred: receipt.core.genre }],
      })
      receipt.core.genre = '作者的类型'
    })

    await new InferGlobalSettingsCommand().execute({ step: {}, context: createContext(), callbacks })

    expect(useProjectStore.getState().currentProject?.novelConfig.genre).toBe('作者的类型')
    expect(vi.mocked(callbacks.log)).toHaveBeenCalledWith(expect.stringContaining('1 条与现有内容不同的反推结果放进了建议'))
  })
  it('反推等待期间作者在设定页改的、还没保存的内容，提交后仍然保留', async () => {
    arrange(receipt => {
      Object.assign(receipt, { mode: 'fill-empty', suggestions: [] })
      useProjectStore.getState().updateNovelConfig({ globalGuidance: '作者刚写、还没保存的要求' })
    })

    await new InferGlobalSettingsCommand().execute({ step: {}, context: createContext(), callbacks })

    expect(useProjectStore.getState().currentProject?.novelConfig.globalGuidance).toBe('作者刚写、还没保存的要求')
  })
  it('作者原稿反推只从作者自己的正文检索，不混入参考小说', async () => {
    const invoke = arrange()

    await new RuntimeInferGlobalSettingsCommand(workflowRuntimeDependencies, undefined, true)
      .execute({ step: {}, context: createContext(), callbacks })

    const searches = invoke.mock.calls.map(([channel]) => channel).filter(channel => String(channel).startsWith('kb:search'))
    expect(searches).toEqual(Array(4).fill('kb:search-writing-context'))
  })
  it('retains same-name candidates separately in the pending proposal receipt without approving character facts', async () => {
    const invoke = arrange(), context = createContext(), ambiguous = validInference()
    ambiguous.characterCards[1].name = ambiguous.characterCards[0].name
    ambiguous.characterCards[1].notes = '不同来源的独立事实'
    const raw = JSON.stringify(ambiguous)
    useFakeModelStream.setState({ generateStream: vi.fn(async (_messages, streamCallbacks) => {
      streamCallbacks.onDone?.(raw, undefined, 'stop'); return 'ambiguous-candidate'
    }) })
    await expect(new InferGlobalSettingsCommand().execute({ step: {}, context, callbacks })).resolves.toBeUndefined()
    expect(context.data.importGlobalInferenceCandidate).toBe(raw)
    const commits = invoke.mock.calls.filter(([channel]) => channel === 'db:import-global-facts-commit')
    expect(commits).toHaveLength(1)
    const request = commits[0][1] as import('../../../../shared/import-global-facts').ImportGlobalFactsRequest
    expect(request.characterEntries).toEqual(ambiguous.characterCards.map(card => ({ ...card, age: String(card.age) })))
    expect(request.characterEntries).toHaveLength(3)
    expect(request.characterEntries.filter(entry => entry.name === ambiguous.characterCards[0].name)).toHaveLength(2)
    expect(request.characterEntries[0].notes).not.toBe(request.characterEntries[1].notes)
    expect(context.data.importGlobalFactsReceipt).toEqual(proposalReceipt(request))
    expect(context.data.importGlobalFactsReceipt).not.toHaveProperty('roster')
    expect(vi.mocked(callbacks.log)).toHaveBeenCalledWith(expect.stringContaining('3 条角色提议已原子保存'))
    expect(vi.mocked(callbacks.log)).toHaveBeenCalledWith(expect.stringContaining('提议保留待采用，尚未创建角色'))
    expect(invoke.mock.calls.some(([channel]) => channel === 'character-proposal:approve' || channel === 'db:character-roster-commit')).toBe(false)
  })
})

describe('导入 slot 的输出没通过校验', () => {
  const handle = { projectId: 'project-1', epoch: 'lease-project-1', rootActionId: 'root-1', runId: 'run-1' }
  const blueprint = { chapterNumber: 1, title: '启程', role: '建置', purpose: '引出主角目标', keyEvents: '主角发现异常', characters: ['主角'], relationshipHints: [], suspenseHook: '门外有人' }

  function mainOwnedImport(content: string, handler: (channel: string, ...args: unknown[]) => unknown = () => ({ success: true })) {
    const invoke = stubIpcInvoke((channel, ...args) => {
      if (channel === 'generation:read') return { handle, candidates: [{ ...handle, artifactId: 'artifact-1', status: 'completed' }, { ...handle, artifactId: 'artifact-2', status: 'completed' }] }
      if (channel === 'generation:discard-candidate') return { handle, candidates: [] }
      return handler(channel, ...args)
    })
    const receipt = { purpose: 'import-inference', finishReason: 'stop', budget: { requestedOutputTokens: 1 } }
    const session = { complete: vi.fn<(task?: { purpose: string }) => Promise<unknown>>(async () => ({ status: 'completed', finishReason: 'stop', content, receipt })) }
    const runtime = { mainOwned: true, execute: (operation: (scope: { session: typeof session }) => Promise<unknown>) => operation({ session }) }
    const discarded = () => invoke.mock.calls.filter(([channel]) => channel === 'generation:discard-candidate').map(([, ...args]) => args.find(arg => typeof arg === 'string'))
    return { runtime, session, invoke, discarded, context: { ...createContext(), mainGenerationRunHandle: handle } }
  }

  it('蓝图输出缺章被拒：丢弃这个运行的全部候选，「继续导入」才会重新请求这一批', async () => {
    const { runtime, discarded, context } = mainOwnedImport(JSON.stringify({ blueprints: [] }))
    await expect(new RuntimeInferBlueprintsPerChapterCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })).rejects.toThrow(/^已导入的都在，还差蓝图。请到「小说拆解与仿写」继续导入。$/u)
    expect(discarded()).toEqual(['artifact-1', 'artifact-2'])
  })

  function replyInOrder(session: ReturnType<typeof mainOwnedImport>['session'], replies: string[]) {
    const reply = session.complete.getMockImplementation()!
    for (const content of replies) {
      session.complete.mockImplementationOnce(async () => ({ ...(await reply() as object), content }))
    }
    return () => session.complete.mock.calls.map(([task]) => task?.purpose)
  }

  it.each(['trailing comma', 'full-width colon'])('commits a %s correction without a repair request', async mistake => {
    const valid = JSON.stringify(validInference())
    const candidate = mistake === 'trailing comma'
      ? valid.replace('},"characterCards"', ',},"characterCards"')
      : valid.replace('"motivation":"', '"motivation："')
    expect(candidate).not.toEqual(valid)
    const { runtime, session, invoke, context } = mainOwnedImport(candidate, acceptGlobalFacts)
    await new RuntimeInferGlobalSettingsCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })
    expect(session.complete).toHaveBeenCalledTimes(1)
    expect(context.data.importGlobalInferenceCandidate).toBe(valid)
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:import-global-facts-commit')).toHaveLength(1)
  })

  it('全局设定的语法修复被拒：自动重新推演一次，第二次合规就照常提交，作者看不到错误', async () => {
    const { runtime, session, invoke, discarded, context } = mainOwnedImport('', acceptGlobalFacts)
    const purposes = replyInOrder(session, [unclosedNovelConfig, closedNovelConfig, closedNovelConfig])

    await new RuntimeInferGlobalSettingsCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })

    expect(purposes()).toEqual(['import-inference', 'import-inference:structured-syntax-repair', 'import-inference'])
    const commit = invoke.mock.calls.find(([channel]) => channel === 'db:import-global-facts-commit')
    expect((commit?.[1] as { core: { genre: string } }).core.genre).toBe(JSON.parse(closedNovelConfig).novelConfig.genre)
    expect(discarded()).toEqual([])
  })

  it('重新推演后修复仍被拒：报出新文案，丢弃这个运行的全部候选，不写入任何设定', async () => {
    const { runtime, session, invoke, discarded, context } = mainOwnedImport('', acceptGlobalFacts)
    const purposes = replyInOrder(session, [unclosedNovelConfig, closedNovelConfig, unclosedNovelConfig, closedNovelConfig])

    await expect(new RuntimeInferGlobalSettingsCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks }))
      .rejects.toThrow('推演没写入，已导入的都在。请到「小说拆解与仿写」继续导入。')

    expect(purposes()).toEqual([
      'import-inference', 'import-inference:structured-syntax-repair',
      'import-inference', 'import-inference:structured-syntax-repair',
    ])
    expect(discarded()).toEqual(['artifact-1', 'artifact-2'])
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('db:import-global-facts-commit')
  })

  it('全局设定输出解析不了：丢弃这个运行的全部候选', async () => {
    const { runtime, discarded, context } = mainOwnedImport(JSON.stringify({ novelConfig: {} }), channel => channel === 'kb:search' ? [] : { success: true })
    await expect(new RuntimeInferGlobalSettingsCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })).rejects.toThrow()
    expect(discarded()).toEqual(['artifact-1', 'artifact-2'])
  })

  it('首轮输出合法、补卡请求在发出前因租约过期失败：不丢弃首轮结果，「继续导入」重放它再补卡', async () => {
    const inference = validInference()
    inference.characterCards[0]!.relationships = [{ target: '无名氏', relation: '旧识' }] as never
    const { runtime, session, discarded, context } = mainOwnedImport(JSON.stringify(inference), channel => channel === 'kb:search' ? [] : { success: true })
    const first = session.complete.getMockImplementation()!
    session.complete.mockImplementationOnce(first).mockImplementationOnce(async () => { throw new Error('IMPORT_RUN_LEASE_EXPIRED') })
    await expect(new RuntimeInferGlobalSettingsCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })).rejects.toThrow('IMPORT_RUN_LEASE_EXPIRED')
    expect(session.complete).toHaveBeenCalledTimes(2)
    expect(discarded()).toEqual([])
  })

  it('原稿只有两位主要人物：反推出的两张卡照常提交', async () => {
    const inference = validInference()
    inference.characterCards = inference.characterCards.slice(0, 2)
    const { runtime, invoke, discarded, context } = mainOwnedImport(JSON.stringify(inference), acceptGlobalFacts)
    await new RuntimeInferGlobalSettingsCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context: { ...context, data: { ...context.data, importRunPurpose: 'author-manuscript' } }, callbacks })
    const commit = invoke.mock.calls.find(([channel]) => channel === 'db:import-global-facts-commit')
    expect((commit?.[1] as { characterEntries: Array<{ name: string }> }).characterEntries.map(entry => entry.name)).toEqual(['陆舟', '苏绾'])
    expect(discarded()).toEqual([])
  })

  it.each([
    ['author-manuscript', '原稿已保存，反推没写入。请到「小说拆解与仿写」继续导入。'],
    ['reference', '推演没写入，已导入的都在。请到「小说拆解与仿写」继续导入。'],
  ])('%s 反推结果不合要求：作者看到能照做的说明，诊断只进日志', async (purpose, expected) => {
    const inference = validInference()
    inference.characterCards = inference.characterCards.map(card => ({ ...card, role: 'supporting' as const }))
    const { runtime, invoke, discarded, context } = mainOwnedImport(JSON.stringify(inference), acceptGlobalFacts)
    const log = vi.fn()
    const failure = await new RuntimeInferGlobalSettingsCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context: { ...context, data: { ...context.data, importRunPurpose: purpose } }, callbacks: { ...callbacks, log } })
      .catch((error: Error) => error)
    expect((failure as Error).message).toBe(expected)
    expect(log.mock.calls.flat().join('\n')).toContain('code=missing_item path=characterCards.protagonist')
    expect(discarded()).toEqual(['artifact-1', 'artifact-2'])
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('db:import-global-facts-commit')
  })

  it('首轮去掉悬空关系仍解析不了（角色自指）：不再请求补卡，丢弃这个运行的候选', async () => {
    const inference = validInference()
    inference.characterCards[0]!.relationships = [{ target: '无名氏', relation: '旧识' }] as never
    inference.characterCards[1]!.relationships = [{ target: inference.characterCards[1]!.name, relation: '自省' }] as never
    const { runtime, session, discarded, context } = mainOwnedImport(JSON.stringify(inference), channel => channel === 'kb:search' ? [] : { success: true })
    await expect(new RuntimeInferGlobalSettingsCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })).rejects.toThrow('推演没写入')
    expect(vi.mocked(callbacks.log)).toHaveBeenCalledWith(expect.stringContaining('relationship_self_reference'))
    expect(session.complete).toHaveBeenCalledTimes(1)
    expect(discarded()).toEqual(['artifact-1', 'artifact-2'])
  })

  it('丢弃一份候选失败：其余候选照样丢弃，报出的仍是校验失败', async () => {
    const { runtime, invoke, discarded, context } = mainOwnedImport(JSON.stringify({ blueprints: [] }))
    const answer = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'generation:discard-candidate' && args.includes('artifact-1')) throw new Error('IPC 断开')
      return answer(channel, ...args)
    })
    await expect(new RuntimeInferBlueprintsPerChapterCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })).rejects.toThrow(/^已导入的都在，还差蓝图。请到「小说拆解与仿写」继续导入。$/u)
    expect(discarded()).toEqual(['artifact-1', 'artifact-2'])
    expect(vi.mocked(callbacks.log)).toHaveBeenCalledWith(expect.stringContaining('丢弃没通过校验的导入输出失败'))
    expect(vi.mocked(callbacks.log).mock.calls.flat().join('\n')).not.toContain('IPC 断开')
  })

  it('输出合法、只是提交失败：不丢弃，「继续导入」复用这次结果', async () => {
    const { runtime, discarded, context } = mainOwnedImport(JSON.stringify({ blueprints: [blueprint] }),
      channel => channel === 'db:blueprint-commit-range' ? { success: false, failure: { code: 'BLUEPRINT_WRITE_FAILED', note: { key: 'error.blueprintWriteFailed' } } } : { success: true })
    await expect(new RuntimeInferBlueprintsPerChapterCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })).rejects.toThrow('导入的蓝图没保存')
    expect(discarded()).toEqual([])
  })

  it('隔离参考书宏观拆解不读取也不依赖作者角色名单', async () => {
    const inference = validInference()
    const { runtime, invoke, context } = mainOwnedImport(JSON.stringify(inference), (channel) => {
      if (channel === 'db:character-roster-read') throw new Error('AUTHOR_ROSTER_CORRUPTED')
      if (channel === 'kb:search') return []
      return { success: true }
    })
    const commitGlobalFacts = vi.fn(async (request) => ({
      mode: 'reference-isolated' as const,
      core: request.core,
      characterEntries: request.characterEntries,
    }))
    await new RuntimeInferGlobalSettingsCommand(
      { createRuntime: async () => runtime } as never,
      commitGlobalFacts,
      false,
      true,
    ).execute({
      step: {},
      context: { ...context, data: { ...context.data, importRunPurpose: 'reference' } },
      callbacks,
    })
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('db:character-roster-read')
    expect(commitGlobalFacts).toHaveBeenCalledOnce()
    expect(commitGlobalFacts.mock.calls[0]?.[0]).toMatchObject({ expectedRosterRevision: 0 })
  })

  it('routes missing-card delta recovery, syntax repair, and chapter blueprint inference to extraction reasoningStage', async () => {
    const inference = validInference()
    inference.characterCards[0]!.relationships = [{ target: '无名氏', relation: '旧识' }] as never
    const deltaReply = JSON.stringify({
      characterCards: [{
        name: '无名氏',
        role: 'supporting',
        gender: '未知',
        age: '未知',
        appearance: '灰衣',
        personality: '沉默',
        background: '旧识',
        relationships: [{ target: '陆舟', relation: '旧友' }],
        chapterAppearances: [1],
      }],
    })
    const validInferenceJson = JSON.stringify(inference)
    const { runtime, session, context } = mainOwnedImport('', acceptGlobalFacts)
    replyInOrder(session, [validInferenceJson.slice(0, -1), validInferenceJson, deltaReply])
    await new RuntimeInferGlobalSettingsCommand({ createRuntime: async () => runtime } as never)
      .execute({ step: {}, context, callbacks })
    const globalTasks = session.complete.mock.calls.map(([task]) => task as { purpose?: string; reasoningStage?: string })
    expect(globalTasks.find(t => t?.purpose === 'import-inference:structured-syntax-repair')?.reasoningStage).toBe('extraction')
    expect(globalTasks.find(t => t?.purpose === IMPORT_CARD_RECOVERY_PURPOSE)?.reasoningStage).toBe('extraction')

    const bp = mainOwnedImport(
      JSON.stringify({ blueprints: [blueprint] }),
      channel => channel === 'db:blueprint-commit-range'
        ? { success: false, failure: { code: 'BLUEPRINT_WRITE_FAILED', note: { key: 'error.blueprintWriteFailed' } } }
        : { success: true },
    )
    await expect(new RuntimeInferBlueprintsPerChapterCommand({ createRuntime: async () => bp.runtime } as never)
      .execute({ step: {}, context: bp.context, callbacks })).rejects.toThrow('导入的蓝图没保存')
    const bpTasks = bp.session.complete.mock.calls.map(([task]) => task as { purpose?: string; reasoningStage?: string; budgetDemand?: { outputEstimateStage?: string } })
    expect(bpTasks[0]?.reasoningStage).toBe('extraction')
    expect(bpTasks[0]?.budgetDemand?.outputEstimateStage).toBe('planning')
  })
})
