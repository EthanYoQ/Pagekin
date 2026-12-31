import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeProjectDatabase, getProjectDb } from '../../electron/database'
import { DraftRepository } from '../../electron/repositories/draft-repository'
import { PostProcessRepository } from '../../electron/repositories/post-process-repository'
import { ProjectCoreRepository } from '../../electron/repositories/project-core-repository'
import { SummaryRepository } from '../../electron/repositories/summary-repository'
import { CharacterRepository } from '../../electron/repositories/character-repository'
import { CharacterRosterRepository } from '../../electron/repositories/character-roster-repository'
import { createMainGenerationOwner } from '../../electron/services/main-generation-owner'
import { ModelExecutionLeaseRegistry } from '../../electron/services/model-execution-lease'
import { readMainGenerationPolicy } from '../../electron/services/main-generation-plan'
import { buildGenerationSourceBinding, rebuildGenerationSourceBinding } from '../../electron/services/generation-source-binding'
import { deactivateProjectData } from '../../electron/services/project-data-locator'
import { removeDirectoryWithWindowsRetry } from '../../electron/utils/remove-directory'
import { openCanonicalProjectFixture } from '../helpers/canonical-project-fixture'
import { generationOutputContract } from '../../src/shared/generation-owner-contract'
import { getBuiltinPromptTemplate } from '../../src/services/builtin-prompt-templates'
import { runFinalizationGeneration } from '../../src/services/finalization-generation'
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
  POST_PROCESS_INTERRUPTED,
  canAutomaticallyRetryFinalizationStep,
  planFinalizationRetry,
} from '../../src/shared/finalization-step-error'
import { shown } from '../../src/i18n/__tests__/shown-locale'
import type { ModelProfile } from '../../src/shared/ipc-channels'
import type { FinalizationGenerationSlot } from '../../src/shared/finalization-generation'

const CACHE_ROOT = path.resolve('.runtime', '.cache')
const PROJECT_ID = 'contract-fin-proj'
const LEASE_ID = 'contract-fin-lease'
const DRAFT_ID = 7
const CHAPTER_CONTENT = '第一章定稿正文：主角在雨夜抵达北塔并解开封印。'
const CHAPTER_HASH = createHash('sha256').update(CHAPTER_CONTENT, 'utf8').digest('hex')
const SOURCE = {
  draftId: DRAFT_ID,
  finalizationId: `finalization-${DRAFT_ID}`,
  chapterNumber: 1,
  contentHash: CHAPTER_HASH,
}

const VALID_NOTES_TEXT = '主角在雨夜抵达北塔并解开封印。'
const REFRESHED_NOTES_TEXT = '刷新后的第一章剧情要点：主角破开北塔第二重封印。'

type DispatchAction = (callIndex: number) => 'drop-socket' | { content: string; finishReason: 'stop' }

interface FinalizationHarness {
  projectPath: string
  owner: ReturnType<typeof createMainGenerationOwner>
  beginCalls: Array<Record<string, unknown>>
  readCalls: number
  executeCalls: number
  commitCalls: number
  dispatchCalls: number
  setDispatch: (fn: DispatchAction) => void
  setCommitFailures: (count: number) => void
  context: (overrides?: Partial<WorkflowContext>) => WorkflowContext
}

let activeProjectPath = ''

beforeAll(() => {
  fs.mkdirSync(CACHE_ROOT, { recursive: true })
})

function makeCallbacks() {
  return {
    log: vi.fn(),
    setProgress: vi.fn(),
    appendText: vi.fn(),
  }
}

