import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import {
  parseImportRunChapterBatchCheckpointId,
  type ImportPurpose,
  type ImportRunEffectKind,
  type ImportRunModuleOptions,
  type ImportRunStage,
  type ImportSourceDisplayMetadata,
} from '../../src/shared/import-run'
import {
  classifyReferenceChapters,
  hasImportEffectLedger,
  loadClassifiableSourceChapters,
  moduleOptionsEqual,
  replacePreparedRunChaptersFromSource,
  type ClassifiableReferenceChapter,
  type NormalizedReferenceOptions,
  type readRunStageOptions,
} from './import-run-module-options'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right, 'en-US'))
      .map(([key, entry]) => [key, canonicalizeValue(entry)]),
  )
}

function rebindIsolatedPayload(
  kind: ImportRunEffectKind,
  batchId: string,
  nextRunId: string,
  rawPayload: Record<string, unknown>,
): { json: string; hash: string } {
  const rebound: Record<string, unknown> = { ...rawPayload }
  delete rebound.generationRunHandle
  if (kind === 'project-global-facts') {
    rebound.operationId = `novel-import-global-${nextRunId}`
  } else if (kind === 'chapter-blueprint-range') {
    const checkpoint = parseImportRunChapterBatchCheckpointId(batchId)
    if (checkpoint) {
      rebound.operationId = `import-blueprints-${nextRunId}-${checkpoint.startChapter}-${checkpoint.endChapter}`
    }
  }
  const json = JSON.stringify(canonicalizeValue(rebound))
  const hash = createHash('sha256').update(json, 'utf8').digest('hex')
  return { json, hash }
}

export interface CarriedForwardIsolatedReceiptRow {
  schema_version: number
  effect_key: string
  stage: ImportRunStage
  batch_id: string
  kind: ImportRunEffectKind
  parsedPayload: Record<string, unknown>
  effect_receipt_json: string
}

export function collectCarryForwardIsolatedReceipts(
  database: Database.Database,
  sourceRunId: string,
  allowedStages: ReadonlySet<ImportRunStage>,
): { entries: CarriedForwardIsolatedReceiptRow[]; carriedStages: Set<ImportRunStage> } {
  const rows = database.prepare(`
    SELECT schema_version, effect_key, stage, batch_id, kind, payload_json, effect_receipt_json
    FROM import_run_receipts
    WHERE run_id = ? AND state = 'committed'
    ORDER BY rowid ASC
  `).all(sourceRunId) as Array<{
    schema_version: number
    effect_key: string
    stage: ImportRunStage
    batch_id: string
    kind: ImportRunEffectKind
    payload_json: string
    effect_receipt_json: string | null
  }>

  const entries: CarriedForwardIsolatedReceiptRow[] = []
  const carriedStages = new Set<ImportRunStage>()

  for (const row of rows) {
    if (!allowedStages.has(row.stage) || !row.effect_receipt_json) continue
    let parsedReceipt: unknown
    let parsedPayload: unknown
    try {
      parsedReceipt = JSON.parse(row.effect_receipt_json)
      parsedPayload = JSON.parse(row.payload_json)
    } catch {
      continue
    }
    if (
      !isPlainRecord(parsedReceipt)
      || parsedReceipt.mode !== 'reference-isolated'
      || !isPlainRecord(parsedPayload)
    ) continue
    entries.push({
      schema_version: row.schema_version,
      effect_key: row.effect_key,
      stage: row.stage,
      batch_id: row.batch_id,
      kind: row.kind,
      parsedPayload,
      effect_receipt_json: row.effect_receipt_json,
    })
    if ((row.stage === 'style' || row.stage === 'global') && row.batch_id === 'done') {
      carriedStages.add(row.stage)
    } else if (row.stage === 'blueprints') {
      carriedStages.add('blueprints')
    }
  }
  return { entries, carriedStages }
}

