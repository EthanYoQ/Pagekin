import type { ModelProfile } from '../../src/shared/ipc-channels'
import { isGenerationModel } from '../../src/shared/model-stage-routing'
import {
  isMatchingProbedMapping,
  resolveModelProfileReasoningMapping,
  resolveModelProfileReasoningSource,
} from '../../src/shared/provider-presets'
import { isAutoProbeRecordFresh, isMatchingAutoProbeRecord } from '../../src/shared/reasoning-auto-probe'
import { resolveReasoningPolicy, sameProviderDirective } from '../../src/shared/reasoning-policy'
import {
  effectiveReasoningAdapter,
  type CreativeStrategy,
  type EffectiveReasoningEffort,
  type GenerationReasoningStage,
  type ProviderReasoningDirective,
  type VerifiedReasoningMapping,
} from '../../src/shared/reasoning-types'
import { resolveGenerationCapabilityConstraints, resolveGenerationParameters } from '../llm/generation-parameter-policy'
import type { DurableGenerationRun } from '../repositories/generation-run-repository'
import { recordedModelName, type SafeGenerationModelReceipt } from './generation-source-binding'
import { readMainGenerationPolicy } from './main-generation-plan'
import { createModelExecutionLeaseReceipt, ModelExecutionLeaseError } from './model-execution-lease'

export type ImportModelTransition =
  | { kind: 'unchanged' }
  | { kind: 'previous-model-removed' }
  | { kind: 'switched-model'; previousModelId: string; nextModelId: string }
  | { kind: 'switched-same-underlying-model'; previousModelId: string; nextModelId: string }
  | { kind: 'capacity-upgraded'; modelId: string; reason: 'max-output-increased' | 'reasoning-reduced' }
  | { kind: 'identity-changed-disallowed'; modelId: string }

export interface ReasoningReductionContext {
  mapping?: VerifiedReasoningMapping
  currentEffective?: EffectiveReasoningEffort | null
  previousReasoningTokens?: number | null
  hasReasoningControl?: boolean
  previousReasoningObserved?: boolean
  rejectedDirectives?: readonly ProviderReasoningDirective[]
  executedReasoningBaselines?: readonly (ProviderReasoningDirective | null)[]
}

type ReasoningWeight =
  | { kind: 'off' }
  | { kind: 'rank'; rank: number }
  | { kind: 'budget'; tokens: number }
  | { kind: 'unknown' }

const EFFORT_WEIGHT_RANK: Readonly<Record<EffectiveReasoningEffort, number>> = {
  off: 0,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}

const OPENAI_EFFORT_RANK: Readonly<Record<string, number>> = {
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}

const OPENAI_OFF_VALUES: ReadonlySet<string> = new Set(['off', 'none', 'disabled'])

function directiveMatchesEffort(
  mapping: VerifiedReasoningMapping,
  effort: EffectiveReasoningEffort,
  directive: ProviderReasoningDirective,
): boolean {
  if (effectiveReasoningAdapter(mapping, effort) !== directive.adapter) return false
  const wire = mapping.providerValues[effort]
  switch (directive.adapter) {
    case 'openai-reasoning-effort':
    case 'siliconflow-v4-thinking':
      return wire === directive.reasoningEffort
    case 'openai-thinking-budget':
    case 'gemini-thinking-budget':
      return wire === directive.thinkingBudget
    case 'gemini-thinking-level':
      return wire === directive.thinkingLevel
    case 'deepseek-v4-thinking':
      if (directive.thinking === 'disabled') return effort === 'off' && wire === 'disabled'
      return directive.reasoningEffort !== undefined ? wire === directive.reasoningEffort : wire === 'enabled'
  }
}

function mappingRanksForDirective(
  directive: ProviderReasoningDirective,
  mapping?: VerifiedReasoningMapping,
): number[] {
  if (!mapping) return []
  const ranks: number[] = []
  for (const effort of mapping.supportedEfforts) {
    if (directiveMatchesEffort(mapping, effort, directive)) {
      ranks.push(EFFORT_WEIGHT_RANK[effort])
    }
  }
  return ranks
}

function mappedDirectiveWeight(
  directive: ProviderReasoningDirective,
  options?: {
    mapping?: VerifiedReasoningMapping
    effective?: EffectiveReasoningEffort | null
    bound?: 'min' | 'max'
  },
): ReasoningWeight {
  const mappedRanks = mappingRanksForDirective(directive, options?.mapping)
  if (mappedRanks.length > 0) {
    const rank = options?.bound === 'max' ? Math.max(...mappedRanks) : Math.min(...mappedRanks)
    return rank === 0 ? { kind: 'off' } : { kind: 'rank', rank }
  }
  if (options?.effective !== undefined && options.effective !== null) {
    return options.effective === 'off'
      ? { kind: 'off' }
      : { kind: 'rank', rank: EFFORT_WEIGHT_RANK[options.effective] }
  }
  return { kind: 'unknown' }
}

