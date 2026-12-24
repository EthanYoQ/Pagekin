import { create } from 'zustand'
import { EDITOR_INLINE_ANNOTATION_MAX_COUNT, type EditorInlineAnnotation } from '../shared/editor-inline-generation'
import { globalEventBus } from '../shared/event-bus'
import type { HumanConfirmedReviewItem } from '../shared/human-confirmed-review'
import type { ProjectSessionContext } from '../shared/ipc-channels'
import {
  getActiveProjectSessionContext,
  isProjectSessionContext,
  projectPathKey,
  projectSessionContextFromProject,
  sameProjectSessionContext,
} from '../shared/project-session-context'
import type { ReviewFindingStatus } from '../shared/review-cycle'
import { useProjectStore } from './project-store'

export type EphemeralReviewSeverity = 'error' | 'warning' | 'pass' | 'unknown'

export interface EphemeralReviewItem extends HumanConfirmedReviewItem {
  id: string
  reviewItemIndex: number
  severity: EphemeralReviewSeverity
  findingStatus?: ReviewFindingStatus
}

export interface EphemeralReviewChecklistDraft {
  readonly reviewSourceId: number
  readonly items: readonly EphemeralReviewItem[]
  readonly overallGuidance: string
  readonly editingChecklist: boolean
}

export interface DraftEphemeralSlot {
  readonly chapterNumber: number
  readonly review?: EphemeralReviewChecklistDraft
  readonly annotations?: readonly EditorInlineAnnotation[]
}

export interface ChapterDraftEphemeralTarget {
  readonly session: ProjectSessionContext
  readonly chapterNumber: number
  readonly draftId: number
}

