import { describe, expect, it } from 'vitest'
import type { ModelProfile } from '../ipc-channels'
import { applyModelProfileSelection } from '../model-profile-draft'
import { normalizeModelProfiles } from '../../../electron/utils/model-profiles'
import {
  applyAutoProbeResultToStoredModel,
  isAutoProbeRecordFresh,
  isAutoProbeControlledCoverage,
  isAutoProbeCoverageComplete,
  isAutoReasoningProbeEligible,
  isMatchingAutoProbeRecord,
  resolveAutoProbeFingerprint,
} from '../reasoning-auto-probe'
import {
  isReasoningAutoProbeRecord,
  type ReasoningAutoProbeRecord,
  type ReasoningMappingProvenance,
  type ReasoningProbeResult,
  type VerifiedReasoningMapping,
} from '../reasoning-types'

function customModel(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'm1',
    name: 'Custom Flash',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'acme/flash-v1',
    apiKey: 'test-key-value-placeholder',
    baseUrl: 'https://example.com/v1',
    temperature: 0.7,
    maxTokens: 4096,
    purposes: ['generation'],
    ...overrides,
  }
}

const VALID_LOW_MAPPING: VerifiedReasoningMapping = {
  adapter: 'openai-reasoning-effort',
  supportedEfforts: ['low'],
  providerValues: { low: 'low' },
}

function probedProvenance(model: ModelProfile, probedAt = '2026-12-19T00:00:00.000Z'): ReasoningMappingProvenance {
  const probedFor = resolveAutoProbeFingerprint(model)!
  return {
    source: 'probed',
    probedFor,
    probedAt,
  }
}

function autoProbeRecord(
  model: ModelProfile,
  status: Exclude<ReasoningAutoProbeRecord['status'], 'probed'> = 'uncontrollable',
  probedAt = '2026-12-19T00:00:00.000Z',
): ReasoningAutoProbeRecord {
  return {
    status,
    probedFor: resolveAutoProbeFingerprint(model)!,
    probedAt,
  }
}

describe('isReasoningAutoProbeRecord', () => {
  it('accepts valid terminal records with exact keys', () => {
    const model = customModel()
    for (const status of ['non-reasoning', 'uncontrollable', 'unobservable'] as const) {
      expect(isReasoningAutoProbeRecord(autoProbeRecord(model, status))).toBe(true)
    }
  })

  it('rejects probed status, extra keys, malformed timestamps, and invalid fingerprints', () => {
    const model = customModel()
    const valid = autoProbeRecord(model)
    expect(isReasoningAutoProbeRecord({ ...valid, status: 'probed' })).toBe(false)
    expect(isReasoningAutoProbeRecord({ ...valid, status: 'error' })).toBe(false)
    expect(isReasoningAutoProbeRecord({ ...valid, extra: true })).toBe(false)
    expect(isReasoningAutoProbeRecord({ ...valid, probedAt: 'not-a-date' })).toBe(false)
    expect(isReasoningAutoProbeRecord({ ...valid, probedFor: { ...valid.probedFor, requestUrl: 'https://example.com/v1' } })).toBe(false)
    expect(isReasoningAutoProbeRecord({ ...valid, probedFor: { ...valid.probedFor, extra: 'x' } })).toBe(false)
    expect(isReasoningAutoProbeRecord(null)).toBe(false)
  })
})

