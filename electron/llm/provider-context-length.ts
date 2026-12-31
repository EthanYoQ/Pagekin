import type { ProviderReasoningDirective } from '../../src/shared/reasoning-types'
import { ignoreFailure } from '../../src/shared/ignore-failure'
import { parseProviderContextLength } from '../../src/shared/provider-context-length'
import { isInsufficientBalance } from './connection-advice'

export const PROVIDER_FAILURE_CODES = ['LLM_CONTEXT_LENGTH_EXCEEDED', 'LLM_AUTH_FAILED', 'LLM_NO_BALANCE', 'LLM_REQUEST_FAILED'] as const
export type ProviderFailureCode = typeof PROVIDER_FAILURE_CODES[number]

export const PROVIDER_CONTENT_FILTERED = 'LLM_CONTENT_FILTERED'
const CONTENT_FILTER_CODES: ReadonlySet<unknown> = new Set(['content_filter', 'data_inspection_failed', 'DataInspectionFailed'])
const ZHIPU_SENSITIVE_CONTENT = '1301'

const record = (value: unknown): Record<string, unknown> => typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}

function contentFiltered(body: string): boolean {
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return false }
  const reply = record(parsed)
  const error = record(reply.error)
  return [error.code, error.type, reply.code].some(code => CONTENT_FILTER_CODES.has(code))
    || String(error.code) === ZHIPU_SENSITIVE_CONTENT && String(error.message).includes('敏感内容')
}

const INSPECT_BODY = new Set([400, 403, 422, 429, 500])
const REJECTION_PHRASE = /unsupported|not supported|not permitted|not allowed|unrecognized|unknown (?:field|parameter|name)|invalid[_ ](?:field|value|parameter|argument)|extra_forbidden|unexpected (?:field|parameter)/iu
const SUPPORTED_LIST_HEADING = /\b(?:supported|allowed|valid|accepted|available)\s+(?:parameters?|fields?|options?|arguments?|keys?|values?)\b/giu
const LIST_ITEM_LINE = /^(?:[-*•]\s+)?[\w.-]+(?:\s*,\s*[\w.-]+)*,?$/u
const GENERIC_PARAM_PATHS = new Set(['body', 'request', 'payload', 'params', 'parameters', 'config', 'generationConfig', 'generation_config'])
const FIELD_WORD_PATTERNS: Record<string, RegExp> = {
  reasoning_effort: /\breasoning_effort\b/iu,
  enable_thinking: /\benable_thinking\b/iu,
  thinking_budget: /\bthinking_budget\b/iu,
  thinkingBudget: /\bthinkingBudget\b/iu,
  thinkingConfig: /\bthinkingConfig\b/iu,
  thinkingLevel: /\bthinkingLevel\b/iu,
  thinking_level: /\bthinking_level\b/iu,
  thinking: /\bthinking\b/iu,
}

function findSupportedListHeading(text: string): { index: number; length: number } | null {
  SUPPORTED_LIST_HEADING.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SUPPORTED_LIST_HEADING.exec(text)) !== null) {
    if (!/\bnot$/iu.test(text.slice(0, match.index).trimEnd())) {
      return { index: match.index, length: match[0].length }
    }
  }
  return null
}

function stripSupportedLists(message: string): string[] {
  const lines: string[] = []
  let inList = false
  for (const rawLine of message.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) {
      inList = false
      continue
    }
    if (inList) {
      if (!REJECTION_PHRASE.test(line) && LIST_ITEM_LINE.test(line)) continue
      inList = false
    }
    const heading = findSupportedListHeading(line)
    if (heading) {
      const tail = line.slice(heading.index + heading.length).trim()
      if (/^(?:are|include|includes)?\s*:?\s*$/iu.test(tail)) {
        const prefix = line.slice(0, heading.index).trim()
        if (prefix) lines.push(prefix)
        inList = true
        continue
      }
    }
    lines.push(line)
  }
  const clauses: string[] = []
  for (const line of lines) {
    for (const sentence of line.split(/(?:\.(?=\s|$)|[!?;])+/)) {
      for (const segment of sentence.split(/\b(?:but|however|whereas)\b/iu)) {
        const trimmed = segment.trim()
        if (!trimmed) continue
        const heading = findSupportedListHeading(trimmed)
        const cleaned = heading ? trimmed.slice(0, heading.index).trim() : trimmed
        if (cleaned) clauses.push(cleaned)
      }
    }
  }
  return clauses
}

