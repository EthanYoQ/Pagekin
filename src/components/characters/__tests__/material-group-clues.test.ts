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
    expect(matches).toEqual({ resolvedNames: ['林岚'], candidateNames: ['小岚'] })
    expect(formatExistingMatchClue(matches, zhText)).toBe('匹配已有角色：林岚；可能匹配：小岚')
    expect(formatExistingMatchClue(matches, enText)).toBe('Matches existing: 林岚; possible: 小岚')
    expect(formatExistingMatchClue(matches, jaText)).toBe('既存の人物に一致：林岚／候補：小岚')
    expect(formatExistingMatchClue({ resolvedNames: [], candidateNames: ['小岚'] }, zhText)).toBe('可能匹配已有角色：小岚')
    expect(formatExistingMatchClue({ resolvedNames: [], candidateNames: [] }, zhText)).toBe('匹配已有角色，建议合并前核对')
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
