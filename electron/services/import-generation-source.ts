import type Database from 'better-sqlite3'
import { textHash } from '../repositories/generation-run-repository'
import { countDraftUnits } from '../../src/shared/draft-units'
import { selectStyleSampleChapters } from '../../src/shared/style-sample-selection'
import {
  createImportRunChapterBatchCheckpointId,
  isReferenceIsolatedGlobalFactsReceipt,
  parseImportRunChapterBatchCheckpointId,
  type ImportPurpose,
} from '../../src/shared/import-run'
import {
  buildManuscriptCastIndex,
  type ManuscriptCastIndex,
  type ManuscriptCastIndexBlueprint,
  type ManuscriptCastIndexChapterNote,
} from '../../src/shared/import-cast-index'
import {
  IMPORT_PRIOR_BLUEPRINT_WINDOW,
  toPriorImportBlueprintSummary,
  type ImportGenerationContext,
  type ImportGenerationSlot,
  type PriorImportBlueprintSummary,
} from '../../src/shared/import-generation'
import { BlueprintRepository, type BlueprintData, type BlueprintRelationshipHint } from '../repositories/blueprint-repository'
import { ProjectCoreRepository, type ProjectCoreData } from '../repositories/project-core-repository'
import { SummaryRepository } from '../repositories/summary-repository'
import { listPendingFinalizedProposalNamesByChapter } from './character-proposal-service'
import { inNonceChain, type GenerationClick } from '../repositories/generation-run-index'

export const IMPORT_STAGE_OPERATION = { global: 'import-global-facts', style: 'analyze-writing-style', blueprints: 'import-blueprints' } as const
export function importSlotClick(slot: ImportGenerationSlot): (click: GenerationClick) => boolean {
  const operation = IMPORT_STAGE_OPERATION[slot.stage], inChain = inNonceChain(`import:${importGenerationSlotKey(slot)}`)
  return click => click.operation === operation && inChain(click)
}

export function validateImportGenerationSlot(slot: ImportGenerationSlot): void {
  if (!slot || typeof slot !== 'object' || Array.isArray(slot) || Object.keys(slot).some(key => !['runId', 'stage', 'batchId'].includes(key))
    || typeof slot.runId !== 'string' || !slot.runId.trim() || slot.runId.length > 256
    || !['global', 'style', 'blueprints'].includes(slot.stage) || typeof slot.batchId !== 'string' || slot.batchId.length > 256
    || (slot.stage === 'blueprints' ? !parseImportRunChapterBatchCheckpointId(slot.batchId) : slot.batchId !== 'done'))
    throw new Error('GENERATION_IMPORT_SLOT_INVALID')
}
export function importGenerationSlotKey(slot: ImportGenerationSlot): string {
  validateImportGenerationSlot(slot)
  return textHash(JSON.stringify([slot.runId, slot.stage, slot.batchId]))
}

interface ImportRunChapterRow {
  chapter_number: number
  title: string
  content_snapshot: string
  content_fingerprint: string
}

function relationExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name=?").get(name))
}

function collectRunChainIds(db: Database.Database, startRunId: string): string[] {
  const chain: string[] = []
  const visited = new Set<string>()
  let currentId: string | null = startRunId
  const readBase = db.prepare('SELECT base_run_id FROM import_runs WHERE id=?')
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId)
    chain.push(currentId)
    const row = readBase.get(currentId) as { base_run_id: string | null } | undefined
    currentId = row?.base_run_id ?? null
  }
  return chain
}

function loadManifestChapterRows(db: Database.Database, runChainIds: readonly string[]): ImportRunChapterRow[] {
  const byChapter = new Map<number, ImportRunChapterRow>()
  const readChapters = db.prepare(
    'SELECT chapter_number,title,content_snapshot,content_fingerprint FROM import_run_chapters WHERE run_id=? ORDER BY chapter_number',
  )
  for (const runId of runChainIds) {
    const rows = readChapters.all(runId) as ImportRunChapterRow[]
    for (const row of rows) {
      if (!byChapter.has(row.chapter_number)) byChapter.set(row.chapter_number, row)
    }
  }
  return [...byChapter.values()].sort((left, right) => left.chapter_number - right.chapter_number)
}