export interface ChapterEphemeralDraftState {
  session: ProjectSessionContext | null
  byDraft: Readonly<Record<number, DraftEphemeralSlot>>
  syncSession: (next: ProjectSessionContext | null | undefined) => void
  getReviewDraft: (
    target: ChapterDraftEphemeralTarget | null | undefined,
    expectedReviewSourceId?: number,
  ) => EphemeralReviewChecklistDraft | null
  setReviewDraft: (
    target: ChapterDraftEphemeralTarget | null | undefined,
    input: EphemeralReviewChecklistDraft,
  ) => void
  clearReviewDraft: (target: ChapterDraftEphemeralTarget | null | undefined) => void
  getInlineAnnotations: (
    target: ChapterDraftEphemeralTarget | null | undefined,
    rawDocText?: string,
  ) => EditorInlineAnnotation[]
  setInlineAnnotations: (
    target: ChapterDraftEphemeralTarget | null | undefined,
    annotations: readonly EditorInlineAnnotation[],
    rawDocText?: string,
  ) => void
  clearInlineAnnotations: (target: ChapterDraftEphemeralTarget | null | undefined) => void
  clearDraftInlineAnnotations: (
    session: ProjectSessionContext | null | undefined,
    draftId: number | null | undefined,
  ) => void
  clearDraftEphemeralState: (
    session: ProjectSessionContext | null | undefined,
    draftId: number | null | undefined,
  ) => void
  clearChapterEphemeralDrafts: (
    session: ProjectSessionContext | null | undefined,
    chapterNumber: number,
  ) => void
  clearProjectEphemeralDrafts: (session: ProjectSessionContext | null | undefined) => void
  clearAllEphemeralDrafts: () => void
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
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

export function makeChapterDraftEphemeralTarget(
  session: ProjectSessionContext | null | undefined,
  chapterNumber: number | null | undefined,
  draftId: number | null | undefined,
): ChapterDraftEphemeralTarget | null {
  const normalizedSession = normalizeSession(session)
  if (!normalizedSession) return null
  if (!isPositiveSafeInteger(chapterNumber) || !isPositiveSafeInteger(draftId)) return null
  return Object.freeze({
    session: normalizedSession,
    chapterNumber,
    draftId,
  })
}

export function sameChapterDraftEphemeralTarget(
  left: ChapterDraftEphemeralTarget | null | undefined,
  right: ChapterDraftEphemeralTarget | null | undefined,
): boolean {
  if (!left || !right) return (left ?? null) === (right ?? null)
  return left.draftId === right.draftId
    && left.chapterNumber === right.chapterNumber
    && sameProjectSessionContext(left.session, right.session)
}

export function normalizeEditorDocText(rawDocText: string): string {
  return rawDocText.includes('\r') ? rawDocText.replace(/\r\n?/g, '\n') : rawDocText
}

function cloneReviewItem(item: EphemeralReviewItem): EphemeralReviewItem {
  return {
    ...item,
    ...(item.follows ? { follows: { ...item.follows } } : {}),
  }
}

function updateDraftSlot(
  byDraft: Readonly<Record<number, DraftEphemeralSlot>>,
  draftId: number,
  nextSlot: DraftEphemeralSlot | null,
): Readonly<Record<number, DraftEphemeralSlot>> {
  const hasContent = Boolean(
    nextSlot && (nextSlot.review !== undefined || (nextSlot.annotations && nextSlot.annotations.length > 0)),
  )
  if (!hasContent) {
    if (!(draftId in byDraft)) return byDraft
    const copy = { ...byDraft }
    delete copy[draftId]
    return copy
  }
  return { ...byDraft, [draftId]: nextSlot! }
}

function omitDraftsWhere(
  byDraft: Readonly<Record<number, DraftEphemeralSlot>>,
  predicate: (draftId: number, slot: DraftEphemeralSlot) => boolean,
): Readonly<Record<number, DraftEphemeralSlot>> {
  let changed = false
  const next: Record<number, DraftEphemeralSlot> = {}
  for (const [rawId, slot] of Object.entries(byDraft)) {
    const draftId = Number(rawId)
    if (predicate(draftId, slot)) {
      changed = true
    } else {
      next[draftId] = slot
    }
  }
  return changed ? next : byDraft
}

export function sanitizeAnnotationsForDoc(
  annotations: readonly EditorInlineAnnotation[],
  rawDocText: string,
): EditorInlineAnnotation[] {
  const docText = normalizeEditorDocText(rawDocText)
  const docLength = docText.length
  if (docLength === 0 || annotations.length === 0) return []
  const candidates: EditorInlineAnnotation[] = []
  for (const annotation of annotations) {
    if (
      !annotation.id
      || typeof annotation.from !== 'number'
      || !Number.isInteger(annotation.from)
      || typeof annotation.to !== 'number'
      || !Number.isInteger(annotation.to)
      || typeof annotation.selectedText !== 'string'
      || typeof annotation.instruction !== 'string'
      || !annotation.instruction.trim()
    ) continue
    if (annotation.from < 0 || annotation.from >= docLength || annotation.to <= annotation.from) continue
    const expectedText = normalizeEditorDocText(annotation.selectedText)
    if (!expectedText) continue
    const from = annotation.from
    const to = Math.min(annotation.to, docLength)
    if (to <= from) continue
    const actual = docText.slice(from, to)
    const matchesText = actual === expectedText
      || (to === docLength && annotation.to > docLength && expectedText.startsWith(actual))
    if (!matchesText) continue
    candidates.push({
      id: annotation.id,
      from,
      to,
      selectedText: actual,
      instruction: annotation.instruction,
    })
  }
  candidates.sort((a, b) => a.from - b.from || a.to - b.to)
  const sanitized: EditorInlineAnnotation[] = []
  let lastEnd = 0
  for (const candidate of candidates) {
    if (candidate.from < lastEnd) continue
    sanitized.push(candidate)
    lastEnd = candidate.to
    if (sanitized.length >= EDITOR_INLINE_ANNOTATION_MAX_COUNT) break
  }
  return sanitized
}

export const useChapterEphemeralDraftStore = create<ChapterEphemeralDraftState>()((set, get) => ({
  session: null,
  byDraft: {},

  syncSession: (next) => {
    const normalized = normalizeSession(next)
    const current = get()
    if (!normalized) {
      if (current.session === null && Object.keys(current.byDraft).length === 0) return
      set({ session: null, byDraft: {} })
      return
    }
    if (sameProjectSessionContext(current.session, normalized)) return
    set({ session: normalized, byDraft: {} })
  },

  getReviewDraft: (target, expectedReviewSourceId) => {
    if (!target) return null
    const state = get()
    if (!sameProjectSessionContext(state.session, target.session)) return null
    const slot = state.byDraft[target.draftId]
    if (!slot || slot.chapterNumber !== target.chapterNumber || !slot.review) return null
    if (expectedReviewSourceId !== undefined && slot.review.reviewSourceId !== expectedReviewSourceId) return null
    return {
      reviewSourceId: slot.review.reviewSourceId,
      items: slot.review.items.map(cloneReviewItem),
      overallGuidance: slot.review.overallGuidance,
      editingChecklist: slot.review.editingChecklist,
    }
  },

  setReviewDraft: (target, input) => {
    if (!target || !isPositiveSafeInteger(input.reviewSourceId)) return
    if (!sameProjectSessionContext(get().session, target.session)) return
    const review: EphemeralReviewChecklistDraft = {
      reviewSourceId: input.reviewSourceId,
      items: input.items.map(cloneReviewItem),
      overallGuidance: input.overallGuidance,
      editingChecklist: input.editingChecklist,
    }
    set(state => {
      if (!sameProjectSessionContext(state.session, target.session)) return state
      const existing = state.byDraft[target.draftId]
      const preservedAnnotations = existing?.chapterNumber === target.chapterNumber
        ? existing.annotations
        : undefined
      return {
        byDraft: updateDraftSlot(state.byDraft, target.draftId, {
          chapterNumber: target.chapterNumber,
          review,
          ...(preservedAnnotations ? { annotations: preservedAnnotations } : {}),
        }),
      }
    })
  },

  clearReviewDraft: (target) => {
    if (!target || !sameProjectSessionContext(get().session, target.session)) return
    set(state => {
      if (!sameProjectSessionContext(state.session, target.session)) return state
      const existing = state.byDraft[target.draftId]
      if (!existing || existing.chapterNumber !== target.chapterNumber || !existing.review) return state
      return {
        byDraft: updateDraftSlot(state.byDraft, target.draftId, {
          chapterNumber: existing.chapterNumber,
          ...(existing.annotations ? { annotations: existing.annotations } : {}),
        }),
      }
    })
  },

  getInlineAnnotations: (target, rawDocText) => {
    if (!target) return []
    const state = get()
    if (!sameProjectSessionContext(state.session, target.session)) return []
    const slot = state.byDraft[target.draftId]
    if (!slot || slot.chapterNumber !== target.chapterNumber || !slot.annotations?.length) return []
    return rawDocText !== undefined
      ? sanitizeAnnotationsForDoc(slot.annotations, rawDocText)
      : slot.annotations.map(item => ({ ...item }))
  },

  setInlineAnnotations: (target, annotations, rawDocText) => {
    if (!target || !sameProjectSessionContext(get().session, target.session)) return
    const next = rawDocText !== undefined
      ? sanitizeAnnotationsForDoc(annotations, rawDocText)
      : annotations.map(item => ({ ...item }))
    set(state => {
      if (!sameProjectSessionContext(state.session, target.session)) return state
      const existing = state.byDraft[target.draftId]
      const preservedReview = existing?.chapterNumber === target.chapterNumber
        ? existing.review
        : undefined
      return {
        byDraft: updateDraftSlot(state.byDraft, target.draftId, {
          chapterNumber: target.chapterNumber,
          ...(preservedReview ? { review: preservedReview } : {}),
          ...(next.length > 0 ? { annotations: next } : {}),
        }),
      }
    })
  },

  clearInlineAnnotations: (target) => {
    if (!target) return
    get().clearDraftInlineAnnotations(target.session, target.draftId)
  },

  clearDraftInlineAnnotations: (session, draftId) => {
    if (!session || !isPositiveSafeInteger(draftId)) return
    if (!sameProjectSessionContext(get().session, session)) return
    set(state => {
      if (!sameProjectSessionContext(state.session, session)) return state
      const existing = state.byDraft[draftId]
      if (!existing?.annotations) return state
      return {
        byDraft: updateDraftSlot(state.byDraft, draftId, {
          chapterNumber: existing.chapterNumber,
          ...(existing.review ? { review: existing.review } : {}),
        }),
      }
    })
  },

  clearDraftEphemeralState: (session, draftId) => {
    if (!session || !isPositiveSafeInteger(draftId)) return
    if (!sameProjectSessionContext(get().session, session)) return
    set(state => {
      if (!sameProjectSessionContext(state.session, session) || !(draftId in state.byDraft)) return state
      return { byDraft: updateDraftSlot(state.byDraft, draftId, null) }
    })
  },

  clearChapterEphemeralDrafts: (session, chapterNumber) => {
    if (!session || !isPositiveSafeInteger(chapterNumber)) return
    if (!sameProjectSessionContext(get().session, session)) return
    set(state => {
      if (!sameProjectSessionContext(state.session, session)) return state
      const byDraft = omitDraftsWhere(state.byDraft, (_draftId, slot) => slot.chapterNumber === chapterNumber)
      return byDraft === state.byDraft ? state : { byDraft }
    })
  },

  clearProjectEphemeralDrafts: (session) => {
    if (!session || !sameProjectSessionContext(get().session, session)) return
    set(state => {
      if (!sameProjectSessionContext(state.session, session) || Object.keys(state.byDraft).length === 0) return state
      return { byDraft: {} }
    })
  },

  clearAllEphemeralDrafts: () => {
    set({ session: readLiveStoreSession(), byDraft: {} })
  },
}))

if (typeof useProjectStore.subscribe === 'function') {
  useProjectStore.subscribe((state) => {
    useChapterEphemeralDraftStore.getState().syncSession(
      projectSessionContextFromProject(state.currentProject),
    )
  })
}

globalEventBus.on('FINALIZE_COMPLETE', ({ chapterNumber, projectSession }) => {
  useChapterEphemeralDraftStore.getState().clearChapterEphemeralDrafts(projectSession, chapterNumber)
})

globalEventBus.on('PROJECT_CHANGED', ({ projectSession }) => {
  const live = readLiveStoreSession() ?? getActiveProjectSessionContext()
  if (live && !sameProjectSessionContext(live, projectSession)) return
  useChapterEphemeralDraftStore.getState().syncSession(projectSession)
})
