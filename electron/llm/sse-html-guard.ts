import { HTML_PREFIX_LIMIT, isHtmlWebPage } from './connection-advice'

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
    if (this.sawData || this.head.length >= HTML_PREFIX_LIMIT) return
    this.head += chunk.slice(0, HTML_PREFIX_LIMIT - this.head.length)
  }

  markDataEvent(): void {
    this.sawData = true
  }

  isHtmlReply(): boolean {
    return !this.sawData && isHtmlWebPage({ status: this.status, body: this.head, contentType: this.contentType })
  }
}
