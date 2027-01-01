import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { caughtFailure, failureText } from '../../../i18n/app-errors'
import { errorLocaleForRun } from '../../../i18n/core'
import {
  EMPTY_BLUEPRINT_INFERENCE_PROMPT_OVERHEAD_CONTEXT,
  loadBlueprintInferencePromptOverheadContext,
  loadFinalizedChaptersWithoutBlueprint,
  type BlueprintInferencePromptOverheadContext,
} from '../../../services/finalized-blueprint-inference'
import {
  createBlueprintInferenceBudgetEstimator,
  resolveBlueprintModelBatchProfile,
} from '../../../services/workflows/blueprint-inference-task'
import type { ChapterBlueprint } from '../../../services/workflows/directory-workflow'
import { createFinalizedBlueprintInferenceWorkflow } from '../../../services/workflows/finalized-blueprint-inference-workflow'
import type { ChapterGap } from '../../../shared/chapter-sequence'
import { globalEventBus } from '../../../shared/event-bus'
import {
  FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
  missingFinalizedBlueprintChapterNumbers,
  planBlueprintInferenceBatches,
  type BlueprintInferenceBatchPlan,
  type FinalizedChapterWithoutBlueprint,
} from '../../../shared/finalized-blueprint-inference'
import { LatestRequestGate } from '../../../shared/latest-request-gate'
import { isGenerationModel } from '../../../shared/model-stage-routing'
import { sameProjectPathKey } from '../../../shared/project-session-context'
import { resolveWritingLanguage } from '../../../shared/writing-language'
import { useLLMStore } from '../../../stores/llm-store'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { navigate } from '../../../stores/navigation/navigation-intents'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore, workflowResourceConflict } from '../../../stores/workflow-store'
import {
  captureProjectSession,
  isProjectSessionCurrent,
  isProjectSessionPath,
} from '../../project-session-gate'

export interface UseFinalizedBlueprintInferenceParams {
  projectKey: string
  blueprints: readonly ChapterBlueprint[]
  unsavedChapterNumbers: ReadonlySet<number>
  nextWriteChapter: number | null
  chapterGaps: readonly ChapterGap[]
}

export interface FinalizedBlueprintInferenceController {
  isOpen: boolean
  loading: boolean
  running: boolean
  missingChapterNumbers: readonly number[]
  chapters: readonly FinalizedChapterWithoutBlueprint[]
  batchPlan: BlueprintInferenceBatchPlan<FinalizedChapterWithoutBlueprint>
  initialBatchSize: number
  planningModelId: string | null
  planningModelName: string | null
  loadError: string | null
  launchError: string | null
  open: () => Promise<void>
  close: () => void
  reload: () => Promise<void>
  start: () => void
  openModelSettings: () => void
}

const EMPTY_CHAPTERS: readonly FinalizedChapterWithoutBlueprint[] = Object.freeze([])

interface ProjectScopedInferenceState {
  readonly projectKey: string
  readonly chapters: readonly FinalizedChapterWithoutBlueprint[]
  readonly promptOverheadContext: BlueprintInferencePromptOverheadContext
  readonly loadError: string | null
  readonly launchError: string | null
}

function createEmptyProjectState(projectKey: string): ProjectScopedInferenceState {
  return {
    projectKey,
    chapters: EMPTY_CHAPTERS,
    promptOverheadContext: EMPTY_BLUEPRINT_INFERENCE_PROMPT_OVERHEAD_CONTEXT,
    loadError: null,
    launchError: null,
  }
}

