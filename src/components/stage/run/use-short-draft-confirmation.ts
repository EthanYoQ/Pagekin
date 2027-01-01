import { useEffect, useMemo, useState } from 'react'
import { ipc } from '../../../services/ipc-client'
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

interface TrackedTarget {
  readonly key: string
  readonly session: ProjectSessionContext
  readonly pause: ConfirmationPauseDetail | undefined
}

export function hasMatchingShortDraftRecovery(
  batches: readonly Pick<GenerationBatchHistory, 'batchId' | 'shortDraftChapter'>[],
  pause: ConfirmationPauseDetail | undefined,
): boolean {
  if (!pause) return batches.some(batch => batch.shortDraftChapter !== undefined)
  return batches.some(batch =>
    batch.shortDraftChapter === pause.chapterNumber
    && (pause.batchId === undefined || batch.batchId === pause.batchId),
  )
}

function tabMatchesPause(tab: EditorTab, projectPath: string, pause: ConfirmationPauseDetail | undefined): boolean {
  if (tab.type !== 'chapter' || !sameProjectPathKey(tab.projectKey, projectPath)) return false
  if (!pause) return true
  if (pause.draftId !== undefined && (tab.draftId === pause.draftId || tab.filePath === `ai-novel://draft/${pause.draftId}`)) {
    return true
  }
  if (tab.chapterNumber === pause.chapterNumber) return true
  return tab.chapterNumber === undefined && tab.draftId === undefined
}

function savedTabsSignature(tabs: readonly EditorTab[], projectPath: string, pause: ConfirmationPauseDetail | undefined): string {
  return tabs
    .filter(tab => tabMatchesPause(tab, projectPath, pause))
    .map(tab => `${tab.id}:${tab.draftId ?? ''}:${tab.filePath ?? ''}:${tab.savedContent ?? ''}`)
    .join('\0')
}

function chapterDraftsSignature(
  draftsByChapter: Record<number, readonly { id: number; version: number; status: string; wordCount?: number }[]>,
  pause: ConfirmationPauseDetail | undefined,
): string {
  if (!pause) return ''
  const drafts = draftsByChapter[pause.chapterNumber] ?? []
  return drafts.map(draft => `${draft.id}:${draft.version}:${draft.status}:${draft.wordCount ?? ''}`).join('\0')
}

let trackedTarget: TrackedTarget | null = null
let trackedState: ConfirmationRecoveryState = 'idle'
let requestSeq = 0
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

function fetchRecoveryState(notifyRecoveryOnDrop: boolean): void {
  const target = trackedTarget
  if (!target) return
  const seq = ++requestSeq
  void ipc.invokeWithProjectSession(target.session, 'generation:list-recovery')
    .then(list => {
      if (seq !== requestSeq || trackedTarget?.key !== target.key) return
      const liveSession = projectSessionContextFromProject(useProjectStore.getState().currentProject)
      if (!sameProjectSessionContext(target.session, liveSession)) return
      const previous = trackedState
      if (hasMatchingShortDraftRecovery(list.batches, target.pause)) {
        setTrackedState('active')
      } else if (!list.partial) {
        setTrackedState('inactive')
        if (previous === 'active' && notifyRecoveryOnDrop) {
          globalEventBus.emit('PLANNING_RECOVERY_CHANGED', { projectSession: target.session })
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

  const offPlanning = globalEventBus.on('PLANNING_RECOVERY_CHANGED', ({ projectSession }) => {
    if (sameProjectSessionContext(projectSession, target.session)) fetchRecoveryState(false)
  })
  const offEditor = globalEventBus.on('EDITOR_RECOVERY_DELIVERED', ({ projectSession }) => {
    if (sameProjectSessionContext(projectSession, target.session)) fetchRecoveryState(true)
  })
  const offFinalize = globalEventBus.on('FINALIZE_COMPLETE', ({ projectSession, chapterNumber }) => {
    if (sameProjectSessionContext(projectSession, target.session) && (!target.pause || target.pause.chapterNumber === chapterNumber)) {
      fetchRecoveryState(true)
    }
  })
  const offDelete = globalEventBus.on('CHAPTER_DELETION_UPDATED', ({ projectSession }) => {
    if (sameProjectSessionContext(projectSession, target.session)) fetchRecoveryState(true)
  })
  const offRefresh = globalEventBus.on('REFRESH_RESOURCE', ({ projectSession, resources }) => {
    if (sameProjectSessionContext(projectSession, target.session) && (resources.includes('drafts') || resources.includes('all'))) {
      fetchRecoveryState(true)
    }
  })
  const offTabs = useEditorStore.subscribe(state => {
    const nextSig = savedTabsSignature(state.tabs, target.session.projectPath, target.pause)
    if (nextSig !== lastSavedSig) {
      lastSavedSig = nextSig
      fetchRecoveryState(true)
    }
  })
  const offDrafts = useDraftStore.subscribe(state => {
    if (!sameProjectSessionContext(state.dataProjectSession, target.session)) return
    const nextSig = chapterDraftsSignature(state.draftsByChapter, target.pause)
    if (nextSig !== lastDraftsSig) {
      lastDraftsSig = nextSig
      fetchRecoveryState(true)
    }
  })

  return () => {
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
  trackedTarget = null
  trackedState = 'idle'
  requestSeq += 1
}

function activateTarget(target: TrackedTarget): void {
  if (trackedTarget?.key === target.key) return
  stopExternalWatchers?.()
  trackedTarget = target
  trackedState = 'loading'
  stopExternalWatchers = attachExternalWatchers(target)
  emitChange()
  fetchRecoveryState(false)
}

export function refreshShortDraftConfirmation(): void {
  if (trackedTarget) fetchRecoveryState(false)
}

export function useShortDraftConfirmationState(run: WorkflowRun | undefined): ConfirmationRecoveryState {
  const project = useProjectStore(s => s.currentProject)
  const session = useMemo(() => projectSessionContextFromProject(project), [project])
  const target = useMemo<TrackedTarget | null>(() => {
    if (!run || run.status !== 'awaiting_confirmation' || !session) return null
    if (!sameProjectPathKey(run.projectPath, session.projectPath)) return null
    const pause = run.confirmationPause
    return {
      key: `${session.projectId}:${session.leaseId}:${run.id}:${run.completedAt ?? ''}:${pause?.batchId ?? ''}:${pause?.chapterNumber ?? ''}`,
      session,
      pause,
    }
  }, [run, session])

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
