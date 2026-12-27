import { countDraftUnits } from './draft-units'

export const STYLE_SAMPLE_QUANTILES = [0.10, 0.25, 0.45, 0.65, 0.85] as const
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
