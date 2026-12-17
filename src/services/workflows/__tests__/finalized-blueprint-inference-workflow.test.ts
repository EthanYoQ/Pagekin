import { afterEach, describe, expect, it, vi } from 'vitest'
import { shown } from '../../../i18n/__tests__/shown-locale'
import { useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import type { ProjectData, ProjectSessionContext } from '../../../shared/ipc-channels'
import type { StepCallbacks, WorkflowContext } from '../../../stores/workflow-store'
import { createFinalizedBlueprintInferenceWorkflow } from '../finalized-blueprint-inference-workflow'

const harness = vi.hoisted(() => ({
  blueprints: new Set<number>(),
  calls: [] as Array<{ numbers: number[]; titles: string[]; contents: string[]; priorNumbers: number[] }>,
  gainBlueprintFor: new Set<number>(),
  gainAfterFirstBatch: false,
  batches: 0,
  titlesRepeatFlags: [] as boolean[],
  sameTitle: null as string | null,
}))

vi.mock('../commands/infer-finalized-blueprints.command', () => ({
  InferFinalizedBlueprintsCommand: class {
    async execute({ context }: { context: WorkflowContext }) {
      const chapters = context.data.chapters as Array<{ number: number; title: string; content: string }>
      const prior = (context.data.inferredBlueprintPrior as Array<{ chapterNumber: number }> | undefined) ?? []
      harness.titlesRepeatFlags.push(context.data.finalizedBlueprintTitlesRepeat === true)
      harness.calls.push({
        numbers: chapters.map(chapter => chapter.number),
        titles: chapters.map(chapter => chapter.title),
        contents: chapters.map(chapter => chapter.content),
        priorNumbers: prior.map(chapter => chapter.chapterNumber),
      })
      for (const chapter of chapters) harness.blueprints.add(chapter.number)
      harness.batches += 1
      if (harness.gainAfterFirstBatch && harness.batches === 1) {
        for (const chapter of harness.gainBlueprintFor) harness.blueprints.add(chapter)
      }
      context.data.lastInferredBlueprints = chapters.map(chapter => ({
        chapterNumber: chapter.number,
        title: chapter.title,
        role: '发展',
        purpose: '',
        keyEvents: `第${chapter.number}章事件`,
        characters: ['主角'],
        suspenseHook: '',
        userGuidance: '',
        notes: '',
        notesUpdatedAt: '',
      }))
    }
  },
}))

const PROJECT_PATH = 'C:\\tmp\\vela-finalized-infer'

function project(): ProjectData {
  return {
    id: 'project-1',
    name: '反推项目',
    path: PROJECT_PATH,
    sessionLease: 'lease-project-1',
    novelConfig: {
      genre: '玄幻',
      subGenre: '',
      targetAudience: '全龄',
      totalChapters: 10,
      wordsPerChapter: 3000,
      plotStructure: 'three_act',
      narrativePOV: 'third_limited',
      coreOutline: '大纲',
      worldSetting: '世界观',
      goldenFinger: '',
      protagonistProfile: '主角',
      globalGuidance: '',
    },
    characterStates: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function sessionOf(current: ProjectData): ProjectSessionContext {
  return { projectId: current.id, leaseId: current.sessionLease ?? '', projectPath: current.path }
}

const drafts = Array.from({ length: 7 }, (_, index) => {
  const chapterNumber = index + 1
  return {
    id: 100 + chapterNumber,
    chapterNumber,
    chapterTitle: `定稿章名${chapterNumber}`,
    version: 2,
    status: 'finalized',
    source: 'write',
    contentId: chapterNumber,
    wordCount: chapterNumber * 100,
    sourceDependencies: [],
    dependenciesStale: false,
    finalizationId: `final-${chapterNumber}`,
    createdAt: '',
    updatedAt: '',
  }
})
drafts.push({
  ...drafts[0]!,
  id: 300,
  chapterNumber: 1,
  version: 1,
  status: 'superseded',
})

function stubIpcInvoke() {
  const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'db:draft-list-all') {
      return drafts.map(draft => ({
        ...draft,
        chapterTitle: harness.sameTitle ?? draft.chapterTitle,
      }))
    }
    if (channel === 'db:finalized-chapters-without-blueprint') {
      const seen = new Set<number>()
      return drafts
        .filter(draft => draft.status === 'finalized' && !harness.blueprints.has(draft.chapterNumber))
        .sort((left, right) => (
          left.chapterNumber - right.chapterNumber
          || right.version - left.version
          || right.id - left.id
        ))
        .filter(draft => {
          if (seen.has(draft.chapterNumber)) return false
          seen.add(draft.chapterNumber)
          return true
        })
        .map(draft => ({
          draftId: draft.id,
          chapterNumber: draft.chapterNumber,
          title: draft.chapterTitle,
          wordCount: draft.wordCount,
        }))
    }
    if (channel === 'db:project-core-get') {
      return { genre: '玄幻', coreOutline: '大纲', worldSetting: '世界观', protagonistProfile: '主角' }
    }
    if (channel === 'db:draft-get-full') {
      const draft = drafts.find(item => item.id === args[0])
      return draft ? { ...draft, content: `${draft.chapterTitle}的定稿正文，全文结尾。` } : null
    }
    throw new Error(`unexpected IPC ${channel}`)
  })
  vi.stubGlobal('window', {
    aiNovelAPI: {
      invoke,
      on: vi.fn(),
      once: vi.fn(),
      send: vi.fn(),
      setZoomLevel: vi.fn(),
      setZoomFactor: vi.fn(),
      getZoomLevel: vi.fn(),
    },
  })
  return invoke
}

