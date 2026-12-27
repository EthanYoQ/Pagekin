import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { InferBlueprintsPerChapterCommand, InferGlobalSettingsCommand, type ImportedChapter } from '../import-novel.command'
import { AnalyzeWritingStyleCommand } from '../analyze-style.command'
import { ImportRunOrchestrator } from '../../import-run-orchestrator'
import type { ImportRunChapterSnapshot, ImportRunSnapshot } from '../../../../shared/import-run'
import { useProjectStore } from '../../../../stores/project-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import type { WorkflowContext } from '../../../../stores/workflow-store'
import { workflowRuntimeDependencies } from './workflow-generation-runtime.fixture'
import { shown } from '../../../../i18n/__tests__/shown-locale'

const session = {
  projectId: 'proj-quantile',
  projectPath: 'C:/novels/quantile',
  leaseId: 'lease-q',
}

function makeChapters(count: number): ImportedChapter[] {
  return Array.from({ length: count }, (_, index) => {
    const num = index + 1
    const content = `第${num}章正文标记_${'山风吹过旧街巷。'.repeat(180)}`
    return {
      number: num,
      title: `第${num}章 正文`,
      content,
      wordCount: content.length,
    }
  })
}

let invoke: ReturnType<typeof vi.fn>

beforeEach(() => {
  useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
  useProjectStore.setState({
    currentProject: {
      id: session.projectId,
      path: session.projectPath,
      sessionLease: session.leaseId,
      name: '测试作品',
      novelConfig: {
        writingLanguage: 'zh-CN',
        genre: '都市',
        subGenre: '',
        targetAudience: '男频',
        totalChapters: 100,
        wordsPerChapter: 3000,
        plotStructure: 'three_act',
        narrativePOV: 'third_limited',
        coreOutline: '',
        worldSetting: '',
        goldenFinger: '',
        protagonistProfile: '',
        globalGuidance: '',
        writingStyle: '原有作者文风',
        referenceWorks: '',
      },
      characterStates: '',
      createdAt: '',
      updatedAt: '',
    } as never,
  })
  invoke = vi.fn(async (channel: string) => {
    if (channel === 'kb:search') return []
    if (channel === 'db:character-roster-read') return { status: 'empty', revision: 0, entries: [] }
    if (channel === 'db:project-core-update') return { success: true }
    if (channel === 'prompt:load-global') return { templates: [], diagnostics: [] }
    if (channel === 'fs:list-dir') return []
    return { success: true }
  })
  vi.stubGlobal('window', {
    aiNovelAPI: { invoke, on: () => () => {} },
  })
})

