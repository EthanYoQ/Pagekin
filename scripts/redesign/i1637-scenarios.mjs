import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import * as refs from './pages/refs.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import { trackOpenedSession, uiSession } from './opened-session.mjs'
import { seedStageSample } from './scenarios.mjs'

const EXTRACT_TITLE = '把资料发给模型提取角色卡？'

const seed = context => seedStageSample(context, {
  landOnChapter3: false,
  beforeReload: () => trackOpenedSession(context.app),
})

function writeMaterialFile(context, fileName, content) {
  const dir = path.join(context.roots.temp, 'i1637')
  fs.mkdirSync(dir, { recursive: true })
  const filePath = path.join(dir, fileName)
  fs.writeFileSync(filePath, content, 'utf8')
  return filePath
}

async function importAndStartExtraction(context, fileName, content) {
  const { app, page } = context
  const filePath = writeMaterialFile(context, fileName, content)
  await app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] })
  }, filePath)
  await refs.open(page, 'knowledge')
  await refs.materials(page).getByRole('button', { name: '导入创作资料' }).click()
  const dialog = refs.dialog(page).filter({ has: page.getByRole('heading', { name: EXTRACT_TITLE }) })
  await dialog.waitFor({ state: 'visible', timeout: 30_000 })
  await dialog.getByRole('button', { name: '发送并提取', exact: true }).click()
  await dialog.waitFor({ state: 'detached', timeout: 30_000 })
  await runSheet.waitUntilOpen(page)
  const card = runSheet.anyCard(page).filter({ hasText: '等你确认' }).first()
  await card.waitFor({ state: 'visible', timeout: 60_000 })
  return card
}

async function assertNoHorizontalOverflow(page, card) {
  const sheetOverflow = await runSheet.sheet(page).evaluate(node => node.scrollWidth - node.clientWidth)
  const proposalsOverflow = await card.locator('.run-proposals').evaluate(node => node.scrollWidth - node.clientWidth)
  assert.ok(sheetOverflow <= 0, `运行侧页不应出现横向溢出，实际溢出 ${sheetOverflow}px`)
  assert.ok(proposalsOverflow <= 0, `提案列表容器不应出现横向溢出，实际溢出 ${proposalsOverflow}px`)
  return { sheetOverflow, proposalsOverflow }
}

async function readCharactersAndRelations(context) {
  const { DatabaseSync } = await import('node:sqlite')
  const { projectPath } = await uiSession(context.app)
  const db = new DatabaseSync(path.join(projectPath, '.ai-novel', 'project.db'), { readOnly: true })
  try {
    const characters = db.prepare(
      'SELECT character_id AS id, name, role, appearance, background, notes FROM characters WHERE retired = 0 ORDER BY name, character_id',
    ).all()
    const relationships = db.prepare(`
      SELECT s.name AS source, t.name AS target, r.relation
      FROM character_relationships r
      JOIN characters s ON s.character_id = r.source_character_id
      JOIN characters t ON t.character_id = r.target_character_id
      ORDER BY s.name, t.name, r.relation
    `).all()
    return { characters, relationships }
  } finally {
    db.close()
  }
}

