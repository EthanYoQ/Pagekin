import { safeTransportError, transportTimedOut } from '../../src/shared/generation-contract'
import { ignoreFailure } from '../../src/shared/ignore-failure'
import type { ModelProfile } from '../../src/shared/ipc-channels'
import { resolveReasoningRequestFingerprint } from '../../src/shared/openai-compatible-endpoint'
import { isLocalModelEndpoint } from '../../src/shared/provider-presets'
import { supportsReasoningProbe } from '../../src/shared/reasoning-auto-probe'
import {
  effectiveReasoningAdapter,
  type ProviderReasoningDirective,
  type ReasoningProbeAttempt,
  type ReasoningProbeBaseline,
  type ReasoningProbeOutcome,
  type ReasoningProbeResult,
  type VerifiedReasoningMapping,
} from '../../src/shared/reasoning-types'
import { postOpenAIChatCompletion, serializeOpenAIChatRequestBody } from './openai-provider'
import { InBandReasoningStream } from './provider.interface'
import { withoutKeys } from './provider-http-failure'
import { isInsufficientBalance } from './connection-advice'
import { classifyAuthOrBalanceHttpStatus, readErrorPrefix } from './provider-context-length'
import { geminiModelUrl } from './gemini-endpoint'
import { applyGeminiReasoning, normalizeGeminiFinishReason } from './gemini-provider'
import { modelFetch } from './model-fetch'
import { opencodeGoHeaders } from './opencode-go'
import { SseHtmlGuard } from './sse-html-guard'
import { VisibleStreamFilter } from './visible-stream'

const PROBE_MAX_TOKENS = 1536
const MAX_LOGICAL_CALLS = 6
const CAP_HIT_OVERSHOOT = 2
const CLOUD_CALL_TIMEOUT_MS = 75_000
const LOCAL_CALL_TIMEOUT_MS = 150_000
const AUTH_BODY_READ_TIMEOUT_MS = 5_000
export const REASONING_PROBE_TOTAL_DEADLINE_MS = 180_000
const OFF_EARLY_ABORT_CHARS = 256
const UNOBSERVABLE_TTFT_MS = 8_000
const ERROR_LIMIT = 240

export function probeDeadlineMs(model: ModelProfile): number {
  return isLocalModelEndpoint(model) ? 360_000 : REASONING_PROBE_TOTAL_DEADLINE_MS
}

const INSTRUCTIONS = 'The recorded inventory, entries, exits and movements are complete. Each item is unique. Only the witness claim may be false. Return exactly one JSON object, no explanation. Use a boolean for consistency, a name for the holder and integer locker numbers.'
const PRIMARY = {
  prompt: [
    INSTRUCTIONS,
    '08:00 Lin deposits the brass key in locker 7. 08:10 Chen takes the silver key from locker 3.',
    '08:15 Lin leaves. 08:20 Mei enters. A witness claims Lin handed Mei the brass key at 08:25.',
    '08:30 Chen takes the brass key from locker 7. 08:35 Chen deposits it in locker 3.',
    '08:40 Mei retrieves the brass key from locker 3. 08:45 Lin returns.',
    '08:50 Mei returns the brass key to locker 7. 08:55 Chen returns the silver key to locker 3.',
    'Report witnessConsistent, holder0842 (brass key at 08:42), brass0852 (locker at 08:52), silverFinal (final locker).',
  ].join('\n'),
  answer: { witnessConsistent: false, holder0842: 'Mei', brass0852: 7, silverFinal: 3 },
}
const SECONDARY = {
  prompt: [
    INSTRUCTIONS,
    '10:00 Ada puts the red file in locker 4. 10:05 Ben takes the blue file from locker 8.',
    '10:10 Ada leaves. 10:15 Jo enters and takes the red file from locker 4.',
    '10:20 Jo gives the red file to Ben. A witness claims Ben held both files at 10:22.',
    '10:25 Ben puts the blue file in locker 4. 10:30 Ada returns. 10:35 Ben hands Ada the red file.',
    '10:40 Ada puts the red file in locker 8. 10:45 Jo moves the blue file from locker 4 to locker 6.',
    'Report witnessConsistent, holder1037 (red file at 10:37), blue1042 (locker at 10:42), redFinal (final locker).',
  ].join('\n'),
  answer: { witnessConsistent: true, holder1037: 'Ada', blue1042: 4, redFinal: 8 },
}
type ProbeTask = typeof PRIMARY | typeof SECONDARY

interface ProbeCandidate {
  axis: 'off' | 'low'
  effort: 'off' | 'low'
  mapping: VerifiedReasoningMapping
  directive: ProviderReasoningDirective
  wireSummary: string
}

