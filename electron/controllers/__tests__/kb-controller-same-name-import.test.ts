import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

type IpcHandler = (...args: unknown[]) => Promise<unknown>
interface ListedDocument { id: string; fileName: string; role: string; protectedMaterial?: boolean }

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  projectPath: '',
  activeLeaseId: 'lease',
  chapters: new Map<string, number>(),
  current: new Map<string, number>(),
  source: vi.fn((draftId: number, id: string): { contentSnapshot: string; targetFileName: string } | null => mocks.current.get(id) === draftId
    ? { contentSnapshot: '雾钟坠入海里', targetFileName: '第3章 雾钟.txt' } : null),
}))

vi.mock('electron', () => ({
  app: { getLocale: vi.fn(() => 'zh-CN') },
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: { handle: vi.fn((channel: string, handler: IpcHandler) => { mocks.handlers.set(channel, handler) }) },
}))
vi.mock('../../database', async importOriginal => ({
  ...await importOriginal<typeof import('../../database')>(),
  getCurrentProjectPath: () => mocks.projectPath,
}))
vi.mock('../../services/project-access', () => ({
  projectAccess: {
    assertCurrentProjectContext: vi.fn((context: { leaseId?: string; projectPath?: string } | undefined, currentProjectPath: string | null) => {
      if (!context?.leaseId || !context.projectPath) throw new Error('PROJECT_SESSION_REQUIRED')
      if (context.leaseId !== mocks.activeLeaseId) throw new Error('PROJECT_SESSION_STALE')
      if (!currentProjectPath || context.projectPath !== currentProjectPath) throw new Error('PROJECT_SESSION_DATABASE_MISMATCH')
      return { rootPath: mocks.projectPath }
    }),
  },
}))
vi.mock('../../utils/config-utils', async importOriginal => ({
  ...await importOriginal<typeof import('../../utils/config-utils')>(),
  readJsonFile: vi.fn((_path: string, fallback: unknown) => fallback),
}))
vi.mock('../../repositories/finalization-repository', () => ({
  FinalizationRepository: {
    knowledgeDocumentChapters: () => mocks.chapters,
    currentKnowledgeLinks: () => Array.from(mocks.current, ([documentId, chapterNumber]) => ({ documentId, chapterNumber, draftId: chapterNumber })),
    knowledgeSource: mocks.source,
  },
}))

import { Field, FixedSizeList as ArrowFixedSizeList, Float32, Int32, Schema as ArrowSchema, Utf8 } from 'apache-arrow'
import { prepareCanonicalStorageFixture } from '../../../test/helpers/canonical-project-fixture'
import { listTemporaryDirectory } from '../../../test/helpers/temporary-directory'
import { importText, readDocumentCopy } from '../../knowledge-base'
import { stopKnowledgeTidy } from '../../services/knowledge-tidy'
import { leaveCopyUnindexed } from '../../../test/helpers/unindexed-knowledge-copy'
import { getProjectDataRoot } from '../../services/project-data-locator'
import { removeDirectoryWithWindowsRetry } from '../../utils/remove-directory'
import { addChunks, closeConnection, getConnection, getDocumentIntegrity, getDocumentsIntegrity, getEmbeddingSpaces, openEmbeddingRebuild, readKnowledgeCopy, removeDocument, storeRebuiltVectors, writeKnowledgeCopy, readPortableKnowledgeSnapshot, restorePortableKnowledgeSnapshot } from '../../vector-store'
import { registerKBController } from '../kb-controller'

const roots: string[] = []
function workspace(): string {
  fs.mkdirSync(path.resolve('.runtime/.cache'), { recursive: true })
  const root = fs.mkdtempSync(path.resolve('.runtime/.cache/same-name-'))
  roots.push(root)
  prepareCanonicalStorageFixture(root)
  return root
}

async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  const session = { projectId: 'project', leaseId: 'lease', projectPath: mocks.projectPath }
  const handler = mocks.handlers.get(channel)
  if (!handler) throw new Error(`Missing IPC handler: ${channel}`)
  return await handler({ sender: { id: 1, once: vi.fn() } }, ...args, session) as T
}

interface Imported { success: boolean; docId: string; replaced?: string[] }
interface Version { id: string; contentHash: string | null }
const importMaterial = (text: string, fileName: string, ...replaces: [Version[]?]) =>
  call<Imported>('kb:import-planning-text', text, fileName, mocks.projectPath, ...replaces)
const asConfirmed = (...ids: string[]) => Promise.all(ids.map(async (id): Promise<Version> =>
  ({ id, contentHash: (await call<{ contentHash?: string }>('kb:read-document-copy', id, mocks.projectPath)).contentHash ?? null })))
const importChapter = (text: string, fileName: string) => call<Imported>('kb:import-text', text, fileName, mocks.projectPath)
const copyFileOf = (id: string) => path.join(getProjectDataRoot(mocks.projectPath), 'knowledge-copies', `${createHash('sha256').update(id, 'utf8').digest('hex')}.json`)
const conflicts = (...materials: Array<{ fileName: string; text: string }>) =>
  call<unknown[]>('kb:planning-import-conflicts', materials, mocks.projectPath)

async function editCopy(docId: string, content: string): Promise<void> {
  const copy = await call<{ contentHash: string }>('kb:read-document-copy', docId, mocks.projectPath)
  expect(await call('kb:save-document-copy', docId, content, copy.contentHash, mocks.projectPath)).toMatchObject({ success: true, copy: { content, indexStatus: 'current' } })
}

async function library(): Promise<Array<[string, string, string | undefined]>> {
  const documents = await call<ListedDocument[]>('kb:list-documents', mocks.projectPath)
  const rows = await Promise.all(documents.map(async ({ id, role, fileName }): Promise<[string, string, string | undefined]> =>
    [role, fileName, (await call<{ content?: string }>('kb:read-document-copy', id, mocks.projectPath)).content]))
  return rows.sort()
}

function breakDocumentListing(db: Awaited<ReturnType<typeof getConnection>>): void {
  const openTable = db.openTable
  vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    const table = await Reflect.apply(openTable, db, args)
    if (args[0] === 'documents') {
      const query = table.query.bind(table)
      vi.spyOn(table, 'query').mockImplementation(() => {
        const filtered = query()
        const listing = query()
        vi.spyOn(listing, 'toArray').mockRejectedValue(new Error('EIO'))
        vi.spyOn(listing, 'filter').mockImplementation(condition => filtered.filter(condition))
        return listing
      })
    }
    return table
  })
}

beforeEach(() => {
  mocks.handlers.clear()
  mocks.chapters.clear()
  mocks.current.clear()
  mocks.activeLeaseId = 'lease'
  mocks.source.mockReset()
  mocks.projectPath = workspace()
  registerKBController()
})
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await stopKnowledgeTidy(root)
    closeConnection(root)
    await removeDirectoryWithWindowsRetry(root)
  }
})

it('序章作为创作资料可完整取回，重开重试复用同文且不覆盖旧稿', async () => {
  const title = '序章.txt'
  const original = '第000章 雨夜\r\n\r\n　　旧事。\r\n\r\n' + '　　下了一夜雨。\r\n'.repeat(900) + '　　终行。  \r\n'
  const earlier = await importMaterial('手写笔记。', title)
  const saved = await importMaterial(original, title)
  expect(saved).toMatchObject({ success: true, replaced: [] })
  expect(saved.docId).not.toBe(earlier.docId)
  await stopKnowledgeTidy(mocks.projectPath)
  closeConnection(mocks.projectPath)
  const copy = await call<{ available: boolean; content: string }>('kb:read-document-copy', saved.docId, mocks.projectPath)
  expect(copy.available).toBe(true)
  expect(Buffer.from(copy.content).equals(Buffer.from(original))).toBe(true)
  expect(await call('kb:search', '终行', 5, mocks.projectPath)).toContainEqual(expect.objectContaining({
    fileName: '序章 (2).txt', role: 'author-material', text: expect.stringContaining('终行。'),
  }))
  expect(await importMaterial(original, title)).toMatchObject({ success: true, docId: saved.docId })
  expect(await library()).toEqual([
    ['author-material', '序章 (2).txt', original],
    ['author-material', title, '手写笔记。'],
  ].sort())
})

it('没有替换指令时，导入同名资料不删旧的，两份名字分得清', async () => {
  await importMaterial('港口的守塔人', '人物.txt')
  expect(await importMaterial('旧城的老板娘', '人物.txt')).toMatchObject({ success: true })
  expect(await importMaterial('山里的猎户', '人物.txt')).toMatchObject({ success: true })

  expect(await library()).toEqual([
    ['author-material', '人物 (2).txt', '旧城的老板娘'],
    ['author-material', '人物 (3).txt', '山里的猎户'],
    ['author-material', '人物.txt', '港口的守塔人'],
  ].sort())
})

it('页内改过的副本不会被同名原文件冲掉', async () => {
  const first = await importMaterial('原文', '人物.txt')
  await editCopy(first.docId, '作者改过的内容')
  await importMaterial('原文', '人物.txt')

  expect((await library()).map(([, , content]) => content).sort()).toEqual(['作者改过的内容', '原文'].sort())
})

it('内容相同的同名资料不重复存，编过号的那份也认得出', async () => {
  const first = await importMaterial('港口', '人物.txt')
  const second = await importMaterial('旧城', '人物.txt')

  expect(await importMaterial('港口', '人物.txt')).toMatchObject({ success: true, docId: first.docId })
  expect(await importMaterial('旧城', '人物.txt')).toMatchObject({ success: true, docId: second.docId })
  expect(await library()).toHaveLength(2)
})

it('只有复用同名资料或它的编号副本时才报告内容未变', async () => {
  const first = await importMaterial('港口', '人物.txt')
  const second = await importMaterial('旧城', '人物.txt')
  const differentName = await importMaterial('港口', '地点.txt')
  const replaced = await importMaterial('山里', '地点.txt', await asConfirmed(differentName.docId))
  for (const added of [first, second, differentName, replaced]) {
    expect(added.success).toBe(true)
    expect(added).not.toHaveProperty('contentUnchanged', true)
  }
  expect(replaced.replaced).toEqual([differentName.docId])
  expect(await importMaterial('港口', '人物.txt')).toMatchObject({ docId: first.docId, contentUnchanged: true })
  expect(await importMaterial('旧城', '人物.txt')).toMatchObject({ docId: second.docId, contentUnchanged: true })
})

it('副本内容没变但检索过期时，报告内容未变并补上检索', async () => {
  const first = await importMaterial('原文写着灯塔', '人物.txt')
  leaveCopyUnindexed(mocks.projectPath, first.docId, '改成了钟楼')
  const result = await importMaterial('改成了钟楼', '人物.txt')
  expect(await call('kb:search', '钟楼', 5, mocks.projectPath)).toEqual([expect.objectContaining({ text: '改成了钟楼' })])
  expect(result).toMatchObject({ success: true, docId: first.docId, contentUnchanged: true })
})

it('改过还没更新检索的资料，再导入相同内容后就能查到', async () => {
  const first = await importMaterial('原文写着灯塔', '人物.txt')
  leaveCopyUnindexed(mocks.projectPath, first.docId, '改成了钟楼')
  expect(await call('kb:search', '钟楼', 5, mocks.projectPath)).toEqual([])

  expect(await importMaterial('改成了钟楼', '人物.txt')).toMatchObject({ success: true, docId: first.docId })
  expect(await call('kb:search', '钟楼', 5, mocks.projectPath)).toEqual([expect.objectContaining({ text: '改成了钟楼' })])
})

it('列表只标出还查不到的那一份；查找结果带所在书架', async () => {
  const first = await importMaterial('灯塔下的港口', '人物.txt')
  await importMaterial('灯塔旁的旧城', '地点.txt')
  const chapter = await importChapter('灯塔熄了', '第1章 雾钟.txt')
  mocks.chapters.set(chapter.docId, 1)
  await addChunks(mocks.projectPath, 'novel', '参考.txt', ['灯塔的参考'], undefined, undefined, { corpusKind: 'reference' })

  expect((await call<Array<{ fileName: string; role: string }>>('kb:search', '灯塔', 5, mocks.projectPath)).map(({ fileName, role }) => [fileName, role]).sort()).toEqual([
    ['人物.txt', 'author-material'], ['参考.txt', 'reference'], ['地点.txt', 'author-material'], ['第1章 雾钟.txt', 'finalized-chapter'],
  ].sort())

  leaveCopyUnindexed(mocks.projectPath, first.docId, '港口改过')
  expect(await call('kb:list-stale-documents', mocks.projectPath)).toEqual([first.docId])
  await editCopy(first.docId, '港口又改过')
  expect(await call('kb:list-stale-documents', mocks.projectPath)).toEqual([])
})

