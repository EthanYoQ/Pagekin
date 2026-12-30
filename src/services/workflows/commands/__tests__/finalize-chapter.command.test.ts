import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  runFinalizationGeneration: vi.fn(),
}))

vi.mock('../../../finalization-generation', () => ({
  runFinalizationGeneration: mocks.runFinalizationGeneration,
}))

import { ipc } from '../../../ipc-client'
import { useLLMStore } from '../../../../stores/llm-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore, type WorkflowContext } from '../../../../stores/workflow-store'
import { RunFinalizePostProcessCommand } from '../finalize-chapter.command'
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
