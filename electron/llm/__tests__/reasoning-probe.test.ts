import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { compareReasoningTokens, probeModelReasoning, probeOpenAIReasoning } from '../reasoning-probe'
import { applyAutoProbeResultToStoredModel, resolveAutoProbeFingerprint } from '../../../src/shared/reasoning-auto-probe'
import { resolveReasoningPolicy } from '../../../src/shared/reasoning-policy'
import { serializeOpenAIChatRequestBody } from '../openai-provider'
import { resolveReasoningRequestFingerprint } from '../../../src/shared/openai-compatible-endpoint'
import type { ModelProfile } from '../../../src/shared/ipc-channels'

const SECRET_KEY = 'sk-probe-secret-1234567890abcdef'

function makeModel(baseUrl: string, overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'probe-model',
    name: 'Probe Model',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'test-reasoning-model',
    apiKey: SECRET_KEY,
    baseUrl,
    temperature: 0.7,
    maxTokens: 4096,
    purposes: ['generation'],
    ...overrides,
  }
}

function sseChunks(
  res: http.ServerResponse,
  events: Array<Record<string, unknown>>,
  delayMs = 0,
): Promise<void> {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  return new Promise((resolve) => {
    let idx = 0
    const send = () => {
      if (res.writableEnded || res.destroyed) {
        resolve()
        return
      }
      if (idx >= events.length) {
        res.write('data: [DONE]\n\n')
        res.end()
        resolve()
        return
      }
      res.write(`data: ${JSON.stringify(events[idx++])}\n\n`)
      if (delayMs > 0) setTimeout(send, delayMs)
      else queueMicrotask(send)
    }
    send()
  })
}

const VALID_JSON = '{"witnessConsistent":false,"holder0842":"Mei","brass0852":7,"silverFinal":3}'
const WRONG_JSON = '{"witnessConsistent":true,"holder0842":"Lin","brass0852":3,"silverFinal":7}'

const SECOND_JSON = '{"witnessConsistent":true,"holder1037":"Ada","blue1042":4,"redFinal":8}'

function normalEvents(options: {
  reasoning?: string
  reasoningTokens?: number
  content?: string
  chunkCount?: number
}) {
  const events: Array<Record<string, unknown>> = []
  if (options.reasoning) {
    const count = options.chunkCount ?? 1
    const size = Math.ceil(options.reasoning.length / count)
    for (let i = 0; i < count; i += 1) {
      const piece = options.reasoning.slice(i * size, (i + 1) * size)
      if (piece) events.push({ choices: [{ delta: { reasoning_content: piece } }] })
    }
  }
  events.push({ choices: [{ delta: { content: options.content ?? VALID_JSON }, finish_reason: 'stop' }] })
  if (options.reasoningTokens !== undefined) {
    events.push({
      choices: [],
      usage: {
        prompt_tokens: 100,
        completion_tokens: options.reasoningTokens + 20,
        total_tokens: 120 + options.reasoningTokens,
        completion_tokens_details: { reasoning_tokens: options.reasoningTokens },
      },
    })
  }
  return events
}

const servers: http.Server[] = []

