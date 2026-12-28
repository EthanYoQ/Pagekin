import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { ConnectionTestResult, ModelProfile } from '../../../src/shared/ipc-channels'
import type { ModelProtocol } from '../../../src/shared/model-protocols'
import type { WireFailure } from '../../../src/shared/failure'
import { connectionAdvice, isHtmlWebPage } from '../../llm/connection-advice'
import { postOpenAIChatCompletion } from '../../llm/openai-provider'
import { connectionFailureOf } from '../../services/usage-stats/events'

type IpcHandler = (...args: unknown[]) => Promise<unknown>

const mocks = vi.hoisted(() => ({ handlers: new Map<string, IpcHandler>() }))

vi.mock('electron', () => ({
  app: { getLocale: () => 'zh-CN' },
  ipcMain: { handle: vi.fn((channel: string, handler: IpcHandler) => { mocks.handlers.set(channel, handler) }) },
}))

vi.mock('../../utils/config-utils', () => ({
  MODELS_CONFIG_PATH: 'models.json',
  GLOBAL_CONFIG_PATH: 'config.json',
  DEFAULT_GLOBAL_CONFIG: { proxy: { enabled: false } },
  readJsonFile: vi.fn((filePath: string, fallback: unknown) => filePath === 'models.json' ? [] : fallback),
  tryReadJsonFile: vi.fn(() => ({ status: 'missing' })),
  writeJsonFile: vi.fn(),
}))

import { registerLLMController } from '../llm-controller'
import { rendered } from './rendered-failure'

const PROFILE_KEY = 'relay-token-7f3a9c2e'
const PROTOCOLS: ModelProtocol[] = ['openai', 'anthropic', 'gemini', 'openai-responses']

const KEY_REJECTED = 'API Key 不可用，请检查或换一个。'
const NO_BALANCE = '余额或额度不足，请充值或换一个 API Key。'
const MODEL_NOT_FOUND = '没有这个模型，请换一个模型名称。'
const ADDRESS_NOT_FOUND = 'Base URL 不对。多数以 /v1 结尾，请照文档改。'
const RATE_LIMITED = '请求太频繁或额度用完，请等一分钟再试，或查看额度。'
const WEB_PAGE = '这个 Base URL 打开的是网页，请照服务商的文档填写。'
const EMPTY_REPLY = '模型没有回复，请换一个模型。'
const NOT_ENABLED = '订阅已到期，或服务商控制台没放行这个模型，请到控制台处理。'
const PROVIDER_ERROR = '服务商报错，请检查各栏，填对了就过几分钟再试。'
const METHOD_NOT_ALLOWED = 'Base URL 路径或调用协议不对，请照文档检查。'
const SERVER_UNAVAILABLE = '服务商暂时不可用，请稍后再试或换个模型。'
const PROXY_LOGIN = '代理要求登录，请到「设置 → 网络代理」换成不用登录的。'
const FREE_MODEL = '免费模型只能在 OpenCode 用，请换付费模型或 Go。'

const TRAINING_BLOCKED = String.raw`{"error":{"type":"invalid_request_error","message":"Every provider serving this model trains on request data. An owner or admin can turn on \"Allow paid endpoints that train on request data\" at https://opencode.ai/console/org_fixture/settings/privacy#training to use it."}}`
const FREE_MODEL_REFUSED = '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go?utm_source=gateway&utm_medium=refusal&utm_campaign=free-limit"}}'

const profile = (protocol: ModelProtocol, changes: Partial<ModelProfile> = {}): ModelProfile => ({
  id: `m-${protocol}`, name: protocol, provider: 'custom', protocol, modelName: 'relay-model', apiKey: PROFILE_KEY,
  baseUrl: 'https://relay.example.com/v1', temperature: 0.7, maxTokens: 8192, purposes: ['generation'], ...changes,
})

