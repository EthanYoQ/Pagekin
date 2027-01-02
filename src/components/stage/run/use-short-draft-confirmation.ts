import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { MainGenerationRunHandle } from '../../../services/generation/generation-runtime'
import { ipc, onRecoveryAbandonmentChanged, type RecoveryAbandonmentChange } from '../../../services/ipc-client'
import type { ConfirmationPauseDetail } from '../../../services/workflows/workflow-confirmation-pause'
import { globalEventBus } from '../../../shared/event-bus'
import type { GenerationBatchHistory } from '../../../shared/generation-owner-contract'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import { projectSessionContextFromProject, sameProjectPathKey, sameProjectSessionContext } from '../../../shared/project-session-context'
import { useDraftStore } from '../../../stores/draft-store'
import { useEditorStore, type EditorTab } from '../../../stores/editor-store'
import { useProjectStore } from '../../../stores/project-store'
import type { WorkflowRun } from '../../../stores/workflow-store'

export type ConfirmationRecoveryState = 'idle' | 'loading' | 'active' | 'inactive'

type TrackedPause = Pick<ConfirmationPauseDetail, 'chapterNumber' | 'batchId' | 'draftId'>
type ShortDraftRecoveryBatch = Pick<GenerationBatchHistory, 'batchId' | 'shortDraftChapter'> & { rootHandle?: MainGenerationRunHandle }

interface TrackedTarget {
  readonly key: string
  readonly session: ProjectSessionContext
  readonly pause: TrackedPause | undefined
}

function findMatchingShortDraftRecovery(batches: readonly ShortDraftRecoveryBatch[], pause: TrackedPause | undefined): ShortDraftRecoveryBatch | undefined {
  if (!pause) return batches.find(batch => batch.shortDraftChapter !== undefined)
  return batches.find(batch => batch.shortDraftChapter === pause.chapterNumber && (pause.batchId === undefined || batch.batchId === pause.batchId))
}

function sameRunHandle(left: MainGenerationRunHandle | null | undefined, right: MainGenerationRunHandle | null | undefined): boolean {
  return !!left && !!right && left.projectId === right.projectId && left.epoch === right.epoch && left.rootActionId === right.rootActionId && left.runId === right.runId
}

function tabMatchesPause(tab: EditorTab, projectPath: string, pause: TrackedPause | undefined): boolean {
  if (tab.type !== 'chapter' || !sameProjectPathKey(tab.projectKey, projectPath)) return false
  if (!pause) return true
  if (pause.draftId !== undefined && (tab.draftId === pause.draftId || tab.filePath === `ai-novel://draft/${pause.draftId}`)) return true
  return tab.chapterNumber === pause.chapterNumber || (tab.chapterNumber === undefined && tab.draftId === undefined)
}

function savedTabsSignature(tabs: readonly EditorTab[], projectPath: string, pause: TrackedPause | undefined): string {
  return tabs.filter(tab => tabMatchesPause(tab, projectPath, pause)).map(tab => `${tab.id}:${tab.draftId ?? ''}:${tab.filePath ?? ''}:${tab.savedContent ?? ''}`).join('\0')
}

function chapterDraftsSignature(draftsByChapter: Record<number, readonly { id: number; version: number; status: string; wordCount?: number }[]>, pause: TrackedPause | undefined): string {
  if (!pause) return ''
  return (draftsByChapter[pause.chapterNumber] ?? []).map(draft => `${draft.id}:${draft.version}:${draft.status}:${draft.wordCount ?? ''}`).join('\0')
}

interface TargetTracker {
  readonly target: TrackedTarget
  state: ConfirmationRecoveryState
  batchId: string | null
  batchHandle: MainGenerationRunHandle | null
  requestSeq: number
  pendingFetchToken: number
  pendingFetchScheduled: boolean
  pendingNotifyRecoveryOnChange: boolean
  stopExternalWatchers: (() => void) | null
  readonly listeners: Set<() => void>
}

const trackers = new Map<string, TargetTracker>()
const emittingTrackers = new Set<TargetTracker>()

function emitChange(tracker: TargetTracker): void {
  for (const listener of [...tracker.listeners]) listener()
}

function setTrackedState(tracker: TargetTracker, next: ConfirmationRecoveryState): void {
  if (tracker.state === next) return
  tracker.state = next
  emitChange(tracker)
}

function notifyRecoveryChanged(tracker: TargetTracker): void {
  emittingTrackers.add(tracker)
  try {
    globalEventBus.emit('PLANNING_RECOVERY_CHANGED', { projectSession: tracker.target.session })
  } finally {
    emittingTrackers.delete(tracker)
  }
}