describe('isAutoReasoningProbeEligible', () => {
  it('accepts legacy unprobed OpenAI-compatible generation models and local keyless endpoints', () => {
    expect(isAutoReasoningProbeEligible(customModel())).toBe(true)
    expect(isAutoReasoningProbeEligible(customModel({
      provider: 'ollama',
      apiKey: '',
      baseUrl: 'http://127.0.0.1:11434/v1',
    }))).toBe(true)
    expect(isAutoReasoningProbeEligible(customModel({
      provider: 'lmstudio',
      apiKey: '',
      baseUrl: 'http://localhost:1234/v1',
    }))).toBe(true)
  })

  it('excludes non-generation, mixed-purpose, non-openai, novelai, keyless remote, and preset models', () => {
    expect(isAutoReasoningProbeEligible(customModel({ purposes: ['embedding'] }))).toBe(false)
    expect(isAutoReasoningProbeEligible(customModel({ purposes: ['rerank'] }))).toBe(false)
    expect(isAutoReasoningProbeEligible(customModel({ purposes: ['generation', 'embedding'] }))).toBe(false)
    expect(isAutoReasoningProbeEligible(customModel({ purposes: ['generation', 'rerank'] }))).toBe(false)
    expect(isAutoReasoningProbeEligible(customModel({ purposes: ['summary'] }))).toBe(false)
    expect(isAutoReasoningProbeEligible(customModel({ protocol: 'anthropic' }))).toBe(false)
    expect(isAutoReasoningProbeEligible(customModel({ provider: 'novelai' }))).toBe(false)
    expect(isAutoReasoningProbeEligible(customModel({ apiKey: '' }))).toBe(false)
    expect(isAutoReasoningProbeEligible(customModel({ baseUrl: 'not-a-url' }))).toBe(false)
    expect(isAutoReasoningProbeEligible(customModel({
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      modelName: 'deepseek-v4-flash',
    }))).toBe(false)
  })

  it('protects manual mappings and malformed provenance but retries legacy negatives', () => {
    const base = customModel()
    expect(isAutoReasoningProbeEligible({ ...base, reasoningMapping: VALID_LOW_MAPPING })).toBe(false)
    expect(isAutoReasoningProbeEligible({
      ...base,
      reasoningMappingProvenance: { source: 'broken' } as unknown as ReasoningMappingProvenance,
    })).toBe(false)
    expect(isAutoReasoningProbeEligible({
      ...base,
      reasoningAutoProbe: autoProbeRecord(base, 'uncontrollable'),
    })).toBe(true)
  })

  it('allows probing again when auto-probe record is malformed or stale', () => {
    const base = customModel()
    const stale = autoProbeRecord(customModel({ modelName: 'acme/old-model' }), 'uncontrollable')
    expect(isMatchingAutoProbeRecord({ ...base, reasoningAutoProbe: stale })).toBe(false)
    expect(isAutoReasoningProbeEligible({ ...base, reasoningAutoProbe: stale })).toBe(true)
    expect(isAutoReasoningProbeEligible({
      ...base,
      reasoningAutoProbe: { bad: true } as unknown as ReasoningAutoProbeRecord,
    })).toBe(true)
  })
})

describe('applyAutoProbeResultToStoredModel', () => {
  it('writes v2 evidence separately when fingerprint still matches', () => {
    const model = customModel({
      reasoningAutoProbe: autoProbeRecord(customModel({ modelName: 'acme/old-model' })),
    })
    const fp = resolveAutoProbeFingerprint(model)!
    const provenance = probedProvenance(model)
    const result: ReasoningProbeResult = {
      status: 'probed',
      attempts: [],
      mapping: VALID_LOW_MAPPING,
      provenance,
    }
    const updated = applyAutoProbeResultToStoredModel(model, fp, result)
    expect(updated).not.toBeNull()
    expect(updated?.reasoningMapping).toBeUndefined()
    expect(updated?.reasoningMappingProvenance).toBeUndefined()
    expect(updated?.reasoningAutoProbe).toMatchObject({ version: 2, status: 'probed', mapping: VALID_LOW_MAPPING, probedFor: fp })
  })

  it('writes terminal status record with injected clock and leaves mapping empty', () => {
    const model = customModel()
    const fp = resolveAutoProbeFingerprint(model)!
    const updated = applyAutoProbeResultToStoredModel(
      model,
      fp,
      { status: 'unobservable', attempts: [] },
      () => '2026-12-19T12:00:00.000Z',
    )
    expect(updated?.reasoningMapping).toBeUndefined()
    expect(updated?.reasoningAutoProbe).toEqual({
      version: 2,
      status: 'unobservable',
      probedFor: fp,
      probedAt: '2026-12-19T12:00:00.000Z',
    })
  })

  it('returns null for non-terminal statuses, changed fingerprint, or ineligible stored model', () => {
    const model = customModel()
    const fp = resolveAutoProbeFingerprint(model)!
    expect(applyAutoProbeResultToStoredModel(model, fp, { status: 'error', attempts: [] })).toBeNull()
    expect(applyAutoProbeResultToStoredModel(model, fp, { status: 'inconclusive', attempts: [] })).toBeNull()
    expect(applyAutoProbeResultToStoredModel(model, fp, { status: 'unsupported-protocol', attempts: [] })).toBeNull()
    expect(applyAutoProbeResultToStoredModel(
      customModel({ modelName: 'acme/other' }),
      fp,
      { status: 'non-reasoning', attempts: [] },
    )).toBeNull()
    expect(applyAutoProbeResultToStoredModel(
      customModel({ reasoningMapping: VALID_LOW_MAPPING }),
      fp,
      { status: 'non-reasoning', attempts: [] },
    )).toBeNull()
    expect(applyAutoProbeResultToStoredModel(model, fp, {
      status: 'probed',
      attempts: [],
      mapping: VALID_LOW_MAPPING,
      provenance: probedProvenance(customModel({ modelName: 'acme/other' })),
    })).toBeNull()
  })
})

