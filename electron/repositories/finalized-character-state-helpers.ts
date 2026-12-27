import { createHash } from 'node:crypto'
import type BetterSqlite3 from 'better-sqlite3'
import { isDeathState, writesCausedDeath } from '../../src/shared/character-death-state'
import { decideDerivedPatch, type CharacterFieldSnapshot, type DerivedSourceOrder } from '../../src/shared/character-identity'
import type { CharacterStateNode } from '../../src/shared/character-continuity'
import {
  CHARACTER_STATE_TEXT_FIELDS,
  characterRosterIdentityKey,
  type CharacterStateFieldProvenance,
  type CharacterStateTextField,
} from '../../src/shared/character-roster'
import type {
  FinalizedAuthorRelation,
  FinalizedCharacterContext,
  FinalizedCharacterEvidence,
  FinalizedCharacterReference,
  FinalizedCharacterStateCandidate,
  FinalizedCharacterStateDecisionReceipt,
  FinalizedContinuityFact,
  FinalizedRelationCandidate,
  FinalizedRelationChange,
  FinalizedSourceIdentity,
  FinalizedSourceSnapshot,
  KeyItemsReplayNotice,
  SaveFinalizedContinuityRequest,
} from '../../src/shared/finalized-continuity'
import type { ProjectEpoch } from '../../src/shared/source-ref'
import { CHARACTER_STATE_COLUMNS } from './character-continuity-repository'
import {
  isDerivedGenerationCurrent,
  parseContinuityEpochGeneration,
  readGenerationTrustContext,
  type GenerationTrustContext,
} from './derived-continuity-trust'
import { hasCharacterIdentitySchema } from './character-repository'

export const FINALIZED_CHARACTER_SNAPSHOT_KIND = 'finalized-character-snapshot:v1'
const FACT_CATEGORIES = new Set(['character-state', 'timeline', 'open-thread', 'plot'])
export const CHARACTER_STATE_FIELDS = new Set<string>(CHARACTER_STATE_TEXT_FIELDS)

export type StoredCharacterFieldProvenance =
  | { kind: 'author'; chapterNumber: number; revision?: number }
  | { kind: 'derived'; source: FinalizedSourceIdentity; revision?: number; sourceOrder?: DerivedSourceOrder }
  | { kind: 'legacy'; revision?: number }

export type StoredCharacterStateProvenanceMap = Partial<Record<CharacterStateTextField, StoredCharacterFieldProvenance>>

export interface FinalizedCharacterSnapshot {
  kind: typeof FINALIZED_CHARACTER_SNAPSHOT_KIND
  source: FinalizedSourceIdentity
  identityRevision: number
  characters: Array<FinalizedCharacterReference & { aliases: string[] }>
  preservedCharacterRefs?: FinalizedCharacterReference[]
  factsCharacters?: FinalizedCharacterReference[]
  factsLegacyUnbound?: true
}

export interface CharacterStateCandidateRow {
  id: number
  draftId: number
  chapterNumber: number
  candidates: string
  finalizationId: string
  contentHash: string
  projectionGeneration: number
}

export type FinalizedNotesStatus =
  | { kind: 'current'; row: CharacterStateCandidateRow }
  | { kind: 'stale' }
  | { kind: 'absent' }

export type FieldPatchOutcome =
  | { kind: 'apply' }
  | { kind: 'unchanged' }
  | { kind: 'later-source-owns' }
  | { kind: 'candidate'; reason: 'author-protected' | 'legacy-protected' }
  | { kind: 'source-conflict' }
  | { kind: 'field-conflict' }

export interface FieldPatchEvaluationInput {
  displayName: string
  value: string
  actual: CharacterFieldSnapshot
  base: CharacterFieldSnapshot
  source: FinalizedSourceIdentity
  sourceOrder: DerivedSourceOrder
  originProjectId?: string
  nodes: readonly CharacterStateNode[]
  chapterStart: readonly CharacterStateNode[]
  allowEmptyValue?: boolean
}

export type StoredCharacterStateDecision = Omit<FinalizedCharacterStateDecisionReceipt, 'idempotent'> & {
  authorLinesBefore?: string[]
  authorLinesAfter?: string[]
}

export interface CharacterStateCandidateStore {
  version: 2
  pending: FinalizedCharacterStateCandidate[]
  relationPending: FinalizedRelationCandidate[]
  receipts: StoredCharacterStateDecision[]
}

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function sameSource(left: FinalizedSourceIdentity, right: FinalizedSourceIdentity): boolean {
  return left.draftId === right.draftId
    && left.finalizationId === right.finalizationId
    && left.chapterNumber === right.chapterNumber
    && left.contentHash === right.contentHash
}

export function isFinalizedSource(value: unknown): value is FinalizedSourceIdentity {
  if (!value || typeof value !== 'object') return false
  const source = value as Record<string, unknown>
  return Number.isSafeInteger(source.draftId) && (source.draftId as number) > 0
    && Number.isSafeInteger(source.chapterNumber) && (source.chapterNumber as number) > 0
    && typeof source.finalizationId === 'string' && Boolean(source.finalizationId)
    && typeof source.contentHash === 'string' && /^[a-f0-9]{64}$/u.test(source.contentHash)
}

export function canonicalizeAuthorRelations(
  relations: readonly FinalizedAuthorRelation[] | undefined,
): FinalizedAuthorRelation[] {
  return [...(relations ?? [])]
    .map(item => ({
      sourceId: item.sourceId,
      targetId: item.targetId,
      targetName: item.targetName,
      relation: item.relation,
    }))
    .sort((left, right) =>
      left.sourceId.localeCompare(right.sourceId)
      || left.targetId.localeCompare(right.targetId)
      || left.relation.localeCompare(right.relation)
      || left.targetName.localeCompare(right.targetName),
    )
}

