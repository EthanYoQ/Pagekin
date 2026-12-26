import type { LocalizedText } from '../../i18n/core'
import { parseChapterGoalReview, type ChapterGoalReview } from '../../shared/chapter-goal-review'
import {
  isFollowUpVerdict,
  parseFollows,
  parseHumanConfirmedReviewSnapshot,
  type FollowUpItemVerdict,
  type HumanConfirmedReviewItem,
  type HumanConfirmedReviewSnapshot,
} from '../../shared/human-confirmed-review'
import { ignoreFailureSync } from '../../shared/ignore-failure'
import type { ExpectedDraftSource } from '../../shared/ipc-channels'
import type { ReviewCycleFindingProjection, ReviewCycleProjection, ReviewFindingStatus } from '../../shared/review-cycle'
import {
  sameChapterDraftEphemeralTarget,
  type ChapterDraftEphemeralTarget,
  type EphemeralReviewItem,
} from '../../stores/chapter-ephemeral-draft-store'

export interface ReviewIssue {
  category: string
  severity: 'error' | 'warning' | 'pass' | 'unknown'
  goalId?: string
  description: string
  quote?: string
  stableFactKey?: string
  sourceChapter?: number
  findingId?: string
  follows?: { item: number; severity: string }
  verdict?: FollowUpItemVerdict
  change?: number
}

interface ReviewJSON {
  goalReview?: unknown
  items: Array<{
    category: string
    severity: string
    goalId?: string
    description: string
    quote?: string
    stableFactKey?: string
    sourceChapter?: number
    findingId?: string
    follows?: unknown
    verdict?: unknown
    change?: unknown
  }>
  summary: string
  followUp?: unknown
}

export type EditableReviewItem = EphemeralReviewItem

export interface ConfirmedChecklist {
  reviewSourceId: number
  content: string
  snapshot: HumanConfirmedReviewSnapshot
}

export interface ChecklistSlotIdentity {
  readonly target: ChapterDraftEphemeralTarget | null
  readonly projectKey: string
  readonly chapterNumber: number | undefined
  readonly draftId: number | undefined
  readonly sourceReviewId: number | undefined
  readonly reviewId: number | undefined
  readonly readOnly: boolean
}

export function normalizeSeverity(raw: string): ReviewIssue['severity'] {
  const s = typeof raw === 'string' ? raw.toLowerCase().trim() : ''
  if (s === 'error' || s === 'critical' || s === 'severe') return 'error'
  if (s === 'warning' || s === 'warn' || s === 'minor') return 'warning'
  if (s === 'pass') return 'pass'
  return 'unknown'
}

function extractJSON(text: string): string | null {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) return trimmed

  const codeBlockMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/)
  if (codeBlockMatch) return codeBlockMatch[1].trim()

  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1)
  }

  return null
}

function followUpKeys(item: { follows?: unknown; verdict?: unknown; change?: unknown }): Pick<ReviewIssue, 'follows' | 'verdict' | 'change'> {
  const follows = item.follows === undefined ? null : parseFollows(item.follows)
  return {
    ...(follows ? { follows } : {}),
    ...(isFollowUpVerdict(item.verdict) ? { verdict: item.verdict } : {}),
    ...(Number.isSafeInteger(item.change) && Number(item.change) > 0 ? { change: Number(item.change) } : {}),
  }
}

export function parseReport(
  text: string,
  fallbackCategory: string,
): { issues: ReviewIssue[]; summary: string; goalReview?: ChapterGoalReview; structured: boolean; followUp?: boolean } {
  const jsonStr = extractJSON(text)
  if (jsonStr) {
    const report = ignoreFailureSync('review report JSON unreadable', () => {
      const data = JSON.parse(jsonStr) as ReviewJSON
      if (data.items && Array.isArray(data.items)) {
        const issues: ReviewIssue[] = data.items.map(item => ({
          category: item.category || fallbackCategory,
          severity: normalizeSeverity(item.severity),
          goalId: item.goalId,
          description: item.description || '',
          quote: item.quote || undefined,
          stableFactKey: item.stableFactKey || undefined,
          sourceChapter: Number.isSafeInteger(item.sourceChapter) && Number(item.sourceChapter) > 0
            ? item.sourceChapter
            : undefined,
          findingId: typeof item.findingId === 'string' ? item.findingId : undefined,
          ...followUpKeys(item),
        }))
        return {
          issues,
          summary: data.summary || '',
          goalReview: parseChapterGoalReview(data.goalReview) ?? undefined,
          structured: true,
          followUp: data.followUp !== undefined,
        }
      }
    })
    if (report) return report
  }

  return { ...parseLegacyReport(text, fallbackCategory), structured: false }
}

