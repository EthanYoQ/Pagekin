import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CharacterProposalBatch, CharacterProposalItem } from '../../shared/character-proposal'

const callCounts = vi.hoisted(() => ({
  materialCharacterGroups: 0,
  materialApprovalView: 0,
  defaultCharacterProposalSelections: 0,
  proposalRelations: 0,
  adoptableRelationships: 0,
}))

vi.mock('../../shared/material-character-groups', async importOriginal => {
  const actual = await importOriginal<typeof import('../../shared/material-character-groups')>()
  return {
    ...actual,
    materialCharacterGroups: (...args: Parameters<typeof actual.materialCharacterGroups>) => {
      callCounts.materialCharacterGroups += 1
      return actual.materialCharacterGroups(...args)
    },
    materialApprovalView: (...args: Parameters<typeof actual.materialApprovalView>) => {
      callCounts.materialApprovalView += 1
      return actual.materialApprovalView(...args)
    },
  }
})

vi.mock('../../shared/character-proposal-preview', async importOriginal => {
  const actual = await importOriginal<typeof import('../../shared/character-proposal-preview')>()
  return {
    ...actual,
    defaultCharacterProposalSelections: (...args: Parameters<typeof actual.defaultCharacterProposalSelections>) => {
      callCounts.defaultCharacterProposalSelections += 1
      return actual.defaultCharacterProposalSelections(...args)
    },
    proposalRelations: (...args: Parameters<typeof actual.proposalRelations>) => {
      callCounts.proposalRelations += 1
      return actual.proposalRelations(...args)
    },
    adoptableRelationships: (...args: Parameters<typeof actual.adoptableRelationships>) => {
      callCounts.adoptableRelationships += 1
      return actual.adoptableRelationships(...args)
    },
  }
})

import { materialCharacterGroups, materialGroupsComplete } from '../../shared/material-character-groups'
import {
  chooseMaterialGroup,
  choosePendingMaterialGroups,
  chooseRelationship,
  createCharacterProposalChoices,
  pendingMaterialGroups,
  summarizeMaterialGroups,
} from '../character-proposal-choices'

function makeItem(
  overrides: Partial<CharacterProposalItem> & Pick<CharacterProposalItem, 'selectionKey' | 'sourceId'>,
): CharacterProposalItem {
  return {
    selectionKey: overrides.selectionKey,
    sourceId: overrides.sourceId,
    fields: overrides.fields ?? { name: '周岚', role: 'supporting', background: '旧港测绘师' },
    relationships: overrides.relationships ?? [],
    resolution: overrides.resolution ?? { status: 'unresolved', candidateIds: [] },
    rawValue: overrides.rawValue,
  }
}

function makeBatch(items: CharacterProposalItem[]): CharacterProposalBatch {
  return {
    proposalBatchId: 'cpb:choices-batch-test',
    revision: 1,
    status: 'pending-approval',
    source: {
      kind: 'generation',
      inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run' },
      artifacts: [{ artifactId: 'a', revision: 1, textHash: 'h' }],
    },
    items,
  }
}

function resetCounts() {
  callCounts.materialCharacterGroups = 0
  callCounts.materialApprovalView = 0
  callCounts.defaultCharacterProposalSelections = 0
  callCounts.proposalRelations = 0
  callCounts.adoptableRelationships = 0
}

