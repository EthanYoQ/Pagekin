import type { WritingLanguage } from './writing-language'

export const CHARACTER_KEY_ITEMS_MAX_CHARS = 800

export const KEY_ITEM_DELTA_OPS = ['acquire', 'consume', 'update', 'remove'] as const
export type KeyItemDeltaOp = typeof KEY_ITEM_DELTA_OPS[number]

export interface CharacterKeyItemDelta {
  op: KeyItemDeltaOp
  item: string
  detail?: string
  quantity?: number
  delta?: number
  unit?: string
}

export interface UnmatchedKeyItemUpdate {
  delta: CharacterKeyItemDelta
  reason: 'not-owned'
}

export interface ApplyKeyItemsDeltaResult {
  value: string
  unmatchedUpdates: UnmatchedKeyItemUpdate[]
}

export interface ParsedQuantityDetail {
  quantity: number
  unit?: string
  note?: string
}

export interface SelectKeyItemsForPromptOptions {
  maxChars?: number
  mentionTexts?: readonly string[]
  recentlyChangedItems?: readonly string[]
  pinnedItems?: readonly string[]
  language?: WritingLanguage
}

export interface LostKeyItemRecord {
  item: string
  chapter: number
  op: 'consume' | 'remove'
  quote?: string
}

const VALID_OPS = new Set<string>(KEY_ITEM_DELTA_OPS)
const EMPTY_PLACEHOLDERS = new Set(['无', '暂无', '空', 'none', 'n/a', 'null', '-', '—', '无。', '暂无。'])
const CJK_PATTERN = /[\u3400-\u9fff]/u
const ASCII_TERM_PATTERN = /^[A-Za-z0-9 _'-]+$/u
const ASCII_UNIT_PATTERN = /^[A-Za-z]/u
const MAX_SAFE_QUANTITY = 1_000_000_000
const QUANTITY_SCALE = 1_000_000n
const MAX_SCALED_QUANTITY = BigInt(MAX_SAFE_QUANTITY) * QUANTITY_SCALE
const DECIMAL_NUMBER_PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u
const FORBIDDEN_UNIT_CHARS = /[、，,;；()（）【】[\]\r\n"]/u
const FORBIDDEN_UNIT_START = /^[0-9.,+-]/u
const FORBIDDEN_ITEM_CHARS = /[、;；\r\n]/u
const QUANTITY_DETAIL_PATTERN = /^((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(?:([A-Za-z]+(?:\s+[A-Za-z]+)?|[^\d\s，,;；、()（）【】[\]：:—-]{1,12}))?(?:\s*(?:[，,;；：:—-]\s*(.+)|[（(]\s*(.+)\s*[）)]))?$/u

interface InventoryItem {
  item: string
  detail?: string
  key: string
  rawKey: string
  legacyRawKeys?: Set<string>
  quoted?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseDecimalStringToScaled(raw: string): bigint | null {
  const match = DECIMAL_NUMBER_PATTERN.exec(raw.trim())
  if (!match) return null
  const negative = match[1] === '-'
  const intPart = match[2]!
  const fracPart = match[3] ?? ''
  const expPart = match[4] ? Number.parseInt(match[4], 10) : 0
  if (!Number.isSafeInteger(expPart)) return null
  const combined = `${intPart}${fracPart}`
  const trimmedLeading = combined.replace(/^0+/u, '')
  if (!trimmedLeading) return 0n
  const shift = expPart - fracPart.length + 6
  let absScaled: bigint
  if (shift >= 0) {
    if (trimmedLeading.length + shift > 16) return null
    absScaled = BigInt(trimmedLeading) * (10n ** BigInt(shift))
  } else {
    const drop = -shift
    if (drop >= trimmedLeading.length) return null
    const dropped = trimmedLeading.slice(trimmedLeading.length - drop)
    if (/[^0]/u.test(dropped)) return null
    absScaled = BigInt(trimmedLeading.slice(0, trimmedLeading.length - drop))
  }
  if (absScaled > MAX_SCALED_QUANTITY) return null
  return negative ? -absScaled : absScaled
}

function toScaledQuantity(value: number): bigint | null {
  if (!Number.isFinite(value) || Math.abs(value) > MAX_SAFE_QUANTITY) return null
  return parseDecimalStringToScaled(String(value))
}

function formatScaledQuantity(scaled: bigint): string {
  if (scaled === 0n) return '0'
  const negative = scaled < 0n
  const abs = negative ? -scaled : scaled
  const whole = abs / QUANTITY_SCALE
  const frac = abs % QUANTITY_SCALE
  const text = frac === 0n
    ? whole.toString()
    : `${whole.toString()}.${frac.toString().padStart(6, '0').replace(/0+$/u, '')}`
  return negative ? `-${text}` : text
}

function isValidFiniteQuantity(value: number): boolean {
  const scaled = toScaledQuantity(value)
  return scaled !== null && scaled >= 0n
}

function isValidFiniteDelta(value: number): boolean {
  return toScaledQuantity(value) !== null
}

function addScaledQuantities(base: bigint, delta: bigint): bigint | null {
  const sum = base + delta
  if (sum > MAX_SCALED_QUANTITY || sum < -MAX_SCALED_QUANTITY) return null
  return sum
}

function isValidUnit(unit: string | undefined): boolean {
  if (unit === undefined) return true
  const trimmed = unit.trim()
  if (!trimmed) return true
  return !FORBIDDEN_UNIT_CHARS.test(trimmed) && !FORBIDDEN_UNIT_START.test(trimmed)
}

function normalizeUnit(unit: string | undefined): string | undefined {
  const trimmed = unit?.trim()
  if (!trimmed) return undefined
  return trimmed.replace(/\s+/gu, ' ').toLocaleLowerCase('en-US')
}

function unitsConflict(existingUnit: string | undefined, incomingUnit: string | undefined): boolean {
  const left = normalizeUnit(existingUnit)
  const right = normalizeUnit(incomingUnit)
  return Boolean(left && right && left !== right)
}

function hasBalancedDelimiters(value: string): boolean {
  const stack: Array<'paren' | 'bracket'> = []
  for (const char of value) {
    if (char === '(' || char === '（') {
      stack.push('paren')
    } else if (char === '[' || char === '【') {
      stack.push('bracket')
    } else if (char === ')' || char === '）') {
      if (stack.pop() !== 'paren') return false
    } else if (char === ']' || char === '】') {
      if (stack.pop() !== 'bracket') return false
    }
  }
  return stack.length === 0
}

function sanitizeDetail(detail: string | undefined): string | undefined {
  if (!detail) return undefined
  const collapsed = detail.replace(/[\r\n]+/gu, ' ').trim()
  if (!collapsed) return undefined
  const chars = [...collapsed]
  const keep = new Array<boolean>(chars.length).fill(true)
  const stack: Array<{ index: number; kind: 'paren' | 'bracket' }> = []
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i]!
    if (char === '(' || char === '（') {
      stack.push({ index: i, kind: 'paren' })
    } else if (char === '[' || char === '【') {
      stack.push({ index: i, kind: 'bracket' })
    } else if (char === ')' || char === '）') {
      if (stack.length > 0 && stack[stack.length - 1]!.kind === 'paren') {
        stack.pop()
      } else {
        keep[i] = false
      }
    } else if (char === ']' || char === '】') {
      if (stack.length > 0 && stack[stack.length - 1]!.kind === 'bracket') {
        stack.pop()
      } else {
        keep[i] = false
      }
    }
  }
  for (const unclosed of stack) {
    keep[unclosed.index] = false
  }
  const cleaned = chars.filter((_, index) => keep[index]).join('').trim()
  return cleaned || undefined
}

interface ParsedScaledQuantityDetail {
  scaled: bigint
  unit?: string
  note?: string
}

function parseQuantityDetailScaled(detail: string | undefined): ParsedScaledQuantityDetail | null {
  if (!detail) return null
  const trimmed = detail.trim()
  if (!trimmed) return null
  const match = QUANTITY_DETAIL_PATTERN.exec(trimmed)
  if (!match) return null
  const scaled = parseDecimalStringToScaled(match[1]!.replace(/,/gu, ''))
  if (scaled === null || scaled < 0n) return null
  const unit = match[2]?.trim() || undefined
  if (unit && !isValidUnit(unit)) return null
  const parenNote = match[4]?.trim() || undefined
  if (parenNote !== undefined && !hasBalancedDelimiters(parenNote)) return null
  const note = match[3]?.trim() || parenNote || undefined
  return {
    scaled,
    ...(unit ? { unit } : {}),
    ...(note ? { note } : {}),
  }
}

export function parseQuantityDetail(detail: string | undefined): ParsedQuantityDetail | null {
  const parsed = parseQuantityDetailScaled(detail)
  if (!parsed) return null
  return {
    quantity: Number(formatScaledQuantity(parsed.scaled)),
    ...(parsed.unit ? { unit: parsed.unit } : {}),
    ...(parsed.note ? { note: parsed.note } : {}),
  }
}

function formatQuantityDetail(
  scaledQuantity: bigint,
  unit: string | undefined,
  note: string | undefined,
  chinese: boolean,
): string {
  const numText = formatScaledQuantity(scaledQuantity)
  const safeUnit = unit && isValidUnit(unit) ? unit.trim() : undefined
  const core = safeUnit
    ? (ASCII_UNIT_PATTERN.test(safeUnit) ? `${numText} ${safeUnit}` : `${numText}${safeUnit}`)
    : numText
  const safeNote = sanitizeDetail(note)
  if (!safeNote) return core
  return chinese ? `${core}，${safeNote}` : `${core}, ${safeNote}`
}

function extractQualitativeNote(detail: string | undefined): string | undefined {
  if (!detail) return undefined
  const trimmed = detail.trim()
  if (!trimmed) return undefined
  const parsed = parseQuantityDetailScaled(trimmed)
  if (parsed) return sanitizeDetail(parsed.note)
  return sanitizeDetail(trimmed)
}

export function parseKeyItemsDelta(raw: unknown): CharacterKeyItemDelta[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length > 200) throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
  const deltas: CharacterKeyItemDelta[] = []
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.op !== 'string' || !VALID_OPS.has(entry.op) || typeof entry.item !== 'string') {
      throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
    }
    const item = entry.item.trim()
    if (!item || FORBIDDEN_ITEM_CHARS.test(item)) throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
    let detail: string | undefined
    if (entry.detail !== undefined && entry.detail !== null) {
      if (typeof entry.detail !== 'string') throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
      const trimmed = entry.detail.trim()
      if (trimmed) detail = trimmed
    }
    let quantity: number | undefined
    if (entry.quantity !== undefined && entry.quantity !== null) {
      if (typeof entry.quantity !== 'number') {
        throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
      }
      const scaled = toScaledQuantity(entry.quantity)
      if (scaled === null || scaled < 0n) {
        throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
      }
      if (entry.op === 'acquire' && scaled <= 0n) {
        throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
      }
      quantity = Number(formatScaledQuantity(scaled))
    }
    let delta: number | undefined
    if (entry.delta !== undefined && entry.delta !== null) {
      if (typeof entry.delta !== 'number') {
        throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
      }
      const scaled = toScaledQuantity(entry.delta)
      if (scaled === null) {
        throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
      }
      if (entry.op === 'acquire' && scaled <= 0n) {
        throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
      }
      delta = Number(formatScaledQuantity(scaled))
    }
    let unit: string | undefined
    if (entry.unit !== undefined && entry.unit !== null) {
      if (typeof entry.unit !== 'string') throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
      const trimmed = entry.unit.trim()
      if (trimmed) {
        if (!isValidUnit(trimmed)) throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
        unit = trimmed
      }
    }
    deltas.push({
      op: entry.op as KeyItemDeltaOp,
      item,
      ...(detail ? { detail } : {}),
      ...(quantity !== undefined ? { quantity } : {}),
      ...(delta !== undefined ? { delta } : {}),
      ...(unit ? { unit } : {}),
    })
  }
  return deltas.length > 0 ? deltas : undefined
}

