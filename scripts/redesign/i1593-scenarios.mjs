import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { storedZip } from '../../electron/services/__tests__/epub-test-fixture.ts'
import { CANONICAL_PROJECT_DATABASE, CANONICAL_PROJECT_DIRECTORY } from '../../src/shared/project-format.ts'
import { chooseProjectDirectoryGrant } from '../project-directory-grant.mjs'
import * as stage from './pages/stage.mjs'
import { countUnits } from './stage-sample.mjs'

const Database = createRequire(import.meta.url)('better-sqlite3')

const SOURCE_BOOK = Object.freeze({
  name: '断碑录',
  genre: '悬疑',
  targetAudience: '全龄',
  synopsis: [
    '# 情节大纲', '',
    '## 第1章：雨夜残拓', '沈砚在雨夜收到半块断碑拓片，发现与十年前旧港失踪案直接相连。', '',
    '## 第2章：水下三响', '潜入旧闸口寻找暗格，水底传来三声沉闷的敲击与铁链回音。', '',
    '## 第3章：兽腹暗纹', '借火折子破译青铜兽腹上的刻痕，指向沉船档案里的最后一页。',
  ].join('\n'),
  chapters: [
    { chapterNumber: 1, title: '雨夜叩门声', content: '雨点砸在青石瓦片上，门外忽然响起三声急促的叩门。沈砚放下手中未干的拓纸，挑亮煤油灯，看见门缝下塞进半截浸湿的旧碑拓片。' },
    { chapterNumber: 2, title: '水下三下板', content: '旧闸口的水面漆黑如墨，铁链在潮声里轻轻晃动。他顺着石阶潜入水下，指尖刚触到锈蚀的铜环，闸板后方便传来三声清晰的敲击。' },
    { chapterNumber: 3, title: '兽腹下的三响', content: '火折子在潮湿的石室里亮起，微光映出青铜兽腹下深浅不一的刻痕。沈砚逐字核对拓片上的缺口，终于拼出十年前那份失踪名录的编号。' },
  ],
})

const EPUB_CHAPTERS = Object.freeze([
  { chapterNumber: 1, title: '碑裂', content: '长夜无风，石阶上的断碑突然发出一声细微的裂响，露出一截泛青的铜匣。' },
  { chapterNumber: 2, title: '潮生', content: '江水在子时漫上旧码头，渡口灯笼映出漂浮的木牌，上面刻着陌生的船号。' },
  { chapterNumber: 3, title: '归航', content: '天亮前雾气渐渐散去，远处驶来一艘无帆旧船，甲板上整齐摆着三盏风灯。' },
])

const TARGET_BOOKS = Object.freeze({
  txt: '验参考TXT',
  md: '验参考MD',
  epub: '验参考EPUB',
  styleTxt: '验文风TXT',
  styleMd: '验文风MD',
  styleEpub: '验文风EPUB',
})

function buildStandardEpubFile(filePath) {
  const archive = storedZip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/content.opf"/></rootfiles></container>',
    'OPS/content.opf': `<package version="2.0"><manifest><item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/><item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/><item id="titlepage" href="titlepage.xhtml" media-type="application/xhtml+xml"/><item id="copyright" href="copyright.xhtml" media-type="application/xhtml+xml"/><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/><item id="ch3" href="ch3.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="cover"/><itemref idref="toc"/><itemref idref="titlepage"/><itemref idref="copyright"/><itemref idref="ch1"/><itemref idref="ch2"/><itemref idref="ch3"/></spine><guide><reference type="cover" href="cover.xhtml"/><reference type="toc" href="toc.xhtml"/><reference type="title-page" href="titlepage.xhtml"/><reference type="copyright-page" href="copyright.xhtml"/></guide></package>`,
    'OPS/cover.xhtml': '<html><head><title>封面</title></head><body><h1>断碑录</h1></body></html>',
    'OPS/toc.xhtml': `<html><head><title>目录</title></head><body><h1>目录</h1><p>卷一：风起旧港</p><ol>${EPUB_CHAPTERS.slice(0, 2).map(ch => `<li>${ch.chapterNumber}. <a href="ch${ch.chapterNumber}.xhtml">第${ch.chapterNumber}章 ${ch.title}</a></li>`).join('')}</ol><p>卷二：深水暗潮</p><ol><li>3. <a href="ch3.xhtml">第3章 ${EPUB_CHAPTERS[2].title}</a></li></ol></body></html>`,
    'OPS/titlepage.xhtml': '<html><head><title>断碑录</title></head><body><h1>断碑录</h1><p>断碑录 · 作者：测试</p></body></html>',
    'OPS/copyright.xhtml': '<html><head><title>版权信息</title></head><body><h1>版权信息</h1><p>书名：断碑录</p><p>作者：沈砚</p><p>策划编辑：张三</p><p>出版时间：2026年5月</p><p>字数：30万字</p><p>电子书制作：青石数字</p><p>版权所有，侵权必究。</p></body></html>',
    ...Object.fromEntries(EPUB_CHAPTERS.map((ch, index) => [
      `OPS/ch${ch.chapterNumber}.xhtml`,
      index === 0
        ? `<html><head><title>《断碑录》第${ch.chapterNumber}章 ${ch.title}</title></head><body><h1>${ch.title}</h1><p>${ch.content}</p></body></html>`
        : index === 1
          ? `<html><head><title>断碑录_第${ch.chapterNumber}章 ${ch.title}</title></head><body><h1>${ch.title}</h1><p>${ch.content}</p></body></html>`
          : `<html><head><title>第${ch.chapterNumber}章 ${ch.title}_断碑录</title></head><body><h1>${ch.title}</h1><p>${ch.content}</p></body></html>`,
    ])),
  })
  fs.writeFileSync(filePath, archive)
}

