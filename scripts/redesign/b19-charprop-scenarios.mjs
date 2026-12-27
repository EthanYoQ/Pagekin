import assert from 'node:assert/strict'

import { finalizeChapter, stateFields } from './f491-scenarios.mjs'
import * as architecture from './pages/architecture.mjs'
import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'

const CH3_EVIDENCE = '林岚把纸条夹进父亲的地图里。'
const CH4_EVIDENCE = '「你父亲也问过钟的事。」'

function groupedProposalStateReply(prompt) {
  if (prompt.includes('灯室的门没有锁')) {
    return JSON.stringify({
      updates: [
        {
          name: '王掌柜',
          currentState: {
            location: '灯塔码头',
            recentEvents: '在灯室外的码头清点货箱',
          },
          newCharacterProfile: {
            role: 'supporting',
            gender: '男',
            age: '四十出头',
            appearance: null,
            personality: null,
            background: '旧港码头货行掌柜',
          },
          evidence: { text: CH3_EVIDENCE },
        },
      ],
    })
  }
  if (prompt.includes('守塔人的屋子在灯塔背风的一侧')) {
    return JSON.stringify({
      updates: [
        {
          name: '王掌柜',
          currentState: {
            location: '背风石屋',
            recentEvents: '向守塔人打听旧钟下落',
          },
          newCharacterProfile: {
            role: null,
            gender: null,
            age: null,
            appearance: '青布短褂，指节粗大',
            personality: '精明沉稳',
            background: null,
          },
          evidence: { text: CH4_EVIDENCE },
        },
        {
          name: '李捕头',
          currentState: {
            location: '港务栈桥',
            recentEvents: '在栈桥盘查来往船夫',
          },
          newCharacterProfile: {
            role: 'minor',
            gender: '男',
            age: null,
            appearance: null,
            personality: null,
            background: '旧港巡防捕头',
          },
          evidence: { text: CH4_EVIDENCE },
        },
      ],
    })
  }
  return '{"updates":[]}'
}

export const B19_CHARPROP_SCENARIOS = {
  'b19-charprop-grouped-proposals': {
    model: true,
    setup: seedStageSample,
    run: async ({ page, fake, shoot }) => {
      fake.replyCharacterState(groupedProposalStateReply)
      await finalizeChapter(page, 3)
      await finalizeChapter(page, 4)

      await architecture.open(page)
      await architecture.openCast(page)
      const suggestions = stage.root(page).getByRole('region', { name: '待处理的角色建议' })
      await suggestions.waitFor({ state: 'visible', timeout: 15_000 })

      const noticeTitle = (await suggestions.locator('.pi-notice-title').innerText()).trim()
      assert.equal(noticeTitle, '2 项待处理的角色建议')

      const rows = suggestions.locator('.cast-suggestion[data-kind="decision"]')
      assert.equal(await rows.count(), 2)
      const rowTexts = await rows.allInnerTexts()
      assert.match(rowTexts[0] ?? '', /王掌柜 · 首次出场第 3 章 · 2 章有记录/u)
      assert.match(rowTexts[1] ?? '', /李捕头 · 首次出场第 4 章 · 1 章有记录/u)

      await rows.first().getByRole('button', { name: /检查定稿角色决策/u }).click()
      const panel = page.getByRole('dialog', { name: '处理定稿角色：王掌柜' })
      await panel.waitFor({ state: 'visible' })
      await panel.locator('.cast-group-details > summary').click()
      assert.equal(await panel.getByLabel('背景').inputValue(), '旧港码头货行掌柜')
      assert.equal(await panel.getByLabel('外貌').inputValue(), '青布短褂，指节粗大')
      assert.equal(await panel.getByLabel('性格').inputValue(), '精明沉稳')
      await shoot('b19-charprop-1-group-panel')

      await panel.getByRole('button', { name: '新建并写入 2 章', exact: true }).click()
      await panel.waitFor({ state: 'hidden', timeout: 15_000 })
      await suggestions.locator('.cast-suggestion[data-kind="decision"]').first().waitFor({ state: 'visible', timeout: 15_000 })
      const afterNoticeTitle = (await suggestions.locator('.pi-notice-title').innerText()).trim()
      assert.equal(afterNoticeTitle, '1 项待处理的角色建议')
      const remainingText = (await suggestions.locator('.cast-suggestion[data-kind="decision"]').first().innerText()).trim()
      assert.match(remainingText, /李捕头 · 首次出场第 4 章 · 1 章有记录/u)

      await architecture.castRow(page, '王掌柜').click()
      await stage.root(page).getByRole('group', { name: '档案视图' }).getByRole('button', { name: '当前状态', exact: true }).click()
      const fields = await stateFields(page)
      const byLabel = Object.fromEntries(fields.map(field => [field.label, field.value]))
      assert.equal(byLabel['当前位置/阵营'], '背风石屋')
      assert.equal(byLabel['最近重要事件'], '向守塔人打听旧钟下落')

      const timelineSummary = stage.root(page).locator('.cast-profile .cast-timeline-summary')
      await timelineSummary.waitFor({ state: 'visible' })
      const timelineText = (await timelineSummary.innerText()).trim()
      assert.equal(timelineText, '时间线 · 4 处变化')
      await timelineSummary.click()
      await shoot('b19-charprop-2-merged-timeline')

      return { noticeTitle, afterNoticeTitle, remainingText, byLabel, timelineText }
    },
  },
}
