import type Database from 'better-sqlite3'
import {
  CHARACTER_RENAME_CORE_FIELDS,
  characterRosterIdentityKey,
  type CharacterRenameCoreField,
  type CharacterRenameImpact,
  type CharacterRenameRecord,
  type CharacterRenameRemnants,
} from '../../src/shared/character-roster'
import { WORKING_DRAFT_STATUS_SQL } from '../../src/shared/draft-status'

const ASCII_TERM_PATTERN = /^[A-Za-z0-9 _'-]+$/u

export interface PreCommitCharacterAliasRow {
  characterId: string
  name: string
  sourceKey: string
  validThrough: number | null
}

export interface PreCommitCharacterSnapshot {
  characterId: string
  name: string
  aliases?: readonly string[]
}

export interface CharacterRenameSyncContext {
  renames: readonly CharacterRenameRecord[]
  preActiveCharacters: readonly PreCommitCharacterSnapshot[]
  preAllAliases: readonly PreCommitCharacterAliasRow[]
  postActiveCharacters: readonly { characterId: string; name: string; aliases?: readonly string[] }[]
}

export interface BlueprintRenamePlan {
  exactReplacements: ReadonlyMap<string, string>
  keyReplacements: ReadonlyMap<string, string>
  ambiguousKeys: ReadonlySet<string>
}

interface BlueprintSyncRow {
  chapter_number: number
  title: string | null
  purpose: string | null
  key_events: string | null
  characters: string | null
  suspense_hook: string | null
  user_guidance: string | null
  notes: string | null
  start_state?: string | null
  end_state?: string | null
  must_avoid?: string | null
  pov_character?: string | null
}

const CORE_COLUMN_MAP: ReadonlyArray<readonly [CharacterRenameCoreField, string]> = [
  ['coreOutline', 'core_outline'],
  ['worldSetting', 'world_setting'],
  ['protagonistProfile', 'protagonist_profile'],
  ['premise', 'premise'],
  ['worldbuilding', 'worldbuilding'],
  ['synopsis', 'synopsis'],
  ['globalGuidance', 'global_guidance'],
]

function addOwner(map: Map<string, Set<string>>, key: string, characterId: string): void {
  if (!key) return
  const set = map.get(key)
  if (set) set.add(characterId)
  else map.set(key, new Set([characterId]))
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function compileRenameRemnantMatchers(renames: readonly CharacterRenameRecord[]): Array<(text: string) => boolean> {
  const matchers: Array<(text: string) => boolean> = []
  for (const rename of renames) {
    const oldName = rename.previousName.trim()
    const newName = rename.newName.trim()
    if (!oldName) continue
    if (ASCII_TERM_PATTERN.test(oldName)) {
      const sameKey = characterRosterIdentityKey(oldName) === characterRosterIdentityKey(newName)
      const oldPattern = new RegExp(
        `(?<![A-Za-z0-9])${escapeRegExp(oldName)}(?![A-Za-z0-9])`,
        sameKey ? 'u' : 'iu',
      )
      const stripPattern = !sameKey && newName && newName.toLocaleLowerCase('en-US').includes(oldName.toLocaleLowerCase('en-US'))
        ? new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(newName)}(?![A-Za-z0-9])`, 'giu')
        : null
      matchers.push(text => {
        if (!text) return false
        const candidate = stripPattern ? text.replace(stripPattern, '') : text
        return oldPattern.test(candidate)
      })
    } else {
      const stripNew = newName && newName !== oldName && newName.includes(oldName) ? newName : null
      matchers.push(text => {
        if (!text) return false
        const candidate = stripNew ? text.replaceAll(stripNew, '') : text
        return candidate.includes(oldName)
      })
    }
  }
  return matchers
}

function matchesAnyRemnant(text: string | null | undefined, matchers: readonly ((value: string) => boolean)[]): boolean {
  if (!text) return false
  return matchers.some(match => match(text))
}

export function readPreCommitCharacterAliases(db: Database.Database): PreCommitCharacterAliasRow[] {
  const rows = db.prepare(
    'SELECT character_id, name, source_key, valid_through FROM character_aliases',
  ).all() as Array<{ character_id: string; name: string; source_key: string; valid_through: number | null }>
  return rows.map(row => ({
    characterId: row.character_id,
    name: row.name,
    sourceKey: row.source_key,
    validThrough: row.valid_through,
  }))
}

export function buildBlueprintRenamePlan(context: CharacterRenameSyncContext): BlueprintRenamePlan {
  const preActiveOwnersByKey = new Map<string, Set<string>>()
  for (const entry of context.preActiveCharacters) {
    addOwner(preActiveOwnersByKey, characterRosterIdentityKey(entry.name), entry.characterId)
    for (const alias of entry.aliases ?? []) {
      addOwner(preActiveOwnersByKey, characterRosterIdentityKey(alias), entry.characterId)
    }
  }

  const postActiveOwnersByKey = new Map<string, Set<string>>()
  for (const entry of context.postActiveCharacters) {
    addOwner(postActiveOwnersByKey, characterRosterIdentityKey(entry.name), entry.characterId)
    for (const alias of entry.aliases ?? []) {
      addOwner(postActiveOwnersByKey, characterRosterIdentityKey(alias), entry.characterId)
    }
  }

  const allAliasOwnersByKey = new Map<string, Set<string>>()
  for (const row of context.preAllAliases) {
    addOwner(allAliasOwnersByKey, characterRosterIdentityKey(row.name), row.characterId)
  }

  const exactReplacements = new Map<string, string>()
  const keyReplacements = new Map<string, string>()
  const ambiguousKeys = new Set<string>()

  for (const rename of context.renames) {
    const oldTrimmed = rename.previousName.trim()
    const newTrimmed = rename.newName.trim()
    if (!oldTrimmed || !newTrimmed || oldTrimmed === newTrimmed) continue
    const oldKey = characterRosterIdentityKey(oldTrimmed)
    const preOwners = preActiveOwnersByKey.get(oldKey)
    if (!preOwners || preOwners.size !== 1 || !preOwners.has(rename.characterId)) {
      ambiguousKeys.add(oldKey)
      continue
    }
    exactReplacements.set(oldTrimmed, newTrimmed)
    keyReplacements.set(oldKey, newTrimmed)
  }

  for (const rename of context.renames) {
    const oldKey = characterRosterIdentityKey(rename.previousName)
    const newTrimmed = rename.newName.trim()
    const newKey = characterRosterIdentityKey(newTrimmed)
    if (!newTrimmed) continue
    for (const row of context.preAllAliases) {
      if (row.characterId !== rename.characterId) continue
      if (row.validThrough === null || row.sourceKey.startsWith('alias:')) continue
      const histTrimmed = row.name.trim()
      if (!histTrimmed) continue
      const histKey = characterRosterIdentityKey(histTrimmed)
      if (histKey === oldKey || histKey === newKey) continue
      if ((preActiveOwnersByKey.get(histKey)?.size ?? 0) > 0) continue
      if ((postActiveOwnersByKey.get(histKey)?.size ?? 0) > 0) continue
      const owners = allAliasOwnersByKey.get(histKey)
      if (!owners || owners.size !== 1 || !owners.has(rename.characterId)) continue
      if (keyReplacements.has(histKey)) continue
      exactReplacements.set(histTrimmed, newTrimmed)
      keyReplacements.set(histKey, newTrimmed)
    }
  }

  return { exactReplacements, keyReplacements, ambiguousKeys }
}

function resolveName(raw: string, plan: BlueprintRenamePlan): { value: string; changed: boolean; ambiguous: boolean } {
  const trimmed = raw.trim()
  if (!trimmed) return { value: raw, changed: false, ambiguous: false }
  const exact = plan.exactReplacements.get(trimmed)
  if (exact !== undefined) return { value: exact, changed: exact !== raw, ambiguous: false }
  const key = characterRosterIdentityKey(trimmed)
  const byKey = plan.keyReplacements.get(key)
  if (byKey !== undefined) return { value: byKey, changed: byKey !== raw, ambiguous: false }
  if (plan.ambiguousKeys.has(key)) return { value: raw, changed: false, ambiguous: true }
  return { value: raw, changed: false, ambiguous: false }
}

export function applyBlueprintStructuredRename(
  characters: readonly string[],
  povCharacter: string,
  plan: BlueprintRenamePlan,
): {
  characters: string[]
  povCharacter: string
  charactersChanged: boolean
  povChanged: boolean
  ambiguous: boolean
} {
  let charactersChanged = false
  let ambiguous = false
  const mapped: string[] = []
  for (const item of characters) {
    const resolved = resolveName(item, plan)
    if (resolved.changed) charactersChanged = true
    if (resolved.ambiguous) ambiguous = true
    mapped.push(resolved.value)
  }

  let nextCharacters: string[]
  if (charactersChanged) {
    const seen = new Set<string>()
    nextCharacters = []
    for (const item of mapped) {
      if (seen.has(item)) continue
      seen.add(item)
      nextCharacters.push(item)
    }
  } else {
    nextCharacters = [...characters]
  }

  const povResolved = resolveName(povCharacter, plan)
  if (povResolved.ambiguous) ambiguous = true

  return {
    characters: nextCharacters,
    povCharacter: povResolved.value,
    charactersChanged,
    povChanged: povResolved.changed,
    ambiguous,
  }
}

function parseCharactersArray(raw: string | null): string[] | null {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string')) return null
    return parsed
  } catch {
    return null
  }
}

function tableColumns(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>
  return new Set(rows.map(row => row.name))
}

function scanCoreFieldRemnants(
  db: Database.Database,
  matchers: readonly ((value: string) => boolean)[],
): CharacterRenameCoreField[] {
  const coreCols = tableColumns(db, 'project_core')
  const present = CORE_COLUMN_MAP.filter(([, column]) => coreCols.has(column))
  if (present.length === 0) return []
  const row = db.prepare(
    `SELECT ${present.map(([, column]) => column).join(', ')} FROM project_core WHERE id = 'main'`,
  ).get() as Record<string, string | null> | undefined
  if (!row) return []
  const matched = new Set<CharacterRenameCoreField>()
  for (const [field, column] of present) {
    if (matchesAnyRemnant(row[column], matchers)) matched.add(field)
  }
  return CHARACTER_RENAME_CORE_FIELDS.filter(field => matched.has(field))
}

function scanCharacterProfileRemnants(
  db: Database.Database,
  matchers: readonly ((value: string) => boolean)[],
): number {
  const rows = db.prepare(`
    SELECT c.character_id, c.appearance, c.personality, c.background, c.abilities, c.motivation, c.arc, c.notes,
      CASE
        WHEN EXISTS (SELECT 1 FROM character_relationships r WHERE r.source_character_id = c.character_id) THEN ''
        ELSE c.relationships
      END AS legacy_relationships,
      c.cs_location, c.cs_power_level, c.cs_physical_state, c.cs_mental_state, c.cs_key_items, c.cs_recent_events
    FROM characters c
    WHERE c.retired = 0
  `).all() as Array<Record<string, string | null>>
  const matchedIds = new Set<string>()
  for (const row of rows) {
    const id = row.character_id
    if (!id) continue
    for (const [key, value] of Object.entries(row)) {
      if (key === 'character_id') continue
      if (matchesAnyRemnant(value, matchers)) {
        matchedIds.add(id)
        break
      }
    }
  }
  const relationRows = db.prepare(`
    SELECT r.source_character_id, r.relation
    FROM character_relationships r
    JOIN characters a ON a.character_id = r.source_character_id
    JOIN characters b ON b.character_id = r.target_character_id
    WHERE a.retired = 0 AND b.retired = 0
  `).all() as Array<{ source_character_id: string; relation: string }>
  for (const row of relationRows) {
    if (matchesAnyRemnant(row.relation, matchers)) {
      matchedIds.add(row.source_character_id)
    }
  }
  return matchedIds.size
}

function scanDraftRemnants(
  db: Database.Database,
  matchers: readonly ((value: string) => boolean)[],
): { finalizedChapters: number[]; draftChapters: number[] } {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'drafts' AND type IN ('table', 'view')").get()
  if (!exists) return { finalizedChapters: [], draftChapters: [] }
  const rows = db.prepare(`
    SELECT d.chapter_number, d.status, c.body
    FROM drafts d
    JOIN contents c ON c.id = d.content_id
    WHERE d.status = 'finalized'
       OR (
         d.status IN (${WORKING_DRAFT_STATUS_SQL})
         AND d.version = (
           SELECT MAX(d2.version) FROM drafts d2
           WHERE d2.chapter_number = d.chapter_number
             AND d2.status IN (${WORKING_DRAFT_STATUS_SQL})
         )
         AND NOT EXISTS (
           SELECT 1 FROM drafts df
           WHERE df.chapter_number = d.chapter_number
             AND df.status = 'finalized'
             AND df.version >= d.version
         )
       )
    ORDER BY d.chapter_number ASC
  `).all() as Array<{ chapter_number: number; status: string; body: string }>
  const finalized = new Set<number>()
  const working = new Set<number>()
  for (const row of rows) {
    if (!matchesAnyRemnant(row.body, matchers)) continue
    if (row.status === 'finalized') finalized.add(row.chapter_number)
    else working.add(row.chapter_number)
  }
  return {
    finalizedChapters: [...finalized].sort((a, b) => a - b),
    draftChapters: [...working].sort((a, b) => a - b),
  }
}

export function syncRenamedCharactersInBlueprintsAndScanImpact(
  db: Database.Database,
  context: CharacterRenameSyncContext,
): CharacterRenameImpact {
  const normalizedRenames = context.renames
    .map(item => ({
      characterId: item.characterId,
      previousName: item.previousName.trim(),
      newName: item.newName.trim(),
    }))
    .filter(item => item.previousName && item.newName && item.previousName !== item.newName)

  const plan = buildBlueprintRenamePlan({ ...context, renames: normalizedRenames })
  const matchers = compileRenameRemnantMatchers(normalizedRenames)

  const syncedBlueprintChapters: number[] = []
  const skippedAmbiguousBlueprintChapters: number[] = []
  const blueprintProseChapters: number[] = []
  let syncedCharactersFieldCount = 0
  let syncedPovFieldCount = 0

  const bpCols = tableColumns(db, 'blueprints')
  if (bpCols.size > 0) {
    const hasBridge = bpCols.has('pov_character') && bpCols.has('start_state') && bpCols.has('end_state') && bpCols.has('must_avoid')
    const selectSql = hasBridge
      ? 'SELECT chapter_number, title, purpose, key_events, characters, suspense_hook, user_guidance, start_state, end_state, must_avoid, pov_character, notes FROM blueprints ORDER BY chapter_number ASC'
      : 'SELECT chapter_number, title, purpose, key_events, characters, suspense_hook, user_guidance, notes FROM blueprints ORDER BY chapter_number ASC'
    const updateWithBridge = hasBridge
      ? db.prepare("UPDATE blueprints SET characters = ?, pov_character = ?, updated_at = datetime('now') WHERE chapter_number = ?")
      : null
    const updateCharactersOnly = db.prepare("UPDATE blueprints SET characters = ?, updated_at = datetime('now') WHERE chapter_number = ?")

    const rows = db.prepare(selectSql).all() as BlueprintSyncRow[]
    for (const row of rows) {
      const parsedCharacters = parseCharactersArray(row.characters)
      const currentPov = hasBridge ? (row.pov_character ?? '') : ''
      if (parsedCharacters !== null) {
        const applied = applyBlueprintStructuredRename(parsedCharacters, currentPov, plan)
        if (applied.charactersChanged || (hasBridge && applied.povChanged)) {
          if (updateWithBridge) {
            updateWithBridge.run(JSON.stringify(applied.characters), applied.povCharacter, row.chapter_number)
          } else {
            updateCharactersOnly.run(JSON.stringify(applied.characters), row.chapter_number)
          }
          syncedBlueprintChapters.push(row.chapter_number)
          if (applied.charactersChanged) syncedCharactersFieldCount += 1
          if (hasBridge && applied.povChanged) syncedPovFieldCount += 1
        }
        if (applied.ambiguous) {
          skippedAmbiguousBlueprintChapters.push(row.chapter_number)
        }
      } else if (hasBridge) {
        const povOnly = applyBlueprintStructuredRename([], currentPov, plan)
        if (povOnly.povChanged) {
          db.prepare("UPDATE blueprints SET pov_character = ?, updated_at = datetime('now') WHERE chapter_number = ?")
            .run(povOnly.povCharacter, row.chapter_number)
          syncedBlueprintChapters.push(row.chapter_number)
          syncedPovFieldCount += 1
        }
        if (povOnly.ambiguous) {
          skippedAmbiguousBlueprintChapters.push(row.chapter_number)
        }
      }

      const proseFields = [
        row.title,
        row.purpose,
        row.key_events,
        row.suspense_hook,
        row.user_guidance,
        row.notes,
        ...(hasBridge ? [row.start_state, row.end_state, row.must_avoid] : []),
      ]
      if (proseFields.some(value => matchesAnyRemnant(value, matchers))) {
        blueprintProseChapters.push(row.chapter_number)
      }
    }
  }

  const coreFields = scanCoreFieldRemnants(db, matchers)
  const characterProfileCount = scanCharacterProfileRemnants(db, matchers)
  const { finalizedChapters, draftChapters } = scanDraftRemnants(db, matchers)

  const remnants: CharacterRenameRemnants = {
    blueprintProseChapters,
    coreFields,
    characterProfileCount,
    finalizedChapters,
    draftChapters,
  }

  return {
    renames: normalizedRenames,
    syncedBlueprintChapters,
    syncedCharactersFieldCount,
    syncedPovFieldCount,
    skippedAmbiguousBlueprintChapters,
    remnants,
  }
}
