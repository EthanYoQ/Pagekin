import type Database from 'better-sqlite3'
import {
  FINALIZED_CHARACTER_REPAIR_SOURCE_KEY,
  finalizedCharacterRepairProposalId,
  truncateFinalizedCharacterRepairExcerpt,
  type FinalizedCharacterRepairFailedItem,
  type FinalizedCharacterRepairKind,
  type FinalizedCharacterRepairRecord,
  type FinalizedCharacterRepairRecordInput,
  type FinalizedCharacterRepairStatus,
} from '../../src/shared/finalization-character-repair'
import { readFinalizedSourceFromDb } from '../repositories/finalized-character-state-helpers'
import { textHash } from '../repositories/generation-run-repository'

const REPAIR_KINDS: ReadonlySet<string> = new Set<FinalizedCharacterRepairKind>(['partial', 'chapter-failed', 'circuit-broken'])
const REPAIR_STATUSES: ReadonlySet<string> = new Set<FinalizedCharacterRepairStatus>(['open', 'handled'])
const MAX_REPAIR_FAILED_ITEMS = 3_000

interface ProposalRow {
  proposal_id: string
  source_key: string
  source_hash: string
  raw_value: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasProposalsTable(db: Database.Database): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name='character_identity_proposals'").get())
}

function normalizeFailedItem(value: unknown): FinalizedCharacterRepairFailedItem | null {
  if (!isPlainRecord(value)) return null
  const characterName = typeof value.characterName === 'string' ? value.characterName.trim() : ''
  const code = typeof value.code === 'string' ? value.code.trim() : ''
  const reason = typeof value.reason === 'string' ? value.reason.trim() : ''
  if (!characterName || !code || !reason) return null
  if (value.characterId !== undefined && typeof value.characterId !== 'string') return null
  if (value.field !== undefined && typeof value.field !== 'string') return null
  const characterId = typeof value.characterId === 'string' ? value.characterId.trim() : ''
  const field = typeof value.field === 'string' ? value.field.trim() : ''
  return {
    ...(characterId ? { characterId } : {}),
    characterName,
    code,
    ...(field ? { field } : {}),
    reason,
  }
}

export function isFinalizedCharacterRepairRecordInput(value: unknown): value is FinalizedCharacterRepairRecordInput {
  if (!isPlainRecord(value)) return false
  const allowedKeys = new Set([
    'finalizationId', 'draftId', 'chapterNumber', 'chapterTitle', 'kind',
    'failureCode', 'summary', 'failedItems', 'appliedCharacterNames', 'rawExcerpt',
  ])
  if (Object.keys(value).some(key => !allowedKeys.has(key))) return false
  if (typeof value.finalizationId !== 'string' || !value.finalizationId.trim()) return false
  if (!Number.isSafeInteger(value.draftId) || (value.draftId as number) < 1) return false
  if (!Number.isSafeInteger(value.chapterNumber) || (value.chapterNumber as number) < 1) return false
  if (typeof value.chapterTitle !== 'string') return false
  if (typeof value.kind !== 'string' || !REPAIR_KINDS.has(value.kind)) return false
  if (typeof value.failureCode !== 'string' || !value.failureCode.trim()) return false
  if (typeof value.summary !== 'string' || !value.summary.trim()) return false
  if (!Array.isArray(value.failedItems) || value.failedItems.length > MAX_REPAIR_FAILED_ITEMS) return false
  if ((value.kind === 'partial' || value.kind === 'chapter-failed') && value.failedItems.length < 1) return false
  if (value.failedItems.some(item => normalizeFailedItem(item) === null)) return false
  if (value.appliedCharacterNames !== undefined) {
    if (!Array.isArray(value.appliedCharacterNames) || value.appliedCharacterNames.length > 1_000) return false
    if (value.appliedCharacterNames.some(name => typeof name !== 'string')) return false
  }
  if (value.rawExcerpt !== undefined && typeof value.rawExcerpt !== 'string') return false
  return true
}

