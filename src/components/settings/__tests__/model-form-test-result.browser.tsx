import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'

import '../../../index.css'
import { catalogNote } from '../../../i18n/app-errors'
import { copyLocale } from '../../../i18n/core'
import type { InterfaceLocale, Locale } from '../../../i18n/types'
import type { Failure } from '../../../shared/failure'
import type { ConnectionTestResult, ModelDiscoveryErrorCode, ModelProfile } from '../../../shared/ipc-channels'
import { BUILTIN_PRESETS } from '../../../shared/provider-presets'
import { useLLMStore } from '../../../stores/llm-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { resetPromptLedger } from '../../star-prompt/__tests__/ledger-fixture'
import { toast } from '../../ui/Toast'
import { ModelForm } from '../ModelForm'

const originalLLMState = useLLMStore.getState()
const originalLocaleState = useLocaleStore.getState()

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const win = window as unknown as { aiNovelAPI?: { invoke: (channel: string, ...args: unknown[]) => Promise<unknown>; on: () => () => void } }

let root: Root | undefined
let container: HTMLDivElement | undefined

const model: ModelProfile = {
  id: 'form-model',
  name: 'Form model',
  provider: 'openai',
  protocol: 'openai',
  modelName: 'gpt-test',
  apiKey: 'browser-fixture-credential',
  baseUrl: 'http://127.0.0.1:9/v1',
  temperature: 0.7,
  maxTokens: 4000,
  purposes: ['generation'],
}

const renderFailedTest = (locale: Locale, failure: Failure) => renderTest(locale, async () => ({ success: false, failure }))

async function renderForm(locale: InterfaceLocale, testConnection: () => Promise<ConnectionTestResult>) {
  useLocaleStore.setState({ interfaceLocale: locale, locale: copyLocale(locale) })
  useLLMStore.setState({ testConnection: vi.fn(testConnection) })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root?.render(
    <ModelForm
      model={model}
      onChange={vi.fn()}
      confirmSave={async () => true}
      onSave={vi.fn()}
      onCancel={vi.fn()}
      saving={false}
      purposeOptions={['generation']}
      presets={BUILTIN_PRESETS}
    />,
  ))
}

async function renderTest(locale: Locale, testConnection: () => Promise<ConnectionTestResult>) {
  await renderForm(locale, testConnection)
  await act(async () => page.getByRole('button', { name: locale === 'en-US' ? 'Test connection' : '测试连接' }).click())
}

beforeEach(resetPromptLedger)