const OFF_CANDIDATES: readonly ProbeCandidate[] = [
  {
    axis: 'off',
    effort: 'off',
    mapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: ['off'],
      providerValues: { off: 'none' },
    },
    directive: { adapter: 'openai-reasoning-effort', reasoningEffort: 'none' },
    wireSummary: 'reasoning_effort=none',
  },
  {
    axis: 'off',
    effort: 'off',
    mapping: {
      adapter: 'openai-thinking-budget',
      supportedEfforts: ['off'],
      providerValues: { off: 0 },
    },
    directive: { adapter: 'openai-thinking-budget', thinkingBudget: 0 },
    wireSummary: 'enable_thinking=false',
  },
  {
    axis: 'off',
    effort: 'off',
    mapping: {
      adapter: 'deepseek-v4-thinking',
      supportedEfforts: ['off'],
      providerValues: { off: 'disabled' },
    },
    directive: { adapter: 'deepseek-v4-thinking', thinking: 'disabled' },
    wireSummary: 'thinking={type:disabled}',
  },
]

const LOW_EFFORT_CANDIDATE: ProbeCandidate = {
  axis: 'low',
  effort: 'low',
  mapping: {
    adapter: 'openai-reasoning-effort',
    supportedEfforts: ['low'],
    providerValues: { low: 'low' },
  },
  directive: { adapter: 'openai-reasoning-effort', reasoningEffort: 'low' },
  wireSummary: 'reasoning_effort=low',
}

function lowBudgetCandidate(gemini: boolean, budget: number): ProbeCandidate {
  if (gemini) return geminiCandidate('low', budget)
  return {
    axis: 'low',
    effort: 'low',
    mapping: {
      adapter: 'openai-thinking-budget',
      supportedEfforts: ['low'],
      providerValues: { low: budget },
    },
    directive: { adapter: 'openai-thinking-budget', thinkingBudget: budget },
    wireSummary: `enable_thinking=true; thinking_budget=${budget}`,
  }
}

function geminiCandidate(
  effort: ProbeCandidate['effort'],
  value: 'minimal' | 'low' | number,
): ProbeCandidate {
  const directive: ProviderReasoningDirective = typeof value === 'number'
    ? { adapter: 'gemini-thinking-budget', thinkingBudget: value }
    : { adapter: 'gemini-thinking-level', thinkingLevel: value }
  return {
    axis: effort,
    effort,
    mapping: { adapter: directive.adapter, supportedEfforts: [effort], providerValues: { [effort]: value } },
    directive,
    wireSummary: typeof value === 'number' ? `thinkingBudget=${value}` : `thinkingLevel=${value}`,
  }
}

function geminiProbeBody(task: ProbeTask, directive?: ProviderReasoningDirective) {
  const generationConfig: Record<string, unknown> = { maxOutputTokens: PROBE_MAX_TOKENS }
  applyGeminiReasoning(generationConfig, directive)
  return { contents: [{ role: 'user', parts: [{ text: task.prompt }] }], generationConfig }
}

interface ProbeStreamOutcome {
  httpStatus: number | null
  elapsedMs: number
  firstVisibleMs: number | null
  reasoningTokens: number | null
  reasoningChars: number
  visibleText: string
  finishReason: string | null
  sawDone: boolean
  abortedEarly: boolean
  timedOut?: boolean
  error?: string
}

function sanitizeError(error: unknown, model: ModelProfile): string {
  const raw = error instanceof Error ? error.message : String(error)
  return withoutKeys(raw, model).replace(/\s+/gu, ' ').trim().slice(0, ERROR_LIMIT) || 'PROBE_FAILED'
}

function parseNonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function unwrapJsonReply(text: string): string {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed)
  return fenced ? fenced[1].trim() : trimmed
}

