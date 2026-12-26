import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import type {
  ApproveCharacterProposalRequest,
  CharacterProposalBatch,
  PendingFinalizedCharacterGroup,
  PendingFinalizedCharacterProposalSummary,
  ResolveFinalizedCharacterGroupRequest,
} from '../../../../shared/character-proposal'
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
let summaries: PendingFinalizedCharacterProposalSummary[]
let fallbackBatch: CharacterProposalBatch | null
let failGroupsLoad: boolean
let roster: { characterId: string; name: string; role: string }[]
let revision: number
let invoke: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>>
const originalLocale = useLocaleStore.getState()
const originalProject = useProjectStore.getState()
const originalCharacters = useCharacterStore.getState()

const calls = (channel: string) => invoke.mock.calls.filter(([name]) => name === channel).map(call => call[1])

async function waitUntil(assertion: () => void) {
  await vi.waitFor(() => {
    assertion()
  }, { timeout: 2_000, interval: 10 })
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

beforeEach(async () => {
  groups = makeGroups()
  summaries = []
  fallbackBatch = null
  failGroupsLoad = false
  revision = 2
  roster = [{ characterId: 'heroine', name: '林岚', role: 'protagonist' }]
  useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
  setActiveProjectSessionContext(session)
  useProjectStore.setState({ currentProject: { id: session.projectId, path: session.projectPath, sessionLease: session.leaseId } as never })
  useCharacterStore.setState({ characters: roster as never, load: vi.fn(async () => {}) as never })
  invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === 'character-proposal:list-pending-finalized') return summaries
    if (channel === 'character-proposal:list-pending-finalized-groups') {
      if (failGroupsLoad) throw new Error('GROUP_LOAD_FAILED')
      return groups.map(group => ({
        ...group,
        occurrences: group.occurrences.map(occ => ({ ...occ, revision })),
      }))
    }
    if (channel === 'character-proposal:read-pending-finalized') return fallbackBatch
    if (channel === 'character-identity:read') {
      return {
        revision,
        aliases: [],
        relationships: [],
        characters: roster.map(item => ({ characterId: item.characterId, fields: { name: item.name, role: item.role }, retired: false, revision, provenance: {} })),
      }
    }
    if (channel === 'character-proposal:approve') {
      revision += 1
      return { batch: fallbackBatch, created: [] }
    }
    if (channel === 'character-proposal:resolve-finalized-group') {
      const req = payload as ResolveFinalizedCharacterGroupRequest
      const resolvedKeys = new Set(req.items.map(i => `${i.proposalBatchId}:${i.selectionKey}`))
      if (req.action !== 'reject') revision += 1
      groups = groups
        .map(g => ({ ...g, occurrences: g.occurrences.filter(o => !resolvedKeys.has(`${o.proposalBatchId}:${o.selectionKey}`)) }))
        .filter(g => g.occurrences.length > 0)
        .map(g => ({ ...g, firstChapter: g.occurrences[0]!.chapterNumber, lastChapter: g.occurrences.at(-1)!.chapterNumber, chapterCount: g.occurrences.length }))
      return { action: req.action, characterId: req.action === 'map' ? req.characterId : 'new-id', resolvedCount: req.items.length, appliedStates: req.items.length, revision }
    }
    return []
  })
  Object.defineProperty(window, 'aiNovelAPI', { configurable: true, value: { invoke, on: () => () => {} } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<CharacterSuggestions />))
  await waitUntil(() => expect(host.textContent).toContain('2 项待处理的角色建议'))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  setActiveProjectSessionContext(null)
  useLocaleStore.setState(originalLocale, true)
  useProjectStore.setState(originalProject, true)
  useCharacterStore.setState(originalCharacters, true)
})

it('展示按首次出场章排序的聚合卡片，支持微调档案新建合并并保留同章其他人物', async () => {
  const rows = [...host.querySelectorAll('.cast-suggestion')]
  expect(rows).toHaveLength(2)
  expect(rows[0]!.textContent).toContain('王掌柜 · 首次出场 第 1 章 · 共 3 章动态证据')
  expect(rows[1]!.textContent).toContain('李捕头 · 首次出场 第 3 章 · 共 1 章动态证据')

  await act(async () => { rows[0]!.querySelector('button')!.click() })
  await waitUntil(() => expect(host.textContent).toContain('轻量档案初稿（可微调）'))
  expect(host.textContent).toContain('按章动态证据（共 3 章，按章号升序写入时间线）')

  const bgInput = host.querySelector<HTMLInputElement>('input[aria-label="背景"]')!
  expect(bgInput.value).toBe('南街当铺掌柜')
  await act(async () => { setInputValue(bgInput, '作者微调后的背景') })

  const confirmBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
  await act(async () => { confirmBtn.click() })
  await waitUntil(() => expect(host.textContent).toContain('1 项待处理的角色建议'))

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
      background: '作者微调后的背景',
    },
    items: [
      { proposalBatchId: 'cpb:ch1', selectionKey: 'update:0' },
      { proposalBatchId: 'cpb:ch2', selectionKey: 'update:0' },
      { proposalBatchId: 'cpb:ch3', selectionKey: 'update:0' },
    ],
  })
  expect(host.textContent).toContain('李捕头 · 首次出场 第 3 章 · 共 1 章动态证据')
})

