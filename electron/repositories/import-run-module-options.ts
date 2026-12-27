import type Database from 'better-sqlite3'
import {
  IMPORT_RUN_MODULE_OPTION_KEYS,
  hasActiveReferenceModule,
  type ImportPurpose,
  type ImportRunEffectKind,
  type ImportRunModuleOptions,
  type ImportRunPreparationInspection,
  type ImportRunPreparationResult,
  type ImportRunStage,
  type ImportSourceDisplayMetadata,
  type ReferenceIsolatedEffectReceipt,
} from '../../src/shared/import-run'
import { selectStyleSampleChaptersReport } from '../../src/shared/style-sample-selection'
import type { ImportGlobalFactsRequest } from '../../src/shared/import-global-facts'
import type { BlueprintRangeCommitRequest } from './blueprint-repository'

export const RUN_OPTION_STAGE: ImportRunStage = 'prepared'

export const RUN_OPTION_LEDGERS = {
  authorInference: { stage: RUN_OPTION_STAGE, batchId: 'author-inference', effectKey: 'option:author-inference' },
  blueprintsBeforeGlobal: { stage: RUN_OPTION_STAGE, batchId: 'blueprints-before-global', effectKey: 'option:blueprints-before-global' },
  styleOnly: { stage: RUN_OPTION_STAGE, batchId: 'style-only', effectKey: 'option:style-only' },
  referenceIsolated: { stage: RUN_OPTION_STAGE, batchId: 'reference-isolated', effectKey: 'option:reference-isolated' },
  skipKnowledge: { stage: RUN_OPTION_STAGE, batchId: 'skip-knowledge', effectKey: 'option:skip-knowledge' },
  skipStyle: { stage: RUN_OPTION_STAGE, batchId: 'skip-style', effectKey: 'option:skip-style' },
  skipGlobal: { stage: RUN_OPTION_STAGE, batchId: 'skip-global', effectKey: 'option:skip-global' },
  skipBlueprints: { stage: RUN_OPTION_STAGE, batchId: 'skip-blueprints', effectKey: 'option:skip-blueprints' },
} as const

export type ImportRunOptionKey = keyof typeof RUN_OPTION_LEDGERS
export const RUN_OPTION_BATCH_IDS = Object.values(RUN_OPTION_LEDGERS).map(item => item.batchId)
const MODULE_OPTION_KEY_SET: ReadonlySet<string> = new Set(IMPORT_RUN_MODULE_OPTION_KEYS)
const AUTHOR_OPTION_KEY_SET: ReadonlySet<string> = new Set([
  'authorInference', 'skipStyle', 'skipGlobal', 'skipBlueprints',
])
const AUTHOR_INFERENCE_MUTABLE_STAGES: ReadonlySet<ImportRunStage> = new Set([
  'author-commit', 'author-publish', 'author-postprocess',
])

export type NormalizedReferenceOptions = Required<Pick<ImportRunModuleOptions, typeof IMPORT_RUN_MODULE_OPTION_KEYS[number]>>

export interface NormalizedAuthorOptions {
  authorInference: boolean
  skipStyle: boolean
  skipGlobal: boolean
  skipBlueprints: boolean
}

export function hasImportEffectLedger(database: Database.Database): boolean {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='import_effect_ledger'").get())
}

export function readRunOption(database: Database.Database, runId: string, option: ImportRunOptionKey): boolean {
  if (!hasImportEffectLedger(database)) return false
  const ledger = RUN_OPTION_LEDGERS[option]
  return Boolean(database.prepare('SELECT 1 FROM import_effect_ledger WHERE run_id=? AND stage=? AND batch_id=?')
    .get(runId, ledger.stage, ledger.batchId))
}

export function recordRunOption(
  database: Database.Database,
  runId: string,
  effectNamespace: string,
  option: ImportRunOptionKey,
): void {
  if (!hasImportEffectLedger(database)) return
  const ledger = RUN_OPTION_LEDGERS[option]
  database.prepare(`INSERT INTO import_effect_ledger(
    run_id,stage,batch_id,effect_namespace,effect_key,state,evidence_kind,diagnostic_code
  ) VALUES(?,?,?,?,?,'complete','legacy-checkpoint','')`).run(
    runId,
    ledger.stage,
    ledger.batchId,
    effectNamespace,
    ledger.effectKey,
  )
}

