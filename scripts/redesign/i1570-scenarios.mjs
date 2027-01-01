import assert from 'node:assert/strict'
import path from 'node:path'

import * as architecture from './pages/architecture.mjs'
import * as blueprint from './pages/blueprint.mjs'
import * as stage from './pages/stage.mjs'
import { trackOpenedSession, uiSession } from './opened-session.mjs'
import { seedStageSample } from './scenarios.mjs'

const SEEDED_BLUEPRINTS = [
  {
    chapterNumber: 1,
    title: '旧港海图',
    role: 'opening',
    purpose: '让林岚与守塔人在灯塔下核对海图',
    keyEvents: '林岚在灯塔下见到守塔人，借来三十年前的旧海图。',
    characters: ['林岚', '守塔人'],
    suspenseHook: '海图背面画着北堤暗礁。',
    userGuidance: '重点写林岚的试探。',
    startState: '林岚刚抵达旧港。',
    endState: '林岚拿到旧海图离开灯塔。',
    mustAvoid: '不要提前揭露守塔人真实身份。',
    povCharacter: '林岚',
    notes: '',
    notesUpdatedAt: '',
  },
  {
    chapterNumber: 2,
    title: '北堤暗礁',
    role: 'rising',
    purpose: '验证潮位与暗礁记录',
    keyEvents: '林岚对照旧海图查到北堤暗礁的异常退潮时间。',
    characters: ['林岚', '守塔人'],
    suspenseHook: '退潮后露出沉船编号。',
    userGuidance: '',
    startState: '',
    endState: '',
    mustAvoid: '',
    povCharacter: '林岚',
    notes: '',
    notesUpdatedAt: '',
  },
  {
    chapterNumber: 3,
    title: '雾钟提前',
    role: 'turning',
    purpose: '赶回灯室核对值班簿',
    keyEvents: '林岚在雾钟敲响前赶回灯室，与守塔人正面交锋。',
    characters: ['林岚', '守塔人'],
    suspenseHook: '值班簿缺了最关键的一页。',
    userGuidance: '',
    startState: '',
    endState: '',
    mustAvoid: '',
    povCharacter: '守塔人',
    notes: '',
    notesUpdatedAt: '',
  },
  {
    chapterNumber: 4,
    title: '守灯人的旧账',
    role: 'development',
    purpose: '交代守塔人独守灯室的原因',
    keyEvents: '守塔人独自整理值班簿，封存三十年前的失踪记录。',
    characters: ['守塔人'],
    suspenseHook: '',
    userGuidance: '',
    startState: '',
    endState: '',
    mustAvoid: '',
    povCharacter: '守塔人',
    notes: '',
    notesUpdatedAt: '',
  },
]