function readStructuredHints(value: unknown): BlueprintRelationshipHint[] {
  if (!Array.isArray(value)) return []
  const list: BlueprintRelationshipHint[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const from = 'from' in entry ? entry.from : undefined
    const to = 'to' in entry ? entry.to : undefined
    const relation = 'relation' in entry ? entry.relation : undefined
    if (typeof from === 'string' && typeof to === 'string' && typeof relation === 'string') {
      list.push({ from, to, relation })
    }
  }
  return list
}

function forEachCommittedReceiptBlueprint(
  db: Database.Database,
  runChainIds: readonly string[],
  visitor: (candidate: Partial<BlueprintData>) => boolean | void,
): void {
  if (runChainIds.length === 0 || !relationExists(db, 'import_run_receipts')) return
  const readReceipts = db.prepare(
    "SELECT effect_receipt_json FROM import_run_receipts WHERE run_id = ? AND stage='blueprints' AND state='committed' ORDER BY rowid DESC",
  )
  for (const runId of runChainIds) {
    for (const row of readReceipts.iterate(runId) as IterableIterator<{ effect_receipt_json: string | null }>) {
      if (!row.effect_receipt_json) continue
      let parsed: { mode?: unknown; characterSyncInput?: unknown; blueprints?: unknown }
      try {
        parsed = JSON.parse(row.effect_receipt_json) as { mode?: unknown; characterSyncInput?: unknown; blueprints?: unknown }
      } catch {
        continue
      }
      const items = parsed?.mode === 'reference-isolated' ? parsed.blueprints : parsed?.characterSyncInput
      if (!Array.isArray(items)) continue
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        if (visitor(item as Partial<BlueprintData>) === false) return
      }
    }
  }
}

function committedBlueprintSnapshotsForRunChain(
  db: Database.Database,
  runChainIds: readonly string[],
  chapterByNumber: ReadonlyMap<number, ImportRunChapterRow>,
): ManuscriptCastIndexBlueprint[] {
  const byChapter = new Map<number, ManuscriptCastIndexBlueprint>()
  forEachCommittedReceiptBlueprint(db, runChainIds, candidate => {
    const chapterNumber = candidate.chapterNumber
    if (
      typeof chapterNumber !== 'number'
      || candidate.retainedByFillEmpty !== undefined
      || !chapterByNumber.has(chapterNumber)
      || byChapter.has(chapterNumber)
      || typeof candidate.title !== 'string'
      || typeof candidate.keyEvents !== 'string'
      || !Array.isArray(candidate.characters)
      || !candidate.characters.every(name => typeof name === 'string')
    ) return
    const hints = readStructuredHints(candidate.relationshipHints)
    byChapter.set(chapterNumber, {
      chapterNumber,
      title: candidate.title,
      keyEvents: candidate.keyEvents,
      characters: candidate.characters,
      ...(hints.length > 0 ? { relationshipHints: hints } : {}),
    })
  })
  return [...byChapter.values()].sort((left, right) => left.chapterNumber - right.chapterNumber)
}

interface PriorBlueprintRow {
  chapter_number: number
  title: string
  key_events: string | null
  purpose: string | null
  end_state: string | null
}

function collectReceiptPriorBlueprints(
  db: Database.Database,
  runChainIds: readonly string[],
  startChapter: number,
  byChapter: Map<number, PriorImportBlueprintSummary>,
  authoritativeChapters: ReadonlySet<number>,
  initialTightWindowCount: number,
  minCandidateChapter: number,
): void {
  const windowStart = Math.max(1, startChapter - IMPORT_PRIOR_BLUEPRINT_WINDOW)
  const expectedWindowCount = startChapter - windowStart
  if (initialTightWindowCount >= expectedWindowCount || minCandidateChapter >= startChapter) return
  let tightWindowCount = initialTightWindowCount
  const seenChapters = new Set<number>(authoritativeChapters)
  forEachCommittedReceiptBlueprint(db, runChainIds, candidate => {
    const chapterNumber = candidate.chapterNumber
    if (
      typeof chapterNumber !== 'number'
      || !Number.isSafeInteger(chapterNumber)
      || chapterNumber < minCandidateChapter
      || chapterNumber >= startChapter
      || candidate.retainedByFillEmpty !== undefined
      || seenChapters.has(chapterNumber)
    ) return
    seenChapters.add(chapterNumber)
    const summary = toPriorImportBlueprintSummary(candidate)
    if (!summary) return
    byChapter.set(chapterNumber, summary)
    if (chapterNumber >= windowStart) {
      tightWindowCount += 1
      if (tightWindowCount >= expectedWindowCount) return false
    }
  })
}