export function readRunStageOptions(database: Database.Database, runId: string, purpose: ImportPurpose) {
  return {
    purpose,
    authorInference: readRunOption(database, runId, 'authorInference'),
    blueprintsBeforeGlobal: readRunOption(database, runId, 'blueprintsBeforeGlobal'),
    styleOnly: readRunOption(database, runId, 'styleOnly'),
    referenceIsolated: readRunOption(database, runId, 'referenceIsolated'),
    skipKnowledge: readRunOption(database, runId, 'skipKnowledge'),
    skipStyle: readRunOption(database, runId, 'skipStyle'),
    skipGlobal: readRunOption(database, runId, 'skipGlobal'),
    skipBlueprints: readRunOption(database, runId, 'skipBlueprints'),
  }
}

export function recordModuleOptions(
  database: Database.Database,
  runId: string,
  effectNamespace: string,
  options: ImportRunModuleOptions,
): void {
  for (const key of IMPORT_RUN_MODULE_OPTION_KEYS) {
    if (options[key] === true) recordRunOption(database, runId, effectNamespace, key)
  }
}

export function replaceModuleOptions(
  database: Database.Database,
  runId: string,
  effectNamespace: string,
  options: ImportRunModuleOptions,
): void {
  if (!hasImportEffectLedger(database)) return
  const moduleBatchIds = IMPORT_RUN_MODULE_OPTION_KEYS.map(key => RUN_OPTION_LEDGERS[key].batchId)
  const placeholders = moduleBatchIds.map(() => '?').join(',')
  database.prepare(`
    DELETE FROM import_effect_ledger
    WHERE run_id = ? AND stage = ? AND batch_id IN (${placeholders})
  `).run(runId, RUN_OPTION_STAGE, ...moduleBatchIds)
  recordModuleOptions(database, runId, effectNamespace, options)
}

export function moduleOptionsEqual(left: ImportRunModuleOptions, right: ImportRunModuleOptions): boolean {
  return IMPORT_RUN_MODULE_OPTION_KEYS.every(key => Boolean(left[key]) === Boolean(right[key]))
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertBooleanOrUndefined(value: unknown): asserts value is boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new Error('IMPORT_RUN_OPTIONS_INVALID')
  }
}

function assertValidModuleOptionValues(options: ImportRunModuleOptions): void {
  for (const key of IMPORT_RUN_MODULE_OPTION_KEYS) {
    assertBooleanOrUndefined(options[key])
  }
  if (options.styleOnly === true) {
    if (
      options.referenceIsolated === true
      || options.skipStyle === true
      || options.skipKnowledge === false
      || options.skipGlobal === false
      || options.skipBlueprints === false
    ) {
      throw new Error('IMPORT_RUN_OPTIONS_INVALID')
    }
  }
}

export function normalizeReferenceOptions(options: ImportRunModuleOptions): NormalizedReferenceOptions {
  assertValidModuleOptionValues(options)
  if (options.styleOnly === true) {
    return {
      styleOnly: true,
      referenceIsolated: false,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }
  }
  return {
    styleOnly: false,
    referenceIsolated: options.referenceIsolated === true,
    skipKnowledge: options.skipKnowledge === true,
    skipStyle: options.skipStyle === true,
    skipGlobal: options.skipGlobal === true,
    skipBlueprints: options.skipBlueprints === true,
  }
}

export function assertValidReferenceOptions(options: ImportRunModuleOptions): NormalizedReferenceOptions {
  const normalized = normalizeReferenceOptions(options)
  if (!hasActiveReferenceModule(normalized)) throw new Error('IMPORT_RUN_NO_MODULES_SELECTED')
  return normalized
}

export function assertExplicitReferenceIsolationMode(
  normalized: NormalizedReferenceOptions,
): NormalizedReferenceOptions {
  if (normalized.styleOnly !== true && normalized.referenceIsolated !== true) {
    throw new Error('IMPORT_RUN_OPTIONS_INVALID')
  }
  return normalized
}

export function assertSafeReferenceOptionTransition(
  existing: ImportRunModuleOptions,
  next: NormalizedReferenceOptions,
): void {
  if (moduleOptionsEqual(existing, next)) return
  if (existing.referenceIsolated === true && next.referenceIsolated !== true) {
    throw new Error('IMPORT_RUN_OPTIONS_INVALID')
  }
  if (next.styleOnly !== true && next.referenceIsolated !== true) {
    throw new Error('IMPORT_RUN_OPTIONS_INVALID')
  }
}

