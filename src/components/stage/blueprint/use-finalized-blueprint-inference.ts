import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { caughtFailure, failureText } from '../../../i18n/app-errors'
import { errorLocaleForRun } from '../../../i18n/core'
import { skillRegistry } from '../../../services/agent/skill-registry'
import {
  evaluateWritingSkillBinding,
  loadWritingSkillBindings,
} from '../../../services/agent/writing-skill-bindings'
import { loadFinalizedChaptersWithoutBlueprint } from '../../../services/finalized-blueprint-inference'
import { ipc } from '../../../services/ipc-client'
import { resolvePromptTemplate } from '../../../services/prompt-templates'
import { estimateBlueprintInferenceExtraPromptBytes } from '../../../services/workflows/blueprint-inference-task'
import type { ChapterBlueprint } from '../../../services/workflows/directory-workflow'
import {
  buildProjectCoreSummary,
  createFinalizedBlueprintInferenceWorkflow,
} from '../../../services/workflows/finalized-blueprint-inference-workflow'
import type { ChapterGap } from '../../../shared/chapter-sequence'
import { globalEventBus } from '../../../shared/event-bus'
import {
  FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
  missingFinalizedBlueprintChapterNumbers,
  planBlueprintInferenceBatches,
  type BlueprintInferenceBatchPlan,
  type FinalizedChapterWithoutBlueprint,
} from '../../../shared/finalized-blueprint-inference'
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from '../../../shared/generation-owner-contract'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import { LatestRequestGate } from '../../../shared/latest-request-gate'
import { resolveContextWindow } from '../../../shared/model-profile-draft'
import { isGenerationModel, routeStageModel } from '../../../shared/model-stage-routing'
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

interface PromptOverheadContext {
  readonly configSummary: string
  readonly planningSkillContent: string
  readonly templateContent: string
  readonly systemRole: string
}

const EMPTY_PROMPT_OVERHEAD_CONTEXT: PromptOverheadContext = {
  configSummary: '',
  planningSkillContent: '',
  templateContent: '',
  systemRole: '',
}