function parsedAnswer(call: ProbeStreamOutcome, task: ProbeTask): Record<string, unknown> | null {
  if (call.httpStatus !== 200 || call.error || call.abortedEarly || call.finishReason !== 'stop') return null
  try {
    const parsed: unknown = JSON.parse(unwrapJsonReply(call.visibleText))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const keys = Object.keys(task.answer)
    if (Object.keys(parsed).length !== keys.length || !keys.every(key => Object.hasOwn(parsed, key))) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function validAnswer(call: ProbeStreamOutcome, task: ProbeTask): boolean {
  const parsed = parsedAnswer(call, task)
  return parsed !== null && Object.entries(task.answer).every(([key, value]) => parsed[key] === value)
}

function validSchema(call: ProbeStreamOutcome, task: ProbeTask): boolean {
  const parsed = parsedAnswer(call, task)
  return parsed !== null && Object.entries(task.answer).every(([key, expected]) => {
    const value = parsed[key]
    if (typeof expected === 'boolean') return typeof value === 'boolean'
    if (typeof expected === 'string') return typeof value === 'string' && value.trim().length > 0
    return typeof expected === 'number' && Number.isSafeInteger(value)
  })
}

function bodyCarriesDirective(body: Record<string, unknown>, directive: ProviderReasoningDirective): boolean {
  if (directive.adapter === 'openai-reasoning-effort') {
    return body.reasoning_effort === directive.reasoningEffort
  }
  if (directive.adapter === 'openai-thinking-budget') {
    return directive.thinkingBudget === 0
      ? body.enable_thinking === false
      : body.enable_thinking === true && body.thinking_budget === directive.thinkingBudget
  }
  if (directive.adapter === 'deepseek-v4-thinking') {
    const thinking = body.thinking
    return typeof thinking === 'object' && thinking !== null
      && (thinking as Record<string, unknown>).type === directive.thinking
  }
  return false
}

async function runProbeCall(
  model: ModelProfile,
  candidate: ProbeCandidate | undefined,
  task: ProbeTask,
  abortAtReasoningChars: number,
  timeoutMs: number,
  deadlineAt: number,
  callerSignal?: AbortSignal,
): Promise<ProbeStreamOutcome> {
  const startedAt = performance.now()
  const remainingMs = Math.max(0, deadlineAt - Date.now())
  if (remainingMs <= 0 || callerSignal?.aborted) {
    return {
      httpStatus: null,
      elapsedMs: 0,
      firstVisibleMs: null,
      reasoningTokens: null,
      reasoningChars: 0,
      visibleText: '',
      finishReason: null,
      sawDone: false,
      abortedEarly: false,
      timedOut: !callerSignal?.aborted,
      error: callerSignal?.aborted ? 'PROBE_CANCELLED' : 'PROBE_TIMEOUT',
    }
  }

  const effectiveTimeoutMs = Math.min(timeoutMs, remainingMs)
  const callController = new AbortController()
  let abortedEarly = false
  let timedOut = false
  const onCallerAbort = () => callController.abort()
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    callController.abort()
  }, effectiveTimeoutMs)

  let httpStatus: number | null = null
  let firstVisibleMs: number | null = null
  let reasoningTokens: number | null = null
  let sawGeminiUsage = false
  let reasoningChars = 0
  let finishReason: string | null = null
  let sawDone = false
  let streamError: string | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined

  const visible = new VisibleStreamFilter()
  const countReasoning = (chunk: string) => {
    reasoningChars += chunk.length
    if (!abortedEarly && !finishReason && firstVisibleMs === null && reasoningChars >= abortAtReasoningChars
      && (candidate?.axis === 'off' || reasoningTokens === null)) {
      abortedEarly = true
      callController.abort()
    }
  }
  const inBandReasoning = new InBandReasoningStream(countReasoning)

  const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt))

  try {
    const opts = {
      temperature: undefined,
      maxTokens: PROBE_MAX_TOKENS,
      reasoning: candidate?.directive,
      signal: callController.signal,
    }
    const response = model.protocol === 'gemini'
      ? await modelFetch(geminiModelUrl(model.baseUrl, model.modelName.trim(), 'streamGenerateContent', { alt: 'sse' }), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': model.apiKey,
            ...opencodeGoHeaders(model.baseUrl),
          },
          body: JSON.stringify(geminiProbeBody(task, candidate?.directive)),
          signal: callController.signal,
        }, effectiveTimeoutMs)
      : await postOpenAIChatCompletion(
          model, [{ role: 'user', content: task.prompt }], opts, true, candidate?.mapping, effectiveTimeoutMs,
        )
    httpStatus = response.status

    if (!response.ok) {
      const body = response.body
      const skipBody = httpStatus === 401 || httpStatus === 402
      if (skipBody && body) void ignoreFailure('Failed to discard probe response body', () => body.cancel())
      let text = ''
      if (!skipBody) {
        if (httpStatus === 403) {
          const bodyController = new AbortController()
          const onCallAbort = () => bodyController.abort()
          if (callController.signal.aborted) bodyController.abort()
          else callController.signal.addEventListener('abort', onCallAbort, { once: true })
          const bodyTimer = setTimeout(() => bodyController.abort(), Math.min(AUTH_BODY_READ_TIMEOUT_MS, effectiveTimeoutMs))
          try {
            text = await readErrorPrefix(response, callerSignal, { deadlineSignal: bodyController.signal })
          } finally {
            clearTimeout(bodyTimer)
            callController.signal.removeEventListener('abort', onCallAbort)
          }
        } else {
          text = await readErrorPrefix(response, callController.signal)
        }
      }
      const classified = classifyAuthOrBalanceHttpStatus(httpStatus, text, response.headers.get('content-type') ?? undefined)
      const isHardTimeoutStatus = httpStatus === 408 || httpStatus === 524
      const isTimeoutStatus = isHardTimeoutStatus || httpStatus === 504
      const error = callerSignal?.aborted ? 'PROBE_CANCELLED'
        : classified === 'LLM_NO_BALANCE' ? 'PROBE_NO_BALANCE'
        : classified === 'LLM_AUTH_FAILED' ? 'PROBE_AUTH_FAILED'
        : timedOut || isTimeoutStatus ? 'PROBE_TIMEOUT'
        : withoutKeys(text, model).replace(/\s+/gu, ' ').trim().slice(0, ERROR_LIMIT) || `HTTP ${httpStatus}`
      return {
        httpStatus,
        elapsedMs: elapsed(),
        firstVisibleMs: null,
        reasoningTokens: null,
        reasoningChars: 0,
        visibleText: '',
        finishReason: null,
        sawDone: false,
        abortedEarly: false,
        timedOut: timedOut || (error === 'PROBE_TIMEOUT' && isHardTimeoutStatus),
        error,
      }
    }

    reader = response.body?.getReader()
    if (!reader) {
      return {
        httpStatus,
        elapsedMs: elapsed(),
        firstVisibleMs: null,
        reasoningTokens: null,
        reasoningChars: 0,
        visibleText: '',
        finishReason: null,
        sawDone: false,
        abortedEarly: false,
        error: 'STREAM_UNREADABLE',
      }
    }

    const htmlGuard = new SseHtmlGuard(response)
    const decoder = new TextDecoder()
    let lineBuffer = ''
    let dataLines: string[] = []

    const addContent = (content: string) => {
      inBandReasoning.push(content)
      if (visible.push(content).length && firstVisibleMs === null) firstVisibleMs = elapsed()
    }
    const processEvent = (data: string) => {
      if (abortedEarly || sawDone || streamError) return
      const json = data.trim()
      if (!json) return
      htmlGuard.markDataEvent()
      if (json === '[DONE]') {
        sawDone = true
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(json)
      } catch {
        streamError = 'STREAM_INVALID'
        return
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        streamError = 'STREAM_INVALID'
        return
      }
      const payload = parsed as Record<string, unknown>
      if (Object.hasOwn(payload, 'error') || payload.type === 'error') {
        if (isInsufficientBalance({ status: 200, body: json })) {
          streamError = 'PROBE_NO_BALANCE'
          return
        }
        const rawErr = payload.error
        const detail = typeof rawErr === 'string'
          ? rawErr
          : rawErr && typeof rawErr === 'object' ? JSON.stringify(rawErr) : 'STREAM_PROVIDER_ERROR'
        streamError = sanitizeError(detail, model)
        return
      }

      if (model.protocol === 'gemini') {
        const metadata = payload.usageMetadata as { thoughtsTokenCount?: unknown } | undefined
        if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
          sawGeminiUsage = true
          reasoningTokens = parseNonNegativeInt(metadata.thoughtsTokenCount) ?? reasoningTokens
        }
        if (!Array.isArray(payload.candidates)) return
        for (const item of payload.candidates) {
          if (typeof item?.finishReason === 'string') {
            finishReason = normalizeGeminiFinishReason(item.finishReason)
          }
          const parts = item?.content?.parts
          if (!Array.isArray(parts)) continue
          for (const part of parts) {
            if (typeof part?.text !== 'string') continue
            if (part.thought === true) countReasoning(part.text)
            else addContent(part.text)
          }
        }
        return
      }
      const usage = payload.usage
      if (usage && typeof usage === 'object' && !Array.isArray(usage)) {
        const details = (usage as Record<string, unknown>).completion_tokens_details
        if (details && typeof details === 'object' && !Array.isArray(details)) {
          const parsedTokens = parseNonNegativeInt((details as Record<string, unknown>).reasoning_tokens)
          if (parsedTokens !== null) reasoningTokens = parsedTokens
        }
      }

      if (!Array.isArray(payload.choices)) return
      const choice = payload.choices[0]
      if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return
      const choiceRecord = choice as Record<string, unknown>
      if (typeof choiceRecord.finish_reason === 'string') {
        finishReason = choiceRecord.finish_reason
      }
      const delta = choiceRecord.delta
      if (!delta || typeof delta !== 'object' || Array.isArray(delta)) return
      const deltaRecord = delta as Record<string, unknown>
      if (typeof deltaRecord.reasoning_content === 'string' && deltaRecord.reasoning_content.length > 0) {
        countReasoning(deltaRecord.reasoning_content)
      } else if (typeof deltaRecord.reasoning === 'string' && deltaRecord.reasoning.length > 0) {
        countReasoning(deltaRecord.reasoning)
      }
      if (typeof deltaRecord.content === 'string' && deltaRecord.content.length > 0) {
        addContent(deltaRecord.content)
      }
    }

    const processLine = (line: string) => {
      if (line === '') {
        if (dataLines.length > 0) processEvent(dataLines.join('\n'))
        dataLines = []
        return
      }
      if (line.startsWith(':')) return
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      if (field !== 'data') return
      let value = colon === -1 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      dataLines.push(value)
    }

    const processText = (text: string, final = false) => {
      htmlGuard.capture(text)
      lineBuffer += text
      let consumed = 0
      for (let index = 0; index < lineBuffer.length;) {
        const ch = lineBuffer[index]
        if (ch !== '\r' && ch !== '\n') {
          index += 1
          continue
        }
        if (ch === '\r' && index + 1 === lineBuffer.length && !final) break
        processLine(lineBuffer.slice(consumed, index))
        index += ch === '\r' && lineBuffer[index + 1] === '\n' ? 2 : 1
        consumed = index
        if (abortedEarly || sawDone || streamError) break
      }
      lineBuffer = lineBuffer.slice(consumed)
      if (final && !abortedEarly && !sawDone && !streamError) {
        if (lineBuffer) processLine(lineBuffer)
        lineBuffer = ''
        processLine('')
      }
    }

    while (!abortedEarly && !sawDone && !streamError) {
      const { done, value } = await reader.read()
      if (done) break
      processText(decoder.decode(value, { stream: true }))
    }

    if (!abortedEarly && !sawDone && !streamError) {
      processText(decoder.decode(), true)
    }

    if (!abortedEarly && !sawDone && !streamError && htmlGuard.isHtmlReply()) {
      streamError = 'STREAM_INVALID'
    }

    if (model.protocol === 'gemini' && !abortedEarly && !streamError && finishReason !== null
      && sawGeminiUsage && reasoningTokens === null && reasoningChars === 0) {
      reasoningTokens = 0
    }

    return {
      httpStatus,
      elapsedMs: elapsed(),
      firstVisibleMs,
      reasoningTokens,
      reasoningChars,
      visibleText: visible.text,
      finishReason,
      sawDone,
      abortedEarly,
      ...(streamError ? { error: streamError } : {}),
    }
  } catch (error) {
    if (abortedEarly) {
      return {
        httpStatus,
        elapsedMs: elapsed(),
        firstVisibleMs,
        reasoningTokens,
        reasoningChars,
        visibleText: visible.text,
        finishReason,
        sawDone,
        abortedEarly: true,
      }
    }
    const effectiveTimedOut = timedOut || (!callerSignal?.aborted && transportTimedOut(safeTransportError(error)))
    return {
      httpStatus,
      elapsedMs: elapsed(),
      firstVisibleMs,
      reasoningTokens,
      reasoningChars,
      visibleText: visible.text,
      finishReason,
      sawDone,
      abortedEarly: false,
      timedOut: effectiveTimedOut,
      error: effectiveTimedOut
        ? 'PROBE_TIMEOUT'
        : callerSignal?.aborted ? 'PROBE_CANCELLED' : sanitizeError(error, model),
    }
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', onCallerAbort)
    if (reader && !callController.signal.aborted) {
      const cancellation = reader.cancel?.()
      if (cancellation) void ignoreFailure('Failed to cancel reasoning probe stream', () => cancellation)
    }
    reader?.releaseLock?.()
  }
}

