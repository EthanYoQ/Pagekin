import assert from 'node:assert/strict'

import * as stage from './pages/stage.mjs'
import { chromeContrastFailures, seedStageSample } from './scenarios.mjs'

// 关于与更新页：介绍文字和「检查更新」之间是「在 GitHub 上支持书童」一行，不再有「官方主页」按钮
export const ABOUT_STAR_SCENARIOS = {
  'about-star-row': { model: false, setup: seedStageSample, run: async ({ page, shoot }) => {
    await stage.openSettings(page)
    await stage.showSettingsPage(page, '关于与更新')
    const root = stage.root(page)
    await root.getByText('在 GitHub 上支持书童', { exact: true }).waitFor({ state: 'visible' })
    assert.equal(await root.getByRole('button', { name: '去 GitHub 点 Star' }).isVisible(), true, 'Star 按钮可见')
    assert.equal(await root.getByRole('button', { name: '官方主页' }).count(), 0, '官方主页按钮已删除')
    const titles = await page.locator('.stage-set-row-title').allTextContents()
    assert.deepEqual(titles, ['在 GitHub 上支持书童', '检查更新'], 'GitHub 行在检查更新之前')
    assert.deepEqual(await chromeContrastFailures(page), [], '关于页文字对比度不足')
    await shoot('about-star-row')
  }, after: async ({ page }) => {
    await page.keyboard.press('Escape')
    await stage.settingsNav(page).waitFor({ state: 'detached' })
  } },
}
