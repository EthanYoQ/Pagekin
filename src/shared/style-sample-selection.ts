import { countDraftUnits } from './draft-units'

export const STYLE_SAMPLE_QUANTILES = [0.10, 0.25, 0.45, 0.65, 0.85] as const
export const MIN_STYLE_SAMPLE_DRAFT_UNITS = 1000

const FRONT_OR_BACK_MATTER_ZH = /^(?:序言|序章|楔子|引子|前言|导读|作品相关|上架感言|完本感言|感言|后记|番外|附录|请假|通知)/u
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

export function selectStyleSampleChapters<
  T extends { number: number; title: string; content: string },
>(chapters: readonly T[], count = 5): T[] {
  if (count <= 0 || chapters.length === 0) return []
  const sorted = [...chapters].sort((left, right) => left.number - right.number)
  const nonEmpty = sorted.filter(chapter => chapter.content.trim().length > 0)
  if (nonEmpty.length === 0) return []

  const qualified = nonEmpty.filter(
    chapter => !isFrontOrBackMatterHeading(chapter.title) && countDraftUnits(chapter.content) >= MIN_STYLE_SAMPLE_DRAFT_UNITS,
  )
  const pool = qualified.length > 0 ? qualified : nonEmpty
  if (pool.length <= count) return [...pool]

  const used = new Set<number>()
  for (const quantile of quantilesForCount(count)) {
    const base = Math.min(pool.length - 1, Math.floor(pool.length * quantile))
    used.add(pickNearestUnusedIndex(base, pool.length, used))
  }
  return [...used]
    .sort((left, right) => left - right)
    .map(index => pool[index]!)
}
