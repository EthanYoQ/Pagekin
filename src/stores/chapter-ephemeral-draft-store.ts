import { useMemo } from 'react'
import { create } from 'zustand'
import { EDITOR_INLINE_ANNOTATION_MAX_COUNT, type EditorInlineAnnotation } from '../shared/editor-inline-generation'
import { globalEventBus } from '../shared/event-bus'
import type { HumanConfirmedReviewItem } from '../shared/human-confirmed-review'
import type { ProjectSessionContext } from '../shared/ipc-channels'
import { parseResourceUri } from '../shared/project-paths'
import {
  getActiveProjectSessionContext,
  isProjectSessionContext,
  projectPathKey,
  projectSessionContextFromProject,
  sameProjectPathKey,
  sameProjectSessionContext,
} from '../shared/project-session-context'
import type { ReviewFindingStatus } from '../shared/review-cycle'
import { normalizeLineEndings, type StaleAnnotationWarning } from '../shared/unsaved-edits'
import { useProjectStore } from './project-store'

export type EphemeralReviewSeverity = 'error' | 'warning' | 'pass' | 'unknown'

export interface EphemeralReviewItem extends HumanConfirmedReviewItem {
  id: string
  reviewItemIndex: number
  severity: EphemeralReviewSeverity
  findingStatus?: ReviewFindingStatus
}

export interface EphemeralReviewChecklistDraftInput {
  readonly reviewSourceId: number
  readonly items: readonly EphemeralReviewItem[]
  readonly overallGuidance: string
}

export interface EphemeralReviewChecklistDraft extends EphemeralReviewChecklistDraftInput {
  readonly revision: number
}

export interface DraftEphemeralSlot {
  readonly chapterNumber: number
  readonly review?: EphemeralReviewChecklistDraft
  readonly annotations?: readonly EditorInlineAnnotation[]
  readonly annotationDocText?: string
  readonly annotationSavedContent?: string
  readonly staleAnnotationWarning?: StaleAnnotationWarning
}

export interface RestoreInlineAnnotationsInput {
  readonly annotations: readonly EditorInlineAnnotation[]
  readonly docText: string
  readonly savedContent: string
  readonly staleWarning?: StaleAnnotationWarning
}

export interface ChapterDraftEphemeralTarget {
  readonly session: ProjectSessionContext
  readonly chapterNumber: number
  readonly draftId: number
}

export interface UseChapterDraftEphemeralTargetOptions {
  readonly projectKey: string | null | undefined
  readonly chapterNumber: number | null | undefined
  readonly draftId: number | null | undefined
  readonly enabled?: boolean
}

