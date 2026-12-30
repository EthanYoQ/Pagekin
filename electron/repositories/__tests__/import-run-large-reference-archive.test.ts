import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeProjectDatabase, getProjectDb } from '../../database'
import { openCanonicalProjectFixture as initProjectDatabase } from '../../../test/helpers/canonical-project-fixture'
import {
  createImportRunChapterBatchCheckpointId,
  type ImportRunChapterInput,
  type ImportRunExecutionLease,
} from '../../../src/shared/import-run'
import type { BlueprintData } from '../blueprint-repository'
import { ImportRunRepository } from '../import-run-repository'
import { ProjectCoreRepository } from '../project-core-repository'

let root = ''

function buildChapter(number: number, padChars = 680): ImportRunChapterInput {
  const body = `第${number}章正文：寒风掠过北境长街，铁灯在檐下摇晃。`.repeat(Math.max(1, Math.ceil(padChars / 24)))
  const content = `${body}（章尾标记-${number}）`
  return {
    number,
    sourceIndex: 0,
    sourceChapterNumber: number,
    title: `雪夜卷·第${number}章`,
    content,
    contentFingerprint: createHash('sha256').update(content, 'utf8').digest('hex'),
    contentSize: Buffer.byteLength(content, 'utf8'),
  }
}

function buildBlueprint(chapterNumber: number): BlueprintData {
  return {
    chapterNumber,
    title: `细纲标题${chapterNumber}`,
    role: 'rising',
    purpose: `推进第${chapterNumber}章线索`,
    keyEvents: `第${chapterNumber}章关键事件：发现密信并追查驿站`,
    characters: ['沈砚', '顾青'],
    suspenseHook: `第${chapterNumber}章悬念钩子`,
    userGuidance: '',
    notes: '',
    notesUpdatedAt: '',
  }
}

function partitionChaptersInto525Batches(chapters: readonly ImportRunChapterInput[]): ImportRunChapterInput[][] {
  const batches: ImportRunChapterInput[][] = []
  let offset = 0
  for (let i = 0; i < 513; i += 1) {
    batches.push(chapters.slice(offset, offset + 3))
    offset += 3
  }
  for (let i = 0; i < 7; i += 1) {
    batches.push(chapters.slice(offset, offset + 2))
    offset += 2
  }
  for (let i = 0; i < 5; i += 1) {
    batches.push(chapters.slice(offset, offset + 1))
    offset += 1
  }
  return batches
}

function measureSqlExecutions<T>(fn: () => T): { result: T; executions: number; sqls: string[] } {
  const database = getProjectDb()!
  const rawPrepare = database.prepare.bind(database)
  let executions = 0
  const sqls: string[] = []
  const spy = vi.spyOn(database, 'prepare').mockImplementation(((sql: string) => {
    const stmt = rawPrepare(sql)
    const record = () => {
      executions += 1
      sqls.push(sql)
    }
    const rawGet = stmt.get.bind(stmt)
    const rawAll = stmt.all.bind(stmt)
    const rawRun = stmt.run.bind(stmt)
    stmt.get = ((...args: unknown[]) => {
      record()
      return rawGet(...args)
    }) as typeof stmt.get
    stmt.all = ((...args: unknown[]) => {
      record()
      return rawAll(...args)
    }) as typeof stmt.all
    stmt.run = ((...args: unknown[]) => {
      record()
      return rawRun(...args)
    }) as typeof stmt.run
    return stmt
  }) as typeof database.prepare)

  try {
    const result = fn()
    return { result, executions, sqls }
  } finally {
    spy.mockRestore()
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-large-ref-archive-'))
  initProjectDatabase(root)
  ProjectCoreRepository.init('千章拆书性能与等价性测试')
})

