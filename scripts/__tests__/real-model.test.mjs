import assert from 'node:assert/strict'
import { afterEach, it, vi } from 'vitest'
import { assertAutomaticAcceptanceProfile, expectedExtractionWireDirective, fetchRoute, guardFetch, realModelProfiles, resolveRealProviderConfig } from '../redesign/real-model.mjs'
import { finishRealSession, installRealModels, parseArgs } from '../redesign/drive.mjs'
import { REAL_POST156_SCENARIOS } from '../redesign/real-post156-scenarios.mjs'

vi.mock('playwright', () => ({ _electron: { launch: () => assert.fail('禁止启动 Electron') } }))
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('保留硅基流动默认值和原有变量，新变量优先且配置不含凭据', () => {
  assert.deepEqual(resolveRealProviderConfig({}), {
    provider: 'siliconflow', protocol: 'openai', origin: 'https://api.siliconflow.cn', baseUrl: 'https://api.siliconflow.cn/v1',
    pathPrefix: '/v1/', generationModel: 'deepseek-ai/DeepSeek-V4.1-Flash', embeddingModel: 'BAAI/bge-m3', apiKeyEnv: 'SILICONFLOW_API_KEY',
  })
  const env = { SILICONFLOW_GENERATION_MODEL: ' legacy ', SILICONFLOW_REASONING_OVERRIDE: 'high', REAL_API_KEY: ' ' }
  assert.equal(realModelProfiles('fixture', undefined, env).generation.modelName, 'legacy')
  assert.equal(realModelProfiles('fixture', undefined, env).generation.reasoningOverride, 'high')
  const both = { ...env, REAL_API_KEY: 'fixture', REAL_GENERATION_MODEL: ' new ', REAL_REASONING_OVERRIDE: 'auto' }
  assert.equal(resolveRealProviderConfig(both).apiKeyEnv, 'REAL_API_KEY')
  assert.ok(!JSON.stringify(resolveRealProviderConfig(both)).includes('fixture'))
  assert.equal(realModelProfiles('fixture', undefined, both).generation.modelName, 'new')
  assert.equal(realModelProfiles('fixture', 'explicit', both).generation.modelName, 'explicit')
  assert.equal(realModelProfiles('fixture', undefined, both).generation.reasoningOverride, 'auto')
  assert.throws(() => resolveRealProviderConfig({ REAL_MODEL_PROVIDER: 'constructor' }), /REAL_MODEL_PROVIDER/)
})

it.each([
  ['deepseek', 'openai', 'https://api.deepseek.com', '/v1/', 'deepseek-flash', null, 'DEEPSEEK_API_KEY'],
  ['gemini', 'gemini', 'https://generativelanguage.googleapis.com', '/v1beta/', 'gemini-helium', 'gemini-embedding-001', 'GEMINI_API_KEY'],
])('%s 使用独立端点、模型、密钥和请求前缀，不受旧硅基流动模型变量干扰', (provider, protocol, origin, pathPrefix, generationModel, embeddingModel, apiKeyEnv) => {
  const env = { REAL_MODEL_PROVIDER: provider, SILICONFLOW_API_KEY: 'unused', SILICONFLOW_GENERATION_MODEL: 'deepseek-ai/DeepSeek-V4.1-Flash' }
  const baseUrl = protocol === 'gemini' ? origin : `${origin}/v1`
  assert.deepEqual(resolveRealProviderConfig(env), { provider, protocol, origin, baseUrl, pathPrefix, generationModel, embeddingModel, apiKeyEnv })
  assert.equal(resolveRealProviderConfig({ ...env, REAL_GENERATION_MODEL: ' custom-model ' }).generationModel, 'custom-model')
  const { generation, embedding } = realModelProfiles('fixture', undefined, env)
  assert.deepEqual([generation.provider, generation.protocol, generation.baseUrl, generation.modelName], [provider, protocol, baseUrl, generationModel])
  assert.equal(embedding && embedding.modelName, embeddingModel)
  assertAutomaticAcceptanceProfile(generation, env)
  const policy = { fakePort: null, realOrigin: origin, realPathPrefix: pathPrefix }
  assert.equal(fetchRoute(`${origin}${pathPrefix}models`, policy), 'pass')
  assert.equal(fetchRoute(`${origin}/v1beta/models`, { fakePort: null, realOrigin: origin }), 'refuse')
  assert.equal(fetchRoute(`${origin}${pathPrefix}../other`, policy), 'refuse')
  assert.equal(fetchRoute(`${origin}.invalid${pathPrefix}models`, policy), 'refuse')
})