it('只替换点名的那一份，新的沿用原名', async () => {
  const first = await importMaterial('港口', '人物.txt')
  await importMaterial('旧城', '人物.txt')
  expect(await importMaterial('新的港口', '人物.txt', await asConfirmed(first.docId))).toMatchObject({ replaced: [first.docId] })

  expect(await library()).toEqual([
    ['author-material', '人物 (2).txt', '旧城'],
    ['author-material', '人物.txt', '新的港口'],
  ].sort())
})

it('确认之后旧资料又改过，就不替换，两份都留', async () => {
  const first = await importMaterial('港口', '人物.txt')
  const confirmed = await asConfirmed(first.docId)
  await editCopy(first.docId, '确认之后才写的')
  const imported = await importMaterial('旧城', '人物.txt', confirmed)

  expect(imported.replaced).toEqual([])
  expect((await library()).map(([, fileName, content]) => [fileName, content]).sort()).toEqual([['人物 (2).txt', '旧城'], ['人物.txt', '确认之后才写的']])
})

it('上次替换没删掉旧资料时，再导入相同内容会重新问，选替换就补删', async () => {
  const old = await importMaterial('港口', '人物.txt')
  const unfinished = await importText('旧城', '人物.txt', mocks.projectPath, 'openai', { provider: '', baseUrl: '', apiKey: '' }, 'author-material')
  const asked = await conflicts({ fileName: '人物.txt', text: '旧城' })

  expect(asked).toEqual([expect.objectContaining({ materialIndex: 0, documents: [expect.objectContaining({ id: old.docId })] })])
  expect(await importMaterial('旧城', '人物.txt', await asConfirmed(old.docId, unfinished.docId!))).toMatchObject({ success: true, docId: unfinished.docId, replaced: [old.docId] })
  expect(await library()).toEqual([['author-material', '人物.txt', '旧城']])
})

it('副本内容和检索记录对不上时，再导入相同内容会重建检索', async () => {
  const first = await importMaterial('原文写着灯塔', '人物.txt')
  const root = getProjectDataRoot(mocks.projectPath)
  writeKnowledgeCopy(root, first.docId, { ...readKnowledgeCopy(root, first.docId)!, content: '改成了钟楼' })
  await importMaterial('改成了钟楼', '人物.txt')

  expect(await readDocumentCopy(first.docId, mocks.projectPath)).toMatchObject({ indexStatus: 'current' })
})

it('补删时副本文件被占用，也如实报告旧资料已删', async () => {
  const old = await importMaterial('港口', '人物.txt')
  const unfinished = await importText('旧城', '人物.txt', mocks.projectPath, 'openai', { provider: '', baseUrl: '', apiKey: '' }, 'author-material')
  const confirmed = await asConfirmed(old.docId)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const remove = vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('EBUSY') })
  const result = await importMaterial('旧城', '人物.txt', confirmed)
  remove.mockRestore()

  expect(result).toMatchObject({ success: true, docId: unfinished.docId, replaced: [old.docId] })
  expect(await library()).toEqual([['author-material', '人物.txt', '旧城']])
})

it('清理之后读不出文档表，也如实报告删掉了哪份', async () => {
  const db = await getConnection(mocks.projectPath)
  const old = await importMaterial('港口', '人物.txt')
  const result = await addChunks(mocks.projectPath, 'current', '人物.txt', ['旧城'], undefined, undefined, {
    corpusKind: 'project-knowledge',
    supersedes: document => {
      if (document.id !== old.docId) return false
      breakDocumentListing(db)
      return true
    },
  })
  vi.restoreAllMocks()

  expect(result).toMatchObject({ success: true, removed: [old.docId] })
  expect((await library()).map(([, , content]) => content)).toEqual([undefined])
})

it('没有副本的旧版资料，选替换就替换', async () => {
  await addChunks(mocks.projectPath, 'legacy', '人物.txt', ['旧版资料'], undefined, undefined, { corpusKind: 'project-knowledge' })

  expect(await conflicts({ fileName: '人物.txt', text: '旧城' })).toEqual([expect.objectContaining({ documents: [expect.objectContaining({ id: 'legacy', contentHash: null })] })])
  expect(await importMaterial('旧城', '人物.txt', [{ id: 'legacy', contentHash: null }])).toMatchObject({ success: true, replaced: ['legacy'] })
  expect(await library()).toEqual([['author-material', '人物.txt', '旧城']])
})

it('副本在、但读不出时，选替换也留着旧的', async () => {
  const old = await importMaterial('港口', '人物.txt')
  fs.writeFileSync(copyFileOf(old.docId), '坏掉的副本')
  vi.spyOn(console, 'warn').mockImplementation(() => {})

  expect(await importMaterial('旧城', '人物.txt', [{ id: old.docId, contentHash: null }])).toMatchObject({ success: true, replaced: [] })
  const documents = await call<ListedDocument[]>('kb:list-documents', mocks.projectPath)
  expect(documents.map(({ fileName }) => fileName).sort()).toEqual(['人物 (2).txt', '人物.txt'])
})

it('编号中间缺了一份时，后面的相同内容仍认得出', async () => {
  await importMaterial('港口', '人物.txt')
  const second = await importMaterial('旧城', '人物.txt')
  const third = await importMaterial('山里', '人物.txt')
  await removeDocument(mocks.projectPath, second.docId)

  expect(await conflicts({ fileName: '人物.txt', text: '山里' })).toEqual([])
  expect(await importMaterial('山里', '人物.txt')).toMatchObject({ success: true, docId: third.docId })
  expect(await library()).toHaveLength(2)
})

it('资料目录读不出时停止导入，不当成空知识库', async () => {
  await importMaterial('港口', '人物.txt')
  closeConnection(mocks.projectPath)
  fs.rmSync(path.join(getProjectDataRoot(mocks.projectPath), 'lancedb', 'documents.lance', '_versions'), { recursive: true })

  await expect(conflicts({ fileName: '人物.txt', text: '旧城' })).rejects.toThrow()
  expect(await importMaterial('旧城', '人物.txt')).toMatchObject({ success: false })
})

it('替换指令点到定稿章节或拆书参考时不删它们', async () => {
  const chapter = await importChapter('定稿正文', '第1章 雾钟.txt')
  await addChunks(mocks.projectPath, 'novel', '第1章 雾钟.txt', ['参考正文'], undefined, undefined, { corpusKind: 'reference' })
  await importMaterial('作者的提纲', '第1章 雾钟.txt', await asConfirmed(chapter.docId, 'novel', 'missing'))

  expect((await library()).map(([role]) => role)).toEqual(['author-material', 'finalized-chapter', 'reference'])
})

it('定稿、作者资料、拆书参考同名时，导入哪一种都不清掉另外两种', async () => {
  const name = '第1章 雾钟.txt'
  await addChunks(mocks.projectPath, 'novel', name, ['参考正文'], undefined, undefined, { corpusKind: 'reference' })
  await importMaterial('作者的提纲', name)
  const chapter = await importChapter('定稿正文', name)
  mocks.chapters.set(chapter.docId, 1)
  await importMaterial('作者的第二份提纲', name)

  expect(await library()).toEqual([
    ['author-material', '第1章 雾钟 (2).txt', '作者的第二份提纲'],
    ['author-material', name, '作者的提纲'],
    ['finalized-chapter', name, '定稿正文'],
    ['reference', name, undefined],
  ].sort())
})

it('重新定稿和失败重试照旧换掉同名的旧定稿，包括没有声明角色、只有定稿关联的旧文档', async () => {
  await addChunks(mocks.projectPath, 'legacy-chapter', '第2章 茶馆.txt', ['旧版定稿'], undefined, undefined, { corpusKind: 'project-knowledge' })
  mocks.chapters.set('legacy-chapter', 2)
  const unlinked = await importChapter('第一次', '第1章 雾钟.txt')
  const retried = await importChapter('第二次', '第1章 雾钟.txt')
  const replaced = await importChapter('新版定稿', '第2章 茶馆.txt')

  const documents = await call<ListedDocument[]>('kb:list-documents', mocks.projectPath)
  expect(documents.map(document => document.id).sort()).toEqual([retried.docId, replaced.docId].sort())
  expect(documents.map(document => document.id)).not.toContain(unlinked.docId)
})

it('旧版留下的同名文档分不清是定稿还是资料时，重新定稿不删它', async () => {
  await addChunks(mocks.projectPath, 'unlinked-legacy', '第1章 雾钟.txt', ['来历不明'], undefined, undefined, { corpusKind: 'project-knowledge' })
  const chapter = await importChapter('定稿正文', '第1章 雾钟.txt')

  const documents = await call<ListedDocument[]>('kb:list-documents', mocks.projectPath)
  expect(documents.map(({ id, role }) => [id, role]).sort()).toEqual([[chapter.docId, 'finalized-chapter'], ['unlinked-legacy', 'author-material']].sort())
})

it('导入前列出会撞上的旧资料：只列同名、内容不同的创作资料，并标出改过的', async () => {
  const people = await importMaterial('人物原文', '人物.txt')
  await editCopy(people.docId, '人物改过')
  await importMaterial('地点原文', '地点.txt')
  await importChapter('定稿正文', '第1章 雾钟.txt')

  expect(await conflicts(
    { fileName: '地点.txt', text: '地点原文' },
    { fileName: '人物.txt', text: '人物原文' },
    { fileName: '第1章 雾钟.txt', text: '提纲' },
    { fileName: '新资料.txt', text: '新的' },
  )).toEqual([{ materialIndex: 1, fileName: '人物.txt', documents: [{ id: people.docId, contentHash: (await asConfirmed(people.docId))[0].contentHash, importedAt: expect.any(String), edited: true }] }])
})

it('一次选的几份同名文件互不算冲突；其中一份和旧的相同时，旧的不进替换名单', async () => {
  expect(await conflicts({ fileName: '人物.txt', text: '港口' }, { fileName: '人物.txt', text: '旧城' })).toEqual([])
  await importMaterial('港口', '人物.txt')

  expect(await conflicts({ fileName: '人物.txt', text: '旧城' }, { fileName: '人物.txt', text: '港口' })).toEqual([])
  expect(await conflicts({ fileName: '人物.txt', text: '旧城' }, { fileName: '人物.txt', text: '山里' }))
    .toEqual([expect.objectContaining({ materialIndex: 0, fileName: '人物.txt' })])
})

it('两份都留之后，便携导出再恢复，两份都在', async () => {
  await importMaterial('港口', '人物.txt')
  await importMaterial('旧城', '人物.txt')
  await importChapter('定稿正文', '人物.txt')
  const snapshot = await readPortableKnowledgeSnapshot(getProjectDataRoot(mocks.projectPath))
  const before = await library()
  expect(before).toHaveLength(3)

  mocks.projectPath = workspace()
  await restorePortableKnowledgeSnapshot(getProjectDataRoot(mocks.projectPath), snapshot)
  expect(await library()).toEqual(before)
})

it('清空创作资料只删除已确认的资料，保留拆书、定稿和旧版关联章节', async () => {
  const material = await importMaterial('应删除', '序章.txt')
  const newMaterial = await importMaterial('新转存', '附录.txt')
  const second = await importMaterial('第二份资料', '另一份.txt')
  await addChunks(mocks.projectPath, 'unknown', '旧资料.txt', ['旧资料的原文'])
  const chapter = await importChapter('雾钟坠入海里', '第3章 雾钟.txt')
  await addChunks(mocks.projectPath, 'novel', '参考.txt', ['沿岸的灯塔'], undefined, undefined, { corpusKind: 'reference' })
  await addChunks(mocks.projectPath, 'legacy', '原文.txt', ['旧版的灯塔'])
  mocks.chapters.set('legacy', 1)

  expect(await call('kb:clear-all', mocks.projectPath, [material.docId, second.docId, 'novel', 'legacy', 'unknown', chapter.docId])).toEqual({
    success: true, removedCount: 2, retainedFinalCount: 2, retainedProtectedCount: 1,
  })
  expect((await call<ListedDocument[]>('kb:list-documents', mocks.projectPath)).map(item => item.id).sort())
    .toEqual(['legacy', 'novel', 'unknown', chapter.docId, newMaterial.docId].sort())
  expect(fs.existsSync(copyFileOf(material.docId))).toBe(false)
  expect(fs.existsSync(copyFileOf(chapter.docId))).toBe(true)
  expect(await call('kb:search', '灯塔', 5, mocks.projectPath)).toHaveLength(2)
  expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toHaveLength(1)
})