function createRealFinalizationHarness(): FinalizationHarness {
  const projectPath = fs.mkdtempSync(path.join(CACHE_ROOT, 'contract-finalization-'))
  activeProjectPath = projectPath
  openCanonicalProjectFixture(projectPath)
  const db = getProjectDb()!
  db.prepare("INSERT OR IGNORE INTO project_core (id, project_name, writing_language) VALUES ('main', '契约测试书', 'zh-CN')").run()
  db.prepare('INSERT INTO contents (id, body) VALUES (?, ?)').run(DRAFT_ID, CHAPTER_CONTENT)
  db.prepare(`
    INSERT INTO drafts_all (id, chapter_number, version, status, content_id, word_count)
    VALUES (?, 1, 1, 'finalized', ?, ?)
  `).run(DRAFT_ID, DRAFT_ID, CHAPTER_CONTENT.length)
  db.prepare(`
    INSERT INTO finalization_outbox_all (
      finalization_id, draft_id, chapter_number, chapter_title, content_hash,
      content_revision, content_snapshot, target_file_name, publication_status
    ) VALUES (?, ?, 1, '第一章', ?, 1, ?, 'chapter-1.txt', 'published')
  `).run(SOURCE.finalizationId, DRAFT_ID, CHAPTER_HASH, CHAPTER_CONTENT)

  const model: ModelProfile = {
    id: 'model-contract',
    name: '契约模型',
    provider: 'openai',
    protocol: 'openai',
    modelName: 'gpt-4.1',
    apiKey: 'synthetic-key',
    baseUrl: 'https://api.openai.com/v1',
    temperature: 0.7,
    maxTokens: 2048,
    purposes: ['generation'],
  }

  let dispatchAction: DispatchAction = () => ({ content: VALID_NOTES_TEXT, finishReason: 'stop' })
  let commitFailuresRemaining = 0
  let dispatchCalls = 0
  let readCalls = 0
  let executeCalls = 0
  let commitCalls = 0
  const beginCalls: Array<Record<string, unknown>> = []

  const bindingDeps = {
    db,
    projectStorageRoot: projectPath,
    globalDataRoot: projectPath,
    readBuiltinPrompt: (key: string, language: 'zh-CN' | 'en-US') => JSON.stringify(getBuiltinPromptTemplate(key, language)),
  }
  const loadModel = (id: string) => (id === model.id ? model : null)
  const owner = createMainGenerationOwner({
    database: db,
    projectId: PROJECT_ID,
    epoch: LEASE_ID,
    assertCurrent: () => {},
    leases: new ModelExecutionLeaseRegistry({ loadModel }),
    loadModel,
    dispatch: (_request, options) => new Promise((resolve, reject) => {
      dispatchCalls += 1
      const decision = dispatchAction(dispatchCalls)
      if (decision === 'drop-socket') {
        options.onDiagnostics?.({
          startedAt: 1,
          elapsedMs: 40,
          httpStatus: 200,
          phase: 'stream',
          endReason: 'failed',
          errorCode: 'UND_ERR_SOCKET',
          causeCode: 'UND_ERR_SOCKET',
          visibleEvents: 0,
          reasoningEvents: 0,
          firstResponseMs: 10,
          lastResponseMs: 40,
          lastOutputMs: null,
        })
        const socketErr = Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' })
        reject(new TypeError('terminated', { cause: socketErr }))
        return
      }
      options.onVisible({ kind: 'delta', text: decision.content })
      resolve({ finishReason: decision.finishReason, usage: null })
    }),
    buildBinding: (selection, modelReceipt, policy) => buildGenerationSourceBinding(bindingDeps, {
      ...selection,
      projectId: PROJECT_ID,
      epoch: LEASE_ID,
      modelReceipt,
      policy,
      outputContract: generationOutputContract(selection),
    }).binding,
    rebuildBinding: (previous, modelReceipt) => rebuildGenerationSourceBinding(
      bindingDeps,
      previous,
      LEASE_ID,
      modelReceipt,
      readMainGenerationPolicy(previous.sourceManifest.policy),
    ).binding,
  })

  vi.stubGlobal('window', {
    aiNovelAPI: {
      invoke: async (channel: string, ...args: unknown[]) => {
        switch (channel) {
          case 'finalization-generation:read':
            readCalls += 1
            return owner.readFinalizationGeneration(args[0] as Parameters<typeof owner.readFinalizationGeneration>[0])
          case 'finalization-generation:begin':
            beginCalls.push(structuredClone(args[0]) as Record<string, unknown>)
            return owner.beginFinalizationGeneration(args[0] as Parameters<typeof owner.beginFinalizationGeneration>[0])
          case 'finalization-generation:execute':
            executeCalls += 1
            return owner.executeFinalizationGeneration(args[0] as Parameters<typeof owner.executeFinalizationGeneration>[0])
          case 'finalization-generation:cancel':
            return owner.cancelFinalizationGeneration(args[0] as Parameters<typeof owner.cancelFinalizationGeneration>[0])
          case 'finalization-generation:commit':
            commitCalls += 1
            if (commitFailuresRemaining > 0) {
              commitFailuresRemaining -= 1
              throw new Error(POST_PROCESS_INTERRUPTED)
            }
            return owner.commitFinalizationGeneration(args[0] as Parameters<typeof owner.commitFinalizationGeneration>[0])
          case 'db:continuity-read-source':
            return SummaryRepository.readFinalizedSource(Number(args[0]))
          case 'db:draft-list':
            return DraftRepository.listByChapter(Number(args[0]))
          case 'db:project-core-get':
            return ProjectCoreRepository.get()
          case 'db:character-get-all':
            return CharacterRepository.getAll()
          case 'db:character-roster-read':
            return CharacterRosterRepository.read()
          case 'db:post-process-get-latest-run':
            return PostProcessRepository.getLatestRun(String(args[0]), String(args[1]))
          case 'db:post-process-create-run':
            return {
              success: true,
              id: PostProcessRepository.createRun(args[0] as Parameters<typeof PostProcessRepository.createRun>[0]),
            }
          case 'db:post-process-get-steps':
            return PostProcessRepository.getSteps(String(args[0]))
          case 'db:post-process-mark-step-ok':
            PostProcessRepository.markStepOk(String(args[0]), String(args[1]))
            return { success: true }
          case 'db:post-process-mark-step-failed':
            PostProcessRepository.markStepFailed(String(args[0]), String(args[1]), String(args[2]))
            return { success: true }
          default:
            throw new Error(`Unexpected IPC channel: ${channel}`)
        }
      },
      on: vi.fn(),
      once: vi.fn(),
      send: vi.fn(),
    },
  })

  useProjectStore.setState({
    currentProject: {
      id: PROJECT_ID,
      sessionLease: LEASE_ID,
      path: projectPath,
      novelConfig: {},
    } as never,
  })
  useLLMStore.setState({
    models: [model],
    defaultModelId: model.id,
    stageModelIds: {},
    loaded: true,
  })
  useWorkflowStore.setState({ activeRuns: [], history: [] })

  const session = { projectId: PROJECT_ID, leaseId: LEASE_ID, projectPath }
  return {
    projectPath,
    owner,
    beginCalls,
    get readCalls() {
      return readCalls
    },
    get executeCalls() {
      return executeCalls
    },
    get commitCalls() {
      return commitCalls
    },
    get dispatchCalls() {
      return dispatchCalls
    },
    setDispatch: fn => {
      dispatchAction = fn
    },
    setCommitFailures: count => {
      commitFailuresRemaining = count
    },
    context: (overrides = {}) => ({
      runId: 'run-contract-finalization',
      projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      data: {},
      cancelled: false,
      ...overrides,
    }),
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useProjectStore.setState({ currentProject: null })
  useLLMStore.setState({ models: [], defaultModelId: null, stageModelIds: {}, loaded: false })
  useWorkflowStore.setState({ activeRuns: [], history: [] })
  if (activeProjectPath) {
    const dir = activeProjectPath
    activeProjectPath = ''
    try {
      closeProjectDatabase()
    } finally {
      deactivateProjectData(dir)
      await removeDirectoryWithWindowsRetry(dir)
    }
  }
})

