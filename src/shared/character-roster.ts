import { CHARACTER_ROLES, type CharacterRole } from './character-role'
import type { FinalizedSourceIdentity } from './finalized-continuity'

export const CHARACTER_ROSTER_SCHEMA_VERSION = 1 as const

export const CHARACTER_ROSTER_ROLES = CHARACTER_ROLES

export type CharacterRosterRole = CharacterRole

export const CHARACTER_CONTEXT_INCLUSIONS = ['always', 'on_mention', 'never'] as const

export type CharacterContextInclusion = typeof CHARACTER_CONTEXT_INCLUSIONS[number]

export const DEFAULT_CHARACTER_CONTEXT_INCLUSION: CharacterContextInclusion = 'on_mention'

export function isCharacterContextInclusion(value: unknown): value is CharacterContextInclusion {
  return typeof value === 'string' && (CHARACTER_CONTEXT_INCLUSIONS as readonly string[]).includes(value)
}

export function normalizeCharacterContextInclusion(value: unknown): CharacterContextInclusion {
  return isCharacterContextInclusion(value) ? value : DEFAULT_CHARACTER_CONTEXT_INCLUSION
}

export function storedCharacterContextInclusion(value: unknown): CharacterContextInclusion | undefined {
  return isCharacterContextInclusion(value) && value !== DEFAULT_CHARACTER_CONTEXT_INCLUSION
    ? value
    : undefined
}

export function characterRosterIdentityKey(name: string): string {
  return name.trim().toLocaleLowerCase('en-US')
}

export function normalizeCharacterAliases(raw: unknown, primaryName: string): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const primaryKey = characterRosterIdentityKey(primaryName)
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    const key = characterRosterIdentityKey(trimmed)
    if (key === primaryKey || seen.has(key)) continue
    seen.add(key)
    normalized.push(trimmed)
  }
  return normalized.length > 0 ? normalized : undefined
}

export type CharacterRosterMigrationState =
  | 'empty'
  | 'legacy_cards_preserved'
  | 'legacy_markdown_pending'
  | 'ready'

export type CharacterRosterStatus =
  | 'empty'
  | 'ready'
  | 'legacy_repair_required'
  | 'inconsistent'

export function isCharacterRosterReadable<T extends { status: string }>(
  roster: T | null | undefined,
): roster is T {
  return roster != null && (roster.status === 'ready' || roster.status === 'empty')
}

export interface CharacterRosterRelationship {
  targetCharacterId?: string
  target: string
  relation: string
}

export const CHARACTER_STATE_TEXT_FIELDS = [
  'location',
  'powerLevel',
  'physicalState',
  'mentalState',
  'keyItems',
  'recentEvents',
] as const

export type CharacterStateTextField = typeof CHARACTER_STATE_TEXT_FIELDS[number]

export type CharacterStateFieldProvenance =
  | { kind: 'author'; chapterNumber: number }
  | { kind: 'derived'; source: FinalizedSourceIdentity }
  | { kind: 'legacy' }

export interface CharacterRosterCharacterState {
  location: string
  powerLevel: string
  physicalState: string
  mentalState: string
  keyItems: string
  recentEvents: string
  updatedAtChapter: number
  provenance?: Partial<Record<CharacterStateTextField, CharacterStateFieldProvenance>>
}

export interface CharacterRosterEntry {
  characterId?: string
  name: string
  aliases?: string[]
  contextInclusion?: CharacterContextInclusion
  role: CharacterRosterRole
  gender: string
  age: string
  appearance: string
  personality: string
  background: string
  abilities: string
  motivation: string
  relationships: CharacterRosterRelationship[]
  arc: string
  notes: string
  currentState?: CharacterRosterCharacterState
  legacyRelationshipNotes?: string
}

export interface CharacterRosterSnapshot {
  identityRevision?: number
  aliases?: import('./character-proposal').CharacterIdentitySnapshot['aliases']
  schemaVersion: typeof CHARACTER_ROSTER_SCHEMA_VERSION
  revision: number
  migrationState: CharacterRosterMigrationState
  status: CharacterRosterStatus
  entries: CharacterRosterEntry[]
  currentDerivedFields?: Record<string, CharacterStateTextField[]>
  renderedMarkdown: string
  projectionHash: string
  factHash: string
  nameOnlyFactHash: string
  legacyMarkdown?: string
}

