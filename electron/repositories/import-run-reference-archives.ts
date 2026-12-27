import type Database from 'better-sqlite3'
import type { CharacterRosterEntry } from '../../src/shared/character-roster'
import type { ImportGlobalFactsCore } from '../../src/shared/import-global-facts'
import {
  isReferenceIsolatedBlueprintReceipt,
  isReferenceIsolatedEffectReceipt,
  isReferenceIsolatedGlobalFactsReceipt,
  isReferenceIsolatedStyleReceipt,
  type ImportRunEffectReceipt,
  type ImportRunStatus,
  type ImportSourceDisplayMetadata,
  type ReferenceArchiveDetail,
  type ReferenceArchiveModule,
  type ReferenceArchiveSummary,
  type ReferenceIsolatedBlueprintItem,
} from '../../src/shared/import-run'
import {
  STYLE_SAMPLE_CHARS_PER_CHAPTER,
  selectStyleSampleChapters,
} from '../../src/shared/style-sample-selection'
import { readRunStageOptions } from './import-run-module-options'

interface ReferenceArchiveRunRow {
  id: string
  purpose: 'reference' | 'author-manuscript'
  source_display_json: string
  status: ImportRunStatus
  resumable: number
  completed_batches_json: string
  total_chapters: number
  manifest_chapter_count: number
  manifest_word_count: number
  completed_chapters: number
  created_at: string
  updated_at: string
  completed_at: string | null
}

interface ArchiveReceiptLiteRow {
  run_id: string
  kind: string
  payload_json: string
  effect_receipt_json: string | null
}

interface ArchiveChapterRow {
  chapter_number: number
  title: string
  content_snapshot: string
}

function parseSourceDisplay(json: string): ImportSourceDisplayMetadata[] {
  try {
    const parsed = JSON.parse(json) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is ImportSourceDisplayMetadata => (
      typeof item === 'object'
      && item !== null
      && typeof (item as { displayName?: unknown }).displayName === 'string'
    ))
  } catch {
    return []
  }
}

function parseCompletedKnowledgeCount(json: string): number {
  try {
    const parsed = JSON.parse(json) as { knowledge?: unknown }
    return Array.isArray(parsed.knowledge) ? parsed.knowledge.length : 0
  } catch {
    return 0
  }
}

function stripTitleExtension(displayName: string): string {
  return displayName.trim().replace(/\.(?:txt|md|markdown|epub|docx|text)$/iu, '').trim()
}

function deriveArchiveSourceTitle(sourceDisplay: readonly ImportSourceDisplayMetadata[], runId: string): string {
  const first = sourceDisplay[0]?.displayName
  if (!first) return runId
  return stripTitleExtension(first) || first
}

function isLegacyFillEmptyReceipt(value: unknown): value is { mode: 'fill-empty' } {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && (value as { mode?: unknown }).mode === 'fill-empty'
}

function extractArchiveWritingStyle(
  options: { styleOnly?: boolean },
  kind: string,
  payload: unknown,
  effectReceipt: unknown,
): string {
  if (kind !== 'project-writing-style') return ''
  if (isReferenceIsolatedStyleReceipt(effectReceipt)) {
    return effectReceipt.writingStyle.trim()
  }
  if (options.styleOnly === true && isLegacyFillEmptyReceipt(effectReceipt)) {
    if (
      typeof payload === 'object'
      && payload !== null
      && !Array.isArray(payload)
      && typeof (payload as { writingStyle?: unknown }).writingStyle === 'string'
    ) {
      return (payload as { writingStyle: string }).writingStyle.trim()
    }
  }
  return ''
}