function respondWith(status: number, body: string, headers?: HeadersInit) {
  const fetchMock = vi.fn<typeof fetch>(async () => new Response(body, { status, headers }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

async function testConnection(model: ModelProfile) {
  const raw = await mocks.handlers.get('llm:test-connection')!({}, model) as ConnectionTestResult
  return { raw, request: raw.success ? undefined : raw.request, shown: rendered(raw, 'zh-CN').error }
}

const PAGE = '<!DOCTYPE html><html><head><style>h1{text-wrap:balance}</style></head><body>Pricing, quota and models</body></html>'

beforeAll(() => registerLLMController())
afterEach(() => vi.unstubAllGlobals())

describe('连接测试失败时按原因说明（#1250 F1）', () => {
  it.each([
    ['401', 401, '{"error":"invalid api key"}', KEY_REJECTED, 'credential'],
    ['402', 402, '{"error":{"message":"Insufficient Balance"}}', NO_BALANCE, 'no_balance'],
    ['403', 403, '{"error":"forbidden"}', KEY_REJECTED, 'credential'],
    ['404 带 model_not_found', 404, '{"error":{"code":"model_not_found"}}', MODEL_NOT_FOUND, 'model_not_found'],
    ['404 说模型 does not exist', 404, '{"error":{"message":"The model `gpt-9` does not exist"}}', MODEL_NOT_FOUND, 'model_not_found'],
    ['404 不带', 404, '{"error":"not found"}', ADDRESS_NOT_FOUND, 'address_not_found'],
    ['405 方法不允许', 405, '{"detail":"Method Not Allowed"}', METHOD_NOT_ALLOWED, 'address_not_found'],
    ['407 代理要认证', 407, '', PROXY_LOGIN, 'proxy'],
    ['429', 429, '', RATE_LIMITED, 'rate_limited'],
    ['500 服务商内部故障', 500, '{"error":"internal server error"}', SERVER_UNAVAILABLE, 'server_error'],
    ['502 网关错误', 502, 'Bad Gateway', SERVER_UNAVAILABLE, 'server_error'],
    ['503 服务不可用', 503, 'Service Unavailable', SERVER_UNAVAILABLE, 'server_error'],
    ['504 网关超时', 504, 'Gateway Timeout', SERVER_UNAVAILABLE, 'server_error'],
    ['200 网页', 200, PAGE, WEB_PAGE, 'web_page'],
  ])('%s', async (_label, status, body, expected, statistic) => {
    for (const protocol of PROTOCOLS) {
      respondWith(status, body)
      const { raw, shown, request } = await testConnection(profile(protocol))
      expect(shown).toBe(expected)
      expect(request).toMatchObject({ status, body })
      expect(connectionFailureOf((raw as unknown as { failure: WireFailure }).failure)).toBe(statistic)
    }
  })

  it.each([
    ['429 容量不足', 429, 'insufficient capacity', RATE_LIMITED],
    ['429 权限不足', 429, 'insufficient permissions', RATE_LIMITED],
    ['429 负载均衡', 429, 'load balancer unavailable', RATE_LIMITED],
    ['403 欠费码', 403, '{"error":{"code":"NO_FUNDS"}}', NO_BALANCE],
    ['500 欠费', 500, 'account in arrears', NO_BALANCE],
    ['422 点数不足', 422, 'insufficient credits', NO_BALANCE],
    ['429 只说 quota，算太频繁', 429, '{"error":"quota exceeded"}', RATE_LIMITED],
    ['429 说 insufficient_quota，算额度', 429, '{"error":{"code":"insufficient_quota"}}', NO_BALANCE],
    ['429 说余额不足，算余额', 429, '{"error":"账户余额不足"}', NO_BALANCE],
    ['403 说余额不足，算余额', 403, '{"message":"Sorry, your account balance is insufficient"}', NO_BALANCE],
    ['403 说用户额度不足，算额度', 403, '{"error":{"code":"insufficient_user_quota"}}', NO_BALANCE],
    ['401 说权限不足，仍是 Key', 401, '{"error":"You have insufficient permissions for this operation"}', KEY_REJECTED],
    ['403 说权限不足，仍是 Key', 403, '{"error":"insufficient permissions"}', KEY_REJECTED],
    ['400 说没有这个模型', 400, '{"error":{"message":"Model Not Exist"}}', MODEL_NOT_FOUND],
    ['200 带错误且说 quota，算额度', 200, '{"error":"quota used up"}', NO_BALANCE],
    ['404 只在路径里出现 models，仍是地址', 404, '{"error":"Cannot POST /v1/v1beta/models/x:generateContent"}', ADDRESS_NOT_FOUND],
    ['404 网页', 404, PAGE, WEB_PAGE],
    ['403 网页', 403, PAGE, WEB_PAGE],
    ['401 网页，仍是 Key', 401, PAGE, KEY_REJECTED],
    ['502 网页是网关故障，不说填了官网', 502, PAGE, SERVER_UNAVAILABLE],
    ['503 说 load balancer，不算余额', 503, '{"error":"upstream load balancer unavailable"}', SERVER_UNAVAILABLE],
    ['407 说明代理要求登录', 407, '', PROXY_LOGIN],
    ['407 代理认证页，不说填了官网', 407, PAGE, PROXY_LOGIN],
    ['405 静态网页路由，按方法与地址路径提示', 405, '<html><head><title>405 Not Allowed</title></head><body>nginx</body></html>', METHOD_NOT_ALLOWED],
    ['503 说容量不足，不算余额', 503, '{"error":"insufficient capacity"}', SERVER_UNAVAILABLE],
    ['400 说权限不足，不算余额', 400, '{"error":"insufficient permissions"}', PROVIDER_ERROR],
    ['404 的请求路径里模型名含 model，仍是地址', 404, '{"error":"Cannot POST /v1/v1beta/models/my-model:generateContent"}', ADDRESS_NOT_FOUND],
    ['404 说请求路径 does not exist，仍是地址', 404, '{"error":"Route /v1/v1beta/models/my-model:generateContent does not exist"}', ADDRESS_NOT_FOUND],
    ['模型名带斜杠时说 does not exist', 404, '{"message":"The model `deepseek-ai/DeepSeek-V4` does not exist"}', MODEL_NOT_FOUND],
    ['500 明说 insufficient_quota，仍算额度', 500, '{"error":{"code":"insufficient_quota"}}', NO_BALANCE],
    ['400 说模型 does not exist', 400, '{"message":"The model `deepseek-v4.1` does not exist"}', MODEL_NOT_FOUND],
    ['400 说模型不存在（智谱 1211）', 400, '{"error":{"code":"1211","message":"模型不存在，请检查模型代码。"}}', MODEL_NOT_FOUND],
    ['404 说模型不存在', 404, '{"message":"模型【glm-9】不存在"}', MODEL_NOT_FOUND],
    ['400 说没有这个模型（中文）', 400, '{"message":"没有找到名为 glm-9 的模型"}', MODEL_NOT_FOUND],
    ['403 说没有权限用这个模型，仍是 Key', 403, '{"message":"没有权限访问该模型"}', KEY_REJECTED],
    ['403 说没有该模型的访问权限，仍是 Key', 403, '{"message":"没有该模型的访问权限"}', KEY_REJECTED],
    ['403 说没有找到该模型的访问权限，仍是 Key', 403, '{"message":"没有找到该模型的访问权限"}', KEY_REJECTED],
    ['403 说无权访问、没有找到模型，仍是 Key', 403, '{"message":"无权访问，没有找到可用的模型"}', KEY_REJECTED],
    ['404 说模型不存在或没有访问权限，先查模型名', 404, '{"message":"模型不存在或没有访问权限"}', MODEL_NOT_FOUND],
    ['403 说没有模型访问权限，仍是 Key', 403, '{"message":"没有模型访问权限"}', KEY_REJECTED],
    ['400 说模型服务的账号不存在，不算模型名', 400, '{"message":"模型服务账号不存在"}', PROVIDER_ERROR],
    ['400 说没有余额调用模型，算余额', 400, '{"message":"账户没有余额，不能调用模型"}', NO_BALANCE],
    ['OpenCode Go 的 Key 不对', 401, '{"error":{"type":"authentication_error","message":"Invalid credential"}}', KEY_REJECTED],
    ['OpenCode Go 订阅到期', 403, '{"error":{"type":"permission_error","message":"Your OpenCode Go subscription has ended. Get it back at https://opencode.ai/console/org_fixture/go"},"metadata":{"workspace":"org_fixture","reason":"ended","product":"go"}}', NOT_ENABLED],
    ['OpenCode Go 没订阅', 403, '{"type":"error","error":{"type":"EntitlementError","message":"OpenCode Go subscription required."}}', NOT_ENABLED],
    ['OpenCode Go 要求有效订阅', 403, '{"error":{"type":"permission_error","message":"An active OpenCode Go subscription is required to use OpenCode Go models."}}', NOT_ENABLED],
    ['OpenCode Go 没开放模型所在地区（按公开 issue 重构）', 403, '{"error":{"type":"permission_error","message":"This Go model requires Global regions."}}', NOT_ENABLED],
    ['OpenCode Go 额度用完', 429, '{"type":"error","error":{"type":"GoUsageLimitError","message":"Go usage limit exceeded"},"metadata":{"limitName":"5 hour"}}', RATE_LIMITED],
    ['OpenCode Go 里没有这个模型', 400, '{"error":{"type":"server_error","message":"Model no-such-model isn\'t included in OpenCode Go. See the models it includes at https://opencode.ai/console/org_fixture/go"}}', MODEL_NOT_FOUND],
    ['免费模型只说额度用完，没说只能在 OpenCode 里用', 429, '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached."}}', RATE_LIMITED],
    ['400 说别的东西 does not exist', 400, '{"message":"Project does not exist"}', PROVIDER_ERROR],
    ['OpenRouter 400 说 is not a valid model ID', 400, '{"error":{"message":"openai/gpt-99 is not a valid model ID","code":400}}', MODEL_NOT_FOUND],
    ['OpenRouter 404 说 No endpoints found for', 404, '{"error":{"message":"No endpoints found for deepseek/deepseek-v99.","code":404}}', MODEL_NOT_FOUND],
    ['火山方舟 400 InvalidEndpointOrModel.NotFound', 400, '{"error":{"code":"InvalidEndpointOrModel.NotFound","message":"InvalidEndpointOrModel.NotFound"}}', MODEL_NOT_FOUND],
    ['火山方舟 404 模型或接入点不存在', 404, '{"error":{"code":"InvalidEndpointOrModel.NotFound","message":"模型或接入点不存在"}}', MODEL_NOT_FOUND],
    ['火山方舟 400 ModelNotOpen 未开通模型', 400, '{"error":{"code":"ModelNotOpen","message":"Your account has not activated the model doubao-pro. Please activate the model service in the Ark Console."}}', NOT_ENABLED],
    ['国内服务商 400 中文提示模型暂未开通', 400, '{"error":{"message":"该模型暂未开通，请先在控制台开通模型"}}', NOT_ENABLED],
    ['Ollama 400 说 model not found, try pulling it first', 400, '{"error":"model \'qwen2.5:99b\' not found, try pulling it first"}', MODEL_NOT_FOUND],
    ['Ollama 404 双引号模型名 not found', 404, '{"error":"model \\"llama3\\" not found, try pulling it first"}', MODEL_NOT_FOUND],
    ['硅基流动 400 20012 Model does not exist', 400, '{"code":20012,"message":"Model does not exist. Please check it carefully.","data":null}', MODEL_NOT_FOUND],
    ['硅基流动 400 Model is not supported', 400, '{"code":20012,"message":"Model is not supported"}', MODEL_NOT_FOUND],
    ['阿里云百炼 400 InvalidModel', 400, '{"error":{"code":"InvalidModel","message":"Invalid model specified"}}', MODEL_NOT_FOUND],
    ['DeepSeek/FastAPI 422 body.model 校验不过', 422, '{"detail":[{"type":"literal_error","loc":["body","model"],"msg":"Input should be \'deepseek-chat\' or \'deepseek-reasoner\'"}]}', MODEL_NOT_FOUND],
    ['Gemini 400 models/xxx is not found', 400, '{"error":{"code":400,"message":"models/gemini-9.9-pro is not found for API version v1beta","status":"INVALID_ARGUMENT"}}', MODEL_NOT_FOUND],
    ['Gemini 400 Invalid model name', 400, '{"error":{"code":400,"message":"Invalid model name: models/bad","status":"INVALID_ARGUMENT"}}', MODEL_NOT_FOUND],
    ['Anthropic 400 not_found_error model:', 400, '{"type":"error","error":{"type":"not_found_error","message":"model: claude-9-opus"}}', MODEL_NOT_FOUND],
    ['LM Studio 400 No models loaded', 400, '{"error":{"message":"No models loaded. Please load a model in the developer page."}}', MODEL_NOT_FOUND],
    ['400 说 Invalid model parameters 不误判成模型不存在', 400, '{"error":{"message":"Invalid model parameters: top_k must be >= 1"}}', PROVIDER_ERROR],
    ['400 说模型某个参数 is not supported 不误判成模型不存在', 400, '{"error":{"message":"For model o3-mini, parameter temperature is not supported"}}', PROVIDER_ERROR],
    ['400 说 Streaming on this model is not supported 不误判成模型不存在', 400, '{"error":{"message":"Streaming on this model is not supported"}}', PROVIDER_ERROR],
    ['400 说 reasoning_effort for model gpt-4o is not supported 不误判成模型不存在', 400, '{"error":{"message":"reasoning_effort for model gpt-4o is not supported"}}', PROVIDER_ERROR],
    ['400 说 Model temperature is not supported 不误判成模型不存在', 400, '{"error":{"message":"Model temperature is not supported"}}', PROVIDER_ERROR],
    ['400 说 Models endpoint is not supported 不误判成模型不存在', 400, '{"error":{"message":"Models endpoint is not supported"}}', PROVIDER_ERROR],
    ['404 说 Models endpoint is not supported 按地址错误处理', 404, '{"error":{"message":"Models endpoint is not supported"}}', ADDRESS_NOT_FOUND],
    ['400 中文说不支持的模型参数：top_k 不误判成模型不存在', 400, '{"error":{"message":"不支持的模型参数：top_k"}}', PROVIDER_ERROR],
    ['422 中文说不支持的模型参数 temperature 不误判成模型不存在', 422, '{"error":{"message":"不支持的模型参数 temperature"}}', PROVIDER_ERROR],
    ['400 中文说无效的模型参数不误判成模型不存在', 400, '{"error":{"message":"无效的模型参数"}}', PROVIDER_ERROR],
    ['400 中文说无效的模型名称仍识别为模型不存在', 400, '{"error":{"message":"无效的模型名称"}}', MODEL_NOT_FOUND],
    ['400 中文说不支持的模型代码仍识别为模型不存在', 400, '{"error":{"message":"不支持的模型代码"}}', MODEL_NOT_FOUND],
    ['400 中文单说不支持的模型仍识别为模型不存在', 400, '{"error":{"message":"不支持的模型"}}', MODEL_NOT_FOUND],
    ['200 JSON 带 model_not_found 仍识别为模型不存在', 200, '{"error":{"code":"model_not_found","message":"Model does not exist"}}', MODEL_NOT_FOUND],
    ['400 说 The model is not found 识别为模型不存在', 400, '{"error":{"message":"The model is not found"}}', MODEL_NOT_FOUND],
    ['400 说 Model foo is not found 识别为模型不存在', 400, '{"error":{"message":"Model foo is not found"}}', MODEL_NOT_FOUND],
    ['400 说 Model parameter is not found 不误判成模型不存在', 400, '{"error":{"message":"Model parameter is not found"}}', PROVIDER_ERROR],
    ['400 说 Model gpt-4o is not supported for streaming 不误判成模型不存在', 400, '{"error":{"message":"Model gpt-4o is not supported for streaming"}}', PROVIDER_ERROR],
    ['400 说 The model o3-mini is not supported with temperature=0 不误判成模型不存在', 400, '{"error":{"message":"The model o3-mini is not supported with temperature=0"}}', PROVIDER_ERROR],
    ['400 说 Model "o1" is not supported with reasoning_effort=high 不误判成模型不存在', 400, '{"error":{"message":"Model \\"o1\\" is not supported with reasoning_effort=high"}}', PROVIDER_ERROR],
    ['400 说 The model gpt-4o is not supported on this endpoint 不误判成模型不存在', 400, '{"error":{"message":"The model gpt-4o is not supported on this endpoint"}}', PROVIDER_ERROR],
    ['400 说 The model is not supported in your region 不误判成模型不存在', 400, '{"error":{"message":"The model is not supported in your region"}}', PROVIDER_ERROR],
    ['400 说 model gpt-4o is not supported as an embedding target 不误判成模型不存在', 400, '{"error":{"message":"model gpt-4o is not supported as an embedding target"}}', PROVIDER_ERROR],
    ['400 说 model gpt-4o is not supported to use tools 不误判成模型不存在', 400, '{"error":{"message":"model gpt-4o is not supported to use tools"}}', PROVIDER_ERROR],
    ['400 说 Model gpt-9 is not supported anymore 识别为模型不存在', 400, '{"error":{"message":"Model gpt-9 is not supported anymore"}}', MODEL_NOT_FOUND],
    ['400 说 Model top-p is not supported 不误判成模型不存在', 400, '{"error":{"message":"Model top-p is not supported"}}', PROVIDER_ERROR],
    ['400 中文说不支持的模型参数 不误判成模型不存在', 400, '{"error":{"message":"不支持的模型参数"}}', PROVIDER_ERROR],
    ['400 中文说不支持的模型=temperature 不误判成模型不存在', 400, '{"error":{"message":"不支持的模型=temperature"}}', PROVIDER_ERROR],
    ['400 中文说不支持的模型 json 输出 不误判成模型不存在', 400, '{"error":{"message":"不支持的模型 json 输出"}}', PROVIDER_ERROR],
    ['400 中文说不支持的模型 temperature 不误判成模型不存在', 400, '{"error":{"message":"不支持的模型 temperature"}}', PROVIDER_ERROR],
    ['400 中文说不支持的模型 top-p 不误判成模型不存在', 400, '{"error":{"message":"不支持的模型 top-p"}}', PROVIDER_ERROR],
    ['400 中文说不支持的模型 qwen 识别为模型不存在', 400, '{"error":{"message":"不支持的模型 qwen"}}', MODEL_NOT_FOUND],
    ['400 中文说不支持的模型=qwen-max 识别为模型不存在', 400, '{"error":{"message":"不支持的模型=qwen-max"}}', MODEL_NOT_FOUND],
    ['400 中文说不支持的模型：foo 识别为模型不存在', 400, '{"error":{"message":"不支持的模型：foo"}}', MODEL_NOT_FOUND],
    ['400 中文说无效的模型 gpt-4 识别为模型不存在', 400, '{"error":{"message":"无效的模型 gpt-4"}}', MODEL_NOT_FOUND],
    ['401 即使提及 model not found 仍优先判定为 API Key 不可用', 401, '{"error":{"message":"model \'gpt-4o\' not found for anonymous user"}}', KEY_REJECTED],
    ['405 即使提及 model is not supported 仍优先判定为方法与路径错误', 405, '{"error":{"message":"Model endpoint is not supported for POST"}}', METHOD_NOT_ALLOWED],
    ['503 即使提及 no models loaded 仍判定为服务商暂时不可用', 503, '{"error":{"message":"no models loaded on worker"}}', SERVER_UNAVAILABLE],
  ])('%s', async (_label, status, body, expected) => {
    respondWith(status, body)
    expect((await testConnection(profile('openai'))).shown).toBe(expected)
  })
})

describe('429 先按频率说，不看回复里还提了什么', () => {
  it.each<[string, number, string, string]>([
    ['订阅到期', 403, 'Your subscription has ended.', NOT_ENABLED],
    ['要求订阅', 403, 'A subscription is required for higher limits.', NOT_ENABLED],
    ['没放行地区', 403, 'This Go model requires Global regions.', NOT_ENABLED],
    ['模型不在套餐里', 400, "Model writer isn't included in your burst tier.", MODEL_NOT_FOUND],
    ['模型 not found', 400, 'model_not_found', MODEL_NOT_FOUND],
    ['模型 does not exist', 400, 'The model `writer` does not exist', MODEL_NOT_FOUND],
    ['模型不存在', 400, '模型 writer 不存在', MODEL_NOT_FOUND],
    ['没有找到模型', 400, '没有找到名为 writer 的模型', MODEL_NOT_FOUND],
    ['网页', 400, PAGE, WEB_PAGE],
    ['quota', 400, 'Quota exceeded', NO_BALANCE],
    ['只提到模型', 404, 'Unknown model', MODEL_NOT_FOUND],
  ])('%s：平时命中自己的说明，429 时仍是请求太频繁', async (_label, status, reply, usual) => {
    respondWith(status, reply)
    expect((await testConnection(profile('openai'))).shown).toBe(usual)
    respondWith(429, reply)
    expect((await testConnection(profile('openai'))).shown).toBe(RATE_LIMITED)
  })

  it.each(['insufficient_quota', 'Your balance is too low', '余额不足'])('429 说 %s，仍是余额不足', async reply => {
    respondWith(429, reply)
    expect((await testConnection(profile('openai'))).shown).toBe(NO_BALANCE)
  })
})

describe('OpenCode 的两种拒绝：写作、检索、重排说的一样（#1275）', () => {
  it.each<[string, ModelProfile['purposes'][number]]>([['写作', 'generation'], ['检索', 'embedding'], ['重排', 'rerank']])('%s模型', async (_label, purpose) => {
    for (const [status, body, expected] of [[400, TRAINING_BLOCKED, NOT_ENABLED], [429, FREE_MODEL_REFUSED, FREE_MODEL]] as const) {
      respondWith(status, body)
      const { raw, shown } = await testConnection(profile('openai', { purposes: [purpose] }))
      expect(shown).toBe(expected)
      expect((raw as unknown as { failure: WireFailure }).failure.note?.params).toEqual({ status })
    }
  })
})

describe('检索模型的连接测试', () => {
  it.each<[string, number, string, string]>([
    ['Key 不对', 401, '{"error":{"message":"Invalid credential"}}', KEY_REJECTED],
    ['余额不足', 402, '{"error":{"message":"Payment required"}}', NO_BALANCE],
    ['订阅到期', 403, '{"error":{"message":"Your OpenCode Go subscription has ended."}}', NOT_ENABLED],
    ['没有这个模型', 404, '{"message":"The model `embed` does not exist"}', MODEL_NOT_FOUND],
    ['方法不对 405', 405, 'Method Not Allowed', METHOD_NOT_ALLOWED],
    ['代理要认证 407', 407, '', PROXY_LOGIN],
    ['太频繁', 429, '', RATE_LIMITED],
    ['服务商故障 500', 500, '', SERVER_UNAVAILABLE],
    ['说不清原因 400', 400, '', '检索模型报错（HTTP 400），请检查各栏或过几分钟再试。'],
  ])('%s：说明和写作模型一致', async (_label, status, body, expected) => {
    respondWith(status, body)
    const { raw, shown } = await testConnection(profile('openai', { purposes: ['embedding'] }))
    expect(shown).toBe(expected)
    expect((raw as unknown as { failure: WireFailure }).failure.note?.params).toEqual({ status })
  })
})

describe('模型回了 200 但没有正文', () => {
  const EMPTY: Array<[string, ModelProtocol, object]> = [
    ['openai', 'openai', { choices: [{ message: { content: '' }, finish_reason: 'stop' }] }],
    ['openai 只有思考', 'openai', { choices: [{ message: { content: '<think>hm</think>\n' }, finish_reason: 'stop' }] }],
    ['anthropic', 'anthropic', { content: [], stop_reason: 'end_turn' }],
    ['gemini', 'gemini', { candidates: [{ content: { parts: [{ text: 'hm', thought: true }] }, finishReason: 'STOP' }] }],
    ['openai-responses', 'openai-responses', { status: 'completed', output: [] }],
  ]
  it.each(EMPTY)('%s：说明模型回了空内容，附上服务返回', async (_label, protocol, reply) => {
    respondWith(200, JSON.stringify(reply))
    const { raw, shown, request } = await testConnection(profile(protocol))
    expect(shown).toBe(EMPTY_REPLY)
    expect(request).toMatchObject({ status: 200, body: JSON.stringify(reply) })
    expect(connectionFailureOf((raw as unknown as { failure: WireFailure }).failure)).toBe('provider')
  })

  it.each(['', ' \n\t '])('200 的正文是 %j：四种协议都说明模型回了空内容', async body => {
    for (const protocol of PROTOCOLS) {
      respondWith(200, body)
      const { raw, shown, request } = await testConnection(profile(protocol))
      expect(shown).toBe(EMPTY_REPLY)
      expect(request).toMatchObject({ status: 200 })
      expect(connectionFailureOf((raw as unknown as { failure: WireFailure }).failure)).toBe('provider')
    }
  })

  it('非 2xx 的空正文仍按状态码说明', async () => {
    respondWith(500, '')
    expect((await testConnection(profile('openai'))).shown).toBe(SERVER_UNAVAILABLE)
  })

  it('gemini 把正文放在思考后面的分块里，算连通', async () => {
    respondWith(200, JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hm', thought: true }, { text: 'hello' }] }, finishReason: 'STOP' }] }))
    expect((await testConnection(profile('gemini'))).raw).toEqual({ success: true })
  })
})

describe('思考占满测试回复', () => {
  it.each<[string, ModelProtocol, object]>([
    ['reasoning_content', 'openai', { choices: [{ message: { content: '', reasoning_content: 'hm' }, finish_reason: 'length' }] }],
    ['没闭合的 think 块', 'openai', { choices: [{ message: { content: '<think>hm' }, finish_reason: 'length' }] }],
    ['只报了思考 token 数', 'openai', { choices: [{ message: { content: '' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 1, completion_tokens: 1024, total_tokens: 1025, completion_tokens_details: { reasoning_tokens: 1024 } } }],
    ['thinking 块', 'anthropic', { content: [{ type: 'thinking', thinking: 'hm' }], stop_reason: 'max_tokens' }],
    ['thoughtsTokenCount', 'gemini', { candidates: [{ finishReason: 'MAX_TOKENS' }], usageMetadata: { thoughtsTokenCount: 1024 } }],
    ['reasoning 输出项', 'openai-responses', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'reasoning' }] }],
  ])('%s：算连通，并标明是思考模型', async (_label, protocol, reply) => {
    respondWith(200, JSON.stringify(reply))
    expect((await testConnection(profile(protocol))).raw).toEqual({ success: true, thinkingOnly: true })
  })

  it.each<[ModelProtocol, object]>([
    ['openai', { choices: [{ message: { content: '' }, finish_reason: 'length' }] }],
    ['anthropic', { content: [], stop_reason: 'max_tokens' }],
    ['gemini', { candidates: [{ finishReason: 'MAX_TOKENS' }] }],
    ['openai-responses', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }],
  ])('%s：没有思考内容的 length 仍算失败', async (protocol, reply) => {
    respondWith(200, JSON.stringify(reply))
    expect((await testConnection(profile(protocol))).shown).toBe('模型没说完就停了（length），请换一个模型。')
  })
})

describe('实际请求地址', () => {
  it.each<[ModelProtocol, string]>([
    ['openai', 'https://relay.example.com/v1/chat/completions'],
    ['anthropic', 'https://relay.example.com/v1/messages'],
    ['gemini', 'https://relay.example.com/v1/v1beta/models/relay-model:generateContent'],
    ['openai-responses', 'https://relay.example.com/v1/responses'],
  ])('%s：显示的就是发出去的地址', async (protocol, expected) => {
    const fetchMock = respondWith(404, '')
    expect((await testConnection(profile(protocol))).request?.url).toBe(expected)
    expect(String(fetchMock.mock.calls[0]![0])).toBe(expected)
  })

  it('连不上时也给出地址，没有服务返回', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }))))
    expect((await testConnection(profile('openai'))).request).toEqual({ url: 'https://relay.example.com/v1/chat/completions' })
  })

  it('Base URL 不是网址时照样说明失败，不带地址', async () => {
    const { raw } = await testConnection(profile('openai', { baseUrl: 'not a url' }))
    expect(raw).toMatchObject({ success: false })
    expect(raw).not.toHaveProperty('request')
  })

  it('本地前置校验失败未发起 HTTP 请求时不附带虚假的实际请求地址', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)
    const ollamaNative = await testConnection(profile('openai', { purposes: ['embedding'], baseUrl: 'http://localhost:11434/api' }))
    expect(ollamaNative.raw).toMatchObject({ success: false })
    expect(ollamaNative.raw).not.toHaveProperty('request')

    const badTemperature = await testConnection(profile('openai', { baseUrl: 'https://api.moonshot.cn/v1', modelName: 'kimi-future-preview', temperature: 1.5 }))
    expect(badTemperature.raw).toMatchObject({ success: false })
    expect(badTemperature.raw).not.toHaveProperty('request')

    const userinfoEmbedding = await testConnection(profile('openai', { purposes: ['embedding'], baseUrl: 'https://writer:pw-5c1d8e@example.com/v1' }))
    expect(userinfoEmbedding.raw).toMatchObject({ success: false })
    expect(userinfoEmbedding.raw).not.toHaveProperty('request')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('检索模型收到非网页的非 JSON HTTP 200 响应时保留脱敏请求与服务返回供排查', async () => {
    respondWith(200, 'upstream plain text fault', { 'content-type': 'text/plain; charset=utf-8' })
    const { raw, shown, request } = await testConnection(profile('openai', { purposes: ['embedding'], baseUrl: 'https://relay.example.com/v1?key=secret-embed-token' }))
    expect(shown).toBe('检索模型的结果不能用，没有写入。请换一个检索模型。')
    expect(request).toEqual({ url: 'https://relay.example.com/v1/embeddings', status: 200, body: 'upstream plain text fault' })
    expect(JSON.stringify(raw)).not.toContain('secret-embed-token')
  })
})

