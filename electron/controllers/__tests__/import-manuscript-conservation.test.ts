import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthorImportDecision } from '../../../src/shared/author-manuscript-import'
import type { DatabaseChannels, ImportChannels } from '../../../src/shared/ipc-channels'
import { MAX_IMPORT_CHAPTERS } from '../../../src/shared/import-limits'
import { composeManuscript, manuscriptSections } from '../../services/manuscript-sections'
import { receivedIpcResult } from '../../../src/i18n/app-errors'
import { openCanonicalProjectFixture } from '../../../test/helpers/canonical-project-fixture'
import { nodeTestSecureFileSystem } from '../../../test/helpers/node-test-secure-file-system'
import { closeProjectDatabase, getProjectDb } from '../../database'
import { ProjectCoreRepository } from '../../repositories/project-core-repository'
import { ImportRunRepository } from '../../repositories/import-run-repository'
import { storedZip } from '../../services/__tests__/epub-test-fixture'
import { prepareGlobalDataFixture } from '../../services/__tests__/global-data-fixture'
import { ExternalFileGrantService } from '../../services/external-file-grant-service'
import { importInspectionStore } from '../../services/import-inspection-store'
import { projectAccess } from '../../services/project-access'
import { registerDatabaseController } from '../db-controller'
import { registerImportController } from '../import-controller'

type Channels = DatabaseChannels & ImportChannels
type Handler = (...args: unknown[]) => unknown
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  showOpenDialog: vi.fn(),
}))
vi.mock('electron', () => ({
  app: { getLocale: () => 'zh-CN' },
  dialog: { showOpenDialog: mocks.showOpenDialog },
  ipcMain: { handle: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler) },
}))
vi.mock('../../services/import-source-identity-secret', () => ({
  loadApplicationImportSourceSecret: () => Buffer.alloc(32, 44),
}))

const sender = { id: 54, once: vi.fn() }
const secret = Buffer.alloc(32, 44)
let parent: string
let projectRoot: string
let session: { projectId: string; leaseId: string; projectPath: string }
const sources = new Map<string, Buffer>()

async function invoke<K extends keyof Channels>(name: K, ...args: Channels[K]['args']): Promise<Channels[K]['return']> {
  const handler = mocks.handlers.get(name)
  if (!handler) throw new Error(name)
  const result = await handler({ sender }, ...args, ...(name.startsWith('db:') ? [session] : []))
  return receivedIpcResult(result) as Channels[K]['return']
}

function choose(name: string, source: string | Buffer) {
  const file = path.join(parent, name)
  const bytes = Buffer.from(source)
  sources.set(file, bytes)
  fs.writeFileSync(file, bytes, { flag: 'wx' })
  mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
}

function epub(...pages: string[]) {
  const manifest = pages.map((_, i) => '<item id="p' + i + '" href="p' + i + '.xhtml" media-type="application/xhtml+xml"/>').join('')
  const spine = pages.map((_, i) => '<itemref idref="p' + i + '"/>').join('')
  return storedZip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    'book.opf': '<package><manifest>' + manifest + '</manifest><spine>' + spine + '</spine></package>',
    ...Object.fromEntries(pages.map((page, i) => ['p' + i + '.xhtml', '<html>' + page + '</html>'])),
  })
}

function reopen() {
  closeProjectDatabase()
  const project = projectAccess.probeExistingProject(projectRoot)
  if (project.kind !== 'manifest') throw new Error(project.kind)
  const lease = projectAccess.beginSession(project)
  session = { projectId: lease.projectId, leaseId: lease.leaseId, projectPath: lease.rootPath }
  openCanonicalProjectFixture(projectRoot, secret)
}

function drafts() {
  return getProjectDb()!.prepare(
    'SELECT d.chapter_number AS n, d.status, CAST(c.body AS BLOB) AS body FROM drafts d JOIN contents c ON c.id = d.content_id ORDER BY d.chapter_number',
  ).all()
}

let globalRoot: string
beforeAll(async () => {
  const cache = path.resolve('.runtime/.cache')
  fs.mkdirSync(cache, { recursive: true })
  globalRoot = fs.mkdtempSync(path.join(cache, 'manuscript-import-'))
  vi.stubEnv('AI_NOVEL_LEGACY_SOURCE_HOME', path.join(globalRoot, 'legacy'))
  vi.stubEnv('AI_NOVEL_APP_DATA_HOME', path.join(globalRoot, 'canonical'))
  vi.stubEnv('AI_NOVEL_VELA_HOME', path.join(globalRoot, 'legacy'))
  await prepareGlobalDataFixture(globalRoot)
})

afterAll(() => {
  vi.unstubAllEnvs()
  if (globalRoot) fs.rmSync(globalRoot, { recursive: true, force: true })
})

beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'an-'))
  projectRoot = projectAccess.createProject(parent, 'novel').rootPath
  reopen()
  ProjectCoreRepository.init('新书', 'zh-CN')
  registerDatabaseController()
  registerImportController(nodeTestSecureFileSystem, undefined, {}, new ExternalFileGrantService(), importInspectionStore, secret)
})

afterEach(() => {
  closeProjectDatabase()
  projectAccess.invalidateCurrentSession()
  importInspectionStore.revokeForWebContents(sender.id)
  mocks.handlers.clear()
  mocks.showOpenDialog.mockReset()
  for (const [file, bytes] of sources) expect.soft(fs.readFileSync(file).equals(bytes)).toBe(true)
  sources.clear()
  fs.rmSync(parent, { recursive: true, force: true })
})

async function inspectAuthor(runId = 'first', decisions?: AuthorImportDecision[]) {
  const result = await invoke('dialog:select-novel-files', {
    runId, purpose: 'author-manuscript', locale: 'zh-CN', expectedProjectPath: projectRoot,
  }, session)
  expect(result).toMatchObject({ success: true })
  const inspectionId = result!.inspection!.inspectionId
  return revise(inspectionId, decisions, runId)
}

async function revise(inspectionId: string, decisions?: AuthorImportDecision[], runId = 'first') {
  const preview = await invoke('db:import-run-author-preview', inspectionId, projectRoot, decisions)
  const { authorityFingerprint, manifestFingerprint } = preview
  const prepare = () => invoke('db:import-run-prepare-inspection', {
    runId, inspectionId, selectionToken: preview.selectionToken, purpose: 'author-manuscript', locale: 'zh-CN', authorityFingerprint, manifestFingerprint,
    authorInference: false, skipGlobal: true, skipStyle: true, skipBlueprints: true,
  }, projectRoot)
  return { preview, prepare, inspectionId }
}

async function commitAuthor(inspection?: Awaited<ReturnType<typeof inspectAuthor>>, runId = 'first') {
  const { preview, prepare } = inspection ?? await inspectAuthor(runId)
  expect(preview.classification).toBe('ready')
  expect(await prepare()).toMatchObject({ success: true, preparation: { classification: 'new' } })
  const started = await invoke('db:import-run-start-resume', runId, 'import', projectRoot)
  expect(started.success).toBe(true)
  const execution = started.start!.execution
  const { authorityFingerprint, manifestFingerprint } = preview
  const prepared = await invoke('db:import-run-effect-receipt-prepare', {
    runId, stage: 'author-commit', batchId: 'done', effectKey: 'author-finalized-batch', kind: 'author-finalized-batch',
    payload: { operationId: 'author-import:' + runId, runId, authorityFingerprint, manifestFingerprint },
  }, execution, projectRoot)
  expect(prepared.success).toBe(true)
  const committed = await invoke('db:import-run-effect-receipt-commit', runId, 'author-commit', 'done', execution, projectRoot)
  expect(committed.success).toBe(true)
  reopen()
  expect(ImportRunRepository.getEffectReceipt(runId, 'author-commit', 'done')?.effectReceipt).toEqual(committed.result!.receipt.effectReceipt)
  return preview
}

describe('作者原稿从选稿经预览、准备和提交到重开作品', () => {
  const quote = '第 2 章 明明还在这里'
  const sentence = '她看着目录。\n第 1 章 是她唯一没写完的章节！\n她关上电脑。'
  const fenced = '引文。\n~~~md\n# 第3章 抄本\n抄文。\n~~~\n末句。'
  const paragraph = '　　雾。\r\n\r\n　　归来。  \r\n\r\n'
  it.each([
    ['第1章.txt', sentence, [sentence]],
    ['失踪.txt', '第1章 失踪\n她翻遍了整本书。\n' + quote + '\n第2章 晨曦\n天亮了。', ['她翻遍了整本书。\n' + quote, '天亮了。']],
    ['整章.txt', '第1章 失踪\n' + quote + '\n第2章 晨曦\n天亮了。', [quote, '天亮了。']],
    ['末行.txt', '第1章 晨曦\n次日。\n第 2 章 明明还在这里', ['次日。\n' + quote]],
    ['问句.txt', '第1章 我重生了！\n次日。\n第 2 章 到底在哪里？', ['次日。\n第 2 章 到底在哪里？']],
    ['相邻.txt', '第1章 归\n甲。\n第2章 见\n乙。\n第3章 再见。\n丙。\nChapter 4 The End.\n丁。\n第5章 风\n戊。\n第 9 章 明明还在这里\n第 10 章 也是如此\n第6章 雨\n己。',
      ['甲。', '乙。', '丙。', '丁。', '戊。\n第 9 章 明明还在这里\n第 10 章 也是如此', '己。']],
    ['代码.md', '# 第1章 归\n' + fenced + '\n# 第2章 见\n乙。', [fenced, '乙。']],
    ['代码.txt', '第1章 归\n' + fenced + '\n第2章 见\n乙。', [fenced, '乙。']],
    ['层级.md', '# 第1章 归\n甲。\n## 第9章 片段\n引文。\n> # 第3章 抄本\n# 第2章 见\n乙。', ['甲。\n## 第9章 片段\n引文。\n> # 第3章 抄本', '乙。']],
    ['混排.md', '# 第1章 归\n甲。\n第2章 回\n乙。', ['甲。\n第2章 回\n乙。']],
    ['缩进.txt', '\ufeff第1章 归来\r\n\r\n' + paragraph, [paragraph]],
    ['第1章 归来.txt', paragraph, [paragraph]],
    ['整章.epub', epub('<head><title>雨城</title></head><body><p>## 第1章 失踪</p><p>第 2 章明明还在这里</p><p>## 第2章 晨曦</p><p>天亮了。</p></body>'),
      ['第 2 章明明还在这里', '天亮了。']],
    ['两页.epub', epub('<body><h1>第1章 归</h1><p>　　她翻遍了整本书。</p><p>第2章 为什么只有一把钥匙？</p><p>她想了想。</p></body>',
      '<body><h1>第2章 见</h1><p>天亮了。</p></body>'), ['　　她翻遍了整本书。\n\n第2章 为什么只有一把钥匙？\n\n她想了想。', '天亮了。']],
  ] as const)('按原位置读回每章正文 %s', async (name, source, bodies) => {
    choose(name, source)
    const preview = await commitAuthor()
    expect.soft(preview.newChapterNumbers).toEqual(bodies.map((_, i) => i + 1))
    expect(drafts()).toEqual(bodies.map((body, i) => ({ n: i + 1, status: 'finalized', body: Buffer.from(body) })))
  })

  it.each([
    ['　　雾。', '雾。'],
    ['第1章 雾灯\n雾。', '雾。'],
  ])('同号异文不以去缩进或去首行判重（%s）', async (changed, original) => {
    choose('旧稿.md', '# 第1章 雾灯\n' + original)
    await commitAuthor()
    choose('新稿.md', '# 第1章 雾灯\n' + changed)
    const { preview } = await inspectAuthor('second')
    expect(preview).toMatchObject({ classification: 'conflict', conflictChapterNumbers: [1] })
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from(original) }])
  })
})

