import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { caughtFailure, failureText, titledFallback } from '../../../i18n/app-errors'
import { errorLocaleForRun } from '../../../i18n/core'
import { ipc } from '../../../services/ipc-client'
import {
  createImportWorkflow,
  loadAuthorImportChapterNumbers,
} from '../../../services/workflows/import-workflow'
import { note } from '../../../shared/failure'
import type { ImportRunSnapshot } from '../../../shared/import-run'
import { LatestRequestGate } from '../../../shared/latest-request-gate'
import { projectSessionContextFromProject, sameProjectPathKey, sameProjectSessionContext } from '../../../shared/project-session-context'
import { currentInterfaceLocale } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore, type WorkflowRun } from '../../../stores/workflow-store'
import { randomUUID } from '../../../utils/id'
import { toast } from '../../ui/Toast'

const RESUME_IMPORT_FAILED = note(
  '无法从断点继续导入',
  'Could not resume the import from its checkpoint.',
  '中断箇所から取り込みを再開できませんでした。',
)

export function useResumeImportRun(run: WorkflowRun) {
  const projectId = useProjectStore(s => s.currentProject?.id)
  const projectPath = useProjectStore(s => s.currentProject?.path)
  const sessionLease = useProjectStore(s => s.currentProject?.sessionLease)
  const activeImport = useWorkflowStore(s => s.activeRuns.some(item => item.type === 'novel_import'))
  const importRunId = run.type === 'novel_import' ? (run.importRunId ?? run.id) : undefined
  const eligibleStatus = run.status === 'failed' || run.status === 'cancelled'

  const session = useMemo(() => {
    const current = projectId && projectPath && sessionLease
      ? projectSessionContextFromProject({ id: projectId, path: projectPath, sessionLease })
      : null
    if (!current || !sameProjectPathKey(run.projectPath, current.projectPath)) return null
    if (run.projectSession && !sameProjectSessionContext(run.projectSession, current)) return null
    return current
  }, [projectId, projectPath, sessionLease, run.projectPath, run.projectSession])

  const [loaded, setLoaded] = useState<{
    sessionKey: string
    runId: string
    snapshot: ImportRunSnapshot | null
  }>({ sessionKey: '', runId: '', snapshot: null })
  const [resuming, setResuming] = useState(false)
  const gate = useRef(new LatestRequestGate())
  const sessionKey = session ? `${session.projectId}:${session.leaseId}` : ''

  useEffect(() => {
    if (!eligibleStatus || !importRunId || !session) return
    const ticket = gate.current.begin()
    void ipc.invokeWithProjectSession(session, 'db:import-run-get', importRunId, run.projectPath)
      .then(snapshot => {
        if (gate.current.isLatest(ticket)) {
          setLoaded({ sessionKey, runId: importRunId, snapshot })
        }
      })
      .catch(() => {
        if (gate.current.isLatest(ticket)) {
          setLoaded({ sessionKey, runId: importRunId, snapshot: null })
        }
      })
  }, [eligibleStatus, importRunId, run.projectPath, session, sessionKey])

  const snapshot = loaded.sessionKey === sessionKey && loaded.runId === (importRunId ?? '')
    ? loaded.snapshot
    : null
  const canResume = Boolean(
    eligibleStatus
    && session
    && snapshot
    && snapshot.resumable === true
    && snapshot.status !== 'completed'
    && snapshot.stage !== 'parsing'
    && !activeImport,
  )

  const resume = useCallback(async () => {
    if (resuming || !canResume || !session || !snapshot) return
    setResuming(true)
    try {
      const authorChapterNumbers = snapshot.purpose === 'author-manuscript'
        ? await loadAuthorImportChapterNumbers(snapshot, session, run.projectPath)
        : undefined
      const latestProject = useProjectStore.getState().currentProject
      const latestSession = projectSessionContextFromProject(latestProject)
      if (!latestSession || !sameProjectSessionContext(session, latestSession)) return
      const workflow = createImportWorkflow({
        run: snapshot,
        projectPath: run.projectPath,
        projectSession: session,
        executionOwner: randomUUID(),
        authorChapterNumbers,
      })
      await useWorkflowStore.getState().startWorkflow(workflow, false)
    } catch (error) {
      toast.error(failureText(
        errorLocaleForRun(run.uiLocale, currentInterfaceLocale()),
        titledFallback(RESUME_IMPORT_FAILED, caughtFailure(error)),
      ))
    } finally {
      setResuming(false)
    }
  }, [canResume, resuming, run.projectPath, run.uiLocale, session, snapshot])

  return { canResume, resuming, resume, snapshot }
}
