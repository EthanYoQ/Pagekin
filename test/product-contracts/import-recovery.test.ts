import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureGenerationOutcome } from '../helpers/generation-outcome'
import { shown } from '../../src/i18n/__tests__/shown-locale'
import { useLLMStore } from '../../src/stores/llm-store'
import { useLocaleStore } from '../../src/stores/locale-store'
import { useProjectStore } from '../../src/stores/project-store'
import type { StepCallbacks, WorkflowContext } from '../../src/stores/workflow-store'
import type { GenerationOutcome, GenerationSession, GenerationTask } from '../../src/services/generation/generation-harness'
import {
  createStructuredBatchExecutor,
  type StructuredBatchContract,
  type StructuredBatchResult,
} from '../../src/services/workflows/structured-batch-executor'
import { InferBlueprintsPerChapterCommand } from '../../src/services/workflows/commands/import-novel.command'
import { ImportBlueprintBatchSplitRequestedError } from '../../src/services/workflows/import-run-orchestrator'
import {
  useFakeModelStream,
  workflowRuntimeDependencies,
  type FakeGenerateStream,
} from '../../src/services/workflows/commands/__tests__/workflow-generation-runtime.fixture'
import type { BlueprintRangeCommitRequest } from '../../electron/repositories/blueprint-repository'

type BlueprintItem = {
  chapterNumber: number
  title: string
}

type TaskPayload = {
  items: number[]
  validatedPrefix: BlueprintItem[]
  compact?: boolean
}

const BLUEPRINT_CONTRACT: StructuredBatchContract<number, BlueprintItem> = {
  buildTask: ({ items, validatedPrefix }) => ({
    purpose: 'import-chapter-blueprints',
    output: 'structured-data',
    messages: [{
      role: 'user',
      content: JSON.stringify({ items, validatedPrefix }),
    }],
  }),
  buildCompactSingleTask: ({ item, validatedPrefix }) => ({
    purpose: 'import-chapter-blueprints:compact-single',
    output: 'structured-data',
    messages: [{
      role: 'user',
      content: JSON.stringify({ items: [item], validatedPrefix, compact: true }),
    }],
  }),
  inputKey: chapterNumber => chapterNumber,
  outputKey: blueprint => blueprint.chapterNumber,
  decode: content => (JSON.parse(content) as { blueprints: BlueprintItem[] }).blueprints,
  validateItem: blueprint => (blueprint.title.trim() ? undefined : 'empty title'),
}

const originalGenerateStream = useFakeModelStream.getState().generateStream
const originalDefaultModelId = useLLMStore.getState().defaultModelId
const originalLocale = useLocaleStore.getState().locale

function parseTaskPayload(task: GenerationTask): TaskPayload {
  return JSON.parse(task.messages[0]?.content ?? '{}') as TaskPayload
}

function makeOutcome(
  content: string,
  attempt: number,
  finishReason: GenerationOutcome['finishReason'],
): GenerationOutcome {
  return fixtureGenerationOutcome(content, {
    finishReason,
    budget: {
      attempt,
      requestedOutputTokens: 2048,
      cumulativeRequestedTokens: attempt * 2048,
    },
  })
}

function assertMultiChapterSplitRecovered(
  result: StructuredBatchResult<BlueprintItem>,
  expectedChapters: readonly number[],
): void {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('expected successful split recovery')
  expect(result.receipt.splitCount).toBeGreaterThanOrEqual(1)
  expect(result.items.map(item => item.chapterNumber)).toEqual(expectedChapters)
}

