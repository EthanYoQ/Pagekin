import { useCallback, useEffect, useRef, useState } from 'react'
import { globalEventBus } from '../../../shared/event-bus'
import { sameProjectSessionContext } from '../../../shared/project-session-context'
import { useProjectStore } from '../../../stores/project-store'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useWorkflowStore, workflowResourceConflictMessage } from '../../../stores/workflow-store'
import {
  loadFinalizedChaptersWithoutBlueprint,
  type FinalizedChapterWithoutBlueprint,
} from '../../../services/finalized-blueprint-inference'
import { createFinalizedBlueprintInferenceWorkflow } from '../../../services/workflows/finalized-blueprint-inference-workflow'
import { caughtFailure, failureText } from '../../../i18n/app-errors'
import { note } from '../../../shared/failure'
import { currentProjectSessionForPath, isCurrentProjectSession } from '../../editor/use-chapter-blueprints'
import { randomUUID } from '../../../utils/id'

export function useFinalizedBlueprintInference(projectKey: string) {
  const locale = useLocaleStore(state => state.locale)
  const currentProject = useProjectStore(state => state.currentProject)
  const sessionKey = currentProject
    ? `${currentProject.id}:${currentProject.sessionLease}:${currentProject.path}`
    : ''
  const running = useWorkflowStore(state => state.activeRuns.some(
    run => run.type === 'finalized_blueprint_inference' && run.projectPath === projectKey,
  ))
  const [chapters, setChapters] = useState<FinalizedChapterWithoutBlueprint[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [launching, setLaunching] = useState(false)
  const [launchError, setLaunchError] = useState<string | null>(null)
  const requestGate = useRef(0)

  const reload = useCallback(async (): Promise<FinalizedChapterWithoutBlueprint[]> => {
    const session = currentProjectSessionForPath(projectKey)
    const gate = ++requestGate.current
    if (!session) {
      setChapters([])
      setError(null)
      setLoading(false)
      return []
    }
    setLoading(true)
    try {
      const list = await loadFinalizedChaptersWithoutBlueprint(session, projectKey)
      if (gate !== requestGate.current) return list
      if (isCurrentProjectSession(session)) {
        setChapters(list)
        setError(null)
      }
      return list
    } catch (err) {
      if (gate === requestGate.current && isCurrentProjectSession(session)) {
        setChapters([])
        setError(failureText(currentInterfaceLocale(), caughtFailure(err), { fallback: note(
          '读取缺蓝图的定稿章失败，请重试。',
          'Could not read finalized chapters without a blueprint. Try again.',
          'ブループリントのない定稿章を読み込めませんでした。もう一度お試しください。',
        ) }))
      }
      return []
    } finally {
      if (gate === requestGate.current) setLoading(false)
    }
  }, [projectKey])

  useEffect(() => {
    let mounted = true
    Promise.resolve().then(() => { if (mounted) void reload() })
    return () => { mounted = false }
  }, [reload, sessionKey])

  useEffect(() => {
    const offRefresh = globalEventBus.on('REFRESH_RESOURCE', payload => {
      const session = currentProjectSessionForPath(projectKey)
      if (!session || !sameProjectSessionContext(payload.projectSession, session)) return
      void reload()
    })
    const offWorkflow = globalEventBus.on('WORKFLOW_COMPLETE', payload => {
      const session = currentProjectSessionForPath(projectKey)
      if (!session || !sameProjectSessionContext(payload.projectSession, session)) return
      void reload()
    })
    const offFinalize = globalEventBus.on('FINALIZE_COMPLETE', payload => {
      const session = currentProjectSessionForPath(projectKey)
      if (!session || !sameProjectSessionContext(payload.projectSession, session)) return
      void reload()
    })
    const offDeletion = globalEventBus.on('CHAPTER_DELETION_UPDATED', payload => {
      const session = currentProjectSessionForPath(projectKey)
      if (!session || !sameProjectSessionContext(payload.projectSession, session)) return
      void reload()
    })
    return () => {
      offRefresh()
      offWorkflow()
      offFinalize()
      offDeletion()
    }
  }, [projectKey, reload])

  const open = useCallback(() => {
    setLaunchError(null)
    setDialogOpen(true)
    void reload()
  }, [reload])

  const close = useCallback(() => {
    setDialogOpen(false)
    setLaunchError(null)
  }, [])

  const confirm = useCallback(async (confirmed: readonly FinalizedChapterWithoutBlueprint[]) => {
    const session = currentProjectSessionForPath(projectKey)
    if (!session) {
      setLaunchError(useLocaleStore.getState().text(
        '项目会话已切换，未启动蓝图反推。',
        'The project changed, so blueprint inference was not started.',
        'プロジェクトのセッションが切り替わったため、ブループリントの推定を開始しませんでした。',
      ))
      return
    }
    const numbers = confirmed.map(chapter => chapter.chapterNumber)
    if (numbers.length === 0) return
    setLaunching(true)
    setLaunchError(null)
    try {
      const runId = randomUUID()
      const definition = createFinalizedBlueprintInferenceWorkflow(
        { chapterNumbers: numbers },
        projectKey,
        session,
        locale,
      )
      const conflict = useWorkflowStore.getState().getResourceConflict(definition)
      if (conflict) {
        setLaunchError(workflowResourceConflictMessage(locale, conflict.title))
        return
      }
      const completion = useWorkflowStore.getState().startWorkflow({ ...definition, runId })
      void completion.catch(error => {
        useWorkflowStore.getState().addLog(
          'error',
          failureText(currentInterfaceLocale(), caughtFailure(error), { fallback: note(
            '蓝图反推启动后异常',
            'Blueprint inference failed after it started.',
            'ブループリントの推定は開始後に失敗しました。',
          ) }),
          locale,
        )
      })
      const state = useWorkflowStore.getState()
      const registered = state.activeRuns.find(run => run.id === runId)
        ?? state.history.find(run => run.id === runId)
      if (!registered) {
        setLaunchError(useLocaleStore.getState().text(
          '工作流没有启动，请重试。',
          'The workflow did not start. Try again.',
          'ワークフローを開始できませんでした。もう一度お試しください。',
        ))
        return
      }
      if (registered.status === 'failed') {
        setLaunchError(failureText(currentInterfaceLocale(), registered.failure, { fallback: note(
          '启动蓝图反推失败，请重试。',
          'Could not start blueprint inference. Try again.',
          'ブループリントの推定を開始できませんでした。もう一度お試しください。',
        ) }))
        return
      }
      setDialogOpen(false)
    } catch (err) {
      setLaunchError(failureText(currentInterfaceLocale(), caughtFailure(err), { fallback: note(
        '启动蓝图反推失败，请重试。',
        'Could not start blueprint inference. Try again.',
        'ブループリントの推定を開始できませんでした。もう一度お試しください。',
      ) }))
    } finally {
      setLaunching(false)
    }
  }, [projectKey, locale])

  return {
    chapters,
    loading,
    error,
    dialogOpen,
    open,
    close,
    confirm,
    launching,
    launchError,
    running,
    reload,
  }
}