function cancelPendingFetch(tracker: TargetTracker): void {
  tracker.pendingFetchScheduled = false
  tracker.pendingNotifyRecoveryOnChange = false
  tracker.pendingFetchToken += 1
}

function isTrackerActive(tracker: TargetTracker): boolean {
  return trackers.get(tracker.target.key) === tracker
}

function scheduleFetch(tracker: TargetTracker, notifyRecoveryOnChange: boolean): void {
  if (!isTrackerActive(tracker)) return
  if (tracker.pendingFetchScheduled) {
    tracker.pendingNotifyRecoveryOnChange = tracker.pendingNotifyRecoveryOnChange || notifyRecoveryOnChange
    return
  }
  tracker.pendingFetchScheduled = true
  tracker.pendingNotifyRecoveryOnChange = notifyRecoveryOnChange
  const token = ++tracker.pendingFetchToken
  queueMicrotask(() => {
    if (token !== tracker.pendingFetchToken || !tracker.pendingFetchScheduled || !isTrackerActive(tracker)) return
    const notify = tracker.pendingNotifyRecoveryOnChange
    tracker.pendingFetchScheduled = false
    tracker.pendingNotifyRecoveryOnChange = false
    fetchRecoveryState(tracker, notify)
  })
}

function matchesTrackedBatchHandle(tracker: TargetTracker, handle: MainGenerationRunHandle): boolean {
  if (tracker.batchHandle) return sameRunHandle(tracker.batchHandle, handle)
  const batchId = tracker.batchId ?? tracker.target.pause?.batchId
  return batchId !== undefined && handle.runId === batchId
}

function handleRecoveryAbandonment(tracker: TargetTracker, change: RecoveryAbandonmentChange): void {
  if (!isTrackerActive(tracker) || !sameProjectSessionContext(change.projectSession, tracker.target.session)) return
  if (change.abandoned) {
    if (!matchesTrackedBatchHandle(tracker, change.handle)) return
    tracker.requestSeq += 1
    setTrackedState(tracker, 'inactive')
    scheduleFetch(tracker, false)
  } else if (matchesTrackedBatchHandle(tracker, change.handle) || tracker.state === 'inactive') {
    tracker.requestSeq += 1
    scheduleFetch(tracker, false)
  }
}

function fetchRecoveryState(tracker: TargetTracker, notifyRecoveryOnChange: boolean): void {
  if (!isTrackerActive(tracker)) return
  const { target } = tracker
  const seq = ++tracker.requestSeq
  void ipc.invokeWithProjectSession(target.session, 'generation:list-recovery')
    .then(list => {
      if (seq !== tracker.requestSeq || !isTrackerActive(tracker)) return
      if (!sameProjectSessionContext(target.session, projectSessionContextFromProject(useProjectStore.getState().currentProject))) return
      const previous = tracker.state
      const matched = findMatchingShortDraftRecovery(list.batches, target.pause)
      if (matched) {
        tracker.batchId = matched.batchId
        if (matched.rootHandle) tracker.batchHandle = matched.rootHandle
        setTrackedState(tracker, 'active')
        if (previous === 'inactive' && notifyRecoveryOnChange) notifyRecoveryChanged(tracker)
      } else if (!list.partial) {
        setTrackedState(tracker, 'inactive')
        if (previous === 'active' && notifyRecoveryOnChange) notifyRecoveryChanged(tracker)
      } else if (previous === 'loading') {
        setTrackedState(tracker, 'inactive')
      }
    })
    .catch(() => {
      if (seq === tracker.requestSeq && isTrackerActive(tracker) && tracker.state === 'loading') setTrackedState(tracker, 'inactive')
    })
}

function attachExternalWatchers(tracker: TargetTracker): () => void {
  const { target } = tracker
  let lastSavedSig = savedTabsSignature(useEditorStore.getState().tabs, target.session.projectPath, target.pause)
  let lastDraftsSig = chapterDraftsSignature(useDraftStore.getState().draftsByChapter, target.pause)
  const sameSession = (session: ProjectSessionContext) => sameProjectSessionContext(session, target.session)
  const stops = [
    onRecoveryAbandonmentChanged(change => handleRecoveryAbandonment(tracker, change)),
    globalEventBus.on('PLANNING_RECOVERY_CHANGED', ({ projectSession }) => { if (!emittingTrackers.has(tracker) && sameSession(projectSession)) scheduleFetch(tracker, false) }),
    globalEventBus.on('EDITOR_RECOVERY_DELIVERED', ({ projectSession }) => { if (sameSession(projectSession)) scheduleFetch(tracker, false) }),
    globalEventBus.on('FINALIZE_COMPLETE', ({ projectSession, chapterNumber }) => { if (sameSession(projectSession) && (!target.pause || target.pause.chapterNumber === chapterNumber)) scheduleFetch(tracker, true) }),
    globalEventBus.on('CHAPTER_DELETION_UPDATED', ({ projectSession }) => { if (sameSession(projectSession)) scheduleFetch(tracker, true) }),
    globalEventBus.on('REFRESH_RESOURCE', ({ projectSession, resources }) => { if (sameSession(projectSession) && (resources.includes('drafts') || resources.includes('all'))) scheduleFetch(tracker, true) }),
    useEditorStore.subscribe(state => {
      const nextSig = savedTabsSignature(state.tabs, target.session.projectPath, target.pause)
      if (nextSig !== lastSavedSig) { lastSavedSig = nextSig; scheduleFetch(tracker, true) }
    }),
    useDraftStore.subscribe(state => {
      if (!sameProjectSessionContext(state.dataProjectSession, target.session)) return
      const nextSig = chapterDraftsSignature(state.draftsByChapter, target.pause)
      if (nextSig !== lastDraftsSig) { lastDraftsSig = nextSig; scheduleFetch(tracker, true) }
    }),
  ]
  return () => { for (const stop of stops) stop() }
}

