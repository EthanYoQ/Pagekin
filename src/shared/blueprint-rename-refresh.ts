import { ignoreFailureSync } from './ignore-failure'
import type { DatabaseChannels, ProjectSessionContext } from './ipc-channels'
import { sameProjectSessionContext } from './project-session-context'

export type DirectoryBlueprintSnapshot = DatabaseChannels['db:blueprint-get-all']['return'][number]
export type BlueprintRemoteReconciler = (remoteBlueprints: readonly DirectoryBlueprintSnapshot[]) => void

export interface PendingBlueprintRenameRefreshState {
  readonly projectSession: ProjectSessionContext
  readonly revision: number
  readonly staleEditorIds: ReadonlySet<string>
  readonly failedEditorIds: ReadonlySet<string>
  readonly hasStaleMountedEditor: boolean
  readonly hasFailedReconciler: boolean
  readonly hasExhaustedReconciler: boolean
}

export interface BlueprintRenameRefreshOptions { keepWhenUnmounted?: boolean }

const MAX_RECONCILER_FAILURES = 2

interface QueuedBlueprintReconciler {
  planId: number
  keepWhenUnmounted: boolean
  failedAttempts: number
  exhausted: boolean
  retryArmed: boolean
  run: BlueprintRemoteReconciler
}
interface InternalBlueprintRenameSession {
  projectSession: ProjectSessionContext
  revision: number
  staleEditorIds: Set<string>
  failedEditorIds: Set<string>
  reconcilers: QueuedBlueprintReconciler[]
}

const mountedBlueprintEditors = new Map<string, ProjectSessionContext>()
const activeBlueprintRenameSyncHolds = new Map<number, ProjectSessionContext>()
const blueprintRenameSyncListeners = new Set<() => void>()
let activeRenameSession: InternalBlueprintRenameSession | null = null
let pendingBlueprintRenameSnapshot: PendingBlueprintRenameRefreshState | null = null
let blueprintRenameSyncRevision = 0
let blueprintEditorSequence = 0
let blueprintReconcilerSequence = 0
let blueprintRenameHoldSequence = 0

const notifyBlueprintRenameSyncListeners = (): void => {
  for (const listener of [...blueprintRenameSyncListeners]) listener()
}

const hasActiveRenameSyncHold = (projectSession: ProjectSessionContext): boolean =>
  [...activeBlueprintRenameSyncHolds.values()].some(held => sameProjectSessionContext(held, projectSession))

const hasMountedBlueprintEditor = (projectSession: ProjectSessionContext): boolean =>
  [...mountedBlueprintEditors.values()].some(session => sameProjectSessionContext(session, projectSession))

const matchesActiveSession = (projectSession: ProjectSessionContext): boolean =>
  Boolean(activeRenameSession && sameProjectSessionContext(activeRenameSession.projectSession, projectSession))

const hasPendingSync = (state: InternalBlueprintRenameSession): boolean =>
  state.staleEditorIds.size > 0 || state.reconcilers.length > 0

const activePendingSyncFor = (projectSession: ProjectSessionContext): InternalBlueprintRenameSession | null =>
  activeRenameSession && sameProjectSessionContext(activeRenameSession.projectSession, projectSession) && hasPendingSync(activeRenameSession)
    ? activeRenameSession
    : null

const hasFailedReconcilers = (state: InternalBlueprintRenameSession): boolean => state.reconcilers.some(item => item.failedAttempts > 0)
const hasExhaustedReconcilers = (state: InternalBlueprintRenameSession): boolean => state.reconcilers.some(item => item.exhausted)
const hasActiveReconcilers = (state: InternalBlueprintRenameSession): boolean => state.reconcilers.length > 0

function addMountedEditorsToStale(state: InternalBlueprintRenameSession, projectSession: ProjectSessionContext): void {
  for (const [editorId, session] of mountedBlueprintEditors) {
    if (sameProjectSessionContext(session, projectSession)) state.staleEditorIds.add(editorId)
  }
}

function publishBlueprintRenameSyncSnapshot(): void {
  const pending = activeRenameSession && hasPendingSync(activeRenameSession) ? activeRenameSession : null
  const previous = pendingBlueprintRenameSnapshot
  pendingBlueprintRenameSnapshot = pending
    ? Object.freeze({
        projectSession: pending.projectSession,
        revision: pending.revision,
        staleEditorIds: new Set(pending.staleEditorIds),
        failedEditorIds: new Set(pending.failedEditorIds),
        hasStaleMountedEditor: pending.staleEditorIds.size > 0,
        hasFailedReconciler: hasFailedReconcilers(pending),
        hasExhaustedReconciler: hasExhaustedReconcilers(pending),
      })
    : null
  if (previous !== null || pendingBlueprintRenameSnapshot !== null) notifyBlueprintRenameSyncListeners()
}

function pruneReconcilersWhenNoStaleEditors(state: InternalBlueprintRenameSession): void {
  if (state.staleEditorIds.size > 0) return
  state.reconcilers = state.reconcilers.filter(item => item.keepWhenUnmounted || item.failedAttempts > 0)
}

