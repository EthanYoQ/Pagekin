import { useEffect, useMemo, useState } from 'react'
import type { MainGenerationRunHandle } from '../../../services/generation/generation-runtime'
import { ipc, onRecoveryAbandonmentChanged, type RecoveryAbandonmentChange } from '../../../services/ipc-client'
import type { ConfirmationPauseDetail } from '../../../services/workflows/workflow-confirmation-pause'
import { globalEventBus } from '../../../shared/event-bus'
import type { GenerationBatchHistory } from '../../../shared/generation-owner-contract'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import {
  projectSessionContextFromProject,
  sameProjectPathKey,
  sameProjectSessionContext,
} from '../../../shared/project-session-context'
import { useDraftStore } from '../../../stores/draft-store'
import { useEditorStore, type EditorTab } from '../../../stores/editor-store'
import { useProjectStore } from '../../../stores/project-store'
import type { WorkflowRun } from '../../../stores/workflow-store'

export type ConfirmationRecoveryState = 'idle' | 'loading' | 'active' | 'inactive'

type TrackedPause = Pick<ConfirmationPauseDetail, 'chapterNumber' | 'batchId' | 'draftId'>

type ShortDraftRecoveryBatch = Pick<GenerationBatchHistory, 'batchId' | 'shortDraftChapter'> & {
  rootHandle?: MainGenerationRunHandle
}

interface TrackedTarget {
  readonly key: string
  readonly session: ProjectSessionContext
  readonly pause: TrackedPause | undefined
}

function findMatchingShortDraftRecovery(
  batches: readonly ShortDraftRecoveryBatch[],
  pause: TrackedPause | undefined,
): ShortDraftRecoveryBatch | undefined {
  if (!pause) return batches.find(batch => batch.shortDraftChapter !== undefined)
  return batches.find(batch =>
    batch.shortDraftChapter === pause.chapterNumber
    && (pause.batchId === undefined || batch.batchId === pause.batchId),
  )
}

export function hasMatchingShortDraftRecovery(
  batches: readonly ShortDraftRecoveryBatch[],
  pause: TrackedPause | undefined,
): boolean {
  return findMatchingShortDraftRecovery(batches, pause) !== undefined
}

function sameRunHandle(
  left: MainGenerationRunHandle | null | undefined,
  right: MainGenerationRunHandle | null | undefined,
): boolean {
  return !!left
    && !!right
    && left.projectId === right.projectId
    && left.epoch === right.epoch
    && left.rootActionId === right.rootActionId
    && left.runId === right.runId
}

function tabMatchesPause(tab: EditorTab, projectPath: string, pause: TrackedPause | undefined): boolean {
  if (tab.type !== 'chapter' || !sameProjectPathKey(tab.projectKey, projectPath)) return false
  if (!pause) return true
  if (pause.draftId !== undefined && (tab.draftId === pause.draftId || tab.filePath === `ai-novel://draft/${pause.draftId}`)) {
    return true
  }
  if (tab.chapterNumber === pause.chapterNumber) return true
  return tab.chapterNumber === undefined && tab.draftId === undefined
}

function savedTabsSignature(tabs: readonly EditorTab[], projectPath: string, pause: TrackedPause | undefined): string {
  return tabs
    .filter(tab => tabMatchesPause(tab, projectPath, pause))
    .map(tab => `${tab.id}:${tab.draftId ?? ''}:${tab.filePath ?? ''}:${tab.savedContent ?? ''}`)
    .join('\0')
}

function chapterDraftsSignature(
  draftsByChapter: Record<number, readonly { id: number; version: number; status: string; wordCount?: number }[]>,
  pause: TrackedPause | undefined,
): string {
  if (!pause) return ''
  const drafts = draftsByChapter[pause.chapterNumber] ?? []
  return drafts.map(draft => `${draft.id}:${draft.version}:${draft.status}:${draft.wordCount ?? ''}`).join('\0')
}

let trackedTarget: TrackedTarget | null = null
let trackedState: ConfirmationRecoveryState = 'idle'
let trackedBatchId: string | null = null
let trackedBatchHandle: MainGenerationRunHandle | null = null
let requestSeq = 0
let pendingFetchToken = 0
let pendingFetchScheduled = false
let pendingNotifyRecoveryOnChange = false
let emittingPlanningRecoveryChanged = false
let stopExternalWatchers: (() => void) | null = null
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of listeners) listener()
}

