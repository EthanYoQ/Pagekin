import type { LocalizedText } from '../../i18n/core'
import type { CharacterProposalChoices } from '../../services/character-proposal-choices'
import { CHARACTER_ROLE_LABELS, tryNormalizeCharacterRole } from '../../shared/character-role'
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

export interface MaterialGroupMatchIdentity {
  characterId: string
  name: string
  role?: string
}

export interface MaterialGroupMatchClues {
  resolved: MaterialGroupMatchIdentity[]
  candidates: MaterialGroupMatchIdentity[]
}

export function groupExistingMatches(
  group: MaterialCharacterGroup,
  identities: CharacterProposalChoices['identities'],
): MaterialGroupMatchClues {
  const resolved = new Map<string, MaterialGroupMatchIdentity>()
  const candidates = new Map<string, MaterialGroupMatchIdentity>()
  const identityById = new Map(identities.map(identity => [identity.characterId, identity]))
  for (const item of group.items) {
    if (item.resolution.status === 'resolved') {
      const identity = identityById.get(item.resolution.characterId)
      if (identity?.name.trim()) resolved.set(identity.characterId, identity)
      continue
    }
    for (const characterId of item.resolution.candidateIds) {
      const identity = identityById.get(characterId)
      if (identity?.name.trim()) candidates.set(identity.characterId, identity)
    }
  }
  for (const characterId of resolved.keys()) candidates.delete(characterId)
  return {
    resolved: [...resolved.values()],
    candidates: [...candidates.values()],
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

export function identityShortId(characterId: string): string {
  return characterId.slice(-8)
}

function formatMatchIdentityLabels(
  matches: MaterialGroupMatchClues,
  text: LocalizedText,
  allIdentities?: readonly MaterialGroupMatchIdentity[],
): { resolvedNames: string[]; candidateNames: string[] } {
  const scopeById = new Map<string, MaterialGroupMatchIdentity>()
  for (const entry of allIdentities ?? []) {
    if (entry.name.trim()) scopeById.set(entry.characterId, entry)
  }
  for (const entry of [...matches.resolved, ...matches.candidates]) {
    if (entry.name.trim()) scopeById.set(entry.characterId, entry)
  }
  const nameCounts = new Map<string, number>()
  const nameRoleCounts = new Map<string, number>()
  for (const entry of scopeById.values()) {
    const nameKey = entry.name.trim()
    nameCounts.set(nameKey, (nameCounts.get(nameKey) ?? 0) + 1)
    const roleKey = tryNormalizeCharacterRole(entry.role) ?? ''
    const compositeKey = `${nameKey}\0${roleKey}`
    nameRoleCounts.set(compositeKey, (nameRoleCounts.get(compositeKey) ?? 0) + 1)
  }

  const formatEntry = (entry: MaterialGroupMatchIdentity): string => {
    const name = entry.name.trim()
    if ((nameCounts.get(name) ?? 0) <= 1) return name

    const normalizedRole = tryNormalizeCharacterRole(entry.role)
    const shortId = identityShortId(entry.characterId)
    if (!normalizedRole) {
      return text(
        `${name}（${shortId}）`,
        `${name} (${shortId})`,
        `${name}（${shortId}）`,
      )
    }
    const { zhCN, enUS, jaJP } = CHARACTER_ROLE_LABELS[normalizedRole]
    const role = text(zhCN, enUS, jaJP)
    const compositeKey = `${name}\0${normalizedRole}`
    if ((nameRoleCounts.get(compositeKey) ?? 0) === 1) {
      return text(`${name}（${role}）`, `${name} (${role})`, `${name}（${role}）`)
    }
    return text(
      `${name}（${role} · ${shortId}）`,
      `${name} (${role} · ${shortId})`,
      `${name}（${role}・${shortId}）`,
    )
  }

  return {
    resolvedNames: matches.resolved.map(formatEntry),
    candidateNames: matches.candidates.map(formatEntry),
  }
}

export function formatExistingMatchClue(
  matches: MaterialGroupMatchClues,
  text: LocalizedText,
  allIdentities?: readonly MaterialGroupMatchIdentity[],
): string {
  const { resolvedNames, candidateNames } = formatMatchIdentityLabels(matches, text, allIdentities)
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