export function queryAuthorRelationsForCharacters(
  db: BetterSqlite3.Database,
  knownIds: ReadonlySet<string>,
): FinalizedAuthorRelation[] {
  if (knownIds.size === 0) return []
  return (db.prepare(`SELECT r.source_character_id AS sourceId,r.target_character_id AS targetId,c.name AS targetName,r.relation
    FROM character_relationships r JOIN characters c ON c.character_id=r.target_character_id WHERE c.retired=0 ORDER BY r.relationship_id`).all() as FinalizedAuthorRelation[])
    .filter(relation => knownIds.has(relation.sourceId) && knownIds.has(relation.targetId))
}

export function parseStoredCharacterStateProvenance(rawJson: string): StoredCharacterStateProvenanceMap {
  const parsed = JSON.parse(rawJson || '{}') as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const record = parsed as Record<string, unknown>
  const result: StoredCharacterStateProvenanceMap = {}
  for (const field of CHARACTER_STATE_TEXT_FIELDS) {
    if (!Object.hasOwn(record, field) || record[field] === undefined) continue
    const rawEntry = record[field]
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      result[field] = { kind: 'legacy' }
      continue
    }
    const entry = rawEntry as Record<string, unknown>
    const hasRevision = entry.revision !== undefined
    if (hasRevision && (!Number.isSafeInteger(entry.revision) || (entry.revision as number) < 0)) {
      throw new Error('FINALIZED_CHARACTER_FIELD_REVISION_INVALID')
    }
    const revision = hasRevision ? (entry.revision as number) : undefined
    if (entry.kind === 'derived' && entry.source && typeof entry.source === 'object') {
      const sourceOrder = entry.sourceOrder && typeof entry.sourceOrder === 'object'
        ? structuredClone(entry.sourceOrder as DerivedSourceOrder)
        : undefined
      result[field] = {
        kind: 'derived',
        source: structuredClone(entry.source as FinalizedSourceIdentity),
        ...(revision !== undefined ? { revision } : {}),
        ...(sourceOrder ? { sourceOrder } : {}),
      }
    } else if (entry.kind === 'author' && typeof entry.chapterNumber === 'number') {
      result[field] = {
        kind: 'author',
        chapterNumber: entry.chapterNumber,
        ...(revision !== undefined ? { revision } : {}),
      }
    } else {
      result[field] = {
        kind: 'legacy',
        ...(revision !== undefined ? { revision } : {}),
      }
    }
  }
  return result
}

export function characterStateCandidateKey(
  source: FinalizedSourceIdentity,
  characterId: string,
  field: CharacterStateTextField,
  value: string,
): string {
  return `fcs-state:${sha256(JSON.stringify([source.draftId, source.finalizationId, source.contentHash, characterId, field, sha256(value)]))}`
}

export const activeCharacterRow = (db: BetterSqlite3.Database, characterId: string) =>
  db.prepare('SELECT * FROM characters WHERE character_id=? AND retired=0').get(characterId) as Record<string, unknown> | undefined

export function readFrozenCharacterSnapshot(
  db: BetterSqlite3.Database,
  source: FinalizedSourceIdentity,
): FinalizedCharacterSnapshot | null {
  if (!hasCharacterIdentitySchema(db)) return null
  const row = db.prepare('SELECT source_key,source_hash,raw_value FROM character_identity_proposals WHERE proposal_id=?')
    .get(`fcs:${source.finalizationId}`) as { source_key: string; source_hash: string; raw_value: string } | undefined
  if (!row) return null
  const snapshot = JSON.parse(row.raw_value) as FinalizedCharacterSnapshot
  if (row.source_key !== FINALIZED_CHARACTER_SNAPSHOT_KIND || sha256(row.raw_value) !== row.source_hash
    || snapshot.kind !== FINALIZED_CHARACTER_SNAPSHOT_KIND || !sameSource(snapshot.source, source)
    || !Number.isSafeInteger(snapshot.identityRevision) || snapshot.identityRevision < 0 || !Array.isArray(snapshot.characters)
    || new Set(snapshot.characters.map(item => item.characterId)).size !== snapshot.characters.length
    || snapshot.characters.some(item => !item.characterId || typeof item.displayNameSnapshot !== 'string' || !Array.isArray(item.aliases)
      || item.aliases.some(alias => typeof alias !== 'string'))
    || snapshot.preservedCharacterRefs !== undefined && (!Array.isArray(snapshot.preservedCharacterRefs)
      || snapshot.preservedCharacterRefs.some(item => !item || typeof item.characterId !== 'string' || !item.characterId.trim()
        || typeof item.displayNameSnapshot !== 'string' || !item.displayNameSnapshot.trim()))
    || snapshot.factsCharacters !== undefined && (!Array.isArray(snapshot.factsCharacters)
      || snapshot.factsCharacters.some(item => !item || typeof item.characterId !== 'string' || !item.characterId.trim() || item.characterId.trim() !== item.characterId
        || typeof item.displayNameSnapshot !== 'string' || !item.displayNameSnapshot.trim() || item.displayNameSnapshot.trim() !== item.displayNameSnapshot)
      || new Set(snapshot.factsCharacters.map(item => item.characterId)).size !== snapshot.factsCharacters.length)
    || snapshot.factsLegacyUnbound !== undefined && snapshot.factsLegacyUnbound !== true) throw new Error('FINALIZED_CHARACTER_SNAPSHOT_INVALID')
  return snapshot
}

export function hasUniqueFrozenDisplayName(
  frozen: FinalizedCharacterSnapshot,
  characterId: string,
): FinalizedCharacterReference | null {
  const character = frozen.characters.find(item => item.characterId === characterId)
  if (!character) return null
  const matches = frozen.characters.filter(item => item.displayNameSnapshot === character.displayNameSnapshot)
  return matches.length === 1 ? character : null
}

