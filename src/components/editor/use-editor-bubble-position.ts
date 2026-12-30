import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { EditorSelection } from '@codemirror/state'
import { EditorView, type ReactCodeMirrorRef } from '@uiw/react-codemirror'
import type { EditorInlineAnnotation } from '../../shared/editor-inline-generation'
import type { FindPanelHandle } from './find-panel'

const FIND_GAP = 8
const PIN_TOP_INSET = 12

export type BubbleOffscreenMode = 'close' | 'park' | 'pin'

export interface BubbleObstacle {
  top: number
  bottom: number
  panelBottom: number
}

export interface BubblePosition {
  top: number
  left: number
  inView: boolean
  ready?: boolean
  pinned?: boolean
  parked?: boolean
  beside?: BubbleObstacle
}

export interface BubbleAnchorRange {
  from: number
  to: number
}

export interface PositionMapper {
  readonly length: number
  mapPos: (pos: number, assoc?: number) => number
}

export type AnchorBubbleResult =
  | { kind: 'close' }
  | { kind: 'position'; position: BubblePosition }

const CLOSED_BUBBLE_POSITION: BubblePosition = {
  top: 0,
  left: 0,
  inView: false,
  ready: false,
  pinned: false,
  parked: false,
}

export function resolveBubbleOffscreenMode(
  activeAI: boolean,
  fitContent: boolean,
  hasDraftNote = false,
): BubbleOffscreenMode {
  if (activeAI) return fitContent ? 'park' : 'pin'
  return hasDraftNote ? 'park' : 'close'
}

export function clampAnchorRange(range: BubbleAnchorRange, docLength: number): BubbleAnchorRange {
  const safeLength = Math.max(0, docLength)
  const from = Math.max(0, Math.min(range.from, safeLength))
  const to = Math.max(from, Math.min(range.to, safeLength))
  return { from, to }
}

export function mapAnchorRange(
  range: BubbleAnchorRange,
  changes: PositionMapper,
  docLength: number,
): BubbleAnchorRange {
  const clamped = clampAnchorRange(range, changes.length)
  return clampAnchorRange(
    { from: changes.mapPos(clamped.from, 1), to: changes.mapPos(clamped.to, -1) },
    docLength,
  )
}

export function clampBubbleLeft(centerLeft: number, halfWidth: number): number {
  if (!halfWidth) return centerLeft
  return Math.min(Math.max(centerLeft, halfWidth + FIND_GAP), window.innerWidth - halfWidth - FIND_GAP)
}

export function clampBubbleTop(bottom: number, height: number): number {
  return Math.max(bottom, height + FIND_GAP)
}

function bubbleTopBesideFind({ top, bottom, panelBottom }: BubbleObstacle, height: number): number {
  const above = top - 5
  if (above - height >= panelBottom) return above
  const highest = panelBottom + FIND_GAP + height
  const below = Math.max(bottom + 5 + height, highest)
  return below <= window.innerHeight - FIND_GAP ? below : Math.min(highest, window.innerHeight - FIND_GAP)
}

export function visibleBubbleTop({ top, inView, pinned, beside }: BubblePosition, height: number): number {
  if (pinned) return Math.min(top + height, window.innerHeight - FIND_GAP)
  if (!inView) return top
  return beside ? bubbleTopBesideFind(beside, height) : clampBubbleTop(top, height)
}

export function selectionBubbleTop(
  top: number,
  bottom: number,
  viewRect: DOMRect,
  stickyTopInset = 0,
): number {
  const visibleTop = viewRect.top + Math.max(0, stickyTopInset)
  const anchor = top - 5
  return anchor < visibleTop + 45 ? Math.min(visibleTop + 45, bottom - 10) : anchor
}

export function scrollParentOf(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY
    if (overflow === 'auto' || overflow === 'scroll') return node
  }
  return null
}

export function resolveScrollContainer(view: EditorView, fitContent: boolean): HTMLElement {
  return fitContent ? scrollParentOf(view.dom) ?? view.scrollDOM : view.scrollDOM
}

export function firstAnnotationRange(
  annotations: readonly EditorInlineAnnotation[] | undefined,
  docLength: number,
): BubbleAnchorRange | null {
  if (!annotations || annotations.length === 0) return null
  let earliest = annotations[0]
  for (let index = 1; index < annotations.length; index += 1) {
    if (annotations[index].from < earliest.from) earliest = annotations[index]
  }
  return clampAnchorRange({ from: earliest.from, to: earliest.to }, docLength)
}

