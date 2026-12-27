import { useCallback, useEffect, useRef, useState } from 'react'
import { globalEventBus } from '../../../shared/event-bus'
import { projectPathKey } from '../../../shared/project-session-context'
import type { CharacterRosterEntry } from '../../../shared/character-roster'
import { validateStorySecrets, type StorySecret, type StorySecretVisibility } from '../../../shared/story-secrets'
import { ipc } from '../../../services/ipc-client'
import { currentInterfaceLocale } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { caughtFailure, failureText, resultFailure } from '../../../i18n/app-errors'
import { captureProjectSession, isProjectSessionCurrent, isProjectSessionPath } from '../../project-session-gate'

export type StorySecretsStatus = 'idle' | 'loading' | 'ready' | 'error'
export type StorySecretsRosterStatus = 'idle' | 'loading' | 'ready' | 'unavailable'

export interface SecretDraft {
  mode: 'create' | 'edit'
  id: string
  title: string
  truth: string
  visibility: StorySecretVisibility
  knownByCharacterIds: string[]
  revealChapter: string
}

type SecretsListener = (projectKey: string, leaseId: string, secrets: StorySecret[]) => void
type DraftListener = () => void
type SaveStateListener = () => void

interface SharedSaveState {
  leaseId: string
  inFlightCount: number
  saveError: string | null
}

const listeners = new Set<SecretsListener>()
const draftListeners = new Set<DraftListener>()
const saveStateListeners = new Set<SaveStateListener>()
const retainedDrafts = new Map<string, { leaseId: string; draft: SecretDraft }>()
const sharedSaveState = new Map<string, SharedSaveState>()
let emittingSelfRefresh = false

function draftKey(projectKey: string): string {
  return projectPathKey(projectKey) ?? projectKey
}

function notifyDraftListeners() {
  for (const listener of draftListeners) listener()
}

function notifySaveStateListeners() {
  for (const listener of saveStateListeners) listener()
}

function readSharedSaveState(
  projectKey: string,
  leaseId: string | undefined,
): { saving: boolean; saveError: string | null } {
  if (!leaseId) return { saving: false, saveError: null }
  const entry = sharedSaveState.get(draftKey(projectKey))
  if (!entry || entry.leaseId !== leaseId) return { saving: false, saveError: null }
  return { saving: entry.inFlightCount > 0, saveError: entry.saveError }
}

function beginSharedSave(projectKey: string, leaseId: string): void {
  const key = draftKey(projectKey)
  const existing = sharedSaveState.get(key)
  const nextCount = existing && existing.leaseId === leaseId ? existing.inFlightCount + 1 : 1
  sharedSaveState.set(key, { leaseId, inFlightCount: nextCount, saveError: null })
  notifySaveStateListeners()
}

function finishSharedSave(projectKey: string, leaseId: string, saveError: string | null): void {
  const key = draftKey(projectKey)
  const existing = sharedSaveState.get(key)
  if (!existing || existing.leaseId !== leaseId) return
  const nextCount = Math.max(0, existing.inFlightCount - 1)
  if (nextCount === 0 && saveError === null) {
    sharedSaveState.delete(key)
  } else {
    sharedSaveState.set(key, { leaseId, inFlightCount: nextCount, saveError })
  }
  notifySaveStateListeners()
}

