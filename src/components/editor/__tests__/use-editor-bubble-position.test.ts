import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clampAnchorRange,
  clampBubbleLeft,
  clampBubbleTop,
  firstAnnotationRange,
  resolveBubbleOffscreenMode,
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
  it('models idle, fitContent-active, and scrollable-active offscreen policies explicitly', () => {
    expect(resolveBubbleOffscreenMode(false, false)).toBe('close')
    expect(resolveBubbleOffscreenMode(false, true)).toBe('close')
    expect(resolveBubbleOffscreenMode(true, true)).toBe('park')
    expect(resolveBubbleOffscreenMode(true, false)).toBe('pin')
  })

  it('clamps stored anchor ranges safely against shrunk or empty documents', () => {
    expect(clampAnchorRange({ from: -12, to: 15 }, 100)).toEqual({ from: 0, to: 15 })
    expect(clampAnchorRange({ from: 18000, to: 18050 }, 240)).toEqual({ from: 240, to: 240 })
    expect(clampAnchorRange({ from: 80, to: 40 }, 100)).toEqual({ from: 80, to: 80 })
    expect(clampAnchorRange({ from: 50, to: 90 }, 0)).toEqual({ from: 0, to: 0 })
  })

  it('picks the earliest annotation offset and clamps negative or out-of-range bounds to document length', () => {
    expect(firstAnnotationRange(undefined, 100)).toBeNull()
    expect(firstAnnotationRange([], 100)).toBeNull()
    expect(firstAnnotationRange([
      { id: 'b', from: 420, to: 440, selectedText: '后段', instruction: '改后段' },
      { id: 'a', from: 120, to: 160, selectedText: '前段', instruction: '改前段' },
    ], 1000)).toEqual({ from: 120, to: 160 })
    expect(firstAnnotationRange([
      { id: 'c', from: 950, to: 1200, selectedText: '末段', instruction: '改末段' },
    ], 1000)).toEqual({ from: 950, to: 1000 })
    expect(firstAnnotationRange([
      { id: 'neg', from: -20, to: -5, selectedText: '负偏移', instruction: '修负偏移' },
      { id: 'over', from: 1500, to: 1600, selectedText: '超界', instruction: '修超界' },
    ], 500)).toEqual({ from: 0, to: 0 })
  })

  it('positions pinned bubbles below the safe top inset and resolves FindPanel obstacle collisions', () => {
    expect(visibleBubbleTop({ top: 48, left: 400, inView: true, pinned: true }, 120)).toBe(168)
    expect(visibleBubbleTop({ top: 750, left: 400, inView: true, pinned: true }, 120)).toBe(792)
    expect(visibleBubbleTop({ top: -320, left: 200, inView: false }, 120)).toBe(-320)
    expect(visibleBubbleTop({ top: 50, left: 200, inView: true }, 120)).toBe(128)
    expect(visibleBubbleTop({
      top: 260,
      left: 300,
      inView: true,
      beside: { top: 265, bottom: 290, panelBottom: 100 },
    }, 120)).toBe(260)
    expect(visibleBubbleTop({
      top: 150,
      left: 300,
      inView: true,
      beside: { top: 155, bottom: 180, panelBottom: 100 },
    }, 120)).toBe(305)
    expect(visibleBubbleTop({
      top: 680,
      left: 300,
      inView: true,
      beside: { top: 685, bottom: 720, panelBottom: 600 },
    }, 140)).toBe(748)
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
