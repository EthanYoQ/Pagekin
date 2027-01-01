import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sameModelIdentity } from '../../src/shared/model-profile-draft'
import { hasRequiredApiKey, isLocalModelEndpoint, isMatchingProbedMapping, resolveModelProfileReasoningMapping, resolveModelProfileReasoningSource } from '../../src/shared/provider-presets'
import type { ModelProfile } from '../../src/shared/ipc-channels'
import {
  applyAutoProbeResultToStoredModel,
  isAutoReasoningProbeEligible,
  hasControlledReasoningPreset,
  isAutoProbeRecordFresh,
  isMatchingAutoProbeRecord,
  isProbeGenerationModel,
  supportsReasoningProbe,
  isTerminalAutoProbeStatus,
  resolveAutoProbeFingerprint,
  sameReasoningFingerprint,
} from '../../src/shared/reasoning-auto-probe'
import {
  REJECTED_REASONING_DIRECTIVES,
  resolveReasoningPolicy,
  sameProviderDirective,
} from '../../src/shared/reasoning-policy'
import type {
  ReasoningAutoProbeEvent,
  ReasoningAutoProbePhase,
  ReasoningMappingFingerprint,
  ReasoningProbeResult,
  ProviderReasoningDirective,
  VerifiedReasoningMapping,
} from '../../src/shared/reasoning-types'
import { effectiveReasoningAdapter, isIsoDateTime, isReasoningMappingFingerprint, mappingSupportsDirective } from '../../src/shared/reasoning-types'
import { OMIT_REASONING } from './generation-parameter-policy'
import { withoutKeys } from './provider-http-failure'
import { probeDeadlineMs, probeModelReasoning, standardLowCandidate } from './reasoning-probe'

export interface PersistedProbeTimeoutMarker {
  fingerprint: ReasoningMappingFingerprint
  apiKeyHash: string
  timedOutAt: string
}

export interface AutoReasoningProbeCoordinatorOptions {
  loadModelsForUpdate: () => ModelProfile[]
  saveModels: (models: ModelProfile[]) => void
  loadTimeoutMarkers?: () => Record<string, PersistedProbeTimeoutMarker>
  saveTimeoutMarkers?: (markers: Record<string, PersistedProbeTimeoutMarker>) => void
  probe?: (model: ModelProfile, signal: AbortSignal, options: Parameters<typeof probeModelReasoning>[2]) => ReturnType<typeof probeModelReasoning>
  emit: (event: ReasoningAutoProbeEvent) => void
  now?: () => string
  timeoutMs?: number
  reportError?: (message: string) => void
}

export type ReadinessFailureCode = 'GENERATION_PROVIDER_AUTH_FAILED' | 'GENERATION_PROVIDER_NO_BALANCE'

export type ReadinessResult =
  | { kind: 'verified'; mapping: VerifiedReasoningMapping }
  | { kind: 'provisional'; directive: ProviderReasoningDirective; mapping: VerifiedReasoningMapping }
  | { kind: 'uncontrolled'; reason: string }
  | { kind: 'failed'; failureCode: ReadinessFailureCode }
  | { kind: 'cancelled' }

export interface ReasoningReadiness {
  ensureReady(model: ModelProfile, options: { signal: AbortSignal; waitMs: number }): Promise<ReadinessResult>
  quarantineDirective(modelId: string, fingerprint: ReasoningMappingFingerprint, directive: ProviderReasoningDirective, apiKey: string): void
  invalidateNegativeCache(modelId: string, fingerprint: ReasoningMappingFingerprint, apiKey: string): void
  rejectedDirectives?(model: ModelProfile): readonly ProviderReasoningDirective[]
}

export interface AutoReasoningProbeCoordinator extends ReasoningReadiness {
  schedule(modelId: string): { started: boolean }
  cancel(modelId: string): void
  invalidateConfig(modelId: string): void
  rejectedDirectives(model: ModelProfile): readonly ProviderReasoningDirective[]
  cancelAll(): void
  connectionSucceeded(model: ModelProfile): void
}