function parseStoredRepairRow(row: ProposalRow | undefined): FinalizedCharacterRepairRecord | null {
  if (!row || row.source_key !== FINALIZED_CHARACTER_REPAIR_SOURCE_KEY || textHash(row.raw_value) !== row.source_hash) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(row.raw_value) as unknown
  } catch {
    return null
  }
  if (!isPlainRecord(parsed) || parsed.version !== 1) return null
  if (typeof parsed.finalizationId !== 'string' || !parsed.finalizationId.trim()) return null
  if (row.proposal_id !== finalizedCharacterRepairProposalId(parsed.finalizationId)) return null
  if (!Number.isSafeInteger(parsed.draftId) || (parsed.draftId as number) < 1) return null
  if (!Number.isSafeInteger(parsed.chapterNumber) || (parsed.chapterNumber as number) < 1) return null
  if (typeof parsed.chapterTitle !== 'string') return null
  if (typeof parsed.kind !== 'string' || !REPAIR_KINDS.has(parsed.kind)) return null
  if (typeof parsed.status !== 'string' || !REPAIR_STATUSES.has(parsed.status)) return null
  if (typeof parsed.failureCode !== 'string' || !parsed.failureCode.trim()) return null
  if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) return null
  if (!Array.isArray(parsed.failedItems) || !Array.isArray(parsed.appliedCharacterNames)) return null
  const failedItems: FinalizedCharacterRepairFailedItem[] = []
  for (const item of parsed.failedItems) {
    const normalized = normalizeFailedItem(item)
    if (!normalized) return null
    failedItems.push(normalized)
  }
  if ((parsed.kind === 'partial' || parsed.kind === 'chapter-failed') && failedItems.length < 1) return null
  if (parsed.appliedCharacterNames.some(name => typeof name !== 'string')) return null
  if (parsed.rawExcerpt !== undefined && typeof parsed.rawExcerpt !== 'string') return null
  if (typeof parsed.createdAt !== 'string' || !parsed.createdAt.trim()) return null
  if (typeof parsed.updatedAt !== 'string' || !parsed.updatedAt.trim()) return null
  const rawExcerpt = truncateFinalizedCharacterRepairExcerpt(parsed.rawExcerpt)
  return {
    version: 1,
    finalizationId: parsed.finalizationId,
    draftId: parsed.draftId as number,
    chapterNumber: parsed.chapterNumber as number,
    chapterTitle: parsed.chapterTitle,
    kind: parsed.kind as FinalizedCharacterRepairKind,
    status: parsed.status as FinalizedCharacterRepairStatus,
    failureCode: parsed.failureCode,
    summary: parsed.summary,
    failedItems,
    appliedCharacterNames: [...parsed.appliedCharacterNames as string[]],
    ...(rawExcerpt !== undefined ? { rawExcerpt } : {}),
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
  }
}

function isActiveFinalizedSource(
  db: Database.Database,
  draftId: number,
  finalizationId: string,
  chapterNumber: number,
): boolean {
  const snapshot = readFinalizedSourceFromDb(db, draftId)
  if (!snapshot) return false
  if (
    snapshot.source.finalizationId !== finalizationId
    || snapshot.source.chapterNumber !== chapterNumber
  ) {
    return false
  }
  const latestDraftId = db.prepare(
    "SELECT id FROM drafts WHERE chapter_number=? AND status='finalized' ORDER BY version DESC, id DESC LIMIT 1",
  ).pluck().get(chapterNumber) as number | undefined
  return latestDraftId === draftId
}

function isActiveFinalizedRepair(db: Database.Database, record: FinalizedCharacterRepairRecord): boolean {
  return isActiveFinalizedSource(db, record.draftId, record.finalizationId, record.chapterNumber)
}

export function readFinalizedCharacterRepair(
  db: Database.Database,
  finalizationId: string,
): FinalizedCharacterRepairRecord | null {
  const trimmed = finalizationId.trim()
  if (!trimmed || !hasProposalsTable(db)) return null
  const row = db.prepare(
    'SELECT proposal_id, source_key, source_hash, raw_value FROM character_identity_proposals WHERE proposal_id = ?',
  ).get(finalizedCharacterRepairProposalId(trimmed)) as ProposalRow | undefined
  return parseStoredRepairRow(row)
}

export function hasOpenFinalizedCharacterRepair(
  db: Database.Database,
  finalizationId: string,
): boolean {
  const record = readFinalizedCharacterRepair(db, finalizationId)
  return record !== null && record.status === 'open' && isActiveFinalizedRepair(db, record)
}

export function hasRecordedFinalizedCharacterRepair(
  db: Database.Database,
  finalizationId: string,
): boolean {
  const record = readFinalizedCharacterRepair(db, finalizationId)
  return record !== null && isActiveFinalizedRepair(db, record)
}

export function listOpenFinalizedCharacterRepairs(
  db: Database.Database,
): FinalizedCharacterRepairRecord[] {
  if (!hasProposalsTable(db)) return []
  const rows = db.prepare(
    'SELECT proposal_id, source_key, source_hash, raw_value FROM character_identity_proposals WHERE source_key = ? ORDER BY proposal_id',
  ).all(FINALIZED_CHARACTER_REPAIR_SOURCE_KEY) as ProposalRow[]
  const open: FinalizedCharacterRepairRecord[] = []
  for (const row of rows) {
    const parsed = parseStoredRepairRow(row)
    if (!parsed || parsed.status !== 'open') continue
    if (!isActiveFinalizedRepair(db, parsed)) continue
    open.push(parsed)
  }
  open.sort((left, right) => left.chapterNumber - right.chapterNumber || left.finalizationId.localeCompare(right.finalizationId, 'en-US'))
  return open
}

