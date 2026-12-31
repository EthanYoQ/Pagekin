import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import * as chapterView from './pages/chapter-view.mjs'
import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'
import { STAGE_SAMPLE } from './stage-sample.mjs'

const BOOK = STAGE_SAMPLE.name
const PARA_1 = '守塔人的屋子在灯塔背风的一侧，窗玻璃上积着经年的盐。他给林岚倒了一杯很淡的茶，自己却只是捧着杯子，看着炉火。'
const PARA_2 = '「你父亲也问过钟的事。」他说完这句话，就再也没有开口。'
const PARA_3 = '门外的雾钟忽地响了一声，茶面泛起细小的波纹。'
const INITIAL_CH4 = [PARA_1, PARA_2, PARA_3].join('\n\n')
const EXTERNALLY_EDITED_CH4 = ['午夜前风向转了北。', PARA_1, PARA_2, '门外只剩潮声拍打堤岸。'].join('\n\n')

const NOTE_1 = '放慢盐霜与炉火的细节描写'
const NOTE_2 = '补出守塔人低头时的神态停顿'
const NOTE_3 = '把钟声落进茶面的触感写得更冷硬'

const editsDirectories = roots => fs.readdirSync(roots.root, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isDirectory() && entry.name === 'unsaved-edits')
  .map(entry => path.join(entry.parentPath, entry.name))
const storedFiles = roots => editsDirectories(roots).flatMap(directory => fs.readdirSync(directory)
  .filter(name => name.endsWith('.json'))
  .map(name => path.join(directory, name)))
const storedEntries = roots => storedFiles(roots).map(file => JSON.parse(fs.readFileSync(file, 'utf8')))

async function until(check, label, limit = 8_000) {
  for (const started = Date.now(); !await check(); await new Promise(resolve => setTimeout(resolve, 50))) {
    assert.ok(Date.now() - started < limit, `等不到：${label}`)
  }
}

async function openInMain(context, name) {
  const { page, invoke, roots } = context
  const recent = (await invoke(page, 'project:recent-list')).find(project => project.name === name)
  const opened = await invoke(page, 'project:open', recent?.path ?? path.join(roots.projects, name), randomUUID(), null)
  assert.equal(opened.success, true, opened.error)
  return {
    path: opened.project.path,
    session: {
      projectId: opened.project.id,
      projectPath: opened.project.path,
      leaseId: opened.project.sessionLease,
    },
  }
}

async function annotateParagraph(page, paragraph, note) {
  const prose = chapterView.prose(page)
  await prose.getByText(paragraph, { exact: true }).click({ clickCount: 3 })
  const toolbar = page.getByRole('toolbar', { name: '选中文字的操作' })
  await toolbar.waitFor({ state: 'visible' })
  await toolbar.getByRole('button', { name: '添加批注', exact: true }).click()
  await toolbar.getByRole('textbox', { name: '批注意见' }).fill(note)
  await toolbar.getByRole('button', { name: '添加批注', exact: true }).click()
}

