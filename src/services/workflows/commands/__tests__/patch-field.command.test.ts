import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLLMStore } from '../../../../stores/llm-store'
import { useProjectStore } from '../../../../stores/project-store'
import type { StepCallbacks, WorkflowContext } from '../../../../stores/workflow-store'
import type { CharacterCard } from '../../../../stores/character-store'
import type { NovelConfig, ProjectData } from '../../../../shared/ipc-channels'
import { shown } from '../../../../i18n/__tests__/shown-locale'
import { PatchFieldCommand, parsePatchFieldOutcome, type PatchFieldTarget } from '../patch-field.command'
import { useFakeModelStream, workflowRuntimeDependencies } from './workflow-generation-runtime.fixture'
import type { WorkflowMainGenerationSelection } from '../base-command'

const PROJECT_PATH = 'C:\\novels\\patch-field'
const SESSION = { projectId: PROJECT_PATH, leaseId: 'lease-patch', projectPath: PROJECT_PATH }
const originalGenerateStream = useFakeModelStream.getState().generateStream
const originalDefaultModelId = useLLMStore.getState().defaultModelId

const callbacks: StepCallbacks = {
  log: vi.fn(),
  setProgress: vi.fn(),
  appendText: vi.fn(),
}

function makeContext(overrides: Partial<WorkflowContext> = {}): WorkflowContext {
  return {
    runId: 'patch-field-run',
    projectPath: PROJECT_PATH,
    projectSession: SESSION,
    writingLanguage: 'zh-CN',
    uiLocale: 'zh-CN',
    interfaceLocale: shown('zh-CN'),
    writingSkills: {},
    data: {},
    cancelled: false,
    ...overrides,
  }
}

const baseConfig: NovelConfig = {
  genre: '悬疑',
  subGenre: '孤岛推理',
  targetAudience: '成年读者',
  totalChapters: 30,
  wordsPerChapter: 3000,
  plotStructure: 'three_act',
  narrativePOV: 'third_limited',
  coreOutline: '灯塔守望者发现失踪船员的日志。',
  worldSetting: '雾港终年大雾，海上信号断续。',
  goldenFinger: '',
  protagonistProfile: '林舟，三十岁，退役海图测绘员。',
  globalGuidance: '禁止全知剧透。',
  writingStyle: '克制冷峻。',
  referenceWorks: '',
  writingLanguage: 'zh-CN',
}

const baseCharacter: CharacterCard = {
  characterId: 'char-lin',
  name: '林舟',
  role: 'protagonist',
  gender: '男',
  age: '30',
  appearance: '',
  personality: '冷静克制，防备心重',
  background: '原海图测绘员',
  abilities: '熟悉潮流与星象',
  motivation: '寻找失踪的兄长',
  relationships: '',
  arc: '从孤立走向信任同伴',
  notes: '',
}