export type CharacterRosterCommitIntent = 'manual_edit'

export interface CharacterRosterRename {
  characterId?: string
  originalName: string
  newName: string
}

export interface CharacterRosterCommitRequest {
  expectedIdentityRevision?: number
  generationRunHandle?: import('../services/generation/generation-runtime').MainGenerationRunHandle
  operationId: string
  expectedRevision: number
  schemaVersion: typeof CHARACTER_ROSTER_SCHEMA_VERSION
  entries: CharacterRosterEntry[]
  intent?: CharacterRosterCommitIntent
  source?: FinalizedSourceIdentity
  renames?: CharacterRosterRename[]
  stateEffectiveChapter?: number
}

export const CHARACTER_RENAME_CORE_FIELDS = [
  'coreOutline',
  'worldSetting',
  'protagonistProfile',
  'premise',
  'worldbuilding',
  'synopsis',
  'globalGuidance',
] as const

export type CharacterRenameCoreField = typeof CHARACTER_RENAME_CORE_FIELDS[number]

export interface CharacterRenameRecord {
  characterId: string
  previousName: string
  newName: string
}

export interface CharacterRenameRemnants {
  blueprintProseChapters: number[]
  coreFields: CharacterRenameCoreField[]
  characterProfileCount: number
  finalizedChapters: number[]
  draftChapters: number[]
  continuityChapters: number[]
}

export interface CharacterRenameImpact {
  renames: CharacterRenameRecord[]
  syncedBlueprintChapters: number[]
  syncedCharactersFieldCount: number
  syncedPovFieldCount: number
  skippedAmbiguousBlueprintChapters: number[]
  remnants: CharacterRenameRemnants
}

export function hasCharacterRenameImpact(impact: CharacterRenameImpact | null | undefined): boolean {
  if (!impact || impact.renames.length === 0) return false
  return impact.syncedBlueprintChapters.length > 0
    || impact.skippedAmbiguousBlueprintChapters.length > 0
    || impact.remnants.blueprintProseChapters.length > 0
    || impact.remnants.coreFields.length > 0
    || impact.remnants.characterProfileCount > 0
    || impact.remnants.finalizedChapters.length > 0
    || impact.remnants.draftChapters.length > 0
    || impact.remnants.continuityChapters.length > 0
}

export interface BlueprintStructuredCharacterFields {
  chapterNumber: number
  characters: string[]
  povCharacter?: string
}

export interface BlueprintRenameReconcileInput<T extends BlueprintStructuredCharacterFields> {
  local: T
  saved?: T
  remote?: T
  renames: readonly CharacterRenameRecord[]
  skippedAmbiguous?: boolean
  postActiveEntries?: readonly { characterId?: string; name: string; aliases?: readonly string[] }[]
}

function collectBlueprintCharacterKeys(item: BlueprintStructuredCharacterFields | undefined): Set<string> {
  const keys = new Set<string>()
  if (!item) return keys
  for (const name of item.characters) {
    const key = characterRosterIdentityKey(name)
    if (key) keys.add(key)
  }
  const povKey = characterRosterIdentityKey(item.povCharacter ?? '')
  if (povKey) keys.add(povKey)
  return keys
}

