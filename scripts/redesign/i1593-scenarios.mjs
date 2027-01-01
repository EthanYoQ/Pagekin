import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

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
    '# 情节大纲',
    '',
    '## 第1章：雨夜残拓',
    '沈砚在雨夜收到半块断碑拓片，发现与十年前旧港失踪案直接相连。',
    '',
    '## 第2章：水下三响',
    '潜入旧闸口寻找暗格，水底传来三声沉闷的敲击与铁链回音。',
    '',
    '## 第3章：兽腹暗纹',
    '借火折子破译青铜兽腹上的刻痕，指向沉船档案里的最后一页。',
  ].join('\n'),
  chapters: [
    {
      chapterNumber: 1,
      title: '雨夜叩门声',
      content: '雨点砸在青石瓦片上，门外忽然响起三声急促的叩门。沈砚放下手中未干的拓纸，挑亮煤油灯，看见门缝下塞进半截浸湿的旧碑拓片。',
    },
    {
      chapterNumber: 2,
      title: '水下三下板',
      content: '旧闸口的水面漆黑如墨，铁链在潮声里轻轻晃动。他顺着石阶潜入水下，指尖刚触到锈蚀的铜环，闸板后方便传来三声清晰的敲击。',
    },
    {
      chapterNumber: 3,
      title: '兽腹下的三响',
      content: '火折子在潮湿的石室里亮起，微光映出青铜兽腹下深浅不一的刻痕。沈砚逐字核对拓片上的缺口，终于拼出十年前那份失踪名录的编号。',
    },
  ],
})

const EPUB_CHAPTERS = Object.freeze([
  {
    chapterNumber: 1,
    title: '碑裂',
    content: '长夜无风，石阶上的断碑突然发出一声细微的裂响，露出一截泛青的铜匣。',
  },
  {
    chapterNumber: 2,
    title: '潮生',
    content: '江水在子时漫上旧码头，渡口灯笼映出漂浮的木牌，上面刻着陌生的船号。',
  },
  {
    chapterNumber: 3,
    title: '归航',
    content: '天亮前雾气渐渐散去，远处驶来一艘无帆旧船，甲板上整齐摆着三盏风灯。',
  },
])

const TARGET_BOOKS = Object.freeze({
  txt: '验参考TXT',
  md: '验参考MD',
  epub: '验参考EPUB',
})

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function storedZip(files) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const [fileName, value] of Object.entries(files)) {
    const name = Buffer.from(fileName, 'utf8')
    const content = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8')
    const checksum = crc32(content)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(content.length, 18)
    local.writeUInt32LE(content.length, 22)
    local.writeUInt16LE(name.length, 26)
    localParts.push(local, name, content)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(content.length, 20)
    central.writeUInt32LE(content.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)
    offset += local.length + name.length + content.length
  }
  const centralDirectory = Buffer.concat(centralParts)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, centralDirectory, end])
}

function buildStandardEpubFile(filePath) {
  const archive = storedZip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/content.opf"/></rootfiles></container>',
    'OPS/content.opf': `<package version="2.0"><manifest>
      <item id="titlepage" href="titlepage.xhtml" media-type="application/xhtml+xml"/>
      <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
      <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      <item id="ch3" href="ch3.xhtml" media-type="application/xhtml+xml"/>
    </manifest><spine>
      <itemref idref="titlepage"/>
      <itemref idref="ch1"/>
      <itemref idref="ch2"/>
      <itemref idref="ch3"/>
    </spine></package>`,
    'OPS/titlepage.xhtml': '<html><head><title>断碑录</title></head><body><h1>断碑录</h1><p>断碑录 · 作者：测试</p></body></html>',
    ...Object.fromEntries(EPUB_CHAPTERS.map(ch => [
      `OPS/ch${ch.chapterNumber}.xhtml`,
      `<html><head><title>第${ch.chapterNumber}章 ${ch.title}</title></head><body><h1>${ch.title}</h1><p>${ch.content}</p></body></html>`,
    ])),
  })
  fs.writeFileSync(filePath, archive)
}

async function stubOpenDialog(app, filePaths) {
  await app.evaluate(({ dialog }, selected) => {
    globalThis.__i1593OriginalOpenDialog = dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: selected })
  }, filePaths)
}

