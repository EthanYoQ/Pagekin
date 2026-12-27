import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import '../../../../index.css'

import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import type { FinalizationGenerationRecovery, FinalizationGenerationSlot } from '../../../../shared/finalization-generation'
import { useDraftStore } from '../../../../stores/draft-store'
import { useEditorStore } from '../../../../stores/editor-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import { openDraftTab } from '../../../../stores/open-draft-tab'
import StageWorkspace from '../../StageWorkspace'
import { BLUEPRINT, SESSION, chapterProject, createChapterBackend, generationModel } from './chapter-fixture'

const workflows = vi.hoisted(() => ({
  createRegeneratePostProcessWorkflow: vi.fn(),
}))
vi.mock('/src/services/workflows/chapter-workflow.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../services/workflows/chapter-workflow')>()
  workflows.createRegeneratePostProcessWorkflow.mockImplementation(actual.createRegeneratePostProcessWorkflow)
  return { ...actual, ...workflows }
})

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const original = {
  editor: useEditorStore.getState(),
  project: useProjectStore.getState(),
  drafts: useDraftStore.getState(),
  stage: useStageStore.getState(),
  llm: useLLMStore.getState(),
  workflow: useWorkflowStore.getState(),
}

let root: Root | undefined
let host: HTMLDivElement | undefined
let backend: ReturnType<typeof createChapterBackend>
let startWorkflow: ReturnType<typeof vi.fn>

async function mount() {
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'display:flex;flex-direction:column;height:900px;width:1028px'
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(<StageWorkspace library={false} focus={false} />))
}

async function openDraft(draftId: number) {
  await act(async () => { await useDraftStore.getState().loadAllDrafts(SESSION.projectPath, SESSION) })
  const draft = Object.values(useDraftStore.getState().draftsByChapter).flat().find(candidate => candidate.id === draftId)!
  await act(async () => { await openDraftTab(draft, '第 3 章 · 雨夜车站', SESSION) })
}

beforeEach(async () => {
  await page.viewport(1280, 900)
  backend = createChapterBackend()
  backend.install()
  workflows.createRegeneratePostProcessWorkflow.mockClear()
  startWorkflow = vi.fn(async () => 'regen-run-1')
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  useProjectStore.setState({ currentProject: chapterProject() })
  setActiveProjectSessionContext(SESSION)
  useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
  useStageStore.setState({
    work: { session: SESSION, architecture: {}, blueprints: [{ chapterNumber: 3, title: BLUEPRINT.title }] },
    spineFacts: SESSION,
    chapterRequest: null,
    writeRequest: null,
    sheet: null,
  })
  useLLMStore.setState({ models: [generationModel('glm')], defaultModelId: 'glm', loaded: true })
  useWorkflowStore.setState({
    activeRuns: [],
    history: [],
    startWorkflow: startWorkflow as never,
    addLog: vi.fn() as never,
    getResourceConflict: (() => null) as never,
  })
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  Reflect.deleteProperty(window, 'aiNovelAPI')
  setActiveProjectSessionContext(null)
  useEditorStore.setState(original.editor, true)
  useProjectStore.setState(original.project, true)
  useDraftStore.setState(original.drafts, true)
  useStageStore.setState(original.stage, true)
  useLLMStore.setState(original.llm, true)
  useWorkflowStore.setState(original.workflow, true)
})

