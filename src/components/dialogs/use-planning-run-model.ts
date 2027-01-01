import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { translate } from '../../i18n/core'
import type { ModelProfile } from '../../shared/ipc-channels'
import {
  availableGenerationModelId,
  isGenerationModel,
  routeStageModel,
} from '../../shared/model-stage-routing'
import { useLLMStore } from '../../stores/llm-store'
import { activeInterfaceLocale, useLocaleStore } from '../../stores/locale-store'

export type PlanningRunModelErrorKey = 'error.generationModelMissing' | 'error.generationModelUnavailable'

export type PlanningRunModelSubmission =
  | { readonly ok: true; readonly modelId?: string }
  | { readonly ok: false; readonly errorKey: PlanningRunModelErrorKey }

export interface UsePlanningRunModelOptions {
  readonly shouldResetOnClose?: () => boolean
}

function evaluatePlanningRunModel(
  models: readonly ModelProfile[],
  loaded: boolean,
  candidateModelId: string | null,
): PlanningRunModelSubmission {
  const evaluated = loaded || models.length > 0 || candidateModelId !== null
  if (!evaluated) return { ok: true }
  if (!models.some(isGenerationModel)) {
    return { ok: false, errorKey: 'error.generationModelMissing' }
  }
  const available = availableGenerationModelId(models, candidateModelId)
  if (!available) {
    return { ok: false, errorKey: 'error.generationModelUnavailable' }
  }
  return { ok: true, modelId: available }
}

export function usePlanningRunModel(
  isOpen: boolean,
  sessionKey: string,
  options?: UsePlanningRunModelOptions,
) {
  const loaded = useLLMStore(s => s.loaded)
  const models = useLLMStore(s => s.models)
  const defaultModelId = useLLMStore(s => s.defaultModelId)
  const planningModelId = useLLMStore(s => routeStageModel('planning', s).modelId)
  const interfaceLocale = useLocaleStore(activeInterfaceLocale)
  const [override, setOverride] = useState<{ sessionKey: string; modelId: string | null } | null>(null)
  const shouldResetOnCloseRef = useRef(options?.shouldResetOnClose)

  useLayoutEffect(() => {
    shouldResetOnCloseRef.current = options?.shouldResetOnClose
  })

  const reset = useCallback(() => {
    setOverride(null)
  }, [])

  useLayoutEffect(() => {
    if (!sessionKey) return
    return () => {
      setOverride(null)
    }
  }, [sessionKey])

  useLayoutEffect(() => {
    if (!isOpen) return
    return () => {
      if (shouldResetOnCloseRef.current?.() ?? true) {
        setOverride(null)
      }
    }
  }, [isOpen])

  const modelId = override && override.sessionKey === sessionKey ? override.modelId : null
  const setModelId = useCallback((next: string | null) => {
    const normalized = next?.trim() || null
    setOverride(normalized ? { sessionKey, modelId: normalized } : null)
  }, [sessionKey])

  const generationModels = models.filter(isGenerationModel)
  const preferredModelId = availableGenerationModelId(models, planningModelId)
    ?? generationModels[0]?.id
    ?? null
  const selectedModelId = modelId ?? preferredModelId
  const evaluation = evaluatePlanningRunModel(models, loaded, selectedModelId)
  const modelSelectionError = evaluation.ok ? null : translate(interfaceLocale, evaluation.errorKey)

  const resolveForSubmit = useCallback((candidateModelId: string | null): PlanningRunModelSubmission => {
    const latest = useLLMStore.getState()
    return evaluatePlanningRunModel(latest.models, latest.loaded, candidateModelId)
  }, [])

  return {
    generationModels,
    defaultModelId,
    selectedModelId,
    setModelId,
    reset,
    modelSelectionError,
    resolveForSubmit,
  }
}
