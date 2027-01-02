import { prepareCanonicalStorageFixture } from '../../test/helpers/canonical-project-fixture'
import fs from 'node:fs'
import path from 'node:path'
import { Field, FixedSizeList as ArrowFixedSizeList, Float32, Int32, List as ArrowList, Schema as ArrowSchema, Utf8 } from 'apache-arrow'
import { afterEach, assert, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  addChunks,
  areCanonicalDocumentsIntact,
  closeConnection,
  documentChunksWithoutVectors,
  getChunksWithoutVectors,
  getConnection,
  getDocumentIntegrity,
  getDocumentsIntegrity,
  getEmbeddingSpaces,
  listDocuments,
  getStats,
  openEmbeddingRebuild,
  readKnowledgeCopy,
  removeDocument,
  replaceDocumentChunks,
  search,
  storeRebuiltVectors,
  tidyRebuiltVectors,
  writeKnowledgeCopy,
  type KnownEmbeddingSpace,
} from '../vector-store'
import { getProjectDataRoot } from '../services/project-data-locator'
import { removeDirectoryWithWindowsRetry } from '../utils/remove-directory'

const TEST_SPACE = { modelFingerprint: 'test/embedding' }

type VectorConnection = Awaited<ReturnType<typeof getConnection>>

beforeAll(() => { fs.mkdirSync(path.join(process.cwd(), '.runtime', '.cache'), { recursive: true }) })

function embeddingTableNames(tableNames: readonly string[]): string[] {
  return tableNames.filter(tableName => tableName.startsWith('chunks__space_')).sort()
}

async function rebuildWithVector(projectPath: string, identity: KnownEmbeddingSpace, vector: number[]): Promise<{ embedded: number; missing: number }> {
  const round = await openEmbeddingRebuild(projectPath, identity, vector.length)
  assert(round)
  if (round.missing.length > 0) await storeRebuiltVectors(projectPath, round.space, round.missing.map(id => ({ id, vector })))
  const finished = await openEmbeddingRebuild(projectPath, identity, vector.length)
  return { embedded: round.missing.length, missing: finished!.missing.length }
}

function failCreateTableAfterSuccess(
  db: VectorConnection,
  targetTableName: string,
  message: string,
): void {
  const originalCreateTable = db.createTable
  vi.spyOn(db, 'createTable').mockImplementation(async (...args) => {
    const table = await Reflect.apply(originalCreateTable, db, args)
    if (String(args[0]) === targetTableName) throw new Error(message)
    return table
  })
}

function failNthTableOpen(
  db: VectorConnection,
  targetTableName: string,
  occurrence: number,
  message: string,
): void {
  const originalOpenTable = db.openTable
  let seen = 0
  vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    if (String(args[0]) === targetTableName && ++seen === occurrence) throw new Error(message)
    return await Reflect.apply(originalOpenTable, db, args)
  })
}