it('自动验收拒绝预填、手动配置和被高优先级变量覆盖的旧手动配置', () => {
  const profile = { reasoningOverride: 'auto' }
  assertAutomaticAcceptanceProfile(profile, { REAL_REASONING_OVERRIDE: '', SILICONFLOW_REASONING_OVERRIDE: 'auto' })
  for (const field of ['reasoningMapping', 'reasoningMappingProvenance', 'reasoningAutoProbe']) {
    assert.throws(() => assertAutomaticAcceptanceProfile({ ...profile, [field]: {} }, {}), new RegExp(field))
  }
  assert.throws(() => assertAutomaticAcceptanceProfile({ reasoningOverride: 'low' }, {}), /reasoningOverride/)
  assert.throws(() => assertAutomaticAcceptanceProfile(profile, { REAL_REASONING_OVERRIDE: 'high' }), /REAL_REASONING_OVERRIDE/)
  assert.throws(() => assertAutomaticAcceptanceProfile(profile, { REAL_REASONING_OVERRIDE: 'auto', SILICONFLOW_REASONING_OVERRIDE: 'off' }), /SILICONFLOW_REASONING_OVERRIDE/)
})

const origin = 'https://generativelanguage.googleapis.com'
const url = `${origin}/v1beta/models/fixture:generateContent`
const policy = { fakePort: null, realOrigin: origin, realPathPrefix: '/v1beta/' }
const rebuilt = (0, eval)(`(${guardFetch.toString()})`)

it('主进程重建的包装只记录枚举、布尔值和整数，拒绝任意文本', async () => {
  const sink = { modelRequests: [] }
  const guarded = rebuilt(async () => new Response('private'), fetchRoute, policy, sink)
  for (const data of [
    { reasoning_effort: 'low' }, { enable_thinking: false, thinking_budget: 0 },
    { thinking: { type: 'enabled' }, reasoning_effort: 'high' },
    { generationConfig: { thinkingConfig: { thinkingLevel: 'LOW', thinkingBudget: 512 } } },
    { reasoning_effort: 'private', thinking: { type: 'private' }, enable_thinking: 'private', thinking_budget: ['private'],
      generationConfig: { thinkingConfig: { thinkingLevel: 'private', thinkingBudget: 'private' } } },
  ]) {
    await guarded(url, { body: JSON.stringify({ messages: ['private'], contents: ['private'], ...data }) })
  }
  await guarded(url, { body: '{private' })
  assert.deepEqual(sink.modelRequests.map(entry => entry.wireDirective), [
    'reasoning_effort=low', 'enable_thinking=false,thinking_budget=0', 'reasoning_effort=high,thinking.type=enabled',
    'thinkingLevel=low,thinkingBudget=512', 'none', 'none',
  ])
  assert.ok(!JSON.stringify(sink).includes('private'))
})

it('Request 可照常读取，错误头和错误正文同时遮蔽两种凭据，网络异常也保留指令', async () => {
  const sink = { modelRequests: [] }
  const body = JSON.stringify({ reasoning_effort: 'low', messages: ['private'] })
  const request = new Request(url, { method: 'POST', body, headers: { Authorization: 'Bearer fixture-one', 'X-Goog-Api-Key': 'fixture-two' } })
  const echo = 'fixture-one fixture-two'
  const guarded = rebuilt(async input => {
    assert.equal(await input.text(), body)
    return new Response(echo, { status: 403, headers: { via: echo, authorization: 'private', 'x-goog-api-key': 'private' } })
  }, fetchRoute, policy, sink)
  assert.equal(await (await guarded(request)).text(), echo)
  assert.equal(sink.modelRequests[0].headers.via, '[已遮蔽] [已遮蔽]')
  assert.equal(sink.modelRequests[0].bodyHead, '[已遮蔽] [已遮蔽]')
  const rejected = rebuilt(async () => { throw new TypeError('private') }, fetchRoute, policy, sink)
  await assert.rejects(rejected(url, { body }), TypeError)
  assert.deepEqual(sink.modelRequests.map(entry => entry.wireDirective), ['reasoning_effort=low', 'reasoning_effort=low'])
  assert.doesNotMatch(JSON.stringify(sink), /private|fixture-one|fixture-two/)
})

it('会话汇总遮蔽当前密钥并保留泄露标记', () => {
  const shared = {}
  finishRealSession({ shared, sessionErrors: [], realKey: 'fixture-key', canonical: 'nonexistent-fixture-root', remove: () => assert.fail(),
    modelLog: [{ path: '/v1/chat/completions', status: 500, ms: 1, bodyHead: 'fixture-key' }] })
  assert.equal(shared.secretRedacted, true)
  assert.equal(shared.modelRequestSummary.failures[0].bodyHead, '[已遮蔽]')
})