export function extractReferenceModuleOptions(raw: unknown, allowLegacy = false): ImportRunModuleOptions {
  if (!isPlainRecord(raw)) throw new Error('IMPORT_RUN_OPTIONS_INVALID')
  const options: ImportRunModuleOptions = {}
  for (const key of IMPORT_RUN_MODULE_OPTION_KEYS) {
    const value = raw[key]
    assertBooleanOrUndefined(value)
    if (value !== undefined) options[key] = value
  }
  const normalized = assertValidReferenceOptions(options)
  if (!allowLegacy) assertExplicitReferenceIsolationMode(normalized)
  return options
}

export function extractAuthorModuleOptions(raw: unknown): NormalizedAuthorOptions {
  if (!isPlainRecord(raw)) throw new Error('IMPORT_RUN_OPTIONS_INVALID')
  return normalizeAuthorOptions({
    authorInference: raw.authorInference as boolean | undefined,
    skipStyle: raw.skipStyle as boolean | undefined,
    skipGlobal: raw.skipGlobal as boolean | undefined,
    skipBlueprints: raw.skipBlueprints as boolean | undefined,
  })
}

export function normalizeAuthorOptions(raw: {
  authorInference?: boolean
  skipStyle?: boolean
  skipGlobal?: boolean
  skipBlueprints?: boolean
}): NormalizedAuthorOptions {
  assertBooleanOrUndefined(raw.authorInference)
  assertBooleanOrUndefined(raw.skipStyle)
  assertBooleanOrUndefined(raw.skipGlobal)
  assertBooleanOrUndefined(raw.skipBlueprints)
  const skipStyle = raw.skipStyle === true
  const skipGlobal = raw.skipGlobal === true
  const skipBlueprints = raw.skipBlueprints === true
  const anySelected = !skipStyle || !skipGlobal || !skipBlueprints
  if (raw.authorInference === true && anySelected) {
    return { authorInference: true, skipStyle, skipGlobal, skipBlueprints }
  }
  return { authorInference: false, skipStyle: false, skipGlobal: false, skipBlueprints: false }
}

export function authorOptionsEqual(
  left: Partial<NormalizedAuthorOptions>,
  right: Partial<NormalizedAuthorOptions>,
): boolean {
  const normLeft = normalizeAuthorOptions(left)
  const normRight = normalizeAuthorOptions(right)
  return normLeft.authorInference === normRight.authorInference
    && normLeft.skipStyle === normRight.skipStyle
    && normLeft.skipGlobal === normRight.skipGlobal
    && normLeft.skipBlueprints === normRight.skipBlueprints
}

export function validateStrictAuthorOptions(rawOptions: unknown): NormalizedAuthorOptions {
  if (!isPlainRecord(rawOptions)) throw new Error('IMPORT_RUN_OPTIONS_INVALID')
  const keys = Object.keys(rawOptions)
  const definedKeys = keys.filter(key => rawOptions[key] !== undefined)
  if (definedKeys.length === 0) throw new Error('IMPORT_RUN_OPTIONS_INVALID')
  for (const key of keys) {
    if (!AUTHOR_OPTION_KEY_SET.has(key)) throw new Error('IMPORT_RUN_OPTIONS_INVALID')
    assertBooleanOrUndefined(rawOptions[key])
  }
  return normalizeAuthorOptions(rawOptions as Partial<NormalizedAuthorOptions>)
}

export function replaceAuthorModuleOptions(
  database: Database.Database,
  runId: string,
  effectNamespace: string,
  options: NormalizedAuthorOptions,
): void {
  if (!hasImportEffectLedger(database)) return
  const authorBatchIds = [
    RUN_OPTION_LEDGERS.authorInference.batchId,
    RUN_OPTION_LEDGERS.blueprintsBeforeGlobal.batchId,
    RUN_OPTION_LEDGERS.skipStyle.batchId,
    RUN_OPTION_LEDGERS.skipGlobal.batchId,
    RUN_OPTION_LEDGERS.skipBlueprints.batchId,
  ]
  const placeholders = authorBatchIds.map(() => '?').join(',')
  database.prepare(`
    DELETE FROM import_effect_ledger
    WHERE run_id = ? AND stage = ? AND batch_id IN (${placeholders})
  `).run(runId, RUN_OPTION_STAGE, ...authorBatchIds)
  if (options.authorInference) {
    recordRunOption(database, runId, effectNamespace, 'authorInference')
    recordRunOption(database, runId, effectNamespace, 'blueprintsBeforeGlobal')
    recordModuleOptions(database, runId, effectNamespace, {
      skipStyle: options.skipStyle,
      skipGlobal: options.skipGlobal,
      skipBlueprints: options.skipBlueprints,
    })
  }
}

