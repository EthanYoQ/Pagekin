import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { codeOf } from '../../../../shared/failure'
import { globalEventBus } from '../../../../shared/event-bus'
import { receivedIpcResult } from '../../../../i18n/app-errors'
import { shown } from '../../../../i18n/__tests__/shown-locale'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useProjectStore } from '../../../../stores/project-store'
import type { StepCallbacks, WorkflowContext } from '../../../../stores/workflow-store'
import type {
  BlueprintMissingFinalizedCommitRequest,
  BlueprintRangeCommitReceipt,
  BlueprintData,
} from '../../../../../electron/repositories/blueprint-repository'
import * as promptTemplates from '../../../prompt-templates'
import { createBlueprintInferenceBudgetEstimator } from '../../blueprint-inference-task'
import {
  InferFinalizedBlueprintsCommand as RuntimeInferFinalizedBlueprintsCommand,
  type FinalizedBlueprintBatchInput,
} from '../infer-finalized-blueprints.command'
import { useFakeModelStream, workflowRuntimeDependencies } from './workflow-generation-runtime.fixture'

const { mockInvoke, mockInvokeWithSession } = vi.hoisted(() => ({
  mockInvoke: vi.fn(),
  mockInvokeWithSession: vi.fn(),
}))

vi.mock('../../../ipc-client', () => ({
  ipc: {
    invoke: mockInvoke,
    invokeWithProjectSession: mockInvokeWithSession,
  },
}))

class InferFinalizedBlueprintsCommand extends RuntimeInferFinalizedBlueprintsCommand {
  constructor(batchInput: FinalizedBlueprintBatchInput) {
    super(workflowRuntimeDependencies, undefined, batchInput)
  }
}

const PROJECT_PATH = 'C:\\tmp\\b18-bpinf-cmd'
const PROJECT_SESSION = Object.freeze({
  projectId: 'project-bpinf-1',
  leaseId: 'lease-bpinf-1',
  projectPath: PROJECT_PATH,
})

const callbacks: StepCallbacks = {
  log: vi.fn(),
  setProgress: vi.fn(),
  appendText: vi.fn(),
}

const originalGenerateStream = useFakeModelStream.getState().generateStream
const originalModels = useLLMStore.getState().models
const originalDefaultModelId = useLLMStore.getState().defaultModelId
const originalStageModelIds = useLLMStore.getState().stageModelIds
const originalLocale = useLocaleStore.getState().locale
const originalProject = useProjectStore.getState().currentProject

function blueprintItem(chapterNumber: number, title = `模型拟名${chapterNumber}`): BlueprintData {
  return {
    chapterNumber,
    title,
    role: '推进',
    purpose: `推进第 ${chapterNumber} 章主线`,
    keyEvents: `第 ${chapterNumber} 章关键事件`,
    characters: ['沈砚'],
    newCharacterCandidates: [],
    relationshipHints: [],
    suspenseHook: `第 ${chapterNumber} 章悬念`,
    userGuidance: '',
    notes: '',
    notesUpdatedAt: '',
  }
}

function modelBlueprintPayload(chapterNumbers: readonly number[]) {
  return JSON.stringify({
    blueprints: chapterNumbers.map(chapterNumber => ({
      chapterNumber,
      title: `模型拟名${chapterNumber}`,
      role: '推进',
      purpose: `推进第 ${chapterNumber} 章主线`,
      keyEvents: `第 ${chapterNumber} 章关键事件`,
      characters: ['沈砚'],
      newCharacterCandidates: [],
      relationshipHints: [],
      suspenseHook: `第 ${chapterNumber} 章悬念`,
    })),
  })
}

function defaultBatchInput(): FinalizedBlueprintBatchInput {
  return {
    novelConfigSummary: '类型: 悬疑\n核心前提: 雾港钟楼失踪案',
    existingBlueprints: [
      {
        ...blueprintItem(1, '雾港钟声'),
        keyEvents: '第一章钟楼停摆并留下铜钥匙',
      },
    ],
    chapters: [
      {
        draftId: 202,
        number: 2,
        title: '潮汐旧档',
        content: '潮水退去后，沈砚在旧档案室翻出三十年前的值夜记录。',
        wordCount: 25,
        contentHash: 'a'.repeat(64),
      },
    ],
  }
}