const scenario = REAL_POST156_SCENARIOS['real-auto-reasoning']

function fixture(provider, fault) {
  vi.stubEnv('REAL_MODEL_PROVIDER', provider)
  for (const key of ['REAL_GENERATION_MODEL', 'SILICONFLOW_GENERATION_MODEL', 'REAL_REASONING_OVERRIDE', 'SILICONFLOW_REASONING_OVERRIDE']) vi.stubEnv(key, '')
  const gemini = provider === 'gemini'
  const config = resolveRealProviderConfig()
  const modelId = 'realtest-generation'
  const wireDirective = gemini ? 'thinkingLevel=low' : 'reasoning_effort=low'
  const storedBase = {
    id: modelId, name: '真实测试生成模型', provider, protocol: config.protocol, baseUrl: config.baseUrl,
    modelName: config.generationModel, apiKey: 'private', temperature: 0.7, maxTokens: 16_384, purposes: ['generation'], reasoningOverride: 'auto',
  }
  const probe = { version: 2, status: 'probed', probedAt: '2026-12-01T00:00:00Z',
    mapping: { adapter: gemini ? 'gemini-thinking-level' : 'openai-reasoning-effort', supportedEfforts: ['low'], providerValues: { low: 'low' } } }
  const calls = []
  let warm = false
  let notify
  function launch() {
    const requests = []
    vi.stubGlobal('__driveModelRequests', requests)
    vi.stubGlobal('window', { aiNovelAPI: {
      on: (channel, listener) => {
        assert.equal(channel, 'llm:reasoning-auto-probe-updated')
        notify = phase => listener({ modelId, phase })
      },
      invoke: async channel => {
        assert.equal(channel, 'dialog:select-folder')
        return { grantId: 'grant' }
      },
    } })
    return {
      app: { evaluate: fn => fn({ dialog: {} }) },
      page: { evaluate: (fn, arg) => fn(arg), waitForFunction: fn => assert.ok(fn()) },
    }
  }
  const context = {
    ...launch(), roots: { projects: 'projects' },
    installRealModels: (key, overrides, validate) => installRealModels(context, key ?? 'private', overrides, validate),
    restart: async () => {
      calls.push('restart')
      warm = true
      Object.assign(context, launch())
    },
    invoke: async (page, channel, value, session) => {
      assert.equal(page, context.page)
      calls.push(channel)
      const request = { path: gemini ? '/v1beta/models/fixture:generateContent' : '/v1/chat/completions', status: 200, ms: 4, wireDirective }
      switch (channel) {
        case 'llm:save-model':
          assert.equal(value.provider, provider)
          if (value.id === modelId) {
            assertAutomaticAcceptanceProfile(value)
            notify('running')
            globalThis.__driveModelRequests.push({ ...request, bodyHead: 'private' })
          }
          return { success: true }
        case 'llm:set-default-model':
        case 'llm:set-default-embedding-model':
          return { success: true }
        case 'project:create': return { success: true, projectId: 'book', projectPath: 'path' }
        case 'project:open':
          assert.equal(value, 'path')
          return { success: true, project: { sessionLease: warm ? 'warm' : 'cold' } }
        case 'book-cover:generate-ai':
          assert.deepEqual(value, { route: 'route-b' })
          assert.equal(session.leaseId, warm ? 'warm' : 'cold')
          if (fault === 'parse') return { success: false, failure: { code: 'BOOK_COVER_AI_FAILED' } }
          if (!warm) notify('probed')
          if (warm && fault === 'probe') notify('running')
          if (warm && fault === 'omitted') request.wireDirective = 'none'
          if (warm && fault === 'wrong-value') request.wireDirective = gemini ? 'thinkingLevel=high' : 'reasoning_effort=high'
          if (warm && fault === 'wrong-adapter') request.wireDirective = gemini ? 'reasoning_effort=low' : 'thinkingLevel=low'
          if (warm && fault === 'rediscovery') globalThis.__driveModelRequests.push(request)
          globalThis.__driveModelRequests.push(request)
          return { success: true, route: 'route-b', draft: { kind: 'route-b', title: 'private' }, modelId }
        case 'llm:list-models': return [{ ...storedBase, reasoningAutoProbe: warm && fault === 'missing' ? undefined : structuredClone(probe) }]
        default: assert.fail(channel)
      }
    },
  }
  return { context, calls, config }
}

