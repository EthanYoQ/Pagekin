import { useCallback, useEffect, useState } from 'react'
import { ignoreFailure } from '../../../shared/ignore-failure'
import { globalEventBus } from '../../../shared/event-bus'
import type { CharacterRosterEntry } from '../../../shared/character-roster'
import type { StorySecret } from '../../../shared/story-secrets'
import { ipc } from '../../../services/ipc-client'
import { currentInterfaceLocale } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { caughtFailure, failureText, resultFailure } from '../../../i18n/app-errors'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../../project-session-gate'

type SecretsListener = (projectKey: string, secrets: StorySecret[]) => void
const listeners = new Set<SecretsListener>()

function broadcastSecrets(projectKey: string, secrets: StorySecret[]) {
  for (const listener of listeners) listener(projectKey, secrets)
}

export function useStorySecrets(projectKey: string, options?: { includeCharacters?: boolean }) {
  const includeCharacters = options?.includeCharacters ?? false
  const sessionLease = useProjectStore(s => s.currentProject?.sessionLease)
  const [secrets, setSecrets] = useState<StorySecret[]>([])
  const [characters, setCharacters] = useState<CharacterRosterEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const currentSession = useCallback(() => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    return session && isProjectSessionPath(session, projectKey) ? session : null
  }, [projectKey])

  useEffect(() => {
    const session = currentSession()
    if (!session) return
    let active = true
    const applies = () => active && isProjectSessionCurrent(session)
    const runFetch = () => {
      void Promise.all([
        ignoreFailure('story secrets unavailable', () =>
          ipc.invokeWithProjectSession(session, 'db:story-secrets-get', session.projectPath)),
        includeCharacters
          ? ignoreFailure('character roster unavailable for story secrets', () =>
              ipc.invokeWithProjectSession(session, 'db:character-roster-read', session.projectPath))
          : Promise.resolve(null),
      ]).then(([loadedSecrets, loadedRoster]) => {
        if (!applies()) return
        if (loadedSecrets) setSecrets(loadedSecrets)
        if (includeCharacters && loadedRoster && (loadedRoster.status === 'ready' || loadedRoster.status === 'empty')) {
          setCharacters(loadedRoster.entries.filter(entry => Boolean(entry.characterId)))
        }
        setError(null)
        setLoading(false)
      })
    }
    runFetch()
    const onBroadcast: SecretsListener = (targetKey, nextSecrets) => {
      if (active && targetKey === projectKey) setSecrets(nextSecrets)
    }
    listeners.add(onBroadcast)
    const unsubscribe = globalEventBus.on('REFRESH_RESOURCE', ({ projectSession, resources }) => {
      if (!applies() || !isProjectSessionCurrent(projectSession)) return
      if (resources.some(kind => kind === 'all' || (includeCharacters && kind === 'characterCards'))) {
        runFetch()
      }
    })
    return () => {
      active = false
      listeners.delete(onBroadcast)
      unsubscribe()
    }
  }, [currentSession, includeCharacters, projectKey, sessionLease])

  const saveSecrets = useCallback(async (nextSecrets: StorySecret[]): Promise<boolean> => {
    const session = currentSession()
    if (!session) return false
    setSaving(true)
    setError(null)
    try {
      const result = await ipc.invokeWithProjectSession(session, 'db:story-secrets-save', nextSecrets, session.projectPath)
      if (!isProjectSessionCurrent(session)) return false
      if (!result.success) {
        setError(failureText(currentInterfaceLocale(), resultFailure(result)))
        return false
      }
      const persisted = result.secrets ?? nextSecrets
      setSecrets(persisted)
      broadcastSecrets(projectKey, persisted)
      return true
    } catch (caught) {
      if (isProjectSessionCurrent(session)) {
        setError(failureText(currentInterfaceLocale(), caughtFailure(caught)))
      }
      return false
    } finally {
      if (isProjectSessionCurrent(session)) setSaving(false)
    }
  }, [currentSession, projectKey])

  return { secrets, characters, loading, saving, error, saveSecrets, clearError: () => setError(null) }
}