it('按原关联恢复已丢失的定稿检索，保留同名资料与在库定稿，重试不重复', async () => {
  await importMaterial('手动转存', '第3章 雾钟.txt')
  const kept = await importChapter('第一章的原文', '第1章.txt')
  mocks.current.set(kept.docId, 1)
  mocks.current.set('lost', 3)
  mocks.chapters = new Map(mocks.current)
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([{ draftId: 3, chapterNumber: 3, status: 'recoverable' }])
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [3])).toMatchObject({ success: true, restored: 1 })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([])
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [3])).toMatchObject({ success: true, restored: 0 })
  expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([expect.objectContaining({ docId: 'lost', role: 'finalized-chapter' })])
  expect(await library()).toEqual([
    ['author-material', '第3章 雾钟.txt', '手动转存'],
    ['finalized-chapter', '第1章.txt', '第一章的原文'],
    ['finalized-chapter', '第3章 雾钟.txt', '雾钟坠入海里'],
  ].sort())
})

it('恢复定稿检索遇到旧版修改过的孤立副本时，保留修改并能补回其他章节', async () => {
  mocks.current.set('edited', 2)
  mocks.current.set('lost', 3)
  writeKnowledgeCopy(getProjectDataRoot(mocks.projectPath), 'edited', {
    content: '唯一保留的修改', edited: true, indexedHash: '', indexDirty: true,
  })
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [2, 3])).toMatchObject({ success: true, restored: 1 })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([{ draftId: 2, chapterNumber: 2, status: 'conflict' }])
  expect(await call('kb:read-protected-final-copy', 2, mocks.projectPath)).toBe('唯一保留的修改')
  expect(await call('kb:read-protected-final-copy', 3, mocks.projectPath)).toBeNull()
  expect(readKnowledgeCopy(getProjectDataRoot(mocks.projectPath), 'edited')?.content).toBe('唯一保留的修改')
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [2, 3])).toMatchObject({ success: true, restored: 0 })
})

it('没有确认清单时不能清空，也不能恢复未指定的定稿', async () => {
  await importMaterial('序章唯一副本', '序章.txt')
  await call('kb:clear-all', mocks.projectPath)
  expect(await library()).toEqual([['author-material', '序章.txt', '序章唯一副本']])
  mocks.current.set('new', 2)
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [1])).toMatchObject({ restored: 0 })
  expect(await library()).toHaveLength(1)
})

it('定稿快照无法核实时标明原因，损坏的旧副本不影响其他定稿恢复', async () => {
  mocks.current.set('bad', 1)
  mocks.current.set('broken', 2)
  mocks.current.set('ok', 3)
  mocks.source.mockReturnValueOnce(null)
  writeKnowledgeCopy(getProjectDataRoot(mocks.projectPath), 'broken', { content: '旧文', edited: true, indexedHash: '', indexDirty: true })
  fs.writeFileSync(copyFileOf('broken'), '{')
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
    { chapterNumber: 1, draftId: 1, status: 'unverified' },
    { chapterNumber: 2, draftId: 2, status: 'unreadable' },
    { chapterNumber: 3, draftId: 3, status: 'recoverable' },
  ])
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [2, 3])).toMatchObject({ success: true, restored: 1 })
  expect(fs.readFileSync(copyFileOf('broken'), 'utf8')).toBe('{')
})

it('恢复写入中同章重定稿，撤回刚写的检索但保留原有副本', async () => {
  mocks.current.set('old', 3)
  const content = '雾钟坠入海里'
  const copy = { content, edited: false, indexedHash: createHash('sha256').update(content).digest('hex'), indexDirty: false }
  writeKnowledgeCopy(getProjectDataRoot(mocks.projectPath), 'old', copy)
  mocks.source.mockImplementation((draftId, id) => {
    if (draftId !== 3 || id !== 'old') return null
    return { contentSnapshot: content, targetFileName: '第3章 雾钟.txt' }
  })
  const db = await getConnection(mocks.projectPath)
  const create = db.createTable
  vi.spyOn(db, 'createTable').mockImplementation(async (...args) => {
    mocks.current.clear()
    mocks.source.mockReturnValue(null)
    return Reflect.apply(create, db, args)
  })
  try {
    await call('kb:restore-final-chapters', mocks.projectPath, [3])
    expect(db.createTable).toHaveBeenCalled()
    expect(await library()).toEqual([])
    expect(readKnowledgeCopy(getProjectDataRoot(mocks.projectPath), 'old')).toEqual(copy)
  } finally { mocks.source.mockReset() }
})

function threeFinalChapters() {
  const texts = ['雾钟从船上失落', '雾钟坠入海里', '雾钟深埋海底']
  texts.forEach((_, i) => mocks.current.set('id' + (i + 1), i + 1))
  mocks.source.mockImplementation((chapter, id) => mocks.current.get(id) === chapter
    ? { contentSnapshot: texts[chapter - 1]!, targetFileName: '第' + chapter + '章 雾钟.txt' } : null)
}

it('同名同文的定稿仍按各自的文档 ID 恢复且不重复写入', async () => {
  mocks.current.set('same1', 1)
  mocks.current.set('same2', 2)
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [1])).toMatchObject({ success: true, restored: 1 })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([{ chapterNumber: 2, draftId: 2, status: 'recoverable' }])
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [1, 2])).toMatchObject({ success: true, restored: 1 })
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [1, 2])).toMatchObject({ success: true, restored: 0 })
  for (const docId of mocks.current.keys()) {
    expect(await getDocumentIntegrity(mocks.projectPath, docId)).toMatchObject({ docId, complete: true, chunkCount: 1 })
    expect(readKnowledgeCopy(getProjectDataRoot(mocks.projectPath), docId)?.content).toBe('雾钟坠入海里')
  }
})

it('首章检索写入失败仍补回后两章，重试只补首章', async () => {
  threeFinalChapters()
  const db = await getConnection(mocks.projectPath)
  vi.spyOn(db, 'createTable').mockRejectedValueOnce(new Error('KNOWLEDGE_BASE_UNWRITABLE'))
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [1, 2, 3])).toMatchObject({
    success: false,
    restored: 2,
    restoredDraftIds: [2, 3],
    failed: [{ draftId: 1, chapterNumber: 1, error: 'KNOWLEDGE_BASE_UNWRITABLE' }],
    error: 'KNOWLEDGE_BASE_UNWRITABLE',
  })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([{ chapterNumber: 1, draftId: 1, status: 'recoverable' }])
  expect(readKnowledgeCopy(getProjectDataRoot(mocks.projectPath), 'id1')).toBeNull()
  const hits = await call<{ docId: string; text: string }[]>('kb:search', '雾钟', 5, mocks.projectPath)
  expect(hits.map(({ docId, text }) => [docId, text]).sort()).toEqual([['id2', '雾钟坠入海里'], ['id3', '雾钟深埋海底']])
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [1])).toEqual({
    success: true, restored: 1, restoredDraftIds: [1], failed: [],
  })
  expect(await library()).toHaveLength(3)
})

it('复用一致的旧副本并修复过时标记，恢复的检索可命中', async () => {
  const root = getProjectDataRoot(mocks.projectPath)
  mocks.current.set('old', 3)
  writeKnowledgeCopy(root, 'old', { content: '雾钟坠入海里', edited: false, indexedHash: '', indexDirty: true })
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [3])).toMatchObject({ success: true, restored: 1 })
  expect(await call('kb:list-stale-documents', mocks.projectPath)).toEqual([])
  expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([expect.objectContaining({ docId: 'old' })])
  expect(readKnowledgeCopy(root, 'old')).toMatchObject({ content: '雾钟坠入海里', edited: false, indexDirty: false })
})

it.each([false, true])('检索写入期间重定稿且删除始终失败时，旧稿仍不能被检索，已有资料 %s', async existing => {
  if (existing) await importMaterial('保留原资料', '旧资料.txt')
  const root = getProjectDataRoot(mocks.projectPath)
  const content = '雾钟坠入海里'
  const copy = { content, edited: false, indexedHash: createHash('sha256').update(content).digest('hex'), indexDirty: false }
  writeKnowledgeCopy(root, 'old', copy)
  mocks.current.set('old', 3)
  const db = await getConnection(mocks.projectPath)
  const create = db.createTable, open = db.openTable
  const supersede = vi.fn(() => { mocks.current.clear() })
  vi.spyOn(db, 'createTable').mockImplementation(async (...args) => {
    const table = await Reflect.apply(create, db, args)
    supersede()
    return table
  })
  vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    const table = await Reflect.apply(open, db, args)
    vi.spyOn(table, 'delete').mockRejectedValue(new Error('EIO'))
    const add = table.add
    vi.spyOn(table, 'add').mockImplementation(async (...values) => {
      const result = await Reflect.apply(add, table, values)
      supersede()
      return result
    })
    return table
  })
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [3])).toMatchObject({ restored: 0 })
  expect(supersede).toHaveBeenCalled()
  expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([])
  expect(await library()).toEqual(existing ? [['author-material', '旧资料.txt', '保留原资料']] : [])
  expect(readKnowledgeCopy(root, 'old')).toEqual(copy)
})

it('第二章副本落盘失败，保留第一章和旧副本并继续第三章', async () => {
  const root = getProjectDataRoot(mocks.projectPath)
  const copy = { content: '雾钟坠入海里', edited: false, indexedHash: '', indexDirty: true }
  writeKnowledgeCopy(root, 'id2', copy)
  threeFinalChapters()
  const rename = fs.renameSync
  const fail = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === copyFileOf('id2')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    rename(from, to)
  })
  try {
    expect(await call('kb:restore-final-chapters', mocks.projectPath, [1, 2, 3])).toEqual({
      success: false,
      restored: 2,
      restoredDraftIds: [1, 3],
      failed: [{ draftId: 2, chapterNumber: 2, error: 'KNOWLEDGE_BASE_UNWRITABLE' }],
      error: 'KNOWLEDGE_BASE_UNWRITABLE',
    })
  } finally { fail.mockRestore() }
  expect(readKnowledgeCopy(root, 'id2')).toEqual(copy)
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([{ chapterNumber: 2, draftId: 2, status: 'recoverable' }])
  const hits = await call<{ docId: string; text: string }[]>('kb:search', '雾钟', 5, mocks.projectPath)
  expect(hits.map(({ docId, text }) => [docId, text]).sort()).toEqual([['id1', '雾钟从船上失落'], ['id3', '雾钟深埋海底']])
})

it('检索写入期间旧副本被手改，原样保留手改且不把旧稿放回检索', async () => {
  const root = getProjectDataRoot(mocks.projectPath)
  const edited = { content: '作者手动修改', edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('old', 3)
  writeKnowledgeCopy(root, 'old', { ...edited, content: '雾钟坠入海里', edited: false })
  const db = await getConnection(mocks.projectPath)
  const create = db.createTable
  vi.spyOn(db, 'createTable').mockImplementationOnce(async (...args) => {
    const table = await Reflect.apply(create, db, args)
    writeKnowledgeCopy(root, 'old', edited)
    return table
  })
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [3])).toMatchObject({ restored: 0 })
  expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([])
  expect(await call('kb:read-protected-final-copy', 3, mocks.projectPath)).toBe(edited.content)
  expect(readKnowledgeCopy(root, 'old')).toEqual(edited)
})

it('多章恢复各章失败原因分别回报，单章按 draftId 重试只补该章', async () => {
  const root = getProjectDataRoot(mocks.projectPath)
  threeFinalChapters()
  const rename = fs.renameSync
  const fail = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === copyFileOf('id1')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    if (to === copyFileOf('id3')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    rename(from, to)
  })
  try {
    expect(await call('kb:restore-final-chapters', mocks.projectPath, [1, 2, 3])).toEqual({
      success: false,
      restored: 1,
      restoredDraftIds: [2],
      failed: [
        { draftId: 1, chapterNumber: 1, error: 'KNOWLEDGE_BASE_DISK_FULL' },
        { draftId: 3, chapterNumber: 3, error: 'KNOWLEDGE_BASE_UNWRITABLE' },
      ],
      error: 'KNOWLEDGE_BASE_DISK_FULL',
    })
  } finally { fail.mockRestore() }

  expect(await call('kb:restore-final-chapters', mocks.projectPath, [3])).toEqual({
    success: true,
    restored: 1,
    restoredDraftIds: [3],
    failed: [],
  })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([{ chapterNumber: 1, draftId: 1, status: 'recoverable' }])
  expect(readKnowledgeCopy(root, 'id3')?.content).toBe('雾钟深埋海底')
})

