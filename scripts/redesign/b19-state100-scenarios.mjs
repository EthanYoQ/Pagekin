import assert from 'node:assert/strict'

import * as architecture from './pages/architecture.mjs'
import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'

export const B19_STATE100_SCENARIOS = {
  'b19-state100-aliases-inclusion': {
    model: false,
    setup: seedStageSample,
    run: async ({ page, shoot }) => {
      await architecture.open(page)
      await architecture.openCast(page)

      const root = stage.root(page)
      await architecture.castRow(page, '林岚').click()

      const aliasInput = root.getByPlaceholder('输入别名后按回车添加')
      await aliasInput.waitFor({ state: 'visible', timeout: 15_000 })
      await aliasInput.fill('阿岚')
      await aliasInput.press('Enter')
      await aliasInput.fill('海图测绘师')
      await root.locator('.cast-alias-add').getByRole('button', { name: '添加' }).click()

      const chips = root.locator('.cast-alias-chip')
      assert.equal(await chips.count(), 2)

      const inclusionGroup = root.getByRole('group', { name: '出场带入策略' })
      await inclusionGroup.getByRole('button', { name: '每章常驻', exact: true }).click()
      await root.getByRole('button', { name: '保存角色' }).click()
      await root.locator('.cast-save-state', { hasText: '已保存' }).waitFor({ state: 'visible', timeout: 15_000 })
      const savedAliases = (await chips.allInnerTexts()).map(item => item.trim())
      assert.deepEqual(savedAliases, ['海图测绘师', '阿岚'])
      await shoot('b19-state100-1-profile')

      const searchInput = root.getByRole('textbox', { name: '搜索角色' })
      await searchInput.fill('海图测绘师')
      const matchedRows = root.locator('.cast-row-name')
      await matchedRows.first().waitFor({ state: 'visible', timeout: 10_000 })
      const matchedNames = (await matchedRows.allInnerTexts()).map(item => item.trim())
      assert.deepEqual(matchedNames, ['林岚'])
      await shoot('b19-state100-2-alias-search')

      await searchInput.fill('')
      await root.getByRole('button', { name: '移除别名「阿岚」' }).click()
      await inclusionGroup.getByRole('button', { name: '不带入上下文', exact: true }).click()
      await root.getByRole('button', { name: '保存角色' }).click()
      await root.locator('.cast-save-state', { hasText: '已保存' }).waitFor({ state: 'visible', timeout: 15_000 })
      const remainingAliases = (await chips.allInnerTexts()).map(item => item.trim())
      assert.deepEqual(remainingAliases, ['海图测绘师'])

      return { savedAliases, matchedNames, remainingAliases }
    },
  },
}