function callbacks(): StepCallbacks {
  return { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() }
}

function contextOf(current: ProjectData): WorkflowContext {
  return {
    runId: 'finalized-infer-run',
    projectPath: current.path,
    projectSession: sessionOf(current),
    writingLanguage: 'zh-CN',
    uiLocale: 'zh-CN',
    interfaceLocale: shown('zh-CN'),
    data: {},
    cancelled: false,
  }
}

async function runWorkflow(chapterNumbers: readonly number[]) {
  const current = project()
  useProjectStore.setState({ currentProject: current })
  useLocaleStore.setState({ locale: 'zh-CN' })
  const definition = createFinalizedBlueprintInferenceWorkflow({ chapterNumbers }, current.path, sessionOf(current))
  const step = definition.steps[0]!
  const signals = callbacks()
  const context = contextOf(current)
  await step.executor({} as never, context, signals)
  return { definition, signals, context }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useProjectStore.setState({ currentProject: null })
  useLocaleStore.setState({ locale: 'zh-CN' })
  harness.blueprints.clear()
  harness.calls.length = 0
  harness.gainBlueprintFor.clear()
  harness.gainAfterFirstBatch = false
  harness.batches = 0
  harness.titlesRepeatFlags.length = 0
  harness.sameTitle = null
})

describe('finalized blueprint inference workflow', () => {
  it('only processes confirmed finalized chapters without a blueprint, in contiguous batches of at most three, and carries earlier results as prior context', async () => {
    stubIpcInvoke()
    harness.blueprints.add(3)
    harness.gainAfterFirstBatch = false
    const { definition, signals } = await runWorkflow([1, 2, 4, 5])

    expect(definition).toMatchObject({
      type: 'finalized_blueprint_inference',
      title: '为缺蓝图的定稿章反推蓝图',
    })
    expect(definition.steps.map(step => step.name)).toEqual([{ key: 'blueprints.infer-finalized' }])
    expect(harness.calls).toEqual([
      {
        numbers: [1, 2],
        titles: ['定稿章名1', '定稿章名2'],
        contents: ['定稿章名1的定稿正文，全文结尾。', '定稿章名2的定稿正文，全文结尾。'],
        priorNumbers: [],
      },
      {
        numbers: [4, 5],
        titles: ['定稿章名4', '定稿章名5'],
        contents: ['定稿章名4的定稿正文，全文结尾。', '定稿章名5的定稿正文，全文结尾。'],
        priorNumbers: [1, 2],
      },
    ])
    expect(harness.blueprints.has(6)).toBe(false)
    expect(signals.setProgress).toHaveBeenLastCalledWith(100)
    expect(signals.log).toHaveBeenCalledWith('开始为 4 章缺蓝图的定稿章反推蓝图（每批最多 3 章）...')
    expect(signals.log).toHaveBeenCalledWith('缺蓝图的定稿章蓝图反推结束')
  })

  it('skips a chapter that gained a blueprint between batches and only sends the remaining eligible chapters', async () => {
    stubIpcInvoke()
    harness.blueprints.add(3)
    harness.gainAfterFirstBatch = true
    harness.gainBlueprintFor.add(4)
    await runWorkflow([1, 2, 4, 5])

    expect(harness.calls.map(call => call.numbers)).toEqual([[1, 2], [5]])
  })

  it('marks repeated finalized chapter titles as unusable author titles', async () => {
    stubIpcInvoke()
    harness.blueprints.add(3)
    harness.sameTitle = '旧港'
    await runWorkflow([1, 2])

    expect(harness.titlesRepeatFlags).toEqual([true])
  })

  it('stops without calling the model when no confirmed finalized chapter is missing a blueprint', async () => {
    stubIpcInvoke()
    harness.blueprints.add(1)
    harness.blueprints.add(2)
    const { signals } = await runWorkflow([1, 2])

    expect(harness.calls).toEqual([])
    expect(signals.log).toHaveBeenCalledWith('没有缺蓝图的定稿章，蓝图未改动')
    expect(signals.setProgress).toHaveBeenLastCalledWith(100)
  })
})
