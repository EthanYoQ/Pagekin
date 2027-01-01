import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeProjectDatabase, getProjectDb } from '../../database'
import { openCanonicalProjectFixture } from '../../../test/helpers/canonical-project-fixture'
import {
  createImportRunChapterBatchCheckpointId,
  IMPORT_RUN_BLUEPRINT_BATCH_SIZE,
  importBlueprintModelCapKey,
} from '../../../src/shared/import-run'
import { GenerationRunRepository, textHash, type OpenGenerationRunRequest } from '../generation-run-repository'
import { GENERATION_LEDGER_UNREADABLE } from '../generation-ledger-admission'

let projectRoot = ''

beforeEach(() => {
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-gen-repo-'))
  openCanonicalProjectFixture(projectRoot)
})

afterEach(() => {
  closeProjectDatabase()
  fs.rmSync(projectRoot, { recursive: true, force: true })
})

const FROZEN_HASH = textHash('frozen')

function batchCheckpoint(chapters: readonly number[]): string {
  return createImportRunChapterBatchCheckpointId(
    chapters.map(number => ({ number, contentFingerprint: textHash(`chapter-${number}`) })),
  )
}

function openBlueprintImportRun(
  repository: GenerationRunRepository,
  options: {
    importRunId: string
    batchId: string
    nonceSuffix: string
    modelReceipt?: Record<string, unknown>
    parentRootActionId?: string
  },
) {
  const request: OpenGenerationRunRequest = {
    projectId: 'project-1',
    epoch: 'epoch-1',
    operation: 'import-blueprints',
    uiActionNonce: `import:${options.importRunId}:blueprints:${options.batchId}:${options.nonceSuffix}`,
    frozenInputHash: FROZEN_HASH,
    parentRootActionId: options.parentRootActionId,
    fingerprint: {
      chapterBriefHash: FROZEN_HASH,
      authorGuidanceHash: FROZEN_HASH,
      dependencyHash: FROZEN_HASH,
      contextSnapshotHash: FROZEN_HASH,
      templateHash: FROZEN_HASH,
      skillSnapshotHash: FROZEN_HASH,
      modelLeaseRevision: FROZEN_HASH,
      policyHash: FROZEN_HASH,
      outputContractHash: FROZEN_HASH,
    },
    contextSnapshotId: 'context-1',
    sourceManifest: {
      operation: 'import-blueprints',
      importSlot: {
        runId: options.importRunId,
        stage: 'blueprints',
        batchId: options.batchId,
      },
      ...(options.modelReceipt ? { modelReceipt: options.modelReceipt } : {}),
    },
    sourceRefs: [],
    budget: {
      maxPhysicalRequests: 8,
      maxTokenLiability: 100_000,
      maxOutputPerRequest: 16_384,
      maxActiveElapsedMs: 600_000,
    },
  }
  return repository.open(request)
}

