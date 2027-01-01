import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { chooseProjectDirectoryGrant } from '../project-directory-grant.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import * as stage from './pages/stage.mjs'
import { FAKE_MODEL } from './fake-model.mjs'
import { trackOpenedSession, uiSession } from './opened-session.mjs'
import { BLUEPRINT_BATCH, EMPTY_BOOK, inferenceReply } from './import-infer-scenarios.mjs'

const settle = page => page.waitForTimeout(350)

const MEDIUM_CAP_MODEL = Object.freeze({
  ...FAKE_MODEL,
  id: 'i1651-medium-cap-model',
  name: '中等上限拆书模型',
  modelName: 'gpt-4.1-mini',
  maxTokens: 8192,
  capabilities: {
    contextWindowTokens: 128_000,
    maxOutputTokens: 8192,
    reasoning: false,
    structuredOutput: true,
    usage: true,
  },
})

const HIGH_CAP_MODEL = Object.freeze({
  ...FAKE_MODEL,
  id: 'i1651-high-cap-model',
  name: '高上限续跑模型',
  modelName: 'gpt-4.1',
  maxTokens: 16_384,
  capabilities: {
    contextWindowTokens: 128_000,
    maxOutputTokens: 16_384,
    reasoning: false,
    structuredOutput: true,
    usage: true,
  },
})

function referenceNovelFile(roots) {
  const file = path.join(roots.temp, 'i1651-reference-6ch.txt')
  const chapters = [
    [1, '匿名信'],
    [2, '茶馆'],
    [3, '河对岸'],
    [4, '旧账本'],
    [5, '码头雾钟'],
    [6, '最后证人'],
  ]
  const body = chapters.map(([number, title]) => (
    `第${number}章 ${title}\n`
    + `深秋的细雨落在旧港石阶上，沈默把十年前的码头出入单摊开在灯下。第${number}章的证词提到雾钟提前响起一刻，潮水退去后石缝里留下半枚铜扣与一页焦黑的航行日志。\n`
  )).join('\n')
  fs.writeFileSync(file, body, 'utf8')
  return file
}

async function seedReferenceModels(context) {
  const { app, page, roots, invoke, reload } = context
  const created = await invoke(page, 'project:create', {
    parentGrantId: (await chooseProjectDirectoryGrant(app, page, roots.projects)).grantId,
    name: EMPTY_BOOK,
    genre: '',
    targetAudience: '',
    writingLanguage: 'zh-CN',
  }, randomUUID(), null)
  assert.equal(created.success, true, created.error)
  assert.equal((await invoke(page, 'llm:save-model', MEDIUM_CAP_MODEL)).success, true)
  assert.equal((await invoke(page, 'llm:save-model', HIGH_CAP_MODEL)).success, true)
  assert.equal((await invoke(page, 'llm:set-default-model', MEDIUM_CAP_MODEL.id)).success, true)
  await trackOpenedSession(app)
  await reload()
  await stage.openFromLibrary(page, EMPTY_BOOK)
}

async function measureHorizontalOverflow(page, locator) {
  const rootOverflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth))
  const boxOverflow = await locator.evaluate(node => Math.max(0, node.scrollWidth - node.clientWidth))
  return Math.max(rootOverflow, boxOverflow)
}

async function inspectImportDbState(context) {
  const { DatabaseSync } = await import('node:sqlite')
  const { projectPath } = await uiSession(context.app)
  const db = new DatabaseSync(path.join(projectPath, '.ai-novel', 'project.db'), { readOnly: true })
  try {
    const runRow = db.prepare(`
      SELECT id, status, stage, resumable, execution_owner, lease_expires_at
      FROM import_runs
      ORDER BY created_at DESC
      LIMIT 1
    `).get()
    const receipts = runRow
      ? db.prepare(`
          SELECT stage, batch_id, state, effect_receipt_json
          FROM import_run_receipts
          WHERE run_id = ? AND stage = 'blueprints' AND state = 'committed'
          ORDER BY batch_id
        `).all(runRow.id)
      : []
    const blueprintChapters = receipts.flatMap(row => {
      const parsed = JSON.parse(row.effect_receipt_json || '{}')
      return Array.isArray(parsed.blueprints) ? parsed.blueprints.map(item => item.chapterNumber) : []
    }).sort((a, b) => a - b)
    return { runRow, blueprintChapters }
  } finally {
    db.close()
  }
}

