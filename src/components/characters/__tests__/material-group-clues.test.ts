import { describe, expect, it } from 'vitest'

import type { CharacterProposalItem } from '../../../shared/character-proposal'
import type { MaterialCharacterGroup } from '../../../shared/material-character-groups'
import {
  formatDifferingFieldsLabel,
  formatExistingMatchClue,
  groupDifferingFields,
  groupExistingMatches,
} from '../material-group-clues'

function item(overrides: Partial<CharacterProposalItem> = {}): CharacterProposalItem {
  return {
    selectionKey: overrides.selectionKey ?? '1:1:c1',
    sourceId: overrides.sourceId ?? '1:1',
    fields: overrides.fields ?? { name: '周岚', role: 'supporting', background: '旧港测绘师' },
    relationships: overrides.relationships ?? [],
    resolution: overrides.resolution ?? { status: 'unresolved', candidateIds: [] },
  }
}

const zhText = (zh: string) => zh
const enText = (_zh: string, en: string) => en
const jaText = (_zh: string, _en: string, ja: string) => ja

describe('material-group-clues', () => {
  it('deduplicates resolved and candidate existing character matches and formats tri-locale clues', () => {
    const group: MaterialCharacterGroup = {
      selectionKey: '1:1:c1',
      identical: false,
      hasMatch: true,
      items: [
        item({ selectionKey: '1:1:c1', resolution: { status: 'resolved', characterId: 'id-1' } }),
        item({ selectionKey: '1:2:c1', resolution: { status: 'ambiguous', candidateIds: ['id-1', 'id-2'] } }),
      ],
    }
    const matches = groupExistingMatches(group, [
      { characterId: 'id-1', name: '林岚', role: 'protagonist' },
      { characterId: 'id-2', name: '小岚', role: 'supporting' },
    ])
    expect(matches).toEqual({
      resolved: [{ characterId: 'id-1', name: '林岚', role: 'protagonist' }],
      candidates: [{ characterId: 'id-2', name: '小岚', role: 'supporting' }],
    })
    expect(formatExistingMatchClue(matches, zhText)).toBe('匹配已有角色：林岚；可能匹配：小岚')
    expect(formatExistingMatchClue(matches, enText)).toBe('Matches existing: 林岚; possible: 小岚')
    expect(formatExistingMatchClue(matches, jaText)).toBe('既存の人物に一致：林岚／候補：小岚')
    expect(formatExistingMatchClue({ resolved: [], candidates: [{ characterId: 'id-2', name: '小岚', role: 'supporting' }] }, zhText)).toBe('可能匹配已有角色：小岚')
    expect(formatExistingMatchClue({ resolved: [], candidates: [] }, zhText)).toBe('匹配已有角色，建议合并前核对')
  })

  it('deduplicates existing character matches by characterId and disambiguates same-name characters in tri-locale clues', () => {
    const mixedGroup: MaterialCharacterGroup = {
      selectionKey: '1:1:c1',
      identical: false,
      hasMatch: true,
      items: [
        item({ selectionKey: '1:1:c1', resolution: { status: 'resolved', characterId: 'id-1' } }),
        item({ selectionKey: '1:2:c1', resolution: { status: 'ambiguous', candidateIds: ['id-1', 'id-2'] } }),
      ],
    }
    const mixedMatches = groupExistingMatches(mixedGroup, [
      { characterId: 'id-1', name: '林岚', role: 'protagonist' },
      { characterId: 'id-2', name: '林岚', role: 'supporting' },
    ])
    expect(mixedMatches).toEqual({
      resolved: [{ characterId: 'id-1', name: '林岚', role: 'protagonist' }],
      candidates: [{ characterId: 'id-2', name: '林岚', role: 'supporting' }],
    })
    expect(formatExistingMatchClue(mixedMatches, zhText)).toBe('匹配已有角色：林岚（主角）；可能匹配：林岚（配角）')
    expect(formatExistingMatchClue(mixedMatches, enText)).toBe('Matches existing: 林岚 (Protagonist); possible: 林岚 (Supporting character)')
    expect(formatExistingMatchClue(mixedMatches, jaText)).toBe('既存の人物に一致：林岚（主人公）／候補：林岚（脇役）')

    const allAmbiguousSameRoleGroup: MaterialCharacterGroup = {
      selectionKey: '1:1:c2',
      identical: false,
      hasMatch: true,
      items: [
        item({ selectionKey: '1:1:c2', resolution: { status: 'ambiguous', candidateIds: ['char-0000-bbbb2222', 'char-0000-aaaa1111'] } }),
        item({ selectionKey: '1:2:c2', resolution: { status: 'ambiguous', candidateIds: ['char-0000-aaaa1111'] } }),
      ],
    }
    const sameRoleIdentities = [
      { characterId: 'char-0000-aaaa1111', name: '林岚', role: 'supporting' },
      { characterId: 'char-0000-bbbb2222', name: '林岚', role: 'supporting' },
    ]
    const sameRoleMatches = groupExistingMatches(allAmbiguousSameRoleGroup, sameRoleIdentities)
    expect(sameRoleMatches).toEqual({
      resolved: [],
      candidates: [
        { characterId: 'char-0000-bbbb2222', name: '林岚', role: 'supporting' },
        { characterId: 'char-0000-aaaa1111', name: '林岚', role: 'supporting' },
      ],
    })
    expect(formatExistingMatchClue(sameRoleMatches, zhText, sameRoleIdentities)).toBe('可能匹配已有角色：林岚（配角 · bbbb2222）、林岚（配角 · aaaa1111）')
    expect(formatExistingMatchClue(sameRoleMatches, enText, sameRoleIdentities)).toBe('Possible existing match: 林岚 (Supporting character · bbbb2222), 林岚 (Supporting character · aaaa1111)')
    expect(formatExistingMatchClue(sameRoleMatches, jaText, sameRoleIdentities)).toBe('既存の人物候補：林岚（脇役・bbbb2222）、林岚（脇役・aaaa1111）')

    const singleMatchedSameRole: MaterialCharacterGroup = {
      selectionKey: '1:1:c4',
      identical: false,
      hasMatch: true,
      items: [
        item({ selectionKey: '1:1:c4', resolution: { status: 'resolved', characterId: 'char-0000-bbbb2222' } }),
        item({ selectionKey: '1:2:c4', resolution: { status: 'unresolved', candidateIds: [] } }),
      ],
    }
    const singleMatched = groupExistingMatches(singleMatchedSameRole, sameRoleIdentities)
    expect(formatExistingMatchClue(singleMatched, zhText, sameRoleIdentities)).toBe('匹配已有角色：林岚（配角 · bbbb2222）')
    expect(formatExistingMatchClue(singleMatched, enText, sameRoleIdentities)).toBe('Matches existing: 林岚 (Supporting character · bbbb2222)')
    expect(formatExistingMatchClue(singleMatched, jaText, sameRoleIdentities)).toBe('既存の人物に一致：林岚（脇役・bbbb2222）')

    const noRoleIdentities = [
      { characterId: 'char-0000-aaaa1111', name: '林岚' },
      { characterId: 'char-0000-bbbb2222', name: '林岚' },
    ]
    const noRoleMatches = groupExistingMatches(allAmbiguousSameRoleGroup, noRoleIdentities)
    expect(formatExistingMatchClue(noRoleMatches, zhText, noRoleIdentities)).toBe('可能匹配已有角色：林岚（bbbb2222）、林岚（aaaa1111）')
    expect(formatExistingMatchClue(noRoleMatches, enText, noRoleIdentities)).toBe('Possible existing match: 林岚 (bbbb2222), 林岚 (aaaa1111)')
    expect(formatExistingMatchClue(noRoleMatches, jaText, noRoleIdentities)).toBe('既存の人物候補：林岚（bbbb2222）、林岚（aaaa1111）')

    const twoResolvedSameNameGroup: MaterialCharacterGroup = {
      selectionKey: '1:1:c3',
      identical: false,
      hasMatch: true,
      items: [
        item({ selectionKey: '1:1:c3', resolution: { status: 'resolved', characterId: 'id-1' } }),
        item({ selectionKey: '1:2:c3', resolution: { status: 'resolved', characterId: 'id-2' } }),
      ],
    }
    const twoResolvedMatches = groupExistingMatches(twoResolvedSameNameGroup, [
      { characterId: 'id-1', name: '林岚', role: 'protagonist' },
      { characterId: 'id-2', name: '林岚', role: 'antagonist' },
    ])
    expect(formatExistingMatchClue(twoResolvedMatches, zhText)).toBe('匹配已有角色：林岚（主角）、林岚（反派）')
    expect(formatExistingMatchClue(twoResolvedMatches, enText)).toBe('Matches existing: 林岚 (Protagonist), 林岚 (Antagonist)')
    expect(formatExistingMatchClue(twoResolvedMatches, jaText)).toBe('既存の人物に一致：林岚（主人公）、林岚（敵対者）')
  })

  it('detects static field differences and relationship-only differences', () => {
    const fieldDiffGroup: MaterialCharacterGroup = {
      selectionKey: '1:1:c1',
      identical: false,
      hasMatch: false,
      items: [
        item({ selectionKey: '1:1:c1', fields: { name: '周岚', role: 'protagonist', background: '旧港测绘师' } }),
        item({ selectionKey: '1:2:c1', fields: { name: '周岚', role: 'supporting', background: '北堤守夜人', notes: '持有钥匙' } }),
      ],
    }
    const diffFields = groupDifferingFields(fieldDiffGroup)
    expect(diffFields).toEqual(['role', 'background', 'notes'])
    expect(formatDifferingFieldsLabel(diffFields, zhText)).toBe('存在字段差异：角色定位、背景、备注')
    expect(formatDifferingFieldsLabel(diffFields, enText)).toBe('Differing fields: Role, Background, Notes')
    expect(formatDifferingFieldsLabel(diffFields, jaText)).toBe('差分項目：役割・背景・メモ')

    const relOnlyGroup: MaterialCharacterGroup = {
      selectionKey: '1:1:c1',
      identical: false,
      hasMatch: false,
      items: [
        item({ selectionKey: '1:1:c1', relationships: [{ targetName: '林岚', relation: '搭档' }] }),
        item({ selectionKey: '1:2:c1', relationships: [{ targetName: '林岚', relation: '旧识' }] }),
      ],
    }
    expect(groupDifferingFields(relOnlyGroup)).toEqual(['relationships'])
    expect(formatDifferingFieldsLabel([], zhText)).toBe('各条内容存在差异')
  })
})