it('清空创作资料返回准确保留定稿数，无定稿时返回 0 且与定稿书架一致', async () => {
  const onlyMaterial = await importMaterial('纯创作资料', '设定.txt')
  expect(await call('kb:clear-all', mocks.projectPath, [onlyMaterial.docId])).toEqual({
    success: true, removedCount: 1, retainedFinalCount: 0, retainedProtectedCount: 0,
  })

  const planning = await importMaterial('新的提纲', '提纲.txt')
  const chapter1 = await importChapter('第一章正文', '第1章 启程.txt')
  const chapter2 = await importChapter('第二章正文', '第2章 夜航.txt')
  mocks.chapters.set(chapter1.docId, 1)
  mocks.chapters.set(chapter2.docId, 2)
  await addChunks(mocks.projectPath, 'ref-book', '拆书.txt', ['参考片段'], undefined, undefined, { corpusKind: 'reference' })

  const cleared = await call<{ success: boolean; removedCount?: number; retainedFinalCount?: number; retainedProtectedCount?: number }>('kb:clear-all', mocks.projectPath, [planning.docId])
  const listed = await call<ListedDocument[]>('kb:list-documents', mocks.projectPath)
  const finalShelfCount = listed.filter(doc => doc.role === 'finalized-chapter').length
  expect(cleared).toEqual({ success: true, removedCount: 1, retainedFinalCount: finalShelfCount, retainedProtectedCount: 0 })
  expect(finalShelfCount).toBe(2)
})

it('普通资料与受保护旧资料并存时，清空回执如实返回删除数与保留受保护资料数且与创作资料书架一致', async () => {
  const first = await importMaterial('普通资料一', '设定一.txt')
  const second = await importMaterial('普通资料二', '设定二.txt')
  await addChunks(mocks.projectPath, 'legacy-protected', '旧版地名.txt', ['旧版地名表内容'])
  const chapter = await importChapter('第一章正文', '第1章 雾钟.txt')
  mocks.chapters.set(chapter.docId, 1)

  const cleared = await call<{ success: boolean; removedCount?: number; retainedFinalCount?: number; retainedProtectedCount?: number }>(
    'kb:clear-all', mocks.projectPath, [first.docId, second.docId],
  )
  const listed = await call<ListedDocument[]>('kb:list-documents', mocks.projectPath)
  const planningShelfCount = listed.filter(doc => doc.role === 'author-material').length
  const finalShelfCount = listed.filter(doc => doc.role === 'finalized-chapter').length
  expect(cleared).toEqual({
    success: true,
    removedCount: 2,
    retainedFinalCount: finalShelfCount,
    retainedProtectedCount: planningShelfCount,
  })
  expect(planningShelfCount).toBe(1)
  expect(finalShelfCount).toBe(1)
})

it('仅有受保护旧资料时，清空回执返回 removedCount 为 0 并如实上报保留受保护资料数', async () => {
  await addChunks(mocks.projectPath, 'legacy-only', '旧版设定.txt', ['仅受保护的旧版灯塔资料'])
  const chapter = await importChapter('第一章正文', '第1章 雾钟.txt')
  mocks.chapters.set(chapter.docId, 1)

  const cleared = await call<{ success: boolean; removedCount?: number; retainedFinalCount?: number; retainedProtectedCount?: number }>(
    'kb:clear-all', mocks.projectPath, ['legacy-only'],
  )
  const listed = await call<ListedDocument[]>('kb:list-documents', mocks.projectPath)
  expect(cleared).toEqual({
    success: true,
    removedCount: 0,
    retainedFinalCount: 1,
    retainedProtectedCount: 1,
  })
  expect(listed.map(doc => doc.id).sort()).toEqual(['legacy-only', chapter.docId].sort())
  expect(await call('kb:search', '灯塔', 5, mocks.projectPath)).toHaveLength(1)
})

it('存在未确认的可清理创作资料时，不删除该资料且不计入受保护资料保留数', async () => {
  const confirmed = await importMaterial('已确认清空的资料', '设定一.txt')
  const unconfirmed = await importMaterial('确认后新导入的潮汐资料', '设定二.txt')
  const chapter = await importChapter('第一章正文', '第1章 雾钟.txt')
  mocks.chapters.set(chapter.docId, 1)

  const cleared = await call<{ success: boolean; removedCount?: number; retainedFinalCount?: number; retainedProtectedCount?: number }>(
    'kb:clear-all', mocks.projectPath, [confirmed.docId],
  )
  const listed = await call<ListedDocument[]>('kb:list-documents', mocks.projectPath)
  expect(cleared).toEqual({
    success: true,
    removedCount: 1,
    retainedFinalCount: 1,
    retainedProtectedCount: 0,
  })
  expect(listed.map(doc => doc.id).sort()).toEqual([unconfirmed.docId, chapter.docId].sort())
  expect(listed.find(doc => doc.id === unconfirmed.docId)?.protectedMaterial).toBeUndefined()
  expect(await call('kb:search', '潮汐资料', 5, mocks.projectPath)).toHaveLength(1)
})

it('冲突旧副本另存为创作资料并覆盖同步：消警、书架可见备份、定稿检索恢复且再次调用幂等', async () => {
  const root = getProjectDataRoot(mocks.projectPath)
  const oldText = '旧版手改批注：三号灯塔下的铜钥匙。'
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', {
    content: oldText, edited: true, indexedHash: '', indexDirty: true,
  })

  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
    { chapterNumber: 3, draftId: 3, status: 'conflict' },
  ])

  const resolved = await call<{
    success: boolean
    backupDocId?: string
    backupFileName?: string
    backupSkippedEmpty?: boolean
    alreadyResolved?: boolean
  }>('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)

  expect(resolved).toMatchObject({
    success: true,
    backupFileName: '第3章旧副本备份.txt',
  })
  expect(resolved.backupDocId).toBeTruthy()
  expect(resolved.backupSkippedEmpty).toBeUndefined()
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([])
  expect(readKnowledgeCopy(root, 'conflict-3')).toMatchObject({
    content: '雾钟坠入海里',
    edited: false,
    indexDirty: false,
  })
  expect(await library()).toEqual([
    ['author-material', '第3章旧副本备份.txt', oldText],
    ['finalized-chapter', '第3章 雾钟.txt', '雾钟坠入海里'],
  ].sort())
  expect(await call('kb:search', '铜钥匙', 5, mocks.projectPath)).toEqual([
    expect.objectContaining({ docId: resolved.backupDocId, role: 'author-material', fileName: '第3章旧副本备份.txt' }),
  ])
  expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([
    expect.objectContaining({ docId: 'conflict-3', role: 'finalized-chapter' }),
  ])

  expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)).toEqual({
    success: true,
    alreadyResolved: true,
  })
})

it('冲突旧副本遇到已有不同内容同名备份时自动编号，阶段 2 失败后重试幂等复用备份并补建索引', async () => {
  const root = getProjectDataRoot(mocks.projectPath)
  await importMaterial('更早的一份旧副本内容', '第3章旧副本备份.txt')
  const oldText = '第二版手改冲突内容：北堤旧钟。'
  const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

  const rename = fs.renameSync
  const failStage2 = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === copyFileOf('conflict-3')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    rename(from, to)
  })
  let firstAttempt!: { success: boolean; backupDocId?: string; backupFileName?: string; error?: string }
  try {
    firstAttempt = await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
  } finally {
    failStage2.mockRestore()
  }

  expect(firstAttempt).toMatchObject({
    success: false,
    backupFileName: '第3章旧副本备份 (2).txt',
    error: 'KNOWLEDGE_BASE_UNWRITABLE',
  })
  expect(firstAttempt.backupDocId).toBeTruthy()
  expect(fs.existsSync(copyFileOf(firstAttempt.backupDocId!))).toBe(true)
  expect(readKnowledgeCopy(root, firstAttempt.backupDocId!)).toMatchObject({ content: oldText })
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
    { chapterNumber: 3, draftId: 3, status: 'conflict' },
  ])

  leaveCopyUnindexed(mocks.projectPath, firstAttempt.backupDocId!, oldText)
  const retry = await call<{ success: boolean; backupDocId?: string; backupFileName?: string }>('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
  expect(retry).toEqual({
    success: true,
    backupDocId: firstAttempt.backupDocId,
    backupFileName: '第3章旧副本备份 (2).txt',
  })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([])
  expect(await call('kb:list-stale-documents', mocks.projectPath)).toEqual([])
  expect(await library()).toEqual([
    ['author-material', '第3章旧副本备份 (2).txt', oldText],
    ['author-material', '第3章旧副本备份.txt', '更早的一份旧副本内容'],
    ['finalized-chapter', '第3章 雾钟.txt', '雾钟坠入海里'],
  ].sort())
  expect(await call('kb:search', '北堤旧钟', 5, mocks.projectPath)).toEqual([
    expect.objectContaining({ docId: firstAttempt.backupDocId, fileName: '第3章旧副本备份 (2).txt' }),
  ])
})

it('阶段 1 写备份失败或卷不支持提交时，不破坏原冲突旧副本也不写入垃圾备份', async () => {
  const root = getProjectDataRoot(mocks.projectPath)
  const oldText = '不能丢失的手改旧副本。'
  const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

  const failStage1 = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
  })
  try {
    expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)).toEqual({
      success: false,
      error: 'KNOWLEDGE_BASE_DISK_FULL',
    })
  } finally {
    failStage1.mockRestore()
  }
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
  expect(await library()).toEqual([])
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
    { chapterNumber: 3, draftId: 3, status: 'conflict' },
  ])

  const noHardLinks = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    throw Object.assign(new Error('ENOTSUP: operation not supported, link'), { code: 'ENOTSUP' })
  })
  try {
    expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)).toEqual({
      success: false,
      error: 'KNOWLEDGE_BASE_VOLUME_UNSUPPORTED',
    })
  } finally {
    noHardLinks.mockRestore()
  }
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
  expect(await library()).toEqual([])
})

it('乐观并发校验：expectedOldContent 不匹配或阶段 2 前磁盘旧副本被修改均报 KNOWLEDGE_BASE_COPY_CHANGED 拒绝覆盖', async () => {
  const root = getProjectDataRoot(mocks.projectPath)
  const currentDiskCopy = { content: '磁盘上最新的手改内容', edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', currentDiskCopy)

  expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, '过期页面看到的旧内容')).toEqual({
    success: false,
    error: 'KNOWLEDGE_BASE_COPY_CHANGED',
  })
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(currentDiskCopy)
  expect(await library()).toEqual([])

  const externallyChanged = { content: '中途被外部改动的内容', edited: true, indexedHash: '', indexDirty: true }
  const db = await getConnection(mocks.projectPath)
  const openTable = db.openTable
  let mutatedDuringStage2 = false
  vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    const table = await Reflect.apply(openTable, db, args)
    if (args[0] === 'documents' && !mutatedDuringStage2) {
      const add = table.add
      vi.spyOn(table, 'add').mockImplementation(async (...values) => {
        const result = await Reflect.apply(add, table, values)
        if (!mutatedDuringStage2 && JSON.stringify(values).includes('conflict-3')) {
          mutatedDuringStage2 = true
          writeKnowledgeCopy(root, 'conflict-3', externallyChanged)
        }
        return result
      })
    }
    return table
  })

  const raced = await call<{ success: boolean; error?: string; backupFileName?: string }>(
    'kb:resolve-protected-final-copy',
    mocks.projectPath,
    3,
    currentDiskCopy.content,
  )
  expect(mutatedDuringStage2).toBe(true)
  expect(raced).toMatchObject({
    success: false,
    error: 'KNOWLEDGE_BASE_COPY_CHANGED',
    backupFileName: '第3章旧副本备份.txt',
  })
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(externallyChanged)
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
    { chapterNumber: 3, draftId: 3, status: 'conflict' },
  ])
  expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([])
})

it.each(['', '   \n\t  '])('空内容或纯空白冲突旧副本跳过建创作资料直接覆盖同步，不触发 KNOWLEDGE_BASE_TEXT_EMPTY 死锁（%j）', async emptyContent => {
  const root = getProjectDataRoot(mocks.projectPath)
  mocks.current.set('conflict-empty', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-empty', {
    content: emptyContent, edited: true, indexedHash: '', indexDirty: true,
  })

  const resolved = await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, emptyContent)
  expect(resolved).toEqual({
    success: true,
    backupSkippedEmpty: true,
  })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([])
  expect(readKnowledgeCopy(root, 'conflict-empty')).toMatchObject({
    content: '雾钟坠入海里',
    edited: false,
    indexDirty: false,
  })
  expect(await library()).toEqual([
    ['finalized-chapter', '第3章 雾钟.txt', '雾钟坠入海里'],
  ])
  expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([
    expect.objectContaining({ docId: 'conflict-empty', role: 'finalized-chapter' }),
  ])
})

function tempWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-'))
  roots.push(root)
  prepareCanonicalStorageFixture(root)
  return root
}