describe('文件顺序、章号和原文', () => {
  it.each([
    ['正序', '第二十章 初雪\n甲。\n第一零一章 晚风\n乙。', ['初雪', '晚风'], ['甲。', '乙。'], [20, 101]],
    ['逆序', '第一零一章 晚风\n乙。\n第二十章 初雪\n甲。', ['晚风', '初雪'], ['乙。', '甲。'], [1, 2]],
    ['进位', '第２章 初雪\n甲。\n第 两百 章 晚风\n乙。\n第二〇一章 冬\n丙。\n第二万章 春\n丁。', ['初雪', '晚风', '冬', '春'], ['甲。', '乙。', '丙。', '丁。'], [2, 200, 201, 20000]],
  ] as const)('参考书预览、准备、重开和独立样章按来源顺序（%s）', async (_, source, titles, bodies, numbers) => {
    choose('雪.txt', source)
    const sample = await invoke('dialog:select-style-sample-file', projectRoot, session)
    expect.soft(sample?.sampleTexts).toEqual(titles.map((title, i) => title + '\n' + bodies[i]))
    const result = await invoke('dialog:select-novel-files', {
      purpose: 'reference', runId: 'book', locale: 'zh-CN', expectedProjectPath: projectRoot,
      referenceIsolated: true, skipKnowledge: true, skipGlobal: true, skipBlueprints: true, skipStyle: false,
    }, session)
    expect(result?.success).toBe(true)
    expect.soft(result?.inspection?.preview.map(chapter => chapter.title)).toEqual(titles)
    expect.soft(result?.preparation?.inspection?.preview.map(chapter => chapter.title)).toEqual(titles)
    reopen()
    expect(getProjectDb()!.prepare(
      'SELECT source_chapter_number AS src, title, content_snapshot AS body FROM import_run_chapters ORDER BY chapter_number',
    ).all()).toEqual(titles.map((title, i) => ({ title, src: numbers[i], body: bodies[i] })))
    expect(drafts()).toEqual([])
  })

  it.each([
    ['来源.txt', '第二十章 初雪\n甲。\n第一零一章 晚风\n乙。', [20, 101]],
    ['标号.txt', '第２章 初雪\n甲。\n第 两百 章 晚风\n乙。\n第二〇一章 冬\n丙。\n第二万章 春\n丁。', [2, 200, 201, 20000]],
    ['扉页.txt', '夜灯集\n======\n\n第2章 别离\n\n原文2。\n\n第3章 归来\n\n原文3。\n\n', [2, 3]],
    ['副题.epub', epub('<head><title>第5章</title></head><body><h1>暗潮</h1><p>灯塔的齿轮倒转了一格。</p></body>'), [5]],
    ['图片.epub', epub('<head><title>第5章</title></head><body><h1><img src="ink.png"/></h1><p>灯塔的齿轮倒转了一格。</p></body>'), [5]],
  ] as const)('明确正章号不能补成第 1 章或绕过空库缺章拦截（%s）', async (name, source, numbers) => {
    choose(name, source)
    const { preview, prepare, inspectionId } = await inspectAuthor()
    expect.soft(preview.chapters.map(chapter => chapter.number)).toEqual(numbers)
    expect.soft(preview).toMatchObject({ classification: 'conflict', firstGapChapterNumber: 1 })
    if (name.endsWith('.epub')) {
      const [chapter] = importInspectionStore.peek(inspectionId, sender.id).chapters
      expect.soft(chapter.content).toBe('灯塔的齿轮倒转了一格。')
      if (name === '副题.epub') expect.soft(chapter.title).toBe('暗潮')
    }
    expect.soft((await prepare()).success).toBe(false)
    reopen()
    expect(drafts()).toEqual([])
    expect(getProjectDb()!.prepare('SELECT id FROM import_runs').all()).toEqual([])
  })

  it.each([
    ['纯零章.md', '# 第０章 序幕\n初雪。', 'error.authorManuscriptPrologue'],
    ['真重号.md', '# 第1章 甲\n初雪。\n# 第一章 乙\n晚风。', 'error.authorManuscriptDuplicateChapter'],
  ])('明确错误不能无声改号或丢章（%s）', async (name, source, key) => {
    choose(name, source)
    const result = await invoke('dialog:select-novel-files', 'author-manuscript')
    expect(result).toMatchObject({ success: false, failure: { note: { key } } })
    expect(drafts()).toEqual([])
  })
})

it.each([
  ['真空章.md', '# 第1章 甲\n初雪。\n# 第2章 乙\n\n# 第3章 丙\n晚风。', 'empty'],
  ['重号.md', '# 第1章 甲\n初雪。\n# 第一章 乙\n晚风。', 'duplicate'],
  ['越界.md', '# 第1章 甲\n初雪。\n# 第9007199254740993章 乙\n怎样？', 'limit'],
  ['非法.md', '# 第1章 甲\n初雪。\n# 第十百章 乙\n怎样？', 'invalid'],
])('有疑问的标题阻止误提交，改回正文后可完整提交（%s）', async (fileName, source, problem) => {
  choose(fileName, source)
  const { preview, prepare, inspectionId } = await inspectAuthor()
  const item = preview.choices?.find(choice => choice.problem === problem)
  expect(item).toMatchObject({ kind: 'heading', line: 3 })
  expect(preview.requiresDecision).toBe(true)
  expect((await prepare()).success).toBe(false)
  expect(drafts()).toEqual([])
  if (problem !== 'empty') {
    await commitAuthor(await revise(inspectionId, [{ id: item!.id, action: 'keep' }]))
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from(source.slice(source.indexOf('\n') + 1)) }])
  }
})

describe('合并文件由作者决定正文范围', () => {
  const merged = '# 夜灯集\n\n> 推理 · 全龄\n\n---\n\n# 第1章 初见\n\n原文1。\n\n---\n\n# 第2章 别离\n\n原文2。\n\n---\n\n# 第3章 归来\n\n原文3。\n\n---\n\n'

  it.each([
    ['三章正文', 'skip', [1, 2, 3], ['原文1。', '原文2。', '原文3。']],
    ['大纲后两章', 'start', [2, 3], ['原文2。', '原文3。']],
    ['手写稿', 'keep', [1, 2, 3], ['# 夜灯集\n\n> 推理 · 全龄\n\n---\n\n原文1。\n\n---\n\n', '原文2。\n\n---\n\n', '原文3。\n\n---\n\n']],
  ] as const)('字节相同的%s需要显式选择，不能自动删文', async (_, mode, numbers, bodies) => {
    choose('夜灯集.md', merged)
    const { preview, inspectionId, prepare } = await inspectAuthor()
    expect(preview.requiresDecision).toBe(true)
    expect((await prepare()).success).toBe(false)
    const decisions = (preview.choices ?? []).flatMap<AuthorImportDecision>(({ id, kind, line }) => {
      if (kind === 'front') return [{ id, action: mode === 'keep' ? 'keep' : 'skip' } as const]
      if (kind === 'start' && line === 13 && mode === 'start') return [{ id, action: 'start' } as const]
      if (kind === 'separator' && mode !== 'keep') return [{ id, action: 'skip' } as const]
      return []
    })
    const selected = await invoke('db:import-run-author-preview', inspectionId, projectRoot, decisions)
    expect(selected.requiresDecision).toBeFalsy()
    expect(selected.newChapterNumbers).toEqual(numbers)
    expect(importInspectionStore.peek(inspectionId, sender.id).chapters.map(chapter => chapter.content)).toEqual(bodies)
    expect(drafts()).toEqual([])
  })

  it('第零章必须指定去向，预览和取消都不写入', async () => {
    choose('雨.md', '# 第０章 前夜\n旧事。\n# 第１章 晨曦\n天亮了。')
    const { preview, inspectionId, prepare } = await inspectAuthor()
    expect.soft(preview.requiresDecision).toBe(true)
    const item = preview.choices?.find(choice => choice.kind === 'zero')
    expect.soft(item).toMatchObject({ line: 1, endLine: 2 })
    expect(preview.newChapterNumbers).toEqual([1])
    expect.soft(importInspectionStore.peek(inspectionId, sender.id).chapters.map(chapter => chapter.content)).toEqual(['天亮了。'])
    expect.soft((await prepare()).success).toBe(false)
    importInspectionStore.revokeForWebContents(sender.id)
    reopen()
    expect(drafts()).toEqual([])
    expect(getProjectDb()!.prepare('SELECT id FROM import_runs').all()).toEqual([])
  })
})

describe('原稿中序章的去向由作者选择', () => {
  const numbers = Array.from({ length: 100 }, (_, i) => i + 1)
  const manuscript = numbers.map(number => '第' + number + '章 标题' + number + '\n正文' + number + '。').join('\n')
  const intro = '序章\n　　雨下到了黎明。'

  it('单本序章后列出全部一百章，不因检查摘要的显示限制而省略候选', async () => {
    choose('全书.txt', intro + '\n' + manuscript)
    const { preview, prepare } = await inspectAuthor()
    expect(preview.chapters.map(chapter => [chapter.number, chapter.title])).toEqual(numbers.map(n => [n, '标题' + n]))
    expect(preview.requiresDecision).toBe(true)
    expect((await prepare()).success).toBe(false)
    expect(drafts()).toEqual([])
  })

  it.each([
    ['第000章 序章.txt', intro],
    ['前言.txt', '　　雨下到了黎明。'],
    ['引子.txt', '第000章\n　　雨下到了黎明。'],
  ])('多文件中的%s不冒充第 1 章，不提前准备导入', async (name, text) => {
    choose(name, text)
    choose('第001章 开端.txt', '第1章 开端\n　　日出了。')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [...sources.keys()] })
    const { preview, prepare } = await inspectAuthor()
    expect(preview.chapters).toMatchObject([{ number: 1, title: '开端' }])
    expect(preview.requiresDecision).toBe(true)
    expect((await prepare()).success).toBe(false)
    expect(drafts()).toEqual([])
    expect(getProjectDb()!.prepare('SELECT id FROM import_runs').all()).toEqual([])
  })

  it('已有第一章定稿，带序章追加第二章不能隐式替换或并入', async () => {
    choose('正章.txt', '第1章 初见\n雪停了。')
    await commitAuthor()
    choose('续稿.txt', intro + '\n第2章 离别\n他走了。')
    const { preview, prepare } = await inspectAuthor('next')
    expect(preview.requiresDecision).toBe(true)
    expect(preview.newChapterNumbers).toEqual([2])
    expect((await prepare()).success).toBe(false)
    reopen()
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from('雪停了。') }])
  })

  it('正常百章稿无序章时仍能逐章预览，无需额外确认', async () => {
    choose('正章.txt', manuscript)
    const { preview } = await inspectAuthor()
    expect(preview.newChapterNumbers).toEqual(numbers)
    expect(preview.chapters.map(chapter => chapter.title)).toEqual(numbers.map(n => '标题' + n))
    expect(preview.requiresDecision).toBeFalsy()
    expect(drafts()).toEqual([])
  })
})

