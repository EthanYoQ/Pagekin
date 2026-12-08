import type { LLMResponse } from './provider.interface'

const SHOWN_BODY_LIMIT = 2_000

type JsonRecord = Record<string, unknown>

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function shown(body: string): string {
  const text = body.trim()
  if (text.length <= SHOWN_BODY_LIMIT) return text
  const cut = SHOWN_BODY_LIMIT - 1
  const end = /[\uD800-\uDBFF]/u.test(text[cut - 1]!) ? cut - 1 : cut
  return `${text.slice(0, end)}…`
}

function parsedJson(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

const KEY_MASK = '***'
const MIN_ANYWHERE_PROFILE_KEY_LENGTH = 8
const KEY_CHAR = /^[\w-]$/u
const AFTER_JSON_ESCAPE = /\\(?:[nrtbf]|u[\dA-Fa-f]{4})$/u
const KEY_SHAPES = /(?:\b|(?<=\\[nrtbf]|\\u[\dA-Fa-f]{4}))(?:sk-[\w-]{20,}|AIza[\w-]{30,})/gu

function keyRanges(text: string, apiKey: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  for (const match of text.matchAll(KEY_SHAPES)) {
    if (!match[0].startsWith('sk-') || /\d/u.test(match[0])) ranges.push([match.index, match.index + match[0].length])
  }
  const key = apiKey.trim()
  if (!key) return ranges.sort((a, b) => a[0] - b[0])
  const standalone = (at: number, end: number) => (!KEY_CHAR.test(text[at - 1] ?? '') || AFTER_JSON_ESCAPE.test(text.slice(Math.max(0, at - 6), at)))
    && !KEY_CHAR.test(text[end] ?? '')
  for (const literal of new Set([key, JSON.stringify(key).slice(1, -1)])) {
    for (let at = text.indexOf(literal); at >= 0; at = text.indexOf(literal, at + 1)) {
      const end = at + literal.length
      if (key.length >= MIN_ANYWHERE_PROFILE_KEY_LENGTH || standalone(at, end)) ranges.push([at, end])
    }
  }
  return ranges.sort((a, b) => a[0] - b[0])
}

function withoutKeys(text: string, apiKey: string): string {
  let shown = ''
  let cursor = 0
  for (const [start, end] of keyRanges(text, apiKey)) {
    if (start >= cursor) shown += `${text.slice(cursor, start)}${KEY_MASK}`
    cursor = Math.max(cursor, end)
  }
  return shown + text.slice(cursor)
}

export function requestFailed(status: number, body: string, apiKey: string): LLMResponse {
  return { success: false, content: '', finishReason: 'error', error: 'LLM_REQUEST_FAILED', httpFailure: { status, body: shown(withoutKeys(body, apiKey)) } }
}

export async function readProviderJson(res: Response, apiKey: string): Promise<{ ok: true; data: JsonRecord } | { ok: false; failure: LLMResponse }> {
  const body = await res.text()
  const data = parsedJson(body)
  const error = isRecord(data) ? data.error : undefined
  const detail = errorDetail(error)
  if (res.ok && isRecord(data) && detail === null) return { ok: true, data }
  const describes = typeof error === 'string' || typeof error === 'object'
  const shownDetail = detail !== null && describes && body.trim().length > SHOWN_BODY_LIMIT ? detail : body
  return { ok: false, failure: requestFailed(res.status, shownDetail, apiKey) }
}

function errorDetail(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null
  if (!value) return null
  if (typeof value === 'object' && Object.keys(value).length === 0) return null
  return JSON.stringify(value)
}
