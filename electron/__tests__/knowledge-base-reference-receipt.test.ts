import { openCanonicalProjectFixture } from '../../test/helpers/canonical-project-fixture'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeProjectDatabase } from '../database'
import { chunkText } from '../embedding'
import { importReferenceText, importText, searchKnowledgeFTS } from '../knowledge-base'
import { ImportRunRepository } from '../repositories/import-run-repository'
import { getProjectDataRoot } from '../services/project-data-locator'
import {
  addChunks,
  closeConnection,
  getConnection,
  getDocumentIntegrity,
  getEmbeddingSpaces,
  listDocuments,
  openEmbeddingRebuild,
  removeDocument,
  storeRebuiltVectors,
} from '../vector-store'

let projectPath = ''
let authorizedRunIndex = 0
const model = { provider: 'openai', baseUrl: 'https://unused.example/v1', apiKey: '', modelName: 'fts-only' }

function authorizedReference(content: string, sourceIdentity: string) {
  authorizedRunIndex += 1
  const sourceFingerprint = createHash('sha256').update(`source:${sourceIdentity}`).digest('hex')
  const contentFingerprint = createHash('sha256').update(content).digest('hex')
  const runId = `authorized-reference-${authorizedRunIndex}`
  const prepared = ImportRunRepository.prepare({
    runId,
    purpose: 'reference',
    referenceIsolated: true,
    sourceFingerprint,
    locale: 'en-US',
    sourceDisplay: [{ displayName: 'Chapter 1.txt', mediaType: 'text/plain', size: Buffer.byteLength(content) }],
    chapters: [{
      number: 1,
      title: 'One',
      content,
      contentSize: Buffer.byteLength(content),
      contentFingerprint,
    }],
  })
  if (!prepared.run) throw new Error('Expected an import run')
  const chapterNumber = prepared.newChapterNumbers[0]
  if (!Number.isSafeInteger(chapterNumber)) throw new Error('Expected one new import chapter')
  const started = ImportRunRepository.startOrResume(prepared.run.id, `test-owner-${authorizedRunIndex}`)
  const idempotencyKey = ImportRunRepository.resolveReferenceImportAuthority(
    prepared.run.id,
    { owner: started.execution.owner, epoch: started.execution.epoch },
    chapterNumber,
  ).stableKey
  return {
    idempotencyKey,
    release: () => ImportRunRepository.cancelAtBoundary(prepared.run!.id, started.execution),
    import: (fileName: string, overrideModel = model) => importReferenceText(
      content,
      fileName,
      idempotencyKey,
      chapterNumber,
      prepared.run!.id,
      { owner: started.execution.owner, epoch: started.execution.epoch },
      projectPath,
      'openai',
      overrideModel,
    ),
  }
}

beforeEach(() => {
  authorizedRunIndex = 0
  const cache = path.resolve('.runtime/.cache')
  fs.mkdirSync(cache, { recursive: true })
  projectPath = fs.mkdtempSync(path.join(cache, 'ai-novel-reference-receipt-'))
  openCanonicalProjectFixture(projectPath)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  closeProjectDatabase()
  closeConnection(projectPath)
  fs.rmSync(projectPath, { recursive: true, force: true })
})

