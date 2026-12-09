import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { page, userEvent } from 'vitest/browser'
import { createRoot, type Root } from 'react-dom/client'
import type { StoreApi } from 'zustand'

import type { ProjectData } from '../../../shared/ipc-channels'
import type { WritingStatsSnapshot } from '../../../shared/writing-stats'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import DailyGoal from '../DailyGoal'
import StageTopBar from '../StageTopBar'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Listener = (snapshot: WritingStatsSnapshot) => void
const win = window as unknown as { aiNovelAPI?: { invoke: typeof invoke; on: (channel: string, listener: Listener) => () => void } }

function snapshot<T>(store: StoreApi<T>): () => void {
  const state = store.getState()
  return () => store.setState(state, true)
}
const restores = [snapshot(useProjectStore), snapshot(useLocaleStore)]

const days = (today: Partial<Record<string, { author: number; ai: number }>> = {}): WritingStatsSnapshot => ({
  today: '2026-12-09',
  recent: Array.from({ length: 14 }, (_, index) => {
    const day = `2026-${index < 5 ? '11' : '12'}-${String(index < 5 ? 26 + index : index - 4).padStart(2, '0')}`
    return { day, author: today[day]?.author ?? 0, ai: today[day]?.ai ?? 0 }
  }),
})

let stats: WritingStatsSnapshot
let goal: number | undefined
let listeners: Listener[]
let invoke: ReturnType<typeof vi.fn>
let root: Root | undefined
let host: HTMLDivElement | undefined

const trigger = () => host!.querySelector<HTMLButtonElement>('.stage-goal')!
const popover = () => document.querySelector<HTMLElement>('[role="dialog"]')
const goalInput = () => popover()!.querySelector<HTMLInputElement>('input[type="number"]')!

async function mount(element = <DailyGoal />) {
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(element))
}

