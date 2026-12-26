import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import type { PendingFinalizedCharacterGroup, ResolveFinalizedCharacterGroupRequest } from '../../../../shared/character-proposal'
import type { ProjectSessionContext } from '../../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { useCharacterStore } from '../../../../stores/character-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useProjectStore } from '../../../../stores/project-store'
import CharacterSuggestions from '../CharacterSuggestions'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session: ProjectSessionContext = { projectId: 'lighthouse', projectPath: 'C:/novels/lighthouse', leaseId: 'lease-1' }

const makeGroups = (): PendingFinalizedCharacterGroup[] => [
  {
    groupKey: '王掌柜',
    displayName: '王掌柜',
    firstChapter: 1,
    lastChapter: 3,
    chapterCount: 3,
    candidateIds: [],
    mergedProfile: {
      role: 'supporting',
      gender: '男',
      age: '四十出头',
      appearance: '青布长衫',
      personality: '精明沉稳',
      background: '南街当铺掌柜',
    },
    occurrences: [
      {
        proposalBatchId: 'cpb:ch1',
        revision: 2,
        selectionKey: 'update:0',
        finalizationId: 'f-1',
        chapterNumber: 1,
        displayName: '王掌柜',
        fields: { name: '王掌柜', role: 'supporting', gender: '男', background: '南街当铺掌柜' },
        currentState: { location: '南街当铺', recentEvents: '收下铜铃' },
        evidenceText: '王掌柜在南街当铺收下铜铃。',
        candidateIds: [],
      },
      {
        proposalBatchId: 'cpb:ch2',
        revision: 2,
        selectionKey: 'update:0',
        finalizationId: 'f-2',
        chapterNumber: 2,
        displayName: '王掌柜',
        fields: { name: '王掌柜', appearance: '青布长衫' },
        currentState: { location: '旧港茶楼', recentEvents: '打听货船消息' },
        evidenceText: '王掌柜在旧港茶楼打听货船消息。',
        candidateIds: [],
      },
      {
        proposalBatchId: 'cpb:ch3',
        revision: 2,
        selectionKey: 'update:0',
        finalizationId: 'f-3',
        chapterNumber: 3,
        displayName: '王掌柜',
        fields: { name: '王掌柜' },
        currentState: { location: '北码头', recentEvents: '夜会船东' },
        evidenceText: '王掌柜在北码头夜会船东。',
        candidateIds: [],
      },
    ],
  },
  {
    groupKey: '李捕头',
    displayName: '李捕头',
    firstChapter: 3,
    lastChapter: 3,
    chapterCount: 1,
    candidateIds: [],
    mergedProfile: { role: 'minor', background: '县衙捕头' },
    occurrences: [
      {
        proposalBatchId: 'cpb:ch3',
        revision: 2,
        selectionKey: 'update:1',
        finalizationId: 'f-3',
        chapterNumber: 3,
        displayName: '李捕头',
        fields: { name: '李捕头', role: 'minor', background: '县衙捕头' },
        currentState: { location: '巷口', recentEvents: '按刀守在巷口' },
        evidenceText: '李捕头按刀守在巷口。',
        candidateIds: [],
      },
    ],
  },
]

let root: Root
let host: HTMLDivElement
let groups: PendingFinalizedCharacterGroup[]
let roster: { characterId: string; name: string; role: string }[]
let invoke: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>>
const originalLocale = useLocaleStore.getState()
const originalProject = useProjectStore.getState()
const originalCharacters = useCharacterStore.getState()

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
const calls = (channel: string) => invoke.mock.calls.filter(([name]) => name === channel).map(call => call[1])

beforeEach(async () => {
  groups = makeGroups()
  roster = [{ characterId: 'heroine', name: '林岚', role: 'protagonist' }]
  useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
  setActiveProjectSessionContext(session)
  useProjectStore.setState({ currentProject: { id: session.projectId, path: session.projectPath, sessionLease: session.leaseId } as never })
  useCharacterStore.setState({ characters: roster as never, load: vi.fn(async () => {}) as never })
  invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === 'character-proposal:list-pending-finalized') return []
    if (channel === 'character-proposal:list-pending-finalized-groups') return groups
    if (channel === 'character-identity:read') {
      return {
        revision: 2,
        aliases: [],
        relationships: [],
        characters: roster.map(item => ({ characterId: item.characterId, fields: { name: item.name, role: item.role }, retired: false, revision: 2, provenance: {} })),
      }
    }
    if (channel === 'character-proposal:resolve-finalized-group') {
      const req = payload as ResolveFinalizedCharacterGroupRequest
      const resolvedKeys = new Set(req.items.map(i => `${i.proposalBatchId}:${i.selectionKey}`))
      groups = groups
        .map(g => ({ ...g, occurrences: g.occurrences.filter(o => !resolvedKeys.has(`${o.proposalBatchId}:${o.selectionKey}`)) }))
        .filter(g => g.occurrences.length > 0)
        .map(g => ({ ...g, firstChapter: g.occurrences[0]!.chapterNumber, lastChapter: g.occurrences.at(-1)!.chapterNumber, chapterCount: g.occurrences.length }))
      return { action: req.action, characterId: req.action === 'map' ? req.characterId : 'new-id', resolvedCount: req.items.length, appliedStates: req.items.length, revision: 3 }
    }
    return []
  })
  Object.defineProperty(window, 'aiNovelAPI', { configurable: true, value: { invoke, on: () => () => {} } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<CharacterSuggestions />))
  await settle()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  setActiveProjectSessionContext(null)
  useLocaleStore.setState(originalLocale, true)
  useProjectStore.setState(originalProject, true)
  useCharacterStore.setState(originalCharacters, true)
})

