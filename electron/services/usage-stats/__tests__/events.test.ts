import { describe, expect, it, vi } from 'vitest'
import { wireNote } from '../../../../src/i18n/app-errors'
import { connectionFailureOf, observeUsage, type UsageEvent } from '../events'

type Listener = (event: unknown, ...args: unknown[]) => Promise<unknown>

async function eventsFrom(channel: string, args: unknown[], result: unknown): Promise<UsageEvent[]> {
  const handlers = new Map<string, Listener>()
  const events: UsageEvent[] = []
  const ipc = { handle: (name: string, listener: Listener) => { handlers.set(name, listener) } }
  observeUsage(ipc as never, event => events.push(event))
  ipc.handle(channel, async () => result)
  expect(await handlers.get(channel)!({}, ...args)).toBe(result)
  return events
}
const used = (feature: string) => ({ kind: 'used', feature })

describe('作者发起的才计数', () => {
  it.each<[string, string, unknown[], unknown, string]>([
    ['单章写作', 'generation:begin', [{ operation: 'chapter-draft' }], {}, 'usedSingleChapter'],
    ['批量创作', 'generation:begin-batch', [{}], {}, 'usedBatchWriting'],
    ['选区 AI', 'editor-inline:begin', [{ input: { action: 'refine' } }], {}, 'usedSelectionAi'],
    ['批注改写', 'editor-inline:begin', [{ input: { action: 'batch-instruct' } }], {}, 'usedAnnotationRewrite'],
    ['审稿', 'review-revision:prepare', [{ operation: 'review-chapter' }], { context: {} }, 'usedReview'],
    ['修稿', 'review-revision:prepare', [{ operation: 'refine-from-review' }], { context: {} }, 'usedRevision'],
    ['导入资料', 'kb:import-planning-text', ['正文'], { success: true }, 'usedKnowledgeImport'],
    ['情节树', 'graph-generation:begin', [{ input: { kind: 'plot' } }], {}, 'usedPlotTree'],
    ['重新打开定稿', 'chapter:reopen', [{}], { success: true }, 'usedReopenFinalized'],
    ['云备份', 'cloud-backup:backup', [{}], { success: true }, 'usedCloudBackup'],
  ])('%s', async (_case, channel, args, result, feature) => {
    expect(await eventsFrom(channel, args, result)).toEqual([used(feature)])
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
  const workChanged: UsageEvent = { kind: 'work-changed' }
  const handle = { runId: 'run-1' }
  expect(await eventsFrom('llm:save-model', [{ purposes: ['generation'] }], { success: true })).toEqual([reached('model_configured')])
  expect(await eventsFrom('llm:save-model', [{ purposes: ['embedding'] }], { success: true })).toEqual([])
  for (const key of ['premise', 'worldbuilding', 'charactersArch', 'synopsis'] as const) {
    expect(await eventsFrom('db:project-core-commit-generated', [{ data: { [key]: '雾港灯塔' }, generationRunHandle: handle }], { success: true }))
      .toEqual([workChanged, reached('architecture_generated')])
  }
  expect(await eventsFrom('db:project-core-commit-generated', [{ data: { coreOutline: '只有设定', premise: '   ' }, generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:project-core-commit-generated', [{ data: { premise: '雾港灯塔' }, generationRunHandle: handle }], { success: false }))
    .toEqual([])
  expect(await eventsFrom('db:project-core-update', [{ premise: '作者手写' }], { success: true })).toEqual([])
  expect(await eventsFrom('db:project-core-synopsis-commit', [{ synopsis: '第一章大纲', generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged, reached('architecture_generated')])
  expect(await eventsFrom('db:project-core-synopsis-commit', [{ synopsis: '   ', generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:project-core-synopsis-commit', [{ synopsis: '恢复稿保存' }], { success: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:project-core-synopsis-commit', [{ synopsis: '第一章大纲', generationRunHandle: handle }], { success: false }))
    .toEqual([])
  expect(await eventsFrom('character-proposal:approve', [{ selections: [{ selectionKey: '1', action: 'create' }] }],
    { batch: { status: 'approved', source: { kind: 'generation', inputKind: 'architecture', handle, artifacts: [] } }, created: [], appliedGeneratedContent: true }))
    .toEqual([workChanged, reached('architecture_generated')])
  expect(await eventsFrom('character-proposal:approve', [{ selections: [{ selectionKey: '1', action: 'map', characterId: 'char-1' }] }],
    { batch: { status: 'approved', source: { kind: 'generation', inputKind: 'architecture', handle, artifacts: [] } }, created: [], appliedGeneratedContent: true }))
    .toEqual([workChanged, reached('architecture_generated')])
  expect(await eventsFrom('character-proposal:approve', [{ selections: [{ selectionKey: '1', action: 'map', characterId: 'char-1' }] }],
    { batch: { status: 'approved', source: { kind: 'generation', inputKind: 'architecture', handle, artifacts: [] } }, created: [], appliedGeneratedContent: false }))
    .toEqual([workChanged])
  expect(await eventsFrom('character-proposal:approve', [{ selections: [{ selectionKey: '1', action: 'keep-unresolved' }] }],
    { batch: { status: 'approved', source: { kind: 'generation', inputKind: 'architecture', handle, artifacts: [] } }, created: [], appliedGeneratedContent: false }))
    .toEqual([workChanged])
  expect(await eventsFrom('character-proposal:approve', [{ selections: [{ selectionKey: '1', action: 'create' }] }],
    { batch: { status: 'approved', source: { kind: 'generation', inputKind: 'planning-material', handle, artifacts: [] } }, created: [], appliedGeneratedContent: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('character-proposal:approve', [{ selections: [{ selectionKey: '1', action: 'create' }] }],
    { batch: { status: 'approved', source: { kind: 'finalized-generation', handle, artifact: { artifactId: 'a', revision: 1, textHash: 'h' } } }, created: [], appliedGeneratedContent: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:blueprint-commit-range', [{ operationId: 'directory-run-1-1-5', blueprints: [{ chapterNumber: 1 }], generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged, reached('blueprint_generated')])
  expect(await eventsFrom('db:blueprint-commit-range', [{ operationId: 'import-blueprints-run-1-1-3', blueprints: [{ chapterNumber: 1 }], generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:blueprint-commit-range', [{ operationId: 'infer-finalized-blueprints-run-1-1-3', blueprints: [{ chapterNumber: 1 }], generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:blueprint-commit-range', [{ blueprints: [], generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:blueprint-commit-range', [{ blueprints: [{ chapterNumber: 1 }] }], { success: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:blueprint-commit-range', [{ blueprints: [{ chapterNumber: 1 }], generationRunHandle: handle }], { success: false }))
    .toEqual([])
  expect(await eventsFrom('db:blueprint-commit-missing', [{ operationId: 'infer-finalized-blueprints-run-1-2-2', blueprints: [{ chapterNumber: 2 }], generationRunHandle: handle }], { success: true }))
    .toEqual([workChanged])
  expect(await eventsFrom('db:blueprint-commit-missing', [{ operationId: 'infer-finalized-blueprints-run-1-2-2', blueprints: [{ chapterNumber: 2 }], generationRunHandle: handle }], { success: false }))
    .toEqual([])
  expect(await eventsFrom('db:blueprint-upsert', [{ chapterNumber: 1 }], { success: true })).toEqual([])
  expect(await eventsFrom('generation:commit-draft', [{}], {})).toEqual([reached('first_draft')])
  expect(await eventsFrom('db:draft-create', [{ source: 'write' }], { success: true })).toEqual([reached('first_draft')])
  expect(await eventsFrom('db:draft-create', [{ source: 'rewrite' }], { success: true })).toEqual([])
  expect(await eventsFrom('finalization:commit', [{}], { success: false, committed: true })).toEqual([workChanged, reached('first_finalized')])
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