export function stateSnapshot(
  row: Record<string, unknown>,
  field: CharacterStateTextField,
  scope: ProjectEpoch,
): CharacterFieldSnapshot {
  const provenance = parseStoredCharacterStateProvenance(String(row.cs_provenance || '{}'))
  const stored = provenance[field]
  const fieldProvenance: CharacterStateFieldProvenance = stored?.kind === 'derived'
    ? { kind: 'derived', source: structuredClone(stored.source) }
    : stored?.kind === 'author' ? { kind: 'author', chapterNumber: stored.chapterNumber } : { kind: 'legacy' }
  const revision = stored?.revision ?? 0
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('FINALIZED_CHARACTER_FIELD_REVISION_INVALID')
  const value = String(row[CHARACTER_STATE_COLUMNS[field]] ?? '')
  return {
    projectId: scope.projectId,
    epoch: scope.epoch,
    characterId: row.character_id as string,
    field,
    revision,
    value,
    valueHash: sha256(value),
    provenance: fieldProvenance,
    ...(stored?.kind === 'derived' && stored.sourceOrder ? { sourceOrder: structuredClone(stored.sourceOrder) } : {}),
  }
}

export interface BuildCharacterStateCandidateInput {
  source: FinalizedSourceIdentity
  characterId: string
  displayName: string
  field: CharacterStateTextField
  value: string
  evidence: FinalizedCharacterEvidence
  actual: Pick<CharacterFieldSnapshot, 'revision' | 'valueHash'>
  rawValue: unknown
  reason: 'author-protected' | 'legacy-protected'
}

export function buildFinalizedCharacterStateCandidate(
  input: BuildCharacterStateCandidateInput,
): FinalizedCharacterStateCandidate {
  return {
    candidateKey: characterStateCandidateKey(input.source, input.characterId, input.field, input.value),
    source: structuredClone(input.source),
    expectedFieldRevision: input.actual.revision,
    expectedFieldValueHash: input.actual.valueHash,
    characterId: input.characterId,
    characterName: input.displayName,
    displayName: input.displayName,
    selectionKey: `state:${input.characterId}:${input.field}`,
    field: input.field,
    value: input.value,
    evidence: input.evidence,
    rawValue: structuredClone(input.rawValue),
    reason: input.reason,
  }
}

export function readFinalizedSourceFromDb(
  db: BetterSqlite3.Database,
  draftId: number,
): FinalizedSourceSnapshot | null {
  const row = db.prepare(`
    SELECT drafts.id AS draftId, drafts.chapter_number AS chapterNumber, drafts.status,
           contents.body AS content, finalization_outbox.finalization_id AS finalizationId,
           finalization_outbox.chapter_title AS chapterTitle,
           finalization_outbox.content_hash AS contentHash,
           finalization_outbox.content_snapshot AS contentSnapshot,
           continuity_projection_meta.generation AS projectionGeneration
    FROM drafts
    JOIN contents ON contents.id = drafts.content_id
    JOIN finalization_outbox ON finalization_outbox.draft_id = drafts.id
    JOIN continuity_projection_meta ON continuity_projection_meta.id = 'main'
    WHERE drafts.id = ?
  `).get(draftId) as {
    draftId: number
    chapterNumber: number
    status: string
    content: string
    finalizationId: string
    chapterTitle: string
    contentHash: string
    contentSnapshot: string
    projectionGeneration: number
  } | undefined
  if (
    !row
    || row.status !== 'finalized'
    || !row.finalizationId.trim()
    || !/^[a-f0-9]{64}$/u.test(row.contentHash)
    || row.content !== row.contentSnapshot
    || sha256(row.contentSnapshot) !== row.contentHash
  ) return null
  return {
    source: {
      draftId: row.draftId,
      finalizationId: row.finalizationId,
      chapterNumber: row.chapterNumber,
      contentHash: row.contentHash,
    },
    chapterTitle: row.chapterTitle,
    content: row.contentSnapshot,
    projectionGeneration: row.projectionGeneration,
  }
}

export function readVerifiedFinalizedChapterSource(
  db: BetterSqlite3.Database,
  draftId: number,
): { snapshot: FinalizedSourceSnapshot; latestVersion: number } {
  const snapshot = readFinalizedSourceFromDb(db, draftId)
  if (!snapshot) throw new Error('FINALIZED_CHARACTER_SOURCE_CHANGED')
  const latest = db.prepare("SELECT id,version FROM drafts WHERE chapter_number=? AND status='finalized' ORDER BY version DESC,id DESC LIMIT 1")
    .get(snapshot.source.chapterNumber) as { id: number; version: number } | undefined
  if (!latest || latest.id !== draftId) throw new Error('FINALIZED_CHARACTER_SOURCE_CHANGED')
  return { snapshot, latestVersion: latest.version }
}

export function isAuthoritativeSource(db: BetterSqlite3.Database, source: FinalizedSourceIdentity): boolean {
  const current = readFinalizedSourceFromDb(db, source.draftId)
  return current !== null && sameSource(current.source, source)
}

interface AuthoritativeFinalizedWatermark {
  snapshot: FinalizedSourceSnapshot
  staleFromChapter: number | null
}

function readAuthoritativeFinalizedWatermark(
  db: BetterSqlite3.Database,
  draftId: number,
): AuthoritativeFinalizedWatermark | null {
  const snapshot = readFinalizedSourceFromDb(db, draftId)
  const latest = snapshot && db.prepare("SELECT id FROM drafts WHERE chapter_number=? AND status='finalized' ORDER BY version DESC,id DESC LIMIT 1")
    .pluck().get(snapshot.source.chapterNumber) as number | undefined
  if (!snapshot || latest !== draftId) return null
  const staleFromChapter = db.prepare("SELECT stale_from_chapter FROM continuity_projection_meta WHERE id='main'").pluck().get() as number | null
  return { snapshot, staleFromChapter }
}

