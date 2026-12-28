import { expect, it } from 'vitest'
import { createModelExecutionLeaseReceipt } from '../../../electron/services/model-execution-lease'
import type { ModelProfile } from '../ipc-channels'
import { modelExecutionParamsChanged, modelExecutionRevisionInput } from '../model-execution-revision'
import { applyAutoProbeResultToStoredModel, resolveAutoProbeFingerprint } from '../reasoning-auto-probe'

it('keeps the execution revision stable when learned evidence is written or refreshed', () => {
  const model: ModelProfile = {
    id: 'test', name: 'test', provider: 'custom', protocol: 'openai', modelName: 'unknown',
    baseUrl: 'https://relay.example/v1', apiKey: 'test', temperature: 0.7, maxTokens: 4096, purposes: ['generation'],
  }
  const probedFor = resolveAutoProbeFingerprint(model)!
  const mapping = { adapter: 'openai-reasoning-effort', supportedEfforts: ['low'], providerValues: { low: 'low' } } as const
  const learned = applyAutoProbeResultToStoredModel(model, probedFor, {
    status: 'probed', attempts: [], mapping, provenance: { source: 'probed', probedFor, probedAt: '2026-12-19T00:00:00Z' },
  })!
  expect(learned.reasoningAutoProbe).toMatchObject({ version: 2, status: 'probed', mapping })
  expect(modelExecutionRevisionInput(learned)).toEqual(modelExecutionRevisionInput(model))
  const lease = { leaseId: 'lease', createdAt: 1, expiresAt: 2 }
  expect(createModelExecutionLeaseReceipt(learned, lease).modelRevision).toBe(createModelExecutionLeaseReceipt(model, lease).modelRevision)
  expect(modelExecutionParamsChanged(model, learned)).toBe(false)
  expect(modelExecutionParamsChanged(learned, { ...learned, reasoningMapping: mapping })).toBe(true)
})