function capturePriorBlueprints(
  db: Database.Database,
  purpose: ImportPurpose,
  referenceIsolated: boolean,
  runChainIds: readonly string[],
  startChapter: number,
): PriorImportBlueprintSummary[] | undefined {
  if (startChapter <= 1) return undefined
  const windowStart = Math.max(1, startChapter - IMPORT_PRIOR_BLUEPRINT_WINDOW)
  const byChapter = new Map<number, PriorImportBlueprintSummary>()
  const authoritativeChapters = new Set<number>()
  let tightWindowCount = 0
  let minCandidateChapter = 1
  if (!referenceIsolated && purpose !== 'reference' && relationExists(db, 'blueprints')) {
    const readBookPrior = db.prepare(
      'SELECT chapter_number, title, key_events, purpose, end_state FROM blueprints WHERE chapter_number < ? ORDER BY chapter_number DESC',
    )
    let lowestScannedChapter = startChapter
    for (const row of readBookPrior.iterate(startChapter) as IterableIterator<PriorBlueprintRow>) {
      if (row.chapter_number < 1) break
      lowestScannedChapter = row.chapter_number
      authoritativeChapters.add(row.chapter_number)
      const summary = toPriorImportBlueprintSummary({
        chapterNumber: row.chapter_number,
        title: row.title,
        keyEvents: row.key_events ?? '',
        purpose: row.purpose ?? '',
        endState: row.end_state ?? '',
      })
      if (!summary) continue
      byChapter.set(summary.chapterNumber, summary)
      if (summary.chapterNumber >= windowStart) {
        tightWindowCount += 1
      }
      if (byChapter.size >= IMPORT_PRIOR_BLUEPRINT_WINDOW) break
    }
    if (byChapter.size >= IMPORT_PRIOR_BLUEPRINT_WINDOW) {
      const hasUnscannedGapAboveLowest = authoritativeChapters.size < startChapter - lowestScannedChapter
      minCandidateChapter = hasUnscannedGapAboveLowest ? lowestScannedChapter + 1 : startChapter
    }
  }
  collectReceiptPriorBlueprints(
    db,
    runChainIds,
    startChapter,
    byChapter,
    authoritativeChapters,
    tightWindowCount,
    minCandidateChapter,
  )
  const windowed = [...byChapter.values()]
    .sort((left, right) => left.chapterNumber - right.chapterNumber)
    .slice(-IMPORT_PRIOR_BLUEPRINT_WINDOW)
  return windowed.length > 0 ? windowed : undefined
}

function collectCastBlueprints(
  db: Database.Database,
  purpose: ImportPurpose,
  runChainIds: readonly string[],
  chapterByNumber: ReadonlyMap<number, ImportRunChapterRow>,
): ManuscriptCastIndexBlueprint[] {
  if (purpose === 'reference') {
    return committedBlueprintSnapshotsForRunChain(db, runChainIds, chapterByNumber)
  }
  if (!relationExists(db, 'blueprints')) return []
  const scoped = BlueprintRepository.getAll(db).filter(blueprint => chapterByNumber.has(blueprint.chapterNumber))
  if (scoped.length === 0) return []
  const committedHints = relationExists(db, 'blueprint_commit_operations')
    ? BlueprintRepository.committedStructuredRelationshipHints(scoped, db)
    : {}
  return scoped.map(blueprint => {
    const hints = committedHints[blueprint.chapterNumber]
    return {
      chapterNumber: blueprint.chapterNumber,
      title: blueprint.title,
      keyEvents: blueprint.keyEvents,
      characters: blueprint.characters,
      ...(hints?.length ? { relationshipHints: hints } : {}),
    }
  })
}

function collectAuthorChapterNotes(
  db: Database.Database,
  chapterNumbers: ReadonlySet<number>,
): ManuscriptCastIndexChapterNote[] {
  const { authoritativeByFinalizationId, notesByChapter } = SummaryRepository.readAuthoritativeChapterNotes(db, chapterNumbers)
  const unresolvedByChapter = listPendingFinalizedProposalNamesByChapter(db, authoritativeByFinalizationId, chapterNumbers)
  const allChapters = [...new Set([...notesByChapter.keys(), ...unresolvedByChapter.keys()])].sort((left, right) => left - right)
  return allChapters.map(chapterNumber => {
    const unresolved = unresolvedByChapter.get(chapterNumber)
    return {
      chapterNumber,
      chapterNotes: notesByChapter.get(chapterNumber) ?? '',
      ...(unresolved?.size ? { unresolvedNames: [...unresolved].sort() } : {}),
    }
  })
}

