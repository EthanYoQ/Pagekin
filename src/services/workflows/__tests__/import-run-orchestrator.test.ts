import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  ImportRunChapterSnapshot,
  ImportRunEffectReceipt,
  ImportRunSnapshot,
  ImportRunStage,
} from '../../../shared/import-run'
import { createImportRunChapterBatchCheckpointId } from '../../../shared/import-run'
import type { FinalizedDraftImportReceipt } from '../../../shared/finalized-draft-import'
import { authorError, failureText, importStopFailure, titledFailure, wireFailure } from '../../../i18n/app-errors'
import { note } from '../../../shared/failure'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore, type StepCallbacks } from '../../../stores/workflow-store'
import {
  IMPORT_CHAPTER_PAGE_SIZE,
  IMPORT_KNOWLEDGE_BATCH_SIZE,
  ImportRunOrchestrator,
  importRecordError,
  type ImportRecordKey,
  type ImportRunOrchestratorDependencies,
} from '../import-run-orchestrator'
import { enUS } from '../../../i18n/messages/en-US'
import { shown } from '../../../i18n/__tests__/shown-locale'
import type { InterfaceLocale } from '../../../i18n/types'
import { shownFailure } from '../../../stores/__tests__/run-failure-expect'

const storedText = (run: ImportRunSnapshot, locale: InterfaceLocale) => failureText(shown(locale), wireFailure(run.lastFailure))

function runSnapshot(overrides: Partial<ImportRunSnapshot> = {}): ImportRunSnapshot {
  return {
    id: 'run-1', purpose: 'reference', rootRunId: 'run-1', effectNamespace: 'import:reference:run-1',
    sourceDisplay: [{ displayName: 'reference.txt', mediaType: 'text/plain', size: 1 }],
    locale: 'en-US', stage: 'knowledge', status: 'running', completedBatches: {},
    resumable: true, cancelRequested: false, totalChapters: 25,
    totalContentSize: 100, manifestChapterCount: 25, manifestContentSize: 100,
    manifestWordCount: 100, completedChapters: 0,
    createdAt: '2026-01-01', updatedAt: '2026-01-01',
    ...overrides,
  }
}

function chapter(number: number): ImportRunChapterSnapshot {
  return {
    number, title: `Chapter ${number}`, content: `reference ${number}`,
    contentFingerprint: number.toString(16).padStart(64, '0'), contentSize: 11,
  }
}

function harness(total = 25, overrides: Partial<ImportRunSnapshot> = {}, interfaceLocale: InterfaceLocale = overrides.locale ?? 'en-US') {
  let run = runSnapshot({ totalChapters: total, ...overrides })
  const chapters = Array.from({ length: total }, (_, index) => chapter(index + 1))
  const calls: number[] = []
  const limits: number[] = []
  const execution = { owner: 'test-runner', epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }
  const receipts = new Map<string, ImportRunEffectReceipt>()
  const receiptKey = (stage: ImportRunStage, batchId: string) => `${stage}:${batchId}`
  const deps: ImportRunOrchestratorDependencies = { interfaceLocale: shown(interfaceLocale),
    getRun: vi.fn(async () => run),
    startOrResume: vi.fn(async () => ({ run, execution })),
    renewExecution: vi.fn(async () => execution),
    getEffectReceipt: vi.fn(async (_runId, stage, checkpoint) => receipts.get(receiptKey(stage, checkpoint)) ?? null),
    prepareEffectReceipt: vi.fn(async request => {
      const receipt: ImportRunEffectReceipt = {
        schemaVersion: 1,
        runId: request.runId,
        effectNamespace: run.effectNamespace,
        effectKey: request.effectKey,
        stage: request.stage,
        batchId: request.batchId,
        kind: request.kind,
        payloadHash: 'f'.repeat(64),
        state: 'prepared',
        payload: request.payload,
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
      }
      receipts.set(receiptKey(request.stage, request.batchId), receipt)
      return receipt
    }),
    commitEffectReceipt: vi.fn(async (_runId: string, stage: ImportRunStage, checkpoint: string) => {
      const receipt = receipts.get(receiptKey(stage, checkpoint))!
      const committed = { ...receipt, state: 'committed' as const, effectReceipt: { committed: true } }
      receipts.set(receiptKey(stage, checkpoint), committed)
      const values = run.completedBatches[stage] ?? []
      if (!values.includes(checkpoint)) {
        run = { ...run, completedBatches: { ...run.completedBatches, [stage]: [...values, checkpoint] } }
      }
      return { receipt: committed, run, cancelApplied: false }
    }),
    replayCommittedEffect: vi.fn(),
    listChapters: vi.fn(async (_runId, after, limit) => {
      limits.push(limit)
      return chapters.filter(item => item.number > after).slice(0, limit)
    }),
    importReference: vi.fn(async item => { calls.push(item.number) }),
    inferGlobal: vi.fn(async (_chapters, _stats, _run, commit) => { await commit({ global: true }) }),
    analyzeStyle: vi.fn(async (_chapters, _run, commit) => { await commit({ writingStyle: 'style' }) }),
    inferBlueprints: vi.fn(async (_chapters, _batchId, _run, commit) => { await commit({ blueprints: true }) }),
    listBlueprintChapterNumbers: vi.fn(async () => new Set<number>()),
    isAuthorDraftReplaced: vi.fn(async () => false),
    refresh: vi.fn(),
    completeBatch: vi.fn(async (_runId: string, stage: ImportRunStage, batchId: string) => {
      const values = run.completedBatches[stage] ?? []
      run = { ...run, completedBatches: { ...run.completedBatches, [stage]: [...values, batchId] } }
      return { cancelApplied: false, run }
    }),
    advanceStage: vi.fn(async (_runId, _stage, nextStage) => {
      run = { ...run, stage: nextStage }
      return run
    }),
    fail: vi.fn(async (_runId, stage, failure) => {
      run = { ...run, stage, status: 'failed', lastFailure: failure }
      return run
    }),
    cancelAtBoundary: vi.fn(async () => {
      run = { ...run, status: 'cancelled', cancelRequested: true }
      return run
    }),
    complete: vi.fn(async () => {
      run = { ...run, stage: 'completed', status: 'completed', resumable: false }
      return run
    }),
  }
  return { deps, calls, limits, receipts, getRun: () => run }
}

const callbacks = { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() }

afterEach(() => {
  vi.useRealTimers()
})

