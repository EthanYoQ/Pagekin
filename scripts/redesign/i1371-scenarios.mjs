import assert from 'node:assert/strict'

import { finalizeChapter, openCharacterState, stateFields } from './f491-scenarios.mjs'
import * as architecture from './pages/architecture.mjs'
import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'

const EVIDENCE = '林岚把纸条夹进父亲的地图里。'
const EXPECTED_STATE = {
  location: '灯塔顶层灯室',
  keyItems: '父亲的地图、钟绳上的纸条',
  recentEvents: '在灯室找到「别在涨潮时敲钟」的纸条',
}

function nameOnlyCharacterStateReply(prompt) {
  if (!prompt.includes('灯室的门没有锁')) return '{"updates":[]}'
  return JSON.stringify({
    updates: [{
      name: '林岚',
      currentState: EXPECTED_STATE,
      evidence: { text: EVIDENCE },
    }],
  })
}

export const I1371_SCENARIOS = {
  'i1371-proposal-state': {
    model: true,
    setup: seedStageSample,
    run: async ({ page, fake, shoot }) => {
      fake.replyCharacterState(nameOnlyCharacterStateReply)
      await finalizeChapter(page, 3)

      await architecture.open(page)
      await architecture.openCast(page)
      const suggestions = stage.root(page).getByRole('region', { name: '待处理的角色建议' })
      await suggestions.waitFor({ state: 'visible' })
      const card = suggestions.locator('[data-kind="decision"]')
      await card.getByRole('button', { name: /检查定稿角色决策/u }).click()

      const select = page.getByRole('dialog', { name: '处理定稿角色：林岚' })
      await select.waitFor({ state: 'visible' })
      const mergeRadio = select.getByRole('radio', { name: /归入已有角色/u })
      assert.equal(await mergeRadio.isChecked(), true, '已有匹配角色时默认选中归入已有角色')
      const target = select.getByRole('combobox', { name: '归入目标角色：林岚' })
      await target.waitFor({ state: 'visible' })
      const defaultAction = await target.inputValue()
      const defaultTargetLabel = await target.evaluate(el => el.selectedOptions[0]?.textContent?.trim() ?? '')
      assert.ok(defaultAction.length > 0, '归入目标已有默认选中项')
      assert.match(defaultTargetLabel, /^林岚\s*·/u, '归入目标默认选中已有匹配角色林岚')
      await select.locator('.cast-group-quote-details > summary').first().click()
      const previewText = (await select.innerText()).replace(/\s+/gu, ' ').trim()
      assert.match(previewText, /首次出场第 3 章，共 1 章有状态记录/u)
      assert.match(previewText, /已有匹配角色：林岚/u)
      assert.match(previewText, /位置：灯塔顶层灯室/u)
      assert.match(previewText, /关键物品：父亲的地图、钟绳上的纸条/u)
      assert.match(previewText, /近期事件：在灯室找到「别在涨潮时敲钟」的纸条/u)
      await shoot('i1371-1-proposal-preview')

      await select.getByRole('button', { name: '归入并写入 1 章', exact: true }).click()
      await select.waitFor({ state: 'detached', timeout: 15_000 })
      await suggestions.waitFor({ state: 'detached', timeout: 15_000 })

      await openCharacterState(page)
      const fields = await stateFields(page)
      const byLabel = Object.fromEntries(fields.map(field => [field.label, field.value]))
      assert.equal(byLabel['当前位置/阵营'], EXPECTED_STATE.location)
      assert.equal(byLabel['关键道具/资源'], EXPECTED_STATE.keyItems)
      assert.equal(byLabel['最近重要事件'], EXPECTED_STATE.recentEvents)
      const summary = stage.root(page).locator('.cast-profile .cast-timeline-summary')
      await summary.waitFor({ state: 'visible' })
      const timelineSummary = (await summary.innerText()).trim()
      assert.equal(timelineSummary, '时间线 · 3 处变化')
      await shoot('i1371-2-state-adopted')

      return { defaultAction, previewText, byLabel, timelineSummary }
    },
  },
}
