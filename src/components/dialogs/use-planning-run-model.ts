import { useCallback, useEffect, useState } from 'react'
import { routeStageModel } from '../../shared/model-stage-routing'
import {
  availableGenerationModelId,
  generationModelError,
  isGenerationModel,
  preferredGenerationModelId,
} from '../../services/chapter-write-launch'
import { useLLMStore } from '../../stores/llm-store'

export type PlanningRunModelErrorKey = 'error.generationModelMissing' | 'error.generationModelUnavailable'

export type PlanningRunModelSubmission =
  | { readonly ok: true; readonly modelId?: string }
  | { readonly ok: false; readonly errorKey: PlanningRunModelErrorKey }

export function usePlanningRunModel(isOpen: boolean, sessionKey: string) {
  const loaded = useLLMStore(s => s.loaded)
  const models = useLLMStore(s => s.models)
  const defaultModelId = useLLMStore(s => s.defaultModelId)
  const planningModelId = useLLMStore(s => routeStageModel('planning', s).modelId)
  const [override, setOverride] = useState<{ sessionKey: string; modelId: string | null } | null>(null)

  useEffect(() => {
    if (!isOpen) return
    return () => {
      setOverride(null)
    }
  }, [isOpen, sessionKey])

  const modelId = override && override.sessionKey === sessionKey ? override.modelId : null
  const setModelId = useCallback((next: string | null) => {
    setOverride(next ? { sessionKey, modelId: next } : null)
  }, [sessionKey])

  const generationModels = models.filter(isGenerationModel)
  const selectedModelId = modelId ?? preferredGenerationModelId(models, planningModelId)
  const modelsEvaluated = loaded || models.length > 0 || modelId !== null
  const modelSelectionError = modelsEvaluated ? generationModelError(models, selectedModelId) : null

  const resolveForSubmit = useCallback((candidateModelId: string | null): PlanningRunModelSubmission => {
    const latest = useLLMStore.getState()
    const evaluated = latest.loaded || latest.models.length > 0 || candidateModelId !== null
    if (!evaluated) return { ok: true }
    if (!latest.models.some(isGenerationModel)) {
      return { ok: false, errorKey: 'error.generationModelMissing' }
    }
    const available = availableGenerationModelId(latest.models, candidateModelId)
    if (!available) {
      return { ok: false, errorKey: 'error.generationModelUnavailable' }
    }
    return { ok: true, modelId: available }
  }, [])

  return {
    generationModels,
    defaultModelId,
    selectedModelId,
    setModelId,
    modelSelectionError,
    resolveForSubmit,
  }
}
