import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { chooseProjectDirectoryGrant } from '../project-directory-grant.mjs'
import { finalizeChapter } from './f491-scenarios.mjs'
import { FAKE_MODEL } from './fake-model.mjs'
import * as architecture from './pages/architecture.mjs'
import * as chapterView from './pages/chapter-view.mjs'
import * as refs from './pages/refs.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import * as stage from './pages/stage.mjs'
import { countUnits, STAGE_SAMPLE, stageChapterTitle } from './stage-sample.mjs'

const BOOK_NAME = '雾港海图'
const CH1_EVIDENCE = '林岚沿着旧港的石阶往下走'
const CH2_EVIDENCE = '北堤比地图上画得更长。'

function groupedKeeperProposalReply(prompt) {
  if (prompt.includes(CH1_EVIDENCE)) {
    return JSON.stringify({
      updates: [
        {
          name: '王掌柜',
          currentState: {
            location: '旧港码头',
            recentEvents: '在石阶下的货栈清点盐箱',
          },
          newCharacterProfile: {
            role: 'supporting',
            gender: '男',
            age: '四十出头',
            appearance: null,
            personality: null,
            background: '旧港码头货行掌柜',
          },
          evidence: { text: CH1_EVIDENCE },
        },
      ],
    })
  }
  if (prompt.includes(CH2_EVIDENCE)) {
    return JSON.stringify({
      updates: [
        {
          name: '王掌柜',
          currentState: {
            location: '北堤栈桥',
            recentEvents: '在北堤尽头等候潮位记录',
          },
          newCharacterProfile: {
            role: null,
            gender: null,
            age: null,
            appearance: '青布短褂，指节粗大',
            personality: '精明沉稳',
            background: null,
          },
          evidence: { text: CH2_EVIDENCE },
        },
      ],
    })
  }
  return '{"updates":[]}'
}

async function seedPost156Book(context) {
  const { app, page, roots, invoke, reload } = context
  const grant = await chooseProjectDirectoryGrant(app, page, roots.projects)
  const created = await invoke(page, 'project:create', {
    parentGrantId: grant.grantId,
    name: BOOK_NAME,
    genre: '悬疑',
    targetAudience: '成年读者',
    writingLanguage: 'zh-CN',
  }, randomUUID(), null)
  assert.equal(created.success, true, created.error)
  const opened = await invoke(page, 'project:open', created.projectPath, randomUUID(), null)
  assert.equal(opened.success, true, opened.error)
  const projectPath = created.projectPath
  const session = { projectId: created.projectId, projectPath, leaseId: opened.project.sessionLease }

  assert.equal((await invoke(page, 'llm:save-model', FAKE_MODEL)).success, true)
  assert.equal((await invoke(page, 'llm:set-default-model', FAKE_MODEL.id)).success, true)

  const roster = await invoke(page, 'db:character-roster-read', projectPath, session)
  assert.equal((await invoke(page, 'db:character-roster-commit', {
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
        gender: '女',
        age: '28',
        appearance: '',
        personality: '冷静执拗',
        background: '旧港潮汐记录测绘师。',
        abilities: '辨识潮位刻痕',
        motivation: '追查失踪海图。',
        relationships: [],
        arc: '',
        notes: '',
      },
      {
        characterId: `draft:${randomUUID()}`,
        name: '守塔人',
        role: 'supporting',
        gender: '男',
        age: '62',
        appearance: '',
        personality: '沉默寡言',
        background: '北堤灯塔老人。',
        abilities: '',
        motivation: '掩盖备用密钥去向。',
        relationships: [],
        arc: '',
        notes: '',
      },
    ],
  }, projectPath, session)).success, true)

  const committedRoster = await invoke(page, 'db:character-roster-read', projectPath, session)
  const linId = committedRoster.entries.find(entry => entry.name === '林岚')?.characterId
  const keeperId = committedRoster.entries.find(entry => entry.name === '守塔人')?.characterId
  assert.ok(linId && keeperId)

  assert.equal((await invoke(page, 'db:story-secrets-save', [
    {
      id: 'sec-mole',
      title: '守塔人是黑潮会内鬼',
      truth: '守塔人早在三年前就把灯室备用密钥交给了黑潮会，林岚直到第 10 章才会察觉。',
      visibility: 'selected',
      knownByCharacterIds: [keeperId],
      revealChapter: 10,
      revealedInFinalizedChapter: null,
    },
    {
      id: 'sec-map',
      title: '父亲海图夹层藏着暗潮坐标',
      truth: '林岚出发前在父亲海图夹层读出了北堤暗潮坐标，守塔人毫不知情。',
      visibility: 'selected',
      knownByCharacterIds: [linId],
      revealChapter: 8,
      revealedInFinalizedChapter: null,
    },
  ], projectPath, session)).success, true)

  assert.equal((await invoke(page, 'db:project-core-update', {
    ...STAGE_SAMPLE.core,
    totalChapters: 10,
    wordsPerChapter: STAGE_SAMPLE.wordsPerChapter,
  }, projectPath, session)).success, true)

  for (const chapterNumber of [1, 2, 3, 4]) {
    assert.equal((await invoke(page, 'db:blueprint-upsert', {
      chapterNumber,
      title: stageChapterTitle(chapterNumber),
      role: chapterNumber === 1 ? '开端' : '发展',
      purpose: `第 ${chapterNumber} 章推进北堤海图调查`,
      keyEvents: `第 ${chapterNumber} 章林岚记录潮汐表并追查雾钟偏差。`,
      characters: ['林岚', '守塔人'],
      povCharacter: '林岚',
    }, projectPath, session)).success, true)
  }

  for (const [chapterNumber, content] of [
    [1, STAGE_SAMPLE.finalized[1]],
    [2, STAGE_SAMPLE.finalized[2]],
    [3, STAGE_SAMPLE.drafts[3].text],
  ]) {
    const draft = await invoke(page, 'db:draft-create', {
      chapterNumber,
      version: 1,
      source: 'write',
      content,
      wordCount: countUnits(content),
    }, projectPath, session)
    assert.equal(draft.success, true, draft.failure?.code)
  }

  await reload()
  await stage.openFromLibrary(page, BOOK_NAME)
}

