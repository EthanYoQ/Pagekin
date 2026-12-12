import { useCallback, useEffect, useLayoutEffect, useRef, type MouseEvent, type PointerEvent } from 'react'
import { flushSync } from 'react-dom'

const DRAG_THRESHOLD = 5
const EDGE_ZONE = 32
const EDGE_SPEED = 1.4

type Gesture =
  | { phase: 'pressed'; startX: number }
  | { phase: 'dragging'; tab: HTMLElement; startX: number; x: number; grab: number; target: number; stop: () => void }
  | { phase: 'ended' }

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const tabsOf = (strip: HTMLElement) => [...strip.children] as HTMLElement[]

export function useTabDrag({ tabIds, onSelect, onMove }: {
  tabIds: readonly string[]
  onSelect: (tabId: string) => void
  onMove: (tabId: string, index: number) => void
}) {
  const strip = useRef<HTMLDivElement>(null)
  const gesture = useRef<Gesture | null>(null)

  const revealActive = useCallback(() => {
    if (gesture.current?.phase === 'pressed' || gesture.current?.phase === 'dragging') return
    strip.current?.querySelector('[aria-selected="true"]')?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [])

  const follow = () => {
    const list = strip.current
    const drag = gesture.current
    if (!list || drag?.phase !== 'dragging') return
    const tabs = tabsOf(list)
    const from = tabs.indexOf(drag.tab)
    const { width } = drag.tab.getBoundingClientRect()
    const last = tabs[tabs.length - 1]
    const left = clamp(
      drag.x - drag.grab - list.getBoundingClientRect().left + list.scrollLeft,
      Math.max(tabs[0].offsetLeft, list.scrollLeft),
      Math.min(last.offsetLeft + last.offsetWidth, list.scrollLeft + list.clientWidth) - width,
    )
    const center = (tab: HTMLElement) => tab.offsetLeft + tab.offsetWidth / 2
    const passedLeft = tabs.slice(0, from).filter(tab => left < center(tab)).length
    const passedRight = tabs.slice(from + 1).filter(tab => left + width > center(tab)).length
    drag.target = from - passedLeft + passedRight
    const room = width + parseFloat(getComputedStyle(list).columnGap)
    tabs.forEach((tab, index) => {
      const shift = index === from ? left - tab.offsetLeft
        : index > from && index <= drag.target ? -room
          : index < from && index >= drag.target ? room
            : 0
      tab.style.transform = shift ? `translateX(${shift}px)` : ''
    })
  }

  const finish = useCallback((commit?: (target: number) => void) => {
    const list = strip.current
    const drag = gesture.current
    if (!list || drag?.phase !== 'dragging') return
    drag.stop()
    gesture.current = { phase: 'ended' }
    const shown = new Map(tabsOf(list).map(tab => [tab, tab.getBoundingClientRect().left]))
    for (const tab of shown.keys()) {
      tab.style.transition = 'none'
      tab.style.transform = ''
    }
    delete drag.tab.dataset.dragging
    commit?.(drag.target)
    revealActive()
    for (const [tab, left] of shown) {
      const shift = left - tab.getBoundingClientRect().left
      if (shift) tab.style.transform = `translateX(${shift}px)`
    }
    list.getBoundingClientRect()
    for (const tab of shown.keys()) {
      tab.style.transition = ''
      tab.style.transform = ''
    }
  }, [revealActive])

  const start = (tab: HTMLElement, startX: number, x: number) => {
    const list = strip.current!
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      finish()
    }
    let frame = 0
    let previous = performance.now()
    const scrollAtEdge = (now: number) => {
      const drag = gesture.current
      if (drag?.phase !== 'dragging') return
      const bounds = list.getBoundingClientRect()
      const pull = drag.x < drag.startX ? Math.min(0, drag.x - bounds.left - EDGE_ZONE)
        : drag.x > drag.startX ? Math.max(0, drag.x - bounds.right + EDGE_ZONE)
          : 0
      if (pull) {
        list.scrollLeft += clamp(pull / EDGE_ZONE, -1, 1) * EDGE_SPEED * (now - previous)
        follow()
      }
      previous = now
      frame = requestAnimationFrame(scrollAtEdge)
    }
    frame = requestAnimationFrame(scrollAtEdge)
    window.addEventListener('keydown', onKeyDown, true)
    gesture.current = {
      phase: 'dragging', tab, startX, x, grab: startX - tab.getBoundingClientRect().left, target: tabsOf(list).indexOf(tab),
      stop: () => {
        cancelAnimationFrame(frame)
        window.removeEventListener('keydown', onKeyDown, true)
      },
    }
    tab.dataset.dragging = ''
    follow()
  }

  const letGo = useCallback((commit?: (target: number) => void) => {
    if (gesture.current?.phase === 'pressed') {
      gesture.current = null
      revealActive()
    } else {
      finish(commit)
    }
  }, [revealActive, finish])

  const order = tabIds.join('\n')
  useLayoutEffect(() => letGo(), [order, letGo])
  useEffect(() => () => { if (gesture.current?.phase === 'dragging') gesture.current.stop() }, [])

  return {
    strip,
    revealActive,
    labelHandlers: (tabId: string) => ({
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        if (gesture.current?.phase === 'dragging') return
        gesture.current = null
        if (event.pointerType !== 'mouse' || event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        gesture.current = { phase: 'pressed', startX: event.clientX }
        onSelect(tabId)
      },
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        const current = gesture.current
        if (current?.phase === 'pressed' && Math.abs(event.clientX - current.startX) >= DRAG_THRESHOLD) {
          start(event.currentTarget.parentElement!, current.startX, event.clientX)
        } else if (current?.phase === 'dragging') {
          current.x = event.clientX
          follow()
        }
      },
      onPointerUp: () => letGo(target => flushSync(() => onMove(tabId, target))),
      onPointerCancel: () => letGo(),
      onLostPointerCapture: () => letGo(),
      onClick: (event: MouseEvent<HTMLElement>) => {
        if (gesture.current?.phase !== 'ended' || event.detail === 0) onSelect(tabId)
      },
    }),
  }
}