function splitTopLevelItems(raw: string): string[] {
  const parts: string[] = []
  let current = ''
  let depth = 0
  let inQuotes = false
  let escaped = false
  for (const char of raw) {
    if (inQuotes) {
      current += char
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        inQuotes = false
      }
      continue
    }
    if (char === '"' && current.trim() === '') {
      inQuotes = true
      current += char
      continue
    }
    if (char === '（' || char === '(' || char === '【' || char === '[') {
      depth += 1
      current += char
      continue
    }
    if (char === '）' || char === ')' || char === '】' || char === ']') {
      depth = Math.max(0, depth - 1)
      current += char
      continue
    }
    if (depth === 0 && (char === '、' || char === '，' || char === ',' || char === '；' || char === ';' || char === '\n' || char === '\r')) {
      const trimmed = current.trim()
      if (trimmed) parts.push(trimmed)
      current = ''
      continue
    }
    current += char
  }
  const trailing = current.trim()
  if (trailing) parts.push(trailing)
  return parts
}

function normalizeItemKey(item: string): string {
  return item.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US')
}

function normalizeParenRawKey(value: string): string {
  return normalizeItemKey(value.replace(/\s*[（(]\s*/gu, ' (').replace(/\s*[）)]\s*/gu, ')'))
}

function needsQuoting(item: string): boolean {
  return /[、，,;；\r\n"()（）【】[\]]/u.test(item) || /[。]$/u.test(item)
}

function quoteItemName(item: string): string {
  return `"${item.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"`
}

function unquoteItemName(quoted: string): string {
  return quoted.replace(/\\(["\\])/gu, '$1')
}

function extractSingleBalancedParenGroup(value: string): string | null {
  if (!value.length) return null
  const first = value[0]
  if (first !== '(' && first !== '（') return null
  let depth = 0
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i]
    if (char === '(' || char === '（') {
      depth += 1
    } else if (char === ')' || char === '）') {
      depth -= 1
      if (depth === 0) {
        if (i !== value.length - 1) return null
        return value.slice(1, -1).trim()
      }
      if (depth < 0) return null
    }
  }
  return null
}

function splitTrailingDetail(value: string): { item: string; detail: string } | null {
  if (!value.endsWith(')') && !value.endsWith('）')) return null
  let depth = 0
  for (let i = value.length - 1; i >= 0; i -= 1) {
    const char = value[i]
    if (char === ')' || char === '）') {
      depth += 1
    } else if (char === '(' || char === '（') {
      depth -= 1
      if (depth === 0) {
        if (i === 0) return null
        const item = value.slice(0, i).trim()
        const detail = value.slice(i + 1, -1).trim()
        if (!item || !detail) return null
        return { item, detail }
      }
    }
  }
  return null
}

function parseInventoryEntry(token: string): InventoryItem | null {
  const trimmed = token.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('"')) {
    const quotedMatch = /^"((?:\\.|[^"\\])*)"/u.exec(trimmed)
    if (quotedMatch) {
      const item = unquoteItemName(quotedMatch[1]!).trim()
      const suffix = trimmed.slice(quotedMatch[0].length).replace(/[。；;]+$/u, '').trim()
      let detail: string | undefined
      let validQuoted = true
      if (suffix) {
        const extracted = extractSingleBalancedParenGroup(suffix)
        if (extracted === null) {
          validQuoted = false
        } else if (extracted) {
          detail = extracted
        }
      }
      if (validQuoted) {
        if (!item || EMPTY_PLACEHOLDERS.has(item.toLocaleLowerCase('en-US'))) return null
        const key = normalizeItemKey(item)
        return {
          item,
          ...(detail ? { detail } : {}),
          key,
          rawKey: detail ? normalizeParenRawKey(`${item} (${detail})`) : key,
          quoted: true,
        }
      }
    }
  }
  const cleaned = trimmed.replace(/[。；;]+$/u, '').trim()
  if (!cleaned || EMPTY_PLACEHOLDERS.has(cleaned.toLocaleLowerCase('en-US'))) return null
  const split = splitTrailingDetail(cleaned)
  if (split) {
    return {
      item: split.item,
      ...(split.detail ? { detail: split.detail } : {}),
      key: normalizeItemKey(split.item),
      rawKey: normalizeParenRawKey(cleaned),
      quoted: false,
    }
  }
  const key = normalizeItemKey(cleaned)
  return { item: cleaned, key, rawKey: key, quoted: false }
}

