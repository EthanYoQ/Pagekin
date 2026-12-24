import assert from 'node:assert/strict'

import { characterStateReply, finalizeChapter } from './f491-scenarios.mjs'
import { runsStarted, waitRunDone } from './i686-scenarios.mjs'
import { trackOpenedSession } from './opened-session.mjs'
import * as chapterView from './pages/chapter-view.mjs'
import { contrastFailures, seedStageSample, untilGateHolds } from './scenarios.mjs'

const REFRESH_CONTRAST = [
  ['.stage-ch-post-refresh', 4.5],
  ['.stage-ch-post-refresh-text', 4.5],
]

function refreshedCharacterStateReply(prompt) {
  const id = /"characterId": "([^"]+)",\s*"name": "林岚"/u.exec(prompt)?.[1]
  if (!id || !prompt.includes('走到第七十三级')) return '{"updates":[]}'
  return JSON.stringify({
    updates: [{
      characterId: id,
      currentState: {
        location: '灯塔顶层钟室',
        physicalState: '雾气浸湿袖口',
        keyItems: '父亲的地图、钟绳上的纸条',
        recentEvents: '沿第七十三级台阶进入灯室取下钟绳纸条',
      },
      evidence: { text: '走到第七十三级，拐角的墙上有一道新刮的痕' },
    }],
  })
}

export const POSTPROCESS_SINGLE_REGEN_SCENARIOS = {
  'postprocess-single-regen': {
    model: true,
    setup: async context => {
      await trackOpenedSession(context.app)
      await seedStageSample(context)
    },
    run: async context => {
      const { app, page, fake, invoke, shoot } = context
      fake.replyCharacterState(characterStateReply)
      await finalizeChapter(page, 3)

      const session = await app.evaluate(() => globalThis.__driveOpened)
      const call = (channel, ...args) => invoke(page, channel, ...args, context.samplePath, session)
      const baselineRun = await call('db:post-process-get-latest-run', 'chapter_finalize', '3')
      assert.ok(baselineRun?.id, '第 3 章已生成定稿后处理基线运行')
      assert.equal(baselineRun.allCriticalPassed, true, '第 3 章定稿基线关键步骤全部通过')

      const postSection = chapterView.postProcess(page)
      await postSection.getByText('4 / 4 完成', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 })
      await page.evaluate(() => {
        const scroller = document.querySelector('.stage-ch-scroll')
        if (scroller) scroller.scrollTop = 0
      })

      const menuItems = await chapterView.menuItems(page, '更多操作')
      assert.equal(menuItems.includes('重新生成章节剧情要点…'), true, '更多操作包含重新生成章节剧情要点')
      assert.equal(menuItems.includes('重新生成角色状态更新…'), true, '更多操作包含重新生成角色状态更新')
      const regenNotesItem = page.getByRole('menuitem', { name: '重新生成章节剧情要点…' })
      const regenCardsItem = page.getByRole('menuitem', { name: '重新生成角色状态更新…' })
      assert.equal(await regenNotesItem.getAttribute('aria-disabled'), null)
      assert.equal(await regenCardsItem.getAttribute('aria-disabled'), null)
      await shoot('postprocess-single-regen-menu')

      fake.breakCharacterState(true)
      fake.gate.hold()
      await regenCardsItem.click()
      const cardsDialog = page.getByRole('dialog', { name: '重新生成角色状态更新？' })
      await cardsDialog.waitFor({ state: 'visible' })
      const runningAttempt = await runsStarted(page)
      await cardsDialog.getByRole('button', { name: '开始重新生成', exact: true }).click()

      await untilGateHolds(fake.gate)
      const runningOverlay = postSection.locator('[data-refresh-state="running"]')
      await runningOverlay.waitFor({ state: 'visible', timeout: 30_000 })
      const runningOverlayText = (await runningOverlay.locator('.stage-ch-post-refresh-text').innerText()).trim()
      assert.equal(runningOverlayText, '正在重新生成… · 已保留原有结果')
      assert.equal(await postSection.locator('.stage-ch-post-title small').innerText(), '4 / 4 完成')
      assert.deepEqual(await contrastFailures(page, REFRESH_CONTRAST), [], '刷新进行中叠加层文字对比度不足')
      await shoot('postprocess-single-regen-running')

      fake.gate.release()
      await waitRunDone(page, runningAttempt)
      const failedOverlay = postSection.locator('[data-refresh-state="failed"]')
      await failedOverlay.waitFor({ state: 'visible', timeout: 30_000 })
      const failedOverlayText = (await failedOverlay.locator('.stage-ch-post-refresh-text').innerText()).trim()
      assert.match(failedOverlayText, /^重新生成未完成：.*已保留原有结果。$/u)
      assert.doesNotMatch(failedOverlayText, /[A-Z]+_[A-Z_]+|Error invoking/u, '失败提示不暴露原始错误码')
      assert.equal(await postSection.locator('.stage-ch-post-title small').innerText(), '4 / 4 完成')
      const runDuringFailure = await call('db:post-process-get-latest-run', 'chapter_finalize', '3')
      assert.equal(runDuringFailure?.id, baselineRun.id)
      assert.equal(runDuringFailure?.allCriticalPassed, true, '刷新失败不污染基线关键通过位')
      assert.deepEqual(await contrastFailures(page, REFRESH_CONTRAST), [], '刷新失败叠加层文字对比度不足')
      await shoot('postprocess-single-regen-failed')

      fake.breakCharacterState(false)
      fake.replyCharacterState(refreshedCharacterStateReply)
      const retryAttempt = await runsStarted(page)
      await failedOverlay.getByRole('button', { name: '重试', exact: true }).click()
      await waitRunDone(page, retryAttempt)
      await failedOverlay.waitFor({ state: 'detached', timeout: 30_000 })

      await chapterView.more(page, '重新生成章节剧情要点…')
      const notesDialog = page.getByRole('dialog', { name: '重新生成章节剧情要点？' })
      await notesDialog.waitFor({ state: 'visible' })
      const notesAttempt = await runsStarted(page)
      await notesDialog.getByRole('button', { name: '开始重新生成', exact: true }).click()
      await waitRunDone(page, notesAttempt)
      await postSection.locator('[data-refresh-state]').waitFor({ state: 'detached', timeout: 30_000 })

      const rosterAfter = await call('db:character-roster-read')
      const linLan = rosterAfter.entries.find(entry => entry.name === '林岚')
      assert.equal(linLan?.currentState?.location, '灯塔顶层钟室')
      assert.equal(linLan?.currentState?.recentEvents, '沿第七十三级台阶进入灯室取下钟绳纸条')

      const runAfter = await call('db:post-process-get-latest-run', 'chapter_finalize', '3')
      assert.equal(runAfter?.id, baselineRun.id)
      assert.equal(runAfter?.allCriticalPassed, true)
      assert.equal(await postSection.locator('.stage-ch-post-title small').innerText(), '4 / 4 完成')

      await page.evaluate(() => {
        const scroller = document.querySelector('.stage-ch-scroll')
        if (scroller) scroller.scrollTop = 0
      })

      return {
        chapterNumber: 3,
        menuItems,
        runningOverlayText,
        failedOverlayText,
        headerCount: '4 / 4 完成',
        allCriticalPassed: runAfter.allCriticalPassed,
        refreshedLocation: linLan.currentState.location,
      }
    },
  },
}
