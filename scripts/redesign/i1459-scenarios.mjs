import assert from 'node:assert/strict'

import * as chapterView from './pages/chapter-view.mjs'
import { seedStageSample } from './scenarios.mjs'
import { countUnits } from './stage-sample.mjs'

const AUTHOR_TEXT = '海雾从北堤漫过来，林岚独自推开了灯室的木门。'

const seed = context => seedStageSample(context, {
  landOnChapter3: false,
  beforeReload: async ({ page, invoke, path, session }) => {
    for (const draft of await invoke(page, 'db:draft-list', 3, path, session)) {
      assert.equal((await invoke(page, 'db:draft-delete', draft.id, path, session)).success, true)
    }
  },
})

export const I1459_SCENARIOS = {
  'i1459-author-start': {
    model: true,
    setup: seed,
    run: async ({ page, fake, shoot }) => {
      await chapterView.open(page, 3)

      const writeButton = chapterView.view(page).getByRole('button', { name: '写作此章', exact: true })
      const handButton = chapterView.view(page).getByRole('button', { name: '自己起笔', exact: true })
      await writeButton.waitFor({ state: 'visible', timeout: 15_000 })
      await handButton.waitFor({ state: 'visible', timeout: 15_000 })
      const blankNote = await chapterView.view(page).locator('.stage-ch-blank').innerText()
      assert.ok(blankNote.includes('写作此章') && blankNote.includes('自己起笔'), `空白提示应同时提及两种方式：${blankNote}`)
      await shoot('i1459-plan')

      const requestsBefore = fake.requests.length
      await handButton.click()

      const reviewButton = chapterView.view(page).getByRole('button', { name: 'AI 审稿', exact: true })
      await reviewButton.waitFor({ state: 'visible', timeout: 15_000 })
      assert.equal(await reviewButton.isDisabled(), true, '空正文时 AI 审稿按钮应禁用')
      await chapterView.hint(page).filter({ hasText: '写下正文后可审稿' }).waitFor({ state: 'visible', timeout: 10_000 })
      const versionBefore = (await chapterView.versionButton(page).innerText()).trim()
      assert.ok(versionBefore.includes('v1') && versionBefore.includes('0'), `新建空稿版本应为 v1 · 0 字：${versionBefore}`)
      assert.equal(fake.requests.length, requestsBefore, '自己起笔不应调用模型')
      await shoot('i1459-blank-view')

      await chapterView.view(page).getByRole('button', { name: '更多操作' }).click()
      const blankRefineItem = page.getByRole('menuitem', { name: '直接修稿…', exact: true })
      const blankFinalizeItem = page.getByRole('menuitem', { name: '定稿…', exact: true })
      await blankRefineItem.waitFor({ state: 'visible', timeout: 10_000 })
      assert.equal(await blankRefineItem.isDisabled(), true, '空正文时直接修稿菜单项应禁用')
      assert.equal(await blankFinalizeItem.isDisabled(), true, '空正文时定稿菜单项应禁用')
      await page.keyboard.press('Escape')
      assert.equal(await page.getByRole('dialog').count(), 0, '空正文不应弹出任何弹窗')

      const editor = chapterView.prose(page)
      await editor.click()
      await page.keyboard.insertText(AUTHOR_TEXT)
      await page.keyboard.press('ControlOrMeta+s')
      const expectedUnits = countUnits(AUTHOR_TEXT)
      await page.waitForFunction(
        expected => document.querySelector('.stage-ch-version')?.textContent?.includes(expected),
        `${expectedUnits} 字`,
        { timeout: 15_000 },
      )
      assert.equal(await reviewButton.isDisabled(), false, '写下正文并保存后 AI 审稿按钮应启用')
      await chapterView.view(page).getByRole('button', { name: '更多操作' }).click()
      assert.equal(await page.getByRole('menuitem', { name: '直接修稿…', exact: true }).isDisabled(), false, '写下正文后直接修稿菜单项应启用')
      assert.equal(await page.getByRole('menuitem', { name: '定稿…', exact: true }).isDisabled(), false, '写下正文后定稿菜单项应启用')
      await page.keyboard.press('Escape')
      const versionAfter = (await chapterView.versionButton(page).innerText()).trim()
      assert.equal(fake.requests.length, requestsBefore, '手写与保存不应调用模型')

      return { versionBefore, versionAfter, expectedUnits, modelRequests: fake.requests.length - requestsBefore }
    },
  },
}