export function resolveRevealAnchor(
  current: BubbleAnchorRange | null,
  fallback: BubbleAnchorRange,
  annotations: readonly EditorInlineAnnotation[] | undefined,
  docLength: number,
): BubbleAnchorRange {
  if (current) return clampAnchorRange(current, docLength)
  return firstAnnotationRange(annotations, docLength) ?? clampAnchorRange(fallback, docLength)
}

export function previewScrollTarget(start: number, end: number, top: number, bottom: number): 'start' | 'nearest' | null {
  const height = bottom - top
  if (end - start <= height) return start >= top && end <= bottom ? null : 'nearest'
  const overlap = Math.min(end, bottom) - Math.max(start, top)
  return overlap >= height / 2 ? null : 'start'
}

export function scrollAnchorIntoViewIfNeeded(
  view: EditorView,
  pos: number,
  fitContent: boolean,
  stickyTopInset?: (editor: HTMLElement) => number,
): void {
  const scrollDOM = resolveScrollContainer(view, fitContent)
  const viewRect = scrollDOM.getBoundingClientRect()
  const visibleTop = viewRect.top + Math.max(0, stickyTopInset?.(view.dom) ?? 0)
  const safePos = Math.max(0, Math.min(pos, view.state.doc.length))
  const coords = view.coordsAtPos(safePos)
  const visible = Boolean(coords && coords.top >= visibleTop && coords.bottom <= viewRect.bottom)
  if (!visible) {
    view.dispatch({
      effects: EditorView.scrollIntoView(safePos, { y: 'center' }),
    })
  }
}

function domSelectionRangeInView(view: EditorView): Range | null {
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null
  const range = sel.getRangeAt(0)
  return view.contentDOM.contains(range.commonAncestorContainer) ? range : null
}

function pinnedBubblePosition(
  viewRect: DOMRect,
  findPanelBottom: number | null,
  stickyTopInset = 0,
): BubblePosition {
  const visibleTop = viewRect.top + Math.max(0, stickyTopInset)
  const panelBottom = findPanelBottom ?? 0
  const safeTop = Math.max(visibleTop, panelBottom, 0) + PIN_TOP_INSET
  return {
    top: safeTop,
    left: viewRect.left + viewRect.width / 2,
    inView: true,
    ready: true,
    pinned: true,
    parked: false,
  }
}

function parkedBubblePosition(): BubblePosition {
  return {
    top: 0,
    left: 0,
    inView: false,
    ready: false,
    pinned: false,
    parked: true,
  }
}

export function resolveAnchorBubblePosition(params: {
  start: { top: number; left: number } | null
  bottom: number
  viewRect: DOMRect
  stickyTopInset: number
  offscreenMode: BubbleOffscreenMode
  findPanelBottom: number | null
}): AnchorBubbleResult {
  const { start, bottom, viewRect, stickyTopInset, offscreenMode, findPanelBottom } = params
  const visibleTop = viewRect.top + Math.max(0, stickyTopInset)
  const inView = start !== null && bottom >= visibleTop && start.top <= viewRect.bottom
  if (!inView || !start) {
    if (offscreenMode === 'pin') {
      return { kind: 'position', position: pinnedBubblePosition(viewRect, findPanelBottom, stickyTopInset) }
    }
    if (offscreenMode === 'park') {
      return { kind: 'position', position: parkedBubblePosition() }
    }
    return { kind: 'close' }
  }
  return {
    kind: 'position',
    position: {
      top: selectionBubbleTop(start.top, bottom, viewRect, stickyTopInset),
      left: start.left,
      inView: true,
      ready: true,
      pinned: false,
      parked: false,
      beside: findPanelBottom === null ? undefined : { top: start.top, bottom, panelBottom: findPanelBottom },
    },
  }
}

export interface UseEditorBubblePositionOptions {
  editorRef: RefObject<ReactCodeMirrorRef | null>
  fitContent: boolean
  findPanel: FindPanelHandle | null
  offscreenMode: BubbleOffscreenMode
  stickyTopInset?: (editor: HTMLElement) => number
}