async function seedReferenceShelfDocument({ app, page, roots }) {
  const refFile = path.join(roots.temp, '参考旧港志.txt')
  fs.writeFileSync(
    refFile,
    [
      '第1章 潮期考\n旧港每逢朔望大潮，北堤礁石下的暗渠便会退干半个时辰。',
      '第2章 雾钟录\n三十年前雾钟铸成之日，港务局曾封存过一份未公开的船钉名录。',
    ].join('\n\n'),
    'utf8',
  )
  await app.evaluate(({ dialog }, selected) => {
    globalThis.__post156OpenDialog = dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] })
  }, refFile)
  try {
    await stage.openWorkMenuItem(page, BOOK_NAME, '小说拆解与仿写…')
    const dialog = page.getByRole('dialog')
    await dialog.waitFor({ state: 'visible', timeout: 15_000 })
    await dialog.getByTestId('import-purpose-reference').click()
    await dialog.getByTestId('import-step-next').click()
    const modules = dialog.getByTestId('reference-modules-option')
    await modules.waitFor({ state: 'visible' })
    await modules.getByText('文风与节奏', { exact: true }).click()
    await modules.getByText('设定查阅资料', { exact: true }).click()
    await dialog.getByTestId('import-target-current').click()
    await dialog.getByTestId('import-source-choose').click()
    await dialog.getByRole('button', { name: '开始拆解（2 章）', exact: true, disabled: false }).click()
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 })
    await runSheet.waitUntilOpen(page)
    await runSheet.waitForRunDone(page, 60_000)
  } finally {
    await app.evaluate(({ dialog }) => {
      if (globalThis.__post156OpenDialog) {
        dialog.showOpenDialog = globalThis.__post156OpenDialog
        delete globalThis.__post156OpenDialog
      }
    })
  }
}

async function closeRunSheetIfOpen(page) {
  if (await runSheet.sheet(page).isVisible()) {
    await runSheet.sheet(page).getByRole('button', { name: /^(收起运行侧页|Close run sheet|実行パネルを閉じる)$/ }).click()
    await runSheet.sheet(page).waitFor({ state: 'hidden', timeout: 10_000 })
  }
}

