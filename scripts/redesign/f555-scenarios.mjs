import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

import * as runSheet from './pages/run-sheet.mjs'
import { requestWindowClose } from './pages/shell.mjs'
import * as stage from './pages/stage.mjs'
import { committedIsolatedBlueprints, holdBlueprintDispatch, readDb, referenceNovel, startImport, stopOnActiveTime } from './f537-scenarios.mjs'
import { seedStageSample, untilGateHolds } from './scenarios.mjs'
import { STAGE_SAMPLE } from './stage-sample.mjs'

const CHAPTERS = 15

const seedWithoutBlueprints = context => seedStageSample(context, { beforeReload: async ({ page, invoke, path, session }) => {
  assert.equal((await invoke(page, 'db:blueprint-clear-all', path, session)).success, true)
} })

const latestRun = db => db.prepare('SELECT id, stage, status, last_error, updated_at FROM import_runs ORDER BY rowid DESC LIMIT 1').get()

const runsPerSlot = db => db.prepare(`SELECT json_extract(binding_json,'$.sourceManifest.importSlot.stage') AS stage,
  json_extract(binding_json,'$.sourceManifest.importSlot.batchId') AS batchId, COUNT(*) AS runs FROM generation_runs
  WHERE json_extract(binding_json,'$.sourceManifest.importSlotKey') IS NOT NULL GROUP BY 1, 2 ORDER BY 1, 2`).all()

async function continueImport(context, shotName) {
  const { page } = context
  const previous = readDb(context, latestRun)
  await stage.openWorkMenuItem(page, STAGE_SAMPLE.name, '小说拆解与仿写…')
  const dialog = page.getByRole('dialog')
  await dialog.getByTestId('import-purpose-reference').click()
  await dialog.getByTestId('import-step-next').click()
  await dialog.getByTestId('import-target-current').click()
  const choice = dialog.getByTestId(`import-resumable-choice-${previous.id}`)
  await choice.waitFor({ state: 'visible' })
  await choice.click()
  const resume = dialog.getByRole('button', { name: '继续导入', disabled: false })
  await resume.waitFor({ state: 'visible' })
  await page.waitForTimeout(400)
  await context.shoot(shotName)
  await resume.click()
  await dialog.waitFor({ state: 'hidden' })
  return previous
}

async function untilImportEnds(context, previous) {
  for (const deadline = Date.now() + 5 * 60_000; ; await new Promise(resolve => setTimeout(resolve, 1000))) {
    const run = readDb(context, latestRun)
    if (run?.status === 'completed' || (run?.status === 'failed' && !isDeepStrictEqual(run, previous))) return run
    assert.ok(Date.now() < deadline, `5 分钟内继续导入没有结束：${JSON.stringify(run)}`)
  }
}

async function finished(context, shotName, before, previous) {
  const run = await untilImportEnds(context, previous)
  const measured = readDb(context, db => ({
    run,
    blueprints: committedIsolatedBlueprints(db, run.id).map(item => item.purpose),
    liveBlueprints: db.prepare('SELECT COUNT(*) FROM blueprints').pluck().get(),
    runsPerSlot: runsPerSlot(db),
  }))
  assert.equal(run.status, 'completed', JSON.stringify(run))
  await runSheet.lastRun(context.page).filter({ hasText: /拆解参考书|小说拆解与仿写/ }).getByText(/已完成|Complete/).waitFor({ state: 'visible' })
  await context.page.waitForTimeout(400)
  await context.shoot(shotName)
  assert.equal(measured.liveBlueprints, 0, '参考书隔离拆解不污染本书蓝图表')
  assert.deepEqual(measured.blueprints, Array(CHAPTERS).fill('推进灯塔线索'), '每一章都是导入写入的参考细纲')
  const retried = measured.runsPerSlot.filter(slot => slot.runs > 1)
  assert.equal(retried.length, 1, `只有中断的 slot 重开：${JSON.stringify(measured.runsPerSlot)}`)
  assert.equal(retried[0].runs, 2)
  for (const slot of before) {
    assert.equal(measured.runsPerSlot.find(item => item.stage === slot.stage && item.batchId === slot.batchId)?.runs, 1,
      `继续前已提交的 ${slot.stage}:${slot.batchId} 没有重做`)
  }
  return { ...measured, committedBeforeContinue: before }
}

const committedSlots = db => db.prepare("SELECT stage, batch_id AS batchId FROM import_run_receipts WHERE state='committed' AND stage IN ('global','style','blueprints')").all()

async function closeWindowThenContinue(context) {
  const { app, page, roots, fake } = context
  fake.replyImport()
  const hold = await holdBlueprintDispatch(app, 4)
  await startImport(app, page, referenceNovel(roots, CHAPTERS), CHAPTERS)
  try {
    await hold.waitHeld()
    fake.gate.hold()
  } finally {
    await hold.release()
  }
  await untilGateHolds(fake.gate, 60_000)
  const before = readDb(context, committedSlots)
  assert.ok(before.some(slot => slot.stage === 'blueprints'), `中断前已有提交的蓝图批次：${JSON.stringify(before)}`)
  const interrupted = readDb(context, latestRun)
  assert.equal(interrupted.status, 'running')
  await requestWindowClose(app)
  const exit = page.getByRole('dialog', { name: '创作任务仍在运行' })
  await exit.waitFor({ state: 'visible' })
  await page.waitForTimeout(400)
  await context.shoot('f555-close-window-blocked')
  await context.restart({ killed: true })
  fake.gate.release()
  await stage.openAfterRestart(context.page, STAGE_SAMPLE.name)
  const previous = await continueImport(context, 'f555-close-window-dialog')
  return finished(context, 'f555-close-window-done', before, previous)
}

async function activeTimeThenContinue(context) {
  const stop = await stopOnActiveTime(context, 'f555-stop-time-stopped', CHAPTERS)
  const before = readDb(context, committedSlots)
  const previous = await continueImport(context, 'f555-stop-time-dialog')
  return { stop, stopped: previous, ...await finished(context, 'f555-stop-time-done', before, previous) }
}

export const F555_SCENARIOS = {
  'f555-close-window': { model: true, setup: seedWithoutBlueprints, run: closeWindowThenContinue },
  'f555-stop-time': { model: true, setup: seedWithoutBlueprints, run: activeTimeThenContinue },
}
