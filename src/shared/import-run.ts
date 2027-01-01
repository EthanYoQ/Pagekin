import type { Failure, WireFailure } from './failure'
import type { StyleSampleSelectionStats } from './style-sample-selection'
export type ImportRunLocale = 'zh-CN' | 'en-US'
export type ImportPurpose = 'reference' | 'author-manuscript'
export type ImportCoreWriteMode = 'replace' | 'fill-empty'
export const AUTHOR_IMPORT_PREVIEW_STALE = 'AUTHOR_IMPORT_PREVIEW_STALE' as const

export class AuthorImportPreviewStaleError extends Error {
  readonly code = AUTHOR_IMPORT_PREVIEW_STALE

  constructor(message = 'Author manuscript authority changed after preview confirmation') {
    super(message)
    this.name = 'AuthorImportPreviewStaleError'
  }
}

export type ImportRunStage =
  | 'parsing'
  | 'prepared'
  | 'knowledge'
  | 'global'
  | 'style'
  | 'blueprints'
  | 'author-commit'
  | 'author-publish'
  | 'author-postprocess'
  | 'refresh'
  | 'completed'

export type ImportRunStatus = 'ready' | 'running' | 'failed' | 'cancelled' | 'completed'

export const IMPORT_RUN_MODULE_OPTION_KEYS = [
  'styleOnly',
  'referenceIsolated',
  'skipKnowledge',
  'skipStyle',
  'skipGlobal',
  'skipBlueprints',
] as const

export type ImportRunModuleOptionKey = typeof IMPORT_RUN_MODULE_OPTION_KEYS[number]

export interface ImportRunModuleOptions {
  authorInference?: boolean
  styleOnly?: boolean
  referenceIsolated?: boolean
  skipKnowledge?: boolean
  skipStyle?: boolean
  skipGlobal?: boolean
  skipBlueprints?: boolean
}

export interface ReferenceIsolatedStyleReceipt {
  mode: 'reference-isolated'
  writingStyle: string
}

export interface ReferenceIsolatedBlueprintItem {
  chapterNumber: number
  title: string
  summary?: string
  keyEvents: string
  characters: string[]
  relationshipHints?: unknown
  wordCountTarget?: number
  userGuidance?: string
  notes?: string
  notesUpdatedAt?: string
}

export interface ReferenceIsolatedBlueprintReceipt {
  mode: 'reference-isolated'
  startChapter: number
  endChapter: number
  blueprints: ReferenceIsolatedBlueprintItem[]
}

export type ReferenceIsolatedEffectReceipt =
  | ReferenceIsolatedStyleReceipt
  | import('./import-global-facts').ReferenceIsolatedGlobalFactsReceipt
  | ReferenceIsolatedBlueprintReceipt

export function isReferenceIsolatedEffectReceipt(value: unknown): value is ReferenceIsolatedEffectReceipt {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && (value as { mode?: unknown }).mode === 'reference-isolated'
}

export function isReferenceIsolatedStyleReceipt(value: unknown): value is ReferenceIsolatedStyleReceipt {
  return isReferenceIsolatedEffectReceipt(value)
    && 'writingStyle' in value
    && typeof value.writingStyle === 'string'
}

export function isReferenceIsolatedGlobalFactsReceipt(
  value: unknown,
): value is import('./import-global-facts').ReferenceIsolatedGlobalFactsReceipt {
  return isReferenceIsolatedEffectReceipt(value)
    && 'core' in value
    && typeof value.core === 'object'
    && value.core !== null
    && 'characterEntries' in value
    && Array.isArray(value.characterEntries)
}

export function isReferenceIsolatedBlueprintReceipt(value: unknown): value is ReferenceIsolatedBlueprintReceipt {
  return isReferenceIsolatedEffectReceipt(value)
    && 'startChapter' in value
    && typeof value.startChapter === 'number'
    && 'endChapter' in value
    && typeof value.endChapter === 'number'
    && 'blueprints' in value
    && Array.isArray(value.blueprints)
}

export function hasActiveReferenceModule(options: ImportRunModuleOptions): boolean {
  if (options.styleOnly) return true
  return !(options.skipKnowledge && options.skipStyle && options.skipGlobal && options.skipBlueprints)
}