async function restoreOpenDialog(app) {
  await app.evaluate(({ dialog }) => {
    if (globalThis.__i1593OriginalOpenDialog) {
      dialog.showOpenDialog = globalThis.__i1593OriginalOpenDialog
      delete globalThis.__i1593OriginalOpenDialog
    }
  })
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

async function createTargetProject(app, page, roots, invoke, name) {
  const grant = await chooseProjectDirectoryGrant(app, page, roots.projects)
  const created = await invoke(page, 'project:create', {
    parentGrantId: grant.grantId,
    name,
    genre: '悬疑',
    targetAudience: '全龄',
    writingLanguage: 'zh-CN',
  }, randomUUID(), null)
  assert.equal(created.success, true, created.error)
  return created.projectPath
}

async function seedExportAndTargetBooks({ app, page, roots, invoke, reload }) {
  const sourceGrant = await chooseProjectDirectoryGrant(app, page, roots.projects)
  const created = await invoke(page, 'project:create', {
    parentGrantId: sourceGrant.grantId,
    name: SOURCE_BOOK.name,
    genre: SOURCE_BOOK.genre,
    targetAudience: SOURCE_BOOK.targetAudience,
    writingLanguage: 'zh-CN',
  }, randomUUID(), null)
  assert.equal(created.success, true, created.error)
  const opened = await invoke(page, 'project:open', created.projectPath, randomUUID(), null)
  assert.equal(opened.success, true, opened.error)
  const session = { projectId: created.projectId, projectPath: created.projectPath, leaseId: opened.project.sessionLease }

  const coreResult = await invoke(page, 'db:project-core-update', {
    coreOutline: '雨夜断碑引发十年旧案。',
    premise: '半块断碑拓片牵出沉船名录。',
    worldbuilding: '旧港潮汐与青铜闸口。',
    synopsis: SOURCE_BOOK.synopsis,
    totalChapters: 12,
    wordsPerChapter: 2000,
  }, created.projectPath, session)
  assert.equal(coreResult.success, true, coreResult.failure?.code)

  for (const ch of SOURCE_BOOK.chapters) {
    const bp = await invoke(page, 'db:blueprint-upsert', {
      chapterNumber: ch.chapterNumber,
      title: ch.title,
      role: '发展',
      purpose: '推进主线线索',
      keyEvents: ch.title,
      characters: [],
    }, created.projectPath, session)
    assert.equal(bp.success, true, bp.failure?.code)
  }

  const imported = await invoke(page, 'db:draft-import-finalized-batch', {
    operationId: randomUUID(),
    chapters: SOURCE_BOOK.chapters.map(ch => ({
      chapterNumber: ch.chapterNumber,
      title: ch.title,
      content: ch.content,
      wordCount: countUnits(ch.content),
    })),
  }, created.projectPath, session)
  assert.equal(imported.success, true, imported.failure?.code)

  const targets = {
    txt: await createTargetProject(app, page, roots, invoke, TARGET_BOOKS.txt),
    md: await createTargetProject(app, page, roots, invoke, TARGET_BOOKS.md),
    epub: await createTargetProject(app, page, roots, invoke, TARGET_BOOKS.epub),
  }
  fs.writeFileSync(path.join(roots.temp, 'i1593-targets.json'), JSON.stringify(targets), 'utf8')

  await reload()
  await stage.openFromLibrary(page, SOURCE_BOOK.name)
  await stage.stageButton(page, '正文').waitFor({ state: 'visible' })
}

async function verifyReferenceFormat({ app, page, shoot, targetName, targetPath, filePath, shotName, expectedChapters }) {
  await stage.openFromPalette(page, targetName)
  const dialog = await openImportDialog(page)
  await dialog.getByTestId('import-purpose-reference').click()
  await dialog.getByTestId('import-step-next').click()
  await dialog.getByTestId('import-target-current').click()

  await stubOpenDialog(app, [filePath])
  try {
    await dialog.getByTestId('import-source-choose').click()
    await dialog.locator('.import-preview').waitFor({ state: 'visible', timeout: 20_000 })
  } finally {
    await restoreOpenDialog(app)
  }

  const previewSummary = (await dialog.locator('.import-preview-head').innerText()).trim()
  const previewRows = await dialog.locator('.import-preview-row').evaluateAll(rows => rows.map(row => ({
    number: Number(row.querySelector('.import-preview-no')?.textContent?.trim()),
    title: row.querySelector('.import-preview-title')?.textContent?.trim() ?? '',
    meta: row.querySelector('.import-preview-meta')?.textContent?.trim() ?? '',
  })))

  assert.equal(previewRows.length, expectedChapters.length, `${shotName}: preview row count mismatch`)
  assert.deepEqual(
    previewRows.map(row => row.number),
    expectedChapters.map(ch => ch.chapterNumber),
    `${shotName}: chapter numbers shifted`,
  )
  assert.deepEqual(
    previewRows.map(row => row.title),
    expectedChapters.map(ch => ch.title),
    `${shotName}: chapter titles mismatch`,
  )
  const zeroWordPreviewRows = previewRows.filter(row => /^0\s*字/u.test(row.meta)).length
  assert.equal(zeroWordPreviewRows, 0, `${shotName}: unexpected 0-word fake chapter in preview`)

  for (let index = 0; index < expectedChapters.length; index += 1) {
    const expectedUnits = countUnits(expectedChapters[index].content)
    assert.ok(
      previewRows[index].meta.includes(`${expectedUnits}`),
      `${shotName} ch${index + 1}: expected ${expectedUnits} in "${previewRows[index].meta}"`,
    )
  }

  await shoot(shotName)

  const persisted = readPersistedReferenceChapters(targetPath)
  assert.equal(persisted.length, expectedChapters.length, `${shotName}: persisted chapter count mismatch`)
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

      await stubOpenDialog(app, [exportDir])
      try {
        await exportDialog.getByRole('radio', { name: '纯文本 TXT' }).click()
        await exportDialog.getByRole('button', { name: '选择目录并导出' }).click()
        await exportDialog.getByRole('status').filter({ hasText: '已导出到：' }).filter({ hasText: '.txt' }).waitFor({ state: 'visible', timeout: 20_000 })

        await exportDialog.getByRole('radio', { name: '合并 Markdown' }).click()
        const outlineCheckbox = exportDialog.getByRole('checkbox')
        assert.equal(await outlineCheckbox.isChecked(), true, '合并 Markdown 默认勾选包含故事大纲')
        await exportDialog.getByRole('button', { name: '选择目录并导出' }).click()
        await exportDialog.getByRole('status').filter({ hasText: '已导出到：' }).filter({ hasText: '.md' }).waitFor({ state: 'visible', timeout: 20_000 })
      } finally {
        await restoreOpenDialog(app)
      }

      await page.keyboard.press('Escape')
      await exportDialog.waitFor({ state: 'hidden' })

      const txtPath = path.join(exportDir, `${SOURCE_BOOK.name}.txt`)
      const mdPath = path.join(exportDir, `${SOURCE_BOOK.name}.md`)
      const epubPath = path.join(exportDir, `${SOURCE_BOOK.name}.epub`)
      assert.equal(fs.existsSync(txtPath), true, '导出的 TXT 文件必须存在')
      assert.equal(fs.existsSync(mdPath), true, '导出的合并 Markdown 文件必须存在')

      const exportedTxt = fs.readFileSync(txtPath, 'utf8')
      assert.ok(exportedTxt.startsWith(`${SOURCE_BOOK.name}\n${'='.repeat(SOURCE_BOOK.name.length * 2)}\n\n第1章`), 'TXT 必须含书童标准书名与 ====== 分隔线')
      const exportedMd = fs.readFileSync(mdPath, 'utf8')
      assert.ok(exportedMd.includes('# 情节大纲') && exportedMd.includes('## 第1章：雨夜残拓') && exportedMd.includes('# 第1章 雨夜叩门声'), '合并 Markdown 必须含书头、前置大纲与正文')

      buildStandardEpubFile(epubPath)

      const txtReport = await verifyReferenceFormat({
        app,
        page,
        shoot,
        targetName: TARGET_BOOKS.txt,
        targetPath: targets.txt,
        filePath: txtPath,
        shotName: 'i1593-ref-txt',
        expectedChapters: SOURCE_BOOK.chapters,
      })

      const mdReport = await verifyReferenceFormat({
        app,
        page,
        shoot,
        targetName: TARGET_BOOKS.md,
        targetPath: targets.md,
        filePath: mdPath,
        shotName: 'i1593-ref-md-outline',
        expectedChapters: SOURCE_BOOK.chapters,
      })

      const epubReport = await verifyReferenceFormat({
        app,
        page,
        shoot,
        targetName: TARGET_BOOKS.epub,
        targetPath: targets.epub,
        filePath: epubPath,
        shotName: 'i1593-ref-epub',
        expectedChapters: EPUB_CHAPTERS,
      })

      return {
        txt: txtReport,
        mergedMdWithOutline: mdReport,
        standardEpub: epubReport,
      }
    },
  },
}
