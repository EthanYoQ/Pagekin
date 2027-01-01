import assert from 'node:assert/strict'

import * as blueprint from './pages/blueprint.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'

const SHORT_CHAPTER_3_PROSE = '雾钟比往常早响了一刻，林岚合上潮汐表，转身走向旧港北堤。'
const FULL_CHAPTER_4_PROSE = '守塔人推开灯室的木门，屋里只剩一盏快要燃尽的油灯。桌上的值班簿翻到三十年前那一夜，墨迹微淡，记着三艘迟归船只的编号与潮位。林岚把编号逐一抄在父亲留下的海图边缘，听见螺旋楼梯上传来缓慢而沉重的脚步声，便轻轻吹熄油灯，将值班簿收进风衣内袋。'

async function startBatchAutoFinalize(page, count) {
  await page.getByRole('button', { name: '批量创作' }).click()
  const dialog = blueprint.batchDialog(page)
  await dialog.waitFor({ state: 'visible' })
  await dialog.getByLabel(/写几章/).fill(String(count))
  await dialog.getByRole('radio', { name: /自动定稿/ }).check()
  await dialog.getByRole('button', { name: '继续确认自动定稿' }).click()
  await dialog.getByRole('button', { name: '确认自动定稿并开始' }).click()
  await dialog.waitFor({ state: 'hidden' })
}

export const I1611_SCENARIOS = {
  'i1611-short-draft-awaiting-confirm': {
    model: true,
    setup: context => seedStageSample(context, {
      landOnChapter3: false,
      beforeReload: async ({ page, invoke, path: projectPath, session }) => {
        for (const chapterNumber of [3, 4]) {
          for (const draft of await invoke(page, 'db:draft-list', chapterNumber, projectPath, session)) {
            assert.equal((await invoke(page, 'db:draft-delete', draft.id, projectPath, session)).success, true)
          }
        }
      },
    }),
    run: async ({ page, fake, shoot }) => {
      fake.replyReview(prompt => (prompt.includes('只写短细纲') ? null : SHORT_CHAPTER_3_PROSE))
      await blueprint.open(page)
      await startBatchAutoFinalize(page, 2)
      await runSheet.waitUntilOpen(page)

      const pausedCard = runSheet.sheet(page).locator('article.run-card[data-state="awaiting_confirmation"]')
      await pausedCard.waitFor({ state: 'visible', timeout: 60_000 })
      const recoveryCard = runSheet.recovery(page).getByRole('article').filter({ hasText: '第 3 章草稿偏短，待定稿' })
      await recoveryCard.waitFor({ state: 'visible', timeout: 20_000 })

      assert.deepEqual(await runSheet.activeTitles(page), [], '偏短草稿暂停后不留在进行中运行，资源锁已释放')

      const capsule = stage.root(page).getByRole('banner').locator('.stage-capsule[data-kind="confirmation"][data-tone="warn"]')
      await capsule.waitFor({ state: 'visible' })
      const capsuleText = (await capsule.innerText()).replace(/\s+/g, ' ').trim()
      assert.equal(capsuleText, '第 3 章草稿偏短 · 待确认')

      const badgeText = await pausedCard.locator('.run-badge[data-tone="warn"]').innerText()
      const metaText = await pausedCard.locator('.run-card-meta').innerText()
      const pausedStep = pausedCard.locator('li.run-step[data-status="awaiting_confirmation"]')
      const stepTone = await pausedStep.locator('.run-step-icon').getAttribute('data-tone')
      const stepMetaText = await pausedStep.locator('.run-step-meta').innerText()
      const noticeTitle = await pausedCard.locator('.pi-notice[data-tone="warn"] .pi-notice-title').innerText()
      const noticeText = await pausedCard.locator('.pi-notice[data-tone="warn"] .pi-notice-text').innerText()
      const cardText = await pausedCard.innerText()

      assert.equal(badgeText, '待确认')
      assert.match(metaText, /待确认$/u)
      assert.equal(stepTone, 'warn')
      assert.equal(stepMetaText, '待确认')
      assert.equal(noticeTitle, '第 3 章草稿偏短，待确认')
      assert.match(noticeText, /第 3 章草稿偏短，已保存，待你确认后再继续自动定稿。/u)
      assert.equal(await pausedCard.locator('[data-tone="danger"]').count(), 0)
      assert.doesNotMatch(cardText, /已取消|失败/u)

      await page.waitForTimeout(300)
      await shoot('i1611-short-draft-awaiting-confirm')

      await runSheet.tab(page, '历史').click()
      const historyRow = runSheet.sheet(page).locator('.run-history-row').first()
      await historyRow.waitFor({ state: 'visible' })
      const historyTone = await historyRow.locator('.run-step-icon').getAttribute('data-tone')
      const historyMeta = await historyRow.locator('.run-history-meta').innerText()
      assert.equal(historyTone, 'warn')
      assert.match(historyMeta, /待确认/u)
      assert.doesNotMatch(await historyRow.innerText(), /已取消|失败|未完成/u)

      await historyRow.click()
      const historyDetail = runSheet.sheet(page).locator('.run-history-detail')
      await historyDetail.waitFor({ state: 'visible' })
      assert.equal(await historyDetail.locator('li.run-step[data-status="awaiting_confirmation"] .run-step-meta').innerText(), '待确认')
      assert.equal(await historyDetail.locator('.pi-notice[data-tone="warn"] .pi-notice-title').innerText(), '第 3 章草稿偏短，待确认')
      assert.equal(await historyDetail.locator('[data-tone="danger"]').count(), 0)
      await page.waitForTimeout(300)
      await shoot('i1611-short-draft-history')

      await runSheet.tab(page, '进行中').click()
      await recoveryCard.waitFor({ state: 'visible' })
      await page.setViewportSize({ width: 1280, height: 900 })
      await page.waitForTimeout(250)
      await shoot('i1611-short-draft-1280')
      await page.setViewportSize({ width: 1440, height: 900 })

      return {
        capsuleText,
        badgeText,
        metaText,
        stepTone,
        stepMetaText,
        noticeTitle,
        historyTone,
        historyMeta,
        recoveryTitle: await recoveryCard.locator('.run-card-title').innerText(),
      }
    },
    after: async ({ page, fake }) => {
      fake.replyReview(prompt => (
        prompt.includes('只写短细纲')
        || prompt.includes('{"updates"')
        || prompt.includes('goalReviews')
        || prompt.includes('蓝图自己写明')
          ? null
          : FULL_CHAPTER_4_PROSE
      ))
      const recoveryCard = runSheet.recovery(page).getByRole('article').filter({ hasText: '第 3 章草稿偏短，待定稿' })
      await recoveryCard.getByRole('button', { name: '采用并继续自动定稿' }).click()
      await runSheet.waitForRunDone(page, 120_000)
      const completedCard = runSheet.lastRun(page).and(page.locator('[data-state="completed"]'))
      await completedCard.waitFor({ state: 'visible' })
      assert.equal(await recoveryCard.count(), 0, '采用短稿并完成自动定稿后恢复卡收起')
    },
  },
}