export function canMutateAuthorRunOptions(
  database: Database.Database,
  run: { id: string; purpose: ImportPurpose; stage: ImportRunStage; status: string; resumable: number },
): boolean {
  if (run.purpose !== 'author-manuscript' || run.resumable !== 1 || run.status === 'running') return false
  if (!AUTHOR_INFERENCE_MUTABLE_STAGES.has(run.stage)) return false
  const hasInferenceReceipt = Boolean(database.prepare(`
    SELECT 1 FROM import_run_receipts
    WHERE run_id = ? AND stage IN ('style', 'blueprints', 'global')
    LIMIT 1
  `).get(run.id))
  if (hasInferenceReceipt) return false
  if (hasImportEffectLedger(database)) {
    const hasInferenceLedger = Boolean(database.prepare(`
      SELECT 1 FROM import_effect_ledger
      WHERE run_id = ? AND stage IN ('style', 'blueprints', 'global')
      LIMIT 1
    `).get(run.id))
    if (hasInferenceLedger) return false
  }
  return true
}

export function reconcileAuthorRunModuleOptionsIfChanged(
  database: Database.Database,
  run: { id: string; purpose: ImportPurpose; stage: ImportRunStage; status: string; resumable: number; effect_namespace: string },
  desired: NormalizedAuthorOptions,
  assertMutable: () => void,
): boolean {
  const existing = readRunStageOptions(database, run.id, run.purpose)
  if (authorOptionsEqual(existing, desired)) return false
  if (!canMutateAuthorRunOptions(database, run)) {
    throw new Error('IMPORT_RUN_OPTIONS_LOCKED')
  }
  assertMutable()
  replaceAuthorModuleOptions(database, run.id, run.effect_namespace, desired)
  database.prepare("UPDATE import_runs SET updated_at = datetime('now') WHERE id = ?").run(run.id)
  return true
}

export function validateStrictReferenceOptions(
  rawOptions: unknown,
  existing?: ImportRunModuleOptions,
): NormalizedReferenceOptions {
  if (!isPlainRecord(rawOptions)) throw new Error('IMPORT_RUN_OPTIONS_INVALID')
  const keys = Object.keys(rawOptions)
  const definedKeys = keys.filter(key => rawOptions[key] !== undefined)
  if (definedKeys.length === 0) throw new Error('IMPORT_RUN_OPTIONS_INVALID')
  for (const key of keys) {
    if (!MODULE_OPTION_KEY_SET.has(key)) throw new Error('IMPORT_RUN_OPTIONS_INVALID')
    assertBooleanOrUndefined(rawOptions[key])
  }
  const candidate = rawOptions as ImportRunModuleOptions
  if (candidate.styleOnly !== true && candidate.referenceIsolated !== true) {
    throw new Error('IMPORT_RUN_OPTIONS_INVALID')
  }
  const normalized = assertValidReferenceOptions(candidate)
  if (existing) assertSafeReferenceOptionTransition(existing, normalized)
  return normalized
}

export type ReferenceModuleCapability =
  | 'knowledge'
  | 'style-fill'
  | 'style-isolated'
  | 'global-fill'
  | 'global-isolated'
  | 'blueprints-fill'
  | 'blueprints-isolated'

export function referenceModuleCapabilities(options: ImportRunModuleOptions): ReferenceModuleCapability[] {
  const normalized = normalizeReferenceOptions(options)
  if (normalized.styleOnly) return ['style-isolated']
  const capabilities: ReferenceModuleCapability[] = []
  if (!normalized.skipKnowledge) capabilities.push('knowledge')
  if (normalized.referenceIsolated) {
    if (!normalized.skipStyle) capabilities.push('style-isolated')
    if (!normalized.skipGlobal) capabilities.push('global-isolated')
    if (!normalized.skipBlueprints) capabilities.push('blueprints-isolated')
  } else {
    if (!normalized.skipStyle) capabilities.push('style-fill')
    if (!normalized.skipGlobal) capabilities.push('global-fill')
    if (!normalized.skipBlueprints) capabilities.push('blueprints-fill')
  }
  return capabilities
}

export interface CompletedChapterCoverageEntry {
  number: number
  title: string
  contentFingerprint: string
  contentSize: number
  coveredCapabilities: Set<ReferenceModuleCapability>
}

