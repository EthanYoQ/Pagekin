import { describe, expect, it, vi } from 'vitest'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import { resolveAutoProbeFingerprint } from '../../../src/shared/reasoning-auto-probe'
import { resolveReasoningPolicy } from '../../../src/shared/reasoning-policy'
import type {
  ReasoningAutoProbeEvent,
  ReasoningProbeResult,
  VerifiedReasoningMapping,
} from '../../../src/shared/reasoning-types'
import { applyLearnedReasoning, createAutoReasoningProbeCoordinator, type AutoReasoningProbeCoordinatorOptions } from '../auto-reasoning-probe'
import { probeModelReasoning } from '../reasoning-probe'

const SECRET_KEY = 'sk-test-secret-value-1234567890'
const SECRET_URL = 'https://secret-endpoint.example.com/v1?api_key=query-secret-987654'

function modelProfile(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'm1',
    name: 'Custom Flash',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'acme/flash-v1',
    apiKey: SECRET_KEY,
    baseUrl: SECRET_URL,
    temperature: 0.7,
    maxTokens: 4096,
    purposes: ['generation'],
    ...overrides,
  }
}

const LOW_MAPPING: VerifiedReasoningMapping = {
  adapter: 'openai-reasoning-effort',
  supportedEfforts: ['low'],
  providerValues: { low: 'low' },
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('applyLearnedReasoning', () => {
  const model = modelProfile()
  const record = { version: 2, status: 'probed', probedFor: resolveAutoProbeFingerprint(model)!,
    probedAt: '2020-01-01T00:00:00.000Z', mapping: LOW_MAPPING } as const
  const learned = { ...model, reasoningAutoProbe: record }

  it.each(['refreshing', 'retryable', 'backoff', 'wait-timeout'])('keeps matching evidence during %s', reason => {
    expect(applyLearnedReasoning(learned, { kind: 'uncontrolled', reason }).reasoningAutoProbe).toEqual(record)
  })

  it.each(['credentials-changed', 'quarantined', 'non-reasoning', 'unobservable', 'uncontrollable'])('drops invalidated evidence on %s', reason => {
    expect(applyLearnedReasoning(learned, { kind: 'uncontrolled', reason }).reasoningAutoProbe).toBeUndefined()
  })

  it('drops a negative record even when the refresh is transient', () => {
    const negative = { ...model, reasoningAutoProbe: { version: 2, status: 'non-reasoning',
      probedFor: record.probedFor, probedAt: record.probedAt } } as const
    expect(applyLearnedReasoning(negative, { kind: 'uncontrolled', reason: 'retryable' }).reasoningAutoProbe).toBeUndefined()
  })

  it('only reuses verified provenance for the current request fingerprint', () => {
    const verified = { kind: 'verified', mapping: LOW_MAPPING } as const
    expect(applyLearnedReasoning(learned, verified).reasoningMappingProvenance).toMatchObject({
      probedFor: record.probedFor, probedAt: record.probedAt,
    })
    const changed = { ...learned, modelName: 'different' }
    const provenance = applyLearnedReasoning(changed, verified).reasoningMappingProvenance
    expect(provenance).toMatchObject({ source: 'probed', probedFor: resolveAutoProbeFingerprint(changed) })
    expect(provenance).not.toMatchObject({ probedAt: record.probedAt })
    expect(applyLearnedReasoning(changed, { kind: 'uncontrolled', reason: 'backoff' }).reasoningAutoProbe).toBeUndefined()
  })
})

describe('createAutoReasoningProbeCoordinator', () => {
  it('writes probed mapping, emits running then probed, and ignores repeat schedule', async () => {
    let models = [modelProfile()]
    const events: ReasoningAutoProbeEvent[] = []
    const fp = resolveAutoProbeFingerprint(models[0])!
    const probe = vi.fn(async (): Promise<ReasoningProbeResult> => ({
      status: 'probed',
      attempts: [],
      mapping: LOW_MAPPING,
      provenance: { source: 'probed', probedFor: fp, probedAt: '2026-12-19T00:00:00.000Z' },
    }))
    const coordinator = createAutoReasoningProbeCoordinator({
      loadModelsForUpdate: () => structuredClone(models),
      saveModels: next => { models = structuredClone(next) },
      probe,
      emit: event => events.push(event),
      reportError: vi.fn(),
    })

    expect(coordinator.schedule('m1')).toEqual({ started: true })
    expect(coordinator.schedule('m1')).toEqual({ started: false })
    await vi.waitFor(() => expect(events).toHaveLength(2))
    expect(events).toEqual([
      { modelId: 'm1', phase: 'running', runId: 1 },
      { modelId: 'm1', phase: 'probed', runId: 1 },
    ])
    expect(models[0].reasoningAutoProbe).toMatchObject({ version: 2, status: 'probed', mapping: LOW_MAPPING })
    expect(models[0].reasoningMapping).toBeUndefined()
    expect(JSON.stringify(events)).not.toContain(SECRET_KEY)
    expect(JSON.stringify(events)).not.toContain(SECRET_URL)
    expect(coordinator.schedule('m1')).toEqual({ started: false })
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('shares one discovery across concurrent callers and discards late evidence after key rotation', async () => {
    const model = modelProfile()
    const pending = deferred<ReasoningProbeResult>()
    const saveModels = vi.fn()
    const probe = vi.fn(() => pending.promise)
    const emit = vi.fn()
    const coordinator = createAutoReasoningProbeCoordinator({ loadModelsForUpdate: () => [model], saveModels, probe, emit })
    coordinator.schedule(model.id)
    coordinator.schedule(model.id)
    expect(probe).toHaveBeenCalledTimes(1)
    model.apiKey = 'rotated'
    pending.resolve({ status: 'uncontrollable', attempts: [] })
    await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(2))
    expect(saveModels).not.toHaveBeenCalled()
  })

  it('emits settled once for error, inconclusive, thrown probe, and failed save with sanitized logs', async () => {
    for (const mode of ['error', 'inconclusive', 'throw', 'save-throw'] as const) {
      let models = [modelProfile()]
      const events: ReasoningAutoProbeEvent[] = []
      const logs: string[] = []
      const coordinator = createAutoReasoningProbeCoordinator({
        loadModelsForUpdate: () => structuredClone(models),
        saveModels: next => {
          if (mode === 'save-throw') throw new Error(`disk fail ${SECRET_KEY} ${SECRET_URL}`)
          models = structuredClone(next)
        },
        probe: async () => {
          if (mode === 'throw') throw new Error(`boom ${SECRET_KEY} ${SECRET_URL}`)
          if (mode === 'save-throw') return { status: 'uncontrollable', attempts: [] }
          return { status: mode, attempts: [] }
        },
        emit: event => events.push(event),
        reportError: message => logs.push(message),
      })

      expect(coordinator.schedule('m1')).toEqual({ started: true })
      await vi.waitFor(() => expect(events).toHaveLength(2))
      expect(events.map(e => e.phase)).toEqual(['running', 'settled'])
      for (const line of logs) {
        expect(line).not.toContain(SECRET_KEY)
        expect(line).not.toContain(SECRET_URL)
        expect(line).not.toContain('query-secret-987654')
      }
    }
  })

  it('does not resurrect deleted model or double-emit after cancel', async () => {
    let models = [modelProfile()]
    const events: ReasoningAutoProbeEvent[] = []
    const gate = deferred<ReasoningProbeResult>()
    let receivedSignal: AbortSignal | undefined
    const coordinator = createAutoReasoningProbeCoordinator({
      loadModelsForUpdate: () => structuredClone(models),
      saveModels: next => { models = structuredClone(next) },
      probe: (_model, signal) => {
        receivedSignal = signal
        return gate.promise
      },
      emit: event => events.push(event),
      reportError: vi.fn(),
    })

    expect(coordinator.schedule('m1')).toEqual({ started: true })
    models = []
    coordinator.cancel('m1')
    expect(receivedSignal?.aborted).toBe(true)
    gate.resolve({ status: 'non-reasoning', attempts: [] })
    await Promise.resolve()
    await Promise.resolve()
    expect(models).toEqual([])
    expect(events).toEqual([
      { modelId: 'm1', phase: 'running', runId: 1 },
      { modelId: 'm1', phase: 'settled', runId: 1 },
    ])
  })

  it('prevents deleted model from resurrecting even when probe finishes before cancel', async () => {
    let models = [modelProfile()]
    const events: ReasoningAutoProbeEvent[] = []
    const gate = deferred<ReasoningProbeResult>()
    const coordinator = createAutoReasoningProbeCoordinator({
      loadModelsForUpdate: () => structuredClone(models),
      saveModels: next => { models = structuredClone(next) },
      probe: () => gate.promise,
      emit: event => events.push(event),
      reportError: vi.fn(),
    })

    expect(coordinator.schedule('m1')).toEqual({ started: true })
    models = []
    gate.resolve({ status: 'non-reasoning', attempts: [] })
    await vi.waitFor(() => expect(events).toHaveLength(2))
    expect(models).toEqual([])
    expect(events.map(e => e.phase)).toEqual(['running', 'settled'])
  })

  it('aborts probe on safety timeout and emits settled once', async () => {
    vi.useFakeTimers()
    try {
      const models = [modelProfile()]
      const events: ReasoningAutoProbeEvent[] = []
      const coordinator = createAutoReasoningProbeCoordinator({
        loadModelsForUpdate: () => structuredClone(models),
        saveModels: vi.fn(),
        probe: (_model, signal) => new Promise<ReasoningProbeResult>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')))
        }),
        emit: event => events.push(event),
        timeoutMs: 50,
        reportError: vi.fn(),
      })

      expect(coordinator.schedule('m1')).toEqual({ started: true })
      await vi.advanceTimersByTimeAsync(60)
      expect(events).toEqual([
        { modelId: 'm1', phase: 'running', runId: 1 },
        { modelId: 'm1', phase: 'settled', runId: 1 },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('emits settled and releases active on safety timeout even when probe ignores AbortSignal', async () => {
    vi.useFakeTimers()
    try {
      const models = [modelProfile()]
      const events: ReasoningAutoProbeEvent[] = []
      const probe = vi.fn(() => new Promise<ReasoningProbeResult>(() => {}))
      const coordinator = createAutoReasoningProbeCoordinator({
        loadModelsForUpdate: () => structuredClone(models),
        saveModels: vi.fn(),
        probe,
        emit: event => events.push(event),
        timeoutMs: 50,
        reportError: vi.fn(),
      })

      expect(coordinator.schedule('m1')).toEqual({ started: true })
      await vi.advanceTimersByTimeAsync(60)
      expect(events).toEqual([
        { modelId: 'm1', phase: 'running', runId: 1 },
        { modelId: 'm1', phase: 'settled', runId: 1 },
      ])
      expect(coordinator.schedule('m1')).toEqual({ started: false })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(coordinator.schedule('m1')).toEqual({ started: true })
      expect(probe).toHaveBeenCalledTimes(2)
      coordinator.cancelAll()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels all active probes on cancelAll', async () => {
    const models = [modelProfile({ id: 'm1' }), modelProfile({ id: 'm2' })]
    const events: ReasoningAutoProbeEvent[] = []
    const signals: AbortSignal[] = []
    const coordinator = createAutoReasoningProbeCoordinator({
      loadModelsForUpdate: () => structuredClone(models),
      saveModels: vi.fn(),
      probe: (_model, signal) => {
        signals.push(signal)
        return new Promise<ReasoningProbeResult>(() => {})
      },
      emit: event => events.push(event),
      reportError: vi.fn(),
    })

    expect(coordinator.schedule('m1')).toEqual({ started: true })
    expect(coordinator.schedule('m2')).toEqual({ started: true })
    coordinator.cancelAll()
    expect(signals.every(signal => signal.aborted)).toBe(true)
    expect(events.filter(event => event.phase === 'settled')).toHaveLength(2)
  })

  it('persists negative terminal status immediately even while model is in generation', async () => {
    let models = [modelProfile()]
    const events: ReasoningAutoProbeEvent[] = []
    const saveModels = vi.fn((next: ModelProfile[]) => { models = structuredClone(next) })
    const coordinator = createAutoReasoningProbeCoordinator({
      loadModelsForUpdate: () => structuredClone(models),
      saveModels,
      probe: async () => ({ status: 'uncontrollable', attempts: [] }),
      emit: event => events.push(event),
      reportError: vi.fn(),
    })

    expect(coordinator.schedule('m1')).toEqual({ started: true })
    await vi.waitFor(() => expect(events).toHaveLength(2))
    expect(events).toEqual([
      { modelId: 'm1', phase: 'running', runId: 1 },
      { modelId: 'm1', phase: 'uncontrollable', runId: 1 },
    ])
    expect(saveModels).toHaveBeenCalledTimes(1)
    expect(models[0].reasoningAutoProbe?.status).toBe('uncontrollable')
  })
})

describe('first use readiness', () => {
  function setup(
    probe: NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>,
    profile = modelProfile(),
    options: Pick<AutoReasoningProbeCoordinatorOptions, 'now' | 'timeoutMs'> = {},
  ) {
    let models = [structuredClone(profile)]
    const gate = createAutoReasoningProbeCoordinator({
      ...options,
      loadModelsForUpdate: () => structuredClone(models), saveModels: next => { models = next }, emit: vi.fn(), probe,
    })
    const ready = (signal = new AbortController().signal) => gate.ensureReady(profile, { signal, waitMs: 60_000 })
    return { gate, ready, stored: () => models[0] }
  }

  const stalledFallback: NonNullable<AutoReasoningProbeCoordinatorOptions['probe']> = (_model, _signal, options) => {
    options?.onRejected?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })
    options?.onNumericFallbackStateChange?.(true)
    return new Promise(() => {})
  }

  it('系统时间回拨不延长重叠等待，也不重开已经结束的等待', async () => {
    vi.useFakeTimers()
    const { gate, ready } = setup(() => new Promise(() => {}))
    try {
      const received = vi.fn()
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(30_000)
      vi.setSystemTime(Date.now() - 3_600_000)
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(received).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(received).toHaveBeenCalledTimes(2)
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(0)
      expect(received).toHaveBeenCalledTimes(3)
      expect(received).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'provisional' }))
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it.each([
    ['https://relay.example/v1', 60_000, 15_000],
    ['http://localhost:11434/v1', 120_000, 30_000],
  ] as const)('固定记录时间不延长 %s 的数字回退宽限', async (baseUrl, waitMs, graceMs) => {
    vi.useFakeTimers()
    const model = modelProfile({ baseUrl })
    const { gate } = setup(stalledFallback, model, { now: () => '2026-01-01T00:00:00.000Z' })
    try {
      const received = vi.fn()
      const start = () => gate.ensureReady(model, { signal: new AbortController().signal, waitMs }).then(received)
      void start()
      await vi.advanceTimersByTimeAsync(waitMs + 1_000)
      void start()
      await vi.advanceTimersByTimeAsync(graceMs - 1_001)
      expect(received).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(received).toHaveBeenCalledTimes(2)
      expect(received).toHaveBeenLastCalledWith({ kind: 'uncontrolled', reason: 'wait-timeout' })
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('较短的调用期限只约束当前调用，不截短其他调用的等待或续开宽限', async () => {
    vi.useFakeTimers()
    const { gate, ready, stored } = setup(stalledFallback)
    try {
      const short = vi.fn()
      const regular = vi.fn()
      const start = (waitMs: number) => gate.ensureReady(stored(), { signal: new AbortController().signal, waitMs }).then(short)
      void start(1_000)
      void ready().then(regular)
      await vi.advanceTimersByTimeAsync(1_000)
      const timeout = { kind: 'uncontrolled', reason: 'wait-timeout' }
      expect(short).toHaveBeenCalledWith(timeout)
      await vi.advanceTimersByTimeAsync(64_000)
      void start(0)
      await vi.advanceTimersByTimeAsync(0)
      expect(short).toHaveBeenCalledTimes(2)
      expect(regular).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(regular).toHaveBeenCalledWith(timeout)
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('宽限期中途加入的请求也在探测总时限到达时结束', async () => {
    vi.useFakeTimers()
    const { gate, ready } = setup(stalledFallback, modelProfile(), { timeoutMs: 66_000 })
    try {
      const received = vi.fn()
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(65_000)
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(999)
      expect(received).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(received).toHaveBeenCalledTimes(2)
      expect(received).toHaveBeenLastCalledWith({ kind: 'uncontrolled', reason: 'retryable' })
      expect(await ready()).toEqual({ kind: 'uncontrolled', reason: 'backoff' })
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it.each(['medium', 'high', 'xhigh', 'max'] as const)('显式选择 %s 时，保存和顺序写作都不启动无法验证该档位的探测', async reasoningOverride => {
    const probe = vi.fn(async (): Promise<ReasoningProbeResult> => ({ status: 'inconclusive', attempts: [] }))
    const { gate, ready, stored } = setup(probe, modelProfile({ reasoningOverride }))
    expect(gate.schedule(stored().id)).toEqual({ started: false })
    for (let i = 0; i < 2; i++) {
      expect(await ready()).toMatchObject({ kind: 'uncontrolled' })
    }
    expect(probe).not.toHaveBeenCalled()
    expect(stored().reasoningAutoProbe).toBeUndefined()
  })

  it('手选关闭已有内置映射时沿用预设，未知端点仍需探测', async () => {
    const probe = vi.fn(async (): Promise<ReasoningProbeResult> => ({ status: 'inconclusive', attempts: [] }))
    const preset = modelProfile({ provider: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1',
      modelName: 'Qwen/Qwen3.8-27B', reasoningOverride: 'off' })
    const { ready, gate } = setup(probe, preset)
    expect(gate.schedule(preset.id).started).toBe(false)
    const applied = applyLearnedReasoning(preset, await ready())
    expect(resolveReasoningPolicy({ model: applied })).toMatchObject({ effective: 'off', status: 'mapped' })
    expect(probe).not.toHaveBeenCalled()
    await setup(probe, modelProfile({ reasoningOverride: 'off' })).ready()
    expect(probe).toHaveBeenCalledOnce()
  })

  it('等满首轮后探测失败，退避期后后台重试，顺序写作不再等待，刷新成功后使用新结果', async () => {
    vi.useFakeTimers()
    const first = deferred<ReasoningProbeResult>()
    const pending = deferred<ReasoningProbeResult>()
    const probe = vi.fn(() => pending.promise).mockReturnValueOnce(first.promise)
    const { gate, ready, stored } = setup(probe)
    try {
      const writing = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await writing).toMatchObject({ kind: 'provisional' })
      first.resolve({ status: 'error', attempts: [], error: 'PROBE_TIMEOUT' })
      await vi.advanceTimersByTimeAsync(0)
      expect(await ready()).toMatchObject({ reason: 'backoff' })
      await vi.advanceTimersByTimeAsync(60_000)
      const received = vi.fn()
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(0)
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ kind: 'uncontrolled' }))
      expect(probe).toHaveBeenCalledTimes(2)
      expect(stored().reasoningAutoProbe).toBeUndefined()
      pending.resolve({ status: 'probed', attempts: [], mapping: LOW_MAPPING,
        provenance: { source: 'probed', probedAt: new Date().toISOString(), probedFor: resolveAutoProbeFingerprint(stored())! } })
      await pending.promise
      expect(await ready()).toEqual({ kind: 'verified', mapping: LOW_MAPPING })
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it.each([
    [10_000, 75_000, 'provisional'],
    [20_000, 75_000, 'uncontrolled'],
    [10_000, 60_000, 'uncontrolled'],
  ] as const)('预热 %i 毫秒后加入写作，第 %i 毫秒超时后的重试不再阻塞', async (delay, timeout, initial) => {
    vi.useFakeTimers()
    const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    }))
    vi.stubGlobal('fetch', fetch)
    const { gate, ready, stored } = setup(probeModelReasoning, modelProfile(), timeout === 60_000 ? { timeoutMs: timeout } : {})
    try {
      expect(gate.schedule(stored().id).started).toBe(true)
      await vi.advanceTimersByTimeAsync(delay)
      const writing = ready()
      await vi.advanceTimersByTimeAsync(timeout - delay)
      expect((await writing).kind).toBe(initial)
      expect(await ready()).toMatchObject({ reason: 'backoff' })
      await vi.advanceTimersByTimeAsync(60_000)
      const received = vi.fn()
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(0)
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(received).toHaveBeenCalledWith({ kind: 'uncontrolled', reason: 'refreshing' })
      expect(stored().reasoningAutoProbe).toBeUndefined()
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('同指纹无推理记录到期后不等刷新也不试发低档，新验证完成后才采用', async () => {
    vi.useFakeTimers()
    const model = modelProfile()
    const probedFor = resolveAutoProbeFingerprint(model)!
    model.reasoningAutoProbe = { version: 2, status: 'non-reasoning', probedFor, probedAt: '2020-01-01T00:00:00.000Z' }
    const pending = deferred<ReasoningProbeResult>()
    const probe = vi.fn(() => pending.promise)
    const { gate, ready } = setup(probe, model)
    try {
      const received = vi.fn()
      const write = () => ready().then(result => received(resolveReasoningPolicy({ model: applyLearnedReasoning(model, result) })))
      void write()
      await vi.advanceTimersByTimeAsync(0)
      expect.soft(received).toHaveBeenCalledWith(expect.objectContaining({ status: 'unsupported' }))
      await vi.advanceTimersByTimeAsync(60_000)
      await write()
      expect(received).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'unsupported' }))
      expect(probe).toHaveBeenCalledOnce()
      pending.resolve({ status: 'probed', mapping: LOW_MAPPING, attempts: [],
        provenance: { source: 'probed', probedFor, probedAt: new Date().toISOString() } })
      await pending.promise
      await write()
      expect(received).toHaveBeenLastCalledWith(expect.objectContaining({ effective: 'low' }))
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('无推理记录不适用于新模型，等待新指纹的探测结果', async () => {
    const model = modelProfile()
    const probedFor = resolveAutoProbeFingerprint(model)!
    model.reasoningAutoProbe = { version: 2, status: 'non-reasoning',
      probedFor: { ...probedFor, modelName: 'different' }, probedAt: '2020-01-01T00:00:00.000Z' }
    const { ready } = setup(async () => ({ status: 'probed', mapping: LOW_MAPPING, attempts: [],
      provenance: { source: 'probed', probedFor, probedAt: new Date().toISOString() } }), model)
    expect(await ready()).toEqual({ kind: 'verified', mapping: LOW_MAPPING })
  })

  it.each([504, 502, 401])('网关返回 %i 后，仅超时允许重试转入后台，成功后使用新结果', async status => {
    vi.useFakeTimers()
    const model = modelProfile()
    const probedFor = resolveAutoProbeFingerprint(model)!
    const pending = deferred<ReasoningProbeResult>()
    const probe = vi.fn<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>(() => pending.promise)
      .mockImplementationOnce(probeModelReasoning)
    const { gate, ready } = setup(probe, model)
    vi.stubGlobal('fetch', async () => new Response('upstream unavailable', { status }))
    try {
      expect(await ready()).toEqual(status === 401
        ? { kind: 'failed', failureCode: 'GENERATION_PROVIDER_AUTH_FAILED' }
        : { kind: 'uncontrolled', reason: 'retryable' })
      expect(await ready()).toMatchObject({ reason: 'backoff' })
      expect(probe).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(60_000)
      const received = vi.fn()
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(0)
      expect(received).toHaveBeenCalledTimes(status === 504 ? 1 : 0)
      expect(probe).toHaveBeenCalledTimes(2)
      pending.resolve({ status: 'probed', attempts: [], mapping: LOW_MAPPING,
        provenance: { source: 'probed', probedAt: new Date().toISOString(), probedFor } })
      await pending.promise
      expect(await ready()).toEqual({ kind: 'verified', mapping: LOW_MAPPING })
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it.each([
    ['混合 502 与 504 走到候选汇总', 502, 200, true],
    ['首轮 504 且基线思考不足提前退出', 504, 20, true],
    ['首轮 504 且基线零思考返回', 504, 0, true],
    ['首轮 502 且基线零思考返回', 502, 0, false],
    ['首轮 504 后基线返回 502', 504, -502, true],
  ] as const)('%s且最终无可用映射时，不落盘负记录且按预期处理退避后重试', async (_label, firstStatus, tokens, backgroundAfterBackoff) => {
    vi.useFakeTimers()
    const model = modelProfile()
    const pending = deferred<ReasoningProbeResult>()
    const probe = vi.fn<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>(() => pending.promise)
      .mockImplementationOnce(probeModelReasoning)
    const { gate, ready, stored } = setup(probe, model)
    const reasoning = JSON.stringify({ choices: [{ delta: { reasoning_content: '思'.repeat(200) } }] })
    const content = JSON.stringify({
      choices: [{ delta: {
        content: JSON.stringify({ witnessConsistent: false, holder0842: 'Mei', brass0852: 7, silverFinal: 3 }),
      }, finish_reason: 'stop' }],
      ...(tokens === 20 ? { usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40,
        completion_tokens_details: { reasoning_tokens: 20 } } } : {}),
    })
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (body.reasoning_effort === 'low') return new Response('gateway failure', { status: firstStatus })
      if (body.thinking_budget !== undefined) return new Response('gateway timeout', { status: 504 })
      if (body.reasoning_effort !== undefined || body.enable_thinking !== undefined || body.thinking !== undefined) {
        return new Response('rejected', { status: 400 })
      }
      if (tokens === -502) return new Response('bad gateway', { status: 502 })
      const chunks = tokens === 200 ? `data: ${reasoning}\n\ndata: ${content}\n\ndata: [DONE]\n\n` : `data: ${content}\n\ndata: [DONE]\n\n`
      return new Response(chunks, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    try {
      expect(gate.schedule(model.id).started).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(stored().reasoningAutoProbe).toBeUndefined()
      expect(await ready()).toMatchObject({ reason: 'backoff' })
      await vi.advanceTimersByTimeAsync(60_000)
      const received = vi.fn()
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(0)
      if (backgroundAfterBackoff) {
        expect(received).toHaveBeenCalledWith({ kind: 'uncontrolled', reason: 'refreshing' })
      } else {
        expect(received).not.toHaveBeenCalled()
        pending.resolve({
          status: 'probed', attempts: [], mapping: LOW_MAPPING,
          provenance: { source: 'probed', probedFor: resolveAutoProbeFingerprint(model)!, probedAt: new Date().toISOString() },
        })
        await vi.advanceTimersByTimeAsync(0)
        expect(received).toHaveBeenCalledWith({ kind: 'verified', mapping: LOW_MAPPING })
      }
      expect(probe).toHaveBeenCalledTimes(2)
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('后台低档初步可用但基线未完成时，保留上次实测的关闭指令', async () => {
    const model = modelProfile({ reasoningOverride: 'off' })
    model.reasoningAutoProbe = { version: 2, status: 'probed', probedFor: resolveAutoProbeFingerprint(model)!,
      probedAt: '2020-01-01T00:00:00.000Z', mapping: {
        adapter: 'openai-thinking-budget', supportedEfforts: ['off'], providerValues: { off: 0 },
      } }
    const { gate, ready } = setup((_model, _signal, options) => {
      options?.onProvisionalReady?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' }, LOW_MAPPING)
      return new Promise(() => {})
    }, model)
    try {
      expect(gate.schedule(model.id).started).toBe(true)
      const policy = resolveReasoningPolicy({ model: applyLearnedReasoning(model, await ready()) })
      expect(policy.providerDirective).toEqual({ adapter: 'openai-thinking-budget', thinkingBudget: 0 })
      expect(gate.schedule(model.id).started).toBe(false)
    } finally {
      gate.cancelAll()
    }
  })

  const OFF_DIRECTIVE = { adapter: 'openai-thinking-budget', thinkingBudget: 0 } as const
  const LOW_DIRECTIVE = { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' } as const
  const BUDGET_LOW_DIRECTIVE = { adapter: 'openai-thinking-budget', thinkingBudget: 256 } as const
  const COMBINED_MAPPING: VerifiedReasoningMapping = {
    adapter: 'openai-reasoning-effort',
    supportedEfforts: ['off', 'low'],
    providerValues: { off: 0, low: 'low' },
    adapterByEffort: { off: 'openai-thinking-budget' },
  }

  it.each([
    ['off', COMBINED_MAPPING, LOW_DIRECTIVE, OFF_DIRECTIVE, ['off'], { off: 0 }],
    ['low', COMBINED_MAPPING, OFF_DIRECTIVE, LOW_DIRECTIVE, ['low'], { low: 'low' }],
    ['off', COMBINED_MAPPING, OFF_DIRECTIVE, undefined, ['low'], { low: 'low' }],
    ['low', COMBINED_MAPPING, LOW_DIRECTIVE, undefined, ['off'], { off: 0 }],
    ['low', LOW_MAPPING, LOW_DIRECTIVE, undefined, undefined, undefined],
  ] as const)('隔离组合或单档映射指令后，%s 保留剩余有效证据且后台重探发现新低档后切换', async (
    reasoningOverride, initialMapping, rejectedDirective, expectedDirective, remainingEfforts, remainingValues,
  ) => {
    vi.useFakeTimers()
    const model = modelProfile({ reasoningOverride })
    const probedFor = resolveAutoProbeFingerprint(model)!
    model.reasoningAutoProbe = {
      version: 2, status: 'probed', probedFor, probedAt: new Date().toISOString(), mapping: initialMapping,
    }
    const first = deferred<ReasoningProbeResult>()
    const second = deferred<ReasoningProbeResult>()
    const probe = vi.fn<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>((_model, _signal, options) => {
      options?.onProvisionalReady?.(LOW_DIRECTIVE, LOW_MAPPING)
      return second.promise
    }).mockReturnValueOnce(first.promise)
    const { gate, ready, stored } = setup(probe, model)
    const dispatch = async (target: ModelProfile) =>
      resolveReasoningPolicy({ model: applyLearnedReasoning(target, await ready()) }).providerDirective
    try {
      gate.quarantineDirective(model.id, probedFor, rejectedDirective, model.apiKey)
      if (remainingEfforts) {
        expect(stored().reasoningAutoProbe).toMatchObject({
          status: 'probed',
          mapping: { supportedEfforts: remainingEfforts, providerValues: remainingValues },
        })
      } else {
        expect(stored().reasoningAutoProbe).toBeUndefined()
      }
      first.resolve({ status: 'error', attempts: [], error: 'PROBE_TIMEOUT' })
      await vi.advanceTimersByTimeAsync(0)
      expect(await dispatch({ ...model, reasoningAutoProbe: stored().reasoningAutoProbe })).toEqual(expectedDirective)
      expect(await dispatch(model)).toEqual(expectedDirective)
      await vi.advanceTimersByTimeAsync(60_000)
      const received = vi.fn()
      void dispatch({ ...model, reasoningAutoProbe: stored().reasoningAutoProbe }).then(received)
      await vi.advanceTimersByTimeAsync(0)
      expect(received).toHaveBeenCalledWith(expectedDirective)
      expect(await dispatch(model)).toEqual(expectedDirective)
      expect(probe).toHaveBeenCalledTimes(2)
      const replacement: VerifiedReasoningMapping = {
        adapter: 'openai-thinking-budget',
        supportedEfforts: ['off', 'low'],
        providerValues: { off: 0, low: 256 },
      }
      second.resolve({
        status: 'probed', attempts: [], mapping: replacement,
        provenance: { source: 'probed', probedFor, probedAt: new Date().toISOString() },
      })
      await second.promise
      const expectedAfterRediscovery = reasoningOverride === 'off'
        ? (rejectedDirective === OFF_DIRECTIVE ? undefined : OFF_DIRECTIVE)
        : BUDGET_LOW_DIRECTIVE
      expect(await dispatch({ ...model, reasoningAutoProbe: stored().reasoningAutoProbe })).toEqual(expectedAfterRediscovery)
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('部分内置预设模型隔离已探测低档后，生产重载与旧租约均不再发送被拒低档且保留提取关闭档', async () => {
    vi.useFakeTimers()
    const model = modelProfile({
      provider: 'siliconflow',
      baseUrl: 'https://api.siliconflow.cn/v1',
      modelName: 'Qwen/Qwen3.8-27B',
    })
    const probedFor = resolveAutoProbeFingerprint(model)!
    model.reasoningAutoProbe = {
      version: 2, status: 'probed', probedFor, probedAt: new Date().toISOString(), mapping: COMBINED_MAPPING,
    }
    const first = deferred<ReasoningProbeResult>()
    const probe = vi.fn(() => new Promise<ReasoningProbeResult>(() => {})).mockReturnValueOnce(first.promise)
    const { gate, ready, stored } = setup(probe, model)
    try {
      gate.quarantineDirective(model.id, probedFor, LOW_DIRECTIVE, model.apiKey)
      first.resolve({ status: 'error', attempts: [], error: 'PROBE_TIMEOUT' })
      await vi.advanceTimersByTimeAsync(0)
      for (const delay of [0, 60_000]) {
        if (delay) await vi.advanceTimersByTimeAsync(delay)
        const readiness = await ready()
        const reloaded = applyLearnedReasoning({ ...model, reasoningAutoProbe: stored().reasoningAutoProbe }, readiness)
        const staleLease = applyLearnedReasoning(model, readiness)
        expect(resolveReasoningPolicy({ model: reloaded, stage: 'drafting' }).providerDirective).not.toEqual(LOW_DIRECTIVE)
        expect(resolveReasoningPolicy({ model: staleLease, stage: 'drafting' }).providerDirective).toBeUndefined()
        expect(resolveReasoningPolicy({ model: reloaded, stage: 'extraction' }).providerDirective).toEqual(OFF_DIRECTIVE)
        expect(resolveReasoningPolicy({ model: staleLease, stage: 'extraction' }).providerDirective).toEqual(OFF_DIRECTIVE)
      }
      expect(probe).toHaveBeenCalledTimes(2)
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('重探仅产出已被隔离的低档且关闭候选均返回 504 时，保留超时证据使退避后重试转入后台', async () => {
    vi.useFakeTimers()
    const valid = '{"witnessConsistent":false,"holder0842":"Mei","brass0852":7,"silverFinal":3}'
    const sse = (reasoningTokens: number) => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: valid }, finish_reason: 'stop' }], usage: { completion_tokens_details: { reasoning_tokens: reasoningTokens } } })}\n\ndata: [DONE]\n\n`,
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        reasoning_effort?: string
        enable_thinking?: boolean
        thinking?: { type?: string }
      }
      if (body.reasoning_effort === 'low') return Promise.resolve(sse(200))
      if (body.reasoning_effort === undefined && body.enable_thinking === undefined && !body.thinking) {
        return Promise.resolve(sse(900))
      }
      if (fetchMock.mock.calls.length <= 5) {
        return Promise.resolve(new Response('gateway timeout', { status: 504 }))
      }
      return new Promise<Response>(() => {})
    })
    vi.stubGlobal('fetch', fetchMock)
    const model = modelProfile({ baseUrl: 'https://relay.example', reasoningOverride: 'low' })
    const probedFor = resolveAutoProbeFingerprint(model)!
    model.reasoningAutoProbe = {
      version: 2, status: 'probed', probedFor, probedAt: new Date().toISOString(), mapping: LOW_MAPPING,
    }
    const { gate, ready, stored } = setup(probeModelReasoning, model)
    try {
      gate.quarantineDirective(model.id, probedFor, LOW_DIRECTIVE, model.apiKey)
      await vi.advanceTimersByTimeAsync(0)
      expect(stored().reasoningAutoProbe).toBeUndefined()
      await vi.advanceTimersByTimeAsync(60_000)
      const received = vi.fn()
      void ready().then(readiness => received({
        readiness,
        directive: resolveReasoningPolicy({ model: applyLearnedReasoning(stored(), readiness) }).providerDirective,
      }))
      await vi.advanceTimersByTimeAsync(0)
      expect(received).toHaveBeenCalledWith({
        readiness: { kind: 'uncontrolled', reason: 'refreshing' },
        directive: undefined,
      })
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it.each(['non-reasoning', 'unobservable', 'uncontrollable'] as const)('同指纹的低档记录到期后先用旧值，后台刷新为 %s 后原有租约改用新结论', async status => {
    vi.useFakeTimers()
    const model = modelProfile()
    model.reasoningAutoProbe = { version: 2, status: 'probed', mapping: LOW_MAPPING,
      probedFor: resolveAutoProbeFingerprint(model)!, probedAt: '2020-01-01T00:00:00.000Z' }
    const pending = deferred<ReasoningProbeResult>()
    const probe = vi.fn(() => pending.promise)
    const { gate, ready, stored } = setup(probe, model)
    try {
      const received = vi.fn()
      const write = () => ready().then(result => received(resolveReasoningPolicy({ model: applyLearnedReasoning(model, result) })))
      void write()
      await vi.advanceTimersByTimeAsync(0)
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ effective: 'low' }))
      expect(probe).toHaveBeenCalledOnce()
      pending.resolve({ status, attempts: [] })
      await pending.promise
      await write()
      expect(stored().reasoningAutoProbe?.status).toBe(status)
      expect(received).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'unsupported', effective: null }))
      expect(received.mock.calls.at(-1)?.[0].providerDirective).toBeUndefined()
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('后台重试运行期间连通测试成功不恢复阻塞等待，也不会把临时低档发给写作', async () => {
    vi.useFakeTimers()
    const first = deferred<ReasoningProbeResult>()
    const probe = vi.fn<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>((_model, _signal, options) => {
      options?.onProvisionalReady?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' }, LOW_MAPPING)
      return new Promise(() => {})
    }).mockReturnValueOnce(first.promise)
    const { gate, ready, stored } = setup(probe, modelProfile({ reasoningOverride: 'off' }))
    try {
      first.resolve({ status: 'error', attempts: [], error: 'PROBE_TIMEOUT' })
      expect(await ready()).toEqual({ kind: 'uncontrolled', reason: 'retryable' })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(gate.schedule(stored().id).started).toBe(true)
      gate.connectionSucceeded(stored())
      const received = vi.fn()
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(0)
      expect(received).toHaveBeenCalledWith({ kind: 'uncontrolled', reason: 'refreshing' })
      expect(probe).toHaveBeenCalledTimes(2)
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it.each([
    ['更换模型', { modelName: 'acme/replacement' }],
    ['更换服务地址', { baseUrl: 'https://replacement.example/v1' }],
  ] as const)('%s后同时存在旧版和自动探测记录时，等待新验证且只使用新参数', async (_name, change) => {
    vi.useFakeTimers()
    const old = modelProfile()
    const probedFor = resolveAutoProbeFingerprint(old)!
    const probedAt = '2020-01-01T00:00:00.000Z'
    const model = modelProfile({
      ...change,
      reasoningMapping: LOW_MAPPING,
      reasoningMappingProvenance: { source: 'probed', probedFor, probedAt },
      reasoningAutoProbe: { version: 2, status: 'probed', probedFor, probedAt, mapping: LOW_MAPPING },
    })
    const pending = deferred<ReasoningProbeResult>()
    const probe = vi.fn(() => pending.promise)
    const { gate, ready, stored } = setup(probe, model)
    try {
      expect(resolveReasoningPolicy({ model }).providerDirective).toBeUndefined()
      const accepted = vi.fn()
      const result = ready().then(readiness => accepted(resolveReasoningPolicy({ model: applyLearnedReasoning(model, readiness) })))
      await vi.advanceTimersByTimeAsync(59_999)
      expect(probe).toHaveBeenCalledOnce()
      expect(accepted).not.toHaveBeenCalled()
      const mapping: VerifiedReasoningMapping = { adapter: 'openai-thinking-budget', supportedEfforts: ['low'], providerValues: { low: 256 } }
      const current = resolveAutoProbeFingerprint(model)!
      pending.resolve({ status: 'probed', mapping, attempts: [],
        provenance: { source: 'probed', probedAt: new Date().toISOString(), probedFor: current } })
      await result
      expect(accepted).toHaveBeenCalledWith(expect.objectContaining({
        providerDirective: { adapter: 'openai-thinking-budget', thinkingBudget: 256 },
      }))
      expect(stored().reasoningAutoProbe).toMatchObject({ probedFor: current, mapping })
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('同一探测只从首次等待起计时，重叠和后续调用不重开窗口', async () => {
    vi.useFakeTimers()
    const pending = deferred<ReasoningProbeResult>()
    const probe = vi.fn(() => pending.promise)
    const { gate, ready, stored } = setup(probe, modelProfile({ reasoningOverride: 'low' }))
    try {
      gate.schedule(stored().id)
      await vi.advanceTimersByTimeAsync(10_000)
      const received = vi.fn()
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(40_000)
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(19_999)
      expect(received).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(received).toHaveBeenCalledTimes(2)
      void ready().then(received)
      await vi.advanceTimersByTimeAsync(0)
      expect(received).toHaveBeenCalledTimes(3)
      for (const [result] of received.mock.calls) {
        expect(result).toMatchObject({ kind: 'provisional', mapping: LOW_MAPPING })
      }
      expect(stored().reasoningAutoProbe).toBeUndefined()
      expect(probe).toHaveBeenCalledOnce()
      pending.resolve({ status: 'probed', mapping: LOW_MAPPING, attempts: [],
        provenance: { source: 'probed', probedFor: resolveAutoProbeFingerprint(stored())!, probedAt: new Date().toISOString() } })
      await pending.promise
      expect(await ready()).toEqual({ kind: 'verified', mapping: LOW_MAPPING })
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it.each([
    ['替换模型', { kind: 'cancelled' }],
    ['取消调用', { kind: 'cancelled' }],
    ['拒绝低档', { kind: 'uncontrolled', reason: 'wait-timeout' }],
    ['停用低档', { kind: 'uncontrolled', reason: 'wait-timeout' }],
    ['数字回退就绪', { kind: 'provisional', directive: { adapter: 'openai-thinking-budget', thinkingBudget: 512 } }],
  ] as const)('共享等待到期后，交付前%s不再返回标准低档', async (action, expected) => {
    vi.useFakeTimers()
    const probe = vi.fn<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>(() => new Promise(() => {}))
    const { gate, ready, stored } = setup(probe)
    try {
      const first = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      const low = { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' } as const
      expect(await first).toMatchObject({ kind: 'provisional', directive: low })
      const options = probe.mock.calls[0][2]
      const caller = new AbortController()
      const received = vi.fn()
      void ready(caller.signal).then(received)
      if (action === '替换模型') {
        stored().modelName = 'new-model'
        gate.invalidateConfig(stored().id)
      } else if (action === '取消调用') caller.abort()
      else if (action === '停用低档') options?.onProvisionalSuppressed?.(low)
      else {
        options?.onRejected?.(low)
        if (action === '数字回退就绪') {
          options?.onProvisionalReady?.({ adapter: 'openai-thinking-budget', thinkingBudget: 512 },
            { adapter: 'openai-thinking-budget', supportedEfforts: ['low'], providerValues: { low: 512 } })
        }
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(received).toHaveBeenCalledWith(expect.objectContaining(expected))
      expect(probe).toHaveBeenCalledOnce()
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('等待超时后重新检查标准低档，拒绝后仍能使用刚验证的数字回退', async () => {
    vi.useFakeTimers()
    const pending = deferred<ReasoningProbeResult>()
    const probe = vi.fn<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>(() => pending.promise)
    const { gate, ready } = setup(probe)
    try {
      const first = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await first).toMatchObject({ kind: 'provisional', mapping: LOW_MAPPING })
      const options = probe.mock.calls[0][2]
      options?.onRejected?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })
      const next = vi.fn()
      void ready().then(next)
      await vi.advanceTimersByTimeAsync(0)
      expect(next).toHaveBeenCalledWith({ kind: 'uncontrolled', reason: 'wait-timeout' })
      const directive = { adapter: 'openai-thinking-budget', thinkingBudget: 512 } as const
      options?.onProvisionalReady?.(directive, { adapter: 'openai-thinking-budget', supportedEfforts: ['low'], providerValues: { low: 512 } })
      expect(await ready()).toMatchObject({ kind: 'provisional', directive })
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('在临时结果交付前替换模型时，旧结果失效且新探测有独立等待期', async () => {
    vi.useFakeTimers()
    const pending = deferred<ReasoningProbeResult>()
    const probe = vi.fn<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>(() => pending.promise)
    const { gate, ready, stored } = setup(probe)
    try {
      const first = ready()
      await vi.advanceTimersByTimeAsync(59_000)
      probe.mock.calls[0][2]?.onProvisionalReady?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' }, LOW_MAPPING)
      stored().modelName = 'new-model'
      gate.invalidateConfig(stored().id)
      expect(await first).toEqual({ kind: 'cancelled' })
      const received = vi.fn()
      void gate.ensureReady(stored(), { signal: new AbortController().signal, waitMs: 60_000 }).then(received)
      await vi.advanceTimersByTimeAsync(59_999)
      expect(received).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ kind: 'provisional' }))
      expect(probe).toHaveBeenCalledTimes(2)
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('宽限期间加入的调用只等剩余宽限，之后不再续期', async () => {
    vi.useFakeTimers()
    const { gate, ready } = setup((_model, _signal, options) => {
      options?.onProvisionalSuppressed?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })
      options?.onNumericFallbackStateChange?.(true)
      return new Promise(() => {})
    })
    try {
      const first = ready()
      await vi.advanceTimersByTimeAsync(70_000)
      const late = vi.fn()
      void ready().then(late)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(late).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      const timeout = { kind: 'uncontrolled', reason: 'wait-timeout' }
      expect(await first).toEqual(timeout)
      expect(late).toHaveBeenCalledWith(timeout)
      void ready().then(late)
      await vi.advanceTimersByTimeAsync(0)
      expect(late).toHaveBeenCalledTimes(2)
      expect(late).toHaveBeenLastCalledWith(timeout)
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('backs off without caching a capability verdict when the account has no funds', async () => {
    const { gate, ready, stored } = setup(probeModelReasoning)
    const fetch = vi.fn(async () => new Response('NO_FUNDS', { status: 400 }))
    vi.stubGlobal('fetch', fetch)
    try {
      expect(await ready()).toEqual({ kind: 'failed', failureCode: 'GENERATION_PROVIDER_NO_BALANCE' })
      expect(await ready()).toEqual({ kind: 'uncontrolled', reason: 'backoff' })
      expect(stored().reasoningAutoProbe).toBeUndefined()
      expect(fetch).toHaveBeenCalledOnce()
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
    }
  })

  it('joins concurrent callers, releases low before enrichment and keeps discovery alive after one abort', async () => {
    const pending = deferred<ReasoningProbeResult>()
    let release!: () => void
    const probe = vi.fn<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>((_model, _signal, options) => {
      release = () => options?.onProvisionalReady?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' }, LOW_MAPPING)
      return pending.promise
    })
    const { gate, ready, stored } = setup(probe)
    const caller = new AbortController()
    const first = ready(caller.signal), second = ready(), third = ready()
    caller.abort()
    expect(await first).toEqual({ kind: 'cancelled' })
    expect(probe.mock.calls[0][1].aborted).toBe(false)
    release()
    expect(await second).toMatchObject({ kind: 'provisional', mapping: LOW_MAPPING })
    expect(await third).toEqual(await second)
    expect(stored().reasoningAutoProbe).toBeUndefined()
    expect(probe).toHaveBeenCalledTimes(1)
    const model = stored()
    expect(applyLearnedReasoning(model, await second).reasoningMapping).toEqual(LOW_MAPPING)
    expect(model.reasoningMapping).toBeUndefined()
    pending.resolve({ status: 'probed', attempts: [], mapping: LOW_MAPPING,
      provenance: { source: 'probed', probedAt: new Date().toISOString(), probedFor: resolveAutoProbeFingerprint(model)! } })
    await pending.promise
    expect(await ready()).toEqual({ kind: 'verified', mapping: LOW_MAPPING })
    expect(stored().reasoningMapping).toBeUndefined()
    expect(gate.schedule(model.id).started).toBe(false)
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it.each(['openai', 'gemini'] as const)('bounds the %s wait, suppressing rejected low', async protocol => {
    vi.useFakeTimers()
    try {
      const model = modelProfile({ protocol })
      const { gate, ready } = setup(() => new Promise(() => {}), model)
      const pending = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      const result = await pending
      if (result.kind !== 'provisional') throw new Error('expected provisional low')
      expect(result.directive).toEqual(protocol === 'openai' ? { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' }
        : { adapter: 'gemini-thinking-level', thinkingLevel: 'low' })
      gate.quarantineDirective(model.id, resolveAutoProbeFingerprint(model)!, result.directive, model.apiKey)
      const next = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await next).toEqual({ kind: 'uncontrolled', reason: 'wait-timeout' })
      gate.cancelAll()
    } finally { vi.useRealTimers() }
  })

  it('backs off inconclusive discovery and resets on a successful connection', async () => {
    vi.useFakeTimers()
    try {
      const probe = vi.fn(async (): Promise<ReasoningProbeResult> => ({ status: 'inconclusive', attempts: [] }))
      const { gate, ready, stored } = setup(probe)
      for (const delay of [60_000, 300_000, 1_800_000, 21_600_000]) {
        expect(await ready()).toMatchObject({ reason: 'retryable' })
        await vi.advanceTimersByTimeAsync(delay - 1)
        expect(await ready()).toMatchObject({ reason: 'backoff' })
        await vi.advanceTimersByTimeAsync(1)
      }
      await ready()
      gate.connectionSucceeded(stored())
      await ready()
      expect(probe).toHaveBeenCalledTimes(6)
    } finally { vi.useRealTimers() }
  })

  it('invalidates contradictory negative evidence and discovers again', async () => {
    const model = modelProfile()
    const probedFor = resolveAutoProbeFingerprint(model)!
    model.reasoningAutoProbe = { status: 'non-reasoning', version: 2, probedFor, probedAt: new Date().toISOString() }
    const probe = vi.fn(() => new Promise<ReasoningProbeResult>(() => {}))
    const { ready, gate, stored } = setup(probe, model)
    expect(await ready()).toMatchObject({ reason: 'non-reasoning' })
    expect(probe).not.toHaveBeenCalled()
    gate.invalidateNegativeCache(model.id, probedFor, model.apiKey)
    expect(stored().reasoningAutoProbe).toBeUndefined()
    expect(probe).toHaveBeenCalledTimes(1)
    gate.cancelAll()
  })

  it('uses manual and legacy evidence immediately without a network call', async () => {
    const probe = vi.fn()
    const model = modelProfile({ reasoningMapping: LOW_MAPPING })
    expect(await setup(probe, model).ready()).toEqual({ kind: 'verified', mapping: LOW_MAPPING })
    model.reasoningMappingProvenance = { source: 'probed', probedFor: resolveAutoProbeFingerprint(model)!, probedAt: new Date().toISOString() }
    expect(await setup(probe, model).ready()).toEqual({ kind: 'verified', mapping: LOW_MAPPING })
    expect(probe).not.toHaveBeenCalled()
  })

  it.each(['manual', 'probed'] as const)('checks quarantine against the selected mapping after rediscovery over %s evidence', async source => {
    const model = modelProfile({ reasoningMapping: LOW_MAPPING })
    const probedFor = resolveAutoProbeFingerprint(model)!
    const provenance = { source: 'probed', probedFor, probedAt: new Date().toISOString() } as const
    model.reasoningMappingProvenance = source === 'manual' ? { source } : provenance
    const mapping = { adapter: 'openai-reasoning-effort', supportedEfforts: ['high'], providerValues: { high: 'high' } } as const
    const { gate, ready, stored } = setup(async () => ({ status: 'probed', attempts: [], mapping, provenance }), model)
    gate.quarantineDirective(model.id, probedFor, { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' }, model.apiKey)
    await vi.waitFor(() => expect(stored().reasoningAutoProbe).toMatchObject({ status: 'probed', mapping }))
    const expected = source === 'manual' ? { kind: 'uncontrolled', reason: 'quarantined' } : { kind: 'verified', mapping }
    expect(await ready()).toEqual(expected)
  })

  it('rechecks a cached provisional directive after rejection during enrichment', async () => {
    const directive = { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' } as const
    let rejectLow!: () => void
    const { gate, ready } = setup((_model, _signal, options) => {
      options?.onProvisionalReady?.(directive, LOW_MAPPING)
      rejectLow = () => options?.onRejected?.(directive)
      return new Promise(() => {})
    })
    expect(await ready()).toMatchObject({ kind: 'provisional', directive })
    rejectLow()
    expect(await ready()).toEqual({ kind: 'uncontrolled', reason: 'quarantined' })
    gate.cancelAll()
  })

  it('rechecks a verified mapping rejected between probe completion and delivery', async () => {
    const model = modelProfile()
    const probedFor = resolveAutoProbeFingerprint(model)!
    let models = [model]
    const gate = createAutoReasoningProbeCoordinator({
      loadModelsForUpdate: () => structuredClone(models), saveModels: next => { models = next },
      probe: async () => ({ status: 'probed', mapping: LOW_MAPPING, attempts: [],
        provenance: { source: 'probed', probedFor, probedAt: new Date().toISOString() } }),
      emit: event => {
        if (event.phase === 'probed') gate.quarantineDirective(model.id, probedFor,
          { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' }, model.apiKey)
      },
    })
    expect(await gate.ensureReady(model, { signal: new AbortController().signal, waitMs: 60_000 }))
      .toEqual({ kind: 'uncontrolled', reason: 'quarantined' })
    gate.cancelAll()
  })

  it.each(['openai', 'gemini'] as const)('suppresses %s low at timeout after invalid output while baseline is pending', async protocol => {
    vi.useFakeTimers()
    const { ready, gate } = setup(probeModelReasoning, modelProfile({ protocol, baseUrl: 'https://relay.example' }))
    try {
      const content = '{"witnessConsistent":false}We need answer JSON...'
      const event = protocol === 'gemini'
        ? { candidates: [{ content: { parts: [{ text: content }] }, finishReason: 'STOP' }] }
        : { choices: [{ delta: { content }, finish_reason: 'stop' }] }
      const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
      })).mockResolvedValueOnce(new Response(`data: ${JSON.stringify(event)}\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      }))
      vi.stubGlobal('fetch', fetchMock)
      const pending = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(await pending).toEqual({ kind: 'uncontrolled', reason: 'wait-timeout' })
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('allows a subsequent verified retry to save low after an earlier invalid-output suppression', async () => {
    vi.useFakeTimers()
    const valid = '{"witnessConsistent":false,"holder0842":"Mei","brass0852":7,"silverFinal":3}'
    const bad = '{"witnessConsistent":true,"holder0842":"Lin","brass0852":3,"silverFinal":7}'
    let call = 0
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      call++
      const body = JSON.parse(String(init?.body ?? '{}')) as { reasoning_effort?: string }
      const content = call <= 2 ? bad : valid
      const tokens = call <= 2 ? 0 : body.reasoning_effort === 'low' ? 200 : 900
      const event = { choices: [{ delta: { content }, finish_reason: 'stop' }], usage: { completion_tokens_details: { reasoning_tokens: tokens } } }
      return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { ready, gate, stored } = setup(probeModelReasoning, modelProfile({ baseUrl: 'https://relay.example' }))
    try {
      expect(await ready()).toEqual({ kind: 'uncontrolled', reason: 'retryable' })
      expect(stored().reasoningAutoProbe).toBeUndefined()
      await vi.advanceTimersByTimeAsync(60_000)
      const second = await ready()
      expect(second).toMatchObject({ kind: 'provisional', directive: { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' } })
      await vi.runAllTimersAsync()
      expect(stored().reasoningAutoProbe).toMatchObject({
        status: 'probed',
        mapping: { adapter: 'openai-reasoning-effort', supportedEfforts: ['low'], providerValues: { low: 'low' } },
      })
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('does not send an explicitly rejected low while the probe tries other adapters', async () => {
    vi.useFakeTimers()
    try {
      const { ready, gate } = setup((_model, _signal, options) => {
        options?.onRejected?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })
        return new Promise(() => {})
      })
      const pending = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await pending).toEqual({ kind: 'uncontrolled', reason: 'wait-timeout' })
      gate.cancelAll()
    } finally { vi.useRealTimers() }
  })

  it('grants one bounded grace window when standard low is rejected and numeric fallback completes shortly after 60s', async () => {
    vi.useFakeTimers()
    const valid = '{"witnessConsistent":false,"holder0842":"Mei","brass0852":7,"silverFinal":3}'
    const sse = (reasoningTokens: number) => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: valid }, finish_reason: 'stop' }], usage: { completion_tokens_details: { reasoning_tokens: reasoningTokens } } })}\n\ndata: [DONE]\n\n`,
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
    let call = 0
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      call++
      if (call === 1) return Promise.resolve(new Response('{"error":{"message":"unsupported reasoning_effort"}}', { status: 400 }))
      if (call === 2) {
        return new Promise<Response>(resolve => { setTimeout(() => resolve(sse(1379)), 50_000) })
      }
      if (call === 3) {
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(sse(513)), 14_400)
          init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('cancelled')) }, { once: true })
        })
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { gate, ready } = setup(probeModelReasoning, modelProfile({ baseUrl: 'https://relay.example' }))
    try {
      const firstWaiter = ready()
      const secondWaiter = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      let settled = false
      void firstWaiter.then(() => { settled = true })
      await Promise.resolve()
      expect(settled).toBe(false)
      const late = ready()
      const caller = new AbortController()
      const cancelled = ready(caller.signal)
      caller.abort()
      expect(await cancelled).toEqual({ kind: 'cancelled' })
      await vi.advanceTimersByTimeAsync(4_500)
      const expected = {
        kind: 'provisional',
        directive: { adapter: 'openai-thinking-budget', thinkingBudget: 512 },
        mapping: { adapter: 'openai-thinking-budget', supportedEfforts: ['low'], providerValues: { low: 512 } },
      }
      expect(await firstWaiter).toEqual(expected)
      expect(await secondWaiter).toEqual(expected)
      expect(await late).toEqual(expected)
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('releases waiters immediately when an active numeric fallback finishes without winning during grace', async () => {
    vi.useFakeTimers()
    let endFallback!: () => void
    const { gate, ready } = setup((_model, _signal, options) => {
      options?.onRejected?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })
      options?.onNumericFallbackStateChange?.(true)
      endFallback = () => options?.onNumericFallbackStateChange?.(false)
      return new Promise(() => {})
    })
    try {
      const pending = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      const late = ready()
      endFallback()
      expect(await pending).toEqual({ kind: 'uncontrolled', reason: 'wait-timeout' })
      expect(await late).toEqual({ kind: 'uncontrolled', reason: 'wait-timeout' })
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('caps grace for a stalled numeric fallback and honors caller cancellation during grace', async () => {
    vi.useFakeTimers()
    const { gate, stored } = setup((_model, _signal, options) => {
      options?.onRejected?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })
      options?.onNumericFallbackStateChange?.(true)
      return new Promise(() => {})
    })
    try {
      const model = stored()
      const cancelledController = new AbortController()
      const cancelled = gate.ensureReady(model, { signal: cancelledController.signal, waitMs: 60_000 })
      const stalled = gate.ensureReady(model, { signal: new AbortController().signal, waitMs: 60_000 })
      await vi.advanceTimersByTimeAsync(62_000)
      cancelledController.abort()
      expect(await cancelled).toEqual({ kind: 'cancelled' })
      await vi.advanceTimersByTimeAsync(13_000)
      expect(await stalled).toEqual({ kind: 'uncontrolled', reason: 'wait-timeout' })
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('grants bounded grace while a deferred numeric fallback retry is actively verifying after off probes', async () => {
    vi.useFakeTimers()
    const primaryAnswer = '{"witnessConsistent":false,"holder0842":"Mei","brass0852":7,"silverFinal":3}'
    const secondaryAnswer = '{"witnessConsistent":true,"holder1037":"Ada","blue1042":4,"redFinal":8}'
    const sse = (content: string, reasoningTokens: number) => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }], usage: { completion_tokens_details: { reasoning_tokens: reasoningTokens } } })}\n\ndata: [DONE]\n\n`,
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
    let call = 0
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      call++
      if (call === 1) return Promise.resolve(new Response('{"error":{"message":"unsupported reasoning_effort"}}', { status: 400 }))
      if (call === 2) return Promise.resolve(sse(primaryAnswer, 600))
      if (call === 3) return Promise.resolve(sse(primaryAnswer, 420))
      if (call === 4) {
        return new Promise<Response>(resolve => { setTimeout(() => resolve(sse(primaryAnswer, 0)), 50_000) })
      }
      if (call === 5) {
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(sse(secondaryAnswer, 260)), 11_000)
          init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('cancelled')) }, { once: true })
        })
      }
      if (call === 6) return Promise.resolve(sse(secondaryAnswer, 700))
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { gate, ready } = setup(probeModelReasoning, modelProfile({ baseUrl: 'https://relay.example' }))
    try {
      const pending = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      let settled = false
      void pending.then(() => { settled = true })
      await Promise.resolve()
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await pending).toEqual({
        kind: 'provisional',
        directive: { adapter: 'openai-thinking-budget', thinkingBudget: 256 },
        mapping: {
          adapter: 'openai-thinking-budget',
          supportedEfforts: ['off', 'low'],
          providerValues: { off: 'none', low: 256 },
          adapterByEffort: { off: 'openai-reasoning-effort' },
        },
      })
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it.each([
    [401, '{"error":{"message":"Token is invalid."}}', 'GENERATION_PROVIDER_AUTH_FAILED'],
    [403, '{"error":{"message":"Forbidden"}}', 'GENERATION_PROVIDER_AUTH_FAILED'],
    [402, '', 'GENERATION_PROVIDER_NO_BALANCE'],
    [403, '{"code":30001,"message":"Sorry, your account balance is insufficient"}', 'GENERATION_PROVIDER_NO_BALANCE'],
  ] as const)('surfaces HTTP %i as terminal readiness failure and clears immediately on invalidateConfig', async (status, body, failureCode) => {
    let models = [modelProfile()]
    const probedFor = resolveAutoProbeFingerprint(models[0])!
    const probe = vi.fn<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>()
      .mockImplementationOnce(probeModelReasoning)
      .mockResolvedValueOnce({
        status: 'probed',
        attempts: [],
        mapping: LOW_MAPPING,
        provenance: { source: 'probed', probedAt: new Date().toISOString(), probedFor },
      })
    const gate = createAutoReasoningProbeCoordinator({
      loadModelsForUpdate: () => structuredClone(models),
      saveModels: next => { models = structuredClone(next) },
      probe,
      emit: vi.fn(),
      reportError: vi.fn(),
    })
    const fetchMock = vi.fn(async () => new Response(body, { status, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      expect(await gate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 }))
        .toEqual({ kind: 'failed', failureCode })
      expect(fetchMock).toHaveBeenCalledOnce()
      models = [{ ...models[0], apiKey: 'updated-api-key' }]
      gate.invalidateConfig(models[0].id)
      expect(await gate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 }))
        .toEqual({ kind: 'verified', mapping: LOW_MAPPING })
      expect(probe).toHaveBeenCalledTimes(2)
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
    }
  })

  it.each([
    [401, '{"error":{"message":"Token is invalid."}}', 'GENERATION_PROVIDER_AUTH_FAILED'],
    [402, '', 'GENERATION_PROVIDER_NO_BALANCE'],
  ] as const)('delivers %i terminal failure instead of wait-timeout when numeric fallback fails during grace period', async (status, body, failureCode) => {
    vi.useFakeTimers()
    const primaryAnswer = '{"witnessConsistent":false,"holder0842":"Mei","brass0852":7,"silverFinal":3}'
    const sse = (content: string, reasoningTokens: number) => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }], usage: { completion_tokens_details: { reasoning_tokens: reasoningTokens } } })}\n\ndata: [DONE]\n\n`,
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
    let call = 0
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      call++
      if (call === 1) return Promise.resolve(new Response('{"error":{"message":"unsupported reasoning_effort"}}', { status: 400 }))
      if (call === 2) return Promise.resolve(sse(primaryAnswer, 600))
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response(body, { status, headers: { 'Content-Type': 'application/json' } })), 65_000)
        init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('cancelled')) }, { once: true })
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { gate, ready } = setup(probeModelReasoning, modelProfile({ baseUrl: 'https://relay.example' }))
    try {
      const pending = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      let settled = false
      void pending.then(() => { settled = true })
      await Promise.resolve()
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await pending).toEqual({ kind: 'failed', failureCode })
      expect(fetchMock).toHaveBeenCalledTimes(3)
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it.each([
    [401, '{"error":{"message":"Token is invalid."}}', 'GENERATION_PROVIDER_AUTH_FAILED'],
    [402, '', 'GENERATION_PROVIDER_NO_BALANCE'],
  ] as const)('delivers %i terminal failure instead of wait-timeout when deferred numeric fallback fails during grace period', async (status, body, failureCode) => {
    vi.useFakeTimers()
    const primaryAnswer = '{"witnessConsistent":false,"holder0842":"Mei","brass0852":7,"silverFinal":3}'
    const sse = (content: string, reasoningTokens: number) => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }], usage: { completion_tokens_details: { reasoning_tokens: reasoningTokens } } })}\n\ndata: [DONE]\n\n`,
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
    let call = 0
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      call++
      if (call === 1) return Promise.resolve(new Response('{"error":{"message":"unsupported reasoning_effort"}}', { status: 400 }))
      if (call === 2) return Promise.resolve(sse(primaryAnswer, 600))
      if (call === 3) return Promise.resolve(sse(primaryAnswer, 420))
      if (call === 4) {
        return new Promise<Response>(resolve => { setTimeout(() => resolve(sse(primaryAnswer, 0)), 50_000) })
      }
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response(body, { status, headers: { 'Content-Type': 'application/json' } })), 15_000)
        init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('cancelled')) }, { once: true })
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { gate, ready } = setup(probeModelReasoning, modelProfile({ baseUrl: 'https://relay.example' }))
    try {
      const pending = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      let settled = false
      void pending.then(() => { settled = true })
      await Promise.resolve()
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await pending).toEqual({ kind: 'failed', failureCode })
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it.each([
    [401, '{"error":{"message":"Token is invalid."}}', 'GENERATION_PROVIDER_AUTH_FAILED'],
    [402, '', 'GENERATION_PROVIDER_NO_BALANCE'],
  ] as const)('clears prior background backoff flag when a later run hits terminal %i failure', async (status, body, failureCode) => {
    vi.useFakeTimers()
    const model = modelProfile()
    const third = deferred<ReasoningProbeResult>()
    const probe = vi.fn<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>()
      .mockImplementationOnce(probeModelReasoning)
      .mockImplementationOnce(probeModelReasoning)
      .mockImplementationOnce(() => third.promise)
    const { gate, ready } = setup(probe, model)
    let phase = 1
    vi.stubGlobal('fetch', vi.fn(async () => phase === 1
      ? new Response('timeout', { status: 504 })
      : new Response(body, { status, headers: { 'Content-Type': 'application/json' } })))
    try {
      expect(await ready()).toEqual({ kind: 'uncontrolled', reason: 'retryable' })
      await vi.advanceTimersByTimeAsync(60_000)
      phase = 2
      expect(await ready()).toEqual({ kind: 'uncontrolled', reason: 'refreshing' })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(300_000)
      const received = vi.fn()
      const waiting = ready()
      void waiting.then(received)
      await vi.advanceTimersByTimeAsync(0)
      expect(received).not.toHaveBeenCalled()
      expect(probe).toHaveBeenCalledTimes(3)
      third.resolve({
        status: 'error',
        attempts: [],
        error: status === 401 ? 'PROBE_AUTH_FAILED' : 'PROBE_NO_BALANCE',
      })
      expect(await waiting).toEqual({ kind: 'failed', failureCode })
    } finally {
      gate.cancelAll()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('limits concurrency independently for local and cloud endpoints', async () => {
    const models = Array.from({ length: 5 }, (_, index) => modelProfile({ id: String(index),
      ...(index > 2 && { baseUrl: 'http://localhost:11434/v1' }) }))
    const probe = vi.fn(() => new Promise<ReasoningProbeResult>(() => {}))
    const gate = createAutoReasoningProbeCoordinator({ loadModelsForUpdate: () => models, saveModels: vi.fn(), emit: vi.fn(), probe })
    for (const model of models) gate.schedule(model.id)
    expect(probe).toHaveBeenCalledTimes(3)
    gate.cancel('0')
    gate.cancel('3')
    expect(probe).toHaveBeenCalledTimes(5)
    gate.cancelAll()
  })

  it('guards rejectedDirectives fail-closed and connectionSucceeded non-throwing when model config is corrupt', async () => {
    vi.useFakeTimers()
    const profile = modelProfile()
    const models = [profile]
    let corrupt = false
    const reportError = vi.fn()
    const probe = vi.fn(async (): Promise<ReasoningProbeResult> => ({
      status: 'error',
      attempts: [],
      error: 'PROBE_TIMEOUT',
    }))
    const gate = createAutoReasoningProbeCoordinator({
      loadModelsForUpdate: () => {
        if (corrupt) throw new Error('LLM_MODEL_CONFIG_CORRUPT')
        return structuredClone(models)
      },
      saveModels: next => { models.splice(0, models.length, ...structuredClone(next)) },
      probe,
      emit: vi.fn(),
      reportError,
    })
    try {
      const directive = { adapter: 'openai-reasoning-effort' as const, reasoningEffort: 'off' }
      gate.quarantineDirective(profile.id, resolveAutoProbeFingerprint(profile)!, directive, profile.apiKey)
      expect(gate.rejectedDirectives(profile)).toEqual([directive])

      const backoffModel = modelProfile({ id: 'm2', modelName: 'acme/backoff-corrupt' })
      models.push(backoffModel)
      const ac = new AbortController()
      expect(await gate.ensureReady(backoffModel, { signal: ac.signal, waitMs: 5_000 }))
        .toEqual({ kind: 'uncontrolled', reason: 'retryable' })

      corrupt = true
      expect(gate.rejectedDirectives(profile)).toEqual([directive])
      expect(() => gate.connectionSucceeded(backoffModel)).not.toThrow()
      expect(reportError).toHaveBeenCalledTimes(2)

      corrupt = false
      expect(await gate.ensureReady(backoffModel, { signal: ac.signal, waitMs: 5_000 }))
        .toEqual({ kind: 'uncontrolled', reason: 'backoff' })
      gate.connectionSucceeded(backoffModel)
      expect(await gate.ensureReady(backoffModel, { signal: ac.signal, waitMs: 5_000 }))
        .toEqual({ kind: 'uncontrolled', reason: 'retryable' })
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('onTimeout 已放行 wait-timeout 后，后台稍后进入 numericFallback 不再阻塞二次请求', async () => {
    vi.useFakeTimers()
    let setFallback!: (active: boolean) => void
    const { gate, ready } = setup((_model, _signal, options) => {
      options?.onRejected?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })
      setFallback = active => options?.onNumericFallbackStateChange?.(active)
      return new Promise(() => {})
    })
    try {
      const first = ready()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await first).toEqual({ kind: 'uncontrolled', reason: 'wait-timeout' })

      setFallback(true)
      const second = vi.fn()
      void ready().then(second)
      await vi.advanceTimersByTimeAsync(0)
      expect(second).toHaveBeenCalledWith({ kind: 'uncontrolled', reason: 'wait-timeout' })
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('首次探测等待超时后重启不再重复同步卡 60 秒，不落明文密钥，后台成功后清除标记', async () => {
    vi.useFakeTimers()
    let models = [modelProfile()]
    let persistedMarkers: Record<string, unknown> = {}
    const probedFor = resolveAutoProbeFingerprint(models[0])!
    const secondRun = deferred<ReasoningProbeResult>()
    const createCoordinator = (probe: NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>) =>
      createAutoReasoningProbeCoordinator({
        loadModelsForUpdate: () => structuredClone(models),
        saveModels: next => { models = structuredClone(next) },
        loadTimeoutMarkers: () => structuredClone(persistedMarkers) as never,
        saveTimeoutMarkers: next => { persistedMarkers = structuredClone(next) },
        probe,
        emit: vi.fn(),
        reportError: vi.fn(),
      })

    const firstGate = createCoordinator(() => new Promise(() => {}))
    try {
      const writing = firstGate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await writing).toMatchObject({ kind: 'provisional' })
      firstGate.cancelAll()
      expect(Object.keys(persistedMarkers)).toEqual(['m1'])
      expect(JSON.stringify(persistedMarkers)).not.toContain(SECRET_KEY)
      expect(JSON.stringify(persistedMarkers)).not.toContain('query-secret-987654')

      const secondProbe = vi.fn(() => secondRun.promise)
      const restartedGate = createCoordinator(secondProbe)
      try {
        const received = vi.fn()
        void restartedGate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 }).then(received)
        await vi.advanceTimersByTimeAsync(0)
        expect(received).toHaveBeenCalledWith({ kind: 'uncontrolled', reason: 'refreshing' })
        expect(secondProbe).toHaveBeenCalledOnce()

        secondRun.resolve({
          status: 'probed',
          attempts: [],
          mapping: LOW_MAPPING,
          provenance: { source: 'probed', probedAt: new Date().toISOString(), probedFor },
        })
        await secondRun.promise
        expect(Object.keys(persistedMarkers)).toEqual([])
        expect(await restartedGate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 }))
          .toEqual({ kind: 'verified', mapping: LOW_MAPPING })
      } finally {
        restartedGate.cancelAll()
      }
    } finally {
      firstGate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('重启后若 API Key 或模型标识已变更，旧超时标记自动失效并恢复正常验证', async () => {
    vi.useFakeTimers()
    let models = [modelProfile()]
    let persistedMarkers: Record<string, unknown> = {}
    const createCoordinator = (probe: NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>) =>
      createAutoReasoningProbeCoordinator({
        loadModelsForUpdate: () => structuredClone(models),
        saveModels: next => { models = structuredClone(next) },
        loadTimeoutMarkers: () => structuredClone(persistedMarkers) as never,
        saveTimeoutMarkers: next => { persistedMarkers = structuredClone(next) },
        probe,
        emit: vi.fn(),
        reportError: vi.fn(),
      })

    const firstGate = createCoordinator(async () => ({ status: 'error', attempts: [], error: 'PROBE_TIMEOUT' }))
    try {
      expect(await firstGate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 }))
        .toEqual({ kind: 'uncontrolled', reason: 'retryable' })
      firstGate.cancelAll()
      expect(Object.keys(persistedMarkers)).toEqual(['m1'])

      models = [modelProfile({ apiKey: 'sk-rotated-fresh-key-9999999999' })]
      const pending = deferred<ReasoningProbeResult>()
      const restartedGate = createCoordinator(() => pending.promise)
      try {
        const readiness = restartedGate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 })
        const received = vi.fn()
        void readiness.then(received)
        await vi.advanceTimersByTimeAsync(0)
        expect(received).not.toHaveBeenCalled()
        pending.resolve({ status: 'non-reasoning', attempts: [] })
        expect(await readiness).toEqual({ kind: 'uncontrolled', reason: 'non-reasoning' })
      } finally {
        restartedGate.cancelAll()
      }
    } finally {
      firstGate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('持久化超时标记使用随机盐 scrypt 哈希，禁止无盐 sha256 且同密钥两次写入哈希不同', async () => {
    vi.useFakeTimers()
    const models = [modelProfile()]
    let persistedMarkers: Record<string, { apiKeyHash: string; timedOutAt: string }> = {}
    const createCoordinator = () =>
      createAutoReasoningProbeCoordinator({
        loadModelsForUpdate: () => structuredClone(models),
        saveModels: vi.fn(),
        loadTimeoutMarkers: () => structuredClone(persistedMarkers) as never,
        saveTimeoutMarkers: next => { persistedMarkers = structuredClone(next) as never },
        probe: async () => ({ status: 'error', attempts: [], error: 'PROBE_TIMEOUT' }),
        emit: vi.fn(),
        reportError: vi.fn(),
      })

    const firstGate = createCoordinator()
    const secondGate = createCoordinator()
    try {
      expect(await firstGate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 }))
        .toEqual({ kind: 'uncontrolled', reason: 'retryable' })
      const firstHash = persistedMarkers.m1?.apiKeyHash ?? ''
      expect(firstHash).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{64}$/u)
      expect(firstHash.startsWith('sha256:')).toBe(false)
      expect(JSON.stringify(persistedMarkers)).not.toContain(SECRET_KEY)

      persistedMarkers = {}
      expect(await secondGate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 }))
        .toEqual({ kind: 'uncontrolled', reason: 'retryable' })
      const secondHash = persistedMarkers.m1?.apiKeyHash ?? ''
      expect(secondHash).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{64}$/u)
      expect(secondHash).not.toBe(firstHash)
    } finally {
      firstGate.cancelAll()
      secondGate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('重启后仅剩持久化超时标记时，connectionSucceeded 同步清除磁盘标记并恢复正常验证，且忽略不匹配配置', async () => {
    vi.useFakeTimers()
    let models = [modelProfile()]
    let persistedMarkers: Record<string, unknown> = {}
    const probedFor = resolveAutoProbeFingerprint(models[0])!
    const createCoordinator = (probe: NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>) =>
      createAutoReasoningProbeCoordinator({
        loadModelsForUpdate: () => structuredClone(models),
        saveModels: next => { models = structuredClone(next) },
        loadTimeoutMarkers: () => structuredClone(persistedMarkers) as never,
        saveTimeoutMarkers: next => { persistedMarkers = structuredClone(next) },
        probe,
        emit: vi.fn(),
        reportError: vi.fn(),
      })

    const firstGate = createCoordinator(async () => ({ status: 'error', attempts: [], error: 'PROBE_TIMEOUT' }))
    try {
      expect(await firstGate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 }))
        .toEqual({ kind: 'uncontrolled', reason: 'retryable' })
      firstGate.cancelAll()
      expect(Object.keys(persistedMarkers)).toEqual(['m1'])

      const pending = deferred<ReasoningProbeResult>()
      const restartedGate = createCoordinator(() => pending.promise)
      try {
        restartedGate.connectionSucceeded(modelProfile({ apiKey: 'sk-unsaved-different-key' }))
        expect(Object.keys(persistedMarkers)).toEqual(['m1'])

        restartedGate.connectionSucceeded(models[0])
        expect(Object.keys(persistedMarkers)).toEqual([])

        const received = vi.fn()
        const readiness = restartedGate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 })
        void readiness.then(received)
        await vi.advanceTimersByTimeAsync(0)
        expect(received).not.toHaveBeenCalled()

        pending.resolve({
          status: 'probed',
          attempts: [],
          mapping: LOW_MAPPING,
          provenance: { source: 'probed', probedAt: new Date().toISOString(), probedFor },
        })
        expect(await readiness).toEqual({ kind: 'verified', mapping: LOW_MAPPING })
      } finally {
        restartedGate.cancelAll()
      }
    } finally {
      firstGate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('非超时瞬时失败（HTTP 502）不刷新持久化 timedOutAt，且超过 7 天 TTL 后内存与磁盘后台退避均失效', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'))
    let models = [modelProfile()]
    let persistedMarkers: Record<string, { timedOutAt: string }> = {}
    const thirdRun = deferred<ReasoningProbeResult>()
    const probe = vi.fn<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>()
      .mockResolvedValueOnce({ status: 'error', attempts: [], error: 'PROBE_TIMEOUT' })
      .mockResolvedValueOnce({ status: 'error', attempts: [], error: 'HTTP 502' })
      .mockImplementationOnce(() => thirdRun.promise)
    const gate = createAutoReasoningProbeCoordinator({
      loadModelsForUpdate: () => structuredClone(models),
      saveModels: next => { models = structuredClone(next) },
      loadTimeoutMarkers: () => structuredClone(persistedMarkers) as never,
      saveTimeoutMarkers: next => { persistedMarkers = structuredClone(next) as never },
      probe,
      emit: vi.fn(),
      reportError: vi.fn(),
    })
    try {
      expect(await gate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 }))
        .toEqual({ kind: 'uncontrolled', reason: 'retryable' })
      const initialTimedOutAt = persistedMarkers.m1?.timedOutAt
      expect(initialTimedOutAt).toBe('2027-01-01T00:00:00.000Z')

      await vi.advanceTimersByTimeAsync(5 * 86_400_000)
      expect(await gate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 }))
        .toEqual({ kind: 'uncontrolled', reason: 'refreshing' })
      await vi.advanceTimersByTimeAsync(0)
      expect(probe).toHaveBeenCalledTimes(2)
      expect(persistedMarkers.m1?.timedOutAt).toBe(initialTimedOutAt)

      await vi.advanceTimersByTimeAsync(2 * 86_400_000 + 60_000)
      const received = vi.fn()
      const waiting = gate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 })
      void waiting.then(received)
      await vi.advanceTimersByTimeAsync(0)
      expect(received).not.toHaveBeenCalled()
      expect(probe).toHaveBeenCalledTimes(3)
      expect(Object.keys(persistedMarkers)).toEqual([])

      thirdRun.resolve({ status: 'non-reasoning', attempts: [] })
      expect(await waiting).toEqual({ kind: 'uncontrolled', reason: 'non-reasoning' })
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('标准低档在共享等待期满以 provisional 放行后，后续拒绝并进入 numericFallback 不再让二次请求等待宽限期', async () => {
    vi.useFakeTimers()
    let optionsRef: Parameters<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>[2]
    const { gate, ready, stored } = setup((_model, _signal, options) => {
      optionsRef = options
      return new Promise(() => {})
    })
    try {
      const shortCaller = gate.ensureReady(stored(), { signal: new AbortController().signal, waitMs: 5_000 })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await shortCaller).toMatchObject({ kind: 'provisional', mapping: LOW_MAPPING })

      const fullCaller = ready()
      await vi.advanceTimersByTimeAsync(55_000)
      expect(await fullCaller).toMatchObject({ kind: 'provisional', mapping: LOW_MAPPING })

      optionsRef?.onRejected?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })
      optionsRef?.onNumericFallbackStateChange?.(true)

      const second = vi.fn()
      void ready().then(second)
      await vi.advanceTimersByTimeAsync(0)
      expect(second).toHaveBeenCalledWith({ kind: 'uncontrolled', reason: 'wait-timeout' })
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('setTimeout 亚毫秒提前触发时，满额调用方仍判定 waitReached 并落盘超时标记与耗尽等待', async () => {
    vi.useFakeTimers()
    let models = [modelProfile()]
    let persistedMarkers: Record<string, unknown> = {}
    let optionsRef: Parameters<NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>>[2]
    const gate = createAutoReasoningProbeCoordinator({
      loadModelsForUpdate: () => structuredClone(models),
      saveModels: next => { models = structuredClone(next) },
      loadTimeoutMarkers: () => structuredClone(persistedMarkers) as never,
      saveTimeoutMarkers: next => { persistedMarkers = structuredClone(next) },
      probe: (_model, _signal, options) => {
        optionsRef = options
        return new Promise(() => {})
      },
      emit: vi.fn(),
      reportError: vi.fn(),
    })
    const realPerformanceNow = performance.now.bind(performance)
    let jitterMs = 0
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => realPerformanceNow() - jitterMs)
    try {
      const waiting = gate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 })
      jitterMs = 0.5
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await waiting).toMatchObject({ kind: 'provisional', mapping: LOW_MAPPING })
      expect(Object.keys(persistedMarkers)).toEqual(['m1'])

      optionsRef?.onRejected?.({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })
      optionsRef?.onNumericFallbackStateChange?.(true)
      jitterMs = 0
      await vi.advanceTimersByTimeAsync(1)
      const second = vi.fn()
      void gate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 }).then(second)
      await vi.advanceTimersByTimeAsync(0)
      expect(second).toHaveBeenCalledWith({ kind: 'uncontrolled', reason: 'wait-timeout' })
    } finally {
      nowSpy.mockRestore()
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('本地免密钥模型（apiKey 为 undefined）超时落盘标记、重启匹配与等待方释放不崩溃', async () => {
    vi.useFakeTimers()
    const keylessLocal = modelProfile({
      id: 'ollama-keyless',
      provider: 'ollama',
      baseUrl: 'http://localhost:11434/v1',
      modelName: 'qwen3:8b',
      apiKey: undefined as unknown as string,
    })
    let models = [keylessLocal]
    let persistedMarkers: Record<string, { apiKeyHash: string; timedOutAt: string }> = {}
    const createCoordinator = (probe: NonNullable<AutoReasoningProbeCoordinatorOptions['probe']>) =>
      createAutoReasoningProbeCoordinator({
        loadModelsForUpdate: () => structuredClone(models),
        saveModels: next => { models = structuredClone(next) },
        loadTimeoutMarkers: () => structuredClone(persistedMarkers) as never,
        saveTimeoutMarkers: next => { persistedMarkers = structuredClone(next) as never },
        probe,
        emit: vi.fn(),
        reportError: vi.fn(),
      })

    const firstGate = createCoordinator(() => new Promise(() => {}))
    try {
      const waiting = firstGate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 120_000 })
      await vi.advanceTimersByTimeAsync(120_000)
      expect(await waiting).toMatchObject({ kind: 'provisional', mapping: LOW_MAPPING })
      expect(persistedMarkers['ollama-keyless']?.apiKeyHash).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{64}$/u)
      firstGate.cancelAll()

      const secondProbe = vi.fn(() => new Promise<ReasoningProbeResult>(() => {}))
      const restartedGate = createCoordinator(secondProbe)
      try {
        const received = vi.fn()
        void restartedGate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 120_000 }).then(received)
        await vi.advanceTimersByTimeAsync(0)
        expect(received).toHaveBeenCalledWith({ kind: 'uncontrolled', reason: 'refreshing' })
        expect(secondProbe).toHaveBeenCalledOnce()
      } finally {
        restartedGate.cancelAll()
      }

      models = [{ ...keylessLocal, apiKey: 'local-token-added' }]
      const thirdPending = deferred<ReasoningProbeResult>()
      const tokenAddedGate = createCoordinator(() => thirdPending.promise)
      try {
        const received = vi.fn()
        const readiness = tokenAddedGate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 120_000 })
        void readiness.then(received)
        await vi.advanceTimersByTimeAsync(0)
        expect(received).not.toHaveBeenCalled()
        thirdPending.resolve({ status: 'non-reasoning', attempts: [] })
        expect(await readiness).toEqual({ kind: 'uncontrolled', reason: 'non-reasoning' })
      } finally {
        tokenAddedGate.cancelAll()
      }
    } finally {
      firstGate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('超时标记生成异常时隔离错误，不中断等待方释放与探测结算', async () => {
    vi.useFakeTimers()
    const models = [modelProfile()]
    const errors: string[] = []
    const gate = createAutoReasoningProbeCoordinator({
      loadModelsForUpdate: () => structuredClone(models),
      saveModels: vi.fn(),
      loadTimeoutMarkers: () => ({}),
      saveTimeoutMarkers: vi.fn(),
      probe: () => new Promise(() => {}),
      emit: vi.fn(),
      now: () => 'invalid-timestamp',
      reportError: message => errors.push(message),
    })
    try {
      const waiting = gate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await waiting).toMatchObject({ kind: 'provisional', mapping: LOW_MAPPING })
      expect(errors.length).toBeGreaterThanOrEqual(1)
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })

  it('同一 ActiveRun 已置位 waitExhausted 后再次进入 ensureReady 不重复写盘超时标记', async () => {
    vi.useFakeTimers()
    const models = [modelProfile()]
    const saveTimeoutMarkers = vi.fn()
    const gate = createAutoReasoningProbeCoordinator({
      loadModelsForUpdate: () => structuredClone(models),
      saveModels: vi.fn(),
      loadTimeoutMarkers: () => ({}),
      saveTimeoutMarkers,
      probe: () => new Promise(() => {}),
      emit: vi.fn(),
      reportError: vi.fn(),
    })
    try {
      const first = gate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await first).toMatchObject({ kind: 'provisional', mapping: LOW_MAPPING })
      expect(saveTimeoutMarkers).toHaveBeenCalledTimes(1)

      const second = gate.ensureReady(models[0], { signal: new AbortController().signal, waitMs: 60_000 })
      await vi.advanceTimersByTimeAsync(0)
      expect(await second).toMatchObject({ kind: 'provisional', mapping: LOW_MAPPING })
      expect(saveTimeoutMarkers).toHaveBeenCalledTimes(1)
    } finally {
      gate.cancelAll()
      vi.useRealTimers()
    }
  })
})
