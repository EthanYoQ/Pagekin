import { describe, expect, it, vi } from 'vitest'
import { wireNote } from '../../../../src/i18n/app-errors'
import { GenerationAttemptError, TerminalProviderFailureError } from '../../../../src/services/generation/generation-harness'
import type { UsedFeature } from '../../../../src/shared/usage-stats'
import { TaskBudgetPreflightError } from '../../main-generation-plan'
import { connectionFailureOf, observeUsage, type UsageEvent } from '../events'

type Listener = (event: unknown, ...args: unknown[]) => Promise<unknown>

async function eventsFrom(channel: string, args: unknown[], result: unknown): Promise<UsageEvent[]> {
  const handlers = new Map<string, Listener>()
  const events: UsageEvent[] = []
  const ipc = { handle: (name: string, listener: Listener) => { handlers.set(name, listener) } }
  observeUsage(ipc as never, batch => events.push(...batch))
  ipc.handle(channel, async () => result)
  expect(await handlers.get(channel)!({}, ...args)).toBe(result)
  return events
}

async function eventsFromRejection(channel: string, args: unknown[], error: unknown): Promise<UsageEvent[]> {
  const handlers = new Map<string, Listener>()
  const events: UsageEvent[] = []
  const ipc = { handle: (name: string, listener: Listener) => { handlers.set(name, listener) } }
  observeUsage(ipc as never, batch => events.push(...batch))
  ipc.handle(channel, async () => { throw error })
  await expect(handlers.get(channel)!({}, ...args)).rejects.toBe(error)
  return events
}
const used = (feature: UsedFeature): UsageEvent => ({ kind: 'used', feature })

describe('作者发起的才计数', () => {
  it.each<[string, string, unknown[], unknown, UsageEvent[]]>([
    ['单章写作', 'generation:begin', [{ operation: 'chapter-draft' }], {}, [used('usedSingleChapter')]],
    ['批量创作', 'generation:begin-batch', [{}], {}, [used('usedBatchWriting')]],
    ['选区 AI', 'editor-inline:begin', [{ input: { action: 'refine' } }], {}, [used('usedSelectionAi'), { kind: 'inline-action', action: 'polish' }]],
    ['批注改写', 'editor-inline:begin', [{ input: { action: 'batch-instruct' } }], {}, [used('usedAnnotationRewrite'), { kind: 'inline-action', action: 'rewrite' }]],
    ['审稿', 'review-revision:prepare', [{ operation: 'review-chapter' }], { context: {} }, [used('usedReview')]],
    ['修稿', 'review-revision:prepare', [{ operation: 'refine-from-review' }], { context: {} }, [used('usedRevision')]],
    ['导入资料', 'kb:import-planning-text', ['正文'], { success: true }, [used('usedKnowledgeImport')]],
    ['情节树', 'graph-generation:begin', [{ input: { kind: 'plot' } }], {}, [used('usedPlotTree')]],
    ['重新打开定稿', 'chapter:reopen', [{}], { success: true }, [used('usedReopenFinalized')]],
    ['云备份', 'cloud-backup:backup', [{}], { success: true }, [used('usedCloudBackup')]],
  ])('%s', async (_case, channel, args, result, expected) => {
    expect(await eventsFrom(channel, args, result)).toEqual(expected)
  })

  it.each<[string, string, unknown[], unknown]>([
    ['批量里的一章', 'generation:begin', [{ operation: 'chapter-draft', batchId: 'batch-1' }], {}],
    ['写蓝图', 'generation:begin', [{ operation: 'directory' }], {}],
    ['定稿后自动入库', 'kb:import-text', ['正文'], { success: true }],
    ['合并后自动复验', 'review-revision:prepare', [{ operation: 'review-chapter', expectedMergedHash: 'hash' }], { context: { recheck: {} } }],
    ['定稿后整理线索', 'graph-generation:begin', [{ input: { kind: 'event' } }], {}],
    ['导入小说时自动检索', 'kb:search', ['词'], { success: true }],
    ['没成功的备份', 'cloud-backup:backup', [{}], { success: false }],
    ['没成功的重新打开', 'chapter:reopen', [{}], { success: false }],
  ])('不计：%s', async (_case, channel, args, result) => {
    expect(await eventsFrom(channel, args, result)).toEqual([])
  })
})