function setTrackedState(next: ConfirmationRecoveryState): void {
  if (trackedState === next) return
  trackedState = next
  emitChange()
}

function notifyRecoveryChanged(session: ProjectSessionContext): void {
  emittingPlanningRecoveryChanged = true
  try {
    globalEventBus.emit('PLANNING_RECOVERY_CHANGED', { projectSession: session })
  } finally {
    emittingPlanningRecoveryChanged = false
  }
}

function cancelPendingFetch(): void {
  pendingFetchScheduled = false
  pendingNotifyRecoveryOnChange = false
  pendingFetchToken += 1
}

function scheduleFetch(notifyRecoveryOnChange: boolean): void {
  if (!trackedTarget) return
  if (pendingFetchScheduled) {
    pendingNotifyRecoveryOnChange = pendingNotifyRecoveryOnChange || notifyRecoveryOnChange
    return
  }
  pendingFetchScheduled = true
  pendingNotifyRecoveryOnChange = notifyRecoveryOnChange
  const token = ++pendingFetchToken
  queueMicrotask(() => {
    if (token !== pendingFetchToken || !pendingFetchScheduled) return
    const notify = pendingNotifyRecoveryOnChange
    pendingFetchScheduled = false
    pendingNotifyRecoveryOnChange = false
    fetchRecoveryState(notify)
  })
}

function matchesTrackedBatchHandle(handle: MainGenerationRunHandle): boolean {
  if (trackedBatchHandle) return sameRunHandle(trackedBatchHandle, handle)
  const batchId = trackedBatchId ?? trackedTarget?.pause?.batchId
  return batchId !== undefined && handle.runId === batchId
}

function handleRecoveryAbandonment(target: TrackedTarget, change: RecoveryAbandonmentChange): void {
  if (!sameProjectSessionContext(change.projectSession, target.session)) return
  if (change.abandoned) {
    if (!matchesTrackedBatchHandle(change.handle)) return
    requestSeq += 1
    setTrackedState('inactive')
    scheduleFetch(false)
    return
  }
  if (matchesTrackedBatchHandle(change.handle) || trackedState === 'inactive') {
    requestSeq += 1
    scheduleFetch(false)
  }
}

function fetchRecoveryState(notifyRecoveryOnChange: boolean): void {
  const target = trackedTarget
  if (!target) return
  const seq = ++requestSeq
  void ipc.invokeWithProjectSession(target.session, 'generation:list-recovery')
    .then(list => {
      if (seq !== requestSeq || trackedTarget?.key !== target.key) return
      const liveSession = projectSessionContextFromProject(useProjectStore.getState().currentProject)
      if (!sameProjectSessionContext(target.session, liveSession)) return
      const previous = trackedState
      const matched = findMatchingShortDraftRecovery(list.batches, target.pause)
      if (matched) {
        trackedBatchId = matched.batchId
        if (matched.rootHandle) trackedBatchHandle = matched.rootHandle
        setTrackedState('active')
        if (previous === 'inactive' && notifyRecoveryOnChange) {
          notifyRecoveryChanged(target.session)
        }
      } else if (!list.partial) {
        setTrackedState('inactive')
        if (previous === 'active' && notifyRecoveryOnChange) {
          notifyRecoveryChanged(target.session)
        }
      } else if (previous === 'loading') {
        setTrackedState('inactive')
      }
    })
    .catch(() => {
      if (seq !== requestSeq || trackedTarget?.key !== target.key) return
      if (trackedState === 'loading') setTrackedState('inactive')
    })
}