export function inferenceStagesFor(options: {
  blueprintsBeforeGlobal?: boolean
} & Pick<ImportRunModuleOptions, 'skipStyle' | 'skipGlobal' | 'skipBlueprints'>): ImportRunStage[] {
  const stages: ImportRunStage[] = []
  if (options.blueprintsBeforeGlobal) {
    if (!options.skipStyle) stages.push('style')
    if (!options.skipBlueprints) stages.push('blueprints')
    if (!options.skipGlobal) stages.push('global')
  } else {
    if (!options.skipGlobal) stages.push('global')
    if (!options.skipStyle) stages.push('style')
    if (!options.skipBlueprints) stages.push('blueprints')
  }
  return stages
}

export function importStagesFor(run: {
  purpose: ImportPurpose
  authorInference?: boolean
  blueprintsBeforeGlobal?: boolean
} & ImportRunModuleOptions): readonly ImportRunStage[] {
  if (run.purpose === 'reference') {
    if (run.styleOnly) return ['style', 'refresh', 'completed']
    const stages: ImportRunStage[] = []
    if (!run.skipKnowledge) stages.push('knowledge')
    stages.push(...inferenceStagesFor(run))
    stages.push('refresh', 'completed')
    return stages
  }
  const stages: ImportRunStage[] = ['author-commit', 'author-publish', 'author-postprocess']
  if (run.authorInference) {
    stages.push(...inferenceStagesFor(run))
  }
  stages.push('refresh', 'completed')
  return stages
}

export type ImportRunDirectCheckpointStage =
  | 'knowledge'
  | 'author-publish'
  | 'author-postprocess'
  | 'refresh'
export type ImportRunEffectKind =
  | 'project-global-facts'
  | 'project-writing-style'
  | 'chapter-blueprint-range'
  | 'author-finalized-batch'

export type ImportRunEffectReceiptState = 'prepared' | 'committed'
export const IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION = 1 as const
export const IMPORT_RUN_KNOWLEDGE_BATCH_SIZE = 10
export const IMPORT_RUN_BLUEPRINT_BATCH_SIZE = 3
export const IMPORT_RUN_LEGACY_BLUEPRINT_BATCH_SIZE = 5

export function importBlueprintModelCapKey(modelId: string, modelRevision: string): string {
  return `${modelId}:${modelRevision}`
}

export function isImportRunDirectCheckpointStage(stage: unknown): stage is ImportRunDirectCheckpointStage {
  return stage === 'knowledge'
    || stage === 'author-publish'
    || stage === 'author-postprocess'
    || stage === 'refresh'
}

export interface ImportRunExecutionAuthority {
  owner: string
  epoch: number
}

export interface ImportRunExecutionLease extends ImportRunExecutionAuthority {
  expiresAt: number
}

export interface ImportRunStartResult {
  run: ImportRunSnapshot
  execution: ImportRunExecutionLease
}

export interface ImportRunEffectReceipt {
  schemaVersion: typeof IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION
  runId: string
  effectNamespace: string
  effectKey: string
  stage: ImportRunStage
  batchId: string
  kind: ImportRunEffectKind
  payloadHash: string
  state: ImportRunEffectReceiptState
  payload: unknown
  effectReceipt?: unknown
  createdAt: string
  updatedAt: string
}

export interface ImportRunChapterBatchCheckpoint {
  startChapter: number
  endChapter: number
  contentFingerprintPrefixes: string[]
}

const IMPORT_RUN_CONTENT_FINGERPRINT = /^[a-f0-9]{64}$/u
const IMPORT_RUN_CHAPTER_BATCH_CHECKPOINT = /^([1-9]\d*)-([1-9]\d*)-([a-f0-9]{8}(?:\.[a-f0-9]{8})*)$/u

// i18n-exempt: 内部不变量与收据完整性校验：只有代码缺陷或作品库被外部改坏才会触发
export function createImportRunChapterBatchCheckpointId(
  chapters: readonly Pick<ImportRunChapterInput, 'number' | 'contentFingerprint'>[],
): string {
  if (chapters.length === 0) throw new Error('导入章节批次不能为空')
  for (const [index, chapter] of chapters.entries()) {
    if (!Number.isSafeInteger(chapter.number) || chapter.number < 1) throw new Error('导入章节批次章号无效')
    if (!IMPORT_RUN_CONTENT_FINGERPRINT.test(chapter.contentFingerprint)) throw new Error('导入章节批次内容指纹无效')
    if (index > 0 && chapter.number !== chapters[index - 1]!.number + 1) {
      throw new Error('导入章节批次必须连续')
    }
  }
  return `${chapters[0]!.number}-${chapters.at(-1)!.number}-${chapters
    .map(chapter => chapter.contentFingerprint.slice(0, 8))
    .join('.')}`
}

