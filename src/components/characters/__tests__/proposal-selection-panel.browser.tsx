/* eslint-disable react-refresh/only-export-components */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import type { CharacterProposalBatch } from '../../../shared/character-proposal'
import { adoptedRelationships, createCharacterProposalChoices, type CharacterProposalChoices } from '../../../services/character-proposal-choices'
import { useLocaleStore } from '../../../stores/locale-store'
import { CharacterProposalSelectionPanel } from '../CharacterProposalSelectionPanel'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const architectureBatch: CharacterProposalBatch = {
  proposalBatchId: 'cpb:architecture', revision: 2, status: 'pending-approval',
  source: { kind: 'generation', inputKind: 'architecture', handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run' }, artifacts: [{ artifactId: 'a', revision: 1, textHash: 'h' }] },
  items: [{ selectionKey: 'shen', sourceId: 'run:shen', fields: { name: '沈砚', role: 'supporting', background: '旧港的船医。' },
    relationships: [{ targetName: '林岚', relation: '旧识' }], resolution: { status: 'unresolved', candidateIds: [] } }],
}

let root: Root
let host: HTMLDivElement
let latest: CharacterProposalChoices
const identities = [{ characterId: 'heroine', name: '林岚', role: 'protagonist' }]
const originalLocale = useLocaleStore.getState()

function materialBatch(background: string): CharacterProposalBatch {
  return {
    ...architectureBatch,
    source: { kind: 'generation', inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run' }, artifacts: [] },
    items: ['旧港', background].map((place, index) => ({
      selectionKey: `slot-${index}`, sourceId: `1:${index + 1}`, fields: { name: '周岚', role: 'supporting', background: place },
      relationships: [{ targetName: '林岚', relation: '朋友' }], resolution: { status: 'unresolved', candidateIds: [] },
    })),
  }
}

function MaterialHost({ batch }: { batch: CharacterProposalBatch }) {
  const [choices, setChoices] = useState(latest)
  return <CharacterProposalSelectionPanel batch={batch} choices={choices} onChange={next => { latest = next; setChoices(next) }} />
}

async function renderMaterial(
  batch: CharacterProposalBatch,
  customIdentities: CharacterProposalChoices['identities'] = identities,
) {
  latest = createCharacterProposalChoices(batch, customIdentities)
  await act(async () => root.render(<MaterialHost batch={batch} />))
}

it('同份资料跨片完全相同建议合并，可以改回两张独立角色卡', async () => {
  await renderMaterial(materialBatch('旧港'))
  const group = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚"]')
  expect(group?.value).toBe('merge')
  expect(latest.selections).toEqual([{ selectionKey: 'slot-0', action: 'create' }])
  expect(latest.relationships).toHaveLength(1)
  await act(async () => {
    group!.value = 'separate'
    group!.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(latest.selections.map(item => item.action)).toEqual(['create', 'create'])
  expect(latest.relationships).toHaveLength(2)
})

it('同名资料有差异时先展示来源，作者确认合并后能核对两片背景并选择已有角色', async () => {
  await renderMaterial(materialBatch('新港'))
  const group = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚"]')
  expect(group?.value).toBe('')
  expect(host.textContent).toContain('旧港')
  expect(host.textContent).toContain('新港')
  await act(async () => {
    group!.value = 'merge'
    group!.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(host.querySelector<HTMLInputElement>('input[aria-label="编辑候选背景：slot-0"]')?.value).toBe('旧港；新港')
  const target = host.querySelector<HTMLSelectElement>('select[aria-label^="采用方式"]')!
  await act(async () => {
    target.value = 'map:heroine'
    target.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(latest.selections).toEqual([{ selectionKey: 'slot-0', action: 'map', characterId: 'heroine' }])
  expect(latest.relationships).toHaveLength(0)
})

it('一段有两位同名角色，另一段再出现同名时归入同一分组并在对比区标明同段序号', async () => {
  const batch = materialBatch('新港')
  batch.items.splice(1, 0, {
    ...batch.items[0],
    selectionKey: 'slot-0b',
    fields: { name: '周岚', role: 'antagonist', background: '旧港密探' },
  })
  await renderMaterial(batch)
  const group = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚"]')
  expect(group).not.toBeNull()
  expect(group?.value).toBe('')
  expect(host.querySelector('summary')?.textContent).toBe('核对各条候选')
  const entries = [...host.querySelectorAll('details[open] > div')].map(node => node.textContent)
  expect(entries).toHaveLength(3)
  expect(entries[0]).toContain('第 1 段 · 第 1 条 · 配角')
  expect(entries[1]).toContain('第 1 段 · 第 2 条 · 反派')
  expect(entries[2]).toContain('第 2 段 · 配角')
  expect(entries[2]).not.toContain('第 2 段 · 第 1 条')

  await changeMaterialMode('merge')
  expect(host.textContent).toContain('已合并各条候选内容。定位沿用第一条，可在下方编辑')
  expect(host.textContent).not.toContain('已合并各段内容')
  expect(host.querySelector<HTMLInputElement>('input[aria-label="编辑候选背景：slot-0"]')?.value).toBe('旧港；旧港密探；新港')
  expect(latest.selections).toEqual([{ selectionKey: 'slot-0', action: 'create' }])

  await changeMaterialMode('separate')
  expect(host.querySelectorAll('select[aria-label^="采用方式"]')).toHaveLength(3)
  expect(latest.selections.map(item => item.action)).toEqual(['create', 'create', 'create'])
})

it('单分片内返回两条同名候选时归入分组，三语展示同段序号、自然合并提示与分别保留区分', async () => {
  const singleChunkBatch: CharacterProposalBatch = {
    ...architectureBatch,
    proposalBatchId: 'cpb:single-chunk-same-name',
    source: {
      kind: 'generation',
      inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run' },
      artifacts: [],
    },
    items: [
      {
        selectionKey: '1:1:character:1',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'protagonist', background: '旧港测绘师' },
        relationships: [{ targetName: '周岚', relation: '镜像' }, { targetName: '林岚', relation: '搭档' }],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:1:character:2',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '北堤守夜人', notes: '持有旧钥匙' },
        relationships: [{ targetName: '林岚', relation: '搭档' }],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        ...architectureBatch.items[0],
        selectionKey: '1:1:character:3',
        sourceId: '1:1',
        relationships: [{ targetName: '周岚', relation: '旧识' }],
      },
    ],
  }

  await renderMaterial(singleChunkBatch)
  const group = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚"]')
  expect(group).not.toBeNull()
  expect(group?.value).toBe('')
  const entries = [...host.querySelectorAll('details[open] > div')].map(node => node.textContent)
  expect(entries).toHaveLength(2)
  expect(entries[0]).toContain('第 1 段 · 第 1 条 · 主角')
  expect(entries[0]).toContain('旧港测绘师')
  expect(entries[1]).toContain('第 1 段 · 第 2 条 · 配角')
  expect(entries[1]).toContain('北堤守夜人')
  expect(entries[1]).toContain('持有旧钥匙')

  await changeMaterialMode('merge')
  expect(host.textContent).toContain('已合并各条候选内容。定位沿用第一条，可在下方编辑')
  expect(host.querySelector<HTMLInputElement>('input[aria-label="编辑候选背景：1:1:character:1"]')?.value).toBe('旧港测绘师；北堤守夜人')
  const selfRelation = [...host.querySelectorAll('label')].find(label => label.textContent?.includes('周岚 → 周岚：镜像'))?.querySelector('input')
  expect(selfRelation?.disabled).toBe(true)
  expect(selfRelation?.checked).toBe(false)
  const incomingRelation = [...host.querySelectorAll('label')].find(label => label.textContent?.includes('沈砚 → 周岚：旧识'))?.querySelector('input')
  expect(incomingRelation?.disabled).toBe(false)
  expect(incomingRelation?.checked).toBe(true)

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    root.render(<CharacterProposalSelectionPanel batch={singleChunkBatch} choices={latest} onChange={next => { latest = next }} />)
  })
  expect(host.textContent).toContain('Compare candidates')
  expect(host.textContent).toContain('Passage 1 · #1')
  expect(host.textContent).toContain('Passage 1 · #2')
  expect(host.textContent).toContain('Details combined. The role comes from the first candidate. Edit it below.')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' })
    root.render(<CharacterProposalSelectionPanel batch={singleChunkBatch} choices={latest} onChange={next => { latest = next }} />)
  })
  expect(host.textContent).toContain('各候補の内容を確認')
  expect(host.textContent).toContain('第1部分・1件目')
  expect(host.textContent).toContain('第1部分・2件目')
  expect(host.textContent).toContain('各候補の内容をまとめました。最初の役割を使います。下で編集できます')

  await act(async () => {
    useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
    root.render(<MaterialHost batch={singleChunkBatch} />)
  })
  await changeMaterialMode('separate')
  expect(host.querySelectorAll('select[aria-label^="采用方式"]')).toHaveLength(3)
  expect(host.textContent).toContain('第 1 段 · 第 1 条 · 旧港测绘师')
  expect(host.textContent).toContain('第 1 段 · 第 2 条 · 北堤守夜人')
  const incomingSeparate = [...host.querySelectorAll('label')].find(label => label.textContent?.includes('沈砚 → 周岚：旧识'))?.querySelector('input')
  expect(incomingSeparate?.disabled).toBe(true)
  expect(incomingSeparate?.checked).toBe(false)
})

it('单分片内返回两条完全相同且无匹配的同名候选时默认建议合并', async () => {
  const singleIdentical: CharacterProposalBatch = {
    ...architectureBatch,
    proposalBatchId: 'cpb:single-chunk-identical',
    source: {
      kind: 'generation',
      inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run' },
      artifacts: [],
    },
    items: [0, 1].map(index => ({
      selectionKey: `1:1:character:${index + 1}`,
      sourceId: '1:1',
      fields: { name: '周岚', role: 'supporting', background: '旧港' },
      relationships: [{ targetName: '林岚', relation: '朋友' }],
      resolution: { status: 'unresolved', candidateIds: [] },
    })),
  }
  await renderMaterial(singleIdentical)
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚"]')?.value).toBe('merge')
  expect(latest.selections).toEqual([{ selectionKey: '1:1:character:1', action: 'create' }])
})

it('纯跨分片同名候选仍保持简洁段号与跨段合并提示', async () => {
  await mergeMaterial(materialBatch('新港'))
  expect(host.querySelector('summary')?.textContent).toBe('核对各段资料')
  expect(host.textContent).toContain('已合并各段内容。定位沿用第一段，可在下方编辑')
  const crossEntries = [...host.querySelectorAll('details > div')].map(node => node.textContent)
  expect(crossEntries[0]).toContain('第 1 段 · 配角')
  expect(crossEntries[0]).not.toContain('第 1 条')
  expect(crossEntries[1]).toContain('第 2 段 · 配角')
})

it('多份资料同时包含同名候选时，在三语对比区、分别保留/合并卡片与出边关系中保留来源文档标识', async () => {
  const multiDocBatch: CharacterProposalBatch = {
    ...architectureBatch,
    proposalBatchId: 'cpb:multi-doc-same-name',
    source: {
      kind: 'generation',
      inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run' },
      artifacts: [],
    },
    items: [
      {
        selectionKey: '1:1:character:1',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'protagonist', background: '旧港测绘师' },
        relationships: [{ targetName: '林岚', relation: '搭档' }],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:1:character:2',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '2:1:character:1',
        sourceId: '2:1',
        fields: { name: '周岚', role: 'antagonist', background: '雾灯守夜人' },
        relationships: [{ targetName: '林岚', relation: '线人' }],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '2:1:character:2',
        sourceId: '2:1',
        fields: { name: '周岚', role: 'minor' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:1:character:3',
        sourceId: '1:1',
        fields: { name: '陈九', role: 'supporting', background: '当铺掌柜' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:1:character:4',
        sourceId: '1:1',
        fields: { name: '陈九', role: 'antagonist', background: '码头暗桩' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
    ],
  }

  await renderMaterial(multiDocBatch)
  const doc1Select = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚 · 资料 1"]')
  const doc2Select = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚 · 资料 2"]')
  const chenSelect = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：陈九"]')
  expect(doc1Select).not.toBeNull()
  expect(doc2Select).not.toBeNull()
  expect(chenSelect).not.toBeNull()
  expect(host.textContent).toContain('资料 1 中有 2 条“周岚”的记录')
  expect(host.textContent).toContain('资料 2 中有 2 条“周岚”的记录')
  expect(host.textContent).toContain('同一份资料中有 2 条“陈九”的记录')
  const detailGroups = [...host.querySelectorAll('details[open]')].map(node => node.textContent ?? '')
  expect(detailGroups[0]).toContain('资料 1 · 第 1 段 · 第 1 条 · 主角')
  expect(detailGroups[0]).toContain('资料 1 · 第 1 段 · 第 2 条 · 配角')
  expect(detailGroups[1]).toContain('资料 2 · 第 1 段 · 第 1 条 · 反派')
  expect(detailGroups[1]).toContain('资料 2 · 第 1 段 · 第 2 条 · 龙套')
  expect(detailGroups[2]).toContain('第 1 段 · 第 1 条 · 配角')
  expect(detailGroups[2]).not.toContain('资料 1')

  await act(async () => {
    doc1Select!.value = 'separate'
    doc1Select!.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await act(async () => {
    doc2Select!.value = 'separate'
    doc2Select!.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const subtitles = [...host.querySelectorAll('span.block.text-xs')].map(node => node.textContent)
  expect(subtitles).toContain('资料 1 · 第 1 段 · 第 1 条 · 旧港测绘师')
  expect(subtitles).toContain('资料 1 · 第 1 段 · 第 2 条')
  expect(subtitles).toContain('资料 2 · 第 1 段 · 第 1 条 · 雾灯守夜人')
  expect(subtitles).toContain('资料 2 · 第 1 段 · 第 2 条')
  const relationTexts = [...host.querySelectorAll('label')].map(node => node.textContent)
  expect(relationTexts).toContain('周岚 → 林岚：搭档 · 资料 1 · 第 1 段 · 第 1 条')
  expect(relationTexts).toContain('周岚 → 林岚：线人 · 资料 2 · 第 1 段 · 第 1 条')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    root.render(<CharacterProposalSelectionPanel batch={multiDocBatch} choices={latest} onChange={next => { latest = next }} />)
  })
  expect(host.querySelector('select[aria-label="Same name: 周岚 · Document 1"]')).not.toBeNull()
  expect(host.querySelector('select[aria-label="Same name: 周岚 · Document 2"]')).not.toBeNull()
  expect(host.textContent).toContain('2 candidates named “周岚” in document 1')
  expect(host.textContent).toContain('Document 1 · Passage 1 · #1 · 旧港测绘师')
  expect(host.textContent).toContain('Document 2 · Passage 1 · #2')
  expect(host.textContent).toContain('周岚 → 林岚：搭档 · Document 1 · Passage 1 · #1')
  expect(host.textContent).toContain('周岚 → 林岚：线人 · Document 2 · Passage 1 · #1')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' })
    root.render(<CharacterProposalSelectionPanel batch={multiDocBatch} choices={latest} onChange={next => { latest = next }} />)
  })
  expect(host.querySelector('select[aria-label="同名の人物：周岚・資料1"]')).not.toBeNull()
  expect(host.textContent).toContain('資料1に「周岚」の候補が2件あります')
  expect(host.textContent).toContain('資料1・第1部分・1件目 · 旧港测绘师')
  expect(host.textContent).toContain('資料2・第1部分・2件目')
  expect(host.textContent).toContain('周岚 → 林岚：搭档 · 資料1・第1部分・1件目')

  await act(async () => {
    useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
    root.render(<MaterialHost batch={multiDocBatch} />)
  })
  await act(async () => {
    const first = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚 · 资料 1"]')!
    first.value = 'merge'
    first.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await act(async () => {
    const second = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚 · 资料 2"]')!
    second.value = 'merge'
    second.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const mergedSubtitles = [...host.querySelectorAll('span.block.text-xs')].map(node => node.textContent)
  expect(mergedSubtitles).toContain('资料 1 · 旧港测绘师')
  expect(mergedSubtitles).toContain('资料 2 · 雾灯守夜人')
  const mergedRelations = [...host.querySelectorAll('label')].map(node => node.textContent)
  expect(mergedRelations).toContain('周岚 → 林岚：搭档 · 资料 1')
  expect(mergedRelations).toContain('周岚 → 林岚：线人 · 资料 2')
})

it('一份资料含同名分组且另一份资料含单条同名候选时，两侧卡片与关系均标明来源文档', async () => {
  const mixedDocBatch: CharacterProposalBatch = {
    ...architectureBatch,
    proposalBatchId: 'cpb:multi-doc-group-and-single',
    source: {
      kind: 'generation',
      inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run' },
      artifacts: [],
    },
    items: [
      {
        selectionKey: '1:1:character:1',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'protagonist', background: '旧港测绘师' },
        relationships: [{ targetName: '林岚', relation: '搭档' }],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:1:character:2',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '北堤守夜人' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '2:1:character:1',
        sourceId: '2:1',
        fields: { name: '周岚', role: 'minor' },
        relationships: [{ targetName: '林岚', relation: '师徒' }],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
    ],
  }

  await renderMaterial(mixedDocBatch)
  expect(host.querySelector('select[aria-label="同名角色：周岚 · 资料 1"]')).not.toBeNull()
  expect(host.textContent).toContain('资料 1 · 第 1 段 · 第 1 条 · 主角')
  const subtitles = [...host.querySelectorAll('span.block.text-xs')].map(node => node.textContent)
  expect(subtitles).toContain('资料 2 · 第 1 段')
  const relationTexts = [...host.querySelectorAll('label')].map(node => node.textContent)
  expect(relationTexts).toContain('周岚 → 林岚：师徒 · 资料 2 · 第 1 段')
})

it.each(['approved', 'cancelled'] as const)('历史提案 %s 可查阅每段原始候选，不要求重新选择', async status => {
  await renderMaterial({ ...materialBatch('新港'), status })
  expect(host.querySelector('select[aria-label^="同名角色"]')).toBeNull()
  expect(host.querySelectorAll('select[aria-label^="采用方式"]:disabled')).toHaveLength(2)
})

async function mergeMaterial(batch: CharacterProposalBatch) {
  await renderMaterial(batch)
  const group = host.querySelector<HTMLSelectElement>('select[aria-label^="同名角色"]')!
  await act(async () => {
    group.value = 'merge'
    group.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

it('合并后保留第二段命中的已有角色和其他人指向合并角色的关系', async () => {
  const batch = materialBatch('新港')
  batch.items[1].resolution = { status: 'resolved', characterId: 'heroine' }
  batch.items.push({ ...architectureBatch.items[0], sourceId: '1:2', relationships: [{ targetName: '周岚', relation: '旧识' }] })
  await mergeMaterial(batch)
  expect(latest.selections[0]).toEqual({ selectionKey: 'slot-0', action: 'map', characterId: 'heroine' })
  expect(latest.relationships).toEqual([{ sourceSelectionKey: 'shen', targetSelectionKey: 'slot-0', relation: '旧识' }])
})

it('合并后多个匹配留给作者核对，不直接映射到首段角色', async () => {
  const batch = materialBatch('新港')
  batch.items[0].resolution = { status: 'resolved', characterId: 'other' }
  batch.items[1].resolution = { status: 'unresolved', candidateIds: ['heroine'] }
  await mergeMaterial(batch)
  expect(latest.selections[0].action).toBe('keep-unresolved')
  expect(host.textContent).toContain('已有匹配角色：林岚')
})

it('合并后新可用的入向关系默认勾选，不改变作者取消的无关关系', async () => {
  const batch = materialBatch('新港')
  batch.items.push({ ...architectureBatch.items[0], sourceId: '1:1', relationships: [
    { targetName: '周岚', relation: '友人' }, { targetName: '林岚', relation: '旧识' },
  ] })
  await renderMaterial(batch)
  await act(async () => relationBox().click())
  const group = host.querySelector<HTMLSelectElement>('select[aria-label^="同名角色"]')!
  await act(async () => {
    group.value = 'merge'
    group.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(latest.relationships.filter(edge => edge.sourceSelectionKey === 'shen')).toEqual([
    { sourceSelectionKey: 'shen', targetSelectionKey: 'slot-0', relation: '友人' },
  ])
})

async function changeMaterialMode(mode: 'merge' | 'separate') {
  const group = host.querySelector<HTMLSelectElement>('select[aria-label^="同名角色"]')!
  await act(async () => {
    group.value = mode
    group.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

it('入向关系被明确取消后，反复分开合并不会重新采用，作者可以再次勾选', async () => {
  const batch = materialBatch('新港')
  batch.items.push({ ...architectureBatch.items[0], sourceId: '1:2', relationships: [{ targetName: '周岚', relation: '旧识' }] })
  await mergeMaterial(batch)
  const box = () => [...host.querySelectorAll('label')].find(label => label.textContent?.includes('沈砚 → 周岚：旧识'))!.querySelector('input')!
  const incoming = () => adoptedRelationships(batch, latest).filter(edge => edge.sourceSelectionKey === 'shen')
  expect(box().checked).toBe(true)
  await act(async () => box().click())
  for (let i = 0; i < 2; i++) {
    await changeMaterialMode('separate')
    expect(incoming()).toEqual([])
    await changeMaterialMode('merge')
    expect(box().checked).toBe(false)
    expect(incoming()).toEqual([])
  }
  await act(async () => box().click())
  await changeMaterialMode('separate')
  await changeMaterialMode('merge')
  expect(box().checked).toBe(true)
  expect(incoming()).toEqual([{ sourceSelectionKey: 'shen', targetSelectionKey: 'slot-0', relation: '旧识' }])
})

it('合并后取消只来自第二段的关系，分开时仍保持取消', async () => {
  const batch = materialBatch('新港')
  batch.items[0].relationships = []
  await mergeMaterial(batch)
  const box = () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  await act(async () => box().click())
  await changeMaterialMode('separate')
  expect(box().checked).toBe(false)
  expect(adoptedRelationships(batch, latest)).toEqual([])
  await act(async () => box().click())
  await changeMaterialMode('merge')
  expect(box().checked).toBe(true)
})

it('取消的合并关系覆盖各段原始记录，再次分开后只采用作者勾回的那一条', async () => {
  const batch = materialBatch('旧港')
  await renderMaterial(batch)
  const boxes = () => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
  await act(async () => boxes()[0].click())
  await changeMaterialMode('separate')
  expect(boxes().map(box => box.checked)).toEqual([false, false])
  await act(async () => boxes()[1].click())
  await changeMaterialMode('merge')
  expect(boxes()[0].checked).toBe(false)
  await changeMaterialMode('separate')
  expect(boxes().map(box => box.checked)).toEqual([false, true])
  expect(adoptedRelationships(batch, latest)).toEqual([{ sourceSelectionKey: 'slot-1', targetCharacterId: 'heroine', relation: '朋友' }])
})

it('同名决定之前按段显示原有角色和候选匹配', async () => {
  const batch = materialBatch('旧港')
  batch.items[0].resolution = { status: 'resolved', characterId: 'heroine' }
  batch.items[1].resolution = { status: 'ambiguous', candidateIds: ['heroine', 'other'] }
  latest = createCharacterProposalChoices(batch, [...identities, { characterId: 'other', name: '小岚' }])
  await act(async () => root.render(<MaterialHost batch={batch} />))
  const passages = host.querySelectorAll('details[open] > div')
  expect(passages).toHaveLength(2)
  expect(passages[0].textContent).toContain('已对应角色：林岚')
  expect(passages[0].textContent).not.toContain('小岚')
  expect(passages[1].textContent).toContain('可能对应：林岚、小岚')
  expect(host.querySelector('select[aria-label^="采用方式"]')).toBeNull()
})

it('首段姓名或关系对象带首尾空白时，默认合并后仍能解析入向与出向关系', async () => {
  const batch = materialBatch('旧港')
  batch.items[0].fields = { ...batch.items[0].fields, name: '周岚 ' }
  batch.items[0].relationships = [{ targetName: '林岚 ', relation: '朋友' }]
  batch.items.push({ ...architectureBatch.items[0], sourceId: '1:2', relationships: [{ targetName: '周岚', relation: '旧识' }] })
  await renderMaterial(batch)
  const group = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚"]')
  expect(group?.value).toBe('merge')
  expect(adoptedRelationships(batch, latest)).toEqual([
    { sourceSelectionKey: 'slot-0', targetCharacterId: 'heroine', relation: '朋友' },
    { sourceSelectionKey: 'shen', targetSelectionKey: 'slot-0', relation: '旧识' },
  ])
  await changeMaterialMode('separate')
  expect(adoptedRelationships(batch, latest).filter(edge => edge.sourceSelectionKey === 'shen')).toEqual([])
})

it('在合并与分开之间往返切换时，分别保留各模式下的采用方式和字段编辑草稿', async () => {
  await mergeMaterial(materialBatch('新港'))
  const mergedInput = () => host.querySelector<HTMLInputElement>('input[aria-label="编辑候选背景：slot-0"]')!
  const mergedSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="采用方式：周岚 · slot-0"]')!
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(mergedInput(), '合并精修背景')
    mergedInput().dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    mergedSelect().value = 'map:heroine'
    mergedSelect().dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(latest.edits).toEqual([{ selectionKey: 'slot-0', fields: { background: '合并精修背景' } }])
  expect(latest.selections).toEqual([{ selectionKey: 'slot-0', action: 'map', characterId: 'heroine' }])

  await changeMaterialMode('separate')
  expect(latest.selections.map(item => item.action)).toEqual(['create', 'create'])
  expect(latest.edits).toEqual([])
  const secondInput = () => host.querySelector<HTMLInputElement>('input[aria-label="编辑候选背景：slot-1"]')!
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(secondInput(), '第二段独立背景')
    secondInput().dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(latest.edits).toEqual([{ selectionKey: 'slot-1', fields: { background: '第二段独立背景' } }])

  await changeMaterialMode('merge')
  expect(latest.selections).toEqual([{ selectionKey: 'slot-0', action: 'map', characterId: 'heroine' }])
  expect(latest.edits).toEqual([{ selectionKey: 'slot-0', fields: { background: '合并精修背景' } }])
  expect(mergedInput().value).toBe('合并精修背景')

  await changeMaterialMode('separate')
  expect(latest.selections.map(item => item.action)).toEqual(['create', 'create'])
  expect(latest.edits).toEqual([{ selectionKey: 'slot-1', fields: { background: '第二段独立背景' } }])
  expect(secondInput().value).toBe('第二段独立背景')
})

it('分别保留时先将第二段再将第一段关联到同一角色，往返切换后保持选择先后顺序', async () => {
  await renderMaterial(materialBatch('新港'))
  await changeMaterialMode('separate')
  const selectFor = (key: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="采用方式：周岚 · ${key}"]`)!
  await act(async () => {
    selectFor('slot-1').value = 'map:heroine'
    selectFor('slot-1').dispatchEvent(new Event('change', { bubbles: true }))
  })
  await act(async () => {
    selectFor('slot-0').value = 'map:heroine'
    selectFor('slot-0').dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(latest.selections).toEqual([
    { selectionKey: 'slot-1', action: 'map', characterId: 'heroine' },
    { selectionKey: 'slot-0', action: 'map', characterId: 'heroine' },
  ])
  await changeMaterialMode('merge')
  await changeMaterialMode('separate')
  expect(latest.selections).toEqual([
    { selectionKey: 'slot-1', action: 'map', characterId: 'heroine' },
    { selectionKey: 'slot-0', action: 'map', characterId: 'heroine' },
  ])
})

function Host() {
  const [choices, setChoices] = useState(() => createCharacterProposalChoices(architectureBatch, identities))
  return <CharacterProposalSelectionPanel batch={architectureBatch}
    choices={choices} onChange={next => { latest = next; setChoices(next) }} />
}

const relationBox = () => [...host.querySelectorAll('label')].find(label => label.textContent?.includes('沈砚 → 林岚：旧识'))!.querySelector('input')!

beforeEach(async () => {
  latest = createCharacterProposalChoices(architectureBatch, identities)
  useLocaleStore.setState({ locale: 'zh-CN' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<Host />))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  useLocaleStore.setState(originalLocale, true)
})

it('运行侧页的架构提议同样能采用指向已有角色的关系，带上目标角色', async () => {
  expect(relationBox().disabled).toBe(false)
  expect(relationBox().checked).toBe(true)
  expect(latest.relationships).toEqual([{ sourceSelectionKey: 'shen', targetCharacterId: 'heroine', relation: '旧识' }])
  await act(async () => { relationBox().click() })
  expect(latest.relationships).toEqual([])
})

it('源角色改成暂不采用时，指向已有角色的关系一并去掉', async () => {
  const select = host.querySelector('select')!
  await act(async () => {
    select.value = 'keep-unresolved'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(latest.relationships).toEqual([])
  expect(relationBox().disabled).toBe(true)
})

it('架构提议有 40 位候选时，每位都有采用方式，指向下一位的关系都能采用', async () => {
  const items = Array.from({ length: 40 }, (_, index) => ({ selectionKey: `slot-${index}`, sourceId: `run:slot-${index}`,
    fields: { name: `人物${index + 1}`, role: index === 0 ? 'protagonist' as const : 'supporting' as const, background: `第 ${index + 1} 位的来历。` },
    relationships: [{ targetSelectionKey: `slot-${(index + 1) % 40}`, relation: '牵连' }], resolution: { status: 'unresolved' as const, candidateIds: [] } }))
  const batch: CharacterProposalBatch = { ...architectureBatch, proposalBatchId: 'cpb:forty', items }
  await act(async () => root.render(<CharacterProposalSelectionPanel batch={batch}
    choices={createCharacterProposalChoices(batch, [])} onChange={() => {}} />))
  expect(host.querySelectorAll('select')).toHaveLength(40)
  expect(host.querySelector('[aria-label="采用方式：人物40 · slot-39"]')).not.toBeNull()
  const relations = [...host.querySelectorAll('label')].filter(label => label.textContent?.includes('：牵连'))
  expect(relations).toHaveLength(40)
  expect(relations.every(label => label.querySelector('input')!.disabled === false)).toBe(true)
  expect(relations.some(label => label.textContent === '人物40 → 人物1：牵连')).toBe(true)
})

it('日文界面下规划资料提议保留规范角色值并展示一致的日文标签与编辑无障碍名', async () => {
  const planningBatch: CharacterProposalBatch = {
    ...architectureBatch,
    proposalBatchId: 'cpb:planning',
    source: {
      kind: 'generation',
      inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run' },
      artifacts: [{ artifactId: 'a', revision: 1, textHash: 'h' }],
    },
    items: [
      {
        selectionKey: 'cand-1',
        sourceId: 'material:1',
        fields: { name: '林舟', role: 'protagonist', background: '旧港の調査員。' },
        relationships: [{ targetName: '沈硯', relation: '協力者' }],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: 'cand-2',
        sourceId: 'material:1',
        fields: { name: '黒幕', role: 'antagonist' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: 'cand-3',
        sourceId: 'material:1',
        fields: { name: '通行人', role: 'minor' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
    ],
  }
  const jaIdentities = [{ characterId: 'heroine', name: '林嵐', role: 'supporting' }]
  await act(async () => {
    useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: 'en-US' })
    root.render(<CharacterProposalSelectionPanel batch={planningBatch}
      choices={createCharacterProposalChoices(planningBatch, jaIdentities)} onChange={() => {}} />)
  })

  expect(host.querySelector('section[aria-label="キャラクター候補の採用方法を一括で選択"]')).not.toBeNull()
  expect(host.textContent).toContain('林舟 · 主人公')
  expect(host.textContent).toContain('黒幕 · 敵対者')
  expect(host.textContent).toContain('通行人 · 端役')
  expect(host.textContent).toContain('林嵐 · 脇役')
  expect(host.textContent).toContain('（相手が未確定のため、関係は保留）')

  const roleSelect = host.querySelector<HTMLSelectElement>('select[aria-label="候補の役割を編集：cand-1"]')!
  expect(roleSelect).not.toBeNull()
  expect([...roleSelect.options].map(option => [option.value, option.textContent])).toEqual([
    ['protagonist', '主人公'],
    ['antagonist', '敵対者'],
    ['supporting', '脇役'],
    ['minor', '端役'],
  ])
  expect(host.querySelector('input[aria-label="候補の名前を編集：cand-1"]')).not.toBeNull()
})

it('定稿提议默认暂不采用并展示来源章号、状态摘要与过滤占位符的导入状态', async () => {
  const finalizedBatch: CharacterProposalBatch = {
    proposalBatchId: 'cpb:finalized-state',
    revision: 5,
    status: 'pending-approval',
    source: {
      kind: 'finalized-generation',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run' },
      artifact: { artifactId: 'a', revision: 1, textHash: 'h' },
    },
    items: [{
      selectionKey: 'update:0',
      sourceId: 'import-abc:artifact-1:update:0',
      fields: { name: '林岚' },
      relationships: [],
      rawValue: {
        selectionKey: 'update:0',
        displayName: '林岚',
        originalText: '林岚',
        candidateIds: ['heroine'],
        currentState: { location: '灯塔顶层', recentEvents: '点燃雾灯' },
        evidence: { start: 0, end: 11, text: '林岚在灯塔顶层点燃雾灯' },
        rawValue: {},
        reason: 'name-only',
      },
      resolution: { status: 'unresolved', candidateIds: ['heroine'] },
    }],
  }
  await act(async () => {
    root.render(<CharacterProposalSelectionPanel batch={finalizedBatch}
      choices={createCharacterProposalChoices(finalizedBatch, identities)}
      sourceChapter={3} onChange={() => {}} />)
  })

  const select = host.querySelector<HTMLSelectElement>('select[aria-label="采用方式：林岚 · update:0"]')!
  expect(select.value).toBe('keep-unresolved')
  expect(host.textContent).toContain('第 3 章')
  expect(host.textContent).toContain('位置：灯塔顶层')
  expect(host.textContent).toContain('近期事件：点燃雾灯')
  expect(host.textContent).not.toContain('import-abc:artifact-1')

  const importBatch: CharacterProposalBatch = {
    proposalBatchId: 'cpb:import-state',
    revision: 6,
    status: 'pending-approval',
    source: { kind: 'import', operationId: 'import-op' },
    items: [{
      selectionKey: 'import:0',
      sourceId: 'import-op:0',
      fields: { name: '沈砚', role: 'supporting', background: '旧港船医' },
      relationships: [],
      rawValue: {
        name: '沈砚',
        currentState: {
          location: '旧港诊所',
          powerLevel: '（待确认）',
          physicalState: '疲惫',
          mentalState: '(unknown)',
          keyItems: '',
          recentEvents: '',
          updatedAtChapter: 999,
        },
      },
      resolution: { status: 'unresolved', candidateIds: [] },
    }],
  }
  await act(async () => {
    root.render(<CharacterProposalSelectionPanel batch={importBatch}
      choices={createCharacterProposalChoices(importBatch, identities)}
      onChange={() => {}} />)
  })
  expect(host.textContent).toContain('位置：旧港诊所')
  expect(host.textContent).toContain('身体状态：疲惫')
  expect(host.textContent).not.toContain('（待确认）')
  expect(host.textContent).not.toContain('(unknown)')
  expect(host.textContent).not.toContain('第 999 章')
})

it('导入角色提议在三种界面语言下同时展示别名与当前状态，无别名时不渲染别名区', async () => {
  const importBatch: CharacterProposalBatch = {
    proposalBatchId: 'cpb:import-aliases',
    revision: 8,
    status: 'pending-approval',
    source: { kind: 'import', operationId: 'import-op-aliases' },
    items: [
      {
        selectionKey: 'import:0',
        sourceId: 'import-op-aliases:0',
        fields: { name: '陈九', role: 'supporting', background: '旧港当铺掌柜' },
        relationships: [],
        rawValue: {
          name: '陈九',
          aliases: ['陈九爷', '老陈', '陈九'],
          currentState: {
            location: '旧港当铺',
            powerLevel: '（待确认）',
            physicalState: '右肩带伤',
            mentalState: '警觉',
            keyItems: '青铜账簿',
            recentEvents: '与林岚秘密接头',
            updatedAtChapter: 0,
          },
        },
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: 'import:1',
        sourceId: 'import-op-aliases:1',
        fields: { name: '林岚', role: 'protagonist', background: '旧港调查员' },
        relationships: [],
        rawValue: { name: '林岚' },
        resolution: { status: 'unresolved', candidateIds: ['heroine'] },
      },
    ],
  }

  await act(async () => {
    useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
    root.render(<CharacterProposalSelectionPanel batch={importBatch}
      choices={createCharacterProposalChoices(importBatch, identities)} onChange={() => {}} />)
  })
  const cards = [...host.querySelectorAll('div.block.space-y-2')]
  expect(cards).toHaveLength(2)
  const [chenCard, linCard] = cards
  expect(chenCard!.textContent).toContain('别名：')
  expect(chenCard!.textContent).toContain('陈九爷')
  expect(chenCard!.textContent).toContain('老陈')
  const aliasPills = [...chenCard!.querySelectorAll('[data-alias-chip]')].map(node => node.textContent)
  expect(aliasPills).toEqual(['陈九爷', '老陈'])
  expect(chenCard!.textContent).toContain('位置：旧港当铺')
  expect(chenCard!.textContent).toContain('关键物品：青铜账簿')
  expect(linCard!.textContent).not.toContain('别名：')
  expect(linCard!.textContent).toContain('已有匹配角色：林岚')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    root.render(<CharacterProposalSelectionPanel batch={importBatch}
      choices={createCharacterProposalChoices(importBatch, identities)} onChange={() => {}} />)
  })
  const enCards = [...host.querySelectorAll('div.block.space-y-2')]
  expect(enCards[0]!.textContent).toContain('Aliases: ')
  expect(enCards[0]!.textContent).toContain('Location: 旧港当铺')
  expect(enCards[1]!.textContent).not.toContain('Aliases: ')
  expect(enCards[1]!.textContent).toContain('Existing match: 林岚')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' })
    root.render(<CharacterProposalSelectionPanel batch={importBatch}
      choices={createCharacterProposalChoices(importBatch, identities)} onChange={() => {}} />)
  })
  const jaCards = [...host.querySelectorAll('div.block.space-y-2')]
  expect(jaCards[0]!.textContent).toContain('別名：')
  expect(jaCards[0]!.textContent).toContain('現在地：旧港当铺')
  expect(jaCards[1]!.textContent).not.toContain('別名：')
  expect(jaCards[1]!.textContent).toContain('既存の候補：林岚')
})

function multiMixedMaterialBatch(): CharacterProposalBatch {
  return {
    ...architectureBatch,
    proposalBatchId: 'cpb:multi-mixed-1637',
    source: {
      kind: 'generation',
      inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run' },
      artifacts: [],
    },
    items: [
      {
        selectionKey: '1:1:character:1',
        sourceId: '1:1',
        fields: { name: '林岚', role: 'protagonist', background: '旧港调查员' },
        relationships: [{ targetName: '周岚', relation: '搭档' }],
        resolution: { status: 'resolved', characterId: 'heroine' },
      },
      {
        selectionKey: '1:2:character:1',
        sourceId: '1:2',
        fields: { name: '林岚', role: 'protagonist', background: '灯塔夜访者', notes: '随身怀表' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: ['heroine'] },
      },
      {
        selectionKey: '1:1:character:2',
        sourceId: '1:1',
        fields: { name: '陈九', role: 'supporting', background: '当铺掌柜' },
        relationships: [{ targetName: '顾安', relation: '线人' }],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:1:character:3',
        sourceId: '1:1',
        fields: { name: '陈九', role: 'antagonist', background: '码头暗桩' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:1:character:4',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '旧港测绘师' },
        relationships: [{ targetName: '林岚', relation: '旧识' }],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:1:character:5',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '北堤守夜人', notes: '握有钥匙' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:1:character:6',
        sourceId: '1:1',
        fields: { name: '许青', role: 'supporting', background: '档案管理员' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:2:character:2',
        sourceId: '1:2',
        fields: { name: '许青', role: 'supporting', background: '档案管理员', notes: '熟记潮汐表' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:1:character:7',
        sourceId: '1:1',
        fields: { name: '陆远', role: 'supporting', background: '船坞学徒' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:2:character:3',
        sourceId: '1:2',
        fields: { name: '陆远', role: 'supporting', background: '船坞学徒', appearance: '灰布工装' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:1:character:8',
        sourceId: '1:1',
        fields: { name: '顾安', role: 'minor', background: '邮局书记员' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
      {
        selectionKey: '1:2:character:4',
        sourceId: '1:2',
        fields: { name: '顾安', role: 'minor', background: '邮局书记员' },
        relationships: [],
        resolution: { status: 'unresolved', candidateIds: [] },
      },
    ],
  }
}

it('多组跨分片与同分片同名角色提供快捷批量处理，展示已有匹配与字段差异线索，且不覆盖已手工调整与取消的关系', async () => {
  const batch = multiMixedMaterialBatch()
  await renderMaterial(batch)

  const toolbar = host.querySelector('[role="region"][aria-label="同名角色批量处理"]')
  expect(toolbar).not.toBeNull()
  expect(toolbar!.textContent).toContain('同名角色共 6 组')
  expect(toolbar!.textContent).toContain('待决定 5 组')
  expect(toolbar!.textContent).toContain('1 组匹配已有角色')
  expect(toolbar!.textContent).toContain('5 组有内容差异')
  expect(toolbar!.querySelectorAll('.pi-btn--primary')).toHaveLength(0)

  expect(host.textContent).toContain('匹配已有角色：林岚')
  expect(host.textContent).toContain('存在字段差异：角色定位、背景')
  expect(host.textContent).toContain('内容一致，已建议合并')

  const chenSelect = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：陈九"]')!
  await act(async () => {
    chenSelect.value = 'separate'
    chenSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const chenEditInput = host.querySelector<HTMLInputElement>('input[aria-label="编辑候选背景：1:1:character:2"]')!
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(chenEditInput, '精修当铺掌柜')
    chenEditInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const chenRelationBox = [...host.querySelectorAll('label')]
    .find(label => label.textContent?.includes('陈九 → 顾安：线人'))!
    .querySelector<HTMLInputElement>('input[type="checkbox"]')!
  expect(chenRelationBox.checked).toBe(true)
  await act(async () => {
    chenRelationBox.click()
  })
  expect(chenRelationBox.checked).toBe(false)

  const mergeRemainingBtn = [...toolbar!.querySelectorAll('button')].find(btn => btn.textContent === '其余全部合并')!
  expect(mergeRemainingBtn).toBeTruthy()
  await act(async () => {
    mergeRemainingBtn.click()
  })

  expect(host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：陈九"]')?.value).toBe('separate')
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：林岚"]')?.value).toBe('merge')
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚"]')?.value).toBe('merge')
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：许青"]')?.value).toBe('merge')
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：陆远"]')?.value).toBe('merge')
  expect(host.querySelector<HTMLInputElement>('input[aria-label="编辑候选背景：1:1:character:2"]')?.value).toBe('精修当铺掌柜')
  const afterChenBox = [...host.querySelectorAll('label')]
    .find(label => label.textContent?.includes('陈九 → 顾安：线人'))!
    .querySelector<HTMLInputElement>('input[type="checkbox"]')!
  expect(afterChenBox.checked).toBe(false)
  expect(latest.edits).toEqual([{ selectionKey: '1:1:character:2', fields: { background: '精修当铺掌柜' } }])
  expect(latest.materialGroups).toHaveLength(6)
  expect(toolbar!.textContent).toContain('已全部选择')
})

it('其余全部保留同样保护已手选合并的分组草稿与关系，并在英日界面展示完整文案', async () => {
  const batch = multiMixedMaterialBatch()
  await renderMaterial(batch)

  const zhouSelect = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚"]')!
  await act(async () => {
    zhouSelect.value = 'merge'
    zhouSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const zhouInput = host.querySelector<HTMLInputElement>('input[aria-label="编辑候选备注：1:1:character:4"]')!
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(zhouInput, '手工补充备注')
    zhouInput.dispatchEvent(new Event('input', { bubbles: true }))
  })

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    root.render(<CharacterProposalSelectionPanel batch={batch} choices={latest} onChange={next => { latest = next }} />)
  })
  const enToolbar = host.querySelector('[role="region"][aria-label="Batch actions for same-name groups"]')
  expect(enToolbar).not.toBeNull()
  expect(enToolbar!.textContent).toContain('6 same-name groups')
  expect(enToolbar!.textContent).toContain('4 pending')
  expect(enToolbar!.textContent).toContain('Merge remaining')
  expect(enToolbar!.textContent).toContain('Keep remaining separate')
  expect(host.textContent).toContain('Matches existing: 林岚')
  expect(host.textContent).toContain('Differing fields:')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' })
    root.render(<CharacterProposalSelectionPanel batch={batch} choices={latest} onChange={next => { latest = next }} />)
  })
  const jaToolbar = host.querySelector('[role="region"][aria-label="同名候補の一括処理"]')
  expect(jaToolbar).not.toBeNull()
  expect(jaToolbar!.textContent).toContain('同名の人物 6組')
  expect(jaToolbar!.textContent).toContain('残りをすべて統合')
  expect(jaToolbar!.textContent).toContain('残りをすべて別々に残す')
  expect(host.textContent).toContain('既存の人物に一致：林岚')
  expect(host.textContent).toContain('差分項目：')

  await act(async () => {
    useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
    root.render(<MaterialHost batch={batch} />)
  })
  const separateRemainingBtn = [...host.querySelectorAll('button')].find(btn => btn.textContent === '其余全部保留')!
  await act(async () => {
    separateRemainingBtn.click()
  })
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：周岚"]')?.value).toBe('merge')
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：许青"]')?.value).toBe('separate')
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：陆远"]')?.value).toBe('separate')
  expect(host.querySelector<HTMLInputElement>('input[aria-label="编辑候选备注：1:1:character:4"]')?.value).toBe('手工补充备注')
})

it('无已有匹配但存在定位差异时，合并说明在中英日三语准确提示定位沿用第一条', async () => {
  const batch: CharacterProposalBatch = {
    proposalBatchId: 'cpb:role-diff-clue',
    revision: 1,
    status: 'pending-approval',
    source: {
      kind: 'generation',
      inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run-role-diff' },
      artifacts: [{ artifactId: 'a', revision: 1, textHash: 'h' }],
    },
    items: [
      { selectionKey: '1:1:c1', sourceId: '1:1', fields: { name: '陈九', role: 'protagonist', background: '当铺掌柜' }, relationships: [], resolution: { status: 'unresolved', candidateIds: [] } },
      { selectionKey: '1:2:c1', sourceId: '1:2', fields: { name: '陈九', role: 'antagonist', background: '码头暗桩' }, relationships: [], resolution: { status: 'unresolved', candidateIds: [] } },
      { selectionKey: '1:1:c2', sourceId: '1:1', fields: { name: '周岚', role: 'supporting', background: '测绘师' }, relationships: [], resolution: { status: 'unresolved', candidateIds: [] } },
      { selectionKey: '1:2:c2', sourceId: '1:2', fields: { name: '周岚', role: 'supporting', background: '守夜人' }, relationships: [], resolution: { status: 'unresolved', candidateIds: [] } },
    ],
  }
  await renderMaterial(batch, [])

  const zhClue = host.querySelector('.proposal-group-toolbar-clue')?.textContent ?? ''
  expect(zhClue).toContain('定位沿用第一条')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    root.render(<CharacterProposalSelectionPanel batch={batch} choices={latest} onChange={next => { latest = next }} />)
  })
  const enClue = host.querySelector('.proposal-group-toolbar-clue')?.textContent ?? ''
  expect(enClue).toContain('first role')
  expect(enClue).not.toContain('every distinct detail')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' })
    root.render(<CharacterProposalSelectionPanel batch={batch} choices={latest} onChange={next => { latest = next }} />)
  })
  const jaClue = host.querySelector('.proposal-group-toolbar-clue')?.textContent ?? ''
  expect(jaClue).toContain('役割は最初のもの')
})

it('内容一致同名组手动切为分别保留后，中英日三语均隐藏预选合并提示，切回合并后恢复', async () => {
  const batch = multiMixedMaterialBatch()
  await renderMaterial(batch)

  expect(host.querySelector('.proposal-group-clue[data-kind="identical"]')?.textContent).toBe('内容一致，已建议合并')

  const guAnSelect = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：顾安"]')!
  await act(async () => {
    guAnSelect.value = 'separate'
    guAnSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(host.querySelector('.proposal-group-clue[data-kind="identical"]')).toBeNull()

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    root.render(<CharacterProposalSelectionPanel batch={batch} choices={latest} onChange={next => { latest = next }} />)
  })
  expect(host.querySelector('.proposal-group-clue[data-kind="identical"]')).toBeNull()
  expect(host.textContent).not.toContain('merge preselected')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' })
    root.render(<CharacterProposalSelectionPanel batch={batch} choices={latest} onChange={next => { latest = next }} />)
  })
  expect(host.querySelector('.proposal-group-clue[data-kind="identical"]')).toBeNull()
  expect(host.textContent).not.toContain('統合を推奨')

  await act(async () => {
    useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
    root.render(<MaterialHost batch={batch} />)
  })
  const guAnSelectAgain = host.querySelector<HTMLSelectElement>('select[aria-label="同名角色：顾安"]')!
  await act(async () => {
    guAnSelectAgain.value = 'merge'
    guAnSelectAgain.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(host.querySelector('.proposal-group-clue[data-kind="identical"]')?.textContent).toBe('内容一致，已建议合并')
})

it('同名已有角色按 characterId 区分展示，不因显示名相同隐藏另一个候选匹配', async () => {
  const batch: CharacterProposalBatch = {
    proposalBatchId: 'cpb:same-name-identities',
    revision: 1,
    status: 'pending-approval',
    source: {
      kind: 'generation',
      inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run-same-id' },
      artifacts: [{ artifactId: 'a', revision: 1, textHash: 'h' }],
    },
    items: [
      { selectionKey: '1:1:c1', sourceId: '1:1', fields: { name: '林岚', role: 'protagonist', background: '旧港调查员' }, relationships: [], resolution: { status: 'resolved', characterId: 'id-1' } },
      { selectionKey: '1:2:c1', sourceId: '1:2', fields: { name: '林岚', role: 'supporting', background: '北堤记录员' }, relationships: [], resolution: { status: 'ambiguous', candidateIds: ['id-1', 'id-2'] } },
    ],
  }
  await renderMaterial(batch, [
    { characterId: 'id-1', name: '林岚', role: 'protagonist' },
    { characterId: 'id-2', name: '林岚', role: 'supporting' },
  ])
  expect(host.querySelector('.proposal-group-clue[data-kind="match"]')?.textContent).toBe('匹配已有角色：林岚（主角）；可能匹配：林岚（配角）')
})

it('同名同定位已有角色按采纳下拉框一致的 ID 后缀区分，不随候选顺序错位', async () => {
  const batch: CharacterProposalBatch = {
    proposalBatchId: 'cpb:same-name-same-role-id-suffix',
    revision: 1,
    status: 'pending-approval',
    source: {
      kind: 'generation',
      inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run-same-role-id' },
      artifacts: [{ artifactId: 'a', revision: 1, textHash: 'h' }],
    },
    items: [
      {
        selectionKey: '1:1:c1',
        sourceId: '1:1',
        fields: { name: '林岚', role: 'supporting', background: '旧港调查员' },
        relationships: [],
        resolution: { status: 'ambiguous', candidateIds: ['char-0000-bbbb2222', 'char-0000-aaaa1111'] },
      },
      {
        selectionKey: '1:2:c1',
        sourceId: '1:2',
        fields: { name: '林岚', role: 'supporting', background: '北堤记录员' },
        relationships: [],
        resolution: { status: 'ambiguous', candidateIds: ['char-0000-aaaa1111'] },
      },
    ],
  }
  await renderMaterial(batch, [
    { characterId: 'char-0000-aaaa1111', name: '林岚', role: 'supporting' },
    { characterId: 'char-0000-bbbb2222', name: '林岚', role: 'supporting' },
  ])
  expect(host.querySelector('.proposal-group-clue[data-kind="match"]')?.textContent)
    .toBe('可能匹配已有角色：林岚（配角 · bbbb2222）、林岚（配角 · aaaa1111）')

  await changeMaterialMode('merge')
  const adoptSelect = host.querySelector<HTMLSelectElement>('select[aria-label^="采用方式"]')!
  const optionTexts = [...adoptSelect.options].map(option => option.textContent)
  expect(optionTexts).toContain('林岚 · 配角 · aaaa1111')
  expect(optionTexts).toContain('林岚 · 配角 · bbbb2222')
})

it('工具栏在中英日三语准确区分可能匹配与确定匹配已有角色', async () => {
  const possibleOnlyBatch: CharacterProposalBatch = {
    proposalBatchId: 'cpb:possible-match-toolbar',
    revision: 1,
    status: 'pending-approval',
    source: {
      kind: 'generation',
      inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run-possible-only' },
      artifacts: [{ artifactId: 'a', revision: 1, textHash: 'h' }],
    },
    items: [
      { selectionKey: '1:1:c1', sourceId: '1:1', fields: { name: '林岚', role: 'protagonist', background: '旧港调查员' }, relationships: [], resolution: { status: 'unresolved', candidateIds: ['heroine'] } },
      { selectionKey: '1:2:c1', sourceId: '1:2', fields: { name: '林岚', role: 'protagonist', background: '灯塔夜访者' }, relationships: [], resolution: { status: 'unresolved', candidateIds: ['heroine'] } },
      { selectionKey: '1:1:c2', sourceId: '1:1', fields: { name: '陈九', role: 'supporting', background: '当铺掌柜' }, relationships: [], resolution: { status: 'unresolved', candidateIds: [] } },
      { selectionKey: '1:2:c2', sourceId: '1:2', fields: { name: '陈九', role: 'antagonist', background: '码头暗桩' }, relationships: [], resolution: { status: 'unresolved', candidateIds: [] } },
    ],
  }
  await renderMaterial(possibleOnlyBatch)
  const readClue = () => host.querySelector('.proposal-group-toolbar-clue')?.textContent ?? ''
  expect(readClue()).toBe('待决定组中 1 组可能匹配已有角色、2 组有内容差异，建议重点核对')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    root.render(<CharacterProposalSelectionPanel batch={possibleOnlyBatch} choices={latest} onChange={next => { latest = next }} />)
  })
  expect(readClue()).toBe('1 pending group may match existing characters and 2 have differing details. Review carefully.')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' })
    root.render(<CharacterProposalSelectionPanel batch={possibleOnlyBatch} choices={latest} onChange={next => { latest = next }} />)
  })
  expect(readClue()).toBe('未決定のうち既存の人物候補がある組が1件、内容に差分がある組が2件あります。重点的に確認してください')

  const mixedMatchBatch: CharacterProposalBatch = {
    ...possibleOnlyBatch,
    proposalBatchId: 'cpb:mixed-match-toolbar',
    items: [
      { selectionKey: '1:1:c1', sourceId: '1:1', fields: { name: '林岚', role: 'protagonist', background: '旧港调查员' }, relationships: [], resolution: { status: 'resolved', characterId: 'heroine' } },
      { selectionKey: '1:2:c1', sourceId: '1:2', fields: { name: '林岚', role: 'protagonist', background: '旧港调查员' }, relationships: [], resolution: { status: 'resolved', characterId: 'heroine' } },
      { selectionKey: '1:1:c2', sourceId: '1:1', fields: { name: '小岚', role: 'supporting', background: '灯塔守夜人' }, relationships: [], resolution: { status: 'unresolved', candidateIds: ['sidekick'] } },
      { selectionKey: '1:2:c2', sourceId: '1:2', fields: { name: '小岚', role: 'supporting', background: '灯塔守夜人' }, relationships: [], resolution: { status: 'unresolved', candidateIds: ['sidekick'] } },
    ],
  }
  await act(async () => {
    useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
  })
  await renderMaterial(mixedMatchBatch, [
    ...identities,
    { characterId: 'sidekick', name: '小岚', role: 'supporting' },
  ])
  expect(readClue()).toBe('待决定组中 1 组匹配已有角色、1 组可能匹配已有角色，建议先核对再合并')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    root.render(<CharacterProposalSelectionPanel batch={mixedMatchBatch} choices={latest} onChange={next => { latest = next }} />)
  })
  expect(readClue()).toBe('1 pending group matches existing characters and 1 may match existing characters. Review before merging.')

  await act(async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' })
    root.render(<CharacterProposalSelectionPanel batch={mixedMatchBatch} choices={latest} onChange={next => { latest = next }} />)
  })
  expect(readClue()).toBe('未決定のうち既存の人物に一致する組が1件、候補がある組が1件あります。統合前に確認してください')
})