describe('核对后的原稿与回执', () => {
  const intro = '序章 旧事\r\n　　沿着海岸走。  \r\n'
  const chapters = '第1章 归来\r\n　　晴。\r\n第2章 暗潮\r\n雨。'

  it('并入后撤销，旧决定即使清单相同也失效，再选能按原章号提交和重开', async () => {
    choose('全书.txt', intro + chapters)
    const { preview, inspectionId } = await inspectAuthor()
    const zero = preview.choices!.find(item => item.kind === 'zero')!
    expect(zero.actions).toEqual(['append', 'material'])
    const append = [{ id: zero.id, action: 'append' }] as const
    const old = await revise(inspectionId, [...append])
    expect((await revise(inspectionId)).preview.requiresDecision).toBe(true)
    const current = await revise(inspectionId, [...append])
    expect((await old.prepare()).success).toBe(false)
    await commitAuthor(current)
    expect(drafts()).toEqual([
      { n: 1, status: 'finalized', body: Buffer.from(intro + '　　晴。') },
      { n: 2, status: 'finalized', body: Buffer.from('雨。') },
    ])
  })

  it('转存必须单独确认，只保存冻结原文，重新核对后复用资料', async () => {
    choose('全书.txt', intro + chapters)
    const { inspectionId, preview } = await inspectAuthor()
    const id = preview.choices!.find(item => item.kind === 'zero')!.id
    const decisions: AuthorImportDecision[] = [{ id, action: 'material' }]
    const save = (selectionToken: string, choice = id) => invoke('db:import-run-save-material', { inspectionId, id: choice, selectionToken }, projectRoot)
    expect((await save(preview.selectionToken!)).success).toBe(false)
    const selected = await revise(inspectionId, decisions)
    expect((await selected.prepare()).success).toBe(false)
    const token = selected.preview.selectionToken!
    expect((await save(token, 999)).success).toBe(false)
    const result = await save(token)
    if (!result.success) throw new Error('资料未保存')
    const kb = await import('../../knowledge-base')
    expect(await kb.readDocumentCopy(result.docId, projectRoot)).toMatchObject({ available: true, content: intro, indexStatus: 'current' })
    const confirmed = await revise(inspectionId, decisions)
    expect(confirmed.preview.choices!.find(item => item.id === id)).toMatchObject({ savedName: result.fileName })
    expect((await kb.listDocuments(projectRoot)).map(item => item.id)).toEqual([result.docId])
    await commitAuthor(confirmed)
    expect(drafts()).toEqual([
      { n: 1, status: 'finalized', body: Buffer.from('　　晴。') },
      { n: 2, status: 'finalized', body: Buffer.from('雨。') },
    ])
    const { closeConnection } = await import('../../vector-store')
    const { stopKnowledgeTidy } = await import('../../services/knowledge-tidy')
    await stopKnowledgeTidy(projectRoot)
    closeConnection(projectRoot)
  })

  it('手动改回标题后保留原位空行、缩进、换行与末尾空白', async () => {
    const paragraph = '　　她想。\r\n\r\n　第2章 真的？  \r\n　　她问。\r\n'
    choose('正文.txt', '第1章 归来\r\n' + paragraph)
    const { inspectionId, preview } = await inspectAuthor()
    const heading = preview.choices!.find(item => item.number === 2)!
    await commitAuthor(await revise(inspectionId, [{ id: heading.id, action: 'keep' }]))
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from(paragraph) }])
  })
})

describe('跨入口回读和异常恢复', () => {
  it('并入后重新选择单章导出的原稿，完整保留首段和原正文', async () => {
    const body = '序章 雪落\n　　她失去了方向。\n　　她又到了小镇。'
    choose('chapter_1.md', '# 第1章 归来\n\n' + body)
    const checked = await inspectAuthor()
    expect(checked.preview.requiresDecision).toBeFalsy()
    expect(checked.preview.choices!.some(choice => choice.kind === 'zero')).toBe(false)
    await commitAuthor(checked)
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from(body) }])
  })

  it('百章前并入序章只改第一章，重开后下一章仍是 101', async () => {
    const intro = '引子\n　　她走了。\n'
    const manuscript = Array.from({ length: 100 }, (_, i) => '第' + (i + 1) + '章 章名\n　　雨' + (i + 1) + '。').join('\n')
    choose('长篇.txt', intro + manuscript)
    const { inspectionId, preview } = await inspectAuthor()
    const id = preview.choices!.find(choice => choice.kind === 'zero')!.id
    await commitAuthor(await revise(inspectionId, [{ id, action: 'append' }]))
    expect(drafts()).toEqual(Array.from({ length: 100 }, (_, i) => ({
      n: i + 1, status: 'finalized', body: Buffer.from((i ? '' : intro) + '　　雨' + (i + 1) + '。'),
    })))
    choose('续章.txt', '第101章 明天\n晴天。')
    const next = await inspectAuthor('next')
    expect(next.preview).toMatchObject({ classification: 'ready', newChapterNumbers: [101] })
  })

  it('独立 DOCX 样章按物理次序抽取全角及百位章号', async () => {
    const paragraphs = ['第一零一章 晚风', '乙。', '第２０章 初雪', '甲。']
    choose('顺序.docx', storedZip({
      'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
        + paragraphs.map(text => '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>').join('') + '</w:body></w:document>',
    }))
    const sample = await invoke('dialog:select-style-sample-file', projectRoot, session)
    expect(sample?.sampleTexts).toEqual(['晚风\n乙。', '初雪\n甲。'])
  })

  it('旧窗口被撤销、同一作品重开、重新选稿后均不能用旧决定提交', async () => {
    choose('初稿.txt', '第1章 起航\n海浪。')
    const first = await inspectAuthor()
    importInspectionStore.revokeForWebContents(sender.id)
    expect((await first.prepare()).success).toBe(false)
    const second = await inspectAuthor()
    reopen()
    expect((await second.prepare()).success).toBe(false)
    const third = await inspectAuthor()
    choose('改稿.txt', '第1章 起航\n风暴。')
    const revised = await inspectAuthor()
    expect((await third.prepare()).success).toBe(false)
    await commitAuthor(revised)
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from('风暴。') }])
  })

  it('原稿单独为序章，转存失败不丢原文，保存后丢回复重选只复用同文', async () => {
    const intro = '楔子\r\n　　夜。\r\n'
    choose('楔子.txt', intro)
    const pick = async () => {
      const { inspectionId, preview } = await inspectAuthor()
      expect(preview.choices![0].actions).toEqual(['material'])
      const id = preview.choices![0].id
      const selected = await revise(inspectionId, [{ id, action: 'material' }])
      return () => invoke('db:import-run-save-material', { inspectionId, id, selectionToken: selected.preview.selectionToken! }, projectRoot)
    }
    const save = await pick()
    const kbController = await import('../kb-controller')
    const failed = vi.spyOn(kbController, 'savePlanningMaterial').mockRejectedValueOnce(new Error('disk'))
    expect((await save()).success).toBe(false)
    failed.mockRestore()
    const persisted = await save()
    expect(persisted.success).toBe(true)
    reopen()
    expect(await (await pick())()).toEqual(persisted)
    const kb = await import('../../knowledge-base')
    expect(await kb.listDocuments(projectRoot)).toHaveLength(1)
    expect(drafts()).toEqual([])
    expect(getProjectDb()!.prepare('SELECT id FROM import_runs').all()).toEqual([])
    const { stopKnowledgeTidy } = await import('../../services/knowledge-tidy')
    await stopKnowledgeTidy(projectRoot)
    const { closeConnection } = await import('../../vector-store')
    closeConnection(projectRoot)
  })
})

it.each(['txt', 'md'])('参考书的书头和分隔线不占正文序号（%s）', async ext => {
  const source = ext === 'txt'
    ? '夜灯集\n======\n\n第1章 归来\n\n甲。\n\n第2章 暗潮\n\n乙。\n\n'
    : '# 夜灯集\n\n> 短篇 · 推理\n\n---\n\n# 第1章 归来\n\n甲。\n\n---\n\n# 第2章 暗潮\n\n乙。\n\n---\n\n'
  choose('夜灯集.' + ext, source)
  const sample = await invoke('dialog:select-style-sample-file', projectRoot, session)
  expect.soft(sample?.chapterTitles).toEqual(['归来', '暗潮'])
  const result = await invoke('dialog:select-novel-files', {
    purpose: 'reference', runId: 'book', locale: 'zh-CN', expectedProjectPath: projectRoot,
    referenceIsolated: true, skipKnowledge: true, skipGlobal: true, skipBlueprints: true, skipStyle: false,
  }, session)
  expect(result?.success).toBe(true)
  expect(result?.inspection?.preview.map(chapter => chapter.title)).toEqual(['归来', '暗潮'])
  reopen()
  expect(getProjectDb()!.prepare(
    'SELECT source_chapter_number AS src, title FROM import_run_chapters ORDER BY chapter_number',
  ).all()).toEqual([{ src: 1, title: '归来' }, { src: 2, title: '暗潮' }])
})

it('无章号的 EPUB 扉页由作者决定，不能用文件名或目录剔除正文', async () => {
  choose('原稿.epub', epub('<body><h1>扉页</h1><p>山谷里来了一个人。</p></body>', '<body><h1>第1章 归来</h1><p>　　雨。</p></body>'))
  const { preview, inspectionId } = await inspectAuthor()
  const front = preview.choices!.find(choice => choice.kind === 'front')!
  expect(front).toMatchObject({ page: 1, line: 1, excerpt: '扉页\n\n山谷里来了一个人。' })
  await commitAuthor(await revise(inspectionId, [{ id: front.id, action: 'keep' }]))
  expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from('扉页\n\n山谷里来了一个人。\n　　雨。') }])
})