it('冲突解决在备份写入前或定稿覆写提交前遭遇同路径重开（会话租约替换），拒绝提交且不覆写目标文件', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  const copiesDir = path.join(root, 'knowledge-copies')
  const seeded = await importMaterial('已有创作资料', '已有资料.txt')
  const oldText = '同路径重开期间不得误覆盖的手改旧副本。'
  const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

  const db = await getConnection(mocks.projectPath)
  const openTable = db.openTable
  let documentsReads = 0
  let pausedBeforeBackup!: () => void
  const beforeBackupReached = new Promise<void>(resolve => { pausedBeforeBackup = resolve })
  let resumeBeforeBackup!: () => void
  const beforeBackupGate = new Promise<void>(resolve => { resumeBeforeBackup = resolve })

  const openSpy1 = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    if (args[0] === 'documents') {
      documentsReads += 1
      if (documentsReads === 2) {
        pausedBeforeBackup()
        await beforeBackupGate
      }
    }
    return Reflect.apply(openTable, db, args)
  })

  const staleBeforeBackup = call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
  await beforeBackupReached
  mocks.activeLeaseId = 'lease-reopened-1'
  resumeBeforeBackup()
  await expect(staleBeforeBackup).rejects.toThrow('PROJECT_SESSION_STALE')
  openSpy1.mockRestore()

  mocks.activeLeaseId = 'lease'
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
  expect(listTemporaryDirectory(copiesDir).map(entry => entry.name).sort()).toEqual([
    path.basename(copyFileOf(seeded.docId)),
    path.basename(copyFileOf('conflict-3')),
  ].sort())
  expect(await library()).toEqual([['author-material', '已有资料.txt', '已有创作资料']])

  let pausedBeforeCommit!: () => void
  const beforeCommitReached = new Promise<void>(resolve => { pausedBeforeCommit = resolve })
  let resumeBeforeCommit!: () => void
  const beforeCommitGate = new Promise<void>(resolve => { resumeBeforeCommit = resolve })
  let hookedCommit = false

  const openSpy2 = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    const table = await Reflect.apply(openTable, db, args)
    if (args[0] === 'documents' && !hookedCommit) {
      const add = table.add
      vi.spyOn(table, 'add').mockImplementation(async (...values) => {
        const result = await Reflect.apply(add, table, values)
        if (!hookedCommit && JSON.stringify(values).includes('conflict-3')) {
          hookedCommit = true
          pausedBeforeCommit()
          await beforeCommitGate
        }
        return result
      })
    }
    return table
  })

  const staleBeforeCommit = call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
  await beforeCommitReached
  mocks.activeLeaseId = 'lease-reopened-2'
  resumeBeforeCommit()
  await expect(staleBeforeCommit).rejects.toThrow('PROJECT_SESSION_STALE')
  openSpy2.mockRestore()
  expect(hookedCommit).toBe(true)

  mocks.activeLeaseId = 'lease'
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
    { chapterNumber: 3, draftId: 3, status: 'conflict' },
  ])
  expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([])
})

it('阶段 1 备份索引发布失败时清理未发布备份 JSON，不留孤立文件；备份已发布但阶段 2 同步失败时保留已发布备份 JSON', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  const copiesDir = path.join(root, 'knowledge-copies')
  const oldText = '索引发布失败时不得留孤立副本的旧稿。'
  const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

  const db = await getConnection(mocks.projectPath)
  const createTable = db.createTable
  const failBackupPublish = vi.spyOn(db, 'createTable').mockImplementation(async (...args) => {
    if (args[0] === 'chunks') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    return Reflect.apply(createTable, db, args)
  })
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)).toEqual({
      success: false,
      error: 'KNOWLEDGE_BASE_DISK_FULL',
    })
  } finally {
    failBackupPublish.mockRestore()
    errorSpy.mockRestore()
  }

  expect(listTemporaryDirectory(copiesDir).map(entry => entry.name)).toEqual([path.basename(copyFileOf('conflict-3'))])
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
  expect(await library()).toEqual([])

  const rename = fs.renameSync
  const failStage2 = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === copyFileOf('conflict-3')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    rename(from, to)
  })
  let stage2Failed!: { success: boolean; backupDocId?: string; backupFileName?: string; error?: string }
  try {
    stage2Failed = await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
  } finally {
    failStage2.mockRestore()
  }

  expect(stage2Failed).toMatchObject({
    success: false,
    backupFileName: '第3章旧副本备份.txt',
    error: 'KNOWLEDGE_BASE_UNWRITABLE',
  })
  expect(stage2Failed.backupDocId).toBeTruthy()
  expect(fs.existsSync(copyFileOf(stage2Failed.backupDocId!))).toBe(true)
  expect(readKnowledgeCopy(root, stage2Failed.backupDocId!)).toMatchObject({ content: oldText })
  expect(listTemporaryDirectory(copiesDir).map(entry => entry.name).sort()).toEqual([
    path.basename(copyFileOf('conflict-3')),
    path.basename(copyFileOf(stage2Failed.backupDocId!)),
  ].sort())
})

it.each(['deleted', 'corrupted', 'tampered'] as const)(
  '阶段 1 与阶段 2 之间备份 JSON 被%s时，覆写中止且原受保护旧副本保持原样',
  async mutation => {
    mocks.projectPath = tempWorkspace()
    const root = getProjectDataRoot(mocks.projectPath)
    const copiesDir = path.join(root, 'knowledge-copies')
    const oldText = '二次校验期间不得丢失的手改旧副本。'
    const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
    const conflictFileName = path.basename(copyFileOf('conflict-3'))
    mocks.current.set('conflict-3', 3)
    mocks.chapters = new Map(mocks.current)
    writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

    const db = await getConnection(mocks.projectPath)
    const openTable = db.openTable
    let tamperedBackup = false
    const openSpy = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
      const table = await Reflect.apply(openTable, db, args)
      if (args[0] === 'documents' && !tamperedBackup) {
        const add = table.add
        vi.spyOn(table, 'add').mockImplementation(async (...values) => {
          const result = await Reflect.apply(add, table, values)
          if (!tamperedBackup && JSON.stringify(values).includes('conflict-3')) {
            tamperedBackup = true
            const backupEntry = listTemporaryDirectory(copiesDir).find(entry => entry.name !== conflictFileName)
            expect(backupEntry).toBeDefined()
            const backupPath = path.join(copiesDir, backupEntry!.name)
            if (mutation === 'deleted') {
              fs.rmSync(backupPath)
            } else if (mutation === 'corrupted') {
              fs.writeFileSync(backupPath, '{broken')
            } else {
              const current = JSON.parse(fs.readFileSync(backupPath, 'utf8')) as Record<string, unknown>
              fs.writeFileSync(backupPath, JSON.stringify({ ...current, content: '被外部篡改的备份内容' }))
            }
          }
          return result
        })
      }
      return table
    })

    let result!: { success: boolean; error?: string; backupDocId?: string }
    try {
      result = await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
    } finally {
      openSpy.mockRestore()
    }

    expect(tamperedBackup).toBe(true)
    expect(result).toMatchObject({
      success: false,
      error: 'KNOWLEDGE_BASE_OPERATION_FAILED',
    })
    expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
    expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
      { chapterNumber: 3, draftId: 3, status: 'conflict' },
    ])
    expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([])
  },
)

it.each([false, true])(
  '已有备份保留了 documents 行与已索引标记但缺少 chunk（已有 chunks 表: %s）时，重试先补全备份 chunk 并可检索，补全失败则中止',
  async hasChunksTable => {
    mocks.projectPath = tempWorkspace()
    const root = getProjectDataRoot(mocks.projectPath)
    if (hasChunksTable) {
      await importMaterial('预先存在的背景资料。', '背景.txt')
    }
    const oldText = '残留零分块备份的冲突旧稿：青铜海图。'
    const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
    mocks.current.set('conflict-3', 3)
    mocks.chapters = new Map(mocks.current)
    writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

    const db = await getConnection(mocks.projectPath)
    const createTable = db.createTable
    const openTable = db.openTable
    const createSpy = vi.spyOn(db, 'createTable').mockImplementation(async (...args) => {
      if (args[0] === 'chunks') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      return Reflect.apply(createTable, db, args)
    })
    const openSpy = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
      const table = await Reflect.apply(openTable, db, args)
      if (args[0] === 'chunks') {
        vi.spyOn(table, 'add').mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
      }
      if (args[0] === 'documents') {
        vi.spyOn(table, 'delete').mockRejectedValue(new Error('EIO'))
      }
      return table
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)).toEqual({
        success: false,
        error: 'KNOWLEDGE_BASE_DISK_FULL',
      })
    } finally {
      createSpy.mockRestore()
      openSpy.mockRestore()
      errorSpy.mockRestore()
      warnSpy.mockRestore()
    }

    const docsAfterFailure = await call<ListedDocument[]>('kb:list-documents', mocks.projectPath)
    const orphanedBackup = docsAfterFailure.find(doc => doc.fileName === '第3章旧副本备份.txt')
    expect(orphanedBackup).toBeDefined()
    expect(await call('kb:read-document-copy', orphanedBackup!.id, mocks.projectPath)).toMatchObject({
      available: true,
      content: oldText,
      indexStatus: 'current',
    })
    expect(await getDocumentIntegrity(mocks.projectPath, orphanedBackup!.id)).toMatchObject({
      docId: orphanedBackup!.id,
      chunkCount: 0,
      complete: false,
    })
    expect(await call('kb:search', '青铜海图', 5, mocks.projectPath)).toEqual([])
    expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)

    const failRebuild = hasChunksTable
      ? vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
          const table = await Reflect.apply(openTable, db, args)
          if (args[0] === 'chunks') {
            vi.spyOn(table, 'mergeInsert').mockImplementation(() => {
              throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
            })
          }
          return table
        })
      : vi.spyOn(db, 'createTable').mockImplementation(async (...args) => {
          if (args[0] === 'chunks') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
          return Reflect.apply(createTable, db, args)
        })
    try {
      expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)).toEqual({
        success: false,
        error: 'KNOWLEDGE_BASE_DISK_FULL',
      })
    } finally {
      failRebuild.mockRestore()
    }
    expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
    expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
      { chapterNumber: 3, draftId: 3, status: 'conflict' },
    ])

    const retried = await call<{ success: boolean; backupDocId?: string; backupFileName?: string }>(
      'kb:resolve-protected-final-copy',
      mocks.projectPath,
      3,
      oldText,
    )
    expect(retried).toEqual({
      success: true,
      backupDocId: orphanedBackup!.id,
      backupFileName: '第3章旧副本备份.txt',
    })
    expect(await getDocumentIntegrity(mocks.projectPath, orphanedBackup!.id)).toMatchObject({
      docId: orphanedBackup!.id,
      chunkCount: 1,
      complete: true,
    })
    expect(await getDocumentIntegrity(mocks.projectPath, 'conflict-3')).toMatchObject({
      docId: 'conflict-3',
      chunkCount: 1,
      complete: true,
    })
    expect(await call('kb:search', '青铜海图', 5, mocks.projectPath)).toEqual([
      expect.objectContaining({ docId: orphanedBackup!.id, role: 'author-material', fileName: '第3章旧副本备份.txt' }),
    ])
    expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([
      expect.objectContaining({ docId: 'conflict-3', role: 'finalized-chapter' }),
    ])
    const snapshot = await readPortableKnowledgeSnapshot(root)
    expect(snapshot.documents.some(doc => doc.docId === orphanedBackup!.id)).toBe(true)
    expect(snapshot.documents.some(doc => doc.docId === 'conflict-3')).toBe(true)
  },
)