it('新用户的每一步', async () => {
  const reached = (step: string) => ({ kind: 'reached', step })
  const atStage = (stage: string) => ({ kind: 'stage', stage })
  const workChanged: UsageEvent = { kind: 'work-changed' }
  const handle = { runId: 'run-1' }
  expect(await eventsFrom('llm:save-model', [{ purposes: ['generation'] }], { success: true })).toEqual([reached('model_configured')])
  expect(await eventsFrom('llm:save-model', [{ purposes: ['embedding'] }], { success: true })).toEqual([])
  for (const key of ['premise', 'worldbuilding', 'charactersArch', 'synopsis'] as const) {
    const expectedStage = key === 'charactersArch' ? 'characters' : 'outline'
    expect(await eventsFrom('db:project-core-commit-generated', [{ data: { [key]: '雾港灯塔' }, generationRunHandle: handle }], { success: true }))
      .toEqual([workChanged, atStage(expectedStage), reached('architecture_generated')])
  }
  expect(await eventsFrom('db:project-core-commit-generated', [{ data: { coreOutline: '只有设定', premise: '   ' }, generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:project-core-commit-generated', [{ data: { premise: '雾港灯塔' }, generationRunHandle: handle }], { success: false }))
    .toEqual([])
  expect(await eventsFrom('db:project-core-update', [{ premise: '作者手写' }], { success: true })).toEqual([atStage('setup')])
  expect(await eventsFrom('db:project-core-synopsis-commit', [{ synopsis: '第一章大纲', generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged, atStage('outline'), reached('architecture_generated')])
  expect(await eventsFrom('db:project-core-synopsis-commit', [{ synopsis: '   ', generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:project-core-synopsis-commit', [{ synopsis: '恢复稿保存' }], { success: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:project-core-synopsis-commit', [{ synopsis: '第一章大纲', generationRunHandle: handle }], { success: false }))
    .toEqual([])
  expect(await eventsFrom('character-proposal:approve', [{ selections: [{ selectionKey: '1', action: 'create' }] }],
    { batch: { status: 'approved', source: { kind: 'generation', inputKind: 'architecture', handle, artifacts: [] } }, created: [], appliedGeneratedContent: true }))
    .toEqual([workChanged, atStage('characters'), reached('architecture_generated')])
  expect(await eventsFrom('character-proposal:approve', [{ selections: [{ selectionKey: '1', action: 'map', characterId: 'char-1' }] }],
    { batch: { status: 'approved', source: { kind: 'generation', inputKind: 'architecture', handle, artifacts: [] } }, created: [], appliedGeneratedContent: true }))
    .toEqual([workChanged, atStage('characters'), reached('architecture_generated')])
  expect(await eventsFrom('character-proposal:approve', [{ selections: [{ selectionKey: '1', action: 'map', characterId: 'char-1' }] }],
    { batch: { status: 'approved', source: { kind: 'generation', inputKind: 'architecture', handle, artifacts: [] } }, created: [], appliedGeneratedContent: false }))
    .toEqual([workChanged, atStage('characters')])
  expect(await eventsFrom('character-proposal:approve', [{ selections: [{ selectionKey: '1', action: 'keep-unresolved' }] }],
    { batch: { status: 'approved', source: { kind: 'generation', inputKind: 'architecture', handle, artifacts: [] } }, created: [], appliedGeneratedContent: false }))
    .toEqual([workChanged, atStage('characters')])
  expect(await eventsFrom('character-proposal:approve', [{ selections: [{ selectionKey: '1', action: 'create' }] }],
    { batch: { status: 'approved', source: { kind: 'generation', inputKind: 'planning-material', handle, artifacts: [] } }, created: [], appliedGeneratedContent: true }))
    .toEqual([workChanged, atStage('characters')])
  expect(await eventsFrom('character-proposal:approve', [{ selections: [{ selectionKey: '1', action: 'create' }] }],
    { batch: { status: 'approved', source: { kind: 'finalized-generation', handle, artifact: { artifactId: 'a', revision: 1, textHash: 'h' } } }, created: [], appliedGeneratedContent: true }))
    .toEqual([workChanged, atStage('characters')])
  expect(await eventsFrom('character-proposal:resolve-finalized-group', [{ action: 'create' }],
    { action: 'create', characterId: 'char-1', resolvedCount: 1, appliedStates: 1, revision: 2 }))
    .toEqual([workChanged, atStage('characters')])
  expect(await eventsFrom('character-proposal:resolve-finalized-group', [{ action: 'map' }],
    { action: 'map', characterId: 'char-1', resolvedCount: 2, appliedStates: 2, revision: 3 }))
    .toEqual([workChanged, atStage('characters')])
  expect(await eventsFrom('character-proposal:resolve-finalized-group', [{ action: 'reject' }],
    { action: 'reject', resolvedCount: 1, appliedStates: 0, revision: 4 }))
    .toEqual([])
  expect(await eventsFrom('db:blueprint-commit-range', [{ operationId: 'directory-run-1-1-5', blueprints: [{ chapterNumber: 1 }], generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged, atStage('blueprint'), reached('blueprint_generated')])
  expect(await eventsFrom('db:blueprint-commit-range', [{ operationId: 'import-blueprints-run-1-1-3', blueprints: [{ chapterNumber: 1 }], generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged, atStage('blueprint')])
  expect(await eventsFrom('db:blueprint-commit-range', [{ operationId: 'infer-finalized-blueprints-run-1-1-3', blueprints: [{ chapterNumber: 1 }], generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged, atStage('blueprint'), used('used_blueprint_inference')])
  expect(await eventsFrom('db:blueprint-commit-range', [{ blueprints: [], generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:blueprint-commit-range', [{ blueprints: [{ chapterNumber: 1 }] }], { success: true }))
    .toEqual([workChanged, atStage('blueprint')])
  expect(await eventsFrom('db:blueprint-commit-range', [{ blueprints: [{ chapterNumber: 1 }], generationRunHandle: handle }], { success: false }))
    .toEqual([])
  expect(await eventsFrom('db:blueprint-commit-missing', [{ operationId: 'infer-finalized-blueprints-run-1-2-2', blueprints: [{ chapterNumber: 2 }], generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged, used('used_blueprint_inference')])
  expect(await eventsFrom('db:blueprint-commit-missing', [{ operationId: 'infer-finalized-blueprints-run-1-2-2', blueprints: [{ chapterNumber: 2 }], generationRunHandle: handle }], { success: false }))
    .toEqual([])
  expect(await eventsFrom('db:blueprint-upsert', [{ chapterNumber: 1 }], { success: true })).toEqual([atStage('blueprint')])
  expect(await eventsFrom('generation:commit-draft', [{}], {})).toEqual([atStage('draft'), reached('first_draft')])
  expect(await eventsFrom('db:draft-create', [{ source: 'write' }], { success: true })).toEqual([atStage('draft'), reached('first_draft')])
  expect(await eventsFrom('db:draft-create', [{ source: 'author' }], { success: true })).toEqual([atStage('draft'), reached('first_draft')])
  expect(await eventsFrom('db:draft-create', [{ source: 'rewrite' }], { success: true })).toEqual([])
  expect(await eventsFrom('finalization:commit', [{}], { success: false, committed: true })).toEqual([workChanged, { kind: 'finalized-chapter' }, reached('first_finalized')])
  expect(await eventsFrom('finalization:commit', [{}], { success: true, committed: true, replayed: true })).toEqual([workChanged, reached('first_finalized')])
  expect(await eventsFrom('finalization:commit', [{}], { success: false, committed: false })).toEqual([])
})

it.each<[string, unknown, unknown, UsageEvent[]]>([
  ['生成模型', { purposes: ['generation'] }, { success: true }, [{ kind: 'reached', step: 'model_connected' }]],
  ['设置页存的生成模型', { purposes: ['generation', 'refinement', 'summary'] }, { success: true }, [{ kind: 'reached', step: 'model_connected' }]],
  ['生成模型只回了思考内容', { purposes: ['generation'] }, { success: true, thinkingOnly: true }, [{ kind: 'reached', step: 'model_connected' }]],
  ['检索模型', { purposes: ['embedding'] }, { success: true }, []],
  ['重排模型', { purposes: ['rerank'] }, { success: true }, []],
  ['兼作检索的生成模型只测了检索', { purposes: ['generation', 'embedding'] }, { success: true }, []],
  ['失败照旧只报类别', { purposes: ['generation'] }, { success: false, failure: { code: 'CONNECTION_TIMED_OUT' } }, [{ kind: 'connection-failed', failure: 'timeout' }]],
])('连接测试：%s', async (_case, model, result, events) => {
  expect(await eventsFrom('llm:test-connection', [model], result)).toEqual(events)
})

it.each(['project:create', 'project:open', 'fs:write-file'])('%s 成功后才去看作品现状', async channel => {
  expect(await eventsFrom(channel, [{}], { success: true })).toEqual([{ kind: 'work-changed' }])
  expect(await eventsFrom(channel, [{}], { success: false })).toEqual([])
})

it('记数出错不改变原来的结果', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  expect(await eventsFrom('editor-inline:begin', [], {})).toEqual([])
  expect(warn).toHaveBeenCalledOnce()
  warn.mockRestore()
})

describe('FORMAT_2 观测与异常归桶', () => {
  it('单次 IPC 产出的多条事件在一次批次回调中原子送达', async () => {
    const handlers = new Map<string, Listener>()
    const batches: Array<readonly UsageEvent[]> = []
    const ipc = { handle: (name: string, listener: Listener) => { handlers.set(name, listener) } }
    observeUsage(ipc as never, batch => batches.push(batch))
    ipc.handle('finalization:commit', async () => ({ success: true, committed: true }))
    await handlers.get('finalization:commit')!({}, {})
    expect(batches).toEqual([[
      { kind: 'work-changed' },
      { kind: 'finalized-chapter' },
      { kind: 'reached', step: 'first_finalized' },
    ]])
  })

  it('捕获预检抛错、receipt 上下文与来源冲突异常并归桶后原样重抛，取消异常不归桶', async () => {
    expect(await eventsFromRejection('generation:execute', [{}], new Error('GENERATION_CONTEXT_LENGTH_EXCEEDED')))
      .toEqual([{ kind: 'generation-failed', failure: 'context_overflow' }])
    expect(await eventsFromRejection('generation:execute', [{}], new TaskBudgetPreflightError({ selectedQuantity: 2 } as never)))
      .toEqual([{ kind: 'generation-failed', failure: 'context_overflow' }])
    expect(await eventsFromRejection('generation:begin', [{ operation: 'chapter-draft' }], new Error('GENERATION_SOURCE_CHANGED')))
      .toEqual([{ kind: 'generation-failed', failure: 'source_changed' }])
    for (const httpStatus of [403, 500, undefined]) {
      expect(await eventsFromRejection('generation:execute', [{}], new TerminalProviderFailureError(
        'GENERATION_PROVIDER_NO_BALANCE',
        { purpose: 'draft', failureCode: 'GENERATION_PROVIDER_NO_BALANCE', finishReason: 'error', diagnostics: { httpStatus } } as never,
      ))).toEqual([{ kind: 'generation-failed', failure: 'rate_limit_or_quota' }])
    }
    expect(await eventsFromRejection('generation:execute', [{}], new Error('GENERATION_PROVIDER_AUTH_FAILED')))
      .toEqual([{ kind: 'generation-failed', failure: 'auth_or_endpoint' }])
    expect(await eventsFromRejection('generation:execute', [{}], new Error('ROOT_BUDGET_EXHAUSTED')))
      .toEqual([{ kind: 'generation-failed', failure: 'timeout_or_network' }])
    expect(await eventsFromRejection('generation:execute', [{}], new GenerationAttemptError(
      'PROVIDER_REQUEST_FAILED',
      'failed',
      { purpose: 'draft', finishReason: 'error', diagnostics: { httpStatus: 429 } } as never,
    ))).toEqual([{ kind: 'generation-failed', failure: 'rate_limit_or_quota' }])
    expect(await eventsFromRejection('generation:execute', [{}], new GenerationAttemptError(
      'PROVIDER_REQUEST_FAILED',
      'failed',
      { purpose: 'draft', finishReason: 'length', diagnostics: {} } as never,
    ))).toEqual([{ kind: 'generation-failed', failure: 'context_overflow' }])
    expect(await eventsFromRejection('generation:execute', [{}], new TerminalProviderFailureError(
      'GENERATION_PROVIDER_AUTH_FAILED',
      { purpose: 'draft', failureCode: 'GENERATION_PROVIDER_AUTH_FAILED', finishReason: 'error', diagnostics: { httpStatus: 401 } } as never,
    ))).toEqual([{ kind: 'generation-failed', failure: 'auth_or_endpoint' }])
    expect(await eventsFromRejection('generation:execute', [{}], new Error('GENERATION_CANCELLED')))
      .toEqual([])
    expect(await eventsFromRejection('import-generation:execute', [{}], new Error('GENERATION_ACTION_CANCELLED')))
      .toEqual([])
    expect(await eventsFromRejection('legacy-roster:execute', [{}], new Error('LEGACY_ROSTER_GENERATION_CANCELLED')))
      .toEqual([])
    expect(await eventsFromRejection('graph-generation:begin', [{ input: { kind: 'state-check', finalizationId: 'f1' } }], new Error('GENERATION_GRAPH_STATE_CHECK_NOTHING_NEW')))
      .toEqual([])
  })

  it('从返回结果中识别 incomplete 执行失败，排除正常多段续写 length 与 cancelled', async () => {
    expect(await eventsFrom('generation:execute', [{}], {
      run: { status: 'running', budgetDiagnostics: [{ failureCode: 'NETWORK_ERROR' }] },
      outcome: { status: 'incomplete', finishReason: 'error', receipt: { failureCode: 'NETWORK_ERROR', diagnostics: { endReason: 'failed' } } },
    })).toEqual([{ kind: 'generation-failed', failure: 'timeout_or_network' }])

    expect(await eventsFrom('generation:execute', [{}], {
      run: { status: 'running' },
      outcome: {
        status: 'incomplete',
        finishReason: 'error',
        receipt: {
          failureCode: 'ROOT_BUDGET_EXHAUSTED',
          diagnostics: { phase: 'stream', endReason: 'cancelled' },
        },
      },
    })).toEqual([{ kind: 'generation-failed', failure: 'timeout_or_network' }])

    expect(await eventsFrom('generation:execute', [{}], {
      run: { status: 'running' },
      outcome: {
        status: 'incomplete',
        finishReason: 'error',
        receipt: {
          failureCode: 'GENERATION_STORAGE_FAILED',
          diagnostics: { phase: 'stream', endReason: 'cancelled' },
        },
      },
    })).toEqual([{ kind: 'generation-failed', failure: 'other' }])

    expect(await eventsFrom('generation:execute', [{}], {
      run: { status: 'running' },
      outcome: { status: 'incomplete', finishReason: 'error', receipt: { failureCode: 'ROOT_BUDGET_EXHAUSTED' } },
    })).toEqual([{ kind: 'generation-failed', failure: 'timeout_or_network' }])

    expect(await eventsFrom('generation:execute', [{}], {
      run: { status: 'running' },
      outcome: { status: 'incomplete', finishReason: 'error', receipt: { diagnostics: { httpStatus: 429, endReason: 'failed' } } },
    })).toEqual([{ kind: 'generation-failed', failure: 'rate_limit_or_quota' }])

    expect(await eventsFrom('generation:execute', [{}], {
      run: { status: 'running' },
      outcome: { status: 'incomplete', finishReason: 'content_filter', receipt: {} },
    })).toEqual([{ kind: 'generation-failed', failure: 'other' }])

    expect(await eventsFrom('generation:execute', [{}], {
      run: { status: 'running' },
      outcome: { status: 'incomplete', finishReason: 'unknown', receipt: {} },
    })).toEqual([{ kind: 'generation-failed', failure: 'other' }])

    expect(await eventsFrom('generation:execute', [{}], {
      run: { status: 'running' },
      outcome: { status: 'incomplete', finishReason: 'length', receipt: {} },
    })).toEqual([])

    expect(await eventsFrom('generation:execute', [{}], {
      run: { status: 'running' },
      outcome: { status: 'incomplete', finishReason: 'error', receipt: { diagnostics: { endReason: 'cancelled' } } },
    })).toEqual([])

    expect(await eventsFrom('generation:execute', [{}], {
      run: { status: 'running' },
      outcome: { status: 'incomplete', finishReason: 'error', receipt: { failureCode: 'GENERATION_CANCELLED', diagnostics: { endReason: 'cancelled' } } },
    })).toEqual([])

    expect(await eventsFrom('generation:execute', [{}], {
      run: { status: 'paused' },
      outcome: { status: 'incomplete', finishReason: 'error', receipt: {} },
    })).toEqual([])

    expect(await eventsFrom('generation:execute', [{}], {
      run: { status: 'cancelled' },
      outcome: { status: 'incomplete', finishReason: 'cancelled', receipt: {} },
    })).toEqual([])

    expect(await eventsFromRejection('generation:execute', [{}], new GenerationAttemptError(
      'PROVIDER_REQUEST_FAILED',
      'failed',
      { purpose: 'draft', failureCode: 'ROOT_BUDGET_EXHAUSTED', finishReason: 'error', diagnostics: { endReason: 'cancelled' } } as never,
    ))).toEqual([{ kind: 'generation-failed', failure: 'timeout_or_network' }])

    expect(await eventsFromRejection('generation:execute', [{}], new GenerationAttemptError(
      'PROVIDER_REQUEST_FAILED',
      'failed',
      { purpose: 'draft', finishReason: 'error', diagnostics: { endReason: 'cancelled' } } as never,
    ))).toEqual([])
  })

  it('观测连续性检查、伏笔、蓝图反推、定稿后处理重生成、审修结果、拆书结果与行内动作', async () => {
    expect(await eventsFrom('graph-generation:begin', [{ input: { kind: 'continuity' } }], {}))
      .toContainEqual(used('used_continuity_check'))
    expect(await eventsFrom('db:narrative-thread-plan-create', [{}], { success: true }))
      .toContainEqual(used('used_foreshadowing'))
    expect(await eventsFrom('generation:begin', [{ operation: 'infer-finalized-blueprints' }], {}))
      .toContainEqual(used('used_blueprint_inference'))
    expect(await eventsFrom('finalization-generation:begin', [{ refreshMode: true }], {}))
      .toContainEqual(used('used_postprocess_regen'))
    expect(await eventsFrom('finalization-generation:begin', [{ refreshMode: false }], {}))
      .toEqual([])
    expect(await eventsFrom('db:revision-merge', [{}], { success: true, receipt: { idempotent: false } }))
      .toContainEqual({ kind: 'revision-outcome', outcome: 'applied' })
    expect(await eventsFrom('db:revision-mark-discarded', [1], { success: true }))
      .toContainEqual({ kind: 'revision-outcome', outcome: 'discarded' })
    expect(await eventsFrom('db:import-run-complete', ['r1'], { success: true }))
      .toContainEqual({ kind: 'import-outcome', outcome: 'completed' })
    expect(await eventsFrom('db:import-run-fail', ['r1'], { success: true }))
      .toContainEqual({ kind: 'import-outcome', outcome: 'failed_or_abandoned' })
    expect(await eventsFrom('editor-inline:begin', [{ input: { action: 'refine' } }], {}))
      .toContainEqual({ kind: 'inline-action', action: 'polish' })
  })

  it('dialog:select-novel-files 只触发 work-changed 不提前锁定仿写或原稿里程碑，实际导入通道才上报里程碑', async () => {
    const workChanged: UsageEvent = { kind: 'work-changed' }
    expect(await eventsFrom('dialog:select-novel-files', [{ purpose: 'reference' }], { success: true }))
      .toEqual([workChanged])
    expect(await eventsFrom('dialog:select-novel-files', [{ purpose: 'author-manuscript' }], { success: true }))
      .toEqual([workChanged])
    expect(await eventsFrom('dialog:select-novel-files', ['reference'], { success: true }))
      .toEqual([workChanged])
    expect(await eventsFrom('dialog:select-novel-files', [{ purpose: 'reference' }], { success: false }))
      .toEqual([])

    expect(await eventsFrom('db:import-run-prepare-inspection', [{ purpose: 'reference' }], { success: true }))
      .toEqual([workChanged, { kind: 'reached', step: 'first_project_imitation' }])
    expect(await eventsFrom('db:import-run-prepare-inspection', [{ purpose: 'author-manuscript' }], { success: true }))
      .toEqual([workChanged, { kind: 'reached', step: 'first_project_manuscript' }])
    expect(await eventsFrom('db:import-run-start-resume', [{}], { success: true, start: { run: { purpose: 'reference' } } }))
      .toEqual([workChanged, { kind: 'reached', step: 'first_project_imitation' }])
    expect(await eventsFrom('db:draft-import-finalized-batch', [{}], { success: true }))
      .toEqual([workChanged, { kind: 'reached', step: 'first_project_manuscript' }, { kind: 'import-outcome', outcome: 'completed' }])
  })
})

describe('连接测试失败只报类别', () => {
  const http = (status: number) => ({ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.modelRequestHttp', { status }) }) as never
  it.each([
    [http(401), 'credential'], [http(402), 'no_balance'], [http(403), 'credential'], [http(404), 'address_not_found'],
    [http(405), 'address_not_found'], [http(407), 'proxy'], [http(429), 'rate_limited'],
    [http(500), 'server_error'], [http(501), 'provider'], [http(502), 'server_error'], [http(503), 'server_error'], [http(504), 'server_error'],
    [http(400), 'provider'], [http(422), 'provider'],
    [{ code: 'PROXY_UNREACHABLE' }, 'proxy'], [{ code: 'PROXY_LOGIN_REQUIRED' }, 'proxy'],
    [{ code: 'CONNECTION_TIMED_OUT' }, 'timeout'], [{ code: 'CONNECTION_REFUSED' }, 'unreachable'],
    [{ code: 'CONNECTION_HOST_NOT_FOUND' }, 'unreachable'], [{ code: 'CONNECTION_INTERRUPTED' }, 'unreachable'],
    [{ code: 'CONNECTION_CERTIFICATE_INVALID' }, 'unreachable'], [{ code: 'CONNECTION_REDIRECTED' }, 'unreachable'],
    [{ code: 'MODEL_ENDPOINT_INVALID' }, 'address_not_found'], [{ code: 'EMBEDDING_RESPONSE_INVALID' }, 'provider'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestTimeout', { seconds: 30 }) }, 'timeout'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.rerankTestTimeout') }, 'timeout'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.rerankTestRequestFailed') }, 'unreachable'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.proxyUnreachable') }, 'proxy'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.proxyLoginRequired', { status: 407 }) }, 'proxy'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.proxyLoginRequired') }, 'proxy'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestKeyRejected', { status: 403 }) }, 'credential'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestKeyRejected') }, 'credential'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestNoBalance', { status: 403 }) }, 'no_balance'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestNoBalance', { status: 429 }) }, 'no_balance'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestNoBalance', { status: 400 }) }, 'no_balance'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestNoBalance') }, 'no_balance'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestModelNotFound', { status: 400 }) }, 'model_not_found'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestModelNotFound', { status: 404 }) }, 'model_not_found'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestModelNotFound', { status: 422 }) }, 'model_not_found'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestAddressNotFound', { status: 404 }) }, 'address_not_found'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestAddressNotFound') }, 'address_not_found'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestMethodNotAllowed', { status: 405 }) }, 'address_not_found'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestMethodNotAllowed') }, 'address_not_found'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestNotImplemented', { status: 501 }) }, 'address_not_found'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestNotImplemented') }, 'address_not_found'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestOllamaNativeUrl', { baseUrl: 'http://localhost:11434/v1' as never }) }, 'address_not_found'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestWebPage', { status: 200 }) }, 'web_page'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestWebPage', { status: 403 }) }, 'web_page'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestWebPage') }, 'web_page'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestRateLimited', { status: 429 }) }, 'rate_limited'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestRateLimited') }, 'rate_limited'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestFreeModelOpenCodeOnly', { status: 429 }) }, 'not_enabled'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestNotEnabled', { status: 400 }) }, 'not_enabled'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestNotEnabled', { status: 403 }) }, 'not_enabled'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestNotEnabled', { status: 404 }) }, 'not_enabled'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestServerUnavailable', { status: 503 }) }, 'server_error'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestServerUnavailable') }, 'server_error'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestEmbeddingUnsupported') }, 'provider'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.connectionTestEmptyReply', { status: 200 }) }, 'provider'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.rerankTestHttpError', { status: 400 }) }, 'provider'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.rerankTestHttpError') }, 'provider'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.rerankTestInvalidResponse', { status: 200 }) }, 'provider'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.rerankTestInvalidResponse') }, 'provider'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED', note: wireNote('error.modelResponseIncomplete', { finishReason: 'length' as never }) }, 'provider'],
    [{ code: 'LLM_CONNECTION_TEST_FAILED' }, 'other'],
  ])('%j → %s', (failure, category) => {
    expect(connectionFailureOf(failure as never)).toBe(category)
  })
})