function preferChineseFormatting(baseline: string, entries: readonly InventoryItem[]): boolean {
  if (baseline.includes('、') || baseline.includes('（') || CJK_PATTERN.test(baseline)) return true
  return entries.some(entry => CJK_PATTERN.test(entry.item) || (entry.detail ? CJK_PATTERN.test(entry.detail) : false))
}

function formatEntry(entry: InventoryItem, chinese: boolean): string {
  const formattedItem = needsQuoting(entry.item) ? quoteItemName(entry.item) : entry.item
  const safeDetail = sanitizeDetail(entry.detail)
  if (!safeDetail) return formattedItem
  return chinese ? `${formattedItem}（${safeDetail}）` : `${formattedItem} (${safeDetail})`
}

function serializeEntries(entries: readonly InventoryItem[], baseline: string): string {
  if (entries.length === 0) return ''
  const chinese = preferChineseFormatting(baseline, entries)
  const separator = chinese ? '、' : ', '
  return entries.map(entry => formatEntry(entry, chinese)).join(separator)
}

function preservesItemIdentities(
  beforeEntries: readonly InventoryItem[],
  candidateEntries: readonly InventoryItem[],
  baseline: string,
): boolean {
  const beforeParsed = parseInventoryList(serializeEntries(beforeEntries, baseline))
  const afterParsed = parseInventoryList(serializeEntries(candidateEntries, baseline))
  if (afterParsed.length > beforeParsed.length) return false
  const allowedKeys = new Set(beforeParsed.map(entry => entry.key))
  return afterParsed.every(entry => allowedKeys.has(entry.key))
}

