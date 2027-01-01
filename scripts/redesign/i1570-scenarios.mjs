import assert from 'node:assert/strict'
import path from 'node:path'

import * as architecture from './pages/architecture.mjs'
import * as blueprint from './pages/blueprint.mjs'
import * as stage from './pages/stage.mjs'
import { trackOpenedSession, uiSession } from './opened-session.mjs'
import { seedStageSample } from './scenarios.mjs'
import { STAGE_SAMPLE } from './stage-sample.mjs'

const makeBp = (chapterNumber, title, role, purpose, keyEvents, characters, povCharacter, extra = {}) => ({
  chapterNumber, title, role, purpose, keyEvents, characters, povCharacter,
  suspenseHook: '', userGuidance: '', startState: '', endState: '', mustAvoid: '', notes: '', notesUpdatedAt: '', ...extra,
})

const SEEDED_BLUEPRINTS = [
  makeBp(1, '旧港海图', '开端', '让林岚与守塔人在灯塔下核对海图', '林岚在灯塔下见到守塔人，借来三十年前的旧海图。', ['林岚', '守塔人'], '林岚',
    { suspenseHook: '海图背面画着北堤暗礁。', userGuidance: '重点写林岚的试探。', startState: '林岚刚抵达旧港。', endState: '林岚拿到旧海图离开灯塔。' }),
  makeBp(2, '北堤暗礁', '发展', '验证潮位与暗礁记录', '林岚对照旧海图查到北堤暗礁的异常退潮时间。', ['林岚', '守塔人'], '林岚', { suspenseHook: '退潮后露出沉船编号。' }),
  makeBp(3, '雾钟提前', '转折', '赶回灯室核对值班簿', '林岚在雾钟敲响前赶回灯室，与守塔人正面交锋。', ['林岚', '守塔人'], '守塔人'),
  makeBp(4, '守灯人的旧账', '发展', '交代守塔人独守灯室的原因', '守塔人独自整理值班簿，封存三十年前的失踪记录。', ['守塔人'], '守塔人'),
]

async function readSqliteRenameProof(context) {
  const { DatabaseSync } = await import('node:sqlite')
  const { projectPath } = await uiSession(context.app)
  const db = new DatabaseSync(path.join(projectPath, '.ai-novel', 'project.db'), { readOnly: true })
  try {
    const blueprints = db.prepare('SELECT chapter_number AS chapterNumber, characters, pov_character AS povCharacter, key_events AS keyEvents FROM blueprints ORDER BY chapter_number ASC')
      .all().map(row => ({ chapterNumber: row.chapterNumber, characters: JSON.parse(row.characters), povCharacter: row.povCharacter, keyEvents: row.keyEvents }))
    const finalized = db.prepare("SELECT d.chapter_number AS chapterNumber, c.body FROM drafts d JOIN contents c ON c.id = d.content_id WHERE d.status = 'finalized' ORDER BY d.chapter_number ASC").all()
    return { blueprints, finalized }
  } finally {
    db.close()
  }
}

