import { describe, expect, it, vi } from 'vitest'
import { MAIN_GENERATION_POLICY } from '../../../../../electron/services/main-generation-plan'
import { GENERATION_ABSOLUTE_BUDGET_LIMITS, type CompletionPort } from '../../../generation/test-harness'
import { DEFAULT_TEST_GENERATION_POLICY, fakeRuntimeDependencies } from './workflow-generation-runtime.fixture'

describe('fake workflow generation runtime', () => {
  it('keeps GENERATION_ABSOLUTE_BUDGET_LIMITS aligned 1:1 with MAIN_GENERATION_POLICY.budget', () => {
    expect(DEFAULT_TEST_GENERATION_POLICY).toBe(GENERATION_ABSOLUTE_BUDGET_LIMITS)
    expect(GENERATION_ABSOLUTE_BUDGET_LIMITS).toEqual({
      maxAttempts: MAIN_GENERATION_POLICY.budget.maxPhysicalRequests,
      maxRequestedOutputTokens: MAIN_GENERATION_POLICY.budget.maxTokenLiability,
      maxRequestedOutputTokensPerAttempt: MAIN_GENERATION_POLICY.budget.maxOutputPerRequest,
      deadlineMs: MAIN_GENERATION_POLICY.budget.maxActiveElapsedMs,
    })
  })

  it('issues a distinct lease to every runtime, even for the same model', async () => {
    const complete = vi.fn<CompletionPort['complete']>().mockResolvedValue({ content: '{}', finishReason: 'stop' })
    const dependencies = fakeRuntimeDependencies(complete)

    for (let index = 0; index < 2; index += 1) {
      const runtime = await dependencies.createRuntime({ modelId: 'same-model' })
      await runtime.execute(({ session }) => session.complete({
        purpose: 'fixture-lease-probe',
        output: 'structured-data',
        messages: [{ role: 'user', content: 'probe' }],
      }))
    }

    const leaseIds = complete.mock.calls.map(([request]) => request.modelExecutionLeaseId)
    expect(leaseIds).toHaveLength(2)
    expect(new Set(leaseIds).size).toBe(2)
  })
})
