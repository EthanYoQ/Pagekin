import assert from 'node:assert/strict'

import * as arch from './pages/architecture.mjs'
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
      const replaceButton = toolbar.getByRole('button', { name: '替换' })
      await replaceButton.waitFor({ state: 'visible', timeout: 30_000 })
      for (let i = 0; await replaceButton.isDisabled(); i += 1) {
        assert.ok(i < 100, '生成完成后替换按钮应启用')
        await page.waitForTimeout(100)
      }
      await page.getByText('批注修改已生成，请在预览中确认').waitFor({ state: 'visible', timeout: 15_000 })

      await backButton.click()
      await backButton.waitFor({ state: 'hidden', timeout: 15_000 })
      await page.waitForTimeout(300)
      const scrollAfterReveal = await scroller.evaluate(node => node.scrollTop)
      assert.ok(scrollAfterReveal > 0, '点回到预览应滚回底部首条批注位置')
      const previewBox = await toolbar.boundingBox()
      assert.ok(previewBox && previewBox.y >= 0 && previewBox.y + previewBox.height <= 900, '预览浮窗应在可视窗口内')
      const replaceBox = await replaceButton.boundingBox()
      assert.ok(replaceBox && replaceBox.y >= previewBox.y && replaceBox.y + replaceBox.height <= previewBox.y + previewBox.height + 1, '长文档预览底栏的替换按钮应无需滚动即完整可见')

      await shoot('i1480-arch-preview')

      await replaceButton.click()
      await toolbar.waitFor({ state: 'hidden', timeout: 15_000 })
      const updated = await page.locator('.cm-content').getByText(REVISED_LINE, { exact: true }).count()
      assert.equal(updated, 1, '点替换后应写入修改后的世界观内容')

      return { pinnedAttr, scrollAfterReveal: Math.round(scrollAfterReveal), previewTop: Math.round(previewBox.y), updated }
    },
  },
}