function isTerminalProbeError(error: string | undefined): error is 'PROBE_AUTH_FAILED' | 'PROBE_NO_BALANCE' {
  return error === 'PROBE_AUTH_FAILED' || error === 'PROBE_NO_BALANCE'
}

function candidateFailure(call: ProbeStreamOutcome): ReasoningProbeOutcome | null {
  if (call.timedOut || isTerminalProbeError(call.error) || call.error === 'PROBE_TIMEOUT' || call.error === 'PROBE_CANCELLED') {
    return 'error'
  }
  if (call.httpStatus === 400 || call.httpStatus === 422) return 'rejected'
  return call.httpStatus !== 200 || call.error ? 'error' : null
}

function lowOutcome(call: ProbeStreamOutcome, task: ProbeTask, candidate: ProbeCandidate): ReasoningProbeOutcome {
  const failure = candidateFailure(call)
  if (failure) return failure
  const { directive } = candidate
  const budget = directive.adapter === 'openai-thinking-budget' || directive.adapter === 'gemini-thinking-budget'
    ? directive.thinkingBudget : 0
  const hitCap = budget > 0 && call.reasoningTokens !== null
    && call.reasoningTokens >= budget && call.reasoningTokens <= budget + CAP_HIT_OVERSHOOT
  const valid = hitCap ? validSchema(call, task) : validAnswer(call, task)
  return valid ? 'inconclusive' : 'invalid-output'
}

