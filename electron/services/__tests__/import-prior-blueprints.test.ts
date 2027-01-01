import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeProjectDatabase, getProjectDb } from '../../database'
import { openCanonicalProjectFixture as initProjectDatabase } from '../../../test/helpers/canonical-project-fixture'
import { ImportRunRepository } from '../../repositories/import-run-repository'
import { BlueprintRepository, type BlueprintData } from '../../repositories/blueprint-repository'
import { ProjectCoreRepository } from '../../repositories/project-core-repository'
import { FinalizedDraftImportRepository } from '../../repositories/finalized-draft-import-repository'
import { captureImportGenerationContext } from '../import-generation-source'
import { ImportGeneration } from '../import-generation'
import { buildGenerationSourceBinding, compareGenerationSourceBindings } from '../generation-source-binding'
import {
  createImportRunChapterBatchCheckpointId,
  type ImportRunChapterSnapshot,
} from '../../../src/shared/import-run'
import { countDraftUnits } from '../../../src/shared/draft-units'
import { IMPORT_PRIOR_BLUEPRINT_WINDOW } from '../../../src/shared/import-generation'

let root = ''

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function makeChapter(number: number, content: string): ImportRunChapterSnapshot {
  return {
    number,
    title: `第${number}章`,
    content,
    contentFingerprint: sha256(content),
    contentSize: Buffer.byteLength(content, 'utf8'),
  }
}

function makeBlueprint(
  number: number,
  overrides: Partial<BlueprintData> = {},
): BlueprintData {
  return {
    chapterNumber: number,
    title: `第${number}章标题`,
    role: '发展',
    purpose: `第${number}章目标`,
    keyEvents: `第${number}章核心事件`,
    characters: ['林岚'],
    suspenseHook: `第${number}章悬念`,
    endState: `第${number}章结尾状态`,
    userGuidance: '',
    notes: '',
    notesUpdatedAt: '',
    ...overrides,
  }
}

function prepareAuthorRun(runId: string, chapters: readonly ImportRunChapterSnapshot[]) {
  const preview = FinalizedDraftImportRepository.preview(chapters.map(chapter => ({
    chapterNumber: chapter.number,
    title: chapter.title,
    content: chapter.content,
    wordCount: countDraftUnits(chapter.content),
  })))
  ImportRunRepository.prepare({
    runId,
    purpose: 'author-manuscript',
    sourceFingerprint: sha256(`source:${runId}`),
    sourceDisplay: [{ displayName: `${runId}.txt`, mediaType: 'text/plain', size: 256 }],
    locale: 'zh-CN',
    authorityFingerprint: preview.authorityFingerprint,
    expectedManifestFingerprint: preview.manifestFingerprint,
    chapters: [...chapters],
    authorInference: true,
    skipStyle: true,
    skipGlobal: true,
  })
}

function prepareReferenceIsolatedRun(
  runId: string,
  chapters: readonly ImportRunChapterSnapshot[],
  baseRunId?: string,
) {
  ImportRunRepository.prepare({
    runId,
    purpose: 'reference',
    sourceFingerprint: sha256(`source:${runId}`),
    sourceDisplay: [{ displayName: `${runId}.txt`, mediaType: 'text/plain', size: 256 }],
    locale: 'zh-CN',
    chapters: [...chapters],
    referenceIsolated: true,
    skipKnowledge: true,
    skipStyle: true,
    skipGlobal: true,
  })
  if (baseRunId) {
    getProjectDb()!.prepare('UPDATE import_runs SET base_run_id=? WHERE id=?').run(baseRunId, runId)
  }
}

function commitBlueprintRangeReceipt(
  runId: string,
  chapters: readonly ImportRunChapterSnapshot[],
  blueprints: readonly BlueprintData[],
  options: { referenceIsolated?: boolean; execution: ReturnType<typeof ImportRunRepository.startOrResume>['execution'] },
): string {
  const batchId = createImportRunChapterBatchCheckpointId(chapters)
  const startChapter = chapters[0]!.number
  const endChapter = chapters.at(-1)!.number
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
      blueprints: [...blueprints],
    },
  }, options.execution)
  ImportRunRepository.commitEffectReceipt(runId, 'blueprints', batchId, options.execution)
  return batchId
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-prior-bp-'))
  initProjectDatabase(root)
  if (!ProjectCoreRepository.get()) ProjectCoreRepository.init('书童前导蓝图测试')
})