function reasoningDirectiveWeight(
  directive: ProviderReasoningDirective,
  options?: {
    mapping?: VerifiedReasoningMapping
    effective?: EffectiveReasoningEffort | null
    bound?: 'min' | 'max'
  },
): ReasoningWeight {
  switch (directive.adapter) {
    case 'gemini-thinking-budget':
    case 'openai-thinking-budget':
      return directive.thinkingBudget <= 0 ? { kind: 'off' } : { kind: 'budget', tokens: directive.thinkingBudget }
    case 'openai-reasoning-effort': {
      const normalized = directive.reasoningEffort.trim().toLowerCase()
      if (OPENAI_OFF_VALUES.has(normalized)) return { kind: 'off' }
      if (Object.hasOwn(OPENAI_EFFORT_RANK, normalized)) {
        return { kind: 'rank', rank: OPENAI_EFFORT_RANK[normalized]! }
      }
      return mappedDirectiveWeight(directive, options)
    }
    case 'siliconflow-v4-thinking':
      return directive.reasoningEffort === 'off'
        ? { kind: 'off' }
        : { kind: 'rank', rank: directive.reasoningEffort === 'max' ? 6 : 4 }
    case 'deepseek-v4-thinking':
      if (directive.thinking === 'disabled') return { kind: 'off' }
      if (directive.reasoningEffort !== undefined && Object.hasOwn(OPENAI_EFFORT_RANK, directive.reasoningEffort)) {
        return { kind: 'rank', rank: OPENAI_EFFORT_RANK[directive.reasoningEffort]! }
      }
      return mappedDirectiveWeight(directive, options)
    case 'gemini-thinking-level':
      return directive.thinkingLevel === 'minimal'
        ? { kind: 'off' }
        : { kind: 'rank', rank: OPENAI_EFFORT_RANK[directive.thinkingLevel] ?? 3 }
  }
}

function isReducedFromSingleBaseline(
  previous: ProviderReasoningDirective | null | undefined,
  previousCapabilityReasoning: boolean | null | undefined,
  current: ProviderReasoningDirective,
  next: ReasoningWeight,
  context?: ReasoningReductionContext,
): boolean {
  if (previous && sameProviderDirective(previous, current)) return false
  const prev = previous
    ? reasoningDirectiveWeight(previous, { mapping: context?.mapping, bound: 'min' })
    : null
  if (!prev) {
    if (context?.previousReasoningObserved === false) return false
    const observedThinkingTokens = typeof context?.previousReasoningTokens === 'number'
      && context.previousReasoningTokens > 0
    if (previousCapabilityReasoning === false && !observedThinkingTokens) return false
    const knownReasoningCapable = previousCapabilityReasoning === true
      || observedThinkingTokens
      || context?.hasReasoningControl === true
    if (!knownReasoningCapable) return false
    if (next.kind === 'off') return true
    if (next.kind === 'rank') return next.rank <= EFFORT_WEIGHT_RANK.low
    return context?.currentEffective === 'off' || context?.currentEffective === 'low'
  }
  if (prev.kind === 'off') return false
  if (next.kind === 'off') return true
  if (prev.kind === 'budget' && next.kind === 'budget') {
    return next.tokens < prev.tokens
  }
  if (prev.kind === 'rank' && next.kind === 'rank') {
    return next.rank < prev.rank
  }
  if (previous && context?.mapping && context.currentEffective) {
    const prevRanks = mappingRanksForDirective(previous, context.mapping)
    if (prevRanks.length > 0) {
      return EFFORT_WEIGHT_RANK[context.currentEffective] < Math.min(...prevRanks)
    }
  }
  if (prev.kind === 'budget' && next.kind === 'rank') {
    return next.rank <= 1
  }
  return false
}

export function isReasoningBudgetReduced(
  previous: ProviderReasoningDirective | null | undefined,
  previousCapabilityReasoning: boolean | null | undefined,
  current: ProviderReasoningDirective | undefined,
  context?: ReasoningReductionContext,
): boolean {
  if (!current) return false
  if (context?.rejectedDirectives?.some(directive => sameProviderDirective(directive, current))) return false
  const next = reasoningDirectiveWeight(current, {
    mapping: context?.mapping,
    effective: context?.currentEffective,
    bound: 'max',
  })
  const baselines: readonly (ProviderReasoningDirective | null | undefined)[] = context?.executedReasoningBaselines?.length
    ? (previous === undefined ? context.executedReasoningBaselines : [previous, ...context.executedReasoningBaselines])
    : [previous]
  return baselines.every(baseline =>
    isReducedFromSingleBaseline(baseline, previousCapabilityReasoning, current, next, context),
  )
}

