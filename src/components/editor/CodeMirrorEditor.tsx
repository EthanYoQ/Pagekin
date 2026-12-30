import { ignoreFailure } from '../../shared/ignore-failure'
import { useState, useRef, useEffect, useEffectEvent, useCallback, useId, useImperativeHandle, useMemo, useLayoutEffect, type Ref } from 'react'
import { createPortal } from 'react-dom'
import CodeMirror, { ReactCodeMirrorRef, EditorView, ViewUpdate } from '@uiw/react-codemirror'
import { openSearchPanel, closeSearchPanel, searchPanelOpen } from '@codemirror/search'
import { Sparkles, Bold, Check, MessageSquareText } from 'lucide-react'
import { clsx } from 'clsx'
import { Button } from '../ui/Button'
import { toast } from '../ui/Toast'
import type { QuoteLine } from './quote-lines'
import type { StaleAnnotationWarning } from '../../shared/unsaved-edits'
import { forgetMergeChoices } from './merge-segments'
import MergeView from '../stage/chapter/MergeView'
import { useThemeStore } from '../../stores/theme-store'
import type { MainGenerationRunHandle } from '../../services/generation/generation-runtime'
import { createEditorInlineGeneration } from '../../services/editor-inline-generation'
import { EDITOR_INLINE_INSTRUCTION_MAX_LENGTH, editorInlineNeedsText, hasEditorInlineText, editorInlineInsertsAfterSelection, type EditorInlineAnnotation, type EditorInlineRequest } from '../../shared/editor-inline-generation'
import { prepareEditorChapterContext } from '../../services/editor-chapter-context'
import { continuationInsert } from './continuation-insert'
import { pluralEn } from '../../shared/plural-en'
import { useProjectStore } from '../../stores/project-store'
import { resolveWritingLanguage } from '../../shared/writing-language'
import type { NovelConfig } from '../../shared/ipc-channels'
import { editorCanContinue } from '../../shared/recovery-actions'
import { routeModelId } from '../../services/model-routing'
import { countDraftUnits } from '../../shared/draft-units'
import { activeInterfaceLocale, currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { normalizeEditorDocText, type ChapterDraftEphemeralTarget } from '../../stores/chapter-ephemeral-draft-store'
import { useLayoutStore } from '../../stores/layout-store'
import { useWorkflowStore } from '../../stores/workflow-store'
import { markUsed } from '../usage-stats/usage-stats-store'
import { caughtFailure, displayedErrorMessage, failureText } from '../../i18n/app-errors'
import { note } from '../../shared/failure'
import { isTerminalProviderFailure } from '../../services/generation/generation-harness'
import { networkFailureText } from '../../services/generation/prompt-budget-failure'
import { getActiveProjectSessionContext, sameProjectSessionContext } from '../../shared/project-session-context'
import type { PaperHead } from './live-preview'
import InlineAnnotationReview from './InlineAnnotationReview'
import EditorAnnotationPanel from './EditorAnnotationPanel'
import { selectInCenter, useEditorAnnotations } from './use-editor-annotations'
import {
  clampAnchorRange,
  firstAnnotationRange,
  resolveBubbleOffscreenMode,
  useEditorBubblePosition,
} from './use-editor-bubble-position'
import {
  AI_ACTIONS,
  ANNOTATE_LABEL,
  NO_MATERIALS,
  TRIMMED_LABELS,
  actionLabel,
  createEditorBasicSetup,
  createEditorExtensions,
  createEditorTheme,
  materialsView,
  resolveActiveNote,
  resolveAnnotationRevision,
  type AnnotationRevision,
  type AnnotationRevisionPhase,
  type AnnotationRevisionStatus,
} from './codemirror-config'
import { commandKeyLabel, isComposing, isTextEntry } from '../stage/shortcut-keys'
import { FindPanelHandle } from './find-panel'
import FindPanel from './FindPanel'

export type ProseLocator = {
  locate: (passage: string, line: QuoteLine) => boolean
  openFind: () => void
  collapsePreview: () => void
}

export type CodeMirrorEditorProps = {
  ref?: Ref<ProseLocator>
  content: string
  filePath?: string
  chapterNumber?: number
  recoveryHandle?: MainGenerationRunHandle
  recoveryNonce?: number
  onGenerationHandle?: (handle: MainGenerationRunHandle) => void
  onCommitAnnotations?: (before: string, after: string, annotations: EditorInlineAnnotation[]) => Promise<boolean | void>
  editable?: boolean
  draftReadonly?: boolean
  onChange?: (content: string) => void
  onSave?: (content: string) => Promise<void> | void
  onCharCountChange?: (count: number) => void
  placeholder?: string
  hideStatusBar?: boolean
  mode?: 'document' | 'prose'
  paperHead?: PaperHead | null
  fitContent?: boolean
  stickyTopInset?: (editor: HTMLElement) => number
  paragraphIndent?: boolean
  previewActionSlot?: HTMLElement | null
  annotationSlot?: HTMLElement | null
  onAnnotationAdded?: (first: boolean) => void
  onAnnotationsCleared?: () => void
  onAnnotationRevisionChange?: (revision: AnnotationRevision | null) => void
  onAnnotationPanelObscuredChange?: (obscured: boolean) => void
  chapterAnnotations?: boolean
  annotationPersistenceTarget?: ChapterDraftEphemeralTarget | null
  staleAnnotationWarning?: StaleAnnotationWarning | null
  staleWarningProjectKey?: string
  onDismissStaleAnnotationWarning?: () => void
  batchMergePreview?: boolean
  batchMergeVersionLabel?: string
}

export type { AnnotationRevision, AnnotationRevisionPhase, AnnotationRevisionStatus }

const LARGE_DOC_CHAR_COUNT_THRESHOLD = 20_000
const LARGE_DOC_CHAR_COUNT_DEBOUNCE_MS = 150

export default function CodeMirrorEditor({
  ref,
  content,
  filePath,
  chapterNumber,
  recoveryHandle,
  recoveryNonce,
  onGenerationHandle,
  onCommitAnnotations,
  editable = true,
  draftReadonly = false,
  onChange,
  onSave,
  onCharCountChange,
  placeholder,
  mode = 'document',
  paperHead = null,
  fitContent = false,
  stickyTopInset,
  paragraphIndent: indentParagraphs = false,
  previewActionSlot,
  annotationSlot,
  onAnnotationAdded,
  onAnnotationsCleared,
  onAnnotationRevisionChange,
  onAnnotationPanelObscuredChange,
  chapterAnnotations = false,
  annotationPersistenceTarget = null,
  staleAnnotationWarning = null,
  staleWarningProjectKey,
  onDismissStaleAnnotationWarning,
  batchMergePreview = false,
  batchMergeVersionLabel,
}: CodeMirrorEditorProps) {
  const persistenceTarget = annotationPersistenceTarget ?? null
  const editorInstanceId = useId()
  const inkThemeName = useThemeStore(s => s.resolvedTheme)
  const uiText = useLocaleStore(s => s.text)
  const findLocale = useLocaleStore(activeInterfaceLocale)
  const [findPanel, setFindPanel] = useState<FindPanelHandle | null>(null)
  const editorRef = useRef<ReactCodeMirrorRef>(null)

  const normalizedContent = useMemo(() => normalizeEditorDocText(content), [content])
  const lastEmittedContentRef = useRef(normalizedContent)
  const [editorContent, setEditorContent] = useState(normalizedContent)
  const {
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
  } = useEditorAnnotations({
    editorRef,
    content: normalizedContent,
    persistenceTarget,
    uiText,
    onAnnotationAdded,
    onAnnotationsCleared,
  })
  const [inlineReview, setInlineReview] = useState<{ before: string; after: string; annotations: EditorInlineAnnotation[]; sessionKey: string; filePath?: string
    client: ReturnType<typeof createEditorInlineGeneration>; candidate: { artifactId: string; textHash: string } } | null>(null)
  const hasEmittedInitialCount = useRef(false)
  const composingRef = useRef(false)
  const pendingExternalContentRef = useRef<string | null>(null)
  const latestContentPropRef = useRef(normalizedContent)
  const charCountHandlerRef = useRef(onCharCountChange)
  const charCountTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useLayoutEffect(() => {
    latestContentPropRef.current = normalizedContent
    charCountHandlerRef.current = onCharCountChange
  }, [normalizedContent, onCharCountChange])

  const cancelScheduledCharCount = useCallback(() => {
    if (charCountTimerRef.current !== null) {
      clearTimeout(charCountTimerRef.current)
      charCountTimerRef.current = null
    }
  }, [])

  const scheduleCharCount = useCallback((text: string) => {
    cancelScheduledCharCount()
    if (!charCountHandlerRef.current) return
    if (text.length <= LARGE_DOC_CHAR_COUNT_THRESHOLD) {
      charCountHandlerRef.current(countDraftUnits(text))
      return
    }
    charCountTimerRef.current = setTimeout(() => {
      charCountTimerRef.current = null
      charCountHandlerRef.current?.(countDraftUnits(text))
    }, LARGE_DOC_CHAR_COUNT_DEBOUNCE_MS)
  }, [cancelScheduledCharCount])

  useEffect(() => cancelScheduledCharCount, [filePath, chapterNumber, cancelScheduledCharCount])

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true
  }, [])
  const handleCompositionEnd = useCallback(() => {
    composingRef.current = false
    queueMicrotask(() => {
      const pending = pendingExternalContentRef.current
      if (pending === null) return
      pendingExternalContentRef.current = null
      if (pending !== latestContentPropRef.current) return
      lastEmittedContentRef.current = pending
      syncAnnotationsOnExternalContent(pending)
      setNoteDraft(null)
      setEditorContent(pending)
      scheduleCharCount(pending)
    })
  }, [scheduleCharCount, setNoteDraft, syncAnnotationsOnExternalContent])

  const [aiResult, setAiResult] = useState<string | null>(null)
  const [aiError, setAiError] = useState<string | null>(null)
  const [batchMergeOrigin, setBatchMergeOrigin] = useState<{ documentText: string; choicesKey: string } | null>(null)
  const batchMergeOriginRef = useRef<{ documentText: string; choicesKey: string } | null>(null)
  const [batchOriginDrifted, setBatchOriginDrifted] = useState(false)
  const [batchMergeDeferred, setBatchMergeDeferred] = useState(false)
  const updateBatchMergeOrigin = useCallback((next: { documentText: string; choicesKey: string } | null) => {
    const previous = batchMergeOriginRef.current
    if (previous && previous.choicesKey !== next?.choicesKey) {
      forgetMergeChoices(previous.choicesKey)
    }
    batchMergeOriginRef.current = next
    setBatchMergeOrigin(next)
    if (!next) {
      setBatchOriginDrifted(false)
      return
    }
    const liveText = editorRef.current?.view?.state.doc.toString() ?? lastEmittedContentRef.current
    setBatchOriginDrifted(liveText !== next.documentText)
  }, [])

  useEffect(() => {
    if (!hasEmittedInitialCount.current) {
      scheduleCharCount(normalizedContent)
      hasEmittedInitialCount.current = true
    }

    if (normalizedContent !== lastEmittedContentRef.current) {
      if (composingRef.current) {
        pendingExternalContentRef.current = normalizedContent
        return
      }
      pendingExternalContentRef.current = null
      lastEmittedContentRef.current = normalizedContent
      syncAnnotationsOnExternalContent(normalizedContent)
      setNoteDraft(null)
      setEditorContent(normalizedContent)
      if (batchMergeOriginRef.current) {
        setBatchOriginDrifted(normalizedContent !== batchMergeOriginRef.current.documentText)
      }
      scheduleCharCount(normalizedContent)
    }
  }, [normalizedContent, scheduleCharCount, setNoteDraft, syncAnnotationsOnExternalContent])

  const batchChoicesKey = (sequence: number, length: number, targetPath = filePath) => (
    `batch:${editorInstanceId}:${targetPath ?? ''}:${sequence}:${length}`
  )
  const [copyFailedFor, setCopyFailedFor] = useState<string | null>(null)
  const [activeAIAction, setActiveAIAction] = useState<EditorInlineRequest['action'] | null>(null)
  const [selectionHasText, setSelectionHasText] = useState(false)
  const [activeNote, setActiveNote] = useState<string | null>(null)
  const [loadingDots, setLoadingDots] = useState('.')
  const hasActiveAI = aiResult !== null || aiError !== null
  const offscreenMode = resolveBubbleOffscreenMode(hasActiveAI, fitContent, noteDraft !== null)
  const {
    bubbleOpen,
    setBubbleOpen,
    closeBubble,
    selectionRange,
    setSelectionRange,
    bubbleVisible,
    bubbleRef,
    bubbleLeft,
    bubbleTop,
    previewMaxHeight,
    bubbleInSight,
    bubblePinned,
    anchorBatchRevision,
    revealAnchor,
    openAtAnchor,
    openAtCursor,
    mapSelectionRange,
  } = useEditorBubblePosition({
    editorRef,
    fitContent,
    findPanel,
    offscreenMode,
    stickyTopInset,
  })
  const aiRequestSequenceRef = useRef(0)
  const aiTargetRef = useRef<{
    requestSequence: number
    action: EditorInlineRequest['action']
    from: number
    to: number
    selectedText: string
    documentText: string
    filePath?: string
    sessionKey: string
    annotations?: EditorInlineAnnotation[]
    insertsAfter: boolean
  } | null>(null)
  const [materials, setMaterials] = useState(NO_MATERIALS)

  const editableRef = useRef(editable)
  const draftReadonlyRef = useRef(draftReadonly)
  const filePathRef = useRef(filePath)
  useLayoutEffect(() => { editableRef.current = editable; draftReadonlyRef.current = draftReadonly; filePathRef.current = filePath }, [editable, draftReadonly, filePath])
  const aiCandidateRef = useRef<{ artifactId: string; textHash: string } | null>(null)
  const inlineRef = useRef<ReturnType<typeof createEditorInlineGeneration> | null>(null)
  const handleResumeAI = async (modelId: string) => {
    const sequence = aiRequestSequenceRef.current
    const inlineToken = crypto.randomUUID()
    useWorkflowStore.getState().beginInlineGeneration(inlineToken, modelId)
    try {
      const receipt = await inlineRef.current?.execute()
      if (sequence !== aiRequestSequenceRef.current) return
      const failureCode = receipt?.outcome.receipt.failureCode
      if (isTerminalProviderFailure(failureCode)) { setAiError(displayedErrorMessage(currentInterfaceLocale(), failureCode)); return }
      if (!receipt || receipt.outcome.status !== 'completed' || receipt.outcome.finishReason !== 'stop') throw new Error('EDITOR_INLINE_INCOMPLETE')
      const proof = (receipt.run.candidates ?? receipt.run.artifacts).find(candidate => candidate.text === receipt.outcome.content && candidate.status === 'completed' && candidate.compositionEligible === true)
      aiCandidateRef.current = proof ? { artifactId: proof.artifactId, textHash: proof.textHash } : null
      if (aiTargetRef.current?.action === 'batch-instruct' && receipt.outcome.content) {
        updateBatchMergeOrigin({
          documentText: aiTargetRef.current.documentText,
          choicesKey: batchChoicesKey(sequence, receipt.outcome.content.length),
        })
        setBatchMergeDeferred(false)
      }
      setAiResult(receipt.outcome.content); setAiError(receipt.sourceStatus === 'current' ? null : uiText('来源已变化，结果仅可复制', 'Sources changed; the result can only be copied.', '参照元が変わったため、結果はコピーのみ可能です。'))
    } catch (cause) {
      if (sequence === aiRequestSequenceRef.current) {
        setAiError(failureText(currentInterfaceLocale(), caughtFailure(cause), {
          fallback: note('原运行未完整完成，结果不可应用', 'The original run did not complete; its result cannot be applied.', '元の実行が未完了のため、結果を適用できません。'),
        }))
      }
    } finally {
      useWorkflowStore.getState().endInlineGeneration(inlineToken)
    }
  }

  const recoveryKey = recoveryHandle ? JSON.stringify([recoveryNonce, recoveryHandle]) : ''
  const restoreRecovery = useEffectEvent((handle: MainGenerationRunHandle) => {
    const session = getActiveProjectSessionContext()
    if (!session) return
    const sequence = ++aiRequestSequenceRef.current
    inlineRef.current?.detach()
    const client = createEditorInlineGeneration(session)
    inlineRef.current = client
    void client.open({ handle }).then(recovery => {
      if (sequence !== aiRequestSequenceRef.current) return
      const target = recovery.context
      aiTargetRef.current = { ...target, requestSequence: sequence, filePath, sessionKey: JSON.stringify(session), insertsAfter: editorInlineInsertsAfterSelection(target) }
      setMaterials(materialsView(target))
      const candidates = recovery.view.candidates ?? recovery.view.artifacts
      const latest = candidates.at(-1)
      aiCandidateRef.current = latest ? { artifactId: latest.artifactId, textHash: latest.textHash } : null
      updateBatchMergeOrigin(target.action === 'batch-instruct' && latest?.text
        ? { documentText: target.documentText, choicesKey: batchChoicesKey(sequence, latest.text.length) }
        : null)
      setBatchMergeDeferred(false)
      setAiResult(latest?.text ?? '')
      const applicable = latest?.status === 'completed' && latest.compositionEligible === true && recovery.view.status !== 'cancelled' && recovery.sourceStatus === 'current'
      const resumable = editorCanContinue(recovery)
      setAiError(applicable || resumable ? null : uiText('恢复的候选不可应用，只能复制', 'The recovered candidate cannot be applied; it can only be copied.', '復元した候補はコピーできますが、適用できません。'))
      setActiveAIAction(target.action)
      setActiveNote(resolveActiveNote(target, uiText))
      const view = editorRef.current?.view
      const docLength = view?.state.doc.length ?? 0
      const fallbackRange = clampAnchorRange({ from: target.from, to: target.to }, docLength)
      const anchor = target.action === 'batch-instruct'
        ? (firstAnnotationRange(target.annotations, docLength) ?? fallbackRange)
        : fallbackRange
      if (target.action === 'batch-instruct') {
        view?.dispatch({ effects: EditorView.scrollIntoView(anchor.from, { y: 'center' }) })
      } else {
        view?.dispatch({
          selection: { anchor: anchor.from, head: anchor.to },
          effects: EditorView.scrollIntoView(anchor.from, { y: 'center' }),
        })
      }
      openAtAnchor(anchor, false)
      if (resumable) void handleResumeAI(recovery.modelId)
    }).catch(() => {
      if (sequence !== aiRequestSequenceRef.current) return
      setActiveAIAction(null)
      setAiResult('')
      setAiError(uiText('无法恢复原运行', 'The original run could not be restored.', '元の実行を復元できませんでした。'))
      openAtCursor()
    })
  })
  useEffect(() => {
    if (!recoveryKey) return
    const [, handle] = JSON.parse(recoveryKey) as [number | undefined, MainGenerationRunHandle]
    restoreRecovery(handle)
  }, [recoveryKey])

  const settingsOpen = useLayoutStore(s => s.settingsOpen)
  const hasBatchMerge = Boolean(batchMergePreview && activeAIAction === 'batch-instruct' && aiResult && batchMergeOrigin)
  const showBatchMerge = hasBatchMerge && !batchMergeDeferred
  const batchMergeStaleError = aiError ?? (hasBatchMerge && batchOriginDrifted
    ? uiText('正文或原目标已变化，结果未应用；你仍可复制预览内容', 'The document or original target changed. The result was not applied; you can still copy the preview.', '本文または対象箇所が変わったため、結果は適用されていません。プレビューの内容はコピーできます。')
    : null)
  const previewShown = (showBatchMerge || (bubbleInSight && !batchMergeDeferred)) && !!aiResult && !settingsOpen
  useEffect(() => { if (previewShown) inlineRef.current?.delivered() }, [previewShown, aiResult])
  useEffect(() => { if (!settingsOpen) inlineReview?.client.delivered() }, [settingsOpen, inlineReview])
  const revealPreview = useCallback(() => {
    if (hasBatchMerge && batchMergeDeferred && batchMergeOrigin) {
      const liveText = editorRef.current?.view?.state.doc.toString() ?? lastEmittedContentRef.current
      setBatchOriginDrifted(liveText !== batchMergeOrigin.documentText)
      setBatchMergeDeferred(false)
      return
    }
    const target = aiTargetRef.current
    if (target) revealAnchor({ from: target.from, to: target.to }, target.annotations)
    else setBubbleOpen(true)
  }, [batchMergeDeferred, batchMergeOrigin, hasBatchMerge, revealAnchor, setBubbleOpen])
  const handleRejectAI = useCallback(() => {
    if (aiResult && aiError === null) markUsed('inlineAiDismissed')
    const client = inlineRef.current
    if (client) void ignoreFailure('inline generation cancellation failed', () => client.cancel())
    aiRequestSequenceRef.current += 1
    aiTargetRef.current = null
    setAiResult(null)
    setAiError(null)
    updateBatchMergeOrigin(null)
    setBatchMergeDeferred(false)
    closeBubble()
  }, [aiError, aiResult, closeBubble, updateBatchMergeOrigin])
  const hasInlineReview = Boolean(inlineReview) || showBatchMerge
  const hasAiResult = aiResult !== null
  const isAiResultEmpty = aiResult === ''
  const hasAiError = (hasBatchMerge ? batchMergeStaleError : aiError) !== null
  const previewHidden = batchMergeDeferred || !bubbleInSight || bubblePinned
  const annotationRevision = useMemo(
    () => resolveAnnotationRevision({
      hasInlineReview,
      activeAIAction,
      hasAiResult,
      isAiResultEmpty,
      hasAiError,
      previewHidden,
    }),
    [hasInlineReview, activeAIAction, hasAiResult, isAiResultEmpty, hasAiError, previewHidden],
  )
  useEffect(() => {
    if (!annotationRevision) return
    onAnnotationRevisionChange?.({
      phase: annotationRevision.phase,
      status: annotationRevision.status,
      ...(annotationRevision.canReveal ? { reveal: revealPreview } : {}),
      ...(batchMergeDeferred && hasBatchMerge ? { discard: handleRejectAI } : {}),
    })
    return () => onAnnotationRevisionChange?.(null)
  }, [onAnnotationRevisionChange, annotationRevision, revealPreview, batchMergeDeferred, hasBatchMerge, handleRejectAI])

  useEffect(() => () => {
    inlineRef.current?.detach()
    aiRequestSequenceRef.current += 1
    aiTargetRef.current = null
    if (batchMergeOriginRef.current) {
      forgetMergeChoices(batchMergeOriginRef.current.choicesKey)
      batchMergeOriginRef.current = null
    }
  }, [])

  useEffect(() => {
    if (aiResult === '' && aiError === null) {
      const timer = setInterval(() => setLoadingDots(d => d.length >= 3 ? '.' : d + '.'), 400)
      return () => clearInterval(timer)
    }
  }, [aiResult, aiError])

  const handleUpdate = useCallback((v: ViewUpdate) => {
    if (v.docChanged) {
      const newText = v.state.doc.toString()
      const changedByAuthor = newText !== lastEmittedContentRef.current
      lastEmittedContentRef.current = newText
      if (batchMergeOriginRef.current) {
        setBatchOriginDrifted(newText !== batchMergeOriginRef.current.documentText)
      }
      if (changedByAuthor) {
        syncAnnotationsOnDocUpdate(v, newText)
        onChange?.(newText)
        scheduleCharCount(newText)
      } else {
        queueMicrotask(() => {
          if (editorRef.current?.view === v.view) applyAnnotationDecorations(v.view)
        })
      }
    }

    if (v.selectionSet || v.docChanged || v.geometryChanged) {
      if (hasActiveAI) {
        if (v.docChanged) {
          mapSelectionRange(v.changes, v.state.doc.length)
        }
      } else {
        const sel = v.state.selection.main
        if (sel.empty || sel.to - sel.from < 1) {
          closeBubble()
          setSelectionRange(null)
          setNoteDraft(null)
        } else {
          setSelectionRange({ from: sel.from, to: sel.to })
          if (v.selectionSet || v.docChanged) {
            setSelectionHasText(hasEditorInlineText(v.state.sliceDoc(sel.from, sel.to)))
            setBubbleOpen(true)
          }
        }
      }
    }
  }, [applyAnnotationDecorations, onChange, scheduleCharCount, hasActiveAI, mapSelectionRange, closeBubble, setBubbleOpen, setSelectionRange, setNoteDraft, syncAnnotationsOnDocUpdate])

  const cmTheme = useMemo(() => createEditorTheme(mode), [mode])

  const paperHeadTitle = paperHead?.title ?? null
  const paperHeadSubtitle = paperHead?.subtitle ?? ''
  const stablePaperHead = useMemo<PaperHead | null>(
    () => paperHeadTitle === null ? null : { title: paperHeadTitle, subtitle: paperHeadSubtitle },
    [paperHeadTitle, paperHeadSubtitle],
  )

  const handleFindPanelClose = useCallback((closed: FindPanelHandle) => {
    setFindPanel(current => current === closed ? null : current)
  }, [])

  const extensions = useMemo(
    () => createEditorExtensions({
      mode,
      stablePaperHead,
      findLocale,
      indentParagraphs,
      stickyTopInset,
      onFindPanelOpen: setFindPanel,
      onFindPanelClose: handleFindPanelClose,
    }),
    [mode, stablePaperHead, findLocale, indentParagraphs, stickyTopInset, handleFindPanelClose],
  )

  const handleAIAction = async (request: EditorInlineRequest, targetRange = selectionRange) => {
    let requestSequence: number | null = null
    let inlineToken: string | null = null
    try {
      if (!targetRange || !editorRef.current?.view || !editable) return
      const session = getActiveProjectSessionContext()
      if (!session) throw new Error('EDITOR_INLINE_PROJECT_REQUIRED')
      const view = editorRef.current.view
      requestSequence = ++aiRequestSequenceRef.current
      const documentText = view.state.doc.toString()
      const base = { ...request, from: targetRange.from, to: targetRange.to,
        selectedText: view.state.sliceDoc(targetRange.from, targetRange.to), documentText, ...(filePath ? { filePath } : {}) }
      inlineRef.current?.detach()
      inlineRef.current = null
      aiTargetRef.current = null
      aiCandidateRef.current = null
      setActiveAIAction(request.action)
      setActiveNote(resolveActiveNote(request, uiText))
      setNoteDraft(null); setAiResult(''); setAiError(null); updateBatchMergeOrigin(null); setBatchMergeDeferred(false); setMaterials(NO_MATERIALS)
      const modelId = routeModelId('editor-inline')
      if (!modelId) {
        setAiError(failureText(currentInterfaceLocale(), { code: 'GENERATION_MODEL_REQUIRED' }))
        return
      }
      inlineToken = crypto.randomUUID()
      useWorkflowStore.getState().beginInlineGeneration(inlineToken, modelId)
      const novelConfig: Partial<NovelConfig> = useProjectStore.getState().currentProject?.novelConfig ?? {}
      const prepared = chapterNumber === undefined ? undefined : await prepareEditorChapterContext({ session, novelConfig,
        language: resolveWritingLanguage(novelConfig.writingLanguage), chapterNumber, action: request.action, precedingChars: targetRange.from })
      if (requestSequence !== aiRequestSequenceRef.current) return
      if (filePathRef.current !== filePath || !sameProjectSessionContext(session, getActiveProjectSessionContext())) {
        setAiResult(null); setActiveAIAction(null); closeBubble()
        return
      }
      const input = prepared ? { ...base, chapterContext: prepared.context } : base
      aiTargetRef.current = { ...input, requestSequence, filePath, sessionKey: JSON.stringify(session), insertsAfter: false }
      const client = createEditorInlineGeneration(session)
      inlineRef.current = client
      const recovery = await client.open({ input, modelId, uiActionNonce: crypto.randomUUID() })
      if (requestSequence !== aiRequestSequenceRef.current) return
      aiTargetRef.current.insertsAfter = editorInlineInsertsAfterSelection(recovery.context)
      setMaterials(materialsView(recovery.context, prepared?.threadsLeftOut))
      onGenerationHandle?.(recovery.view.handle)
      const receipt = await client.execute()
      if (requestSequence !== aiRequestSequenceRef.current) return
      if (receipt.outcome.status !== 'completed' || receipt.outcome.finishReason !== 'stop') {
        setAiResult('')
        const failureCode = receipt.outcome.receipt.failureCode
        setAiError(networkFailureText(receipt.outcome.receipt, currentInterfaceLocale())
          ?? (failureCode ? displayedErrorMessage(currentInterfaceLocale(), failureCode)
            : uiText('生成未完整完成，结果不可应用', 'Generation did not complete; the result cannot be applied.', '生成が未完了のため、結果を適用できません。')))
        return
      }
      const proof = (receipt.run.candidates ?? receipt.run.artifacts).find(candidate => candidate.text === receipt.outcome.content && candidate.status === 'completed' && candidate.compositionEligible === true)
      aiCandidateRef.current = proof ? { artifactId: proof.artifactId, textHash: proof.textHash } : null
      const documentChanged = view.state.doc.toString() !== input.documentText
      if (request.action === 'batch-instruct' && proof && receipt.sourceStatus === 'current' && !documentChanged && onCommitAnnotations) {
        setInlineReview({ before: input.documentText, after: receipt.outcome.content, annotations: request.annotations, sessionKey: JSON.stringify(session), filePath, client, candidate: { artifactId: proof.artifactId, textHash: proof.textHash } })
        setAiResult(null); closeBubble()
        return
      }
      if (request.action === 'batch-instruct' && receipt.outcome.content) {
        updateBatchMergeOrigin({
          documentText: input.documentText,
          choicesKey: batchChoicesKey(requestSequence, receipt.outcome.content.length),
        })
        setBatchMergeDeferred(false)
      }
      setAiResult(receipt.outcome.content)
      if (receipt.sourceStatus !== 'current') setAiError(uiText('来源已变化，结果仅可复制', 'Sources changed; the result can only be copied.', '参照元が変わったため、結果はコピーのみ可能です。'))
      else if (request.action === 'batch-instruct' && documentChanged) setAiError(uiText('正文或原目标已变化，结果未应用；你仍可复制预览内容', 'The document or original target changed. The result was not applied; you can still copy the preview.', '本文または対象箇所が変わったため、結果は適用されていません。プレビューの内容はコピーできます。'))
    } catch (cause) {
      if (requestSequence !== aiRequestSequenceRef.current) return
      setAiResult('')
      setAiError(failureText(currentInterfaceLocale(), caughtFailure(cause), {
        fallback: note('生成失败，结果不可应用', 'Generation failed; the result cannot be applied.', '生成に失敗したため、結果を適用できません。'),
      }))
    } finally {
      if (inlineToken) useWorkflowStore.getState().endInlineGeneration(inlineToken)
    }
  }

  const handleAcceptAI = async () => {
    const target = aiTargetRef.current
    if (target && aiResult && editorRef.current?.view) {
      const view = editorRef.current.view
      if (!editable) {
        setAiError(uiText(
          '正文已变为只读，结果未应用；你仍可复制预览内容',
          'The document is now read-only. The result was not applied; you can still copy the preview.',
          '本文が読み取り専用になったため、結果は適用されていません。プレビューの内容はコピーできます。',
        ))
        return
      }
      try {
        const recovery = await inlineRef.current?.read()
        if (target.requestSequence !== aiRequestSequenceRef.current) return
        const proof = (recovery?.view.candidates ?? recovery?.view.artifacts ?? []).find(candidate => candidate.artifactId === aiCandidateRef.current?.artifactId && candidate.textHash === aiCandidateRef.current?.textHash && candidate.text === aiResult && candidate.status === 'completed' && candidate.compositionEligible === true)
        if (!proof || !recovery || recovery.sourceStatus !== 'current' || recovery.view.status === 'cancelled') throw new Error('EDITOR_INLINE_SOURCE_CHANGED')
      } catch {
        if (target.requestSequence !== aiRequestSequenceRef.current) return
        setAiError(uiText('来源已变化，结果仅可复制', 'Sources changed; the result can only be copied.', '参照元が変わったため、結果はコピーのみ可能です。'))
        return
      }
      const targetStillCurrent = (
        editableRef.current
        && target.filePath === filePathRef.current
        && target.requestSequence === aiRequestSequenceRef.current
        && target.filePath === filePath
        && target.sessionKey === JSON.stringify(getActiveProjectSessionContext())
        && view.state.doc.toString() === target.documentText
        && view.state.sliceDoc(target.from, target.to) === target.selectedText
      )
      if (!targetStillCurrent) {
        setAiError(uiText(
          '正文或原目标已变化，结果未应用；你仍可复制预览内容',
          'The document or original target changed. The result was not applied; you can still copy the preview.',
          '本文または対象箇所が変わったため、結果は適用されていません。プレビューの内容はコピーできます。',
        ))
        return
      }
      const client = inlineRef.current
      const candidate = aiCandidateRef.current
      if (target.action === 'batch-instruct' && target.annotations && onCommitAnnotations && client && candidate) {
        setInlineReview({ before: target.documentText, after: aiResult, annotations: target.annotations, sessionKey: target.sessionKey, filePath: target.filePath, client, candidate })
        aiTargetRef.current = null
        setAiResult(null)
        closeBubble()
        return
      }
      view.dispatch({
        changes: target.insertsAfter ? continuationInsert(target.documentText, target.to, aiResult, mode === 'prose') : { from: target.from, to: target.to, insert: aiResult }
      })
      markUsed('inlineAiAccepted')
      if (target.action === 'batch-instruct') {
        if (target.annotations) removeAnnotations(target.annotations.map(annotation => annotation.id))
        else clearAnnotations()
      }
    }
    aiTargetRef.current = null
    setAiResult(null)
    updateBatchMergeOrigin(null)
    closeBubble()
  }

  const handleCompleteBatchMerge = async (mergedText: string): Promise<boolean> => {
    const target = aiTargetRef.current
    const view = editorRef.current?.view
    if (!target || !aiResult || !view) return false
    if (!editable) {
      setAiError(uiText(
        '正文已变为只读，结果未应用；你仍可复制预览内容',
        'The document is now read-only. The result was not applied; you can still copy the preview.',
        '本文が読み取り専用になったため、結果は適用されていません。プレビューの内容はコピーできます。',
      ))
      return false
    }
    try {
      const recovery = await inlineRef.current?.read()
      if (target.requestSequence !== aiRequestSequenceRef.current) return false
      const proof = (recovery?.view.candidates ?? recovery?.view.artifacts ?? []).find(candidate => candidate.artifactId === aiCandidateRef.current?.artifactId && candidate.textHash === aiCandidateRef.current?.textHash && candidate.text === aiResult && candidate.status === 'completed' && candidate.compositionEligible === true)
      if (!proof || !recovery || recovery.sourceStatus !== 'current' || recovery.view.status === 'cancelled') throw new Error('EDITOR_INLINE_SOURCE_CHANGED')
    } catch {
      if (target.requestSequence !== aiRequestSequenceRef.current) return false
      setAiError(uiText('来源已变化，结果仅可复制', 'Sources changed; the result can only be copied.', '参照元が変わったため、結果はコピーのみ可能です。'))
      return false
    }
    const targetStillCurrent = (
      editableRef.current
      && target.filePath === filePathRef.current
      && target.requestSequence === aiRequestSequenceRef.current
      && target.filePath === filePath
      && target.sessionKey === JSON.stringify(getActiveProjectSessionContext())
      && view.state.doc.toString() === target.documentText
    )
    if (!targetStillCurrent) {
      setAiError(uiText(
        '正文或原目标已变化，结果未应用；你仍可复制预览内容',
        'The document or original target changed. The result was not applied; you can still copy the preview.',
        '本文または対象箇所が変わったため、結果は適用されていません。プレビューの内容はコピーできます。',
      ))
      return false
    }
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: mergedText } })
    markUsed('inlineAiAccepted')
    if (target.annotations) removeAnnotations(target.annotations.map(annotation => annotation.id))
    else clearAnnotations()
    aiTargetRef.current = null
    setAiResult(null)
    setAiError(null)
    updateBatchMergeOrigin(null)
    setBatchMergeDeferred(false)
    closeBubble()
    return true
  }

  useImperativeHandle(ref, () => ({
    locate: (passage, line) => {
      const view = editorRef.current?.view
      if (!view) return false
      const body = view.state.doc.toString()
      const find = (wanted: string) => {
        const verbatim = body.indexOf(wanted)
        return verbatim < 0 ? body.indexOf(wanted.trim()) : verbatim + wanted.search(/\S/)
      }
      const sentence = line.text.trim()
      const found = find(passage)
      const from = found < 0 ? find(line.text) : found + line.start + line.text.search(/\S/) - passage.search(/\S/)
      if (from < 0) return false
      setNoteDraft(null)
      selectInCenter(view, from, from + sentence.length)
      return true
    },
    openFind: () => {
      const view = editorRef.current?.view
      if (view) openSearchPanel(view)
    },
    collapsePreview: () => {
      if (hasActiveAI && activeAIAction !== 'batch-instruct') setBubbleOpen(false)
    },
  }), [setNoteDraft, hasActiveAI, activeAIAction, setBubbleOpen])

  const handleBatchRevision = () => {
    const current = annotations.map(annotation => ({ ...annotation }))
    const targetRange = anchorBatchRevision(current)
    if (!targetRange) return
    void handleAIAction({ action: 'batch-instruct', annotations: current }, targetRange)
  }

  const cmBasicSetup = useMemo(() => createEditorBasicSetup(mode), [mode])

  const aiGeneratingOrPreviewing = aiResult !== null && !(aiResult === '' && aiError !== null)
  const inlineAiObscuresAnnotationPanel = aiGeneratingOrPreviewing && bubbleInSight
  useEffect(() => {
    onAnnotationPanelObscuredChange?.(inlineAiObscuresAnnotationPanel)
    return () => onAnnotationPanelObscuredChange?.(false)
  }, [inlineAiObscuresAnnotationPanel, onAnnotationPanelObscuredChange])
  const annotationPanel = editable && !annotationRevision && !inlineAiObscuresAnnotationPanel && annotations.length > 0 ? (
    <EditorAnnotationPanel
      themeName={inkThemeName}
      chapterAnnotations={chapterAnnotations}
      persisted={Boolean(persistenceTarget)}
      annotations={annotations}
      staleWarning={staleAnnotationWarning}
      projectKey={staleWarningProjectKey}
      chapterNumber={chapterNumber}
      onDismissStaleWarning={onDismissStaleAnnotationWarning}
      onClear={clearAnnotations}
      onLocate={locateAnnotation}
      onRemove={removeAnnotation}
      onBatchRevision={handleBatchRevision}
    />
  ) : null
  const panelBeside = Boolean(annotationPanel && annotationSlot === undefined && !fitContent)
  let rootClassName = 'relative'
  if (!fitContent) {
    rootClassName = clsx('relative h-full flex min-h-0', panelBeside ? 'cm-annotating' : 'flex-col')
  }
  const previewTitle = activeAIAction
    ? uiText(`${actionLabel(activeAIAction)[0]}预览`, `${actionLabel(activeAIAction)[1]} preview`, `${actionLabel(activeAIAction)[2]}：プレビュー`)
    : uiText('AI 预览', 'AI preview', 'AIプレビュー')
  const acceptLabel = materials.insertsAfter
    ? uiText('插入', 'Insert', '挿入')
    : uiText('替换', 'Replace', '置換')

  let bubbleContent = null
  if (aiResult !== null) {
    bubbleContent = (
      <div className="cm-selbar-preview">
        <div className="cm-selbar-body">
          <div className="cm-selbar-title">
            <Sparkles size={13} aria-hidden="true" />
            {previewTitle}
          </div>
          {activeNote && <p className="cm-selbar-note-quote">{activeNote}</p>}
          {materials.trimmed.length > 0 && <p className="cm-selbar-hint" role="note">{uiText(
            `${materials.trimmed.map(kind => TRIMMED_LABELS[kind]![0]).join('、')}没带上：模型窗口不够`,
            `Left out ${materials.trimmed.map(kind => TRIMMED_LABELS[kind]![1]).join(', ')}: the model window is too small`,
            `${materials.trimmed.map(kind => TRIMMED_LABELS[kind]![2]).join('、')}は含めていません：モデルのウィンドウが足りません`)}</p>}
          {materials.threadsLeftOut > 0 && !materials.trimmed.includes('threads') && <p className="cm-selbar-hint" role="note">{uiText(
            `另有 ${materials.threadsLeftOut} 条线索没带上：超出条数或长度上限`,
            `Left out ${materials.threadsLeftOut} more ${pluralEn(materials.threadsLeftOut, 'thread')}: over the count or length limit`,
            `ほかに${materials.threadsLeftOut}件の伏線は含めていません：件数か長さの上限を超えています`)}</p>}
          {aiError && <p className="cm-selbar-error" role="alert">{aiError}</p>}
          {!aiError && aiResult === '' && <p className="cm-selbar-status" role="status">{uiText('正在生成', 'Generating', '生成中')} {loadingDots}</p>}
          {aiResult && <p className="cm-selbar-text">{aiResult}</p>}
          {aiResult && copyFailedFor === aiResult && <p className="cm-selbar-error" role="alert">{uiText('复制失败', 'Copy failed', 'コピーに失敗しました。')}</p>}
        </div>
        <div className="cm-selbar-actions">
          {aiResult && <Button variant="text" size="sm" onClick={() => navigator.clipboard.writeText(aiResult).then(() => setCopyFailedFor(null), () => setCopyFailedFor(aiResult))}>{uiText('复制', 'Copy', 'コピー')}</Button>}
          <Button variant="secondary" size="sm" onClick={handleRejectAI}>{uiText('取消', 'Cancel', 'キャンセル')}</Button>
          <Button
            variant="primary"
            size="sm"
            disabled={aiResult === '' || aiError !== null}
            onClick={handleAcceptAI}
          ><Check size={13} aria-hidden="true" />{acceptLabel}</Button>
        </div>
      </div>
    )
  } else if (noteDraft !== null) {
    bubbleContent = (
      <form className="cm-selbar-note" onSubmit={(e) => { e.preventDefault(); submitNote(selectionRange, closeBubble) }}>
        <div className="cm-selbar-title">
          <MessageSquareText size={13} aria-hidden="true" />
          {uiText(...ANNOTATE_LABEL)}
        </div>
        <textarea
          className="pi-input cm-selbar-note-input"
          aria-label={uiText('批注意见', 'Annotation note', '注釈の内容')}
          aria-keyshortcuts="Control+Enter Meta+Enter Escape"
          placeholder={uiText('记下这段要怎么改，例如：改成第一人称，语气更冷', 'Note how this passage should change, for example: first person, colder tone', 'この箇所の修正指示を入力してください。例：一人称に変え、冷たい口調にする。')}
          rows={3}
          autoFocus
          value={noteDraft}
          onChange={(e) => { setNoteDraft(Array.from(e.target.value).slice(0, EDITOR_INLINE_INSTRUCTION_MAX_LENGTH).join('')); setNoteError(null) }}
          onKeyDown={(e) => {
            if (isComposing(e.nativeEvent)) return
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelNote() }
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopPropagation(); submitNote(selectionRange, closeBubble) }
          }}
        />
        {noteError && <p className="cm-selbar-error" role="alert">{noteError}</p>}
        <div className="cm-selbar-actions">
          <span className="cm-selbar-hint">{uiText(`${commandKeyLabel('Enter')} 添加`, `${commandKeyLabel('Enter')} to add`, `${commandKeyLabel('Enter')}で追加`)}</span>
          <Button variant="secondary" size="sm" type="button" onClick={cancelNote}>{uiText('取消', 'Cancel', 'キャンセル')}</Button>
          <Button variant="primary" size="sm" type="submit" disabled={!noteDraft.trim()}>{uiText('添加批注', 'Add annotation', '注釈を追加')}</Button>
        </div>
      </form>
    )
  } else {
    bubbleContent = (
      <>
        {mode === 'document' && (
          <>
            <Button
              variant="icon"
              size="sm"
              aria-label={uiText('加粗', 'Bold', '太字')}
              onClick={() => {
                if (selectionRange && editorRef.current?.view) {
                  const view = editorRef.current.view
                  const text = view.state.sliceDoc(selectionRange.from, selectionRange.to)
                  view.dispatch({
                    changes: { from: selectionRange.from, to: selectionRange.to, insert: `**${text}**` }
                  })
                }
              }}
            ><Bold size={14} aria-hidden="true" /></Button>
            <span className="cm-selbar-sep" aria-hidden="true" />
          </>
        )}
        {AI_ACTIONS.map((action, index) => (
          <Button
            key={action.key} variant="text" size="sm" className="cm-selbar-tool"
            disabled={editorInlineNeedsText(action.key) && !selectionHasText}
            onClick={() => handleAIAction({ action: action.key })}
          >
            {index === 0 && <Sparkles size={13} aria-hidden="true" />}
            {uiText(...action.label)}
          </Button>
        ))}
        <span className="cm-selbar-sep" aria-hidden="true" />
        <Button variant="text" size="sm" className="cm-selbar-tool" onClick={() => { setNoteError(null); setNoteDraft('') }}>
          <MessageSquareText size={13} aria-hidden="true" />
          {uiText(...ANNOTATE_LABEL)}
        </Button>
      </>
    )
  }

  const backToPreview = hasActiveAI && !bubbleOpen && activeAIAction !== 'batch-instruct' && !inlineReview && (
    <Button variant="text" size="sm" className="stage-ch-return-preview" onClick={revealPreview}>{uiText('回到预览', 'Back to preview', 'プレビューに戻る')}</Button>
  )
  return (
    <div className={rootClassName}
      onCompositionStartCapture={handleCompositionStart}
      onCompositionEndCapture={handleCompositionEnd}
      onKeyDownCapture={(e) => {
        const view = editorRef.current?.view
        if (!view || inlineReview || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'f') return
        if (isTextEntry(e.target) && !view.dom.contains(e.target as Node)) return
        e.preventDefault()
        e.stopPropagation()
        if (searchPanelOpen(view.state)) {
          closeSearchPanel(view)
          view.focus()
        } else {
          openSearchPanel(view)
        }
      }}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 's') {
          e.preventDefault()
          const save = Promise.resolve(onSave?.(lastEmittedContentRef.current))
          void ignoreFailure('editor shortcut save failed', () => save)
        }
      }}>
      {backToPreview && previewActionSlot !== null && (previewActionSlot ? createPortal(backToPreview, previewActionSlot) : backToPreview)}
      <div hidden={Boolean(inlineReview) || showBatchMerge} className={fitContent ? 'relative' : 'flex-1 relative min-h-0 min-w-0 overflow-hidden'}>
        <div className={fitContent ? undefined : 'absolute inset-0'}>
          <CodeMirror
            ref={editorRef}
            value={editorContent}
            placeholder={placeholder}
            height={fitContent ? undefined : '100%'}
            className={fitContent ? undefined : 'h-full'}
            theme={cmTheme}
            extensions={extensions}
            readOnly={!editable}
            editable={editable}
            basicSetup={cmBasicSetup}
            onCreateEditor={view => applyAnnotationDecorations(view, annotations)}
            onUpdate={handleUpdate}
          />
        </div>
      </div>

      {findPanel && createPortal(<FindPanel panel={findPanel} />, findPanel.dom)}

      {inlineReview && onCommitAnnotations && <InlineAnnotationReview before={inlineReview.before} after={inlineReview.after} annotations={inlineReview.annotations}
        onCancel={() => { markUsed('inlineAiDismissed'); setInlineReview(null) }} onCommit={async after => {
          if (filePath !== inlineReview.filePath || inlineReview.sessionKey !== JSON.stringify(getActiveProjectSessionContext()) || editorRef.current?.view?.state.doc.toString() !== inlineReview.before) throw new Error('SOURCE_DRAFT_CHANGED')
          const run = await ignoreFailure('inline review run unavailable', () => inlineReview.client.read())
          if (draftReadonlyRef.current) throw new Error('DRAFT_NOT_WRITABLE')
          if (!editableRef.current) throw new Error('DRAFT_NOT_EDITABLE')
          if (!run || run.sourceStatus !== 'current' || run.view.status === 'cancelled'
            || !(run.view.candidates ?? run.view.artifacts).some(candidate => candidate.artifactId === inlineReview.candidate.artifactId && candidate.textHash === inlineReview.candidate.textHash && candidate.text === inlineReview.after && candidate.status === 'completed' && candidate.compositionEligible === true)) throw new Error('SOURCE_DRAFT_CHANGED')
          const submittedIds = inlineReview.annotations.map(annotation => annotation.id)
          const committed = await onCommitAnnotations(inlineReview.before, after, inlineReview.annotations)
          if (committed !== false) {
            removeAnnotations(submittedIds)
            markUsed('inlineAiAccepted')
          }
          setInlineReview(null)
        }} />}
      {showBatchMerge && batchMergeOrigin && aiResult && (
        <div className="paper-ink arch-merge-view" data-theme={inkThemeName}>
          <MergeView
            data={{
              originalContent: batchMergeOrigin.documentText,
              modifiedContent: aiResult,
              revisionPath: filePath ?? '',
              choicesKey: batchMergeOrigin.choicesKey,
              targetSnapshot: { content: batchMergeOrigin.documentText, contentRevision: 0 },
              staleReason: batchMergeStaleError,
            }}
            versionLabel={batchMergeVersionLabel ?? uiText('当前文档', 'Current document', '現在の文書')}
            recheck={false}
            staleTitle={uiText('批注修改结果仅可复制', 'Revision can only be copied', '修正結果はコピーのみ可能です')}
            onCopyRevised={batchMergeStaleError ? () => {
              void navigator.clipboard.writeText(aiResult)
                .then(() => toast.success(uiText('已复制改写结果', 'Revised text copied', '改稿結果をコピーしました。')))
                .catch(() => toast.error(uiText('复制失败', 'Copy failed', 'コピーに失敗しました。')))
            } : undefined}
            onComplete={handleCompleteBatchMerge}
            onLater={() => {
              setBatchMergeDeferred(true)
              closeBubble()
            }}
          />
        </div>
      )}
      {bubbleVisible && !showBatchMerge && !batchMergeDeferred && (editable || aiResult !== null) && (
        <div
          ref={bubbleRef}
          role="toolbar"
          aria-label={uiText('选中文字的操作', 'Actions for the selected text', '選択したテキストの操作')}
          className="paper-ink cm-selbar"
          data-theme={inkThemeName}
          data-preview={aiResult !== null || undefined}
          data-pinned={bubblePinned || undefined}
          style={{ top: bubbleTop, left: bubbleLeft, maxHeight: aiResult !== null ? previewMaxHeight : undefined }}
          onMouseDown={(e) => { if (!(e.target instanceof HTMLTextAreaElement)) e.preventDefault() }}
        >
          {bubbleContent}
        </div>
      )}

      {annotationPanel && annotationSlot !== null && (annotationSlot ? createPortal(annotationPanel, annotationSlot) : annotationPanel)}
    </div>
  )
}