export function completedReferenceChapterCoverage(
  database: Database.Database,
  sourceIds: readonly string[],
): Map<string, CompletedChapterCoverageEntry> {
  const placeholders = sourceIds.map(() => '?').join(', ')
  const rows = database.prepare(`
    SELECT runs.id AS run_id, source_map.chapter_number, chapters.source_id, chapters.source_chapter_number,
           chapters.title, chapters.content_fingerprint, chapters.content_size
    FROM import_run_chapters AS chapters
    JOIN import_runs AS runs ON runs.id = chapters.run_id
    JOIN import_source_chapter_map AS source_map
      ON source_map.purpose = runs.purpose
      AND source_map.source_id = chapters.source_id
      AND source_map.source_chapter_number = chapters.source_chapter_number
    WHERE runs.purpose = 'reference' AND runs.status = 'completed'
      AND chapters.source_id IN (${placeholders})
    ORDER BY runs.completed_at ASC, runs.rowid ASC, chapters.chapter_number ASC
  `).all(...sourceIds) as Array<{
    run_id: string
    chapter_number: number
    source_id: string
    source_chapter_number: number
    title: string
    content_fingerprint: string
    content_size: number
  }>

  const runCapabilities = new Map<string, ReferenceModuleCapability[]>()
  const readStyleReceipt = database.prepare(`
    SELECT effect_receipt_json FROM import_run_receipts
    WHERE run_id = ? AND kind = 'project-writing-style' AND state = 'committed'
    LIMIT 1
  `)
  const coverageForRun = (runId: string): ReferenceModuleCapability[] => {
    const cached = runCapabilities.get(runId)
    if (cached) return cached
    const options = readRunStageOptions(database, runId, 'reference')
    let computed = referenceModuleCapabilities(options)
    if (options.styleOnly) {
      const styleReceipt = readStyleReceipt.get(runId) as { effect_receipt_json: string | null } | undefined
      if (styleReceipt?.effect_receipt_json) {
        try {
          const parsed = JSON.parse(styleReceipt.effect_receipt_json) as { mode?: unknown }
          if (parsed.mode === 'fill-empty') {
            computed = ['style-fill']
          }
        } catch {
          computed = ['style-isolated']
        }
      }
    }
    runCapabilities.set(runId, computed)
    return computed
  }

  const byKey = new Map<string, CompletedChapterCoverageEntry>()
  for (const row of rows) {
    const key = `${row.source_id}:${row.source_chapter_number}`
    const capabilities = coverageForRun(row.run_id)
    const existing = byKey.get(key)
    if (
      existing
      && existing.title === row.title
      && existing.contentFingerprint === row.content_fingerprint
      && existing.contentSize === row.content_size
    ) {
      for (const capability of capabilities) existing.coveredCapabilities.add(capability)
      continue
    }
    byKey.set(key, {
      number: row.chapter_number,
      title: row.title,
      contentFingerprint: row.content_fingerprint,
      contentSize: row.content_size,
      coveredCapabilities: new Set(capabilities),
    })
  }
  return byKey
}

export function assertReferenceIsolatedEffectSchema(
  kind: ImportRunEffectKind,
  payload: Record<string, unknown>,
  effectReceipt: Record<string, unknown>,
  helpers: {
    exactKeys: (value: Record<string, unknown>, expected: readonly string[]) => boolean
    canonicalEqual: (left: unknown, right: unknown) => boolean
  },
): void {
  if (kind === 'project-writing-style') {
    if (
      !helpers.exactKeys(effectReceipt, ['mode', 'writingStyle'])
      || typeof effectReceipt.writingStyle !== 'string'
      || !effectReceipt.writingStyle.trim()
      || effectReceipt.writingStyle !== String(payload.writingStyle).trim()
    ) throw new Error()
    return
  }
  if (kind === 'project-global-facts') {
    if (
      !helpers.exactKeys(effectReceipt, ['mode', 'core', 'characterEntries'])
      || !isPlainRecord(effectReceipt.core)
      || !Array.isArray(effectReceipt.characterEntries)
      || !helpers.canonicalEqual(effectReceipt.core, payload.core)
      || !helpers.canonicalEqual(effectReceipt.characterEntries, payload.characterEntries)
    ) throw new Error()
    return
  }
  if (kind === 'chapter-blueprint-range') {
    if (
      !helpers.exactKeys(effectReceipt, ['mode', 'startChapter', 'endChapter', 'blueprints'])
      || effectReceipt.startChapter !== payload.startChapter
      || effectReceipt.endChapter !== payload.endChapter
      || !Array.isArray(effectReceipt.blueprints)
      || effectReceipt.blueprints.length === 0
      || !helpers.canonicalEqual(effectReceipt.blueprints, payload.blueprints)
    ) throw new Error()
    return
  }
  throw new Error()
}

export interface ClassifiableReferenceChapter {
  number: number
  sourceId: string
  sourceChapterNumber: number
  title: string
  contentFingerprint: string
  contentSize: number
}