export function useFinalizedBlueprintInference({
  projectKey,
  blueprints,
  unsavedChapterNumbers,
  nextWriteChapter,
  chapterGaps,
}: UseFinalizedBlueprintInferenceParams): FinalizedBlueprintInferenceController {
  const [isOpen, setIsOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [scopedState, setScopedState] = useState<ProjectScopedInferenceState>(
    () => createEmptyProjectState(projectKey),
  )
  const loadGateRef = useRef(new LatestRequestGate())
  const writingLanguage = resolveWritingLanguage(
    useProjectStore(state => state.currentProject?.novelConfig?.writingLanguage),
  )
  const creativeStrategy = useProjectStore(state => state.currentProject?.novelConfig?.creativeStrategy)

  const currentProjectState = scopedState.projectKey === projectKey
    ? scopedState
    : createEmptyProjectState(projectKey)
  const { chapters, promptOverheadContext, loadError, launchError } = currentProjectState

  const savedBlueprints = useMemo(
    () =>
      blueprints
        .filter(blueprint => !unsavedChapterNumbers.has(blueprint.chapterNumber))
        .sort((left, right) => left.chapterNumber - right.chapterNumber),
    [blueprints, unsavedChapterNumbers],
  )

  const savedBlueprintChapterNumbers = useMemo(
    () => new Set(savedBlueprints.map(blueprint => blueprint.chapterNumber)),
    [savedBlueprints],
  )

  const missingChapterNumbers = useMemo(
    () =>
      missingFinalizedBlueprintChapterNumbers({
        nextWriteChapter,
        chapterGaps,
        savedBlueprintChapterNumbers,
      }),
    [chapterGaps, nextWriteChapter, savedBlueprintChapterNumbers],
  )

  const running = useWorkflowStore(state =>
    state.activeRuns.some(
      run =>
        run.type === 'finalized_blueprint_inference'
        && sameProjectPathKey(run.projectPath, projectKey),
    ),
  )

  const models = useLLMStore(state => state.models)
  const defaultModelId = useLLMStore(state => state.defaultModelId)
  const stageModelIds = useLLMStore(state => state.stageModelIds)

  const {
    planningModelId,
    planningModelName,
    contextWindowTokens,
    maxOutputTokens,
    reasoningActive,
    initialBatchSize,
  } = useMemo(() => {
    const profile = resolveBlueprintModelBatchProfile(undefined, {
      operation: 'infer-finalized-blueprints',
      writingLanguage,
      creativeStrategy,
      maxBatchSize: FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
      modelState: { models, defaultModelId, stageModelIds },
    })
    const model = profile.modelId && Array.isArray(models)
      ? models.find(item => item && typeof item === 'object' && item.id === profile.modelId)
      : undefined
    return {
      planningModelId: profile.modelId,
      planningModelName: model?.name ?? null,
      contextWindowTokens: profile.contextWindowTokens,
      maxOutputTokens: profile.maxOutputTokens,
      reasoningActive: profile.reasoningActive,
      initialBatchSize: profile.initialBatchSize,
    }
  }, [creativeStrategy, defaultModelId, models, stageModelIds, writingLanguage])

  const budgetEstimator = useMemo(
    () =>
      createBlueprintInferenceBudgetEstimator({
        configSummary: promptOverheadContext.configSummary,
        savedBlueprints,
        planningSkillContent: promptOverheadContext.planningSkillContent,
        templateContent: promptOverheadContext.templateContent,
        taskGuidance: promptOverheadContext.taskGuidance,
        systemRole: promptOverheadContext.systemRole,
        writingLanguage,
      }),
    [promptOverheadContext, savedBlueprints, writingLanguage],
  )

  const batchPlan = useMemo(
    () =>
      planBlueprintInferenceBatches(chapters, {
        contextWindowTokens,
        maxBatchSize: FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
        maxOutputTokens,
        reasoningActive,
        writingLanguage,
        extraPromptBytesForBatch: budgetEstimator.forPlannedChapters(
          chapters.map(chapter => chapter.chapterNumber),
        ),
        chapterByteMultiplier: budgetEstimator.chapterByteMultiplier,
      }),
    [budgetEstimator, chapters, contextWindowTokens, maxOutputTokens, reasoningActive, writingLanguage],
  )

  const currentSession = useCallback(() => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    return session && isProjectSessionPath(session, projectKey) ? session : null
  }, [projectKey])

  const updateScopedState = useCallback(
    (
      updater: (previous: ProjectScopedInferenceState) => ProjectScopedInferenceState,
    ) => {
      setScopedState(previous =>
        updater(
          previous.projectKey === projectKey ? previous : createEmptyProjectState(projectKey),
        ),
      )
    },
    [projectKey],
  )

  const reload = useCallback(async () => {
    const session = currentSession()
    if (!session) return
    const ticket = loadGateRef.current.begin()
    const currentWritingLanguage = resolveWritingLanguage(
      useProjectStore.getState().currentProject?.novelConfig?.writingLanguage,
    )
    setLoading(true)
    updateScopedState(previous => ({ ...previous, loadError: null }))
    try {
      const [loaded, overheadContext] = await Promise.all([
        loadFinalizedChaptersWithoutBlueprint(projectKey, session),
        loadBlueprintInferencePromptOverheadContext(projectKey, session, currentWritingLanguage),
      ])
      if (!isProjectSessionCurrent(session) || !loadGateRef.current.isLatest(ticket)) return
      updateScopedState(previous => ({
        ...previous,
        chapters: loaded,
        promptOverheadContext: overheadContext,
      }))
    } catch (error) {
      if (!isProjectSessionCurrent(session) || !loadGateRef.current.isLatest(ticket)) return
      const message = failureText(currentInterfaceLocale(), caughtFailure(error))
      updateScopedState(previous => ({ ...previous, loadError: message }))
    } finally {
      if (isProjectSessionCurrent(session) && loadGateRef.current.isLatest(ticket)) {
        setLoading(false)
      }
    }
  }, [currentSession, projectKey, updateScopedState])

  const open = useCallback(async () => {
    updateScopedState(previous => ({ ...previous, launchError: null }))
    setIsOpen(true)
    await reload()
  }, [reload, updateScopedState])

  const close = useCallback(() => {
    setIsOpen(false)
    updateScopedState(previous => ({ ...previous, launchError: null }))
  }, [updateScopedState])

  useEffect(() => {
    if (!isOpen) return
    const offRefresh = globalEventBus.on('REFRESH_RESOURCE', ({ projectSession, resources }) => {
      if (!isProjectSessionCurrent(projectSession)) return
      if (resources.some(kind => kind === 'blueprints' || kind === 'drafts' || kind === 'all')) {
        void reload()
      }
    })
    const offFinalize = globalEventBus.on('FINALIZE_COMPLETE', ({ projectSession }) => {
      if (isProjectSessionCurrent(projectSession)) void reload()
    })
    return () => {
      offRefresh()
      offFinalize()
    }
  }, [isOpen, reload])

  const openModelSettings = useCallback(() => {
    setIsOpen(false)
    navigate({
      kind: 'settings',
      section: 'llm',
      addModel: !useLLMStore.getState().models.some(isGenerationModel),
    })
  }, [])

  const start = useCallback(() => {
    const session = currentSession()
    if (!session || loading || chapters.length === 0) return
    if (!planningModelId || batchPlan.oversizedChapters.length > 0) return
    updateScopedState(previous => ({ ...previous, launchError: null }))
    const frozenLocale = useLocaleStore.getState().locale
    try {
      const workflow = createFinalizedBlueprintInferenceWorkflow(
        projectKey,
        session,
        frozenLocale,
      )
      const conflict = useWorkflowStore.getState().getResourceConflict(workflow)
      if (conflict) {
        const message = failureText(
          errorLocaleForRun(frozenLocale, currentInterfaceLocale()),
          workflowResourceConflict(conflict.title),
        )
        updateScopedState(previous => ({ ...previous, launchError: message }))
        return
      }
      if (!isProjectSessionCurrent(session)) return
      void useWorkflowStore.getState().startWorkflow({
        ...workflow,
        generationModelId: planningModelId,
      })
      navigate({ kind: 'run', facet: 'tasks' })
      setIsOpen(false)
    } catch (error) {
      if (!isProjectSessionCurrent(session)) return
      const message = failureText(currentInterfaceLocale(), caughtFailure(error))
      updateScopedState(previous => ({ ...previous, launchError: message }))
    }
  }, [batchPlan.oversizedChapters.length, chapters.length, currentSession, loading, planningModelId, projectKey, updateScopedState])

  return {
    isOpen,
    loading,
    running,
    missingChapterNumbers,
    chapters,
    batchPlan,
    initialBatchSize,
    planningModelId,
    planningModelName,
    loadError,
    launchError,
    open,
    close,
    reload,
    start,
    openModelSettings,
  }
}
