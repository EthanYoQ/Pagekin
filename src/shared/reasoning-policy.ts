import type { ModelProfile } from './ipc-channels'
import { resolveModelProfileReasoningMapping, resolveModelProfileReasoningSource } from './provider-presets'
import type {
  CreativeStrategy,
  EffectiveReasoningEffort,
  GenerationReasoningStage,
  ProviderReasoningDirective,
  ReasoningEffort,
  ReasoningPolicyResolution,
  VerifiedReasoningMapping,
} from './reasoning-types'
import {
  CREATIVE_STRATEGIES,
  effectiveReasoningAdapter,
  isGeminiThinkingLevel,
  REASONING_EFFORTS,
} from './reasoning-types'

const STAGE_REQUESTS: Readonly<Record<CreativeStrategy, Readonly<Record<GenerationReasoningStage, ReasoningEffort>>>> = {
  auto: { drafting: 'low', planning: 'medium', review: 'high', general: 'low', extraction: 'off' },
  'fluent-drafting': { drafting: 'off', planning: 'low', review: 'low', general: 'low', extraction: 'off' },
  'consistency-first': { drafting: 'low', planning: 'high', review: 'high', general: 'medium', extraction: 'off' },
  'deep-planning': { drafting: 'low', planning: 'max', review: 'high', general: 'medium', extraction: 'off' },
}

const EFFORT_RANK: Readonly<Record<ReasoningEffort, number>> = {
  off: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
}

function providerDirective(
  mapping: VerifiedReasoningMapping,
  effective: EffectiveReasoningEffort,
): ProviderReasoningDirective | undefined {
  const value = mapping.providerValues[effective]
  const adapter = effectiveReasoningAdapter(mapping, effective)
  if (adapter === 'siliconflow-v4-thinking') {
    return (effective === 'high' || effective === 'max') && value === effective
      ? { adapter, reasoningEffort: effective }
      : undefined
  }
  if (adapter === 'openai-reasoning-effort') {
    return typeof value === 'string' && value.trim().length > 0
      ? { adapter, reasoningEffort: value }
      : undefined
  }
  if (adapter === 'deepseek-v4-thinking') {
    if (effective === 'off' && value === 'disabled') {
      return { adapter, thinking: 'disabled' }
    }
    if (effective !== 'off' && value === 'enabled') return { adapter, thinking: 'enabled' }
    return effective !== 'off' && (value === 'low' || value === 'high' || value === 'max')
      ? {
          adapter,
          thinking: 'enabled',
          reasoningEffort: value,
        }
      : undefined
  }
  if (adapter === 'gemini-thinking-level') {
    return isGeminiThinkingLevel(value) ? { adapter, thinkingLevel: value } : undefined
  }
  return typeof value === 'number'
    ? { adapter, thinkingBudget: value }
    : undefined
}

function closestEffectiveEffort(
  requested: ReasoningEffort,
  mapping: VerifiedReasoningMapping,
  stage?: GenerationReasoningStage,
): { effective: EffectiveReasoningEffort; status: 'mapped' | 'capped' | 'forced' } | null {
  const documentedAlias = mapping.requestAliases?.[requested]
  if (documentedAlias && mapping.supportedEfforts.includes(documentedAlias)
    && (stage !== 'extraction' || EFFORT_RANK[documentedAlias] <= EFFORT_RANK.low)) {
    return { effective: documentedAlias, status: 'mapped' }
  }
  if (mapping.supportedEfforts.includes(requested)) {
    return { effective: requested, status: 'mapped' }
  }
  const supported = [...mapping.supportedEfforts]
    .sort((left, right) => EFFORT_RANK[left] - EFFORT_RANK[right])
  if (supported.length === 0) return null
  if (requested === 'off') {
    return (stage === 'extraction' || effectiveReasoningAdapter(mapping, supported[0]) === 'gemini-thinking-level')
      && EFFORT_RANK[supported[0]] <= EFFORT_RANK.low
      ? { effective: supported[0], status: 'forced' }
      : null
  }

  const lowerOrEqual = supported.filter(effort => EFFORT_RANK[effort] <= EFFORT_RANK[requested])
  return lowerOrEqual.length > 0
    ? { effective: lowerOrEqual.at(-1)!, status: 'capped' }
    : null
}