function stubImportIpc(handler: (channel: string, ...args: unknown[]) => unknown) {
  const invoke = vi.fn((channel: string, ...args: unknown[]) => Promise.resolve(
    channel === 'prompt:load-global' ? { templates: [], diagnostics: [] }
      : channel === 'fs:check-exists' && String(args[0]).endsWith('/.ai-novel/prompts') ? false
        : channel === 'db:blueprint-character-sync-get'
          ? { operationId: 'sync-1', status: 'completed', completionReceipt: { operationId: 'sync-1', synced: true, added: [], updated: [], skipped: [] } }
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

function createImportSlotEnforcingDeps(options?: { mainOwned?: boolean }) {
  let totalAttempts = 0
  let advances = 0
  const advanceSelections: Array<Record<string, unknown>> = []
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
              advanceSelections.push((selection ?? {}) as Record<string, unknown>)
              previousFinishReasons = []
              if (main?.context) {
                main.context.mainGenerationRunHandle = Object.freeze({
                  projectId: 'project-contract',
                  epoch: 'lease-contract',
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
                projectId: 'project-contract',
                epoch: 'lease-contract',
                rootActionId: 'import-root',
                runId: 'import-run-initial',
              })
            }
            return operation({
              session: {
                complete: async (task, execution) => {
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
    },
  }
}

function createImportContext(chapters: Array<{ number: number; title: string; content: string }>, locale: 'zh-CN' | 'en-US' = 'zh-CN'): WorkflowContext {
  const slot = {
    runId: 'import-run-contract',
    stage: 'blueprints' as const,
    batchId: `${chapters[0]!.number}-${chapters.at(-1)!.number}-${'1'.repeat(8)}`,
  }
  return {
    runId: 'contract-import-run',
    projectPath: 'C:\\tmp\\contract-import',
    projectSession: {
      projectId: 'project-contract',
      leaseId: 'lease-contract',
      projectPath: 'C:\\tmp\\contract-import',
    },
    writingLanguage: 'zh-CN',
    uiLocale: locale,
    interfaceLocale: shown(locale),
    writingSkills: {},
    data: {
      importRunPurpose: 'author-manuscript',
      importGenerationSlot: slot,
      importRunExecution: { owner: 'owner-contract', epoch: 1 },
      importGenerationContext: {
        slot,
        manifestFingerprint: 'a'.repeat(64),
        totalChapters: chapters.length,
        totalWords: chapters.reduce((sum, chapter) => sum + chapter.content.length, 0),
        core: {
          projectName: '契约测试书',
          writingLanguage: 'zh-CN',
          creativeStrategy: 'balanced',
          narrativeThreadDormantChapterThreshold: 5,
          genre: '悬疑',
          subGenre: '',
          targetAudience: '',
          totalChapters: chapters.length,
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
        chapters: chapters.map(chapter => ({
          ...chapter,
          contentFingerprint: String(chapter.number).repeat(64).slice(0, 64),
          wordCount: chapter.content.length,
        })),
      },
    },
    cancelled: false,
  }
}

function makeBlueprintJson(numbers: readonly number[]): string {
  return JSON.stringify({
    blueprints: numbers.map(chapterNumber => ({
      chapterNumber,
      title: `第${chapterNumber}章`,
      role: 'setup',
      purpose: '推进主线冲突',
      keyEvents: `第${chapterNumber}章关键事件落定`,
      characters: ['主角'],
      relationships: [],
      suspenseHook: '留下下一章悬念',
    })),
  })
}

function makeCallbacks(): StepCallbacks {
  return {
    log: vi.fn(),
    setProgress: vi.fn(),
    appendText: vi.fn(),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useLocaleStore.setState({ locale: 'zh-CN' })
  useLLMStore.setState({ defaultModelId: 'model-a' })
  useProjectStore.setState({
    currentProject: {
      id: 'project-contract',
      name: '契约测试书',
      path: 'C:\\tmp\\contract-import',
      sessionLease: 'lease-contract',
      novelConfig: {
        genre: '悬疑',
        subGenre: '',
        targetAudience: '通用',
        totalChapters: 4,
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
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useProjectStore.setState({ currentProject: null })
  useLLMStore.setState({ defaultModelId: originalDefaultModelId })
  useFakeModelStream.setState({ generateStream: originalGenerateStream })
  useLocaleStore.setState({ locale: originalLocale })
})

describe('product contract: import-recovery (#1615, #1618)', () => {
  it('[import.multi-chapter-split] drives real InferBlueprintsPerChapterCommand split handoff and auto-split recovery while catching bf6a66e83 disable-split regression', async () => {
    const handoffInvoke = stubImportIpc(channel => {
      if (channel === 'import-generation:split-blueprint-slot') return { retired: true, splitAt: 1 }
      return { success: true }
    })
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.('{"blueprints":[{"chapterNumber":1', undefined, 'length')
        return 'handoff-length-1'
      }),
    })
    const mainSlot = createImportSlotEnforcingDeps({ mainOwned: true })
    const handoffContext = createImportContext([
      { number: 1, title: '启程', content: '主角走出旧港。' },
      { number: 2, title: '夜渡', content: '潮水漫过码头。' },
      { number: 3, title: '北塔', content: '钟声回荡山谷。' },
    ])
    const caught = await new InferBlueprintsPerChapterCommand(mainSlot.deps, undefined, false, true)
      .execute({ step: {}, context: handoffContext, callbacks: makeCallbacks() })
      .then(() => null, error => error)
    expect(caught).toBeInstanceOf(ImportBlueprintBatchSplitRequestedError)
    expect((caught as ImportBlueprintBatchSplitRequestedError).splitAt).toBe(1)
    expect(mainSlot.attempts()).toBe(1)
    expect(handoffInvoke).toHaveBeenCalledWith(
      'import-generation:split-blueprint-slot',
      {
        handle: expect.objectContaining({ runId: 'import-run-initial' }),
        execution: { owner: 'owner-contract', epoch: 1 },
      },
      expect.anything(),
    )

    let committedRequest: BlueprintRangeCommitRequest | undefined
    stubImportIpc(() => ({ success: true }))
    const observedBatchLengths: number[] = []
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
        const userText = messages.find(message => message.role === 'user')?.content ?? ''
        const matched = [...userText.matchAll(/CHAPTER_MARKER_(\d+)/gu)].map(match => Number(match[1]))
        const chapters = [...new Set(matched)].sort((a, b) => a - b)
        observedBatchLengths.push(chapters.length)
        if (chapters.length > 2) {
          streamCallbacks.onDone?.('{"blueprints":[{"chapterNumber":1', undefined, 'length')
          return `split-trunc-${observedBatchLengths.length}`
        }
        streamCallbacks.onDone?.(makeBlueprintJson(chapters), undefined, 'stop')
        return `split-ok-${observedBatchLengths.length}`
      }),
    })
    const localContext = createImportContext([
      { number: 1, title: '一', content: 'CHAPTER_MARKER_1 首章正文' },
      { number: 2, title: '二', content: 'CHAPTER_MARKER_2 次章正文' },
      { number: 3, title: '三', content: 'CHAPTER_MARKER_3 三章正文' },
      { number: 4, title: '四', content: 'CHAPTER_MARKER_4 四章正文' },
    ])
    await new InferBlueprintsPerChapterCommand(
      workflowRuntimeDependencies,
      async request => {
        committedRequest = request
        return {
          operationId: request.operationId,
          idempotent: false,
          snapshot: request.blueprints.map(item => ({ chapterNumber: item.chapterNumber })) as never,
          characterSyncOperation: { operationId: 'sync-1' } as never,
        }
      },
    ).execute({ step: {}, context: localContext, callbacks: makeCallbacks() })
    expect(observedBatchLengths).toEqual([3, 1, 2, 1])
    expect(committedRequest?.blueprints.map(item => item.chapterNumber)).toEqual([1, 2, 3, 4])

    let attempt = 0
    const historicalSession: Pick<GenerationSession, 'complete'> = {
      async complete(task) {
        attempt += 1
        const payload = parseTaskPayload(task)
        if (payload.items.length > 2) {
          return makeOutcome('{"blueprints":[{"chapterNumber":1', attempt, 'length')
        }
        return makeOutcome(
          JSON.stringify({ blueprints: payload.items.map(chapterNumber => ({ chapterNumber, title: `第${chapterNumber}章` })) }),
          attempt,
          'stop',
        )
      },
    }
    const regressionResult = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: historicalSession,
      writingLanguage: 'zh-CN',
      allowPostDispatchContextLengthSplit: false,
      allowPostDispatchIncompleteRetry: false,
    }).execute({
      items: [1, 2, 3, 4],
      limits: { maxBatchItems: 4, maxCompactSingleFallbacks: 4 },
    })
    expect(regressionResult.ok).toBe(false)
    expect(regressionResult.receipt.splitCount).toBe(0)
    expect(() => assertMultiChapterSplitRecovered(regressionResult, [1, 2, 3, 4])).toThrow()
  })

  it('[import.single-chapter-recovery] advances to a fresh compliant run for compact-single retry and surfaces actionable guidance when exhausted', async () => {
    stubImportIpc(() => ({ success: true }))
    const promptsRecovered: string[] = []
    useFakeModelStream.setState({
      generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
        promptsRecovered.push(messages.find(message => message.role === 'user')?.content ?? '')
        if (promptsRecovered.length === 1) {
          streamCallbacks.onDone?.('{"blueprints":[{"chapterNumber":1,"title":"匿名信"', undefined, 'length')
          return 'single-trunc-1'
        }
        streamCallbacks.onDone?.(makeBlueprintJson([1]), undefined, 'stop')
        return 'single-compact-ok-2'
      }),
    })
    const recoverableSlot = createImportSlotEnforcingDeps({ mainOwned: true })
    let committed: BlueprintRangeCommitRequest | undefined
    await new InferBlueprintsPerChapterCommand(
      recoverableSlot.deps,
      async request => {
        committed = request
        return {
          operationId: request.operationId,
          idempotent: false,
          snapshot: request.blueprints.map(item => ({ chapterNumber: item.chapterNumber })) as never,
          characterSyncOperation: { operationId: 'sync-1' } as never,
        }
      },
    ).execute({
      step: {},
      context: createImportContext([{ number: 1, title: '匿名信', content: '雨夜来信。' }]),
      callbacks: makeCallbacks(),
    })
    expect(recoverableSlot.attempts()).toBe(2)
    expect(recoverableSlot.advances()).toBe(1)
    expect(recoverableSlot.advanceSelections()[0]).toMatchObject({ importBlueprintRetryMode: 'compact-single' })
    expect(promptsRecovered[1]).toContain('精简')
    expect(committed?.blueprints.map(item => item.chapterNumber)).toEqual([1])

    for (const [locale, expectedOutputHint, expectedModelHint] of [
      ['zh-CN', '最大输出', '换个模型'],
      ['en-US', 'max output', 'another model'],
    ] as const) {
      const promptsExhausted: string[] = []
      useFakeModelStream.setState({
        generateStream: vi.fn<FakeGenerateStream>(async (messages, streamCallbacks) => {
          promptsExhausted.push(messages.find(message => message.role === 'user')?.content ?? '')
          streamCallbacks.onDone?.('{"blueprints":[{"chapterNumber":1,"title":"匿名信"', undefined, 'length')
          return `single-exhausted-${promptsExhausted.length}`
        }),
      })
      const exhaustedSlot = createImportSlotEnforcingDeps({ mainOwned: true })
      const cb = makeCallbacks()
      await expect(new InferBlueprintsPerChapterCommand(exhaustedSlot.deps).execute({
        step: {},
        context: createImportContext([{ number: 1, title: '匿名信', content: '雨夜来信。' }], locale),
        callbacks: cb,
      })).rejects.toThrow()
      const logText = (cb.log as ReturnType<typeof vi.fn>).mock.calls.map(([line]) => String(line)).join('\n')
      expect(exhaustedSlot.attempts()).toBe(2)
      expect(exhaustedSlot.advances()).toBe(1)
      expect(promptsExhausted[1]).toContain('精简')
      expect(logText).not.toContain('GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE')
      expect(logText).toContain(expectedOutputHint)
      expect(logText).toContain(expectedModelHint)
    }
  })

  it('[import.no-duplicate-dispatch] never duplicates identical post-dispatch requests without remaining fallback budget or after non-length failures', async () => {
    const noBudgetComplete = vi.fn<GenerationSession['complete']>(async () => makeOutcome('{"blueprints":[', 1, 'length'))
    const noBudgetResult = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: { complete: noBudgetComplete },
      writingLanguage: 'zh-CN',
    }).execute({
      items: [1],
      limits: { maxBatchItems: 1, maxCompactSingleFallbacks: 0 },
    })
    expect(noBudgetResult.ok).toBe(false)
    expect(noBudgetComplete).toHaveBeenCalledTimes(1)
    expect(noBudgetResult.receipt.calls).toBe(1)

    const seenPurposes: string[] = []
    const boundedComplete = vi.fn<GenerationSession['complete']>(async task => {
      seenPurposes.push(task.purpose)
      return makeOutcome('{"blueprints":[', seenPurposes.length, 'length')
    })
    const boundedResult = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: { complete: boundedComplete },
      writingLanguage: 'zh-CN',
    }).execute({
      items: [1],
      limits: { maxBatchItems: 1, maxCompactSingleFallbacks: 1 },
    })
    expect(boundedResult.ok).toBe(false)
    expect(boundedComplete).toHaveBeenCalledTimes(2)
    expect(seenPurposes).toEqual([
      'import-chapter-blueprints',
      'import-chapter-blueprints:compact-single',
    ])

    for (const nonLengthFinish of ['error', 'content_filter'] as const) {
      const stopComplete = vi.fn<GenerationSession['complete']>(async () => makeOutcome('', 1, nonLengthFinish))
      const stopResult = await createStructuredBatchExecutor({
        contract: BLUEPRINT_CONTRACT,
        session: { complete: stopComplete },
        writingLanguage: 'zh-CN',
      }).execute({
        items: [1, 2, 3, 4],
        limits: { maxBatchItems: 4, maxCompactSingleFallbacks: 4 },
      })
      expect(stopResult.ok).toBe(false)
      expect(stopComplete).toHaveBeenCalledTimes(1)
    }
  })

  it('[import.no-data-loss] preserves exact chapter set and order across nested splits and fails cleanly rather than dropping chapters', async () => {
    let attempts = 0
    const nestedSession: Pick<GenerationSession, 'complete'> = {
      async complete(task) {
        attempts += 1
        const payload = parseTaskPayload(task)
        if (payload.items.length > 2) {
          return makeOutcome('{"blueprints":[', attempts, 'length')
        }
        if (payload.items.length === 2 && payload.items[0] === 1) {
          return makeOutcome('{"blueprints":[', attempts, 'length')
        }
        if (payload.items.length === 1 && payload.items[0] === 2 && !payload.compact) {
          return makeOutcome('{"blueprints":[', attempts, 'length')
        }
        return makeOutcome(
          JSON.stringify({
            blueprints: payload.items.map(chapterNumber => ({
              chapterNumber,
              title: `第${chapterNumber}章`,
            })),
          }),
          attempts,
          'stop',
        )
      },
    }

    const nestedResult = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: nestedSession,
      writingLanguage: 'zh-CN',
    }).execute({
      items: [1, 2, 3, 4],
      limits: { maxBatchItems: 4, maxCompactSingleFallbacks: 4 },
    })

    expect(nestedResult.ok).toBe(true)
    if (nestedResult.ok) {
      const numbers = nestedResult.items.map(item => item.chapterNumber)
      expect(numbers).toEqual([1, 2, 3, 4])
      expect(new Set(numbers).size).toBe(4)
    }
    expect(nestedResult.receipt.splitCount).toBe(2)
    expect(nestedResult.receipt.compactSingleFallbackCount).toBe(1)

    let partialAttempts = 0
    const partialFailSession: Pick<GenerationSession, 'complete'> = {
      async complete(task) {
        partialAttempts += 1
        const payload = parseTaskPayload(task)
        if (payload.items.length > 1) {
          return makeOutcome('{"blueprints":[', partialAttempts, 'length')
        }
        if (payload.items[0] === 2) {
          return makeOutcome('{"blueprints":[', partialAttempts, 'length')
        }
        return makeOutcome(
          JSON.stringify({ blueprints: [{ chapterNumber: payload.items[0], title: '第一章' }] }),
          partialAttempts,
          'stop',
        )
      },
    }

    const partialResult = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: partialFailSession,
      writingLanguage: 'zh-CN',
    }).execute({
      items: [1, 2],
      limits: { maxBatchItems: 2, maxCompactSingleFallbacks: 0 },
    })

    expect(partialResult.ok).toBe(false)
    if (!partialResult.ok) {
      expect(partialResult.validatedItems.map(item => item.chapterNumber)).toEqual([1])
      expect(partialResult.failure.reason).toBe('output_limit')
    }
  })
})
