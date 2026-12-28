import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAIProvider } from '../openai-provider'
import { LLMFactory } from '../llm-factory'
import { providerFailureCode, reasoningFieldRejected } from '../provider-context-length'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import samples from './provider-context-length-samples.json'

const DEEPSEEK_400 = JSON.stringify(samples.deepseek)
const SILICONFLOW_400 = JSON.stringify(samples.siliconflow)
const SILICONFLOW_MAX_TOKENS_400 = JSON.stringify(samples.siliconflowMaxTokens)
const GEMINI_400 = JSON.stringify(samples.gemini)
const UNRELATED_400 = '{"error":{"message":"Invalid model name","type":"invalid_request_error","param":null,"code":"invalid_request_error"}}'

const openai: ModelProfile = { id: 'deepseek', name: 'DeepSeek', provider: 'deepseek', protocol: 'openai', modelName: 'deepseek-v4-flash',
  apiKey: 'sk-synthetic', baseUrl: 'https://api.deepseek.com', temperature: 0.7, maxTokens: 65_536, purposes: ['generation'] }
const gemini: ModelProfile = { ...openai, id: 'gemini', name: 'Gemini', provider: 'gemini', protocol: 'gemini', modelName: 'gemini-3.5-flash',
  baseUrl: 'https://generativelanguage.googleapis.com' }

afterEach(() => { vi.unstubAllGlobals() })

it.each([
  ['body.reasoning_effort', undefined, 'Unsupported parameter', true],
  ['body', undefined, 'Unknown field reasoning_effort', true],
  [undefined, undefined, 'Unsupported parameter: reasoning_effort', true],
  [undefined, undefined, 'Unsupported parameter: body.reasoning_effort', true],
  [undefined, undefined, 'Unsupported parameter: temperature, reasoning_effort', true],
  [undefined, 'unsupported_parameter', "The parameter 'reasoning_effort' cannot be used with this model. Please remove it", true],
  [undefined, undefined, 'Not supported parameters: reasoning_effort', true],
  [undefined, undefined, 'Not allowed fields: reasoning_effort', true],
  [undefined, undefined, 'Supported parameters:\n- temperature\n- max_tokens\nUnsupported parameter: reasoning_effort', true],
  [undefined, undefined, 'Unsupported parameter: reasoning_effort\nSupported parameters:\n- temperature\n- max_tokens', true],
  [undefined, undefined, 'Supported parameters include temperature, but reasoning_effort is not supported', true],
  [undefined, undefined, 'Supported parameters include max_tokens. Unsupported parameter reasoning_effort.', true],
  ['other_reasoning_effort', undefined, 'Unsupported parameter', false],
  ['temperature', undefined, 'Unsupported parameter temperature. Supported parameters include reasoning_effort.', false],
  [undefined, undefined, 'Unsupported parameter temperature. Supported parameters include reasoning_effort.', false],
  [undefined, 'unsupported_parameter', 'Unsupported parameter temperature, supported parameters include reasoning_effort', false],
  [undefined, 'unsupported_parameter', 'Invalid request. Supported parameters include max_tokens. Supported parameters include reasoning_effort.', false],
  [undefined, 'unsupported_parameter', 'Supported parameters are:\n- temperature\n- reasoning_effort', false],
  [undefined, 'unsupported_parameter', 'Supported parameters:\ntemperature\nreasoning_effort', false],
])('checks provider parameter %s, code %s, and rejection message %s', (param, code, message, rejected) => {
  expect(reasoningFieldRejected(422, JSON.stringify({ error: { ...(param ? { param } : {}), ...(code ? { code } : {}), message } }),
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })).toBe(rejected)
})

it('handles whitespace-heavy rejection messages cleanly', () => {
  expect(reasoningFieldRejected(422, JSON.stringify({ error: { message: `Unsupported parameter:${' '.repeat(40_000)}reasoning_effort` } }),
    { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })).toBe(true)
})

async function streamError(model: ModelProfile, status: number, body: string): Promise<string | undefined> {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status, headers: { 'Content-Type': 'application/json' } })))
  const onError = vi.fn()
  const provider = LLMFactory.getProvider(model)
  await provider.generateStream(model, [{ role: 'user', content: '写正文' }], { temperature: 0.7, maxTokens: 512,
    signal: new AbortController().signal, visibleOnly: true, onChunk: vi.fn(), onDone: vi.fn(), onError })
  return onError.mock.calls[0]?.[0]
}

