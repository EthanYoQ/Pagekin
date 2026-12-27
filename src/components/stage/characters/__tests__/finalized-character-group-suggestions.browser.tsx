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
const openDialog = () => document.querySelector<HTMLElement>('[role="dialog"].cast-group-dialog')
const dialogButton = (matcher: string | RegExp) => [...(openDialog()?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
  .find(btn => typeof matcher === 'string' ? btn.textContent?.trim() === matcher : matcher.test(btn.textContent ?? ''))
const dialogRadio = (value: 'create' | 'map') => openDialog()?.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)

async function waitUntil(assertion: () => void) {
  await vi.waitFor(() => {
    assertion()
  }, { timeout: 2_000, interval: 10 })
}

function setControlValue(control: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  setter.call(control, value)
  control.dispatchEvent(new Event('input', { bubbles: true }))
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
  host.className = 'paper-ink'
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

it('提示条保持单行列表，点「检查」打开 580px 对话框支持折叠档案微调并新建写入', async () => {
  const rows = [...host.querySelectorAll('.cast-suggestion')]
  expect(rows).toHaveLength(2)
  expect(rows[0]!.textContent).toContain('王掌柜 · 首次出场第 1 章 · 3 章有记录')
  expect(rows[1]!.textContent).toContain('李捕头 · 首次出场第 3 章 · 1 章有记录')

  await act(async () => { rows[0]!.querySelector('button')!.click() })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

  const dialog = openDialog()!
  expect(dialog.querySelector('.pi-dialog-close')).toBeNull()
  expect(host.querySelectorAll('.cast-suggestion')).toHaveLength(2)
  expect(dialog.textContent).toContain('处理定稿角色：王掌柜')
  expect(dialog.textContent).toContain('首次出场第 1 章，共 3 章有状态记录')
  expect(dialog.querySelectorAll('input[type="radio"]')).toHaveLength(2)
  expect(dialog.querySelectorAll('.cast-group-chapter-item')).toHaveLength(3)

  const extraDetails = dialog.querySelector<HTMLDetailsElement>('.cast-group-details')!
  expect(extraDetails.open).toBe(false)
  await act(async () => { extraDetails.querySelector('summary')!.click() })
  const bgInput = dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="背景"]')!
  expect(bgInput.value).toBe('南街当铺掌柜')
  await act(async () => { setControlValue(bgInput, '作者微调后的背景') })

  const confirmBtn = dialogButton('新建并写入 3 章')!
  expect(confirmBtn.classList.contains('pi-btn--primary')).toBe(true)
  await act(async () => { confirmBtn.click() })
  await waitUntil(() => expect(host.textContent).toContain('1 项待处理的角色建议'))
  expect(openDialog()).toBeNull()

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
  expect(host.textContent).toContain('李捕头 · 首次出场第 3 章 · 1 章有记录')
})

it('支持归入已有角色、记为别名，且静态补充字段收进折叠区', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

  await act(async () => { dialogRadio('map')!.click() })
  await waitUntil(() => expect(openDialog()!.textContent).toContain('把「王掌柜」记为别名'))
  expect(openDialog()!.textContent).toContain('只补空白项，不覆盖已有设定。')

  const mergeBtn = dialogButton('归入并写入 3 章')!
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

it('支持逐章下拉覆盖（跳过、归入已有角色、单独新建），一次确认按分组顺序提交', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

  const ch1Select = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="第 1 章处理方式"]')!
  const ch2Select = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="第 2 章处理方式"]')!
  expect(ch1Select.value).toBe('follow')

  await act(async () => {
    ch1Select.value = 'skip'
    ch1Select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await act(async () => {
    ch2Select.value = 'map:heroine'
    ch2Select.dispatchEvent(new Event('change', { bubbles: true }))
  })

  const confirmBtn = dialogButton('按所选写入 2 章')!
  expect(confirmBtn.disabled).toBe(false)
  await act(async () => { confirmBtn.click() })
  await waitUntil(() => expect(openDialog()).toBeNull())

  const stepCalls = calls('character-proposal:resolve-finalized-group') as ResolveFinalizedCharacterGroupRequest[]
  expect(stepCalls).toHaveLength(3)
  expect(stepCalls[0]).toMatchObject({
    action: 'create',
    expectedRevision: 2,
    items: [{ proposalBatchId: 'cpb:ch3', selectionKey: 'update:0' }],
  })
  expect(stepCalls[1]).toMatchObject({
    action: 'map',
    expectedRevision: 3,
    characterId: 'heroine',
    items: [{ proposalBatchId: 'cpb:ch2', selectionKey: 'update:0' }],
  })
  expect(stepCalls[2]).toMatchObject({
    action: 'reject',
    expectedRevision: 4,
    items: [{ proposalBatchId: 'cpb:ch1', selectionKey: 'update:0' }],
  })
})

it('逐章覆盖所选归入目标被外部移除后禁用确认按钮，不静默退化', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

  const ch2Select = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="第 2 章处理方式"]')!
  await act(async () => {
    ch2Select.value = 'map:heroine'
    ch2Select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(dialogButton('按所选写入 3 章')!.disabled).toBe(false)

  roster = []
  revision = 3
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => {
    expect(dialogButton('按所选写入 3 章')!.disabled).toBe(true)
  })
  expect(openDialog()!.textContent).toContain('原目标角色已移除，请重新选择')
  expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(0)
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
})