export const I1637_SCENARIOS = {
  'i1637-batch-same-name': {
    model: true,
    setup: seed,
    run: async context => {
      const { page, fake, shoot } = context
      fake.replyReview(prompt => {
        if (!prompt.includes('【资料 ') || !prompt.includes('多组同名设定集.txt')) return null
        const requestedIds = [...prompt.matchAll(/【资料 ([^｜】]+)｜/gu)].map(match => match[1])
        const cardsById = {
          '1:1': [
            { name: '林岚', role: 'protagonist', background: '旧港调查员', notes: '随身带旧怀表' },
            { name: '陈九', role: 'supporting', background: '当铺掌柜', notes: '南街旧铺', relationships: [{ target: '顾安', relation: '线人' }] },
            { name: '陈九', role: 'antagonist', background: '码头暗桩', notes: '北堤眼线' },
            { name: '周岚', role: 'supporting', background: '旧港测绘师', relationships: [{ target: '陆远', relation: '旧识' }] },
            { name: '周岚', role: 'supporting', background: '北堤守夜人', notes: '握有旧钥匙' },
            { name: '许青', role: 'supporting', background: '旧港档案员' },
            { name: '陆远', role: 'supporting', background: '旧船坞学徒', relationships: [{ target: '周岚', relation: '同伴' }] },
            { name: '陆远', role: 'supporting', background: '旧船坞学徒', appearance: '灰布工装' },
            { name: '顾安', role: 'minor', background: '邮局书记员' },
          ],
          '1:2': [
            { name: '林岚', role: 'protagonist', background: '灯塔夜访者', notes: '熟悉潮汐刻度' },
            { name: '许青', role: 'supporting', background: '旧港档案员', notes: '整理沉船卷宗' },
            { name: '陆远', role: 'supporting', background: '熟悉旧帆修补' },
            { name: '顾安', role: 'minor', background: '邮局书记员' },
          ],
        }
        return JSON.stringify({
          results: requestedIds.map(sourceId => ({ sourceId, characterCards: cardsById[sourceId] ?? [] })),
        })
      })

      const materialText = `首段设定：林岚、陈九、周岚、许青、陆远与顾安在旧港登场。${'海雾潮汐与旧港档案记录。'.repeat(1600)}\n\n次段设定：林岚夜访灯塔，许青整理沉船卷宗，陆远修补旧帆，顾安在邮局留档。`
      const card = await importAndStartExtraction(context, '多组同名设定集.txt', materialText)

      const toolbar = card.getByRole('region', { name: '同名角色批量处理' })
      await toolbar.waitFor({ state: 'visible', timeout: 15_000 })
      const initialToolbarText = await toolbar.innerText()
      assert.match(initialToolbarText, /同名角色共 6 组 · 已选 1 组，待决定 5 组/u)
      assert.match(initialToolbarText, /1 组可能匹配已有角色/u)
      assert.match(initialToolbarText, /5 组有内容差异/u)

      const primaryCount = await card.locator('.pi-btn--primary').count()
      assert.equal(primaryCount, 1, `等待确认卡中应只存在 1 个主按钮，实际为 ${primaryCount}`)
      const confirmButton = card.getByRole('button', { name: '按当前选择确认', exact: true })
      assert.equal(await confirmButton.isEnabled(), false, '仍有未决同名分组时确认按钮应禁用')
      assert.match(await card.locator('.run-note').innerText(), /还有 5 组同名角色待决定/u)

      const proposalsText = await card.locator('.run-proposals').innerText()
      assert.match(proposalsText, /可能匹配已有角色：林岚/u)
      assert.match(proposalsText, /存在字段差异：角色定位、背景、备注、人物关系/u)
      assert.match(proposalsText, /内容一致，已建议合并/u)

      const pendingOverflow1440 = await assertNoHorizontalOverflow(page, card)
      await shoot('i1637-pending-1440')

      const chenSelect = card.getByRole('combobox', { name: '同名角色：陈九' })
      await chenSelect.selectOption('separate')

      const editDetails = card.locator('details').filter({ has: page.locator('input[aria-label="编辑候选背景：1:1:character:2"]') })
      await editDetails.locator('summary').click()
      const chenBgInput = card.locator('input[aria-label="编辑候选背景：1:1:character:2"]')
      await chenBgInput.fill('南街老当铺掌柜')

      const chenRelBox = card.locator('label').filter({ hasText: '陈九 → 顾安：线人' }).locator('input[type="checkbox"]')
      assert.equal(await chenRelBox.isChecked(), true, '手动分别保留后陈九与顾安的关系应默认勾选')
      await chenRelBox.click()
      assert.equal(await chenRelBox.isChecked(), false, '作者取消勾选后该关系应保持未勾选')

      const afterManualToolbarText = await toolbar.innerText()
      assert.match(afterManualToolbarText, /已选 2 组，待决定 4 组/u)
      assert.match(afterManualToolbarText, /仅作用于未决分组/u)

      await toolbar.getByRole('button', { name: '其余全部合并', exact: true }).click()

      assert.equal(await chenSelect.inputValue(), 'separate', '其余全部合并不得覆盖已手动选择分别保留的陈九')
      assert.equal(await card.getByRole('combobox', { name: '同名角色：林岚' }).inputValue(), 'merge')
      assert.equal(await card.getByRole('combobox', { name: '同名角色：周岚' }).inputValue(), 'merge')
      assert.equal(await card.getByRole('combobox', { name: '同名角色：许青' }).inputValue(), 'merge')
      assert.equal(await card.getByRole('combobox', { name: '同名角色：陆远' }).inputValue(), 'merge')
      assert.equal(await card.getByRole('combobox', { name: '同名角色：顾安' }).inputValue(), 'merge')
      assert.equal(await chenBgInput.inputValue(), '南街老当铺掌柜', '其余全部合并不得覆盖已手工修改的字段草稿')
      assert.equal(await chenRelBox.isChecked(), false, '其余全部合并不得重新勾回已取消的关系')
      assert.match(await toolbar.innerText(), /已全部选择/u)
      assert.equal(await confirmButton.isEnabled(), true, '批量处理全部未决分组后确认按钮应解锁')

      await card.locator('.run-proposals').evaluate(node => { node.scrollTop = 0 })
      const mergedOverflow1440 = await assertNoHorizontalOverflow(page, card)
      await shoot('i1637-batch-merged-1440')

      await page.setViewportSize({ width: 1280, height: 900 })
      const mergedOverflow1280 = await assertNoHorizontalOverflow(page, card)
      await shoot('i1637-batch-merged-1280')
      await page.setViewportSize({ width: 1440, height: 900 })

      await confirmButton.click()
      await card.waitFor({ state: 'detached', timeout: 60_000 })
      await runSheet.lastRun(page).and(page.locator('[data-state="completed"]')).waitFor({ state: 'visible', timeout: 60_000 })

      const committed = await readCharactersAndRelations(context)
      const byName = name => committed.characters.filter(row => row.name === name)

      assert.equal(byName('林岚').length, 1, `匹配已有角色的林岚不应制造重复卡：${JSON.stringify(byName('林岚'))}`)
      assert.equal(byName('陈九').length, 2, `手选分别保留的陈九应落库 2 条记录：${JSON.stringify(byName('陈九'))}`)
      assert.deepEqual(byName('陈九').map(row => row.background).sort(), ['南街老当铺掌柜', '码头暗桩'])
      assert.equal(byName('周岚').length, 1)
      assert.equal(byName('周岚')[0].background, '旧港测绘师；北堤守夜人')
      assert.equal(byName('周岚')[0].notes, '握有旧钥匙')
      assert.equal(byName('许青').length, 1)
      assert.equal(byName('许青')[0].background, '旧港档案员')
      assert.equal(byName('许青')[0].notes, '整理沉船卷宗')
      assert.equal(byName('陆远').length, 1)
      assert.equal(byName('陆远')[0].background, '旧船坞学徒；熟悉旧帆修补')
      assert.equal(byName('陆远')[0].appearance, '灰布工装')
      assert.equal(byName('顾安').length, 1)
      assert.equal(byName('顾安')[0].background, '邮局书记员')

      assert.equal(
        committed.relationships.some(rel => rel.source === '陈九' && rel.target === '顾安' && rel.relation === '线人'),
        false,
        `作者取消勾选的关系不应落库：${JSON.stringify(committed.relationships)}`,
      )
      assert.equal(
        committed.relationships.some(rel => rel.source === '周岚' && rel.target === '陆远' && rel.relation === '旧识'),
        true,
        `合并后周岚指向陆远的关系应落库：${JSON.stringify(committed.relationships)}`,
      )
      assert.equal(
        committed.relationships.some(rel => rel.source === '陆远' && rel.target === '周岚' && rel.relation === '同伴'),
        true,
        `合并后陆远指向周岚的关系应落库：${JSON.stringify(committed.relationships)}`,
      )

      return {
        primaryCount,
        pendingOverflow1440,
        mergedOverflow1440,
        mergedOverflow1280,
        characterCounts: {
          linLan: byName('林岚').length,
          chenJiu: byName('陈九').length,
          zhouLan: byName('周岚').length,
          xuQing: byName('许青').length,
          luYuan: byName('陆远').length,
          guAn: byName('顾安').length,
        },
        characters: committed.characters,
        relationships: committed.relationships,
      }
    },
  },
}
