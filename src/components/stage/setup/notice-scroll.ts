import { ignoreFailureSync } from '../../../shared/ignore-failure'

type ValueRange = { getBoundingClientRect(): DOMRect; disconnect?(): void }

function caretRect(input: HTMLTextAreaElement & { createValueRange?: (start: number, end: number) => ValueRange }) {
  const end = input.selectionDirection === 'backward' ? input.selectionStart : input.selectionEnd
  const native = ignoreFailureSync('textarea caret unavailable', () => {
    const range = input.createValueRange?.(end, end)
    try {
      return range?.getBoundingClientRect()
    } finally {
      range?.disconnect?.()
    }
  })
  if (native?.height) return native

  const mirror = document.createElement('div')
  const style = getComputedStyle(input)
  for (const key of style) mirror.style.setProperty(key, style.getPropertyValue(key))
  const box = input.getBoundingClientRect()
  Object.assign(mirror.style, {
    position: 'fixed', visibility: 'hidden', pointerEvents: 'none', margin: '0', overflow: 'visible',
    height: 'auto', minHeight: '0', maxHeight: 'none', width: `${box.width}px`,
    top: `${box.top - input.scrollTop}px`, left: `${box.left}px`,
  })
  const marker = document.createElement('span')
  marker.textContent = '\u200b'
  mirror.append(input.value.slice(0, end), marker, input.value.slice(end))
  document.body.append(mirror)
  try {
    return marker.getBoundingClientRect()
  } finally {
    mirror.remove()
  }
}

function scrollAdjustment(scroll: HTMLElement, delta: number) {
  const focused = document.activeElement
  const adjustment = scroll.scrollTop ? delta : 0
  if (!focused || !scroll.contains(focused)) return adjustment
  const clip = scroll.getBoundingClientRect()
  const anchor = focused instanceof HTMLTextAreaElement ? caretRect(focused) : focused.getBoundingClientRect()
  if (anchor.bottom < clip.top || anchor.top - delta > clip.bottom) return adjustment
  const roomAbove = Math.floor(anchor.top - clip.top)
  const overflow = Math.ceil(anchor.bottom - clip.bottom)
  return Math.min(roomAbove, Math.max(overflow, delta))
}

export function preserveSetupPosition(notice: Element, contentId: string) {
  const currentScroll = () => document.getElementById(contentId)?.querySelector<HTMLElement>('.stage-setup-scroll')
  let height = 0
  let applied: { scroll: HTMLElement; before: number; after: number } | undefined
  function adjust() {
    const next = notice.getBoundingClientRect().height
    const delta = next - height
    if (!delta || !next) return
    height = next
    const scroll = currentScroll()
    if (!scroll) return
    const before = applied?.scroll === scroll && scroll.scrollTop === applied.after
      ? applied.before : scroll.scrollTop - (next - delta)
    scroll.scrollTop += scrollAdjustment(scroll, delta)
    applied = { scroll, before, after: scroll.scrollTop }
  }
  adjust()
  const observer = new ResizeObserver(adjust)
  observer.observe(notice)
  return () => {
    observer.disconnect()
    const scroll = currentScroll()
    if (!scroll) return
    scroll.scrollTop = applied?.scroll === scroll && scroll.scrollTop === applied.after
      ? applied.before : scroll.scrollTop - height
  }
}