export const I1651_SCENARIOS = {
  'i1651-import-blueprint-loop': {
    model: true,
    setup: seedReferenceModels,
    run: async context => {
      const { app, page, roots, fake, shoot } = context
      const file = referenceNovelFile(roots)
      await app.evaluate(({ dialog }, selected) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] })
      }, file)

      fake.replyReview(inferenceReply)
      try {
        await stage.openWorkMenuItem(page, EMPTY_BOOK, '小说拆解与仿写…')
        const step1 = page.getByRole('dialog', { name: '小说拆解与仿写' })
        await step1.getByTestId('import-purpose-reference').click()
        await step1.getByTestId('import-step-next').click()

        const dialog = page.getByRole('dialog', { name: '拆解参考书' })
        await dialog.waitFor({ state: 'visible' })
        await dialog.getByTestId('import-target-current').click()

        const beforeSelectCallsText = await dialog.getByTestId('reference-blueprints-calls').innerText()
        assert.match(beforeSelectCallsText, /每 2 章约调用 1 次/u, beforeSelectCallsText)

        const modules = dialog.getByTestId('reference-modules-option')
        await modules.getByText('文风与节奏', { exact: true }).click()
        await modules.getByText('逐章细纲样本', { exact: true }).click()

        await dialog.getByTestId('import-source-choose').click()
        const costEstimate = dialog.getByTestId('reference-cost-estimate')
        await costEstimate.waitFor({ state: 'visible' })

        const afterSelectCallsText = await dialog.getByTestId('reference-blueprints-calls').innerText()
        const footerEstimateText = await costEstimate.innerText()
        assert.match(afterSelectCallsText, /调用 3 次/u, afterSelectCallsText)
        assert.match(footerEstimateText, /预计调用模型 3 次/u, footerEstimateText)

        const dialogOverflow1440 = await measureHorizontalOverflow(page, dialog)
        assert.equal(dialogOverflow1440, 0, `弹窗 1440 宽不应出现横向溢出，实际 ${dialogOverflow1440}px`)
        await settle(page)
        await shoot('i1651-dialog-estimate-1440')

        fake.gate.hold()
        await dialog.getByRole('button', { name: '开始拆解（6 章）', exact: true }).click()
        await dialog.waitFor({ state: 'hidden' })
        await runSheet.waitUntilOpen(page)

        const waitRegion = runSheet.sheet(page).locator('.run-step-wait')
        await waitRegion.filter({ hasText: '正在反推第 1–2 章蓝图 · 当前每批 2 章 · 剩余约 3 次调用' }).waitFor({ state: 'visible' })
        const runningActivityText = await waitRegion.innerText()

        const pauseButton = runSheet.sheet(page).getByRole('button', { name: '暂停导入任务', exact: true })
        await pauseButton.waitFor({ state: 'visible' })
        const runningOverflow1440 = await measureHorizontalOverflow(page, runSheet.sheet(page))
        assert.equal(runningOverflow1440, 0, `运行侧页 1440 宽不应溢出，实际 ${runningOverflow1440}px`)
        await settle(page)
        await shoot('i1651-running-pause-1440')

        await pauseButton.click()

        const activeCard = runSheet.anyCard(page).first()
        await activeCard.locator('.run-card-meta').filter({ hasText: '当前这批存好后暂停' }).waitFor({ state: 'visible' })
        assert.equal(await pauseButton.count(), 0, '点击暂停后暂停按钮应隐藏')

        await page.setViewportSize({ width: 1280, height: 900 })
        await settle(page)
        const overflow1280 = await measureHorizontalOverflow(page, runSheet.sheet(page))
        assert.equal(overflow1280, 0, `运行侧页 1280 宽不应溢出，实际 ${overflow1280}px`)
        await shoot('i1651-running-pause-1280')

        await page.setViewportSize({ width: 1440, height: 900 })
        await settle(page)
        fake.gate.release()

        const pausedCard = runSheet.lastRun(page).and(page.locator('[data-state="cancelled"]'))
        await pausedCard.waitFor({ state: 'visible', timeout: 60_000 })
        await pausedCard.getByText('导入已停在安全断点', { exact: true }).waitFor({ state: 'visible' })
        await pausedCard.getByText('已完成的部分已保存，换模型或调整输出上限后可随时从断点继续。', { exact: true }).waitFor({ state: 'visible' })
        await pausedCard.getByRole('button', { name: '从断点继续', exact: true }).waitFor({ state: 'visible' })
        assert.deepEqual(await runSheet.activeTitles(page), [], '停在安全断点后不应保留活跃运行占锁')

        const pausedDb = await inspectImportDbState(context)
        assert.equal(pausedDb.runRow?.status, 'cancelled', 'SQLite 运行应落为 cancelled')
        assert.equal(pausedDb.runRow?.resumable, 1, 'SQLite 运行应可续跑')
        assert.equal(pausedDb.runRow?.execution_owner, '', 'SQLite 执行租约 owner 应已释放')
        assert.equal(pausedDb.runRow?.lease_expires_at, 0, 'SQLite 执行租约过期时间应归零')
        assert.deepEqual(pausedDb.blueprintChapters, [1, 2], '首批 1-2 章蓝图应已落库')

        const pausedOverflow1440 = await measureHorizontalOverflow(page, runSheet.sheet(page))
        assert.equal(pausedOverflow1440, 0, `断点卡片 1440 宽不应溢出，实际 ${pausedOverflow1440}px`)
        await settle(page)
        await shoot('i1651-paused-checkpoint-1440')

        fake.stopAtLength(prompt => {
          const batch = BLUEPRINT_BATCH.exec(prompt)
          if (!batch) return false
          return fake.chats.at(-1)?.model === MEDIUM_CAP_MODEL.modelName
        })

        await pausedCard.getByRole('button', { name: '从断点继续', exact: true }).click()
        const failedCard = runSheet.lastRun(page).and(page.locator('[data-state="failed"]'))
        await failedCard.waitFor({ state: 'visible', timeout: 60_000 })
        const failureCardText = await failedCard.innerText()
        assert.match(failureCardText, /第\s*3\s*章/u, failureCardText)
        assert.match(failureCardText, /8192/u, failureCardText)
        assert.match(failureCardText, /中等上限拆书模型/u, failureCardText)
        assert.doesNotMatch(failureCardText, /GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE/u, failureCardText)
        const failedOverflow1440 = await measureHorizontalOverflow(page, runSheet.sheet(page))
        assert.equal(failedOverflow1440, 0, `超限报错卡片 1440 宽不应溢出，实际 ${failedOverflow1440}px`)
        await settle(page)
        await shoot('i1651-oversize-error-1440')

        const requestsBeforeSwitch = fake.chats.map(chat => ({
          model: chat.model,
          chapters: BLUEPRINT_BATCH.exec(chat.messages.at(-1)?.content ?? '')?.[1] ?? null,
        })).filter(entry => entry.chapters !== null)
        assert.ok(requestsBeforeSwitch.length > 0, '切模型前应至少存在一次旧模型蓝图请求')
        assert.ok(
          requestsBeforeSwitch.every(entry => entry.model === MEDIUM_CAP_MODEL.modelName),
          `切模型前请求应均发往旧模型：${JSON.stringify(requestsBeforeSwitch)}`,
        )

        await stage.openSettings(page)
        await stage.showSettingsPage(page, 'AI 模型')
        await page.getByRole('button', { name: `「${HIGH_CAP_MODEL.name}」更多操作`, exact: true }).click()
        await page.getByRole('menuitem', { name: '设为默认', exact: true }).click()
        await stage.closeSettings(page)

        await runSheet.openFromPalette(page)
        const resumeAfterSwitch = runSheet.lastRun(page).getByRole('button', { name: '从断点继续', exact: true })
        await resumeAfterSwitch.waitFor({ state: 'visible' })
        await resumeAfterSwitch.click()
        await runSheet.waitForRunDone(page, 60_000)

        const completedOverflow1440 = await measureHorizontalOverflow(page, runSheet.sheet(page))
        assert.equal(completedOverflow1440, 0, `续跑完成卡片 1440 宽不应溢出，实际 ${completedOverflow1440}px`)
        await settle(page)
        await shoot('i1651-oversize-and-resumed-1440')

        const completedDb = await inspectImportDbState(context)
        assert.equal(completedDb.runRow?.status, 'completed', '换模型续跑后整次拆书应完成')
        assert.equal(completedDb.runRow?.execution_owner, '', '完成后租约应释放')
        assert.deepEqual(completedDb.blueprintChapters, [1, 2, 3, 4, 5, 6], '全部 6 章蓝图应落库')

        const allBlueprintRequests = fake.chats.map(chat => ({
          model: chat.model,
          chapters: BLUEPRINT_BATCH.exec(chat.messages.at(-1)?.content ?? '')?.[1] ?? null,
        })).filter(entry => entry.chapters !== null)
        const resumedWithNewModel = allBlueprintRequests.filter(entry => entry.model === HIGH_CAP_MODEL.modelName)
        assert.ok(resumedWithNewModel.length >= 2, `切模型续跑应真实使用新模型 ID 跑完剩余章节：${JSON.stringify(allBlueprintRequests)}`)

        const overflow1440 = Math.max(dialogOverflow1440, runningOverflow1440, pausedOverflow1440, failedOverflow1440, completedOverflow1440)
        return {
          beforeSelectCallsText,
          afterSelectCallsText,
          footerEstimateText,
          runningActivityText,
          pausedLease: {
            status: pausedDb.runRow?.status,
            resumable: pausedDb.runRow?.resumable,
            executionOwner: pausedDb.runRow?.execution_owner,
            leaseExpiresAt: pausedDb.runRow?.lease_expires_at,
            blueprintChapters: pausedDb.blueprintChapters,
          },
          failureCardHasChapter3AndLimit: /第\s*3\s*章/u.test(failureCardText) && /8192/u.test(failureCardText),
          completedChapters: completedDb.blueprintChapters,
          blueprintRequests: allBlueprintRequests,
          newModelRequestCount: resumedWithNewModel.length,
          overflow1440,
          overflow1280,
        }
      } finally {
        fake.stopAtLength(null)
        fake.replyReview(null)
        fake.gate.release()
      }
    },
  },
}
