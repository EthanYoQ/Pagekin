import assert from 'node:assert/strict'

import * as chapterView from './pages/chapter-view.mjs'
import { seedStageSample } from './scenarios.mjs'
import { idle } from './followup-scenarios.mjs'
import { countUnits } from './stage-sample.mjs'

const ORIGINAL_SENTENCE = '她推开灯室的门，钟绳末端系着一张纸条，上面写着：别在涨潮时敲钟。'
const POLISHED_SENTENCE = '她推开灯室窄门，潮湿的钟绳末端垂着一张泛黄纸签，墨迹写着：涨潮莫鸣钟。'
const KEPT_QUOTE = '雾钟又早响了一刻。林岚放下铅笔，问守塔人：“你昨夜上过灯室吗？”'

const DRAFT_A = [
  KEPT_QUOTE,
  '守塔人低头拨了拨炭炉里的灰，摇头说：“没有。灯室的钥匙一直在你父亲那里，从三十年前沉船那天起就没换过锁。”',
  ORIGINAL_SENTENCE,
  '窗外海雾越压越低，旧港北堤的航标灯接连亮起，林岚把纸条折进地图夹层，决定留到涨潮前再核对一次潮位表。',
].join('\n\n')

const DRAFT_B = DRAFT_A.replace(ORIGINAL_SENTENCE, POLISHED_SENTENCE)

const REVISED_B = DRAFT_B.replace(
  KEPT_QUOTE,
  '雾钟早响了一刻。林岚搁下铅笔，抬眼直视守塔人：“昨夜你上过灯室吗？”',
)

const REVIEW_REPLY = JSON.stringify({
  summary: '节奏略松，且灯室纸条一句可核对。',
  items: [
    { category: '细节核对', severity: 'error', description: '纸条字句略显直白，可收束。', quote: ORIGINAL_SENTENCE },
    { category: '节奏', severity: 'warning', description: '开篇问句节奏偏缓，可更紧凑。', quote: KEPT_QUOTE },
  ],
  goalReviews: [],
})

const seed = context => seedStageSample(context, {
  landOnChapter3: false,
  beforeReload: async ({ page, invoke, path, session }) => {
    const draft = await invoke(page, 'db:draft-create', {
      chapterNumber: 3,
      version: 2,
      source: 'write',
      content: DRAFT_A,
      wordCount: countUnits(DRAFT_A),
    }, path, session)
    assert.equal(draft.success, true, draft.failure?.code)
    const blueprint = await invoke(page, 'db:blueprint-get', 3, path, session)
    assert.equal((await invoke(page, 'db:blueprint-upsert', { ...blueprint, keyEvents: '' }, path, session)).success, true)
  },
})

export const I1462_SCENARIOS = {
  'i1462-post-review-edit': {
    model: true,
    setup: seed,
    run: async ({ page, fake, shoot }) => {
      let seenRefinePrompt = ''
      fake.replyReview(prompt => {
        if (prompt.includes('goalReviews')) return REVIEW_REPLY
        if (prompt.includes('【审后正文已改动约束】')) {
          seenRefinePrompt = prompt
          return REVISED_B
        }
        return null
      })

      await chapterView.open(page, 3)
      await chapterView.review(page)
      await idle(page)

      const sheet = chapterView.reviewSheet(page)
      await sheet.waitFor({ state: 'visible', timeout: 60_000 })

      const editor = chapterView.prose(page)
      await editor.click()
      await page.keyboard.press('ControlOrMeta+a')
      await page.keyboard.insertText(DRAFT_B)

      await sheet.getByText('正文在审稿后有改动', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
      await sheet.getByRole('button', { name: '整章重审', exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
      await sheet.getByText('原文已改动', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
      const dismissToast = page.getByRole('button', { name: '忽略', exact: true })
      if (await dismissToast.isVisible().catch(() => false)) await dismissToast.click()
      const buttonLabel = await chapterView.reviseButton(page).innerText()
      const footerCount = await sheet.locator('.stage-ch-sheet-count').innerText()
      const stats = (await sheet.getByLabel('审稿统计').innerText()).split(/\s+/u)
      assert.equal(buttonLabel.trim(), '按 1 项意见修稿')
      assert.equal(footerCount.trim(), '1 / 2')
      assert.deepEqual(stats, ['严重', '1', '建议', '1', '待核实', '1'])
      await shoot('i1462-drift')

      await chapterView.reviseButton(page).click()
      const merge = chapterView.merge(page)
      await merge.waitFor({ state: 'visible', timeout: 60_000 })
      await idle(page)

      assert.ok(seenRefinePrompt.includes('开篇问句节奏偏缓，可更紧凑。'), '存活意见应传入 refine-draft')
      assert.ok(!seenRefinePrompt.includes('纸条字句略显直白，可收束。'), '原文已改动意见不应传入 refine-draft')
      const mergeText = await merge.innerText()
      assert.ok(mergeText.includes('雾钟早响了一刻'), '合并视图应展示针对最新正文的改写')
      await shoot('i1462-merge')

      return { buttonLabel: buttonLabel.trim(), footerCount: footerCount.trim(), stats }
    },
  },
}