export function writeCarriedForwardIsolatedReceipts(
  database: Database.Database,
  entries: readonly CarriedForwardIsolatedReceiptRow[],
  nextRunId: string,
  nextEffectNamespace: string,
): void {
  if (entries.length === 0) return
  const insertReceipt = database.prepare(`
    INSERT INTO import_run_receipts (
      run_id, schema_version, effect_namespace, effect_key, stage, batch_id, kind,
      payload_json, payload_hash, state, effect_receipt_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'committed', ?)
  `)
  const ledgerEnabled = hasImportEffectLedger(database)
  const insertLedger = ledgerEnabled
    ? database.prepare(`
        INSERT OR IGNORE INTO import_effect_ledger (
          run_id, stage, batch_id, effect_namespace, effect_key, state, evidence_kind, diagnostic_code
        ) VALUES (?, ?, ?, ?, ?, 'complete', 'receipt', '')
      `)
    : undefined

  for (const row of entries) {
    const rebound = rebindIsolatedPayload(row.kind, row.batch_id, nextRunId, row.parsedPayload)
    insertReceipt.run(
      nextRunId,
      row.schema_version,
      nextEffectNamespace,
      row.effect_key,
      row.stage,
      row.batch_id,
      row.kind,
      rebound.json,
      rebound.hash,
      row.effect_receipt_json,
    )
    insertLedger?.run(nextRunId, row.stage, row.batch_id, nextEffectNamespace, row.effect_key)
  }
}

export interface ResolveRestartStageInput {
  sourceStage: ImportRunStage
  previousPlan: readonly ImportRunStage[]
  nextPlan: readonly ImportRunStage[]
  optionsChanged: boolean
  modeChanged: boolean
  carriedStages?: ReadonlySet<ImportRunStage>
}

export function resolveRestartStage(input: ResolveRestartStageInput): ImportRunStage {
  const { sourceStage, previousPlan, nextPlan, optionsChanged, modeChanged, carriedStages } = input
  if (sourceStage === 'parsing') return 'parsing'
  if (sourceStage === 'prepared') return 'prepared'
  if (!optionsChanged) {
    return nextPlan.includes(sourceStage) ? sourceStage : nextPlan[0]!
  }
  if (modeChanged) return nextPlan[0]!
  const sourceIndex = previousPlan.indexOf(sourceStage)
  const stageCompleted = (stage: ImportRunStage): boolean => {
    if (stage === 'refresh' || stage === 'completed') return false
    const previousIndex = previousPlan.indexOf(stage)
    if (previousIndex < 0 || sourceIndex < 0 || previousIndex >= sourceIndex) return false
    if (carriedStages !== undefined && (stage === 'style' || stage === 'global' || stage === 'blueprints')) {
      return carriedStages.has(stage)
    }
    return true
  }
  return nextPlan.find(stage => !stageCompleted(stage)) ?? nextPlan[0]!
}

export interface ReclassifiedRestartChapters {
  chapters: ClassifiableReferenceChapter[]
  totalChapters: number
  totalContentSize: number
  chapterSetChanged: boolean
}

export function reclassifyRestartSourceManifest(
  database: Database.Database,
  sourceRunId: string,
  purpose: ImportPurpose,
  nextOptions: NormalizedReferenceOptions,
): ReclassifiedRestartChapters | null {
  const { sourceIds, chapters } = loadClassifiableSourceChapters(database, sourceRunId, purpose)
  if (sourceIds.length === 0 || chapters.length === 0) return null

  const { conflictChapterNumbers, newChapters } = classifyReferenceChapters(
    database,
    sourceIds,
    chapters,
    nextOptions,
  )
  if (conflictChapterNumbers.length > 0 || newChapters.length === 0) {
    throw new Error('IMPORT_RUN_STATE_CONFLICT')
  }

  const sortedNewChapters = [...newChapters].sort((left, right) => left.number - right.number)
  const previousRows = database.prepare(`
    SELECT chapter_number, source_id, source_chapter_number
    FROM import_run_chapters
    WHERE run_id = ?
    ORDER BY chapter_number ASC
  `).all(sourceRunId) as Array<{
    chapter_number: number
    source_id: string
    source_chapter_number: number
  }>
  const sortedPreviousRows = [...previousRows].sort((left, right) => left.chapter_number - right.chapter_number)
  const chapterSetChanged = sortedPreviousRows.length !== sortedNewChapters.length
    || sortedPreviousRows.some((row, index) => {
      const next = sortedNewChapters[index]!
      return row.chapter_number !== next.number
        || row.source_id !== next.sourceId
        || row.source_chapter_number !== next.sourceChapterNumber
    })

  return {
    chapters: sortedNewChapters,
    totalChapters: sortedNewChapters.length,
    totalContentSize: sortedNewChapters.reduce((sum, chapter) => sum + chapter.contentSize, 0),
    chapterSetChanged,
  }
}

