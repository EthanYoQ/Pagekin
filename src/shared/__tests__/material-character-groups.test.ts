import { describe, expect, it } from 'vitest'

import type { CharacterProposalBatch, CharacterProposalItem } from '../character-proposal'
import { formatCharacterProposalPreview } from '../character-proposal-preview'
import {
  materialApprovalView,
  materialCharacterGroups,
  materialGroupsComplete,
} from '../material-character-groups'
import {
  adoptedRelationships,
  chooseMaterialGroup,
  choosePendingMaterialGroups,
  chooseRelationship,
  createCharacterProposalChoices,
  pendingMaterialGroups,
  summarizeMaterialGroups,
} from '../../services/character-proposal-choices'

function makeItem(overrides: Partial<CharacterProposalItem> & Pick<CharacterProposalItem, 'selectionKey' | 'sourceId'>): CharacterProposalItem {
  return {
    selectionKey: overrides.selectionKey,
    sourceId: overrides.sourceId,
    fields: overrides.fields ?? { name: '周岚', role: 'supporting', background: '旧港船医' },
    relationships: overrides.relationships ?? [],
    resolution: overrides.resolution ?? { status: 'unresolved', candidateIds: [] },
    rawValue: overrides.rawValue,
  }
}

function makeMaterialBatch(items: CharacterProposalItem[], status: CharacterProposalBatch['status'] = 'pending-approval'): CharacterProposalBatch {
  return {
    proposalBatchId: 'cpb:material-groups',
    revision: 3,
    status,
    source: {
      kind: 'generation',
      inputKind: 'planning-material',
      handle: { projectId: 'p', epoch: 'e', rootActionId: 'r', runId: 'run' },
      artifacts: [{ artifactId: 'a', revision: 1, textHash: 'h' }],
    },
    items,
  }
}

const identities = [{ characterId: 'heroine', name: '林岚', role: 'protagonist' }]

