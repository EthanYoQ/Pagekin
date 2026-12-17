import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BlueprintRangeCommitReceipt, BlueprintRangeCommitRequest } from '../../../../../electron/repositories/blueprint-repository'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useProjectStore } from '../../../../stores/project-store'
import type { StepCallbacks, WorkflowContext } from '../../../../stores/workflow-store'
import { shown } from '../../../../i18n/__tests__/shown-locale'
import { InferFinalizedBlueprintsCommand as RuntimeInferFinalizedBlueprintsCommand } from '../infer-finalized-blueprints.command'
import { retryDirectoryCharacterSync } from '../../directory-character-sync-recovery'
import { useFakeModelStream, workflowRuntimeDependencies, type FakeGenerateStream } from './workflow-generation-runtime.fixture'

vi.mock('../../directory-character-sync-recovery', () => ({
  retryDirectoryCharacterSync: vi.fn(async (operationId: string) => ({ operationId, status: 'completed' })),
}))

const callbacks: StepCallbacks = {
  log: vi.fn(),
  setProgress: vi.fn(),
  appendText: vi.fn(),
}
const originalGenerateStream = useFakeModelStream.getState().generateStream
const originalDefaultModelId = useLLMStore.getState().defaultModelId
const originalLocale = useLocaleStore.getState().locale