it('支持归入已有角色并确认记为别名', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('归入已有角色'))

  const mapTab = [...host.querySelectorAll('button')].find(b => b.textContent === '归入已有角色')!
  await act(async () => { mapTab.click() })
  await waitUntil(() => expect(host.textContent).toContain('将「王掌柜」记为该角色别名'))
  expect(host.textContent).toContain('仅补充空白项，不覆盖已有设定')

  const mergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('归入并合并 3 章状态'))!
  await act(async () => { mergeBtn.click() })
  await waitUntil(() => expect(host.textContent).toContain('1 项待处理的角色建议'))

  const resolvedCalls = calls('character-proposal:resolve-finalized-group') as ResolveFinalizedCharacterGroupRequest[]
  expect(resolvedCalls).toHaveLength(1)
  expect(resolvedCalls[0]).toMatchObject({
    action: 'map',
    expectedRevision: 2,
    characterId: 'heroine',
    addAlias: true,
    aliasName: '王掌柜',
    fields: {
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
})

it('拆分为逐章处理时单章提交后保持拆分模式并保留其余章节卡选择', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('拆分为逐章处理'))

  const splitBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('拆分为逐章处理'))!
  await act(async () => { splitBtn.click() })
  await waitUntil(() => expect(host.querySelectorAll('.cast-group-split-item')).toHaveLength(3))

  const ch2Card = host.querySelector('.cast-group-split-item[data-chapter="2"]')!
  const ch2Select = ch2Card.querySelector<HTMLSelectElement>('select')!
  await act(async () => {
    ch2Select.value = 'map:heroine'
    ch2Select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await waitUntil(() => expect(ch2Card.querySelector('input[type="checkbox"]')).not.toBeNull())
  const ch2AliasCheck = ch2Card.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  expect(ch2AliasCheck.checked).toBe(true)
  await act(async () => { ch2AliasCheck.click() })
  expect(ch2AliasCheck.checked).toBe(false)

  const ignoreCh1 = host.querySelector('.cast-group-split-item[data-chapter="1"] button')!
  await act(async () => { ignoreCh1.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.querySelectorAll('.cast-group-split-item')).toHaveLength(2))

  expect(host.textContent).toContain('首次出场 第 2 章 · 共 2 章动态证据')
  const preservedCh2Card = host.querySelector('.cast-group-split-item[data-chapter="2"]')!
  expect(preservedCh2Card.querySelector<HTMLSelectElement>('select')!.value).toBe('map:heroine')
  expect(preservedCh2Card.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false)

  const applyCh2Btn = [...preservedCh2Card.querySelectorAll('button')].find(b => b.textContent?.includes('确认本章'))!
  await act(async () => { applyCh2Btn.click() })
  await waitUntil(() => expect(host.querySelectorAll('.cast-group-split-item')).toHaveLength(0))
  expect(host.textContent).toContain('首次出场 第 3 章 · 共 1 章动态证据')
  expect(host.textContent).not.toContain('返回合并视图')

  const splitCalls = calls('character-proposal:resolve-finalized-group') as ResolveFinalizedCharacterGroupRequest[]
  expect(splitCalls).toHaveLength(2)
  expect(splitCalls[0]).toMatchObject({
    action: 'reject',
    items: [{ proposalBatchId: 'cpb:ch1', selectionKey: 'update:0' }],
  })
  expect(splitCalls[1]).toMatchObject({
    action: 'map',
    characterId: 'heroine',
    addAlias: false,
    aliasName: '王掌柜',
    fields: { appearance: '青布长衫' },
    items: [{ proposalBatchId: 'cpb:ch2', selectionKey: 'update:0' }],
  })
})

it('聚合接口失败时显式展示错误并在单批降级面板尊重 itemDecisions 且为不同决策生成独立 operationId', async () => {
  failGroupsLoad = true
  summaries = [{ proposalBatchId: 'cpb:ch3', revision: 2, finalizationId: 'f-3', chapterNumber: 3, characterNames: ['李捕头'] }]
  fallbackBatch = {
    proposalBatchId: 'cpb:ch3',
    revision: 2,
    status: 'pending-approval',
    source: {
      kind: 'finalized-generation',
      handle: { projectId: 'lighthouse', epoch: 'lease-1', rootActionId: 'r', runId: 'run' },
      artifact: { artifactId: 'a', revision: 1, textHash: 'h' },
    },
    itemDecisions: {
      'update:0': { status: 'approved', resolvedCharacterId: 'heroine', resolvedOperationId: 'prev-op' },
    },
    items: [
      {
        selectionKey: 'update:0',
        sourceId: 'f-3:a:update:0',
        fields: { name: '王掌柜' },
        relationships: [],
        resolution: { status: 'resolved', characterId: 'heroine' },
      },
      {
        selectionKey: 'update:1',
        sourceId: 'f-3:a:update:1',
        fields: { name: '李捕头', role: 'minor', background: '县衙捕头' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
    ],
  }

  await act(async () => root.render(<CharacterSuggestions key="fallback-error" />))
  await waitUntil(() => expect(host.querySelector('[role="alert"]')).not.toBeNull())
  expect(host.textContent).toContain('第 3 章待确认的人物：李捕头')

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('（已采用）'))

  const selects = [...host.querySelectorAll<HTMLSelectElement>('select[aria-label^="采用方式："]')]
  expect(selects[0]!.disabled).toBe(true)
  expect(selects[0]!.value).toBe('keep-unresolved')
  expect(selects[1]!.disabled).toBe(false)
  expect(selects[1]!.value).toBe('create')

  const acceptBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '接受这些决策')!
  await act(async () => { acceptBtn.click() })
  await waitUntil(() => expect(calls('character-proposal:approve')).toHaveLength(1))

  const approveReq = calls('character-proposal:approve')[0] as ApproveCharacterProposalRequest
  expect(approveReq.operationId).toMatch(/^finalized-character-adoption:cpb:ch3:.+/u)
  expect(approveReq.selections).toEqual([
    { selectionKey: 'update:0', action: 'keep-unresolved' },
    { selectionKey: 'update:1', action: 'create' },
  ])

  fallbackBatch = {
    ...fallbackBatch!,
    revision: 3,
    itemDecisions: {
      'update:0': { status: 'approved', resolvedCharacterId: 'heroine', resolvedOperationId: 'prev-op' },
    },
  }
  let failOnce = true
  const baseImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (channel: string, payload?: unknown) => {
    if (channel === 'character-proposal:approve' && failOnce) {
      failOnce = false
      throw new Error('TRANSIENT_FAILURE')
    }
    return baseImpl(channel, payload)
  })

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('接受这些决策'))
  const acceptRetryFirst = [...host.querySelectorAll('button')].find(b => b.textContent === '接受这些决策')!
  await act(async () => { acceptRetryFirst.click() })
  await waitUntil(() => expect(calls('character-proposal:approve')).toHaveLength(2))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('接受这些决策'))
  const acceptRetrySecond = [...host.querySelectorAll('button')].find(b => b.textContent === '接受这些决策')!
  await act(async () => { acceptRetrySecond.click() })
  await waitUntil(() => expect(calls('character-proposal:approve')).toHaveLength(3))

  const allApproves = calls('character-proposal:approve') as ApproveCharacterProposalRequest[]
  expect(allApproves[1]!.operationId).not.toBe(allApproves[0]!.operationId)
  expect(allApproves[2]!.operationId).toBe(allApproves[1]!.operationId)
})

it('在英文与日文界面下渲染对应聚合文案', async () => {
  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    root.render(<CharacterSuggestions key="en" />)
  })
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · First appears Ch. 1 · 3 chapters of state evidence'))

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' })
    root.render(<CharacterSuggestions key="ja" />)
  })
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 初登場 第1章 · 全3章の状態記録'))
})

