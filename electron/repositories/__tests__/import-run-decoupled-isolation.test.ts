import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeProjectDatabase, getProjectDb } from '../../database'
import { LATEST_SCHEMA_VERSION } from '../../migrations/registry'
import { openCanonicalProjectFixture } from '../../../test/helpers/canonical-project-fixture'
import { ImportRunRepository } from '../import-run-repository'
import { ProjectCoreRepository } from '../project-core-repository'
import { BlueprintRepository } from '../blueprint-repository'
import { extractDocxDocumentXmlText, extractDocxText } from '../../services/docx-extraction-service'
import {
  createImportRunChapterBatchCheckpointId,
  importStagesFor,
  type ImportRunPrepareRequest,
} from '../../../src/shared/import-run'

let root = ''

function chapter(number: number, content = `chapter-body-${number}`) {
  return {
    number,
    title: `第${number}章 正文`,
    content,
    contentFingerprint: createHash('sha256').update(content).digest('hex'),
    contentSize: Buffer.byteLength(content, 'utf8'),
  }
}

function makeRequest(
  chapters = [chapter(1), chapter(2)],
  overrides: Partial<ImportRunPrepareRequest> = {},
): ImportRunPrepareRequest {
  return {
    runId: 'decoupled-run-1',
    purpose: 'reference',
    sourceFingerprint: 'a'.repeat(64),
    sourceDisplay: [{ displayName: 'reference.txt', mediaType: 'text/plain', size: 120 }],
    locale: 'zh-CN',
    chapters,
    ...overrides,
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-import-decoupled-'))
  openCanonicalProjectFixture(root)
  ProjectCoreRepository.init('测试作品', 'zh-CN')
})