describe('ImportRunOrchestrator', () => {
  it('runs author manuscripts through commit, publication, and postprocess without reference analysis', async () => {
    const { deps, getRun } = harness(2, {
      purpose: 'author-manuscript',
      effectNamespace: 'import:author-manuscript:run-1',
      authorityFingerprint: 'c'.repeat(64),
      manifestFingerprint: 'd'.repeat(64),
      stage: 'author-commit',
    })
    const receipt: FinalizedDraftImportReceipt = {
      operationId: 'author-import:run-1',
      payloadHash: 'e'.repeat(64),
      chapterNumbers: [1, 2],
      drafts: [1, 2].map(chapterNumber => ({
        chapterNumber,
        draftId: chapterNumber,
        finalizationId: `final-${chapterNumber}`,
        contentHash: 'f'.repeat(64),
        targetFileName: `Chapter ${chapterNumber}.txt`,
        status: 'finalized' as const,
        publicationStatus: 'pending' as const,
      })),
      idempotent: false,
    }
    deps.commitAuthorManuscript = vi.fn(async (_run, commit) => { await commit({
      operationId: 'author-import:run-1', runId: 'run-1',
      authorityFingerprint: 'c'.repeat(64), manifestFingerprint: 'd'.repeat(64),
    }) })
    deps.getAuthorCommitReceipt = vi.fn(async () => receipt)
    deps.publishAuthorChapter = vi.fn(async () => undefined)
    deps.postprocessAuthorChapter = vi.fn(async () => undefined)
    const orchestrator = new ImportRunOrchestrator(deps)

    await orchestrator.executeStage('run-1', 'author-commit', 'test-runner', { cancelled: false }, callbacks)
    await orchestrator.executeStage('run-1', 'author-publish', 'test-runner', { cancelled: false }, callbacks)
    await orchestrator.executeStage('run-1', 'author-postprocess', 'test-runner', { cancelled: false }, callbacks)
    await orchestrator.executeStage('run-1', 'refresh', 'test-runner', { cancelled: false }, callbacks)

    expect(deps.commitAuthorManuscript).toHaveBeenCalledTimes(1)
    expect(deps.publishAuthorChapter).toHaveBeenCalledTimes(2)
    expect(deps.postprocessAuthorChapter).toHaveBeenCalledTimes(2)
    expect(deps.importReference).not.toHaveBeenCalled()
    expect(deps.inferGlobal).not.toHaveBeenCalled()
    expect(deps.analyzeStyle).not.toHaveBeenCalled()
    expect(deps.inferBlueprints).not.toHaveBeenCalled()
    expect(getRun()).toMatchObject({ stage: 'completed', status: 'completed' })
  })

  it('resumes a partially published author manuscript without publishing a completed chapter twice', async () => {
    const { deps, getRun } = harness(3, {
      purpose: 'author-manuscript',
      effectNamespace: 'import:author-manuscript:run-1',
      authorityFingerprint: 'c'.repeat(64),
      stage: 'author-publish',
    })
    const receipt: FinalizedDraftImportReceipt = {
      operationId: 'author-import:run-1', payloadHash: 'e'.repeat(64), chapterNumbers: [1, 2, 3],
      drafts: [1, 2, 3].map(chapterNumber => ({
        chapterNumber, draftId: chapterNumber, finalizationId: `final-${chapterNumber}`,
        contentHash: 'f'.repeat(64), targetFileName: `Chapter ${chapterNumber}.txt`,
        status: 'finalized' as const, publicationStatus: 'pending' as const,
      })),
      idempotent: false,
    }
    deps.getAuthorCommitReceipt = vi.fn(async () => receipt)
    const published: number[] = []
    let failOnce = true
    deps.publishAuthorChapter = vi.fn(async chapter => {
      published.push(chapter.number)
      if (chapter.number === 2 && failOnce) {
        failOnce = false
        throw new Error('publication unavailable')
      }
    })
    const orchestrator = new ImportRunOrchestrator(deps)

    await expect(orchestrator.executeStage(
      'run-1', 'author-publish', 'test-runner', { cancelled: false }, callbacks,
    )).rejects.toThrow('publication unavailable')
    expect(getRun().completedBatches['author-publish']).toEqual(['chapter:1'])

    await orchestrator.executeStage(
      'run-1', 'author-publish', 'test-runner', { cancelled: false }, callbacks,
    )
    expect(published.filter(number => number === 1)).toHaveLength(1)
    expect(published.filter(number => number === 2)).toHaveLength(2)
    expect(published.filter(number => number === 3)).toHaveLength(1)
    expect(getRun().stage).toBe('author-postprocess')
  })

  it('resumes an author run after a chapter was refinalized, skipping projection of the replaced draft', async () => {
    const { deps, getRun } = harness(2, {
      purpose: 'author-manuscript',
      effectNamespace: 'import:author-manuscript:run-1',
      authorityFingerprint: 'c'.repeat(64),
      stage: 'author-publish',
    })
    deps.getAuthorCommitReceipt = vi.fn(async () => ({
      operationId: 'author-import:run-1', payloadHash: 'e'.repeat(64), chapterNumbers: [1, 2],
      drafts: [1, 2].map(chapterNumber => ({
        chapterNumber, draftId: chapterNumber, finalizationId: `final-${chapterNumber}`,
        contentHash: 'f'.repeat(64), targetFileName: `Chapter ${chapterNumber}.txt`,
        status: 'finalized' as const, publicationStatus: 'pending' as const,
      })),
      idempotent: false,
    }))
    deps.isAuthorDraftReplaced = vi.fn(async draft => draft.draftId === 1)
    const projected: string[] = []
    deps.publishAuthorChapter = vi.fn(async chapter => { projected.push(`publish:${chapter.number}`) })
    deps.postprocessAuthorChapter = vi.fn(async chapter => { projected.push(`postprocess:${chapter.number}`) })
    const orchestrator = new ImportRunOrchestrator(deps)

    await orchestrator.executeStage('run-1', 'author-publish', 'test-runner', { cancelled: false }, callbacks)
    await orchestrator.executeStage('run-1', 'author-postprocess', 'test-runner', { cancelled: false }, callbacks)

    expect({ projected, completed: getRun().completedBatches, stage: getRun().stage }).toEqual({
      projected: ['publish:2', 'postprocess:2'],
      completed: { 'author-publish': ['chapter:1', 'chapter:2'], 'author-postprocess': ['chapter:1', 'chapter:2'] },
      stage: 'refresh',
    })
  })

  it('resumes failed author postprocess from its durable chapter checkpoint without repeating completed work', async () => {
    const { deps, getRun } = harness(3, {
      purpose: 'author-manuscript',
      effectNamespace: 'import:author-manuscript:run-1',
      authorityFingerprint: 'c'.repeat(64),
      stage: 'author-postprocess',
      completedBatches: {
        'author-commit': ['done'],
        'author-publish': ['chapter:1', 'chapter:2', 'chapter:3'],
      },
    })
    const receipt: FinalizedDraftImportReceipt = {
      operationId: 'author-import:run-1', payloadHash: 'e'.repeat(64), chapterNumbers: [1, 2, 3],
      drafts: [1, 2, 3].map(chapterNumber => ({
        chapterNumber, draftId: chapterNumber, finalizationId: `final-${chapterNumber}`,
        contentHash: 'f'.repeat(64), targetFileName: `Chapter ${chapterNumber}.txt`,
        status: 'finalized' as const, publicationStatus: 'pending' as const,
      })),
      idempotent: false,
    }
    deps.getAuthorCommitReceipt = vi.fn(async () => receipt)
    const postprocessed: number[] = []
    let failOnce = true
    deps.postprocessAuthorChapter = vi.fn(async chapter => {
      postprocessed.push(chapter.number)
      if (chapter.number === 2 && failOnce) {
        failOnce = false
        throw new Error('postprocess unavailable')
      }
    })
    const orchestrator = new ImportRunOrchestrator(deps)

    await expect(orchestrator.executeStage(
      'run-1', 'author-postprocess', 'test-runner', { cancelled: false }, callbacks,
    )).rejects.toThrow('postprocess unavailable')
    expect(getRun()).toMatchObject({
      stage: 'author-postprocess', status: 'failed',
      completedBatches: { 'author-postprocess': ['chapter:1'] },
    })

    await orchestrator.executeStage(
      'run-1', 'author-postprocess', 'test-runner', { cancelled: false }, callbacks,
    )
    expect(postprocessed.filter(number => number === 1)).toHaveLength(1)
    expect(postprocessed.filter(number => number === 2)).toHaveLength(2)
    expect(postprocessed.filter(number => number === 3)).toHaveLength(1)
    expect(getRun().stage).toBe('refresh')
  })

  it('holds resumed completion at the last saved chapter while the next one runs', async () => {
    const numbers = Array.from({ length: 9 }, (_, index) => index + 1)
    const { deps } = harness(9, {
      purpose: 'author-manuscript', stage: 'author-postprocess',
      completedBatches: { 'author-postprocess': numbers.slice(0, 7).map(number => `chapter:${number}`) },
    })
    deps.getAuthorCommitReceipt = vi.fn(async () => ({
      operationId: 'author-import:run-1', payloadHash: 'e'.repeat(64), chapterNumbers: numbers, idempotent: false,
      drafts: numbers.map(chapterNumber => ({ chapterNumber, draftId: chapterNumber, finalizationId: `final-${chapterNumber}`,
        contentHash: 'f'.repeat(64), targetFileName: `Chapter ${chapterNumber}.txt`, status: 'finalized' as const, publicationStatus: 'pending' as const })),
    }))
    let finishProjection!: () => void
    const projection = new Promise<void>(resolve => { finishProjection = resolve })
    const progress: number[] = []
    const observer = { ...callbacks, setProgress: (value: number) => { progress.push(value) } }
    deps.postprocessAuthorChapter = vi.fn(async chapter => { if (chapter.number === 8) await projection })
    const executing = new ImportRunOrchestrator(deps).executeStage('run-1', 'author-postprocess', 'test-runner', { cancelled: false }, observer)
    await vi.waitFor(() => expect(deps.postprocessAuthorChapter).toHaveBeenCalledTimes(1))
    expect(Math.max(...progress)).toBe(78)
    finishProjection()
    await executing
    expect(progress.at(-1)).toBe(99)
  })

  it('keeps renewing its lease while one knowledge effect runs longer than the original TTL', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    const { deps } = harness(1)
    const leaseTtlMs = 15 * 60_000
    const firstExecution = { owner: 'test-runner', epoch: 1, expiresAt: Date.now() + leaseTtlMs }
    let authoritativeExpiresAt = firstExecution.expiresAt
    deps.startOrResume = vi.fn(async () => ({ run: await deps.getRun('run-1') as ImportRunSnapshot, execution: firstExecution }))
    deps.renewExecution = vi.fn(async (_runId, execution) => {
      authoritativeExpiresAt = Date.now() + leaseTtlMs
      return { ...execution, expiresAt: authoritativeExpiresAt }
    })
    let finishImport!: () => void
    deps.importReference = vi.fn(() => new Promise<void>((resolve) => {
      finishImport = resolve
    }))

    const running = new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'knowledge', 'test-runner', { cancelled: false }, callbacks,
    )
    await vi.advanceTimersByTimeAsync(16 * 60_000)

    expect(deps.importReference).toHaveBeenCalledTimes(1)
    expect(deps.renewExecution).toHaveBeenCalled()
    expect(authoritativeExpiresAt).toBeGreaterThan(Date.now())

    finishImport()
    await running
  })

  it('renews before starting a model provider and skips the call after authority is lost', async () => {
    const { deps } = harness(1, { stage: 'global' })
    deps.renewExecution = vi.fn(async () => {
      throw new Error('lease epoch changed')
    })

    await expect(new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'global', 'renderer-a', { cancelled: false }, callbacks,
    )).rejects.toThrow('lease epoch changed')

    expect(deps.inferGlobal).not.toHaveBeenCalled()
    expect(deps.prepareEffectReceipt).not.toHaveBeenCalled()
  })

  it('marks a lost model-stage lease before a late result and never freezes that result', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(2_000)
    const { deps } = harness(1, { stage: 'global' })
    const firstExecution = { owner: 'renderer-a', epoch: 1, expiresAt: Date.now() + 90 }
    deps.startOrResume = vi.fn(async () => ({ run: await deps.getRun('run-1') as ImportRunSnapshot, execution: firstExecution }))
    let leaseLost = false
    deps.renewExecution = vi.fn()
      .mockResolvedValueOnce({ ...firstExecution, expiresAt: Date.now() + 90 })
      .mockImplementation(async () => {
        leaseLost = true
        throw new Error('lease epoch changed')
      })
    let finishModel!: () => void
    deps.inferGlobal = vi.fn(async (_chapters, _stats, _run, commit) => {
      await new Promise<void>((resolve) => {
        finishModel = resolve
      })
      await commit({ global: true })
    })

    const running = new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'global', 'renderer-a', { cancelled: false }, callbacks,
    )
    await vi.advanceTimersByTimeAsync(30)

    expect(leaseLost).toBe(true)
    finishModel()
    await expect(running).rejects.toThrow('lease epoch changed')
    expect(deps.prepareEffectReceipt).not.toHaveBeenCalled()
    expect(deps.commitEffectReceipt).not.toHaveBeenCalled()
  })

  it('serializes a model commit behind an in-flight heartbeat renewal', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(3_000)
    const { deps } = harness(1, { stage: 'global' })
    const leaseTtlMs = 90
    const firstExecution = { owner: 'renderer-a', epoch: 1, expiresAt: Date.now() + leaseTtlMs }
    let authoritativeExecution = firstExecution
    let releaseHeartbeat!: () => void
    let renewalCount = 0
    deps.startOrResume = vi.fn(async () => ({ run: await deps.getRun('run-1') as ImportRunSnapshot, execution: firstExecution }))
    deps.renewExecution = vi.fn(async (_runId, supplied) => {
      if (supplied.expiresAt !== authoritativeExecution.expiresAt) throw new Error('stale lease renewal')
      authoritativeExecution = { ...supplied, expiresAt: Date.now() + leaseTtlMs }
      renewalCount += 1
      if (renewalCount === 2) {
        await new Promise<void>((resolve) => {
          releaseHeartbeat = resolve
        })
      }
      return authoritativeExecution
    })
    let finishModel!: () => void
    deps.inferGlobal = vi.fn(async (_chapters, _stats, _run, commit) => {
      await new Promise<void>((resolve) => {
        finishModel = resolve
      })
      await commit({ global: true })
    })

    const running = new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'global', 'renderer-a', { cancelled: false }, callbacks,
    )
    await vi.advanceTimersByTimeAsync(30)
    finishModel()
    await Promise.resolve()
    releaseHeartbeat()

    await expect(running).resolves.toBeUndefined()
    expect(deps.prepareEffectReceipt).toHaveBeenCalledTimes(1)
    expect(deps.commitEffectReceipt).toHaveBeenCalledTimes(1)
  })

  it('records a provider failure with the lease most recently returned by heartbeat', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(4_000)
    const { deps } = harness(1, { stage: 'global' })
    const leaseTtlMs = 90
    const firstExecution = { owner: 'renderer-a', epoch: 1, expiresAt: Date.now() + leaseTtlMs }
    let authoritativeExecution = firstExecution
    deps.startOrResume = vi.fn(async () => ({ run: await deps.getRun('run-1') as ImportRunSnapshot, execution: firstExecution }))
    deps.renewExecution = vi.fn(async (_runId, supplied) => {
      if (supplied.expiresAt !== authoritativeExecution.expiresAt) throw new Error('stale lease renewal')
      authoritativeExecution = { ...supplied, expiresAt: Date.now() + leaseTtlMs }
      return authoritativeExecution
    })
    let failModel!: () => void
    deps.inferGlobal = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        failModel = resolve
      })
      throw new Error('provider unavailable')
    })
    const originalFail = deps.fail
    deps.fail = vi.fn(async (runId, stage, error, supplied) => {
      if (supplied.expiresAt !== authoritativeExecution.expiresAt) throw new Error('stale failure lease')
      return originalFail(runId, stage, error, supplied)
    })

    const running = new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'global', 'renderer-a', { cancelled: false }, callbacks,
    )
    await vi.advanceTimersByTimeAsync(30)
    failModel()

    await expect(running).rejects.toThrow('provider unavailable')
    expect(deps.fail).toHaveBeenCalledWith(
      'run-1', 'global', { code: 'IMPORT_RUN_FAILED' }, authoritativeExecution,
    )
  })

  it('keeps the refresh projection leased while its project reads are delayed', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(5_000)
    const { deps } = harness(1, { stage: 'refresh' })
    const leaseTtlMs = 90
    const firstExecution = { owner: 'renderer-a', epoch: 1, expiresAt: Date.now() + leaseTtlMs }
    let authoritativeExpiresAt = firstExecution.expiresAt
    deps.startOrResume = vi.fn(async () => ({ run: await deps.getRun('run-1') as ImportRunSnapshot, execution: firstExecution }))
    deps.renewExecution = vi.fn(async (_runId, supplied) => {
      authoritativeExpiresAt = Date.now() + leaseTtlMs
      return { ...supplied, expiresAt: authoritativeExpiresAt }
    })
    let finishRefresh!: () => void
    deps.refresh = vi.fn(() => new Promise<void>((resolve) => {
      finishRefresh = resolve
    }))

    const running = new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'refresh', 'renderer-a', { cancelled: false }, callbacks,
    )
    await vi.advanceTimersByTimeAsync(leaseTtlMs * 3)

    expect(authoritativeExpiresAt).toBeGreaterThan(Date.now())
    finishRefresh()
    await running
  })

  it('checkpoints bounded knowledge batches and does not replay a committed batch after failure', async () => {
    const { deps, calls, limits, getRun } = harness()
    let failOnce = true
    deps.importReference = vi.fn(async item => {
      calls.push(item.number)
      if (item.number === 11 && failOnce) {
        failOnce = false
        throw new Error('injected KB failure')
      }
    })
    const orchestrator = new ImportRunOrchestrator(deps)
    const context = { cancelled: false }

    await expect(orchestrator.executeStage('run-1', 'knowledge', 'test-runner', context, callbacks))
      .rejects.toThrow('injected KB failure')
    expect(getRun().completedBatches.knowledge).toEqual([
      `1-10-${Array.from({ length: 10 }, () => '00000000').join('.')}`,
    ])

    await orchestrator.executeStage('run-1', 'knowledge', 'test-runner', context, callbacks)
    expect(calls.filter(number => number <= 10)).toHaveLength(10)
    expect(calls.filter(number => number === 11)).toHaveLength(2)
    expect(limits.every(limit => limit <= IMPORT_CHAPTER_PAGE_SIZE)).toBe(true)
    expect(getRun().stage).toBe('global')
  })

  it('checkpoints non-contiguous knowledge chapters in exact bounded ranges', async () => {
    const { deps, calls, getRun } = harness(2)
    const sparseChapters = [chapter(1), chapter(3)]
    deps.listChapters = vi.fn(async (_runId, after, limit) => (
      sparseChapters.filter(item => item.number > after).slice(0, limit)
    ))

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'knowledge', 'test-runner', { cancelled: false }, callbacks,
    )

    expect(calls).toEqual([1, 3])
    expect(deps.completeBatch).toHaveBeenNthCalledWith(
      1,
      'run-1',
      'knowledge',
      createImportRunChapterBatchCheckpointId([chapter(1)]),
      expect.any(Object),
    )
    expect(deps.completeBatch).toHaveBeenNthCalledWith(
      2,
      'run-1',
      'knowledge',
      createImportRunChapterBatchCheckpointId([chapter(3)]),
      expect.any(Object),
    )
    expect(getRun().stage).toBe('global')
  })

  it.each([false, true])('finishes the batch and cancels even when intent persistence fails: %s', async intentFails => {
    const { deps, calls, limits, getRun } = harness(5_000)
    const context = { cancelled: false, cancelRequested: false, cancellationRequest: Promise.resolve() }
    deps.importReference = vi.fn(async item => {
      calls.push(item.number)
      if (item.number === 1) {
        context.cancelRequested = true
        if (intentFails) context.cancellationRequest = Promise.reject(new Error('intent write failed'))
        void context.cancellationRequest.catch(() => undefined)
      }
    })

    await expect(new ImportRunOrchestrator(deps).executeStage('run-1', 'knowledge', 'test-runner', context, callbacks))
      .rejects.toThrow(/cancel/i)

    expect(calls).toHaveLength(IMPORT_KNOWLEDGE_BATCH_SIZE)
    expect(limits).toEqual([IMPORT_CHAPTER_PAGE_SIZE])
    expect(getRun()).toMatchObject({ status: 'cancelled', stage: 'knowledge', resumable: true })
    expect(deps.cancelAtBoundary).toHaveBeenCalledOnce()
    expect(deps.advanceStage).not.toHaveBeenCalled()
    expect(deps.inferGlobal).not.toHaveBeenCalled()
  })

  it('作者取消导入：运行卡片上已取消的那一步写明停在了已保存的进度处', async () => {
    vi.stubGlobal('window', { aiNovelAPI: { invoke: vi.fn(async (channel: string) => {
      if (channel === 'skills:list-user' || channel === 'skills:list-project') return []
      if (channel === 'fs:check-exists') return false
      throw new Error(`测试未配置桌面调用：${channel}`)
    }), on: vi.fn(() => () => {}), once: vi.fn() } })
    const session = { projectId: 'import-project', leaseId: 'lease-import', projectPath: 'C:\\import-project' }
    useProjectStore.setState({ currentProject: { id: session.projectId, name: '导入', path: session.projectPath, sessionLease: session.leaseId, novelConfig: {} } as never })
    useWorkflowStore.setState({ activeRuns: [], history: [], globalLogs: [], waitingRuns: {} })
    const { deps } = harness(5_000, { locale: 'zh-CN' })
    deps.importReference = vi.fn(async item => {
      if (item.number === 1) useWorkflowStore.getState().cancelWorkflow('import-cancel-run')
    })
    try {
      await useWorkflowStore.getState().startWorkflow({
        runId: 'import-cancel-run', type: 'novel_import', title: '小说拆解与仿写', projectPath: session.projectPath, projectSession: session,
        steps: [{ name: { key: 'import.knowledge' }, executor: async (_step, context, stepCallbacks) => {
          await new ImportRunOrchestrator(deps).executeStage('run-1', 'knowledge', 'test-runner', context, stepCallbacks)
        } }],
      })
      const finished = useWorkflowStore.getState().history[0]
      expect(finished).toMatchObject({ id: 'import-cancel-run', status: 'cancelled' })
      expect(finished.steps[0]).toMatchObject({ status: 'cancelled' })
      expect(shownFailure(finished.steps[0])).toBe('导入已取消，停在了已保存的进度处。')
    } finally {
      vi.unstubAllGlobals()
      useProjectStore.setState({ currentProject: null })
    }
  })

  it('does not write a second cancellation terminal when the batch commit already applied it', async () => {
    const { deps, calls, getRun } = harness(1)
    const context = { cancelled: false, cancelRequested: false, cancellationRequest: Promise.resolve() }
    deps.importReference = vi.fn(async item => {
      calls.push(item.number)
      context.cancelRequested = true
    })
    deps.completeBatch = vi.fn(async (_runId: string, stage: ImportRunStage, batchId: string) => {
      const current = await deps.getRun('run-1') as ImportRunSnapshot
      const completed = current.completedBatches[stage] ?? []
      const cancelled = runSnapshot({
        ...current,
        status: 'cancelled',
        cancelRequested: true,
        completedBatches: { ...current.completedBatches, [stage]: [...completed, batchId] },
      })
      deps.getRun = vi.fn(async () => cancelled)
      return { cancelApplied: true, run: cancelled }
    })

    await expect(new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'knowledge', 'test-runner', context, callbacks,
    )).rejects.toThrow(/cancel/i)

    expect(calls).toEqual([1])
    expect(getRun().stage).toBe('knowledge')
    expect(deps.cancelAtBoundary).not.toHaveBeenCalled()
    expect(deps.advanceStage).not.toHaveBeenCalled()
  })

  it.each(['global', 'refresh'] as const)(
    'applies cancellation requested during the final %s lease renewal before advancing or completing',
    async (stage) => {
      const completedBatches = stage === 'global' ? { global: ['done'] } : { refresh: ['done'] }
      const { deps, getRun } = harness(1, { stage, completedBatches })
      let releaseRenewal!: () => void
      const renewalPending = new Promise<void>(resolve => { releaseRenewal = resolve })
      let markRenewalStarted!: () => void
      const renewalStarted = new Promise<void>(resolve => { markRenewalStarted = resolve })
      let persistCancellation!: () => void
      const cancellationRequest = new Promise<void>(resolve => { persistCancellation = resolve })
      const execution = { owner: 'test-runner', epoch: 1, expiresAt: Number.MAX_SAFE_INTEGER }
      deps.renewExecution = vi.fn()
        .mockImplementationOnce(async () => {
          markRenewalStarted()
          await renewalPending
          return execution
        })
        .mockResolvedValue(execution)
      const context = { cancelled: false, cancelRequested: false, cancellationRequest }

      const running = new ImportRunOrchestrator(deps).executeStage(
        'run-1', stage, 'test-runner', context, callbacks,
      )
      await renewalStarted
      context.cancelRequested = true
      persistCancellation()
      releaseRenewal()

      await expect(running).rejects.toThrow(/cancel/i)
      expect(deps.complete).not.toHaveBeenCalled()
      expect(deps.advanceStage).not.toHaveBeenCalled()
      expect(deps.cancelAtBoundary).toHaveBeenCalledOnce()
      expect(getRun()).toMatchObject({ stage, status: 'cancelled', cancelRequested: true })
    },
  )

  it('does not repeat a globally checkpointed model stage after a crash before stage advance', async () => {
    const { deps, getRun } = harness(5, {
      stage: 'global',
      completedBatches: { global: ['done'] },
    })

    await new ImportRunOrchestrator(deps).executeStage('run-1', 'global', 'test-runner', { cancelled: false }, callbacks)

    expect(deps.inferGlobal).not.toHaveBeenCalled()
    expect(getRun().stage).toBe('style')
  })

  it.each([
    ['global', 'inferGlobal', 'style'],
    ['style', 'analyzeStyle', 'blueprints'],
    ['blueprints', 'inferBlueprints', 'refresh'],
  ] as const)('replays a prepared %s receipt after a commit crash without recalling the provider', async (
    stage,
    modelDependency,
    nextStage,
  ) => {
    const { deps, receipts, getRun } = harness(2, { stage })
    const durableCommit = deps.commitEffectReceipt
    let crashOnce = true
    deps.commitEffectReceipt = vi.fn(async (runId, receiptStage, checkpoint, lease) => {
      if (crashOnce) {
        crashOnce = false
        throw new Error('crash after prepared receipt')
      }
      return durableCommit(runId, receiptStage, checkpoint, lease)
    })
    const orchestrator = new ImportRunOrchestrator(deps)

    await expect(orchestrator.executeStage(
      'run-1', stage, 'test-runner', { cancelled: false }, callbacks,
    )).rejects.toThrow('crash after prepared receipt')
    expect([...receipts.values()]).toEqual([
      expect.objectContaining({ stage, state: 'prepared' }),
    ])
    expect(deps[modelDependency]).toHaveBeenCalledTimes(1)

    await orchestrator.executeStage(
      'run-1', stage, 'test-runner', { cancelled: false }, callbacks,
    )
    expect(deps[modelDependency]).toHaveBeenCalledTimes(1)
    expect([...receipts.values()]).toEqual([
      expect.objectContaining({ stage, state: 'committed' }),
    ])
    expect(getRun().stage).toBe(nextStage)
  })

  it('replays only the safe refresh projection when its checkpoint CAS crashes', async () => {
    const { deps, getRun } = harness(2, { stage: 'refresh' })
    const durableCheckpoint = deps.completeBatch
    let crashOnce = true
    deps.completeBatch = vi.fn(async (runId, stage, checkpoint, lease) => {
      if (stage === 'refresh' && crashOnce) {
        crashOnce = false
        throw new Error('refresh checkpoint crash')
      }
      return durableCheckpoint(runId, stage, checkpoint, lease)
    })
    const orchestrator = new ImportRunOrchestrator(deps)

    await expect(orchestrator.executeStage(
      'run-1', 'refresh', 'test-runner', { cancelled: false }, callbacks,
    )).rejects.toThrow('refresh checkpoint crash')
    expect(deps.refresh).toHaveBeenCalledTimes(1)

    await orchestrator.executeStage(
      'run-1', 'refresh', 'test-runner', { cancelled: false }, callbacks,
    )
    expect(deps.refresh).toHaveBeenCalledTimes(2)
    expect(getRun()).toMatchObject({ stage: 'completed', status: 'completed' })
  })

  it('checkpoints each blueprint batch and skips the committed prefix on retry', async () => {
    const { deps, getRun } = harness(8, { stage: 'blueprints' })
    const generated: number[][] = []
    let failOnce = true
    deps.inferBlueprints = vi.fn(async (chapters: ImportRunChapterSnapshot[], _batchId, _run, commit) => {
      generated.push(chapters.map(chapter => chapter.number))
      if (chapters[0].number === 4 && failOnce) {
        failOnce = false
        throw new Error('injected blueprint failure')
      }
      await commit({ blueprints: chapters.map(chapter => chapter.number) })
    })
    const orchestrator = new ImportRunOrchestrator(deps)

    await expect(orchestrator.executeStage('run-1', 'blueprints', 'test-runner', { cancelled: false }, callbacks))
      .rejects.toThrow('injected blueprint failure')
    expect(getRun().completedBatches.blueprints).toHaveLength(1)

    await orchestrator.executeStage('run-1', 'blueprints', 'test-runner', { cancelled: false }, callbacks)

    expect(generated.filter(numbers => numbers[0] === 1)).toHaveLength(1)
    expect(generated.filter(numbers => numbers[0] === 4)).toHaveLength(2)
    expect(generated.at(-1)).toEqual([7, 8])
    expect(getRun().stage).toBe('refresh')
  })

  it.each([
    [true, 'global'],
    [false, 'refresh'],
  ] as const)('作者原稿冻结的反推选项为 %s 时，后处理之后进入 %s', async (authorInference, expectedStage) => {
    const { deps, getRun } = harness(1, {
      purpose: 'author-manuscript', authorInference, effectNamespace: 'import:author-manuscript:run-1',
      stage: 'author-postprocess', completedBatches: { 'author-commit': ['done'], 'author-publish': ['chapter:1'] },
    })
    deps.getAuthorCommitReceipt = vi.fn(async () => ({
      operationId: 'author-import:run-1', payloadHash: 'e'.repeat(64), chapterNumbers: [1], idempotent: false,
      drafts: [{ chapterNumber: 1, draftId: 1, finalizationId: 'final-1', contentHash: 'f'.repeat(64),
        targetFileName: 'Chapter 1.txt', status: 'finalized' as const, publicationStatus: 'pending' as const }],
    }))
    deps.postprocessAuthorChapter = vi.fn(async () => undefined)

    await new ImportRunOrchestrator(deps).executeStage('run-1', 'author-postprocess', 'test-runner', { cancelled: false }, callbacks)

    expect(getRun().stage).toBe(expectedStage)
  })

  it('作者原稿只为没有蓝图的章调模型，按连续段分批，已有蓝图的章一章也不碰', async () => {
    const { deps, getRun } = harness(9, { purpose: 'author-manuscript', authorInference: true, stage: 'blueprints' })
    deps.listBlueprintChapterNumbers = vi.fn(async () => new Set([3, 4, 9]))
    const generated: number[][] = []
    deps.inferBlueprints = vi.fn(async (chapters: ImportRunChapterSnapshot[], _batchId, _run, commit) => {
      generated.push(chapters.map(item => item.number))
      await commit({ blueprints: true })
    })

    await new ImportRunOrchestrator(deps).executeStage('run-1', 'blueprints', 'test-runner', { cancelled: false }, callbacks)

    expect(generated).toEqual([[1, 2], [5, 6, 7], [8]])
    expect(getRun().stage).toBe('refresh')
  })

  it('作者原稿续跑时重放本次运行已提交的蓝图批次，不再调模型，也不把它们当成作者已有的蓝图跳过', async () => {
    const committedBatch = [1, 2, 3, 4, 5].map(chapter)
    const checkpoint = createImportRunChapterBatchCheckpointId(committedBatch)
    const { deps, receipts, getRun } = harness(7, {
      purpose: 'author-manuscript', authorInference: true, stage: 'blueprints', completedBatches: { blueprints: [checkpoint] },
    })
    receipts.set(`blueprints:${checkpoint}`, {
      schemaVersion: 1, runId: 'run-1', effectNamespace: 'import:reference:run-1', effectKey: `blueprints:${checkpoint}`,
      stage: 'blueprints', batchId: checkpoint, kind: 'chapter-blueprint-range', payloadHash: 'f'.repeat(64),
      state: 'committed', payload: { blueprints: true }, effectReceipt: { characterSyncOperation: { operationId: 'sync-1' } },
      createdAt: '2026-01-01', updatedAt: '2026-01-01',
    })
    deps.listBlueprintChapterNumbers = vi.fn(async () => new Set([1, 2, 3, 4, 5]))
    const generated: number[][] = []
    deps.inferBlueprints = vi.fn(async (chapters: ImportRunChapterSnapshot[], _batchId, _run, commit) => {
      generated.push(chapters.map(item => item.number))
      await commit({ blueprints: true })
    })

    await new ImportRunOrchestrator(deps).executeStage('run-1', 'blueprints', 'test-runner', { cancelled: false }, callbacks)

    expect(deps.replayCommittedEffect).toHaveBeenCalledTimes(1)
    expect(generated).toEqual([[6, 7]])
    expect(getRun().stage).toBe('refresh')
  })

  it('作者原稿续跑前作者删掉了中间一章的蓝图：已提交批次按原检查点重放，新批次只含没被覆盖的章', async () => {
    const checkpoint = createImportRunChapterBatchCheckpointId([chapter(1)])
    const { deps, receipts, getRun } = harness(3, {
      purpose: 'author-manuscript', authorInference: true, stage: 'blueprints', completedBatches: { blueprints: [checkpoint] },
    })
    receipts.set(`blueprints:${checkpoint}`, {
      schemaVersion: 1, runId: 'run-1', effectNamespace: 'import:reference:run-1', effectKey: `blueprints:${checkpoint}`,
      stage: 'blueprints', batchId: checkpoint, kind: 'chapter-blueprint-range', payloadHash: 'f'.repeat(64),
      state: 'committed', payload: { blueprints: true }, effectReceipt: { characterSyncOperation: { operationId: 'sync-1' } },
      createdAt: '2026-01-01', updatedAt: '2026-01-01',
    })
    deps.listBlueprintChapterNumbers = vi.fn(async () => new Set([1]))
    const generated: number[][] = []
    deps.inferBlueprints = vi.fn(async (chapters: ImportRunChapterSnapshot[], _batchId, _run, commit) => {
      generated.push(chapters.map(item => item.number))
      await commit({ blueprints: true })
    })

    await new ImportRunOrchestrator(deps).executeStage('run-1', 'blueprints', 'test-runner', { cancelled: false }, callbacks)

    expect(deps.replayCommittedEffect).toHaveBeenCalledTimes(1)
    expect(generated).toEqual([[2, 3]])
    expect(getRun().stage).toBe('refresh')
  })

  it('replays a checkpointed blueprint effect so pending character sync finishes without another model call', async () => {
    const firstBatch = Array.from({ length: 5 }, (_, index) => chapter(index + 1))
    const checkpoint = createImportRunChapterBatchCheckpointId(firstBatch)
    const { deps, receipts, getRun } = harness(5, {
      stage: 'blueprints',
      completedBatches: { blueprints: [checkpoint] },
    })
    receipts.set(`blueprints:${checkpoint}`, {
      schemaVersion: 1,
      runId: 'run-1',
      effectNamespace: 'import:reference:run-1',
      effectKey: `blueprints:${checkpoint}`,
      stage: 'blueprints',
      batchId: checkpoint,
      kind: 'chapter-blueprint-range',
      payloadHash: 'f'.repeat(64),
      state: 'committed',
      payload: { blueprints: true },
      effectReceipt: { characterSyncOperation: { operationId: 'sync-1' } },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    })
    deps.replayCommittedEffect = vi.fn()

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'blueprints', 'test-runner', { cancelled: false }, callbacks,
    )

    expect(deps.inferBlueprints).not.toHaveBeenCalled()
    expect(deps.replayCommittedEffect).toHaveBeenCalledTimes(1)
    expect(getRun().stage).toBe('refresh')
  })

  it('fails closed when a checkpointed blueprint receipt cannot be verified during replay', async () => {
    const firstBatch = Array.from({ length: 5 }, (_, index) => chapter(index + 1))
    const checkpoint = createImportRunChapterBatchCheckpointId(firstBatch)
    const { deps, receipts, getRun } = harness(5, {
      stage: 'blueprints',
      completedBatches: { blueprints: [checkpoint] },
    })
    receipts.set(`blueprints:${checkpoint}`, {
      schemaVersion: 1,
      runId: 'run-1',
      effectNamespace: 'import:reference:run-1',
      effectKey: `blueprints:${checkpoint}`,
      stage: 'blueprints',
      batchId: checkpoint,
      kind: 'chapter-blueprint-range',
      payloadHash: 'f'.repeat(64),
      state: 'committed',
      payload: { blueprints: true },
      effectReceipt: { characterSyncOperation: { operationId: 'sync-1' } },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    })
    deps.replayCommittedEffect = vi.fn(async () => {
      throw new Error('Committed import effect receipt does not match durable storage.')
    })

    await expect(new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'blueprints', 'test-runner', { cancelled: false }, callbacks,
    )).rejects.toThrow(/does not match durable storage/)

    expect(deps.inferBlueprints).not.toHaveBeenCalled()
    expect(deps.advanceStage).not.toHaveBeenCalled()
    expect(getRun()).toMatchObject({ stage: 'blueprints', status: 'failed' })
  })

  it.each([
    ['style', 'analyzeStyle', 'blueprints'],
    ['refresh', 'refresh', 'completed'],
  ] as const)('skips a checkpointed %s side effect', async (stage, dependency, nextStage) => {
    const { deps, getRun } = harness(2, {
      stage,
      completedBatches: { [stage]: ['done'] },
    })

    await new ImportRunOrchestrator(deps).executeStage('run-1', stage, 'test-runner', { cancelled: false }, callbacks)

    expect(deps[dependency]).not.toHaveBeenCalled()
    expect(getRun().stage).toBe(nextStage)
  })
})