export function parseImportRunChapterBatchCheckpointId(
  checkpointId: string,
): ImportRunChapterBatchCheckpoint | null {
  const match = IMPORT_RUN_CHAPTER_BATCH_CHECKPOINT.exec(checkpointId)
  if (!match) return null
  const startChapter = Number(match[1])
  const endChapter = Number(match[2])
  const contentFingerprintPrefixes = match[3]!.split('.')
  if (
    !Number.isSafeInteger(startChapter)
    || !Number.isSafeInteger(endChapter)
    || endChapter < startChapter
    || contentFingerprintPrefixes.length !== endChapter - startChapter + 1
  ) return null
  return { startChapter, endChapter, contentFingerprintPrefixes }
}

export function expectedImportRunEffectKey(
  kind: ImportRunEffectKind,
  stage: ImportRunStage,
  batchId: string,
): string | null {
  if (kind === 'project-global-facts' && stage === 'global' && batchId === 'done') return 'global-facts'
  if (kind === 'project-writing-style' && stage === 'style' && batchId === 'done') return 'writing-style'
  if (
    kind === 'chapter-blueprint-range'
    && stage === 'blueprints'
    && parseImportRunChapterBatchCheckpointId(batchId)
  ) {
    return `blueprints:${batchId}`
  }
  if (kind === 'author-finalized-batch' && stage === 'author-commit' && batchId === 'done') {
    return 'author-finalized-batch'
  }
  return null
}

// i18n-exempt: 内部不变量与收据完整性校验：只有代码缺陷或作品库被外部改坏才会触发
export function assertImportRunEffectReceiptMetadata(
  receipt: ImportRunEffectReceipt,
  run: ImportRunSnapshot,
): void {
  const expectedNamespace = `import:${run.purpose}:${run.id}`
  const expectedKey = expectedImportRunEffectKey(receipt.kind, receipt.stage, receipt.batchId)
  if (
    receipt.schemaVersion !== IMPORT_RUN_EFFECT_RECEIPT_SCHEMA_VERSION
    || receipt.runId !== run.id
    || run.effectNamespace !== expectedNamespace
    || receipt.effectNamespace !== expectedNamespace
    || !expectedKey
    || receipt.effectKey !== expectedKey
  ) throw new Error('导入 effect receipt 元数据损坏')
}

export interface ImportRunPrepareEffectReceiptRequest {
  runId: string
  stage: ImportRunStage
  batchId: string
  effectKey: string
  kind: ImportRunEffectKind
  payload: unknown
}

export interface ImportRunEffectCommitResult {
  receipt: ImportRunEffectReceipt
  run: ImportRunSnapshot
  cancelApplied: boolean
}

export interface ImportSourceDisplayMetadata {
  displayName: string
  mediaType: string
  size: number
}

export interface ImportSourceFileIdentity {
  canonicalLocation: string
  fileIdentity?: string
}

export interface ImportRunChapterInput {
  number: number
  sourceIndex?: number
  sourceChapterNumber?: number
  title: string
  contentFingerprint: string
  contentSize: number
  content: string
}

export interface ImportRunChapterSnapshot {
  number: number
  title: string
  contentFingerprint: string
  contentSize: number
  content: string
}

export interface ImportRunPrepareRequest extends ImportRunModuleOptions {
  runId: string
  purpose: ImportPurpose
  sourceFingerprint: string
  sourceIds?: string[]
  sourceFingerprints?: string[]
  sourceDisplay: ImportSourceDisplayMetadata[]
  locale: ImportRunLocale
  authorityFingerprint?: string
  expectedManifestFingerprint?: string
  authorInference?: boolean
  chapters: ImportRunChapterInput[]
}

export interface ImportRunBeginParsingRequest extends ImportRunModuleOptions {
  runId: string
  purpose: ImportPurpose
  sourceFingerprint: string
  sourceIds: string[]
  sourceFingerprints?: string[]
  legacySourceFingerprints?: string[]
  legacyCollectionFingerprint?: string
  sourceDisplay: ImportSourceDisplayMetadata[]
  locale: ImportRunLocale
}

export type ImportChapterTargetStatus = 'new' | 'duplicate' | 'conflict'

export interface ImportChapterPreview {
  number: number
  title: string
  wordCount: number
  targetStatus?: ImportChapterTargetStatus
}

