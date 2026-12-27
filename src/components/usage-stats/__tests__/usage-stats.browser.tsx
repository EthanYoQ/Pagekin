import '../../../index.css'
import '../../../styles/paper-ink/index.css'
import '../../stage/stage.css'
import { page, userEvent } from 'vitest/browser'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyLocale } from '../../../i18n/core'
import { APPEARANCE_STORAGE_KEY } from '../../../shared/appearance-profile'
import type { UsageReport } from '../../../shared/usage-report'
import type { UsageStatsView } from '../../../shared/usage-stats'
import { useAppearanceStore, type AppearanceBootstrapDependencies } from '../../../stores/appearance-bootstrap'
import { useLocaleStore } from '../../../stores/locale-store'
import type { StageStatus } from '../../../stores/navigation/stage-progress'
import RendererStartup from '../../startup/RendererStartup'
import { resetPromptLedger } from '../../star-prompt/__tests__/ledger-fixture'
import SpinePrompt from '../../star-prompt/SpinePrompt'
import UsageStatsNotice from '../UsageStatsNotice'
import UsageStatsRow from '../UsageStatsRow'
import { CONNECTION_FAILURE_LABELS, NEWCOMER_STEP_LABELS } from '../report-labels'
import { useUsageStats } from '../usage-stats-store'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const weeklyV1 = { formatVersion: 1, kind: 'weekly', id: '00000000-2222-4333-8444-555555555555', fields: {
  week: '2026-W50', appVersion: '1.5.6', platform: 'windows', statsAge: 'week_1', daysOpened: '2-3', longestWorkChapters: '10-49', modelEndpoint: 'cloud',
  usedSingleChapter: true, usedBatchWriting: false, usedSelectionAi: false, usedAnnotationRewrite: false, usedReview: true, usedRevision: false,
  usedKnowledgeSearch: false, usedKnowledgeImport: false, usedPlotTree: false, usedExport: false, usedReopenFinalized: false, usedCloudBackup: false,
  hasArchitecture: true, hasBlueprint: true, hasImitation: false, hasImportedManuscript: false, hasStageModels: false, hasCustomPrompts: false, hasWritingSkills: false,
} } satisfies UsageReport
const weekly = { formatVersion: 2, kind: 'weekly', id: '11111111-2222-4333-8444-555555555555', fields: {
  ...weeklyV1.fields,
  week: '2026-W51',
  primary_work_mode: 'original',
  weekly_finalized_chapters: '1_2',
  longest_work_chars_bucket: '30k_100k',
  writing_skill_tier: 'custom_single',
  used_continuity_check: 'yes',
  used_foreshadowing: 'no',
  used_blueprint_inference: 'no',
  used_postprocess_regen: 'no',
  weekly_furthest_stage: 'review',
  revision_outcome: 'mostly_applied',
  inline_ai_outcome: 'mostly_accepted',
  dominant_inline_action: 'polish',
  dominant_generation_failure: 'none',
  import_outcome: 'none',
} } satisfies UsageReport
const seen = (state: 'unasked' | 'on' | 'off' | 'stopped', rest: Partial<Extract<UsageStatsView, { state: 'on' | 'off' | 'unasked' | 'stopped' }>> = {}): UsageStatsView =>
  ({ state, upcoming: [weekly], sentNewcomerReports: [], lastSentAt: null, ...rest })

const originalLocale = useLocaleStore.getState()
let view: UsageStatsView
let saved: { success: boolean; failure?: { code: 'CONFIG_WRITE_FAILED' | 'USAGE_STATS_NOT_ERASED' } }
let invoke: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>>
let host: HTMLDivElement
let root: Root

beforeEach(async () => {
  await page.viewport(1024, 640)
  resetPromptLedger()
  useUsageStats.setState(useUsageStats.getInitialState(), true)
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  view = seen('unasked')
  saved = { success: true }
  invoke = vi.fn(async (channel: string, choice?: unknown) => {
    if (channel === 'usage-stats:read') return view
    if (channel !== 'usage-stats:choose') return undefined
    if (saved.success || saved.failure?.code === 'USAGE_STATS_NOT_ERASED') view = choice ? seen('on') : seen('off')
    return saved
  })
  Object.defineProperty(window, 'aiNovelAPI', { configurable: true, value: { invoke, on: () => () => {}, once: () => {}, send: () => {}, setZoomFactor: () => {} } })
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  useLocaleStore.setState(originalLocale)
  useAppearanceStore.setState(useAppearanceStore.getInitialState(), true)
  localStorage.removeItem(APPEARANCE_STORAGE_KEY)
  resetPromptLedger()
  delete window.aiNovelAPI
})

