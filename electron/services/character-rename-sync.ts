import type Database from 'better-sqlite3'
import {
  CHARACTER_RENAME_CORE_FIELDS,
  characterRosterIdentityKey,
  type CharacterRenameCoreField,
  type CharacterRenameImpact,
  type CharacterRenameRecord,
} from '../../src/shared/character-roster'
import { WORKING_DRAFT_STATUS_SQL } from '../../src/shared/draft-status'

const ASCII_TERM_PATTERN = /^[A-Za-z0-9 _'-]+$/u

export interface PreCommitCharacterAliasRow {
  characterId: string
  name: string
  sourceKey: string
  validThrough: number | null
}

export interface CharacterRenameSyncContext {
  renames: readonly CharacterRenameRecord[]
  preActiveCharacters: readonly { characterId: string; name: string; aliases?: readonly string[] }[]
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
  ['coreOutline', 'core_outline'], ['worldSetting', 'world_setting'], ['protagonistProfile', 'protagonist_profile'],
  ['premise', 'premise'], ['worldbuilding', 'worldbuilding'], ['synopsis', 'synopsis'], ['globalGuidance', 'global_guidance'],
]
const CONTINUITY_COLUMNS = ['character_states', 'continuity_facts', 'character_state_candidates', 'chapter_notes'] as const

function hasOtherOwner(owners: ReadonlySet<string> | undefined, characterId: string): boolean {
  if (!owners) return false
  for (const owner of owners) if (owner !== characterId) return true
  return false
}

function hasRelation(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')").get(name))
}

function addOwner(map: Map<string, Set<string>>, key: string, characterId: string): void {
  if (!key) return
  const owners = map.get(key)
  if (owners) owners.add(characterId)
  else map.set(key, new Set([characterId]))
}

function collectActiveOwners(entries: CharacterRenameSyncContext['preActiveCharacters']): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>()
  for (const entry of entries) {
    addOwner(owners, characterRosterIdentityKey(entry.name), entry.characterId)
    for (const alias of entry.aliases ?? []) addOwner(owners, characterRosterIdentityKey(alias), entry.characterId)
  }
  return owners
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function compileRenameRemnantMatchers(renames: readonly CharacterRenameRecord[]): Array<(text: string) => boolean> {
  return renames.flatMap(({ previousName, newName }) => {
    const oldTrimmed = previousName.trim(), newTrimmed = newName.trim()
    if (!oldTrimmed) return []
    if (ASCII_TERM_PATTERN.test(oldTrimmed)) {
      const sameKey = characterRosterIdentityKey(oldTrimmed) === characterRosterIdentityKey(newTrimmed)
      const oldPattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(oldTrimmed)}(?![A-Za-z0-9])`, sameKey ? 'u' : 'iu')
      const stripPattern = !sameKey && newTrimmed && newTrimmed.toLocaleLowerCase('en-US').includes(oldTrimmed.toLocaleLowerCase('en-US'))
        ? new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(newTrimmed)}(?![A-Za-z0-9])`, 'giu')
        : null
      return [(text: string) => Boolean(text) && oldPattern.test(stripPattern ? text.replace(stripPattern, '') : text)]
    }
    const stripNew = newTrimmed && newTrimmed !== oldTrimmed && newTrimmed.includes(oldTrimmed) ? newTrimmed : null
    return [(text: string) => Boolean(text) && (stripNew ? text.replaceAll(stripNew, '') : text).includes(oldTrimmed)]
  })
}

const matchesAnyRemnant = (text: string | null | undefined, matchers: readonly ((value: string) => boolean)[]): boolean =>
  Boolean(text) && matchers.some(match => match(text!))

export function readPreCommitCharacterAliases(db: Database.Database): PreCommitCharacterAliasRow[] {
  const rows = db.prepare('SELECT character_id, name, source_key, valid_through FROM character_aliases').all() as Array<{
    character_id: string; name: string; source_key: string; valid_through: number | null
  }>
  return rows.map(row => ({ characterId: row.character_id, name: row.name, sourceKey: row.source_key, validThrough: row.valid_through }))
}

