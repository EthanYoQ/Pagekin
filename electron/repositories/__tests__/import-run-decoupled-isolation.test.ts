import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeProjectDatabase, getProjectDb } from '../../database'
import { LATEST_SCHEMA_VERSION } from '../../migrations/registry'
import { openCanonicalProjectFixture } from '../../../test/helpers/canonical-project-fixture'
import {
  ImportRunRepository,
  prepareImportsForBlueprintClearWithinTransaction,
  shouldRetireImportGlobalOnBlueprintClear,
} from '../import-run-repository'
import { ProjectCoreRepository } from '../project-core-repository'
import { BlueprintRepository } from '../blueprint-repository'
import { FinalizedDraftImportRepository } from '../finalized-draft-import-repository'
import { countDraftUnits } from '../../../src/shared/draft-units'
import { selectStyleSampleChaptersReport } from '../../../src/shared/style-sample-selection'
import { captureImportGenerationContext } from '../../services/import-generation-source'
import { extractDocxDocumentXmlText, extractDocxText } from '../../services/docx-extraction-service'
import { extractReferenceModuleOptions } from '../import-run-module-options'
import {
  createImportRunChapterBatchCheckpointId,
  importStagesFor,
  type ImportRunPrepareRequest,
} from '../../../src/shared/import-run'

function buildStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let value = i
    for (let bit = 0; bit < 8; bit++) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1)
    }
    crcTable[i] = value >>> 0
  }
  const crc32 = (buffer: Buffer) => {
    let crc = 0xffffffff
    for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
    return (crc ^ 0xffffffff) >>> 0
  }

  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const crc = crc32(entry.data)
    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0, 6)
    localHeader.writeUInt16LE(0, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(entry.data.length, 18)
    localHeader.writeUInt32LE(entry.data.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)
    localParts.push(localHeader, nameBuf, entry.data)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0, 8)
    centralHeader.writeUInt16LE(0, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(entry.data.length, 20)
    centralHeader.writeUInt32LE(entry.data.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)
    centralParts.push(centralHeader, nameBuf)

    offset += localHeader.length + nameBuf.length + entry.data.length
  }
  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, centralDir, eocd])
}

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
    expect(() => BlueprintRepository.count('isolated-ref-1')).toThrow('IMPORT_RUN_NOT_FOUND')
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

  it('runs styleOnly with style -> refresh -> completed, never auto-writes empty writingStyle, and preserves isolated receipt for archive review', () => {
    ProjectCoreRepository.update({ genre: '悬疑', worldSetting: '', writingStyle: '' })
    const prepared = ImportRunRepository.prepare(makeRequest([chapter(1, '顾沉舟推开木门。顾沉舟低声道。')], {
      runId: 'style-only-1',
      sourceDisplay: [{ displayName: '诡秘参考书.txt', mediaType: 'text/plain', size: 120 }],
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
      mode: 'reference-isolated',
      writingStyle: '冷硬克制短句',
    })
    ImportRunRepository.advanceStage('style-only-1', 'style', 'refresh', started.execution)
    ImportRunRepository.completeBatch('style-only-1', 'refresh', 'done', started.execution)
    const completed = ImportRunRepository.complete('style-only-1', started.execution)
    expect(completed.status).toBe('completed')

    const core = ProjectCoreRepository.get()!
    expect(core.writingStyle).toBe('')
    expect(core.genre).toBe('悬疑')
    expect(core.worldSetting).toBe('')

    const archives = ImportRunRepository.listReferenceArchives()
    expect(archives).toHaveLength(1)
    expect(archives[0]).toMatchObject({
      runId: 'style-only-1',
      sourceTitle: '诡秘参考书',
      styleOnly: true,
      hasStyle: true,
      modules: ['style'],
    })
    const detail = ImportRunRepository.getReferenceArchive('style-only-1')
    expect(detail?.writingStyle).toBe('冷硬克制短句')
    expect(detail?.leakCheckSource.sourceTitle).toBe('诡秘参考书')
    expect(detail?.leakCheckSource.sampleTexts[0]).toContain('顾沉舟')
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

  it('extracts plain text paragraphs from DOCX XML linearly with custom prefixes, self-closing tags, breaks, and rejects invalid DOCX buffers', async () => {
    const xml = '<w:document><w:body><w:p><w:r><w:t>第一段 &amp; 试读</w:t></w:r></w:p><w:p><w:r><w:t>第二段</w:t></w:r></w:p></w:body></w:document>'
    expect(extractDocxDocumentXmlText(xml)).toBe('第一段 & 试读\n\n第二段')

    const selfClosing = '<w:document><w:body><w:p/><w:p><w:r><w:t/></w:r><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>'
    expect(extractDocxDocumentXmlText(selfClosing)).toBe('Hello')

    const customNs = '<ns0:document xmlns:ns0="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><ns0:body><ns0:p><ns0:r><ns0:t>正文</ns0:t><ns0:tab/><ns0:t>第二列</ns0:t><ns0:br/><ns0:t>换行</ns0:t></ns0:r><ns0:del><ns0:delText>删去内容</ns0:delText></ns0:del><ns0:r><ns0:instrText>PAGE</ns0:instrText></ns0:r></ns0:p><p><r><t>默认命名空间</t></r></p></ns0:body></ns0:document>'
    expect(extractDocxDocumentXmlText(customNs)).toBe('正文\t第二列\n换行\n\n默认命名空间')

    const pathological = `${'<w:p><w:r><w:t>'.repeat(15_000)}unclosed`
    expect(pathological.length).toBeGreaterThan(200_000)
    expect(extractDocxDocumentXmlText(pathological)).toBe('')

    const nestedTextBox = '<w:document><w:body><w:p><w:r><w:t>Before</w:t></w:r><w:r><mc:AlternateContent><w:txbxContent><w:p><w:r><w:t>Inside</w:t></w:r></w:p></w:txbxContent></mc:AlternateContent></w:r><w:r><w:t>After</w:t></w:r></w:p></w:body></w:document>'
    expect(extractDocxDocumentXmlText(nestedTextBox)).toBe('Before\n\nInside\n\nAfter')

    const choiceAndFallback = '<w:document><w:body><w:p><w:r><w:t>Lead</w:t></w:r></w:p><w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:txbxContent></wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p><w:p><w:r><w:t>Trail</w:t></w:r></w:p></w:body></w:document>'
    expect(extractDocxDocumentXmlText(choiceAndFallback)).toBe('Lead\n\nHello\n\nTrail')

    const fallbackOnly = '<w:document><w:body><w:p><w:r><mc:AlternateContent><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>FallbackText</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p></w:body></w:document>'
    expect(extractDocxDocumentXmlText(fallbackOnly)).toBe('FallbackText')

    const nestedAlternate = '<w:document><w:body><mc:AlternateContent><mc:Choice Requires="wps"><w:p><w:r><w:t>Outer</w:t></w:r></w:p><mc:AlternateContent><mc:Choice Requires="w14"><w:p><w:r><w:t>Inner</w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>InnerDup</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent></mc:Choice><mc:Fallback><mc:AlternateContent><mc:Choice Requires="w14"><w:p><w:r><w:t>OuterDup</w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>OuterDup2</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent></mc:Fallback></mc:AlternateContent></w:body></w:document>'
    expect(extractDocxDocumentXmlText(nestedAlternate)).toBe('Outer\n\nInner')

    const emptyChoiceWithFallback = '<w:document><w:body><w:p><w:r><w:t>Lead</w:t></w:r></w:p><mc:AlternateContent><mc:Choice Requires="w14"><w:drawing><a:graphic/></w:drawing></mc:Choice><mc:Fallback><w:p><w:r><w:t>Visible</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent><w:p><w:r><w:t>Trail</w:t></w:r></w:p></w:body></w:document>'
    expect(extractDocxDocumentXmlText(emptyChoiceWithFallback)).toBe('Lead\n\nVisible\n\nTrail')

    const selfClosingAndWhitespaceChoice = '<w:document><w:body><mc:AlternateContent><mc:Choice Requires="w15"/><mc:Choice Requires="w14"><w:p><w:r><w:t>   </w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>Recovered</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent></w:body></w:document>'
    expect(extractDocxDocumentXmlText(selfClosingAndWhitespaceChoice)).toBe('Recovered')

    const nestedEmptyChoiceFallback = '<w:document><w:body><mc:AlternateContent><mc:Choice Requires="wps"><mc:AlternateContent><mc:Choice Requires="w14"><w:drawing><a:graphic/></w:drawing></mc:Choice><mc:Fallback><w:p><w:r><w:t>InnerVisible</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent></mc:Choice><mc:Fallback><w:p><w:r><w:t>OuterDup</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent></w:body></w:document>'
    expect(extractDocxDocumentXmlText(nestedEmptyChoiceFallback)).toBe('InnerVisible')

    await expect(extractDocxText(Buffer.from('not-a-zip'))).rejects.toThrow('DOCX_INVALID_ARCHIVE')
  })

  it('scopes reference deduplication by completed module coverage and isolation mode', () => {
    const sourceId = '22222222-2222-4222-8222-222222222222'
    const sourceFp = 'd'.repeat(64)
    const chapters = [chapter(1), chapter(2)]

    const styleOnlyRun = ImportRunRepository.prepare(makeRequest(chapters, {
      runId: 'dedup-style-only',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      styleOnly: true,
    }))
    expect(styleOnlyRun.classification).toBe('new')
    const exec1 = ImportRunRepository.startOrResume('dedup-style-only', 'owner-1').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'dedup-style-only',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '简短凌厉' },
    }, exec1)
    ImportRunRepository.commitEffectReceipt('dedup-style-only', 'style', 'done', exec1)
    ImportRunRepository.advanceStage('dedup-style-only', 'style', 'refresh', exec1)
    ImportRunRepository.completeBatch('dedup-style-only', 'refresh', 'done', exec1)
    ImportRunRepository.complete('dedup-style-only', exec1)

    const repeatedStyleOnly = ImportRunRepository.prepare(makeRequest(chapters, {
      runId: 'dedup-style-only-again',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      styleOnly: true,
    }))
    expect(repeatedStyleOnly.classification).toBe('exact-duplicate')

    const isolatedFollowup = ImportRunRepository.prepare(makeRequest(chapters, {
      runId: 'dedup-isolated-followup',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      referenceIsolated: true,
      skipKnowledge: false,
      skipStyle: true,
      skipGlobal: false,
      skipBlueprints: false,
    }))
    expect(isolatedFollowup.classification).toBe('new')
    expect(isolatedFollowup.newChapterNumbers).toEqual([1, 2])
    expect(isolatedFollowup.run?.referenceIsolated).toBe(true)
  })

  it('validates configureOptions strictly, reconciles parsing options, preserves isolated archive on restart, and isolates blueprint clear', () => {
    const sourceId = '33333333-3333-4333-8333-333333333333'
    const sourceFp = 'e'.repeat(64)
    const chapters = [chapter(1), chapter(2)]

    ImportRunRepository.beginParsing({
      runId: 'reconfig-parse-1',
      purpose: 'reference',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      sourceDisplay: [{ displayName: 'book.txt', mediaType: 'text/plain', size: 100 }],
      locale: 'zh-CN',
      styleOnly: true,
    })
    const reconfiguredParsing = ImportRunRepository.beginParsing({
      runId: 'reconfig-parse-1',
      purpose: 'reference',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      sourceDisplay: [{ displayName: 'book.txt', mediaType: 'text/plain', size: 100 }],
      locale: 'zh-CN',
      styleOnly: false,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: false,
    })
    expect(reconfiguredParsing.referenceIsolated).toBe(true)
    expect(reconfiguredParsing.styleOnly).toBeUndefined()

    ImportRunRepository.commitParsedSource('reconfig-parse-1', sourceId, chapters)
    ImportRunRepository.finalizeParsing('reconfig-parse-1')

    expect(() => ImportRunRepository.configureOptions('reconfig-parse-1', {})).toThrow('IMPORT_RUN_OPTIONS_INVALID')
    expect(() => ImportRunRepository.configureOptions('reconfig-parse-1', { skipKnowledge: true })).toThrow('IMPORT_RUN_OPTIONS_INVALID')
    expect(() => ImportRunRepository.configureOptions('reconfig-parse-1', { styleOnly: true, referenceIsolated: true })).toThrow('IMPORT_RUN_OPTIONS_INVALID')
    expect(() => ImportRunRepository.configureOptions('reconfig-parse-1', {
      styleOnly: false,
      referenceIsolated: false,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    })).toThrow('IMPORT_RUN_OPTIONS_INVALID')

    const noopUpdated = ImportRunRepository.configureOptions('reconfig-parse-1', {
      styleOnly: false,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: false,
    })
    expect(noopUpdated.referenceIsolated).toBe(true)

    const exec = ImportRunRepository.startOrResume('reconfig-parse-1', 'owner-r').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'reconfig-parse-1',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '隔离参考文风' },
    }, exec)
    ImportRunRepository.commitEffectReceipt('reconfig-parse-1', 'style', 'done', exec)
    ImportRunRepository.advanceStage('reconfig-parse-1', 'style', 'blueprints', exec)

    const bpBatchId = createImportRunChapterBatchCheckpointId(chapters)
    ImportRunRepository.prepareEffectReceipt({
      runId: 'reconfig-parse-1',
      stage: 'blueprints',
      batchId: bpBatchId,
      effectKey: `blueprints:${bpBatchId}`,
      kind: 'chapter-blueprint-range',
      payload: {
        mode: 'replace-range',
        operationId: 'import-blueprints-reconfig-parse-1-1-2',
        startChapter: 1,
        endChapter: 2,
        blueprints: [
          { chapterNumber: 1, title: '一', summary: 's1', keyEvents: 'e1', characters: [], wordCountTarget: 3000 },
          { chapterNumber: 2, title: '二', summary: 's2', keyEvents: 'e2', characters: [], wordCountTarget: 3000 },
        ],
      },
    }, exec)

    ImportRunRepository.fail('reconfig-parse-1', 'blueprints', { code: 'NETWORK_ERROR' }, exec)

    prepareImportsForBlueprintClearWithinTransaction()
    expect(ImportRunRepository.getEffectReceipt('reconfig-parse-1', 'blueprints', bpBatchId)?.state).toBe('prepared')
    expect(shouldRetireImportGlobalOnBlueprintClear({ runId: 'reconfig-parse-1', batchId: 'done' })).toBe(false)

    const restarted = ImportRunRepository.restart('reconfig-parse-1', 'reconfig-parse-restarted')
    expect(restarted.referenceIsolated).toBe(true)
    const carriedReceipts = ImportRunRepository.listEffectReceipts('reconfig-parse-restarted')
    expect(carriedReceipts).toHaveLength(1)
    expect(carriedReceipts[0]?.stage).toBe('style')
    expect(carriedReceipts[0]?.effectReceipt).toEqual({
      mode: 'reference-isolated',
      writingStyle: '隔离参考文风',
    })
  })

  it('freezes quantileChapters for all reference global runs and isolates blueprint core context', () => {
    ProjectCoreRepository.update({
      genre: '作者都市秘境',
      worldSetting: '作者私密世界观',
      protagonistProfile: '作者主角林深',
    })
    const longChapters = Array.from({ length: 12 }, (_, idx) => chapter(idx + 1, `第${idx + 1}章_${'夜雨敲窗声不断。'.repeat(180)}`))
    ImportRunRepository.prepare(makeRequest(longChapters, {
      runId: 'ctx-isolated-1',
      sourceFingerprint: 'f'.repeat(64),
      referenceIsolated: true,
      skipKnowledge: false,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: false,
    }))
    const db = getProjectDb()!
    const globalCtx = captureImportGenerationContext(db, { runId: 'ctx-isolated-1', stage: 'global', batchId: 'done' })
    expect(globalCtx.referenceIsolated).toBe(true)
    expect(globalCtx.quantileChapters).toHaveLength(5)
    expect(globalCtx.core.worldSetting).toBe('')
    expect(globalCtx.core.protagonistProfile).toBe('')

    const batchId = createImportRunChapterBatchCheckpointId(longChapters.slice(0, 2))
    const bpCtx = captureImportGenerationContext(db, { runId: 'ctx-isolated-1', stage: 'blueprints', batchId })
    expect(bpCtx.referenceIsolated).toBe(true)
    expect(bpCtx.core.genre).toBe('')
    expect(bpCtx.core.worldSetting).toBe('')
    expect(bpCtx.core.protagonistProfile).toBe('')
  })

  it('performs atomic conditional core updates via update(patch, db, expected) and handles trailing newlines', () => {
    ProjectCoreRepository.update({ writingStyle: '作者第一版文风\n' })
    expect(() => ProjectCoreRepository.update(
      { writingStyle: '参考书文风' },
      undefined,
      { writingStyle: '旧的过时值' },
    )).toThrow('PROJECT_CORE_CONFLICT')
    expect(ProjectCoreRepository.get()?.writingStyle).toBe('作者第一版文风\n')

    ProjectCoreRepository.update(
      { writingStyle: '参考书文风' },
      undefined,
      { writingStyle: '作者第一版文风' },
    )
    expect(ProjectCoreRepository.get()?.writingStyle).toBe('参考书文风')
  })

  it('restarts at newly enabled earlier stages instead of skipping them while preserving valid carried receipts', () => {
    const sourceId = '44444444-4444-4444-8444-444444444444'
    const sourceFp = '9'.repeat(64)
    const chapters = [chapter(1), chapter(2)]

    ImportRunRepository.prepare(makeRequest(chapters, {
      runId: 'restart-global-only',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: false,
      skipBlueprints: true,
    }))
    const exec1 = ImportRunRepository.startOrResume('restart-global-only', 'owner-g').execution
    ImportRunRepository.fail('restart-global-only', 'global', { code: 'NETWORK_ERROR' }, exec1)

    const restartedWithStyle = ImportRunRepository.restart('restart-global-only', 'restart-added-style', Date.now(), {
      styleOnly: false,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: true,
    })
    expect(restartedWithStyle.stage).toBe('style')

    const exec2 = ImportRunRepository.startOrResume('restart-added-style', 'owner-s').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'restart-added-style',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '已提交的隔离文风' },
    }, exec2)
    ImportRunRepository.commitEffectReceipt('restart-added-style', 'style', 'done', exec2)
    ImportRunRepository.advanceStage('restart-added-style', 'style', 'global', exec2)
    ImportRunRepository.fail('restart-added-style', 'global', { code: 'NETWORK_ERROR' }, exec2)

    const restartedWithBlueprints = ImportRunRepository.restart('restart-added-style', 'restart-added-bp', Date.now(), {
      styleOnly: false,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: false,
    })
    expect(restartedWithBlueprints.stage).toBe('blueprints')
    const carried = ImportRunRepository.listEffectReceipts('restart-added-bp')
    expect(carried).toHaveLength(1)
    expect(carried[0]?.stage).toBe('style')
  })

  it('reclassifies full parsed chapters when prepared options expand or reconcile', () => {
    const sourceA = '55555555-5555-4555-8555-555555555555'
    const sourceB = '66666666-6666-4666-8666-666666666666'
    const fpA = '1'.repeat(64)
    const fpB = '2'.repeat(64)
    const fpAB = '3'.repeat(64)

    ImportRunRepository.prepare(makeRequest([chapter(1, '来自文件A的正文')], {
      runId: 'done-style-a',
      sourceFingerprint: fpA,
      sourceIds: [sourceA],
      sourceFingerprints: [fpA],
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }))
    const execA = ImportRunRepository.startOrResume('done-style-a', 'owner-a').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'done-style-a',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '文件A文风' },
    }, execA)
    ImportRunRepository.commitEffectReceipt('done-style-a', 'style', 'done', execA)
    ImportRunRepository.advanceStage('done-style-a', 'style', 'refresh', execA)
    ImportRunRepository.completeBatch('done-style-a', 'refresh', 'done', execA)
    ImportRunRepository.complete('done-style-a', execA)

    ImportRunRepository.beginParsing({
      runId: 'ab-style-then-bp',
      purpose: 'reference',
      sourceFingerprint: fpAB,
      sourceIds: [sourceA, sourceB],
      sourceFingerprints: [fpA, fpB],
      sourceDisplay: [
        { displayName: 'a.txt', mediaType: 'text/plain', size: 100 },
        { displayName: 'b.txt', mediaType: 'text/plain', size: 100 },
      ],
      locale: 'zh-CN',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    })
    ImportRunRepository.commitParsedSource('ab-style-then-bp', sourceA, [chapter(1, '来自文件A的正文')])
    ImportRunRepository.commitParsedSource('ab-style-then-bp', sourceB, [chapter(1, '来自文件B的正文')])
    const initialPrepared = ImportRunRepository.finalizeParsing('ab-style-then-bp')
    expect(initialPrepared.classification).toBe('new')
    expect(initialPrepared.run?.totalChapters).toBe(1)

    const expanded = ImportRunRepository.configureOptions('ab-style-then-bp', {
      styleOnly: false,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: false,
    })
    expect(expanded.totalChapters).toBe(2)
    expect(ImportRunRepository.listChapterBatch('ab-style-then-bp', { afterChapterNumber: 0, limit: 10 })).toHaveLength(2)

    const narrowedBack = ImportRunRepository.configureOptions('ab-style-then-bp', {
      styleOnly: false,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    })
    expect(narrowedBack.totalChapters).toBe(1)

    ImportRunRepository.beginParsing({
      runId: 'ab-reconcile-bp',
      purpose: 'reference',
      sourceFingerprint: fpAB,
      sourceIds: [sourceA, sourceB],
      sourceFingerprints: [fpA, fpB],
      sourceDisplay: [
        { displayName: 'a.txt', mediaType: 'text/plain', size: 100 },
        { displayName: 'b.txt', mediaType: 'text/plain', size: 100 },
      ],
      locale: 'zh-CN',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: false,
    })
    ImportRunRepository.commitParsedSource('ab-reconcile-bp', sourceA, [chapter(1, '来自文件A的正文')])
    ImportRunRepository.commitParsedSource('ab-reconcile-bp', sourceB, [chapter(1, '来自文件B的正文')])
    const reconciled = ImportRunRepository.finalizeParsing('ab-reconcile-bp')
    expect(reconciled.classification).toBe('resumable')
    expect(reconciled.run?.id).toBe('ab-style-then-bp')
    expect(reconciled.run?.totalChapters).toBe(2)
    expect(reconciled.run?.skipBlueprints).toBeUndefined()
    expect(ImportRunRepository.listChapterBatch('ab-style-then-bp', { afterChapterNumber: 0, limit: 10 })).toHaveLength(2)
  })

  it('reclassifies full source manifest and preserves import_run_source_chapters on restart', () => {
    const sourceA = '77777777-7777-4777-8777-777777777777'
    const sourceB = '88888888-8888-4888-8888-888888888888'
    const fpA = '4'.repeat(64)
    const fpB = '5'.repeat(64)
    const fpAB = '6'.repeat(64)

    ImportRunRepository.prepare(makeRequest([chapter(1, '来自源A的章节')], {
      runId: 'restart-manifest-style-a',
      sourceFingerprint: fpA,
      sourceIds: [sourceA],
      sourceFingerprints: [fpA],
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }))
    const execA = ImportRunRepository.startOrResume('restart-manifest-style-a', 'owner-a').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'restart-manifest-style-a',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '源A文风' },
    }, execA)
    ImportRunRepository.commitEffectReceipt('restart-manifest-style-a', 'style', 'done', execA)
    ImportRunRepository.advanceStage('restart-manifest-style-a', 'style', 'refresh', execA)
    ImportRunRepository.completeBatch('restart-manifest-style-a', 'refresh', 'done', execA)
    ImportRunRepository.complete('restart-manifest-style-a', execA)

    ImportRunRepository.beginParsing({
      runId: 'restart-manifest-ab',
      purpose: 'reference',
      sourceFingerprint: fpAB,
      sourceIds: [sourceA, sourceB],
      sourceFingerprints: [fpA, fpB],
      sourceDisplay: [
        { displayName: 'a.txt', mediaType: 'text/plain', size: 100 },
        { displayName: 'b.txt', mediaType: 'text/plain', size: 100 },
      ],
      locale: 'zh-CN',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    })
    ImportRunRepository.commitParsedSource('restart-manifest-ab', sourceA, [chapter(1, '来自源A的章节')])
    ImportRunRepository.commitParsedSource('restart-manifest-ab', sourceB, [chapter(1, '来自源B的章节')])
    const prepared = ImportRunRepository.finalizeParsing('restart-manifest-ab')
    expect(prepared.classification).toBe('new')
    expect(prepared.run?.totalChapters).toBe(1)

    const exec1 = ImportRunRepository.startOrResume('restart-manifest-ab', 'owner-ab-1').execution
    ImportRunRepository.fail('restart-manifest-ab', 'style', { code: 'NETWORK_ERROR' }, exec1)

    const sameOptionsRestart = ImportRunRepository.restart('restart-manifest-ab', 'restart-manifest-ab-same')
    expect(sameOptionsRestart.totalChapters).toBe(1)
    expect(ImportRunRepository.listChapterBatch('restart-manifest-ab-same', { afterChapterNumber: 0, limit: 10 })).toHaveLength(1)
    const db = getProjectDb()!
    expect(
      (db.prepare('SELECT COUNT(*) FROM import_run_source_chapters WHERE run_id = ?').pluck().get('restart-manifest-ab-same') as number),
    ).toBe(2)

    const exec2 = ImportRunRepository.startOrResume('restart-manifest-ab-same', 'owner-ab-2').execution
    ImportRunRepository.fail('restart-manifest-ab-same', 'style', { code: 'NETWORK_ERROR' }, exec2)

    const expandedRestart = ImportRunRepository.restart('restart-manifest-ab-same', 'restart-manifest-ab-bp', Date.now(), {
      styleOnly: false,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: false,
    })
    expect(expandedRestart.stage).toBe('style')
    expect(expandedRestart.totalChapters).toBe(2)
    expect(ImportRunRepository.listChapterBatch('restart-manifest-ab-bp', { afterChapterNumber: 0, limit: 10 })).toHaveLength(2)
    expect(
      (db.prepare('SELECT COUNT(*) FROM import_run_source_chapters WHERE run_id = ?').pluck().get('restart-manifest-ab-bp') as number),
    ).toBe(2)
  })

  it('enforces strict option validation, blocks isolation downgrades, and does not skip style on styleOnly mode change', () => {
    expect(extractReferenceModuleOptions({ styleOnly: true })).toEqual({ styleOnly: true })
    expect(() => extractReferenceModuleOptions({ styleOnly: 'yes' })).toThrow('IMPORT_RUN_OPTIONS_INVALID')
    expect(() => extractReferenceModuleOptions({ referenceIsolated: 1 })).toThrow('IMPORT_RUN_OPTIONS_INVALID')
    expect(() => extractReferenceModuleOptions({ skipStyle: null })).toThrow('IMPORT_RUN_OPTIONS_INVALID')

    const sourceId = '99999999-9999-4999-8999-999999999999'
    const sourceFp = '7'.repeat(64)
    ImportRunRepository.prepare(makeRequest([chapter(1), chapter(2)], {
      runId: 'iso-guard-run',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: true,
    }))
    const isoExec = ImportRunRepository.startOrResume('iso-guard-run', 'owner-iso').execution
    ImportRunRepository.fail('iso-guard-run', 'style', { code: 'NETWORK_ERROR' }, isoExec)

    expect(() => ImportRunRepository.restart('iso-guard-run', 'iso-downgrade-style-only', Date.now(), {
      styleOnly: true,
    })).toThrow('IMPORT_RUN_OPTIONS_INVALID')
    expect(() => ImportRunRepository.restart('iso-guard-run', 'iso-downgrade-legacy', Date.now(), {
      styleOnly: false,
      referenceIsolated: false,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: true,
    })).toThrow('IMPORT_RUN_OPTIONS_INVALID')

    ImportRunRepository.beginParsing({
      runId: 'parsing-iso-guard',
      purpose: 'reference',
      sourceFingerprint: '8'.repeat(64),
      sourceIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      sourceFingerprints: ['8'.repeat(64)],
      sourceDisplay: [{ displayName: 'iso.txt', mediaType: 'text/plain', size: 100 }],
      locale: 'zh-CN',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    })
    expect(() => ImportRunRepository.beginParsing({
      runId: 'parsing-iso-guard',
      purpose: 'reference',
      sourceFingerprint: '8'.repeat(64),
      sourceIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      sourceFingerprints: ['8'.repeat(64)],
      sourceDisplay: [{ displayName: 'iso.txt', mediaType: 'text/plain', size: 100 }],
      locale: 'zh-CN',
      styleOnly: true,
    })).toThrow('IMPORT_RUN_OPTIONS_INVALID')

    ImportRunRepository.prepare(makeRequest([chapter(1), chapter(2)], {
      runId: 'legacy-to-style-only',
      sourceFingerprint: 'a'.repeat(64),
      sourceIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
      sourceFingerprints: ['a'.repeat(64)],
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: true,
    }), { allowLegacy: true })
    const legacyExec = ImportRunRepository.startOrResume('legacy-to-style-only', 'owner-leg').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'legacy-to-style-only',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '旧模式文风' },
    }, legacyExec)
    ImportRunRepository.commitEffectReceipt('legacy-to-style-only', 'style', 'done', legacyExec)
    ImportRunRepository.advanceStage('legacy-to-style-only', 'style', 'global', legacyExec)
    ImportRunRepository.fail('legacy-to-style-only', 'global', { code: 'NETWORK_ERROR' }, legacyExec)

    const restartedStyleOnly = ImportRunRepository.restart('legacy-to-style-only', 'legacy-now-style-only', Date.now(), {
      styleOnly: true,
    })
    expect(restartedStyleOnly.styleOnly).toBe(true)
    expect(restartedStyleOnly.stage).toBe('style')
  })

  it('rejects oversized DOCX archives upfront even when word/document.xml is the first entry', async () => {
    const docXml = Buffer.from(
      '<w:document><w:body><w:p><w:r><w:t>首条文档正文</w:t></w:r></w:p></w:body></w:document>',
      'utf8',
    )
    const entries = [
      { name: 'word/document.xml', data: docXml },
      ...Array.from({ length: 6 }, (_, index) => ({
        name: `word/extra-${index + 1}.xml`,
        data: Buffer.from('<x/>', 'utf8'),
      })),
    ]
    const archive = buildStoredZip(entries)
    await expect(extractDocxText(archive, { maxEntries: 10 })).resolves.toBe('首条文档正文')
    await expect(extractDocxText(archive, { maxEntries: 5 })).rejects.toThrow('DOCX_EXPANSION_LIMIT')
  })

  it('rejects fresh reference runs without explicit isolation mode while preserving legacy checkpoint resume', () => {
    expect(() => extractReferenceModuleOptions({})).toThrow('IMPORT_RUN_OPTIONS_INVALID')
    expect(() => extractReferenceModuleOptions({ styleOnly: false, referenceIsolated: false }))
      .toThrow('IMPORT_RUN_OPTIONS_INVALID')
    expect(extractReferenceModuleOptions({}, true)).toEqual({})
    expect(extractReferenceModuleOptions({ styleOnly: false, referenceIsolated: false }, true))
      .toEqual({ styleOnly: false, referenceIsolated: false })

    const sourceId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const sourceFp = 'b'.repeat(64)
    expect(() => ImportRunRepository.prepare(makeRequest([chapter(1)], {
      runId: 'prepare-no-mode-empty',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
    }))).toThrow('IMPORT_RUN_OPTIONS_INVALID')
    expect(() => ImportRunRepository.prepare(makeRequest([chapter(1)], {
      runId: 'prepare-no-mode-false',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      styleOnly: false,
      referenceIsolated: false,
    }))).toThrow('IMPORT_RUN_OPTIONS_INVALID')
    expect(() => ImportRunRepository.beginParsing({
      runId: 'fresh-no-mode-empty',
      purpose: 'reference',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      sourceDisplay: [{ displayName: 'book.txt', mediaType: 'text/plain', size: 100 }],
      locale: 'zh-CN',
    })).toThrow('IMPORT_RUN_OPTIONS_INVALID')
    expect(() => ImportRunRepository.beginParsing({
      runId: 'fresh-no-mode-false',
      purpose: 'reference',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      sourceDisplay: [{ displayName: 'book.txt', mediaType: 'text/plain', size: 100 }],
      locale: 'zh-CN',
      styleOnly: false,
      referenceIsolated: false,
    })).toThrow('IMPORT_RUN_OPTIONS_INVALID')

    const db = getProjectDb()!
    db.prepare(`
      INSERT INTO import_runs (
        id, purpose, root_run_id, effect_namespace, source_fingerprint, manifest_fingerprint,
        legacy_source_fingerprint, source_display_json, locale, stage, status,
        total_chapters, total_content_size, manifest_chapter_count, manifest_content_size,
        manifest_word_count, completed_chapters
      ) VALUES (
        'legacy-parsing-run', 'reference', 'legacy-parsing-run', 'import:reference:legacy-parsing-run',
        ?, ?, '', ?, 'zh-CN', 'parsing', 'failed', 0, 0, 0, 0, 0, 0
      )
    `).run(sourceFp, '0'.repeat(64), JSON.stringify([{ displayName: 'legacy.txt', mediaType: 'text/plain', size: 100 }]))
    db.prepare(`
      INSERT INTO import_run_sources (
        run_id, source_index, source_id, source_fingerprint, legacy_source_fingerprint, display_json, status
      ) VALUES ('legacy-parsing-run', 0, ?, ?, '', ?, 'failed')
    `).run(sourceId, sourceFp, JSON.stringify({ displayName: 'legacy.txt', mediaType: 'text/plain', size: 100 }))

    const reauthorized = ImportRunRepository.beginParsing({
      runId: 'legacy-parsing-run',
      purpose: 'reference',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      sourceDisplay: [{ displayName: 'legacy-fixed.txt', mediaType: 'text/plain', size: 120 }],
      locale: 'zh-CN',
      styleOnly: false,
      referenceIsolated: false,
    })
    expect(reauthorized.id).toBe('legacy-parsing-run')
    expect(reauthorized.styleOnly).toBeUndefined()
    expect(reauthorized.referenceIsolated).toBeUndefined()
  })

  it('discards provisional parsing run when finalizeParsing rejects incompatible option downgrade against prepared isolated run', () => {
    const sourceId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const sourceFp = 'c'.repeat(64)

    ImportRunRepository.beginParsing({
      runId: 'prepared-isolated-a',
      purpose: 'reference',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      sourceDisplay: [{ displayName: 'ref.txt', mediaType: 'text/plain', size: 100 }],
      locale: 'zh-CN',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: true,
    })
    ImportRunRepository.commitParsedSource('prepared-isolated-a', sourceId, [chapter(1, '孤立拆解正文')])
    const prepared = ImportRunRepository.finalizeParsing('prepared-isolated-a')
    expect(prepared.classification).toBe('new')
    expect(prepared.run?.stage).toBe('prepared')

    ImportRunRepository.beginParsing({
      runId: 'provisional-style-only-b',
      purpose: 'reference',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      sourceDisplay: [{ displayName: 'ref.txt', mediaType: 'text/plain', size: 100 }],
      locale: 'zh-CN',
      styleOnly: true,
    })
    ImportRunRepository.commitParsedSource('provisional-style-only-b', sourceId, [chapter(1, '孤立拆解正文')])
    expect(() => ImportRunRepository.finalizeParsing('provisional-style-only-b'))
      .toThrow('IMPORT_RUN_OPTIONS_INVALID')

    expect(ImportRunRepository.get('provisional-style-only-b')).toBeNull()
    const db = getProjectDb()!
    expect(db.prepare(`SELECT id, stage, status FROM import_runs WHERE stage = 'parsing'`).all()).toEqual([])
    expect(ImportRunRepository.listResumable().map(run => run.id)).toEqual(['prepared-isolated-a'])
  })

  it('preserves carried-forward isolated receipts on restart when multi-source mapped chapter numbers are non-monotonic', () => {
    const sourceA = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const sourceB = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const fpA = '1'.repeat(64)
    const fpB = '2'.repeat(64)
    const fpAB = '3'.repeat(64)

    ImportRunRepository.prepare(makeRequest([chapter(1, '来自源B的首章')], {
      runId: 'prior-b-style-only',
      sourceFingerprint: fpB,
      sourceIds: [sourceB],
      sourceFingerprints: [fpB],
      styleOnly: true,
    }))
    const execB = ImportRunRepository.startOrResume('prior-b-style-only', 'owner-b').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'prior-b-style-only',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '源B旧文风' },
    }, execB)
    ImportRunRepository.commitEffectReceipt('prior-b-style-only', 'style', 'done', execB)
    ImportRunRepository.advanceStage('prior-b-style-only', 'style', 'refresh', execB)
    ImportRunRepository.completeBatch('prior-b-style-only', 'refresh', 'done', execB)
    ImportRunRepository.complete('prior-b-style-only', execB)

    ImportRunRepository.beginParsing({
      runId: 'non-monotonic-ab',
      purpose: 'reference',
      sourceFingerprint: fpAB,
      sourceIds: [sourceA, sourceB],
      sourceFingerprints: [fpA, fpB],
      sourceDisplay: [
        { displayName: 'a.txt', mediaType: 'text/plain', size: 100 },
        { displayName: 'b.txt', mediaType: 'text/plain', size: 100 },
      ],
      locale: 'zh-CN',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: true,
    })
    ImportRunRepository.commitParsedSource('non-monotonic-ab', sourceA, [chapter(1, '来自源A的新章')])
    ImportRunRepository.commitParsedSource('non-monotonic-ab', sourceB, [chapter(1, '来自源B的首章')])
    const prepared = ImportRunRepository.finalizeParsing('non-monotonic-ab')
    expect(prepared.classification).toBe('new')
    expect(prepared.run?.totalChapters).toBe(2)

    const execAB = ImportRunRepository.startOrResume('non-monotonic-ab', 'owner-ab').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'non-monotonic-ab',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '双源隔离文风' },
    }, execAB)
    ImportRunRepository.commitEffectReceipt('non-monotonic-ab', 'style', 'done', execAB)
    ImportRunRepository.advanceStage('non-monotonic-ab', 'style', 'global', execAB)
    ImportRunRepository.fail('non-monotonic-ab', 'global', { code: 'NETWORK_ERROR' }, execAB)

    const restarted = ImportRunRepository.restart('non-monotonic-ab', 'non-monotonic-ab-restarted', Date.now(), {
      styleOnly: false,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: false,
    })
    expect(restarted.stage).toBe('blueprints')
    const carriedStyle = ImportRunRepository.getEffectReceipt('non-monotonic-ab-restarted', 'style', 'done')
    expect(carriedStyle?.state).toBe('committed')
    expect(carriedStyle?.effectReceipt).toEqual({
      mode: 'reference-isolated',
      writingStyle: '双源隔离文风',
    })
  })

  it('decodes UTF-16LE and UTF-16BE BOM-marked word/document.xml buffers in DOCX archives', async () => {
    const xmlText = '<?xml version="1.0" encoding="UTF-16"?><w:document><w:body><w:p><w:r><w:t>UTF16正文第一段</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p></w:body></w:document>'
    const utf16LePayload = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xmlText, 'utf16le')])
    const utf16BeBytes = Buffer.from(xmlText, 'utf16le')
    for (let i = 0; i + 1 < utf16BeBytes.length; i += 2) {
      const low = utf16BeBytes[i]!
      utf16BeBytes[i] = utf16BeBytes[i + 1]!
      utf16BeBytes[i + 1] = low
    }
    const utf16BePayload = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16BeBytes])

    const leArchive = buildStoredZip([{ name: 'word/document.xml', data: utf16LePayload }])
    const beArchive = buildStoredZip([{ name: 'word/document.xml', data: utf16BePayload }])

    await expect(extractDocxText(leArchive)).resolves.toBe('UTF16正文第一段\n\nSecond paragraph')
    await expect(extractDocxText(beArchive)).resolves.toBe('UTF16正文第一段\n\nSecond paragraph')
  })

  it('applies edited reference module options inside finalizeParsing before duplicate classification', () => {
    const sourceId = '99999999-9999-4999-8999-999999999999'
    const sourceFp = '9'.repeat(64)
    const chapters = [chapter(1, '参考第一章正文'), chapter(2, '参考第二章正文')]

    const prior = ImportRunRepository.prepare(makeRequest(chapters, {
      runId: 'completed-global-only',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: false,
      skipBlueprints: true,
    }))
    expect(prior.classification).toBe('new')
    const exec = ImportRunRepository.startOrResume('completed-global-only', 'owner-global').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'completed-global-only',
      stage: 'global',
      batchId: 'done',
      effectKey: 'global-facts',
      kind: 'project-global-facts',
      payload: {
        operationId: 'novel-import-global-completed-global-only',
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
        characterEntries: [{ name: '参考角色', role: 'protagonist', personality: '沉着' }],
      },
    }, exec)
    ImportRunRepository.commitEffectReceipt('completed-global-only', 'global', 'done', exec)
    ImportRunRepository.advanceStage('completed-global-only', 'global', 'refresh', exec)
    ImportRunRepository.completeBatch('completed-global-only', 'refresh', 'done', exec)
    ImportRunRepository.complete('completed-global-only', exec)

    ImportRunRepository.beginParsing({
      runId: 'parsing-global-then-edited',
      purpose: 'reference',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      sourceDisplay: [{ displayName: 'reference.txt', mediaType: 'text/plain', size: 120 }],
      locale: 'zh-CN',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: false,
      skipBlueprints: true,
    })
    ImportRunRepository.commitParsedSource('parsing-global-then-edited', sourceId, chapters)

    expect(() => ImportRunRepository.finalizeParsing('parsing-global-then-edited', { styleOnly: true }))
      .toThrow('IMPORT_RUN_OPTIONS_INVALID')
    expect(ImportRunRepository.get('parsing-global-then-edited')?.stage).toBe('parsing')

    const finalized = ImportRunRepository.finalizeParsing('parsing-global-then-edited', {
      styleOnly: false,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: false,
    })
    expect(finalized.classification).toBe('new')
    expect(finalized.newChapterNumbers).toEqual([1, 2])
    expect(finalized.duplicateChapterNumbers).toEqual([])
    expect(finalized.run?.id).toBe('parsing-global-then-edited')
    expect(finalized.run?.stage).toBe('prepared')
    expect(finalized.run?.referenceIsolated).toBe(true)
    expect(finalized.run?.skipStyle).toBeUndefined()
    expect(finalized.run?.skipGlobal).toBeUndefined()
    expect(finalized.run?.skipBlueprints).toBeUndefined()
    expect(importStagesFor(finalized.run!)).toEqual(['style', 'blueprints', 'global', 'refresh', 'completed'])
  })

  it('ignores prototype-chain entity names when decoding DOCX XML entities', () => {
    const xml = '<w:document><w:body><w:p><w:r><w:t>Keep &constructor; and &toString; and &valueOf; and &amp; intact</w:t></w:r></w:p></w:body></w:document>'
    const extracted = extractDocxDocumentXmlText(xml)
    expect(extracted).toBe('Keep &constructor; and &toString; and &valueOf; and & intact')
    expect(extracted).not.toContain('native code')
  })

  it('preserves frozen author options on prepare reselect, allows explicit configureOptions pre-inference, and locks after inference starts', () => {
    const authorChapter = chapter(1, '作者第一章原稿正文')
    const preview = FinalizedDraftImportRepository.preview([{
      chapterNumber: authorChapter.number,
      title: authorChapter.title,
      content: authorChapter.content,
      wordCount: countDraftUnits(authorChapter.content),
    }])
    const runId = 'author-reconcile-1'
    const initial = ImportRunRepository.prepare(makeRequest([authorChapter], {
      runId,
      purpose: 'author-manuscript',
      sourceFingerprint: 'a'.repeat(64),
      authorityFingerprint: preview.authorityFingerprint,
      expectedManifestFingerprint: preview.manifestFingerprint,
      authorInference: false,
    }))
    expect(initial.classification).toBe('new')
    expect(initial.run?.authorInference).toBe(false)

    const exec1 = ImportRunRepository.startOrResume(runId, 'author-owner-1').execution
    ImportRunRepository.prepareEffectReceipt({
      runId,
      stage: 'author-commit',
      batchId: 'done',
      effectKey: 'author-finalized-batch',
      kind: 'author-finalized-batch',
      payload: {
        operationId: `author-import:${runId}`,
        runId,
        authorityFingerprint: preview.authorityFingerprint,
        manifestFingerprint: preview.manifestFingerprint,
      },
    }, exec1)
    ImportRunRepository.commitEffectReceipt(runId, 'author-commit', 'done', exec1)
    ImportRunRepository.advanceStage(runId, 'author-commit', 'author-publish', exec1)
    ImportRunRepository.fail(runId, 'author-publish', { code: 'IMPORT_RUN_FAILED' }, exec1)

    const currentPreview = FinalizedDraftImportRepository.preview([{
      chapterNumber: authorChapter.number,
      title: authorChapter.title,
      content: authorChapter.content,
      wordCount: countDraftUnits(authorChapter.content),
    }])
    const reselected = ImportRunRepository.prepare(makeRequest([authorChapter], {
      runId: 'author-reconcile-reselect',
      purpose: 'author-manuscript',
      sourceFingerprint: 'a'.repeat(64),
      authorityFingerprint: currentPreview.authorityFingerprint,
      expectedManifestFingerprint: currentPreview.manifestFingerprint,
      authorInference: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: false,
    }))
    expect(reselected.classification).toBe('resumable')
    expect(reselected.run?.id).toBe(runId)
    expect(reselected.run?.authorInference).toBe(false)

    const configuredFirst = ImportRunRepository.configureOptions(runId, {
      authorInference: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: false,
    })
    expect(configuredFirst.authorInference).toBe(true)
    expect(configuredFirst.skipStyle).toBeUndefined()
    expect(configuredFirst.skipGlobal).toBe(true)
    expect(configuredFirst.skipBlueprints).toBeUndefined()

    const reconfigured = ImportRunRepository.configureOptions(runId, {
      authorInference: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: true,
    })
    expect(reconfigured.authorInference).toBe(true)
    expect(reconfigured.skipGlobal).toBeUndefined()
    expect(reconfigured.skipBlueprints).toBe(true)

    const exec2 = ImportRunRepository.startOrResume(runId, 'author-owner-2').execution
    ImportRunRepository.completeBatch(runId, 'author-publish', 'chapter:1', exec2)
    ImportRunRepository.advanceStage(runId, 'author-publish', 'author-postprocess', exec2)
    ImportRunRepository.completeBatch(runId, 'author-postprocess', 'chapter:1', exec2)
    ImportRunRepository.advanceStage(runId, 'author-postprocess', 'style', exec2)
    ImportRunRepository.fail(runId, 'style', { code: 'NETWORK_ERROR' }, exec2)

    expect(() => ImportRunRepository.configureOptions(runId, {
      authorInference: false,
    })).toThrow('IMPORT_RUN_OPTIONS_LOCKED')

    const afterLockedReselect = ImportRunRepository.prepare(makeRequest([authorChapter], {
      runId: 'author-reconcile-locked',
      purpose: 'author-manuscript',
      sourceFingerprint: 'a'.repeat(64),
      authorityFingerprint: currentPreview.authorityFingerprint,
      expectedManifestFingerprint: currentPreview.manifestFingerprint,
      authorInference: false,
    }))
    expect(afterLockedReselect.classification).toBe('resumable')
    expect(afterLockedReselect.run?.id).toBe(runId)
    expect(afterLockedReselect.run?.authorInference).toBe(true)
    expect(afterLockedReselect.run?.skipBlueprints).toBe(true)
  })

  it('persists reference archives across DB reopen and >55 runs, and deletes archives without touching manuscript or settings', () => {
    ProjectCoreRepository.update({ genre: '都市', writingStyle: '作者原有文风' })
    const chapters = [chapter(1, '参考第一章正文'), chapter(2, '参考第二章正文')]
    ImportRunRepository.prepare(makeRequest(chapters, {
      runId: 'archive-persist-target',
      sourceFingerprint: 'a'.repeat(64),
      sourceDisplay: [{ displayName: '雪夜长歌.txt', mediaType: 'text/plain', size: 240 }],
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: true,
    }))
    const exec = ImportRunRepository.startOrResume('archive-persist-target', 'owner-archive').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'archive-persist-target',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '短句白描，收束干脆' },
    }, exec)
    ImportRunRepository.commitEffectReceipt('archive-persist-target', 'style', 'done', exec)
    ImportRunRepository.advanceStage('archive-persist-target', 'style', 'global', exec)
    ImportRunRepository.prepareEffectReceipt({
      runId: 'archive-persist-target',
      stage: 'global',
      batchId: 'done',
      effectKey: 'global-facts',
      kind: 'project-global-facts',
      payload: {
        operationId: 'novel-import-global-archive-persist-target',
        expectedRosterRevision: 0,
        core: {
          genre: '奇幻',
          subGenre: '悬疑',
          targetAudience: '全年龄',
          totalChapters: 2,
          wordsPerChapter: 3000,
          plotStructure: 'three_act',
          narrativePov: 'third_limited',
          goldenFinger: '',
          globalGuidance: '保持悬念',
          coreOutline: '雪夜追凶',
          worldSetting: '北境孤城',
          protagonistProfile: '沈砚',
          premise: '',
          worldbuilding: '',
          synopsis: '',
        },
        characterEntries: [{ name: '沈砚', role: 'protagonist', personality: '寡言冷静' }],
      },
    }, exec)
    ImportRunRepository.commitEffectReceipt('archive-persist-target', 'global', 'done', exec)
    ImportRunRepository.advanceStage('archive-persist-target', 'global', 'refresh', exec)
    ImportRunRepository.completeBatch('archive-persist-target', 'refresh', 'done', exec)
    ImportRunRepository.complete('archive-persist-target', exec)

    for (let i = 1; i <= 55; i += 1) {
      const id = `extra-style-${i}`
      const fp = createHash('sha256').update(id).digest('hex')
      ImportRunRepository.prepare(makeRequest([chapter(1, `额外参考书 ${i}`)], {
        runId: id,
        sourceFingerprint: fp,
        sourceDisplay: [{ displayName: `参考书${i}.txt`, mediaType: 'text/plain', size: 80 }],
        styleOnly: true,
      }))
      const ex = ImportRunRepository.startOrResume(id, `owner-${i}`).execution
      ImportRunRepository.prepareEffectReceipt({
        runId: id,
        stage: 'style',
        batchId: 'done',
        effectKey: 'writing-style',
        kind: 'project-writing-style',
        payload: { writingStyle: `文风 ${i}` },
      }, ex)
      ImportRunRepository.commitEffectReceipt(id, 'style', 'done', ex)
      ImportRunRepository.advanceStage(id, 'style', 'refresh', ex)
      ImportRunRepository.completeBatch(id, 'refresh', 'done', ex)
      ImportRunRepository.complete(id, ex)
    }

    closeProjectDatabase()
    openCanonicalProjectFixture(root)

    const archives = ImportRunRepository.listReferenceArchives()
    expect(archives).toHaveLength(56)
    const found = archives.find(item => item.runId === 'archive-persist-target')
    expect(found).toMatchObject({
      runId: 'archive-persist-target',
      sourceTitle: '雪夜长歌',
      hasStyle: true,
      hasGlobal: true,
      characterCount: 1,
      totalChapters: 2,
    })

    const detail = ImportRunRepository.getReferenceArchive('archive-persist-target')
    expect(detail?.writingStyle).toBe('短句白描，收束干脆')
    expect(detail?.core.worldSetting).toBe('北境孤城')
    expect(detail?.characters).toEqual([expect.objectContaining({ name: '沈砚' })])
    expect(detail?.leakCheckSource.characterNames).toEqual(['沈砚'])

    expect(ImportRunRepository.deleteReferenceArchive('archive-persist-target')).toBe(true)
    expect(ImportRunRepository.getReferenceArchive('archive-persist-target')).toBeNull()
    expect(ImportRunRepository.listReferenceArchives()).toHaveLength(55)
    expect(ProjectCoreRepository.get()?.writingStyle).toBe('作者原有文风')
    expect(ProjectCoreRepository.get()?.genre).toBe('都市')
  })

  it('rejects deleting a reference archive while an executor lease is active', () => {
    ImportRunRepository.prepare(makeRequest([chapter(1, '运行中参考正文')], {
      runId: 'archive-busy-lease',
      sourceFingerprint: createHash('sha256').update('archive-busy-lease').digest('hex'),
      sourceDisplay: [{ displayName: '运行中参考书.txt', mediaType: 'text/plain', size: 120 }],
      styleOnly: true,
    }))
    const leaseStart = Date.now()
    const leased = ImportRunRepository.startOrResume('archive-busy-lease', 'owner-active', leaseStart, 60_000)
    ImportRunRepository.prepareEffectReceipt({
      runId: 'archive-busy-lease',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '临时文风' },
    }, leased.execution, leaseStart + 100)
    ImportRunRepository.commitEffectReceipt('archive-busy-lease', 'style', 'done', leased.execution, leaseStart + 200)

    expect(() => ImportRunRepository.deleteReferenceArchive('archive-busy-lease', leaseStart + 1_000))
      .toThrow('IMPORT_RUN_EXECUTOR_BUSY')
    expect(ImportRunRepository.getReferenceArchive('archive-busy-lease')).not.toBeNull()
  })

  it('rejects deleting a reference archive when the run is frozen', () => {
    ImportRunRepository.prepare(makeRequest([chapter(1, '冻结参考正文')], {
      runId: 'archive-frozen-1',
      sourceFingerprint: createHash('sha256').update('archive-frozen-1').digest('hex'),
      sourceDisplay: [{ displayName: '冻结参考书.txt', mediaType: 'text/plain', size: 120 }],
      styleOnly: true,
    }))
    const frozenExec = ImportRunRepository.startOrResume('archive-frozen-1', 'owner-frozen').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'archive-frozen-1',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '冻结文风' },
    }, frozenExec)
    ImportRunRepository.commitEffectReceipt('archive-frozen-1', 'style', 'done', frozenExec)
    ImportRunRepository.advanceStage('archive-frozen-1', 'style', 'refresh', frozenExec)
    ImportRunRepository.completeBatch('archive-frozen-1', 'refresh', 'done', frozenExec)
    ImportRunRepository.complete('archive-frozen-1', frozenExec)

    fs.writeFileSync(path.join(root, '.ai-novel', 'portable-runtime-freeze.json'), JSON.stringify({
      version: 1,
      originProjectId: '11111111-1111-4111-8111-111111111111',
      snapshotGeneration: 'snapshot-archive-freeze',
      nonReplayable: true,
      requiresRuntimeFreezeGuard: true,
      avatarReferenceProjections: [],
      records: [{
        projectionId: 'history:import_runs:archive-frozen-1',
        table: 'import_runs',
        recordId: 'archive-frozen-1',
        terminalState: 'completed',
        projection: {},
        projectionHash: 'a'.repeat(64),
        excludedFields: [],
        nonReplayable: true,
        originalReceiptVerified: false,
      }],
    }), { mode: 0o600 })

    expect(() => ImportRunRepository.deleteReferenceArchive('archive-frozen-1'))
      .toThrow('PORTABLE_RUNTIME_FROZEN')
    expect(ImportRunRepository.getReferenceArchive('archive-frozen-1')).not.toBeNull()
  })

  it('reads legacy fill-empty styleOnly archive using original extracted payload and treats its coverage as style-fill instead of style-isolated', () => {
    ProjectCoreRepository.update({ writingStyle: '作者原有保留文风' })
    const sourceId = '99999999-9999-4999-8999-999999999991'
    const sourceFp = createHash('sha256').update('legacy-style-only-fill').digest('hex')
    const ch1 = chapter(1, '顾沉舟推开木门，夜雨未停。'.repeat(60))

    ImportRunRepository.prepare(makeRequest([ch1], {
      runId: 'legacy-style-only-run',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      sourceDisplay: [{ displayName: '旧版参考书.txt', mediaType: 'text/plain', size: ch1.contentSize }],
      styleOnly: true,
    }))
    const exec = ImportRunRepository.startOrResume('legacy-style-only-run', 'owner-legacy').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'legacy-style-only-run',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '旧版参考书冷硬白描' },
    }, exec)
    ImportRunRepository.commitEffectReceipt('legacy-style-only-run', 'style', 'done', exec)
    const legacyFillReceipt = JSON.stringify({
      mode: 'fill-empty',
      writingStyle: '作者原有保留文风',
      suggestions: [{ field: 'writingStyle', current: '作者原有保留文风', inferred: '旧版参考书冷硬白描' }],
    })
    getProjectDb()!.prepare(`
      UPDATE import_run_receipts
      SET effect_receipt_json = ?
      WHERE run_id = 'legacy-style-only-run' AND kind = 'project-writing-style'
    `).run(legacyFillReceipt)
    ImportRunRepository.advanceStage('legacy-style-only-run', 'style', 'refresh', exec)
    ImportRunRepository.completeBatch('legacy-style-only-run', 'refresh', 'done', exec)
    ImportRunRepository.complete('legacy-style-only-run', exec)

    const archives = ImportRunRepository.listReferenceArchives()
    expect(archives).toEqual([
      expect.objectContaining({
        runId: 'legacy-style-only-run',
        sourceTitle: '旧版参考书',
        styleOnly: true,
        hasStyle: true,
        modules: ['style'],
      }),
    ])
    const detail = ImportRunRepository.getReferenceArchive('legacy-style-only-run')
    expect(detail?.writingStyle).toBe('旧版参考书冷硬白描')
    expect(detail?.writingStyle).not.toBe('作者原有保留文风')

    const isolatedFollowup = ImportRunRepository.prepare(makeRequest([ch1], {
      runId: 'isolated-after-legacy-style-only',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      styleOnly: true,
    }))
    expect(isolatedFollowup.classification).toBe('new')
    expect(isolatedFollowup.newChapterNumbers).toEqual([1])
  })

  it('rejects deleting a reference archive when a newer incremental run references it via base_run_id', () => {
    const sourceId = '99999999-9999-4999-8999-999999999992'
    const sourceFp = createHash('sha256').update('dependent-archive-source').digest('hex')
    const ch1 = chapter(1, '基础卷第一章正文内容'.repeat(80))
    const ch2 = chapter(2, '续卷第二章新增正文内容'.repeat(80))

    ImportRunRepository.prepare(makeRequest([ch1], {
      runId: 'archive-base-run',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      sourceDisplay: [{ displayName: '连载参考书.txt', mediaType: 'text/plain', size: ch1.contentSize }],
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }))
    const baseExec = ImportRunRepository.startOrResume('archive-base-run', 'owner-base').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'archive-base-run',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '基础卷文风' },
    }, baseExec)
    ImportRunRepository.commitEffectReceipt('archive-base-run', 'style', 'done', baseExec)
    ImportRunRepository.advanceStage('archive-base-run', 'style', 'refresh', baseExec)
    ImportRunRepository.completeBatch('archive-base-run', 'refresh', 'done', baseExec)
    ImportRunRepository.complete('archive-base-run', baseExec)

    const incremental = ImportRunRepository.prepare(makeRequest([ch1, ch2], {
      runId: 'archive-child-run',
      sourceFingerprint: sourceFp,
      sourceIds: [sourceId],
      sourceFingerprints: [sourceFp],
      sourceDisplay: [{ displayName: '连载参考书.txt', mediaType: 'text/plain', size: ch1.contentSize + ch2.contentSize }],
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }))
    expect(incremental.run?.baseRunId).toBe('archive-base-run')
    expect(incremental.duplicateChapterNumbers).toEqual([1])
    expect(incremental.newChapterNumbers).toEqual([2])
    expect(incremental.inspection?.styleSample).toMatchObject({
      totalChapters: 1,
      selectedCount: 1,
    })

    expect(() => ImportRunRepository.deleteReferenceArchive('archive-base-run'))
      .toThrow('IMPORT_RUN_ARCHIVE_HAS_DEPENDENTS')
    expect(ImportRunRepository.getReferenceArchive('archive-base-run')).not.toBeNull()

    const childExec = ImportRunRepository.startOrResume('archive-child-run', 'owner-child').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'archive-child-run',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '续卷文风' },
    }, childExec)
    ImportRunRepository.commitEffectReceipt('archive-child-run', 'style', 'done', childExec)
    ImportRunRepository.advanceStage('archive-child-run', 'style', 'refresh', childExec)
    ImportRunRepository.completeBatch('archive-child-run', 'refresh', 'done', childExec)
    ImportRunRepository.complete('archive-child-run', childExec)

    expect(ImportRunRepository.deleteReferenceArchive('archive-child-run')).toBe(true)
    expect(ImportRunRepository.deleteReferenceArchive('archive-base-run')).toBe(true)
  })

  it('computes preparation inspection styleSample from real chapter excerpts for English and punctuation-only chapters in both prepare and finalizeParsing', () => {
    const englishContent = 'wind '.repeat(1500)
    const englishSourceId = '99999999-9999-4999-8999-999999999993'
    const englishSourceFp = createHash('sha256').update('english-excerpt-source').digest('hex')
    const englishChapter = {
      number: 1,
      title: 'Chapter 1',
      content: englishContent,
      contentFingerprint: createHash('sha256').update(englishContent, 'utf8').digest('hex'),
      contentSize: Buffer.byteLength(englishContent, 'utf8'),
    }
    const expectedEnglishStats = selectStyleSampleChaptersReport([
      { number: 1, title: 'Chapter 1', content: englishContent },
    ]).stats
    expect(expectedEnglishStats.sampledTokens).toBeLessThan(700)
    expect(expectedEnglishStats.sampledTokens).toBeGreaterThan(500)
    expect(expectedEnglishStats.qualifiedChapters).toBe(1)

    const preparedNew = ImportRunRepository.prepare(makeRequest([englishChapter], {
      runId: 'english-prepare-new',
      locale: 'en-US',
      sourceFingerprint: englishSourceFp,
      sourceIds: [englishSourceId],
      sourceFingerprints: [englishSourceFp],
      sourceDisplay: [{ displayName: 'wind.txt', mediaType: 'text/plain', size: englishChapter.contentSize }],
      styleOnly: true,
    }))
    expect(preparedNew.classification).toBe('new')
    expect(preparedNew.inspection?.styleSample).toEqual(expectedEnglishStats)

    const preparedResumed = ImportRunRepository.prepare(makeRequest([englishChapter], {
      runId: 'english-prepare-resumed',
      locale: 'en-US',
      sourceFingerprint: englishSourceFp,
      sourceIds: [englishSourceId],
      sourceFingerprints: [englishSourceFp],
      sourceDisplay: [{ displayName: 'wind.txt', mediaType: 'text/plain', size: englishChapter.contentSize }],
      styleOnly: true,
    }))
    expect(preparedResumed.classification).toBe('resumable')
    expect(preparedResumed.inspection?.styleSample).toEqual(expectedEnglishStats)

    const parsedEnglishSourceId = '99999999-9999-4999-8999-999999999994'
    const parsedEnglishFp = createHash('sha256').update('english-finalize-source').digest('hex')
    ImportRunRepository.beginParsing({
      runId: 'english-finalize-run',
      purpose: 'reference',
      sourceFingerprint: parsedEnglishFp,
      sourceIds: [parsedEnglishSourceId],
      sourceFingerprints: [parsedEnglishFp],
      sourceDisplay: [{ displayName: 'wind-parsed.txt', mediaType: 'text/plain', size: englishChapter.contentSize }],
      locale: 'en-US',
      styleOnly: true,
    })
    ImportRunRepository.commitParsedSource('english-finalize-run', parsedEnglishSourceId, [englishChapter])
    const finalizedEnglish = ImportRunRepository.finalizeParsing('english-finalize-run')
    expect(finalizedEnglish.classification).toBe('new')
    expect(finalizedEnglish.inspection?.styleSample).toEqual(expectedEnglishStats)

    const symbolContent = '***'
    const symbolSourceId = '99999999-9999-4999-8999-999999999995'
    const symbolSourceFp = createHash('sha256').update('symbol-chapter-source').digest('hex')
    const symbolChapter = {
      number: 1,
      title: '第1章 符号',
      content: symbolContent,
      contentFingerprint: createHash('sha256').update(symbolContent, 'utf8').digest('hex'),
      contentSize: Buffer.byteLength(symbolContent, 'utf8'),
    }
    const expectedSymbolStats = selectStyleSampleChaptersReport([
      { number: 1, title: '第1章 符号', content: symbolContent },
    ]).stats
    expect(expectedSymbolStats).toMatchObject({
      totalChapters: 1,
      nonEmptyChapters: 1,
      qualifiedChapters: 0,
      selectedCount: 1,
      skippedShortChapters: 1,
      usedShortFallback: true,
    })
    expect(expectedSymbolStats.sampledTokens).toBeGreaterThan(0)

    ImportRunRepository.beginParsing({
      runId: 'symbol-finalize-run',
      purpose: 'reference',
      sourceFingerprint: symbolSourceFp,
      sourceIds: [symbolSourceId],
      sourceFingerprints: [symbolSourceFp],
      sourceDisplay: [{ displayName: 'symbol.txt', mediaType: 'text/plain', size: symbolChapter.contentSize }],
      locale: 'zh-CN',
      styleOnly: true,
    })
    ImportRunRepository.commitParsedSource('symbol-finalize-run', symbolSourceId, [symbolChapter])
    const finalizedSymbol = ImportRunRepository.finalizeParsing('symbol-finalize-run')
    expect(finalizedSymbol.classification).toBe('new')
    expect(finalizedSymbol.inspection?.styleSample).toEqual(expectedSymbolStats)
  })

  it('allows deleting a base archive when its dependent run is cancelled or failed with zero committed receipts, while still blocking active or receipt-bearing dependents', () => {
    const createCompletedBase = (suffix: string) => {
      const sourceId = `99999999-9999-4999-8999-99999999${suffix}`
      const sourceFp = createHash('sha256').update(`base-source-${suffix}`).digest('hex')
      const ch1 = chapter(1, `基础卷第一章${suffix}`.repeat(80))
      const ch2 = chapter(2, `续卷第二章${suffix}`.repeat(80))
      const baseRunId = `archive-base-${suffix}`
      ImportRunRepository.prepare(makeRequest([ch1], {
        runId: baseRunId,
        sourceFingerprint: sourceFp,
        sourceIds: [sourceId],
        sourceFingerprints: [sourceFp],
        sourceDisplay: [{ displayName: `连载${suffix}.txt`, mediaType: 'text/plain', size: ch1.contentSize }],
        referenceIsolated: true,
        skipKnowledge: true,
        skipStyle: false,
        skipGlobal: true,
        skipBlueprints: true,
      }))
      const baseExec = ImportRunRepository.startOrResume(baseRunId, `owner-base-${suffix}`).execution
      ImportRunRepository.prepareEffectReceipt({
        runId: baseRunId,
        stage: 'style',
        batchId: 'done',
        effectKey: 'writing-style',
        kind: 'project-writing-style',
        payload: { writingStyle: `基础文风${suffix}` },
      }, baseExec)
      ImportRunRepository.commitEffectReceipt(baseRunId, 'style', 'done', baseExec)
      ImportRunRepository.advanceStage(baseRunId, 'style', 'refresh', baseExec)
      ImportRunRepository.completeBatch(baseRunId, 'refresh', 'done', baseExec)
      ImportRunRepository.complete(baseRunId, baseExec)
      return { baseRunId, sourceId, sourceFp, ch1, ch2 }
    }

    const cancelledCase = createCompletedBase('0001')
    const cancelledChild = ImportRunRepository.prepare(makeRequest([cancelledCase.ch1, cancelledCase.ch2], {
      runId: 'archive-child-cancelled-empty',
      sourceFingerprint: cancelledCase.sourceFp,
      sourceIds: [cancelledCase.sourceId],
      sourceFingerprints: [cancelledCase.sourceFp],
      sourceDisplay: [{ displayName: '连载0001.txt', mediaType: 'text/plain', size: cancelledCase.ch1.contentSize + cancelledCase.ch2.contentSize }],
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }))
    expect(cancelledChild.run?.baseRunId).toBe(cancelledCase.baseRunId)
    const cancelledExec = ImportRunRepository.startOrResume('archive-child-cancelled-empty', 'owner-cancel').execution
    ImportRunRepository.cancelAtBoundary('archive-child-cancelled-empty', cancelledExec)
    expect(ImportRunRepository.listReferenceArchives().map(item => item.runId)).toEqual([cancelledCase.baseRunId])
    expect(ImportRunRepository.deleteReferenceArchive(cancelledCase.baseRunId)).toBe(true)
    expect(ImportRunRepository.get('archive-child-cancelled-empty')?.baseRunId).toBeUndefined()

    const failedEmptyCase = createCompletedBase('0002')
    ImportRunRepository.prepare(makeRequest([failedEmptyCase.ch1, failedEmptyCase.ch2], {
      runId: 'archive-child-failed-empty',
      sourceFingerprint: failedEmptyCase.sourceFp,
      sourceIds: [failedEmptyCase.sourceId],
      sourceFingerprints: [failedEmptyCase.sourceFp],
      sourceDisplay: [{ displayName: '连载0002.txt', mediaType: 'text/plain', size: failedEmptyCase.ch1.contentSize + failedEmptyCase.ch2.contentSize }],
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }))
    const failedEmptyExec = ImportRunRepository.startOrResume('archive-child-failed-empty', 'owner-fail-empty').execution
    ImportRunRepository.fail('archive-child-failed-empty', 'style', { code: 'NETWORK_ERROR' }, failedEmptyExec)
    expect(ImportRunRepository.deleteReferenceArchive(failedEmptyCase.baseRunId)).toBe(true)
    expect(ImportRunRepository.get('archive-child-failed-empty')?.baseRunId).toBeUndefined()

    const receiptBearingCase = createCompletedBase('0003')
    ImportRunRepository.prepare(makeRequest([receiptBearingCase.ch1, receiptBearingCase.ch2], {
      runId: 'archive-child-failed-committed',
      sourceFingerprint: receiptBearingCase.sourceFp,
      sourceIds: [receiptBearingCase.sourceId],
      sourceFingerprints: [receiptBearingCase.sourceFp],
      sourceDisplay: [{ displayName: '连载0003.txt', mediaType: 'text/plain', size: receiptBearingCase.ch1.contentSize + receiptBearingCase.ch2.contentSize }],
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: false,
      skipBlueprints: true,
    }))
    const committedChildExec = ImportRunRepository.startOrResume('archive-child-failed-committed', 'owner-commit').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'archive-child-failed-committed',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '续卷已提交文风' },
    }, committedChildExec)
    ImportRunRepository.commitEffectReceipt('archive-child-failed-committed', 'style', 'done', committedChildExec)
    ImportRunRepository.advanceStage('archive-child-failed-committed', 'style', 'global', committedChildExec)
    ImportRunRepository.fail('archive-child-failed-committed', 'global', { code: 'NETWORK_ERROR' }, committedChildExec)
    expect(() => ImportRunRepository.deleteReferenceArchive(receiptBearingCase.baseRunId))
      .toThrow('IMPORT_RUN_ARCHIVE_HAS_DEPENDENTS')
    expect(ImportRunRepository.deleteReferenceArchive('archive-child-failed-committed')).toBe(true)
    expect(ImportRunRepository.deleteReferenceArchive(receiptBearingCase.baseRunId)).toBe(true)

    const activeLeaseCase = createCompletedBase('0004')
    ImportRunRepository.prepare(makeRequest([activeLeaseCase.ch1, activeLeaseCase.ch2], {
      runId: 'archive-child-active-lease',
      sourceFingerprint: activeLeaseCase.sourceFp,
      sourceIds: [activeLeaseCase.sourceId],
      sourceFingerprints: [activeLeaseCase.sourceFp],
      sourceDisplay: [{ displayName: '连载0004.txt', mediaType: 'text/plain', size: activeLeaseCase.ch1.contentSize + activeLeaseCase.ch2.contentSize }],
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }))
    const leaseStart = 1_700_000_000_000
    ImportRunRepository.startOrResume('archive-child-active-lease', 'owner-lease', leaseStart)
    expect(() => ImportRunRepository.deleteReferenceArchive(activeLeaseCase.baseRunId, leaseStart + 1_000))
      .toThrow('IMPORT_RUN_ARCHIVE_HAS_DEPENDENTS')
  })
})
