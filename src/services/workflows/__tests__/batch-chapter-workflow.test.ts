import { note } from '../../../shared/failure'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'

import {
  createBatchChapterWorkflow,
  MAX_BATCH_CHAPTERS,
  MIN_BATCH_CHAPTERS,
  normalizeBatchChapterCount,
  type BatchChapterWorkflowParams,
} from '../batch-chapter-workflow'
import { createBatchRecoveryWorkflow } from '../draft-recovery-workflow'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import { useEditorStore } from '../../../stores/editor-store'
import { useLLMStore } from '../../../stores/llm-store'
import { useWorkflowStore, type WorkflowContext } from '../../../stores/workflow-store'
import type { GenerationBatchModelSwitch, GenerationBatchProgress, BeginGenerationBatchRequest } from '../../../shared/generation-owner-contract'
import { authorError } from '../../../i18n/app-errors'
import { shownFailure } from '../../../stores/__tests__/run-failure-expect'

const doubles = vi.hoisted(() => ({
  batch: null as GenerationBatchProgress | null,
  draftContents: new Map<number, string>(),
  guardChapterWriting: vi.fn(),
  invoke: vi.fn(),
  invokeWithProjectSession: vi.fn(),
  generateDraftExecute: vi.fn(),
  finalizeChapterExecute: vi.fn(),
  retryPublication: vi.fn(),
  repairPostProcess: vi.fn(),
  repairParams: [] as unknown[],
  switches: [] as unknown[],
  finalizeChapterParams: [] as unknown[],
  generateDraftChapterInfos: [] as Array<{ chapterNumber: number; wordsTarget?: number }>,
  generateDraftOptions: [] as Array<{ selectedCandidateDrafts?: Array<Record<string, unknown>>; resumeHandle?: { runId: string }; replacesRunId?: string }>,
}))

vi.mock('../../workflow-guards', async importOriginal => ({
  ...await importOriginal<typeof import('../../workflow-guards')>(),
  guardChapterWriting: doubles.guardChapterWriting,
}))

vi.mock('../../ipc-client', () => ({
  ipc: {
    invoke: (...args: unknown[]) => doubles.invoke(...args),
    invokeWithProjectSession: async (context: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'fs:check-exists') return false
      if (channel === 'generation:begin-batch') {
        const input = args[0] as BeginGenerationBatchRequest
        doubles.batch = { ...input, models: { drafting: input.modelId, finalization: input.modelId }, batchId: '合成批次', rootHandle: { projectId: 'test-project', epoch: 'lease-test-project', rootActionId: '合成根', runId: '合成批次' },
          completedChapters: [], nextChapterNumber: input.range.startChapter }
        return structuredClone(doubles.batch)
      }
      if (channel === 'generation:switch-batch-model') {
        const request = args[0] as GenerationBatchModelSwitch
        doubles.switches.push(request)
        doubles.batch!.models[request.stage] = request.modelId
        return undefined
      }
      if (channel === 'generation:read-batch' || channel === 'generation:confirm-batch-finalization') return structuredClone(doubles.batch)
      if (channel === 'generation:read') return { handle: args[0], status: 'running', nonReplayable: false, artifacts: [], ledger: { blockedCode: null } }
      if (channel === 'db:draft-get-full') {
        const item = doubles.batch?.completedChapters.find(item => item.draftId === args[0])
        if (item) return { ...item, id: item.draftId, status: 'draft', content: doubles.draftContents.get(item.draftId) ?? 'generated draft' }
      }
      return doubles.invokeWithProjectSession(context, channel, ...args)
    },
  },
}))

vi.mock('../commands/generate-draft.command', () => ({
  previousChapterEnding: (content: string) => content.slice(-1000),
  GenerateDraftCommand: class {
    chapterNumber: number
    constructor(
      chapterInfo: { chapterNumber: number; wordsTarget?: number },
      options: { selectedCandidateDrafts?: Array<Record<string, unknown>> },
    ) {
      this.chapterNumber = chapterInfo.chapterNumber
      doubles.generateDraftChapterInfos.push(chapterInfo)
      doubles.generateDraftOptions.push(options)
    }

    execute = async (params: { context: WorkflowContext }) => {
      const result = await doubles.generateDraftExecute(params)
      const batch = doubles.batch!
      doubles.draftContents.set(Number(params.context.data.draftId), result)
      batch.completedChapters.push({ chapterNumber: this.chapterNumber, draftId: Number(params.context.data.draftId),
        version: Number(params.context.data.draftVersion), contentHash: createHash('sha256').update(result).digest('hex'), sourceRunHandle: batch.rootHandle })
      if (batch.mode === 'draft_review') batch.nextChapterNumber = this.chapterNumber === batch.range.endChapter ? null : this.chapterNumber + 1
      return result
    }
  },
}))

vi.mock('../commands/finalize-chapter.command', () => ({
  RunFinalizePostProcessCommand: class {
    constructor(params: unknown) { doubles.repairParams.push(params) }

    execute = async (params: unknown) => {
      await doubles.repairPostProcess(params)
      const batch = doubles.batch!
      const pending = batch.completedChapters.find(item => item.characterStatePending)
      if (pending) return void delete pending.characterStatePending
      const item = batch.completedChapters.find(item => item.chapterNumber === batch.nextChapterNumber)!
      item.finalizationId = item.pendingFinalizationId
      item.pendingFinalizationId = undefined
      item.postProcessComplete = true
      batch.nextChapterNumber = item.chapterNumber === batch.range.endChapter ? null : item.chapterNumber + 1
    }
  },
  FinalizeChapterCommand: class {
    chapterNumber: number
    constructor(params: unknown) {
      this.chapterNumber = (params as { chapterNumber: number }).chapterNumber
      doubles.finalizeChapterParams.push(params)
    }

    execute = async (params: unknown) => {
      const result = await doubles.finalizeChapterExecute(params)
      const batch = doubles.batch!
      const item = batch.completedChapters.find(item => item.chapterNumber === this.chapterNumber)!
      item.finalizationId = `定稿${this.chapterNumber}`
      batch.nextChapterNumber = this.chapterNumber === batch.range.endChapter ? null : this.chapterNumber + 1
      return result
    }
  },
}))
vi.mock('../../finalization-client', async importOriginal => ({ ...await importOriginal<object>(), retryFinalizationPublication: doubles.retryPublication }))

const projectPath = 'C:\\test-project'

function projectSession() {
  return {
    projectId: 'test-project',
    leaseId: 'lease-test-project',
    projectPath,
  }
}

function resetWorkflowState() {
  useEditorStore.setState({
    tabs: [],
    activeTabId: null,
  })
  useWorkflowStore.setState({
    activeRuns: [],
    history: [],
    globalLogs: [],
    waitingRuns: {},
  })
  useProjectStore.setState({
    currentProject: {
      id: 'test-project',
      name: 'Test project',
      path: projectPath,
      sessionLease: 'lease-test-project',
      novelConfig: {},
    } as never,
  })
}

beforeEach(() => {
  doubles.batch = null
  doubles.draftContents.clear()
  vi.clearAllMocks()
  doubles.finalizeChapterParams.length = 0
  doubles.generateDraftChapterInfos.length = 0
  doubles.generateDraftOptions.length = 0
  resetWorkflowState()
  doubles.guardChapterWriting.mockResolvedValue({ ok: true })
  doubles.invoke.mockResolvedValue({ shown: false })
  doubles.invokeWithProjectSession.mockImplementation(async (
    _session: unknown,
    channel: string,
    ...args: unknown[]
  ) => {
    if (channel === 'db:blueprint-get') {
      const chapterNumber = Number(args[0])
      return {
        chapterNumber,
        title: `Chapter ${chapterNumber}`,
        role: 'development',
      }
    }
    if (channel === 'db:draft-get-latest') return null
    if (channel === 'db:revision-get-pending') return []
    throw new Error(`Unexpected IPC channel in batch workflow test: ${channel}`)
  })
  doubles.generateDraftExecute.mockImplementation(async ({ context }: { context: WorkflowContext }) => {
    context.data.draftPath = `draft-${context.runId}`
    context.data.draftId = 100 + doubles.generateDraftExecute.mock.calls.length
    context.data.draftVersion = 1
    return '稿'.repeat(3000)
  })
  doubles.finalizeChapterExecute.mockResolvedValue(undefined)
  doubles.retryPublication.mockResolvedValue({ success: true })
  doubles.repairPostProcess.mockResolvedValue(undefined)
})

