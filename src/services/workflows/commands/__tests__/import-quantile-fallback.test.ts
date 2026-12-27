import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { InferGlobalSettingsCommand, type ImportedChapter } from '../import-novel.command'
import { AnalyzeWritingStyleCommand } from '../analyze-style.command'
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
})
