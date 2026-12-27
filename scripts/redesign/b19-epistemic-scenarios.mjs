import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'

import { chooseProjectDirectoryGrant } from '../project-directory-grant.mjs'
import { FAKE_MODEL } from './fake-model.mjs'
import * as blueprint from './pages/blueprint.mjs'
import * as stage from './pages/stage.mjs'

const BOOK_NAME = '雾港密档'

async function seedZeroFinalizedBook(context) {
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
        motivation: '追查失踪的灯室海图。',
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
        background: '在北堤灯塔值守二十年的老人。',
        abilities: '',
        motivation: '掩盖灯室备用密钥去向。',
        relationships: [],
        arc: '',
        notes: '',
      },
    ],
  }, projectPath, session)).success, true)

  assert.equal((await invoke(page, 'db:project-core-update', {
    coreOutline: '旧港海图失踪后，测绘师林岚在连日大雾中排查北堤灯塔。',
    worldSetting: '旧港按潮期计时，灯室日志由港务局封存。',
    totalChapters: 12,
    wordsPerChapter: 3000,
  }, projectPath, session)).success, true)

  const chapters = [
    {
      chapterNumber: 1,
      title: '旧港浓雾',
      role: '开端',
      purpose: '引出失踪的灯室海图与北堤禁令',
      keyEvents: '林岚在港务局发现海图编号缺页，决定夜探北堤灯塔。',
      characters: ['林岚'],
      povCharacter: '林岚',
    },
    {
      chapterNumber: 2,
      title: '北堤对质',
      role: '发展',
      purpose: '林岚初探灯室并试探守塔人口风',
      keyEvents: '林岚在北堤查验灯室日志，突然当面指认守塔人早已将密钥交给黑潮会。',
      characters: ['林岚', '守塔人'],
      povCharacter: '林岚',
      mustAvoid: '不要提前揭晓守塔人是内鬼',
    },
    {
      chapterNumber: 3,
      title: '潮汐暗格',
      role: '推进',
      purpose: '发现灯室底层暗格里的半张旧船票',
      keyEvents: '林岚避开守塔人巡夜，在潮汐钟后摸到暗格线索。',
      characters: ['林岚', '守塔人'],
      povCharacter: '林岚',
    },
    {
      chapterNumber: 4,
      title: '黑潮暗号',
      role: '升级',
      purpose: '追查旧船票指向的码头联络人',
      keyEvents: '林岚在旧码头截获密信，察觉灯塔内部有人通风报信。',
      characters: ['林岚'],
      povCharacter: '林岚',
    },
  ]
  for (const item of chapters) {
    assert.equal((await invoke(page, 'db:blueprint-upsert', item, projectPath, session)).success, true)
  }

  await reload()
  await stage.openFromLibrary(page, BOOK_NAME)
}

function installEpistemicFakeHandler(fake) {
  const observedPrompts = []
  fake.setScenarioRequestHandler((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return false
    void (async () => {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'))
      const prompt = (body.messages ?? [])
        .map(message => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)))
        .join('\n')
      observedPrompts.push(prompt)
      const secretMatch = /"id":"(secret:[^"]+)"/u.exec(prompt)
      if (!secretMatch || !prompt.includes('守塔人是黑潮会内鬼') || !prompt.includes('"target":"守塔人"')) {
        response.writeHead(500, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'Missing saved story_secret node or visibility scope in prompt' } }))
        return
      }
      const citedId = secretMatch[1]
      const content = JSON.stringify({
        findings: [{
          chapterNumber: 2,
          eventIds: [citedId],
          category: 'epistemic_leak',
          issue: '第 2 章让不知情的林岚提前说破守塔人将密钥交给黑潮会。',
          suggestion: '改为林岚只注意到灯室锁孔有新划痕，保留内鬼真相至第 10 章再揭晓。',
        }],
      })
      if (body.stream !== true) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\n`)
      response.write('data: {"choices":[],"usage":{"prompt_tokens":280,"completion_tokens":90,"total_tokens":370}}\n\n')
      response.end('data: [DONE]\n\n')
    })()
    return true
  })
  return observedPrompts
}

export const B19_EPISTEMIC_SCENARIOS = {
  'b19-epistemic-all': {
    model: true,
    setup: seedZeroFinalizedBook,
    run: async ({ page, fake, shoot }) => {
      const observedPrompts = installEpistemicFakeHandler(fake)
      const root = stage.root(page)

      await stage.stageButton(page, '设定').click()
      const secretsCard = root.locator('.stage-setup-secrets-card')
      await secretsCard.waitFor({ state: 'visible', timeout: 15_000 })
      await secretsCard.scrollIntoViewIfNeeded()

      await secretsCard.getByRole('button', { name: '添加秘密…' }).click()
      const secretDialog = page.getByRole('dialog', { name: '添加故事秘密' })
      await secretDialog.waitFor({ state: 'visible', timeout: 15_000 })
      await secretDialog.getByRole('textbox', { name: '秘密标题' }).fill('守塔人是黑潮会内鬼')
      await secretDialog.getByRole('textbox', { name: '真相' }).fill('守塔人早在三年前就把灯室备用密钥交给了黑潮会，林岚直到第 10 章才会察觉。')
      await secretDialog.getByRole('radio', { name: /只有部分角色知道/ }).check()
      await secretDialog.locator('label.pi-check', { hasText: '守塔人' }).click()
      await secretDialog.getByLabel(/计划第几章揭晓/).fill('10')
      await secretDialog.getByRole('button', { name: '保存秘密', exact: true }).click()
      await secretDialog.waitFor({ state: 'hidden', timeout: 15_000 })
      await secretsCard.getByText('守塔人是黑潮会内鬼').waitFor({ state: 'visible', timeout: 15_000 })
      await secretsCard.scrollIntoViewIfNeeded()
      await shoot('b19-epistemic-1-setup')

      await blueprint.open(page)
      await blueprint.planItem(page, 2).click()
      const aiCheckBtn = root.getByRole('button', { name: 'AI 检查', exact: true })
      await aiCheckBtn.waitFor({ state: 'visible', timeout: 15_000 })
      assert.equal(await aiCheckBtn.isDisabled(), false)
      await aiCheckBtn.click()
      await root.getByText('视角越界').waitFor({ state: 'visible', timeout: 20_000 })
      await root.getByText('第 2 章让不知情的林岚提前说破守塔人将密钥交给黑潮会。').waitFor({ state: 'visible', timeout: 10_000 })
      assert.ok(observedPrompts.some(prompt => prompt.includes('守塔人是黑潮会内鬼') && prompt.includes('"target":"守塔人"')))
      await shoot('b19-epistemic-2-check')

      await root.getByRole('button', { name: '带入微调…' }).click()
      const rippleDialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
      await rippleDialog.waitFor({ state: 'visible', timeout: 15_000 })
      const prefilledInstruction = await rippleDialog.getByRole('textbox', { name: '微调指令' }).inputValue()
      assert.ok(prefilledInstruction.includes('第 2 章'))
      assert.ok(prefilledInstruction.includes('守塔人'))
      await shoot('b19-epistemic-3-ripple')

      await rippleDialog.getByRole('button', { name: '取消' }).click()
      await rippleDialog.waitFor({ state: 'hidden', timeout: 10_000 })

      return {
        secretSaved: true,
        zeroFinalizedAiCheckEnabled: true,
        epistemicLeakRendered: true,
        prefilledInstruction,
      }
    },
  },
}