export const REJECTED_REASONING_DIRECTIVES = Symbol('rejected-reasoning-directives')

export function sameProviderDirective(a: ProviderReasoningDirective, b: ProviderReasoningDirective): boolean {
  if (a.adapter !== b.adapter) return false
  switch (a.adapter) {
    case 'openai-reasoning-effort':
    case 'siliconflow-v4-thinking':
      return a.reasoningEffort === (b as typeof a).reasoningEffort
    case 'openai-thinking-budget':
    case 'gemini-thinking-budget':
      return a.thinkingBudget === (b as typeof a).thinkingBudget
    case 'gemini-thinking-level':
      return a.thinkingLevel === (b as typeof a).thinkingLevel
    case 'deepseek-v4-thinking': {
      const other = b as Extract<ProviderReasoningDirective, { adapter: 'deepseek-v4-thinking' }>
      return a.thinking === other.thinking
        && (a.thinking === 'disabled' || other.thinking === 'disabled' || a.reasoningEffort === other.reasoningEffort)
    }
  }
}

function resolveReasoningPolicyCore(input: {
  model: ModelProfile
  creativeStrategy?: CreativeStrategy
  stage?: GenerationReasoningStage
}): ReasoningPolicyResolution {
  const strategy = CREATIVE_STRATEGIES.includes(input.creativeStrategy as CreativeStrategy)
    ? input.creativeStrategy as CreativeStrategy
    : 'auto'
  const persistedOverride = input.model.reasoningOverride
  const override = persistedOverride === 'auto'
    || REASONING_EFFORTS.includes(persistedOverride as ReasoningEffort)
    ? persistedOverride ?? 'auto'
    : 'auto'
  const source = override === 'auto' ? 'project-strategy' : 'model-override'
  const requested = override === 'auto'
    ? STAGE_REQUESTS[strategy][input.stage ?? 'general']
    : override
  const mappingSource = resolveModelProfileReasoningSource(input.model)
  const mapping = resolveModelProfileReasoningMapping(input.model)
  if (!mapping || mappingSource === 'none') return { requested, effective: null, status: 'unsupported', source }
  if (mappingSource === 'preset' && input.model.modelName.trim() === 'Qwen/Qwen3.8-27B'
    && (source !== 'model-override' || requested !== 'medium' && requested !== 'off')) {
    return { requested, effective: null, status: 'unsupported', source }
  }
  if (mappingSource === 'preset' && mapping.adapter === 'siliconflow-v4-thinking') {
    if (input.stage === 'extraction' && requested === 'off') {
      return { requested, effective: 'off', status: 'mapped', source, providerDirective: { adapter: mapping.adapter, reasoningEffort: 'off' } }
    }
    if (source !== 'model-override' || requested !== 'high' && requested !== 'max') {
      return { requested, effective: null, status: 'unsupported', source }
    }
  }
  if (mappingSource === 'probed' && source === 'model-override' && requested !== 'off') {
    const maxSupportedRank = Math.max(...mapping.supportedEfforts.map(effort => EFFORT_RANK[effort]))
    if (EFFORT_RANK[requested] > maxSupportedRank) {
      return { requested, effective: null, status: 'unsupported', source }
    }
  }

  const resolved = closestEffectiveEffort(requested, mapping, input.stage)
  if (!resolved) return { requested, effective: null, status: 'unsupported', source }
  const directive = providerDirective(mapping, resolved.effective)
  if (!directive) return { requested, effective: null, status: 'unsupported', source }
  return {
    requested,
    effective: resolved.effective,
    status: resolved.status,
    source,
    providerDirective: directive,
  }
}

export function resolveReasoningPolicy(input: {
  model: ModelProfile & { [REJECTED_REASONING_DIRECTIVES]?: readonly ProviderReasoningDirective[] }
  creativeStrategy?: CreativeStrategy
  stage?: GenerationReasoningStage
}): ReasoningPolicyResolution {
  const result = resolveReasoningPolicyCore(input)
  const directive = result.providerDirective
  if (!directive) return result
  const rejected = input.model[REJECTED_REASONING_DIRECTIVES]
  if (!rejected?.some(item => sameProviderDirective(item, directive))) return result
  return {
    requested: result.requested,
    effective: null,
    status: 'unsupported',
    source: result.source,
  }
}
