import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

type IpcHandler = (...args: unknown[]) => Promise<unknown>

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  showOpenDialog: vi.fn(),
}))

vi.mock('electron', async () => {
  const { shownSelectionFailure } = await import('./shown-selection-failure')
  return {
  app: { getLocale: () => 'zh-CN' },
  dialog: { showOpenDialog: mocks.showOpenDialog },
  ipcMain: {
    handle: vi.fn((channel: string, handler: IpcHandler) => {
      mocks.handlers.set(channel, shownSelectionFailure(handler))
    }),
  },
  }
})

import { registerImportController } from '../import-controller'
import { createSecureFileSystem, type WindowsSafeFileSystem } from '../../security/windows-safe-file-system'
import { nodeTestSecureFileSystem } from '../../../test/helpers/node-test-secure-file-system'
import { READ_FAILURE_TEXT } from '../../../test/helpers/external-file-read-codes'
import { ExternalFileGrantService } from '../../services/external-file-grant-service'
import { ImportInspectionStore } from '../../services/import-inspection-store'
import { storedZip } from '../../services/__tests__/epub-test-fixture'
import { countDraftUnits } from '../../../src/shared/draft-units'

const UV_FS_O_EXLOCK = 0x10000000
const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-import-secure-'))
let grants: ExternalFileGrantService
let inspections: ImportInspectionStore
let nextGrantId = 0

function register(
  fileSystem: WindowsSafeFileSystem = nodeTestSecureFileSystem,
  fileIdentity = (filePath: string) => ({ canonicalLocation: filePath }),
  limits: { maxSourceFiles?: number; maxChapters?: number; maxTotalBytes?: number } = {},
) {
  registerImportController(
    fileSystem,
    fileIdentity,
    limits,
    grants,
    inspections,
    Buffer.alloc(32, 42),
  )
}

function handler(channel: string): IpcHandler {
  const registered = mocks.handlers.get(channel)
  if (!registered) throw new Error(`Missing IPC handler: ${channel}`)
  return registered
}

function event() {
  return { sender: { id: 29, once: vi.fn() } }
}

function boundedReader(contents: Record<string, string>) {
  const decodedFiles: string[] = []
  const readText = vi.fn(async (
    capability: { relativePath: string },
    maxBytes = Number.POSITIVE_INFINITY,
  ) => {
    const content = contents[capability.relativePath] ?? ''
    if (Buffer.byteLength(content, 'utf8') > maxBytes) {
      throw new Error('SECURE_FS_FILE_TOO_LARGE')
    }
    decodedFiles.push(capability.relativePath)
    return content
  })
  const fileSystem = {
    readText,
    renameWithoutReplacing: vi.fn(),
    writeTextAtomically: vi.fn(),
    mkdir: vi.fn(),
    exists: vi.fn(),
    listDirectory: vi.fn(),
  } as unknown as WindowsSafeFileSystem
  return { fileSystem, readText, decodedFiles }
}

