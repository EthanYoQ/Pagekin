import { renderReviewItemsBrief } from './human-confirmed-review'
import { createQuoteLocator, type QuoteLocator } from './quote-locator'
import { writingLanguageText, type WritingLanguage } from './writing-language'

export interface PostReviewCheckItem {
  readonly id: string
  readonly category: string
  readonly severity: string
  readonly description: string
  readonly quote?: string
  readonly sourceChapter?: number
  readonly stableFactKey?: string
  readonly decision: 'apply' | 'ignore' | 'waive'
  readonly origin: 'ai' | 'author'
  readonly authorReopened?: true
}

export type ReviewItemDriftStatus = 'surviving' | 'invalidated'

export interface PostReviewDriftItem<T extends PostReviewCheckItem = PostReviewCheckItem> {
  readonly item: T
  readonly status: ReviewItemDriftStatus
  readonly anchoredQuote?: string
}

export interface PostReviewDriftAssessment<T extends PostReviewCheckItem = PostReviewCheckItem> {
  readonly drifted: boolean
  readonly entries: readonly PostReviewDriftItem<T>[]
  readonly byId: ReadonlyMap<string, PostReviewDriftItem<T>>
  readonly survivingApplied: readonly PostReviewDriftItem<T>[]
  readonly invalidatedApplied: readonly PostReviewDriftItem<T>[]
  readonly survivingActionableCount: number
  readonly invalidatedActionableCount: number
}

function locateUniqueFragment(content: string, locator: QuoteLocator, fragment: string): string | null {
  const trimmed = fragment.trim()
  if (!trimmed) return null
  const exactIndex = content.indexOf(trimmed)
  if (exactIndex >= 0) {
    return content.indexOf(trimmed, exactIndex + 1) < 0 ? trimmed : null
  }
  return locator.locate(trimmed)?.quote ?? null
}

export function locateUniqueSurvivingQuote(content: string, quote: string, locator: QuoteLocator = createQuoteLocator(content, 'lenient')): string | null {
  const whole = locateUniqueFragment(content, locator, quote)
  if (whole !== null) return whole
  const lines = quote.replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).filter(Boolean)
  if (lines.length <= 1) return null
  const anchoredLines: string[] = []
  for (const line of lines) {
    const matched = locateUniqueFragment(content, locator, line)
    if (matched === null) return null
    anchoredLines.push(matched)
  }
  return anchoredLines.join('\n')
}

export function assessPostReviewDrift<T extends PostReviewCheckItem>(
  reviewSourceContent: string | null | undefined,
  currentDraftContent: string | undefined,
  items: readonly T[],
): PostReviewDriftAssessment<T> {
  const drifted = typeof reviewSourceContent === 'string'
    && typeof currentDraftContent === 'string'
    && reviewSourceContent !== currentDraftContent
  const locator = drifted ? createQuoteLocator(currentDraftContent, 'lenient') : null
  const entries: PostReviewDriftItem<T>[] = items.map(item => {
    if (
      !drifted
      || item.severity === 'pass'
      || !item.quote?.trim()
      || item.stableFactKey !== undefined
      || item.sourceChapter !== undefined
    ) {
      return { item, status: 'surviving', ...(item.quote?.trim() ? { anchoredQuote: item.quote.trim() } : {}) }
    }
    const anchoredQuote = locateUniqueSurvivingQuote(currentDraftContent, item.quote, locator!)
    return anchoredQuote !== null
      ? { item, status: 'surviving', anchoredQuote }
      : { item, status: 'invalidated' }
  })

  const byId = new Map(entries.map(entry => [entry.item.id, entry]))
  const actionable = entries.filter(entry => entry.item.severity !== 'pass')
  const survivingApplied = actionable.filter(entry => entry.item.decision === 'apply' && entry.status === 'surviving')
  const invalidatedApplied = actionable.filter(entry => entry.item.decision === 'apply' && entry.status === 'invalidated')
  const survivingActionableCount = actionable.filter(entry => entry.status === 'surviving').length
  const invalidatedActionableCount = actionable.length - survivingActionableCount

  return {
    drifted,
    entries,
    byId,
    survivingApplied,
    invalidatedApplied,
    survivingActionableCount,
    invalidatedActionableCount,
  }
}

export function formatPostReviewRefinePrompt(input: {
  survivingItems: readonly PostReviewDriftItem[]
  authorGuidance: string
  writingLanguage: WritingLanguage
}): string {
  const { survivingItems, authorGuidance, writingLanguage } = input
  const constraint = writingLanguageText(
    writingLanguage,
    '【审后正文已改动约束】作者已在审稿后对正文做了局部润色或修改。请完整保留作者最新改动，不要回退未点名段落；仅针对以下仍然适用于当前正文的审稿意见与作者指导进行精准修改。',
    '[Post-review edit constraint] The author has already polished or edited the draft after review. Preserve the author’s latest edits and untouched paragraphs; apply only the surviving review notes and author guidance below.',
  )
  const brief = renderReviewItemsBrief(
    survivingItems.map(({ item, anchoredQuote }) => ({
      category: item.category,
      severity: item.severity,
      description: item.description,
      quote: anchoredQuote ?? item.quote,
      sourceChapter: item.sourceChapter,
      origin: item.origin,
      authorReopened: item.authorReopened,
    })),
    authorGuidance,
    writingLanguage,
    {
      itemsHeadingZh: '【仍适用于当前正文的审稿意见】',
      itemsHeadingEn: '[Surviving review notes applicable to the current draft]',
    },
  )
  return brief ? `${constraint}\n\n${brief}` : constraint
}
