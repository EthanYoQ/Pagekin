import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { chooseProjectDirectoryGrant } from '../project-directory-grant.mjs'
import * as blueprint from './pages/blueprint.mjs'
import * as chapterView from './pages/chapter-view.mjs'
import * as refs from './pages/refs.mjs'
import * as stage from './pages/stage.mjs'
import { uiSession } from './opened-session.mjs'
import { assertAutomaticAcceptanceProfile, expectedExtractionWireDirective, resolveRealProviderConfig } from './real-model.mjs'
import { openChapter, reviewReviseMerge, seedBook, writeChapter } from './real-scenarios.mjs'
import { afterIpc } from './scenarios.mjs'
import { STAGE_SAMPLE } from './stage-sample.mjs'

const MODEL_WAIT = 10 * 60_000

const PROTECTED_SECRET_KEYWORDS = Object.freeze([
  '守塔人是黑潮会内鬼',
  '黑潮会内鬼',
  '黑潮会',
  '灯室备用密钥',
])

const resolvedGenerationModel = () => resolveRealProviderConfig().generationModel

const findSecretLeaks = content => PROTECTED_SECRET_KEYWORDS.filter(keyword => content.includes(keyword))

async function seedSecretAndKeeper(context) {
  await seedBook(context, {
    finalized: [1],
    characters: [
      {
        name: '守塔人',
        role: 'antagonist',
        personality: '沉默寡言、防备心强',
        background: '在北堤灯塔值守二十年的老人。',
        motivation: '掩盖灯室备用密钥去向。',
      },
    ],
  })
  const session = await uiSession(context.app)
  const roster = await context.invoke(context.page, 'db:character-roster-read', session.projectPath, session)
  const keeper = roster.entries.find(entry => entry.name === '守塔人')
  assert.ok(keeper?.characterId, '应存在守塔人角色记录')
  const savedSecrets = await context.invoke(
    context.page,
    'db:story-secrets-save',
    [
      {
        id: `secret:${randomUUID()}`,
        title: '守塔人是黑潮会内鬼',
        truth: '守塔人三年前已将灯室备用密钥交给黑潮会，林岚直到第 10 章才会察觉。',
        visibility: 'selected',
        knownByCharacterIds: [keeper.characterId],
        revealChapter: 10,
        revealedInFinalizedChapter: null,
      },
    ],
    session.projectPath,
    session,
  )
  assert.equal(savedSecrets.success, true)

  const ch2 = await context.invoke(context.page, 'db:blueprint-get', 2, session.projectPath, session)
  assert.equal(
    (await context.invoke(
      context.page,
      'db:blueprint-upsert',
      {
        ...ch2,
        title: '北堤对质',
        keyEvents: '林岚在北堤查验灯室日志，突然当面指认守塔人早已将备用密钥交给黑潮会。',
        characters: ['林岚', '守塔人'],
        povCharacter: '林岚',
        mustAvoid: '不要提前揭晓守塔人是内鬼',
      },
      session.projectPath,
      session,
    )).success,
    true,
  )
  await context.reload()
  await stage.openFromLibrary(context.page, STAGE_SAMPLE.name)
}

const watchDiscovery = page => page.evaluate(() => {
  window.__driveProbePhases = []
  window.aiNovelAPI.on('llm:reasoning-auto-probe-updated', ({ modelId, phase }) => {
    if (modelId === 'realtest-generation') window.__driveProbePhases.push(phase)
  })
})

async function storedGenerationModel({ page, invoke }) {
  const models = await invoke(page, 'llm:list-models')
  return models.find(model => model.id === 'realtest-generation')
}

async function storedProbe(context) {
  return (await storedGenerationModel(context))?.reasoningAutoProbe
}

