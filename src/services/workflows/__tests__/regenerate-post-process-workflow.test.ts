import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectSessionContext } from '../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../shared/project-session-context'
import { workflowResourceClaimsConflict } from '../../../shared/workflow-resource-claims'
import { canRegenerateFinalizationStep } from '../../../shared/finalization-generation'
import { describeFinalizationRefreshError } from '../../../shared/finalization-step-error'
import { runFinalizationGeneration } from '../../finalization-generation'
import { failureText } from '../../../i18n/app-errors'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useLLMStore } from '../../../stores/llm-store'
import { useProjectStore } from '../../../stores/project-store'
import { useWorkflowStore, workflowResourceKey } from '../../../stores/workflow-store'
import { isChapterProcessing } from '../../chapter-processing'
import { guardChapterWriting, guardRegeneratePostProcess } from '../../workflow-guards'
import { createChapterWorkflow, createRegeneratePostProcessWorkflow } from '../chapter-workflow'
import { ipc } from '../../ipc-client'

vi.mock('../../ipc-client', () => ({
  ipc: {
    invoke: vi.fn(async () => undefined),
    invokeWithProjectSession: vi.fn(),
  },
}))

const projectPath = 'C:/novels/regen-workflow'
const projectSession: ProjectSessionContext = Object.freeze({
  projectId: 'regen-project',
  leaseId: 'regen-lease',
  projectPath,
})
const source = {
  draftId: 10,
  finalizationId: 'finalized-2',
  chapterNumber: 2,
  contentHash: 'a'.repeat(64),
}

const originalProject = useProjectStore.getState()
const originalWorkflow = useWorkflowStore.getState()
const originalLLM = useLLMStore.getState()
const originalLocale = useLocaleStore.getState()

beforeEach(() => {
  vi.mocked(ipc.invokeWithProjectSession).mockReset()
  useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' })
  useProjectStore.setState({
    currentProject: {
      id: projectSession.projectId,
      sessionLease: projectSession.leaseId,
      path: projectPath,
      name: '单步重算作品',
      novelConfig: {
        genre: '奇幻', subGenre: '', targetAudience: '', totalChapters: 12, wordsPerChapter: 3000,
        plotStructure: 'three_act', narrativePOV: 'third_limited', coreOutline: '大纲', worldSetting: '',
        goldenFinger: '', protagonistProfile: '', globalGuidance: '',
      },
      characterStates: '',
      createdAt: '',
      updatedAt: '',
    },
  })
  setActiveProjectSessionContext(projectSession)
  useLLMStore.setState({
    models: [{
      id: 'model-main', name: '主力模型', provider: 'openai', protocol: 'openai', modelName: 'gpt-4.1',
      apiKey: 'synthetic-key', baseUrl: 'https://models.example/v1', temperature: 0.7, maxTokens: 2048,
      purposes: ['generation'],
    }],
    defaultModelId: 'model-main',
    loaded: true,
  })
  useWorkflowStore.setState({ activeRuns: [], history: [], waitingRuns: {} })
})

afterEach(() => {
  setActiveProjectSessionContext(null)
  useProjectStore.setState(originalProject, true)
  useWorkflowStore.setState(originalWorkflow, true)
  useLLMStore.setState(originalLLM, true)
  useLocaleStore.setState(originalLocale, true)
})

