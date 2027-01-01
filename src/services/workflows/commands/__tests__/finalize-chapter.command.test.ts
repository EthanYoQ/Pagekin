import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  runFinalizationGeneration: vi.fn(),
  commitFinalizationSnapshot: vi.fn(),
}))

vi.mock('../../../finalization-generation', () => ({
  runFinalizationGeneration: mocks.runFinalizationGeneration,
}))

vi.mock('../../../finalization-client', () => ({
  commitFinalizationSnapshot: mocks.commitFinalizationSnapshot,
}))

import { ipc } from '../../../ipc-client'
import { useLLMStore } from '../../../../stores/llm-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore, type WorkflowContext } from '../../../../stores/workflow-store'
import { FinalizeChapterCommand, RunFinalizePostProcessCommand } from '../finalize-chapter.command'
import { withRetry } from '../../workflow-utils'
import { globalEventBus } from '../../../../shared/event-bus'
import { AuthorError } from '../../../../shared/failure'
import { shown } from '../../../../i18n/__tests__/shown-locale'
import type { FinalizationGenerationRecovery } from '../../../../shared/finalization-generation'

const SESSION = { projectId: 'p1', leaseId: 'l1', projectPath: 'C:/book' }
const SOURCE = { draftId: 10, finalizationId: 'fin-1', chapterNumber: 1, contentHash: 'a'.repeat(64) }

const callbacks = () => ({
  log: vi.fn(),
  setProgress: vi.fn(),
  appendText: vi.fn(),
})

function contextOf(overrides: Partial<WorkflowContext> = {}): WorkflowContext {
  return {
    runId: 'run-finalize-retry',
    projectPath: SESSION.projectPath,
    projectSession: SESSION,
    writingLanguage: 'zh-CN',
    uiLocale: 'zh-CN',
    interfaceLocale: shown('zh-CN'),
    data: {},
    cancelled: false,
    ...overrides,
  }
}