it('在英文与日文界面下渲染对应聚合文案', async () => {
  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    root.render(<CharacterSuggestions key="en" />)
  })
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · First appears Ch. 1 · 3 chapters recorded'))

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' })
    root.render(<CharacterSuggestions key="ja" />)
  })
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 初登場 第1章 · 3章の記録'))
})

it('对话框打开期间后台保存角色推进 rosterRevision 时，原地刷新 identities 与 revision 避免版本冲突，分组已消失时自动关闭', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

  roster = [
    ...roster,
    { characterId: 'mentor', name: '陈师父', role: 'supporting' },
  ]
  revision = 5
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await act(async () => { dialogRadio('map')!.click() })
  await waitUntil(() => expect(openDialog()!.textContent).toContain('陈师父'))

  const targetSelect = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  await act(async () => {
    targetSelect.value = 'mentor'
    targetSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await act(async () => { dialogButton('归入并写入 3 章')!.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))

  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'map',
    characterId: 'mentor',
    expectedRevision: 5,
  })

  await waitUntil(() => expect(host.textContent).toContain('李捕头 · 首次出场第 3 章 · 1 章有记录'))
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

  groups = []
  revision = 6
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterLoads: state.rosterLoads + 1 }))
  })
  await waitUntil(() => expect(openDialog()).toBeNull())
})

it('空名单打开对话框后后台新增首位角色时，切到归入已有角色默认选中该角色且可直接确认提交', async () => {
  roster = []
  revision = 2
  await act(async () => root.render(<CharacterSuggestions key="empty-roster-open" />))
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 首次出场第 1 章 · 3 章有记录'))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())
  expect(dialogRadio('map')!.disabled).toBe(true)

  roster = [{ characterId: 'mentor', name: '陈师父', role: 'supporting' }]
  revision = 3
  await act(async () => {
    useCharacterStore.setState(state => ({ rosterRevision: (state.rosterRevision ?? 0) + 1 }))
  })

  await waitUntil(() => expect(dialogRadio('map')!.disabled).toBe(false))
  await act(async () => { dialogRadio('map')!.click() })

  const targetSelect = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  expect(targetSelect.value).toBe('mentor')
  const mergeBtn = dialogButton('归入并写入 3 章')!
  expect(mergeBtn.disabled).toBe(false)
  await act(async () => { mergeBtn.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'map',
    characterId: 'mentor',
    expectedRevision: 3,
  })
})