function isWatermarkProposalOutdated(
  watermark: AuthoritativeFinalizedWatermark | null,
  proposalGeneration: number | undefined,
): boolean {
  if (!watermark) return true
  if (proposalGeneration === undefined) {
    return watermark.staleFromChapter !== null && watermark.snapshot.source.chapterNumber >= watermark.staleFromChapter
  }
  return proposalGeneration > watermark.snapshot.projectionGeneration
    || (watermark.staleFromChapter !== null
      && watermark.snapshot.source.chapterNumber >= watermark.staleFromChapter
      && proposalGeneration < watermark.snapshot.projectionGeneration)
}

function readSummarySnapshotRow(db: BetterSqlite3.Database, draftId: number): CharacterStateCandidateRow | undefined {
  return db.prepare(`SELECT id,draft_id AS draftId,chapter_number AS chapterNumber,
    character_state_candidates AS candidates,source_finalization_id AS finalizationId,
    source_content_hash AS contentHash,projection_generation AS projectionGeneration
    FROM summary_snapshots WHERE draft_id=?`).get(draftId) as CharacterStateCandidateRow | undefined
}

function evaluateSummarySnapshotRow(
  row: CharacterStateCandidateRow | undefined,
  watermark: AuthoritativeFinalizedWatermark,
): FinalizedNotesStatus {
  if (!row) return { kind: 'absent' }
  const source = { draftId: row.draftId, finalizationId: row.finalizationId, chapterNumber: row.chapterNumber, contentHash: row.contentHash }
  const invalidGeneration = row.projectionGeneration > watermark.snapshot.projectionGeneration
    || (row.projectionGeneration < watermark.snapshot.projectionGeneration
      && watermark.staleFromChapter !== null
      && row.chapterNumber >= watermark.staleFromChapter)
  return sameSource(source, watermark.snapshot.source) && !invalidGeneration ? { kind: 'current', row } : { kind: 'stale' }
}

export function isFinalizedProposalOutdated(
  db: BetterSqlite3.Database,
  draftId: number,
  proposalGeneration: number | undefined,
): boolean {
  return isWatermarkProposalOutdated(readAuthoritativeFinalizedWatermark(db, draftId), proposalGeneration)
}

export function readFinalizedNotesStatus(
  db: BetterSqlite3.Database,
  draftId: number,
): FinalizedNotesStatus {
  const watermark = readAuthoritativeFinalizedWatermark(db, draftId)
  if (!watermark) return { kind: 'stale' }
  return evaluateSummarySnapshotRow(readSummarySnapshotRow(db, draftId), watermark)
}

export function readFinalizedProposalNotesStatus(
  db: BetterSqlite3.Database,
  draftId: number,
  proposalGeneration: number | undefined,
): FinalizedNotesStatus {
  const watermark = readAuthoritativeFinalizedWatermark(db, draftId)
  if (!watermark || isWatermarkProposalOutdated(watermark, proposalGeneration)) return { kind: 'stale' }
  return evaluateSummarySnapshotRow(readSummarySnapshotRow(db, draftId), watermark)
}

export function currentCharacterStateCandidateRow(db: BetterSqlite3.Database, draftId: number): CharacterStateCandidateRow | undefined {
  const status = readFinalizedNotesStatus(db, draftId)
  return status.kind === 'current' ? status.row : undefined
}

export function requireNotesRow(db: BetterSqlite3.Database, draftId: number): CharacterStateCandidateRow {
  const row = currentCharacterStateCandidateRow(db, draftId)
  if (!row) throw new Error('GENERATION_FINALIZATION_PREDECESSOR_REQUIRED')
  return row
}

export function normalizedFacts(value: unknown, chapterNumber: number): FinalizedContinuityFact[] {
  if (!Array.isArray(value) || value.length > 12) throw new Error('CONTINUITY_FACTS_INVALID')
  return value.map((input) => {
    if (!input || typeof input !== 'object') throw new Error('CONTINUITY_FACTS_INVALID')
    const fact = input as Record<string, unknown>
    const entities = Array.isArray(fact.entities)
      ? fact.entities.map(entity => typeof entity === 'string' ? entity.trim() : '')
      : []
    const statement = typeof fact.statement === 'string' ? fact.statement.trim() : ''
    const evidence = typeof fact.evidence === 'string' ? fact.evidence.trim() : ''
    if (
      !FACT_CATEGORIES.has(String(fact.category))
      || fact.sourceChapter !== chapterNumber
      || entities.length > 8
      || entities.some(entity => !entity || entity.length > 80)
      || !statement
      || !evidence
    ) throw new Error('CONTINUITY_FACTS_INVALID')
    return {
      category: fact.category as FinalizedContinuityFact['category'],
      entities: [...new Set(entities)],
      statement,
      sourceChapter: chapterNumber,
      evidence,
      ...(Array.isArray(fact.characterRefs) ? { characterRefs: fact.characterRefs.map(entry => {
        const ref = entry as FinalizedCharacterReference
        if (!ref || typeof ref.characterId !== 'string' || !ref.characterId.trim() || typeof ref.displayNameSnapshot !== 'string'
          || !entities.includes(ref.displayNameSnapshot)) throw new Error('CONTINUITY_CHARACTER_REF_INVALID')
        return { characterId: ref.characterId, displayNameSnapshot: ref.displayNameSnapshot }
      }) } : {}),
    }
  })
}