export function reasoningFieldRejected(status: number, body: string, directive?: ProviderReasoningDirective): boolean {
  if (!directive || (status !== 400 && status !== 422)) return false
  const fields = directive.adapter === 'openai-reasoning-effort' ? ['reasoning_effort']
    : directive.adapter === 'openai-thinking-budget' ? ['enable_thinking', ...(directive.thinkingBudget > 0 ? ['thinking_budget'] : [])]
    : directive.adapter === 'gemini-thinking-budget' ? ['thinkingBudget', 'thinking_budget', 'thinkingConfig']
    : directive.adapter === 'gemini-thinking-level' ? ['thinkingLevel', 'thinking_level', 'thinkingConfig']
    : directive.adapter === 'deepseek-v4-thinking' ? ['thinking', ...(directive.thinking === 'enabled' && directive.reasoningEffort ? ['reasoning_effort'] : [])]
    : ['enable_thinking', ...(directive.reasoningEffort !== 'off' ? ['reasoning_effort'] : [])]
  let error: Record<string, unknown> = {}
  try { error = record(record(JSON.parse(body)).error) } catch { error = {} }
  const message = typeof error.message === 'string' ? error.message : body
  const rawField = typeof error.param === 'string' ? error.param.trim() : ''
  const field = rawField.length > 0 ? rawField : undefined
  const errorCode = String(error.code ?? '')
  if (field !== undefined) {
    if (fields.some(name => field === name || field.endsWith('.' + name))) {
      return REJECTION_PHRASE.test(errorCode + ' ' + message)
    }
    if (!GENERIC_PARAM_PATHS.has(field)) return false
  }
  const matchesField = (text: string) => fields.some(name => FIELD_WORD_PATTERNS[name]?.test(text) === true)
  const clauses = stripSupportedLists(message)
  if (clauses.some(clause => matchesField(clause) && REJECTION_PHRASE.test(clause))) return true
  return REJECTION_PHRASE.test(errorCode)
    && clauses.some(matchesField)
    && !clauses.some(clause => !matchesField(clause) && REJECTION_PHRASE.test(clause))
}

export function streamErrorCode(body: string) {
  return isInsufficientBalance({ status: 200, body }) ? 'LLM_NO_BALANCE' : 'LLM_STREAM_PROVIDER_ERROR'
}

export async function readErrorPrefix(
  response: Response,
  signal?: AbortSignal,
  options?: { deadlineSignal?: AbortSignal },
): Promise<string> {
  signal?.throwIfAborted()
  const deadlineSignal = options?.deadlineSignal
  if (deadlineSignal?.aborted) {
    if (response.body) void ignoreFailure('Failed to discard provider error response body', () => response.body!.cancel())
    return ''
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    try {
      return typeof response.text === 'function' ? (await response.text()).slice(0, 32_768) : ''
    } catch {
      signal?.throwIfAborted()
      return ''
    }
  }
  const reader = response.body.getReader()
  const cancel = () => { void ignoreFailure('Failed to discard provider error response body', () => reader.cancel()) }
  signal?.addEventListener('abort', cancel, { once: true })
  deadlineSignal?.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder()
  let remaining = 32_768
  let text = ''
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done || deadlineSignal?.aborted) return text + decoder.decode()
      const chunk = value.subarray(0, remaining)
      text += decoder.decode(chunk, { stream: true })
      remaining -= chunk.length
    }
    await ignoreFailure('Failed to discard provider error response body', () => reader.cancel())
    signal?.throwIfAborted()
    return text + decoder.decode()
  } catch {
    signal?.throwIfAborted()
    return text + decoder.decode()
  } finally {
    signal?.removeEventListener('abort', cancel)
    deadlineSignal?.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

export function classifyAuthOrBalanceHttpStatus(
  status: number,
  body: string,
  contentType?: string,
): 'LLM_NO_BALANCE' | 'LLM_AUTH_FAILED' | null {
  if (status === 402) return 'LLM_NO_BALANCE'
  if (status === 401) return 'LLM_AUTH_FAILED'
  if (isInsufficientBalance({ status, body, contentType })) return 'LLM_NO_BALANCE'
  return status === 403 ? 'LLM_AUTH_FAILED' : null
}

export async function providerFailureCode(response: Response, options: { signal: AbortSignal; reasoning?: ProviderReasoningDirective; onReasoningRejected?: () => void; onContextWindow?: (tokens: number) => void }): Promise<ProviderFailureCode | typeof PROVIDER_CONTENT_FILTERED> {
  const { status } = response
  if (!INSPECT_BODY.has(status)) {
    const body = response.body
    if (body) void ignoreFailure('Failed to discard provider error response body', () => body.cancel())
    return classifyAuthOrBalanceHttpStatus(status, '') ?? 'LLM_REQUEST_FAILED'
  }
  const body = await readErrorPrefix(response, options.signal)
  if (contentFiltered(body)) return PROVIDER_CONTENT_FILTERED
  if (status === 400 || status === 422) {
    const { exceeded, windowTokens } = parseProviderContextLength(body)
    if (windowTokens !== null) options.onContextWindow?.(windowTokens)
    if (exceeded) return 'LLM_CONTEXT_LENGTH_EXCEEDED'
  }
  const classified = classifyAuthOrBalanceHttpStatus(status, body, response.headers?.get('content-type') ?? undefined)
  if (classified === 'LLM_NO_BALANCE') return classified
  if (reasoningFieldRejected(status, body, options.reasoning)) options.onReasoningRejected?.()
  return classified ?? 'LLM_REQUEST_FAILED'
}
