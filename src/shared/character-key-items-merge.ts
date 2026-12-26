export const CHARACTER_KEY_ITEMS_MAX_CHARS = 400

export const KEY_ITEM_DELTA_OPS = ['acquire', 'consume', 'update', 'remove'] as const
export type KeyItemDeltaOp = typeof KEY_ITEM_DELTA_OPS[number]

export interface CharacterKeyItemDelta {
  op: KeyItemDeltaOp
  item: string
  detail?: string
}

const VALID_OPS = new Set<string>(KEY_ITEM_DELTA_OPS)
const EMPTY_PLACEHOLDERS = new Set(['无', '暂无', '空', 'none', 'n/a', 'null', '-', '—', '无。', '暂无。'])
const CJK_PATTERN = /[\u3400-\u9fff]/u

interface InventoryItem {
  item: string
  detail?: string
  key: string
  rawKey: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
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
    if (!item) throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
    let detail: string | undefined
    if (entry.detail !== undefined && entry.detail !== null) {
      if (typeof entry.detail !== 'string') throw new Error('FINALIZED_CHARACTER_FIELD_INVALID')
      const trimmed = entry.detail.trim()
      if (trimmed) detail = trimmed
    }
    deltas.push({
      op: entry.op as KeyItemDeltaOp,
      item,
      ...(detail ? { detail } : {}),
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
  return normalizeItemKey(value.replace(/\s*（\s*/gu, ' (').replace(/\s*）\s*/gu, ')'))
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

function parseInventoryEntry(token: string): InventoryItem | null {
  const trimmed = token.trim()
  if (!trimmed) return null
  const quotedMatch = /^"((?:\\.|[^"\\])*)"(?:\s*[（(]([^）)]+)[）)])?[。；;]*$/u.exec(trimmed)
  if (quotedMatch) {
    const item = unquoteItemName(quotedMatch[1]!).trim()
    if (!item || EMPTY_PLACEHOLDERS.has(item.toLocaleLowerCase('en-US'))) return null
    const detail = quotedMatch[2]?.trim() || undefined
    const key = normalizeItemKey(item)
    return {
      item,
      ...(detail ? { detail } : {}),
      key,
      rawKey: detail ? normalizeItemKey(`${item} (${detail})`) : key,
    }
  }
  const cleaned = trimmed.replace(/[。；;]+$/u, '').trim()
  if (!cleaned || EMPTY_PLACEHOLDERS.has(cleaned.toLocaleLowerCase('en-US'))) return null
  const match = /^(.+?)\s*[（(]([^）)]+)[）)]$/u.exec(cleaned)
  if (match) {
    const item = match[1]!.trim()
    const detail = match[2]!.trim()
    if (!item) return null
    return {
      item,
      ...(detail ? { detail } : {}),
      key: normalizeItemKey(item),
      rawKey: normalizeParenRawKey(cleaned),
    }
  }
  const key = normalizeItemKey(cleaned)
  return { item: cleaned, key, rawKey: key }
}

function preferChineseFormatting(baseline: string, entries: readonly InventoryItem[]): boolean {
  if (baseline.includes('、') || baseline.includes('（') || CJK_PATTERN.test(baseline)) return true
  return entries.some(entry => CJK_PATTERN.test(entry.item) || (entry.detail ? CJK_PATTERN.test(entry.detail) : false))
}

function formatEntry(entry: InventoryItem, chinese: boolean): string {
  const formattedItem = needsQuoting(entry.item) ? quoteItemName(entry.item) : entry.item
  if (!entry.detail) return formattedItem
  return chinese ? `${formattedItem}（${entry.detail}）` : `${formattedItem} (${entry.detail})`
}

export function applyKeyItemsDelta(
  baseline: string,
  deltas: readonly CharacterKeyItemDelta[],
): string {
  const entries: InventoryItem[] = []
  for (const token of splitTopLevelItems(baseline)) {
    const parsed = parseInventoryEntry(token)
    if (!parsed) continue
    const existing = entries.findIndex(item => item.rawKey === parsed.rawKey)
    if (existing >= 0) entries[existing] = parsed
    else entries.push(parsed)
  }

  for (const delta of deltas) {
    const item = delta.item.trim()
    if (!item) continue
    const key = normalizeItemKey(item)
    const parenRawKey = normalizeParenRawKey(item)
    const exactRawIndex = entries.findIndex(entry => entry.rawKey === key)
    const rawIndex = exactRawIndex >= 0
      ? exactRawIndex
      : parenRawKey !== key
        ? entries.findIndex(entry => entry.rawKey === parenRawKey)
        : -1
    const index = rawIndex >= 0 ? rawIndex : entries.findIndex(entry => entry.key === key)
    if (delta.op === 'consume' || delta.op === 'remove') {
      if (index >= 0) entries.splice(index, 1)
      continue
    }
    if (index >= 0) {
      const matched = entries[index]!
      const matchedByRawName = rawIndex >= 0 && matched.key !== key
      const nextItem = matchedByRawName ? item : matched.item
      const nextDetail = matchedByRawName
        ? delta.detail
        : delta.detail !== undefined
          ? delta.detail
          : matched.detail
      entries[index] = {
        item: nextItem,
        ...(nextDetail ? { detail: nextDetail } : {}),
        key,
        rawKey: nextDetail ? normalizeItemKey(`${nextItem} (${nextDetail})`) : key,
      }
    } else {
      entries.push({
        item,
        ...(delta.detail ? { detail: delta.detail } : {}),
        key,
        rawKey: delta.detail ? normalizeItemKey(`${item} (${delta.detail})`) : key,
      })
    }
  }

  if (entries.length === 0) return ''
  const chinese = preferChineseFormatting(baseline, entries)
  const separator = chinese ? '、' : ', '
  return entries.map(entry => formatEntry(entry, chinese)).join(separator)
}
