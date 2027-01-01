import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type BetterSqlite3 from 'better-sqlite3'

import { M01_GENERATION_SQL } from '../../migrations/m01-generation-runs'
import { LLMHistoryRepository } from '../../repositories/llm-repository'
import { getProjectDb } from '../../database'
import { ModelExecutionLeaseRegistry } from '../model-execution-lease'
import { createMainGenerationOwner } from '../main-generation-owner'
import { textHash, type RunBinding } from '../../repositories/generation-run-repository'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import type { GenerationTask } from '../../../src/services/generation/generation-harness'
import type { GenerationRunServiceDependencies } from '../generation-run-service'
import contextLengthSamples from '../../llm/__tests__/provider-context-length-samples.json'

vi.mock('../../database', () => ({
  getProjectDb: vi.fn(),
  getCurrentProjectPath: vi.fn(() => null),
}))

const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
const openDbs: BetterSqlite3.Database[] = []

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const db of openDbs.splice(0)) {
    if (db.open) db.close()
  }
})

function createSchemaDb(): BetterSqlite3.Database {
  const db = new Database(':memory:')
  openDbs.push(db)
  db.pragma('foreign_keys = ON')
  db.exec(M01_GENERATION_SQL)
  db.exec(`
    CREATE TABLE project_core (
      id TEXT PRIMARY KEY,
      writing_language TEXT DEFAULT 'zh-CN',
      creative_strategy TEXT DEFAULT 'auto'
    );
    INSERT INTO project_core (id, writing_language, creative_strategy) VALUES ('main', 'zh-CN', 'auto');
    CREATE TABLE llm_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      model_id TEXT NOT NULL,
      model_name TEXT DEFAULT '',
      purpose TEXT DEFAULT '',
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      total_tokens INTEGER,
      duration_ms INTEGER DEFAULT 0,
      success INTEGER DEFAULT 1,
      error_message TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `)
  vi.mocked(getProjectDb).mockReturnValue(db)
  return db
}

const task: GenerationTask = {
  purpose: 'chapter-draft',
  output: 'visible-text',
  messages: [{ role: 'user', content: '写一章正文' }],
}

function makeFixture(options: {
  dispatch?: GenerationRunServiceDependencies['dispatch']
  modelOverrides?: Partial<ModelProfile>
  reasoningReadiness?: import('../../llm/auto-reasoning-probe').ReasoningReadiness
  onSnapshot?: Parameters<typeof createMainGenerationOwner>[0]['onSnapshot']
} = {}) {
  const db = createSchemaDb()
  const model: ModelProfile = {
    id: 'm-1561',
    name: '测试思考模型',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'custom-reasoner',
    apiKey: 'sk-synthetic-secret-1561-do-not-leak',
    baseUrl: 'https://relay.example.test/v1',
    temperature: 0.7,
    maxTokens: 4096,
    purposes: ['generation'],
    ...options.modelOverrides,
  }
  const leases = new ModelExecutionLeaseRegistry({ loadModel: id => (id === model.id ? model : null) })
  const buildBinding = (
    selection: { operation: string },
    modelReceipt: unknown,
    policy: unknown,
  ): RunBinding => {
    const hash = textHash('frozen-1561')
    return {
      projectId: 'proj-1561',
      epoch: 'epoch-1',
      contextSnapshotId: 'ctx-1561',
      fingerprint: {
        chapterBriefHash: hash,
        authorGuidanceHash: hash,
        dependencyHash: hash,
        contextSnapshotHash: hash,
        templateHash: hash,
        skillSnapshotHash: hash,
        modelLeaseRevision: (modelReceipt as { modelRevision: string }).modelRevision,
        policyHash: textHash(JSON.stringify(policy)),
        outputContractHash: hash,
      },
      sourceManifest: {
        operation: selection.operation,
        modelReceipt,
        policy,
        outputContract: { primary: 'visible-text' },
      },
      sourceRefs: [],
    }
  }
  const owner = createMainGenerationOwner({
    database: db,
    projectId: 'proj-1561',
    epoch: 'epoch-1',
    assertCurrent: () => {},
    leases,
    loadModel: id => (id === model.id ? model : null),
    buildBinding: (selection, modelReceipt, policy) => buildBinding(selection, modelReceipt, policy),
    rebuildBinding: (previous, modelReceipt) => ({
      ...previous,
      fingerprint: { ...previous.fingerprint, modelLeaseRevision: modelReceipt.modelRevision },
      sourceManifest: { ...previous.sourceManifest, modelReceipt },
    }),
    dispatch: options.dispatch,
    reasoningReadiness: options.reasoningReadiness,
    onSnapshot: options.onSnapshot,
  })
  const begin = {
    operation: 'chapter-draft' as const,
    uiActionNonce: 'click-1',
    modelId: model.id,
    selectedDraftIds: [],
    selectedFinalizedDraftIds: [],
    promptKeys: ['chapter-draft'],
    skillStages: [],
    output: 'visible-text' as const,
  }
  const callRows = () => db.prepare('SELECT success, error_message AS errorMessage FROM llm_calls ORDER BY id').all() as Array<{
    success: number
    errorMessage: string
  }>
  return { db, model, owner, begin, callRows }
}