function baselineIdentity(entry: InventoryItem): string {
  return entry.quoted ? `q:${entry.key}` : `u:${entry.rawKey}`
}

function parseInventoryList(baseline: string): InventoryItem[] {
  const entries: InventoryItem[] = []
  for (const token of splitTopLevelItems(baseline)) {
    const parsed = parseInventoryEntry(token)
    if (!parsed) continue
    const parsedIdentity = baselineIdentity(parsed)
    const existing = entries.findIndex(item => baselineIdentity(item) === parsedIdentity)
    if (existing >= 0) entries[existing] = parsed
    else entries.push(parsed)
  }
  return entries
}

function resolveUpdatedDetail(
  matched: InventoryItem,
  delta: CharacterKeyItemDelta,
  matchedByLegacyRaw: boolean,
  chinese: boolean,
): string | undefined {
  if (!isValidUnit(delta.unit)) return matched.detail
  const existingParsed = parseQuantityDetailScaled(matched.detail)
  const detailParsed = parseQuantityDetailScaled(delta.detail)
  const incomingUnit = delta.unit?.trim() || detailParsed?.unit
  if (delta.delta !== undefined) {
    const deltaScaled = toScaledQuantity(delta.delta)
    if (deltaScaled === null) return matched.detail
    if (matched.detail && !existingParsed) return matched.detail
    if (existingParsed && unitsConflict(existingParsed.unit, incomingUnit)) return matched.detail
    const sum = addScaledQuantities(existingParsed?.scaled ?? 0n, deltaScaled)
    if (sum === null) return matched.detail
    const nextScaled = sum < 0n ? 0n : sum
    const unit = delta.unit?.trim() || existingParsed?.unit || detailParsed?.unit
    const note = extractQualitativeNote(delta.detail) ?? existingParsed?.note
    return formatQuantityDetail(nextScaled, unit, note, chinese)
  }
  if (delta.quantity !== undefined) {
    const qtyScaled = toScaledQuantity(delta.quantity)
    if (qtyScaled === null || qtyScaled < 0n) return matched.detail
    if (matched.detail && !existingParsed) return matched.detail
    if (existingParsed && unitsConflict(existingParsed.unit, incomingUnit)) return matched.detail
    const unit = delta.unit?.trim() || existingParsed?.unit || detailParsed?.unit
    const note = extractQualitativeNote(delta.detail) ?? existingParsed?.note
    return formatQuantityDetail(qtyScaled, unit, note, chinese)
  }
  if (matchedByLegacyRaw) return sanitizeDetail(delta.detail)
  if (delta.detail !== undefined) return sanitizeDetail(delta.detail)
  return matched.detail
}

