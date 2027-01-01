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
  chooseRelationship,
  createCharacterProposalChoices,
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
})
