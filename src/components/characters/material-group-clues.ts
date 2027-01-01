import type { LocalizedText } from '../../i18n/core'
import type { CharacterProposalChoices } from '../../services/character-proposal-choices'
import type { MaterialCharacterGroup } from '../../shared/material-character-groups'

export type MaterialGroupDiffField =
  | 'role'
  | 'gender'
  | 'age'
  | 'appearance'
  | 'personality'
  | 'background'
  | 'abilities'
  | 'motivation'
  | 'arc'
  | 'notes'
  | 'relationships'

const STATIC_DIFF_FIELDS: readonly Exclude<MaterialGroupDiffField, 'relationships'>[] = [
  'role', 'gender', 'age', 'appearance', 'personality',
  'background', 'abilities', 'motivation', 'arc', 'notes',
]

const DIFF_FIELD_LABELS: Record<MaterialGroupDiffField, readonly [string, string, string]> = {
  role: ['角色定位', 'Role', '役割'],
  gender: ['性别', 'Gender', '性別'],
  age: ['年龄', 'Age', '年齢'],
  appearance: ['外貌', 'Appearance', '外見'],
  personality: ['性格', 'Personality', '性格'],
  background: ['背景', 'Background', '背景'],
  abilities: ['能力', 'Abilities', '能力'],
  motivation: ['动机', 'Motivation', '動機'],
  arc: ['弧光', 'Arc', '成長の軌跡'],
  notes: ['备注', 'Notes', 'メモ'],
  relationships: ['人物关系', 'Relationships', '関係性'],
}

export interface MaterialGroupMatchClues {
  resolvedNames: string[]
  candidateNames: string[]
}

export function groupExistingMatches(
  group: MaterialCharacterGroup,
  identities: CharacterProposalChoices['identities'],
): MaterialGroupMatchClues {
  const resolvedSet = new Set<string>()
  const candidateSet = new Set<string>()
  const nameById = new Map(identities.map(identity => [identity.characterId, identity.name]))
  for (const item of group.items) {
    if (item.resolution.status === 'resolved') {
      const name = nameById.get(item.resolution.characterId)
      if (name) resolvedSet.add(name)
      continue
    }
    for (const characterId of item.resolution.candidateIds) {
      const name = nameById.get(characterId)
      if (name) candidateSet.add(name)
    }
  }
  for (const name of resolvedSet) candidateSet.delete(name)
  return {
    resolvedNames: [...resolvedSet],
    candidateNames: [...candidateSet],
  }
}

function relationshipSignature(groupItem: MaterialCharacterGroup['items'][number]): string {
  return JSON.stringify(
    groupItem.relationships
      .map(edge => [edge.targetName?.trim() ?? '', edge.relation])
      .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])),
  )
}

export function groupDifferingFields(group: MaterialCharacterGroup): MaterialGroupDiffField[] {
  if (group.identical) return []
  const differing: MaterialGroupDiffField[] = []
  for (const field of STATIC_DIFF_FIELDS) {
    const values = new Set(group.items.map(item => item.fields[field]?.trim() ?? ''))
    if (values.size > 1) differing.push(field)
  }
  const relationSignatures = new Set(group.items.map(relationshipSignature))
  if (relationSignatures.size > 1) differing.push('relationships')
  return differing
}

export function formatDifferingFieldsLabel(
  fields: readonly MaterialGroupDiffField[],
  text: LocalizedText,
): string {
  if (!fields.length) {
    return text('各条内容存在差异', 'Candidates have differing details', '各候補の内容に差分があります')
  }
  const labels = fields.map(field => text(...DIFF_FIELD_LABELS[field]))
  return text(
    `存在字段差异：${labels.join('、')}`,
    `Differing fields: ${labels.join(', ')}`,
    `差分項目：${labels.join('・')}`,
  )
}

export function formatExistingMatchClue(
  matches: MaterialGroupMatchClues,
  text: LocalizedText,
): string {
  const { resolvedNames, candidateNames } = matches
  if (resolvedNames.length > 0 && candidateNames.length > 0) {
    return text(
      `匹配已有角色：${resolvedNames.join('、')}；可能匹配：${candidateNames.join('、')}`,
      `Matches existing: ${resolvedNames.join(', ')}; possible: ${candidateNames.join(', ')}`,
      `既存の人物に一致：${resolvedNames.join('、')}／候補：${candidateNames.join('、')}`,
    )
  }
  if (resolvedNames.length > 0) {
    return text(
      `匹配已有角色：${resolvedNames.join('、')}`,
      `Matches existing: ${resolvedNames.join(', ')}`,
      `既存の人物に一致：${resolvedNames.join('、')}`,
    )
  }
  if (candidateNames.length > 0) {
    return text(
      `可能匹配已有角色：${candidateNames.join('、')}`,
      `Possible existing match: ${candidateNames.join(', ')}`,
      `既存の人物候補：${candidateNames.join('、')}`,
    )
  }
  return text(
    '匹配已有角色，建议合并前核对',
    'Matches an existing character. Review before merging.',
    '既存の人物に一致します。統合前に確認してください',
  )
}