afterEach(() => {
  vi.restoreAllMocks()
  closeProjectDatabase()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('大体量参考书拆解档案快照与收据读取（Issue #1614）', () => {
  it('1558 章 / 526 收据在 stage=blueprints 与 527 收据在 stage=completed 下保持收据完全等价且以常数级 SQL 查询完成', () => {
    const runId = 'large-1558-reference-run'
    const sourceId = '11111111-2222-4333-8444-555555555555'
    const chapters = Array.from({ length: 1558 }, (_, index) => buildChapter(index + 1))
    const batches = partitionChaptersInto525Batches(chapters)
    expect(batches).toHaveLength(525)
    expect(batches.reduce((sum, batch) => sum + batch.length, 0)).toBe(1558)

    let execution!: ImportRunExecutionLease
    getProjectDb()!.transaction(() => {
      const prepared = ImportRunRepository.prepare({
        runId,
        purpose: 'reference',
        sourceFingerprint: 'a'.repeat(64),
        sourceIds: [sourceId],
        sourceFingerprints: ['b'.repeat(64)],
        sourceDisplay: [{ displayName: '北境长歌1558章.txt', mediaType: 'text/plain', size: chapters.reduce((s, c) => s + c.contentSize, 0) }],
        locale: 'zh-CN',
        referenceIsolated: true,
        skipKnowledge: true,
        chapters,
      })
      expect(prepared.classification).toBe('new')

      const started = ImportRunRepository.startOrResume(runId, 'bench-owner')
      execution = started.execution
      expect(started.run.stage).toBe('style')

      ImportRunRepository.prepareEffectReceipt({
        runId,
        stage: 'style',
        batchId: 'done',
        effectKey: 'writing-style',
        kind: 'project-writing-style',
        payload: { writingStyle: '冷峻克制，以景衬情，短句收束有力。' },
      }, execution)
      ImportRunRepository.commitEffectReceipt(runId, 'style', 'done', execution)
      ImportRunRepository.advanceStage(runId, 'style', 'blueprints', execution)

      for (const batch of batches) {
        const batchId = createImportRunChapterBatchCheckpointId(batch)
        const startChapter = batch[0]!.number
        const endChapter = batch.at(-1)!.number
        ImportRunRepository.prepareEffectReceipt({
          runId,
          stage: 'blueprints',
          batchId,
          effectKey: `blueprints:${batchId}`,
          kind: 'chapter-blueprint-range',
          payload: {
            mode: 'replace-range',
            operationId: `import-blueprints-${runId}-${startChapter}-${endChapter}`,
            startChapter,
            endChapter,
            blueprints: batch.map(item => buildBlueprint(item.number)),
          },
        }, execution)
        ImportRunRepository.commitEffectReceipt(runId, 'blueprints', batchId, execution)
      }
      ImportRunRepository.cancelAtBoundary(runId, execution)
    })()

    const smallChapters = Array.from({ length: 12 }, (_, index) => buildChapter(index + 1, 120))
    const smallRunId = 'small-12-baseline-run'
    getProjectDb()!.transaction(() => {
      ImportRunRepository.prepare({
        runId: smallRunId,
        purpose: 'reference',
        sourceFingerprint: 'e'.repeat(64),
        sourceIds: ['99999999-2222-4333-8444-555555555555'],
        sourceFingerprints: ['f'.repeat(64)],
        sourceDisplay: [{ displayName: '十二章对照.txt', mediaType: 'text/plain', size: 4096 }],
        locale: 'zh-CN',
        referenceIsolated: true,
        skipKnowledge: true,
        chapters: smallChapters,
      })
      const smallStart = ImportRunRepository.startOrResume(smallRunId, 'bench-small')
      ImportRunRepository.prepareEffectReceipt({
        runId: smallRunId,
        stage: 'style',
        batchId: 'done',
        effectKey: 'writing-style',
        kind: 'project-writing-style',
        payload: { writingStyle: '对照短篇文风。' },
      }, smallStart.execution)
      ImportRunRepository.commitEffectReceipt(smallRunId, 'style', 'done', smallStart.execution)
      ImportRunRepository.advanceStage(smallRunId, 'style', 'blueprints', smallStart.execution)
      const persistedSmall = ImportRunRepository.listChapterBatch(smallRunId, { afterChapterNumber: 0, limit: 20 })
      const smallBatches = [
        persistedSmall.slice(0, 3),
        persistedSmall.slice(3, 6),
        persistedSmall.slice(6, 9),
        persistedSmall.slice(9, 12),
      ]
      for (const batch of smallBatches) {
        const batchId = createImportRunChapterBatchCheckpointId(batch)
        ImportRunRepository.prepareEffectReceipt({
          runId: smallRunId,
          stage: 'blueprints',
          batchId,
          effectKey: `blueprints:${batchId}`,
          kind: 'chapter-blueprint-range',
          payload: {
            mode: 'replace-range',
            operationId: `import-blueprints-${smallRunId}-${batch[0]!.number}-${batch.at(-1)!.number}`,
            startChapter: batch[0]!.number,
            endChapter: batch.at(-1)!.number,
            blueprints: batch.map(item => buildBlueprint(item.number)),
          },
        }, smallStart.execution)
        ImportRunRepository.commitEffectReceipt(smallRunId, 'blueprints', batchId, smallStart.execution)
      }
      ImportRunRepository.cancelAtBoundary(smallRunId, smallStart.execution)
    })()

    const smallSnapshotExecs = measureSqlExecutions(() => ImportRunRepository.get(smallRunId)).executions
    const smallReceiptsExecs = measureSqlExecutions(() => ImportRunRepository.listEffectReceipts(smallRunId)).executions
    const smallArchiveExecs = measureSqlExecutions(() => ImportRunRepository.getReferenceArchive(smallRunId)).executions

    const snapshotMeasure = measureSqlExecutions(() => ImportRunRepository.get(runId))
    expect(snapshotMeasure.result).toMatchObject({
      id: runId,
      stage: 'blueprints',
      status: 'cancelled',
      totalChapters: 1558,
      completedChapters: 1558,
      progressCompleted: 1558,
      progressTotal: 1558,
    })
    expect(snapshotMeasure.result?.completedBatches.blueprints).toHaveLength(525)
    expect(snapshotMeasure.executions).toBe(smallSnapshotExecs)
    expect(snapshotMeasure.executions).toBeLessThanOrEqual(35)
    expect(snapshotMeasure.sqls.some(sql => sql.includes('content_snapshot'))).toBe(false)

    const receiptsMeasure = measureSqlExecutions(() => ImportRunRepository.listEffectReceipts(runId))
    expect(receiptsMeasure.result).toHaveLength(526)
    expect(receiptsMeasure.executions).toBe(smallReceiptsExecs)
    expect(receiptsMeasure.executions).toBeLessThanOrEqual(35)
    expect(receiptsMeasure.sqls.some(sql => sql.includes('content_snapshot'))).toBe(false)

    const sampleIndices = [0, 1, 260, 524, 525]
    for (const index of sampleIndices) {
      const listed = receiptsMeasure.result[index]!
      const individual = ImportRunRepository.getEffectReceipt(runId, listed.stage, listed.batchId)
      expect(listed).toStrictEqual(individual)
    }

    const archiveMeasure = measureSqlExecutions(() => ImportRunRepository.getReferenceArchive(runId))
    expect(archiveMeasure.result?.summary).toMatchObject({
      runId,
      sourceTitle: '北境长歌1558章',
      totalChapters: 1558,
      completedChapters: 1558,
      blueprintCount: 1558,
      hasStyle: true,
      hasBlueprints: true,
      hasGlobal: false,
    })
    expect(archiveMeasure.result?.blueprints).toHaveLength(1558)
    expect(archiveMeasure.result?.blueprints[0]?.chapterNumber).toBe(1)
    expect(archiveMeasure.result?.blueprints[1557]?.chapterNumber).toBe(1558)
    expect(archiveMeasure.executions).toBe(smallArchiveExecs)
    expect(archiveMeasure.executions).toBeLessThanOrEqual(60)

    execution = ImportRunRepository.startOrResume(runId, 'bench-owner').execution
    const advanceMeasure = measureSqlExecutions(() => (
      ImportRunRepository.advanceStage(runId, 'blueprints', 'global', execution)
    ))
    expect(advanceMeasure.result.stage).toBe('global')
    expect(advanceMeasure.executions).toBeLessThanOrEqual(60)

    ImportRunRepository.prepareEffectReceipt({
      runId,
      stage: 'global',
      batchId: 'done',
      effectKey: 'global-facts',
      kind: 'project-global-facts',
      payload: {
        operationId: `novel-import-global-${runId}`,
        expectedRosterRevision: 0,
        core: {
          genre: '奇幻',
          subGenre: '北境史诗',
          targetAudience: '全年龄',
          totalChapters: 1558,
          wordsPerChapter: 2100,
          plotStructure: 'three_act',
          narrativePov: 'third_limited',
          goldenFinger: '残卷推演',
          globalGuidance: '冷峻叙事',
          coreOutline: '北境守夜人追查驿站密信并守住孤城',
          worldSetting: '凛冬北境与边关铁道',
          protagonistProfile: '沈砚，守夜司巡检',
          premise: '孤城封门之夜真相浮现',
          worldbuilding: '蒸汽铁道与古驿并存',
          synopsis: '一千五百五十八章长卷全本脉络',
        },
        characterEntries: [{
          name: '沈砚',
          role: 'protagonist',
          gender: '男',
          age: '28',
          appearance: '黑衣佩刀',
          personality: '沉着寡言',
          background: '北境驿卒出身',
          abilities: '识痕断案',
          motivation: '查清旧案',
          relationships: [],
          arc: '从独行巡检到守城统领',
          notes: '',
        }],
      },
    }, execution)
    ImportRunRepository.commitEffectReceipt(runId, 'global', 'done', execution)
    ImportRunRepository.advanceStage(runId, 'global', 'refresh', execution)
    ImportRunRepository.completeBatch(runId, 'refresh', 'done', execution)
    ImportRunRepository.complete(runId, execution)

    const completedArchive = measureSqlExecutions(() => ImportRunRepository.getReferenceArchive(runId))
    expect(completedArchive.result?.summary).toMatchObject({
      status: 'completed',
      totalChapters: 1558,
      blueprintCount: 1558,
      characterCount: 1,
      hasStyle: true,
      hasGlobal: true,
      hasBlueprints: true,
    })
    expect(ImportRunRepository.listEffectReceipts(runId)).toHaveLength(527)
    expect(completedArchive.executions).toBeLessThanOrEqual(smallArchiveExecs)
    expect(completedArchive.executions).toBeLessThanOrEqual(60)
  })

  it('无已提交收据时 listEffectReceipts 直接返回空数组，续跑清理过期预备收据时保持快照与剩余预备批次一致', () => {
    const runId = 'stale-prepared-blueprints-run'
    const sourceId = '22222222-3333-4444-8555-666666666666'
    const chapters = Array.from({ length: 6 }, (_, index) => buildChapter(index + 1, 120))
    ImportRunRepository.prepare({
      runId,
      purpose: 'reference',
      sourceFingerprint: 'c'.repeat(64),
      sourceIds: [sourceId],
      sourceFingerprints: ['d'.repeat(64)],
      sourceDisplay: [{ displayName: '六章测试.txt', mediaType: 'text/plain', size: 1024 }],
      locale: 'zh-CN',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      chapters,
    })
    expect(ImportRunRepository.listEffectReceipts(runId)).toEqual([])

    const firstStart = ImportRunRepository.startOrResume(runId, 'owner-1')
    expect(firstStart.run.stage).toBe('blueprints')
    const batch1 = chapters.slice(0, 3)
    const batch2 = chapters.slice(3, 6)
    const batchId1 = createImportRunChapterBatchCheckpointId(batch1)
    const batchId2 = createImportRunChapterBatchCheckpointId(batch2)
    const staleHandle = { projectId: 'proj', epoch: '1', rootActionId: 'act-1', runId: 'gen-stale' }
    const validHandle = { projectId: 'proj', epoch: '1', rootActionId: 'act-2', runId: 'gen-valid' }

    ImportRunRepository.prepareEffectReceipt({
      runId,
      stage: 'blueprints',
      batchId: batchId1,
      effectKey: `blueprints:${batchId1}`,
      kind: 'chapter-blueprint-range',
      payload: {
        mode: 'replace-range',
        operationId: `import-blueprints-${runId}-1-3`,
        startChapter: 1,
        endChapter: 3,
        blueprints: batch1.map(item => buildBlueprint(item.number)),
        generationRunHandle: staleHandle,
      },
    }, firstStart.execution, Date.now(), () => {})

    ImportRunRepository.prepareEffectReceipt({
      runId,
      stage: 'blueprints',
      batchId: batchId2,
      effectKey: `blueprints:${batchId2}`,
      kind: 'chapter-blueprint-range',
      payload: {
        mode: 'replace-range',
        operationId: `import-blueprints-${runId}-4-6`,
        startChapter: 4,
        endChapter: 6,
        blueprints: batch2.map(item => buildBlueprint(item.number)),
        generationRunHandle: validHandle,
      },
    }, firstStart.execution, Date.now(), () => {})

    expect(ImportRunRepository.get(runId)?.preparedBlueprintBatches).toEqual([batchId1, batchId2])

    const resumed = ImportRunRepository.startOrResume(runId, 'owner-1', Date.now() + 10, 60_000, handle => {
      if (handle.runId === 'gen-stale') throw new Error('GENERATION_IMPORT_EFFECT_MODEL_CHANGED')
    })

    expect(ImportRunRepository.getEffectReceipt(runId, 'blueprints', batchId1)).toBeNull()
    expect(ImportRunRepository.getEffectReceipt(runId, 'blueprints', batchId2)?.state).toBe('prepared')
    expect(resumed.run.preparedBlueprintBatches).toEqual([batchId2])
  })

  it('增量参考书章号不从 1 开始时，多批次章节区间二分切片仍精确统计并完成阶段推进', () => {
    const baseSourceId = '33333333-4444-4555-8666-777777777777'
    const incrementalSourceId = '44444444-5555-4666-8777-888888888888'
    const baseChapters = [1, 2, 3, 4].map(n => buildChapter(n, 100))
    ImportRunRepository.prepare({
      runId: 'base-run-1-4',
      purpose: 'reference',
      sourceFingerprint: '1'.repeat(64),
      sourceIds: [baseSourceId],
      sourceFingerprints: ['2'.repeat(64)],
      sourceDisplay: [{ displayName: '上册.txt', mediaType: 'text/plain', size: 800 }],
      locale: 'zh-CN',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      chapters: baseChapters,
    })
    const baseStart = ImportRunRepository.startOrResume('base-run-1-4', 'owner-base')
    for (const pair of [baseChapters.slice(0, 2), baseChapters.slice(2, 4)]) {
      const batchId = createImportRunChapterBatchCheckpointId(pair)
      ImportRunRepository.prepareEffectReceipt({
        runId: 'base-run-1-4',
        stage: 'blueprints',
        batchId,
        effectKey: `blueprints:${batchId}`,
        kind: 'chapter-blueprint-range',
        payload: {
          mode: 'replace-range',
          operationId: `import-blueprints-base-run-1-4-${pair[0]!.number}-${pair.at(-1)!.number}`,
          startChapter: pair[0]!.number,
          endChapter: pair.at(-1)!.number,
          blueprints: pair.map(item => buildBlueprint(item.number)),
        },
      }, baseStart.execution)
      ImportRunRepository.commitEffectReceipt('base-run-1-4', 'blueprints', batchId, baseStart.execution)
    }
    ImportRunRepository.advanceStage('base-run-1-4', 'blueprints', 'refresh', baseStart.execution)
    ImportRunRepository.completeBatch('base-run-1-4', 'refresh', 'done', baseStart.execution)
    ImportRunRepository.complete('base-run-1-4', baseStart.execution)

    const appendedChapters = [1, 2, 3, 4, 5, 6].map(n => ({
      ...buildChapter(100 + n, 100),
      number: 4 + n,
      sourceIndex: 1,
      sourceChapterNumber: n,
    }))
    const combined = [
      ...baseChapters.map(c => ({ ...c, sourceIndex: 0 })),
      ...appendedChapters,
    ]
    const incPrepared = ImportRunRepository.prepare({
      runId: 'inc-run-5-10',
      purpose: 'reference',
      sourceFingerprint: '3'.repeat(64),
      sourceIds: [baseSourceId, incrementalSourceId],
      sourceFingerprints: ['2'.repeat(64), '4'.repeat(64)],
      sourceDisplay: [
        { displayName: '上册.txt', mediaType: 'text/plain', size: 800 },
        { displayName: '下册.txt', mediaType: 'text/plain', size: 1200 },
      ],
      locale: 'zh-CN',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      chapters: combined,
    })
    expect(incPrepared.newChapterNumbers).toEqual([5, 6, 7, 8, 9, 10])

    const incStart = ImportRunRepository.startOrResume('inc-run-5-10', 'owner-inc')
    const persisted = ImportRunRepository.listChapterBatch('inc-run-5-10', { afterChapterNumber: 0, limit: 20 })
    expect(persisted.map(c => c.number)).toEqual([5, 6, 7, 8, 9, 10])

    for (const slice of [persisted.slice(0, 3), persisted.slice(3, 6)]) {
      const batchId = createImportRunChapterBatchCheckpointId(slice)
      ImportRunRepository.prepareEffectReceipt({
        runId: 'inc-run-5-10',
        stage: 'blueprints',
        batchId,
        effectKey: `blueprints:${batchId}`,
        kind: 'chapter-blueprint-range',
        payload: {
          mode: 'replace-range',
          operationId: `import-blueprints-inc-run-5-10-${slice[0]!.number}-${slice.at(-1)!.number}`,
          startChapter: slice[0]!.number,
          endChapter: slice.at(-1)!.number,
          blueprints: slice.map(item => buildBlueprint(item.number)),
        },
      }, incStart.execution)
      ImportRunRepository.commitEffectReceipt('inc-run-5-10', 'blueprints', batchId, incStart.execution)
    }

    expect(ImportRunRepository.get('inc-run-5-10')).toMatchObject({
      progressCompleted: 6,
      progressTotal: 6,
    })
    const advanced = ImportRunRepository.advanceStage('inc-run-5-10', 'blueprints', 'refresh', incStart.execution)
    expect(advanced.stage).toBe('refresh')
  })
})