it('拆分模式提交部分章节后重置合并视图表单并在仅剩 1 章时自动退出拆分模式', async () => {
  groups = [
    {
      groupKey: '王掌柜',
      displayName: '王掌柜',
      firstChapter: 3,
      lastChapter: 4,
      chapterCount: 2,
      candidateIds: [],
      mergedProfile: { role: 'supporting', background: '第3章背景' },
      occurrences: [
        {
          proposalBatchId: 'cpb:ch3',
          revision: 2,
          selectionKey: 'update:0',
          finalizationId: 'f-3',
          chapterNumber: 3,
          displayName: '王掌柜',
          fields: { name: '王掌柜', role: 'supporting', background: '第3章背景' },
          currentState: { location: '当铺', recentEvents: '收下铜铃' },
          evidenceText: '王掌柜在当铺收下铜铃。',
          candidateIds: [],
        },
        {
          proposalBatchId: 'cpb:ch4',
          revision: 2,
          selectionKey: 'update:0',
          finalizationId: 'f-4',
          chapterNumber: 4,
          displayName: '王掌柜',
          fields: { name: '王掌柜', appearance: '灰袍' },
          currentState: { location: '北码头', recentEvents: '夜会船东' },
          evidenceText: '王掌柜在北码头夜会船东。',
          candidateIds: [],
        },
      ],
    },
  ]
  const baseImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (channel: string, payload?: unknown) => {
    if (channel === 'character-proposal:resolve-finalized-group') {
      const req = payload as ResolveFinalizedCharacterGroupRequest
      revision += 1
      roster = [...roster, { characterId: 'new-wang', name: '王掌柜', role: 'supporting' }]
      groups = [
        {
          groupKey: '王掌柜',
          displayName: '王掌柜',
          firstChapter: 4,
          lastChapter: 4,
          chapterCount: 1,
          candidateIds: ['new-wang'],
          mergedProfile: { appearance: '灰袍' },
          occurrences: [groups[0]!.occurrences[1]!],
        },
      ]
      return { action: req.action, characterId: 'new-wang', resolvedCount: 1, appliedStates: 1, revision }
    }
    return baseImpl(channel, payload)
  })
  await act(async () => root.render(<CharacterSuggestions key="split-reset" />))
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 首次出场 第 3 章 · 共 2 章动态证据'))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('拆分为逐章处理'))
  const splitBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('拆分为逐章处理'))!
  await act(async () => { splitBtn.click() })
  await waitUntil(() => expect(host.querySelectorAll('.cast-group-split-item')).toHaveLength(2))

  const ch3Card = host.querySelector('.cast-group-split-item[data-chapter="3"]')!
  const applyCh3Btn = [...ch3Card.querySelectorAll('button')].find(b => b.textContent?.includes('确认本章'))!
  await act(async () => { applyCh3Btn.click() })

  await waitUntil(() => expect(host.querySelectorAll('.cast-group-split-item')).toHaveLength(0))
  expect(host.textContent).toContain('首次出场 第 4 章 · 共 1 章动态证据')
  expect(host.textContent).toContain('已有匹配角色：王掌柜')
  const targetSelect = host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  expect(targetSelect.value).toBe('new-wang')
  expect(host.textContent).toContain('灰袍')
  expect(host.textContent).not.toContain('第3章背景')

  const createTab = [...host.querySelectorAll('button')].find(b => b.textContent === '新建独立角色')!
  await act(async () => { createTab.click() })
  expect(host.querySelector<HTMLInputElement>('input[aria-label="外貌"]')!.value).toBe('灰袍')
  expect(host.querySelector<HTMLInputElement>('input[aria-label="背景"]')!.value).toBe('')
})

it('拆分模式所选归入目标被外部移除后禁用确认本章，绝不静默退化为新建角色', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('拆分为逐章处理'))
  const splitBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('拆分为逐章处理'))!
  await act(async () => { splitBtn.click() })
  await waitUntil(() => expect(host.querySelectorAll('.cast-group-split-item')).toHaveLength(3))

  const ch2Card = host.querySelector('.cast-group-split-item[data-chapter="2"]')!
  const ch2Select = ch2Card.querySelector<HTMLSelectElement>('select')!
  await act(async () => {
    ch2Select.value = 'map:heroine'
    ch2Select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const applyCh2Btn = [...ch2Card.querySelectorAll('button')].find(b => b.textContent?.includes('确认本章'))!
  expect(applyCh2Btn.disabled).toBe(false)

  roster = []
  revision = 3
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => {
    const refreshedCard = host.querySelector('.cast-group-split-item[data-chapter="2"]')!
    const refreshedBtn = [...refreshedCard.querySelectorAll('button')].find(b => b.textContent?.includes('确认本章'))!
    expect(refreshedBtn.disabled).toBe(true)
  })
  const refreshedCard = host.querySelector('.cast-group-split-item[data-chapter="2"]')!
  expect(refreshedCard.textContent).toContain('原目标角色已移除，请重新选择')
  expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(0)
})

it('面板打开期间后台保存角色推进 rosterRevision 时，原地刷新 identities 与 revision 避免版本冲突，分组已消失时自动收起', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('轻量档案初稿（可微调）'))

  roster = [
    ...roster,
    { characterId: 'mentor', name: '陈师父', role: 'supporting' },
  ]
  revision = 5
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  const mapTab = [...host.querySelectorAll('button')].find(b => b.textContent === '归入已有角色')!
  await act(async () => { mapTab.click() })
  await waitUntil(() => expect(host.textContent).toContain('陈师父'))

  const targetSelect = host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  await act(async () => {
    targetSelect.value = 'mentor'
    targetSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const mergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('归入并合并 3 章状态'))!
  await act(async () => { mergeBtn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))

  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'map',
    characterId: 'mentor',
    expectedRevision: 5,
  })

  await waitUntil(() => expect(host.textContent).toContain('李捕头 · 首次出场 第 3 章 · 共 1 章动态证据'))
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.querySelector('.cast-group-panel')).not.toBeNull())

  groups = []
  revision = 6
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterLoads: state.rosterLoads + 1 }))
  })
  await waitUntil(() => expect(host.querySelector('.cast-group-panel')).toBeNull())
})