async function readPromptOverheadContextSafely(
  projectKey: string,
  session: ProjectSessionContext,
): Promise<PromptOverheadContext> {
  const writingLanguage = resolveWritingLanguage(
    useProjectStore.getState().currentProject?.novelConfig?.writingLanguage,
  )

  let configSummary = ''
  try {
    const core = await ipc.invokeWithProjectSession(session, 'db:project-core-get', projectKey)
    configSummary = buildProjectCoreSummary(core, writingLanguage) ?? ''
  } catch {
    configSummary = ''
  }

  let planningSkillContent = ''
  try {
    const { bindings } = await loadWritingSkillBindings(session)
    if (bindings.planning) {
      if (skillRegistry.listAll().length === 0) {
        await skillRegistry.loadAll()
      }
      const evaluation = evaluateWritingSkillBinding(bindings.planning, writingLanguage)
      if (evaluation.status === 'valid') {
        planningSkillContent = evaluation.skill.localizedContent?.[writingLanguage] ?? evaluation.skill.content
      }
    }
  } catch {
    planningSkillContent = ''
  }

  let templateContent = ''
  let systemRole = ''
  try {
    const template = await resolvePromptTemplate('infer_single_chapter_blueprint', session, writingLanguage)
    if (template) {
      templateContent = template.content
      systemRole = template.systemRole ?? ''
    }
  } catch {
    templateContent = ''
    systemRole = ''
  }

  return {
    configSummary,
    planningSkillContent,
    templateContent,
    systemRole,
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
  const [chapters, setChapters] = useState<FinalizedChapterWithoutBlueprint[]>([])
  const [promptOverheadContext, setPromptOverheadContext] = useState<PromptOverheadContext>(
    EMPTY_PROMPT_OVERHEAD_CONTEXT,
  )
  const [loadError, setLoadError] = useState<string | null>(null)
  const [launchError, setLaunchError] = useState<string | null>(null)
  const loadGateRef = useRef(new LatestRequestGate())

  const savedBlueprintChapterNumbers = useMemo(() => {
    const saved = new Set<number>()
    for (const blueprint of blueprints) {
      if (!unsavedChapterNumbers.has(blueprint.chapterNumber)) {
        saved.add(blueprint.chapterNumber)
      }
    }
    return saved
  }, [blueprints, unsavedChapterNumbers])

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

  const { planningModelId, planningModelName, contextWindowTokens } = useMemo(() => {
    const routed = routeStageModel('planning', { models, defaultModelId, stageModelIds })
    const model = routed.modelId ? models.find(item => item.id === routed.modelId) : undefined
    return {
      planningModelId: routed.modelId,
      planningModelName: model?.name ?? null,
      contextWindowTokens: model ? resolveContextWindow(model).tokens : DEFAULT_CONTEXT_WINDOW_TOKENS,
    }
  }, [defaultModelId, models, stageModelIds])

  const extraPromptBytes = useMemo(
    () =>
      estimateBlueprintInferenceExtraPromptBytes({
        configSummary: promptOverheadContext.configSummary,
        previous: blueprints
          .filter(blueprint => !unsavedChapterNumbers.has(blueprint.chapterNumber))
          .sort((left, right) => left.chapterNumber - right.chapterNumber),
        planningSkillContent: promptOverheadContext.planningSkillContent,
        templateContent: promptOverheadContext.templateContent,
        systemRole: promptOverheadContext.systemRole,
      }),
    [blueprints, promptOverheadContext, unsavedChapterNumbers],
  )

  const batchPlan = useMemo(
    () =>
      planBlueprintInferenceBatches(chapters, {
        contextWindowTokens,
        maxBatchSize: FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE,
        extraPromptBytes,
      }),
    [chapters, contextWindowTokens, extraPromptBytes],
  )

  const currentSession = useCallback(() => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    return session && isProjectSessionPath(session, projectKey) ? session : null
  }, [projectKey])

  const reload = useCallback(async () => {
    const session = currentSession()
    if (!session) return
    const ticket = loadGateRef.current.begin()
    setLoading(true)
    setLoadError(null)
    try {
      const [loaded, overheadContext] = await Promise.all([
        loadFinalizedChaptersWithoutBlueprint(projectKey, session),
        readPromptOverheadContextSafely(projectKey, session),
      ])
      if (!isProjectSessionCurrent(session) || !loadGateRef.current.isLatest(ticket)) return
      setChapters(loaded)
      setPromptOverheadContext(overheadContext)
    } catch (error) {
      if (!isProjectSessionCurrent(session) || !loadGateRef.current.isLatest(ticket)) return
      setLoadError(failureText(currentInterfaceLocale(), caughtFailure(error)))
    } finally {
      if (isProjectSessionCurrent(session) && loadGateRef.current.isLatest(ticket)) {
        setLoading(false)
      }
    }
  }, [currentSession, projectKey])

  const open = useCallback(async () => {
    setLaunchError(null)
    setIsOpen(true)
    await reload()
  }, [reload])

  const close = useCallback(() => {
    setIsOpen(false)
    setLaunchError(null)
  }, [])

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
    setLaunchError(null)
    const frozenLocale = useLocaleStore.getState().locale
    try {
      const workflow = createFinalizedBlueprintInferenceWorkflow(
        projectKey,
        session,
        frozenLocale,
      )
      const conflict = useWorkflowStore.getState().getResourceConflict(workflow)
      if (conflict) {
        setLaunchError(
          failureText(
            errorLocaleForRun(frozenLocale, currentInterfaceLocale()),
            workflowResourceConflict(conflict.title),
          ),
        )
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
      setLaunchError(failureText(currentInterfaceLocale(), caughtFailure(error)))
    }
  }, [batchPlan.oversizedChapters.length, chapters.length, currentSession, loading, planningModelId, projectKey])

  return {
    isOpen,
    loading,
    running,
    missingChapterNumbers,
    chapters,
    batchPlan,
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
