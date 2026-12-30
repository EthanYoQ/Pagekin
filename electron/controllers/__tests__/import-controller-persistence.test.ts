import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type IpcHandler = (...args: unknown[]) => Promise<unknown>
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  showOpenDialog: vi.fn(),
}))

vi.mock('electron', async () => {
  const { shownSelectionFailure } = await import('./shown-selection-failure')
  return {
  app: { getLocale: () => 'en-US' },
  dialog: { showOpenDialog: mocks.showOpenDialog },
  ipcMain: { handle: vi.fn((channel: string, handler: IpcHandler) => mocks.handlers.set(channel, shownSelectionFailure(handler))) },
  }
})

import { closeProjectDatabase, getProjectDb } from '../../database'
import { storedZip } from '../../services/__tests__/epub-test-fixture'
import { openCanonicalProjectFixture as initProjectDatabase } from '../../../test/helpers/canonical-project-fixture'
import { projectAccess } from '../../services/project-access'
import { ExternalFileGrantService } from '../../services/external-file-grant-service'
import { ImportInspectionStore } from '../../services/import-inspection-store'
import { ImportRunRepository } from '../../repositories/import-run-repository'
import { FinalizedDraftImportRepository } from '../../repositories/finalized-draft-import-repository'
import type { WindowsSafeFileSystem } from '../../security/windows-safe-file-system'
import { nodeTestSecureFileSystem } from '../../../test/helpers/node-test-secure-file-system'
import { registerImportController } from '../import-controller'
import { countDraftUnits } from '../../../src/shared/draft-units'
import { failureText, wireFailure } from '../../../src/i18n/app-errors'
import { shown } from '../../../src/i18n/__tests__/shown-locale'

let parent = ''
let projectRoot = ''
let session: { projectId: string; leaseId: string; projectPath: string }
const secret = Buffer.alloc(32, 44)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(resolvePromise => { resolve = resolvePromise })
  return { promise, resolve }
}

function openNewProject(name: string) {
  closeProjectDatabase()
  const project = projectAccess.createProject(parent, name)
  const lease = projectAccess.beginSession(project)
  initProjectDatabase(lease.rootPath, secret)
  return lease.rootPath
}

function reopenProject(rootPath: string) {
  closeProjectDatabase()
  const project = projectAccess.probeExistingProject(rootPath)
  if (project.kind !== 'manifest') throw new Error('Expected a manifest project')
  projectAccess.beginSession(project)
  initProjectDatabase(project.rootPath, secret)
}

function importRows() {
  return {
    runs: getProjectDb()!.prepare('SELECT id, stage, status FROM import_runs ORDER BY id').all(),
    sources: getProjectDb()!.prepare('SELECT run_id, status FROM import_run_sources ORDER BY source_index').all(),
  }
}

beforeEach(() => {
  mocks.handlers.clear()
  mocks.showOpenDialog.mockReset()
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'an-'))
  const project = projectAccess.createProject(parent, 'novel')
  const lease = projectAccess.beginSession(project)
  projectRoot = lease.rootPath
  session = { projectId: lease.projectId, leaseId: lease.leaseId, projectPath: lease.rootPath }
  initProjectDatabase(projectRoot, secret)
})

afterEach(() => {
  closeProjectDatabase()
  projectAccess.invalidateCurrentSession()
  fs.rmSync(parent, { recursive: true, force: true })
})