it.each(['txt', 'epub'])('作者选定目录后第一条正章才排除目录，不能把目录当空章删除（%s）', async ext => {
  const lines = ['目录', '第1章 雨', '第2章 云', '第1章 雨', '甲', '第2章 云', '乙']
  choose('目录.' + ext, ext === 'epub' ? epub('<body><p>' + lines.join('</p><p>') + '</p></body>') : lines.join('\n'))
  const { inspectionId, preview, prepare } = await inspectAuthor()
  expect((await prepare()).success).toBe(false)
  const front = preview.choices!.find(choice => choice.kind === 'front')!
  const start = preview.choices!.find(choice => choice.kind === 'start' && choice.number === 1)!
  expect(start.line).toBe(ext === 'epub' ? 7 : 4)
  await commitAuthor(await revise(inspectionId, [{ id: front.id, action: 'skip' }, { id: start.id, action: 'start' }]))
  expect(drafts()).toEqual([
    { n: 1, status: 'finalized', body: Buffer.from('甲') },
    { n: 2, status: 'finalized', body: Buffer.from('乙') },
  ])
})

it('序章后有带标点的紧凑章名，作者决定并入后仍保留正章号和两段正文', async () => {
  choose('疑句.txt', ['序章 雨夜', '甲。', '第一章起火了！', '乙。', '第2章 晨曦', '丙。'].join('\n'))
  const { inspectionId, preview } = await inspectAuthor()
  const item = preview.choices!.find(choice => choice.kind === 'zero')!
  expect(preview.requiresDecision).toBe(true)
  await commitAuthor(await revise(inspectionId, [{ id: item.id, action: 'append' }]))
  expect(drafts()).toEqual([
    { n: 1, status: 'finalized', body: Buffer.from('序章 雨夜\n甲。\n乙。') },
    { n: 2, status: 'finalized', body: Buffer.from('丙。') },
  ])
})

it.each([
  ['第1章 雷鸣\n雨落。\n第2章 雨停了吗？\n灯亮。', ['雷鸣', '雨停了吗？'], ['雨落。', '灯亮。']],
  ['第一章风起\n甲。\n第二章起火了！\n乙。\n第三章刮风了？\n丙。\n第四章云开\n丁。', ['风起', '起火了！', '刮风了？', '云开'], ['甲。', '乙。', '丙。', '丁。']],
  ['第一章风起\n甲。\n第二章起火了！\n乙。\n第5章 是她唯一没写完的章节。\n第3章到底去哪儿了？\n第三章云涌\n丙。', ['风起', '起火了！', '云涌'], ['甲。', '乙。\n第5章 是她唯一没写完的章节。\n第3章到底去哪儿了？', '丙。']],
  ['第一章风起\n甲。\n第二章起火了！\n乙。\n第 5 章 明明还在这里\n第三章云涌\n丙。', ['风起', '起火了！', '云涌'], ['甲。', '乙。\n第 5 章 明明还在这里', '丙。']],
] as const)('作者可选问句或叹句作章名，也可原位保留疑句（%s）', async (source, titles, bodies) => {
  choose('原稿.txt', source)
  const { inspectionId, preview } = await inspectAuthor()
  const decisions = preview.choices!.filter(choice => choice.kind === 'heading').map<AuthorImportDecision>(choice => ({
    id: choice.id,
    action: titles.some(title => choice.excerpt.split('\n')[0].endsWith(title)) ? 'split' : 'keep',
  }))
  const selected = await revise(inspectionId, decisions)
  expect(selected.preview.chapters.map(ch => ch.title)).toEqual(titles)
  const undo = await revise(inspectionId)
  expect(undo.preview.manifestFingerprint).toBe(preview.manifestFingerprint)
  await commitAuthor(await revise(inspectionId, decisions))
  expect(drafts()).toEqual(bodies.map((text, index) => ({
    n: index + 1, status: 'finalized', body: Buffer.from(text),
  })))
})

it('外部编辑器改写同一路径的原稿后旧确认失效，重选只导入变更后的文本', async () => {
  choose('旧港.txt', '第1章 归来\n风。')
  const checked = await inspectAuthor()
  const file = path.join(parent, '旧港.txt')
  const changed = Buffer.from('第1章 归来\n起风了。')
  fs.writeFileSync(file, changed)
  sources.set(file, changed)
  expect((await checked.prepare()).success).toBe(false)
  expect(getProjectDb()!.prepare('SELECT id FROM import_runs').all()).toEqual([])
  await commitAuthor()
  expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from('起风了。') }])
})

it.each([
  ['目录跨页.epub', epub('<body><h1>目录</h1><p><a href="#a">第1章 初灯</a></p><p><a href="#b">第2章 归港</a></p></body>',
    '<body><h1>第1章 初灯</h1><p>甲。</p></body>', '<body><h1>第2章 归港</h1><p>乙。</p></body>')],
  ['合并大纲.md', '# 书名\n\n# 故事大纲\n\n## 第1章 初灯\n\n梗概甲。\n\n## 第2章 归港\n\n梗概乙。\n\n# 第1章 初灯\n\n甲。\n# 第2章 归港\n\n乙。'],
] as const)('从作者指明的正文开始，不按同名大纲或目录覆盖真实内容（%s）', async (name, source) => {
  choose(name, source)
  const { inspectionId, preview } = await inspectAuthor()
  const front = preview.choices!.find(choice => choice.kind === 'front')!
  const first = preview.choices!.find(choice => choice.kind === 'start' && choice.number === 1)!
  expect(first.excerpt).toContain('甲。')
  const confirmed = await revise(inspectionId, [{ id: front.id, action: 'skip' }, { id: first.id, action: 'start' }])
  await commitAuthor(confirmed)
  expect(drafts()).toEqual([
    { n: 1, status: 'finalized', body: Buffer.from('甲。') },
    { n: 2, status: 'finalized', body: Buffer.from('乙。') },
  ])
})

it.each([
  ['Prologue-Before Dawn.txt', '旧案。'],
  ['序.epub', epub('<head><title>Prologue-Before Dawn</title></head><body><p>旧案。</p></body>')],
  ['Prologue-like openings.txt', '旧案。'],
] as const)('含连字符的卷首名需要作者选择，可以恢复整篇为普通正文（%s）', async (name, source) => {
  choose(name, source)
  const { inspectionId, preview, prepare } = await inspectAuthor()
  expect(preview.requiresDecision).toBe(true)
  expect(preview.chapters).toEqual([])
  expect((await prepare()).success).toBe(false)
  const item = preview.choices![0]
  expect(item.actions).toEqual(['keep', 'material'])
  await commitAuthor(await revise(inspectionId, [{ id: item.id, action: 'keep' }]))
  expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from('旧案。') }])
})

describe('核对与提交采用同一组标题和原文', () => {
  it.each([
    ['平排', '<h1>第一章 归来</h1><p>　　旧案复苏。</p><h1>第二章 大雨</h1><p>雨水入窗。</p>'],
    ['缩进', '\n    <h1>第一章 归来</h1>\n    <p>　　旧案复苏。</p>\n    <h1>第二章 大雨</h1>\n    <p>雨水入窗。</p>\n  '],
  ])('EPUB 同页两处同级标题分成两章，忽略源码空行和纯图片页（%s）', async (_, html) => {
    choose('雾夜.epub', epub('<body>\n  <p><img src="cover.jpg"/></p>\n  </body>', '<body>' + html + '</body>'))
    const selected = await inspectAuthor()
    expect(selected.preview.chapters.map(ch => ch.title)).toEqual(['归来', '大雨'])
    expect(selected.preview.requiresDecision).toBeFalsy()
    await commitAuthor(selected)
    expect(drafts()).toEqual([
      { n: 1, status: 'finalized', body: Buffer.from('　　旧案复苏。') },
      { n: 2, status: 'finalized', body: Buffer.from('雨水入窗。') },
    ])
  })

  it.each([
    ['序章：谁关了灯？\n旧案。'],
    ['楔子：起火了！\n旧案。'],
    ['序章 雾夜\n旧案。\n第一章 归来'],
    ['第０章 归来\n旧案。\n第一章 归来\n第二章 大雨'],
  ])('卷首标点和后续空章不能取消待选状态（%s）', async source => {
    choose('仅卷首.txt', source)
    const { preview, prepare } = await inspectAuthor()
    expect(preview.choices?.[0]).toMatchObject({ kind: 'zero', line: 1, actions: ['material'], requiresDecision: true })
    expect(preview.chapters).toEqual([])
    expect((await prepare()).success).toBe(false)
    expect(drafts()).toEqual([])
  })

  it.each([
    ['第十百章', 'invalid'], ['第9007199254740993章', 'limit'], ['第12章', undefined],
  ])('首行 %s 改回正文后原位保留，沿用实际首章号', async (label, problem) => {
    const prefix = '# ' + label + ' 备忘\r\n　旧事。  \r\n'
    choose('旧事.md', prefix + '# 第1章 归来\r\n正文。')
    const { preview, inspectionId } = await inspectAuthor()
    const first = preview.choices![0]
    expect(first.problem).toBe(problem)
    const selected = await revise(inspectionId, [{ id: first.id, action: 'keep' }])
    expect(selected.preview.requiresDecision).toBeFalsy()
    expect(selected.preview.chapters.map(ch => ch.title)).toEqual(['归来'])
    await commitAuthor(selected)
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from(prefix + '正文。') }])
  })

  it.each([
    ['# 书名\n# 第1章 归来\n正文。\n# 第十百章 错号\n仍在正文。', 'keep', '正文。\n# 第十百章 错号\n仍在正文。'],
    ['# 书名\n## 第十百章 大纲\n旧事。\n# 第1章 归来\n正文。', 'start', '正文。'],
  ] as const)('书头修正选择不受已撤回的无效章号阻挡（%s）', async (source, action, content) => {
    choose('书名.md', source)
    const { preview, inspectionId } = await inspectAuthor()
    const front = preview.choices!.find(c => c.kind === 'front')!
    const chosen = preview.choices!.find(c => action === 'start' ? c.kind === 'start' && c.number === 1 : c.kind === 'heading' && c.line === 4)!
    const revised = await revise(inspectionId, [{ id: front.id, action: 'skip' }, { id: chosen.id, action }])
    expect(revised.preview.requiresDecision).toBeFalsy()
    await commitAuthor(revised)
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from(content) }])
  })

  it('书头并入后重选正文起点，撤回失效的并入仍可继续核对', async () => {
    choose('旧书.md', '# 书名\n# 第1章 归来\n甲。\n# 第2章 大雨\n乙。')
    const { preview, inspectionId } = await inspectAuthor()
    const front = preview.choices!.find(c => c.kind === 'front')!
    const start = preview.choices!.find(c => c.kind === 'start' && c.number === 2)!
    const append = { id: front.id, action: 'keep' } as const
    const before = await revise(inspectionId, [append])
    const after = await revise(inspectionId, [append, { id: start.id, action: 'start' }])
    expect(after.preview.choices!.find(c => c.id === front.id)?.selected).toBeUndefined()
    expect(after.preview.requiresDecision).toBe(true)
    expect(after.preview.newChapterNumbers).toEqual([2])
    expect((await before.prepare()).success).toBe(false)
    await commitAuthor(await revise(inspectionId, [{ id: front.id, action: 'skip' }]))
  })

  it('分隔线跳过且下级标题作为正文，保留段间换行', async () => {
    choose('回读.md', '# 第1章 初见\r\n\r\n原文1。\r\n\r\n---\r\n\r\n## 第2章 子节\r\n  原文2。')
    const { preview, inspectionId } = await inspectAuthor()
    const separator = preview.choices!.find(c => c.kind === 'separator')!
    const selected = await revise(inspectionId, [{ id: separator.id, action: 'skip' }])
    await commitAuthor(selected)
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from('原文1。\r\n\r\n## 第2章 子节\r\n  原文2。') }])
  })

  it('无会话的旧版选稿只预览第二章时保留前文', async () => {
    choose('旧稿.txt', '卷二前记：重要背景。\n第2章 暗潮\n原文2。')
    const selected = await invoke('dialog:select-novel-files', 'author-manuscript')
    const inspection = importInspectionStore.peek(selected!.inspection!.inspectionId, sender.id)
    expect(inspection.chapters).toMatchObject([{ number: 2, content: '卷二前记：重要背景。\n原文2。' }])
  })

  it.each(['txt', 'epub'])('卷首独立段不占后续无号正文的编号（%s）', async format => {
    if (format === 'txt') {
      choose('00-序章.txt', '序章\n旧案。')
      choose('01-晨曦.txt', '　　正章开始。')
      mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [...sources.keys()] })
    } else {
      choose('原稿.epub', epub('<body><h1>序章</h1><p>旧案。</p></body>', '<body><h1>晨曦</h1><p>　　正章开始。</p></body>'))
    }
    const { preview, inspectionId } = await inspectAuthor()
    expect(preview.newChapterNumbers).toEqual([1])
    const zero = preview.choices!.find(c => c.kind === 'zero')!
    await commitAuthor(await revise(inspectionId, [{ id: zero.id, action: 'append' }]))
    expect(drafts()).toMatchObject([{ n: 1, status: 'finalized' }])
    expect(drafts()[0]).toMatchObject({ body: Buffer.from('序章' + (format === 'txt' ? '\n' : '\n\n') + '旧案。\n　　正章开始。') })
  })

  it('有编号的文件中显式 Markdown 标题优先，书头可另选', async () => {
    choose('第7章 旧称.md', '# 总题\n\n# 第1章 新题\n稿件。')
    const { preview, inspectionId } = await inspectAuthor()
    expect(preview.chapters).toMatchObject([{ number: 1, title: '新题' }])
    const front = preview.choices!.find(c => c.kind === 'front')!
    await commitAuthor(await revise(inspectionId, [{ id: front.id, action: 'skip' }]))
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from('稿件。') }])
  })
})

