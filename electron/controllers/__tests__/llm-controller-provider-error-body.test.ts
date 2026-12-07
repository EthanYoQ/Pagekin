import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { ModelProfile } from '../../../src/shared/ipc-channels'
import type { ModelProtocol } from '../../../src/shared/model-protocols'

type IpcHandler = (...args: unknown[]) => Promise<unknown>

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
}))

vi.mock('electron', () => ({
  app: { getLocale: () => 'zh-CN' },
  ipcMain: { handle: vi.fn((channel: string, handler: IpcHandler) => { mocks.handlers.set(channel, handler) }) },
}))

vi.mock('../../utils/config-utils', () => ({
  MODELS_CONFIG_PATH: 'models.json',
  GLOBAL_CONFIG_PATH: 'config.json',
  DEFAULT_GLOBAL_CONFIG: { proxy: { enabled: false } },
  readJsonFile: vi.fn((filePath: string, fallback: unknown) => filePath === 'models.json' ? [] : fallback),
  tryReadJsonFile: vi.fn(() => ({ status: 'missing' })),
  writeJsonFile: vi.fn(),
}))

import { registerLLMController } from '../llm-controller'
import { rendered } from './rendered-failure'

const API_KEY = 'sk-live-secret-key-1141'
const SHOWN_LIMIT = 2_000

const PROTOCOLS: ModelProtocol[] = ['openai', 'anthropic', 'gemini', 'openai-responses']

function modelFor(protocol: ModelProtocol): ModelProfile {
  return {
    id: `m-${protocol}`,
    name: protocol,
    provider: 'custom',
    protocol,
    modelName: 'relay-model',
    apiKey: API_KEY,
    baseUrl: 'https://relay.example.com/v1',
    temperature: 0.7,
    maxTokens: 8192,
    purposes: ['generation'],
  }
}

const HTML_PAGE = `<!DOCTYPE html><html><head><title>Relay login</title></head><body>${'<div class="banner">sign in to continue</div>'.repeat(3_000)}</body></html>`

const errorJson = (protocol: ModelProtocol, message: string) => {
  const padding = 'p'.repeat(10_000)
  if (protocol === 'anthropic') return { id: 'msg_1', padding, type: 'error', error: { type: 'overloaded_error', message } }
  if (protocol === 'openai-responses') return { id: 'resp_1', padding, status: 'failed', output: [], error: { code: 'server_error', message } }
  return { id: 'x', padding, error: { code: 'quota_exceeded', message } }
}

function respondWith(status: number, body: string) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status, headers: { 'content-type': 'text/html' } })))
}

async function testConnection(protocol: ModelProtocol): Promise<{ success: boolean; error?: string }> {
  const handler = mocks.handlers.get('llm:test-connection')
  if (!handler) throw new Error('Missing llm:test-connection handler')
  const result = await handler({}, modelFor(protocol))
  expect(JSON.stringify(result)).not.toContain(API_KEY)
  return rendered(result as { success: boolean; error?: string }, 'zh-CN')
}

beforeAll(() => {
  registerLLMController()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('connection test shows the provider reply without flooding the message', () => {
  it.each(PROTOCOLS)('%s: a long non-2xx reply is cut to the shared limit', async protocol => {
    respondWith(502, HTML_PAGE)

    const result = await testConnection(protocol)

    expect(result.success).toBe(false)
    expect(result.error).toContain('HTTP 502')
    expect(result.error).toContain('<!DOCTYPE html><html><head><title>Relay login</title>')
    expect(result.error!.length).toBeLessThan(SHOWN_LIMIT + 200)
  })

  it.each(PROTOCOLS)('%s: a long non-JSON 200 reply shows its start and is cut to the shared limit', async protocol => {
    respondWith(200, HTML_PAGE)

    const result = await testConnection(protocol)

    expect(result.success).toBe(false)
    expect(result.error).toContain('HTTP 200')
    expect(result.error).toContain('<title>Relay login</title>')
    expect(result.error!.length).toBeLessThan(SHOWN_LIMIT + 200)
  })

  it.each(PROTOCOLS)('%s: a 200 reply carrying an error shows the upstream error even behind long fields', async protocol => {
    respondWith(200, JSON.stringify(errorJson(protocol, 'upstream says the quota for relay-model is used up')))

    const result = await testConnection(protocol)

    expect(result.success).toBe(false)
    expect(result.error).toContain('HTTP 200')
    expect(result.error).toContain('upstream says the quota for relay-model is used up')
    expect(result.error).not.toContain('ppppp')
  })

  it('openai-responses: a failed response without an error object still shows what the service returned', async () => {
    respondWith(200, JSON.stringify({ id: 'resp_2', status: 'failed', error: null, output: [] }))

    const result = await testConnection('openai-responses')

    expect(result.error).toContain('HTTP 200')
    expect(result.error).toContain('"status":"failed"')
  })

  it.each(PROTOCOLS)('%s: a short reply is shown unchanged', async protocol => {
    respondWith(401, '{"error":"invalid api key"}')

    const result = await testConnection(protocol)

    expect(result.error).toContain('HTTP 401')
    expect(result.error).toContain('{"error":"invalid api key"}')
  })
})
