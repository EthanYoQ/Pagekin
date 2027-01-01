import { randomUUID } from 'node:crypto'
import type BetterSqlite3 from 'better-sqlite3'
import type { CharacterApproval } from '../../src/shared/character-identity'
import { latestNodesBefore, withoutRelationRestatements, type CharacterContinuityTimeline, type CharacterStateNode, type ContinuityNode, type ContinuityProvenance, type StateChapterRange } from '../../src/shared/character-continuity'
import { applyKeyItemsDelta, type CharacterKeyItemDelta } from '../../src/shared/character-key-items-merge'
import { CHARACTER_STATE_TEXT_FIELDS, type CharacterStateTextField } from '../../src/shared/character-roster'
import { WORKING_DRAFT_STATUS_SQL } from '../../src/shared/draft-status'
import type { FinalizedCharacterEvidence, FinalizedSourceIdentity } from '../../src/shared/finalized-continuity'
import { isDerivedContinuityNodeCurrent, readGenerationTrustContext } from './derived-continuity-trust'
import type { StoredCharacterStateProvenanceMap } from './finalized-character-state-helpers'

export const CHARACTER_STATE_COLUMNS: Readonly<Record<CharacterStateTextField, string>> = Object.freeze({
  location: 'cs_location', powerLevel: 'cs_power_level', physicalState: 'cs_physical_state',
  mentalState: 'cs_mental_state', keyItems: 'cs_key_items', recentEvents: 'cs_recent_events',
})

export type StateWriteOrigin =
  | { kind: 'author'; operationId: string; effectiveChapter: number; saveChapter?: number }
  | { kind: 'adopted'; operationId: string; source: FinalizedSourceIdentity; quote?: FinalizedCharacterEvidence; effectiveChapter?: never; preserveChapter?: true }
  | { kind: 'adopted'; operationId: string; effectiveChapter: number; source?: never; quote?: never; preserveChapter?: true }
  | { kind: 'derived'; source: FinalizedSourceIdentity; quote: FinalizedCharacterEvidence; fieldRevision: number; projectionGeneration?: number; keyItemsDelta?: CharacterKeyItemDelta[] }

export interface CharacterStateWrite {
  characterId: string
  characterName: string
  field: CharacterStateTextField
  value: string
  origin: StateWriteOrigin
}

export interface CharacterRelationshipLine {
  relationshipId: string
  sourceId: string
  sourceName: string
  targetId: string
  targetName: string
}

function nextChapter(db: BetterSqlite3.Database): number {
  return (db.prepare("SELECT COALESCE(MAX(chapter_number),0) FROM drafts WHERE status='finalized'").pluck().get() as number) + 1
}

export function readStateChapterRange(db: BetterSqlite3.Database): StateChapterRange {
  const next = nextChapter(db)
  const planned = db.prepare('SELECT COALESCE(MAX(chapter_number),0) FROM blueprints').pluck().get() as number
  return { next, last: Math.max(next, planned) }
}

interface NodeWrite {
  eventId: string
  subjectId: string
  subjectName: string
  target: { id: string; name: string } | null
  aspect: ContinuityNode['aspect']
  value: string
  effectiveChapter: number
  provenance: ContinuityProvenance
  draftId: number | null
  evidence: {
    quote?: FinalizedCharacterEvidence
    relationshipId?: string
    matchedAuthor?: true
    fieldProvenance?: { kind: 'author'; chapterNumber: number }
    keyItemsDelta?: CharacterKeyItemDelta[]
  }
  preserveChapter?: true
}

function requireTransaction(db: BetterSqlite3.Database): void {
  if (!db.inTransaction) throw new Error('CHARACTER_CONTINUITY_TRANSACTION_REQUIRED')
}

