import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ipcMocks = vi.hoisted(() => ({ invoke: vi.fn() }))
const characterSyncMocks = vi.hoisted(() => ({ retry: vi.fn() }))
const skillFreezeMocks = vi.hoisted(() => ({ freeze: vi.fn(async () => Object.freeze({})) }))
const commandMocks = vi.hoisted(() => ({
  blueprintContext: undefined as WorkflowContext | undefined,
  styleContext: undefined as WorkflowContext | undefined,
  blueprintExecuteHandler: undefined as ((params: { context: WorkflowContext }, commit?: (request: unknown) => Promise<unknown>) => Promise<void>) | undefined,
}))
vi.mock('../../ipc-client', () => ({
  ipc: { invokeWithProjectSession: ipcMocks.invoke },
}))
vi.mock('../../agent/writing-skill-bindings', async importOriginal => {
  const actual = await importOriginal<typeof import('../../agent/writing-skill-bindings')>()
  return {
    ...actual,
    freezeWritingSkillsSnapshot: skillFreezeMocks.freeze,
  }
})
vi.mock('../directory-character-sync-recovery', () => ({
  retryDirectoryCharacterSync: characterSyncMocks.retry,
}))
vi.mock('../commands/import-novel.command', () => ({
  InferBlueprintsPerChapterCommand: class {
    constructor(
      _deps?: unknown,
      private readonly commitBlueprintRange?: (request: unknown) => Promise<unknown>,
    ) {}
    async execute(params: { context: WorkflowContext }): Promise<void> {
      commandMocks.blueprintContext = params.context
      if (commandMocks.blueprintExecuteHandler) {
        await commandMocks.blueprintExecuteHandler(params, this.commitBlueprintRange)
        return
      }
      throw new Error('stop-after-blueprint-prompt-context')
    }
  },
}))

vi.mock('../commands/analyze-style.command', () => ({
  AnalyzeWritingStyleCommand: class {
    async execute(params: { context: WorkflowContext }): Promise<void> {
      commandMocks.styleContext = params.context
      throw new Error('stop-after-style-context')
    }
  },
}))

import { createImportWorkflow, estimateImportCost, loadAuthorImportChapterNumbers } from '../import-workflow'
import { estimateStylePromptTemplateBaseTokens } from '../../../shared/style-sample-selection'
import {
  createImportRunChapterBatchCheckpointId,
  IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
  importBlueprintModelCapKey,
  type ImportRunEffectReceipt,
  type ImportRunSnapshot,
} from '../../../shared/import-run'
import { computeModelExecutionRevision } from '../../../shared/model-execution-revision'
import type { StepCallbacks, WorkflowContext } from '../../../stores/workflow-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore } from '../../../stores/workflow-store'
import { useLLMStore } from '../../../stores/llm-store'
import type { ModelProfile } from '../../../shared/ipc-channels'
import { globalEventBus, type EventPayloadMap } from '../../../shared/event-bus'
import { shown } from '../../../i18n/__tests__/shown-locale'
import { appErrorMessage } from '../../../i18n/app-errors'
import type { InterfaceLocale } from '../../../i18n/types'
import { expectEndedWith, shownFailure } from '../../../stores/__tests__/run-failure-expect'

const session = { projectId: 'test-project', leaseId: 'lease-test-project', projectPath: 'C:\\test-project' }
const executionOwner = 'test-import-executor'

function run(overrides: Partial<ImportRunSnapshot> = {}): ImportRunSnapshot {
  return {
    id: 'import-run-1', purpose: 'reference', rootRunId: 'import-run-1', effectNamespace: 'import:reference:import-run-1',
    sourceDisplay: [{ displayName: 'reference.txt', mediaType: 'text/plain', size: 20 }],
    locale: 'zh-CN', stage: 'knowledge', status: 'running', completedBatches: {},
    resumable: true, cancelRequested: false, totalChapters: 1,
    totalContentSize: 20, manifestChapterCount: 1, manifestContentSize: 20,
    manifestWordCount: 20, completedChapters: 0,
    createdAt: '2026-01-01', updatedAt: '2026-01-01',
    ...overrides,
  }
}

const latinWord = /[A-Za-z]{3,}/u
const han = /\p{Script=Han}/u

const callbacks: StepCallbacks = { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() }

function context(): WorkflowContext {
  return {
    runId: 'import-run-1', projectPath: session.projectPath, projectSession: session,
    writingLanguage: 'zh-CN', uiLocale: 'zh-CN', interfaceLocale: shown('zh-CN'), data: {}, cancelled: false,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  commandMocks.blueprintContext = undefined
  commandMocks.styleContext = undefined
  commandMocks.blueprintExecuteHandler = undefined
  skillFreezeMocks.freeze.mockReset()
  skillFreezeMocks.freeze.mockResolvedValue(Object.freeze({}))
  characterSyncMocks.retry.mockResolvedValue({ operationId: 'sync-1' })
  useProjectStore.setState({
    currentProject: {
      id: 'test-project', sessionLease: 'lease-test-project', name: '测试项目', path: session.projectPath,
      novelConfig: {} as never, characterStates: '', createdAt: '', updatedAt: '',
    },
  })
})

const originalLLM = useLLMStore.getState()

afterEach(() => {
  useProjectStore.setState({ currentProject: null })
  useLLMStore.setState(originalLLM, true)
})

