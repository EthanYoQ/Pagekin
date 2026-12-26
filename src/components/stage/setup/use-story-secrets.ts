import { useCallback, useEffect, useRef, useState } from 'react'
import { ignoreFailure } from '../../../shared/ignore-failure'
import { globalEventBus } from '../../../shared/event-bus'
import { projectPathKey } from '../../../shared/project-session-context'
import type { CharacterRosterEntry } from '../../../shared/character-roster'
import type { StorySecret, StorySecretVisibility } from '../../../shared/story-secrets'
import { ipc } from '../../../services/ipc-client'
import { currentInterfaceLocale } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { caughtFailure, failureText, resultFailure } from '../../../i18n/app-errors'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../../project-session-gate'

export type StorySecretsStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface SecretDraft {
  id: string | null
  title: string
  truth: string
  visibility: StorySecretVisibility
  knownByCharacterIds: string[]
  revealChapter: string
}

type SecretsListener = (projectKey: string, leaseId: string, secrets: StorySecret[]) => void
type DraftListener = () => void

const listeners = new Set<SecretsListener>()
const draftListeners = new Set<DraftListener>()
const retainedDrafts = new Map<string, { leaseId: string; draft: SecretDraft }>()

function draftKey(projectKey: string): string {
  return projectPathKey(projectKey) ?? projectKey
}

function notifyDraftListeners() {
  for (const listener of draftListeners) listener()
}

useProjectStore.subscribe(state => {
  const activeLease = state.currentProject?.sessionLease
  let changed = false
  for (const [key, entry] of retainedDrafts) {
    if (!activeLease || entry.leaseId !== activeLease) {
      retainedDrafts.delete(key)
      changed = true
    }
  }
  if (changed) notifyDraftListeners()
})

export function getRetainedStorySecretDraft(projectKey: string, leaseId: string | undefined): SecretDraft | null {
  if (!leaseId) return null
  const entry = retainedDrafts.get(draftKey(projectKey))
  if (!entry || entry.leaseId !== leaseId) return null
  return entry.draft
}

export function setRetainedStorySecretDraft(
  projectKey: string,
  leaseId: string | undefined,
  draft: SecretDraft | null,
): void {
  const key = draftKey(projectKey)
  if (!leaseId || draft === null) {
    if (retainedDrafts.delete(key)) notifyDraftListeners()
    return
  }
  retainedDrafts.set(key, { leaseId, draft })
  notifyDraftListeners()
}

export function clearRetainedStorySecretDrafts(): void {
  if (retainedDrafts.size === 0) return
  retainedDrafts.clear()
  notifyDraftListeners()
}

export function useHasRetainedStorySecretDraft(projectKey: string): boolean {
  const sessionLease = useProjectStore(s => s.currentProject?.sessionLease)
  const [hasDraft, setHasDraft] = useState(() => getRetainedStorySecretDraft(projectKey, sessionLease) !== null)
  useEffect(() => {
    const sync = () => setHasDraft(getRetainedStorySecretDraft(projectKey, sessionLease) !== null)
    sync()
    draftListeners.add(sync)
    return () => {
      draftListeners.delete(sync)
    }
  }, [projectKey, sessionLease])
  return hasDraft
}

function broadcastSecrets(projectKey: string, leaseId: string, secrets: StorySecret[]) {
  const normalizedTarget = projectPathKey(projectKey) ?? projectKey
  for (const listener of listeners) listener(normalizedTarget, leaseId, secrets)
}

interface StorySecretsState {
  scopeKey: string
  secrets: StorySecret[]
  characters: CharacterRosterEntry[]
  status: StorySecretsStatus
  saving: boolean
  error: string | null
}

function emptyState(scopeKey: string, hasSession: boolean): StorySecretsState {
  return {
    scopeKey,
    secrets: [],
    characters: [],
    status: hasSession ? 'loading' : 'idle',
    saving: false,
    error: null,
  }
}

