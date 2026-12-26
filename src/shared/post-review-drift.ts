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
  const sections: string[] = [
    writingLanguageText(
      writingLanguage,
      '【审后正文已改动约束】作者已在审稿后对正文做了局部润色或修改。请完整保留作者最新改动，不要回退未点名段落；仅针对以下仍然适用于当前正文的审稿意见与作者指导进行精准修改。',
      '[Post-review edit constraint] The author has already polished or edited the draft after review. Preserve the author’s latest edits and untouched paragraphs; apply only the surviving review notes and author guidance below.',
    ),
  ]

  if (survivingItems.some(({ item }) => item.origin === 'ai')) {
    sections.push(writingLanguageText(
      writingLanguage,
      '【AI 意见边界】勾选 AI 意见仅授权处理对应问题，不把建议中的替换事实变成作者事实；先核对作者设定、前文与当前正文，不得照抄无依据改法。',
      '[AI note boundary] Checked AI notes authorize fixing the issue only; proposed facts do not become author facts. Check author settings, earlier chapters, and the current draft first.',
    ))
  }

  if (survivingItems.length > 0) {
    sections.push([
      writingLanguageText(
        writingLanguage,
        '【仍适用于当前正文的审稿意见】',
        '[Surviving review notes applicable to the current draft]',
      ),
      ...survivingItems.map(({ item, anchoredQuote }, index) => {
        const quoteText = anchoredQuote ?? item.quote?.trim()
        const quoteLine = quoteText
          ? writingLanguageText(
              writingLanguage,
              `\n  相关原文：${quoteText}`,
              `\n  Current excerpt: ${quoteText}`,
            )
          : ''
        const origin = writingLanguageText(
          writingLanguage,
          item.origin === 'author' ? '作者亲写' : 'AI 意见',
          item.origin === 'author' ? 'Author-written' : 'AI note',
        )
        const reopened = item.authorReopened
          ? writingLanguageText(
              writingLanguage,
              ' [作者标为没改好：仍需修改]',
              ' [Author marked not fixed: still needs revision]',
            )
          : ''
        return `${index + 1}. [${item.category} / ${item.severity}] [${origin}]${reopened} ${item.description}${quoteLine}`
      }),
    ].join('\n'))
  }

  const trimmedGuidance = authorGuidance.trim()
  if (trimmedGuidance) {
    sections.push(writingLanguageText(
      writingLanguage,
      `【作者补充修稿指导】\n${trimmedGuidance}`,
      `[Author revision guidance]\n${trimmedGuidance}`,
    ))
  }

  return sections.join('\n\n')
}