describe('novel import external-file capability', () => {
  beforeEach(() => {
    mocks.handlers.clear()
    mocks.showOpenDialog.mockReset()
    nextGrantId = 0
    grants = new ExternalFileGrantService({ newGrantId: () => `import-grant-${++nextGrantId}` })
    inspections = new ImportInspectionStore()
    register()
  })

  afterAll(() => {
    fs.rmSync(temporaryRoot, { recursive: true, force: true })
  })

  it('still imports a normal user-selected text file through the secure reader', async () => {
    const selected = path.join(temporaryRoot, 'normal.txt')
    fs.writeFileSync(selected, '第1章 开始\n正常内容', 'utf8')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] })

    const result = await handler('dialog:select-novel-files')(event())
    expect(result).toMatchObject({
      success: true,
      inspection: {
        chapterCount: 1,
        totalWords: '正常内容'.length,
        preview: [{ number: 1 }],
      },
    })
    expect(JSON.stringify(result)).not.toContain('正常内容')
    expect(JSON.stringify(result)).not.toContain(temporaryRoot)
    expect(JSON.stringify(result)).not.toContain('dev:')
    expect(JSON.stringify(result)).not.toContain('grantId')
    expect(JSON.stringify(result)).not.toContain('canonicalLocation')
    expect(JSON.stringify(result)).not.toContain('fileIdentity')
    expect(grants.activeCount()).toBe(0)
    expect(inspections.activeCount()).toBe(1)
  })

  it('reads EPUB bytes and splits multiple chapter headings inside one spine document', async () => {
    const selected = path.join(temporaryRoot, '长篇参考.epub')
    const archive = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package><manifest>
        <item id="novel" href="novel.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="novel"/></spine></package>`,
      'novel.xhtml': `<html><body>
        <h1>第一章 雨夜</h1><p>雨落长安，陆云飞归来。</p>
        <h1>第二章 重逢</h1><p>Café 中，她听见旧日歌声。</p>
        </body></html>`,
    })
    fs.writeFileSync(selected, archive)
    const readBytes = vi.fn(async () => archive)
    const readText = vi.fn(async () => { throw new Error('EPUB must not be decoded as plain UTF-8') })
    const fileSystem = {
      readBytes,
      readText,
      renameWithoutReplacing: vi.fn(),
      writeTextAtomically: vi.fn(),
      mkdir: vi.fn(),
      exists: vi.fn(),
      listDirectory: vi.fn(),
    } as WindowsSafeFileSystem
    mocks.handlers.clear()
    register(fileSystem, filePath => ({ canonicalLocation: filePath }))
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] })

    const result = await handler('dialog:select-novel-files')(event())

    expect(mocks.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({
      filters: expect.arrayContaining([
        expect.objectContaining({ extensions: expect.arrayContaining(['epub']) }),
      ]),
    }))
    expect(readBytes).toHaveBeenCalledOnce()
    expect(readText).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      success: true,
      inspection: {
        sourceCount: 1,
        chapterCount: 2,
        totalWords: countDraftUnits('雨落长安，陆云飞归来。')
          + countDraftUnits('Café 中，她听见旧日歌声。'),
        preview: [
          { number: 1, title: '雨夜' },
          { number: 2, title: '重逢' },
        ],
      },
    })
    expect(JSON.stringify(result)).not.toContain('雨落长安')
    expect(grants.activeCount()).toBe(0)
  })

  it.each([
    {
      fileName: 'damaged.epub',
      archive: Buffer.from('not a zip archive'),
      error: '没有导入，EPUB 读不出正文。请换文件或转成 .txt。',
    },
    {
      fileName: 'protected.epub',
      archive: storedZip({
        'META-INF/encryption.xml': `<encryption xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
          <enc:EncryptedData>
            <enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/>
            <enc:CipherData><enc:CipherReference URI="chapter.xhtml"/></enc:CipherData>
          </enc:EncryptedData>
        </encryption>`,
        'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
        'book.opf': `<package><manifest>
          <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>
          </manifest><spine><itemref idref="chapter"/></spine></package>`,
        'chapter.xhtml': '<html><body><p>Encrypted placeholder</p></body></html>',
      }),
      error: '这个 EPUB 有加密保护，请换没加密的或用文本文件。',
    },
  ])('shows a safe actionable error for $fileName', async ({ fileName, archive, error }) => {
    const selected = path.join(temporaryRoot, fileName)
    fs.writeFileSync(selected, archive)
    const fileSystem = {
      readBytes: vi.fn(async () => archive),
      readText: vi.fn(),
      renameWithoutReplacing: vi.fn(),
      writeTextAtomically: vi.fn(),
      mkdir: vi.fn(),
      exists: vi.fn(),
      listDirectory: vi.fn(),
    } as WindowsSafeFileSystem
    mocks.handlers.clear()
    register(fileSystem, filePath => ({ canonicalLocation: filePath }))
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] })

    await expect(handler('dialog:select-novel-files')(event())).resolves.toEqual({
      success: false,
      error,
    })
    expect(grants.activeCount()).toBe(0)
  })

  it('rejects duplicate author chapter numbers with an actionable localized message', async () => {
    const first = path.join(temporaryRoot, 'author-a.txt')
    const second = path.join(temporaryRoot, 'author-b.txt')
    const firstContent = '第1章 开始\n第一份正文'
    const secondContent = '第1章 重复\n第二份正文'
    fs.writeFileSync(first, firstContent, 'utf8')
    fs.writeFileSync(second, secondContent, 'utf8')
    const { fileSystem, readText } = boundedReader({
      'author-a.txt': firstContent,
      'author-b.txt': secondContent,
    })
    mocks.handlers.clear()
    register(fileSystem, filePath => ({ canonicalLocation: filePath }))
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [first, second] })

    await expect(handler('dialog:select-novel-files')(event(), 'author-manuscript')).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/重复的第 1 章/),
    })
    expect(readText).toHaveBeenCalledTimes(2)
    expect(inspections.activeCount()).toBe(0)
    expect(grants.activeCount()).toBe(0)
  })

  it.each([
    ['雨城 第0章 雨夜.txt', '雨城 第1章 晨曦.txt', '暂不支持序章'],
    ['雨城 第1章 晨曦.txt', '雨城 第2章 的士司机.txt', [1, 2]],
    ['雨城 第11章 晨曦.md', '雨城 第12章 的士司机.md', [11, 12]],
    ['雨城 第2章 的确如此.txt', '雨城 第2章 晨曦.txt', '重复的第 2 章'],
    ['雨城 第0章 的士司机.txt', '雨城 第2章 车站.txt', '暂不支持序章'],
    ['雨城第0章 的士司机.txt', '雨城第1章 车站.txt', '暂不支持序章'],
    ['[雨城 第0章 的士司机].md', '[雨城 第1章 车站].md', '暂不支持序章'],
    ['雨城 序章 的确如此.txt', '雨城 第1章 车站.txt', '暂不支持序章'],
    ['《第12章》雨城 第0章 的士司机.txt', '《第12章》雨城 第1章 黎明.txt', '暂不支持序章'],
    ['[雨城 第0章 的士司机] 第12章 天亮了.txt', '[雨城 第1章 的士司机] 第13章 天亮了.txt', [12, 13]],
    ['Book Chapter 1 序章.txt', 'Book Chapter 2 终章.txt', [1, 2]],
    ['《第 12 章》第1章 晨曦.txt', '《第 12 章》第2章 黄昏.txt', [1, 2]],
    ['01-《第 12 章》第1章 晨曦.txt', '02-《第 12 章》第2章 黄昏.txt', [1, 2]],
    ['01-《第12章》第1章.txt', '02-《第12章》第1章.txt', '重复的第 1 章'],
    ['Rain City Chapter 1.txt', 'Rain City Chapter 2.txt', [1, 2]],
    ['Rain City Chapter 0.txt', 'Rain City Chapter 1.txt', '暂不支持序章'],
    ['01-Rain City Chapter 0.txt', '02-Rain City Chapter 1.txt', '暂不支持序章'],
    ['01_Rain City Prologue.txt', '02_Rain City Chapter 1.txt', '暂不支持序章'],
    ['Vol 1 Chapter 3 (final).txt', 'Vol 2 Chapter 4 (final).txt', [3, 4]],
    ['rain city chapter 0.txt', 'rain city chapter 1.txt', '暂不支持序章'],
    ['rain city chapter 2.txt', 'rain city chapter 12.txt', [2, 12]],
    ['Book Title Prologue.txt', 'Book Title Chapter 1.txt', '暂不支持序章'],
    ['第 1 章 雷鸣.txt', '第 1 章 晨曦.txt', '重复的第 1 章'],
    ['雨城第0章雨夜.txt', '雨城第1章晨曦.txt', '暂不支持序章'],
    ['《第0章雨夜》.txt', '第1章晨曦.txt', '暂不支持序章'],
    ['《第 5 章》第2章 晨曦.txt', '《第 6 章》第2章 黄昏.txt', '重复的第 2 章'],
    ['《第12章 晨曦》.txt', '《第12章 黄昏》.txt', '重复的第 12 章'],
    ['《第0章 序》.txt', '《第1章 晨曦》.txt', '暂不支持序章'],
  ] as const)('作者多文件选稿优先使用书名外的章号，整章标题被括起时保留原号（%s，%s）', async (first, second, expected) => {
    const filePaths = [first, second].map(name => path.join(temporaryRoot, name))
    fs.writeFileSync(filePaths[0], '旧案。')
    fs.writeFileSync(filePaths[1], '第二天。')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths })
    const result = await handler('dialog:select-novel-files')(event(), 'author-manuscript')
    if (typeof expected === 'string') {
      expect(result).toMatchObject({ success: false, error: expect.stringContaining(expected) })
      expect(inspections.activeCount()).toBe(0)
    } else {
      expect(result).toMatchObject({ success: true, inspection: { preview: expected.map(number => ({ number })) } })
    }
    expect(grants.activeCount()).toBe(0)
  })

  it.each([
    ['原稿.txt', '序章\n旧案。\n第1章 晨曦\n次日。'],
    ['原稿.txt', '序章：雨夜\n旧案。\n第1章 晨曦\n次日。'],
    ['原稿.txt', '序章-雨夜\n旧案。\n第1章 晨曦\n次日。'],
    ['原稿.txt', '序章【雨夜】\n旧案。\n第1章 晨曦\n次日。'],
    ['原稿.txt', '序章（上）\n旧案。\n第1章 晨曦\n次日。'],
    ['原稿.txt', '序章「雨夜」\n旧案。\n第1章 晨曦\n次日。'],
    ['原稿.txt', 'Prologue-Before Dawn\nBefore.\nChapter 1 Day\nAfter.'],
    ['原稿.txt', '第 0 章 雨夜，旧案\n前夜。'],
    ['【00-序章】雨夜.txt', '旧案。'],
    ['《雨城-序章》.txt', '旧案。'],
    ['[Novel-Chapter 0].txt', '旧案。'],
    ['《雨城》0.txt', '旧案。'],
    ['第0章的秘密 第0章 序.txt', '旧案。'],
    ['原稿.txt', '序章：雨夜。\n旧案。\n第1章 晨曦\n次日。'],
    ['原稿.txt', '第〇章雨夜\n旧案。\n第1章 晨曦\n次日。'],
    ['原稿.txt', '第 0 章雨夜\n旧案。\n第1章 晨曦\n次日。'],
    ['原稿.txt', '序章 雨夜\n旧案。\n第1章 晨曦\n次日。'],
    ['原稿.txt', '序章 雨夜\n甲。\n第 5 章 明明还在这里\n第1章 晨曦\n乙。'],
    ['序章 的士司机.txt', '旧案。'],
    ['原稿.txt', '序章 雨夜\n甲。\n第5章 是她唯一没写完的章节。\n乙。\n第1章 晨曦\n天亮了。'],
    ['原稿.md', '## 第0章 的士司机\n乘客下车。\n## 第1章 失踪\n天亮了。'],
    ['原稿.txt', '第零章起火了！\n序。\n第一章风起\n甲。\n第二章云涌\n乙。'],
    ['原稿.txt', '第零章起火了！\n序。\n第一章风起\n甲。'],
    ['原稿.txt', '书名\n序章：雨夜\n甲。\n第1章 晨曦\n乙。'],
    ['原稿.txt', 'Prologue Before Dawn\nOld story.\nChapter 1 Dawn\nMorning.'],
    ['原稿.txt', '序章·雨夜\n旧案。\n第1章 晨曦\n次日。'],
    ['原稿.txt', 'Prologue—Before Dawn\nFirst sentence.'],
    ['原稿.txt', 'Prologue. Before Dawn\nFirst sentence.\nChapter 1 Morning\nSunrise.'],
    ['原稿.txt', '书名\n楔子：小城\n旧案。'],
    ['原稿.txt', 'Prologue: Before Dawn\nIt was dark.'],
    ['原稿.md', '## Prologue. Before Dawn\nIt was dark.'],
    ['原稿.md', '## 序章「雨夜」\n旧案。'],
    ['原稿.md', '## 引子－雨夜\n旧案。'],
    ['原稿.md', '## 前言–雨夜\n旧案。'],
    ['原稿.md', '## 楔子：雨夜\n旧案。'],
    ['原稿.md', '# 书名\n## 序章\n旧案。\n## 第1章 晨曦\n次日。'],
    ['原稿.txt', '书名\n序章\n旧案。\n第1章 晨曦\n次日。'],
    ['序章.txt', '旧案。\n第1章 晨曦\n次日。'],
    ['原稿.txt', '书名\n序章\n旧案。'],
    ['原稿.txt', '书名\n第零章混沌\n序。\n第一章风起\n甲。\n第二章云涌\n乙。'],
    ['原稿.txt', '书名\n第 0 章 混沌\n序。\n第 1 章 风起\n甲。'],
    ['原稿.txt', '《雨城》\n第零章混沌\n正文。'],
    ['原稿.md', '# 雨城\n\n第零章混沌\n正文。'],
    ['原稿.txt', 'Book title\nPrologue\nBefore dawn.'],
    ['00-序章.txt', '旧案。'],
    ['00-《第 12 章》第0章 序.txt', '旧案。'],
    ['00-《序章》.txt', '旧案。'],
    ['00-《第0章》.txt', '旧案。'],
    ['【序章】雨夜.txt', '旧案。'],
    ['【第0章】雨夜.txt', '旧案。'],
    ['（第0章）雨夜.txt', '旧案。'],
    ['[Prologue] Before Dawn.txt', 'Before dawn.'],
    ['Novel-Prologue.txt', 'Before dawn.'],
    ['Novel-Chapter 0.txt', 'Before dawn.'],
    ['book-prologue.txt', 'Before dawn.'],
    ['my-novel-chapter 0.txt', 'Before dawn.'],
    ['(序章) 雨夜.txt', '旧案。'],
    ['(Prologue) Before Dawn.txt', 'Before dawn.'],
    ['《雨城》（序章）.txt', '旧案。'],
    ['《雨城》[Chapter 0].txt', '旧案。'],
    ['Chapter 0 Chapter 1.txt', 'Before dawn.'],
    ['Prologue Chapter 12.txt', 'Before dawn.'],
    ['序章 The Chapter 1.txt', '旧案。'],
    ['00_Prologue.txt', 'Before dawn.'],
    ['00 序章.txt', '旧案。'],
    ['00.序章.txt', '旧案。'],
    ['00- 序章.txt', '旧案。'],
    ['01-序章.txt', '旧案。'],
    ['序章、雨夜.txt', '旧案。'],
    ['《雨城》-序章.txt', '旧案。'],
    ['雨城-序章.txt', '旧案。'],
    ['雨城 序章 雨夜.txt', '旧案。'],
    ['雨城-第〇章.txt', '旧案。'],
    ['雨城-第 0 章.txt', '旧案。'],
    ['雨城第零章.txt', '旧案。'],
    ['雨城第0章 雨夜.txt', '旧案。'],
    ['00、序章.txt', '旧案。'],
    ['00、第0章.txt', '旧案。'],
    ['《序章》.txt', '旧案。'],
    ['《零》.txt', '旧案。'],
    ['《第12章》第0章 雨夜.txt', '旧案。'],
    ['《第〇章》雨夜.txt', '旧案。'],
    ['原稿.txt', '引子\n第1章 晨曦\n次日。'],
    ['原稿.txt', '序言\n旧案。'],
    ['原稿.txt', '第零章\n旧案。'],
    ['原稿.txt', '第000章\n第1章 晨曦\n次日。'],
    ['原稿.txt', '第 000 章\n旧案。'],
    ['原稿.md', '# Chapter 0\nBefore dawn.'],
    ['前言.txt', '旧案。'],
    ['第000章《雨夜》（序章）.txt', '旧案。'],
    ['Prologue.txt', 'Before dawn.'],
    ['000.txt', '旧案。'],
    ['0.txt', '旧案。'],
    ['零.txt', '旧案。'],
  ])('作者选稿遇到序章或零章时提示改号并释放授权（%s，%s）', async (name, content) => {
    const file = path.join(temporaryRoot, name)
    fs.writeFileSync(file, content)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })

    await expect(handler('dialog:select-novel-files')(event(), 'author-manuscript')).resolves.toEqual({
      success: false, error: expect.stringMatching(/序章.*第 ?0 ?章.*1.*重选/),
    })
    expect(grants.activeCount()).toBe(0)
    expect(inspections.activeCount()).toBe(0)
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
  })

  it.each([
    ['原稿.md', 'Chapter 1\nDawn.\n## Prologue-Before Dawn\nIt was dark.'],
    ['原稿.md', '## 第1章 开始\n正文。\n## 序章、雨夜\n旧案。'],
    ['原稿.txt', '第1章 开始\n正文。\n序章\n旧案。\n第2章 继续\n次日。'],
    ['原稿.md', '# Chapter 1\nText\n## Prologue\nEarlier events'],
    ['原稿.md', '# Chapter 1\nText\n#### Chapter 0\nEarlier events'],
    ['原稿.md', '第1章 晨曦\n次日。\n###### 第0章\n旧案。'],
    ['原稿.md', '第1章 晨曦\n次日。\n## 第 0 章 雨夜，旧案\n前夜。'],
    ['原稿.txt', '第1章 晨曦\n次日。\n第〇章 雨夜，旧案\n前夜。'],
    ['原稿.txt', '第1章 晨曦\n次日。\n第0章 雨夜'],
    ['原稿.txt', '第1章 晨曦\n次日。\n第0章\n旧案。'],
    ['原稿.txt', '书名\n第1章 雨\n第0章 云'],
  ])('正章内出现序章或零章保留在正文并释放授权（%s，%s）', async (name, content) => {
    const file = path.join(temporaryRoot, name)
    fs.writeFileSync(file, content)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const result = await handler('dialog:select-novel-files')(event(), 'author-manuscript') as { inspection: { inspectionId: string } }
    expect(result).toMatchObject({ success: true })
    const first = inspections.consume(result.inspection.inspectionId, 29).chapters[0]
    const body = content.replace(/^(?:书名\n)?[^\n]+\n/u, '').split('\n第2章')[0]
    expect(first.content).toContain(body)
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(grants.activeCount()).toBe(0)
  })

  it.each([
    ['author-manuscript', '0', '', 1],
    ['author-manuscript', '第0章', '', 1],
    ['author-manuscript', '第12章', '', 1],
    ['author-manuscript', '第12章', '第12章', 12],
    ['author-manuscript', '第0章', '第0章', 0],
    ['author-manuscript', 'Book Chapter 1', '', 1],
    ['reference', '第0章', '', 1],
    ['reference', '第12章', '第12章', 1],
  ] as const)('EPUB 包内文件名只用作展示，不参与标号或系列判断（%s，%s，%s）', async (purpose, stem, title, number) => {
    const file = path.join(temporaryRoot, '正文.epub')
    fs.writeFileSync(file, storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': '<package><manifest><item id="a" href="' + stem + '.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
      [stem + '.xhtml']: '<html><head>' + (title ? '<title>' + title + '</title>' : '') + '</head><body><p>天亮了。</p></body></html>',
      'b.xhtml': '<html><head><title>Book Chapter 0</title></head><body><p>次日。</p></body></html>',
    }))
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const result = await handler('dialog:select-novel-files')(event(), purpose) as { inspection: { inspectionId: string } }
    if (number === 0) {
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('暂不支持序章') })
      return
    }
    expect(result).toMatchObject({ success: true })
    const { chapters } = inspections.consume(result.inspection.inspectionId, 29)
    expect(chapters).toMatchObject([
      { number, title: stem, content: '天亮了。' },
      { number: 2, title: 'Book Chapter 0', content: '次日。' },
    ])
  })

  it.each([
    ['序章', '<p>旧案。</p>', /序章.*重选/],
    ['【00-序章】雨夜', '<p>旧案。</p>', /序章.*重选/],
    ['《雨城》0', '<p>旧案。</p>', /序章.*重选/],
    ['【01-Chapter 12】', '<p>正文。</p>', { number: 12 }],
    ['01 零', '<p>正文。</p>', { number: 1 }],
    ['Rain City Chapter 12 (draft)', '<p>正文。</p>', { number: 1 }],
    ['[Rain City Chapter 12]', '<p>正文。</p>', { number: 1 }],
    ['第12章 的士司机', '<p>正文。</p>', { number: 12 }],
    ['雨城 第12章 的士司机', '<p>正文。</p>', { number: 12 }],
    ['《Prologue》', '<p>旧案。</p>', /序章.*重选/],
    ['《第0章 序》', '<p>旧案。</p>', /序章.*重选/],
    ['雨城 第0章 雨夜', '<p>旧案。</p>', /序章.*重选/],
    ['雨城 序章', '<p>旧案。</p>', /序章.*重选/],
    ['《雨城》[Chapter 0]', '<p>旧案。</p>', /序章.*重选/],
    ['雨城 第12章 晨曦', '<p>正文。</p>', { number: 12 }],
    ['【作者】《第0章》第12章 晨曦', '<p>正文。</p>', { number: 12 }],
    ['Harry《x》Chapter 3', '<p>正文。</p>', { number: 3 }],
    ['A Note On Chapter 0', '<p>正文。</p>', { number: 1 }],
    ['1.0', '<p>正文。</p>', { number: 1 }],
    ['MyBook Chapter 3', '<p>正文。</p>', { number: 1 }],
    ['序章', '<p>书名</p><p>第零章混沌</p><p>序。</p><p>第一章风起</p><p>甲。</p>', /序章.*重选/],
    ['雨城', '<p>《雨城》</p><p>第零章混沌</p><p>正文。</p>', /序章.*重选/],
    ['雨城', '<p>书名</p><p>第零章混沌</p><p>序。</p><p>第一章风起</p><p>甲。</p>', /序章.*重选/],
    ['序章', '<p>第2章 晨曦</p><p>次日。</p>', { number: 2, title: '晨曦' }],
    ['000', '<p>旧案。</p>', /序章.*重选/],
    ['零', '<p>旧案。</p>', /序章.*重选/],
    ['Prologue', '<p>旧案。</p><p>第1章 晨曦</p><p>次日。</p>', /序章.*重选/],
    ['雨城', '<p>序章：雨夜</p><p>旧案。</p><p>第1章 晨曦</p><p>次日。</p>', /序章.*重选/],
    ['Chapter 9007199254740993', '<p>旧案。</p>', /章号过大.*重选/],
  ] as const)('作者选稿检查 EPUB 页面标题与正文首个章号（%s，%s）', async (title, body, expected) => {
    const file = path.join(temporaryRoot, '序文.epub')
    fs.writeFileSync(file, storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': '<package><manifest><item id="p" href="p.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="p"/></spine></package>',
      'p.xhtml': `<html><head><title>${title}</title></head><body>${body}</body></html>`,
    }))
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const result = await handler('dialog:select-novel-files')(event(), 'author-manuscript')
    if (expected instanceof RegExp) {
      expect(result).toEqual({ success: false, error: expect.stringMatching(expected) })
    } else {
      expect(result).toMatchObject({ success: true, inspection: { preview: [expected] } })
    }
  })

  it.each([
    ['author-manuscript', 'Chapter 12', '<p>第1章 晨曦</p><p>次日。</p>', [12, 1]],
    ['author-manuscript', '第12章 晨曦', '<p>次日。</p>', [12, 2]],
    ['author-manuscript', 'A note on Chapter 0', '<p>次日。</p>', [1, 2]],
    ['author-manuscript', 'Prologue-like openings', '<p>次日。</p>', [1, 2]],
    ['author-manuscript', '《第0章》第12章 晨曦', '<p>次日。</p>', [12, 2]],
    ['author-manuscript', '第12章 晨曦', '<p>Chapter 12</p><p>次日。</p>', '重复的第 12 章'],
    ['reference', 'Chapter 12', '<p>第1章 晨曦</p><p>次日。</p>', [1, 2]],
  ] as const)('EPUB 无正文标题时仅作者原稿采用明确的页面章号（%s，%s，%s）', async (purpose, title, secondBody, expected) => {
    const file = path.join(temporaryRoot, '原稿.epub')
    fs.writeFileSync(file, storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': '<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
      'a.xhtml': '<html><head><title>' + title + '</title></head><body><p>旧案。</p></body></html>',
      'b.xhtml': '<html><head><title>天亮</title></head><body>' + secondBody + '</body></html>',
    }))
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const result = await handler('dialog:select-novel-files')(event(), purpose)
    if (typeof expected === 'string') {
      expect(result).toMatchObject({ success: false, error: expect.stringContaining(expected) })
    } else {
      expect(result).toMatchObject({ success: true, inspection: { preview: expected.map(number => ({ number })) } })
    }
  })

  it.each([
    ['rain city chapter 0', 'rain city chapter 1', '暂不支持序章'],
    ['雨城 第0章 的士司机', '雨城 第2章 车站', '暂不支持序章'],
    ['Book Chapter 1 序章', 'Book Chapter 2 终章', [1, 2]],
    ['[Book Chapter 11 - Prologue]', '[Book Chapter 12 - Chapter 0]', [11, 12]],
    ['Rain City Chapter 0', 'Rain City Chapter 1', '暂不支持序章'],
    ['01.Rain City Chapter 0', '02.Rain City Chapter 1', '暂不支持序章'],
    ['01-Rain City Chapter 2', '02-Rain City Chapter 12', [2, 12]],
    ['rain city chapter 2', 'rain city chapter 12', [2, 12]],
    ['Rain City Chapter 2', 'Rain City Chapter 2', '重复的第 2 章'],
  ] as const)('同一 EPUB 中一致的页标题前缀可确定章号（%s，%s）', async (first, second, expected) => {
    const file = path.join(temporaryRoot, '原稿.epub')
    fs.writeFileSync(file, storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': '<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
      'a.xhtml': '<html><head><title>' + first + '</title></head><body><p>旧案。</p></body></html>',
      'b.xhtml': '<html><head><title>' + second + '</title></head><body><p>次日。</p></body></html>',
    }))
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const result = await handler('dialog:select-novel-files')(event(), 'author-manuscript')
    if (typeof expected === 'string') {
      expect(result).toMatchObject({ success: false, error: expect.stringContaining(expected) })
    } else {
      expect(result).toMatchObject({ success: true, inspection: { preview: expected.map(number => ({ number })) } })
    }
  })

  it.each([
    ['第1章 只有标题\n第2章 仍然只有标题', '只有标题'],
    ['# 雨城\n## 第1章 雨\n## 第2章 云', '只有标题'],
    ['目录\n第1章 雨\n第2章 云\n第1章 雨\n甲\n第1章 云\n乙', '重复的第 1 章'],
    ['第 1 章 晨曦\n次日。\n第 1 章 黄昏\n傍晚。', '重复的第 1 章'],
    ['第1章 晨曦\n次日。\n第1章 黄昏\n傍晚。', '重复的第 1 章'],
    ['书名\n第一章风起\n甲。\n第一章云涌\n乙。', '重复的第 1 章'],
    ['第1章 晨曦\n次日。\n第9007199254740993章 黄昏', '章号过大'],
  ])('作者稿件的明确标题仍校验空稿、重号和超限（%s）', async (body, expected) => {
    const file = path.join(temporaryRoot, '原稿.txt')
    fs.writeFileSync(file, body)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    await expect(handler('dialog:select-novel-files')(event(), 'author-manuscript')).resolves.toMatchObject({
      success: false, error: expect.stringContaining(expected),
    })
  })

  it.each([
    ['超大章号.txt', '第9007199254740993章 归来\n正文。'],
    ['超大章号.md', '# Chapter 1\nDawn.\n#### Chapter 9007199254740993\nRain.'],
  ])('作者原稿章号过大时提示改号（%s）', async (name, content) => {
    const file = path.join(temporaryRoot, name)
    fs.writeFileSync(file, content)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    await expect(handler('dialog:select-novel-files')(event(), 'author-manuscript')).resolves.toEqual({
      success: false, error: expect.stringMatching(/章号过大.*重选/),
    })
  })

  it.each([
    ['author-manuscript', '原稿.txt', '《第0章的秘密》\n第1章 晨曦\n次日。', '《第0章的秘密》\n次日。'],
    ['author-manuscript', '原稿.txt', '关于第0章的说明\n第1章 晨曦\n次日。', '关于第0章的说明\n次日。'],
    ['author-manuscript', '原稿.txt', '第0章，他没有回头。\n第1章 晨曦\n次日。', '第0章，他没有回头。\n次日。'],
    ['author-manuscript', '原稿.txt', 'A note on Chapter 0\nChapter 1\nDaybreak.', 'A note on Chapter 0\nDaybreak.'],
    ['author-manuscript', '原稿.txt', '第1章 晨曦\n正文。\n序章——雨夜\n旧案。', '正文。\n序章——雨夜\n旧案。'],
    ['author-manuscript', '原稿.txt', 'Chapter 1\nDawn.\nPrologue - Before Dawn\nIt was dark.', 'Dawn.\nPrologue - Before Dawn\nIt was dark.'],
    ['author-manuscript', '原稿.txt', '第1章 晨曦\n次日。\n第2章 黄昏', '次日。\n第2章 黄昏'],
    ['author-manuscript', '原稿.txt', '第1章 晨曦\n次日。\n第 0 章 是她唯一没写完的章节。', '次日。\n第 0 章 是她唯一没写完的章节。'],
    ['author-manuscript', '原稿.txt', '第1章 晨曦\n次日。\n第 0 章 ，他没有回头。', '次日。\n第 0 章 ，他没有回头。'],
    ['author-manuscript', '原稿.txt', '第1章 晨曦\n次日。\n第 0 章 雨夜，旧案\n前夜。', '次日。\n第 0 章 雨夜，旧案\n前夜。'],
    ['author-manuscript', '原稿.txt', '第 1 章 晨曦\n次日。\n第 0 章 雨夜，旧案\n前夜。', '次日。\n第 0 章 雨夜，旧案\n前夜。'],
    ['author-manuscript', '原稿.txt', '第 1 章 雷鸣\n雨落。\n第 2 章 雨停了吗？\n灯亮。', '雨落。\n第 2 章 雨停了吗？\n灯亮。'],
    ['author-manuscript', '01 零.txt', '正文。', '正文。'],
    ['author-manuscript', '1 0.txt', '正文。', '正文。'],
    ['author-manuscript', '01-零.txt', '正文。', '正文。'],
    ['author-manuscript', '原稿.txt', 'Prologue was the first word\nshe wrote.\n第2章到底去哪儿了？', 'Prologue was the first word\nshe wrote.\n第2章到底去哪儿了？'],
    ['author-manuscript', '原稿.txt', '第1章 雷鸣\n雨落。\n第 2 章 雨停了吗？\n灯亮。', '雨落。\n第 2 章 雨停了吗？\n灯亮。'],
    ['author-manuscript', '晨曦.txt', '第1章 晨曦\n次日。\n第 2 章 雨停了吗？\n她回了家。', '次日。\n第 2 章 雨停了吗？\n她回了家。'],
    ['author-manuscript', 'Book Title Prologue.txt', 'Before dawn.', 'Before dawn.'],
    ['author-manuscript', 'Vol 1 Chapter 0.txt', 'Before dawn.', 'Before dawn.'],
    ['author-manuscript', 'Rain City Chapter 0.txt', 'Before dawn.', 'Before dawn.'],
    ['author-manuscript', 'rain city chapter 0.txt', 'Before dawn.', 'Before dawn.'],
    ['author-manuscript', 'Book of Rain CHAPTER 0.txt', 'Before dawn.', 'Before dawn.'],
    ['author-manuscript', 'Subchapter 2.txt', 'Before dawn.', 'Before dawn.'],
    ['author-manuscript', 'A note on Chapter 9007199254740993.txt', 'Before dawn.', 'Before dawn.'],
    ['author-manuscript', '1.0.txt', '正文。', '正文。'],
    ['author-manuscript', '2.0.txt', '正文。', '正文。'],
    ['author-manuscript', '01-第0章的秘密.txt', '正文。', '正文。'],
    ['author-manuscript', '第12章的秘密.txt', '正文。', '正文。'],
    ['author-manuscript', '《第0章的秘密》.txt', '次日。', '次日。'],
    ['author-manuscript', '序章.txt', '第1章 晨曦\n次日。', '次日。'],
    ['author-manuscript', '关于第0章的说明.txt', '次日。', '次日。'],
    ['author-manuscript', '关于 序章 的说明.txt', '这一节是作者的说明。', '这一节是作者的说明。'],
    ['author-manuscript', '关于 第0章 的说明.txt', '作者手记。', '作者手记。'],
    ['author-manuscript', '关于《第0章》的说明.txt', '作者手记。', '作者手记。'],
    ['author-manuscript', '关于《序章》的说明.txt', '作者手记。', '作者手记。'],
    ['author-manuscript', 'A note on Chapter 0.txt', '次日。', '次日。'],
    ['author-manuscript', 'Prologue-like openings.txt', 'Prose on how an opening works.', 'Prose on how an opening works.'],
    ['author-manuscript', '正文片段.txt', '第0章，这个名字写在了门牌上。\n她收好了那本旧书。', '第0章，这个名字写在了门牌上。\n她收好了那本旧书。'],
    ['author-manuscript', '原稿.txt', 'In Chapter 0, she disappeared.\nChapter 1 Dawn\nBody.', 'In Chapter 0, she disappeared.\nBody.'],
    ['reference', '原稿.md', '# 第1章 晨曦\n次日。\n## Prologue\n旧案。\n第2章 晚霞\n落日。', '次日。\n## Prologue\n旧案。'],
    ['author-manuscript', '原稿.txt', '序章结束后，他合上书。\n第1章结束。', '序章结束后，他合上书。\n第1章结束。'],
    ['author-manuscript', '原稿.txt', '序章 结束了。\n次日。', '序章 结束了。\n次日。'],
    ['author-manuscript', '原稿.txt', 'Prologue was the first word.\nThen silence.', 'Prologue was the first word.\nThen silence.'],
    ['author-manuscript', '第1章 序章.txt', '序章的最后一页。', '序章的最后一页。'],
    ['author-manuscript', 'Chapter 1 Prologue.txt', 'Daybreak.', 'Daybreak.'],
    ['author-manuscript', '第1章 The Prologue.txt', 'Daybreak.', 'Daybreak.'],
    ['author-manuscript', '原稿.md', '# 第1章 序章\n序章结束。\n第0章，他没有回头。', '序章结束。\n第0章，他没有回头。'],
    ['author-manuscript', '原稿.md', '# Chapter 1 第0章的故事\n次日。', '次日。'],
    ['reference', '原稿.txt', '第0章 序章\n旧案。\n第1章 晨曦\n次日。', '旧案。'],
  ])('%s 保留正常稿件的首章正文（%s，%s）', async (purpose, name, content, expected) => {
    const file = path.join(temporaryRoot, name)
    fs.writeFileSync(file, content)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const result = await handler('dialog:select-novel-files')(event(), purpose) as {
      inspection: { inspectionId: string }
    }
    expect(result).toMatchObject({ success: true })
    const { chapters } = inspections.consume(result.inspection.inspectionId, 29)
    expect(chapters[0]).toMatchObject({ number: 1, content: expected })
    expect(chapters.map(chapter => chapter.number)).toEqual(purpose === 'reference' ? [1, 2] : [1])
  })

  it.each([
    '比分是\n0-1\n最后一球输了。',
    '倒计时开始了。\n3\n2\n1\n0\n雨落了。',
    '他看了眼计时器。\n0:00:03\n再等一下。',
    '0\n屏幕上的数字不再变化。',
    '零\n这是他写下的最后一个字。',
    '0 degrees Celsius\nThe lake was still.',
    '她将一句话断成两行。\n序章 和尾声之间\n藏了一个秘密。',
    '序章、正文和尾声都写完了。\n她搁下笔。',
    'The word\nPrologue appeared on the screen\nand then vanished.',
    '楔子——那块不起眼的木片，卡住了整扇铁门。\n老张放下提灯，蹲下去查看。',
    '引子（药引）已经入锅了。\n她熄了火。',
    'Prologue was the first word\nshe wrote.',
    'Prologue-like openings rarely work.',
    '她翻遍了整本书。\n第 2 章到底去哪儿了？',
    '她翻遍了整本书。\n第 2 章明明还在这里',
    '她翻遍了整本书。\n第 2 章，真的找不到了。',
    '她合上书。\n「序章」\n这是她唯一记得的引文。',
  ])('无标题原稿保留比分、计时和分行叙述（%s）', async content => {
    const file = path.join(temporaryRoot, '第1章.txt')
    fs.writeFileSync(file, content)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const result = await handler('dialog:select-novel-files')(event(), 'author-manuscript') as {
      inspection: { inspectionId: string }
    }
    expect(result).toMatchObject({ success: true })
    const { chapters } = inspections.consume(result.inspection.inspectionId, 29)
    expect(chapters).toMatchObject([{ number: 1, content }])
  })

  it.each([
    ['书名\n第一章风起\n甲。\n第二章云涌\n乙。\n第三章天明\n丙。', ['书名\n甲。', '乙。', '丙。']],
    ['书名\n第 1 章 风起\n一声响。\n第2章到底去哪儿了？\n第 2 章 云涌\n云散。', ['书名\n一声响。\n第2章到底去哪儿了？', '云散。']],
    ['第一章：风起\n甲。\n第二章云涌\n乙。', ['甲。', '乙。']],
    ['书名\n第一章风起\n甲。\n第二章：云涌\n乙。', ['书名\n甲。', '乙。']],
    ['书名\n第 1 章 风起\n甲。\n第 2 章 云涌\n乙。', ['书名\n甲。', '乙。']],
    ['《雨城》\n第一章风起\n正文。', ['《雨城》\n正文。']],
    ['# 雨城\n第一章风起\n正文。', ['# 雨城\n正文。']],
    ['第1章 风起\n她翻遍了整本书。\n第2章到底去哪儿了？\n第2章 云涌\n乙。', ['她翻遍了整本书。\n第2章到底去哪儿了？', '乙。']],
  ] as const)('作者原稿只按可靠的标题分章并保留非空前文（%s）', async (content, bodies) => {
    const file = path.join(temporaryRoot, '原稿.txt')
    fs.writeFileSync(file, content)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const result = await handler('dialog:select-novel-files')(event(), 'author-manuscript') as {
      inspection: { inspectionId: string }
    }
    expect(result).toMatchObject({ success: true })
    const { chapters } = inspections.consume(result.inspection.inspectionId, 29)
    expect(chapters).toMatchObject(bodies.map((body, index) => ({
      number: index + 1, title: ['风起', '云涌', '天明'][index], content: body,
    })))
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
  })

  it.each([
    ['另一部作品.txt', '第1章 雷鸣\n雨落。\n第2章 晨曦\n灯亮。', '晨曦'],
    ['原稿.txt', '第 1 章 雷鸣\n雨落。\n第 2 章 晨曦\n灯亮。', '晨曦'],
    ['原稿.md', '## 第〇一章 雷鸣\n雨落。\n## 第〇二章 晨曦\n灯亮。', '晨曦'],
    ['原稿.txt', '第1章雷鸣\n雨落。\n第2章晨曦\n灯亮。', '晨曦'],
    ['原稿.txt', '第 1 章雷鸣\n雨落。\n第 2 章晨曦\n灯亮。', '晨曦'],
    ['原稿.txt', '第 1 章 雷鸣\n雨落。\n第 2 章：雨停了吗？\n灯亮。', '雨停了吗？'],
    ['原稿.md', '第1章 雷鸣\n雨落。\n## 第 2 章 雨停了吗？\n灯亮。', '雨停了吗？'],
  ])('作者原稿的正文标题保留各章章号、标题和正文（%s，%s）', async (name, content, secondTitle) => {
    const file = path.join(temporaryRoot, name)
    fs.writeFileSync(file, content)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const result = await handler('dialog:select-novel-files')(event(), 'author-manuscript') as {
      inspection: { inspectionId: string }
    }
    expect(result).toMatchObject({ success: true })
    const { chapters } = inspections.consume(result.inspection.inspectionId, 29)
    expect(chapters).toMatchObject([
      { number: 1, title: '雷鸣', content: '雨落。' },
      { number: 2, title: secondTitle, content: '灯亮。' },
    ])
  })

  it('保留原稿中逐位书写的中文章号及普通章号', async () => {
    const file = path.join(temporaryRoot, '章号.txt')
    fs.writeFileSync(file, '第一零章\n甲。\n第十一章\n乙。\n第一零零章\n丙。\n第二零零章\n丁。')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    await expect(handler('dialog:select-novel-files')(event(), 'author-manuscript')).resolves.toMatchObject({
      success: true,
      inspection: { preview: [{ number: 10 }, { number: 11 }, { number: 100 }, { number: 200 }] },
    })
  })

  it.each([
    '雨城-第12章 晨曦.txt', '《雨城》第12章 晨曦.txt', '《第12章》晨曦.txt', '雨城-第 12 章.txt',
    '雨城 第12章 的士司机.txt', '《第0章》雨城 第12章 的士司机.txt',
    'Rain City Chapter 12 - Prologue.txt', 'Rain City Chapter 12 - Chapter 2.md',
    'Rain City Chapter 12 序章.txt', 'Rain City Chapter 12 第0章.txt',
    '雨城第12章 晨曦.txt', '雨城 第12章 晨曦.txt', '雨城第12章晨曦.txt',
    '《第12章 晨曦》.txt', '《第0章》第12章 晨曦.txt',
    '01-第12章 晨曦.txt', '第12章-序章.txt', 'Chapter 12 - Chapter 0.txt',
    'Chapter 12 Chapter 0.txt', '卷一-《第5章》第12章.txt',
    '【作者】《第0章》第12章 晨曦.txt',
    '【01-Chapter 12】.txt', '第0章的秘密 第12章 晨曦.txt', 'Rain City Chapter 12 (第0章).txt',
  ])('无标题正文保留文件名中明确的正章号（%s）', async name => {
    const file = path.join(temporaryRoot, name)
    fs.writeFileSync(file, '天边泛白。')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    await expect(handler('dialog:select-novel-files')(event(), 'author-manuscript')).resolves.toMatchObject({
      success: true, inspection: { preview: [{ number: 12 }] },
    })
  })

  it.each([
    ['第 1 章\n街上无人。\n第 2 章 月下\n凉风。', ['街上无人。', '凉风。']],
    ['第1章\n雨。\n第2章云起\n再雨。', ['雨。', '再雨。']],
    ['第一章风起\n云来。\n第二章\n水边。\n第三章云涌\n潮退。', ['云来。', '水边。', '潮退。']],
    ['第一章：谁？\n甲。\n第二章：你是谁？\n乙。', ['甲。', '乙。']],
    ['书名\n第一章风起\n甲。\n第5章 是她唯一没写完的章节。\n乙。\n第二章云涌\n丙。', ['书名\n甲。\n第5章 是她唯一没写完的章节。\n乙。', '丙。']],
    ['第1章 失踪\n甲。\n第2章 是她唯一没写完的章节。\n乙。\n第3章 已经被撕掉了。\n丙。\n第2章 热浪\n丁。', ['甲。\n第2章 是她唯一没写完的章节。\n乙。\n第3章 已经被撕掉了。\n丙。', '丁。']],
    ['第一章风起\n甲。\n第2章到底去哪儿了？\n还在写。\n第二章云开\n乙。', ['甲。\n第2章到底去哪儿了？\n还在写。', '乙。']],
  ] as const)('无副标题或混排的正文按连续章号拆分（%s）', async (content, bodies) => {
    const file = path.join(temporaryRoot, '原稿.txt')
    fs.writeFileSync(file, content)
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const result = await handler('dialog:select-novel-files')(event(), 'author-manuscript') as {
      inspection: { inspectionId: string }
    }
    expect(result).toMatchObject({ success: true })
    const { chapters } = inspections.consume(result.inspection.inspectionId, 29)
    expect(chapters).toMatchObject(bodies.map((body, index) => ({ number: index + 1, content: body })))
  })

  it('keeps body prose starting with a chapter marker inside the chapter instead of flagging a duplicate (#1369)', async () => {
    const selected = path.join(temporaryRoot, 'prose-chapter-marker.md')
    const content = [
      '## 第1章 开端',
      '正文一',
      '',
      '## 第2章 某章',
      '正文二',
      '',
      '第一章结束。',
      '',
      '后续正文',
      '',
      '## 第3章 后续',
      '正文三',
    ].join('\n')
    fs.writeFileSync(selected, content, 'utf8')
    const { fileSystem } = boundedReader({ 'prose-chapter-marker.md': content })
    mocks.handlers.clear()
    register(fileSystem, filePath => ({ canonicalLocation: filePath }))
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] })

    const result = await handler('dialog:select-novel-files')(event(), 'author-manuscript') as {
      success: boolean
      inspection?: { inspectionId: string; chapterCount: number; preview: Array<{ number: number; title: string }> }
      error?: string
    }

    expect(result).toMatchObject({
      success: true,
      inspection: {
        chapterCount: 3,
        preview: [{ number: 1 }, { number: 2 }, { number: 3 }],
      },
    })
    const consumed = inspections.consume(result.inspection!.inspectionId, 29)
    expect(consumed.chapters[1]?.content).toContain('第一章结束。')
    expect(consumed.chapters[1]?.content).toContain('后续正文')
  })

  it('ignores narrative prose lines with chapter markers while preserving all real heading formats (#1369)', async () => {
    const proseLines = [
      '第一章结束。',
      '第1章结束了。',
      '第一章结束。”',
      '第一章结束。】',
      '第一章结束。]',
      '第一章结束。》',
      '第一章结束。〉',
      '第一章结束。〕',
      '第一章，他没有回头',
      '第一章。她合上了书',
      'Chapter 1, he paused.',
      'Chapter 1 , he paused.',
      'Chapter 1 ; he paused.',
    ]
    const proseFile = path.join(temporaryRoot, 'prose-corpus.md')
    const proseContent = [
      '## 第1章 起',
      '开头正文',
      '## 第2章 承',
      '承接正文',
      ...proseLines.flatMap(line => [line, '接续行文']),
      '## 第3章 合',
      '结尾正文',
    ].join('\n')
    fs.writeFileSync(proseFile, proseContent, 'utf8')

    const headingsFile = path.join(temporaryRoot, 'valid-headings.txt')
    const headingsContent = [
      '第1章',
      '第一段',
      '第2章。',
      '第二段',
      '第3章 匿名信',
      '第三段',
      '第四章茶馆',
      '第四段',
      '第5章、河对岸',
      '第五段',
      '第6章.茶馆',
      '第六段',
      '第7章 ？',
      '第七段',
      'Chapter 8.',
      '第八段',
      'Chapter 9. The Teahouse',
      '第九段',
      'Chapter 10: The End.',
      '第十段',
      '第11章：再见。',
      '第十一段',
      '第12章、终局。',
      '第十二段',
      'Chapter 13  : The End.',
      '第十三段',
      `Chapter 14${' '.repeat(20_000)}The End`,
      '第十四段',
      '第15章 再见。',
      '第十五段',
      'Chapter 16 The End.',
      '第十六段',
      '第17章_再见。',
      '第十七段',
      '第18章_',
      '第十八段',
      '第19章【再见。】',
      '第十九段',
      '第20章「回家。」',
      '第二十段',
      '第21章“回家。”',
      '第二十一段',
      '第22章"归途。"',
      '第二十二段',
      '第23章－再见。',
      '第二十三段',
      '第24章｜再见。',
      '第二十四段',
    ].join('\n')
    fs.writeFileSync(headingsFile, headingsContent, 'utf8')

    const { fileSystem } = boundedReader({
      'prose-corpus.md': proseContent,
      'valid-headings.txt': headingsContent,
    })

    mocks.handlers.clear()
    register(fileSystem, filePath => ({ canonicalLocation: filePath }))
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [proseFile] })
    const proseResult = await handler('dialog:select-novel-files')(event(), 'author-manuscript') as {
      success: boolean
      inspection?: { inspectionId: string; chapterCount: number }
    }
    expect(proseResult).toMatchObject({ success: true, inspection: { chapterCount: 3 } })
    const consumedProse = inspections.consume(proseResult.inspection!.inspectionId, 29)
    for (const line of proseLines) {
      expect(consumedProse.chapters[1]?.content).toContain(line)
    }

    mocks.handlers.clear()
    register(fileSystem, filePath => ({ canonicalLocation: filePath }))
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [headingsFile] })
    const headingsResult = await handler('dialog:select-novel-files')(event(), 'author-manuscript') as {
      success: boolean
      inspection?: { inspectionId: string; chapterCount: number }
    }
    expect(headingsResult).toMatchObject({ success: true, inspection: { chapterCount: 24 } })
    const consumedHeadings = inspections.consume(headingsResult.inspection!.inspectionId, 29)
    expect(consumedHeadings.chapters.map(chapter => chapter.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24])
  })

  it('tells the author to finish open imports when too many inspections are pending (#474)', async () => {
    const selected = path.join(temporaryRoot, 'pending.txt')
    fs.writeFileSync(selected, '第1章 开始\n正文', 'utf8')
    inspections = new ImportInspectionStore({ maxActive: 0 })
    mocks.handlers.clear()
    register()
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] })

    await expect(handler('dialog:select-novel-files')(event(), 'author-manuscript')).resolves.toEqual({
      success: false,
      error: '等待确认的导入太多。请先完成或取消已打开的导入，再选择文件。',
    })
  })

  it('does not import outside content when the selected file parent becomes a junction after grant issuance', async () => {
    const selectedRoot = path.join(temporaryRoot, 'selected')
    const guardedDirectory = path.join(selectedRoot, 'guarded')
    const outsideDirectory = path.join(temporaryRoot, 'outside')
    const selected = path.join(guardedDirectory, 'novel.txt')
    fs.mkdirSync(guardedDirectory, { recursive: true })
    fs.mkdirSync(outsideDirectory)
    fs.writeFileSync(selected, '第1章 内部\n内部内容', 'utf8')
    fs.writeFileSync(path.join(outsideDirectory, 'novel.txt'), '第1章 外部\n外部内容', 'utf8')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] })

    mocks.handlers.clear()
    const swappingFileSystem = {
      ...nodeTestSecureFileSystem,
      readText: vi.fn(async (capability, maxBytes) => {
        fs.rmSync(guardedDirectory, { recursive: true, force: true })
        fs.symlinkSync(outsideDirectory, guardedDirectory, 'junction')
        return nodeTestSecureFileSystem.readText(capability, maxBytes)
      }),
    } as WindowsSafeFileSystem
    register(swappingFileSystem, filePath => ({ canonicalLocation: fs.realpathSync.native(filePath) }))

    await expect(handler('dialog:select-novel-files')(event())).resolves.toMatchObject({
      success: false,
    })
    expect(grants.activeCount()).toBe(0)
  })

  it('rejects aggregate source bytes before reading any selected file', async () => {
    const selected = ['budget-a.txt', 'budget-b.txt', 'budget-c.txt'].map((name) => {
      const filePath = path.join(temporaryRoot, name)
      fs.writeFileSync(filePath, '1234', 'utf8')
      return filePath
    })
    const { fileSystem, readText } = boundedReader({})
    mocks.handlers.clear()
    register(fileSystem, filePath => ({ canonicalLocation: filePath }), {
      maxSourceFiles: 5_000,
      maxChapters: 5_000,
      maxTotalBytes: 10,
    })
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: selected })

    const result = await handler('dialog:select-novel-files')(event())

    expect(result).toEqual({
      success: false,
      error: '文件一共超过 10 字节，请分几次导入。',
    })
    expect(readText).not.toHaveBeenCalled()
    expect(grants.activeCount()).toBe(0)
  })

  it('rejects the third grown file before decoding it when only a smaller byte budget remains', async () => {
    const selected = ['growth-a.txt', 'growth-b.txt', 'growth-c.txt'].map((name) => {
      const filePath = path.join(temporaryRoot, name)
      fs.writeFileSync(filePath, 'x', 'utf8')
      return filePath
    })
    const { fileSystem, readText, decodedFiles } = boundedReader({
      'growth-a.txt': '1234',
      'growth-b.txt': '1234',
      'growth-c.txt': '1234',
    })
    mocks.handlers.clear()
    register(fileSystem, filePath => ({ canonicalLocation: filePath }), {
      maxSourceFiles: 5_000,
      maxChapters: 5_000,
      maxTotalBytes: 10,
    })
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: selected })

    const result = await handler('dialog:select-novel-files')(event())

    expect(result).toEqual({
      success: false,
      error: '文件一共超过 10 字节，请分几次导入。',
    })
    expect(readText.mock.calls.map(([capability, maxBytes]) => ({
      relativePath: capability.relativePath,
      maxBytes,
    }))).toEqual([
      { relativePath: 'growth-a.txt', maxBytes: 10 },
      { relativePath: 'growth-b.txt', maxBytes: 6 },
      { relativePath: 'growth-c.txt', maxBytes: 2 },
    ])
    expect(decodedFiles).toEqual(['growth-a.txt', 'growth-b.txt'])
    expect(grants.activeCount()).toBe(0)
    expect(inspections.activeCount()).toBe(0)
  })

  it('rejects 5001 source grants before reading any file', async () => {
    const selected = path.join(temporaryRoot, 'too-many-files.txt')
    fs.writeFileSync(selected, 'x', 'utf8')
    const { fileSystem, readText } = boundedReader({ 'too-many-files.txt': 'x' })
    mocks.handlers.clear()
    register(fileSystem, filePath => ({ canonicalLocation: filePath }))
    mocks.showOpenDialog.mockResolvedValue({
      canceled: false,
      filePaths: Array.from({ length: 5_001 }, () => selected),
    })

    const result = await handler('dialog:select-novel-files')(event())

    expect(result).toEqual({
      success: false,
      error: '所选文件数量超过导入上限（最多 5000 个）。',
    })
    expect(readText).not.toHaveBeenCalled()
    expect(grants.activeCount()).toBe(0)
  })

  it.each([
    ['第1章 失踪\n甲', '第2章 起风\n乙', '第0章\n丙', '拆分后的章节数超过导入上限'],
    ['第1章 失踪\n甲', '第2章 起风\n乙', '第9007199254740993章\n丙', '拆分后的章节数超过导入上限'],
    ['第1章 失踪\n第2章 起风\n甲', '第3章', '第0章\n丙', '拆分后的章节数超过导入上限', '暂不支持序章'],
    ['第1章 失踪\n第2章 起风\n甲', '第3章', '第9007199254740993章\n丙', '章号过大'],
  ])('作者稿按实际非空章数结算后才校验后续章号（%s，%s，%s）', async (first, second, last, expected, epubExpected?: string) => {
    const pages = [first, second, last]
    const epub = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': '<package><manifest>' + pages.map((_, i) => '<item id="p' + i + '" href="' + i + '.xhtml" media-type="application/xhtml+xml"/>').join('')
        + '</manifest><spine>' + pages.map((_, i) => '<itemref idref="p' + i + '"/>').join('') + '</spine></package>',
      ...Object.fromEntries(pages.map((page, i) => [i + '.xhtml', '<html><body><p>' + page.split('\n').join('</p><p>') + '</p></body></html>'])),
    })
    mocks.handlers.clear()
    register(undefined, undefined, { maxChapters: 1 })
    for (const [name, bytes] of [['单篇.txt', Buffer.from(pages.join('\n'))], ['跨页.epub', epub]] as const) {
      const file = path.join(temporaryRoot, name)
      fs.writeFileSync(file, bytes)
      mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
      await expect(handler('dialog:select-novel-files')(event(), 'author-manuscript')).resolves.toEqual({
        success: false, error: expect.stringContaining(name.endsWith('.epub') ? epubExpected ?? expected : expected),
      })
      expect(inspections.activeCount()).toBe(0)
      expect(grants.activeCount()).toBe(0)
      expect(fs.readFileSync(file)).toEqual(bytes)
    }
  })

  it('作者稿按非空章数及时停止，不继续校验后面的零章', async () => {
    const file = path.join(temporaryRoot, '长稿.txt')
    fs.writeFileSync(file, '第1章\n第2章\n甲\n第3章\n乙\n第4章\n丙\n第5章\n丁\n第0章\n戊')
    mocks.handlers.clear()
    register(undefined, undefined, { maxChapters: 1 })
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    await expect(handler('dialog:select-novel-files')(event(), 'author-manuscript')).resolves.toEqual({
      success: false, error: expect.stringMatching(/拆分后的章节数超过导入上限/),
    })
    expect(inspections.activeCount()).toBe(0)
    expect(grants.activeCount()).toBe(0)
  })

  it('stops after detecting chapter 5001 without reading a later file', async () => {
    const selected = ['chapters-a.txt', 'chapters-b.txt'].map((name) => {
      const filePath = path.join(temporaryRoot, name)
      fs.writeFileSync(filePath, 'x', 'utf8')
      return filePath
    })
    const oversizedChapterFile = Array.from(
      { length: 5_001 },
      (_, index) => `第${index + 1}章 标题\n正文`,
    ).join('\n')
    const { fileSystem, readText } = boundedReader({
      'chapters-a.txt': oversizedChapterFile,
      'chapters-b.txt': '第1章 后续\n不应读取',
    })
    mocks.handlers.clear()
    register(fileSystem, filePath => ({ canonicalLocation: filePath }))
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: selected })

    const result = await handler('dialog:select-novel-files')(event())

    expect(result).toEqual({
      success: false,
      error: '拆分后的章节数超过导入上限（最多 5000 章）。',
    })
    expect(readText).toHaveBeenCalledTimes(1)
    expect(readText.mock.calls[0][0].relativePath).toBe('chapters-a.txt')
    expect(grants.activeCount()).toBe(0)
  })
})