async function typeGoal(value: string) {
  const input = goalInput()
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(() => {
  stats = days()
  goal = undefined
  listeners = []
  invoke = vi.fn(async (channel: string, payload?: { dailyWordGoal?: number }) => {
    if (channel === 'writing-stats:read') return stats
    if (channel === 'config:get') return { dailyWordGoal: goal }
    if (channel === 'config:set') { goal = payload?.dailyWordGoal; return { success: true } }
    return undefined
  })
  win.aiNovelAPI = { invoke, on: (_channel, listener) => { listeners.push(listener); return () => undefined } }
  useLocaleStore.setState({ locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: { id: 'p', sessionLease: 'l', name: '雾港', path: 'C:\\novels\\fog', novelConfig: {} } as unknown as ProjectData })
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  delete win.aiNovelAPI
  for (const restore of restores) restore()
})

describe('顶栏今日字数', () => {
  it('未设目标时只显示今日字数，不画进度环', async () => {
    stats = days({ '2026-12-09': { author: 1000, ai: 280 } })
    await mount()
    expect(trigger().textContent).toBe('今日 1,280 字')
    expect(trigger().querySelector('.stage-ring')).toBeNull()
  })

  it('设了目标后显示「今日 X / 目标 字」和对应比例的进度环', async () => {
    stats = days({ '2026-12-09': { author: 1000, ai: 500 } })
    goal = 3000
    await mount()
    expect(trigger().textContent).toBe('今日 1,500 / 3,000 字')
    const fill = trigger().querySelector('.stage-ring-fill')!
    const [filled, circumference] = fill.getAttribute('stroke-dasharray')!.split(' ').map(Number)
    expect(filled! / circumference!).toBeCloseTo(0.5, 5)
  })

  it('主进程记账后顶栏跟着更新', async () => {
    await mount()
    expect(trigger().textContent).toBe('今日 0 字')
    await act(async () => { for (const listener of listeners) listener(days({ '2026-12-09': { author: 30, ai: 0 } })) })
    expect(trigger().textContent).toBe('今日 30 字')
  })

  it('浮层里改目标立即保存，设为 0 后只显示字数', async () => {
    stats = days({ '2026-12-09': { author: 200, ai: 0 } })
    await mount()
    await act(async () => trigger().click())
    await typeGoal('3000')
    expect(invoke).toHaveBeenCalledWith('config:set', { dailyWordGoal: 3000 })
    expect(trigger().textContent).toBe('今日 200 / 3,000 字')
    await typeGoal('')
    expect(trigger().textContent).toBe('今日 200 / 3,000 字')
    await typeGoal('0')
    expect(trigger().textContent).toBe('今日 200 字')
    expect(goal).toBe(0)
  })

  it('目标没存上时恢复原来的目标并说明', async () => {
    goal = 2000
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'writing-stats:read') return stats
      if (channel === 'config:get') return { dailyWordGoal: goal }
      if (channel === 'config:set') return { success: false, failure: { code: 'CONFIG_WRITE_FAILED' } }
      return undefined
    })
    await mount()
    await act(async () => trigger().click())
    await typeGoal('3000')
    expect(trigger().textContent).toBe('今日 0 / 2,000 字')
    expect(popover()!.querySelector('[role="alert"]')!.textContent).toBe('目标没能保存，已恢复原来的目标。请稍后再改一次。')
    expect(goalInput().value).toBe('2000')
    await act(async () => userEvent.keyboard('{Escape}'))
    await act(async () => trigger().click())
    expect(popover()!.querySelector('[role="alert"]')).toBeNull()
  })

  it('连续输入时先发的保存晚回来，不覆盖后输入的目标，也不报错', async () => {
    goal = 2000
    const pending = new Map<number, (result: { success: boolean }) => void>()
    invoke.mockImplementation((channel: string, payload?: { dailyWordGoal?: number }) => {
      if (channel === 'writing-stats:read') return Promise.resolve(stats)
      if (channel === 'config:get') return Promise.resolve({ dailyWordGoal: goal })
      if (channel === 'config:set') return new Promise(resolve => pending.set(payload!.dailyWordGoal!, resolve))
      return Promise.resolve(undefined)
    })
    await mount()
    await act(async () => trigger().click())
    await typeGoal('3')
    await typeGoal('30')
    await act(async () => pending.get(30)!({ success: true }))
    await act(async () => pending.get(3)!({ success: false }))
    expect(trigger().textContent).toBe('今日 0 / 30 字')
    expect(popover()!.querySelector('[role="alert"]')).toBeNull()
  })

  it('输了没生效的目标后按 Esc 关掉，再打开显示的是已存的目标', async () => {
    goal = 2000
    await mount()
    await act(async () => trigger().click())
    await typeGoal('')
    expect(goalInput().value).toBe('')
    await act(async () => userEvent.keyboard('{Escape}'))
    await act(async () => trigger().click())
    expect(goalInput().value).toBe('2000')
  })

  it('浮层按天列出最近 14 天，今天加粗，条分手写与 AI 两段', async () => {
    stats = days({ '2026-12-08': { author: 300, ai: 0 }, '2026-12-09': { author: 200, ai: 400 } })
    await mount()
    await act(async () => trigger().click())
    const rows = [...popover()!.querySelectorAll<HTMLElement>('.stage-goal-row')]
    expect(rows).toHaveLength(14)
    const today = rows.at(-1)!
    expect(today.getAttribute('aria-current')).toBe('date')
    expect(getComputedStyle(today).fontWeight).toBe('600')
    expect(today.querySelector('.stage-goal-count')!.textContent).toBe('600')
    expect(rows.at(-2)!.querySelector('.stage-goal-count')!.textContent).toBe('300')
    const widths = [...today.querySelectorAll<HTMLElement>('.stage-goal-bar > span')].map(span => span.style.width)
    expect(widths.map(Number.parseFloat)).toEqual([expect.closeTo(100 / 3, 3), expect.closeTo(200 / 3, 3)])
    expect(popover()!.textContent).toContain('手写（含编辑器里采用的改写）')
    expect(popover()!.textContent).toContain('按本机日期计。导入的稿子不计入。')
  })

  it('全部为空时浮层只给一句说明', async () => {
    await mount()
    await act(async () => trigger().click())
    expect(popover()!.querySelector('.stage-goal-list')).toBeNull()
    expect(popover()!.textContent).toContain('今天还没开始写。保存正文后，这里会按天记下字数。')
  })

  it('键盘打开，Esc 关闭后焦点回到按钮', async () => {
    await mount()
    trigger().focus()
    await act(async () => userEvent.keyboard('{Enter}'))
    expect(popover()).not.toBeNull()
    await act(async () => userEvent.keyboard('{Escape}'))
    expect(popover()).toBeNull()
    expect(document.activeElement).toBe(trigger())
  })

  it('过了本地零点（含休眠醒来）一分钟内重新读统计，没过零点不重读', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      vi.setSystemTime(new Date(2026, 11, 9, 23, 58))
      await mount()
      const reads = () => invoke.mock.calls.filter(([channel]) => channel === 'writing-stats:read').length
      const before = reads()
      await act(async () => vi.advanceTimersByTime(60_000))
      expect(reads()).toBe(before)
      vi.setSystemTime(new Date(2026, 11, 10, 7, 0))
      await act(async () => vi.advanceTimersByTime(60_000))
      expect(reads()).toBe(before + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('统计读不出来时显示今日 0 字', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'writing-stats:read') throw new Error('IPC_HANDLER_FAILED')
      return { dailyWordGoal: 0 }
    })
    await mount()
    expect(trigger().textContent).toBe('今日 0 字')
  })

  it('1024 宽的顶栏放得下六位数的字数和目标，窗口按钮仍在视口内', async () => {
    await page.viewport(1024, 640)
    stats = days({ '2026-12-09': { author: 123456, ai: 0 } })
    goal = 200000
    await mount(<div style={{ width: 1024 }}><StageTopBar crumbs={['正文', '第 3 章']} library={false} focus={false} focusTitle={{ title: '' }} workMenu={[]} onToggleFocus={() => undefined} /></div>)
    expect(trigger().textContent).toBe('今日 123,456 / 200,000 字')
    expect(trigger().scrollWidth).toBeLessThanOrEqual(trigger().clientWidth)
    expect(page.getByRole('button', { name: '关闭', exact: true }).element().getBoundingClientRect().right).toBeLessThanOrEqual(1024)
  })

  it('英文界面用作品写作语言的单位名', async () => {
    useLocaleStore.setState({ locale: 'en-US' })
    useProjectStore.setState({ currentProject: { id: 'p', sessionLease: 'l', name: 'Fog', path: 'C:\\novels\\fog', novelConfig: { writingLanguage: 'en-US' } } as unknown as ProjectData })
    stats = days({ '2026-12-09': { author: 1280, ai: 0 } })
    goal = 3000
    await mount()
    expect(trigger().textContent).toBe('Today 1,280 / 3,000 words')
  })
})