const mount = (node: ReactNode) => act(async () => root.render(node))
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(candidate => candidate.textContent === name)!
const click = (name: string) => act(async () => button(name).click())
const choices = () => invoke.mock.calls.filter(([channel]) => channel === 'usage-stats:choose').map(([, enabled]) => enabled)

async function showNotice() {
  await useUsageStats.getState().ask()
  await mount(<UsageStatsNotice />)
}

describe('说明弹窗', () => {
  it('写明目的、发什么、不发什么；两个按钮一样重，640 高放得下', async () => {
    await showNotice()
    expect(dialog()!.textContent).toContain('参与软件改进计划')
    expect(dialog()!.textContent).toContain('参与后，每周匿名发送一次功能使用情况。')
    expect(dialog()!.textContent).toContain('不发送写作内容、书名、提示词、文件路径和 API Key。随时可以在设置里退出。')
    const [off, on] = [button('不参与'), button('参与')]
    expect(off.className).toBe(on.className)
    expect(off.offsetWidth).toBe(on.offsetWidth)
    expect(off.offsetWidth + on.offsetWidth).toBeLessThan(dialog()!.clientWidth * 0.75)
    await click('查看详细内容')
    expect(dialog()!.querySelector('.usage-stats-toggle-chevron')).not.toBeNull()
    expect(dialog()!.querySelector('dl')?.textContent).toContain('Windows')
    expect(dialog()!.querySelector('dl')?.textContent).toContain('第 1 周')
    expect(dialog()!.querySelector('dl')?.textContent).toContain('云端')
    expect(dialog()!.querySelector('dl')?.textContent).toContain('用过')
    expect(dialog()!.querySelector('dl')?.textContent).not.toContain('"usedReview"')
    await act(async () => dialog()!.querySelector<HTMLElement>('.usage-stats-raw > summary')!.click())
    expect(dialog()!.querySelector('.usage-stats-raw-pre')?.textContent).toContain('"usedReview": true')
    const { top, bottom } = dialog()!.getBoundingClientRect()
    expect(top).toBeGreaterThanOrEqual(0)
    expect(bottom).toBeLessThanOrEqual(640)
    expect(button('参与').getBoundingClientRect().bottom).toBeLessThanOrEqual(640)
    expect(choices()).toEqual([])
  })

  it.each([['参与', true], ['不参与', false]])('点「%s」存下选择并收起', async (name, enabled) => {
    await showNotice()
    await click(name)
    expect(choices()).toEqual([enabled])
    expect(dialog()).toBeNull()
  })

  it('设置里没参与时不写得像已经在发', async () => {
    view = seen('off')
    await mount(<UsageStatsRow />)
    await expect.poll(() => host.querySelector('.stage-set-row-desc')?.textContent).toMatch(/^参与后，每周匿名发送一次/u)
  })

  it('Esc 收起但不算回答；点外面不收起', async () => {
    await showNotice()
    await act(async () => userEvent.click(document.body, { position: { x: 5, y: 5 }, force: true }))
    expect(dialog()).not.toBeNull()
    await act(async () => userEvent.keyboard('{Escape}'))
    expect(dialog()).toBeNull()
    expect(choices()).toEqual([])
  })

  it('正在保存时按 Esc 或读到旧状态都不打断，没存成照样看得到原因', async () => {
    let settle: (result: unknown) => void = () => undefined
    const base = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) =>
      channel === 'usage-stats:choose' ? new Promise(resolve => { settle = resolve }) : base(channel, ...args))
    await showNotice()
    await click('不参与')
    await act(async () => userEvent.keyboard('{Escape}'))
    await act(async () => useUsageStats.getState().load())
    expect(button('不参与').disabled).toBe(true)
    await act(async () => settle({ success: false, failure: { code: 'CONFIG_WRITE_FAILED' } }))
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).not.toBe('')
  })

  it('没存成时留在弹窗里说明原因，可以再点', async () => {
    saved = { success: false, failure: { code: 'CONFIG_WRITE_FAILED' } }
    await showNotice()
    await click('不参与')
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).not.toBe('')
    saved = { success: true }
    await click('不参与')
    expect(dialog()).toBeNull()
  })

  it.each<[string, UsageStatsView | undefined]>([
    ['已经开启', seen('on')], ['已经关闭', seen('off')], ['不可用', { state: 'unavailable' }], ['读不到', undefined],
  ])('%s时不弹', async (_case, current) => {
    view = current as UsageStatsView
    await showNotice()
    expect(dialog()).toBeNull()
  })
})

