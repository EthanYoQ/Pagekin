import type { ProviderReasoningDirective } from '../../src/shared/reasoning-types'
import { ignoreFailure } from '../../src/shared/ignore-failure'
import { parseProviderContextLength } from '../../src/shared/provider-context-length'

export const PROVIDER_FAILURE_CODES = ['LLM_CONTEXT_LENGTH_EXCEEDED', 'LLM_AUTH_FAILED', 'LLM_REQUEST_FAILED'] as const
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

const NEEDS_KEY_OR_BALANCE = new Set([401, 402, 403])
const REJECTION_PHRASE = /unsupported|not supported|not permitted|not allowed|unrecognized|unknown (?:field|parameter|name)|invalid[_ ](?:field|value|parameter|argument)|extra_forbidden|unexpected (?:field|parameter)/iu
const SUPPORTED_LIST_TAIL = /\b(?:supported|allowed|valid|accepted|available)\s+(?:parameters?|fields?|options?|arguments?|keys?|values?)\b[\s\S]*$/iu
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
  const clauses = message
    .split(/(?:\.(?=\s|$)|[!?;\n])+/)
    .map(part => part.replace(SUPPORTED_LIST_TAIL, '').trim())
    .filter(part => part.length > 0)
  if (clauses.some(clause => matchesField(clause) && REJECTION_PHRASE.test(clause))) return true
  return REJECTION_PHRASE.test(errorCode)
    && clauses.some(matchesField)
    && !clauses.some(clause => !matchesField(clause) && REJECTION_PHRASE.test(clause))
}

export async function providerFailureCode(response: Response, options: { signal: AbortSignal; reasoning?: ProviderReasoningDirective; onReasoningRejected?: () => void; onContextWindow?: (tokens: number) => void }): Promise<ProviderFailureCode | typeof PROVIDER_CONTENT_FILTERED> {
  if (response.status !== 400 && response.status !== 422) {
    const cancellation = response.body?.cancel()
    if (cancellation) void ignoreFailure('Failed to discard provider error response body', () => cancellation)
    return NEEDS_KEY_OR_BALANCE.has(response.status) ? 'LLM_AUTH_FAILED' : 'LLM_REQUEST_FAILED'
  }
  let body = ''
  try { body = await response.text() }
  catch (error) {
    if (options.signal.aborted) throw error
  }
  if (contentFiltered(body)) return PROVIDER_CONTENT_FILTERED
  const { exceeded, windowTokens } = parseProviderContextLength(body)
  if (windowTokens !== null) options.onContextWindow?.(windowTokens)
  if (!exceeded && reasoningFieldRejected(response.status, body, options.reasoning)) options.onReasoningRejected?.()
  return exceeded ? 'LLM_CONTEXT_LENGTH_EXCEEDED' : 'LLM_REQUEST_FAILED'
}
