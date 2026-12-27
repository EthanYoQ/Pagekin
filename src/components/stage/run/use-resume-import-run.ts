import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { authorError, caughtFailure, failureText, resultFailure, titledFallback } from '../../../i18n/app-errors'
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
import { useLayoutStore } from '../../../stores/layout-store'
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

export type ImportResumeMode = 'direct' | 'finalize-parsing' | 'open-dialog'

function resumeModeOf(snapshot: ImportRunSnapshot): ImportResumeMode {
  if (snapshot.stage !== 'parsing') return 'direct'
  const completed = snapshot.progressCompleted ?? snapshot.completedSources ?? 0
  const total = snapshot.progressTotal ?? snapshot.totalSources ?? 0
  return total >= 1 && completed === total ? 'finalize-parsing' : 'open-dialog'
}

function isStillSessionAndIdle(session: NonNullable<ReturnType<typeof projectSessionContextFromProject>>): boolean {
  const latestProject = useProjectStore.getState().currentProject
  const latestSession = projectSessionContextFromProject(latestProject)
  if (!latestSession || !sameProjectSessionContext(session, latestSession)) return false
  return !useWorkflowStore.getState().activeRuns.some(item => item.type === 'novel_import')
}

function buildResumeRequest(snapshot: ImportRunSnapshot, runId = snapshot.id) {
  if (snapshot.purpose !== 'reference') {
    return {
      runId,
      purpose: snapshot.purpose,
      styleOnly: snapshot.styleOnly,
      moduleOptions: {
        authorInference: snapshot.authorInference,
        skipStyle: snapshot.skipStyle,
        skipGlobal: snapshot.skipGlobal,
        skipBlueprints: snapshot.skipBlueprints,
      },
    }
  }
  return {
    runId,
    purpose: snapshot.purpose,
    styleOnly: snapshot.styleOnly,
    moduleOptions: {
      styleOnly: snapshot.styleOnly,
      referenceIsolated: snapshot.referenceIsolated,
      skipKnowledge: snapshot.skipKnowledge,
      skipStyle: snapshot.skipStyle,
      skipGlobal: snapshot.skipGlobal,
      skipBlueprints: snapshot.skipBlueprints,
    },
  }
}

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
  const resumingRef = useRef(false)
  const gate = useRef(new LatestRequestGate())
  const sessionKey = session ? `${session.projectId}:${session.leaseId}` : ''

  useEffect(() => {
    if (!eligibleStatus || !importRunId || !session || activeImport) return
    const ticket = gate.current.begin()
    void ipc.invokeWithProjectSession(session, 'db:import-run-list-resumable', run.projectPath)
      .then(runs => {
        if (!gate.current.isLatest(ticket)) return
        const match = Array.isArray(runs)
          ? (runs.find(candidate => candidate.id === importRunId) ?? null)
          : null
        setLoaded({ sessionKey, runId: importRunId, snapshot: match })
      })
      .catch(() => {
        if (gate.current.isLatest(ticket)) {
          setLoaded({ sessionKey, runId: importRunId, snapshot: null })
        }
      })
  }, [activeImport, eligibleStatus, importRunId, run.projectPath, session, sessionKey])

  const snapshot = loaded.sessionKey === sessionKey && loaded.runId === (importRunId ?? '')
    ? loaded.snapshot
    : null
  const resumeMode: ImportResumeMode = snapshot ? resumeModeOf(snapshot) : 'direct'
  const canResume = Boolean(
    eligibleStatus
    && session
    && snapshot
    && snapshot.resumable === true
    && snapshot.status !== 'completed'
    && !activeImport,
  )

  const resume = useCallback(async () => {
    if (resumingRef.current || !canResume || !session || !snapshot || !importRunId) return
    if (resumeMode === 'open-dialog') {
      useLayoutStore.getState().openImportNovel(buildResumeRequest(snapshot))
      return
    }
    resumingRef.current = true
    setResuming(true)
    try {
      const resumableList = await ipc.invokeWithProjectSession(session, 'db:import-run-list-resumable', run.projectPath)
      if (!isStillSessionAndIdle(session)) return
      const listed = Array.isArray(resumableList)
        ? resumableList.find(candidate => candidate.id === importRunId)
        : undefined
      const fresh = await ipc.invokeWithProjectSession(session, 'db:import-run-get', importRunId, run.projectPath)
      if (!isStillSessionAndIdle(session)) return
      if (!listed || !fresh || !fresh.resumable || fresh.status === 'completed') {
        setLoaded({ sessionKey, runId: importRunId, snapshot: null })
        return
      }
      let targetRun = fresh
      if (fresh.stage === 'parsing') {
        if (resumeModeOf(fresh) === 'open-dialog') {
          useLayoutStore.getState().openImportNovel(buildResumeRequest(fresh))
          return
        }
        const finalized = await ipc.invokeWithProjectSession(session, 'db:import-run-finalize-parsing', fresh.id, run.projectPath)
        if (!isStillSessionAndIdle(session)) return
        if (!finalized.success || !finalized.preparation) {
          throw authorError(
            errorLocaleForRun(run.uiLocale, currentInterfaceLocale()),
            titledFallback(RESUME_IMPORT_FAILED, resultFailure(finalized)),
          )
        }
        if (finalized.preparation.classification === 'new' && finalized.preparation.run) {
          targetRun = finalized.preparation.run
        } else {
          const targetSnapshot = finalized.preparation.run ?? fresh
          useLayoutStore.getState().openImportNovel(buildResumeRequest(targetSnapshot, targetSnapshot.id))
          return
        }
      }
      const authorChapterNumbers = targetRun.purpose === 'author-manuscript'
        ? await loadAuthorImportChapterNumbers(targetRun, session, run.projectPath)
        : undefined
      if (!isStillSessionAndIdle(session)) return
      const verifiedList = await ipc.invokeWithProjectSession(session, 'db:import-run-list-resumable', run.projectPath)
      if (!isStillSessionAndIdle(session)) return
      if (!Array.isArray(verifiedList) || !verifiedList.some(candidate => candidate.id === targetRun.id)) {
        setLoaded({ sessionKey, runId: importRunId, snapshot: null })
        return
      }
      const workflow = createImportWorkflow({
        run: targetRun,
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
      resumingRef.current = false
      setResuming(false)
    }
  }, [canResume, importRunId, resumeMode, run.projectPath, run.uiLocale, session, sessionKey, snapshot])

  return { canResume, resuming, resumeMode, purpose: snapshot?.purpose ?? null, resume }
}
