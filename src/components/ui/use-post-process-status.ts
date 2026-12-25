import { useCallback, useEffect, useRef, useState } from 'react'
import { useProjectStore } from '../../stores/project-store'
import { useWorkflowStore } from '../../stores/workflow-store'
import { readPostProcessStatus, type PostProcessStatus } from '../../services/workflows/workflow-utils'
import { globalEventBus } from '../../shared/event-bus'
import { sameProjectSessionContext } from '../../shared/project-session-context'
import { captureProjectSession, isProjectSessionCurrent } from '../project-session-gate'

export type StepPresentation = 'success' | 'pending' | 'failed'

export interface PostProcessStatusSnapshot {
  status: PostProcessStatus | null
  loading: boolean
  refreshing: boolean
  steps: Array<{ key: string; step: PostProcessStatus['steps'][string]; presentation: StepPresentation }>
}

export function getStepPresentation(step: PostProcessStatus['steps'][string]): StepPresentation {
  if (step.ok) return 'success'

  const hasFailureEvidence = Number(step.attemptCount) > 0
    || Boolean(step.error?.trim())
    || Boolean(step.lastAttemptAt?.trim())
    || Boolean(step.completedAt?.trim())

  return hasFailureEvidence ? 'failed' : 'pending'
}

export function usePostProcessStatus(scope: string, busy = false, enabled = true): PostProcessStatusSnapshot {
  const project = useProjectStore(s => s.currentProject)
  const scopeKey = `${project?.path ?? ''}:${project?.sessionLease ?? ''}:${scope}`
  const [snapshot, setSnapshot] = useState<{ key: string; status: PostProcessStatus | null }>({
    key: '',
    status: null,
  })
  const [refreshing, setRefreshing] = useState(false)
  const latestRead = useRef(0)

  const loadStatus = useCallback(async () => {
    if (!enabled) return
    const read = ++latestRead.current
    const projectSession = captureProjectSession(project)
    const key = projectSession ? `${projectSession.projectPath}:${projectSession.leaseId}:${scope}` : scopeKey
    const s = projectSession && await readPostProcessStatus(projectSession.projectPath, scope, projectSession)
    if (read !== latestRead.current) return
    setRefreshing(false)
    if (!projectSession || !isProjectSessionCurrent(projectSession)) return
    setSnapshot({ key, status: s })
  }, [enabled, project, scope, scopeKey])

  useEffect(() => {
    if (!enabled) {
      latestRead.current++
      return
    }
    const init = async () => {
      await loadStatus()
    }
    void init()
  }, [enabled, loadStatus])

  useEffect(() => {
    if (!enabled) return
    const matchesCurrentProject = (eventSession: Parameters<typeof sameProjectSessionContext>[0]) => {
      const projectSession = captureProjectSession(project)
      return Boolean(projectSession && sameProjectSessionContext(projectSession, eventSession))
    }
    const unsub1 = globalEventBus.on('FINALIZE_COMPLETE', ({ projectSession }) => {
      if (matchesCurrentProject(projectSession)) void loadStatus()
    })
    const unsub2 = globalEventBus.on('WORKFLOW_COMPLETE', ({ projectSession }) => {
      if (matchesCurrentProject(projectSession)) void loadStatus()
    })
    const unsub3 = globalEventBus.on('POST_PROCESS_UPDATED', ({ projectSession, scope: eventScope }) => {
      if (eventScope === scope && matchesCurrentProject(projectSession)) void loadStatus()
    })
    return () => { unsub1(); unsub2(); unsub3() }
  }, [enabled, loadStatus, project, scope])

  useEffect(() => {
    if (!enabled) return
    return useWorkflowStore.subscribe(({ history }, previous) => {
      if (history[0] !== previous.history[0]) void loadStatus()
    })
  }, [enabled, loadStatus])

  const wasBusy = useRef(busy)
  useEffect(() => {
    if (!enabled) {
      wasBusy.current = false
      return
    }
    if (wasBusy.current && !busy) {
      const reloadAfterBusy = async () => {
        setRefreshing(true)
        await loadStatus()
      }
      void reloadAfterBusy()
    }
    wasBusy.current = busy
  }, [busy, enabled, loadStatus])

  if (!enabled) {
    return { status: null, loading: false, refreshing: false, steps: [] }
  }

  const currentLoaded = snapshot.key === scopeKey
  const status = currentLoaded ? snapshot.status : null
  const loading = !currentLoaded
  const steps = status
    ? Object.entries(status.steps).map(([key, step]) => ({ key, step, presentation: getStepPresentation(step) }))
    : []
  return { status, loading, refreshing, steps }
}