describe('llm_calls.error_message 权威细分失败码落库 (#1561)', () => {
  it('超时预算耗尽记为 ROOT_BUDGET_EXHAUSTED，而非 cancelled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    let signal: AbortSignal | undefined
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const f = makeFixture({
      dispatch: (_request, options) => {
        signal = options.signal
        options.onVisible({ kind: 'delta', text: '开头' })
        markStarted()
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(new Error('GENERATION_PROVIDER_FAILED')), { once: true })
        })
      },
    })
    const run = f.owner.begin(f.begin)
    const pending = f.owner.execute({ handle: run.handle, invocationNonce: 'timeout-call', task })
    await started

    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(signal?.aborted).toBe(true)
    const receipt = await pending
    expect(receipt.outcome.receipt.failureCode).toBe('ROOT_BUDGET_EXHAUSTED')
    expect(f.callRows()).toEqual([{ success: 0, errorMessage: 'ROOT_BUDGET_EXHAUSTED' }])
  })

  it('用户主动取消记为 GENERATION_CANCELLED，且兼容 LLMHistoryRepository.getHistory', async () => {
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const f = makeFixture({
      dispatch: (_request, options) => {
        markStarted()
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(new Error('GENERATION_PROVIDER_FAILED')), { once: true })
        })
      },
    })
    const run = f.owner.begin(f.begin)
    const pending = f.owner.execute({ handle: run.handle, invocationNonce: 'cancel-call', task })
    await started

    f.owner.cancel(run.handle)
    await pending

    expect(f.callRows()).toEqual([{ success: 0, errorMessage: 'GENERATION_CANCELLED' }])
    expect(LLMHistoryRepository.getHistory(5)).toMatchObject([{ success: 0, finishReason: 'cancelled' }])
  })

  it('关闭作品同步记为 GENERATION_PROJECT_CLOSED，且只记一次', async () => {
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const f = makeFixture({
      dispatch: (_request, options) => {
        markStarted()
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(new Error('GENERATION_CANCELLED')), { once: true })
        })
      },
    })
    const run = f.owner.begin(f.begin)
    const pending = f.owner.execute({ handle: run.handle, invocationNonce: 'close-call', task }).catch(() => undefined)
    await started

    f.owner.suspendForProjectClose()
    expect(f.callRows()).toEqual([{ success: 0, errorMessage: 'GENERATION_PROJECT_CLOSED' }])
    await pending
    expect(f.callRows()).toEqual([{ success: 0, errorMessage: 'GENERATION_PROJECT_CLOSED' }])
  })

  it('服务商流泄漏 <think> 记为 GENERATION_STREAM_INVALID，不吞成 GENERATION_PROVIDER_FAILED', async () => {
    const f = makeFixture({
      dispatch: (_request, options) => {
        options.onVisible({ kind: 'delta', text: '<think>泄露思考' })
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(new Error('GENERATION_PROVIDER_FAILED')), { once: true })
        })
      },
    })
    const run = f.owner.begin(f.begin)
    await f.owner.execute({ handle: run.handle, invocationNonce: 'think-leak', task })

    expect(f.callRows()).toEqual([{ success: 0, errorMessage: 'GENERATION_STREAM_INVALID' }])
  })

  it.each([
    ['OpenAI 损坏 JSON', 'openai', 'data: {not json}\n\n'],
    ['OpenAI 假 200 HTML', 'openai', '<!doctype html><html><body>Login</body></html>'],
    ['Gemini 损坏 JSON', 'gemini', 'data: {not json}\n'],
  ] as const)('%s 记为 GENERATION_STREAM_INVALID', async (_label, protocol, payload) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(payload, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })))
    const f = makeFixture({
      modelOverrides: protocol === 'gemini'
        ? { provider: 'gemini', protocol: 'gemini', baseUrl: 'https://gemini.example.test' }
        : { protocol: 'openai' },
    })
    const run = f.owner.begin(f.begin)
    await f.owner.execute({ handle: run.handle, invocationNonce: `stream-invalid-${protocol}`, task })

    expect(f.callRows()).toEqual([{ success: 0, errorMessage: 'GENERATION_STREAM_INVALID' }])
  })

  it('undici HeadersTimeoutError 传输超时记为 NETWORK_ERROR，而非 GENERATION_PROVIDER_FAILED', async () => {
    const timeoutError = Object.assign(new Error('Headers Timeout Error'), {
      name: 'HeadersTimeoutError',
      code: 'UND_ERR_HEADERS_TIMEOUT',
    })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeoutError))
    const f = makeFixture()
    const run = f.owner.begin(f.begin)
    const receipt = await f.owner.execute({ handle: run.handle, invocationNonce: 'undici-timeout', task })

    expect(receipt.outcome.receipt.failureCode).toBe('NETWORK_ERROR')
    expect(f.callRows()).toEqual([{ success: 0, errorMessage: 'NETWORK_ERROR' }])
  })

  it('终局 flush 存储失败记为 GENERATION_STORAGE_FAILED，而非成功', async () => {
    const f = makeFixture({
      dispatch: async (_request, options) => {
        options.onVisible({ kind: 'delta', text: '正文内容' })
        return { finishReason: 'stop', usage: null }
      },
    })
    const run = f.owner.begin(f.begin)
    f.db.exec("CREATE TRIGGER fail_artifact_update BEFORE UPDATE ON generation_artifacts BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    const receipt = await f.owner.execute({ handle: run.handle, invocationNonce: 'storage-fail', task })

    expect(receipt.outcome.receipt.failureCode).toBe('GENERATION_STORAGE_FAILED')
    expect(f.callRows()).toEqual([{ success: 0, errorMessage: 'GENERATION_STORAGE_FAILED' }])
  })

  it('终局 flush 存储失败记为 GENERATION_STORAGE_FAILED 时仍保留已返回 token 用量供 getStats 统计', async () => {
    const f = makeFixture({
      dispatch: async (_request, options) => {
        options.onVisible({ kind: 'delta', text: '正文内容' })
        return {
          finishReason: 'stop',
          usage: {
            promptTokens: 120,
            completionTokens: 45,
            totalTokens: 165,
            reasoningTokens: null,
            accounting: 'included-in-completion',
            totalIncludesReasoning: true,
            trusted: true,
          },
        }
      },
    })
    const run = f.owner.begin(f.begin)
    f.db.exec("CREATE TRIGGER fail_artifact_update BEFORE UPDATE ON generation_artifacts BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    const receipt = await f.owner.execute({ handle: run.handle, invocationNonce: 'storage-fail-usage', task })

    expect(receipt.outcome.receipt.failureCode).toBe('GENERATION_STORAGE_FAILED')
    const row = f.db.prepare(
      'SELECT success, error_message AS errorMessage, prompt_tokens AS promptTokens, completion_tokens AS completionTokens, total_tokens AS totalTokens FROM llm_calls',
    ).get()
    expect(row).toEqual({
      success: 0,
      errorMessage: 'GENERATION_STORAGE_FAILED',
      promptTokens: 120,
      completionTokens: 45,
      totalTokens: 165,
    })
    expect(LLMHistoryRepository.getStats()).toMatchObject({
      totalCalls: 1,
      failedCalls: 1,
      knownUsageCalls: 1,
      totalPromptTokens: 120,
      totalCompletionTokens: 45,
      totalTokens: 165,
    })
  })

  it('服务商刚返回结果时发生取消竞态，仍保留已返回 token 用量', async () => {
    let release: ((value: {
      finishReason: string | null
      usage: {
        promptTokens: number | null
        completionTokens: number | null
        totalTokens: number | null
        reasoningTokens: number | null
        accounting: 'included-in-completion' | 'separately-billed' | 'unknown'
        totalIncludesReasoning: boolean
        trusted: boolean
      } | null
    }) => void) | undefined
    const f = makeFixture({
      dispatch: (_request, options) => {
        options.onVisible({ kind: 'delta', text: '正文' })
        return new Promise(resolve => { release = resolve })
      },
    })
    const run = f.owner.begin(f.begin)
    const pending = f.owner.execute({ handle: run.handle, invocationNonce: 'cancel-race-usage', task })
    await vi.waitFor(() => expect(release).toBeDefined())
    release!({
      finishReason: 'stop',
      usage: {
        promptTokens: 80,
        completionTokens: 30,
        totalTokens: 110,
        reasoningTokens: null,
        accounting: 'included-in-completion',
        totalIncludesReasoning: true,
        trusted: true,
      },
    })
    await Promise.resolve()
    f.owner.cancel(run.handle)
    await pending

    const row = f.db.prepare(
      'SELECT success, error_message AS errorMessage, prompt_tokens AS promptTokens, completion_tokens AS completionTokens, total_tokens AS totalTokens FROM llm_calls',
    ).get()
    expect(row).toEqual({
      success: 0,
      errorMessage: 'GENERATION_CANCELLED',
      promptTokens: 80,
      completionTokens: 30,
      totalTokens: 110,
    })
  })

  it('服务商刚返回结果时的微任务窗口内关闭作品，同步结算仍保留已返回 token 用量', async () => {
    let release: ((value: {
      finishReason: string | null
      usage: {
        promptTokens: number | null
        completionTokens: number | null
        totalTokens: number | null
        reasoningTokens: number | null
        accounting: 'included-in-completion' | 'separately-billed' | 'unknown'
        totalIncludesReasoning: boolean
        trusted: boolean
      } | null
    }) => void) | undefined
    const f = makeFixture({
      dispatch: (_request, options) => {
        options.onVisible({ kind: 'delta', text: '正文' })
        return new Promise(resolve => { release = resolve })
      },
    })
    const run = f.owner.begin(f.begin)
    const pending = f.owner.execute({ handle: run.handle, invocationNonce: 'close-race-usage', task }).catch(() => undefined)
    await vi.waitFor(() => expect(release).toBeDefined())
    release!({
      finishReason: 'stop',
      usage: {
        promptTokens: 80,
        completionTokens: 30,
        totalTokens: 110,
        reasoningTokens: null,
        accounting: 'included-in-completion',
        totalIncludesReasoning: true,
        trusted: true,
      },
    })
    await Promise.resolve()
    f.owner.suspendForProjectClose()
    await pending

    const row = f.db.prepare(
      'SELECT success, error_message AS errorMessage, prompt_tokens AS promptTokens, completion_tokens AS completionTokens, total_tokens AS totalTokens FROM llm_calls',
    ).get()
    expect(row).toEqual({
      success: 0,
      errorMessage: 'GENERATION_PROJECT_CLOSED',
      promptTokens: 80,
      completionTokens: 30,
      totalTokens: 110,
    })
  })

  it('流中先上报 onUsageEvidence 后遇到畸形 SSE 抛错，仍保留已观测 token 用量', async () => {
    const payload = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: '开头' } }], usage: { prompt_tokens: 90, completion_tokens: 25, total_tokens: 115 } })}\n\n`,
      'data: {not json}\n\n',
    ].join('')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(payload, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })))
    const f = makeFixture()
    const run = f.owner.begin(f.begin)
    await f.owner.execute({ handle: run.handle, invocationNonce: 'usage-then-malformed-sse', task })

    const row = f.db.prepare(
      'SELECT success, error_message AS errorMessage, prompt_tokens AS promptTokens, completion_tokens AS completionTokens, total_tokens AS totalTokens FROM llm_calls',
    ).get()
    expect(row).toEqual({
      success: 0,
      errorMessage: 'GENERATION_STREAM_INVALID',
      promptTokens: 90,
      completionTokens: 25,
      totalTokens: 115,
    })
  })

  it('流中先上报 onUsageEvidence 后用户主动取消，仍保留已观测 token 用量', async () => {
    let markVisible!: () => void
    const visibleArrived = new Promise<void>(resolve => { markVisible = resolve })
    const encoder = new TextEncoder()
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: '半截正文' } }], usage: { prompt_tokens: 64, completion_tokens: 18, total_tokens: 82 } })}\n\n`,
          ))
          init?.signal?.addEventListener('abort', () => {
            try { controller.error(new DOMException('aborted', 'AbortError')) } catch { return }
          }, { once: true })
        },
      })
      return Promise.resolve(new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }))
    }))
    const f = makeFixture({
      onSnapshot: snapshot => {
        if (snapshot.text.includes('半截正文')) markVisible()
      },
    })
    const run = f.owner.begin(f.begin)
    const pending = f.owner.execute({ handle: run.handle, invocationNonce: 'usage-then-cancel', task })
    await visibleArrived
    f.owner.cancel(run.handle)
    await pending

    const row = f.db.prepare(
      'SELECT success, error_message AS errorMessage, prompt_tokens AS promptTokens, completion_tokens AS completionTokens, total_tokens AS totalTokens FROM llm_calls',
    ).get()
    expect(row).toEqual({
      success: 0,
      errorMessage: 'GENERATION_CANCELLED',
      promptTokens: 64,
      completionTokens: 18,
      totalTokens: 82,
    })
  })

  it('流中先上报 onUsageEvidence 后断网中断，仍保留已观测 token 用量', async () => {
    let failStream!: () => void
    let markVisible!: () => void
    const visibleArrived = new Promise<void>(resolve => { markVisible = resolve })
    const encoder = new TextEncoder()
    vi.stubGlobal('fetch', vi.fn(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: '半截正文' } }], usage: { prompt_tokens: 72, completion_tokens: 21, total_tokens: 93 } })}\n\n`,
          ))
          failStream = () => controller.error(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }))
        },
      })
      return Promise.resolve(new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }))
    }))
    const f = makeFixture({
      onSnapshot: snapshot => {
        if (snapshot.text.includes('半截正文')) markVisible()
      },
    })
    const run = f.owner.begin(f.begin)
    const pending = f.owner.execute({ handle: run.handle, invocationNonce: 'usage-then-network-drop', task })
    await visibleArrived
    failStream()
    await pending

    const row = f.db.prepare(
      'SELECT success, error_message AS errorMessage, prompt_tokens AS promptTokens, completion_tokens AS completionTokens, total_tokens AS totalTokens FROM llm_calls',
    ).get()
    expect(row).toEqual({
      success: 0,
      errorMessage: 'NETWORK_ERROR',
      promptTokens: 72,
      completionTokens: 21,
      totalTokens: 93,
    })
  })

  it.each([
    ['上下文超限', 400, JSON.stringify(contextLengthSamples.deepseek), 'GENERATION_CONTEXT_LENGTH_EXCEEDED'],
    ['鉴权失败 401', 401, '{"error":{"message":"invalid api key"}}', 'GENERATION_PROVIDER_AUTH_FAILED'],
    ['余额不足 402', 402, '', 'GENERATION_PROVIDER_NO_BALANCE'],
    ['限流 429', 429, '{"error":{"message":"rate limit exceeded"}}', 'HTTP_429'],
    ['请求超时 408', 408, '{"error":{"message":"request timeout"}}', 'HTTP_408'],
    ['网关超时 504', 504, 'gateway timeout', 'HTTP_504'],
    ['网关错误 502', 502, 'bad gateway', 'HTTP_502'],
  ] as const)('HTTP %s 准确落库 %s', async (_label, status, body, expected) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, {
      status,
      headers: { 'Content-Type': 'application/json' },
    })))
    const f = makeFixture()
    const run = f.owner.begin(f.begin)
    await f.owner.execute({ handle: run.handle, invocationNonce: `http-${status}`, task })

    expect(f.callRows()).toEqual([{ success: 0, errorMessage: expected }])
  })

  it('思考参数被拒与兼容重试分别准确落库 GENERATION_REASONING_REJECTED 与成功', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { param: 'reasoning_effort', code: 'unsupported_parameter' } }, { status: 400 }))
      .mockResolvedValueOnce(new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '正文' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      ))
    vi.stubGlobal('fetch', fetchMock)
    const readiness = {
      ensureReady: vi.fn(async () => ({
        kind: 'verified' as const,
        mapping: {
          adapter: 'openai-reasoning-effort' as const,
          supportedEfforts: ['low'] as const,
          providerValues: { low: 'low' },
        },
      })),
      quarantineDirective: vi.fn(),
      invalidateNegativeCache: vi.fn(),
    }
    const f = makeFixture({ reasoningReadiness: readiness })
    const run = f.owner.begin(f.begin)
    const result = await f.owner.execute({ handle: run.handle, invocationNonce: 'reasoning-reject-retry', task })

    expect(result.outcome.status).toBe('completed')
    expect(f.callRows()).toEqual([
      { success: 0, errorMessage: 'GENERATION_REASONING_REJECTED' },
      { success: 1, errorMessage: '' },
    ])
  })

  it('意外异常携带敏感密钥与正文时，不泄露原文到 llm_calls.error_message', async () => {
    const f = makeFixture({
      dispatch: async () => {
        throw new Error('Authorization: Bearer sk-synthetic-secret-1561-do-not-leak 秘密小说正文')
      },
    })
    const run = f.owner.begin(f.begin)
    await f.owner.execute({ handle: run.handle, invocationNonce: 'secret-leak-guard', task })

    expect(f.callRows()).toEqual([{ success: 0, errorMessage: 'GENERATION_PROVIDER_FAILED' }])
  })
})