describe('createImportWorkflow', () => {
  it('loads sparse frozen chapter numbers from a resumed author run manifest', async () => {
    const snapshot = run({
      purpose: 'author-manuscript',
      effectNamespace: 'import:author-manuscript:import-run-1',
      stage: 'author-publish',
      totalChapters: 2,
      manifestChapterCount: 2,
      authorityFingerprint: 'c'.repeat(64),
    })
    ipcMocks.invoke.mockImplementation(async (_session, _channel, _runId, after) => (
      after === 0
        ? [
            { number: 2, title: 'Second', contentFingerprint: 'a'.repeat(64), contentSize: 1, content: 'a' },
            { number: 7, title: 'Seventh', contentFingerprint: 'b'.repeat(64), contentSize: 1, content: 'b' },
          ]
        : []
    ))

    await expect(loadAuthorImportChapterNumbers(snapshot, session, session.projectPath))
      .resolves.toEqual([2, 7])
    expect(ipcMocks.invoke).toHaveBeenCalledWith(
      session,
      'db:import-run-list-chapters',
      snapshot.id,
      0,
      100,
      session.projectPath,
    )
    expect(ipcMocks.invoke).toHaveBeenCalledWith(
      session,
      'db:import-run-list-chapters',
      snapshot.id,
      7,
      100,
      session.projectPath,
    )
  })

  it('rejects an author manifest with durable rows beyond the declared chapter count', async () => {
    const snapshot = run({
      purpose: 'author-manuscript',
      effectNamespace: 'import:author-manuscript:import-run-1',
      stage: 'author-publish',
      totalChapters: 2,
      manifestChapterCount: 2,
      authorityFingerprint: 'c'.repeat(64),
    })
    ipcMocks.invoke.mockImplementation(async (_session, _channel, _runId, after) => {
      if (after === 0) return [
        { number: 2, title: 'Second', contentFingerprint: 'a'.repeat(64), contentSize: 1, content: 'a' },
        { number: 7, title: 'Seventh', contentFingerprint: 'b'.repeat(64), contentSize: 1, content: 'b' },
      ]
      if (after === 7) return [
        { number: 9, title: 'Ninth', contentFingerprint: 'd'.repeat(64), contentSize: 1, content: 'd' },
      ]
      return []
    })

    await expect(loadAuthorImportChapterNumbers(snapshot, session, session.projectPath))
      .rejects.toThrow('持久化章节清单不完整')
  })

  it('freezes the persisted run id, locale, session, and reference-only staged copy', () => {
    const workflow = createImportWorkflow({ projectPath: session.projectPath, projectSession: session, run: run(), executionOwner })

    expect(workflow).toMatchObject({ runId: 'import-run-1', uiLocale: 'zh-CN', projectSession: session })
    expect(workflow.steps.map(step => step.name)).toEqual([
      { key: 'import.knowledge' }, { key: 'import.global' }, { key: 'import.style' },
      { key: 'import.blueprints' }, { key: 'import.refresh' },
    ])
  })

  it('uses the run-start locale even when current UI state differs', () => {
    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: run({ locale: 'en-US' }),
      executionOwner,
    })
    expect(workflow.title).toBe('Novel analysis and style study (1 chapter)')
  })

  it('builds blueprint prompt context in the frozen project writing language, not the UI locale', async () => {
    const snapshot = run({ stage: 'blueprints' })
    useProjectStore.setState({
      currentProject: {
        ...useProjectStore.getState().currentProject!,
        novelConfig: {
          writingLanguage: 'en-US',
          genre: 'Mystery',
          coreOutline: 'Find the missing witness',
          worldSetting: 'A coastal city',
          protagonistProfile: 'A patient investigator',
        } as never,
      },
    })
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-start-resume') return {
        success: true,
        start: {
          run: snapshot,
          execution: { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER },
        },
      }
      if (channel === 'db:import-run-renew-execution') return {
        success: true,
        execution: { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER },
      }
      if (channel === 'db:import-run-list-chapters') {
        return (args[1] as number) === 0 ? [{
          number: 1, title: 'Start', content: 'frozen reference',
          contentFingerprint: 'c'.repeat(64), contentSize: 16,
        }] : []
      }
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-fail') return { success: true, run: { ...snapshot, status: 'failed' } }
      if (channel === 'db:blueprint-get-all') return []
      if (channel === 'db:project-core-get') return {
        writingLanguage: 'en-US',
        genre: 'Mystery',
        coreOutline: 'Find the missing witness',
        worldSetting: 'A coastal city',
        protagonistProfile: 'A patient investigator',
      }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const workflow = createImportWorkflow({
      projectPath: session.projectPath, projectSession: session, run: snapshot, executionOwner,
    })
    const frozenContext = { ...context(), writingLanguage: 'en-US' as const, uiLocale: 'zh-CN' as const, interfaceLocale: shown('zh-CN') }

    await expect(workflow.steps[3].executor({} as never, frozenContext, callbacks))
      .rejects.toThrow('stop-after-blueprint-prompt-context')

    expect(commandMocks.blueprintContext?.data.novelConfigSummary).toContain('Genre: Mystery')
    expect(commandMocks.blueprintContext?.data.novelConfigSummary).not.toContain('类型:')
    expect(commandMocks.blueprintContext?.data.importGenerationSlot).toEqual({ runId: snapshot.id, stage: 'blueprints', batchId: '1-1-cccccccc' })
    expect(commandMocks.blueprintContext?.data.importRunExecution).toMatchObject({ owner: executionOwner, epoch: 1 })
  })

  it.each([
    ['整次导入的章名都相同', ['雨城旧事', '雨城旧事', '雨城旧事'], true],
    ['本批以外有一章不同名', ['归途', '归途', '河对岸'], false],
  ] as const)('继续导入时按整次导入的全部章判断重名：%s', async (_label, titles, expected) => {
    const snapshot = run({ purpose: 'author-manuscript', authorInference: true, stage: 'blueprints', totalChapters: 3, manifestChapterCount: 3 })
    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }
    const chapters = titles.map((title, index) => ({ number: index + 1, title, content: '正文', contentFingerprint: 'c'.repeat(64), contentSize: 6 }))
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: snapshot, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-list-chapters') return chapters.filter(chapter => chapter.number > (args[1] as number)).slice(0, 2)
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-fail') return { success: true, run: { ...snapshot, status: 'failed' } }
      if (channel === 'db:blueprint-get-all') return [{ chapterNumber: 1 }]
      if (channel === 'db:project-core-get') return { writingLanguage: 'zh-CN', genre: '悬疑' }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const workflow = createImportWorkflow({
      projectPath: session.projectPath, projectSession: session, run: snapshot, executionOwner, authorChapterNumbers: [1, 2, 3],
    })

    await expect(workflow.steps[5].executor({} as never, context(), callbacks)).rejects.toThrow('stop-after-blueprint-prompt-context')

    expect(commandMocks.blueprintContext?.data.chapters).toMatchObject([{ number: 2 }])
    expect(commandMocks.blueprintContext?.data.importTitlesRepeat).toBe(expected)
  })

  it.each([
    ['author-manuscript', true, 4],
    ['reference', undefined, 2],
  ] as const)('分析文风前也判断整次导入的章名是否全部相同：%s', async (purpose, authorInference, stepIndex) => {
    const snapshot = run({ purpose, ...(authorInference ? { authorInference } : {}), stage: 'style', totalChapters: 2, manifestChapterCount: 2 })
    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }
    const chapters = [1, 2].map(number => ({ number, title: '雨城旧事', content: '正文', contentFingerprint: 'c'.repeat(64), contentSize: 6 }))
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: snapshot, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-list-chapters') return chapters.filter(chapter => chapter.number > (args[1] as number))
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-fail') return { success: true, run: { ...snapshot, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const workflow = createImportWorkflow({
      projectPath: session.projectPath, projectSession: session, run: snapshot, executionOwner,
      ...(purpose === 'author-manuscript' ? { authorChapterNumbers: [1, 2] } : {}),
    })

    await expect(workflow.steps[stepIndex].executor({} as never, context(), callbacks)).rejects.toThrow('stop-after-style-context')

    expect(commandMocks.styleContext?.data.importTitlesRepeat).toBe(true)
  })

  it('imports the frozen snapshot through the reference-only idempotent channel and checkpoints it', async () => {
    let snapshot = run()
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-start-resume') return {
        success: true,
        start: {
          run: snapshot,
          execution: { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER },
        },
      }
      if (channel === 'db:import-run-renew-execution') return {
        success: true,
        execution: { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER },
      }
      if (channel === 'db:import-run-list-chapters') {
        const after = args[1] as number
        return after === 0 ? [{
          number: 1, title: 'Start', content: 'frozen reference',
          contentFingerprint: 'c'.repeat(64), contentSize: 16,
        }] : []
      }
      if (channel === 'kb:import-reference-text') return { success: true, docId: 'stable', idempotent: false }
      if (channel === 'db:import-run-complete-batch') {
        snapshot = { ...snapshot, completedBatches: { knowledge: ['1-1'] } }
        return { success: true, run: snapshot, newlyCompleted: true, cancelApplied: false }
      }
      if (channel === 'db:import-run-advance-stage') {
        snapshot = { ...snapshot, stage: 'global' }
        return { success: true, run: snapshot }
      }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const workflow = createImportWorkflow({ projectPath: session.projectPath, projectSession: session, run: snapshot, executionOwner })

    await workflow.steps[0].executor({} as never, context(), callbacks)

    expect(ipcMocks.invoke).toHaveBeenCalledWith(
      session,
      'kb:import-reference-text',
      1,
      'import-run-1',
      { owner: executionOwner, epoch: 1 },
    )
    expect(ipcMocks.invoke.mock.calls.map(call => call[1])).not.toContain('db:draft-create')
  })

  it('rejects a stale project lease before creating any task', () => {
    expect(() => createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: { ...session, leaseId: 'stale' },
      run: run(),
      executionOwner,
    })).toThrow('当前项目已切换')
  })

  it('re-reads and rejects a committed effect receipt that differs from durable storage', async () => {
    const snapshot = run({ stage: 'global' })
    const receipt: ImportRunEffectReceipt = {
      schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
      runId: snapshot.id,
      effectNamespace: snapshot.effectNamespace,
      effectKey: 'global-facts',
      stage: 'global',
      batchId: 'done',
      kind: 'project-global-facts',
      payloadHash: 'c'.repeat(64),
      state: 'committed',
      payload: {},
      effectReceipt: {},
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    }
    let receiptReads = 0
    ipcMocks.invoke.mockImplementation(async (_session, channel: string) => {
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-start-resume') return {
        success: true,
        start: {
          run: snapshot,
          execution: { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER },
        },
      }
      if (channel === 'db:import-run-renew-execution') return {
        success: true,
        execution: { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER },
      }
      if (channel === 'db:import-run-list-chapters') return []
      if (channel === 'db:import-run-effect-receipt-get') {
        receiptReads += 1
        return receiptReads === 1 ? receipt : { ...receipt, payloadHash: 'd'.repeat(64) }
      }
      if (channel === 'db:import-run-effect-receipt-commit') return {
        success: true,
        result: { receipt, run: snapshot, cancelApplied: false },
      }
      if (channel === 'db:import-run-fail') return {
        success: true,
        run: { ...snapshot, status: 'failed' },
      }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: snapshot,
      executionOwner,
    })

    const failure = await workflow.steps[1].executor({} as never, context(), callbacks).catch((error: Error) => error)
    expect((failure as Error).message).toMatch(/^导入记录对不上/u)
    expect((failure as Error).message).not.toMatch(latinWord)
    expect(receiptReads).toBe(2)
  })

  it('resumes a checkpointed blueprint batch by completing its pending character sync without generation', async () => {
    const checkpoint = '1-1-cccccccc'
    let snapshot = run({
      stage: 'blueprints',
      completedBatches: { blueprints: [checkpoint] },
    })
    const receipt: ImportRunEffectReceipt = {
      schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
      runId: snapshot.id,
      effectNamespace: snapshot.effectNamespace,
      effectKey: `blueprints:${checkpoint}`,
      stage: 'blueprints',
      batchId: checkpoint,
      kind: 'chapter-blueprint-range',
      payloadHash: 'c'.repeat(64),
      state: 'committed',
      payload: { blueprints: [{ chapterNumber: 1 }] },
      effectReceipt: { characterSyncOperation: { operationId: 'sync-1' } },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    }
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-start-resume') return {
        success: true,
        start: {
          run: snapshot,
          execution: { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER },
        },
      }
      if (channel === 'db:import-run-renew-execution') return {
        success: true,
        execution: { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER },
      }
      if (channel === 'db:import-run-list-chapters') {
        const after = args[1] as number
        return after === 0 ? [{
          number: 1,
          title: 'Start',
          content: 'frozen reference',
          contentFingerprint: 'c'.repeat(64),
          contentSize: 16,
        }] : []
      }
      if (channel === 'db:import-run-effect-receipt-get') return receipt
      if (channel === 'db:import-run-effect-receipt-commit') return {
        success: true,
        result: { receipt, run: snapshot, cancelApplied: false },
      }
      if (channel === 'db:import-run-advance-stage') {
        snapshot = { ...snapshot, stage: 'refresh' }
        return { success: true, run: snapshot }
      }
      if (channel === 'db:import-run-fail') return {
        success: true,
        run: { ...snapshot, status: 'failed' },
      }
      if (channel === 'db:blueprint-get-all') return []
      if (channel === 'db:project-core-get') return { writingLanguage: 'zh-CN', genre: '悬疑' }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: snapshot,
      executionOwner,
    })

    await workflow.steps[3].executor({} as never, context(), callbacks)

    expect(characterSyncMocks.retry).toHaveBeenCalledWith('sync-1', session.projectPath, session, 'zh-CN')
    expect(snapshot.stage).toBe('refresh')
  })

  it('creates an author-only finalization plan without reference analysis stages', () => {
    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: run({
        purpose: 'author-manuscript',
        effectNamespace: 'import:author-manuscript:import-run-1',
        stage: 'author-commit',
        authorityFingerprint: 'c'.repeat(64),
      }),
      executionOwner,
      authorChapterNumbers: [1],
    })

    expect(workflow.title).toBe('导入作者原稿（1 章）')
    expect(workflow.steps.map(step => step.name)).toEqual([
      { key: 'import.author-commit' }, { key: 'import.author-publish' }, { key: 'import.author-postprocess' }, { key: 'import.refresh' },
    ])
  })

  it('勾选反推的作者原稿：后处理之后接三个反推步骤，设定、架构、蓝图、角色名单都取写锁', () => {
    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: run({
        purpose: 'author-manuscript', authorInference: true,
        effectNamespace: 'import:author-manuscript:import-run-1', stage: 'author-commit', authorityFingerprint: 'c'.repeat(64),
      }),
      executionOwner,
      authorChapterNumbers: [1],
    })

    expect(workflow.steps.map(step => step.name)).toEqual([
      { key: 'import.author-commit' }, { key: 'import.author-publish' }, { key: 'import.author-postprocess' },
      { key: 'import.global' }, { key: 'import.style' }, { key: 'import.blueprints' }, { key: 'import.refresh' },
    ])
    expect(workflow.resourceKeys).toEqual(expect.arrayContaining(['novel-config', 'architecture', 'blueprints', 'character-roster']))
    expect(workflow.readResourceKeys ?? []).toEqual([])
  })

  it('不勾选反推的作者原稿：步骤与锁和以前一样，设定、架构、蓝图只取读锁', () => {
    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: run({
        purpose: 'author-manuscript', authorInference: false,
        effectNamespace: 'import:author-manuscript:import-run-1', stage: 'author-commit', authorityFingerprint: 'c'.repeat(64),
      }),
      executionOwner,
      authorChapterNumbers: [1],
    })

    expect(workflow.steps).toHaveLength(4)
    expect(workflow.readResourceKeys).toEqual(['novel-config', 'architecture', 'blueprints'])
    expect(workflow.resourceKeys).not.toContain('novel-config')
  })

  it('persists author cancellation intent without owning its terminal boundary', async () => {
    const snapshot = run({
      purpose: 'author-manuscript',
      effectNamespace: 'import:author-manuscript:import-run-1',
      stage: 'author-publish',
      authorityFingerprint: 'c'.repeat(64),
    })
    ipcMocks.invoke.mockImplementation(async (_session, channel: string) => {
      if (channel === 'db:import-run-request-cancel') return { success: true, run: { ...snapshot, cancelRequested: true } }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: snapshot,
      executionOwner,
      authorChapterNumbers: [1],
    })
    const workflowContext = context()
    workflowContext.data.importRunExecution = {
      owner: executionOwner,
      epoch: 1,
      expiresAt: Number.MAX_SAFE_INTEGER - 1,
    }

    expect(workflow.onCancelRequested).toBeTypeOf('function')
    expect(workflow.onCancelledAtBoundary).toBeUndefined()
    await workflow.onCancelRequested!(workflowContext)

    expect(ipcMocks.invoke.mock.calls.map(call => call[1])).toEqual(['db:import-run-request-cancel'])
  })

  it('keeps import workflow sources free of pseudo icon text', () => {
    const source = [
      'src/services/workflows/import-workflow.ts',
      'src/services/workflows/import-run-orchestrator.ts',
      'src/components/dialogs/ImportNovelDialog.tsx',
    ].map(file => readFileSync(resolve(process.cwd(), file), 'utf8')).join('\n')
    expect(source).not.toMatch(/[\u2600-\u27BF]/u)
    expect(source).not.toMatch(/\uFE0F/u)
    expect(source).not.toMatch(/[\p{Extended_Pictographic}]/u)
  })
})

describe('estimateImportCost', () => {
  it('returns the global and blueprint parts so the dialog can word them in either language', () => {
    expect(estimateImportCost(0, 10)).toEqual({
      globalTokens: 15_000,
      blueprintTokens: 40_000,
      estimatedTokens: 55_000,
      estimatedMinutes: 1,
    })
  })

  it('estimates style-only tokens dynamically from actual sampled chapter length instead of hardcoded 4000', () => {
    const shortEstimate = estimateImportCost(500, 1, {
      styleOnly: true,
      styleSample: {
        totalChapters: 1,
        nonEmptyChapters: 1,
        qualifiedChapters: 0,
        selectedCount: 1,
        skippedShortChapters: 1,
        skippedFrontOrBackMatter: 0,
        usedShortFallback: true,
        sampledCharacters: 500,
        sampledDraftUnits: 500,
        sampledTokens: 575,
      },
    })
    const longEstimate = estimateImportCost(15_000, 5, {
      styleOnly: true,
      styleSample: {
        totalChapters: 5,
        nonEmptyChapters: 5,
        qualifiedChapters: 5,
        selectedCount: 5,
        skippedShortChapters: 0,
        skippedFrontOrBackMatter: 0,
        usedShortFallback: false,
        sampledCharacters: 10_000,
        sampledDraftUnits: 10_000,
        sampledTokens: 11_500,
      },
    })
    const baseTokens = estimateStylePromptTemplateBaseTokens('zh-CN')
    expect(shortEstimate.styleTokens).toBe(Math.ceil((baseTokens + 575) / 100) * 100)
    expect(longEstimate.styleTokens).toBe(Math.ceil((baseTokens + 11_500) / 100) * 100)
    expect(shortEstimate.styleTokens).toBeLessThan(longEstimate.styleTokens)
  })

  it('keeps styleOnly workflow read-only on novel-config until author confirmation', () => {
    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: run({ styleOnly: true, stage: 'prepared', status: 'ready' }),
      executionOwner,
    })
    expect(workflow.resourceKeys).toEqual([])
    expect(workflow.readResourceKeys).toEqual(['novel-config', 'architecture', 'blueprints'])
  })
})

