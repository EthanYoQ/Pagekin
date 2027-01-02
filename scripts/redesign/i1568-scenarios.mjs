import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'
import { resize } from './visual-scenarios.mjs'

function writeSampleNovelFile(dir, name, chapters) {
  const filePath = path.join(dir, name)
  const content = chapters.map((body, index) => `第${index + 1}章 雾港旧事${index + 1}\n\n${body}`).join('\n\n')
  fs.writeFileSync(filePath, content, 'utf8')
  return filePath
}

async function openImportDialog(page) {
  await page.keyboard.press('ControlOrMeta+K')
  const input = page.getByRole('dialog', { name: '搜索与跳转' }).getByRole('combobox')
  await input.waitFor({ state: 'visible' })
  await input.fill('小说拆解与仿写')
  await page.getByRole('option', { name: '小说拆解与仿写' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.waitFor({ state: 'visible' })
  return dialog
}

export const I1568_SCENARIOS = {
  'i1568-skills-and-style-footer': {
    model: false,
    setup: context => seedStageSample(context, { landOnChapter3: false }),
    run: async ({ app, page, roots, shoot }) => {
      await resize(page, 1280, 900)
      await page.waitForTimeout(200)

      await stage.openSettings(page)
      await stage.showSettingsPage(page, '写作 Skills')

      const library = page.getByRole('region', { name: 'Skill 库' })
      await library.waitFor({ state: 'visible' })
      const continuityCard = library.locator('li[data-skill-card="builtin:long-form-continuity"]')
      await continuityCard.waitFor({ state: 'visible' })
      await continuityCard.scrollIntoViewIfNeeded()

      const continuityCardText = (await continuityCard.innerText()).trim()
      assert.ok(continuityCardText.includes('长篇连续性与场景推进'), `卡片应显示内置 Skill 标题：${continuityCardText}`)
      assert.ok(
        continuityCardText.includes('适合 设定与规划、章节正文'),
        `卡片应同时标注设定与规划和章节正文：${continuityCardText}`,
      )

      const continuityMetaMetrics = await continuityCard.locator('.stage-set-model-meta').evaluate(node => ({
        text: node.textContent?.trim() ?? '',
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight,
      }))
      assert.ok(continuityMetaMetrics.scrollWidth <= continuityMetaMetrics.clientWidth, 'Skill 元信息行不应水平截断')
      assert.ok(continuityMetaMetrics.scrollHeight <= continuityMetaMetrics.clientHeight, 'Skill 元信息行不应垂直截断')

      const configKeys = await page.evaluate(async () => {
        const config = await window.aiNovelAPI.invoke('config:get')
        return Object.keys(config ?? {})
      })
      assert.equal(configKeys.includes('autoSaveInterval'), false, 'config:get 不应返回已清理的死字段 autoSaveInterval')

      await shoot('i1568-skills-1280')

      await library.getByRole('button', { name: '查看 长篇连续性与场景推进', exact: true }).click()
      const viewer = page.getByRole('dialog')
      await viewer.waitFor({ state: 'visible' })
      const viewerMeta = (await viewer.locator('.skills-viewer-meta').innerText()).trim()
      assert.ok(viewerMeta.includes('适合 设定与规划、章节正文'), `查看弹窗应同时显示两个适用阶段：${viewerMeta}`)
      await viewer.getByRole('button', { name: '关闭', exact: true }).click()
      await viewer.waitFor({ state: 'detached' })

      const sampleBook = writeSampleNovelFile(roots.temp, '风雪山城样章.txt', [
        '细雨斜打在码头石阶上，潮水退去后露出半截锈蚀的铁环。他停在灯影外，数着远处雾钟的间隔，没有先开口。'.repeat(28),
        '守塔人推开灯室的木门，屋里只剩一盏快要燃尽的油灯，桌上的值班簿翻到三十年前那一夜。'.repeat(28),
      ])

      const dialog = await openImportDialog(page)
      await dialog.getByTestId('import-intent-style-only').click()
      await dialog.getByTestId('import-step-next').click()
      await dialog.getByTestId('import-target-current').click()

      const estimate = dialog.getByTestId('reference-cost-estimate')
      await app.evaluate(({ dialog: electronDialog }, selected) => {
        globalThis.__i1568OpenDialog = electronDialog.showOpenDialog
        electronDialog.showOpenDialog = async () => ({ canceled: false, filePaths: selected })
      }, [sampleBook])

      try {
        await dialog.getByTestId('import-source-choose').click()
        await estimate.waitFor({ state: 'visible', timeout: 30_000 })
      } finally {
        await app.evaluate(({ dialog: electronDialog }) => {
          if (globalThis.__i1568OpenDialog) {
            electronDialog.showOpenDialog = globalThis.__i1568OpenDialog
            delete globalThis.__i1568OpenDialog
          }
        })
      }
      const footerMetrics = await estimate.evaluate((note) => {
        const footer = note.closest('.pi-dialog-foot')
        if (!footer) throw new Error('Missing .pi-dialog-foot')
        const bounds = footer.getBoundingClientRect()
        const noteRect = note.getBoundingClientRect()
        const buttons = [...footer.querySelectorAll('button')].map((button) => {
          const box = button.getBoundingClientRect()
          const separated = noteRect.right <= box.left || noteRect.left >= box.right
            || noteRect.bottom <= box.top || noteRect.top >= box.bottom
          return {
            text: button.textContent?.trim() ?? '',
            insideBounds: box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5,
            notClipped: button.scrollWidth <= button.clientWidth,
            separatedFromNote: separated,
          }
        })
        const style = getComputedStyle(note)
        return {
          text: note.textContent?.trim() ?? '',
          textOverflow: style.textOverflow,
          whiteSpace: style.whiteSpace,
          noteScrollWidth: note.scrollWidth,
          noteClientWidth: note.clientWidth,
          noteScrollHeight: note.scrollHeight,
          noteClientHeight: note.clientHeight,
          footerScrollWidth: footer.scrollWidth,
          footerClientWidth: footer.clientWidth,
          buttonCount: buttons.length,
          buttons,
        }
      })

      assert.match(footerMetrics.text, /^预计调用模型 1 次 · 约 [\d.]+K/, `底栏应完整展示调用次数与 Token 估算：${footerMetrics.text}`)
      assert.notEqual(footerMetrics.textOverflow, 'ellipsis', '底栏估算提示不应使用省略号截断')
      assert.ok(footerMetrics.noteScrollWidth <= footerMetrics.noteClientWidth, '底栏估算提示不应水平溢出')
      assert.ok(footerMetrics.noteScrollHeight <= footerMetrics.noteClientHeight, '底栏估算提示不应垂直截断')
      assert.ok(footerMetrics.footerScrollWidth <= footerMetrics.footerClientWidth, '弹窗底栏不应整体横向溢出')
      assert.equal(footerMetrics.buttonCount, 3, '底栏应完整渲染 3 个操作按钮')
      for (const button of footerMetrics.buttons) {
        assert.equal(button.insideBounds, true, `按钮「${button.text}」应保持在底栏边界内`)
        assert.equal(button.notClipped, true, `按钮「${button.text}」不应被截断`)
        assert.equal(button.separatedFromNote, true, `按钮「${button.text}」不应与估算提示重叠`)
      }

      await shoot('i1568-style-only-footer-1280')

      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      await dialog.waitFor({ state: 'detached' })

      return {
        viewport: { width: 1280, height: 900 },
        continuityMeta: continuityMetaMetrics.text,
        viewerMeta,
        hasAutoSaveIntervalInConfigGet: configKeys.includes('autoSaveInterval'),
        styleCostEstimateText: footerMetrics.text,
        footerMetrics,
      }
    },
  },
}
