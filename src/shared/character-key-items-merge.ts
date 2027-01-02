import { FORBIDDEN_ITEM_CHARS } from './key-item-name-rule'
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

const KEY_ITEM_OP_ALIASES: ReadonlyMap<string, KeyItemDeltaOp> = new Map<string, KeyItemDeltaOp>([
  ...KEY_ITEM_DELTA_OPS.map(op => [op, op] as const),
  ['add', 'acquire'],
  ['gain', 'acquire'],
  ['lose', 'remove'],
  ['drop', 'remove'],
])
const EMPTY_PLACEHOLDERS = new Set(['无', '暂无', '空', 'none', 'n/a', 'null', '-', '—', '无。', '暂无。'])
const CJK_PATTERN = /[\u3400-\u9fff]/u
const ASCII_TERM_PATTERN = /^[A-Za-z0-9 _'-]+$/u
const ASCII_UNIT_PATTERN = /^[A-Za-z]/u
const MAX_SAFE_QUANTITY = 1_000_000_000
const QUANTITY_SCALE = 1_000_000n
const MAX_SCALED_QUANTITY = BigInt(MAX_SAFE_QUANTITY) * QUANTITY_SCALE
const DECIMAL_NUMBER_PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u
const GROUPED_DECIMAL_PATTERN = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u
const MAX_UNIT_LENGTH = 48
const UNIT_START_SOURCE = '[^\\p{Nd}\\s.,+、，,;；：:—\\-()（）【】\\[\\]\\r\\n"]'
const UNIT_REST_SOURCE = '[^\\p{Nd}\\s、，,;；：:—\\-()（）【】\\[\\]\\r\\n"]*'
const UNIT_SEGMENT_SOURCE = '[^\\p{Nd}\\s、，,;；：:—\\-()（）【】\\[\\]\\r\\n"]+'
const UNIT_PATTERN_SOURCE = `${UNIT_START_SOURCE}${UNIT_REST_SOURCE}(?:\\s+${UNIT_SEGMENT_SOURCE})*`
const VALID_UNIT_PATTERN = new RegExp(`^${UNIT_PATTERN_SOURCE}$`, 'u')
const LEGACY_VALID_UNIT_PATTERN = new RegExp(`^${UNIT_PATTERN_SOURCE.replaceAll('\\p{Nd}', '\\d')}$`, 'u')
const QUANTITY_DETAIL_PATTERN = new RegExp(
  `^((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?)\\s*(?:(${UNIT_PATTERN_SOURCE}))?(?:\\s*(?:[，,;；：:—-]\\s*(.+)|[（(]\\s*(.+)\\s*[）)]))?$`,
  'u',
)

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

function canonicalizeUnit(unit: string | undefined): string | undefined {
  if (unit === undefined) return undefined
  const collapsed = unit.trim().replace(/\s+/gu, ' ')
  return collapsed || undefined
}

function isValidUnit(unit: string | undefined): boolean {
  if (unit === undefined) return true
  const canonical = canonicalizeUnit(unit)
  if (!canonical) return true
  return [...canonical].length <= MAX_UNIT_LENGTH && VALID_UNIT_PATTERN.test(canonical)
}

function normalizeUnit(unit: string | undefined): string | undefined {
  const canonical = canonicalizeUnit(unit)
  if (!canonical) return undefined
  return canonical.toLocaleLowerCase('en-US')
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
  const unit = canonicalizeUnit(match[2])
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
  const safeUnit = unit && isValidUnit(unit) ? canonicalizeUnit(unit) : undefined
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

export class FinalizedKeyItemSeparatorError extends Error {
  constructor(readonly updateIndex: number, readonly itemIndex: number, readonly separator: string) {
    super('FINALIZED_CHARACTER_FIELD_INVALID')
  }
}

export class FinalizedKeyItemFieldError extends Error {
  constructor(readonly updateIndex: number, readonly itemIndex: number, readonly field: string, readonly detail: string) {
    super('FINALIZED_CHARACTER_FIELD_INVALID')
  }
}

function failKeyItemField(updateIndex: number | undefined, itemIndex: number, field: string, detail: string): never {
  if (updateIndex !== undefined) throw new FinalizedKeyItemFieldError(updateIndex, itemIndex, field, detail)
  throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
}

function parseDeltaScaled(raw: unknown): bigint | undefined | null {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'number') return toScaledQuantity(raw)
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return parseDecimalStringToScaled(GROUPED_DECIMAL_PATTERN.test(trimmed) ? trimmed.replace(/,/gu, '') : trimmed)
}

const ALLOWED_KEY_ITEM_DELTA_KEYS = new Set(['op', 'item', 'detail', 'quantity', 'delta', 'unit'])
const UNICODE_DIGIT_PATTERN = /\p{Nd}/u
const CN_CLAUSE_SPLIT_PATTERN = /[，,；;。！？!?\r\n]+/u
const CN_TOTAL_EXHAUSTION_PATTERN = /(?:全部|尽数|彻底|完全|不剩|没剩|不留|没留|全无|用尽|耗尽|用光|花光|烧光|烧尽|清空|归零|全毁|全失|用完|尽失|无存|不存)/u
const CN_NUMERAL_LEAD_CHARS = '一二两俩三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾'
const CN_NUMERAL_BODY_CHARS = `${CN_NUMERAL_LEAD_CHARS}零〇`
const CN_CARDINAL_SOURCE = `(?:零点[${CN_NUMERAL_BODY_CHARS}]+|[${CN_NUMERAL_LEAD_CHARS}][${CN_NUMERAL_BODY_CHARS}]*(?:点[${CN_NUMERAL_BODY_CHARS}]+)?(?:[余多来几])?)`
const CN_APPROX_COUNT_SOURCE = `(?:半|[几数](?:[十百千万亿][余多来]?)?|${CN_CARDINAL_SOURCE})`
const CN_LOSS_VERB_PREFIX_SOURCE = [
  '(?:(?:已经|已|一口气|大约|大概|约莫|约|共计|总共|一共|共|仅|只|还|又|再)\\s*)?',
  '(?:',
  '(?:失去|丢失|遗失|丢掉|丢弃|消耗|耗去|耗掉|用掉|用去|服用|服下|吃掉|吃下|喝掉|喝下|花掉|花费|付出|支付|扣除|扣掉|扣去|减去|减少|给出|交出|送出|赠出|卖出|换出|使用|动用|损失|折损|损毁|毁掉|毁去|碎掉|烧掉|剩余|剩下|余下|仅剩|仅余|剩)了?',
  '|(?:丢了|少了|缺了|掉了|用了|花了|耗了|扣了|付了|吃了|喝了|卖了|送了|换了|给了)',
  ')\\s*',
].join('')
const CN_OPTIONAL_PREFIX_SOURCE = `(?:${CN_LOSS_VERB_PREFIX_SOURCE})?(?:(?:大约|大概|约莫|约|将近|近|共计|总共|一共|共|仅|只)\\s*)?`
const CN_PARTIAL_WORD_SOURCE = '(?:一部分|一点点|一点儿|一点|一半|半数|大半|小半|过半|多半|部分|少量|少许|若干|些许|少数|一些|一批)'
const CN_FRACTION_SOURCE = `[${CN_NUMERAL_LEAD_CHARS}][${CN_NUMERAL_BODY_CHARS}]*分之[${CN_NUMERAL_LEAD_CHARS}][${CN_NUMERAL_BODY_CHARS}]*`
const CN_UNIT_OR_RESOURCE_SOURCE = [
  '银两', '银子', '银币', '金币', '铜板', '铜钱', '灵石', '晶石', '元石', '信用点', '积分', '功德', '符箓', '丹药',
  '枚', '颗', '粒', '瓶', '罐', '盒', '袋', '包', '箱', '桶', '匣', '坛', '壶', '碗', '杯',
  '张', '页', '卷', '册', '本', '把', '根', '支', '条', '块', '片', '件', '个', '副', '双', '只', '口(?!气)', '滴',
  '份', '组', '套', '批', '串', '束', '捆', '锭', '株', '棵', '剂', '朵',
  '点', '元', '两', '斤', '克', '钱', '贯', '文', '成',
  '银', '金', '符', '丹', '药', '丸', '散',
].join('|')
const CN_STANDALONE_QUANTITY_PATTERN = new RegExp(`^${CN_OPTIONAL_PREFIX_SOURCE}${CN_APPROX_COUNT_SOURCE}$`, 'u')
const CN_ANCHORED_QUANTITY_PATTERN = new RegExp(
  `^${CN_OPTIONAL_PREFIX_SOURCE}(?:${CN_PARTIAL_WORD_SOURCE}|${CN_FRACTION_SOURCE}|${CN_APPROX_COUNT_SOURCE}\\s*(?:${CN_UNIT_OR_RESOURCE_SOURCE}))(.*)$`,
  'u',
)
const CN_SHORT_ITEM_TAIL_PATTERN = /^[\u3400-\u9fff]{1,8}$/u
const CN_NARRATIVE_TAIL_PATTERN = /(?:在|被|遭|由|于|已|曾|将|却|但|而|化作|化为|化成|交由|交给|挡下|抵挡|掉进|掉入|落入|沉入|断成|断为|碎成|碎为|夺走|抢走|叼走|拿走|吞下|咬碎|劈毁|劈碎|烧毁|烧了|折断|扯断|打碎|毁掉|毁去|遗失|损毁|弃置|保管|失落|碎裂|风化|消散|破损)/u

function unwrapBalancedParens(value: string): string {
  let current = value.trim()
  while (current) {
    const inner = extractSingleBalancedParenGroup(current)
    if (inner === null || inner === current) break
    current = inner
  }
  return current
}

function isShortItemNameTail(rawTail: string): boolean {
  const trimmed = rawTail.trim()
  if (!trimmed) return true
  const withoutParen = trimmed.replace(/\s*(?:\([^()（）]{1,12}\)|（[^()（）]{1,12}）)$/u, '').trim()
  if (!withoutParen) return true
  const normalized = withoutParen.startsWith('的') ? withoutParen.slice(1).trim() : withoutParen
  if (!normalized || !CN_SHORT_ITEM_TAIL_PATTERN.test(normalized)) return false
  return !CN_NARRATIVE_TAIL_PATTERN.test(normalized)
}

function hasAmbiguousLossQuantityClause(rawClause: string): boolean {
  const clause = unwrapBalancedParens(rawClause)
  if (!clause) return false
  if (CN_TOTAL_EXHAUSTION_PATTERN.test(clause)) return false
  if (CN_STANDALONE_QUANTITY_PATTERN.test(clause)) return true
  const match = CN_ANCHORED_QUANTITY_PATTERN.exec(clause)
  if (!match) return false
  return isShortItemNameTail(match[1] ?? '')
}

function hasAmbiguousLossQuantity(text: string): boolean {
  if (UNICODE_DIGIT_PATTERN.test(text)) return true
  const unwrapped = unwrapBalancedParens(text)
  if (!unwrapped) return false
  for (const rawClause of unwrapped.split(CN_CLAUSE_SPLIT_PATTERN)) {
    if (hasAmbiguousLossQuantityClause(rawClause)) return true
  }
  return false
}

const SAFE_STANDALONE_UNITS = new Set(['两', '千克'])

function hasEmbeddedUnitQuantity(unit: string): boolean {
  return !SAFE_STANDALONE_UNITS.has(unit) && hasAmbiguousLossQuantity(unit)
}
const isPopulatedUnknown = (value: unknown): boolean => value != null && (typeof value !== 'string' || value.trim() !== '')
const isLegacyValidUnit = (canonical: string): boolean => [...canonical].length <= MAX_UNIT_LENGTH && LEGACY_VALID_UNIT_PATTERN.test(canonical)

function isNumericDetail(value: string): boolean {
  const normalized = value.replace(/[０-９＋－．，]/gu, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
  const target = extractSingleBalancedParenGroup(normalized) || normalized
  return DECIMAL_NUMBER_PATTERN.test(target) || GROUPED_DECIMAL_PATTERN.test(target)
    || parseQuantityDetailScaled(target) !== null || (/^[+-]\d/u.test(target) && parseQuantityDetailScaled(target.slice(1)) !== null)
}

function splitAnnotatedUnit(canonical: string): { unit: string; note: string } | null {
  const split = splitTrailingDetail(canonical)
  const mainUnit = split ? canonicalizeUnit(split.item) : undefined
  const rawNote = split && mainUnit && isValidUnit(mainUnit) ? sanitizeDetail(split.detail) : undefined
  if (!mainUnit || !rawNote) return null
  return { unit: mainUnit, note: isNumericDetail(rawNote) ? (CJK_PATTERN.test(rawNote) ? `（${rawNote}）` : `(${rawNote})`) : rawNote }
}

const mergeDegradedUnit = (detail: string | undefined, unit: string): string =>
  !detail ? unit : detail.includes(unit) ? detail : `${detail}${CJK_PATTERN.test(detail) || CJK_PATTERN.test(unit) ? '；' : '; '}${unit}`

export function parseKeyItemsDelta(
  raw: unknown,
  updateIndex?: number,
  options?: { legacySealedReplay?: boolean },
): CharacterKeyItemDelta[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length > 200) failKeyItemField(updateIndex, -1, 'keyItemsDelta', 'must be an array of at most 200 entries')
  const deltas: CharacterKeyItemDelta[] = []
  for (const [itemIndex, entry] of raw.entries()) {
    if (!isRecord(entry)) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}]`, 'entry must be an object')
    const rawOp = typeof entry.op === 'string' ? entry.op.trim().toLowerCase() : undefined
    const op = rawOp ? KEY_ITEM_OP_ALIASES.get(rawOp) : undefined
    if (!op) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].op`, 'unsupported op')
    if (typeof entry.item !== 'string') failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].item`, 'item must be a string')
    const item = entry.item.trim()
    const separator = item.match(FORBIDDEN_ITEM_CHARS)?.[0]
    if (separator && updateIndex !== undefined) throw new FinalizedKeyItemSeparatorError(updateIndex, itemIndex, separator)
    if (!item || separator) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].item`, 'item name is empty or contains a forbidden separator')
    const unknownKey = !options?.legacySealedReplay ? Object.keys(entry).find(key => !ALLOWED_KEY_ITEM_DELTA_KEYS.has(key) && isPopulatedUnknown(entry[key])) : undefined
    if (unknownKey) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].${unknownKey}`, 'unknown field on keyItemsDelta entry')
    let quantity: number | undefined
    const scaledQty = parseDeltaScaled(entry.quantity)
    if (scaledQty === null) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].quantity`, 'quantity must be a valid number in range')
    if (scaledQty !== undefined) {
      if (scaledQty < 0n || (op === 'acquire' && scaledQty <= 0n)) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].quantity`, 'quantity is out of valid range')
      quantity = Number(formatScaledQuantity(scaledQty))
    }
    let delta: number | undefined
    const scaledDelta = parseDeltaScaled(entry.delta)
    if (scaledDelta === null) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].delta`, 'delta must be a valid number in range')
    if (scaledDelta !== undefined) {
      if (op === 'acquire' && scaledDelta <= 0n) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].delta`, 'delta is out of valid range')
      delta = Number(formatScaledQuantity(scaledDelta))
    }
    const hasNumericAmount = quantity !== undefined || delta !== undefined
    const rejectAmbiguousNumericLoss = (op === 'consume' || op === 'remove') && !hasNumericAmount && !options?.legacySealedReplay
    const numericLossDetail = op === 'remove' ? 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta' : 'consume numeric detail requires explicit quantity or delta'
    if (op === 'remove' && hasNumericAmount && !options?.legacySealedReplay) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].op`, 'remove/lose/drop cannot carry quantity or delta; use consume instead')
    let detail: string | undefined
    if (entry.detail !== undefined && entry.detail !== null) {
      if (typeof entry.detail === 'number' && Number.isFinite(entry.detail)) {
        if (rejectAmbiguousNumericLoss) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].detail`, numericLossDetail)
        detail = String(entry.detail)
      } else if (typeof entry.detail === 'string') {
        const trimmed = entry.detail.trim()
        if (trimmed) {
          if (rejectAmbiguousNumericLoss && hasAmbiguousLossQuantity(trimmed)) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].detail`, numericLossDetail)
          detail = trimmed
        }
      } else {
        failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].detail`, 'detail must be a string or finite number')
      }
    }
    let unit: string | undefined
    if (entry.unit !== undefined && entry.unit !== null) {
      if (typeof entry.unit !== 'string') failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].unit`, 'unit must be a string')
      const canonical = canonicalizeUnit(entry.unit)
      if (canonical) {
        if (isValidUnit(canonical) || (options?.legacySealedReplay && isLegacyValidUnit(canonical))) {
          if (rejectAmbiguousNumericLoss && hasEmbeddedUnitQuantity(canonical)) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].unit`, numericLossDetail)
          unit = canonical
        } else if (!FORBIDDEN_ITEM_CHARS.test(canonical) && hasBalancedDelimiters(canonical)) {
          const annotated = splitAnnotatedUnit(canonical)
          if (annotated) {
            if (rejectAmbiguousNumericLoss && (hasEmbeddedUnitQuantity(annotated.unit) || hasAmbiguousLossQuantity(annotated.note))) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].unit`, numericLossDetail)
            unit = annotated.unit
            detail = mergeDegradedUnit(detail, annotated.note)
          } else if (!hasNumericAmount) {
            const degraded = sanitizeDetail(canonical)
            if (rejectAmbiguousNumericLoss && degraded && hasAmbiguousLossQuantity(degraded)) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].unit`, numericLossDetail)
            if (!degraded || isNumericDetail(degraded)) failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].unit`, 'invalid unit cannot be safely downgraded')
            detail = mergeDegradedUnit(detail, degraded)
          } else {
            failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].unit`, 'invalid unit for numeric quantity or delta')
          }
        } else {
          failKeyItemField(updateIndex, itemIndex, `keyItemsDelta[${itemIndex}].unit`, 'unit contains forbidden separator or unbalanced delimiters')
        }
      }
    }
    deltas.push({ op, item, ...(detail ? { detail } : {}), ...(quantity !== undefined ? { quantity } : {}), ...(delta !== undefined ? { delta } : {}), ...(unit ? { unit } : {}) })
  }
  return deltas.length > 0 ? deltas : undefined
}

export function splitTopLevelItems(raw: string): string[] {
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

function findInventoryIndex(
  entries: readonly InventoryItem[],
  item: string,
  allowLegacyRaw: boolean,
): { index: number; matchedByLegacyRaw: boolean } {
  const key = normalizeItemKey(item)
  const parenRawKey = normalizeParenRawKey(item)
  const keyIndex = entries.findIndex(entry => entry.key === key)
  if (keyIndex >= 0) return { index: keyIndex, matchedByLegacyRaw: false }
  if (!allowLegacyRaw) return { index: -1, matchedByLegacyRaw: false }
  const legacyRawIndex = entries.findIndex(entry => !entry.quoted && (
    entry.rawKey === key
    || entry.rawKey === parenRawKey
    || entry.legacyRawKeys?.has(key)
    || entry.legacyRawKeys?.has(parenRawKey)
  ))
  return { index: legacyRawIndex, matchedByLegacyRaw: legacyRawIndex >= 0 }
}

type SingleDeltaOutcome =
  | { kind: 'ignored' }
  | { kind: 'unmatched-update' }
  | { kind: 'removed'; entry: InventoryItem }
  | { kind: 'partially-consumed'; entry: InventoryItem }
  | { kind: 'updated'; entry: InventoryItem }
  | { kind: 'acquired'; entry: InventoryItem }

function applySingleKeyItemDelta(
  entries: InventoryItem[],
  delta: CharacterKeyItemDelta,
  baseline: string,
  chineseHint: boolean,
): SingleDeltaOutcome {
  const item = delta.item.replace(/[\r\n]+/gu, ' ').trim()
  if (!item) return { kind: 'ignored' }
  if (!isValidUnit(delta.unit)) return { kind: 'ignored' }
  const key = normalizeItemKey(item)
  const { index, matchedByLegacyRaw } = findInventoryIndex(entries, item, delta.op !== 'acquire')

  if (delta.op === 'remove') {
    if (index < 0) return { kind: 'ignored' }
    const [removed] = entries.splice(index, 1)
    return { kind: 'removed', entry: removed! }
  }

  if (delta.op === 'consume') {
    if (index < 0) return { kind: 'ignored' }
    const matched = entries[index]!
    const existingParsed = parseQuantityDetailScaled(matched.detail)
    const detailParsed = parseQuantityDetailScaled(delta.detail)
    const incomingUnit = canonicalizeUnit(delta.unit) || detailParsed?.unit
    const hasNumericAmount = delta.delta !== undefined || delta.quantity !== undefined
    if (!hasNumericAmount) {
      if (unitsConflict(existingParsed?.unit, incomingUnit)) return { kind: 'ignored' }
      const [removed] = entries.splice(index, 1)
      return { kind: 'removed', entry: removed! }
    }
    const deltaScaled = delta.delta !== undefined ? toScaledQuantity(delta.delta) : undefined
    if (delta.delta !== undefined && deltaScaled === null) return { kind: 'ignored' }
    const qtyScaled = delta.quantity !== undefined ? toScaledQuantity(delta.quantity) : undefined
    if (delta.quantity !== undefined && (qtyScaled === null || qtyScaled! < 0n)) return { kind: 'ignored' }
    if (!existingParsed) return { kind: 'ignored' }
    if (unitsConflict(existingParsed.unit, incomingUnit)) return { kind: 'ignored' }
    const numericChange = deltaScaled !== undefined
      ? (deltaScaled! < 0n ? deltaScaled! : -deltaScaled!)
      : -qtyScaled!
    const nextScaled = addScaledQuantities(existingParsed.scaled, numericChange)
    if (nextScaled === null) return { kind: 'ignored' }
    if (nextScaled > 0n) {
      const unit = canonicalizeUnit(delta.unit) || existingParsed.unit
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
        return { kind: 'partially-consumed', entry: candidate }
      }
      return { kind: 'ignored' }
    }
    const [removed] = entries.splice(index, 1)
    return { kind: 'removed', entry: removed! }
  }

  if (delta.op === 'update') {
    if (index < 0) return { kind: 'unmatched-update' }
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
      return { kind: 'updated', entry: candidate }
    }
    return { kind: 'ignored' }
  }

  if (delta.quantity !== undefined && (!isValidFiniteQuantity(delta.quantity) || delta.quantity <= 0)) {
    return { kind: 'ignored' }
  }
  if (delta.delta !== undefined && (!isValidFiniteDelta(delta.delta) || delta.delta <= 0)) {
    return { kind: 'ignored' }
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
      return { kind: 'acquired', entry: candidate }
    }
    return { kind: 'ignored' }
  }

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
    return { kind: 'acquired', entry: candidate }
  }
  return { kind: 'ignored' }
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
    const outcome = applySingleKeyItemDelta(entries, delta, baseline, chineseHint)
    if (outcome.kind === 'unmatched-update') {
      unmatchedUpdates.push({ delta, reason: 'not-owned' })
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
  const hasNewline = /[\r\n]/u.test(rawKeyItems)
  if (!hasNewline && codePointLength(normalized) <= maxChars) return normalized

  const entries: InventoryItem[] = []
  for (const parsed of parseInventoryList(rawKeyItems)) {
    const item = parsed.item.replace(/\s+/gu, ' ').trim()
    if (!item) continue
    const detail = parsed.detail?.replace(/\s+/gu, ' ').trim() || undefined
    const key = normalizeItemKey(item)
    entries.push({
      item,
      ...(detail ? { detail } : {}),
      key,
      rawKey: detail ? normalizeParenRawKey(`${item} (${detail})`) : key,
      quoted: parsed.quoted,
    })
  }
  if (entries.length <= 1) {
    return codePointLength(normalized) <= maxChars ? normalized : sliceCodePoints(normalized, maxChars)
  }

  const chinese = options.language === 'en-US'
    ? false
    : options.language === 'zh-CN'
      ? true
      : preferChineseFormatting(normalized, entries)
  const separator = chinese ? '、' : ', '

  if (hasNewline) {
    const joined = entries.map(entry => formatEntry(entry, chinese)).join(separator)
    if (codePointLength(joined) <= maxChars) return joined
  }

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
    value?: string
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
    const ownedAtNode = node.value !== undefined ? parseInventoryList(node.value) : null
    for (let i = deltas.length - 1; i >= 0; i -= 1) {
      const delta = deltas[i]!
      if (delta.op === 'remove') continue
      let itemName = delta.item.trim()
      if (delta.op === 'consume') {
        const hasNumericAmount = delta.delta !== undefined || delta.quantity !== undefined
        if (!hasNumericAmount) continue
        if (ownedAtNode !== null) {
          const { index } = findInventoryIndex(ownedAtNode, delta.item, true)
          if (index < 0) continue
          itemName = ownedAtNode[index]!.item
        }
      }
      const key = normalizeItemKey(itemName)
      if (!key || seen.has(key)) continue
      seen.add(key)
      names.push(itemName)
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
    const beforeBaseline = lastNonEmptyValue
    lastNonEmptyValue = node.value
    if (!node.keyItemsDelta?.length) {
      ownedEntries = parsedNodeEntries
      for (const entry of parsedNodeEntries) {
        lostByKey.delete(entry.key)
      }
      continue
    }
    const sourceChapter = node.provenance.source?.chapterNumber ?? node.effectiveChapter
    const quoteText = node.quote?.text?.trim() || undefined
    const workingOwned: InventoryItem[] = beforeEntries.map(entry => ({
      ...entry,
      ...(entry.legacyRawKeys ? { legacyRawKeys: new Set(entry.legacyRawKeys) } : {}),
    }))
    const chineseHint = preferChineseFormatting(beforeBaseline, workingOwned)
      || node.keyItemsDelta.some(delta =>
        CJK_PATTERN.test(delta.item)
        || (delta.detail ? CJK_PATTERN.test(delta.detail) : false)
        || (delta.unit ? CJK_PATTERN.test(delta.unit) : false),
      )
    for (const delta of node.keyItemsDelta) {
      const outcome = applySingleKeyItemDelta(workingOwned, delta, beforeBaseline, chineseHint)
      if (outcome.kind === 'acquired') {
        lostByKey.delete(outcome.entry.key)
      } else if (outcome.kind === 'removed' && (delta.op === 'remove' || delta.op === 'consume')) {
        const stillOwned = parsedNodeEntries.some(entry => entry.key === outcome.entry.key)
        if (!stillOwned) {
          lostByKey.set(outcome.entry.key, {
            item: outcome.entry.item,
            chapter: sourceChapter,
            op: delta.op,
            ...(quoteText ? { quote: quoteText } : {}),
          })
        }
      }
    }
    const legacyByKey = new Map<string, Set<string>>()
    for (const entry of workingOwned) {
      if (entry.quoted) continue
      const set = legacyByKey.get(entry.key) ?? new Set<string>()
      set.add(entry.rawKey)
      if (entry.legacyRawKeys) {
        for (const legacyKey of entry.legacyRawKeys) set.add(legacyKey)
      }
      legacyByKey.set(entry.key, set)
    }
    ownedEntries = parsedNodeEntries.map(entry => {
      if (entry.quoted) return entry
      const legacyRawKeys = legacyByKey.get(entry.key)
      return legacyRawKeys?.size ? { ...entry, legacyRawKeys: new Set(legacyRawKeys) } : entry
    })
  }

  for (const entry of parseInventoryList(lastNonEmptyValue)) {
    currentOwnedKeys.add(entry.key)
  }

  return [...lostByKey.entries()]
    .filter(([key]) => !currentOwnedKeys.has(key))
    .map(([, record]) => record)
    .sort((left, right) => right.chapter - left.chapter || left.item.localeCompare(right.item))
}