it.each(['siliconflow', 'deepseek', 'gemini'])('%s 通过生产 IPC 冷启动并在重启后复用缓存', async provider => {
  assert.throws(() => parseArgs(['--scenario', 'real-auto-reasoning']), /--real-model/)
  assert.ok(parseArgs(['--scenario', 'real-auto-reasoning', '--real-model']).realModel)
  const { context, calls, config } = fixture(provider)
  await scenario.setup(context)
  const measured = await scenario.run(context)
  assert.deepEqual(calls, [
    'llm:save-model', ...(config.embeddingModel ? ['llm:save-model'] : []),
    'llm:set-default-model', ...(config.embeddingModel ? ['llm:set-default-embedding-model'] : []),
    'project:create', 'project:open', 'book-cover:generate-ai', 'llm:list-models', 'restart',
    'llm:list-models', 'project:open', 'book-cover:generate-ai', 'llm:list-models',
  ])
  assert.equal(measured.provider, provider)
  assert.equal(measured.modelName, config.generationModel)
  assert.equal(measured.autoProbeStatus, 'probed')
  assert.equal(measured.autoProbeVersion, 2)
  assert.equal(measured.learnedMapping.providerValues.low, 'low')
  assert.ok(measured.coldCoverMs >= 0 && measured.warmCoverMs >= 0)
  assert.equal(measured.requestsBeforeRestart.length, 2)
  assert.equal(measured.requestsAfterRestart.length, 1)
  assert.doesNotMatch(JSON.stringify(measured), /private/)
})

it('手动覆盖在首次保存前终止验收', async () => {
  const { context, calls } = fixture('deepseek')
  vi.stubEnv('REAL_REASONING_OVERRIDE', 'low')
  await assert.rejects(scenario.setup(context), /REAL_REASONING_OVERRIDE/)
  assert.deepEqual(calls, [])
})

it.each([
  ['parse', /BOOK_COVER_AI_FAILED/], ['missing', /缓存丢失/], ['rediscovery', /只发送一次/],
  ['probe', /重复探测/], ['omitted', /不符/], ['wrong-value', /不符/], ['wrong-adapter', /不符/],
])('拒绝错误验收结果 %s', async (fault, message) => {
  const { context } = fixture('gemini', fault)
  await scenario.setup(context)
  await assert.rejects(scenario.run(context), message)
})

it.each(['medium', 'high', 'xhigh', 'max'])('提取阶段仅支持 %s 时不发送思考指令', effort => {
  assert.equal(expectedExtractionWireDirective({
    adapter: 'openai-reasoning-effort', supportedEfforts: [effort], providerValues: { [effort]: effort },
  }), 'none')
})

it('expectedExtractionWireDirective 按适配器与档位精确解析封面阶段思考指令', () => {
  assert.equal(expectedExtractionWireDirective(undefined), 'none')
  assert.equal(expectedExtractionWireDirective({ adapter: 'openai-reasoning-effort', supportedEfforts: ['low'], providerValues: { low: 'low' } }), 'reasoning_effort=low')
  assert.equal(expectedExtractionWireDirective({ adapter: 'openai-reasoning-effort', supportedEfforts: ['off', 'low'], providerValues: { off: 'none', low: 'low' } }), 'reasoning_effort=none')
  assert.equal(expectedExtractionWireDirective({
    adapter: 'openai-reasoning-effort',
    adapterByEffort: { off: 'openai-thinking-budget', low: 'openai-reasoning-effort' },
    supportedEfforts: ['off', 'low'],
    providerValues: { off: 0, low: 'low' },
  }), 'enable_thinking=false')
  assert.equal(expectedExtractionWireDirective({ adapter: 'openai-thinking-budget', supportedEfforts: ['low'], providerValues: { low: 512 } }), 'enable_thinking=true,thinking_budget=512')
  assert.equal(expectedExtractionWireDirective({ adapter: 'siliconflow-v4-thinking', supportedEfforts: ['off', 'high'], providerValues: { off: 'off', high: 'high' } }), 'enable_thinking=false')
  assert.equal(expectedExtractionWireDirective({ adapter: 'deepseek-v4-thinking', supportedEfforts: ['off', 'low'], providerValues: { off: 'disabled', low: 'low' } }), 'thinking.type=disabled')
  assert.equal(expectedExtractionWireDirective({ adapter: 'deepseek-v4-thinking', supportedEfforts: ['low'], providerValues: { low: 'low' } }), 'reasoning_effort=low,thinking.type=enabled')
  assert.equal(expectedExtractionWireDirective({ adapter: 'gemini-thinking-level', supportedEfforts: ['low'], providerValues: { low: 'LOW' } }), 'thinkingLevel=low')
  assert.equal(expectedExtractionWireDirective({ adapter: 'gemini-thinking-budget', supportedEfforts: ['off', 'low'], providerValues: { off: 0, low: 512 } }), 'thinkingBudget=0')
})
