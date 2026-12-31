import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { chooseProjectDirectoryGrant } from '../project-directory-grant.mjs'
import * as blueprint from './pages/blueprint.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import * as stage from './pages/stage.mjs'
import { FAKE_MODEL } from './fake-model.mjs'
import { trackOpenedSession } from './opened-session.mjs'
import {
  BLUEPRINT_BATCH,
  EMPTY_BOOK,
  confirmAndWait,
  inferenceReply,
  manuscript,
  openAuthorImport,
  readBook,
} from './import-infer-scenarios.mjs'

const MODEL_WAIT = 10 * 60_000
const settle = page => page.waitForTimeout(400)

async function seedEmptyBookForMultiChapterSplit(context) {
  const { app, page, roots, invoke, reload } = context
  const created = await invoke(page, 'project:create', {
    parentGrantId: (await chooseProjectDirectoryGrant(app, page, roots.projects)).grantId,
    name: EMPTY_BOOK,
    genre: '',
    targetAudience: '',
    writingLanguage: 'zh-CN',
  }, randomUUID(), null)
  assert.equal(created.success, true, created.error)
  const highOutputModel = {
    ...FAKE_MODEL,
    maxTokens: 16_384,
    capabilities: {
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
      reasoning: false,
      structuredOutput: true,
      usage: true,
    },
  }
  assert.equal((await invoke(page, 'llm:save-model', highOutputModel)).success, true)
  assert.equal((await invoke(page, 'llm:set-default-model', highOutputModel.id)).success, true)
  await trackOpenedSession(app)
  await reload()
  await stage.openFromLibrary(page, EMPTY_BOOK)
}

async function seedEmptyRealBook(context) {
  const { app, page, roots, invoke, reload } = context
  await trackOpenedSession(app)
  const created = await invoke(page, 'project:create', {
    parentGrantId: (await chooseProjectDirectoryGrant(app, page, roots.projects)).grantId,
    name: EMPTY_BOOK,
    genre: '',
    targetAudience: '',
    writingLanguage: 'zh-CN',
  }, randomUUID(), null)
  assert.equal(created.success, true, created.error)
  await context.installRealModels()
  await reload()
  await stage.openFromLibrary(page, EMPTY_BOOK)
}

function richManuscript(roots) {
  const file = path.join(roots.temp, 'i1622-real-manuscript.txt')
  const chapters = [
    [
      '第1章 匿名信',
      '深秋的雨一直下到半夜，前巡捕沈默在阁楼里拆开一封没有落款的信。信纸里夹着半张十年前烧焦的码头出入单，背面用红墨水写着“茶馆后门，子时三刻”。沈默认出那是旧搭档周明失踪前常用的钢笔字迹，决定冒雨去老城区的茶馆探明虚实。',
    ],
    [
      '第2章 茶馆',
      '茶馆掌柜顾三早已打烊，却在后院留了一盏油灯。沈默出示烧焦的出入单，顾三脸色骤变，低声道出当年巡捕房探长周衡曾派人封锁码头账册，并收买证人篡改出船时间。话音未落，巷口传来巡逻哨声，顾三塞给沈默一把旧钥匙，催他立刻去河对岸的档案库。',
    ],
    [
      '第3章 河对岸',
      '渡船在浓雾里靠岸，沈默用旧钥匙打开河对岸废弃警署的地下室，在铁柜底层翻出被藏匿的原始值班簿。值班簿清楚记录了十年前命案当晚周衡亲自调离岗哨的签名。就在沈默把值班簿收入风衣内袋时，地下室铁门忽然被人从外反锁。',
    ],
  ]
  fs.writeFileSync(file, chapters.map(([heading, body]) => `${heading}\n${body}\n`).join('\n'))
  return file
}

