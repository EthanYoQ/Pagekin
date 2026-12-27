import { useEffect } from 'react'

const HOST_ID = 'ai-novel-ink-overlay'
const TOAST_RIGHT_INSET = 20
const TOAST_MAX_WIDTH = 360
const TOAST_GAP = 12
const DEFAULT_TOAST_BOTTOM = 48
const PROTECTED_DOCK_SELECTORS = [
  '.cm-annotations-foot',
  '.pi-sheet-foot',
  '.inline-annotation-footer',
  '[data-toast-protect="bottom"]',
].join(', ')
const PROTECTED_SHEET_CONTROL_SELECTORS = [
  '.stage-sheet-slot .run-confirm-button',
  '.stage-sheet-slot .run-notice-actions',
  '.stage-sheet-slot .run-card-buttons',
].join(', ')
const SHEET_CONTROL_BAND_HEIGHT = 180

const safeBottomListeners = new Set<(value: number) => void>()
let lastAppliedSafeBottom = -1

export function onToastSafeBottomChange(listener: (value: number) => void): () => void {
  safeBottomListeners.add(listener)
  return () => {
    safeBottomListeners.delete(listener)
  }
}

function isVisibleElement(element: Element): boolean {
  if (!(element instanceof HTMLElement)) return false
  if (element.closest(`#${HOST_ID}`)) return false
  const style = getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden'
}

export function computeToastSafeBottom(doc: Document = document, win: Window = window): number {
  const viewportWidth = win.innerWidth
  const viewportHeight = win.innerHeight
  if (viewportWidth <= 0 || viewportHeight <= 0) return 0

  const toastRight = viewportWidth - TOAST_RIGHT_INSET
  const toastWidth = Math.min(TOAST_MAX_WIDTH, Math.max(0, viewportWidth - 2 * TOAST_RIGHT_INSET))
  const toastLeft = toastRight - toastWidth

  let protectedTop = Number.POSITIVE_INFINITY
  const consider = (element: Element, requireBottomBand: boolean) => {
    if (!isVisibleElement(element)) return
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    if (rect.right <= toastLeft || rect.left >= toastRight) return
    if (rect.top >= viewportHeight || rect.bottom <= 0) return
    if (requireBottomBand && rect.top < viewportHeight - SHEET_CONTROL_BAND_HEIGHT) return
    if (rect.top < protectedTop) protectedTop = rect.top
  }

  for (const element of doc.querySelectorAll(PROTECTED_DOCK_SELECTORS)) {
    consider(element, false)
  }
  for (const element of doc.querySelectorAll(PROTECTED_SHEET_CONTROL_SELECTORS)) {
    consider(element, true)
  }

  if (!Number.isFinite(protectedTop)) return 0
  const raw = Math.ceil(viewportHeight - protectedTop + TOAST_GAP)
  return raw > DEFAULT_TOAST_BOTTOM ? raw : 0
}

export function syncToastSafeBottom(): number {
  if (typeof document === 'undefined' || typeof window === 'undefined') return 0
  const host = document.getElementById(HOST_ID)
  if (!host) return 0
  const safeBottom = computeToastSafeBottom(document, window)
  const nextValue = `${safeBottom}px`
  const prevValue = host.style.getPropertyValue('--toast-safe-bottom')
  if (prevValue !== nextValue) {
    host.style.setProperty('--toast-safe-bottom', nextValue)
  }
  if (safeBottom !== lastAppliedSafeBottom || prevValue !== nextValue) {
    lastAppliedSafeBottom = safeBottom
    for (const listener of safeBottomListeners) listener(safeBottom)
  }
  return safeBottom
}

export function useToastSafeBottomSync(active: boolean): void {
  useEffect(() => {
    syncToastSafeBottom()
    if (!active || typeof document === 'undefined' || typeof window === 'undefined') return

    let frame = 0
    const schedule = () => {
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        syncToastSafeBottom()
      })
    }

    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    const observeTargets = () => {
      if (!resizeObserver) return
      resizeObserver.disconnect()
      for (const element of document.querySelectorAll(`${PROTECTED_DOCK_SELECTORS}, .stage-sheet-slot, .stage-ch-sheet-slot, .stage-panel`)) {
        if (!element.closest(`#${HOST_ID}`)) resizeObserver.observe(element)
      }
    }
    observeTargets()

    const mutationObserver = new MutationObserver(records => {
      const relevant = records.some(record => {
        const target = record.target instanceof Element ? record.target : record.target.parentElement
        return !target?.closest(`#${HOST_ID}`)
      })
      if (!relevant) return
      observeTargets()
      schedule()
    })
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden', 'open', 'data-wide', 'data-focus', 'data-library'],
    })

    const onScroll = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.stage-sheet-slot, .stage-ch-sheet-slot')) schedule()
    }

    window.addEventListener('resize', schedule)
    document.addEventListener('scroll', onScroll, true)
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      resizeObserver?.disconnect()
      mutationObserver.disconnect()
      window.removeEventListener('resize', schedule)
      document.removeEventListener('scroll', onScroll, true)
    }
  }, [active])
}
