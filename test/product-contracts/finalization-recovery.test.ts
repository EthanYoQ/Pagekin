import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  runFinalizationGeneration: vi.fn(),
}))

vi.mock('../../src/services/finalization-generation', () => ({
  runFinalizationGeneration: mocks.runFinalizationGeneration,
}))

import { ipc } from '../../src/services/ipc-client'
import { useLLMStore } from '../../src/stores/llm-store'
import { useProjectStore } from '../../src/stores/project-store'
import { useWorkflowStore, type WorkflowContext } from '../../src/stores/workflow-store'
import { RunFinalizePostProcessCommand } from '../../src/services/workflows/commands/finalize-chapter.command'
import {
  runPostProcessPipeline,
  withRetry,
  type PostProcessStep,
} from '../../src/services/workflows/workflow-utils'
import {
  canAutomaticallyRetryFinalizationStep,
  planFinalizationRetry,
} from '../../src/shared/finalization-step-error'
import { shown } from '../../src/i18n/__tests__/shown-locale'
import type { FinalizationGenerationRecovery } from '../../src/shared/finalization-generation'

const SESSION = { projectId: 'contract-proj', leaseId: 'contract-lease', projectPath: 'C:/book-contract' }
const SOURCE = {
  draftId: 10,
  finalizationId: 'fin-contract-1',
  chapterNumber: 1,
  contentHash: 'a'.repeat(64),
}

function makeCallbacks() {
  return {
    log: vi.fn(),
    setProgress: vi.fn(),
    appendText: vi.fn(),
  }
}

function makeContext(overrides: Partial<WorkflowContext> = {}): WorkflowContext {
  return {
    runId: 'run-contract-finalization',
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
  failureCode?: string | null
  finishReason?: 'stop' | null
  compositionEligible?: boolean
  refreshMode?: true
  latestRefresh?: FinalizationGenerationRecovery['latestRefresh']
}): FinalizationGenerationRecovery {
  const handle = {
    projectId: SESSION.projectId,
    epoch: SESSION.leaseId,
    rootActionId: 'root-contract-1',
    runId: options.runId,
  }
  const candidate = {
    ...handle,
    artifactId: `art-${options.runId}`,
    revision: 1,
    textHash: 'b'.repeat(64),
    text: options.stepKey === 'chapter_notes' ? '第一章剧情要点' : '{"updates":[]}',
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
    latestAttempt: {
      attemptId: `att-${options.runId}`,
      inFlight: false,
      finishReason: options.finishReason === undefined ? 'stop' : options.finishReason,
      failureCode: options.failureCode === undefined ? null : options.failureCode,
    },
    view,
    modelId: 'model-contract',
    context,
    sourceStatus: 'current',
    ...(options.latestRefresh ? { latestRefresh: options.latestRefresh } : {}),
  }
}

function stubFinalizationIpc(
  recoveryByStep: Partial<Record<'chapter_notes' | 'character_cards', FinalizationGenerationRecovery>>,
  initialSteps: Array<Record<string, unknown>> = [],
) {
  const stepRows: Array<Record<string, unknown>> = [...initialSteps]
  return vi.spyOn(ipc, 'invokeWithProjectSession').mockImplementation(async (_session, channel, ...args) => {
    if (channel === 'db:continuity-read-source') {
      return {
        status: 'valid',
        snapshot: { source: SOURCE, content: '定稿正文', chapterTitle: '第一章', projectionGeneration: 1 },
      } as never
    }
    if (channel === 'db:draft-list') return [] as never
    if (channel === 'db:post-process-get-latest-run') {
      return (stepRows.length > 0 ? { id: 1 } : null) as never
    }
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
    throw new Error(`Unexpected IPC channel: ${String(channel)}`)
  })
}

function assertDynamicRetryRunIdSequence(
  observedRetryRunIds: readonly (string | undefined)[],
  expectedSequence: readonly (string | undefined)[],
): void {
  expect(observedRetryRunIds).toEqual(expectedSequence)
}