describe('stable reference knowledge receipt', () => {
  it('#571 reports an unsupported volume before writing a receipt or chunks', async () => {
    const reference = authorizedReference('Reference on exFAT', 'exfat')
    vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' }) })

    expect(await reference.import('Chapter 1.txt')).toMatchObject({ success: false, error: 'KNOWLEDGE_BASE_VOLUME_UNSUPPORTED' })
    vi.restoreAllMocks()
    expect(await listDocuments(projectPath)).toEqual([])
    expect(await reference.import('Chapter 1.txt')).toMatchObject({ success: true })
    reference.release()
  })

  it('discards a delayed embedding result when its only import authority expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_000)
    const content = 'Delayed reference content'
    const sourceFingerprint = 'a'.repeat(64)
    const contentFingerprint = createHash('sha256').update(content).digest('hex')
    let idempotencyKey = ''
    ImportRunRepository.prepare({
      runId: 'delayed-authority-run',
      purpose: 'reference',
      referenceIsolated: true,
      sourceFingerprint,
      locale: 'en-US',
      sourceDisplay: [{ displayName: 'Chapter 1.txt', mediaType: 'text/plain', size: Buffer.byteLength(content) }],
      chapters: [{
        number: 1,
        title: 'One',
        content,
        contentSize: Buffer.byteLength(content),
        contentFingerprint,
      }],
    })
    const started = ImportRunRepository.startOrResume('delayed-authority-run', 'renderer-a', 1_000, 100)
    idempotencyKey = ImportRunRepository.resolveReferenceImportAuthority(
      'delayed-authority-run', { owner: started.execution.owner, epoch: started.execution.epoch }, 1, 1_000,
    ).stableKey
    let finishEmbedding!: (response: Response) => void
    let observeFetch!: () => void
    const fetchObserved = new Promise<void>((resolve) => {
      observeFetch = resolve
    })
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => {
      observeFetch()
      finishEmbedding = resolve
    }))
    vi.stubGlobal('fetch', fetchMock)

    const pending = importReferenceText(
      content,
      'Chapter 1.txt',
      idempotencyKey,
      1,
      'delayed-authority-run',
      { owner: started.execution.owner, epoch: started.execution.epoch },
      projectPath,
      'openai',
      { provider: 'openai', baseUrl: 'https://embedding.example/v1', apiKey: 'configured', modelName: 'embedding-model' },
    )
    await fetchObserved
    expect(fetchMock).toHaveBeenCalledTimes(1)

    vi.setSystemTime(1_101)
    finishEmbedding(new Response(JSON.stringify({
      data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))

    await expect(pending).resolves.toMatchObject({ success: false })
    await expect(listDocuments(projectPath)).resolves.toEqual([])
  })

  it('hands one in-flight embedding result to the takeover authority without duplicate writes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(2_000)
    const content = 'Single-flight reference content'
    const sourceFingerprint = 'c'.repeat(64)
    const contentFingerprint = createHash('sha256').update(content).digest('hex')
    let idempotencyKey = ''
    ImportRunRepository.prepare({
      runId: 'single-flight-run',
      purpose: 'reference',
      referenceIsolated: true,
      sourceFingerprint,
      locale: 'en-US',
      sourceDisplay: [{ displayName: 'Chapter 1.txt', mediaType: 'text/plain', size: Buffer.byteLength(content) }],
      chapters: [{
        number: 1,
        title: 'One',
        content,
        contentSize: Buffer.byteLength(content),
        contentFingerprint,
      }],
    })
    const first = ImportRunRepository.startOrResume('single-flight-run', 'renderer-a', 2_000, 100)
    idempotencyKey = ImportRunRepository.resolveReferenceImportAuthority(
      'single-flight-run', { owner: first.execution.owner, epoch: first.execution.epoch }, 1, 2_000,
    ).stableKey
    const embeddingResponse = () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    let finishFirstEmbedding!: (response: Response) => void
    let observeFetch!: () => void
    const fetchObserved = new Promise<void>((resolve) => {
      observeFetch = resolve
    })
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        observeFetch()
        finishFirstEmbedding = resolve
      }))
      .mockImplementation(async () => embeddingResponse())
    vi.stubGlobal('fetch', fetchMock)
    const embeddingModel = {
      provider: 'openai',
      baseUrl: 'https://embedding.example/v1', apiKey: 'configured', modelName: 'embedding-model',
    }

    const oldExecution = importReferenceText(
      content,
      'Chapter 1.txt',
      idempotencyKey,
      1,
      'single-flight-run',
      { owner: first.execution.owner, epoch: first.execution.epoch },
      projectPath,
      'openai',
      embeddingModel,
    )
    await fetchObserved
    expect(fetchMock).toHaveBeenCalledTimes(1)

    vi.setSystemTime(2_101)
    const takeover = ImportRunRepository.startOrResume('single-flight-run', 'renderer-b', 2_101, 10_000)
    const currentExecution = importReferenceText(
      content,
      'Chapter 1.txt',
      idempotencyKey,
      1,
      'single-flight-run',
      { owner: takeover.execution.owner, epoch: takeover.execution.epoch },
      projectPath,
      'openai',
      embeddingModel,
    )
    finishFirstEmbedding(embeddingResponse())

    await expect(Promise.all([oldExecution, currentExecution])).resolves.toEqual([
      expect.objectContaining({ success: true }),
      expect.objectContaining({ success: true }),
    ])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const documents = await listDocuments(projectPath)
    expect(documents).toEqual([
      expect.objectContaining({ fileName: 'Chapter 1.txt', chunkCount: 1, corpusKind: 'reference' }),
    ])
    await expect(getDocumentIntegrity(projectPath, documents[0].id)).resolves.toMatchObject({
      complete: true,
      chunkCount: 1,
    })
  })

  it('stops embedding batches as soon as no registered authority remains current', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(3_000)
    const content = 'x'.repeat(250)
    const sourceFingerprint = 'd'.repeat(64)
    const contentFingerprint = createHash('sha256').update(content).digest('hex')
    let idempotencyKey = ''
    ImportRunRepository.prepare({
      runId: 'batch-authority-run',
      purpose: 'reference',
      referenceIsolated: true,
      sourceFingerprint,
      locale: 'en-US',
      sourceDisplay: [{ displayName: 'Chapter 1.txt', mediaType: 'text/plain', size: Buffer.byteLength(content) }],
      chapters: [{
        number: 1,
        title: 'One',
        content,
        contentSize: Buffer.byteLength(content),
        contentFingerprint,
      }],
    })
    const started = ImportRunRepository.startOrResume('batch-authority-run', 'renderer-a', 3_000, 100)
    idempotencyKey = ImportRunRepository.resolveReferenceImportAuthority(
      'batch-authority-run', { owner: started.execution.owner, epoch: started.execution.epoch }, 1, 3_000,
    ).stableKey
    const embeddingResponse = () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    let finishFirstEmbedding!: (response: Response) => void
    let observeFetch!: () => void
    const fetchObserved = new Promise<void>((resolve) => {
      observeFetch = resolve
    })
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        observeFetch()
        finishFirstEmbedding = resolve
      }))
      .mockImplementation(async () => embeddingResponse())
    vi.stubGlobal('fetch', fetchMock)

    const pending = importReferenceText(
      content,
      'Chapter 1.txt',
      idempotencyKey,
      1,
      'batch-authority-run',
      { owner: started.execution.owner, epoch: started.execution.epoch },
      projectPath,
      'openai',
      {
        provider: 'openai',
        baseUrl: 'https://embedding.example/v1',
        apiKey: 'configured',
        modelName: 'embedding-model',
        embeddingOptions: { chunkSize: 100, chunkOverlap: 0, batchSize: 1 },
      },
    )
    await fetchObserved
    expect(fetchMock).toHaveBeenCalledTimes(1)
    vi.setSystemTime(3_101)
    finishFirstEmbedding(embeddingResponse())

    await expect(pending).resolves.toMatchObject({ success: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await expect(listDocuments(projectPath)).resolves.toEqual([])
  })

  it('keeps same-name reference documents from distinct source identities and marks their corpus', async () => {
    const firstReference = authorizedReference('Source A reference', 'source-a')
    const first = await firstReference.import('Chapter 1.txt')
    expect(first).toMatchObject({ success: true, idempotent: false })
    expect(firstReference.release()).toMatchObject({ status: 'cancelled' })
    const second = await authorizedReference('Source B reference', 'source-b').import('Chapter 1.txt')

    expect(second).toMatchObject({ success: true, idempotent: false })
    expect(second.docId).not.toBe(first.docId)
    const documents = await listDocuments(projectPath)
    expect(documents.filter(document => document.fileName === 'Chapter 1.txt')).toHaveLength(2)
    expect(documents).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.docId, corpusKind: 'reference' }),
      expect.objectContaining({ id: second.docId, corpusKind: 'reference' }),
    ]))
  })

  it('keeps a same-name reference when finalized text is imported and reimported', async () => {
    const fileName = 'Chapter 1.txt'
    const reference = await authorizedReference('独立参照红帆', 'reference-red-sail').import(fileName)
    expect(reference).toMatchObject({ success: true })

    const first = await importText('旧港石桥', fileName, projectPath, 'openai', model, 'author-material')
    expect(first).toMatchObject({ success: true })
    expect(await getDocumentIntegrity(projectPath, reference.docId!)).toMatchObject({ complete: true, corpusKind: 'reference' })
    expect(await searchKnowledgeFTS('独立参照红帆', projectPath)).not.toEqual([])

    const second = await importText('定稿新灯塔', fileName, projectPath, 'openai', model, 'author-material', { supersedes: document => document.id === first.docId })
    expect(second).toMatchObject({ success: true })
    const documents = await listDocuments(projectPath)
    expect(documents).toHaveLength(2)
    expect(documents).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: reference.docId, corpusKind: 'reference' }),
      expect.objectContaining({ id: second.docId, corpusKind: 'project-knowledge' }),
    ]))
    expect(await getDocumentIntegrity(projectPath, first.docId!)).toBeNull()
    expect(await searchKnowledgeFTS('独立参照红帆', projectPath)).not.toEqual([])
    expect(await searchKnowledgeFTS('旧港石桥', projectPath)).toEqual([])
    expect(await searchKnowledgeFTS('定稿新灯塔', projectPath)).not.toEqual([])
  })

  it('does not trust a commit marker when the vector document is half-written', async () => {
    const content = `${'alpha '.repeat(500)}${'omega '.repeat(500)}`
    const key = 'source-half:chapter-1'
    const reference = authorizedReference(content, key)
    const first = await reference.import('Chapter 1.txt')
    expect(first).toMatchObject({ success: true, idempotent: false })
    const expectedChunks = chunkText(content)
    expect(expectedChunks.length).toBeGreaterThan(1)

    await removeDocument(projectPath, first.docId!)
    await addChunks(
      projectPath,
      first.docId!,
      'Chapter 1.txt',
      [expectedChunks[0]],
      undefined,
      undefined,
      { corpusKind: 'reference' },
    )

    const replay = await reference.import('Chapter 1.txt')
    expect(replay).toMatchObject({ success: true, idempotent: false, docId: first.docId })
    await expect(getDocumentIntegrity(projectPath, first.docId!)).resolves.toMatchObject({
      corpusKind: 'reference',
      complete: true,
      chunkCount: expectedChunks.length,
    })
  })

  it('同一个模型补建停在一半，再导入同一份参考资料不重写，已存的向量一段不少', async () => {
    const space = { modelFingerprint: 'test/half-backfilled', distanceMetric: 'l2' }
    const vector = [0.1, 0.2, 0.3, 0.4]
    await addChunks(projectPath, 'indexed', 'indexed.txt', ['Already indexed.'], { vectors: [vector], embeddingSpace: space })
    const reference = authorizedReference(`${'alpha '.repeat(500)}${'omega '.repeat(500)}`, 'source-half-backfilled:chapter-1')
    const first = await reference.import('Chapter 1.txt')
    const round = (await openEmbeddingRebuild(projectPath, space, vector.length))!
    expect(round.missing.length).toBeGreaterThan(1)
    expect(await storeRebuiltVectors(projectPath, round.space, [{ id: round.missing[0], vector }])).toBe(1)
    const stored = async () => (await (await (await getConnection(projectPath)).openTable(round.space.tableName)).query().select(['id']).toArray()).map(({ id }) => id as string).sort()
    const before = await stored()

    expect(await reference.import('Chapter 1.txt')).toMatchObject({ success: true, idempotent: true, docId: first.docId })
    expect(await stored()).toEqual(before)
    expect(before).toContain(round.missing[0])
  })

  it('purges an embedding-only crash across reopen before replaying the stable reference', async () => {
    const content = 'Reference content that must have exactly one durable copy.'
    const key = 'source-embedding-only:chapter-1'
    const reference = authorizedReference(content, key)
    const documentId = createHash('sha256').update(`reference-import:${reference.idempotencyKey}`, 'utf8').digest('hex')
    const first = await reference.import('Chapter 1.txt')
    expect(first).toMatchObject({ success: true, docId: documentId })
    await expect(removeDocument(projectPath, documentId)).resolves.toBe(true)

    const chunks = chunkText(content)
    const vector = [0.1, 0.2, 0.3, 0.4]
    await expect(addChunks(
      projectPath,
      documentId,
      'Chapter 1.txt',
      chunks,
      { vectors: chunks.map(() => vector), embeddingSpace: { modelFingerprint: 'test/embedding-only-replay', distanceMetric: 'l2' } },
      undefined,
      { corpusKind: 'reference' },
    )).resolves.toEqual({ success: true, chunkCount: chunks.length })
    const connection = await getConnection(projectPath)
    await (await connection.openTable('chunks')).delete(`\`docId\` = '${documentId}'`)
    await (await connection.openTable('documents')).delete(`id = '${documentId}'`)
    closeConnection(projectPath)

    await expect(getDocumentIntegrity(projectPath, documentId)).resolves.toMatchObject({
      complete: false,
      chunkCount: 0,
      embeddingGenerations: [expect.objectContaining({
        chunkCount: chunks.length,
        complete: false,
      })],
    })
    const replay = await reference.import('Chapter 1.txt')
    expect(replay).toMatchObject({ success: true, idempotent: false, docId: documentId })
    await expect(getDocumentIntegrity(projectPath, documentId)).resolves.toMatchObject({
      complete: true,
      chunkCount: chunks.length,
    })
    const reopened = await getConnection(projectPath)
    for (const tableName of (await reopened.tableNames()).filter(name => name.startsWith('chunks__space_'))) {
      expect(await (await reopened.openTable(tableName)).query()
        .filter(`\`docId\` = '${documentId}'`).toArray()).toEqual([])
    }
  })

  it.each(['chunks', 'document'] as const)(
    'rebuilds a stable reference when its %s commit side is missing',
    async missingSide => {
      const content = 'A stable reference chapter with enough text to verify.'
      const key = `source-orphan-${missingSide}:chapter-1`
      const reference = authorizedReference(content, key)
      const first = await reference.import('Chapter 1.txt')
      expect(first).toMatchObject({ success: true, idempotent: false })
      const connection = await getConnection(projectPath)
      const table = await connection.openTable(missingSide === 'chunks' ? 'chunks' : 'documents')
      const field = missingSide === 'chunks' ? 'docId' : 'id'
      await table.delete(`\`${field}\` = '${first.docId}'`)

      const replay = await reference.import('Chapter 1.txt')

      expect(replay).toMatchObject({ success: true, idempotent: false, docId: first.docId })
      await expect(getDocumentIntegrity(projectPath, first.docId!)).resolves.toMatchObject({
        complete: true,
        chunkCount: chunkText(content).length,
      })
    },
  )

  it.each(['missing', 'corrupted'] as const)(
    '活动向量表 %s 时重试导入已完好参考书绝不删除既有规范文档并保持可检索',
    async tableState => {
      const content = '夜潮涌过白沙灯塔，旧港钟声在雾里回响。'
      const reference = authorizedReference(content, `active-vector-${tableState}:chapter-1`)
      const embeddingModel = {
        provider: 'openai' as const,
        baseUrl: 'https://embedding.example/v1',
        apiKey: 'configured',
        modelName: 'embedding-model',
      }
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      vi.stubGlobal('fetch', fetchMock)

      const first = await reference.import('第1章 灯塔.txt', embeddingModel)
      expect(first).toMatchObject({ success: true, idempotent: false })
      const activeSpace = (await getEmbeddingSpaces(projectPath)).spaces.find(space => space.status === 'active')!
      expect(activeSpace.tableName).toBe('chunks__space_1')

      closeConnection(projectPath)
      const activeTableDir = path.join(getProjectDataRoot(projectPath), 'lancedb', `${activeSpace.tableName}.lance`)
      if (tableState === 'missing') {
        fs.rmSync(activeTableDir, { recursive: true, force: true })
      } else {
        for (const folder of ['data', '_versions']) {
          fs.rmSync(path.join(activeTableDir, folder), { recursive: true, force: true })
        }
      }

      await expect(getDocumentIntegrity(projectPath, first.docId!)).resolves.toMatchObject({
        docId: first.docId,
        canonicalComplete: true,
        complete: false,
        chunkCount: 1,
        embeddingGenerations: expect.arrayContaining([
          expect.objectContaining({
            generation: activeSpace.generation,
            tableName: activeSpace.tableName,
            status: 'active',
            chunkCount: 0,
            complete: false,
            unavailable: true,
          }),
        ]),
      })

      fetchMock.mockClear()
      const retry = await reference.import('第1章 灯塔.txt', embeddingModel)
      expect(retry).toEqual({
        success: true,
        docId: first.docId,
        chunkCount: 1,
        idempotent: true,
      })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await listDocuments(projectPath)).toEqual([
        expect.objectContaining({ id: first.docId, corpusKind: 'reference', chunkCount: 1 }),
      ])
      expect(await searchKnowledgeFTS('白沙灯塔', projectPath)).toEqual([
        expect.objectContaining({ docId: first.docId, corpusKind: 'reference' }),
      ])

      reference.release()
      if (tableState === 'missing') {
        const secondRef = authorizedReference('新导入参考书南湾礁石记事。', 'active-vector-missing-new:chapter-1')
        const second = await secondRef.import('第2章 礁石.txt', embeddingModel)
        expect(second).toMatchObject({ success: true, idempotent: false, chunkCount: 1 })
        expect(await searchKnowledgeFTS('南湾礁石', projectPath)).toEqual([
          expect.objectContaining({ docId: second.docId, corpusKind: 'reference' }),
        ])
        secondRef.release()
      }
    },
  )

  it('活动向量表可读但内容与规范分块不一致时重试导入仍执行清理并重写', async () => {
    const content = '青石码头在晨雾中静静延伸。'
    const reference = authorizedReference(content, 'active-vector-dirty-rows:chapter-1')
    const embeddingModel = {
      provider: 'openai' as const,
      baseUrl: 'https://embedding.example/v1',
      apiKey: 'configured',
      modelName: 'embedding-model',
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: [0.5, 0.25, 0.75, 0.1] }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })))

    const first = await reference.import('第1章 码头.txt', embeddingModel)
    expect(first).toMatchObject({ success: true, idempotent: false })
    const activeSpace = (await getEmbeddingSpaces(projectPath)).spaces.find(space => space.status === 'active')!
    const db = await getConnection(projectPath)
    const activeTable = await db.openTable(activeSpace.tableName)
    try {
      await activeTable.update({ where: `\`docId\` = '${first.docId}'`, values: { text: '被篡改的脏向量正文' } })
    } finally {
      activeTable.close()
    }

    await expect(getDocumentIntegrity(projectPath, first.docId!)).resolves.toMatchObject({
      docId: first.docId,
      canonicalComplete: true,
      complete: false,
      embeddingGenerations: expect.arrayContaining([
        expect.objectContaining({
          generation: activeSpace.generation,
          status: 'active',
          chunkCount: 1,
          complete: false,
          unavailable: false,
        }),
      ]),
    })

    const replay = await reference.import('第1章 码头.txt', embeddingModel)
    expect(replay).toMatchObject({ success: true, idempotent: false, docId: first.docId })
    await expect(getDocumentIntegrity(projectPath, first.docId!)).resolves.toMatchObject({
      docId: first.docId,
      canonicalComplete: true,
      complete: true,
    })
    reference.release()
  })
})