afterEach(() => {
  closeProjectDatabase()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('decoupled import intents & reference isolation (zero migration)', () => {
  it('keeps LATEST_SCHEMA_VERSION at 15', () => {
    expect(LATEST_SCHEMA_VERSION).toBe(15)
  })

  it('isolates reference-decompose receipts with zero writes to project_core, characters, proposals, or blueprints', () => {
    ProjectCoreRepository.update({
      genre: '都市',
      writingStyle: '作者原有文风',
      worldSetting: '',
      coreOutline: '',
    })

    const chapters = [chapter(1), chapter(2)]
    const prepared = ImportRunRepository.prepare(makeRequest(chapters, {
      runId: 'isolated-ref-1',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: false,
    }))
    expect(prepared.classification).toBe('new')
    expect(prepared.run?.referenceIsolated).toBe(true)
    expect(prepared.run?.skipKnowledge).toBe(true)
    expect(prepared.run?.stage).toBe('style')
    expect(importStagesFor(prepared.run!)).toEqual(['style', 'blueprints', 'global', 'refresh', 'completed'])

    const started = ImportRunRepository.startOrResume('isolated-ref-1', 'owner-1')
    const execution = started.execution

    ImportRunRepository.prepareEffectReceipt({
      runId: 'isolated-ref-1',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '参考书冷峻短句风格' },
    }, execution)
    const styleCommit = ImportRunRepository.commitEffectReceipt('isolated-ref-1', 'style', 'done', execution)
    expect(styleCommit.receipt.effectReceipt).toEqual({
      mode: 'reference-isolated',
      writingStyle: '参考书冷峻短句风格',
    })
    ImportRunRepository.advanceStage('isolated-ref-1', 'style', 'blueprints', execution)

    const bpBatchId = createImportRunChapterBatchCheckpointId(chapters)
    ImportRunRepository.prepareEffectReceipt({
      runId: 'isolated-ref-1',
      stage: 'blueprints',
      batchId: bpBatchId,
      effectKey: `blueprints:${bpBatchId}`,
      kind: 'chapter-blueprint-range',
      payload: {
        mode: 'replace-range',
        operationId: `import-blueprints-isolated-ref-1-1-2`,
        startChapter: 1,
        endChapter: 2,
        blueprints: [
          { chapterNumber: 1, title: '参考第一章', summary: '概览1', keyEvents: '参考事件1', characters: ['参考甲'], wordCountTarget: 3000 },
          { chapterNumber: 2, title: '参考第二章', summary: '概览2', keyEvents: '参考事件2', characters: ['参考乙'], wordCountTarget: 3000 },
        ],
      },
    }, execution)
    const bpCommit = ImportRunRepository.commitEffectReceipt('isolated-ref-1', 'blueprints', bpBatchId, execution)
    expect(bpCommit.receipt.effectReceipt).toMatchObject({
      mode: 'reference-isolated',
      startChapter: 1,
      endChapter: 2,
    })
    ImportRunRepository.advanceStage('isolated-ref-1', 'blueprints', 'global', execution)

    ImportRunRepository.prepareEffectReceipt({
      runId: 'isolated-ref-1',
      stage: 'global',
      batchId: 'done',
      effectKey: 'global-facts',
      kind: 'project-global-facts',
      payload: {
        operationId: 'novel-import-global-isolated-ref-1',
        expectedRosterRevision: 0,
        core: {
          genre: '奇幻',
          subGenre: '蒸汽朋克',
          targetAudience: '男频',
          totalChapters: 2,
          wordsPerChapter: 3000,
          plotStructure: 'three_act',
          narrativePov: 'third_limited',
          goldenFinger: '参考金手指',
          globalGuidance: '参考指导',
          coreOutline: '参考大纲',
          worldSetting: '参考世界观',
          protagonistProfile: '参考主角',
          premise: '参考前提',
          worldbuilding: '参考架构世界观',
          synopsis: '参考情节大纲',
        },
        characterEntries: [{ name: '参考角色甲', role: 'protagonist', personality: '沉着' }],
      },
    }, execution)
    const globalCommit = ImportRunRepository.commitEffectReceipt('isolated-ref-1', 'global', 'done', execution)
    expect(globalCommit.receipt.effectReceipt).toMatchObject({
      mode: 'reference-isolated',
      core: expect.objectContaining({ worldSetting: '参考世界观' }),
      characterEntries: [expect.objectContaining({ name: '参考角色甲' })],
    })
    ImportRunRepository.advanceStage('isolated-ref-1', 'global', 'refresh', execution)
    ImportRunRepository.completeBatch('isolated-ref-1', 'refresh', 'done', execution)
    const done = ImportRunRepository.complete('isolated-ref-1', execution)
    expect(done.status).toBe('completed')

    const coreAfter = ProjectCoreRepository.get()!
    expect(coreAfter.genre).toBe('都市')
    expect(coreAfter.writingStyle).toBe('作者原有文风')
    expect(coreAfter.worldSetting).toBe('')
    expect(coreAfter.coreOutline).toBe('')
    expect(BlueprintRepository.getAll()).toHaveLength(0)

    const db = getProjectDb()!
    expect((db.prepare('SELECT COUNT(*) FROM characters').pluck().get() as number)).toBe(0)
    expect((db.prepare('SELECT COUNT(*) FROM character_identity_proposals').pluck().get() as number)).toBe(0)

    const receipts = ImportRunRepository.listEffectReceipts('isolated-ref-1')
    expect(receipts).toHaveLength(3)
    expect(receipts.map(item => item.stage).sort()).toEqual(['blueprints', 'global', 'style'])
  })

  it('runs styleOnly with style -> refresh -> completed and touches writingStyle only', () => {
    ProjectCoreRepository.update({ genre: '悬疑', worldSetting: '', writingStyle: '' })
    const prepared = ImportRunRepository.prepare(makeRequest([chapter(1)], {
      runId: 'style-only-1',
      styleOnly: true,
    }))
    expect(prepared.run?.styleOnly).toBe(true)
    expect(prepared.run?.stage).toBe('style')
    expect(importStagesFor(prepared.run!)).toEqual(['style', 'refresh', 'completed'])

    const started = ImportRunRepository.startOrResume('style-only-1', 'owner-style')
    ImportRunRepository.prepareEffectReceipt({
      runId: 'style-only-1',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '冷硬克制短句' },
    }, started.execution)
    const committed = ImportRunRepository.commitEffectReceipt('style-only-1', 'style', 'done', started.execution)
    expect(committed.receipt.effectReceipt).toEqual({
      mode: 'fill-empty',
      writingStyle: '冷硬克制短句',
      suggestions: [],
    })
    ImportRunRepository.advanceStage('style-only-1', 'style', 'refresh', started.execution)
    ImportRunRepository.completeBatch('style-only-1', 'refresh', 'done', started.execution)
    const completed = ImportRunRepository.complete('style-only-1', started.execution)
    expect(completed.status).toBe('completed')

    const core = ProjectCoreRepository.get()!
    expect(core.writingStyle).toBe('冷硬克制短句')
    expect(core.genre).toBe('悬疑')
    expect(core.worldSetting).toBe('')
  })

  it('rejects preparing a reference run with zero active modules and supports configureOptions only while prepared', () => {
    expect(() => ImportRunRepository.prepare(makeRequest([chapter(1)], {
      runId: 'empty-modules',
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: true,
    }))).toThrow('IMPORT_RUN_NO_MODULES_SELECTED')

    const parsing = ImportRunRepository.beginParsing({
      runId: 'prep-config-1',
      purpose: 'reference',
      sourceFingerprint: 'b'.repeat(64),
      sourceIds: ['11111111-1111-4111-8111-111111111111'],
      sourceFingerprints: ['c'.repeat(64)],
      sourceDisplay: [{ displayName: 'book.txt', mediaType: 'text/plain', size: 42 }],
      locale: 'zh-CN',
      styleOnly: true,
    })
    expect(parsing.styleOnly).toBe(true)
    ImportRunRepository.commitParsedSource('prep-config-1', '11111111-1111-4111-8111-111111111111', [chapter(1)])
    const finalized = ImportRunRepository.finalizeParsing('prep-config-1')
    expect(finalized.run?.stage).toBe('prepared')

    const updated = ImportRunRepository.configureOptions('prep-config-1', {
      styleOnly: false,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: true,
    })
    expect(updated.styleOnly).toBeUndefined()
    expect(updated.referenceIsolated).toBe(true)
    expect(importStagesFor(updated)).toEqual(['style', 'global', 'refresh', 'completed'])

    const started = ImportRunRepository.startOrResume('prep-config-1', 'owner-prep')
    expect(started.run.stage).toBe('style')
    expect(() => ImportRunRepository.configureOptions('prep-config-1', { styleOnly: true }))
      .toThrow('IMPORT_RUN_OPTIONS_LOCKED')
  })

  it('extracts plain text paragraphs from DOCX XML and rejects invalid DOCX buffers', async () => {
    const xml = '<w:document><w:body><w:p><w:r><w:t>第一段 &amp; 试读</w:t></w:r></w:p><w:p><w:r><w:t>第二段</w:t></w:r></w:p></w:body></w:document>'
    expect(extractDocxDocumentXmlText(xml)).toBe('第一段 & 试读\n\n第二段')
    await expect(extractDocxText(Buffer.from('not-a-zip'))).rejects.toThrow('DOCX_INVALID_ARCHIVE')
  })
})
