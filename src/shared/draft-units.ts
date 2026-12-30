import type { InterfaceLocale } from '../i18n/types'
import type { WritingLanguage } from './writing-language'

export const DRAFT_UNIT_ALGORITHM_VERSION = 3

export const DRAFT_UNIT_NAMES: Readonly<Record<WritingLanguage, Readonly<{ zh: string; en: string; ja: string }>>> = {
  'zh-CN': { zh: '字', en: 'character', ja: '字' },
  'en-US': { zh: '词', en: 'word', ja: '語' },
}

export function draftUnitName(language: WritingLanguage, locale: InterfaceLocale, count = 2): string {
  const names = DRAFT_UNIT_NAMES[language]
  return locale === 'zh-CN' ? names.zh : locale === 'ja-JP' ? names.ja : count === 1 ? names.en : `${names.en}s`
}

export function draftUnitsText(count: number, language: WritingLanguage, locale: InterfaceLocale, shown = String(count)): string {
  return `${shown}${locale === 'ja-JP' ? '' : ' '}${draftUnitName(language, locale, count)}`
}

export function draftTargetUnitRange(targetUnits: number): Readonly<{ minimum: number; maximum: number }> {
  if (!Number.isSafeInteger(targetUnits) || targetUnits < 1) throw new Error('DRAFT_TARGET_UNITS_INVALID')
  return Object.freeze({
    minimum: Math.floor(targetUnits * 0.7),
    maximum: Math.ceil(targetUnits * 1.3),
  })
}

export const DRAFT_UNIT_SPAN_PATTERN = /\p{Script=Han}|(?:(?!\p{Script=Han})\p{L})(?:(?!\p{Script=Han})[\p{L}\p{M}])*(?:['’](?:(?!\p{Script=Han})\p{L})(?:(?!\p{Script=Han})[\p{L}\p{M}])*)*|[^\s\p{P}\p{S}]/gu
const HAS_DRAFT_UNIT_PATTERN = new RegExp(DRAFT_UNIT_SPAN_PATTERN.source, 'u')

export function collectDraftUnitSpans(normalizedText: string): Array<readonly [number, number]> {
  DRAFT_UNIT_SPAN_PATTERN.lastIndex = 0
  const spans: Array<readonly [number, number]> = []
  for (const match of normalizedText.matchAll(DRAFT_UNIT_SPAN_PATTERN)) {
    const start = match.index ?? 0
    spans.push([start, start + match[0].length])
  }
  return spans
}

let lastCounted: { text: string; units: number } | null = null

export function hasDraftUnits(text: string): boolean {
  if (lastCounted?.text === text) return lastCounted.units > 0
  return HAS_DRAFT_UNIT_PATTERN.test(text.normalize('NFC'))
}

export function countDraftUnits(text: string): number {
  if (lastCounted?.text === text) return lastCounted.units
  const normalizedText = text.normalize('NFC')
  DRAFT_UNIT_SPAN_PATTERN.lastIndex = 0
  let units = 0
  while (DRAFT_UNIT_SPAN_PATTERN.test(normalizedText)) units++
  lastCounted = { text, units }
  return units
}
