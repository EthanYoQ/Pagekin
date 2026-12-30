import { proposalRuntimeFixture, proposalBatchFixture } from './character-proposal-runtime.fixture'
import { contextLengthRejectingDependencies } from './context-length-runtime.fixture'
import type { CharacterProposalSource, CharacterProposalBatch } from '../../../../shared/character-proposal'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useLLMStore } from '../../../../stores/llm-store'
import { useProjectStore } from '../../../../stores/project-store'
import type { StepCallbacks, WorkflowContext } from '../../../../stores/workflow-store'
import {
  CommitPlanningMaterialCharactersCommand,
  ExtractPlanningMaterialCharactersCommand as RuntimeCommand,
} from '../planning-material.command'
import { fakeRuntimeDependencies, useFakeModelStream } from './workflow-generation-runtime.fixture'
import { shown } from '../../../../i18n/__tests__/shown-locale'
import { copyLocale } from '../../../../i18n/core'

class ExtractPlanningMaterialCharactersCommand extends RuntimeCommand {
  constructor(...args: ConstructorParameters<typeof RuntimeCommand>) {
    super(args[0], proposalRuntimeFixture())
  }
}

const projectPath = 'C:\\novels\\A'
const projectSession = { projectId: 'project-1', leaseId: 'lease-1', projectPath }
const context: WorkflowContext = {
  runId: 'planning-import-run',
  projectPath,
  projectSession,
  writingLanguage: 'zh-CN',
  uiLocale: 'zh-CN', interfaceLocale: shown('zh-CN'),
  writingSkills: {},
  data: {},
  cancelled: false,
}
const callbacks: StepCallbacks = {
  log: vi.fn(),
  setProgress: vi.fn(),
  appendText: vi.fn(),
}
const originalGenerateStream = useFakeModelStream.getState().generateStream
const originalDefaultModelId = useLLMStore.getState().defaultModelId

