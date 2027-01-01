import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shown } from '../../i18n/__tests__/shown-locale'
import { failureText } from '../../i18n/app-errors'
import { note } from '../../shared/failure'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../shared/project-session-context'
import { useProjectStore } from '../../stores/project-store'
import { useWorkflowStore, workflowResourceKey, type WorkflowRun } from '../../stores/workflow-store'
import { unfinishedProcessingNote, waitUntilChapterProcessed } from '../chapter-processing'

const PROJECT_PATH = 'C:\\novels\\chapter-processing'
const SESSION: ProjectSessionContext = {
  projectId: 'chapter-processing',
  leaseId: 'lease-cp',
  projectPath: PROJECT_PATH,
}

const originalProject = useProjectStore.getState()
const originalWorkflow = useWorkflowStore.getState()

function chapterRun(id: string, chapterNumber: number, status: WorkflowRun['status'], extra: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id,
    projectPath: PROJECT_PATH,
    projectSession: SESSION,
    type: 'batch_generate',
    title: '批量自动定稿 · 第 3 至 4 章',
    status,
    resourceKeys: [workflowResourceKey('chapter', chapterNumber)],
    writingLanguage: 'zh-CN',
    uiLocale: 'zh-CN',
    steps: [],
    currentStepIndex: 0,
    createdAt: '2026-10-12T08:00:00.000Z',
    ...(status === 'running' ? {} : { completedAt: '2026-10-12T08:05:00.000Z' }),
    ...extra,
  }
}

beforeEach(() => {
  vi.stubGlobal('window', {
    aiNovelAPI: {
      invoke: vi.fn(async (channel: string) => {
        if (channel === 'db:post-process-status') return null
        throw new Error(`Unexpected IPC channel: ${channel}`)
      }),
      on: vi.fn(() => () => {}),
      once: vi.fn(),
    },
  })
  setActiveProjectSessionContext(SESSION)
  useProjectStore.setState({
    currentProject: { id: SESSION.projectId, sessionLease: SESSION.leaseId, path: PROJECT_PATH, name: '灯塔', novelConfig: {} } as never,
  })
  useWorkflowStore.setState({ activeRuns: [], history: [] })
})

afterEach(() => {
  vi.unstubAllGlobals()
  setActiveProjectSessionContext(null)
  useProjectStore.setState(originalProject, true)
  useWorkflowStore.setState(originalWorkflow, true)
})

describe('waitUntilChapterProcessed', () => {
  it('批次因偏短草稿进入 awaiting_confirmation 暂停时，不返回 processed 以阻止排队写作绕过确认自启', async () => {
    const controller = new AbortController()
    const running = chapterRun('batch-short', 3, 'running')
    useWorkflowStore.setState({ activeRuns: [running], history: [] })

    const waited = waitUntilChapterProcessed(SESSION, 3, controller.signal)
    const pauseNote = note(
      '第 3 章草稿偏短，已保存，待你确认后再继续自动定稿。',
      'Chapter 3 draft is short and saved. Confirm before resuming auto-finalization.',
      '第3章の草稿は短めのため保存しました。確認してから自動確定を再開してください。',
    )
    useWorkflowStore.setState({
      activeRuns: [],
      history: [{
        ...running,
        status: 'awaiting_confirmation',
        completedAt: '2026-10-12T08:05:00.000Z',
        confirmationPause: { kind: 'short_draft', chapterNumber: 3, batchId: 'batch-1', draftId: 101, notice: pauseNote },
      }],
    })

    const end = await waited
    expect(end).toBe('failed')

    const reason = await unfinishedProcessingNote(SESSION, 3, end === 'failed')
    expect(reason).not.toBeNull()
    expect(failureText(shown('zh-CN'), { note: reason! })).toContain('第 3 章草稿偏短，待你确认，没有自动开写')
    expect(failureText(shown('zh-CN'), { note: reason! })).not.toMatch(/已取消|失败/u)
    expect(failureText(shown('en-US'), { note: reason! })).toContain('Chapter 3 draft is short and needs confirmation')
    expect(failureText(shown('ja-JP'), { note: reason! })).toContain('第3章の草稿は短めで確認待ち')
  })

  it('正常完成、主动取消与失败仍按既有语义收敛', async () => {
    for (const [status, expected] of [
      ['completed', 'processed'],
      ['cancelled', 'cancelled'],
      ['failed', 'failed'],
    ] as const) {
      const controller = new AbortController()
      const running = chapterRun(`run-${status}`, 4, 'running')
      useWorkflowStore.setState({ activeRuns: [running], history: [] })
      const waited = waitUntilChapterProcessed(SESSION, 4, controller.signal)
      useWorkflowStore.setState({ activeRuns: [], history: [{ ...running, status }] })
      await expect(waited).resolves.toBe(expected)
    }
  })
})
