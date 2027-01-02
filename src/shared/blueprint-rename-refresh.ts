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
interface InternalPendingBlueprintRenameSync {
  projectSession: ProjectSessionContext
  revision: number
  staleEditorIds: Set<string>
  failedEditorIds: Set<string>
  reconcilers: QueuedBlueprintReconciler[]
}

const mountedBlueprintEditors = new Map<string, ProjectSessionContext>()
const activeBlueprintRenameSyncHolds = new Map<number, ProjectSessionContext>()
const blueprintRenameSyncListeners = new Set<() => void>()
let pendingBlueprintRenameSync: InternalPendingBlueprintRenameSync | null = null
let pendingBlueprintRenameSnapshot: PendingBlueprintRenameRefreshState | null = null
let unreloadedRenameSession: { projectSession: ProjectSessionContext; revision: number } | null = null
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

const matchesPendingSession = (projectSession: ProjectSessionContext): boolean =>
  Boolean(pendingBlueprintRenameSync && sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession))

const matchesUnreloadedSession = (projectSession: ProjectSessionContext): boolean =>
  Boolean(unreloadedRenameSession && sameProjectSessionContext(unreloadedRenameSession.projectSession, projectSession))

const hasFailedReconcilers = (pending: InternalPendingBlueprintRenameSync): boolean => pending.reconcilers.some(item => item.failedAttempts > 0)
const hasExhaustedReconcilers = (pending: InternalPendingBlueprintRenameSync): boolean => pending.reconcilers.some(item => item.exhausted)
const hasActiveReconcilers = (pending: InternalPendingBlueprintRenameSync): boolean => pending.reconcilers.length > 0

function addMountedEditorsToStale(pending: InternalPendingBlueprintRenameSync, projectSession: ProjectSessionContext): void {
  for (const [editorId, session] of mountedBlueprintEditors) {
    if (sameProjectSessionContext(session, projectSession)) pending.staleEditorIds.add(editorId)
  }
}

function publishBlueprintRenameSyncSnapshot(): void {
  pendingBlueprintRenameSnapshot = pendingBlueprintRenameSync
    ? Object.freeze({
        projectSession: pendingBlueprintRenameSync.projectSession,
        revision: pendingBlueprintRenameSync.revision,
        staleEditorIds: new Set(pendingBlueprintRenameSync.staleEditorIds),
        failedEditorIds: new Set(pendingBlueprintRenameSync.failedEditorIds),
        hasStaleMountedEditor: pendingBlueprintRenameSync.staleEditorIds.size > 0,
        hasFailedReconciler: hasFailedReconcilers(pendingBlueprintRenameSync),
        hasExhaustedReconciler: hasExhaustedReconcilers(pendingBlueprintRenameSync),
      })
    : null
  notifyBlueprintRenameSyncListeners()
}

function prunePendingWhenNoStaleEditors(): void {
  if (!pendingBlueprintRenameSync || pendingBlueprintRenameSync.staleEditorIds.size > 0) return
  pendingBlueprintRenameSync.reconcilers = pendingBlueprintRenameSync.reconcilers.filter(
    item => item.keepWhenUnmounted || item.failedAttempts > 0,
  )
  if (pendingBlueprintRenameSync.reconcilers.length === 0) pendingBlueprintRenameSync = null
}

