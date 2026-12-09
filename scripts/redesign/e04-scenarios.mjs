import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import * as stage from './pages/stage.mjs'
import { seedStageSample, untilGateHolds } from './scenarios.mjs'
import { countUnits, STAGE_SAMPLE } from './stage-sample.mjs'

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

async function topbar(page, expected) {
  const shown = page.getByRole('button', { name: expected, exact: true })
  try {
    await shown.waitFor({ state: 'visible', timeout: 15_000 })
  } catch {
    assert.fail(`顶栏应为「${expected}」，15 秒后仍是「${await goalButton(page).getAttribute('aria-label')}」`)
  }
  const visible = (await shown.innerText()).trim()
  assert.equal(visible, expected, '正常宽度下顶栏显示的文字与读屏名称一致')
  return visible
}

async function clickOutside(page) {
  const { width, height } = page.viewportSize()
  await page.mouse.click(width / 2, height - 40)
}

async function searchWidth(page) {
  return (await page.locator('.stage-search').boundingBox()).width
}

async function openPopover(page) {
  await goalButton(page).click()
  const dialog = page.getByRole('dialog', { name: '每日写作' })
  await dialog.waitFor({ state: 'visible', timeout: 5_000 })
  return dialog
}

export const E04_SCENARIOS = {
  'e04-goal-empty': { model: false, setup: seed({ write: false }), run: async ({ page }) => {
    const shown = await topbar(page, '今日 0 字')
    const dialog = await openPopover(page)
    const text = await dialog.innerText()
    assert.match(text, /今天还没开始写。保存正文后，这里会按天记下字数。/u)
    assert.equal(await dialog.getByRole('listitem').count(), 0, '空状态不列 14 天')
    return { topbar: shown }
  } },
  'e04-goal-unset': { model: false, setup: seed({ write: true }), run: async ({ page }) => {
    const expected = countUnits(AUTHOR_ADDED) + countUnits(AI_DRAFT)
    const shown = await topbar(page, `今日 ${expected.toLocaleString('zh-CN')} 字`)
    return { topbar: shown, author: countUnits(AUTHOR_ADDED), ai: countUnits(AI_DRAFT) }
  } },
  'e04-goal-set': { model: false, setup: seed({ goal: 3000, write: true }), run: async ({ page }) => {
    const author = countUnits(AUTHOR_ADDED), ai = countUnits(AI_DRAFT)
    const shown = await topbar(page, `今日 ${(author + ai).toLocaleString('zh-CN')} / 3,000 字`)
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
    await topbar(page, `今日 ${total} / 3,000 字`)
    const input = (await openPopover(page)).getByRole('spinbutton', { name: '每日目标' })
    await input.fill('500')
    await page.keyboard.press('Escape')
    assert.equal((await invoke(page, 'config:get')).dailyWordGoal, 3000, '输到一半按 Esc 关掉不保存')
    await topbar(page, `今日 ${total} / 3,000 字`)
    await (await openPopover(page)).getByRole('spinbutton', { name: '每日目标' }).fill('2000')
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: `今日 ${total} / 2,000 字` }).waitFor({ state: 'visible', timeout: 5_000 })
    assert.equal((await invoke(page, 'config:get')).dailyWordGoal, 2000, '按 Enter 存下目标')
    return { topbar: await topbar(page, `今日 ${total} / 2,000 字`), savedGoal: 2000 }
  } },
  'e04-goal-outside-click': { model: false, setup: seed({ goal: 3000, write: true }), run: async context => {
    const { page, invoke, shoot } = context
    const total = (countUnits(AUTHOR_ADDED) + countUnits(AI_DRAFT)).toLocaleString('zh-CN')
    await topbar(page, `今日 ${total} / 3,000 字`)
    const dialog = await openPopover(page)
    await dialog.getByRole('spinbutton', { name: '每日目标' }).fill('2000')
    await shoot('e04-followup-popover')
    await clickOutside(page)
    await dialog.waitFor({ state: 'detached', timeout: 5_000 })
    await topbar(page, `今日 ${total} / 2,000 字`)
    assert.equal((await invoke(page, 'config:get')).dailyWordGoal, 2000, '点浮层外关掉也存下目标')
    assert.equal(await (await openPopover(page)).getByRole('spinbutton', { name: '每日目标' }).inputValue(), '2000', '再打开显示新目标')
    await page.keyboard.press('Escape')
    await context.restart()
    await stage.openAfterRestart(context.page, STAGE_SAMPLE.name)
    await topbar(context.page, `今日 ${total} / 2,000 字`)
    assert.equal(await (await openPopover(context.page)).getByRole('spinbutton', { name: '每日目标' }).inputValue(), '2000', '重启后仍是新目标')
    return { savedGoal: 2000, afterRestart: `今日 ${total} / 2,000 字` }
  } },
  'e04-narrow-running': { model: true, setup: seed({ goal: 200000, write: true }), run: async ({ page, invoke, reload, fake, shoot }) => {
    assert.equal((await invoke(page, 'config:set', { locale: 'en-US' })).success, true)
    await reload()
    await stage.openFromLibraryEn(page, STAGE_SAMPLE.name)
    const goal = page.getByRole('button', { name: /^Today [\d,]+ \/ 200,000 / })
    await goal.waitFor({ state: 'visible', timeout: 15_000 })
    const label = await goal.getAttribute('aria-label')
    const wide = await searchWidth(page)
    await page.getByRole('navigation', { name: 'Writing flow' }).getByRole('button', { name: /^Blueprint/ }).click()
    fake.gate.hold()
    await page.getByRole('button', { name: /^Write chapter \d+$/ }).click()
    await untilGateHolds(fake.gate, 60_000)
    const capsule = page.locator('.stage-capsule:not([data-tone="ok"])')
    await capsule.waitFor({ state: 'visible', timeout: 30_000 })
    await page.setViewportSize({ width: 1024, height: 768 })
    await page.getByRole('button', { name: label, exact: true }).waitFor({ state: 'visible' })
    const narrow = await searchWidth(page)
    const shownText = (await goal.innerText()).trim()
    const closeRight = (await page.getByRole('button', { name: 'Close', exact: true }).boundingBox()).x + 46
    const capsuleText = (await capsule.innerText()).trim()
    await shoot('e04-followup-topbar-1024-running')
    fake.gate.release()
    assert.ok(narrow >= 340 / 2, `1024 宽时搜索框 ${narrow}px，不到设计宽度 340px 的一半`)
    assert.equal(shownText, label.replace(/^Today /u, '').replace(/ \S+$/u, ''), '窄窗口目标按钮只显示数字')
    assert.ok(closeRight <= 1024, '关闭按钮仍在窗口内')
    return { label, wideSearch: wide, narrowSearch: narrow, shownText, capsuleText }
  } },
}
