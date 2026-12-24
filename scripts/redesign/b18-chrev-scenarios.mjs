import assert from 'node:assert/strict'

import * as chapterView from './pages/chapter-view.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import * as stage from './pages/stage.mjs'
import { contrastFailures, firstLine, seedStageSample } from './scenarios.mjs'
import { STAGE_SAMPLE } from './stage-sample.mjs'

const MERGE_CONTRAST = [
  ['.stage-ch-hunk-col', 4.5],
  ['.stage-ch-hunk-col:not([data-chosen="true"])', 4.5],
  ['.stage-ch-same', 4.5],
  ['.stage-ch-same-body', 4.5],
  ['.stage-ch-merge-legend', 3],
  ['.stage-ch-merge-note', 3],
]

async function openChapterFromAnyStage(page, chapterNumber) {
  if (!await stage.chapterList(page).isVisible()) {
    await stage.stageButton(page, '正文').click()
    await stage.chapterList(page).waitFor({ state: 'visible' })
  }
  await chapterView.open(page, chapterNumber)
}

async function waitRunFinished(page) {
  if (await runSheet.sheet(page).isVisible()) {
    await runSheet.waitForRunDone(page)
    return
  }
  const running = '.stage-capsule:not([data-tone="ok"], [data-kind="gap"])'
  await stage.root(page).locator(running).waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {})
  await stage.root(page).locator(running).waitFor({ state: 'detached', timeout: 90_000 })
}

export const B18_CHREV_SCENARIOS = {
  'b18-chrev': {
    model: true,
    setup: context => seedStageSample(context, { landOnChapter3: true }),
    run: async ({ page, fake, shoot }) => {
      fake.replyRevision(() => JSON.stringify({
        edits: [{
          p: 2,
          op: 'replace',
          for: [1, 2],
          text: '守塔人咳了两声，说雾钟是三十年前装上的，从那以后只坏过一次。那一次北堤外沉了一条船，潮位比钟声晚了一刻，船名至今没人能在档案里找到。',
        }],
      }))

      const sheet = chapterView.reviewSheet(page)
      await sheet.waitFor({ state: 'visible' })
      await chapterView.view(page).getByRole('button', { name: '整章重审', exact: true }).click()
      await waitRunFinished(page)
      await sheet.waitFor({ state: 'visible' })
      const customNote = '守塔人的咳嗽声要提前到第二段呼应潮位。'
      const guidance = '保持本章冷峻克制的叙事节奏。'
      await sheet.getByRole('button', { name: '添加我的意见' }).click()
      await sheet.getByRole('textbox', { name: '审稿问题' }).fill(customNote)
      await sheet.locator('.stage-ch-guidance > summary').click()
      await sheet.getByRole('textbox', { name: '总体修稿指导' }).fill(guidance)
      const totalActionable = await sheet.getByRole('checkbox').count()
      assert.equal(await chapterView.reviseButton(page).innerText(), '按 2 项意见修稿')
      assert.equal(await sheet.locator('.stage-ch-sheet-count').innerText(), `2 / ${totalActionable}`)

      await stage.stageButton(page, '设定').click()
      await stage.setupOutline(page).waitFor({ state: 'visible' })
      await openChapterFromAnyStage(page, 3)
      await sheet.waitFor({ state: 'visible' })
      assert.equal(await chapterView.reviseButton(page).innerText(), '按 2 项意见修稿')
      assert.equal(await sheet.locator('.stage-ch-sheet-count').innerText(), `2 / ${totalActionable}`)
      assert.equal(await sheet.getByRole('textbox', { name: '审稿问题' }).inputValue(), customNote)
      assert.equal(await sheet.getByRole('textbox', { name: '总体修稿指导' }).inputValue(), guidance)
      await shoot('b18-chrev-review-preserved')

      await openChapterFromAnyStage(page, 4)
      const prose4 = chapterView.prose(page)
      const first4 = firstLine(STAGE_SAMPLE.drafts[4].text)
      await prose4.getByText(first4).first().waitFor({ state: 'visible' })
      await prose4.getByText(first4).first().click({ clickCount: 3 })
      const toolbar = page.getByRole('toolbar', { name: '选中文字的操作' })
      await toolbar.waitFor({ state: 'visible' })
      await toolbar.getByRole('button', { name: '添加批注', exact: true }).click()
      await toolbar.getByRole('textbox', { name: '批注意见' }).fill('放慢雾气漫上窗玻璃的细节描写')
      await toolbar.getByRole('button', { name: '添加批注', exact: true }).click()
      const dock = page.getByRole('region', { name: '本章批注' })
      await dock.waitFor({ state: 'visible' })

      await stage.stageButton(page, '设定').click()
      await stage.setupOutline(page).waitFor({ state: 'visible' })
      await openChapterFromAnyStage(page, 4)
      await dock.waitFor({ state: 'visible' })
      assert.equal(await dock.getByText('本章批注 · 1').count(), 1)
      assert.equal(await dock.getByText('放慢雾气漫上窗玻璃的细节描写').count(), 1)
      assert.equal(await dock.getByText('切页仍保留，关闭作品后清除').count(), 1)
      assert.equal(await prose4.locator('.cm-editor-annotation').count(), 1)
      await shoot('b18-chrev-annotation-preserved')

      await openChapterFromAnyStage(page, 3)
      await sheet.waitFor({ state: 'visible' })
      assert.equal(await chapterView.reviseButton(page).innerText(), '按 2 项意见修稿')
      await chapterView.reviseButton(page).click()
      const merge = chapterView.merge(page)
      await merge.waitFor({ state: 'visible', timeout: 60_000 })

      await merge.getByRole('button', { name: '展开全部未改动段落', exact: true }).click()
      assert.equal(await merge.locator('.stage-ch-same-body').count(), 5)
      await merge.getByRole('button', { name: '收起未改动段落', exact: true }).click()
      assert.equal(await merge.locator('.stage-ch-same-body').count(), 0)

      await merge.getByRole('button', { name: '第 1 段未改动', exact: true }).click()
      assert.equal(await merge.getByRole('button', { name: '第 1 段未改动', exact: true }).getAttribute('aria-expanded'), 'true')
      assert.equal(await merge.getByRole('button', { name: '第 3 段未改动', exact: true }).getAttribute('aria-expanded'), 'false')
      assert.equal(await merge.locator('.stage-ch-same-body').count(), 1)
      await merge.getByRole('group', { name: '第 2 段用哪一版' }).getByRole('button', { name: '用修稿', exact: true }).click()
      await merge.getByText('1 处改动：已选 1 处用修稿，0 处手动编辑').waitFor({ state: 'visible' })
      await page.evaluate(() => {
        const scroller = document.querySelector('.stage-ch-scroll')
        if (scroller) scroller.scrollTop = 0
      })
      assert.deepEqual(await contrastFailures(page, MERGE_CONTRAST), [], '合并视图展开未改动段落对比度不足')

      return {
        reviewIncluded: `2 / ${totalActionable}`,
        annotationsPreserved: 1,
        totalUnchangedParagraphs: 5,
        expandedInShot: [1],
        hunks: 1,
        revisedChosen: 1,
      }
    },
  },
}
