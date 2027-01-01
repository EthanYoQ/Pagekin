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

  it('attributes split caps only to the final split run in a retry chain without polluting failed predecessors', () => {
    const db = getProjectDb()!
    const repository = new GenerationRunRepository(getProjectDb)
    const revA1 = textHash('rev-a1')
    const revB1 = textHash('rev-b1')
    const revC1 = textHash('rev-c1')
    const revC2 = textHash('rev-c2')
    const revD1 = textHash('rev-d1')
    const batch123 = batchCheckpoint([1, 2, 3])
    const batch456 = batchCheckpoint([4, 5, 6])
    const batch789 = batchCheckpoint([7, 8, 9])

    const runModelAFailed = openBlueprintImportRun(repository, {
      importRunId: 'run-chain',
      batchId: batch123,
      nonceSuffix: 'attempt-1',
      modelReceipt: { modelId: 'model-a', modelRevision: revA1 },
    })
    const runModelBLength = openBlueprintImportRun(repository, {
      importRunId: 'run-chain',
      batchId: batch123,
      nonceSuffix: `retry:${runModelAFailed.runId}`,
      modelReceipt: { modelId: 'model-b', modelRevision: revB1 },
      parentRootActionId: runModelAFailed.rootActionId,
    })

    const runRev1Failed = openBlueprintImportRun(repository, {
      importRunId: 'run-chain',
      batchId: batch456,
      nonceSuffix: 'rev-1',
      modelReceipt: { modelId: 'model-c', modelRevision: revC1 },
    })
    const runRev2Length = openBlueprintImportRun(repository, {
      importRunId: 'run-chain',
      batchId: batch456,
      nonceSuffix: `retry:${runRev1Failed.runId}`,
      modelReceipt: { modelId: 'model-c', modelRevision: revC2 },
      parentRootActionId: runRev1Failed.rootActionId,
    })

    const runWithReceiptFailed = openBlueprintImportRun(repository, {
      importRunId: 'run-chain',
      batchId: batch789,
      nonceSuffix: 'legacy-1',
      modelReceipt: { modelId: 'model-d', modelRevision: revD1 },
    })
    const runMissingReceiptLength = openBlueprintImportRun(repository, {
      importRunId: 'run-chain',
      batchId: batch789,
      nonceSuffix: `retry:${runWithReceiptFailed.runId}`,
      parentRootActionId: runWithReceiptFailed.rootActionId,
    })

    db.transaction(() => {
      repository.retireSplitImportBlueprintRunsWithinTransaction(
        [runModelAFailed.runId, runModelBLength.runId],
        runModelBLength.runId,
        1,
      )
      repository.retireSplitImportBlueprintRunsWithinTransaction(
        [runRev1Failed.runId, runRev2Length.runId],
        runRev2Length.runId,
        1,
      )
      repository.retireSplitImportBlueprintRunsWithinTransaction(
        [runWithReceiptFailed.runId, runMissingReceiptLength.runId],
        runMissingReceiptLength.runId,
        1,
      )
    }).immediate()

    const caps = repository.importBlueprintLedgerState('run-chain', [], []).downscaledBatchCaps
    expect(caps).toEqual({
      [importBlueprintModelCapKey('model-b', revB1)]: 2,
      [importBlueprintModelCapKey('model-c', revC2)]: 2,
    })
    expect(caps[importBlueprintModelCapKey('model-a', revA1)]).toBeUndefined()
    expect(caps[importBlueprintModelCapKey('model-c', revC1)]).toBeUndefined()
    expect(caps[importBlueprintModelCapKey('model-d', revD1)]).toBeUndefined()
  })

  it('clears downscaled cap attribution when a later non-split run supersedes the same batchId', () => {
    const db = getProjectDb()!
    const repository = new GenerationRunRepository(getProjectDb)
    const revA1 = textHash('rev-a1')
    const batch123 = batchCheckpoint([1, 2, 3])
    const batch45 = batchCheckpoint([4, 5])

    const split3Run = openBlueprintImportRun(repository, {
      importRunId: 'run-supersede',
      batchId: batch123,
      nonceSuffix: 'split-3',
      modelReceipt: { modelId: 'model-a', modelRevision: revA1 },
    })
    const split2Run = openBlueprintImportRun(repository, {
      importRunId: 'run-supersede',
      batchId: batch45,
      nonceSuffix: 'split-2',
      modelReceipt: { modelId: 'model-a', modelRevision: revA1 },
    })
    db.transaction(() => {
      repository.retireSplitImportBlueprintRunsWithinTransaction([split3Run.runId], split3Run.runId, 1)
      repository.retireSplitImportBlueprintRunsWithinTransaction([split2Run.runId], split2Run.runId, 1)
    }).immediate()
    expect(repository.importBlueprintLedgerState('run-supersede', [], []).downscaledBatchCaps).toEqual({
      [importBlueprintModelCapKey('model-a', revA1)]: 1,
    })

    openBlueprintImportRun(repository, {
      importRunId: 'run-supersede',
      batchId: batch45,
      nonceSuffix: 'non-split-rerun',
      modelReceipt: { modelId: 'model-a', modelRevision: revA1 },
    })
    const afterSupersede2 = repository.importBlueprintLedgerState('run-supersede', [], [])
    expect(afterSupersede2.splitBatches[batch45]).toBeUndefined()
    expect(afterSupersede2.downscaledBatchCaps).toEqual({
      [importBlueprintModelCapKey('model-a', revA1)]: 2,
    })

    openBlueprintImportRun(repository, {
      importRunId: 'run-supersede',
      batchId: batch123,
      nonceSuffix: 'non-split-rerun',
      modelReceipt: { modelId: 'model-a', modelRevision: revA1 },
    })
    const afterSupersedeAll = repository.importBlueprintLedgerState('run-supersede', [], [])
    expect(afterSupersedeAll.splitBatches).toEqual({})
    expect(afterSupersedeAll.downscaledBatchCaps).toEqual({})
  })

  it('retains historical downscaledBatchCaps from healthy sealed roots while still skipping sealed roots for splitBatches and activeBatch', () => {
    const db = getProjectDb()!
    const repository = new GenerationRunRepository(getProjectDb)
    const revA1 = textHash('rev-a1')
    const revCorrupt = textHash('rev-corrupt')
    const batch123 = batchCheckpoint([1, 2, 3])
    const batch1 = batchCheckpoint([1])
    const batch23 = batchCheckpoint([2, 3])
    const batch456 = batchCheckpoint([4, 5, 6])
    const batch789 = batchCheckpoint([7, 8, 9])
    const batchCorrupt = batchCheckpoint([10, 11])

    const run123 = openBlueprintImportRun(repository, {
      importRunId: 'run-sealed-cap',
      batchId: batch123,
      nonceSuffix: 'day1-split',
      modelReceipt: { modelId: 'model-a', modelRevision: revA1 },
    })
    db.transaction(() => {
      repository.retireSplitImportBlueprintRunsWithinTransaction([run123.runId], run123.runId, 1)
    }).immediate()
    openBlueprintImportRun(repository, {
      importRunId: 'run-sealed-cap',
      batchId: batch456,
      nonceSuffix: 'day1-active-in-sealed',
      modelReceipt: { modelId: 'model-a', modelRevision: revA1 },
      parentRootActionId: run123.rootActionId,
    })
    db.prepare(`UPDATE generation_roots SET action_json=json_set(action_json,'$.status','sealed') WHERE root_action_id=?`)
      .run(run123.rootActionId)

    const runCorrupt = openBlueprintImportRun(repository, {
      importRunId: 'run-sealed-cap',
      batchId: batchCorrupt,
      nonceSuffix: 'corrupt',
      modelReceipt: { modelId: 'model-corrupt', modelRevision: revCorrupt },
    })
    db.transaction(() => {
      repository.retireSplitImportBlueprintRunsWithinTransaction([runCorrupt.runId], runCorrupt.runId, 1)
    }).immediate()
    db.prepare('UPDATE generation_roots SET blocked_code=? WHERE root_action_id=?')
      .run(GENERATION_LEDGER_UNREADABLE, runCorrupt.rootActionId)

    openBlueprintImportRun(repository, {
      importRunId: 'run-sealed-cap',
      batchId: batch789,
      nonceSuffix: 'day2-active',
      modelReceipt: { modelId: 'model-a', modelRevision: revA1 },
    })

    const state = repository.importBlueprintLedgerState('run-sealed-cap', [batch1, batch23], [])
    expect(state.splitBatches).toEqual({})
    expect(state.activeBatch).toBe(batch789)
    expect(state.downscaledBatchCaps).toEqual({
      [importBlueprintModelCapKey('model-a', revA1)]: 2,
    })
  })
})
