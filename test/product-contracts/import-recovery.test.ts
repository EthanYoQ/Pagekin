import { describe, expect, it, vi } from 'vitest'
import { fixtureGenerationOutcome } from '../helpers/generation-outcome'
import { failureText } from '../../src/i18n/app-errors'
import { shown } from '../../src/i18n/__tests__/shown-locale'
import type { GenerationOutcome, GenerationSession, GenerationTask } from '../../src/services/generation/generation-harness'
import {
  createStructuredBatchExecutor,
  type StructuredBatchContract,
  type StructuredBatchResult,
} from '../../src/services/workflows/structured-batch-executor'

type BlueprintItem = {
  chapterNumber: number
  title: string
}

type TaskPayload = {
  items: number[]
  validatedPrefix: BlueprintItem[]
  compact?: boolean
}

const BLUEPRINT_CONTRACT: StructuredBatchContract<number, BlueprintItem> = {
  buildTask: ({ items, validatedPrefix }) => ({
    purpose: 'import-chapter-blueprints',
    output: 'structured-data',
    messages: [{
      role: 'user',
      content: JSON.stringify({ items, validatedPrefix }),
    }],
  }),
  buildCompactSingleTask: ({ item, validatedPrefix }) => ({
    purpose: 'import-chapter-blueprints:compact-single',
    output: 'structured-data',
    messages: [{
      role: 'user',
      content: JSON.stringify({ items: [item], validatedPrefix, compact: true }),
    }],
  }),
  inputKey: chapterNumber => chapterNumber,
  outputKey: blueprint => blueprint.chapterNumber,
  decode: content => (JSON.parse(content) as { blueprints: BlueprintItem[] }).blueprints,
  validateItem: blueprint => (blueprint.title.trim() ? undefined : 'empty title'),
}

function parseTaskPayload(task: GenerationTask): TaskPayload {
  return JSON.parse(task.messages[0]?.content ?? '{}') as TaskPayload
}

function makeOutcome(
  content: string,
  attempt: number,
  finishReason: GenerationOutcome['finishReason'],
): GenerationOutcome {
  return fixtureGenerationOutcome(content, {
    finishReason,
    budget: {
      attempt,
      requestedOutputTokens: 2048,
      cumulativeRequestedTokens: attempt * 2048,
    },
  })
}

function assertMultiChapterSplitRecovered(
  result: StructuredBatchResult<BlueprintItem>,
  expectedChapters: readonly number[],
): void {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('expected successful split recovery')
  expect(result.receipt.splitCount).toBeGreaterThanOrEqual(1)
  expect(result.items.map(item => item.chapterNumber)).toEqual(expectedChapters)
}