function attachExternalWatchers(target: TrackedTarget): () => void {
  let lastSavedSig = savedTabsSignature(useEditorStore.getState().tabs, target.session.projectPath, target.pause)
  let lastDraftsSig = chapterDraftsSignature(useDraftStore.getState().draftsByChapter, target.pause)

  const offAbandonment = onRecoveryAbandonmentChanged(change => {
    handleRecoveryAbandonment(target, change)
  })
  const offPlanning = globalEventBus.on('PLANNING_RECOVERY_CHANGED', ({ projectSession }) => {
    if (!emittingPlanningRecoveryChanged && sameProjectSessionContext(projectSession, target.session)) {
      scheduleFetch(false)
    }
  })
  const offEditor = globalEventBus.on('EDITOR_RECOVERY_DELIVERED', ({ projectSession }) => {
    if (sameProjectSessionContext(projectSession, target.session)) scheduleFetch(false)
  })
  const offFinalize = globalEventBus.on('FINALIZE_COMPLETE', ({ projectSession, chapterNumber }) => {
    if (sameProjectSessionContext(projectSession, target.session) && (!target.pause || target.pause.chapterNumber === chapterNumber)) {
      scheduleFetch(true)
    }
  })
  const offDelete = globalEventBus.on('CHAPTER_DELETION_UPDATED', ({ projectSession }) => {
    if (sameProjectSessionContext(projectSession, target.session)) scheduleFetch(true)
  })
  const offRefresh = globalEventBus.on('REFRESH_RESOURCE', ({ projectSession, resources }) => {
    if (sameProjectSessionContext(projectSession, target.session) && (resources.includes('drafts') || resources.includes('all'))) {
      scheduleFetch(true)
    }
  })
  const offTabs = useEditorStore.subscribe(state => {
    const nextSig = savedTabsSignature(state.tabs, target.session.projectPath, target.pause)
    if (nextSig !== lastSavedSig) {
      lastSavedSig = nextSig
      scheduleFetch(true)
    }
  })
  const offDrafts = useDraftStore.subscribe(state => {
    if (!sameProjectSessionContext(state.dataProjectSession, target.session)) return
    const nextSig = chapterDraftsSignature(state.draftsByChapter, target.pause)
    if (nextSig !== lastDraftsSig) {
      lastDraftsSig = nextSig
      scheduleFetch(true)
    }
  })

  return () => {
    offAbandonment()
    offPlanning()
    offEditor()
    offFinalize()
    offDelete()
    offRefresh()
    offTabs()
    offDrafts()
  }
}

function resetTracker(): void {
  stopExternalWatchers?.()
  stopExternalWatchers = null
  cancelPendingFetch()
  trackedTarget = null
  trackedState = 'idle'
  trackedBatchId = null
  trackedBatchHandle = null
  requestSeq += 1
}

function activateTarget(target: TrackedTarget): void {
  if (trackedTarget?.key === target.key) return
  stopExternalWatchers?.()
  cancelPendingFetch()
  trackedTarget = target
  trackedState = 'loading'
  trackedBatchId = null
  trackedBatchHandle = null
  stopExternalWatchers = attachExternalWatchers(target)
  emitChange()
  fetchRecoveryState(false)
}

export function refreshShortDraftConfirmation(): void {
  if (trackedTarget) scheduleFetch(false)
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

  const session = useMemo<ProjectSessionContext | null>(() => (
    projectId && leaseId && projectPath
      ? Object.freeze({ projectId, leaseId, projectPath })
      : null
  ), [projectId, leaseId, projectPath])

  const target = useMemo<TrackedTarget | null>(() => {
    if (!runId || !runProjectPath || !session) return null
    if (!sameProjectPathKey(runProjectPath, session.projectPath)) return null
    const pause: TrackedPause | undefined = pauseChapterNumber !== undefined
      ? {
          chapterNumber: pauseChapterNumber,
          ...(pauseBatchId !== undefined ? { batchId: pauseBatchId } : {}),
          ...(pauseDraftId !== undefined ? { draftId: pauseDraftId } : {}),
        }
      : undefined
    return {
      key: `${session.projectId}:${session.leaseId}:${session.projectPath}:${runId}:${runCompletedAt ?? ''}:${pauseBatchId ?? ''}:${pauseChapterNumber ?? ''}:${pauseDraftId ?? ''}`,
      session,
      pause,
    }
  }, [session, runId, runProjectPath, runCompletedAt, pauseChapterNumber, pauseBatchId, pauseDraftId])

  const [, setTick] = useState(0)

  useEffect(() => {
    if (!target) return
    const listener = () => setTick(value => value + 1)
    listeners.add(listener)
    activateTarget(target)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) resetTracker()
    }
  }, [target])

  if (!target) return 'idle'
  return trackedTarget?.key === target.key ? trackedState : 'loading'
}