function trySafeModelReceipt(model: ModelProfile): SafeGenerationModelReceipt | null {
  try {
    const receipt = createModelExecutionLeaseReceipt(model, { leaseId: 'read-only-evidence', createdAt: 0, expiresAt: 0 })
    return {
      modelId: receipt.modelId,
      provider: receipt.provider,
      protocol: receipt.protocol,
      modelName: receipt.modelName,
      modelRevision: receipt.modelRevision,
      endpointFingerprint: receipt.endpointFingerprint,
      capabilityEvidence: structuredClone(receipt.capabilityEvidence),
    }
  } catch (error) {
    if (error instanceof ModelExecutionLeaseError) return null
    throw error
  }
}

function tryResolveCurrentReasoning(
  model: ModelProfile,
  creativeStrategy: CreativeStrategy | undefined,
  reasoningStage: GenerationReasoningStage,
): { directive: ProviderReasoningDirective; effective: EffectiveReasoningEffort | null } | null {
  try {
    const params = resolveGenerationParameters(model, { creativeStrategy, reasoningStage })
    if (!params.reasoning) return null
    const resolution = resolveReasoningPolicy({ model, creativeStrategy, stage: reasoningStage })
    return { directive: params.reasoning, effective: resolution.effective }
  } catch {
    return null
  }
}

const PROBED_FRESH_MS = 30 * 86_400_000

function hasFreshReasoningAutoProbe(model: ModelProfile): boolean {
  return isMatchingAutoProbeRecord(model)
    && model.reasoningAutoProbe?.status === 'probed'
    && isAutoProbeRecordFresh(model.reasoningAutoProbe)
}

function hasFreshLegacyProbedMapping(model: ModelProfile): boolean {
  if (!isMatchingProbedMapping(model) || model.reasoningMappingProvenance?.source !== 'probed') {
    return false
  }
  const age = Date.now() - Date.parse(model.reasoningMappingProvenance.probedAt)
  return age >= 0 && age < PROBED_FRESH_MS
}

export function hasFreshProbedReasoning(model: ModelProfile): boolean {
  return hasFreshReasoningAutoProbe(model) || hasFreshLegacyProbedMapping(model)
}

export function hasUnderlyingModelIdentityChanged(
  previousReceipt: SafeGenerationModelReceipt,
  currentReceipt: SafeGenerationModelReceipt,
): boolean {
  return currentReceipt.provider !== previousReceipt.provider
    || currentReceipt.protocol !== previousReceipt.protocol
    || currentReceipt.endpointFingerprint !== previousReceipt.endpointFingerprint
    || recordedModelName(currentReceipt.modelName) !== recordedModelName(previousReceipt.modelName)
    || (typeof previousReceipt.capabilityEvidence.subjectFingerprint === 'string'
      && previousReceipt.capabilityEvidence.subjectFingerprint !== currentReceipt.capabilityEvidence.subjectFingerprint)
}

export function effectiveRunMaxOutputTokens(run: DurableGenerationRun): number | undefined {
  const receipt = run.binding.sourceManifest.modelReceipt as SafeGenerationModelReceipt | undefined
  if (!receipt) return undefined
  const policy = readMainGenerationPolicy(run.binding.sourceManifest.policy)
  return Math.min(receipt.capabilityEvidence.maxOutputTokens, policy.budget.maxOutputPerRequest)
}

export interface ImportModelTransitionInput {
  previousRun: DurableGenerationRun
  candidateModelId?: string
  allowModelSwitch: boolean
  loadModel: (id: string) => ModelProfile | null
  previousReasoning: ProviderReasoningDirective | null
  previousReasoningTokens?: number | null
  previousReasoningObserved?: boolean
  executedReasoningBaselines?: readonly (ProviderReasoningDirective | null)[]
  highestEffectiveMaxOutput?: number
  rejectedReasoningDirectives?: readonly ProviderReasoningDirective[]
  reasoningStage: GenerationReasoningStage
  creativeStrategy?: CreativeStrategy
}