describe('ImportRunOrchestrator failure copy follows the import run locale', () => {
  const han = /\p{Script=Han}/u

  function authorPostprocessHarness(locale: ImportRunSnapshot['locale'], interfaceLocale: InterfaceLocale = locale) {
    const fixture = harness(2, {
      locale,
      purpose: 'author-manuscript',
      effectNamespace: 'import:author-manuscript:run-1',
      authorityFingerprint: 'c'.repeat(64),
      stage: 'author-postprocess',
    }, interfaceLocale)
    const receipt: FinalizedDraftImportReceipt = {
      operationId: 'author-import:run-1',
      payloadHash: 'e'.repeat(64),
      chapterNumbers: [1],
      drafts: [{
        chapterNumber: 1, draftId: 1, finalizationId: 'final-1', contentHash: 'f'.repeat(64),
        targetFileName: 'Chapter 1.txt', status: 'finalized', publicationStatus: 'pending',
      }],
      idempotent: false,
    }
    fixture.deps.getAuthorCommitReceipt = vi.fn(async () => receipt)
    fixture.deps.publishAuthorChapter = vi.fn(async () => undefined)
    fixture.deps.postprocessAuthorChapter = vi.fn(async () => undefined)
    return fixture
  }

  it.each([
    ['zh-CN', /^导入已取消/u],
    ['en-US', /^Import cancelled at a safe boundary\.$/u],
  ] as const)('explains a cancellation at a safe boundary in %s', async (locale, expected) => {
    const { deps } = harness(1, { locale })
    const context = { cancelled: false, cancelRequested: true, cancellationRequest: Promise.resolve() }

    const failure = await new ImportRunOrchestrator(deps)
      .executeStage('run-1', 'knowledge', 'test-runner', context, callbacks)
      .catch((error: Error) => error)

    expect((failure as Error).message).toMatch(expected)
    expect(deps.cancelAtBoundary).toHaveBeenCalledOnce()
  })

  it('stores and throws a Chinese explanation, with the chapter number, when the author receipt misses a chapter', async () => {
    const { deps, getRun } = authorPostprocessHarness('zh-CN')

    const failure = await new ImportRunOrchestrator(deps)
      .executeStage('run-1', 'author-postprocess', 'test-runner', { cancelled: false }, callbacks)
      .catch((error: Error) => error)

    expect((failure as Error).message).toContain('第 2 章')
    expect((failure as Error).message).not.toMatch(/[A-Za-z]{3,}/u)
    expect(getRun().status).toBe('failed')
    expect(storedText(getRun(), 'zh-CN')).toBe((failure as Error).message)
  })

  it('keeps the English explanation free of Chinese for an English import run', async () => {
    const { deps, getRun } = authorPostprocessHarness('en-US')

    const failure = await new ImportRunOrchestrator(deps)
      .executeStage('run-1', 'author-postprocess', 'test-runner', { cancelled: false }, callbacks)
      .catch((error: Error) => error)

    expect((failure as Error).message).toContain('Chapter 2 is missing')
    expect((failure as Error).message).not.toMatch(han)
    expect(storedText(getRun(), 'en-US')).toBe((failure as Error).message)
  })

  it('导入记录报错在三种界面语言里都接上继续导入的办法', () => {
    const keys = Object.keys(enUS).filter((key): key is ImportRecordKey => key.startsWith('error.importRecord') && key !== 'error.importRecordBatchMissing')
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) {
      expect(importRecordError(shown('zh-CN'), key, { number: 2 }).message, key)
        .toMatch(/^[^{}]+。请?到「小说拆解与仿写」继续，不行就重新导入。$/u)
      expect(importRecordError(shown('en-US'), key, { number: 2 }).message, key)
        .toMatch(/^[^{}]+\. Continue the import in Novel breakdown & imitation, or import again if that fails\.$/u)
      expect(importRecordError(shown('ja-JP'), key, { number: 2 }).message, key)
        .toMatch(/^[^{}]+。「小説の分析と模倣」で取り込みを再開し、できなければ取り込み直してください。$/u)
    }
  })

  it('整批记录缺失时继续导入会再次失败，只说重新导入', () => {
    expect(importRecordError(shown('zh-CN'), 'error.importRecordBatchMissing').message).toBe('已导入的记录缺了，没法继续。请重新导入，并反馈给我们。')
    expect(importRecordError(shown('en-US'), 'error.importRecordBatchMissing').message).toMatch(/can’t continue\. Import again/u)
  })

  it('英文运行在日文界面续跑：收据缺章的说明与停止说明一样用日文目录，存下的记录按英文说明与英文界面逐字相同', async () => {
    const outcomes = await Promise.all((['en-US', 'ja-JP'] as const).map(async interfaceLocale => {
      const { deps, getRun } = authorPostprocessHarness('en-US', interfaceLocale)
      const failure = await new ImportRunOrchestrator(deps)
        .executeStage('run-1', 'author-postprocess', 'test-runner', { cancelled: false }, callbacks)
        .catch((error: Error) => error)
      return { message: (failure as Error).message, stored: storedText(getRun(), 'en-US') }
    }))

    const expected = 'Chapter 2 is missing from the import record. Continue the import in Novel breakdown & imitation, or import again if that fails.'
    const japanese = '記録に第 2 章がありません。「小説の分析と模倣」で取り込みを再開し、できなければ取り込み直してください。'
    expect(outcomes).toEqual([{ message: expected, stored: expected }, { message: japanese, stored: expected }])
  })

  it.each([
    ['zh-CN', 'blueprints', "Error invoking remote method 'generation:begin': Error: GENERATION_PARENT_INVALID", 'GENERATION_PARENT_INVALID'],
    ['en-US', 'global', 'ROOT_BUDGET_EXHAUSTED', 'ROOT_BUDGET_EXHAUSTED'],
  ] as const)('stores and throws the %s import stop explanation and logs the code for diagnostics when %s generation stops on %s', async (locale, stage, raw, code) => {
    const { deps, getRun } = harness(5, { locale, stage })
    deps.inferGlobal = vi.fn(async () => { throw new Error(raw) })
    deps.inferBlueprints = vi.fn(async () => { throw new Error(raw) })
    const log = vi.fn()

    const failure = await new ImportRunOrchestrator(deps)
      .executeStage('run-1', stage, 'test-runner', { cancelled: false }, { ...callbacks, log })
      .catch((error: Error) => error)

    expect((failure as Error).message).toBe(failureText(shown(locale), importStopFailure(code)))
    expect((failure as Error).message).not.toContain(code)
    expect(getRun().status).toBe('failed')
    expect(storedText(getRun(), locale)).toBe((failure as Error).message)
    expect(log.mock.calls.flat().some(line => String(line).includes(code))).toBe(true)
  })

  it('日文界面、英文运行：停止说明用日文目录，诊断日志仍是英文', async () => {
    const { deps, getRun } = harness(5, { locale: 'en-US', stage: 'global' }, 'ja-JP')
    deps.inferGlobal = vi.fn(async () => { throw new Error('ROOT_BUDGET_EXHAUSTED') })
    const log = vi.fn()

    const failure = await new ImportRunOrchestrator(deps)
      .executeStage('run-1', 'global', 'test-runner', { cancelled: false }, { ...callbacks, log })
      .catch((error: Error) => error)

    const japanese = failureText(shown('ja-JP'), importStopFailure('ROOT_BUDGET_EXHAUSTED'))
    expect(japanese).not.toBe(failureText(shown('en-US'), importStopFailure('ROOT_BUDGET_EXHAUSTED')))
    expect((failure as Error).message).toBe(japanese)
    expect(getRun().locale).toBe('en-US')
    expect(storedText(getRun(), 'ja-JP')).toBe(japanese)
    expect(log).toHaveBeenCalledWith('Import stop reason: ROOT_BUDGET_EXHAUSTED')
  })

  it.each([
    ['an unrelated provider failure', new Error('provider unavailable'), { code: 'IMPORT_RUN_FAILED' }],
    ['a step explanation that carries a stop code', Object.assign(new Error('蓝图推演失败：活动时长用完（ROOT_BUDGET_EXHAUSTED）'), { code: 'ROOT_BUDGET_EXHAUSTED' }), { code: 'ROOT_BUDGET_EXHAUSTED' }],
  ])('keeps %s as it was', async (_case, thrown, record) => {
    const { deps, getRun } = harness(1, { stage: 'global' })
    deps.inferGlobal = vi.fn(async () => { throw thrown })

    const failure = await new ImportRunOrchestrator(deps)
      .executeStage('run-1', 'global', 'test-runner', { cancelled: false }, callbacks)
      .catch((error: Error) => error)
    expect(failure).toBe(thrown)
    expect(getRun().lastFailure).toEqual(record)
  })

  it('keeps a stop code raised outside the generation stages as it was', async () => {
    const { deps, getRun } = harness(1, { stage: 'refresh' })
    const thrown = new Error('GENERATION_STORAGE_FAILED')
    deps.refresh = vi.fn(async () => { throw thrown })

    const failure = await new ImportRunOrchestrator(deps)
      .executeStage('run-1', 'refresh', 'test-runner', { cancelled: false }, callbacks)
      .catch((error: Error) => error)
    expect(failure).toBe(thrown)
    expect(getRun().lastFailure).toEqual({ code: 'GENERATION_STORAGE_FAILED' })
  })

  it('gives an author-manuscript inference stop the author explanation instead of Start over', async () => {
    const { deps, getRun } = harness(1, { purpose: 'author-manuscript', authorInference: true, stage: 'global', locale: 'zh-CN' })
    deps.inferGlobal = vi.fn(async () => { throw new Error('ROOT_BUDGET_EXHAUSTED') })

    const failure = await new ImportRunOrchestrator(deps)
      .executeStage('run-1', 'global', 'test-runner', { cancelled: false }, callbacks)
      .catch((error: Error) => error)
    expect((failure as Error).message).toBe(failureText(shown('zh-CN'), importStopFailure('ROOT_BUDGET_EXHAUSTED', false, 'author-manuscript')))
    expect((failure as Error).message).not.toContain('重新开始')
    expect(storedText(getRun(), 'zh-CN')).toBe((failure as Error).message)
  })

  const blueprintModelMissing = () => authorError(shown('zh-CN'), titledFailure(note('蓝图推演失败', 'Blueprint inference failed.', 'ブループリントの推定に失敗しました。'), { code: 'GENERATION_MODEL_MISSING' }))

  it('#1293 这一批做到一半发现原来的模型已被删：同一次点击里重开这一批并做完', async () => {
    const { deps, getRun } = harness(1, { stage: 'blueprints', locale: 'zh-CN' })
    const infer = deps.inferBlueprints
    deps.inferBlueprints = vi.fn(infer).mockRejectedValueOnce(blueprintModelMissing())

    await new ImportRunOrchestrator(deps).executeStage('run-1', 'blueprints', 'test-runner', { cancelled: false }, callbacks)
    expect(deps.inferBlueprints).toHaveBeenCalledTimes(2)
    expect(getRun().stage).toBe('refresh')
  })

  it('#1293 重开以后没有可用模型：说去设置添加，不再重开', async () => {
    const { deps, getRun } = harness(1, { stage: 'global', locale: 'zh-CN' })
    deps.inferGlobal = vi.fn().mockRejectedValueOnce(new Error('GENERATION_MODEL_MISSING')).mockRejectedValue(new Error('GENERATION_MODEL_REQUIRED'))

    await expect(new ImportRunOrchestrator(deps).executeStage('run-1', 'global', 'test-runner', { cancelled: false }, callbacks)).rejects.toThrow('GENERATION_MODEL_REQUIRED')
    expect(deps.inferGlobal).toHaveBeenCalledTimes(2)
    expect(storedText(getRun(), 'zh-CN')).toBe(failureText(shown('zh-CN'), { code: 'GENERATION_MODEL_REQUIRED' }))
  })

  describe('失败记录存码与目录键，不存句子（#942）', () => {
    const stored = (deps: ImportRunOrchestratorDependencies) => (deps.fail as ReturnType<typeof vi.fn>).mock.lastCall?.[2]

    it('目录说明存成目录键，按任一界面语言都能重新说明', async () => {
      const { deps } = harness(1, { stage: 'global', locale: 'zh-CN' })
      deps.inferGlobal = vi.fn(async () => { throw new Error('ROOT_BUDGET_EXHAUSTED') })

      const failure = await new ImportRunOrchestrator(deps)
        .executeStage('run-1', 'global', 'test-runner', { cancelled: false }, callbacks)
        .catch((error: Error) => error)

      const record = stored(deps)
      expect(record).toMatchObject({ code: 'IMPORT_RUN_FAILED', note: { key: expect.stringMatching(/^error\./u) } })
      expect(failureText(shown('zh-CN'), wireFailure(record))).toBe((failure as Error).message)
      expect(failureText(shown('en-US'), wireFailure(record))).toBe(failureText(shown('en-US'), importStopFailure('ROOT_BUDGET_EXHAUSTED')))
    })

    it('阶段说明只有中英两句时，存它包着的目录说明', async () => {
      const { deps } = harness(1, { stage: 'blueprints' })
      const stop = importStopFailure('ROOT_BUDGET_EXHAUSTED', true)!
      deps.inferBlueprints = vi.fn(async () => {
        throw authorError(shown('zh-CN'), { note: note('蓝图推演失败', 'Blueprint inference failed.', '章の設計図を推定できませんでした。'), because: stop })
      })

      await new ImportRunOrchestrator(deps)
        .executeStage('run-1', 'blueprints', 'test-runner', { cancelled: false }, callbacks)
        .catch(() => undefined)

      expect(failureText(shown('en-US'), wireFailure(stored(deps)))).toBe(failureText(shown('en-US'), stop))
    })

    it('主进程交来的登记码原样存码', async () => {
      const { deps } = harness(1, { stage: 'refresh' })
      deps.refresh = vi.fn(async () => { throw new Error("Error invoking remote method 'db:draft-get-all': Error: KNOWLEDGE_BASE_NATIVE_UNAVAILABLE") })

      await new ImportRunOrchestrator(deps)
        .executeStage('run-1', 'refresh', 'test-runner', { cancelled: false }, callbacks)
        .catch(() => undefined)

      expect(stored(deps)).toEqual({ code: 'KNOWLEDGE_BASE_NATIVE_UNAVAILABLE' })
    })

    it.each([
      ['原文报错', new Error("ENOENT: open 'C:\\Users\\Private\\secret.txt'")],
      ['只有三语说明', authorError(shown('zh-CN'), { note: note('某个说明。', 'Some explanation.', '説明です。') })],
    ])('%s不进记录，只存通用码', async (_case, thrown) => {
      const { deps } = harness(1, { stage: 'global' })
      deps.inferGlobal = vi.fn(async () => { throw thrown })

      await new ImportRunOrchestrator(deps)
        .executeStage('run-1', 'global', 'test-runner', { cancelled: false }, callbacks)
        .catch(() => undefined)

      expect(stored(deps)).toEqual({ code: 'IMPORT_RUN_FAILED' })
    })
  })

  it('uses the registered takeover explanation when lease renewal returns another execution identity', async () => {
    const { deps } = harness(1, { locale: 'zh-CN', stage: 'global' })
    let renewals = 0
    deps.renewExecution = vi.fn(async (_runId, current) => (
      ++renewals > 1 ? { ...current, epoch: current.epoch + 1 } : current
    ))

    const failure = await new ImportRunOrchestrator(deps)
      .executeStage('run-1', 'global', 'test-runner', { cancelled: false }, callbacks)
      .catch((error: Error) => error)

    expect((failure as Error).message).toBe('这个窗口的导入停了，可能换了窗口做。请看「小说拆解与仿写」。')
  })

  it('replays a validated legacy 5-chapter prepared blueprint receipt before slicing remaining chapters into 3-chapter batches', async () => {
    const legacyChapters = [1, 2, 3, 4, 5].map(chapter)
    const legacyBatchId = createImportRunChapterBatchCheckpointId(legacyChapters)
    const { deps, receipts, getRun } = harness(8, {
      stage: 'blueprints',
      completedBatches: {},
      preparedBlueprintBatches: [legacyBatchId],
    })
    receipts.set(`blueprints:${legacyBatchId}`, {
      schemaVersion: 1,
      runId: 'run-1',
      effectNamespace: 'import:reference:run-1',
      effectKey: `blueprints:${legacyBatchId}`,
      stage: 'blueprints',
      batchId: legacyBatchId,
      kind: 'chapter-blueprint-range',
      payloadHash: 'f'.repeat(64),
      state: 'prepared',
      payload: { blueprints: true },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    })

    const inferredRanges: number[][] = []
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      inferredRanges.push(batch.map(item => item.number))
      await commit({ blueprints: true })
    })

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1',
      'blueprints',
      'test-runner',
      { cancelled: false },
      callbacks,
    )

    expect(deps.commitEffectReceipt).toHaveBeenCalledWith('run-1', 'blueprints', legacyBatchId, expect.anything())
    expect(deps.replayCommittedEffect).toHaveBeenCalledTimes(1)
    expect(inferredRanges).toEqual([[6, 7, 8]])
    expect(getRun().completedBatches.blueprints).toHaveLength(2)
  })

  it('splits multi-chapter blueprint batches down to single chapters on split handoff and commits each sub-batch durably', async () => {
    const { deps, getRun } = harness(3, { stage: 'blueprints', completedBatches: {} })
    const attemptedBatches: number[][] = []
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      const numbers = batch.map(item => item.number)
      attemptedBatches.push(numbers)
      if (batch.length > 1) {
        const { ImportBlueprintBatchSplitRequestedError } = await import('../import-run-orchestrator')
        throw new ImportBlueprintBatchSplitRequestedError(Math.floor(batch.length / 2))
      }
      await commit({ chapters: numbers })
    })

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1',
      'blueprints',
      'test-runner',
      { cancelled: false },
      callbacks,
    )

    expect(attemptedBatches).toEqual([[1, 2, 3], [1], [2, 3], [2], [3]])
    expect(deps.fail).not.toHaveBeenCalled()
    expect(getRun().completedBatches.blueprints).toEqual([
      createImportRunChapterBatchCheckpointId([chapter(1)]),
      createImportRunChapterBatchCheckpointId([chapter(2)]),
      createImportRunChapterBatchCheckpointId([chapter(3)]),
    ])
    expect(getRun().stage).toBe('refresh')
  })

  it('reconstructs durable split boundaries and active uncommitted batch on resume without merging across split boundaries', async () => {
    const split123 = createImportRunChapterBatchCheckpointId([chapter(1), chapter(2), chapter(3)])
    const committed1 = createImportRunChapterBatchCheckpointId([chapter(1)])
    const { deps, receipts, getRun } = harness(6, {
      stage: 'blueprints',
      completedBatches: { blueprints: [committed1] },
      splitBlueprintBatches: { [split123]: 1 },
      activeBlueprintBatch: createImportRunChapterBatchCheckpointId([chapter(2), chapter(3)]),
    })
    receipts.set(`blueprints:${committed1}`, {
      schemaVersion: 1,
      runId: 'run-1',
      effectNamespace: 'import:reference:run-1',
      effectKey: `blueprints:${committed1}`,
      stage: 'blueprints',
      batchId: committed1,
      kind: 'chapter-blueprint-range',
      payloadHash: 'e'.repeat(64),
      state: 'committed',
      payload: { chapters: [1] },
      effectReceipt: { committed: true },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    })
    const inferredRanges: number[][] = []
    deps.planBlueprintBatches = chapters => chapters.map(item => [item])
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      inferredRanges.push(batch.map(item => item.number))
      await commit({ chapters: batch.map(item => item.number) })
    })

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1',
      'blueprints',
      'resume-runner',
      { cancelled: false },
      callbacks,
    )

    expect(inferredRanges).toEqual([[2, 3], [4], [5], [6]])
    expect(getRun().stage).toBe('refresh')
  })

  it('preserves splitBlueprintBatches and activeBlueprintBatch across checkpoint replay when commitEffectReceipt omits blueprint ledger fields', async () => {
    const committed123 = createImportRunChapterBatchCheckpointId([chapter(1), chapter(2), chapter(3)])
    const split456 = createImportRunChapterBatchCheckpointId([chapter(4), chapter(5), chapter(6)])
    const active56 = createImportRunChapterBatchCheckpointId([chapter(5), chapter(6)])
    const { deps, receipts, getRun } = harness(6, {
      stage: 'blueprints',
      completedBatches: { blueprints: [committed123] },
      splitBlueprintBatches: { [split456]: 1 },
      activeBlueprintBatch: active56,
    })
    receipts.set(`blueprints:${committed123}`, {
      schemaVersion: 1,
      runId: 'run-1',
      effectNamespace: 'import:reference:run-1',
      effectKey: `blueprints:${committed123}`,
      stage: 'blueprints',
      batchId: committed123,
      kind: 'chapter-blueprint-range',
      payloadHash: 'd'.repeat(64),
      state: 'committed',
      payload: { chapters: [1, 2, 3] },
      effectReceipt: { committed: true },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    })
    const baseCommitEffectReceipt = deps.commitEffectReceipt
    deps.commitEffectReceipt = vi.fn(async (runId, stage, batchId, execution) => {
      const committed = await baseCommitEffectReceipt(runId, stage, batchId, execution)
      const runWithoutLedger = { ...committed.run }
      delete runWithoutLedger.splitBlueprintBatches
      delete runWithoutLedger.activeBlueprintBatch
      return { ...committed, run: runWithoutLedger }
    })
    const inferredRanges: number[][] = []
    deps.planBlueprintBatches = chapters => chapters.map(item => [item])
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      inferredRanges.push(batch.map(item => item.number))
      await commit({ chapters: batch.map(item => item.number) })
    })

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1',
      'blueprints',
      'resume-after-commit-replay',
      { cancelled: false },
      callbacks,
    )

    expect(inferredRanges).toEqual([[4], [5, 6]])
    expect(getRun().stage).toBe('refresh')
  })

  it('locates firstPendingChapter across pages when page 1 is fully committed and passes 101 to prepareBlueprintPlanning', async () => {
    const first100 = Array.from({ length: 100 }, (_, index) => chapter(index + 1))
    const committedCheckpoint = createImportRunChapterBatchCheckpointId(first100)
    const { deps, receipts, getRun } = harness(105, {
      purpose: 'reference',
      referenceIsolated: true,
      stage: 'blueprints',
      completedBatches: { blueprints: [committedCheckpoint] },
    })
    receipts.set(`blueprints:${committedCheckpoint}`, {
      schemaVersion: 1,
      runId: 'run-1',
      effectNamespace: 'import:reference:run-1',
      effectKey: `blueprints:${committedCheckpoint}`,
      stage: 'blueprints',
      batchId: committedCheckpoint,
      kind: 'chapter-blueprint-range',
      payloadHash: 'd'.repeat(64),
      state: 'committed',
      payload: { chapters: first100.map(item => item.number) },
      effectReceipt: { mode: 'reference-isolated', startChapter: 1, endChapter: 100, blueprints: [] },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    })
    const preparedFirstPending: Array<number | undefined> = []
    deps.prepareBlueprintPlanning = vi.fn(async (_run, firstPendingChapter) => {
      preparedFirstPending.push(firstPendingChapter)
    })
    const inferredRanges: number[][] = []
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      inferredRanges.push(batch.map(item => item.number))
      await commit({ chapters: batch.map(item => item.number) })
    })

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1',
      'blueprints',
      'resume-page-2',
      { cancelled: false },
      callbacks,
    )

    expect(preparedFirstPending).toEqual([101])
    expect(inferredRanges).toEqual([[101, 102, 103], [104, 105]])
    expect(getRun().stage).toBe('refresh')
  })

  it('passes undefined to prepareBlueprintPlanning when a cross-page gap exists after page 1 pending chapters', async () => {
    const midCommitted = Array.from({ length: 5 }, (_, index) => chapter(index + 101))
    const midCheckpoint = createImportRunChapterBatchCheckpointId(midCommitted)
    const { deps, receipts, getRun } = harness(108, {
      purpose: 'reference',
      referenceIsolated: true,
      stage: 'blueprints',
      completedBatches: { blueprints: [midCheckpoint] },
    })
    receipts.set(`blueprints:${midCheckpoint}`, {
      schemaVersion: 1,
      runId: 'run-1',
      effectNamespace: 'import:reference:run-1',
      effectKey: `blueprints:${midCheckpoint}`,
      stage: 'blueprints',
      batchId: midCheckpoint,
      kind: 'chapter-blueprint-range',
      payloadHash: 'e'.repeat(64),
      state: 'committed',
      payload: { chapters: midCommitted.map(item => item.number) },
      effectReceipt: { mode: 'reference-isolated', startChapter: 101, endChapter: 105, blueprints: [] },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    })
    const preparedFirstPending: Array<number | undefined> = []
    deps.prepareBlueprintPlanning = vi.fn(async (_run, firstPendingChapter) => {
      preparedFirstPending.push(firstPendingChapter)
    })

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1',
      'blueprints',
      'cross-page-gap',
      { cancelled: false },
      callbacks,
    )

    expect(preparedFirstPending).toEqual([undefined])
    expect(getRun().stage).toBe('refresh')
  })

  it('skips prepareBlueprintPlanning when all chapters across multiple pages are already committed', async () => {
    const all105 = Array.from({ length: 105 }, (_, index) => chapter(index + 1))
    const checkpoint = createImportRunChapterBatchCheckpointId(all105)
    const { deps, receipts, getRun } = harness(105, {
      purpose: 'reference',
      referenceIsolated: true,
      stage: 'blueprints',
      completedBatches: { blueprints: [checkpoint] },
    })
    receipts.set(`blueprints:${checkpoint}`, {
      schemaVersion: 1,
      runId: 'run-1',
      effectNamespace: 'import:reference:run-1',
      effectKey: `blueprints:${checkpoint}`,
      stage: 'blueprints',
      batchId: checkpoint,
      kind: 'chapter-blueprint-range',
      payloadHash: 'f'.repeat(64),
      state: 'committed',
      payload: { chapters: all105.map(item => item.number) },
      effectReceipt: { mode: 'reference-isolated', startChapter: 1, endChapter: 105, blueprints: [] },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    })
    deps.prepareBlueprintPlanning = vi.fn(async () => undefined)

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1',
      'blueprints',
      'all-committed-multi-page',
      { cancelled: false },
      callbacks,
    )

    expect(deps.prepareBlueprintPlanning).not.toHaveBeenCalled()
    expect(deps.inferBlueprints).not.toHaveBeenCalled()
    expect(getRun().stage).toBe('refresh')
  })

  it('downscales adaptiveMaxBatchSize immediately across subsequent unstarted batches in the same run after a 3-chapter or 2-chapter split', async () => {
    const { ImportBlueprintBatchSplitRequestedError } = await import('../import-run-orchestrator')

    const firstRun = harness(9, { stage: 'blueprints', completedBatches: {} })
    const attemptsCap2: number[][] = []
    firstRun.deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      const numbers = batch.map(item => item.number)
      attemptsCap2.push(numbers)
      if (batch.length >= 3) {
        throw new ImportBlueprintBatchSplitRequestedError(1)
      }
      await commit({ chapters: numbers })
    })

    await new ImportRunOrchestrator(firstRun.deps).executeStage(
      'run-1', 'blueprints', 'adaptive-cap-2', { cancelled: false }, callbacks,
    )

    expect(attemptsCap2).toEqual([
      [1, 2, 3],
      [1],
      [2, 3],
      [4, 5],
      [6, 7],
      [8, 9],
    ])
    expect(firstRun.getRun().stage).toBe('refresh')

    const secondRun = harness(9, { stage: 'blueprints', completedBatches: {} })
    const attemptsCap1: number[][] = []
    secondRun.deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      const numbers = batch.map(item => item.number)
      attemptsCap1.push(numbers)
      if (batch.length > 1) {
        throw new ImportBlueprintBatchSplitRequestedError(1)
      }
      await commit({ chapters: numbers })
    })

    await new ImportRunOrchestrator(secondRun.deps).executeStage(
      'run-1', 'blueprints', 'adaptive-cap-1', { cancelled: false }, callbacks,
    )

    expect(attemptsCap1).toEqual([
      [1, 2, 3],
      [1],
      [2, 3],
      [2],
      [3],
      [4],
      [5],
      [6],
      [7],
      [8],
      [9],
    ])
    expect(secondRun.getRun().stage).toBe('refresh')
  })

  it('preserves downscaledBlueprintBatchCaps across checkpoint replay and honors activeBlueprintBatch before applying initial cap to unstarted chapters', async () => {
    const committed1 = createImportRunChapterBatchCheckpointId([chapter(1)])
    const split123 = createImportRunChapterBatchCheckpointId([chapter(1), chapter(2), chapter(3)])
    const active23 = createImportRunChapterBatchCheckpointId([chapter(2), chapter(3)])
    const { deps, receipts, getRun } = harness(6, {
      stage: 'blueprints',
      completedBatches: { blueprints: [committed1] },
      splitBlueprintBatches: { [split123]: 1 },
      activeBlueprintBatch: active23,
      downscaledBlueprintBatchCaps: { 'model-a:rev-1': 1 },
    })
    receipts.set(`blueprints:${committed1}`, {
      schemaVersion: 1,
      runId: 'run-1',
      effectNamespace: 'import:reference:run-1',
      effectKey: `blueprints:${committed1}`,
      stage: 'blueprints',
      batchId: committed1,
      kind: 'chapter-blueprint-range',
      payloadHash: 'd'.repeat(64),
      state: 'committed',
      payload: { chapters: [1] },
      effectReceipt: { committed: true },
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
    })
    const baseCommit = deps.commitEffectReceipt
    deps.commitEffectReceipt = vi.fn(async (runId, stage, batchId, lease) => {
      const committed = await baseCommit(runId, stage, batchId, lease)
      const stripped = { ...committed.run }
      delete stripped.splitBlueprintBatches
      delete stripped.activeBlueprintBatch
      delete stripped.downscaledBlueprintBatchCaps
      return { ...committed, run: stripped }
    })
    const seenCaps: Array<Record<string, number> | undefined> = []
    deps.resolveInitialBlueprintBatchCap = run => {
      seenCaps.push(run.downscaledBlueprintBatchCaps)
      return run.downscaledBlueprintBatchCaps?.['model-a:rev-1']
    }
    const inferredRanges: number[][] = []
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      inferredRanges.push(batch.map(item => item.number))
      await commit({ chapters: batch.map(item => item.number) })
    })

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'blueprints', 'resume-downscaled-cap', { cancelled: false }, callbacks,
    )

    expect(seenCaps).toEqual([{ 'model-a:rev-1': 1 }])
    expect(inferredRanges).toEqual([[2, 3], [4], [5], [6]])
    expect(getRun().stage).toBe('refresh')
  })

  it('replans unstarted chapters in the same page immediately after an earlier slot commits a lengthy multi-byte summary', async () => {
    const { deps, getRun } = harness(4, { stage: 'blueprints', completedBatches: {} })
    const committedSummaries = new Map<number, number>()
    deps.planBlueprintBatches = (chapters, _priorPlanned, maxBatchSize = 3) => {
      const hasHeavyPrior = [...committedSummaries.values()].some(len => len >= 400)
      const effectiveSize = hasHeavyPrior ? 1 : maxBatchSize
      const batches: ImportRunChapterSnapshot[][] = []
      for (let index = 0; index < chapters.length; index += effectiveSize) {
        batches.push(chapters.slice(index, index + effectiveSize))
      }
      return batches
    }
    const executed: number[][] = []
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      executed.push(batch.map(item => item.number))
      await commit({ chapters: batch.map(item => item.number) })
      if (batch.some(item => item.number === 1)) {
        committedSummaries.set(1, 400)
      }
    })

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'blueprints', 'dynamic-replan-summary', { cancelled: false }, callbacks,
    )

    expect(executed).toEqual([[1, 2, 3], [4]])

    const splitThenHeavy = harness(4, { stage: 'blueprints', completedBatches: {} })
    const heavyAfterCh1 = new Map<number, number>()
    splitThenHeavy.deps.planBlueprintBatches = (chapters, _priorPlanned, maxBatchSize = 3) => {
      if (chapters[0]?.number === 1) return [[chapters[0]]]
      const effectiveSize = (heavyAfterCh1.get(1) ?? 0) >= 400 ? 1 : maxBatchSize
      const batches: ImportRunChapterSnapshot[][] = []
      for (let index = 0; index < chapters.length; index += effectiveSize) {
        batches.push(chapters.slice(index, index + effectiveSize))
      }
      return batches
    }
    const executedAfterHeavy: number[][] = []
    splitThenHeavy.deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      executedAfterHeavy.push(batch.map(item => item.number))
      await commit({ chapters: batch.map(item => item.number) })
      if (batch.some(item => item.number === 1)) {
        heavyAfterCh1.set(1, 400)
      }
    })

    await new ImportRunOrchestrator(splitThenHeavy.deps).executeStage(
      'run-1', 'blueprints', 'dynamic-replan-after-ch1', { cancelled: false }, callbacks,
    )

    expect(executedAfterHeavy).toEqual([[1], [2], [3], [4]])
    expect(getRun().stage).toBe('refresh')
    expect(splitThenHeavy.getRun().stage).toBe('refresh')
  })

  it('pauses at the safe blueprint batch boundary after committing the in-flight batch and releases the SQLite lease', async () => {
    const { deps, getRun } = harness(6, { stage: 'blueprints', locale: 'zh-CN', completedBatches: {} })
    deps.interfaceLocale = shown('zh-CN')
    const context = { cancelled: false, pauseRequested: false, data: {} as Record<string, unknown> }
    const inferred: number[][] = []
    const activities: Array<string | undefined> = []
    const trackedCallbacks: StepCallbacks = {
      ...callbacks,
      setActivityText: text => { activities.push(text) },
    }
    deps.resolveInitialBlueprintBatchCap = () => 2
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      inferred.push(batch.map(item => item.number))
      context.pauseRequested = true
      await commit({ chapters: batch.map(item => item.number) })
    })

    await expect(
      new ImportRunOrchestrator(deps).executeStage('run-1', 'blueprints', 'pause-owner', context, trackedCallbacks),
    ).rejects.toMatchObject({ name: 'ImportSafePauseRequestedError' })

    expect(inferred).toEqual([[1, 2]])
    expect(deps.cancelAtBoundary).toHaveBeenCalledTimes(1)
    expect(deps.fail).not.toHaveBeenCalled()
    expect(getRun().status).toBe('cancelled')
    expect(getRun().stage).toBe('blueprints')
    expect(getRun().completedBatches.blueprints).toHaveLength(1)
    expect(context.data.pausedAtSafeBoundary).toBe(true)
    expect(context.data.importBoundaryCancelled).toBe(true)
    expect(activities[0]).toBe('正在反推第 1–2 章蓝图 · 当前每批 2 章 · 剩余约 3 次调用')
    expect(activities.at(-1)).toBeUndefined()
  })

  it('completes the final blueprint batch smoothly when paused on the last batch with only refresh remaining', async () => {
    const { deps, getRun } = harness(2, { stage: 'blueprints', completedBatches: {}, blueprintsBeforeGlobal: false })
    const context = { cancelled: false, pauseRequested: false, data: {} as Record<string, unknown> }
    const activities: Array<string | undefined> = []
    const trackedCallbacks: StepCallbacks = {
      ...callbacks,
      setActivityText: text => { activities.push(text) },
    }
    deps.resolveInitialBlueprintBatchCap = () => 2
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      context.pauseRequested = true
      await commit({ chapters: batch.map(item => item.number) })
    })

    await new ImportRunOrchestrator(deps).executeStage('run-1', 'blueprints', 'last-batch-pause', context, trackedCallbacks)

    expect(deps.cancelAtBoundary).not.toHaveBeenCalled()
    expect(getRun().stage).toBe('refresh')
    expect(getRun().status).toBe('running')
    expect(context.data.pausedAtSafeBoundary).toBeUndefined()
    expect(activities.at(-1)).toBeUndefined()
  })

  it('pauses at the stage transition boundary after blueprints finish when global stage still follows', async () => {
    const { deps, getRun } = harness(2, { stage: 'blueprints', completedBatches: {}, blueprintsBeforeGlobal: true })
    const context = { cancelled: false, pauseRequested: false, data: {} as Record<string, unknown> }
    deps.resolveInitialBlueprintBatchCap = () => 2
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      context.pauseRequested = true
      await commit({ chapters: batch.map(item => item.number) })
    })

    await new ImportRunOrchestrator(deps).executeStage('run-1', 'blueprints', 'stage-boundary-pause', context, callbacks)

    expect(deps.advanceStage).toHaveBeenCalledWith('run-1', 'blueprints', 'global', expect.anything())
    expect(deps.cancelAtBoundary).toHaveBeenCalledTimes(1)
    expect(getRun().stage).toBe('global')
    expect(getRun().status).toBe('cancelled')
    expect(context.data.pausedAtSafeBoundary).toBe(true)
    expect(context.data.importBoundaryCancelled).toBe(true)
  })

  it('pauses before retrying a downscaled sub-batch when pauseRequested arrives during split handoff', async () => {
    const { ImportBlueprintBatchSplitRequestedError } = await import('../import-run-orchestrator')
    const { deps, getRun } = harness(6, { stage: 'blueprints', locale: 'zh-CN', completedBatches: {} })
    deps.interfaceLocale = shown('zh-CN')
    const context = { cancelled: false, pauseRequested: false, data: {} as Record<string, unknown> }
    const attempted: number[][] = []
    const activities: Array<string | undefined> = []
    const logs: string[] = []
    const trackedCallbacks: StepCallbacks = {
      ...callbacks,
      log: message => { logs.push(message) },
      setActivityText: text => { activities.push(text) },
    }
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async batch => {
      attempted.push(batch.map(item => item.number))
      context.pauseRequested = true
      throw new ImportBlueprintBatchSplitRequestedError(1)
    })

    await expect(
      new ImportRunOrchestrator(deps).executeStage('run-1', 'blueprints', 'split-pause', context, trackedCallbacks),
    ).rejects.toMatchObject({ name: 'ImportSafePauseRequestedError' })

    expect(attempted).toEqual([[1, 2, 3]])
    expect(deps.cancelAtBoundary).toHaveBeenCalledTimes(1)
    expect(getRun().status).toBe('cancelled')
    expect(context.data.pausedAtSafeBoundary).toBe(true)
    expect(activities).toEqual([
      '正在反推第 1–3 章蓝图 · 当前每批 3 章 · 剩余约 2 次调用',
      '单次输出接近上限，已降至每批 2 章 · 剩余约 4 次调用',
      undefined,
    ])
    expect(logs).toContain('已自动降至每批 2 章继续推演，剩余约 4 次调用')
  })

  it('counts pending chapters accurately across >100-chapter pages and refreshes dynamic remaining calls immediately on downscale', async () => {
    const { ImportBlueprintBatchSplitRequestedError } = await import('../import-run-orchestrator')
    const { deps, getRun } = harness(104, { stage: 'blueprints', locale: 'zh-CN', completedBatches: {}, referenceIsolated: true })
    deps.interfaceLocale = shown('zh-CN')
    const activities: Array<string | undefined> = []
    const logs: string[] = []
    const trackedCallbacks: StepCallbacks = {
      ...callbacks,
      log: message => { logs.push(message) },
      setActivityText: text => { activities.push(text) },
    }
    let splitOnce = false
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      if (!splitOnce && batch.length === 3) {
        splitOnce = true
        throw new ImportBlueprintBatchSplitRequestedError(1)
      }
      await commit({ chapters: batch.map(item => item.number) })
    })

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'blueprints', 'multi-page-activity', { cancelled: false }, trackedCallbacks,
    )

    expect(getRun().stage).toBe('refresh')
    expect(activities[0]).toBe('正在反推第 1–3 章蓝图 · 当前每批 3 章 · 剩余约 35 次调用')
    expect(activities[1]).toBe('单次输出接近上限，已降至每批 2 章 · 剩余约 53 次调用')
    expect(activities[2]).toBe('已降至每批 2 章 · 正在反推第 1 章蓝图 · 剩余约 53 次调用')
    expect(activities[3]).toBe('正在反推第 2–3 章蓝图 · 当前每批 2 章 · 剩余约 52 次调用')
    expect(activities[4]).toBe('正在反推第 4–5 章蓝图 · 当前每批 2 章 · 剩余约 51 次调用')
    expect(activities.at(-2)).toBe('正在反推第 103–104 章蓝图 · 当前每批 2 章 · 剩余约 1 次调用')
    expect(activities.at(-1)).toBeUndefined()
    expect(logs).toContain('已自动降至每批 2 章继续推演，剩余约 53 次调用')
  })

  it.each([
    [
      'en-US',
      'en-US',
      'Inferring blueprints for ch. 1–2 · 2/batch · ~2 calls left',
      'Output limit reached; downscaled to 1/batch · ~3 calls left',
      'Downscaled to 1/batch · Inferring blueprints for ch. 1 · ~3 calls left',
      'Inferring blueprints for ch. 3 · 1/batch · ~1 call left',
    ],
    [
      'en-US',
      'ja-JP',
      '第1〜2章のブループリントを抽出中 · 現在2章/回 · 残り約2回',
      '出力上限に近づいたため1章/回へ調整 · 残り約3回',
      '1章/回に調整 · 第1章のブループリントを抽出中 · 残り約3回',
      '第3章のブループリントを抽出中 · 現在1章/回 · 残り約1回',
    ],
  ] as const)('formats dynamic remaining-call activity text in %s/%s including singular/plural and downscale refresh', async (runLocale, uiLocale, first, downscaled, singleAfter, finalCall) => {
    const { ImportBlueprintBatchSplitRequestedError } = await import('../import-run-orchestrator')
    const { deps } = harness(3, { stage: 'blueprints', locale: runLocale, completedBatches: {} })
    deps.interfaceLocale = shown(uiLocale)
    deps.resolveInitialBlueprintBatchCap = () => 2
    const activities: Array<string | undefined> = []
    const trackedCallbacks: StepCallbacks = {
      ...callbacks,
      setActivityText: text => { activities.push(text) },
    }
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      if (batch.length > 1) throw new ImportBlueprintBatchSplitRequestedError(1)
      await commit({ chapters: batch.map(item => item.number) })
    })

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'blueprints', 'i18n-activity', { cancelled: false }, trackedCallbacks,
    )

    expect(activities).toEqual([
      first,
      downscaled,
      singleAfter,
      expect.stringContaining('2'),
      finalCall,
      undefined,
    ])
  })

  it('estimates remaining calls per contiguous segment for non-contiguous pending chapters without undercounting', async () => {
    const { deps } = harness(5, { stage: 'blueprints', locale: 'zh-CN', completedBatches: {} })
    deps.interfaceLocale = shown('zh-CN')
    deps.listBlueprintChapterNumbers = vi.fn(async () => new Set([2, 4]))
    const activities: Array<string | undefined> = []
    const trackedCallbacks: StepCallbacks = {
      ...callbacks,
      setActivityText: text => { activities.push(text) },
    }

    await new ImportRunOrchestrator(deps).executeStage(
      'run-1', 'blueprints', 'sparse-remaining-calls', { cancelled: false }, trackedCallbacks,
    )

    expect(activities).toEqual([
      '正在反推第 1 章蓝图 · 当前每批 3 章 · 剩余约 3 次调用',
      '正在反推第 3 章蓝图 · 当前每批 3 章 · 剩余约 2 次调用',
      '正在反推第 5 章蓝图 · 当前每批 3 章 · 剩余约 1 次调用',
      undefined,
    ])
  })

  it('releases lease and fails the run without marking pausedAtSafeBoundary when mid-batch pause cancelAtBoundary fails', async () => {
    const { deps, getRun } = harness(6, { stage: 'blueprints', locale: 'zh-CN', completedBatches: {} })
    deps.interfaceLocale = shown('zh-CN')
    const context = { cancelled: false, pauseRequested: false, data: {} as Record<string, unknown> }
    const boundaryFailure = new Error('IMPORT_RUN_NOT_CANCELLABLE')
    deps.resolveInitialBlueprintBatchCap = () => 2
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      context.pauseRequested = true
      await commit({ chapters: batch.map(item => item.number) })
    })
    deps.cancelAtBoundary = vi.fn(async () => { throw boundaryFailure })

    await expect(
      new ImportRunOrchestrator(deps).executeStage('run-1', 'blueprints', 'pause-lease-fail', context, callbacks),
    ).rejects.toBe(boundaryFailure)

    expect(deps.fail).toHaveBeenCalledTimes(1)
    expect(deps.fail).toHaveBeenCalledWith('run-1', 'blueprints', expect.anything(), expect.anything())
    expect(getRun().status).toBe('failed')
    expect(context.data.pausedAtSafeBoundary).toBeUndefined()
    expect(context.data.importBoundaryCancelled).toBeUndefined()
  })

  it('rethrows the original mid-batch pause error when best-effort lease release also fails', async () => {
    const { deps } = harness(6, { stage: 'blueprints', locale: 'zh-CN', completedBatches: {} })
    deps.interfaceLocale = shown('zh-CN')
    const context = { cancelled: false, pauseRequested: false, data: {} as Record<string, unknown> }
    const boundaryFailure = new Error('IMPORT_RUN_NOT_CANCELLABLE')
    const secondaryLeaseLoss = new Error('IMPORT_RUN_EXECUTION_STALE')
    deps.resolveInitialBlueprintBatchCap = () => 2
    deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      context.pauseRequested = true
      await commit({ chapters: batch.map(item => item.number) })
    })
    deps.cancelAtBoundary = vi.fn(async () => { throw boundaryFailure })
    deps.fail = vi.fn(async () => { throw secondaryLeaseLoss })

    await expect(
      new ImportRunOrchestrator(deps).executeStage('run-1', 'blueprints', 'pause-double-fail', context, callbacks),
    ).rejects.toBe(boundaryFailure)

    expect(deps.fail).toHaveBeenCalledTimes(1)
    expect(context.data.pausedAtSafeBoundary).toBeUndefined()
    expect(context.data.importBoundaryCancelled).toBeUndefined()
  })

  it('derives adaptiveMaxBatchSize from max(splitAt, batch.length - splitAt) without over-shrinking when splitAt exceeds half the batch', async () => {
    const { ImportBlueprintBatchSplitRequestedError, deriveBlueprintSplitBatchCap } = await import('../import-run-orchestrator')

    expect(deriveBlueprintSplitBatchCap(2, 1)).toBe(1)
    expect(deriveBlueprintSplitBatchCap(3, 1)).toBe(2)
    expect(deriveBlueprintSplitBatchCap(3, 2)).toBe(2)
    expect(deriveBlueprintSplitBatchCap(4, 2)).toBe(2)
    expect(deriveBlueprintSplitBatchCap(8, 4)).toBe(4)
    expect(deriveBlueprintSplitBatchCap(8, 6)).toBe(6)

    const legacy4 = createImportRunChapterBatchCheckpointId([chapter(1), chapter(2), chapter(3), chapter(4)])
    const run4 = harness(8, {
      stage: 'blueprints',
      locale: 'zh-CN',
      completedBatches: {},
      activeBlueprintBatch: legacy4,
    })
    const logs4: string[] = []
    const attempts4: number[][] = []
    run4.deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      const numbers = batch.map(item => item.number)
      attempts4.push(numbers)
      if (batch.length === 4) throw new ImportBlueprintBatchSplitRequestedError(2)
      await commit({ chapters: numbers })
    })

    await new ImportRunOrchestrator(run4.deps).executeStage(
      'run-1',
      'blueprints',
      'legacy-4-split-2',
      { cancelled: false },
      { ...callbacks, log: line => { logs4.push(line) } },
    )

    expect(attempts4).toEqual([
      [1, 2, 3, 4],
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 8],
    ])
    expect(logs4.some(line => line.includes('每批 2 章'))).toBe(true)

    const legacy8 = createImportRunChapterBatchCheckpointId([
      chapter(1), chapter(2), chapter(3), chapter(4),
      chapter(5), chapter(6), chapter(7), chapter(8),
    ])
    const run8 = harness(12, {
      stage: 'blueprints',
      locale: 'zh-CN',
      completedBatches: {},
      activeBlueprintBatch: legacy8,
    })
    const logs8: string[] = []
    const attempts8: number[][] = []
    run8.deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      const numbers = batch.map(item => item.number)
      attempts8.push(numbers)
      if (batch.length === 8) throw new ImportBlueprintBatchSplitRequestedError(6)
      await commit({ chapters: numbers })
    })

    await new ImportRunOrchestrator(run8.deps).executeStage(
      'run-1',
      'blueprints',
      'legacy-8-split-6',
      { cancelled: false },
      { ...callbacks, log: line => { logs8.push(line) } },
    )

    expect(attempts8).toEqual([
      [1, 2, 3, 4, 5, 6, 7, 8],
      [1, 2, 3],
      [4, 5, 6],
      [7, 8],
      [9, 10, 11],
      [12],
    ])
    expect(logs8.some(line => line.includes('每批 3 章'))).toBe(true)
    expect(logs8.some(line => line.includes('每批 2 章'))).toBe(false)

    const run3 = harness(6, {
      stage: 'blueprints',
      locale: 'zh-CN',
      completedBatches: {},
    })
    const logs3: string[] = []
    const attempts3: number[][] = []
    run3.deps.inferBlueprints = vi.fn<ImportRunOrchestratorDependencies['inferBlueprints']>(async (batch, _batchId, _run, commit) => {
      const numbers = batch.map(item => item.number)
      attempts3.push(numbers)
      if (batch.length === 3) throw new ImportBlueprintBatchSplitRequestedError(2)
      await commit({ chapters: numbers })
    })

    await new ImportRunOrchestrator(run3.deps).executeStage(
      'run-1',
      'blueprints',
      'scope-3-split-2',
      { cancelled: false },
      { ...callbacks, log: line => { logs3.push(line) } },
    )

    expect(attempts3).toEqual([
      [1, 2, 3],
      [1, 2],
      [3],
      [4, 5],
      [6],
    ])
    expect(logs3.some(line => line.includes('每批 2 章'))).toBe(true)
    expect(logs3.some(line => line.includes('每批 1 章'))).toBe(false)
  })

  it('records failure against the advanced next stage and releases lease when stage-transition pause cancelAtBoundary fails', async () => {
    const { deps, getRun } = harness(1, {
      stage: 'global',
      locale: 'zh-CN',
      completedBatches: {},
      referenceIsolated: true,
    })
    deps.interfaceLocale = shown('zh-CN')
    const context = { cancelled: false, pauseRequested: false, data: {} as Record<string, unknown> }
    deps.inferGlobal = vi.fn(async (_chapters, _stats, _run, commit) => {
      context.pauseRequested = true
      await commit({ global: true })
    })
    const boundaryFailure = new Error('IMPORT_RUN_NOT_CANCELLABLE')
    deps.cancelAtBoundary = vi.fn(async () => { throw boundaryFailure })

    await expect(
      new ImportRunOrchestrator(deps).executeStage('run-1', 'global', 'stage-pause-fail', context, callbacks),
    ).rejects.toBe(boundaryFailure)

    expect(deps.advanceStage).toHaveBeenCalledWith('run-1', 'global', 'style', expect.anything())
    expect(deps.fail).toHaveBeenCalledTimes(1)
    expect(deps.fail).toHaveBeenCalledWith('run-1', 'style', expect.anything(), expect.anything())
    expect(getRun().status).toBe('failed')
    expect(getRun().stage).toBe('style')
    expect(context.data.pausedAtSafeBoundary).toBeUndefined()
    expect(context.data.importBoundaryCancelled).toBeUndefined()
  })

  it('responds to pauseRequested during the >100-chapter preflight scan loop', async () => {
    const { deps, getRun } = harness(104, { stage: 'blueprints', locale: 'zh-CN', completedBatches: {}, referenceIsolated: true })
    deps.interfaceLocale = shown('zh-CN')
    const context = { cancelled: false, pauseRequested: false, data: {} as Record<string, unknown> }
    const baseList = deps.listChapters
    deps.listChapters = vi.fn(async (runId, after, limit) => {
      if (after >= 100) context.pauseRequested = true
      return baseList(runId, after, limit)
    })

    await expect(
      new ImportRunOrchestrator(deps).executeStage('run-1', 'blueprints', 'preflight-pause', context, callbacks),
    ).rejects.toMatchObject({ name: 'ImportSafePauseRequestedError' })

    expect(deps.cancelAtBoundary).toHaveBeenCalledTimes(1)
    expect(deps.inferBlueprints).not.toHaveBeenCalled()
    expect(getRun().status).toBe('cancelled')
    expect(context.data.pausedAtSafeBoundary).toBe(true)
  })

  it('guards the >100-chapter preflight pagination loop against cancellation and non-advancing cursors', async () => {
    const { deps } = harness(102, { stage: 'blueprints', completedBatches: {}, referenceIsolated: true })
    const context = { cancelled: false }
    let pageCalls = 0
    deps.listChapters = vi.fn(async (_runId, after) => {
      pageCalls += 1
      if (after === 0) return Array.from({ length: 100 }, (_, index) => chapter(index + 1))
      if (pageCalls === 2) return [chapter(101), chapter(102)]
      context.cancelled = true
      return [chapter(101), chapter(102)]
    })
    deps.planBlueprintBatches = chapters => chapters.map(item => [item])

    await expect(
      new ImportRunOrchestrator(deps).executeStage('run-1', 'blueprints', 'preflight-cancel', context, callbacks),
    ).rejects.toMatchObject({ name: 'AuthorError' })
    expect(deps.cancelAtBoundary).toHaveBeenCalledTimes(1)

    const stuck = harness(100, { stage: 'blueprints', completedBatches: {}, referenceIsolated: true })
    let stuckPreflightCalls = 0
    stuck.deps.listChapters = vi.fn(async (_runId, after) => {
      if (after === 0) return Array.from({ length: 100 }, (_, index) => chapter(index + 1))
      stuckPreflightCalls += 1
      return [chapter(100)]
    })
    stuck.deps.planBlueprintBatches = chapters => chapters.map(item => [item])
    await new ImportRunOrchestrator(stuck.deps).executeStage(
      'run-1', 'blueprints', 'preflight-stuck-cursor', { cancelled: false }, callbacks,
    )
    expect(stuckPreflightCalls).toBeLessThanOrEqual(3)
  })
})
