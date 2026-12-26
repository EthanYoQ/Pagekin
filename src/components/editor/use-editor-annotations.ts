import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { EditorView, Decoration, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { EditorSelection, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state'
import type { ReactCodeMirrorRef } from '@uiw/react-codemirror'
import type { LocalizedText } from '../../i18n/core'
import { EDITOR_INLINE_ANNOTATION_MAX_COUNT, type EditorInlineAnnotation } from '../../shared/editor-inline-generation'
import { sameProjectPathKey, sameProjectSessionContext } from '../../shared/project-session-context'
import {
  sameChapterDraftEphemeralTarget,
  sanitizeAnnotationsForDoc,
  useChapterEphemeralDraftStore,
  type ChapterDraftEphemeralTarget,
  type ChapterEphemeralDraftState,
} from '../../stores/chapter-ephemeral-draft-store'
import { useEditorStore } from '../../stores/editor-store'

const setAnnotationDecorations = StateEffect.define<DecorationSet>()

export const annotationDecorationField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    const mapped = transaction.docChanged ? decorations.map(transaction.changes) : decorations
    for (const effect of transaction.effects) {
      if (effect.is(setAnnotationDecorations)) return effect.value
    }
    return mapped
  },
  provide: field => EditorView.decorations.from(field),
})

export function selectInCenter(view: EditorView, from: number, to: number): void {
  const docLength = view.state.doc.length
  const safeFrom = Math.max(0, Math.min(from, docLength))
  const safeTo = Math.max(safeFrom, Math.min(to, docLength))
  const range = EditorSelection.range(safeFrom, safeTo)
  view.dispatch({ selection: range, effects: EditorView.scrollIntoView(range, { y: 'center' }) })
  view.focus()
}

function readPersistedAnnotationsSlot(
  state: Pick<ChapterEphemeralDraftState, 'session' | 'byDraft'>,
  target: ChapterDraftEphemeralTarget | null,
): readonly EditorInlineAnnotation[] | null {
  if (!target || !sameProjectSessionContext(state.session, target.session)) return null
  const slot = state.byDraft[target.draftId]
  if (!slot || slot.chapterNumber !== target.chapterNumber) return null
  return slot.annotations ?? null
}

export interface UseEditorAnnotationsOptions {
  editorRef: RefObject<ReactCodeMirrorRef | null>
  content: string
  persistenceTarget: ChapterDraftEphemeralTarget | null
  uiText: LocalizedText
  onAnnotationAdded?: (first: boolean) => void
  onAnnotationsCleared?: () => void
}