it('空名单打开面板后后台新增首位角色时，切到归入已有角色默认选中该角色且可直接确认提交', async () => {
  roster = []
  revision = 2
  await act(async () => root.render(<CharacterSuggestions key="empty-roster-open" />))
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 首次出场 第 1 章 · 共 3 章动态证据'))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('轻量档案初稿（可微调）'))
  const mapTabInitial = [...host.querySelectorAll('button')].find(b => b.textContent === '归入已有角色')!
  expect(mapTabInitial.disabled).toBe(true)

  roster = [{ characterId: 'mentor', name: '陈师父', role: 'supporting' }]
  revision = 3
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => {
    const mapTab = [...host.querySelectorAll('button')].find(b => b.textContent === '归入已有角色')!
    expect(mapTab.disabled).toBe(false)
  })
  const mapTab = [...host.querySelectorAll('button')].find(b => b.textContent === '归入已有角色')!
  await act(async () => { mapTab.click() })

  const targetSelect = host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  expect(targetSelect.value).toBe('mentor')
  const mergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('归入并合并 3 章状态'))!
  expect(mergeBtn.disabled).toBe(false)
  await act(async () => { mergeBtn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'map',
    characterId: 'mentor',
    expectedRevision: 3,
  })
})

it('面板打开期间新增同名匹配角色且作者未手动切换模式时，自动切至归入模式指向匹配角色避免误建重名', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('轻量档案初稿（可微调）'))

  const appearanceInput = host.querySelector<HTMLInputElement>('input[aria-label="外貌"]')!
  await act(async () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
    descriptor.set!.call(appearanceInput, '灰布长衫')
    appearanceInput.dispatchEvent(new Event('input', { bubbles: true }))
  })

  roster = [...roster, { characterId: 'new-wang', name: '王掌柜', role: 'supporting' }]
  groups = groups.map(group => (
    group.groupKey === '王掌柜'
      ? { ...group, candidateIds: ['new-wang'] }
      : group
  ))
  revision = 4
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => expect(host.querySelector('select[aria-label="归入目标角色：王掌柜"]')).not.toBeNull())
  const targetSelect = host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  expect(targetSelect.value).toBe('new-wang')
  const mergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('归入并合并 3 章状态'))!
  expect(mergeBtn.disabled).toBe(false)
})

it('后台名单刷新在途时阻断确认提交，且遇 CHARACTER_ID_REVISION_CONFLICT 原地刷新版本而不关闭面板或丢弃草稿', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('轻量档案初稿（可微调）'))

  const appearanceInput = host.querySelector<HTMLInputElement>('input[aria-label="外貌"]')!
  await act(async () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
    descriptor.set!.call(appearanceInput, '手改灰袍')
    appearanceInput.dispatchEvent(new Event('input', { bubbles: true }))
  })

  let releaseRefresh: (() => void) | null = null
  const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve })
  let holdNextRead = true
  let conflictOnce = true
  const baseImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (channel: string, payload?: unknown) => {
    if (channel === 'character-identity:read' && holdNextRead) {
      holdNextRead = false
      await refreshGate
    }
    if (channel === 'character-proposal:resolve-finalized-group' && conflictOnce) {
      conflictOnce = false
      revision = 9
      roster = [...roster, { characterId: 'late-comer', name: '赵掌柜', role: 'minor' }]
      throw new Error('CHARACTER_ID_REVISION_CONFLICT')
    }
    return baseImpl(channel, payload)
  })

  revision = 6
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  const confirmDuringRefresh = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
  expect(confirmDuringRefresh.disabled).toBe(true)
  await act(async () => { confirmDuringRefresh.click() })
  expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(0)

  await act(async () => { releaseRefresh?.() })
  await waitUntil(() => {
    const confirmAfterRefresh = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
    expect(confirmAfterRefresh.disabled).toBe(false)
  })

  const confirmFirst = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
  await act(async () => { confirmFirst.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  await waitUntil(() => expect(host.querySelector('[role="alert"]')).not.toBeNull())
  expect(host.querySelector('.cast-group-panel')).not.toBeNull()
  expect(host.querySelector<HTMLInputElement>('input[aria-label="外貌"]')!.value).toBe('手改灰袍')

  const confirmRetry = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
  await act(async () => { confirmRetry.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(2))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({ expectedRevision: 6 })
  expect(calls('character-proposal:resolve-finalized-group')[1]).toMatchObject({
    action: 'create',
    expectedRevision: 9,
    fields: expect.objectContaining({ appearance: '手改灰袍' }),
  })
})

it('默认归入匹配角色 A 时作者手动改选 B，后台刷新把唯一匹配改为 C 绝不静默覆写目标 B', async () => {
  roster = [
    { characterId: 'wang-a', name: '王掌柜', role: 'supporting' },
    { characterId: 'chen-b', name: '陈师父', role: 'supporting' },
  ]
  groups = groups.map(group => (
    group.groupKey === '王掌柜'
      ? { ...group, candidateIds: ['wang-a'] }
      : group
  ))
  revision = 3
  await act(async () => root.render(<CharacterSuggestions key="manual-target-preserve" />))
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 首次出场 第 1 章 · 共 3 章动态证据'))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.querySelector('select[aria-label="归入目标角色：王掌柜"]')).not.toBeNull())

  const targetSelect = host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  expect(targetSelect.value).toBe('wang-a')

  await act(async () => {
    targetSelect.value = 'chen-b'
    targetSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(targetSelect.value).toBe('chen-b')

  roster = [
    { characterId: 'wang-a', name: '王旧名', role: 'supporting' },
    { characterId: 'chen-b', name: '陈师父', role: 'supporting' },
    { characterId: 'wang-c', name: '王掌柜', role: 'supporting' },
  ]
  groups = groups.map(group => (
    group.groupKey === '王掌柜'
      ? { ...group, candidateIds: ['wang-c'] }
      : group
  ))
  revision = 4
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => {
    const options = [...host.querySelectorAll('select[aria-label="归入目标角色：王掌柜"] option')].map(option => option.getAttribute('value'))
    expect(options).toContain('wang-c')
  })

  const preservedSelect = host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  expect(preservedSelect.value).toBe('chen-b')

  const mergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('归入并合并 3 章状态'))!
  await act(async () => { mergeBtn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'map',
    characterId: 'chen-b',
    expectedRevision: 4,
  })
})

it('后台名单刷新失败时保持确认按钮禁用并展示错误，重新读取成功后才恢复并提交最新版本', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('轻量档案初稿（可微调）'))

  let failNextIdentityRead = true
  const baseImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (channel: string, payload?: unknown) => {
    if (channel === 'character-identity:read' && failNextIdentityRead) {
      failNextIdentityRead = false
      throw new Error('ROSTER_REFRESH_FAILED')
    }
    return baseImpl(channel, payload)
  })

  revision = 7
  roster = [...roster, { characterId: 'new-ally', name: '周掌柜', role: 'minor' }]
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => expect(host.querySelector('[role="alert"]')).not.toBeNull())
  const confirmAfterFailure = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
  const ignoreAfterFailure = [...host.querySelectorAll('button')].find(b => b.textContent === '忽略')!
  const laterAfterFailure = [...host.querySelectorAll('button')].find(b => b.textContent === '以后再说')!
  expect(confirmAfterFailure.disabled).toBe(true)
  expect(ignoreAfterFailure.disabled).toBe(true)
  expect(laterAfterFailure.disabled).toBe(false)
  await act(async () => { confirmAfterFailure.click() })
  expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(0)

  const retryBtn = [...host.querySelectorAll<HTMLButtonElement>('[role="alert"] button')].find(b => b.textContent === '重新读取')!
  expect(retryBtn.disabled).toBe(false)
  await act(async () => { retryBtn.click() })

  await waitUntil(() => {
    const confirmRecovered = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
    expect(confirmRecovered.disabled).toBe(false)
  })
  expect(host.querySelector('[role="alert"]')).toBeNull()

  const confirmRecovered = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
  await act(async () => { confirmRecovered.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'create',
    expectedRevision: 7,
  })
})

