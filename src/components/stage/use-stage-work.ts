import { useEffect, useMemo, useRef, useState } from 'react'
import { checkArchConfirmed, getBlueprintCount, latestBlueprintOperation, readArchitecturePresence } from '../../services/architecture-service'
import { ipc } from '../../services/ipc-client'
import { globalEventBus } from '../../shared/event-bus'
import { LatestRequestGate } from '../../shared/latest-request-gate'
import { sameProjectPathKey, sameProjectSessionContext } from '../../shared/project-session-context'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { useDraftStore } from '../../stores/draft-store'
import { useEditorStore } from '../../stores/editor-store'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import type { LocalizedText } from '../../i18n/core'
import { displayedErrorMessage } from '../../i18n/app-errors'
import {
  deriveChapters, deriveStages, landingStage, locate, missingSetup, runningChapters,
  type ChapterRow, type StageLocation, type StageStatus,
} from '../../stores/navigation/stage-progress'
import { refreshChapterFacts } from '../../stores/navigation/chapter-facts'
import { useStageStore } from '../../stores/navigation/stage-store'
import type { WorkStage } from '../../stores/navigation/navigation-intents'
import { land } from '../../stores/navigation/stage-navigation'
import { useProjectStore } from '../../stores/project-store'
import { isTerminalRunStatus, useWorkflowStore, type WorkflowRun } from '../../stores/workflow-store'
import { shouldRefreshBlueprints } from '../editor/blueprint-refresh'
import { captureProjectSession, isProjectSessionCurrent } from '../project-session-gate'
import { toast } from '../ui/Toast'
import { renameChapterTabs } from './chapter/chapter-tab-routing'

const stageWorkReads = new LatestRequestGate()

export function updateStageBlueprintTitle(
  session: ProjectSessionContext,
  chapterNumber: number,
  title: string,
): void {
  useStageStore.setState(state => {
    if (!state.work || !sameProjectSessionContext(state.work.session, session)) return state
    let changed = false
    const blueprints = state.work.blueprints.map(item => {
      if (item.chapterNumber !== chapterNumber || item.title === title) return item
      changed = true
      return { ...item, title }
    })
    return changed ? { work: { ...state.work, blueprints } } : state
  })
}

export async function refreshStageWork(text: LocalizedText): Promise<void> {
  const { currentProject, projectSessionEpoch } = useProjectStore.getState()
  const session = captureProjectSession(currentProject)
  const request = stageWorkReads.begin()
  if (!session) {
    useStageStore.setState({ work: null })
    return
  }
  const current = () => stageWorkReads.isLatest(request) && isProjectSessionCurrent(session)
    && useProjectStore.getState().projectSessionEpoch === projectSessionEpoch
  try {
    const [architecture, blueprints] = await Promise.all([
      checkArchConfirmed(session, currentProject?.novelConfig),
      ipc.invokeWithProjectSession(session, 'db:blueprint-get-all', session.projectPath),
      useDraftStore.getState().loadAllDrafts(session.projectPath, session),
    ])
    if (!current()) return
    const chapters = blueprints.map(({ chapterNumber, title }) => ({ chapterNumber, title }))
    const rows = deriveChapters({ blueprints: chapters, drafts: useDraftStore.getState().draftsByChapter, runningChapters: new Set() })
    const working = rows.flatMap(row => row.draft && row.draft.status !== 'finalized' ? [row.draft] : [])
    useStageStore.setState({ work: { session, architecture, blueprints: chapters } })
    renameChapterTabs(session.projectPath, new Map(rows.map(row => [row.number, row.title])))
    await new Promise(resolve => setTimeout(resolve, 0))
    if (!current()) return
    await refreshChapterFacts(working, session)
    if (current()) useStageStore.setState({ spineFacts: session })
  } catch (error) {
    const reason = displayedErrorMessage(currentInterfaceLocale(), error)
    if (current()) toast.error(text(`项目资源刷新失败：${reason}`, `Could not refresh project resources: ${reason}`, `プロジェクトの資料を更新できませんでした：${reason}`))
  }
}

