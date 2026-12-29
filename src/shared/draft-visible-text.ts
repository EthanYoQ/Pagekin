import { countDraftUnits } from './draft-units'
import { DRAFT_SHORT_OUTLINE_PURPOSE, isDraftShortOutlinePlan } from './draft-short-outline'
import type { VisibleArtifact } from './generation-contract'
import { parsePlotOutlinePurpose } from './plot-outline-contract'
import { composeVisibleContinuation, VISIBLE_CONTINUATION_VERSION } from './visible-continuation'

export const DRAFT_VISIBLE_TEXT_VERSION = 'draft-visible-v3' as const
export type DraftVisibleTextVersion = 'draft-visible-v1' | 'draft-visible-v2' | typeof DRAFT_VISIBLE_TEXT_VERSION
export function isDraftVisibleTextVersion(value: unknown): value is DraftVisibleTextVersion {
  return value === 'draft-visible-v1' || value === 'draft-visible-v2' || value === DRAFT_VISIBLE_TEXT_VERSION
}
export const DRAFT_CONDENSE_PURPOSE = 'chapter-draft-condense' as const
const MIN_FINAL_UNITS: Readonly<Record<string, number>> = {
  'chapter-draft': 300, 'chapter-draft-continuation': 300, 'chapter-draft-no-progress-recovery': 300, [DRAFT_CONDENSE_PURPOSE]: 300,
  'refine-draft': 300, 'refine-from-review': 300, 'generate-core-seed': 300, 'generate-world-building': 300,
  'generate-field-core-outline': 100, 'generate-field-world-setting': 100, 'generate-field-golden-finger': 100,
  'generate-field-protagonist-profile': 100, 'generate-field-writing-style': 100, 'analyze-writing-style': 100,
  'generate-plot-outline': 100, [DRAFT_SHORT_OUTLINE_PURPOSE]: 100,
  'generate-field-global-guidance': 40, 'generate-field-global-guidance-replacement': 40, 'generate-global-guidance-replacement': 40,
}
function minFinalUnits(purpose: string): number | undefined {
  if (purpose === 'refine-from-review-rebuild') return MIN_FINAL_UNITS['refine-from-review']
  return MIN_FINAL_UNITS[parsePlotOutlinePurpose(purpose) ? 'generate-plot-outline' : purpose]
}
export function splitsReply(purpose: string): boolean {
  return minFinalUnits(purpose) !== undefined
}

type SplitReplyVersion = DraftVisibleTextVersion | typeof VISIBLE_CONTINUATION_VERSION
const SPLITS_REPLY = {
  'draft-visible-v1': false,
  'draft-visible-v2': false,
  'draft-visible-v3': true,
  'visible-append-v1': true,
} satisfies Record<SplitReplyVersion, boolean>
export function splitDraftReply({ text, finalStart }: Pick<VisibleArtifact, 'text' | 'finalStart'>, purpose: string,
  version: SplitReplyVersion = VISIBLE_CONTINUATION_VERSION): { kept: string; replaced?: string; legacyKept?: string } {
  const minimum = minFinalUnits(purpose)
  if (!SPLITS_REPLY[version] || finalStart === undefined || minimum === undefined) return { kept: text }
  const replaced = text.slice(0, finalStart).trim(), kept = text.slice(finalStart)
  if (!replaced) return { kept: text }
  if (countDraftUnits(kept) >= minimum) return { kept, replaced }
  if (purpose === DRAFT_SHORT_OUTLINE_PURPOSE && isDraftShortOutlinePlan(kept)) return { kept, replaced, legacyKept: text }
  return { kept: text }
}

export function paragraphRevisionText(artifact: Pick<VisibleArtifact, 'text' | 'finalStart'>): string {
  const { finalStart, text } = artifact
  if (finalStart !== undefined && (!Number.isSafeInteger(finalStart) || finalStart < 0 || finalStart > text.length)) {
    throw new Error('GENERATION_REVIEW_ARTIFACT_INVALID')
  }
  return splitDraftReply(artifact, 'refine-from-review').kept
}

export function stripDraftThinkingTags(text: string): string {
  if (!text) return text
  const withoutPairedThinking = text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '')
  const orphanClosingTag = /<\/think>/i.exec(withoutPairedThinking)
  if (!orphanClosingTag || orphanClosingTag.index === undefined) {
    return withoutPairedThinking.replace(/<\/?think>/gi, '').trim()
  }

  const hiddenPrefix = withoutPairedThinking.slice(0, orphanClosingTag.index)
  const visibleSuffix = withoutPairedThinking.slice(orphanClosingTag.index + orphanClosingTag[0].length)
  const looksLikeReasoning = /^\s*(?:思考|推理|分析|reasoning|analysis)/iu.test(hiddenPrefix)
  const hasStructuredVisibleSuffix = /^\s*(?:```(?:json)?\s*)?[{[]/iu.test(visibleSuffix)
  const cleaned = looksLikeReasoning || hasStructuredVisibleSuffix
    ? visibleSuffix
    : `${hiddenPrefix}${visibleSuffix}`
  return cleaned.replace(/<\/?think>/gi, '').trim()
}

export function sanitizeDraftText(text: string, version: DraftVisibleTextVersion = DRAFT_VISIBLE_TEXT_VERSION): string {
  const cleaned = stripDraftThinkingTags(text)
    .replace(/^\s*(?:点我继续生成后续内容|继续生成后续内容|请点击继续|未完待续)\s*$/gmi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  const paragraphs = cleaned.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean)
  if (version !== 'draft-visible-v1') return paragraphs.join('\n\n')
  const seen = new Set<string>()
  return paragraphs.filter(paragraph => {
    const key = paragraph.replace(/\s+/g, '')
    if (key.length >= 40 && seen.has(key)) return false
    if (key.length >= 40) seen.add(key)
    return true
  }).join('\n\n')
}

export function composeDraftVisibleContinuation(existing: string, addition: string,
  version: DraftVisibleTextVersion = DRAFT_VISIBLE_TEXT_VERSION): string {
  return sanitizeDraftText(composeVisibleContinuation(sanitizeDraftText(existing, version), sanitizeDraftText(addition, version)), version)
}