describe('import workflow failure copy follows the import run locale (#484)', () => {
  const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }

  function stepFailure(
    snapshot: ImportRunSnapshot,
    step: number,
    channels: Record<string, (...args: unknown[]) => unknown>,
    interfaceLocale: InterfaceLocale = snapshot.locale,
  ): Promise<Error> {
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channels[channel]) return channels[channel](...args)
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: snapshot, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-list-chapters') return []
      if (channel === 'db:import-run-fail') return { success: true, run: { ...snapshot, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: snapshot,
      executionOwner,
      ...(snapshot.purpose === 'author-manuscript' ? { authorChapterNumbers: [1] } : {}),
    })
    return workflow.steps[step].executor({} as never, { ...context(), uiLocale: snapshot.locale, interfaceLocale: shown(interfaceLocale) }, callbacks)
      .then(() => new Error('step did not fail'), (error: Error) => error)
  }

  const authorRun = (locale: ImportRunSnapshot['locale']) => run({
    locale,
    purpose: 'author-manuscript',
    effectNamespace: 'import:author-manuscript:import-run-1',
    stage: 'author-publish',
    authorityFingerprint: 'c'.repeat(64),
  })
  const preparedAuthorReceipt = (snapshot: ImportRunSnapshot): ImportRunEffectReceipt => ({
    schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
    runId: snapshot.id,
    effectNamespace: snapshot.effectNamespace,
    effectKey: 'author-commit',
    stage: 'author-commit',
    batchId: 'done',
    kind: 'author-finalized-batch',
    payloadHash: 'c'.repeat(64),
    state: 'prepared',
    payload: {},
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  })

  it('explains an author receipt that was never durably committed in Chinese for a Chinese run', async () => {
    const snapshot = authorRun('zh-CN')
    const failure = await stepFailure(snapshot, 1, {
      'db:import-run-effect-receipt-get': () => preparedAuthorReceipt(snapshot),
    })

    expect(failure.message).toMatch(han)
    expect(failure.message).not.toMatch(latinWord)
  })

  it('keeps the English explanation for an English run', async () => {
    const snapshot = authorRun('en-US')
    const failure = await stepFailure(snapshot, 1, {
      'db:import-run-effect-receipt-get': () => preparedAuthorReceipt(snapshot),
    })

    expect(failure.message).toMatch(/was not fully saved/u)
    expect(failure.message).not.toMatch(han)
  })

  it.each([
    ['zh-CN', /^无法开始或继续这次导入/u],
    ['en-US', /^Could not start or resume the import run\. Something unexpected went wrong\. Try again\.$/u],
  ] as const)('falls back to %s copy when the main process refuses without a reason', async (locale, expected) => {
    const snapshot = run({ locale, stage: 'global' })
    const failure = await stepFailure(snapshot, 1, {
      'db:import-run-start-resume': () => ({ success: false }),
    })

    expect(failure.message).toMatch(expected)
  })

  it('日文界面、英文运行：登记过的报错和没有原因时的说明都是日文', async () => {
    const snapshot = run({ locale: 'en-US', stage: 'global' })
    const stale = await stepFailure(snapshot, 1, {
      'db:import-run-effect-receipt-get': () => null,
      'db:import-run-renew-execution': () => ({ success: true, execution: { ...execution, epoch: 2 } }),
    }, 'ja-JP')
    const refused = await stepFailure(snapshot, 1, {
      'db:import-run-start-resume': () => ({ success: false }),
    }, 'ja-JP')

    expect(appErrorMessage(shown('ja-JP'), 'IMPORT_RUN_EXECUTION_STALE')).not.toBe(appErrorMessage(shown('en-US'), 'IMPORT_RUN_EXECUTION_STALE'))
    expect(stale.message).toBe(appErrorMessage(shown('ja-JP'), 'IMPORT_RUN_EXECUTION_STALE'))
    expect(refused.message).toBe('今回のインポートを開始または再開できませんでした。予期しない問題が発生しました。もう一度お試しください。')
  })
})

describe('作者在一批参照章节导入途中取消（#587）', () => {
  async function cancelDuringFirstChapter(reply: { success: false; error: string; errorCode: string }) {
    const snapshot = run({ totalChapters: 3, manifestChapterCount: 3 })
    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      switch (channel) {
        case 'db:import-run-get': return snapshot
        case 'db:import-run-start-resume': return { success: true, start: { run: snapshot, execution } }
        case 'db:import-run-renew-execution': return { success: true, execution }
        case 'db:import-run-list-chapters': return args[1] === 0 ? [1, 2, 3].map(number => ({
          number, title: `第${number}章`, content: '参照正文', contentFingerprint: 'c'.repeat(64), contentSize: 12,
        })) : []
        case 'kb:import-reference-text':
          if (args[0] === 1) {
            useWorkflowStore.getState().cancelWorkflow(snapshot.id)
            return { success: true, docId: 'stable-1', idempotent: false }
          }
          return reply
        case 'db:import-run-request-cancel': return { success: true, run: { ...snapshot, cancelRequested: true } }
        case 'db:import-run-cancel-at-boundary': return { success: true, run: { ...snapshot, status: 'cancelled' } }
        case 'db:import-run-fail': return { success: true, run: { ...snapshot, status: 'failed' } }
        case 'fs:check-exists': return false
        default: throw new Error(`测试未配置桌面调用：${channel}`)
      }
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke: vi.fn(async (channel: string) => (channel === 'skills:list-user' || channel === 'skills:list-project') ? [] : false), on: vi.fn(() => () => {}), once: vi.fn() } })
    useWorkflowStore.setState({ activeRuns: [], history: [], globalLogs: [], waitingRuns: {} })
    try {
      await useWorkflowStore.getState().startWorkflow(createImportWorkflow({ projectPath: session.projectPath, projectSession: session, run: snapshot, executionOwner }))
    } finally {
      vi.unstubAllGlobals()
    }
    const channels = ipcMocks.invoke.mock.calls.map(call => call[1])
    return { ended: useWorkflowStore.getState().history[0]!, channels }
  }

  it('主进程以取消码拒绝剩下的章节：运行记已取消，已取消的步骤写明停在了已保存的进度处', async () => {
    const { ended, channels } = await cancelDuringFirstChapter({ success: false, error: '导入已取消。', errorCode: 'IMPORT_RUN_CANCELLED' })

    expect(ended).toMatchObject({ status: 'cancelled' })
    expect(ended.steps[0]).toMatchObject({ status: 'cancelled' })
    expect(shownFailure(ended.steps[0])).toBe('导入已取消，停在了已保存的进度处。')
    expect(channels).toContain('db:import-run-cancel-at-boundary')
    expect(channels).not.toContain('db:import-run-fail')
  })

  it('取消请求之后剩下的章节因真实错误失败：运行记失败，带原错误码，导入运行记失败而不是已取消', async () => {
    const { ended, channels } = await cancelDuringFirstChapter({ success: false, error: '检索索引正在建立，请稍后再试。', errorCode: 'EMBEDDING_SPACE_BUSY' })

    expectEndedWith(ended, 'failed', 'EMBEDDING_SPACE_BUSY')
    expectEndedWith(ended.steps[0], 'failed', 'EMBEDDING_SPACE_BUSY')
    expect(channels).toContain('db:import-run-fail')
    expect(channels).not.toContain('db:import-run-cancel-at-boundary')
  })
})

describe('参考书导入完成后的知识库书架刷新（#1507）', () => {
  async function runRefreshStep(overrides: Partial<ImportRunSnapshot>) {
    const snapshot = run({
      stage: 'refresh',
      status: 'running',
      referenceIsolated: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: true,
      ...overrides,
    })
    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }
    const refreshes: EventPayloadMap['REFRESH_RESOURCE'][] = []
    const offRefresh = globalEventBus.on('REFRESH_RESOURCE', payload => { refreshes.push(payload) })
    ipcMocks.invoke.mockImplementation(async (_session, channel: string) => {
      switch (channel) {
        case 'db:import-run-get': return snapshot
        case 'db:import-run-start-resume': return { success: true, start: { run: snapshot, execution } }
        case 'db:import-run-renew-execution': return { success: true, execution }
        case 'db:import-run-complete-batch': return { success: true, cancelApplied: false, run: snapshot }
        case 'db:import-run-complete': return { success: true, run: { ...snapshot, stage: 'completed', status: 'completed' } }
        case 'db:import-run-advance-stage': return { success: true, run: { ...snapshot, stage: 'completed', status: 'completed' } }
        case 'db:character-list': return []
        case 'db:draft-list-all': return []
        default: throw new Error(`测试未配置桌面调用：${channel}`)
      }
    })
    try {
      const workflow = createImportWorkflow({
        projectPath: session.projectPath,
        projectSession: session,
        run: snapshot,
        executionOwner,
      })
      const refreshStep = workflow.steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.refresh')!
      await refreshStep.executor({} as never, context(), callbacks)
      return refreshes
    } finally {
      offRefresh()
    }
  }

  it('勾选参考知识库拆解且跳过宏观与蓝图时，刷新阶段发出 fileTree 刷新事件通知已打开的知识库页', async () => {
    const refreshes = await runRefreshStep({ skipKnowledge: false, styleOnly: false })

    expect(refreshes).toEqual([{
      resources: ['fileTree'],
      projectPath: session.projectPath,
      projectSession: session,
    }])
  })

  it('仅学文风或跳过知识库拆解时，刷新阶段不发出 fileTree 刷新事件', async () => {
    const styleOnlyRefreshes = await runRefreshStep({ styleOnly: true, skipKnowledge: true, referenceIsolated: false })
    const skipKnowledgeRefreshes = await runRefreshStep({ styleOnly: false, skipKnowledge: true })

    expect(styleOnlyRefreshes).toEqual([])
    expect(skipKnowledgeRefreshes).toEqual([])
  })
})

