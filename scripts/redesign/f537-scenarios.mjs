import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import * as runSheet from './pages/run-sheet.mjs'
import * as stage from './pages/stage.mjs'
import { EMPTY_BOOK, inferenceReply, manuscript, openAuthorImport, seedEmptyBook } from './import-infer-scenarios.mjs'
import { seedStageSample } from './scenarios.mjs'
import { STAGE_SAMPLE } from './stage-sample.mjs'

const Database = createRequire(import.meta.url)('better-sqlite3')

export function referenceNovel(roots, chapters) {
  const file = path.join(roots.temp, `reference-${chapters}.txt`)
  fs.writeFileSync(file, Array.from({ length: chapters }, (_, index) =>
    `第${index + 1}章 雾港${index + 1}\n林岚沿着旧港的石阶往下走，第${index + 1}次对照父亲留下的潮汐表。灯塔的雾钟在远处响了三声。\n`).join('\n'))
  return file
}

export async function startImport(app, page, file, chapters) {
  assert.ok(await app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] })
    return true
  }, file))
  await stage.root(page).getByRole('banner').getByRole('button', { name: `《${STAGE_SAMPLE.name}》作品菜单` }).click()
  await page.getByRole('menuitem', { name: '小说拆解与仿写…', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByTestId('import-purpose-reference').click()
  await dialog.getByTestId('import-step-next').click()
  await dialog.getByTestId('reference-modules-option').getByText('宏观结构与设定', { exact: true }).click()
  await dialog.getByTestId('reference-modules-option').getByText('逐章细纲样本', { exact: true }).click()
  await dialog.getByTestId('import-target-current').click()
  await dialog.getByTestId('import-source-choose').click()
  await dialog.getByRole('button', { name: `开始拆解（${chapters} 章）`, disabled: false }).click()
  await dialog.waitFor({ state: 'hidden' })
}

export function readDb(context, read) {
  const db = new Database(path.join(context.samplePath, '.ai-novel', 'project.db'), { readonly: true, fileMustExist: true })
  try { return read(db) } finally { db.close() }
}

export function writeDb(context, write) {
  const db = new Database(path.join(context.samplePath, '.ai-novel', 'project.db'), { fileMustExist: true, timeout: 10_000 })
  try { return write(db) } finally { db.close() }
}

export function committedIsolatedBlueprints(db, runId) {
  return db.prepare(
    "SELECT effect_receipt_json FROM import_run_receipts WHERE run_id = ? AND stage = 'blueprints' AND state = 'committed'",
  ).pluck().all(runId)
    .flatMap(raw => JSON.parse(raw).blueprints ?? [])
    .sort((left, right) => left.chapterNumber - right.chapterNumber)
}

export const importRoot = db => db.prepare(`SELECT root.root_action_id, root.budget_json, root.blocked_code, root.active_elapsed_ms
  FROM generation_runs run JOIN generation_roots root ON root.root_action_id=run.root_action_id
  WHERE json_extract(run.binding_json,'$.sourceManifest.importSlot.runId')=(SELECT id FROM import_runs ORDER BY rowid DESC LIMIT 1)
  ORDER BY run.rowid DESC LIMIT 1`).get()

async function failedStepError(page) {
  const card = runSheet.sheet(page).getByRole('article').filter({ has: page.locator('.run-step[data-status="failed"]') }).first()
  const step = card.locator('.run-step[data-status="failed"]').first()
  const row = step.locator('.run-step-row')
  await row.waitFor({ state: 'visible', timeout: 90_000 })
  if (await row.getAttribute('aria-expanded') !== 'true') await row.click()
  const errors = step.locator('.run-step-error:visible')
  await errors.first().waitFor()
  await card.getByText('已完成的部分已保存，可以从断点继续。', { exact: true }).waitFor()
  await card.getByRole('button', { name: '从断点继续', exact: true, disabled: false }).waitFor()
  return (await errors.allInnerTexts()).join('\n')
}

export async function holdBlueprintDispatch(app, nth) {
  assert.ok(await app.evaluate(({ ipcMain }, nth) => {
    const handlers = ipcMain._invokeHandlers
    const original = handlers.get('import-generation:execute')
    if (!original) return false
    const gate = Promise.withResolvers()
    const state = globalThis.__f537 = { seen: 0, held: false, release: gate.resolve }
    handlers.set('import-generation:execute', async (event, request, ...rest) => {
      if (request?.task?.purpose === 'import-chapter-blueprints' && request.ordinal === 0 && ++state.seen === nth) {
        state.held = true
        await gate.promise
      }
      return original(event, request, ...rest)
    })
    return true
  }, nth), '能在主进程里卡住导入蓝图的派发')
  return {
    waitHeld: async () => {
      for (const deadline = Date.now() + 90_000; ; await new Promise(resolve => setTimeout(resolve, 100))) {
        const handle = await app.evaluateHandle(() => globalThis.__f537.held)
        const held = await handle.jsonValue().finally(() => handle.dispose())
        if (held) return
        assert.ok(Date.now() < deadline, `90 秒内第 ${nth} 次蓝图派发没有卡在门上`)
      }
    },
    release: () => app.evaluate(() => globalThis.__f537.release()),
  }
}

export async function stopOnActiveTime(context, shots = 'f537-stop-time', chapters = 15) {
  const { app, page, roots, fake, shoot } = context
  fake.replyImport()
  const hold = await holdBlueprintDispatch(app, 2)
  await startImport(app, page, referenceNovel(roots, chapters), chapters)
  try {
    await hold.waitHeld()
    writeDb(context, db => {
      const root = importRoot(db)
      db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(JSON.parse(root.budget_json).maxActiveElapsedMs - 300, root.root_action_id)
    })
    fake.gate.hold()
  } finally {
    await hold.release()
  }
  await runSheet.waitUntilOpen(page)
  let stepError
  try { stepError = await failedStepError(page) } finally { fake.gate.release() }
  const root = readDb(context, importRoot)
  await page.waitForTimeout(400)
  await shoot(`${shots}-card`)
  await runSheet.tab(page, '诊断').click()
  const logLine = runSheet.sheet(page).locator('.run-log-line').filter({ hasText: '停止原因：ROOT_BUDGET_EXHAUSTED' }).first()
  await logLine.scrollIntoViewIfNeeded()
  await page.waitForTimeout(400)
  await shoot(`${shots}-diagnostics`)
  assert.equal(root.blocked_code, 'ROOT_BUDGET_EXHAUSTED')
  assert.match(stepError, /导入超时，已导入的都在。/u, stepError)
  assert.doesNotMatch(stepError, /[A-Z]{3,}_[A-Z]/u, '运行卡片的说明不露错误码')
  const diagnostic = await logLine.innerText()
  return { stepError, diagnostic, blockedCode: root.blocked_code }
}

async function stopBeforeSend(context) {
  const { app, page, roots, shoot } = context
  context.fake.replyImport()
  const hold = await holdBlueprintDispatch(app, 2)
  await startImport(app, page, referenceNovel(roots, 15), 15)
  try {
    await hold.waitHeld()
    writeDb(context, db => {
      const root = importRoot(db)
      db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(JSON.parse(root.budget_json).maxActiveElapsedMs, root.root_action_id)
    })
  } finally {
    await hold.release()
  }
  await runSheet.waitUntilOpen(page)
  const stepError = await failedStepError(page)
  await page.waitForTimeout(400)
  await shoot('f537-stop-before-send-card')
  assert.match(stepError, /次数或时长用完，已导入的都在。/u, stepError)
  assert.doesNotMatch(stepError, /[A-Z]{3,}_[A-Z]/u, '运行卡片的说明不露错误码')
  return { stepError }
}

async function stopAuthorInference(context) {
  const { app, page, roots, fake, shoot } = context
  fake.replyReview(inferenceReply)
  const hold = await holdBlueprintDispatch(app, 1)
  const dialog = await openAuthorImport(app, page, EMPTY_BOOK, manuscript(roots, [[1, '匿名信'], [2, '茶馆'], [3, '河对岸']]))
  await dialog.getByRole('button', { name: '导入 3 章', disabled: false }).click()
  await dialog.waitFor({ state: 'hidden' })
  try {
    await hold.waitHeld()
    const opened = await app.evaluate(() => globalThis.__driveOpened)
    assert.ok(opened?.projectPath, '记下了界面打开作品的路径')
    context.samplePath = opened.projectPath
    writeDb(context, db => {
      const root = importRoot(db)
      db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(JSON.parse(root.budget_json).maxActiveElapsedMs, root.root_action_id)
    })
  } finally {
    await hold.release()
  }
  await runSheet.waitUntilOpen(page)
  const stepError = await failedStepError(page)
  await page.waitForTimeout(400)
  await shoot('f537-author-stop-card')
  assert.match(stepError, /原稿已保存，反推到上限。/u, stepError)
  assert.doesNotMatch(stepError, /重新开始/u, '作者原稿不指向重新开始')
  assert.doesNotMatch(stepError, /[A-Z]{3,}_[A-Z]/u, '运行卡片的说明不露错误码')
  return { stepError }
}

export const F537_SCENARIOS = {
  'f537-import-252': { model: true, setup: seedStageSample, run: async context => {
    const { app, page, roots, fake, shoot } = context
    fake.replyImport()
    await startImport(app, page, referenceNovel(roots, 252), 252)
    let run
    for (const deadline = Date.now() + 15 * 60_000; ; await new Promise(resolve => setTimeout(resolve, 1000))) {
      run = readDb(context, db => db.prepare('SELECT id, stage, status, last_error FROM import_runs ORDER BY rowid DESC LIMIT 1').get())
      if (run?.status === 'completed' || run?.status === 'failed') break
      assert.ok(Date.now() < deadline, `15 分钟内导入没有结束：${JSON.stringify(run)}`)
    }
    const measured = readDb(context, db => {
      const root = importRoot(db)
      return {
        run,
        budget: JSON.parse(root.budget_json),
        blockedCode: root.blocked_code,
        physicalRequests: db.prepare("SELECT COUNT(*) FROM generation_attempts WHERE root_action_id=? AND json_extract(attempt_json,'$.status')<>'cancelled-before-dispatch'").pluck().get(root.root_action_id),
        blueprints: committedIsolatedBlueprints(db, run.id).length,
        blueprintRequests: fake.requests.filter(kind => kind === 'import-blueprints').length,
      }
    })
    await runSheet.waitUntilOpen(page).catch(() => undefined)
    await page.waitForTimeout(400)
    await shoot('f537-import-252')
    assert.equal(run.status, 'completed', JSON.stringify(run))
    assert.deepEqual({ maxPhysicalRequests: measured.budget.maxPhysicalRequests, maxActiveElapsedMs: measured.budget.maxActiveElapsedMs },
      { maxPhysicalRequests: 770, maxActiveElapsedMs: 86_625_000 })
    assert.equal(measured.blockedCode, null)
    assert.equal(measured.physicalRequests, 2 + measured.blueprintRequests)
    assert.ok(measured.blueprintRequests >= 51, `蓝图请求 ${measured.blueprintRequests} 次`)
    assert.equal(measured.blueprints, 252)
    return measured
  } },
  'f537-stop-time': { model: true, setup: seedStageSample, run: stopOnActiveTime },
  'f537-stop-before-send': { model: true, setup: seedStageSample, run: stopBeforeSend },
  'f537-author-stop': { model: true, setup: seedEmptyBook, run: stopAuthorInference },
}
