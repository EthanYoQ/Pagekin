import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { seedStageSample } from './scenarios.mjs'
import { countUnits } from './stage-sample.mjs'

const AUTHOR_ADDED = '林岚把潮汐表抄进笔记，又在页边画下灯塔的位置。'
const AI_DRAFT = '灯塔的光扫过海面，林岚数着间隔，发现第三次闪烁总比前两次慢半拍。她把这个发现写进测绘日志，决定天亮后去码头问守夜人。'

function clearStats(root) {
  for (const entry of fs.readdirSync(root, { recursive: true })) {
    if (path.basename(String(entry)).startsWith('writing-stats.json')) fs.rmSync(path.join(root, String(entry)), { force: true })
  }
}

function seed({ goal, write }) {
  return context => seedStageSample(context, {
    beforeReload: async ({ page, invoke, path: projectPath, session }) => {
      clearStats(context.roots.canonical)
      if (goal !== undefined) assert.equal((await invoke(page, 'config:set', { dailyWordGoal: goal })).success, true)
      if (!write) return
      const latest = await invoke(page, 'db:draft-get-latest', 3, projectPath, session)
      const full = await invoke(page, 'db:draft-get-full', latest.id, projectPath, session)
      const edited = `${full.content}\n${AUTHOR_ADDED}`
      assert.equal((await invoke(page, 'db:draft-update-content', latest.id, edited, countUnits(edited), projectPath, session)).success, true)
      assert.equal((await invoke(page, 'db:draft-create', { chapterNumber: 9, version: 1, source: 'write', content: AI_DRAFT,
        wordCount: countUnits(AI_DRAFT) }, projectPath, session)).success, true)
    },
  })
}

const goalButton = page => page.getByRole('button', { name: /^今日 / })

async function topbar(page) {
  await goalButton(page).waitFor({ state: 'visible', timeout: 15_000 })
  return (await goalButton(page).innerText()).trim()
}

async function openPopover(page) {
  await goalButton(page).click()
  const dialog = page.getByRole('dialog', { name: '每日写作' })
  await dialog.waitFor({ state: 'visible', timeout: 5_000 })
  return dialog
}

export const E04_SCENARIOS = {
  'e04-goal-empty': { model: false, setup: seed({ write: false }), run: async ({ page }) => {
    const shown = await topbar(page)
    assert.equal(shown, '今日 0 字', '没写过时顶栏是今日 0 字')
    const dialog = await openPopover(page)
    const text = await dialog.innerText()
    assert.match(text, /今天还没开始写。保存正文后，这里会按天记下字数。/u)
    assert.equal(await dialog.getByRole('listitem').count(), 0, '空状态不列 14 天')
    return { topbar: shown }
  } },
  'e04-goal-unset': { model: false, setup: seed({ write: true }), run: async ({ page }) => {
    const expected = countUnits(AUTHOR_ADDED) + countUnits(AI_DRAFT)
    const shown = await topbar(page)
    assert.equal(shown, `今日 ${expected.toLocaleString('zh-CN')} 字`)
    return { topbar: shown, author: countUnits(AUTHOR_ADDED), ai: countUnits(AI_DRAFT) }
  } },
  'e04-goal-set': { model: false, setup: seed({ goal: 3000, write: true }), run: async ({ page }) => {
    const author = countUnits(AUTHOR_ADDED), ai = countUnits(AI_DRAFT)
    const shown = await topbar(page)
    assert.equal(shown, `今日 ${(author + ai).toLocaleString('zh-CN')} / 3,000 字`)
    const dialog = await openPopover(page)
    const rows = dialog.getByRole('listitem')
    assert.equal(await rows.count(), 14)
    const todayRow = (await rows.last().innerText()).trim()
    assert.match(todayRow, new RegExp(`${author + ai}$`, 'u'), '浮层今天一行 = 手写 + AI = 顶栏今日字数')
    assert.equal(await dialog.getByRole('spinbutton', { name: '每日目标' }).inputValue(), '3000')
    return { topbar: shown, todayRow, author, ai }
  } },
  'e04-goal-enter': { model: false, setup: seed({ goal: 3000, write: true }), run: async ({ page, invoke }) => {
    const total = (countUnits(AUTHOR_ADDED) + countUnits(AI_DRAFT)).toLocaleString('zh-CN')
    await topbar(page)
    const input = (await openPopover(page)).getByRole('spinbutton', { name: '每日目标' })
    await input.fill('500')
    await page.keyboard.press('Escape')
    assert.equal((await invoke(page, 'config:get')).dailyWordGoal, 3000, '输到一半按 Esc 关掉不保存')
    assert.equal(await topbar(page), `今日 ${total} / 3,000 字`)
    await (await openPopover(page)).getByRole('spinbutton', { name: '每日目标' }).fill('2000')
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: `今日 ${total} / 2,000 字` }).waitFor({ state: 'visible', timeout: 5_000 })
    assert.equal((await invoke(page, 'config:get')).dailyWordGoal, 2000, '按 Enter 存下目标')
    return { topbar: await topbar(page), savedGoal: 2000 }
  } },
}