describe('不和别的提示叠在一起', () => {
  const dependencies: AppearanceBootstrapDependencies = {
    waitForMainReady: async () => ({ state: 'ready', globalGeneration: '迁移世代', migrationNotice: { globalGeneration: '迁移世代', legacySourceIgnored: true, preservedUnknownCount: 0 } }),
    acknowledgeReadback: async () => true,
  }
  const migration = () => document.querySelector('.startup-migration-notice')

  it('先问要不要参与，答完才出迁移提示', async () => {
    const loadWorkspace = async () => ({ default: UsageStatsNotice })
    await mount(<RendererStartup dependencies={dependencies} loadWorkspace={loadWorkspace} />)
    await vi.waitFor(() => expect(dialog()).not.toBeNull())
    expect(migration()).toBeNull()
    await click('参与')
    expect(migration()).not.toBeNull()
  })

  it('流程脊的 Star 与问卷等到答完再出，也不提前算作出现过', async () => {
    await page.viewport(1280, 900)
    const stages = [{ stage: 'manuscript', finalized: 3, total: 40, progress: { state: 'active', ratio: 0.1 } }] satisfies StageStatus[]
    const star = () => host.querySelector('.star-strip')
    await useUsageStats.getState().ask()
    await mount(<><SpinePrompt stages={stages} /><UsageStatsNotice /></>)
    expect(dialog()).not.toBeNull()
    expect(star()).toBeNull()
    await click('参与')
    expect(star()).not.toBeNull()
  })
})