function summarizeArchiveRow(
  database: Database.Database,
  row: ReferenceArchiveRunRow,
  receiptRows: readonly ArchiveReceiptLiteRow[],
): ReferenceArchiveSummary | null {
  const options = readRunStageOptions(database, row.id, 'reference')
  if (!options.referenceIsolated && !options.styleOnly) return null

  let hasStyle = false
  let hasGlobal = false
  let hasBlueprints = false
  let blueprintCount = 0
  let characterCount = 0

  for (const receiptRow of receiptRows) {
    if (!receiptRow.effect_receipt_json) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(receiptRow.effect_receipt_json)
    } catch {
      continue
    }
    if (receiptRow.kind === 'project-writing-style') {
      let parsedPayload: unknown = null
      if (options.styleOnly === true && isLegacyFillEmptyReceipt(parsed)) {
        try {
          parsedPayload = JSON.parse(receiptRow.payload_json)
        } catch {
          parsedPayload = null
        }
      }
      if (extractArchiveWritingStyle(options, receiptRow.kind, parsedPayload, parsed)) {
        hasStyle = true
      }
      continue
    }
    if (!isReferenceIsolatedEffectReceipt(parsed)) continue
    if (receiptRow.kind === 'project-global-facts' && isReferenceIsolatedGlobalFactsReceipt(parsed)) {
      hasGlobal = true
      characterCount += parsed.characterEntries.length
    } else if (receiptRow.kind === 'chapter-blueprint-range' && isReferenceIsolatedBlueprintReceipt(parsed)) {
      hasBlueprints = true
      blueprintCount += parsed.blueprints.length
    }
  }

  const knowledgeBatchCount = parseCompletedKnowledgeCount(row.completed_batches_json)
  const knowledgeReceiptCount = (database.prepare(`
    SELECT COUNT(*) FROM import_run_knowledge_receipts WHERE run_id = ?
  `).pluck().get(row.id) as number | undefined) ?? 0
  const hasKnowledge = !options.styleOnly
    && !options.skipKnowledge
    && (knowledgeBatchCount > 0 || knowledgeReceiptCount > 0 || row.status === 'completed')

  const hasAnyArtifact = hasStyle || hasGlobal || hasBlueprints || hasKnowledge
  if (!hasAnyArtifact && row.status !== 'completed') return null

  const modules: ReferenceArchiveModule[] = []
  if (hasStyle) modules.push('style')
  if (hasGlobal) modules.push('global')
  if (hasBlueprints) modules.push('blueprints')
  if (hasKnowledge) modules.push('knowledge')

  const sourceDisplay = parseSourceDisplay(row.source_display_json)
  const totalChapters = row.manifest_chapter_count > 0 ? row.manifest_chapter_count : row.total_chapters
  const completedChapters = row.status === 'completed'
    ? Math.max(row.completed_chapters, totalChapters)
    : Math.max(row.completed_chapters, blueprintCount)

  return {
    runId: row.id,
    sourceTitle: deriveArchiveSourceTitle(sourceDisplay, row.id),
    sourceDisplay,
    styleOnly: options.styleOnly === true,
    referenceIsolated: options.referenceIsolated === true,
    status: row.status,
    resumable: row.resumable === 1 && ['ready', 'failed', 'cancelled'].includes(row.status),
    modules,
    totalChapters,
    completedChapters,
    manifestWordCount: row.manifest_word_count,
    hasStyle,
    hasGlobal,
    hasBlueprints,
    hasKnowledge,
    blueprintCount,
    characterCount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  }
}

export function listReferenceArchivesInDb(database: Database.Database): ReferenceArchiveSummary[] {
  const runs = database.prepare(`
    SELECT id, purpose, source_display_json, status, resumable, completed_batches_json,
           total_chapters, manifest_chapter_count, manifest_word_count, completed_chapters,
           created_at, updated_at, completed_at
    FROM import_runs
    WHERE purpose = 'reference' AND stage <> 'parsing'
    ORDER BY COALESCE(completed_at, updated_at) DESC, rowid DESC
  `).all() as ReferenceArchiveRunRow[]

  if (runs.length === 0) return []

  const receiptsByRun = new Map<string, ArchiveReceiptLiteRow[]>()
  const allReceipts = database.prepare(`
    SELECT r.run_id, r.kind, r.payload_json, r.effect_receipt_json
    FROM import_run_receipts AS r
    JOIN import_runs AS runs ON runs.id = r.run_id
    WHERE runs.purpose = 'reference' AND r.state = 'committed'
    ORDER BY r.stage ASC, r.batch_id ASC
  `).all() as ArchiveReceiptLiteRow[]

  for (const receipt of allReceipts) {
    const list = receiptsByRun.get(receipt.run_id)
    if (list) list.push(receipt)
    else receiptsByRun.set(receipt.run_id, [receipt])
  }

  const summaries: ReferenceArchiveSummary[] = []
  for (const row of runs) {
    const summary = summarizeArchiveRow(database, row, receiptsByRun.get(row.id) ?? [])
    if (summary) summaries.push(summary)
  }
  return summaries
}

