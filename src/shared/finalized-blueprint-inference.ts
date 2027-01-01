import type { ChapterGap } from './chapter-sequence'
import { note, type AuthorNote } from './failure'
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from './generation-owner-contract'
import { IMPORT_RUN_BLUEPRINT_BATCH_SIZE } from './import-run'
import { resolveWritingLanguage, type WritingLanguage } from './writing-language'

export interface FinalizedChapterWithoutBlueprint {
  draftId: number
  chapterNumber: number
  title: string
  wordCount: number
  contentBytes: number
  contentHash: string
}

export interface FinalizedBlueprintSourceExpectation {
  chapterNumber: number
  draftId: number
  contentHash: string
}

export interface BlueprintInferenceBatchItem {
  readonly chapterNumber: number
  readonly contentBytes: number
}

export interface BlueprintInferenceBatchPlan<T extends BlueprintInferenceBatchItem> {
  readonly batches: T[][]
  readonly oversizedChapters: T[]
  readonly contextWindowTokens: number
  readonly maxSingleChapterInputTokens: number
}

export const FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE = IMPORT_RUN_BLUEPRINT_BATCH_SIZE
export const BLUEPRINT_INFERENCE_PROMPT_OVERHEAD_TOKENS = 2_048
export const BLUEPRINT_INFERENCE_OUTPUT_TOKENS_PER_CHAPTER = 1_024
export const BLUEPRINT_OUTPUT_LIMIT_OVERHEAD_TOKENS = 1_024
export const BLUEPRINT_OUTPUT_LIMIT_TOKENS_PER_CHAPTER: Readonly<Record<WritingLanguage, number>> = Object.freeze({
  'zh-CN': 3_072,
  'en-US': 2_560,
})
export const BLUEPRINT_REASONING_VISIBLE_OUTPUT_SHARE = Object.freeze({
  numerator: 1,
  denominator: 2,
})
const ESTIMATED_UTF8_BYTES_PER_10_TOKENS = 27

export interface ResolveInitialBlueprintBatchSizeOptions {
  readonly maxOutputTokens?: number | null
  readonly reasoningActive?: boolean
  readonly writingLanguage?: WritingLanguage
  readonly maxBatchSize?: number
}

function normalizeMaxBatchSize(maxBatchSize: number | undefined): number {
  return typeof maxBatchSize === 'number'
    && Number.isSafeInteger(maxBatchSize)
    && maxBatchSize >= 1
    ? maxBatchSize
    : FINALIZED_BLUEPRINT_INFERENCE_BATCH_SIZE
}

export function resolveInitialBlueprintBatchSize(
  options?: ResolveInitialBlueprintBatchSizeOptions,
): number {
  const upperBound = normalizeMaxBatchSize(options?.maxBatchSize)
  const maxOutputTokens = options?.maxOutputTokens
  if (
    typeof maxOutputTokens !== 'number'
    || !Number.isFinite(maxOutputTokens)
    || maxOutputTokens <= 0
  ) {
    return upperBound
  }
  const writingLanguage = resolveWritingLanguage(options?.writingLanguage)
  const visibleOutputTokens = options?.reasoningActive === true
    ? Math.floor(
      (maxOutputTokens * BLUEPRINT_REASONING_VISIBLE_OUTPUT_SHARE.numerator)
        / BLUEPRINT_REASONING_VISIBLE_OUTPUT_SHARE.denominator,
    )
    : Math.floor(maxOutputTokens)
  const usableTokens = visibleOutputTokens - BLUEPRINT_OUTPUT_LIMIT_OVERHEAD_TOKENS
  const fittedChapters = Math.floor(usableTokens / BLUEPRINT_OUTPUT_LIMIT_TOKENS_PER_CHAPTER[writingLanguage])
  return Math.max(1, Math.min(upperBound, fittedChapters))
}

const utf8Encoder = new TextEncoder()

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength
}

export function estimateBlueprintChapterTokens(contentBytes: number): number {
  return Math.max(1, Math.ceil((Math.max(0, contentBytes) * 10) / ESTIMATED_UTF8_BYTES_PER_10_TOKENS))
}

function normalizeContextWindowTokens(contextWindowTokens: number | null | undefined): number {
  return typeof contextWindowTokens === 'number'
    && Number.isSafeInteger(contextWindowTokens)
    && contextWindowTokens > 0
    ? contextWindowTokens
    : DEFAULT_CONTEXT_WINDOW_TOKENS
}

function normalizeExtraOverheadTokens(extraPromptBytes: number | undefined): number {
  return typeof extraPromptBytes === 'number'
    && Number.isFinite(extraPromptBytes)
    && extraPromptBytes > 0
    ? estimateBlueprintChapterTokens(Math.ceil(extraPromptBytes))
    : 0
}

