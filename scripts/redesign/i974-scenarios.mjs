import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import * as blueprint from './pages/blueprint.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import * as stage from './pages/stage.mjs'
import { EMPTY_BOOK, enableLegacyNonIsolatedReference, inferenceReply, seedEmptyBook, stripLegacyReferenceIsolation } from './import-infer-scenarios.mjs'

const Database = createRequire(import.meta.url)('better-sqlite3')
const settle = page => page.waitForTimeout(400)

const NEW_BOOK = '雾港清空续导'
const STYLE_PROMPT = '【风格档案】与【仿写指南】'
const LAST_BATCH = '本批必须且只能完整返回以下 chapterNumber：7。'
const dbFile = roots => path.join(roots.projects, NEW_BOOK, '.ai-novel', 'project.db')

function withBook(roots, read, options = { readonly: true }) {
  const db = new Database(dbFile(roots), { ...options, fileMustExist: true, timeout: 10_000 })
  try { return read(db) } finally { db.close() }
}

const latestRun = db => db.prepare('SELECT id, stage, status, last_error, execution_epoch FROM import_runs ORDER BY rowid DESC LIMIT 1').get()
const blueprintRows = roots => withBook(roots, db => db.prepare('SELECT chapter_number, title FROM blueprints ORDER BY chapter_number').all())

async function untilRunStatus(roots, statuses, after) {
  for (const deadline = Date.now() + 3 * 60_000; ; await new Promise(resolve => setTimeout(resolve, 500))) {
    let run
    try { run = fs.existsSync(dbFile(roots)) ? withBook(roots, latestRun) : undefined } catch { run = undefined }
    if (run && statuses.includes(run.status) && run.execution_epoch > (after?.execution_epoch ?? -1)) return run
    assert.ok(Date.now() < deadline, `3 分钟内导入没有到 ${statuses.join('/')}：${JSON.stringify(run)}`)
  }
}

async function continueImport(page, runId) {
  await stage.openWorkMenuItem(page, NEW_BOOK, '小说拆解与仿写…')
  const dialog = page.getByRole('dialog')
  await dialog.getByTestId('import-purpose-reference').click()
  await dialog.getByTestId('import-step-next').click()
  await dialog.getByTestId('import-target-current').click()
  const choice = dialog.getByTestId(`import-resumable-choice-${runId}`)
  await choice.waitFor({ state: 'visible' })
  await choice.click()
  const resume = dialog.getByRole('button', { name: '继续导入', disabled: false })
  await resume.waitFor({ state: 'visible' })
  await resume.click()
  await dialog.waitFor({ state: 'hidden' })
}

async function clearAllBlueprintsThenContinue(context) {
  const { page, roots, fake, shoot } = context
  let styleBroken = true
  let lastBatchBroken = true
  fake.stopAtLength(prompt => styleBroken && prompt.includes(STYLE_PROMPT))
  fake.replyReview(prompt => {
    if (prompt.includes(LAST_BATCH) && lastBatchBroken) return '{"blueprints":'
    return inferenceReply(prompt)
  })
  await importSevenChapters(context)
  const styleFailed = await untilRunStatus(roots, ['failed'])
  assert.equal(styleFailed.stage, 'style', `第一次停在文风反推：${JSON.stringify(styleFailed)}`)

  withBook(roots, db => db.prepare("INSERT INTO blueprints (chapter_number, title, purpose) VALUES (1, '作者自拟第1章', '作者自己写的蓝图')").run(), {})
  styleBroken = false
  fake.stopAtLength(null)
  await continueImport(page, styleFailed.id)
  const blueprintFailed = await untilRunStatus(roots, ['failed'], styleFailed)
  assert.equal(blueprintFailed.stage, 'blueprints', `第二次停在蓝图反推：${JSON.stringify(blueprintFailed)}`)
  assert.deepEqual(blueprintRows(roots).map(row => [row.chapter_number, row.title]),
    [[1, '作者自拟第1章'], ...[2, 3, 4].map(number => [number, `反推第${number}章`])], '第 2 到 4 章第一批已提交，第 1 章是作者的，第 5 到 7 章未提交')

  await blueprint.open(page)
  await blueprint.pageMenu(page, '清空全部蓝图…')
  await blueprint.confirmDialog(page, '清空全部蓝图？').getByRole('button', { name: '清空全部' }).click()
  await blueprint.emptyHeading(page).waitFor({ state: 'visible' })
  assert.deepEqual(blueprintRows(roots), [], '清空后一章蓝图都没有')

  lastBatchBroken = false
  await continueImport(page, blueprintFailed.id)
  const done = await untilRunStatus(roots, ['completed', 'failed'], blueprintFailed)
  assert.equal(done.status, 'completed', `清空后续导入完成，不报收据损坏：${JSON.stringify(done)}`)
  await runSheet.waitUntilOpen(page)
  await runSheet.lastRun(page).filter({ hasText: '小说拆解与仿写' }).getByText(/已完成|Complete/).waitFor({ state: 'visible' })
  await settle(page)
  await shoot('i974-clear-all-continue-done')

  const blueprints = blueprintRows(roots)
  assert.deepEqual(blueprints.map(row => [row.chapter_number, row.title]),
    [1, 2, 3, 4, 5, 6, 7].map(number => [number, `反推第${number}章`]), '7 章都按导入结果重新有了蓝图')
  return { styleFailed, blueprintFailed, finishedRun: done, blueprints: blueprints.map(row => [row.chapter_number, row.title]) }
}

