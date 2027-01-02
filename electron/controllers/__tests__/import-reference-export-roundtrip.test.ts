import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DatabaseChannels, ImportChannels } from '../../../src/shared/ipc-channels'
import { countDraftUnits } from '../../../src/shared/draft-units'
import { receivedIpcResult } from '../../../src/i18n/app-errors'
import { openCanonicalProjectFixture } from '../../../test/helpers/canonical-project-fixture'
import { nodeTestSecureFileSystem } from '../../../test/helpers/node-test-secure-file-system'
import { closeProjectDatabase, getProjectDb } from '../../database'
import { ProjectCoreRepository } from '../../repositories/project-core-repository'
import { storedZip } from '../../services/__tests__/epub-test-fixture'
import { prepareGlobalDataFixture } from '../../services/__tests__/global-data-fixture'
import { ExternalFileGrantService } from '../../services/external-file-grant-service'
import { importInspectionStore } from '../../services/import-inspection-store'
import { composeManuscript, manuscriptSections, parseReferenceChapters, splitReferenceText } from '../../services/manuscript-sections'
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

const sender = { id: 73, once: vi.fn() }
const secret = Buffer.alloc(32, 44)
let globalRoot = ''
let parent = ''
let projectRoot = ''
let session: { projectId: string; leaseId: string; projectPath: string }

async function invoke<K extends keyof Channels>(name: K, ...args: Channels[K]['args']): Promise<Channels[K]['return']> {
  const handler = mocks.handlers.get(name)
  if (!handler) throw new Error(name)
  const result = await handler({ sender }, ...args, ...(name.startsWith('db:') ? [session] : []))
  return receivedIpcResult(result) as Channels[K]['return']
}

function choose(name: string, source: string | Buffer): string {
  const file = path.join(parent, name)
  fs.writeFileSync(file, Buffer.from(source))
  mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
  return file
}

function reopen() {
  closeProjectDatabase()
  const project = projectAccess.probeExistingProject(projectRoot)
  if (project.kind !== 'manifest') throw new Error(project.kind)
  const lease = projectAccess.beginSession(project)
  session = { projectId: lease.projectId, leaseId: lease.leaseId, projectPath: lease.rootPath }
  openCanonicalProjectFixture(projectRoot, secret)
}

function persistedReferenceChapters(runId: string) {
  const rows = getProjectDb()!.prepare(`
    SELECT chapter_number AS number, source_chapter_number AS src, title, content_snapshot AS content
    FROM import_run_chapters
    WHERE run_id = ?
    ORDER BY chapter_number
  `).all(runId) as Array<{ number: number; src: number; title: string; content: string }>
  return rows.map(row => ({ ...row, wordCount: countDraftUnits(row.content) }))
}

async function selectReference(runId: string, options: { styleOnly?: boolean } = {}) {
  return invoke('dialog:select-novel-files', {
    purpose: 'reference',
    runId,
    locale: 'zh-CN',
    expectedProjectPath: projectRoot,
    ...(options.styleOnly
      ? { styleOnly: true, referenceIsolated: false, skipKnowledge: true, skipGlobal: true, skipBlueprints: true, skipStyle: false }
      : { referenceIsolated: true, skipKnowledge: false, skipGlobal: false, skipBlueprints: false, skipStyle: false }),
  }, session)
}

function buildStandardEpub(files: Record<string, string>, spineOrder: string[], guide = ''): Buffer {
  const manifest = spineOrder
    .map((href, index) => `<item id="${path.posix.parse(href).name || `p${index}`}" href="${href}" media-type="application/xhtml+xml"/>`)
    .join('')
  const spine = spineOrder
    .map((href, index) => `<itemref idref="${path.posix.parse(href).name || `p${index}`}"/>`)
    .join('')
  return storedZip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/content.opf"/></rootfiles></container>',
    'OPS/content.opf': `<package version="2.0"><manifest>${manifest}</manifest><spine>${spine}</spine>${guide}</package>`,
    ...Object.fromEntries(Object.entries(files).map(([href, html]) => [`OPS/${href}`, html])),
  })
}

beforeAll(async () => {
  const cache = path.resolve('.runtime/.cache')
  fs.mkdirSync(cache, { recursive: true })
  globalRoot = fs.mkdtempSync(path.join(cache, 'ref-roundtrip-'))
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
  projectRoot = projectAccess.createProject(parent, 'refbook').rootPath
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
  fs.rmSync(parent, { recursive: true, force: true })
})

describe('拆解参考书无损导入书童自身导出 TXT', () => {
  const exportedTxt = [
    '断碑录',
    '======',
    '',
    '第1章 雨夜叩门声',
    '',
    '雨点砸在青石瓦片上，门外传来三声急促的叩门。',
    '',
    '第2章 水下三下板',
    '',
    '水底浑浊不堪，锈蚀的铜环在暗流里发出闷响。',
    '',
    '第3章 兽腹下的三响',
    '',
    '火折子亮起，照出青铜兽腹上深浅不一的刻痕。',
    '',
  ].join('\n')

  it.each([
    ['拆解参考书', { styleOnly: false }],
    ['只学文风', { styleOnly: true }],
  ] as const)('%s 导入书童导出 TXT 不产生 0 字伪章且不把书名与分隔线拼进首章正文', async (label, options) => {
    choose(`断碑录-${label}.txt`, exportedTxt)
    const result = await selectReference(`txt-${label}`, options)
    expect(result?.success).toBe(true)
    expect(result?.preparation?.inspection?.chapterCount).toBe(3)
    expect(result?.preparation?.inspection?.preview).toEqual([
      { number: 1, title: '雨夜叩门声', wordCount: countDraftUnits('雨点砸在青石瓦片上，门外传来三声急促的叩门。'), targetStatus: 'new' },
      { number: 2, title: '水下三下板', wordCount: countDraftUnits('水底浑浊不堪，锈蚀的铜环在暗流里发出闷响。'), targetStatus: 'new' },
      { number: 3, title: '兽腹下的三响', wordCount: countDraftUnits('火折子亮起，照出青铜兽腹上深浅不一的刻痕。'), targetStatus: 'new' },
    ])
    reopen()
    expect(persistedReferenceChapters(`txt-${label}`)).toEqual([
      { number: 1, src: 1, title: '雨夜叩门声', wordCount: countDraftUnits('雨点砸在青石瓦片上，门外传来三声急促的叩门。'), content: '雨点砸在青石瓦片上，门外传来三声急促的叩门。' },
      { number: 2, src: 2, title: '水下三下板', wordCount: countDraftUnits('水底浑浊不堪，锈蚀的铜环在暗流里发出闷响。'), content: '水底浑浊不堪，锈蚀的铜环在暗流里发出闷响。' },
      { number: 3, src: 3, title: '兽腹下的三响', wordCount: countDraftUnits('火折子亮起，照出青铜兽腹上深浅不一的刻痕。'), content: '火折子亮起，照出青铜兽腹上深浅不一的刻痕。' },
    ])
  })

  it('独立样章提取导入书童导出 TXT 时不把书名和分隔线混进首章样文', async () => {
    choose('断碑录-样章.txt', exportedTxt)
    const sample = await invoke('dialog:select-style-sample-file', projectRoot, session)
    expect(sample?.success).toBe(true)
    expect(sample?.chapterCount).toBe(3)
    expect(sample?.chapterTitles).toEqual(['雨夜叩门声', '水下三下板', '兽腹下的三响'])
    expect(sample?.sampleTexts?.[0]).toBe('雨夜叩门声\n雨点砸在青石瓦片上，门外传来三声急促的叩门。')
  })

  it('书名本身带章号的书童导出 TXT 也不会把 ====== 拆成 0 字伪章', async () => {
    const trickyTxt = '\ufeff第1章 失踪\r\n============\r\n\r\n第1章 序幕\r\n\r\n正文一。\r\n\r\n第2章 暗潮\r\n\r\n正文二。\r\n'
    choose('第1章 失踪.txt', trickyTxt)
    const result = await selectReference('txt-chapter-named-book')
    expect(result?.success).toBe(true)
    expect(persistedReferenceChapters('txt-chapter-named-book')).toEqual([
      { number: 1, src: 1, title: '序幕', wordCount: countDraftUnits('正文一。'), content: '正文一。' },
      { number: 2, src: 2, title: '暗潮', wordCount: countDraftUnits('正文二。'), content: '正文二。' },
    ])
  })

  it('不误伤普通第三方 TXT 的开篇正文、真实短章与章内分隔线', async () => {
    const thirdPartyWithOpening = '十年前的那个雨夜，旧书楼烧成了灰烬。\n\n第1章 归来\n\n好。\n\n第2章 暗潮\n\n潮水漫过石阶。'
    choose('第三方开篇.txt', thirdPartyWithOpening)
    const firstResult = await selectReference('txt-third-party-opening')
    expect(firstResult?.success).toBe(true)
    expect(persistedReferenceChapters('txt-third-party-opening')).toEqual([
      {
        number: 1,
        src: 1,
        title: '归来',
        wordCount: countDraftUnits('十年前的那个雨夜，旧书楼烧成了灰烬。\n\n\n好。'),
        content: '十年前的那个雨夜，旧书楼烧成了灰烬。\n\n\n好。',
      },
      { number: 2, src: 2, title: '暗潮', wordCount: countDraftUnits('潮水漫过石阶。'), content: '潮水漫过石阶。' },
    ])

    const thirdPartyHeadingEquals = '第1章 归来\n======\n第一章真实正文。\n第2章 暗潮\n第二章真实正文。'
    choose('第三方等号.txt', thirdPartyHeadingEquals)
    const secondResult = await selectReference('txt-third-party-equals')
    expect(secondResult?.success).toBe(true)
    expect(persistedReferenceChapters('txt-third-party-equals').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '归来', content: '======\n第一章真实正文。' },
      { src: 2, title: '暗潮', content: '第二章真实正文。' },
    ])

    const setextWithPrologueLine = '第1章 归来\n======\n\n序言：这是第一章的第一句话。\n正文继续。\n\n第2章 暗潮\n======\n\n第二章正文。'
    choose('第三方Setext序言句.txt', setextWithPrologueLine)
    const thirdResult = await selectReference('txt-setext-prologue-line')
    expect(thirdResult?.success).toBe(true)
    expect(persistedReferenceChapters('txt-setext-prologue-line').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '归来', content: '======\n\n序言：这是第一章的第一句话。\n正文继续。' },
      { src: 2, title: '暗潮', content: '======\n\n第二章正文。' },
    ])
  })

  it('保留不带空格且以问号或感叹号结尾的中文 TXT 章标题，同时拦截正文内散落问句与句号正文句', async () => {
    const unspacedSpacedOutTxt = [
      '第1章 开头', '', '雨夜里有人敲门。', '',
      '第2章谁在那里？', '', '门外没有任何回应，只有风声。', '',
      '第3章快跑！', '', '他转身冲进了小巷。',
    ].join('\n')
    choose('无空格问叹号空行.txt', unspacedSpacedOutTxt)
    expect((await selectReference('txt-unspaced-q-exclam-blank'))?.success).toBe(true)
    expect(persistedReferenceChapters('txt-unspaced-q-exclam-blank').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '开头', content: '雨夜里有人敲门。' },
      { src: 2, title: '谁在那里？', content: '门外没有任何回应，只有风声。' },
      { src: 3, title: '快跑！', content: '他转身冲进了小巷。' },
    ])

    const unspacedTightTxt = '第1章 开头\n雨夜里有人敲门。\n第2章谁在那里？\n门外没有任何回应。'
    choose('无空格问号紧凑.txt', unspacedTightTxt)
    expect((await selectReference('txt-unspaced-q-tight'))?.success).toBe(true)
    expect(persistedReferenceChapters('txt-unspaced-q-tight').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '开头', content: '雨夜里有人敲门。' },
      { src: 2, title: '谁在那里？', content: '门外没有任何回应。' },
    ])

    const inlineQuestionBeforeRealCh2 = [
      '第1章 开头', '', '他合上笔记本，皱眉喃喃自语。', '第2章 到底在哪里？', '她低头翻看目录，什么也没找到。', '',
      '第2章 真相', '', '真相就藏在旧书楼里。',
    ].join('\n')
    choose('正文散落问句有后章.txt', inlineQuestionBeforeRealCh2)
    expect((await selectReference('txt-inline-question-with-ch2'))?.success).toBe(true)
    expect(persistedReferenceChapters('txt-inline-question-with-ch2').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '开头', content: '他合上笔记本，皱眉喃喃自语。\n第2章 到底在哪里？\n她低头翻看目录，什么也没找到。' },
      { src: 2, title: '真相', content: '真相就藏在旧书楼里。' },
    ])

    const inlineQuestionSingleChapter = [
      '第1章 开头', '', '他合上笔记本，皱眉喃喃自语。', '第2章 到底在哪里？', '她低头翻看目录，什么也没找到。',
    ].join('\n')
    choose('正文散落问句单章.txt', inlineQuestionSingleChapter)
    expect((await selectReference('txt-inline-question-single'))?.success).toBe(true)
    expect(persistedReferenceChapters('txt-inline-question-single').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '开头', content: '他合上笔记本，皱眉喃喃自语。\n第2章 到底在哪里？\n她低头翻看目录，什么也没找到。' },
    ])

    const periodProseNotSplit = [
      '第1章 开头', '', '正文一。', '第2章还没写完。', '',
      '第2章 真相', '', '正文二。',
    ].join('\n')
    choose('无空格句号正文.txt', periodProseNotSplit)
    expect((await selectReference('txt-unspaced-period-prose'))?.success).toBe(true)
    expect(persistedReferenceChapters('txt-unspaced-period-prose').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '开头', content: '正文一。\n第2章还没写完。' },
      { src: 2, title: '真相', content: '正文二。' },
    ])
  })

  it('标题后留空行、标题前无空行排版正常拆分问号结尾末章，同时继续拦截无空行正文问句', () => {
    const blankAfterOnlyQuestion = 'Chapter 1 Start\n\nBody one.\nChapter 2 Where?\n\nBody two.'
    expect(splitReferenceText(blankAfterOnlyQuestion, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: 'Start', content: 'Body one.' },
      { number: 2, title: 'Where?', content: 'Body two.' },
    ])

    const inlineDialogueQuestion = '第1章 开头\n\n他低声问了一句。\n第 2 章在哪？\n他问。'
    expect(splitReferenceText(inlineDialogueQuestion, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '开头', content: '他低声问了一句。\n第 2 章在哪？\n他问。' },
    ])

    const trailingDialogueInSpacedDoc = '第1章 开头\n\n正文一。\n\n第2章 暗潮\n\n他低声问了一句。\n第 3 章在哪？\n\n无人回应。'
    expect(splitReferenceText(trailingDialogueInSpacedDoc, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '开头', content: '正文一。' },
      { number: 2, title: '暗潮', content: '他低声问了一句。\n第 3 章在哪？\n\n无人回应。' },
    ])

    const partialExportNumberedBookTxt = '第1章 书名\n============\n\n第5章 五\n\n正文。'
    expect(splitReferenceText(partialExportNumberedBookTxt, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 5, title: '五', content: '正文。' },
    ])

    const realCh1WithBannerSizedEqualsAndBody = '第1章 书名\n============\n\n第一章真实正文。\n\n第5章 五\n\n正文。'
    expect(splitReferenceText(realCh1WithBannerSizedEqualsAndBody, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '书名', content: '============\n\n第一章真实正文。' },
      { number: 5, title: '五', content: '正文。' },
    ])

    const mixedMdWithPlainWeakChapter = '# Chapter 1 Start\n\nBody.\n\nChapter 2 Where?\n\nBody.\n\n# Chapter 3 End\n\nBody.'
    expect(splitReferenceText(mixedMdWithPlainWeakChapter, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: 'Start', content: 'Body.' },
      { number: 2, title: 'Where?', content: 'Body.' },
      { number: 3, title: 'End', content: 'Body.' },
    ])

    const mixedMdWithTrailingPlainWeakChapter = '# Chapter 1 Start\n\nBody.\n\nChapter 2 Where?\n\nBody.'
    expect(splitReferenceText(mixedMdWithTrailingPlainWeakChapter, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: 'Start', content: 'Body.' },
      { number: 2, title: 'Where?', content: 'Body.' },
    ])

    const mixedSpacingTerminalQuestion = 'Chapter 1 Start\n\nBody one.\n\nChapter 2 Middle\n\nBody two.\nChapter 3 Why?\n\nBody three.'
    expect(splitReferenceText(mixedSpacingTerminalQuestion, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: 'Start', content: 'Body one.' },
      { number: 2, title: 'Middle', content: 'Body two.' },
      { number: 3, title: 'Why?', content: 'Body three.' },
    ])

    const mixedSpacingZhTerminalQuestion = '第1章 开头\n\n正文一。\n\n第2章 暗潮\n\n正文二。\n第3章 谁在那里？\n\n正文三。'
    expect(splitReferenceText(mixedSpacingZhTerminalQuestion, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '开头', content: '正文一。' },
      { number: 2, title: '暗潮', content: '正文二。' },
      { number: 3, title: '谁在那里？', content: '正文三。' },
    ])

    const mixedSpacingNoBlankAfterNotSplit = 'Chapter 1 Start\n\nBody one.\n\nChapter 2 Middle\n\nBody two.\nChapter 3 Why?\nHe asked.'
    expect(splitReferenceText(mixedSpacingNoBlankAfterNotSplit, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: 'Start', content: 'Body one.' },
      { number: 2, title: 'Middle', content: 'Body two.\nChapter 3 Why?\nHe asked.' },
    ])

    const mixedSpacingNonSequentialNotSplit = 'Chapter 1 Start\n\nBody one.\n\nChapter 2 Middle\n\nBody two.\nChapter 5 Why?\n\nShe wondered.'
    expect(splitReferenceText(mixedSpacingNonSequentialNotSplit, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: 'Start', content: 'Body one.' },
      { number: 2, title: 'Middle', content: 'Body two.\nChapter 5 Why?\n\nShe wondered.' },
    ])

    const mdInlineAndJumpQuestionsNotSplit = [
      '# Chapter 1 Start', '', 'Body.', 'Chapter 2 Where?', 'He asked.', '',
      'Chapter 5 Why?', '', 'She wondered.', '',
      '# Chapter 3 End', '', 'Body.',
    ].join('\n')
    expect(splitReferenceText(mdInlineAndJumpQuestionsNotSplit, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: 'Start', content: 'Body.\nChapter 2 Where?\nHe asked.\n\nChapter 5 Why?\n\nShe wondered.' },
      { number: 3, title: 'End', content: 'Body.' },
    ])
  })

  it('问号章标题后接正文弱问句、Markdown 后接顺延纯文本章标题及前置正文后首标题前空行均准确拆章', () => {
    const questionTitleWithOpeningWeakProse = '书名\n====\n\n第1章 谁？\n\n第二章写了什么？\n他问。\n\n第2章 走\n\n再见。'
    expect(splitReferenceText(questionTitleWithOpeningWeakProse, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '谁？', content: '第二章写了什么？\n他问。' },
      { number: 2, title: '走', content: '再见。' },
    ])

    const singleQuestionTitleWithOpeningWeakProse = '书名\n====\n\n第1章 谁？\n\n第二章写了什么？\n他问。'
    expect(splitReferenceText(singleQuestionTitleWithOpeningWeakProse, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '谁？', content: '第二章写了什么？\n他问。' },
    ])

    const blankBeforeNoBlankAfterWeakCh2 = '第1章 开头\n\n正文一。\n\n第2章 谁在那里？\n门外没有任何回应。'
    expect(splitReferenceText(blankBeforeNoBlankAfterWeakCh2, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '开头', content: '正文一。' },
      { number: 2, title: '谁在那里？', content: '门外没有任何回应。' },
    ])

    const tightConsecutiveWeakHeadings = '第1章 谁？\n第2章 为什么？\n正文。'
    expect(splitReferenceText(tightConsecutiveWeakHeadings, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title }))).toEqual([
      { number: 2, title: '为什么？' },
    ])

    const mdThenPlainSequentialNoBlank = '# 第1章 开端\n\n正文。\n第2章 结局\n下一段。'
    expect(splitReferenceText(mdThenPlainSequentialNoBlank, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '开端', content: '正文。' },
      { number: 2, title: '结局', content: '下一段。' },
    ])

    const mdThenPlainNonSeqOrUnseparatedOrShadowed = [
      '# 第1章 开端', '', '正文。', '第5章 往事', '第2章回来了', '第2章 回', '他合上笔记本。', '',
      '# 第2章 暗潮', '', '正文二。',
    ].join('\n')
    expect(splitReferenceText(mdThenPlainNonSeqOrUnseparatedOrShadowed, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '开端', content: '正文。\n第5章 往事\n第2章回来了\n第2章 回\n他合上笔记本。' },
      { number: 2, title: '暗潮', content: '正文二。' },
    ])

    const prefaceThenFirstHeadingBlankBefore = 'Preface text.\n\n第1章 开头\n他低声问了一句。\n第 2 章在哪？\n无人回应。'
    expect(splitReferenceText(prefaceThenFirstHeadingBlankBefore, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '开头', content: 'Preface text.\n\n他低声问了一句。\n第 2 章在哪？\n无人回应。' },
    ])

    const prefaceThenWeakFirstHeadingBlankBefore = 'Preface text.\n\n第1章 谁在那里？\n他低声问了一句。\n第 2 章在哪？\n无人回应。'
    expect(splitReferenceText(prefaceThenWeakFirstHeadingBlankBefore, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '谁在那里？', content: 'Preface text.\n\n他低声问了一句。\n第 2 章在哪？\n无人回应。' },
    ])
  })
})

