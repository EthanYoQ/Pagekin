import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { refreshRetryRunId, type FinalizationGenerationRecovery } from '../../../shared/finalization-generation'
import type { RegenerableFinalizationStepKey } from '../../../shared/finalization-step-error'
import { globalEventBus } from '../../../shared/event-bus'
import { LatestRequestGate } from '../../../shared/latest-request-gate'
import { sameProjectPathKey, sameProjectSessionContext } from '../../../shared/project-session-context'
import { ipc } from '../../../services/ipc-client'
import { getChapterFinalizeScope } from '../../../services/workflows/workflow-utils'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore } from '../../../stores/workflow-store'
import { captureProjectSession, isProjectSessionCurrent } from '../../project-session-gate'

export type StepRefreshOverlay =
  | { state: 'running'; runId?: string; cancelling?: boolean }
  | { state: 'failed'; failureCode: string | null; retryRunId?: string }
  | { state: 'cancelled'; retryRunId: string }

type RecoveriesByStep = Partial<Record<RegenerableFinalizationStepKey, FinalizationGenerationRecovery | null>>

const EMPTY_RECOVERIES: RecoveriesByStep = {}

export function usePostProcessRegenerationState(options: {
  chapterNumber: number
  draftId: number | undefined
}) {
  const { chapterNumber, draftId } = options
  const project = useProjectStore(s => s.currentProject)
  const activeRuns = useWorkflowStore(s => s.activeRuns)
  const latestHistory = useWorkflowStore(s => s.history[0])
  const scopeKey = `${project?.path ?? ''}:${project?.sessionLease ?? ''}:${draftId ?? ''}`
  const [snapshot, setSnapshot] = useState<{
    key: string
    sourceValid: boolean
    recoveries: RecoveriesByStep
  }>({
    key: scopeKey,
    sourceValid: false,
    recoveries: EMPTY_RECOVERIES,
  })
  const gate = useRef(new LatestRequestGate())

  const activeByStep = useMemo(() => {
    const projectPath = project?.path
    const currentSession = captureProjectSession(project)
    const map: Partial<Record<RegenerableFinalizationStepKey, { runId: string; cancelling: boolean }>> = {}
    if (!projectPath) return map
    for (const run of activeRuns) {
      if (!sameProjectPathKey(run.projectPath, projectPath)) continue
      if (currentSession && run.projectSession && !sameProjectSessionContext(currentSession, run.projectSession)) continue
      if (run.postProcessRegeneration?.chapterNumber !== chapterNumber) continue
      map[run.postProcessRegeneration.stepKey] = {
        runId: run.id,
        cancelling: run.status === 'cancelling',
      }
    }
    return map
  }, [activeRuns, chapterNumber, project])

  const activeSignature = `${activeByStep.chapter_notes?.runId ?? ''}:${activeByStep.chapter_notes?.cancelling ?? ''}|${activeByStep.character_cards?.runId ?? ''}:${activeByStep.character_cards?.cancelling ?? ''}`

  const load = useCallback(async () => {
    const token = gate.current.begin()
    if (draftId === undefined) return
    const session = captureProjectSession(project)
    if (!session) return
    const key = `${session.projectPath}:${session.leaseId}:${draftId}`
    try {
      const sourceRead = await ipc.invokeWithProjectSession(session, 'db:continuity-read-source', draftId, session.projectPath)
      if (!gate.current.isLatest(token) || !isProjectSessionCurrent(session)) return
      if (sourceRead.status !== 'valid') {
        setSnapshot({ key, sourceValid: false, recoveries: EMPTY_RECOVERIES })
        return
      }
      const { source } = sourceRead.snapshot
      const [notes, cards] = await Promise.all([
        ipc.invokeWithProjectSession(session, 'finalization-generation:read', { slot: { source, stepKey: 'chapter_notes' } }),
        ipc.invokeWithProjectSession(session, 'finalization-generation:read', { slot: { source, stepKey: 'character_cards' } }),
      ])
      if (!gate.current.isLatest(token) || !isProjectSessionCurrent(session)) return
      setSnapshot({
        key,
        sourceValid: true,
        recoveries: { chapter_notes: notes, character_cards: cards },
      })
    } catch {
      if (!gate.current.isLatest(token)) return
      setSnapshot({ key, sourceValid: false, recoveries: EMPTY_RECOVERIES })
    }
  }, [draftId, project])

  useEffect(() => {
    const refresh = async () => {
      await load()
    }
    void refresh()
  }, [load, activeSignature, latestHistory])

  useEffect(() => {
    if (draftId === undefined) return
    const matches = (eventSession: Parameters<typeof sameProjectSessionContext>[0]) => {
      const session = captureProjectSession(project)
      return Boolean(session && sameProjectSessionContext(session, eventSession))
    }
    const offFinalize = globalEventBus.on('FINALIZE_COMPLETE', ({ projectSession }) => {
      if (matches(projectSession)) void load()
    })
    const offWorkflow = globalEventBus.on('WORKFLOW_COMPLETE', ({ projectSession }) => {
      if (matches(projectSession)) void load()
    })
    const offPostProcess = globalEventBus.on('POST_PROCESS_UPDATED', ({ projectSession, scope }) => {
      if (matches(projectSession) && scope === getChapterFinalizeScope(chapterNumber)) void load()
    })
    const offRefresh = globalEventBus.on('REFRESH_RESOURCE', ({ projectSession, resources }) => {
      if (matches(projectSession) && (resources.includes('characterCards') || resources.includes('all'))) void load()
    })
    return () => {
      offFinalize()
      offWorkflow()
      offPostProcess()
      offRefresh()
    }
  }, [chapterNumber, draftId, load, project])

  const current = snapshot.key === scopeKey
    ? snapshot
    : { key: scopeKey, sourceValid: false, recoveries: EMPTY_RECOVERIES }

  const overlays = useMemo(() => {
    const result: Partial<Record<RegenerableFinalizationStepKey, StepRefreshOverlay>> = {}
    for (const stepKey of ['chapter_notes', 'character_cards'] as const) {
      const active = activeByStep[stepKey]
      if (active) {
        result[stepKey] = { state: 'running', runId: active.runId, cancelling: active.cancelling }
        continue
      }
      const recovery = current.recoveries[stepKey]
      const latestRefresh = recovery?.latestRefresh
      if (!latestRefresh) continue
      if (latestRefresh.state === 'running') {
        result[stepKey] = { state: 'running', runId: latestRefresh.view.handle.runId }
      } else if (latestRefresh.state === 'cancelled') {
        result[stepKey] = { state: 'cancelled', retryRunId: latestRefresh.view.handle.runId }
      } else {
        const retryRunId = refreshRetryRunId(recovery)
        result[stepKey] = {
          state: 'failed',
          failureCode: latestRefresh.failureCode,
          ...(retryRunId ? { retryRunId } : {}),
        }
      }
    }
    return result
  }, [activeByStep, current.recoveries])

  return {
    sourceValid: current.sourceValid,
    recoveries: current.recoveries,
    overlays,
    reload: load,
  }
}