async function startServer(
  handler: (body: Record<string, unknown>, req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => {
      let body: Record<string, unknown> = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = {} }
      void handler(body, req, res)
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}/v1`
}

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
})

describe('probeOpenAIReasoning', () => {
  it.each([401, 403])('stops on HTTP %i auth errors with PROBE_AUTH_FAILED without extra requests or rejection', async status => {
    const cancel = vi.fn(async () => {})
    const text = vi.fn(async () => `{"error":{"message":"Invalid key ${SECRET_KEY}"}}`)
    const fetch = vi.fn(async () => status === 401
      ? ({ ok: false, status, headers: new Headers(), text, body: { cancel } } as unknown as Response)
      : new Response(`{"error":{"message":"Forbidden ${SECRET_KEY}"}}`, { status }))
    vi.stubGlobal('fetch', fetch)
    const onRejected = vi.fn()
    const result = await probeModelReasoning(makeModel('https://relay.example'), undefined, { onRejected })
    expect(result).toMatchObject({ status: 'error', error: 'PROBE_AUTH_FAILED', attempts: [{ outcome: 'error', httpStatus: status }] })
    expect(JSON.stringify(result)).not.toContain(SECRET_KEY)
    expect(fetch).toHaveBeenCalledOnce()
    expect(onRejected).not.toHaveBeenCalled()
    if (status === 401) {
      expect(text).not.toHaveBeenCalled()
      expect(cancel).toHaveBeenCalledOnce()
    }
  })

  it('classifies a stalled HTTP 403 error body as PROBE_AUTH_FAILED after short body timeout without extra requests', async () => {
    vi.useFakeTimers()
    const cancel = vi.fn(async () => {})
    const fetch = vi.fn(async () => new Response(new ReadableStream({ cancel }), { status: 403 }))
    vi.stubGlobal('fetch', fetch)
    const pending = probeModelReasoning(makeModel('https://relay.example'))
    await vi.advanceTimersByTimeAsync(5_000)
    const result = await pending
    expect(result).toMatchObject({ status: 'error', error: 'PROBE_AUTH_FAILED', attempts: [{ outcome: 'error', httpStatus: 403 }] })
    expect(fetch).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('preserves received HTTP 403 balance evidence when EOF stalls past body timeout while respecting caller abort', async () => {
    vi.useFakeTimers()
    const cancel = vi.fn(async () => {})
    const encoder = new TextEncoder()
    const fetch = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('{"code":30001,"message":"Sorry, your account balance is insufficient"}'))
      },
      cancel,
    }), { status: 403 }))
    vi.stubGlobal('fetch', fetch)
    const pending = probeModelReasoning(makeModel('https://relay.example'))
    await vi.advanceTimersByTimeAsync(5_000)
    const result = await pending
    expect(result).toMatchObject({ status: 'error', error: 'PROBE_NO_BALANCE', attempts: [{ outcome: 'error', httpStatus: 403 }] })
    expect(fetch).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()

    const abortController = new AbortController()
    const abortCancel = vi.fn(async () => {})
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ cancel: abortCancel }), { status: 403 })))
    const cancelled = probeModelReasoning(makeModel('https://relay.example'), abortController.signal)
    await vi.advanceTimersByTimeAsync(1_000)
    abortController.abort()
    await expect(cancelled).resolves.toMatchObject({ status: 'inconclusive', attempts: [{ outcome: 'error', httpStatus: 403 }] })
    expect(abortCancel).toHaveBeenCalledOnce()

    const lateCancel = vi.fn(async () => {})
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => {
      setTimeout(() => resolve(new Response(new ReadableStream({ cancel: lateCancel }), { status: 403 })), 74_000)
    })))
    const late403 = probeModelReasoning(makeModel('https://relay.example'))
    await vi.advanceTimersByTimeAsync(75_000)
    await expect(late403).resolves.toMatchObject({ status: 'error', error: 'PROBE_AUTH_FAILED', attempts: [{ outcome: 'error', httpStatus: 403 }] })
    expect(lateCancel).toHaveBeenCalledOnce()
  })

  it.each([200, 400, 402, 403, 422, 429, 500])('stops on HTTP %i balance errors without rejecting the directive', async status => {
    const error = '{"error":{"message":"unsupported reasoning_effort: NO_FUNDS"}}'
    const fetch = vi.fn(async () => new Response(status === 200 ? 'data: ' + error + '\n\n' : status === 402 ? '' : error, { status }))
    vi.stubGlobal('fetch', fetch)
    const onRejected = vi.fn()
    const result = await probeModelReasoning(makeModel('https://relay.example'), undefined, { onRejected })
    expect(result).toMatchObject({ status: 'error', error: 'PROBE_NO_BALANCE', attempts: [{ outcome: 'error' }] })
    expect(fetch).toHaveBeenCalledOnce()
    expect(onRejected).not.toHaveBeenCalled()
  })

  it('returns unsupported-protocol for non-openai protocols without fetching', async () => {
    const result = await probeOpenAIReasoning(makeModel('http://127.0.0.1:1', { protocol: 'gemini' }))
    expect(result).toEqual({ status: 'unsupported-protocol', attempts: [] })
  })

  it('returns inconclusive when baseline emits visible text without [DONE] or finish_reason', async () => {
    const baseUrl = await startServer((_body, _req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: VALID_JSON } }] })}\n\n`)
      res.end()
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.status).toBe('inconclusive')
    expect(result.attempts.map(a => a.axis)).toEqual(['low'])
  })

  it('returns inconclusive for truncated baseline stream even when TTFT exceeds unobservable threshold', async () => {
    const baseUrl = await startServer((_body, _req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: VALID_JSON } }] })}\n\n`)
      res.end()
    })
    let calls = 0
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
      calls += 1
      return calls * 8_500
    })
    try {
      const result = await probeOpenAIReasoning(makeModel(baseUrl))
      expect(result.status).toBe('inconclusive')
      expect(result.baseline?.reasoningTokens).toBeNull()
      expect(result.baseline?.firstVisibleMs).toBeGreaterThanOrEqual(8_000)
      expect(result.attempts.map(a => a.axis)).toEqual(['low'])
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('returns inconclusive when baseline finishes with length and no observed reasoning', async () => {
    const baseUrl = await startServer(async (_body, _req, res) => {
      await sseChunks(res, [
        { choices: [{ delta: { content: VALID_JSON }, finish_reason: 'length' }] },
      ])
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.status).toBe('inconclusive')
    expect(result.attempts.map(a => a.axis)).toEqual(['low'])
  })

  it('classifies a non-reasoning model after low and baseline only', async () => {
    const seen: Record<string, unknown>[] = []
    const baseUrl = await startServer(async (body, _req, res) => {
      seen.push(body)
      await sseChunks(res, normalEvents({ reasoningTokens: 0 }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.status).toBe('non-reasoning')
    expect(result.attempts.map(a => a.axis)).toEqual(['low'])
    expect(seen).toHaveLength(2)
  })

  it('detects silent-ignore on off candidates and wins low via reasoning_effort=low', async () => {
    const seen: Record<string, unknown>[] = []
    const baseUrl = await startServer(async (body, _req, res) => {
      seen.push(body)
      if (body.reasoning_effort === 'low') {
        await sseChunks(res, normalEvents({ reasoning: '想'.repeat(80), reasoningTokens: 90 }))
        return
      }
      await sseChunks(res, normalEvents({ reasoning: '思'.repeat(1400), reasoningTokens: 900, chunkCount: 7 }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.status).toBe('probed')
    expect(result.mapping).toEqual({
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['low'],
      providerValues: { low: 'low' },
    })
    expect(result.provenance).toMatchObject({
      source: 'probed',
      probedFor: {
        protocol: 'openai',
        requestUrl: resolveReasoningRequestFingerprint(makeModel(baseUrl)),
        modelName: 'test-reasoning-model',
      },
    })
    expect(result.attempts.map(a => [a.axis, a.adapter, a.outcome])).toEqual([
      ['low', 'openai-reasoning-effort', 'passed'],
      ['off', 'openai-reasoning-effort', 'silent-ignore'],
      ['off', 'openai-thinking-budget', 'silent-ignore'],
      ['off', 'deepseek-v4-thinking', 'silent-ignore'],
    ])
    expect(seen).toHaveLength(5)
  })

  it('returns only off when reasoning_effort=none works and low barely changes', async () => {
    const baseUrl = await startServer(async (body, _req, res) => {
      if (body.reasoning_effort === 'none') {
        await sseChunks(res, normalEvents({ reasoningTokens: 0 }))
        return
      }
      await sseChunks(res, normalEvents({ reasoning: '思'.repeat(900), reasoningTokens: 800, chunkCount: 3 }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.status).toBe('probed')
    expect(result.mapping).toEqual({
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off'],
      providerValues: { off: 'none' },
    })
    expect(result.attempts.map(a => [a.axis, a.adapter, a.outcome])).toEqual([
      ['low', 'openai-reasoning-effort', 'silent-ignore'],
      ['low', 'openai-thinking-budget', 'silent-ignore'],
      ['off', 'openai-reasoning-effort', 'passed'],
    ])
  })

  it('merges off and low when openai-reasoning-effort wins both axes', async () => {
    const baseUrl = await startServer(async (body, _req, res) => {
      if (body.reasoning_effort === 'none') {
        await sseChunks(res, normalEvents({ reasoningTokens: 0 }))
        return
      }
      if (body.reasoning_effort === 'low') {
        await sseChunks(res, normalEvents({ reasoning: '短'.repeat(60), reasoningTokens: 80 }))
        return
      }
      await sseChunks(res, normalEvents({ reasoning: '长'.repeat(900), reasoningTokens: 800 }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.status).toBe('probed')
    expect(result.mapping).toEqual({
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 'none', low: 'low' },
    })
  })

  it.each([500, 504])('discards a provisional winner when a later candidate runs out of funds on HTTP %i', async status => {
    const onRejected = vi.fn()
    const fetch = vi.fn()
      .mockResolvedValueOnce(eventStream(normalEvents({ reasoning: '短'.repeat(50), reasoningTokens: 60 })))
      .mockResolvedValueOnce(eventStream(normalEvents({ reasoning: '长'.repeat(800), reasoningTokens: 700 })))
      .mockResolvedValueOnce(new Response('NO_FUNDS', { status }))
    vi.stubGlobal('fetch', fetch)
    const result = await probeModelReasoning(makeModel('https://relay.example'), undefined, { onRejected })
    expect(result).toMatchObject({ status: 'error', error: 'PROBE_NO_BALANCE' })
    expect(result.mapping).toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(onRejected).not.toHaveBeenCalled()
  })

  it('preserves low when reasoning_effort=none is rejected with HTTP 400', async () => {
    const baseUrl = await startServer(async (body, _req, res) => {
      if (body.reasoning_effort === 'none') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'none is not supported' } }))
        return
      }
      if (body.reasoning_effort === 'low') {
        await sseChunks(res, normalEvents({ reasoning: '短'.repeat(50), reasoningTokens: 60 }))
        return
      }
      await sseChunks(res, normalEvents({ reasoning: '长'.repeat(800), reasoningTokens: 700 }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.status).toBe('probed')
    expect(result.mapping).toEqual({
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['low'],
      providerValues: { low: 'low' },
    })
    expect(result.attempts[1]).toMatchObject({
      axis: 'off',
      adapter: 'openai-reasoning-effort',
      httpStatus: 400,
      outcome: 'rejected',
    })
  })

  it('uses an intentionally stopped baseline only as a comparable character lower bound', async () => {
    const baseUrl = await startServer(async (body, _req, res) => {
      const chars = body.reasoning_effort === 'low' ? 400 : 2400
      await sseChunks(res, normalEvents({ reasoning: 'x'.repeat(chars), chunkCount: 8 }))
    })
    const result = await probeModelReasoning(makeModel(baseUrl))
    expect(result.baseline).toMatchObject({ abortedEarly: true, reasoningChars: 1200 })
    expect(result.mapping?.supportedEfforts).toEqual(['low'])
    expect(result.attempts.slice(1).map(a => a.reasoningChars)).toEqual([300, 300, 300])
  })

  it('masks secret API key in HTTP error receipts', async () => {
    const baseUrl = await startServer((_body, _req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `Invalid key ${SECRET_KEY}` } }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.status).toBe('error')
    expect(JSON.stringify(result)).not.toContain(SECRET_KEY)
    expect(result.error).toContain('***')
  })

  it('classifies hidden reasoning with no usage and slow TTFT as unobservable', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', async () => {
      await new Promise(resolve => setTimeout(resolve, 8100))
      return eventStream(normalEvents({}))
    })
    const pending = probeModelReasoning(makeModel('https://relay.example'))
    await vi.advanceTimersByTimeAsync(16_200)
    const result = await pending
    expect(result.status).toBe('unobservable')
    expect(result.baseline?.reasoningTokens).toBeNull()
    expect(result.baseline?.firstVisibleMs).toBeGreaterThanOrEqual(8000)
  })

  it('rejects ignored low responses that do not meaningfully reduce reasoning below baseline', async () => {
    const baseUrl = await startServer(async (_body, _req, res) => {
      await sseChunks(res, normalEvents({ reasoning: '想'.repeat(180), reasoningTokens: 800 }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.status).toBe('uncontrollable')
    expect(result.attempts.find(a => a.axis === 'low')?.outcome).toBe('silent-ignore')
  })

  it('hashes query-string endpoint credentials out of successful probe receipts', async () => {
    const querySecret = 'query-demo-secret-12345678'
    const baseUrl = await startServer(async (body, _req, res) => {
      if (body.reasoning_effort === 'none') {
        await sseChunks(res, normalEvents({ reasoningTokens: 0 }))
        return
      }
      await sseChunks(res, normalEvents({ reasoning: '思'.repeat(900), reasoningTokens: 700 }))
    })
    const secretUrl = `${baseUrl}?api_key=${querySecret}`
    const result = await probeOpenAIReasoning(makeModel(secretUrl))
    expect(result.status).toBe('probed')
    expect(JSON.stringify(result)).not.toContain(querySecret)
    expect(result.provenance?.source === 'probed' && result.provenance.probedFor.requestUrl).toMatch(/^sha256:[0-9a-f]{64}$/u)
  })

  it('retries with max_completion_tokens when endpoint rejects max_tokens', async () => {
    const baseUrl = await startServer(async (body, _req, res) => {
      if ('max_tokens' in body) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { param: 'max_tokens', code: 'unsupported_parameter', message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } }))
        return
      }
      await sseChunks(res, normalEvents({ reasoningTokens: 0 }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.status).toBe('non-reasoning')
  })

  it('skips NovelAI instead of recording unsent reasoning parameters', async () => {
    let calls = 0
    const baseUrl = await startServer(async (_body, _req, res) => {
      calls += 1
      await sseChunks(res, normalEvents({ reasoningTokens: 0 }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl, { provider: 'novelai' }))
    expect(result).toEqual({ status: 'unsupported-protocol', attempts: [] })
    expect(calls).toBe(0)
  })

  it('returns error instead of uncontrollable when every candidate request fails operationally', async () => {
    let calls = 0
    const baseUrl = await startServer(async (_body, _req, res) => {
      calls += 1
      if (calls === 2) {
        await sseChunks(res, normalEvents({ reasoning: '思'.repeat(900), reasoningTokens: 700 }))
        return
      }
      res.writeHead(429, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'rate limited' } }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.status).toBe('error')
    expect(result.attempts.length).toBeGreaterThan(0)
    expect(result.attempts.every(a => a.outcome === 'error')).toBe(true)
  })

  it('does not pass off when baseline reported hidden reasoning tokens and candidate omits usage', async () => {
    const baseUrl = await startServer(async (body, _req, res) => {
      if (body.reasoning_effort === 'none' || body.enable_thinking === false || (body.thinking as { type?: string } | undefined)?.type === 'disabled') {
        await sseChunks(res, normalEvents({}))
        return
      }
      await sseChunks(res, normalEvents({ reasoningTokens: 300 }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.attempts.filter(a => a.axis === 'off').every(a => a.outcome === 'inconclusive')).toBe(true)
    expect(result.status).toBe('inconclusive')
  })

  it('does not fall back to reasoningChars when the baseline has null tokens and candidate reports >128 tokens', async () => {
    const baseUrl = await startServer(async (body, _req, res) => {
      if (body.reasoning_effort === 'low') {
        await sseChunks(res, normalEvents({ reasoning: '短'.repeat(200), reasoningTokens: 300 }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (let i = 0; i < 6; i += 1) {
        if (res.destroyed) break
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '想'.repeat(300) } }] })}\n\n`)
        await new Promise(r => setTimeout(r, 10))
      }
      if (!res.destroyed) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: VALID_JSON }, finish_reason: 'stop' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      }
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.baseline?.reasoningTokens).toBeNull()
    expect(result.attempts.find(a => a.axis === 'low' && a.adapter === 'openai-reasoning-effort')?.outcome).toBe('inconclusive')
  })

  it('keeps operational errors and interruptions retryable', async () => {
    const mixedUrl = await startServer(async (body, _req, res) => {
      if (body.reasoning_effort === 'none') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'unsupported' } }))
        return
      }
      if (body.enable_thinking === false || (body.thinking as { type?: string } | undefined)?.type === 'disabled' || body.reasoning_effort === 'low' || body.enable_thinking === true) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'unavailable' } }))
        return
      }
      await sseChunks(res, normalEvents({ reasoning: '思'.repeat(900), reasoningTokens: 700 }))
    })
    const mixed = await probeOpenAIReasoning(makeModel(mixedUrl))
    expect(mixed.status).toBe('error')

    const controller = new AbortController()
    let calls = 0
    const cancelUrl = await startServer(async (_body, _req, res) => {
      calls += 1
      if (calls === 1) {
        await sseChunks(res, normalEvents({ reasoning: '思'.repeat(900), reasoningTokens: 700 }))
        return
      }
      controller.abort()
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'aborted' } }))
    })
    const interrupted = await probeOpenAIReasoning(makeModel(cancelUrl), controller.signal)
    expect(interrupted.status).toBe('inconclusive')
  })

  it('preserves both off and low winners via adapterByEffort when they come from different adapters', async () => {
    const baseUrl = await startServer(async (body, _req, res) => {
      if (body.enable_thinking === false) {
        await sseChunks(res, normalEvents({ reasoningTokens: 0 }))
        return
      }
      if (body.reasoning_effort === 'low') {
        await sseChunks(res, normalEvents({ reasoning: '短'.repeat(50), reasoningTokens: 60 }))
        return
      }
      await sseChunks(res, normalEvents({ reasoning: '思'.repeat(900), reasoningTokens: 700 }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result.status).toBe('probed')
    expect(result.mapping).toEqual({
      adapter: 'openai-reasoning-effort',
      adapterByEffort: {
        off: 'openai-thinking-budget',
      },
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 0, low: 'low' },
    })
    const model = makeModel(baseUrl)
    const learned = applyAutoProbeResultToStoredModel(model, resolveAutoProbeFingerprint(model)!, result)!
    expect(learned.reasoningAutoProbe).toMatchObject({ version: 2, status: 'probed', mapping: result.mapping })
    for (const stage of ['extraction', 'drafting'] as const) {
      const { providerDirective } = resolveReasoningPolicy({ model: learned, stage, creativeStrategy: 'auto' })
      const body = serializeOpenAIChatRequestBody(learned, [], { temperature: undefined, maxTokens: 1536, reasoning: providerDirective ?? undefined }, true, 'max_tokens')
      expect(body.enable_thinking).toBe(stage === 'extraction' ? false : undefined)
      expect(body.reasoning_effort).toBe(stage === 'drafting' ? 'low' : undefined)
    }
    expect(result.attempts.find(a => a.adapter === 'openai-thinking-budget')).toMatchObject({ outcome: 'passed', selected: true })
    expect(result.attempts.find(a => a.adapter === 'openai-reasoning-effort' && a.axis === 'low')).toMatchObject({ outcome: 'passed', selected: true })
  })

  it.each([undefined, 32])('does not pass off when mixed tokens+chars baseline sees reasoningTokens=%s on candidate', async candidateTokens => {
    const baseUrl = await startServer(async (body, _req, res) => {
      if (body.reasoning_effort === 'none' || body.enable_thinking === false || (body.thinking as { type?: string } | undefined)?.type === 'disabled') {
        await sseChunks(res, normalEvents(candidateTokens === undefined ? {} : { reasoningTokens: candidateTokens }))
        return
      }
      const content = JSON.stringify(body.messages).includes('holder1037') ? SECOND_JSON : VALID_JSON
      await sseChunks(res, normalEvents({ reasoning: '思'.repeat(240), reasoningTokens: 300, content }))
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    const expected = candidateTokens === undefined ? 'inconclusive' : 'silent-ignore'
    expect(result.attempts.filter(a => a.axis === 'off').map(a => a.outcome)).toEqual([expected])
    expect(result.attempts.at(-2)).toMatchObject({ axis: 'low', adapter: 'openai-thinking-budget', outcome: 'inconclusive' })
    expect(result.status).toBe('inconclusive')
  })

  it('reports STREAM_INVALID error instead of inconclusive when baseline returns HTTP 200 HTML', async () => {
    const baseUrl = await startServer((_body, _req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!--${'x'.repeat(1200)}-->\n<!doctype html><html><body>Login</body></html>`)
    })
    const result = await probeOpenAIReasoning(makeModel(baseUrl))
    expect(result).toMatchObject({ status: 'error', error: 'STREAM_INVALID' })
  })
})

function eventStream(events: Record<string, unknown>[]) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

describe('universal reasoning discovery', () => {
  it.each([
    [4830, 301, 'effective'], [1536, 301, 'effective'], [899, 400, 'effective'],
    [260, 150, 'inconclusive'], [260, 240, 'inconclusive'], [1000, 960, 'ineffective'],
    [256, 128, 'effective'], [255, 0, 'inconclusive'], [512, 461, 'ineffective'],
  ] as const)('compares %i baseline tokens with %i low tokens', (baseline, low, expected) => {
    expect(compareReasoningTokens(baseline, low)).toBe(expected)
  })

  it.each([0, 900])('waits 40 seconds for low with %i reasoning characters, then publishes before baseline usage', async chars => {
    vi.useFakeTimers()
    const order: unknown[] = []
    const ready = vi.fn(() => { order.push('ready') })
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      expect(body.max_tokens).toBe(1536)
      order.push(body.reasoning_effort ?? body.enable_thinking ?? body.thinking?.type ?? 'baseline')
      if (body.reasoning_effort === 'low') {
        await new Promise(resolve => setTimeout(resolve, 40_000))
        return eventStream(normalEvents({ reasoning: 'x'.repeat(chars), reasoningTokens: 301 }))
      }
      return eventStream(normalEvents({ reasoning: 'x'.repeat(2400), reasoningTokens: 4830, chunkCount: 8 }))
    })
    const pending = probeModelReasoning(makeModel('https://relay.example'), undefined, { onProvisionalReady: ready })
    await vi.advanceTimersByTimeAsync(39_999)
    expect(ready).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    const result = await pending
    expect(order).toEqual(['low', 'ready', 'baseline', 'none', false, 'disabled'])
    expect(ready).toHaveBeenCalledExactlyOnceWith({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' }, result.mapping)
    expect(result.attempts[0]).toMatchObject({ reasoningTokens: 301, reasoningChars: chars, outcome: 'passed' })
    expect(result.baseline).toMatchObject({ abortedEarly: false, reasoningTokens: 4830 })
    expect(result.mapping?.supportedEfforts).toEqual(['low'])
  })

  it.each([150, 260])('uses matched second prompts after 260 vs 150 and checks both savings with retry %i', async retry => {
    const prompts: string[] = []
    const tokens = [150, 260, retry, 260, 700, 700]
    const baseUrl = await startServer(async (body, _req, res) => {
      const prompt = JSON.stringify(body.messages)
      const content = prompt.includes('holder1037') ? SECOND_JSON : VALID_JSON
      await sseChunks(res, normalEvents({ reasoningTokens: tokens[prompts.push(prompt) - 1], content }))
    })
    const result = await probeModelReasoning(makeModel(baseUrl))
    expect(prompts).toHaveLength(6)
    expect(prompts[0]).toEqual(prompts[1])
    expect(prompts[2]).toEqual(prompts[3])
    expect(prompts[2]).not.toEqual(prompts[0])
    expect(result.status).toBe(retry === 150 ? 'probed' : 'inconclusive')
    expect(result.mapping?.supportedEfforts).toEqual(retry === 150 ? ['low'] : undefined)
  })

  it.each([
    '{',
    JSON.stringify({ ...JSON.parse(VALID_JSON), holder0842: 'Lin' }),
    JSON.stringify({ ...JSON.parse(VALID_JSON), brass0852: '7' }),
    JSON.stringify({ ...JSON.parse(VALID_JSON), extra: 0 }),
  ])(
    'rejects malformed or incorrect output %s without provisional or verified control', async content => {
      const ready = vi.fn()
      const baseUrl = await startServer(async (body, _req, res) => {
        const baseline = !('reasoning_effort' in body || 'enable_thinking' in body || 'thinking' in body)
        await sseChunks(res, normalEvents(baseline ? { reasoningTokens: 900 } : { reasoningTokens: 0, content }))
      })
      const result = await probeModelReasoning(makeModel(baseUrl), undefined, { onProvisionalReady: ready })
      expect(ready).not.toHaveBeenCalled()
      expect(result.status).toBe('inconclusive')
      expect(result.mapping).toBeUndefined()
    },
  )

  it.each([['https://relay.example', 75_000], ['http://localhost:9000', 150_000]] as const)(
    'bounds an unresponsive %s call at %i ms', async (url, timeout) => {
      vi.useFakeTimers()
      const abort = vi.fn()
      vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => { abort(); reject(new Error('cancelled')) })
      }))
      const pending = probeModelReasoning(makeModel(url))
      await vi.advanceTimersByTimeAsync(timeout - 1)
      expect(abort).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(await pending).toMatchObject({ status: 'error', error: 'PROBE_TIMEOUT' })
      expect(abort).toHaveBeenCalledOnce()
    },
  )

  it('confirms borderline character reductions on a second matched task', async () => {
    const baseUrl = await startServer(async (body, _req, res) => {
      const content = JSON.stringify(body.messages).includes('holder1037') ? SECOND_JSON : VALID_JSON
      const reasoning = 'x'.repeat(body.reasoning_effort === 'low' ? 600 : 1200)
      await sseChunks(res, normalEvents({ reasoning, content }))
    })
    const result = await probeModelReasoning(makeModel(baseUrl))
    expect(result.attempts.map(a => a.outcome)).toEqual(['passed', 'passed', 'silent-ignore', 'silent-ignore'])
    expect(result.mapping?.supportedEfforts).toEqual(['low'])
  })

  it.each([['https://relay.example', 60_000], ['http://localhost:9000', 120_000]] as const)(
    'stops at the total deadline on %s without caching a partial negative', async (url, duration) => {
      vi.useFakeTimers()
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        await new Promise<void>((resolve, reject) => {
          setTimeout(resolve, duration)
          init.signal?.addEventListener('abort', () => reject(new Error('cancelled')))
        })
        return eventStream(normalEvents({ reasoningTokens: 900 }))
      })
      vi.stubGlobal('fetch', fetchMock)
      const pending = probeModelReasoning(makeModel(url))
      await vi.advanceTimersByTimeAsync(duration * 3)
      expect((await pending).status).toBe('error')
      expect(fetchMock).toHaveBeenCalledTimes(3)
    },
  )

  it.each(['openai', 'gemini'] as const)('persists the verified 256-token %s budget only after hitting the cap', async protocol => {
    const ready = vi.fn()
    const suppressed = vi.fn()
    const rejected = vi.fn()
    const budgets: unknown[] = []
    const baseUrl = await startServer(async (body, _req, res) => {
      const config = (body.generationConfig as { thinkingConfig?: { thinkingBudget?: number } } | undefined)?.thinkingConfig
      const budget = protocol === 'gemini' ? config?.thinkingBudget : body.thinking_budget
      if (budget) budgets.push(budget)
      const baseline = protocol === 'gemini' ? !config : !('reasoning_effort' in body || 'enable_thinking' in body || 'thinking' in body)
      const tokens = baseline ? 513 : budget ? 257 : 0
      const content = baseline ? VALID_JSON : WRONG_JSON
      await sseChunks(res, protocol === 'gemini' ? [
        { candidates: [{ content: { parts: [{ text: content }] }, finishReason: 'STOP' }] },
        { usageMetadata: { thoughtsTokenCount: tokens } },
      ] : normalEvents({ reasoningTokens: tokens, content }))
    })
    const model = makeModel(baseUrl, { protocol })
    const result = await probeModelReasoning(model, undefined, {
      onProvisionalReady: ready, onProvisionalSuppressed: suppressed, onRejected: rejected,
    })
    expect(budgets).toEqual([256])
    expect(ready).toHaveBeenCalledExactlyOnceWith(
      { adapter: `${protocol}-thinking-budget`, thinkingBudget: 256 }, result.mapping,
    )
    expect(rejected).not.toHaveBeenCalled()
    expect(suppressed).toHaveBeenCalledExactlyOnceWith(protocol === 'gemini'
      ? { adapter: 'gemini-thinking-level', thinkingLevel: 'low' }
      : { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })
    expect(result.attempts.filter((_, index) => index !== 1).every(attempt => attempt.outcome === 'invalid-output')).toBe(true)
    expect(result.attempts[1]).toMatchObject({
      outcome: 'passed', selected: true, reasoningTokens: 257,
      wireSummary: protocol === 'gemini' ? 'thinkingBudget=256' : 'enable_thinking=true; thinking_budget=256',
    })
    const persisted = applyAutoProbeResultToStoredModel(model, resolveAutoProbeFingerprint(model)!, result)
    expect(persisted?.reasoningAutoProbe).toMatchObject({
      status: 'probed', version: 2,
      mapping: { adapter: `${protocol}-thinking-budget`, supportedEfforts: ['low'], providerValues: { low: 256 } },
    })
  })

  it.each([
    [0, WRONG_JSON], [null, WRONG_JSON], [240, WRONG_JSON], [255, WRONG_JSON], [259, WRONG_JSON],
    [257, `${WRONG_JSON}We need answer JSON...`],
    [257, WRONG_JSON.replace('true', '"true"')],
    [257, WRONG_JSON.replace('Lin', '  ')],
    [257, WRONG_JSON.replace(':3', ':3.5')],
    [257, WRONG_JSON.replace(':3', ':9007199254740992')],
    [257, WRONG_JSON.replace('silverFinal', 'other')],
    [257, JSON.stringify({ ...JSON.parse(WRONG_JSON), extra: 0 })],
  ] as const)('rejects invalid budget output with %s tokens and %s', async (tokens, content) => {
    const baseUrl = await startServer(async (body, _req, res) => {
      await sseChunks(res, normalEvents(body.thinking_budget === 256
        ? { reasoningTokens: tokens ?? undefined, content }
        : { reasoningTokens: 513 }))
    })
    const result = await probeModelReasoning(makeModel(baseUrl))
    expect(result.attempts[1]).toMatchObject({
      adapter: 'openai-thinking-budget', effort: 'low', reasoningTokens: tokens, outcome: 'invalid-output',
    })
    expect(result.mapping).toBeUndefined()
  })

  it('publishes the verified cap before a slow off probe can block readiness', async () => {
    vi.useFakeTimers()
    const order: unknown[] = []
    const ready = vi.fn(() => { order.push('ready') })
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      order.push(body.thinking_budget ?? body.reasoning_effort ?? 'baseline')
      if (body.reasoning_effort === 'none') {
        await new Promise(resolve => setTimeout(resolve, 65_000))
        return eventStream(normalEvents({ reasoningTokens: 0 }))
      }
      await new Promise(resolve => setTimeout(resolve, 8_000))
      return eventStream(normalEvents({
        reasoningTokens: body.thinking_budget ? 257 : 513,
        content: body.reasoning_effort || body.thinking_budget ? WRONG_JSON : VALID_JSON,
      }))
    })
    const pending = probeModelReasoning(makeModel('https://relay.example'), undefined, { onProvisionalReady: ready })
    await vi.advanceTimersByTimeAsync(24_000)
    expect(order).toEqual(['low', 'baseline', 256, 'ready', 'none'])
    expect(ready).toHaveBeenCalledExactlyOnceWith(
      { adapter: 'openai-thinking-budget', thinkingBudget: 256 },
      { adapter: 'openai-thinking-budget', supportedEfforts: ['low'], providerValues: { low: 256 } },
    )
    await vi.advanceTimersByTimeAsync(65_000)
    expect((await pending).mapping?.providerValues).toEqual({ off: 'none', low: 256 })
  })

  it('continues off probing when the numeric budget fallback times out', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      if (body.reasoning_effort === 'low') return new Response('unsupported', { status: 422 })
      if (body.thinking_budget) {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
        })
      }
      const reasoningTokens = body.reasoning_effort === 'none' ? 0 : 513
      return eventStream(normalEvents({ reasoningTokens }))
    })
    const pending = probeModelReasoning(makeModel('https://relay.example'))
    await vi.advanceTimersByTimeAsync(76_000)
    const result = await pending
    expect(result.status).toBe('probed')
    expect(result.mapping?.providerValues).toEqual({ off: 'none' })
  })

  it('defers inconclusive fallback secondary retry so off probing still finds enable_thinking=false within 6 calls', async () => {
    const requests: Record<string, unknown>[] = []
    const baseUrl = await startServer(async (body, _req, res) => {
      requests.push(body)
      if (body.reasoning_effort !== undefined) {
        res.writeHead(422)
        res.end('unsupported')
        return
      }
      const reasoningTokens = body.enable_thinking === false ? 0 : body.thinking_budget ? 500 : 600
      await sseChunks(res, normalEvents({ reasoningTokens }))
    })
    const result = await probeModelReasoning(makeModel(baseUrl))
    expect(requests).toHaveLength(5)
    expect(result.status).toBe('probed')
    expect(result.mapping?.providerValues).toEqual({ off: 0 })
  })

  it('tries a 128-token budget on the fifth call after an inconclusive second pair', async () => {
    const requests: Record<string, unknown>[] = []
    const baseUrl = await startServer(async (body, _req, res) => {
      requests.push(body)
      const content = JSON.stringify(body.messages).includes('holder1037') ? SECOND_JSON : VALID_JSON
      const reasoningTokens = requests.length === 1 ? 200 : body.thinking_budget === 128 ? 129 : 300
      await sseChunks(res, normalEvents({ reasoningTokens, content }))
    })
    const result = await probeModelReasoning(makeModel(baseUrl))
    expect(requests).toHaveLength(6)
    expect(requests[4]).toMatchObject({ enable_thinking: true, thinking_budget: 128 })
    expect(result.mapping?.providerValues).toEqual({ low: 128 })
  })

  it.each(['stop', 'length'])('checks the primary baseline answer when finish_reason is %s', async finishReason => {
    const fetchMock = vi.fn(async () => {
      if (fetchMock.mock.calls.length !== 2) return eventStream(normalEvents({ reasoningTokens: 200 }))
      return eventStream([
        { choices: [{ delta: { content: WRONG_JSON }, finish_reason: finishReason }] },
        { choices: [], usage: { completion_tokens_details: { reasoning_tokens: 513 } } },
      ])
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await probeModelReasoning(makeModel('https://relay.example'))
    expect(result.baseline?.reasoningTokens).toBe(513)
    expect(result.status).toBe(finishReason === 'stop' ? 'inconclusive' : 'probed')
    expect(fetchMock).toHaveBeenCalledTimes(finishReason === 'stop' ? 2 : 5)
  })

  it('tries the OpenAI budget low before off after a rejected effort low', async () => {
    const seen: Record<string, unknown>[] = []
    const baseUrl = await startServer(async (body, _req, res) => {
      seen.push(body)
      if (body.reasoning_effort === 'low') {
        res.writeHead(422)
        res.end('unsupported')
        return
      }
      const reasoningTokens = body.reasoning_effort === 'none' ? 16 : body.enable_thinking === true ? 200 : 900
      await sseChunks(res, normalEvents({ reasoningTokens }))
    })
    const model = makeModel(baseUrl)
    const result = await probeModelReasoning(model)
    expect(seen).toHaveLength(4)
    expect(seen[2]).toMatchObject({ enable_thinking: true, thinking_budget: 512 })
    expect(result.mapping).toMatchObject({
      adapter: 'openai-thinking-budget', adapterByEffort: { off: 'openai-reasoning-effort' },
      providerValues: { off: 'none', low: 512 },
    })
    const persisted = applyAutoProbeResultToStoredModel(model, resolveAutoProbeFingerprint(model)!, result)
    expect(persisted?.reasoningAutoProbe).toMatchObject({ status: 'probed', version: 2, mapping: result.mapping })
  })

  it.each([false, true])('probes Gemini native SSE with budget fallback %s', async fallback => {
    const configs: unknown[] = []
    const paths: string[] = []
    const headers: unknown[] = []
    const baseUrl = await startServer((body, req, res) => {
      paths.push(req.url ?? '')
      headers.push(req.headers['x-goog-api-key'])
      const config = body.generationConfig as { thinkingConfig?: { thinkingLevel?: string; thinkingBudget?: number } }
      configs.push(config)
      const { thinkingLevel: level, thinkingBudget: budget } = config.thinkingConfig ?? {}
      if (fallback && level === 'low') {
        res.writeHead(400)
        res.end('Unsupported thinkingLevel')
        return
      }
      const tokens = level === 'low' || budget === 512 ? 301 : budget === 0 || (!fallback && level === 'minimal') ? 0 : 1200
      const parts = tokens ? [{ text: 'thinking', thought: true }] : []
      void sseChunks(res, [
        { candidates: [{ content: { parts } }] },
        { candidates: [{ content: { parts: [{ text: VALID_JSON }] }, finishReason: 'STOP' }] },
        { usageMetadata: { thoughtsTokenCount: tokens } },
      ])
    })
    const model = makeModel(baseUrl, { protocol: 'gemini' })
    const ready = vi.fn()
    const result = await probeModelReasoning(model, undefined, { onProvisionalReady: ready })
    const controls = [{ thinkingLevel: 'low' }, undefined, ...(fallback ? [{ thinkingBudget: 512 }] : []),
      { thinkingLevel: 'minimal' }, ...(fallback ? [{ thinkingBudget: 0 }] : [])]
    expect(configs).toEqual(controls.map(thinkingConfig => ({ maxOutputTokens: 1536, ...(thinkingConfig && { thinkingConfig }) })))
    expect(paths.every(path => path === '/v1/v1beta/models/test-reasoning-model:streamGenerateContent?alt=sse')).toBe(true)
    expect(headers.every(key => key === SECRET_KEY)).toBe(true)
    expect(result.baseline).toMatchObject({ reasoningTokens: 1200, reasoningChars: 8, visibleChars: VALID_JSON.length })
    expect(result.mapping).toEqual({
      adapter: fallback ? 'gemini-thinking-budget' : 'gemini-thinking-level',
      supportedEfforts: ['off', 'low'],
      providerValues: fallback ? { off: 0, low: 512 } : { off: 'minimal', low: 'low' },
    })
    expect(ready).toHaveBeenCalledOnce()
    const persisted = applyAutoProbeResultToStoredModel(model, resolveAutoProbeFingerprint(model)!, result)
    expect(persisted?.reasoningAutoProbe).toMatchObject({ status: 'probed', version: 2, mapping: result.mapping })
  })

  it('accepts a single fenced JSON answer block in probe responses', async () => {
    const fenced = `\`\`\`json\n${VALID_JSON}\n\`\`\``
    const baseUrl = await startServer(async (body, _req, res) => {
      if (body.reasoning_effort === 'low') {
        await sseChunks(res, normalEvents({ reasoningTokens: 200, content: fenced }))
        return
      }
      if (body.reasoning_effort === 'none') {
        await sseChunks(res, normalEvents({ reasoningTokens: 0, content: fenced }))
        return
      }
      await sseChunks(res, normalEvents({ reasoning: '思'.repeat(900), reasoningTokens: 1200, content: fenced }))
    })
    const result = await probeModelReasoning(makeModel(baseUrl))
    expect(result.status).toBe('probed')
    expect(result.mapping?.supportedEfforts).toEqual(['off', 'low'])
  })

  it.each([500, 502, 504])('continues probing alternate wire formats when one candidate returns HTTP %i', async status => {
    const baseUrl = await startServer(async (body, _req, res) => {
      if (body.reasoning_effort === 'low' || body.reasoning_effort === 'none') {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'unsupported field' } }))
        return
      }
      if (body.enable_thinking === false) {
        await sseChunks(res, normalEvents({ reasoningTokens: 0 }))
        return
      }
      if (body.enable_thinking === true && body.thinking_budget === 512) {
        await sseChunks(res, normalEvents({ reasoningTokens: 250 }))
        return
      }
      await sseChunks(res, normalEvents({ reasoning: '思'.repeat(900), reasoningTokens: 1200 }))
    })
    const result = await probeModelReasoning(makeModel(baseUrl))
    expect(result.status).toBe('probed')
    expect(result.mapping).toEqual({
      adapter: 'openai-thinking-budget',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 0, low: 512 },
    })
  })

  it('treats Gemini usageMetadata without thoughtsTokenCount on zero-thought completion as 0 reasoning tokens', async () => {
    const baseUrl = await startServer((body, _req, res) => {
      const config = body.generationConfig as { thinkingConfig?: { thinkingLevel?: string } }
      const level = config.thinkingConfig?.thinkingLevel
      if (level === 'minimal') {
        void sseChunks(res, [
          { candidates: [{ content: { parts: [{ text: VALID_JSON }] }, finishReason: 'STOP' }] },
          { usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 24, totalTokenCount: 144 } },
        ])
        return
      }
      const tokens = level === 'low' ? 280 : 1200
      void sseChunks(res, [
        { candidates: [{ content: { parts: [{ text: 'thinking', thought: true }] } }] },
        { candidates: [{ content: { parts: [{ text: VALID_JSON }] }, finishReason: 'STOP' }] },
        { usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 24, thoughtsTokenCount: tokens, totalTokenCount: 144 + tokens } },
      ])
    })
    const result = await probeModelReasoning(makeModel(baseUrl, { protocol: 'gemini' }))
    expect(result.status).toBe('probed')
    expect(result.mapping).toEqual({
      adapter: 'gemini-thinking-level',
      supportedEfforts: ['off', 'low'],
      providerValues: { off: 'minimal', low: 'low' },
    })
  })

  it('does not validate low effort from a normally completed secondary baseline with a wrong answer', async () => {
    let secondaryCalls = 0
    const baseUrl = await startServer(async (body, _req, res) => {
      const prompt = JSON.stringify(body.messages)
      const isSecondary = prompt.includes('holder1037')
      const isLow = body.reasoning_effort === 'low'
      if (!isSecondary) {
        await sseChunks(res, normalEvents({ reasoningTokens: isLow ? 150 : 260, content: VALID_JSON }))
        return
      }
      secondaryCalls += 1
      if (isLow) {
        await sseChunks(res, normalEvents({ reasoningTokens: 150, content: SECOND_JSON }))
        return
      }
      await sseChunks(res, normalEvents({
        reasoningTokens: 400,
        content: JSON.stringify({ witnessConsistent: false, holder1037: 'Ben', blue1042: 8, redFinal: 4 }),
      }))
    })
    const result = await probeModelReasoning(makeModel(baseUrl))
    expect(secondaryCalls).toBe(2)
    expect(result.status).toBe('inconclusive')
    expect(result.mapping).toBeUndefined()
  })

  it.each([400, 422, 502] as const)('stops with PROBE_TIMEOUT without extra requests or false rejection when a %i error body stalls until timeout', async status => {
    vi.useFakeTimers()
    let calls = 0
    const onRejected = vi.fn()
    vi.stubGlobal('fetch', async () => {
      calls += 1
      return new Response(new ReadableStream(), { status })
    })
    try {
      const pending = probeModelReasoning(makeModel('https://relay.example.test/v1'), undefined, { onRejected })
      await vi.advanceTimersByTimeAsync(75_000)
      const result = await pending
      expect(calls).toBe(1)
      expect(onRejected).not.toHaveBeenCalled()
      expect(result).toMatchObject({ status: 'error', error: 'PROBE_TIMEOUT' })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([408, 524] as const)('classifies HTTP %i gateway/request timeout as PROBE_TIMEOUT without extra baseline call and never caches non-reasoning', async status => {
    const onTimeoutObserved = vi.fn()
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { reasoning_effort?: string }
      if (body.reasoning_effort === 'low') return new Response('timeout', { status })
      return eventStream(normalEvents({ reasoningTokens: 0 }))
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await probeModelReasoning(makeModel('https://relay.example'), undefined, { onTimeoutObserved })
    expect(onTimeoutObserved).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(result).toMatchObject({ status: 'error', error: 'PROBE_TIMEOUT' })
  })

  it('preserves terminal balance and cancellation classifications on HTTP 524', async () => {
    const balanceFetch = vi.fn(async () => new Response('NO_FUNDS', { status: 524 }))
    vi.stubGlobal('fetch', balanceFetch)
    expect(await probeModelReasoning(makeModel('https://relay.example')))
      .toMatchObject({ status: 'error', error: 'PROBE_NO_BALANCE' })
    expect(balanceFetch).toHaveBeenCalledOnce()

    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn(async () => {
      controller.abort()
      return new Response('timeout', { status: 524 })
    }))
    expect(await probeModelReasoning(makeModel('https://relay.example'), controller.signal))
      .toMatchObject({ status: 'inconclusive' })
  })

  it.each([
    ['HeadersTimeoutError', 'UND_ERR_HEADERS_TIMEOUT'],
    ['BodyTimeoutError', 'UND_ERR_BODY_TIMEOUT'],
  ] as const)('classifies undici %s (%s) thrown before call timer as PROBE_TIMEOUT', async (name, code) => {
    const onTimeoutObserved = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw Object.assign(new Error(name), { name, code })
    }))
    const result = await probeModelReasoning(makeModel('https://relay.example'), undefined, { onTimeoutObserved })
    expect(onTimeoutObserved).toHaveBeenCalledOnce()
    expect(result).toMatchObject({ status: 'error', error: 'PROBE_TIMEOUT' })
  })
})
