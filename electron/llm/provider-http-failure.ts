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

export function requestFailed(status: number, body: string): LLMResponse {
  return { success: false, content: '', finishReason: 'error', error: 'LLM_REQUEST_FAILED', httpFailure: { status, body: shown(body) } }
}

export async function readProviderJson(res: Response): Promise<{ ok: true; data: JsonRecord } | { ok: false; failure: LLMResponse }> {
  const body = await res.text()
  const data = parsedJson(body)
  const error = isRecord(data) ? data.error : undefined
  const flagged = typeof error === 'string' ? error.trim() !== '' : Boolean(error)
  if (res.ok && isRecord(data) && !flagged) return { ok: true, data }
  const errorText = typeof error === 'string' ? error.trim() : typeof error === 'object' && error !== null ? JSON.stringify(error) : ''
  const detail = errorText && body.trim().length > SHOWN_BODY_LIMIT ? errorText : body
  return { ok: false, failure: requestFailed(res.status, detail) }
}
