import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelProfile } from '../../../../shared/ipc-channels'
import { resolveAutoProbeFingerprint } from '../../../../shared/reasoning-auto-probe'
import { useLLMStore } from '../../../../stores/llm-store'
import { copyLocale } from '../../../../i18n/core'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useProjectStore } from '../../../../stores/project-store'
import ModelConnectedNotice from '../ModelConnectedNotice'
import ModelProfileList from '../ModelProfileList'
import ModelsSection from '../ModelsSection'

const win = window as unknown as {
  aiNovelAPI?: {
    invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
    on: (channel: string, listener: (...args: unknown[]) => void) => () => void
  }
}

let host: HTMLDivElement | null = null
let root: Root | null = null

function customModel(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'm1',
    name: 'Flash Custom',
    provider: 'custom',
    protocol: 'openai',
    modelName: 'acme/flash-v1',
    apiKey: 'sk-test-placeholder-123456',
    baseUrl: 'https://compatible.example/v1',
    temperature: 0.7,
    maxTokens: 4096,
    purposes: ['generation'],
    ...overrides,
  }
}

function probedModel(efforts: Array<'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'>): ModelProfile {
  const base = customModel()
  const providerValues = Object.fromEntries(efforts.map(e => [e, e === 'off' ? 'none' : e]))
  return {
    ...base,
    reasoningMapping: {
      adapter: 'openai-reasoning-effort',
      supportedEfforts: efforts,
      providerValues,
    },
    reasoningMappingProvenance: {
      source: 'probed',
      probedFor: resolveAutoProbeFingerprint(base)!,
      probedAt: '2026-12-19T00:00:00.000Z',
    },
  }
}

async function render(node: React.ReactNode) {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => { root!.render(node) })
}

beforeEach(() => {
  const { interfaceLocale, locale } = useLocaleStore.getState()
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: null })
  useLLMStore.setState({
    models: [customModel()],
    defaultModelId: 'm1',
    defaultEmbeddingModelId: null,
    defaultRerankModelId: null,
    stageModelIds: {},
    autoProbeStates: {},
    loaded: true,
  })
  return () => useLocaleStore.setState({ interfaceLocale, locale })
})

afterEach(async () => {
  if (root) await act(async () => { root!.unmount() })
  host?.remove()
  root = null
  host = null
  delete win.aiNovelAPI
})