afterEach(() => {
  vi.restoreAllMocks()
  closeProjectDatabase()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('#1651 PR-2 captureImportGenerationContext priorBlueprints', () => {
  it('freezes only the most recent 5 persisted blueprints (< startChapter) for author-manuscript batches and prefers book blueprints over receipts', () => {
    const db = getProjectDb()!
    const chapters = Array.from({ length: 9 }, (_, index) => makeChapter(index + 1, `作者原稿第${index + 1}章正文`))
    prepareAuthorRun('author-window-run', chapters)
    const execution = ImportRunRepository.startOrResume('author-window-run', 'runner-1').execution
    db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run('author-window-run')

    commitBlueprintRangeReceipt(
      'author-window-run',
      chapters.slice(0, 3),
      [1, 2, 3].map(number => makeBlueprint(number, { keyEvents: `回执第${number}章事件` })),
      { execution },
    )
    commitBlueprintRangeReceipt(
      'author-window-run',
      chapters.slice(3, 6),
      [4, 5, 6].map(number => makeBlueprint(number, { keyEvents: `回执第${number}章事件` })),
      { execution },
    )

    BlueprintRepository.upsert(makeBlueprint(3, { keyEvents: '作者在蓝图页手改的第3章权威事件' }))
    BlueprintRepository.upsert(makeBlueprint(7, { keyEvents: '第7章不应出现在前导摘要里' }))
    BlueprintRepository.upsert(makeBlueprint(8, { keyEvents: '第8章不应出现在前导摘要里' }))
    db.prepare('DELETE FROM blueprints WHERE chapter_number=2').run()

    const targetBatchId = createImportRunChapterBatchCheckpointId(chapters.slice(6, 9))
    const context = captureImportGenerationContext(db, {
      runId: 'author-window-run',
      stage: 'blueprints',
      batchId: targetBatchId,
    })

    expect(context.priorBlueprints?.length).toBe(IMPORT_PRIOR_BLUEPRINT_WINDOW)
    expect(context.priorBlueprints?.map(item => item.chapterNumber)).toEqual([2, 3, 4, 5, 6])
    expect(context.priorBlueprints?.find(item => item.chapterNumber === 2)?.keyEvents).toBe('回执第2章事件')
    expect(context.priorBlueprints?.find(item => item.chapterNumber === 3)?.keyEvents).toBe('作者在蓝图页手改的第3章权威事件')
    expect(context.priorBlueprints?.some(item => item.chapterNumber === 1 || item.chapterNumber >= 7)).toBe(false)

    const firstBatchId = createImportRunChapterBatchCheckpointId(chapters.slice(0, 3))
    const firstBatchContext = captureImportGenerationContext(db, {
      runId: 'author-window-run',
      stage: 'blueprints',
      batchId: firstBatchId,
    })
    expect(firstBatchContext.priorBlueprints).toBeUndefined()
  })

  it('strictly isolates reference-isolated priorBlueprints to import_run_receipts across base_run_id chain and never leaks book blueprints', () => {
    const db = getProjectDb()!
    for (let chapterNumber = 1; chapterNumber <= 10; chapterNumber += 1) {
      BlueprintRepository.upsert(makeBlueprint(chapterNumber, {
        title: `本书隐私第${chapterNumber}章`,
        keyEvents: `绝不能泄露给参考书的本书第${chapterNumber}章剧情`,
        purpose: `本书目的${chapterNumber}`,
        endState: `本书结尾${chapterNumber}`,
      }))
    }

    const parentChapters = Array.from({ length: 4 }, (_, index) => makeChapter(index + 1, `参考书第${index + 1}章正文`))
    prepareReferenceIsolatedRun('ref-parent', parentChapters)
    const parentExec = ImportRunRepository.startOrResume('ref-parent', 'runner-parent').execution
    commitBlueprintRangeReceipt(
      'ref-parent',
      parentChapters.slice(0, 3),
      [1, 2, 3].map(number => makeBlueprint(number, {
        title: `参考书旧第${number}章`,
        keyEvents: `参考书旧回执第${number}章事件`,
        purpose: `参考书目的${number}`,
        endState: `参考书结尾${number}`,
      })),
      { referenceIsolated: true, execution: parentExec },
    )
    commitBlueprintRangeReceipt(
      'ref-parent',
      parentChapters.slice(3, 4),
      [makeBlueprint(4, {
        title: '参考书旧第4章',
        keyEvents: '参考书旧回执第4章事件',
        purpose: '参考书旧目的4',
        endState: '参考书旧结尾4',
      })],
      { referenceIsolated: true, execution: parentExec },
    )
    db.prepare("UPDATE import_runs SET status='completed',stage='completed' WHERE id='ref-parent'").run()

    const childRawChapters = [
      makeChapter(1, '参考书第5章正文'),
      makeChapter(2, '参考书第6章正文'),
      makeChapter(3, '参考书第7章正文'),
    ]
    prepareReferenceIsolatedRun('ref-child', childRawChapters)
    const childChapters: ImportRunChapterSnapshot[] = (
      db.prepare(
        'SELECT chapter_number, title, content_snapshot, content_fingerprint, content_size FROM import_run_chapters WHERE run_id=? ORDER BY chapter_number',
      ).all('ref-child') as Array<{
        chapter_number: number
        title: string
        content_snapshot: string
        content_fingerprint: string
        content_size: number
      }>
    ).map(row => ({
      number: row.chapter_number,
      title: row.title,
      content: row.content_snapshot,
      contentFingerprint: row.content_fingerprint,
      contentSize: row.content_size,
    }))
    expect(childChapters.map(chapter => chapter.number)).toEqual([5, 6, 7])
    const childExec = ImportRunRepository.startOrResume('ref-child', 'runner-child').execution
    commitBlueprintRangeReceipt(
      'ref-child',
      childChapters.slice(0, 1),
      [makeBlueprint(5, {
        title: '参考书新第5章',
        keyEvents: '参考书新回执第5章事件',
        purpose: '参考书新目的5',
        endState: '参考书新结尾5',
      })],
      { referenceIsolated: true, execution: childExec },
    )
    db.prepare(`
      INSERT INTO import_run_receipts(
        run_id, stage, batch_id, effect_namespace, effect_key, kind,
        payload_hash, payload_json, state, effect_receipt_json, schema_version, created_at, updated_at
      ) VALUES(
        'ref-child', 'blueprints', 'chapters:4-4:override4', 'import-run:ref-child', 'blueprints:override4', 'chapter-blueprint-range',
        ?, '{}', 'committed', ?, 1, datetime('now'), datetime('now')
      )
    `).run(
      sha256('override4'),
      JSON.stringify({
        mode: 'reference-isolated',
        blueprints: [makeBlueprint(4, {
          title: '参考书新第4章',
          keyEvents: '参考书新回执第4章事件',
          purpose: '参考书新目的4',
          endState: '参考书新结尾4',
        })],
      }),
    )
    db.prepare("UPDATE import_runs SET base_run_id='ref-parent' WHERE id='ref-child'").run()

    const batchId = createImportRunChapterBatchCheckpointId(childChapters.slice(1, 3))
    const context = captureImportGenerationContext(db, {
      runId: 'ref-child',
      stage: 'blueprints',
      batchId,
    })

    expect(context.referenceIsolated).toBe(true)
    expect(context.priorBlueprints?.map(item => item.chapterNumber)).toEqual([1, 2, 3, 4, 5])
    expect(context.priorBlueprints?.find(item => item.chapterNumber === 4)?.keyEvents).toBe('参考书新回执第4章事件')
    expect(context.priorBlueprints?.find(item => item.chapterNumber === 5)?.keyEvents).toBe('参考书新回执第5章事件')
    expect(JSON.stringify(context.priorBlueprints)).not.toContain('绝不能泄露给参考书的本书')
    expect(JSON.stringify(context.priorBlueprints)).not.toContain('本书隐私')
  })

  it('includes newly committed split-batch chapter 4 when capturing follow-up sub-slot [5, 6]', () => {
    const db = getProjectDb()!
    const chapters = Array.from({ length: 6 }, (_, index) => makeChapter(index + 1, `拆批参考书第${index + 1}章正文`))
    prepareReferenceIsolatedRun('ref-split', chapters)
    const execution = ImportRunRepository.startOrResume('ref-split', 'runner-split').execution

    commitBlueprintRangeReceipt(
      'ref-split',
      chapters.slice(0, 3),
      [1, 2, 3].map(number => makeBlueprint(number, { keyEvents: `首批第${number}章事件` })),
      { referenceIsolated: true, execution },
    )

    const slot4 = createImportRunChapterBatchCheckpointId(chapters.slice(3, 4))
    const ctx4 = captureImportGenerationContext(db, { runId: 'ref-split', stage: 'blueprints', batchId: slot4 })
    expect(ctx4.priorBlueprints?.map(item => item.chapterNumber)).toEqual([1, 2, 3])

    commitBlueprintRangeReceipt(
      'ref-split',
      chapters.slice(3, 4),
      [makeBlueprint(4, { keyEvents: '拆批单章第4章刚落库事件' })],
      { referenceIsolated: true, execution },
    )

    const slot56 = createImportRunChapterBatchCheckpointId(chapters.slice(4, 6))
    const ctx56 = captureImportGenerationContext(db, { runId: 'ref-split', stage: 'blueprints', batchId: slot56 })
    expect(ctx56.priorBlueprints?.map(item => item.chapterNumber)).toEqual([1, 2, 3, 4])
    expect(ctx56.priorBlueprints?.at(-1)?.keyEvents).toBe('拆批单章第4章刚落库事件')
  })

  it('deterministically clips overlong summary fields without splitting surrogate pairs, filters blank items, keeps replay hashes stable, and enforces the 8 MiB context cap', () => {
    const db = getProjectDb()!
    const chapters = Array.from({ length: 5 }, (_, index) => makeChapter(index + 1, `测试正文第${index + 1}章`))
    prepareReferenceIsolatedRun('ref-clip', chapters)
    const execution = ImportRunRepository.startOrResume('ref-clip', 'runner-clip').execution

    const longEmoji = '🔥'.repeat(500)
    const longTitle = `  超长\n标题  ${'甲'.repeat(200)}`
    commitBlueprintRangeReceipt(
      'ref-clip',
      chapters.slice(0, 3),
      [
        makeBlueprint(1, { title: '空摘要章', keyEvents: '   ', purpose: '', endState: '' }),
        makeBlueprint(2, { title: longTitle, keyEvents: `前半\n\t${longEmoji}`, purpose: '目'.repeat(500), endState: '结'.repeat(500) }),
        makeBlueprint(3, { title: '仅目标章', keyEvents: '  ', purpose: '仅保留目的摘要', endState: '' }),
      ],
      { referenceIsolated: true, execution },
    )

    const slot45 = {
      runId: 'ref-clip',
      stage: 'blueprints' as const,
      batchId: createImportRunChapterBatchCheckpointId(chapters.slice(3, 5)),
    }
    const first = captureImportGenerationContext(db, slot45)
    const second = captureImportGenerationContext(db, slot45)
    expect(second).toEqual(first)

    expect(first.priorBlueprints?.map(item => item.chapterNumber)).toEqual([2, 3])
    const ch2 = first.priorBlueprints![0]!
    expect(Array.from(ch2.title).length).toBe(121)
    expect(ch2.title.endsWith('…')).toBe(true)
    expect(ch2.title).not.toContain('\n')
    expect(Array.from(ch2.keyEvents).length).toBe(401)
    expect(ch2.keyEvents.endsWith('…')).toBe(true)
    expect(ch2.keyEvents).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u)
    expect(Array.from(ch2.purpose ?? '').length).toBe(401)
    expect(Array.from(ch2.endState ?? '').length).toBe(401)
    expect(first.priorBlueprints![1]).toEqual({
      chapterNumber: 3,
      title: '仅目标章',
      keyEvents: '',
      purpose: '仅保留目的摘要',
    })

    const deps = {
      db,
      projectStorageRoot: root,
      globalDataRoot: root,
      readBuiltinPrompt: () => JSON.stringify({
        key: 'infer_single_chapter_blueprint',
        writingLanguage: 'zh-CN',
        name: '单章蓝图',
        description: '',
        variables: {},
        content: '{{novel_config_summary}}\n{{chapter_content}}',
        systemRole: '结构分析师',
      }),
    }
    const bindingInput = {
      projectId: 'proj-prior-hash',
      epoch: 'epoch-1',
      operation: 'import-blueprints',
      selectedDraftIds: [],
      selectedFinalizedDraftIds: [],
      promptKeys: ['infer_single_chapter_blueprint'],
      skillStages: [],
      importSlot: slot45,
      modelReceipt: {
        modelId: 'm-1',
        provider: 'openai' as const,
        protocol: 'openai' as const,
        modelName: 'gpt-test',
        modelRevision: 'rev-1',
        endpointFingerprint: 'ep-1',
        capabilityEvidence: {
          subjectFingerprint: 'subj-fp-1',
          contextWindowTokens: 32768,
          maxOutputTokens: 8192,
          reasoning: false,
          structuredOutput: true,
          usage: true,
          source: {
            contextWindowTokens: 'unknown' as const,
            maxOutputTokens: 'user-operational-cap' as const,
            featureFlags: 'unknown' as const,
          },
        },
      },
      policy: { maxAttempts: 4 },
      outputContract: 'structured-data',
    }
    const boundA = buildGenerationSourceBinding(deps, bindingInput)
    const boundB = buildGenerationSourceBinding(deps, { ...bindingInput, epoch: 'epoch-2' })
    expect(compareGenerationSourceBindings(boundA.binding, boundB.binding)).toBe(true)

    const globalCtx = captureImportGenerationContext(db, { runId: 'ref-clip', stage: 'global', batchId: 'done' })
    expect(globalCtx.priorBlueprints).toBeUndefined()
    const styleCtx = captureImportGenerationContext(db, { runId: 'ref-clip', stage: 'style', batchId: 'done' })
    expect(styleCtx.priorBlueprints).toBeUndefined()
  })

  it('counts priorBlueprints toward the 8 MiB import context size limit', () => {
    const db = getProjectDb()!
    const nearLimitPayload = 'a'.repeat(8 * 1024 * 1024 - 1500)
    const limitChapters = [
      makeChapter(1, '前章正文'),
      makeChapter(2, nearLimitPayload),
    ]
    prepareReferenceIsolatedRun('ref-limit', limitChapters)
    const limitExec = ImportRunRepository.startOrResume('ref-limit', 'runner-limit').execution
    const ch2Slot = {
      runId: 'ref-limit',
      stage: 'blueprints' as const,
      batchId: createImportRunChapterBatchCheckpointId([limitChapters[1]!]),
    }
    expect(captureImportGenerationContext(db, ch2Slot).priorBlueprints).toBeUndefined()
    commitBlueprintRangeReceipt(
      'ref-limit',
      [limitChapters[0]!],
      [makeBlueprint(1, { keyEvents: '测'.repeat(400), purpose: '目'.repeat(400), endState: '结'.repeat(400) })],
      { referenceIsolated: true, execution: limitExec },
    )
    expect(() => captureImportGenerationContext(db, ch2Slot)).toThrow('GENERATION_IMPORT_CONTEXT_LIMIT')
  })

  it('uses bounded SQL and skips import_run_receipts when author blueprints already cover the contiguous 5-chapter window', () => {
    const db = getProjectDb()!
    const chapters = Array.from({ length: 10 }, (_, index) => makeChapter(index + 1, `长篇原稿第${index + 1}章正文`))
    prepareAuthorRun('author-bounded-run', chapters)
    const execution = ImportRunRepository.startOrResume('author-bounded-run', 'runner-bounded').execution
    db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run('author-bounded-run')

    commitBlueprintRangeReceipt(
      'author-bounded-run',
      chapters.slice(0, 3),
      [1, 2, 3].map(number => makeBlueprint(number, { keyEvents: `回执第${number}章事件` })),
      { execution },
    )
    commitBlueprintRangeReceipt(
      'author-bounded-run',
      chapters.slice(3, 6),
      [4, 5, 6].map(number => makeBlueprint(number, { keyEvents: `回执第${number}章事件` })),
      { execution },
    )

    const getAllSpy = vi.spyOn(BlueprintRepository, 'getAll')
    const prepareSpy = vi.spyOn(db, 'prepare')
    const targetBatchId = createImportRunChapterBatchCheckpointId(chapters.slice(6, 9))
    const context = captureImportGenerationContext(db, {
      runId: 'author-bounded-run',
      stage: 'blueprints',
      batchId: targetBatchId,
    })

    expect(context.priorBlueprints?.map(item => item.chapterNumber)).toEqual([2, 3, 4, 5, 6])
    expect(getAllSpy).not.toHaveBeenCalled()
    const sqlStatements = prepareSpy.mock.calls.map(([sql]) => String(sql))
    expect(sqlStatements.some(sql => sql.includes('FROM blueprints WHERE chapter_number < ? ORDER BY chapter_number DESC'))).toBe(true)
    expect(sqlStatements.some(sql => sql.includes('FROM import_run_receipts'))).toBe(false)
  })

  it('applies summary eligibility before the 5-chapter limit and preserves edited book precedence when chapter 6 has blank summary fields', () => {
    const db = getProjectDb()!
    const chapters = Array.from({ length: 8 }, (_, index) => makeChapter(index + 1, `空摘要测试第${index + 1}章正文`))
    prepareAuthorRun('author-blank-ch6', chapters)
    const execution = ImportRunRepository.startOrResume('author-blank-ch6', 'runner-blank').execution
    db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run('author-blank-ch6')

    commitBlueprintRangeReceipt(
      'author-blank-ch6',
      chapters.slice(0, 3),
      [1, 2, 3].map(number => makeBlueprint(number, { keyEvents: `旧回执第${number}章事件` })),
      { execution },
    )
    commitBlueprintRangeReceipt(
      'author-blank-ch6',
      chapters.slice(3, 6),
      [4, 5, 6].map(number => makeBlueprint(number, { keyEvents: `旧回执第${number}章事件` })),
      { execution },
    )
    for (const number of [1, 2, 3, 4, 5]) {
      db.prepare('UPDATE blueprints SET key_events=? WHERE chapter_number=?').run(`本书编辑第${number}章事件`, number)
    }
    db.prepare("UPDATE blueprints SET key_events='', purpose='', end_state='' WHERE chapter_number=6").run()

    const prepareSpy = vi.spyOn(db, 'prepare')
    const context = captureImportGenerationContext(db, {
      runId: 'author-blank-ch6',
      stage: 'blueprints',
      batchId: createImportRunChapterBatchCheckpointId(chapters.slice(6, 8)),
    })

    expect(context.priorBlueprints?.map(item => item.chapterNumber)).toEqual([1, 2, 3, 4, 5])
    expect(context.priorBlueprints?.map(item => item.keyEvents)).toEqual([
      '本书编辑第1章事件',
      '本书编辑第2章事件',
      '本书编辑第3章事件',
      '本书编辑第4章事件',
      '本书编辑第5章事件',
    ])
    const sqlStatements = prepareSpy.mock.calls.map(([sql]) => String(sql))
    expect(sqlStatements.some(sql => sql.includes('FROM import_run_receipts'))).toBe(false)

    db.prepare('DELETE FROM blueprints WHERE chapter_number = 5').run()
    const withGap = captureImportGenerationContext(db, {
      runId: 'author-blank-ch6',
      stage: 'blueprints',
      batchId: createImportRunChapterBatchCheckpointId(chapters.slice(6, 8)),
    })
    expect(withGap.priorBlueprints?.map(item => item.chapterNumber)).toEqual([1, 2, 3, 4, 5])
    expect(withGap.priorBlueprints?.map(item => item.keyEvents)).toEqual([
      '本书编辑第1章事件',
      '本书编辑第2章事件',
      '本书编辑第3章事件',
      '本书编辑第4章事件',
      '旧回执第5章事件',
    ])
  })

  it('exposes persisted modelContextWindowTokens from frozen modelReceipt when reading import generation context', () => {
    const db = getProjectDb()!
    const chapters = [makeChapter(1, '第一章正文'), makeChapter(2, '第二章正文')]
    prepareReferenceIsolatedRun('ref-window', chapters)
    const slot = {
      runId: 'ref-window',
      stage: 'blueprints' as const,
      batchId: createImportRunChapterBatchCheckpointId(chapters),
    }
    const deps = {
      db,
      projectStorageRoot: root,
      globalDataRoot: root,
      readBuiltinPrompt: () => JSON.stringify({
        key: 'infer_single_chapter_blueprint',
        writingLanguage: 'zh-CN',
        name: '单章蓝图',
        description: '',
        variables: {},
        content: '{{novel_config_summary}}\n{{chapter_content}}',
        systemRole: '结构分析师',
      }),
    }
    const built = buildGenerationSourceBinding(deps, {
      projectId: 'proj-window',
      epoch: 'epoch-1',
      operation: 'import-blueprints',
      selectedDraftIds: [],
      selectedFinalizedDraftIds: [],
      promptKeys: ['infer_single_chapter_blueprint'],
      skillStages: [],
      importSlot: slot,
      modelReceipt: {
        modelId: 'deleted-128k',
        provider: 'openai',
        protocol: 'openai',
        modelName: 'gpt-128k',
        modelRevision: 'rev-128k',
        endpointFingerprint: 'ep-128k',
        capabilityEvidence: {
          subjectFingerprint: 'subj-128k',
          contextWindowTokens: 131_072,
          maxOutputTokens: 8192,
          reasoning: false,
          structuredOutput: true,
          usage: true,
          source: {
            contextWindowTokens: 'user-operational-cap',
            maxOutputTokens: 'user-operational-cap',
            featureFlags: 'unknown',
          },
        },
      },
      policy: { maxAttempts: 4 },
      outputContract: 'structured-data',
    })
    const coordinator = new ImportGeneration(db, {} as never, 'proj-window')
    const frozen = coordinator.context({
      runId: 'run-window',
      rootActionId: 'root-window',
      binding: built.binding,
      status: 'completed',
      createdAtMs: 1,
      updatedAtMs: 1,
    } as never)
    expect(frozen.modelContextWindowTokens).toBe(131_072)
    expect((built.binding.sourceManifest.importContext as { modelContextWindowTokens?: number }).modelContextWindowTokens).toBeUndefined()
  })

  it('backfills a missing adjacent chapter from receipts when author blueprints hold chapters 1-5 but miss chapter 6', () => {
    const db = getProjectDb()!
    const chapters = Array.from({ length: 9 }, (_, index) => makeChapter(index + 1, `补缺原稿第${index + 1}章正文`))
    prepareAuthorRun('author-gap-run', chapters)
    const execution = ImportRunRepository.startOrResume('author-gap-run', 'runner-gap').execution
    db.prepare("UPDATE import_runs SET stage='blueprints' WHERE id=?").run('author-gap-run')

    commitBlueprintRangeReceipt(
      'author-gap-run',
      chapters.slice(0, 3),
      [1, 2, 3].map(number => makeBlueprint(number, { keyEvents: `回执第${number}章事件` })),
      { execution },
    )
    commitBlueprintRangeReceipt(
      'author-gap-run',
      chapters.slice(3, 6),
      [4, 5, 6].map(number => makeBlueprint(number, { keyEvents: `回执第${number}章事件` })),
      { execution },
    )
    db.prepare('DELETE FROM blueprints WHERE chapter_number = 6').run()

    const context = captureImportGenerationContext(db, {
      runId: 'author-gap-run',
      stage: 'blueprints',
      batchId: createImportRunChapterBatchCheckpointId(chapters.slice(6, 9)),
    })

    expect(context.priorBlueprints?.map(item => item.chapterNumber)).toEqual([2, 3, 4, 5, 6])
    expect(context.priorBlueprints?.at(-1)?.keyEvents).toBe('回执第6章事件')
  })

  it('early-stops reference-isolated receipt scanning once the tight 5-chapter window is filled without parsing older receipts', () => {
    const db = getProjectDb()!
    const chapters = Array.from({ length: 15 }, (_, index) => makeChapter(index + 1, `参考书第${index + 1}章正文`))
    prepareReferenceIsolatedRun('ref-early-stop', chapters)
    const execution = ImportRunRepository.startOrResume('ref-early-stop', 'runner-early').execution

    for (let offset = 0; offset < 12; offset += 3) {
      const slice = chapters.slice(offset, offset + 3)
      commitBlueprintRangeReceipt(
        'ref-early-stop',
        slice,
        slice.map(chapter => makeBlueprint(chapter.number, { keyEvents: `参考书第${chapter.number}章事件` })),
        { referenceIsolated: true, execution },
      )
    }

    const parseSpy = vi.spyOn(JSON, 'parse')
    const context = captureImportGenerationContext(db, {
      runId: 'ref-early-stop',
      stage: 'blueprints',
      batchId: createImportRunChapterBatchCheckpointId(chapters.slice(12, 15)),
    })

    expect(context.priorBlueprints?.map(item => item.chapterNumber)).toEqual([8, 9, 10, 11, 12])
    const parsedReceipts = parseSpy.mock.calls.filter(([raw]) => String(raw).includes('reference-isolated'))
    expect(parsedReceipts).toHaveLength(2)
  })
})