describe('拆解参考书无损导入书童自身导出合并 Markdown', () => {
  const mergedMdWithoutOutline = [
    '# 断碑录',
    '',
    '> 悬疑 · 全龄',
    '',
    '---',
    '',
    '# 第1章 雨夜叩门声',
    '',
    '雨点砸在瓦片上，场景一。',
    '',
    '---',
    '',
    '门外响起三声叩门，场景二。',
    '',
    '---',
    '',
    '# 第2章 水下三下板',
    '',
    '水底浑浊，铜环发出闷响。',
    '',
    '---',
    '',
    '# 第3章 兽腹下的三响',
    '',
    '火折子映出青铜兽腹上的刻痕。',
    '',
    '---',
    '',
  ].join('\n')

  const mergedMdWithOutline = [
    '# 断碑录',
    '',
    '> 悬疑 · 全龄',
    '',
    '---',
    '',
    '# 情节大纲',
    '',
    '## 第1章：雨夜残拓',
    '沈砚在雨夜收到半块断碑拓片，发现与十年前失踪案有关。',
    '',
    '## 第2章：水下三响',
    '潜入旧闸口寻找暗格，听到水下传来三声敲击。',
    '',
    '## 第3章：兽腹暗纹',
    '破译兽腹青铜纹样，锁定下一处线索。',
    '',
    '---',
    '',
    '# 第1章 雨夜叩门声',
    '',
    '雨点砸在瓦片上，门外响起三声叩门。',
    '',
    '---',
    '',
    '# 第2章 水下三下板',
    '',
    '水底浑浊，铜环发出闷响。',
    '',
    '---',
    '',
    '# 第3章 兽腹下的三响',
    '',
    '火折子映出青铜兽腹上的刻痕。',
    '',
    '---',
    '',
  ].join('\n')

  it('不含大纲的合并 Markdown 跳过书头并剥离章尾 ---，保留章内 --- 场景分隔', async () => {
    choose('断碑录-无大纲.md', mergedMdWithoutOutline)
    const result = await selectReference('md-no-outline')
    expect(result?.success).toBe(true)
    expect(result?.preparation?.inspection?.chapterCount).toBe(3)
    expect(persistedReferenceChapters('md-no-outline')).toEqual([
      {
        number: 1,
        src: 1,
        title: '雨夜叩门声',
        wordCount: countDraftUnits('雨点砸在瓦片上，场景一。\n\n---\n\n门外响起三声叩门，场景二。'),
        content: '雨点砸在瓦片上，场景一。\n\n---\n\n门外响起三声叩门，场景二。',
      },
      { number: 2, src: 2, title: '水下三下板', wordCount: countDraftUnits('水底浑浊，铜环发出闷响。'), content: '水底浑浊，铜环发出闷响。' },
      { number: 3, src: 3, title: '兽腹下的三响', wordCount: countDraftUnits('火折子映出青铜兽腹上的刻痕。'), content: '火折子映出青铜兽腹上的刻痕。' },
    ])
  })

  it.each([
    ['拆解参考书', { styleOnly: false }],
    ['只学文风', { styleOnly: true }],
  ] as const)('%s 导入含前置 # 情节大纲（带 ## 第1章 纲要条）的合并 Markdown 不拆出大纲伪章且严格对齐 1..3 章', async (label, options) => {
    choose(`断碑录-含大纲-${label}.md`, mergedMdWithOutline)
    if (!options.styleOnly) {
      const sample = await invoke('dialog:select-style-sample-file', projectRoot, session)
      expect(sample?.success).toBe(true)
      expect(sample?.chapterCount).toBe(3)
      expect(sample?.chapterTitles).toEqual(['雨夜叩门声', '水下三下板', '兽腹下的三响'])
      expect(sample?.sampleTexts?.[0]).toBe('雨夜叩门声\n雨点砸在瓦片上，门外响起三声叩门。')
    }

    const result = await selectReference(`md-with-outline-${label}`, options)
    expect(result?.success).toBe(true)
    expect(result?.preparation?.inspection?.chapterCount).toBe(3)
    expect(result?.preparation?.inspection?.preview).toEqual([
      { number: 1, title: '雨夜叩门声', wordCount: countDraftUnits('雨点砸在瓦片上，门外响起三声叩门。'), targetStatus: 'new' },
      { number: 2, title: '水下三下板', wordCount: countDraftUnits('水底浑浊，铜环发出闷响。'), targetStatus: 'new' },
      { number: 3, title: '兽腹下的三响', wordCount: countDraftUnits('火折子映出青铜兽腹上的刻痕。'), targetStatus: 'new' },
    ])
    reopen()
    expect(persistedReferenceChapters(`md-with-outline-${label}`)).toEqual([
      { number: 1, src: 1, title: '雨夜叩门声', wordCount: countDraftUnits('雨点砸在瓦片上，门外响起三声叩门。'), content: '雨点砸在瓦片上，门外响起三声叩门。' },
      { number: 2, src: 2, title: '水下三下板', wordCount: countDraftUnits('水底浑浊，铜环发出闷响。'), content: '水底浑浊，铜环发出闷响。' },
      { number: 3, src: 3, title: '兽腹下的三响', wordCount: countDraftUnits('火折子映出青铜兽腹上的刻痕。'), content: '火折子映出青铜兽腹上的刻痕。' },
    ])
  })

  it.each([
    [
      '自由文本大纲',
      '# 断碑录\n\n> 悬疑 · 全龄\n\n---\n\n主角沈砚追查十年旧案。\n\n---\n\n# 第1章 雨夜叩门声\n\n正文一。\n\n---\n\n# 第2章 水下三下板\n\n正文二。\n\n---\n\n',
      [{ src: 1, title: '雨夜叩门声', content: '正文一。' }, { src: 2, title: '水下三下板', content: '正文二。' }],
    ],
    [
      '一级标题大纲',
      '# 断碑录\n\n> 悬疑 · 全龄\n\n---\n\n# 情节大纲\n\n# 第1章：梗概一\n大纲一。\n\n# 第2章：梗概二\n大纲二。\n\n---\n\n# 第1章 雨夜叩门声\n\n正文一。\n\n---\n\n# 第2章 水下三下板\n\n正文二。\n\n---\n\n',
      [{ src: 1, title: '雨夜叩门声', content: '正文一。' }, { src: 2, title: '水下三下板', content: '正文二。' }],
    ],
    [
      '一级标题大纲定稿从第5章起',
      '# 断碑录\n\n> 悬疑 · 全龄\n\n---\n\n# 情节大纲\n\n# 第1章：梗概一\n大纲一。\n\n# 第2章：梗概二\n大纲二。\n\n---\n\n# 第5章 正文五\n\n正文五。\n\n---\n\n# 第6章 正文六\n\n正文六。\n\n---\n\n',
      [{ src: 5, title: '正文五', content: '正文五。' }, { src: 6, title: '正文六', content: '正文六。' }],
    ],
    [
      '一级标题大纲内含分隔线与修订',
      '# 断碑录\n\n> 悬疑 · 全龄\n\n---\n\n# 情节大纲\n\n# 第1章：初版梗概\n初版。\n\n---\n\n# 第1章：修订梗概\n修订。\n\n---\n\n# 第1章 雨夜叩门声\n\n正文一。\n\n---\n\n# 第2章 水下三下板\n\n正文二。\n\n---\n\n',
      [{ src: 1, title: '雨夜叩门声', content: '正文一。' }, { src: 2, title: '水下三下板', content: '正文二。' }],
    ],
    [
      '英文 Plot Outline',
      '# Dark Harbor\n\n> Mystery · General\n\n---\n\n# Plot Outline\n\n## Chapter 1: Rain\nSummary one.\n\n## Chapter 2: Tide\nSummary two.\n\n---\n\n# Chapter 1 Arrival\n\nBody one.\n\n---\n\n# Chapter 2 Ebb\n\nBody two.\n\n---\n\n',
      [{ src: 1, title: 'Arrival', content: 'Body one.' }, { src: 2, title: 'Ebb', content: 'Body two.' }],
    ],
  ] as const)('兼容合并 Markdown 变体（%s）', async (label, source, expected) => {
    choose(`${label}.md`, source)
    const result = await selectReference(`md-variant-${label}`)
    expect(result?.success).toBe(true)
    expect(persistedReferenceChapters(`md-variant-${label}`).map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual(expected)
  })

  it.each([
    [
      '中文序章',
      '# 断碑录\n\n> 悬疑 · 佚名\n\n---\n\n# 序章 十年前的火\n\n十年前的那个雨夜，旧书楼烧成了灰烬。\n\n---\n\n# 第1章 雨夜叩门声\n\n雨点砸在瓦片上。\n\n---\n\n# 第2章 水下三下板\n\n水底浑浊不堪。',
      '十年前的那个雨夜，旧书楼烧成了灰烬。',
    ],
    [
      '第0章序幕',
      '# 断碑录\n\n> 悬疑 · 佚名\n\n---\n\n# 第0章 序幕\n\n序幕真实正文。\n\n---\n\n# 第1章 雨夜叩门声\n\n雨点砸在瓦片上。',
      '序幕真实正文。',
    ],
    [
      '英文 Prologue',
      '# Dark Harbor\n\n> Mystery · Anonymous\n\n---\n\n# Prologue: Ten Years Ago\n\nThe old lighthouse burned to ash.\n\n---\n\n# Chapter 1 Arrival\n\nRain hit the pier.',
      'The old lighthouse burned to ash.',
    ],
  ] as const)('绝不静默删除第三方 Markdown 书头后的真实序章（%s）', async (label, source, expectedSnippet) => {
    choose(`第三方序章-${label}.md`, source)
    const result = await selectReference(`md-real-prologue-${label}`)
    expect(result?.success).toBe(true)
    const chapters = persistedReferenceChapters(`md-real-prologue-${label}`)
    expect(chapters.some(ch => ch.content.includes(expectedSnippet))).toBe(true)
  })

  it('绝不静默删除倒叙首章与普通 Markdown 的混级章节、无井号正文行、非书童大纲序章及章尾场景分隔线', async () => {
    const reverseFlashback = '# 第2章 晨曦\n\n> 题记 · 某年秋\n\n---\n\n第一段正文。\n\n---\n\n# 第1章 倒叙\n\n第二段正文。'
    choose('倒叙首章.md', reverseFlashback)
    expect((await selectReference('md-reverse-first'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-reverse-first').map(ch => ({ title: ch.title, content: ch.content }))).toEqual([
      { title: '晨曦', content: '> 题记 · 某年秋\n\n---\n\n第一段正文。\n\n---' },
      { title: '倒叙', content: '第二段正文。' },
    ])

    const mixedLevels = '# 第1章 甲\n\n正文一。\n\n## 第2章 乙\n\n正文二。\n\n# 第3章 丙\n\n正文三。'
    choose('混级标题.md', mixedLevels)
    const mixedSample = await invoke('dialog:select-style-sample-file', projectRoot, session)
    expect(mixedSample?.chapterTitles).toEqual(['甲', '乙', '丙'])
    expect((await selectReference('md-mixed-levels'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-mixed-levels').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '甲', content: '正文一。' },
      { src: 2, title: '乙', content: '正文二。' },
      { src: 3, title: '丙', content: '正文三。' },
    ])

    const bookTitleH1ChaptersH2 = '# 第1章 失踪\n\n## 第1章 序幕\n\n正文一。\n\n## 第2章 暗潮\n\n正文二。'
    choose('书名含章号挂H2.md', bookTitleH1ChaptersH2)
    expect((await selectReference('md-h1-book-h2-chapters'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-h1-book-h2-chapters').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '序幕', content: '正文一。' },
      { src: 2, title: '暗潮', content: '正文二。' },
    ])

    const mdWithLevelZeroProse = '# 第1章 归来\n\n正文一。\n第2章 回\n第2章 到底在哪里？\n\n# 第2章 暗潮\n\n正文二。'
    choose('正文无井号行.md', mdWithLevelZeroProse)
    expect((await selectReference('md-level0-prose'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-level0-prose').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '归来', content: '正文一。\n第2章 回\n第2章 到底在哪里？' },
      { src: 2, title: '暗潮', content: '正文二。' },
    ])

    const plainPrologueWithOutline = '序章 往事\n\n他在桌上写下：\n# 大纲\n## 第1章 计划\n计划正文。\n\n# 第1章 正式开始\n\n正文一。'
    choose('序章提及大纲.md', plainPrologueWithOutline)
    expect((await selectReference('md-plain-prologue-outline'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-plain-prologue-outline').some(ch => ch.content.includes('序章 往事'))).toBe(true)

    const ordinaryTrailingRule = '# 第1章 甲\n\n正文一。\n\n---\n\n# 第2章 乙\n\n正文二。\n\n---'
    choose('普通章尾分隔线.md', ordinaryTrailingRule)
    const ruleSample = await invoke('dialog:select-style-sample-file', projectRoot, session)
    expect(ruleSample?.sampleTexts).toEqual(['甲\n正文一。\n\n---', '乙\n正文二。\n\n---'])
    expect((await selectReference('md-ordinary-trailing-rule'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-ordinary-trailing-rule').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '甲', content: '正文一。\n\n---' },
      { src: 2, title: '乙', content: '正文二。\n\n---' },
    ])
  })

  it('超限章节扫描保持有界，遇超限直接拒绝而不扫描后续百万行与尾部大量代码块围栏', () => {
    const plainOversized = '第1章 标题\n正文。\n'.repeat(2000)
    const mdOutlineOversized = `# 断碑录\n\n> 悬疑 · 全龄\n\n---\n\n# 情节大纲\n\n# 第1章：梗概\n大纲。\n\n---\n\n${Array.from({ length: 2000 }, (_, i) => `# 第${i + 1}章 标题\n\n正文。\n\n---\n\n`).join('')}`
    const fencedSuffix = '```md\n# 第99章 示例\n代码块正文。\n```\n'.repeat(5000)
    const fencedPlainOversized = '# 第1章 标题一\n\n```md\n# 第9章 围栏内\n```\n正文一。\n\n# 第2章 标题二\n\n正文二。\n\n# 第3章 标题三\n\n正文三。\n\n# 第4章 标题四\n\n正文四。\n\n# 第5章 标题五\n\n正文五。\n\n' + fencedSuffix
    const fencedMdOutlineOversized = `# 断碑录\n\n> 悬疑 · 全龄\n\n---\n\n# 情节大纲\n\n# 第1章：梗概\n大纲。\n\n---\n\n${Array.from({ length: 5 }, (_, i) => `# 第${i + 1}章 标题${i + 1}\n\n正文。\n\n---\n\n`).join('')}${fencedSuffix}\n---\n`
    const countIteratedMatches = (input: string) => {
      let steps = 0
      const original = String.prototype.matchAll
      const originalExec = RegExp.prototype.exec
      const spy = vi.spyOn(String.prototype, 'matchAll').mockImplementation(function (this: string, pattern: RegExp) {
        const inner = original.call(this, pattern)
        return {
          [Symbol.iterator]() { return this },
          next() {
            steps++
            return inner.next()
          },
          return() {
            return inner.return?.() ?? { done: true, value: undefined }
          },
          throw(error?: unknown) {
            if (inner.throw) return inner.throw(error)
            throw error
          },
        } as RegExpStringIterator<RegExpExecArray>
      })
      const execSpy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, str: string) {
        if (this.source.includes('~{3,}')) steps++
        return originalExec.call(this, str)
      })
      try {
        expect(() => splitReferenceText(input, 3, true)).toThrow('IMPORT_CHAPTER_COUNT_EXCEEDED')
      } finally {
        execSpy.mockRestore()
        spy.mockRestore()
      }
      return steps
    }

    expect(countIteratedMatches(plainOversized)).toBeLessThan(100)
    expect(countIteratedMatches(mdOutlineOversized)).toBeLessThan(100)
    expect(countIteratedMatches(fencedPlainOversized)).toBeLessThan(120)
    expect(countIteratedMatches(fencedMdOutlineOversized)).toBeLessThan(180)

    const unclosedThenClosedFence = [
      '# 第1章 开头', '', '`````md', '````md', '正文一。', '',
      '```md', '# 第9章 围栏假章', '```', '',
      '~~~txt', '# 第10章 波浪假章', '~~~', '',
      '# 第2章 后续', '', '正文二。',
    ].join('\n')
    expect(splitReferenceText(unclosedThenClosedFence, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title }))).toEqual([
      { number: 1, title: '开头' },
      { number: 2, title: '后续' },
    ])
  })

  it('含大纲合并 Markdown 不因正文引文、多卷重置、倒叙首章、小剩余配额或第三方无尾分隔线而吞章', async () => {
    const inlineQuoteInCh2 = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '', '## 第1章：梗概一', '大纲一。', '', '## 第2章：梗概二', '大纲二。', '', '---', '',
      '# 第1章 雨夜叩门声', '', '正文一。', '', '---', '',
      '# 第2章 水下三下板', '', '正文二。', '# 第1章 失踪者手记', '手记内容。', '', '---', '',
      '# 第3章 兽腹下的三响', '', '正文三。', '', '---', '',
    ].join('\n')
    choose('正文引文二章.md', inlineQuoteInCh2)
    expect((await selectReference('md-outline-inline-quote-ch2'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-outline-inline-quote-ch2').map(ch => ({ title: ch.title, content: ch.content }))).toEqual([
      { title: '雨夜叩门声', content: '正文一。' },
      { title: '水下三下板', content: '正文二。' },
      { title: '失踪者手记', content: '手记内容。' },
      { title: '兽腹下的三响', content: '正文三。' },
    ])

    const inlineQuoteInLastCh = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '', '## 第1章：梗概一', '大纲一。', '', '---', '',
      '# 第1章 雨夜叩门声', '', '正文一。', '', '---', '',
      '# 第2章 水下三下板', '', '正文二。', '# 第1章 失踪者手记', '手记内容。', '', '---', '',
    ].join('\n')
    choose('正文引文末章.md', inlineQuoteInLastCh)
    expect((await selectReference('md-outline-inline-quote-last'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-outline-inline-quote-last').map(ch => ch.title)).toEqual([
      '雨夜叩门声', '水下三下板', '失踪者手记',
    ])

    const multiVolumeWithOutline = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '', '## 第1章：总纲', '全书梗概。', '', '---', '',
      '# 第1章 卷一开端', '', '卷一正文一。', '', '---', '',
      '# 第2章 卷一高潮', '', '卷一正文二。', '', '---', '',
      '# 第1章 卷二开端', '', '卷二正文一。', '', '---', '',
      '# 第2章 卷二高潮', '', '卷二正文二。', '', '---', '',
    ].join('\n')
    choose('多卷含大纲.md', multiVolumeWithOutline)
    expect((await selectReference('md-outline-multi-volume'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-outline-multi-volume').map(ch => ch.title)).toEqual([
      '卷一开端', '卷一高潮', '卷二开端', '卷二高潮',
    ])

    const flashbackWithOutline = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '', '## 第1章：梗概', '大纲。', '', '---', '',
      '# 第2章 倒叙开篇', '', '倒叙正文。', '', '---', '',
      '# 第1章 回到起点', '', '起点正文。', '', '---', '',
    ].join('\n')
    choose('倒叙含大纲.md', flashbackWithOutline)
    expect((await selectReference('md-outline-flashback'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-outline-flashback').map(ch => ch.title)).toEqual([
      '倒叙开篇', '回到起点',
    ])

    const thirdPartyOutlineNoTrailingRule = [
      '# 断碑录', '', '> 悬疑 · 佚名', '', '---', '',
      '# 大纲', '全书梗概。', '',
      '# 第1章 雨夜', '第一章正文。', '', '---', '',
      '# 第2章 黎明', '第二章正文。',
    ].join('\n')
    choose('第三方大纲无尾线.md', thirdPartyOutlineNoTrailingRule)
    expect((await selectReference('md-3p-outline-no-tail'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-3p-outline-no-tail').map(ch => ({ src: ch.src, title: ch.title }))).toEqual([
      { src: 1, title: '雨夜' },
      { src: 2, title: '黎明' },
    ])

    const h1OutlineFourRealTwo = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '',
      '# 第1章：梗概一', '大纲一。', '', '---', '',
      '# 第2章：梗概二', '大纲二。', '', '---', '',
      '# 第3章：梗概三', '大纲三。', '', '---', '',
      '# 第4章：梗概四', '大纲四。', '', '---', '',
      '# 第1章 雨夜叩门声', '', '正文一。', '', '---', '',
      '# 第2章 水下三下板', '', '正文二。', '', '---', '',
    ].join('\n')
    expect(splitReferenceText(h1OutlineFourRealTwo, 3, true).chapters.map(ch => ch.title)).toEqual([
      '雨夜叩门声', '水下三下板',
    ])
  })

  it('含大纲合并 Markdown 在大纲标题后紧跟横线时跳过一级大纲条目，同时保住一级大纲后的倒叙首章', async () => {
    const ruleAfterOutlineHeaderUnruledEntries = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '', '---', '',
      '# 第1章 梗概一', '大纲一。', '',
      '# 第2章 梗概二', '大纲二。', '', '---', '',
      '# 第1章 正文一', '', '正文一。', '', '---', '',
      '# 第2章 正文二', '', '正文二。', '', '---', '',
    ].join('\n')
    choose('大纲标题后横线无分隔条目.md', ruleAfterOutlineHeaderUnruledEntries)
    expect((await selectReference('md-outline-rule-then-h1-unruled'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-outline-rule-then-h1-unruled').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '正文一', content: '正文一。' },
      { src: 2, title: '正文二', content: '正文二。' },
    ])

    const ruleAfterOutlineHeaderRuledEntries = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '', '---', '',
      '# 第1章 梗概一', '大纲一。', '', '---', '',
      '# 第2章 梗概二', '大纲二。', '', '---', '',
      '# 第1章 正文一', '', '正文一。', '', '---', '',
      '# 第2章 正文二', '', '正文二。', '', '---', '',
    ].join('\n')
    choose('大纲标题后横线分隔条目.md', ruleAfterOutlineHeaderRuledEntries)
    expect((await selectReference('md-outline-rule-then-h1-ruled'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-outline-rule-then-h1-ruled').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '正文一', content: '正文一。' },
      { src: 2, title: '正文二', content: '正文二。' },
    ])
  })

  it('含一级标题大纲的合并 Markdown 在正文以倒叙开篇时完整保住倒叙首章与后续章节', async () => {
    const h1OutlineFlashbackTwoChapters = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '',
      '# 第1章 梗概', '大纲。', '', '---', '',
      '# 第2章 倒叙', '', '倒叙正文。', '', '---', '',
      '# 第1章 起点', '', '起点正文。', '', '---', '',
    ].join('\n')
    choose('一级大纲倒叙两章.md', h1OutlineFlashbackTwoChapters)
    expect((await selectReference('md-h1-outline-flashback-2'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-h1-outline-flashback-2').map(ch => ({ title: ch.title, content: ch.content }))).toEqual([
      { title: '倒叙', content: '倒叙正文。' },
      { title: '起点', content: '起点正文。' },
    ])

    const h1OutlineFlashbackThreeChapters = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '',
      '# 第1章 梗概', '大纲。', '', '---', '',
      '# 第2章 倒叙', '', '倒叙正文。', '', '---', '',
      '# 第1章 起点', '', '起点正文。', '', '---', '',
      '# 第3章 尾声', '', '尾声正文。', '', '---', '',
    ].join('\n')
    choose('一级大纲倒叙三章.md', h1OutlineFlashbackThreeChapters)
    expect((await selectReference('md-h1-outline-flashback-3'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-h1-outline-flashback-3').map(ch => ({ title: ch.title, content: ch.content }))).toEqual([
      { title: '倒叙', content: '倒叙正文。' },
      { title: '起点', content: '起点正文。' },
      { title: '尾声', content: '尾声正文。' },
    ])

    const h1OutlineFlashbackGapThreeChapters = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '',
      '# 第1章 梗概', '大纲。', '', '---', '',
      '# 第3章 倒叙', '', '倒叙正文。', '', '---', '',
      '# 第1章 起点', '', '起点正文。', '', '---', '',
      '# 第2章 推进', '', '推进正文。', '', '---', '',
    ].join('\n')
    choose('一级大纲跳号倒叙三章.md', h1OutlineFlashbackGapThreeChapters)
    expect((await selectReference('md-h1-outline-flashback-gap-3'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-h1-outline-flashback-gap-3').map(ch => ({ title: ch.title, content: ch.content }))).toEqual([
      { title: '倒叙', content: '倒叙正文。' },
      { title: '起点', content: '起点正文。' },
      { title: '推进', content: '推进正文。' },
    ])

    const h1OutlineTwoThenFlashbackThreeOneTwo = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '',
      '# 第1章：梗概一', '大纲一。', '',
      '# 第2章：梗概二', '大纲二。', '', '---', '',
      '# 第3章 倒叙开场', '', '倒叙开场正文。', '', '---', '',
      '# 第1章 回忆', '', '回忆正文。', '', '---', '',
      '# 第2章 后续', '', '后续正文。', '', '---', '',
    ].join('\n')
    expect(splitReferenceText(h1OutlineTwoThenFlashbackThreeOneTwo, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 3, title: '倒叙开场', content: '倒叙开场正文。' },
      { number: 1, title: '回忆', content: '回忆正文。' },
      { number: 2, title: '后续', content: '后续正文。' },
    ])

    const h1SpacedOutlineTwoThenFlashbackThreeOneTwo = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '',
      '# 第1章：梗概一', '', '大纲一。', '',
      '# 第2章：梗概二', '', '大纲二。', '', '---', '',
      '# 第3章 倒叙开场', '', '倒叙开场正文。', '', '---', '',
      '# 第1章 回忆', '', '回忆正文。', '', '---', '',
      '# 第2章 后续', '', '后续正文。', '', '---', '',
    ].join('\n')
    expect(splitReferenceText(h1SpacedOutlineTwoThenFlashbackThreeOneTwo, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 3, title: '倒叙开场', content: '倒叙开场正文。' },
      { number: 1, title: '回忆', content: '回忆正文。' },
      { number: 2, title: '后续', content: '后续正文。' },
    ])

    const h1OutlineOneThenFlashbackTwoOneTwo = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '',
      '# 第1章：梗概一', '大纲一。', '', '---', '',
      '# 第2章 倒叙开场', '', '倒叙开场正文。', '', '---', '',
      '# 第1章 回忆', '', '回忆正文。', '', '---', '',
      '# 第2章 后续', '', '后续正文。', '', '---', '',
    ].join('\n')
    expect(splitReferenceText(h1OutlineOneThenFlashbackTwoOneTwo, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 2, title: '倒叙开场', content: '倒叙开场正文。' },
      { number: 1, title: '回忆', content: '回忆正文。' },
      { number: 2, title: '后续', content: '后续正文。' },
    ])
  })

  it('带故事大纲与横线的第三方 Markdown 仅在终章或分卷前带 --- 时保留全部前序章节', async () => {
    const thirtyUnruledThenFinalRuled = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 故事大纲', '', '十年前的旧案。', '', '---', '',
      ...Array.from({ length: 30 }, (_, index) => `# 第${index + 1}章 标题${index + 1}\n\n正文${index + 1}。`),
      '---', '',
      '# 第31章 终章', '', '终章正文。', '', '---', '',
    ].join('\n')
    choose('第三方三十章仅终章横线.md', thirtyUnruledThenFinalRuled)
    expect((await selectReference('md-3p-outline-30-unruled-then-final-rule'))?.success).toBe(true)
    const chapters = persistedReferenceChapters('md-3p-outline-30-unruled-then-final-rule')
    expect(chapters).toHaveLength(31)
    expect(chapters.map(ch => ch.src)).toEqual(Array.from({ length: 31 }, (_, index) => index + 1))
    expect(chapters[0]).toMatchObject({ src: 1, title: '标题1', content: '正文1。' })
    expect(chapters[29]).toMatchObject({ src: 30, title: '标题30', content: '正文30。' })
    expect(chapters[30]).toMatchObject({ src: 31, title: '终章', content: '终章正文。' })
  })

  it('标准 H2 大纲合并 Markdown 第一章正文含更大章号一级引文时完整保留第一章', async () => {
    const inlineQuoteCh2InCh1 = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '', '## 第1章：雨夜残拓', '大纲一。', '', '## 第2章：水下三响', '大纲二。', '', '---', '',
      '# 第1章 雨夜叩门声', '', '第一章正文。', '# 第2章 失踪者手记', '手记内容。', '', '---', '',
      '# 第2章 水下三下板', '', '第二章正文。', '', '---', '',
      '# 第3章 兽腹下的三响', '', '第三章正文。', '', '---', '',
    ].join('\n')
    choose('标准H2大纲首章含第2章引文.md', inlineQuoteCh2InCh1)
    expect((await selectReference('md-h2-outline-ch1-quote-ch2'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-h2-outline-ch1-quote-ch2').map(ch => ({ title: ch.title, content: ch.content }))).toEqual([
      { title: '雨夜叩门声', content: '第一章正文。' },
      { title: '失踪者手记', content: '手记内容。' },
      { title: '水下三下板', content: '第二章正文。' },
      { title: '兽腹下的三响', content: '第三章正文。' },
    ])

    const inlineQuoteCh5InCh1 = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '', '## 第1章：雨夜残拓', '大纲一。', '', '## 第2章：水下三响', '大纲二。', '', '---', '',
      '# 第1章 雨夜叩门声', '', '第一章正文。', '# 第5章 残页', '残页内容。', '', '---', '',
      '# 第2章 水下三下板', '', '第二章正文。', '', '---', '',
    ].join('\n')
    choose('标准H2大纲首章含第5章引文.md', inlineQuoteCh5InCh1)
    expect((await selectReference('md-h2-outline-ch1-quote-ch5'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-h2-outline-ch1-quote-ch5').map(ch => ({ title: ch.title, content: ch.content }))).toEqual([
      { title: '雨夜叩门声', content: '第一章正文。' },
      { title: '残页', content: '残页内容。' },
      { title: '水下三下板', content: '第二章正文。' },
    ])
  })

  it('一级标题大纲条目以横线分隔且后仅跟单章真实正文时精准落到真实首章', async () => {
    const ruledH1OutlineSingleRealCompact = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '',
      '# 第1章：梗概一', '大纲一。', '', '---', '',
      '# 第2章：梗概二', '大纲二。', '', '---', '',
      '# 第1章 正文一', '', '正文一。', '', '---', '',
    ].join('\n')
    expect(splitReferenceText(ruledH1OutlineSingleRealCompact, 1, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '正文一', content: '正文一。' },
    ])
    choose('一级大纲横线分隔单章紧凑.md', ruledH1OutlineSingleRealCompact)
    expect((await selectReference('md-ruled-h1-outline-single-compact'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-ruled-h1-outline-single-compact').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '正文一', content: '正文一。' },
    ])

    const ruledH1OutlineSingleRealSpaced = [
      '# Dark Harbor', '', '> Mystery · General', '', '---', '',
      '# Plot Outline', '',
      '# Chapter 1 Plan one', '', 'Summary one.', '', '---', '',
      '# Chapter 2 Plan two', '', 'Summary two.', '', '---', '',
      '# Chapter 1 Real', '', 'Real body.', '', '---', '',
    ].join('\n')
    expect(splitReferenceText(ruledH1OutlineSingleRealSpaced, 1, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: 'Real', content: 'Real body.' },
    ])
    choose('一级大纲横线分隔单章空行.md', ruledH1OutlineSingleRealSpaced)
    expect((await selectReference('md-ruled-h1-outline-single-spaced'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-ruled-h1-outline-single-spaced').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: 'Real', content: 'Real body.' },
    ])

    const ruleAfterHeaderRuledH1SingleReal = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '', '---', '',
      '# 第1章 梗概一', '大纲一。', '', '---', '',
      '# 第2章 梗概二', '大纲二。', '', '---', '',
      '# 第1章 正文一', '', '正文一。', '', '---', '',
    ].join('\n')
    choose('大纲标题横线分隔单章.md', ruleAfterHeaderRuledH1SingleReal)
    expect((await selectReference('md-rule-header-ruled-h1-single'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-rule-header-ruled-h1-single').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '正文一', content: '正文一。' },
    ])
  })

  it.each([
    [
      '英文大纲后接 Prologue',
      '# Dark Harbor\n\n> Mystery · General\n\n---\n\n# Plot Outline\n\nSummary.\n\n---\n\n# Prologue\n\nTen years ago the lighthouse burned.\n\n---\n\n# Chapter 1 Arrival\n\nRain hit the pier.\n\n---\n\n',
      'Ten years ago the lighthouse burned.',
      'Rain hit the pier.',
    ],
    [
      '中文大纲后接序章',
      '# 断碑录\n\n> 悬疑 · 全龄\n\n---\n\n# 情节大纲\n\n## 第1章：梗概\n大纲。\n\n---\n\n# 序章 十年前的火\n\n旧书楼在雨夜化为灰烬。\n\n---\n\n# 第1章 雨夜叩门声\n\n正文一。\n\n---\n\n',
      '旧书楼在雨夜化为灰烬。',
      '正文一。',
    ],
    [
      '中文大纲后接第0章',
      '# 断碑录\n\n> 悬疑 · 全龄\n\n---\n\n# 情节大纲\n\n## 第1章：梗概\n大纲。\n\n---\n\n# 第0章 楔子\n\n楔子真实正文。\n\n---\n\n# 第1章 雨夜叩门声\n\n正文一。\n\n---\n\n',
      '楔子真实正文。',
      '正文一。',
    ],
  ] as const)('合并 Markdown 大纲后紧跟真实序章时剥离大纲并完整保留序章（%s）', async (label, source, prologueSnippet, bodySnippet) => {
    choose(`大纲后序章-${label}.md`, source)
    expect((await selectReference(`md-outline-prologue-${label}`))?.success).toBe(true)
    const chapters = persistedReferenceChapters(`md-outline-prologue-${label}`)
    expect(chapters.some(ch => ch.content.includes(prologueSnippet))).toBe(true)
    expect(chapters.some(ch => ch.content.includes(bodySnippet))).toBe(true)
    expect(chapters.some(ch => ch.content.includes('Summary.') || ch.content.includes('大纲。'))).toBe(false)
  })

  it('书名本身带章号的合并 Markdown 导出正常剥离书头与大纲，非大纲混级二级章与混排纯文本章不被误吞', async () => {
    const numberedBookEn = [
      '# Chapter 1 Book', '', '> Mystery · General', '', '---', '',
      '# Outline', '', '## Chapter 1 Plan', 'Summary one.', '', '---', '',
      '# Chapter 1 Real', '', 'Real body.', '', '---', '',
    ].join('\n')
    choose('书名带章号英文.md', numberedBookEn)
    expect((await selectReference('md-numbered-book-en'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-numbered-book-en').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: 'Real', content: 'Real body.' },
    ])

    const numberedBookZh = [
      '# 第1章 失踪', '', '> 悬疑 · 全龄', '', '---', '',
      '# 情节大纲', '', '## 第1章：梗概一', '大纲一。', '', '## 第2章：梗概二', '大纲二。', '', '---', '',
      '# 第1章 雨夜叩门声', '', '正文一。', '', '---', '',
      '# 第2章 水下三下板', '', '正文二。', '', '---', '',
    ].join('\n')
    choose('书名带章号中文.md', numberedBookZh)
    expect((await selectReference('md-numbered-book-zh'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-numbered-book-zh').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '雨夜叩门声', content: '正文一。' },
      { src: 2, title: '水下三下板', content: '正文二。' },
    ])

    const h2Ch1ThenH1Ch2 = [
      '# 断碑录', '', '> 悬疑 · 佚名', '', '---', '',
      '## 第1章 序幕', '', '真实第一章正文。', '', '---', '',
      '# 第2章 归来', '', '真实第二章正文。', '', '---', '',
    ].join('\n')
    choose('混级二级首章.md', h2Ch1ThenH1Ch2)
    expect((await selectReference('md-h2-ch1-then-h1-ch2'))?.success).toBe(true)
    const mixedH2 = persistedReferenceChapters('md-h2-ch1-then-h1-ch2')
    expect(mixedH2.map(ch => ({ src: ch.src, title: ch.title }))).toEqual([
      { src: 1, title: '序幕' },
      { src: 2, title: '归来' },
    ])
    expect(mixedH2[0]?.content).toContain('真实第一章正文。')

    const h2PrefaceBeforeH1 = [
      '# 断碑录', '', '> 悬疑 · 佚名', '', '---', '',
      '## 卷首语', '', '十年前的那个雨夜，旧书楼烧成了灰烬。', '', '---', '',
      '# 第1章 归来', '', '正文一。', '', '---', '',
    ].join('\n')
    choose('二级卷首语.md', h2PrefaceBeforeH1)
    expect((await selectReference('md-h2-preface'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-h2-preface').some(ch => ch.content.includes('十年前的那个雨夜，旧书楼烧成了灰烬。'))).toBe(true)

    const mixedMdAndPlain = [
      '# Chapter 1 A', '', 'Body 1.', '',
      '# Chapter 2 B', '', 'Body 2.', '',
      'Chapter 3 C', '', 'Body 3.',
    ].join('\n')
    choose('混排纯文本章.md', mixedMdAndPlain)
    expect((await selectReference('md-mixed-plain-ch3'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-mixed-plain-ch3').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: 'A', content: 'Body 1.' },
      { src: 2, title: 'B', content: 'Body 2.' },
      { src: 3, title: 'C', content: 'Body 3.' },
    ])
  })

  it('不误伤普通 Markdown 以 # 第1章 开头带引用块与分隔线的首章正文，也不把代码块内章标题拆章', async () => {
    const ordinaryMd = [
      '# 第1章 晨曦',
      '',
      '> 题记 · 某年秋',
      '',
      '---',
      '',
      '第一段正文。',
      '',
      '```md',
      '# 第9章 示例',
      '代码块正文。',
      '```',
      '',
      '# 第2章 黄昏',
      '',
      '第二段正文。',
    ].join('\n')
    choose('普通首章.md', ordinaryMd)
    const result = await selectReference('md-ordinary-ch1')
    expect(result?.success).toBe(true)
    expect(persistedReferenceChapters('md-ordinary-ch1').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      {
        src: 1,
        title: '晨曦',
        content: '> 题记 · 某年秋\n\n---\n\n第一段正文。\n\n```md\n# 第9章 示例\n代码块正文。\n```',
      },
      { src: 2, title: '黄昏', content: '第二段正文。' },
    ])
  })

  it('导出大纲含自定义标题与二级章纲时完整往返剥离，同时保护真实序章、分卷二级章与未编号开篇', async () => {
    const customSynopsisMd = [
      '# Dark Harbor', '', '> Mystery · General', '', '---', '',
      '# Synopsis', '', '## Chapter 1 Summary', '', 'Summary one.', '', '---', '',
      '# Chapter 1 Start', '', 'Body one.', '', '---', '',
      '# Chapter 2 Next', '', 'Body two.', '', '---', '',
    ].join('\n')
    choose('自定义Synopsis大纲.md', customSynopsisMd)
    expect((await selectReference('md-custom-synopsis'))?.success).toBe(true)
    expect(persistedReferenceChapters('md-custom-synopsis').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: 'Start', content: 'Body one.' },
      { src: 2, title: 'Next', content: 'Body two.' },
    ])

    const customNonKeywordOutlineMd = [
      '# 断碑录', '', '> 悬疑 · 全龄', '', '---', '',
      '# 卷一规划', '', '## 第1章：雨夜线索', '梗概一。', '', '## 第2章：水下暗格', '梗概二。', '', '---', '',
      '# 第1章 雨夜叩门声', '', '正文一。', '', '---', '',
      '# 第2章 水下三下板', '', '正文二。', '', '---', '',
    ].join('\n')
    expect(splitReferenceText(customNonKeywordOutlineMd, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '雨夜叩门声', content: '正文一。' },
      { number: 2, title: '水下三下板', content: '正文二。' },
    ])

    const volumeH1WithRealH2Ch1 = [
      '# 断碑录', '', '> 悬疑 · 佚名', '', '---', '',
      '# 第一卷', '', '## 第1章 序幕', '', '真实第一章正文。', '', '---', '',
      '# 第2章 归来', '', '真实第二章正文。', '', '---', '',
    ].join('\n')
    const volumeChapters = splitReferenceText(volumeH1WithRealH2Ch1, 10, true).chapters
    expect(volumeChapters.map(ch => ({ number: ch.number, title: ch.title }))).toEqual([
      { number: 1, title: '序幕' },
      { number: 2, title: '归来' },
    ])
    expect(volumeChapters[0]?.content).toContain('真实第一章正文。')

    const realPrologueWithTrailingRule = [
      '# Dark Harbor', '', '> Mystery · Anonymous', '', '---', '',
      '# Prologue', '', 'Ten years ago the lighthouse burned.', '', '---', '',
      '# Chapter 1 Start', '', 'Body one.', '', '---', '',
    ].join('\n')
    expect(splitReferenceText(realPrologueWithTrailingRule, 10, true).chapters[0]?.content).toContain('Ten years ago the lighthouse burned.')

    const realUnnumberedOpeningH1 = [
      '# Dark Harbor', '', '> Mystery · Anonymous', '', '---', '',
      '# The Night Before', '', 'Rain hammered the pier all night.', '', '---', '',
      '# Chapter 1 Start', '', 'Body one.', '', '---', '',
    ].join('\n')
    expect(splitReferenceText(realUnnumberedOpeningH1, 10, true).chapters[0]?.content).toContain('Rain hammered the pier all night.')

    const volumeIWithRuledH2Restart = [
      '# Book', '', '> Fantasy · All', '', '---', '',
      '# Volume I', '', '## Chapter 1 A', '', 'First body.', '', '---', '',
      '## Chapter 2 B', '', 'Second body.', '', '---', '',
      '# Chapter 1 C', '', 'Third body.', '', '---', '',
    ].join('\n')
    expect(splitReferenceText(volumeIWithRuledH2Restart, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title }))).toEqual([
      { number: 1, title: 'A' },
      { number: 2, title: 'B' },
      { number: 1, title: 'C' },
    ])

    const volumeIWithoutInternalRuleRestart = [
      '# Book', '', '> Fantasy · All', '', '---', '',
      '# Volume I', '', '## Chapter 1 A', '', 'First body.', '',
      '## Chapter 2 B', '', 'Second body.', '', '---', '',
      '# Chapter 1 C', '', 'Third body.', '', '---', '',
    ].join('\n')
    expect(splitReferenceText(volumeIWithoutInternalRuleRestart, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title }))).toEqual([
      { number: 1, title: 'A' },
      { number: 2, title: 'B' },
      { number: 1, title: 'C' },
    ])

    const bareH2FlashbackBeforeH1Ch1 = [
      '# Book', '', '> Fantasy · All', '', '---', '',
      '## Chapter 2 Flashback', '', 'Real flashback prose.', '', '---', '',
      '# Chapter 1 Beginning', '', 'Beginning prose.', '', '---', '',
    ].join('\n')
    const flashbackChapters = parseReferenceChapters(bareH2FlashbackBeforeH1Ch1, 'Book', 10, { sourceKind: 'text' })
    expect(flashbackChapters.map(ch => ({ number: ch.number, title: ch.title }))).toEqual([
      { number: 2, title: 'Flashback' },
      { number: 1, title: 'Beginning' },
    ])
    expect(flashbackChapters[0]?.content).toContain('Real flashback prose.')

    const bareH2MultiVolumeResetToH1 = [
      '# Book', '', '> Fantasy · All', '', '---', '',
      '## Chapter 1 A', '', 'First body.', '', '---', '',
      '## Chapter 2 B', '', 'Second body.', '', '---', '',
      '# Chapter 1 C', '', 'Third body.', '', '---', '',
      '# Chapter 2 D', '', 'Fourth body.', '', '---', '',
    ].join('\n')
    expect(parseReferenceChapters(bareH2MultiVolumeResetToH1, 'Book', 10, { sourceKind: 'text' }).map(ch => ({ number: ch.number, title: ch.title }))).toEqual([
      { number: 1, title: 'A' },
      { number: 2, title: 'B' },
      { number: 1, title: 'C' },
      { number: 2, title: 'D' },
    ])
  })
})