describe('applyModelProfileSelection identity change', () => {
  it('clears reasoningAutoProbe when model identity changes even without a mapping', () => {
    const base = customModel()
    const withRecord: ModelProfile = {
      ...base,
      reasoningAutoProbe: autoProbeRecord(base, 'non-reasoning'),
    }
    const changed = applyModelProfileSelection(withRecord, { modelName: 'acme/flash-v2' })
    expect(changed.reasoningAutoProbe).toBeUndefined()
  })
})

describe('isAutoProbeCoverageComplete and normalizeModelProfiles', () => {
  it('checks all four default-strategy stages for full vs controlled coverage without model-override inflation', () => {
    const lowOnly = customModel({
      reasoningMapping: VALID_LOW_MAPPING,
      reasoningMappingProvenance: probedProvenance(customModel()),
    })
    expect(isAutoProbeCoverageComplete(lowOnly)).toBe(false)
    expect(isAutoProbeControlledCoverage(lowOnly)).toBe(true)

    const lowOnlyWithOverride = customModel({
      reasoningOverride: 'low',
      reasoningMapping: VALID_LOW_MAPPING,
      reasoningMappingProvenance: probedProvenance(customModel()),
    })
    expect(isAutoProbeCoverageComplete(lowOnlyWithOverride)).toBe(false)
    expect(isAutoProbeControlledCoverage(lowOnlyWithOverride)).toBe(true)

    const highOnly = customModel({
      reasoningMapping: {
        adapter: 'openai-reasoning-effort',
        supportedEfforts: ['high'],
        providerValues: { high: 'high' },
      },
      reasoningMappingProvenance: probedProvenance(customModel()),
    })
    expect(isAutoProbeCoverageComplete(highOnly)).toBe(false)
    expect(isAutoProbeControlledCoverage(highOnly)).toBe(false)

    const fullEfforts = ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const
    const full = customModel({
      reasoningMapping: {
        adapter: 'openai-reasoning-effort',
        supportedEfforts: [...fullEfforts],
        providerValues: Object.fromEntries(fullEfforts.map(effort => [effort, effort === 'off' ? 'none' : effort])),
      },
      reasoningMappingProvenance: probedProvenance(customModel()),
    })
    expect(isAutoProbeCoverageComplete(full)).toBe(true)
    expect(isAutoProbeControlledCoverage(full)).toBe(true)
  })

  it('strips mismatched reasoningAutoProbe records in normalizeModelProfiles while keeping matching ones', () => {
    const current = customModel()
    const stale = autoProbeRecord(customModel({ modelName: 'acme/old-model' }), 'uncontrollable')
    const matching = autoProbeRecord(current, 'non-reasoning')
    const normalized = normalizeModelProfiles([
      { ...current, reasoningAutoProbe: stale },
      { ...current, id: 'm2', reasoningAutoProbe: matching },
    ])
    expect(normalized[0].reasoningAutoProbe).toBeUndefined()
    expect(normalized[1].reasoningAutoProbe).toEqual(matching)
  })
})

