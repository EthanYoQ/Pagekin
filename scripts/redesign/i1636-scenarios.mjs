import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { chooseProjectDirectoryGrant } from '../project-directory-grant.mjs'
import * as stage from './pages/stage.mjs'
import { countUnits } from './stage-sample.mjs'

const BOOK = Object.freeze({
  name: '断碑录',
  genre: '悬疑',
  targetAudience: '全龄',
  synopsis: [
    '# 情节大纲', '',
    '## 第1章：雨夜残拓', '沈砚在**雨夜**收到半块`断碑`拓片，发现与十年前失踪案有关。', '',
    '**======**', '',
    '---', '',
    '## 第2章：水下三响', '潜入旧闸口寻找暗格，水底传来三声沉闷的敲击。', '',
    '> 本大纲已覆盖至第 2 章（全书 6 章），其余章节将在后续批次继续生成。',
  ].join('\n'),
  chapters: [
    { chapterNumber: 1, title: '雨夜叩门声', content: '雨点砸在青石瓦片上，门外传来三声急促的叩门。' },
    { chapterNumber: 2, title: '水下三下板', content: '水底浑浊不堪，锈蚀的铜环在暗流里发出闷响。' },
  ],
})

const SENTINEL_MD = '已有同名合并原稿-禁止覆盖'
const SENTINEL_TXT = '已有同名纯文本原稿-禁止覆盖'

async function withExportDirDialog(app, exportDir, run) {
  await app.evaluate(({ dialog }, targetDir) => {
    globalThis.__i1636OriginalOpenDialog = dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetDir] })
  }, exportDir)
  try {
    return await run()
  } finally {
    await app.evaluate(({ dialog }) => {
      if (globalThis.__i1636OriginalOpenDialog) {
        dialog.showOpenDialog = globalThis.__i1636OriginalOpenDialog
        delete globalThis.__i1636OriginalOpenDialog
      }
    })
  }
}

async function seedBook({ app, page, roots, invoke, reload }) {
  const grant = await chooseProjectDirectoryGrant(app, page, roots.projects)
  const created = await invoke(page, 'project:create', {
    parentGrantId: grant.grantId, name: BOOK.name, genre: BOOK.genre, targetAudience: BOOK.targetAudience, writingLanguage: 'zh-CN',
  }, randomUUID(), null)
  assert.equal(created.success, true, created.error)
  const opened = await invoke(page, 'project:open', created.projectPath, randomUUID(), null)
  assert.equal(opened.success, true, opened.error)
  const session = { projectId: created.projectId, projectPath: created.projectPath, leaseId: opened.project.sessionLease }
  assert.equal((await invoke(page, 'db:project-core-update', {
    coreOutline: '断碑拓片牵出十年旧案。', premise: '雨夜叩门与沉船名录。', worldbuilding: '旧港青铜闸口。',
    synopsis: BOOK.synopsis, totalChapters: 6, wordsPerChapter: 2000,
  }, created.projectPath, session)).success, true)
  assert.equal((await invoke(page, 'db:draft-import-finalized-batch', {
    operationId: randomUUID(),
    chapters: BOOK.chapters.map(ch => ({ ...ch, wordCount: countUnits(ch.content) })),
  }, created.projectPath, session)).success, true)
  await reload()
  await stage.openFromLibrary(page, BOOK.name)
  await stage.stageButton(page, '正文').waitFor({ state: 'visible' })
}

async function exportCurrentOption(dialog, exportDir) {
  const before = new Set(fs.readdirSync(exportDir))
  const status = dialog.getByRole('status')
  const alert = dialog.getByRole('alert')
  const prevStatus = (await status.count()) > 0 ? (await status.innerText()).trim() : ''
  await dialog.getByRole('button', { name: '选择目录并导出', exact: true }).click()
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if ((await alert.count()) > 0) {
      const alertText = (await alert.innerText()).trim()
      throw new Error(`导出返回错误提示：${alertText}`)
    }
    const added = fs.readdirSync(exportDir).filter(name => !before.has(name))
    if (added.length > 1) {
      throw new Error(`单次导出意外新增了多个条目：${added.join('、')}`)
    }
    if (added.length === 1 && (await status.count()) > 0) {
      const text = (await status.innerText()).trim()
      if (text.startsWith('已导出到：') && text !== prevStatus && text.includes(added[0])) {
        return { createdName: added[0], statusText: text }
      }
    }
    await dialog.page().waitForTimeout(100)
  }
  throw new Error('等待导出完成与落盘新文件超时')
}

