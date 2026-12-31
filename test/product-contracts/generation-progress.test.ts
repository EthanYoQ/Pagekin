import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { M01_GENERATION_SQL } from '../../electron/migrations/m01-generation-runs'
import {
  GenerationRunRepository,
  textHash,
  type OpenGenerationRunRequest,
} from '../../electron/repositories/generation-run-repository'
import {
  createGenerationRunService,
  type ExecuteGenerationRequest,
  type GenerationExecutionReceipt,
  type GenerationProviderUsage,
} from '../../electron/services/generation-run-service'

const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
const openDbs: import('better-sqlite3').Database[] = []

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    if (db.open) db.close()
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const BASE_USAGE: GenerationProviderUsage = {
  promptTokens: 50,
  completionTokens: 50,
  totalTokens: 100,
  reasoningTokens: 20,
  accounting: 'included-in-completion',
  totalIncludesReasoning: true,
  trusted: true,
}

function createGenerationFixture(budgetOverrides: Partial<OpenGenerationRunRequest['budget']> = {}) {
  const db = new Database(':memory:')
  openDbs.push(db)
  db.pragma('foreign_keys=ON')
  db.exec(M01_GENERATION_SQL)
  let now = 1000
  const repository = new GenerationRunRepository(() => db, () => now)
  const hash = textHash('contract-frozen-input')
  const fingerprint = {
    chapterBriefHash: hash,
    authorGuidanceHash: hash,
    dependencyHash: hash,
    contextSnapshotHash: hash,
    templateHash: hash,
    skillSnapshotHash: hash,
    modelLeaseRevision: hash,
    policyHash: hash,
    outputContractHash: hash,
  }
  const openRequest: OpenGenerationRunRequest = {
    projectId: 'contract-project',
    epoch: 'contract-epoch',
    operation: 'write',
    uiActionNonce: 'contract-click',
    frozenInputHash: hash,
    fingerprint,
    contextSnapshotId: 'contract-context',
    sourceManifest: { kind: 'synthetic-frozen-sources', operation: 'write' },
    sourceRefs: [],
    budget: {
      maxPhysicalRequests: 2,
      maxTokenLiability: 500,
      maxOutputPerRequest: 100,
      maxActiveElapsedMs: 10_000,
      ...budgetOverrides,
    },
  }
  const usagePolicy = {
    estimatorVersion: 'contract-v1',
    safetyMarginTokens: 10,
    reasoning: 'included-in-completion' as const,
    canBoundTotalLiability: true,
  }
  const makeRequest = (runId: string, nonce = 'call'): ExecuteGenerationRequest => ({
    runId,
    invocationNonce: nonce,
    requestHash: textHash(nonce),
    providerRequest: { prompt: 'chapter-draft' },
    reservedTokens: 200,
    requestedOutputTokens: 100,
    inputUpperBoundTokens: 90,
    reasoningUpperBoundTokens: 0,
    usagePolicy,
  })
  return {
    db,
    repository,
    openRequest,
    makeRequest,
    setNow: (value: number) => {
      now = value
    },
  }
}

function assertContinuousThinkingCompleted(
  receipt: GenerationExecutionReceipt,
  expectedText: string,
  deliveredReasoningChars: number,
  minimumReasoningChars: number,
): void {
  expect(receipt.failureCode).toBeUndefined()
  expect(receipt.result?.finishReason).toBe('stop')
  expect(receipt.artifact?.text).toBe(expectedText)
  expect(deliveredReasoningChars).toBeGreaterThanOrEqual(minimumReasoningChars)
}

async function runHistorical8fda60e8aFixedWallMutant(options: {
  chunkCount: number
  chunkSize: number
  intervalMs: number
  staticCharCap: number
  staticPreAnswerLimitMs: number
}): Promise<{
  receipt: GenerationExecutionReceipt
  deliveredReasoningChars: number
  elapsedBeforeStopMs: number
  triggeredBy: 'char-cap' | 'time-wall' | 'none'
}> {
  const fixture = createGenerationFixture({ maxActiveElapsedMs: 15_000 })
  let deliveredReasoningChars = 0
  let reasoningChars = 0
  let elapsedBeforeAnswerMs = 0
  let triggeredBy: 'char-cap' | 'time-wall' | 'none' = 'none'
  const service = createGenerationRunService({
    repository: fixture.repository,
    onReasoning: ({ text }) => {
      deliveredReasoningChars += text.length
    },
    dispatch: async (_request, callbacks) => {
      for (let index = 0; index < options.chunkCount; index += 1) {
        const chunk = '思'.repeat(options.chunkSize)
        reasoningChars += chunk.length
        if (reasoningChars > options.staticCharCap) {
          triggeredBy = 'char-cap'
          throw new Error('GENERATION_REASONING_LIMIT_EXCEEDED')
        }
        if (elapsedBeforeAnswerMs >= options.staticPreAnswerLimitMs) {
          triggeredBy = 'time-wall'
          throw new Error('GENERATION_REASONING_LIMIT_EXCEEDED')
        }
        callbacks.onReasoning?.(chunk)
        await vi.advanceTimersByTimeAsync(options.intervalMs)
        elapsedBeforeAnswerMs += options.intervalMs
      }
      callbacks.onVisible({ kind: 'delta', text: '终稿正文' })
      return { usage: BASE_USAGE, finishReason: 'stop' }
    },
  })
  const run = service.open(fixture.openRequest)
  const receipt = await service.execute(fixture.makeRequest(run.runId))
  return {
    receipt,
    deliveredReasoningChars,
    elapsedBeforeStopMs: elapsedBeforeAnswerMs,
    triggeredBy,
  }
}

