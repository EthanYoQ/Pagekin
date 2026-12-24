import type { HttpReplyInput } from '../llm/connection-advice'

export function attachHiddenReply(target: object, reply?: HttpReplyInput): void {
  if (reply) Object.defineProperty(target, 'reply', { value: reply, enumerable: false, configurable: true })
}

export class EmbeddingResponseValidationError extends Error {
  readonly code = 'EMBEDDING_RESPONSE_INVALID' as const
  declare readonly reply?: HttpReplyInput

  constructor(provider: 'OpenAI' | 'Gemini', details: string, reply?: HttpReplyInput) {
    super(`${provider} Embedding 响应无效：${details}`)
    this.name = 'EmbeddingResponseValidationError'
    attachHiddenReply(this, reply)
  }
}

export type EmbeddingRefusal = 'EMBEDDING_NO_BALANCE' | 'EMBEDDING_KEY_REJECTED' | 'EMBEDDING_NOT_ENABLED' | 'EMBEDDING_FREE_MODEL_OPENCODE_ONLY' | 'EMBEDDING_MODEL_NOT_FOUND' | 'EMBEDDING_RATE_LIMITED'

export class EmbeddingRequestError extends Error {
  readonly code = 'EMBEDDING_REQUEST_FAILED' as const
  declare readonly reply?: HttpReplyInput

  constructor(
    readonly provider: 'OpenAI' | 'Gemini',
    readonly status: number,
    readonly refusal?: EmbeddingRefusal,
    readonly retryAfterMs?: number,
    reply?: HttpReplyInput,
  ) {
    super('EMBEDDING_REQUEST_FAILED')
    this.name = 'EmbeddingRequestError'
    attachHiddenReply(this, reply)
  }
}
