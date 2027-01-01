import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'

import '../../../index.css'
import ImportNovelDialog from '../ImportNovelDialog'
import { ReferenceModulesList } from '../ImportIntentPicker'
import type { ModelProfile } from '../../../shared/ipc-channels'
import type { ImportRunPreparationResult, ImportRunSnapshot } from '../../../shared/import-run'
import { useLLMStore } from '../../../stores/llm-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore } from '../../../stores/workflow-store'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const originalLLM = useLLMStore.getState()
const originalLocale = useLocaleStore.getState().locale
const originalInterfaceLocale = useLocaleStore.getState().interfaceLocale
const originalProject = useProjectStore.getState().currentProject

const MODEL_GPT41: ModelProfile = {
  id: 'gpt-4.1',
  name: 'GPT-4.1',
  provider: 'openai',
  protocol: 'openai',
  modelName: 'gpt-4.1',
  apiKey: 'sk-test',
  baseUrl: 'https://api.openai.com',
  temperature: 0.7,
  maxTokens: 16_384,
  purposes: ['generation'],
}

const MODEL_QWEN38_AUTO: ModelProfile = {
  id: 'qwen-3.8-auto',
  name: 'Qwen 3.8 27B',
  provider: 'siliconflow',
  protocol: 'openai',
  modelName: 'Qwen/Qwen3.8-27B',
  apiKey: 'sk-test',
  baseUrl: 'https://api.siliconflow.cn/v1',
  temperature: 0.7,
  maxTokens: 16_384,
  reasoningOverride: 'auto',
  purposes: ['generation'],
}

const MODEL_LOW_4K: ModelProfile = {
  id: 'gpt-4-turbo-4k',
  name: 'GPT-4 Turbo 4K',
  provider: 'openai',
  protocol: 'openai',
  modelName: 'gpt-4-turbo',
  apiKey: 'sk-test',
  baseUrl: 'https://api.openai.com',
  temperature: 0.7,
  maxTokens: 4_096,
  purposes: ['generation'],
}

let root: Root
let container: HTMLDivElement

const project = {
  id: 'proj-picker-batch',
  sessionLease: 'lease-picker-batch',
  name: 'Batch Estimate Book',
  path: 'C:\\novels\\picker-batch',
  novelConfig: {
    writingLanguage: 'zh-CN' as const,
    creativeStrategy: 'auto' as const,
    genre: '',
    subGenre: '',
    targetAudience: '',
    totalChapters: 9,
    wordsPerChapter: 3000,
    plotStructure: 'three_act',
    narrativePOV: 'third_limited',
    coreOutline: '',
    worldSetting: '',
    goldenFinger: '',
    protagonistProfile: '',
    globalGuidance: '',
  },
  characterStates: '',
  createdAt: '',
  updatedAt: '',
}

function makeNineChapterPrep(): ImportRunPreparationResult {
  const run: ImportRunSnapshot = {
    id: 'run-nine-chapters',
    purpose: 'reference',
    referenceIsolated: true,
    skipKnowledge: true,
    skipStyle: true,
    skipGlobal: true,
    skipBlueprints: false,
    rootRunId: 'run-nine-chapters',
    effectNamespace: 'import:reference:run-nine-chapters',
    sourceDisplay: [{ displayName: 'nine.txt', mediaType: 'text/plain', size: 9000 }],
    locale: 'zh-CN',
    stage: 'prepared',
    status: 'ready',
    completedBatches: {},
    resumable: true,
    cancelRequested: false,
    totalChapters: 9,
    totalContentSize: 9000,
    manifestChapterCount: 9,
    manifestContentSize: 9000,
    manifestWordCount: 27_000,
    completedChapters: 0,
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  }
  return {
    classification: 'new',
    run,
    newChapterNumbers: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    conflictChapterNumbers: [],
    duplicateChapterNumbers: [],
  }
}

beforeEach(() => {
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: project as never })
  useWorkflowStore.setState({ activeRuns: [], history: [], globalLogs: [], waitingRuns: {} })
  useLLMStore.setState({
    models: [MODEL_GPT41, MODEL_QWEN38_AUTO, MODEL_LOW_4K],
    defaultModelId: MODEL_GPT41.id,
    stageModelIds: { planning: MODEL_GPT41.id },
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  useLLMStore.setState(originalLLM, true)
  useLocaleStore.setState({ interfaceLocale: originalInterfaceLocale, locale: originalLocale })
  useProjectStore.setState({ currentProject: originalProject })
  Reflect.deleteProperty(window, 'aiNovelAPI')
})