describe('batch chapter workflow limits', () => {
  it('偏短草稿已保存，作者暂不定稿时以待确认态暂停自动定稿并释放锁，确认恢复后继续完成', async () => {
    doubles.generateDraftExecute.mockImplementationOnce(async ({ context }: { context: WorkflowContext }) => {
      context.data.draftPath = 'ai-novel://draft/101'
      context.data.draftId = 101
      context.data.draftVersion = 1
      return '她关上灯，回家了。'
    })
    const workflow = createBatchChapterWorkflow({
      projectPath, projectSession: projectSession(), startChapterNumber: 1, chapterCount: 2,
      generationModelId: 'batch-model', completionMode: 'auto_finalize',
    })
    await useWorkflowStore.getState().startWorkflow(workflow)
    expect(doubles.generateDraftExecute).toHaveBeenCalledTimes(1)
    expect(doubles.finalizeChapterExecute).not.toHaveBeenCalled()
    expect(doubles.batch?.completedChapters).toHaveLength(1)
    expect(useWorkflowStore.getState().activeRuns).toEqual([])
    expect(useWorkflowStore.getState().getResourceConflict(workflow)).toBeNull()
    const paused = useWorkflowStore.getState().history[0]
    expect(paused?.status).toBe('awaiting_confirmation')
    expect(paused?.confirmationPause).toMatchObject({
      kind: 'short_draft',
      chapterNumber: 1,
      batchId: doubles.batch!.batchId,
      draftId: 101,
    })
    expect(paused?.failure).toBeUndefined()
    expect(paused?.steps[0]?.status).toBe('awaiting_confirmation')
    expect(paused?.steps[0]?.failure).toBeUndefined()
    expect(paused?.steps[1]?.status).toBe('pending')
    expect(useWorkflowStore.getState().globalLogs.filter(entry => entry.level === 'error')).toEqual([])
    expect(useWorkflowStore.getState().globalLogs.some(entry => entry.message.includes('[取消]'))).toBe(false)
    const stageNotices = doubles.invoke.mock.calls.filter(([channel]) => channel === 'window:notify-stage').map(([, payload]) => payload)
    expect(stageNotices).toEqual([{
      title: '第 1 章草稿偏短，待确认',
      body: '第 1 章草稿偏短，已保存，待你确认后再继续自动定稿。',
    }])

    await useWorkflowStore.getState().startWorkflow(await createBatchRecoveryWorkflow(projectSession(), doubles.batch!.batchId))
    expect(doubles.finalizeChapterParams[0]).toMatchObject({ draftContent: '她关上灯，回家了。', draftPath: 'ai-novel://draft/101' })
    expect(doubles.generateDraftExecute).toHaveBeenCalledTimes(2)
    expect(doubles.finalizeChapterExecute).toHaveBeenCalledTimes(2)
    expect(useWorkflowStore.getState().history[0]?.status).toBe('completed')
  })

  it.each([
    ['zh-CN', 'zh-CN', '第 2 章草稿偏短，待确认', '第 2 章草稿偏短，已保存，待你确认后再继续自动定稿。'],
    ['en-US', 'en-US', 'Chapter 2 short draft needs confirmation', 'Chapter 2 draft is short and saved. Confirm before resuming auto-finalization.'],
    ['ja-JP', 'en-US', '第2章の草稿は短めのため確認待ち', '第2章の草稿は短めのため保存しました。確認してから自動確定を再開してください。'],
  ] as const)('中途第 2 章偏短暂停时三语通知与步骤状态准确指向第 2 章，不混淆真实取消（%s）', async (interfaceLocale, copyLoc, title, body) => {
    useLocaleStore.setState({ interfaceLocale, locale: copyLoc })
    try {
      doubles.generateDraftExecute
        .mockImplementationOnce(async ({ context }: { context: WorkflowContext }) => {
          context.data.draftPath = 'ai-novel://draft/101'
          context.data.draftId = 101
          context.data.draftVersion = 1
          return '稿'.repeat(3000)
        })
        .mockImplementationOnce(async ({ context }: { context: WorkflowContext }) => {
          context.data.draftPath = 'ai-novel://draft/102'
          context.data.draftId = 102
          context.data.draftVersion = 1
          return '太短了。'
        })
      const workflow = createBatchChapterWorkflow({
        projectPath, projectSession: projectSession(), startChapterNumber: 1, chapterCount: 3,
        generationModelId: 'batch-model', completionMode: 'auto_finalize', locale: copyLoc,
      })
      await useWorkflowStore.getState().startWorkflow(workflow)
      const paused = useWorkflowStore.getState().history[0]
      expect(paused?.status).toBe('awaiting_confirmation')
      expect(paused?.steps.map(step => step.status)).toEqual(['completed', 'awaiting_confirmation', 'pending'])
      const stageNotices = doubles.invoke.mock.calls.filter(([channel]) => channel === 'window:notify-stage').map(([, payload]) => payload)
      expect(stageNotices).toEqual([{ title, body }])
    } finally {
      useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
    }
  })

  it('作者主动取消批量自动定稿仍记为已取消，且不发待确认通知', async () => {
    doubles.generateDraftExecute.mockImplementationOnce(async ({ context }: { context: WorkflowContext }) => {
      context.data.draftPath = 'ai-novel://draft/101'
      context.data.draftId = 101
      context.data.draftVersion = 1
      useWorkflowStore.getState().cancelWorkflow(context.runId)
      return '她关上灯，回家了。'
    })
    const workflow = createBatchChapterWorkflow({
      projectPath, projectSession: projectSession(), startChapterNumber: 1, chapterCount: 2,
      generationModelId: 'batch-model', completionMode: 'auto_finalize',
    })
    await useWorkflowStore.getState().startWorkflow(workflow)
    const cancelled = useWorkflowStore.getState().history[0]
    expect(cancelled?.status).toBe('cancelled')
    expect(cancelled?.steps[0]?.status).toBe('cancelled')
    const stageNotices = doubles.invoke.mock.calls.filter(([channel]) => channel === 'window:notify-stage')
    expect(stageNotices).toEqual([])
  })

  it('恢复偏短草稿自动定稿前，当前草稿页签存在未保存的不同正文时拦下且保留批次进度', async () => {
    const shortText = '她关上灯，回家了。'
    const editedUnsaved = '她关上灯，又在门口停住了脚步。'
    doubles.generateDraftExecute.mockImplementationOnce(async ({ context }: { context: WorkflowContext }) => {
      context.data.draftPath = 'ai-novel://draft/101'
      context.data.draftId = 101
      context.data.draftVersion = 1
      return shortText
    })
    await useWorkflowStore.getState().startWorkflow(createBatchChapterWorkflow({
      projectPath, projectSession: projectSession(), startChapterNumber: 1, chapterCount: 2,
      generationModelId: 'batch-model', completionMode: 'auto_finalize',
    }))
    useEditorStore.setState({
      tabs: [{
        id: 'ai-novel://draft/101',
        name: '第1章',
        type: 'chapter',
        chapterNumber: 1,
        draftId: 101,
        filePath: 'ai-novel://draft/101',
        projectKey: projectPath,
        content: editedUnsaved,
        savedContent: shortText,
        dirty: true,
      }],
      activeTabId: 'ai-novel://draft/101',
    })

    await useWorkflowStore.getState().startWorkflow(await createBatchRecoveryWorkflow(projectSession(), doubles.batch!.batchId))
    const failedRun = useWorkflowStore.getState().history[0]!
    expect(failedRun.status).toBe('failed')
    expect(shownFailure(failedRun, 'zh-CN')).toContain('未保存的修改')
    expect(doubles.finalizeChapterExecute).not.toHaveBeenCalled()
    expect(doubles.generateDraftExecute).toHaveBeenCalledTimes(1)
    expect(useEditorStore.getState().tabs[0]?.content).toBe(editedUnsaved)
    expect(doubles.batch?.nextChapterNumber).toBe(1)
  })

  it('恢复偏短草稿自动定稿前，工作流启动后出现有效待合并修稿或修稿查询失败时均不执行定稿', async () => {
    const shortText = '她关上灯，回家了。'
    doubles.generateDraftExecute.mockImplementationOnce(async ({ context }: { context: WorkflowContext }) => {
      context.data.draftPath = 'ai-novel://draft/101'
      context.data.draftId = 101
      context.data.draftVersion = 1
      return shortText
    })
    await useWorkflowStore.getState().startWorkflow(createBatchChapterWorkflow({
      projectPath, projectSession: projectSession(), startChapterNumber: 1, chapterCount: 2,
      generationModelId: 'batch-model', completionMode: 'auto_finalize',
    }))

    const baseImpl = doubles.invokeWithProjectSession.getMockImplementation()!
    doubles.invokeWithProjectSession.mockImplementation(async (session: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'db:revision-get-pending' && args[0] === 101) return [{ id: 10 }]
      if (channel === 'db:revision-get-full' && args[0] === 10) {
        return { sourceDraft: { id: 101, chapterNumber: 1, version: 1, status: 'draft', content: shortText } }
      }
      return baseImpl(session, channel, ...args)
    })
    await useWorkflowStore.getState().startWorkflow(await createBatchRecoveryWorkflow(projectSession(), doubles.batch!.batchId))
    expect(shownFailure(useWorkflowStore.getState().history[0]!, 'zh-CN')).toContain('请先完成合并')
    expect(doubles.finalizeChapterExecute).not.toHaveBeenCalled()
    expect(doubles.generateDraftExecute).toHaveBeenCalledTimes(1)

    doubles.invokeWithProjectSession.mockImplementation(async (session: unknown, channel: string, ...args: unknown[]) => {
      if (channel === 'db:revision-get-pending' && args[0] === 101) throw new Error('NETWORK_ERROR')
      return baseImpl(session, channel, ...args)
    })
    await useWorkflowStore.getState().startWorkflow(await createBatchRecoveryWorkflow(projectSession(), doubles.batch!.batchId))
    expect(useWorkflowStore.getState().history[0]?.status).toBe('failed')
    expect(doubles.finalizeChapterExecute).not.toHaveBeenCalled()
    expect(doubles.generateDraftExecute).toHaveBeenCalledTimes(1)
  })

  it.each(['dirty-same-text', 'stale-revision', 'other-chapter-dirty'] as const)('恢复偏短草稿自动定稿不误拦截无冲突场景（%s）', async scenario => {
    const shortText = '她关上灯，回家了。'
    doubles.generateDraftExecute.mockImplementationOnce(async ({ context }: { context: WorkflowContext }) => {
      context.data.draftPath = 'ai-novel://draft/101'
      context.data.draftId = 101
      context.data.draftVersion = 1
      return shortText
    })
    await useWorkflowStore.getState().startWorkflow(createBatchChapterWorkflow({
      projectPath, projectSession: projectSession(), startChapterNumber: 1, chapterCount: 2,
      generationModelId: 'batch-model', completionMode: 'auto_finalize',
    }))

    if (scenario === 'dirty-same-text') {
      useEditorStore.setState({
        tabs: [{
          id: 'ai-novel://draft/101', name: '第1章', type: 'chapter', chapterNumber: 1, draftId: 101,
          filePath: 'ai-novel://draft/101', projectKey: projectPath, content: shortText, savedContent: shortText, dirty: true,
        }],
        activeTabId: 'ai-novel://draft/101',
      })
    } else if (scenario === 'stale-revision') {
      const baseImpl = doubles.invokeWithProjectSession.getMockImplementation()!
      doubles.invokeWithProjectSession.mockImplementation(async (session: unknown, channel: string, ...args: unknown[]) => {
        if (channel === 'db:revision-get-pending' && args[0] === 101) return [{ id: 10 }]
        if (channel === 'db:revision-get-full' && args[0] === 10) {
          return { sourceDraft: { id: 101, chapterNumber: 1, version: 1, status: 'draft', content: '旧版本短稿。' } }
        }
        return baseImpl(session, channel, ...args)
      })
    } else {
      useEditorStore.setState({
        tabs: [{
          id: 'ai-novel://draft/999', name: '第9章', type: 'chapter', chapterNumber: 9, draftId: 999,
          filePath: 'ai-novel://draft/999', projectKey: projectPath, content: '其他章节未保存草稿', savedContent: '', dirty: true,
        }],
        activeTabId: 'ai-novel://draft/999',
      })
    }

    await useWorkflowStore.getState().startWorkflow(await createBatchRecoveryWorkflow(projectSession(), doubles.batch!.batchId))
    expect(useWorkflowStore.getState().history[0]?.status).toBe('completed')
    expect(doubles.finalizeChapterExecute).toHaveBeenCalledTimes(2)
    expect(doubles.generateDraftExecute).toHaveBeenCalledTimes(2)
  })

  it.each([
    [undefined, MIN_BATCH_CHAPTERS],
    [0, MIN_BATCH_CHAPTERS],
    [-3, MIN_BATCH_CHAPTERS],
    [1, 1],
    ['4', 4],
    [MAX_BATCH_CHAPTERS, MAX_BATCH_CHAPTERS],
    [MAX_BATCH_CHAPTERS + 1, MAX_BATCH_CHAPTERS],
  ])('normalizes %p to the safe chapter count %p', (input, expected) => {
    expect(normalizeBatchChapterCount(input)).toBe(expected)
  })

  it('creates one complete chapter step per requested chapter and caps the count at ten', () => {
    const workflow = createBatchChapterWorkflow({
      projectPath: 'C:\\test-project',
      projectSession: {
        projectId: 'test-project',
        leaseId: 'lease-test-project',
        projectPath: 'C:\\test-project',
      },
      startChapterNumber: 4,
      chapterCount: 99,
      generationModelId: 'batch-model',
      completionMode: 'auto_finalize',
    })

    expect(workflow.type).toBe('batch_generate')
    expect(workflow.resourceKeys).toEqual(expect.arrayContaining([
      'character-roster',
      'continuity',
      'chapter-summary',
    ]))
    expect(workflow.steps).toHaveLength(MAX_BATCH_CHAPTERS)
    expect(workflow.steps[0]).toMatchObject({ name: { key: 'batch.auto-finalize', params: { chapter: 4 } } })
    expect(workflow.steps[MAX_BATCH_CHAPTERS - 1]).toMatchObject({ name: { key: 'batch.auto-finalize', params: { chapter: 13 } } })
  })
})