function stubIpcInvoke() {
  const invoke = vi.fn((channel: string, ...args: unknown[]) => Promise.resolve(
    channel === 'prompt:load-global' ? { templates: [], diagnostics: [] }
      : channel === 'fs:check-exists' && String(args[0]).endsWith('/.ai-novel/prompts') ? false
        : (() => { throw new Error(`unexpected IPC ${channel}`) })(),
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

function createContext(overrides: Partial<WorkflowContext> = {}): WorkflowContext {
  return {
    runId: 'infer-run',
    projectPath: 'C:\\tmp\\vela-infer-test',
    projectSession: {
      projectId: 'project-1',
      leaseId: 'lease-project-1',
      projectPath: 'C:\\tmp\\vela-infer-test',
    },
    writingLanguage: 'zh-CN',
    uiLocale: 'zh-CN',
    interfaceLocale: shown('zh-CN'),
    data: {
      novelConfigSummary: '类型: 玄幻\n大纲: 主角追查旧案',
      chapters: [
        { number: 1, title: '终稿章名一', content: '第一章的定稿全文。', wordCount: 10 },
        { number: 2, title: '终稿章名二', content: '第二章的定稿全文。', wordCount: 10 },
      ],
      inferredBlueprintPrior: [],
    },
    cancelled: false,
    ...overrides,
  }
}

function modelStream(requests: string[], overrides: { title?: (chapterNumber: number) => string } = {}) {
  return vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
    const prompt = messages.map(message => message.content).join('\n')
    requests.push(prompt)
    const numbers = /(?:以下 chapterNumber：|these chapterNumber values: )([\d、, ]+)/u.exec(prompt)![1]!
      .split(/[、,]/u)
      .map(Number)
    streamCallbacks.onDone?.(JSON.stringify({
      blueprints: numbers.map(chapterNumber => ({
        chapterNumber,
        title: overrides.title?.(chapterNumber) ?? `模型拟名${chapterNumber}`,
        role: '发展',
        purpose: `推进第${chapterNumber}章`,
        keyEvents: `第${chapterNumber}章发生关键事件`,
        characters: ['主角'],
        relationships: [],
        suspenseHook: '门外有人',
      })),
    }), undefined, 'stop')
    return `infer-finalized-${requests.length}`
  })
}

function receiptFor(
  request: BlueprintRangeCommitRequest,
  retainedChapters: readonly number[] = [],
): BlueprintRangeCommitReceipt {
  const retained = new Set(retainedChapters)
  return {
    mode: request.mode,
    operationId: request.operationId,
    payloadHash: 'a'.repeat(64),
    idempotent: false,
    startChapter: request.startChapter,
    endChapter: request.endChapter,
    chapterNumbers: request.blueprints.map(blueprint => blueprint.chapterNumber),
    snapshot: request.blueprints,
    characterSyncInput: request.blueprints.map(blueprint => (
      retained.has(blueprint.chapterNumber) ? { ...blueprint, retainedByFillEmpty: true } : blueprint
    )),
    characterSyncOperation: {
      operationId: `blueprint-sync-${request.operationId}`,
      blueprintCommitOperationId: request.operationId,
      blueprintCommitPayloadHash: 'a'.repeat(64),
      status: 'pending',
      startChapter: request.startChapter,
      endChapter: request.endChapter,
      characterSyncInput: request.blueprints,
      createdAt: '',
      updatedAt: '',
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useLocaleStore.setState({ locale: 'zh-CN' })
  useProjectStore.setState({
    currentProject: {
      id: 'project-1',
      name: '反推项目',
      path: 'C:\\tmp\\vela-infer-test',
      sessionLease: 'lease-project-1',
      novelConfig: {
        genre: '玄幻',
        subGenre: '',
        targetAudience: '男频',
        totalChapters: 3,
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
  useProjectStore.setState({ currentProject: null })
  useLLMStore.setState({ defaultModelId: originalDefaultModelId })
  useFakeModelStream.setState({ generateStream: originalGenerateStream })
  useLocaleStore.setState({ locale: originalLocale })
})

describe('InferFinalizedBlueprintsCommand', () => {
  it('sends full finalized text, keeps final chapter titles, and commits only missing blueprints', async () => {
    stubIpcInvoke()
    useLLMStore.setState({ defaultModelId: 'model-a' })
    const requests: string[] = []
    useFakeModelStream.setState({ generateStream: modelStream(requests) })
    const longContent = `${'正文'.repeat(4000)}定稿末尾标记`
    const context = createContext()
    context.data.chapters = [
      { number: 1, title: '终稿章名一', content: longContent, wordCount: 8000 },
      { number: 2, title: '终稿章名二', content: '第二章的定稿全文。', wordCount: 10 },
    ]
    const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>(
      async request => receiptFor(request),
    )

    await new RuntimeInferFinalizedBlueprintsCommand(workflowRuntimeDependencies, commit).execute({
      step: {},
      context,
      callbacks,
    })

    expect(requests).toHaveLength(1)
    expect(requests[0]).toContain('定稿末尾标记')
    expect(requests[0]).toContain('【第1章 终稿章名一】')
    expect(requests[0]).toContain('【第2章 终稿章名二】')
    expect(requests[0]).not.toContain('模型拟名')
    expect(commit).toHaveBeenCalledOnce()
    const request = commit.mock.calls[0]![0]
    expect(request).toMatchObject({
      mode: 'replace-range',
      operationId: 'infer-finalized-blueprints-infer-run-1-2',
      fillMissing: true,
      startChapter: 1,
      endChapter: 2,
    })
    expect(request.blueprints.map(blueprint => blueprint.title)).toEqual(['终稿章名一', '终稿章名二'])
    expect(request.blueprints[0]?.keyEvents).toBe('第1章发生关键事件')
    expect(retryDirectoryCharacterSync).toHaveBeenCalledWith(
      'blueprint-sync-infer-finalized-blueprints-infer-run-1-2',
      context.projectPath,
      context.projectSession,
      context.interfaceLocale,
    )
    expect(context.data.lastInferredBlueprints).toMatchObject([
      { chapterNumber: 1, title: '终稿章名一' },
      { chapterNumber: 2, title: '终稿章名二' },
    ])
  })

  it('records only newly written chapters when a chapter gained a blueprint before the commit', async () => {
    stubIpcInvoke()
    useLLMStore.setState({ defaultModelId: 'model-a' })
    const requests: string[] = []
    useFakeModelStream.setState({ generateStream: modelStream(requests) })
    const context = createContext()
    const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>(
      async request => receiptFor(request, [2]),
    )

    await new RuntimeInferFinalizedBlueprintsCommand(workflowRuntimeDependencies, commit).execute({
      step: {},
      context,
      callbacks,
    })

    expect(context.data.lastInferredBlueprints).toMatchObject([{ chapterNumber: 1 }])
    expect(callbacks.log).toHaveBeenCalledWith('蓝图反推已保存：第 1–2 章，写入 1 章，跳过已有蓝图的 1 章')
  })

  it.each(['', '第1章'])('uses the inferred chapter title when the finalized chapter title is unusable: %j', async (finalTitle) => {
    stubIpcInvoke()
    useLLMStore.setState({ defaultModelId: 'model-a' })
    const requests: string[] = []
    useFakeModelStream.setState({ generateStream: modelStream(requests, { title: () => '反推出的章名' }) })
    const context = createContext()
    context.data.chapters = [
      { number: 1, title: finalTitle, content: '这一章已经定稿，但没有可用的章名。', wordCount: 17 },
    ]
    const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>(
      async request => receiptFor(request),
    )

    await new RuntimeInferFinalizedBlueprintsCommand(workflowRuntimeDependencies, commit).execute({
      step: {},
      context,
      callbacks,
    })

    expect(commit).toHaveBeenCalledOnce()
    expect(commit.mock.calls[0]![0].blueprints[0]?.title).toBe('反推出的章名')
  })

  it('uses the inferred chapter title when all finalized chapter titles repeat', async () => {
    stubIpcInvoke()
    useLLMStore.setState({ defaultModelId: 'model-a' })
    const requests: string[] = []
    useFakeModelStream.setState({ generateStream: modelStream(requests) })
    const context = createContext()
    context.data.finalizedBlueprintTitlesRepeat = true
    context.data.chapters = [
      { number: 1, title: '旧港', content: '第一章的定稿全文。', wordCount: 9 },
      { number: 2, title: '旧港', content: '第二章的定稿全文。', wordCount: 9 },
    ]
    const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>(
      async request => receiptFor(request),
    )

    await new RuntimeInferFinalizedBlueprintsCommand(workflowRuntimeDependencies, commit).execute({
      step: {},
      context,
      callbacks,
    })

    expect(commit).toHaveBeenCalledOnce()
    expect(commit.mock.calls[0]![0].blueprints.map(blueprint => blueprint.title))
      .toEqual(['模型拟名1', '模型拟名2'])
  })

  it('writes nothing and reports a usable reason when the model result cannot be used', async () => {
    stubIpcInvoke()
    useLLMStore.setState({ defaultModelId: 'model-a' })
    useFakeModelStream.setState({ generateStream: vi.fn<FakeGenerateStream>(async (_messages, streamCallbacks) => {
      streamCallbacks.onDone?.('', undefined, 'content_filter')
      return 'rejected-inference'
    }) })
    const context = createContext()
    const commit = vi.fn<(request: BlueprintRangeCommitRequest) => Promise<BlueprintRangeCommitReceipt>>()

    await expect(new RuntimeInferFinalizedBlueprintsCommand(workflowRuntimeDependencies, commit).execute({
      step: {},
      context,
      callbacks,
    })).rejects.toThrow(/这批蓝图没有写入/)

    expect(commit).not.toHaveBeenCalled()
  })
})