describe('边界选择和资料回执', () => {
  it('正章满额时不把序章计入限额', () => {
    const content = '序章\n旧案。\n' + Array.from({ length: MAX_IMPORT_CHAPTERS }, (_, i) => '第' + (i + 1) + '章\n原文。\n').join('')
    const sections = manuscriptSections([{ sourceIndex: 0, title: '全书', content }])
    expect(sections.filter(section => section.choice.kind === 'heading')).toHaveLength(MAX_IMPORT_CHAPTERS)
    expect(sections[0].choice.kind).toBe('zero')
  })

  it('书名前文后的序章提及章号，保留两段各自的待定去向', async () => {
    choose('探案.txt', '《探案》\n序章：关于第1章的往事。\n旧案。')
    const { preview } = await inspectAuthor()
    expect(preview.choices?.map(c => c.kind)).toEqual(['front', 'zero'])
    expect(preview.chapters).toEqual([])
  })

  it.each([['第十百章.txt', 'invalid'], ['第9007199254740993章.txt', 'limit']])('文件名有不可用章号时不向界面传非有限数（%s）', async (name, problem) => {
    choose(name, '　　旧案。')
    const { preview, inspectionId } = await inspectAuthor()
    const first = preview.choices![0]
    expect(first.problem).toBe(problem)
    expect(first.number).toBeUndefined()
    await commitAuthor(await revise(inspectionId, [{ id: first.id, action: 'keep' }]))
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from('　　旧案。') }])
  })

  it('EPUB 转存保留文本，核对更改后旧回执失效，已明确保存的资料不回删', async () => {
    choose('夜灯.epub', epub('<body><h1>序章</h1><p>旧案。</p></body>'))
    const { preview, inspectionId } = await inspectAuthor()
    const id = preview.choices![0].id
    const select = () => revise(inspectionId, [{ id, action: 'material' }])
    const save = (selectionToken: string) => invoke('db:import-run-save-material', { inspectionId, id, selectionToken }, projectRoot)
    const kb = await import('../../knowledge-base')
    const { closeConnection } = await import('../../vector-store')
    const { stopKnowledgeTidy } = await import('../../services/knowledge-tidy')
    const original = kb.readDocumentCopy
    const read = vi.spyOn(kb, 'readDocumentCopy').mockImplementationOnce(async (...args) => {
      const result = await original(...args)
      await select()
      return result
    })
    try {
      expect((await save((await select()).preview.selectionToken!)).success).toBe(false)
      expect(read).toHaveBeenCalled()
      const revised = await select()
      expect(revised.preview.choices![0].savedName).toBeUndefined()
      const result = await save(revised.preview.selectionToken!)
      if (!result.success) throw new Error('资料未保存')
      expect(result.fileName).toMatch(/\.txt$/u)
      expect(await kb.readDocumentCopy(result.docId, projectRoot)).toMatchObject({ content: '序章\n\n旧案。' })
      expect(await kb.listDocuments(projectRoot)).toHaveLength(1)
      expect(drafts()).toEqual([])
    } finally {
      read.mockRestore()
      await stopKnowledgeTidy(projectRoot)
      closeConnection(projectRoot)
    }
  })
})