function dropEditorFromPending(editorId: string): boolean {
  if (!pendingBlueprintRenameSync) return false
  const removedStale = pendingBlueprintRenameSync.staleEditorIds.delete(editorId)
  const removedFailed = pendingBlueprintRenameSync.failedEditorIds.delete(editorId)
  if (!removedStale && !removedFailed) return false
  prunePendingWhenNoStaleEditors()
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
  unreloadedRenameSession = { projectSession, revision: blueprintRenameSyncRevision }
  if (matchingEditors.length === 0 && (!reconcileWithRemote || !keepWhenUnmounted)) return
  const entry = reconcileWithRemote
    ? { planId: ++blueprintReconcilerSequence, keepWhenUnmounted, failedAttempts: 0, exhausted: false, retryArmed: false, run: reconcileWithRemote }
    : null
  if (pendingBlueprintRenameSync && sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)) {
    for (const editorId of matchingEditors) {
      pendingBlueprintRenameSync.staleEditorIds.add(editorId)
      pendingBlueprintRenameSync.failedEditorIds.delete(editorId)
    }
    pendingBlueprintRenameSync.revision = blueprintRenameSyncRevision
    if (entry) pendingBlueprintRenameSync.reconcilers.push(entry)
  } else {
    pendingBlueprintRenameSync = {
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
  return matchesPendingSession(projectSession)
    && pendingBlueprintRenameSync!.reconcilers.some(item => item.keepWhenUnmounted && !item.exhausted)
}

export function onDirectoryBlueprintsLoaded(projectSession: ProjectSessionContext, remoteBlueprints: readonly DirectoryBlueprintSnapshot[]): void {
  let shouldPublish = false
  if (matchesPendingSession(projectSession)) {
    const pending = pendingBlueprintRenameSync!
    const hadFailedBefore = hasFailedReconcilers(pending)
    const hadExhaustedBefore = hasExhaustedReconcilers(pending)
    const staleCountBefore = pending.staleEditorIds.size
    const consumedIds = new Set<number>()
    let anyFailedOrExhausted = false

    for (const entry of [...pending.reconcilers]) {
      if (entry.exhausted && !entry.retryArmed) {
        anyFailedOrExhausted = true
        continue
      }
      entry.retryArmed = false
      let succeeded = false
      ignoreFailureSync('blueprint rename ledger reconciliation failed', () => {
        entry.run(remoteBlueprints)
        succeeded = true
      })
      if (succeeded) {
        consumedIds.add(entry.planId)
      } else {
        entry.failedAttempts += 1
        if (entry.failedAttempts >= MAX_RECONCILER_FAILURES) entry.exhausted = true
        anyFailedOrExhausted = true
      }
    }
    if (pendingBlueprintRenameSync !== pending) return
    if (consumedIds.size > 0) pending.reconcilers = pending.reconcilers.filter(item => !consumedIds.has(item.planId))
    if (anyFailedOrExhausted) addMountedEditorsToStale(pending, projectSession)
    if (pending.staleEditorIds.size === 0 && pending.reconcilers.length === 0) {
      pendingBlueprintRenameSync = null
      shouldPublish = true
    } else if (hasFailedReconcilers(pending) !== hadFailedBefore || hasExhaustedReconcilers(pending) !== hadExhaustedBefore || pending.staleEditorIds.size !== staleCountBefore) {
      shouldPublish = true
    }
  }
  if (matchesUnreloadedSession(projectSession) && hasMountedBlueprintEditor(projectSession) && !hasActiveRenameSyncHold(projectSession) && !matchesPendingSession(projectSession)) {
    unreloadedRenameSession = null
  }
  if (shouldPublish) publishBlueprintRenameSyncSnapshot()
}

export function armBlueprintRenameReconcilerRetry(projectSession: ProjectSessionContext): void {
  if (!matchesPendingSession(projectSession)) return
  for (const entry of pendingBlueprintRenameSync!.reconcilers) {
    if (entry.exhausted) entry.retryArmed = true
  }
}

export function clearFailedBlueprintRenameReconcilers(projectSession: ProjectSessionContext): void {
  if (!matchesPendingSession(projectSession)) return
  const pending = pendingBlueprintRenameSync!
  const remaining = pending.reconcilers.filter(item => item.failedAttempts === 0 && !item.exhausted)
  if (remaining.length === pending.reconcilers.length) return
  pending.reconcilers = remaining
  addMountedEditorsToStale(pending, projectSession)
  if (pending.staleEditorIds.size === 0 && pending.reconcilers.length === 0) pendingBlueprintRenameSync = null
  publishBlueprintRenameSyncSnapshot()
}

export function markBlueprintEditorRefreshFailed(projectSession: ProjectSessionContext, editorId: string, revision?: number): void {
  if (!matchesPendingSession(projectSession)) return
  const pending = pendingBlueprintRenameSync!
  for (const entry of pending.reconcilers) entry.retryArmed = false
  if ((revision !== undefined && pending.revision !== revision) || !pending.staleEditorIds.has(editorId) || pending.failedEditorIds.has(editorId)) return
  pending.failedEditorIds.add(editorId)
  publishBlueprintRenameSyncSnapshot()
}

export function acknowledgeBlueprintRenameRefresh(projectSession: ProjectSessionContext, editorId: string, revision: number): void {
  if (!matchesPendingSession(projectSession) || pendingBlueprintRenameSync!.revision !== revision) return
  const pending = pendingBlueprintRenameSync!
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
  if (!dropEditorFromPending(editorId)) return
  if (matchesUnreloadedSession(projectSession) && unreloadedRenameSession!.revision === revision && !hasPendingBlueprintRenameRefresh(projectSession) && !matchesPendingSession(projectSession)) {
    unreloadedRenameSession = null
  }
}

export function isBlueprintEditorLockedForRename(projectSession: ProjectSessionContext | null | undefined, editorId: string): boolean {
  if (!projectSession) return false
  return hasActiveRenameSyncHold(projectSession) || (matchesPendingSession(projectSession) && (pendingBlueprintRenameSync!.staleEditorIds.has(editorId) || hasFailedReconcilers(pendingBlueprintRenameSync!)))
}

export function hasPendingBlueprintRenameRefresh(projectSession: ProjectSessionContext): boolean {
  return hasActiveRenameSyncHold(projectSession) || (matchesPendingSession(projectSession) && (pendingBlueprintRenameSync!.staleEditorIds.size > 0 || hasFailedReconcilers(pendingBlueprintRenameSync!)))
}

export function isBlueprintRenameSaveBlocked(projectSession: ProjectSessionContext): boolean {
  return hasPendingBlueprintRenameRefresh(projectSession) || matchesUnreloadedSession(projectSession) || (matchesPendingSession(projectSession) && hasActiveReconcilers(pendingBlueprintRenameSync!))
}

export function clearPendingBlueprintRenameSync(projectSession?: ProjectSessionContext): void {
  let clearedHold = false
  for (const [holdId, heldSession] of activeBlueprintRenameSyncHolds) {
    if (!projectSession || sameProjectSessionContext(heldSession, projectSession)) {
      activeBlueprintRenameSyncHolds.delete(holdId)
      clearedHold = true
    }
  }
  if (unreloadedRenameSession && (!projectSession || sameProjectSessionContext(unreloadedRenameSession.projectSession, projectSession))) {
    unreloadedRenameSession = null
  }
  if (!pendingBlueprintRenameSync || (projectSession && !sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession))) {
    if (clearedHold) notifyBlueprintRenameSyncListeners()
    return
  }
  pendingBlueprintRenameSync = null
  publishBlueprintRenameSyncSnapshot()
}

export function subscribeBlueprintRenameRefresh(listener: () => void): () => void {
  blueprintRenameSyncListeners.add(listener)
  return () => { blueprintRenameSyncListeners.delete(listener) }
}

export function getPendingBlueprintRenameRefreshSnapshot(): PendingBlueprintRenameRefreshState | null {
  return pendingBlueprintRenameSnapshot
}