async function readSqliteRenameProof(context) {
  const { DatabaseSync } = await import('node:sqlite')
  const { projectPath } = await uiSession(context.app)
  const db = new DatabaseSync(path.join(projectPath, '.ai-novel', 'project.db'), { readOnly: true })
  try {
    const blueprints = db.prepare(`
      SELECT chapter_number AS chapterNumber, characters, pov_character AS povCharacter, key_events AS keyEvents
      FROM blueprints
      ORDER BY chapter_number ASC
    `).all().map(row => ({
      chapterNumber: row.chapterNumber,
      characters: JSON.parse(row.characters),
      povCharacter: row.povCharacter,
      keyEvents: row.keyEvents,
    }))
    const finalized = db.prepare(`
      SELECT d.chapter_number AS chapterNumber, c.body
      FROM drafts d
      JOIN contents c ON c.id = d.content_id
      WHERE d.status = 'finalized'
      ORDER BY d.chapter_number ASC
    `).all()
    const characters = db.prepare(`
      SELECT character_id AS id, name
      FROM characters
      WHERE retired = 0
      ORDER BY name ASC
    `).all()
    return { blueprints, finalized, characters }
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
        trackOpenedSession(context.app)
        for (const item of SEEDED_BLUEPRINTS) {
          const saved = await invoke(page, 'db:blueprint-upsert', item, projectPath, session)
          assert.equal(saved.success, true, saved.failure?.code)
        }
      },
    }),
    run: async context => {
      const { page, shoot } = context

      await blueprint.open(page)
      await blueprint.card(page).waitFor({ state: 'visible', timeout: 20_000 })
      const preCharacters = await blueprint.card(page).locator('.stage-bp-people').innerText()
      assert.match(preCharacters, /林岚/u, '改名前第 1 章蓝图出场人物应包含林岚')

      await architecture.open(page)
      await architecture.openCast(page)
      await architecture.castRow(page, '林岚').click()
      await architecture.profileName(page).filter({ hasText: '林岚' }).waitFor({ state: 'visible' })

      const nameInput = page.locator('.cast-profile-body .cast-field')
        .filter({ has: page.locator('label', { hasText: /^姓名$/u }) })
        .locator('input')
      await nameInput.fill('林晚')

      const saveButton = page.locator('.cast-profile-actions').getByRole('button', { name: '保存角色', exact: true })
      await saveButton.click()

      const notice = page.locator('.cast-profile-body .pi-notice')
      await notice.waitFor({ state: 'visible', timeout: 20_000 })
      const noticeTitle = (await notice.locator('.pi-notice-title').innerText()).trim()
      const noticeText = (await notice.locator('.pi-notice-text').innerText()).trim()
      const noticeTone = await notice.getAttribute('data-tone')

      assert.equal(noticeTitle, '已同步 3 章蓝图的出场与视角人物')
      assert.equal(noticeTone, 'info')
      assert.match(noticeText, /「林岚」→「林晚」/u)
      assert.match(noticeText, /第 1–3 章/u)
      assert.match(noticeText, /出场人物/u)
      assert.match(noticeText, /视角人物/u)
      assert.match(noticeText, /不会自动替换/u)
      assert.match(noticeText, /蓝图剧情描述/u)
      assert.match(noticeText, /已定稿正文/u)

      const noticeStyles = await notice.evaluate(element => {
        const computed = getComputedStyle(element)
        return {
          backgroundColor: computed.backgroundColor,
          borderTopWidth: computed.borderTopWidth,
          borderBottomWidth: computed.borderBottomWidth,
        }
      })
      assert.equal(noticeStyles.backgroundColor, 'rgba(0, 0, 0, 0)')
      assert.equal(noticeStyles.borderTopWidth, '0px')
      assert.equal(noticeStyles.borderBottomWidth, '0px')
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
      assert.match(postCharacters, /林晚/u, '切换蓝图页后第 1 章出场人物应已更新为林晚')
      assert.doesNotMatch(postCharacters, /林岚/u, '切换蓝图页后第 1 章出场人物不应再残留林岚')

      const bridgeDetails = blueprint.card(page).locator('details.stage-bp-bridge')
      if (!(await bridgeDetails.evaluate(node => node.open))) {
        await bridgeDetails.locator('summary').click()
      }
      const povValue = await blueprint.card(page).locator('.stage-bp-pov').inputValue()
      assert.equal(povValue, '林晚', '切换蓝图页后第 1 章视角人物应已更新为林晚')

      const keyEventsValue = await blueprint.card(page).getByRole('textbox', { name: '冲突与转折' }).inputValue()
      assert.match(keyEventsValue, /林岚/u, '蓝图自由文本冲突与转折应保持原样不自动替换')

      await page.waitForTimeout(200)
      await shoot('i1570-blueprint-synced-1440')

      const dbProof = await readSqliteRenameProof(context)
      assert.deepEqual(
        dbProof.blueprints.map(bp => ({ chapterNumber: bp.chapterNumber, characters: bp.characters, povCharacter: bp.povCharacter })),
        [
          { chapterNumber: 1, characters: ['林晚', '守塔人'], povCharacter: '林晚' },
          { chapterNumber: 2, characters: ['林晚', '守塔人'], povCharacter: '林晚' },
          { chapterNumber: 3, characters: ['林晚', '守塔人'], povCharacter: '守塔人' },
          { chapterNumber: 4, characters: ['守塔人'], povCharacter: '守塔人' },
        ],
      )
      assert.equal(dbProof.blueprints[0].keyEvents, SEEDED_BLUEPRINTS[0].keyEvents)
      assert.ok(dbProof.finalized.length >= 2, '应保留预置的已定稿正文')
      assert.ok(dbProof.finalized.some(row => row.body.includes('林岚') && !row.body.includes('林晚')), '已定稿正文应保持原样不自动替换')

      return {
        noticeTitle,
        noticeTone,
        noticeStyles,
        overflow1280,
        povValue,
        syncedChapters: dbProof.blueprints.filter(bp => bp.characters.includes('林晚')).map(bp => bp.chapterNumber),
        finalizedPreservedOldName: dbProof.finalized.filter(row => row.body.includes('林岚')).map(row => row.chapterNumber),
        keyEventsPreserved: dbProof.blueprints[0].keyEvents === SEEDED_BLUEPRINTS[0].keyEvents,
      }
    },
  },
}
