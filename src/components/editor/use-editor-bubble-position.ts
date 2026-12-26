import { useCallback, useEffect, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { EditorView, type ReactCodeMirrorRef } from '@uiw/react-codemirror'
import type { EditorInlineAnnotation } from '../../shared/editor-inline-generation'
import type { FindPanelHandle } from './find-panel'

const FIND_GAP = 8
const PIN_TOP_INSET = 12

export interface BubbleObstacle {
  top: number
  bottom: number
  panelBottom: number
}

export interface BubblePosition {
  top: number
  left: number
  inView: boolean
  pinned?: boolean
  beside?: BubbleObstacle
}

export interface BubbleAnchorRange {
  from: number
  to: number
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

export function firstAnnotationRange(
  annotations: readonly EditorInlineAnnotation[] | undefined,
  docLength: number,
): BubbleAnchorRange | null {
  if (!annotations || annotations.length === 0) return null
  let earliest = annotations[0]
  for (let index = 1; index < annotations.length; index += 1) {
    if (annotations[index].from < earliest.from) earliest = annotations[index]
  }
  const from = Math.max(0, Math.min(earliest.from, docLength))
  const to = Math.max(from, Math.min(earliest.to, docLength))
  return { from, to }
}

export function scrollAnchorIntoViewIfNeeded(
  view: EditorView,
  pos: number,
  fitContent: boolean,
): void {
  const scrollDOM = fitContent ? scrollParentOf(view.dom) ?? view.scrollDOM : view.scrollDOM
  const viewRect = scrollDOM.getBoundingClientRect()
  const coords = view.coordsAtPos(pos)
  const visible = Boolean(coords && coords.top >= viewRect.top && coords.bottom <= viewRect.bottom)
  if (!visible) {
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: 'center' }),
    })
  }
}

function pinnedBubblePosition(viewRect: DOMRect, findPanel: FindPanelHandle | null): BubblePosition {
  const panelBottom = findPanel ? findPanel.dom.getBoundingClientRect().bottom : 0
  const safeTop = Math.max(viewRect.top, panelBottom, 0) + PIN_TOP_INSET
  return {
    top: safeTop,
    left: viewRect.left + viewRect.width / 2,
    inView: true,
    pinned: true,
  }
}

export interface UseEditorBubblePositionOptions {
  editorRef: RefObject<ReactCodeMirrorRef | null>
  fitContent: boolean
  findPanel: FindPanelHandle | null
  keepVisibleWhenOffscreen: boolean
}

export function useEditorBubblePosition({
  editorRef,
  fitContent,
  findPanel,
  keepVisibleWhenOffscreen,
}: UseEditorBubblePositionOptions) {
  const [bubbleOpen, setBubbleOpen] = useState(false)
  const [selectionRange, setSelectionRange] = useState<BubbleAnchorRange | null>(null)
  const [bubblePos, setBubblePos] = useState<BubblePosition>({ top: 0, left: 0, inView: false })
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
    const anchor = firstAnnotationRange(annotations, docLength)
      ?? { from: Math.min(fallback.from, docLength), to: Math.min(fallback.to, docLength) }
    setSelectionRange(anchor)
    view.dispatch({ selection: { anchor: anchor.from }, effects: EditorView.scrollIntoView(anchor.from, { y: 'center' }) })
    setBubbleOpen(true)
  }, [editorRef])

  useEffect(() => {
    if (!bubbleOpen || !selectionRange || !editorRef.current?.view) return

    const view = editorRef.current.view
    const scrollDOM = fitContent ? scrollParentOf(view.dom) ?? view.scrollDOM : view.scrollDOM
    let rafId = 0
    let disposed = false

    const besideFind = (top: number, bottom: number): BubbleObstacle | undefined => (
      findPanel ? { top, bottom, panelBottom: findPanel.dom.getBoundingClientRect().bottom } : undefined
    )

    const updatePosition = () => {
      rafId = 0
      if (disposed) return
      const viewRect = scrollDOM.getBoundingClientRect()
      const sel = window.getSelection()
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        const start = view.coordsAtPos(selectionRange.from)
        if (!start) {
          if (keepVisibleWhenOffscreen) {
            setBubblePos(pinnedBubblePosition(viewRect, findPanel))
          } else {
            setBubbleOpen(false)
          }
          return
        }
        const bottom = view.coordsAtPos(selectionRange.to, -1)?.bottom ?? Infinity
        const inView = bottom >= viewRect.top && start.top <= viewRect.bottom
        if (!inView && keepVisibleWhenOffscreen) {
          setBubblePos(pinnedBubblePosition(viewRect, findPanel))
          return
        }
        setBubblePos({
          top: inView ? selectionBubbleTop(start.top, bottom, viewRect) : start.top,
          left: start.left,
          inView,
          pinned: false,
          beside: besideFind(start.top, bottom),
        })
        return
      }

      const range = sel.getRangeAt(0)
      const rect = range.getBoundingClientRect()
      if (rect.bottom < viewRect.top || rect.top > viewRect.bottom || rect.width === 0) {
        if (keepVisibleWhenOffscreen) {
          setBubblePos(pinnedBubblePosition(viewRect, findPanel))
        } else {
          setBubbleOpen(false)
        }
        return
      }

      setBubblePos({
        top: selectionBubbleTop(rect.top, rect.bottom, viewRect),
        left: rect.left + rect.width / 2,
        inView: true,
        pinned: false,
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
      if (rafId) cancelAnimationFrame(rafId)
    }
  }, [bubbleOpen, editorRef, findPanel, fitContent, keepVisibleWhenOffscreen, selectionRange])

  const bubbleLeft = clampBubbleLeft(bubblePos.left, bubbleSize.width / 2)
  const bubbleTop = visibleBubbleTop(bubblePos, bubbleSize.height)
  const bubbleInSight = bubbleOpen && bubblePos.inView
  const bubblePinned = bubbleOpen && Boolean(bubblePos.pinned)

  return {
    bubbleOpen,
    setBubbleOpen,
    selectionRange,
    setSelectionRange,
    bubblePos,
    setBubblePos,
    bubbleRef,
    bubbleLeft,
    bubbleTop,
    bubbleInSight,
    bubblePinned,
    anchorBatchRevision,
    revealAnchor,
  }
}