export function getReferenceArchiveInDb(
  database: Database.Database,
  runId: string,
  listEffectReceipts: (id: string) => ImportRunEffectReceipt[],
): ReferenceArchiveDetail | null {
  const row = database.prepare(`
    SELECT id, purpose, source_display_json, status, resumable, completed_batches_json,
           total_chapters, manifest_chapter_count, manifest_word_count, completed_chapters,
           created_at, updated_at, completed_at
    FROM import_runs
    WHERE id = ? AND purpose = 'reference'
  `).get(runId) as ReferenceArchiveRunRow | undefined
  if (!row) return null

  const receiptRows = database.prepare(`
    SELECT run_id, kind, payload_json, effect_receipt_json
    FROM import_run_receipts
    WHERE run_id = ? AND state = 'committed'
    ORDER BY stage ASC, batch_id ASC
  `).all(runId) as ArchiveReceiptLiteRow[]

  const summary = summarizeArchiveRow(database, row, receiptRows)
  if (!summary) return null

  const receipts = listEffectReceipts(runId)
  let writingStyle = ''
  let core: Partial<ImportGlobalFactsCore> = {}
  const characters: CharacterRosterEntry[] = []
  const blueprints: ReferenceIsolatedBlueprintItem[] = []

  for (const receipt of receipts) {
    if (receipt.state !== 'committed') continue
    if (receipt.kind === 'project-writing-style') {
      const extracted = extractArchiveWritingStyle(summary, receipt.kind, receipt.payload, receipt.effectReceipt)
      if (!writingStyle && extracted) writingStyle = extracted
      continue
    }
    if (!isReferenceIsolatedEffectReceipt(receipt.effectReceipt)) continue
    const data = receipt.effectReceipt
    if (receipt.kind === 'project-global-facts' && isReferenceIsolatedGlobalFactsReceipt(data)) {
      core = data.core
      characters.push(...data.characterEntries)
    } else if (receipt.kind === 'chapter-blueprint-range' && isReferenceIsolatedBlueprintReceipt(data)) {
      blueprints.push(...data.blueprints)
    }
  }
  blueprints.sort((left, right) => left.chapterNumber - right.chapterNumber)

  const persistedChapters = database.prepare(`
    SELECT chapter_number, title, content_snapshot
    FROM import_run_chapters
    WHERE run_id = ?
    ORDER BY chapter_number ASC
  `).all(runId) as ArchiveChapterRow[]

  const chapterTitles = persistedChapters.slice(0, 60).map(chapter => chapter.title).filter(Boolean)
  const sampledChapters = selectStyleSampleChapters(
    persistedChapters.map(chapter => ({
      number: chapter.chapter_number,
      title: chapter.title,
      content: chapter.content_snapshot,
    })),
    5,
  )
  const sampleTexts = sampledChapters.map(chapter => chapter.content.trim().slice(0, STYLE_SAMPLE_CHARS_PER_CHAPTER))

  return {
    summary,
    writingStyle,
    core,
    characters,
    blueprints,
    leakCheckSource: {
      sourceTitle: summary.sourceTitle,
      sourceFileNames: summary.sourceDisplay.map(source => source.displayName),
      chapterTitles,
      sampleTexts,
      characterNames: characters.map(character => character.name).filter(Boolean),
    },
  }
}

export function deleteReferenceArchiveInDb(
  database: Database.Database,
  runId: string,
  assertMutable: (runId: string) => void,
  now = Date.now(),
): boolean {
  const row = database.prepare(`
    SELECT id, purpose, status, lease_expires_at
    FROM import_runs
    WHERE id = ?
  `).get(runId) as { id: string; purpose: string; status: string; lease_expires_at: number } | undefined
  if (!row) return false
  if (row.purpose !== 'reference') throw new Error('IMPORT_RUN_STATE_CONFLICT')
  const options = readRunStageOptions(database, row.id, 'reference')
  if (!options.referenceIsolated && !options.styleOnly) {
    throw new Error('IMPORT_RUN_STATE_CONFLICT')
  }
  if (row.status === 'running' && row.lease_expires_at > now) {
    throw new Error('IMPORT_RUN_EXECUTOR_BUSY')
  }
  assertMutable(runId)
  const dependents = database.prepare(`
    SELECT id, status, lease_expires_at, completed_batches_json
    FROM import_runs
    WHERE base_run_id = ?
  `).all(runId) as Array<{
    id: string
    status: ImportRunStatus
    lease_expires_at: number
    completed_batches_json: string
  }>
  const hasBlockingDependent = dependents.some(dependent => {
    if (dependent.status === 'ready' || dependent.status === 'running' || dependent.status === 'completed') {
      return true
    }
    if (dependent.lease_expires_at > now) {
      return true
    }
    const hasCommittedReceipt = Boolean(database.prepare(`
      SELECT 1 FROM import_run_receipts WHERE run_id = ? AND state = 'committed' LIMIT 1
    `).get(dependent.id))
    if (hasCommittedReceipt) return true
    const hasKnowledgeReceipt = Boolean(database.prepare(`
      SELECT 1 FROM import_run_knowledge_receipts WHERE run_id = ? LIMIT 1
    `).get(dependent.id))
    if (hasKnowledgeReceipt) return true
    return parseCompletedKnowledgeCount(dependent.completed_batches_json) > 0
  })
  if (hasBlockingDependent) {
    throw new Error('IMPORT_RUN_ARCHIVE_HAS_DEPENDENTS')
  }
  const deleted = database.prepare(`DELETE FROM import_runs WHERE id = ? AND purpose = 'reference'`).run(runId)
  return deleted.changes > 0
}