describe('product contract: generation-progress (#1539)', () => {
  it('[generation.continuous-thinking-completes] active thinking chunks renew deadline beyond legacy caps and finish with visible prose', async () => {
    vi.useFakeTimers()
    const fixture = createGenerationFixture({ maxActiveElapsedMs: 10_000 })
    let deliveredReasoningChars = 0
    const service = createGenerationRunService({
      repository: fixture.repository,
      onReasoning: ({ text }) => {
        deliveredReasoningChars += text.length
      },
      dispatch: async (_request, callbacks) => {
        for (let index = 0; index < 10; index += 1) {
          callbacks.onReasoning?.('思'.repeat(2_000))
          await vi.advanceTimersByTimeAsync(4_000)
        }
        callbacks.onVisible({ kind: 'delta', text: '终稿正文' })
        return { usage: BASE_USAGE, finishReason: 'stop' }
      },
    })
    const run = service.open(fixture.openRequest)
    const receipt = await service.execute(fixture.makeRequest(run.runId))
    assertContinuousThinkingCompleted(receipt, '终稿正文', deliveredReasoningChars, 20_000)

    const historicalCharCap = await runHistorical8fda60e8aFixedWallMutant({
      chunkCount: 10,
      chunkSize: 2_000,
      intervalMs: 4_000,
      staticCharCap: 6_144,
      staticPreAnswerLimitMs: Number.POSITIVE_INFINITY,
    })
    expect(historicalCharCap.triggeredBy).toBe('char-cap')
    expect(historicalCharCap.receipt.failureCode).toBe('GENERATION_REASONING_LIMIT_EXCEEDED')
    expect(() => assertContinuousThinkingCompleted(
      historicalCharCap.receipt,
      '终稿正文',
      historicalCharCap.deliveredReasoningChars,
      20_000,
    )).toThrow()
  })

  it('[generation.stall-stops-cleanly] true silence, whitespace-only chunks, and transport drops stop with exact failure codes', async () => {
    vi.useFakeTimers()
    const stallFixture = createGenerationFixture({ maxActiveElapsedMs: 10_000 })
    let abortedOnStall = false
    const stallService = createGenerationRunService({
      repository: stallFixture.repository,
      dispatch: async (_request, callbacks) => new Promise((_resolve, reject) => {
        callbacks.signal.addEventListener('abort', () => {
          abortedOnStall = true
          reject(new Error('ABORTED'))
        }, { once: true })
        setTimeout(() => {
          callbacks.onReasoning?.('   \n\t ')
          callbacks.onVisible({ kind: 'delta', text: '  ' })
        }, 4_000)
      }),
    })
    const stallRun = stallService.open(stallFixture.openRequest)
    const pendingStall = stallService.execute(stallFixture.makeRequest(stallRun.runId))
    await vi.advanceTimersByTimeAsync(10_500)
    const stallReceipt = await pendingStall
    expect(abortedOnStall).toBe(true)
    expect(stallReceipt.failureCode).toBe('ROOT_BUDGET_EXHAUSTED')
    expect(stallReceipt.attempt.status).toBe('unknown')

    const netFixture = createGenerationFixture({ maxActiveElapsedMs: 10_000 })
    const netService = createGenerationRunService({
      repository: netFixture.repository,
      dispatch: async () => {
        throw new Error('ECONNRESET')
      },
    })
    const netRun = netService.open(netFixture.openRequest)
    const netReceipt = await netService.execute(netFixture.makeRequest(netRun.runId))
    expect(netReceipt.failureCode).toBe('NETWORK_ERROR')
  })

  it('[generation.user-cancel-stops-cleanly] explicit user cancellation aborts provider signal and preserves saved visible prefix', async () => {
    const fixture = createGenerationFixture({ maxActiveElapsedMs: 10_000 })
    let providerAborted = false
    const service = createGenerationRunService({
      repository: fixture.repository,
      dispatch: async (_request, callbacks) => {
        callbacks.onReasoning?.('先思考人物动机')
        callbacks.onVisible({ kind: 'delta', text: '已经写出的前缀' })
        return new Promise((_resolve, reject) => {
          callbacks.signal.addEventListener('abort', () => {
            providerAborted = true
            reject(new Error('USER_CANCELLED'))
          }, { once: true })
        })
      },
    })
    const run = service.open(fixture.openRequest)
    const execution = service.execute(fixture.makeRequest(run.runId))
    service.cancel(run.rootActionId)
    const receipt = await execution
    expect(providerAborted).toBe(true)
    expect(receipt.failureCode).toBe('GENERATION_CANCELLED')
    expect(receipt.attempt.status).toBe('unknown')
    expect(receipt.artifact?.text).toBe('已经写出的前缀')
    expect(fixture.repository.budget(run.rootActionId).root.status).toBe('cancelled')
    expect(service.get(run.runId).status).toBe('cancelled')
    expect(fixture.repository.budget(run.rootActionId).blockedCode).toBeNull()
  })

  it('[generation.provider-rejection-surfaces] terminal provider rejections and exhausted physical request budgets surface exact codes', async () => {
    const terminalCodes = [
      'GENERATION_PROVIDER_AUTH_FAILED',
      'GENERATION_PROVIDER_NO_BALANCE',
      'GENERATION_CONTEXT_LENGTH_EXCEEDED',
    ] as const
    for (const code of terminalCodes) {
      const fixture = createGenerationFixture({ maxPhysicalRequests: 3 })
      const dispatch = vi.fn(async () => {
        throw new Error(code)
      })
      const service = createGenerationRunService({ repository: fixture.repository, dispatch })
      const run = service.open(fixture.openRequest)
      const receipt = await service.execute(fixture.makeRequest(run.runId))
      expect(receipt.failureCode).toBe(code)
      expect(dispatch).toHaveBeenCalledTimes(1)
    }

    const budgetFixture = createGenerationFixture({ maxPhysicalRequests: 1 })
    const okDispatch = vi.fn(async () => ({ usage: BASE_USAGE, finishReason: 'stop' }))
    const budgetService = createGenerationRunService({ repository: budgetFixture.repository, dispatch: okDispatch })
    const budgetRun = budgetService.open(budgetFixture.openRequest)
    const first = await budgetService.execute(budgetFixture.makeRequest(budgetRun.runId, 'first'))
    expect(first.result?.finishReason).toBe('stop')
    await expect(budgetService.execute(budgetFixture.makeRequest(budgetRun.runId, 'second')))
      .rejects.toThrow('ROOT_BUDGET_EXHAUSTED')
    expect(okDispatch).toHaveBeenCalledTimes(1)
  })

  it('[generation.no-fixed-wall-during-active-thinking] rejects fixed char/time termination while reasoning chunks keep arriving (8fda60e8a negative control)', async () => {
    vi.useFakeTimers()
    const fixture = createGenerationFixture({ maxActiveElapsedMs: 15_000 })
    let deliveredReasoningChars = 0
    const service = createGenerationRunService({
      repository: fixture.repository,
      onReasoning: ({ text }) => {
        deliveredReasoningChars += text.length
      },
      dispatch: async (_request, callbacks) => {
        for (let index = 0; index < 15; index += 1) {
          callbacks.onReasoning?.('推'.repeat(1_500))
          await vi.advanceTimersByTimeAsync(8_000)
        }
        callbacks.onVisible({ kind: 'delta', text: '长推理后的稳定正文' })
        return { usage: BASE_USAGE, finishReason: 'stop' }
      },
    })
    const run = service.open(fixture.openRequest)
    const receipt = await service.execute(fixture.makeRequest(run.runId))
    assertContinuousThinkingCompleted(receipt, '长推理后的稳定正文', deliveredReasoningChars, 22_500)

    const historicalCharCap = await runHistorical8fda60e8aFixedWallMutant({
      chunkCount: 15,
      chunkSize: 1_500,
      intervalMs: 8_000,
      staticCharCap: 16_384,
      staticPreAnswerLimitMs: Number.POSITIVE_INFINITY,
    })
    expect(historicalCharCap.triggeredBy).toBe('char-cap')
    expect(historicalCharCap.elapsedBeforeStopMs).toBeLessThan(90_000)
    expect(historicalCharCap.receipt.failureCode).toBe('GENERATION_REASONING_LIMIT_EXCEEDED')
    expect(() => assertContinuousThinkingCompleted(
      historicalCharCap.receipt,
      '长推理后的稳定正文',
      historicalCharCap.deliveredReasoningChars,
      22_500,
    )).toThrow()

    const historicalTimeWall = await runHistorical8fda60e8aFixedWallMutant({
      chunkCount: 15,
      chunkSize: 400,
      intervalMs: 8_000,
      staticCharCap: Number.POSITIVE_INFINITY,
      staticPreAnswerLimitMs: 90_000,
    })
    expect(historicalTimeWall.triggeredBy).toBe('time-wall')
    expect(historicalTimeWall.elapsedBeforeStopMs).toBeGreaterThanOrEqual(90_000)
    expect(historicalTimeWall.receipt.failureCode).toBe('GENERATION_REASONING_LIMIT_EXCEEDED')
    expect(() => assertContinuousThinkingCompleted(
      historicalTimeWall.receipt,
      '长推理后的稳定正文',
      historicalTimeWall.deliveredReasoningChars,
      6_000,
    )).toThrow()
  })
})