export function parseFacts(value: string, chapterNumber: number): FinalizedContinuityFact[] {
  try {
    return normalizedFacts(JSON.parse(value) as unknown, chapterNumber)
  } catch {
    return []
  }
}

export function parseCharacterStateCandidates(value: string): FinalizedCharacterStateCandidate[] {
  try {
    const parsed = JSON.parse(value) as unknown
    const pending = Array.isArray(parsed) ? parsed
      : parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).version === 2
        && Array.isArray((parsed as Record<string, unknown>).pending)
        ? (parsed as { pending: unknown[] }).pending : []
    return pending.flatMap((input) => {
      if (!input || typeof input !== 'object') return []
      const candidate = input as Record<string, unknown>
      const boundKeys = ['candidateKey', 'source', 'expectedFieldRevision', 'expectedFieldValueHash']
      const hasBoundMetadata = boundKeys.some(key => Object.prototype.hasOwnProperty.call(candidate, key))
      const hasValidBoundMetadata = typeof candidate.candidateKey === 'string' && Boolean(candidate.candidateKey)
        && isFinalizedSource(candidate.source)
        && Number.isSafeInteger(candidate.expectedFieldRevision) && (candidate.expectedFieldRevision as number) >= 0
        && typeof candidate.expectedFieldValueHash === 'string' && /^[a-f0-9]{64}$/u.test(candidate.expectedFieldValueHash)
      if (hasBoundMetadata && !hasValidBoundMetadata) return []
      return typeof candidate.characterName === 'string'
        && Boolean(candidate.characterName.trim())
        && CHARACTER_STATE_FIELDS.has(String(candidate.field))
        && typeof candidate.value === 'string'
        ? [{
            ...(typeof candidate.characterId === 'string' && candidate.characterId ? { characterId: candidate.characterId } : {}),
            characterName: candidate.characterName.trim(),
            field: candidate.field as CharacterStateTextField,
            value: isFinalizedSource(candidate.source) ? candidate.value : candidate.value.trim(),
            ...(candidate.evidence ? { evidence: candidate.evidence as FinalizedCharacterStateCandidate['evidence'] } : {}),
            ...(typeof candidate.selectionKey === 'string' ? { selectionKey: candidate.selectionKey } : {}),
            ...(typeof candidate.displayName === 'string' ? { displayName: candidate.displayName } : {}),
            ...(candidate.rawValue !== undefined ? { rawValue: structuredClone(candidate.rawValue) } : {}),
            ...(candidate.reason === 'author-protected' || candidate.reason === 'legacy-protected' ? { reason: candidate.reason } : {}),
            ...(typeof candidate.candidateKey === 'string' ? { candidateKey: candidate.candidateKey } : {}),
            ...(isFinalizedSource(candidate.source) ? { source: structuredClone(candidate.source) } : {}),
            ...(Number.isSafeInteger(candidate.expectedFieldRevision) && (candidate.expectedFieldRevision as number) >= 0
              ? { expectedFieldRevision: candidate.expectedFieldRevision as number } : {}),
            ...(typeof candidate.expectedFieldValueHash === 'string' ? { expectedFieldValueHash: candidate.expectedFieldValueHash } : {}),
          }]
        : []
    })
  } catch {
    return []
  }
}

const isAuthorLines = (value: unknown): value is string[] => Array.isArray(value) && value.every(line => typeof line === 'string')

function isKeyItemsReplayNotice(value: unknown): value is KeyItemsReplayNotice {
  if (!value || typeof value !== 'object') return false
  const notice = value as Record<string, unknown>
  return typeof notice.characterId === 'string' && Boolean(notice.characterId)
    && typeof notice.characterName === 'string' && Boolean(notice.characterName)
    && Number.isSafeInteger(notice.stoppedAtChapter) && (notice.stoppedAtChapter as number) > 0
    && (notice.stopReason === 'legacy-full-snapshot' || notice.stopReason === 'missing-quote')
    && Number.isSafeInteger(notice.needsRecheckFromChapter) && (notice.needsRecheckFromChapter as number) > 0
}

function isRelationCandidate(value: unknown): value is FinalizedRelationCandidate {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return ['candidateKey', 'sourceId', 'sourceName', 'targetId', 'targetName', 'value'].every(key => typeof candidate[key] === 'string' && candidate[key])
    && isFinalizedSource(candidate.source) && !!candidate.evidence && typeof candidate.evidence === 'object'
}

export function parseCharacterStateCandidateStore(value: string): CharacterStateCandidateStore {
  try {
    const parsed = JSON.parse(value) as unknown
    if (Array.isArray(parsed)) return { version: 2, pending: parseCharacterStateCandidates(value), relationPending: [], receipts: [] }
    if (!parsed || typeof parsed !== 'object' || (parsed as Record<string, unknown>).version !== 2
      || !Array.isArray((parsed as Record<string, unknown>).pending)
      || !Array.isArray((parsed as Record<string, unknown>).receipts)) return { version: 2, pending: [], relationPending: [], receipts: [] }
    const pending = parseCharacterStateCandidates(value)
    const storedRelations = (parsed as Record<string, unknown>).relationPending
    const relationPending = Array.isArray(storedRelations) ? storedRelations.filter(isRelationCandidate) : []
    const receipts = (parsed as { receipts: unknown[] }).receipts.flatMap(input => {
      if (!input || typeof input !== 'object') return []
      const receipt = input as Record<string, unknown>
      const notices = Array.isArray(receipt.keyItemsRecheckNotices)
        ? receipt.keyItemsRecheckNotices.filter(isKeyItemsReplayNotice).map(notice => ({
            characterId: notice.characterId,
            characterName: notice.characterName,
            stoppedAtChapter: notice.stoppedAtChapter,
            stopReason: notice.stopReason,
            needsRecheckFromChapter: notice.needsRecheckFromChapter,
          }))
        : []
      return typeof receipt.candidateKey === 'string' && receipt.candidateKey
        && typeof receipt.operationId === 'string' && receipt.operationId
        && typeof receipt.payloadHash === 'string' && /^[a-f0-9]{64}$/u.test(receipt.payloadHash)
        && (receipt.decision === 'accept' || receipt.decision === 'decline')
        && isFinalizedSource(receipt.source)
        ? [{ candidateKey: receipt.candidateKey, operationId: receipt.operationId, payloadHash: receipt.payloadHash,
            decision: receipt.decision as StoredCharacterStateDecision['decision'], source: structuredClone(receipt.source),
            ...(notices.length > 0 ? { keyItemsRecheckNotices: notices } : {}),
            ...(isAuthorLines(receipt.authorLinesBefore) && isAuthorLines(receipt.authorLinesAfter)
              ? { authorLinesBefore: [...receipt.authorLinesBefore], authorLinesAfter: [...receipt.authorLinesAfter] } : {}) }]
        : []
    })
    return { version: 2, pending, relationPending, receipts }
  } catch {
    return { version: 2, pending: [], relationPending: [], receipts: [] }
  }
}