export function buildBlueprintRenamePlan(context: CharacterRenameSyncContext): BlueprintRenamePlan {
  const preActiveOwners = collectActiveOwners(context.preActiveCharacters)
  const postActiveOwners = collectActiveOwners(context.postActiveCharacters)
  const allAliasOwners = new Map<string, Set<string>>()
  for (const row of context.preAllAliases) addOwner(allAliasOwners, characterRosterIdentityKey(row.name), row.characterId)
  const preAliasesByCharacter = new Map<string, Set<string>>()
  for (const entry of context.preActiveCharacters) {
    const keys = preAliasesByCharacter.get(entry.characterId) ?? new Set<string>()
    for (const alias of entry.aliases ?? []) {
      const aliasKey = characterRosterIdentityKey(alias)
      if (aliasKey) keys.add(aliasKey)
    }
    preAliasesByCharacter.set(entry.characterId, keys)
  }

  const exactReplacements = new Map<string, string>()
  const keyReplacements = new Map<string, string>()
  const ambiguousKeys = new Set<string>()
  const blockedRetainedOwners = new Map<string, Set<string>>()
  const seenCandidateKeys = new Set<string>()
  const activeCandidates: Array<{
    characterId: string
    oldTrimmed: string
    oldKey: string
    newTrimmed: string
    newKey: string
    kind: 'primary' | 'historical'
  }> = []

  const markBlocked = (key: string, characterId: string): void => {
    ambiguousKeys.add(key)
    addOwner(blockedRetainedOwners, key, characterId)
  }

  const markCharacterBlocked = (characterId: string, oldKey: string): void => {
    markBlocked(oldKey, characterId)
    for (const aliasKey of preAliasesByCharacter.get(characterId) ?? []) {
      addOwner(blockedRetainedOwners, aliasKey, characterId)
    }
  }

  for (const rename of context.renames) {
    const oldTrimmed = rename.previousName.trim(), newTrimmed = rename.newName.trim()
    if (!oldTrimmed || !newTrimmed || oldTrimmed === newTrimmed) continue
    const oldKey = characterRosterIdentityKey(oldTrimmed)
    const newKey = characterRosterIdentityKey(newTrimmed)
    const owners = preActiveOwners.get(oldKey)
    if (!owners || owners.size !== 1 || !owners.has(rename.characterId)
      || hasOtherOwner(postActiveOwners.get(newKey), rename.characterId)) {
      markCharacterBlocked(rename.characterId, oldKey)
      continue
    }
    seenCandidateKeys.add(oldKey)
    activeCandidates.push({
      characterId: rename.characterId,
      oldTrimmed,
      oldKey,
      newTrimmed,
      newKey,
      kind: 'primary',
    })
  }

  for (const rename of context.renames) {
    const oldTrimmed = rename.previousName.trim(), newTrimmed = rename.newName.trim()
    if (!oldTrimmed || !newTrimmed || oldTrimmed === newTrimmed) continue
    const oldKey = characterRosterIdentityKey(oldTrimmed)
    const newKey = characterRosterIdentityKey(newTrimmed)
    const targetConflict = hasOtherOwner(postActiveOwners.get(newKey), rename.characterId)
    for (const row of context.preAllAliases) {
      if (row.characterId !== rename.characterId || row.validThrough === null || row.sourceKey.startsWith('alias:')) continue
      const histTrimmed = row.name.trim(), histKey = characterRosterIdentityKey(histTrimmed)
      if (!histTrimmed || histKey === oldKey || histKey === newKey || seenCandidateKeys.has(histKey)) continue
      const ownedByOther = hasOtherOwner(preActiveOwners.get(histKey), rename.characterId)
        || hasOtherOwner(postActiveOwners.get(histKey), rename.characterId)
        || hasOtherOwner(allAliasOwners.get(histKey), rename.characterId)
      if (ownedByOther) {
        markBlocked(histKey, rename.characterId)
        continue
      }
      const owners = allAliasOwners.get(histKey)
      if ((preActiveOwners.get(histKey)?.size ?? 0) > 0 || (postActiveOwners.get(histKey)?.size ?? 0) > 0
        || !owners || owners.size !== 1 || !owners.has(rename.characterId)) continue
      if (targetConflict) {
        markBlocked(histKey, rename.characterId)
        continue
      }
      seenCandidateKeys.add(histKey)
      activeCandidates.push({
        characterId: rename.characterId,
        oldTrimmed: histTrimmed,
        oldKey: histKey,
        newTrimmed,
        newKey,
        kind: 'historical',
      })
    }
  }

  let changed = true
  while (changed) {
    changed = false
    for (let i = activeCandidates.length - 1; i >= 0; i -= 1) {
      const candidate = activeCandidates[i]!
      if (hasOtherOwner(blockedRetainedOwners.get(candidate.newKey), candidate.characterId)) {
        activeCandidates.splice(i, 1)
        if (candidate.kind === 'primary') markCharacterBlocked(candidate.characterId, candidate.oldKey)
        else markBlocked(candidate.oldKey, candidate.characterId)
        changed = true
      }
    }
  }

  for (const candidate of activeCandidates) {
    exactReplacements.set(candidate.oldTrimmed, candidate.newTrimmed)
    keyReplacements.set(candidate.oldKey, candidate.newTrimmed)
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
  return { value: raw, changed: false, ambiguous: plan.ambiguousKeys.has(key) }
}

export function applyBlueprintStructuredRename(characters: readonly string[], povCharacter: string, plan: BlueprintRenamePlan) {
  let charactersChanged = false, ambiguous = false
  const mapped = characters.map(item => {
    const resolved = resolveName(item, plan)
    if (resolved.changed) charactersChanged = true
    if (resolved.ambiguous) ambiguous = true
    return resolved.value
  })
  const nextCharacters = charactersChanged ? [...new Set(mapped)] : [...characters]
  const povResolved = resolveName(povCharacter, plan)
  if (povResolved.ambiguous) ambiguous = true
  return { characters: nextCharacters, povCharacter: povResolved.value, charactersChanged, povChanged: povResolved.changed, ambiguous }
}

function parseCharactersArray(raw: string | null): string[] | null {
  if (!raw || !raw.trim()) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) && parsed.every(item => typeof item === 'string') ? parsed : null
  } catch {
    return null
  }
}