describe('已定稿章节单步重新生成菜单与叠加态展示', () => {
  it('已定稿章「更多操作」提供两项独立重算入口，非定稿章隐藏；确认弹窗启动对应单步刷新工作流', async () => {
    const workingDraft = backend.addDraft({ status: 'draft', chapterNumber: 2 })
    await mount()
    await openDraft(workingDraft.id)
    expect(backend.state.calls.some(call => call.channel === 'db:post-process-get-latest-run')).toBe(false)
    await act(async () => page.getByRole('button', { name: '更多操作' }).click())
    expect(document.body.textContent).not.toContain('重新生成章节剧情要点')
    expect(document.body.textContent).not.toContain('重新生成角色状态更新')
    await act(async () => page.getByRole('button', { name: '更多操作' }).click())

    const finalized = backend.addDraft({ status: 'finalized', chapterNumber: 3 })
    backend.state.postProcess = {
      steps: [
        { stepKey: 'kb_import', label: '导入知识库', ok: true },
        { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true },
        { stepKey: 'character_cards', label: '角色状态更新', ok: true },
      ],
    }
    await openDraft(finalized.id)
    await expect.element(page.getByText('3 / 3 完成')).toBeVisible()
    expect(backend.state.calls.filter(call => call.channel === 'db:post-process-get-latest-run')).toHaveLength(1)

    await act(async () => page.getByRole('button', { name: '更多操作' }).click())
    await expect.element(page.getByRole('menuitem', { name: '重新生成章节剧情要点…' })).toBeVisible()
    await expect.element(page.getByRole('menuitem', { name: '重新生成角色状态更新…' })).toBeVisible()
    await act(async () => page.getByRole('menuitem', { name: '重新生成角色状态更新…' }).click())

    await expect.element(page.getByRole('heading', { name: '重新生成角色状态更新？' })).toBeVisible()
    await act(async () => page.getByRole('button', { name: '开始重新生成' }).click())

    await vi.waitFor(() => expect(workflows.createRegeneratePostProcessWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ chapterNumber: 3, stepKey: 'character_cards', projectPath: SESSION.projectPath }),
      SESSION,
    ))
    expect(startWorkflow).toHaveBeenCalledOnce()
  })

  it('PostProcessSteps 叠加展示刷新中、刷新失败（含已保留原有结果与重试）及已取消态，且不降级基线完成计数', async () => {
    const finalized = backend.addDraft({ status: 'finalized', chapterNumber: 3 })
    backend.state.postProcess = {
      steps: [
        { stepKey: 'kb_import', label: '导入知识库', ok: true },
        { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true },
        { stepKey: 'character_cards', label: '角色状态更新', ok: true },
      ],
    }
    const source = {
      draftId: finalized.id,
      finalizationId: `finalization-${finalized.id}`,
      chapterNumber: 3,
      contentHash: 'c'.repeat(64),
    }
    const makeRecovery = (slot: FinalizationGenerationSlot, latestRefresh?: FinalizationGenerationRecovery['latestRefresh']): FinalizationGenerationRecovery => ({
      attemptCount: 1,
      view: {
        handle: { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-base', runId: `base-${slot.stepKey}` },
        status: 'running',
        operation: slot.stepKey === 'chapter_notes' ? 'finalized-chapter-notes' : 'finalized-character-state',
        nonReplayable: true,
        ledger: {} as never,
        artifacts: [],
      },
      modelId: 'glm',
      context: {
        slot,
        identity: {} as never,
        chapterTitle: BLUEPRINT.title,
        chapterEntities: [],
        writingLanguage: 'zh-CN',
        template: {} as never,
        notesBaseline: { blueprint: { exists: true, notes: '' }, continuityHash: 'd'.repeat(64) },
      },
      sourceStatus: 'current',
      effect: slot.stepKey === 'chapter_notes'
        ? { success: true, stepKey: 'chapter_notes', chapterNotes: '已有要点', factCount: 1, blueprintUpdated: true }
        : { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] },
      ...(latestRefresh ? { latestRefresh } : {}),
    })

    backend.state.finalizationRecoveries.set(
      'chapter_notes',
      makeRecovery(
        { source, stepKey: 'chapter_notes' },
        {
          attemptCount: 1,
          view: {
            handle: { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-refresh-1', runId: 'refresh-failed-notes-run' },
            status: 'failed',
            operation: 'finalized-chapter-notes',
            nonReplayable: true,
            ledger: {} as never,
            artifacts: [],
          },
          modelId: 'glm',
          context: {
            slot: { source, stepKey: 'chapter_notes' },
            identity: {} as never,
            chapterTitle: BLUEPRINT.title,
            chapterEntities: [],
            writingLanguage: 'zh-CN',
            template: {} as never,
            notesBaseline: { blueprint: { exists: true, notes: '' }, continuityHash: 'd'.repeat(64) },
            refreshMode: true,
          },
          sourceStatus: 'current',
          state: 'failed',
          failureCode: 'ROOT_BUDGET_EXHAUSTED',
        },
      ),
    )
    backend.state.finalizationRecoveries.set(
      'character_cards',
      makeRecovery(
        { source, stepKey: 'character_cards' },
        {
          attemptCount: 0,
          view: {
            handle: { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-refresh-2', runId: 'refresh-cancelled-cards-run' },
            status: 'cancelled',
            operation: 'finalized-character-state',
            nonReplayable: true,
            ledger: {} as never,
            artifacts: [],
          },
          modelId: 'glm',
          context: {
            slot: { source, stepKey: 'character_cards' },
            identity: {} as never,
            chapterTitle: BLUEPRINT.title,
            chapterEntities: [],
            writingLanguage: 'zh-CN',
            template: {} as never,
            notesBaseline: { blueprint: { exists: true, notes: '' }, continuityHash: 'd'.repeat(64) },
            refreshMode: true,
          },
          sourceStatus: 'current',
          state: 'cancelled',
        },
      ),
    )

    await mount()
    await openDraft(finalized.id)

    await expect.element(page.getByText('3 / 3 完成')).toBeVisible()
    expect(host!.querySelector('.stage-ch-post-refresh')).toBeNull()
    await expect.element(page.getByText('重新生成失败，原结果已保留')).toBeVisible()
    await expect.element(page.getByText('已取消重新生成，原结果已保留')).toBeVisible()
    const reasonDetails = host!.querySelector<HTMLDetailsElement>('.stage-ch-post-reason')!
    expect(reasonDetails).not.toBeNull()
    expect(reasonDetails.open).toBe(false)
    await act(async () => reasonDetails.querySelector('summary')!.click())
    await expect.element(page.getByText(/本次重算请求次数已达上限/)).toBeVisible()
    await expect.element(page.getByRole('button', { name: '去设置' })).toBeVisible()
    expect(host!.textContent).not.toContain('重新定稿')

    const retryButtons = page.getByRole('button', { name: '重试' })
    await act(async () => retryButtons.first().click())
    await vi.waitFor(() => expect(workflows.createRegeneratePostProcessWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        chapterNumber: 3,
        stepKey: 'chapter_notes',
        retryRunId: 'refresh-failed-notes-run',
      }),
      SESSION,
    ))
  })

  it('基线步骤因中断未记 ok 但已封存 effect 时仍显示叠加态；运行中可取消，OUTCOME_UNKNOWN 失败文案不重复保留句且无句后半角空格', async () => {
    const cancelWorkflow = vi.fn()
    useWorkflowStore.setState({ cancelWorkflow: cancelWorkflow as never })

    const finalized = backend.addDraft({ status: 'finalized', chapterNumber: 3 })
    backend.state.postProcess = {
      steps: [
        { stepKey: 'kb_import', label: '导入知识库', ok: true },
        { stepKey: 'chapter_notes', label: '章节剧情要点', ok: false, attemptCount: 1, errorMsg: 'POST_PROCESS_INTERRUPTED' },
        { stepKey: 'character_cards', label: '角色状态更新', ok: true },
      ],
    }
    const source = {
      draftId: finalized.id,
      finalizationId: `finalization-${finalized.id}`,
      chapterNumber: 3,
      contentHash: 'c'.repeat(64),
    }
    const notesSlot: FinalizationGenerationSlot = { source, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source, stepKey: 'character_cards' }
    const baseView = (stepKey: 'chapter_notes' | 'character_cards') => ({
      handle: { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-base', runId: `base-${stepKey}` },
      status: 'running' as const,
      operation: stepKey === 'chapter_notes' ? 'finalized-chapter-notes' : 'finalized-character-state',
      nonReplayable: true,
      ledger: {} as never,
      artifacts: [],
    })
    const baseContext = (slot: FinalizationGenerationSlot) => ({
      slot,
      identity: {} as never,
      chapterTitle: BLUEPRINT.title,
      chapterEntities: [],
      writingLanguage: 'zh-CN' as const,
      template: {} as never,
      notesBaseline: { blueprint: { exists: true, notes: '' }, continuityHash: 'd'.repeat(64) },
    })

    backend.state.finalizationRecoveries.set('chapter_notes', {
      attemptCount: 1,
      view: baseView('chapter_notes'),
      modelId: 'glm',
      context: baseContext(notesSlot),
      sourceStatus: 'current',
      effect: { success: true, stepKey: 'chapter_notes', chapterNotes: '已封存要点', factCount: 1, blueprintUpdated: true },
      latestRefresh: {
        attemptCount: 1,
        view: {
          ...baseView('chapter_notes'),
          handle: { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-refresh-notes', runId: 'refresh-unknown-notes' },
          status: 'failed',
        },
        modelId: 'glm',
        context: { ...baseContext(notesSlot), refreshMode: true },
        sourceStatus: 'current',
        state: 'failed',
        failureCode: 'FINALIZATION_GENERATION_OUTCOME_UNKNOWN',
      },
    })
    backend.state.finalizationRecoveries.set('character_cards', {
      attemptCount: 1,
      view: baseView('character_cards'),
      modelId: 'glm',
      context: baseContext(cardsSlot),
      sourceStatus: 'current',
      effect: { success: true, stepKey: 'character_cards', applied: 1, unchanged: 0, candidates: [], unresolved: [] },
    })
    useWorkflowStore.setState({
      activeRuns: [{
        id: 'active-cards-regen',
        projectPath: SESSION.projectPath,
        projectSession: SESSION,
        writingLanguage: 'zh-CN',
        uiLocale: 'zh-CN',
        type: 'post_process',
        title: '第 3 章 · 重新生成角色状态更新',
        status: 'running',
        steps: [],
        currentStepIndex: 0,
        createdAt: '',
        postProcessRegeneration: { chapterNumber: 3, stepKey: 'character_cards' },
      }],
    })

    await mount()
    await openDraft(finalized.id)

    await expect.element(page.getByText('2 / 3 完成')).toBeVisible()
    expect(host!.querySelector('.stage-ch-post-refresh')).toBeNull()
    const failedStep = host!.querySelector<HTMLElement>('.stage-ch-post-step[data-refresh="failed"]')
    expect(failedStep).not.toBeNull()
    expect(failedStep!.querySelector('.stage-ch-post-dot')).not.toBeNull()
    expect(failedStep!.querySelector('.stage-ch-post-detail')!.textContent).toBe('重新生成失败，原结果已保留')
    const reasonDetails = failedStep!.querySelector<HTMLDetailsElement>('.stage-ch-post-reason')!
    expect(reasonDetails.textContent).toContain('这一步没拿到结果')
    const runningStep = host!.querySelector<HTMLElement>('.stage-ch-post-step[data-refresh="running"]')
    expect(runningStep).not.toBeNull()
    expect(runningStep!.querySelector('svg.stage-ch-post-spin')).not.toBeNull()
    expect(runningStep!.querySelector('.stage-ch-post-detail')!.textContent).toBe('重新生成中…')

    await act(async () => page.getByRole('button', { name: '取消' }).click())
    expect(cancelWorkflow).toHaveBeenCalledWith('active-cards-regen')
  })

  it('无账本旧章首次刷新失败后菜单保持可用且点击重试通过守卫；恢复态运行中刷新可点击取消并通过 IPC 收口，忽略异租约残留 activeRuns', async () => {
    const finalized = backend.addDraft({ status: 'finalized', chapterNumber: 3 })
    backend.state.postProcess = {
      steps: [
        { stepKey: 'kb_import', label: '导入知识库', ok: true },
        { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true },
        { stepKey: 'character_cards', label: '角色状态更新', ok: true },
      ],
    }
    const source = {
      draftId: finalized.id,
      finalizationId: `finalization-${finalized.id}`,
      chapterNumber: 3,
      contentHash: 'c'.repeat(64),
    }
    const notesSlot: FinalizationGenerationSlot = { source, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source, stepKey: 'character_cards' }
    const notesPendingView = {
      handle: { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-legacy-notes-1', runId: 'legacy-failed-notes-run' },
      status: 'failed' as const,
      operation: 'finalized-chapter-notes' as const,
      nonReplayable: true,
      ledger: {} as never,
      artifacts: [],
    }
    const notesPendingContext = {
      slot: notesSlot,
      identity: {} as never,
      chapterTitle: BLUEPRINT.title,
      chapterEntities: [],
      writingLanguage: 'zh-CN' as const,
      template: {} as never,
      notesBaseline: { blueprint: { exists: true, notes: '' }, continuityHash: 'd'.repeat(64) },
      refreshMode: true as const,
    }
    backend.state.finalizationRecoveries.set('chapter_notes', {
      attemptCount: 1,
      view: notesPendingView,
      modelId: 'glm',
      context: notesPendingContext,
      sourceStatus: 'current',
      latestRefresh: {
        attemptCount: 1,
        view: notesPendingView,
        modelId: 'glm',
        context: notesPendingContext,
        sourceStatus: 'current',
        state: 'failed',
        failureCode: 'GENERATION_PROVIDER_AUTH_FAILED',
      },
    })

    const cardsRunningView = {
      handle: { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-recovered-cards', runId: 'recovered-running-cards-run' },
      status: 'running' as const,
      operation: 'finalized-character-state' as const,
      nonReplayable: false,
      ledger: {} as never,
      artifacts: [],
    }
    const cardsContext = {
      slot: cardsSlot,
      identity: {} as never,
      chapterTitle: BLUEPRINT.title,
      chapterEntities: [],
      writingLanguage: 'zh-CN' as const,
      template: {} as never,
      notesBaseline: { blueprint: { exists: true, notes: '' }, continuityHash: 'd'.repeat(64) },
      refreshMode: true as const,
    }
    backend.state.finalizationRecoveries.set('character_cards', {
      attemptCount: 1,
      view: cardsRunningView,
      modelId: 'glm',
      context: cardsContext,
      sourceStatus: 'current',
      latestRefresh: {
        attemptCount: 1,
        view: cardsRunningView,
        modelId: 'glm',
        context: cardsContext,
        sourceStatus: 'current',
        state: 'running',
      },
    })

    useWorkflowStore.setState({
      activeRuns: [{
        id: 'stale-lease-notes-run',
        projectPath: SESSION.projectPath,
        projectSession: { ...SESSION, leaseId: 'other-stale-lease' },
        writingLanguage: 'zh-CN',
        uiLocale: 'zh-CN',
        type: 'post_process',
        title: '旧会话残留刷新',
        status: 'running',
        steps: [],
        currentStepIndex: 0,
        createdAt: '',
        postProcessRegeneration: { chapterNumber: 3, stepKey: 'chapter_notes' },
      }],
    })

    await mount()
    await openDraft(finalized.id)

    await expect.element(page.getByText('重新生成失败，原结果已保留')).toBeVisible()
    await expect.element(page.getByText('重新生成中…')).toBeVisible()
    const failedReason = host!.querySelector<HTMLDetailsElement>('.stage-ch-post-reason')!
    await act(async () => failedReason.querySelector('summary')!.click())
    await expect.element(page.getByText(/API Key 无效或没余额/)).toBeVisible()

    await act(async () => page.getByRole('button', { name: '更多操作' }).click())
    const regenNotesMenu = page.getByRole('menuitem', { name: '重新生成章节剧情要点…' })
    await expect.element(regenNotesMenu).toBeVisible()
    expect((regenNotesMenu.element() as HTMLButtonElement).disabled).toBe(false)
    await act(async () => page.getByRole('button', { name: '更多操作' }).click())

    await act(async () => page.getByRole('button', { name: '取消' }).click())
    await vi.waitFor(() => expect(backend.writes('finalization-generation:cancel')).toEqual([
      [{ handle: cardsRunningView.handle }, SESSION],
    ]))
    await expect.element(page.getByText('已取消重新生成，原结果已保留')).toBeVisible()

    const retryButtons = page.getByRole('button', { name: '重试' })
    await act(async () => retryButtons.first().click())
    await vi.waitFor(() => expect(workflows.createRegeneratePostProcessWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        chapterNumber: 3,
        stepKey: 'chapter_notes',
        retryRunId: 'legacy-failed-notes-run',
      }),
      SESSION,
    ))
  })

  it('已完成待提交的刷新失败态（failureCode === null）点击重试不携带 retryRunId，交由主进程直接复用已完成候选', async () => {
    const finalized = backend.addDraft({ status: 'finalized', chapterNumber: 3 })
    backend.state.postProcess = {
      steps: [
        { stepKey: 'kb_import', label: '导入知识库', ok: true },
        { stepKey: 'chapter_notes', label: '章节剧情要点', ok: true },
        { stepKey: 'character_cards', label: '角色状态更新', ok: true },
      ],
    }
    const source = {
      draftId: finalized.id,
      finalizationId: `finalization-${finalized.id}`,
      chapterNumber: 3,
      contentHash: 'c'.repeat(64),
    }
    const notesSlot: FinalizationGenerationSlot = { source, stepKey: 'chapter_notes' }
    const baseContext = {
      slot: notesSlot,
      identity: {} as never,
      chapterTitle: BLUEPRINT.title,
      chapterEntities: [],
      writingLanguage: 'zh-CN' as const,
      template: {} as never,
      notesBaseline: { blueprint: { exists: true, notes: '' }, continuityHash: 'd'.repeat(64) },
    }
    backend.state.finalizationRecoveries.set('chapter_notes', {
      attemptCount: 1,
      view: {
        handle: { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-base', runId: 'base-notes' },
        status: 'completed',
        operation: 'finalized-chapter-notes',
        nonReplayable: true,
        ledger: {} as never,
        artifacts: [],
      },
      modelId: 'glm',
      context: baseContext,
      sourceStatus: 'current',
      effect: { success: true, stepKey: 'chapter_notes', chapterNotes: '已有要点', factCount: 1, blueprintUpdated: true },
      latestRefresh: {
        attemptCount: 1,
        latestAttempt: { attemptId: 'att-refresh-1', inFlight: false, finishReason: 'stop', failureCode: null },
        view: {
          handle: { projectId: SESSION.projectId, epoch: SESSION.leaseId, rootActionId: 'root-refresh-commit', runId: 'completed-uncommitted-notes-run' },
          status: 'completed',
          operation: 'finalized-chapter-notes',
          nonReplayable: true,
          ledger: {} as never,
          artifacts: [{
            projectId: SESSION.projectId,
            epoch: SESSION.leaseId,
            rootActionId: 'root-refresh-commit',
            runId: 'completed-uncommitted-notes-run',
            artifactId: 'art-refresh-1',
            attemptId: 'att-refresh-1',
            revision: 1,
            durableRevision: 1,
            text: '刷新后的章节要点',
            textHash: 'e'.repeat(64),
            status: 'completed',
            compositionEligible: true,
          }],
        },
        modelId: 'glm',
        context: { ...baseContext, refreshMode: true },
        sourceStatus: 'current',
        state: 'failed',
        failureCode: null,
      },
    })

    await mount()
    await openDraft(finalized.id)

    await expect.element(page.getByText('重新生成失败，原结果已保留')).toBeVisible()
    await act(async () => page.getByRole('button', { name: '重试' }).click())
    await vi.waitFor(() => expect(workflows.createRegeneratePostProcessWorkflow).toHaveBeenCalledTimes(1))
    const callArg = workflows.createRegeneratePostProcessWorkflow.mock.calls[0]?.[0] as Record<string, unknown>
    expect(callArg).toMatchObject({ chapterNumber: 3, stepKey: 'chapter_notes' })
    expect(callArg.retryRunId).toBeUndefined()
  })
})