it('阶段 2 写回失败且 chunks 表回滚失败留下残余 chunk 后，再次重试替换残余 chunk 且无重复、便携导出正常', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  const oldText = '残余分块场景手改旧稿：北港白帆。'
  const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

  const db = await getConnection(mocks.projectPath)
  const openTable = db.openTable
  const rename = fs.renameSync
  const failCopyWrite = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === copyFileOf('conflict-3')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    rename(from, to)
  })
  const failChunkRollback = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    const table = await Reflect.apply(openTable, db, args)
    if (args[0] === 'chunks') {
      vi.spyOn(table, 'restore').mockRejectedValue(new Error('EIO'))
    }
    return table
  })
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  let firstAttempt!: { success: boolean; backupDocId?: string; backupFileName?: string; error?: string }
  try {
    firstAttempt = await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
  } finally {
    failCopyWrite.mockRestore()
    failChunkRollback.mockRestore()
    errorSpy.mockRestore()
  }

  expect(firstAttempt).toMatchObject({
    success: false,
    backupFileName: '第3章旧副本备份.txt',
    error: 'KNOWLEDGE_BASE_UNWRITABLE',
  })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
    { chapterNumber: 3, draftId: 3, status: 'conflict' },
  ])
  const chunksBeforeRetry = await db.openTable('chunks')
  try {
    expect(await chunksBeforeRetry.countRows("`docId` = 'conflict-3'")).toBe(1)
  } finally {
    chunksBeforeRetry.close()
  }

  const failSecondAttempt = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === copyFileOf('conflict-3')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    rename(from, to)
  })
  try {
    expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)).toMatchObject({
      success: false,
      error: 'KNOWLEDGE_BASE_UNWRITABLE',
    })
  } finally {
    failSecondAttempt.mockRestore()
  }
  const chunksAfterFailedRetry = await db.openTable('chunks')
  try {
    expect(await chunksAfterFailedRetry.countRows("`docId` = 'conflict-3'")).toBe(1)
  } finally {
    chunksAfterFailedRetry.close()
  }
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)

  const resolved = await call<{ success: boolean; backupDocId?: string; backupFileName?: string }>(
    'kb:resolve-protected-final-copy',
    mocks.projectPath,
    3,
    oldText,
  )
  expect(resolved).toEqual({
    success: true,
    backupDocId: firstAttempt.backupDocId,
    backupFileName: '第3章旧副本备份.txt',
  })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([])
  expect(await getDocumentIntegrity(mocks.projectPath, 'conflict-3')).toMatchObject({
    docId: 'conflict-3',
    chunkCount: 1,
    complete: true,
  })
  const chunksAfterSuccess = await db.openTable('chunks')
  try {
    expect(await chunksAfterSuccess.countRows("`docId` = 'conflict-3'")).toBe(1)
  } finally {
    chunksAfterSuccess.close()
  }
  const snapshot = await readPortableKnowledgeSnapshot(root)
  expect(snapshot.documents.find(doc => doc.docId === 'conflict-3')?.chunks).toHaveLength(1)
})

it('addChunksInternal 在打开 documents 表并检查列之后的真正写入前复核 assertActive，租约失效时拒绝写入', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  const copiesDir = path.join(root, 'knowledge-copies')
  const seeded = await importMaterial('已有创作资料', '已有资料.txt')
  const oldText = '写入前二次复核租约不得误写的手改旧副本。'
  const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

  const db = await getConnection(mocks.projectPath)
  const openTable = db.openTable
  let pausedAtSchema!: () => void
  const schemaReached = new Promise<void>(resolve => { pausedAtSchema = resolve })
  let resumeSchema!: () => void
  const schemaGate = new Promise<void>(resolve => { resumeSchema = resolve })
  let documentsOpens = 0
  let pausedOnce = false
  let documentsAddCalls = 0
  let chunksAddCalls = 0

  const openSpy = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    const table = await Reflect.apply(openTable, db, args)
    if (args[0] === 'documents') {
      documentsOpens += 1
      if (documentsOpens === 3) {
        const schema = table.schema
        vi.spyOn(table, 'schema').mockImplementation(async () => {
          const result = await Reflect.apply(schema, table, [])
          if (!pausedOnce) {
            pausedOnce = true
            pausedAtSchema()
            await schemaGate
          }
          return result
        })
        const add = table.add
        vi.spyOn(table, 'add').mockImplementation(async (...values) => {
          documentsAddCalls += 1
          return Reflect.apply(add, table, values)
        })
      }
    }
    if (args[0] === 'chunks') {
      const add = table.add
      vi.spyOn(table, 'add').mockImplementation(async (...values) => {
        chunksAddCalls += 1
        return Reflect.apply(add, table, values)
      })
    }
    return table
  })

  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  const pending = call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
  await schemaReached
  mocks.activeLeaseId = 'lease-reopened-before-docs-add'
  resumeSchema()
  try {
    await expect(pending).rejects.toThrow('PROJECT_SESSION_STALE')
  } finally {
    openSpy.mockRestore()
    errorSpy.mockRestore()
  }

  mocks.activeLeaseId = 'lease'
  expect(pausedOnce).toBe(true)
  expect(documentsAddCalls).toBe(0)
  expect(chunksAddCalls).toBe(0)
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
  expect(listTemporaryDirectory(copiesDir).map(entry => entry.name).sort()).toEqual([
    path.basename(copyFileOf(seeded.docId)),
    path.basename(copyFileOf('conflict-3')),
  ].sort())
  expect(await library()).toEqual([['author-material', '已有资料.txt', '已有创作资料']])

  let active = true
  let directSchemaPaused!: () => void
  const directSchemaReached = new Promise<void>(resolve => { directSchemaPaused = resolve })
  let directResume!: () => void
  const directGate = new Promise<void>(resolve => { directResume = resolve })
  let directPaused = false
  let directAddCalls = 0
  const directOpenSpy = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    const table = await Reflect.apply(openTable, db, args)
    if (args[0] === 'documents') {
      const schema = table.schema
      vi.spyOn(table, 'schema').mockImplementation(async () => {
        const result = await Reflect.apply(schema, table, [])
        if (!directPaused) {
          directPaused = true
          directSchemaPaused()
          await directGate
        }
        return result
      })
      const add = table.add
      vi.spyOn(table, 'add').mockImplementation(async (...values) => {
        directAddCalls += 1
        return Reflect.apply(add, table, values)
      })
    }
    return table
  })
  const directErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  const directWrite = addChunks(mocks.projectPath, 'stale-direct', '过期直接写入.txt', ['不应落盘的正文'], undefined, undefined, {
    corpusKind: 'project-knowledge',
    materialRole: 'author-material',
    assertActive: () => {
      if (!active) throw new Error('PROJECT_SESSION_STALE')
    },
  })
  await directSchemaReached
  active = false
  directResume()
  let directResult!: { success: boolean; chunkCount: number; error?: string }
  try {
    directResult = await directWrite
  } finally {
    directOpenSpy.mockRestore()
    directErrorSpy.mockRestore()
  }

  expect(directPaused).toBe(true)
  expect(directAddCalls).toBe(0)
  expect(directResult).toEqual({
    success: false,
    chunkCount: 0,
    error: 'PROJECT_SESSION_STALE',
  })
  expect(await getDocumentIntegrity(mocks.projectPath, 'stale-direct')).toBeNull()
})

async function seedLegacyVectorChunksTable(projectPath: string, withCorpusKind = false): Promise<void> {
  const db = await getConnection(projectPath)
  const legacyVector = Array.from({ length: 8 }, (_, index) => (index + 1) / 8)
  const chunkFields = [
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
    ...(withCorpusKind ? [new Field('corpusKind', new Utf8())] : []),
  ]
  const chunks = await db.createTable('chunks', [{
    id: 'legacy-seed-chunk',
    docId: 'legacy-seed',
    fileName: '旧资料.txt',
    chapterNumber: null,
    chapterTitle: null,
    text: '旧版本向量资料正文',
    vector: legacyVector,
    chunkIndex: 0,
    totalChunks: 1,
    importedAt: '2026-01-01T00:00:00.000Z',
    ...(withCorpusKind ? { corpusKind: 'unknown' } : {}),
  }], {
    schema: new ArrowSchema(chunkFields),
  })
  chunks.close()
  const docs = await db.createTable('documents', [{
    id: 'legacy-seed',
    fileName: '旧资料.txt',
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
  docs.close()
}

it('老版本作品（generation: 0, tableName: chunks, status: active）复用已有纯字词备份重试冲突解决成功', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  await seedLegacyVectorChunksTable(mocks.projectPath)
  expect(await getEmbeddingSpaces(mocks.projectPath)).toMatchObject({
    activeGeneration: 0,
    spaces: [expect.objectContaining({ generation: 0, tableName: 'chunks', status: 'active' })],
  })

  const oldText = '老版本作品冲突旧副本：石桥老钟。'
  const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

  const rename = fs.renameSync
  const failStage2 = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === copyFileOf('conflict-3')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    rename(from, to)
  })
  let firstAttempt!: { success: boolean; backupDocId?: string; backupFileName?: string; error?: string }
  try {
    firstAttempt = await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
  } finally {
    failStage2.mockRestore()
  }
  expect(firstAttempt).toMatchObject({
    success: false,
    backupFileName: '第3章旧副本备份.txt',
    error: 'KNOWLEDGE_BASE_UNWRITABLE',
  })
  expect(await getDocumentIntegrity(mocks.projectPath, firstAttempt.backupDocId!)).toMatchObject({
    docId: firstAttempt.backupDocId,
    chunkCount: 1,
    complete: true,
    embeddingGenerations: [expect.objectContaining({ generation: 0, tableName: 'chunks', status: 'active', chunkCount: 0, complete: true })],
  })

  const retried = await call<{ success: boolean; backupDocId?: string; backupFileName?: string }>(
    'kb:resolve-protected-final-copy',
    mocks.projectPath,
    3,
    oldText,
  )
  expect(retried).toEqual({
    success: true,
    backupDocId: firstAttempt.backupDocId,
    backupFileName: '第3章旧副本备份.txt',
  })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([])
  expect(await getDocumentIntegrity(mocks.projectPath, 'conflict-3')).toMatchObject({
    docId: 'conflict-3',
    chunkCount: 1,
    complete: true,
  })
  expect(await call('kb:search', '石桥老钟', 5, mocks.projectPath)).toEqual([
    expect.objectContaining({ docId: firstAttempt.backupDocId, role: 'author-material' }),
  ])
  expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)).toEqual({
    success: true,
    alreadyResolved: true,
  })

  const secondOldText = '老版本作品需重建索引的冲突旧副本：旧灯塔铜铃。'
  mocks.current.set('conflict-4', 4)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-4', { content: secondOldText, edited: true, indexedHash: '', indexDirty: true })
  const failStage2Again = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === copyFileOf('conflict-4')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    rename(from, to)
  })
  let dirtyFirst!: { success: boolean; backupDocId?: string; backupFileName?: string; error?: string }
  try {
    dirtyFirst = await call('kb:resolve-protected-final-copy', mocks.projectPath, 4, secondOldText)
  } finally {
    failStage2Again.mockRestore()
  }
  expect(dirtyFirst.backupDocId).toBeTruthy()
  leaveCopyUnindexed(mocks.projectPath, dirtyFirst.backupDocId!, secondOldText)
  const dirtyRetry = await call<{ success: boolean; backupDocId?: string; backupFileName?: string }>(
    'kb:resolve-protected-final-copy',
    mocks.projectPath,
    4,
    secondOldText,
  )
  expect(dirtyRetry).toEqual({
    success: true,
    backupDocId: dirtyFirst.backupDocId,
    backupFileName: '第4章旧副本备份.txt',
  })
  expect(await getDocumentIntegrity(mocks.projectPath, dirtyFirst.backupDocId!)).toMatchObject({
    docId: dirtyFirst.backupDocId,
    chunkCount: 1,
    complete: true,
  })
})

it('已升级至 chunks__space_1（generation: 0 inactive、generation: 1 active）的作品复用已有备份重试冲突解决成功', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  await seedLegacyVectorChunksTable(mocks.projectPath, true)
  const upgradedIdentity = { modelFingerprint: 'test/upgraded-space-1', distanceMetric: 'l2' }
  const upgradedVector = Array.from({ length: 16 }, (_, index) => (index + 1) / 16)
  const round = await openEmbeddingRebuild(mocks.projectPath, upgradedIdentity, upgradedVector.length)
  expect(round?.missing).toHaveLength(1)
  await storeRebuiltVectors(mocks.projectPath, round!.space, round!.missing.map(id => ({ id, vector: upgradedVector })))
  await openEmbeddingRebuild(mocks.projectPath, upgradedIdentity, upgradedVector.length)
  expect(await getEmbeddingSpaces(mocks.projectPath)).toMatchObject({
    activeGeneration: 1,
    spaces: expect.arrayContaining([
      expect.objectContaining({ generation: 0, tableName: 'chunks', status: 'inactive' }),
      expect.objectContaining({ generation: 1, tableName: 'chunks__space_1', status: 'active' }),
    ]),
  })

  const oldText = '已升级作品冲突旧副本：东湾灯塔手记。'
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', { content: oldText, edited: true, indexedHash: '', indexDirty: true })

  const rename = fs.renameSync
  const failStage2 = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === copyFileOf('conflict-3')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    rename(from, to)
  })
  let firstAttempt!: { success: boolean; backupDocId?: string; backupFileName?: string; error?: string }
  try {
    firstAttempt = await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
  } finally {
    failStage2.mockRestore()
  }
  expect(firstAttempt).toMatchObject({
    success: false,
    backupFileName: '第3章旧副本备份.txt',
    error: 'KNOWLEDGE_BASE_UNWRITABLE',
  })

  const retried = await call<{ success: boolean; backupDocId?: string; backupFileName?: string }>(
    'kb:resolve-protected-final-copy',
    mocks.projectPath,
    3,
    oldText,
  )
  expect(retried).toEqual({
    success: true,
    backupDocId: firstAttempt.backupDocId,
    backupFileName: '第3章旧副本备份.txt',
  })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([])
  expect(await getDocumentIntegrity(mocks.projectPath, firstAttempt.backupDocId!)).toMatchObject({
    docId: firstAttempt.backupDocId,
    chunkCount: 1,
    complete: true,
  })
  expect(await getDocumentIntegrity(mocks.projectPath, 'conflict-3')).toMatchObject({
    docId: 'conflict-3',
    chunkCount: 1,
    complete: true,
  })
  expect(await call('kb:search', '东湾灯塔手记', 5, mocks.projectPath)).toEqual([
    expect.objectContaining({ docId: firstAttempt.backupDocId, role: 'author-material' }),
  ])
})