function createContext(): WorkflowContext {
  return {
    runId: 'run-finalized-bpinf',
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

function makeCommitReceipt(
  request: BlueprintMissingFinalizedCommitRequest,
  retainedChapters: ReadonlySet<number> = new Set(),
): BlueprintRangeCommitReceipt {
  const syncOpId = `blueprint-sync-${request.operationId}`
  const characterSyncInput = request.blueprints.map(bp =>
    retainedChapters.has(bp.chapterNumber)
      ? { ...bp, title: `已存第${bp.chapterNumber}章`, retainedByFillEmpty: true as const }
      : bp,
  )
  return {
    mode: 'replace-range',
    operationId: request.operationId,
    payloadHash: 'b'.repeat(64),
    idempotent: false,
    startChapter: request.startChapter,
    endChapter: request.endChapter,
    chapterNumbers: request.blueprints.map(bp => bp.chapterNumber),
    snapshot: characterSyncInput,
    characterSyncInput,
    characterSyncOperation: {
      operationId: syncOpId,
      blueprintCommitOperationId: request.operationId,
      blueprintCommitPayloadHash: 'b'.repeat(64),
      status: 'pending',
      startChapter: request.startChapter,
      endChapter: request.endChapter,
      characterSyncInput,
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:00:00Z',
      completedAt: undefined,
    },
  }
}

describe('InferFinalizedBlueprintsCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockInvoke.mockImplementation(async (channel: string) => {
      if (channel === 'prompt:load-global') return []
      throw new Error(`unexpected invoke channel ${channel}`)
    })
    useLocaleStore.setState({ locale: 'zh-CN' })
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
          capabilities: { contextWindowTokens: 131_072, maxOutputTokens: 8192, reasoning: false, structuredOutput: true, usage: true },
          capabilitySources: { contextWindowTokens: 'manual' },
          maxTokens: 8192,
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
          totalChapters: 20,
          wordsPerChapter: 3000,
          plotStructure: 'three_act',
          narrativePOV: 'third_limited',
          goldenFinger: '',
          writingStyle: '',
          globalGuidance: '',
          coreOutline: '雾港钟楼失踪案',
          worldSetting: '近代海港孤城',
          protagonistProfile: '沈砚，守钟人后裔',
        },
      },
    })
  })

  afterEach(() => {
    useFakeModelStream.setState({ generateStream: originalGenerateStream })
    useLLMStore.setState({
      models: originalModels,
      defaultModelId: originalDefaultModelId,
      stageModelIds: originalStageModelIds,
    })
    useLocaleStore.setState({ locale: originalLocale })
    useProjectStore.setState({ currentProject: originalProject })
  })

  it('sends full chapter prose >10,000 chars without truncation, includes prior saved blueprints, preserves author title, and commits expectedFinalizedSources', async () => {
    const tailMarker = '【第一万零五百字处的终局暗记：铜钥齿痕】'
    const fullBody = `${'雨夜海雾漫过石阶。'.repeat(1200)}${tailMarker}`
    expect(fullBody.length).toBeGreaterThan(10_000)

    const seenPrompts: string[] = []
    useFakeModelStream.setState({
      generateStream: async (messages, streamCallbacks) => {
        seenPrompts.push(messages.map(m => m.content).join('\n'))
        const reply = modelBlueprintPayload([2])
        streamCallbacks.onDone?.(reply, undefined, 'stop')
        return reply
      },
    })

    let capturedCommit: BlueprintMissingFinalizedCommitRequest | undefined
    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'fs:check-exists') return false
      if (channel === 'db:blueprint-commit-missing') {
        capturedCommit = args[0] as BlueprintMissingFinalizedCommitRequest
        return { success: true, receipt: makeCommitReceipt(capturedCommit) }
      }
      if (channel === 'db:blueprint-character-sync-get') {
        const opId = args[0] as string
        return {
          operationId: opId,
          blueprintCommitOperationId: capturedCommit?.operationId ?? 'op',
          blueprintCommitPayloadHash: 'b'.repeat(64),
          status: 'completed',
          startChapter: 2,
          endChapter: 2,
          characterSyncInput: [],
          completionReceipt: { proposalBatchId: 'batch-1', stagedCandidateCount: 0 },
          createdAt: '2026-12-24T00:00:00Z',
          updatedAt: '2026-12-24T00:00:00Z',
          completedAt: '2026-12-24T00:00:00Z',
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    const context = createContext()
    const batchInput: FinalizedBlueprintBatchInput = {
      ...defaultBatchInput(),
      chapters: [
        {
          draftId: 202,
          number: 2,
          title: '潮汐旧档',
          content: fullBody,
          wordCount: fullBody.length,
          contentHash: 'f'.repeat(64),
        },
      ],
    }

    const receipt = await new InferFinalizedBlueprintsCommand(batchInput).execute({
      step: {},
      context,
      callbacks,
    })

    expect(seenPrompts).toHaveLength(1)
    expect(seenPrompts[0]).toContain(tailMarker)
    expect(seenPrompts[0]).toContain('第一章钟楼停摆并留下铜钥匙')
    expect(seenPrompts[0]).toContain('newCharacterCandidates 必须固定返回 []')
    expect(capturedCommit).toBeDefined()
    expect(capturedCommit?.expectedFinalizedSources).toEqual([
      { chapterNumber: 2, draftId: 202, contentHash: 'f'.repeat(64) },
    ])
    expect(capturedCommit?.blueprints[0]?.title).toBe('潮汐旧档')
    expect(receipt.chapterNumbers).toEqual([2])
  })

  it('dynamically shrinks a 3-chapter contiguous batch to 1-chapter calls under a 16K planning model and commits all 3 atomically', async () => {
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

    const requestedBatches: number[][] = []
    useFakeModelStream.setState({
      generateStream: async (messages, streamCallbacks) => {
        const prompt = messages.map(m => m.content).join('\n')
        const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(prompt)
        const nums = (match?.[1] ?? '').split('、').filter(Boolean).map(Number)
        requestedBatches.push(nums)
        const reply = modelBlueprintPayload(nums)
        streamCallbacks.onDone?.(reply, undefined, 'stop')
        return reply
      },
    })

    let capturedCommit: BlueprintMissingFinalizedCommitRequest | undefined
    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'fs:check-exists') return false
      if (channel === 'db:blueprint-commit-missing') {
        capturedCommit = args[0] as BlueprintMissingFinalizedCommitRequest
        return { success: true, receipt: makeCommitReceipt(capturedCommit, new Set([3])) }
      }
      if (channel === 'db:blueprint-character-sync-get') {
        return {
          operationId: args[0] as string,
          blueprintCommitOperationId: capturedCommit?.operationId ?? 'op',
          blueprintCommitPayloadHash: 'b'.repeat(64),
          status: 'completed',
          startChapter: 2,
          endChapter: 4,
          characterSyncInput: [],
          completionReceipt: { proposalBatchId: 'batch-1', stagedCandidateCount: 0 },
          createdAt: '2026-12-24T00:00:00Z',
          updatedAt: '2026-12-24T00:00:00Z',
          completedAt: '2026-12-24T00:00:00Z',
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    const mediumBody = '海雾在灯塔下盘旋不散。'.repeat(750)
    const context = createContext()
    const batchInput: FinalizedBlueprintBatchInput = {
      ...defaultBatchInput(),
      finalizedBlueprintTitlesRepeat: true,
      chapters: [2, 3, 4].map(number => ({
        draftId: 200 + number,
        number,
        title: '重复章名',
        content: mediumBody,
        wordCount: mediumBody.length,
        contentHash: String(number).repeat(64),
      })),
    }

    await new InferFinalizedBlueprintsCommand(batchInput).execute({ step: {}, context, callbacks })

    expect(requestedBatches).toEqual([[2], [3], [4]])
    expect(capturedCommit?.blueprints.map(bp => bp.title)).toEqual([
      '模型拟名2',
      '模型拟名3',
      '模型拟名4',
    ])
  })

  it('rejects upfront without calling the model when a single chapter exceeds the planning model context window', async () => {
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

    const modelSpy = vi.fn()
    useFakeModelStream.setState({ generateStream: modelSpy })

    const context = createContext()
    const oversizedBody = '超长章节完整正文绝不截断。'.repeat(1500)
    const batchInput: FinalizedBlueprintBatchInput = {
      ...defaultBatchInput(),
      chapters: [
        {
          draftId: 205,
          number: 5,
          title: '长夜',
          content: oversizedBody,
          wordCount: oversizedBody.length,
          contentHash: '5'.repeat(64),
        },
      ],
    }

    await expect(
      new InferFinalizedBlueprintsCommand(batchInput).execute({ step: {}, context, callbacks }),
    ).rejects.toThrow(/第 5 章.*设置 → AI 模型/)
    expect(modelSpy).not.toHaveBeenCalled()
  })

  it('accounts for large configSummary, prior blueprints, and planning writing skill overhead when sizing or rejecting batches', async () => {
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
          capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 16_384, reasoning: false, structuredOutput: true, usage: true },
          capabilitySources: { contextWindowTokens: 'manual' },
          maxTokens: 16_384,
          temperature: 0.3,
          purposes: ['generation'],
        },
      ],
      defaultModelId: 'plan-16k',
      stageModelIds: { planning: 'plan-16k' },
    })

    const requestedBatches: number[][] = []
    useFakeModelStream.setState({
      generateStream: async (messages, streamCallbacks) => {
        const prompt = messages.map(m => m.content).join('\n')
        const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(prompt)
        const nums = (match?.[1] ?? '').split('、').filter(Boolean).map(Number)
        requestedBatches.push(nums)
        const reply = modelBlueprintPayload(nums)
        streamCallbacks.onDone?.(reply, undefined, 'stop')
        return reply
      },
    })

    let capturedCommit: BlueprintMissingFinalizedCommitRequest | undefined
    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'fs:check-exists') return false
      if (channel === 'db:blueprint-commit-missing') {
        capturedCommit = args[0] as BlueprintMissingFinalizedCommitRequest
        return { success: true, receipt: makeCommitReceipt(capturedCommit) }
      }
      if (channel === 'db:blueprint-character-sync-get') {
        return {
          operationId: args[0] as string,
          blueprintCommitOperationId: capturedCommit?.operationId ?? 'op',
          blueprintCommitPayloadHash: 'b'.repeat(64),
          status: 'completed',
          startChapter: 2,
          endChapter: 4,
          characterSyncInput: [],
          completionReceipt: { proposalBatchId: 'batch-1', stagedCandidateCount: 0 },
          createdAt: '2026-12-24T00:00:00Z',
          updatedAt: '2026-12-24T00:00:00Z',
          completedAt: '2026-12-24T00:00:00Z',
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    const shortBody = '海雾漫过石堤。'.repeat(400)
    const contextWithSkill: WorkflowContext = {
      ...createContext(),
      writingSkills: Object.freeze({
        planning: Object.freeze({
          skillId: 'user:dense-outline-skill',
          name: 'Dense Outline Skill',
          stage: 'planning',
          source: 'user',
          writingLanguage: 'zh-CN',
          content: '细密结构分析规则。'.repeat(500),
          utf8Bytes: Buffer.byteLength('细密结构分析规则。'.repeat(500), 'utf8'),
        }),
      }),
    }
    const batchInput: FinalizedBlueprintBatchInput = {
      ...defaultBatchInput(),
      novelConfigSummary: '详尽世界观与人物设定。'.repeat(300),
      chapters: [2, 3, 4].map(number => ({
        draftId: 200 + number,
        number,
        title: `第${number}章`,
        content: shortBody,
        wordCount: shortBody.length,
        contentHash: String(number).repeat(64),
      })),
    }

    await new InferFinalizedBlueprintsCommand(batchInput).execute({
      step: {},
      context: contextWithSkill,
      callbacks,
    })
    expect(requestedBatches).toEqual([[2], [3], [4]])

    const modelSpy = vi.fn()
    useFakeModelStream.setState({ generateStream: modelSpy })
    const hugeConfigInput: FinalizedBlueprintBatchInput = {
      ...batchInput,
      novelConfigSummary: '超大设定文档。'.repeat(2000),
      chapters: [batchInput.chapters[0]!],
    }
    await expect(
      new InferFinalizedBlueprintsCommand(hugeConfigInput).execute({
        step: {},
        context: contextWithSkill,
        callbacks,
      }),
    ).rejects.toThrow(/第 2 章.*设置 → AI 模型/)
    expect(modelSpy).not.toHaveBeenCalled()

    const createRuntimeSpy = vi.fn()
    await expect(
      new RuntimeInferFinalizedBlueprintsCommand(
        { createRuntime: createRuntimeSpy },
        undefined,
        hugeConfigInput,
      ).execute({
        step: {},
        context: contextWithSkill,
        callbacks,
      }),
    ).rejects.toThrow(/第 2 章.*设置 → AI 模型/)
    expect(createRuntimeSpy).not.toHaveBeenCalled()

    requestedBatches.length = 0
    const resolveTemplateSpy = vi.spyOn(promptTemplates, 'resolvePromptTemplate').mockResolvedValueOnce({
      key: 'infer_single_chapter_blueprint',
      name: 'infer',
      description: 'infer',
      writingLanguage: 'zh-CN',
      content: '{{chapter_content}} {{novel_config_summary}}',
      taskGuidance: '必须逐条核验伏笔与时间线一致性。'.repeat(550),
      variables: { chapter_content: 'chapter_content', novel_config_summary: 'novel_config_summary' },
    })
    useFakeModelStream.setState({
      generateStream: async (messages, streamCallbacks) => {
        const prompt = messages.map(m => m.content).join('\n')
        const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(prompt)
        const nums = (match?.[1] ?? '').split('、').filter(Boolean).map(Number)
        requestedBatches.push(nums)
        const reply = modelBlueprintPayload(nums)
        streamCallbacks.onDone?.(reply, undefined, 'stop')
        return reply
      },
    })
    try {
      await new InferFinalizedBlueprintsCommand({
        ...defaultBatchInput(),
        chapters: [2, 3, 4].map(number => ({
          draftId: 200 + number,
          number,
          title: `第${number}章`,
          content: shortBody,
          wordCount: shortBody.length,
          contentHash: String(number).repeat(64),
        })),
      }).execute({
        step: {},
        context: createContext(),
        callbacks,
      })
    } finally {
      resolveTemplateSpy.mockRestore()
    }
    expect(requestedBatches).toEqual([[2], [3], [4]])
  })

  it('accounts for repeated {{novel_config_summary}} and {{chapter_content}} in custom taskGuidance and matches precomputed estimator exactly', async () => {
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

    const mediumConfig = '详尽世界观与人物设定。'.repeat(550)
    const mediumBody = '雾港潮汐拍打灯塔石阶。'.repeat(700)
    const modelSpy = vi.fn()
    useFakeModelStream.setState({ generateStream: modelSpy })

    const guidanceConfigSpy = vi.spyOn(promptTemplates, 'resolvePromptTemplate').mockResolvedValueOnce({
      key: 'infer_single_chapter_blueprint',
      name: 'infer',
      description: 'infer',
      writingLanguage: 'zh-CN',
      content: '{{novel_config_summary}}\n{{chapter_content}}',
      taskGuidance: '再次对照设定：{{novel_config_summary}}',
      variables: { chapter_content: 'chapter_content', novel_config_summary: 'novel_config_summary' },
    })
    try {
      await expect(
        new InferFinalizedBlueprintsCommand({
          ...defaultBatchInput(),
          novelConfigSummary: mediumConfig,
          chapters: [{
            draftId: 202,
            number: 2,
            title: '潮汐旧档',
            content: mediumBody,
            wordCount: mediumBody.length,
            contentHash: '2'.repeat(64),
          }],
        }).execute({ step: {}, context: createContext(), callbacks }),
      ).rejects.toThrow(/第 2 章.*设置 → AI 模型/)
    } finally {
      guidanceConfigSpy.mockRestore()
    }
    expect(modelSpy).not.toHaveBeenCalled()

    const guidanceChapterSpy = vi.spyOn(promptTemplates, 'resolvePromptTemplate').mockResolvedValueOnce({
      key: 'infer_single_chapter_blueprint',
      name: 'infer',
      description: 'infer',
      writingLanguage: 'zh-CN',
      content: '{{novel_config_summary}}\n{{chapter_content}}',
      taskGuidance: '逐句核验原文：{{chapter_content}}',
      variables: { chapter_content: 'chapter_content', novel_config_summary: 'novel_config_summary' },
    })
    try {
      await expect(
        new InferFinalizedBlueprintsCommand({
          ...defaultBatchInput(),
          chapters: [{
            draftId: 202,
            number: 2,
            title: '潮汐旧档',
            content: mediumBody,
            wordCount: mediumBody.length,
            contentHash: '2'.repeat(64),
          }],
        }).execute({ step: {}, context: createContext(), callbacks }),
      ).rejects.toThrow(/第 2 章.*设置 → AI 模型/)
    } finally {
      guidanceChapterSpy.mockRestore()
    }
    expect(modelSpy).not.toHaveBeenCalled()

    const omittedConfigEstimator = createBlueprintInferenceBudgetEstimator({
      configSummary: '超大设定文档。'.repeat(2000),
      savedBlueprints: [1, 2, 3].map(n => ({
        ...blueprintItem(n, `章${n}`),
        keyEvents: `第${n}章超长蓝图事件。`.repeat(300),
      })),
      templateContent: '只看正文：\n{{chapter_content}}',
      writingLanguage: 'zh-CN',
    })
    expect(omittedConfigEstimator.chapterByteMultiplier).toBe(1)
    expect(omittedConfigEstimator.extraPromptBytesForBatch(1)).toBe(0)
    expect(omittedConfigEstimator.extraPromptBytesForBatch(4)).toBe(0)

    const omittedConfigSpy = vi.spyOn(promptTemplates, 'resolvePromptTemplate').mockResolvedValueOnce({
      key: 'infer_single_chapter_blueprint',
      name: 'legacy-custom',
      description: 'legacy-custom',
      writingLanguage: 'zh-CN',
      content: '仅根据本章正文提炼蓝图：\n{{chapter_content}}',
      variables: { chapter_content: 'chapter_content' },
    })
    const omittedModelSpy = vi.fn(async (_messages, streamCallbacks: { onDone?: (text: string, usage: undefined, reason: 'stop') => void }) => {
      const reply = modelBlueprintPayload([2])
      streamCallbacks.onDone?.(reply, undefined, 'stop')
      return reply
    })
    useFakeModelStream.setState({ generateStream: omittedModelSpy })
    let capturedOmittedCommit: BlueprintMissingFinalizedCommitRequest | undefined
    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'fs:check-exists') return false
      if (channel === 'db:blueprint-commit-missing') {
        capturedOmittedCommit = args[0] as BlueprintMissingFinalizedCommitRequest
        return { success: true, receipt: makeCommitReceipt(capturedOmittedCommit) }
      }
      if (channel === 'db:blueprint-character-sync-get') {
        return {
          operationId: args[0] as string,
          blueprintCommitOperationId: capturedOmittedCommit?.operationId ?? 'op',
          blueprintCommitPayloadHash: 'b'.repeat(64),
          status: 'completed',
          startChapter: 2,
          endChapter: 2,
          characterSyncInput: [],
          completionReceipt: { proposalBatchId: 'batch-1', stagedCandidateCount: 0 },
          createdAt: '2026-12-24T00:00:00Z',
          updatedAt: '2026-12-24T00:00:00Z',
          completedAt: '2026-12-24T00:00:00Z',
        }
      }
      throw new Error(`unexpected channel ${channel}`)
    })
    try {
      const receipt = await new InferFinalizedBlueprintsCommand({
        ...defaultBatchInput(),
        novelConfigSummary: '超大设定文档。'.repeat(2000),
        chapters: [{
          draftId: 202,
          number: 2,
          title: '潮汐旧档',
          content: '潮水退去后的简短正文。'.repeat(40),
          wordCount: 440,
          contentHash: '2'.repeat(64),
        }],
      }).execute({ step: {}, context: createContext(), callbacks })
      expect(receipt.chapterNumbers).toEqual([2])
      expect(omittedModelSpy).toHaveBeenCalledOnce()
    } finally {
      omittedConfigSpy.mockRestore()
    }

    const savedBlueprints = [15, 2, 12, 1, 9, 4, 14, 7, 11, 3, 6, 13, 5, 8, 10].map(n => ({
      ...blueprintItem(n, `章${n}`),
      keyEvents: `第${n}章关键事件`.repeat(n),
    }))
    for (const writingLanguage of ['zh-CN', 'en-US'] as const) {
      const templateContent = '{{novel_config_summary}}\n{{chapter_content}}'
      const taskGuidance = '复核 {{novel_config_summary}} 与 {{chapter_content}}'
      const skillContent = '细密结构分析规则。'.repeat(50)
      const estimator = createBlueprintInferenceBudgetEstimator({
        configSummary: mediumConfig,
        savedBlueprints,
        planningSkillContent: skillContent,
        templateContent,
        taskGuidance,
        systemRole: '系统角色设定',
        writingLanguage,
      })
      expect(estimator.chapterByteMultiplier).toBe(2)

      const configBytes = Buffer.byteLength(mediumConfig, 'utf8')
      const skillBytes = Buffer.byteLength(skillContent, 'utf8')
      const baseExpected = 2 * configBytes + skillBytes
      expect(estimator.extraPromptBytesForBatch(1)).toBe(baseExpected)

      const prior5Lines = [1, 2, 3, 4].map(n =>
        writingLanguage === 'zh-CN'
          ? `第${n}章 章${n}：${`第${n}章关键事件`.repeat(n)}`
          : `Chapter ${n}: 章${n} — ${`第${n}章关键事件`.repeat(n)}`,
      ).join('\n')
      expect(estimator.extraPromptBytesForBatch(5)).toBe(
        baseExpected + 2 * Buffer.byteLength(prior5Lines, 'utf8'),
      )

      const prior16Lines = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map(n =>
        writingLanguage === 'zh-CN'
          ? `第${n}章 章${n}：${`第${n}章关键事件`.repeat(n)}`
          : `Chapter ${n}: 章${n} — ${`第${n}章关键事件`.repeat(n)}`,
      ).join('\n')
      const expectedAt16 = baseExpected + 2 * Buffer.byteLength(prior16Lines, 'utf8')
      expect(estimator.extraPromptBytesForBatch(16)).toBe(expectedAt16)
      expect(estimator.extraPromptBytesForBatch(20)).toBe(expectedAt16)
      expect(estimator.extraPromptBytesForBatch(21)).toBe(expectedAt16)
      expect(estimator.extraPromptBytesForBatch(12, Number.NaN)).toBe(baseExpected)
      expect(estimator.extraPromptBytesForBatch(12, -3)).toBe(baseExpected)
    }

    const laterSavedEstimator = createBlueprintInferenceBudgetEstimator({
      configSummary: '短设定。',
      savedBlueprints: Array.from({ length: 10 }, (_, index) => ({
        ...blueprintItem(11 + index, `章${11 + index}`),
        keyEvents: `第${11 + index}章事件摘要。`.repeat(30),
      })),
      writingLanguage: 'zh-CN',
    })
    const plannedEarlierAndLater = laterSavedEstimator.forPlannedChapters([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 21,
    ])
    expect(plannedEarlierAndLater(21)).toBe(laterSavedEstimator.extraPromptBytesForBatch(21, 10))
    expect(plannedEarlierAndLater(1)).toBe(laterSavedEstimator.extraPromptBytesForBatch(1, 0))
  })

  it('rejects upfront when novelConfigSummary is empty instead of fabricating placeholder settings', async () => {
    const modelSpy = vi.fn()
    useFakeModelStream.setState({ generateStream: modelSpy })

    const context = createContext()
    const batchInput: FinalizedBlueprintBatchInput = {
      ...defaultBatchInput(),
      novelConfigSummary: '   ',
    }

    await expect(
      new InferFinalizedBlueprintsCommand(batchInput).execute({ step: {}, context, callbacks }),
    ).rejects.toThrow(/设定/)
    expect(modelSpy).not.toHaveBeenCalled()
  })

  it.each([
    'GENERATION_FINALIZED_SOURCE_NOT_CURRENT',
    'PROJECT_SESSION_STALE',
  ] as const)('propagates underlying commit error code %s without swallowing it', async (failureCode) => {
    useFakeModelStream.setState({
      generateStream: async (_messages, streamCallbacks) => {
        const reply = modelBlueprintPayload([2])
        streamCallbacks.onDone?.(reply, undefined, 'stop')
        return reply
      },
    })

    mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string) => {
      if (channel === 'fs:check-exists') return false
      if (channel === 'db:blueprint-commit-missing') {
        return receivedIpcResult({
          success: false,
          failure: { code: failureCode },
        })
      }
      throw new Error(`unexpected channel ${channel}`)
    })

    const context = createContext()
    let caught: unknown
    try {
      await new InferFinalizedBlueprintsCommand(defaultBatchInput()).execute({ step: {}, context, callbacks })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    const failure = (caught as { failure?: Parameters<typeof codeOf>[0] }).failure
    expect(failure && codeOf(failure)).toBe(failureCode)
  })

  it('strips non-empty model newCharacterCandidates to [] and emits blueprints refresh before character sync can throw', async () => {
    useFakeModelStream.setState({
      generateStream: async (_messages, streamCallbacks) => {
        const reply = JSON.stringify({
          blueprints: [{
            chapterNumber: 2,
            title: '模型拟名2',
            role: '推进',
            purpose: '推进第 2 章主线',
            keyEvents: '第 2 章关键事件',
            characters: ['沈砚', '新出场看门人'],
            newCharacterCandidates: [{ name: '新出场看门人', role: 'supporting' }],
            relationshipHints: [],
            suspenseHook: '第 2 章悬念',
          }],
        })
        streamCallbacks.onDone?.(reply, undefined, 'stop')
        return reply
      },
    })

    let capturedCommit: BlueprintMissingFinalizedCommitRequest | undefined
    const refreshes: string[][] = []
    const offRefresh = globalEventBus.on('REFRESH_RESOURCE', payload => {
      refreshes.push([...payload.resources])
    })

    try {
      mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string, ...args: unknown[]) => {
        if (channel === 'fs:check-exists') return false
        if (channel === 'db:blueprint-commit-missing') {
          capturedCommit = args[0] as BlueprintMissingFinalizedCommitRequest
          return { success: true, receipt: makeCommitReceipt(capturedCommit) }
        }
        if (channel === 'db:blueprint-character-sync-get') {
          throw new Error('CHARACTER_ROSTER_WRITE_FAILED')
        }
        throw new Error(`unexpected channel ${channel}`)
      })

      await expect(
        new InferFinalizedBlueprintsCommand(defaultBatchInput()).execute({
          step: {},
          context: createContext(),
          callbacks,
        }),
      ).rejects.toThrow(/角色卡没有改动/)

      expect(capturedCommit?.blueprints[0]?.newCharacterCandidates).toEqual([])
      expect(refreshes).toEqual([['fileTree', 'blueprints']])
    } finally {
      offRefresh()
    }
  })

  it('shrinks contiguous finalized batches by model maxOutputTokens and reasoningActive on a 128K context model', async () => {
    const models = [
      {
        id: 'gpt-4.1-16k',
        name: 'GPT-4.1',
        provider: 'openai' as const,
        protocol: 'openai' as const,
        apiKey: 'k',
        baseUrl: 'https://api.openai.com/v1',
        modelName: 'gpt-4.1',
        capabilities: { contextWindowTokens: 131_072, maxOutputTokens: 16_384, reasoning: false, structuredOutput: true, usage: true },
        capabilitySources: { contextWindowTokens: 'manual' as const },
        maxTokens: 16_384,
        temperature: 0.3,
        purposes: ['generation' as const],
      },
      {
        id: 'qwen-3.8-auto',
        name: 'Qwen 3.8 27B',
        provider: 'siliconflow' as const,
        protocol: 'openai' as const,
        apiKey: 'k',
        baseUrl: 'https://api.siliconflow.cn/v1',
        modelName: 'Qwen/Qwen3.8-27B',
        capabilities: { contextWindowTokens: 131_072, maxOutputTokens: 16_384, reasoning: true, structuredOutput: true, usage: true },
        capabilitySources: { contextWindowTokens: 'manual' as const },
        maxTokens: 16_384,
        reasoningOverride: 'auto' as const,
        temperature: 0.3,
        purposes: ['generation' as const],
      },
      {
        id: 'qwen-3.8-off',
        name: 'Qwen 3.8 27B Off',
        provider: 'siliconflow' as const,
        protocol: 'openai' as const,
        apiKey: 'k',
        baseUrl: 'https://api.siliconflow.cn/v1',
        modelName: 'Qwen/Qwen3.8-27B',
        capabilities: { contextWindowTokens: 131_072, maxOutputTokens: 16_384, reasoning: true, structuredOutput: true, usage: true },
        capabilitySources: { contextWindowTokens: 'manual' as const },
        maxTokens: 16_384,
        reasoningOverride: 'off' as const,
        temperature: 0.3,
        purposes: ['generation' as const],
      },
      {
        id: 'gpt-4-turbo-4k',
        name: 'GPT-4 Turbo 4K',
        provider: 'openai' as const,
        protocol: 'openai' as const,
        apiKey: 'k',
        baseUrl: 'https://api.openai.com/v1',
        modelName: 'gpt-4-turbo',
        capabilities: { contextWindowTokens: 131_072, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
        capabilitySources: { contextWindowTokens: 'manual' as const },
        maxTokens: 4096,
        temperature: 0.3,
        purposes: ['generation' as const],
      },
    ]
    useLLMStore.setState({
      models,
      defaultModelId: 'gpt-4.1-16k',
      stageModelIds: { planning: 'gpt-4.1-16k' },
    })

    const runForModel = async (modelId: string): Promise<number[][]> => {
      const requestedBatches: number[][] = []
      useFakeModelStream.setState({
        generateStream: async (messages, streamCallbacks) => {
          const prompt = messages.map(m => m.content).join('\n')
          const match = /本批必须且只能完整返回以下 chapterNumber：([\d、]+)。/u.exec(prompt)
          const nums = (match?.[1] ?? '').split('、').filter(Boolean).map(Number)
          requestedBatches.push(nums)
          const reply = modelBlueprintPayload(nums)
          streamCallbacks.onDone?.(reply, undefined, 'stop')
          return reply
        },
      })
      let capturedCommit: BlueprintMissingFinalizedCommitRequest | undefined
      mockInvokeWithSession.mockImplementation(async (_session: unknown, channel: string, ...args: unknown[]) => {
        if (channel === 'fs:check-exists') return false
        if (channel === 'db:blueprint-commit-missing') {
          capturedCommit = args[0] as BlueprintMissingFinalizedCommitRequest
          return { success: true, receipt: makeCommitReceipt(capturedCommit) }
        }
        if (channel === 'db:blueprint-character-sync-get') {
          return {
            operationId: args[0] as string,
            blueprintCommitOperationId: capturedCommit?.operationId ?? 'op',
            blueprintCommitPayloadHash: 'b'.repeat(64),
            status: 'completed',
            startChapter: 2,
            endChapter: 4,
            characterSyncInput: [],
            completionReceipt: { proposalBatchId: 'batch-1', stagedCandidateCount: 0 },
            createdAt: '2026-12-24T00:00:00Z',
            updatedAt: '2026-12-24T00:00:00Z',
            completedAt: '2026-12-24T00:00:00Z',
          }
        }
        throw new Error(`unexpected channel ${channel}`)
      })
      const context: WorkflowContext = {
        ...createContext(),
        generationModelId: modelId,
      }
      const shortBody = '海雾在灯塔下盘旋不散。'.repeat(40)
      await new InferFinalizedBlueprintsCommand({
        ...defaultBatchInput(),
        chapters: [2, 3, 4].map(number => ({
          draftId: 200 + number,
          number,
          title: `第${number}章`,
          content: shortBody,
          wordCount: shortBody.length,
          contentHash: String(number).repeat(64),
        })),
      }).execute({ step: {}, context, callbacks })
      return requestedBatches
    }

    expect(await runForModel('gpt-4.1-16k')).toEqual([[2, 3, 4]])
    expect(await runForModel('qwen-3.8-auto')).toEqual([[2, 3], [4]])
    expect(await runForModel('qwen-3.8-off')).toEqual([[2, 3, 4]])
    expect(await runForModel('gpt-4-turbo-4k')).toEqual([[2], [3], [4]])
  })
})