function appendNode(db: BetterSqlite3.Database, node: NodeWrite): void {
  const series = `SELECT e.*,(e.draft_id IS NULL OR d.status='finalized') AS valid FROM character_continuity_events e LEFT JOIN drafts d ON d.id=e.draft_id`
  const rows = (node.target
    ? db.prepare(`${series} WHERE e.subject_id IN (?,?) AND e.aspect='relation' AND json_extract(e.evidence_json,'$.relationshipId')=?`)
      .all(node.subjectId, node.target.id, node.evidence.relationshipId)
    : db.prepare(`${series} WHERE e.subject_id=? AND e.aspect=? AND e.target_id IS NULL`).all(node.subjectId, node.aspect)) as (NodeRow & { valid: number })[]
  const parsedRows = rows.map(row => ({ node: parseNode(row), draftValid: row.valid === 1 }))
  const hasDerived = parsedRows.some(item => item.draftValid && item.node.provenance.kind === 'derived')
  const trust = hasDerived ? readGenerationTrustContext(db) : null
  const existing = parsedRows.map(item => ({
    node: item.node,
    valid: item.draftValid && (!trust || isDerivedContinuityNodeCurrent(item.node, trust)),
  }))
  const chapter = Math.max(0, ...existing.filter(item => item.valid).map(item => item.node.effectiveChapter))
  const seq = Math.max(0, ...existing.map(item => item.node.seq))
  const preserveChapter = node.preserveChapter === true
    || node.provenance.kind === 'derived'
    || (node.provenance.kind === 'adopted' && !node.provenance.source && node.effectiveChapter === 0)
  const effectiveChapter = preserveChapter ? node.effectiveChapter : Math.max(node.effectiveChapter, chapter)
  db.prepare(`INSERT INTO character_continuity_events(event_id,subject_id,subject_name,target_id,target_name,aspect,value,effective_chapter,provenance_json,draft_id,evidence_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(node.eventId, node.subjectId, node.subjectName, node.target?.id ?? null, node.target?.name ?? null,
    node.aspect, node.value, effectiveChapter, JSON.stringify(node.provenance), node.draftId, JSON.stringify({ ...node.evidence, seq: seq + 1 }))
}

function stateNodePlacement(write: CharacterStateWrite): Pick<NodeWrite, 'eventId' | 'effectiveChapter' | 'provenance' | 'draftId' | 'evidence' | 'preserveChapter'> {
  const { origin, characterId, field } = write
  switch (origin.kind) {
    case 'author':
      return { eventId: `author:${origin.operationId}:${characterId}:${field}`, effectiveChapter: origin.effectiveChapter,
        provenance: { kind: 'author', operationId: origin.operationId }, draftId: null,
        evidence: origin.saveChapter !== undefined ? { fieldProvenance: { kind: 'author', chapterNumber: origin.saveChapter } } : {} }
    case 'adopted':
      return origin.source
        ? { eventId: origin.preserveChapter ? `adopted:${origin.operationId}:${origin.source.finalizationId}:${characterId}:${field}` : `adopted:${origin.operationId}:${characterId}:${field}`,
            effectiveChapter: origin.source.chapterNumber,
            provenance: { kind: 'adopted', operationId: origin.operationId, source: origin.source }, draftId: null,
            evidence: origin.quote ? { quote: origin.quote } : {},
            ...(origin.preserveChapter ? { preserveChapter: true as const } : {}) }
        : { eventId: `adopted:${origin.operationId}:${characterId}:${field}`, effectiveChapter: origin.effectiveChapter,
            provenance: { kind: 'adopted', operationId: origin.operationId }, draftId: null, evidence: {},
            ...(origin.preserveChapter ? { preserveChapter: true as const } : {}) }
    case 'derived':
      return { eventId: `derived:${origin.source.finalizationId}:${characterId}:${field}:${origin.fieldRevision}`, effectiveChapter: origin.source.chapterNumber,
        provenance: { kind: 'derived', source: origin.source, ...(origin.projectionGeneration !== undefined ? { projectionGeneration: origin.projectionGeneration } : {}) },
        draftId: origin.source.draftId,
        evidence: { quote: origin.quote, ...(origin.keyItemsDelta?.length ? { keyItemsDelta: origin.keyItemsDelta } : {}) } }
  }
}

export function writeCharacterStateField(db: BetterSqlite3.Database, write: CharacterStateWrite): boolean {
  requireTransaction(db)
  const updated = db.prepare(`UPDATE characters SET ${CHARACTER_STATE_COLUMNS[write.field]}=? WHERE character_id=? AND retired=0`).run(write.value, write.characterId)
  if (updated.changes !== 1) return false
  appendNode(db, { subjectId: write.characterId, subjectName: write.characterName, target: null, aspect: write.field, value: write.value, ...stateNodePlacement(write) })
  return true
}

export function updateCharacterStateMeta(
  db: BetterSqlite3.Database,
  characterId: string,
  provenance: StoredCharacterStateProvenanceMap,
  updatedChapter: number,
): void {
  requireTransaction(db)
  db.prepare(`UPDATE characters
    SET cs_provenance=?,
        cs_updated_at_chapter=CASE WHEN cs_updated_at_chapter IS NULL THEN ? ELSE MAX(cs_updated_at_chapter,?) END,
        updated_at=datetime('now')
    WHERE character_id=?`).run(JSON.stringify(provenance), updatedChapter, updatedChapter, characterId)
}

export interface DerivedContinuityDeleteScope {
  stateCharacterIds?: readonly string[]
  relationPairs?: ReadonlyArray<{ sourceId: string; targetId: string }>
}

export function deleteDerivedContinuityForFinalization(
  db: BetterSqlite3.Database,
  finalizationId: string,
  scope?: DerivedContinuityDeleteScope,
): boolean {
  requireTransaction(db)
  if (!scope) {
    const result = db.prepare(`DELETE FROM character_continuity_events
      WHERE json_extract(provenance_json,'$.kind')='derived'
        AND json_extract(provenance_json,'$.source.finalizationId')=?`).run(finalizationId)
    return result.changes > 0
  }
  let changed = false
  if (scope.stateCharacterIds && scope.stateCharacterIds.length > 0) {
    const result = db.prepare(`DELETE FROM character_continuity_events
      WHERE aspect <> 'relation'
        AND json_extract(provenance_json,'$.kind')='derived'
        AND json_extract(provenance_json,'$.source.finalizationId')=?
        AND subject_id IN (SELECT value FROM json_each(?))`).run(finalizationId, JSON.stringify(scope.stateCharacterIds))
    if (result.changes > 0) changed = true
  }
  if (scope.relationPairs && scope.relationPairs.length > 0) {
    const deletePair = db.prepare(`DELETE FROM character_continuity_events
      WHERE aspect = 'relation'
        AND json_extract(provenance_json,'$.kind')='derived'
        AND json_extract(provenance_json,'$.source.finalizationId')=?
        AND ((subject_id = ? AND target_id = ?) OR (subject_id = ? AND target_id = ?))`)
    for (const pair of scope.relationPairs) {
      const result = deletePair.run(finalizationId, pair.sourceId, pair.targetId, pair.targetId, pair.sourceId)
      if (result.changes > 0) changed = true
    }
  }
  return changed
}

export function appendDerivedCharacterStateNode(
  db: BetterSqlite3.Database,
  write: {
    characterId: string
    characterName: string
    field: CharacterStateTextField
    value: string
    source: FinalizedSourceIdentity
    quote: FinalizedCharacterEvidence
    projectionGeneration?: number
    keyItemsDelta?: CharacterKeyItemDelta[]
    refreshToken: string
  },
): boolean {
  requireTransaction(db)
  const active = db.prepare('SELECT 1 FROM characters WHERE character_id=? AND retired=0').get(write.characterId)
  if (!active) return false
  appendNode(db, {
    eventId: `derived:${write.source.finalizationId}:${write.characterId}:${write.field}:${write.refreshToken}`,
    subjectId: write.characterId,
    subjectName: write.characterName,
    target: null,
    aspect: write.field,
    value: write.value,
    effectiveChapter: write.source.chapterNumber,
    provenance: {
      kind: 'derived',
      source: write.source,
      ...(write.projectionGeneration !== undefined ? { projectionGeneration: write.projectionGeneration } : {}),
    },
    draftId: write.source.draftId,
    evidence: { quote: write.quote, ...(write.keyItemsDelta?.length ? { keyItemsDelta: write.keyItemsDelta } : {}) },
  })
  return true
}

export function appendAdoptedCharacterStateNode(
  db: BetterSqlite3.Database,
  write: {
    characterId: string
    characterName: string
    field: CharacterStateTextField
    value: string
    operationId: string
    source: FinalizedSourceIdentity
    quote?: FinalizedCharacterEvidence
  },
): boolean {
  requireTransaction(db)
  const active = db.prepare('SELECT 1 FROM characters WHERE character_id=? AND retired=0').get(write.characterId)
  if (!active) return false
  appendNode(db, {
    eventId: `adopted:${write.operationId}:${write.source.finalizationId}:${write.characterId}:${write.field}`,
    subjectId: write.characterId,
    subjectName: write.characterName,
    target: null,
    aspect: write.field,
    value: write.value,
    effectiveChapter: write.source.chapterNumber,
    provenance: { kind: 'adopted', operationId: write.operationId, source: write.source },
    draftId: null,
    evidence: write.quote ? { quote: write.quote } : {},
    preserveChapter: true,
  })
  return true
}

export function setCharacterStateColumnsAndMeta(
  db: BetterSqlite3.Database,
  input: {
    characterId: string
    values: Readonly<Record<CharacterStateTextField, string>>
    provenance: StoredCharacterStateProvenanceMap
    updatedAtChapter: number | null
  },
): void {
  requireTransaction(db)
  db.prepare(`UPDATE characters
    SET cs_location=?,
        cs_power_level=?,
        cs_physical_state=?,
        cs_mental_state=?,
        cs_key_items=?,
        cs_recent_events=?,
        cs_provenance=?,
        cs_updated_at_chapter=?,
        updated_at=datetime('now')
    WHERE character_id=? AND retired=0`).run(
    input.values.location,
    input.values.powerLevel,
    input.values.physicalState,
    input.values.mentalState,
    input.values.keyItems,
    input.values.recentEvents,
    JSON.stringify(input.provenance),
    input.updatedAtChapter,
    input.characterId,
  )
}

const RELATION_ORIGIN: Readonly<Record<CharacterApproval['action'], 'author' | 'adopted'>> = Object.freeze({
  'author-edit': 'author', 'confirm-identity': 'author', 'adopt-generated': 'adopted', 'adopt-import': 'adopted',
})

export function insertCharacterRelationship(db: BetterSqlite3.Database, line: CharacterRelationshipLine & { relation: string; provenanceJson: string },
  approval: Pick<CharacterApproval, 'operationId' | 'action'>, effectiveChapter = nextChapter(db)): void {
  requireTransaction(db)
  db.prepare('INSERT INTO character_relationships VALUES(?,?,?,?,?,?,?,?)').run(line.relationshipId, line.sourceId, line.targetId, line.relation,
    line.sourceName, line.targetName, line.provenanceJson, approval.operationId)
  appendNode(db, { eventId: `relation:add:${line.relationshipId}`, subjectId: line.sourceId, subjectName: line.sourceName, target: { id: line.targetId, name: line.targetName },
    aspect: 'relation', value: line.relation, effectiveChapter, provenance: { kind: RELATION_ORIGIN[approval.action], operationId: approval.operationId },
    draftId: null, evidence: { relationshipId: line.relationshipId } })
}

export function deleteCharacterRelationship(db: BetterSqlite3.Database, line: CharacterRelationshipLine, operationId: string, effectiveChapter = nextChapter(db)): void {
  requireTransaction(db)
  db.prepare('DELETE FROM character_relationships WHERE relationship_id=?').run(line.relationshipId)
  appendNode(db, { eventId: `relation:remove:${line.relationshipId}`, subjectId: line.sourceId, subjectName: line.sourceName, target: { id: line.targetId, name: line.targetName },
    aspect: 'relation', value: '', effectiveChapter, provenance: { kind: 'author', operationId }, draftId: null, evidence: { relationshipId: line.relationshipId } })
}

export const derivedRelationSeries = (sourceId: string, targetId: string) => `derived:${JSON.stringify([sourceId, targetId].sort())}`

export interface DerivedRelationWrite {
  sourceId: string
  sourceName: string
  targetId: string
  targetName: string
  relation: string
  source: FinalizedSourceIdentity
  quote: FinalizedCharacterEvidence
  matchedAuthor: boolean
  projectionGeneration?: number
}

export function appendDerivedRelationNode(db: BetterSqlite3.Database, write: DerivedRelationWrite): void {
  requireTransaction(db)
  appendNode(db, { eventId: `derived:${write.source.finalizationId}:relation:${randomUUID()}`, subjectId: write.sourceId, subjectName: write.sourceName,
    target: { id: write.targetId, name: write.targetName }, aspect: 'relation', value: write.relation, effectiveChapter: write.source.chapterNumber,
    provenance: { kind: 'derived', source: write.source, ...(write.projectionGeneration !== undefined ? { projectionGeneration: write.projectionGeneration } : {}) },
    draftId: write.source.draftId,
    evidence: { quote: write.quote, relationshipId: derivedRelationSeries(write.sourceId, write.targetId), ...(write.matchedAuthor && { matchedAuthor: true as const }) } })
}

interface NodeRow {
  event_id: string; subject_id: string; subject_name: string; target_id: string | null; target_name: string | null
  aspect: string; value: string; effective_chapter: number; provenance_json: string; draft_id: number | null; evidence_json: string
}

function parseNode(row: NodeRow): ContinuityNode {
  const evidence = JSON.parse(row.evidence_json) as {
    seq?: number
    quote?: FinalizedCharacterEvidence
    relationshipId?: string
    matchedAuthor?: boolean
    fieldProvenance?: { kind?: string; chapterNumber?: number } | null
    keyItemsDelta?: CharacterKeyItemDelta[]
  }
  const stored = JSON.parse(row.provenance_json) as ContinuityProvenance
  const provenance: ContinuityProvenance = stored.kind === 'legacy' && evidence.fieldProvenance?.kind === 'author' && typeof evidence.fieldProvenance.chapterNumber === 'number'
    ? { kind: 'legacy', authorChapter: evidence.fieldProvenance.chapterNumber }
    : stored.kind === 'author' && evidence.fieldProvenance?.kind === 'author' && typeof evidence.fieldProvenance.chapterNumber === 'number'
      ? { ...stored, saveChapter: evidence.fieldProvenance.chapterNumber }
      : stored
  const effectiveChapter = provenance.kind === 'legacy' && provenance.authorChapter !== undefined ? provenance.authorChapter : row.effective_chapter
  const base = { eventId: row.event_id, subjectId: row.subject_id, subjectName: row.subject_name, value: row.value, effectiveChapter,
    provenance, draftId: row.draft_id, seq: evidence.seq ?? 0, quote: evidence.quote ?? null }
  return row.target_id === null
    ? {
        ...base,
        aspect: row.aspect as CharacterStateTextField,
        ...(row.aspect === 'keyItems' && Array.isArray(evidence.keyItemsDelta) && evidence.keyItemsDelta.length > 0
          ? { keyItemsDelta: evidence.keyItemsDelta }
          : {}),
      }
    : { ...base, aspect: 'relation', targetId: row.target_id, targetName: row.target_name!, relationshipId: evidence.relationshipId ?? row.event_id,
      ...(evidence.matchedAuthor === true && { matchedAuthor: true as const }) }
}

export function resolvePreChapterKeyItems(
  nodes: readonly CharacterStateNode[],
  chapterNumber: number,
  fallbackValue?: string,
): string | undefined {
  const keyItemNodes = nodes.filter(node => node.aspect === 'keyItems')
  if (keyItemNodes.length === 0) return fallbackValue
  const before = latestNodesBefore(keyItemNodes, chapterNumber).states.find(node => node.aspect === 'keyItems')
  return before?.value ?? ''
}

export interface KeyItemsReplayResult {
  replayed: boolean
  replayedChapters: number[]
  stoppedAtChapter?: number
  stopReason?: 'author-anchor' | 'legacy-full-snapshot' | 'missing-quote'
  needsRecheckFromChapter?: number
}

export function replayDerivedKeyItemsAfterChapterDetailed(
  db: BetterSqlite3.Database,
  input: {
    characterId: string
    characterName: string
    afterChapter: number
    replayToken: string
  },
): KeyItemsReplayResult {
  requireTransaction(db)
  const trust = readGenerationTrustContext(db)
  const workingNodes = readCharacterStateNodes(db, [input.characterId]).filter(
    node => node.aspect === 'keyItems' && isDerivedContinuityNodeCurrent(node, trust),
  )
  const laterChapters = [...new Set(
    workingNodes.filter(node => node.effectiveChapter > input.afterChapter).map(node => node.effectiveChapter),
  )].sort((left, right) => left - right)
  if (laterChapters.length === 0) return { replayed: false, replayedChapters: [] }

  const replayedChapters: number[] = []
  let stoppedAtChapter: number | undefined
  let stopReason: KeyItemsReplayResult['stopReason']
  let needsRecheckFromChapter: number | undefined
  let lastReplayed: { value: string; finalizationId: string } | undefined
  let maxSeq = Math.max(0, ...workingNodes.map(node => node.seq))

  for (const chapter of laterChapters) {
    const chapterNodes = workingNodes.filter(node => node.effectiveChapter === chapter)
    const hasAuthorAnchor = chapterNodes.some(node =>
      node.provenance.kind === 'author'
      || node.provenance.kind === 'adopted'
      || (node.provenance.kind === 'legacy' && node.provenance.authorChapter !== undefined),
    )
    if (hasAuthorAnchor) {
      stoppedAtChapter = chapter
      stopReason = 'author-anchor'
      break
    }
    const latestDerived = chapterNodes
      .filter((node): node is CharacterStateNode & { provenance: { kind: 'derived'; source: FinalizedSourceIdentity; projectionGeneration?: number } } =>
        node.provenance.kind === 'derived',
      )
      .sort((left, right) => left.seq - right.seq)
      .at(-1)
    if (!latestDerived || !latestDerived.keyItemsDelta?.length) {
      stoppedAtChapter = chapter
      stopReason = 'legacy-full-snapshot'
      needsRecheckFromChapter = chapter
      break
    }
    if (!latestDerived.quote) {
      stoppedAtChapter = chapter
      stopReason = 'missing-quote'
      needsRecheckFromChapter = chapter
      break
    }

    const baseline = resolvePreChapterKeyItems(workingNodes, chapter) ?? ''
    const nextValue = applyKeyItemsDelta(baseline, latestDerived.keyItemsDelta)
    if (nextValue === latestDerived.value) continue

    const appended = appendDerivedCharacterStateNode(db, {
      characterId: input.characterId,
      characterName: input.characterName,
      field: 'keyItems',
      value: nextValue,
      source: latestDerived.provenance.source,
      quote: latestDerived.quote,
      projectionGeneration: latestDerived.provenance.projectionGeneration,
      keyItemsDelta: latestDerived.keyItemsDelta,
      refreshToken: `replay:${input.replayToken}:ch${chapter}`,
    })
    if (!appended) break
    maxSeq += 1
    workingNodes.push({
      ...latestDerived,
      eventId: `derived:${latestDerived.provenance.source.finalizationId}:${input.characterId}:keyItems:replay:${input.replayToken}:ch${chapter}`,
      value: nextValue,
      seq: maxSeq,
    })
    lastReplayed = { value: nextValue, finalizationId: latestDerived.provenance.source.finalizationId }
    replayedChapters.push(chapter)
  }

  if (lastReplayed) {
    const row = db.prepare('SELECT cs_provenance FROM characters WHERE character_id=? AND retired=0').get(input.characterId) as { cs_provenance: string } | undefined
    if (row) {
      const provenance = JSON.parse(row.cs_provenance || '{}') as StoredCharacterStateProvenanceMap
      const currentKeyItems = provenance.keyItems
      if (currentKeyItems?.kind === 'derived' && currentKeyItems.source.finalizationId === lastReplayed.finalizationId) {
        provenance.keyItems = {
          ...currentKeyItems,
          revision: (currentKeyItems.revision ?? 0) + 1,
        }
        db.prepare(`UPDATE characters
          SET cs_key_items=?,
              cs_provenance=?,
              updated_at=datetime('now')
          WHERE character_id=? AND retired=0`).run(lastReplayed.value, JSON.stringify(provenance), input.characterId)
      }
    }
  }

  return {
    replayed: replayedChapters.length > 0,
    replayedChapters,
    ...(stoppedAtChapter !== undefined ? { stoppedAtChapter } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(needsRecheckFromChapter !== undefined ? { needsRecheckFromChapter } : {}),
  }
}

export function replayDerivedKeyItemsAfterChapter(
  db: BetterSqlite3.Database,
  input: {
    characterId: string
    characterName: string
    afterChapter: number
    replayToken: string
  },
): KeyItemsReplayResult {
  return replayDerivedKeyItemsAfterChapterDetailed(db, input)
}

export function readCharacterContinuityNodes(db: BetterSqlite3.Database, characterIds: readonly string[] | null = null): ContinuityNode[] {
  return (db.prepare(`SELECT e.* FROM character_continuity_events e LEFT JOIN drafts d ON d.id=e.draft_id
    WHERE (e.draft_id IS NULL OR d.status='finalized')
      AND (@ids IS NULL OR e.subject_id IN (SELECT value FROM json_each(@ids)) OR e.target_id IN (SELECT value FROM json_each(@ids)))
      AND NOT EXISTS (SELECT 1 FROM characters c WHERE c.retired=1 AND c.character_id IN (e.subject_id,e.target_id))
    ORDER BY e.subject_id,e.aspect,e.effective_chapter,e.event_id`).all({ ids: characterIds && JSON.stringify(characterIds) }) as NodeRow[]).map(parseNode)
}

export function readCharacterStateNodes(db: BetterSqlite3.Database, activeCharacterIds: readonly string[]): CharacterStateNode[] {
  return (db.prepare(`SELECT e.* FROM character_continuity_events e LEFT JOIN drafts d ON d.id=e.draft_id
    WHERE e.subject_id IN (SELECT value FROM json_each(?)) AND e.aspect IN (SELECT value FROM json_each(?)) AND (e.draft_id IS NULL OR d.status='finalized')`)
    .all(JSON.stringify(activeCharacterIds), JSON.stringify(CHARACTER_STATE_TEXT_FIELDS)) as NodeRow[]).map(parseNode) as CharacterStateNode[]
}

export function readContinuityNodesWithCurrentNames(db: BetterSqlite3.Database, characterIds: readonly string[] | null = null): ContinuityNode[] {
  const names = new Map((db.prepare('SELECT character_id,name FROM characters').all() as { character_id: string; name: string }[])
    .map(row => [row.character_id, row.name]))
  return readCharacterContinuityNodes(db, characterIds).map(node => ({
    ...node,
    subjectName: names.get(node.subjectId) ?? node.subjectName,
    ...(node.aspect === 'relation' ? { targetName: names.get(node.targetId) ?? node.targetName } : {}),
  }))
}

function readUnfinalizedChapters(db: BetterSqlite3.Database): number[] {
  return db.prepare(`SELECT DISTINCT chapter_number FROM drafts WHERE status IN (${WORKING_DRAFT_STATUS_SQL})
    AND chapter_number NOT IN (SELECT chapter_number FROM drafts WHERE status='finalized') ORDER BY chapter_number`).pluck().all() as number[]
}

function readStateUpdatedChapter(db: BetterSqlite3.Database, characterId: string): number {
  return db.prepare(`WITH sources(draft_id) AS (
      SELECT json_extract(provenance_json,'$.source.draftId') FROM character_continuity_events WHERE subject_id=@id AND aspect<>'relation'
      UNION SELECT json_extract(field.value,'$.source.draftId') FROM characters c,json_each(CASE WHEN json_valid(c.cs_provenance) THEN c.cs_provenance ELSE '{}' END) field WHERE c.character_id=@id
    ) SELECT COALESCE(MAX(d.chapter_number),0) FROM drafts d WHERE d.status='finalized' AND (d.id IN (SELECT draft_id FROM sources WHERE draft_id IS NOT NULL)
      OR d.chapter_number=(SELECT cs_updated_at_chapter FROM characters WHERE character_id=@id) AND NOT EXISTS (SELECT 1 FROM sources WHERE draft_id IS NOT NULL))`)
    .pluck().get({ id: characterId }) as number
}

export function readCharacterContinuityTimeline(db: BetterSqlite3.Database, characterId: string): CharacterContinuityTimeline {
  return { nodes: withoutRelationRestatements(readContinuityNodesWithCurrentNames(db, [characterId])), chapterRange: readStateChapterRange(db),
    unfinalizedChapters: readUnfinalizedChapters(db), stateUpdatedChapter: readStateUpdatedChapter(db, characterId) }
}