describe('planning material character extraction', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('window', { aiNovelAPI: { invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'character-proposal:stage') return proposalBatchFixture((args[0] as { source: CharacterProposalSource }).source)
      if (channel === 'character-proposal:approve') return { batch: { proposalBatchId: 'fixture-proposals', revision: 1, status: 'approved', items: [] } as unknown as CharacterProposalBatch, created: [] }
      if (channel === 'prompt:load-global') return { templates: [], diagnostics: [] }
      if (channel === 'fs:check-exists') return false
      throw new Error(`Unexpected IPC channel: ${channel}`)
    }) } })
    context.data = {}
    context.cancelled = false
    useProjectStore.setState({
      currentProject: {
        id: projectSession.projectId,
        name: 'A',
        path: projectPath,
        sessionLease: projectSession.leaseId,
        novelConfig: { writingLanguage: 'zh-CN' },
      } as never,
    })
  })

  it('keeps extracted candidates uncommitted until the confirmation command runs', async () => {
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'character-proposal:stage') return proposalBatchFixture((args[0] as { source: CharacterProposalSource }).source)
      if (channel === 'character-proposal:approve') return { batch: { proposalBatchId: 'fixture-proposals', revision: 1, status: 'approved', items: [] } as unknown as CharacterProposalBatch, created: [] }
      if (channel === 'prompt:load-global') return { templates: [], diagnostics: [] }
      if (channel === 'fs:check-exists') return false
      if (channel === 'db:character-roster-read') {
        return { status: 'ready', revision: 4, entries: [] }
      }
      if (channel === 'db:character-roster-commit') {
        const request = args[0] as { entries: unknown[] }
        return {
          success: true,
          receipt: { snapshot: { entries: request.entries, renderedMarkdown: '# 角色图谱' } },
        }
      }
      throw new Error(`Unexpected IPC channel: ${channel}`)
    })
    vi.stubGlobal('window', {
      aiNovelAPI: { invoke, on: vi.fn(), once: vi.fn(), send: vi.fn() },
    })
    const generateStream = vi.fn(async (_messages, streamCallbacks) => {
      streamCallbacks.onDone?.(JSON.stringify({
        results: [{
          sourceId: '1:1',
          characterCards: [{
            name: '周岚',
            role: 'supporting',
            age: '45',
            background: '守馆二十年',
            motivation: '保护幸存者',
          }],
        }],
      }), undefined, 'stop')
      return 'planning-material-request'
    })
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream })

    const preview = await new ExtractPlanningMaterialCharactersCommand([
      { fileName: '人物设定.md', text: '周岚45岁，守馆20年，动机是保护幸存者。' },
    ]).execute({ step: {}, context, callbacks })

    expect(preview).toContain('周岚')
    expect(preview).toContain('45')
    expect(preview).toContain('守馆二十年')
    expect(preview).toContain('保护幸存者')
    expect(context.data.characterProposalBatch).toMatchObject({
      proposalBatchId: 'fixture-proposals', status: 'pending-approval',
    })
    expect(invoke).not.toHaveBeenCalledWith(
      'db:character-roster-commit',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    )

    await new CommitPlanningMaterialCharactersCommand().execute({ step: {}, context, callbacks })

    expect(generateStream).toHaveBeenCalledOnce()
    expect(invoke).toHaveBeenCalledWith('character-proposal:approve', expect.objectContaining({
      proposalBatchId: 'fixture-proposals', expectedRevision: 0,
      selections: [{ selectionKey: '1:1:character:1', action: 'create' }],
    }), projectSession)
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:character-roster-commit')).toBe(false)
  })

  it('submits the author choice from the confirmation panel instead of the default adoption', async () => {
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'character-proposal:stage') return proposalBatchFixture((args[0] as { source: CharacterProposalSource }).source)
      if (channel === 'character-proposal:approve') return { batch: { proposalBatchId: 'fixture-proposals', revision: 1, status: 'approved', items: [] } as unknown as CharacterProposalBatch, created: [] }
      if (channel === 'prompt:load-global') return { templates: [], diagnostics: [] }
      if (channel === 'fs:check-exists') return false
      throw new Error(`Unexpected IPC channel: ${channel}`)
    })
    vi.stubGlobal('window', { aiNovelAPI: { invoke, on: vi.fn(), once: vi.fn(), send: vi.fn() } })
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (_messages, streamCallbacks) => {
      streamCallbacks.onDone?.(JSON.stringify({ results: [{ sourceId: '1:1', characterCards: [{ name: '周岚', role: 'supporting' }] }] }), undefined, 'stop')
      return 'planning-material-request'
    }) })
    await new ExtractPlanningMaterialCharactersCommand([{ fileName: '人物设定.md', text: '周岚是配角。' }])
      .execute({ step: {}, context, callbacks })
    context.data.characterProposalChoices = {
      proposalBatchId: 'fixture-proposals', revision: 0,
      selections: [{ selectionKey: '1:1:character:1', action: 'keep-unresolved' }], relationships: [],
    }

    await new CommitPlanningMaterialCharactersCommand().execute({ step: {}, context, callbacks })

    expect(invoke).toHaveBeenCalledWith('character-proposal:approve', expect.objectContaining({
      selections: [{ selectionKey: '1:1:character:1', action: 'keep-unresolved' }],
    }), projectSession)
  })

  it('does not commit extracted candidates after confirmation is cancelled', async () => {
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'character-proposal:stage') return proposalBatchFixture((args[0] as { source: CharacterProposalSource }).source)
      if (channel === 'character-proposal:approve') return { batch: { proposalBatchId: 'fixture-proposals', revision: 1, status: 'approved', items: [] } as unknown as CharacterProposalBatch, created: [] }
      if (channel === 'prompt:load-global') return { templates: [], diagnostics: [] }
      if (channel === 'fs:check-exists') return false
      throw new Error(`Unexpected IPC channel: ${channel}`)
    })
    vi.stubGlobal('window', {
      aiNovelAPI: { invoke, on: vi.fn(), once: vi.fn(), send: vi.fn() },
    })
    const generateStream = vi.fn(async (_messages, streamCallbacks) => {
      streamCallbacks.onDone?.(JSON.stringify({
        results: [{
          sourceId: '1:1',
          characterCards: [{ name: '周岚', role: 'supporting' }],
        }],
      }), undefined, 'stop')
      return 'planning-material-request'
    })
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream })

    await new ExtractPlanningMaterialCharactersCommand([
      { fileName: '人物设定.md', text: '周岚是配角。' },
    ]).execute({ step: {}, context, callbacks })
    context.cancelled = true
    invoke.mockClear()

    await expect(new CommitPlanningMaterialCharactersCommand().execute({ step: {}, context, callbacks }))
      .rejects.toThrow('工作流已取消')
    expect(generateStream).toHaveBeenCalledOnce()
    expect(invoke).not.toHaveBeenCalled()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    useLLMStore.setState({ defaultModelId: originalDefaultModelId })
    useFakeModelStream.setState({ generateStream: originalGenerateStream })
    useProjectStore.setState({ currentProject: null })
  })

  it.each(['bare JSON', 'one full JSON fence'] as const)(
    'accepts %s and stages normalized cards without committing them',
    async (responseFormat) => {
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'character-proposal:stage') return proposalBatchFixture((args[0] as { source: CharacterProposalSource }).source)
      if (channel === 'character-proposal:approve') return { batch: { proposalBatchId: 'fixture-proposals', revision: 1, status: 'approved', items: [] } as unknown as CharacterProposalBatch, created: [] }
      if (channel === 'prompt:load-global') return { templates: [], diagnostics: [] }
      if (channel === 'fs:check-exists') return false
      if (channel === 'db:character-roster-read') {
        return { status: 'ready', revision: 4, entries: [] }
      }
      if (channel === 'db:character-roster-commit') {
        const request = args[0] as { entries: unknown[] }
        return {
          success: true,
          receipt: {
            snapshot: { entries: request.entries, renderedMarkdown: '# 角色图谱' },
          },
        }
      }
      throw new Error(`Unexpected IPC channel: ${channel}`)
    })
    vi.stubGlobal('window', {
      aiNovelAPI: { invoke, on: vi.fn(), once: vi.fn(), send: vi.fn() },
    })
    let observedPrompt = ''
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (messages, streamCallbacks) => {
        observedPrompt = messages.find((message: { role: string; content: string }) => message.role === 'user')?.content ?? ''
        const json = JSON.stringify({
          results: [{
            sourceId: '1:1',
            characterCards: [{
              name: '林晓',
              role: 'protagonist',
              personality: '谨慎',
              relationships: [],
            }],
          }],
        })
        const content = responseFormat === 'one full JSON fence'
          ? `\`\`\`json\n${json}\n\`\`\``
          : json
        streamCallbacks.onDone?.(content, undefined, 'stop')
        return 'planning-material-request'
      }) })

    const command = new ExtractPlanningMaterialCharactersCommand([
      { fileName: '人物设定.md', text: '林晓是谨慎的主角，负责调查校园数据系统。' },
    ])
    await expect(command.execute({ step: {}, context, callbacks })).resolves.toContain('林晓')

    expect(observedPrompt).toContain('林晓是谨慎的主角')
    expect(observedPrompt).toContain('只写入资料明确陈述的事实')
    expect(observedPrompt).not.toContain('已识别姓名')
    expect(observedPrompt).not.toContain('缺失信息使用空字符串')
    expect(observedPrompt).not.toContain('"currentState"')
    expect(invoke).not.toHaveBeenCalledWith(
      'db:character-roster-commit',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    )
    },
  )

  it.each([
    [
      'zh-CN',
      '周岚45岁，守馆20年，隐瞒历史事故，动机是保护幸存者。',
      '资料中明确陈述的每条角色事实都必须写入对应支持字段',
      '资料未明确给出的可选字段必须省略',
    ],
    [
      'en-US',
      'Zhou Lan is 45, has guarded the archive for 20 years, concealed a historic accident, and wants to protect the survivors.',
      'Every explicit character fact in the material must be included in the corresponding supported field',
      'Omit optional fields that are not explicitly stated',
    ],
  ] as const)(
    'lists the complete optional character-card contract for %s without requesting invented values',
    async (writingLanguage, material, factCoverageInstruction, omissionInstruction) => {
      let observedPrompt = ''
      useProjectStore.setState({
        currentProject: {
          id: projectSession.projectId,
          name: 'A',
          path: projectPath,
          sessionLease: projectSession.leaseId,
          novelConfig: { writingLanguage },
        } as never,
      })
      useLLMStore.setState({ defaultModelId: 'model-1' })
      useFakeModelStream.setState({ generateStream: vi.fn(async (messages, streamCallbacks) => {
          observedPrompt = messages.find(
            (message: { role: string; content: string }) => message.role === 'user',
          )?.content ?? ''
          streamCallbacks.onDone?.(JSON.stringify({
            results: [{ sourceId: '1:1', characterCards: [] }],
          }), undefined, 'stop')
          return 'planning-material-request'
        }) })

      const command = new ExtractPlanningMaterialCharactersCommand([
        { fileName: 'characters.md', text: material },
      ])
      await command.execute({
        step: {},
        context: { ...context, writingLanguage, uiLocale: writingLanguage, interfaceLocale: shown(writingLanguage) },
        callbacks,
      })

      for (const field of [
        'gender', 'age', 'appearance', 'personality', 'background', 'abilities',
        'motivation', 'relationships', 'arc', 'notes',
      ]) {
        expect(observedPrompt).toContain(`"${field}"`)
      }
      expect(observedPrompt).toContain(factCoverageInstruction)
      expect(observedPrompt).toContain(omissionInstruction)
      expect(observedPrompt).not.toContain('"currentState"')
    },
  )

  it('preserves separate source facts when equal names appear in two material chunks', async () => {
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'character-proposal:stage') return proposalBatchFixture((args[0] as { source: CharacterProposalSource }).source)
      if (channel === 'character-proposal:approve') return { batch: { proposalBatchId: 'fixture-proposals', revision: 1, status: 'approved', items: [] } as unknown as CharacterProposalBatch, created: [] }
      if (channel === 'prompt:load-global') return { templates: [], diagnostics: [] }
      if (channel === 'fs:check-exists') return false
      if (channel === 'db:character-roster-read') {
        return { status: 'ready', revision: 4, entries: [] }
      }
      if (channel === 'db:character-roster-commit') {
        const request = args[0] as { entries: unknown[] }
        return {
          success: true,
          receipt: { snapshot: { entries: request.entries, renderedMarkdown: '# 角色图谱' } },
        }
      }
      throw new Error(`Unexpected IPC channel: ${channel}`)
    })
    vi.stubGlobal('window', {
      aiNovelAPI: { invoke, on: vi.fn(), once: vi.fn(), send: vi.fn() },
    })
    const generateStream = vi.fn(async (_messages, streamCallbacks) => {
      streamCallbacks.onDone?.(JSON.stringify({
        results: [
          {
            sourceId: '1:1',
            characterCards: [
              {
                name: '周岚',
                role: 'supporting',
                background: '守馆二十年',
                notes: '隐瞒历史事故',
                relationships: [
                  { target: '林晓', relation: '事故知情人' },
                  { target: '林晓', relation: '秘密保护' },
                ],
              },
              { name: '林晓', role: 'protagonist' },
            ],
          },
          {
            sourceId: '1:2',
            characterCards: [{
              name: '周岚',
              role: 'supporting',
              background: '曾负责事故善后',
              notes: '拒绝公开幸存者名单',
              relationships: [
                { target: '林晓', relation: '秘密保护' },
                { target: '林晓', relation: '共同守密' },
              ],
            }],
          },
        ],
      }), undefined, 'stop')
      return 'planning-material-request'
    })
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream })

    const command = new ExtractPlanningMaterialCharactersCommand([{
      fileName: '人物设定.md',
      text: `${'设定'.repeat(5_950)}周岚守馆二十年并隐瞒历史事故。\n\n${'后续'.repeat(60)}周岚曾负责事故善后，并拒绝公开幸存者名单。`,
    }])
    const preview = await command.execute({ step: {}, context, callbacks })
    await new CommitPlanningMaterialCharactersCommand().execute({ step: {}, context, callbacks })

    const zhouLan = (context.data.planningMaterialCharacterRecords as { rawCard: Record<string, unknown> }[]).map(item => item.rawCard).filter(card => card.name === '周岚')
    expect(preview).toContain('守馆二十年')
    expect(preview).toContain('曾负责事故善后')
    expect(preview).not.toContain('守馆二十年；曾负责事故善后')
    expect(zhouLan).toEqual([
      expect.objectContaining({ background: '守馆二十年', notes: '隐瞒历史事故' }),
      expect.objectContaining({ background: '曾负责事故善后', notes: '拒绝公开幸存者名单' }),
    ])
    expect(context.data.planningMaterialCharacterRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: '1:1', selectionKey: '1:1:character:1' }),
      expect.objectContaining({ sourceId: '1:2', selectionKey: '1:2:character:1' }),
    ]))
    expect(generateStream).toHaveBeenCalledTimes(1)
  })

  it.each(['non-JSON', 'prose around one fence', 'multiple fences'] as const)(
    'reports a safe structured failure for %s',
    async (invalidFormat) => {
    useProjectStore.setState({
      currentProject: {
        id: projectSession.projectId,
        name: 'A',
        path: projectPath,
        sessionLease: projectSession.leaseId,
        novelConfig: { writingLanguage: 'en-US' },
      } as never,
    })
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (_messages, streamCallbacks) => {
        const json = JSON.stringify({
          results: [{ sourceId: '1:1', characterCards: [{ name: 'Lin', role: 'protagonist' }] }],
        })
        const content = invalidFormat === 'prose around one fence'
          ? `PRIVATE_PROSE\n\`\`\`json\n${json}\n\`\`\`\nPRIVATE_TRAILING_PROSE`
          : invalidFormat === 'multiple fences'
            ? `\`\`\`json\n${json}\n\`\`\`\n\`\`\`json\n${json}\n\`\`\``
            : 'PRIVATE_INVALID_OUTPUT'
        streamCallbacks.onDone?.(content, undefined, 'stop')
        return 'planning-material-request'
      }) })

    const command = new ExtractPlanningMaterialCharactersCommand([
      { fileName: 'characters.md', text: 'Lin is the protagonist.' },
    ])
    let failure: unknown
    try {
      await command.execute({
        step: {},
        context: { ...context, writingLanguage: 'en-US', uiLocale: 'en-US', interfaceLocale: shown('en-US') },
        callbacks,
      })
    } catch (error) {
      failure = error
    }

    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe(
      "Character-card extraction failed. The model's output could not be read.",
    )
    expect((failure as Error).message).not.toContain('PRIVATE_INVALID_OUTPUT')
    expect((failure as Error).message).not.toContain('PRIVATE_PROSE')
    expect((failure as Error).message).not.toContain('PRIVATE_TRAILING_PROSE')
    expect((failure as Error).message).not.toMatch(/[\u3400-\u9fff]/u)
    },
  )

  it.each([
    ['missing', { name: '林晓' }],
    ['unsupported', { name: '林晓', role: 'mentor' }],
  ] as const)('rejects a %s character role before committing the roster', async (_case, card) => {
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'character-proposal:stage') return proposalBatchFixture((args[0] as { source: CharacterProposalSource }).source)
      if (channel === 'character-proposal:approve') return { batch: { proposalBatchId: 'fixture-proposals', revision: 1, status: 'approved', items: [] } as unknown as CharacterProposalBatch, created: [] }
      if (channel === 'prompt:load-global') return { templates: [], diagnostics: [] }
      if (channel === 'fs:check-exists') return false
      throw new Error(`Unexpected IPC channel: ${channel}`)
    })
    vi.stubGlobal('window', {
      aiNovelAPI: { invoke, on: vi.fn(), once: vi.fn(), send: vi.fn() },
    })
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(JSON.stringify({
          results: [{
            sourceId: '1:1',
            characterCards: [card],
          }],
        }), undefined, 'stop')
        return 'planning-material-request'
      }) })

    const command = new ExtractPlanningMaterialCharactersCommand([
      { fileName: '人物设定.md', text: '林晓负责指导调查。' },
    ])

    await expect(command.execute({ step: {}, context, callbacks })).rejects.toThrow(
      '角色卡提取失败：模型返回的内容格式不对',
    )
    expect(invoke).not.toHaveBeenCalledWith(
      'db:character-roster-commit',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    )
  })

  it('starts the next material chunk at a nearby paragraph boundary', async () => {
    const paragraph = `新段落开始，${'铺垫'.repeat(80)}林晓是主角。`
    const observedPrompts: string[] = []
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (messages, streamCallbacks) => {
        observedPrompts.push(
          messages.find((message: { role: string; content: string }) => message.role === 'user')?.content ?? '',
        )
        streamCallbacks.onDone?.(JSON.stringify({
          results: [
            { sourceId: '1:1', characterCards: [] },
            { sourceId: '1:2', characterCards: [] },
          ],
        }), undefined, 'stop')
        return 'planning-material-request'
      }) })

    const command = new ExtractPlanningMaterialCharactersCommand([
      { fileName: '长篇设定.md', text: `${'前'.repeat(11_950)}\n\n${paragraph}` },
    ])
    await command.execute({ step: {}, context, callbacks })

    expect(observedPrompts).toHaveLength(1)
    expect(observedPrompts[0]).toContain(`【资料 1:2｜长篇设定.md】\n${paragraph}`)
  })

  it('keeps a surrogate pair intact at a hard material chunk boundary', async () => {
    let observedPrompt = ''
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream: vi.fn(async (messages, streamCallbacks) => {
        observedPrompt = messages.find(
          (message: { role: string; content: string }) => message.role === 'user',
        )?.content ?? ''
        streamCallbacks.onDone?.(JSON.stringify({
          results: [
            { sourceId: '1:1', characterCards: [] },
            { sourceId: '1:2', characterCards: [] },
          ],
        }), undefined, 'stop')
        return 'planning-material-request'
      }) })

    const command = new ExtractPlanningMaterialCharactersCommand([{
      fileName: 'emoji.txt',
      text: `${'a'.repeat(11_999)}😀${'b'.repeat(10)}`,
    }])
    await command.execute({ step: {}, context, callbacks })

    const firstMarker = '【资料 1:1｜emoji.txt】\n'
    const secondMarker = '\n\n【资料 1:2｜emoji.txt】\n'
    const firstStart = observedPrompt.indexOf(firstMarker) + firstMarker.length
    const secondMarkerStart = observedPrompt.indexOf(secondMarker)
    const secondStart = secondMarkerStart + secondMarker.length
    expect(observedPrompt.slice(firstStart, secondMarkerStart)).toHaveLength(11_999)
    expect(observedPrompt.slice(secondStart)).toBe(`😀${'b'.repeat(10)}`)
  })

  it.each([
    ['missing characterCards', { sourceId: '1:1' }],
    ['non-array characterCards', { sourceId: '1:1', characterCards: {} }],
    ['missing role', { sourceId: '1:1', characterCards: [{ name: '林晓', background: '守夜人' }] }],
    ['alias outside the material schema', { sourceId: '1:1', characterCards: [{ name: '林晓', role: 'protagonist', aliases: ['小晓'] }] }],
    ['invalid card member', { sourceId: '1:1', characterCards: [null] }],
    ['invalid optional field', { sourceId: '1:1', characterCards: [{ name: '林晓', role: 'protagonist', age: 18 }] }],
    ['invalid relationship member', { sourceId: '1:1', characterCards: [{ name: '林晓', role: 'protagonist', relationships: [{ target: '周岚' }] }] }],
  ] as const)('rejects %s instead of filtering the bad shape into an empty result', async (_case, result) => {
    const generateStream = vi.fn(async (_messages, streamCallbacks) => {
      streamCallbacks.onDone?.(JSON.stringify({ results: [result] }), undefined, 'stop')
      return 'planning-material-request'
    })
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream })

    await expect(new ExtractPlanningMaterialCharactersCommand([
      { fileName: '人物设定.md', text: '林晓是十八岁的主角，认识周岚。' },
    ]).execute({ step: {}, context, callbacks })).rejects.toThrow(
      '角色卡提取失败：模型返回的内容格式不对',
    )

    expect(generateStream).toHaveBeenCalledOnce()
    expect(context.data).not.toHaveProperty('planningMaterialCharacterCandidates')
  })

  it.each([
    ['zh-CN', '角色卡提取失败：内容太长写不下。请到设置调大最大输出，或换个模型。'],
    ['en-US', 'Character-card extraction failed. Too long for the model. In Settings, raise its max output or use another model.'],
    ['ja-JP', 'キャラクターカードを抽出できませんでした。長すぎて書ききれません。設定で最大出力を増やすか、別のモデルを使ってください。'],
  ] as const)('单片截断时用 %s 说明原因，保留资料且不提交候选', async (locale, message) => {
    const complete = vi.fn(async () => ({ content: 'PRIVATE_PARTIAL_REPLY', finishReason: 'length' as const }))
    const materials = [{ fileName: '资料.md', text: 'PRIVATE_MATERIAL' }]
    const command = new RuntimeCommand(materials, proposalRuntimeFixture(fakeRuntimeDependencies(complete)))

    await expect(command.execute({
      step: {}, context: { ...context, uiLocale: copyLocale(locale), interfaceLocale: shown(locale) }, callbacks,
    })).rejects.toMatchObject({ message })

    expect(complete).toHaveBeenCalledOnce()
    expect(materials[0].text).toBe('PRIVATE_MATERIAL')
    expect(context.data).not.toHaveProperty('characterProposalBatch')
    expect(context.data).not.toHaveProperty('planningMaterialCharacterCandidates')
  })

  it.each([
    ['zh-CN', '角色卡提取失败：生成超过了时限，请重试。', 'AI 模型连接失败'],
    ['en-US', 'Character-card extraction failed. Generation ran past its time limit. Try again.', 'The connection to the AI model failed.'],
    ['ja-JP', 'キャラクターカードを抽出できませんでした。生成の制限時間を超えました。もう一度お試しください。', 'AIモデルとの接続に失敗しました。'],
  ] as const)('按回执用 %s 区分超时和断连，不显示诊断或原文', async (locale, timeout, network) => {
    for (const signal of [{ httpStatus: 408 }, { causeCode: 'UND_ERR_CONNECT_TIMEOUT' }, { causeCode: 'UND_ERR_SOCKET' }]) {
      const complete = vi.fn(async () => ({ content: 'PRIVATE_REPLY', finishReason: 'error' as const }))
      const base = fakeRuntimeDependencies(complete)
      const command = new RuntimeCommand([{ fileName: '资料.md', text: 'PRIVATE_SOURCE' }], proposalRuntimeFixture({
        async createRuntime(options, main) {
          const runtime = await base.createRuntime(options, main)
          return { ...runtime, execute: operation => runtime.execute(({ session }) => operation({ session: {
            ...session,
            async complete(task, opts) {
              const outcome = await session.complete(task, opts)
              outcome.receipt.failureCode = signal.httpStatus ? 'GENERATION_PROVIDER_FAILED' : 'NETWORK_ERROR'
              outcome.receipt.diagnostics = { startedAt: 0, elapsedMs: 2, firstResponseMs: null, lastResponseMs: null, lastOutputMs: null,
                phase: 'request', endReason: 'failed', visibleEvents: 0, reasoningEvents: 0, ...signal }
              return outcome
            },
          } })) }
        },
      }))
      const error = await command.execute({
        step: {}, context: { ...context, uiLocale: copyLocale(locale), interfaceLocale: shown(locale) }, callbacks,
      }).then(() => null, reason => reason as Error)
      expect(error?.message).toContain(signal.causeCode === 'UND_ERR_SOCKET' ? network : timeout)
      expect(error?.message).not.toMatch(/PRIVATE|UND_ERR/)
      expect(complete).toHaveBeenCalledOnce()
      expect(context.data).not.toHaveProperty('characterProposalBatch')
    }
  })

  it.each([
    ['zh-CN', '已达到请求次数或时长上限，本次没有可确认的角色卡。'],
    ['en-US', 'The request or time limit was reached. There are no character cards to confirm for this run.'],
    ['ja-JP', 'リクエスト回数または時間の上限に達しました。今回確認できるキャラクターカードはありません。'],
  ] as const)('预算耗尽时用 %s 说明没有可确认的角色卡', async (locale, reason) => {
    const complete = vi.fn(async () => { throw new Error('ROOT_BUDGET_EXHAUSTED') })
    const command = new RuntimeCommand([{ fileName: '资料.md', text: '林晓守塔。' }], proposalRuntimeFixture({
      async createRuntime() {
        return { execute: operation => operation({ session: { complete } }), close: async () => {} }
      },
    }))
    await expect(command.execute({
      step: {}, context: { ...context, uiLocale: copyLocale(locale), interfaceLocale: shown(locale) }, callbacks,
    })).rejects.toThrow(reason)
    expect(complete).toHaveBeenCalledOnce()
    expect(context.data).not.toHaveProperty('characterProposalBatch')
    expect(context.data).not.toHaveProperty('planningMaterialCharacterRecords')
  })

  it('主动取消后到达的连接异常不显示重试建议，也不启动下一片', async () => {
    const complete = vi.fn(async () => {
      context.cancelled = true
      throw new Error('NETWORK_ERROR')
    })
    const command = new RuntimeCommand([{ fileName: '资料.md', text: '林晓守塔。'.repeat(6000) }], proposalRuntimeFixture({
      async createRuntime() {
        return { execute: operation => operation({ session: { complete } }), close: async () => {} }
      },
    }))
    await expect(command.execute({ step: {}, context, callbacks })).rejects.toThrow('工作流已取消')
    expect(complete).toHaveBeenCalledOnce()
    expect(context.data).not.toHaveProperty('characterProposalBatch')
  })

  it.each(['error', 'length', 'stop'] as const)('取消后到达的 %s 回执不报错也不保留未审批结果', async finishReason => {
    const complete = vi.fn(async () => ({ finishReason, content: finishReason === 'stop'
      ? JSON.stringify({ results: [{ sourceId: '1:1', characterCards: [{ name: '林晓', role: 'supporting' }] }] }) : '未完' }))
    const base = fakeRuntimeDependencies(complete)
    const command = new RuntimeCommand([{ fileName: '资料.md', text: '林晓守塔。' }], proposalRuntimeFixture({
      async createRuntime(options, main) {
        const runtime = await base.createRuntime(options, main)
        return { ...runtime, execute: operation => runtime.execute(({ session }) => operation({ session: {
          ...session,
          async complete(task, opts) {
            const outcome = await session.complete(task, opts)
            if (finishReason === 'error') {
              outcome.receipt.failureCode = 'NETWORK_ERROR'
              outcome.receipt.diagnostics = { startedAt: 0, elapsedMs: 1, firstResponseMs: null, lastResponseMs: null,
                lastOutputMs: null, phase: 'request', endReason: 'failed', visibleEvents: 0, reasoningEvents: 0, httpStatus: 408 }
            }
            context.cancelled = true
            return outcome
          },
        } })) }
      },
    }))
    await expect(command.execute({ step: {}, context, callbacks })).rejects.toThrow('工作流已取消')
    expect(complete).toHaveBeenCalledOnce()
    expect(context.data).not.toHaveProperty('characterProposalBatch')
    expect(context.data).not.toHaveProperty('planningMaterialCharacterRecords')
  })

  it('首批成功后触及请求上限，明确没有可确认的卡片，不提交半批资料', async () => {
    const complete = vi.fn(async () => ({ finishReason: 'stop' as const, content: JSON.stringify({
      results: ['1:1', '2:1'].map(sourceId => ({ sourceId, characterCards: [{ name: '林晓', role: 'supporting' }] })),
    }) }))
    const base = fakeRuntimeDependencies(complete)
    const command = new RuntimeCommand(['甲', '乙', '丙'].map(fileName => ({ fileName, text: '林晓守塔。' })),
      proposalRuntimeFixture({
        async createRuntime(options, main) {
          const runtime = await base.createRuntime(options, main)
          return { ...runtime, execute: operation => runtime.execute(({ session }) => operation({ session: {
            ...session,
            async complete(task, opts) {
              if (complete.mock.calls.length) throw new Error('ROOT_BUDGET_EXHAUSTED')
              return session.complete(task, opts)
            },
          } })) }
        },
      }))
    await expect(command.execute({ step: {}, context, callbacks })).rejects.toThrow('本次没有可确认的角色卡')
    expect(complete).toHaveBeenCalledOnce()
    expect(context.data).not.toHaveProperty('characterProposalBatch')
    expect(context.data).not.toHaveProperty('planningMaterialCharacterRecords')
  })

  it('提取触及真实预算上限时，后来的取消不掩盖失败', async () => {
    const command = new RuntimeCommand([{ fileName: '资料.md', text: '林晓守塔。' }], proposalRuntimeFixture({
      async createRuntime() {
        return { execute: operation => operation({ session: { complete: async () => {
          context.cancelled = true
          throw new Error('ROOT_BUDGET_EXHAUSTED')
        } } }), close: async () => {} }
      },
    }))
    await expect(command.execute({ step: {}, context, callbacks })).rejects.toThrow('已达到请求次数或时长上限')
  })

  it('整批截断后首片成功、次片仍截断，不提交部分候选', async () => {
    const truncated = { content: 'PRIVATE_PARTIAL_REPLY', finishReason: 'length' as const }
    const complete = vi.fn()
      .mockResolvedValueOnce(truncated)
      .mockResolvedValueOnce({
        content: JSON.stringify({ results: [{ sourceId: '1:1', characterCards: [{ name: '林晓', role: 'supporting' }] }] }),
        finishReason: 'stop',
      })
      .mockResolvedValueOnce(truncated)
    const command = new RuntimeCommand([
      { fileName: '甲.md', text: '林晓守塔。' },
      { fileName: '乙.md', text: '周岚访客。' },
    ], proposalRuntimeFixture(fakeRuntimeDependencies(complete)))
    await expect(command.execute({ step: {}, context, callbacks })).rejects.toThrow('内容太长写不下')
    expect(complete).toHaveBeenCalledTimes(3)
    expect(context.data).not.toHaveProperty('characterProposalBatch')
    expect(context.data).not.toHaveProperty('planningMaterialCharacterRecords')
  })

  it('只有已登记错误码时显示对应说明，不透出原始诊断', async () => {
    const command = new RuntimeCommand([{ fileName: '资料.md', text: '林晓守塔。' }], {
      async createRuntime() {
        const complete = async () => { throw Object.assign(new Error('private storage details'), { code: 'GENERATION_STORAGE_FAILED' }) }
        return { execute: operation => operation({ session: { complete } }), close: async () => {} }
      },
    })
    await expect(command.execute({ step: {}, context, callbacks })).rejects.toMatchObject({
      message: '角色卡提取失败：生成的内容没存下来，请检查磁盘空间和文件夹权限再试。',
    })
  })

  it('runs the 16-call minimum boundary and includes the final material chunk', async () => {
    const observedSourceIds: string[] = []
    const generateStream = vi.fn(async (messages, streamCallbacks) => {
      const prompt = messages.find((message: { role: string; content: string }) => message.role === 'user')?.content ?? ''
      const sourceIds = [...prompt.matchAll(/【资料 ([^｜]+)｜/gu)].map(match => match[1])
      observedSourceIds.push(...sourceIds)
      streamCallbacks.onDone?.(JSON.stringify({
        results: sourceIds.map(sourceId => ({ sourceId, characterCards: [] })),
      }), undefined, 'stop')
      return `planning-material-request-${observedSourceIds.length}`
    })
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream })
    const materials = Array.from({ length: 32 }, (_, index) => ({
      fileName: `资料-${index + 1}.md`,
      text: `第 ${index + 1} 份资料没有角色。`,
    }))

    await expect(new ExtractPlanningMaterialCharactersCommand(materials)
      .execute({ step: {}, context, callbacks })).resolves.toContain('未发现明确角色')

    expect(generateStream).toHaveBeenCalledTimes(16)
    expect(observedSourceIds).toHaveLength(32)
    expect(observedSourceIds.at(-1)).toBe('32:1')
  })

  it('does not impose a private 16-call cap and preserves owner failure without candidates', async () => {
    const generateStream = vi.fn(async (_messages, callbacks) => { callbacks.onError?.('owner refused'); return 'synthetic-request' })
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream })
    const materials = Array.from({ length: 33 }, (_, index) => ({
      fileName: `资料-${index + 1}.md`,
      text: `第 ${index + 1} 份资料没有角色。`,
    }))

    await expect(new ExtractPlanningMaterialCharactersCommand(materials)
      .execute({ step: {}, context, callbacks })).rejects.toThrow('角色卡提取失败')

    expect(generateStream).toHaveBeenCalledOnce()
    expect(context.data).not.toHaveProperty('planningMaterialCharacterCandidates')
  })

  it('fails with the registered code when the provider rejects the extraction as too long', async () => {
    const failure = await new RuntimeCommand([{ fileName: 'characters.md', text: 'Lin is the protagonist.' }],
      contextLengthRejectingDependencies(proposalRuntimeFixture())).execute({ step: {}, context, callbacks }).then(() => null, error => error as Error & { code?: string })
    expect(failure?.message).toBe('GENERATION_CONTEXT_LENGTH_EXCEEDED')
    expect(failure?.code).toBe('GENERATION_CONTEXT_LENGTH_EXCEEDED')
  })

  it('does not carry a cancelled extraction candidate into a reopened run', async () => {
    const generateStream = vi.fn(async (_messages, streamCallbacks) => {
      streamCallbacks.onDone?.(JSON.stringify({
        results: [{ sourceId: '1:1', characterCards: [] }],
      }), undefined, 'stop')
      return 'planning-material-request'
    })
    useLLMStore.setState({ defaultModelId: 'model-1' })
    useFakeModelStream.setState({ generateStream })
    const materials = [{ fileName: '资料.md', text: '本资料没有角色。' }]

    context.cancelled = true
    await expect(new ExtractPlanningMaterialCharactersCommand(materials)
      .execute({ step: {}, context, callbacks })).rejects.toThrow('工作流已取消')
    expect(generateStream).not.toHaveBeenCalled()
    expect(context.data).not.toHaveProperty('planningMaterialCharacterCandidates')

    context.cancelled = false
    await expect(new ExtractPlanningMaterialCharactersCommand(materials)
      .execute({ step: {}, context, callbacks })).resolves.toContain('未发现明确角色')
    expect(generateStream).toHaveBeenCalledOnce()
    expect(context.data).toHaveProperty('planningMaterialCharacterCandidates', [])
  })
})


describe('规划材料候选来源', () => {
  it('同名跨来源与同来源多记录各自保留，不串字段或关系', async () => {
    const { planningMaterialCharacterRecords } = await import('../planning-material.command')
    const first = { name: '林岚', background: '甲原文', relationships: [{ target: '顾问', relation: '导师' }] }
    const second = { name: '林岚', background: '乙原文', relationships: '关系未明确' }
    const records = planningMaterialCharacterRecords([
      { sourceId: '1:1', characterCards: [first, second] },
      { sourceId: '2:1', characterCards: [second] },
    ])
    expect(records.map(record => record.selectionKey)).toEqual(['1:1:character:1', '1:1:character:2', '2:1:character:1'])
    expect(records.map(record => record.rawCard)).toEqual([first, second, second])
    expect(records.map(record => record.sourceId)).toEqual(['1:1', '1:1', '2:1'])
  })
})