it('打开分组期间发生名单变更时不会把旧快照错标为最新，自动补刷后再允许提交最新版本', async () => {
  let releaseInitialRead: (() => void) | null = null
  const initialReadGate = new Promise<void>(resolve => { releaseInitialRead = resolve })
  let holdFirstRead = true
  const baseImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (channel: string, payload?: unknown) => {
    if (channel === 'character-identity:read' && holdFirstRead) {
      holdFirstRead = false
      const staleSnapshot = {
        revision: 2,
        aliases: [],
        relationships: [],
        characters: roster.map(item => ({ characterId: item.characterId, fields: { name: item.name, role: item.role }, retired: false, revision: 2, provenance: {} })),
      }
      await initialReadGate
      return staleSnapshot
    }
    return baseImpl(channel, payload)
  })

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

  revision = 8
  roster = [...roster, { characterId: 'late-added', name: '钱掌柜', role: 'minor' }]
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })

  await act(async () => { releaseInitialRead?.() })
  await waitUntil(() => expect(host.textContent).toContain('轻量档案初稿（可微调）'))
  await waitUntil(() => {
    const confirmBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
    expect(confirmBtn.disabled).toBe(false)
  })

  const confirmBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
  await act(async () => { confirmBtn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'create',
    expectedRevision: 8,
  })
})

it('拆分模式忽略单章在途时后台推进 rosterRevision，结束后自动补刷并恢复面板按钮可点', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('拆分为逐章处理'))
  const splitBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('拆分为逐章处理'))!
  await act(async () => { splitBtn.click() })
  await waitUntil(() => expect(host.querySelectorAll('.cast-group-split-item')).toHaveLength(3))

  let releaseReject: (() => void) | null = null
  const rejectGate = new Promise<void>(resolve => { releaseReject = resolve })
  let releasePostRejectRead: (() => void) | null = null
  const postRejectReadGate = new Promise<void>(resolve => { releasePostRejectRead = resolve })
  let holdReject = true
  let holdPostRejectRead = true
  let postRejectReadStarted = false
  const baseImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (channel: string, payload?: unknown) => {
    if (channel === 'character-proposal:resolve-finalized-group' && holdReject) {
      holdReject = false
      await rejectGate
      return baseImpl(channel, payload)
    }
    if (channel === 'character-identity:read' && holdPostRejectRead) {
      holdPostRejectRead = false
      postRejectReadStarted = true
      const staleSnapshot = {
        revision: 2,
        aliases: [],
        relationships: [],
        characters: roster.map(item => ({ characterId: item.characterId, fields: { name: item.name, role: item.role }, retired: false, revision: 2, provenance: {} })),
      }
      await postRejectReadGate
      return staleSnapshot
    }
    return baseImpl(channel, payload)
  })

  const ignoreCh1 = host.querySelector('.cast-group-split-item[data-chapter="1"] button')!
  await act(async () => { ignoreCh1.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))

  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(postRejectReadStarted).toBe(false)

  await act(async () => { releaseReject?.() })
  await waitUntil(() => expect(postRejectReadStarted).toBe(true))

  revision = 6
  roster = [...roster, { characterId: 'late-mentor', name: '孙掌柜', role: 'minor' }]
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })

  await act(async () => { releasePostRejectRead?.() })
  await waitUntil(() => {
    const ch2Card = host.querySelector('.cast-group-split-item[data-chapter="2"]')
    if (!ch2Card) return
    const applyBtn = [...ch2Card.querySelectorAll('button')].find(b => b.textContent?.includes('确认本章'))
    const options = [...ch2Card.querySelectorAll('select option')].map(option => option.getAttribute('value'))
    expect(applyBtn?.disabled).toBe(false)
    expect(options).toContain('map:late-mentor')
  })

  const ch2Card = host.querySelector('.cast-group-split-item[data-chapter="2"]')!
  const ch2Select = ch2Card.querySelector<HTMLSelectElement>('select')!
  await act(async () => {
    ch2Select.value = 'map:late-mentor'
    ch2Select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const applyCh2Btn = [...ch2Card.querySelectorAll('button')].find(b => b.textContent?.includes('确认本章'))!
  await act(async () => { applyCh2Btn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(2))
  expect(calls('character-proposal:resolve-finalized-group')[1]).toMatchObject({
    action: 'map',
    characterId: 'late-mentor',
    expectedRevision: 6,
  })
})

it('较旧的待确认列表请求在较新的 character-identity:read 失败后返回时，不会清除错误提示或隐藏重新读取按钮', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('轻量档案初稿（可微调）'))

  let releaseStaleList: (() => void) | null = null
  const staleListGate = new Promise<void>(resolve => { releaseStaleList = resolve })
  let holdFirstPending = true
  let holdFirstGroups = true
  let staleGroupsRequested = false
  let failNextIdentityRead = true
  const baseImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (channel: string, payload?: unknown) => {
    if (channel === 'character-proposal:list-pending-finalized' && holdFirstPending) {
      holdFirstPending = false
      await staleListGate
      return summaries
    }
    if (channel === 'character-proposal:list-pending-finalized-groups' && holdFirstGroups) {
      holdFirstGroups = false
      staleGroupsRequested = true
      await staleListGate
      return groups
    }
    if (channel === 'character-identity:read' && failNextIdentityRead) {
      failNextIdentityRead = false
      throw new Error('ROSTER_REFRESH_FAILED')
    }
    return baseImpl(channel, payload)
  })

  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })
  await waitUntil(() => expect(staleGroupsRequested).toBe(true))

  revision = 7
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })
  await waitUntil(() => expect(host.querySelector('[role="alert"]')).not.toBeNull())

  await act(async () => { releaseStaleList?.() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })

  expect(host.querySelector('[role="alert"]')).not.toBeNull()
  const retryBtn = [...host.querySelectorAll<HTMLButtonElement>('[role="alert"] button')].find(b => b.textContent === '重新读取')!
  expect(retryBtn).toBeDefined()
  expect(retryBtn.disabled).toBe(false)
  const confirmBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
  expect(confirmBtn.disabled).toBe(true)

  await act(async () => { retryBtn.click() })
  await waitUntil(() => {
    const recoveredBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
    expect(recoveredBtn.disabled).toBe(false)
  })
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