async function withStubbedOpenDialog(app, filePaths, run) {
  await app.evaluate(({ dialog }, selected) => {
    globalThis.__i1593OriginalOpenDialog = dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: selected })
  }, filePaths)
  try {
    return await run()
  } finally {
    await app.evaluate(({ dialog }) => {
      if (globalThis.__i1593OriginalOpenDialog) {
        dialog.showOpenDialog = globalThis.__i1593OriginalOpenDialog
        delete globalThis.__i1593OriginalOpenDialog
      }
    })
  }
}

async function openImportDialog(page) {
  await page.keyboard.press('ControlOrMeta+K')
  const input = page.getByRole('dialog', { name: '搜索与跳转' }).getByRole('combobox')
  await input.waitFor({ state: 'visible' })
  await input.fill('小说拆解与仿写')
  await page.getByRole('option', { name: '小说拆解与仿写' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.waitFor({ state: 'visible' })
  return dialog
}

function readPersistedReferenceChapters(projectPath) {
  const dbPath = path.join(projectPath, CANONICAL_PROJECT_DIRECTORY, CANONICAL_PROJECT_DATABASE)
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 10_000 })
  try {
    return db.prepare(`
      SELECT chapter_number AS number, source_chapter_number AS sourceNumber, title, content_snapshot AS content
      FROM import_run_chapters
      ORDER BY chapter_number ASC
    `).all()
  } finally {
    db.close()
  }
}

async function createBook(app, page, roots, invoke, name) {
  const grant = await chooseProjectDirectoryGrant(app, page, roots.projects)
  const created = await invoke(page, 'project:create', {
    parentGrantId: grant.grantId, name, genre: SOURCE_BOOK.genre, targetAudience: SOURCE_BOOK.targetAudience, writingLanguage: 'zh-CN',
  }, randomUUID(), null)
  assert.equal(created.success, true, created.error)
  const opened = await invoke(page, 'project:open', created.projectPath, randomUUID(), null)
  assert.equal(opened.success, true, opened.error)
  return { ...created, leaseId: opened.project.sessionLease }
}

async function seedExportAndTargetBooks({ app, page, roots, invoke, reload }) {
  const created = await createBook(app, page, roots, invoke, SOURCE_BOOK.name)
  const session = { projectId: created.projectId, projectPath: created.projectPath, leaseId: created.leaseId }
  assert.equal((await invoke(page, 'db:project-core-update', {
    coreOutline: '雨夜断碑引发十年旧案。', premise: '半块断碑拓片牵出沉船名录。', worldbuilding: '旧港潮汐与青铜闸口。',
    synopsis: SOURCE_BOOK.synopsis, totalChapters: 12, wordsPerChapter: 2000,
  }, created.projectPath, session)).success, true)
  for (const ch of SOURCE_BOOK.chapters) {
    assert.equal((await invoke(page, 'db:blueprint-upsert', {
      chapterNumber: ch.chapterNumber, title: ch.title, role: '发展', purpose: '推进主线线索', keyEvents: ch.title, characters: [],
    }, created.projectPath, session)).success, true)
  }
  assert.equal((await invoke(page, 'db:draft-import-finalized-batch', {
    operationId: randomUUID(),
    chapters: SOURCE_BOOK.chapters.map(ch => ({ ...ch, wordCount: countUnits(ch.content) })),
  }, created.projectPath, session)).success, true)

  const targets = {}
  for (const [key, bookName] of Object.entries(TARGET_BOOKS)) {
    targets[key] = (await createBook(app, page, roots, invoke, bookName)).projectPath
  }
  fs.writeFileSync(path.join(roots.temp, 'i1593-targets.json'), JSON.stringify(targets), 'utf8')
  await reload()
  await stage.openFromLibrary(page, SOURCE_BOOK.name)
  await stage.stageButton(page, '正文').waitFor({ state: 'visible' })
}