function classifyOffOutcome(call: ProbeStreamOutcome, baseline: ReasoningProbeBaseline): ReasoningProbeOutcome {
  const failure = candidateFailure(call)
  if (failure) return failure
  if (call.abortedEarly || call.reasoningChars > 64 || (call.reasoningTokens ?? 0) > 16) return 'silent-ignore'
  if ((baseline.reasoningTokens ?? 0) > 0 && call.reasoningTokens === null) return 'inconclusive'
  return validAnswer(call, PRIMARY) ? 'passed' : 'invalid-output'
}

type Effectiveness = 'effective' | 'ineffective' | 'inconclusive'

export function compareReasoningTokens(baseline: number, candidate: number): Effectiveness {
  if (baseline >= 256 && baseline - candidate >= 128 && candidate <= baseline * 0.65) return 'effective'
  if (baseline >= 512 && candidate >= baseline * 0.90) return 'ineffective'
  return 'inconclusive'
}

function lowProbeBudget(baseline: number | null): 512 | 256 | 128 {
  if (baseline === null) return 512
  return ([512, 256, 128] as const).find(budget =>
    compareReasoningTokens(baseline, budget + CAP_HIT_OVERSHOOT) === 'effective',
  ) ?? 512
}

function characterThreshold(low: ProbeStreamOutcome): number {
  if (low.reasoningTokens !== null || !low.reasoningChars) return Infinity
  return Math.max(1200, low.reasoningChars + 600, Math.ceil(low.reasoningChars / 0.55))
}

