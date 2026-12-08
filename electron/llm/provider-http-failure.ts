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
const KEY_SHAPES = /(?<![A-Za-z0-9])(?:sk-[\w-]{20,}|AIza[\w-]{30,})/gu

type Range = readonly [start: number, end: number]

function* shapeRanges(text: string): Generator<Range> {
  for (const match of text.matchAll(KEY_SHAPES)) {
    if (!match[0].startsWith('sk-') || /\d/u.test(match[0])) yield [match.index, match.index + match[0].length]
  }
}

function* profileKeyRanges(text: string, key: string): Generator<Range> {
  if (!key) return
  const standalone = (at: number, end: number) => !KEY_CHAR.test(text[at - 1] ?? '') && !KEY_CHAR.test(text[end] ?? '')
  for (let at = text.indexOf(key); at >= 0;) {
    const end = at + key.length
    const masked = key.length >= MIN_ANYWHERE_PROFILE_KEY_LENGTH || standalone(at, end)
    if (masked) yield [at, end]
    at = text.indexOf(key, masked ? end : at + 1)
  }
}

function* byStart(left: Iterator<Range>, right: Iterator<Range>): Generator<Range> {
  let a = left.next()
  let b = right.next()
  while (!a.done || !b.done) {
    if (b.done || (!a.done && a.value[0] <= b.value[0])) {
      yield a.value
      a = left.next()
    } else {
      yield b.value
      b = right.next()
    }
  }
}

function maskedText(text: string, key: string): string {
  let shown = ''
  let cursor = 0
  for (const [start, end] of byStart(shapeRanges(text), profileKeyRanges(text, key))) {
    if (start >= cursor) shown += `${text.slice(cursor, start)}${KEY_MASK}`
    cursor = Math.max(cursor, end)
  }
  return shown + text.slice(cursor)
}

function maskedJson(value: unknown, key: string): unknown {
  if (typeof value === 'string') return maskedText(value, key)
  if (Array.isArray(value)) return value.map(item => maskedJson(item, key))
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [maskedText(name, key), maskedJson(item, key)]))
  return value
}

function withoutKeys(text: string, apiKey: string): string {
  const key = apiKey.trim()
  const data = parsedJson(text)
  if (data === undefined) return maskedText(text, key)
  const masked = JSON.stringify(maskedJson(data, key))
  return masked === JSON.stringify(data) ? text : masked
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
