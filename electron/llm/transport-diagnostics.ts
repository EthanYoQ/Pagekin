import { ignoreFailureSync } from '../../src/shared/ignore-failure'
import { safeTransportError, transportTimedOut, type GenerationTransportDiagnostics } from '../../src/shared/generation-contract'
import { refusedRedirect } from '../../src/shared/connection-failure'
import { proxyFailureCode } from '../network-proxy'

const NOTIFY_INTERVAL_MS = 250

export class StreamTransportDiagnostics {
  private readonly started = performance.now()
  private notifiedAt = -Infinity
  networkFailure = false
  private readonly value: GenerationTransportDiagnostics = { startedAt: Date.now(), elapsedMs: 0,
    firstResponseMs: null, lastResponseMs: null, lastOutputMs: null, phase: 'request', visibleEvents: 0, reasoningEvents: 0 }

  constructor(private readonly onDiagnostics?: (diagnostics: GenerationTransportDiagnostics) => void) {
    this.notify()
  }

  private elapsed(): number {
    return Math.max(0, Math.round(performance.now() - this.started))
  }

  private notify(force = false): void {
    this.value.elapsedMs = this.elapsed()
    if (!force && !this.value.endReason && this.value.elapsedMs - this.notifiedAt < NOTIFY_INTERVAL_MS) return
    this.notifiedAt = this.value.elapsedMs
    ignoreFailureSync('Transport diagnostics callback failed', () => this.onDiagnostics?.({ ...this.value }))
  }

  async response(request: Promise<Response>): Promise<Response> {
    let res: Response
    try {
      res = await request
    } catch (error) {
      const transport = safeTransportError(error)
      const isAbort = (error as { name?: unknown } | null)?.name === 'AbortError' || transport.errorCode === 'ABORT_ERR'
      this.networkFailure = !isAbort && ((error instanceof TypeError && error.message === 'fetch failed')
        || Boolean(transport.errorCode || transport.causeCode || transportTimedOut(transport)))
      const proxyFailure = this.networkFailure && proxyFailureCode(error)
      if (proxyFailure) this.value.errorCode = proxyFailure
      if (refusedRedirect(error)) this.value.errorCode = 'CONNECTION_REDIRECTED'
      throw error
    }
    this.value.phase = 'response'
    if (Number.isInteger(res.status)) this.value.httpStatus = res.status
    this.notify(true)
    return res
  }

  streaming(): void {
    this.value.phase = 'stream'
  }

  async read(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<ReadableStreamReadResult<Uint8Array>> {
    let result: ReadableStreamReadResult<Uint8Array>
    try {
      result = await reader.read()
    } catch (error) {
      this.networkFailure = (error as { name?: unknown } | null)?.name !== 'AbortError'
      throw error
    }
    if (!result.done && result.value.byteLength) {
      const elapsed = this.elapsed()
      const firstResponse = this.value.firstResponseMs === null
      this.value.firstResponseMs ??= elapsed
      this.value.lastResponseMs = elapsed
      this.notify(firstResponse)
    }
    return result
  }

  output(kind: 'visibleEvents' | 'reasoningEvents', text: string): void {
    if (!text.trim()) return
    const previousOutput = this.value.lastOutputMs
    this.value[kind]++
    this.value.lastOutputMs = this.elapsed()
    this.notify(previousOutput === null || this.value.lastOutputMs - previousOutput >= NOTIFY_INTERVAL_MS)
  }

  observeReasoning(): void {
    if (this.value.reasoningEvents === 0) this.value.reasoningEvents = 1
  }

  errorCode(code: string): void {
    this.value.errorCode = code
  }

  fail(code: string): void {
    this.value.endReason = 'failed'
    this.value.errorCode = code
    this.notify()
  }

  completed(): void {
    this.value.phase = 'complete'
    this.value.endReason = 'completed'
    this.notify()
  }

  interrupted(error: unknown, aborted: boolean): void {
    Object.assign(this.value, safeTransportError(error))
    this.value.endReason = aborted ? 'cancelled' : 'failed'
    this.notify()
  }
}