describe('batch chapter workflow generation model selection', () => {
  it.each(['发展', '开篇', '双线交汇', ' 高潮 ', '', '   ', undefined])(
    'passes stored blueprint role %j unchanged to the draft command', async role => {
      doubles.invokeWithProjectSession.mockImplementation(async (_session, channel) => {
        if (channel === 'db:blueprint-get') return { chapterNumber: 1, title: 'Chapter 1', role }
        if (channel === 'db:draft-get-latest') return null
        throw new Error(`Unexpected IPC: ${channel}`)
      })
      const workflow = createBatchChapterWorkflow({ projectPath, projectSession: projectSession(),
        startChapterNumber: 1, chapterCount: 1, generationModelId: 'batch-model', completionMode: 'draft_review' })
      await useWorkflowStore.getState().startWorkflow(workflow)
      expect(doubles.generateDraftChapterInfos).toEqual([expect.objectContaining({ role: role ?? '发展' })])
    },
  )

  it.each([
    [{ startState: '林舟刚逃出地牢', endState: '两人在渡口会合', mustAvoid: '不要揭示苏晚的身份', povCharacter: '苏晚' }, true],
    [{ startState: '', endState: ' ', mustAvoid: '', povCharacter: '' }, false],
  ])('passes the filled chapter bridge fields of the stored blueprint to the draft command (%o)', async (bridge, filled) => {
    doubles.invokeWithProjectSession.mockImplementation(async (_session, channel) => {
      if (channel === 'db:blueprint-get') return { chapterNumber: 1, title: 'Chapter 1', ...bridge }
      if (channel === 'db:draft-get-latest') return null
      throw new Error(`Unexpected IPC: ${channel}`)
    })
    const workflow = createBatchChapterWorkflow({ projectPath, projectSession: projectSession(),
      startChapterNumber: 1, chapterCount: 1, generationModelId: 'batch-model', completionMode: 'draft_review' })
    await useWorkflowStore.getState().startWorkflow(workflow)
    const [info] = doubles.generateDraftChapterInfos as Array<Record<string, unknown>>
    if (filled) expect(info).toMatchObject(bridge)
    else for (const key of Object.keys(bridge)) expect(info).not.toHaveProperty(key)
  })

  it('蓝图没有章名时，写作和自动定稿都收到空章名，不拿「第N章」当章名', async () => {
    doubles.invokeWithProjectSession.mockImplementation(async (_session, channel) => {
      if (channel === 'db:blueprint-get') return { chapterNumber: 1, title: '' }
      if (channel === 'db:draft-get-latest') return null
      throw new Error(`Unexpected IPC: ${channel}`)
    })
    const workflow = createBatchChapterWorkflow({ projectPath, projectSession: projectSession(),
      startChapterNumber: 1, chapterCount: 1, generationModelId: 'batch-model', completionMode: 'auto_finalize' })
    await useWorkflowStore.getState().startWorkflow(workflow)
    expect(doubles.generateDraftChapterInfos).toEqual([expect.objectContaining({ title: '' })])
    expect(doubles.finalizeChapterParams).toEqual([expect.objectContaining({ chapterInfo: expect.objectContaining({ title: '' }) })])
  })

  it('freezes one per-chapter target into the definition and every draft command', async () => {
    const input = {
      projectPath,
      projectSession: projectSession(),
      startChapterNumber: 1,
      chapterCount: 2,
      generationModelId: 'grok-selected-model',
      completionMode: 'draft_review' as const,
      chapterWordsTarget: 4200,
    }
    const workflow = createBatchChapterWorkflow(input)

    input.chapterWordsTarget = 9000
    expect(workflow).toMatchObject({
      chapterWordsTarget: 4200,
      resourceKeys: ['chapter:1', 'chapter:2'],
      readResourceKeys: ['novel-config', 'architecture', 'blueprints'],
    })

    await useWorkflowStore.getState().startWorkflow(workflow)

    expect(doubles.generateDraftChapterInfos).toEqual([
      expect.objectContaining({ chapterNumber: 1, wordsTarget: 4200 }),
      expect.objectContaining({ chapterNumber: 2, wordsTarget: 4200 }),
    ])
  })

  it('freezes a selected Grok model into the definition and every draft command context when the default changes mid-run', async () => {
    const params = {
      projectPath,
      projectSession: projectSession(),
      startChapterNumber: 1,
      chapterCount: 2,
      generationModelId: '  grok-selected-model  ',
      completionMode: 'auto_finalize',
    } satisfies BatchChapterWorkflowParams
    const workflow = createBatchChapterWorkflow(params)

    expect(workflow.generationModelId).toBe('grok-selected-model')
    params.generationModelId = 'glm-default-model'
    expect(workflow.generationModelId).toBe('grok-selected-model')

    useLLMStore.setState({ defaultModelId: 'default-before-run' })
    doubles.generateDraftExecute.mockImplementationOnce(async ({ context }: { context: WorkflowContext }) => {
      context.data.draftPath = `draft-${context.runId}`
      useLLMStore.setState({ defaultModelId: 'default-changed-mid-run' })
      return '稿'.repeat(3000)
    })

    await useWorkflowStore.getState().startWorkflow(workflow)

    expect(doubles.generateDraftExecute).toHaveBeenCalledTimes(2)
    expect(doubles.generateDraftExecute.mock.calls.map(([args]) => (
      (args as { context: WorkflowContext }).context.generationModelId
    ))).toEqual(['grok-selected-model', 'grok-selected-model'])
    expect(useLLMStore.getState().defaultModelId).toBe('default-changed-mid-run')
    expect(useWorkflowStore.getState().history[0]).toMatchObject({
      generationModelId: 'grok-selected-model',
      status: 'completed',
    })
  })

  it.each([
    ['zh-CN', '批量创作必须冻结一项可用的生成模型。'],
    ['en-US', 'Batch writing requires a frozen generation model.'],
  ] as const)('fails closed for an empty generation model in %s', (locale, expectedError) => {
    expect(() => createBatchChapterWorkflow({
      projectPath,
      projectSession: projectSession(),
      startChapterNumber: 1,
      chapterCount: 1,
      generationModelId: '   ',
      completionMode: 'auto_finalize',
      locale,
    })).toThrow(expectedError)
  })
})