function resolveAcquiredExistingDetail(
  matched: InventoryItem,
  delta: CharacterKeyItemDelta,
  chinese: boolean,
): string | undefined {
  if (!isValidUnit(delta.unit)) return matched.detail
  const existingParsed = parseQuantityDetailScaled(matched.detail)
  const detailParsed = parseQuantityDetailScaled(delta.detail)
  const incomingUnit = delta.unit?.trim() || detailParsed?.unit
  if (delta.delta !== undefined) {
    const deltaScaled = toScaledQuantity(delta.delta)
    if (deltaScaled === null || deltaScaled <= 0n) return matched.detail
    if (matched.detail && !existingParsed) return matched.detail
    if (existingParsed && unitsConflict(existingParsed.unit, incomingUnit)) return matched.detail
    const sum = addScaledQuantities(existingParsed?.scaled ?? 0n, deltaScaled)
    if (sum === null) return matched.detail
    const nextScaled = sum < 0n ? 0n : sum
    const unit = delta.unit?.trim() || existingParsed?.unit || detailParsed?.unit
    const note = extractQualitativeNote(delta.detail) ?? existingParsed?.note
    return formatQuantityDetail(nextScaled, unit, note, chinese)
  }
  if (delta.quantity !== undefined) {
    const qtyScaled = toScaledQuantity(delta.quantity)
    if (qtyScaled === null || qtyScaled <= 0n) return matched.detail
    if (matched.detail && !existingParsed) return matched.detail
    if (existingParsed && unitsConflict(existingParsed.unit, incomingUnit)) return matched.detail
    const nextScaled = existingParsed
      ? addScaledQuantities(existingParsed.scaled, qtyScaled)
      : qtyScaled
    if (nextScaled === null) return matched.detail
    const unit = delta.unit?.trim() || existingParsed?.unit || detailParsed?.unit
    const note = extractQualitativeNote(delta.detail) ?? existingParsed?.note
    return formatQuantityDetail(nextScaled, unit, note, chinese)
  }
  return delta.detail !== undefined ? sanitizeDetail(delta.detail) : matched.detail
}

function resolveAcquiredNewDetail(
  delta: CharacterKeyItemDelta,
  chinese: boolean,
): string | undefined {
  const detailParsed = parseQuantityDetailScaled(delta.detail)
  if (delta.quantity !== undefined) {
    const qtyScaled = toScaledQuantity(delta.quantity)
    if (qtyScaled === null || qtyScaled <= 0n) return sanitizeDetail(delta.detail)
    const unit = delta.unit?.trim() || detailParsed?.unit
    const note = extractQualitativeNote(delta.detail)
    return formatQuantityDetail(qtyScaled, unit, note, chinese)
  }
  if (delta.delta !== undefined) {
    const deltaScaled = toScaledQuantity(delta.delta)
    if (deltaScaled !== null && deltaScaled > 0n) {
      const unit = delta.unit?.trim() || detailParsed?.unit
      const note = extractQualitativeNote(delta.detail)
      return formatQuantityDetail(deltaScaled, unit, note, chinese)
    }
  }
  return sanitizeDetail(delta.detail)
}