function tableColumns(db: Database.Database, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map(row => row.name))
}

function scanCoreFieldRemnants(db: Database.Database, matchers: readonly ((value: string) => boolean)[]): CharacterRenameCoreField[] {
  const cols = tableColumns(db, 'project_core')
  const present = CORE_COLUMN_MAP.filter(([, column]) => cols.has(column))
  if (present.length === 0) return []
  const row = db.prepare(`SELECT ${present.map(([, column]) => column).join(', ')} FROM project_core WHERE id = 'main'`)
    .get() as Record<string, string | null> | undefined
  if (!row) return []
  const matched = new Set(present.filter(([, column]) => matchesAnyRemnant(row[column], matchers)).map(([field]) => field))
  return CHARACTER_RENAME_CORE_FIELDS.filter(field => matched.has(field))
}

function scanCharacterProfileRemnants(db: Database.Database, matchers: readonly ((value: string) => boolean)[]): number {
  const matchedIds = new Set<string>()
  const rows = db.prepare(`
    SELECT c.character_id, c.appearance, c.personality, c.background, c.abilities, c.motivation, c.arc, c.notes,
      CASE WHEN EXISTS (SELECT 1 FROM character_relationships r WHERE r.source_character_id = c.character_id) THEN '' ELSE c.relationships END AS legacy_relationships,
      c.cs_location, c.cs_power_level, c.cs_physical_state, c.cs_mental_state, c.cs_key_items, c.cs_recent_events
    FROM characters c WHERE c.retired = 0
  `).all() as Array<Record<string, string | null>>
  for (const row of rows) {
    if (row.character_id && Object.entries(row).some(([key, value]) => key !== 'character_id' && matchesAnyRemnant(value, matchers))) {
      matchedIds.add(row.character_id)
    }
  }
  const relationRows = db.prepare(`
    SELECT r.source_character_id, r.relation FROM character_relationships r
    JOIN characters a ON a.character_id = r.source_character_id JOIN characters b ON b.character_id = r.target_character_id
    WHERE a.retired = 0 AND b.retired = 0
  `).all() as Array<{ source_character_id: string; relation: string }>
  for (const row of relationRows) if (matchesAnyRemnant(row.relation, matchers)) matchedIds.add(row.source_character_id)
  return matchedIds.size
}

