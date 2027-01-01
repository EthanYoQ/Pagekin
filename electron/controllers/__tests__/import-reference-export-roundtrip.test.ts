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

  it('含前置 # 情节大纲（带 ## 第1章 纲要条）的合并 Markdown 不拆出大纲伪章且严格对齐 1..3 章', async () => {
    choose('断碑录-含大纲.md', mergedMdWithOutline)
    const sample = await invoke('dialog:select-style-sample-file', projectRoot, session)
    expect(sample?.success).toBe(true)
    expect(sample?.chapterCount).toBe(3)
    expect(sample?.chapterTitles).toEqual(['雨夜叩门声', '水下三下板', '兽腹下的三响'])
    expect(sample?.sampleTexts?.[0]).toBe('雨夜叩门声\n雨点砸在瓦片上，门外响起三声叩门。')

    const result = await selectReference('md-with-outline')
    expect(result?.success).toBe(true)
    expect(result?.preparation?.inspection?.chapterCount).toBe(3)
    expect(result?.preparation?.inspection?.preview).toEqual([
      { number: 1, title: '雨夜叩门声', wordCount: countDraftUnits('雨点砸在瓦片上，门外响起三声叩门。'), targetStatus: 'new' },
      { number: 2, title: '水下三下板', wordCount: countDraftUnits('水底浑浊，铜环发出闷响。'), targetStatus: 'new' },
      { number: 3, title: '兽腹下的三响', wordCount: countDraftUnits('火折子映出青铜兽腹上的刻痕。'), targetStatus: 'new' },
    ])
    reopen()
    expect(persistedReferenceChapters('md-with-outline')).toEqual([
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

  it('拆解参考书导入含前置扉页且仅 head title 含章号的标准 EPUB 不顺延章号、不重复标题', async () => {
    choose('断碑录.epub', standardEpub)
    const result = await selectReference('epub-standard-ref')
    expect(result?.success).toBe(true)
    expect(result?.preparation?.inspection?.chapterCount).toBe(3)
    expect(result?.preparation?.inspection?.preview).toEqual([
      { number: 1, title: '碑裂', wordCount: countDraftUnits('正文一，风吹过断碑。'), targetStatus: 'new' },
      { number: 2, title: '潮生', wordCount: countDraftUnits('正文二，江水漫上石阶。'), targetStatus: 'new' },
      { number: 3, title: '归航', wordCount: countDraftUnits('正文三，灯火照见河面。'), targetStatus: 'new' },
    ])
    reopen()
    expect(persistedReferenceChapters('epub-standard-ref')).toEqual([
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

  it('导入我的原稿导入含前置 titlepage.xhtml 的标准 EPUB 不撞号且无需手动删扉页', async () => {
    choose('断碑录-原稿.epub', standardEpub)
    const selected = await invoke('dialog:select-novel-files', {
      runId: 'epub-author-standard',
      purpose: 'author-manuscript',
      locale: 'zh-CN',
      expectedProjectPath: projectRoot,
    }, session)
    expect(selected?.success).toBe(true)
    const preview = await invoke('db:import-run-author-preview', selected!.inspection!.inspectionId, projectRoot)
    expect(preview.classification).toBe('ready')
    expect(preview.requiresDecision).toBeFalsy()
    expect(preview.newChapterNumbers).toEqual([1, 2, 3])
    expect(preview.chapters.map(ch => ({ number: ch.number, title: ch.title }))).toEqual([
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
  })
})