export function normalizeCharacterStateCandidates(
  db: BetterSqlite3.Database,
  value: unknown,
  source?: FinalizedSourceIdentity,
): FinalizedCharacterStateCandidate[] {
  if (!Array.isArray(value) || value.length > 1_000) throw new Error('CONTINUITY_CHARACTER_STATE_CANDIDATES_INVALID')
  if (hasCharacterIdentitySchema(db)) {
    const frozen = source && readFrozenCharacterSnapshot(db, source)
    if (!frozen) throw new Error('FINALIZED_CHARACTER_SNAPSHOT_REQUIRED')
    return value.map((candidate: FinalizedCharacterStateCandidate) => {
      const character = candidate.characterId ? hasUniqueFrozenDisplayName(frozen, candidate.characterId) : null
      if (!character || candidate.characterName !== character.displayNameSnapshot || !CHARACTER_STATE_FIELDS.has(candidate.field)
        || typeof candidate.value !== 'string') throw new Error('FINALIZED_CHARACTER_IDENTITY_REQUIRED')
      const evidence = candidate.evidence
      const snapshot = readFinalizedSourceFromDb(db, source!.draftId)
      if (!evidence || !snapshot || !Number.isSafeInteger(evidence.start) || !Number.isSafeInteger(evidence.end)
        || evidence.start < 0 || evidence.end <= evidence.start || evidence.end > snapshot.content.length
        || snapshot.content.slice(evidence.start, evidence.end) !== evidence.text) throw new Error('FINALIZED_CHARACTER_EVIDENCE_INVALID')
      if (!db.prepare('SELECT 1 FROM characters WHERE character_id=? AND retired=0').get(character.characterId)) throw new Error('FINALIZED_CHARACTER_ID_RETIRED')
      return structuredClone(candidate)
    })
  }
  const byIdentity = new Map<string, string>()
  for (const { name } of db.prepare('SELECT name FROM characters').all() as Array<{ name: string }>) {
    const identity = characterRosterIdentityKey(name)
    if (!identity || byIdentity.has(identity)) throw new Error('CONTINUITY_ROSTER_NAME_CONFLICT')
    byIdentity.set(identity, name)
  }
  const normalized = new Map<string, FinalizedCharacterStateCandidate>()
  for (const input of value as FinalizedCharacterStateCandidate[]) {
    if (!input || typeof input !== 'object') throw new Error('CONTINUITY_CHARACTER_STATE_CANDIDATES_INVALID')
    const characterName = typeof input.characterName === 'string' ? input.characterName.trim() : ''
    const storedName = byIdentity.get(characterRosterIdentityKey(characterName))
    if (!storedName || !CHARACTER_STATE_FIELDS.has(String(input.field)) || typeof input.value !== 'string') {
      throw new Error('CONTINUITY_CHARACTER_STATE_CANDIDATES_INVALID')
    }
    const candidate = {
      characterName: storedName,
      field: input.field as CharacterStateTextField,
      value: input.value.trim(),
    }
    normalized.set(`${characterRosterIdentityKey(candidate.characterName)}\u0000${candidate.field}`, candidate)
  }
  return [...normalized.values()]
}

export const unorderedPairKey = (left: string, right: string) => JSON.stringify([left, right].sort())

export type RelationStatement = Pick<FinalizedRelationChange, 'sourceId' | 'targetId' | 'relation'>

export function relationCandidateKey(source: FinalizedSourceIdentity, change: RelationStatement): string {
  return `fcs-relation:${sha256(JSON.stringify([source.draftId, source.finalizationId, source.contentHash, change.sourceId, change.targetId, sha256(change.relation)]))}`
}

export const candidateKeysInEitherDirection = (source: FinalizedSourceIdentity, change: RelationStatement) =>
  [relationCandidateKey(source, change), relationCandidateKey(source, { ...change, sourceId: change.targetId, targetId: change.sourceId })]

export interface PairStatement {
  change: FinalizedRelationChange
  matchesAuthor: boolean
  authorLinesAtExtraction: string[] | undefined
}

export function oneStatementPerPair(
  changes: readonly FinalizedRelationChange[],
  authorRelations: FinalizedCharacterContext['authorRelations'],
): PairStatement[] {
  const statements = new Map<string, PairStatement>()
  for (const change of changes) {
    const pair = unorderedPairKey(change.sourceId, change.targetId)
    const authorAtExtraction = authorRelations?.filter(line => unorderedPairKey(line.sourceId, line.targetId) === pair)
    const matchesAuthor = Boolean(authorAtExtraction?.some(line => line.relation === change.relation))
    const earlierDisagreesWithAuthor = statements.get(pair)?.matchesAuthor === false
    if (matchesAuthor && earlierDisagreesWithAuthor) continue
    statements.set(pair, {
      change,
      matchesAuthor,
      authorLinesAtExtraction: authorAtExtraction?.map(line => JSON.stringify([line.sourceId, line.targetId, line.relation])).sort(),
    })
  }
  return [...statements.values()]
}