describe('current-project import parsing persistence', () => {
  const directory = ['目录', '第1章 雨', '第2章 云', '第1章 雨', '甲', '第2章 云', '乙']
  const compact = ['第一章风起', '甲。', '第二章起火了！', '乙。', '第三章云涌', '丙。']
  const chaptersInStorm = [[1, '风起', '甲。'], [2, '起火了！', '乙。'], [3, '云涌', '丙。']] as const
  it.each([
    ['目录.txt', directory, [[1, '雨', '目录\n甲'], [2, '云', '乙']]],
    ['目录.epub', directory, [[1, '雨', '目录\n\n\n甲'], [2, '云', '乙']]],
    ['紧凑.txt', compact, chaptersInStorm],
    ['紧凑.epub', compact, chaptersInStorm],
    ['引用前言.txt', ['第1章 甲', '第 0 章 明明还在这里', '前言：往昔的雨。'],
      [[1, '甲', '第 0 章 明明还在这里\n前言：往昔的雨。']]],
    ['引用前言.epub', ['第1章 甲', '第 0 章 明明还在这里', 'Prologue was the first word.'],
      [[1, '甲', '第 0 章 明明还在这里\n\nPrologue was the first word.']]],
    ['前言台词.txt', ['第一章风起', '甲。', '第二章起火了！', '乙。', '前言：往昔的雨。', '第三章云涌', '丙。'],
      [[1, '风起', '甲。'], [2, '起火了！', '乙。\n前言：往昔的雨。'], [3, '云涌', '丙。']]],
    ['插话.txt', ['第一章风起', '甲。', '第二章起火了！', '乙。', '第 5 章 明明还在这里', '第三章云涌', '丙。'],
      [[1, '风起', '甲。'], [2, '起火了！', '乙。\n第 5 章 明明还在这里'], [3, '云涌', '丙。']]],
    ['插话.md', ['书名', '第一章风起', '甲。', '第 5 章 明明还在这里', '第二章云涌', '乙。'],
      [[1, '风起', '书名\n甲。\n第 5 章 明明还在这里'], [2, '云涌', '乙。']]],
    ['疑句.txt', ['序章 雨夜', '甲。', '第一章起火了！', '乙。', '第2章 晨曦', '丙。'],
      [[2, '晨曦', '序章 雨夜\n甲。\n第一章起火了！\n乙。\n丙。']]],
    ['首句.txt', ['第1章 再见。', '甲。'], [[1, '再见。', '甲。']]],
    ['书名后.txt', ['《雨城》', '第1章 再见。', '甲。'], [[1, '再见。', '《雨城》\n甲。']]],
    ['中间句.txt', ['第1章 晨曦', '甲。', '第2章 再见。', '乙。', '第3章 日落', '丙。'],
      [[1, '晨曦', '甲。'], [2, '再见。', '乙。'], [3, '日落', '丙。']]],
    ['相邻章间的引用.txt', ['第1章 归', '甲。', '第2章 见', '乙。', '第3章 再见。', '丙。', 'Chapter 4 The End.', '丁。',
      '第5章 风', '戊。', '第 9 章 明明还在这里', '第 10 章 也是如此', '第6章 雨', '己。'],
      [[1, '归', '甲。'], [2, '见', '乙。'], [3, '再见。', '丙。'], [4, 'The End.', '丁。'],
        [5, '风', '戊。\n第 9 章 明明还在这里\n第 10 章 也是如此'], [6, '雨', '己。']]],
    ['明确空章.txt', ['第5章 风', '戊。', '第9章 明明还在这里', '第10章 也是如此', '第6章 雨', '己。'],
      [[5, '风', '戊。'], [6, '雨', '己。']]],
    ['两端连续.txt', ['第1章 归', '甲。', '第2章 见', '乙。', '第3章 再见。', '丙。', 'Chapter 4 The End.', '丁。',
      '第5章 风', '戊。', '第 9 章 明明还在这里', '第6章 雨', '己。'],
      [[1, '归', '甲。'], [2, '见', '乙。'], [3, '再见。', '丙。'], [4, 'The End.', '丁。'],
        [5, '风', '戊。\n第 9 章 明明还在这里'], [6, '雨', '己。']]],
    ['失踪.md', ['## 第1章 失踪', '甲。', '## 第2章 的士司机', '乙。', '## 第3章 目击者', '丙。'], [[1, '失踪', '甲。'], [2, '的士司机', '乙。'], [3, '目击者', '丙。']]],
    ['出发.txt', ['第1章 出发', '甲。', '第2章 的士司机', '乙。'], [[1, '出发', '甲。'], [2, '的士司机', '乙。']]],
    ['空章.txt', ['第1章 风起', '甲。', '第2章刮风了！', '第3章 日落', '乙。'], [[1, '风起', '甲。'], [3, '日落', '乙。']]],
    ['引用.txt', ['第1章 风起', '甲。', '第2章 是她唯一没写完的章节。', '第3章 日落', '乙。'], [[1, '风起', '甲。\n第2章 是她唯一没写完的章节。'], [3, '日落', '乙。']]],
    ['连句.txt', ['第1章 风起', '甲。', '第2章 是她唯一没写完的章节。', '乙。', '第3章 已经被撕掉了。', '丙。', '第4章 日落', '丁。'],
      [[1, '风起', '甲。\n第2章 是她唯一没写完的章节。\n乙。\n第3章 已经被撕掉了。\n丙。'], [4, '日落', '丁。']]],
    ['连续引用.txt', ['Chapter 1 Morning', 'Rain.', 'Chapter 2 was missing.', 'She thought.', 'Chapter 3 was gone too.', 'She left.', 'Chapter 4 Night', 'Dark.'],
      [[1, 'Morning', 'Rain.\nChapter 2 was missing.\nShe thought.\nChapter 3 was gone too.\nShe left.'], [4, 'Night', 'Dark.']]],
  ] as const)('定稿只保存有正文的章节，预览章号、标题和正文逐章一致（%s）', async (name, lines, expected) => {
    const file = path.join(parent, name)
    const original = name.endsWith('.epub') ? storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': '<package><manifest><item id="p" href="p.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="p"/></spine></package>',
      'p.xhtml': '<html><head><title>雨</title></head><body><p>' + lines.join('</p><p>') + '</p></body></html>',
    }) : Buffer.from(lines.join('\n'))
    fs.writeFileSync(file, original)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const inspections = new ImportInspectionStore()
    registerImportController(nodeTestSecureFileSystem, undefined, {}, new ExternalFileGrantService(), inspections, secret)
    const result = await mocks.handlers.get('dialog:select-novel-files')!(
      { sender: { id: 54, once: vi.fn() } }, 'author-manuscript',
    ) as { inspection: { inspectionId: string } }
    expect(result).toMatchObject({ success: true, inspection: {
      preview: expected.map(([number, title]) => ({ number, title })),
    } })
    const { chapters } = inspections.consume(result.inspection.inspectionId, 54)
    FinalizedDraftImportRepository.commit(projectRoot, {
      operationId: 'chapter-directory',
      chapters: chapters.map(({ number, title, content, wordCount }) => ({ chapterNumber: number, title, content, wordCount })),
    })
    const rows = getProjectDb()!.prepare('SELECT CAST(body AS BLOB) AS body FROM contents JOIN drafts ON drafts.content_id = contents.id ORDER BY chapter_number').all()
    expect(rows).toEqual(expected.map(([, , body]) => ({ body: Buffer.from(body) })))
    expect(fs.readFileSync(file)).toEqual(original)
  })

  it.each([
    ['原稿.txt', '第1章 晨曦\n', '甲。\n第0章 ，他没有回头。\n乙。', 1],
    ['原稿.txt', '第1章 晨曦\n', '甲。\n第1章 ；她合上了书。\n乙。', 1],
    ['原稿.txt', '第1章 晨曦\n', '甲。\n第1章 。她合上了书。\n乙。', 1],
    ['原稿.txt', '第1章 晨曦\n', '她打开目录。\n第2章 是她唯一没写完的章节。\n她想了想。\n第3章 已经被撕掉了。\n她放下书。', 1],
    ['原稿.txt', 'Chapter 1 Daybreak\n', 'She opened the book.\nChapter 2 was missing.\nShe thought a moment.\nChapter 3 was gone too.\nShe closed the book.', 1],
    ['第1章 排练.txt', '', '她翻开了剧本。\n前言：往昔的雨。\n她皱眉。', 1],
    ['第1章 排练.txt', '', '她翻开剧本。\n序章——不对，这是终章！\n她皱眉。', 1],
    ['排练.txt', '', '序章——不对，这是终章！\n他抬起头。', 1],
    ['Chapter 1 Rehearsal.txt', '', 'She opened the file.\nPrologue: a night of rain.\nShe frowned.', 1],
    ['第12章 的士司机.txt', '', '乘客下车。', 12],
    ['Rain City Chapter 12_final.txt', '', 'Daybreak.', 12],
    ['[Rain City Chapter 12].txt', '', 'Daybreak.', 12],
    ['[Rain City Chapter 3rd].txt', '', 'Daybreak.', 1],
    ['[A note on Chapter 0].txt', '', 'Daybreak.', 1],
    ['Rain City Chapter 0_final.txt', '', 'Daybreak.', 1],
    ['《Rain City Chapter 12》 第3章 日出.txt', '', '天亮了。', 3],
    ['原稿.txt', '第 1 章 失踪\n', '她翻遍了整本书。\n第 2 章 到底去哪儿了？', 1],
    ['原稿.txt', '第 1 章 失踪\n', '她翻遍了整本书。\n第 2 章 到底去哪儿了？\n她又翻了一遍。', 1],
    ['原稿.txt', '第 1 章 失踪\n', '她翻遍了整本书。\n第 0 章 到底去哪儿了？\n她又翻了一遍。', 1],
    ['原稿.txt', '第1章 晨曦\n', '次日。\n第2章 是她唯一没写完的章节。', 1],
    ['原稿.txt', '第1章 晨曦\n', '次日。\n第2章 是她唯一没写完的章节。\n她关上电脑。', 1],
    ['原稿.txt', 'Chapter 1 Dawn\n', 'She closed the notebook.\nChapter 2 was the only part she had never finished.', 1],
    ['原稿.txt', 'Chapter 1 Dawn\n', 'She closed the notebook.\nChapter 2 was the only part she had never finished.\nShe left.', 1],
    ['原稿.md', '', '# 第0章的秘密\n白。', 1],
    ['原稿.md', '', '# 第12章的秘密\n白。', 1],
    ['原稿.md', '', '# Chapter 0th\nBook.', 1],
    ['原稿.md', '', '# Chapter 1st Anniversary\nBook.', 1],
    ['Rain City Chapter 12 (draft).txt', '', 'Daybreak.', 12],
    ['【作者】Book Chapter 12.txt', '', 'Daybreak.', 12],
    ['原稿.txt', '第1章 失踪\n', '她翻遍了整本书。\n第 2 章到底去哪儿了？', 1],
    ['原稿.txt', '第1章 失踪\n', '她翻遍了整本书。\n第 2 章到底去哪儿了？\n她又翻了一遍。', 1],
    ['原稿.txt', '第1章 失踪\n', '她翻遍了整本书。\n第 1 章 是她唯一没写完的章节。\n她关上电脑。', 1],
    ['原稿.txt', '第1章 失踪\n', '她翻遍了整本书。\n第2章到底去哪儿了？', 1],
    ['原稿.txt', '第1章 失踪\n', '她翻遍了整本书。\n第2章到底去哪儿了？\n她又翻了一遍。', 1],
    ['原稿.txt', '第1章 失踪\n', '她翻遍了整本书。\n第 0 章到底去哪儿了？', 1],
    ['原稿.txt', '第1章 失踪\n', '她翻遍了整本书。\n第 2 章 到底去哪儿了？', 1],
    ['原稿.txt', '第1章 失踪\n', '她翻遍了整本书。\n第 2 章 到底去哪儿了？\n她又翻了一遍。', 1],
    ['原稿.txt', '第1章 失踪\n', '她翻遍了整本书。\n\n第 2 章 到底去哪儿了？\n\n她又翻了一遍。', 1],
    ['原稿.txt', '第1章 失踪\n', '她翻遍了整本书。\n第 0 章 到底去哪儿了？', 1],
    ['原稿.txt', '第1章 失踪\n', '她翻遍了整本书。\n\n第 0 章到底去哪儿了？\n\n她又翻了一遍。', 1],
    ['原稿.txt', '第1章 失踪\n', '她看着目录。\n\n第 1 章 是她唯一没写完的章节！\n\n她关上电脑。', 1],
    ['原稿.txt', '第1章 失踪\n', '她看着目录。\n第 1 章 是她唯一没写完的章节！', 1],
    ['原稿.txt', '第1章 排练\n', '两人轮流念起自己的台词。\n序章——不对，这是终章！\n他们相视而笑。', 1],
    ['第1章.txt', '', '她看着目录。\n第 1 章 是她唯一没写完的章节！\n她关上电脑。', 1],
    ['第12章.txt', '', '她看着目录。\n第 2 章 是她唯一没写完的章节！\n她关上电脑。', 12],
    ['第1章.txt', '', '她翻遍了整本书。\n第 2 章 到底去哪儿了？\n她又翻了一遍。', 1],
    ['A Note On Chapter 0.txt', '', 'The paper discusses narrative technique.', 1],
    ['A note on Chapter 12.txt', '', 'Before dawn.', 12],
    ['MyBook Chapter 3.txt', '', '正文', 3],
    ['mybook chapter 3.txt', '', '正文', 3],
    ['Rain City Chapter 3.txt', '', '正文', 3],
    ['MyBook Chapter 3.txt', '第1章 失踪\n', '她看着目录。\n第2章到底去哪儿了？\n她关上电脑。', 1],
    ['故事.md', '# 第1章 失踪\n', '第 2 章 到底去哪儿了？\n她看向窗外。', 1],
    ['故事.md', '# 第1章 失踪\n\n', '第 0 章 到底去哪儿了？\n她看向窗外。', 1],
    ['原稿.txt', '', '她翻遍了整本书。\n第0章到底去哪儿了？\n她又翻了一遍。', 1],
    ['原稿.txt', '', '她翻遍了整本书。\n第2章到底去哪儿了？\n她又翻了一遍。', 1],
  ] as const)('作者原稿定稿保留提到章号的整段正文（%s，%s，%s）', async (name, heading, body, number) => {
    const file = path.join(parent, name)
    const original = Buffer.from(heading + body)
    fs.writeFileSync(file, original)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const inspections = new ImportInspectionStore()
    registerImportController(nodeTestSecureFileSystem, undefined, {}, new ExternalFileGrantService(), inspections, secret)
    const result = await mocks.handlers.get('dialog:select-novel-files')!(
      { sender: { id: 54, once: vi.fn() } }, 'author-manuscript',
    ) as { inspection: { inspectionId: string } }
    expect(result).toMatchObject({ success: true, inspection: {
      preview: [{ number }], totalWords: countDraftUnits(body),
    } })
    const { chapters } = inspections.consume(result.inspection.inspectionId, 54)
    FinalizedDraftImportRepository.commit(projectRoot, {
      operationId: 'chapter-reference',
      chapters: chapters.map(({ number, title, content, wordCount }) => ({ chapterNumber: number, title, content, wordCount })),
    })
    const rows = getProjectDb()!.prepare(`
      SELECT d.chapter_number, d.status, CAST(c.body AS BLOB) AS body
      FROM drafts d JOIN contents c ON c.id = d.content_id
    `).all()
    expect(rows).toEqual([{ chapter_number: number, status: 'finalized', body: Buffer.from(body) }])
    expect(fs.readFileSync(file)).toEqual(original)
  })

  it.each([
    ['en-US', /prologue.*chapter 0.*1.*again/i],
    ['ja-JP', /序章.*第0章.*1.*選び直し/],
  ] as const)('作者多文件选稿遇到序章时按请求语言 %s 提示改号，不留下部分导入', async (locale, expected) => {
    const first = path.join(parent, 'a.txt')
    const second = path.join(parent, 'b.txt')
    fs.writeFileSync(first, 'Chapter 1\nDaybreak.')
    fs.writeFileSync(second, 'Prologue\nBefore dawn.')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [first, second] })
    const grants = new ExternalFileGrantService()
    const inspections = new ImportInspectionStore()
    registerImportController(nodeTestSecureFileSystem, undefined, {}, grants, inspections, secret)

    await expect(mocks.handlers.get('dialog:select-novel-files')!(
      { sender: { id: 54, once: vi.fn() } },
      { runId: 'author-zero', purpose: 'author-manuscript', locale, expectedProjectPath: projectRoot },
      session,
    )).resolves.toEqual({ success: false, error: expect.stringMatching(expected) })
    expect(importRows()).toEqual({ runs: [], sources: [] })
    expect(inspections.activeCount()).toBe(0)
    expect(grants.activeCount()).toBe(0)
  })

  it.each([
    {
      kind: 'source count', locale: 'zh-CN', limits: { maxSourceFiles: 1 },
      expected: '所选文件数量超过导入上限（最多 1 个）。',
    },
    {
      kind: 'source count', locale: 'en-US', limits: { maxSourceFiles: 1 },
      expected: 'The import source-file limit was exceeded (limit: 1).',
    },
    {
      kind: 'total bytes', locale: 'zh-CN', limits: { maxTotalBytes: 10 },
      expected: '文件一共超过 10 字节，请分几次导入。',
    },
    {
      kind: 'total bytes', locale: 'en-US', limits: { maxTotalBytes: 10 },
      expected: 'The files total more than 10 bytes. Import them in parts.',
    },
    {
      kind: 'chapter count', locale: 'zh-CN', limits: { maxChapters: 1 },
      expected: '拆分后的章节数超过导入上限（最多 1 章）。',
    },
    {
      kind: 'chapter count', locale: 'en-US', limits: { maxChapters: 1 },
      expected: 'The import chapter limit was exceeded (limit: 1).',
    },
  ] as const)('returns the frozen $locale copy for the $kind limit', async ({ kind, locale, limits, expected }) => {
    const sourceA = path.join(parent, `limit-${kind}-a.txt`)
    const sourceB = path.join(parent, `limit-${kind}-b.txt`)
    const content = kind === 'total bytes'
      ? '12345678901'
      : kind === 'chapter count'
        ? 'Chapter 1 One\nbody one\nChapter 2 Two\nbody two'
        : 'body'
    fs.writeFileSync(sourceA, content, 'utf8')
    fs.writeFileSync(sourceB, 'body', 'utf8')
    mocks.showOpenDialog.mockResolvedValue({
      canceled: false,
      filePaths: kind === 'source count' ? [sourceA, sourceB] : [sourceA],
    })
    registerImportController(
      nodeTestSecureFileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      limits,
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )

    await expect(mocks.handlers.get('dialog:select-novel-files')!(
      { sender: { id: 54, once: vi.fn() } },
      { runId: `limit-${kind}-${locale}`, purpose: 'reference', locale, expectedProjectPath: projectRoot, referenceIsolated: true },
      session,
    )).resolves.toEqual({ success: false, error: expected })
  })

  it('does not create an import run when the project changes while the file picker is open', async () => {
    const source = path.join(parent, 'picker.txt')
    fs.writeFileSync(source, 'Chapter 1 Picker\nalpha', 'utf8')
    const picker = deferred<{ canceled: boolean; filePaths: string[] }>()
    mocks.showOpenDialog.mockReturnValue(picker.promise)
    registerImportController(
      nodeTestSecureFileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      {},
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )
    const pending = mocks.handlers.get('dialog:select-novel-files')!(
      { sender: { id: 56, once: vi.fn() } },
      { runId: 'picker-switch', purpose: 'reference', locale: 'en-US', expectedProjectPath: projectRoot, referenceIsolated: true },
      session,
    )

    openNewProject('other-picker-project')
    picker.resolve({ canceled: false, filePaths: [source] })

    await expect(pending).resolves.toMatchObject({ success: false })
    expect(importRows()).toEqual({ runs: [], sources: [] })
    reopenProject(projectRoot)
    expect(importRows()).toEqual({ runs: [], sources: [] })
  })

  it('does not write a completed or failed source into another project when a single read returns after a switch', async () => {
    const source = path.join(parent, 'single.txt')
    fs.writeFileSync(source, 'x', 'utf8')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [source] })
    const read = deferred<string>()
    const fileSystem = { readText: vi.fn(() => read.promise) } as unknown as WindowsSafeFileSystem
    registerImportController(
      fileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      {},
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )
    const pending = mocks.handlers.get('dialog:select-novel-files')!(
      { sender: { id: 57, once: vi.fn() } },
      { runId: 'single-read-switch', purpose: 'reference', locale: 'en-US', expectedProjectPath: projectRoot, referenceIsolated: true },
      session,
    )
    await vi.waitFor(() => expect(fileSystem.readText).toHaveBeenCalledOnce())

    openNewProject('other-single-project')
    read.resolve('Chapter 1 Single\nalpha')

    await expect(pending).resolves.toMatchObject({ success: false })
    expect(importRows()).toEqual({ runs: [], sources: [] })
    reopenProject(projectRoot)
    expect(importRows()).toEqual({
      runs: [{ id: 'single-read-switch', stage: 'parsing', status: 'ready' }],
      sources: [{ run_id: 'single-read-switch', status: 'pending' }],
    })
  })

  it('keeps multi-file progress in the original project when a later read returns after a switch', async () => {
    const sourceA = path.join(parent, 'multi-a.txt')
    const sourceB = path.join(parent, 'multi-b.txt')
    fs.writeFileSync(sourceA, 'a', 'utf8')
    fs.writeFileSync(sourceB, 'b', 'utf8')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [sourceA, sourceB] })
    const secondRead = deferred<string>()
    const fileSystem = {
      readText: vi.fn(async (capability: { relativePath: string }) => (
        capability.relativePath.endsWith('multi-a.txt')
          ? 'Chapter 1 A\nalpha'
          : secondRead.promise
      )),
    } as unknown as WindowsSafeFileSystem
    registerImportController(
      fileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      {},
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )
    const pending = mocks.handlers.get('dialog:select-novel-files')!(
      { sender: { id: 58, once: vi.fn() } },
      { runId: 'multi-read-switch', purpose: 'reference', locale: 'en-US', expectedProjectPath: projectRoot, referenceIsolated: true },
      session,
    )
    await vi.waitFor(() => expect(fileSystem.readText).toHaveBeenCalledTimes(2))

    openNewProject('other-multi-project')
    secondRead.resolve('Chapter 2 B\nbeta')

    await expect(pending).resolves.toMatchObject({ success: false })
    expect(importRows()).toEqual({ runs: [], sources: [] })
    reopenProject(projectRoot)
    expect(importRows()).toEqual({
      runs: [{ id: 'multi-read-switch', stage: 'parsing', status: 'ready' }],
      sources: [
        { run_id: 'multi-read-switch', status: 'completed' },
        { run_id: 'multi-read-switch', status: 'pending' },
      ],
    })
  })

  it('creates the parsing run before first read and resumes without rereading a completed source', async () => {
    const sourceA = path.join(parent, 'a.txt')
    const sourceB = path.join(parent, 'b.txt')
    fs.writeFileSync(sourceA, 'Chapter 1 A\nalpha', 'utf8')
    fs.writeFileSync(sourceB, 'Chapter 2 B\nbeta', 'utf8')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [sourceA, sourceB] })

    const reads: string[] = []
    let failB = true
    const fileSystem = {
      readText: vi.fn(async (capability: { rootPath: string; relativePath: string }) => {
        const run = getProjectDb()!.prepare(`SELECT stage FROM import_runs WHERE id = 'parse-before-read'`).get()
        expect(run).toEqual({ stage: 'parsing' })
        reads.push(path.join(capability.rootPath, capability.relativePath))
        if (capability.relativePath.endsWith('b.txt') && failB) throw new Error('simulated read crash')
        return fs.readFileSync(path.join(capability.rootPath, capability.relativePath), 'utf8')
      }),
    } as unknown as WindowsSafeFileSystem
    registerImportController(
      fileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      {},
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )
    const handler = mocks.handlers.get('dialog:select-novel-files')!
    const event = { sender: { id: 55, once: vi.fn() } }
    const request = {
      runId: 'parse-before-read', purpose: 'reference', locale: 'en-US', expectedProjectPath: projectRoot, referenceIsolated: true,
    }

    await expect(handler(event, request, session)).resolves.toMatchObject({ success: false })
    expect(getProjectDb()!.prepare(`SELECT status FROM import_run_sources ORDER BY source_index`).all())
      .toEqual([{ status: 'completed' }, { status: 'failed' }])

    failB = false
    reads.length = 0
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [sourceB] })
    await expect(handler(event, request, session)).resolves.toMatchObject({
      success: true,
      preparation: {
        classification: 'new',
        run: { stage: 'prepared' },
        inspection: {
          chapterCount: 2,
          previewRemaining: 0,
          preview: [
            { number: 1, title: 'A', wordCount: countDraftUnits('alpha'), targetStatus: 'new' },
            { number: 2, title: 'B', wordCount: countDraftUnits('beta'), targetStatus: 'new' },
          ],
        },
      },
    })
    expect(reads).toHaveLength(1)
    const resumedSource = fs.statSync(reads[0], { bigint: true })
    const expectedSource = fs.statSync(sourceB, { bigint: true })
    expect([resumedSource.dev, resumedSource.ino]).toEqual([expectedSource.dev, expectedSource.ino])
  })

  it('keeps implicit recovery errors in the original locale without persisting private diagnostics', async () => {
    const source = path.join(parent, 'private-source.txt')
    fs.writeFileSync(source, 'Chapter 1 Private\nbody', 'utf8')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [source] })
    const privateDiagnostic = `ENOENT: no such file or directory, open '${source}'`
    const fileSystem = {
      readText: vi.fn(async () => { throw new Error(privateDiagnostic) }),
    } as unknown as WindowsSafeFileSystem
    registerImportController(
      fileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      {},
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )
    const handler = mocks.handlers.get('dialog:select-novel-files')!
    const event = { sender: { id: 64, once: vi.fn() } }
    const expectedSafeError = 'Could not read the selected files. Please choose them again.'

    await expect(handler(event, {
      runId: 'frozen-english-run', purpose: 'reference', locale: 'en-US', expectedProjectPath: projectRoot, referenceIsolated: true,
    }, session)).resolves.toEqual({ success: false, error: expectedSafeError })

    await expect(handler(event, {
      runId: 'fresh-chinese-selection', purpose: 'reference', locale: 'zh-CN', expectedProjectPath: projectRoot, referenceIsolated: true,
    }, session)).resolves.toEqual({ success: false, error: expectedSafeError })

    reopenProject(projectRoot)
    const snapshots = ImportRunRepository.listResumable()
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]).toMatchObject({
      id: 'frozen-english-run', locale: 'en-US', lastFailure: { code: 'IMPORT_SOURCE_SELECTION_FAILED' },
    })
    expect(failureText(shown('en-US'), wireFailure(snapshots[0]!.lastFailure))).toBe(expectedSafeError)
    expect(JSON.stringify(snapshots)).not.toContain(source)
    expect(JSON.stringify(snapshots)).not.toContain(privateDiagnostic)
  })

  it('keeps an empty source retryable and prepares it after the user selects the corrected file again', async () => {
    const source = path.join(parent, 'empty-then-fixed.txt')
    fs.writeFileSync(source, '   ', 'utf8')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [source] })
    let content = '   \r\n'
    const fileSystem = {
      readText: vi.fn(async () => content),
    } as unknown as WindowsSafeFileSystem
    registerImportController(
      fileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      {},
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )
    const handler = mocks.handlers.get('dialog:select-novel-files')!
    const event = { sender: { id: 59, once: vi.fn() } }
    const request = {
      runId: 'empty-retry', purpose: 'reference', locale: 'en-US', expectedProjectPath: projectRoot, referenceIsolated: true,
    }

    await expect(handler(event, request, session)).resolves.toEqual({
      success: false,
      error: 'A file is empty. Add the text, then choose it again.',
    })
    expect(importRows()).toEqual({
      runs: [{ id: 'empty-retry', stage: 'parsing', status: 'failed' }],
      sources: [{ run_id: 'empty-retry', status: 'failed' }],
    })
    expect(getProjectDb()!.prepare('SELECT COUNT(*) AS count FROM import_run_source_chapters').get())
      .toEqual({ count: 0 })

    content = 'Chapter 1 Corrected\nThe recovered chapter text.'
    await expect(handler(event, request, session)).resolves.toMatchObject({
      success: true,
      preparation: { classification: 'new', run: { id: 'empty-retry', stage: 'prepared' } },
    })
  })

  it('persists valid files beside a blank file and rereads only the unfinished source', async () => {
    const validSource = path.join(parent, 'a-valid.txt')
    const blankSource = path.join(parent, 'b-blank.txt')
    fs.writeFileSync(validSource, 'valid', 'utf8')
    fs.writeFileSync(blankSource, 'blank', 'utf8')
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [validSource, blankSource] })
    let blankContent = ' \n\t'
    const reads: string[] = []
    const fileSystem = {
      readText: vi.fn(async (capability: { relativePath: string }) => {
        reads.push(capability.relativePath)
        return capability.relativePath === 'a-valid.txt'
          ? '第1章 有效来源\n已保存的正文'
          : blankContent
      }),
    } as unknown as WindowsSafeFileSystem
    registerImportController(
      fileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      {},
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )
    const handler = mocks.handlers.get('dialog:select-novel-files')!
    const event = { sender: { id: 60, once: vi.fn() } }
    const request = {
      runId: 'partial-empty-retry', purpose: 'reference', locale: 'zh-CN', expectedProjectPath: projectRoot, referenceIsolated: true,
    }

    await expect(handler(event, request, session)).resolves.toEqual({
      success: false,
      error: '有文件是空的。请补上正文，再重新选择。',
    })
    expect(importRows()).toEqual({
      runs: [{ id: 'partial-empty-retry', stage: 'parsing', status: 'failed' }],
      sources: [
        { run_id: 'partial-empty-retry', status: 'completed' },
        { run_id: 'partial-empty-retry', status: 'failed' },
      ],
    })

    const movedValidSource = path.join(parent, 'a-valid-moved.txt')
    fs.renameSync(validSource, movedValidSource)
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [blankSource] })
    blankContent = '第1章 补全来源\n补全后的正文'
    reads.length = 0
    await expect(handler(event, request, session)).resolves.toMatchObject({
      success: true,
      preparation: { classification: 'new', run: { id: 'partial-empty-retry', stage: 'prepared', totalChapters: 2 } },
    })
    expect(reads).toEqual(['b-blank.txt'])
  })

  it('keeps a title-only source retryable without discarding a valid sibling source', async () => {
    const validSource = path.join(parent, 'a-body.txt')
    const titleOnlySource = path.join(parent, 'b-title-only.txt')
    fs.writeFileSync(validSource, 'Chapter 1 Kept\nSaved body text.', 'utf8')
    fs.writeFileSync(titleOnlySource, 'Chapter 2 Missing body', 'utf8')
    mocks.showOpenDialog.mockResolvedValueOnce({
      canceled: false,
      filePaths: [validSource, titleOnlySource],
    })
    const reads: string[] = []
    const fileSystem = {
      readText: vi.fn(async (capability: { rootPath: string; relativePath: string }) => {
        reads.push(capability.relativePath)
        return fs.readFileSync(path.join(capability.rootPath, capability.relativePath), 'utf8')
      }),
    } as unknown as WindowsSafeFileSystem
    registerImportController(
      fileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      {},
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )
    const handler = mocks.handlers.get('dialog:select-novel-files')!
    const event = { sender: { id: 63, once: vi.fn() } }
    const request = {
      runId: 'partial-title-only', purpose: 'reference', locale: 'en-US', expectedProjectPath: projectRoot, referenceIsolated: true,
    }

    await expect(handler(event, request, session)).resolves.toEqual({
      success: false,
      error: 'A file has only titles and no text. Add the text, then choose it again.',
    })
    expect(importRows()).toEqual({
      runs: [{ id: 'partial-title-only', stage: 'parsing', status: 'failed' }],
      sources: [
        { run_id: 'partial-title-only', status: 'completed' },
        { run_id: 'partial-title-only', status: 'failed' },
      ],
    })

    fs.writeFileSync(titleOnlySource, 'Chapter 2 Restored\nRecovered body text.', 'utf8')
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [titleOnlySource] })
    reads.length = 0
    await expect(handler(event, request, session)).resolves.toMatchObject({
      success: true,
      preparation: { classification: 'new', run: { id: 'partial-title-only', stage: 'prepared', totalChapters: 2 } },
    })
    expect(reads).toEqual(['b-title-only.txt'])
  })

  it('leaves an all-title-only import failed and resumable instead of ready with zero chapters', async () => {
    const titleOnlySource = path.join(parent, 'title-only.txt')
    fs.writeFileSync(titleOnlySource, '第1章 只有标题\n第2章 仍然只有标题', 'utf8')
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [titleOnlySource] })
    registerImportController(
      nodeTestSecureFileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      {},
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )
    const handler = mocks.handlers.get('dialog:select-novel-files')!

    await expect(handler(
      { sender: { id: 64, once: vi.fn() } },
      { runId: 'all-title-only', purpose: 'reference', locale: 'zh-CN', expectedProjectPath: projectRoot, referenceIsolated: true },
      session,
    )).resolves.toEqual({
      success: false,
      error: '有文件只有标题，没有正文。请补上再重新选择。',
    })
    expect(importRows()).toEqual({
      runs: [{ id: 'all-title-only', stage: 'parsing', status: 'failed' }],
      sources: [{ run_id: 'all-title-only', status: 'failed' }],
    })
    expect(ImportRunRepository.get('all-title-only')).toMatchObject({
      resumable: true,
      totalChapters: 0,
      unfinishedSourceDisplay: [
        { displayName: 'title-only.txt', mediaType: 'text/plain' },
      ],
    })
  })

  it('rejects an injected source when resuming a run and rolls back identity and run writes', async () => {
    const validSource = path.join(parent, 'resume-valid.txt')
    const blankSource = path.join(parent, 'resume-blank.txt')
    const injectedSource = path.join(parent, 'resume-injected.txt')
    fs.writeFileSync(validSource, 'valid', 'utf8')
    fs.writeFileSync(blankSource, 'blank', 'utf8')
    fs.writeFileSync(injectedSource, 'injected', 'utf8')
    mocks.showOpenDialog
      .mockResolvedValueOnce({ canceled: false, filePaths: [validSource, blankSource] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [injectedSource] })
    const fileSystem = {
      readText: vi.fn(async (capability: { relativePath: string }) => (
        capability.relativePath === 'resume-valid.txt'
          ? '第1章 已保存\n已保存正文'
          : ' \n\t'
      )),
    } as unknown as WindowsSafeFileSystem
    registerImportController(
      fileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      {},
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )
    const handler = mocks.handlers.get('dialog:select-novel-files')!
    const event = { sender: { id: 61, once: vi.fn() } }
    const request = {
      runId: 'partial-injection', purpose: 'reference', locale: 'zh-CN', expectedProjectPath: projectRoot, referenceIsolated: true,
    }

    await expect(handler(event, request, session)).resolves.toMatchObject({ success: false })
    const before = getProjectDb()!.serialize()
    const beforeRows = importRows()
    await expect(handler(event, request, session)).resolves.toMatchObject({ success: false })

    expect(getProjectDb()!.serialize().equals(before)).toBe(true)
    expect(importRows()).toEqual(beforeRows)
  })

  it('counts completed source bytes before reading a partially resumed source', async () => {
    const sourceA = path.join(parent, 'budget-a.txt')
    const sourceB = path.join(parent, 'budget-b.txt')
    fs.writeFileSync(sourceA, 'Chapter 1 A\n1234567890', 'utf8')
    fs.writeFileSync(sourceB, ' ', 'utf8')
    mocks.showOpenDialog
      .mockResolvedValueOnce({ canceled: false, filePaths: [sourceA, sourceB] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [sourceB] })
    const readText = vi.fn(async (capability: { rootPath: string; relativePath: string }) => (
      fs.readFileSync(path.join(capability.rootPath, capability.relativePath), 'utf8')
    ))
    const fileSystem = { readText } as unknown as WindowsSafeFileSystem
    registerImportController(
      fileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      { maxTotalBytes: 40 },
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )
    const handler = mocks.handlers.get('dialog:select-novel-files')!
    const event = { sender: { id: 62, once: vi.fn() } }
    const request = {
      runId: 'partial-byte-budget', purpose: 'reference', locale: 'en-US', expectedProjectPath: projectRoot, referenceIsolated: true,
    }

    await expect(handler(event, request, session)).resolves.toMatchObject({ success: false })
    const before = getProjectDb()!.serialize()
    const readCount = readText.mock.calls.length
    fs.writeFileSync(sourceB, '12345678901234567890123456789012345', 'utf8')

    await expect(handler(event, request, session)).resolves.toMatchObject({ success: false })
    expect(readText).toHaveBeenCalledTimes(readCount)
    expect(getProjectDb()!.serialize().equals(before)).toBe(true)
  })

  it('rejects malformed non-boolean options before opening the file picker', async () => {
    registerImportController(
      nodeTestSecureFileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      {},
      new ExternalFileGrantService(),
      new ImportInspectionStore(),
      secret,
    )
    const handler = mocks.handlers.get('dialog:select-novel-files')!
    const result = await handler(
      { sender: { id: 65, once: vi.fn() } },
      {
        runId: 'bad-option-type',
        purpose: 'reference',
        locale: 'zh-CN',
        expectedProjectPath: projectRoot,
        skipStyle: 'no',
      },
      session,
    )
    expect(result).toMatchObject({ success: false })
    expect(mocks.showOpenDialog).not.toHaveBeenCalled()
  })

  it('preserves all persisted sources in the returned inspection after partial source reauthorization', async () => {
    const sourceA = path.join(parent, 'reauth-a.txt')
    const sourceB = path.join(parent, 'reauth-b.txt')
    fs.writeFileSync(sourceA, '第1章 来自源A\n源A完整正文', 'utf8')
    fs.writeFileSync(sourceB, '第1章 来自源B\n源B完整正文', 'utf8')
    const store = new ImportInspectionStore()
    let failB = false
    const fileSystem = {
      readText: vi.fn(async (capability: { rootPath: string; relativePath: string }) => {
        if (capability.relativePath.endsWith('reauth-b.txt') && failB) throw new Error('temp read failure')
        return fs.readFileSync(path.join(capability.rootPath, capability.relativePath), 'utf8')
      }),
    } as unknown as WindowsSafeFileSystem
    registerImportController(
      fileSystem,
      filePath => ({ canonicalLocation: filePath, fileIdentity: `file:${path.basename(filePath)}` }),
      {},
      new ExternalFileGrantService(),
      store,
      secret,
    )
    const handler = mocks.handlers.get('dialog:select-novel-files')!
    const event = { sender: { id: 66, once: vi.fn() } }

    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [sourceA, sourceB] })
    const initial = await handler(event, {
      runId: 'initial-ab-style',
      purpose: 'reference',
      locale: 'zh-CN',
      expectedProjectPath: projectRoot,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }, session) as { success: boolean; preparation?: { run?: { id: string } } }
    expect(initial.success).toBe(true)
    const initExec = ImportRunRepository.startOrResume('initial-ab-style', 'owner-init').execution
    ImportRunRepository.prepareEffectReceipt({
      runId: 'initial-ab-style',
      stage: 'style',
      batchId: 'done',
      effectKey: 'writing-style',
      kind: 'project-writing-style',
      payload: { writingStyle: '已完成隔离文风' },
    }, initExec)
    ImportRunRepository.commitEffectReceipt('initial-ab-style', 'style', 'done', initExec)
    ImportRunRepository.advanceStage('initial-ab-style', 'style', 'refresh', initExec)
    ImportRunRepository.completeBatch('initial-ab-style', 'refresh', 'done', initExec)
    ImportRunRepository.complete('initial-ab-style', initExec)

    failB = true
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [sourceA, sourceB] })
    await expect(handler(event, {
      runId: 'partial-reauth-ab',
      purpose: 'reference',
      locale: 'zh-CN',
      expectedProjectPath: projectRoot,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }, session)).resolves.toMatchObject({ success: false })

    failB = false
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [sourceB] })
    const reauthorized = await handler(event, {
      runId: 'partial-reauth-ab',
      purpose: 'reference',
      locale: 'zh-CN',
      expectedProjectPath: projectRoot,
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
    }, session) as {
      success: boolean
      preparation?: { classification: string }
      inspection?: { inspectionId: string; sourceCount: number; chapterCount: number }
    }
    expect(reauthorized.success).toBe(true)
    expect(reauthorized.preparation?.classification).toBe('exact-duplicate')
    expect(reauthorized.inspection?.sourceCount).toBe(2)
    expect(reauthorized.inspection?.chapterCount).toBe(2)

    const peeked = store.peek(reauthorized.inspection!.inspectionId, 66, 'reference')
    expect(peeked.sources).toHaveLength(2)
    expect(peeked.chapters).toHaveLength(2)
    expect(peeked.resolvedIdentity?.sourceIds).toHaveLength(2)
    expect(peeked.resolvedIdentity?.projectPath).toBe(projectRoot)
  })
})


const globalEnvironmentKeys = ['AI_NOVEL_APP_DATA_HOME', 'AI_NOVEL_LEGACY_SOURCE_HOME', 'AI_NOVEL_VELA_HOME'] as const
let globalFixtureRoot = ''
const previousGlobalEnvironment = new Map<string, string | undefined>()
beforeAll(async () => {
  for (const key of globalEnvironmentKeys) previousGlobalEnvironment.set(key, process.env[key])
  const cache = path.resolve('.runtime/.cache')
  fs.mkdirSync(cache, { recursive: true })
  globalFixtureRoot = fs.mkdtempSync(path.join(cache, 'controller-global-import-controller-persistence-'))
  process.env.AI_NOVEL_LEGACY_SOURCE_HOME = path.join(globalFixtureRoot, 'legacy')
  await (await import('../../services/__tests__/global-data-fixture')).prepareGlobalDataFixture(globalFixtureRoot)
})
afterAll(() => {
  for (const key of globalEnvironmentKeys) {
    const previous = previousGlobalEnvironment.get(key)
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
  vi.resetModules()
  if (globalFixtureRoot) fs.rmSync(globalFixtureRoot, { recursive: true, force: true })
})