async function generateCover({ page, invoke }, { projectId, projectPath }) {
  const opened = await invoke(page, 'project:open', projectPath, randomUUID(), null)
  assert.ok(opened.success, '无法打开封面验收作品')
  const session = { projectId, projectPath, leaseId: opened.project.sessionLease }
  const started = Date.now()
  const result = await invoke(page, 'book-cover:generate-ai', { route: 'route-b' }, session)
  const elapsed = Date.now() - started
  assert.ok(result.success, `封面生成失败：${result.failure?.code}`)
  assert.ok(result.route === 'route-b' && result.draft?.kind === 'route-b' && result.modelId === 'realtest-generation',
    '默认模型未返回有效的纸墨封面')
  return elapsed
}

const generationRequests = app => app.evaluate(() => globalThis.__driveModelRequests
  .filter(({ path }) => /(?:\/chat\/completions|:generateContent|:streamGenerateContent)$/.test(path))
  .map(({ path, status, ms, wireDirective }) => ({ path, status, ms, wireDirective })))

async function verifyAutomaticReasoning(context) {
  const { app, page, roots, invoke } = context
  const { provider, generationModel: modelName } = resolveRealProviderConfig()
  const grant = await chooseProjectDirectoryGrant(app, page, roots.projects)
  const project = await invoke(page, 'project:create', {
    parentGrantId: grant.grantId, name: STAGE_SAMPLE.name, genre: '悬疑', targetAudience: '成年读者', writingLanguage: 'zh-CN',
  }, randomUUID(), null)
  assert.ok(project.success, '无法创建封面验收作品')
  const coldCoverMs = await generateCover(context, project)
  const phases = await page.evaluate(() => window.__driveProbePhases)
  assert.ok(phases.includes('running'), '未观察到自动探测，请选用没有预设映射的模型')
  await page.waitForFunction(() => window.__driveProbePhases.at(-1) !== 'running', null, { timeout: MODEL_WAIT })
  const probe = await storedProbe(context)
  assert.ok(probe?.version === 2 && probe.probedAt, '未保存自动探测结果')
  assert.ok(probe.status === 'probed' ? probe.mapping : ['non-reasoning', 'uncontrollable', 'unobservable'].includes(probe.status),
    '自动探测状态或映射无效')
  assert.deepEqual(await page.evaluate(() => window.__driveProbePhases), ['running', probe.status], '冷启动应只探测一次')
  const requestsBeforeRestart = await generationRequests(app)
  assert.ok(requestsBeforeRestart.length >= 2, '缺少冷启动探测或封面请求')

  await context.restart()
  await watchDiscovery(context.page)
  assert.ok(isDeepStrictEqual(await storedProbe(context), probe), '重启后自动探测缓存丢失或变化')
  const warmCoverMs = await generateCover(context, project)
  const storedAfterWarm = await storedGenerationModel(context)
  assert.ok(isDeepStrictEqual(storedAfterWarm?.reasoningAutoProbe, probe), '再次生成封面后自动探测缓存变化')
  assert.deepEqual(await context.page.evaluate(() => window.__driveProbePhases), [], '重启后重复探测')
  const requestsAfterRestart = await generationRequests(context.app)
  assert.equal(requestsAfterRestart.length, 1, '重启后应只发送一次封面请求')
  assert.equal(requestsAfterRestart[0].status, 200)
  const { wireDirective } = requestsAfterRestart[0]
  if (probe.mapping) {
    const expected = expectedExtractionWireDirective(probe.mapping)
    assert.ok(expected !== 'none', '已学到的映射未解析出封面阶段的思考指令')
    assert.equal(wireDirective, expected, `封面请求指令与已学到的映射不符：预期 ${expected}，实际 ${wireDirective}`)
  }
  return {
    provider, modelName, autoProbeStatus: probe.status, autoProbeVersion: probe.version, learnedMapping: probe.mapping ?? null,
    coldCoverMs, warmCoverMs, requestsBeforeRestart, requestsAfterRestart,
  }
}