export function classifyReferenceChapters<T extends ClassifiableReferenceChapter>(
  database: Database.Database,
  sourceIds: readonly string[],
  chapters: readonly T[],
  requestedOptions: ImportRunModuleOptions,
): {
  conflictChapterNumbers: number[]
  duplicateChapterNumbers: number[]
  newChapters: T[]
} {
  const coverage = completedReferenceChapterCoverage(database, sourceIds)
  const required = referenceModuleCapabilities(requestedOptions)
  const conflictChapterNumbers: number[] = []
  const duplicateChapterNumbers: number[] = []
  const newChapters: T[] = []

  for (const chapter of chapters) {
    const previous = coverage.get(`${chapter.sourceId}:${chapter.sourceChapterNumber}`)
    if (previous !== undefined) {
      const sameContent = previous.title === chapter.title
        && previous.contentFingerprint === chapter.contentFingerprint
        && previous.contentSize === chapter.contentSize
      if (!sameContent) {
        conflictChapterNumbers.push(chapter.number)
        continue
      }
      if (required.every(capability => previous.coveredCapabilities.has(capability))) {
        duplicateChapterNumbers.push(chapter.number)
        continue
      }
    }
    newChapters.push(chapter)
  }

  return { conflictChapterNumbers, duplicateChapterNumbers, newChapters }
}

export function buildReferenceIsolatedReceipt(
  kind: ImportRunEffectKind,
  payloadJson: string,
): ReferenceIsolatedEffectReceipt {
  if (kind === 'project-global-facts') {
    const payload = JSON.parse(payloadJson) as ImportGlobalFactsRequest
    return {
      mode: 'reference-isolated',
      core: payload.core,
      characterEntries: payload.characterEntries,
    }
  }
  if (kind === 'project-writing-style') {
    const payload = JSON.parse(payloadJson) as { writingStyle?: unknown }
    if (typeof payload.writingStyle !== 'string' || !payload.writingStyle.trim()) {
      throw new Error('IMPORT_RUN_RECEIPT_PAYLOAD_INVALID')
    }
    return {
      mode: 'reference-isolated',
      writingStyle: payload.writingStyle.trim(),
    }
  }
  if (kind === 'chapter-blueprint-range') {
    const payload = JSON.parse(payloadJson) as BlueprintRangeCommitRequest
    return {
      mode: 'reference-isolated',
      startChapter: payload.startChapter,
      endChapter: payload.endChapter,
      blueprints: payload.blueprints,
    }
  }
  throw new Error('IMPORT_RUN_RECEIPT_KIND_UNSUPPORTED')
}

const IMPORT_PREPARATION_PREVIEW_LIMIT = 8

export function createPreparationInspection(
  inspectionId: string,
  purpose: ImportPurpose,
  sourceDisplay: readonly ImportSourceDisplayMetadata[],
  chapters: readonly { number: number; title: string; wordCount: number; contentSize: number; content: string }[],
  classification: Pick<
    ImportRunPreparationResult,
    'newChapterNumbers' | 'conflictChapterNumbers' | 'duplicateChapterNumbers'
  >,
  retainedChapterNumbers?: readonly number[],
): ImportRunPreparationInspection {
  const conflicts = new Set(classification.conflictChapterNumbers)
  const duplicates = new Set(classification.duplicateChapterNumbers)
  const fresh = new Set(classification.newChapterNumbers)
  const preview = chapters.slice(0, IMPORT_PREPARATION_PREVIEW_LIMIT).map(chapter => {
    let targetStatus: 'conflict' | 'duplicate' | 'new' = 'duplicate'
    if (conflicts.has(chapter.number)) targetStatus = 'conflict'
    else if (duplicates.has(chapter.number)) targetStatus = 'duplicate'
    else if (fresh.has(chapter.number)) targetStatus = 'new'
    return {
      number: chapter.number,
      title: chapter.title,
      wordCount: chapter.wordCount,
      targetStatus,
    }
  })
  let retainedChapters: readonly { number: number; title: string; wordCount: number; contentSize: number; content: string }[]
  if (retainedChapterNumbers !== undefined) {
    const retained = new Set(retainedChapterNumbers)
    retainedChapters = chapters.filter(chapter => retained.has(chapter.number))
  } else if (fresh.size > 0) {
    retainedChapters = chapters.filter(chapter => fresh.has(chapter.number))
  } else if (duplicates.size === 0 && conflicts.size === 0) {
    retainedChapters = chapters
  } else {
    retainedChapters = []
  }
  return {
    inspectionId,
    purpose,
    sourceCount: sourceDisplay.length,
    sourceDisplayNames: sourceDisplay.map(source => source.displayName),
    chapterCount: chapters.length,
    totalWords: chapters.reduce((sum, chapter) => sum + chapter.wordCount, 0),
    totalBytes: chapters.reduce((sum, chapter) => sum + chapter.contentSize, 0),
    preview,
    previewRemaining: Math.max(0, chapters.length - preview.length),
    ...(retainedChapters.length > 0 ? { styleSample: selectStyleSampleChaptersReport(retainedChapters).stats } : {}),
  }
}

