import { create } from 'zustand'
import type {
  BlueprintRippleField,
  BlueprintRipplePatchResult,
} from '../shared/blueprint-ripple-patch'
import { globalEventBus } from '../shared/event-bus'
import type { ProjectSessionContext } from '../shared/ipc-channels'
import {
  getActiveProjectSessionContext,
  isProjectSessionContext,
  projectPathKey,
  projectSessionContextFromProject,
  sameProjectSessionContext,
} from '../shared/project-session-context'
import { useProjectStore } from './project-store'

export type RippleChapterApplyState = 'pending' | 'accepted' | 'stale'

export interface BlueprintRippleDraftProposal {
  readonly startChapter: number
  readonly endChapter: number
  readonly instruction: string
  readonly selectedModel: string | null
  readonly targetField: BlueprintRippleField | null
  readonly lockedChapters: readonly number[]
  readonly lockedFields: readonly BlueprintRippleField[]
  readonly result: BlueprintRipplePatchResult
  readonly checkedFieldsByChapter: Readonly<Record<number, readonly BlueprintRippleField[]>>
  readonly chapterStatus: Readonly<Record<number, RippleChapterApplyState>>
  readonly appliedFieldsByChapter: Readonly<Record<number, readonly BlueprintRippleField[]>>
  readonly activeChapterNumber: number | null
  readonly activeField: BlueprintRippleField | null
}

export interface BlueprintRippleDraftStoreState {
  session: ProjectSessionContext | null
  draft: BlueprintRippleDraftProposal | null
  syncSession: (next: ProjectSessionContext | null | undefined) => void
  getDraft: (session: ProjectSessionContext | null | undefined) => BlueprintRippleDraftProposal | null
  setDraft: (
    session: ProjectSessionContext | null | undefined,
    draft: BlueprintRippleDraftProposal | null,
  ) => void
  updateDraft: (
    session: ProjectSessionContext | null | undefined,
    updater: (current: BlueprintRippleDraftProposal) => BlueprintRippleDraftProposal | null,
  ) => void
  clearDraft: (session?: ProjectSessionContext | null) => void
}

function normalizeSession(
  session: ProjectSessionContext | null | undefined,
): ProjectSessionContext | null {
  if (!isProjectSessionContext(session) || !projectPathKey(session.projectPath)) return null
  return Object.freeze({
    projectId: session.projectId,
    leaseId: session.leaseId,
    projectPath: session.projectPath,
  })
}

function readLiveStoreSession(): ProjectSessionContext | null {
  const currentProject = typeof useProjectStore.getState === 'function'
    ? useProjectStore.getState()?.currentProject
    : null
  return projectSessionContextFromProject(currentProject)
}

export function pendingRippleProposalsCount(draft: BlueprintRippleDraftProposal | null | undefined): number {
  if (!draft) return 0
  let count = 0
  for (const proposal of draft.result.proposals) {
    if ((draft.chapterStatus[proposal.chapterNumber] ?? 'pending') === 'pending') {
      count += 1
    }
  }
  return count
}

export function hasPendingRippleProposals(draft: BlueprintRippleDraftProposal | null | undefined): boolean {
  return pendingRippleProposalsCount(draft) > 0
}

function cloneDraft(draft: BlueprintRippleDraftProposal): BlueprintRippleDraftProposal {
  const checkedFieldsByChapter: Record<number, readonly BlueprintRippleField[]> = {}
  for (const [key, fields] of Object.entries(draft.checkedFieldsByChapter)) {
    checkedFieldsByChapter[Number(key)] = [...fields]
  }
  const appliedFieldsByChapter: Record<number, readonly BlueprintRippleField[]> = {}
  for (const [key, fields] of Object.entries(draft.appliedFieldsByChapter)) {
    appliedFieldsByChapter[Number(key)] = [...fields]
  }
  return {
    startChapter: draft.startChapter,
    endChapter: draft.endChapter,
    instruction: draft.instruction,
    selectedModel: draft.selectedModel,
    targetField: draft.targetField,
    lockedChapters: [...draft.lockedChapters],
    lockedFields: [...draft.lockedFields],
    result: {
      proposals: draft.result.proposals.map(proposal => ({
        chapterNumber: proposal.chapterNumber,
        baseBlueprintHash: proposal.baseBlueprintHash,
        reason: proposal.reason,
        before: {
          ...proposal.before,
          ...(proposal.before.characters ? { characters: [...proposal.before.characters] } : {}),
        },
        after: {
          ...proposal.after,
          ...(proposal.after.characters ? { characters: [...proposal.after.characters] } : {}),
        },
      })),
      droppedChapters: draft.result.droppedChapters,
      invalidFieldsDropped: draft.result.invalidFieldsDropped,
      downstreamImpactWarning: draft.result.downstreamImpactWarning,
    },
    checkedFieldsByChapter,
    chapterStatus: { ...draft.chapterStatus },
    appliedFieldsByChapter,
    activeChapterNumber: draft.activeChapterNumber,
    activeField: draft.activeField,
  }
}

export const useBlueprintRippleDraftStore = create<BlueprintRippleDraftStoreState>()((set, get) => ({
  session: normalizeSession(readLiveStoreSession()),
  draft: null,

  syncSession: (next) => {
    const normalized = normalizeSession(next)
    const current = get()
    if (!normalized) {
      if (current.session === null && current.draft === null) return
      set({ session: null, draft: null })
      return
    }
    if (sameProjectSessionContext(current.session, normalized)) return
    set({ session: normalized, draft: null })
  },

  getDraft: (session) => {
    const normalized = normalizeSession(session)
    if (!normalized) return null
    const state = get()
    if (!state.draft || !sameProjectSessionContext(state.session, normalized)) return null
    return cloneDraft(state.draft)
  },

  setDraft: (session, draft) => {
    const normalized = normalizeSession(session)
    if (!normalized) return
    const live = normalizeSession(readLiveStoreSession() ?? getActiveProjectSessionContext())
    if (live && !sameProjectSessionContext(live, normalized)) return
    set(state => {
      if (state.session && !sameProjectSessionContext(state.session, normalized)) {
        if (!live || !sameProjectSessionContext(live, normalized)) return state
      }
      return {
        session: normalized,
        draft: draft ? cloneDraft(draft) : null,
      }
    })
  },

  updateDraft: (session, updater) => {
    const normalized = normalizeSession(session)
    if (!normalized) return
    set(state => {
      if (!state.draft || !sameProjectSessionContext(state.session, normalized)) return state
      const next = updater(cloneDraft(state.draft))
      return {
        session: normalized,
        draft: next ? cloneDraft(next) : null,
      }
    })
  },

  clearDraft: (session) => {
    if (session === undefined) {
      set({ session: normalizeSession(readLiveStoreSession()), draft: null })
      return
    }
    const normalized = normalizeSession(session)
    if (!normalized) return
    set(state => {
      if (!sameProjectSessionContext(state.session, normalized) || state.draft === null) return state
      return { draft: null }
    })
  },
}))

if (typeof useProjectStore.subscribe === 'function') {
  useProjectStore.subscribe(state => {
    useBlueprintRippleDraftStore.getState().syncSession(
      projectSessionContextFromProject(state.currentProject),
    )
  })
}

globalEventBus.on('PROJECT_CHANGED', ({ projectSession }) => {
  const live = readLiveStoreSession() ?? getActiveProjectSessionContext()
  if (!live || !sameProjectSessionContext(live, projectSession)) return
  useBlueprintRippleDraftStore.getState().syncSession(projectSession)
})