export const B19_POST156_UI_SCENARIOS = {
  'b19-post156-ui': {
    model: true,
    setup: seedPost156Book,
    run: async context => {
      const { page, fake, shoot } = context
      fake.replyCharacterState(groupedKeeperProposalReply)

      await finalizeChapter(page, 1)
      await finalizeChapter(page, 2)
      await closeRunSheetIfOpen(page)

      await architecture.open(page)
      await architecture.openCast(page)
      await architecture.castRow(page, '林岚').click()
      await stage.root(page).getByRole('group', { name: '档案视图' }).getByRole('button', { name: '当前状态', exact: true }).click()

      const secretsRegion = stage.root(page).getByRole('region', { name: '林岚知道的秘密' })
      await secretsRegion.waitFor({ state: 'visible', timeout: 15_000 })
      await secretsRegion.getByText('知道的秘密', { exact: true }).waitFor({ state: 'visible' })
      const knownRow = secretsRegion.locator('.cast-secrets-row[data-known="true"]')
      const unknownRow = secretsRegion.locator('.cast-secrets-row[data-known="false"]')
      await knownRow.getByText('父亲海图夹层藏着暗潮坐标', { exact: true }).waitFor({ state: 'visible' })
      await unknownRow.getByText('守塔人是黑潮会内鬼', { exact: true }).waitFor({ state: 'visible' })
      await secretsRegion.getByRole('button', { name: '在设定页管理', exact: true }).waitFor({ state: 'visible' })
      await secretsRegion.scrollIntoViewIfNeeded()
      await shoot('post156-char-secrets-and-split')

      const suggestions = stage.root(page).getByRole('region', { name: '待处理的角色建议' })
      await suggestions.waitFor({ state: 'visible', timeout: 15_000 })
      const proposalRow = suggestions.locator('.cast-suggestion[data-kind="decision"]').first()
      assert.match(await proposalRow.innerText(), /王掌柜 · 首次出场第 1 章 · 2 章有记录/u)
      await proposalRow.getByRole('button', { name: /检查定稿角色决策/u }).click()

      const groupDialog = page.getByRole('dialog', { name: '处理定稿角色：王掌柜' })
      await groupDialog.waitFor({ state: 'visible', timeout: 15_000 })
      await groupDialog.locator('.cast-group-chapter-item[data-chapter="1"]').waitFor({ state: 'visible', timeout: 10_000 })
      await groupDialog.locator('.cast-group-chapter-item[data-chapter="2"]').waitFor({ state: 'visible', timeout: 10_000 })
      const splitCardCount = await groupDialog.locator('.cast-group-chapter-item').count()
      assert.equal(splitCardCount, 2)
      await groupDialog.getByRole('button', { name: '以后再说', exact: true }).click()
      await groupDialog.waitFor({ state: 'hidden', timeout: 10_000 })

      await seedReferenceShelfDocument(context)
      await closeRunSheetIfOpen(page)

      await refs.open(page, 'knowledge')
      const shelves = page.getByRole('radiogroup', { name: '资料书架' })
      const referenceShelfButton = shelves.getByRole('radio', { name: /^拆书参考\s+\d+$/u })
      await referenceShelfButton.waitFor({ state: 'visible', timeout: 15_000 })
      await referenceShelfButton.click()
      await refs.knowledgeHelp(page).filter({ hasText: '拆书得来的参考档案与原文，写作、审稿、修稿都不引用' }).waitFor({ state: 'visible', timeout: 10_000 })
      const referenceDocs = await page.locator('.stage-kb-doc').allInnerTexts()
      assert.ok(referenceDocs.length >= 2)
      const refTextDoc = page.locator('.stage-kb-doc:not([data-testid^="kb-reference-archive-"])').first()
      await refTextDoc.click()
      await page.getByText('拆书参考 · 只保存要点，不保存原文', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
      await shoot('post156-kb-reference-shelf')

      await stage.openChapter(page, 3)
      await chapterView.prose(page).getByText('雾是从海面上一层一层爬上来的。').first().waitFor({ state: 'visible', timeout: 15_000 })
      await chapterView.prose(page).click()
      await page.keyboard.press('ControlOrMeta+F')
      const findPanel = stage.proseSearch(page)
      await findPanel.waitFor({ state: 'visible', timeout: 10_000 })
      const searchInput = findPanel.getByRole('textbox', { name: '查找', exact: true })
      await searchInput.fill('雾')
      await searchInput.press('Enter')
      const findStatus = findPanel.getByRole('status')
      await findStatus.filter({ hasText: /共 3 处/u }).waitFor({ state: 'visible', timeout: 10_000 })
      const matchText = (await findStatus.innerText()).trim()

      return {
        secretsVisible: true,
        splitCardCount,
        referenceDocs,
        findMatchStatus: matchText,
      }
    },
  },
}