describe('batch chapter workflow completion mode', () => {
  it('freezes draft-review mode for every chapter when caller settings change mid-run', async () => {
    const callerSettings = {
      completionMode: 'draft_review' as 'draft_review' | 'auto_finalize',
      locale: 'en-US' as 'zh-CN' | 'en-US',
    }
    const workflow = createBatchChapterWorkflow({
      projectPath,
      projectSession: projectSession(),
      startChapterNumber: 1,
      chapterCount: 2,
      generationModelId: 'grok-selected-model',
      completionMode: callerSettings.completionMode,
      locale: callerSettings.locale,
    } satisfies BatchChapterWorkflowParams)

    doubles.generateDraftExecute.mockImplementation(async ({ context }: { context: WorkflowContext }) => {
      context.data.draftPath = `draft-${context.runId}`
      context.data.draftId = 100 + doubles.generateDraftExecute.mock.calls.length
      context.data.draftVersion = 1
      callerSettings.completionMode = 'auto_finalize'
      callerSettings.locale = 'zh-CN'
      return '稿'.repeat(3000)
    })

    expect(workflow).toMatchObject({
      completionMode: 'draft_review',
      generationModelId: 'grok-selected-model',
    })

    await useWorkflowStore.getState().startWorkflow(workflow)

    expect(doubles.generateDraftExecute).toHaveBeenCalledTimes(2)
    expect(doubles.finalizeChapterParams).toEqual([])
    expect(doubles.finalizeChapterExecute).not.toHaveBeenCalled()
    expect(useWorkflowStore.getState().history[0]).toMatchObject({
      status: 'completed',
      steps: [
        {
          name: { key: 'batch.review-draft', params: { chapter: 1 } },
          result: 'Chapter 1 draft was generated and saved for review.',
          logs: [expect.stringContaining('Starting Chapter 1: generate a review draft.')],
        },
        {
          name: { key: 'batch.review-draft', params: { chapter: 2 } },
          result: 'Chapter 2 draft was generated and saved for review.',
          logs: [expect.stringContaining('Starting Chapter 2: generate a review draft.')],
        },
      ],
    })
  })

  it('reports workflow guard failures in the frozen English UI locale', async () => {
    doubles.guardChapterWriting.mockResolvedValue({
      ok: false,
      note: note('第 1 章还没有蓝图。', 'Chapter 1 has no blueprint yet.', '第1章のブループリントがまだありません。'),
    })
    const workflow = createBatchChapterWorkflow({
      projectPath,
      projectSession: projectSession(),
      startChapterNumber: 1,
      chapterCount: 1,
      generationModelId: 'grok-selected-model',
      completionMode: 'draft_review',
      locale: 'en-US',
    })

    await useWorkflowStore.getState().startWorkflow(workflow)

    expect(useWorkflowStore.getState().history[0]).toMatchObject({ status: 'failed' })
    expect(shownFailure(useWorkflowStore.getState().history[0], 'en-US')).toBe('Chapter 1 has no blueprint yet.')
    expect(doubles.generateDraftExecute).not.toHaveBeenCalled()
  })

  it('continues later review drafts without treating an earlier batch draft as finalized', async () => {
    const fullCandidate = `${'稿'.repeat(1350)}。`
    const generate = doubles.generateDraftExecute.getMockImplementation()!
    doubles.generateDraftExecute.mockImplementationOnce(async params => {
      await generate(params)
      return fullCandidate
    })
    doubles.guardChapterWriting.mockImplementation(async (chapterNumber?: number) => (
      chapterNumber === 2
        ? { ok: false, note: note('第 1 章尚未定稿', 'Chapter 1 is not finalized', '第1章は未定稿です。') }
        : { ok: true }
    ))
    const workflow = createBatchChapterWorkflow({
      projectPath,
      projectSession: projectSession(),
      startChapterNumber: 1,
      chapterCount: 2,
      generationModelId: 'grok-selected-model',
      completionMode: 'draft_review',
    })

    await useWorkflowStore.getState().startWorkflow(workflow)

    expect(useWorkflowStore.getState().history[0]).toMatchObject({ status: 'completed' })
    expect(doubles.generateDraftExecute).toHaveBeenCalledTimes(2)
    expect(doubles.generateDraftOptions).toEqual([
      { batchId: '合成批次', selectedCandidateDrafts: [] },
      {
        batchId: '合成批次',
        selectedCandidateDrafts: [{
          chapterNumber: 1,
          draftId: 101,
          version: 1,
          content: fullCandidate,
          required: true,
        }],
      },
    ])
    expect(doubles.finalizeChapterExecute).not.toHaveBeenCalled()
  })

  it('第三章只显式选择同批第二章，不把更早候选扩大为前驱', async () => {
    const workflow = createBatchChapterWorkflow({
      projectPath,
      projectSession: projectSession(),
      startChapterNumber: 1,
      chapterCount: 3,
      generationModelId: 'grok-selected-model',
      completionMode: 'draft_review',
    })
    await useWorkflowStore.getState().startWorkflow(workflow)
    expect(useWorkflowStore.getState().history[0]).toMatchObject({ status: 'completed' })
    expect(doubles.generateDraftOptions.map(options => options.selectedCandidateDrafts?.map(candidate => candidate.chapterNumber))).toEqual([[], [1], [2]])
    expect(doubles.finalizeChapterExecute).not.toHaveBeenCalled()
  })

  it('重建工作流读取原批次进度，跳过已保存章并保持同一预算根', async () => {
    const original = doubles.generateDraftExecute.getMockImplementation()!
    doubles.generateDraftExecute.mockImplementationOnce(original).mockRejectedValueOnce(new Error('连接中断'))
    const params: BatchChapterWorkflowParams = { projectPath, projectSession: projectSession(), startChapterNumber: 1,
      chapterCount: 3, generationModelId: '原模型', completionMode: 'draft_review' }
    await useWorkflowStore.getState().startWorkflow(createBatchChapterWorkflow(params))
    expect(useWorkflowStore.getState().history[0].status).toBe('failed')
    const root = structuredClone(doubles.batch!.rootHandle)
    await useWorkflowStore.getState().startWorkflow(createBatchChapterWorkflow({ ...params, resumeBatchId: doubles.batch!.batchId }))
    expect(useWorkflowStore.getState().history[0].status).toBe('completed')
    expect(doubles.generateDraftChapterInfos.map(item => item.chapterNumber)).toEqual([1, 2, 2, 3])
    expect(doubles.batch!.rootHandle).toEqual(root)
    expect(doubles.batch!.completedChapters.map(item => item.chapterNumber)).toEqual([1, 2, 3])
  })

  it('定稿已提交但发布失败时只重试原outbox和后处理，不再生成或再次定稿', async () => {
    const root = { projectId: 'test-project', epoch: '原会话', rootActionId: '原预算根', runId: '原批次' }
    doubles.batch = { batchId: '原批次', modelId: '原模型', models: { drafting: '原模型', finalization: '原模型' }, rootHandle: root, mode: 'auto_finalize', range: { startChapter: 1, endChapter: 1 },
      targetUnits: 2000, authorInputs: [], nextChapterNumber: 1,
      completedChapters: [{ chapterNumber: 1, draftId: 101, version: 1,
        contentHash: createHash('sha256').update('generated draft').digest('hex'), sourceRunHandle: root,
        pendingFinalizationId: '原定稿', postProcessComplete: false }] }
    const workflow = createBatchChapterWorkflow({ projectPath, projectSession: projectSession(), startChapterNumber: 1,
      chapterCount: 1, chapterWordsTarget: 2000, generationModelId: '原模型', completionMode: 'auto_finalize', resumeBatchId: '原批次' })
    await useWorkflowStore.getState().startWorkflow(workflow)
    expect(useWorkflowStore.getState().history[0].status).toBe('completed')
    expect(doubles.generateDraftExecute).not.toHaveBeenCalled()
    expect(doubles.finalizeChapterExecute).not.toHaveBeenCalled()
    expect(doubles.retryPublication).toHaveBeenCalledExactlyOnceWith('原定稿', projectSession())
    expect(doubles.repairPostProcess).toHaveBeenCalledOnce()
    expect(doubles.repairParams).toEqual([expect.objectContaining({ onlyFailed: true, retryInvalidResult: true, stopOnFailure: true })])
  })

  it.each([
    ['zh-CN', '已定稿，正文文件待确认：没有覆盖，正文文件夹里已有不同的同名文件。请移走再试。'],
    ['en-US', "Finalized, but the manuscript file is unconfirmed. Not overwritten: a different file with this name already exists in the manuscript folder. Move it and try again."],
  ] as const)('重试发布仍失败时按界面语言说明主进程的错误码（%s，#474）', async (locale, error) => {
    const root = { projectId: 'test-project', epoch: '原会话', rootActionId: '原预算根', runId: '原批次' }
    doubles.batch = { batchId: '原批次', modelId: '原模型', models: { drafting: '原模型', finalization: '原模型' }, rootHandle: root, mode: 'auto_finalize', range: { startChapter: 1, endChapter: 1 },
      targetUnits: 2000, authorInputs: [], nextChapterNumber: 1,
      completedChapters: [{ chapterNumber: 1, draftId: 101, version: 1,
        contentHash: createHash('sha256').update('generated draft').digest('hex'), sourceRunHandle: root,
        pendingFinalizationId: '原定稿', postProcessComplete: false }] }
    doubles.retryPublication.mockResolvedValueOnce({ success: false, committed: true, failure: { code: 'MANUSCRIPT_TARGET_CONFLICT' } })
    await useWorkflowStore.getState().startWorkflow(createBatchChapterWorkflow({ projectPath, projectSession: projectSession(), startChapterNumber: 1,
      chapterCount: 1, chapterWordsTarget: 2000, generationModelId: '原模型', completionMode: 'auto_finalize', resumeBatchId: '原批次', locale }))
    expect(useWorkflowStore.getState().history[0]).toMatchObject({ status: 'failed' })
    expect(shownFailure(useWorkflowStore.getState().history[0], locale)).toBe(error)
    expect(doubles.repairPostProcess).not.toHaveBeenCalled()
  })

  it.each([
    ['zh-CN', '这一章的定稿记录不在了，可能已删除。请刷新再看。'],
    ['en-US', 'This chapter’s finalization record is gone and may have been deleted. Refresh to check.'],
  ] as const)('重试发布时定稿记录已不在，不说定稿已提交（%s，#474）', async (locale, error) => {
    const root = { projectId: 'test-project', epoch: '原会话', rootActionId: '原预算根', runId: '原批次' }
    doubles.batch = { batchId: '原批次', modelId: '原模型', models: { drafting: '原模型', finalization: '原模型' }, rootHandle: root, mode: 'auto_finalize', range: { startChapter: 1, endChapter: 1 },
      targetUnits: 2000, authorInputs: [], nextChapterNumber: 1,
      completedChapters: [{ chapterNumber: 1, draftId: 101, version: 1,
        contentHash: createHash('sha256').update('generated draft').digest('hex'), sourceRunHandle: root,
        pendingFinalizationId: '原定稿', postProcessComplete: false }] }
    doubles.retryPublication.mockResolvedValueOnce({ success: false, committed: false, failure: { code: 'FINALIZATION_COMMIT_NOT_FOUND' } })
    await useWorkflowStore.getState().startWorkflow(createBatchChapterWorkflow({ projectPath, projectSession: projectSession(), startChapterNumber: 1,
      chapterCount: 1, chapterWordsTarget: 2000, generationModelId: '原模型', completionMode: 'auto_finalize', resumeBatchId: '原批次', locale }))
    expect(useWorkflowStore.getState().history[0]).toMatchObject({ status: 'failed' })
    expect(shownFailure(useWorkflowStore.getState().history[0], locale)).toBe(error)
  })

  it('keeps auto-finalize failure-stop semantics and does not start a later chapter', async () => {
    doubles.finalizeChapterExecute
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('post-process failed'))
    const workflow = createBatchChapterWorkflow({
      projectPath,
      projectSession: projectSession(),
      startChapterNumber: 1,
      chapterCount: 3,
      generationModelId: 'grok-selected-model',
      completionMode: 'auto_finalize',
      locale: 'en-US',
    })

    await useWorkflowStore.getState().startWorkflow(workflow)

    expect(doubles.generateDraftExecute).toHaveBeenCalledTimes(2)
    expect(doubles.finalizeChapterExecute).toHaveBeenCalledTimes(2)
    expect(doubles.finalizeChapterParams).toEqual([
      expect.objectContaining({ stopOnPostProcessFailure: true, eventSource: 'batch' }),
      expect.objectContaining({ stopOnPostProcessFailure: true, eventSource: 'batch' }),
    ])
    expect(useWorkflowStore.getState().history[0]).toMatchObject({
      status: 'failed',
      steps: [
        expect.objectContaining({ status: 'completed' }),
        expect.objectContaining({ status: 'failed' }),
        expect.objectContaining({ status: 'pending' }),
      ],
    })
  })

  it('freezes a positive source revision for an opened first batch draft', async () => {
    doubles.generateDraftExecute.mockImplementationOnce(async ({ context }: { context: WorkflowContext }) => {
      context.data.draftPath = 'ai-novel://draft/101'
      context.data.draftId = 101
      context.data.draftVersion = 1
      useEditorStore.setState({ tabs: [{
        id: 'opened-batch-draft',
        filePath: 'ai-novel://draft/101',
        type: 'chapter',
        projectKey: projectPath,
        contentRevision: 0,
      } as never] })
      return '稿'.repeat(3000)
    })
    try {
      const workflow = createBatchChapterWorkflow({ projectPath, projectSession: projectSession(),
        startChapterNumber: 1, chapterCount: 1, generationModelId: 'batch-model', completionMode: 'auto_finalize' })
      await useWorkflowStore.getState().startWorkflow(workflow)
      expect(doubles.finalizeChapterParams[0]).toMatchObject({
        snapshot: { contentRevision: 1, content: '稿'.repeat(3000), draftId: 101 },
      })
      expect(useEditorStore.getState().tabs[0].contentRevision).toBe(0)
    } finally {
      useEditorStore.setState({ tabs: [] })
    }
  })

  it('stops with an English error if a later blueprint disappears before execution', async () => {
    doubles.invokeWithProjectSession.mockImplementation(async (
      _session: unknown,
      channel: string,
      ...args: unknown[]
    ) => {
      if (channel === 'db:blueprint-get') {
        const chapterNumber = Number(args[0])
        return chapterNumber === 2
          ? null
          : { chapterNumber, title: `Chapter ${chapterNumber}`, role: 'development' }
      }
      if (channel === 'db:draft-get-latest') return null
      throw new Error(`Unexpected IPC channel in batch workflow test: ${channel}`)
    })
    const workflow = createBatchChapterWorkflow({
      projectPath,
      projectSession: projectSession(),
      startChapterNumber: 1,
      chapterCount: 2,
      generationModelId: 'grok-selected-model',
      completionMode: 'draft_review',
      locale: 'en-US',
    })

    await useWorkflowStore.getState().startWorkflow(workflow)

    expect(doubles.generateDraftExecute).toHaveBeenCalledOnce()
    expect(doubles.finalizeChapterExecute).not.toHaveBeenCalled()
    expect(shownFailure(useWorkflowStore.getState().history[0], 'en-US')).toBe('No blueprint was found for Chapter 2. Batch writing stopped.')
    expect(useWorkflowStore.getState().history[0]).toMatchObject({
      status: 'failed',
    })
  })
})

