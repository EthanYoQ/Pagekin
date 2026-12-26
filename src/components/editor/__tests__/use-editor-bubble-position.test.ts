import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clampBubbleLeft,
  clampBubbleTop,
  firstAnnotationRange,
  selectionBubbleTop,
  visibleBubbleTop,
} from '../use-editor-bubble-position'

const originalWindow = globalThis.window

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { innerWidth: 1200, innerHeight: 800 },
  })
})

afterEach(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: originalWindow,
  })
})

describe('use-editor-bubble-position helpers', () => {
  it('picks the earliest annotation offset and clamps bounds to document length', () => {
    expect(firstAnnotationRange(undefined, 100)).toBeNull()
    expect(firstAnnotationRange([], 100)).toBeNull()
    expect(firstAnnotationRange([
      { id: 'b', from: 420, to: 440, selectedText: '后段', instruction: '改后段' },
      { id: 'a', from: 120, to: 160, selectedText: '前段', instruction: '改前段' },
    ], 1000)).toEqual({ from: 120, to: 160 })
    expect(firstAnnotationRange([
      { id: 'c', from: 950, to: 1200, selectedText: '末段', instruction: '改末段' },
    ], 1000)).toEqual({ from: 950, to: 1000 })
  })

  it('positions pinned bubbles below the safe top inset and clamps within viewport height', () => {
    expect(visibleBubbleTop({ top: 48, left: 400, inView: true, pinned: true }, 120)).toBe(168)
    expect(visibleBubbleTop({ top: 750, left: 400, inView: true, pinned: true }, 120)).toBe(792)
    expect(visibleBubbleTop({ top: -320, left: 200, inView: false }, 120)).toBe(-320)
    expect(visibleBubbleTop({ top: 50, left: 200, inView: true }, 120)).toBe(128)
  })

  it('clamps horizontal and vertical bubble coordinates cleanly', () => {
    expect(clampBubbleLeft(20, 180)).toBe(188)
    expect(clampBubbleLeft(1180, 180)).toBe(1012)
    expect(clampBubbleLeft(500, 0)).toBe(500)
    expect(clampBubbleTop(30, 100)).toBe(108)
    expect(selectionBubbleTop(60, 120, { top: 40 } as DOMRect)).toBe(85)
    expect(selectionBubbleTop(200, 240, { top: 40 } as DOMRect)).toBe(195)
  })
})