function makeRecovery(options: {
  stepKey: 'chapter_notes' | 'character_cards'
  runId: string
  refreshMode?: true
  latestRefresh?: FinalizationGenerationRecovery['latestRefresh']
  compositionEligible?: boolean
}): FinalizationGenerationRecovery {
  const handle = { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-1', runId: options.runId }
  const candidate = {
    ...handle,
    artifactId: 'art-1',
    revision: 1,
    textHash: 'b'.repeat(64),
    text: options.stepKey === 'chapter_notes' ? '第一章要点' : '{"updates":[]}',
    status: 'completed' as const,
    compositionEligible: options.compositionEligible ?? true,
  }
  const view = {
    handle,
    status: 'completed' as const,
    operation: options.stepKey === 'chapter_notes' ? 'finalized-chapter-notes' : 'finalized-character-state',
    nonReplayable: true,
    ledger: {} as never,
    artifacts: [candidate] as never,
    candidates: [candidate] as never,
  }
  const context = {
    slot: { source: SOURCE, stepKey: options.stepKey },
    identity: {} as never,
    chapterTitle: '第一章',
    chapterEntities: [],
    writingLanguage: 'zh-CN' as const,
    template: {} as never,
    notesBaseline: { blueprint: { exists: true, notes: '' }, continuityHash: 'c'.repeat(64) },
    ...(options.refreshMode ? { refreshMode: true as const } : {}),
  }
  return {
    attemptCount: 1,
    latestAttempt: { attemptId: 'att-1', inFlight: false, finishReason: 'stop', failureCode: null },
    view,
    modelId: 'model-a',
    context,
    sourceStatus: 'current',
    ...(options.latestRefresh ? { latestRefresh: options.latestRefresh } : {}),
  }
}

function stubIpc(recoveryByStep: Partial<Record<'chapter_notes' | 'character_cards', FinalizationGenerationRecovery>>) {
  const stepRows: Array<Record<string, unknown>> = []
  return vi.spyOn(ipc, 'invokeWithProjectSession').mockImplementation(async (_session, channel, ...args) => {
    if (channel === 'db:continuity-read-source') {
      return { status: 'valid', snapshot: { source: SOURCE, content: '正文', chapterTitle: '第一章', projectionGeneration: 1 } } as never
    }
    if (channel === 'db:draft-list') return [] as never
    if (channel === 'db:post-process-get-latest-run') return null as never
    if (channel === 'db:post-process-create-run') return { success: true, id: 1 } as never
    if (channel === 'db:post-process-get-steps') return stepRows as never
    if (channel === 'db:post-process-mark-step-ok') {
      const [, stepKey] = args as [number, string]
      stepRows.push({ stepKey, label: stepKey, critical: true, ok: true, attemptCount: 1 })
      return { success: true } as never
    }
    if (channel === 'db:post-process-mark-step-failed') {
      const [, stepKey, errorMsg] = args as [number, string, string]
      stepRows.push({ stepKey, label: stepKey, critical: true, ok: false, errorMsg, attemptCount: 1 })
      return { success: true } as never
    }
    if (channel === 'finalization-generation:read') {
      const [{ slot }] = args as [{ slot: { stepKey: 'chapter_notes' | 'character_cards' } }]
      return (recoveryByStep[slot.stepKey] ?? null) as never
    }
    throw new Error(`Unexpected channel: ${String(channel)}`)
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
  mocks.runFinalizationGeneration.mockReset()
  mocks.commitFinalizationSnapshot.mockReset()
  useProjectStore.setState({
    currentProject: { id: SESSION.projectId, sessionLease: SESSION.leaseId, path: SESSION.projectPath, novelConfig: {} } as never,
  })
  useLLMStore.setState({
    models: [{ id: 'model-b', name: '模型 B', purposes: ['generation'] } as never],
    defaultModelId: 'model-b',
    stageModelIds: {},
    loaded: true,
  })
  useWorkflowStore.setState({ activeRuns: [], history: [] })
})

afterEach(() => {
  vi.restoreAllMocks()
  useProjectStore.setState({ currentProject: null })
  useLLMStore.setState({ models: [], defaultModelId: null, stageModelIds: {}, loaded: false })
  useWorkflowStore.setState({ activeRuns: [], history: [] })
})

describe('RunFinalizePostProcessCommand retryInvalidResult 刷新候选复用 (#1463)', () => {
  it.each(['chapter_notes', 'character_cards'] as const)(
    '对可用且 failureCode 为 null 的未封存刷新 (%s) 传 refreshMode: true 且省略 retryRunId/retryOf/parentRootActionId',
    async stepKey => {
      const base = makeRecovery({ stepKey, runId: 'refresh-run-1', refreshMode: true })
      const recovery: FinalizationGenerationRecovery = {
        ...base,
        latestRefresh: {
          attemptCount: base.attemptCount,
          latestAttempt: base.latestAttempt,
          view: base.view,
          modelId: base.modelId,
          context: base.context,
          sourceStatus: base.sourceStatus,
          state: 'failed',
          failureCode: null,
        },
      }
      stubIpc({ [stepKey]: recovery })
      mocks.runFinalizationGeneration.mockResolvedValue(
        stepKey === 'chapter_notes'
          ? { success: true, stepKey: 'chapter_notes', chapterNotes: '第一章要点', factCount: 1, blueprintUpdated: true }
          : { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] },
      )

      const cmd = new RunFinalizePostProcessCommand({
        project: { path: SESSION.projectPath },
        chapterNumber: 1,
        chapterTitle: '第一章',
        draftId: 10,
        sourceLabel: '第1章定稿',
        finalizedSource: SOURCE,
        retryInvalidResult: true,
        skipBlueprintStateCheck: true,
        stepKeys: [stepKey],
      })
      const context = contextOf({
        data: { generationBatchId: 'batch-1' },
        mainGenerationRootHandle: { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'batch-root', runId: 'batch-run' },
      })

      await cmd.execute({ step: {}, context, callbacks: callbacks() })

      expect(mocks.runFinalizationGeneration).toHaveBeenCalledTimes(1)
      const callArg = mocks.runFinalizationGeneration.mock.calls[0]?.[0] as Record<string, unknown>
      expect(callArg.refreshMode).toBe(true)
      expect(callArg.retryRunId).toBeUndefined()
      expect(callArg.retryOf).toBeUndefined()
      expect(callArg.parentRootActionId).toBeUndefined()
    },
  )

  it('非刷新运行或不可用刷新尝试仍保留显式 retryRunId（及可用非刷新 character_cards 的 retryOf）', async () => {
    const nonRefreshCards = makeRecovery({ stepKey: 'character_cards', runId: 'normal-cards-run' })
    const unusableRefreshNotesBase = makeRecovery({
      stepKey: 'chapter_notes',
      runId: 'unusable-refresh-notes',
      refreshMode: true,
      compositionEligible: false,
    })
    const unusableRefreshNotes: FinalizationGenerationRecovery = {
      ...unusableRefreshNotesBase,
      latestRefresh: {
        attemptCount: unusableRefreshNotesBase.attemptCount,
        latestAttempt: unusableRefreshNotesBase.latestAttempt,
        view: unusableRefreshNotesBase.view,
        modelId: unusableRefreshNotesBase.modelId,
        context: unusableRefreshNotesBase.context,
        sourceStatus: unusableRefreshNotesBase.sourceStatus,
        state: 'failed',
        failureCode: null,
      },
    }
    stubIpc({
      chapter_notes: unusableRefreshNotes,
      character_cards: nonRefreshCards,
    })
    mocks.runFinalizationGeneration.mockImplementation(async ({ slot }: { slot: { stepKey: string } }) => (
      slot.stepKey === 'chapter_notes'
        ? { success: true, stepKey: 'chapter_notes', chapterNotes: '第一章要点', factCount: 1, blueprintUpdated: true }
        : { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] }
    ))

    const cmd = new RunFinalizePostProcessCommand({
      project: { path: SESSION.projectPath },
      chapterNumber: 1,
      chapterTitle: '第一章',
      draftId: 10,
      sourceLabel: '第1章定稿',
      finalizedSource: SOURCE,
      retryInvalidResult: true,
      skipBlueprintStateCheck: true,
      stepKeys: ['chapter_notes', 'character_cards'],
    })

    await cmd.execute({ step: {}, context: contextOf(), callbacks: callbacks() })

    expect(mocks.runFinalizationGeneration).toHaveBeenCalledTimes(2)
    const notesArg = mocks.runFinalizationGeneration.mock.calls[0]?.[0] as Record<string, unknown>
    expect(notesArg.retryRunId).toBe('unusable-refresh-notes')
    expect(notesArg.refreshMode).toBeUndefined()

    const cardsArg = mocks.runFinalizationGeneration.mock.calls[1]?.[0] as Record<string, unknown>
    expect(cardsArg.retryRunId).toBe('normal-cards-run')
    expect(cardsArg.retryOf).toEqual({ artifactId: 'art-1', revision: 1, textHash: 'b'.repeat(64) })
    expect(cardsArg.refreshMode).toBeUndefined()
  })

  it('#1616 首次正常执行首轮零额外 read IPC，断流自动重试时动态读取并传入最新 retryRunId', async () => {
    const recoveries: Partial<Record<'chapter_notes' | 'character_cards', FinalizationGenerationRecovery>> = {}
    const spy = stubIpc(recoveries)
    let notesAttempts = 0
    mocks.runFinalizationGeneration.mockImplementation(async ({ slot }: { slot: { stepKey: 'chapter_notes' | 'character_cards' } }) => {
      if (slot.stepKey === 'chapter_notes' && ++notesAttempts === 1) {
        const failedBase = makeRecovery({ stepKey: 'chapter_notes', runId: 'notes-failed-1', compositionEligible: false })
        recoveries.chapter_notes = {
          ...failedBase,
          latestAttempt: { attemptId: 'att-drop-1', inFlight: false, finishReason: null, failureCode: 'NETWORK_ERROR' },
        }
        throw new Error('FINALIZATION_GENERATION_INCOMPLETE')
      }
      return slot.stepKey === 'chapter_notes'
        ? { success: true, stepKey: 'chapter_notes', chapterNotes: '第一章要点', factCount: 1, blueprintUpdated: true }
        : { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] }
    })

    const cmd = new RunFinalizePostProcessCommand({
      project: { path: SESSION.projectPath },
      chapterNumber: 1,
      chapterTitle: '第一章',
      draftId: 10,
      sourceLabel: '第1章定稿',
      finalizedSource: SOURCE,
      skipBlueprintStateCheck: true,
      stepKeys: ['chapter_notes', 'character_cards'],
    })

    await cmd.execute({ step: {}, context: contextOf(), callbacks: callbacks() })

    expect(mocks.runFinalizationGeneration).toHaveBeenCalledTimes(3)
    const firstNotesArg = mocks.runFinalizationGeneration.mock.calls[0]?.[0] as Record<string, unknown>
    const secondNotesArg = mocks.runFinalizationGeneration.mock.calls[1]?.[0] as Record<string, unknown>
    const firstCardsArg = mocks.runFinalizationGeneration.mock.calls[2]?.[0] as Record<string, unknown>
    expect(firstNotesArg.retryRunId).toBeUndefined()
    expect(secondNotesArg.retryRunId).toBe('notes-failed-1')
    expect(firstCardsArg.retryRunId).toBeUndefined()
    const readCalls = spy.mock.calls.filter(call => call[1] === 'finalization-generation:read')
    expect(readCalls).toHaveLength(1)
  })

  it('#1616 手动 retryInvalidResult 首轮再次断流时，第 2 次自动重试动态更新 retryRunId 为新失败运行', async () => {
    const failedZero = makeRecovery({ stepKey: 'chapter_notes', runId: 'notes-run-0', compositionEligible: false })
    const recoveries: Partial<Record<'chapter_notes' | 'character_cards', FinalizationGenerationRecovery>> = {
      chapter_notes: {
        ...failedZero,
        latestAttempt: { attemptId: 'att-0', inFlight: false, finishReason: null, failureCode: 'NETWORK_ERROR' },
      },
    }
    stubIpc(recoveries)
    let attempts = 0
    mocks.runFinalizationGeneration.mockImplementation(async () => {
      if (++attempts === 1) {
        const failedOne = makeRecovery({ stepKey: 'chapter_notes', runId: 'notes-run-1', compositionEligible: false })
        recoveries.chapter_notes = {
          ...failedOne,
          latestAttempt: { attemptId: 'att-1', inFlight: false, finishReason: null, failureCode: 'NETWORK_ERROR' },
        }
        throw new Error('FINALIZATION_GENERATION_INCOMPLETE')
      }
      return { success: true, stepKey: 'chapter_notes', chapterNotes: '第一章要点', factCount: 1, blueprintUpdated: true }
    })

    const cmd = new RunFinalizePostProcessCommand({
      project: { path: SESSION.projectPath },
      chapterNumber: 1,
      chapterTitle: '第一章',
      draftId: 10,
      sourceLabel: '第1章定稿',
      finalizedSource: SOURCE,
      retryInvalidResult: true,
      skipBlueprintStateCheck: true,
      stepKeys: ['chapter_notes'],
    })

    await cmd.execute({ step: {}, context: contextOf(), callbacks: callbacks() })

    expect(mocks.runFinalizationGeneration).toHaveBeenCalledTimes(2)
    expect((mocks.runFinalizationGeneration.mock.calls[0]?.[0] as Record<string, unknown>).retryRunId).toBe('notes-run-0')
    expect((mocks.runFinalizationGeneration.mock.calls[1]?.[0] as Record<string, unknown>).retryRunId).toBe('notes-run-1')
  })

  it('#1616 chapter_notes 流正常完成但提交瞬时失败时，自动重试不传 retryRunId 保持零额外请求幂等补交', async () => {
    const recoveries: Partial<Record<'chapter_notes' | 'character_cards', FinalizationGenerationRecovery>> = {}
    stubIpc(recoveries)
    let attempts = 0
    mocks.runFinalizationGeneration.mockImplementation(async () => {
      if (++attempts === 1) {
        recoveries.chapter_notes = makeRecovery({ stepKey: 'chapter_notes', runId: 'notes-completed-uncommitted' })
        throw new Error('SQLITE_BUSY')
      }
      return { success: true, stepKey: 'chapter_notes', chapterNotes: '第一章要点', factCount: 1, blueprintUpdated: true }
    })

    const cmd = new RunFinalizePostProcessCommand({
      project: { path: SESSION.projectPath },
      chapterNumber: 1,
      chapterTitle: '第一章',
      draftId: 10,
      sourceLabel: '第1章定稿',
      finalizedSource: SOURCE,
      skipBlueprintStateCheck: true,
      stepKeys: ['chapter_notes'],
    })

    await cmd.execute({ step: {}, context: contextOf(), callbacks: callbacks() })

    expect(mocks.runFinalizationGeneration).toHaveBeenCalledTimes(2)
    expect((mocks.runFinalizationGeneration.mock.calls[0]?.[0] as Record<string, unknown>).retryRunId).toBeUndefined()
    expect((mocks.runFinalizationGeneration.mock.calls[1]?.[0] as Record<string, unknown>).retryRunId).toBeUndefined()
  })
})