it('阶段 2 写回副本失败且 documents 表回滚失败残留行时，不隐藏冲突且重试真正修复而非误报 alreadyResolved', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  const oldText = 'documents 回滚失败残留场景的手改旧稿：铁锚巷。'
  const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

  const db = await getConnection(mocks.projectPath)
  const openTable = db.openTable
  const rename = fs.renameSync
  const failCopyWrite = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === copyFileOf('conflict-3')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    rename(from, to)
  })
  const failDocsRollback = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    const table = await Reflect.apply(openTable, db, args)
    if (args[0] === 'documents') {
      vi.spyOn(table, 'restore').mockRejectedValue(new Error('EIO'))
    }
    return table
  })
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  let firstAttempt!: { success: boolean; backupDocId?: string; backupFileName?: string; error?: string }
  try {
    firstAttempt = await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
  } finally {
    failCopyWrite.mockRestore()
    failDocsRollback.mockRestore()
    errorSpy.mockRestore()
  }

  expect(firstAttempt).toMatchObject({
    success: false,
    backupFileName: '第3章旧副本备份.txt',
    error: 'KNOWLEDGE_BASE_UNWRITABLE',
  })
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
  expect(await getDocumentIntegrity(mocks.projectPath, 'conflict-3')).toMatchObject({
    docId: 'conflict-3',
    chunkCount: 0,
    complete: false,
  })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
    { chapterNumber: 3, draftId: 3, status: 'conflict' },
  ])
  expect(await call('kb:read-protected-final-copy', 3, mocks.projectPath)).toBe(oldText)

  const retried = await call<{ success: boolean; alreadyResolved?: boolean; backupDocId?: string; backupFileName?: string }>(
    'kb:resolve-protected-final-copy',
    mocks.projectPath,
    3,
    oldText,
  )
  expect(retried).toEqual({
    success: true,
    backupDocId: firstAttempt.backupDocId,
    backupFileName: '第3章旧副本备份.txt',
  })
  expect(retried.alreadyResolved).toBeUndefined()
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([])
  expect(readKnowledgeCopy(root, 'conflict-3')).toMatchObject({
    content: '雾钟坠入海里',
    edited: false,
    indexDirty: false,
  })
  expect(await getDocumentIntegrity(mocks.projectPath, 'conflict-3')).toMatchObject({
    docId: 'conflict-3',
    chunkCount: 1,
    complete: true,
  })
  expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([
    expect.objectContaining({ docId: 'conflict-3', role: 'finalized-chapter' }),
  ])
  const snapshot = await readPortableKnowledgeSnapshot(root)
  expect(snapshot.documents.find(doc => doc.docId === 'conflict-3')?.chunks).toHaveLength(1)
  expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)).toEqual({
    success: true,
    alreadyResolved: true,
  })
})

it('弹窗打开期间原 draftId 被重开或新定稿替代不再位于 currentKnowledgeLinks 时，返回 KNOWLEDGE_BASE_COPY_CHANGED 而非 alreadyResolved', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  const oldText = '被重开或替代后不得谎称已同步的旧副本。'
  const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

  expect(await call('kb:read-protected-final-copy', 3, mocks.projectPath)).toBe(oldText)

  mocks.current.delete('conflict-3')
  expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)).toEqual({
    success: false,
    error: 'KNOWLEDGE_BASE_COPY_CHANGED',
  })
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
  expect(await library()).toEqual([])

  mocks.current.set('replaced-final-3', 4)
  expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)).toEqual({
    success: false,
    error: 'KNOWLEDGE_BASE_COPY_CHANGED',
  })
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
  expect(await library()).toEqual([])
})

it('复用备份修复分块期间发生同路径会话租约替换时，中止并回滚表改动且不覆写备份与定稿', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  const oldText = '修复备份期间租约替换测试旧稿：礁石灯标。'
  const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

  const backup = await importMaterial(oldText, '第3章旧副本备份.txt')
  const db = await getConnection(mocks.projectPath)
  const chunksTable = await db.openTable('chunks')
  try {
    await chunksTable.delete(`\`docId\` = '${backup.docId}'`)
  } finally {
    chunksTable.close()
  }
  expect(await getDocumentIntegrity(mocks.projectPath, backup.docId)).toMatchObject({
    docId: backup.docId,
    chunkCount: 0,
    complete: false,
  })

  const openTable = db.openTable
  let pausedAtRepair!: () => void
  const repairReached = new Promise<void>(resolve => { pausedAtRepair = resolve })
  let resumeRepair!: () => void
  const repairGate = new Promise<void>(resolve => { resumeRepair = resolve })
  let pausedOnce = false
  const openSpy = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    const table = await Reflect.apply(openTable, db, args)
    if (args[0] === 'documents') {
      const update = table.update
      vi.spyOn(table, 'update').mockImplementation(async (...values) => {
        const result = await Reflect.apply(update, table, values)
        if (!pausedOnce) {
          pausedOnce = true
          pausedAtRepair()
          await repairGate
        }
        return result
      })
    }
    return table
  })

  const pending = call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
  await repairReached
  mocks.activeLeaseId = 'lease-reopened-during-backup-repair'
  resumeRepair()
  try {
    await expect(pending).rejects.toThrow('PROJECT_SESSION_STALE')
  } finally {
    openSpy.mockRestore()
  }

  mocks.activeLeaseId = 'lease'
  expect(pausedOnce).toBe(true)
  expect(await getDocumentIntegrity(mocks.projectPath, backup.docId)).toMatchObject({
    docId: backup.docId,
    chunkCount: 0,
    complete: false,
  })
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
    { chapterNumber: 3, draftId: 3, status: 'conflict' },
  ])
  expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([])
})

it.each([false, true])(
  '复用备份修复分块期间外部改写磁盘备份 JSON（原备份未索引: %s）时，中止并回滚表改动，绝不用旧快照覆盖外部改动',
  async wasUnindexed => {
    mocks.projectPath = tempWorkspace()
    const root = getProjectDataRoot(mocks.projectPath)
    const oldText = '修复备份期间外部改写测试旧稿：南港船坞。'
    const externalEdit = { content: '外部进程刚保存的新备份内容', edited: true, indexedHash: '', indexDirty: true }
    const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
    mocks.current.set('conflict-3', 3)
    mocks.chapters = new Map(mocks.current)
    writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

    const backup = await importMaterial(oldText, '第3章旧副本备份.txt')
    const db = await getConnection(mocks.projectPath)
    if (wasUnindexed) {
      leaveCopyUnindexed(mocks.projectPath, backup.docId, oldText)
    } else {
      const chunksTable = await db.openTable('chunks')
      try {
        await chunksTable.delete(`\`docId\` = '${backup.docId}'`)
      } finally {
        chunksTable.close()
      }
    }

    const openTable = db.openTable
    let externallyMutated = false
    const openSpy = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
      const table = await Reflect.apply(openTable, db, args)
      if (args[0] === 'documents') {
        const update = table.update
        vi.spyOn(table, 'update').mockImplementation(async (...values) => {
          const result = await Reflect.apply(update, table, values)
          if (!externallyMutated) {
            externallyMutated = true
            writeKnowledgeCopy(root, backup.docId, externalEdit)
          }
          return result
        })
      }
      return table
    })

    let result!: { success: boolean; error?: string }
    try {
      result = await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
    } finally {
      openSpy.mockRestore()
    }

    expect(externallyMutated).toBe(true)
    expect(result).toEqual({
      success: false,
      error: 'KNOWLEDGE_BASE_OPERATION_FAILED',
    })
    expect(readKnowledgeCopy(root, backup.docId)).toEqual(externalEdit)
    expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
    expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
      { chapterNumber: 3, draftId: 3, status: 'conflict' },
    ])
    if (!wasUnindexed) {
      expect(await getDocumentIntegrity(mocks.projectPath, backup.docId)).toMatchObject({
        docId: backup.docId,
        chunkCount: 0,
        complete: false,
      })
    }
    expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([])
  },
)

it('复用备份在完整性检查期间被外部改写时，修复入口校验中止且不覆写外部改动、不写入表', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  const oldText = '完整性检查期间外部改写测试旧稿：北礁灯塔。'
  const externalEdit = { content: '完整性检查暂停期间写入的外部修订', edited: true, indexedHash: '', indexDirty: true }
  const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

  const backup = await importMaterial(oldText, '第3章旧副本备份.txt')
  const db = await getConnection(mocks.projectPath)
  const chunksTable = await db.openTable('chunks')
  try {
    await chunksTable.delete(`\`docId\` = '${backup.docId}'`)
  } finally {
    chunksTable.close()
  }

  const openTable = db.openTable
  let mutatedDuringIntegrity = false
  let mergeInsertCalls = 0
  const openSpy = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    const table = await Reflect.apply(openTable, db, args)
    if (args[0] === 'chunks') {
      if (!mutatedDuringIntegrity) {
        mutatedDuringIntegrity = true
        writeKnowledgeCopy(root, backup.docId, externalEdit)
      }
      const mergeInsert = table.mergeInsert
      vi.spyOn(table, 'mergeInsert').mockImplementation((...mergeArgs) => {
        mergeInsertCalls += 1
        return Reflect.apply(mergeInsert, table, mergeArgs)
      })
    }
    return table
  })

  let result!: { success: boolean; error?: string }
  try {
    result = await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldText)
  } finally {
    openSpy.mockRestore()
  }

  expect(mutatedDuringIntegrity).toBe(true)
  expect(mergeInsertCalls).toBe(0)
  expect(result).toEqual({
    success: false,
    error: 'KNOWLEDGE_BASE_OPERATION_FAILED',
  })
  expect(readKnowledgeCopy(root, backup.docId)).toEqual(externalEdit)
  expect(readKnowledgeCopy(root, 'conflict-3')).toEqual(conflictCopy)
  expect(await getDocumentIntegrity(mocks.projectPath, backup.docId)).toMatchObject({
    docId: backup.docId,
    chunkCount: 0,
    complete: false,
  })
})

it('定稿文档行与已同步本地副本俱在但 canonical chunks 缺失或残缺时，missingFinalChapters 如实检出且 restoreFinalChapters 可恢复', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  const chapter = await importChapter('雾钟坠入海里', '第3章 雾钟.txt')
  mocks.current.set(chapter.docId, 3)
  mocks.chapters = new Map(mocks.current)

  expect(readKnowledgeCopy(root, chapter.docId)).toMatchObject({
    content: '雾钟坠入海里',
    edited: false,
    indexDirty: false,
  })

  const db = await getConnection(mocks.projectPath)
  const chunksTable = await db.openTable('chunks')
  try {
    await chunksTable.delete(`\`docId\` = '${chapter.docId}'`)
  } finally {
    chunksTable.close()
  }

  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
    { chapterNumber: 3, draftId: 3, status: 'recoverable' },
  ])
  expect(await call('kb:missing-final-chapters', mocks.projectPath, 3)).toEqual([
    { chapterNumber: 3, draftId: 3, status: 'recoverable' },
  ])
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [3])).toEqual({
    success: true,
    restored: 1,
    restoredDraftIds: [3],
    failed: [],
  })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([])
  expect(await getDocumentIntegrity(mocks.projectPath, chapter.docId)).toMatchObject({
    docId: chapter.docId,
    chunkCount: 1,
    complete: true,
  })
  expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([
    expect.objectContaining({ docId: chapter.docId, role: 'finalized-chapter' }),
  ])

  const docsTable = await db.openTable('documents')
  try {
    await docsTable.update({ where: `id = '${chapter.docId}'`, values: { chunkCount: 2 } })
  } finally {
    docsTable.close()
  }
  expect(await call('kb:missing-final-chapters', mocks.projectPath, 3)).toEqual([
    { chapterNumber: 3, draftId: 3, status: 'recoverable' },
  ])
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [3])).toEqual({
    success: true,
    restored: 1,
    restoredDraftIds: [3],
    failed: [],
  })
  expect(await call('kb:missing-final-chapters', mocks.projectPath, 3)).toEqual([])
})