describe('原稿续导与可逆核对', () => {
  it.each(['序章\n旧案。', '书名\n    前记。'])('续导同一母稿只复用与定稿完全一致的前文（%s）', async prefix => {
    const source = prefix + '\n第1章 初见\n雪停了。'
    choose('原稿.txt', source)
    const first = await inspectAuthor()
    const front = first.preview.choices![0]
    const decision = { id: front.id, action: front.kind === 'zero' ? 'append' : 'keep' } as const
    await commitAuthor(await revise(first.inspectionId, [decision]))
    const originals = drafts()
    const file = path.join(parent, '原稿.txt')
    const update = (text: string) => {
      const data = Buffer.from(text + '\n第2章 离别\n他走了。')
      fs.writeFileSync(file, data)
      sources.set(file, data)
    }
    update(source.replace('雪停了', '雪未停'))
    const different = await inspectAuthor('changed')
    expect(different.preview.choices![0].actions).not.toContain(decision.action)
    expect(different.preview.classification).toBe('conflict')
    expect((await different.prepare()).success).toBe(false)
    expect(drafts()).toEqual(originals)
    importInspectionStore.revokeForWebContents(sender.id)
    update(source)
    const later = await inspectAuthor('next')
    expect(later.preview.choices![0].actions).toContain(decision.action)
    const same = await revise(later.inspectionId, [decision], 'next')
    expect(same.preview).toMatchObject({ classification: 'ready', duplicateChapterNumbers: [1], newChapterNumbers: [2] })
    await commitAuthor(same, 'next')
    expect(drafts()).toEqual([...originals, { n: 2, status: 'finalized', body: Buffer.from('他走了。') }])
  })

  it('不可并入的旧决定撤回后，预览和待提交内容都恢复为原文', async () => {
    choose('正章.txt', '第1章 初见\n雪停了。')
    await commitAuthor()
    choose('续稿.txt', '序章\n旧案。\n第1章 初见\n雪停了。\n第2章 离别\n他走了。')
    const later = await inspectAuthor('next')
    const id = later.preview.choices![0].id
    const stale = await revise(later.inspectionId, [{ id, action: 'append' }], 'next')
    expect(stale.preview.choices![0].selected).toBeUndefined()
    expect(stale.preview.chapters).toEqual(later.preview.chapters)
    expect(stale.preview.manifestFingerprint).toBe(later.preview.manifestFingerprint)
    expect((await stale.prepare()).success).toBe(false)
  })

  it.each([
    ['', 'error.authorManuscriptEmptyFile'],
    ['  \n　\t\n', 'error.authorManuscriptBlankFile'],
  ])('原稿存在空文件时明确指出文件并拒绝整组（%s）', async (content, key) => {
    choose('00-空.txt', content)
    choose('01-序章.txt', '序章\n旧案。\n第1章 归来\n正文。')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [...sources.keys()] })
    const result = await invoke('dialog:select-novel-files', {
      runId: 'first', purpose: 'author-manuscript', locale: 'zh-CN', expectedProjectPath: projectRoot,
    }, session)
    expect(result).toMatchObject({ success: false, displayName: '00-空.txt', failure: { note: { key } } })
    expect(result?.inspection).toBeUndefined()
    expect(drafts()).toEqual([])
    expect(getProjectDb()!.prepare('SELECT id FROM import_runs').all()).toEqual([])
  })

  it('附带无号稿不因排在最后而直接占下一章', async () => {
    choose('第1章.txt', '正文。')
    choose('人物设定.txt', '朋友甲。')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [...sources.keys()] })
    const { inspectionId, preview } = await inspectAuthor()
    const notes = preview.choices!.find(choice => choice.excerpt === '朋友甲。')!
    expect(notes.actions).toContain('material')
    expect(preview.requiresDecision).toBe(true)
    const selected = await revise(inspectionId, [{ id: notes.id, action: 'material' }])
    expect(selected.preview.newChapterNumbers).toEqual([1])
    expect((await selected.prepare()).success).toBe(false)
  })

  it.each(['Prologue was the first word', 'Prologue-like openings rarely work.', '序章——不对，这是终章！', '楔子——那块不起眼的木片，卡住了整扇铁门。', '第0章到底去哪儿了？', '她将一句话断成两行。\n序章 和尾声之间'])('无号原稿首句可以逐字作为首章（%s）', async line => {
    const content = line + '\n她抬起头。'
    choose('草稿.txt', content)
    const { inspectionId, preview } = await inspectAuthor()
    if (line.startsWith('Prologue')) expect(preview.choices?.some(c => c.kind === 'zero')).toBe(false)
    const decisions = preview.choices!.filter(c => c.requiresDecision).map(c => ({ id: c.id, action: 'keep' as const }))
    await commitAuthor(await revise(inspectionId, decisions))
    expect(drafts()[0]).toMatchObject({ body: Buffer.from(content) })
  })

  it.each(['~~~', '~~~回忆~~~', '\x60\x60\x60code\x60\x60\x60'])('未配对的围栏符不吞后文（%s）', async line => {
    const first = '场景一。\n' + line + '\n旧事。'
    choose('新书.txt', '第1章 归来\n' + first + '\n第2章 暗潮\n天亮了。')
    await commitAuthor()
    expect(drafts()).toMatchObject([{ body: Buffer.from(first) }, { body: Buffer.from('天亮了。') }])
  })

  it.each(['# 第十百章 误写\n正文2。', '## 第十百章 错号\n另一段正文。', '# 第2章 乙'])('受控旧入口不吞有疑问的章节（%s）', async last => {
    choose('旧稿.md', '# 第1章 归来\n正文1。\n' + last)
    const result = await invoke('dialog:select-novel-files', 'author-manuscript')
    expect(result?.success).toBe(false)
    expect(drafts()).toEqual([])
  })

  it('续导同一母稿在跳过书头并仅并入序章时仍可核对复用已有第 1 章', async () => {
    const source = '书名\n    前记。\n序章\n旧案。\n第1章 初见\n雪停了。'
    choose('母稿.txt', source)
    const first = await inspectAuthor()
    const [head, zero] = first.preview.choices!
    await commitAuthor(await revise(first.inspectionId, [
      { id: head.id, action: 'skip' },
      { id: zero.id, action: 'append' },
    ]))
    const originals = drafts()
    const file = path.join(parent, '母稿.txt')
    const updated = Buffer.from(source + '\n第2章 离别\n他走了。')
    fs.writeFileSync(file, updated)
    sources.set(file, updated)
    const later = await inspectAuthor('next')
    const [laterHead, laterZero] = later.preview.choices!
    expect(laterZero.actions).toContain('append')
    const skipped = await revise(later.inspectionId, [{ id: laterHead.id, action: 'skip' }], 'next')
    expect(skipped.preview.choices![1].actions).toContain('append')
    const toggledMaterial = await revise(later.inspectionId, [
      { id: laterHead.id, action: 'skip' },
      { id: laterZero.id, action: 'material' },
    ], 'next')
    expect(toggledMaterial.preview.choices![1].actions).toEqual(['append', 'material'])
    const matched = await revise(later.inspectionId, [
      { id: laterHead.id, action: 'skip' },
      { id: laterZero.id, action: 'append' },
    ], 'next')
    expect(matched.preview).toMatchObject({ classification: 'ready', duplicateChapterNumbers: [1], newChapterNumbers: [2] })
    await commitAuthor(matched, 'next')
    expect(drafts()).toEqual([...originals, { n: 2, status: 'finalized', body: Buffer.from('他走了。') }])
  })

  it('续导双前文并入的母稿时点击任一非并入项仍保留核对回切入口', async () => {
    const source = '书名\n    前记。\n序章\n旧案。\n第1章 初见\n雪停了。'
    choose('双前文.txt', source)
    const first = await inspectAuthor()
    const [head, zero] = first.preview.choices!
    await commitAuthor(await revise(first.inspectionId, [
      { id: head.id, action: 'keep' },
      { id: zero.id, action: 'append' },
    ]))
    const originals = drafts()
    const file = path.join(parent, '双前文.txt')
    const updated = Buffer.from(source + '\n第2章 离别\n他走了。')
    fs.writeFileSync(file, updated)
    sources.set(file, updated)
    const later = await inspectAuthor('next')
    const [laterHead, laterZero] = later.preview.choices!
    const afterSkip = await revise(later.inspectionId, [{ id: laterHead.id, action: 'skip' }], 'next')
    expect(afterSkip.preview.choices![0].actions).toContain('keep')
    expect(afterSkip.preview.choices![1].actions).toContain('append')
    const restored = await revise(later.inspectionId, [
      { id: laterHead.id, action: 'keep' },
      { id: laterZero.id, action: 'append' },
    ], 'next')
    expect(restored.preview).toMatchObject({ classification: 'ready', duplicateChapterNumbers: [1], newChapterNumbers: [2] })
    await commitAuthor(restored, 'next')
    expect(drafts()).toEqual([...originals, { n: 2, status: 'finalized', body: Buffer.from('他走了。') }])
  })

  it.each([
    '第0章 雨停了吗？\n旧案。',
    '\n\n第0章 雨停了吗？\n旧案。',
    '断碑录\n第0章 雨停了吗？\n旧案。',
    '第０章 谁关了灯？\n旧案。',
    '\nChapter 0 Why?\nBefore dawn.',
  ])('单独无号文件中的明确零章问句标题仍仅允许转存，不作为第 1 章（%s）', async content => {
    choose('原稿.txt', content)
    const { preview, prepare } = await inspectAuthor()
    const zero = preview.choices!.find(choice => choice.kind === 'zero')!
    expect(zero).toMatchObject({ kind: 'zero', actions: ['material'] })
    expect(preview.choices!.every(choice => !choice.actions.includes('keep') && !choice.actions.includes('append'))).toBe(true)
    expect(preview.chapterCount).toBe(0)
    expect((await prepare()).success).toBe(false)
    expect(drafts()).toEqual([])
  })

  it('EPUB 含特殊大写字符 İ 与大量脚本样式块时不吃字且保持线性提取', async () => {
    const scripts = '<script>const n = 1;</script><style>.x{color:red}</style>'.repeat(1200)
    choose('特殊字符.epub', epub(`<body><h1>第1章 归来</h1><p>İ</p>${scripts}尾声<p>乙。</p></body>`))
    await commitAuthor()
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from('İ\n\n尾声\n\n乙。') }])
  })

  it('大量未闭合与配对混合围栏保持线性扫描且保护围栏内标题', async () => {
    const unmatched = '~~~\n段落。\n'.repeat(600)
    const paired = '\x60\x60\x60md\n# 第2章 示例\n\x60\x60\x60\n'.repeat(400)
    const first = (unmatched + paired + '结尾。').trimEnd()
    choose('大量围栏.md', '# 第1章 归来\n' + first + '\n# 第2章 暗潮\n乙。')
    await commitAuthor()
    expect(drafts()).toEqual([
      { n: 1, status: 'finalized', body: Buffer.from(first) },
      { n: 2, status: 'finalized', body: Buffer.from('乙。') },
    ])
  })

  it('EPUB 后页章标题前的跨页尾段接回上一章末尾，不倒置到第 1 章开头', async () => {
    choose('跨页尾段.epub', epub(
      '<body><h1>第1章 归来</h1><p>甲。</p></body>',
      '<body><p>乙。</p><h1>第2章 暗潮</h1><p>丙。</p></body>',
    ))
    const { inspectionId, preview } = await inspectAuthor()
    const tail = preview.choices!.find(choice => choice.page === 2 && choice.kind === 'front')!
    expect(tail).toMatchObject({ attachTo: 'previous', excerpt: '乙。\n\n' })
    const joined = await revise(inspectionId, [{ id: tail.id, action: 'keep' }])
    await commitAuthor(joined)
    expect(drafts()).toEqual([
      { n: 1, status: 'finalized', body: Buffer.from('甲。\n乙。') },
      { n: 2, status: 'finalized', body: Buffer.from('丙。') },
    ])
  })

  it('未闭合波浪线围栏不破坏后续闭合反引号围栏内的示例保护', async () => {
    const first = '甲。\n~~~\n旧事。\n\x60\x60\x60md\n# 第2章 示例\n示例正文。\n\x60\x60\x60'
    choose('混合围栏.md', '# 第1章 归来\n' + first + '\n# 第2章 暗潮\n乙。')
    await commitAuthor()
    expect(drafts()).toEqual([
      { n: 1, status: 'finalized', body: Buffer.from(first) },
      { n: 2, status: 'finalized', body: Buffer.from('乙。') },
    ])
  })

  it('EPUB 独立章名页和下页无标题正文可连成同一章', async () => {
    choose('分隔.epub', epub('<body><h1>第1章 初灯</h1></body>', '<body><p>　　甲。</p></body>'))
    const { inspectionId, preview } = await inspectAuthor()
    const page = preview.choices!.find(choice => choice.page === 2 && choice.kind === 'heading')
    const decisions = page?.actions.includes('keep') ? [{ id: page.id, action: 'keep' as const }] : []
    const joined = await revise(inspectionId, decisions)
    expect(joined.preview.chapters).toMatchObject([{ number: 1, title: '初灯' }])
    await commitAuthor(joined)
    expect(drafts()[0]).toMatchObject({ body: Buffer.from('　　甲。') })
  })

  it('跨页误分可改回正文，不用空标题创建重号章节', async () => {
    choose('过页.epub', epub('<body><h1>第1章 本章摘录</h1></body>', '<body><h1>第1章 初灯</h1><p>甲。</p></body>'))
    const { inspectionId, preview } = await inspectAuthor()
    const revised = await revise(inspectionId, [{ id: preview.choices![0].id, action: 'keep' }])
    expect(revised.preview.chapters).toMatchObject([{ number: 1, title: '初灯' }])
    await commitAuthor(revised)
    expect(drafts()[0]).toMatchObject({ body: Buffer.from('第1章 本章摘录\n甲。') })
  })

  it('无页首标题的目录允许指定后页为起点', async () => {
    choose('目录.epub', epub('<body><p><a href="#a">第1章 初灯</a></p><p><a href="#b">第2章 归港</a></p></body>',
      '<body><h1>第1章 初灯</h1><p>甲。</p></body>', '<body><h1>第2章 归港</h1><p>乙。</p></body>'))
    const { inspectionId, preview } = await inspectAuthor()
    const start = preview.choices!.find(c => c.page === 2 && c.kind === 'start')!
    expect(start).toBeDefined()
    await commitAuthor(await revise(inspectionId, [{ id: start.id, action: 'start' }]))
    expect(drafts()).toMatchObject([{ body: Buffer.from('甲。') }, { body: Buffer.from('乙。') }])
  })

  it.each([
    ['<head><title>第1章</title></head><body><!-- <h1>旧标题</h1> --><h1>暗潮</h1><p>正文。</p></body>', '暗潮'],
    ['<head><!-- <title>第0章</title> --><title>第1章</title></head><body><h1>实际章</h1><p>正文。</p></body>', '实际章'],
    ['<head><script src="a.js"/></head><body><style>h1{display:none}</style><script>const x = "<h1>假章</h1>"</script><h1>第1章<br/>风起</h1><p>正文。</p></body>', '风起'],
    ['<body><h1>第1章<br/>风起</h1><p>正文。</p></body>', '风起'],
  ])('EPUB 空注释和多行标题不混进正文（%s）', async (body, title) => {
    choose('原稿.epub', epub(body))
    const preview = await commitAuthor()
    expect(preview.chapters).toMatchObject([{ number: 1, title }])
    expect(drafts()).toMatchObject([{ body: Buffer.from('正文。') }])
  })

  it.each(['０.txt', 'Book-Chapter ０.txt'])('全角零章文件名遵循半角口径（%s）', async name => {
    choose(name, '旧案。')
    const { preview } = await inspectAuthor()
    expect(preview.choices![0].kind).toBe('zero')
    expect(preview.requiresDecision).toBe(true)
  })

  it('标准 Markdown 章间空行不加到第一章正文', async () => {
    choose('标准.md', '# 第1章 初见\n\n原文1。\n\n# 第2章 别离\n\n原文2。')
    await commitAuthor()
    expect(drafts()).toMatchObject([{ body: Buffer.from('原文1。') }, { body: Buffer.from('原文2。') }])
  })
})