describe('auto reasoning probe UI', () => {
  it('keeps connected notice title intact and renders honest running, partial, and full subtitles', async () => {
    useLLMStore.setState({
      autoProbeStates: { m1: { runId: 1, phase: 'running' } },
    })
    await render(<ModelConnectedNotice model={customModel()} />)
    expect(host!.querySelector('.pi-notice-title')?.textContent).toBe('「Flash Custom」已连通')
    expect(host!.querySelector('[data-auto-probe-notice="running"]')?.textContent).toContain('会发送几次很短的测试请求')

    useLLMStore.setState({
      autoProbeStates: { m1: { runId: 1, phase: 'probed' } },
    })
    const model = customModel()
    model.reasoningAutoProbe = { version: 2, status: 'probed', mapping: probedModel(['low']).reasoningMapping!,
      probedFor: resolveAutoProbeFingerprint(model)!, probedAt: new Date().toISOString() }
    await act(async () => { root!.render(<ModelConnectedNotice model={model} />) })
    expect(host!.querySelector('.pi-notice-title')?.textContent).toBe('「Flash Custom」已连通')
    expect(host!.querySelector('[data-auto-probe-notice="probed-capped"]')?.textContent).toContain('将按模型已验证的就近安全档位运行')

    await act(async () => { root!.render(<ModelConnectedNotice model={probedModel(['high'])} />) })
    expect(host!.querySelector('[data-auto-probe-notice="probed-partial"]')?.textContent).toContain('部分环节仍按服务商默认')

    await act(async () => { root!.render(<ModelConnectedNotice model={probedModel(['off', 'low', 'medium', 'high', 'xhigh', 'max'])} />) })
    expect(host!.querySelector('[data-auto-probe-notice="probed-full"]')?.textContent).toContain('后续按各环节推荐档位运行')
  })

  it('shows running indicator on ModelProfileList only while running', async () => {
    useLLMStore.setState({
      autoProbeStates: { m1: { runId: 1, phase: 'running' } },
    })
    await render(
      <ModelProfileList
        models={[customModel()]}
        defaultId="m1"
        label="AI 模型"
        onEdit={() => {}}
        onSetDefault={() => {}}
        onDelete={() => {}}
      />,
    )
    expect(host!.querySelector('[data-auto-probe-running]')?.textContent).toContain('自动适配思考控制中')

    await act(async () => {
      useLLMStore.setState({ autoProbeStates: { m1: { runId: 1, phase: 'probed' } } })
    })
    expect(host!.querySelector('[data-auto-probe-running]')).toBeNull()
  })

  it('sends clearReasoningMapping and skips auto probe when saving after reset advanced settings', async () => {
    const calls: Array<{ channel: string; args: unknown[] }> = []
    let stored: ModelProfile[] = [probedModel(['low'])]
    win.aiNovelAPI = {
      invoke: async (channel, ...args) => {
        calls.push({ channel, args })
        if (channel === 'llm:list-models') return stored
        if (channel === 'llm:save-model') {
          stored = [args[0] as ModelProfile]
          return { success: true }
        }
        if (channel === 'llm:test-connection') return { success: true }
        if (channel === 'llm:auto-probe-reasoning') return { started: true }
        return undefined
      },
      on: () => () => undefined,
    }
    useLLMStore.setState({ models: stored })
    await render(<ModelsSection purposes={['generation']} header={action => <div>{action}</div>} />)

    const editBtn = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('编辑'))!
    await act(async () => { editBtn.click() })
    const advSummary = [...host!.querySelectorAll('summary')].find(el => el.textContent?.includes('高级设置'))!
    await act(async () => { advSummary.click() })
    const resetBtn = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('恢复默认值'))!
    await act(async () => { resetBtn.click() })
    const saveBtn = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('保存配置'))!
    await act(async () => { saveBtn.click() })

    await vi.waitFor(() => expect(calls.some(call => call.channel === 'llm:save-model')).toBe(true))
    const saveCall = calls.find(call => call.channel === 'llm:save-model')!
    expect(saveCall.args[1]).toEqual({ clearReasoningMapping: true })
    expect(calls.some(call => call.channel === 'llm:auto-probe-reasoning')).toBe(false)
  })

  it.each([true, false])('leaves scheduling to main after connection success=%s', async success => {
    const calls: Array<{ channel: string; args: unknown[] }> = []
    win.aiNovelAPI = {
      invoke: async (channel, ...args) => {
        calls.push({ channel, args })
        if (channel === 'llm:list-models') return [customModel()]
        if (channel === 'llm:save-model') return { success: true }
        if (channel === 'llm:test-connection') return success ? { success } : { success, error: 'Unavailable' }
      },
      on: () => () => undefined,
    }
    await render(<ModelsSection purposes={['generation']} header={action => <div>{action}</div>} />)
    const click = (label: string) => act(async () => {
      const button = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes(label))!
      button.click()
    })
    await click('编辑')
    await click('保存配置')
    if (!success) await click('仍然保存')
    const saves = calls.filter(call => call.channel === 'llm:save-model')
    expect(saves).toHaveLength(1)
    expect(saves[0].args.slice(1)).toEqual(success ? [] : [{ deferAutoProbe: true }])
    expect(calls.some(call => call.channel === 'llm:auto-probe-reasoning')).toBe(false)
  })

  it.each(['non-reasoning', 'uncontrollable', 'unobservable'] as const)('reports %s without claiming verification', async phase => {
    useLLMStore.setState({ autoProbeStates: { m1: { phase, runId: 2 } } })
    const model = customModel()
    model.reasoningAutoProbe = { version: 2, status: phase, probedFor: resolveAutoProbeFingerprint(model)!, probedAt: new Date().toISOString() }
    await render(<ModelConnectedNotice model={model} />)
    expect(host!.querySelector('[data-auto-probe-notice]')?.getAttribute('data-auto-probe-notice')).toBe(phase)
    if (phase === 'non-reasoning') expect(host!.textContent).toContain('未检测到思考输出')
    else {
      for (const [locale, message] of [
        ['zh-CN', '未能验证此模型的思考档位。'],
        ['en-US', 'Could not verify this model’s reasoning levels.'],
        ['ja-JP', 'このモデルの思考レベルを確認できませんでした。'],
      ] as const) {
        await act(async () => {
          useLocaleStore.setState({ interfaceLocale: locale, locale: copyLocale(locale) })
          root!.render(<ModelConnectedNotice model={model} />)
        })
        expect(host!.querySelector('[data-auto-probe-notice]')?.textContent).toBe(message)
      }
    }
    await act(async () => { root!.render(<ModelConnectedNotice model={customModel()} />) })
    expect(host!.querySelector('[data-auto-probe-notice]')).toBeNull()
  })
})