describe('已定稿章节单步重新生成守卫与工作流', () => {
  it('资源占用与非阻塞：chapter_notes 与 character_cards 单步重算互不冲突、不占 chapter:k 锁、不阻断第 k+1 章写作', () => {
    const notesDef = createRegeneratePostProcessWorkflow({
      chapterNumber: 2,
      projectPath,
      stepKey: 'chapter_notes',
    }, projectSession)
    const cardsDef = createRegeneratePostProcessWorkflow({
      chapterNumber: 2,
      projectPath,
      stepKey: 'character_cards',
    }, projectSession)
    const nextChapterDraftDef = createChapterWorkflow({
      projectPath,
      chapterNumber: 3,
      title: '第三章',
      role: '发展',
      purpose: '推进主线',
      characters: ['林岚'],
      keyEvents: '启程',
    }, projectSession)

    expect(notesDef.resourceKeys).toEqual([workflowResourceKey('chapter-summary')])
    expect(cardsDef.resourceKeys).toEqual([workflowResourceKey('character-roster'), workflowResourceKey('continuity')])
    expect(notesDef.resourceKeys).not.toContain(workflowResourceKey('chapter', 2))
    expect(cardsDef.resourceKeys).not.toContain(workflowResourceKey('chapter', 2))
    expect(workflowResourceClaimsConflict(notesDef, cardsDef)).toBe(false)
    expect(workflowResourceClaimsConflict(notesDef, nextChapterDraftDef)).toBe(false)
    expect(workflowResourceClaimsConflict(cardsDef, nextChapterDraftDef)).toBe(false)

    useWorkflowStore.setState({
      activeRuns: [{
        id: 'regen-active',
        projectPath,
        projectSession,
        writingLanguage: 'zh-CN',
        uiLocale: 'zh-CN',
        type: 'post_process',
        title: notesDef.title,
        status: 'running',
        steps: [],
        currentStepIndex: 0,
        createdAt: '',
        resourceKeys: notesDef.resourceKeys,
        readResourceKeys: notesDef.readResourceKeys,
        postProcessRegeneration: { chapterNumber: 2, stepKey: 'chapter_notes' },
      }],
    })
    expect(isChapterProcessing(projectPath, 2)).toBe(false)
  })

  it('单步刷新执行失败绝不写入 post_process_runs 或 markStepFailed，且第 k+1 章 guardChapterWriting 保持放行', async () => {
    const calledChannels: string[] = []
    let capturedBeginArg: unknown
    let activeRegenAtExecute: unknown
    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (_session: unknown, channel: string, ...args: unknown[]) => {
      calledChannels.push(channel)
      switch (channel) {
        case 'fs:read-json':
          return { success: false }
        case 'db:draft-get-finalized':
          return { id: 10, chapterNumber: 2, status: 'finalized', version: 1 }
        case 'db:continuity-read-source':
          return {
            status: 'valid',
            snapshot: { source, chapterTitle: '第二章', content: '正文', projectionGeneration: 0 },
          }
        case 'db:post-process-get-latest-run':
          return { id: 'pp-2', triggerSourceType: 'chapter_finalize', triggerSourceId: 'finalization:finalized-2', sourceLabel: '第2章定稿', allCriticalPassed: true, createdAt: '', updatedAt: '' }
        case 'db:post-process-get-steps':
          return [
            { stepKey: 'kb_import', label: '导入知识库', critical: true, ok: true, errorMsg: '', lastAttemptAt: '', attemptCount: 1 },
            { stepKey: 'chapter_notes', label: '章节剧情要点', critical: true, ok: true, errorMsg: '', lastAttemptAt: '', attemptCount: 1 },
            { stepKey: 'character_cards', label: '角色状态更新', critical: false, ok: true, errorMsg: '', lastAttemptAt: '', attemptCount: 1 },
          ]
        case 'finalization-generation:read':
          return {
            attemptCount: 1,
            view: { handle: { projectId: 'regen-project', epoch: 'regen-lease', rootActionId: 'root-1', runId: 'run-1' }, status: 'running', operation: 'finalized-chapter-notes', nonReplayable: true, ledger: {}, artifacts: [] },
            modelId: 'model-main',
            context: { slot: (args[0] as { slot: unknown }).slot },
            sourceStatus: 'current',
            effect: { success: true, stepKey: 'chapter_notes', chapterNotes: '旧要点', factCount: 1, blueprintUpdated: true },
          }
        case 'finalization-generation:begin':
          capturedBeginArg = args[0]
          return {
            attemptCount: 0,
            view: { handle: { projectId: 'regen-project', epoch: 'regen-lease', rootActionId: 'root-refresh', runId: 'run-refresh' }, status: 'running', operation: 'finalized-chapter-notes', nonReplayable: false, ledger: {}, artifacts: [] },
            modelId: 'model-main',
            context: { slot: (args[0] as { slot: unknown }).slot, refreshMode: true },
            sourceStatus: 'current',
          }
        case 'finalization-generation:execute':
          activeRegenAtExecute = useWorkflowStore.getState().activeRuns[0]?.postProcessRegeneration
          throw new Error('GENERATION_PROVIDER_AUTH_FAILED')
        case 'db:blueprint-get-all':
          return [{ chapterNumber: 2 }, { chapterNumber: 3 }]
        case 'db:character-get-all':
          return [{ id: 1 }]
        default:
          throw new Error(`unexpected channel ${channel}`)
      }
    }) as never)

    const guardBefore = await guardRegeneratePostProcess(2, 'chapter_notes', projectPath, projectSession)
    expect(guardBefore).toEqual({ ok: true })

    const definition = createRegeneratePostProcessWorkflow({
      chapterNumber: 2,
      projectPath,
      stepKey: 'chapter_notes',
    }, projectSession)
    const runId = await useWorkflowStore.getState().startWorkflow(definition, false)
    const finished = useWorkflowStore.getState().history.find(item => item.id === runId)
    expect(calledChannels).toContain('finalization-generation:execute')
    expect(capturedBeginArg).toMatchObject({ refreshMode: true, modelId: 'model-main' })
    expect(activeRegenAtExecute).toEqual({
      chapterNumber: 2,
      stepKey: 'chapter_notes',
    })
    expect(finished?.status).toBe('failed')
    expect(failureText(currentInterfaceLocale(), finished?.failure)).toBe('API Key 无效或没余额，请查设置再重试。')
    expect(calledChannels).not.toContain('db:post-process-create-run')
    expect(calledChannels).not.toContain('db:post-process-mark-step-failed')

    const nextChapterGuard = await guardChapterWriting(3, projectPath, projectSession)
    expect(nextChapterGuard).toEqual({ ok: true })
  })

  it('guardRegeneratePostProcess 拦截基线尚未生效的步骤并给出当前语言提示；刷新错误说明不误导重新定稿', async () => {
    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (_session: unknown, channel: string) => {
      switch (channel) {
        case 'db:draft-get-finalized':
          return { id: 10, chapterNumber: 2, status: 'finalized', version: 1 }
        case 'db:continuity-read-source':
          return { status: 'valid', snapshot: { source, chapterTitle: '第二章', content: '正文', projectionGeneration: 0 } }
        case 'db:post-process-get-latest-run':
          return { id: 'pp-2', sourceLabel: '', allCriticalPassed: false, createdAt: '', updatedAt: '' }
        case 'db:post-process-get-steps':
          return [
            { stepKey: 'chapter_notes', label: '章节剧情要点', critical: true, ok: false, errorMsg: 'FINALIZATION_GENERATION_INCOMPLETE', lastAttemptAt: '', attemptCount: 1 },
          ]
        case 'finalization-generation:read':
          return null
        default:
          throw new Error(`unexpected channel ${channel}`)
      }
    }) as never)

    const blockedZh = await guardRegeneratePostProcess(2, 'chapter_notes', projectPath, projectSession)
    expect(blockedZh.ok).toBe(false)
    expect(failureText(currentInterfaceLocale(), { note: blockedZh.note! })).toContain('章节剧情要点')

    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    const blockedEn = await guardRegeneratePostProcess(2, 'chapter_notes', projectPath, projectSession)
    expect(blockedEn.ok).toBe(false)
    expect(failureText(currentInterfaceLocale(), { note: blockedEn.note! })).toContain('Chapter plot notes')

    const textZh = (zh: string) => zh
    for (const code of ['ROOT_BUDGET_EXHAUSTED', 'GENERATION_CONTEXT_LENGTH_EXCEEDED', 'GENERATION_SOURCE_CHANGED']) {
      const msg = describeFinalizationRefreshError(code, textZh)
      expect(msg).toBeTruthy()
      expect(msg).not.toContain('重新定稿')
    }
    expect(describeFinalizationRefreshError('FINALIZATION_GENERATION_OUTCOME_UNKNOWN', textZh)).not.toContain('原有结果')
  })

  it('水位推进导致 recovery.effect === undefined 时，即使 post_process_steps.ok 为真，canRegenerateFinalizationStep 与守卫均拒绝刷新', async () => {
    const staleRecovery = {
      attemptCount: 1,
      view: {
        handle: { projectId: 'regen-project', epoch: 'regen-lease', rootActionId: 'root-1', runId: 'run-1' },
        status: 'running',
        operation: 'finalized-chapter-notes',
        nonReplayable: true,
        ledger: {},
        artifacts: [],
      },
      modelId: 'model-main',
      context: { slot: { source, stepKey: 'chapter_notes' as const } },
      sourceStatus: 'conflict' as const,
    }
    expect(canRegenerateFinalizationStep(staleRecovery as never, true)).toBe(false)
    expect(canRegenerateFinalizationStep(null, true)).toBe(true)
    expect(canRegenerateFinalizationStep(undefined, true)).toBe(false)

    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (_session: unknown, channel: string) => {
      switch (channel) {
        case 'db:draft-get-finalized':
          return { id: 10, chapterNumber: 2, status: 'finalized', version: 1 }
        case 'db:continuity-read-source':
          return { status: 'valid', snapshot: { source, chapterTitle: '第二章', content: '正文', projectionGeneration: 1 } }
        case 'db:post-process-get-latest-run':
          return { id: 'pp-2', sourceLabel: '', allCriticalPassed: true, createdAt: '', updatedAt: '' }
        case 'db:post-process-get-steps':
          return [
            { stepKey: 'chapter_notes', label: '章节剧情要点', critical: true, ok: true, errorMsg: '', lastAttemptAt: '', attemptCount: 1 },
          ]
        case 'finalization-generation:read':
          return staleRecovery
        default:
          throw new Error(`unexpected channel ${channel}`)
      }
    }) as never)

    const guard = await guardRegeneratePostProcess(2, 'chapter_notes', projectPath, projectSession)
    expect(guard.ok).toBe(false)
  })

  it('runFinalizationGeneration 在 begin 挂起窗口内取消时绝不误取消已生效基线根，并在 begin 返回后取消新建刷新运行', async () => {
    const cancelledRunIds: string[] = []
    let releaseBegin!: () => void
    const beginHeld = new Promise<void>(resolve => { releaseBegin = resolve })
    const slot = { source, stepKey: 'chapter_notes' as const }

    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (_session: unknown, channel: string, ...args: unknown[]) => {
      switch (channel) {
        case 'finalization-generation:read':
          return {
            attemptCount: 1,
            view: {
              handle: { projectId: 'regen-project', epoch: 'regen-lease', rootActionId: 'batch-root-paused', runId: 'baseline-sealed-run' },
              status: 'running',
              operation: 'finalized-chapter-notes',
              nonReplayable: true,
              ledger: {},
              artifacts: [],
            },
            modelId: 'model-main',
            context: { slot },
            sourceStatus: 'current',
            effect: { success: true, stepKey: 'chapter_notes', chapterNotes: '基线要点', factCount: 1, blueprintUpdated: true },
          }
        case 'finalization-generation:begin':
          await beginHeld
          return {
            attemptCount: 0,
            view: {
              handle: { projectId: 'regen-project', epoch: 'regen-lease', rootActionId: 'fresh-refresh-root', runId: 'fresh-refresh-run' },
              status: 'running',
              operation: 'finalized-chapter-notes',
              nonReplayable: false,
              ledger: {},
              artifacts: [],
            },
            modelId: 'model-main',
            context: { slot, refreshMode: true },
            sourceStatus: 'current',
          }
        case 'finalization-generation:cancel': {
          const payload = args[0] as { handle: { runId: string } }
          cancelledRunIds.push(payload.handle.runId)
          return { status: 'cancelled' }
        }
        default:
          throw new Error(`unexpected channel ${channel}`)
      }
    }) as never)

    let cancelled = false
    const promise = runFinalizationGeneration({
      session: projectSession,
      slot,
      refreshMode: true,
      modelId: () => 'model-main',
      cancelled: () => cancelled,
    })

    await vi.waitFor(() => expect(vi.mocked(ipc.invokeWithProjectSession)).toHaveBeenCalledWith(
      expect.anything(),
      'finalization-generation:begin',
      expect.objectContaining({ refreshMode: true }),
    ))
    cancelled = true
    await new Promise<void>(resolve => setTimeout(resolve, 75))
    expect(cancelledRunIds).toEqual([])

    releaseBegin()
    await expect(promise).rejects.toThrow('GENERATION_WORKFLOW_CANCELLED')
    expect(cancelledRunIds).toEqual(['fresh-refresh-run'])
  })
})