function dropEditorFromPending(editorId: string): boolean {
  if (!activeRenameSession) return false
  const removedStale = activeRenameSession.staleEditorIds.delete(editorId)
  const removedFailed = activeRenameSession.failedEditorIds.delete(editorId)
  if (!removedStale && !removedFailed) return false
  pruneReconcilersWhenNoStaleEditors(activeRenameSession)
  publishBlueprintRenameSyncSnapshot()
  return true
}

export function beginBlueprintRenameSync(projectSession: ProjectSessionContext): () => void {
  const holdId = ++blueprintRenameHoldSequence
  activeBlueprintRenameSyncHolds.set(holdId, projectSession)
  notifyBlueprintRenameSyncListeners()
  let released = false
  return () => {
    if (released) return
    released = true
    if (activeBlueprintRenameSyncHolds.delete(holdId)) notifyBlueprintRenameSyncListeners()
  }
}

export function registerMountedBlueprintEditor(projectSession: ProjectSessionContext, explicitEditorId?: string): { editorId: string; unregister: () => void } {
  const editorId = explicitEditorId ?? `bp-editor-${++blueprintEditorSequence}`
  mountedBlueprintEditors.set(editorId, projectSession)
  return {
    editorId,
    unregister: () => {
      mountedBlueprintEditors.delete(editorId)
      dropEditorFromPending(editorId)
    },
  }
}

export function recordBlueprintRenameRefreshRequired(
  projectSession: ProjectSessionContext,
  reconcileWithRemote?: BlueprintRemoteReconciler,
  options?: BlueprintRenameRefreshOptions,
): void {
  const matchingEditors = [...mountedBlueprintEditors.entries()]
    .filter(([, session]) => sameProjectSessionContext(session, projectSession))
    .map(([editorId]) => editorId)
  const keepWhenUnmounted = options?.keepWhenUnmounted ?? Boolean(reconcileWithRemote)
  blueprintRenameSyncRevision += 1
  const shouldQueueReconciler = Boolean(reconcileWithRemote && (matchingEditors.length > 0 || keepWhenUnmounted))
  const entry = shouldQueueReconciler
    ? { planId: ++blueprintReconcilerSequence, keepWhenUnmounted, failedAttempts: 0, exhausted: false, retryArmed: false, run: reconcileWithRemote! }
    : null
  if (activeRenameSession && sameProjectSessionContext(activeRenameSession.projectSession, projectSession)) {
    activeRenameSession.revision = blueprintRenameSyncRevision
    for (const editorId of matchingEditors) {
      activeRenameSession.staleEditorIds.add(editorId)
      activeRenameSession.failedEditorIds.delete(editorId)
    }
    if (entry) activeRenameSession.reconcilers.push(entry)
  } else {
    activeRenameSession = {
      projectSession,
      revision: blueprintRenameSyncRevision,
      staleEditorIds: new Set(matchingEditors),
      failedEditorIds: new Set(),
      reconcilers: entry ? [entry] : [],
    }
  }
  publishBlueprintRenameSyncSnapshot()
}

export function hasDeferredBlueprintReconcilers(projectSession: ProjectSessionContext): boolean {
  const pending = activePendingSyncFor(projectSession)
  return Boolean(pending && pending.reconcilers.some(item => item.keepWhenUnmounted && !item.exhausted))
}

export function onDirectoryBlueprintsLoaded(projectSession: ProjectSessionContext, remoteBlueprints: readonly DirectoryBlueprintSnapshot[]): void {
  if (!matchesActiveSession(projectSession)) return
  const state = activeRenameSession!
  let shouldPublish = false
  if (hasPendingSync(state)) {
    const hadFailedBefore = hasFailedReconcilers(state)
    const hadExhaustedBefore = hasExhaustedReconcilers(state)
    const staleCountBefore = state.staleEditorIds.size
    const consumedIds = new Set<number>()
    let consumedPreviouslyFailed = false
    let anyFailedOrExhausted = false

    for (const entry of [...state.reconcilers]) {
      if (entry.exhausted && !entry.retryArmed) {
        anyFailedOrExhausted = true
        continue
      }
      entry.retryArmed = false
      const failedBeforeAttempt = entry.failedAttempts > 0
      let succeeded = false
      ignoreFailureSync('blueprint rename ledger reconciliation failed', () => {
        entry.run(remoteBlueprints)
        succeeded = true
      })
      if (succeeded) {
        consumedIds.add(entry.planId)
        if (failedBeforeAttempt) consumedPreviouslyFailed = true
      } else {
        entry.failedAttempts += 1
        if (entry.failedAttempts >= MAX_RECONCILER_FAILURES) entry.exhausted = true
        anyFailedOrExhausted = true
      }
    }
    if (activeRenameSession !== state) return
    if (consumedIds.size > 0) state.reconcilers = state.reconcilers.filter(item => !consumedIds.has(item.planId))
    if (anyFailedOrExhausted) addMountedEditorsToStale(state, projectSession)
    if (consumedPreviouslyFailed && state.staleEditorIds.size > 0) {
      blueprintRenameSyncRevision += 1
      state.revision = blueprintRenameSyncRevision
      shouldPublish = true
    }
    if (!hasPendingSync(state)) {
      shouldPublish = true
    } else if (hasFailedReconcilers(state) !== hadFailedBefore || hasExhaustedReconcilers(state) !== hadExhaustedBefore || state.staleEditorIds.size !== staleCountBefore) {
      shouldPublish = true
    }
  }
  if (!hasPendingSync(state) && hasMountedBlueprintEditor(projectSession) && !hasActiveRenameSyncHold(projectSession)) {
    activeRenameSession = null
  }
  if (shouldPublish) publishBlueprintRenameSyncSnapshot()
}