async function importSevenChapters(context) {
  const { app, page, roots } = context
  const file = path.join(roots.temp, 'reference-seven-chapters.txt')
  fs.writeFileSync(file, Array.from({ length: 7 }, (_, index) => `第${index + 1}章 雨夜${index + 1}\n沈默在第${index + 1}个雨夜里翻开旧案卷宗。\n`).join('\n'))
  await app.evaluate(({ dialog }, picks) => {
    dialog.showOpenDialog = async (first, second) => ({
      canceled: false,
      filePaths: [(second ?? first)?.properties?.includes('openDirectory') ? picks.folder : picks.file],
    })
  }, { folder: roots.projects, file })
  await enableLegacyNonIsolatedReference(app)
  await stage.openWorkMenuItem(page, EMPTY_BOOK, '小说拆解与仿写…')
  const dialog = page.getByRole('dialog')
  await dialog.getByTestId('import-purpose-reference').click()
  await dialog.getByTestId('import-step-next').click()
  await dialog.getByTestId('reference-modules-option').getByText('宏观结构与设定', { exact: true }).click()
  await dialog.getByTestId('reference-modules-option').getByText('逐章细纲样本', { exact: true }).click()
  await dialog.getByPlaceholder('拆解后创建的新作品名称').fill(NEW_BOOK)
  await dialog.getByPlaceholder('选择作品保存目录').locator('xpath=following-sibling::button').click()
  await dialog.getByTestId('import-source-choose').click()
  const start = dialog.getByRole('button', { name: '开始拆解（7 章）', disabled: false })
  await start.waitFor({ state: 'visible' })
  await stripLegacyReferenceIsolation(app, dbFile(roots))
  await start.click()
  await dialog.waitFor({ state: 'hidden' })
}

async function cancelThenClearAllThenContinue(context) {
  const { page, roots, fake, shoot } = context
  let laterBatchBroken = true
  fake.replyReview(prompt => {
    if (laterBatchBroken && prompt.includes('本批必须且只能完整返回以下 chapterNumber') && prompt.includes('第7个雨夜')) return '{"blueprints":'
    return inferenceReply(prompt)
  })
  await importSevenChapters(context)
  const failed = await untilRunStatus(roots, ['failed'])
  assert.equal(failed.stage, 'blueprints', `先停在蓝图反推：${JSON.stringify(failed)}`)
  assert.equal(blueprintRows(roots).length, 6, '前两批第 1 到 6 章已提交')

  fake.gate.hold()
  await continueImport(page, failed.id)
  for (const deadline = Date.now() + 60_000; fake.gate.waiting === 0; await page.waitForTimeout(200)) {
    assert.ok(Date.now() < deadline, '续导入的第 7 章请求没有到假模型')
  }
  await runSheet.waitUntilOpen(page)
  await runSheet.sheet(page).getByRole('button', { name: /^取消「/ }).first().click()
  fake.gate.release()
  const cancelled = await untilRunStatus(roots, ['cancelled', 'failed'], failed)
  assert.equal(cancelled.status, 'cancelled', `续导入被取消：${JSON.stringify(cancelled)}`)

  await blueprint.open(page)
  await blueprint.pageMenu(page, '清空全部蓝图…')
  await blueprint.confirmDialog(page, '清空全部蓝图？').getByRole('button', { name: '清空全部' }).click()
  await blueprint.emptyHeading(page).waitFor({ state: 'visible' })
  assert.deepEqual(blueprintRows(roots), [], '清空后一章蓝图都没有')

  laterBatchBroken = false
  await continueImport(page, cancelled.id)
  const done = await untilRunStatus(roots, ['completed', 'failed'], cancelled)
  assert.equal(done.status, 'completed', `取消、清空后续导入完成：${JSON.stringify(done)}`)
  await settle(page)
  await shoot('i974-cancel-clear-all-continue-done')
  const blueprints = blueprintRows(roots)
  assert.deepEqual(blueprints.map(row => [row.chapter_number, row.title]),
    [1, 2, 3, 4, 5, 6, 7].map(number => [number, `反推第${number}章`]), '7 章都按导入结果重新有了蓝图')
  return { failed, cancelled, finishedRun: done, blueprints: blueprints.map(row => [row.chapter_number, row.title]) }
}

export const I974_SCENARIOS = {
  'i974-clear-all-continue': { model: true, setup: seedEmptyBook, run: clearAllBlueprintsThenContinue },
  'i974-cancel-clear-all-continue': { model: true, setup: seedEmptyBook, run: cancelThenClearAllThenContinue },
}