describe('按导入实际模块及剩余阶段推导 skillStages（#1511 P1-09）', () => {
  it.each([
    ['纯文风提取（styleOnly）', { styleOnly: true, stage: 'prepared' as const }, []],
    ['纯知识索引（仅保留 knowledge）', { referenceIsolated: true, skipKnowledge: false, skipStyle: true, skipGlobal: true, skipBlueprints: true, stage: 'prepared' as const }, []],
    ['仅知识与文风（跳过 global 与 blueprints）', { referenceIsolated: true, skipKnowledge: false, skipStyle: false, skipGlobal: true, skipBlueprints: true, stage: 'prepared' as const }, []],
    ['含宏观设定反推', { referenceIsolated: true, skipKnowledge: true, skipStyle: true, skipGlobal: false, skipBlueprints: true, stage: 'prepared' as const }, ['planning']],
    ['含蓝图反推', { referenceIsolated: true, skipKnowledge: true, skipStyle: true, skipGlobal: true, skipBlueprints: false, stage: 'prepared' as const }, ['planning']],
    ['含宏观与文风，续跑在 style 阶段（global 已完成）', { referenceIsolated: true, skipKnowledge: true, skipStyle: false, skipGlobal: false, skipBlueprints: true, stage: 'style' as const }, []],
    ['含宏观与蓝图，续跑在 blueprints 阶段', { referenceIsolated: true, skipKnowledge: true, skipStyle: true, skipGlobal: false, skipBlueprints: false, stage: 'blueprints' as const }, ['planning']],
    ['含宏观与蓝图，续跑在 refresh 阶段（推理已完成）', { referenceIsolated: true, skipKnowledge: true, skipStyle: true, skipGlobal: false, skipBlueprints: false, stage: 'refresh' as const }, []],
  ])('参考书导入：%s -> skillStages = %j', (_label, overrides, expected) => {
    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: run(overrides),
      executionOwner,
    })
    expect(workflow.skillStages).toEqual(expected)
    expect(workflow.withoutWritingSkills).toBeUndefined()
  })

  it.each([
    ['纯原稿导入（不反推）', { authorInference: false, stage: 'prepared' as const }, []],
    ['原稿导入仅勾选文风反推', { authorInference: true, skipStyle: false, skipGlobal: true, skipBlueprints: true, stage: 'prepared' as const }, []],
    ['原稿导入勾选设定反推', { authorInference: true, skipStyle: true, skipGlobal: false, skipBlueprints: true, stage: 'prepared' as const }, ['planning']],
    ['原稿导入勾选设定与文风，续跑在 style 阶段', { authorInference: true, skipStyle: false, skipGlobal: false, skipBlueprints: true, stage: 'style' as const }, []],
  ])('作者原稿导入：%s -> skillStages = %j', (_label, overrides, expected) => {
    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: run({
        purpose: 'author-manuscript',
        effectNamespace: 'import:author-manuscript:import-run-1',
        authorityFingerprint: 'c'.repeat(64),
        ...overrides,
      }),
      executionOwner,
      authorChapterNumbers: [1],
    })
    expect(workflow.skillStages).toEqual(expected)
  })

  it('损坏的 planning Skill 绑定不阻断纯文风或纯知识索引导入，但会阻断含设定/蓝图反推的导入', async () => {
    skillFreezeMocks.freeze.mockRejectedValue(new Error('BROKEN_PLANNING_SKILL'))
    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }

    const styleSnapshot = run({ id: 'style-only-run', styleOnly: true, stage: 'style', status: 'running' })
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return styleSnapshot
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: styleSnapshot, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-list-chapters') {
        return (args[1] as number) === 0
          ? [{ number: 1, title: '第一章', content: '正文', contentFingerprint: 'a'.repeat(64), contentSize: 6 }]
          : []
      }
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-fail') return { success: true, run: { ...styleSnapshot, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const styleWorkflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: styleSnapshot,
      executionOwner,
    })
    const styleRunId = await useWorkflowStore.getState().startWorkflow(styleWorkflow, false)
    const styleEnded = useWorkflowStore.getState().history.find(item => item.id === styleRunId)
    expect(skillFreezeMocks.freeze).not.toHaveBeenCalled()
    expect(styleEnded?.id).toBe(styleRunId)
    expect(styleEnded?.status).toBe('failed')
    expect(styleEnded?.steps[0]?.status).toBe('failed')
    expect(commandMocks.styleContext?.runId).toBe(styleRunId)
    expect(commandMocks.styleContext?.writingSkills).toEqual({})
    expect(ipcMocks.invoke).toHaveBeenCalledWith(
      session,
      'db:import-run-fail',
      styleSnapshot.id,
      'style',
      { code: 'IMPORT_RUN_FAILED' },
      execution,
      session.projectPath,
    )

    const knowledgeSnapshot = run({
      id: 'knowledge-only-run',
      referenceIsolated: true,
      skipKnowledge: false,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: true,
      stage: 'knowledge',
      status: 'running',
    })
    let knowledgeState = knowledgeSnapshot
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return knowledgeState
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: knowledgeState, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-list-chapters') {
        return (args[1] as number) === 0
          ? [{ number: 1, title: '第一章', content: '正文', contentFingerprint: 'a'.repeat(64), contentSize: 6 }]
          : []
      }
      if (channel === 'kb:import-reference-text') return { success: true, docId: 'doc-1', idempotent: false }
      if (channel === 'db:import-run-complete-batch') {
        knowledgeState = { ...knowledgeState, completedBatches: { knowledge: ['1-1'] } }
        return { success: true, cancelApplied: false, run: knowledgeState }
      }
      if (channel === 'db:import-run-advance-stage') {
        knowledgeState = { ...knowledgeState, stage: 'refresh' }
        return { success: true, run: knowledgeState }
      }
      if (channel === 'db:import-run-complete') {
        knowledgeState = { ...knowledgeState, stage: 'completed', status: 'completed' }
        return { success: true, run: knowledgeState }
      }
      if (channel === 'db:character-roster-read') return { status: 'ready', characters: [] }
      if (channel === 'db:character-list') return []
      if (channel === 'db:draft-list-all') return []
      throw new Error(`Unexpected channel ${channel}`)
    })
    const knowledgeWorkflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: knowledgeSnapshot,
      executionOwner,
    })
    const knowledgeRunId = await useWorkflowStore.getState().startWorkflow(knowledgeWorkflow, false)
    const knowledgeEnded = useWorkflowStore.getState().history.find(item => item.id === knowledgeRunId)
    expect(skillFreezeMocks.freeze).not.toHaveBeenCalled()
    expect(knowledgeEnded?.status).toBe('completed')

    const blueprintSnapshot = run({
      id: 'blueprint-run',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'prepared',
      status: 'ready',
    })
    const blueprintWorkflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: blueprintSnapshot,
      executionOwner,
    })
    const blueprintRunId = await useWorkflowStore.getState().startWorkflow(blueprintWorkflow, false)
    const blueprintEnded = useWorkflowStore.getState().history.find(item => item.id === blueprintRunId)
    expect(skillFreezeMocks.freeze).toHaveBeenCalledWith(session, 'zh-CN', ['planning'])
    expect(blueprintEnded?.id).toBe(blueprintRunId)
    expect(blueprintEnded?.status).toBe('failed')
    expect(shownFailure(blueprintEnded!)).toBe('写作 Skill 快照加载失败，工作流未启动')
    expect(blueprintEnded?.steps.every(step => step.status === 'pending')).toBe(true)
  })

  it('rejects an oversized chapter on page 2 up front during blueprint planning before page 1 batches execute', async () => {
    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER - 1 }
    const snapshot = run({
      id: 'oversized-blueprint-run',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'running',
      totalChapters: 101,
    })
    const oversizedBody = '超长章节正文内容'.repeat(30_000)
    const page1 = Array.from({ length: 100 }, (_, index) => ({
      number: index + 1,
      title: `第${index + 1}章`,
      content: `第${index + 1}章正文`,
      contentFingerprint: String(index + 1).padStart(64, '0'),
      contentSize: 18,
    }))
    const page2 = [
      { number: 101, title: '第101章', content: oversizedBody, contentFingerprint: 'f'.repeat(64), contentSize: oversizedBody.length * 3 },
    ]
    const effectPrepareCalls: unknown[] = []
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: snapshot, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-list-chapters') {
        const after = args[1] as number
        if (after === 0) return page1
        if (after === 100) return page2
        return []
      }
      if (channel === 'db:import-run-effect-receipt-prepare') {
        effectPrepareCalls.push(args)
        return { success: true, receipt: {} }
      }
      if (channel === 'db:import-run-fail') return { success: true, run: { ...snapshot, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })

    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: snapshot,
      executionOwner,
    })
    const runId = await useWorkflowStore.getState().startWorkflow(workflow, false)
    const ended = useWorkflowStore.getState().history.find(item => item.id === runId)

    expect(ended?.status).toBe('failed')
    expect(shownFailure(ended!)).toContain('第 101 章超模型上限')
    expect(effectPrepareCalls).toHaveLength(0)
    expect(ipcMocks.invoke.mock.calls.some(call => call[1] === 'db:import-run-effect-receipt-get')).toBe(false)
  })

  it('uses live routed planning model and full budget inputs (project core, saved blueprints, planned prior reserve, planning skill) during outer blueprint slot planning', async () => {
    const model128k: ModelProfile = {
      id: 'model-128k-stale',
      name: 'Stale 128K',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'model-128k',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.com/v1',
      temperature: 0.7,
      maxTokens: 4096,
      purposes: ['generation'],
      capabilities: { contextWindowTokens: 131_072, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
    }
    const model16k: ModelProfile = {
      ...model128k,
      id: 'model-16k-live',
      name: 'Live 16K',
      modelName: 'model-16k',
      capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
    }
    useLLMStore.setState({
      models: [model128k, model16k],
      defaultModelId: model128k.id,
      stageModelIds: { planning: model16k.id },
    })

    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER - 1 }
    const snapshot = run({
      id: 'budget-parity-run',
      purpose: 'author-manuscript',
      authorInference: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'running',
      totalChapters: 8,
      manifestChapterCount: 8,
      authorityFingerprint: 'c'.repeat(64),
    })
    const chapterBody = '章节正文内容。'.repeat(320)
    const chapters = Array.from({ length: 8 }, (_, index) => ({
      number: index + 1,
      title: `第${index + 1}章`,
      content: chapterBody,
      contentFingerprint: String(index + 1).padStart(64, '0'),
      contentSize: Buffer.byteLength(chapterBody, 'utf8'),
    }))
    const heavyCore = {
      projectName: '预算对齐书',
      writingLanguage: 'zh-CN',
      creativeStrategy: 'auto',
      narrativeThreadDormantChapterThreshold: 5,
      genre: '悬疑',
      subGenre: '',
      targetAudience: '',
      totalChapters: 8,
      wordsPerChapter: 2000,
      plotStructure: 'three_act',
      narrativePov: 'third_limited',
      writingStyle: '',
      referenceWorks: '',
      globalGuidance: '',
      goldenFinger: '',
      coreOutline: '全书大纲与设定细节。'.repeat(320),
      worldSetting: '',
      protagonistProfile: '',
      premise: '',
      worldbuilding: '',
      charactersArch: '',
      synopsis: '',
      characterStates: '',
    }
    const savedPriorBlueprints = [1, 2, 3, 4, 5].map(number => ({
      chapterNumber: number,
      title: `已存第${number}章`,
      keyEvents: '前导蓝图核心剧情与伏笔。'.repeat(20),
      purpose: `目标${number}`,
      endState: `结尾${number}`,
    }))
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: snapshot, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:project-core-get') return heavyCore
      if (channel === 'db:blueprint-get-all') return savedPriorBlueprints
      if (channel === 'db:import-run-list-chapters') {
        const after = args[1] as number
        return chapters.filter(chapter => chapter.number > after)
      }
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-fail') return { success: true, run: { ...snapshot, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })

    const planningSkill = '规划技巧细则。'.repeat(320)
    const wfContext: WorkflowContext = {
      ...context(),
      generationModelId: model128k.id,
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
    }
    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: snapshot,
      executionOwner,
      authorChapterNumbers: chapters.map(chapter => chapter.number),
    })
    const blueprintStep = workflow.steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!

    await expect(blueprintStep.executor({} as never, wfContext, callbacks))
      .rejects.toThrow('stop-after-blueprint-prompt-context')

    expect(commandMocks.blueprintContext?.data.chapters).toHaveLength(1)
    expect((commandMocks.blueprintContext?.data.chapters as Array<{ number: number }>)[0]?.number).toBe(6)
    expect(commandMocks.blueprintContext?.data.importGenerationSlot).toMatchObject({
      runId: snapshot.id,
      stage: 'blueprints',
      batchId: '6-6-00000000',
    })
  })

  it('rejects a later chapter up front during outer preflight when reference-isolated committed global receipt plus planned priors exceed model window without reading book core or book blueprints', async () => {
    const model16k: ModelProfile = {
      id: 'model-16k-iso',
      name: 'Iso 16K',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'model-16k',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.com/v1',
      temperature: 0.7,
      maxTokens: 4096,
      purposes: ['generation'],
      capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
    }
    useLLMStore.setState({
      models: [model16k],
      defaultModelId: model16k.id,
      stageModelIds: { planning: model16k.id },
    })

    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER - 1 }
    const snapshot = run({
      id: 'iso-global-oversized-run',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: false,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'running',
      completedBatches: { global: ['done'] },
      totalChapters: 6,
      manifestChapterCount: 6,
    })
    const chapters = Array.from({ length: 6 }, (_, index) => {
      const body = index === 5 ? '第六章正文。'.repeat(260) : '短章正文。'.repeat(20)
      return {
        number: index + 1,
        title: `第${index + 1}章`,
        content: body,
        contentFingerprint: String(index + 1).padStart(64, '0'),
        contentSize: Buffer.byteLength(body, 'utf8'),
      }
    })
    const globalReceipt: ImportRunEffectReceipt = {
      schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
      runId: snapshot.id,
      effectNamespace: snapshot.effectNamespace,
      effectKey: 'global-facts',
      stage: 'global',
      batchId: 'done',
      kind: 'project-global-facts',
      payloadHash: 'a'.repeat(64),
      state: 'committed',
      payload: {},
      effectReceipt: {
        mode: 'reference-isolated',
        core: {
          genre: '悬疑',
          subGenre: '',
          targetAudience: '',
          totalChapters: 6,
          wordsPerChapter: 2000,
          plotStructure: 'three_act',
          narrativePov: 'third_limited',
          goldenFinger: '',
          globalGuidance: '',
          coreOutline: '超长参考书核心设定。'.repeat(1000),
          worldSetting: '',
          protagonistProfile: '',
          premise: '',
          worldbuilding: '',
          synopsis: '',
        },
        characterEntries: [],
      },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    }
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: snapshot, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-effect-receipt-get' && args[1] === 'global') return globalReceipt
      if (channel === 'db:import-run-list-chapters') {
        const after = args[1] as number
        return chapters.filter(chapter => chapter.number > after)
      }
      if (channel === 'db:import-run-fail') return { success: true, run: { ...snapshot, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })

    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: snapshot,
      executionOwner,
    })
    const blueprintStep = workflow.steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!

    await expect(blueprintStep.executor({} as never, context(), callbacks))
      .rejects.toThrow(/第 6 章超模型上限/u)
    expect(commandMocks.blueprintContext).toBeUndefined()
    expect(ipcMocks.invoke.mock.calls.some(call => call[1] === 'db:project-core-get')).toBe(false)
    expect(ipcMocks.invoke.mock.calls.some(call => call[1] === 'db:blueprint-get-all')).toBe(false)
  })

  it('backfills parent committed blueprints and full ancestor-chain global receipt for reference base_run_id continuation runs without reading book blueprints', async () => {
    const model16k: ModelProfile = {
      id: 'model-16k-chain',
      name: 'Chain 16K',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'model-16k',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.com/v1',
      temperature: 0.7,
      maxTokens: 16_384,
      purposes: ['generation'],
      capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 16_384, reasoning: false, structuredOutput: true, usage: true },
    }
    useLLMStore.setState({
      models: [model16k],
      defaultModelId: model16k.id,
      stageModelIds: { planning: model16k.id },
    })

    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER - 1 }
    const grandparent = run({
      id: 'ref-chain-gp',
      rootRunId: 'ref-chain-gp',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: false,
      skipBlueprints: false,
      stage: 'completed',
      status: 'completed',
      completedBatches: { global: ['done'] },
      totalChapters: 45,
      manifestChapterCount: 45,
    })
    const parent = run({
      id: 'ref-chain-parent',
      baseRunId: grandparent.id,
      rootRunId: grandparent.id,
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'completed',
      status: 'completed',
      completedBatches: {},
      totalChapters: 5,
      manifestChapterCount: 50,
    })
    const child = run({
      id: 'ref-chain-child',
      baseRunId: parent.id,
      rootRunId: grandparent.id,
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'running',
      completedBatches: {},
      totalChapters: 3,
      manifestChapterCount: 53,
    })

    const chapterBody = '续导子运行章节正文。'.repeat(300)
    const childChapters = [51, 52, 53].map(number => ({
      number,
      title: `第${number}章`,
      content: chapterBody,
      contentFingerprint: String(number).padStart(64, '0'),
      contentSize: Buffer.byteLength(chapterBody, 'utf8'),
    }))
    const gpGlobalReceipt: ImportRunEffectReceipt = {
      schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
      runId: grandparent.id,
      effectNamespace: grandparent.effectNamespace,
      effectKey: 'global-facts',
      stage: 'global',
      batchId: 'done',
      kind: 'project-global-facts',
      payloadHash: 'a'.repeat(64),
      state: 'committed',
      payload: {},
      effectReceipt: {
        mode: 'reference-isolated',
        core: {
          genre: '悬疑',
          subGenre: '',
          targetAudience: '',
          totalChapters: 53,
          wordsPerChapter: 2000,
          plotStructure: 'three_act',
          narrativePov: 'third_limited',
          goldenFinger: '',
          globalGuidance: '',
          coreOutline: '三跳祖先全局核心设定细节。'.repeat(360),
          worldSetting: '',
          protagonistProfile: '',
          premise: '',
          worldbuilding: '',
          synopsis: '',
        },
        characterEntries: [],
      },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    }
    const parentBlueprintReceipts: ImportRunEffectReceipt[] = [
      {
        schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
        runId: parent.id,
        effectNamespace: parent.effectNamespace,
        effectKey: 'blueprints:46-48',
        stage: 'blueprints',
        batchId: '46-48-46464646.47474747.48484848',
        kind: 'chapter-blueprint-range',
        payloadHash: 'b'.repeat(64),
        state: 'committed',
        payload: {},
        effectReceipt: {
          mode: 'reference-isolated',
          startChapter: 46,
          endChapter: 48,
          blueprints: [46, 47, 48].map(chapterNumber => ({
            chapterNumber,
            title: `父运行第${chapterNumber}章`,
            role: 'setup',
            purpose: `目标${chapterNumber}`,
            keyEvents: '父运行已提交前导蓝图核心事件与伏笔。'.repeat(28),
            characters: ['林岚'],
            relationshipHints: [],
            suspenseHook: '悬念',
            userGuidance: '',
            notes: '',
            notesUpdatedAt: '',
          })),
        },
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
      },
      {
        schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
        runId: parent.id,
        effectNamespace: parent.effectNamespace,
        effectKey: 'blueprints:49-50',
        stage: 'blueprints',
        batchId: '49-50-49494949.50505050',
        kind: 'chapter-blueprint-range',
        payloadHash: 'c'.repeat(64),
        state: 'committed',
        payload: {},
        effectReceipt: {
          mode: 'reference-isolated',
          startChapter: 49,
          endChapter: 50,
          blueprints: [49, 50].map(chapterNumber => ({
            chapterNumber,
            title: `父运行第${chapterNumber}章`,
            role: 'setup',
            purpose: `目标${chapterNumber}`,
            keyEvents: '父运行已提交前导蓝图核心事件与伏笔。'.repeat(28),
            characters: ['林岚'],
            relationshipHints: [],
            suspenseHook: '悬念',
            userGuidance: '',
            notes: '',
            notesUpdatedAt: '',
          })),
        },
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
      },
    ]

    const listedReceiptRunIds: string[] = []
    const globalReceiptRunIds: string[] = []
    const runsById = new Map([
      [grandparent.id, grandparent],
      [parent.id, parent],
      [child.id, child],
    ])
    let includeParentBlueprints = false
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return runsById.get(args[0] as string) ?? null
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: child, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-list-effect-receipts') {
        const targetRunId = args[0] as string
        listedReceiptRunIds.push(targetRunId)
        if (targetRunId === parent.id && includeParentBlueprints) return parentBlueprintReceipts
        if (targetRunId === grandparent.id) return [gpGlobalReceipt]
        return []
      }
      if (channel === 'db:import-run-effect-receipt-get') {
        const [targetRunId, targetStage] = args as [string, string]
        if (targetStage === 'global') globalReceiptRunIds.push(targetRunId)
        if (targetRunId === grandparent.id && targetStage === 'global') return gpGlobalReceipt
        return null
      }
      if (channel === 'db:import-run-list-chapters') {
        const after = args[1] as number
        return childChapters.filter(chapter => chapter.number > after)
      }
      if (channel === 'db:import-run-fail') return { success: true, run: { ...child, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })

    const resetCapturedContext = () => {
      commandMocks.blueprintContext = undefined
    }
    const readCapturedChapters = () => commandMocks.blueprintContext?.data.chapters as Array<{ number: number }> | undefined

    const workflowWithoutPrior = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: child,
      executionOwner,
    })
    const stepWithoutPrior = workflowWithoutPrior.steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!
    await expect(stepWithoutPrior.executor({} as never, context(), callbacks))
      .rejects.toThrow('stop-after-blueprint-prompt-context')
    expect(readCapturedChapters()?.map(item => item.number)).toEqual([51, 52])

    resetCapturedContext()
    listedReceiptRunIds.length = 0
    globalReceiptRunIds.length = 0
    includeParentBlueprints = true
    const workflowWithPrior = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: child,
      executionOwner,
    })
    const stepWithPrior = workflowWithPrior.steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!
    await expect(stepWithPrior.executor({} as never, context(), callbacks))
      .rejects.toThrow('stop-after-blueprint-prompt-context')

    expect(listedReceiptRunIds).toEqual([parent.id])
    expect(globalReceiptRunIds).toEqual([grandparent.id])
    expect(readCapturedChapters()?.map(item => item.number)).toEqual([51])
    expect(ipcMocks.invoke.mock.calls.some(call => call[1] === 'db:blueprint-get-all')).toBe(false)
    expect(ipcMocks.invoke.mock.calls.some(call => call[1] === 'db:project-core-get')).toBe(false)
  })

  it('releases the execution lease via db:import-run-fail when loading blueprint planning budget throws', async () => {
    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER - 1 }
    const snapshot = run({
      id: 'budget-load-fail-run',
      purpose: 'author-manuscript',
      authorInference: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'running',
      totalChapters: 2,
      manifestChapterCount: 2,
      authorityFingerprint: 'd'.repeat(64),
    })
    const chapters = [1, 2].map(number => ({
      number,
      title: `第${number}章`,
      content: '正常章节正文。',
      contentFingerprint: String(number).padStart(64, '0'),
      contentSize: 21,
    }))
    let leaseActive = false
    const failCalls: unknown[][] = []
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-start-resume') {
        leaseActive = true
        return { success: true, start: { run: snapshot, execution } }
      }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:blueprint-get-all') return []
      if (channel === 'db:import-run-list-chapters') {
        const after = args[1] as number
        return chapters.filter(chapter => chapter.number > after)
      }
      if (channel === 'db:project-core-get') throw new Error('core-read-io-error')
      if (channel === 'db:import-run-fail') {
        leaseActive = false
        failCalls.push(args)
        return { success: true, run: { ...snapshot, status: 'failed' } }
      }
      throw new Error(`Unexpected channel ${channel}`)
    })

    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: snapshot,
      executionOwner,
      authorChapterNumbers: [1, 2],
    })
    const blueprintStep = workflow.steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!

    await expect(blueprintStep.executor({} as never, context(), callbacks))
      .rejects.toThrow('core-read-io-error')
    expect(leaseActive).toBe(false)
    expect(failCalls).toHaveLength(1)
    expect(failCalls[0]?.[0]).toBe(snapshot.id)
    expect(failCalls[0]?.[1]).toBe('blueprints')
    expect(commandMocks.blueprintContext).toBeUndefined()
  })

  it('excludes chapters skipped by blueprintChapterFilter and existing blank book blueprints from planned prior-summary byte reservations', async () => {
    const model16k: ModelProfile = {
      id: 'model-16k-tight',
      name: 'Tight 16K',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'model-16k',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.com/v1',
      temperature: 0.7,
      maxTokens: 4096,
      purposes: ['generation'],
      capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
    }
    useLLMStore.setState({
      models: [model16k],
      defaultModelId: model16k.id,
      stageModelIds: { planning: model16k.id },
    })

    const tightChapter6Body = '紧贴窗口上限的正文。'.repeat(1100)
    const chapters = Array.from({ length: 6 }, (_, index) => {
      const content = index === 5 ? tightChapter6Body : '前五章短正文。'
      return {
        number: index + 1,
        title: `第${index + 1}章`,
        content,
        contentFingerprint: String(index + 1).padStart(64, '0'),
        contentSize: Buffer.byteLength(content, 'utf8'),
      }
    })
    const compactCore = {
      projectName: '紧凑书',
      writingLanguage: 'zh-CN',
      creativeStrategy: 'auto',
      narrativeThreadDormantChapterThreshold: 5,
      genre: '悬疑',
      subGenre: '',
      targetAudience: '',
      totalChapters: 6,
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
    }

    const negativeControl = run({
      id: 'negative-control-unskipped-run',
      purpose: 'reference',
      referenceIsolated: false,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'running',
      totalChapters: 6,
      manifestChapterCount: 6,
    })
    const negativeExec = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER - 1 }
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return negativeControl
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: negativeControl, execution: negativeExec } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution: negativeExec }
      if (channel === 'db:project-core-get') return compactCore
      if (channel === 'db:blueprint-get-all') return []
      if (channel === 'db:import-run-list-chapters') {
        const after = args[1] as number
        return chapters.filter(chapter => chapter.number > after)
      }
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-fail') return { success: true, run: { ...negativeControl, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const negativeStep = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: negativeControl,
      executionOwner,
    }).steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!
    await expect(negativeStep.executor({} as never, context(), callbacks))
      .rejects.toThrow(/第 6 章超模型上限/u)

    const scenarios: Array<{
      label: string
      snapshot: ImportRunSnapshot
      existingBookBlueprints: Array<{ chapterNumber: number; title: string; keyEvents: string; purpose: string; endState: string }>
      authorChapterNumbers?: number[]
    }> = [
      {
        label: 'non-isolated reference skipping existing book chapters 1-5',
        snapshot: run({
          id: 'ref-skip-existing-run',
          purpose: 'reference',
          referenceIsolated: false,
          skipKnowledge: true,
          skipStyle: true,
          skipGlobal: true,
          skipBlueprints: false,
          stage: 'blueprints',
          status: 'running',
          totalChapters: 6,
          manifestChapterCount: 6,
        }),
        existingBookBlueprints: [1, 2, 3, 4, 5].map(number => ({
          chapterNumber: number,
          title: `本书第${number}章`,
          keyEvents: '本书已有剧情摘要不应被参考书预留。',
          purpose: '目标',
          endState: '结尾',
        })),
      },
      {
        label: 'author manuscript skipping existing blank-summary book chapters 1-5',
        snapshot: run({
          id: 'author-blank-existing-run',
          purpose: 'author-manuscript',
          authorInference: true,
          skipStyle: true,
          skipGlobal: true,
          skipBlueprints: false,
          stage: 'blueprints',
          status: 'running',
          totalChapters: 6,
          manifestChapterCount: 6,
          authorityFingerprint: 'e'.repeat(64),
        }),
        existingBookBlueprints: [1, 2, 3, 4, 5].map(number => ({
          chapterNumber: number,
          title: `空摘要第${number}章`,
          keyEvents: '',
          purpose: '',
          endState: '',
        })),
        authorChapterNumbers: [1, 2, 3, 4, 5, 6],
      },
    ]

    const resetCapturedContext = () => {
      commandMocks.blueprintContext = undefined
    }
    const readCapturedChapters = () => commandMocks.blueprintContext?.data.chapters as Array<{ number: number }> | undefined

    for (const scenario of scenarios) {
      resetCapturedContext()
      const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER - 1 }
      ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
        if (channel === 'db:import-run-get') return scenario.snapshot
        if (channel === 'db:import-run-start-resume') return { success: true, start: { run: scenario.snapshot, execution } }
        if (channel === 'db:import-run-renew-execution') return { success: true, execution }
        if (channel === 'db:project-core-get') return compactCore
        if (channel === 'db:blueprint-get-all') return scenario.existingBookBlueprints
        if (channel === 'db:import-run-list-chapters') {
          const after = args[1] as number
          return chapters.filter(chapter => chapter.number > after)
        }
        if (channel === 'db:import-run-effect-receipt-get') return null
        if (channel === 'db:import-run-fail') return { success: true, run: { ...scenario.snapshot, status: 'failed' } }
        throw new Error(`Unexpected channel ${channel}`)
      })

      const workflow = createImportWorkflow({
        projectPath: session.projectPath,
        projectSession: session,
        run: scenario.snapshot,
        executionOwner,
        ...(scenario.authorChapterNumbers ? { authorChapterNumbers: scenario.authorChapterNumbers } : {}),
      })
      const blueprintStep = workflow.steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!

      await expect(blueprintStep.executor({} as never, context(), callbacks), scenario.label)
        .rejects.toThrow('stop-after-blueprint-prompt-context')

      const capturedChapters = readCapturedChapters()
      expect(capturedChapters, scenario.label).toHaveLength(1)
      expect(capturedChapters?.[0]?.number, scenario.label).toBe(6)
    }
  })

  it('early-stops at chapter 101 across pages with zero ancestor receipt IPC calls when 1-100 are already replayed on an isolated run', async () => {
    const model16k: ModelProfile = {
      id: 'model-16k-page2',
      name: 'Page2 16K',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'model-16k',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.com/v1',
      temperature: 0.7,
      maxTokens: 4096,
      purposes: ['generation'],
      capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
    }
    useLLMStore.setState({
      models: [model16k],
      defaultModelId: model16k.id,
      stageModelIds: { planning: model16k.id },
    })

    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER - 1 }
    const chapterBody = '百章续跑正文内容。'.repeat(320)
    const allChapters = Array.from({ length: 102 }, (_, index) => ({
      number: index + 1,
      title: `第${index + 1}章`,
      content: chapterBody,
      contentFingerprint: String(index + 1).padStart(64, '0'),
      contentSize: Buffer.byteLength(chapterBody, 'utf8'),
    }))
    const checkpoint1To100 = createImportRunChapterBatchCheckpointId(allChapters.slice(0, 100))
    const isolatedGrandparent = run({
      id: 'page2-isolated-gp',
      rootRunId: 'page2-isolated-gp',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: false,
      skipBlueprints: false,
      stage: 'completed',
      status: 'completed',
      completedBatches: { global: ['done'] },
      totalChapters: 10,
      manifestChapterCount: 10,
    })
    const legacyNonIsolatedAncestor = run({
      id: 'page2-legacy-ancestor',
      baseRunId: isolatedGrandparent.id,
      rootRunId: isolatedGrandparent.id,
      purpose: 'reference',
      referenceIsolated: false,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: false,
      skipBlueprints: false,
      stage: 'completed',
      status: 'completed',
      completedBatches: { global: ['done'] },
      totalChapters: 10,
      manifestChapterCount: 20,
    })
    const child = run({
      id: 'page2-isolated-child',
      baseRunId: legacyNonIsolatedAncestor.id,
      rootRunId: isolatedGrandparent.id,
      effectNamespace: 'import:reference:page2-isolated-child',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'running',
      completedBatches: { blueprints: [checkpoint1To100] },
      totalChapters: 102,
      manifestChapterCount: 122,
    })
    const replayedReceipt: ImportRunEffectReceipt = {
      schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
      runId: child.id,
      effectNamespace: child.effectNamespace,
      effectKey: `blueprints:${checkpoint1To100}`,
      stage: 'blueprints',
      batchId: checkpoint1To100,
      kind: 'chapter-blueprint-range',
      payloadHash: 'a'.repeat(64),
      state: 'committed',
      payload: {},
      effectReceipt: {
        mode: 'reference-isolated',
        startChapter: 1,
        endChapter: 100,
        blueprints: [96, 97, 98, 99, 100].map(chapterNumber => ({
          chapterNumber,
          title: `已提交第${chapterNumber}章`,
          role: 'setup',
          purpose: `目标${chapterNumber}`,
          keyEvents: '百章已提交前导蓝图核心事件与伏笔。'.repeat(28),
          characters: ['林岚'],
          relationshipHints: [],
          suspenseHook: '悬念',
          userGuidance: '',
          notes: '',
          notesUpdatedAt: '',
        })),
      },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    }
    const gpGlobalReceipt: ImportRunEffectReceipt = {
      schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
      runId: isolatedGrandparent.id,
      effectNamespace: isolatedGrandparent.effectNamespace,
      effectKey: 'global-facts',
      stage: 'global',
      batchId: 'done',
      kind: 'project-global-facts',
      payloadHash: 'b'.repeat(64),
      state: 'committed',
      payload: {},
      effectReceipt: {
        mode: 'reference-isolated',
        core: {
          genre: '悬疑',
          subGenre: '',
          targetAudience: '',
          totalChapters: 122,
          wordsPerChapter: 2000,
          plotStructure: 'three_act',
          narrativePov: 'third_limited',
          goldenFinger: '',
          globalGuidance: '',
          coreOutline: '祖先隔离全局核心设定。'.repeat(300),
          worldSetting: '',
          protagonistProfile: '',
          premise: '',
          worldbuilding: '',
          synopsis: '',
        },
        characterEntries: [],
      },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    }

    const runsById = new Map([
      [isolatedGrandparent.id, isolatedGrandparent],
      [legacyNonIsolatedAncestor.id, legacyNonIsolatedAncestor],
      [child.id, child],
    ])
    const listedReceiptRunIds: string[] = []
    const globalReceiptRunIds: string[] = []
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return runsById.get(args[0] as string) ?? null
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: child, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-effect-receipt-get') {
        const [targetRunId, targetStage, targetBatchId] = args as [string, string, string]
        if (targetStage === 'global') globalReceiptRunIds.push(targetRunId)
        if (targetRunId === child.id && targetStage === 'blueprints' && targetBatchId === checkpoint1To100) return replayedReceipt
        if (targetRunId === isolatedGrandparent.id && targetStage === 'global') return gpGlobalReceipt
        return null
      }
      if (channel === 'db:import-run-effect-receipt-commit') {
        return { success: true, result: { receipt: replayedReceipt, run: child } }
      }
      if (channel === 'db:import-run-list-effect-receipts') {
        listedReceiptRunIds.push(args[0] as string)
        throw new Error("Error invoking remote method 'db:import-run-list-effect-receipts': Error: IMPORT_RUN_RECEIPT_CORRUPT")
      }
      if (channel === 'db:import-run-list-chapters') {
        const [, after, limit] = args as [string, number, number]
        return allChapters.filter(chapter => chapter.number > after).slice(0, limit)
      }
      if (channel === 'db:import-run-fail') return { success: true, run: { ...child, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })

    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: child,
      executionOwner,
    })
    const blueprintStep = workflow.steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!

    await expect(blueprintStep.executor({} as never, context(), callbacks))
      .rejects.toThrow('stop-after-blueprint-prompt-context')

    expect(listedReceiptRunIds).toEqual([])
    expect(globalReceiptRunIds).toEqual([isolatedGrandparent.id])
    expect((commandMocks.blueprintContext?.data.chapters as Array<{ number: number }>).map(item => item.number)).toEqual([101])
    expect(ipcMocks.invoke.mock.calls.some(call => call[1] === 'db:blueprint-get-all')).toBe(false)
  })

  it('tolerates IMPORT_RUN_RECEIPT_CORRUPT from a cleared legacy non-isolated ancestor and reserves conservative prior slots without reading book blueprints', async () => {
    const model16k: ModelProfile = {
      id: 'model-16k-corrupt-ancestor',
      name: 'CorruptAncestor 16K',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'model-16k',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.com/v1',
      temperature: 0.7,
      maxTokens: 16_384,
      purposes: ['generation'],
      capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 16_384, reasoning: false, structuredOutput: true, usage: true },
    }
    useLLMStore.setState({
      models: [model16k],
      defaultModelId: model16k.id,
      stageModelIds: { planning: model16k.id },
    })

    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER - 1 }
    const tightBody = '单批紧贴上限正文。'.repeat(570)
    const compactCore = {
      projectName: '本书',
      writingLanguage: 'zh-CN',
      creativeStrategy: 'auto',
      narrativeThreadDormantChapterThreshold: 5,
      genre: '悬疑',
      subGenre: '',
      targetAudience: '',
      totalChapters: 20,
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
    }
    const legacyClearedAncestor = run({
      id: 'legacy-cleared-ancestor',
      rootRunId: 'legacy-cleared-ancestor',
      purpose: 'reference',
      referenceIsolated: false,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: false,
      skipBlueprints: false,
      stage: 'completed',
      status: 'completed',
      completedBatches: { global: ['done'] },
      totalChapters: 100,
      manifestChapterCount: 100,
    })

    const isolatedChild = run({
      id: 'isolated-child-after-cleared-legacy',
      baseRunId: legacyClearedAncestor.id,
      rootRunId: legacyClearedAncestor.id,
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'running',
      completedBatches: {},
      totalChapters: 2,
      manifestChapterCount: 102,
    })
    const isolatedChapters = [101, 102].map(number => ({
      number,
      title: `第${number}章`,
      content: tightBody,
      contentFingerprint: String(number).padStart(64, '0'),
      contentSize: Buffer.byteLength(tightBody, 'utf8'),
    }))
    const nonIsolatedChild = run({
      id: 'non-isolated-child-after-cleared-legacy',
      baseRunId: legacyClearedAncestor.id,
      rootRunId: legacyClearedAncestor.id,
      purpose: 'reference',
      referenceIsolated: false,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'running',
      completedBatches: {},
      totalChapters: 2,
      manifestChapterCount: 7,
    })
    const nonIsolatedChapters = [6, 7].map(number => ({
      number,
      title: `第${number}章`,
      content: tightBody,
      contentFingerprint: String(number).padStart(64, '0'),
      contentSize: Buffer.byteLength(tightBody, 'utf8'),
    }))

    const cases = [
      {
        label: 'baseline healthy empty ancestor packs [101, 102] together without conservative prior reservation',
        snapshot: isolatedChild,
        chapters: isolatedChapters,
        expectedFirstBatch: [101, 102],
        expectBookBlueprintRead: false,
        corruptError: undefined as Error | undefined,
      },
      {
        label: 'isolated reference >100 continuation after cleared legacy ancestor',
        snapshot: isolatedChild,
        chapters: isolatedChapters,
        expectedFirstBatch: [101],
        expectBookBlueprintRead: false,
        corruptError: new Error("Error invoking remote method 'db:import-run-list-effect-receipts': Error: IMPORT_RUN_RECEIPT_CORRUPT"),
      },
      {
        label: 'non-isolated reference ch 6 continuation after cleared legacy ancestor',
        snapshot: nonIsolatedChild,
        chapters: nonIsolatedChapters,
        expectedFirstBatch: [6],
        expectBookBlueprintRead: true,
        corruptError: new Error('IMPORT_RUN_RECEIPT_CORRUPT'),
      },
    ]

    const resetCapturedContext = () => {
      commandMocks.blueprintContext = undefined
    }
    const readCapturedChapters = () => commandMocks.blueprintContext?.data.chapters as Array<{ number: number }> | undefined

    for (const testCase of cases) {
      resetCapturedContext()
      ipcMocks.invoke.mockClear()
      const runsById = new Map([
        [legacyClearedAncestor.id, legacyClearedAncestor],
        [testCase.snapshot.id, testCase.snapshot],
      ])
      ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
        if (channel === 'db:import-run-get') return runsById.get(args[0] as string) ?? null
        if (channel === 'db:import-run-start-resume') return { success: true, start: { run: testCase.snapshot, execution } }
        if (channel === 'db:import-run-renew-execution') return { success: true, execution }
        if (channel === 'db:project-core-get') return compactCore
        if (channel === 'db:blueprint-get-all') return []
        if (channel === 'db:import-run-effect-receipt-get') {
          expect(args[0]).not.toBe(legacyClearedAncestor.id)
          return null
        }
        if (channel === 'db:import-run-list-effect-receipts') {
          if (testCase.corruptError) throw testCase.corruptError
          return []
        }
        if (channel === 'db:import-run-list-chapters') {
          const [, after, limit] = args as [string, number, number]
          return testCase.chapters.filter(chapter => chapter.number > after).slice(0, limit)
        }
        if (channel === 'db:import-run-fail') return { success: true, run: { ...testCase.snapshot, status: 'failed' } }
        throw new Error(`Unexpected channel ${channel}`)
      })

      const workflow = createImportWorkflow({
        projectPath: session.projectPath,
        projectSession: session,
        run: testCase.snapshot,
        executionOwner,
      })
      const blueprintStep = workflow.steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!

      await expect(blueprintStep.executor({} as never, context(), callbacks), testCase.label)
        .rejects.toThrow('stop-after-blueprint-prompt-context')

      expect(
        readCapturedChapters()?.map(item => item.number),
        testCase.label,
      ).toEqual(testCase.expectedFirstBatch)
      expect(
        ipcMocks.invoke.mock.calls.some(call => call[1] === 'db:blueprint-get-all'),
        testCase.label,
      ).toBe(testCase.expectBookBlueprintRead)
    }

    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') {
        return args[0] === legacyClearedAncestor.id ? legacyClearedAncestor : isolatedChild
      }
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: isolatedChild, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-list-effect-receipts') throw new Error('PROJECT_SESSION_STALE')
      if (channel === 'db:import-run-list-chapters') {
        const [, after, limit] = args as [string, number, number]
        return isolatedChapters.filter(chapter => chapter.number > after).slice(0, limit)
      }
      if (channel === 'db:import-run-fail') return { success: true, run: { ...isolatedChild, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const staleSessionStep = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: isolatedChild,
      executionOwner,
    }).steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!
    await expect(staleSessionStep.executor({} as never, context(), callbacks))
      .rejects.toThrow('PROJECT_SESSION_STALE')

    const isolatedCorruptAncestor = run({
      id: 'isolated-corrupt-ancestor',
      rootRunId: 'isolated-corrupt-ancestor',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'completed',
      status: 'completed',
      completedBatches: {},
      totalChapters: 5,
      manifestChapterCount: 5,
    })
    const failClosedChild = run({
      id: 'fail-closed-child',
      baseRunId: isolatedCorruptAncestor.id,
      rootRunId: isolatedCorruptAncestor.id,
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'running',
      completedBatches: {},
      totalChapters: 1,
      manifestChapterCount: 6,
    })
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') {
        return args[0] === isolatedCorruptAncestor.id ? isolatedCorruptAncestor : failClosedChild
      }
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: failClosedChild, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-list-effect-receipts') throw new Error('IMPORT_RUN_RECEIPT_CORRUPT')
      if (channel === 'db:import-run-list-chapters') {
        const [, after, limit] = args as [string, number, number]
        return nonIsolatedChapters.filter(chapter => chapter.number > after).slice(0, limit)
      }
      if (channel === 'db:import-run-fail') return { success: true, run: { ...failClosedChild, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const failClosedStep = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: failClosedChild,
      executionOwner,
    }).steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!
    await expect(failClosedStep.executor({} as never, context(), callbacks))
      .rejects.toThrow('IMPORT_RUN_RECEIPT_CORRUPT')
  })

  it('walks base_run_id chains deeper than 64 hops and terminates cleanly on cyclic base_run_id references', async () => {
    const model16k: ModelProfile = {
      id: 'model-16k-deep-chain',
      name: 'DeepChain 16K',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'model-16k',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.com/v1',
      temperature: 0.7,
      maxTokens: 4096,
      purposes: ['generation'],
      capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true },
    }
    useLLMStore.setState({
      models: [model16k],
      defaultModelId: model16k.id,
      stageModelIds: { planning: model16k.id },
    })

    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER - 1 }
    const runsById = new Map<string, ImportRunSnapshot>()
    const rootId = 'deep-run-0'
    runsById.set(rootId, run({
      id: rootId,
      rootRunId: rootId,
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: false,
      skipBlueprints: false,
      stage: 'completed',
      status: 'completed',
      completedBatches: { global: ['done'] },
      totalChapters: 1,
      manifestChapterCount: 1,
    }))
    for (let hop = 1; hop <= 70; hop += 1) {
      const id = `deep-run-${hop}`
      runsById.set(id, run({
        id,
        baseRunId: `deep-run-${hop - 1}`,
        rootRunId: rootId,
        purpose: 'reference',
        referenceIsolated: true,
        skipKnowledge: true,
        skipStyle: true,
        skipGlobal: true,
        skipBlueprints: false,
        stage: hop === 70 ? 'blueprints' : 'completed',
        status: hop === 70 ? 'running' : 'completed',
        completedBatches: {},
        totalChapters: 1,
        manifestChapterCount: hop + 1,
      }))
    }
    const leaf = runsById.get('deep-run-70')!
    const rootGlobalReceipt: ImportRunEffectReceipt = {
      schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
      runId: rootId,
      effectNamespace: leaf.effectNamespace,
      effectKey: 'global-facts',
      stage: 'global',
      batchId: 'done',
      kind: 'project-global-facts',
      payloadHash: 'c'.repeat(64),
      state: 'committed',
      payload: {},
      effectReceipt: {
        mode: 'reference-isolated',
        core: {
          genre: '悬疑',
          subGenre: '',
          targetAudience: '',
          totalChapters: 71,
          wordsPerChapter: 2000,
          plotStructure: 'three_act',
          narrativePov: 'third_limited',
          goldenFinger: '',
          globalGuidance: '',
          coreOutline: '深链根祖先全局设定。'.repeat(620),
          worldSetting: '',
          protagonistProfile: '',
          premise: '',
          worldbuilding: '',
          synopsis: '',
        },
        characterEntries: [],
      },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    }
    const deepChapterBody = '深链续导正文。'.repeat(360)
    const leafChapters = [71, 72].map(number => ({
      number,
      title: `第${number}章`,
      content: deepChapterBody,
      contentFingerprint: String(number).padStart(64, '0'),
      contentSize: Buffer.byteLength(deepChapterBody, 'utf8'),
    }))
    const visitedRunIds: string[] = []
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') {
        const id = args[0] as string
        visitedRunIds.push(id)
        return runsById.get(id) ?? null
      }
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: leaf, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') {
        return args[0] === rootId ? [rootGlobalReceipt] : []
      }
      if (channel === 'db:import-run-list-chapters') {
        const [, after, limit] = args as [string, number, number]
        return leafChapters.filter(chapter => chapter.number > after).slice(0, limit)
      }
      if (channel === 'db:import-run-fail') return { success: true, run: { ...leaf, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })

    const deepStep = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: leaf,
      executionOwner,
    }).steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!

    await expect(deepStep.executor({} as never, context(), callbacks))
      .rejects.toThrow('stop-after-blueprint-prompt-context')
    expect(visitedRunIds).toContain(rootId)
    expect((commandMocks.blueprintContext?.data.chapters as Array<{ number: number }>).map(item => item.number)).toEqual([71])

    const cycleA = run({
      id: 'cycle-a',
      baseRunId: 'cycle-b',
      rootRunId: 'cycle-a',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'running',
      completedBatches: {},
      totalChapters: 1,
      manifestChapterCount: 2,
    })
    const cycleB = run({
      id: 'cycle-b',
      baseRunId: 'cycle-a',
      rootRunId: 'cycle-a',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'completed',
      status: 'completed',
      completedBatches: {},
      totalChapters: 1,
      manifestChapterCount: 1,
    })
    const cycleVisited: string[] = []
    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') {
        const id = args[0] as string
        cycleVisited.push(id)
        return id === 'cycle-b' ? cycleB : cycleA
      }
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: cycleA, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      if (channel === 'db:import-run-list-chapters') {
        const [, after, limit] = args as [string, number, number]
        return [{ number: 2, title: '第2章', content: '短正文。', contentFingerprint: '2'.repeat(64), contentSize: 12 }]
          .filter(chapter => chapter.number > after)
          .slice(0, limit)
      }
      if (channel === 'db:import-run-fail') return { success: true, run: { ...cycleA, status: 'failed' } }
      throw new Error(`Unexpected channel ${channel}`)
    })
    const cycleStep = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: cycleA,
      executionOwner,
    }).steps.find(step => typeof step.name === 'object' && 'key' in step.name && step.name.key === 'import.blueprints')!
    await expect(cycleStep.executor({} as never, context(), callbacks))
      .rejects.toThrow('stop-after-blueprint-prompt-context')
    expect(cycleVisited.filter(id => id === 'cycle-b')).toHaveLength(1)
  })

  it('consumes downscaledBlueprintBatchCaps for exact modelId:modelRevision on resume and invalidates on maxTokens upgrade or model switch', async () => {
    const modelBase: ModelProfile = {
      id: 'model-a',
      name: 'Model A',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'gpt-4.1',
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      temperature: 0.7,
      maxTokens: 16_384,
      purposes: ['generation'],
      capabilities: { contextWindowTokens: 131_072, maxOutputTokens: 32_768, reasoning: false, structuredOutput: true, usage: true },
    }
    const modelRaised: ModelProfile = {
      ...modelBase,
      maxTokens: 32_768,
    }
    const modelSwitched: ModelProfile = {
      ...modelBase,
      id: 'model-b',
      name: 'Model B',
    }
    const baseRevision = computeModelExecutionRevision(modelBase)!
    expect(baseRevision).toMatch(/^[a-f0-9]{64}$/u)
    expect(computeModelExecutionRevision(modelRaised)).not.toBe(baseRevision)

    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER - 1 }
    const chapters = [1, 2, 3, 4, 5, 6].map(number => ({
      number,
      title: `第${number}章`,
      content: '短正文。'.repeat(30),
      contentFingerprint: String(number).padStart(64, '0'),
      contentSize: 270,
    }))
    const snapshot = run({
      id: 'downscaled-caps-run',
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      status: 'running',
      totalChapters: 6,
      manifestChapterCount: 6,
      downscaledBlueprintBatchCaps: {
        [importBlueprintModelCapKey(modelBase.id, baseRevision)]: 1,
      },
    })

    const readCapturedChapters = () => commandMocks.blueprintContext?.data.chapters as Array<{ number: number }> | undefined

    const runFirstBatchFor = async (activeModel: ModelProfile): Promise<number[]> => {
      commandMocks.blueprintContext = undefined
      useLLMStore.setState({
        models: [activeModel],
        defaultModelId: activeModel.id,
        stageModelIds: { planning: activeModel.id },
      })
      ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
        if (channel === 'db:import-run-get') return snapshot
        if (channel === 'db:import-run-start-resume') return { success: true, start: { run: snapshot, execution } }
        if (channel === 'db:import-run-renew-execution') return { success: true, execution }
        if (channel === 'db:import-run-list-chapters') {
          const after = args[1] as number
          return chapters.filter(chapter => chapter.number > after)
        }
        if (channel === 'db:import-run-effect-receipt-get') return null
        if (channel === 'db:import-run-fail') return { success: true, run: { ...snapshot, status: 'failed' } }
        throw new Error(`Unexpected channel ${channel}`)
      })
      const step = createImportWorkflow({
        projectPath: session.projectPath,
        projectSession: session,
        run: snapshot,
        executionOwner,
      }).steps.find(item => typeof item.name === 'object' && 'key' in item.name && item.name.key === 'import.blueprints')!
      await expect(step.executor({} as never, context(), callbacks))
        .rejects.toThrow('stop-after-blueprint-prompt-context')
      return (readCapturedChapters() ?? []).map(item => item.number)
    }

    expect(await runFirstBatchFor(modelBase)).toEqual([1])
    expect(await runFirstBatchFor(modelRaised)).toEqual([1, 2, 3])
    expect(await runFirstBatchFor(modelSwitched)).toEqual([1, 2, 3])
  })

  it('dynamically replans remaining unstarted slots in the same page using actual lengthy Chinese blueprint summaries recorded on commit', async () => {
    const model16k: ModelProfile = {
      id: 'model-16k-dynamic',
      name: 'Dynamic 16K',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'model-16k',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.com/v1',
      temperature: 0.7,
      maxTokens: 16_384,
      purposes: ['generation'],
      capabilities: { contextWindowTokens: 16_384, maxOutputTokens: 16_384, reasoning: false, structuredOutput: true, usage: true },
    }
    useLLMStore.setState({
      models: [model16k],
      defaultModelId: model16k.id,
      stageModelIds: { planning: model16k.id },
    })

    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER - 1 }
    const chapter1Body = '动态重排测试正文。'.repeat(650)
    const chapter23Body = '动态重排测试正文。'.repeat(586)
    const chapters = [1, 2, 3].map(number => {
      const content = number === 1 ? chapter1Body : chapter23Body
      return {
        number,
        title: `第${number}章`,
        content,
        contentFingerprint: String(number).padStart(64, '0'),
        contentSize: Buffer.byteLength(content, 'utf8'),
      }
    })
    const heavyChineseSummary = '深海雾港钟楼旧案核心线索与人物暗线全面展开，主角在潮汐夜潜入钟楼顶层发现失踪守钟人留下的密匣与三封署名迥异的密信，随后在码头遭遇神秘黑衣人伏击并夺下铜钥匙，最终推断出港口商行与旧城议会之间隐藏二十年的走私协定。'.repeat(4)

    const runWithChapter1Summary = async (ch1Summary: string): Promise<number[][]> => {
      let runState = run({
        id: `dynamic-summary-${ch1Summary.length}`,
        purpose: 'reference',
        referenceIsolated: true,
        skipKnowledge: true,
        skipStyle: true,
        skipGlobal: true,
        skipBlueprints: false,
        stage: 'blueprints',
        status: 'running',
        totalChapters: 3,
        manifestChapterCount: 3,
      })
      const receipts = new Map<string, ImportRunEffectReceipt>()
      const observedBatches: number[][] = []

      commandMocks.blueprintExecuteHandler = async ({ context: wfCtx }, commitBlueprintRange) => {
        const batchChapters = wfCtx.data.chapters as Array<{ number: number; title: string }>
        observedBatches.push(batchChapters.map(item => item.number))
        await commitBlueprintRange!({
          mode: 'replace-range',
          operationId: `op-${batchChapters[0]!.number}`,
          startChapter: batchChapters[0]!.number,
          endChapter: batchChapters.at(-1)!.number,
          blueprints: batchChapters.map(item => ({
            chapterNumber: item.number,
            title: item.title,
            keyEvents: item.number === 1 ? ch1Summary : '短事件。',
            characters: ['林岚'],
          })),
        })
      }

      ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
        if (channel === 'db:import-run-get') return runState
        if (channel === 'db:import-run-start-resume') return { success: true, start: { run: runState, execution } }
        if (channel === 'db:import-run-renew-execution') return { success: true, execution }
        if (channel === 'db:import-run-list-chapters') {
          const after = args[1] as number
          return chapters.filter(chapter => chapter.number > after)
        }
        if (channel === 'db:import-run-effect-receipt-get') {
          const [, stage, batchId] = args as [string, string, string]
          return receipts.get(`${stage}:${batchId}`) ?? null
        }
        if (channel === 'db:import-run-effect-receipt-prepare') {
          const req = args[0] as { runId: string; stage: ImportRunSnapshot['stage']; batchId: string; effectKey: string; kind: ImportRunEffectReceipt['kind']; payload: unknown }
          const prepared: ImportRunEffectReceipt = {
            schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
            runId: req.runId,
            effectNamespace: runState.effectNamespace,
            effectKey: req.effectKey,
            stage: req.stage,
            batchId: req.batchId,
            kind: req.kind,
            payloadHash: 'a'.repeat(64),
            state: 'prepared',
            payload: req.payload,
            createdAt: '2026-01-01',
            updatedAt: '2026-01-01',
          }
          receipts.set(`${req.stage}:${req.batchId}`, prepared)
          return { success: true, receipt: prepared }
        }
        if (channel === 'db:import-run-effect-receipt-commit') {
          const [, stage, batchId] = args as [string, ImportRunSnapshot['stage'], string]
          const prepared = receipts.get(`${stage}:${batchId}`)!
          const payload = prepared.payload as { startChapter: number; endChapter: number; blueprints: Array<{ chapterNumber: number; title: string; keyEvents: string; characters: string[] }> }
          const committed: ImportRunEffectReceipt = {
            ...prepared,
            state: 'committed',
            effectReceipt: {
              mode: 'reference-isolated',
              startChapter: payload.startChapter,
              endChapter: payload.endChapter,
              blueprints: payload.blueprints,
            },
          }
          receipts.set(`${stage}:${batchId}`, committed)
          runState = {
            ...runState,
            completedBatches: {
              ...runState.completedBatches,
              [stage]: [...(runState.completedBatches[stage] ?? []), batchId],
            },
          }
          return { success: true, result: { receipt: committed, run: runState, cancelApplied: false } }
        }
        if (channel === 'db:import-run-advance-stage') {
          runState = { ...runState, stage: args[2] as ImportRunSnapshot['stage'] }
          return { success: true, run: runState }
        }
        if (channel === 'db:import-run-fail') return { success: true, run: { ...runState, status: 'failed' } }
        throw new Error(`Unexpected channel ${channel}`)
      })

      const step = createImportWorkflow({
        projectPath: session.projectPath,
        projectSession: session,
        run: runState,
        executionOwner,
      }).steps.find(item => typeof item.name === 'object' && 'key' in item.name && item.name.key === 'import.blueprints')!

      await step.executor({} as never, context(), callbacks)
      expect(runState.stage).toBe('refresh')
      return observedBatches
    }

    expect(await runWithChapter1Summary('简短事件。')).toEqual([[1], [2, 3]])
    expect(await runWithChapter1Summary(heavyChineseSummary)).toEqual([[1], [2], [3]])
  })

  it('adapts estimateImportCost blueprintCalls to the routed model profile or explicit blueprintBatchSize', () => {
    const qwenModel: ModelProfile = {
      id: 'qwen-cost',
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
    useLLMStore.setState({
      models: [qwenModel],
      defaultModelId: qwenModel.id,
      stageModelIds: { planning: qwenModel.id },
    })

    const qwenEstimate = estimateImportCost(27_000, 9, {
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      writingLanguage: 'zh-CN',
    })
    expect(qwenEstimate.blueprintCalls).toBe(5)
    expect(qwenEstimate.estimatedCalls).toBe(5)

    const explicitCapEstimate = estimateImportCost(27_000, 9, {
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      writingLanguage: 'zh-CN',
      blueprintBatchSize: 1,
    })
    expect(explicitCapEstimate.blueprintCalls).toBe(9)
    expect(explicitCapEstimate.estimatedCalls).toBe(9)
  })

  it('pauses createImportWorkflow cleanly at a blueprint batch boundary via workflow store and releases SQLite lease', async () => {
    const execution = { owner: executionOwner, epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }
    let runState = run({
      purpose: 'reference',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: false,
      stage: 'blueprints',
      totalChapters: 4,
      manifestChapterCount: 4,
    })
    const chapters = [1, 2, 3, 4].map(number => ({
      number,
      title: `第${number}章`,
      content: `第${number}章正文`,
      contentFingerprint: `${number}`.repeat(64).slice(0, 64),
      contentSize: 24,
    }))
    const receipts = new Map<string, ImportRunEffectReceipt>()
    const cancelBoundaryCalls: unknown[] = []
    useLLMStore.setState({
      models: [{
        id: 'cap-2-model',
        name: 'Cap 2 Model',
        provider: 'openai',
        protocol: 'openai',
        modelName: 'gpt-4.1',
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        temperature: 0.7,
        maxTokens: 4096,
        purposes: ['generation'],
      }],
      defaultModelId: 'cap-2-model',
      stageModelIds: { planning: 'cap-2-model' },
    })

    let releaseFirstBatch!: () => void
    const firstBatchGate = new Promise<void>(resolve => { releaseFirstBatch = resolve })
    let batchCount = 0
    commandMocks.blueprintExecuteHandler = async ({ context: ctx }, commit) => {
      batchCount += 1
      const batchChapters = ctx.data.chapters as Array<{ number: number; title: string }>
      if (batchCount === 1) await firstBatchGate
      await commit!({
        startChapter: batchChapters[0]!.number,
        endChapter: batchChapters.at(-1)!.number,
        blueprints: batchChapters.map(item => ({
          chapterNumber: item.number,
          title: item.title,
          keyEvents: '核心事件',
          characters: ['林岚'],
        })),
      })
    }

    ipcMocks.invoke.mockImplementation(async (_session, channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get') return runState
      if (channel === 'db:import-run-start-resume') return { success: true, start: { run: runState, execution } }
      if (channel === 'db:import-run-renew-execution') return { success: true, execution }
      if (channel === 'db:import-run-list-chapters') {
        const after = args[1] as number
        return chapters.filter(item => item.number > after)
      }
      if (channel === 'db:import-run-effect-receipt-get') {
        return receipts.get(`${args[1] as string}:${args[2] as string}`) ?? null
      }
      if (channel === 'db:import-run-effect-receipt-prepare') {
        const req = args[0] as { runId: string; stage: ImportRunSnapshot['stage']; batchId: string; effectKey: string; kind: ImportRunEffectReceipt['kind']; payload: unknown }
        const prepared: ImportRunEffectReceipt = {
          schemaVersion: IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION,
          runId: req.runId,
          effectNamespace: runState.effectNamespace,
          effectKey: req.effectKey,
          stage: req.stage,
          batchId: req.batchId,
          kind: req.kind,
          payloadHash: 'b'.repeat(64),
          state: 'prepared',
          payload: req.payload,
          createdAt: '2026-01-01',
          updatedAt: '2026-01-01',
        }
        receipts.set(`${req.stage}:${req.batchId}`, prepared)
        return { success: true, receipt: prepared }
      }
      if (channel === 'db:import-run-effect-receipt-commit') {
        const [, stage, batchId] = args as [string, ImportRunSnapshot['stage'], string]
        const prepared = receipts.get(`${stage}:${batchId}`)!
        const payload = prepared.payload as { startChapter: number; endChapter: number; blueprints: Array<{ chapterNumber: number; title: string; keyEvents: string; characters: string[] }> }
        const committed: ImportRunEffectReceipt = {
          ...prepared,
          state: 'committed',
          effectReceipt: {
            mode: 'reference-isolated',
            startChapter: payload.startChapter,
            endChapter: payload.endChapter,
            blueprints: payload.blueprints,
          },
        }
        receipts.set(`${stage}:${batchId}`, committed)
        runState = {
          ...runState,
          completedBatches: {
            ...runState.completedBatches,
            [stage]: [...(runState.completedBatches[stage] ?? []), batchId],
          },
        }
        return { success: true, result: { receipt: committed, run: runState, cancelApplied: false } }
      }
      if (channel === 'db:import-run-cancel-at-boundary') {
        cancelBoundaryCalls.push(args)
        runState = { ...runState, status: 'cancelled', resumable: true }
        return { success: true, run: runState }
      }
      if (channel === 'db:project-core-get') return { writingLanguage: 'zh-CN', genre: '悬疑' }
      throw new Error(`Unexpected channel ${channel}`)
    })

    const workflow = createImportWorkflow({
      projectPath: session.projectPath,
      projectSession: session,
      run: runState,
      executionOwner,
    })
    useWorkflowStore.setState({ activeRuns: [], history: [], waitingRuns: {}, globalLogs: [] })
    const completion = useWorkflowStore.getState().startWorkflow(workflow, false)

    await vi.waitFor(() => expect(batchCount).toBe(1))
    expect(useWorkflowStore.getState().activeRuns[0]?.steps[0]?.activityText).toContain('剩余约')
    useWorkflowStore.getState().pauseWorkflow(runState.id)
    expect(useWorkflowStore.getState().activeRuns[0]?.pauseRequested).toBe(true)

    releaseFirstBatch()
    await completion

    expect(batchCount).toBe(1)
    expect(cancelBoundaryCalls).toHaveLength(1)
    expect(useWorkflowStore.getState().activeRuns).toEqual([])
    expect(useWorkflowStore.getState().history[0]).toMatchObject({
      id: runState.id,
      status: 'cancelled',
      pausedAtSafeBoundary: true,
      pauseRequested: false,
    })
  })
})