function disposeTracker(tracker: TargetTracker): void {
  tracker.stopExternalWatchers?.()
  tracker.stopExternalWatchers = null
  cancelPendingFetch(tracker)
  tracker.requestSeq += 1
  if (trackers.get(tracker.target.key) === tracker) trackers.delete(tracker.target.key)
}

function subscribeTracker(target: TrackedTarget, listener: () => void): () => void {
  let tracker = trackers.get(target.key)
  let created = false
  if (!tracker) {
    tracker = {
      target,
      state: 'loading',
      batchId: null,
      batchHandle: null,
      requestSeq: 0,
      pendingFetchToken: 0,
      pendingFetchScheduled: false,
      pendingNotifyRecoveryOnChange: false,
      stopExternalWatchers: null,
      listeners: new Set(),
    }
    trackers.set(target.key, tracker)
    created = true
  }
  tracker.listeners.add(listener)
  if (created) {
    tracker.stopExternalWatchers = attachExternalWatchers(tracker)
    fetchRecoveryState(tracker, false)
  }
  return () => {
    tracker.listeners.delete(listener)
    if (tracker.listeners.size === 0) disposeTracker(tracker)
  }
}

export function refreshShortDraftConfirmation(): void {
  for (const tracker of trackers.values()) scheduleFetch(tracker, false)
}

export function useShortDraftConfirmationState(run: WorkflowRun | undefined): ConfirmationRecoveryState {
  const projectId = useProjectStore(s => s.currentProject?.id)
  const leaseId = useProjectStore(s => s.currentProject?.sessionLease)
  const projectPath = useProjectStore(s => s.currentProject?.path)
  const awaiting = run?.status === 'awaiting_confirmation'
  const runId = awaiting ? run.id : undefined
  const runProjectPath = awaiting ? run.projectPath : undefined
  const runCompletedAt = awaiting ? run.completedAt : undefined
  const pauseChapterNumber = awaiting ? run.confirmationPause?.chapterNumber : undefined
  const pauseBatchId = awaiting ? run.confirmationPause?.batchId : undefined
  const pauseDraftId = awaiting ? run.confirmationPause?.draftId : undefined

  const target = useMemo<TrackedTarget | null>(() => {
    if (!projectId || !leaseId || !projectPath || !runId || !runProjectPath) return null
    if (!sameProjectPathKey(runProjectPath, projectPath)) return null
    const session = Object.freeze({ projectId, leaseId, projectPath })
    const pause: TrackedPause | undefined = pauseChapterNumber !== undefined
      ? { chapterNumber: pauseChapterNumber, ...(pauseBatchId !== undefined ? { batchId: pauseBatchId } : {}), ...(pauseDraftId !== undefined ? { draftId: pauseDraftId } : {}) }
      : undefined
    return {
      key: `${projectId}:${leaseId}:${projectPath}:${runId}:${runCompletedAt ?? ''}:${pauseBatchId ?? ''}:${pauseChapterNumber ?? ''}:${pauseDraftId ?? ''}`,
      session,
      pause,
    }
  }, [projectId, leaseId, projectPath, runId, runProjectPath, runCompletedAt, pauseChapterNumber, pauseBatchId, pauseDraftId])

  const subscribe = useCallback((listener: () => void) => {
    if (!target) return () => {}
    return subscribeTracker(target, listener)
  }, [target])

  const getSnapshot = useCallback((): ConfirmationRecoveryState => {
    if (!target) return 'idle'
    return trackers.get(target.key)?.state ?? 'loading'
  }, [target])

  return useSyncExternalStore(subscribe, getSnapshot)
}
