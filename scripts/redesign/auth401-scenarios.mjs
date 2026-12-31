import assert from 'node:assert/strict'

import * as blueprint from './pages/blueprint.mjs'
import * as chapterView from './pages/chapter-view.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import { FAKE_MODEL, FIXTURE_PROSE } from './fake-model.mjs'
import { seedBook } from './real-scenarios.mjs'
import { firstLine, seedStageSample } from './scenarios.mjs'

export const deleteChapter3Drafts = async ({ page, invoke, path: projectPath, session }) => {
  for (const draft of await invoke(page, 'db:draft-list', 3, projectPath, session)) {
    assert.equal((await invoke(page, 'db:draft-delete', draft.id, projectPath, session)).success, true)
  }
}
const setup = context => seedStageSample(context, { landOnChapter3: false, beforeReload: deleteChapter3Drafts })

const chatKinds = (fake, before) => fake.requests.slice(before).filter(kind => kind !== 'embedding' && kind !== 'models')
const SESSION_SETTLE_MS = 300
const expectedSessionChats = new WeakMap()

export function assertNoSpuriousAuthRetries({ observed, expected, label }) {
  assert.equal(
    observed.length,
    expected.length,
    `${label} 会话结束时检测到额外重试请求：期望 ${expected.length} 次（${expected.join('、')}），实际 ${observed.length} 次（${observed.join('、')}）`,
  )
  assert.deepEqual(observed, expected, `${label} 会话结束请求序列不一致`)
}

async function writeAndReadFailure(page) {
  await blueprint.open(page)
  await blueprint.writeNext(page)
  await runSheet.waitUntilOpen(page)
  const notice = runSheet.lastRun(page).locator('.pi-notice[data-tone="danger"]')
  await notice.waitFor({ state: 'visible', timeout: 90_000 })
  return (await notice.innerText()).trim()
}

function assertKeyCopy(shown) {
  assert.match(shown, /API Key 无效或没余额/u, '说明是密钥或余额问题')
  assert.match(shown, /「设置 → AI 模型」/u, '指向设置里改密钥')
  assert.doesNotMatch(shown, /没有返回完整结果|模型未返回可见内容|AI 未正常完成生成|Invalid token|balance|20015|30001/u, '不再显示笼统原因，也不露响应正文')
}

function assertBalanceCopy(shown) {
  assert.match(shown, /余额或额度不足，请充值或换一个 API Key。/u, '说明是余额或额度不足')
  assert.doesNotMatch(shown, /没有返回完整结果|模型未返回可见内容|AI 未正常完成生成|Invalid token|balance|20015|30001/u, '不再显示笼统原因，也不露响应正文')
}

const INVALID_REAL_KEY = 'sk-pagekin-drive-invalid-key'

async function seedWithInvalidKey(context) {
  const installRealModels = context.installRealModels
  context.installRealModels = () => installRealModels(INVALID_REAL_KEY, {}, undefined, { deferAutoProbe: true })
  try { await seedBook(context) } finally { context.installRealModels = installRealModels }
}

const chatStatuses = async app => (await app.evaluate(() => globalThis.__driveModelRequests))
  .filter(entry => entry.path.endsWith('/chat/completions')).map(entry => entry.status)

const chatAttemptCount = async app => (await app.evaluate(() => Array.isArray(globalThis.__driveModelAttempts) ? globalThis.__driveModelAttempts : []))
  .filter(entry => entry.path.endsWith('/chat/completions')).length

async function saveKey(page, invoke, apiKey) {
  const model = (await invoke(page, 'llm:list-models')).find(item => item.id === FAKE_MODEL.id)
  assert.ok(model, '夹具模型在')
  const saved = await page.evaluate(({ model, apiKey }) => new Promise(resolve => {
    let sawRunning = false
    let saveResult = null
    const finish = () => { off(); resolve(saveResult) }
    const off = window.aiNovelAPI.on('llm:reasoning-auto-probe-updated', ({ modelId, phase }) => {
      if (modelId !== model.id) return
      if (phase === 'running') { sawRunning = true; return }
      if (sawRunning) finish()
    })
    void window.aiNovelAPI.invoke('llm:save-model', { ...model, apiKey }).then(result => {
      saveResult = result
      if (!result?.success) { finish(); return }
      setTimeout(() => { if (!sawRunning) finish() }, 100)
    })
  }), { model, apiKey })
  assert.equal(saved?.success, true)
}