export const I1570_SCENARIOS = {
  'i1570-character-rename-blueprint-sync': {
    model: false,
    setup: context => seedStageSample(context, {
      landOnChapter3: false,
      beforeReload: async ({ page, invoke, path: projectPath, session }) => {
        await trackOpenedSession(context.app)
        for (const item of SEEDED_BLUEPRINTS) {
          assert.equal((await invoke(page, 'db:blueprint-upsert', item, projectPath, session)).success, true)
        }
      },
    }),
    run: async context => {
      const { page, shoot } = context
      await blueprint.open(page)
      await blueprint.card(page).waitFor({ state: 'visible', timeout: 20_000 })
      assert.match(await blueprint.card(page).locator('.stage-bp-people').innerText(), /林岚/u)

      await architecture.open(page)
      await architecture.openCast(page)
      await architecture.castRow(page, '林岚').click()
      await architecture.profileName(page).filter({ hasText: '林岚' }).waitFor({ state: 'visible' })
      await page.locator('.cast-profile-body .cast-field').filter({ has: page.locator('label', { hasText: /^姓名$/u }) }).locator('input').fill('林晚')
      await page.locator('.cast-profile-actions').getByRole('button', { name: '保存角色', exact: true }).click()

      const notice = page.locator('.cast-profile-body .pi-notice')
      await notice.waitFor({ state: 'visible', timeout: 20_000 })
      const noticeTitle = (await notice.locator('.pi-notice-title').innerText()).trim()
      const noticeText = (await notice.locator('.pi-notice-text').innerText()).trim()
      const noticeTone = await notice.getAttribute('data-tone')
      assert.equal(noticeTitle, '已同步 3 章蓝图的出场与视角人物')
      assert.equal(noticeTone, 'info')
      for (const pattern of [/「林岚」→「林晚」/u, /第 1–3 章/u, /出场人物/u, /视角人物/u, /不会自动替换/u, /蓝图剧情描述/u, /已定稿正文/u]) {
        assert.match(noticeText, pattern)
      }
      const noticeStyles = await notice.evaluate(el => {
        const s = getComputedStyle(el)
        return { backgroundColor: s.backgroundColor, borderTopWidth: s.borderTopWidth, borderBottomWidth: s.borderBottomWidth }
      })
      assert.deepEqual(noticeStyles, { backgroundColor: 'rgba(0, 0, 0, 0)', borderTopWidth: '0px', borderBottomWidth: '0px' })
      assert.deepEqual(await stage.primaryButtons(page), ['保存角色'])
      await page.waitForTimeout(200)
      await shoot('i1570-cast-notice-1440')

      await page.setViewportSize({ width: 1280, height: 900 })
      await page.waitForTimeout(200)
      const overflow1280 = await page.locator('.cast-profile').evaluate(node => node.scrollWidth - node.clientWidth)
      assert.ok(overflow1280 <= 1, `1280px 宽下角色档案区不应横向溢出，实际溢出 ${overflow1280}px`)
      await shoot('i1570-cast-notice-1280')

      await page.setViewportSize({ width: 1440, height: 900 })
      await page.waitForTimeout(150)
      await notice.getByRole('button', { name: '前往蓝图', exact: true }).click()
      await blueprint.card(page).waitFor({ state: 'visible', timeout: 20_000 })

      const postCharacters = await blueprint.card(page).locator('.stage-bp-people').innerText()
      assert.match(postCharacters, /林晚/u)
      assert.doesNotMatch(postCharacters, /林岚/u)
      const bridgeDetails = blueprint.card(page).locator('details.stage-bp-bridge')
      if (!(await bridgeDetails.evaluate(node => node.open))) await bridgeDetails.locator('summary').click()
      const povSelect = blueprint.card(page).locator('.stage-bp-pov')
      const povValue = await povSelect.inputValue()
      assert.equal(povValue, '林晚')
      assert.match(await blueprint.card(page).getByRole('textbox', { name: '冲突与转折' }).inputValue(), /林岚/u)
      await page.waitForTimeout(200)
      await shoot('i1570-blueprint-synced-1440')

      await povSelect.scrollIntoViewIfNeeded()
      await page.waitForTimeout(150)
      await shoot('i1570-blueprint-pov-1440')

      const dbProof = await readSqliteRenameProof(context)
      assert.deepEqual(
        dbProof.blueprints.slice(0, 4).map(({ chapterNumber, characters, povCharacter }) => ({ chapterNumber, characters, povCharacter })),
        [
          { chapterNumber: 1, characters: ['林晚', '守塔人'], povCharacter: '林晚' },
          { chapterNumber: 2, characters: ['林晚', '守塔人'], povCharacter: '林晚' },
          { chapterNumber: 3, characters: ['林晚', '守塔人'], povCharacter: '守塔人' },
          { chapterNumber: 4, characters: ['守塔人'], povCharacter: '守塔人' },
        ],
      )
      assert.equal(dbProof.blueprints[0].keyEvents, SEEDED_BLUEPRINTS[0].keyEvents)
      const remaining = dbProof.blueprints.slice(4)
      assert.deepEqual(remaining.map(item => item.chapterNumber), [5, 6, 7, 8, 9, 10, 11, 12], '未触及的第 5–12 章蓝图记录应完整保留')
      assert.ok(remaining.every(bp => bp.characters.length === 0 && bp.povCharacter === ''))
      const expectedFinalized = Object.entries(STAGE_SAMPLE.finalized)
        .map(([chapterNumber, body]) => ({ chapterNumber: Number(chapterNumber), body }))
        .sort((a, b) => a.chapterNumber - b.chapterNumber)
      assert.deepEqual(
        dbProof.finalized.map(({ chapterNumber, body }) => ({ chapterNumber: Number(chapterNumber), body })),
        expectedFinalized,
      )
      return {
        noticeTitle, noticeTone, noticeStyles, overflow1280, povValue,
        syncedChapters: dbProof.blueprints.filter(bp => bp.characters.includes('林晚')).map(bp => bp.chapterNumber),
        finalizedPreservedOldName: dbProof.finalized.filter(row => row.body.includes('林岚')).map(row => row.chapterNumber),
        keyEventsPreserved: dbProof.blueprints[0].keyEvents === SEEDED_BLUEPRINTS[0].keyEvents,
      }
    },
  },
}