it('分组面板打开期间列表刷新失败时不卸载面板，并在重试后保留手动选择的目标角色与已填草稿', async () => {
  roster = [
    { characterId: 'heroine', name: '林岚', role: 'protagonist' },
    { characterId: 'mentor', name: '陈师父', role: 'supporting' },
  ]
  await act(async () => root.render(<CharacterSuggestions key="preserve-panel-on-list-fail" />))
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 首次出场 第 1 章 · 共 3 章动态证据'))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('轻量档案初稿（可微调）'))

  const appearanceInput = host.querySelector<HTMLInputElement>('input[aria-label="外貌"]')!
  await act(async () => { setInputValue(appearanceInput, '手改青衫') })

  const mapTab = [...host.querySelectorAll('button')].find(b => b.textContent === '归入已有角色')!
  await act(async () => { mapTab.click() })
  const targetSelect = host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  await act(async () => {
    targetSelect.value = 'mentor'
    targetSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(targetSelect.value).toBe('mentor')

  failGroupsLoad = true
  revision = 5
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => expect(host.querySelector('[role="alert"]')).not.toBeNull())
  expect(host.querySelector('.cast-group-panel')).not.toBeNull()
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!.value).toBe('mentor')
  const disabledMergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('归入并合并 3 章状态'))!
  expect(disabledMergeBtn.disabled).toBe(true)

  const retryBtn = [...host.querySelectorAll<HTMLButtonElement>('[role="alert"] button')].find(b => b.textContent === '重新读取')!
  expect(retryBtn.disabled).toBe(false)

  failGroupsLoad = false
  await act(async () => { retryBtn.click() })
  await waitUntil(() => {
    const recoveredMergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('归入并合并 3 章状态'))!
    expect(recoveredMergeBtn.disabled).toBe(false)
  })
  expect(host.querySelector('[role="alert"]')).toBeNull()
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!.value).toBe('mentor')

  const createTab = [...host.querySelectorAll('button')].find(b => b.textContent === '新建角色并合并')!
  await act(async () => { createTab.click() })
  expect(host.querySelector<HTMLInputElement>('input[aria-label="外貌"]')!.value).toBe('手改青衫')

  const mapTabAgain = [...host.querySelectorAll('button')].find(b => b.textContent === '归入已有角色')!
  await act(async () => { mapTabAgain.click() })
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!.value).toBe('mentor')
  const mergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('归入并合并 3 章状态'))!
  await act(async () => { mergeBtn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'map',
    characterId: 'mentor',
    expectedRevision: 5,
  })
})

it('未手动改选时唯一匹配从 A 变为 C 会自动同步目标为 C，手动改选 B 后再变为 D 则保持 B', async () => {
  roster = [
    { characterId: 'wang-a', name: '王掌柜甲', role: 'supporting' },
    { characterId: 'chen-b', name: '陈师父', role: 'supporting' },
  ]
  groups = groups.map(group => (
    group.groupKey === '王掌柜'
      ? { ...group, candidateIds: ['wang-a'] }
      : group
  ))
  revision = 3
  await act(async () => root.render(<CharacterSuggestions key="auto-match-update" />))
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 首次出场 第 1 章 · 共 3 章动态证据'))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.querySelector('select[aria-label="归入目标角色：王掌柜"]')).not.toBeNull())
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!.value).toBe('wang-a')
  expect(host.textContent).toContain('已有匹配角色：王掌柜甲')

  roster = [
    { characterId: 'wang-a', name: '王旧名', role: 'supporting' },
    { characterId: 'chen-b', name: '陈师父', role: 'supporting' },
    { characterId: 'wang-c', name: '王掌柜丙', role: 'supporting' },
  ]
  groups = groups.map(group => (
    group.groupKey === '王掌柜'
      ? { ...group, candidateIds: ['wang-c'] }
      : group
  ))
  revision = 4
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => {
    expect(host.textContent).toContain('已有匹配角色：王掌柜丙')
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!.value).toBe('wang-c')
  })

  const targetSelect = host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  await act(async () => {
    targetSelect.value = 'chen-b'
    targetSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(targetSelect.value).toBe('chen-b')

  roster = [
    ...roster,
    { characterId: 'wang-d', name: '王掌柜丁', role: 'supporting' },
  ]
  groups = groups.map(group => (
    group.groupKey === '王掌柜'
      ? { ...group, candidateIds: ['wang-d'] }
      : group
  ))
  revision = 5
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => expect(host.textContent).toContain('已有匹配角色：王掌柜丁'))
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!.value).toBe('chen-b')

  const mergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('归入并合并 3 章状态'))!
  await act(async () => { mergeBtn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'map',
    characterId: 'chen-b',
    expectedRevision: 5,
  })
})

it('后台 refreshOpenGroup 在途期间父组件重渲染不会取消刷新或让面板永久卡在禁用态', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('轻量档案初稿（可微调）'))

  let releaseRefresh: (() => void) | null = null
  const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve })
  let holdNextIdentityRead = true
  let identityReadStarted = false
  const baseImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (channel: string, payload?: unknown) => {
    if (channel === 'character-identity:read' && holdNextIdentityRead) {
      holdNextIdentityRead = false
      identityReadStarted = true
      await refreshGate
    }
    return baseImpl(channel, payload)
  })

  revision = 6
  roster = [...roster, { characterId: 'rerender-ally', name: '吴掌柜', role: 'minor' }]
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })
  await waitUntil(() => expect(identityReadStarted).toBe(true))

  await act(async () => {
    useProjectStore.setState({ currentProject: { id: session.projectId, path: session.projectPath, sessionLease: session.leaseId } as never })
    root.render(<CharacterSuggestions />)
  })

  const confirmInFlight = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
  expect(confirmInFlight.disabled).toBe(true)

  await act(async () => { releaseRefresh?.() })
  await waitUntil(() => {
    const confirmReady = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
    expect(confirmReady.disabled).toBe(false)
  })
  expect(host.querySelector('[role="alert"]')).toBeNull()

  const confirmReady = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建并合并 3 章状态'))!
  await act(async () => { confirmReady.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'create',
    expectedRevision: 6,
  })
})