afterEach(() => {
  useProjectStore.setState({ currentProject: null })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('quantile sampling & preview-only style extraction', () => {
  it('skips kb:search when importSkipKnowledge is true and injects 5 quantile chapters into macro prompt', async () => {
    const prompts: string[] = []
    const validReply = JSON.stringify({
      novelConfig: {
        genre: '奇幻',
        subGenre: '蒸汽',
        targetAudience: '男频',
        plotStructure: 'three_act',
        narrativePOV: 'third_limited',
        goldenFinger: '星盘',
        globalGuidance: '节奏紧凑',
        coreOutline: '核心大纲',
        worldSetting: '蒸汽城邦',
        protagonistProfile: '主角介绍',
      },
      architectureFiles: {
        premise: '故事前提',
        worldbuilding: '详细世界观',
        synopsis: '完整情节大纲',
      },
      characterCards: [{
        name: '林雾',
        role: 'protagonist',
        gender: '男',
        age: '22',
        appearance: '黑发',
        personality: '冷静',
        background: '学徒',
        abilities: '炼金',
        motivation: '寻真',
        relationships: [],
        arc: '成长',
        notes: '无',
        currentState: {
          location: '旧港',
          powerLevel: '初阶',
          physicalState: '健康',
          mentalState: '清醒',
          keyItems: '星盘',
          recentEvents: '启程',
          updatedAtChapter: 0,
        },
      }],
      otherCharacters: [],
    })

    const chapters = makeChapters(20)
    const context: WorkflowContext = {
      runId: 'run-skip-kb',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      data: {
        importRunPurpose: 'reference',
        importSkipKnowledge: true,
        chapters,
        importRunTotalChapters: 20,
        importRunTotalWords: chapters.reduce((sum, ch) => sum + ch.wordCount, 0),
      },
      cancelled: false,
    }

    const command = new InferGlobalSettingsCommand(
      workflowRuntimeDependencies,
      async request => ({
        mode: 'reference-isolated',
        core: request.core,
        characterEntries: request.characterEntries,
      }),
    )
    vi.spyOn(
      command as unknown as { callLLMResult: (prompt: string) => Promise<unknown> },
      'callLLMResult',
    ).mockImplementation(async (prompt: string) => {
      prompts.push(prompt)
      return { content: validReply, finishReason: 'stop', receipt: {} }
    })

    await command.execute({
      step: { id: 's1', name: { key: 'import.global' }, status: 'running', logs: [] },
      context,
      callbacks: { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() },
    })

    expect(invoke.mock.calls.some(([channel]) => channel === 'kb:search')).toBe(false)
    expect(prompts[0]).toContain('第3章正文标记_')
    expect(prompts[0]).toContain('第10章正文标记_')
    expect(prompts[0]).toContain('第18章正文标记_')
    expect(useProjectStore.getState().currentProject?.novelConfig.writingStyle).toBe('原有作者文风')
    expect(useProjectStore.getState().currentProject?.novelConfig.genre).toBe('都市')
  })

  it('extracts style in previewOnly mode without writing to project_core or mutating project store', async () => {
    const prompts: string[] = []
    const chapters = makeChapters(20)
    const context: WorkflowContext = {
      runId: 'style-preview-run',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      data: {},
      cancelled: false,
    }

    const command = new AnalyzeWritingStyleCommand(
      { chapters, previewOnly: true },
      workflowRuntimeDependencies,
    )
    vi.spyOn(
      command as unknown as { callLLMResult: (prompt: string) => Promise<unknown> },
      'callLLMResult',
    ).mockImplementation(async (prompt: string) => {
      prompts.push(prompt)
      return { content: '风格档案：\n- 节奏与结构：短句推进', finishReason: 'stop', receipt: {} }
    })

    const result = await command.execute({
      step: { id: 's2', name: { key: 'import.style' }, status: 'running', logs: [] },
      context,
      callbacks: { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() },
    })

    expect(result).toContain('短句推进')
    expect(prompts[0]).toContain('第3章正文标记_')
    expect(prompts[0]).toContain('第10章正文标记_')
    expect(prompts[0]).not.toContain('第1章正文标记_')
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:project-core-update')).toBe(false)
    expect(useProjectStore.getState().currentProject?.novelConfig.writingStyle).toBe('原有作者文风')
  })

  it('preserves all 5 sampleTexts intact and releases main generation run on previewOnly success and failure', async () => {
    const prompts: string[] = []
    const cancelSpy = vi.fn(async () => undefined)
    const mainOwnedDeps = {
      createRuntime: async () => ({
        mainOwned: true,
        execute: async <T>(op: (arg: { session: { complete: () => Promise<never> } }) => Promise<T>) => op({
          session: { complete: async () => { throw new Error('unused') } },
        }),
        close: async () => undefined,
      }),
    }
    const sampleTexts = Array.from({ length: 5 }, (_, i) => `第${i + 1}段标题\n${`样本标记_${i + 1}_`.padEnd(1800, '文')}`)
    const context: WorkflowContext = {
      runId: 'style-preview-5',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      data: {},
      cancelled: false,
      requestMainGenerationCancellation: cancelSpy,
    }
    const command = new AnalyzeWritingStyleCommand({ sampleTexts, previewOnly: true }, mainOwnedDeps as never)
    vi.spyOn(
      command as unknown as { callLLMResult: (prompt: string) => Promise<unknown> },
      'callLLMResult',
    ).mockImplementation(async (prompt: string) => {
      prompts.push(prompt)
      return { content: '五段完整提炼结果', finishReason: 'stop', receipt: {} }
    })

    const out = await command.execute({
      step: { id: 's3', name: { key: 'import.style' }, status: 'running', logs: [] },
      context,
      callbacks: { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() },
    })
    expect(out).toBe('五段完整提炼结果')
    for (let i = 1; i <= 5; i += 1) {
      expect(prompts[0]).toContain(`样本标记_${i}_`)
    }
    expect(cancelSpy).toHaveBeenCalledTimes(1)

    const failingCommand = new AnalyzeWritingStyleCommand({ sampleTexts, previewOnly: true }, mainOwnedDeps as never)
    vi.spyOn(
      failingCommand as unknown as { callLLMResult: () => Promise<unknown> },
      'callLLMResult',
    ).mockRejectedValue(new Error('PROVIDER_FAILED'))
    await expect(failingCommand.execute({
      step: { id: 's4', name: { key: 'import.style' }, status: 'running', logs: [] },
      context,
      callbacks: { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() },
    })).rejects.toThrow('PROVIDER_FAILED')
    expect(cancelSpy).toHaveBeenCalledTimes(2)
  })

  it('uses provided quantileChapters once in single-slot infer_novel_config and skips kb:search when referenceIsolated', async () => {
    const prompts: string[] = []
    const validReply = JSON.stringify({
      novelConfig: {
        genre: '奇幻', subGenre: '蒸汽', targetAudience: '男频', plotStructure: 'three_act',
        narrativePOV: 'third_limited', goldenFinger: '星盘', globalGuidance: '节奏紧凑',
        coreOutline: '核心大纲', worldSetting: '蒸汽城邦', protagonistProfile: '主角介绍',
      },
      architectureFiles: { premise: '故事前提', worldbuilding: '详细世界观', synopsis: '完整情节大纲' },
      characterCards: [{
        name: '林雾', role: 'protagonist', gender: '男', age: '22', appearance: '黑发', personality: '冷静',
        background: '学徒', abilities: '炼金', motivation: '寻真', relationships: [], arc: '成长', notes: '无',
        currentState: { location: '旧港', powerLevel: '初阶', physicalState: '健康', mentalState: '清醒', keyItems: '星盘', recentEvents: '启程', updatedAtChapter: 0 },
      }],
      otherCharacters: [],
    })
    const all = makeChapters(20)
    const quantiles = [all[2]!, all[5]!, all[9]!, all[13]!, all[17]!]
    const endpointsPlusQuantiles = [all[0]!, ...quantiles, all[19]!]
    const context: WorkflowContext = {
      runId: 'run-isolated-single-slot',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      data: {
        importRunPurpose: 'reference',
        importSkipKnowledge: false,
        chapters: endpointsPlusQuantiles,
        quantileChapters: quantiles,
        importRunTotalChapters: 20,
        importRunTotalWords: 40000,
      },
      cancelled: false,
    }
    const command = new InferGlobalSettingsCommand(
      workflowRuntimeDependencies,
      async request => ({ mode: 'reference-isolated', core: request.core, characterEntries: request.characterEntries }),
      false,
      true,
    )
    vi.spyOn(
      command as unknown as { callLLMResult: (prompt: string) => Promise<unknown> },
      'callLLMResult',
    ).mockImplementation(async (prompt: string) => {
      prompts.push(prompt)
      return { content: validReply, finishReason: 'stop', receipt: {} }
    })

    await command.execute({
      step: { id: 's5', name: { key: 'import.global' }, status: 'running', logs: [] },
      context,
      callbacks: { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() },
    })

    expect(invoke.mock.calls.some(([channel]) => channel === 'kb:search')).toBe(false)
    expect(prompts[0].split('第3章正文标记_').length - 1).toBe(1)
    expect(prompts[0].split('第6章正文标记_').length - 1).toBe(1)
    expect(prompts[0]).toContain('第18章正文标记_')
  })

  it('injects quantilePassages only once when falling back to infer_novel_config_with_vectors', async () => {
    const prompts: string[] = []
    const validReply = JSON.stringify({
      novelConfig: {
        genre: '奇幻', subGenre: '蒸汽', targetAudience: '男频', plotStructure: 'three_act',
        narrativePOV: 'third_limited', goldenFinger: '星盘', globalGuidance: '节奏紧凑',
        coreOutline: '核心大纲', worldSetting: '蒸汽城邦', protagonistProfile: '主角介绍',
      },
      architectureFiles: { premise: '故事前提', worldbuilding: '详细世界观', synopsis: '完整情节大纲' },
      characterCards: [{
        name: '林雾', role: 'protagonist', gender: '男', age: '22', appearance: '黑发', personality: '冷静',
        background: '学徒', abilities: '炼金', motivation: '寻真', relationships: [], arc: '成长', notes: '无',
        currentState: { location: '旧港', powerLevel: '初阶', physicalState: '健康', mentalState: '清醒', keyItems: '星盘', recentEvents: '启程', updatedAtChapter: 0 },
      }],
      otherCharacters: [],
    })
    const all = makeChapters(20)
    const quantiles = [all[2]!, all[5]!, all[9]!, all[13]!, all[17]!]
    const vectorFallbackTemplate = {
      key: 'infer_novel_config_with_vectors',
      name: 'vector-fallback',
      systemRole: 'editor',
      content: [
        'W={{sampled_worldview}}',
        'P={{sampled_protagonist}}',
        'C={{sampled_conflict}}',
        'S={{sampled_style}}',
      ].join('\n'),
    }
    const context: WorkflowContext = {
      runId: 'run-vector-fallback-dedup',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      data: {
        importRunPurpose: 'reference',
        importSkipKnowledge: true,
        chapters: quantiles,
        quantileChapters: quantiles,
        importRunTotalChapters: 20,
        importRunTotalWords: 40000,
      },
      cancelled: false,
    }
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'prompt:load-global') {
        return { templates: [vectorFallbackTemplate], diagnostics: [] }
      }
      if (channel === 'kb:search') return []
      if (channel === 'db:character-roster-read') return { status: 'empty', revision: 0, entries: [] }
      if (channel === 'fs:list-dir') return []
      return { success: true }
    })

    const command = new InferGlobalSettingsCommand(
      workflowRuntimeDependencies,
      async request => ({ mode: 'reference-isolated', core: request.core, characterEntries: request.characterEntries }),
      false,
      true,
    )
    vi.spyOn(
      command as unknown as { callLLMResult: (prompt: string) => Promise<unknown> },
      'callLLMResult',
    ).mockImplementation(async (prompt: string) => {
      prompts.push(prompt)
      return { content: validReply, finishReason: 'stop', receipt: {} }
    })

    const originalResolve = await import('../../../prompt-templates')
    const resolveSpy = vi.spyOn(originalResolve, 'resolvePromptTemplate').mockImplementation(async (key: string) => {
      if (key === 'infer_novel_config') return undefined
      if (key === 'infer_novel_config_with_vectors') return vectorFallbackTemplate as never
      return undefined
    })

    try {
      await command.execute({
        step: { id: 's-vec-dedup', name: { key: 'import.global' }, status: 'running', logs: [] },
        context,
        callbacks: { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() },
      })
    } finally {
      resolveSpy.mockRestore()
    }

    expect(prompts[0].split('第3章正文标记_').length - 1).toBe(1)
    expect(prompts[0].split('（请综合参考上方分位采样章节片段进行分析）').length - 1).toBe(3)
  })

  it('does not leak author project_core into isolated blueprint prompts', async () => {
    useProjectStore.setState({
      currentProject: {
        ...useProjectStore.getState().currentProject!,
        novelConfig: {
          ...useProjectStore.getState().currentProject!.novelConfig,
          worldSetting: '作者专属绝密世界观XYZ',
        },
      } as never,
    })
    const capturedPrompts: string[] = []
    const runtimeDeps = {
      createRuntime: async () => ({
        execute: async <T>(op: (arg: { session: { complete: (task: { messages: Array<{ content: string }> }) => Promise<unknown> } }) => Promise<T>) => op({
          session: {
            complete: async task => {
              capturedPrompts.push(task.messages.map(m => m.content).join('\n'))
              return {
                content: JSON.stringify({
                  blueprints: [{
                    chapterNumber: 1,
                    title: '参考第一章',
                    role: '开篇',
                    purpose: '引入核心冲突',
                    keyEvents: '关键事件推进',
                    characters: ['参考角色甲'],
                    relationships: [],
                    suspenseHook: '留下调查线索',
                  }],
                }),
                finishReason: 'stop',
                receipt: { budget: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } },
              }
            },
          },
        }),
        close: async () => undefined,
      }),
    }
    const context: WorkflowContext = {
      runId: 'run-isolated-bp',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      interfaceLocale: shown('zh-CN'),
      writingSkills: Object.freeze({}),
      data: {
        importRunPurpose: 'reference',
        chapters: makeChapters(1),
        novelConfigSummary: '作者专属绝密世界观XYZ',
      },
      cancelled: false,
    }
    const command = new InferBlueprintsPerChapterCommand(
      runtimeDeps as never,
      async req => ({ mode: 'reference-isolated', startChapter: req.startChapter, endChapter: req.endChapter, blueprints: req.blueprints }),
      true,
    )
    await command.execute({
      step: { id: 'bp1', name: { key: 'import.blueprints' }, status: 'running', logs: [] },
      context,
      callbacks: { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() },
    })
    expect(capturedPrompts[0]).not.toContain('作者专属绝密世界观XYZ')
  })

  it('streams multi-page chapters with bounded memory and forwards exact quantileChapters to inferGlobal', async () => {
    const total = 150
    const allChapters: ImportRunChapterSnapshot[] = Array.from({ length: total }, (_, index) => {
      const number = index + 1
      const content = `第${number}章_${'云海翻涌过群峰。'.repeat(180)}`
      return { number, title: `第${number}章 正文`, content, contentFingerprint: 'a'.repeat(64), contentSize: content.length }
    })
    const run: ImportRunSnapshot = {
      id: 'stream-run-1',
      purpose: 'reference',
      rootRunId: 'stream-run-1',
      effectNamespace: 'import:reference:stream-run-1',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: true,
      skipBlueprints: true,
      sourceDisplay: [{ displayName: 'long.txt', mediaType: 'text/plain', size: 1000 }],
      locale: 'zh-CN',
      stage: 'global',
      status: 'ready',
      completedBatches: {},
      resumable: true,
      cancelRequested: false,
      totalChapters: total,
      totalContentSize: 1000,
      manifestChapterCount: total,
      manifestContentSize: 1000,
      manifestWordCount: 100000,
      completedChapters: 0,
      createdAt: '',
      updatedAt: '',
    }
    let receivedQuantiles: number[] = []
    let receivedAll: number[] = []
    const lease = { owner: 'o', epoch: 1, expiresAt: Date.now() + 60_000 }
    const orchestrator = new ImportRunOrchestrator({
      interfaceLocale: shown('zh-CN'),
      getRun: async () => run,
      startOrResume: async () => ({ run: { ...run, status: 'running' }, execution: lease }),
      renewExecution: async () => lease,
      getEffectReceipt: async () => ({
        schemaVersion: 1,
        runId: run.id,
        effectNamespace: run.effectNamespace,
        effectKey: 'global-facts',
        stage: 'global',
        batchId: 'done',
        kind: 'project-global-facts',
        payloadHash: 'a'.repeat(64),
        state: 'committed',
        payload: {},
        effectReceipt: { mode: 'reference-isolated', core: {}, characterEntries: [] },
        createdAt: '',
        updatedAt: '',
      }),
      prepareEffectReceipt: async () => { throw new Error('unused') },
      commitEffectReceipt: async () => ({ receipt: { effectReceipt: {} } as never, run, cancelApplied: false }),
      replayCommittedEffect: async () => undefined,
      listChapters: async (_runId, after, limit) => allChapters.filter(c => c.number > after).slice(0, limit),
      importReference: async () => undefined,
      inferGlobal: async (chapters, stats, _r, commit) => {
        receivedAll = chapters.map(c => c.number)
        receivedQuantiles = (stats.quantileChapters ?? []).map(c => c.number)
        await commit({})
      },
      analyzeStyle: async () => undefined,
      inferBlueprints: async () => undefined,
      listBlueprintChapterNumbers: async () => new Set(),
      isAuthorDraftReplaced: async () => false,
      refresh: async () => undefined,
      completeBatch: async () => ({ cancelApplied: false, run }),
      advanceStage: async () => ({ ...run, stage: 'refresh' }),
      fail: async () => run,
      cancelAtBoundary: async () => run,
      complete: async () => ({ ...run, status: 'completed' }),
    })
    let receiptChecks = 0
    ;(orchestrator as unknown as { dependencies: { getEffectReceipt: () => Promise<unknown>; prepareEffectReceipt: () => Promise<unknown> } }).dependencies.getEffectReceipt = async () => {
      receiptChecks += 1
      return receiptChecks === 1 ? null : { state: 'committed' }
    }
    ;(orchestrator as unknown as { dependencies: { prepareEffectReceipt: () => Promise<unknown> } }).dependencies.prepareEffectReceipt = async () => ({ state: 'prepared' })

    await orchestrator.executeStage(run.id, 'global', 'o', { cancelled: false }, { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() })
    expect(receivedQuantiles).toEqual([16, 38, 68, 98, 128])
    expect(receivedAll).toEqual([1, 16, 38, 68, 98, 128, 150])
  })
})