async function runPre1620StaticSnapshotMutant(
  initialRetryRunId: string | undefined,
  latestAfterDropRunId: string,
): Promise<(string | undefined)[]> {
  const staticExplicitRunId = initialRetryRunId
  const usedRetryRunIds: (string | undefined)[] = []
  let latestPersistedRunId = initialRetryRunId
  for (let attempt = 0; attempt < 2; attempt += 1) {
    usedRetryRunIds.push(staticExplicitRunId)
    if (attempt === 0) latestPersistedRunId = latestAfterDropRunId
  }
  expect(latestPersistedRunId).toBe(latestAfterDropRunId)
  return usedRetryRunIds
}

beforeEach(() => {
  vi.restoreAllMocks()
  mocks.runFinalizationGeneration.mockReset()
  useProjectStore.setState({
    currentProject: {
      id: SESSION.projectId,
      sessionLease: SESSION.leaseId,
      path: SESSION.projectPath,
      novelConfig: {},
    } as never,
  })
  useLLMStore.setState({
    models: [{ id: 'model-contract', name: '契约模型', purposes: ['generation'] } as never],
    defaultModelId: 'model-contract',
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

describe('product contract: finalization-recovery (#1620)', () => {
  it('[finalization.dynamic-latest-run-id] skips pre-read on fresh attempt and dynamically resolves latest retryRunId after stream drop', async () => {
    const recoveries: Partial<Record<'chapter_notes' | 'character_cards', FinalizationGenerationRecovery>> = {}
    const ipcSpy = stubFinalizationIpc(recoveries)
    let notesAttempt = 0
    mocks.runFinalizationGeneration.mockImplementation(async ({ slot }: { slot: { stepKey: 'chapter_notes' | 'character_cards' } }) => {
      if (slot.stepKey === 'chapter_notes' && ++notesAttempt === 1) {
        recoveries.chapter_notes = makeRecovery({
          stepKey: 'chapter_notes',
          runId: 'notes-failed-1',
          failureCode: 'NETWORK_ERROR',
          finishReason: null,
          compositionEligible: false,
        })
        throw new Error('FINALIZATION_GENERATION_INCOMPLETE')
      }
      return slot.stepKey === 'chapter_notes'
        ? { success: true, stepKey: 'chapter_notes', chapterNotes: '要点', factCount: 1, blueprintUpdated: true }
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

    await cmd.execute({ step: {}, context: makeContext(), callbacks: makeCallbacks() })

    const retryRunIds = mocks.runFinalizationGeneration.mock.calls.map(
      call => (call[0] as { retryRunId?: string }).retryRunId,
    )
    assertDynamicRetryRunIdSequence(retryRunIds, [undefined, 'notes-failed-1', undefined])
    const readCalls = ipcSpy.mock.calls.filter(call => call[1] === 'finalization-generation:read')
    expect(readCalls).toHaveLength(1)

    const historicalStatic = await runPre1620StaticSnapshotMutant(undefined, 'notes-failed-1')
    expect(() => assertDynamicRetryRunIdSequence(historicalStatic, [undefined, 'notes-failed-1'])).toThrow()
  })

  it('[finalization.unified-retry-policy] aligns planFinalizationRetry, canAutomaticallyRetryFinalizationStep, and withRetry across failure classes', async () => {
    const manualOrNonRetryable = [
      'GENERATION_REASONING_LIMIT_EXCEEDED',
      'ROOT_BUDGET_EXHAUSTED',
      'GENERATION_CONTEXT_LENGTH_EXCEEDED',
      'GENERATION_PROVIDER_AUTH_FAILED',
      'GENERATION_PROVIDER_NO_BALANCE',
      'FINALIZATION_GENERATION_CONTENT_FILTERED',
      'GENERATION_FINALIZATION_SOURCE_CHANGED',
    ] as const

    for (const code of manualOrNonRetryable) {
      expect(canAutomaticallyRetryFinalizationStep(code, 'chapter_notes')).toBe(false)
      const stepFn = vi.fn(async () => {
        throw new Error(code)
      })
      const outcome = await withRetry(
        stepFn,
        2,
        '章节剧情要点',
        makeCallbacks(),
        () => false,
        shown('zh-CN'),
        { stepKey: 'chapter_notes', completedSteps: {} },
      )
      expect(outcome.ok).toBe(false)
      expect(stepFn).toHaveBeenCalledTimes(1)
    }

    expect(canAutomaticallyRetryFinalizationStep('FINALIZATION_GENERATION_INCOMPLETE', 'chapter_notes')).toBe(true)
    expect(canAutomaticallyRetryFinalizationStep('POST_PROCESS_INTERRUPTED', 'character_cards')).toBe(true)

    let transientAttempts = 0
    const transientOutcome = await withRetry(
      async () => {
        transientAttempts += 1
        if (transientAttempts === 1) throw new Error('FINALIZATION_GENERATION_INCOMPLETE')
      },
      2,
      '章节剧情要点',
      makeCallbacks(),
      () => false,
      shown('zh-CN'),
      { stepKey: 'chapter_notes', completedSteps: {} },
    )
    expect(transientOutcome.ok).toBe(true)
    expect(transientAttempts).toBe(2)

    const dependencyPlan = planFinalizationRetry({
      chapter_notes: { ok: true },
      character_cards: { ok: false, error: 'GENERATION_FINALIZATION_PREDECESSOR_REQUIRED' },
    })
    expect(dependencyPlan.rows.get('character_cards')).toEqual(['chapter_notes', 'character_cards'])
    expect(
      canAutomaticallyRetryFinalizationStep('GENERATION_FINALIZATION_PREDECESSOR_REQUIRED', 'character_cards', {
        chapter_notes: { ok: true },
      }),
    ).toBe(false)
  })

  it('[finalization.no-stale-run-id-reuse] advances retryRunId from notes-run-0 to notes-run-1 on consecutive drops (pre-#1620 negative control)', async () => {
    const recoveries: Partial<Record<'chapter_notes' | 'character_cards', FinalizationGenerationRecovery>> = {
      chapter_notes: makeRecovery({
        stepKey: 'chapter_notes',
        runId: 'notes-run-0',
        failureCode: 'NETWORK_ERROR',
        finishReason: null,
        compositionEligible: false,
      }),
    }
    stubFinalizationIpc(recoveries)
    let attempts = 0
    mocks.runFinalizationGeneration.mockImplementation(async () => {
      if (++attempts === 1) {
        recoveries.chapter_notes = makeRecovery({
          stepKey: 'chapter_notes',
          runId: 'notes-run-1',
          failureCode: 'NETWORK_ERROR',
          finishReason: null,
          compositionEligible: false,
        })
        throw new Error('FINALIZATION_GENERATION_INCOMPLETE')
      }
      return { success: true, stepKey: 'chapter_notes', chapterNotes: '要点', factCount: 1, blueprintUpdated: true }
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

    await cmd.execute({ step: {}, context: makeContext(), callbacks: makeCallbacks() })

    const observed = mocks.runFinalizationGeneration.mock.calls.map(
      call => (call[0] as { retryRunId?: string }).retryRunId,
    )
    assertDynamicRetryRunIdSequence(observed, ['notes-run-0', 'notes-run-1'])

    const historicalStale = await runPre1620StaticSnapshotMutant('notes-run-0', 'notes-run-1')
    expect(historicalStale).toEqual(['notes-run-0', 'notes-run-0'])
    expect(() => assertDynamicRetryRunIdSequence(historicalStale, ['notes-run-0', 'notes-run-1'])).toThrow()
  })

  it('[finalization.no-duplicate-side-effects] skips already-succeeded steps on resume and avoids duplicate generation on uncommitted stop or reusable refresh', async () => {
    const recoveries: Partial<Record<'chapter_notes' | 'character_cards', FinalizationGenerationRecovery>> = {}
    stubFinalizationIpc(recoveries)
    let commitAttempts = 0
    mocks.runFinalizationGeneration.mockImplementation(async () => {
      if (++commitAttempts === 1) {
        recoveries.chapter_notes = makeRecovery({
          stepKey: 'chapter_notes',
          runId: 'notes-completed-uncommitted',
          failureCode: null,
          finishReason: 'stop',
        })
        throw new Error('SQLITE_BUSY')
      }
      return { success: true, stepKey: 'chapter_notes', chapterNotes: '要点', factCount: 1, blueprintUpdated: true }
    })

    const commitRetryCmd = new RunFinalizePostProcessCommand({
      project: { path: SESSION.projectPath },
      chapterNumber: 1,
      chapterTitle: '第一章',
      draftId: 10,
      sourceLabel: '第1章定稿',
      finalizedSource: SOURCE,
      skipBlueprintStateCheck: true,
      stepKeys: ['chapter_notes'],
    })
    await commitRetryCmd.execute({ step: {}, context: makeContext(), callbacks: makeCallbacks() })
    expect(mocks.runFinalizationGeneration).toHaveBeenCalledTimes(2)
    expect((mocks.runFinalizationGeneration.mock.calls[0]?.[0] as { retryRunId?: string }).retryRunId).toBeUndefined()
    expect((mocks.runFinalizationGeneration.mock.calls[1]?.[0] as { retryRunId?: string }).retryRunId).toBeUndefined()

    vi.restoreAllMocks()
    const kbImportExec = vi.fn(async () => {})
    const notesExec = vi.fn(async () => {})
    const cardsExec = vi.fn(async () => {})
    stubFinalizationIpc({}, [
      { stepKey: 'kb_import', label: '导入知识库', critical: true, ok: true, attemptCount: 1 },
      { stepKey: 'chapter_notes', label: '章节剧情要点', critical: true, ok: true, attemptCount: 1 },
      { stepKey: 'character_cards', label: '角色状态更新', critical: false, ok: false, errorMsg: 'POST_PROCESS_INTERRUPTED', attemptCount: 1 },
    ])

    const pipelineSteps: PostProcessStep[] = [
      { key: 'kb_import', label: '导入知识库', critical: true, executor: kbImportExec },
      { key: 'chapter_notes', label: '章节剧情要点', critical: true, executor: notesExec },
      { key: 'character_cards', label: '角色状态更新', critical: false, executor: cardsExec },
    ]
    const pipelineStatus = await runPostProcessPipeline(
      SESSION.projectPath,
      'chapter-1',
      '第1章定稿',
      pipelineSteps,
      makeCallbacks(),
      {
        onlyFailed: true,
        projectSession: SESSION,
      },
    )
    expect(kbImportExec).not.toHaveBeenCalled()
    expect(notesExec).not.toHaveBeenCalled()
    expect(cardsExec).toHaveBeenCalledTimes(1)
    expect(pipelineStatus.steps.character_cards?.ok).toBe(true)

    vi.restoreAllMocks()
    mocks.runFinalizationGeneration.mockReset()
    const refreshBase = makeRecovery({ stepKey: 'chapter_notes', runId: 'refresh-run-1', refreshMode: true })
    stubFinalizationIpc({
      chapter_notes: {
        ...refreshBase,
        latestRefresh: {
          attemptCount: refreshBase.attemptCount,
          latestAttempt: refreshBase.latestAttempt,
          view: refreshBase.view,
          modelId: refreshBase.modelId,
          context: refreshBase.context,
          sourceStatus: refreshBase.sourceStatus,
          state: 'failed',
          failureCode: null,
        },
      },
    })
    mocks.runFinalizationGeneration.mockResolvedValue({
      success: true,
      stepKey: 'chapter_notes',
      chapterNotes: '刷新要点',
      factCount: 1,
      blueprintUpdated: true,
    })

    const refreshCmd = new RunFinalizePostProcessCommand({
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
    await refreshCmd.execute({
      step: {},
      context: makeContext({
        data: { generationBatchId: 'batch-1' },
        mainGenerationRootHandle: {
          projectId: SESSION.projectId,
          epoch: SESSION.leaseId,
          rootActionId: 'batch-root',
          runId: 'batch-run',
        },
      }),
      callbacks: makeCallbacks(),
    })

    expect(mocks.runFinalizationGeneration).toHaveBeenCalledTimes(1)
    const refreshCall = mocks.runFinalizationGeneration.mock.calls[0]?.[0] as Record<string, unknown>
    expect(refreshCall.refreshMode).toBe(true)
    expect(refreshCall.retryRunId).toBeUndefined()
    expect(refreshCall.retryOf).toBeUndefined()
    expect(refreshCall.parentRootActionId).toBeUndefined()
  })
})