it('名单变更后的后台列表刷新尚在途时点击检查，会拉取最新 candidateIds 后再打开面板', async () => {
  let releaseBackgroundList: (() => void) | null = null
  const backgroundListGate = new Promise<void>(resolve => { releaseBackgroundList = resolve })
  let holdFirstGroupsRead = true
  let backgroundListStarted = false
  const baseImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (channel: string, payload?: unknown) => {
    if (channel === 'character-proposal:list-pending-finalized-groups' && holdFirstGroupsRead) {
      holdFirstGroupsRead = false
      backgroundListStarted = true
      await backgroundListGate
      return groups
    }
    return baseImpl(channel, payload)
  })

  roster = [...roster, { characterId: 'wang-fresh', name: '王掌柜', role: 'supporting' }]
  groups = groups.map(group => (
    group.groupKey === '王掌柜'
      ? { ...group, candidateIds: ['wang-fresh'] }
      : group
  ))
  revision = 5
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })
  await waitUntil(() => expect(backgroundListStarted).toBe(true))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.querySelector('select[aria-label="归入目标角色：王掌柜"]')).not.toBeNull())
  expect(host.textContent).toContain('已有匹配角色：王掌柜')
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!.value).toBe('wang-fresh')

  await act(async () => { releaseBackgroundList?.() })

  const mergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('归入并合并 3 章状态'))!
  await act(async () => { mergeBtn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'map',
    characterId: 'wang-fresh',
    expectedRevision: 5,
  })
})

it('未手动改选时唯一匹配消失会自动回退为新建模式，手动改选过则保持归入模式', async () => {
  roster = [
    { characterId: 'wang-a', name: '王掌柜', role: 'supporting' },
    { characterId: 'chen-b', name: '陈师父', role: 'supporting' },
  ]
  groups = groups.map(group => (
    group.groupKey === '王掌柜'
      ? { ...group, candidateIds: ['wang-a'] }
      : group
  ))
  revision = 3
  await act(async () => root.render(<CharacterSuggestions key="vanished-match-auto" />))
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 首次出场 第 1 章 · 共 3 章动态证据'))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.querySelector('select[aria-label="归入目标角色：王掌柜"]')).not.toBeNull())
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!.value).toBe('wang-a')

  roster = [
    { characterId: 'wang-a', name: '王旧名', role: 'supporting' },
    { characterId: 'chen-b', name: '陈师父', role: 'supporting' },
  ]
  groups = groups.map(group => (
    group.groupKey === '王掌柜'
      ? { ...group, candidateIds: [] }
      : group
  ))
  revision = 4
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => expect(host.textContent).toContain('轻量档案初稿（可微调）'))
  expect(host.textContent).not.toContain('已有匹配角色')

  roster = [
    { characterId: 'wang-a', name: '王掌柜', role: 'supporting' },
    { characterId: 'chen-b', name: '陈师父', role: 'supporting' },
  ]
  groups = groups.map(group => (
    group.groupKey === '王掌柜'
      ? { ...group, candidateIds: ['wang-a'] }
      : group
  ))
  revision = 5
  await act(async () => root.render(<CharacterSuggestions key="vanished-match-manual" />))
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 首次出场 第 1 章 · 共 3 章动态证据'))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.querySelector('select[aria-label="归入目标角色：王掌柜"]')).not.toBeNull())

  const targetSelect = host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  await act(async () => {
    targetSelect.value = 'chen-b'
    targetSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(targetSelect.value).toBe('chen-b')

  roster = [
    { characterId: 'wang-a', name: '王旧名', role: 'supporting' },
    { characterId: 'chen-b', name: '陈师父', role: 'supporting' },
  ]
  groups = groups.map(group => (
    group.groupKey === '王掌柜'
      ? { ...group, candidateIds: [] }
      : group
  ))
  revision = 6
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => expect(host.textContent).not.toContain('已有匹配角色'))
  const preservedSelect = host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  expect(preservedSelect).not.toBeNull()
  expect(preservedSelect.value).toBe('chen-b')

  const mergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('归入并合并 3 章状态'))!
  await act(async () => { mergeBtn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'map',
    characterId: 'chen-b',
    expectedRevision: 6,
  })
})