describe('知识库向量维度', () => {
  const projects: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const projectPath of projects.splice(0)) {
      closeConnection(projectPath)
      await removeDirectoryWithWindowsRetry(projectPath)
    }
  })

  it('closeConnection 会真正释放缓存的 LanceDB 原生连接', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-close-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const db = await getConnection(projectPath)

    expect(db.isOpen()).toBe(true)
    closeConnection(projectPath)

    expect(db.isOpen()).toBe(false)
  })

  it('接受嵌入模型返回的非 2048 维有限向量', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-dimension-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)

    const result = await addChunks(
      projectPath,
      'document-1',
      'chapter.txt',
      ['第一章正文'],
      { vectors: [Array.from({ length: 768 }, (_, index) => index / 768)], embeddingSpace: TEST_SPACE },
    )

    expect(result).toEqual({
      success: true,
      chunkCount: 1,
    })
  })

  it('2048 维控制组能够写入同一个公共接口', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-control-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)

    const result = await addChunks(
      projectPath,
      'document-control',
      'control.txt',
      ['控制组正文'],
      { vectors: [Array.from({ length: 2048 }, (_, index) => index / 2048)], embeddingSpace: TEST_SPACE },
    )

    expect(result).toEqual({
      success: true,
      chunkCount: 1,
    })
  })

  it.each([1024, 1536, 3072])('接受 %d 维有限向量并可通过公共检索接口读取', async (dimension) => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), `ai-novel-vector-${dimension}-`))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const space = { modelFingerprint: `test/embedding-${dimension}`, distanceMetric: 'l2' }
    const vector = Array.from({ length: dimension }, (_, index) => index / dimension)

    expect(await addChunks(
      projectPath,
      `document-${dimension}`,
      `${dimension}.txt`,
      [`${dimension} 维正文`],
      { vectors: [vector], embeddingSpace: space },
    )).toEqual({ success: true, chunkCount: 1 })
    await expect(search(projectPath, `${dimension} 维`, { queryVector: vector, embeddingSpace: space }, 5)).resolves.toEqual([
      expect.objectContaining({ fileName: `${dimension}.txt` }),
    ])
    await expect(getEmbeddingSpaces(projectPath)).resolves.toMatchObject({
      spaces: [expect.objectContaining({ vectorDimension: dimension, status: 'active', ...space })],
    })
  })

  it('FTS-only 文档不依赖向量列，仍可导入和检索', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-fts-only-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)

    expect(await addChunks(
      projectPath,
      'fts-document',
      'fts.txt',
      ['全文检索仍然可用'],
    )).toEqual({ success: true, chunkCount: 1 })
    await expect(search(projectPath, '全文检索', undefined, 5)).resolves.toEqual([
      expect.objectContaining({ fileName: 'fts.txt', text: '全文检索仍然可用' }),
    ])
    await expect(getEmbeddingSpaces(projectPath)).resolves.toEqual({ version: 1, activeGeneration: null, spaces: [] })
  })

  it('检索旧 documents 表缺少 filePath 的片段', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-legacy-docs-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const db = await getConnection(projectPath)
    const chunks = await db.createTable('chunks', [{ id: 'legacy-chunk', docId: 'legacy-document', fileName: 'legacy.txt',
      text: '旧版资料灯塔仍可检索', chunkIndex: 0, totalChunks: 1, corpusKind: 'project-knowledge' }])
    const documents = await db.createTable('documents', [{ id: 'legacy-document', fileName: 'legacy.txt',
      chunkCount: 1, corpusKind: 'project-knowledge' }])
    chunks.close(); documents.close()
    await expect(search(projectPath, '灯塔')).resolves.toEqual([
      expect.objectContaining({ fileName: 'legacy.txt', text: '旧版资料灯塔仍可检索' }),
    ])
  })

  it('替换点名的旧文档时清理它的文档元数据', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-superseded-document-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)

    await expect(addChunks(
      projectPath,
      'old-document',
      'same-name.txt',
      ['旧文档正文'],
    )).resolves.toEqual({ success: true, chunkCount: 1 })
    await expect(addChunks(
      projectPath,
      'new-document',
      'same-name.txt',
      ['新文档正文'],
      undefined,
      undefined,
      { supersedes: document => document.id === 'old-document' },
    )).resolves.toEqual({ success: true, chunkCount: 1, removed: ['old-document'] })

    await expect(listDocuments(projectPath)).resolves.toEqual([
      expect.objectContaining({ id: 'new-document', fileName: 'same-name.txt' }),
    ])
  })

  it('删除文档时按驼峰 docId 移除其 chunks', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-remove-document-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)

    await expect(addChunks(
      projectPath,
      'remove-document',
      'remove-me.txt',
      ['待删除的正文'],
    )).resolves.toEqual({ success: true, chunkCount: 1 })
    await expect(removeDocument(projectPath, 'remove-document')).resolves.toBe(true)

    await expect(listDocuments(projectPath)).resolves.toEqual([])
    await expect(getStats(projectPath)).resolves.toMatchObject({ totalChunks: 0 })
    await expect(search(projectPath, '待删除')).resolves.toEqual([])
  })

  it('重开后能发现并清理未登记代际中的 embedding-only 半写文档', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-embedding-only-crash-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const vector = [0.1, 0.2, 0.3, 0.4]
    const space = { modelFingerprint: 'test/embedding-only-crash', distanceMetric: 'l2' }
    await expect(addChunks(
      projectPath,
      'seed-document',
      'seed.txt',
      ['seed'],
      { vectors: [vector], embeddingSpace: space },
    )).resolves.toEqual({ success: true, chunkCount: 1 })

    const db = await getConnection(projectPath)
    const registry = await getEmbeddingSpaces(projectPath)
    const active = registry.spaces.find(item => item.generation === registry.activeGeneration)!
    const activeTable = await db.openTable(active.tableName)
    const [template] = await activeTable.query().toArray()
    await db.createTable('chunks__space_99', [{
      ...(template as Record<string, unknown>),
      id: 'embedding-only-chunk',
      docId: 'embedding-only-document',
      fileName: 'crashed.txt',
      text: '只写入了向量代际',
      vector,
      chunkIndex: 0,
      totalChunks: 1,
      importedAt: '2026-08-29T00:00:00.000Z',
      corpusKind: 'reference',
    }], { schema: await activeTable.schema() })
    closeConnection(projectPath)

    await expect(getDocumentIntegrity(projectPath, 'embedding-only-document')).resolves.toMatchObject({
      docId: 'embedding-only-document',
      complete: false,
      chunkCount: 0,
    })
    await expect(removeDocument(projectPath, 'embedding-only-document')).resolves.toBe(true)

    const reopened = await getConnection(projectPath)
    expect(await (await reopened.openTable('chunks__space_99')).query()
      .filter("`docId` = 'embedding-only-document'").toArray()).toEqual([])
    await expect(getDocumentIntegrity(projectPath, 'embedding-only-document')).resolves.toBeNull()
  })

  it.each([
    ['重复', 0],
    ['缺口', 2],
  ])('完整性检查拒绝 embedding 代际的%s chunk index', async (_label, corruptIndex) => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-generation-index-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const vector = [0.1, 0.2, 0.3, 0.4]
    const space = { modelFingerprint: 'test/generation-index', distanceMetric: 'l2' }
    await expect(addChunks(
      projectPath,
      'indexed-document',
      'indexed.txt',
      ['first', 'second'],
      { vectors: [vector, vector], embeddingSpace: space },
    )).resolves.toEqual({ success: true, chunkCount: 2 })

    const db = await getConnection(projectPath)
    const registry = await getEmbeddingSpaces(projectPath)
    const active = registry.spaces.find(item => item.generation === registry.activeGeneration)!
    const table = await db.openTable(active.tableName)
    const rows = await table.query().filter("`docId` = 'indexed-document'").toArray()
    await table.delete("`docId` = 'indexed-document'")
    await table.add(rows.map((row, index) => ({
      ...(row as Record<string, unknown>),
      vector,
      chunkIndex: index === 1 ? corruptIndex : 0,
    })))
    closeConnection(projectPath)

    await expect(getDocumentIntegrity(projectPath, 'indexed-document')).resolves.toMatchObject({
      complete: false,
      embeddingGenerations: [expect.objectContaining({
        generation: active.generation,
        chunkCount: 2,
        complete: false,
      })],
    })
  })

  it('removeDocument 在任一物理代际仍有残留时返回 false，重试后达到全代际零行', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-remove-postcondition-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const vector = [0.1, 0.2, 0.3, 0.4]
    const space = { modelFingerprint: 'test/remove-postcondition', distanceMetric: 'l2' }
    await expect(addChunks(
      projectPath,
      'postcondition-document',
      'postcondition.txt',
      ['must be removed everywhere'],
      { vectors: [vector], embeddingSpace: space },
    )).resolves.toEqual({ success: true, chunkCount: 1 })

    const db = await getConnection(projectPath)
    const registry = await getEmbeddingSpaces(projectPath)
    const active = registry.spaces.find(item => item.generation === registry.activeGeneration)!
    const originalOpenTable = db.openTable
    let skippedDelete = false
    vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
      const table = await Reflect.apply(originalOpenTable, db, args)
      if (!skippedDelete && String(args[0]) === active.tableName) {
        skippedDelete = true
        vi.spyOn(table, 'delete').mockResolvedValue({ version: 0 })
      }
      return table
    })

    await expect(removeDocument(projectPath, 'postcondition-document')).resolves.toBe(false)
    vi.restoreAllMocks()
    await expect(getDocumentIntegrity(projectPath, 'postcondition-document')).resolves.toMatchObject({
      complete: true,
      chunkCount: 1,
      embeddingGenerations: [expect.objectContaining({ chunkCount: 1, complete: true })],
    })
    await expect(removeDocument(projectPath, 'postcondition-document')).resolves.toBe(true)
    await expect(getDocumentIntegrity(projectPath, 'postcondition-document')).resolves.toBeNull()
  })

  it('非活跃代只补到一半时，已有的段对得上就算完整；对不上的仍判定不完整', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-all-generations-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const oldIdentity = { modelFingerprint: 'test/all-generations-old', distanceMetric: 'l2' }
    const nextIdentity = { modelFingerprint: 'test/all-generations-next', distanceMetric: 'l2' }
    const oldVector = [0.1, 0.2, 0.3, 0.4]
    const nextVector = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6]
    await expect(addChunks(
      projectPath,
      'multi-generation-document',
      'multi-generation.txt',
      ['first', 'second'],
      { vectors: [oldVector, oldVector], embeddingSpace: oldIdentity },
    )).resolves.toEqual({ success: true, chunkCount: 2 })
    expect(await rebuildWithVector(projectPath, nextIdentity, nextVector)).toEqual({ embedded: 2, missing: 0 })

    const db = await getConnection(projectPath)
    const registry = await getEmbeddingSpaces(projectPath)
    const inactive = registry.spaces.find(item => item.status === 'inactive')!
    const active = registry.spaces.find(item => item.generation === registry.activeGeneration)!
    const inactiveTable = await db.openTable(inactive.tableName)
    const inactiveRows = await inactiveTable.query()
      .filter("`docId` = 'multi-generation-document'").toArray()
    await inactiveTable.delete(`id = '${String((inactiveRows[1] as { id: unknown }).id)}'`)
    await expect(getDocumentIntegrity(projectPath, 'multi-generation-document')).resolves.toMatchObject({
      complete: true,
      embeddingGenerations: expect.arrayContaining([expect.objectContaining({ generation: inactive.generation, chunkCount: 1, complete: true })]),
    })
    await inactiveTable.update({ where: `id = '${String((inactiveRows[0] as { id: unknown }).id)}'`, values: { text: 'changed' } })

    await expect(getDocumentIntegrity(projectPath, 'multi-generation-document')).resolves.toMatchObject({
      complete: false,
      embeddingGenerations: expect.arrayContaining([
        expect.objectContaining({ generation: inactive.generation, chunkCount: 1, complete: false }),
        expect.objectContaining({ generation: active.generation, chunkCount: 2, complete: true }),
      ]),
    })
  })

  it('安全登记缺少元数据的旧 2048 维 chunks 表并保持可检索', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-legacy-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const legacyVector = Array.from({ length: 2048 }, (_, index) => index / 2048)
    const db = await getConnection(projectPath)
    const legacySchema = new ArrowSchema([
      new Field('id', new Utf8()),
      new Field('docId', new Utf8()),
      new Field('fileName', new Utf8()),
      new Field('chapterNumber', new Int32(), true),
      new Field('chapterTitle', new Utf8(), true),
      new Field('text', new Utf8()),
      new Field('vector', new ArrowFixedSizeList(2048, new Field('item', new Float32())), true),
      new Field('chunkIndex', new Int32()),
      new Field('totalChunks', new Int32()),
      new Field('importedAt', new Utf8()),
    ])
    await db.createTable('chunks', [{
      id: 'legacy-chunk',
      docId: 'legacy-document',
      fileName: 'legacy.txt',
      chapterNumber: null,
      chapterTitle: null,
      text: '旧知识库正文',
      vector: legacyVector,
      chunkIndex: 0,
      totalChunks: 1,
      importedAt: '2026-01-01T00:00:00.000Z',
    }], { schema: legacySchema })
    const legacyDocumentSchema = new ArrowSchema([
      new Field('id', new Utf8()),
      new Field('fileName', new Utf8()),
      new Field('importedAt', new Utf8()),
      new Field('chunkCount', new Int32()),
      new Field('filePath', new Utf8()),
    ])
    await db.createTable('documents', [{
      id: 'legacy-document',
      fileName: 'legacy.txt',
      importedAt: '2026-01-01T00:00:00.000Z',
      chunkCount: 1,
      filePath: '',
    }], { schema: legacyDocumentSchema })

    await expect(getEmbeddingSpaces(projectPath)).resolves.toEqual({
      version: 1,
      activeGeneration: 0,
      spaces: [expect.objectContaining({
        generation: 0,
        tableName: 'chunks',
        modelFingerprint: 'legacy:unknown',
        vectorDimension: 2048,
        status: 'active',
      })],
    })
    await expect(search(projectPath, '旧知识库')).resolves.toEqual([
      expect.objectContaining({ fileName: 'legacy.txt', text: '旧知识库正文' }),
    ])
    await expect(listDocuments(projectPath)).resolves.toEqual([
      expect.objectContaining({ id: 'legacy-document', corpusKind: 'unknown' }),
    ])
    await expect(getDocumentIntegrity(projectPath, 'legacy-document')).resolves.toMatchObject({
      corpusKind: 'unknown',
      complete: true,
      chunkCount: 1,
    })
    expect((await db.tableNames()).sort()).toEqual(['chunks', 'documents'])
  })

  it.each([
    ['空向量', [[], Array.from({ length: 768 }, () => 0)]],
    ['缺少一个批次结果', [Array.from({ length: 768 }, () => 0)]],
    ['null 向量', [null, Array.from({ length: 768 }, () => 0)]],
    ['null 元素', [Array.from({ length: 768 }, (_, index) => index === 3 ? null : 0), Array.from({ length: 768 }, () => 0)]],
    ['存成单精度会溢出的元素', [Array.from({ length: 768 }, (_, index) => index === 3 ? 1e39 : 0), Array.from({ length: 768 }, () => 0)]],
    ['NaN 元素', [Array.from({ length: 768 }, (_, index) => index === 3 ? Number.NaN : 0), Array.from({ length: 768 }, () => 0)]],
    ['Infinity 元素', [Array.from({ length: 768 }, (_, index) => index === 3 ? Number.POSITIVE_INFINITY : 0), Array.from({ length: 768 }, () => 0)]],
    ['同批次维度不一致', [Array.from({ length: 768 }, () => 0), Array.from({ length: 1024 }, () => 0)]],
  ])('在写入 Arrow 前拒绝%s，并且不留下错误维度的表', async (_label, invalidVectors) => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-invalid-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)

    const invalid = await addChunks(
      projectPath,
      'invalid-document',
      'invalid.txt',
      ['第一块', '第二块'],
      { vectors: invalidVectors as unknown as number[][], embeddingSpace: TEST_SPACE },
    )

    expect(invalid.success).toBe(false)
    expect(invalid.error).toBe('EMBEDDING_RESPONSE_INVALID')

    const valid = await addChunks(
      projectPath,
      'valid-document',
      'valid.txt',
      ['合法向量'],
      { vectors: [Array.from({ length: 768 }, (_, index) => index / 768)], embeddingSpace: TEST_SPACE },
    )

    expect(valid).toEqual({ success: true, chunkCount: 1 })
  })

  it('模型或维度变化要求显式重建，并在拒绝前保持旧代际 active', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-generation-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const oldSpace = { modelFingerprint: 'test/embedding-768', distanceMetric: 'l2' }
    const newSpace = { modelFingerprint: 'test/embedding-1024', distanceMetric: 'l2' }
    const oldVector = Array.from({ length: 768 }, (_, index) => index / 768)
    const newVector = Array.from({ length: 1024 }, (_, index) => index / 1024)

    expect(await addChunks(
      projectPath,
      'old-document',
      'old.txt',
      ['旧代际正文'],
      { vectors: [oldVector], embeddingSpace: oldSpace },
    )).toEqual({ success: true, chunkCount: 1 })

    const beforeRegistry = await getEmbeddingSpaces(projectPath)
    const db = await getConnection(projectPath)
    const beforeTableNames = await db.tableNames()
    const beforeChunkCount = await (await db.openTable('chunks')).countRows()

    const mismatch = await addChunks(
      projectPath,
      'new-document',
      'new.txt',
      ['新代际正文'],
      { vectors: [newVector], embeddingSpace: newSpace },
    )

    expect(mismatch).toMatchObject({ success: false, chunkCount: 0, error: 'EMBEDDING_SPACE_REINDEX_REQUIRED' })
    const registry = await getEmbeddingSpaces(projectPath)
    const [first] = registry.spaces
    expect(registry).toEqual(beforeRegistry)
    expect(first).toMatchObject({ vectorDimension: 768, status: 'active', ...oldSpace })
    expect(await db.tableNames()).toEqual(beforeTableNames)
    expect(await (await db.openTable('chunks')).countRows()).toBe(beforeChunkCount)

    await expect(search(projectPath, '旧代际', { queryVector: oldVector, embeddingSpace: oldSpace }, 5)).resolves.toEqual([
      expect.objectContaining({ fileName: 'old.txt' }),
    ])
  })

  it('同一维度但不同模型身份同样要求显式重建，不会混写同一表', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-model-conflict-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const oldSpace = { modelFingerprint: 'test/model-a', distanceMetric: 'l2' }
    const newSpace = { modelFingerprint: 'test/model-b', distanceMetric: 'l2' }
    const vector = Array.from({ length: 768 }, (_, index) => index / 768)
    expect(await addChunks(
      projectPath,
      'model-a-document',
      'model-a.txt',
      ['模型 A 正文'],
      { vectors: [vector], embeddingSpace: oldSpace },
    )).toEqual({ success: true, chunkCount: 1 })
    const before = await getEmbeddingSpaces(projectPath)

    await expect(addChunks(
      projectPath,
      'model-b-document',
      'model-b.txt',
      ['模型 B 正文'],
      { vectors: [vector], embeddingSpace: newSpace },
    )).resolves.toMatchObject({ success: false, error: 'EMBEDDING_SPACE_REINDEX_REQUIRED' })
    expect(await getEmbeddingSpaces(projectPath)).toEqual(before)
    await expect(search(projectPath, '模型 A', { queryVector: vector, embeddingSpace: oldSpace }, 5)).resolves.toEqual([
      expect.objectContaining({ fileName: 'model-a.txt' }),
    ])
  })

  it('显式回填完整验证新空间后才切换 active，旧表仍保留', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-rebuild-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const oldSpace = { modelFingerprint: 'test/embedding-old', distanceMetric: 'l2' }
    const rebuiltSpace = { modelFingerprint: 'test/embedding-rebuilt', distanceMetric: 'l2' }
    const oldVector = Array.from({ length: 768 }, (_, index) => index / 768)

    expect(await addChunks(
      projectPath,
      'document',
      'chapter.txt',
      ['第一块正文', '第二块正文'],
      { vectors: [oldVector, oldVector], embeddingSpace: oldSpace },
    )).toEqual({ success: true, chunkCount: 2 })

    const before = await getEmbeddingSpaces(projectPath)
    const rebuiltVector = Array.from({ length: 1024 }, (_, index) => index / 1024)
    expect(await rebuildWithVector(projectPath, rebuiltSpace, rebuiltVector)).toEqual({ embedded: 2, missing: 0 })

    const after = await getEmbeddingSpaces(projectPath)
    const oldGeneration = after.spaces.find(space => space.generation === before.activeGeneration)!
    const activeGeneration = after.spaces.find(space => space.generation === after.activeGeneration)!
    expect(oldGeneration).toMatchObject({ status: 'inactive', vectorDimension: 768, ...oldSpace })
    expect(activeGeneration).toMatchObject({ status: 'active', vectorDimension: 1024, ...rebuiltSpace })
    expect(activeGeneration.tableName).not.toBe(oldGeneration.tableName)
    expect(await (await getConnection(projectPath)).tableNames()).toEqual(expect.arrayContaining([
      'chunks', oldGeneration.tableName, activeGeneration.tableName,
    ]))
    await expect(search(projectPath, '第一块', { queryVector: rebuiltVector, embeddingSpace: rebuiltSpace }, 5)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ fileName: 'chapter.txt', text: '第一块正文' }),
    ]))
  })

  it('候选空间含孤儿或重复块时不切换 active', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-incomplete-candidate-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const oldSpace = { modelFingerprint: 'test/complete-old', distanceMetric: 'l2' }
    const candidateIdentity = { modelFingerprint: 'test/complete-candidate', distanceMetric: 'l2' }
    const oldVector = Array.from({ length: 768 }, (_, index) => index / 768)
    const candidateVector = Array.from({ length: 1024 }, (_, index) => index / 1024)
    expect(await addChunks(
      projectPath,
      'old-document',
      'old.txt',
      ['旧空间正文'],
      { vectors: [oldVector], embeddingSpace: oldSpace },
    )).toEqual({ success: true, chunkCount: 1 })

    const db = await getConnection(projectPath)
    const before = await getEmbeddingSpaces(projectPath)
    const canonicalRows = await (await db.openTable('chunks')).query().toArray()
    const candidate = {
      generation: 2,
      tableName: 'chunks__space_2',
      modelFingerprint: candidateIdentity.modelFingerprint,
      vectorDimension: 1024,
      distanceMetric: 'l2',
      status: 'building' as const,
      createdAt: new Date().toISOString(),
    }
    const candidateSchema = new ArrowSchema([
      new Field('id', new Utf8()),
      new Field('docId', new Utf8()),
      new Field('fileName', new Utf8()),
      new Field('chapterNumber', new Int32(), true),
      new Field('chapterTitle', new Utf8(), true),
      new Field('text', new Utf8()),
      new Field('vector', new ArrowFixedSizeList(1024, new Field('item', new Float32())), false),
      new Field('chunkIndex', new Int32()),
      new Field('totalChunks', new Int32()),
      new Field('importedAt', new Utf8()),
      new Field('corpusKind', new Utf8()),
    ])
    await db.createTable(candidate.tableName, [
      ...canonicalRows.map(row => ({ ...(row as Record<string, unknown>), vector: candidateVector })),
      {
        id: 'orphan-chunk',
        docId: 'orphan-document',
        fileName: 'orphan.txt',
        chapterNumber: null,
        chapterTitle: null,
        text: '不属于 canonical 的孤儿向量',
        vector: candidateVector,
        chunkIndex: 0,
        totalChunks: 1,
        importedAt: '2026-07-26T00:00:00.000Z',
        corpusKind: 'unknown',
      },
    ], { schema: candidateSchema })
    fs.writeFileSync(path.join(projectPath, '.ai-novel', 'embedding-spaces.json'), `${JSON.stringify({
      ...before,
      spaces: [...before.spaces, candidate],
    }, null, 2)}\n`, 'utf8')

    await expect(addChunks(projectPath, 'new-document', 'new.txt', ['新正文'], {
      vectors: [candidateVector],
      embeddingSpace: candidateIdentity,
    })).resolves.toEqual({ success: true, chunkCount: 1 })

    const after = await getEmbeddingSpaces(projectPath)
    expect(after.activeGeneration).toBe(before.activeGeneration)
    expect(after.spaces.find(space => space.generation === candidate.generation)).toMatchObject({ status: 'building' })
    expect(await (await db.openTable(candidate.tableName)).countRows()).toBe(3)
  })

  it('向在用的代追加后写规范表失败时补偿本次 docId，旧表、registry、docs 与 canonical 不变', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-rollback-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const space = { modelFingerprint: 'test/rollback', distanceMetric: 'l2' }
    const vector = Array.from({ length: 768 }, (_, index) => index / 768)
    expect(await addChunks(
      projectPath,
      'old-document',
      'old.txt',
      ['旧正文'],
      { vectors: [vector], embeddingSpace: space },
    )).toEqual({ success: true, chunkCount: 1 })

    const db = await getConnection(projectPath)
    const beforeRegistry = await getEmbeddingSpaces(projectPath)
    const beforeTables = await db.tableNames()
    const beforeCanonicalRows = await (await db.openTable('chunks')).countRows()
    const beforeDocumentRows = await (await db.openTable('documents')).countRows()
    const activeTable = beforeRegistry.spaces.find(item => item.generation === beforeRegistry.activeGeneration)!.tableName
    const beforeVectorRows = await (await db.openTable(activeTable)).countRows()
    failNthTableOpen(db, 'chunks', 2, 'injected canonical append failure')

    await expect(addChunks(
      projectPath,
      'new-document',
      'new.txt',
      ['不得遗留的新正文'],
      { vectors: [vector], embeddingSpace: space },
    )).resolves.toMatchObject({ success: false, chunkCount: 0, error: 'KNOWLEDGE_BASE_OPERATION_FAILED' })
    vi.restoreAllMocks()

    expect(await getEmbeddingSpaces(projectPath)).toEqual(beforeRegistry)
    expect(await db.tableNames()).toEqual(beforeTables)
    expect(await (await db.openTable('chunks')).countRows()).toBe(beforeCanonicalRows)
    expect(await (await db.openTable('documents')).countRows()).toBe(beforeDocumentRows)
    expect(await (await db.openTable(activeTable)).countRows()).toBe(beforeVectorRows)
    await expect(search(projectPath, '旧正文', { queryVector: vector, embeddingSpace: space }, 5)).resolves.toEqual([
      expect.objectContaining({ fileName: 'old.txt', text: '旧正文' }),
    ])
  })

  it.each([
    ['document info', (db: VectorConnection) => failCreateTableAfterSuccess(db, 'documents', 'injected document info failure')],
    ['canonical append', (db: VectorConnection) => failCreateTableAfterSuccess(db, 'chunks', 'injected canonical append failure')],
    ['final verification', (db: VectorConnection) => failNthTableOpen(db, 'chunks', 1, 'injected final verification failure')],
  ])('首次向量导入在 %s 失败后删除本次新建代际并可复用同一 generation', async (_stage, injectFailure) => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-orphan-first-import-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const db = await getConnection(projectPath)
    const space = { modelFingerprint: 'test/orphan-first-import', distanceMetric: 'l2' }
    const vector = Array.from({ length: 768 }, (_, index) => index / 768)
    injectFailure(db)

    await expect(addChunks(
      projectPath,
      'failed-document',
      'failed.txt',
      ['不得残留的首次导入'],
      { vectors: [vector], embeddingSpace: space },
    )).resolves.toMatchObject({ success: false, chunkCount: 0 })
    vi.restoreAllMocks()

    const tableNamesAfterFailure = await db.tableNames()
    expect(embeddingTableNames(tableNamesAfterFailure)).toEqual([])
    expect(fs.existsSync(path.join(projectPath, '.ai-novel', 'embedding-spaces.json'))).toBe(false)
    if (tableNamesAfterFailure.includes('documents')) {
      expect(await (await db.openTable('documents')).countRows()).toBe(0)
    }
    if (tableNamesAfterFailure.includes('chunks')) {
      expect(await (await db.openTable('chunks')).countRows()).toBe(0)
    }

    await expect(addChunks(
      projectPath,
      'successful-document',
      'successful.txt',
      ['重试成功正文'],
      { vectors: [vector], embeddingSpace: space },
    )).resolves.toEqual({ success: true, chunkCount: 1 })
    await expect(getEmbeddingSpaces(projectPath)).resolves.toMatchObject({
      activeGeneration: 1,
      spaces: [expect.objectContaining({ generation: 1, tableName: 'chunks__space_1', status: 'active' })],
    })
  })

  it('createTable 内部创建代际后失败时清理本次表并让重试复用同一 generation', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-create-owned-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const db = await getConnection(projectPath)
    const space = { modelFingerprint: 'test/create-owned', distanceMetric: 'l2' }
    const vector = Array.from({ length: 768 }, (_, index) => index / 768)
    failCreateTableAfterSuccess(db, 'chunks__space_1', 'injected createTable internal failure')

    await expect(addChunks(
      projectPath,
      'failed-document',
      'failed.txt',
      ['不得留下孤儿代际'],
      { vectors: [vector], embeddingSpace: space },
    )).resolves.toMatchObject({
      success: false,
      chunkCount: 0,
      error: 'KNOWLEDGE_BASE_OPERATION_FAILED',
    })
    vi.restoreAllMocks()

    expect(embeddingTableNames(await db.tableNames())).toEqual([])
    await expect(addChunks(
      projectPath,
      'successful-document',
      'successful.txt',
      ['重试成功正文'],
      { vectors: [vector], embeddingSpace: space },
    )).resolves.toEqual({ success: true, chunkCount: 1 })
    expect((await getEmbeddingSpaces(projectPath)).spaces).toEqual([
      expect.objectContaining({ generation: 1, tableName: 'chunks__space_1', status: 'active' }),
    ])
  })

  it('安全复用未登记的空物理代际目录，不轮换 generation', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-empty-orphan-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const orphanDirectory = path.join(projectPath, '.ai-novel', 'lancedb', 'chunks__space_1.lance')
    fs.mkdirSync(orphanDirectory, { recursive: true })
    const vector = Array.from({ length: 768 }, (_, index) => index / 768)

    await expect(addChunks(
      projectPath,
      'document',
      'document.txt',
      ['空孤儿目录后的成功正文'],
      { vectors: [vector], embeddingSpace: { modelFingerprint: 'test/empty-orphan', distanceMetric: 'l2' } },
    )).resolves.toEqual({ success: true, chunkCount: 1 })

    expect((await getEmbeddingSpaces(projectPath)).spaces).toEqual([
      expect.objectContaining({ generation: 1, tableName: 'chunks__space_1', status: 'active' }),
    ])
  })

  it('保留未登记的非空物理代际目录并在重试时拒绝覆盖而非继续轮换', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-foreign-orphan-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const orphanDirectory = path.join(projectPath, '.ai-novel', 'lancedb', 'chunks__space_1.lance')
    const markerPath = path.join(orphanDirectory, 'unknown-data')
    fs.mkdirSync(orphanDirectory, { recursive: true })
    fs.writeFileSync(markerPath, 'must-not-delete', 'utf8')
    const vector = Array.from({ length: 768 }, (_, index) => index / 768)

    for (const attempt of [1, 2]) {
      await expect(addChunks(
        projectPath,
        `document-${attempt}`,
        `document-${attempt}.txt`,
        [`不得覆盖的正文 ${attempt}`],
        { vectors: [vector], embeddingSpace: { modelFingerprint: 'test/foreign-orphan', distanceMetric: 'l2' } },
      )).resolves.toMatchObject({
        success: false,
        chunkCount: 0,
        error: 'EMBEDDING_SPACE_UNREGISTERED_DATA',
      })
    }

    expect(fs.readFileSync(markerPath, 'utf8')).toBe('must-not-delete')
    expect(embeddingTableNames(await (await getConnection(projectPath)).tableNames())).toEqual(['chunks__space_1'])
    expect(fs.existsSync(path.join(projectPath, '.ai-novel', 'lancedb', 'chunks__space_2.lance'))).toBe(false)
  })

  it('首次导入 registry 原子写重复失败不堆积孤儿表或跳 generation', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-orphan-registry-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const db = await getConnection(projectPath)
    const space = { modelFingerprint: 'test/orphan-registry', distanceMetric: 'l2' }
    const vector = Array.from({ length: 768 }, (_, index) => index / 768)
    const createTableSpy = vi.spyOn(db, 'createTable')
    const originalRename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('embedding-spaces.json')) throw new Error('injected registry persistence failure')
      return originalRename(from, to)
    })

    for (const attempt of [1, 2]) {
      await expect(addChunks(
        projectPath,
        `failed-document-${attempt}`,
        `failed-${attempt}.txt`,
        [`失败正文 ${attempt}`],
        { vectors: [vector], embeddingSpace: space },
      )).resolves.toMatchObject({ success: false, chunkCount: 0, error: 'KNOWLEDGE_BASE_OPERATION_FAILED' })
      const tableNames = await db.tableNames()
      expect(embeddingTableNames(tableNames)).toEqual([])
      expect(await (await db.openTable('documents')).countRows()).toBe(0)
      expect(await (await db.openTable('chunks')).countRows()).toBe(0)
      expect(fs.existsSync(path.join(projectPath, '.ai-novel', 'embedding-spaces.json'))).toBe(false)
    }

    expect(createTableSpy.mock.calls
      .map(call => String(call[0]))
      .filter(tableName => tableName.startsWith('chunks__space_')))
      .toEqual(['chunks__space_1', 'chunks__space_1'])
    vi.restoreAllMocks()

    await expect(addChunks(
      projectPath,
      'successful-document',
      'successful.txt',
      ['最终重试正文'],
      { vectors: [vector], embeddingSpace: space },
    )).resolves.toEqual({ success: true, chunkCount: 1 })
    expect((await getEmbeddingSpaces(projectPath)).activeGeneration).toBe(1)
  })

  it('显式重建新代际 registry 写入重复失败时不建新表并保留旧 active', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-orphan-update-registry-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const oldSpace = { modelFingerprint: 'test/orphan-update-old', distanceMetric: 'l2' }
    const newSpace = { modelFingerprint: 'test/orphan-update-new', distanceMetric: 'l2' }
    const oldVector = Array.from({ length: 768 }, (_, index) => index / 768)
    const newVector = Array.from({ length: 1536 }, (_, index) => index / 1536)
    expect(await addChunks(
      projectPath,
      'document',
      'document.txt',
      ['需要回填的正文'],
      { vectors: [oldVector], embeddingSpace: oldSpace },
    )).toEqual({ success: true, chunkCount: 1 })

    const db = await getConnection(projectPath)
    const beforeRegistry = await getEmbeddingSpaces(projectPath)
    const beforeTables = (await db.tableNames()).slice().sort()
    const oldActive = beforeRegistry.spaces.find(space => space.generation === beforeRegistry.activeGeneration)!
    const oldVectorRows = await (await db.openTable(oldActive.tableName)).countRows()
    const canonicalRows = await (await db.openTable('chunks')).query().toArray()
    const createTableSpy = vi.spyOn(db, 'createTable')
    const originalRename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('embedding-spaces.json')) throw new Error('injected update registry failure')
      return originalRename(from, to)
    })

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(rebuildWithVector(projectPath, newSpace, newVector)).rejects.toThrow('injected update registry failure')
      expect((await db.tableNames()).slice().sort()).toEqual(beforeTables)
      expect(await getEmbeddingSpaces(projectPath)).toEqual(beforeRegistry)
      expect(await (await db.openTable(oldActive.tableName)).countRows()).toBe(oldVectorRows)
      expect(await (await db.openTable('chunks')).countRows()).toBe(canonicalRows.length)
    }

    expect(createTableSpy.mock.calls
      .map(call => String(call[0]))
      .filter(tableName => tableName.startsWith('chunks__space_')))
      .toEqual([])
    vi.restoreAllMocks()

    expect(await rebuildWithVector(projectPath, newSpace, newVector)).toEqual({ embedded: 1, missing: 0 })
    await expect(getEmbeddingSpaces(projectPath)).resolves.toMatchObject({
      activeGeneration: 2,
      spaces: expect.arrayContaining([
        expect.objectContaining({ generation: 1, status: 'inactive' }),
        expect.objectContaining({ generation: 2, tableName: 'chunks__space_2', status: 'active' }),
      ]),
    })
  })

  it('向量表里多出一行没有向量的段落时，不当作完整，改为整库重建', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-extra-empty-row-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const vector = Array.from({ length: 8 }, (_, index) => index / 8)
    expect(await addChunks(projectPath, 'document', 'document.txt', ['灯塔旧事'], { vectors: [vector], embeddingSpace: TEST_SPACE })).toEqual({ success: true, chunkCount: 1 })
    const db = await getConnection(projectPath)
    const table = await db.openTable('chunks__space_1')
    const [row] = await table.query().toArray()
    const schema = new ArrowSchema((await table.schema()).fields.map(field => field.name === 'vector'
      ? new Field('vector', new ArrowFixedSizeList(8, new Field('item', new Float32())), true)
      : field))
    table.close()
    await db.dropTable('chunks__space_1')
    await db.createTable('chunks__space_1', [{ ...row, vector }, { ...row, id: 'extra', vector: null }], { schema })

    expect(await openEmbeddingRebuild(projectPath, TEST_SPACE, vector.length)).toMatchObject({ space: { generation: 2, status: 'building' }, total: 1, missing: [expect.any(String)] })
  })

  it('显式重建最终验证失败时旧 active 照用，已算好的留着，重试不再重算', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-orphan-update-verify-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const oldSpace = { modelFingerprint: 'test/orphan-verify-old', distanceMetric: 'l2' }
    const newSpace = { modelFingerprint: 'test/orphan-verify-new', distanceMetric: 'l2' }
    const oldVector = Array.from({ length: 768 }, (_, index) => index / 768)
    const newVector = Array.from({ length: 1024 }, (_, index) => index / 1024)
    expect(await addChunks(
      projectPath,
      'document',
      'document.txt',
      ['验证失败正文'],
      { vectors: [oldVector], embeddingSpace: oldSpace },
    )).toEqual({ success: true, chunkCount: 1 })

    const db = await getConnection(projectPath)
    const beforeRegistry = await getEmbeddingSpaces(projectPath)
    const openTable = db.openTable
    vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
      const table = await Reflect.apply(openTable, db, args)
      if (String(args[0]) === 'chunks__space_2') vi.spyOn(table, 'search').mockImplementation(() => { throw new Error('injected update final verification failure') })
      return table
    })

    await expect(rebuildWithVector(projectPath, newSpace, newVector)).rejects.toThrow('injected update final verification failure')
    vi.restoreAllMocks()
    const interrupted = await getEmbeddingSpaces(projectPath)
    expect(interrupted.activeGeneration).toBe(beforeRegistry.activeGeneration)
    expect(interrupted.spaces).toEqual([...beforeRegistry.spaces, expect.objectContaining({ ...newSpace, generation: 2, status: 'building' })])

    expect(await rebuildWithVector(projectPath, newSpace, newVector)).toEqual({ embedded: 0, missing: 0 })
    expect((await getEmbeddingSpaces(projectPath)).activeGeneration).toBe(2)
  })

  it('旧版 chunks 表（generation: 0）中的纯字词行不误判为损坏，升级后仍成立，非空非法向量仍判不完整', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-legacy-null-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const legacyVector = Array.from({ length: 8 }, (_, index) => (index + 1) / 8)
    const db = await getConnection(projectPath)
    const legacySchema = new ArrowSchema([
      new Field('id', new Utf8()),
      new Field('docId', new Utf8()),
      new Field('fileName', new Utf8()),
      new Field('chapterNumber', new Int32(), true),
      new Field('chapterTitle', new Utf8(), true),
      new Field('text', new Utf8()),
      new Field('vector', new ArrowFixedSizeList(8, new Field('item', new Float32())), true),
      new Field('chunkIndex', new Int32()),
      new Field('totalChunks', new Int32()),
      new Field('importedAt', new Utf8()),
    ])
    const chunksTable = await db.createTable('chunks', [{
      id: 'legacy-chunk',
      docId: 'legacy-document',
      fileName: 'legacy.txt',
      chapterNumber: null,
      chapterTitle: null,
      text: '旧版向量正文',
      vector: legacyVector,
      chunkIndex: 0,
      totalChunks: 1,
      importedAt: '2026-01-01T00:00:00.000Z',
    }], { schema: legacySchema })
    chunksTable.close()
    const docsTable = await db.createTable('documents', [{
      id: 'legacy-document',
      fileName: 'legacy.txt',
      importedAt: '2026-01-01T00:00:00.000Z',
      chunkCount: 1,
      filePath: '',
    }], {
      schema: new ArrowSchema([
        new Field('id', new Utf8()),
        new Field('fileName', new Utf8()),
        new Field('importedAt', new Utf8()),
        new Field('chunkCount', new Int32()),
        new Field('filePath', new Utf8()),
      ]),
    })
    docsTable.close()

    expect(await addChunks(
      projectPath,
      'fts-in-legacy',
      'fts-in-legacy.txt',
      ['老作品中的纯字词备份'],
      undefined,
      undefined,
      { corpusKind: 'project-knowledge' },
    )).toEqual({ success: true, chunkCount: 1 })
    await expect(getDocumentIntegrity(projectPath, 'fts-in-legacy')).resolves.toMatchObject({
      docId: 'fts-in-legacy',
      chunkCount: 1,
      complete: true,
      embeddingGenerations: [expect.objectContaining({
        generation: 0,
        tableName: 'chunks',
        status: 'active',
        chunkCount: 0,
        complete: true,
      })],
    })

    const openedChunks = await db.openTable('chunks')
    const openedDocs = await db.openTable('documents')
    try {
      await openedDocs.add([{
        id: 'corrupt-legacy-vec',
        fileName: 'corrupt.txt',
        importedAt: '2026-01-01T00:00:00.000Z',
        chunkCount: 1,
        filePath: '',
        corpusKind: 'project-knowledge',
      }])
      await openedChunks.add([{
        id: 'corrupt-legacy-chunk',
        docId: 'corrupt-legacy-vec',
        fileName: 'corrupt.txt',
        chapterNumber: null,
        chapterTitle: null,
        text: '含 NaN 的坏向量',
        vector: [Number.NaN, 0, 0, 0, 0, 0, 0, 0],
        chunkIndex: 0,
        totalChunks: 1,
        importedAt: '2026-01-01T00:00:00.000Z',
        corpusKind: 'project-knowledge',
      }])
    } finally {
      openedChunks.close()
      openedDocs.close()
    }
    await expect(getDocumentIntegrity(projectPath, 'corrupt-legacy-vec')).resolves.toMatchObject({
      docId: 'corrupt-legacy-vec',
      chunkCount: 1,
      complete: false,
      embeddingGenerations: [expect.objectContaining({
        generation: 0,
        tableName: 'chunks',
        chunkCount: 1,
        complete: false,
      })],
    })
    expect(await removeDocument(projectPath, 'corrupt-legacy-vec')).toBe(true)

    const upgradedSpace = { modelFingerprint: 'test/upgraded-from-legacy', distanceMetric: 'l2' }
    const upgradedVector = Array.from({ length: 16 }, (_, index) => (index + 1) / 16)
    expect(await rebuildWithVector(projectPath, upgradedSpace, upgradedVector)).toEqual({ embedded: 2, missing: 0 })
    expect(await addChunks(
      projectPath,
      'fts-after-upgrade',
      'fts-after-upgrade.txt',
      ['升级后的纯字词备份'],
      undefined,
      undefined,
      { corpusKind: 'project-knowledge' },
    )).toEqual({ success: true, chunkCount: 1 })
    await expect(getDocumentIntegrity(projectPath, 'fts-after-upgrade')).resolves.toMatchObject({
      docId: 'fts-after-upgrade',
      chunkCount: 1,
      complete: true,
      embeddingGenerations: expect.arrayContaining([
        expect.objectContaining({ generation: 0, tableName: 'chunks', status: 'inactive', chunkCount: 0, complete: true }),
        expect.objectContaining({ generation: 1, tableName: 'chunks__space_1', status: 'active', chunkCount: 0, complete: true }),
      ]),
    })
    await expect(getDocumentIntegrity(projectPath, 'fts-in-legacy')).resolves.toMatchObject({
      docId: 'fts-in-legacy',
      chunkCount: 1,
      complete: true,
      embeddingGenerations: expect.arrayContaining([
        expect.objectContaining({ generation: 0, tableName: 'chunks', status: 'inactive', chunkCount: 0, complete: true }),
        expect.objectContaining({ generation: 1, tableName: 'chunks__space_1', status: 'active', chunkCount: 1, complete: true }),
      ]),
    })
  })

  it('旧单表布局重索引时保留未改分块的既有向量，变更分块可被缺向量检测并原表补全', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-legacy-reindex-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const root = getProjectDataRoot(projectPath)
    const identity = { modelFingerprint: 'openai|https://embedding.example/v1|legacy-single', distanceMetric: 'l2' }
    const db = await getConnection(projectPath)
    const legacySchema = new ArrowSchema([
      new Field('id', new Utf8()),
      new Field('docId', new Utf8()),
      new Field('fileName', new Utf8()),
      new Field('chapterNumber', new Int32(), true),
      new Field('chapterTitle', new Utf8(), true),
      new Field('text', new Utf8()),
      new Field('vector', new ArrowFixedSizeList(4, new Field('item', new Float32())), true),
      new Field('chunkIndex', new Int32()),
      new Field('totalChunks', new Int32()),
      new Field('importedAt', new Utf8()),
      new Field('corpusKind', new Utf8()),
    ])
    const chunksTable = await db.createTable('chunks', [
      {
        id: 'legacy-c0',
        docId: 'legacy-doc',
        fileName: '旧单表.txt',
        chapterNumber: null,
        chapterTitle: null,
        text: '海岬上有一座灯塔。',
        vector: [1, 0, 0, 0],
        chunkIndex: 0,
        totalChunks: 2,
        importedAt: '2026-01-01T00:00:00.000Z',
        corpusKind: 'project-knowledge',
      },
      {
        id: 'legacy-c1',
        docId: 'legacy-doc',
        fileName: '旧单表.txt',
        chapterNumber: null,
        chapterTitle: null,
        text: '码头停着旧渔船。',
        vector: [0, 1, 0, 0],
        chunkIndex: 1,
        totalChunks: 2,
        importedAt: '2026-01-01T00:00:00.000Z',
        corpusKind: 'project-knowledge',
      },
    ], { schema: legacySchema })
    chunksTable.close()
    const docsTable = await db.createTable('documents', [{
      id: 'legacy-doc',
      fileName: '旧单表.txt',
      importedAt: '2026-01-01T00:00:00.000Z',
      chunkCount: 2,
      filePath: 'knowledge-copy:legacy-doc',
      corpusKind: 'project-knowledge',
    }])
    docsTable.close()
    fs.writeFileSync(path.join(root, 'embedding-spaces.json'), JSON.stringify({
      version: 1,
      activeGeneration: 0,
      spaces: [{
        generation: 0,
        tableName: 'chunks',
        modelFingerprint: identity.modelFingerprint,
        vectorDimension: 4,
        distanceMetric: 'l2',
        status: 'active',
        createdAt: '2026-01-01T00:00:00.000Z',
      }],
    }))
    const updatedContent = '海岬上有一座灯塔。\n\n渡口开着一家茶馆。'
    const dirtyCopy = { content: updatedContent, indexedHash: '', edited: true, indexDirty: true }
    writeKnowledgeCopy(root, 'legacy-doc', dirtyCopy)

    expect(await replaceDocumentChunks(
      projectPath,
      'legacy-doc',
      ['海岬上有一座灯塔。', '渡口开着一家茶馆。'],
      dirtyCopy,
    )).toEqual({ success: true, chunkCount: 2 })

    expect(readKnowledgeCopy(root, 'legacy-doc')?.indexDirty).toBe(false)
    await expect(getDocumentIntegrity(projectPath, 'legacy-doc')).resolves.toMatchObject({
      docId: 'legacy-doc',
      chunkCount: 2,
      complete: true,
      embeddingGenerations: [expect.objectContaining({
        generation: 0,
        tableName: 'chunks',
        status: 'active',
        chunkCount: 1,
        complete: true,
      })],
    })
    await expect(search(projectPath, '无字词命中词条', { queryVector: [1, 0, 0, 0], embeddingSpace: identity }, 5))
      .resolves.toEqual([expect.objectContaining({ docId: 'legacy-doc', text: '海岬上有一座灯塔。' })])
    await expect(getChunksWithoutVectors(projectPath, identity)).resolves.toEqual({ count: 1 })

    const missing = await documentChunksWithoutVectors(projectPath, 'legacy-doc', identity)
    expect(missing?.ids).toHaveLength(1)
    const chunksBeforeBackfill = await db.openTable('chunks')
    const versionBeforeBackfill = await chunksBeforeBackfill.version()
    chunksBeforeBackfill.close()
    expect(await storeRebuiltVectors(projectPath, missing!.space, [{ id: missing!.ids[0]!, vector: [0, 0, 1, 0] }])).toBe(1)
    const chunksAfterBackfill = await db.openTable('chunks')
    try {
      expect(await chunksAfterBackfill.version()).toBe(versionBeforeBackfill + 1)
    } finally {
      chunksAfterBackfill.close()
    }

    await expect(getChunksWithoutVectors(projectPath, identity)).resolves.toEqual({ count: 0 })
    await expect(getStats(projectPath)).resolves.toMatchObject({ documentCount: 1, totalChunks: 2, vectorDimension: 4 })
    await expect(getDocumentIntegrity(projectPath, 'legacy-doc')).resolves.toMatchObject({
      docId: 'legacy-doc',
      chunkCount: 2,
      complete: true,
      embeddingGenerations: [expect.objectContaining({
        generation: 0,
        tableName: 'chunks',
        status: 'active',
        chunkCount: 2,
        complete: true,
      })],
    })
    await expect(search(projectPath, '无字词命中词条', { queryVector: [0, 0, 1, 0], embeddingSpace: identity }, 1))
      .resolves.toEqual([expect.objectContaining({ docId: 'legacy-doc', text: '渡口开着一家茶馆。' })])

    expect(await addChunks(
      projectPath,
      'legacy-new-doc',
      '新资料.txt',
      ['新增第一段', '新增第二段'],
      { vectors: [[0, 0, 0, 1], [0.5, 0.5, 0, 0]], embeddingSpace: identity },
      'knowledge-copy:legacy-new-doc',
      { corpusKind: 'project-knowledge' },
    )).toEqual({ success: true, chunkCount: 2 })
    const chunksAfterAdd = await db.openTable('chunks')
    try {
      expect(await chunksAfterAdd.countRows("`docId` = 'legacy-new-doc'")).toBe(2)
    } finally {
      chunksAfterAdd.close()
    }
    await expect(getDocumentIntegrity(projectPath, 'legacy-new-doc')).resolves.toMatchObject({
      docId: 'legacy-new-doc',
      chunkCount: 2,
      complete: true,
      embeddingGenerations: [expect.objectContaining({
        generation: 0,
        tableName: 'chunks',
        status: 'active',
        chunkCount: 2,
        complete: true,
      })],
    })
  })

  it('旧单表非空向量列在文本不变时复用旧向量，文本变更自动放宽为空并可补全语义索引；变更失败时完整回滚并保持脏标记', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-legacy-nonnull-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const root = getProjectDataRoot(projectPath)
    const identity = { modelFingerprint: 'openai|https://embedding.example/v1|legacy-nonnull', distanceMetric: 'l2' }
    const db = await getConnection(projectPath)
    const nonNullSchema = new ArrowSchema([
      new Field('id', new Utf8()),
      new Field('docId', new Utf8()),
      new Field('fileName', new Utf8()),
      new Field('chapterNumber', new Int32(), true),
      new Field('chapterTitle', new Utf8(), true),
      new Field('text', new Utf8()),
      new Field('vector', new ArrowFixedSizeList(4, new Field('item', new Float32())), false),
      new Field('chunkIndex', new Int32()),
      new Field('totalChunks', new Int32()),
      new Field('importedAt', new Utf8()),
      new Field('corpusKind', new Utf8()),
    ])
    const chunksTable = await db.createTable('chunks', [{
      id: 'legacy-nn-0',
      docId: 'legacy-nn-doc',
      fileName: '非空向量.txt',
      chapterNumber: null,
      chapterTitle: null,
      text: '原封不动的旧正文。',
      vector: [1, 0, 0, 0],
      chunkIndex: 0,
      totalChunks: 1,
      importedAt: '2026-01-01T00:00:00.000Z',
      corpusKind: 'project-knowledge',
    }], { schema: nonNullSchema })
    chunksTable.close()
    const docsTable = await db.createTable('documents', [{
      id: 'legacy-nn-doc',
      fileName: '非空向量.txt',
      importedAt: '2026-01-01T00:00:00.000Z',
      chunkCount: 1,
      filePath: 'knowledge-copy:legacy-nn-doc',
      corpusKind: 'project-knowledge',
    }])
    docsTable.close()
    fs.writeFileSync(path.join(root, 'embedding-spaces.json'), JSON.stringify({
      version: 1,
      activeGeneration: 0,
      spaces: [{
        generation: 0,
        tableName: 'chunks',
        modelFingerprint: identity.modelFingerprint,
        vectorDimension: 4,
        distanceMetric: 'l2',
        status: 'active',
        createdAt: '2026-01-01T00:00:00.000Z',
      }],
    }))

    const sameCopy = { content: '原封不动的旧正文。', indexedHash: '', edited: false, indexDirty: true }
    writeKnowledgeCopy(root, 'legacy-nn-doc', sameCopy)
    expect(await replaceDocumentChunks(projectPath, 'legacy-nn-doc', ['原封不动的旧正文。'], sameCopy))
      .toEqual({ success: true, chunkCount: 1 })
    expect(readKnowledgeCopy(root, 'legacy-nn-doc')?.indexDirty).toBe(false)
    await expect(getDocumentIntegrity(projectPath, 'legacy-nn-doc')).resolves.toMatchObject({
      docId: 'legacy-nn-doc',
      chunkCount: 1,
      complete: true,
      embeddingGenerations: [expect.objectContaining({ generation: 0, tableName: 'chunks', chunkCount: 1, complete: true })],
    })

    const changedCopy = { content: '改动后的新正文。', indexedHash: '', edited: true, indexDirty: true }
    writeKnowledgeCopy(root, 'legacy-nn-doc', changedCopy)
    const openTable = db.openTable.bind(db)
    const failAlter = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
      const table = await openTable(...args)
      if (args[0] === 'chunks') {
        vi.spyOn(table, 'alterColumns').mockRejectedValueOnce(new Error('SCHEMA_ALTER_FAILED'))
      }
      return table
    })
    let failed!: { success: boolean; chunkCount: number; error?: string }
    try {
      failed = await replaceDocumentChunks(projectPath, 'legacy-nn-doc', ['改动后的新正文。'], changedCopy)
    } finally {
      failAlter.mockRestore()
    }
    expect(failed.success).toBe(false)
    expect(readKnowledgeCopy(root, 'legacy-nn-doc')).toEqual(changedCopy)
    await expect(getDocumentIntegrity(projectPath, 'legacy-nn-doc')).resolves.toMatchObject({
      docId: 'legacy-nn-doc',
      chunkCount: 1,
      complete: true,
      embeddingGenerations: [expect.objectContaining({ generation: 0, tableName: 'chunks', chunkCount: 1, complete: true })],
    })

    expect(await replaceDocumentChunks(projectPath, 'legacy-nn-doc', ['改动后的新正文。'], changedCopy))
      .toEqual({ success: true, chunkCount: 1 })
    expect(readKnowledgeCopy(root, 'legacy-nn-doc')?.indexDirty).toBe(false)
    await expect(getChunksWithoutVectors(projectPath, identity)).resolves.toEqual({ count: 1 })
    const round = (await openEmbeddingRebuild(projectPath, identity, 4))!
    expect(round.space.tableName).toBe('chunks')
    expect(round.missing).toHaveLength(1)
    expect(await storeRebuiltVectors(projectPath, round.space, [{ id: round.missing[0]!, vector: [0, 1, 0, 0] }])).toBe(1)
    const finished = (await openEmbeddingRebuild(projectPath, identity, 4))!
    expect(finished.missing).toEqual([])
    await expect(search(projectPath, '无字词命中', { queryVector: [0, 1, 0, 0], embeddingSpace: identity }, 1))
      .resolves.toEqual([expect.objectContaining({ docId: 'legacy-nn-doc', text: '改动后的新正文。' })])
    expect(await addChunks(
      projectPath,
      'legacy-nn-text-only',
      '纯文本补充.txt',
      ['非空列升级后的纯文本资料'],
      undefined,
      undefined,
      { corpusKind: 'project-knowledge' },
    )).toEqual({ success: true, chunkCount: 1 })
  })

  it('tidyRebuiltVectors 绝不把 canonical chunks 表当作普通向量表整理', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-tidy-legacy-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    expect(await addChunks(
      projectPath,
      'doc-0',
      '资料-0.txt',
      ['第 0 份片段正文'],
      undefined,
      undefined,
      { corpusKind: 'project-knowledge' },
    )).toEqual({ success: true, chunkCount: 1 })
    const db = await getConnection(projectPath)
    const beforeTable = await db.openTable('chunks')
    try {
      for (let index = 1; index <= 51; index += 1) {
        await beforeTable.add([{
          id: `frag-${index}`,
          docId: `doc-${index}`,
          fileName: `资料-${index}.txt`,
          text: `第 ${index} 份片段正文`,
          chunkIndex: 0,
          totalChunks: 1,
          importedAt: '2026-01-01T00:00:00.000Z',
          corpusKind: 'project-knowledge',
        }])
      }
      const versionBefore = await beforeTable.version()
      const fragmentsBefore = (await beforeTable.stats()).fragmentStats.numFragments
      expect(fragmentsBefore).toBeGreaterThanOrEqual(50)
      beforeTable.close()

      await tidyRebuiltVectors(projectPath, 'chunks')

      const afterTable = await db.openTable('chunks')
      try {
        expect(await afterTable.version()).toBe(versionBefore)
        expect((await afterTable.stats()).fragmentStats.numFragments).toBe(fragmentsBefore)
      } finally {
        afterTable.close()
      }
    } finally {
      if (beforeTable.isOpen()) beforeTable.close()
    }
  })

  it('getDocumentsIntegrity 跳过损坏向量表且按批处理，超大单批返回行绝不因参数展开触发栈溢出', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-batch-integrity-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const root = getProjectDataRoot(projectPath)
    const space = { modelFingerprint: 'test/batch-integrity', distanceMetric: 'l2' }
    expect(await addChunks(
      projectPath,
      'big-doc',
      'big.txt',
      ['段一', '段二'],
      { vectors: [[1, 0, 0, 0], [0, 1, 0, 0]], embeddingSpace: space },
      undefined,
      { corpusKind: 'project-knowledge' },
    )).toEqual({ success: true, chunkCount: 2 })
    closeConnection(projectPath)
    fs.mkdirSync(path.join(root, 'lancedb', 'chunks__space_99.lance'), { recursive: true })

    const db = await getConnection(projectPath)
    const openTable = db.openTable.bind(db)
    const massiveRows = Array.from({ length: 150_000 }, (_, index) => ({
      id: `chunk-${index}`,
      docId: 'massive-doc',
      chunkIndex: index,
      totalChunks: 150_000,
      text: 'x',
      corpusKind: 'project-knowledge' as const,
    }))
    const batchOrder: string[] = []
    const spy = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
      const tableName = String(args[0])
      const table = await openTable(...args)
      if (tableName === 'chunks') {
        const origQuery = table.query.bind(table)
        vi.spyOn(table, 'query').mockImplementation(() => {
          const q = origQuery()
          let exprText = ''
          const origFilter = q.filter.bind(q)
          vi.spyOn(q, 'filter').mockImplementation((expr) => {
            exprText = String(expr)
            return origFilter(expr)
          })
          const origSelect = q.select.bind(q)
          vi.spyOn(q, 'select').mockImplementation((cols) => {
            const selected = origSelect(cols)
            const origToArray = selected.toArray.bind(selected)
            vi.spyOn(selected, 'toArray').mockImplementation(async () => {
              batchOrder.push('chunks')
              if (exprText.includes('massive-doc')) return massiveRows as never
              return origToArray()
            })
            return selected
          })
          return q
        })
      }
      if (tableName === 'documents') {
        const origQuery = table.query.bind(table)
        vi.spyOn(table, 'query').mockImplementation(() => {
          const q = origQuery()
          let exprText = ''
          const origFilter = q.filter.bind(q)
          vi.spyOn(q, 'filter').mockImplementation((expr) => {
            exprText = String(expr)
            return origFilter(expr)
          })
          const origSelect = q.select.bind(q)
          vi.spyOn(q, 'select').mockImplementation((cols) => {
            const selected = origSelect(cols)
            const origToArray = selected.toArray.bind(selected)
            vi.spyOn(selected, 'toArray').mockImplementation(async () => {
              batchOrder.push('documents')
              if (exprText.includes('massive-doc')) {
                return [{
                  id: 'massive-doc',
                  chunkCount: 150_000,
                  corpusKind: 'project-knowledge',
                }] as never
              }
              return origToArray()
            })
            return selected
          })
          return q
        })
      }
      if (tableName.startsWith('chunks__space_')) {
        const origQuery = table.query.bind(table)
        vi.spyOn(table, 'query').mockImplementation(() => {
          const q = origQuery()
          const origSelect = q.select.bind(q)
          vi.spyOn(q, 'select').mockImplementation((cols) => {
            const selected = origSelect(cols)
            const origToArray = selected.toArray.bind(selected)
            vi.spyOn(selected, 'toArray').mockImplementation(async () => {
              batchOrder.push(tableName)
              return origToArray()
            })
            return selected
          })
          return q
        })
      }
      return table
    })
    try {
      const ids = ['big-doc', ...Array.from({ length: 204 }, (_, index) => `missing-${index}`), 'massive-doc']
      const result = await getDocumentsIntegrity(projectPath, ids)
      expect(result.get('big-doc')?.complete).toBe(true)
      expect(result.get('missing-0')).toBeNull()
      expect(result.get('massive-doc')).toMatchObject({
        docId: 'massive-doc',
        chunkCount: 150_000,
        complete: true,
      })
      expect(batchOrder).toEqual([
        'chunks', 'documents', 'chunks__space_1',
        'chunks', 'documents', 'chunks__space_1',
      ])
    } finally {
      spy.mockRestore()
    }
  })

  it('停用或未登记向量表损坏时不误报文档失败，但活动向量表打开或查询失败时绝不报 complete: true', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-active-corrupt-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const root = getProjectDataRoot(projectPath)
    const oldIdentity = { modelFingerprint: 'test/corrupt-old', distanceMetric: 'l2' }
    const activeIdentity = { modelFingerprint: 'test/corrupt-active', distanceMetric: 'l2' }
    expect(await addChunks(
      projectPath,
      'doc-active-corrupt',
      'active.txt',
      ['段一', '段二'],
      { vectors: [[1, 0, 0, 0], [0, 1, 0, 0]], embeddingSpace: oldIdentity },
      undefined,
      { corpusKind: 'project-knowledge' },
    )).toEqual({ success: true, chunkCount: 2 })
    expect(await rebuildWithVector(projectPath, activeIdentity, [0, 0, 1, 0, 0, 0])).toEqual({ embedded: 2, missing: 0 })
    const registry = await getEmbeddingSpaces(projectPath)
    const inactive = registry.spaces.find(space => space.status === 'inactive')!
    const active = registry.spaces.find(space => space.status === 'active')!
    closeConnection(projectPath)
    fs.mkdirSync(path.join(root, 'lancedb', 'chunks__space_99.lance'), { recursive: true })

    const db = await getConnection(projectPath)
    const openTable = db.openTable.bind(db)

    const inactiveOpenFail = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
      if (String(args[0]) === inactive.tableName) throw new Error('inactive table corrupted')
      return openTable(...args)
    })
    try {
      await expect(getDocumentIntegrity(projectPath, 'doc-active-corrupt')).resolves.toMatchObject({
        docId: 'doc-active-corrupt',
        canonicalComplete: true,
        complete: true,
        embeddingGenerations: expect.arrayContaining([
          expect.objectContaining({ generation: inactive.generation, status: 'inactive', chunkCount: 0, complete: true, unavailable: true }),
          expect.objectContaining({ generation: active.generation, status: 'active', chunkCount: 2, complete: true, unavailable: false }),
        ]),
      })
    } finally {
      inactiveOpenFail.mockRestore()
    }

    const activeOpenFail = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
      if (String(args[0]) === active.tableName) throw new Error('active table unreadable on open')
      return openTable(...args)
    })
    try {
      await expect(getDocumentIntegrity(projectPath, 'doc-active-corrupt')).resolves.toMatchObject({
        docId: 'doc-active-corrupt',
        canonicalComplete: true,
        complete: false,
        embeddingGenerations: expect.arrayContaining([
          expect.objectContaining({ generation: active.generation, status: 'active', chunkCount: 0, complete: false, unavailable: true }),
        ]),
      })
      await expect(areCanonicalDocumentsIntact(projectPath, ['doc-active-corrupt']))
        .resolves.toEqual(new Map([['doc-active-corrupt', true]]))
    } finally {
      activeOpenFail.mockRestore()
    }

    const activeQueryFail = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
      const table = await openTable(...args)
      if (String(args[0]) === active.tableName) {
        const origQuery = table.query.bind(table)
        vi.spyOn(table, 'query').mockImplementation(() => {
          const query = origQuery()
          const origSelect = query.select.bind(query)
          vi.spyOn(query, 'select').mockImplementation((cols) => {
            const selected = origSelect(cols)
            vi.spyOn(selected, 'toArray').mockRejectedValue(new Error('active table corrupted during query'))
            return selected
          })
          return query
        })
      }
      return table
    })
    try {
      await expect(getDocumentIntegrity(projectPath, 'doc-active-corrupt')).resolves.toMatchObject({
        docId: 'doc-active-corrupt',
        canonicalComplete: true,
        complete: false,
        embeddingGenerations: expect.arrayContaining([
          expect.objectContaining({ generation: active.generation, status: 'active', chunkCount: 0, complete: false, unavailable: true }),
        ]),
      })
      await expect(areCanonicalDocumentsIntact(projectPath, ['doc-active-corrupt']))
        .resolves.toEqual(new Map([['doc-active-corrupt', true]]))
    } finally {
      activeQueryFail.mockRestore()
    }

    closeConnection(projectPath)
    fs.rmSync(path.join(root, 'lancedb', `${active.tableName}.lance`), { recursive: true, force: true })
    await expect(getDocumentIntegrity(projectPath, 'doc-active-corrupt')).resolves.toMatchObject({
      docId: 'doc-active-corrupt',
      canonicalComplete: true,
      complete: false,
      embeddingGenerations: expect.arrayContaining([
        expect.objectContaining({ generation: active.generation, status: 'active', chunkCount: 0, complete: false, unavailable: true }),
      ]),
    })
    const copy = { content: '更新后的正文', indexedHash: '', edited: true, indexDirty: true }
    expect(await replaceDocumentChunks(projectPath, 'doc-active-corrupt', ['更新后的正文'], copy, { writeCopy: false }))
      .toEqual({ success: true, chunkCount: 1 })
    await expect(getEmbeddingSpaces(projectPath)).resolves.toMatchObject({
      activeGeneration: null,
      spaces: expect.arrayContaining([
        expect.objectContaining({ generation: active.generation, status: 'inactive' }),
      ]),
    })
    await expect(getDocumentIntegrity(projectPath, 'doc-active-corrupt')).resolves.toMatchObject({
      docId: 'doc-active-corrupt',
      canonicalComplete: true,
      complete: true,
      chunkCount: 1,
    })
  })

  it('vectorDimensionFromTable 兜底探测跳过首行 null 向量并从后续非空行识别维度', async () => {
    const projectPath = fs.mkdtempSync(path.join(path.resolve('.runtime/.cache'), 'ai-novel-vector-dim-null-first-'))
    projects.push(projectPath)
    prepareCanonicalStorageFixture(projectPath)
    const db = await getConnection(projectPath)
    const variableListSchema = new ArrowSchema([
      new Field('id', new Utf8()),
      new Field('docId', new Utf8()),
      new Field('fileName', new Utf8()),
      new Field('chapterNumber', new Int32(), true),
      new Field('chapterTitle', new Utf8(), true),
      new Field('text', new Utf8()),
      new Field('vector', new ArrowList(new Field('item', new Float32())), true),
      new Field('chunkIndex', new Int32()),
      new Field('totalChunks', new Int32()),
      new Field('importedAt', new Utf8()),
      new Field('corpusKind', new Utf8()),
    ])
    const table = await db.createTable('chunks', [
      {
        id: 'null-first-0',
        docId: 'doc-null',
        fileName: 'null.txt',
        chapterNumber: null,
        chapterTitle: null,
        text: '纯字词首行',
        vector: null,
        chunkIndex: 0,
        totalChunks: 1,
        importedAt: '2026-01-01T00:00:00.000Z',
        corpusKind: 'project-knowledge',
      },
      {
        id: 'vec-second-1',
        docId: 'doc-vec',
        fileName: 'vec.txt',
        chapterNumber: null,
        chapterTitle: null,
        text: '带向量的次行',
        vector: [0.25, 0.5, 0.75, 1],
        chunkIndex: 0,
        totalChunks: 1,
        importedAt: '2026-01-01T00:00:00.000Z',
        corpusKind: 'project-knowledge',
      },
    ], { schema: variableListSchema })
    table.close()

    await expect(getEmbeddingSpaces(projectPath)).resolves.toEqual({
      version: 1,
      activeGeneration: 0,
      spaces: [expect.objectContaining({
        generation: 0,
        tableName: 'chunks',
        vectorDimension: 4,
        status: 'active',
      })],
    })
  })
})