it('展示按首次出场章排序的聚合卡片，支持新建合并并保留同章其他人物', async () => {
  expect(host.textContent).toContain('2 项待处理的角色建议')
  const rows = [...host.querySelectorAll('.cast-suggestion')]
  expect(rows).toHaveLength(2)
  expect(rows[0]!.textContent).toContain('王掌柜 · 首次出场 第 1 章 · 共 3 章动态证据')
  expect(rows[1]!.textContent).toContain('李捕头 · 首次出场 第 3 章 · 共 1 章动态证据')

  await act(async () => { rows[0]!.querySelector('button')!.click() })
  await settle()

  expect(host.textContent).toContain('轻量档案初稿（可微调）')
  expect(host.textContent).toContain('按章动态证据（共 3 章，按章号升序写入时间线）')
  const bgInput = host.querySelector<HTMLInputElement>('input[aria-label="背景"]')!
  expect(bgInput.value).toBe('南街当铺掌柜')

  const confirmBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
  await act(async () => { confirmBtn.click() })
  await settle()

  const resolvedCalls = calls('character-proposal:resolve-finalized-group') as ResolveFinalizedCharacterGroupRequest[]
  expect(resolvedCalls).toHaveLength(1)
  expect(resolvedCalls[0]).toMatchObject({
    action: 'create',
    expectedRevision: 2,
    fields: {
      name: '王掌柜',
      role: 'supporting',
      gender: '男',
      age: '四十出头',
      appearance: '青布长衫',
      personality: '精明沉稳',
      background: '南街当铺掌柜',
    },
    items: [
      { proposalBatchId: 'cpb:ch1', selectionKey: 'update:0' },
      { proposalBatchId: 'cpb:ch2', selectionKey: 'update:0' },
      { proposalBatchId: 'cpb:ch3', selectionKey: 'update:0' },
    ],
  })
  expect(host.textContent).toContain('1 项待处理的角色建议')
  expect(host.textContent).toContain('李捕头 · 首次出场 第 3 章 · 共 1 章动态证据')
})

it('支持归入已有角色并可选记为别名，以及拆分为逐章处理和忽略', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await settle()

  const mapTab = [...host.querySelectorAll('button')].find(b => b.textContent === '归入已有角色')!
  await act(async () => { mapTab.click() })
  await settle()

  expect(host.textContent).toContain('将「王掌柜」记为该角色别名')
  expect(host.textContent).toContain('仅补充空白项，不覆盖已有设定')

  const splitBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('拆分为逐章处理'))!
  await act(async () => { splitBtn.click() })
  await settle()

  expect(host.querySelectorAll('.cast-group-split-item')).toHaveLength(3)
  const ignoreCh1 = host.querySelector('.cast-group-split-item[data-chapter="1"] button')!
  await act(async () => { ignoreCh1.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await settle()

  const splitCalls = calls('character-proposal:resolve-finalized-group') as ResolveFinalizedCharacterGroupRequest[]
  expect(splitCalls).toHaveLength(1)
  expect(splitCalls[0]).toMatchObject({
    action: 'reject',
    items: [{ proposalBatchId: 'cpb:ch1', selectionKey: 'update:0' }],
  })
  expect(host.textContent).toContain('首次出场 第 2 章 · 共 2 章动态证据')
})

it('在英文与日文界面下渲染对应聚合文案', async () => {
  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    root.render(<CharacterSuggestions key="en" />)
  })
  await settle()
  expect(host.textContent).toContain('王掌柜 · First appears Ch. 1 · 3 chapters of state evidence')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' })
    root.render(<CharacterSuggestions key="ja" />)
  })
  await settle()
  expect(host.textContent).toContain('王掌柜 · 初登場 第1章 · 全3章の状態記録')
})