export function armBlueprintRenameReconcilerRetry(projectSession: ProjectSessionContext): void {
  const pending = activePendingSyncFor(projectSession)
  if (!pending) return
  for (const entry of pending.reconcilers) {
    if (entry.exhausted) entry.retryArmed = true
  }
}

export function clearFailedBlueprintRenameReconcilers(projectSession: ProjectSessionContext): void {
  const pending = activePendingSyncFor(projectSession)
  if (!pending) return
  const remaining = pending.reconcilers.filter(item => item.failedAttempts === 0 && !item.exhausted)
  if (remaining.length === pending.reconcilers.length) return
  pending.reconcilers = remaining
  pending.failedEditorIds.clear()
  addMountedEditorsToStale(pending, projectSession)
  blueprintRenameSyncRevision += 1
  pending.revision = blueprintRenameSyncRevision
  publishBlueprintRenameSyncSnapshot()
}

export function markBlueprintEditorRefreshFailed(projectSession: ProjectSessionContext, editorId: string, revision?: number): void {
  const pending = activePendingSyncFor(projectSession)
  if (!pending) return
  for (const entry of pending.reconcilers) entry.retryArmed = false
  if ((revision !== undefined && pending.revision !== revision) || !pending.staleEditorIds.has(editorId) || pending.failedEditorIds.has(editorId)) return
  pending.failedEditorIds.add(editorId)
  publishBlueprintRenameSyncSnapshot()
}

export function acknowledgeBlueprintRenameRefresh(projectSession: ProjectSessionContext, editorId: string, revision: number): void {
  const pending = activePendingSyncFor(projectSession)
  if (!pending || pending.revision !== revision) return
  if (hasActiveReconcilers(pending)) {
    const addedStale = !pending.staleEditorIds.has(editorId)
    const addedFailed = !pending.failedEditorIds.has(editorId)
    if (addedStale || addedFailed) {
      pending.staleEditorIds.add(editorId)
      pending.failedEditorIds.add(editorId)
      publishBlueprintRenameSyncSnapshot()
    }
    return
  }
  const removedStale = pending.staleEditorIds.delete(editorId)
  const removedFailed = pending.failedEditorIds.delete(editorId)
  if (!removedStale && !removedFailed) return
  if (!hasPendingSync(pending) && !hasActiveRenameSyncHold(projectSession)) {
    activeRenameSession = null
  }
  publishBlueprintRenameSyncSnapshot()
}

export function isBlueprintEditorLockedForRename(projectSession: ProjectSessionContext | null | undefined, editorId: string): boolean {
  if (!projectSession) return false
  const pending = activePendingSyncFor(projectSession)
  return hasActiveRenameSyncHold(projectSession) || Boolean(pending && (pending.staleEditorIds.has(editorId) || hasFailedReconcilers(pending)))
}

export function hasPendingBlueprintRenameRefresh(projectSession: ProjectSessionContext): boolean {
  const pending = activePendingSyncFor(projectSession)
  return hasActiveRenameSyncHold(projectSession) || Boolean(pending && (pending.staleEditorIds.size > 0 || hasFailedReconcilers(pending)))
}

export function isBlueprintRenameSaveBlocked(projectSession: ProjectSessionContext): boolean {
  return hasActiveRenameSyncHold(projectSession) || matchesActiveSession(projectSession)
}

export function clearPendingBlueprintRenameSync(projectSession?: ProjectSessionContext): void {
  let clearedHold = false
  for (const [holdId, heldSession] of activeBlueprintRenameSyncHolds) {
    if (!projectSession || sameProjectSessionContext(heldSession, projectSession)) {
      activeBlueprintRenameSyncHolds.delete(holdId)
      clearedHold = true
    }
  }
  if (!activeRenameSession || (projectSession && !sameProjectSessionContext(activeRenameSession.projectSession, projectSession))) {
    if (clearedHold) notifyBlueprintRenameSyncListeners()
    return
  }
  const hadSnapshot = pendingBlueprintRenameSnapshot !== null
  activeRenameSession = null
  if (hadSnapshot) publishBlueprintRenameSyncSnapshot()
  else if (clearedHold) notifyBlueprintRenameSyncListeners()
}

export function subscribeBlueprintRenameRefresh(listener: () => void): () => void {
  blueprintRenameSyncListeners.add(listener)
  return () => { blueprintRenameSyncListeners.delete(listener) }
}

export function getPendingBlueprintRenameRefreshSnapshot(): PendingBlueprintRenameRefreshState | null {
  return pendingBlueprintRenameSnapshot
}