interface ActiveRun {
  controller: AbortController
  fingerprint: ReasoningMappingFingerprint
  model: ModelProfile
  configEpoch: number
  runId: number
  local: boolean
  background: boolean
  suppressedProvisional: ProviderReasoningDirective[]
  deadlineAt?: number
  waitUntil?: number
  waitExhausted: boolean
  numericFallbackActive: boolean
  resolved: boolean
  onNumericFallbackEnded: Set<() => void>
  timer?: ReturnType<typeof setTimeout>
  firstUsable: Promise<ReadinessResult>
  resolve: (result: ReadinessResult) => void
}

const delays = [60_000, 300_000, 1_800_000, 21_600_000]
const PERSISTED_TIMEOUT_TTL_MS = 7 * 86_400_000
const SCRYPT_SALT_BYTES = 16
const SCRYPT_KEY_BYTES = 32
const SCRYPT_HASH = /^scrypt:([0-9a-f]{32}):([0-9a-f]{64})$/u

function normalizeApiKey(apiKey: unknown): string {
  return typeof apiKey === 'string' ? apiKey : ''
}

function hashApiKey(apiKey: unknown): string {
  const salt = randomBytes(SCRYPT_SALT_BYTES)
  const derived = scryptSync(normalizeApiKey(apiKey), salt, SCRYPT_KEY_BYTES)
  return `scrypt:${salt.toString('hex')}:${derived.toString('hex')}`
}

