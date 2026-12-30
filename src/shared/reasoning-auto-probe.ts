import type { ModelProfile } from './ipc-channels'
import { isGenerationModel } from './model-stage-routing'
import { resolveReasoningRequestFingerprint } from './openai-compatible-endpoint'
import {
  hasRequiredApiKey,
  isMatchingProbedMapping,
  resolveModelProfileReasoningMapping,
  resolveModelProfileReasoningSource,
} from './provider-presets'
import { resolveReasoningPolicy } from './reasoning-policy'
import {
  isReasoningAutoProbeRecord,
  isReasoningMapping,
  isReasoningMappingProvenance,
  reasoningMappingFitsProtocol,
  type ReasoningAutoProbeRecord,
  type ReasoningAutoProbeTerminalStatus,
  type ReasoningMappingFingerprint,
  type ReasoningProbeResult,
} from './reasoning-types'

const AUTO_PROBE_COVERAGE_STAGES = ['drafting', 'planning', 'review', 'extraction'] as const

export function sameReasoningFingerprint(a: ReasoningMappingFingerprint, b: ReasoningMappingFingerprint): boolean {
  return a.protocol === b.protocol
    && a.requestUrl === b.requestUrl
    && a.modelName === b.modelName
}

export function isTerminalAutoProbeStatus(status: ReasoningProbeResult['status']): status is ReasoningAutoProbeTerminalStatus {
  return status === 'non-reasoning' || status === 'uncontrollable' || status === 'unobservable'
}

function presetOnly(model: ModelProfile): ModelProfile {
  return {
    ...model,
    reasoningAutoProbe: undefined,
    reasoningMapping: undefined,
    reasoningMappingProvenance: undefined,
  }
}

export function hasPresetReasoningMapping(model: ModelProfile): boolean {
  return resolveModelProfileReasoningMapping(presetOnly(model)) !== undefined
}

export function isAutoProbeControlledCoverage(model: ModelProfile): boolean {
  const automaticModel: ModelProfile = { ...model, reasoningOverride: 'auto' }
  return AUTO_PROBE_COVERAGE_STAGES.every(
    stage => resolveReasoningPolicy({ model: automaticModel, creativeStrategy: 'auto', stage }).status !== 'unsupported',
  )
}

export function hasControlledReasoningPreset(model: ModelProfile): boolean {
  return isAutoProbeControlledCoverage(presetOnly(model))
}

export function isAutoProbeCoverageComplete(model: ModelProfile): boolean {
  const automaticModel: ModelProfile = { ...model, reasoningOverride: 'auto' }
  return AUTO_PROBE_COVERAGE_STAGES.every(
    stage => resolveReasoningPolicy({ model: automaticModel, creativeStrategy: 'auto', stage }).status === 'mapped',
  )
}

export function resolveAutoProbeFingerprint(model: ModelProfile): ReasoningMappingFingerprint | null {
  if (typeof model.protocol !== 'string' || model.protocol.trim().length === 0) return null
  if (typeof model.modelName !== 'string' || model.modelName.trim().length === 0) return null
  const requestUrl = resolveReasoningRequestFingerprint(model)
  if (requestUrl === null) return null
  return {
    protocol: model.protocol,
    requestUrl,
    modelName: model.modelName.trim(),
  }
}

export function isProbeGenerationModel(model: ModelProfile): boolean {
  return isGenerationModel(model) && !model.purposes.includes('embedding') && !model.purposes.includes('rerank')
}

export function isMatchingAutoProbeRecord(profile: ModelProfile): boolean {
  if (!supportsReasoningProbe(profile)) return false
  if (!isReasoningAutoProbeRecord(profile.reasoningAutoProbe)) return false
  const fingerprint = resolveAutoProbeFingerprint(profile)
  if (fingerprint === null) return false
  return sameReasoningFingerprint(profile.reasoningAutoProbe.probedFor, fingerprint)
}

const DAY_MS = 86_400_000
const AUTO_PROBE_TTL_MS = {
  probed: 30 * DAY_MS,
  'non-reasoning': 7 * DAY_MS,
  uncontrollable: DAY_MS,
  unobservable: DAY_MS,
}

export function isAutoProbeRecordFresh(record: ReasoningAutoProbeRecord, nowMs = Date.now()): boolean {
  if (record.version !== 2) return false
  const age = nowMs - Date.parse(record.probedAt)
  return age >= 0 && age < AUTO_PROBE_TTL_MS[record.status]
}

export function supportsReasoningProbe(model: ModelProfile): boolean {
  return (model.protocol === 'openai' || model.protocol === 'gemini') && model.provider !== 'novelai'
}

export function isAutoReasoningProbeEligible(model: ModelProfile, nowMs = Date.now(), rediscover = false): boolean {
  if (!isProbeGenerationModel(model)) return false
  if (!supportsReasoningProbe(model)) return false
  if (!hasRequiredApiKey(model)) return false
  if (resolveAutoProbeFingerprint(model) === null) return false
  const provenance = model.reasoningMappingProvenance
  if (provenance !== undefined && !isReasoningMappingProvenance(provenance)) return false
  if (!rediscover && model.reasoningMapping !== undefined && (provenance?.source !== 'probed' || isMatchingProbedMapping(model))) return false
  const policy = resolveReasoningPolicy({ model })
  if (policy.source === 'model-override') {
    if (policy.requested !== 'off' && policy.requested !== 'low') return false
    if (!rediscover && policy.providerDirective && resolveModelProfileReasoningSource(model) === 'preset') return false
  }
  if (model.reasoningAutoProbe && isMatchingAutoProbeRecord(model) && isAutoProbeRecordFresh(model.reasoningAutoProbe, nowMs)) return false
  return rediscover || !hasControlledReasoningPreset(model)
}

export function applyAutoProbeResultToStoredModel(
  stored: ModelProfile,
  expectedFingerprint: ReasoningMappingFingerprint,
  result: ReasoningProbeResult,
  now: () => string = () => new Date().toISOString(),
  rediscover = false,
): ModelProfile | null {
  const probedAt = now()
  if (!isAutoReasoningProbeEligible(stored, Date.parse(probedAt), rediscover)) return null
  const currentFingerprint = resolveAutoProbeFingerprint(stored)
  if (currentFingerprint === null || !sameReasoningFingerprint(currentFingerprint, expectedFingerprint)) return null

  if (result.status === 'probed') {
    if (
      result.mapping === undefined
      || !isReasoningMapping(result.mapping)
      || !reasoningMappingFitsProtocol(stored.protocol, result.mapping)
      || result.provenance === undefined
      || !isReasoningMappingProvenance(result.provenance)
      || result.provenance.source !== 'probed'
      || !sameReasoningFingerprint(result.provenance.probedFor, expectedFingerprint)
    ) {
      return null
    }
    return {
      ...stored,
      reasoningAutoProbe: {
        version: 2,
        status: 'probed',
        mapping: result.mapping,
        probedFor: currentFingerprint,
        probedAt,
      },
    }
  }

  if (isTerminalAutoProbeStatus(result.status)) {
    return {
      ...stored,
      reasoningAutoProbe: {
        version: 2,
        status: result.status,
        probedFor: currentFingerprint,
        probedAt,
      },
    }
  }

  return null
}