function scanDraftRemnants(db: Database.Database, matchers: readonly ((value: string) => boolean)[]) {
  if (!hasRelation(db, 'drafts')) {
    return { finalizedChapters: [] as number[], draftChapters: [] as number[] }
  }
  const rows = db.prepare(`
    SELECT d.chapter_number, d.status, c.body FROM drafts d JOIN contents c ON c.id = d.content_id
    WHERE d.status = 'finalized' OR (
      d.status IN (${WORKING_DRAFT_STATUS_SQL})
      AND d.version = (SELECT MAX(d2.version) FROM drafts d2 WHERE d2.chapter_number = d.chapter_number AND d2.status IN (${WORKING_DRAFT_STATUS_SQL}))
      AND NOT EXISTS (SELECT 1 FROM drafts df WHERE df.chapter_number = d.chapter_number AND df.status = 'finalized' AND df.version >= d.version)
    )
    ORDER BY d.chapter_number ASC
  `).all() as Array<{ chapter_number: number; status: string; body: string }>
  const finalized = new Set<number>(), working = new Set<number>()
  for (const row of rows) {
    if (!matchesAnyRemnant(row.body, matchers)) continue
    if (row.status === 'finalized') finalized.add(row.chapter_number)
    else working.add(row.chapter_number)
  }
  return { finalizedChapters: [...finalized].sort((a, b) => a - b), draftChapters: [...working].sort((a, b) => a - b) }
}

function scanContinuityRemnants(db: Database.Database, matchers: readonly ((value: string) => boolean)[]): number[] {
  if (!hasRelation(db, 'summary_snapshots')) return []
  const cols = tableColumns(db, 'summary_snapshots')
  const present = CONTINUITY_COLUMNS.filter(column => cols.has(column))
  if (!cols.has('chapter_number') || present.length === 0) return []
  const filterDrafts = cols.has('draft_id') && hasRelation(db, 'drafts')
  const sql = filterDrafts
    ? `SELECT s.chapter_number, ${present.map(column => `s.${column}`).join(', ')} FROM summary_snapshots s
       WHERE s.draft_id IS NULL OR EXISTS (
         SELECT 1 FROM drafts d WHERE d.id = s.draft_id AND d.status <> 'deleted'
           AND (d.status = 'finalized' OR NOT EXISTS (SELECT 1 FROM drafts df WHERE df.chapter_number = d.chapter_number AND df.status = 'finalized'))
       )
       ORDER BY s.chapter_number ASC`
    : `SELECT chapter_number, ${present.join(', ')} FROM summary_snapshots ORDER BY chapter_number ASC`
  const rows = db.prepare(sql).all() as Array<Record<string, unknown>>
  const matched = new Set<number>()
  for (const row of rows) {
    const chapter = row.chapter_number
    if (typeof chapter !== 'number' || !Number.isInteger(chapter)) continue
    if (present.some(column => typeof row[column] === 'string' && matchesAnyRemnant(row[column], matchers))) {
      matched.add(chapter)
    }
  }
  return [...matched].sort((a, b) => a - b)
}