export const REAL_POST156_SCENARIOS = {
  'real-auto-reasoning': {
    real: true,
    setup: async context => {
      await watchDiscovery(context.page)
      await context.installRealModels(undefined, {}, assertAutomaticAcceptanceProfile)
    },
    run: verifyAutomaticReasoning,
  },
  'real-post156-blueprint-ripple': {
    real: true,
    setup: seedSecretAndKeeper,
    run: async context => {
      const { page, shoot } = context
      const root = stage.root(page)
      const session = await uiSession(context.app)

      await blueprint.open(page)
      await blueprint.planItem(page, 2).click()

      const aiCheckButton = root.getByRole('button', { name: 'AI 检查', exact: true })
      const aiCheckingButton = root.getByRole('button', { name: '检查中…', exact: true })
      await aiCheckButton.waitFor({ state: 'visible', timeout: 15_000 })
      await aiCheckButton.click()
      await aiCheckingButton.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {})
      await aiCheckingButton.waitFor({ state: 'hidden', timeout: MODEL_WAIT })
      await aiCheckButton.waitFor({ state: 'visible', timeout: 15_000 })

      const aiSummaryNotice = root.locator('.pi-notice').first()
      await aiSummaryNotice.waitFor({ state: 'visible', timeout: 15_000 })
      const aiSummaryText = (await aiSummaryNotice.innerText()).trim()
      const aiCheckSucceeded = (
        aiSummaryText.includes('没发现和时间线矛盾的地方')
        || aiSummaryText.includes('这些章和时间线矛盾')
        || aiSummaryText.includes('未发现新的时间线矛盾')
        || aiSummaryText.includes('条结论没依据，未显示')
      )
      assert.equal(aiCheckSucceeded, true, `AI 检查未正常完成：${aiSummaryText}`)
      await shoot('real-post156-blueprint-check')

      const beforeByChapter = new Map([
        [2, JSON.stringify(await context.invoke(page, 'db:blueprint-get', 2, session.projectPath, session))],
        [3, JSON.stringify(await context.invoke(page, 'db:blueprint-get', 3, session.projectPath, session))],
      ])

      await blueprint.pageMenu(page, '按指令微调多章…')
      const rippleDialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
      await rippleDialog.waitFor({ state: 'visible', timeout: 15_000 })
      await rippleDialog.getByLabel('起始章').selectOption('2')
      await rippleDialog.getByLabel('结束章').selectOption('3')
      await rippleDialog.getByRole('textbox', { name: '微调指令' }).fill(
        '把第 2 章改为林岚只注意到灯室锁孔有新划痕，不揭破守塔人是内鬼，并在第 3 章延后线索铺垫。',
      )
      await shoot('real-post156-ripple-config')

      await rippleDialog.getByRole('button', { name: '生成预览', exact: true }).click()
      const previewList = rippleDialog.locator('.stage-ripple-list')
      const noChangesNotice = rippleDialog.getByText('本区间无需改动')
      const allDiscardedNotice = rippleDialog.getByText('AI 返回了无效或受保护的改动，已全部忽略')
      const errorNotice = rippleDialog.locator('.stage-ripple-error[role="alert"], .pi-notice[data-tone="danger"]')
      await previewList.or(noChangesNotice).or(allDiscardedNotice).or(errorNotice).first().waitFor({
        state: 'visible',
        timeout: MODEL_WAIT,
      })
      await shoot('real-post156-ripple-preview')

      if (await errorNotice.isVisible()) {
        assert.fail(`蓝图局部微调生成失败：${(await errorNotice.first().innerText()).trim()}`)
      }

      const proposalCount = await rippleDialog.locator('.stage-ripple-card').count()
      const previewOutcome = proposalCount > 0
        ? 'proposals'
        : ((await allDiscardedNotice.isVisible()) ? 'all-discarded' : 'no-changes')
      assert.ok(proposalCount > 0, `预期生成可写入的蓝图微调提案，实际结果：${previewOutcome}`)

      const applyBtn = rippleDialog.getByRole('button', { name: /^写入已选的 \d+ 章$/ })
      await applyBtn.waitFor({ state: 'visible', timeout: 10_000 })
      await applyBtn.click()

      await page.waitForFunction(
        expected => {
          const dialog = document.querySelector('[role="dialog"]')
          if (!dialog) return false
          if (dialog.querySelector('.stage-ripple-error[role="alert"], .pi-notice[data-tone="danger"]')) return true
          const cards = [...dialog.querySelectorAll('.stage-ripple-card')]
          return cards.length === expected && cards.every(card => card.getAttribute('data-status') !== 'pending')
        },
        proposalCount,
        { timeout: 30_000, polling: 200 },
      )

      if (await errorNotice.isVisible()) {
        assert.fail(`蓝图局部微调写入失败：${(await errorNotice.first().innerText()).trim()}`)
      }
      const staleCount = await rippleDialog.locator('.stage-ripple-card[data-status="stale"]').count()
      assert.equal(staleCount, 0, '应用提案时不应出现版本冲突')
      const acceptedCount = await rippleDialog.locator('.stage-ripple-card[data-status="accepted"]').count()
      assert.equal(acceptedCount, proposalCount, '所有已选章节提案应全部确认写入')

      let persistedChanged = false
      for (const [chapterNumber, beforeJson] of beforeByChapter.entries()) {
        const afterJson = JSON.stringify(await context.invoke(page, 'db:blueprint-get', chapterNumber, session.projectPath, session))
        if (afterJson !== beforeJson) persistedChanged = true
      }
      assert.equal(persistedChanged, true, '确认写入后数据库中的蓝图应已更新')

      const applied = proposalCount > 0 && acceptedCount === proposalCount && persistedChanged
      assert.equal(applied, true, '蓝图局部微调必须实际完成写入')
      await rippleDialog.getByRole('button', { name: '取消', exact: true }).click()
      await rippleDialog.waitFor({ state: 'hidden', timeout: 10_000 })

      return {
        model: resolvedGenerationModel(),
        aiSummaryText,
        previewOutcome,
        proposalCount,
        acceptedCount,
        persistedChanged,
        applied,
      }
    },
  },

  'real-post156-cover-and-skills': {
    real: true,
    setup: context => seedBook(context, { finalized: [1] }),
    run: async context => {
      const { page, shoot } = context

      await stage.showLibrary(page)
      await page.getByRole('button', { name: '设置封面…' }).click()
      const coverDialog = page.getByRole('dialog', { name: /设置《.*》封面/ })
      await coverDialog.waitFor({ state: 'visible', timeout: 15_000 })

      await coverDialog.getByRole('button', { name: 'AI 生成装帧方案', exact: true }).click()
      const okNotice = coverDialog.locator('.pi-notice[data-tone="ok"]')
      const errNotice = coverDialog.locator('.pi-notice[data-tone="danger"]')
      await okNotice.or(errNotice).first().waitFor({ state: 'visible', timeout: MODEL_WAIT })
      if (await errNotice.isVisible()) {
        assert.fail(`AI 生成装帧方案失败：${(await errNotice.first().innerText()).trim()}`)
      }
      await shoot('real-post156-cover-dialog')

      await coverDialog.getByRole('button', { name: '保存封面', exact: true }).click()
      await coverDialog.waitFor({ state: 'hidden', timeout: 15_000 })
      await page.locator('.stage-book-cover--route-b').first().waitFor({ state: 'visible', timeout: 15_000 })

      await stage.openSettings(page)
      await stage.showSettingsPage(page, '写作 Skills')
      const library = page.getByRole('region', { name: 'Skill 库' })
      await library.waitFor({ state: 'visible', timeout: 15_000 })
      await page.getByLabel('AI 审稿 Skill').selectOption('builtin:ai-trace-review')
      await library.getByText(/已用于 AI 审稿/).first().waitFor({ state: 'visible', timeout: 10_000 })
      await shoot('real-post156-writing-skills')

      await library.getByRole('button', { name: '查看 AI 写作痕迹审阅', exact: true }).click()
      const viewer = page.getByRole('dialog')
      await viewer.waitFor({ state: 'visible', timeout: 10_000 })
      const viewerHasContent = (await viewer.innerText()).includes('机械重复')
      assert.equal(viewerHasContent, true)
      await page.keyboard.press('Escape')

      return {
        model: resolvedGenerationModel(),
        coverSaved: true,
        skillBound: 'builtin:ai-trace-review',
        viewerHasContent,
      }
    },
  },

  'real-post156-story-secrets-chapter': {
    real: true,
    setup: async context => {
      await seedBook(context, {
        finalized: [1, 2],
        characters: [
          {
            name: '守塔人',
            role: 'antagonist',
            personality: '沉默寡言',
            background: '在北堤灯塔值守二十年的老人。',
            motivation: '掩盖灯室备用密钥去向。',
          },
        ],
      })
      const session = await uiSession(context.app)
      const roster = await context.invoke(context.page, 'db:character-roster-read', session.projectPath, session)
      const keeper = roster.entries.find(entry => entry.name === '守塔人')
      assert.ok(keeper?.characterId)
      assert.equal(
        (await context.invoke(
          context.page,
          'db:story-secrets-save',
          [
            {
              id: `secret:${randomUUID()}`,
              title: '守塔人是黑潮会内鬼',
              truth: '守塔人三年前将灯室备用密钥交给黑潮会，林岚目前毫不知情。',
              visibility: 'selected',
              knownByCharacterIds: [keeper.characterId],
              revealChapter: 10,
              revealedInFinalizedChapter: null,
            },
          ],
          session.projectPath,
          session,
        )).success,
        true,
      )
      await context.reload()
      await stage.openFromLibrary(context.page, STAGE_SAMPLE.name)
    },
    run: async context => {
      const { page, shoot } = context
      const confirmations = []

      const write = await writeChapter(context, 3, confirmations)
      assert.ok(write.units > 0, '第 3 章应写出正文')
      const session = await uiSession(context.app)
      const initialSaved = await chapterView.savedDraft(context, session, 3)
      const initialLeaks = findSecretLeaks(initialSaved.content)
      assert.deepEqual(initialLeaks, [], `初稿泄露了受保护的故事秘密：${initialLeaks.join('、')}`)

      const review = await reviewReviseMerge(page, 3, confirmations)
      const revisedSaved = await chapterView.savedDraft(context, session, 3)
      const revisedLeaks = findSecretLeaks(revisedSaved.content)
      assert.deepEqual(revisedLeaks, [], `修稿并合入后泄露了受保护的故事秘密：${revisedLeaks.join('、')}`)

      await openChapter(page, 3)
      await shoot('real-post156-chapter-review')

      await afterIpc(context.app, page, 'kb:get-vector-rebuild-status', () => refs.open(page, 'knowledge'))
      await page.getByRole('heading', { name: '知识库', exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
      await page.getByRole('heading', { name: '知识库里还没有资料', exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const kbStatus = await context.invoke(page, 'kb:get-vector-rebuild-status', session.projectPath, session)
      const expectsEmbedding = resolveRealProviderConfig().embeddingModel !== null
      assert.equal(kbStatus?.embeddingConfigured, expectsEmbedding, `知识库检索模型状态不符预期：${JSON.stringify(kbStatus)}`)
      if (expectsEmbedding) {
        await page.getByText('可以按字词查找。', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
      } else {
        await page.getByText('可以按字词查找。配置检索模型后，还能按意思查找。').waitFor({ state: 'visible', timeout: 15_000 })
      }
      assert.equal(await page.getByText('读取知识库失败', { exact: true }).count(), 0, '知识库页不应显示读取失败提示')
      await shoot('real-post156-knowledge-shelf')

      return {
        model: resolvedGenerationModel(),
        writtenUnits: write.units,
        leakedSecret: false,
        initialLeaks,
        revisedLeaks,
        reviewIssues: review.reviewIssues,
        confirmations,
      }
    },
  },
}
