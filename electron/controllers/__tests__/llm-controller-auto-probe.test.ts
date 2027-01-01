import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import { resolveAutoProbeFingerprint } from '../../../src/shared/reasoning-auto-probe'
import type {
  ReasoningAutoProbeEvent,
  ReasoningAutoProbeRecord,
  ReasoningProbeResult,
  VerifiedReasoningMapping,
} from '../../../src/shared/reasoning-types'

type IpcHandler = (...args: unknown[]) => Promise<unknown>

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  models: { current: [] as unknown[] },
  globalConfig: { current: {} as Record<string, unknown> },
  timeoutMarkers: { current: {} as Record<string, unknown> },
  failModelsWrite: { current: false },
}))

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents: vi.fn(),
    getAllWindows: vi.fn(() => []),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: IpcHandler) => {
      mocks.handlers.set(channel, handler)
    }),
  },
}))

vi.mock('../../utils/config-utils', () => ({
  MODELS_CONFIG_PATH: 'models.json',
  GLOBAL_CONFIG_PATH: 'config.json',
  DEFAULT_GLOBAL_CONFIG: {},
  readJsonFile: vi.fn((filePath: string, fallback: unknown) => {
    if (filePath === 'models.json') return structuredClone(mocks.models.current)
    if (filePath === 'config.json') return structuredClone(mocks.globalConfig.current)
    return fallback
  }),
  tryReadJsonFile: vi.fn((filePath: string) => ({
    status: 'ok',
    value: structuredClone(
      filePath === 'models.json' ? mocks.models.current
        : filePath.endsWith('reasoning-probe-backoff.json') ? mocks.timeoutMarkers.current
        : mocks.globalConfig.current,
    ),
  })),
  writeJsonFile: vi.fn((filePath: string, value: unknown) => {
    if (filePath === 'models.json') {
      if (mocks.failModelsWrite.current) throw new Error('DISK_WRITE_FAILED')
      mocks.models.current = structuredClone(value) as unknown[]
    }
    if (filePath === 'config.json') mocks.globalConfig.current = structuredClone(value) as Record<string, unknown>
    if (filePath.endsWith('reasoning-probe-backoff.json')) mocks.timeoutMarkers.current = structuredClone(value) as Record<string, unknown>
  }),
}))

vi.mock('../../llm/llm-factory', () => ({ LLMFactory: { getProvider: vi.fn() } }))

import { registerLLMController } from '../llm-controller'

const LOW_MAPPING: VerifiedReasoningMapping = {
  adapter: 'openai-reasoning-effort',
  supportedEfforts: ['low'],
  providerValues: { low: 'low' },
}

