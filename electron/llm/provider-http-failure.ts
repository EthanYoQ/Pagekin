import type { LLMResponse } from './provider.interface'

const SHOWN_BODY_LIMIT = 2_000

type JsonRecord = Record<string, unknown>

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function shown(body: string): string {
  if (body.length <= SHOWN_BODY_LIMIT) return body
  const end = /[\uD800-\uDBFF]/u.test(body[SHOWN_BODY_LIMIT - 1]!) ? SHOWN_BODY_LIMIT - 1 : SHOWN_BODY_LIMIT
  return `${body.slice(0, end)}…`
}

export function requestFailed(status: number, body: string): LLMResponse {
  return { success: false, content: '', finishReason: 'error', error: 'LLM_REQUEST_FAILED', httpFailure: { status, body: shown(body) } }
}

export async function readProviderJson(res: Response): Promise<{ ok: true; data: JsonRecord } | { ok: false; failure: LLMResponse }> {
  const body = await res.text()
  if (!res.ok) return { ok: false, failure: requestFailed(res.status, body) }
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    return { ok: false, failure: requestFailed(res.status, body) }
  }
  if (!isRecord(data)) return { ok: false, failure: requestFailed(res.status, body) }
  const { error } = data
  if (error !== undefined && error !== null) {
    return { ok: false, failure: requestFailed(res.status, typeof error === 'string' ? error : JSON.stringify(error)) }
  }
  return { ok: true, data }
}
