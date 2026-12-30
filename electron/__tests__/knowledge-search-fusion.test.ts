import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { prepareCanonicalStorageFixture } from '../../test/helpers/canonical-project-fixture'
import { searchWords } from '../services/knowledge-word-search'
import { addChunks, closeConnection, getConnection, getEmbeddingSpaces, search } from '../vector-store'
import { removeDirectoryWithWindowsRetry } from '../utils/remove-directory'

const space = { modelFingerprint: 'openai|https://a.example|emb-a', distanceMetric: 'l2' }
const near = [1, 0, 0, 0]
const close = [0.9, 0.1, 0, 0]
const far = [-1, 0, 0, 0]

describe('知识库页查找同时按字词和按意思召回', () => {
  const projects: string[] = []
  afterEach(async () => {
    for (const project of projects.splice(0)) {
      closeConnection(project)
      await removeDirectoryWithWindowsRetry(project)
    }
  })

  function newProject(): string {
    fs.mkdirSync(path.resolve('.runtime/.cache'), { recursive: true })
    const project = fs.mkdtempSync(path.resolve('.runtime/.cache', 'search-fusion-'))
    projects.push(project)
    prepareCanonicalStorageFixture(project)
    return project
  }

  const write = (project: string, docId: string, text: string, vector: number[]) =>
    addChunks(project, docId, `${docId}.md`, [text], { vectors: [vector], embeddingSpace: space }, undefined, { corpusKind: 'project-knowledge' })

  it('向量结果占满名额时，只有字词命中的专有名词段落仍在结果里', async () => {
    const project = newProject()
    await write(project, 'near', '码头的早市', near)
    await write(project, 'close', '码头的晚市', close)
    await write(project, 'named', '星砂港的潮汐表', far)

    const results = await search(project, '星砂港', { queryVector: near, embeddingSpace: space }, 2)

    expect(results).toHaveLength(2)
    expect(results.map(result => result.fileName)).toContain('named.md')
  })

  it('查询切不出字词时只用向量结果，不把全库混进来', async () => {
    const project = newProject()
    await write(project, 'near', '码头的早市', near)
    await write(project, 'close', '码头的晚市', close)
    await write(project, 'named', '星砂港的潮汐表', far)

    const results = await search(project, '……', { queryVector: near, embeddingSpace: space }, 2)

    expect(results.map(result => result.fileName)).toEqual(['near.md', 'close.md'])
  })

  it('没有检索词时，字词检索即使指定了资料范围也不返回段落', async () => {
    const project = newProject()
    await write(project, 'near', '码头的早市', near)
    const chunks = await (await getConnection(project)).openTable('chunks')
    try {
      const rank = await searchWords(chunks, [], "`docId` = 'near'")
      expect(await rank({ totalRows: 1 })(1, new Set())).toEqual([])
    } finally { chunks.close() }
  })

  it('字词查找保留假名、长音、连字符和英文数字，忽略单独的标点', async () => {
    const project = newProject()
    await write(project, 'words', 'さくら エルフ コーヒー 人々 UTF-8 ---', near)
    await write(project, 'other', '码头的早市', far)
    for (const query of ['さくら', 'エルフ', 'コーヒー', '人々', 'UTF-8', '---']) {
      expect((await search(project, query)).map(hit => hit.fileName)).toEqual(['words.md'])
    }
    for (const query of ['？？？', '……', '@#$', '___']) {
      expect.soft(await search(project, query)).toEqual([])
    }
  })

  it('一份文档有向量、一份没有时，两份都能查到', async () => {
    const project = newProject()
    await write(project, 'vectored', '码头的早市', near)
    await write(project, 'plain', '星砂港的潮汐表', far)
    const { spaces } = await getEmbeddingSpaces(project)
    const table = await (await getConnection(project)).openTable(spaces[0].tableName)
    try { await table.delete("`docId` = 'plain'") } finally { table.close() }

    const results = await search(project, '星砂港', { queryVector: near, embeddingSpace: space }, 5)

    expect(results.map(result => result.fileName).sort()).toEqual(['plain.md', 'vectored.md'])
  })
})