export function copyRestartedRunSourcesAndChapters(
  database: Database.Database,
  sourceRunId: string,
  nextRunId: string,
  reclassifiedChapters?: readonly ClassifiableReferenceChapter[],
): void {
  database.prepare(`
    INSERT INTO import_run_sources (
      run_id, source_index, source_id, source_fingerprint, legacy_source_fingerprint, display_json, status,
      manifest_fingerprint, chapter_count, content_size, word_count, last_error
    )
    SELECT ?, source_index, source_id, source_fingerprint, legacy_source_fingerprint, display_json, status,
           manifest_fingerprint, chapter_count, content_size, word_count, last_error
    FROM import_run_sources WHERE run_id = ? ORDER BY source_index
  `).run(nextRunId, sourceRunId)

  database.prepare(`
    INSERT INTO import_run_source_chapters (
      run_id, source_id, source_chapter_number, title, content_fingerprint,
      content_size, word_count, content_snapshot
    )
    SELECT ?, source_id, source_chapter_number, title, content_fingerprint,
           content_size, word_count, content_snapshot
    FROM import_run_source_chapters WHERE run_id = ? ORDER BY rowid ASC
  `).run(nextRunId, sourceRunId)

  if (reclassifiedChapters) {
    replacePreparedRunChaptersFromSource(database, nextRunId, nextRunId, reclassifiedChapters)
    return
  }

  database.prepare(`
    INSERT INTO import_run_chapters (
      run_id, chapter_number, source_id, source_chapter_number,
      title, content_fingerprint, content_size, content_snapshot
    )
    SELECT ?, chapter_number, source_id, source_chapter_number,
           title, content_fingerprint, content_size, content_snapshot
    FROM import_run_chapters WHERE run_id = ? ORDER BY chapter_number
  `).run(nextRunId, sourceRunId)
}

export function planRestartForReferenceRun(
  database: Database.Database,
  params: {
    sourceRunId: string
    sourceStage: ImportRunStage
    purpose: ImportPurpose
    previousOptions: ReturnType<typeof readRunStageOptions>
    nextModuleOptions: ImportRunModuleOptions
    chapterSetChanged?: boolean
    importStagesFor: (run: {
      purpose: ImportPurpose
      blueprintsBeforeGlobal?: boolean
    } & ImportRunModuleOptions) => readonly ImportRunStage[]
  },
): {
  nextPlan: readonly ImportRunStage[]
  restartStage: ImportRunStage
  carryForward: ReturnType<typeof collectCarryForwardIsolatedReceipts> | null
} {
  const {
    sourceRunId,
    sourceStage,
    purpose,
    previousOptions,
    nextModuleOptions,
    chapterSetChanged = false,
    importStagesFor,
  } = params
  const previousPlan = importStagesFor(previousOptions)
  const nextPlan = importStagesFor({
    purpose,
    blueprintsBeforeGlobal: previousOptions.blueprintsBeforeGlobal,
    ...nextModuleOptions,
  })
  const carryForward = sourceStage !== 'parsing'
    && !chapterSetChanged
    && (previousOptions.referenceIsolated || previousOptions.styleOnly)
    && (nextModuleOptions.referenceIsolated || nextModuleOptions.styleOnly)
    ? collectCarryForwardIsolatedReceipts(database, sourceRunId, new Set(nextPlan))
    : null
  const modeChanged = Boolean(previousOptions.referenceIsolated) !== Boolean(nextModuleOptions.referenceIsolated)
    || Boolean(previousOptions.styleOnly) !== Boolean(nextModuleOptions.styleOnly)
    || chapterSetChanged
  const restartStage = resolveRestartStage({
    sourceStage,
    previousPlan,
    nextPlan,
    optionsChanged: !moduleOptionsEqual(previousOptions, nextModuleOptions),
    modeChanged,
    carriedStages: carryForward?.carriedStages,
  })
  return { nextPlan, restartStage, carryForward }
}

