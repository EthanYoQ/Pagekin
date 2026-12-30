import { afterEach, describe, expect, it, vi } from 'vitest'

import { AnthropicProvider } from '../../llm/anthropic-provider'
import { GeminiProvider } from '../../llm/gemini-provider'
import { OpenAIProvider } from '../../llm/openai-provider'
import { OpenAIResponsesProvider } from '../../llm/openai-responses-provider'
import type { ILLMProvider } from '../../llm/provider.interface'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import { providerStreamFailureCode } from '../main-generation-owner'

const openAIModel: ModelProfile = {
  id: 'openai-test', name: 'OpenAI Test', provider: 'custom', protocol: 'openai', modelName: 'test-model',
  apiKey: 'test-key', baseUrl: 'https://api.example.com/v1', temperature: 0.7, maxTokens: 512, purposes: ['generation'],
}
const geminiModel: ModelProfile = { ...openAIModel, id: 'gemini-test', provider: 'gemini', protocol: 'gemini', baseUrl: 'https://gemini.example.com' }
const responsesModel: ModelProfile = { ...openAIModel, id: 'responses-test', protocol: 'openai-responses' }
const anthropicModel: ModelProfile = { ...openAIModel, id: 'anthropic-test', provider: 'custom', protocol: 'anthropic', baseUrl: 'https://anthropic.example.com/v1' }

function streamBody(...chunks: string[]) {
  const encoder = new TextEncoder()
  const reads = chunks.map(chunk => ({ done: false, value: encoder.encode(chunk) }))
  return { getReader: () => ({
    read: vi.fn(async () => reads.shift() ?? { done: true, value: undefined }),
    cancel: vi.fn(async () => {}),
    releaseLock: vi.fn(),
  }) }
}

async function classify(provider: ILLMProvider, model: ModelProfile, response: unknown): Promise<string> {
  return classifyFetch(provider, model, vi.fn().mockResolvedValue(response))
}