function characterReduction(baseline: ProbeStreamOutcome, low: ProbeStreamOutcome): boolean {
  return baseline.reasoningTokens === null && baseline.reasoningChars >= characterThreshold(low)
}

function compareLow(baseline: ProbeStreamOutcome, low: ProbeStreamOutcome): Effectiveness {
  if (baseline.reasoningTokens !== null && low.reasoningTokens !== null) {
    return compareReasoningTokens(baseline.reasoningTokens, low.reasoningTokens)
  }
  if (characterReduction(baseline, low) && low.reasoningChars <= baseline.reasoningChars * 0.45) return 'effective'
  return 'inconclusive'
}

function aggregateLow(first: ProbeStreamOutcome, low: ProbeStreamOutcome, second: ProbeStreamOutcome, retry: ProbeStreamOutcome): boolean {
  if (characterReduction(first, low) && characterReduction(second, retry)) return true
  const a = first.reasoningTokens
  const b = second.reasoningTokens
  const x = low.reasoningTokens
  const y = retry.reasoningTokens
  if (a === null || b === null || x === null || y === null) return false
  const total = a + b
  return x < a && y < b && total >= 512 && total - x - y >= Math.max(128, total * 0.25)
}

function toAttempt(candidate: ProbeCandidate, call: ProbeStreamOutcome, outcome: ReasoningProbeOutcome): ReasoningProbeAttempt {
  return {
    axis: candidate.axis,
    adapter: candidate.mapping.adapter,
    effort: candidate.effort,
    wireSummary: candidate.wireSummary,
    httpStatus: call.httpStatus,
    elapsedMs: call.elapsedMs,
    reasoningTokens: call.reasoningTokens,
    reasoningChars: call.reasoningChars,
    visibleChars: call.visibleText.trim().length,
    outcome,
  }
}

function mergeWinningMappings(
  offWinner: ProbeCandidate | null,
  lowWinner: ProbeCandidate | null,
): VerifiedReasoningMapping | null {
  if (offWinner && lowWinner) {
    const primaryAdapter = lowWinner.mapping.adapter
    const offAdapter = offWinner.mapping.adapter
    return {
      adapter: primaryAdapter,
      supportedEfforts: ['off', 'low'],
      providerValues: {
        off: offWinner.mapping.providerValues.off,
        low: lowWinner.mapping.providerValues.low,
      },
      ...(offAdapter !== primaryAdapter ? { adapterByEffort: { off: offAdapter } } : {}),
    }
  }
  if (offWinner) {
    return offWinner.mapping
  }
  if (lowWinner) {
    return lowWinner.mapping
  }
  return null
}

export function standardLowCandidate(model: ModelProfile) {
  return model.protocol === 'gemini' ? geminiCandidate('low', 'low') : LOW_EFFORT_CANDIDATE
}

interface ProbeOptions {
  onRejected?: (directive: ProviderReasoningDirective) => void
  onProvisionalSuppressed?: (directive: ProviderReasoningDirective) => void
  onProvisionalReady?: (directive: ProviderReasoningDirective, mapping: VerifiedReasoningMapping) => void
  onNumericFallbackStateChange?: (active: boolean) => void
  onTimeoutObserved?: () => void
}