describe('GenerationRunRepository.importBlueprintLedgerState downscaledBatchCaps', () => {
  it('returns empty downscaledBatchCaps when there are no split blueprint runs', () => {
    const repository = new GenerationRunRepository(getProjectDb)
    expect(repository.importBlueprintLedgerState('run-empty', [], [])).toEqual({
      splitBatches: {},
      downscaledBatchCaps: {},
    })

    const batch123 = batchCheckpoint([1, 2, 3])
    const activeRun = openBlueprintImportRun(repository, {
      importRunId: 'run-active',
      batchId: batch123,
      nonceSuffix: 'active',
      modelReceipt: { modelId: 'model-a', modelRevision: textHash('rev-a1') },
    })
    expect(activeRun.runId).toBeTruthy()
    expect(repository.importBlueprintLedgerState('run-active', [], [])).toEqual({
      splitBatches: {},
      downscaledBatchCaps: {},
      activeBatch: batch123,
    })
  })

  it('derives cap 2 from a 3-chapter split and tightens to cap 1 from a 2-chapter split regardless of order', () => {
    const db = getProjectDb()!
    const repository = new GenerationRunRepository(getProjectDb)
    const revA1 = textHash('rev-a1')
    const revB1 = textHash('rev-b1')
    const batch123 = batchCheckpoint([1, 2, 3])
    const batch23 = batchCheckpoint([2, 3])
    const batch45 = batchCheckpoint([4, 5])
    const batch678 = batchCheckpoint([6, 7, 8])

    const run123 = openBlueprintImportRun(repository, {
      importRunId: 'run-1',
      batchId: batch123,
      nonceSuffix: 'r1',
      modelReceipt: { modelId: 'model-a', modelRevision: revA1 },
    })
    db.transaction(() => {
      repository.retireSplitImportBlueprintRunsWithinTransaction([run123.runId], run123.runId, 1)
    }).immediate()

    expect(importBlueprintModelCapKey('model-a', revA1)).toBe(`model-a:${revA1}`)
    expect(repository.importBlueprintLedgerState('run-1', [], []).downscaledBatchCaps).toEqual({
      [`model-a:${revA1}`]: 2,
    })

    const run23 = openBlueprintImportRun(repository, {
      importRunId: 'run-1',
      batchId: batch23,
      nonceSuffix: 'r2',
      modelReceipt: { modelId: 'model-a', modelRevision: revA1 },
      parentRootActionId: run123.rootActionId,
    })
    const run45 = openBlueprintImportRun(repository, {
      importRunId: 'run-1',
      batchId: batch45,
      nonceSuffix: 'r3',
      modelReceipt: { modelId: 'model-b', modelRevision: revB1 },
    })
    const run678 = openBlueprintImportRun(repository, {
      importRunId: 'run-1',
      batchId: batch678,
      nonceSuffix: 'r4',
      modelReceipt: { modelId: 'model-b', modelRevision: revB1 },
    })
    db.transaction(() => {
      repository.retireSplitImportBlueprintRunsWithinTransaction([run23.runId], run23.runId, 1)
      repository.retireSplitImportBlueprintRunsWithinTransaction([run45.runId], run45.runId, 1)
      repository.retireSplitImportBlueprintRunsWithinTransaction([run678.runId], run678.runId, 1)
    }).immediate()

    const state = repository.importBlueprintLedgerState('run-1', [], [])
    expect(state.downscaledBatchCaps).toEqual({
      [importBlueprintModelCapKey('model-a', revA1)]: 1,
      [importBlueprintModelCapKey('model-b', revB1)]: 1,
    })
    for (const cap of Object.values(state.downscaledBatchCaps)) {
      expect(cap).toBeGreaterThanOrEqual(1)
      expect(cap).toBeLessThanOrEqual(IMPORT_RUN_BLUEPRINT_BATCH_SIZE - 1)
    }
  })

  it('isolates downscaled caps by modelId and modelRevision so switching model or revision starts fresh', () => {
    const db = getProjectDb()!
    const repository = new GenerationRunRepository(getProjectDb)
    const revLowMaxTokens = textHash('rev-low-max-tokens')
    const revHigherMaxTokens = textHash('rev-higher-max-tokens')
    const revOtherModel = textHash('rev-other-model')
    const batch123 = batchCheckpoint([1, 2, 3])
    const batch456 = batchCheckpoint([4, 5, 6])

    const runOldRev = openBlueprintImportRun(repository, {
      importRunId: 'run-iso',
      batchId: batch123,
      nonceSuffix: 'old',
      modelReceipt: { modelId: 'deepseek-r1', modelRevision: revLowMaxTokens },
    })
    const runOtherModel = openBlueprintImportRun(repository, {
      importRunId: 'run-iso',
      batchId: batch456,
      nonceSuffix: 'other',
      modelReceipt: { modelId: 'gpt-4o', modelRevision: revOtherModel },
    })
    db.transaction(() => {
      repository.retireSplitImportBlueprintRunsWithinTransaction([runOldRev.runId], runOldRev.runId, 1)
      repository.retireSplitImportBlueprintRunsWithinTransaction([runOtherModel.runId], runOtherModel.runId, 1)
    }).immediate()

    const caps = repository.importBlueprintLedgerState('run-iso', [], []).downscaledBatchCaps
    expect(caps[importBlueprintModelCapKey('deepseek-r1', revLowMaxTokens)]).toBe(2)
    expect(caps[importBlueprintModelCapKey('gpt-4o', revOtherModel)]).toBe(2)
    expect(caps[importBlueprintModelCapKey('deepseek-r1', revHigherMaxTokens)]).toBeUndefined()
    expect(caps[importBlueprintModelCapKey('claude-sonnet', revOtherModel)]).toBeUndefined()
  })

  it('skips split records missing modelId/modelRevision, legacy oversized splits, other runs, and sealed roots', () => {
    const db = getProjectDb()!
    const repository = new GenerationRunRepository(getProjectDb)
    const revValid = textHash('rev-valid')
    const batchMissingReceipt = batchCheckpoint([1, 2, 3])
    const batchMissingRev = batchCheckpoint([4, 5, 6])
    const batchEmptyId = batchCheckpoint([7, 8, 9])
    const batchLegacy5 = batchCheckpoint([10, 11, 12, 13, 14])
    const batchOtherRun = batchCheckpoint([1, 2])
    const batchSealed = batchCheckpoint([15, 16])

    const runNoReceipt = openBlueprintImportRun(repository, {
      importRunId: 'run-safe',
      batchId: batchMissingReceipt,
      nonceSuffix: 'no-receipt',
    })
    const runNoRev = openBlueprintImportRun(repository, {
      importRunId: 'run-safe',
      batchId: batchMissingRev,
      nonceSuffix: 'no-rev',
      modelReceipt: { modelId: 'model-a' },
    })
    const runEmptyId = openBlueprintImportRun(repository, {
      importRunId: 'run-safe',
      batchId: batchEmptyId,
      nonceSuffix: 'empty-id',
      modelReceipt: { modelId: '   ', modelRevision: revValid },
    })
    const runLegacy5 = openBlueprintImportRun(repository, {
      importRunId: 'run-safe',
      batchId: batchLegacy5,
      nonceSuffix: 'legacy-5',
      modelReceipt: { modelId: 'model-legacy', modelRevision: revValid },
    })
    const runOtherImport = openBlueprintImportRun(repository, {
      importRunId: 'run-another',
      batchId: batchOtherRun,
      nonceSuffix: 'other-run',
      modelReceipt: { modelId: 'model-other', modelRevision: revValid },
    })
    const runSealed = openBlueprintImportRun(repository, {
      importRunId: 'run-safe',
      batchId: batchSealed,
      nonceSuffix: 'sealed',
      modelReceipt: { modelId: 'model-sealed', modelRevision: revValid },
    })
    db.transaction(() => {
      repository.retireSplitImportBlueprintRunsWithinTransaction([runNoReceipt.runId], runNoReceipt.runId, 1)
      repository.retireSplitImportBlueprintRunsWithinTransaction([runNoRev.runId], runNoRev.runId, 1)
      repository.retireSplitImportBlueprintRunsWithinTransaction([runEmptyId.runId], runEmptyId.runId, 1)
      repository.retireSplitImportBlueprintRunsWithinTransaction([runLegacy5.runId], runLegacy5.runId, 2)
      repository.retireSplitImportBlueprintRunsWithinTransaction([runOtherImport.runId], runOtherImport.runId, 1)
      repository.retireSplitImportBlueprintRunsWithinTransaction([runSealed.runId], runSealed.runId, 1)
    }).immediate()
    db.prepare('UPDATE generation_roots SET blocked_code=? WHERE root_action_id=?')
      .run(GENERATION_LEDGER_UNREADABLE, runSealed.rootActionId)

    const state = repository.importBlueprintLedgerState('run-safe', [], [])
    expect(state.splitBatches[batchMissingReceipt]).toBe(1)
    expect(state.splitBatches[batchMissingRev]).toBe(1)
    expect(state.splitBatches[batchEmptyId]).toBe(1)
    expect(state.splitBatches[batchLegacy5]).toBe(2)
    expect(state.splitBatches[batchSealed]).toBeUndefined()
    expect(state.downscaledBatchCaps).toEqual({})
  })
})