describe('恢复中断的批量运行', () => {
  afterEach(() => useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' }))

  it('日文界面下恢复，运行沿用英文文案，不回落成中文', async () => {
    useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: 'en-US' })
    doubles.batch = { batchId: '中断批次', modelId: '原模型', models: { drafting: '原模型', finalization: '原模型' }, mode: 'draft_review', range: { startChapter: 1, endChapter: 2 }, targetUnits: 3000,
      rootHandle: { projectId: 'test-project', epoch: 'lease-test-project', rootActionId: '原预算根', runId: '中断批次' },
      completedChapters: [], nextChapterNumber: 1, authorInputs: [] }

    await useWorkflowStore.getState().startWorkflow(await createBatchRecoveryWorkflow(projectSession(), '中断批次'))

    expect(useWorkflowStore.getState().history[0]).toMatchObject({ uiLocale: 'en-US', title: 'Batch review drafts · Chapters 1–2' })
  })

  describe('上一章的角色状态没更新成（#1356）', () => {
    const root = { projectId: 'test-project', epoch: 'lease-test-project', rootActionId: '原预算根', runId: '中断批次' }
    const contentHash = createHash('sha256').update('generated draft').digest('hex')
    beforeEach(() => {
      doubles.repairParams.length = 0
      doubles.batch = { batchId: '中断批次', modelId: '甲', models: { drafting: '甲', finalization: '甲' }, mode: 'auto_finalize', range: { startChapter: 1, endChapter: 3 }, targetUnits: 3000,
        rootHandle: root, authorInputs: [], nextChapterNumber: 3, completedChapters: [1, 2].map(chapterNumber => ({ chapterNumber, draftId: 100 + chapterNumber, version: 1,
          contentHash, sourceRunHandle: root, finalizationId: `定稿${chapterNumber}`, postProcessComplete: true, ...(chapterNumber === 2 ? { characterStatePending: ['character_cards'] } : {}) })) }
    })
    const resume = async () => {
      await useWorkflowStore.getState().startWorkflow(await createBatchRecoveryWorkflow(projectSession(), '中断批次'))
      return useWorkflowStore.getState().history[0]
    }

    it('先在原来的批次根下补上一章，再写下一章', async () => {
      const order: string[] = []
      doubles.repairPostProcess.mockImplementation(async ({ context }: { context: WorkflowContext }) => {
        expect(context).toMatchObject({ mainGenerationRootHandle: root, data: { generationBatchId: '中断批次' } })
        order.push('补')
      })
      const draft = doubles.generateDraftExecute.getMockImplementation()!
      doubles.generateDraftExecute.mockImplementation(async params => { order.push('写'); return draft(params) })
      expect((await resume()).status).toBe('completed')
      expect(order).toEqual(['补', '写'])
      expect(doubles.repairParams).toEqual([expect.objectContaining({ chapterNumber: 2, draftId: 102, onlyFailed: true, retryInvalidResult: true, stopOnFailure: true, stepKeys: ['character_cards'],
        finalizedSource: { draftId: 102, chapterNumber: 2, finalizationId: '定稿2', contentHash } })])
      expect(doubles.generateDraftChapterInfos.map(item => item.chapterNumber)).toEqual([3])
    })

    it('补不成就停在上一章，说的是同一句，不写下一章', async () => {
      doubles.repairPostProcess.mockRejectedValue(authorError(currentInterfaceLocale(), { note: note('后处理步骤失败：角色状态更新', 'Post-processing step failed', '後処理に失敗しました') }))
      const run = await resume()
      expect(run).toMatchObject({ status: 'failed', steps: [{ status: 'completed' }, { status: 'failed' }, { status: 'pending' }] })
      expect(shownFailure(run, 'zh-CN')).toBe('后处理步骤失败：角色状态更新')
      expect(doubles.generateDraftExecute).not.toHaveBeenCalled()
    })

    const castRemoved = () => authorError(currentInterfaceLocale(), { note: note('后处理步骤失败：角色状态更新，请重新定稿本章', 'Post-processing step failed', '後処理に失敗しました') }, { cause: 'FINALIZED_CHARACTER_ID_RETIRED' })
    it('有角色被删，补不了：告诉作者再点一次就往下写', async () => {
      doubles.repairPostProcess.mockRejectedValue(castRemoved())
      expect(shownFailure(await resume(), 'zh-CN')).toBe('有角色被删了，这章的角色没更新。请再点「继续此批次」。')
      expect(doubles.generateDraftExecute).not.toHaveBeenCalled()
    })

    it('有角色被删，停在末章：批次已写完，仍按原来的说法让作者重新定稿', async () => {
      delete doubles.batch!.completedChapters[1].characterStatePending
      doubles.finalizeChapterExecute.mockRejectedValue(castRemoved())
      expect(shownFailure(await resume(), 'zh-CN')).toContain('请重新定稿本章')
    })

    it('上一章的蓝图已经删掉：照样先补', async () => {
      doubles.invokeWithProjectSession.mockImplementation(async (_session, channel, chapterNumber) => {
        if (channel === 'db:blueprint-get') return chapterNumber === 2 ? null : { chapterNumber, title: '第三章' }
        if (channel === 'db:draft-get-latest') return null
        throw new Error(`Unexpected IPC: ${channel}`)
      })
      expect((await resume()).status).toBe('completed')
      expect(doubles.repairParams).toEqual([expect.objectContaining({ chapterNumber: 2, chapterTitle: '', chapterEntities: [] })])
    })

    it.each([
      ['角色没更新成，批次已经写完：记下结果，失败卡能给出去处', 'character_cards', { chapterNumber: 3, steps: { character_cards: { ok: false, error: 'FINALIZATION_GENERATION_CONTENT_FILTERED' } } }],
      ['要点没做成，批次还能继续：不记', 'chapter_notes', undefined],
    ])('停在末章。%s', async (_name, failedKey, outcome) => {
      delete doubles.batch!.completedChapters[1].characterStatePending
      doubles.finalizeChapterExecute.mockRejectedValue(new Error('后处理步骤失败'))
      const read = doubles.invokeWithProjectSession.getMockImplementation()!
      doubles.invokeWithProjectSession.mockImplementation(async (session, channel, ...args) => {
        if (channel === 'db:post-process-get-latest-run') return args[1] === '3' ? { id: '后处理3', allCriticalPassed: failedKey === 'character_cards', sourceLabel: '', createdAt: '', updatedAt: '' } : null
        if (channel === 'db:post-process-get-steps') return ['kb_import', 'chapter_notes', 'character_cards'].map(stepKey => ({ stepKey, label: stepKey, critical: stepKey !== 'character_cards',
          ok: stepKey !== failedKey, errorMsg: stepKey === failedKey ? 'FINALIZATION_GENERATION_CONTENT_FILTERED' : '' }))
        return read(session, channel, ...args)
      })
      const run = await resume()
      expect(run.status).toBe('failed')
      if (outcome) expect(run.finalizeOutcome).toMatchObject(outcome)
      else expect(run.finalizeOutcome).toBeUndefined()
    })

    it('没有要补的就不动已写完的章', async () => {
      delete doubles.batch!.completedChapters[1].characterStatePending
      expect((await resume()).status).toBe('completed')
      expect(doubles.repairParams).toEqual([])
    })
  })

  describe('换模型再继续（#1356）', () => {
    const route = (modelId: string) => useLLMStore.setState({ defaultModelId: '甲', stageModelIds: { finalization: modelId },
      models: ['甲', '乙', '丙'].map(id => ({ id, name: id, purposes: ['generation'] })) as never })
    beforeEach(() => {
      doubles.switches.length = 0
      doubles.batch = { batchId: '中断批次', modelId: '甲', models: { drafting: '甲', finalization: '甲' }, mode: 'auto_finalize', range: { startChapter: 1, endChapter: 2 }, targetUnits: 3000,
        rootHandle: { projectId: 'test-project', epoch: 'lease-test-project', rootActionId: '原预算根', runId: '中断批次' },
        completedChapters: [], nextChapterNumber: 1, authorInputs: [] }
    })

    it('按钮画出来之后设置又变了：换成按钮上写的那个，写稿仍用原来的模型', async () => {
      route('丙')
      const definition = await createBatchRecoveryWorkflow(projectSession(), '中断批次', { stage: 'finalization', modelId: '乙' })
      expect(doubles.switches).toEqual([{ batchId: '中断批次', stage: 'finalization', modelId: '乙' }])
      expect(definition.generationModelId).toBe('甲')
    })

    describe('停在写稿', () => {
      const blocked = { projectId: 'test-project', epoch: 'lease-test-project', rootActionId: '原预算根', runId: '被拦的运行' }
      const runs = () => doubles.generateDraftOptions.map(({ resumeHandle, replacesRunId }) => resumeHandle ? `续${resumeHandle.runId}` : replacesRunId ? `重开${replacesRunId}` : '新开')
      const stoppedWith = (currentChapterRun: GenerationBatchProgress['currentChapterRun'], failures: unknown[] = []) => {
        Object.assign(doubles.batch!, { mode: 'draft_review', currentChapterRunHandle: blocked, currentChapterRun })
        const write = doubles.generateDraftExecute.getMockImplementation()!
        for (const failure of failures) doubles.generateDraftExecute.mockImplementationOnce(async () => { throw failure })
        doubles.generateDraftExecute.mockImplementation(async params => {
          delete doubles.batch!.currentChapterRunHandle
          delete doubles.batch!.currentChapterRun
          return write(params)
        })
      }
      const resume = async (switchTo?: GenerationBatchModelSwitch) => {
        await useWorkflowStore.getState().startWorkflow(await createBatchRecoveryWorkflow(projectSession(), '中断批次', switchTo))
        return useWorkflowStore.getState().history[0]!
      }
      const unresumable = new Error("Error invoking remote method 'generation:execute': Error: GENERATION_DRAFT_RECOVERY_EVIDENCE_REQUIRED")

      it('换了写稿的模型：不去续旧运行，直接重开这一章，后面的章照常新开，都用新模型', async () => {
        stoppedWith({ modelId: '甲', composed: false })
        const run = await resume({ stage: 'drafting', modelId: '乙' })
        expect(run).toMatchObject({ status: 'completed', generationModelId: '乙' })
        expect(runs()).toEqual(['重开被拦的运行', '新开'])
      })

      it('没换模型，旧运行还能续：只续，不重开', async () => {
        stoppedWith({ modelId: '甲', composed: false })
        expect((await resume()).status).toBe('completed')
        expect(runs()).toEqual(['续被拦的运行', '新开'])
      })

      it('没换模型，旧运行续不了：重开这一章', async () => {
        stoppedWith({ modelId: '甲', composed: false }, [unresumable])
        expect((await resume()).status).toBe('completed')
        expect(runs()).toEqual(['续被拦的运行', '重开被拦的运行', '新开'])
      })

      it('这一章已有写好的正文：续不了也不重开', async () => {
        stoppedWith({ modelId: '甲', composed: true }, [unresumable])
        expect((await resume()).status).toBe('failed')
        expect(runs()).toEqual(['续被拦的运行'])
      })

      it('这一批的额度用完：说清楚要重新开批', async () => {
        stoppedWith({ modelId: '甲', composed: false }, [new Error('ROOT_BUDGET_EXHAUSTED')])
        expect(shownFailure(await resume(), 'zh-CN')).toBe('这一批的额度用完了。请点「不再恢复」，重新开批。')
        expect(runs()).toEqual(['续被拦的运行'])
      })
    })

    it('点「继续此批次」：设置换过也不换模型', async () => {
      route('乙')
      await createBatchRecoveryWorkflow(projectSession(), '中断批次')
      expect(doubles.switches).toEqual([])
    })

    it('批量自动定稿与补跑后处理都传入 skipBlueprintStateCheck 以避免逐章触发状态检查', async () => {
      doubles.batch = {
        ...doubles.batch!,
        mode: 'auto_finalize',
        completedChapters: [{
          chapterNumber: 1, draftId: 11, version: 1, contentHash: 'h1',
          sourceRunHandle: { projectId: 'test-project', epoch: 'lease-test-project', rootActionId: '原预算根', runId: '运行1' },
          finalizationId: '定稿1', postProcessComplete: false, characterStatePending: ['character_cards'],
        }],
        nextChapterNumber: 2,
      }
      await useWorkflowStore.getState().startWorkflow(await createBatchRecoveryWorkflow(projectSession(), '中断批次'))
      expect(doubles.repairParams).toEqual([expect.objectContaining({ chapterNumber: 1, skipBlueprintStateCheck: true })])
      expect(doubles.finalizeChapterParams).toEqual([expect.objectContaining({ chapterNumber: 2, skipBlueprintStateCheck: true })])
    })
  })

  describe('批量自动定稿透传草稿正文乐观哈希与并发修改冲突中止 (#1611)', () => {
    const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

    it('新生成章节与打开/未打开草稿标签两种情形均向 FinalizeChapterCommand 透传草稿正文 SHA-256 哈希', async () => {
      const ch1Text = '甲'.repeat(3000)
      const ch2Text = '乙'.repeat(3000)
      doubles.generateDraftExecute
        .mockImplementationOnce(async ({ context }: { context: WorkflowContext }) => {
          context.data.draftPath = 'ai-novel://draft/101'
          context.data.draftId = 101
          context.data.draftVersion = 1
          useEditorStore.setState({
            tabs: [{
              id: 'opened-tab-101',
              filePath: 'ai-novel://draft/101',
              type: 'chapter',
              projectKey: projectPath,
              contentRevision: 2,
            } as never],
          })
          return ch1Text
        })
        .mockImplementationOnce(async ({ context }: { context: WorkflowContext }) => {
          context.data.draftPath = 'ai-novel://draft/102'
          context.data.draftId = 102
          context.data.draftVersion = 1
          return ch2Text
        })

      await useWorkflowStore.getState().startWorkflow(createBatchChapterWorkflow({
        projectPath,
        projectSession: projectSession(),
        startChapterNumber: 1,
        chapterCount: 2,
        generationModelId: 'batch-model',
        completionMode: 'auto_finalize',
      }))

      expect(useWorkflowStore.getState().history[0]?.status).toBe('completed')
      expect(doubles.finalizeChapterParams[0]).toMatchObject({
        chapterNumber: 1,
        expectedDraftContentHash: sha256(ch1Text),
        snapshot: expect.objectContaining({
          draftId: 101,
          expectedDraftContentHash: sha256(ch1Text),
        }),
      })
      expect(doubles.finalizeChapterParams[1]).toMatchObject({
        chapterNumber: 2,
        expectedDraftContentHash: sha256(ch2Text),
      })
      expect((doubles.finalizeChapterParams[1] as { snapshot?: unknown }).snapshot).toBeUndefined()
    })

    it('常规已落盘草稿恢复与 #1608 偏短草稿确认恢复均透传已核验的草稿正文哈希', async () => {
      const shortText = '她推门进了雪夜。'
      const shortHash = sha256(shortText)
      const root = { projectId: 'test-project', epoch: 'lease-test-project', rootActionId: '原预算根', runId: '短稿批次' }
      doubles.draftContents.set(201, shortText)
      doubles.batch = {
        batchId: '短稿批次',
        modelId: 'batch-model',
        models: { drafting: 'batch-model', finalization: 'batch-model' },
        rootHandle: root,
        mode: 'auto_finalize',
        range: { startChapter: 1, endChapter: 1 },
        targetUnits: 3000,
        authorInputs: [],
        nextChapterNumber: 1,
        shortDraftChapter: 1,
        completedChapters: [{
          chapterNumber: 1,
          draftId: 201,
          version: 1,
          contentHash: shortHash,
          sourceRunHandle: root,
        }],
      }

      await useWorkflowStore.getState().startWorkflow(await createBatchRecoveryWorkflow(projectSession(), '短稿批次'))

      expect(useWorkflowStore.getState().history[0]?.status).toBe('completed')
      expect(doubles.finalizeChapterParams).toEqual([expect.objectContaining({
        chapterNumber: 1,
        draftContent: shortText,
        expectedDraftContentHash: shortHash,
      })])
    })

    it('主进程乐观哈希冲突中止本章定稿时，保留清晰提示且不确认收据也不启动后续章节', async () => {
      const conflictError = authorError(currentInterfaceLocale(), {
        code: 'SOURCE_DRAFT_CHANGED',
        note: note(
          '第 1 章草稿刚刚有新保存，已暂停自动定稿，请核对最新草稿后再定稿。',
          'Chapter 1 draft was just saved with new edits. Auto-finalization paused; check the latest draft before finalizing.',
          '第1章の草稿が新たに保存されたため、自動定稿を停止しました。最新の草稿を確認してから定稿してください。',
        ),
      })
      doubles.finalizeChapterExecute.mockRejectedValueOnce(conflictError)

      await useWorkflowStore.getState().startWorkflow(createBatchChapterWorkflow({
        projectPath,
        projectSession: projectSession(),
        startChapterNumber: 1,
        chapterCount: 2,
        generationModelId: 'batch-model',
        completionMode: 'auto_finalize',
      }))

      const run = useWorkflowStore.getState().history[0]!
      expect(run.status).toBe('failed')
      expect(run.steps[0]?.status).toBe('failed')
      expect(run.steps[1]?.status).toBe('pending')
      expect(shownFailure(run, 'zh-CN')).toBe('第 1 章草稿刚刚有新保存，已暂停自动定稿，请核对最新草稿后再定稿。')
      expect(doubles.generateDraftExecute).toHaveBeenCalledTimes(1)
      expect(doubles.finalizeChapterExecute).toHaveBeenCalledTimes(1)
    })
  })
})
