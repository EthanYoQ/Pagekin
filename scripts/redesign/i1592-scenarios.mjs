import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import * as refs from './pages/refs.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import { trackOpenedSession, uiSession } from './opened-session.mjs'
import { resolveRealProviderConfig } from './real-model.mjs'
import { seedBook } from './real-scenarios.mjs'
import { seedStageSample } from './scenarios.mjs'

const EXTRACT_TITLE = '把资料发给模型提取角色卡？'
const REAL_MODEL_WAIT = 10 * 60_000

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

async function importFilesAndStartExtraction(context, files, waitMs = 60_000) {
  const { app, page } = context
  const filePaths = files.map(({ fileName, content }) => writeMaterialFile(context, fileName, content))
  await app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: selected })
  }, filePaths)
  await refs.open(page, 'knowledge')
  await refs.materials(page).getByRole('button', { name: '导入创作资料' }).click()
  const dialog = refs.dialog(page).filter({ has: page.getByRole('heading', { name: EXTRACT_TITLE }) })
  await dialog.waitFor({ state: 'visible', timeout: 30_000 })
  await dialog.getByRole('button', { name: '发送并提取', exact: true }).click()
  await dialog.waitFor({ state: 'detached', timeout: 30_000 })
  await runSheet.waitUntilOpen(page)
  const card = runSheet.anyCard(page).filter({ hasText: '等你确认' }).first()
  await card.waitFor({ state: 'visible', timeout: waitMs })
  return card
}