afterEach(async () => {
  vi.useRealTimers()
  delete win.aiNovelAPI
  await act(async () => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
  useLLMStore.setState(originalLLMState, true)
  useLocaleStore.setState(originalLocaleState, true)
})

describe('model connection test result (#484)', () => {
  it.each([
    ['zh-CN', '请到「设置 → AI 模型」重填最大输出 Tokens。'],
    ['en-US', 'Max output tokens is wrong. Re-enter it in Settings > AI models.'],
  ] as const)('explains a registered failure code in %s instead of showing the bare code', async (locale, expected) => {
    await renderFailedTest(locale, { code: 'MODEL_OUTPUT_LIMIT_INVALID' })

    await expect.element(page.getByText(expected, { exact: true })).toBeVisible()
    expect(container?.textContent).not.toContain('MODEL_OUTPUT_LIMIT_INVALID')
  })

  it.each([
    ['zh-CN', '服务商报错，请检查各栏，填对了就过几分钟再试。'],
    ['en-US', 'The provider returned an error. Check each field. If they are right, try again in a few minutes.'],
  ] as const)('writes the main-process note in %s without Chinese leaking into English', async (locale, expected) => {
    await renderFailedTest(locale, { code: 'LLM_CONNECTION_TEST_FAILED', note: catalogNote('error.modelRequestHttp', { status: 401 }) })

    await expect.element(page.getByText(expected, { exact: true })).toBeVisible()
    if (locale === 'en-US') expect(container?.textContent).not.toMatch(/\p{Script=Han}/u)
  })
})

describe('连不上时去填代理（#1250 F7）', () => {
  it.each([
    ['en-US', 'Test connection', 'If you use a proxy app, enter its address in Settings > Network proxy.', 'Set up proxy'],
    ['ja-JP', '接続をテスト', 'プロキシアプリを使っている場合は、「設定 → ネットワークプロキシ」にアドレスを入力してください。', 'プロキシを設定'],
  ] as const)('%s 界面的提示和按钮', async (locale, test, hint, action) => {
    await renderForm(locale, async () => ({ success: false, failure: { code: 'CONNECTION_TIMED_OUT' }, suggestProxy: true }))
    await act(async () => page.getByRole('button', { name: test }).click())
    await expect.element(page.getByText(hint, { exact: true })).toBeVisible()
    await expect.element(page.getByRole('button', { name: action, exact: true })).toBeVisible()
  })

  it('HTTP 407 代理认证失败阻断保存（即使不带 request.status）时，提供「再试一次」与「设置代理」而非聚焦 Base URL', async () => {
    await renderForm('zh-CN', async () => ({
      success: false,
      failure: { code: 'LLM_CONNECTION_TEST_FAILED', note: catalogNote('error.proxyLoginRequired') },
    }))
    await act(async () => page.getByRole('button', { name: '保存配置', exact: true }).click())
    await expect.element(page.getByRole('button', { name: '设置代理', exact: true })).toBeVisible()
    await expect.element(page.getByRole('button', { name: '再试一次', exact: true })).toBeVisible()
  })

  it('HTTP 405 方法不允许阻断保存时，点「改一下再试」聚焦 Base URL 输入框而非 API Key', async () => {
    await renderForm('zh-CN', async () => ({
      success: false,
      failure: { code: 'LLM_CONNECTION_TEST_FAILED', note: catalogNote('error.connectionTestMethodNotAllowed', { status: 405 }) },
      request: { url: 'https://api.openai.com/v1/chat/completions', status: 405, body: 'Method Not Allowed' },
    }))
    await act(async () => page.getByRole('button', { name: '保存配置', exact: true }).click())
    await act(async () => page.getByRole('button', { name: '改一下再试', exact: true }).click())
    const baseUrlInput = page.getByPlaceholder('https://api.openai.com').element()
    expect(document.activeElement).toBe(baseUrlInput)
  })

  it.each([
    ['检索模型 200 非网页无效响应', { code: 'EMBEDDING_RESPONSE_INVALID' as const }],
    ['重排模型 200 非网页无效响应', { code: 'LLM_CONNECTION_TEST_FAILED' as const, note: catalogNote('error.rerankTestInvalidResponse', { status: 200 }) }],
  ])('%s附带 HTTP 200 request 明细阻断保存时，点「改一下再试」聚焦 Base URL 输入框而非 API Key', async (_label, failure) => {
    await renderForm('zh-CN', async () => ({
      success: false,
      failure,
      request: { url: 'https://api.openai.com/v1/embeddings', status: 200, body: 'upstream plain text fault' },
    }))
    await act(async () => page.getByRole('button', { name: '保存配置', exact: true }).click())
    await act(async () => page.getByRole('button', { name: '改一下再试', exact: true }).click())
    const baseUrlInput = page.getByPlaceholder('https://api.openai.com').element()
    expect(document.activeElement).toBe(baseUrlInput)
  })
})

describe('连接测试结果留在屏幕上（#1250 F1）', () => {
  const FAILED: ConnectionTestResult = {
    success: false,
    failure: { code: 'LLM_CONNECTION_TEST_FAILED', note: catalogNote('error.connectionTestNoBalance', { status: 402 }) },
    request: { url: 'https://api.deepseek.com/v1/chat/completions', status: 402, body: '{"error":{"message":"Insufficient Balance"}}' },
  }
  const FAILED_TEXT = '余额或额度不足，请充值或换一个 API Key。'
  const shown = (text: string) => container!.textContent!.includes(text)
  const button = (name: string) => page.elementLocator(container!).getByRole('button', { name, exact: true })
  const advance = (ms: number) => act(async () => vi.advanceTimersByTime(ms))

  function EditableForm() {
    const [edited, setEdited] = useState(model)
    return <ModelForm model={edited} onChange={setEdited} confirmSave={async () => true} onSave={vi.fn()} onCancel={vi.fn()} saving={false} purposeOptions={['generation']} presets={BUILTIN_PRESETS} />
  }

  async function renderEditable(testConnection: () => Promise<ConnectionTestResult>, discoverLocalContextWindow: () => Promise<number | null> = async () => null) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    useLocaleStore.setState({ locale: 'zh-CN' })
    useLLMStore.setState({ testConnection, discoverLocalContextWindow, discoverModels: async () => ({ success: false, reason: 'network' }) })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root?.render(<EditableForm />))
  }
  const clickTest = () => act(async () => button('测试连接').click())
  const rename = () => act(async () => page.elementLocator(container!).getByPlaceholder('如：DeepSeek 主力 / GPT-4o 备用').fill('改过的名字'))

  it('失败一直留着，改了字段才清掉', async () => {
    await renderEditable(async () => FAILED)
    await clickTest()
    await advance(60_000)
    expect(shown(FAILED_TEXT)).toBe(true)
    await rename()
    expect(shown(FAILED_TEXT)).toBe(false)
  })

  it('再测一次时清掉上次的失败；成功走 Toast 提示，不会清掉新的失败', async () => {
    const successToast = vi.spyOn(toast, 'success').mockImplementation(() => '')
    const results = [FAILED, { success: true } as const, FAILED]
    await renderEditable(async () => results.shift()!)
    await clickTest()
    await clickTest()
    expect(shown(FAILED_TEXT)).toBe(false)
    expect(successToast).toHaveBeenCalledWith('连接成功')
    expect(container!.querySelector('[data-connection-test="passed"]')).toBeNull()
    await advance(2_000)
    await clickTest()
    await advance(2_000)
    expect(shown(FAILED_TEXT)).toBe(true)
  })

  it('测试途中改了字段，回来的旧结果不显示，按钮马上能再点', async () => {
    let finish: (result: ConnectionTestResult) => void = () => undefined
    await renderEditable(() => new Promise(resolve => { finish = resolve }))
    await clickTest()
    expect(shown('测试中')).toBe(true)
    await rename()
    expect(shown('测试中')).toBe(false)
    await act(async () => finish(FAILED))
    expect(shown(FAILED_TEXT)).toBe(false)
  })

  it('后台读到上下文窗口、自动填表时，失败还在', async () => {
    let settle: (tokens: number) => void = () => undefined
    await renderEditable(async () => FAILED, () => new Promise(resolve => { settle = resolve }))
    await act(async () => page.elementLocator(container!).getByRole('combobox').nth(2).fill('local-model'))
    await advance(1_000)
    await clickTest()
    await act(async () => settle(65_536))
    const contextWindow = page.elementLocator(container!).getByRole('spinbutton', { name: '上下文窗口' }).element() as HTMLInputElement
    expect(contextWindow.value).toBe('65536')
    expect(shown(FAILED_TEXT)).toBe(true)
  })

  it('请求地址和服务返回默认收起，展开后能看到', async () => {
    await renderForm('zh-CN', async () => FAILED)
    await clickTest()
    const url = page.getByText('https://api.deepseek.com/v1/chat/completions', { exact: true })
    await expect.element(url).not.toBeVisible()
    await act(async () => page.getByText('查看请求地址和服务返回').click())
    await expect.element(url).toBeVisible()
    await expect.element(page.getByText('服务返回（HTTP 402）')).toBeVisible()
    await expect.element(page.getByText('{"error":{"message":"Insufficient Balance"}}')).toBeVisible()
  })

  it.each([
    ['zh-CN', '测试连接', '已连通。这是思考模型，测试回复被思考占满，写作时不受影响。'],
    ['en-US', 'Test connection', 'Connected. This is a reasoning model, and its thinking used up the test reply. Writing is not affected.'],
    ['ja-JP', '接続をテスト', '接続できました。これは思考モデルで、テストの応答が思考で埋まりました。執筆には影響しません。'],
  ] as const)('%s：思考占满回复算连通并走 Toast，表单内不嵌 Star 条也不出红绿框', async (locale, name, expected) => {
    const successToast = vi.spyOn(toast, 'success').mockImplementation(() => '')
    await renderForm(locale, async () => ({ success: true, thinkingOnly: true }))
    await act(async () => button(name).click())
    expect(successToast).toHaveBeenCalledWith(expected)
    expect(container!.querySelector('[data-connection-test="passed"]')).toBeNull()
    expect(container!.querySelectorAll('.star-strip')).toHaveLength(0)
  })
})