export function applyKeyItemsDeltaDetailed(
  baseline: string,
  deltas: readonly CharacterKeyItemDelta[],
): ApplyKeyItemsDeltaResult {
  const entries = parseInventoryList(baseline)
  const unmatchedUpdates: UnmatchedKeyItemUpdate[] = []
  const chineseHint = preferChineseFormatting(baseline, entries)
    || deltas.some(delta =>
      CJK_PATTERN.test(delta.item)
      || (delta.detail ? CJK_PATTERN.test(delta.detail) : false)
      || (delta.unit ? CJK_PATTERN.test(delta.unit) : false),
    )

  for (const delta of deltas) {
    const item = delta.item.replace(/[\r\n]+/gu, ' ').trim()
    if (!item) continue
    if (!isValidUnit(delta.unit)) continue
    const key = normalizeItemKey(item)
    const parenRawKey = normalizeParenRawKey(item)
    const keyIndex = entries.findIndex(entry => entry.key === key)
    const legacyRawIndex = keyIndex < 0 && delta.op !== 'acquire'
      ? entries.findIndex(entry => !entry.quoted && (
        entry.rawKey === key
        || entry.rawKey === parenRawKey
        || entry.legacyRawKeys?.has(key)
        || entry.legacyRawKeys?.has(parenRawKey)
      ))
      : -1
    const index = keyIndex >= 0 ? keyIndex : legacyRawIndex
    const matchedByLegacyRaw = keyIndex < 0 && legacyRawIndex >= 0

    if (delta.op === 'remove') {
      if (index >= 0) entries.splice(index, 1)
      continue
    }

    if (delta.op === 'consume') {
      if (index < 0) continue
      const matched = entries[index]!
      const existingParsed = parseQuantityDetailScaled(matched.detail)
      const detailParsed = parseQuantityDetailScaled(delta.detail)
      const incomingUnit = delta.unit?.trim() || detailParsed?.unit
      const hasNumericAmount = delta.delta !== undefined || delta.quantity !== undefined
      if (!hasNumericAmount) {
        if (unitsConflict(existingParsed?.unit, incomingUnit)) continue
        entries.splice(index, 1)
        continue
      }
      const deltaScaled = delta.delta !== undefined ? toScaledQuantity(delta.delta) : undefined
      if (delta.delta !== undefined && deltaScaled === null) continue
      const qtyScaled = delta.quantity !== undefined ? toScaledQuantity(delta.quantity) : undefined
      if (delta.quantity !== undefined && (qtyScaled === null || qtyScaled! < 0n)) continue
      if (!existingParsed) continue
      if (unitsConflict(existingParsed.unit, incomingUnit)) continue
      const numericChange = deltaScaled !== undefined
        ? (deltaScaled! < 0n ? deltaScaled! : -deltaScaled!)
        : -qtyScaled!
      const nextScaled = addScaledQuantities(existingParsed.scaled, numericChange)
      if (nextScaled === null) continue
      if (nextScaled > 0n) {
        const unit = delta.unit?.trim() || existingParsed.unit
        const note = extractQualitativeNote(delta.detail) ?? existingParsed.note
        const nextDetail = formatQuantityDetail(nextScaled, unit, note, chineseHint)
        const nextRawKey = normalizeParenRawKey(`${matched.item} (${nextDetail})`)
        const legacyRawKeys = matched.legacyRawKeys ? new Set(matched.legacyRawKeys) : new Set<string>()
        if (!matched.quoted && matched.rawKey !== nextRawKey) legacyRawKeys.add(matched.rawKey)
        const candidate: InventoryItem = {
          ...matched,
          detail: nextDetail,
          rawKey: nextRawKey,
          ...(legacyRawKeys.size > 0 ? { legacyRawKeys } : {}),
          quoted: needsQuoting(matched.item),
        }
        const candidateEntries = entries.map((entry, entryIndex) => entryIndex === index ? candidate : entry)
        if (preservesItemIdentities(entries, candidateEntries, baseline)) {
          entries[index] = candidate
        }
        continue
      }
      entries.splice(index, 1)
      continue
    }

    if (delta.op === 'update') {
      if (index < 0) {
        unmatchedUpdates.push({ delta, reason: 'not-owned' })
        continue
      }
      const matched = entries[index]!
      const nextItem = matched.item
      const nextKey = matched.key
      const nextDetail = resolveUpdatedDetail(matched, delta, matchedByLegacyRaw, chineseHint)
      const nextRawKey = nextDetail ? normalizeParenRawKey(`${nextItem} (${nextDetail})`) : nextKey
      const legacyRawKeys = matched.legacyRawKeys ? new Set(matched.legacyRawKeys) : new Set<string>()
      if (!matched.quoted && matched.rawKey !== nextRawKey) {
        legacyRawKeys.add(matched.rawKey)
      }
      const candidate: InventoryItem = {
        item: nextItem,
        ...(nextDetail ? { detail: nextDetail } : {}),
        key: nextKey,
        rawKey: nextRawKey,
        ...(legacyRawKeys.size > 0 ? { legacyRawKeys } : {}),
        quoted: needsQuoting(nextItem),
      }
      const candidateEntries = entries.map((entry, entryIndex) => entryIndex === index ? candidate : entry)
      if (preservesItemIdentities(entries, candidateEntries, baseline)) {
        entries[index] = candidate
      }
      continue
    }

    if (delta.quantity !== undefined && (!isValidFiniteQuantity(delta.quantity) || delta.quantity <= 0)) {
      continue
    }
    if (delta.delta !== undefined && (!isValidFiniteDelta(delta.delta) || delta.delta <= 0)) {
      continue
    }

    if (index >= 0) {
      const matched = entries[index]!
      const nextItem = matched.item
      const nextKey = matched.key
      const nextDetail = resolveAcquiredExistingDetail(matched, delta, chineseHint)
      const nextRawKey = nextDetail ? normalizeParenRawKey(`${nextItem} (${nextDetail})`) : nextKey
      const legacyRawKeys = matched.legacyRawKeys ? new Set(matched.legacyRawKeys) : new Set<string>()
      if (!matched.quoted && matched.rawKey !== nextRawKey) {
        legacyRawKeys.add(matched.rawKey)
      }
      const candidate: InventoryItem = {
        item: nextItem,
        ...(nextDetail ? { detail: nextDetail } : {}),
        key: nextKey,
        rawKey: nextRawKey,
        ...(legacyRawKeys.size > 0 ? { legacyRawKeys } : {}),
        quoted: needsQuoting(nextItem),
      }
      const candidateEntries = entries.map((entry, entryIndex) => entryIndex === index ? candidate : entry)
      if (preservesItemIdentities(entries, candidateEntries, baseline)) {
        entries[index] = candidate
      }
    } else {
      const nextDetail = resolveAcquiredNewDetail(delta, chineseHint)
      const candidate: InventoryItem = {
        item,
        ...(nextDetail ? { detail: nextDetail } : {}),
        key,
        rawKey: nextDetail ? normalizeParenRawKey(`${item} (${nextDetail})`) : key,
        quoted: needsQuoting(item),
      }
      const beforeParsed = parseInventoryList(serializeEntries(entries, baseline))
      const afterParsed = parseInventoryList(serializeEntries([...entries, candidate], baseline))
      const allowedKeys = new Set([...beforeParsed.map(entry => entry.key), key])
      if (afterParsed.length <= beforeParsed.length + 1 && afterParsed.every(entry => allowedKeys.has(entry.key))) {
        entries.push(candidate)
      }
    }
  }

  return {
    value: serializeEntries(entries, baseline),
    unmatchedUpdates,
  }
}

