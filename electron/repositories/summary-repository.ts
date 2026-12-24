import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type BetterSqlite3 from 'better-sqlite3'
import { getProjectDb } from '../database'
import { isDeathState, writesCausedDeath } from '../../src/shared/character-death-state'
import type {
  FinalizedAuthorRelation,
  FinalizedCharacterStateCandidate,
  FinalizedCharacterStateDecisionReceipt,
  FinalizedCharacterStateDecisionRequest,
  FinalizedCharacterContext,
  PendingFinalizedCharacterStateCandidate,
  PendingFinalizedCharacterStateCandidateSummary,
  FinalizedCharacterReference,
  FinalizedCharacterStateResponse,
  FinalizedCharacterStateCommitReceipt,
  FinalizedContinuityFact,
  FinalizedRelationCandidate,
  FinalizedRelationChange,
  FinalizedRelationDecisionRequest,
  FinalizedRelationLine,
  PendingFinalizedRelationCandidate,
  FinalizedContinuityProjection,
  FinalizedSourceIdentity,
  FinalizedSourceReadResult,
  SaveFinalizedCharacterStateCandidatesRequest,
  SaveFinalizedContinuityRequest,
} from '../../src/shared/finalized-continuity'
import {
  CHARACTER_STATE_TEXT_FIELDS,
  characterRosterIdentityKey,
  type CharacterStateTextField,
} from '../../src/shared/character-roster'
import { derivedRelationRuns, latestNodesBefore, supersedesNode, type CharacterRelationNode, type CharacterStateNode, type ContinuityNode, type DerivedRelationRun } from '../../src/shared/character-continuity'
import { parseFinalizedCharacterStateResponse } from '../../src/shared/finalized-continuity'
import { hasCharacterIdentitySchema } from './character-repository'
import { commitCharacterIdentities, refreshCharacterIdentityProjection, refreshCharacterStateProjection } from './character-roster-repository'
import { CHARACTER_STATE_COLUMNS, appendDerivedCharacterStateNode, appendDerivedRelationNode, deleteCharacterRelationship, deleteDerivedContinuityForFinalization, derivedRelationSeries, readCharacterContinuityNodes, readCharacterStateNodes, readContinuityNodesWithCurrentNames, setCharacterStateColumnsAndMeta, updateCharacterStateMeta, writeCharacterStateField } from './character-continuity-repository'
import { filterCurrentContinuityNodes, isDerivedGenerationCurrent, parseContinuityEpochGeneration, readGenerationTrustContext } from './derived-continuity-trust'
import {
  activeCharacterRow,
  buildFinalizedCharacterStateCandidate,
  characterStateCandidateKey,
  evaluateFinalizedFieldPatch,
  FINALIZED_CHARACTER_SNAPSHOT_KIND,
  hasUniqueFrozenDisplayName,
  isAuthoritativeSource,
  readFinalizedNotesStatus,
  readFinalizedSourceFromDb,
  readFrozenCharacterSnapshot,
  sameSource,
  sha256,
  stateSnapshot,
  type CharacterStateCandidateRow,
  type FinalizedCharacterSnapshot,
} from './finalized-character-state-helpers'
import type { CharacterFieldSnapshot, DerivedSourceOrder } from '../../src/shared/character-identity'
import type { ProjectEpoch } from '../../src/shared/source-ref'
import { RECEIPTED_DRAFT_STATUS_SQL } from '../../src/shared/draft-status'

const FACT_CATEGORIES = new Set(['character-state', 'timeline', 'open-thread', 'plot'])
const CHARACTER_STATE_FIELDS = new Set<string>(CHARACTER_STATE_TEXT_FIELDS)

export function freezeFinalizedCharacterSnapshot(db: BetterSqlite3.Database, source: FinalizedSourceIdentity): void {
  if (!db.inTransaction) throw new Error('FINALIZED_CHARACTER_TRANSACTION_REQUIRED')
  if (!hasCharacterIdentitySchema(db)) return
  const identityRevision = db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number
  const characters = (db.prepare('SELECT character_id,name FROM characters WHERE retired=0 ORDER BY character_id').all() as { character_id: string; name: string }[])
    .map(row => ({ characterId: row.character_id, displayNameSnapshot: row.name,
      aliases: (db.prepare('SELECT DISTINCT name FROM character_aliases WHERE character_id=? AND valid_from<=? AND (valid_through IS NULL OR valid_through>=?) ORDER BY name')
        .all(row.character_id, identityRevision, identityRevision) as { name: string }[]).map(alias => alias.name) }))
  const snapshot: FinalizedCharacterSnapshot = { kind: FINALIZED_CHARACTER_SNAPSHOT_KIND, source: structuredClone(source), identityRevision, characters }
  const raw = JSON.stringify(snapshot)
  db.prepare('INSERT INTO character_identity_proposals(proposal_id,source_key,source_hash,raw_value,candidate_ids_json) VALUES(?,?,?,?,?)')
    .run(`fcs:${source.finalizationId}`, FINALIZED_CHARACTER_SNAPSHOT_KIND, sha256(raw), raw, '[]')
}

function normalizedFacts(value: unknown, chapterNumber: number): FinalizedContinuityFact[] {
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
      ...(Array.isArray(fact.characterRefs) ? { characterRefs: fact.characterRefs.map(value => {
        const ref = value as FinalizedCharacterReference
        if (!ref || typeof ref.characterId !== 'string' || !ref.characterId.trim() || typeof ref.displayNameSnapshot !== 'string'
          || !entities.includes(ref.displayNameSnapshot)) throw new Error('CONTINUITY_CHARACTER_REF_INVALID')
        return { characterId: ref.characterId, displayNameSnapshot: ref.displayNameSnapshot }
      }) } : {}),
    }
  })
}

function parseFacts(value: string, chapterNumber: number): FinalizedContinuityFact[] {
  try {
    return normalizedFacts(JSON.parse(value) as unknown, chapterNumber)
  } catch {
    return []
  }
}

function parseCharacterStateCandidates(value: string): FinalizedCharacterStateCandidate[] {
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

type StoredCharacterStateDecision = Omit<FinalizedCharacterStateDecisionReceipt, 'idempotent'> & { authorLinesBefore?: string[]; authorLinesAfter?: string[] }
const isAuthorLines = (value: unknown): value is string[] => Array.isArray(value) && value.every(line => typeof line === 'string')
interface CharacterStateCandidateStore {
  version: 2
  pending: FinalizedCharacterStateCandidate[]
  relationPending: FinalizedRelationCandidate[]
  receipts: StoredCharacterStateDecision[]
}

function isRelationCandidate(value: unknown): value is FinalizedRelationCandidate {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return ['candidateKey', 'sourceId', 'sourceName', 'targetId', 'targetName', 'value'].every(key => typeof candidate[key] === 'string' && candidate[key])
    && isFinalizedSource(candidate.source) && !!candidate.evidence && typeof candidate.evidence === 'object'
}

function parseCharacterStateCandidateStore(value: string): CharacterStateCandidateStore {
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
      return typeof receipt.candidateKey === 'string' && receipt.candidateKey
        && typeof receipt.operationId === 'string' && receipt.operationId
        && typeof receipt.payloadHash === 'string' && /^[a-f0-9]{64}$/u.test(receipt.payloadHash)
        && (receipt.decision === 'accept' || receipt.decision === 'decline')
        && isFinalizedSource(receipt.source)
        ? [{ candidateKey: receipt.candidateKey, operationId: receipt.operationId, payloadHash: receipt.payloadHash,
            decision: receipt.decision as StoredCharacterStateDecision['decision'], source: structuredClone(receipt.source),
            ...(isAuthorLines(receipt.authorLinesBefore) && isAuthorLines(receipt.authorLinesAfter)
              ? { authorLinesBefore: [...receipt.authorLinesBefore], authorLinesAfter: [...receipt.authorLinesAfter] } : {}) }]
        : []
    })
    return { version: 2, pending, relationPending, receipts }
  } catch {
    return { version: 2, pending: [], relationPending: [], receipts: [] }
  }
}

function isFinalizedSource(value: unknown): value is FinalizedSourceIdentity {
  if (!value || typeof value !== 'object') return false
  const source = value as Record<string, unknown>
  return Number.isSafeInteger(source.draftId) && (source.draftId as number) > 0
    && Number.isSafeInteger(source.chapterNumber) && (source.chapterNumber as number) > 0
    && typeof source.finalizationId === 'string' && Boolean(source.finalizationId)
    && typeof source.contentHash === 'string' && /^[a-f0-9]{64}$/u.test(source.contentHash)
}