export function upsertFinalizedCharacterRepair(
  db: Database.Database,
  input: FinalizedCharacterRepairRecordInput,
  now: () => string = () => new Date().toISOString(),
): FinalizedCharacterRepairRecord {
  if (!isFinalizedCharacterRepairRecordInput(input)) {
    throw new Error('FINALIZED_CHARACTER_UPDATES_INVALID')
  }
  if (!hasProposalsTable(db)) {
    throw new Error('GENERATION_FINALIZATION_SOURCE_CHANGED')
  }
  return db.transaction(() => {
    const finalizationId = input.finalizationId.trim()
    if (!isActiveFinalizedSource(db, input.draftId, finalizationId, input.chapterNumber)) {
      throw new Error('GENERATION_FINALIZATION_SOURCE_CHANGED')
    }
    const proposalId = finalizedCharacterRepairProposalId(finalizationId)
    const existing = readFinalizedCharacterRepair(db, finalizationId)
    const timestamp = now()
    const failedItems = input.failedItems
      .map(item => normalizeFailedItem(item))
      .filter((item): item is FinalizedCharacterRepairFailedItem => item !== null)
    const appliedCharacterNames = [...new Set(
      (input.appliedCharacterNames ?? []).map(name => name.trim()).filter(Boolean),
    )]
    const rawExcerpt = truncateFinalizedCharacterRepairExcerpt(input.rawExcerpt)
    const record: FinalizedCharacterRepairRecord = {
      version: 1,
      finalizationId,
      draftId: input.draftId,
      chapterNumber: input.chapterNumber,
      chapterTitle: input.chapterTitle,
      kind: input.kind,
      status: 'open',
      failureCode: input.failureCode.trim(),
      summary: input.summary.trim(),
      failedItems,
      appliedCharacterNames,
      ...(rawExcerpt !== undefined ? { rawExcerpt } : {}),
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    }
    const encoded = JSON.stringify(record)
    const sourceHash = textHash(encoded)
    db.prepare(`
      INSERT INTO character_identity_proposals(
        proposal_id, owner_character_id, source_key, source_hash, raw_value,
        candidate_ids_json, resolved_character_id, approval_id
      ) VALUES (?, NULL, ?, ?, ?, '[]', NULL, NULL)
      ON CONFLICT(proposal_id) DO UPDATE SET
        owner_character_id = NULL,
        source_key = excluded.source_key,
        source_hash = excluded.source_hash,
        raw_value = excluded.raw_value,
        candidate_ids_json = '[]',
        resolved_character_id = NULL,
        approval_id = NULL
      WHERE character_identity_proposals.source_key = excluded.source_key
    `).run(proposalId, FINALIZED_CHARACTER_REPAIR_SOURCE_KEY, sourceHash, encoded)
    return structuredClone(record)
  })()
}

export function clearFinalizedCharacterRepair(
  db: Database.Database,
  finalizationId: string,
): boolean {
  if (!finalizationId.trim() || !hasProposalsTable(db)) return false
  const result = db.prepare(
    'DELETE FROM character_identity_proposals WHERE proposal_id = ? AND source_key = ?',
  ).run(finalizedCharacterRepairProposalId(finalizationId.trim()), FINALIZED_CHARACTER_REPAIR_SOURCE_KEY)
  return result.changes > 0
}

export function markFinalizedCharacterRepairHandled(
  db: Database.Database,
  finalizationId: string,
  now: () => string = () => new Date().toISOString(),
): FinalizedCharacterRepairRecord | null {
  const trimmed = finalizationId.trim()
  if (!trimmed || !hasProposalsTable(db)) return null
  return db.transaction(() => {
    const existing = readFinalizedCharacterRepair(db, trimmed)
    if (!existing) return null
    if (existing.status === 'handled') return structuredClone(existing)
    const updated: FinalizedCharacterRepairRecord = {
      ...existing,
      status: 'handled',
      updatedAt: now(),
    }
    const encoded = JSON.stringify(updated)
    db.prepare(
      'UPDATE character_identity_proposals SET source_hash = ?, raw_value = ? WHERE proposal_id = ? AND source_key = ?',
    ).run(textHash(encoded), encoded, finalizedCharacterRepairProposalId(trimmed), FINALIZED_CHARACTER_REPAIR_SOURCE_KEY)
    return structuredClone(updated)
  })()
}