export function planBlueprintInferenceBatches<T extends BlueprintInferenceBatchItem>(
  chapters: readonly T[],
  options?: {
    contextWindowTokens?: number | null
    maxBatchSize?: number
    maxOutputTokens?: number | null
    reasoningActive?: boolean
    writingLanguage?: WritingLanguage
    extraPromptBytes?: number
    extraPromptBytesForBatch?: (firstChapterNumber: number) => number
    chapterByteMultiplier?: number
  },
): BlueprintInferenceBatchPlan<T> {
  const contextWindowTokens = normalizeContextWindowTokens(options?.contextWindowTokens)
  const maxBatchSize = resolveInitialBlueprintBatchSize({
    maxOutputTokens: options?.maxOutputTokens,
    reasoningActive: options?.reasoningActive,
    writingLanguage: options?.writingLanguage,
    maxBatchSize: options?.maxBatchSize,
  })
  const chapterByteMultiplier = typeof options?.chapterByteMultiplier === 'number'
    && Number.isFinite(options.chapterByteMultiplier)
    && options.chapterByteMultiplier > 1
    ? options.chapterByteMultiplier
    : 1
  const extraPromptBytesForBatch = options?.extraPromptBytesForBatch
  const promptOverheadTokensFor = (firstChapterNumber: number): number => {
    const extraBytes = extraPromptBytesForBatch
      ? extraPromptBytesForBatch(firstChapterNumber)
      : options?.extraPromptBytes
    return BLUEPRINT_INFERENCE_PROMPT_OVERHEAD_TOKENS + normalizeExtraOverheadTokens(extraBytes)
  }
  const maxSingleInputTokensFor = (promptOverheadTokens: number): number =>
    Math.max(
      0,
      contextWindowTokens
        - promptOverheadTokens
        - BLUEPRINT_INFERENCE_OUTPUT_TOKENS_PER_CHAPTER,
    )

  const sorted = [...chapters].sort((left, right) => left.chapterNumber - right.chapterNumber)
  const batches: T[][] = []
  const oversizedChapters: T[] = []
  let current: T[] = []
  let currentInputTokens = 0
  let maxSingleChapterInputTokens = extraPromptBytesForBatch
    ? maxSingleInputTokensFor(BLUEPRINT_INFERENCE_PROMPT_OVERHEAD_TOKENS + normalizeExtraOverheadTokens(options?.extraPromptBytes))
    : maxSingleInputTokensFor(promptOverheadTokensFor(0))
  let hasObservedChapter = false

  const flush = () => {
    if (current.length > 0) {
      batches.push(current)
      current = []
      currentInputTokens = 0
    }
  }

  for (const chapter of sorted) {
    const chapterTokens = estimateBlueprintChapterTokens(
      Math.ceil(chapter.contentBytes * chapterByteMultiplier),
    )
    const chapterOverheadTokens = promptOverheadTokensFor(chapter.chapterNumber)
    const chapterMaxSingleInputTokens = maxSingleInputTokensFor(chapterOverheadTokens)
    if (extraPromptBytesForBatch) {
      maxSingleChapterInputTokens = hasObservedChapter
        ? Math.min(maxSingleChapterInputTokens, chapterMaxSingleInputTokens)
        : chapterMaxSingleInputTokens
      hasObservedChapter = true
    }
    const previous = current.at(-1)
    if ((previous && chapter.chapterNumber !== previous.chapterNumber + 1) || current.length >= maxBatchSize) {
      flush()
    }
    if (current.length > 0) {
      const batchOverheadTokens = promptOverheadTokensFor(current[0]!.chapterNumber)
      const nextCount = current.length + 1
      const nextTotalTokens = batchOverheadTokens
        + nextCount * BLUEPRINT_INFERENCE_OUTPUT_TOKENS_PER_CHAPTER
        + currentInputTokens
        + chapterTokens
      if (nextTotalTokens <= contextWindowTokens) {
        current.push(chapter)
        currentInputTokens += chapterTokens
        continue
      }
      flush()
    }
    if (chapterTokens > chapterMaxSingleInputTokens) {
      oversizedChapters.push(chapter)
      batches.push([chapter])
      continue
    }
    current.push(chapter)
    currentInputTokens = chapterTokens
  }
  flush()

  return {
    batches,
    oversizedChapters,
    contextWindowTokens,
    maxSingleChapterInputTokens,
  }
}

export function blueprintChapterOversizedNote(chapterNumber: number): AuthorNote {
  return note(
    '第 {chapter} 章超模型上限，到「设置 → AI 模型」换模型。',
    'Chapter {chapter} exceeds the current model context window. Switch to a longer-context model in Settings > AI models.',
    '第{chapter}章が現在のモデルの上限を超えています。「設定 → AIモデル」で上限の大きいモデルに切り替えてください。',
    { chapter: chapterNumber },
  )
}

export function latestFinalizedDraftPerChapter<
  T extends { id: number; chapterNumber: number; version: number; status: string },
>(drafts: readonly T[]): T[] {
  const byChapter = new Map<number, T>()
  for (const draft of drafts) {
    if (draft.status !== 'finalized') continue
    const existing = byChapter.get(draft.chapterNumber)
    if (
      !existing
      || draft.version > existing.version
      || (draft.version === existing.version && draft.id > existing.id)
    ) {
      byChapter.set(draft.chapterNumber, draft)
    }
  }
  return [...byChapter.values()].sort((left, right) => left.chapterNumber - right.chapterNumber)
}

export function missingFinalizedBlueprintChapterNumbers(input: {
  nextWriteChapter: number | null
  chapterGaps: readonly ChapterGap[]
  savedBlueprintChapterNumbers: ReadonlySet<number>
}): number[] {
  const { nextWriteChapter, chapterGaps, savedBlueprintChapterNumbers } = input
  if (nextWriteChapter === null || nextWriteChapter <= 1) return []
  const missing: number[] = []
  for (let chapterNumber = 1; chapterNumber < nextWriteChapter; chapterNumber += 1) {
    const inGap = chapterGaps.some(gap => gap.from <= chapterNumber && chapterNumber <= gap.to)
    if (!inGap && !savedBlueprintChapterNumbers.has(chapterNumber)) {
      missing.push(chapterNumber)
    }
  }
  return missing
}
