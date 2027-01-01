import { InBandReasoningStream, ILLMProvider, LLMGenerateOptions, LLMResponse, LLMStreamOptions, type ProviderUsageEvidence } from './provider.interface'
import type { LLMFinishReason, ModelProfile, TokenUsage } from '../../src/shared/ipc-channels'
import { VisibleStreamFilter } from './visible-stream'
import { StreamTransportDiagnostics } from './transport-diagnostics'
import { providerFailureCode, streamErrorCode } from './provider-context-length'
import { SseHtmlGuard } from './sse-html-guard'
import { readProviderJson } from './provider-http-failure'
import { modelFetch } from './model-fetch'
import { opencodeGoHeaders } from './opencode-go'
import { geminiModelUrl } from './gemini-endpoint'
import { ignoreFailure } from '../../src/shared/ignore-failure'

function assertVisibleStreamPayload(value: unknown): void {
  const record = (input: unknown): input is Record<string, unknown> =>
    typeof input === 'object' && input !== null && !Array.isArray(input)
  const invalid = () => { throw new Error('LLM_STREAM_INVALID') }
  if (!record(value)) return invalid()
  if (value.candidates === undefined) return
  if (!Array.isArray(value.candidates)) return invalid()
  for (const candidate of value.candidates) {
    if (!record(candidate)) return invalid()
    if (candidate.finishReason !== undefined && candidate.finishReason !== null
      && typeof candidate.finishReason !== 'string') return invalid()
    if (candidate.content === undefined) continue
    if (!record(candidate.content)) return invalid()
    if (candidate.content.parts === undefined) continue
    if (!Array.isArray(candidate.content.parts)) return invalid()
    for (const part of candidate.content.parts) {
      if (!record(part)) return invalid()
      if (part.text !== undefined && typeof part.text !== 'string') return invalid()
      if (part.thought !== undefined && typeof part.thought !== 'boolean') return invalid()
    }
  }
}

interface GeminiUsageMetadata {
  promptTokenCount?: number
  candidatesTokenCount?: number
  thoughtsTokenCount?: number
  totalTokenCount?: number
}

function geminiTokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function geminiTokenUsage(metadata: GeminiUsageMetadata): TokenUsage {
  const part = (value: unknown) => value === undefined ? 0 : geminiTokenCount(value)
  const candidates = part(metadata.candidatesTokenCount), thoughts = part(metadata.thoughtsTokenCount)
  const reported = metadata.candidatesTokenCount !== undefined || metadata.thoughtsTokenCount !== undefined
  return {
    promptTokens: geminiTokenCount(metadata.promptTokenCount),
    completionTokens: reported && candidates !== null && thoughts !== null ? candidates + thoughts : null,
    totalTokens: geminiTokenCount(metadata.totalTokenCount),
  }
}

function geminiUsageEvidence(metadata: GeminiUsageMetadata): ProviderUsageEvidence {
  const reasoningTokens = geminiTokenCount(metadata.thoughtsTokenCount)
  const completionTokens = metadata.candidatesTokenCount === undefined
    ? (reasoningTokens !== null ? 0 : null)
    : geminiTokenCount(metadata.candidatesTokenCount)
  return {
    usage: {
      promptTokens: geminiTokenCount(metadata.promptTokenCount),
      completionTokens,
      totalTokens: geminiTokenCount(metadata.totalTokenCount),
    },
    reasoningTokens,
    accounting: 'separately-billed',
    totalIncludesReasoning: true,
    protocol: 'gemini',
  }
}

export function applyGeminiReasoning(
  generationConfig: Record<string, unknown>,
  reasoning: LLMGenerateOptions['reasoning'],
): void {
  if (reasoning?.adapter === 'gemini-thinking-budget') {
    generationConfig.thinkingConfig = { thinkingBudget: reasoning.thinkingBudget }
  } else if (reasoning?.adapter === 'gemini-thinking-level') {
    generationConfig.thinkingConfig = { thinkingLevel: reasoning.thinkingLevel }
  }
}

export function normalizeGeminiFinishReason(reason: string | null | undefined): LLMFinishReason {
  if (reason === 'STOP') return 'stop'
  if (reason === 'MAX_TOKENS') return 'length'
  if (reason && ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT'].includes(reason)) {
    return 'content_filter'
  }
  return 'unknown'
}