function workflowRefreshKey(runs: readonly WorkflowRun[], history: readonly WorkflowRun[], projectPath: string | undefined): string {
  if (!projectPath) return ''
  const ours = (run: WorkflowRun) => sameProjectPathKey(run.projectPath, projectPath)
  const lastEnded = history.find(ours)
  return [lastEnded ? `${lastEnded.id}@${lastEnded.completedAt ?? ''}` : '', ...runs.filter(ours).flatMap(run => {
    const settled = run.steps.filter(step => step.status !== 'pending' && step.status !== 'running').length
    const ended = isTerminalRunStatus(run.status)
    return settled > 0 || ended ? [`${run.id}:${settled}:${ended}`] : []
  })].join(';')
}

interface StoryFactsReminder {
  reviewId: symbol
  projectSession: ProjectSessionContext
  architecture: boolean | undefined
  blueprints: boolean | undefined
}

export function useStoryFactsReminder(session: ProjectSessionContext | null) {
  const [reminder, setReminder] = useState<StoryFactsReminder | null>(null)
  const pending = useRef<{ id: symbol; boundary: ReturnType<typeof latestBlueprintOperation> | null } | null>(null)
  const [reads] = useState(() => new LatestRequestGate())
  useEffect(() => {
    const off = globalEventBus.on('STORY_FACTS_SAVED', async ({ projectSession, sourceImport }) => {
      if (!isProjectSessionCurrent(projectSession)) return
      const request = reads.begin()
      if (!sourceImport || !pending.current) {
        pending.current = { id: Symbol(), boundary: sourceImport ? null : latestBlueprintOperation(projectSession) }
      }
      const review = pending.current
      const filter = sourceImport && review.boundary
        ? { runId: sourceImport.runId, throughOperationId: await review.boundary }
        : sourceImport?.runId
      if (!reads.isLatest(request) || !isProjectSessionCurrent(projectSession)) return
      const [architecture, count] = await Promise.all([
        sourceImport?.hadArchitecture ?? readArchitecturePresence(projectSession),
        getBlueprintCount(projectSession, filter),
      ])
      if (!reads.isLatest(request) || !isProjectSessionCurrent(projectSession)) return
      if (architecture === false && count === 0) {
        pending.current = null
        setReminder(null)
        return
      }
      if (count === 0) review.boundary = null
      const blueprints = count === undefined ? undefined : count > 0
      setReminder({ reviewId: review.id, projectSession, architecture, blueprints })
    })
    return () => {
      off()
      reads.begin()
      pending.current = null
    }
  }, [session?.projectId, session?.projectPath, session?.leaseId, reads])
  if (!reminder || !sameProjectSessionContext(reminder.projectSession, session)) return null
  const { reviewId, ...notice } = reminder
  function dismiss() {
    if (pending.current?.id === reviewId) {
      reads.begin()
      pending.current = null
    }
    setReminder(current => current?.reviewId === reviewId ? null : current)
  }
  return { ...notice, dismiss }
}

export function useStageWorkRefresh(): void {
  const projectPath = useProjectStore(s => s.currentProject?.path)
  const epoch = useProjectStore(s => s.projectSessionEpoch)
  const workflowKey = useWorkflowStore(s => workflowRefreshKey(s.activeRuns, s.history, projectPath))
  const identity = projectPath === undefined ? null : `${projectPath}\n${epoch}`
  const refreshedIdentity = useRef<string | null | undefined>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const schedule = useRef(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = null
      void refreshStageWork(useLocaleStore.getState().text)
    }, 80)
  })

  useEffect(() => {
    if (refreshedIdentity.current !== identity) {
      refreshedIdentity.current = identity
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      void refreshStageWork(useLocaleStore.getState().text)
      return
    }
    if (identity !== null) schedule.current()
  }, [identity, workflowKey])

  useEffect(() => {
    const offArch = globalEventBus.on('ARCH_FILE_UPDATED', ({ projectSession }) => {
      if (isProjectSessionCurrent(projectSession)) schedule.current()
    })
    const offResource = globalEventBus.on('REFRESH_RESOURCE', ({ projectSession, resources }) => {
      if (!isProjectSessionCurrent(projectSession) || !shouldRefreshBlueprints(resources)) return
      stageWorkReads.begin()
      schedule.current()
    })
    const offPlanningRecovery = globalEventBus.on('PLANNING_RECOVERY_CHANGED', ({ projectSession }) => {
      if (isProjectSessionCurrent(projectSession)) schedule.current()
    })
    return () => {
      offArch()
      offResource()
      offPlanningRecovery()
      if (timer.current) clearTimeout(timer.current)
    }
  }, [])
}