export function useEditorBubblePosition({
  editorRef,
  fitContent,
  findPanel,
  offscreenMode,
  stickyTopInset,
}: UseEditorBubblePositionOptions) {
  const [bubbleOpen, setBubbleOpen] = useState(false)
  const [selectionRange, setSelectionRangeState] = useState<BubbleAnchorRange | null>(null)
  const selectionRangeRef = useRef<BubbleAnchorRange | null>(null)
  const [bubblePos, setBubblePos] = useState<BubblePosition>(CLOSED_BUBBLE_POSITION)
  const [bubbleSize, setBubbleSize] = useState({ width: 0, height: 0 })
  const pendingScrollRafRef = useRef(0)

  const setSelectionRange = useCallback((next: BubbleAnchorRange | null) => {
    selectionRangeRef.current = next
    setSelectionRangeState(next)
  }, [])

  const cancelPendingScroll = useCallback(() => {
    if (pendingScrollRafRef.current) {
      cancelAnimationFrame(pendingScrollRafRef.current)
      pendingScrollRafRef.current = 0
    }
  }, [])

  useEffect(() => cancelPendingScroll, [cancelPendingScroll])

  const closeBubble = useCallback(() => {
    cancelPendingScroll()
    setSelectionRange(null)
    setBubbleOpen(false)
    setBubblePos(CLOSED_BUBBLE_POSITION)
  }, [cancelPendingScroll, setSelectionRange])

  const schedulePostLayoutScroll = useCallback((view: EditorView, pos: number) => {
    cancelPendingScroll()
    pendingScrollRafRef.current = requestAnimationFrame(() => {
      pendingScrollRafRef.current = 0
      if (editorRef.current?.view !== view) return
      scrollAnchorIntoViewIfNeeded(view, pos, fitContent, stickyTopInset)
    })
  }, [cancelPendingScroll, editorRef, fitContent, stickyTopInset])

  const bubbleRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    const measure = () => setBubbleSize(size => (
      size.width === node.offsetWidth && size.height === node.offsetHeight
        ? size
        : { width: node.offsetWidth, height: node.offsetHeight }
    ))
    measure()
    const observer = new ResizeObserver(() => flushSync(measure))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const anchorBatchRevision = useCallback((annotations: readonly EditorInlineAnnotation[]) => {
    const view = editorRef.current?.view
    if (!view || annotations.length === 0) return null
    const docLength = view.state.doc.length
    const targetRange = { from: 0, to: docLength }
    const anchorRange = firstAnnotationRange(annotations, docLength) ?? targetRange
    scrollAnchorIntoViewIfNeeded(view, anchorRange.from, fitContent, stickyTopInset)
    schedulePostLayoutScroll(view, anchorRange.from)
    setSelectionRange(anchorRange)
    setBubbleOpen(true)
    return targetRange
  }, [editorRef, fitContent, schedulePostLayoutScroll, setSelectionRange, stickyTopInset])

  const revealAnchor = useCallback((fallback: BubbleAnchorRange, annotations?: readonly EditorInlineAnnotation[]) => {
    const view = editorRef.current?.view
    if (!view) return
    const docLength = view.state.doc.length
    const anchor = resolveRevealAnchor(selectionRangeRef.current, fallback, annotations, docLength)
    setSelectionRange(anchor)
    setBubbleOpen(true)
    if (stickyTopInset && !annotations?.length) {
      const rect = resolveScrollContainer(view, fitContent).getBoundingClientRect()
      const inset = stickyTopInset(view.dom)
      let to = anchor.to
      while (to > anchor.from && view.state.sliceDoc(to - 1, to) === '\n') to--
      const start = view.coordsAtPos(anchor.from)?.top ?? view.documentTop + view.lineBlockAt(anchor.from).top
      const end = view.coordsAtPos(to, -1)?.bottom ?? view.documentTop + view.lineBlockAt(to).bottom
      const y = previewScrollTarget(start, end, rect.top + inset, rect.bottom)
      if (!y) return
      const target = y === 'start' ? anchor.from : EditorSelection.range(anchor.from, to)
      view.dispatch({ effects: EditorView.scrollIntoView(target, { y, yMargin: 0 }) })
      return
    }
    view.dispatch({ effects: EditorView.scrollIntoView(anchor.from, { y: 'center' }) })
    schedulePostLayoutScroll(view, anchor.from)
  }, [editorRef, fitContent, schedulePostLayoutScroll, setSelectionRange, stickyTopInset])

  const openAtAnchor = useCallback((range: BubbleAnchorRange, inView: boolean) => {
    const view = editorRef.current?.view
    const docLength = view?.state.doc.length ?? 0
    const anchor = clampAnchorRange(range, docLength)
    const coords = view?.coordsAtPos(anchor.from)
    setSelectionRange(anchor)
    setBubblePos({
      top: coords?.top ?? 150,
      left: coords?.left ?? 200,
      inView,
      ready: true,
      pinned: false,
      parked: false,
    })
    setBubbleOpen(true)
  }, [editorRef, setSelectionRange])

  const openAtCursor = useCallback(() => {
    const view = editorRef.current?.view
    const pos = view ? Math.max(0, Math.min(view.state.selection.main.from, view.state.doc.length)) : 0
    const coords = view?.coordsAtPos(pos)
    setBubblePos({
      top: coords?.top ?? 150,
      left: coords?.left ?? 200,
      inView: true,
      ready: true,
      pinned: false,
      parked: false,
    })
    setBubbleOpen(true)
  }, [editorRef])

  const mapSelectionRange = useCallback((changes: PositionMapper, docLength: number) => {
    const current = selectionRangeRef.current
    if (!current) return
    const mapped = mapAnchorRange(current, changes, docLength)
    selectionRangeRef.current = mapped
    setSelectionRangeState(mapped)
  }, [])

  useEffect(() => {
    if (!bubbleOpen || !selectionRange || !editorRef.current?.view) return

    const view = editorRef.current.view
    const scrollDOM = resolveScrollContainer(view, fitContent)
    let rafId = 0
    let disposed = false

    const updatePosition = () => {
      rafId = 0
      if (disposed) return
      const viewRect = scrollDOM.getBoundingClientRect()
      const topInset = Math.max(0, stickyTopInset?.(view.dom) ?? 0)
      const visibleTop = viewRect.top + topInset
      const findPanelBottom = findPanel ? findPanel.dom.getBoundingClientRect().bottom : null
      const panelBottom = topInset > 0
        ? Math.max(visibleTop, view.dom.getBoundingClientRect().top, findPanelBottom ?? 0)
        : findPanelBottom
      const domRange = offscreenMode === 'close' ? domSelectionRangeInView(view) : null

      if (!domRange) {
        const anchor = clampAnchorRange(selectionRange, view.state.doc.length)
        const start = view.coordsAtPos(anchor.from)
        const bottom = start ? (view.coordsAtPos(anchor.to, -1)?.bottom ?? Infinity) : Infinity
        const result = resolveAnchorBubblePosition({
          start,
          bottom,
          viewRect,
          stickyTopInset: topInset,
          offscreenMode,
          findPanelBottom: panelBottom,
        })
        if (result.kind === 'close') {
          closeBubble()
          return
        }
        setBubblePos(result.position)
        return
      }

      const rect = domRange.getBoundingClientRect()
      if (rect.bottom < visibleTop || rect.top > viewRect.bottom || rect.width === 0) {
        closeBubble()
        return
      }

      setBubblePos({
        top: selectionBubbleTop(rect.top, rect.bottom, viewRect, topInset),
        left: rect.left + rect.width / 2,
        inView: true,
        ready: true,
        pinned: false,
        parked: false,
        beside: panelBottom === null ? undefined : { top: rect.top, bottom: rect.bottom, panelBottom },
      })
    }

    const onScrollOrResize = () => {
      if (disposed) return
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(updatePosition)
    }

    scrollDOM.addEventListener('scroll', onScrollOrResize, { passive: true })
    window.addEventListener('resize', onScrollOrResize, { passive: true })
    const resizeObserver = new ResizeObserver(onScrollOrResize)
    resizeObserver.observe(scrollDOM)

    rafId = requestAnimationFrame(updatePosition)
    view.requestMeasure({
      read: () => null,
      write: () => {
        if (!disposed && !rafId) rafId = requestAnimationFrame(updatePosition)
      },
    })

    return () => {
      disposed = true
      scrollDOM.removeEventListener('scroll', onScrollOrResize)
      window.removeEventListener('resize', onScrollOrResize)
      resizeObserver.disconnect()
      if (rafId) cancelAnimationFrame(rafId)
    }
  }, [bubbleOpen, closeBubble, editorRef, findPanel, fitContent, offscreenMode, selectionRange, stickyTopInset])

  const bubbleVisible = bubbleOpen && Boolean(bubblePos.ready) && !bubblePos.parked
  const bubbleLeft = clampBubbleLeft(bubblePos.left, bubbleSize.width / 2)
  const bubbleTop = visibleBubbleTop(bubblePos, bubbleSize.height)
  const previewMaxHeight = stickyTopInset && bubblePos.beside
    ? `max(6lh, calc(100vh - ${Math.ceil(bubblePos.beside.panelBottom) + 2 * FIND_GAP}px))`
    : undefined
  const bubbleInSight = bubbleVisible && bubblePos.inView
  const bubblePinned = bubbleVisible && Boolean(bubblePos.pinned)

  return {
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
  }
}