export function prepareValidatedContinuityWrite(input: SaveFinalizedContinuityRequest): {
  chapterNotes: string
  normalized: FinalizedContinuityFact[]
  factsJson: string
} {
  const chapterNotes = input.chapterNotes.trim()
  const normalized = normalizedFacts(input.facts ?? [], input.chapterNumber)
  if (
    !Number.isSafeInteger(input.draftId)
    || input.draftId < 1
    || !Number.isSafeInteger(input.chapterNumber)
    || input.chapterNumber < 1
    || !Number.isSafeInteger(input.projectionGeneration)
    || input.projectionGeneration < 0
    || !chapterNotes
  ) throw new Error('CONTINUITY_PROJECTION_INVALID')
  return { chapterNotes, normalized, factsJson: JSON.stringify(normalized) }
}

export function assertContinuitySourceAndEvidence(
  db: BetterSqlite3.Database,
  input: SaveFinalizedContinuityRequest,
  normalized: readonly FinalizedContinuityFact[],
): FinalizedSourceSnapshot {
  const snapshot = readFinalizedSourceFromDb(db, input.draftId)
  if (!snapshot || !sameSource(snapshot.source, input.source) || input.chapterNumber !== snapshot.source.chapterNumber) {
    throw new Error('CONTINUITY_SOURCE_STALE')
  }
  if (normalized.some(fact => !snapshot.content.includes(fact.evidence))) {
    throw new Error('CONTINUITY_EVIDENCE_NOT_IN_SOURCE')
  }
  return snapshot
}

export function evaluateFinalizedFieldPatch(
  db: BetterSqlite3.Database,
  input: FieldPatchEvaluationInput,
): FieldPatchOutcome {
  const { displayName, value, actual, base, source, sourceOrder, originProjectId, nodes, chapterStart, allowEmptyValue = false } = input
  const authorNodes = nodes.filter(node => node.aspect === actual.field
    && (node.provenance.kind === 'author' || node.provenance.kind === 'adopted'))
  const authorChapters = authorNodes.map(node => node.effectiveChapter)
  const ownerDraftAuthoritative = actual.provenance.kind === 'derived' && isAuthoritativeSource(db, actual.provenance.source)
  const ownerGeneration = actual.provenance.kind === 'derived'
    ? parseContinuityEpochGeneration(actual.sourceOrder?.continuityEpoch)
    : undefined
  const ownerGenerationCurrent = actual.provenance.kind !== 'derived'
    || isDerivedGenerationCurrent(actual.provenance.source, ownerGeneration, readGenerationTrustContext(db))
  const ownerInvalidatedByWatermark = ownerDraftAuthoritative && !ownerGenerationCurrent
  const ownerAuthoritative = ownerDraftAuthoritative && ownerGenerationCurrent
  const decision = decideDerivedPatch(actual, {
    projectId: actual.projectId,
    epoch: actual.epoch,
    characterId: actual.characterId,
    field: actual.field,
    value,
    valueHash: sha256(value),
    baseFieldRevision: base.revision,
    baseValueHash: base.valueHash,
    baseProvenance: base.provenance,
    source,
    sourceOrder,
  }, {
    source,
    order: sourceOrder,
    originProjectId,
    ownerAuthoritative,
    ...(authorChapters.length && { authorEffectiveChapter: Math.max(...authorChapters) }),
  })
  if (decision === 'source-conflict') return { kind: 'source-conflict' }
  if (decision === 'field-conflict') return { kind: 'field-conflict' }
  if (decision === 'later-source-owns') return { kind: 'later-source-owns' }
  if (decision === 'already-applied' && !ownerInvalidatedByWatermark) return { kind: 'unchanged' }
  const reapplyingOverInvalidatedDerived = ownerInvalidatedByWatermark
    && (decision === 'already-applied'
      || (decision === 'proposal-required' && authorChapters.every(chapter => chapter < source.chapterNumber)))
  const effectiveDecision = reapplyingOverInvalidatedDerived ? 'apply-derived' : decision
  const authorFilled = effectiveDecision === 'proposal-required' || actual.provenance.kind === 'author'
  const before = chapterStart.find(node => node.aspect === actual.field)
  const authorBefore = before !== undefined && before.provenance.kind !== 'derived'
  const guardedDeath = actual.field === 'physicalState' && before !== undefined && (authorBefore || authorChapters.length > 0)
    && (isDeathState(before.value, before.subjectName) || (authorBefore && writesCausedDeath(before.value, before.subjectName)))
  const highestAuthorChapter = authorChapters.length
    ? Math.max(...authorChapters)
    : actual.provenance.kind === 'author' ? actual.provenance.chapterNumber : 0
  const highestAuthorNodes = authorNodes.filter(node => node.effectiveChapter === highestAuthorChapter)
  const ownedByUpgradeableAdoption = effectiveDecision === 'apply-derived'
    && actual.provenance.kind === 'author'
    && highestAuthorChapter < source.chapterNumber
    && highestAuthorNodes.length > 0
    && highestAuthorNodes.every(node => node.provenance.kind === 'adopted'
      && (highestAuthorChapter === 0 || Boolean(node.provenance.source)))
  const repeatsAuthor = authorFilled && actual.provenance.kind !== 'derived' && !ownedByUpgradeableAdoption && value === actual.value
  const blanksAuthor = !value.trim() && (guardedDeath || (!allowEmptyValue && (authorFilled || authorBefore)))
  if (repeatsAuthor || blanksAuthor) return { kind: 'unchanged' }
  const hidesDeath = guardedDeath && !isDeathState(value, displayName)
  if (effectiveDecision === 'proposal-required' || hidesDeath) {
    return { kind: 'candidate', reason: actual.provenance.kind === 'legacy' ? 'legacy-protected' : 'author-protected' }
  }
  return { kind: 'apply' }
}