describe('FinalizeChapterCommand 乐观草稿哈希透传与冲突中止 (#1611)', () => {
  const PREFLIGHT_BODY = '批量预检正文'
  const EXPECTED_HASH = createHash('sha256').update(PREFLIGHT_BODY, 'utf8').digest('hex')
  const OTHER_HASH = createHash('sha256').update('另一版正文', 'utf8').digest('hex')
  const chapterInfo = {
    projectPath: SESSION.projectPath,
    chapterNumber: 3,
    title: '雨夜归客',
    role: '发展',
    purpose: '',
    characters: ['林岚'],
    keyEvents: '',
    suspenseHook: '',
    userGuidance: '',
  }

  it('批量定稿无打开标签时通过 createBatchSnapshot 透传 expectedDraftContentHash，手动定稿不传该字段', async () => {
    vi.spyOn(ipc, 'invokeWithProjectSession').mockImplementation(async (_session, channel, ...args) => {
      if (channel === 'db:draft-get-meta' && args[0] === 33) return { id: 33, version: 1, status: 'draft', source: 'write' } as never
      throw new Error(`Unexpected channel: ${String(channel)}`)
    })
    mocks.commitFinalizationSnapshot.mockResolvedValue({
      success: false,
      committed: false,
      failure: { code: 'IPC_HANDLER_FAILED' },
    })

    const batchCommand = new FinalizeChapterCommand({
      draftPath: 'ai-novel://draft/33',
      draftContent: '批量预检正文',
      chapterNumber: 3,
      chapterInfo,
      eventSource: 'batch',
      expectedDraftContentHash: EXPECTED_HASH,
    })
    await expect(batchCommand.execute({ step: {}, context: contextOf(), callbacks: callbacks() })).rejects.toThrow()
    expect(mocks.commitFinalizationSnapshot).toHaveBeenLastCalledWith(expect.objectContaining({
      draftId: 33,
      expectedDraftContentHash: EXPECTED_HASH,
    }))

    const manualSnapshot = Object.freeze({
      tabId: 'tab-33',
      projectPath: SESSION.projectPath,
      projectSession: SESSION,
      draftId: 33,
      chapterNumber: 3,
      chapterTitle: '雨夜归客',
      content: '手动直提未保存正文',
      contentRevision: 4,
    })
    const manualCommand = new FinalizeChapterCommand({
      draftPath: 'ai-novel://draft/33',
      draftContent: '旧正文',
      chapterNumber: 3,
      chapterInfo,
      snapshot: manualSnapshot,
    })
    await expect(manualCommand.execute({ step: {}, context: contextOf(), callbacks: callbacks() })).rejects.toThrow()
    const passedManual = mocks.commitFinalizationSnapshot.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(passedManual).toEqual(manualSnapshot)
    expect('expectedDraftContentHash' in passedManual).toBe(false)
  })

  it.each([
    ['zh-CN', '第 3 章草稿刚有新保存，已暂停自动定稿，请核对后再定稿。'],
    ['en-US', 'Chapter 3 draft was just saved. Auto-finalization paused; check the latest draft before finalizing.'],
    ['ja-JP', '第3章の草稿が新たに保存されたため、自動定稿を停止しました。最新の草稿を確認してから定稿してください。'],
  ] as const)('主进程返回 SOURCE_DRAFT_CHANGED 时抛出含章号的三语 AuthorError、不发完成事件也不进入后处理（%s）', async (locale, expectedMessage) => {
    const emitSpy = vi.spyOn(globalEventBus, 'emit')
    const postProcessSpy = vi.spyOn(RunFinalizePostProcessCommand.prototype, 'execute')
    mocks.commitFinalizationSnapshot.mockResolvedValue({
      success: false,
      committed: false,
      failure: { code: 'SOURCE_DRAFT_CHANGED' },
    })

    const command = new FinalizeChapterCommand({
      draftPath: 'ai-novel://draft/33',
      draftContent: '批量预检正文',
      chapterNumber: 3,
      chapterInfo,
      eventSource: 'batch',
      snapshot: Object.freeze({
        tabId: 'tab-33',
        projectPath: SESSION.projectPath,
        projectSession: SESSION,
        draftId: 33,
        chapterNumber: 3,
        chapterTitle: '雨夜归客',
        content: '批量预检正文',
        contentRevision: 1,
        expectedDraftContentHash: EXPECTED_HASH,
      }),
    })

    let caught: unknown
    try {
      await command.execute({
        step: {},
        context: contextOf({ interfaceLocale: shown(locale), uiLocale: locale === 'en-US' ? 'en-US' : 'zh-CN' }),
        callbacks: callbacks(),
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(AuthorError)
    expect((caught as AuthorError).code).toBe('SOURCE_DRAFT_CHANGED')
    expect((caught as AuthorError).message).toBe(expectedMessage)
    expect(mocks.commitFinalizationSnapshot).toHaveBeenCalledTimes(1)
    expect(emitSpy).not.toHaveBeenCalledWith('FINALIZE_COMPLETE', expect.anything())
    expect(postProcessSpy).not.toHaveBeenCalled()
  })

  it('待提交快照正文与 expectedDraftContentHash 不一致或两处期望哈希冲突时在 IPC 前即拒绝', async () => {
    const emitSpy = vi.spyOn(globalEventBus, 'emit')
    const postProcessSpy = vi.spyOn(RunFinalizePostProcessCommand.prototype, 'execute')
    vi.spyOn(ipc, 'invokeWithProjectSession').mockImplementation(async (_session, channel, ...args) => {
      if (channel === 'db:draft-get-meta' && args[0] === 33) return { id: 33, version: 1, status: 'draft', source: 'write' } as never
      throw new Error(`Unexpected channel: ${String(channel)}`)
    })

    const mismatchedSnapshotCommand = new FinalizeChapterCommand({
      draftPath: 'ai-novel://draft/33',
      draftContent: PREFLIGHT_BODY,
      chapterNumber: 3,
      chapterInfo,
      eventSource: 'batch',
      snapshot: Object.freeze({
        tabId: 'tab-33',
        projectPath: SESSION.projectPath,
        projectSession: SESSION,
        draftId: 33,
        chapterNumber: 3,
        chapterTitle: '雨夜归客',
        content: '被改过的待提交正文',
        contentRevision: 1,
        expectedDraftContentHash: EXPECTED_HASH,
      }),
    })

    await expect(mismatchedSnapshotCommand.execute({
      step: {},
      context: contextOf(),
      callbacks: callbacks(),
    })).rejects.toMatchObject({
      code: 'SOURCE_DRAFT_CHANGED',
      message: '第 3 章草稿刚有新保存，已暂停自动定稿，请核对后再定稿。',
    })

    const mismatchedBatchCommand = new FinalizeChapterCommand({
      draftPath: 'ai-novel://draft/33',
      draftContent: '与期望哈希不同的正文',
      chapterNumber: 3,
      chapterInfo,
      eventSource: 'batch',
      expectedDraftContentHash: EXPECTED_HASH,
    })

    await expect(mismatchedBatchCommand.execute({
      step: {},
      context: contextOf(),
      callbacks: callbacks(),
    })).rejects.toMatchObject({
      code: 'SOURCE_DRAFT_CHANGED',
      message: '第 3 章草稿刚有新保存，已暂停自动定稿，请核对后再定稿。',
    })

    const conflictingHashesCommand = new FinalizeChapterCommand({
      draftPath: 'ai-novel://draft/33',
      draftContent: PREFLIGHT_BODY,
      chapterNumber: 3,
      chapterInfo,
      eventSource: 'batch',
      expectedDraftContentHash: OTHER_HASH,
      snapshot: Object.freeze({
        tabId: 'tab-33',
        projectPath: SESSION.projectPath,
        projectSession: SESSION,
        draftId: 33,
        chapterNumber: 3,
        chapterTitle: '雨夜归客',
        content: PREFLIGHT_BODY,
        contentRevision: 1,
        expectedDraftContentHash: EXPECTED_HASH,
      }),
    })

    await expect(conflictingHashesCommand.execute({
      step: {},
      context: contextOf(),
      callbacks: callbacks(),
    })).rejects.toMatchObject({
      code: 'SOURCE_DRAFT_CHANGED',
      message: '第 3 章草稿刚有新保存，已暂停自动定稿，请核对后再定稿。',
    })

    expect(mocks.commitFinalizationSnapshot).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalledWith('FINALIZE_COMPLETE', expect.anything())
    expect(postProcessSpy).not.toHaveBeenCalled()
  })

  it('外层 withRetry 捕获 SOURCE_DRAFT_CHANGED（含 AuthorError 与裸 Error）时立即终止，绝不自动重试空转', async () => {
    mocks.commitFinalizationSnapshot.mockResolvedValue({
      success: false,
      committed: false,
      failure: { code: 'SOURCE_DRAFT_CHANGED' },
    })

    const authoredRun = vi.fn(async () => {
      await new FinalizeChapterCommand({
        draftPath: 'ai-novel://draft/33',
        draftContent: '批量预检正文',
        chapterNumber: 3,
        chapterInfo,
        eventSource: 'batch',
        snapshot: Object.freeze({
          tabId: 'tab-33',
          projectPath: SESSION.projectPath,
          projectSession: SESSION,
          draftId: 33,
          chapterNumber: 3,
          chapterTitle: '雨夜归客',
          content: '批量预检正文',
          contentRevision: 1,
          expectedDraftContentHash: EXPECTED_HASH,
        }),
      }).execute({
        step: {},
        context: contextOf(),
        callbacks: callbacks(),
      })
    })

    const authoredOutcome = await withRetry(authoredRun, 2, '自动定稿', callbacks(), () => false, shown('zh-CN'))
    expect(authoredOutcome).toMatchObject({ ok: false, error: 'SOURCE_DRAFT_CHANGED', attempts: 1 })
    expect(authoredRun).toHaveBeenCalledTimes(1)

    const rawRun = vi.fn(async () => {
      throw new Error('SOURCE_DRAFT_CHANGED')
    })
    const rawOutcome = await withRetry(rawRun, 2, '自动定稿', callbacks(), () => false, shown('zh-CN'))
    expect(rawOutcome).toMatchObject({ ok: false, error: 'SOURCE_DRAFT_CHANGED', attempts: 1 })
    expect(rawRun).toHaveBeenCalledTimes(1)
  })
})

describe('RunFinalizePostProcessCommand 模型解粘与 allowPartialCommit (#1642)', () => {
  it('非批量共享 WorkflowContext 跨章不粘滞 finalizationModelId，且显式 overrideModelId 优先', async () => {
    useLLMStore.setState({
      models: [
        { id: 'model-a', name: '模型 A', purposes: ['generation'] },
        { id: 'model-b', name: '模型 B', purposes: ['generation'] },
        { id: 'model-c', name: '模型 C', purposes: ['generation'] },
      ] as never,
      defaultModelId: 'model-a',
      stageModelIds: { finalization: 'model-a' },
      loaded: true,
    })
    stubIpc({})
    const observedModels: string[] = []
    mocks.runFinalizationGeneration.mockImplementation(async (options: {
      slot: { stepKey: 'chapter_notes' | 'character_cards' }
      modelId: () => string
      onHandle?: (handle: { projectId: string; epoch: string; rootActionId: string; runId: string }, modelId: string) => void
    }) => {
      const id = options.modelId()
      observedModels.push(id)
      options.onHandle?.({ projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'r1', runId: 'run1' }, id)
      return options.slot.stepKey === 'chapter_notes'
        ? { success: true, stepKey: 'chapter_notes', chapterNotes: '要点', factCount: 1, blueprintUpdated: true }
        : { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] }
    })

    const sharedContext = contextOf()
    await new RunFinalizePostProcessCommand({
      project: { path: SESSION.projectPath },
      chapterNumber: 1,
      chapterTitle: '第一章',
      draftId: 10,
      sourceLabel: '第1章定稿',
      finalizedSource: SOURCE,
      skipBlueprintStateCheck: true,
      stepKeys: ['character_cards'],
    }).execute({ step: {}, context: sharedContext, callbacks: callbacks() })
    expect(sharedContext.data.finalizationModelId).toBeUndefined()

    useLLMStore.setState({ stageModelIds: { finalization: 'model-b' } })
    await new RunFinalizePostProcessCommand({
      project: { path: SESSION.projectPath },
      chapterNumber: 2,
      chapterTitle: '第二章',
      draftId: 10,
      sourceLabel: '第2章定稿',
      finalizedSource: SOURCE,
      skipBlueprintStateCheck: true,
      stepKeys: ['character_cards'],
    }).execute({ step: {}, context: sharedContext, callbacks: callbacks() })

    useLLMStore.setState({ stageModelIds: { finalization: 'model-c' } })
    await new RunFinalizePostProcessCommand({
      project: { path: SESSION.projectPath },
      chapterNumber: 3,
      chapterTitle: '第三章',
      draftId: 10,
      sourceLabel: '第3章定稿',
      finalizedSource: SOURCE,
      skipBlueprintStateCheck: true,
      stepKeys: ['character_cards'],
    }).execute({ step: {}, context: sharedContext, callbacks: callbacks() })

    expect(observedModels).toEqual(['model-a', 'model-b', 'model-c'])
  })

  it('skipStepReasons 创建真实 character_cards 步骤行、跳过模型调用并标失败，同时关键步骤照常通过', async () => {
    const markedFailed: Array<[string, string, string]> = []
    let createdSteps: Array<{ key: string }> = []
    const stepsState: Array<{ stepKey: string; label: string; critical: boolean; ok: boolean; errorMsg?: string; attemptCount: number }> = []
    vi.spyOn(ipc, 'invokeWithProjectSession').mockImplementation((async (_session: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'db:continuity-read-source') return { status: 'valid', snapshot: { source: SOURCE, content: '正文', projectionGeneration: 1 } }
      if (channel === 'db:draft-list') return []
      if (channel === 'db:post-process-get-latest-run') return null
      if (channel === 'db:post-process-create-run') {
        const payload = args[0] as { steps: Array<{ key: string; label: string; critical: boolean }> }
        createdSteps = payload.steps
        stepsState.splice(0, stepsState.length, ...payload.steps.map(s => ({ stepKey: s.key, label: s.label, critical: s.critical, ok: false, attemptCount: 0 })))
        return { success: true, id: 'run-cb' }
      }
      if (channel === 'db:post-process-get-steps') return [...stepsState]
      if (channel === 'db:post-process-mark-step-ok') {
        const row = stepsState.find(s => s.stepKey === args[1])
        if (row) row.ok = true
        return { success: true }
      }
      if (channel === 'db:post-process-mark-step-failed') {
        markedFailed.push([String(args[0]), String(args[1]), String(args[2])])
        const row = stepsState.find(s => s.stepKey === args[1])
        if (row) { row.ok = false; row.errorMsg = String(args[2]) }
        return { success: true }
      }
      if (channel === 'kb:import-text') return { success: true, chunkCount: 1, docId: 'doc-1' }
      if (channel === 'db:finalization-link-knowledge-document') return { success: true }
      return undefined
    }) as never)
    mocks.runFinalizationGeneration.mockResolvedValue({ success: true, stepKey: 'chapter_notes', chapterNotes: '要点', factCount: 1, blueprintUpdated: true })

    const status = await new RunFinalizePostProcessCommand({
      project: { path: SESSION.projectPath },
      chapterNumber: 4,
      chapterTitle: '第四章',
      draftId: 10,
      sourceLabel: '第4章作者原稿定稿',
      finalizedSource: SOURCE,
      stopOnFailure: true,
      skipBlueprintStateCheck: true,
      skipStepReasons: { character_cards: 'FINALIZED_CHARACTER_EVIDENCE_MISSING' },
    }).execute({ step: {}, context: contextOf(), callbacks: callbacks() })

    expect(createdSteps.map(s => s.key)).toEqual(['kb_import', 'chapter_notes', 'character_cards'])
    expect(mocks.runFinalizationGeneration).toHaveBeenCalledTimes(1)
    expect(mocks.runFinalizationGeneration.mock.calls[0]?.[0]).toMatchObject({ slot: { stepKey: 'chapter_notes' } })
    expect(markedFailed).toEqual([['run-cb', 'character_cards', 'FINALIZED_CHARACTER_EVIDENCE_MISSING']])
    expect(status.allCriticalPassed).toBe(true)
    expect(status.steps.character_cards?.ok).toBe(false)
  })

  it('allowPartialCommit 仅透传给 character_cards，记录人话部分完成日志并触发回调；默认调用不开启', async () => {
    stubIpc({})
    const partialCallback = vi.fn()
    mocks.runFinalizationGeneration.mockImplementation(async (options: { slot: { stepKey: string }; allowPartialCommit?: boolean }) => (
      options.slot.stepKey === 'chapter_notes'
        ? { success: true, stepKey: 'chapter_notes', chapterNotes: '要点', factCount: 1, blueprintUpdated: true }
        : {
          success: true,
          stepKey: 'character_cards',
          applied: 1,
          unchanged: 0,
          candidates: [],
          unresolved: [],
          ...(options.allowPartialCommit
            ? { partialRepair: { recordId: 'fcr:fin-1', failedCount: 2, failedItems: [] } }
            : {}),
        }
    ))

    const cb = callbacks()
    await new RunFinalizePostProcessCommand({
      project: { path: SESSION.projectPath },
      chapterNumber: 1,
      chapterTitle: '第一章',
      draftId: 10,
      sourceLabel: '第1章定稿',
      finalizedSource: SOURCE,
      skipBlueprintStateCheck: true,
      allowPartialCommit: true,
      onCharacterPartialRepair: partialCallback,
      stepKeys: ['chapter_notes', 'character_cards'],
    }).execute({ step: {}, context: contextOf(), callbacks: cb })

    expect(mocks.runFinalizationGeneration.mock.calls[0]?.[0]).not.toHaveProperty('allowPartialCommit')
    expect(mocks.runFinalizationGeneration.mock.calls[1]?.[0]).toMatchObject({ allowPartialCommit: true })
    expect(partialCallback).toHaveBeenCalledWith({ recordId: 'fcr:fin-1', failedCount: 2, failedItems: [] })
    expect(cb.log.mock.calls.map(([line]) => String(line)).join('\n')).toContain('第 1 章角色状态部分完成：已保留有效更新，另有 2 项记入待修清单')

    mocks.runFinalizationGeneration.mockClear()
    await new RunFinalizePostProcessCommand({
      project: { path: SESSION.projectPath },
      chapterNumber: 1,
      chapterTitle: '第一章',
      draftId: 10,
      sourceLabel: '第1章定稿',
      finalizedSource: SOURCE,
      skipBlueprintStateCheck: true,
      stepKeys: ['character_cards'],
    }).execute({ step: {}, context: contextOf(), callbacks: callbacks() })
    expect(mocks.runFinalizationGeneration.mock.calls[0]?.[0]).not.toHaveProperty('allowPartialCommit')
  })
})