export interface StageView {
  stages: StageStatus[]
  chapters: ChapterRow[]
  location: StageLocation | null
  landing: WorkStage | null
}

function runningKey(runs: readonly WorkflowRun[], projectPath: string | undefined): string {
  if (!projectPath) return ''
  return [...runningChapters(runs.filter(run => sameProjectPathKey(run.projectPath, projectPath)))].sort((a, b) => a - b).join(',')
}

export function useChapterGenerating(): boolean {
  const projectPath = useProjectStore(s => s.currentProject?.path)
  return useWorkflowStore(s => runningKey(s.activeRuns, projectPath) !== '')
}

function useActiveLocation(projectPath: string | undefined): StageLocation | null {
  const type = useEditorStore(s => s.tabs.find(tab => tab.id === s.activeTabId)?.type)
  const chapterNumber = useEditorStore(s => s.tabs.find(tab => tab.id === s.activeTabId)?.chapterNumber)
  const projectKey = useEditorStore(s => s.tabs.find(tab => tab.id === s.activeTabId)?.projectKey)
  return useMemo(() => projectPath && type && projectKey === projectPath ? locate({ type, chapterNumber }) : null,
    [projectPath, type, chapterNumber, projectKey])
}

const NO_STAGES: StageStatus[] = []
const NO_CHAPTERS: ChapterRow[] = []

export function useStageView(): StageView {
  const project = useProjectStore(s => s.currentProject)
  const work = useStageStore(s => s.work)
  const factsState = useStageStore(s => s.chapterFacts)
  const spineFacts = useStageStore(s => s.spineFacts)
  const draftsByChapter = useDraftStore(s => s.draftsByChapter)
  const draftSession = useDraftStore(s => s.dataProjectSession)
  const draftsLoading = useDraftStore(s => s.loading)
  const running = useWorkflowStore(s => runningKey(s.activeRuns, project?.path))
  const location = useActiveLocation(project?.path)
  const session = captureProjectSession(project)

  const currentWork = session && work && sameProjectSessionContext(work.session, session) ? work : null
  const drafts = session && sameProjectSessionContext(draftSession, session) ? draftsByChapter : null
  const chapterFacts = session && factsState && sameProjectSessionContext(factsState.session, session) ? factsState.byDraft : undefined
  const runningChapterSet = useMemo(() => new Set(running ? running.split(',').map(Number) : []), [running])

  const chapters = useMemo(() => currentWork && drafts
    ? deriveChapters({ blueprints: currentWork.blueprints, drafts, runningChapters: runningChapterSet, chapterFacts })
    : [], [currentWork, drafts, runningChapterSet, chapterFacts])
  const stages = useMemo(() => project && currentWork && drafts
    ? deriveStages({ config: project.novelConfig, architecture: currentWork.architecture, blueprints: currentWork.blueprints, drafts, runningChapters: runningChapterSet }, chapters)
    : [], [project, currentWork, drafts, runningChapterSet, chapters])
  const settled = Boolean(currentWork && drafts && !draftsLoading)
  const shown = Boolean(session && spineFacts && sameProjectSessionContext(spineFacts, session))
  return {
    stages: shown ? stages : NO_STAGES,
    chapters: shown ? chapters : NO_CHAPTERS,
    location,
    landing: settled ? landingStage(stages) : null,
  }
}

export function useLandingPage(view: StageView): void {
  const project = useProjectStore(s => s.currentProject)
  const landed = useRef<string | null>(null)
  useEffect(() => {
    const session = captureProjectSession(project)
    if (!project || !session) return
    const key = `${session.projectId}\n${session.leaseId}`
    if (landed.current === key) return
    if (useEditorStore.getState().tabs.some(tab => tab.projectKey === session.projectPath)) {
      landed.current = key
      return
    }
    if (missingSetup(project.novelConfig).length > 0) {
      landed.current = key
      land('setup')
      return
    }
    if (!view.landing) return
    landed.current = key
    land(view.landing)
  }, [project, view.landing])
}