it('后台名单刷新在途时阻断确认提交，且遇 CHARACTER_ID_REVISION_CONFLICT 原地刷新版本而不关闭对话框或丢弃草稿', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

  await act(async () => { openDialog()!.querySelector('.cast-group-details summary')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  const appearanceInput = openDialog()!.querySelector<HTMLInputElement>('input[aria-label="外貌"]')!
  await act(async () => { setControlValue(appearanceInput, '手改灰袍') })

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

  expect(dialogButton('新建并写入 3 章')!.disabled).toBe(true)
  await act(async () => { dialogButton('新建并写入 3 章')!.click() })
  expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(0)

  await act(async () => { releaseRefresh?.() })
  await waitUntil(() => expect(dialogButton('新建并写入 3 章')!.disabled).toBe(false))

  await act(async () => { dialogButton('新建并写入 3 章')!.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  await waitUntil(() => expect(openDialog()!.querySelector('[role="alert"]')).not.toBeNull())
  expect(openDialog()!.querySelector<HTMLInputElement>('input[aria-label="外貌"]')!.value).toBe('手改灰袍')

  await act(async () => { dialogButton('新建并写入 3 章')!.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(2))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({ expectedRevision: 6 })
  expect(calls('character-proposal:resolve-finalized-group')[1]).toMatchObject({
    action: 'create',
    expectedRevision: 9,
    fields: expect.objectContaining({ appearance: '手改灰袍' }),
  })
})

it('后台名单刷新失败时保持确认按钮禁用并在对话框内展示错误与重新读取，重试成功后恢复提交最新版本', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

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

  await waitUntil(() => expect(openDialog()!.querySelector('[role="alert"]')).not.toBeNull())
  expect(dialogButton('新建并写入 3 章')!.disabled).toBe(true)
  expect(dialogButton('忽略这个角色')!.disabled).toBe(true)
  expect(dialogButton('以后再说')!.disabled).toBe(false)

  const retryBtn = dialogButton('重新读取')!
  expect(retryBtn.disabled).toBe(false)
  await act(async () => { retryBtn.click() })

  await waitUntil(() => expect(dialogButton('新建并写入 3 章')!.disabled).toBe(false))
  expect(openDialog()!.querySelector('[role="alert"]')).toBeNull()

  await act(async () => { dialogButton('新建并写入 3 章')!.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'create',
    expectedRevision: 7,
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
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 首次出场第 1 章 · 3 章有记录'))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()?.querySelector('select[aria-label="归入目标角色：王掌柜"]')).not.toBeNull())
  expect(openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!.value).toBe('wang-a')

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

  await waitUntil(() => expect(dialogRadio('create')!.checked).toBe(true))
  expect(openDialog()!.textContent).not.toContain('已有匹配角色')

  await act(async () => { dialogButton('以后再说')!.click() })
  await waitUntil(() => expect(openDialog()).toBeNull())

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
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 首次出场第 1 章 · 3 章有记录'))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()?.querySelector('select[aria-label="归入目标角色：王掌柜"]')).not.toBeNull())

  const targetSelect = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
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

  await waitUntil(() => expect(openDialog()!.textContent).not.toContain('已有匹配角色'))
  const preservedSelect = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  expect(preservedSelect.value).toBe('chen-b')

  await act(async () => { dialogButton('归入并写入 3 章')!.click() })
  await waitUntil(() => expect(calls('character-proposal:resolve-finalized-group')).toHaveLength(1))
  expect(calls('character-proposal:resolve-finalized-group')[0]).toMatchObject({
    action: 'map',
    characterId: 'chen-b',
    expectedRevision: 6,
  })
})

it('分组列表与角色快照版本错位时自动重读一致版本，避免旧候选与新确认版本混用', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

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

  await waitUntil(() => expect(openDialog()?.querySelector('select[aria-label="归入目标角色：王掌柜"]')).not.toBeNull())
  const targetSelect = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="归入目标角色：王掌柜"]')!
  expect(targetSelect.value).toBe('wang-rev5')

  await act(async () => { dialogButton('归入并写入 3 章')!.click() })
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
  expect(host.textContent).toContain('王掌柜 · 首次出场第 1 章 · 3 章有记录')
  expect(host.textContent).toContain('第 4 章待确认的人物：赵船夫')
  expect(host.textContent).not.toContain('第 1 章待确认的人物：王掌柜')
})

it('归入模式取消勾选记为别名后，即便全部章节改为显式归入同一目标也保持 addAlias 为 false', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

  await act(async () => { dialogRadio('map')!.click() })
  await waitUntil(() => expect(openDialog()!.querySelector('input[type="checkbox"]')).not.toBeNull())
  const aliasCheck = openDialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  expect(aliasCheck.checked).toBe(true)
  await act(async () => { aliasCheck.closest('label')!.click() })
  expect(aliasCheck.checked).toBe(false)

  for (const ch of [1, 2, 3]) {
    const select = openDialog()!.querySelector<HTMLSelectElement>(`select[aria-label="第 ${ch} 章处理方式"]`)!
    await act(async () => {
      select.value = 'map:heroine'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  await act(async () => { dialogButton('按所选写入 3 章')!.click() })
  await waitUntil(() => expect(openDialog()).toBeNull())

  const resolvedCalls = calls('character-proposal:resolve-finalized-group') as ResolveFinalizedCharacterGroupRequest[]
  expect(resolvedCalls).toHaveLength(1)
  expect(resolvedCalls[0]).toMatchObject({
    action: 'map',
    characterId: 'heroine',
    addAlias: false,
  })
})

it('将第 2 章改为单独新建时，不把第 2 章专属外貌泄漏进第 1、3 章的新建档案，且保留作者手动修改', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

  await act(async () => { openDialog()!.querySelector('.cast-group-details summary')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  expect(openDialog()!.querySelector<HTMLInputElement>('input[aria-label="外貌"]')!.value).toBe('青布长衫')

  const genderInput = openDialog()!.querySelector<HTMLInputElement>('input[aria-label="性别"]')!
  await act(async () => { setControlValue(genderInput, '中年男') })

  const ch2Select = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="第 2 章处理方式"]')!
  await act(async () => {
    ch2Select.value = 'create'
    ch2Select.dispatchEvent(new Event('change', { bubbles: true }))
  })

  expect(openDialog()!.querySelector<HTMLInputElement>('input[aria-label="外貌"]')!.value).toBe('')
  expect(openDialog()!.querySelector<HTMLInputElement>('input[aria-label="性别"]')!.value).toBe('中年男')
  expect(openDialog()!.querySelector<HTMLTextAreaElement>('textarea[aria-label="背景"]')!.value).toBe('南街当铺掌柜')

  await act(async () => { dialogButton('按所选写入 3 章')!.click() })
  await waitUntil(() => expect(openDialog()).toBeNull())

  const resolvedCalls = calls('character-proposal:resolve-finalized-group') as ResolveFinalizedCharacterGroupRequest[]
  expect(resolvedCalls).toHaveLength(2)
  expect(resolvedCalls[0]).toMatchObject({
    action: 'create',
    items: [
      { proposalBatchId: 'cpb:ch1', selectionKey: 'update:0' },
      { proposalBatchId: 'cpb:ch3', selectionKey: 'update:0' },
    ],
    fields: {
      name: '王掌柜',
      role: 'supporting',
      gender: '中年男',
      background: '南街当铺掌柜',
    },
  })
  expect(resolvedCalls[0]!.action === 'create' && resolvedCalls[0]!.fields.appearance).toBeUndefined()
  expect(resolvedCalls[1]).toMatchObject({
    action: 'create',
    items: [{ proposalBatchId: 'cpb:ch2', selectionKey: 'update:0' }],
    fields: { name: '王掌柜', appearance: '青布长衫' },
  })
})

it('名册存在同名角色时，逐章归入下拉显示角色定位与编号后缀以区分，且全部章节设为跳过时主按钮可点并提交拒绝', async () => {
  roster = [
    { characterId: 'id-lin-00000001', name: '林岚', role: 'protagonist' },
    { characterId: 'id-lin-00000002', name: '林岚', role: 'minor' },
  ]
  await act(async () => root.render(<CharacterSuggestions key="same-name-and-all-skip" />))
  await waitUntil(() => expect(host.textContent).toContain('王掌柜 · 首次出场第 1 章 · 3 章有记录'))

  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

  const ch1Select = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="第 1 章处理方式"]')!
  const mapLabels = [...ch1Select.options].filter(opt => opt.value.startsWith('map:')).map(opt => opt.textContent)
  expect(mapLabels).toEqual(['归入：林岚 · 主角 · 00000001', '归入：林岚 · 龙套 · 00000002'])

  for (const ch of [1, 2, 3]) {
    const select = openDialog()!.querySelector<HTMLSelectElement>(`select[aria-label="第 ${ch} 章处理方式"]`)!
    await act(async () => {
      select.value = 'skip'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  const skipAllBtn = dialogButton('跳过全部章节')!
  expect(skipAllBtn.disabled).toBe(false)
  await act(async () => { skipAllBtn.click() })
  await waitUntil(() => expect(openDialog()).toBeNull())

  const resolvedCalls = calls('character-proposal:resolve-finalized-group') as ResolveFinalizedCharacterGroupRequest[]
  expect(resolvedCalls).toHaveLength(1)
  expect(resolvedCalls[0]).toMatchObject({
    action: 'reject',
    items: [
      { proposalBatchId: 'cpb:ch1', selectionKey: 'update:0' },
      { proposalBatchId: 'cpb:ch2', selectionKey: 'update:0' },
      { proposalBatchId: 'cpb:ch3', selectionKey: 'update:0' },
    ],
  })
})

it('同组部分章节提交成功、后续步骤版本冲突刷新时，保留未解决章节的逐章覆盖与跳过选择', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

  const ch2Select = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="第 2 章处理方式"]')!
  const ch3Select = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="第 3 章处理方式"]')!
  await act(async () => {
    ch2Select.value = 'map:heroine'
    ch2Select.dispatchEvent(new Event('change', { bubbles: true }))
    ch3Select.value = 'skip'
    ch3Select.dispatchEvent(new Event('change', { bubbles: true }))
  })

  let resolveCount = 0
  const baseImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (channel: string, payload?: unknown) => {
    if (channel === 'character-proposal:resolve-finalized-group') {
      resolveCount += 1
      if (resolveCount === 2) {
        revision += 1
        throw new Error('CHARACTER_ID_REVISION_CONFLICT')
      }
    }
    return baseImpl(channel, payload)
  })

  await act(async () => { dialogButton('按所选写入 2 章')!.click() })
  await waitUntil(() => expect(openDialog()?.querySelector('[role="alert"]')).not.toBeNull())

  expect(openDialog()!.querySelector('select[aria-label="第 1 章处理方式"]')).toBeNull()
  expect(openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="第 2 章处理方式"]')!.value).toBe('map:heroine')
  expect(openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="第 3 章处理方式"]')!.value).toBe('skip')
})

it('新建模式下逐章覆盖归入已有角色时提供可选别名勾选，取消勾选后提交 addAlias 为 false', async () => {
  await act(async () => { host.querySelector('.cast-suggestion button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await waitUntil(() => expect(openDialog()).not.toBeNull())

  const ch2Select = openDialog()!.querySelector<HTMLSelectElement>('select[aria-label="第 2 章处理方式"]')!
  await act(async () => {
    ch2Select.value = 'map:heroine'
    ch2Select.dispatchEvent(new Event('change', { bubbles: true }))
  })

  const aliasCheckbox = openDialog()!.querySelector<HTMLInputElement>('.cast-group-chapter-alias input[type="checkbox"]')!
  expect(aliasCheckbox).not.toBeNull()
  expect(aliasCheckbox.checked).toBe(true)
  await act(async () => { aliasCheckbox.closest('label')!.click() })
  expect(aliasCheckbox.checked).toBe(false)

  await act(async () => { dialogButton('按所选写入 3 章')!.click() })
  await waitUntil(() => expect(openDialog()).toBeNull())

  const resolvedCalls = calls('character-proposal:resolve-finalized-group') as ResolveFinalizedCharacterGroupRequest[]
  const mapCall = resolvedCalls.find(call => call.action === 'map')
  expect(mapCall).toMatchObject({
    action: 'map',
    characterId: 'heroine',
    addAlias: false,
    items: [{ proposalBatchId: 'cpb:ch2', selectionKey: 'update:0' }],
  })
})