describe('服务商返回上下文超长时，流式请求报 LLM_CONTEXT_LENGTH_EXCEEDED', () => {
  it.each([
    ['DeepSeek 官方', openai, DEEPSEEK_400],
    ['硅基流动', { ...openai, provider: 'siliconflow' as const, baseUrl: 'https://api.siliconflow.cn/v1' }, SILICONFLOW_400],
    ['硅基流动（最大输出超过上下文）', { ...openai, provider: 'siliconflow' as const, baseUrl: 'https://api.siliconflow.cn/v1' }, SILICONFLOW_MAX_TOKENS_400],
    ['Gemini', gemini, GEMINI_400],
    ['OpenAI Responses 中转站', { ...openai, protocol: 'openai-responses' as const, baseUrl: 'https://relay.example/v1' }, DEEPSEEK_400],
  ])('%s 的 400 错误体', async (_name, model, body) => {
    expect(await streamError(model, 400, body)).toBe('LLM_CONTEXT_LENGTH_EXCEEDED')
  })

  it.each([
    ['与长度无关的 400', 400, UNRELATED_400],
    ['服务端 503', 503, 'upstream unavailable'],
  ])('%s 仍报 LLM_REQUEST_FAILED', async (_name, status, body) => {
    expect(await streamError(openai, status, body)).toBe('LLM_REQUEST_FAILED')
    expect(await streamError(gemini, status, body)).toBe('LLM_REQUEST_FAILED')
  })

  it.each([401, 403])('HTTP %i 是 Key 无效或没余额，报 LLM_AUTH_FAILED', async status => {
    for (const model of [openai, gemini]) expect(await streamError(model, status, '{"error":{"message":"denied"}}')).toBe('LLM_AUTH_FAILED')
  })

  it.each([
    ['读得出窗口', SILICONFLOW_400, [32_768]],
    ['不是超长', UNRELATED_400, undefined],
  ])('%s时只把窗口数字报给调用方', async (_name, body, expected) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 400 })))
    const onContextWindow = vi.fn()
    await new OpenAIProvider().generateStream(openai, [{ role: 'user', content: '写正文' }], { temperature: 0.7, maxTokens: 512,
      signal: new AbortController().signal, visibleOnly: true, onChunk: vi.fn(), onDone: vi.fn(), onError: vi.fn(), onContextWindow })
    expect(onContextWindow.mock.calls[0]).toEqual(expected)
  })

  it.each([[401, 'LLM_AUTH_FAILED'], [402, 'LLM_NO_BALANCE'], [503, 'LLM_REQUEST_FAILED']] as const)('HTTP %i 不读错误体，直接取消', async (status, code) => {
    const text = vi.fn(async () => 'never read'), cancel = vi.fn(async () => {})
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status, text, body: { cancel } }))
    const onError = vi.fn()
    await new OpenAIProvider().generateStream(openai, [{ role: 'user', content: '写正文' }], { temperature: 0.7, maxTokens: 512,
      signal: new AbortController().signal, visibleOnly: true, onChunk: vi.fn(), onDone: vi.fn(), onError })
    expect(onError.mock.calls[0]?.[0]).toBe(code)
    expect(text).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalled()
  })
})

it.each([400, 403, 422, 429, 500])('HTTP %i 只读取前 32 KiB，取消剩余响应', async status => {
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('甲'.repeat(10_922)))
      controller.enqueue(new TextEncoder().encode('  NO_FUNDS'))
    },
    cancel,
  })
  const code = await providerFailureCode(new Response(body, { status }), { signal: new AbortController().signal })
  expect(code).toBe(status === 403 ? 'LLM_AUTH_FAILED' : 'LLM_REQUEST_FAILED')
  expect(cancel).toHaveBeenCalledOnce()
  expect(body.locked).toBe(false)
})

it('混合错误保留内容过滤和上下文窗口优先级', async () => {
  const onContextWindow = vi.fn()
  const options = { signal: new AbortController().signal, onContextWindow }
  const body = { error: { code: 'content_filter', message: 'NO_FUNDS: maximum context length is 8192 tokens' } }
  expect(await providerFailureCode(new Response(JSON.stringify(body), { status: 400 }), options)).toBe('LLM_CONTENT_FILTERED')
  expect(onContextWindow).not.toHaveBeenCalled()
  expect(await providerFailureCode(new Response(body.error.message, { status: 422 }), options)).toBe('LLM_CONTEXT_LENGTH_EXCEEDED')
  expect(onContextWindow).toHaveBeenCalledWith(8192)
})

it('余额不足时不隔离推理参数', async () => {
  const onReasoningRejected = vi.fn()
  const response = new Response('{"error":{"message":"unsupported reasoning_effort: insufficient funds"}}', { status: 422 })
  expect(await providerFailureCode(response, {
    signal: new AbortController().signal, onReasoningRejected,
    reasoning: { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' },
  })).toBe('LLM_NO_BALANCE')
  expect(onReasoningRejected).not.toHaveBeenCalled()
})

it('读错误体时被取消，按取消报告', async () => {
  const controller = new AbortController()
  const body = new ReadableStream<Uint8Array>({ pull() { controller.abort() } }, { highWaterMark: 0 })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 400 })))
  const onError = vi.fn()
  await new OpenAIProvider().generateStream(openai, [{ role: 'user', content: '写正文' }], { temperature: 0.7, maxTokens: 512,
    signal: controller.signal, visibleOnly: true, onChunk: vi.fn(), onDone: vi.fn(), onError })
  expect(onError.mock.calls[0]?.[0]).toBe('LLM_CANCELLED')
})

it('取消信号在丢弃超长错误体余量期间触发时仍按取消抛出', async () => {
  const controller = new AbortController()
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('x'.repeat(32_768)))
      stream.enqueue(new TextEncoder().encode('trailing'))
    },
    cancel() {
      controller.abort()
    },
  })
  await expect(providerFailureCode(new Response(body, { status: 400 }), { signal: controller.signal })).rejects.toThrow()
  expect(controller.signal.aborted).toBe(true)
})

it('识别零余额与余额耗尽措辞且不误判无关词语', async () => {
  const signal = new AbortController().signal
  expect(await providerFailureCode(new Response('Your account has no balance', { status: 429 }), { signal })).toBe('LLM_NO_BALANCE')
  expect(await providerFailureCode(new Response('账户余额已耗尽', { status: 429 }), { signal })).toBe('LLM_NO_BALANCE')
  expect(await providerFailureCode(new Response('load balancer timeout', { status: 429 }), { signal })).toBe('LLM_REQUEST_FAILED')
})
