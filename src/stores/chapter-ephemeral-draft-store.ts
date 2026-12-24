import { create } from 'zustand'
import { EDITOR_INLINE_ANNOTATION_MAX_COUNT, type EditorInlineAnnotation } from '../shared/editor-inline-generation'
import { globalEventBus } from '../shared/event-bus'
import type { HumanConfirmedReviewItem } from '../shared/human-confirmed-review'
import { projectPathKey } from '../shared/project-session-context'
import type { ReviewFindingStatus } from '../shared/review-cycle'

export type EphemeralReviewSeverity = 'error' | 'warning' | 'pass' | 'unknown'

export interface EphemeralReviewItem extends HumanConfirmedReviewItem {
  id: string
  reviewItemIndex: number
  severity: EphemeralReviewSeverity
  findingStatus?: ReviewFindingStatus
}

export type ChapterDraftEphemeralKey = string & { readonly __brand: 'ChapterDraftEphemeralKey' }

export interface EphemeralReviewChecklistDraft {
  readonly reviewSourceId: number
  readonly items: readonly EphemeralReviewItem[]
  readonly customItems: readonly EphemeralReviewItem[]
  readonly overallGuidance: string
  readonly editingChecklist: boolean
}

export interface EphemeralReviewChecklistInput {
  readonly reviewSourceId: number
  readonly items: readonly EphemeralReviewItem[]
  readonly overallGuidance: string
  readonly editingChecklist: boolean
}

export interface ChapterEphemeralDraftState {
  activeProjectKey: string | null
  reviewDrafts: Readonly<Record<string, EphemeralReviewChecklistDraft>>
  inlineAnnotations: Readonly<Record<string, readonly EditorInlineAnnotation[]>>
  getReviewDraft: (key: ChapterDraftEphemeralKey | null | undefined, expectedReviewSourceId?: number) => EphemeralReviewChecklistDraft | null
  setReviewDraft: (key: ChapterDraftEphemeralKey | null | undefined, input: EphemeralReviewChecklistInput) => void
  clearReviewDraft: (key: ChapterDraftEphemeralKey | null | undefined) => void
  getInlineAnnotations: (key: ChapterDraftEphemeralKey | null | undefined, docText?: string) => EditorInlineAnnotation[]
  setInlineAnnotations: (key: ChapterDraftEphemeralKey | null | undefined, annotations: readonly EditorInlineAnnotation[], docText?: string) => void
  clearInlineAnnotations: (key: ChapterDraftEphemeralKey | null | undefined) => void
  clearDraftEphemeralState: (key: ChapterDraftEphemeralKey | null | undefined) => void
  clearChapterEphemeralDrafts: (projectPath: string | null | undefined, chapterNumber: number) => void
  clearProjectEphemeralDrafts: (projectPath: string | null | undefined) => void
  syncActiveProjectPath: (projectPath: string | null | undefined) => void
  clearAllEphemeralDrafts: () => void
}

export function isChapterDraftEphemeralKey(value: string): value is ChapterDraftEphemeralKey {
  return /^[^\r\n]+::ch:[1-9]\d*::draft:[1-9]\d*$/u.test(value)
}

export function makeChapterDraftEphemeralKey(
  projectPath: string | null | undefined,
  chapterNumber: number | null | undefined,
  draftId: number | null | undefined,
): ChapterDraftEphemeralKey | null {
  const normalizedProject = projectPathKey(projectPath)
  if (!normalizedProject) return null
  if (typeof chapterNumber !== 'number' || !Number.isSafeInteger(chapterNumber) || chapterNumber <= 0) return null
  if (typeof draftId !== 'number' || !Number.isSafeInteger(draftId) || draftId <= 0) return null
  const candidate = `${normalizedProject}::ch:${chapterNumber}::draft:${draftId}`
  return isChapterDraftEphemeralKey(candidate) ? candidate : null
}

function cloneReviewItem(item: EphemeralReviewItem): EphemeralReviewItem {
  return {
    ...item,
    ...(item.follows ? { follows: { ...item.follows } } : {}),
  }
}

function omitMatchingKeys<T>(
  record: Readonly<Record<string, T>>,
  shouldOmit: (key: string) => boolean,
): Readonly<Record<string, T>> {
  let changed = false
  const next: Record<string, T> = {}
  for (const [key, value] of Object.entries(record)) {
    if (shouldOmit(key)) {
      changed = true
    } else {
      next[key] = value
    }
  }
  return changed ? next : record
}

