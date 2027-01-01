import { CHARACTER_ROLES, type CharacterRole } from './character-role'
import type { FinalizedSourceIdentity } from './finalized-continuity'
import type { ProjectSessionContext } from './ipc-channels'
import { sameProjectSessionContext } from './project-session-context'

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
  approvedBlueprintReplacements?: Record<string, string>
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
  approvedReplacements?: Readonly<Record<string, string>>
}

export function reconcileBlueprintDraftForCharacterRename<T extends BlueprintStructuredCharacterFields>({
  local,
  saved,
  remote,
  approvedReplacements,
}: BlueprintRenameReconcileInput<T>): T {
  const byKey = new Map<string, string>()
  if (approvedReplacements) {
    for (const [rawKey, target] of Object.entries(approvedReplacements)) {
      const key = characterRosterIdentityKey(rawKey)
      const nextName = target.trim()
      if (key && nextName) byKey.set(key, nextName)
    }
  }
  const mapName = (raw: string): string => {
    const trimmed = raw.trim()
    if (!trimmed) return raw
    return byKey.get(characterRosterIdentityKey(trimmed)) ?? raw
  }
  const sameCharacters = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((name, index) => name === b[index])
  let nextCharacters = local.characters
  if (remote && saved && sameCharacters(local.characters, saved.characters)) {
    nextCharacters = [...remote.characters]
  } else if (byKey.size > 0) {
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
  } else if (byKey.size > 0 && typeof local.povCharacter === 'string' && local.povCharacter.trim()) {
    nextPov = mapName(local.povCharacter)
  }
  if (nextCharacters === local.characters && nextPov === local.povCharacter) return local
  return {
    ...local,
    characters: nextCharacters,
    ...(nextPov === local.povCharacter ? {} : { povCharacter: nextPov }),
  }
}

export interface PendingBlueprintRenameRefreshState {
  readonly projectSession: ProjectSessionContext
  readonly revision: number
  readonly refreshFailed: boolean
  readonly hasStaleMountedEditor: boolean
}

type BlueprintRemoteReconciler = (remoteBlueprints: readonly BlueprintStructuredCharacterFields[]) => void

interface InternalPendingBlueprintRenameSync {
  projectSession: ProjectSessionContext
  revision: number
  staleEditorIds: Set<symbol>
  refreshFailed: boolean
  reconcileWithRemote?: BlueprintRemoteReconciler
}

const mountedBlueprintEditors = new Map<symbol, ProjectSessionContext>()
let pendingBlueprintRenameSync: InternalPendingBlueprintRenameSync | null = null
let pendingBlueprintRenameSnapshot: PendingBlueprintRenameRefreshState | null = null
let blueprintRenameSyncRevision = 0
let blueprintLoadToken = 0
const blueprintRenameSyncListeners = new Set<() => void>()

function publishBlueprintRenameSyncSnapshot(): void {
  pendingBlueprintRenameSnapshot = pendingBlueprintRenameSync
    ? Object.freeze({
        projectSession: pendingBlueprintRenameSync.projectSession,
        revision: pendingBlueprintRenameSync.revision,
        refreshFailed: pendingBlueprintRenameSync.refreshFailed,
        hasStaleMountedEditor: pendingBlueprintRenameSync.staleEditorIds.size > 0,
      })
    : null
  for (const listener of [...blueprintRenameSyncListeners]) listener()
}

export function registerMountedBlueprintEditor(projectSession: ProjectSessionContext): { editorId: symbol; unregister: () => void } {
  const editorId = Symbol('blueprint-editor')
  mountedBlueprintEditors.set(editorId, projectSession)
  return {
    editorId,
    unregister: () => {
      mountedBlueprintEditors.delete(editorId)
      if (!pendingBlueprintRenameSync?.staleEditorIds.delete(editorId)) return
      if (pendingBlueprintRenameSync.staleEditorIds.size === 0 && !pendingBlueprintRenameSync.reconcileWithRemote) {
        pendingBlueprintRenameSync = null
      }
      publishBlueprintRenameSyncSnapshot()
    },
  }
}