export function useEditorAnnotations({
  editorRef,
  content,
  persistenceTarget,
  uiText,
  onAnnotationAdded,
  onAnnotationsCleared,
}: UseEditorAnnotationsOptions) {
  const [noteDraft, setNoteDraft] = useState<string | null>(null)
  const [noteError, setNoteError] = useState<string | null>(null)
  const persistedAnnotations = useChapterEphemeralDraftStore(
    state => readPersistedAnnotationsSlot(state, persistenceTarget),
  )
  const [annotations, setAnnotations] = useState<EditorInlineAnnotation[]>(() => (
    persistenceTarget
      ? useChapterEphemeralDraftStore.getState().getInlineAnnotations(persistenceTarget, content)
      : []
  ))
  const [trackedTarget, setTrackedTarget] = useState<ChapterDraftEphemeralTarget | null>(persistenceTarget)
  if (!sameChapterDraftEphemeralTarget(trackedTarget, persistenceTarget)) {
    setTrackedTarget(persistenceTarget)
    setAnnotations(
      persistenceTarget
        ? useChapterEphemeralDraftStore.getState().getInlineAnnotations(persistenceTarget, content)
        : [],
    )
  }

  const annotationsRef = useRef(annotations)
  const persistenceTargetRef = useRef(persistenceTarget)
  const contentRef = useRef(content)
  const lastSelfPersistedRef = useRef<readonly EditorInlineAnnotation[] | null>(persistedAnnotations)
  useLayoutEffect(() => {
    annotationsRef.current = annotations
    persistenceTargetRef.current = persistenceTarget
    contentRef.current = content
  }, [annotations, persistenceTarget, content])

  const applyAnnotationDecorations = useCallback((
    view: EditorView | undefined,
    list: readonly EditorInlineAnnotation[] = annotationsRef.current,
  ) => {
    if (!view) return
    const safe = sanitizeAnnotationsForDoc(list, view.state.doc.toString())
    const docLength = view.state.doc.length
    const builder = new RangeSetBuilder<Decoration>()
    for (const annotation of safe) {
      if (annotation.from >= 0 && annotation.to <= docLength && annotation.to > annotation.from) {
        builder.add(
          annotation.from,
          annotation.to,
          Decoration.mark({ class: 'cm-editor-annotation', attributes: { title: annotation.instruction } }),
        )
      }
    }
    view.dispatch({ effects: setAnnotationDecorations.of(builder.finish()) })
  }, [])

  useLayoutEffect(() => {
    if (!persistenceTarget) {
      lastSelfPersistedRef.current = null
      return
    }
    if (persistedAnnotations === lastSelfPersistedRef.current) return
    lastSelfPersistedRef.current = persistedAnnotations
    const docText = editorRef.current?.view?.state.doc.toString() ?? contentRef.current
    const reconciled = persistedAnnotations
      ? sanitizeAnnotationsForDoc(persistedAnnotations, docText)
      : []
    annotationsRef.current = reconciled
    setAnnotations(reconciled)
    applyAnnotationDecorations(editorRef.current?.view, reconciled)
  }, [applyAnnotationDecorations, editorRef, persistedAnnotations, persistenceTarget])

  const commitAnnotations = useCallback((
    next: EditorInlineAnnotation[],
    authoritativeDocText: string,
  ) => {
    const target = persistenceTargetRef.current
    const normalized = target ? sanitizeAnnotationsForDoc(next, authoritativeDocText) : next
    annotationsRef.current = normalized
    setAnnotations(normalized)
    if (!target) return
    const store = useChapterEphemeralDraftStore.getState()
    if (normalized.length === 0) {
      store.clearInlineAnnotations(target)
    } else {
      const uri = `ai-novel://draft/${target.draftId}`
      const tab = useEditorStore.getState().tabs.find(candidate => (
        candidate.projectKey !== undefined
        && sameProjectPathKey(candidate.projectKey, target.session.projectPath)
        && (candidate.draftId === target.draftId || candidate.filePath === uri)
      ))
      store.setInlineAnnotations(target, normalized, authoritativeDocText, tab?.savedContent)
    }
    lastSelfPersistedRef.current = readPersistedAnnotationsSlot(
      useChapterEphemeralDraftStore.getState(),
      target,
    )
  }, [])

  useEffect(() => {
    applyAnnotationDecorations(editorRef.current?.view, annotations)
  }, [annotations, applyAnnotationDecorations, editorRef])

  const annotated = annotations.length > 0
  const wasAnnotated = useRef(false)
  useEffect(() => {
    if (wasAnnotated.current && !annotated) onAnnotationsCleared?.()
    wasAnnotated.current = annotated
  }, [annotated, onAnnotationsCleared])

  const syncAnnotationsOnDocUpdate = useCallback((v: ViewUpdate, newText: string) => {
    const current = annotationsRef.current
    if (current.length === 0) return
    const oldLength = v.startState.doc.length
    const newLength = newText.length
    const mapped = current.flatMap(annotation => {
      if (annotation.from < 0 || annotation.to > oldLength || annotation.to <= annotation.from) return []
      const from = v.changes.mapPos(annotation.from, 1)
      const to = v.changes.mapPos(annotation.to, -1)
      return from >= 0 && to <= newLength && to > from
        ? [{ ...annotation, from, to, selectedText: newText.slice(from, to) }]
        : []
    })
    commitAnnotations(mapped, newText)
  }, [commitAnnotations])

  const syncAnnotationsOnExternalContent = useCallback((externalContent: string) => {
    const target = persistenceTargetRef.current
    if (!target) {
      if (annotationsRef.current.length > 0) {
        annotationsRef.current = []
        setAnnotations([])
      }
      return
    }
    const sanitized = sanitizeAnnotationsForDoc(annotationsRef.current, externalContent)
    commitAnnotations(sanitized, externalContent)
  }, [commitAnnotations])

  const submitNote = useCallback((
    selectionRange: { from: number; to: number } | null,
    onSubmitted: () => void,
  ) => {
    const instruction = noteDraft ?? ''
    const view = editorRef.current?.view
    if (!instruction.trim() || !selectionRange || !view) return
    const docLength = view.state.doc.length
    const from = Math.max(0, Math.min(selectionRange.from, docLength))
    const to = Math.max(from, Math.min(selectionRange.to, docLength))
    if (to <= from) return
    const current = annotationsRef.current
    if (current.length >= EDITOR_INLINE_ANNOTATION_MAX_COUNT) {
      setNoteError(uiText(
        `最多保留 ${EDITOR_INLINE_ANNOTATION_MAX_COUNT} 条批注`,
        `You can keep up to ${EDITOR_INLINE_ANNOTATION_MAX_COUNT} annotations.`,
        `注釈は${EDITOR_INLINE_ANNOTATION_MAX_COUNT}件まで保持できます。`,
      ))
      return
    }
    if (current.some(annotation => from < annotation.to && to > annotation.from)) {
      setNoteError(uiText(
        '这段正文与已有批注重叠，请先删除重叠批注',
        'This passage overlaps an existing annotation. Remove the overlapping annotation first.',
        'この箇所にはすでに注釈があります。重なる注釈を先に削除してください。',
      ))
      return
    }
    const docText = view.state.doc.toString()
    const annotation: EditorInlineAnnotation = {
      id: crypto.randomUUID(),
      from,
      to,
      selectedText: docText.slice(from, to),
      instruction,
    }
    const next = [...current, annotation].sort((a, b) => a.from - b.from || a.to - b.to)
    const wasEmpty = current.length === 0
    commitAnnotations(next, docText)
    setNoteDraft(null)
    setNoteError(null)
    onSubmitted()
    onAnnotationAdded?.(wasEmpty)
    view.contentDOM.focus({ preventScroll: true })
  }, [commitAnnotations, editorRef, noteDraft, onAnnotationAdded, uiText])

  const cancelNote = useCallback(() => {
    setNoteDraft(null)
    setNoteError(null)
    editorRef.current?.view?.focus()
  }, [editorRef])

  const removeAnnotations = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return
    const idSet = new Set(ids)
    const target = persistenceTargetRef.current
    if (target) {
      useChapterEphemeralDraftStore.getState().removeInlineAnnotations(target, ids)
      lastSelfPersistedRef.current = readPersistedAnnotationsSlot(
        useChapterEphemeralDraftStore.getState(),
        target,
      )
    }
    const next = annotationsRef.current.filter(annotation => !idSet.has(annotation.id))
    if (next.length === annotationsRef.current.length) return
    annotationsRef.current = next
    setAnnotations(next)
  }, [])

  const removeAnnotation = useCallback((id: string) => {
    removeAnnotations([id])
  }, [removeAnnotations])

  const clearAnnotations = useCallback(() => {
    annotationsRef.current = []
    setAnnotations([])
    lastSelfPersistedRef.current = null
    const target = persistenceTargetRef.current
    if (target) useChapterEphemeralDraftStore.getState().clearInlineAnnotations(target)
  }, [])

  const locateAnnotation = useCallback((annotation: EditorInlineAnnotation) => {
    const view = editorRef.current?.view
    if (view) selectInCenter(view, annotation.from, annotation.to)
  }, [editorRef])

  return {
    annotations,
    noteDraft,
    setNoteDraft,
    noteError,
    setNoteError,
    submitNote,
    cancelNote,
    removeAnnotation,
    removeAnnotations,
    clearAnnotations,
    locateAnnotation,
    applyAnnotationDecorations,
    syncAnnotationsOnDocUpdate,
    syncAnnotationsOnExternalContent,
  }
}