export function applyKeyItemsDelta(
  baseline: string,
  deltas: readonly CharacterKeyItemDelta[],
): string {
  return applyKeyItemsDeltaDetailed(baseline, deltas).value
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function matchesItemMention(corpus: string, corpusLower: string, item: string): boolean {
  const term = item.trim()
  if (!term) return false
  if (ASCII_TERM_PATTERN.test(term)) {
    const pattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term.toLocaleLowerCase('en-US'))}(?![A-Za-z0-9])`, 'u')
    return pattern.test(corpusLower)
  }
  return corpus.includes(term)
}

function codePointLength(value: string): number {
  return [...value].length
}

function sliceCodePoints(value: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const chars = [...value]
  return chars.length <= maxChars ? value : `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

export function selectKeyItemsForPrompt(
  rawKeyItems: string,
  options: SelectKeyItemsForPromptOptions = {},
): string {
  const normalized = rawKeyItems.replace(/\s+/gu, ' ').trim()
  const maxChars = options.maxChars ?? CHARACTER_KEY_ITEMS_MAX_CHARS
  if (!normalized || maxChars <= 0) return ''
  if (codePointLength(normalized) <= maxChars) return normalized

  const entries = parseInventoryList(normalized)
  if (entries.length <= 1) {
    return sliceCodePoints(normalized, maxChars)
  }

  const chinese = options.language === 'en-US'
    ? false
    : options.language === 'zh-CN'
      ? true
      : preferChineseFormatting(normalized, entries)
  const separator = chinese ? '、' : ', '

  const corpus = (options.mentionTexts ?? [])
    .filter((text): text is string => typeof text === 'string')
    .map(text => text.trim())
    .filter(Boolean)
    .join('\n')
  const corpusLower = corpus.toLocaleLowerCase('en-US')

  const pinnedKeys = new Set((options.pinnedItems ?? []).map(normalizeItemKey).filter(Boolean))
  const recentRank = new Map<string, number>()
  for (const [index, name] of (options.recentlyChangedItems ?? []).entries()) {
    const key = normalizeItemKey(name)
    if (key && !recentRank.has(key)) recentRank.set(key, index)
  }

  const ranked = entries.map((entry, index) => {
    const pinned = pinnedKeys.has(entry.key) || pinnedKeys.has(entry.rawKey)
    const mentioned = Boolean(corpus) && matchesItemMention(corpus, corpusLower, entry.item)
    const recentOrder = recentRank.get(entry.key) ?? recentRank.get(entry.rawKey)
    const tier = pinned ? 0 : mentioned ? 1 : recentOrder !== undefined ? 2 : 3
    return {
      entry,
      index,
      tier,
      recentOrder: recentOrder ?? Number.POSITIVE_INFINITY,
      formatted: formatEntry(entry, chinese),
    }
  })

  ranked.sort((left, right) =>
    left.tier - right.tier
    || left.recentOrder - right.recentOrder
    || right.index - left.index,
  )

  const omissionSuffix = (omittedCount: number) => chinese
    ? `…（其余${omittedCount}项已省略）`
    : `… (+${omittedCount} more)`

  const chosen: typeof ranked = []
  let usedChars = 0
  for (let i = 0; i < ranked.length; i += 1) {
    const candidate = ranked[i]!
    const itemLen = codePointLength(candidate.formatted)
    const extraSep = chosen.length > 0 ? codePointLength(separator) : 0
    const remainingAfterThis = ranked.length - chosen.length - 1
    const suffixReserve = remainingAfterThis > 0 ? codePointLength(omissionSuffix(remainingAfterThis)) : 0
    if (usedChars + extraSep + itemLen + suffixReserve <= maxChars) {
      chosen.push(candidate)
      usedChars += extraSep + itemLen
    }
  }

  if (chosen.length === 0) {
    const suffix = omissionSuffix(ranked.length - 1)
    const available = maxChars - codePointLength(suffix)
    if (available >= 6) {
      return `${sliceCodePoints(ranked[0]!.formatted, available)}${suffix}`
    }
    return sliceCodePoints(ranked[0]!.formatted, maxChars)
  }

  const omittedCount = ranked.length - chosen.length
  const body = chosen.map(item => item.formatted).join(separator)
  return omittedCount > 0 ? `${body}${omissionSuffix(omittedCount)}` : body
}

export function extractRecentlyChangedItemNames(
  nodes: readonly {
    effectiveChapter: number
    seq: number
    keyItemsDelta?: readonly CharacterKeyItemDelta[]
  }[],
): string[] {
  const ordered = [...nodes]
    .filter(node => node.keyItemsDelta?.length)
    .sort((left, right) => right.effectiveChapter - left.effectiveChapter || right.seq - left.seq)
  const seen = new Set<string>()
  const names: string[] = []
  for (const node of ordered) {
    const deltas = node.keyItemsDelta ?? []
    for (let i = deltas.length - 1; i >= 0; i -= 1) {
      const delta = deltas[i]!
      if (delta.op === 'consume' || delta.op === 'remove') continue
      const key = normalizeItemKey(delta.item)
      if (!key || seen.has(key)) continue
      seen.add(key)
      names.push(delta.item.trim())
    }
  }
  return names
}

export function summarizeLostKeyItemsBeforeChapter(
  nodes: readonly {
    effectiveChapter: number
    seq: number
    value: string
    provenance: { kind: string; authorChapter?: number; source?: { chapterNumber: number } }
    keyItemsDelta?: readonly CharacterKeyItemDelta[]
    quote?: { text: string } | null
  }[],
  chapter: number,
): LostKeyItemRecord[] {
  const visible = nodes
    .flatMap(node => {
      if (node.provenance.kind === 'legacy' && node.provenance.authorChapter !== undefined) {
        return node.provenance.authorChapter <= chapter ? [node] : []
      }
      if (node.provenance.kind === 'adopted' && node.provenance.source) {
        const sourceChapter = node.provenance.source.chapterNumber
        if (sourceChapter + 1 > chapter) return []
        return sourceChapter < Math.min(chapter, node.effectiveChapter)
          ? [{ ...node, effectiveChapter: sourceChapter }]
          : [node]
      }
      if (node.provenance.kind === 'author' || node.provenance.kind === 'adopted') {
        return node.effectiveChapter <= chapter ? [node] : []
      }
      return node.effectiveChapter + 1 <= chapter ? [node] : []
    })
    .sort((left, right) => {
      if (left.effectiveChapter !== right.effectiveChapter) {
        return left.effectiveChapter - right.effectiveChapter
      }
      const leftAuthored = left.provenance.kind === 'author' || left.provenance.kind === 'adopted'
      const rightAuthored = right.provenance.kind === 'author' || right.provenance.kind === 'adopted'
      if (leftAuthored !== rightAuthored) return Number(leftAuthored) - Number(rightAuthored)
      return left.seq - right.seq
    })

  const lostByKey = new Map<string, LostKeyItemRecord>()
  const currentOwnedKeys = new Set<string>()
  let lastNonEmptyValue = ''
  let ownedEntries: InventoryItem[] = []

  for (const node of visible) {
    if (node.provenance.kind === 'legacy' && node.provenance.authorChapter === undefined) {
      continue
    }
    const parsedNodeEntries = parseInventoryList(node.value)
    if (
      node.provenance.kind === 'author'
      || node.provenance.kind === 'adopted'
      || (node.provenance.kind === 'legacy' && node.provenance.authorChapter !== undefined)
    ) {
      lastNonEmptyValue = node.value
      ownedEntries = parsedNodeEntries
      for (const entry of parsedNodeEntries) {
        lostByKey.delete(entry.key)
      }
      continue
    }
    if (node.provenance.kind !== 'derived') continue
    const beforeEntries = ownedEntries
    lastNonEmptyValue = node.value
    ownedEntries = parsedNodeEntries
    if (!node.keyItemsDelta?.length) {
      for (const entry of parsedNodeEntries) {
        lostByKey.delete(entry.key)
      }
      continue
    }
    const sourceChapter = node.provenance.source?.chapterNumber ?? node.effectiveChapter
    const quoteText = node.quote?.text?.trim() || undefined
    const workingOwned = [...beforeEntries]
    for (const delta of node.keyItemsDelta) {
      const key = normalizeItemKey(delta.item)
      const parenRawKey = normalizeParenRawKey(delta.item)
      if (!key) continue
      if (delta.op === 'acquire') {
        lostByKey.delete(key)
        if (!workingOwned.some(entry => entry.key === key)) {
          workingOwned.push({ item: delta.item.trim(), key, rawKey: key })
        }
      } else if (delta.op === 'remove' || delta.op === 'consume') {
        const matchedIndex = workingOwned.findIndex(entry =>
          entry.key === key || (!entry.quoted && (entry.rawKey === key || entry.rawKey === parenRawKey)),
        )
        if (matchedIndex < 0) continue
        const matchedEntry = workingOwned[matchedIndex]!
        const stillOwned = parsedNodeEntries.some(entry =>
          entry.key === matchedEntry.key || entry.key === key,
        )
        if (!stillOwned) {
          workingOwned.splice(matchedIndex, 1)
          lostByKey.set(matchedEntry.key, {
            item: delta.item.trim(),
            chapter: sourceChapter,
            op: delta.op,
            ...(quoteText ? { quote: quoteText } : {}),
          })
        }
      }
    }
  }

  for (const entry of parseInventoryList(lastNonEmptyValue)) {
    currentOwnedKeys.add(entry.key)
  }

  return [...lostByKey.entries()]
    .filter(([key]) => !currentOwnedKeys.has(key))
    .map(([, record]) => record)
    .sort((left, right) => right.chapter - left.chapter || left.item.localeCompare(right.item))
}