describe('拆解参考书与导入原稿无损解析标准 EPUB', () => {
  const standardEpub = buildStandardEpub(
    {
      'titlepage.xhtml': '<html><head><title>断碑录</title></head><body><h1>断碑录</h1><p>断碑录 · 作者：测试</p></body></html>',
      'ch1.xhtml': '<html><head><title>第1章 碑裂</title></head><body><h1>碑裂</h1><p>正文一，风吹过断碑。</p></body></html>',
      'ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>潮生</h1><p>正文二，江水漫上石阶。</p></body></html>',
      'ch3.xhtml': '<html><head><title>第3章 归航</title></head><body><h1>归航</h1><p>正文三，灯火照见河面。</p></body></html>',
    },
    ['titlepage.xhtml', 'ch1.xhtml', 'ch2.xhtml', 'ch3.xhtml'],
  )

  it.each([
    ['拆解参考书', { styleOnly: false }],
    ['只学文风', { styleOnly: true }],
  ] as const)('%s 导入含前置扉页且仅 head title 含章号的标准 EPUB 不顺延章号、不重复标题', async (label, options) => {
    choose(`断碑录-${label}.epub`, standardEpub)
    const result = await selectReference(`epub-standard-ref-${label}`, options)
    expect(result?.success).toBe(true)
    expect(result?.preparation?.inspection?.chapterCount).toBe(3)
    expect(result?.preparation?.inspection?.preview).toEqual([
      { number: 1, title: '碑裂', wordCount: countDraftUnits('正文一，风吹过断碑。'), targetStatus: 'new' },
      { number: 2, title: '潮生', wordCount: countDraftUnits('正文二，江水漫上石阶。'), targetStatus: 'new' },
      { number: 3, title: '归航', wordCount: countDraftUnits('正文三，灯火照见河面。'), targetStatus: 'new' },
    ])
    reopen()
    expect(persistedReferenceChapters(`epub-standard-ref-${label}`)).toEqual([
      { number: 1, src: 1, title: '碑裂', wordCount: countDraftUnits('正文一，风吹过断碑。'), content: '正文一，风吹过断碑。' },
      { number: 2, src: 2, title: '潮生', wordCount: countDraftUnits('正文二，江水漫上石阶。'), content: '正文二，江水漫上石阶。' },
      { number: 3, src: 3, title: '归航', wordCount: countDraftUnits('正文三，灯火照见河面。'), content: '正文三，灯火照见河面。' },
    ])
  })

  it('拆解参考书导入仅 head title 含第5章且正文仅 h1 副标题的 EPUB 保留源章号 5 且不重复拼入正文', async () => {
    const headOnlyNumberEpub = buildStandardEpub(
      {
        'ch5.xhtml': '<html><head><title>第5章 暗潮</title></head><body><h1>暗潮</h1><p>正文五。</p></body></html>',
      },
      ['ch5.xhtml'],
    )
    choose('暗潮.epub', headOnlyNumberEpub)
    const result = await selectReference('epub-head-only-ch5')
    expect(result?.success).toBe(true)
    expect(persistedReferenceChapters('epub-head-only-ch5')).toEqual([
      { number: 1, src: 5, title: '暗潮', wordCount: countDraftUnits('正文五。'), content: '正文五。' },
    ])
  })

  it('拆解参考书连续跳过 cover -> toc -> copyright 前置页并保留含真实长正文的非标扉页', async () => {
    const tocBeforeCopyrightEpub = buildStandardEpub(
      {
        'cover.xhtml': '<html><head><title>封面</title></head><body><h1>断碑录</h1></body></html>',
        'toc.xhtml': '<html><head><title>目录</title></head><body><h1>目录</h1><p><a href="ch1.xhtml">第1章 碑裂</a></p><p><a href="ch2.xhtml">第2章 潮生</a></p><p>共 2 章</p></body></html>',
        'copyright.xhtml': '<html><head><title>版权页</title></head><body><p>版权所有 2026</p></body></html>',
        'ch1.xhtml': '<html><head><title>第1章 碑裂</title></head><body><h1>碑裂</h1><p>正文一。</p></body></html>',
        'ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>潮生</h1><p>正文二。</p></body></html>',
      },
      ['cover.xhtml', 'toc.xhtml', 'copyright.xhtml', 'ch1.xhtml', 'ch2.xhtml'],
      '<guide><reference type="cover" href="cover.xhtml"/><reference type="toc" href="toc.xhtml"/><reference type="copyright-page" href="copyright.xhtml"/></guide>',
    )
    choose('含目录版权.epub', tocBeforeCopyrightEpub)
    expect((await selectReference('epub-toc-before-copyright'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-toc-before-copyright').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '碑裂', content: '正文一。' },
      { src: 2, title: '潮生', content: '正文二。' },
    ])

    const proseInTitlepageEpub = buildStandardEpub(
      {
        'titlepage.xhtml': '<html><head><title>断碑录</title></head><body><h1>卷首语</h1><p>十年前的那个雨夜，旧书楼烧成了灰烬。这是一段真实开篇正文，作者误放进了扉页文件中。</p></body></html>',
        'ch1.xhtml': '<html><head><title>第1章 碑裂</title></head><body><h1>碑裂</h1><p>正文一。</p></body></html>',
      },
      ['titlepage.xhtml', 'ch1.xhtml'],
    )
    choose('扉页正文参考.epub', proseInTitlepageEpub)
    expect((await selectReference('epub-titlepage-prose-ref'))?.success).toBe(true)
    const refChapters = persistedReferenceChapters('epub-titlepage-prose-ref')
    expect(refChapters).toHaveLength(2)
    expect(refChapters[0]?.content).toContain('十年前的那个雨夜')
  })

  it('拆解参考书 EPUB 保留书名后缀下的真实 h1 章名、h2 小节、异名 h1 与单句问句章', async () => {
    const edgeEpub = buildStandardEpub(
      {
        'ch1.xhtml': '<html><head><title>第1章 - 断碑录</title></head><body><h1>碑裂</h1><p>正文一。</p></body></html>',
        'ch2.xhtml': '<html><head><title>第2章 潮生 - 断碑录</title></head><body><h1>潮生</h1><p>正文二。</p></body></html>',
        'ch3.xhtml': '<html><head><title>第3章 归航</title></head><body><h2>第一节 序幕</h2><p>正文三甲。</p><h2>第二节 尾声</h2><p>正文三乙。</p></body></html>',
        'ch4.xhtml': '<html><head><title>第4章 暗室</title></head><body><h1>第一幕：暗室</h1><p>正文四。</p></body></html>',
        'ch5.xhtml': '<html><head><title>第5章 追问</title></head><body><h1>追问</h1><p>第2章到底去哪儿了？</p></body></html>',
        'ch6.xhtml': '<html><head><title>第6章 再问</title></head><body><h1>再问</h1><p>第2章 到底去哪儿了？</p></body></html>',
      },
      ['ch1.xhtml', 'ch2.xhtml', 'ch3.xhtml', 'ch4.xhtml', 'ch5.xhtml', 'ch6.xhtml'],
    )
    choose('标题边界.epub', edgeEpub)
    expect((await selectReference('epub-title-edges'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-title-edges').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '碑裂', content: '正文一。' },
      { src: 2, title: '潮生', content: '正文二。' },
      { src: 3, title: '归航', content: '第一节 序幕\n\n正文三甲。\n\n第二节 尾声\n\n正文三乙。' },
      { src: 4, title: '暗室', content: '第一幕：暗室\n\n正文四。' },
      { src: 5, title: '追问', content: '第2章到底去哪儿了？' },
      { src: 6, title: '再问', content: '第2章 到底去哪儿了？' },
    ])
  })

  it('拆解参考书 EPUB 不把卷标加本章标题页硬拆两章、不因首段问句丢章号、跳过多卷目录与标准中英版权页并识别书名号下划线标题', async () => {
    const volAndChapterEpub = buildStandardEpub(
      {
        'ch1.xhtml': '<html><head><title>第1章 碑裂</title></head><body><p class="vol">第一卷</p><p class="title">第1章 碑裂</p><p>正文一，风吹过断碑。</p></body></html>',
        'ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>第二卷</h1><h2>第2章 潮生</h2><p>正文二。</p></body></html>',
        'ch6.xhtml': '<html><head><title>第6章 再问</title></head><body><h1>再问</h1><p>第2章 到底去哪儿了？</p><p>她低头翻看目录。</p></body></html>',
      },
      ['ch1.xhtml', 'ch2.xhtml', 'ch6.xhtml'],
    )
    choose('卷标与问句.epub', volAndChapterEpub)
    expect((await selectReference('epub-vol-and-question'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-vol-and-question').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '碑裂', content: '第一卷\n\n\n正文一，风吹过断碑。' },
      { src: 2, title: '潮生', content: '第二卷\n\n\n正文二。' },
      { src: 6, title: '再问', content: '第2章 到底去哪儿了？\n\n她低头翻看目录。' },
    ])

    const realWorldFrontMatterEpub = buildStandardEpub(
      {
        'toc.xhtml': '<html><head><title>目录</title></head><body><h1>目录</h1><p>卷一：风起旧港</p><ul><li>1. <a href="ch1.xhtml">第1章 碑裂</a></li><li>2. <a href="ch2.xhtml">第2章 潮生</a></li></ul><p>卷二：暗潮汹涌</p><p>卷三：青铜密室</p><p>卷四：终局谜底</p><ul><li>3. <a href="ch3.xhtml">第3章 归航</a></li></ul></body></html>',
        'copyright.xhtml': '<html><head><title>版权信息</title></head><body><h1>版权信息</h1><p>书名：断碑录</p><p>作者：沈砚</p><p>策划编辑：张三</p><p>特约编辑：李四</p><p>出版时间：2026年5月</p><p>字数：30万字</p><p>电子书制作：青石数字出版</p><p>版权所有，侵权必究。</p></body></html>',
        'ch1.xhtml': '<html><head><title>断碑录_第1章 碑裂</title></head><body><h1>碑裂</h1><p>正文一。</p></body></html>',
        'ch2.xhtml': '<html><head><title>第2章 潮生_断碑录</title></head><body><h1>潮生</h1><p>正文二。</p></body></html>',
        'ch5.xhtml': '<html><head><title>《断碑录》第5章 暗潮</title></head><body><h1>暗潮</h1><p>正文五。</p></body></html>',
      },
      ['toc.xhtml', 'copyright.xhtml', 'ch1.xhtml', 'ch2.xhtml', 'ch5.xhtml'],
      '<guide><reference type="toc" href="toc.xhtml"/><reference type="copyright-page" href="copyright.xhtml"/></guide>',
    )
    choose('真实多卷目录版权.epub', realWorldFrontMatterEpub)
    expect((await selectReference('epub-real-front-matter'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-real-front-matter').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '碑裂', content: '正文一。' },
      { src: 2, title: '潮生', content: '正文二。' },
      { src: 5, title: '暗潮', content: '正文五。' },
    ])
  })

  it('拆解参考书 EPUB 保留自闭合锚点章节与含出版词叙事正文', async () => {
    const calibreSelfClosingEpub = buildStandardEpub(
      {
        'index_split_000.xhtml': '<html><head><title>目录</title></head><body><ul><li><a href="#ch1">第1章 碑裂</a></li><li><a href="ch2.xhtml">第2章 潮生</a></li></ul><a id="ch1"/><h1>第1章 碑裂</h1><p>十年前的那个雨夜，旧书楼烧成了灰烬。</p><p><a href="#top">返回顶部</a></p></body></html>',
        'ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>第2章 潮生</h1><p>第二章正文。</p></body></html>',
      },
      ['index_split_000.xhtml', 'ch2.xhtml'],
      '<guide><reference type="toc" href="index_split_000.xhtml"/></guide>',
    )
    choose('自闭合锚点.epub', calibreSelfClosingEpub)
    expect((await selectReference('epub-self-closing-anchor'))?.success).toBe(true)
    const calibreChapters = persistedReferenceChapters('epub-self-closing-anchor')
    expect(calibreChapters).toHaveLength(2)
    expect(calibreChapters[0]?.content).toContain('十年前的那个雨夜')

    const publishingTermNarrativeEpub = buildStandardEpub(
      {
        'cover.xhtml': '<html><head><title>Arrival</title></head><body><h1>Arrival</h1><p>The first printing press in the city stood silent while rain beat against its broken windows.</p></body></html>',
        'ch2.xhtml': '<html><head><title>Chapter 2 Tide</title></head><body><h1>Chapter 2 Tide</h1><p>Second chapter prose.</p></body></html>',
      },
      ['cover.xhtml', 'ch2.xhtml'],
    )
    choose('出版词叙事正文.epub', publishingTermNarrativeEpub)
    expect((await selectReference('epub-publishing-narrative'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-publishing-narrative').map(ch => ch.title)).toEqual([
      'Arrival', 'Tide',
    ])
  })

  it('拆解参考书 EPUB 保留单文档显式 HTML 问号章标题并继续拒拆普通段落问句', async () => {
    const singleDocZhQuestionEpub = buildStandardEpub(
      {
        'book.xhtml': '<html><head><title>断碑录</title></head><body><h1>第1章 开头</h1><p>正文一。</p><h1>第2章 谁在那里？</h1><p>正文二。</p></body></html>',
      },
      ['book.xhtml'],
    )
    choose('单文档中文问号标题.epub', singleDocZhQuestionEpub)
    expect((await selectReference('epub-single-doc-zh-q'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-single-doc-zh-q').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '开头', content: '正文一。' },
      { src: 2, title: '谁在那里？', content: '正文二。' },
    ])

    const singleDocEnQuestionEpub = buildStandardEpub(
      {
        'book.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1>One</h1><p>First body.</p><h2>Chapter 2 Where?</h2><p>Second body.</p></body></html>',
      },
      ['book.xhtml'],
    )
    choose('单文档英文问号标题.epub', singleDocEnQuestionEpub)
    expect((await selectReference('epub-single-doc-en-q'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-single-doc-en-q').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: 'One', content: 'First body.' },
      { src: 2, title: 'Where?', content: 'Second body.' },
    ])

    const proseThenExplicitHeadingEpub = buildStandardEpub(
      {
        'book.xhtml': '<html><head><title>第1章 开头</title></head><body><h1>开头</h1><p>第2章 谁在那里？</p><p>她轻声问了一句。</p><h2>第2章 谁在那里？</h2><p>第二章正文。</p></body></html>',
      },
      ['book.xhtml'],
    )
    choose('段落问句后再遇显式标题.epub', proseThenExplicitHeadingEpub)
    expect((await selectReference('epub-prose-then-h2-q'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-prose-then-h2-q').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '开头', content: '第2章 谁在那里？\n\n她轻声问了一句。' },
      { src: 2, title: '谁在那里？', content: '第二章正文。' },
    ])

    const paragraphQuestionNotSplitEpub = buildStandardEpub(
      {
        'ch1.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1>One</h1><p>First body.</p><p>Chapter 2 Where?</p><p>She wondered aloud.</p></body></html>',
        'ch2.xhtml': '<html><head><title>第1章 开头</title></head><body><h1>第1章 开头</h1><p>正文一。</p><p>第2章 到底在哪里？</p><p>她低头翻看。</p></body></html>',
      },
      ['ch1.xhtml', 'ch2.xhtml'],
    )
    choose('普通段落问句不拆.epub', paragraphQuestionNotSplitEpub)
    expect((await selectReference('epub-paragraph-q-no-split'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-paragraph-q-no-split').map(ch => ({ title: ch.title, content: ch.content }))).toEqual([
      { title: 'One', content: 'First body.\n\nChapter 2 Where?\n\nShe wondered aloud.' },
      { title: '开头', content: '正文一。\n\n第2章 到底在哪里？\n\n她低头翻看。' },
    ])

    const headProseBeforeLaterHeadingEpub = buildStandardEpub(
      {
        'ch5.xhtml': '<html><head><title>Chapter 5 Arrival</title></head><body><p>Rain fell.</p><h2>Chapter 6 Departure</h2><p>Sun rose.</p></body></html>',
      },
      ['ch5.xhtml'],
    )
    choose('首章正文在后章标题前.epub', headProseBeforeLaterHeadingEpub)
    expect((await selectReference('epub-head-prose-before-later'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-head-prose-before-later').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 5, title: 'Arrival', content: 'Rain fell.' },
      { src: 6, title: 'Departure', content: 'Sun rose.' },
    ])

    const separatorEnTitleAndQuotedCoverEpub = buildStandardEpub(
      {
        'cover.xhtml': '<html><head><title>旧书</title></head><body><h1>旧书</h1><p>他读到“如有雷同，纯属巧合”时忽然停下了脚步，因为这书里写的每一件事情都和他昨天的经历一模一样。</p></body></html>',
        'ch5.xhtml': '<html><head><title>《海》_Chapter 5 Arrival</title></head><body><h1>Arrival</h1><p>Rain fell.</p></body></html>',
      },
      ['cover.xhtml', 'ch5.xhtml'],
    )
    choose('分隔符英文标题与引语扉页.epub', separatorEnTitleAndQuotedCoverEpub)
    expect((await selectReference('epub-sep-en-quoted-cover'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-sep-en-quoted-cover').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: '旧书', content: '旧书\n\n他读到“如有雷同，纯属巧合”时忽然停下了脚步，因为这书里写的每一件事情都和他昨天的经历一模一样。' },
      { src: 5, title: 'Arrival', content: 'Rain fell.' },
    ])

    expect(parseReferenceChapters('第5章 开场\n\n第一段。\n\n第6章 你是谁？\n\n第二段。', '第5章 开场', 10, { sourceKind: 'epub' }).map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 5, title: '开场', content: '第一段。' },
      { number: 6, title: '你是谁？', content: '第二段。' },
    ])

    const paragraphStyledMultiChapterEpub = buildStandardEpub(
      {
        'ch5.xhtml': '<html><head><title>第5章 开场</title></head><body><p class="title">第5章 开场</p><p>第一段。</p><p class="title">第6章 你是谁？</p><p>第二段。</p></body></html>',
        'ch7.xhtml': '<html><head><title>第7章 尾声</title></head><body><p class="title">第7章 尾声</p><p>第一段。</p><p>第9章 跳号问句？</p><p>她没有回答。</p></body></html>',
      },
      ['ch5.xhtml', 'ch7.xhtml'],
    )
    choose('段落样式多章问号标题.epub', paragraphStyledMultiChapterEpub)
    expect((await selectReference('epub-paragraph-styled-q-multi'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-paragraph-styled-q-multi').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 5, title: '开场', content: '第一段。' },
      { src: 6, title: '你是谁？', content: '第二段。' },
      { src: 7, title: '尾声', content: '第一段。\n\n第9章 跳号问句？\n\n她没有回答。' },
    ])
  })

  it('导入我的原稿严守原稿守恒契约：含 titlepage.xhtml 的 EPUB 交由作者核对，不静默丢弃扉页或其中正文', async () => {
    choose('断碑录-原稿.epub', standardEpub)
    const selected = await invoke('dialog:select-novel-files', {
      runId: 'epub-author-standard',
      purpose: 'author-manuscript',
      locale: 'zh-CN',
      expectedProjectPath: projectRoot,
    }, session)
    expect(selected?.success).toBe(true)
    const initial = await invoke('db:import-run-author-preview', selected!.inspection!.inspectionId, projectRoot)
    const front = initial.choices?.find(choice => choice.kind === 'front')
    expect(front).toBeDefined()
    expect(initial.requiresDecision).toBe(true)
    expect(initial.newChapterNumbers).toEqual([1, 2, 3])
    const skipped = await invoke('db:import-run-author-preview', selected!.inspection!.inspectionId, projectRoot, [
      { id: front!.id, action: 'skip' },
    ])
    expect(skipped.classification).toBe('ready')
    expect(skipped.requiresDecision).toBeFalsy()
    expect(skipped.chapters.map(ch => ({ number: ch.number, title: ch.title }))).toEqual([
      { number: 1, title: '碑裂' },
      { number: 2, title: '潮生' },
      { number: 3, title: '归航' },
    ])
    const inspected = importInspectionStore.peek(selected!.inspection!.inspectionId, sender.id)
    expect(inspected.chapters.map(ch => ch.content)).toEqual([
      '正文一，风吹过断碑。',
      '正文二，江水漫上石阶。',
      '正文三，灯火照见河面。',
    ])

    const proseInTitlepageEpub = buildStandardEpub(
      {
        'titlepage.xhtml': '<html><head><title>断碑录</title></head><body><h1>卷首语</h1><p>十年前的那个雨夜，旧书楼烧成了灰烬。</p></body></html>',
        'ch1.xhtml': '<html><head><title>第1章 碑裂</title></head><body><h1>碑裂</h1><p>正文一。</p></body></html>',
      },
      ['titlepage.xhtml', 'ch1.xhtml'],
    )
    choose('扉页正文原稿.epub', proseInTitlepageEpub)
    const proseSelected = await invoke('dialog:select-novel-files', {
      runId: 'epub-author-titlepage-prose',
      purpose: 'author-manuscript',
      locale: 'zh-CN',
      expectedProjectPath: projectRoot,
    }, session)
    expect(proseSelected?.success).toBe(true)
    const prosePreview = await invoke('db:import-run-author-preview', proseSelected!.inspection!.inspectionId, projectRoot)
    const proseFront = prosePreview.choices?.find(choice => choice.kind === 'front')
    expect(proseFront?.excerpt).toContain('十年前的那个雨夜')
    const kept = await invoke('db:import-run-author-preview', proseSelected!.inspection!.inspectionId, projectRoot, [
      { id: proseFront!.id, action: 'keep' },
    ])
    expect(kept.classification).toBe('ready')
    expect(importInspectionStore.peek(proseSelected!.inspection!.inspectionId, sender.id).chapters[0]?.content).toContain('十年前的那个雨夜')
  })
})

describe('拆解参考书无损往返书童带大纲纯文本 TXT（#1636）', () => {
  const txtWithChapteredOutline = [
    '断碑录',
    '======',
    '',
    '情节大纲',
    '',
    '第1章：雨夜残拓',
    '沈砚在雨夜收到半块断碑拓片，发现与十年前旧港失踪案有关。',
    '',
    '第2章：水下三响',
    '潜入旧闸口寻找暗格，水底传来三声沉闷的敲击。',
    '',
    '第3章：兽腹暗纹',
    '破译青铜兽腹刻痕，指向沉船档案。',
    '',
    '======',
    '',
    '第1章 雨夜叩门声',
    '',
    '雨点砸在青石瓦片上，门外传来三声急促的叩门。',
    '',
    '第2章 水下三下板',
    '',
    '水底浑浊不堪，锈蚀的铜环在暗流里发出闷响。',
    '',
    '第3章 兽腹下的三响',
    '',
    '火折子亮起，照出青铜兽腹上深浅不一的刻痕。',
    '',
  ].join('\n')

  it.each([
    ['拆解参考书', { styleOnly: false }],
    ['只学文风', { styleOnly: true }],
  ] as const)('%s 导入带分章大纲的书童导出 TXT 零伪章、零大纲污染且章号 1..3 严格一致', async (label, options) => {
    choose(`断碑录-带大纲-${label}.txt`, txtWithChapteredOutline)
    if (!options.styleOnly) {
      const sample = await invoke('dialog:select-style-sample-file', projectRoot, session)
      expect(sample?.success).toBe(true)
      expect(sample?.chapterCount).toBe(3)
      expect(sample?.chapterTitles).toEqual(['雨夜叩门声', '水下三下板', '兽腹下的三响'])
      expect(sample?.sampleTexts?.[0]).toBe('雨夜叩门声\n雨点砸在青石瓦片上，门外传来三声急促的叩门。')
    }

    const result = await selectReference(`txt-with-outline-${label}`, options)
    expect(result?.success).toBe(true)
    expect(result?.preparation?.inspection?.chapterCount).toBe(3)
    expect(result?.preparation?.inspection?.preview).toEqual([
      { number: 1, title: '雨夜叩门声', wordCount: countDraftUnits('雨点砸在青石瓦片上，门外传来三声急促的叩门。'), targetStatus: 'new' },
      { number: 2, title: '水下三下板', wordCount: countDraftUnits('水底浑浊不堪，锈蚀的铜环在暗流里发出闷响。'), targetStatus: 'new' },
      { number: 3, title: '兽腹下的三响', wordCount: countDraftUnits('火折子亮起，照出青铜兽腹上深浅不一的刻痕。'), targetStatus: 'new' },
    ])
    reopen()
    expect(persistedReferenceChapters(`txt-with-outline-${label}`)).toEqual([
      { number: 1, src: 1, title: '雨夜叩门声', wordCount: countDraftUnits('雨点砸在青石瓦片上，门外传来三声急促的叩门。'), content: '雨点砸在青石瓦片上，门外传来三声急促的叩门。' },
      { number: 2, src: 2, title: '水下三下板', wordCount: countDraftUnits('水底浑浊不堪，锈蚀的铜环在暗流里发出闷响。'), content: '水底浑浊不堪，锈蚀的铜环在暗流里发出闷响。' },
      { number: 3, src: 3, title: '兽腹下的三响', wordCount: countDraftUnits('火折子亮起，照出青铜兽腹上深浅不一的刻痕。'), content: '火折子亮起，照出青铜兽腹上深浅不一的刻痕。' },
    ])
  })

  it('兼容中文补标题、英文 Story Outline、BOM+CRLF、章号书名、问号首章与正文内等号分隔线', () => {
    const freeformZh = '盐湖\n====\n\n故事大纲\n\n三幕：抵达、追查、风暴前夜。\n\n====\n\n第1章 远航\n\n正文一。\n\n第2章 归帆\n\n正文二。\n\n'
    expect(splitReferenceText(freeformZh, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '远航', content: '正文一。' },
      { number: 2, title: '归帆', content: '正文二。' },
    ])

    const enWithOutline = [
      'Dark Harbor',
      '='.repeat('Dark Harbor'.length * 2),
      '',
      'Story Outline',
      '',
      'Chapter 1: Rain',
      'Summary one.',
      '',
      '='.repeat('Dark Harbor'.length * 2),
      '',
      'Chapter 1 Arrival',
      '',
      'Rain hit the pier.',
      '',
      'Chapter 2 Ebb',
      '',
      'The tide pulled back.',
      '',
    ].join('\n')
    expect(parseReferenceChapters(enWithOutline, 'Dark Harbor.txt', 10, { sourceKind: 'text' }).map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: 'Arrival', content: 'Rain hit the pier.' },
      { number: 2, title: 'Ebb', content: 'The tide pulled back.' },
    ])

    const bomCrlfNumberedBook = '\ufeff第1章 失踪\r\n============\r\n\r\n故事大纲\r\n\r\n第1章：梗概\r\n大纲内容。\r\n\r\n============\r\n\r\n第1章 序幕\r\n\r\n正文一。\r\n\r\n第2章 暗潮\r\n\r\n正文二。\r\n'
    expect(splitReferenceText(bomCrlfNumberedBook, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '序幕', content: '正文一。' },
      { number: 2, title: '暗潮', content: '正文二。' },
    ])

    const bodyContainsEqualsRule = [
      '断碑录', '======', '', '故事大纲', '', '梗概一。', '', '======', '',
      '第1章 谁在那里？', '', '门外有人低语。', '', '======', '', '第2章 真相', '', '真相水落石出。',
    ].join('\n')
    expect(splitReferenceText(bodyContainsEqualsRule, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '谁在那里？', content: '门外有人低语。\n\n======' },
      { number: 2, title: '真相', content: '真相水落石出。' },
    ])
  })

  it('绝不误伤缺少闭合等号、等号不等长、非大纲开篇正文、Setext 下划线或前置楔子的普通第三方 TXT', () => {
    const noClosingRule = '断碑录\n======\n\n故事大纲\n\n主角追查十年旧案。\n\n第1章 归来\n\n正文一。'
    expect(splitReferenceText(noClosingRule, 10, true).chapters[0]?.content).toContain('主角追查十年旧案。')

    const mismatchedLength = '断碑录\n======\n\n故事大纲\n\n主角追查十年旧案。\n\n========\n\n第1章 归来\n\n正文一。'
    expect(splitReferenceText(mismatchedLength, 10, true).chapters[0]?.content).toContain('主角追查十年旧案。')

    const thirdPartyArbitraryEquals = '普通书名\n=====\n\n故事大纲\n\n主角追查十年旧案。\n\n=====\n\n第1章 归来\n\n正文一。'
    expect(splitReferenceText(thirdPartyArbitraryEquals, 10, true).chapters[0]?.content).toContain('主角追查十年旧案。')

    const nonOutlineProseBetweenRules = '断碑录\n======\n\n十年前的雨夜，旧书楼烧成了灰烬。\n\n======\n\n第1章 归来\n\n正文一。'
    expect(splitReferenceText(nonOutlineProseBetweenRules, 10, true).chapters[0]?.content).toContain('十年前的雨夜，旧书楼烧成了灰烬。')

    const setextUnderline = '断碑录\n======\n\n故事大纲\n======\n\n第1章 归来\n\n正文一。'
    expect(splitReferenceText(setextUnderline, 10, true).chapters[0]?.content).toContain('故事大纲')

    const prologueAfterFirstRule = '断碑录\n======\n\n故事大纲\n\n简介。\n\n======\n\n楔子真实正文。\n\n======\n\n第1章 归来\n\n正文一。'
    expect(splitReferenceText(prologueAfterFirstRule, 10, true).chapters[0]?.content).toContain('楔子真实正文。')

    const oversizedTxtWithOutline = `断碑录\n======\n\n情节大纲\n\n第1章：梗概\n大纲。\n\n======\n\n${Array.from({ length: 2000 }, (_, i) => `第${i + 1}章 标题\n\n正文。\n\n`).join('')}`
    expect(() => splitReferenceText(oversizedTxtWithOutline, 3, true)).toThrow('IMPORT_CHAPTER_COUNT_EXCEEDED')
  })

  it('导入我的原稿导回含分章大纲的书童导出 TXT 无重复第 1 章冲突且正文纯净', async () => {
    const sections = manuscriptSections([{ sourceIndex: 0, title: '断碑录', content: txtWithChapteredOutline }])
    const frontSections = sections.filter(section => section.choice.kind === 'front')
    expect(frontSections).toHaveLength(1)
    expect(frontSections[0]!.source).toContain('情节大纲')
    expect(frontSections[0]!.source).toContain('第1章：雨夜残拓')
    const initial = composeManuscript(sections)
    expect(initial.choices.some(choice => choice.problem === 'duplicate')).toBe(false)
    expect(initial.chapters.map(ch => ({ number: ch.number, title: ch.title }))).toEqual([
      { number: 1, title: '雨夜叩门声' },
      { number: 2, title: '水下三下板' },
      { number: 3, title: '兽腹下的三响' },
    ])

    const skipped = composeManuscript(sections, [{ id: frontSections[0]!.choice.id, action: 'skip' }])
    expect(skipped.choices.some(choice => choice.requiresDecision || choice.problem)).toBe(false)
    expect(skipped.chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '雨夜叩门声', content: '雨点砸在青石瓦片上，门外传来三声急促的叩门。' },
      { number: 2, title: '水下三下板', content: '水底浑浊不堪，锈蚀的铜环在暗流里发出闷响。' },
      { number: 3, title: '兽腹下的三响', content: '火折子亮起，照出青铜兽腹上深浅不一的刻痕。' },
    ])

    const asMaterial = composeManuscript(sections, [{ id: frontSections[0]!.choice.id, action: 'material' }])
    expect(asMaterial.materials.get(frontSections[0]!.choice.id)).toContain('第1章：雨夜残拓')
    expect(asMaterial.chapters[0]?.content).toBe('雨点砸在青石瓦片上，门外传来三声急促的叩门。')

    const legacySections = manuscriptSections([{ sourceIndex: 0, title: '断碑录', content: txtWithChapteredOutline }], true)
    const legacyChoices = legacySections.filter(({ choice }) => choice.kind === 'front').map(({ choice }) => ({ id: choice.id, action: 'keep' as const }))
    const legacyComposed = composeManuscript(legacySections, legacyChoices, { prependToFirst: true })
    expect(legacyComposed.choices.some(choice => choice.problem === 'duplicate')).toBe(false)
    expect(legacyComposed.chapters.map(ch => ch.number)).toEqual([1, 2, 3])

    const singleWeakChapterWithOutline = [
      '第1章 失踪',
      '============',
      '',
      '情节大纲',
      '',
      '第1章：雨夜残拓',
      '大纲内容。',
      '',
      '============',
      '',
      '第1章 谁在那里？',
      '',
      '正文一。',
    ].join('\n')
    const singleSections = manuscriptSections([{ sourceIndex: 0, title: '第1章 失踪', number: 1, content: singleWeakChapterWithOutline }])
    const singleFront = singleSections.find(section => section.choice.kind === 'front')
    expect(singleFront).toBeDefined()
    const singleSkipped = composeManuscript(singleSections, [{ id: singleFront!.choice.id, action: 'skip' }])
    expect(singleSkipped.choices.some(choice => choice.problem === 'duplicate')).toBe(false)
    expect(singleSkipped.chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '谁在那里？', content: '正文一。' },
    ])

    choose('断碑录-作者原稿回导.txt', txtWithChapteredOutline)
    const selected = await invoke('dialog:select-novel-files', {
      runId: 'author-txt-outline-roundtrip',
      purpose: 'author-manuscript',
      locale: 'zh-CN',
      expectedProjectPath: projectRoot,
    }, session)
    expect(selected?.success).toBe(true)
    const preview = await invoke('db:import-run-author-preview', selected!.inspection!.inspectionId, projectRoot)
    expect(preview.choices?.some(choice => choice.problem === 'duplicate')).toBe(false)
    const previewFront = preview.choices?.find(choice => choice.kind === 'front')
    expect(previewFront).toBeDefined()
    const ready = await invoke('db:import-run-author-preview', selected!.inspection!.inspectionId, projectRoot, [
      { id: previewFront!.id, action: 'skip' },
    ])
    expect(ready.classification).toBe('ready')
    expect(ready.requiresDecision).toBeFalsy()
    expect(ready.chapters.map(ch => ({ number: ch.number, title: ch.title }))).toEqual([
      { number: 1, title: '雨夜叩门声' },
      { number: 2, title: '水下三下板' },
      { number: 3, title: '兽腹下的三响' },
    ])
    expect(importInspectionStore.peek(selected!.inspection!.inspectionId, sender.id).chapters.map(ch => ch.content))
      .toEqual([
        '雨点砸在青石瓦片上，门外传来三声急促的叩门。',
        '水底浑浊不堪，锈蚀的铜环在暗流里发出闷响。',
        '火折子亮起，照出青铜兽腹上深浅不一的刻痕。',
      ])

    const paddedNumberedBannerTxt = ' 第1章 失踪 \n================\n\n第1章 序幕\n\n正文一。\n\n'
    expect(splitReferenceText(paddedNumberedBannerTxt, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '序幕', content: '正文一。' },
    ])
    const paddedSingleExportTxt = ' 断碑录 \n==========\n\n第1章 序幕\n\n正文一。\n\n'
    expect(splitReferenceText(paddedSingleExportTxt, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '序幕', content: '正文一。' },
    ])
    const paddedSections = manuscriptSections([{ sourceIndex: 0, title: '断碑录', content: paddedSingleExportTxt }])
    const paddedFront = paddedSections.find(section => section.choice.kind === 'front')
    expect(paddedFront).toBeDefined()
    const paddedComposed = composeManuscript(paddedSections, [{ id: paddedFront!.choice.id, action: 'skip' }])
    expect(paddedComposed.chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '序幕', content: '正文一。' },
    ])
  })

  it('不吞掉非书童参考书开篇正文配任意等号分隔线，单章回退也绝不返吐已剥离的导出横幅与大纲', async () => {
    const openingWithShortEquals = 'A long time ago, we lived here.\n===\n\nChapter 1\nAnd so it began.'
    expect(splitReferenceText(openingWithShortEquals, 10, true).chapters.map(ch => ({
      number: ch.number,
      title: ch.title,
      content: ch.content,
    }))).toEqual([
      { number: 1, title: 'Chapter 1', content: 'A long time ago, we lived here.\n===\n\nAnd so it began.' },
    ])
    expect(parseReferenceChapters(openingWithShortEquals, 'story.txt', 10, { sourceKind: 'text' }).map(ch => ({
      number: ch.number,
      title: ch.title,
      content: ch.content,
    }))).toEqual([
      { number: 1, title: 'Chapter 1', content: 'A long time ago, we lived here.\n===\n\nAnd so it began.' },
    ])

    const openingWithShortEqualsAndBlank = '十年前我们住在这里。\n===\n\n第1章 归来\n\n正文一。'
    expect(splitReferenceText(openingWithShortEqualsAndBlank, 10, true).chapters[0]?.content).toContain('十年前我们住在这里。')

    const matchingEqualsWithoutBlankAfterHeading = '前记\n====\n\n第1章 开始\n正文第一句。'
    expect(splitReferenceText(matchingEqualsWithoutBlankAfterHeading, 10, true).chapters[0]?.content).toContain('前记')
  })

  it('单章回退绝不返吐已被剥离的书童导出横幅与大纲，普通单章纯文本保持原样', async () => {
    const mergedMdPrologueOnly = [
      '# 断碑录',
      '',
      '> 玄幻 · 青年',
      '',
      '---',
      '',
      '# 情节大纲',
      '',
      '大纲内容不应混入正文。',
      '',
      '---',
      '',
      '# 序章 雾夜',
      '',
      '十年前的雨夜，雾钟沉入海底。',
      '',
      '---',
      '',
    ].join('\n')
    const parsedMergedFallback = parseReferenceChapters(mergedMdPrologueOnly, '断碑录', 10, { sourceKind: 'text' })
    expect(parsedMergedFallback).toEqual([
      {
        number: 1,
        title: '断碑录',
        content: '# 序章 雾夜\n\n十年前的雨夜，雾钟沉入海底。',
        wordCount: countDraftUnits('# 序章 雾夜\n\n十年前的雨夜，雾钟沉入海底。'),
      },
    ])

    choose('断碑录-仅序章.md', mergedMdPrologueOnly)
    const sample = await invoke('dialog:select-style-sample-file', projectRoot, session)
    expect(sample?.success).toBe(true)
    expect(sample?.sampleText).toBe('# 序章 雾夜\n\n十年前的雨夜，雾钟沉入海底。')

    const txtOutlineWeakEmptyFallback = [
      '断碑录',
      '======',
      '',
      '情节大纲',
      '',
      '大纲内容不应混入正文。',
      '',
      '======',
      '',
      '第1章 谁在那里？',
      '',
    ].join('\n')
    expect(parseReferenceChapters(txtOutlineWeakEmptyFallback, '断碑录', 10, { sourceKind: 'text' })).toEqual([
      {
        number: 1,
        title: '断碑录',
        content: '第1章 谁在那里？',
        wordCount: countDraftUnits('第1章 谁在那里？'),
      },
    ])

    const plainSingle = '普通单章纯文本，没有任何标题或横幅。'
    expect(parseReferenceChapters(plainSingle, '随笔', 10, { sourceKind: 'text' })).toEqual([
      { number: 1, title: '随笔', content: plainSingle, wordCount: countDraftUnits(plainSingle) },
    ])
  })

  it('拆解参考书 EPUB 遇到未闭合 HTML 标题标签时不污染后续正文问句拆章', async () => {
    const unclosedH1Epub = buildStandardEpub(
      {
        'ch1.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1>Chapter 1 One<p>First body.</p><p>Chapter 2 Where?</p><p>She wondered aloud.</p></body></html>',
      },
      ['ch1.xhtml'],
    )
    choose('未闭合标题.epub', unclosedH1Epub)
    expect((await selectReference('epub-unclosed-h1'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-unclosed-h1').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: 'One', content: 'First body.\n\nChapter 2 Where?\n\nShe wondered aloud.' },
    ])

    const mismatchedClosingEpub = buildStandardEpub(
      {
        'ch1.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1>Chapter 1 One<br/>First body.<br/>Chapter 2 Where?</h2><p>She wondered.</p></body></html>',
      },
      ['ch1.xhtml'],
    )
    choose('错配闭合标题.epub', mismatchedClosingEpub)
    expect((await selectReference('epub-mismatched-h1'))?.success).toBe(true)
    expect(persistedReferenceChapters('epub-mismatched-h1').map(ch => ({ src: ch.src, title: ch.title, content: ch.content }))).toEqual([
      { src: 1, title: 'One', content: 'First body.\nChapter 2 Where?\n\nShe wondered.' },
    ])
  })
})
