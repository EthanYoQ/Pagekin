import { isHtmlWebPage } from './connection-advice'

const SSE_HTML_HEAD_LIMIT = 4_096

export class SseHtmlGuard {
  private head = ''
  private sawData = false
  private readonly status: number
  private readonly contentType: string | undefined

  constructor(response: { status?: number; headers?: { get?: (name: string) => string | null } }) {
    this.status = response.status ?? 200
    this.contentType = response.headers?.get?.('content-type') ?? undefined
  }

  capture(chunk: string): void {
    if (this.sawData || this.head.length >= SSE_HTML_HEAD_LIMIT) return
    this.head += chunk.slice(0, SSE_HTML_HEAD_LIMIT - this.head.length)
  }

  markDataEvent(): void {
    this.sawData = true
  }

  isHtmlReply(): boolean {
    return !this.sawData && isHtmlWebPage({ status: this.status, body: this.head, contentType: this.contentType })
  }
}