async function classifyFetch(provider: ILLMProvider, model: ModelProfile, fetch: unknown): Promise<string> {
  vi.stubGlobal('fetch', fetch)
  const onError = vi.fn()
  await provider.generateStream(model, [{ role: 'user', content: 'write' }], {
    temperature: 0, maxTokens: 64, signal: new AbortController().signal, visibleOnly: true,
    onChunk: vi.fn(), onDone: vi.fn(), onError,
  })
  expect(onError).toHaveBeenCalledOnce()
  return providerStreamFailureCode(String(onError.mock.calls[0]![0]))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('main generation provider failure classification', () => {
  it('treats a missing response body as a network failure', async () => {
    await expect(classify(new OpenAIProvider(), openAIModel, { ok: true, status: 200, body: null })).resolves.toBe('NETWORK_ERROR')
    await expect(classify(new GeminiProvider(), geminiModel, { ok: true, status: 200, body: null })).resolves.toBe('NETWORK_ERROR')
  })

  it('treats a stream that ends before the completion marker as a network failure', async () => {
    const body = streamBody('data: {"choices":[{"delta":{"content":"半句"}}]}\n\n')
    await expect(classify(new OpenAIProvider(), openAIModel, { ok: true, status: 200, body })).resolves.toBe('NETWORK_ERROR')
    const responsesBody = streamBody('data: {"type":"response.output_text.delta","delta":"半句"}\n\n')
    await expect(classify(new OpenAIResponsesProvider(), responsesModel, { ok: true, status: 200, body: responsesBody })).resolves.toBe('NETWORK_ERROR')
  })

  it('treats a damaged stream as a provider failure', async () => {
    const body = streamBody('data: {not json}\n\n')
    await expect(classify(new OpenAIProvider(), openAIModel, { ok: true, status: 200, body })).resolves.toBe('GENERATION_PROVIDER_FAILED')
    await expect(classify(new OpenAIResponsesProvider(), responsesModel, { ok: true, status: 200, body: streamBody('data: {not json}\n\n') })).resolves.toBe('GENERATION_PROVIDER_FAILED')
  })

  it('treats an HTTP error as a provider failure', async () => {
    const response = { ok: false, status: 500, body: streamBody() }
    await expect(classify(new OpenAIProvider(), openAIModel, response)).resolves.toBe('GENERATION_PROVIDER_FAILED')
    await expect(classify(new GeminiProvider(), geminiModel, { ...response, text: async () => 'boom' })).resolves.toBe('GENERATION_PROVIDER_FAILED')
  })

  const connectFailure = () => new TypeError('fetch failed', { cause: Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' }) })
  const readFailure = () => new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })
  const providers = [['OpenAI', new OpenAIProvider(), openAIModel], ['Gemini', new GeminiProvider(), geminiModel],
    ['OpenAI Responses', new OpenAIResponsesProvider(), responsesModel]] as const

  it.each(providers)('treats a rejected %s request as a network failure', async (_name, provider, model) => {
    await expect(classifyFetch(provider, model, vi.fn().mockRejectedValue(connectFailure()))).resolves.toBe('NETWORK_ERROR')
  })

  it.each(providers)('treats a %s stream that is cut while reading as a network failure', async (_name, provider, model) => {
    const body = { getReader: () => ({ read: vi.fn().mockRejectedValue(readFailure()), cancel: vi.fn(async () => {}), releaseLock: vi.fn() }) }
    await expect(classify(provider, model, { ok: true, status: 200, body })).resolves.toBe('NETWORK_ERROR')
  })

  it.each(providers)('keeps a %s request that could not be built as a provider failure', async (_name, provider, model) => {
    const invalidHeader = new TypeError('Cannot convert argument to a ByteString because the character at index 7 has a value of 20013 which is greater than 255.')
    await expect(classifyFetch(provider, model, vi.fn().mockRejectedValue(invalidHeader))).resolves.toBe('GENERATION_PROVIDER_FAILED')
  })

  const everyProvider = [...providers, ['Anthropic', new AnthropicProvider(), anthropicModel]] as const
  const rejectedKey = (status: number) => new Response(JSON.stringify({ code: 20015, message: 'Invalid token' }), { status, headers: { 'content-type': 'application/json' } })

  it.each(everyProvider.flatMap(([name, provider, model]) => [401, 403].map(status => [name, status, provider, model] as const)))(
    'treats a %s HTTP %i as a rejected API key', async (_name, status, provider, model) => {
      await expect(classify(provider, model, rejectedKey(status))).resolves.toBe('GENERATION_PROVIDER_AUTH_FAILED')
    })

  it.each(everyProvider)('preserves explicit %s HTTP and stream balance errors without retrying', async (_name, provider, model) => {
    for (const [status, message] of [[402, ''], [400, 'NO_FUNDS'], [403, 'insufficient_user_quota'],
      [422, '欠费'], [429, 'insufficient_quota'], [500, 'arrears'], [200, '余额不足']] as const) {
      const error = { message, code: 'unsupported_parameter', param: model.protocol === 'openai' ? 'max_tokens' : 'temperature' }
      const body = status === 200 ? 'data: ' + JSON.stringify({ type: 'error', error }) + '\n\n' : status === 402 ? null : JSON.stringify({ error })
      const fetch = vi.fn().mockResolvedValue(new Response(body, { status }))
      await expect(classifyFetch(provider, model, fetch)).resolves.toBe('GENERATION_PROVIDER_NO_BALANCE')
      expect(fetch).toHaveBeenCalledOnce()
    }
  })

  it.each(['response.failed', 'response.completed'])('classifies nested %s errors', async type => {
    const payload = { type, response: { status: 'failed', error: { code: 'insufficient_quota' } } }
    const response = new Response('data: ' + JSON.stringify(payload) + '\n\n')
    await expect(classify(new OpenAIResponsesProvider(), responsesModel, response)).resolves.toBe('GENERATION_PROVIDER_NO_BALANCE')
  })

  it.each(everyProvider)('does not infer %s balance from ambiguous or unrelated text', async (_name, provider, model) => {
    for (const message of ['insufficient capacity', 'quota exceeded', 'insufficient permissions', 'load balancer', 'https://example.org/NO_FUNDS', '<html>欠费</html>']) {
      await expect(classify(provider, model, new Response(message, { status: 429 }))).resolves.toBe('GENERATION_PROVIDER_FAILED')
    }
  })

  it.each(everyProvider)('keeps other %s HTTP errors as provider failures', async (_name, provider, model) => {
    await expect(classify(provider, model, rejectedKey(400))).resolves.toBe('GENERATION_PROVIDER_FAILED')
    await expect(classify(provider, model, rejectedKey(429))).resolves.toBe('GENERATION_PROVIDER_FAILED')
    await expect(classify(provider, model, rejectedKey(500))).resolves.toBe('GENERATION_PROVIDER_FAILED')
  })

  it('keeps raw transport errors from the network stack as network failures', () => {
    for (const code of ['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'TimeoutError', 'ConnectTimeoutError']) {
      expect(providerStreamFailureCode(code)).toBe('NETWORK_ERROR')
    }
    expect(providerStreamFailureCode('PRIVATE_TimeoutError_TEXT')).toBe('GENERATION_PROVIDER_FAILED')
    expect(providerStreamFailureCode('TypeError: fetch failed')).toBe('NETWORK_ERROR')
    expect(providerStreamFailureCode('Error: read ECONNRESET')).toBe('NETWORK_ERROR')
  })

  it.each(everyProvider)('treats a %s HTTP 200 HTML stream with a >4 KB comment banner as a provider failure with STREAM_INVALID diagnostics', async (_name, provider, model) => {
    const html = `<!--${'x'.repeat(5000)}-->\n<!doctype html><html><body>Portal</body></html>`
    const diagnostics: Array<{ endReason?: string; errorCode?: string }> = []
    const onError = vi.fn()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, body: streamBody(html) }))
    await provider.generateStream(model, [{ role: 'user', content: 'write' }], {
      temperature: 0, maxTokens: 64, signal: new AbortController().signal, visibleOnly: true,
      onDiagnostics: snapshot => diagnostics.push(snapshot),
      onChunk: vi.fn(), onDone: vi.fn(), onError,
    })
    expect(onError).toHaveBeenCalledWith('LLM_STREAM_INVALID', undefined, undefined)
    expect(providerStreamFailureCode(String(onError.mock.calls[0]![0]))).toBe('GENERATION_PROVIDER_FAILED')
    expect(diagnostics.at(-1)).toMatchObject({ endReason: 'failed', errorCode: 'STREAM_INVALID' })
  })

  it('cancels and releases the Gemini response stream when a provider error frame ends processing early', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"error","message":"NO_FUNDS"}\n\n'))
        controller.enqueue(new TextEncoder().encode('data: {"candidates":[]}\n\n'))
      },
      cancel,
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 200 })))
    const onError = vi.fn()
    await new GeminiProvider().generateStream(geminiModel, [{ role: 'user', content: 'write' }], {
      temperature: 0, maxTokens: 64, signal: new AbortController().signal, visibleOnly: true,
      onChunk: vi.fn(), onDone: vi.fn(), onError,
    })
    expect(onError).toHaveBeenCalledWith('LLM_NO_BALANCE', '', undefined)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })
})
