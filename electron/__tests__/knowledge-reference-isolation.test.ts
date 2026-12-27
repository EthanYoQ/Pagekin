import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeProjectDatabase } from '../database'
import { openCanonicalProjectFixture } from '../../test/helpers/canonical-project-fixture'
import { importReferenceText, importText, searchKnowledgeFTS } from '../knowledge-base'
import { ImportRunRepository } from '../repositories/import-run-repository'
import { closeConnection, listDocuments } from '../vector-store'
import { knowledgeLaneOf } from '../../src/shared/generation-knowledge'

let projectPath = ''

beforeEach(() => {
  projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-kb-ref-iso-'))
  openCanonicalProjectFixture(projectPath)
})

afterEach(async () => {
  await closeConnection(projectPath)
  closeProjectDatabase()
  fs.rmSync(projectPath, { recursive: true, force: true })
})

describe('reference knowledge corpus isolation', () => {
  it('tags reference imports as corpusKind=reference and excludes them from writing-context search and GenerationKnowledgeSnapshotV2 lanes', async () => {
    const refContent = '黑塔秘境中的赤霄剑阵在子夜开启，守塔长老手持星盘。'
    const ownContent = '主角在青石巷的茶馆里听见风铃响起。'
    const contentFingerprint = createHash('sha256').update(refContent, 'utf8').digest('hex')

    const prepared = ImportRunRepository.prepare({
      runId: 'kb-ref-iso-run',
      purpose: 'reference',
      referenceIsolated: true,
      sourceFingerprint: 'e'.repeat(64),
      sourceDisplay: [{ displayName: '参考书.txt', mediaType: 'text/plain', size: Buffer.byteLength(refContent) }],
      locale: 'zh-CN',
      chapters: [{
        number: 1,
        title: '第一章 黑塔秘境',
        content: refContent,
        contentFingerprint,
        contentSize: Buffer.byteLength(refContent, 'utf8'),
      }],
    })
    const started = ImportRunRepository.startOrResume(prepared.run!.id, 'owner-kb')
    const authority = { owner: started.execution.owner, epoch: started.execution.epoch }
    const binding = ImportRunRepository.resolveReferenceImportAuthority(prepared.run!.id, authority, 1)

    const ftsModel = { provider: 'openai', baseUrl: 'https://unused.example/v1', apiKey: '', modelName: 'fts-only' }
    const refImport = await importReferenceText(
      binding.content,
      '第1章 黑塔秘境.txt',
      binding.stableKey,
      1,
      prepared.run!.id,
      authority,
      projectPath,
      'openai',
      ftsModel,
    )
    expect(refImport.success).toBe(true)

    const ownImport = await importText(ownContent, '本书设定笔记.txt', projectPath, 'openai', ftsModel, 'author-material')
    expect(ownImport.success).toBe(true)

    const docs = await listDocuments(projectPath)
    const refDoc = docs.find(doc => doc.id === refImport.docId)
    const ownDoc = docs.find(doc => doc.id === ownImport.docId)
    expect(refDoc?.corpusKind).toBe('reference')
    expect(ownDoc?.corpusKind).toBe('project-knowledge')

    const writingContextHits = await searchKnowledgeFTS('黑塔秘境 赤霄剑阵', projectPath, 10, ['reference'])
    expect(writingContextHits).toHaveLength(0)

    const allHits = await searchKnowledgeFTS('黑塔秘境 赤霄剑阵', projectPath, 10)
    expect(allHits.length).toBeGreaterThan(0)

    const linkedChapters = new Map<string, number>()
    expect(knowledgeLaneOf({ id: refDoc!.id, corpusKind: refDoc!.corpusKind }, linkedChapters, 5)).toBeNull()
    expect(knowledgeLaneOf({ id: ownDoc!.id, corpusKind: ownDoc!.corpusKind }, linkedChapters, 5)).toBe('author')
  })
})