export interface PersistedParsedRunManifest {
  sourceFingerprint: string
  legacyCollectionFingerprint?: string
  sourceIds: string[]
  sourceFingerprints: string[]
  legacySourceFingerprints: string[]
  sources: Array<{
    locationAliasDigest: string
    displayName: string
    mediaType: string
    size: number
  }>
  chapters: Array<{
    number: number
    sourceIndex: number
    sourceChapterNumber: number
    title: string
    content: string
    wordCount: number
    contentFingerprint: string
    contentSize: number
  }>
}

export function readParsedRunManifestFromDb(
  database: Database.Database,
  runId: string,
): PersistedParsedRunManifest | null {
  const runRow = database.prepare(`
    SELECT source_fingerprint, legacy_source_fingerprint FROM import_runs WHERE id = ?
  `).get(runId) as { source_fingerprint: string; legacy_source_fingerprint: string } | undefined
  if (!runRow) return null

  const sourceRows = database.prepare(`
    SELECT source_index, source_id, source_fingerprint, legacy_source_fingerprint, display_json, status
    FROM import_run_sources WHERE run_id = ? ORDER BY source_index ASC
  `).all(runId) as Array<{
    source_index: number
    source_id: string
    source_fingerprint: string
    legacy_source_fingerprint: string
    display_json: string
    status: string
  }>
  if (sourceRows.length === 0 || sourceRows.some(row => row.status !== 'completed')) return null

  const chapterRows = database.prepare(`
    SELECT sources.source_index, chapters.source_chapter_number, chapters.title,
           chapters.content_snapshot, chapters.word_count, chapters.content_fingerprint, chapters.content_size
    FROM import_run_source_chapters AS chapters
    JOIN import_run_sources AS sources
      ON sources.run_id = chapters.run_id AND sources.source_id = chapters.source_id
    WHERE chapters.run_id = ?
    ORDER BY sources.source_index ASC, chapters.source_chapter_number ASC
  `).all(runId) as Array<{
    source_index: number
    source_chapter_number: number
    title: string
    content_snapshot: string
    word_count: number
    content_fingerprint: string
    content_size: number
  }>
  if (chapterRows.length === 0) return null

  const sources = sourceRows.map(row => {
    let display: ImportSourceDisplayMetadata = { displayName: 'source.txt', mediaType: 'text/plain', size: 0 }
    try {
      const parsed = JSON.parse(row.display_json) as Partial<ImportSourceDisplayMetadata>
      if (parsed && typeof parsed.displayName === 'string' && parsed.displayName) {
        display = {
          displayName: parsed.displayName,
          mediaType: typeof parsed.mediaType === 'string' && parsed.mediaType ? parsed.mediaType : 'text/plain',
          size: typeof parsed.size === 'number' && Number.isSafeInteger(parsed.size) && parsed.size >= 0 ? parsed.size : 0,
        }
      }
    } catch {
      display = { displayName: 'source.txt', mediaType: 'text/plain', size: 0 }
    }
    return {
      locationAliasDigest: row.source_fingerprint,
      displayName: display.displayName,
      mediaType: display.mediaType,
      size: display.size,
    }
  })

  return {
    sourceFingerprint: runRow.source_fingerprint,
    ...(runRow.legacy_source_fingerprint ? { legacyCollectionFingerprint: runRow.legacy_source_fingerprint } : {}),
    sourceIds: sourceRows.map(row => row.source_id),
    sourceFingerprints: sourceRows.map(row => row.source_fingerprint),
    legacySourceFingerprints: sourceRows.map(row => row.legacy_source_fingerprint),
    sources,
    chapters: chapterRows.map((row, index) => ({
      number: index + 1,
      sourceIndex: row.source_index,
      sourceChapterNumber: row.source_chapter_number,
      title: row.title,
      content: row.content_snapshot,
      wordCount: row.word_count,
      contentFingerprint: row.content_fingerprint,
      contentSize: row.content_size,
    })),
  }
}

