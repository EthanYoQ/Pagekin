import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { chooseProjectDirectoryGrant } from '../project-directory-grant.mjs'
import { FAKE_MODEL } from './fake-model.mjs'
import { runsStarted, waitRunDone } from './i686-scenarios.mjs'
import * as blueprint from './pages/blueprint.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import * as stage from './pages/stage.mjs'
import { contrastFailures } from './scenarios.mjs'
import { countUnits, STAGE_SAMPLE } from './stage-sample.mjs'

const BOOK_NAME = '雾港潮汐录'
const TAIL_MARKER_CH2 = '【第一万零二百字尾标：北堤暗门】'
const CH1_MANUAL_EVENTS = '作者手写第一章蓝图：铜钥留在旧港钟楼'
const CH3_MANUAL_EVENTS = '作者手写第三章蓝图：守塔人交出潮汐海图'

const DIALOG_CONTRAST = [
  ['.stage-bp-infer-value', 4.5],
  ['.stage-bp-infer-sub', 4.5],
  ['.stage-bp-infer-label', 4.5],
  ['.stage-bp-infer-title', 4.5],
  ['.stage-bp-infer-meta', 4.5],
  ['.stage-bp-infer-no', 4.5],
]

function buildLongProse(seed, targetChars, tailMarker = '') {
  const repeated = seed.repeat(Math.ceil((targetChars - tailMarker.length) / seed.length))
  return `${repeated.slice(0, targetChars - tailMarker.length)}${tailMarker}`
}

async function seedMissingFinalizedBlueprints({ app, page, roots, invoke, reload }) {
  const grant = await chooseProjectDirectoryGrant(app, page, roots.projects)
  const created = await invoke(
    page,
    'project:create',
    {
      parentGrantId: grant.grantId,
      name: BOOK_NAME,
      genre: '悬疑',
      targetAudience: '成年读者',
      writingLanguage: 'zh-CN',
    },
    randomUUID(),
    null,
  )
  assert.equal(created.success, true, created.error)
  const opened = await invoke(page, 'project:open', created.projectPath, randomUUID(), null)
  assert.equal(opened.success, true, opened.error)
  const session = {
    projectId: created.projectId,
    projectPath: created.projectPath,
    leaseId: opened.project.sessionLease,
  }

  const planningModel = {
    ...FAKE_MODEL,
    name: '规划 16K 模型',
    capabilities: {
      contextWindowTokens: 16_384,
      maxOutputTokens: 4096,
      reasoning: false,
      structuredOutput: true,
      usage: true,
    },
    capabilitySources: {
      contextWindowTokens: 'manual',
      maxOutputTokens: 'manual',
      reasoning: 'manual',
      structuredOutput: 'manual',
      usage: 'manual',
    },
  }
  assert.equal((await invoke(page, 'llm:save-model', planningModel)).success, true)
  assert.equal((await invoke(page, 'llm:set-default-model', planningModel.id)).success, true)

  const roster = await invoke(page, 'db:character-roster-read', created.projectPath, session)
  assert.equal(
    (
      await invoke(
        page,
        'db:character-roster-commit',
        {
          operationId: randomUUID(),
          expectedRevision: roster.revision,
          expectedIdentityRevision: roster.identityRevision,
          schemaVersion: 1,
          intent: 'manual_edit',
          entries: [
            {
              characterId: `draft:${randomUUID()}`,
              name: '林岚',
              role: 'protagonist',
              gender: '',
              age: '',
              appearance: '',
              personality: '',
              background: '旧港潮汐记录的测绘师。',
              abilities: '',
              motivation: '查明失踪海图与沉船旧案。',
              relationships: [],
              arc: '',
              notes: '',
            },
          ],
        },
        created.projectPath,
        session,
      )
    ).success,
    true,
  )

  const core = await invoke(
    page,
    'db:project-core-update',
    {
      ...STAGE_SAMPLE.core,
      totalChapters: 20,
      wordsPerChapter: STAGE_SAMPLE.wordsPerChapter,
    },
    created.projectPath,
    session,
  )
  assert.equal(core.success, true, core.failure?.code)

  for (const [chapterNumber, title, keyEvents] of [
    [1, '旧港钟声', CH1_MANUAL_EVENTS],
    [3, '灯室海图', CH3_MANUAL_EVENTS],
  ]) {
    const saved = await invoke(
      page,
      'db:blueprint-upsert',
      {
        chapterNumber,
        title,
        role: '发展',
        purpose: `作者手写第 ${chapterNumber} 章目的`,
        keyEvents,
        characters: ['林岚'],
      },
      created.projectPath,
      session,
    )
    assert.equal(saved.success, true, saved.failure?.code)
  }

  const ch2Body = buildLongProse('夜潮漫过北堤青石阶，林岚核对三十年前的值夜记录。', 10_200, TAIL_MARKER_CH2)
  const ch4Body = buildLongProse('雾钟在子夜回响，旧港档案室里的航标记录露出一页缺口。', 7_200)
  const ch5Body = buildLongProse('退潮后的礁石下浮出铜牌，沉船编号与海图背面的刻痕吻合。', 7_200)

  const finalized = [
    { chapterNumber: 1, title: '旧港钟声', content: STAGE_SAMPLE.finalized[1] },
    { chapterNumber: 2, title: '北堤夜潮', content: ch2Body },
    { chapterNumber: 3, title: '灯室海图', content: STAGE_SAMPLE.finalized[2] },
    { chapterNumber: 4, title: '雾钟回响', content: ch4Body },
    { chapterNumber: 5, title: '终潮暗记', content: ch5Body },
  ].map(item => ({
    ...item,
    wordCount: countUnits(item.content),
  }))

  const imported = await invoke(
    page,
    'db:draft-import-finalized-batch',
    { operationId: randomUUID(), chapters: finalized },
    created.projectPath,
    session,
  )
  assert.equal(imported.success, true, imported.failure?.code)

  await reload()
  await stage.openFromLibrary(page, BOOK_NAME)
  await blueprint.open(page)
}