export function reconcileRunModuleOptionsIfChanged(
  database: Database.Database,
  runId: string,
  purpose: ImportPurpose,
  effectNamespace: string,
  desired: NormalizedReferenceOptions,
  assertMutable: () => void,
): void {
  const existing = readRunStageOptions(database, runId, purpose)
  if (moduleOptionsEqual(existing, desired)) return
  assertSafeReferenceOptionTransition(existing, desired)
  assertMutable()
  replaceModuleOptions(database, runId, effectNamespace, desired)
}

export interface PreparedRunReclassificationResult {
  classification: 'new' | 'exact-duplicate' | 'conflict'
  newChapterNumbers: number[]
  conflictChapterNumbers: number[]
  duplicateChapterNumbers: number[]
}

export function loadClassifiableSourceChapters(
  database: Database.Database,
  runId: string,
  purpose: ImportPurpose,
): { sourceIds: string[]; chapters: ClassifiableReferenceChapter[] } {
  const sourceRows = database.prepare(`
    SELECT source_id FROM import_run_sources WHERE run_id = ? ORDER BY source_index
  `).all(runId) as Array<{ source_id: string }>
  const chapterRows = database.prepare(`
    SELECT chapters.source_id, chapters.source_chapter_number, source_map.chapter_number,
           chapters.title, chapters.content_fingerprint, chapters.content_size
    FROM import_run_source_chapters AS chapters
    JOIN import_run_sources AS sources
      ON sources.run_id = chapters.run_id AND sources.source_id = chapters.source_id
    LEFT JOIN import_source_chapter_map AS source_map
      ON source_map.purpose = ?
      AND source_map.source_id = chapters.source_id
      AND source_map.source_chapter_number = chapters.source_chapter_number
    WHERE chapters.run_id = ?
    ORDER BY sources.source_index, chapters.source_chapter_number
  `).all(purpose, runId) as Array<{
    source_id: string
    source_chapter_number: number
    chapter_number: number | null
    title: string
    content_fingerprint: string
    content_size: number
  }>

  return {
    sourceIds: sourceRows.map(row => row.source_id),
    chapters: chapterRows.map((row, index) => ({
      number: row.chapter_number ?? (index + 1),
      sourceId: row.source_id,
      sourceChapterNumber: row.source_chapter_number,
      title: row.title,
      contentFingerprint: row.content_fingerprint,
      contentSize: row.content_size,
    })),
  }
}