describe('请求地址和服务返回里没有 Key', () => {
  const URL_SECRET = 'q7Zr+9/Lm2x'
  const encoded = encodeURIComponent(URL_SECRET)
  const echoUrl = () => {
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify({ error: `no route for ${url}` }), { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it.each(PROTOCOLS)('%s：Key 误写进 Base URL 查询串，请求不通时说明里也不露', async protocol => {
    echoUrl()
    const { raw, request } = await testConnection(profile(protocol, { baseUrl: `https://relay.example.com/v1?key=${encoded}` }))
    expect(request?.url).toMatch(/^https:\/\/relay\.example\.com\/[^?]*$/u)
    for (const form of [URL_SECRET, encoded]) expect(JSON.stringify(raw)).not.toContain(form)
  })

  it.each(['api_key', 'access_token', 'auth', 'pwd'])('参数名是 %s 时，值也不露', async name => {
    echoUrl()
    const { raw } = await testConnection(profile('openai', { baseUrl: `https://relay.example.com/v1?${name}=${encoded}` }))
    expect(JSON.stringify(raw)).not.toContain(encoded)
  })

  it('地址里的账号密码不露', async () => {
    const fetchMock = echoUrl()
    const generation = await testConnection(profile('openai', { baseUrl: 'https://writer:pw-5c1d8e@example.com/v1' }))
    expect(generation.raw).not.toHaveProperty('request')
    expect(JSON.stringify(generation.raw)).not.toContain('pw-5c1d8e')
    expect(fetchMock).not.toHaveBeenCalled()

    const rerank = await testConnection(profile('openai', { purposes: ['rerank'], baseUrl: 'https://writer:pw-5c1d8e@example.com/v1' }))
    expect(rerank.request?.url).toBe('https://example.com/v1/rerank')
    expect(JSON.stringify(rerank.raw)).not.toContain('pw-5c1d8e')
  })

  it.each([PROFILE_KEY, 'relay token/7f3a'])('路径里的 Key「%s」换成星号', async apiKey => {
    const fetchMock = echoUrl()
    const { raw, request } = await testConnection(profile('openai', { apiKey, baseUrl: `https://relay.example.com/${apiKey}/v1` }))
    expect(String(fetchMock.mock.calls[0]![0])).toContain('7f3a')
    expect(request?.url).toBe('https://relay.example.com/***/v1/chat/completions')
    expect(JSON.stringify(raw)).not.toContain('7f3a')
  })

  it.each(['ab+7f3a/9c==', 'relay token/7f3a'])('Key「%s」编码后写进路径，也换成星号', async apiKey => {
    echoUrl()
    const { raw, request } = await testConnection(profile('openai', { apiKey, baseUrl: `https://relay.example.com/${encodeURIComponent(apiKey)}/v1` }))
    expect(request?.url).toBe('https://relay.example.com/***/v1/chat/completions')
    expect(JSON.stringify(raw)).not.toContain('7f3a')
  })

  it('api-version 这类普通参数在服务返回里照原样留着', async () => {
    respondWith(400, '{"error":"unknown version 2024-10-21"}')
    const { request } = await testConnection(profile('openai', { baseUrl: 'https://relay.example.com/v1?api-version=2024-10-21' }))
    expect(request?.body).toContain('2024-10-21')
  })
})

describe('Base URL 误填网页返回 HTTP 200 HTML（#1446）', () => {
  const COMMENT_PREFIXED_HTML = '<!-- cloudflare portal -->\n<!doctype html><html><body>Login</body></html>'
  const SPA_FRAGMENT = '<div id="app">Welcome to SiliconFlow</div>'

  it.each([
    ['带 HTML 注释前缀的网页', COMMENT_PREFIXED_HTML, undefined],
    ['Content-Type 为 text/html 的 SPA 片段', SPA_FRAGMENT, { 'content-type': 'text/html; charset=utf-8' }],
    ['Content-Type 为 text/html 的空壳响应', '', { 'content-type': 'text/html; charset=utf-8' }],
  ] as const)('四种生成协议收到 200 %s 时均提示填了网页并附上脱敏请求地址', async (_label, body, headers) => {
    for (const protocol of PROTOCOLS) {
      respondWith(200, body, headers)
      const { raw, shown, request } = await testConnection(profile(protocol, { baseUrl: 'https://siliconflow.cn?api_key=secret-query-token' }))
      expect(shown).toBe(WEB_PAGE)
      expect(request?.url).toMatch(/^https:\/\/siliconflow\.cn\//u)
      expect(request?.status).toBe(200)
      expect(JSON.stringify(raw)).not.toContain('secret-query-token')
      expect(connectionFailureOf((raw as unknown as { failure: WireFailure }).failure)).toBe('web_page')
    }
  })

  it.each([
    ['OpenAI 检索模型', profile('openai', { purposes: ['embedding'], baseUrl: 'https://siliconflow.cn?key=secret-embed-token' }), 'https://siliconflow.cn/embeddings'],
    ['Gemini 检索模型', profile('gemini', { purposes: ['embedding'], modelName: 'gemini-embedding-001', baseUrl: 'https://siliconflow.cn?key=secret-embed-token' }), 'https://siliconflow.cn/v1beta/models/gemini-embedding-001:batchEmbedContents'],
    ['重排模型', profile('openai', { purposes: ['rerank'], baseUrl: 'https://siliconflow.cn?key=secret-rerank-token' }), 'https://siliconflow.cn/rerank'],
  ] as const)('%s 收到 HTTP 200 HTML 时同样提示填了网页并附上脱敏请求地址', async (_label, model, expectedUrl) => {
    for (const [body, headers] of [[PAGE, undefined], [SPA_FRAGMENT, { 'content-type': 'text/html; charset=utf-8' }]] as const) {
      respondWith(200, body, headers)
      const { raw, shown, request } = await testConnection(model)
      expect(shown).toBe(WEB_PAGE)
      expect(request).toMatchObject({ url: expectedUrl, status: 200, body })
      expect(JSON.stringify(raw)).not.toContain('secret-')
      expect(connectionFailureOf((raw as unknown as { failure: WireFailure }).failure)).toBe('web_page')
    }
  })

  it('大量连续 HTML 注释前缀或未闭合注释可线性扫描判定，不发生回溯卡死', () => {
    expect(isHtmlWebPage({ status: 200, body: `${'<!--x-->'.repeat(300)}<div id="app">Portal</div>` })).toBe(false)
    expect(isHtmlWebPage({ status: 200, body: `${'<!--x-->'.repeat(300)}<!doctype html><html></html>` })).toBe(true)
    expect(isHtmlWebPage({ status: 200, body: `${'<?xml version="1.0"?>\n'}${'<!--x-->'.repeat(50)}<html></html>` })).toBe(true)
    expect(isHtmlWebPage({ status: 200, body: '<!-- unclosed comment <!doctype html>' })).toBe(false)
  })

  it('超长连续 model 文本与长路由路径均线性返回且不误判', async () => {
    respondWith(400, JSON.stringify({ error: 'modelx'.repeat(16_000) }))
    expect((await testConnection(profile('openai'))).shown).toBe(PROVIDER_ERROR)
    expect(connectionAdvice({ status: 404, body: `/${'model'.repeat(16_000)}` })).toBe('error.connectionTestAddressNotFound')
    expect(connectionAdvice({ status: 404, body: JSON.stringify({ error: `/${'model'.repeat(16_000)}` }) })).toBe('error.connectionTestAddressNotFound')
  })

  it('HTTP 501 明确提示接口或调用协议不受支持，而不落入通用错误或服务商暂时不可用', async () => {
    expect(connectionAdvice({ status: 501, body: '{"error":{"message":"Not Implemented"}}' })).toBe('error.connectionTestNotImplemented')
    expect(connectionAdvice({ status: 501, body: '' })).toBe('error.connectionTestNotImplemented')

    for (const protocol of PROTOCOLS) {
      respondWith(501, JSON.stringify({ error: { message: 'Endpoint not implemented' } }))
      const result = await testConnection(profile(protocol))
      expect(result.shown).toBe('接口或协议不支持，请检查 Base URL 或协议。')
      expect(connectionFailureOf((result.raw as unknown as { failure: WireFailure }).failure)).toBe('address_not_found')
    }
  })

  it('postOpenAIChatCompletion 包装非输出上限参数的 400 响应时剔除过期的压缩与长度头并保留 content-type', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response('<html>Bad Request</html>', {
      status: 400,
      statusText: 'Bad Request',
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-encoding': 'gzip',
        'content-length': '999',
      },
    })))
    const res = await postOpenAIChatCompletion(profile('openai'), [{ role: 'user', content: 'hi' }], { temperature: 0.7, maxTokens: 64 }, false)
    expect(res.status).toBe(400)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(res.headers.get('content-length')).toBeNull()
  })

  it('超过 2500 字符且误标 Content-Type: text/html 的合法 JSON 错误绝不误判为网页', async () => {
    const largeQuotaJson = JSON.stringify({ error: { message: 'quota used up' }, pad: 'x'.repeat(2600) })
    const largePlainErrorJson = JSON.stringify({ pad: 'x'.repeat(2600), reason: 'upstream rejected payload' })
    const largeTailModelMissingJson = JSON.stringify({ pad: 'x'.repeat(2600), message: 'Model does not exist' })
    const htmlHeader = { 'content-type': 'text/html; charset=utf-8' }

    for (const protocol of PROTOCOLS) {
      respondWith(200, largeQuotaJson, htmlHeader)
      expect((await testConnection(profile(protocol))).shown).toBe(NO_BALANCE)

      respondWith(400, largePlainErrorJson, htmlHeader)
      expect((await testConnection(profile(protocol))).shown).toBe(PROVIDER_ERROR)

      respondWith(400, largeTailModelMissingJson, htmlHeader)
      expect((await testConnection(profile(protocol))).shown).toBe(MODEL_NOT_FOUND)
    }

    respondWith(400, largePlainErrorJson, htmlHeader)
    expect((await testConnection(profile('openai', { purposes: ['embedding'] }))).shown)
      .toBe('检索模型报错（HTTP 400），请检查各栏或过几分钟再试。')

    respondWith(400, largePlainErrorJson, htmlHeader)
    expect((await testConnection(profile('openai', { purposes: ['rerank'] }))).shown)
      .toBe('重排服务报错（HTTP 400），请检查各栏或过几分钟再试。')
  })

  it('超过 32 KB 的 JSON 错误体即使前置大量填充且误标 Content-Type: text/html 仍提取尾部错误明细归类', async () => {
    const over32kModelMissingJson = JSON.stringify({
      pad: 'x'.repeat(32_768),
      error: { message: 'Model does not exist' },
    })
    const htmlHeader = { 'content-type': 'text/html; charset=utf-8' }

    expect(connectionAdvice({
      status: 400,
      body: over32kModelMissingJson,
      contentType: 'text/html',
    })).toBe('error.connectionTestModelNotFound')

    for (const protocol of PROTOCOLS) {
      respondWith(400, over32kModelMissingJson, htmlHeader)
      expect((await testConnection(profile(protocol))).shown).toBe(MODEL_NOT_FOUND)
    }

    for (const purpose of ['embedding', 'rerank'] as const) {
      respondWith(400, over32kModelMissingJson, htmlHeader)
      expect((await testConnection(profile('openai', { purposes: [purpose] }))).shown).toBe(MODEL_NOT_FOUND)
    }
  })

  it('四种生成协议的流式请求收到 HTTP 200 HTML（含超 512 字符注释头）时识别为 LLM_STREAM_INVALID 并发布终态诊断', async () => {
    const { LLMFactory } = await import('../../llm/llm-factory')
    const longBannerHtml = `<!--${'x'.repeat(1200)}-->\n<!doctype html><html><body>Gateway</body></html>`
    for (const protocol of PROTOCOLS) {
      for (const [body, headers] of [[PAGE, undefined], [longBannerHtml, undefined], [SPA_FRAGMENT, { 'content-type': 'text/html' }]] as const) {
        respondWith(200, body, headers)
        const model = profile(protocol, { baseUrl: 'https://openrouter.ai' })
        const onDone = vi.fn()
        const onError = vi.fn()
        const diagnostics: Array<{ endReason?: string; errorCode?: string }> = []
        await LLMFactory.getProvider(model).generateStream(model, [{ role: 'user', content: 'hello' }], {
          temperature: 0.7, maxTokens: 64, signal: new AbortController().signal,
          onDiagnostics: snapshot => diagnostics.push(snapshot),
          onChunk: vi.fn(), onDone, onError,
        })
        expect(onDone).not.toHaveBeenCalled()
        expect(onError).toHaveBeenCalledWith('LLM_STREAM_INVALID', undefined, undefined)
        expect(diagnostics.at(-1)).toMatchObject({ endReason: 'failed', errorCode: 'STREAM_INVALID' })
      }
    }
  })
})