export const I1622_SCENARIOS = {
  'i1622-blueprint-length-autosplit': {
    model: true,
    setup: seedEmptyBookForMultiChapterSplit,
    run: async context => {
      const { app, page, roots, fake, shoot } = context
      fake.replyReview(inferenceReply)
      fake.stopAtLength(prompt => {
        const batch = BLUEPRINT_BATCH.exec(prompt)
        return Boolean(batch && batch[1].split('、').length > 1)
      })
      const dialog = await openAuthorImport(
        app,
        page,
        EMPTY_BOOK,
        manuscript(roots, [[1, '匿名信'], [2, '茶馆'], [3, '河对岸']]),
      )
      await confirmAndWait(page, dialog, 3)

      await runSheet.tab(page, '诊断').click()
      await settle(page)
      const diagnosticsText = await runSheet.sheet(page).innerText()
      assert.match(diagnosticsText, /超出单次上限，正在自动拆分为更小批次继续推演/u, diagnosticsText)
      assert.doesNotMatch(diagnosticsText, /GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE/u, diagnosticsText)
      await shoot('i1622-blueprint-length-autosplit-diagnostics')

      await page.keyboard.press('Escape')
      await blueprint.open(page)
      await settle(page)
      await shoot('i1622-blueprint-length-autosplit')

      const { blueprints } = await readBook(context)
      const blueprintChapters = blueprints.map(item => item.chapterNumber)
      const blueprintTitles = blueprints.map(item => item.title)
      assert.deepEqual(blueprintChapters, [1, 2, 3], '自动拆批后 3 章蓝图全部落库')
      assert.deepEqual(blueprintTitles, ['匿名信', '茶馆', '河对岸'], '3 章蓝图标题完整保留')

      const blueprintRequests = fake.chats
        .map(chat => BLUEPRINT_BATCH.exec(chat.messages.at(-1)?.content ?? '')?.[1])
        .filter(Boolean)
      assert.deepEqual(blueprintRequests, ['1、2、3', '1', '2、3', '2', '3'], '多章截断后按二分拆批直至单章完成')

      return {
        blueprintChapters,
        blueprintTitles,
        blueprintRequests,
        splitLogged: true,
        hasPreviousAttemptIncomplete: false,
      }
    },
  },

  'real-i1622-import-blueprints': {
    real: true,
    setup: seedEmptyRealBook,
    run: async context => {
      const { app, page, roots, shoot } = context
      const dialog = await openAuthorImport(app, page, EMPTY_BOOK, richManuscript(roots))
      const option = dialog.getByTestId('author-inference-option')
      for (const label of ['文风', '设定与角色']) {
        const box = option.getByRole('checkbox', { name: label, exact: true })
        if (await box.isChecked()) await option.getByText(label, { exact: true }).click()
      }
      assert.equal(
        await option.getByRole('checkbox', { name: '逐章蓝图', exact: true }).isChecked(),
        true,
        '保留逐章蓝图推演开关开启',
      )
      await dialog.getByRole('button', { name: '导入 3 章', disabled: false }).click()
      await dialog.waitFor({ state: 'hidden' })
      await runSheet.waitUntilOpen(page)
      await runSheet.waitForRunDone(page, MODEL_WAIT)

      await runSheet.tab(page, '诊断').click()
      await settle(page)
      const diagnosticsText = await runSheet.sheet(page).innerText()
      assert.doesNotMatch(diagnosticsText, /GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE/u, diagnosticsText)
      await shoot('real-i1622-import-blueprints-diagnostics')

      await page.keyboard.press('Escape')
      await blueprint.open(page)
      await settle(page)
      await shoot('real-i1622-import-blueprints')

      const { blueprints } = await readBook(context)
      const blueprintChapters = blueprints.map(item => item.chapterNumber)
      const blueprintTitles = blueprints.map(item => item.title)
      assert.deepEqual(blueprintChapters, [1, 2, 3], '在线真实思考模型应完成全部 3 章蓝图落库')
      assert.deepEqual(blueprintTitles, ['匿名信', '茶馆', '河对岸'], '3 章蓝图标题完整保留')

      return {
        blueprintChapters,
        blueprintTitles,
        hasPreviousAttemptIncomplete: false,
      }
    },
  },
}