export function useStorySecrets(projectKey: string, options?: { includeCharacters?: boolean }) {
  const includeCharacters = options?.includeCharacters ?? false
  const sessionLease = useProjectStore(s => s.currentProject?.sessionLease)
  const scopeKey = `${projectPathKey(projectKey) ?? projectKey}\0${sessionLease ?? ''}`

  const currentSession = useCallback(() => {
    const session = captureProjectSession(useProjectStore.getState().currentProject)
    return session && isProjectSessionPath(session, projectKey) ? session : null
  }, [projectKey])

  const [state, setState] = useState<StorySecretsState>(() => emptyState(scopeKey, currentSession() !== null))
  const requestSeqRef = useRef(0)
  const activeRef = useRef(false)

  const current = state.scopeKey === scopeKey ? state : emptyState(scopeKey, currentSession() !== null)

  const loadForSession = useCallback((
    session: NonNullable<ReturnType<typeof captureProjectSession>>,
    targetScopeKey: string,
    isMounted: () => boolean,
    markLoading: boolean,
  ) => {
    const seq = ++requestSeqRef.current
    const applies = () => isMounted() && isProjectSessionCurrent(session) && requestSeqRef.current === seq
    if (markLoading) {
      setState(previous => ({
        ...(previous.scopeKey === targetScopeKey ? previous : emptyState(targetScopeKey, true)),
        status: 'loading',
        error: null,
      }))
    }
    const secretsPromise = ipc.invokeWithProjectSession(session, 'db:story-secrets-get', session.projectPath)
    const rosterPromise = includeCharacters
      ? ignoreFailure('character roster unavailable for story secrets', () =>
          ipc.invokeWithProjectSession(session, 'db:character-roster-read', session.projectPath))
      : Promise.resolve(null)
    void Promise.all([
      secretsPromise.then(
        value => ({ ok: true as const, value }),
        caught => ({ ok: false as const, caught }),
      ),
      rosterPromise,
    ]).then(([secretsResult, loadedRoster]) => {
      if (!applies()) return
      setState(previous => {
        const base = previous.scopeKey === targetScopeKey ? previous : emptyState(targetScopeKey, true)
        const nextCharacters = includeCharacters && loadedRoster && (loadedRoster.status === 'ready' || loadedRoster.status === 'empty')
          ? loadedRoster.entries.filter(entry => Boolean(entry.characterId))
          : base.characters
        if (!secretsResult.ok) {
          return {
            ...base,
            characters: nextCharacters,
            status: 'error',
            error: failureText(currentInterfaceLocale(), caughtFailure(secretsResult.caught)),
          }
        }
        return {
          ...base,
          secrets: secretsResult.value,
          characters: nextCharacters,
          status: 'ready',
          error: null,
        }
      })
    })
  }, [includeCharacters])

  useEffect(() => {
    activeRef.current = true
    requestSeqRef.current += 1
    const session = currentSession()
    if (!session) {
      return () => {
        activeRef.current = false
      }
    }
    let active = true
    const isEffectMounted = () => active && activeRef.current
    loadForSession(session, scopeKey, isEffectMounted, false)

    const normalizedKey = projectPathKey(projectKey) ?? projectKey
    const onBroadcast: SecretsListener = (targetKey, leaseId, nextSecrets) => {
      if (!isEffectMounted() || targetKey !== normalizedKey || leaseId !== session.leaseId) return
      requestSeqRef.current += 1
      setState(previous => ({
        ...(previous.scopeKey === scopeKey ? previous : emptyState(scopeKey, true)),
        secrets: nextSecrets,
        status: 'ready',
        error: null,
      }))
    }
    listeners.add(onBroadcast)
    const unsubscribe = globalEventBus.on('REFRESH_RESOURCE', ({ projectSession, resources }) => {
      if (!isEffectMounted() || !isProjectSessionCurrent(session) || !isProjectSessionCurrent(projectSession)) return
      if (resources.some(kind => kind === 'all' || kind === 'storySecrets' || (includeCharacters && kind === 'characterCards'))) {
        loadForSession(session, scopeKey, isEffectMounted, true)
      }
    })
    return () => {
      active = false
      activeRef.current = false
      listeners.delete(onBroadcast)
      unsubscribe()
    }
  }, [currentSession, includeCharacters, loadForSession, projectKey, scopeKey])

  const reload = useCallback(() => {
    const session = currentSession()
    if (!session) return
    loadForSession(session, scopeKey, () => activeRef.current, true)
  }, [currentSession, loadForSession, scopeKey])

  const saveSecrets = useCallback(async (nextSecrets: StorySecret[]): Promise<boolean> => {
    const session = currentSession()
    if (!session || current.status !== 'ready') return false
    const seq = ++requestSeqRef.current
    setState(previous => ({
      ...(previous.scopeKey === scopeKey ? previous : emptyState(scopeKey, true)),
      saving: true,
      error: null,
    }))
    try {
      const result = await ipc.invokeWithProjectSession(session, 'db:story-secrets-save', nextSecrets, session.projectPath)
      if (!isProjectSessionCurrent(session)) return false
      if (!result.success) {
        if (requestSeqRef.current === seq) {
          setState(previous => ({
            ...(previous.scopeKey === scopeKey ? previous : emptyState(scopeKey, true)),
            saving: false,
            error: failureText(currentInterfaceLocale(), resultFailure(result)),
          }))
        }
        return false
      }
      const persisted = result.secrets ?? nextSecrets
      if (requestSeqRef.current === seq) {
        setState(previous => ({
          ...(previous.scopeKey === scopeKey ? previous : emptyState(scopeKey, true)),
          secrets: persisted,
          status: 'ready',
          saving: false,
          error: null,
        }))
      }
      broadcastSecrets(projectKey, session.leaseId, persisted)
      globalEventBus.emit('REFRESH_RESOURCE', {
        resources: ['storySecrets'],
        projectPath: session.projectPath,
        projectSession: session,
      })
      return true
    } catch (caught) {
      if (isProjectSessionCurrent(session) && requestSeqRef.current === seq) {
        setState(previous => ({
          ...(previous.scopeKey === scopeKey ? previous : emptyState(scopeKey, true)),
          saving: false,
          error: failureText(currentInterfaceLocale(), caughtFailure(caught)),
        }))
      }
      return false
    } finally {
      if (isProjectSessionCurrent(session)) {
        setState(previous => (previous.scopeKey === scopeKey && previous.saving ? { ...previous, saving: false } : previous))
      }
    }
  }, [current.status, currentSession, projectKey, scopeKey])

  const clearError = useCallback(() => {
    setState(previous => (previous.scopeKey === scopeKey ? { ...previous, error: null } : previous))
  }, [scopeKey])

  return {
    secrets: current.secrets,
    characters: current.characters,
    status: current.status,
    loading: current.status === 'loading',
    saving: current.saving,
    error: current.error,
    reload,
    saveSecrets,
    clearError,
  }
}