describe('character-proposal-choices batch update', () => {
  beforeEach(resetCounts)

  it('produces results identical to sequential chooseMaterialGroup calls for merge and separate while preserving manual state', () => {
    const identities = [
      { characterId: 'heroine', name: '林岚', role: 'protagonist' },
      { characterId: 'mentor', name: '顾伯', role: 'supporting' },
    ]
    const batch = makeBatch([
      makeItem({
        selectionKey: '1:1:c1',
        sourceId: '1:1',
        fields: { name: '林岚', role: 'protagonist', background: '旧港调查员' },
        relationships: [{ targetName: '周岚', relation: '搭档' }],
        resolution: { status: 'resolved', characterId: 'heroine' },
      }),
      makeItem({
        selectionKey: '1:2:c1',
        sourceId: '1:2',
        fields: { name: '林岚', role: 'protagonist', background: '灯塔夜访者' },
        resolution: { status: 'unresolved', candidateIds: ['heroine'] },
      }),
      makeItem({
        selectionKey: '1:1:c2',
        sourceId: '1:1',
        fields: { name: '陈九', role: 'supporting', background: '当铺掌柜' },
        relationships: [{ targetName: '顾伯', relation: '旧识' }],
      }),
      makeItem({
        selectionKey: '1:1:c3',
        sourceId: '1:1',
        fields: { name: '陈九', role: 'antagonist', background: '码头暗桩' },
        relationships: [{ targetName: '顾安', relation: '敌对' }],
      }),
      makeItem({
        selectionKey: '1:1:c4',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '测绘师' },
        relationships: [{ targetName: '陆远', relation: '同伴' }],
      }),
      makeItem({
        selectionKey: '1:2:c2',
        sourceId: '1:2',
        fields: { name: '周岚', role: 'supporting', background: '守夜人' },
        relationships: [{ targetName: '林岚', relation: '协助' }],
      }),
      makeItem({
        selectionKey: '1:1:c5',
        sourceId: '1:1',
        fields: { name: '陆远', role: 'supporting', background: '船坞学徒' },
        relationships: [{ targetName: '周岚', relation: '旧识' }],
      }),
      makeItem({
        selectionKey: '1:2:c3',
        sourceId: '1:2',
        fields: { name: '陆远', role: 'minor', background: '帆匠' },
      }),
      makeItem({
        selectionKey: '1:1:c6',
        sourceId: '1:1',
        fields: { name: '顾安', role: 'minor', background: '邮局书记员' },
      }),
      makeItem({
        selectionKey: '1:2:c4',
        sourceId: '1:2',
        fields: { name: '顾安', role: 'minor', background: '邮局书记员' },
      }),
      makeItem({
        selectionKey: '1:1:c7',
        sourceId: '1:1',
        fields: { name: '苏禾', role: 'supporting', background: '书店老板' },
        relationships: [
          { targetName: '顾伯', relation: '邻里' },
          { targetName: '周岚', relation: '熟客' },
        ],
      }),
    ])

    const groups = materialCharacterGroups(batch)
    const chenGroup = groups.find(group => group.items[0]!.fields.name === '陈九')!
    const zhouGroup = groups.find(group => group.items[0]!.fields.name === '周岚')!

    let manual = createCharacterProposalChoices(batch, identities)
    manual = chooseMaterialGroup(batch, manual, chenGroup, 'separate')
    manual = {
      ...manual,
      selections: manual.selections.map(selection =>
        selection.selectionKey === '1:1:c2' ? { selectionKey: selection.selectionKey, action: 'keep-unresolved' as const } : selection,
      ),
      edits: [{ selectionKey: '1:1:c3', fields: { background: '手工修订暗桩' } }],
      groupDrafts: {
        ...manual.groupDrafts,
        [`${zhouGroup.selectionKey}:merge`]: {
          selections: [{ selectionKey: '1:1:c4', action: 'map', characterId: 'mentor' }],
          edits: [{ selectionKey: '1:1:c4', fields: { notes: '预存合并草稿' } }],
        },
        [`${zhouGroup.selectionKey}:separate`]: {
          selections: [
            { selectionKey: '1:1:c4', action: 'create' },
            { selectionKey: '1:2:c2', action: 'keep-unresolved' },
          ],
          edits: [
            { selectionKey: '1:1:c4', fields: { notes: '分卡保留编辑' } },
            { selectionKey: '1:2:c2', fields: { notes: '忽略卡编辑不应恢复' } },
          ],
        },
      },
    }
    manual = chooseRelationship(
      batch,
      manual,
      {
        sourceSelectionKey: '1:1:c3',
        targetName: '顾安',
        relation: '敌对',
        edge: { sourceSelectionKey: '1:1:c3', targetSelectionKey: '1:1:c6', relation: '敌对' },
        adoptable: true,
      },
      false,
    )
    manual = chooseRelationship(
      batch,
      manual,
      {
        sourceSelectionKey: '1:1:c7',
        targetName: '顾伯',
        relation: '邻里',
        edge: { sourceSelectionKey: '1:1:c7', targetCharacterId: 'mentor', relation: '邻里' },
        adoptable: true,
      },
      false,
    )

    const pending = pendingMaterialGroups(batch, manual, groups)
    expect(pending).toHaveLength(3)

    for (const mode of ['merge', 'separate'] as const) {
      const sequential = pending.reduce(
        (current, group) => chooseMaterialGroup(batch, current, group, mode),
        manual,
      )
      const batched = choosePendingMaterialGroups(batch, manual, mode)
      expect(batched).toEqual(sequential)
    }
  })

  it('rebuilds view, defaults, and relations only once across 240 pending groups', () => {
    const groupCount = 240
    const items: CharacterProposalItem[] = []
    for (let index = 0; index < groupCount; index += 1) {
      const name = `角色${index}`
      const nextName = `角色${(index + 1) % groupCount}`
      items.push(
        makeItem({
          selectionKey: `1:1:g${index}:a`,
          sourceId: '1:1',
          fields: { name, role: 'supporting', background: `旧港片段${index}` },
          relationships: index < 20 ? [{ targetName: nextName, relation: '旧识' }] : [],
        }),
        makeItem({
          selectionKey: `1:2:g${index}:b`,
          sourceId: '1:2',
          fields: { name, role: 'supporting', background: `北堤片段${index}` },
        }),
      )
    }
    const batch = makeBatch(items)
    const groups = materialCharacterGroups(batch)
    let choices = createCharacterProposalChoices(batch, [])
    choices = chooseMaterialGroup(batch, choices, groups[0]!, 'separate')
    choices = {
      ...choices,
      edits: [{ selectionKey: '1:1:g0:a', fields: { background: '手工保留' } }],
    }

    resetCounts()
    const merged = choosePendingMaterialGroups(batch, choices, 'merge')
    expect(callCounts).toEqual({
      materialCharacterGroups: 1,
      materialApprovalView: 1,
      defaultCharacterProposalSelections: 1,
      proposalRelations: 1,
      adoptableRelationships: 1,
    })
    expect(materialGroupsComplete(groups, merged.materialGroups)).toBe(true)
    expect(merged.selections).toHaveLength(groupCount + 1)
    expect(merged.edits).toEqual([{ selectionKey: '1:1:g0:a', fields: { background: '手工保留' } }])
    expect(merged.relationships.some(edge => edge.sourceSelectionKey === '1:1:g1:a' && edge.targetSelectionKey === '1:1:g2:a')).toBe(true)

    resetCounts()
    const separated = choosePendingMaterialGroups(batch, choices, 'separate')
    expect(callCounts).toEqual({
      materialCharacterGroups: 1,
      materialApprovalView: 1,
      defaultCharacterProposalSelections: 1,
      proposalRelations: 1,
      adoptableRelationships: 1,
    })
    expect(materialGroupsComplete(groups, separated.materialGroups)).toBe(true)
    expect(separated.selections).toHaveLength(groupCount * 2)
    expect(separated.edits).toEqual([{ selectionKey: '1:1:g0:a', fields: { background: '手工保留' } }])
  })

  it('distinguishes confirmed existing matches from possible matches in summarizeMaterialGroups without double counting', () => {
    const batch = makeBatch([
      makeItem({
        selectionKey: '1:1:confirmed',
        sourceId: '1:1',
        fields: { name: '林岚', role: 'protagonist', background: '甲' },
        resolution: { status: 'resolved', characterId: 'id-1' },
      }),
      makeItem({
        selectionKey: '1:2:confirmed',
        sourceId: '1:2',
        fields: { name: '林岚', role: 'protagonist', background: '乙' },
        resolution: { status: 'ambiguous', candidateIds: ['id-1', 'id-2'] },
      }),
      makeItem({
        selectionKey: '1:1:possible',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '甲' },
        resolution: { status: 'unresolved', candidateIds: ['id-2'] },
      }),
      makeItem({
        selectionKey: '1:2:possible',
        sourceId: '1:2',
        fields: { name: '周岚', role: 'supporting', background: '甲' },
        resolution: { status: 'unresolved', candidateIds: ['id-2'] },
      }),
      makeItem({
        selectionKey: '1:1:plain',
        sourceId: '1:1',
        fields: { name: '顾安', role: 'minor', background: '甲' },
      }),
      makeItem({
        selectionKey: '1:2:plain',
        sourceId: '1:2',
        fields: { name: '顾安', role: 'minor', background: '甲' },
      }),
    ])
    const groups = materialCharacterGroups(batch)
    const initial = createCharacterProposalChoices(batch, [])
    expect(summarizeMaterialGroups(groups, initial.materialGroups)).toEqual({
      total: 3,
      decidedCount: 1,
      pendingCount: 2,
      pendingWithMatchCount: 2,
      pendingWithConfirmedMatchCount: 1,
      pendingWithPossibleMatchCount: 1,
      pendingWithDiffCount: 1,
    })
  })
})
