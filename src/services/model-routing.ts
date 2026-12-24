import { DEFAULT_CONTEXT_WINDOW_TOKENS } from '../shared/generation-owner-contract'
import { resolveContextWindow } from '../shared/model-profile-draft'
import { useLLMStore } from '../stores/llm-store'
import { availableGenerationModelId, routeStageModel, stageOfOperation, type GenerationOperation } from '../shared/model-stage-routing'

export function routeModelId(operation: GenerationOperation): string | null {
  return routeStageModel(stageOfOperation(operation), useLLMStore.getState()).modelId
}

export function resolveOperationContextWindowTokens(
  operation: GenerationOperation,
  preferredModelId?: string | null,
): number {
  const state = useLLMStore.getState()
  const modelId = availableGenerationModelId(state.models, preferredModelId)
    ?? routeStageModel(stageOfOperation(operation), state).modelId
  const model = modelId ? state.models.find(candidate => candidate.id === modelId) : undefined
  return model ? resolveContextWindow(model).tokens : DEFAULT_CONTEXT_WINDOW_TOKENS
}
