import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'

import { chooseProjectDirectoryGrant } from '../project-directory-grant.mjs'
import { FAKE_MODEL } from './fake-model.mjs'
import * as blueprint from './pages/blueprint.mjs'
import * as stage from './pages/stage.mjs'

const BOOK_NAME = '雾港密档复核'

async function seedW2FixBook(context) {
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
        gender: '',
        age: '',
        appearance: '',
        personality: '',
        background: '旧港潮汐记录测绘师。',
        abilities: '',
        motivation: '追查失踪海图。',
        relationships: [],
        arc: '',
        notes: '',
      },
      {
        characterId: `draft:${randomUUID()}`,
        name: '守塔人',
        role: 'antagonist',
        gender: '',
        age: '',
        appearance: '',
        personality: '',
        background: '北堤灯塔老人。',
        abilities: '',
        motivation: '掩盖密钥去向。',
        relationships: [],
        arc: '',
        notes: '',
      },
    ],
  }, projectPath, session)).success, true)

  const committedRoster = await invoke(page, 'db:character-roster-read', projectPath, session)
  const guardId = committedRoster.entries.find(entry => entry.name === '守塔人')?.characterId
  assert.ok(guardId)

  assert.equal((await invoke(page, 'db:story-secrets-save', [
    {
      id: 'sec-mole',
      title: '守塔人是黑潮会内鬼',
      truth: '守塔人早在三年前就把灯室备用密钥交给了黑潮会，林岚直到第 10 章才会察觉。',
      visibility: 'selected',
      knownByCharacterIds: [guardId],
      revealChapter: 10,
      revealedInFinalizedChapter: null,
    },
  ], projectPath, session)).success, true)

  assert.equal((await invoke(page, 'db:project-core-update', {
    coreOutline: '旧港海图失踪后，测绘师林岚排查北堤灯塔。',
    worldSetting: '旧港按潮期计时，灯室日志由港务局封存。',
    totalChapters: 10,
    wordsPerChapter: 3000,
  }, projectPath, session)).success, true)

  const chapters = [1, 2, 3, 4, 5, 6].map(chapterNumber => ({
    chapterNumber,
    title: `旧港第 ${chapterNumber} 章`,
    role: chapterNumber === 1 ? '开端' : '发展',
    purpose: `第 ${chapterNumber} 章推进北堤调查`,
    keyEvents: `第 ${chapterNumber} 章林岚记录潮汐表并追查线索。`,
    characters: ['林岚', '守塔人'],
    povCharacter: '林岚',
  }))
  for (const item of chapters) {
    assert.equal((await invoke(page, 'db:blueprint-upsert', item, projectPath, session)).success, true)
  }

  await reload()
  await stage.openFromLibrary(page, BOOK_NAME)
}

function installNoWarningRippleFakeHandler(fake) {
  fake.setScenarioRequestHandler((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return false
    void (async () => {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'))
      const content = JSON.stringify({
        chapters: [
          {
            chapterNumber: 1,
            reason: '补充灯室锁孔划痕细节，保持后续衔接平滑',
            patch: {
              keyEvents: '第 1 章林岚发现潮汐表缺页，并注意到灯室门锁有新划痕。',
            },
          },
          {
            chapterNumber: 2,
            reason: '让守塔人仅以旧规搪塞，不提前暴露内鬼身份',
            patch: {
              purpose: '第 2 章林岚试探守塔人口风并抄录值班表',
            },
          },
        ],
        downstreamImpactWarning: null,
      })
      if (body.stream !== true) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\n`)
      response.write('data: {"choices":[],"usage":{"prompt_tokens":260,"completion_tokens":110,"total_tokens":370}}\n\n')
      response.end('data: [DONE]\n\n')
    })()
    return true
  })
}

export const B19_W2FIX_SCENARIOS = {
  'b19-w2fix-all': {
    model: true,
    setup: seedW2FixBook,
    run: async ({ page, fake, shoot }) => {
      installNoWarningRippleFakeHandler(fake)
      const root = stage.root(page)

      await stage.stageButton(page, '设定').click()
      const secretsToggle = root.getByRole('button', { name: /故事秘密与信息差/ })
      await secretsToggle.waitFor({ state: 'visible', timeout: 15_000 })
      await secretsToggle.scrollIntoViewIfNeeded()
      await secretsToggle.click()
      await root.getByText('守塔人是黑潮会内鬼').waitFor({ state: 'visible', timeout: 10_000 })

      const deleteBtn = root.getByRole('button', { name: '删除秘密「守塔人是黑潮会内鬼」' })
      await deleteBtn.waitFor({ state: 'visible', timeout: 10_000 })
      await deleteBtn.click()
      const dialog = page.getByRole('dialog', { name: '删除这条故事秘密？' })
      await dialog.waitFor({ state: 'visible', timeout: 10_000 })
      await dialog.getByText('删除后无法恢复。').waitFor({ state: 'visible', timeout: 10_000 })
      await shoot('secrets-delete-confirm')

      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      await dialog.waitFor({ state: 'hidden', timeout: 10_000 })
      await root.getByText('守塔人是黑潮会内鬼').waitFor({ state: 'visible', timeout: 10_000 })

      await blueprint.open(page)
      await blueprint.planItem(page, 1).click()
      const toolbarRipple = root.getByRole('button', { name: '按指令局部微调…' })
      await toolbarRipple.waitFor({ state: 'visible', timeout: 15_000 })
      await toolbarRipple.click()

      const rippleDialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
      await rippleDialog.waitFor({ state: 'visible', timeout: 15_000 })
      await rippleDialog.getByLabel('起始章').selectOption('1')
      await rippleDialog.getByLabel('结束章').selectOption('2')
      await rippleDialog.getByRole('textbox', { name: '微调指令' }).fill('平滑补充前两章铺垫，不改变第 3 章起点')
      await rippleDialog.getByRole('button', { name: '生成微调预览' }).click()

      await rippleDialog.locator('.stage-ripple-next-bar').waitFor({ state: 'visible', timeout: 20_000 })
      const nextBatchCount = await rippleDialog.getByRole('button', { name: '顺延微调下一批' }).count()
      assert.equal(nextBatchCount, 1)
      await shoot('ripple-next-batch-no-warning')

      await rippleDialog.getByRole('button', { name: '顺延微调下一批' }).click()
      const shiftedStart = await rippleDialog.getByLabel('起始章').inputValue()
      assert.equal(shiftedStart, '3')
      await rippleDialog.getByRole('button', { name: '取消' }).click()

      return {
        deleteConfirmVisible: true,
        nextBatchBarVisible: true,
        nextBatchCount,
        shiftedStart,
      }
    },
  },
}
