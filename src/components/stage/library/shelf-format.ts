import type { LocalizedText } from '../../../i18n/core'
import { DEFAULT_BOOK_COVER, type BookCoverConfig, type BookCoverTone, type BookCoverView } from '../../../shared/book-cover'
import { pluralEn } from '../../../shared/plural-en'
const DAY_MS = 24 * 60 * 60 * 1000

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

const pad = (value: number) => String(value).padStart(2, '0')

export function shelfTime(iso: string, now: Date, text: LocalizedText): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS)
  if (days <= 0) return text(`今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`, `Today ${pad(date.getHours())}:${pad(date.getMinutes())}`, `今日 ${pad(date.getHours())}:${pad(date.getMinutes())}`)
  if (days === 1) return text('昨天', 'Yesterday', '昨日')
  if (days < 7) return text(`${days} 天前`, `${days} ${pluralEn(days, 'day')} ago`, `${days}日前`)
  const month = date.getMonth() + 1
  const day = date.getDate()
  const monthEn = date.toLocaleString('en-US', { month: 'short' })
  if (date.getFullYear() === now.getFullYear()) return text(`${month} 月 ${day} 日`, `${monthEn} ${day}`, `${month}月${day}日`)
  return text(`${date.getFullYear()} 年 ${month} 月 ${day} 日`, `${monthEn} ${day}, ${date.getFullYear()}`, `${date.getFullYear()}年${month}月${day}日`)
}

export const COVER_TONES = ['navy', 'sand', 'sage', 'umber', 'paper'] as const
export type CoverTone = typeof COVER_TONES[number]

export function coverTone(name: string): CoverTone {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) >>> 0
  return COVER_TONES[hash % COVER_TONES.length]
}

export function resolveBookCoverTone(title: string, cover?: BookCoverView | null): BookCoverTone {
  if (cover?.config.kind === 'route-b') return cover.config.tone
  return coverTone(title)
}

export function resolveBookCoverClassName(cover?: BookCoverView | null): string {
  const config: BookCoverConfig = cover?.config ?? DEFAULT_BOOK_COVER
  if (config.kind === 'route-b') {
    return `stage-book-cover stage-book-cover--route-b stage-book-cover--${config.layout}`
  }
  if (config.kind === 'route-a' && cover?.svgDataUrl) {
    return 'stage-book-cover stage-book-cover--route-a'
  }
  if (config.kind === 'image' && cover?.imageDataUrl) {
    return 'stage-book-cover stage-book-cover--image'
  }
  return 'stage-book-cover'
}