function captureGlobalCastIndex(
  db: Database.Database,
  purpose: ImportPurpose,
  runChainIds: readonly string[],
  manifestRows: readonly ImportRunChapterRow[],
): ManuscriptCastIndex | undefined {
  if (!manifestRows.length) return undefined
  const chapterByNumber = new Map(manifestRows.map(row => [row.chapter_number, row]))
  const chapterNumbers = new Set(chapterByNumber.keys())
  const blueprints = collectCastBlueprints(db, purpose, runChainIds, chapterByNumber)
  const chapterNotes = purpose === 'author-manuscript' ? collectAuthorChapterNotes(db, chapterNumbers) : []
  if (blueprints.length === 0 && chapterNotes.length === 0) return undefined
  const index = buildManuscriptCastIndex({
    blueprints,
    chapterNotes,
    chapters: manifestRows.map(row => ({ number: row.chapter_number, title: row.title, content: row.content_snapshot })),
  })
  return index.candidates.length > 0 || index.chapterSummaries.length > 0 ? index : undefined
}

function isolatedReferenceCoreForRunChain(
  db: Database.Database,
  runChainIds: readonly string[],
  authorCore: ProjectCoreData,
): ProjectCoreData {
  const neutral: ProjectCoreData = {
    projectName: '',
    genre: '',
    subGenre: '',
    targetAudience: '',
    totalChapters: 0,
    wordsPerChapter: 0,
    writingLanguage: authorCore.writingLanguage,
    creativeStrategy: authorCore.creativeStrategy,
    narrativeThreadDormantChapterThreshold: authorCore.narrativeThreadDormantChapterThreshold,
    plotStructure: 'freeform',
    narrativePov: 'third_limited',
    writingStyle: '',
    referenceWorks: '',
    globalGuidance: '',
    goldenFinger: '',
    coreOutline: '',
    worldSetting: '',
    protagonistProfile: '',
    premise: '',
    worldbuilding: '',
    charactersArch: '',
    synopsis: '',
    characterStates: '',
  }
  if (runChainIds.length === 0 || !relationExists(db, 'import_run_receipts')) return neutral
  const readGlobal = db.prepare(
    "SELECT effect_receipt_json FROM import_run_receipts WHERE run_id = ? AND stage = 'global' AND state = 'committed' ORDER BY rowid DESC LIMIT 1",
  )
  for (const runId of runChainIds) {
    const row = readGlobal.get(runId) as { effect_receipt_json: string | null } | undefined
    if (!row?.effect_receipt_json) continue
    try {
      const parsed: unknown = JSON.parse(row.effect_receipt_json)
      if (!isReferenceIsolatedGlobalFactsReceipt(parsed)) continue
      return {
        ...neutral,
        genre: parsed.core.genre,
        subGenre: parsed.core.subGenre,
        targetAudience: parsed.core.targetAudience,
        totalChapters: parsed.core.totalChapters,
        wordsPerChapter: parsed.core.wordsPerChapter,
        plotStructure: parsed.core.plotStructure,
        narrativePov: parsed.core.narrativePov,
        goldenFinger: parsed.core.goldenFinger,
        globalGuidance: parsed.core.globalGuidance,
        coreOutline: parsed.core.coreOutline,
        worldSetting: parsed.core.worldSetting,
        protagonistProfile: parsed.core.protagonistProfile,
        premise: parsed.core.premise,
        worldbuilding: parsed.core.worldbuilding,
        synopsis: parsed.core.synopsis,
      }
    } catch {
      continue
    }
  }
  return neutral
}