describe('设置里的开关', () => {
  const toggle = () => host.querySelector<HTMLInputElement>('[role="switch"]')!

  it('开关随选择变化，关掉就记关闭', async () => {
    view = seen('on')
    await mount(<UsageStatsRow />)
    expect(toggle().checked).toBe(true)
    await act(async () => toggle().click())
    expect(choices()).toEqual([false])
    expect(toggle().checked).toBe(false)
  })

  it('已经关闭但记录文件没删掉：开关显示关闭，并说明会自动再删', async () => {
    view = seen('on')
    saved = { success: false, failure: { code: 'USAGE_STATS_NOT_ERASED' } }
    await mount(<UsageStatsRow />)
    await act(async () => toggle().click())
    expect(toggle()).toMatchObject({ checked: false, disabled: false })
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('会自动再删')
    await click('查看详细内容')
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('会自动再删')
  })

  it('停在这一页时报告发出去了，展开「查看详细内容」看到的是最新的', async () => {
    view = seen('on')
    await mount(<UsageStatsRow />)
    view = seen('on', { upcoming: [{ ...weekly, fields: { ...weekly.fields, week: '2026-W52' } }], lastSentAt: '2026-12-21T02:00:00.000Z' })
    await click('查看详细内容')
    expect(host.querySelector('.usage-stats-toggle-chevron')).not.toBeNull()
    expect(host.querySelector('dl')?.textContent).toContain('2026-W52')
    await act(async () => host.querySelector<HTMLElement>('.usage-stats-raw > summary')!.click())
    expect(host.querySelector('.usage-stats-raw-pre')?.textContent).toContain('"week": "2026-W52"')
    expect(host.textContent).toContain('上次发送：')
  })

  it('「查看详细内容」第一层展示无框人话清单，第二层折叠里展示格式化的发送原文、上次发送时间和已发过的新用户进度', async () => {
    view = seen('on', { lastSentAt: '2026-12-14T02:00:00.000Z', sentNewcomerReports: [
      { kind: 'newcomer_step', fields: { appVersion: '1.5.6', platform: 'windows', step: 'first_draft' }, sentAt: '2026-12-14T02:00:00.000Z' } as never] })
    await mount(<UsageStatsRow />)
    await click('查看详细内容')
    const dlText = [...host.querySelectorAll('.usage-stats-report dl')].map(el => el.textContent).join('\n')
    expect(dlText).toContain('Windows')
    expect(dlText).toContain('第 1 周')
    expect(dlText).toContain('10 到 49 章')
    expect(dlText).toContain('云端')
    expect(dlText).toContain('写出第一章草稿')
    expect(dlText).not.toContain('"formatVersion"')
    const reportStyle = getComputedStyle(host.querySelector('.usage-stats-report')!)
    expect(reportStyle.borderTopWidth).toBe('0px')

    const rawSummaries = [...host.querySelectorAll<HTMLElement>('.usage-stats-raw > summary')].map(el => el.textContent?.trim())
    expect(rawSummaries).toEqual(['查看要发送的原文', '查看已发送字段'])
    for (const summary of host.querySelectorAll<HTMLElement>('.usage-stats-raw > summary')) {
      await act(async () => summary.click())
    }
    const rawShown = [...host.querySelectorAll('.usage-stats-raw-pre')].map(el => el.textContent).join('\n')
    for (const [name, value] of [...Object.entries(weekly.fields), ['formatVersion', 2], ['kind', 'weekly'], ['id', weekly.id]]) {
      expect(rawShown).toContain(`${JSON.stringify(name)}: ${JSON.stringify(value)}`)
    }
    expect(rawShown).toContain('"step": "first_draft"')
    const shown = host.querySelector('.usage-stats-contents')!.textContent!
    expect(shown).toContain('上次发送：')
    expect(shown).toContain('退出后立刻删除本机记录。源码公开在')
    expect(shown).toContain('约 30 天含 IP 的连接记录')
  })

  it('英文与日文界面下时间按当前界面语言格式化，并区分待发原文与已发送字段标签', async () => {
    useLocaleStore.setState({ interfaceLocale: 'en-US', locale: 'en-US' })
    view = seen('on', {
      lastSentAt: '2026-12-14T02:00:00.000Z',
      sentNewcomerReports: [{ kind: 'newcomer_step', fields: { appVersion: '1.5.6', platform: 'windows', step: 'first_draft' }, sentAt: '2026-12-14T02:00:00.000Z' } as never],
    })
    await mount(<UsageStatsRow />)
    await click('View details')
    const shown = host.querySelector('.usage-stats-contents')!.textContent!
    expect(shown).toContain('Last sent:')
    expect(shown).not.toMatch(/2026年12月/u)
    expect([...host.querySelectorAll<HTMLElement>('.usage-stats-raw > summary')].map(el => el.textContent?.trim())).toEqual([
      'View exact text to send',
      'View previously sent fields',
    ])

    useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: copyLocale('ja-JP') })
    await mount(<UsageStatsRow key="ja" />)
    await click('詳しい内容を見る')
    expect([...host.querySelectorAll<HTMLElement>('.usage-stats-raw > summary')].map(el => el.textContent?.trim())).toEqual([
      '送信する原文を見る',
      '送信済みの項目を見る',
    ])
  })

  it('还没参与时也能看到新用户另发的每一种内容', async () => {
    view = seen('off')
    await mount(<UsageStatsRow />)
    await click('查看详细内容')
    const shown = [...host.querySelectorAll('.usage-stats-newcomer')].map(section => section.textContent).join('')
    for (const item of [
      '参与', '存好第一个生成模型', '第一次测通生成模型', '首部作品采用原创模式', '首部作品采用拆书仿写模式', '首部作品采用导入原稿续写模式',
      '第一次生成架构', '第一次生成蓝图', '写出第一章草稿', '第一次定稿',
      '密钥问题', '超时', '连不上', '代理问题', '余额不足', '没有这个模型', '模型地址不对', '地址填成了网页',
      '请求太频繁或限额', '模型未开通或订阅到期', '服务商暂时不可用', '模型服务商出错', '其他',
    ]) expect(shown).toContain(item)
  })

  it('同时展示待发的旧版格式 1 outbox 与新版格式 2 周报', async () => {
    view = seen('on', { upcoming: [weeklyV1, weekly] })
    await mount(<UsageStatsRow />)
    await click('查看详细内容')
    const shown = host.querySelector('.usage-stats-contents')!.textContent!
    expect(shown).toContain('第 1 版')
    expect(shown).toContain('第 2 版')
    expect(shown).toContain('原创')
    expect(shown).toContain('主要创作模式')
    expect(shown).toContain('写作 Skills 层级')
    const rawSummaries = [...host.querySelectorAll<HTMLElement>('.usage-stats-raw > summary')].map(el => el.textContent?.trim())
    expect(rawSummaries).toEqual(['查看要发送的原文', '查看要发送的原文'])
    for (const summary of host.querySelectorAll<HTMLElement>('.usage-stats-raw > summary')) {
      await act(async () => summary.click())
    }
    const rawShown = [...host.querySelectorAll('.usage-stats-raw-pre')].map(el => el.textContent).join('\n')
    expect(rawShown).toContain('"formatVersion": 1')
    expect(rawShown).toContain('"formatVersion": 2')
    expect(rawShown).toContain('"primary_work_mode": "original"')
  })

  it.each([
    ['zh-CN', 0, '查看详细内容', '发送内容示例', '第一次测通生成模型', '首次连接失败的类别、首次测通生成模型，各最多一次'],
    ['en-US', 1, 'View details', 'Example of what is sent', 'First successful generation model test', 'the kind of first connection failure and the first successful generation model test are also sent, each at most once'],
    ['ja-JP', 2, '詳しい内容を見る', '送信内容の例', '生成モデルの接続テストに初めて成功した', '最初の接続失敗の種類、生成モデルの接続テストに初めて成功したことも、それぞれ最大1回送ります'],
  ] as const)('%s：没参与时预览标成示例，参与后才说是原文；连接失败和测通分开写明', async (interfaceLocale, labelIndex, reveal, example, connected, testReports) => {
    useLocaleStore.setState({ interfaceLocale, locale: copyLocale(interfaceLocale) })
    const headings = () => [...host.querySelectorAll('.usage-stats-heading')].map(heading => heading.textContent)
    for (const state of ['unasked', 'off'] as const) {
      view = seen(state)
      useUsageStats.setState(useUsageStats.getInitialState(), true)
      await mount(<UsageStatsRow key={state} />)
      await click(reveal)
      expect(headings()[0]).toContain(example)
      expect(host.textContent).toContain(connected)
      expect(host.textContent).toContain(testReports)
      const newcomerShown = [...host.querySelectorAll('.usage-stats-newcomer')].map(section => section.textContent).join('')
      for (const label of [...Object.values(NEWCOMER_STEP_LABELS), ...Object.values(CONNECTION_FAILURE_LABELS)]) {
        expect(newcomerShown).toContain(label[labelIndex])
      }
    }
    view = seen('on')
    useUsageStats.setState(useUsageStats.getInitialState(), true)
    await mount(<UsageStatsRow key="on" />)
    await click(reveal)
    expect(headings()[0]).not.toContain(example)
  })

  it('「GitHub」打开固定的仓库主页，打不开时说明', async () => {
    const base = invoke.getMockImplementation()!
    let opened = true
    invoke.mockImplementation(async (channel, ...args) => channel === 'official-homepage:open' ? { success: opened } : base(channel, ...args))
    await mount(<UsageStatsRow />)
    await click('查看详细内容')
    await click('GitHub')
    expect(invoke).toHaveBeenCalledWith('official-homepage:open')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    opened = false
    await click('GitHub')
    expect(host.querySelector('[role="alert"]')!.textContent).not.toBe('')
  })

  it('计划结束后说明情况，开关不能再动', async () => {
    view = seen('stopped', { upcoming: [] })
    await mount(<UsageStatsRow />)
    expect(host.textContent).toContain('软件改进计划已经结束')
    await click('查看详细内容')
    expect(host.textContent).not.toContain('退出后')
    expect(toggle()).toMatchObject({ checked: false, disabled: true })
  })

  it('不可用时没有这一行', async () => {
    view = { state: 'unavailable' }
    await mount(<UsageStatsRow />)
    expect(host.textContent).toBe('')
  })
})

describe('界面用词', () => {
  const states: [string, UsageStatsView][] = [
    ['没问过', seen('unasked')],
    ['已参与', seen('on', { lastSentAt: '2026-12-14T02:00:00.000Z', sentNewcomerReports: [{ fields: weekly.fields, sentAt: '2026-12-14T02:00:00.000Z' }] })],
    ['没参与', seen('off')],
    ['计划结束', seen('stopped', { upcoming: [] })],
  ]
  it.each(states)('%s：不出现「收集」「统计」，也不出现接收地址', async (_case, current) => {
    view = current
    saved = { success: false, failure: { code: 'USAGE_STATS_NOT_ERASED' } }
    await useUsageStats.getState().ask()
    await mount(<><UsageStatsRow /><UsageStatsNotice /></>)
    if (current.state !== 'stopped') await act(async () => host.querySelector<HTMLInputElement>('[role="switch"]')!.click())
    await act(async () => { for (const reveal of document.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]')) reveal.click() })
    const shown = document.body.textContent!
    expect(shown).toContain('参与软件改进计划')
    expect(shown).not.toMatch(/收集|统计|orz\.md/)
  })
})