async function importAndStartExtraction(context, fileName, content, waitMs = 60_000) {
  return importFilesAndStartExtraction(context, [{ fileName, content }], waitMs)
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
    const llmCalls = db.prepare(
      'SELECT id, model_id AS modelId, purpose, prompt_tokens AS promptTokens, completion_tokens AS completionTokens, total_tokens AS totalTokens, duration_ms AS durationMs, success, error_message AS errorMessage FROM llm_calls ORDER BY id',
    ).all()
    return { characters, relationships, llmCalls }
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
        if (prompt.includes('多资料同名甲素材') || prompt.includes('多资料同名乙素材')) {
          const requestedIds = [...prompt.matchAll(/【资料 ([^｜】]+)｜/gu)].map(match => match[1])
          const cardsById = {
            '1:1': [
              { name: '顾安', role: 'protagonist', background: '旧港账房', relationships: [{ target: '林岚', relation: '搭档' }] },
              { name: '顾安', role: 'supporting', notes: '北街抄录员' },
            ],
            '2:1': [
              { name: '顾安', role: 'antagonist', background: '盐仓管事', relationships: [{ target: '林岚', relation: '线人' }] },
              { name: '顾安', role: 'minor', notes: '码头守闸人' },
            ],
          }
          return JSON.stringify({
            results: requestedIds.map(sourceId => ({ sourceId, characterCards: cardsById[sourceId] ?? [] })),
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

      const multiDocCard = await importFilesAndStartExtraction(context, [
        { fileName: '多资料同名甲.txt', content: '多资料同名甲素材：顾安在旧港账房任职，与林岚是搭档，另一名同名顾安是北街抄录员。' },
        { fileName: '多资料同名乙.txt', content: '多资料同名乙素材：顾安是盐仓管事，也是林岚的线人，另一名同名顾安是码头守闸人。' },
      ])
      const doc1Select = multiDocCard.getByRole('combobox', { name: '同名角色：顾安 · 资料 1' })
      const doc2Select = multiDocCard.getByRole('combobox', { name: '同名角色：顾安 · 资料 2' })
      await doc1Select.waitFor({ state: 'visible', timeout: 15_000 })
      await doc2Select.waitFor({ state: 'visible', timeout: 15_000 })
      const multiCompareText = await multiDocCard.locator('.run-proposals').innerText()
      assert.match(multiCompareText, /资料 1 · 第 1 段 · 第 1 条 · 主角/u)
      assert.match(multiCompareText, /资料 2 · 第 1 段 · 第 1 条 · 反派/u)
      await doc1Select.selectOption('separate')
      await doc2Select.selectOption('separate')
      const multiSeparateText = await multiDocCard.locator('.run-proposals').innerText()
      assert.match(multiSeparateText, /资料 1 · 第 1 段 · 第 1 条 · 旧港账房/u)
      assert.match(multiSeparateText, /资料 1 · 第 1 段 · 第 2 条/u)
      assert.match(multiSeparateText, /资料 2 · 第 1 段 · 第 1 条 · 盐仓管事/u)
      assert.match(multiSeparateText, /资料 2 · 第 1 段 · 第 2 条/u)
      assert.match(multiSeparateText, /顾安 → 林岚：搭档 · 资料 1 · 第 1 段 · 第 1 条/u)
      assert.match(multiSeparateText, /顾安 → 林岚：线人 · 资料 2 · 第 1 段 · 第 1 条/u)
      const multiDocOverflow1440 = await assertSheetNoHorizontalOverflow(page)
      await shoot('i1592-multi-doc-same-name')

      await confirmAndWaitCommitted(page, multiDocCard)
      const afterMultiDoc = await readCharactersAndRelations(context)
      const guAnRows = afterMultiDoc.characters.filter(row => row.name === '顾安')
      assert.equal(guAnRows.length, 4, `两份资料各自同名分别保留后应落库 4 条顾安记录：${JSON.stringify(guAnRows)}`)

      return {
        compareOverflow1440,
        mergedOverflow1280,
        multiDocOverflow1440,
        mergedZhouLan: zhouLanRows,
        mergedRelationships: afterMerge.relationships,
        separatedChen: chenRows,
        separatedGuAn: guAnRows,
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

  'real-i1592-material-extract': {
    real: true,
    setup: context => seedBook(context, { finalized: [1] }),
    run: async context => {
      const { page, shoot } = context
      const { provider, generationModel: modelName } = resolveRealProviderConfig()
      const materialText = [
        '角色档案：',
        '1. 周岚，女，32岁，配角。旧港档案室管理员，冷静谨慎，熟悉三十年来的潮汐表与沉船卷宗，是主角林岚在调查灯塔旧案时的核心搭档。',
        '2. 沈砚，男，40岁，配角。北堤诊所的老船医，言语不多却重情义，掌握当年沉船幸存者的病历记录，与周岚是相识十年的旧识。',
      ].join('\n')
      const card = await importAndStartExtraction(context, '在线创作资料角色设定.txt', materialText, REAL_MODEL_WAIT)
      const groupSelects = card.locator('select[aria-label^="同名角色："]')
      const groupCount = await groupSelects.count()
      const groupedSameNameLabels = []
      for (let index = 0; index < groupCount; index += 1) {
        const select = groupSelects.nth(index)
        const label = await select.getAttribute('aria-label')
        if (label) groupedSameNameLabels.push(label)
        if (!(await select.inputValue())) await select.selectOption('merge')
      }
      const candidateCardCount = await card.locator('select[aria-label^="采用方式："]').count()
      assert.ok(candidateCardCount >= 2, `在线模型应至少提取出 2 张可确认角色候选卡，实际为 ${candidateCardCount}`)
      await shoot('real-i1592-material-confirm')

      await confirmAndWaitCommitted(page, card)
      const committed = await readCharactersAndRelations(context)
      const extractedCharacters = committed.characters.filter(row => row.name !== '林岚')
      const names = extractedCharacters.map(row => row.name)
      assert.ok(names.includes('周岚'), `在线模型提取落库角色应包含周岚，实际为 ${JSON.stringify(names)}`)
      assert.ok(names.includes('沈砚'), `在线模型提取落库角色应包含沈砚，实际为 ${JSON.stringify(names)}`)
      const extractionCalls = committed.llmCalls.filter(row => row.purpose === 'planning-material-character-extraction')
      assert.ok(extractionCalls.length >= 1, `应记录 planning-material-character-extraction 调用：${JSON.stringify(committed.llmCalls)}`)
      assert.ok(extractionCalls.every(row => row.success === 1 && row.errorMessage === ''), `在线模型提取调用应全部成功且无错误信息：${JSON.stringify(extractionCalls)}`)

      return {
        provider,
        modelName,
        groupedSameNameLabels,
        candidateCardCount,
        extractedCharacters,
        relationships: committed.relationships,
        llmCalls: extractionCalls,
      }
    },
  },
}
