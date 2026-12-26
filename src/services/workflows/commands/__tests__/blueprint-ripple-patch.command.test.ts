import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLLMStore } from '../../../../stores/llm-store'
import type { StepCallbacks, WorkflowContext } from '../../../../stores/workflow-store'
import { shown } from '../../../../i18n/__tests__/shown-locale'
import { BlueprintRipplePatchCommand } from '../blueprint-ripple-patch.command'
import { blueprintRippleHash, type BlueprintRippleChapterSnapshot } from '../../../../shared/blueprint-ripple-patch'
import { useFakeModelStream, workflowRuntimeDependencies } from './workflow-generation-runtime.fixture'
import type { WorkflowMainGenerationSelection } from '../base-command'

const PROJECT_PATH = 'C:\\novels\\ripple-cmd'
const SESSION = { projectId: PROJECT_PATH, leaseId: 'lease-ripple', projectPath: PROJECT_PATH }
const originalGenerateStream = useFakeModelStream.getState().generateStream
const originalDefaultModelId = useLLMStore.getState().defaultModelId

const callbacks: StepCallbacks = {
  log: vi.fn(),
  setProgress: vi.fn(),
  appendText: vi.fn(),
}

function makeContext(): WorkflowContext {
  return {
    runId: 'ripple-run',
    projectPath: PROJECT_PATH,
    projectSession: SESSION,
    writingLanguage: 'zh-CN',
    uiLocale: 'zh-CN',
    interfaceLocale: shown('zh-CN'),
    writingSkills: {},
    data: {},
    cancelled: false,
  }
}

function bp(chapterNumber: number): BlueprintRippleChapterSnapshot {
  return {
    chapterNumber,
    title: `第${chapterNumber}章`,
    role: '发展',
    purpose: `目的${chapterNumber}`,
    keyEvents: `事件${chapterNumber}`,
    suspenseHook: `钩子${chapterNumber}`,
    startState: `起点${chapterNumber}`,
    endState: `终点${chapterNumber}`,
    mustAvoid: '',
    povCharacter: '林舟',
    characters: ['林舟'],
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useLLMStore.setState({ defaultModelId: 'model-planning' })
})

afterEach(() => {
  vi.restoreAllMocks()
  useLLMStore.setState({ defaultModelId: originalDefaultModelId })
  useFakeModelStream.setState({ generateStream: originalGenerateStream })
})

describe('BlueprintRipplePatchCommand', () => {
  it('runs a single structured-data call with blueprint-ripple-patch operation and seam anchors', async () => {
    const selections: WorkflowMainGenerationSelection[] = []
    let capturedPrompt = ''
    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (messages, streamCallbacks) => {
        capturedPrompt = messages[1]?.content ?? ''
        streamCallbacks.onDone?.(
          JSON.stringify({
            chapters: [
              { chapterNumber: 11, reason: '延后摊牌', patch: { keyEvents: '林舟先按兵不动' } },
            ],
            downstreamImpactWarning: '请确认第 13 章衔接。',
          }),
          undefined,
          'stop',
        )
        return 'ripple-req'
      }),
    })

    const all = [bp(10), bp(11), bp(12), bp(13)]
    const command = new BlueprintRipplePatchCommand(
      {
        startChapter: 11,
        endChapter: 12,
        instruction: '延后摊牌',
        allBlueprints: all,
        finalizedChapters: new Set(),
        lockedChapters: new Set(),
        lockedFields: new Set(),
        novelContext: { name: '雾港' },
        characterSummaries: [{ name: '林舟', role: 'protagonist' }],
        timelineHighlights: [],
      },
      {
        createRuntime: async (options, main) => {
          if (main) selections.push(main.selection)
          return workflowRuntimeDependencies.createRuntime(options, main)
        },
      },
    )

    const result = await command.execute({ step: {}, context: makeContext(), callbacks })
    expect(selections[0]).toMatchObject({
      operation: 'blueprint-ripple-patch',
      output: 'structured-data',
      skillStages: ['planning'],
      selectedBlueprintChapterNumbers: [10, 11, 12, 13],
    })
    const payload = JSON.parse(capturedPrompt) as { readOnlySeamAnchors: { before?: { chapterNumber: number }; after?: { chapterNumber: number } } }
    expect(payload.readOnlySeamAnchors.before?.chapterNumber).toBe(10)
    expect(payload.readOnlySeamAnchors.after?.chapterNumber).toBe(13)
    expect(result.proposals).toHaveLength(1)
    expect(result.proposals[0]!.baseBlueprintHash).toBe(blueprintRippleHash(all[1]!))
    expect(result.downstreamImpactWarning).toBe('请确认第 13 章衔接。')
  })

  it('maps unparseable or array-envelope replies to a localized author error', async () => {
    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.('[{"chapters":[]}]', undefined, 'stop')
        return 'ripple-bad-req'
      }),
    })

    const command = new BlueprintRipplePatchCommand(
      {
        startChapter: 11,
        endChapter: 12,
        instruction: '延后摊牌',
        allBlueprints: [bp(11), bp(12)],
        finalizedChapters: new Set(),
        lockedChapters: new Set(),
        lockedFields: new Set(),
        novelContext: { name: '雾港' },
        characterSummaries: [],
        timelineHighlights: [],
      },
      workflowRuntimeDependencies,
    )

    await expect(command.execute({ step: {}, context: makeContext(), callbacks })).rejects.toThrow('蓝图微调结果无法解析，请重试。')
  })

  it('preserves literal <think> tags inside JSON values, accepts leading <think> reasoning, and rejects <think>-stitched chapter numbers via execute', async () => {
    const makeCommand = () => new BlueprintRipplePatchCommand(
      {
        startChapter: 11,
        endChapter: 12,
        instruction: '延后摊牌',
        allBlueprints: [bp(11), bp(12)],
        finalizedChapters: new Set(),
        lockedChapters: new Set(),
        lockedFields: new Set(),
        novelContext: { name: '雾港' },
        characterSummaries: [],
        timelineHighlights: [],
      },
      workflowRuntimeDependencies,
    )

    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(
          '{"chapters":[{"chapterNumber":11,"reason":"保留标签","patch":{"title":"A<think>B</think>C"}}]}',
          undefined,
          'stop',
        )
        return 'ripple-literal-think'
      }),
    })
    const literalResult = await makeCommand().execute({ step: {}, context: makeContext(), callbacks })
    expect(literalResult.proposals).toHaveLength(1)
    expect(literalResult.proposals[0]!.after.title).toBe('A<think>B</think>C')

    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(
          '{"chapters":[{"chapterNumber":1<think>x</think>1,"patch":{"title":"Changed"}}]}',
          undefined,
          'stop',
        )
        return 'ripple-stitched-think'
      }),
    })
    await expect(makeCommand().execute({ step: {}, context: makeContext(), callbacks })).rejects.toThrow('蓝图微调结果无法解析，请重试。')

    useFakeModelStream.setState({
      generateStream: vi.fn<typeof originalGenerateStream>(async (_messages, streamCallbacks) => {
        streamCallbacks.onDone?.(
          '<think>reasoning</think>\n{"chapters":[{"chapterNumber":11,"reason":"前置思考","patch":{"title":"Changed"}}]}',
          undefined,
          'stop',
        )
        return 'ripple-leading-think'
      }),
    })
    const leadingResult = await makeCommand().execute({ step: {}, context: makeContext(), callbacks })
    expect(leadingResult.proposals).toHaveLength(1)
    expect(leadingResult.proposals[0]!.after.title).toBe('Changed')
  })
})