async function verifyReferenceFormat({
  app, page, shoot, previousName, targetName, targetPath, filePath, shotName, expectedChapters,
  intentTestId = 'import-purpose-reference',
}) {
  await stage.backToLibrary(page, previousName)
  await stage.openFromLibrary(page, targetName)
  const dialog = await openImportDialog(page)
  await dialog.getByTestId(intentTestId).click()
  await dialog.getByTestId('import-step-next').click()
  await dialog.getByTestId('import-target-current').click()

  await withStubbedOpenDialog(app, [filePath], async () => {
    const chooseButton = dialog.getByTestId('import-source-choose')
    await chooseButton.click()
    await assert.doesNotReject(async () => {
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline) {
        if (readPersistedReferenceChapters(targetPath).length > 0 && await chooseButton.isEnabled()) return
        await page.waitForTimeout(100)
      }
      throw new Error(`${shotName}: timed out waiting for persisted reference chapters`)
    })
    await dialog.locator('.import-splitting').waitFor({ state: 'hidden', timeout: 20_000 })
    await dialog.locator('.import-preview-title').filter({ hasText: expectedChapters[0].title }).waitFor({ state: 'visible', timeout: 20_000 })
  })

  const previewSummary = (await dialog.locator('.import-preview-head').innerText()).trim()
  const previewRows = await dialog.locator('.import-preview-row').evaluateAll(rows => rows.map(row => ({
    number: Number(row.querySelector('.import-preview-no')?.textContent?.trim()),
    title: row.querySelector('.import-preview-title')?.textContent?.trim() ?? '',
    meta: row.querySelector('.import-preview-meta')?.textContent?.trim() ?? '',
  })))

  assert.equal(previewRows.length, expectedChapters.length, `${shotName}: preview row count mismatch`)
  assert.deepEqual(previewRows.map(row => row.number), expectedChapters.map(ch => ch.chapterNumber), `${shotName}: chapter numbers shifted`)
  assert.deepEqual(previewRows.map(row => row.title), expectedChapters.map(ch => ch.title), `${shotName}: chapter titles mismatch`)
  const zeroWordPreviewRows = previewRows.filter(row => /^0\s*字/u.test(row.meta)).length
  assert.equal(zeroWordPreviewRows, 0, `${shotName}: unexpected 0-word fake chapter in preview`)
  for (let index = 0; index < expectedChapters.length; index += 1) {
    const expectedUnits = countUnits(expectedChapters[index].content)
    assert.ok(previewRows[index].meta.includes(`${expectedUnits}`), `${shotName} ch${index + 1}: expected ${expectedUnits} in "${previewRows[index].meta}"`)
  }

  await shoot(shotName)

  const persisted = readPersistedReferenceChapters(targetPath)
  assert.deepEqual(
    persisted.map(row => ({ number: row.number, sourceNumber: row.sourceNumber, title: row.title, content: row.content })),
    expectedChapters.map(ch => ({ number: ch.chapterNumber, sourceNumber: ch.chapterNumber, title: ch.title, content: ch.content })),
    `${shotName}: persisted SQLite chapters mismatch`,
  )
  const zeroWordPersisted = persisted.filter(row => countUnits(row.content) === 0).length
  assert.equal(zeroWordPersisted, 0, `${shotName}: persisted 0-word chapter found`)

  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })

  return {
    previewSummary,
    previewCount: previewRows.length,
    previewNumbers: previewRows.map(row => row.number),
    previewTitles: previewRows.map(row => row.title),
    previewMeta: previewRows.map(row => row.meta),
    zeroWordCount: zeroWordPreviewRows + zeroWordPersisted,
    persistedCount: persisted.length,
    persistedNumbers: persisted.map(row => row.number),
    persistedSourceNumbers: persisted.map(row => row.sourceNumber),
    persistedWordCounts: persisted.map(row => countUnits(row.content)),
    expectedWordCounts: expectedChapters.map(ch => countUnits(ch.content)),
  }
}