describe('materialCharacterGroups single-chunk and mixed-chunk aggregation', () => {
  it('groups identical single-chunk candidates and preselects merge when no existing match exists', () => {
    const batch = makeMaterialBatch([
      makeItem({
        selectionKey: '1:1:character:1',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '旧港船医' },
        relationships: [{ targetName: '林岚', relation: '朋友' }],
      }),
      makeItem({
        selectionKey: '1:1:character:2',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '旧港船医' },
        relationships: [{ targetName: '林岚', relation: '朋友' }],
      }),
    ])

    const groups = materialCharacterGroups(batch)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({
      selectionKey: '1:1:character:1',
      identical: true,
      hasMatch: false,
    })
    expect(groups[0]!.items.map(item => item.selectionKey)).toEqual(['1:1:character:1', '1:1:character:2'])

    const choices = createCharacterProposalChoices(batch, identities)
    expect(choices.materialGroups).toEqual([{ selectionKey: '1:1:character:1', mode: 'merge' }])
    expect(choices.selections).toEqual([{ selectionKey: '1:1:character:1', action: 'create' }])
    expect(choices.relationships).toEqual([{ sourceSelectionKey: '1:1:character:1', targetCharacterId: 'heroine', relation: '朋友' }])

    const separated = chooseMaterialGroup(batch, choices, groups[0]!, 'separate')
    expect(separated.selections.map(item => item.selectionKey)).toEqual(['1:1:character:1', '1:1:character:2'])
    expect(separated.relationships).toEqual([
      { sourceSelectionKey: '1:1:character:1', targetCharacterId: 'heroine', relation: '朋友' },
      { sourceSelectionKey: '1:1:character:2', targetCharacterId: 'heroine', relation: '朋友' },
    ])
  })

  it('requires explicit decision for single-chunk differing candidates, merges all field differences, drops self-loop, and resolves incoming relations', () => {
    const batch = makeMaterialBatch([
      makeItem({
        selectionKey: '1:1:character:1',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'protagonist', background: '旧港测绘师', personality: '冷静' },
        relationships: [
          { targetName: '周岚', relation: '影子' },
          { targetName: '林岚', relation: '搭档' },
        ],
      }),
      makeItem({
        selectionKey: '1:1:character:2',
        sourceId: '1:1',
        fields: { name: '沈砚', role: 'supporting', background: '北堤船医' },
        relationships: [{ targetName: '周岚', relation: '旧识' }],
      }),
      makeItem({
        selectionKey: '1:1:character:3',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '灯塔守夜人', notes: '掌握旧潮汐表' },
        relationships: [
          { targetName: '林岚', relation: '搭档' },
          { targetName: '沈砚', relation: '求助对象' },
        ],
      }),
    ])

    const groups = materialCharacterGroups(batch)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({
      selectionKey: '1:1:character:1',
      identical: false,
      hasMatch: false,
    })
    expect(groups[0]!.items.map(item => item.selectionKey)).toEqual(['1:1:character:1', '1:1:character:3'])

    const initial = createCharacterProposalChoices(batch, identities)
    expect(initial.materialGroups).toEqual([])
    expect(materialGroupsComplete(groups, initial.materialGroups)).toBe(false)
    expect(initial.relationships.filter(edge => edge.sourceSelectionKey === '1:1:character:2')).toEqual([])

    const preview = formatCharacterProposalPreview(batch, zh => zh)
    expect(preview.match(/同名候选，请在确认时核对/gu)).toHaveLength(2)

    const mergedView = materialApprovalView(batch, [{ selectionKey: '1:1:character:1', mode: 'merge' }], groups)
    expect(mergedView.items.map(item => item.selectionKey)).toEqual(['1:1:character:1', '1:1:character:2'])
    expect(mergedView.items[0]!.fields).toEqual({
      name: '周岚',
      role: 'protagonist',
      background: '旧港测绘师；灯塔守夜人',
      personality: '冷静',
      notes: '掌握旧潮汐表',
    })

    const merged = chooseMaterialGroup(batch, initial, groups[0]!, 'merge')
    expect(materialGroupsComplete(groups, merged.materialGroups)).toBe(true)
    expect(merged.selections.map(item => item.selectionKey)).toEqual(['1:1:character:1', '1:1:character:2'])
    expect(adoptedRelationships(batch, merged)).toEqual([
      { sourceSelectionKey: '1:1:character:1', targetCharacterId: 'heroine', relation: '搭档' },
      { sourceSelectionKey: '1:1:character:1', targetSelectionKey: '1:1:character:2', relation: '求助对象' },
      { sourceSelectionKey: '1:1:character:2', targetSelectionKey: '1:1:character:1', relation: '旧识' },
    ])

    const separated = chooseMaterialGroup(batch, merged, groups[0]!, 'separate')
    expect(separated.selections.map(item => item.selectionKey)).toEqual(['1:1:character:1', '1:1:character:3', '1:1:character:2'])
    expect(adoptedRelationships(batch, separated).filter(edge => edge.sourceSelectionKey === '1:1:character:2')).toEqual([])
  })

  it('does not auto-merge identical single-chunk candidates when an existing character matches', () => {
    const batch = makeMaterialBatch([
      makeItem({
        selectionKey: '1:1:character:1',
        sourceId: '1:1',
        resolution: { status: 'unresolved', candidateIds: ['heroine'] },
      }),
      makeItem({
        selectionKey: '1:1:character:2',
        sourceId: '1:1',
        resolution: { status: 'unresolved', candidateIds: ['heroine'] },
      }),
    ])

    const groups = materialCharacterGroups(batch)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ identical: true, hasMatch: true })
    const choices = createCharacterProposalChoices(batch, identities)
    expect(choices.materialGroups).toEqual([])
    expect(materialGroupsComplete(groups, choices.materialGroups)).toBe(false)
  })

  it('groups mixed single-chunk and cross-chunk same-name candidates from one material while isolating different materials', () => {
    const batch = makeMaterialBatch([
      makeItem({ selectionKey: '1:1:character:1', sourceId: '1:1', fields: { name: '周岚', role: 'supporting', notes: '段1条1' } }),
      makeItem({ selectionKey: '1:1:character:2', sourceId: '1:1', fields: { name: '周岚', role: 'supporting', notes: '段1条2' } }),
      makeItem({ selectionKey: '1:2:character:1', sourceId: '1:2', fields: { name: '周岚', role: 'supporting', notes: '段2条1' } }),
      makeItem({ selectionKey: '2:1:character:1', sourceId: '2:1', fields: { name: '周岚', role: 'supporting', notes: '另一份资料' } }),
    ])

    const groups = materialCharacterGroups(batch)
    expect(groups).toHaveLength(1)
    expect(groups[0]!.items.map(item => item.selectionKey)).toEqual([
      '1:1:character:1',
      '1:1:character:2',
      '1:2:character:1',
    ])

    const mergedView = materialApprovalView(batch, [{ selectionKey: '1:1:character:1', mode: 'merge' }], groups)
    expect(mergedView.items).toHaveLength(2)
    expect(mergedView.items[0]!.fields.notes).toBe('段1条1；段1条2；段2条1')
    expect(mergedView.items[1]!.selectionKey).toBe('2:1:character:1')
    expect(mergedView.items[1]!.fields.notes).toBe('另一份资料')
  })

  it('preserves edits, selection drafts, and unchecked relationships across merge and separate toggles for single-chunk groups', () => {
    const batch = makeMaterialBatch([
      makeItem({
        selectionKey: '1:1:character:1',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '旧港' },
        relationships: [{ targetName: '林岚', relation: '朋友' }],
      }),
      makeItem({
        selectionKey: '1:1:character:2',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '新港' },
        relationships: [{ targetName: '林岚', relation: '朋友' }],
      }),
    ])
    const group = materialCharacterGroups(batch)[0]!
    const initial = createCharacterProposalChoices(batch, identities)
    const merged = chooseMaterialGroup(batch, initial, group, 'merge')
    const editedMerged = {
      ...merged,
      edits: [{ selectionKey: '1:1:character:1', fields: { background: '精修合并背景' } }],
    }
    const unchecked = chooseRelationship(
      batch,
      editedMerged,
      {
        sourceSelectionKey: '1:1:character:1',
        targetName: '林岚',
        relation: '朋友',
        edge: { sourceSelectionKey: '1:1:character:1', targetCharacterId: 'heroine', relation: '朋友' },
        adoptable: true,
      },
      false,
    )
    expect(unchecked.relationships).toEqual([])

    const separated = chooseMaterialGroup(batch, unchecked, group, 'separate')
    expect(separated.relationships).toEqual([])
    expect(separated.edits).toEqual([])

    const reMerged = chooseMaterialGroup(batch, separated, group, 'merge')
    expect(reMerged.edits).toEqual([{ selectionKey: '1:1:character:1', fields: { background: '精修合并背景' } }])
    expect(reMerged.relationships).toEqual([])
  })

  it('batch-merges pending cross-chunk and single-chunk groups while preserving manual decisions, edits, mode drafts, and unchecked relations', () => {
    const batch = makeMaterialBatch([
      makeItem({
        selectionKey: '1:1:character:1',
        sourceId: '1:1',
        fields: { name: '林岚', role: 'protagonist', background: '旧港调查员' },
        relationships: [{ targetName: '周岚', relation: '搭档' }],
        resolution: { status: 'resolved', characterId: 'heroine' },
      }),
      makeItem({
        selectionKey: '1:2:character:1',
        sourceId: '1:2',
        fields: { name: '林岚', role: 'protagonist', background: '灯塔夜访者', notes: '随身带怀表' },
        resolution: { status: 'unresolved', candidateIds: ['heroine'] },
      }),
      makeItem({
        selectionKey: '1:1:character:2',
        sourceId: '1:1',
        fields: { name: '陈九', role: 'supporting', background: '当铺掌柜' },
        relationships: [{ targetName: '林岚', relation: '线人' }],
      }),
      makeItem({
        selectionKey: '1:1:character:3',
        sourceId: '1:1',
        fields: { name: '陈九', role: 'antagonist', background: '码头暗桩' },
        relationships: [{ targetName: '顾安', relation: '敌对' }],
      }),
      makeItem({
        selectionKey: '1:1:character:4',
        sourceId: '1:1',
        fields: { name: '许青', role: 'supporting', background: '旧港档案员' },
        relationships: [{ targetName: '林岚', relation: '协助' }],
      }),
      makeItem({
        selectionKey: '1:2:character:2',
        sourceId: '1:2',
        fields: { name: '许青', role: 'supporting', background: '旧港档案员', notes: '整理潮汐表' },
      }),
      makeItem({
        selectionKey: '1:1:character:5',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '旧港测绘师' },
        relationships: [{ targetName: '陆远', relation: '旧识' }],
      }),
      makeItem({
        selectionKey: '1:1:character:6',
        sourceId: '1:1',
        fields: { name: '周岚', role: 'supporting', background: '北堤守夜人' },
      }),
      makeItem({
        selectionKey: '1:1:character:7',
        sourceId: '1:1',
        fields: { name: '陆远', role: 'supporting', background: '青年船坞学徒' },
        relationships: [{ targetName: '周岚', relation: '同伴' }],
      }),
      makeItem({
        selectionKey: '1:2:character:3',
        sourceId: '1:2',
        fields: { name: '陆远', role: 'supporting', background: '青年船坞学徒', appearance: '灰布工装' },
      }),
      makeItem({
        selectionKey: '1:1:character:8',
        sourceId: '1:1',
        fields: { name: '顾安', role: 'minor', background: '邮局书记员' },
      }),
      makeItem({
        selectionKey: '1:2:character:4',
        sourceId: '1:2',
        fields: { name: '顾安', role: 'minor', background: '邮局书记员' },
      }),
      makeItem({
        selectionKey: '1:1:character:9',
        sourceId: '1:1',
        fields: { name: '苏禾', role: 'supporting', background: '书店老板' },
        relationships: [{ targetName: '林岚', relation: '好友' }],
      }),
    ])

    const groups = materialCharacterGroups(batch)
    expect(groups).toHaveLength(6)

    const initial = createCharacterProposalChoices(batch, identities)
    expect(summarizeMaterialGroups(groups, initial.materialGroups)).toEqual({
      total: 6,
      decidedCount: 1,
      pendingCount: 5,
      pendingWithMatchCount: 1,
      pendingWithConfirmedMatchCount: 1,
      pendingWithPossibleMatchCount: 0,
      pendingWithDiffCount: 5,
    })
    expect(pendingMaterialGroups(batch, initial, groups).map(group => group.items[0]!.fields.name)).toEqual([
      '林岚', '陈九', '许青', '周岚', '陆远',
    ])

    const chenGroup = groups.find(group => group.items[0]!.fields.name === '陈九')!
    const xuGroup = groups.find(group => group.items[0]!.fields.name === '许青')!

    let manual = chooseMaterialGroup(batch, initial, chenGroup, 'separate')
    manual = {
      ...manual,
      selections: manual.selections.map(item =>
        item.selectionKey === '1:1:character:2' ? { selectionKey: item.selectionKey, action: 'keep-unresolved' as const } : item,
      ),
      edits: [{ selectionKey: '1:1:character:3', fields: { background: '手工修订码头暗桩' } }],
    }
    expect(adoptedRelationships(batch, manual)).toContainEqual({
      sourceSelectionKey: '1:1:character:3',
      targetSelectionKey: '1:1:character:8',
      relation: '敌对',
    })
    manual = chooseRelationship(
      batch,
      manual,
      {
        sourceSelectionKey: '1:1:character:3',
        targetName: '顾安',
        relation: '敌对',
        edge: { sourceSelectionKey: '1:1:character:3', targetSelectionKey: '1:1:character:8', relation: '敌对' },
        adoptable: true,
      },
      false,
    )
    expect(adoptedRelationships(batch, manual).some(edge => edge.sourceSelectionKey === '1:1:character:3' && edge.relation === '敌对')).toBe(false)

    manual = chooseMaterialGroup(batch, manual, xuGroup, 'separate')
    manual = {
      ...manual,
      edits: [...(manual.edits ?? []), { selectionKey: '1:2:character:2', fields: { notes: '分卡草稿备注' } }],
    }
    manual = chooseMaterialGroup(batch, manual, xuGroup, 'merge')
    manual = {
      ...manual,
      edits: [...(manual.edits ?? []), { selectionKey: '1:1:character:4', fields: { notes: '合并精修备注' } }],
    }
    manual = chooseRelationship(
      batch,
      manual,
      {
        sourceSelectionKey: '1:1:character:9',
        targetName: '林岚',
        relation: '好友',
        edge: { sourceSelectionKey: '1:1:character:9', targetCharacterId: 'heroine', relation: '好友' },
        adoptable: true,
      },
      false,
    )

    expect(summarizeMaterialGroups(groups, manual.materialGroups)).toEqual({
      total: 6,
      decidedCount: 3,
      pendingCount: 3,
      pendingWithMatchCount: 1,
      pendingWithConfirmedMatchCount: 1,
      pendingWithPossibleMatchCount: 0,
      pendingWithDiffCount: 3,
    })

    const batchMerged = choosePendingMaterialGroups(batch, manual, 'merge')
    expect(materialGroupsComplete(groups, batchMerged.materialGroups)).toBe(true)
    expect(summarizeMaterialGroups(groups, batchMerged.materialGroups)).toEqual({
      total: 6,
      decidedCount: 6,
      pendingCount: 0,
      pendingWithMatchCount: 0,
      pendingWithConfirmedMatchCount: 0,
      pendingWithPossibleMatchCount: 0,
      pendingWithDiffCount: 0,
    })
    expect(batchMerged.materialGroups?.find(item => item.selectionKey === chenGroup.selectionKey)?.mode).toBe('separate')
    expect(batchMerged.materialGroups?.find(item => item.selectionKey === xuGroup.selectionKey)?.mode).toBe('merge')
    expect(batchMerged.selections.find(item => item.selectionKey === '1:1:character:2')).toEqual({
      selectionKey: '1:1:character:2',
      action: 'keep-unresolved',
    })
    expect(batchMerged.selections.find(item => item.selectionKey === '1:1:character:1')).toEqual({
      selectionKey: '1:1:character:1',
      action: 'map',
      characterId: 'heroine',
    })
    expect(batchMerged.edits).toEqual([
      { selectionKey: '1:1:character:3', fields: { background: '手工修订码头暗桩' } },
      { selectionKey: '1:1:character:4', fields: { notes: '合并精修备注' } },
    ])
    expect(batchMerged.groupDrafts?.[`${xuGroup.selectionKey}:separate`]?.edits).toEqual([
      { selectionKey: '1:2:character:2', fields: { notes: '分卡草稿备注' } },
    ])
    const finalRelations = adoptedRelationships(batch, batchMerged)
    expect(finalRelations.some(edge => edge.sourceSelectionKey === '1:1:character:3' && edge.relation === '敌对')).toBe(false)
    expect(finalRelations.some(edge => edge.sourceSelectionKey === '1:1:character:9' && edge.relation === '好友')).toBe(false)
    expect(finalRelations).toContainEqual({
      sourceSelectionKey: '1:1:character:5',
      targetSelectionKey: '1:1:character:7',
      relation: '旧识',
    })
    expect(finalRelations).toContainEqual({
      sourceSelectionKey: '1:1:character:7',
      targetSelectionKey: '1:1:character:5',
      relation: '同伴',
    })
    expect(choosePendingMaterialGroups(batch, batchMerged, 'separate')).toBe(batchMerged)

    const batchSeparated = choosePendingMaterialGroups(batch, manual, 'separate')
    expect(materialGroupsComplete(groups, batchSeparated.materialGroups)).toBe(true)
    expect(batchSeparated.materialGroups?.find(item => item.selectionKey === xuGroup.selectionKey)?.mode).toBe('merge')
    expect(batchSeparated.materialGroups?.find(item => item.selectionKey === chenGroup.selectionKey)?.mode).toBe('separate')
    expect(batchSeparated.edits).toEqual([
      { selectionKey: '1:1:character:3', fields: { background: '手工修订码头暗桩' } },
      { selectionKey: '1:1:character:4', fields: { notes: '合并精修备注' } },
    ])
  })
})