function normalizeCharacterStateCandidates(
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

function readCurrentCharacterStateCandidateRow(db: BetterSqlite3.Database, draftId: number): CharacterStateCandidateRow {
  const row = currentCharacterStateCandidateRow(db, draftId)
  if (!row) throw new Error('FINALIZED_CHARACTER_STATE_SOURCE_CHANGED')
  return row
}

function requireNotesRow(db: BetterSqlite3.Database, draftId: number): CharacterStateCandidateRow {
  const row = currentCharacterStateCandidateRow(db, draftId)
  if (!row) throw new Error('GENERATION_FINALIZATION_PREDECESSOR_REQUIRED')
  return row
}

function currentCharacterStateCandidateRow(db: BetterSqlite3.Database, draftId: number): CharacterStateCandidateRow | undefined {
  const status = readFinalizedNotesStatus(db, draftId)
  return status.kind === 'current' ? status.row : undefined
}

function pendingCharacterStateCandidate(db: BetterSqlite3.Database, row: CharacterStateCandidateRow,
  candidate: FinalizedCharacterStateCandidate): PendingFinalizedCharacterStateCandidate | null {
  const source = { draftId: row.draftId, finalizationId: row.finalizationId,
    chapterNumber: row.chapterNumber, contentHash: row.contentHash }
  if (!candidate.characterId) return null
  const expectedKey = characterStateCandidateKey(source, candidate.characterId, candidate.field, candidate.value)
  const hasBoundMetadata = candidate.candidateKey !== undefined || candidate.source !== undefined
    || candidate.expectedFieldRevision !== undefined || candidate.expectedFieldValueHash !== undefined
  if (hasBoundMetadata && (!candidate.candidateKey || !candidate.source || !sameSource(candidate.source, source)
    || !Number.isSafeInteger(candidate.expectedFieldRevision) || candidate.expectedFieldRevision! < 0
    || !candidate.expectedFieldValueHash || !/^[a-f0-9]{64}$/u.test(candidate.expectedFieldValueHash)
    || candidate.candidateKey !== expectedKey)) return null
  const frozen = readFrozenCharacterSnapshot(db, source)
  if (!frozen || !frozen.characters.some(character => character.characterId === candidate.characterId
    && character.displayNameSnapshot === candidate.characterName)) return null
  if (hasBoundMetadata) return structuredClone(candidate) as PendingFinalizedCharacterStateCandidate
  const character = db.prepare('SELECT * FROM characters WHERE character_id=? AND retired=0').get(candidate.characterId) as Record<string, unknown> | undefined
  if (!character) return null
  const current = stateSnapshot(character, candidate.field, { projectId: 'candidate-upgrade', epoch: 'candidate-upgrade' })
  return { ...structuredClone(candidate), candidateKey: expectedKey, source, expectedFieldRevision: current.revision,
    expectedFieldValueHash: current.valueHash } as PendingFinalizedCharacterStateCandidate
}

function fitsCurrentField(character: Record<string, unknown>, candidate: PendingFinalizedCharacterStateCandidate): boolean {
  const current = stateSnapshot(character, candidate.field, { projectId: 'candidate-decision', epoch: 'candidate-decision' })
  return current.revision === candidate.expectedFieldRevision && current.valueHash === candidate.expectedFieldValueHash
}

interface AuthorRelationRow { relationshipId: string; relation: string; sourceId: string; sourceName: string; targetId: string; targetName: string }

function authorRelationRows(db: BetterSqlite3.Database, sourceId: string, targetId: string): AuthorRelationRow[] {
  return db.prepare(`SELECT r.relationship_id AS relationshipId,r.relation,r.source_character_id AS sourceId,a.name AS sourceName,r.target_character_id AS targetId,b.name AS targetName FROM character_relationships r
    JOIN characters a ON a.character_id=r.source_character_id JOIN characters b ON b.character_id=r.target_character_id
    WHERE r.source_character_id=? AND r.target_character_id=? AND a.retired=0 AND b.retired=0 ORDER BY r.relationship_id`).all(sourceId, targetId) as AuthorRelationRow[]
}

function authorRelationsOfPair(db: BetterSqlite3.Database, sourceId: string, targetId: string) {
  const forward = authorRelationRows(db, sourceId, targetId), backward = authorRelationRows(db, targetId, sourceId)
  const lines = [...forward, ...backward].map(row => JSON.stringify([row.sourceId, row.targetId, row.relation])).sort()
  return { rows: forward.length ? forward : backward, all: [...forward, ...backward].map(row => row.relation), lines }
}

const unorderedPairKey = (left: string, right: string) => JSON.stringify([left, right].sort())

type RelationStatement = Pick<FinalizedRelationChange, 'sourceId' | 'targetId' | 'relation'>

function relationCandidateKey(source: FinalizedSourceIdentity, change: RelationStatement): string {
  return `fcs-relation:${sha256(JSON.stringify([source.draftId, source.finalizationId, source.contentHash, change.sourceId, change.targetId, sha256(change.relation)]))}`
}

const candidateKeysInEitherDirection = (source: FinalizedSourceIdentity, change: RelationStatement) =>
  [relationCandidateKey(source, change), relationCandidateKey(source, { ...change, sourceId: change.targetId, targetId: change.sourceId })]

interface PairStatement { change: FinalizedRelationChange; matchesAuthor: boolean; authorLinesAtExtraction: string[] | undefined }

function oneStatementPerPair(changes: readonly FinalizedRelationChange[], authorRelations: FinalizedCharacterContext['authorRelations']): PairStatement[] {
  const statements = new Map<string, PairStatement>()
  for (const change of changes) {
    const pair = unorderedPairKey(change.sourceId, change.targetId)
    const authorAtExtraction = authorRelations?.filter(line => unorderedPairKey(line.sourceId, line.targetId) === pair)
    const matchesAuthor = !!authorAtExtraction?.some(line => line.relation === change.relation)
    const earlierDisagreesWithAuthor = statements.get(pair)?.matchesAuthor === false
    if (matchesAuthor && earlierDisagreesWithAuthor) continue
    statements.set(pair, { change, matchesAuthor, authorLinesAtExtraction: authorAtExtraction?.map(line => JSON.stringify([line.sourceId, line.targetId, line.relation])).sort() })
  }
  return [...statements.values()]
}

function commitDerivedRelations(db: BetterSqlite3.Database, context: FinalizedCharacterContext, changes: readonly FinalizedRelationChange[]): void {
  const { source } = context
  const name = (id: string) => context.characters.find(character => character.characterId === id)!.displayNameSnapshot
  const candidates: FinalizedRelationCandidate[] = []
  for (const { change, matchesAuthor, authorLinesAtExtraction } of oneStatementPerPair(changes, context.authorRelations)) {
    const series = derivedRelationSeries(change.sourceId, change.targetId)
    const ownLatest = filterCurrentContinuityNodes(db, readCharacterContinuityNodes(db, [change.sourceId, change.targetId]))
      .filter((node): node is CharacterRelationNode => node.aspect === 'relation' && node.relationshipId === series
        && node.provenance.kind === 'derived' && node.provenance.source.finalizationId === source.finalizationId)
      .sort((left, right) => left.seq - right.seq).at(-1)
    const names = { sourceName: name(change.sourceId), targetName: name(change.targetId) }
    if (ownLatest?.value !== change.relation || ownLatest.subjectId !== change.sourceId || !!ownLatest.matchedAuthor !== matchesAuthor)
      appendDerivedRelationNode(db, { ...change, ...names, source, quote: change.evidence, matchedAuthor: matchesAuthor, projectionGeneration: context.projectionGeneration })
    if (authorLinesAtExtraction?.length && !matchesAuthor) candidates.push({ candidateKey: relationCandidateKey(source, change), source: structuredClone(source), sourceId: change.sourceId, targetId: change.targetId,
      ...names, value: change.relation, evidence: change.evidence, authorLinesAtCreation: authorLinesAtExtraction })
  }
  if (changes.length) mergeRelationCandidates(db, source, changes, candidates)
}

function mergeRelationCandidates(db: BetterSqlite3.Database, source: FinalizedSourceIdentity,
  touched: ReadonlyArray<Pick<FinalizedRelationCandidate, 'sourceId' | 'targetId'>>, candidates: readonly FinalizedRelationCandidate[]): void {
  const row = candidates.length ? requireNotesRow(db, source.draftId) : currentCharacterStateCandidateRow(db, source.draftId)
  if (!row) return
  const store = parseCharacterStateCandidateStore(row.candidates)
  const decided = new Set(store.receipts.map(receipt => receipt.candidateKey))
  const stored = new Map(store.relationPending.map(candidate => [candidate.candidateKey, candidate]))
  const byPair = new Map(store.relationPending.map(candidate => [unorderedPairKey(candidate.sourceId, candidate.targetId), candidate]))
  for (const pair of touched) byPair.delete(unorderedPairKey(pair.sourceId, pair.targetId))
  for (const candidate of candidates) {
    const keys = candidateKeysInEitherDirection(source, { sourceId: candidate.sourceId, targetId: candidate.targetId, relation: candidate.value })
    if (keys.some(key => decided.has(key))) continue
    const earlier = keys.map(key => stored.get(key)).find(Boolean)
    byPair.set(unorderedPairKey(candidate.sourceId, candidate.targetId), { ...candidate, authorLinesAtCreation: earlier?.authorLinesAtCreation ?? candidate.authorLinesAtCreation })
  }
  if (isDeepStrictEqual([...byPair.values()], store.relationPending)) return
  store.relationPending = [...byPair.values()]
  db.prepare("UPDATE summary_snapshots_all SET character_state_candidates=?,created_at=datetime('now') WHERE id=?").run(JSON.stringify(store), row.id)
}

function candidateReceipts(db: BetterSqlite3.Database): StoredCharacterStateDecision[] {
  return (db.prepare("SELECT character_state_candidates AS candidates FROM summary_snapshots WHERE character_state_candidates<>'[]'").all() as Array<{ candidates: string }>)
    .flatMap(item => parseCharacterStateCandidateStore(item.candidates).receipts)
}

function markDeclinedRelations(db: BetterSqlite3.Database, nodes: ContinuityNode[]): ContinuityNode[] {
  const declinedKeys = new Set(candidateReceipts(db).filter(receipt => receipt.decision === 'decline').map(receipt => receipt.candidateKey))
  return nodes.map(node => node.aspect === 'relation' && node.provenance.kind === 'derived'
    && candidateKeysInEitherDirection(node.provenance.source, { sourceId: node.subjectId, targetId: node.targetId, relation: node.value }).some(key => declinedKeys.has(key))
    ? { ...node, authorDeclined: true as const } : node)
}

function relationDecisionPayloadHash(request: FinalizedRelationDecisionRequest): string {
  return sha256(JSON.stringify([request.draftId, request.candidateKey, request.expectedAuthorRelations, request.operationId, request.decision]))
}

function pendingRelationCandidates(db: BetterSqlite3.Database): PendingFinalizedRelationCandidate[] {
  const rows = db.prepare("SELECT draft_id AS draftId FROM summary_snapshots WHERE character_state_candidates<>'[]' ORDER BY chapter_number,draft_id")
    .all() as Array<{ draftId: number }>
  const standing = rows.flatMap(({ draftId }) => {
    try {
      const row = readCurrentCharacterStateCandidateRow(db, draftId)
      return parseCharacterStateCandidateStore(row.candidates).relationPending.flatMap(candidate => standingRelationCandidate(db, candidate) ?? [])
    } catch {
      return []
    }
  })
  if (!standing.length) return standing
  const runs = derivedRelationRuns(markDeclinedRelations(db, readCharacterContinuityNodes(db, standing.flatMap(candidate => [candidate.sourceId, candidate.targetId]))))
  const shown = new Set<DerivedRelationRun>()
  return standing.filter(candidate => {
    const run = runs.get(derivedRelationSeries(candidate.sourceId, candidate.targetId))?.find(item => item.observations.some(node =>
      node.provenance.kind === 'derived' && node.provenance.source.finalizationId === candidate.source.finalizationId))
    if (!run) return true
    if (run.declined || shown.has(run)) return false
    shown.add(run)
    return true
  })
}

function standingRelationCandidate(db: BetterSqlite3.Database, candidate: FinalizedRelationCandidate): PendingFinalizedRelationCandidate | null {
  const pair = authorRelationsOfPair(db, candidate.sourceId, candidate.targetId)
  if (!pair.rows.length || pair.all.includes(candidate.value)) return null
  if (candidate.authorLinesAtCreation && !onlyEarlierAdoptionsWroteSinceSnapshot(db, candidate, pair.lines)) return null
  const [row] = pair.rows
  const currentNames = row.sourceId === candidate.sourceId ? { sourceName: row.sourceName, targetName: row.targetName } : { sourceName: row.targetName, targetName: row.sourceName }
  return { ...structuredClone(candidate), ...currentNames, authorRelations: pair.rows.map(row => row.relation) }
}

function onlyEarlierAdoptionsWroteSinceSnapshot(db: BetterSqlite3.Database, candidate: FinalizedRelationCandidate, current: string[]): boolean {
  const snapshot = candidate.authorLinesAtCreation!
  const adoptions = new Map(candidateReceipts(db).filter(receipt => receipt.authorLinesAfter && receipt.source.chapterNumber < candidate.source.chapterNumber)
    .map(receipt => [receipt.operationId, receipt]))
  const writersNewestFirst = db.prepare(`SELECT json_extract(provenance_json,'$.operationId') FROM character_continuity_events
    WHERE aspect='relation' AND json_extract(provenance_json,'$.kind')<>'derived' AND subject_id IN (@source,@target) AND target_id IN (@source,@target)
    ORDER BY rowid DESC`).pluck().all({ source: candidate.sourceId, target: candidate.targetId }) as Array<string | null>
  let lines = current, last: string | null | undefined
  for (const writer of writersNewestFirst) {
    if (isDeepStrictEqual(lines, snapshot)) return true
    if (writer === last) continue
    const adoption = adoptions.get(writer ?? '')
    if (!adoption || !isDeepStrictEqual(adoption.authorLinesAfter, lines)) return false
    lines = adoption.authorLinesBefore!
    last = writer
  }
  return isDeepStrictEqual(lines, snapshot)
}

function finalizedRelationLines(db: BetterSqlite3.Database, characterId: string | null = null): FinalizedRelationLine[] {
  const pending = new Map(pendingRelationCandidates(db).map(candidate => [candidate.candidateKey, candidate]))
  const decided = new Set(candidateReceipts(db).map(receipt => receipt.candidateKey))
  const statementOf = (node: CharacterRelationNode): RelationStatement => ({ sourceId: node.subjectId, targetId: node.targetId, relation: node.value })
  return [...derivedRelationRuns(markDeclinedRelations(db, readContinuityNodesWithCurrentNames(db, characterId === null ? null : [characterId]))).values()].flatMap((runs): FinalizedRelationLine[] => {
    const { head, observations, declined } = runs.at(-1)!
    if (declined || head.provenance.kind !== 'derived' || !head.quote) return []
    const keyOf = (node: CharacterRelationNode) => node.provenance.kind === 'derived' ? candidateKeysInEitherDirection(node.provenance.source, statementOf(node)) : []
    const suggested = observations.flatMap(node => pending.get(keyOf(node)[0]) ?? []).at(0)
    if (suggested) return [{ ...suggested, adoptable: true, recordedOn: [] }]
    const { source } = head.provenance
    const { rows } = authorRelationsOfPair(db, head.subjectId, head.targetId)
    const settings = [...authorRelationRows(db, head.subjectId, head.targetId), ...authorRelationRows(db, head.targetId, head.subjectId)]
    const recordedOn = [...new Set(settings.filter(row => row.relation === head.value).map(row => row.sourceId))]
    const line = { candidateKey: keyOf(head)[0], source: structuredClone(source), sourceId: head.subjectId, sourceName: head.subjectName, targetId: head.targetId, targetName: head.targetName,
      value: head.value, evidence: head.quote, authorRelations: rows.map(row => row.relation), recordedOn }
    if (recordedOn.length) return [{ ...line, adoptable: false }]
    const authorSpoke = rows.length > 0 || !!head.matchedAuthor || observations.some(node => keyOf(node).some(key => decided.has(key)))
    return authorSpoke ? [] : [{ ...line, adoptable: !!currentCharacterStateCandidateRow(db, source.draftId) }]
  })
}

function adoptRelationCandidate(db: BetterSqlite3.Database, candidate: FinalizedRelationCandidate, operationId: string, scope: ProjectEpoch): Pick<StoredCharacterStateDecision, 'authorLinesBefore' | 'authorLinesAfter'> {
  const chapter = candidate.source.chapterNumber
  const { sourceId, targetId } = candidate
  const { rows, lines: before } = authorRelationsOfPair(db, sourceId, targetId)
  for (const row of rows) deleteCharacterRelationship(db, row, operationId, chapter)
  const revision = db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number
  commitCharacterIdentities(db, { approval: { operationId, expectedRevision: revision, action: 'author-edit',
    source: { kind: 'author', source: { projectId: scope.projectId, epoch: scope.epoch, sourceId: candidate.candidateKey, revision, contentHash: candidate.source.contentHash } } },
  changes: [], creations: [], retireIds: [], resolutions: [],
  relationships: [{ sourceCharacterId: sourceId, targetCharacterId: targetId, relation: candidate.value, effectiveChapter: chapter }] }, () => true)
  refreshCharacterIdentityProjection(db)
  return { authorLinesBefore: before, authorLinesAfter: authorRelationsOfPair(db, sourceId, targetId).lines }
}

function stateDecisionPayloadHash(request: FinalizedCharacterStateDecisionRequest): string {
  return sha256(JSON.stringify([request.draftId, request.candidateKey, request.characterId, request.field,
    request.expectedFieldRevision, request.expectedFieldValueHash, request.operationId, request.decision]))
}

export function invalidateContinuityProjectionFrom(
  db: BetterSqlite3.Database,
  chapterNumber: number,
): void {
  if (!Number.isSafeInteger(chapterNumber) || chapterNumber < 1) {
    throw new Error('CONTINUITY_INVALIDATION_CHAPTER_INVALID')
  }
  db.prepare(`
    UPDATE continuity_projection_meta
    SET generation = generation + 1,
        stale_from_chapter = CASE
          WHEN stale_from_chapter IS NULL OR stale_from_chapter > ? THEN ?
          ELSE stale_from_chapter
        END
    WHERE id = 'main'
  `).run(chapterNumber, chapterNumber)
}

function writeFrozenCharacterSnapshot(db: BetterSqlite3.Database, snapshot: FinalizedCharacterSnapshot): void {
  const normalized: FinalizedCharacterSnapshot = {
    kind: FINALIZED_CHARACTER_SNAPSHOT_KIND,
    source: structuredClone(snapshot.source),
    identityRevision: snapshot.identityRevision,
    characters: structuredClone(snapshot.characters),
    ...(snapshot.preservedCharacterRefs?.length ? { preservedCharacterRefs: structuredClone(snapshot.preservedCharacterRefs) } : {}),
  }
  const raw = JSON.stringify(normalized)
  const proposalId = `fcs:${snapshot.source.finalizationId}`
  const updated = db.prepare('UPDATE character_identity_proposals SET source_hash=?,raw_value=? WHERE proposal_id=?')
    .run(sha256(raw), raw, proposalId)
  if (updated.changes === 0) {
    db.prepare('INSERT INTO character_identity_proposals(proposal_id,source_key,source_hash,raw_value,candidate_ids_json) VALUES(?,?,?,?,?)')
      .run(proposalId, FINALIZED_CHARACTER_SNAPSHOT_KIND, sha256(raw), raw, '[]')
  }
}

function dedupeCharacterRefs(refs: readonly FinalizedCharacterReference[]): FinalizedCharacterReference[] {
  const byKey = new Map<string, FinalizedCharacterReference>()
  for (const ref of refs) {
    byKey.set(`${ref.characterId}\0${ref.displayNameSnapshot}`, {
      characterId: ref.characterId,
      displayNameSnapshot: ref.displayNameSnapshot,
    })
  }
  return [...byKey.values()].sort((left, right) =>
    left.characterId.localeCompare(right.characterId) || left.displayNameSnapshot.localeCompare(right.displayNameSnapshot),
  )
}

function parseProjectGeneration(epoch: string, projectId: string): number | null {
  if (!projectId || !epoch.startsWith(`${projectId}:`)) return null
  const suffix = epoch.slice(projectId.length + 1)
  return /^(0|[1-9][0-9]*)$/u.test(suffix) && Number.isSafeInteger(Number(suffix)) ? Number(suffix) : null
}

function fallbackFromRemainingNodes(
  db: BetterSqlite3.Database,
  projectId: string,
  chapterNumber: number,
  nextRevision: number,
  defaultGeneration: number,
  fieldNodes: readonly CharacterStateNode[],
): {
  value: string
  provenance: Record<string, unknown>
  snapshotProvenance: CharacterFieldSnapshot['provenance']
  sourceOrder?: DerivedSourceOrder
} {
  const candidates = fieldNodes.filter(node => node.provenance.kind !== 'derived' || node.effectiveChapter < chapterNumber)
  let winner: CharacterStateNode | undefined
  for (const node of candidates) {
    if (!winner || supersedesNode(node, winner)) winner = node
  }
  if (!winner) {
    return {
      value: '',
      provenance: { kind: 'legacy', revision: nextRevision },
      snapshotProvenance: { kind: 'legacy' },
    }
  }
  if (winner.provenance.kind === 'derived') {
    const source = structuredClone(winner.provenance.source)
    const draftVersion = (db.prepare('SELECT version FROM drafts WHERE id=?').pluck().get(source.draftId) as number | undefined) ?? 1
    const snapGeneration = currentCharacterStateCandidateRow(db, source.draftId)?.projectionGeneration
      ?? winner.provenance.projectionGeneration
      ?? defaultGeneration
    const sourceOrder: DerivedSourceOrder = {
      continuityEpoch: `${projectId}:${snapGeneration}`,
      chapterNumber: source.chapterNumber,
      authoritativeFinalizationRevision: draftVersion,
    }
    return {
      value: winner.value,
      provenance: { kind: 'derived', source, revision: nextRevision, sourceOrder },
      snapshotProvenance: { kind: 'derived', source: structuredClone(source) },
      sourceOrder: structuredClone(sourceOrder),
    }
  }
  if (winner.provenance.kind === 'author') {
    const chapter = Math.max(winner.effectiveChapter, winner.provenance.saveChapter ?? winner.effectiveChapter)
    return {
      value: winner.value,
      provenance: { kind: 'author', chapterNumber: chapter, revision: nextRevision },
      snapshotProvenance: { kind: 'author', chapterNumber: chapter },
    }
  }
  if (winner.provenance.kind === 'adopted') {
    const chapter = winner.provenance.source ? winner.provenance.source.chapterNumber : winner.effectiveChapter
    return {
      value: winner.value,
      provenance: { kind: 'author', chapterNumber: chapter, revision: nextRevision },
      snapshotProvenance: { kind: 'author', chapterNumber: chapter },
    }
  }
  if (winner.provenance.authorChapter !== undefined) {
    return {
      value: winner.value,
      provenance: { kind: 'author', chapterNumber: winner.provenance.authorChapter, revision: nextRevision },
      snapshotProvenance: { kind: 'author', chapterNumber: winner.provenance.authorChapter },
    }
  }
  return {
    value: winner.value,
    provenance: { kind: 'legacy', revision: nextRevision },
    snapshotProvenance: { kind: 'legacy' },
  }
}

function recomputeCharacterUpdatedAtChapter(
  db: BetterSqlite3.Database,
  characterId: string,
  values: Readonly<Record<CharacterStateTextField, string>>,
  provenance: Readonly<Record<string, unknown>>,
): number | null {
  const afterNodes = filterCurrentContinuityNodes(db, readCharacterStateNodes(db, [characterId]))
  const chapters: number[] = []
  for (const node of afterNodes) {
    if (node.provenance.kind === 'derived') chapters.push(node.provenance.source.chapterNumber)
    else if (node.provenance.kind === 'author') chapters.push(node.effectiveChapter)
    else if (node.provenance.kind === 'adopted') chapters.push(node.provenance.source ? node.provenance.source.chapterNumber : node.effectiveChapter)
    else if (node.provenance.authorChapter !== undefined) chapters.push(node.provenance.authorChapter)
  }
  const trust = readGenerationTrustContext(db)
  for (const field of CHARACTER_STATE_TEXT_FIELDS) {
    const entry = provenance[field] as { kind?: string; chapterNumber?: number; source?: FinalizedSourceIdentity; sourceOrder?: DerivedSourceOrder } | undefined
    if (!entry) continue
    if (entry.kind === 'author' && typeof entry.chapterNumber === 'number' && Number.isSafeInteger(entry.chapterNumber)) {
      chapters.push(entry.chapterNumber)
    } else if (entry.kind === 'derived' && entry.source && isAuthoritativeSource(db, entry.source)
      && isDerivedGenerationCurrent(entry.source, parseContinuityEpochGeneration(entry.sourceOrder?.continuityEpoch), trust)) {
      chapters.push(entry.source.chapterNumber)
    }
  }
  if (chapters.length > 0) return Math.max(...chapters)
  return CHARACTER_STATE_TEXT_FIELDS.some(field => values[field] !== '') ? 0 : null
}

export class SummaryRepository {
  static currentNotesGeneration(draftId: number, db: BetterSqlite3.Database): number | undefined {
    return currentCharacterStateCandidateRow(db, draftId)?.projectionGeneration
  }

  static readActiveFinalizedCharacterContext(draftId: number, scope: ProjectEpoch, database = getProjectDb()): FinalizedCharacterContext {
    if (!database || !scope.projectId?.trim() || !scope.epoch?.trim()) throw new Error('FINALIZED_CHARACTER_SCOPE_REQUIRED')
    const db = database
    return db.transaction(() => {
      const source = readFinalizedSourceFromDb(db, draftId)
      if (!source) throw new Error('FINALIZED_CHARACTER_SOURCE_CHANGED')
      const latest = db.prepare("SELECT id,version FROM drafts WHERE chapter_number=? AND status='finalized' ORDER BY version DESC,id DESC LIMIT 1")
        .get(source.source.chapterNumber) as { id: number; version: number } | undefined
      if (!latest || latest.id !== draftId) throw new Error('FINALIZED_CHARACTER_SOURCE_CHANGED')
      const notesStatus = readFinalizedNotesStatus(db, draftId)
      if (notesStatus.kind === 'stale') throw new Error('FINALIZED_CHARACTER_SOURCE_CHANGED')
      const projectionGeneration = notesStatus.kind === 'current' ? notesStatus.row.projectionGeneration : source.projectionGeneration
      const frozen = readFrozenCharacterSnapshot(db, source.source)
      if (!hasCharacterIdentitySchema(db) || !frozen) {
        return {
          projectId: scope.projectId,
          epoch: scope.epoch,
          source: source.source,
          content: source.content,
          projectionGeneration,
          identityRevision: 0,
          identityStatus: 'legacy' as const,
          sourceOrder: {
            continuityEpoch: `${scope.projectId}:${projectionGeneration}`,
            chapterNumber: source.source.chapterNumber,
            authoritativeFinalizationRevision: latest.version,
          },
          characters: [],
          authorRelations: [],
        }
      }
      const identityRevision = db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number
      const activeRows = db.prepare('SELECT * FROM characters WHERE retired=0 ORDER BY character_id').all() as Record<string, unknown>[]
      const characters = activeRows.map(row => {
        const characterId = row.character_id as string
        const aliases = (db.prepare('SELECT DISTINCT name FROM character_aliases WHERE character_id=? AND valid_from<=? AND (valid_through IS NULL OR valid_through>=?) ORDER BY name')
          .all(characterId, identityRevision, identityRevision) as { name: string }[]).map(alias => alias.name)
        return {
          characterId,
          displayNameSnapshot: String(row.name ?? ''),
          aliases,
          fields: CHARACTER_STATE_TEXT_FIELDS.map(field => stateSnapshot(row, field, scope)),
        }
      })
      const known = new Set(characters.map(character => character.characterId))
      const authorRelations = (db.prepare(`SELECT r.source_character_id AS sourceId,r.target_character_id AS targetId,c.name AS targetName,r.relation
        FROM character_relationships r JOIN characters c ON c.character_id=r.target_character_id WHERE c.retired=0 ORDER BY r.relationship_id`).all() as FinalizedAuthorRelation[])
        .filter(relation => known.has(relation.sourceId) && known.has(relation.targetId))
      return {
        projectId: scope.projectId,
        epoch: scope.epoch,
        source: source.source,
        content: source.content,
        projectionGeneration,
        identityRevision,
        identityStatus: 'bound' as const,
        sourceOrder: {
          continuityEpoch: `${scope.projectId}:${projectionGeneration}`,
          chapterNumber: source.source.chapterNumber,
          authoritativeFinalizationRevision: latest.version,
        },
        characters,
        authorRelations,
      }
    })()
  }

  static readFinalizedCharacterContext(draftId: number, scope: ProjectEpoch, database = getProjectDb()): FinalizedCharacterContext {
    if (!database || !scope.projectId?.trim() || !scope.epoch?.trim()) throw new Error('FINALIZED_CHARACTER_SCOPE_REQUIRED')
    const db = database
    return db.transaction(() => {
      const source = readFinalizedSourceFromDb(db, draftId)
      if (!source) throw new Error('FINALIZED_CHARACTER_SOURCE_CHANGED')
      const latest = db.prepare("SELECT id,version FROM drafts WHERE chapter_number=? AND status='finalized' ORDER BY version DESC,id DESC LIMIT 1")
        .get(source.source.chapterNumber) as { id: number; version: number } | undefined
      if (!latest || latest.id !== draftId) throw new Error('FINALIZED_CHARACTER_SOURCE_CHANGED')
      const frozen = readFrozenCharacterSnapshot(db, source.source)
      const characters = (frozen?.characters ?? []).map(character => {
        const row = db.prepare('SELECT * FROM characters WHERE character_id=? AND retired=0').get(character.characterId) as Record<string, unknown> | undefined
        if (!row) throw new Error('FINALIZED_CHARACTER_ID_RETIRED')
        return { ...structuredClone(character), fields: CHARACTER_STATE_TEXT_FIELDS.map(field => stateSnapshot(row, field, scope)) }
      })
      const known = new Set(characters.map(character => character.characterId))
      const authorRelations = frozen ? (db.prepare(`SELECT r.source_character_id AS sourceId,r.target_character_id AS targetId,c.name AS targetName,r.relation
        FROM character_relationships r JOIN characters c ON c.character_id=r.target_character_id WHERE c.retired=0 ORDER BY r.relationship_id`).all() as FinalizedAuthorRelation[])
        .filter(relation => known.has(relation.sourceId) && known.has(relation.targetId)) : []
      return { projectId: scope.projectId, epoch: scope.epoch, source: source.source, content: source.content, projectionGeneration: source.projectionGeneration,
        identityRevision: frozen?.identityRevision ?? 0, identityStatus: frozen ? 'bound' as const : 'legacy' as const,
        sourceOrder: { continuityEpoch: `${scope.projectId}:${source.projectionGeneration}`, chapterNumber: source.source.chapterNumber,
          authoritativeFinalizationRevision: latest.version }, characters, authorRelations }
    })()
  }

  static commitFinalizedCharacterStates(context: FinalizedCharacterContext, response: FinalizedCharacterStateResponse, database = getProjectDb(),
    originProjectId?: string): FinalizedCharacterStateCommitReceipt {
    if (!database) throw new Error('PROJECT_NOT_OPEN')
    const db = database
    return db.transaction(() => {
      const current = SummaryRepository.readFinalizedCharacterContext(context.source.draftId, context, db)
      const identity = (value: FinalizedCharacterContext) => ({ source: value.source, content: value.content, projectionGeneration: value.projectionGeneration,
        identityRevision: value.identityRevision, identityStatus: value.identityStatus, sourceOrder: value.sourceOrder,
        characters: value.characters.map(({ fields: _fields, ...character }) => { void _fields; return character }) })
      if (!isDeepStrictEqual(identity(current), identity(context)) || context.characters.some(character => character.fields.some(field =>
        field.characterId !== character.characterId || field.projectId !== context.projectId || field.epoch !== context.epoch))) throw new Error('FINALIZED_CHARACTER_CONTEXT_CHANGED')
      const verified = parseFinalizedCharacterStateResponse(JSON.stringify({ updates: response.updates, relations: response.relations.map(({ sourceId, targetId, ...change }) => ({ ...change, source: sourceId, target: targetId })) }), context)
      if (verified.unresolved.length) throw new Error('FINALIZED_CHARACTER_IDENTITY_REQUIRED')
      const receipt: FinalizedCharacterStateCommitReceipt = { applied: 0, unchanged: 0, candidates: [] }
      for (const update of verified.updates) {
        const captured = context.characters.find(item => item.characterId === update.characterId)!
        const currentCharacter = current.characters.find(item => item.characterId === update.characterId)!
        const row = db.prepare('SELECT cs_provenance FROM characters WHERE character_id=? AND retired=0').get(update.characterId) as { cs_provenance: string }
        const provenance = JSON.parse(row.cs_provenance || '{}') as Record<string, unknown>
        const nodes = filterCurrentContinuityNodes(db, readCharacterStateNodes(db, [update.characterId]))
        const chapterStart = latestNodesBefore(nodes, context.source.chapterNumber).states
        let changed = false
        for (const field of CHARACTER_STATE_TEXT_FIELDS) {
          if (!Object.hasOwn(update.currentState, field)) continue
          const base = captured.fields.find(item => item.field === field), actual = currentCharacter.fields.find(item => item.field === field)!
          if (!base || base.valueHash !== sha256(base.value)) throw new Error('FINALIZED_CHARACTER_CONTEXT_CHANGED')
          const value = update.currentState[field]!
          const outcome = evaluateFinalizedFieldPatch(db, {
            displayName: captured.displayNameSnapshot,
            value,
            actual,
            base,
            source: current.source,
            sourceOrder: current.sourceOrder,
            originProjectId,
            nodes,
            chapterStart,
          })
          if (outcome.kind === 'source-conflict') throw new Error('FINALIZED_CHARACTER_SOURCE_CONFLICT')
          if (outcome.kind === 'field-conflict') throw new Error('FINALIZED_CHARACTER_FIELD_CONFLICT')
          if (outcome.kind === 'unchanged') { receipt.unchanged++; continue }
          if (outcome.kind === 'candidate') {
            receipt.candidates.push(buildFinalizedCharacterStateCandidate({
              source: context.source,
              characterId: update.characterId,
              displayName: captured.displayNameSnapshot,
              field,
              value,
              evidence: update.evidence,
              actual,
              rawValue: update,
              reason: outcome.reason,
            }))
            continue
          }
          writeCharacterStateField(db, { characterId: update.characterId, characterName: captured.displayNameSnapshot, field, value,
            origin: { kind: 'derived', source: context.source, quote: update.evidence, fieldRevision: actual.revision + 1, projectionGeneration: context.projectionGeneration } })
          provenance[field] = { kind: 'derived', source: structuredClone(context.source), revision: actual.revision + 1, sourceOrder: structuredClone(context.sourceOrder) }
          receipt.applied++; changed = true
        }
        if (changed) updateCharacterStateMeta(db, update.characterId, provenance, context.source.chapterNumber)
      }
      if (receipt.candidates.length) SummaryRepository.saveFinalizedCharacterStateCandidates({ draftId: context.source.draftId, chapterNumber: context.source.chapterNumber,
        projectionGeneration: context.projectionGeneration, source: context.source, candidates: receipt.candidates }, db)
      commitDerivedRelations(db, context, verified.relations)
      if (receipt.applied) refreshCharacterStateProjection(db)
      return receipt
    }).immediate()
  }

  static commitRefreshedFinalizedCharacterStates(
    context: FinalizedCharacterContext,
    response: FinalizedCharacterStateResponse,
    database = getProjectDb(),
    originProjectId?: string,
    refreshToken: string = randomUUID(),
  ): FinalizedCharacterStateCommitReceipt {
    if (!database) throw new Error('PROJECT_NOT_OPEN')
    const db = database
    return db.transaction(() => {
      const current = SummaryRepository.readActiveFinalizedCharacterContext(context.source.draftId, context, db)
      const identity = (value: FinalizedCharacterContext) => ({
        source: value.source,
        content: value.content,
        projectionGeneration: value.projectionGeneration,
        identityRevision: value.identityRevision,
        identityStatus: value.identityStatus,
        sourceOrder: value.sourceOrder,
        characters: value.characters.map(({ fields: _fields, ...character }) => { void _fields; return character }),
      })
      if (!isDeepStrictEqual(identity(current), identity(context)) || context.characters.some(character => character.fields.some(field =>
        field.characterId !== character.characterId || field.projectId !== context.projectId || field.epoch !== context.epoch))) {
        throw new Error('FINALIZED_CHARACTER_CONTEXT_CHANGED')
      }
      const verified = parseFinalizedCharacterStateResponse(
        JSON.stringify({
          updates: response.updates,
          relations: response.relations.map(({ sourceId, targetId, ...change }) => ({ ...change, source: sourceId, target: targetId })),
        }),
        context,
      )
      if (verified.unresolved.length) throw new Error('FINALIZED_CHARACTER_IDENTITY_REQUIRED')
      const notesRow = requireNotesRow(db, context.source.draftId)
      if (notesRow.projectionGeneration !== context.projectionGeneration) throw new Error('CONTINUITY_GENERATION_STALE')

      if (hasCharacterIdentitySchema(db) && current.identityStatus === 'bound') {
        const previousFrozen = readFrozenCharacterSnapshot(db, context.source)
        const nextCharacters = current.characters.map(character => ({
          characterId: character.characterId,
          displayNameSnapshot: character.displayNameSnapshot,
          aliases: [...character.aliases],
        }))
        const rawFacts = db.prepare('SELECT continuity_facts FROM summary_snapshots WHERE id=?').pluck().get(notesRow.id) as string | undefined
        const existingFacts = rawFacts ? parseFacts(rawFacts, context.source.chapterNumber) : []
        const previouslyAllowed = new Set(
          [...(previousFrozen?.characters ?? []), ...(previousFrozen?.preservedCharacterRefs ?? [])]
            .map(ref => `${ref.characterId}\0${ref.displayNameSnapshot}`),
        )
        const nextPreserved = dedupeCharacterRefs(
          existingFacts.flatMap(fact => fact.characterRefs ?? []).filter(ref =>
            previouslyAllowed.has(`${ref.characterId}\0${ref.displayNameSnapshot}`)
            && !nextCharacters.some(character => character.characterId === ref.characterId && character.displayNameSnapshot === ref.displayNameSnapshot),
          ),
        )
        writeFrozenCharacterSnapshot(db, {
          kind: FINALIZED_CHARACTER_SNAPSHOT_KIND,
          source: context.source,
          identityRevision: current.identityRevision,
          characters: nextCharacters,
          ...(nextPreserved.length ? { preservedCharacterRefs: nextPreserved } : {}),
        })
      }

      deleteDerivedContinuityForFinalization(db, context.source.finalizationId)

      const updatesByCharacter = new Map(verified.updates.map(update => [update.characterId, update]))
      const chapterNumber = context.source.chapterNumber
      const trust = readGenerationTrustContext(db)
      const receipt: FinalizedCharacterStateCommitReceipt = { applied: 0, unchanged: 0, candidates: [] }
      let stateProjectionDirty = false

      for (const currentCharacter of current.characters) {
        const captured = context.characters.find(item => item.characterId === currentCharacter.characterId)!
        const update = updatesByCharacter.get(currentCharacter.characterId)
        const hasSelfOwnedColumn = currentCharacter.fields.some(field =>
          field.provenance.kind === 'derived' && field.provenance.source.finalizationId === context.source.finalizationId,
        )
        if (!update && !hasSelfOwnedColumn) continue

        const row = db.prepare('SELECT * FROM characters WHERE character_id=? AND retired=0').get(currentCharacter.characterId) as Record<string, unknown> | undefined
        if (!row) throw new Error('FINALIZED_CHARACTER_CONTEXT_CHANGED')
        const nextValues = Object.fromEntries(
          CHARACTER_STATE_TEXT_FIELDS.map(field => [field, String(row[CHARACTER_STATE_COLUMNS[field]] ?? '')]),
        ) as Record<CharacterStateTextField, string>
        const nextProvenance = JSON.parse(String(row.cs_provenance || '{}')) as Record<string, unknown>
        const nodes = filterCurrentContinuityNodes(db, readCharacterStateNodes(db, [currentCharacter.characterId]))
        const chapterStart = latestNodesBefore(nodes, chapterNumber).states
        let columnsChanged = false

        for (const field of CHARACTER_STATE_TEXT_FIELDS) {
          const base = captured.fields.find(item => item.field === field)
          const actual = currentCharacter.fields.find(item => item.field === field)!
          if (!base || base.valueHash !== sha256(base.value)) throw new Error('FINALIZED_CHARACTER_CONTEXT_CHANGED')

          const ownedBySelf = actual.provenance.kind === 'derived'
            && actual.provenance.source.finalizationId === context.source.finalizationId
          const ownerDraftAuthoritative = actual.provenance.kind === 'derived'
            && isAuthoritativeSource(db, actual.provenance.source)
          const ownerGenerationCurrent = actual.provenance.kind !== 'derived'
            || isDerivedGenerationCurrent(
              actual.provenance.source,
              parseContinuityEpochGeneration(actual.sourceOrder?.continuityEpoch),
              trust,
            )
          const ownerAuthoritative = ownerDraftAuthoritative && ownerGenerationCurrent
          const ownedByLaterAuthoritativeDerived = actual.provenance.kind === 'derived'
            && !ownedBySelf
            && ownerAuthoritative
            && actual.provenance.source.chapterNumber > chapterNumber

          const hasUpdateValue = update !== undefined && Object.hasOwn(update.currentState, field)
          if (!hasUpdateValue) {
            if (ownedBySelf) {
              if (actual.revision !== base.revision || actual.valueHash !== base.valueHash || !isDeepStrictEqual(actual.provenance, base.provenance)) {
                throw new Error('FINALIZED_CHARACTER_FIELD_CONFLICT')
              }
              const fieldNodes = nodes.filter(node => node.aspect === field)
              const fallback = fallbackFromRemainingNodes(
                db, context.projectId, chapterNumber, actual.revision + 1, context.projectionGeneration, fieldNodes,
              )
              nextValues[field] = fallback.value
              nextProvenance[field] = fallback.provenance
              columnsChanged = true
              stateProjectionDirty = true
            }
            continue
          }

          const value = update!.currentState[field]!
          const fieldNodes = nodes.filter(node => node.aspect === field)
          const authorOrAdoptedNodes = fieldNodes.filter(node =>
            node.provenance.kind === 'author' || node.provenance.kind === 'adopted',
          )
          const latestAuthorOrAdopted = [...authorOrAdoptedNodes].sort((left, right) => left.seq - right.seq).at(-1)
          const before = chapterStart.find(node => node.aspect === field)
          const authorBefore = before !== undefined && before.provenance.kind !== 'derived'
          const guardedDeath = field === 'physicalState'
            && before !== undefined
            && (authorBefore || authorOrAdoptedNodes.some(node => node.effectiveChapter <= chapterNumber))
            && (isDeathState(before.value, before.subjectName) || (authorBefore && writesCausedDeath(before.value, before.subjectName)))

          const class1 = authorOrAdoptedNodes.some(node => node.effectiveChapter >= chapterNumber)
          const class2 = (actual.provenance.kind === 'author' && actual.provenance.chapterNumber >= chapterNumber)
            || (latestAuthorOrAdopted?.provenance.kind === 'author' && (latestAuthorOrAdopted.provenance.saveChapter ?? 0) >= chapterNumber)
          const class3 = (actual.provenance.kind === 'legacy' && actual.value !== '')
            || (before?.provenance.kind === 'legacy' && before.provenance.authorChapter === undefined && before.value !== '')
          const class4 = guardedDeath && !isDeathState(value, captured.displayNameSnapshot)
          const locallyProtected = class1 || class2 || class3 || class4
          const blanksAuthorOrDeath = !value.trim() && (locallyProtected || authorBefore || guardedDeath)

          if (locallyProtected || blanksAuthorOrDeath) {
            let candidateActual: CharacterFieldSnapshot = actual
            if (ownedBySelf) {
              if (actual.revision !== base.revision || actual.valueHash !== base.valueHash || !isDeepStrictEqual(actual.provenance, base.provenance)) {
                throw new Error('FINALIZED_CHARACTER_FIELD_CONFLICT')
              }
              const fallback = fallbackFromRemainingNodes(
                db, context.projectId, chapterNumber, actual.revision + 1, context.projectionGeneration, fieldNodes,
              )
              nextValues[field] = fallback.value
              nextProvenance[field] = fallback.provenance
              columnsChanged = true
              stateProjectionDirty = true
              candidateActual = {
                ...actual,
                revision: actual.revision + 1,
                value: fallback.value,
                valueHash: sha256(fallback.value),
                provenance: fallback.snapshotProvenance,
                ...(fallback.sourceOrder ? { sourceOrder: fallback.sourceOrder } : { sourceOrder: undefined }),
              }
            }
            if (blanksAuthorOrDeath || ownedByLaterAuthoritativeDerived || (candidateActual.provenance.kind !== 'derived' && value === candidateActual.value)) {
              receipt.unchanged++
              continue
            }
            receipt.candidates.push(buildFinalizedCharacterStateCandidate({
              source: context.source,
              characterId: currentCharacter.characterId,
              displayName: captured.displayNameSnapshot,
              field,
              value,
              evidence: update!.evidence,
              actual: candidateActual,
              rawValue: update,
              reason: candidateActual.provenance.kind === 'legacy' || (class3 && candidateActual.provenance.kind !== 'author')
                ? 'legacy-protected'
                : 'author-protected',
            }))
            continue
          }

          if (ownedByLaterAuthoritativeDerived) {
            appendDerivedCharacterStateNode(db, {
              characterId: currentCharacter.characterId,
              characterName: captured.displayNameSnapshot,
              field,
              value,
              source: context.source,
              quote: update!.evidence,
              projectionGeneration: context.projectionGeneration,
              refreshToken,
            })
            receipt.applied++
            stateProjectionDirty = true
            continue
          }

          if (actual.revision !== base.revision || actual.valueHash !== base.valueHash || !isDeepStrictEqual(actual.provenance, base.provenance)) {
            throw new Error('FINALIZED_CHARACTER_FIELD_CONFLICT')
          }
          if (actual.provenance.kind === 'derived') {
            const prevOrder = actual.sourceOrder
            if (!prevOrder || prevOrder.chapterNumber !== actual.provenance.source.chapterNumber
              || !prevOrder.continuityEpoch || !Number.isSafeInteger(prevOrder.authoritativeFinalizationRevision)
              || prevOrder.authoritativeFinalizationRevision < 1) {
              throw new Error('FINALIZED_CHARACTER_SOURCE_CONFLICT')
            }
            const afterGen = parseProjectGeneration(current.sourceOrder.continuityEpoch, context.projectId)
            const beforeSameGen = parseProjectGeneration(prevOrder.continuityEpoch, context.projectId)
            const beforeOriginGen = beforeSameGen === null && originProjectId
              ? parseProjectGeneration(prevOrder.continuityEpoch, originProjectId)
              : null
            const validEpoch = afterGen !== null && (
              prevOrder.continuityEpoch === current.sourceOrder.continuityEpoch
              || (beforeSameGen !== null && (!ownerDraftAuthoritative || afterGen >= beforeSameGen))
              || (beforeOriginGen !== null && afterGen >= beforeOriginGen)
            )
            if (!validEpoch || (ownerAuthoritative && prevOrder.chapterNumber === chapterNumber
              && prevOrder.authoritativeFinalizationRevision > current.sourceOrder.authoritativeFinalizationRevision)) {
              throw new Error('FINALIZED_CHARACTER_SOURCE_CONFLICT')
            }
          }

          const nextRevision = actual.revision + 1
          appendDerivedCharacterStateNode(db, {
            characterId: currentCharacter.characterId,
            characterName: captured.displayNameSnapshot,
            field,
            value,
            source: context.source,
            quote: update!.evidence,
            projectionGeneration: context.projectionGeneration,
            refreshToken: `${refreshToken}:${nextRevision}`,
          })
          nextValues[field] = value
          nextProvenance[field] = {
            kind: 'derived',
            source: structuredClone(context.source),
            revision: nextRevision,
            sourceOrder: structuredClone(context.sourceOrder),
          }
          columnsChanged = true
          stateProjectionDirty = true
          receipt.applied++
        }

        if (columnsChanged) {
          const updatedAtChapter = recomputeCharacterUpdatedAtChapter(db, currentCharacter.characterId, nextValues, nextProvenance)
          setCharacterStateColumnsAndMeta(db, {
            characterId: currentCharacter.characterId,
            values: nextValues,
            provenance: nextProvenance,
            updatedAtChapter,
          })
        }
      }

      const store = parseCharacterStateCandidateStore(notesRow.candidates)
      const decided = new Set(store.receipts.map(item => item.candidateKey))

      const normalizedStateCandidates = receipt.candidates.length
        ? normalizeCharacterStateCandidates(db, receipt.candidates, context.source)
        : []
      const filteredStateCandidates = normalizedStateCandidates.filter(candidate =>
        !candidate.candidateKey || !decided.has(candidate.candidateKey),
      )
      receipt.candidates = filteredStateCandidates

      const mergedStatePending = new Map<string, FinalizedCharacterStateCandidate>()
      for (const existing of store.pending) {
        if (!existing.source || existing.source.finalizationId === context.source.finalizationId) continue
        mergedStatePending.set(`${existing.characterId ?? `legacy:${characterRosterIdentityKey(existing.characterName)}`}\u0000${existing.field}`, existing)
      }
      for (const candidate of filteredStateCandidates) {
        mergedStatePending.set(`${candidate.characterId ?? `legacy:${characterRosterIdentityKey(candidate.characterName)}`}\u0000${candidate.field}`, candidate)
      }
      store.pending = [...mergedStatePending.values()]

      const nameOf = (id: string) => current.characters.find(character => character.characterId === id)!.displayNameSnapshot
      const previousRelationByKey = new Map(store.relationPending.map(item => [item.candidateKey, item]))
      const nextRelationPending: FinalizedRelationCandidate[] = store.relationPending.filter(
        item => item.source.finalizationId !== context.source.finalizationId,
      )
      const byPair = new Map(nextRelationPending.map(item => [unorderedPairKey(item.sourceId, item.targetId), item]))
      for (const { change, matchesAuthor, authorLinesAtExtraction } of oneStatementPerPair(verified.relations, context.authorRelations)) {
        const names = { sourceName: nameOf(change.sourceId), targetName: nameOf(change.targetId) }
        appendDerivedRelationNode(db, {
          ...change,
          ...names,
          source: context.source,
          quote: change.evidence,
          matchedAuthor: matchesAuthor,
          projectionGeneration: context.projectionGeneration,
        })
        stateProjectionDirty = true
        if (authorLinesAtExtraction?.length && !matchesAuthor) {
          const keys = candidateKeysInEitherDirection(context.source, { sourceId: change.sourceId, targetId: change.targetId, relation: change.relation })
          if (keys.some(key => decided.has(key))) continue
          const earlier = keys.map(key => previousRelationByKey.get(key)).find(Boolean)
          byPair.set(unorderedPairKey(change.sourceId, change.targetId), {
            candidateKey: keys[0]!,
            source: structuredClone(context.source),
            sourceId: change.sourceId,
            targetId: change.targetId,
            ...names,
            value: change.relation,
            evidence: change.evidence,
            authorLinesAtCreation: earlier?.authorLinesAtCreation ?? authorLinesAtExtraction,
          })
        }
      }
      store.relationPending = [...byPair.values()]
      db.prepare("UPDATE summary_snapshots_all SET character_state_candidates=?,created_at=datetime('now') WHERE id=?")
        .run(JSON.stringify(store), notesRow.id)

      if (receipt.applied || stateProjectionDirty) refreshCharacterStateProjection(db)
      return receipt
    }).immediate()
  }

  static listPendingFinalizedCharacterStateCandidates(database = getProjectDb()): PendingFinalizedCharacterStateCandidateSummary[] {
    if (!database) return []
    const rows = database.prepare("SELECT draft_id AS draftId FROM summary_snapshots WHERE character_state_candidates<>'[]'")
      .all() as Array<{ draftId: number }>
    return rows.flatMap(({ draftId }) => {
      try {
        const row = readCurrentCharacterStateCandidateRow(database, draftId)
        return parseCharacterStateCandidateStore(row.candidates).pending.flatMap(candidate => {
          const pending = pendingCharacterStateCandidate(database, row, candidate)
          const character = pending && activeCharacterRow(database, pending.characterId)
          return character && fitsCurrentField(character, pending) ? [{ draftId, candidateKey: pending.candidateKey, finalizationId: pending.source.finalizationId,
            characterId: pending.characterId, characterName: pending.characterName, field: pending.field }] : []
        })
      } catch {
        return []
      }
    }).sort((left, right) => left.draftId - right.draftId || left.candidateKey.localeCompare(right.candidateKey))
  }

  static listPendingFinalizedRelationCandidates(database = getProjectDb()): PendingFinalizedRelationCandidate[] {
    return database ? pendingRelationCandidates(database) : []
  }

  static listFinalizedRelations(characterId: string, db: BetterSqlite3.Database): FinalizedRelationLine[] {
    return finalizedRelationLines(db, characterId).filter(line => !line.recordedOn.includes(characterId))
  }

  static readContinuityNodesForWriting(characterIds: readonly string[], db: BetterSqlite3.Database): ContinuityNode[] {
    return markDeclinedRelations(db, filterCurrentContinuityNodes(db, readCharacterContinuityNodes(db, characterIds)))
  }

  static readContinuityNodesForPreflight(db: BetterSqlite3.Database): ContinuityNode[] {
    return markDeclinedRelations(db, filterCurrentContinuityNodes(db, readContinuityNodesWithCurrentNames(db)))
  }

  static decideFinalizedRelationCandidate(request: FinalizedRelationDecisionRequest, scope: ProjectEpoch, database = getProjectDb()): FinalizedCharacterStateDecisionReceipt {
    if (!database || !request || !Number.isSafeInteger(request.draftId) || request.draftId < 1 || !request.candidateKey?.trim() || !request.operationId?.trim()
      || !Array.isArray(request.expectedAuthorRelations) || request.decision !== 'accept' && request.decision !== 'decline') throw new Error('FINALIZED_CHARACTER_STATE_DECISION_INVALID')
    const db = database
    return db.transaction(() => {
      const payloadHash = relationDecisionPayloadHash(request)
      const replay = candidateReceipts(db).find(receipt => receipt.operationId === request.operationId)
      if (replay) {
        if (replay.payloadHash !== payloadHash) throw new Error('FINALIZED_CHARACTER_STATE_OPERATION_CONFLICT')
        return { ...structuredClone(replay), idempotent: true }
      }
      const row = readCurrentCharacterStateCandidateRow(db, request.draftId)
      const store = parseCharacterStateCandidateStore(row.candidates)
      const candidate = pendingRelationCandidates(db).find(item => item.candidateKey === request.candidateKey)
        ?? finalizedRelationLines(db).find(item => item.adoptable && item.candidateKey === request.candidateKey)
      if (!candidate || candidate.source.draftId !== request.draftId) throw new Error('FINALIZED_CHARACTER_STATE_CANDIDATE_NOT_FOUND')
      if (!isDeepStrictEqual(candidate.authorRelations, request.expectedAuthorRelations)) throw new Error('FINALIZED_CHARACTER_STATE_FIELD_CONFLICT')
      const adoption = request.decision === 'accept' ? adoptRelationCandidate(db, candidate, request.operationId, scope) : {}
      const receipt: StoredCharacterStateDecision = { candidateKey: candidate.candidateKey, operationId: request.operationId, payloadHash, decision: request.decision, source: structuredClone(candidate.source), ...adoption }
      store.relationPending = store.relationPending.filter(item => item.candidateKey !== candidate.candidateKey)
      store.receipts.push(receipt)
      db.prepare("UPDATE summary_snapshots_all SET character_state_candidates=?,created_at=datetime('now') WHERE id=?").run(JSON.stringify(store), row.id)
      return { ...structuredClone(receipt), idempotent: false }
    }).immediate()
  }

  static readPendingFinalizedCharacterStateCandidate(draftId: number, candidateKey: string,
    database = getProjectDb()): PendingFinalizedCharacterStateCandidate {
    if (!database || !Number.isSafeInteger(draftId) || draftId < 1 || !candidateKey?.trim()) {
      throw new Error('FINALIZED_CHARACTER_STATE_CANDIDATE_INVALID')
    }
    return database.transaction(() => {
      const row = readCurrentCharacterStateCandidateRow(database, draftId)
      const store = parseCharacterStateCandidateStore(row.candidates)
      const index = store.pending.findIndex(item => pendingCharacterStateCandidate(database, row, item)?.candidateKey === candidateKey)
      if (index < 0) throw new Error('FINALIZED_CHARACTER_STATE_CANDIDATE_NOT_FOUND')
      const candidate = pendingCharacterStateCandidate(database, row, store.pending[index])!
      if (!store.pending[index].candidateKey) {
        store.pending[index] = candidate
        database.prepare('UPDATE summary_snapshots_all SET character_state_candidates=?,created_at=datetime(\'now\') WHERE id=?')
          .run(JSON.stringify(store), row.id)
      }
      return candidate
    }).immediate()
  }

  static decideFinalizedCharacterStateCandidate(request: FinalizedCharacterStateDecisionRequest,
    database = getProjectDb()): FinalizedCharacterStateDecisionReceipt {
    if (!database || !request || !Number.isSafeInteger(request.draftId) || request.draftId < 1
      || !request.candidateKey?.trim() || !request.characterId?.trim() || !CHARACTER_STATE_FIELDS.has(request.field)
      || !Number.isSafeInteger(request.expectedFieldRevision) || request.expectedFieldRevision < 0
      || !/^[a-f0-9]{64}$/u.test(request.expectedFieldValueHash) || !request.operationId?.trim()
      || request.decision !== 'accept' && request.decision !== 'decline') {
      throw new Error('FINALIZED_CHARACTER_STATE_DECISION_INVALID')
    }
    const db = database
    return db.transaction(() => {
      const payloadHash = stateDecisionPayloadHash(request)
      const replay = candidateReceipts(db).find(receipt => receipt.operationId === request.operationId)
      if (replay) {
        if (replay.payloadHash !== payloadHash) throw new Error('FINALIZED_CHARACTER_STATE_OPERATION_CONFLICT')
        return { ...structuredClone(replay), idempotent: true }
      }
      const row = readCurrentCharacterStateCandidateRow(db, request.draftId)
      const store = parseCharacterStateCandidateStore(row.candidates)
      const candidate = store.pending.map(item => pendingCharacterStateCandidate(db, row, item))
        .find((item): item is PendingFinalizedCharacterStateCandidate => item?.candidateKey === request.candidateKey)
      if (!candidate || candidate.characterId !== request.characterId || candidate.field !== request.field
        || candidate.expectedFieldRevision !== request.expectedFieldRevision
        || candidate.expectedFieldValueHash !== request.expectedFieldValueHash) {
        throw new Error('FINALIZED_CHARACTER_STATE_CANDIDATE_NOT_FOUND')
      }
      if (request.decision === 'accept') {
        const character = activeCharacterRow(db, candidate.characterId)
        if (!character) throw new Error('FINALIZED_CHARACTER_STATE_CANDIDATE_NOT_FOUND')
        if (!fitsCurrentField(character, candidate)) throw new Error('FINALIZED_CHARACTER_STATE_FIELD_CONFLICT')
        const provenance = JSON.parse(String(character.cs_provenance || '{}')) as Record<string, unknown>
        provenance[candidate.field] = { kind: 'author', chapterNumber: candidate.source.chapterNumber, revision: candidate.expectedFieldRevision + 1 }
        if (!writeCharacterStateField(db, { characterId: candidate.characterId, characterName: String(character.name), field: candidate.field, value: candidate.value,
          origin: { kind: 'adopted', operationId: request.operationId, source: candidate.source, quote: candidate.evidence } })) throw new Error('FINALIZED_CHARACTER_STATE_FIELD_CONFLICT')
        updateCharacterStateMeta(db, candidate.characterId, provenance, candidate.source.chapterNumber)
        refreshCharacterStateProjection(db)
      }
      const receipt: StoredCharacterStateDecision = { candidateKey: candidate.candidateKey,
        operationId: request.operationId, payloadHash, decision: request.decision, source: structuredClone(candidate.source) }
      store.pending = store.pending.filter(item => item.candidateKey !== candidate.candidateKey)
      store.receipts.push(receipt)
      db.prepare('UPDATE summary_snapshots_all SET character_state_candidates=?,created_at=datetime(\'now\') WHERE id=?')
        .run(JSON.stringify(store), row.id)
      return { ...structuredClone(receipt), idempotent: false }
    }).immediate()
  }

  static saveFinalizedContinuity(input: SaveFinalizedContinuityRequest, db = getProjectDb()): void {
    if (!db) throw new Error('PROJECT_NOT_OPEN')
    const chapterNotes = input.chapterNotes.trim()
    const normalized = normalizedFacts(input.facts ?? [], input.chapterNumber)
    const facts = JSON.stringify(normalized)
    if (
      !Number.isSafeInteger(input.draftId)
      || input.draftId < 1
      || !Number.isSafeInteger(input.chapterNumber)
      || input.chapterNumber < 1
      || !Number.isSafeInteger(input.projectionGeneration)
      || input.projectionGeneration < 0
      || !chapterNotes
    ) throw new Error('CONTINUITY_PROJECTION_INVALID')

    db.transaction(() => {
      const snapshot = readFinalizedSourceFromDb(db, input.draftId)
      if (!snapshot || !sameSource(snapshot.source, input.source) || input.chapterNumber !== snapshot.source.chapterNumber) {
        throw new Error('CONTINUITY_SOURCE_STALE')
      }
      if (normalized.some(fact => !snapshot.content.includes(fact.evidence))) {
        throw new Error('CONTINUITY_EVIDENCE_NOT_IN_SOURCE')
      }
      if (hasCharacterIdentitySchema(db)) {
        const identities = readFrozenCharacterSnapshot(db, snapshot.source)
        for (const fact of normalized) {
          if (fact.characterRefs?.some(ref => !identities?.characters.some(character => character.characterId === ref.characterId
            && character.displayNameSnapshot === ref.displayNameSnapshot))) throw new Error('FINALIZED_CHARACTER_IDENTITY_REQUIRED')
          if (fact.entities.some(entity => {
            if (!identities?.characters.some(character => character.displayNameSnapshot === entity)) return false
            const refs = fact.characterRefs?.filter(ref => ref.displayNameSnapshot === entity) ?? []
            return refs.length !== 1 || !identities?.characters.some(character => character.characterId === refs[0].characterId
              && character.displayNameSnapshot === entity)
              || identities.characters.filter(character => character.displayNameSnapshot === entity).length !== 1
          })) throw new Error('FINALIZED_CHARACTER_IDENTITY_REQUIRED')
        }
      }
      const generation = (db.prepare(`
        SELECT generation FROM continuity_projection_meta WHERE id = 'main'
      `).get() as { generation: number }).generation
      if (input.projectionGeneration !== generation) {
        throw new Error('CONTINUITY_GENERATION_STALE')
      }
      const updated = db.prepare(`
        UPDATE summary_snapshots_all
        SET chapter_number = ?, chapter_notes = ?, continuity_facts = ?,
            source_finalization_id = ?, source_content_hash = ?, projection_generation = ?,
            created_at = datetime('now')
        WHERE draft_id = ?
      `).run(
        input.chapterNumber,
        chapterNotes,
        facts,
        input.source.finalizationId,
        input.source.contentHash,
        input.projectionGeneration,
        input.draftId,
      )
      if (updated.changes === 0) {
        db.prepare(`
          INSERT INTO summary_snapshots_all (
            draft_id, chapter_number, chapter_notes, continuity_facts,
            source_finalization_id, source_content_hash, projection_generation
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          input.draftId,
          input.chapterNumber,
          chapterNotes,
          facts,
          input.source.finalizationId,
          input.source.contentHash,
          input.projectionGeneration,
        )
      }
    })()
  }

  static refreshFinalizedContinuity(input: SaveFinalizedContinuityRequest, db = getProjectDb()): void {
    if (!db) throw new Error('PROJECT_NOT_OPEN')
    const chapterNotes = input.chapterNotes.trim()
    const normalized = normalizedFacts(input.facts ?? [], input.chapterNumber)
    const facts = JSON.stringify(normalized)
    if (
      !Number.isSafeInteger(input.draftId)
      || input.draftId < 1
      || !Number.isSafeInteger(input.chapterNumber)
      || input.chapterNumber < 1
      || !Number.isSafeInteger(input.projectionGeneration)
      || input.projectionGeneration < 0
      || !chapterNotes
    ) throw new Error('CONTINUITY_PROJECTION_INVALID')

    db.transaction(() => {
      const snapshot = readFinalizedSourceFromDb(db, input.draftId)
      if (!snapshot || !sameSource(snapshot.source, input.source) || input.chapterNumber !== snapshot.source.chapterNumber) {
        throw new Error('CONTINUITY_SOURCE_STALE')
      }
      const notesStatus = readFinalizedNotesStatus(db, input.draftId)
      if (notesStatus.kind === 'stale') throw new Error('CONTINUITY_GENERATION_STALE')
      const expectedGeneration = notesStatus.kind === 'current' ? notesStatus.row.projectionGeneration : snapshot.projectionGeneration
      if (input.projectionGeneration !== expectedGeneration) throw new Error('CONTINUITY_GENERATION_STALE')
      if (normalized.some(fact => !snapshot.content.includes(fact.evidence))) {
        throw new Error('CONTINUITY_EVIDENCE_NOT_IN_SOURCE')
      }
      if (hasCharacterIdentitySchema(db)) {
        const frozen = readFrozenCharacterSnapshot(db, snapshot.source)
        const activeCharacters = db.prepare('SELECT character_id AS characterId, name AS displayNameSnapshot FROM characters WHERE retired=0 ORDER BY character_id')
          .all() as FinalizedCharacterReference[]
        if (frozen) {
          const matchesActiveUnique = (characterId: string, displayName: string) =>
            activeCharacters.some(character => character.characterId === characterId && character.displayNameSnapshot === displayName)
            && activeCharacters.filter(character => character.displayNameSnapshot === displayName).length === 1
          const matchesFrozenUnique = (characterId: string, displayName: string) =>
            frozen.characters.some(character => character.characterId === characterId && character.displayNameSnapshot === displayName)
            && frozen.characters.filter(character => character.displayNameSnapshot === displayName).length === 1
          const matchesPreserved = (characterId: string, displayName: string) =>
            (frozen.preservedCharacterRefs ?? []).some(ref => ref.characterId === characterId && ref.displayNameSnapshot === displayName)
          const validRef = (ref: FinalizedCharacterReference) =>
            matchesActiveUnique(ref.characterId, ref.displayNameSnapshot)
            || matchesFrozenUnique(ref.characterId, ref.displayNameSnapshot)
            || matchesPreserved(ref.characterId, ref.displayNameSnapshot)

          for (const fact of normalized) {
            if (fact.characterRefs?.some(ref => !validRef(ref))) throw new Error('FINALIZED_CHARACTER_IDENTITY_REQUIRED')
            if (fact.entities.some(entity => {
              if (!activeCharacters.some(character => character.displayNameSnapshot === entity)) return false
              const refs = fact.characterRefs?.filter(ref => ref.displayNameSnapshot === entity) ?? []
              return refs.length !== 1 || !matchesActiveUnique(refs[0]!.characterId, entity)
            })) throw new Error('FINALIZED_CHARACTER_IDENTITY_REQUIRED')
          }

          const nextPreserved = dedupeCharacterRefs(
            normalized.flatMap(fact => fact.characterRefs ?? []).filter(ref =>
              !frozen.characters.some(character => character.characterId === ref.characterId && character.displayNameSnapshot === ref.displayNameSnapshot),
            ),
          )
          if (nextPreserved.length > 0 || frozen.preservedCharacterRefs !== undefined) {
            writeFrozenCharacterSnapshot(db, {
              ...frozen,
              ...(nextPreserved.length ? { preservedCharacterRefs: nextPreserved } : { preservedCharacterRefs: undefined }),
            })
          }
        }
      }

      if (notesStatus.kind === 'current') {
        db.prepare(`
          UPDATE summary_snapshots_all
          SET chapter_notes = ?, continuity_facts = ?, created_at = datetime('now')
          WHERE id = ?
        `).run(chapterNotes, facts, notesStatus.row.id)
      } else {
        db.prepare(`
          INSERT INTO summary_snapshots_all (
            draft_id, chapter_number, chapter_notes, continuity_facts,
            source_finalization_id, source_content_hash, projection_generation
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          input.draftId,
          input.chapterNumber,
          chapterNotes,
          facts,
          input.source.finalizationId,
          input.source.contentHash,
          input.projectionGeneration,
        )
      }
    })()
  }

  static saveFinalizedCharacterStateCandidates(input: SaveFinalizedCharacterStateCandidatesRequest, db = getProjectDb()): void {
    if (!db) throw new Error('PROJECT_NOT_OPEN')
    if (
      !Number.isSafeInteger(input.draftId)
      || input.draftId < 1
      || !Number.isSafeInteger(input.chapterNumber)
      || input.chapterNumber < 1
      || !Number.isSafeInteger(input.projectionGeneration)
      || input.projectionGeneration < 0
    ) throw new Error('CONTINUITY_CHARACTER_STATE_CANDIDATES_INVALID')

    db.transaction(() => {
      const snapshot = readFinalizedSourceFromDb(db, input.draftId)
      if (!snapshot || !sameSource(snapshot.source, input.source) || input.chapterNumber !== snapshot.source.chapterNumber) {
        throw new Error('CONTINUITY_SOURCE_STALE')
      }
      if (input.projectionGeneration !== snapshot.projectionGeneration) {
        throw new Error('CONTINUITY_GENERATION_STALE')
      }
      const store = parseCharacterStateCandidateStore(requireNotesRow(db, input.draftId).candidates)
      const merged = new Map<string, FinalizedCharacterStateCandidate>()
      for (const candidate of [
        ...store.pending,
        ...normalizeCharacterStateCandidates(db, input.candidates, input.source),
      ]) {
        if (candidate.candidateKey && store.receipts.some(receipt => receipt.candidateKey === candidate.candidateKey)) continue
        merged.set(`${candidate.characterId ?? `legacy:${characterRosterIdentityKey(candidate.characterName)}`}\u0000${candidate.field}`, candidate)
      }
      store.pending = [...merged.values()]
      db.prepare(`
        UPDATE summary_snapshots_all
        SET character_state_candidates = ?, created_at = datetime('now')
        WHERE draft_id = ?
      `).run(JSON.stringify(store), input.draftId)
    })()
  }

  static listFinalizedContinuityBefore(chapterNumber: number, db = getProjectDb()): FinalizedContinuityProjection[] {
    if (!db) return []
    if (!Number.isSafeInteger(chapterNumber) || chapterNumber < 1) {
      throw new Error('CONTINUITY_TARGET_CHAPTER_INVALID')
    }
    const rows = db.prepare(`
      SELECT summary_snapshots.draft_id AS draftId,
             summary_snapshots.chapter_number AS chapterNumber,
             COALESCE(current_outbox.chapter_title, '') AS chapterTitle,
             summary_snapshots.chapter_notes AS chapterNotes,
             summary_snapshots.continuity_facts AS continuityFacts,
             summary_snapshots.character_state_candidates AS characterStateCandidates,
             summary_snapshots.source_finalization_id AS sourceFinalizationId,
             summary_snapshots.source_content_hash AS sourceContentHash,
             summary_snapshots.projection_generation AS projectionGeneration,
             current_drafts.id AS currentDraftId,
             current_drafts.status AS currentDraftStatus,
             current_outbox.finalization_id AS currentFinalizationId,
             current_outbox.content_hash AS currentContentHash,
             current_outbox.content_snapshot AS contentSnapshot,
             current_contents.body AS currentContent,
             continuity_projection_meta.generation AS currentGeneration,
             continuity_projection_meta.stale_from_chapter AS staleFromChapter
      FROM summary_snapshots
      JOIN drafts ON drafts.id = summary_snapshots.draft_id
      JOIN contents ON contents.id = drafts.content_id
      LEFT JOIN drafts current_drafts ON current_drafts.chapter_number = drafts.chapter_number
        AND current_drafts.status = 'finalized'
        AND NOT EXISTS (
          SELECT 1 FROM drafts newer
          WHERE newer.chapter_number = current_drafts.chapter_number
            AND newer.status = 'finalized'
            AND (newer.version > current_drafts.version OR (newer.version = current_drafts.version AND newer.id > current_drafts.id))
        )
      LEFT JOIN contents current_contents ON current_contents.id = current_drafts.content_id
      LEFT JOIN finalization_outbox current_outbox ON current_outbox.draft_id = current_drafts.id
      JOIN continuity_projection_meta ON continuity_projection_meta.id = 'main'
      WHERE summary_snapshots.draft_id IS NOT NULL
        AND summary_snapshots.chapter_number < ?
        AND summary_snapshots.chapter_notes <> ''
        AND drafts.status IN (${RECEIPTED_DRAFT_STATUS_SQL})
        AND NOT EXISTS (
          SELECT 1 FROM summary_snapshots newer_summary
          WHERE newer_summary.chapter_number = summary_snapshots.chapter_number
            AND newer_summary.chapter_notes <> '' AND newer_summary.id > summary_snapshots.id
        )
      ORDER BY summary_snapshots.chapter_number ASC, summary_snapshots.draft_id ASC
    `).all(chapterNumber) as Array<Omit<FinalizedContinuityProjection, 'facts' | 'characterStateCandidates' | 'source' | 'sourceStatus'> & {
      continuityFacts: string
      characterStateCandidates: string
      sourceFinalizationId: string
      sourceContentHash: string
      projectionGeneration: number
      currentDraftId: number | null
      currentDraftStatus: string | null
      currentFinalizationId: string | null
      currentContentHash: string | null
      contentSnapshot: string | null
      currentContent: string
      currentGeneration: number
      staleFromChapter: number | null
    }>
    return rows.map((row) => {
      const hasBoundSource = Boolean(row.sourceFinalizationId && row.sourceContentHash)
      const sourceCurrent = hasBoundSource
        && row.currentFinalizationId === row.sourceFinalizationId
        && row.currentContentHash === row.sourceContentHash
        && row.contentSnapshot === row.currentContent
        && sha256(row.currentContent) === row.currentContentHash
      const fallbackCurrent = Number.isSafeInteger(row.currentDraftId) && row.currentDraftId! > 0
        && row.currentDraftStatus === 'finalized' && typeof row.currentContent === 'string'
        && typeof row.contentSnapshot === 'string' && row.contentSnapshot === row.currentContent
        && typeof row.currentContentHash === 'string' && sha256(row.currentContent) === row.currentContentHash
      const invalidated = row.staleFromChapter !== null
        && row.chapterNumber >= row.staleFromChapter
        && row.projectionGeneration < row.currentGeneration
      const facts = parseFacts(row.continuityFacts, row.chapterNumber)
      const candidates = parseCharacterStateCandidates(row.characterStateCandidates)
      const source = { draftId: row.draftId, finalizationId: row.sourceFinalizationId,
        chapterNumber: row.chapterNumber, contentHash: row.sourceContentHash }
      let identityStatus: 'current' | 'legacy' | 'stale' = 'current'
      if (hasCharacterIdentitySchema(db) && sourceCurrent) {
        try {
          const frozen = readFrozenCharacterSnapshot(db, source)
          const activeNames = new Map(
            (db.prepare('SELECT character_id, name FROM characters WHERE retired=0').all() as Array<{ character_id: string; name: string }>)
              .map(character => [character.character_id, character.name]),
          )
          const nonRetiredFrozen = frozen?.characters.filter(character => activeNames.has(character.characterId)) ?? []
          const entityRequiresRef = (fact: FinalizedContinuityFact, entity: string) =>
            nonRetiredFrozen.some(character =>
              character.displayNameSnapshot === entity
              && (fact.characterRefs === undefined
                || activeNames.get(character.characterId) === entity
                || fact.characterRefs.some(ref => ref.displayNameSnapshot === entity)),
            )
          if (!frozen || facts.some(fact => fact.entities.some(entity => entityRequiresRef(fact, entity)
            && !fact.characterRefs?.some(ref => ref.displayNameSnapshot === entity)))
            || candidates.some(candidate => !candidate.characterId)) identityStatus = 'legacy'
          else {
            const boundFrozen = (characterId: string, displayName: string) =>
              frozen.characters.some(character => character.characterId === characterId && character.displayNameSnapshot === displayName)
              && frozen.characters.filter(character => character.displayNameSnapshot === displayName).length === 1
            const preserved = frozen.preservedCharacterRefs ?? []
            const boundPreserved = (characterId: string, displayName: string) =>
              preserved.some(ref => ref.characterId === characterId && ref.displayNameSnapshot === displayName)
              && preserved.filter(ref => ref.displayNameSnapshot === displayName).length === 1
            const validFactRef = (characterId: string, displayName: string) =>
              boundFrozen(characterId, displayName) || boundPreserved(characterId, displayName)
            if (facts.some(fact => fact.characterRefs?.some(ref => !validFactRef(ref.characterId, ref.displayNameSnapshot)) || fact.entities.some(entity => {
              if (!entityRequiresRef(fact, entity)) return false
              const refs = fact.characterRefs?.filter(ref => ref.displayNameSnapshot === entity) ?? []
              return refs.length !== 1 || !validFactRef(refs[0]!.characterId, entity)
            })) || candidates.some(candidate => !boundFrozen(candidate.characterId!, candidate.characterName))) identityStatus = 'stale'
          }
        } catch { identityStatus = 'stale' }
      }
      return {
        draftId: row.draftId,
        ...(!sourceCurrent && fallbackCurrent ? { currentFinalizedDraftId: row.currentDraftId! } : {}),
        chapterNumber: row.chapterNumber,
        chapterTitle: row.chapterTitle,
        chapterNotes: row.chapterNotes,
        facts,
        ...(candidates.length > 0 ? { characterStateCandidates: candidates } : {}),
        ...(hasBoundSource ? {
          source: {
            draftId: row.draftId,
            finalizationId: row.sourceFinalizationId,
            chapterNumber: row.chapterNumber,
            contentHash: row.sourceContentHash,
          },
        } : {}),
        sourceStatus: !hasBoundSource ? 'legacy' : sourceCurrent && !invalidated ? identityStatus : 'stale',
      }
    })
  }

  static readFinalizedSource(draftId: number): FinalizedSourceReadResult {
    const db = getProjectDb()
    if (!db) return { status: 'invalid' }
    if (!Number.isSafeInteger(draftId) || draftId < 1) throw new Error('CONTINUITY_SOURCE_DRAFT_INVALID')
    const row = db.prepare(`
      SELECT drafts.id AS draftId, drafts.chapter_number AS chapterNumber, drafts.status,
             contents.body AS content,
             COALESCE(finalization_outbox.chapter_title, blueprints.title, '') AS chapterTitle,
             finalization_outbox.draft_id AS receiptDraftId,
             finalization_outbox.finalization_id AS finalizationId
      FROM drafts
      JOIN contents ON contents.id = drafts.content_id
      LEFT JOIN finalization_outbox ON finalization_outbox.draft_id = drafts.id
      LEFT JOIN blueprints ON blueprints.chapter_number = drafts.chapter_number
      WHERE drafts.id = ?
    `).get(draftId) as {
      draftId: number
      chapterNumber: number
      status: string
      content: string
      chapterTitle: string
      receiptDraftId: number | null
      finalizationId: string | null
    } | undefined
    if (!row || row.status !== 'finalized') return { status: 'invalid' }
    if (row.receiptDraftId === null) {
      return {
        status: 'legacy',
        draftId: row.draftId,
        chapterNumber: row.chapterNumber,
        chapterTitle: row.chapterTitle,
        content: row.content,
      }
    }
    const snapshot = readFinalizedSourceFromDb(db, draftId)
    return snapshot ? { status: 'valid', snapshot } : { status: 'invalid' }
  }

  static readAuthoritativeChapterNotes(
    db: BetterSqlite3.Database,
    allowedChapters: ReadonlySet<number>,
  ): {
    authoritativeByFinalizationId: Map<string, { finalizationId: string; chapterNumber: number; draftId: number; contentHash: string; version: number }>
    notesByChapter: Map<number, string>
  } {
    const authoritativeByFinalizationId = new Map<string, { finalizationId: string; chapterNumber: number; draftId: number; contentHash: string; version: number }>()
    const notesByChapter = new Map<number, string>()
    const hasRelation = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name=?").get(name))
    if (!hasRelation('drafts') || !hasRelation('finalization_outbox')) {
      return { authoritativeByFinalizationId, notesByChapter }
    }
    const authoritativeRows = db.prepare(`
      SELECT o.finalization_id AS finalizationId, d.chapter_number AS chapterNumber,
             d.id AS draftId, o.content_hash AS contentHash, d.version
      FROM drafts d
      JOIN finalization_outbox o ON o.draft_id = d.id
      WHERE d.status = 'finalized'
        AND NOT EXISTS (
          SELECT 1 FROM drafts newer
          WHERE newer.chapter_number = d.chapter_number
            AND newer.status = 'finalized'
            AND (newer.version > d.version OR (newer.version = d.version AND newer.id > d.id))
        )
    `).all() as Array<{
      finalizationId: string
      chapterNumber: number
      draftId: number
      contentHash: string
      version: number
    }>
    const authoritativeDraftIds = new Map<number, number>()
    for (const row of authoritativeRows) {
      if (!allowedChapters.has(row.chapterNumber)) continue
      authoritativeByFinalizationId.set(row.finalizationId, row)
      authoritativeDraftIds.set(row.chapterNumber, row.draftId)
    }
    if (!hasRelation('summary_snapshots') || authoritativeDraftIds.size === 0) {
      return { authoritativeByFinalizationId, notesByChapter }
    }
    const snapshotRows = db.prepare(`
      SELECT chapter_number AS chapterNumber, draft_id AS draftId, chapter_notes AS chapterNotes
      FROM summary_snapshots
      WHERE draft_id IS NOT NULL AND chapter_notes <> ''
      ORDER BY chapter_number ASC, id DESC
    `).all() as Array<{ chapterNumber: number; draftId: number; chapterNotes: string }>
    for (const row of snapshotRows) {
      if (notesByChapter.has(row.chapterNumber)) continue
      if (authoritativeDraftIds.get(row.chapterNumber) !== row.draftId) continue
      notesByChapter.set(row.chapterNumber, row.chapterNotes)
    }
    return { authoritativeByFinalizationId, notesByChapter }
  }
}