export function reconcileBlueprintDraftForCharacterRename<T extends BlueprintStructuredCharacterFields>({
  local,
  saved,
  remote,
  renames,
  skippedAmbiguous = false,
  postActiveEntries,
}: BlueprintRenameReconcileInput<T>): T {
  const validRenames = renames.flatMap(item => {
    const oldTrimmed = item.previousName.trim()
    const newTrimmed = item.newName.trim()
    if (!oldTrimmed || !newTrimmed || oldTrimmed === newTrimmed) return []
    return [{
      characterId: item.characterId,
      oldTrimmed,
      newTrimmed,
      oldKey: characterRosterIdentityKey(oldTrimmed),
      newKey: characterRosterIdentityKey(newTrimmed),
    }]
  })
  const oldKeyCounts = new Map<string, number>()
  const newKeyCounts = new Map<string, number>()
  const renameTargetByNewKey = new Map<string, Set<string>>()
  for (const item of validRenames) {
    oldKeyCounts.set(item.oldKey, (oldKeyCounts.get(item.oldKey) ?? 0) + 1)
    newKeyCounts.set(item.newKey, (newKeyCounts.get(item.newKey) ?? 0) + 1)
    const targets = renameTargetByNewKey.get(item.newKey)
    if (targets) targets.add(item.characterId)
    else renameTargetByNewKey.set(item.newKey, new Set([item.characterId]))
  }
  const postOwners = postActiveEntries ? new Map<string, Set<string>>() : null
  if (postOwners && postActiveEntries) {
    const addOwner = (key: string, id: string) => {
      if (!key) return
      const owners = postOwners.get(key)
      if (owners) owners.add(id)
      else postOwners.set(key, new Set([id]))
    }
    postActiveEntries.forEach((entry, index) => {
      const id = entry.characterId || `__entry:${index}`
      addOwner(characterRosterIdentityKey(entry.name), id)
      for (const alias of entry.aliases ?? []) addOwner(characterRosterIdentityKey(alias), id)
    })
  }
  const savedKeys = collectBlueprintCharacterKeys(saved)
  const remoteKeys = collectBlueprintCharacterKeys(remote)
  const exact = new Map<string, string>()
  const byKey = new Map<string, string>()
  for (const item of validRenames) {
    if ((oldKeyCounts.get(item.oldKey) ?? 0) > 1 || (newKeyCounts.get(item.newKey) ?? 0) > 1) continue
    if (postOwners) {
      const targetOwners = postOwners.get(item.newKey)
      if (targetOwners && [...targetOwners].some(id => id !== item.characterId)) continue
      if (item.oldKey !== item.newKey) {
        const oldOwners = postOwners.get(item.oldKey)
        const incoming = renameTargetByNewKey.get(item.oldKey)
        if (oldOwners && [...oldOwners].some(id => id !== item.characterId && !incoming?.has(id))) continue
      }
    }
    if (remote && item.oldKey !== item.newKey && !renameTargetByNewKey.has(item.oldKey)) {
      if ((saved ? savedKeys.has(item.oldKey) : skippedAmbiguous) && remoteKeys.has(item.oldKey)) continue
    }
    exact.set(item.oldTrimmed, item.newTrimmed)
    byKey.set(item.oldKey, item.newTrimmed)
  }
  if (saved && remote) {
    const learnDiff = (before: string | undefined, after: string | undefined) => {
      const from = (before ?? '').trim(), to = (after ?? '').trim()
      const fromKey = characterRosterIdentityKey(from), toKey = characterRosterIdentityKey(to)
      if (!from || !to || from === to || !renameTargetByNewKey.has(toKey)
        || exact.has(from) || byKey.has(fromKey) || remoteKeys.has(fromKey)) return
      exact.set(from, to)
      byKey.set(fromKey, to)
    }
    if (saved.characters.length === remote.characters.length) {
      saved.characters.forEach((name, index) => learnDiff(name, remote.characters[index]))
    }
    learnDiff(saved.povCharacter, remote.povCharacter)
  }
  const mapName = (raw: string): string => {
    const trimmed = raw.trim()
    if (!trimmed) return raw
    return exact.get(trimmed) ?? byKey.get(characterRosterIdentityKey(trimmed)) ?? raw
  }
  const sameCharacters = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((name, index) => name === b[index])
  let nextCharacters = local.characters
  if (remote && saved && sameCharacters(local.characters, saved.characters)) {
    nextCharacters = [...remote.characters]
  } else {
    let changed = false
    const mapped = local.characters.map(name => {
      const resolved = mapName(name)
      if (resolved !== name) changed = true
      return resolved
    })
    if (changed) nextCharacters = [...new Set(mapped)]
  }
  const povOf = (item: { povCharacter?: string }) => (item.povCharacter ?? '').trim()
  let nextPov = local.povCharacter
  if (remote && saved && povOf(local) === povOf(saved)) {
    nextPov = remote.povCharacter
  } else if (typeof local.povCharacter === 'string' && local.povCharacter.trim()) {
    nextPov = mapName(local.povCharacter)
  }
  if (nextCharacters === local.characters && nextPov === local.povCharacter) return local
  return {
    ...local,
    characters: nextCharacters,
    ...(nextPov === local.povCharacter ? {} : { povCharacter: nextPov }),
  }
}

export interface CharacterRosterCommitReceipt {
  created?: { selectionKey: string; characterId: string }[]
  operationId: string
  payloadHash: string
  revision: number
  idempotent: boolean
  snapshot: CharacterRosterSnapshot
  renameImpact?: CharacterRenameImpact
}