describe('模型名称列表失败静默降级，鉴权诊断只由测试结果 Notice 承担（11-1 / 11-2 / 11-3）', () => {
  const KEY_REJECTED = 'API Key 不可用，请检查或换一个。'
  const QUIET_HINT = '取不到模型列表，可直接输入模型名称。'
  const rejected = async (): Promise<ConnectionTestResult> => ({ success: false, failure: { code: 'LLM_CONNECTION_TEST_FAILED', note: catalogNote('error.connectionTestKeyRejected', { status: 401 }) } })
  const click = (name: string) => act(async () => page.elementLocator(container!).getByRole('button', { name, exact: true }).click())

  it('列表获取遇到 auth/network/proxy 等失败时只显示灰色降级提示，永不报红字 Key 错，测试成功后清掉提示且不留占位空行', async () => {
    vi.spyOn(toast, 'success').mockImplementation(() => '')
    useLLMStore.setState({ discoverModels: async () => ({ success: false, reason: 'auth' }) })
    await renderForm('zh-CN', async () => ({ success: true }))
    await click('获取模型列表')

    const status = container!.querySelector('[role="status"]')!
    expect(status.textContent).toBe(QUIET_HINT)
    expect(status.textContent).not.toContain(KEY_REJECTED)
    expect(status.querySelector('.text-\\[var\\(--danger\\)\\]')).toBeNull()
    await expect.element(page.getByRole('combobox', { name: '模型名称' })).toHaveAccessibleDescription(QUIET_HINT)

    await click('测试连接')
    expect(container!.querySelector('[role="status"]')).toBeNull()
  })

  it('测试失败使用无框 Notice 呈现且含请求详情折叠；保存按钮在 .stage-set-actions 里自然宽度不拉满', async () => {
    useLLMStore.setState({ discoverModels: async () => ({ success: false, reason: 'auth' }) })
    await renderForm('zh-CN', rejected)
    await click('获取模型列表')
    await click('测试连接')

    const failed = container!.querySelector('[data-connection-test="failed"]')!
    expect(failed.querySelector('.pi-notice[data-tone="danger"]')).not.toBeNull()
    expect(failed.className).not.toContain('bg-red-')
    expect(failed.textContent).toContain(KEY_REJECTED)
    expect(container!.querySelector('[role="status"]')?.textContent).toBe(QUIET_HINT)
    expect(container!.querySelector('.invisible')).toBeNull()

    const saveBtn = page.getByRole('button', { name: '保存配置', exact: true }).element()
    expect(saveBtn.closest('.stage-set-actions')).not.toBeNull()
    expect(saveBtn.className).not.toContain('flex-1')
  })

  it.each<ModelDiscoveryErrorCode>(['auth', 'unsupported', 'network', 'proxy', 'proxy_login', 'invalid_response', 'no_models', 'no_suitable_models'])(
    '列表失败原因 %s 统一降级为灰色说明',
    async (reason) => {
      useLLMStore.setState({ discoverModels: async () => ({ success: false, reason }) })
      await renderForm('zh-CN', rejected)
      await click('获取模型列表')
      expect(container!.querySelector('[role="status"]')?.textContent).toBe(QUIET_HINT)
      expect(container!.querySelector('[role="status"] .text-\\[var\\(--danger\\)\\]')).toBeNull()
    },
  )
})