function evaluateSameModelUpgrade(
  input: ImportModelTransitionInput,
  previousReceipt: SafeGenerationModelReceipt,
  currentModel: ModelProfile,
  currentReceipt: SafeGenerationModelReceipt,
  sameModelId = true,
): ImportModelTransition {
  const limits = resolveGenerationCapabilityConstraints(currentModel)
  if (limits.userMaxOutputTokens === null) return { kind: 'unchanged' }
  const sameRevision = sameModelId && currentReceipt.modelRevision === previousReceipt.modelRevision
  const previousRunMaxOutput = effectiveRunMaxOutputTokens(input.previousRun)
    ?? previousReceipt.capabilityEvidence.maxOutputTokens
  const previousMaxOutput = Math.min(
    Math.max(previousRunMaxOutput, input.highestEffectiveMaxOutput ?? 0),
    limits.modelMaxOutputTokens ?? Infinity,
  )
  const currentPolicyCap = Math.min(limits.userMaxOutputTokens, limits.modelMaxOutputTokens ?? limits.userMaxOutputTokens)
  const currentMaxOutput = Math.min(currentReceipt.capabilityEvidence.maxOutputTokens, currentPolicyCap)
  if (!sameRevision && currentMaxOutput > previousMaxOutput) {
    return { kind: 'capacity-upgraded', modelId: previousReceipt.modelId, reason: 'max-output-increased' }
  }
  if (currentMaxOutput < previousMaxOutput) return { kind: 'unchanged' }
  const mappingSource = resolveModelProfileReasoningSource(currentModel)
  if (mappingSource === 'probed' && !hasFreshProbedReasoning(currentModel)) return { kind: 'unchanged' }
  if (sameRevision && input.previousReasoning === null
    && !(mappingSource === 'probed' && hasFreshReasoningAutoProbe(currentModel))) {
    return { kind: 'unchanged' }
  }
  const mapping = resolveModelProfileReasoningMapping(currentModel)
  const currentReasoning = tryResolveCurrentReasoning(currentModel, input.creativeStrategy, input.reasoningStage)
  if (isReasoningBudgetReduced(input.previousReasoning, previousReceipt.capabilityEvidence.reasoning, currentReasoning?.directive, {
    mapping,
    currentEffective: currentReasoning?.effective ?? null,
    previousReasoningTokens: input.previousReasoningTokens ?? null,
    hasReasoningControl: Boolean(mapping),
    previousReasoningObserved: input.previousReasoningObserved ?? true,
    rejectedDirectives: input.rejectedReasoningDirectives ?? [],
    executedReasoningBaselines: input.executedReasoningBaselines,
  })) {
    return { kind: 'capacity-upgraded', modelId: previousReceipt.modelId, reason: 'reasoning-reduced' }
  }
  return { kind: 'unchanged' }
}

export function evaluateImportModelTransition(input: ImportModelTransitionInput): ImportModelTransition {
  const previousReceipt = input.previousRun.binding.sourceManifest.modelReceipt as SafeGenerationModelReceipt
  const previousModel = input.loadModel(previousReceipt.modelId)
  const candidateId = input.candidateModelId?.trim() || previousReceipt.modelId
  const evaluateCandidateSwitch = (): ImportModelTransition | null => {
    if (!input.allowModelSwitch || candidateId === previousReceipt.modelId) return null
    const nextModel = input.loadModel(candidateId)
    const nextReceipt = nextModel && nextModel.id === candidateId && isGenerationModel(nextModel)
      ? trySafeModelReceipt(nextModel)
      : null
    if (!nextModel || !nextReceipt) return null
    if (hasUnderlyingModelIdentityChanged(previousReceipt, nextReceipt)
      || evaluateSameModelUpgrade(input, previousReceipt, nextModel, nextReceipt, false).kind === 'capacity-upgraded') {
      return { kind: 'switched-model', previousModelId: previousReceipt.modelId, nextModelId: candidateId }
    }
    return previousModel
      ? { kind: 'switched-same-underlying-model', previousModelId: previousReceipt.modelId, nextModelId: candidateId }
      : null
  }
  if (!previousModel) return evaluateCandidateSwitch() ?? { kind: 'previous-model-removed' }
  const candidateSwitch = evaluateCandidateSwitch()
  if (candidateSwitch) return candidateSwitch
  if (previousModel.id !== previousReceipt.modelId || !isGenerationModel(previousModel)) return { kind: 'unchanged' }
  const currentReceipt = trySafeModelReceipt(previousModel)
  if (!currentReceipt) return { kind: 'unchanged' }
  if (hasUnderlyingModelIdentityChanged(previousReceipt, currentReceipt)) {
    return input.allowModelSwitch
      ? { kind: 'switched-model', previousModelId: previousReceipt.modelId, nextModelId: previousReceipt.modelId }
      : { kind: 'identity-changed-disallowed', modelId: previousReceipt.modelId }
  }
  return evaluateSameModelUpgrade(input, previousReceipt, previousModel, currentReceipt, true)
}
