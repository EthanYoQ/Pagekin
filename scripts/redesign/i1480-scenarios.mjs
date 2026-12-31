import assert from 'node:assert/strict'

import * as arch from './pages/architecture.mjs'
import * as stage from './pages/stage.mjs'
import { seedArch } from './arch-scenarios.mjs'

const LONG_WORLDBUILDING = Array.from(
  { length: 320 },
  (_, index) => `第 ${index + 1} 段设定：群岛以潮汐历计年，钟楼在每次大潮前响三声，港内船队据此起锚，夜航灯塔按四更轮换值守。`,
).join('\n\n')
const TARGET_LINE = '第 318 段设定：群岛以潮汐历计年，钟楼在每次大潮前响三声，港内船队据此起锚，夜航灯塔按四更轮换值守。'
const REVISED_LINE = '第 318 段设定：群岛以潮汐历计年，北堤钟楼在大潮前鸣响三声青铜钟，港内船队据此起锚，夜航灯塔按四更轮换值守。'
const NOTE = '写明钟楼位于北堤且为青铜钟'

const seed = seedArch({ clear: ['worldbuilding'], core: { worldbuilding: LONG_WORLDBUILDING } })

export const I1480_SCENARIOS = {
  'i1480-arch-long-batch': {
    model: true,
    setup: seed,
    run: async ({ page, fake, shoot }) => {
      fake.replyReview(prompt => prompt.includes(NOTE) ? LONG_WORLDBUILDING.replace(TARGET_LINE, REVISED_LINE) : null)

      await arch.section(page, 'worldbuilding').getByRole('button', { name: '编辑', exact: true }).click()
      const scroller = page.locator('.cm-scroller')
      await scroller.waitFor({ state: 'visible', timeout: 20_000 })

      await scroller.evaluate(node => {
        node.scrollTop = node.scrollHeight
        node.dispatchEvent(new Event('scroll'))
      })
      const target = page.locator('.cm-content').getByText(TARGET_LINE, { exact: true })
      await target.waitFor({ state: 'visible', timeout: 15_000 })
      await target.click({ clickCount: 3 })

      const toolbar = page.getByRole('toolbar', { name: '选中文字的操作' })
      await toolbar.getByRole('button', { name: '添加批注' }).click()
      await toolbar.getByRole('textbox', { name: '批注意见' }).fill(NOTE)
      await toolbar.getByRole('button', { name: '添加批注' }).click()
      await toolbar.waitFor({ state: 'hidden' })

      await page.keyboard.press('ArrowRight')
      await page.waitForTimeout(200)

      fake.gate.hold()
      const batchButton = page.getByRole('button', { name: '统一修改（1）' })
      await batchButton.click()

      await toolbar.getByText('正在生成', { exact: false }).waitFor({ state: 'visible', timeout: 15_000 })
      const statusText = page.getByText('正在根据批注统一修改…')
      await statusText.waitFor({ state: 'visible', timeout: 15_000 })
      const backButton = page.getByRole('button', { name: '回到预览' })
      await backButton.waitFor({ state: 'hidden', timeout: 5_000 })

      await scroller.evaluate(node => {
        node.scrollTop = 0
        node.dispatchEvent(new Event('scroll'))
      })
      await page.waitForTimeout(250)
      const pinnedAttr = await toolbar.getAttribute('data-pinned')
      assert.equal(pinnedAttr, 'true', '滚回顶部使首条批注离屏后，浮窗应保持钉住可见而非静默关闭')
      await backButton.waitFor({ state: 'visible', timeout: 15_000 })

      fake.gate.release()
      const merge = page.locator('.arch-merge-view .stage-ch-merge')
      await merge.waitFor({ state: 'visible', timeout: 30_000 })
      await toolbar.waitFor({ state: 'hidden', timeout: 15_000 })
      const finishButton = merge.getByRole('button', { name: '完成合并', exact: true })
      await finishButton.waitFor({ state: 'visible', timeout: 15_000 })
      assert.equal(await finishButton.isDisabled(), false, '生成完成后完成合并按钮应启用')
      await merge.getByRole('button', { name: '全部用修稿', exact: true }).click()
      await merge.getByText('1 处改动：已选 1 处用修稿，0 处手动编辑').waitFor({ state: 'visible', timeout: 10_000 })

      await merge.getByRole('button', { name: '稍后再合并', exact: true }).click()
      await merge.waitFor({ state: 'hidden', timeout: 15_000 })
      await page.getByText('批注修改已生成，请在预览中确认').waitFor({ state: 'visible', timeout: 15_000 })
      await backButton.waitFor({ state: 'visible', timeout: 15_000 })

      await backButton.click()
      await merge.waitFor({ state: 'visible', timeout: 15_000 })
      await shoot('i1480-arch-preview')

      await finishButton.click()
      await merge.waitFor({ state: 'hidden', timeout: 15_000 })
      await scroller.evaluate(node => {
        node.scrollTop = node.scrollHeight
        node.dispatchEvent(new Event('scroll'))
      })
      const updated = await page.locator('.cm-content').getByText(REVISED_LINE, { exact: true }).count()
      assert.equal(updated, 1, '点完成合并后应写入修改后的世界观内容')

      return { pinnedAttr, deferredAndReopened: true, updated }
    },
    after: ({ page }) => stage.saveWithCtrlS(page),
  },
}