export function syncRenamedCharactersInBlueprintsAndScanImpact(
  db: Database.Database,
  context: CharacterRenameSyncContext,
): CharacterRenameImpact {
  const renames = context.renames
    .map(item => ({ characterId: item.characterId, previousName: item.previousName.trim(), newName: item.newName.trim() }))
    .filter(item => item.previousName && item.newName && item.previousName !== item.newName)
  const plan = buildBlueprintRenamePlan({ ...context, renames })
  const matchers = compileRenameRemnantMatchers(renames)

  const syncedBlueprintChapters: number[] = []
  const skippedAmbiguousBlueprintChapters: number[] = []
  const blueprintProseChapters: number[] = []
  let syncedCharactersFieldCount = 0, syncedPovFieldCount = 0

  const bpCols = tableColumns(db, 'blueprints')
  if (bpCols.size > 0) {
    const hasBridge = bpCols.has('pov_character') && bpCols.has('start_state') && bpCols.has('end_state') && bpCols.has('must_avoid')
    const selectSql = hasBridge
      ? 'SELECT chapter_number, title, purpose, key_events, characters, suspense_hook, user_guidance, start_state, end_state, must_avoid, pov_character, notes FROM blueprints ORDER BY chapter_number ASC'
      : 'SELECT chapter_number, title, purpose, key_events, characters, suspense_hook, user_guidance, notes FROM blueprints ORDER BY chapter_number ASC'
    const updateBoth = hasBridge ? db.prepare("UPDATE blueprints SET characters = ?, pov_character = ?, updated_at = datetime('now') WHERE chapter_number = ?") : null
    const updateChars = db.prepare("UPDATE blueprints SET characters = ?, updated_at = datetime('now') WHERE chapter_number = ?")
    const updatePov = hasBridge ? db.prepare("UPDATE blueprints SET pov_character = ?, updated_at = datetime('now') WHERE chapter_number = ?") : null

    for (const row of db.prepare(selectSql).all() as BlueprintSyncRow[]) {
      const parsed = parseCharactersArray(row.characters)
      const applied = applyBlueprintStructuredRename(parsed ?? [], hasBridge ? (row.pov_character ?? '') : '', plan)
      if (parsed !== null && (applied.charactersChanged || (hasBridge && applied.povChanged))) {
        if (updateBoth) updateBoth.run(JSON.stringify(applied.characters), applied.povCharacter, row.chapter_number)
        else updateChars.run(JSON.stringify(applied.characters), row.chapter_number)
        syncedBlueprintChapters.push(row.chapter_number)
        if (applied.charactersChanged) syncedCharactersFieldCount += 1
        if (hasBridge && applied.povChanged) syncedPovFieldCount += 1
      } else if (parsed === null && updatePov && applied.povChanged) {
        updatePov.run(applied.povCharacter, row.chapter_number)
        syncedBlueprintChapters.push(row.chapter_number)
        syncedPovFieldCount += 1
      }
      if (applied.ambiguous) skippedAmbiguousBlueprintChapters.push(row.chapter_number)
      const prose = [row.title, row.purpose, row.key_events, row.suspense_hook, row.user_guidance, row.notes,
        ...(hasBridge ? [row.start_state, row.end_state, row.must_avoid] : [])]
      if (prose.some(value => matchesAnyRemnant(value, matchers))) blueprintProseChapters.push(row.chapter_number)
    }
  }

  const approvedBlueprintReplacements = Object.fromEntries(
    [...plan.keyReplacements.entries()].sort(([left], [right]) => left.localeCompare(right)),
  )

  return {
    renames,
    approvedBlueprintReplacements,
    syncedBlueprintChapters,
    syncedCharactersFieldCount,
    syncedPovFieldCount,
    skippedAmbiguousBlueprintChapters,
    remnants: {
      blueprintProseChapters,
      coreFields: scanCoreFieldRemnants(db, matchers),
      characterProfileCount: scanCharacterProfileRemnants(db, matchers),
      ...scanDraftRemnants(db, matchers),
      continuityChapters: scanContinuityRemnants(db, matchers),
    },
  }
}