export const FINALIZED_BLUEPRINT_INFER_SCENARIOS = {
  'finalized-blueprint-infer': {
    model: true,
    setup: seedMissingFinalizedBlueprints,
    run: async ({ page, fake, shoot }) => {
      fake.replyImport()

      assert.equal(await blueprint.plan(page).locator('.stage-bp-plan-top').innerText(), '2 章')
      await blueprint.pageMenu(page, '为缺蓝图的定稿章反推蓝图…')

      const dialog = blueprint.confirmDialog(page, '为缺蓝图的定稿章反推蓝图')
      await dialog.waitFor({ state: 'visible' })
      await dialog.getByText('将为第 2、4、5 章补写蓝图，已有蓝图不会被覆盖。', { exact: true }).waitFor({ state: 'visible' })
      await dialog.getByText('分 3 次完成，每次自动保存。', { exact: true }).waitFor({ state: 'visible' })
      await dialog.getByText('北堤夜潮', { exact: true }).waitFor({ state: 'visible' })
      await dialog.getByText('雾钟回响', { exact: true }).waitFor({ state: 'visible' })
      await dialog.getByText('终潮暗记', { exact: true }).waitFor({ state: 'visible' })
      assert.deepEqual(
        await contrastFailures(page, DIALOG_CONTRAST),
        [],
        '缺蓝图定稿章反推确认弹窗对比度不足',
      )
      await shoot('finalized-blueprint-infer-dialog')

      const started = await runsStarted(page)
      await dialog.getByRole('button', { name: '补写 3 章蓝图', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      await waitRunDone(page, started)

      if (await runSheet.sheet(page).isVisible()) {
        await runSheet.sheet(page).getByRole('button', { name: '收起运行侧页' }).first().click()
        await runSheet.sheet(page).waitFor({ state: 'hidden' })
      }

      await blueprint.plan(page).getByText('5 章', { exact: true }).waitFor({ state: 'visible' })
      const importChats = fake.chats.filter(chat => chat.kind === 'import-blueprints')
      assert.equal(importChats.length, 3, '实际模型请求批次数与确认弹窗预计分 3 批完全一致')

      const prompt0 = importChats[0].messages.map(m => m.content).join('\n')
      const prompt1 = importChats[1].messages.map(m => m.content).join('\n')
      const prompt2 = importChats[2].messages.map(m => m.content).join('\n')
      assert.ok(prompt0.includes(TAIL_MARKER_CH2), '超过一万字的第 2 章尾标完整进入提示词，未被 6000 字截断')
      assert.ok(prompt0.includes(CH1_MANUAL_EVENTS), '第 2 章反推携带第 1 章已存蓝图上下文')
      assert.ok(prompt1.includes(CH3_MANUAL_EVENTS), '第 4 章反推携带前序第 3 章已存蓝图上下文')
      assert.ok(prompt1.includes('林岚沿着潮汐表继续追查沉船的来历'), '第 4 章反推同时携带刚落库的第 2 章蓝图')
      assert.ok(prompt2.includes('雾钟回响'), '第 5 章反推携带前序第 4 章蓝图')

      await blueprint.planItem(page, 1).click()
      assert.equal(await blueprint.titleInput(page).inputValue(), '旧港钟声')
      assert.equal(
        await blueprint.card(page).getByRole('textbox', { name: '冲突与转折' }).inputValue(),
        CH1_MANUAL_EVENTS,
      )

      await blueprint.planItem(page, 3).click()
      assert.equal(await blueprint.titleInput(page).inputValue(), '灯室海图')
      assert.equal(
        await blueprint.card(page).getByRole('textbox', { name: '冲突与转折' }).inputValue(),
        CH3_MANUAL_EVENTS,
      )

      await blueprint.planItem(page, 2).click()
      assert.equal(await blueprint.titleInput(page).inputValue(), '北堤夜潮')
      assert.equal(
        await blueprint.card(page).getByRole('textbox', { name: '冲突与转折' }).inputValue(),
        '林岚沿着潮汐表继续追查沉船的来历',
      )

      await page.getByRole('button', { name: '更多蓝图操作' }).click()
      assert.equal(
        await page.getByRole('menuitem', { name: '为缺蓝图的定稿章反推蓝图…' }).isDisabled(),
        true,
      )
      await page.keyboard.press('Escape')

      return {
        missingChaptersInDialog: [2, 4, 5],
        estimatedBatches: 3,
        actualModelBatches: importChats.length,
        fullTextTailDelivered: prompt0.includes(TAIL_MARKER_CH2),
        preservedExistingChapters: [1, 3],
        totalBlueprintsAfter: 5,
      }
    },
  },
}
