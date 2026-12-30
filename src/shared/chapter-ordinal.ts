const CHINESE_DIGITS: Readonly<Record<string, number>> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}

const CHINESE_SECTION_UNITS: Readonly<Record<string, number>> = {
  十: 10,
  百: 100,
  千: 1000,
}

function parseChineseUnder10000(raw: string, allowLeadingZero: boolean): number | null {
  if (!raw) return null
  let text = raw
  let sawLeadingZero = false
  if (allowLeadingZero && text.startsWith('零')) {
    sawLeadingZero = true
    text = text.slice(1)
    if (!text) return null
  }
  let total = 0
  let currentDigit: number | null = null
  let lastUnit = 10000
  let sawZero = sawLeadingZero
  for (const ch of text) {
    if (ch === '零') {
      if (currentDigit !== null || sawZero || total === 0) return null
      sawZero = true
      continue
    }
    const digit = CHINESE_DIGITS[ch]
    if (digit !== undefined) {
      if (currentDigit !== null) return null
      currentDigit = digit
      continue
    }
    const unit = CHINESE_SECTION_UNITS[ch]
    if (unit === undefined || unit >= lastUnit) return null
    if (currentDigit === null) {
      if (unit !== 10 || (total !== 0 && !sawZero)) return null
      currentDigit = 1
    }
    total += currentDigit * unit
    currentDigit = null
    lastUnit = unit
    sawZero = false
  }
  if (sawZero && currentDigit === null) return null
  if (currentDigit !== null) {
    if (!sawZero && lastUnit !== 10 && lastUnit !== 10000) return null
    total += currentDigit
  }
  return total
}

export const CHAPTER_NUMERALS = '0-9０-９零〇一二两三四五六七八九十百千万'
export const CHAPTER_MARKER = new RegExp(
  '第\\s*([' + CHAPTER_NUMERALS + ']+)\\s*章|(?<!\\S)Chapter\\s+([0-9０-９]+)(?![a-z0-9０-９])',
  'iu',
)

function ordinalFromDigits(digits: string): number {
  const value = Number(digits)
  return Number.isSafeInteger(value) ? value : Infinity
}

export function parseChapterOrdinal(raw: string): number | null {
  const token = raw.replace(/[０-９]/gu, digit => String(digit.charCodeAt(0) - 0xff10)).replaceAll('〇', '零')
  if (/^\d+$/u.test(token)) return ordinalFromDigits(token)
  if (/\d/u.test(token) || /两十/u.test(token)) return null
  if (/^[零一二三四五六七八九两]+$/u.test(token)) {
    if (token.includes('两') && token.length !== 1) return null
    return ordinalFromDigits(Array.from(token, ch => String(CHINESE_DIGITS[ch])).join(''))
  }
  const normalized = token.replaceAll('两', '二')
  const wanParts = normalized.split('万')
  if (wanParts.length > 2) return null
  if (wanParts.length === 2) {
    const high = parseChineseUnder10000(wanParts[0]!, false)
    if (high === null || high < 1) return null
    if (!wanParts[1]) return high * 10000
    if (/^[一二三四五六七八九]$/u.test(wanParts[1])) return null
    const low = parseChineseUnder10000(wanParts[1], true)
    return low !== null && low >= 1 ? high * 10000 + low : null
  }
  const parsed = parseChineseUnder10000(normalized, false)
  return parsed !== null && parsed >= 1 ? parsed : null
}

export function findChapterMarker(label: string): { number: number; index: number; end: number } | undefined {
  const match = CHAPTER_MARKER.exec(label)
  if (!match) return undefined
  const number = parseChapterOrdinal(match[1] ?? match[2]!)
  if (number === null) return undefined
  return { number, index: match.index, end: match.index + match[0].length }
}