describe('v2 discovery cache', () => {
  const model = customModel()
  const record = autoProbeRecord(model)
  const positive = { ...record, version: 2, status: 'probed', mapping: VALID_LOW_MAPPING } as const
  const start = Date.parse(record.probedAt)
  it.each([['probed', 30], ['non-reasoning', 7], ['unobservable', 1], ['uncontrollable', 1]] as const)(
    'expires %s at exactly %i days', (status, days) => {
      const evidence = status === 'probed' ? positive : { ...autoProbeRecord(model, status), version: 2 as const }
      const expiry = start + days * 86_400_000
      const profile = { ...model, reasoningAutoProbe: evidence }
      expect(isAutoProbeRecordFresh(evidence, expiry - 1)).toBe(true)
      expect(isAutoReasoningProbeEligible(profile, expiry - 1)).toBe(false)
      expect(isAutoProbeRecordFresh(evidence, expiry)).toBe(false)
      expect(isAutoReasoningProbeEligible(profile, expiry)).toBe(true)
      expect(isAutoProbeRecordFresh(record, start)).toBe(false)
    },
  )

  it('keeps matching positives and drops invalid protocol, shape, version and identity', () => {
    expect(normalizeModelProfiles([{ ...model, reasoningAutoProbe: positive }])[0].reasoningAutoProbe).toEqual(positive)
    for (const invalid of [
      { ...positive, version: 1 }, { ...positive, extra: true }, { ...positive, mapping: {} },
      { ...positive, probedFor: { ...positive.probedFor, protocol: 'gemini' } },
      { ...positive, status: 'unobservable' },
    ]) {
      expect(isReasoningAutoProbeRecord(invalid)).toBe(false)
      expect(normalizeModelProfiles([{ ...model, reasoningAutoProbe: invalid as ReasoningAutoProbeRecord }])[0].reasoningAutoProbe).toBeUndefined()
    }
    expect(normalizeModelProfiles([{ ...model, modelName: 'other', reasoningAutoProbe: positive }])[0].reasoningAutoProbe).toBeUndefined()
  })

  it('does not turn learned reasoning into a preset capability on profile selection', () => {
    const selected = applyModelProfileSelection({ ...model, reasoningAutoProbe: positive }, { modelName: model.modelName }, {})
    expect(selected.capabilitySources?.reasoning).not.toBe('preset')
    expect(selected.reasoningAutoProbe).toEqual(positive)
    expect(normalizeModelProfiles([{ ...model, purposes: ['embedding'], reasoningAutoProbe: positive }])[0].reasoningAutoProbe).toBeUndefined()
  })

  it('normalizes native streaming URLs without secrets and distinguishes models', () => {
    const native = customModel({ protocol: 'gemini', baseUrl: 'https://user:pass@relay.example.test/v1beta/models/?key=secret#fragment' })
    const fp = resolveAutoProbeFingerprint(native)!
    expect(fp.requestUrl).toMatch(/^sha256:[a-f0-9]{64}$/u)
    expect(fp).toEqual(resolveAutoProbeFingerprint({ ...native, baseUrl: 'https://relay.example.test' }))
    expect(fp.requestUrl).not.toBe(resolveAutoProbeFingerprint({ ...native, modelName: 'other' })?.requestUrl)
    expect(isAutoReasoningProbeEligible(native)).toBe(true)
  })

  it('probes a catalog entry without controlled automatic coverage', () => {
    const preset = customModel({ provider: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1', modelName: 'Qwen/Qwen3.8-27B' })
    expect(isAutoProbeControlledCoverage(preset)).toBe(false)
    expect(isAutoReasoningProbeEligible(preset)).toBe(true)
  })

  it('skips matching legacy positives but retries a stale fingerprint', () => {
    const legacy = { ...model, reasoningMapping: VALID_LOW_MAPPING, reasoningMappingProvenance: probedProvenance(model) }
    expect(isAutoReasoningProbeEligible(legacy)).toBe(false)
    expect(isAutoReasoningProbeEligible({ ...legacy, modelName: 'other' })).toBe(true)
  })
})
