import { useCallback, useEffect, useRef, useState } from 'react'
import { globalEventBus } from '../../../shared/event-bus'
import type { DatabaseChannels } from '../../../shared/ipc-channels'
import { LatestRequestGate } from '../../../shared/latest-request-gate'
import { useProjectStore } from '../../../stores/project-store'
import { ipc } from '../../../services/ipc-client'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../../project-session-gate'

type Blueprint = DatabaseChannels['db:blueprint-get']['return']

export function useChapterBlueprint(
  chapterNumber: number | undefined,
  projectKey: string,
): { blueprint: Blueprint | undefined; failed: boolean; reload: () => void } {
  const project = useProjectStore(s => s.currentProject)
  const session = captureProjectSession(project)
  const activeSession = session && isProjectSessionPath(session, projectKey) ? session : null
  const sessionId = activeSession ? `${activeSession.projectId}:${activeSession.leaseId}:${activeSession.projectPath}` : ''
  const scopeKey = chapterNumber === undefined || !activeSession
    ? ''
    : `${projectKey}:${activeSession.leaseId}:${chapterNumber}`
  const [state, setState] = useState<{ key: string; blueprint: Blueprint | undefined; failed: boolean }>({
    key: '',
    blueprint: undefined,
    failed: false,
  })
  const [version, setVersion] = useState(0)
  const reads = useRef(new LatestRequestGate())

  useEffect(() => globalEventBus.on('REFRESH_RESOURCE', ({ projectSession, resources }) => {
    if (
      isProjectSessionCurrent(projectSession)
      && isProjectSessionPath(projectSession, projectKey)
      && resources.some(kind => kind === 'blueprints' || kind === 'all')
    ) {
      setVersion(v => v + 1)
    }
  }), [projectKey])

  useEffect(() => {
    const gate = reads.current
    const token = gate.begin()
    if (chapterNumber === undefined) return
    const current = captureProjectSession(useProjectStore.getState().currentProject)
    if (!current || !isProjectSessionPath(current, projectKey)) return
    const key = `${projectKey}:${current.leaseId}:${chapterNumber}`
    void ipc.invokeWithProjectSession(current, 'db:blueprint-get', chapterNumber, current.projectPath)
      .then(next => {
        if (!gate.isLatest(token) || !isProjectSessionCurrent(current)) return
        setState({ key, blueprint: next, failed: false })
      })
      .catch(() => {
        if (!gate.isLatest(token) || !isProjectSessionCurrent(current)) return
        setState({ key, blueprint: undefined, failed: true })
      })
    return () => {
      gate.begin()
    }
  }, [chapterNumber, projectKey, sessionId, version])

  const reload = useCallback(() => setVersion(v => v + 1), [])

  if (!scopeKey || state.key !== scopeKey) {
    return { blueprint: undefined, failed: false, reload }
  }
  return { blueprint: state.blueprint, failed: state.failed, reload }
}