export function discardProvisionalParsingRun(database: Database.Database, runId: string): void {
  const result = database.prepare(`
    DELETE FROM import_runs
    WHERE id = ? AND stage = 'parsing' AND status IN ('ready', 'failed')
  `).run(runId)
  if (result.changes !== 1) throw new Error('IMPORT_RUN_PARSING_DISCARD_FAILED')
}

export function latestCompletedRunInDb<TRow>(
  database: Database.Database,
  purpose: ImportPurpose,
  sourceFingerprint: string,
): TRow | undefined {
  return database.prepare(`
    SELECT * FROM import_runs
    WHERE purpose = ? AND source_fingerprint = ? AND status = 'completed'
    ORDER BY completed_at DESC, rowid DESC LIMIT 1
  `).get(purpose, sourceFingerprint) as TRow | undefined
}

export function overlappingResumableSourceRunInDb<TRow>(
  database: Database.Database,
  runId: string,
  purpose: ImportPurpose,
): TRow | undefined {
  return database.prepare(`
    SELECT DISTINCT other_runs.*
    FROM import_runs AS other_runs
    JOIN import_run_sources AS other_sources ON other_sources.run_id = other_runs.id
    JOIN import_run_sources AS current_sources
      ON current_sources.run_id = ?
      AND current_sources.source_fingerprint = other_sources.source_fingerprint
    WHERE other_runs.id <> ?
      AND other_runs.purpose = ?
      AND other_runs.stage <> 'parsing'
      AND other_runs.resumable = 1
      AND other_runs.status IN ('ready', 'running', 'failed', 'cancelled')
    ORDER BY other_runs.updated_at DESC, other_runs.rowid DESC
    LIMIT 1
  `).get(runId, runId, purpose) as TRow | undefined
}

export function insertPreparedChaptersFromSource(
  database: Database.Database,
  runId: string,
  chapters: readonly Pick<ClassifiableReferenceChapter, 'number' | 'sourceId' | 'sourceChapterNumber'>[],
): void {
  const insertChapter = database.prepare(`
    INSERT INTO import_run_chapters (
      run_id, chapter_number, source_id, source_chapter_number,
      title, content_fingerprint, content_size, content_snapshot
    )
    SELECT ?, ?, source_id, source_chapter_number, title, content_fingerprint, content_size, content_snapshot
    FROM import_run_source_chapters
    WHERE run_id = ? AND source_id = ? AND source_chapter_number = ?
  `)
  for (const chapter of chapters) {
    insertChapter.run(runId, chapter.number, runId, chapter.sourceId, chapter.sourceChapterNumber)
  }
}

export function copyRestartedParsingSources(
  database: Database.Database,
  sourceRunId: string,
  nextRunId: string,
): void {
  database.prepare(`
    INSERT INTO import_run_sources (
      run_id, source_index, source_id, source_fingerprint, legacy_source_fingerprint, display_json, status,
      manifest_fingerprint, chapter_count, content_size, word_count, last_error
    )
    SELECT ?, source_index, source_id, source_fingerprint, legacy_source_fingerprint, display_json,
           'pending', '', 0, 0, 0,
           ''
    FROM import_run_sources WHERE run_id = ? ORDER BY source_index
  `).run(nextRunId, sourceRunId)
}
