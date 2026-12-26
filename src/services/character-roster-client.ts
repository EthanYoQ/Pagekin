import type { CharacterData } from '../../electron/repositories/character-repository'
import {
  DEFAULT_CHARACTER_CONTEXT_INCLUSION,
  normalizeCharacterAliases,
  type CharacterRosterEntry,
  type CharacterRosterRelationship,
} from '../shared/character-roster'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseStructuredRelationships(value: string): CharacterRosterRelationship[] | null {
  const text = value.trim()
  if (!text) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (Array.isArray(parsed)) {
    const relationships: CharacterRosterRelationship[] = []
    for (const raw of parsed) {
      if (!isRecord(raw) || typeof raw.target !== 'string' || typeof raw.relation !== 'string') return null
      relationships.push({ target: raw.target.trim(), relation: raw.relation.trim(), ...(typeof raw.targetCharacterId === 'string' ? { targetCharacterId: raw.targetCharacterId } : {}) })
    }
    return relationships
  }
  if (!isRecord(parsed) || 'target' in parsed || 'relation' in parsed) return null
  return Object.entries(parsed).flatMap(([target, relation]) => (
    target.trim() && typeof relation === 'string' && relation.trim()
      ? [{ target: target.trim(), relation: relation.trim() }]
      : []
  ))
}

export function characterRosterEntryFromCard(card: CharacterData): CharacterRosterEntry {
  const relationships = parseStructuredRelationships(card.relationships)
  const name = card.name.trim()
  const aliases = normalizeCharacterAliases(card.aliases, name)
  const contextInclusion = card.contextInclusion && card.contextInclusion !== DEFAULT_CHARACTER_CONTEXT_INCLUSION
    ? card.contextInclusion
    : undefined
  return {
    characterId: card.characterId,
    name,
    ...(aliases ? { aliases } : {}),
    ...(contextInclusion ? { contextInclusion } : {}),
    role: card.role,
    gender: card.gender,
    age: card.age,
    appearance: card.appearance,
    personality: card.personality,
    background: card.background,
    abilities: card.abilities,
    motivation: card.motivation,
    relationships: relationships ?? [],
    arc: card.arc,
    notes: card.notes,
    ...(card.currentState ? { currentState: card.currentState } : {}),
    ...(relationships === null && card.relationships.trim()
      ? { legacyRelationshipNotes: card.relationships.trim() }
      : {}),
  }
}

export function characterCardFromRosterEntry(entry: CharacterRosterEntry): CharacterData {
  const aliases = normalizeCharacterAliases(entry.aliases, entry.name)
  const contextInclusion = entry.contextInclusion && entry.contextInclusion !== DEFAULT_CHARACTER_CONTEXT_INCLUSION
    ? entry.contextInclusion
    : undefined
  return {
    characterId: entry.characterId,
    name: entry.name,
    ...(aliases ? { aliases } : {}),
    ...(contextInclusion ? { contextInclusion } : {}),
    role: entry.role,
    gender: entry.gender,
    age: entry.age,
    appearance: entry.appearance,
    personality: entry.personality,
    background: entry.background,
    abilities: entry.abilities,
    motivation: entry.motivation,
    relationships: entry.relationships.length > 0 ? JSON.stringify(entry.relationships) : entry.legacyRelationshipNotes ?? '',
    arc: entry.arc,
    notes: entry.notes,
    ...(entry.currentState ? { currentState: entry.currentState } : {}),
  }
}

export function characterRosterEntriesFromCards(cards: readonly CharacterData[]): CharacterRosterEntry[] {
  return cards.map(characterRosterEntryFromCard)
}