function modelProfile(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'm1',
    name: 'Custom Flash',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'acme/flash-v1',
    apiKey: 'sk-test-controller-key-123456',
    baseUrl: 'https://compatible.example/v1',
    temperature: 0.7,
    maxTokens: 4096,
    purposes: ['generation'],
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

const stored = () => mocks.models.current[0] as ModelProfile
const call = (channel: string, ...args: unknown[]) => mocks.handlers.get(channel)!({}, ...args)

beforeEach(() => {
  mocks.handlers.clear()
  mocks.models.current = [modelProfile()]
  mocks.globalConfig.current = {}
  mocks.timeoutMarkers.current = {}
  mocks.failModelsWrite.current = false
})

const configChanges = [
  ['更换凭据', { apiKey: 'replacement' }],
  ['更换模型', { modelName: 'acme/replacement' }],
  ['更换服务地址', { baseUrl: 'https://replacement.example/v1' }],
  ['更换供应商', { provider: 'openai' }],
  ['更换协议', { protocol: 'gemini' }],
] as const

describe('llm-controller auto reasoning probe', () => {
  it.each(configChanges)('%s时清除超时退避，新请求等待新配置的验证', async (_label, change) => {
    vi.useFakeTimers()
    const first = deferred<ReasoningProbeResult>()
    const next = deferred<ReasoningProbeResult>()
    const probe = vi.fn(() => next.promise).mockReturnValueOnce(first.promise)
    const { reasoningReadiness: gate, cancelAllAutoProbes } = registerLLMController({ emitAutoProbe: vi.fn(), probe })
    const ready = () => gate.ensureReady(stored(), { signal: new AbortController().signal, waitMs: 60_000 })
    try {
      const writing = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await writing).toMatchObject({ kind: 'provisional' })
      first.resolve({ status: 'error', attempts: [], error: 'PROBE_TIMEOUT' })
      await vi.advanceTimersByTimeAsync(0)
      expect(await ready()).toMatchObject({ reason: 'backoff' })
      expect(await call('llm:save-model', { ...stored(), ...change })).toEqual({ success: true })
      const received = vi.fn()
      const result = ready().then(received)
      await vi.advanceTimersByTimeAsync(59_999)
      expect(probe).toHaveBeenCalledTimes(2)
      expect(received).not.toHaveBeenCalled()
      next.resolve({ status: 'non-reasoning', attempts: [] })
      await result
      expect(received).toHaveBeenCalledWith({ kind: 'uncontrolled', reason: 'non-reasoning' })
      expect(stored().reasoningAutoProbe).toMatchObject({ probedFor: resolveAutoProbeFingerprint(stored()) })
    } finally {
      cancelAllAutoProbes()
      vi.useRealTimers()
    }
  })

  it.each(configChanges)('%s时清除自动记录，迟到的旧探测不放行首次新请求', async (_label, change) => {
    vi.useFakeTimers()
    const original = modelProfile()
    const probedFor = resolveAutoProbeFingerprint(original)!
    original.reasoningAutoProbe = { version: 2, status: 'probed', mapping: LOW_MAPPING,
      probedAt: '2020-01-01T00:00:00.000Z', probedFor }
    mocks.models.current = [original]
    const old = deferred<ReasoningProbeResult>()
    const next = deferred<ReasoningProbeResult>()
    const probe = vi.fn(() => next.promise).mockReturnValueOnce(old.promise)
    const { reasoningReadiness: gate, cancelAllAutoProbes } = registerLLMController({ emitAutoProbe: vi.fn(), probe })
    const ready = () => gate.ensureReady(stored(), { signal: new AbortController().signal, waitMs: 60_000 })
    try {
      const initial = vi.fn()
      void ready().then(initial)
      await vi.advanceTimersByTimeAsync(0)
      expect(initial).toHaveBeenCalledOnce()
      expect(probe).toHaveBeenCalledOnce()
      expect(await call('llm:save-model', { ...original, ...change })).toEqual({ success: true })
      expect(stored().reasoningAutoProbe).toBeUndefined()
      const received = vi.fn()
      const result = ready().then(received)
      old.resolve({ status: 'probed', attempts: [], mapping: LOW_MAPPING,
        provenance: { source: 'probed', probedAt: new Date().toISOString(), probedFor } })
      await vi.advanceTimersByTimeAsync(0)
      expect(probe).toHaveBeenCalledTimes(2)
      expect(stored().reasoningAutoProbe).toBeUndefined()
      expect(received).not.toHaveBeenCalled()
      next.resolve({ status: 'non-reasoning', attempts: [] })
      await result
      expect(received).toHaveBeenCalledWith({ kind: 'uncontrolled', reason: 'non-reasoning' })
      expect(stored().reasoningAutoProbe).toMatchObject({ status: 'non-reasoning', probedFor: resolveAutoProbeFingerprint(stored()) })
    } finally {
      cancelAllAutoProbes()
      vi.useRealTimers()
    }
  })

  it('keeps a rejected manual directive across a rename until the request configuration changes', async () => {
    const model = modelProfile({ reasoningMapping: LOW_MAPPING, reasoningMappingProvenance: { source: 'manual' } })
    mocks.models.current = [model]
    const { reasoningReadiness: gate } = registerLLMController({
      emitAutoProbe: vi.fn(), probe: async () => ({ status: 'inconclusive', attempts: [] }),
    })
    const ready = () => gate.ensureReady(stored(), { signal: new AbortController().signal, waitMs: 60_000 })
    gate.quarantineDirective(model.id, resolveAutoProbeFingerprint(model)!,
      { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' }, model.apiKey)
    expect(await call('llm:save-model', { ...model, name: 'Renamed' })).toEqual({ success: true })
    expect(await ready()).toEqual({ kind: 'uncontrolled', reason: 'quarantined' })
    expect(await call('llm:save-model', { ...stored(), apiKey: 'rotated' })).toEqual({ success: true })
    expect(await ready()).toEqual({ kind: 'verified', mapping: LOW_MAPPING })
  })

  it('validates modelId and ignores renderer-supplied reasoningAutoProbe on save', async () => {
    const events: ReasoningAutoProbeEvent[] = []
    registerLLMController({ emitAutoProbe: e => events.push(e), probe: async () => ({ status: 'inconclusive', attempts: [] }) })

    expect(await call('llm:auto-probe-reasoning', '')).toEqual({ started: false })
    expect(await call('llm:auto-probe-reasoning', '   ')).toEqual({ started: false })
    expect(await call('llm:auto-probe-reasoning', 123)).toEqual({ started: false })

    const forged = {
      ...modelProfile(),
      reasoningAutoProbe: {
        status: 'uncontrollable',
        probedFor: resolveAutoProbeFingerprint(modelProfile())!,
        probedAt: '2026-12-19T00:00:00.000Z',
      } satisfies ReasoningAutoProbeRecord,
    }
    expect(await call('llm:save-model', forged)).toEqual({ success: true })
    expect(stored().reasoningAutoProbe).toBeUndefined()
  })

  it('preserves probed mapping when saving an old draft with only display name and temperature changed', async () => {
    const base = modelProfile()
    const fp = resolveAutoProbeFingerprint(base)!
    const events: ReasoningAutoProbeEvent[] = []
    const probe = vi.fn(async (): Promise<ReasoningProbeResult> => ({
      status: 'probed',
      attempts: [],
      mapping: LOW_MAPPING,
      provenance: { source: 'probed', probedFor: fp, probedAt: '2026-12-19T00:00:00.000Z' },
    }))
    registerLLMController({ emitAutoProbe: e => events.push(e), probe })

    expect(await call('llm:auto-probe-reasoning', 'm1')).toEqual({ started: true })
    await vi.waitFor(() => expect(stored().reasoningAutoProbe).toMatchObject({ version: 2, status: 'probed', mapping: LOW_MAPPING }))

    expect(await call('llm:save-model', modelProfile({ name: 'Renamed', temperature: 0.4 }))).toEqual({ success: true })
    expect(stored().name).toBe('Renamed')
    expect(stored().temperature).toBe(0.4)
    expect(stored().reasoningAutoProbe).toMatchObject({ version: 2, status: 'probed', mapping: LOW_MAPPING })
    expect(stored().reasoningMappingProvenance).toBeUndefined()
  })

  it('preserves selected v2 evidence across a rename when stored also has a matching legacy probed mapping and ignores forged probe records', async () => {
    const base = modelProfile()
    const fp = resolveAutoProbeFingerprint(base)!
    const highMapping: VerifiedReasoningMapping = {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['high'],
      providerValues: { high: 'high' },
    }
    const v2Evidence: ReasoningAutoProbeRecord = {
      version: 2,
      status: 'probed',
      mapping: highMapping,
      probedFor: fp,
      probedAt: '2026-12-20T00:00:00.000Z',
    }
    const existing = modelProfile({
      reasoningMapping: LOW_MAPPING,
      reasoningMappingProvenance: { source: 'probed', probedFor: fp, probedAt: '2026-12-19T00:00:00.000Z' },
      reasoningAutoProbe: v2Evidence,
    })
    mocks.models.current = [existing]
    registerLLMController({ probe: async () => ({ status: 'inconclusive', attempts: [] }) })

    expect(await call('llm:save-model', {
      ...existing,
      name: 'Renamed',
      reasoningAutoProbe: { status: 'uncontrollable', probedFor: fp, probedAt: '2026-12-21T00:00:00.000Z' },
    })).toEqual({ success: true })
    expect(stored().name).toBe('Renamed')
    expect(stored().reasoningAutoProbe).toEqual(v2Evidence)
    expect(stored().reasoningMapping).toEqual(LOW_MAPPING)
  })

  it('preserves current v2 evidence when a draft still carries a stale legacy probe', async () => {
    const model = modelProfile()
    const current = resolveAutoProbeFingerprint(model)!
    const stale = { ...current, modelName: 'previous' }
    const draft = modelProfile({
      reasoningMapping: LOW_MAPPING,
      reasoningMappingProvenance: { source: 'probed', probedFor: stale, probedAt: '2026-12-18T00:00:00.000Z' },
    })
    const evidence = {
      version: 2, status: 'probed', mapping: LOW_MAPPING, probedFor: current, probedAt: '2026-12-19T00:00:00.000Z',
    } as const
    mocks.models.current = [{ ...draft, reasoningAutoProbe: evidence }]
    registerLLMController({ probe: async () => ({ status: 'inconclusive', attempts: [] }) })
    expect(await call('llm:save-model', draft)).toEqual({ success: true })
    expect(stored().reasoningAutoProbe).toEqual(evidence)
    expect(stored().reasoningMapping).toBeUndefined()
  })

  it('invalidates disk evidence on key rotation even if the endpoint fingerprint is unchanged', async () => {
    const base = modelProfile()
    mocks.models.current = [{
      ...base,
      reasoningAutoProbe: {
        version: 2, status: 'probed', mapping: LOW_MAPPING,
        probedFor: resolveAutoProbeFingerprint(base)!, probedAt: '2026-12-19T00:00:00.000Z',
      },
    }]
    registerLLMController({ probe: async () => ({ status: 'inconclusive', attempts: [] }) })
    expect(await call('llm:save-model', { ...base, apiKey: 'rotated' })).toEqual({ success: true })
    expect(stored().reasoningAutoProbe).toBeUndefined()
  })

  it('does not cancel in-flight auto probe when saving display name only, and merges cleanly', async () => {
    const base = modelProfile()
    const fp = resolveAutoProbeFingerprint(base)!
    const gate = deferred<ReasoningProbeResult>()
    const events: ReasoningAutoProbeEvent[] = []
    let aborted = false
    registerLLMController({
      emitAutoProbe: e => events.push(e),
      probe: (_model, signal) => {
        signal?.addEventListener('abort', () => { aborted = true })
        return gate.promise
      },
    })

    expect(await call('llm:auto-probe-reasoning', 'm1')).toEqual({ started: true })
    expect(await call('llm:save-model', modelProfile({ name: 'New Name' }))).toEqual({ success: true })
    expect(aborted).toBe(false)

    gate.resolve({
      status: 'probed',
      attempts: [],
      mapping: LOW_MAPPING,
      provenance: { source: 'probed', probedFor: fp, probedAt: '2026-12-19T00:00:00.000Z' },
    })
    await vi.waitFor(() => expect(events.some(e => e.phase === 'probed')).toBe(true))
    expect(stored().name).toBe('New Name')
    expect(stored().reasoningAutoProbe).toMatchObject({ version: 2, status: 'probed', mapping: LOW_MAPPING })
  })

  it('clears mapping, provenance, and autoProbe record on explicit clearReasoningMapping option', async () => {
    const base = modelProfile()
    const fp = resolveAutoProbeFingerprint(base)!
    mocks.models.current = [{
      ...base,
      reasoningMapping: LOW_MAPPING,
      reasoningMappingProvenance: { source: 'probed', probedFor: fp, probedAt: '2026-12-19T00:00:00.000Z' },
      reasoningAutoProbe: { status: 'uncontrollable', probedFor: fp, probedAt: '2026-12-19T00:00:00.000Z' },
    }]
    registerLLMController({ emitAutoProbe: vi.fn(), probe: async () => ({ status: 'inconclusive', attempts: [] }) })

    expect(await call('llm:save-model', modelProfile(), { clearReasoningMapping: true })).toEqual({ success: true })
    expect(stored().reasoningMapping).toBeUndefined()
    expect(stored().reasoningMappingProvenance).toBeUndefined()
    expect(stored().reasoningAutoProbe).toBeUndefined()
  })

  it('cancels in-flight auto probe on delete-model and manual probe-reasoning', async () => {
    const gate = deferred<ReasoningProbeResult>()
    const events: ReasoningAutoProbeEvent[] = []
    let aborted = false
    const probe = vi.fn(async (_model: ModelProfile, signal?: AbortSignal) => {
      if (probe.mock.calls.length === 1) {
        signal?.addEventListener('abort', () => { aborted = true })
        return gate.promise
      }
      return { status: 'non-reasoning' as const, attempts: [] }
    })
    registerLLMController({
      emitAutoProbe: e => events.push(e),
      probe,
    })

    expect(await call('llm:auto-probe-reasoning', 'm1')).toEqual({ started: true })
    expect(await call('llm:probe-reasoning', modelProfile())).toEqual({ status: 'non-reasoning', attempts: [] })
    expect(probe).toHaveBeenCalledTimes(2)
    expect(aborted).toBe(true)
    expect(events.map(e => e.phase)).toEqual(['running', 'settled'])

    aborted = false
    const gate2 = deferred<ReasoningProbeResult>()
    const events2: ReasoningAutoProbeEvent[] = []
    mocks.handlers.clear()
    registerLLMController({
      emitAutoProbe: e => events2.push(e),
      probe: (_model, signal) => {
        signal?.addEventListener('abort', () => { aborted = true })
        return gate2.promise
      },
    })
    expect(await call('llm:auto-probe-reasoning', 'm1')).toEqual({ started: true })
    await call('llm:delete-model', 'm1')
    expect(aborted).toBe(true)
    expect(mocks.models.current).toEqual([])
    gate2.resolve({ status: 'non-reasoning', attempts: [] })
    await Promise.resolve()
    expect(mocks.models.current).toEqual([])
    expect(events2.map(e => e.phase)).toEqual(['running', 'settled'])
  })

  it('does not cancel in-flight auto probe when save-model or delete-model fails to write disk', async () => {
    const gate = deferred<ReasoningProbeResult>()
    const events: ReasoningAutoProbeEvent[] = []
    let aborted = false
    registerLLMController({
      emitAutoProbe: e => events.push(e),
      probe: (_model, signal) => {
        signal?.addEventListener('abort', () => { aborted = true })
        return gate.promise
      },
    })

    expect(await call('llm:auto-probe-reasoning', 'm1')).toEqual({ started: true })
    mocks.failModelsWrite.current = true
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await call('llm:save-model', modelProfile(), { clearReasoningMapping: true })).toMatchObject({ success: false })
      expect(aborted).toBe(false)
      expect(await call('llm:delete-model', 'm1')).toMatchObject({ success: false })
      expect(aborted).toBe(false)
    } finally {
      errorSpy.mockRestore()
    }
    expect(events.map(e => e.phase)).toEqual(['running'])
  })

  it('cancels in-flight auto probe when apiKey or purposes change', async () => {
    for (const patch of [{ apiKey: 'sk-replaced-key-999999' }, { purposes: ['generation', 'embedding'] }] as Partial<ModelProfile>[]) {
      mocks.handlers.clear()
      mocks.models.current = [modelProfile()]
      const gate = deferred<ReasoningProbeResult>()
      const events: ReasoningAutoProbeEvent[] = []
      let aborted = false
      registerLLMController({
        emitAutoProbe: e => events.push(e),
        probe: (_model, signal) => {
          signal?.addEventListener('abort', () => { aborted = true })
          return gate.promise
        },
      })

      expect(await call('llm:auto-probe-reasoning', 'm1')).toEqual({ started: true })
      expect(await call('llm:save-model', modelProfile(patch))).toEqual({ success: true })
      expect(aborted).toBe(true)
      expect(events.map(e => e.phase)).toEqual(patch.apiKey ? ['running', 'settled', 'running'] : ['running', 'settled'])
    }
  })

  it('rejects non-string incoming identity fields instead of silently saving corrupted profile', async () => {
    registerLLMController({ emitAutoProbe: vi.fn(), probe: async () => ({ status: 'inconclusive', attempts: [] }) })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const result = await call('llm:save-model', { ...modelProfile(), baseUrl: 123 })
      expect(result).toMatchObject({ success: false })
    } finally {
      errorSpy.mockRestore()
    }
    expect(stored().baseUrl).toBe('https://compatible.example/v1')
  })

  it('strips stale probed mapping on identity change while allowing explicit manual mapping', async () => {
    const base = modelProfile()
    const oldFp = resolveAutoProbeFingerprint(base)!
    registerLLMController({ emitAutoProbe: vi.fn(), probe: async () => ({ status: 'inconclusive', attempts: [] }) })

    expect(await call('llm:save-model', modelProfile({
      modelName: 'acme/flash-v2',
      reasoningMapping: LOW_MAPPING,
      reasoningMappingProvenance: { source: 'probed', probedFor: oldFp, probedAt: '2026-12-19T00:00:00.000Z' },
    }))).toEqual({ success: true })
    expect(stored().modelName).toBe('acme/flash-v2')
    expect(stored().reasoningMapping).toBeUndefined()
    expect(stored().reasoningMappingProvenance).toBeUndefined()

    expect(await call('llm:save-model', modelProfile({
      modelName: 'acme/flash-v3',
      reasoningMapping: LOW_MAPPING,
      reasoningMappingProvenance: { source: 'manual' },
    }))).toEqual({ success: true })
    expect(stored().modelName).toBe('acme/flash-v3')
    expect(stored().reasoningMapping).toEqual(LOW_MAPPING)
    expect(stored().reasoningMappingProvenance).toEqual({ source: 'manual' })
  })

  it('silently strips malformed reasoningAutoProbe on load and save without throwing', async () => {
    mocks.models.current = [{ ...modelProfile(), reasoningAutoProbe: { status: 'probed', bad: 1 } }]
    registerLLMController({ emitAutoProbe: vi.fn(), probe: async () => ({ status: 'inconclusive', attempts: [] }) })

    const listed = await call('llm:list-models') as ModelProfile[]
    expect(listed[0].reasoningAutoProbe).toBeUndefined()
    expect(await call('llm:save-model', modelProfile({ name: 'Clean' }))).toEqual({ success: true })
    expect(stored().name).toBe('Clean')
    expect(stored().reasoningAutoProbe).toBeUndefined()
  })

  it('schedules on save, defers a failed test and persists evidence independently of leases', async () => {
    const base = modelProfile()
    const fp = resolveAutoProbeFingerprint(base)!
    const events: ReasoningAutoProbeEvent[] = []
    const controller = registerLLMController({
      emitAutoProbe: e => events.push(e),
      probe: async () => ({
        status: 'probed',
        attempts: [],
        mapping: LOW_MAPPING,
        provenance: { source: 'probed', probedFor: fp, probedAt: '2026-12-19T00:00:00.000Z' },
      }),
    })

    expect(await call('llm:save-model', base, { deferAutoProbe: true })).toEqual({ success: true })
    expect(events).toEqual([])
    const lease = controller.modelExecutionLeases.begin(base.id)
    expect(await call('llm:save-model', base)).toEqual({ success: true })
    expect(events.map(e => e.phase)).toEqual(['running', 'probed'])
    expect(stored().reasoningMapping).toBeUndefined()
    expect(stored().reasoningAutoProbe).toMatchObject({ version: 2, status: 'probed', mapping: LOW_MAPPING })
    expect(controller.modelExecutionLeases.begin(base.id).modelRevision).toBe(lease.modelRevision)
  })

  it('persists timeout backoff across controller restart without plaintext secrets and clears on clearReasoningMapping', async () => {
    vi.useFakeTimers()
    const first = registerLLMController({
      emitAutoProbe: vi.fn(),
      probe: async () => ({ status: 'error', attempts: [], error: 'PROBE_TIMEOUT' }),
    })
    try {
      expect(await first.reasoningReadiness.ensureReady(stored(), { signal: new AbortController().signal, waitMs: 60_000 }))
        .toEqual({ kind: 'uncontrolled', reason: 'retryable' })
      first.cancelAllAutoProbes()
      expect(Object.keys(mocks.timeoutMarkers.current)).toEqual(['m1'])
      expect(JSON.stringify(mocks.timeoutMarkers.current)).not.toContain(stored().apiKey)

      mocks.handlers.clear()
      const restartedProbe = vi.fn(() => new Promise<ReasoningProbeResult>(() => {}))
      const second = registerLLMController({ emitAutoProbe: vi.fn(), probe: restartedProbe })
      try {
        const received = vi.fn()
        void second.reasoningReadiness.ensureReady(stored(), { signal: new AbortController().signal, waitMs: 60_000 }).then(received)
        await vi.advanceTimersByTimeAsync(0)
        expect(received).toHaveBeenCalledWith({ kind: 'uncontrolled', reason: 'refreshing' })
        expect(restartedProbe).toHaveBeenCalledOnce()

        expect(await call('llm:save-model', stored(), { clearReasoningMapping: true })).toEqual({ success: true })
        expect(Object.keys(mocks.timeoutMarkers.current)).toEqual([])
      } finally {
        second.cancelAllAutoProbes()
      }
    } finally {
      first.cancelAllAutoProbes()
      vi.useRealTimers()
    }
  })
})