function parseLegacyReport(text: string, fallbackCategory: string): { issues: ReviewIssue[]; summary: string } {
  const issues: ReviewIssue[] = []
  const lines = text.split('\n')
  let currentCategory = fallbackCategory
  const summaryLines: string[] = []
  let inSummary = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue

    const headingMatch = trimmed.match(/^#{2,3}\s+(.+)/)
    if (headingMatch) {
      const heading = headingMatch[1].replace(/[*_]/g, '')
      if (/总体评价|总结|总评/.test(heading)) {
        inSummary = true
      } else {
        inSummary = false
        currentCategory = heading
      }
      continue
    }

    if (inSummary) {
      summaryLines.push(trimmed.replace(/^[-*]\s*/, ''))
      continue
    }

    let severity: ReviewIssue['severity'] = 'pass'
    if (trimmed.includes('🔴')) severity = 'error'
    else if (trimmed.includes('🟡')) severity = 'warning'
    else if (trimmed.includes('🟢') || trimmed.includes('✅')) severity = 'pass'
    else if (trimmed.startsWith('-') || trimmed.startsWith('*')) severity = 'warning'
    else continue

    const cleanDesc = trimmed
      .replace(/^[-*]\s*/, '')
      .replace(/[🔴🟡🟢✅]\s*/u, '')
      .replace(/\*\*/g, '')

    if (cleanDesc) {
      issues.push({ category: currentCategory, severity, description: cleanDesc })
    }
  }

  return { issues, summary: summaryLines.join(' ') }
}