export const AUTH401_SCENARIOS = {
  'real-auth401-invalid-key': { real: true, setup: seedWithInvalidKey, run: async context => {
    const { app, page, shoot } = context
    const before = (await chatStatuses(app)).length
    const attemptsBefore = await chatAttemptCount(app)
    assert.equal(before, 0, '跳过测通保存后写稿前不应提前发探测请求')
    assert.equal(attemptsBefore, 0, '跳过测通保存后写稿前不应发起探测请求')
    const shown = await writeAndReadFailure(page)
    await shoot('real-auth401-invalid-key')
    assertKeyCopy(shown)
    const statuses = (await chatStatuses(app)).slice(before)
    assert.deepEqual(statuses, [401], `硅基流动只回一次 401，不自动重发：${statuses.join('、')}`)
    assert.equal((await chatAttemptCount(app)) - attemptsBefore, 1, '硅基流动只发起一次写稿请求')
    expectedSessionChats.set(context, { before, attemptsBefore, expected: [401] })
    context.onCleanup?.(async () => {
      const observed = (await chatStatuses(context.app)).slice(before)
      assertNoSpuriousAuthRetries({ observed, expected: [401], label: 'real-auth401-invalid-key(teardown)' })
      assert.equal((await chatAttemptCount(context.app)) - attemptsBefore, 1, 'real-auth401-invalid-key(teardown) 检测到在途额外重试请求')
    })
    return { shown, statuses }
  }, after: async context => {
    const guard = expectedSessionChats.get(context)
    assert.ok(guard, '缺少 real-auth401-invalid-key 会话请求基线')
    await context.page.waitForTimeout(SESSION_SETTLE_MS)
    const observed = (await chatStatuses(context.app)).slice(guard.before)
    assertNoSpuriousAuthRetries({ observed, expected: guard.expected, label: 'real-auth401-invalid-key' })
    assert.equal((await chatAttemptCount(context.app)) - guard.attemptsBefore, guard.expected.length, 'real-auth401-invalid-key 检测到在途额外重试请求')
  } },
  'auth401-draft': { model: true, setup, run: async context => {
    const { page, fake, shoot } = context
    fake.setScenarioRequestHandler((request, response) => {
      if (request.url !== '/v1/chat/completions') return false
      fake.requests.push('chat-401')
      response.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 20015, message: 'Invalid token', data: null }))
      return true
    })
    const before = fake.requests.length
    const shown = await writeAndReadFailure(page)
    await shoot('auth401-draft')
    assertKeyCopy(shown)
    const chats = chatKinds(fake, before)
    assert.deepEqual(chats, ['chat-401'], `密钥被拒后不自动重发：${chats.join('、')}`)
    expectedSessionChats.set(context, { before, expected: ['chat-401'] })
    context.onCleanup?.(() => {
      const observed = chatKinds(context.fake, before)
      assertNoSpuriousAuthRetries({ observed, expected: ['chat-401'], label: 'auth401-draft(teardown)' })
    })
    return { shown, chats }
  }, after: async context => {
    const guard = expectedSessionChats.get(context)
    assert.ok(guard, '缺少 auth401-draft 会话请求基线')
    await context.page.waitForTimeout(SESSION_SETTLE_MS)
    const observed = chatKinds(context.fake, guard.before)
    assertNoSpuriousAuthRetries({ observed, expected: guard.expected, label: 'auth401-draft' })
  } },
  'auth403-fix-key': { model: true, setup, run: async context => {
    const { page, fake, invoke, shoot } = context
    fake.setScenarioRequestHandler((request, response) => {
      if (request.url !== '/v1/chat/completions' || request.headers.authorization === `Bearer ${FAKE_MODEL.apiKey}`) return false
      fake.requests.push('chat-403')
      response.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 30001, message: 'Sorry, your account balance is insufficient', data: null }))
      return true
    })
    await saveKey(page, invoke, 'drive-wrong-key')
    const before = fake.requests.length
    const shown = await writeAndReadFailure(page)
    await shoot('auth403-fix-key-rejected')
    assertBalanceCopy(shown)
    const rejected = chatKinds(fake, before)
    assert.deepEqual(rejected, ['chat-403'], `密钥被拒后不自动重发：${rejected.join('、')}`)
    await saveKey(page, invoke, FAKE_MODEL.apiKey)
    const retried = fake.requests.length
    await blueprint.open(page)
    await blueprint.writeNext(page)
    await runSheet.waitForRunDone(page)
    await chapterView.prose(page).getByText(firstLine(FIXTURE_PROSE)).first().waitFor({ state: 'visible', timeout: 30_000 })
    const chats = chatKinds(fake, retried)
    assert.deepEqual(chats, ['outline', 'prose'], `改回正确 Key 后重写一次成功：${chats.join('、')}`)
    await shoot('auth403-fix-key-written')
    expectedSessionChats.set(context, { before, expected: ['chat-403', 'outline', 'prose'] })
    context.onCleanup?.(() => {
      const observed = chatKinds(context.fake, before)
      assertNoSpuriousAuthRetries({ observed, expected: ['chat-403', 'outline', 'prose'], label: 'auth403-fix-key(teardown)' })
    })
    return { shown, rejected, chats }
  }, after: async context => {
    const guard = expectedSessionChats.get(context)
    assert.ok(guard, '缺少 auth403-fix-key 会话请求基线')
    await context.page.waitForTimeout(SESSION_SETTLE_MS)
    const observed = chatKinds(context.fake, guard.before)
    assertNoSpuriousAuthRetries({ observed, expected: guard.expected, label: 'auth403-fix-key' })
  } },
}