describe('product contract: import-recovery (#1615, #1618)', () => {
  it('[import.multi-chapter-split] auto-splits truncated multi-chapter batches and rejects bf6a66e83 disable-split regression', async () => {
    const createLengthTruncatingSession = () => {
      const dispatchedBatches: number[][] = []
      let attempt = 0
      const session: Pick<GenerationSession, 'complete'> = {
        async complete(task) {
          attempt += 1
          const payload = parseTaskPayload(task)
          dispatchedBatches.push([...payload.items])
          if (payload.items.length > 2) {
            return makeOutcome('{"blueprints":[{"chapterNumber":1', attempt, 'length')
          }
          return makeOutcome(
            JSON.stringify({
              blueprints: payload.items.map(chapterNumber => ({
                chapterNumber,
                title: `第${chapterNumber}章`,
              })),
            }),
            attempt,
            'stop',
          )
        },
      }
      return { session, dispatchedBatches }
    }

    const current = createLengthTruncatingSession()
    const currentResult = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: current.session,
      writingLanguage: 'zh-CN',
      allowPostDispatchContextLengthSplit: false,
    }).execute({
      items: [1, 2, 3, 4],
      limits: { maxBatchItems: 4, maxCompactSingleFallbacks: 4 },
    })

    assertMultiChapterSplitRecovered(currentResult, [1, 2, 3, 4])
    expect(current.dispatchedBatches).toEqual([[1, 2, 3, 4], [1, 2], [3, 4]])

    const handoffSession = createLengthTruncatingSession()
    const observedEvents: Array<{ kind: string; splitAt?: number; itemCount?: number }> = []
    const handoffResult = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: handoffSession.session,
      writingLanguage: 'zh-CN',
      allowPostDispatchContextLengthSplit: false,
      onBeforePostDispatchLengthRecovery: async event => {
        observedEvents.push(
          event.kind === 'split'
            ? { kind: event.kind, splitAt: event.splitAt, itemCount: event.items.length }
            : { kind: event.kind },
        )
        return 'handoff'
      },
    }).execute({
      items: [1, 2, 3, 4],
      limits: { maxBatchItems: 4, maxCompactSingleFallbacks: 4 },
    })
    expect(handoffResult.ok).toBe(false)
    expect(observedEvents).toEqual([{ kind: 'split', splitAt: 2, itemCount: 4 }])

    const historicalBf6a66e83 = createLengthTruncatingSession()
    const regressionResult = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: historicalBf6a66e83.session,
      writingLanguage: 'zh-CN',
      allowPostDispatchContextLengthSplit: false,
      allowPostDispatchIncompleteRetry: false,
    }).execute({
      items: [1, 2, 3, 4],
      limits: { maxBatchItems: 4, maxCompactSingleFallbacks: 4 },
    })

    expect(regressionResult.ok).toBe(false)
    expect(regressionResult.receipt.splitCount).toBe(0)
    expect(() => assertMultiChapterSplitRecovered(regressionResult, [1, 2, 3, 4])).toThrow()
  })

  it('[import.single-chapter-recovery] bounds compact-single retry and returns actionable max-output or switch-model guidance when exhausted', async () => {
    let recoverableAttempts = 0
    const recoverableSession: Pick<GenerationSession, 'complete'> = {
      async complete(task) {
        recoverableAttempts += 1
        const payload = parseTaskPayload(task)
        if (!payload.compact) {
          return makeOutcome('{"blueprints":[{"chapterNumber":1', recoverableAttempts, 'length')
        }
        return makeOutcome(
          JSON.stringify({ blueprints: [{ chapterNumber: 1, title: '精简恢复成功' }] }),
          recoverableAttempts,
          'stop',
        )
      },
    }

    const recovered = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: recoverableSession,
      writingLanguage: 'zh-CN',
    }).execute({
      items: [1],
      limits: { maxBatchItems: 1, maxCompactSingleFallbacks: 1 },
    })

    expect(recovered.ok).toBe(true)
    if (recovered.ok) {
      expect(recovered.items).toEqual([{ chapterNumber: 1, title: '精简恢复成功' }])
    }
    expect(recovered.receipt.compactSingleFallbackCount).toBe(1)
    expect(recovered.receipt.calls).toBe(2)

    let exhaustedAttempts = 0
    const exhaustedSession: Pick<GenerationSession, 'complete'> = {
      async complete() {
        exhaustedAttempts += 1
        return makeOutcome('{"blueprints":[{"chapterNumber":1', exhaustedAttempts, 'length')
      },
    }

    const exhausted = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: exhaustedSession,
      writingLanguage: 'zh-CN',
    }).execute({
      items: [1],
      limits: { maxBatchItems: 1, maxCompactSingleFallbacks: 1 },
    })

    expect(exhausted.ok).toBe(false)
    if (!exhausted.ok) {
      expect(exhausted.failure.code).toBe('limit_exceeded')
      expect(exhausted.failure.reason).toBe('output_limit')
      const zhGuidance = failureText(shown('zh-CN'), exhausted.failure.failure)
      const enGuidance = failureText(shown('en-US'), exhausted.failure.failure)
      expect(zhGuidance).toContain('最大输出')
      expect(zhGuidance).toContain('换个模型')
      expect(enGuidance).toContain('max output')
      expect(enGuidance).toContain('another model')
    }
  })

  it('[import.no-duplicate-dispatch] never duplicates identical post-dispatch requests without remaining fallback budget or after non-length failures', async () => {
    const noBudgetComplete = vi.fn<GenerationSession['complete']>(async () => makeOutcome('{"blueprints":[', 1, 'length'))
    const noBudgetResult = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: { complete: noBudgetComplete },
      writingLanguage: 'zh-CN',
    }).execute({
      items: [1],
      limits: { maxBatchItems: 1, maxCompactSingleFallbacks: 0 },
    })
    expect(noBudgetResult.ok).toBe(false)
    expect(noBudgetComplete).toHaveBeenCalledTimes(1)
    expect(noBudgetResult.receipt.calls).toBe(1)

    const seenPurposes: string[] = []
    const boundedComplete = vi.fn<GenerationSession['complete']>(async task => {
      seenPurposes.push(task.purpose)
      return makeOutcome('{"blueprints":[', seenPurposes.length, 'length')
    })
    const boundedResult = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: { complete: boundedComplete },
      writingLanguage: 'zh-CN',
    }).execute({
      items: [1],
      limits: { maxBatchItems: 1, maxCompactSingleFallbacks: 1 },
    })
    expect(boundedResult.ok).toBe(false)
    expect(boundedComplete).toHaveBeenCalledTimes(2)
    expect(seenPurposes).toEqual([
      'import-chapter-blueprints',
      'import-chapter-blueprints:compact-single',
    ])

    for (const nonLengthFinish of ['error', 'content_filter'] as const) {
      const stopComplete = vi.fn<GenerationSession['complete']>(async () => makeOutcome('', 1, nonLengthFinish))
      const stopResult = await createStructuredBatchExecutor({
        contract: BLUEPRINT_CONTRACT,
        session: { complete: stopComplete },
        writingLanguage: 'zh-CN',
      }).execute({
        items: [1, 2, 3, 4],
        limits: { maxBatchItems: 4, maxCompactSingleFallbacks: 4 },
      })
      expect(stopResult.ok).toBe(false)
      expect(stopComplete).toHaveBeenCalledTimes(1)
    }
  })

  it('[import.no-data-loss] preserves exact chapter set and order across nested splits and fails cleanly rather than dropping chapters', async () => {
    let attempts = 0
    const nestedSession: Pick<GenerationSession, 'complete'> = {
      async complete(task) {
        attempts += 1
        const payload = parseTaskPayload(task)
        if (payload.items.length > 2) {
          return makeOutcome('{"blueprints":[', attempts, 'length')
        }
        if (payload.items.length === 2 && payload.items[0] === 1) {
          return makeOutcome('{"blueprints":[', attempts, 'length')
        }
        if (payload.items.length === 1 && payload.items[0] === 2 && !payload.compact) {
          return makeOutcome('{"blueprints":[', attempts, 'length')
        }
        return makeOutcome(
          JSON.stringify({
            blueprints: payload.items.map(chapterNumber => ({
              chapterNumber,
              title: `第${chapterNumber}章`,
            })),
          }),
          attempts,
          'stop',
        )
      },
    }

    const nestedResult = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: nestedSession,
      writingLanguage: 'zh-CN',
    }).execute({
      items: [1, 2, 3, 4],
      limits: { maxBatchItems: 4, maxCompactSingleFallbacks: 4 },
    })

    expect(nestedResult.ok).toBe(true)
    if (nestedResult.ok) {
      const numbers = nestedResult.items.map(item => item.chapterNumber)
      expect(numbers).toEqual([1, 2, 3, 4])
      expect(new Set(numbers).size).toBe(4)
    }
    expect(nestedResult.receipt.splitCount).toBe(2)
    expect(nestedResult.receipt.compactSingleFallbackCount).toBe(1)

    let partialAttempts = 0
    const partialFailSession: Pick<GenerationSession, 'complete'> = {
      async complete(task) {
        partialAttempts += 1
        const payload = parseTaskPayload(task)
        if (payload.items.length > 1) {
          return makeOutcome('{"blueprints":[', partialAttempts, 'length')
        }
        if (payload.items[0] === 2) {
          return makeOutcome('{"blueprints":[', partialAttempts, 'length')
        }
        return makeOutcome(
          JSON.stringify({ blueprints: [{ chapterNumber: payload.items[0], title: '第一章' }] }),
          partialAttempts,
          'stop',
        )
      },
    }

    const partialResult = await createStructuredBatchExecutor({
      contract: BLUEPRINT_CONTRACT,
      session: partialFailSession,
      writingLanguage: 'zh-CN',
    }).execute({
      items: [1, 2],
      limits: { maxBatchItems: 2, maxCompactSingleFallbacks: 0 },
    })

    expect(partialResult.ok).toBe(false)
    if (!partialResult.ok) {
      expect(partialResult.validatedItems.map(item => item.chapterNumber)).toEqual([1])
      expect(partialResult.failure.reason).toBe('output_limit')
    }
  })
})