beforeEach(() => {
  vi.clearAllMocks()
  useLLMStore.setState({ defaultModelId: 'model-planning' })
  useProjectStore.setState({
    currentProject: {
      id: PROJECT_PATH,
      name: '雾港',
      path: PROJECT_PATH,
      sessionLease: SESSION.leaseId,
      novelConfig: baseConfig,
    } as unknown as ProjectData,
    saveProject: vi.fn(async () => true),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  useProjectStore.setState({ currentProject: null })
  useLLMStore.setState({ defaultModelId: originalDefaultModelId })
  useFakeModelStream.setState({ generateStream: originalGenerateStream })
})

describe('PatchFieldCommand', () => {
  it('uses generate-field:patch-config and structured-data JSON output for short config fields without mutating store', async () => {
    const selections: WorkflowMainGenerationSelection[] = []
    let capturedResponseFormat: { type: string } | undefined
    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (_messages, streamCallbacks, _modelId, options) => {
        capturedResponseFormat = options?.responseFormat
        streamCallbacks.onDone?.(
          JSON.stringify({ patchedText: '禁止全知剧透。\n每章只保留单一视角。', summary: '补充单一视角限制' }),
          undefined,
          'stop',
        )
        return 'req-1'
      }),
    })

    const target: PatchFieldTarget = {
      scope: 'config',
      fieldKey: 'globalGuidance',
      fieldLabel: ['全局写作要求', 'Global writing guidance'],
      currentValue: baseConfig.globalGuidance,
      novelName: '雾港',
      novelConfig: baseConfig,
    }
    const command = new PatchFieldCommand(
      { target, instruction: '补充一条单一视角限制' },
      {
        createRuntime: async (options, main) => {
          if (main) selections.push(main.selection)
          return workflowRuntimeDependencies.createRuntime(options, main)
        },
      },
    )

    const result = await command.execute({ step: {}, context: makeContext(), callbacks })

    expect(selections[0]).toMatchObject({
      operation: 'generate-field:patch-config',
      output: 'structured-data',
      skillStages: ['planning'],
    })
    expect(capturedResponseFormat).toEqual({ type: 'json_object' })
    expect(result).toEqual({
      patchedText: '禁止全知剧透。\n每章只保留单一视角。',
      summary: '补充单一视角限制',
    })
    expect(useProjectStore.getState().currentProject?.novelConfig.globalGuidance).toBe('禁止全知剧透。')
  })

  it('uses generate-field:patch-character for empty character field expansion (C09) and handles short text', async () => {
    const selections: WorkflowMainGenerationSelection[] = []
    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(
          '```json\n{"patchedText":"左眉有一道旧疤，常穿褪色防水风衣。","summary":"补全外貌特征"}\n```',
          undefined,
          'stop',
        )
        return 'req-2'
      }),
    })

    const target: PatchFieldTarget = {
      scope: 'character',
      fieldKey: 'appearance',
      fieldLabel: ['外貌', 'Appearance'],
      currentValue: '',
      character: baseCharacter,
      novelName: '雾港',
      novelConfig: baseConfig,
    }
    const command = new PatchFieldCommand(
      { target, instruction: '' },
      {
        createRuntime: async (options, main) => {
          if (main) selections.push(main.selection)
          return workflowRuntimeDependencies.createRuntime(options, main)
        },
      },
    )

    const result = await command.execute({ step: {}, context: makeContext(), callbacks })

    expect(selections[0]).toMatchObject({
      operation: 'generate-field:patch-character',
      output: 'structured-data',
      skillStages: ['planning'],
    })
    expect(result).toEqual({
      patchedText: '左眉有一道旧疤，常穿褪色防水风衣。',
      summary: '补全外貌特征',
    })
  })

  it('rejects malformed or empty patchedText JSON responses cleanly', async () => {
    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.('{"patchedText":"   ","summary":"empty"}', undefined, 'stop')
        return 'req-3'
      }),
    })

    const target: PatchFieldTarget = {
      scope: 'config',
      fieldKey: 'writingStyle',
      fieldLabel: ['文风', 'Writing style'],
      currentValue: '克制冷峻。',
      novelName: '雾港',
      novelConfig: baseConfig,
    }
    const command = new PatchFieldCommand({ target, instruction: '更克制' }, workflowRuntimeDependencies)
    await expect(command.execute({ step: {}, context: makeContext(), callbacks })).rejects.toThrow()
  })

  it('rejects array envelopes and strips orphan </think> tags in parsePatchFieldOutcome', () => {
    expect(parsePatchFieldOutcome('[{"patchedText":"x","summary":"arr"}]')).toEqual({ kind: 'invalid' })
    expect(parsePatchFieldOutcome('推理过程</think>\n{"patchedText":"更克制冷峻。","summary":"微调语气"}')).toEqual({
      kind: 'ok',
      result: {
        patchedText: '更克制冷峻。',
        summary: '微调语气',
      },
    })
    expect(parsePatchFieldOutcome('思考：整理句子</think>\n```json\n{"patchedText":"冷峻克制。","summary":"ok"}\n```')).toEqual({
      kind: 'ok',
      result: {
        patchedText: '冷峻克制。',
        summary: 'ok',
      },
    })
  })

  it('preserves literal <think> tags inside JSON values, accepts leading <think> reasoning, and rejects <think>-stitched invalid JSON via execute', async () => {
    const target: PatchFieldTarget = {
      scope: 'config',
      fieldKey: 'writingStyle',
      fieldLabel: ['文风', 'Writing style'],
      currentValue: '克制冷峻。',
      novelName: '雾港',
      novelConfig: baseConfig,
    }

    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.('{"patchedText":"A<think>B</think>C","summary":"保留字面标签"}', undefined, 'stop')
        return 'req-literal-think'
      }),
    })
    const literalResult = await new PatchFieldCommand({ target, instruction: '保留标签' }, workflowRuntimeDependencies)
      .execute({ step: {}, context: makeContext(), callbacks })
    expect(literalResult).toEqual({
      patchedText: 'A<think>B</think>C',
      summary: '保留字面标签',
    })

    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.('<think>reasoning</think>\n{"patchedText":"ok","summary":"done"}', undefined, 'stop')
        return 'req-leading-think'
      }),
    })
    const leadingResult = await new PatchFieldCommand({ target, instruction: '更克制' }, workflowRuntimeDependencies)
      .execute({ step: {}, context: makeContext(), callbacks })
    expect(leadingResult).toEqual({
      patchedText: 'ok',
      summary: 'done',
    })

    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.('{"patchedText":"ok","count":1<think>x</think>1}', undefined, 'stop')
        return 'req-stitched-json'
      }),
    })
    await expect(
      new PatchFieldCommand({ target, instruction: '更克制' }, workflowRuntimeDependencies)
        .execute({ step: {}, context: makeContext(), callbacks }),
    ).rejects.toThrow('AI 返回格式不对，请重试。')
  })

  it('allows patching long setup fields above 8000 chars and reports over-length distinctly from invalid format', async () => {
    const longWorld = '雾港法典与潮汐历法详解。'.repeat(750)
    expect(longWorld.length).toBeGreaterThan(8_500)
    const updatedWorld = `${longWorld}\n补充：大雾夜禁航。`

    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(
          JSON.stringify({ patchedText: updatedWorld, summary: '补充禁航规则' }),
          undefined,
          'stop',
        )
        return 'req-long-ok'
      }),
    })

    const longTarget: PatchFieldTarget = {
      scope: 'config',
      fieldKey: 'worldSetting',
      fieldLabel: ['世界观', 'World setting'],
      currentValue: longWorld,
      novelName: '雾港',
      novelConfig: { ...baseConfig, worldSetting: longWorld },
    }
    const okResult = await new PatchFieldCommand({ target: longTarget, instruction: '补充大雾夜禁航' }, workflowRuntimeDependencies)
      .execute({ step: {}, context: makeContext(), callbacks })
    expect(okResult.patchedText).toBe(updatedWorld)

    const overflowText = '超长段落。'.repeat(4_000)
    expect(overflowText.length).toBeGreaterThan(longWorld.length + 8_000)
    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(
          JSON.stringify({ patchedText: overflowText, summary: '过长回复' }),
          undefined,
          'stop',
        )
        return 'req-long-overflow'
      }),
    })
    await expect(
      new PatchFieldCommand({ target: longTarget, instruction: '扩写' }, workflowRuntimeDependencies)
        .execute({ step: {}, context: makeContext(), callbacks }),
    ).rejects.toThrow('AI 返回内容过长，请缩小修改范围后重试。')
  })
})