describe('ImportIntentPicker model-aware blueprint batch & call estimate', () => {
  it('updates per-batch chapter hints and inspected chapter call counts across non-reasoning, default-reasoning, and 4K models in zh-CN, en-US, and ja-JP', async () => {
    const selection = { style: false, knowledge: false, global: false, blueprints: true }
    await act(async () => root.render(
      <ReferenceModulesList referenceModules={selection} onChangeReferenceModules={vi.fn()} />,
    ))

    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('每 3 章约调用 1 次')

    await act(async () => useLLMStore.setState({ stageModelIds: { planning: MODEL_QWEN38_AUTO.id } }))
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('每 2 章约调用 1 次')

    await act(async () => useLLMStore.setState({ stageModelIds: { planning: MODEL_LOW_4K.id } }))
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('每 1 章约调用 1 次')

    await act(async () => {
      useLocaleStore.setState({ interfaceLocale: 'en-US', locale: 'en-US' })
      root.render(
        <ReferenceModulesList referenceModules={selection} onChangeReferenceModules={vi.fn()} />,
      )
    })
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('~1 call per chapter.')
    await act(async () => useLLMStore.setState({ stageModelIds: { planning: MODEL_QWEN38_AUTO.id } }))
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('~1 call per 2 chapters.')

    await act(async () => {
      useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: 'en-US' })
      root.render(
        <ReferenceModulesList referenceModules={selection} onChangeReferenceModules={vi.fn()} />,
      )
    })
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('2章ごとに約1回呼び出し')
    await act(async () => useLLMStore.setState({ stageModelIds: { planning: MODEL_LOW_4K.id } }))
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('1章ごとに約1回呼び出し')

    await act(async () => {
      useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
      root.render(
        <ReferenceModulesList
          referenceModules={selection}
          inspectedChapterCount={9}
          onChangeReferenceModules={vi.fn()}
        />,
      )
    })
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('调用 9 次')

    await act(async () => useLLMStore.setState({ stageModelIds: { planning: MODEL_QWEN38_AUTO.id } }))
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('调用 5 次')

    await act(async () => useLLMStore.setState({ stageModelIds: { planning: MODEL_GPT41.id } }))
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('调用 3 次')
  })

  it('keeps ImportNovelDialog footer estimated calls aligned with ReferenceModulesList when switching planning models', async () => {
    const prep = makeNineChapterPrep()
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: {
        invoke: vi.fn(async (channel: string) => {
          if (channel === 'db:import-run-list-resumable') return []
          if (channel === 'dialog:select-novel-files') return { success: true, preparation: prep }
          return { success: true }
        }),
        on: vi.fn(() => () => {}),
        once: vi.fn(),
        send: vi.fn(),
        setZoomLevel: vi.fn(),
        setZoomFactor: vi.fn(),
        getZoomLevel: vi.fn(() => 0),
      },
    })

    await act(async () => root.render(<ImportNovelDialog open onClose={vi.fn()} />))
    await act(async () => page.getByTestId('import-purpose-reference').click())
    await act(async () => page.getByTestId('import-step-next').click())
    await act(async () => page.getByTestId('import-target-current').click())
    await act(async () => page.getByText('文风与节奏', { exact: true }).click())
    await act(async () => page.getByText('逐章细纲样本', { exact: true }).click())
    await act(async () => page.getByTestId('import-source-choose').click())

    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('调用 3 次')
    await expect.element(page.getByTestId('reference-cost-estimate')).toHaveTextContent('预计调用模型 3 次')

    await act(async () => useLLMStore.setState({ stageModelIds: { planning: MODEL_QWEN38_AUTO.id } }))
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('调用 5 次')
    await expect.element(page.getByTestId('reference-cost-estimate')).toHaveTextContent('预计调用模型 5 次')

    await act(async () => useLLMStore.setState({ stageModelIds: { planning: MODEL_LOW_4K.id } }))
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('调用 9 次')
    await expect.element(page.getByTestId('reference-cost-estimate')).toHaveTextContent('预计调用模型 9 次')
  })

  it('uses destination writingLanguage from UI locale in new-book mode with a 6144-token model', async () => {
    const model6144: ModelProfile = {
      id: 'model-6144',
      name: 'Mid 6144',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'gpt-4.1',
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com',
      temperature: 0.7,
      maxTokens: 6_144,
      purposes: ['generation'],
    }
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: {
        invoke: vi.fn(async (channel: string) => {
          if (channel === 'db:import-run-list-resumable') return []
          return { success: true }
        }),
        on: vi.fn(() => () => {}),
        once: vi.fn(),
        send: vi.fn(),
        setZoomLevel: vi.fn(),
        setZoomFactor: vi.fn(),
        getZoomLevel: vi.fn(() => 0),
      },
    })
    useLocaleStore.setState({ interfaceLocale: 'en-US', locale: 'en-US' })
    useProjectStore.setState({ currentProject: null })
    useLLMStore.setState({
      models: [model6144],
      defaultModelId: model6144.id,
      stageModelIds: { planning: model6144.id },
    })

    await act(async () => root.render(<ImportNovelDialog open onClose={vi.fn()} />))
    await act(async () => page.getByTestId('import-purpose-reference').click())
    await act(async () => page.getByTestId('import-step-next').click())

    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('~1 call per 2 chapters.')

    await act(async () => useProjectStore.setState({ currentProject: project as never }))
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('~1 call per 2 chapters.')

    await act(async () => page.getByTestId('import-target-current').click())
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('~1 call per chapter.')

    await act(async () => page.getByTestId('import-target-new').click())
    await expect.element(page.getByTestId('reference-blueprints-calls')).toHaveTextContent('~1 call per 2 chapters.')
  })
})