function verifyApiKeyHash(apiKey: unknown, encoded: string): boolean {
  const match = SCRYPT_HASH.exec(encoded)
  if (!match) return false
  const salt = Buffer.from(match[1], 'hex')
  const expected = Buffer.from(match[2], 'hex')
  const actual = scryptSync(normalizeApiKey(apiKey), salt, SCRYPT_KEY_BYTES)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function isPersistedProbeTimeoutMarker(value: unknown): value is PersistedProbeTimeoutMarker {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return isReasoningMappingFingerprint(record.fingerprint)
    && typeof record.apiKeyHash === 'string' && SCRYPT_HASH.test(record.apiKeyHash)
    && isIsoDateTime(record.timedOutAt)
}

export function readinessWaitMs(model: ModelProfile): number {
  return isLocalModelEndpoint(model) ? 120_000 : 60_000
}

export function readinessGraceMs(model: ModelProfile): number {
  return isLocalModelEndpoint(model) ? 30_000 : 15_000
}

const readinessRejected = new WeakMap<ReadinessResult, readonly ProviderReasoningDirective[]>()

function withoutRejectedEfforts(
  mapping: VerifiedReasoningMapping | undefined,
  directives: readonly ProviderReasoningDirective[],
): VerifiedReasoningMapping | undefined {
  if (!mapping || !directives.length || !directives.some(directive => mappingSupportsDirective(mapping, directive))) {
    return mapping
  }
  const supportedEfforts = mapping.supportedEfforts.filter(effort => {
    const single: VerifiedReasoningMapping = {
      adapter: effectiveReasoningAdapter(mapping, effort),
      supportedEfforts: [effort],
      providerValues: { [effort]: mapping.providerValues[effort] },
    }
    return !directives.some(directive => mappingSupportsDirective(single, directive))
  })
  if (!supportedEfforts.length) return undefined
  const primaryAdapter = effectiveReasoningAdapter(mapping, supportedEfforts[0])
  const adapterEntries = supportedEfforts
    .map(effort => [effort, effectiveReasoningAdapter(mapping, effort)] as const)
    .filter(([, adapter]) => adapter !== primaryAdapter)
  const aliasEntries = Object.entries(mapping.requestAliases ?? {})
    .filter(([, target]) => target !== undefined && supportedEfforts.includes(target))
  return {
    adapter: primaryAdapter,
    supportedEfforts,
    providerValues: Object.fromEntries(supportedEfforts.map(effort => [effort, mapping.providerValues[effort]])),
    ...(adapterEntries.length ? { adapterByEffort: Object.fromEntries(adapterEntries) } : {}),
    ...(aliasEntries.length ? { requestAliases: Object.fromEntries(aliasEntries) } : {}),
  }
}

function applyReadinessEvidence(model: ModelProfile, readiness: ReadinessResult): ModelProfile {
  const copy = { ...model, ...(readiness.kind === 'uncontrolled' && readiness.reason === 'quarantined' && { [OMIT_REASONING]: true }) }
  if (readiness.kind === 'cancelled' || readiness.kind === 'failed') return copy
  if (readiness.kind === 'uncontrolled') {
    if (readiness.reason === 'credentials-changed' || readiness.reason === 'quarantined'
      || isTerminalAutoProbeStatus(readiness.reason)
      || copy.reasoningAutoProbe?.status !== 'probed' || !isMatchingAutoProbeRecord(model)) {
      delete copy.reasoningAutoProbe
    }
    if (copy.reasoningMappingProvenance?.source === 'probed' || readiness.reason === 'quarantined') {
      delete copy.reasoningMapping
      delete copy.reasoningMappingProvenance
    }
    return copy
  }
  if (readiness.kind === 'verified' && isDeepStrictEqual(resolveModelProfileReasoningMapping(model), readiness.mapping)
    && (model.reasoningMapping || resolveModelProfileReasoningSource(model) === 'preset')) return copy
  const record = model.reasoningAutoProbe
  const matching = readiness.kind === 'verified' && record?.status === 'probed'
    && isMatchingAutoProbeRecord(model) && isDeepStrictEqual(record.mapping, readiness.mapping)
  const probedFor = matching ? record.probedFor : resolveAutoProbeFingerprint(model)
  const probedAt = matching ? record.probedAt : new Date().toISOString()
  return {
    ...copy, reasoningMapping: readiness.mapping, reasoningAutoProbe: undefined,
    reasoningMappingProvenance: probedFor ? { source: 'probed', probedFor, probedAt } : undefined,
  }
}

export function applyLearnedReasoning(model: ModelProfile, readiness: ReadinessResult): ModelProfile {
  const applied = applyReadinessEvidence(model, readiness) as ModelProfile & {
    [REJECTED_REASONING_DIRECTIVES]?: readonly ProviderReasoningDirective[]
  }
  const directives = readinessRejected.get(readiness)
  if (directives?.length) applied[REJECTED_REASONING_DIRECTIVES] = directives
  else delete applied[REJECTED_REASONING_DIRECTIVES]
  return applied
}

function probeTerminalFailureCode(result: ReasoningProbeResult): ReadinessFailureCode | null {
  if (result.status !== 'error') return null
  if (result.error === 'PROBE_AUTH_FAILED') return 'GENERATION_PROVIDER_AUTH_FAILED'
  if (result.error === 'PROBE_NO_BALANCE') return 'GENERATION_PROVIDER_NO_BALANCE'
  return null
}

function sameConfig(a: ModelProfile, b: ModelProfile) {
  return normalizeApiKey(a.apiKey) === normalizeApiKey(b.apiKey) && sameModelIdentity(a, b)
}

function sanitizeErrorSummary(error: unknown, model?: ModelProfile): string {
  const name = error instanceof Error && error.name ? error.name : 'Error'
  const rawCode = (error as { code?: unknown } | null)?.code
  const summary = typeof rawCode === 'string' && /^[A-Z0-9_]+$/u.test(rawCode) ? `${name}:${rawCode}` : name
  return model ? withoutKeys(summary, model) : summary
}

export function createAutoReasoningProbeCoordinator(
  options: AutoReasoningProbeCoordinatorOptions,
): AutoReasoningProbeCoordinator {
  const {
    loadModelsForUpdate,
    saveModels,
    loadTimeoutMarkers,
    saveTimeoutMarkers,
    probe = probeModelReasoning,
    emit,
    now,
    timeoutMs,
    reportError = message => console.error(message),
  } = options
  const active = new Map<string, ActiveRun>()
  const epochs = new Map<string, number>()
  const backoff = new Map<string, { count: number; until: number; backgroundSince?: number }>()
  let persistedTimeouts: Map<string, PersistedProbeTimeoutMarker> | null = null
  const quarantined = new Set<string>()
  const needsRediscovery = new Set<string>()
  const rejected = new Map<string, ProviderReasoningDirective[]>()
  const clock = () => now ? Date.parse(now()) : Date.now()
  const epoch = (id: string) => epochs.get(id) ?? 0
  const denied = (id: string, directive: ProviderReasoningDirective) =>
    rejected.get(id)?.some(value => sameProviderDirective(value, directive)) ?? false
  const supportsRejected = (id: string, mapping: VerifiedReasoningMapping | undefined) =>
    rejected.get(id)?.some(directive => mappingSupportsDirective(mapping, directive)) ?? false
  const rediscoveryInput = (model: ModelProfile): ModelProfile =>
    needsRediscovery.has(model.id) && model.reasoningAutoProbe?.status === 'probed'
      ? { ...model, reasoningAutoProbe: undefined }
      : model
  const reject = (id: string, directive: ProviderReasoningDirective) => {
    if (!denied(id, directive)) rejected.set(id, [...rejected.get(id) ?? [], directive])
  }
  let nextRunId = 1

  const emitSafely = (event: ReasoningAutoProbeEvent) => {
    try {
      emit(event)
    } catch {
      return
    }
  }

  const logError = (error: unknown, model?: ModelProfile) => {
    try {
      reportError(`[AI Novel Writer] 自动思考控制探测未完成: ${sanitizeErrorSummary(error, model)}`)
    } catch {
      return
    }
  }

  const ensureTimeoutMarkers = (): Map<string, PersistedProbeTimeoutMarker> => {
    if (persistedTimeouts) return persistedTimeouts
    persistedTimeouts = new Map()
    if (!loadTimeoutMarkers) return persistedTimeouts
    try {
      const raw = loadTimeoutMarkers()
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return persistedTimeouts
      for (const [id, marker] of Object.entries(raw)) {
        if (id.trim() && isPersistedProbeTimeoutMarker(marker)) {
          persistedTimeouts.set(id, marker)
        }
      }
    } catch (error) {
      logError(error)
    }
    return persistedTimeouts
  }

  const flushTimeoutMarkers = () => {
    if (!saveTimeoutMarkers || !persistedTimeouts) return
    try {
      saveTimeoutMarkers(Object.fromEntries(persistedTimeouts))
    } catch (error) {
      logError(error)
    }
  }

  const clearTimeoutMarker = (id: string) => {
    const markers = ensureTimeoutMarkers()
    if (!markers.delete(id)) return
    flushTimeoutMarkers()
  }

  const isFreshTimeoutTimestamp = (timestampMs: number): boolean => {
    const age = clock() - timestampMs
    return age >= -60_000 && age < PERSISTED_TIMEOUT_TTL_MS
  }

  const hasFreshBackoffBackground = (id: string): boolean => {
    const entry = backoff.get(id)
    if (entry?.backgroundSince === undefined) return false
    if (isFreshTimeoutTimestamp(entry.backgroundSince)) return true
    entry.backgroundSince = undefined
    return false
  }

  const recordTimeoutMarker = (model: ModelProfile, fingerprint: ReasoningMappingFingerprint) => {
    if (!saveTimeoutMarkers) return
    try {
      const markers = ensureTimeoutMarkers()
      markers.set(model.id, {
        fingerprint,
        apiKeyHash: hashApiKey(model.apiKey),
        timedOutAt: new Date(clock()).toISOString(),
      })
      flushTimeoutMarkers()
    } catch (error) {
      logError(error, model)
    }
  }

  const hasFreshTimeoutMarker = (model: ModelProfile, fingerprint: ReasoningMappingFingerprint): boolean => {
    const markers = ensureTimeoutMarkers()
    const marker = markers.get(model.id)
    if (!marker) return false
    let matched = false
    try {
      matched = isFreshTimeoutTimestamp(Date.parse(marker.timedOutAt))
        && sameReasoningFingerprint(marker.fingerprint, fingerprint)
        && verifyApiKeyHash(model.apiKey, marker.apiKeyHash)
    } catch (error) {
      logError(error, model)
    }
    if (!matched) {
      markers.delete(model.id)
      flushTimeoutMarkers()
      return false
    }
    return true
  }

  const current = (run: ActiveRun) => active.get(run.model.id) === run && epoch(run.model.id) === run.configEpoch
  const finish = (run: ActiveRun, phase: ReasoningAutoProbePhase, result: ReadinessResult) => {
    const modelId = run.model.id
    if (active.get(modelId) !== run) return
    clearTimeout(run.timer)
    run.numericFallbackActive = false
    run.onNumericFallbackEnded.clear()
    active.delete(modelId)
    run.resolve(result)
    emitSafely({ modelId, phase, runId: run.runId })
    pump()
  }

  const transient = (run: ActiveRun, timedOut = false) => {
    if (!current(run)) return
    const id = run.model.id
    const previous = backoff.get(id)
    const count = previous?.count ?? 0
    const newTimeoutEvidence = timedOut || run.waitExhausted || run.waitUntil !== undefined && performance.now() >= run.waitUntil
    const previousBackgroundSince = previous?.backgroundSince !== undefined && isFreshTimeoutTimestamp(previous.backgroundSince)
      ? previous.backgroundSince
      : undefined
    const backgroundSince = newTimeoutEvidence ? clock() : previousBackgroundSince
    if (newTimeoutEvidence) recordTimeoutMarker(run.model, run.fingerprint)
    backoff.set(id, {
      count: count + 1,
      until: clock() + delays[Math.min(count, delays.length - 1)],
      ...(backgroundSince !== undefined ? { backgroundSince } : {}),
    })
    finish(run, 'settled', { kind: 'uncontrolled', reason: 'retryable' })
  }

  const execute = async (run: ActiveRun) => {
    const { model, controller, fingerprint } = run
    const id = model.id
    const runTimeoutMs = timeoutMs ?? probeDeadlineMs(model) + 10_000
    run.deadlineAt = performance.now() + runTimeoutMs
    run.timer = setTimeout(() => {
      controller.abort()
      transient(run, true)
    }, runTimeoutMs)
    run.timer.unref?.()
    let sawProbeTimeout = false
    try {
      const result = await probe(model, controller.signal, {
        onTimeoutObserved: () => { if (current(run)) sawProbeTimeout = true },
        onRejected: directive => { if (current(run)) reject(id, directive) },
        onProvisionalSuppressed: directive => {
          if (current(run) && !run.suppressedProvisional.some(value => sameProviderDirective(value, directive))) {
            run.suppressedProvisional.push(directive)
          }
        },
        onProvisionalReady: (directive, mapping) => {
          const clean = withoutRejectedEfforts(mapping, rejected.get(id) ?? [])
          if (current(run) && !denied(id, directive) && clean) {
            run.resolve({ kind: 'provisional', directive, mapping: clean })
          }
        },
        onNumericFallbackStateChange: activeFallback => {
          if (!current(run)) return
          run.numericFallbackActive = activeFallback
          if (!activeFallback && !run.resolved) {
            const listeners = [...run.onNumericFallbackEnded]
            run.onNumericFallbackEnded.clear()
            for (const listener of listeners) listener()
          }
        },
      })
      if (!current(run)) return
      const terminalFailureCode = probeTerminalFailureCode(result)
      if (terminalFailureCode) {
        clearTimeoutMarker(id)
        const previous = backoff.get(id)
        const count = previous?.count ?? 0
        backoff.set(id, {
          count: count + 1,
          until: clock() + delays[Math.min(count, delays.length - 1)],
        })
        return finish(run, 'settled', { kind: 'failed', failureCode: terminalFailureCode })
      }
      const timedOutEvidence = result.error !== 'PROBE_CANCELLED'
        && (sawProbeTimeout || result.error === 'PROBE_TIMEOUT')
      const cleanMapping = result.status === 'probed'
        ? withoutRejectedEfforts(result.mapping, rejected.get(id) ?? [])
        : undefined
      if (result.status === 'probed' && !cleanMapping) return transient(run, timedOutEvidence)
      if (result.status !== 'probed' && !isTerminalAutoProbeStatus(result.status)) {
        return transient(run, timedOutEvidence)
      }
      const models = loadModelsForUpdate()
      const index = models.findIndex(item => item.id === id && sameConfig(item, model))
      const updated = index < 0 ? null : applyAutoProbeResultToStoredModel(
        rediscoveryInput(models[index]),
        fingerprint,
        cleanMapping && cleanMapping !== result.mapping ? { ...result, mapping: cleanMapping } : result,
        now,
        needsRediscovery.has(id),
      )
      if (!updated) return finish(run, 'settled', { kind: 'cancelled' })
      models[index] = updated
      saveModels(models)
      needsRediscovery.delete(id)
      backoff.delete(id)
      clearTimeoutMarker(id)
      const effectiveMapping = resolveModelProfileReasoningMapping(updated)
      if (result.status !== 'probed') {
        if (!supportsRejected(id, effectiveMapping)) quarantined.delete(id)
        return finish(run, result.status, { kind: 'uncontrolled', reason: result.status })
      }
      if (!cleanMapping || !withoutRejectedEfforts(effectiveMapping, rejected.get(id) ?? [])) {
        return finish(run, 'probed', { kind: 'uncontrolled', reason: 'quarantined' })
      }
      if (cleanMapping === result.mapping && !supportsRejected(id, effectiveMapping)) {
        rejected.delete(id)
      }
      if (!supportsRejected(id, effectiveMapping)) quarantined.delete(id)
      finish(run, 'probed', { kind: 'verified', mapping: cleanMapping })
    } catch (error) {
      if (current(run)) logError(error, model)
      transient(run, sawProbeTimeout)
    }
  }

  function pump() {
    for (const local of [false, true]) {
      const runs = [...active.values()].filter(run => run.local === local)
      let slots = (local ? 1 : 2) - runs.filter(run => run.timer).length
      for (const run of runs) {
        if (slots <= 0) break
        if (run.timer || !current(run)) continue
        slots--
        void execute(run)
      }
    }
  }

  const cancel = (id: string) => {
    epochs.set(id, epoch(id) + 1)
    backoff.delete(id)
    const run = active.get(id)
    if (!run) return
    run.controller.abort()
    finish(run, 'settled', { kind: 'cancelled' })
  }

  const invalidateConfig = (id: string) => {
    rejected.delete(id)
    quarantined.delete(id)
    needsRediscovery.delete(id)
    clearTimeoutMarker(id)
    cancel(id)
  }

  const start = (model: ModelProfile): ActiveRun | undefined => {
    const modelId = model.id
    const fingerprint = resolveAutoProbeFingerprint(model)
    if (!fingerprint || !isAutoReasoningProbeEligible(rediscoveryInput(model), clock(), needsRediscovery.has(modelId))) return
    const existing = active.get(modelId)
    if (existing) {
      if (current(existing) && sameConfig(existing.model, model) && sameReasoningFingerprint(existing.fingerprint, fingerprint)) return existing
      invalidateConfig(modelId)
    }
    if ((backoff.get(modelId)?.until ?? 0) > clock()) return
    let resolvePromise!: ActiveRun['resolve']
    const firstUsable = new Promise<ReadinessResult>(done => { resolvePromise = done })
    const run: ActiveRun = {
      model: structuredClone(model),
      runId: nextRunId++,
      fingerprint,
      configEpoch: epoch(modelId),
      controller: new AbortController(),
      local: isLocalModelEndpoint(model),
      background: hasFreshBackoffBackground(modelId) || hasFreshTimeoutMarker(model, fingerprint),
      suppressedProvisional: [],
      waitExhausted: false,
      numericFallbackActive: false,
      resolved: false,
      onNumericFallbackEnded: new Set(),
      firstUsable,
      resolve: result => {
        if (run.resolved) return
        run.resolved = true
        resolvePromise(result)
      },
    }
    active.set(modelId, run)
    emitSafely({ modelId, phase: 'running', runId: run.runId })
    pump()
    return run
  }

  const schedule = (id: string) => {
    if (typeof id !== 'string' || !id.trim()) return { started: false }
    try {
      const model = loadModelsForUpdate().find(item => item.id === id)
      const previous = active.get(id)
      const run = model && start(model)
      return { started: !!run && previous !== run }
    } catch (error) {
      logError(error)
      return { started: false }
    }
  }

  const resolveReadiness: ReasoningReadiness['ensureReady'] = async (leased, { signal, waitMs }) => {
    if (signal.aborted) return { kind: 'cancelled' }
    const model = loadModelsForUpdate().find(item => item.id === leased.id)
    if (!model || !sameModelIdentity(model, leased)) return { kind: 'cancelled' }
    if (normalizeApiKey(model.apiKey) !== normalizeApiKey(leased.apiKey)) return { kind: 'uncontrolled', reason: 'credentials-changed' }
    const mapping = resolveModelProfileReasoningMapping(model)
    const record = isMatchingAutoProbeRecord(model) ? model.reasoningAutoProbe : undefined
    const fresh = record && isAutoProbeRecordFresh(record, clock())
    const source = resolveModelProfileReasoningSource(model)
    const policy = resolveReasoningPolicy({ model })
    const blocked = quarantined.has(model.id) && (
      policy.source === 'model-override' && policy.providerDirective !== undefined && denied(model.id, policy.providerDirective)
      || Boolean(mapping) && !withoutRejectedEfforts(mapping, rejected.get(model.id) ?? [])
    )
    if (blocked) {
      start(model)
      return { kind: 'uncontrolled', reason: 'quarantined' }
    }
    if (mapping && (source === 'manual'
      || isMatchingProbedMapping(model) && !quarantined.has(model.id)
      || fresh && !needsRediscovery.has(model.id) && record.status === 'probed'
      || source === 'preset' && hasControlledReasoningPreset(model))) {
      if (needsRediscovery.has(model.id)) start(model)
      return { kind: 'verified', mapping }
    }
    if (!isProbeGenerationModel(model) || !supportsReasoningProbe(model) || !hasRequiredApiKey(model)) return { kind: 'uncontrolled', reason: 'ineligible' }
    if (fresh && record.status !== 'probed') return { kind: 'uncontrolled', reason: record.status }
    const run = start(model)
    if (!run) return { kind: 'uncontrolled', reason: backoff.has(model.id) ? 'backoff' : 'ineligible' }
    if (record?.status === 'non-reasoning') return { kind: 'uncontrolled', reason: record.status }
    if (run.background || source === 'probed' && mapping) {
      return { kind: 'uncontrolled', reason: 'refreshing' }
    }
    const startedAt = performance.now()
    const modelWaitMs = readinessWaitMs(model)
    run.waitUntil ??= startedAt + modelWaitMs
    const waitUntil = run.waitUntil
    const callerDeadline = waitMs < modelWaitMs ? startedAt + waitMs : Infinity
    const remaining = Math.min(waitUntil, callerDeadline) - startedAt
    if (!run.resolved && remaining <= 0) {
      await Promise.resolve()
      if (signal.aborted) return { kind: 'cancelled' }
    }
    return new Promise<ReadinessResult>(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let onFallbackEnded: (() => void) | undefined
      let settled = false
      const done = (result: ReadinessResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (onFallbackEnded) {
          run.onNumericFallbackEnded.delete(onFallbackEnded)
          onFallbackEnded = undefined
        }
        signal.removeEventListener('abort', abort)
        resolve(result)
      }
      const abort = () => done({ kind: 'cancelled' })
      const suppressed = (directive: ProviderReasoningDirective) =>
        run.suppressedProvisional.some(value => sameProviderDirective(value, directive))
      const onTimeout = () => {
        const waitReached = callerDeadline >= waitUntil || performance.now() >= waitUntil
        if (waitReached && current(run) && !run.waitExhausted) recordTimeoutMarker(run.model, run.fingerprint)
        const { directive, mapping: low } = standardLowCandidate(model)
        if (!denied(model.id, directive) && !suppressed(directive)) {
          if (waitReached) run.waitExhausted = true
          done({ kind: 'provisional', directive, mapping: low })
          return
        }
        if (current(run) && run.numericFallbackActive && !run.resolved && !run.waitExhausted) {
          const graceUntil = Math.min(waitUntil + readinessGraceMs(model), run.deadlineAt ?? Infinity, callerDeadline)
          const extension = graceUntil - performance.now()
          if (extension > 0) {
            onFallbackEnded = () => {
              if (waitReached || performance.now() >= waitUntil) run.waitExhausted = true
              done({ kind: 'uncontrolled', reason: 'wait-timeout' })
            }
            run.onNumericFallbackEnded.add(onFallbackEnded)
            timer = setTimeout(onFallbackEnded, extension)
            return
          }
        }
        if (waitReached) run.waitExhausted = true
        done({ kind: 'uncontrolled', reason: 'wait-timeout' })
      }
      if (!run.resolved) {
        if (remaining > 0) timer = setTimeout(onTimeout, remaining)
        else onTimeout()
      }
      if (settled) return
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      void run.firstUsable.then(result => {
        if (result.kind === 'provisional' && denied(model.id, result.directive)) {
          return done({ kind: 'uncontrolled', reason: 'quarantined' })
        }
        if (result.kind === 'verified') {
          const clean = withoutRejectedEfforts(result.mapping, rejected.get(model.id) ?? [])
          if (!clean) return done({ kind: 'uncontrolled', reason: 'quarantined' })
          if (epoch(model.id) !== run.configEpoch) return done({ kind: 'cancelled' })
          return done(clean === result.mapping ? result : { kind: 'verified', mapping: clean })
        }
        if (epoch(model.id) !== run.configEpoch) return done({ kind: 'cancelled' })
        if (result.kind === 'provisional' && suppressed(result.directive)) {
          return done({ kind: 'uncontrolled', reason: 'wait-timeout' })
        }
        done(result)
      })
    })
  }

  const ensureReady: ReasoningReadiness['ensureReady'] = async (leased, options) => {
    const result = await resolveReadiness(leased, options)
    if (result.kind === 'cancelled' || result.kind === 'failed') return result
    if (result.kind === 'uncontrolled' && result.reason === 'credentials-changed') return result
    const directives = rejected.get(leased.id)
    if (!directives?.length) return result
    const copy = { ...result }
    readinessRejected.set(copy, Object.freeze([...directives]))
    return copy
  }

  const invalidate = (id: string, fingerprint: ReasoningMappingFingerprint, apiKey: string, directive?: ProviderReasoningDirective) => {
    try {
      const models = loadModelsForUpdate()
      const index = models.findIndex(item => item.id === id)
      const model = models[index]
      if (!model || normalizeApiKey(model.apiKey) !== normalizeApiKey(apiKey)) return
      const currentFp = resolveAutoProbeFingerprint(model)
      if (!currentFp || !sameReasoningFingerprint(currentFp, fingerprint)) return
      if (!directive && model.reasoningAutoProbe?.status !== 'non-reasoning') return
      if (directive) {
        if (quarantined.has(id) && denied(id, directive)) return
        clearTimeoutMarker(id)
        cancel(id)
        quarantined.add(id)
        needsRediscovery.add(id)
        reject(id, directive)
      }
      const record = model.reasoningAutoProbe
      if (record) {
        const remaining = directive && record.status === 'probed' && isMatchingAutoProbeRecord(model)
          ? withoutRejectedEfforts(record.mapping, rejected.get(id) ?? [])
          : undefined
        models[index] = {
          ...model,
          reasoningAutoProbe: record.status === 'probed' && remaining
            ? { ...record, mapping: remaining }
            : undefined,
        }
        saveModels(models)
      }
      schedule(id)
    } catch (error) {
      logError(error)
    }
  }

  const matchesStoredModel = (model: ModelProfile, onError: boolean): boolean => {
    try {
      const stored = loadModelsForUpdate().find(item => item.id === model.id)
      return Boolean(stored && sameConfig(stored, model))
    } catch (error) {
      logError(error, model)
      return onError
    }
  }

  return {
    schedule, cancel, invalidateConfig, ensureReady, invalidateNegativeCache: invalidate,
    quarantineDirective: (id, fingerprint, directive, apiKey) => invalidate(id, fingerprint, apiKey, directive),
    rejectedDirectives: model => {
      const list = rejected.get(model.id)
      if (!list?.length) return []
      return matchesStoredModel(model, true) ? [...list] : []
    },
    cancelAll: () => { for (const id of [...active.keys()].reverse()) cancel(id) },
    connectionSucceeded: model => {
      if (!backoff.has(model.id) && !ensureTimeoutMarkers().has(model.id)) return
      if (matchesStoredModel(model, false)) {
        backoff.delete(model.id)
        clearTimeoutMarker(model.id)
      }
    },
  }
}
