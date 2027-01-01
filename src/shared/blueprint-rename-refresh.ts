import type { DatabaseChannels, ProjectSessionContext } from './ipc-channels'
import { sameProjectSessionContext } from './project-session-context'

export type DirectoryBlueprintSnapshot = DatabaseChannels['db:blueprint-get-all']['return'][number]

export interface PendingBlueprintRenameRefreshState {
  readonly projectSession: ProjectSessionContext
  readonly revision: number
  readonly refreshFailed: boolean
  readonly hasStaleMountedEditor: boolean
}

export type BlueprintRemoteReconciler = (remoteBlueprints: readonly DirectoryBlueprintSnapshot[]) => void

interface InternalPendingBlueprintRenameSync {
  projectSession: ProjectSessionContext
  revision: number
  staleEditorIds: Set<symbol>
  refreshFailed: boolean
  reconcileWithRemote?: BlueprintRemoteReconciler
}

const mountedBlueprintEditors = new Map<symbol, ProjectSessionContext>()
let pendingBlueprintRenameSync: InternalPendingBlueprintRenameSync | null = null
let pendingBlueprintRenameSnapshot: PendingBlueprintRenameRefreshState | null = null
let blueprintRenameSyncRevision = 0
let blueprintLoadToken = 0
const blueprintRenameSyncListeners = new Set<() => void>()

function publishBlueprintRenameSyncSnapshot(): void {
  pendingBlueprintRenameSnapshot = pendingBlueprintRenameSync
    ? Object.freeze({
        projectSession: pendingBlueprintRenameSync.projectSession,
        revision: pendingBlueprintRenameSync.revision,
        refreshFailed: pendingBlueprintRenameSync.refreshFailed,
        hasStaleMountedEditor: pendingBlueprintRenameSync.staleEditorIds.size > 0,
      })
    : null
  for (const listener of [...blueprintRenameSyncListeners]) listener()
}

export function registerMountedBlueprintEditor(projectSession: ProjectSessionContext): { editorId: symbol; unregister: () => void } {
  const editorId = Symbol('blueprint-editor')
  mountedBlueprintEditors.set(editorId, projectSession)
  return {
    editorId,
    unregister: () => {
      mountedBlueprintEditors.delete(editorId)
      if (!pendingBlueprintRenameSync?.staleEditorIds.delete(editorId)) return
      if (pendingBlueprintRenameSync.staleEditorIds.size === 0) {
        pendingBlueprintRenameSync = null
      }
      publishBlueprintRenameSyncSnapshot()
    },
  }
}

export function recordBlueprintRenameRefreshRequired(
  projectSession: ProjectSessionContext,
  reconcileWithRemote: BlueprintRemoteReconciler,
): void {
  const matchingEditors = [...mountedBlueprintEditors.entries()]
    .filter(([, session]) => sameProjectSessionContext(session, projectSession))
    .map(([editorId]) => editorId)
  blueprintRenameSyncRevision += 1
  if (pendingBlueprintRenameSync && sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)) {
    const previous = pendingBlueprintRenameSync.reconcileWithRemote
    for (const editorId of matchingEditors) pendingBlueprintRenameSync.staleEditorIds.add(editorId)
    pendingBlueprintRenameSync.revision = blueprintRenameSyncRevision
    pendingBlueprintRenameSync.refreshFailed = false
    pendingBlueprintRenameSync.reconcileWithRemote = previous
      ? remote => { previous(remote); reconcileWithRemote(remote) }
      : reconcileWithRemote
  } else {
    pendingBlueprintRenameSync = {
      projectSession,
      revision: blueprintRenameSyncRevision,
      staleEditorIds: new Set(matchingEditors),
      refreshFailed: false,
      reconcileWithRemote,
    }
  }
  publishBlueprintRenameSyncSnapshot()
}

export function onDirectoryBlueprintsLoaded(
  projectSession: ProjectSessionContext,
  remoteBlueprints: readonly DirectoryBlueprintSnapshot[],
): void {
  blueprintLoadToken += 1
  if (!pendingBlueprintRenameSync || !sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)) {
    return
  }
  const pending = pendingBlueprintRenameSync
  const reconcile = pending.reconcileWithRemote
  pending.reconcileWithRemote = undefined
  let shouldPublish = false
  if (pending.refreshFailed) {
    pending.refreshFailed = false
    shouldPublish = true
  }
  if (pending.staleEditorIds.size === 0) {
    pendingBlueprintRenameSync = null
    shouldPublish = true
  }
  try {
    reconcile?.(remoteBlueprints)
  } finally {
    if (shouldPublish) publishBlueprintRenameSyncSnapshot()
  }
}

export function onDirectoryBlueprintsLoadFailed(projectSession: ProjectSessionContext): void {
  if (
    !pendingBlueprintRenameSync
    || !sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)
    || pendingBlueprintRenameSync.staleEditorIds.size === 0
    || pendingBlueprintRenameSync.refreshFailed
  ) return
  pendingBlueprintRenameSync.refreshFailed = true
  publishBlueprintRenameSyncSnapshot()
}

export function acknowledgeBlueprintRenameRefresh(
  projectSession: ProjectSessionContext,
  editorId: symbol,
  revision: number,
): void {
  if (
    !pendingBlueprintRenameSync
    || !sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)
    || pendingBlueprintRenameSync.revision !== revision
  ) return
  if (!pendingBlueprintRenameSync.staleEditorIds.delete(editorId)) return
  if (pendingBlueprintRenameSync.staleEditorIds.size === 0) pendingBlueprintRenameSync = null
  publishBlueprintRenameSyncSnapshot()
}

export function hasPendingBlueprintRenameRefresh(projectSession: ProjectSessionContext): boolean {
  return Boolean(
    pendingBlueprintRenameSync
    && sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)
    && pendingBlueprintRenameSync.staleEditorIds.size > 0,
  )
}

export function clearPendingBlueprintRenameSync(projectSession?: ProjectSessionContext): void {
  if (!pendingBlueprintRenameSync) return
  if (projectSession && !sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)) return
  pendingBlueprintRenameSync = null
  publishBlueprintRenameSyncSnapshot()
}

export function getBlueprintLoadToken(): number {
  return blueprintLoadToken
}

export function subscribeBlueprintRenameRefresh(listener: () => void): () => void {
  blueprintRenameSyncListeners.add(listener)
  return () => { blueprintRenameSyncListeners.delete(listener) }
}

export function getPendingBlueprintRenameRefreshSnapshot(): PendingBlueprintRenameRefreshState | null {
  return pendingBlueprintRenameSnapshot
}