it('拆分模式中第 1 章新建同名角色后，未手动修改的其余章节卡自动切为归入新角色，手动改选的卡保持原目标', async () => {
  const baseImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (channel: string, payload?: unknown) => {
    if (channel === 'character-proposal:resolve-finalized-group') {
      const req = payload as ResolveFinalizedCharacterGroupRequest
      const resolvedKeys = new Set(req.items.map(i => `${i.proposalBatchId}:${i.selectionKey}`))
      if (req.action === 'create') {
        revision += 1
        roster = [...roster, { characterId: 'new-wang', name: req.fields.name, role: req.fields.role ?? 'supporting' }]
        groups = groups
          .map(g => ({
            ...g,
            candidateIds: g.groupKey === '王掌柜' ? ['new-wang'] : g.candidateIds,
            occurrences: g.occurrences
              .filter(o => !resolvedKeys.has(`${o.proposalBatchId}:${o.selectionKey}`))
              .map(o => (g.groupKey === '王掌柜' ? { ...o, candidateIds: ['new-wang'], revision } : o)),
          }))
          .filter(g => g.occurrences.length > 0)
          .map(g => ({ ...g, firstChapter: g.occurrences[0]!.chapterNumber, lastChapter: g.occurrences.at(-1)!.chapterNumber, chapterCount: g.occurrences.length }))
        return { action: req.action, characterId: 'new-wang', resolvedCount: req.items.length, appliedStates: req.items.length, revision }
      }
    }
    return baseImpl(channel, payload)
  })

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('拆分为逐章处理'))
  const splitBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('拆分为逐章处理'))!
  await act(async () => { splitBtn.click() })
  await waitUntil(() => expect(host.querySelectorAll('.cast-group-split-item')).toHaveLength(3))

  const ch3Card = host.querySelector('.cast-group-split-item[data-chapter="3"]')!
  const ch3Select = ch3Card.querySelector<HTMLSelectElement>('select')!
  await act(async () => {
    ch3Select.value = 'map:heroine'
    ch3Select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(ch3Select.value).toBe('map:heroine')

  const ch1Card = host.querySelector('.cast-group-split-item[data-chapter="1"]')!
  const applyCh1Btn = [...ch1Card.querySelectorAll('button')].find(b => b.textContent?.includes('确认本章'))!
  await act(async () => { applyCh1Btn.click() })

  await waitUntil(() => expect(host.querySelectorAll('.cast-group-split-item')).toHaveLength(2))
  const ch2Select = host.querySelector<HTMLSelectElement>('.cast-group-split-item[data-chapter="2"] select')!
  const preservedCh3Select = host.querySelector<HTMLSelectElement>('.cast-group-split-item[data-chapter="3"] select')!
  expect(ch2Select.value).toBe('map:new-wang')
  expect(preservedCh3Select.value).toBe('map:heroine')

  const applyCh2Btn = [...host.querySelectorAll<HTMLButtonElement>('.cast-group-split-item[data-chapter="2"] button')].find(b => b.textContent?.includes('确认本章'))!
  await act(async () => { applyCh2Btn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(2))
  expect(calls('character-proposal:resolve-finalized-group')[1]).toMatchObject({
    action: 'map',
    characterId: 'new-wang',
    expectedRevision: 3,
    items: [{ proposalBatchId: 'cpb:ch2', selectionKey: 'update:0' }],
  })
})

it('分组列表与角色快照版本错位时自动重读一致版本，避免旧候选与新确认版本混用', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('轻量档案初稿（可微调）'))

  let skewOnce = true
  const baseImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (channel: string, payload?: unknown) => {
    if (channel === 'character-proposal:list-pending-finalized-groups' && skewOnce) {
      skewOnce = false
      const staleGroups = groups.map(group => ({
        ...group,
        occurrences: group.occurrences.map(occ => ({ ...occ, revision: 4 })),
      }))
      revision = 5
      roster = [...roster, { characterId: 'wang-rev5', name: '王掌柜', role: 'supporting' }]
      groups = groups.map(group => (
        group.groupKey === '王掌柜'
          ? {
              ...group,
              candidateIds: ['wang-rev5'],
              occurrences: group.occurrences.map(occ => ({ ...occ, candidateIds: ['wang-rev5'], revision: 5 })),
            }
          : group
      ))
      return staleGroups
    }
    return baseImpl(channel, payload)
  })

  revision = 4
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => expect(host.querySelector('select[aria-label="归入目标角色：王掌柜"]')).not.toBeNull())
  const targetSelect = host.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  expect(targetSelect.value).toBe('wang-rev5')

  const mergeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('归入并合并 3 章状态'))!
  await act(async () => { mergeBtn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'map',
    characterId: 'wang-rev5',
    expectedRevision: 5,
  })
})

it('聚合列表后续刷新失败时保留已缓存分组且不隐藏未被缓存覆盖的新定稿批次', async () => {
  failGroupsLoad = true
  summaries = [
    { proposalBatchId: 'cpb:ch1', revision: 2, finalizationId: 'f-1', chapterNumber: 1, characterNames: ['王掌柜'] },
    { proposalBatchId: 'cpb:ch4', revision: 2, finalizationId: 'f-4', chapterNumber: 4, characterNames: ['赵船夫'] },
  ]
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => expect(host.querySelector('[role="alert"]')).not.toBeNull())
  expect(host.textContent).toContain('王掌柜 · 首次出场 第 1 章 · 共 3 章动态证据')
  expect(host.textContent).toContain('第 4 章待确认的人物：赵船夫')
  expect(host.textContent).not.toContain('第 1 章待确认的人物：王掌柜')
})

it('拆分模式取消勾选记为别名后，默认动作在归入与新建之间自动切换再恢复仍保留取消状态', async () => {
  roster = [{ characterId: 'wang-a', name: '老王', role: 'supporting' }]
  const setWangCandidateIds = (candidateIds: string[]) => {
    groups = groups.map(group => (
      group.groupKey === '王掌柜'
        ? {
            ...group,
            candidateIds,
            occurrences: group.occurrences.map(occ => ({ ...occ, candidateIds })),
          }
        : group
    ))
  }
  setWangCandidateIds(['wang-a'])
  revision = 3
  await act(async () => root.render(<CharacterSuggestions key="split-preserve-alias-pref" />))
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 首次出场 第 1 章 · 共 3 章动态证据'))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(host.textContent).toContain('拆分为逐章处理'))
  const splitBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('拆分为逐章处理'))!
  await act(async () => { splitBtn.click() })
  await waitUntil(() => expect(host.querySelectorAll('.cast-group-split-item')).toHaveLength(3))

  const ch2Card = host.querySelector('.cast-group-split-item[data-chapter="2"]')!
  expect(ch2Card.querySelector<HTMLSelectElement>('select')!.value).toBe('map:wang-a')
  const aliasCheck = ch2Card.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  expect(aliasCheck.checked).toBe(true)
  await act(async () => { aliasCheck.click() })
  expect(aliasCheck.checked).toBe(false)

  setWangCandidateIds([])
  revision = 4
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })
  await waitUntil(() => {
    const refreshedCard = host.querySelector('.cast-group-split-item[data-chapter="2"]')!
    expect(refreshedCard.querySelector<HTMLSelectElement>('select')!.value).toBe('create')
    expect(refreshedCard.querySelector('input[type="checkbox"]')).toBeNull()
  })

  setWangCandidateIds(['wang-a'])
  revision = 5
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })
  await waitUntil(() => {
    const refreshedCard = host.querySelector('.cast-group-split-item[data-chapter="2"]')!
    expect(refreshedCard.querySelector<HTMLSelectElement>('select')!.value).toBe('map:wang-a')
    expect(refreshedCard.querySelector('input[type="checkbox"]')).not.toBeNull()
  })

  const restoredCard = host.querySelector('.cast-group-split-item[data-chapter="2"]')!
  expect(restoredCard.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false)

  const applyCh2Btn = [...restoredCard.querySelectorAll('button')].find(b => b.textContent?.includes('确认本章'))!
  await act(async () => { applyCh2Btn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'map',
    characterId: 'wang-a',
    addAlias: false,
    aliasName: '王掌柜',
    expectedRevision: 5,
    items: [{ proposalBatchId: 'cpb:ch2', selectionKey: 'update:0' }],
  })
})