describe('导出原稿导回当前作品判重与末章尾换行边界（#1673）', () => {
  it('书童导出多章 TXT（LF/CRLF、无大纲/含大纲）导回当前作品全章判重，追加新章可直接续导，改动末章仍报冲突', async () => {
    choose('首导.txt', '第1章 雨夜叩门声\n\n正文一。\n\n第2章 水下三下板\n\n正文二。\n\n第3章 兽腹下的三响\n\n正文三。')
    await commitAuthor()

    const exportedTxt = [
      '断碑录',
      '======',
      '',
      '第1章 雨夜叩门声',
      '',
      '正文一。',
      '',
      '第2章 水下三下板',
      '',
      '正文二。',
      '',
      '第3章 兽腹下的三响',
      '',
      '正文三。',
      '',
      '',
    ].join('\n')
    const exportedTxtWithOutline = [
      '断碑录',
      '======',
      '',
      '故事大纲',
      '',
      '第1章：纲要一',
      '梗概一。',
      '',
      '======',
      '',
      '第1章 雨夜叩门声',
      '',
      '正文一。',
      '',
      '第2章 水下三下板',
      '',
      '正文二。',
      '',
      '第3章 兽腹下的三响',
      '',
      '正文三。',
      '',
      '',
    ].join('\n')

    for (const [index, content] of [exportedTxt, exportedTxt.replace(/\n/g, '\r\n'), exportedTxtWithOutline].entries()) {
      choose(`断碑录-${index}.txt`, content)
      const initial = await inspectAuthor(`dup-${index}`)
      const front = initial.preview.choices!.find(choice => choice.kind === 'front')!
      expect(front).toBeDefined()
      const skipped = await revise(initial.inspectionId, [{ id: front.id, action: 'skip' }], `dup-${index}`)
      expect(skipped.preview).toMatchObject({
        classification: 'exact-duplicate',
        duplicateChapterNumbers: [1, 2, 3],
        conflictChapterNumbers: [],
        newChapterNumbers: [],
      })
      expect(skipped.preview.requiresDecision).toBeFalsy()
    }

    choose('断碑录-改末章.txt', exportedTxt.replace('正文三。', '正文三（已改）。'))
    const edited = await inspectAuthor('edited-last')
    const editedFront = edited.preview.choices!.find(choice => choice.kind === 'front')!
    const editedPreview = await revise(edited.inspectionId, [{ id: editedFront.id, action: 'skip' }], 'edited-last')
    expect(editedPreview.preview).toMatchObject({
      classification: 'conflict',
      duplicateChapterNumbers: [1, 2],
      conflictChapterNumbers: [3],
    })
    expect((await editedPreview.prepare()).success).toBe(false)

    choose('断碑录-续写.txt', `${exportedTxt}第4章 归航\n\n正文四。\n\n`)
    const extended = await inspectAuthor('append-fourth')
    const extendedFront = extended.preview.choices!.find(choice => choice.kind === 'front')!
    const ready = await revise(extended.inspectionId, [{ id: extendedFront.id, action: 'skip' }], 'append-fourth')
    expect(ready.preview).toMatchObject({
      classification: 'ready',
      duplicateChapterNumbers: [1, 2, 3],
      newChapterNumbers: [4],
      conflictChapterNumbers: [],
    })
    await commitAuthor(ready, 'append-fourth')
    expect(drafts()).toEqual([
      { n: 1, status: 'finalized', body: Buffer.from('正文一。') },
      { n: 2, status: 'finalized', body: Buffer.from('正文二。') },
      { n: 3, status: 'finalized', body: Buffer.from('正文三。') },
      { n: 4, status: 'finalized', body: Buffer.from('正文四。') },
    ])
  })

  it.each([
    ['单章常规标题', '雨夜叩门声', '断碑录\n======\n\n第1章 雨夜叩门声\n\n正文一。\n\n'],
    ['单章 CRLF', '雨夜叩门声', '断碑录\r\n======\r\n\r\n第1章 雨夜叩门声\r\n\r\n正文一。\r\n\r\n'],
    ['单章问号弱标题', '谁在那里？', '断碑录\n======\n\n第1章 谁在那里？\n\n正文一。\n\n'],
  ] as const)('书童单章导出 TXT（%s）导回当前作品正确判重且改动后仍判冲突', async (label, title, exported) => {
    choose(`原章-${label}.txt`, `第1章 ${title}\n\n正文一。`)
    await commitAuthor()

    choose(`导出-${label}.txt`, exported)
    const initial = await inspectAuthor(`single-${label}`)
    const front = initial.preview.choices!.find(choice => choice.kind === 'front')!
    const checked = await revise(initial.inspectionId, [{ id: front.id, action: 'skip' }], `single-${label}`)
    expect(checked.preview).toMatchObject({
      classification: 'exact-duplicate',
      duplicateChapterNumbers: [1],
      conflictChapterNumbers: [],
    })

    choose(`改动-${label}.txt`, exported.replace('正文一。', '正文一改。'))
    const changed = await inspectAuthor(`single-changed-${label}`)
    const changedFront = changed.preview.choices!.find(choice => choice.kind === 'front')!
    const conflict = await revise(changed.inspectionId, [{ id: changedFront.id, action: 'skip' }], `single-changed-${label}`)
    expect(conflict.preview).toMatchObject({
      classification: 'conflict',
      conflictChapterNumbers: [1],
    })
  })

  it('非书童导出的普通多章 TXT 保持历史末章尾换行守恒，按 v1.6.1 存库后原样重导零冲突', async () => {
    const legacyMultiChapter = '第1章 初见\r\n\r\n原文1。\r\n\r\n第2章 别离\r\n\r\n原文2。\r\n\r\n'
    choose('历史母稿-两章.txt', legacyMultiChapter)
    await commitAuthor()
    expect(drafts()).toEqual([
      { n: 1, status: 'finalized', body: Buffer.from('原文1。') },
      { n: 2, status: 'finalized', body: Buffer.from('原文2。\r\n\r\n') },
    ])

    choose('历史母稿-重导.txt', legacyMultiChapter)
    const reimported = await inspectAuthor('legacy-reimport-dup')
    expect(reimported.preview).toMatchObject({
      classification: 'exact-duplicate',
      duplicateChapterNumbers: [1, 2],
      conflictChapterNumbers: [],
      newChapterNumbers: [],
    })
  })

  it('书童导出 TXT 首次导入两章后在同份导出文件末尾追加第三章可直接续导', async () => {
    const exportedTwo = '断碑录\n======\n\n第1章 初见\n\n原文1。\n\n第2章 别离\n\n原文2。\n\n'
    choose('断碑录-两章.txt', exportedTwo)
    const first = await inspectAuthor('export-two-first')
    const firstFront = first.preview.choices!.find(choice => choice.kind === 'front')!
    await commitAuthor(await revise(first.inspectionId, [{ id: firstFront.id, action: 'skip' }], 'export-two-first'), 'export-two-first')
    expect(drafts()).toEqual([
      { n: 1, status: 'finalized', body: Buffer.from('原文1。') },
      { n: 2, status: 'finalized', body: Buffer.from('原文2。') },
    ])

    choose('断碑录-三章.txt', `${exportedTwo}第3章 归来\n\n原文3。\n\n`)
    const next = await inspectAuthor('export-three-next')
    const nextFront = next.preview.choices!.find(choice => choice.kind === 'front')!
    const ready = await revise(next.inspectionId, [{ id: nextFront.id, action: 'skip' }], 'export-three-next')
    expect(ready.preview).toMatchObject({
      classification: 'ready',
      duplicateChapterNumbers: [1, 2],
      newChapterNumbers: [3],
      conflictChapterNumbers: [],
    })
    await commitAuthor(ready, 'export-three-next')
    expect(drafts()).toEqual([
      { n: 1, status: 'finalized', body: Buffer.from('原文1。') },
      { n: 2, status: 'finalized', body: Buffer.from('原文2。') },
      { n: 3, status: 'finalized', body: Buffer.from('原文3。') },
    ])
  })

  it('分章 Markdown 与合并 Markdown 导回当前作品全章判重，保留分隔线仍维持原样冲突检测', async () => {
    choose('初导.md', '# 第1章 初见\n\n原文1。\n\n# 第2章 别离\n\n原文2。')
    await commitAuthor()

    choose('chapter_1.md', '# 第1章 初见\n\n原文1。')
    choose('chapter_2.md', '# 第2章 别离\n\n原文2。')
    mocks.showOpenDialog.mockResolvedValue({
      canceled: false,
      filePaths: [path.join(parent, 'chapter_1.md'), path.join(parent, 'chapter_2.md')],
    })
    const split = await inspectAuthor('split-md-dup')
    expect(split.preview).toMatchObject({
      classification: 'exact-duplicate',
      duplicateChapterNumbers: [1, 2],
      conflictChapterNumbers: [],
    })

    const mergedMd = '# 夜灯集\n\n> 悬疑 · 全龄\n\n---\n\n# 第1章 初见\n\n原文1。\n\n---\n\n# 第2章 别离\n\n原文2。\n\n---\n\n'
    choose('夜灯集.md', mergedMd)
    const merged = await inspectAuthor('merged-md-dup')
    const skipAll: AuthorImportDecision[] = merged.preview.choices!.flatMap(choice => {
      if (choice.kind === 'front' || choice.kind === 'separator') return [{ id: choice.id, action: 'skip' as const }]
      return []
    })
    const skipped = await revise(merged.inspectionId, skipAll, 'merged-md-dup')
    expect(skipped.preview).toMatchObject({
      classification: 'exact-duplicate',
      duplicateChapterNumbers: [1, 2],
      conflictChapterNumbers: [],
    })

    const keepSeparators = merged.preview.choices!.flatMap<AuthorImportDecision>(choice => {
      if (choice.kind === 'front') return [{ id: choice.id, action: 'skip' }]
      if (choice.kind === 'separator') return [{ id: choice.id, action: 'keep' }]
      return []
    })
    const kept = await revise(merged.inspectionId, keepSeparators, 'merged-md-keep')
    expect(kept.preview).toMatchObject({
      classification: 'conflict',
      conflictChapterNumbers: [1, 2],
    })
    expect(importInspectionStore.peek(merged.inspectionId, sender.id).chapters.map(ch => ch.content)).toEqual([
      '原文1。\n\n---\n\n',
      '原文2。\n\n---\n\n',
    ])
  })

  it('书童导出 TXT 末章弱标题自动保留与手动往返切回字节一致，多卷书童导出跨文件同样无损判重', async () => {
    const ch2WithWeak = '她低声问了一句。\n第3章 真的在这里吗？\n水底浑浊不堪。'
    choose('两卷首导.txt', `第1章 初见\n\n原文1。\n\n第2章 暗潮\n\n${ch2WithWeak}\n\n第3章 归来\n\n原文3。\n\n第4章 黎明\n\n原文4。`)
    await commitAuthor()

    const exportedWithWeakLast = [
      '断碑录',
      '======',
      '',
      '第1章 初见',
      '',
      '原文1。',
      '',
      '第2章 暗潮',
      '',
      ch2WithWeak,
      '',
      '',
    ].join('\n')
    choose('弱标题末章.txt', exportedWithWeakLast)
    const weakInitial = await inspectAuthor('weak-last-dup')
    const weakFront = weakInitial.preview.choices!.find(choice => choice.kind === 'front')!
    const weakHeading = weakInitial.preview.choices!.find(choice => choice.kind === 'heading' && choice.number === 3)!
    const autoKeep = await revise(weakInitial.inspectionId, [{ id: weakFront.id, action: 'skip' }], 'weak-last-dup')
    const autoContents = importInspectionStore.peek(weakInitial.inspectionId, sender.id).chapters.map(ch => ch.content)
    expect(autoKeep.preview).toMatchObject({
      classification: 'exact-duplicate',
      duplicateChapterNumbers: [1, 2],
      conflictChapterNumbers: [],
    })

    await revise(weakInitial.inspectionId, [{ id: weakFront.id, action: 'skip' }, { id: weakHeading.id, action: 'split' }], 'weak-last-dup')
    const toggledBackKeep = await revise(
      weakInitial.inspectionId,
      [{ id: weakFront.id, action: 'skip' }, { id: weakHeading.id, action: 'keep' }],
      'weak-last-dup',
    )
    expect(importInspectionStore.peek(weakInitial.inspectionId, sender.id).chapters.map(ch => ch.content)).toEqual(autoContents)
    expect(toggledBackKeep.preview).toMatchObject({
      classification: 'exact-duplicate',
      duplicateChapterNumbers: [1, 2],
      conflictChapterNumbers: [],
    })

    choose('01-上卷.txt', `断碑录\n======\n\n第1章 初见\n\n原文1。\n\n第2章 暗潮\n\n${ch2WithWeak}\n\n`)
    choose('02-下卷.txt', '断碑录\n======\n\n第3章 归来\n\n原文3。\n\n第4章 黎明\n\n原文4。\n\n')
    mocks.showOpenDialog.mockResolvedValue({
      canceled: false,
      filePaths: [path.join(parent, '01-上卷.txt'), path.join(parent, '02-下卷.txt')],
    })
    const multiVolume = await inspectAuthor('multi-volume-dup')
    const multiFronts = multiVolume.preview.choices!.filter(choice => choice.kind === 'front')
    const multiChecked = await revise(
      multiVolume.inspectionId,
      multiFronts.map(choice => ({ id: choice.id, action: 'skip' as const })),
      'multi-volume-dup',
    )
    expect(multiChecked.preview).toMatchObject({
      classification: 'exact-duplicate',
      duplicateChapterNumbers: [1, 2, 3, 4],
      conflictChapterNumbers: [],
    })
  })

  it.each([
    [
      '多章末章',
      '第1章 初见\n\n原文1。\n\n第2章 暗潮\n\n正文二。\n\n第3章 戏中戏\n\n戏中正文。',
      '断碑录\n======\n\n第1章 初见\n\n原文1。\n\n第2章 暗潮\n\n正文二。\n\n第3章 戏中戏\n\n戏中正文。\n\n',
      [1, 2],
      3,
    ],
    [
      '单章',
      '第1章 暗潮\n\n正文一。\n\n第2章 戏中戏\n\n戏中正文。',
      '断碑录\n======\n\n第1章 暗潮\n\n正文一。\n\n第2章 戏中戏\n\n戏中正文。\n\n',
      [1],
      2,
    ],
  ] as const)('书童导出 TXT %s含强疑似标题手动改回正文后仍裁去导出尾换行并判重', async (label, initialSource, exportedSource, expectedNumbers, keptNumber) => {
    choose(`原稿-${label}.txt`, initialSource)
    const seed = await inspectAuthor(`seed-strong-${label}`)
    const seedKeep = seed.preview.choices!.find(choice => choice.kind === 'heading' && choice.number === keptNumber)!
    await commitAuthor(await revise(seed.inspectionId, [{ id: seedKeep.id, action: 'keep' }], `seed-strong-${label}`), `seed-strong-${label}`)

    choose(`导出-${label}.txt`, exportedSource)
    const reimport = await inspectAuthor(`reimport-strong-${label}`)
    const front = reimport.preview.choices!.find(choice => choice.kind === 'front')!
    const strongHeading = reimport.preview.choices!.find(choice => choice.kind === 'heading' && choice.number === keptNumber)!
    const checked = await revise(
      reimport.inspectionId,
      [{ id: front.id, action: 'skip' }, { id: strongHeading.id, action: 'keep' }],
      `reimport-strong-${label}`,
    )
    expect(checked.preview).toMatchObject({
      classification: 'exact-duplicate',
      duplicateChapterNumbers: [...expectedNumbers],
      conflictChapterNumbers: [],
    })
  })

  it('书童导出 TXT 末章中间段跳过分隔线后接无分隔线并入段时仍正常裁去导出尾换行', () => {
    const source = '断碑录\n======\n\n第1章 初见\n\n正文一。\n\n---\n\n第2章 真的？\n尾段。\n\n'
    const sections = manuscriptSections([{ sourceIndex: 0, title: '断碑录', content: source }])
    const front = sections.find(section => section.choice.kind === 'front')!
    const separator = sections.find(section => section.separator)?.separator
    expect(separator).toBeDefined()
    const composed = composeManuscript(sections, [
      { id: front.choice.id, action: 'skip' },
      { id: separator!.id, action: 'skip' },
    ])
    expect(composed.chapters.map(ch => ch.content)).toEqual(['正文一。\n\n第2章 真的？\n尾段。'])
  })

  it('无大纲书童横幅仅在章标题后紧跟空行时生效，普通等号下划线草稿不误拆前文且保留原末尾空白', async () => {
    const embeddedWeak = '前记\n====\n\n第1章 真的写完了吗？\n她合上笔记本。'
    choose('叙事草稿.txt', embeddedWeak)
    const embeddedPreview = await inspectAuthor('non-export-weak')
    expect(embeddedPreview.preview.choices?.some(choice => choice.kind === 'front')).toBe(false)
    expect(embeddedPreview.preview.requiresDecision).toBeFalsy()
    await commitAuthor(embeddedPreview, 'non-export-weak')
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from(embeddedWeak) }])
  })

  it.each([
    ['草稿.txt', true, '　　雾。\r\n\r\n　　归来。  \r\n\r\n'],
    ['第1章 归来.txt', false, '第一卷\r\n======\r\n\r\n第1章 归来\r\n　　雾。\r\n\r\n　　归来。  \r\n\r\n'],
  ] as const)('等号下划线后章标题无空行的单章草稿（%s）保持末尾 CRLF 与原稿守恒', async (name, expectsFront, expectedBody) => {
    const source = '第一卷\r\n======\r\n\r\n第1章 归来\r\n　　雾。\r\n\r\n　　归来。  \r\n\r\n'
    choose(name, source)
    const initial = await inspectAuthor(`tight-heading-${name}`)
    const front = initial.preview.choices?.find(choice => choice.kind === 'front')
    expect(Boolean(front)).toBe(expectsFront)
    const checked = front
      ? await revise(initial.inspectionId, [{ id: front.id, action: 'skip' }], `tight-heading-${name}`)
      : initial
    await commitAuthor(checked, `tight-heading-${name}`)
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from(expectedBody) }])
  })

  it('大纲偏移扫描无标题回退整页扫描时重置书童导出标记，不误裁单章末尾换行', () => {
    const fallbackTxt = '断碑录\n======\n\n故事大纲\n\n第1章 梗概\n大纲内容。\n\n======\n\n第1章 ，测试\n\n正文。\n\n'
    const sections = manuscriptSections([{ sourceIndex: 0, title: '断碑录', content: fallbackTxt }])
    const front = sections.find(section => section.choice.kind === 'front')
    expect(front).toBeDefined()
    const composed = composeManuscript(sections, [{ id: front!.choice.id, action: 'skip' }])
    expect(composed.chapters).toHaveLength(1)
    expect(composed.chapters[0]?.content.endsWith('\n\n')).toBe(true)
  })

  it('非书童导出的普通多章稿无论自动保留或手动将末尾疑似标题改回正文均守恒保留尾部换行', async () => {
    const source = '第1章 初见\n\n正文一。\n\n第2章 别离\n\n正文二。\n\n第3章 真的？\n尾段。\n'
    choose('多章疑句.txt', source)
    const initial = await inspectAuthor('explicit-vs-auto-keep')
    expect(importInspectionStore.peek(initial.inspectionId, sender.id).chapters.map(ch => ch.content)).toEqual([
      '正文一。',
      '正文二。\n\n第3章 真的？\n尾段。\n',
    ])

    const weakHeading = initial.preview.choices!.find(choice => choice.kind === 'heading' && choice.number === 3)!
    const manualKeep = await revise(initial.inspectionId, [{ id: weakHeading.id, action: 'keep' }], 'explicit-vs-auto-keep')
    expect(importInspectionStore.peek(initial.inspectionId, sender.id).chapters.map(ch => ch.content)).toEqual([
      '正文一。',
      '正文二。\n\n第3章 真的？\n尾段。\n',
    ])
    await commitAuthor(manualKeep, 'explicit-vs-auto-keep')
    expect(drafts()).toEqual([
      { n: 1, status: 'finalized', body: Buffer.from('正文一。') },
      { n: 2, status: 'finalized', body: Buffer.from('正文二。\n\n第3章 真的？\n尾段。\n') },
    ])
  })

  it('单章页含非分章跳过、转存或正文起点前置跳过条目时仍保持单章末尾换行守恒', async () => {
    const body = '　　归来。  \r\n\r\n'
    const withFrontMaterial = `序言说明\r\n\r\n# 第1章 正文\r\n\r\n${body}`
    choose('单章转存.md', withFrontMaterial)
    const materialInitial = await inspectAuthor('single-material-keep-tail')
    const materialFront = materialInitial.preview.choices!.find(choice => choice.kind === 'front')!
    await revise(materialInitial.inspectionId, [{ id: materialFront.id, action: 'material' }], 'single-material-keep-tail')
    expect(importInspectionStore.peek(materialInitial.inspectionId, sender.id).chapters.map(ch => ch.content)).toEqual([body])

    const withOutlineAndStart = `# 书名\r\n\r\n# 第1章 梗概\r\n大纲。\r\n\r\n# 第1章 正文\r\n\r\n${body}`
    choose('单章大纲.md', withOutlineAndStart)
    const initial = await inspectAuthor('single-start-keep-tail')
    const front = initial.preview.choices!.find(choice => choice.kind === 'front')!
    const start = initial.preview.choices!.find(choice => choice.kind === 'start' && choice.excerpt.includes('归来。'))!
    const selected = await revise(
      initial.inspectionId,
      [{ id: front.id, action: 'skip' }, { id: start.id, action: 'start' }],
      'single-start-keep-tail',
    )
    expect(importInspectionStore.peek(initial.inspectionId, sender.id).chapters.map(ch => ch.content)).toEqual([body])
    await commitAuthor(selected, 'single-start-keep-tail')
    expect(drafts()).toEqual([{ n: 1, status: 'finalized', body: Buffer.from(body) }])
  })
})