it('按单章 draftId 查询 missingFinalChapters 与 readProtectedFinalCopy 时不触发无关定稿章的同步查库或读副本 I/O', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  const texts = ['第一章灯塔。', '第二章海风。', '第三章雾钟。', '第四章礁石。', '第五章归港。']
  const docIds = new Map<number, string>()
  for (const draftId of [1, 2, 4, 5]) {
    const imported = await importChapter(texts[draftId - 1]!, `第${draftId}章.txt`)
    docIds.set(draftId, imported.docId)
    mocks.current.set(imported.docId, draftId)
  }
  docIds.set(3, 'conflict-3')
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  writeKnowledgeCopy(root, 'conflict-3', {
    content: '第三章手改旧副本',
    edited: true,
    indexedHash: '',
    indexDirty: true,
  })
  mocks.source.mockImplementation((draftId: number, id: string) => (
    mocks.current.get(id) === draftId
      ? { contentSnapshot: texts[draftId - 1]!, targetFileName: `第${draftId}章.txt`, chapterTitle: `第${draftId}章` }
      : null
  ))

  const readFileSpy = vi.spyOn(fs, 'readFileSync')
  try {
    mocks.source.mockClear()
    readFileSpy.mockClear()
    expect(await call('kb:missing-final-chapters', mocks.projectPath, 1)).toEqual([])
    expect(mocks.source).not.toHaveBeenCalled()
    expect(readFileSpy.mock.calls.some(([target]) => String(target).includes('knowledge-copies'))).toBe(false)

    mocks.source.mockClear()
    readFileSpy.mockClear()
    expect(await call('kb:missing-final-chapters', mocks.projectPath, 3)).toEqual([
      { chapterNumber: 3, draftId: 3, status: 'conflict' },
    ])
    expect(mocks.source.mock.calls.map(([draftId]) => draftId)).toEqual([3])
    const copyReadsForMissing = readFileSpy.mock.calls
      .map(([target]) => String(target))
      .filter(target => target.includes('knowledge-copies'))
    expect(copyReadsForMissing).toEqual([copyFileOf('conflict-3')])

    mocks.source.mockClear()
    readFileSpy.mockClear()
    expect(await call('kb:read-protected-final-copy', 3, mocks.projectPath)).toBe('第三章手改旧副本')
    expect(mocks.source.mock.calls.map(([draftId]) => draftId)).toEqual([3])
    const copyReadsForProtected = readFileSpy.mock.calls
      .map(([target]) => String(target))
      .filter(target => target.includes('knowledge-copies'))
    expect(copyReadsForProtected).toEqual([copyFileOf('conflict-3')])
  } finally {
    readFileSpy.mockRestore()
  }
})

it('存在已停用损坏向量表与未登记空 .lance 目录时，定稿缺失检测、恢复、冲突解决与完整性查询均不被击穿', async () => {
  mocks.projectPath = tempWorkspace()
  const root = getProjectDataRoot(mocks.projectPath)
  const space1 = { modelFingerprint: 'test/corrupt-space-1', distanceMetric: 'l2' }
  const space2 = { modelFingerprint: 'test/corrupt-space-2', distanceMetric: 'l2' }
  const ch1 = await importChapter('第一章灯塔完整正文。', '第1章 灯塔.txt')
  const ch2 = await importChapter('第二章海风待恢复正文。', '第2章 海风.txt')
  mocks.current.set(ch1.docId, 1)
  mocks.current.set(ch2.docId, 2)
  mocks.current.set('conflict-3', 3)
  mocks.chapters = new Map(mocks.current)
  const oldConflictText = '第三章手改旧副本。'
  writeKnowledgeCopy(root, 'conflict-3', {
    content: oldConflictText,
    edited: true,
    indexedHash: '',
    indexDirty: true,
  })
  mocks.source.mockImplementation((draftId: number, id: string) => {
    if (draftId === 1 && id === ch1.docId) return { contentSnapshot: '第一章灯塔完整正文。', targetFileName: '第1章 灯塔.txt', chapterTitle: '灯塔' }
    if (draftId === 2 && id === ch2.docId) return { contentSnapshot: '第二章海风待恢复正文。', targetFileName: '第2章 海风.txt', chapterTitle: '海风' }
    if (draftId === 3 && id === 'conflict-3') return { contentSnapshot: '第三章定稿正文。', targetFileName: '第3章 雾钟.txt', chapterTitle: '雾钟' }
    return null
  })

  const round1 = (await openEmbeddingRebuild(mocks.projectPath, space1, 4))!
  await storeRebuiltVectors(mocks.projectPath, round1.space, round1.missing.map(id => ({ id, vector: [1, 0, 0, 0] })))
  await openEmbeddingRebuild(mocks.projectPath, space1, 4)

  const round2 = (await openEmbeddingRebuild(mocks.projectPath, space2, 4))!
  await storeRebuiltVectors(mocks.projectPath, round2.space, round2.missing.map(id => ({ id, vector: [0, 1, 0, 0] })))
  await openEmbeddingRebuild(mocks.projectPath, space2, 4)

  const dbBefore = await getConnection(mocks.projectPath)
  const chunksBefore = await dbBefore.openTable('chunks')
  try {
    await chunksBefore.delete(`\`docId\` = '${ch2.docId}'`)
  } finally {
    chunksBefore.close()
  }
  closeConnection(mocks.projectPath)

  const lancedbDir = path.join(root, 'lancedb')
  for (const folder of ['data', '_versions']) {
    fs.rmSync(path.join(lancedbDir, 'chunks__space_1.lance', folder), { recursive: true, force: true })
  }
  fs.mkdirSync(path.join(lancedbDir, 'chunks__space_99.lance'), { recursive: true })

  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([
    { chapterNumber: 2, draftId: 2, status: 'recoverable' },
    { chapterNumber: 3, draftId: 3, status: 'conflict' },
  ])
  expect(await call('kb:missing-final-chapters', mocks.projectPath, 1)).toEqual([])
  expect(await call('kb:missing-final-chapters', mocks.projectPath, 2)).toEqual([
    { chapterNumber: 2, draftId: 2, status: 'recoverable' },
  ])
  expect(await call('kb:restore-final-chapters', mocks.projectPath, [2])).toEqual({
    success: true,
    restored: 1,
    restoredDraftIds: [2],
    failed: [],
  })
  expect(await call('kb:read-protected-final-copy', 3, mocks.projectPath)).toBe(oldConflictText)
  expect(await call('kb:resolve-protected-final-copy', mocks.projectPath, 3, oldConflictText)).toMatchObject({
    success: true,
    backupFileName: '第3章旧副本备份.txt',
  })
  expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([])
  expect(await getDocumentIntegrity(mocks.projectPath, ch1.docId)).toMatchObject({
    docId: ch1.docId,
    chunkCount: 1,
    complete: true,
  })
  const batch = await getDocumentsIntegrity(mocks.projectPath, [ch1.docId, ch2.docId, 'conflict-3'])
  expect(batch.get(ch1.docId)?.complete).toBe(true)
  expect(batch.get(ch2.docId)?.complete).toBe(true)
  expect(batch.get('conflict-3')?.complete).toBe(true)
})

it('全书与单章 missingFinalChapters 不打开向量表、不重复全扫 documents，也不投影正文或向量列', async () => {
  mocks.projectPath = tempWorkspace()
  const space = { modelFingerprint: 'test/light-integrity', distanceMetric: 'l2' }
  const docIds: string[] = []
  for (let chapter = 1; chapter <= 3; chapter += 1) {
    const imported = await importChapter(`第${chapter}章正文内容。`, `第${chapter}章.txt`)
    docIds.push(imported.docId)
    mocks.current.set(imported.docId, chapter)
  }
  mocks.chapters = new Map(mocks.current)
  const round = (await openEmbeddingRebuild(mocks.projectPath, space, 4))!
  await storeRebuiltVectors(mocks.projectPath, round.space, round.missing.map(id => ({ id, vector: [1, 0, 0, 0] })))
  await openEmbeddingRebuild(mocks.projectPath, space, 4)

  const db = await getConnection(mocks.projectPath)
  const openTable = db.openTable.bind(db)
  const openedTables: string[] = []
  const chunkSelects: string[][] = []
  let unfilteredDocumentScans = 0
  const spy = vi.spyOn(db, 'openTable').mockImplementation(async (...args) => {
    const tableName = String(args[0])
    openedTables.push(tableName)
    const table = await openTable(...args)
    if (tableName === 'chunks') {
      const origQuery = table.query.bind(table)
      vi.spyOn(table, 'query').mockImplementation(() => {
        const q = origQuery()
        const origSelect = q.select.bind(q)
        vi.spyOn(q, 'select').mockImplementation((columns) => {
          if (Array.isArray(columns)) chunkSelects.push([...columns])
          return origSelect(columns)
        })
        return q
      })
    }
    if (tableName === 'documents') {
      const origQuery = table.query.bind(table)
      vi.spyOn(table, 'query').mockImplementation(() => {
        const q = origQuery()
        let hasFilter = false
        const origFilter = q.filter.bind(q)
        const origWhere = q.where.bind(q)
        const origToArray = q.toArray.bind(q)
        vi.spyOn(q, 'filter').mockImplementation((expr) => {
          hasFilter = true
          return origFilter(expr)
        })
        vi.spyOn(q, 'where').mockImplementation((expr) => {
          hasFilter = true
          return origWhere(expr)
        })
        vi.spyOn(q, 'toArray').mockImplementation(() => {
          if (!hasFilter) unfilteredDocumentScans += 1
          return origToArray()
        })
        return q
      })
    }
    return table
  })
  try {
    expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([])
    expect(await call('kb:missing-final-chapters', mocks.projectPath, 1)).toEqual([])
  } finally {
    spy.mockRestore()
  }

  expect(openedTables.some(name => name.startsWith('chunks__space_'))).toBe(false)
  expect(unfilteredDocumentScans).toBe(0)
  expect(chunkSelects.length).toBeGreaterThan(0)
  for (const columns of chunkSelects) {
    expect(columns).not.toContain('text')
    expect(columns).not.toContain('vector')
  }
})

it.each([false, true])(
  '活动向量表目录物理缺失时 resolveProtectedFinalCopy 复用已有备份（备份待重索引: %s）不锁死并完成冲突恢复',
  async needsRepair => {
    mocks.projectPath = tempWorkspace()
    const root = getProjectDataRoot(mocks.projectPath)
    const oldText = '活动向量表缺失时待保留的旧副本：白崖渡口。'
    const conflictCopy = { content: oldText, edited: true, indexedHash: '', indexDirty: true }
    mocks.current.set('conflict-3', 3)
    mocks.chapters = new Map(mocks.current)
    writeKnowledgeCopy(root, 'conflict-3', conflictCopy)

    const backup = await importMaterial(oldText, '第3章旧副本备份.txt')
    const space = { modelFingerprint: 'test/missing-active-table', distanceMetric: 'l2' }
    const round = (await openEmbeddingRebuild(mocks.projectPath, space, 4))!
    await storeRebuiltVectors(mocks.projectPath, round.space, round.missing.map(id => ({ id, vector: [1, 0, 0, 0] })))
    await openEmbeddingRebuild(mocks.projectPath, space, 4)

    if (needsRepair) {
      leaveCopyUnindexed(mocks.projectPath, backup.docId, oldText)
    }

    closeConnection(mocks.projectPath)
    fs.rmSync(path.join(root, 'lancedb', `${round.space.tableName}.lance`), { recursive: true, force: true })

    const resolved = await call<{ success: boolean; backupDocId?: string; backupFileName?: string }>(
      'kb:resolve-protected-final-copy',
      mocks.projectPath,
      3,
      oldText,
    )
    expect(resolved).toEqual({
      success: true,
      backupDocId: backup.docId,
      backupFileName: '第3章旧副本备份.txt',
    })
    expect(await call('kb:missing-final-chapters', mocks.projectPath)).toEqual([])
    expect(await call('kb:search', '白崖渡口', 5, mocks.projectPath)).toEqual([
      expect.objectContaining({ docId: backup.docId, role: 'author-material' }),
    ])
    expect(await call('kb:search', '雾钟', 5, mocks.projectPath)).toEqual([
      expect.objectContaining({ docId: 'conflict-3', role: 'finalized-chapter' }),
    ])
    if (needsRepair) {
      expect(await getEmbeddingSpaces(mocks.projectPath)).toMatchObject({
        activeGeneration: null,
        spaces: expect.arrayContaining([
          expect.objectContaining({ generation: round.space.generation, status: 'inactive' }),
        ]),
      })
    }
  },
)
