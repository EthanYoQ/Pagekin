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
      assert.equal(await capsule.getAttribute('aria-expanded'), 'true')

      const expandedCapsuleContrast = await page.evaluate(() => {
        const parseColor = raw => {
          const srgb = raw.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/)
          if (srgb) return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] === undefined ? 1 : Number(srgb[4])]
          const rgba = raw.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/)
          if (!rgba) throw new Error(`Unable to parse color: ${raw}`)
          return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] === undefined ? 1 : Number(rgba[4])]
        }
        const composite = (fg, bg) => [
          fg[0] * fg[3] + bg[0] * (1 - fg[3]),
          fg[1] * fg[3] + bg[1] * (1 - fg[3]),
          fg[2] * fg[3] + bg[2] * (1 - fg[3]),
        ]
        const luminance = rgb => {
          const [r, g, b] = rgb.map(channel => {
            const s = channel / 255
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
          })
          return 0.2126 * r + 0.7152 * g + 0.0722 * b
        }
        const root = document.querySelector('.paper-ink')
        const button = document.querySelector('.stage-capsule[data-kind="confirmation"]')
        const frame = parseColor(getComputedStyle(root).backgroundColor).slice(0, 3)
        const style = getComputedStyle(button)
        const bg = composite(parseColor(style.backgroundColor), frame)
        const fg = composite(parseColor(style.color), bg)
        const l1 = luminance(fg)
        const l2 = luminance(bg)
        return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2))
      })
      assert.ok(expandedCapsuleContrast >= 4.5, `展开态确认胶囊对比度不足 4.5:1：实际 ${expandedCapsuleContrast}:1`)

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
      await page.waitForTimeout(150)

      const recoveryTitle = await recoveryCard.locator('.run-card-title').innerText()
      await recoveryCard.getByRole('button', { name: '不再恢复' }).click()
      await recoveryCard.waitFor({ state: 'hidden', timeout: 10_000 })
      await capsule.waitFor({ state: 'hidden', timeout: 10_000 })
      assert.equal(await pausedCard.locator('.pi-notice').count(), 0, '点不再恢复后上一次运行卡应隐藏待确认指引')
      assert.equal(await pausedCard.locator('.run-badge[data-tone="warn"]').count(), 0, '点不再恢复后上一次运行卡应隐藏待确认徽标')
      await pausedStep.locator('button.run-step-row').click()
      await pausedStep.locator('.run-step-detail').waitFor({ state: 'visible' })
      assert.match(await pausedStep.locator('.run-step-detail .run-output').innerText(), /雾钟比往常早响了一刻/u)
      assert.equal(await pausedStep.locator('.run-step-detail .run-step-note').count(), 0, '点不再恢复后展开步骤不应再展示过时待确认指引')
      await page.waitForTimeout(200)
      await shoot('i1611-short-draft-dismissed')

      await runSheet.tab(page, '历史').click()
      const dismissedHistoryRow = runSheet.sheet(page).locator('.run-history-row').first()
      const dismissedHistoryMeta = await dismissedHistoryRow.locator('.run-history-meta').innerText()
      assert.match(dismissedHistoryMeta, /待确认/u, '点不再恢复后历史分页仍应保留待确认状态')
      await dismissedHistoryRow.click()
      const dismissedHistoryStep = runSheet.sheet(page).locator('.run-history-detail li.run-step[data-status="awaiting_confirmation"]')
      await dismissedHistoryStep.locator('button.run-step-row').click()
      assert.match(
        await dismissedHistoryStep.locator('.run-step-detail .run-step-note').innerText(),
        /第 3 章草稿偏短，已保存，待你确认后再继续自动定稿。/u,
        '点不再恢复后历史页展开步骤仍应保留原始暂停说明',
      )

      await runSheet.tab(page, '进行中').click()
      const undoButton = page.locator('.pi-toast:not([data-exiting])').getByRole('button', { name: '撤销' }).first()
      await undoButton.waitFor({ state: 'visible', timeout: 5_000 })
      await undoButton.click()
      await recoveryCard.waitFor({ state: 'visible', timeout: 10_000 })
      await capsule.waitFor({ state: 'visible', timeout: 10_000 })
      assert.equal(await pausedCard.locator('.pi-notice[data-tone="warn"]').count(), 1, '撤销不再恢复后上一次运行卡应同步恢复待确认指引')
      await pausedStep.locator('button.run-step-row').click()
      assert.match(
        await pausedStep.locator('.run-step-detail .run-step-note').innerText(),
        /第 3 章草稿偏短，已保存，待你确认后再继续自动定稿。/u,
        '撤销不再恢复后展开步骤应同步恢复待确认指引',
      )

      return {
        capsuleText,
        expandedCapsuleContrast,
        badgeText,
        metaText,
        stepTone,
        stepMetaText,
        noticeTitle,
        historyTone,
        historyMeta,
        recoveryTitle,
        dismissedCapsuleCount: 0,
        dismissedHistoryMeta,
        restoredCapsuleVisible: true,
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
