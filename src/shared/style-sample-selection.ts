import { getBuiltinPromptTemplate } from '../services/builtin-prompt-templates'
import { countDraftUnits } from './draft-units'
import type { WritingLanguage } from './writing-language'

export const STYLE_SAMPLE_QUANTILES = [0.10, 0.25, 0.45, 0.65, 0.85] as const
export const STYLE_SAMPLE_MAX_CHAPTERS = STYLE_SAMPLE_QUANTILES.length
export const STYLE_SAMPLE_CHARS_PER_CHAPTER = 2000
export const MIN_STYLE_SAMPLE_DRAFT_UNITS = 1000

const FRONT_OR_BACK_MATTER_ZH = /^(?:(?:序言|序章|楔子|引子|前言|导读|作品相关|上架感言|完本感言|感言|后记|番外|附录)|(?:请假(?:$|条|[\s:：，,。.!！?？(（[【\-—~～]|[一二三四五六七八九十\d]+天))|(?:通知(?:$|[\s:：，,。.!！?？(（[【\-—~～])))/u
const FRONT_OR_BACK_MATTER_EN = /^(?:prologue|preface|foreword|introduction|afterword|epilogue|author'?s\s+note|bonus|extra)\b/iu

export function isFrontOrBackMatterHeading(title: string): boolean {
  const normalized = title.trim().replace(/^#{1,6}\s+/u, '')
  if (!normalized) return false
  return FRONT_OR_BACK_MATTER_ZH.test(normalized) || FRONT_OR_BACK_MATTER_EN.test(normalized)
}

function quantilesForCount(count: number): readonly number[] {
  if (count === STYLE_SAMPLE_QUANTILES.length) return STYLE_SAMPLE_QUANTILES
  return Array.from({ length: count }, (_, index) => (index + 0.5) / count)
}

function pickNearestUnusedIndex(base: number, length: number, used: ReadonlySet<number>): number {
  if (!used.has(base)) return base
  for (let distance = 1; distance < length; distance += 1) {
    const forward = base + distance
    if (forward < length && !used.has(forward)) return forward
    const backward = base - distance
    if (backward >= 0 && !used.has(backward)) return backward
  }
  return base
}

export interface StyleSampleChapterMeta {
  number: number
  nonEmpty: boolean
  qualified: boolean
}

export function classifyStyleSampleChapter(chapter: {
  number: number
  title: string
  content: string
}): StyleSampleChapterMeta {
  const nonEmpty = chapter.content.trim().length > 0
  const qualified = nonEmpty
    && !isFrontOrBackMatterHeading(chapter.title)
    && countDraftUnits(chapter.content) >= MIN_STYLE_SAMPLE_DRAFT_UNITS
  return { number: chapter.number, nonEmpty, qualified }
}

export function selectStyleSampleChapterNumbers(
  chapters: readonly StyleSampleChapterMeta[],
  count = 5,
): number[] {
  if (count <= 0 || chapters.length === 0) return []
  const sorted = [...chapters].sort((left, right) => left.number - right.number)
  const nonEmpty = sorted.filter(chapter => chapter.nonEmpty)
  if (nonEmpty.length === 0) return []

  const qualified = nonEmpty.filter(chapter => chapter.qualified)
  const pool = qualified.length > 0 ? qualified : nonEmpty
  if (pool.length <= count) return pool.map(chapter => chapter.number)

  const used = new Set<number>()
  for (const quantile of quantilesForCount(count)) {
    const base = Math.min(pool.length - 1, Math.floor(pool.length * quantile))
    used.add(pickNearestUnusedIndex(base, pool.length, used))
  }
  return [...used]
    .sort((left, right) => left - right)
    .map(index => pool[index]!.number)
}

function orderedChaptersWithPosition<
  T extends { number: number; title: string; content: string },
>(chapters: readonly T[]): Array<{ chapter: T; orderIndex: number }> {
  const uniqueNumbers = new Set(chapters.map(chapter => chapter.number)).size === chapters.length
  const ordered = uniqueNumbers
    ? [...chapters].sort((left, right) => left.number - right.number)
    : [...chapters]
  return ordered.map((chapter, orderIndex) => ({ chapter, orderIndex }))
}

export function selectStyleSampleChapters<
  T extends { number: number; title: string; content: string },
>(chapters: readonly T[], count = 5): T[] {
  if (count <= 0 || chapters.length === 0) return []
  const ordered = orderedChaptersWithPosition(chapters)
  const selectedPositions = selectStyleSampleChapterNumbers(
    ordered.map(({ chapter, orderIndex }) => ({
      ...classifyStyleSampleChapter(chapter),
      number: orderIndex,
    })),
    count,
  )
  return selectedPositions
    .map(position => ordered[position]?.chapter)
    .filter((chapter): chapter is T => chapter !== undefined)
}

export interface StyleSampleSelectionStats {
  totalChapters: number
  nonEmptyChapters: number
  qualifiedChapters: number
  selectedCount: number
  skippedShortChapters: number
  skippedFrontOrBackMatter: number
  usedShortFallback: boolean
  usedHeadingFallback?: boolean
  sampledCharacters: number
  sampledDraftUnits: number
  sampledTokens: number
}

export interface StyleSampleSelectionReport<T> {
  selected: T[]
  stats: StyleSampleSelectionStats
}

const CJK_TOKEN_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/gu
const NON_WHITESPACE_RE = /\S/gu

export function estimateTextTokens(text: string): number {
  if (!text) return 0
  const cjkCount = text.match(CJK_TOKEN_CHAR_RE)?.length ?? 0
  const nonWhitespaceCount = text.match(NON_WHITESPACE_RE)?.length ?? 0
  const otherCount = Math.max(0, nonWhitespaceCount - cjkCount)
  return Math.ceil(cjkCount * 1.15 + otherCount * 0.35)
}

export function estimateStylePromptTemplateBaseTokens(writingLanguage: WritingLanguage = 'zh-CN'): number {
  const template = getBuiltinPromptTemplate('analyze_writing_style', writingLanguage)
  if (!template) return 0
  const templateText = [
    template.systemRole ?? '',
    template.systemSuffix ?? '',
    template.taskGuidance ?? '',
    template.content.replace(/\{\{\s*sample_text\s*\}\}/gu, ''),
  ].filter(Boolean).join('\n')
  return estimateTextTokens(templateText)
}

export const STYLE_PROMPT_TEMPLATE_BASE_TOKENS = estimateStylePromptTemplateBaseTokens('zh-CN')

export function estimateStyleAnalysisTokens(input: {
  styleSample?: Pick<StyleSampleSelectionStats, 'sampledTokens'>
  totalWords?: number
  chapterCount?: number
  writingLanguage?: WritingLanguage
}): number {
  let sampleTokens: number
  if (input.styleSample && input.styleSample.sampledTokens >= 0) {
    sampleTokens = input.styleSample.sampledTokens
  } else {
    const chapterCount = Math.max(1, input.chapterCount ?? 1)
    const sampleCount = Math.min(STYLE_SAMPLE_MAX_CHAPTERS, chapterCount)
    const avgUnits = (input.totalWords ?? 0) > 0 ? (input.totalWords! / chapterCount) : 1_500
    const estimatedSampleUnits = Math.min(STYLE_SAMPLE_CHARS_PER_CHAPTER, avgUnits) * sampleCount
    sampleTokens = Math.ceil(estimatedSampleUnits * 1.15)
  }
  const baseTokens = estimateStylePromptTemplateBaseTokens(input.writingLanguage ?? 'zh-CN')
  return Math.ceil((baseTokens + sampleTokens) / 100) * 100
}

export function selectStyleSampleChaptersReport<
  T extends { number: number; title: string; content: string },
>(chapters: readonly T[], count = STYLE_SAMPLE_MAX_CHAPTERS): StyleSampleSelectionReport<T> {
  if (count <= 0 || chapters.length === 0) {
    return {
      selected: [],
      stats: {
        totalChapters: chapters.length,
        nonEmptyChapters: 0,
        qualifiedChapters: 0,
        selectedCount: 0,
        skippedShortChapters: 0,
        skippedFrontOrBackMatter: 0,
        usedShortFallback: false,
        usedHeadingFallback: false,
        sampledCharacters: 0,
        sampledDraftUnits: 0,
        sampledTokens: 0,
      },
    }
  }
  const ordered = orderedChaptersWithPosition(chapters)
  let nonEmptyChapters = 0
  let qualifiedChapters = 0
  let skippedShortChapters = 0
  let skippedFrontOrBackMatter = 0

  const metas: StyleSampleChapterMeta[] = ordered.map(({ chapter, orderIndex }) => {
    const trimmed = chapter.content.trim()
    const nonEmpty = trimmed.length > 0
    if (nonEmpty) nonEmptyChapters += 1
    const frontOrBack = nonEmpty && isFrontOrBackMatterHeading(chapter.title)
    if (frontOrBack) skippedFrontOrBackMatter += 1
    const shortChapter = nonEmpty && !frontOrBack && countDraftUnits(trimmed) < MIN_STYLE_SAMPLE_DRAFT_UNITS
    if (shortChapter) skippedShortChapters += 1
    const qualified = nonEmpty && !frontOrBack && !shortChapter
    if (qualified) qualifiedChapters += 1
    return { number: orderIndex, nonEmpty, qualified }
  })

  const selectedPositions = selectStyleSampleChapterNumbers(metas, count)
  const selected = selectedPositions
    .map(position => ordered[position]?.chapter)
    .filter((chapter): chapter is T => chapter !== undefined)

  const usedShortFallback = qualifiedChapters === 0 && selected.length > 0 && skippedShortChapters > 0
  const usedHeadingFallback = qualifiedChapters === 0 && selected.length > 0 && skippedShortChapters === 0 && skippedFrontOrBackMatter > 0
  let sampledCharacters = 0
  let sampledDraftUnits = 0
  let sampledTokens = 0
  for (const chapter of selected) {
    const excerpt = chapter.content.trim().slice(0, STYLE_SAMPLE_CHARS_PER_CHAPTER)
    const combined = chapter.title ? `${chapter.title}\n${excerpt}` : excerpt
    sampledCharacters += combined.length
    sampledDraftUnits += countDraftUnits(excerpt)
    sampledTokens += estimateTextTokens(combined)
  }

  return {
    selected,
    stats: {
      totalChapters: chapters.length,
      nonEmptyChapters,
      qualifiedChapters,
      selectedCount: selected.length,
      skippedShortChapters,
      skippedFrontOrBackMatter,
      usedShortFallback,
      usedHeadingFallback,
      sampledCharacters,
      sampledDraftUnits,
      sampledTokens,
    },
  }
}

export function summarizeStyleSampleFromCounts(
  chapters: readonly { number: number; title: string; wordCount: number }[],
  count = STYLE_SAMPLE_MAX_CHAPTERS,
): StyleSampleSelectionStats {
  if (count <= 0 || chapters.length === 0) {
    return {
      totalChapters: chapters.length,
      nonEmptyChapters: 0,
      qualifiedChapters: 0,
      selectedCount: 0,
      skippedShortChapters: 0,
      skippedFrontOrBackMatter: 0,
      usedShortFallback: false,
      usedHeadingFallback: false,
      sampledCharacters: 0,
      sampledDraftUnits: 0,
      sampledTokens: 0,
    }
  }
  const uniqueNumbers = new Set(chapters.map(chapter => chapter.number)).size === chapters.length
  const ordered = uniqueNumbers
    ? [...chapters].sort((left, right) => left.number - right.number)
    : [...chapters]

  let nonEmptyChapters = 0
  let qualifiedChapters = 0
  let skippedShortChapters = 0
  let skippedFrontOrBackMatter = 0

  const metas: StyleSampleChapterMeta[] = ordered.map((chapter, orderIndex) => {
    const nonEmpty = chapter.wordCount > 0
    if (nonEmpty) nonEmptyChapters += 1
    const frontOrBack = nonEmpty && isFrontOrBackMatterHeading(chapter.title)
    if (frontOrBack) skippedFrontOrBackMatter += 1
    const shortChapter = nonEmpty && !frontOrBack && chapter.wordCount < MIN_STYLE_SAMPLE_DRAFT_UNITS
    if (shortChapter) skippedShortChapters += 1
    const qualified = nonEmpty && !frontOrBack && !shortChapter
    if (qualified) qualifiedChapters += 1
    return { number: orderIndex, nonEmpty, qualified }
  })

  const selectedPositions = selectStyleSampleChapterNumbers(metas, count)
  const selected = selectedPositions
    .map(position => ordered[position])
    .filter((chapter): chapter is { number: number; title: string; wordCount: number } => chapter !== undefined)

  const usedShortFallback = qualifiedChapters === 0 && selected.length > 0 && skippedShortChapters > 0
  const usedHeadingFallback = qualifiedChapters === 0 && selected.length > 0 && skippedShortChapters === 0 && skippedFrontOrBackMatter > 0
  let sampledCharacters = 0
  let sampledDraftUnits = 0
  let sampledTokens = 0
  for (const chapter of selected) {
    const excerptUnits = Math.min(chapter.wordCount, STYLE_SAMPLE_CHARS_PER_CHAPTER)
    sampledDraftUnits += excerptUnits
    sampledCharacters += chapter.title.length + excerptUnits
    sampledTokens += estimateTextTokens(chapter.title) + Math.ceil(excerptUnits * 1.15)
  }

  return {
    totalChapters: chapters.length,
    nonEmptyChapters,
    qualifiedChapters,
    selectedCount: selected.length,
    skippedShortChapters,
    skippedFrontOrBackMatter,
    usedShortFallback,
    usedHeadingFallback,
    sampledCharacters,
    sampledDraftUnits,
    sampledTokens,
  }
}

export interface QuantileSampleWithEndpoints<T> {
  quantileChapters: T[]
  chapters: T[]
}

export function selectStyleSampleChaptersWithEndpoints<
  T extends { number: number; title: string; content: string },
>(chapters: readonly T[], count = 5): QuantileSampleWithEndpoints<T> {
  if (chapters.length === 0) return { quantileChapters: [], chapters: [] }
  const ordered = orderedChaptersWithPosition(chapters)
  const selectedPositions = selectStyleSampleChapterNumbers(
    ordered.map(({ chapter, orderIndex }) => ({
      ...classifyStyleSampleChapter(chapter),
      number: orderIndex,
    })),
    count,
  )
  const quantileChapters = selectedPositions
    .map(position => ordered[position]?.chapter)
    .filter((chapter): chapter is T => chapter !== undefined)
  const combined = new Map<number, T>()
  combined.set(0, ordered[0]!.chapter)
  for (const position of selectedPositions) {
    const entry = ordered[position]
    if (entry) combined.set(position, entry.chapter)
  }
  const lastIndex = ordered.length - 1
  combined.set(lastIndex, ordered[lastIndex]!.chapter)
  return {
    quantileChapters,
    chapters: [...combined.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, chapter]) => chapter),
  }
}