export function recordBlueprintRenameRefreshRequired(
  projectSession: ProjectSessionContext,
  reconcileWithRemote: BlueprintRemoteReconciler,
): void {
  const matchingEditors = [...mountedBlueprintEditors.entries()]
    .filter(([, session]) => sameProjectSessionContext(session, projectSession))
    .map(([editorId]) => editorId)
  blueprintRenameSyncRevision += 1
  if (pendingBlueprintRenameSync && sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)) {
    const previous = pendingBlueprintRenameSync.reconcileWithRemote
    for (const editorId of matchingEditors) pendingBlueprintRenameSync.staleEditorIds.add(editorId)
    pendingBlueprintRenameSync.revision = blueprintRenameSyncRevision
    pendingBlueprintRenameSync.refreshFailed = false
    pendingBlueprintRenameSync.reconcileWithRemote = previous
      ? remote => { previous(remote); reconcileWithRemote(remote) }
      : reconcileWithRemote
  } else {
    pendingBlueprintRenameSync = {
      projectSession,
      revision: blueprintRenameSyncRevision,
      staleEditorIds: new Set(matchingEditors),
      refreshFailed: false,
      reconcileWithRemote,
    }
  }
  publishBlueprintRenameSyncSnapshot()
}

export function onDirectoryBlueprintsLoaded(
  projectSession: ProjectSessionContext,
  remoteBlueprints: readonly BlueprintStructuredCharacterFields[],
): number {
  blueprintLoadToken += 1
  if (pendingBlueprintRenameSync && sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)) {
    pendingBlueprintRenameSync.reconcileWithRemote?.(remoteBlueprints)
    if (pendingBlueprintRenameSync.staleEditorIds.size === 0) {
      pendingBlueprintRenameSync = null
      publishBlueprintRenameSyncSnapshot()
    }
  }
  return blueprintLoadToken
}

export function onDirectoryBlueprintsLoadFailed(projectSession: ProjectSessionContext): void {
  if (
    !pendingBlueprintRenameSync
    || !sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)
    || pendingBlueprintRenameSync.staleEditorIds.size === 0
    || pendingBlueprintRenameSync.refreshFailed
  ) return
  pendingBlueprintRenameSync.refreshFailed = true
  publishBlueprintRenameSyncSnapshot()
}

export function acknowledgeBlueprintRenameRefresh(
  projectSession: ProjectSessionContext,
  editorId: symbol,
  revision: number,
): void {
  if (
    !pendingBlueprintRenameSync
    || !sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)
    || pendingBlueprintRenameSync.revision !== revision
  ) return
  if (!pendingBlueprintRenameSync.staleEditorIds.delete(editorId)) return
  if (pendingBlueprintRenameSync.staleEditorIds.size === 0) pendingBlueprintRenameSync = null
  publishBlueprintRenameSyncSnapshot()
}

export function hasPendingBlueprintRenameRefresh(projectSession: ProjectSessionContext): boolean {
  return Boolean(
    pendingBlueprintRenameSync
    && sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)
    && pendingBlueprintRenameSync.staleEditorIds.size > 0,
  )
}

export function clearPendingBlueprintRenameSync(projectSession?: ProjectSessionContext): void {
  if (!pendingBlueprintRenameSync) return
  if (projectSession && !sameProjectSessionContext(pendingBlueprintRenameSync.projectSession, projectSession)) return
  pendingBlueprintRenameSync = null
  publishBlueprintRenameSyncSnapshot()
}

export function getBlueprintLoadToken(): number {
  return blueprintLoadToken
}

export function subscribeBlueprintRenameRefresh(listener: () => void): () => void {
  blueprintRenameSyncListeners.add(listener)
  return () => { blueprintRenameSyncListeners.delete(listener) }
}

export function getPendingBlueprintRenameRefreshSnapshot(): PendingBlueprintRenameRefreshState | null {
  return pendingBlueprintRenameSnapshot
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