useProjectStore.subscribe(state => {
  const activeLease = state.currentProject?.sessionLease
  let draftsChanged = false
  for (const [key, entry] of retainedDrafts) {
    if (!activeLease || entry.leaseId !== activeLease) {
      retainedDrafts.delete(key)
      draftsChanged = true
    }
  }
  let saveStateChanged = false
  for (const [key, entry] of sharedSaveState) {
    if (!activeLease || entry.leaseId !== activeLease) {
      sharedSaveState.delete(key)
      saveStateChanged = true
    }
  }
  if (draftsChanged) notifyDraftListeners()
  if (saveStateChanged) notifySaveStateListeners()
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
  const hadDrafts = retainedDrafts.size > 0
  const hadSaveState = sharedSaveState.size > 0
  if (hadDrafts) {
    retainedDrafts.clear()
    notifyDraftListeners()
  }
  if (hadSaveState) {
    sharedSaveState.clear()
    notifySaveStateListeners()
  }
}

export function useRetainedStorySecretDraft(
  projectKey: string,
  sessionLease: string | undefined,
): [SecretDraft | null, (updater: SecretDraft | null | ((current: SecretDraft | null) => SecretDraft | null)) => void] {
  const [draft, setDraft] = useState<SecretDraft | null>(() => getRetainedStorySecretDraft(projectKey, sessionLease))

  useEffect(() => {
    const sync = () => setDraft(getRetainedStorySecretDraft(projectKey, sessionLease))
    sync()
    draftListeners.add(sync)
    return () => {
      draftListeners.delete(sync)
    }
  }, [projectKey, sessionLease])

  const updateDraft = useCallback((
    updater: SecretDraft | null | ((current: SecretDraft | null) => SecretDraft | null),
  ) => {
    const current = getRetainedStorySecretDraft(projectKey, sessionLease)
    const next = typeof updater === 'function' ? updater(current) : updater
    setRetainedStorySecretDraft(projectKey, sessionLease, next)
  }, [projectKey, sessionLease])

  return [draft, updateDraft]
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
  rosterStatus: StorySecretsRosterStatus
  saving: boolean
  loadError: string | null
  saveError: string | null
}

function emptyState(
  scopeKey: string,
  hasSession: boolean,
  includeCharacters: boolean,
  sharedSave: { saving: boolean; saveError: string | null } = { saving: false, saveError: null },
): StorySecretsState {
  return {
    scopeKey,
    secrets: [],
    characters: [],
    status: hasSession ? 'loading' : 'idle',
    rosterStatus: hasSession && includeCharacters ? 'loading' : 'idle',
    saving: sharedSave.saving,
    loadError: null,
    saveError: sharedSave.saveError,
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

  const sharedSave = readSharedSaveState(projectKey, sessionLease)
  const [state, setState] = useState<StorySecretsState>(() => emptyState(scopeKey, currentSession() !== null, includeCharacters, sharedSave))
  const secretsSeqRef = useRef(0)
  const rosterSeqRef = useRef(0)
  const saveSeqRef = useRef(0)
  const activeRef = useRef(false)

  const current = state.scopeKey === scopeKey ? state : emptyState(scopeKey, currentSession() !== null, includeCharacters, sharedSave)

  const loadSecretsForSession = useCallback((
    session: NonNullable<ReturnType<typeof captureProjectSession>>,
    targetScopeKey: string,
    isMounted: () => boolean,
    markLoading: boolean,
  ) => {
    const seq = ++secretsSeqRef.current
    const applies = () => isMounted() && isProjectSessionCurrent(session) && secretsSeqRef.current === seq
    if (markLoading) {
      setState(previous => ({
        ...(previous.scopeKey === targetScopeKey
          ? previous
          : emptyState(targetScopeKey, true, includeCharacters, readSharedSaveState(projectKey, session.leaseId))),
        status: 'loading',
        loadError: null,
      }))
    }
    void ipc.invokeWithProjectSession(session, 'db:story-secrets-get', session.projectPath)
      .then(raw => validateStorySecrets(raw))
      .then(
      secrets => {
        if (!applies()) return
        setState(previous => {
          const base = previous.scopeKey === targetScopeKey
            ? previous
            : emptyState(targetScopeKey, true, includeCharacters, readSharedSaveState(projectKey, session.leaseId))
          return {
            ...base,
            secrets,
            status: 'ready',
            loadError: null,
          }
        })
      },
      caught => {
        if (!applies()) return
        setState(previous => {
          const base = previous.scopeKey === targetScopeKey
            ? previous
            : emptyState(targetScopeKey, true, includeCharacters, readSharedSaveState(projectKey, session.leaseId))
          return {
            ...base,
            status: 'error',
            loadError: failureText(currentInterfaceLocale(), caughtFailure(caught)),
          }
        })
      },
    )
  }, [includeCharacters, projectKey])

  const loadRosterForSession = useCallback((
    session: NonNullable<ReturnType<typeof captureProjectSession>>,
    targetScopeKey: string,
    isMounted: () => boolean,
    markLoading: boolean,
  ) => {
    if (!includeCharacters) return
    const seq = ++rosterSeqRef.current
    const applies = () => isMounted() && isProjectSessionCurrent(session) && rosterSeqRef.current === seq
    if (markLoading) {
      setState(previous => ({
        ...(previous.scopeKey === targetScopeKey
          ? previous
          : emptyState(targetScopeKey, true, includeCharacters, readSharedSaveState(projectKey, session.leaseId))),
        rosterStatus: 'loading',
      }))
    }
    void ipc.invokeWithProjectSession(session, 'db:character-roster-read', session.projectPath).then(
      loadedRoster => {
        if (!applies()) return
        if (!loadedRoster || (loadedRoster.status !== 'ready' && loadedRoster.status !== 'empty')) {
          setState(previous => {
            const base = previous.scopeKey === targetScopeKey
              ? previous
              : emptyState(targetScopeKey, true, includeCharacters, readSharedSaveState(projectKey, session.leaseId))
            return {
              ...base,
              characters: [],
              rosterStatus: 'unavailable',
            }
          })
          return
        }
        const nextCharacters = loadedRoster.entries.filter(entry => Boolean(entry.characterId))
        setState(previous => {
          const base = previous.scopeKey === targetScopeKey
            ? previous
            : emptyState(targetScopeKey, true, includeCharacters, readSharedSaveState(projectKey, session.leaseId))
          return {
            ...base,
            characters: nextCharacters,
            rosterStatus: 'ready',
          }
        })
      },
      () => {
        if (!applies()) return
        setState(previous => {
          const base = previous.scopeKey === targetScopeKey
            ? previous
            : emptyState(targetScopeKey, true, includeCharacters, readSharedSaveState(projectKey, session.leaseId))
          return {
            ...base,
            characters: [],
            rosterStatus: 'unavailable',
          }
        })
      },
    )
  }, [includeCharacters, projectKey])

  useEffect(() => {
    activeRef.current = true
    secretsSeqRef.current += 1
    rosterSeqRef.current += 1
    saveSeqRef.current += 1
    const session = currentSession()
    if (!session) {
      return () => {
        activeRef.current = false
      }
    }
    let active = true
    const isEffectMounted = () => active && activeRef.current
    loadSecretsForSession(session, scopeKey, isEffectMounted, false)
    loadRosterForSession(session, scopeKey, isEffectMounted, false)

    const syncSaveState = () => {
      if (!isEffectMounted()) return
      const nextShared = readSharedSaveState(projectKey, session.leaseId)
      setState(previous => {
        const base = previous.scopeKey === scopeKey ? previous : emptyState(scopeKey, true, includeCharacters, nextShared)
        if (previous.scopeKey === scopeKey && base.saving === nextShared.saving && base.saveError === nextShared.saveError) {
          return previous
        }
        return {
          ...base,
          saving: nextShared.saving,
          saveError: nextShared.saveError,
        }
      })
    }
    syncSaveState()
    saveStateListeners.add(syncSaveState)

    const normalizedKey = projectPathKey(projectKey) ?? projectKey
    const onBroadcast: SecretsListener = (targetKey, leaseId, nextSecrets) => {
      if (!isEffectMounted() || targetKey !== normalizedKey || leaseId !== session.leaseId) return
      secretsSeqRef.current += 1
      setState(previous => ({
        ...(previous.scopeKey === scopeKey
          ? previous
          : emptyState(scopeKey, true, includeCharacters, readSharedSaveState(projectKey, session.leaseId))),
        secrets: nextSecrets,
        status: 'ready',
        loadError: null,
      }))
    }
    listeners.add(onBroadcast)
    const unsubscribe = globalEventBus.on('REFRESH_RESOURCE', ({ projectSession, resources }) => {
      if (!isEffectMounted() || !isProjectSessionCurrent(session) || !isProjectSessionCurrent(projectSession)) return
      const refreshSecrets = !emittingSelfRefresh && resources.some(kind => kind === 'all' || kind === 'storySecrets')
      const refreshCharacters = includeCharacters && resources.some(kind => kind === 'all' || kind === 'characterCards')
      if (refreshSecrets) {
        loadSecretsForSession(session, scopeKey, isEffectMounted, true)
      }
      if (refreshCharacters) {
        loadRosterForSession(session, scopeKey, isEffectMounted, false)
      }
    })
    return () => {
      active = false
      activeRef.current = false
      saveStateListeners.delete(syncSaveState)
      listeners.delete(onBroadcast)
      unsubscribe()
    }
  }, [currentSession, includeCharacters, loadRosterForSession, loadSecretsForSession, projectKey, scopeKey])

  const reload = useCallback(() => {
    const session = currentSession()
    if (!session) return
    loadSecretsForSession(session, scopeKey, () => activeRef.current, true)
    loadRosterForSession(session, scopeKey, () => activeRef.current, true)
  }, [currentSession, loadRosterForSession, loadSecretsForSession, scopeKey])

  const reloadRoster = useCallback(() => {
    const session = currentSession()
    if (!session) return
    loadRosterForSession(session, scopeKey, () => activeRef.current, true)
  }, [currentSession, loadRosterForSession, scopeKey])

  const saveSecrets = useCallback(async (nextSecrets: StorySecret[]): Promise<boolean> => {
    const session = currentSession()
    if (!session || current.status !== 'ready') return false
    const saveSeq = ++saveSeqRef.current
    beginSharedSave(projectKey, session.leaseId)
    let nextSaveError: string | null = null
    try {
      const result = await ipc.invokeWithProjectSession(session, 'db:story-secrets-save', nextSecrets, session.projectPath)
      if (!isProjectSessionCurrent(session)) return false
      if (!result.success) {
        nextSaveError = failureText(currentInterfaceLocale(), resultFailure(result))
        return false
      }
      const persisted = result.secrets ?? nextSecrets
      secretsSeqRef.current += 1
      if (saveSeqRef.current === saveSeq) {
        setState(previous => ({
          ...(previous.scopeKey === scopeKey
            ? previous
            : emptyState(scopeKey, true, includeCharacters, readSharedSaveState(projectKey, session.leaseId))),
          secrets: persisted,
          status: 'ready',
          loadError: null,
          saveError: null,
        }))
      }
      broadcastSecrets(projectKey, session.leaseId, persisted)
      emittingSelfRefresh = true
      try {
        globalEventBus.emit('REFRESH_RESOURCE', {
          resources: ['storySecrets'],
          projectPath: session.projectPath,
          projectSession: session,
        })
      } finally {
        emittingSelfRefresh = false
      }
      return true
    } catch (caught) {
      if (isProjectSessionCurrent(session)) {
        nextSaveError = failureText(currentInterfaceLocale(), caughtFailure(caught))
      }
      return false
    } finally {
      finishSharedSave(projectKey, session.leaseId, nextSaveError)
    }
  }, [current.status, currentSession, includeCharacters, projectKey, scopeKey])

  const clearError = useCallback(() => {
    if (sessionLease) {
      const key = draftKey(projectKey)
      const existing = sharedSaveState.get(key)
      if (existing && existing.leaseId === sessionLease && existing.saveError !== null) {
        if (existing.inFlightCount === 0) {
          sharedSaveState.delete(key)
        } else {
          sharedSaveState.set(key, { ...existing, saveError: null })
        }
        notifySaveStateListeners()
      }
    }
    setState(previous => (previous.scopeKey === scopeKey ? { ...previous, loadError: null, saveError: null } : previous))
  }, [projectKey, scopeKey, sessionLease])

  return {
    secrets: current.secrets,
    characters: current.characters,
    status: current.status,
    rosterStatus: current.rosterStatus,
    saving: current.saving,
    error: current.status === 'error' ? current.loadError : current.saveError,
    reload,
    reloadRoster,
    saveSecrets,
    clearError,
  }
}
