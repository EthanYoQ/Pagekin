import type { ModelProfile } from '../../src/shared/ipc-channels'
import { isGenerationModel } from '../../src/shared/model-stage-routing'
import type { CreativeStrategy, GenerationReasoningStage, ProviderReasoningDirective } from '../../src/shared/reasoning-types'
import { resolveGenerationParameters } from '../llm/generation-parameter-policy'
import type { DurableGenerationRun } from '../repositories/generation-run-repository'
import type { SafeGenerationModelReceipt } from './generation-source-binding'
import { readMainGenerationPolicy } from './main-generation-plan'
import { createModelExecutionLeaseReceipt, ModelExecutionLeaseError } from './model-execution-lease'

export type ImportModelTransition =
  | { kind: 'unchanged' }
  | { kind: 'previous-model-removed' }
  | { kind: 'switched-model'; previousModelId: string; nextModelId: string }
  | { kind: 'capacity-upgraded'; modelId: string; reason: 'max-output-increased' | 'reasoning-reduced' }

type ReasoningWeight =
  | { kind: 'off' }
  | { kind: 'rank'; rank: number }
  | { kind: 'budget'; tokens: number }

const OPENAI_EFFORT_RANK: Readonly<Record<string, number>> = {
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}

const OPENAI_OFF_VALUES: ReadonlySet<string> = new Set(['off', 'none', 'disabled'])

function reasoningDirectiveWeight(directive: ProviderReasoningDirective): ReasoningWeight {
  switch (directive.adapter) {
    case 'gemini-thinking-budget':
    case 'openai-thinking-budget':
      return directive.thinkingBudget <= 0 ? { kind: 'off' } : { kind: 'budget', tokens: directive.thinkingBudget }
    case 'openai-reasoning-effort': {
      const normalized = directive.reasoningEffort.trim().toLowerCase()
      if (OPENAI_OFF_VALUES.has(normalized)) return { kind: 'off' }
      return { kind: 'rank', rank: OPENAI_EFFORT_RANK[normalized] ?? 3 }
    }
    case 'siliconflow-v4-thinking':
      return directive.reasoningEffort === 'off'
        ? { kind: 'off' }
        : { kind: 'rank', rank: directive.reasoningEffort === 'max' ? 6 : 4 }
    case 'deepseek-v4-thinking':
      if (directive.thinking === 'disabled') return { kind: 'off' }
      return { kind: 'rank', rank: directive.reasoningEffort ? (OPENAI_EFFORT_RANK[directive.reasoningEffort] ?? 3) : 3 }
    case 'gemini-thinking-level':
      return { kind: 'rank', rank: OPENAI_EFFORT_RANK[directive.thinkingLevel] ?? 3 }
  }
}

export function isReasoningBudgetReduced(
  previous: ProviderReasoningDirective | null | undefined,
  previousCapabilityReasoning: boolean | null | undefined,
  current: ProviderReasoningDirective | undefined,
): boolean {
  const prev = previous ? reasoningDirectiveWeight(previous) : null
  const next = current ? reasoningDirectiveWeight(current) : null
  if (!prev) return previousCapabilityReasoning === true && next?.kind === 'off'
  if (prev.kind === 'off') return false
  if (!next || next.kind === 'off') return true
  if (prev.kind === 'budget') {
    if (next.kind === 'budget') return next.tokens < prev.tokens
    return next.rank <= 1
  }
  if (next.kind === 'rank') return next.rank < prev.rank
  return false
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
): ProviderReasoningDirective | undefined {
  try {
    return resolveGenerationParameters(model, { creativeStrategy, reasoningStage }).reasoning
  } catch {
    return undefined
  }
}

function evaluateSameModelUpgrade(
  previousRun: DurableGenerationRun,
  previousReceipt: SafeGenerationModelReceipt,
  currentModel: ModelProfile,
  previousReasoning: ProviderReasoningDirective | null,
  reasoningStage: GenerationReasoningStage,
  creativeStrategy: CreativeStrategy | undefined,
): ImportModelTransition {
  if (currentModel.id !== previousReceipt.modelId || !isGenerationModel(currentModel)) {
    return { kind: 'unchanged' }
  }
  const currentReceipt = trySafeModelReceipt(currentModel)
  if (!currentReceipt || currentReceipt.modelRevision === previousReceipt.modelRevision) {
    return { kind: 'unchanged' }
  }
  const previousPolicy = readMainGenerationPolicy(previousRun.binding.sourceManifest.policy)
  const previousMaxOutput = Math.min(
    previousReceipt.capabilityEvidence.maxOutputTokens,
    previousPolicy.budget.maxOutputPerRequest,
  )
  const currentMaxOutput = currentReceipt.capabilityEvidence.maxOutputTokens
  if (currentMaxOutput > previousMaxOutput) {
    return { kind: 'capacity-upgraded', modelId: previousReceipt.modelId, reason: 'max-output-increased' }
  }
  if (currentMaxOutput === previousMaxOutput) {
    const currentReasoning = tryResolveCurrentReasoning(currentModel, creativeStrategy, reasoningStage)
    if (isReasoningBudgetReduced(previousReasoning, previousReceipt.capabilityEvidence.reasoning, currentReasoning)) {
      return { kind: 'capacity-upgraded', modelId: previousReceipt.modelId, reason: 'reasoning-reduced' }
    }
  }
  return { kind: 'unchanged' }
}

export function evaluateImportModelTransition(input: {
  previousRun: DurableGenerationRun
  candidateModelId?: string
  allowModelSwitch: boolean
  loadModel: (id: string) => ModelProfile | null
  previousReasoning: ProviderReasoningDirective | null
  reasoningStage: GenerationReasoningStage
  creativeStrategy?: CreativeStrategy
}): ImportModelTransition {
  const previousReceipt = input.previousRun.binding.sourceManifest.modelReceipt as SafeGenerationModelReceipt
  const previousModel = input.loadModel(previousReceipt.modelId)
  if (!previousModel) return { kind: 'previous-model-removed' }

  const candidateId = input.candidateModelId?.trim() || previousReceipt.modelId
  if (candidateId !== previousReceipt.modelId && input.allowModelSwitch) {
    const nextModel = input.loadModel(candidateId)
    if (nextModel && nextModel.id === candidateId && isGenerationModel(nextModel) && trySafeModelReceipt(nextModel)) {
      return { kind: 'switched-model', previousModelId: previousReceipt.modelId, nextModelId: candidateId }
    }
  }

  return evaluateSameModelUpgrade(
    input.previousRun,
    previousReceipt,
    previousModel,
    input.previousReasoning,
    input.reasoningStage,
    input.creativeStrategy,
  )
}
