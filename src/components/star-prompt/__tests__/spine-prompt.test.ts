import { describe, expect, it } from 'vitest'
import { spinePrompt, type SpinePromptInput } from '../spine-prompt'

const ledger = (overrides: Partial<SpinePromptInput['ledger']> = {}): SpinePromptInput['ledger'] => ({
  starDismissed: false, starClicked: false, spine: { 'star-ch3': { starts: [] } }, launchId: 'now', shownThisLaunch: null, ...overrides,
})
const pick = (finalized: number, overrides: Partial<SpinePromptInput['ledger']> = {}, rest: Partial<SpinePromptInput> = {}) =>
  spinePrompt({ finalized, running: false, locale: 'zh-CN', ledger: ledger(overrides), ...rest })

describe('左栏底部显示哪一条', () => {
  it('定稿满 3 章出 Star 条，三种语言都出', () => {
    expect([2, 3, 4].map(finalized => pick(finalized))).toEqual([null, 'star-ch3', 'star-ch3'])
    expect(pick(3, {}, { locale: 'en-US' })).toBe('star-ch3')
    expect(pick(3, {}, { locale: 'ja-JP' })).toBe('star-ch3')
  })

  it('有章节正在生成、关过、点过或已结束时不出', () => {
    expect(pick(3, {}, { running: true })).toBeNull()
    expect(pick(3, { starDismissed: true })).toBeNull()
    expect(pick(3, { starClicked: true })).toBeNull()
    expect(pick(3, { spine: { 'star-ch3': { done: true } } })).toBeNull()
  })

  it('第 3 次启动整次都显示，第 4 次启动不再显示', () => {
    expect(pick(3, { spine: { 'star-ch3': { starts: ['a', 'b'] } } })).toBe('star-ch3')
    expect(pick(3, { spine: { 'star-ch3': { starts: ['a', 'b', 'now'] } } })).toBe('star-ch3')
    expect(pick(3, { spine: { 'star-ch3': { starts: ['a', 'b', 'c'] } } })).toBeNull()
  })
})
