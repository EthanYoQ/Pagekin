import { useCallback, useEffect, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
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
  mapPos: (pos: number, assoc?: number) => number
}

export function resolveBubbleOffscreenMode(activeAI: boolean, fitContent: boolean): BubbleOffscreenMode {
  if (!activeAI) return 'close'
  return fitContent ? 'park' : 'pin'
}

export function clampAnchorRange(range: BubbleAnchorRange, docLength: number): BubbleAnchorRange {
  const safeLength = Math.max(0, docLength)
  const from = Math.max(0, Math.min(range.from, safeLength))
  const to = Math.max(from, Math.min(range.to, safeLength))
  return { from, to }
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

export function selectionBubbleTop(top: number, bottom: number, viewRect: DOMRect): number {
  const anchor = top - 5
  return anchor < viewRect.top + 45 ? Math.min(viewRect.top + 45, bottom - 10) : anchor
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

export function scrollAnchorIntoViewIfNeeded(
  view: EditorView,
  pos: number,
  fitContent: boolean,
): void {
  const scrollDOM = resolveScrollContainer(view, fitContent)
  const viewRect = scrollDOM.getBoundingClientRect()
  const safePos = Math.max(0, Math.min(pos, view.state.doc.length))
  const coords = view.coordsAtPos(safePos)
  const visible = Boolean(coords && coords.top >= viewRect.top && coords.bottom <= viewRect.bottom)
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

function pinnedBubblePosition(viewRect: DOMRect, findPanel: FindPanelHandle | null): BubblePosition {
  const panelBottom = findPanel ? findPanel.dom.getBoundingClientRect().bottom : 0
  const safeTop = Math.max(viewRect.top, panelBottom, 0) + PIN_TOP_INSET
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

export interface UseEditorBubblePositionOptions {
  editorRef: RefObject<ReactCodeMirrorRef | null>
  fitContent: boolean
  findPanel: FindPanelHandle | null
  offscreenMode: BubbleOffscreenMode
}

export function useEditorBubblePosition({
  editorRef,
  fitContent,
  findPanel,
  offscreenMode,
}: UseEditorBubblePositionOptions) {
  const [bubbleOpen, setBubbleOpen] = useState(false)
  const [selectionRange, setSelectionRange] = useState<BubbleAnchorRange | null>(null)
  const [bubblePos, setBubblePos] = useState<BubblePosition>({ top: 0, left: 0, inView: false, ready: false })
  const [bubbleSize, setBubbleSize] = useState({ width: 0, height: 0 })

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
    scrollAnchorIntoViewIfNeeded(view, anchorRange.from, fitContent)
    setSelectionRange(anchorRange)
    setBubbleOpen(true)
    return targetRange
  }, [editorRef, fitContent])

  const revealAnchor = useCallback((fallback: BubbleAnchorRange, annotations?: readonly EditorInlineAnnotation[]) => {
    const view = editorRef.current?.view
    if (!view) return
    const docLength = view.state.doc.length
    const anchor = firstAnnotationRange(annotations, docLength) ?? clampAnchorRange(fallback, docLength)
    setSelectionRange(anchor)
    view.dispatch({ effects: EditorView.scrollIntoView(anchor.from, { y: 'center' }) })
    setBubbleOpen(true)
  }, [editorRef])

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
  }, [editorRef])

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
    setSelectionRange(current => {
      if (!current) return null
      const mapped = clampAnchorRange(
        { from: changes.mapPos(current.from, 1), to: changes.mapPos(current.to, -1) },
        docLength,
      )
      return mapped.from === current.from && mapped.to === current.to ? current : mapped
    })
  }, [])

  useEffect(() => {
    if (!bubbleOpen || !selectionRange || !editorRef.current?.view) return

    const view = editorRef.current.view
    const scrollDOM = resolveScrollContainer(view, fitContent)
    let rafId = 0
    let disposed = false

    const besideFind = (top: number, bottom: number): BubbleObstacle | undefined => (
      findPanel ? { top, bottom, panelBottom: findPanel.dom.getBoundingClientRect().bottom } : undefined
    )

    const updatePosition = () => {
      rafId = 0
      if (disposed) return
      const viewRect = scrollDOM.getBoundingClientRect()
      const domRange = offscreenMode === 'close' ? domSelectionRangeInView(view) : null

      if (!domRange) {
        const anchor = clampAnchorRange(selectionRange, view.state.doc.length)
        const start = view.coordsAtPos(anchor.from)
        if (!start) {
          if (offscreenMode === 'pin') {
            setBubblePos(pinnedBubblePosition(viewRect, findPanel))
          } else if (offscreenMode === 'park') {
            setBubblePos(parkedBubblePosition())
          } else {
            setBubbleOpen(false)
          }
          return
        }
        const bottom = view.coordsAtPos(anchor.to, -1)?.bottom ?? Infinity
        const inView = bottom >= viewRect.top && start.top <= viewRect.bottom
        if (!inView) {
          if (offscreenMode === 'pin') {
            setBubblePos(pinnedBubblePosition(viewRect, findPanel))
            return
          }
          if (offscreenMode === 'park') {
            setBubblePos(parkedBubblePosition())
            return
          }
        }
        setBubblePos({
          top: inView ? selectionBubbleTop(start.top, bottom, viewRect) : start.top,
          left: start.left,
          inView,
          ready: true,
          pinned: false,
          parked: false,
          beside: besideFind(start.top, bottom),
        })
        return
      }

      const rect = domRange.getBoundingClientRect()
      if (rect.bottom < viewRect.top || rect.top > viewRect.bottom || rect.width === 0) {
        setBubbleOpen(false)
        return
      }

      setBubblePos({
        top: selectionBubbleTop(rect.top, rect.bottom, viewRect),
        left: rect.left + rect.width / 2,
        inView: true,
        ready: true,
        pinned: false,
        parked: false,
        beside: besideFind(rect.top, rect.bottom),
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
  }, [bubbleOpen, editorRef, findPanel, fitContent, offscreenMode, selectionRange])

  const bubbleVisible = bubbleOpen && Boolean(bubblePos.ready) && !bubblePos.parked
  const bubbleLeft = clampBubbleLeft(bubblePos.left, bubbleSize.width / 2)
  const bubbleTop = visibleBubbleTop(bubblePos, bubbleSize.height)
  const bubbleInSight = bubbleVisible && bubblePos.inView
  const bubblePinned = bubbleVisible && Boolean(bubblePos.pinned)

  return {
    bubbleOpen,
    setBubbleOpen,
    selectionRange,
    setSelectionRange,
    bubbleVisible,
    bubbleRef,
    bubbleLeft,
    bubbleTop,
    bubbleInSight,
    bubblePinned,
    anchorBatchRevision,
    revealAnchor,
    openAtAnchor,
    openAtCursor,
    mapSelectionRange,
  }
}
