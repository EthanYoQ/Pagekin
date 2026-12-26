import { isDeepStrictEqual } from 'node:util'
import type BetterSqlite3 from 'better-sqlite3'
import {
  derivedRelationRuns,
  type CharacterRelationNode,
  type ContinuityNode,
  type DerivedRelationRun,
} from '../../src/shared/character-continuity'
import type {
  FinalizedCharacterContext,
  FinalizedRelationCandidate,
  FinalizedRelationChange,
  FinalizedRelationDecisionRequest,
  FinalizedRelationLine,
  FinalizedSourceIdentity,
  PendingFinalizedRelationCandidate,
} from '../../src/shared/finalized-continuity'
import type { ProjectEpoch } from '../../src/shared/source-ref'
import {
  appendDerivedRelationNode,
  deleteCharacterRelationship,
  derivedRelationSeries,
  readCharacterContinuityNodes,
  readContinuityNodesWithCurrentNames,
} from './character-continuity-repository'
import { commitCharacterIdentities, refreshCharacterIdentityProjection } from './character-roster-repository'
import { filterCurrentContinuityNodes } from './derived-continuity-trust'
import {
  candidateKeysInEitherDirection,
  currentCharacterStateCandidateRow,
  oneStatementPerPair,
  parseCharacterStateCandidateStore,
  relationCandidateKey,
  requireNotesRow,
  sha256,
  unorderedPairKey,
  type CharacterStateCandidateRow,
  type RelationStatement,
  type StoredCharacterStateDecision,
} from './finalized-character-state-helpers'

interface AuthorRelationRow {
  relationshipId: string
  relation: string
  sourceId: string
  sourceName: string
  targetId: string
  targetName: string
}

export function readCurrentCharacterStateCandidateRow(
  db: BetterSqlite3.Database,
  draftId: number,
): CharacterStateCandidateRow {
  const row = currentCharacterStateCandidateRow(db, draftId)
  if (!row) throw new Error('FINALIZED_CHARACTER_STATE_SOURCE_CHANGED')
  return row
}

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

export function commitDerivedRelations(
  db: BetterSqlite3.Database,
  context: FinalizedCharacterContext,
  changes: readonly FinalizedRelationChange[],
): void {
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
    if (ownLatest?.value !== change.relation || ownLatest.subjectId !== change.sourceId || Boolean(ownLatest.matchedAuthor) !== matchesAuthor) {
      appendDerivedRelationNode(db, { ...change, ...names, source, quote: change.evidence, matchedAuthor: matchesAuthor, projectionGeneration: context.projectionGeneration })
    }
    if (authorLinesAtExtraction?.length && !matchesAuthor) {
      candidates.push({
        candidateKey: relationCandidateKey(source, change),
        source: structuredClone(source),
        sourceId: change.sourceId,
        targetId: change.targetId,
        ...names,
        value: change.relation,
        evidence: change.evidence,
        authorLinesAtCreation: authorLinesAtExtraction,
      })
    }
  }
  if (changes.length) mergeRelationCandidates(db, source, changes, candidates)
}

function mergeRelationCandidates(
  db: BetterSqlite3.Database,
  source: FinalizedSourceIdentity,
  touched: ReadonlyArray<Pick<FinalizedRelationCandidate, 'sourceId' | 'targetId'>>,
  candidates: readonly FinalizedRelationCandidate[],
): void {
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
    byPair.set(unorderedPairKey(candidate.sourceId, candidate.targetId), {
      ...candidate,
      authorLinesAtCreation: earlier?.authorLinesAtCreation ?? candidate.authorLinesAtCreation,
    })
  }
  if (isDeepStrictEqual([...byPair.values()], store.relationPending)) return
  store.relationPending = [...byPair.values()]
  db.prepare("UPDATE summary_snapshots_all SET character_state_candidates=?,created_at=datetime('now') WHERE id=?").run(JSON.stringify(store), row.id)
}

export function candidateReceipts(db: BetterSqlite3.Database): StoredCharacterStateDecision[] {
  return (db.prepare("SELECT character_state_candidates AS candidates FROM summary_snapshots WHERE character_state_candidates<>'[]'").all() as Array<{ candidates: string }>)
    .flatMap(item => parseCharacterStateCandidateStore(item.candidates).receipts)
}

export function markDeclinedRelations(db: BetterSqlite3.Database, nodes: ContinuityNode[]): ContinuityNode[] {
  const declinedKeys = new Set(candidateReceipts(db).filter(receipt => receipt.decision === 'decline').map(receipt => receipt.candidateKey))
  return nodes.map(node => node.aspect === 'relation' && node.provenance.kind === 'derived'
    && candidateKeysInEitherDirection(node.provenance.source, { sourceId: node.subjectId, targetId: node.targetId, relation: node.value }).some(key => declinedKeys.has(key))
    ? { ...node, authorDeclined: true as const } : node)
}

export function relationDecisionPayloadHash(request: FinalizedRelationDecisionRequest): string {
  return sha256(JSON.stringify([request.draftId, request.candidateKey, request.expectedAuthorRelations, request.operationId, request.decision]))
}

export function pendingRelationCandidates(db: BetterSqlite3.Database): PendingFinalizedRelationCandidate[] {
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
  return { ...structuredClone(candidate), ...currentNames, authorRelations: pair.rows.map(item => item.relation) }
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

export function finalizedRelationLines(db: BetterSqlite3.Database, characterId: string | null = null): FinalizedRelationLine[] {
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
    const authorSpoke = rows.length > 0 || Boolean(head.matchedAuthor) || observations.some(node => keyOf(node).some(key => decided.has(key)))
    return authorSpoke ? [] : [{ ...line, adoptable: Boolean(currentCharacterStateCandidateRow(db, source.draftId)) }]
  })
}

export function adoptRelationCandidate(
  db: BetterSqlite3.Database,
  candidate: FinalizedRelationCandidate,
  operationId: string,
  scope: ProjectEpoch,
): Pick<StoredCharacterStateDecision, 'authorLinesBefore' | 'authorLinesAfter'> {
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