export const I1593_SCENARIOS = {
  'i1593-reference-export-roundtrip': {
    model: false,
    setup: seedExportAndTargetBooks,
    run: async ({ app, page, roots, shoot }) => {
      const targets = JSON.parse(fs.readFileSync(path.join(roots.temp, 'i1593-targets.json'), 'utf8'))
      const exportDir = path.join(roots.temp, 'i1593-exports')
      fs.mkdirSync(exportDir, { recursive: true })

      await stage.openWorkMenuItem(page, SOURCE_BOOK.name, '导出…')
      const exportDialog = page.getByRole('dialog', { name: '导出项目' })
      await exportDialog.waitFor({ state: 'visible' })
      await withStubbedOpenDialog(app, [exportDir], async () => {
        const outlineCheckbox = exportDialog.getByRole('checkbox', { name: '包含故事大纲' })
        await exportDialog.getByRole('radio', { name: '纯文本 TXT' }).click()
        assert.equal(await outlineCheckbox.isChecked(), true, '纯文本 TXT 默认勾选包含故事大纲')
        await exportDialog.getByRole('button', { name: '选择目录并导出' }).click()
        await exportDialog.getByRole('status').filter({ hasText: '已导出到：' }).filter({ hasText: '.txt' }).waitFor({ state: 'visible', timeout: 20_000 })

        await exportDialog.getByRole('radio', { name: '合并 Markdown' }).click()
        assert.equal(await outlineCheckbox.isChecked(), true, '合并 Markdown 默认勾选包含故事大纲')
        await exportDialog.getByRole('button', { name: '选择目录并导出' }).click()
        await exportDialog.getByRole('status').filter({ hasText: '已导出到：' }).filter({ hasText: '.md' }).waitFor({ state: 'visible', timeout: 20_000 })
      })
      await page.keyboard.press('Escape')
      await exportDialog.waitFor({ state: 'hidden' })

      const txtPath = path.join(exportDir, `${SOURCE_BOOK.name}.txt`)
      const mdPath = path.join(exportDir, `${SOURCE_BOOK.name}.md`)
      const epubPath = path.join(exportDir, `${SOURCE_BOOK.name}.epub`)
      const exportedTxt = fs.readFileSync(txtPath, 'utf8')
      const bannerRule = '='.repeat(SOURCE_BOOK.name.length * 2)
      const bannerPrefix = `${SOURCE_BOOK.name}\n${bannerRule}\n\n`
      const outlineIndex = exportedTxt.indexOf('情节大纲', bannerPrefix.length)
      const closingRuleIndex = exportedTxt.indexOf(`\n\n${bannerRule}\n\n`, outlineIndex)
      const firstChapterIndex = exportedTxt.indexOf('第1章 雨夜叩门声')
      assert.ok(
        exportedTxt.startsWith(bannerPrefix)
          && outlineIndex >= bannerPrefix.length
          && closingRuleIndex > outlineIndex
          && firstChapterIndex > closingRuleIndex,
        'TXT 必须含书名、开篇与闭合 ====== 分隔线，且大纲与闭合分隔线均位于首章标题之前',
      )
      const exportedMd = fs.readFileSync(mdPath, 'utf8')
      assert.ok(exportedMd.includes('# 情节大纲') && exportedMd.includes('## 第1章：雨夜残拓') && exportedMd.includes('# 第1章 雨夜叩门声'), '合并 Markdown 必须含前置大纲与正文')
      buildStandardEpubFile(epubPath)

      return {
        txt: await verifyReferenceFormat({ app, page, shoot, previousName: SOURCE_BOOK.name, targetName: TARGET_BOOKS.txt, targetPath: targets.txt, filePath: txtPath, shotName: 'i1593-ref-txt', expectedChapters: SOURCE_BOOK.chapters }),
        mergedMdWithOutline: await verifyReferenceFormat({ app, page, shoot, previousName: TARGET_BOOKS.txt, targetName: TARGET_BOOKS.md, targetPath: targets.md, filePath: mdPath, shotName: 'i1593-ref-md-outline', expectedChapters: SOURCE_BOOK.chapters }),
        standardEpub: await verifyReferenceFormat({ app, page, shoot, previousName: TARGET_BOOKS.md, targetName: TARGET_BOOKS.epub, targetPath: targets.epub, filePath: epubPath, shotName: 'i1593-ref-epub', expectedChapters: EPUB_CHAPTERS }),
        styleOnlyTxt: await verifyReferenceFormat({ app, page, shoot, previousName: TARGET_BOOKS.epub, targetName: TARGET_BOOKS.styleTxt, targetPath: targets.styleTxt, filePath: txtPath, shotName: 'i1593-style-txt', expectedChapters: SOURCE_BOOK.chapters, intentTestId: 'import-intent-style-only' }),
        styleOnlyMdWithOutline: await verifyReferenceFormat({ app, page, shoot, previousName: TARGET_BOOKS.styleTxt, targetName: TARGET_BOOKS.styleMd, targetPath: targets.styleMd, filePath: mdPath, shotName: 'i1593-style-md-outline', expectedChapters: SOURCE_BOOK.chapters, intentTestId: 'import-intent-style-only' }),
        styleOnlyEpub: await verifyReferenceFormat({ app, page, shoot, previousName: TARGET_BOOKS.styleMd, targetName: TARGET_BOOKS.styleEpub, targetPath: targets.styleEpub, filePath: epubPath, shotName: 'i1593-style-epub', expectedChapters: EPUB_CHAPTERS, intentTestId: 'import-intent-style-only' }),
      }
    },
  },
}