export function sanitizeAnnotationsForDoc(
  annotations: readonly EditorInlineAnnotation[],
  docText: string,
): EditorInlineAnnotation[] {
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
      || typeof annotation.instruction !== 'string'
      || !annotation.instruction.trim()
    ) continue
    if (annotation.from >= docLength || annotation.to <= 0) continue
    const from = Math.max(0, Math.min(annotation.from, docLength))
    const to = Math.max(0, Math.min(annotation.to, docLength))
    if (to <= from) continue
    candidates.push({
      id: annotation.id,
      from,
      to,
      selectedText: docText.slice(from, to),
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
  activeProjectKey: null,
  reviewDrafts: {},
  inlineAnnotations: {},

  getReviewDraft: (key, expectedReviewSourceId) => {
    if (!key) return null
    const draft = get().reviewDrafts[key]
    if (!draft) return null
    if (expectedReviewSourceId !== undefined && draft.reviewSourceId !== expectedReviewSourceId) return null
    const items = draft.items.map(cloneReviewItem)
    return {
      reviewSourceId: draft.reviewSourceId,
      items,
      customItems: items.filter(item => item.origin === 'author'),
      overallGuidance: draft.overallGuidance,
      editingChecklist: draft.editingChecklist,
    }
  },

  setReviewDraft: (key, input) => {
    if (!key || !Number.isSafeInteger(input.reviewSourceId) || input.reviewSourceId <= 0) return
    const items = input.items.map(cloneReviewItem)
    const entry: EphemeralReviewChecklistDraft = {
      reviewSourceId: input.reviewSourceId,
      items,
      customItems: items.filter(item => item.origin === 'author'),
      overallGuidance: input.overallGuidance,
      editingChecklist: input.editingChecklist,
    }
    set(state => ({
      reviewDrafts: { ...state.reviewDrafts, [key]: entry },
    }))
  },

  clearReviewDraft: (key) => {
    if (!key || !(key in get().reviewDrafts)) return
    set(state => ({
      reviewDrafts: omitMatchingKeys(state.reviewDrafts, candidate => candidate === key),
    }))
  },

  getInlineAnnotations: (key, docText) => {
    if (!key) return []
    const stored = get().inlineAnnotations[key]
    if (!stored || stored.length === 0) return []
    return docText !== undefined
      ? sanitizeAnnotationsForDoc(stored, docText)
      : stored.map(item => ({ ...item }))
  },

  setInlineAnnotations: (key, annotations, docText) => {
    if (!key) return
    const next = docText !== undefined
      ? sanitizeAnnotationsForDoc(annotations, docText)
      : annotations.map(item => ({ ...item }))
    if (next.length === 0) {
      if (!(key in get().inlineAnnotations)) return
      set(state => ({
        inlineAnnotations: omitMatchingKeys(state.inlineAnnotations, candidate => candidate === key),
      }))
      return
    }
    set(state => ({
      inlineAnnotations: { ...state.inlineAnnotations, [key]: next },
    }))
  },

  clearInlineAnnotations: (key) => {
    if (!key || !(key in get().inlineAnnotations)) return
    set(state => ({
      inlineAnnotations: omitMatchingKeys(state.inlineAnnotations, candidate => candidate === key),
    }))
  },

  clearDraftEphemeralState: (key) => {
    if (!key) return
    set(state => ({
      reviewDrafts: omitMatchingKeys(state.reviewDrafts, candidate => candidate === key),
      inlineAnnotations: omitMatchingKeys(state.inlineAnnotations, candidate => candidate === key),
    }))
  },

  clearChapterEphemeralDrafts: (projectPath, chapterNumber) => {
    const normalizedProject = projectPathKey(projectPath)
    if (!normalizedProject || !Number.isSafeInteger(chapterNumber) || chapterNumber <= 0) return
    const prefix = `${normalizedProject}::ch:${chapterNumber}::draft:`
    set(state => ({
      reviewDrafts: omitMatchingKeys(state.reviewDrafts, key => key.startsWith(prefix)),
      inlineAnnotations: omitMatchingKeys(state.inlineAnnotations, key => key.startsWith(prefix)),
    }))
  },

  clearProjectEphemeralDrafts: (projectPath) => {
    const normalizedProject = projectPathKey(projectPath)
    if (!normalizedProject) return
    const prefix = `${normalizedProject}::ch:`
    set(state => ({
      reviewDrafts: omitMatchingKeys(state.reviewDrafts, key => key.startsWith(prefix)),
      inlineAnnotations: omitMatchingKeys(state.inlineAnnotations, key => key.startsWith(prefix)),
    }))
  },

  syncActiveProjectPath: (projectPath) => {
    const normalizedProject = projectPathKey(projectPath)
    if (!normalizedProject) {
      set({ activeProjectKey: null, reviewDrafts: {}, inlineAnnotations: {} })
      return
    }
    const prefix = `${normalizedProject}::ch:`
    set(state => ({
      activeProjectKey: normalizedProject,
      reviewDrafts: state.activeProjectKey === normalizedProject
        ? state.reviewDrafts
        : omitMatchingKeys(state.reviewDrafts, key => !key.startsWith(prefix)),
      inlineAnnotations: state.activeProjectKey === normalizedProject
        ? state.inlineAnnotations
        : omitMatchingKeys(state.inlineAnnotations, key => !key.startsWith(prefix)),
    }))
  },

  clearAllEphemeralDrafts: () => {
    set({ activeProjectKey: null, reviewDrafts: {}, inlineAnnotations: {} })
  },
}))

globalEventBus.on('FINALIZE_COMPLETE', ({ projectPath, chapterNumber }) => {
  useChapterEphemeralDraftStore.getState().clearChapterEphemeralDrafts(projectPath, chapterNumber)
})

globalEventBus.on('PROJECT_CHANGED', ({ projectPath }) => {
  useChapterEphemeralDraftStore.getState().syncActiveProjectPath(projectPath)
})
