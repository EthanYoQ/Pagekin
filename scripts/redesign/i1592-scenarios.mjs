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
  const dir = path.join(context.roots.temp, 'i1592')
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

async function confirmAndWaitCommitted(page, card) {
  const confirmButton = card.getByRole('button', { name: '按当前选择确认', exact: true })
  await confirmButton.waitFor({ state: 'visible', timeout: 15_000 })
  assert.equal(await confirmButton.isEnabled(), true, '选择同名分组处理方式后确认按钮应可用')
  await confirmButton.click()
  await card.waitFor({ state: 'detached', timeout: 60_000 })
  await runSheet.lastRun(page).and(page.locator('[data-state="completed"]')).waitFor({ state: 'visible', timeout: 60_000 })
}

async function readCharactersAndRelations(context) {
  const { DatabaseSync } = await import('node:sqlite')
  const { projectPath } = await uiSession(context.app)
  const db = new DatabaseSync(path.join(projectPath, '.ai-novel', 'project.db'), { readOnly: true })
  try {
    const characters = db.prepare(
      'SELECT character_id AS id, name, role, background, notes FROM characters WHERE retired = 0 ORDER BY name, character_id',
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

async function assertSheetNoHorizontalOverflow(page) {
  const overflow = await runSheet.sheet(page).evaluate(node => node.scrollWidth - node.clientWidth)
  assert.ok(overflow <= 0, `运行侧页不应出现横向溢出，实际溢出 ${overflow}px`)
  return overflow
}

export const I1592_SCENARIOS = {
  'i1592-single-chunk-same-name': {
    model: true,
    setup: seed,
    run: async context => {
      const { page, fake, shoot } = context
      fake.replyReview(prompt => {
        if (!prompt.includes('【资料 ')) return null
        if (prompt.includes('单分片合并素材')) {
          return JSON.stringify({
            results: [{
              sourceId: '1:1',
              characterCards: [
                {
                  name: '周岚',
                  role: 'protagonist',
                  background: '旧港测绘师',
                  relationships: [{ target: '林岚', relation: '搭档' }],
                },
                {
                  name: '周岚',
                  role: 'supporting',
                  background: '北堤守夜人',
                  notes: '持有旧钥匙',
                  relationships: [{ target: '林岚', relation: '搭档' }],
                },
                {
                  name: '沈砚',
                  role: 'supporting',
                  background: '旧港船医',
                  relationships: [{ target: '周岚', relation: '旧识' }],
                },
              ],
            }],
          })
        }
        if (prompt.includes('单分片分别保留素材')) {
          return JSON.stringify({
            results: [{
              sourceId: '1:1',
              characterCards: [
                { name: '陈九', role: 'supporting', background: '当铺掌柜', notes: '南街旧铺' },
                { name: '陈九', role: 'antagonist', background: '码头暗桩', notes: '北堤眼线' },
              ],
            }],
          })
        }
        return null
      })

      const mergeCard = await importAndStartExtraction(
        context,
        '单分片同名合并.txt',
        '单分片合并素材：周岚既是旧港测绘师又是北堤守夜人，持有旧钥匙，沈砚是周岚旧识。',
      )
      const groupSelect = mergeCard.getByRole('combobox', { name: '同名角色：周岚' })
      await groupSelect.waitFor({ state: 'visible', timeout: 15_000 })
      assert.equal(await groupSelect.inputValue(), '', '存在差异的单分片同名分组默认等待作者选择')
      assert.equal(await mergeCard.getByRole('button', { name: '按当前选择确认', exact: true }).isEnabled(), false, '未选择分组方式前确认按钮禁用')
      const compareText = await mergeCard.locator('.run-proposals').innerText()
      assert.match(compareText, /核对各条候选/u)
      assert.match(compareText, /第 1 段 · 第 1 条 · 主角/u)
      assert.match(compareText, /第 1 段 · 第 2 条 · 配角/u)
      const compareOverflow1440 = await assertSheetNoHorizontalOverflow(page)
      await shoot('i1592-single-chunk-compare')

      await groupSelect.selectOption('merge')
      const mergedText = await mergeCard.locator('.run-proposals').innerText()
      assert.match(mergedText, /已合并各条候选内容。定位沿用第一条，可在下方编辑/u)
      assert.match(mergedText, /旧港测绘师；北堤守夜人/u)
      const incomingBox = mergeCard.locator('label').filter({ hasText: '沈砚 → 周岚：旧识' }).locator('input[type="checkbox"]')
      assert.equal(await incomingBox.isEnabled(), true)
      assert.equal(await incomingBox.isChecked(), true)
      await page.setViewportSize({ width: 1280, height: 900 })
      const mergedOverflow1280 = await assertSheetNoHorizontalOverflow(page)
      await shoot('i1592-single-chunk-merged-1280')
      await page.setViewportSize({ width: 1440, height: 900 })
      await shoot('i1592-single-chunk-merged')

      await confirmAndWaitCommitted(page, mergeCard)
      const afterMerge = await readCharactersAndRelations(context)
      const zhouLanRows = afterMerge.characters.filter(row => row.name === '周岚')
      assert.equal(zhouLanRows.length, 1, `单分片同名合并后应只落库 1 条周岚记录：${JSON.stringify(zhouLanRows)}`)
      assert.equal(zhouLanRows[0].role, 'protagonist')
      assert.equal(zhouLanRows[0].background, '旧港测绘师；北堤守夜人')
      assert.equal(zhouLanRows[0].notes, '持有旧钥匙')
      assert.ok(afterMerge.relationships.some(rel => rel.source === '沈砚' && rel.target === '周岚' && rel.relation === '旧识'))

      const separateCard = await importAndStartExtraction(
        context,
        '单分片同名分别保留.txt',
        '单分片分别保留素材：城里有两个同名陈九，一个是当铺掌柜，一个是码头暗桩。',
      )
      const chenSelect = separateCard.getByRole('combobox', { name: '同名角色：陈九' })
      await chenSelect.waitFor({ state: 'visible', timeout: 15_000 })
      await chenSelect.selectOption('separate')
      const separateText = await separateCard.locator('.run-proposals').innerText()
      assert.match(separateText, /第 1 段 · 第 1 条 · 当铺掌柜/u)
      assert.match(separateText, /第 1 段 · 第 2 条 · 码头暗桩/u)
      await shoot('i1592-single-chunk-separate')

      await confirmAndWaitCommitted(page, separateCard)
      const afterSeparate = await readCharactersAndRelations(context)
      const chenRows = afterSeparate.characters.filter(row => row.name === '陈九')
      assert.equal(chenRows.length, 2, `单分片分别保留后应落库 2 条陈九记录：${JSON.stringify(chenRows)}`)
      assert.deepEqual(chenRows.map(row => row.background).sort(), ['当铺掌柜', '码头暗桩'])

      return {
        compareOverflow1440,
        mergedOverflow1280,
        mergedZhouLan: zhouLanRows,
        mergedRelationships: afterMerge.relationships,
        separatedChen: chenRows,
      }
    },
  },

  'i1592-cross-chunk-same-name': {
    model: true,
    setup: seed,
    run: async context => {
      const { page, fake, shoot } = context
      fake.replyReview(prompt => {
        if (!prompt.includes('【资料 ')) return null
        const requestedIds = [...prompt.matchAll(/【资料 ([^｜】]+)｜/gu)].map(match => match[1])
        if (prompt.includes('跨分片同名合并.txt')) {
          const cardsById = {
            '1:1': [{ name: '许青', role: 'supporting', background: '旧港档案员', notes: '负责登记潮汐表' }],
            '1:2': [{ name: '许青', role: 'supporting', background: '北堤见证人', notes: '保留沉船原稿' }],
          }
          return JSON.stringify({
            results: requestedIds.map(sourceId => ({ sourceId, characterCards: cardsById[sourceId] ?? [] })),
          })
        }
        if (prompt.includes('跨分片同名分别保留.txt')) {
          const cardsById = {
            '1:1': [{ name: '陆远', role: 'supporting', background: '青年陆远', notes: '旧船坞学徒' }],
            '1:2': [{ name: '陆远', role: 'antagonist', background: '同名船主', notes: '三十年后回港' }],
          }
          return JSON.stringify({
            results: requestedIds.map(sourceId => ({ sourceId, characterCards: cardsById[sourceId] ?? [] })),
          })
        }
        return null
      })

      const longMergeMaterial = `跨分片合并首段：许青在旧港担任档案员，负责登记潮汐表。${'海雾与潮汐记录。'.repeat(1600)}\n\n跨分片合并次段：许青也是北堤见证人，保留沉船原稿。`
      const mergeCard = await importAndStartExtraction(context, '跨分片同名合并.txt', longMergeMaterial)
      const xuSelect = mergeCard.getByRole('combobox', { name: '同名角色：许青' })
      await xuSelect.waitFor({ state: 'visible', timeout: 15_000 })
      const compareText = await mergeCard.locator('.run-proposals').innerText()
      assert.match(compareText, /核对各段资料/u)
      assert.match(compareText, /第 1 段 · 配角/u)
      assert.match(compareText, /第 2 段 · 配角/u)
      assert.doesNotMatch(compareText, /第 1 段 · 第 1 条/u)
      await xuSelect.selectOption('merge')
      const mergedText = await mergeCard.locator('.run-proposals').innerText()
      assert.match(mergedText, /已合并各段内容。定位沿用第一段，可在下方编辑/u)
      assert.match(mergedText, /旧港档案员；北堤见证人/u)
      await shoot('i1592-cross-chunk-merged')

      await confirmAndWaitCommitted(page, mergeCard)
      const afterMerge = await readCharactersAndRelations(context)
      const xuRows = afterMerge.characters.filter(row => row.name === '许青')
      assert.equal(xuRows.length, 1, `跨分片同名合并后应只落库 1 条许青记录：${JSON.stringify(xuRows)}`)
      assert.equal(xuRows[0].background, '旧港档案员；北堤见证人')
      assert.equal(xuRows[0].notes, '负责登记潮汐表；保留沉船原稿')

      const longSeparateMaterial = `跨分片分别保留首段：青年陆远是旧船坞学徒。${'潮汐刻度与旧船记录。'.repeat(1300)}\n\n跨分片分别保留次段：同名船主陆远三十年后回港。`
      const separateCard = await importAndStartExtraction(context, '跨分片同名分别保留.txt', longSeparateMaterial)
      const luSelect = separateCard.getByRole('combobox', { name: '同名角色：陆远' })
      await luSelect.waitFor({ state: 'visible', timeout: 15_000 })
      await luSelect.selectOption('separate')
      const separateText = await separateCard.locator('.run-proposals').innerText()
      assert.match(separateText, /第 1 段 · 青年陆远/u)
      assert.match(separateText, /第 2 段 · 同名船主/u)
      await shoot('i1592-cross-chunk-separate')

      await confirmAndWaitCommitted(page, separateCard)
      const afterSeparate = await readCharactersAndRelations(context)
      const luRows = afterSeparate.characters.filter(row => row.name === '陆远')
      assert.equal(luRows.length, 2, `跨分片分别保留后应落库 2 条陆远记录：${JSON.stringify(luRows)}`)
      assert.deepEqual(luRows.map(row => row.background).sort(), ['同名船主', '青年陆远'])

      return {
        mergedXu: xuRows,
        separatedLu: luRows,
      }
    },
  },
}