export interface ImportInspectionSummary {
  inspectionId: string
  purpose: ImportPurpose
  sourceCount: number
  sourceDisplayNames: string[]
  chapterCount: number
  totalWords: number
  totalBytes: number
  preview: ImportChapterPreview[]
  previewRemaining: number
  styleSample?: StyleSampleSelectionStats
}

export interface ImportRunPreparationInspection extends ImportInspectionSummary {
  preview: Array<ImportChapterPreview & { targetStatus: ImportChapterTargetStatus }>
}

export type ImportRunPrepareFromInspectionRequest = ({
  inspectionId: string
  runId: string
  purpose: 'reference'
  locale: ImportRunLocale
} & ImportRunModuleOptions) | ({
  inspectionId: string
  selectionToken?: string
  runId: string
  purpose: 'author-manuscript'
  locale: ImportRunLocale
  authorityFingerprint: string
  manifestFingerprint: string
  authorInference: boolean
} & Pick<ImportRunModuleOptions, 'skipStyle' | 'skipGlobal' | 'skipBlueprints'>)

export interface ImportNovelFileSelectionRequest extends ImportRunModuleOptions {
  runId: string
  purpose: ImportPurpose
  locale: ImportRunLocale
  expectedProjectPath: string
}

export interface ImportRunSnapshot extends ImportRunModuleOptions {
  id: string
  purpose: ImportPurpose
  rootRunId: string
  effectNamespace: string
  manifestFingerprint?: string
  authorityFingerprint?: string
  authorInference?: boolean
  blueprintsBeforeGlobal?: boolean
  sourceDisplay: ImportSourceDisplayMetadata[]
  unfinishedSourceDisplay?: ImportSourceDisplayMetadata[]
  locale: ImportRunLocale
  stage: ImportRunStage
  status: ImportRunStatus
  completedBatches: Partial<Record<ImportRunStage, string[]>>
  preparedBlueprintBatches?: string[]
  splitBlueprintBatches?: Record<string, number>
  downscaledBlueprintBatchCaps?: Record<string, number>
  activeBlueprintBatch?: string
  lastFailure?: WireFailure
  resumable: boolean
  cancelRequested: boolean
  totalChapters: number
  totalContentSize: number
  manifestChapterCount: number
  manifestContentSize: number
  manifestWordCount: number
  completedChapters: number
  completedSources?: number
  totalSources?: number
  progressCompleted?: number
  progressTotal?: number
  baseRunId?: string
  createdAt: string
  updatedAt: string
  completedAt?: string
}

export type ImportRunClassification = 'exact-duplicate' | 'new' | 'conflict' | 'resumable'

export interface ImportRunPreparationResult {
  classification: ImportRunClassification
  run?: ImportRunSnapshot
  newChapterNumbers: number[]
  conflictChapterNumbers: number[]
  duplicateChapterNumbers: number[]
  inspection?: ImportRunPreparationInspection
}

export type ImportRunPrepareFromInspectionResult = {
  success: true
  preparation: ImportRunPreparationResult
} | {
  success: false
  failure?: Failure
}

export type ReferenceArchiveModule = 'style' | 'global' | 'blueprints' | 'knowledge'

export interface ReferenceArchiveSummary {
  runId: string
  sourceTitle: string
  sourceDisplay: ImportSourceDisplayMetadata[]
  styleOnly: boolean
  referenceIsolated: boolean
  status: ImportRunStatus
  resumable: boolean
  modules: ReferenceArchiveModule[]
  totalChapters: number
  completedChapters: number
  manifestWordCount: number
  hasStyle: boolean
  hasGlobal: boolean
  hasBlueprints: boolean
  hasKnowledge: boolean
  blueprintCount: number
  characterCount: number
  createdAt: string
  updatedAt: string
  completedAt?: string
}

export interface ReferenceArchiveLeakCheckSource {
  sourceTitle: string
  sourceFileNames: string[]
  chapterTitles: string[]
  sampleTexts: string[]
  characterNames: string[]
}

export interface ReferenceArchiveDetail {
  summary: ReferenceArchiveSummary
  writingStyle: string
  core: Partial<import('./import-global-facts').ImportGlobalFactsCore>
  characters: import('./character-roster').CharacterRosterEntry[]
  blueprints: ReferenceIsolatedBlueprintItem[]
  leakCheckSource: ReferenceArchiveLeakCheckSource
}