export const I1636_SCENARIOS = {
  'i1636-export-outline': {
    model: false,
    setup: seedBook,
    run: async ({ app, page, roots, shoot, assertDialogVisibility }) => {
      const exportDir = path.join(roots.temp, 'i1636-exports')
      fs.mkdirSync(exportDir, { recursive: true })
      const existingMd = path.join(exportDir, `${BOOK.name}.md`)
      const existingTxt = path.join(exportDir, `${BOOK.name}.txt`)
      fs.writeFileSync(existingMd, SENTINEL_MD, 'utf8')
      fs.writeFileSync(existingTxt, SENTINEL_TXT, 'utf8')

      await stage.openWorkMenuItem(page, BOOK.name, '导出…')
      const dialog = page.getByRole('dialog', { name: '导出项目' })
      await dialog.waitFor({ state: 'visible' })
      const outline = dialog.getByRole('checkbox', { name: '包含故事大纲' })
      assert.equal(await outline.isVisible(), true)
      assert.equal(await outline.isChecked(), true)

      const visibility1440 = await assertDialogVisibility({ maxWidth: 1280, requireVisible: true })
      const summary = {}

      await withExportDirDialog(app, exportDir, async () => {
        const mergedOn = await exportCurrentOption(dialog, exportDir)
        assert.match(mergedOn.createdName, /^断碑录-.+\.md$/u)
        const mergedOnBody = fs.readFileSync(path.join(exportDir, mergedOn.createdName), 'utf8')
        assert.ok(mergedOnBody.includes('# 情节大纲') && mergedOnBody.includes('# 第1章 雨夜叩门声'))
        summary.mergedWithOutline = { file: mergedOn.createdName, hasOutline: true }

        await dialog.getByRole('radio', { name: '分章 Markdown' }).click()
        assert.equal(await outline.isVisible(), true)
        assert.equal(await outline.isChecked(), true)
        const splitOn = await exportCurrentOption(dialog, exportDir)
        const splitOnFiles = fs.readdirSync(path.join(exportDir, splitOn.createdName)).sort()
        assert.deepEqual(splitOnFiles, ['00_故事大纲.md', 'chapter_1.md', 'chapter_2.md'])
        assert.equal(fs.readFileSync(path.join(exportDir, splitOn.createdName, '00_故事大纲.md'), 'utf8'), BOOK.synopsis)
        await shoot('i1636-export-split-1440')
        summary.splitWithOutline = { folder: splitOn.createdName, files: splitOnFiles }

        await dialog.getByRole('radio', { name: '纯文本 TXT' }).click()
        assert.equal(await outline.isVisible(), true)
        assert.equal(await outline.isChecked(), true)
        const txtOn = await exportCurrentOption(dialog, exportDir)
        assert.match(txtOn.createdName, /^断碑录-.+\.txt$/u)
        const txtOnBody = fs.readFileSync(path.join(exportDir, txtOn.createdName), 'utf8')
        assert.ok(txtOnBody.startsWith('断碑录\n======\n\n情节大纲\n\n第1章：雨夜残拓\n沈砚在雨夜收到半块断碑拓片'))
        assert.ok(txtOnBody.includes('本大纲已覆盖至第 2 章（全书 6 章），其余章节将在后续批次继续生成。\n\n======\n\n第1章 雨夜叩门声\n\n雨点砸在青石瓦片上'))
        assert.equal(txtOnBody.includes('**'), false)
        assert.equal(txtOnBody.includes('`'), false)
        assert.equal(txtOnBody.includes('> '), false)
        assert.equal(txtOnBody.split('\n======\n').length - 1, 2)
        await page.setViewportSize({ width: 1280, height: 900 })
        const visibility1280 = await assertDialogVisibility({ maxWidth: 1280, requireVisible: true })
        await shoot('i1636-export-txt-1280')
        await page.setViewportSize({ width: 1440, height: 900 })
        summary.txtWithOutline = { file: txtOn.createdName, hasOutline: true, visibility1280Ok: visibility1280.ok }

        await outline.uncheck()
        assert.equal(await outline.isChecked(), false)
        const txtOff = await exportCurrentOption(dialog, exportDir)
        const txtOffBody = fs.readFileSync(path.join(exportDir, txtOff.createdName), 'utf8')
        assert.ok(txtOffBody.startsWith('断碑录\n======\n\n第1章 雨夜叩门声\n\n'))
        assert.equal(txtOffBody.includes('情节大纲'), false)
        summary.txtWithoutOutline = { file: txtOff.createdName, hasOutline: false }

        await dialog.getByRole('radio', { name: '分章 Markdown' }).click()
        assert.equal(await outline.isVisible(), true)
        assert.equal(await outline.isChecked(), false)
        const splitOff = await exportCurrentOption(dialog, exportDir)
        const splitOffFiles = fs.readdirSync(path.join(exportDir, splitOff.createdName)).sort()
        assert.deepEqual(splitOffFiles, ['chapter_1.md', 'chapter_2.md'])
        summary.splitWithoutOutline = { folder: splitOff.createdName, files: splitOffFiles }

        await dialog.getByRole('radio', { name: '合并 Markdown' }).click()
        assert.equal(await outline.isVisible(), true)
        assert.equal(await outline.isChecked(), false)
        const mergedOff = await exportCurrentOption(dialog, exportDir)
        const mergedOffBody = fs.readFileSync(path.join(exportDir, mergedOff.createdName), 'utf8')
        assert.equal(mergedOffBody.includes('情节大纲'), false)
        assert.ok(mergedOffBody.includes('# 第1章 雨夜叩门声'))
        summary.mergedWithoutOutline = { file: mergedOff.createdName, hasOutline: false }
      })

      assert.equal(fs.readFileSync(existingMd, 'utf8'), SENTINEL_MD, '已有同名 .md 文件不得被覆盖')
      assert.equal(fs.readFileSync(existingTxt, 'utf8'), SENTINEL_TXT, '已有同名 .txt 文件不得被覆盖')
      return {
        visibility1440Ok: visibility1440.ok,
        sentinelsUntouched: true,
        ...summary,
      }
    },
  },
}