export const B19_ANNODISK_SCENARIOS = {
  'b19-annodisk': {
    model: false,
    setup: async context => {
      await seedStageSample(context)
      const { path: projectPath, session } = await openInMain(context, BOOK)
      const draft4 = await context.invoke(context.page, 'db:draft-get-latest', 4, projectPath, session)
      assert.ok(draft4, '缺少第 4 章草稿')
      const updated = await context.invoke(
        context.page,
        'db:draft-update-content',
        draft4.id,
        INITIAL_CH4,
        INITIAL_CH4.length,
        projectPath,
        session,
      )
      assert.equal(updated.success, true)
      await context.reload()
      await stage.openAfterRestart(context.page, BOOK)
    },
    run: async context => {
      const { roots, invoke, shoot } = context
      await stage.openChapter(context.page, 4)
      await chapterView.prose(context.page).getByText(PARA_3, { exact: true }).waitFor({ state: 'visible' })

      await annotateParagraph(context.page, PARA_1, NOTE_1)
      await annotateParagraph(context.page, PARA_2, NOTE_2)
      await annotateParagraph(context.page, PARA_3, NOTE_3)

      let dock = context.page.getByRole('region', { name: '本章批注' })
      await dock.waitFor({ state: 'visible' })
      assert.equal(await dock.getByText('本章批注 · 3').count(), 1)

      await stage.stageButton(context.page, '设定').click()
      await stage.setupOutline(context.page).waitFor({ state: 'visible' })
      await stage.openChapter(context.page, 4)
      await dock.waitFor({ state: 'visible' })
      assert.equal(await dock.getByText('本章批注 · 3').count(), 1)

      await until(
        () => storedEntries(roots).some(entry => entry.chapterAnnotations?.[0]?.annotations?.length === 3),
        '3 条批注落盘到 unsaved-edits',
      )

      await context.restart()
      await stage.openAfterRestart(context.page, BOOK)
      await stage.openChapter(context.page, 4)
      dock = context.page.getByRole('region', { name: '本章批注' })
      await dock.waitFor({ state: 'visible' })
      assert.equal(await dock.getByText('本章批注 · 3').count(), 1)
      assert.equal(await dock.getByText(NOTE_1).count(), 1)
      assert.equal(await dock.getByText(NOTE_2).count(), 1)
      assert.equal(await dock.getByText(NOTE_3).count(), 1)
      assert.equal(await dock.getByText('重开作品后自动保留').count(), 1)
      assert.equal(await dock.getByText('选中正文即可继续添加').count(), 1)
      assert.equal(await chapterView.prose(context.page).locator('.cm-editor-annotation').count(), 3)

      await context.restart({ killed: true })
      const { path: projectPath, session } = await openInMain(context, BOOK)
      const draft4 = await invoke(context.page, 'db:draft-get-latest', 4, projectPath, session)
      assert.ok(draft4, '找不到第 4 章草稿')
      const externalWrite = await invoke(
        context.page,
        'db:draft-update-content',
        draft4.id,
        EXTERNALLY_EDITED_CH4,
        EXTERNALLY_EDITED_CH4.length,
        projectPath,
        session,
      )
      assert.equal(externalWrite.success, true)

      await context.reload()
      await stage.openAfterRestart(context.page, BOOK)
      const copyNotice = stage.root(context.page).getByText('这些批注因正文改动已失效，只能查看和复制')
      await copyNotice.waitFor({ state: 'visible' })
      const copyText = await context.page.locator('.cm-content').first().innerText()
      assert.ok(copyText.includes(PARA_3), '只读未保存副本应包含失效批注选段')
      assert.ok(copyText.includes(NOTE_3), '只读未保存副本应包含失效批注修改要求')

      await stage.openChapter(context.page, 4)
      dock = context.page.getByRole('region', { name: '本章批注' })
      await dock.waitFor({ state: 'visible' })
      assert.equal(await dock.getByText('本章批注 · 2').count(), 1)
      assert.equal(await dock.getByText(NOTE_1).count(), 1)
      assert.equal(await dock.getByText(NOTE_2).count(), 1)
      assert.equal(await chapterView.prose(context.page).locator('.cm-editor-annotation').count(), 2)

      const staleNotice = dock.locator('.pi-notice').filter({ hasText: '有 1 条批注因正文改动已失效' })
      await staleNotice.waitFor({ state: 'visible' })
      await staleNotice.getByRole('button', { name: '查看副本', exact: true }).waitFor({ state: 'visible' })
      await shoot('b19-annodisk-restored')

      await dock.getByRole('button', { name: '清空…', exact: true }).click()
      const confirmDialog = context.page.getByRole('dialog', { name: '清空本章批注？' })
      await confirmDialog.waitFor({ state: 'visible' })
      await shoot('b19-annodisk-clear-dialog')

      await context.page.keyboard.press('Escape')
      await confirmDialog.waitFor({ state: 'detached' })
      assert.equal(await dock.getByText('本章批注 · 2').count(), 1)

      await staleNotice.getByRole('button', { name: '知道了', exact: true }).click()
      await staleNotice.waitFor({ state: 'detached' })

      await dock.getByRole('button', { name: '清空…', exact: true }).click()
      await confirmDialog.waitFor({ state: 'visible' })
      await confirmDialog.getByRole('button', { name: '清空全部', exact: true }).click()
      await dock.waitFor({ state: 'detached' })
      await until(
        () => storedEntries(roots).every(entry => !entry.chapterAnnotations?.length),
        '确认清空后移除批注留存',
      )

      return {
        restoredAfterNormalRestart: 3,
        survivingAfterExternalEdit: 2,
        invalidatedCount: 1,
        proseHighlights: 2,
        copyContainsDriftedNote: true,
      }
    },
    after: async ({ page }) => {
      const close = stage.closeTabButton(page, '第 4 章 · 失效批注（只读）')
      if (await close.count()) {
        await close.click()
        const closing = page.getByRole('dialog', { name: '放弃未保存的修改？' })
        if (await closing.waitFor({ state: 'visible', timeout: 3_000 }).then(() => true, () => false)) {
          await closing.getByRole('button', { name: /放弃/ }).click()
          await closing.waitFor({ state: 'hidden' })
        }
        await close.waitFor({ state: 'detached', timeout: 5_000 })
      }
    },
  },
}