describe('product contract: finalization-recovery (#1620)', () => {
  it('[finalization.dynamic-latest-run-id] skips pre-read on fresh attempt and dynamically resolves latest retryRunId through real owner after stream drop', async () => {
    const harness = createRealFinalizationHarness()
    let readCallsAtFirstDispatch = -1
    harness.setDispatch(call => {
      if (call === 1) {
        readCallsAtFirstDispatch = harness.readCalls
        return 'drop-socket'
      }
      return { content: VALID_NOTES_TEXT, finishReason: 'stop' }
    })

    const cmd = new RunFinalizePostProcessCommand({
      project: { path: harness.projectPath },
      chapterNumber: 1,
      chapterTitle: '第一章',
      draftId: DRAFT_ID,
      sourceLabel: '第1章定稿',
      finalizedSource: SOURCE,
      skipBlueprintStateCheck: true,
      stepKeys: ['chapter_notes'],
    })

    const status = await cmd.execute({ step: {}, context: harness.context(), callbacks: makeCallbacks() })
    expect(status.steps.chapter_notes?.ok).toBe(true)
    expect(readCallsAtFirstDispatch).toBe(1)
    expect(harness.readCalls).toBe(3)
    expect(harness.dispatchCalls).toBe(2)
    expect(harness.beginCalls).toHaveLength(2)
    expect(harness.beginCalls[0]?.retryRunId).toBeUndefined()
    expect(typeof harness.beginCalls[1]?.retryRunId).toBe('string')
    expect((harness.beginCalls[1]?.retryRunId as string).length).toBeGreaterThan(0)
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

  it('[finalization.no-stale-run-id-reuse] advances retryRunId across consecutive failed runs and proves real production rejects stale pre-#1620 retryRunId', async () => {
    const harness = createRealFinalizationHarness()
    const slot: FinalizationGenerationSlot = { source: SOURCE, stepKey: 'chapter_notes' }
    harness.setDispatch(() => 'drop-socket')

    const seedRun0 = harness.owner.beginFinalizationGeneration({ slot, modelId: 'model-contract' })
    await harness.owner.executeFinalizationGeneration({ handle: seedRun0.view.handle })
    const run0Id = seedRun0.view.handle.runId

    const seedRun1 = harness.owner.beginFinalizationGeneration({ slot, modelId: 'model-contract', retryRunId: run0Id })
    await harness.owner.executeFinalizationGeneration({ handle: seedRun1.view.handle })
    const run1Id = seedRun1.view.handle.runId
    expect(run1Id).not.toBe(run0Id)

    const session = { projectId: PROJECT_ID, leaseId: LEASE_ID, projectPath: harness.projectPath }
    const dispatchesBeforeStale = harness.dispatchCalls
    await expect(runFinalizationGeneration({
      session,
      slot,
      modelId: () => 'model-contract',
      retryRunId: run0Id,
      cancelled: () => false,
    })).rejects.toThrow('FINALIZATION_GENERATION_ARTIFACT_REQUIRED')
    expect(harness.dispatchCalls).toBe(dispatchesBeforeStale)

    let cmdAttempts = 0
    harness.setDispatch(() => {
      cmdAttempts += 1
      return cmdAttempts === 1 ? 'drop-socket' : { content: VALID_NOTES_TEXT, finishReason: 'stop' }
    })

    const cmd = new RunFinalizePostProcessCommand({
      project: { path: harness.projectPath },
      chapterNumber: 1,
      chapterTitle: '第一章',
      draftId: DRAFT_ID,
      sourceLabel: '第1章定稿',
      finalizedSource: SOURCE,
      retryInvalidResult: true,
      skipBlueprintStateCheck: true,
      stepKeys: ['chapter_notes'],
    })

    const beforeCommandBegins = harness.beginCalls.length
    const status = await cmd.execute({ step: {}, context: harness.context(), callbacks: makeCallbacks() })
    expect(status.steps.chapter_notes?.ok).toBe(true)

    const cmdBegins = harness.beginCalls.slice(beforeCommandBegins)
    expect(cmdBegins).toHaveLength(2)
    expect(cmdBegins[0]?.retryRunId).toBe(run1Id)
    expect(cmdBegins[1]?.retryRunId).toBeTruthy()
    expect(cmdBegins[1]?.retryRunId).not.toBe(run1Id)
    expect(cmdBegins[1]?.retryRunId).not.toBe(run0Id)
  })

  it('[finalization.no-duplicate-side-effects] executes zero duplicate model dispatches on uncommitted stop or reusable refresh and skips already-succeeded pipeline steps', async () => {
    const harness = createRealFinalizationHarness()
    harness.setCommitFailures(1)

    const commitRetryCmd = new RunFinalizePostProcessCommand({
      project: { path: harness.projectPath },
      chapterNumber: 1,
      chapterTitle: '第一章',
      draftId: DRAFT_ID,
      sourceLabel: '第1章定稿',
      finalizedSource: SOURCE,
      skipBlueprintStateCheck: true,
      stepKeys: ['chapter_notes'],
    })
    const commitRetryStatus = await commitRetryCmd.execute({
      step: {},
      context: harness.context(),
      callbacks: makeCallbacks(),
    })
    expect(commitRetryStatus.steps.chapter_notes?.ok).toBe(true)
    expect(harness.dispatchCalls).toBe(1)
    expect(harness.executeCalls).toBe(1)
    expect(harness.commitCalls).toBe(2)

    const slot: FinalizationGenerationSlot = { source: SOURCE, stepKey: 'chapter_notes' }
    const session = { projectId: PROJECT_ID, leaseId: LEASE_ID, projectPath: harness.projectPath }
    const initialRunId = harness.owner.readFinalizationGeneration({ slot })?.view.handle.runId
    harness.setDispatch(() => ({ content: REFRESHED_NOTES_TEXT, finishReason: 'stop' }))
    harness.setCommitFailures(1)
    let pendingRefreshRunId = ''
    await expect(runFinalizationGeneration({
      session,
      slot,
      modelId: () => 'model-contract',
      refreshMode: true,
      cancelled: () => false,
      onHandle: handle => {
        pendingRefreshRunId = handle.runId
      },
    })).rejects.toThrow(POST_PROCESS_INTERRUPTED)
    expect(pendingRefreshRunId).toBeTruthy()
    expect(pendingRefreshRunId).not.toBe(initialRunId)
    expect(harness.dispatchCalls).toBe(2)
    expect(harness.executeCalls).toBe(2)
    expect(harness.commitCalls).toBe(3)

    const beginCallsBeforeReuse = harness.beginCalls.length
    let reusedRefreshRunId = ''
    const reusedRefreshEffect = await runFinalizationGeneration({
      session,
      slot,
      modelId: () => 'model-contract',
      refreshMode: true,
      cancelled: () => false,
      onHandle: handle => {
        reusedRefreshRunId = handle.runId
      },
    })
    expect(harness.beginCalls).toHaveLength(beginCallsBeforeReuse + 1)
    expect(harness.beginCalls.at(-1)).toMatchObject({ refreshMode: true })
    expect(harness.beginCalls.at(-1)?.retryRunId).toBeUndefined()
    expect(reusedRefreshRunId).toBe(pendingRefreshRunId)
    expect(harness.dispatchCalls).toBe(2)
    expect(harness.executeCalls).toBe(2)
    expect(harness.commitCalls).toBe(4)
    expect(reusedRefreshEffect).toMatchObject({
      stepKey: 'chapter_notes',
      chapterNotes: REFRESHED_NOTES_TEXT,
    })
    expect(harness.owner.readFinalizationGeneration({ slot })?.effect).toMatchObject({
      stepKey: 'chapter_notes',
      chapterNotes: REFRESHED_NOTES_TEXT,
    })

    const runId = PostProcessRepository.createRun({
      triggerSourceType: 'chapter_finalize',
      triggerSourceId: '2',
      sourceLabel: '第2章定稿',
      steps: [
        { key: 'kb_import', label: '导入知识库', critical: true },
        { key: 'chapter_notes', label: '章节剧情要点', critical: true },
        { key: 'character_cards', label: '角色状态更新', critical: false },
      ],
    })
    PostProcessRepository.markStepOk(runId, 'kb_import')
    PostProcessRepository.markStepOk(runId, 'chapter_notes')
    PostProcessRepository.markStepFailed(runId, 'character_cards', POST_PROCESS_INTERRUPTED)

    const kbImportExec = vi.fn(async () => {})
    const notesExec = vi.fn(async () => {})
    const cardsExec = vi.fn(async () => {})
    const pipelineSteps: PostProcessStep[] = [
      { key: 'kb_import', label: '导入知识库', critical: true, executor: kbImportExec },
      { key: 'chapter_notes', label: '章节剧情要点', critical: true, executor: notesExec },
      { key: 'character_cards', label: '角色状态更新', critical: false, executor: cardsExec },
    ]
    const pipelineStatus = await runPostProcessPipeline(
      harness.projectPath,
      'chapter_2_finalize',
      '第2章定稿',
      pipelineSteps,
      makeCallbacks(),
      {
        onlyFailed: true,
        projectSession: session,
      },
    )
    expect(kbImportExec).not.toHaveBeenCalled()
    expect(notesExec).not.toHaveBeenCalled()
    expect(cardsExec).toHaveBeenCalledTimes(1)
    expect(pipelineStatus.steps.character_cards?.ok).toBe(true)
  })
})