export class GeminiProvider implements ILLMProvider {
  private toGeminiContents(messages: Array<{ role: string; content: string }>) {
    let systemInstruction: string | undefined
    const contents: Array<{ role: string; parts: Array<{ text: string }> }> = []

    for (const msg of messages) {
      if (msg.role === 'system') {
        systemInstruction = msg.content
        continue
      }
      contents.push({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: msg.content }],
      })
    }
    return { contents, systemInstruction }
  }

  requestUrl(model: ModelProfile): string {
    return geminiModelUrl(model.baseUrl, model.modelName, 'generateContent')
  }

  async generate(model: ModelProfile, messages: Array<{ role: string; content: string }>, opts: LLMGenerateOptions): Promise<LLMResponse> {
    const { contents, systemInstruction } = this.toGeminiContents(messages)

    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: opts.maxTokens ?? model.maxTokens,
    }
    if (opts.temperature !== undefined) {
      generationConfig.temperature = opts.temperature
    }
    if (opts.responseFormat?.type === 'json_object') {
      generationConfig.responseMimeType = 'application/json'
    }
    applyGeminiReasoning(generationConfig, opts.reasoning)

    const body: Record<string, unknown> = {
      contents,
      generationConfig,
    }
    if (systemInstruction) {
      body.systemInstruction = { parts: [{ text: systemInstruction }] }
    }

    const res = await modelFetch(this.requestUrl(model), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': model.apiKey,
        ...opencodeGoHeaders(model.baseUrl, opts.conversationId),
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    })

    const read = await readProviderJson(res, model)
    if (!read.ok) return read.failure

    const data = read.data as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> }
        finishReason?: string | null
      }>
      usageMetadata?: GeminiUsageMetadata
    }

    const parts = data.candidates?.[0]?.content?.parts ?? []
    const text = parts.filter(part => !part.thought).map(part => part.text ?? '').join('')
    const finishReason = normalizeGeminiFinishReason(data.candidates?.[0]?.finishReason)
    const usage = data.usageMetadata ? geminiTokenUsage(data.usageMetadata) : undefined

    const thinking = parts.some(part => part.thought) || Boolean(data.usageMetadata?.thoughtsTokenCount)
    const response = read.settle({ content: text, finishReason, usage, thinking })
    return response.success && thinking ? { ...response, thinking } : response
  }

  async generateStream(model: ModelProfile, messages: Array<{ role: string; content: string }>, opts: LLMStreamOptions): Promise<void> {
    const transport = new StreamTransportDiagnostics(opts.onDiagnostics)
    const visible = new VisibleStreamFilter(opts.onFinalStart)
    const reasoning = (chunk: string) => { transport.output('reasoningEvents', chunk); opts.onReasoning?.(chunk) }
    const inBandReasoning = new InBandReasoningStream(reasoning)
    let visibleUsage: TokenUsage | undefined
    let providerError: string | undefined
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let streamEnded = false
    try {
      const url = geminiModelUrl(model.baseUrl, model.modelName, 'streamGenerateContent', { alt: 'sse' })

      const { contents, systemInstruction } = this.toGeminiContents(messages)

      const generationConfig: Record<string, unknown> = {
        maxOutputTokens: opts.maxTokens ?? model.maxTokens,
      }
      if (opts.temperature !== undefined) {
        generationConfig.temperature = opts.temperature
      }
      if (opts.responseFormat?.type === 'json_object') {
        generationConfig.responseMimeType = 'application/json'
      }
      applyGeminiReasoning(generationConfig, opts.reasoning)

      const body: Record<string, unknown> = {
        contents,
        generationConfig,
      }
      if (systemInstruction) {
        body.systemInstruction = { parts: [{ text: systemInstruction }] }
      }

      const res = await transport.response(modelFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': model.apiKey,
          ...opencodeGoHeaders(model.baseUrl, opts.conversationId),
        },
        body: JSON.stringify(body),
        signal: opts.signal,
      }))

      if (!res.ok) {
        transport.fail('HTTP_ERROR')
        opts.onError(await providerFailureCode(res, opts))
        return
      }

      reader = res.body?.getReader()
      if (!reader) {
        transport.fail('RESPONSE_BODY_MISSING')
        opts.onError('LLM_STREAM_UNREADABLE')
        return
      }
      transport.streaming()

      const htmlGuard = new SseHtmlGuard(res)
      const decoder = new TextDecoder()
      let fullText = ''
      let usage: TokenUsage | undefined
      let buffer = ''
      let finishReason: LLMFinishReason = 'unknown'

      const processLine = (line: string) => {
        if (!line.startsWith('data:')) return
        const json = line.slice(5).trim()
        if (!json) return
        let parsed: {
          type?: string
          candidates?: Array<{
            content?: { parts?: Array<{ text?: string; thought?: boolean }> }
            finishReason?: string | null
          }>
          usageMetadata?: GeminiUsageMetadata
        }
        try {
          parsed = JSON.parse(json)
          if (parsed && typeof parsed === 'object' && ('error' in parsed || parsed.type === 'error')) {
            providerError = streamErrorCode(json)
            transport.errorCode('PROVIDER_STREAM_ERROR')
            throw new Error(providerError)
          }
          if (opts.visibleOnly) assertVisibleStreamPayload(parsed)
          htmlGuard.markDataEvent()
        } catch (error) {
          if (providerError) throw error
          if (!opts.visibleOnly) return
          providerError = 'LLM_STREAM_INVALID'
          transport.errorCode('STREAM_INVALID')
          throw error
        }
        try {
          const candidate = parsed.candidates?.[0]
          if (candidate?.finishReason !== undefined) {
            finishReason = normalizeGeminiFinishReason(candidate.finishReason)
          }
          for (const part of candidate?.content?.parts ?? []) {
            if (part.thought === true) {
              if (part.text) reasoning(part.text)
            } else if (typeof part.text === 'string') {
              inBandReasoning.push(part.text)
            }
          }
          const content = (candidate?.content?.parts ?? []).filter(part => part.thought !== true)
            .map(part => typeof part.text === 'string' ? part.text : '').join('')
          const chunk = opts.visibleOnly ? visible.push(content ?? '') : content
          if (chunk) {
            transport.output('visibleEvents', chunk)
            fullText += chunk
            opts.onChunk(chunk)
          }
          if (parsed.usageMetadata) {
            const metadata = parsed.usageMetadata
            usage = geminiTokenUsage(metadata)
            visibleUsage = usage
            opts.onUsageEvidence?.(geminiUsageEvidence(metadata))
          }
        } catch (error) {
          if (opts.visibleOnly) throw error
        }
      }

      while (!streamEnded) {
        const { done, value } = await transport.read(reader)
        streamEnded = done
        if (done) continue

        const decoded = decoder.decode(value, { stream: true })
        htmlGuard.capture(decoded)
        buffer += decoded
        const segments = buffer.split('\n')
        buffer = segments.pop() ?? ''
        for (const line of segments) processLine(line)
      }

      const tail = decoder.decode()
      htmlGuard.capture(tail)
      buffer += tail
      if (buffer.trim()) processLine(buffer)

      if (htmlGuard.isHtmlReply()) {
        transport.fail('STREAM_INVALID')
        opts.onError('LLM_STREAM_INVALID', opts.visibleOnly ? visible.text || undefined : undefined, visibleUsage)
        return
      }

      transport.completed()
      opts.onDone(opts.visibleOnly ? visible.text : fullText, usage, finishReason)
    } catch (error) {
      transport.interrupted(error, opts.signal.aborted)
      if (opts.signal.aborted) {
        opts.onError('LLM_CANCELLED', opts.visibleOnly ? visible.text : undefined, visibleUsage)
      } else {
        const code = providerError ?? (transport.networkFailure ? 'LLM_STREAM_NETWORK_FAILED' : 'LLM_STREAM_FAILED')
        opts.onError(code, opts.visibleOnly ? visible.text : undefined, visibleUsage)
      }
    } finally {
      const activeReader = reader
      if (activeReader) {
        if (!streamEnded && typeof activeReader.cancel === 'function') {
          await ignoreFailure('Failed to cancel Gemini response stream', () => activeReader.cancel())
        }
        activeReader.releaseLock?.()
      }
    }
  }
}