export function replacePreparedRunChaptersFromSource(
  database: Database.Database,
  targetRunId: string,
  sourceChaptersRunId: string,
  chapters: readonly ClassifiableReferenceChapter[],
): void {
  database.prepare('DELETE FROM import_run_chapters WHERE run_id = ?').run(targetRunId)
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
    insertChapter.run(targetRunId, chapter.number, sourceChaptersRunId, chapter.sourceId, chapter.sourceChapterNumber)
  }
  database.prepare(`
    UPDATE import_runs
    SET total_chapters = ?, total_content_size = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(
    chapters.length,
    chapters.reduce((sum, chapter) => sum + chapter.contentSize, 0),
    targetRunId,
  )
}

export function reclassifyPreparedRunChapters(
  database: Database.Database,
  runId: string,
  purpose: ImportPurpose,
  effectNamespace: string,
  normalized: NormalizedReferenceOptions,
): PreparedRunReclassificationResult {
  const { sourceIds, chapters: mappedChapters } = loadClassifiableSourceChapters(database, runId, purpose)
  if (sourceIds.length === 0 || mappedChapters.length === 0) {
    replaceModuleOptions(database, runId, effectNamespace, normalized)
    database.prepare("UPDATE import_runs SET updated_at = datetime('now') WHERE id = ?").run(runId)
    return {
      classification: 'new',
      newChapterNumbers: [],
      conflictChapterNumbers: [],
      duplicateChapterNumbers: [],
    }
  }

  const { conflictChapterNumbers, duplicateChapterNumbers, newChapters } = classifyReferenceChapters(
    database,
    sourceIds,
    mappedChapters,
    normalized,
  )
  if (conflictChapterNumbers.length > 0) {
    return {
      classification: 'conflict',
      newChapterNumbers: newChapters.map(chapter => chapter.number),
      conflictChapterNumbers,
      duplicateChapterNumbers,
    }
  }
  if (newChapters.length === 0) {
    return {
      classification: 'exact-duplicate',
      newChapterNumbers: [],
      conflictChapterNumbers: [],
      duplicateChapterNumbers,
    }
  }
  replaceModuleOptions(database, runId, effectNamespace, normalized)
  replacePreparedRunChaptersFromSource(database, runId, runId, newChapters)
  return {
    classification: 'new',
    newChapterNumbers: newChapters.map(chapter => chapter.number),
    conflictChapterNumbers: [],
    duplicateChapterNumbers,
  }
}

export function reconcilePreparedResumableRun<T extends ClassifiableReferenceChapter>(
  database: Database.Database,
  params: {
    resumableId: string
    resumablePurpose: ImportPurpose
    resumableNamespace: string
    provisionalRunId: string
    sourceIds: readonly string[]
    chapters: readonly T[]
    requestedOptions: ImportRunModuleOptions
  },
): PreparedRunReclassificationResult | null {
  const existing = readRunStageOptions(database, params.resumableId, params.resumablePurpose)
  if (moduleOptionsEqual(existing, params.requestedOptions)) return null
  const normalized = normalizeReferenceOptions(params.requestedOptions)
  assertSafeReferenceOptionTransition(existing, normalized)
  const { conflictChapterNumbers, duplicateChapterNumbers, newChapters } = classifyReferenceChapters(
    database,
    params.sourceIds,
    params.chapters,
    normalized,
  )
  if (conflictChapterNumbers.length > 0) {
    return {
      classification: 'conflict',
      newChapterNumbers: newChapters.map(chapter => chapter.number),
      conflictChapterNumbers,
      duplicateChapterNumbers,
    }
  }
  if (newChapters.length === 0) {
    return {
      classification: 'exact-duplicate',
      newChapterNumbers: [],
      conflictChapterNumbers: [],
      duplicateChapterNumbers,
    }
  }
  replaceModuleOptions(database, params.resumableId, params.resumableNamespace, normalized)
  replacePreparedRunChaptersFromSource(database, params.resumableId, params.provisionalRunId, newChapters)
  return {
    classification: 'new',
    newChapterNumbers: newChapters.map(chapter => chapter.number),
    conflictChapterNumbers: [],
    duplicateChapterNumbers,
  }
}

export function reconfigurePreparedRunInDb<TRun>(
  database: Database.Database,
  run: { id: string; purpose: ImportPurpose; stage: ImportRunStage; status: string; resumable: number; effect_namespace: string } | undefined,
  options: ImportRunModuleOptions,
  getSnapshot: (runId: string) => TRun | null,
): { run?: TRun; preparation?: ImportRunPreparationResult } {
  if (!run) throw new Error('IMPORT_RUN_NOT_FOUND')
  if (run.purpose === 'author-manuscript') {
    const normalized = validateStrictAuthorOptions(options)
    reconcileAuthorRunModuleOptionsIfChanged(database, run, normalized, () => undefined)
    return { run: getSnapshot(run.id)! }
  }
  if (run.purpose !== 'reference' || run.stage !== 'prepared' || run.status !== 'ready' || run.resumable !== 1) {
    throw new Error('IMPORT_RUN_OPTIONS_LOCKED')
  }
  const existing = readRunStageOptions(database, run.id, run.purpose)
  const normalized = validateStrictReferenceOptions(options, existing)
  if (moduleOptionsEqual(existing, normalized)) return { run: getSnapshot(run.id)! }
  const reclassified = reclassifyPreparedRunChapters(database, run.id, run.purpose, run.effect_namespace, normalized)
  if (reclassified.classification === 'new') return { run: getSnapshot(run.id)! }
  if (reclassified.classification === 'exact-duplicate') {
    database.prepare('DELETE FROM import_runs WHERE id = ?').run(run.id)
  }
  return {
    preparation: {
      classification: reclassified.classification,
      run: undefined,
      newChapterNumbers: reclassified.newChapterNumbers,
      conflictChapterNumbers: reclassified.conflictChapterNumbers,
      duplicateChapterNumbers: reclassified.duplicateChapterNumbers,
    },
  }
}