describe('拆书导入读不了文件时说出原因（#763）', () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-import-e763-'))

  beforeEach(() => {
    mocks.handlers.clear()
    mocks.showOpenDialog.mockReset()
    grants = new ExternalFileGrantService()
    inspections = new ImportInspectionStore()
  })

  afterAll(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true })
  })

  async function importFailure(file: string, fileSystem: WindowsSafeFileSystem = createSecureFileSystem()) {
    registerImportController(fileSystem, undefined, {}, grants, inspections, Buffer.alloc(32, 42))
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
    const result = await handler('dialog:select-novel-files')(event())
    expect(grants.activeCount()).toBe(0)
    return result
  }

  function fixture(name: string, content: Buffer | string): string {
    const file = path.join(fs.mkdtempSync(path.join(fixtureRoot, 'case-')), name)
    fs.writeFileSync(file, content)
    return file
  }

  function withDeniedRead<T>(file: string, rights: string, run: () => Promise<T>): Promise<T> {
    execFileSync('icacls', [file, '/deny', `${process.env.USERNAME}:(${rights})`], { stdio: 'ignore' })
    return run().finally(() => execFileSync('icacls', [file, '/remove:d', process.env.USERNAME!], { stdio: 'ignore' }))
  }

  it.each(Object.entries(READ_FAILURE_TEXT).filter(([code]) => code !== 'generic'))(
    '读文件报 %s 时显示对应的原因和办法',
    async (code, error) => {
      const file = fixture('novel.txt', '第1章 开始\n正文')
      const fileSystem = { ...nodeTestSecureFileSystem, readText: vi.fn(async () => { throw new Error(code) }) }
      await expect(importFailure(file, fileSystem)).resolves.toEqual({ success: false, error })
    },
  )

  it('超过 128 MB 的选择说出以 MB 计的总量上限', async () => {
    const file = fixture('huge.txt', '')
    fs.truncateSync(file, 128 * 1024 * 1024 + 1)
    await expect(importFailure(file, nodeTestSecureFileSystem)).resolves.toEqual({
      success: false,
      error: '文件一共超过 128 MB，请分几次导入。',
    })
  })

  describe.runIf(process.platform === 'win32')('真实的 Windows 安全读文件层', () => {
    it('GBK 编码的 .txt 说不是 UTF-8，办法是另存为 UTF-8', async () => {
      const gbk = Buffer.from('b5da31d5c220d3eed2b90a', 'hex')
      await expect(importFailure(fixture('gbk.txt', gbk))).resolves.toEqual({
        success: false,
        error: READ_FAILURE_TEXT.SECURE_FS_INVALID_TEXT,
      })
    })

    it('超过 64 MB 的单个 .txt 说文件超过 64 MB，不说所选文件总大小超限', async () => {
      const file = fixture('oversized.txt', '')
      fs.truncateSync(file, 64 * 1024 * 1024 + 1)
      await expect(importFailure(file)).resolves.toEqual({
        success: false,
        error: READ_FAILURE_TEXT.SECURE_FS_FILE_TOO_LARGE,
      })
    })

    it.each(['RD', 'R'])('没有读取权限（拒绝 %s）时说系统不让打开', async (rights) => {
      const file = fixture('denied.txt', '第1章 开始\n正文')
      await expect(withDeniedRead(file, rights, () => importFailure(file))).resolves.toEqual({
        success: false,
        error: READ_FAILURE_TEXT.SECURE_FS_OPEN_FAILED,
      })
    })

    it('文件被别的程序独占打开时说正被占用', async () => {
      const file = fixture('held.txt', '第1章 开始\n正文')
      const held = fs.openSync(file, fs.constants.O_RDONLY | UV_FS_O_EXLOCK)
      try {
        await expect(importFailure(file)).resolves.toEqual({
          success: false,
          error: READ_FAILURE_TEXT.SECURE_FS_FILE_IN_USE,
        })
      } finally {
        fs.closeSync(held)
      }
    }, 30_000)
  })
})


const globalEnvironmentKeys = ['AI_NOVEL_APP_DATA_HOME', 'AI_NOVEL_LEGACY_SOURCE_HOME', 'AI_NOVEL_VELA_HOME'] as const
let globalFixtureRoot = ''
const previousGlobalEnvironment = new Map<string, string | undefined>()
beforeAll(async () => {
  for (const key of globalEnvironmentKeys) previousGlobalEnvironment.set(key, process.env[key])
  const cache = path.resolve('.runtime/.cache')
  fs.mkdirSync(cache, { recursive: true })
  globalFixtureRoot = fs.mkdtempSync(path.join(cache, 'controller-global-import-controller-secure-file-'))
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