export interface LocalChapterProtectionResult {
  authoredChapterNodes: CharacterStateNode[]
  hasSameChapterAuthor: boolean
  hasStrictlyLaterAuthor: boolean
  inAuthorSaveWindow: boolean
  hasUnknownChapterLegacy: boolean
  authorBefore: boolean
  guardedDeath: boolean
  locallyProtectedAtChapter: boolean
  locallyProtected: boolean
}

export function evaluateFinalizedLocalChapterProtection(input: {
  field: CharacterStateTextField
  value: string
  displayName: string
  chapterNumber: number
  actual: CharacterFieldSnapshot
  nodes: readonly CharacterStateNode[]
  chapterStart: readonly CharacterStateNode[]
}): LocalChapterProtectionResult {
  const { field, value, displayName, chapterNumber, actual, nodes, chapterStart } = input
  const fieldNodes = nodes.filter(node => node.aspect === field)
  const authoredChapterNodes = fieldNodes.filter(node =>
    node.provenance.kind === 'author'
    || node.provenance.kind === 'adopted'
    || (node.provenance.kind === 'legacy' && node.provenance.authorChapter !== undefined),
  )
  const authorOrAdoptedNodes = fieldNodes.filter(node =>
    node.provenance.kind === 'author' || node.provenance.kind === 'adopted',
  )
  const latestAuthorOrAdopted = [...authorOrAdoptedNodes].sort((left, right) => left.seq - right.seq).at(-1)
  const before = chapterStart.find(node => node.aspect === field)
  const authorBefore = before !== undefined && before.provenance.kind !== 'derived'
  const guardedDeath = field === 'physicalState'
    && before !== undefined
    && (authorBefore || authoredChapterNodes.some(node => node.effectiveChapter <= chapterNumber))
    && (isDeathState(before.value, before.subjectName) || (authorBefore && writesCausedDeath(before.value, before.subjectName)))

  const hasSameChapterAuthor = authoredChapterNodes.some(node => node.effectiveChapter === chapterNumber)
  const hasStrictlyLaterAuthor = authoredChapterNodes.some(node => node.effectiveChapter > chapterNumber)
  const hasSameOrLaterAuthoredChapter = hasSameChapterAuthor || hasStrictlyLaterAuthor
  const inAuthorSaveWindow = fieldNodes.some(node =>
    node.provenance.kind === 'author'
    && node.effectiveChapter <= chapterNumber
    && (node.provenance.saveChapter ?? 0) >= chapterNumber,
  ) || (actual.provenance.kind === 'author' && actual.provenance.chapterNumber >= chapterNumber && !hasStrictlyLaterAuthor)
  const saveChapterProtected = (actual.provenance.kind === 'author' && actual.provenance.chapterNumber >= chapterNumber)
    || (latestAuthorOrAdopted?.provenance.kind === 'author' && (latestAuthorOrAdopted.provenance.saveChapter ?? 0) >= chapterNumber)
  const hasUnknownChapterLegacy = (actual.provenance.kind === 'legacy' && actual.value !== '')
    || (before?.provenance.kind === 'legacy' && before.provenance.authorChapter === undefined && before.value !== '')
  const hidesDeath = guardedDeath && !isDeathState(value, displayName)
  const locallyProtectedAtChapter = hasSameChapterAuthor || inAuthorSaveWindow || hasUnknownChapterLegacy || hidesDeath
  const locallyProtected = hasSameOrLaterAuthoredChapter || saveChapterProtected || hasUnknownChapterLegacy || hidesDeath

  return {
    authoredChapterNodes,
    hasSameChapterAuthor,
    hasStrictlyLaterAuthor,
    inAuthorSaveWindow,
    hasUnknownChapterLegacy,
    authorBefore,
    guardedDeath,
    locallyProtectedAtChapter,
    locallyProtected,
  }
}

export function hasLaterAuthoritativeDerivedOwner(
  db: BetterSqlite3.Database,
  input: {
    actual: CharacterFieldSnapshot
    fieldNodes: readonly CharacterStateNode[]
    chapterNumber: number
    excludeFinalizationId?: string
    trust?: GenerationTrustContext
  },
): boolean {
  const { actual, fieldNodes, chapterNumber, excludeFinalizationId } = input
  const trust = input.trust ?? readGenerationTrustContext(db)
  if (
    actual.provenance.kind === 'derived'
    && (!excludeFinalizationId || actual.provenance.source.finalizationId !== excludeFinalizationId)
    && actual.provenance.source.chapterNumber > chapterNumber
    && isAuthoritativeSource(db, actual.provenance.source)
    && isDerivedGenerationCurrent(
      actual.provenance.source,
      parseContinuityEpochGeneration(actual.sourceOrder?.continuityEpoch),
      trust,
    )
  ) {
    return true
  }
  return fieldNodes.some(node =>
    node.provenance.kind === 'derived'
    && (!excludeFinalizationId || node.provenance.source.finalizationId !== excludeFinalizationId)
    && node.effectiveChapter > chapterNumber
    && isAuthoritativeSource(db, node.provenance.source)
    && isDerivedGenerationCurrent(node.provenance.source, node.provenance.projectionGeneration, trust),
  )
}