export function captureImportGenerationContext(db: Database.Database, slot: ImportGenerationSlot): ImportGenerationContext {
  validateImportGenerationSlot(slot)
  const run = db.prepare('SELECT purpose,manifest_fingerprint,manifest_chapter_count,manifest_word_count FROM import_runs WHERE id=?').get(slot.runId) as {
    purpose: ImportPurpose; manifest_fingerprint: string; manifest_chapter_count: number; manifest_word_count: number
  } | undefined
  if (!run || !/^[a-f0-9]{64}$/.test(run.manifest_fingerprint)) throw new Error('GENERATION_IMPORT_MANIFEST_REQUIRED')
  const referenceIsolated = run.purpose === 'reference'
    && relationExists(db, 'import_effect_ledger')
    && Boolean(db.prepare("SELECT 1 FROM import_effect_ledger WHERE run_id=? AND stage='prepared' AND batch_id='reference-isolated'").get(slot.runId))
  const range = slot.stage === 'blueprints' ? parseImportRunChapterBatchCheckpointId(slot.batchId) : null
  const rows = db.prepare('SELECT chapter_number,title,content_snapshot,content_fingerprint FROM import_run_chapters WHERE run_id=? ORDER BY chapter_number').all(slot.runId) as ImportRunChapterRow[]
  let selected: ImportRunChapterRow[]
  let quantileRows: ImportRunChapterRow[] | undefined
  if (range) {
    selected = rows.filter(row => row.chapter_number >= range.startChapter && row.chapter_number <= range.endChapter)
  } else if (slot.stage === 'global') {
    selected = rows.filter((_, index) => index === 0 || index === rows.length - 1)
    if (run.purpose === 'reference') {
      quantileRows = selectStyleSampleChapters(
        rows.map(row => ({ number: row.chapter_number, title: row.title, content: row.content_snapshot, row })),
        5,
      ).map(entry => entry.row)
    }
  } else {
    selected = selectStyleSampleChapters(
      rows.map(row => ({ number: row.chapter_number, title: row.title, content: row.content_snapshot, row })),
      5,
    ).map(entry => entry.row)
  }
  const verifyRows = [...selected, ...(quantileRows ?? [])]
  if (!selected.length || verifyRows.some(row => textHash(row.content_snapshot) !== row.content_fingerprint)) throw new Error('GENERATION_IMPORT_CONTENT_CHANGED')
  const toChapter = (row: ImportRunChapterRow) => ({
    number: row.chapter_number,
    title: row.title,
    content: row.content_snapshot,
    contentFingerprint: row.content_fingerprint,
    wordCount: countDraftUnits(row.content_snapshot),
  })
  const chapters = selected.map(toChapter)
  const quantileChapters = quantileRows?.map(toChapter)
  if (range && createImportRunChapterBatchCheckpointId(chapters) !== slot.batchId) throw new Error('GENERATION_IMPORT_CHECKPOINT_CHANGED')
  const authorCore = ProjectCoreRepository.get(db)
  const runChainIds = collectRunChainIds(db, slot.runId)
  let castIndex: ManuscriptCastIndex | undefined
  if (slot.stage === 'global') {
    const manifestRows = loadManifestChapterRows(db, runChainIds)
    if (manifestRows.some(row => textHash(row.content_snapshot) !== row.content_fingerprint)) {
      throw new Error('GENERATION_IMPORT_CONTENT_CHANGED')
    }
    castIndex = captureGlobalCastIndex(db, run.purpose, runChainIds, manifestRows)
  }
  const priorBlueprints = slot.stage === 'blueprints' && range
    ? capturePriorBlueprints(db, run.purpose, referenceIsolated, runChainIds, range.startChapter)
    : undefined
  if (!authorCore || Buffer.byteLength(JSON.stringify({
    chapters,
    ...(quantileChapters ? { quantileChapters } : {}),
    ...(castIndex ? { castIndex } : {}),
    ...(priorBlueprints ? { priorBlueprints } : {}),
  }), 'utf8') > 8 * 1024 * 1024) {
    throw new Error('GENERATION_IMPORT_CONTEXT_LIMIT')
  }
  const core = referenceIsolated && (slot.stage === 'blueprints' || slot.stage === 'global')
    ? isolatedReferenceCoreForRunChain(db, runChainIds, authorCore)
    : authorCore
  return {
    slot: { ...slot },
    manifestFingerprint: run.manifest_fingerprint,
    totalChapters: run.manifest_chapter_count,
    totalWords: run.manifest_word_count,
    chapters,
    ...(quantileChapters ? { quantileChapters } : {}),
    ...(referenceIsolated ? { referenceIsolated: true } : {}),
    core,
    prompts: {},
    ...(castIndex ? { castIndex } : {}),
    ...(priorBlueprints ? { priorBlueprints } : {}),
  }
}