export interface ClearReviewDraftOptions {
  readonly expectedRevision?: number | null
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
    input: EphemeralReviewChecklistDraftInput,
  ) => void
  clearReviewDraft: (
    target: ChapterDraftEphemeralTarget | null | undefined,
    options?: ClearReviewDraftOptions,
  ) => void
  getInlineAnnotations: (
    target: ChapterDraftEphemeralTarget | null | undefined,
    rawDocText?: string,
  ) => EditorInlineAnnotation[]
  setInlineAnnotations: (
    target: ChapterDraftEphemeralTarget | null | undefined,
    annotations: readonly EditorInlineAnnotation[],
    rawDocText?: string,
    savedContent?: string,
  ) => void
  restoreInlineAnnotations: (
    target: ChapterDraftEphemeralTarget | null | undefined,
    input: RestoreInlineAnnotationsInput,
  ) => void
  getStaleAnnotationWarning: (
    target: ChapterDraftEphemeralTarget | null | undefined,
  ) => StaleAnnotationWarning | null
  clearStaleAnnotationWarning: (
    target: ChapterDraftEphemeralTarget | null | undefined,
  ) => void
  removeInlineAnnotations: (
    target: ChapterDraftEphemeralTarget | null | undefined,
    annotationIds: readonly string[],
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

export function useChapterDraftEphemeralTarget({
  projectKey,
  chapterNumber,
  draftId,
  enabled = true,
}: UseChapterDraftEphemeralTargetOptions): ChapterDraftEphemeralTarget | null {
  const projectId = useProjectStore(s => s.currentProject?.id ?? null)
  const sessionLease = useProjectStore(s => s.currentProject?.sessionLease ?? null)
  const projectPath = useProjectStore(s => s.currentProject?.path ?? null)
  const active = getActiveProjectSessionContext()
  const activeProjectId = active?.projectId ?? null
  const activeLeaseId = active?.leaseId ?? null
  const activeProjectPath = active?.projectPath ?? null
  return useMemo(() => {
    if (!enabled || !projectKey || !projectId || !sessionLease || !projectPath) return null
    const session = { projectId, leaseId: sessionLease, projectPath }
    if (
      !activeProjectId
      || !activeLeaseId
      || !activeProjectPath
      || !sameProjectSessionContext(session, {
        projectId: activeProjectId,
        leaseId: activeLeaseId,
        projectPath: activeProjectPath,
      })
      || !sameProjectPathKey(projectPath, projectKey)
    ) {
      return null
    }
    return makeChapterDraftEphemeralTarget(session, chapterNumber, draftId)
  }, [
    activeLeaseId,
    activeProjectId,
    activeProjectPath,
    chapterNumber,
    draftId,
    enabled,
    projectId,
    projectKey,
    projectPath,
    sessionLease,
  ])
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

export const normalizeEditorDocText = normalizeLineEndings

export function draftIdOfChapterTab(
  tab: { type?: string; draftId?: number; filePath?: string } | null | undefined,
): number | null {
  if (!tab || tab.type !== 'chapter') return null
  if (isPositiveSafeInteger(tab.draftId)) return tab.draftId
  const parsed = tab.filePath ? parseResourceUri(tab.filePath) : null
  return parsed?.kind === 'draft' ? parsed.id : null
}

export function findChapterDraftTab<T extends { projectKey?: string; draftId?: number; filePath?: string }>(
  tabs: readonly T[],
  projectPath: string,
  draftId: number,
): T | undefined {
  const uri = `ai-novel://draft/${draftId}`
  return tabs.find(candidate => (
    candidate.projectKey !== undefined
    && sameProjectPathKey(candidate.projectKey, projectPath)
    && (candidate.draftId === draftId || candidate.filePath === uri)
  ))
}

export function selectDraftEphemeralSlot(
  state: Pick<ChapterEphemeralDraftState, 'session' | 'byDraft'>,
  target: ChapterDraftEphemeralTarget | null | undefined,
): DraftEphemeralSlot | null {
  if (!target || !sameProjectSessionContext(state.session, target.session)) return null
  const slot = state.byDraft[target.draftId]
  if (!slot || slot.chapterNumber !== target.chapterNumber) return null
  return slot
}

function cloneReviewItem(item: EphemeralReviewItem): EphemeralReviewItem {
  return {
    ...item,
    ...(item.follows ? { follows: { ...item.follows } } : {}),
  }
}

function sameReviewItem(left: EphemeralReviewItem, right: EphemeralReviewItem): boolean {
  return left.id === right.id
    && left.reviewItemIndex === right.reviewItemIndex
    && left.category === right.category
    && left.severity === right.severity
    && left.description === right.description
    && left.quote === right.quote
    && left.stableFactKey === right.stableFactKey
    && left.sourceChapter === right.sourceChapter
    && left.goalId === right.goalId
    && left.findingId === right.findingId
    && left.findingStatus === right.findingStatus
    && left.verdict === right.verdict
    && left.authorReopened === right.authorReopened
    && left.change === right.change
    && left.decision === right.decision
    && left.origin === right.origin
    && Boolean(left.follows) === Boolean(right.follows)
    && left.follows?.item === right.follows?.item
    && left.follows?.severity === right.follows?.severity
}

function sameReviewDraftContent(
  left: EphemeralReviewChecklistDraftInput,
  right: EphemeralReviewChecklistDraftInput,
): boolean {
  return left.reviewSourceId === right.reviewSourceId
    && left.overallGuidance === right.overallGuidance
    && left.items.length === right.items.length
    && left.items.every((item, index) => sameReviewItem(item, right.items[index]!))
}

function cloneStaleAnnotationWarning(warning: StaleAnnotationWarning): StaleAnnotationWarning {
  return {
    invalidatedCount: warning.invalidatedCount,
    snippets: [...warning.snippets],
  }
}

function buildDraftSlot(
  chapterNumber: number,
  fields: Omit<DraftEphemeralSlot, 'chapterNumber'>,
): DraftEphemeralSlot {
  const hasAnnotations = Boolean(fields.annotations && fields.annotations.length > 0)
  const hasWarning = Boolean(
    fields.staleAnnotationWarning && fields.staleAnnotationWarning.invalidatedCount > 0,
  )
  return {
    chapterNumber,
    ...(fields.review !== undefined ? { review: fields.review } : {}),
    ...(hasAnnotations ? { annotations: fields.annotations } : {}),
    ...(hasAnnotations && fields.annotationDocText !== undefined ? { annotationDocText: fields.annotationDocText } : {}),
    ...(hasAnnotations && fields.annotationSavedContent !== undefined ? { annotationSavedContent: fields.annotationSavedContent } : {}),
    ...(hasWarning ? { staleAnnotationWarning: fields.staleAnnotationWarning } : {}),
  }
}

function annotationFieldsOf(
  slot: DraftEphemeralSlot | undefined,
): Pick<DraftEphemeralSlot, 'annotations' | 'annotationDocText' | 'annotationSavedContent' | 'staleAnnotationWarning'> {
  if (!slot) return {}
  return {
    annotations: slot.annotations,
    annotationDocText: slot.annotationDocText,
    annotationSavedContent: slot.annotationSavedContent,
    staleAnnotationWarning: slot.staleAnnotationWarning,
  }
}

function updateDraftSlot(
  byDraft: Readonly<Record<number, DraftEphemeralSlot>>,
  draftId: number,
  nextSlot: DraftEphemeralSlot | null,
): Readonly<Record<number, DraftEphemeralSlot>> {
  const hasContent = Boolean(
    nextSlot && (
      nextSlot.review !== undefined
      || (nextSlot.annotations && nextSlot.annotations.length > 0)
      || (nextSlot.staleAnnotationWarning && nextSlot.staleAnnotationWarning.invalidatedCount > 0)
    ),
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

let nextReviewRevision = 0

export const useChapterEphemeralDraftStore = create<ChapterEphemeralDraftState>()((set, get) => {
  const mutateIfSession = (
    session: ProjectSessionContext | null | undefined,
    update: (byDraft: Readonly<Record<number, DraftEphemeralSlot>>) => Readonly<Record<number, DraftEphemeralSlot>>,
  ) => {
    if (!session || !sameProjectSessionContext(get().session, session)) return
    set(state => {
      if (!sameProjectSessionContext(state.session, session)) return state
      const byDraft = update(state.byDraft)
      return byDraft === state.byDraft ? state : { byDraft }
    })
  }

  return {
    session: null,
    byDraft: {},

    syncSession: (next) => {
      const normalized = normalizeSession(next)
      const current = get()
      if (!normalized) {
        nextReviewRevision = 0
        if (current.session === null && Object.keys(current.byDraft).length === 0) return
        set({ session: null, byDraft: {} })
        return
      }
      if (sameProjectSessionContext(current.session, normalized)) return
      nextReviewRevision = 0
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
        revision: slot.review.revision,
        items: slot.review.items.map(cloneReviewItem),
        overallGuidance: slot.review.overallGuidance,
      }
    },

    setReviewDraft: (target, input) => {
      if (!target || !isPositiveSafeInteger(input.reviewSourceId)) return
      mutateIfSession(target.session, byDraft => {
        const existing = byDraft[target.draftId]
        const sameChapter = existing?.chapterNumber === target.chapterNumber
        if (sameChapter && existing?.review && sameReviewDraftContent(existing.review, input)) {
          return byDraft
        }
        nextReviewRevision += 1
        const review: EphemeralReviewChecklistDraft = {
          reviewSourceId: input.reviewSourceId,
          revision: nextReviewRevision,
          items: input.items.map(cloneReviewItem),
          overallGuidance: input.overallGuidance,
        }
        const preserved = sameChapter ? annotationFieldsOf(existing) : {}
        return updateDraftSlot(byDraft, target.draftId, buildDraftSlot(target.chapterNumber, {
          review,
          ...preserved,
        }))
      })
    },

    clearReviewDraft: (target, options) => {
      if (!target) return
      mutateIfSession(target.session, byDraft => {
        const existing = byDraft[target.draftId]
        if (!existing || existing.chapterNumber !== target.chapterNumber || !existing.review) return byDraft
        if (options?.expectedRevision !== undefined && existing.review.revision !== options.expectedRevision) {
          return byDraft
        }
        return updateDraftSlot(byDraft, target.draftId, buildDraftSlot(existing.chapterNumber, annotationFieldsOf(existing)))
      })
    },

    getInlineAnnotations: (target, rawDocText) => {
      if (!target) return []
      const slot = selectDraftEphemeralSlot(get(), target)
      if (!slot?.annotations?.length) return []
      return rawDocText !== undefined
        ? sanitizeAnnotationsForDoc(slot.annotations, rawDocText)
        : slot.annotations.map(item => ({ ...item }))
    },

    setInlineAnnotations: (target, annotations, rawDocText, savedContent) => {
      if (!target) return
      const next = rawDocText !== undefined
        ? sanitizeAnnotationsForDoc(annotations, rawDocText)
        : annotations.map(item => ({ ...item }))
      const normalizedDocText = rawDocText !== undefined ? normalizeEditorDocText(rawDocText) : undefined
      mutateIfSession(target.session, byDraft => {
        const existing = byDraft[target.draftId]
        const sameChapter = existing?.chapterNumber === target.chapterNumber
        const existingDocText = sameChapter ? existing.annotationDocText : undefined
        const existingSavedContent = sameChapter ? existing.annotationSavedContent : undefined
        return updateDraftSlot(byDraft, target.draftId, buildDraftSlot(target.chapterNumber, {
          review: sameChapter ? existing.review : undefined,
          annotations: next,
          annotationDocText: normalizedDocText ?? existingDocText,
          annotationSavedContent: savedContent ?? existingSavedContent,
          staleAnnotationWarning: sameChapter ? existing.staleAnnotationWarning : undefined,
        }))
      })
    },

    restoreInlineAnnotations: (target, input) => {
      if (!target) return
      const normalizedDocText = normalizeEditorDocText(input.docText)
      const next = sanitizeAnnotationsForDoc(input.annotations, normalizedDocText)
      const warning = input.staleWarning && input.staleWarning.invalidatedCount > 0
        ? cloneStaleAnnotationWarning(input.staleWarning)
        : undefined
      mutateIfSession(target.session, byDraft => {
        const existing = byDraft[target.draftId]
        const preservedReview = existing?.chapterNumber === target.chapterNumber
          ? existing.review
          : undefined
        return updateDraftSlot(byDraft, target.draftId, buildDraftSlot(target.chapterNumber, {
          review: preservedReview,
          annotations: next,
          annotationDocText: normalizedDocText,
          annotationSavedContent: input.savedContent,
          staleAnnotationWarning: warning,
        }))
      })
    },

    getStaleAnnotationWarning: (target) => {
      const slot = selectDraftEphemeralSlot(get(), target)
      if (!slot?.staleAnnotationWarning) return null
      return cloneStaleAnnotationWarning(slot.staleAnnotationWarning)
    },

    clearStaleAnnotationWarning: (target) => {
      if (!target) return
      mutateIfSession(target.session, byDraft => {
        const existing = byDraft[target.draftId]
        if (!existing || existing.chapterNumber !== target.chapterNumber || !existing.staleAnnotationWarning) return byDraft
        return updateDraftSlot(byDraft, target.draftId, buildDraftSlot(existing.chapterNumber, {
          review: existing.review,
          annotations: existing.annotations,
          annotationDocText: existing.annotationDocText,
          annotationSavedContent: existing.annotationSavedContent,
        }))
      })
    },

    removeInlineAnnotations: (target, annotationIds) => {
      if (!target || annotationIds.length === 0) return
      const idSet = new Set(annotationIds)
      mutateIfSession(target.session, byDraft => {
        const existing = byDraft[target.draftId]
        if (!existing || existing.chapterNumber !== target.chapterNumber || !existing.annotations?.length) {
          return byDraft
        }
        const remaining = existing.annotations.filter(annotation => !idSet.has(annotation.id))
        if (remaining.length === existing.annotations.length) return byDraft
        return updateDraftSlot(byDraft, target.draftId, buildDraftSlot(existing.chapterNumber, {
          review: existing.review,
          annotations: remaining,
          annotationDocText: existing.annotationDocText,
          annotationSavedContent: existing.annotationSavedContent,
          staleAnnotationWarning: existing.staleAnnotationWarning,
        }))
      })
    },

    clearInlineAnnotations: (target) => {
      if (!target) return
      mutateIfSession(target.session, byDraft => {
        const existing = byDraft[target.draftId]
        if (!existing || existing.chapterNumber !== target.chapterNumber || (!existing.annotations && !existing.staleAnnotationWarning)) {
          return byDraft
        }
        return updateDraftSlot(byDraft, target.draftId, buildDraftSlot(existing.chapterNumber, {
          review: existing.review,
        }))
      })
    },

    clearDraftInlineAnnotations: (session, draftId) => {
      if (!isPositiveSafeInteger(draftId)) return
      mutateIfSession(session, byDraft => {
        const existing = byDraft[draftId]
        if (!existing?.annotations && !existing?.staleAnnotationWarning) return byDraft
        return updateDraftSlot(byDraft, draftId, buildDraftSlot(existing.chapterNumber, {
          review: existing.review,
        }))
      })
    },

    clearDraftEphemeralState: (session, draftId) => {
      if (!isPositiveSafeInteger(draftId)) return
      mutateIfSession(session, byDraft => (
        draftId in byDraft ? updateDraftSlot(byDraft, draftId, null) : byDraft
      ))
    },

    clearChapterEphemeralDrafts: (session, chapterNumber) => {
      if (!isPositiveSafeInteger(chapterNumber)) return
      mutateIfSession(session, byDraft => (
        omitDraftsWhere(byDraft, (_draftId, slot) => slot.chapterNumber === chapterNumber)
      ))
    },

    clearProjectEphemeralDrafts: (session) => {
      mutateIfSession(session, byDraft => (Object.keys(byDraft).length === 0 ? byDraft : {}))
    },

    clearAllEphemeralDrafts: () => {
      nextReviewRevision = 0
      set({ session: readLiveStoreSession(), byDraft: {} })
    },
  }
})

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
  if (!live || !sameProjectSessionContext(live, projectSession)) return
  useChapterEphemeralDraftStore.getState().syncSession(projectSession)
})