export async function probeModelReasoning(
  model: ModelProfile,
  signal?: AbortSignal,
  options?: ProbeOptions,
): Promise<ReasoningProbeResult> {
  if (!supportsReasoningProbe(model)) return { status: 'unsupported-protocol', attempts: [] }
  const requestFingerprint = resolveReasoningRequestFingerprint(model)
  if (!requestFingerprint) return { status: 'error', attempts: [], error: 'MODEL_ENDPOINT_INVALID' }

  const gemini = model.protocol === 'gemini'
  const first = standardLowCandidate(model)
  const offCandidates = gemini ? [geminiCandidate('off', 'minimal'), geminiCandidate('off', 0)] : OFF_CANDIDATES
  const callTimeoutMs = isLocalModelEndpoint(model) ? LOCAL_CALL_TIMEOUT_MS : CLOUD_CALL_TIMEOUT_MS
  const deadlineAt = Date.now() + probeDeadlineMs(model)
  const attempts: ReasoningProbeAttempt[] = []
  let remaining = MAX_LOGICAL_CALLS
  let failure: string | undefined
  let candidateError: string | undefined
  let provisional = false

  const available = () => !signal?.aborted && !failure && Date.now() < deadlineAt && remaining > 0
  const run = async (task: ProbeTask, candidate?: ProbeCandidate, limit = Infinity, fatal = true) => {
    if (!available()) return null
    if (candidate && !gemini && !bodyCarriesDirective(serializeOpenAIChatRequestBody(
      model, [{ role: 'user', content: task.prompt }],
      { temperature: undefined, maxTokens: PROBE_MAX_TOKENS, reasoning: candidate.directive }, true, 'max_tokens', candidate.mapping,
    ), candidate.directive)) return null
    remaining--
    const call = await runProbeCall(model, candidate, task, limit, callTimeoutMs, deadlineAt, signal)
    if (call.error === 'PROBE_TIMEOUT') options?.onTimeoutObserved?.()
    if (isTerminalProbeError(call.error)) {
      failure = call.error
      return call
    }
    if (candidate && candidateFailure(call) === 'rejected') options?.onRejected?.(candidate.directive)
    const isCandidateErr = candidate !== undefined && candidateFailure(call) === 'error'
    if (isCandidateErr && (!candidateError || call.error === 'PROBE_TIMEOUT')) {
      candidateError = call.error ?? `HTTP ${call.httpStatus ?? 'UNKNOWN'}`
    }
    const candidateServerError = call.httpStatus !== null
      && call.httpStatus >= 500 && call.httpStatus <= 599
      && !call.timedOut && call.error !== 'PROBE_CANCELLED'
    if (fatal && ((isCandidateErr && !candidateServerError) || (!candidate && (call.httpStatus !== 200 || call.error)))) {
      failure = call.error ?? `HTTP ${call.httpStatus ?? 'UNKNOWN'}`
    }
    if (candidate === first && !provisional && !signal?.aborted && Date.now() < deadlineAt && validAnswer(call, task)) {
      provisional = true
      options?.onProvisionalReady?.(candidate.directive, candidate.mapping)
    }
    return call
  }

  const incomplete = (baseline?: ReasoningProbeBaseline): ReasoningProbeResult => {
    if (signal?.aborted && !baseline && attempts.every(attempt => attempt.httpStatus === null)) {
      return { status: 'error', attempts, error: 'PROBE_CANCELLED' }
    }
    const error = isTerminalProbeError(failure) ? failure
      : candidateError === 'PROBE_TIMEOUT' ? candidateError
      : failure
    if (error && !signal?.aborted) return { status: 'error', baseline, attempts, error }
    return { status: 'inconclusive', baseline, attempts }
  }
  const recordLow = (candidate: ProbeCandidate, call: ProbeStreamOutcome, task: ProbeTask) => {
    const outcome = lowOutcome(call, task, candidate)
    if (candidate === first && outcome === 'invalid-output') options?.onProvisionalSuppressed?.(candidate.directive)
    const attempt = toAttempt(candidate, call, outcome)
    attempts.push(attempt)
    return attempt
  }
  const low = await run(PRIMARY, first)
  if (!low) return incomplete()
  const initialAttempt = recordLow(first, low, PRIMARY)
  const base = await run(PRIMARY, undefined, initialAttempt.outcome === 'inconclusive' ? characterThreshold(low) : Infinity)
  if (!base || failure || signal?.aborted || Date.now() >= deadlineAt) return incomplete()
  const baseline: ReasoningProbeBaseline = {
    reasoningTokens: base.reasoningTokens,
    reasoningChars: base.reasoningChars,
    visibleChars: base.visibleText.trim().length,
    firstVisibleMs: base.firstVisibleMs,
    elapsedMs: base.elapsedMs,
    abortedEarly: base.abortedEarly,
  }
  const answered = validAnswer(base, PRIMARY)
  if (!base.abortedEarly && base.finishReason !== 'length' && !answered) return incomplete(baseline)
  if (!base.reasoningTokens && !base.reasoningChars) {
    if (!answered || low.reasoningTokens || low.reasoningChars || initialAttempt.outcome === 'invalid-output'
      || Boolean(candidateError)) {
      return incomplete(baseline)
    }
    const opaque = base.reasoningTokens === null && (base.firstVisibleMs ?? base.elapsedMs) >= UNOBSERVABLE_TTFT_MS
    return { status: opaque ? 'unobservable' : 'non-reasoning', baseline, attempts }
  }

  const verifyLow = async (
    candidate: ProbeCandidate,
    call: ProbeStreamOutcome,
    attempt: ReasoningProbeAttempt,
    allowRetry = true,
    fatalRetry = true,
  ) => {
    if (attempt.outcome !== 'inconclusive') return false
    const comparison = compareLow(base, call)
    if (comparison === 'effective') attempt.outcome = 'passed'
    if (comparison === 'ineffective') attempt.outcome = 'silent-ignore'
    if (allowRetry && comparison === 'inconclusive' && remaining >= 2) {
      const retry = await run(SECONDARY, candidate, Infinity, fatalRetry)
      if (!retry) return false
      const retryAttempt = recordLow(candidate, retry, SECONDARY)
      if (retryAttempt.outcome !== 'inconclusive') return false
      const second = await run(SECONDARY, undefined, characterThreshold(retry), fatalRetry)
      if (!second || failure || (!second.abortedEarly && second.finishReason !== 'stop' && second.finishReason !== 'length')) return false
      if (!second.abortedEarly && second.finishReason === 'stop' && !validAnswer(second, SECONDARY)) return false
      if (aggregateLow(base, call, second, retry)) {
        attempt.outcome = retryAttempt.outcome = 'passed'
      }
    }
    return attempt.outcome === 'passed'
  }

  let lowWinner = await verifyLow(first, low, initialAttempt) ? first : null
  const meaningful = (base.reasoningTokens ?? 0) >= 40 || base.reasoningChars >= 120
  if (!meaningful) return incomplete(baseline)
  let offWinner: ProbeCandidate | null = null
  let complete = true
  let deferredFallback: { fallback: ProbeCandidate; call: ProbeStreamOutcome; attempt: ReasoningProbeAttempt } | null = null
  if (!lowWinner) {
    const probeBudget = lowProbeBudget(base.reasoningTokens)
    const fallback = lowBudgetCandidate(gemini, probeBudget)
    options?.onNumericFallbackStateChange?.(true)
    try {
      const call = await run(PRIMARY, fallback, Infinity, false)
      if (call) {
        const attempt = recordLow(fallback, call, PRIMARY)
        if (await verifyLow(fallback, call, attempt, false)) {
          lowWinner = fallback
          if (!signal?.aborted && Date.now() < deadlineAt) options?.onProvisionalReady?.(fallback.directive, fallback.mapping)
        } else if (attempt.outcome === 'inconclusive') {
          deferredFallback = { fallback, call, attempt }
        }
      } else {
        complete = false
      }
    } finally {
      if (!isTerminalProbeError(failure)) options?.onNumericFallbackStateChange?.(false)
    }
  }
  for (const candidate of offCandidates) {
    const call = await run(PRIMARY, candidate, OFF_EARLY_ABORT_CHARS)
    if (!call) {
      complete = false
      break
    }
    const outcome = classifyOffOutcome(call, baseline)
    attempts.push(toAttempt(candidate, call, outcome))
    if (outcome === 'passed') {
      offWinner = candidate
      break
    }
  }
  if (!lowWinner && deferredFallback) {
    options?.onNumericFallbackStateChange?.(true)
    try {
      if (await verifyLow(
        deferredFallback.fallback, deferredFallback.call, deferredFallback.attempt, true, !offWinner,
      )) {
        lowWinner = deferredFallback.fallback
        if (!signal?.aborted && Date.now() < deadlineAt) {
          options?.onProvisionalReady?.(
            deferredFallback.fallback.directive,
            mergeWinningMappings(offWinner, deferredFallback.fallback) ?? deferredFallback.fallback.mapping,
          )
        }
      }
    } finally {
      if (!isTerminalProbeError(failure)) options?.onNumericFallbackStateChange?.(false)
    }
  }
  if (signal?.aborted || isTerminalProbeError(failure)) return incomplete(baseline)
  const merged = mergeWinningMappings(offWinner, lowWinner)
  if (!merged) {
    if (!complete || failure || Date.now() >= deadlineAt
      || attempts.some(attempt => attempt.outcome !== 'silent-ignore' && attempt.outcome !== 'rejected')) {
      if (!failure && candidateError && !signal?.aborted) {
        return { status: 'error', baseline, attempts, error: candidateError }
      }
      return incomplete(baseline)
    }
    return { status: 'uncontrollable', baseline, attempts }
  }

  for (const attempt of attempts) {
    if (attempt.outcome === 'passed') {
      attempt.selected = merged.supportedEfforts.includes(attempt.effort)
        && attempt.adapter === effectiveReasoningAdapter(merged, attempt.effort)
    }
  }

  return {
    status: 'probed',
    baseline,
    attempts,
    mapping: merged,
    provenance: {
      source: 'probed',
      probedFor: {
        protocol: model.protocol,
        requestUrl: requestFingerprint,
        modelName: model.modelName.trim(),
      },
      probedAt: new Date().toISOString(),
    },
  }
}

export function probeOpenAIReasoning(model: ModelProfile, signal?: AbortSignal): Promise<ReasoningProbeResult> {
  if (model.protocol !== 'openai') return Promise.resolve({ status: 'unsupported-protocol', attempts: [] })
  return probeModelReasoning(model, signal)
}