export function isReviewId(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function defaultDecision(issue: ReviewIssue): HumanConfirmedReviewItem['decision'] {
  const actionable = issue.severity === 'error' || issue.severity === 'warning'
  if (issue.verdict) return issue.verdict === 'open' ? 'apply' : 'ignore'
  return actionable && !issue.goalId ? 'apply' : 'ignore'
}

export function editableItemsFromReview(
  issues: ReviewIssue[],
  snapshot: HumanConfirmedReviewSnapshot | null,
  cycle?: ReviewCycleProjection | null,
): EditableReviewItem[] {
  if (snapshot) {
    return snapshot.items.map((item, index) => {
      const finding = cycle?.findings.find(candidate => candidate.findingId === item.findingId)
      return {
        ...item,
        id: item.origin + '-' + (index + 1),
        reviewItemIndex: index,
        severity: normalizeSeverity(item.severity),
        decision: finding?.status === 'author-waived' ? 'waive' : item.decision,
        findingStatus: item.decision === 'waive' ? 'author-waived' : finding?.status,
      }
    })
  }

  return issues.map((issue, index) => {
    const finding = cycle?.findings.find(candidate => candidate.reviewItemIndex === index)
    return {
      id: 'ai-' + (index + 1),
      reviewItemIndex: index,
      category: issue.category,
      severity: issue.severity,
      description: issue.description,
      ...(issue.quote ? { quote: issue.quote } : {}),
      ...(issue.stableFactKey ? { stableFactKey: issue.stableFactKey } : {}),
      ...(issue.sourceChapter ? { sourceChapter: issue.sourceChapter } : {}),
      ...(issue.goalId ? { goalId: issue.goalId } : {}),
      ...(issue.findingId || finding?.findingId ? { findingId: issue.findingId ?? finding?.findingId } : {}),
      ...(issue.follows ? { follows: issue.follows } : {}),
      ...(issue.verdict ? { verdict: issue.verdict } : {}),
      ...(issue.change ? { change: issue.change } : {}),
      findingStatus: finding?.status,
      decision: finding?.status === 'author-waived' ? 'waive' : defaultDecision(issue),
      origin: 'ai' as const,
    }
  })
}

export function hasFollowUpMark(item: Pick<EditableReviewItem, 'verdict' | 'change'>): boolean {
  return item.verdict !== undefined || item.change !== undefined
}

export function matchesReviewSourceIdentity(
  source: Pick<ExpectedDraftSource, 'id' | 'chapterNumber' | 'version' | 'status'>,
  draft: { id: number; chapterNumber: number; version: number; status: string },
): boolean {
  return source.id === draft.id
    && source.chapterNumber === draft.chapterNumber
    && source.version === draft.version
    && source.status === draft.status
}

export function matchesReviewSource(
  source: ExpectedDraftSource,
  draft: { id: number; chapterNumber: number; version: number; status: string },
  content: string,
): boolean {
  return matchesReviewSourceIdentity(source, draft) && source.content === content
}

export function reviewSession(reportText: string, reviewId: number | undefined, projectKey: string) {
  const snapshot = parseHumanConfirmedReviewSnapshot(reportText)
  const sessionKey = String(reviewId ?? 'untracked')
    + ':' + String(snapshot?.sourceReviewId ?? 'raw')
    + ':' + projectKey
    + ':' + reportText
  return { snapshot, sessionKey }
}

export function sameChecklistSlotIdentity(left: ChecklistSlotIdentity, right: ChecklistSlotIdentity): boolean {
  return sameChapterDraftEphemeralTarget(left.target, right.target)
    && (left.target !== null || (
      left.projectKey === right.projectKey
      && left.chapterNumber === right.chapterNumber
      && left.draftId === right.draftId
    ))
    && left.sourceReviewId === right.sourceReviewId
    && left.reviewId === right.reviewId
    && left.readOnly === right.readOnly
}

export function itemFinding(
  item: EditableReviewItem,
  cycle: ReviewCycleProjection | null | undefined,
): ReviewCycleFindingProjection | undefined {
  return cycle?.findings.find(candidate => item.findingId
    ? candidate.findingId === item.findingId
    : item.origin === 'ai' && candidate.reviewItemIndex === item.reviewItemIndex)
}

export function shownFindingStatus(
  item: EditableReviewItem | undefined,
  finding: ReviewCycleFindingProjection | undefined,
): ReviewFindingStatus | undefined {
  return item?.decision === 'waive' ? 'author-waived' : finding?.status ?? item?.findingStatus
}

export function refreshEditableItemsWithCycle(
  items: readonly EditableReviewItem[],
  cycle?: ReviewCycleProjection | null,
): EditableReviewItem[] {
  return items.map(item => {
    const finding = itemFinding(item, cycle)
    return {
      ...item,
      ...(item.findingId || !finding?.findingId ? {} : { findingId: finding.findingId }),
      findingStatus: shownFindingStatus(item, finding),
    }
  })
}

export function reopenChecklistItem(
  item: EditableReviewItem,
  goalReview?: ChapterGoalReview,
): EditableReviewItem {
  if (!item.follows) return item
  const description = item.verdict === 'fixed' && item.goalId
    ? (goalReview?.items.find(goal => goal.id === item.goalId)?.text || item.description.split('\n')[0]?.trim() || item.description)
    : item.description
  return {
    ...item,
    severity: normalizeSeverity(item.follows.severity),
    description,
    verdict: 'open',
    decision: 'apply',
    ...(item.verdict === 'fixed' ? { authorReopened: true as const } : {}),
  }
}

export function toConfirmedReviewItems(
  items: readonly EditableReviewItem[],
  cycle?: ReviewCycleProjection | null,
): HumanConfirmedReviewItem[] {
  return items.map((item) => {
    const findingId = item.findingId ?? (item.origin === 'ai'
      ? cycle?.findings.find(finding => finding.reviewItemIndex === item.reviewItemIndex)?.findingId
      : undefined)
    return {
      category: item.category,
      severity: item.severity,
      description: item.description,
      ...(item.quote?.trim() ? { quote: item.quote.trim() } : {}),
      ...(item.stableFactKey ? { stableFactKey: item.stableFactKey } : {}),
      ...(item.sourceChapter ? { sourceChapter: item.sourceChapter } : {}),
      ...(item.goalId ? { goalId: item.goalId } : {}),
      ...(findingId ? { findingId } : {}),
      ...(item.follows ? { follows: item.follows } : {}),
      ...(item.verdict ? { verdict: item.verdict } : {}),
      ...(item.authorReopened ? { authorReopened: true as const } : {}),
      ...(item.change ? { change: item.change } : {}),
      decision: item.decision,
      origin: item.origin,
    }
  })
}

export function severityCopy(
  severity: ReviewIssue['severity'],
  text: LocalizedText,
) {
  switch (severity) {
    case 'unknown':
      return {
        label: text('待核实', 'Needs verification', '要確認'),
        actionLabel: text('证据不足，不代表通过；默认不修稿', 'Insufficient evidence; not passed or included by default', '根拠が足りないため合格とは判定できません。デフォルトでは改稿の対象外です。'),
        countLabel: text('待核实', 'unverified', '要確認'),
      }
    case 'error':
      return {
        label: text('严重问题', 'Critical issue', '重大な問題'),
        actionLabel: text('强烈建议修复', 'Strongly recommended to fix', '修正を強く推奨します。'),
        countLabel: text('严重', 'critical', '重大'),
      }
    case 'warning':
      return {
        label: text('改进建议', 'Improvement', '改善案'),
        actionLabel: text('建议酌情修复', 'Consider fixing', '必要に応じて修正してください。'),
        countLabel: text('建议', 'suggestions', '提案'),
      }
    default:
      return {
        label: text('检查通过', 'Passed', 'チェック合格'),
        actionLabel: text('无需处理', 'No action needed', '対応は不要です。'),
        countLabel: text('通过', 'passed', '合格'),
      }
  }
}

export function includedCount(items: readonly EditableReviewItem[]): number {
  return items.filter(item => item.severity !== 'pass' && item.decision === 'apply').length
}
