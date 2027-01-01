import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { StoreApi } from 'zustand'

import type { ProjectData } from '../../../../shared/ipc-channels'
import type { ImportRunSnapshot } from '../../../../shared/import-run'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useLayoutStore } from '../../../../stores/layout-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore, type WorkflowRun } from '../../../../stores/workflow-store'
import { toast } from '../../../ui/Toast'
import { RunCard } from '../RunCard'
import RunSheet from '../RunSheet'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session = { projectId: '灯塔', projectPath: 'C:/novels/lighthouse', leaseId: 'lease-1' }
const restores = [useProjectStore, useLocaleStore, useWorkflowStore, useLayoutStore].map(store => {
  const state = (store as StoreApi<unknown>).getState()
  return () => (store as StoreApi<unknown>).setState(state, true)
})

let root: Root
let host: HTMLDivElement

const styleAction = () => page.getByTestId('run-isolated-style-card')
  .getByRole('button', { name: /^(应用到本书文风|已应用到本书)$/ }).element() as HTMLButtonElement

beforeEach(() => {
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN', initialized: true })
  useProjectStore.setState({
    currentProject: {
      id: session.projectId,
      path: session.projectPath,
      sessionLease: session.leaseId,
      name: '灯塔',
      novelConfig: { genre: '都市', writingStyle: '原有作者文风' },
    } as unknown as ProjectData,
  })
  useWorkflowStore.setState({ activeRuns: [], history: [], globalLogs: [], waitingRuns: {} })
  setActiveProjectSessionContext(session)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  setActiveProjectSessionContext(null)
  restores.forEach(restore => restore())
  vi.restoreAllMocks()
})

describe('RunCard failed/cancelled import resume & reference-isolated archive', () => {
  it('shows 从断点继续 on failed resumable novel_import RunCard and launches from checkpoint', async () => {
    const snapshot: ImportRunSnapshot = {
      id: 'import-run-failed-1',
      purpose: 'reference',
      rootRunId: 'import-run-failed-1',
      effectNamespace: 'import:reference:import-run-failed-1',
      referenceIsolated: true,
      skipKnowledge: true,
      skipBlueprints: true,
      sourceDisplay: [{ displayName: '参考书.txt', mediaType: 'text/plain', size: 120 }],
      locale: 'zh-CN',
      stage: 'global',
      status: 'failed',
      completedBatches: { style: ['done'] },
      resumable: true,
      cancelRequested: false,
      totalChapters: 12,
      totalContentSize: 1200,
      manifestChapterCount: 12,
      manifestContentSize: 1200,
      manifestWordCount: 36000,
      completedChapters: 0,
      createdAt: '2026-12-27T00:00:00Z',
      updatedAt: '2026-12-27T00:01:00Z',
    }
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [snapshot]
      if (channel === 'db:import-run-get') return snapshot
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })
    const startWorkflow = vi.fn<(...args: unknown[]) => Promise<string>>(async () => snapshot.id)
    useWorkflowStore.setState({ startWorkflow: startWorkflow as never })

    const failedRun: WorkflowRun = {
      id: snapshot.id,
      importRunId: snapshot.id,
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书（12 章）',
      status: 'failed',
      currentStepIndex: 1,
      createdAt: '2026-12-27T00:00:00Z',
      failure: { code: 'NETWORK_ERROR' },
      steps: [
        { id: 's1', name: { key: 'import.style' }, status: 'completed', logs: [] },
        { id: 's2', name: { key: 'import.global' }, status: 'failed', logs: [] },
      ],
    }

    await act(async () => root.render(<RunCard run={failedRun} primary />))
    const resumeButton = () => [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('从断点继续'))
    await expect.poll(resumeButton).toBeDefined()
    expect(host.textContent).toContain('拆解没有做完')
    expect(host.textContent).toContain('已完成的部分已保存，可以从断点继续。')
    expect(host.textContent).not.toContain('工作流未完成')
    expect(host.textContent).not.toContain('结果未被保存')

    await act(async () => resumeButton()!.click())
    await expect.poll(() => startWorkflow.mock.calls.length).toBe(1)
    expect(startWorkflow.mock.calls[0][0]).toMatchObject({
      runId: snapshot.id,
      importRunId: snapshot.id,
      type: 'novel_import',
    })
  })

  it('hides resume button when run is excluded by listResumable (e.g. frozen)', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return []
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })
    const frozenRun: WorkflowRun = {
      id: 'import-run-frozen',
      importRunId: 'import-run-frozen',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书（12 章）',
      status: 'failed',
      currentStepIndex: 0,
      createdAt: '2026-12-27T00:00:00Z',
      failure: { code: 'NETWORK_ERROR' },
      steps: [{ id: 's1', name: { key: 'import.global' }, status: 'failed', logs: [] }],
    }
    await act(async () => root.render(<RunCard run={frozenRun} primary />))
    await expect.poll(() => invoke.mock.calls.some(([channel]) => channel === 'db:import-run-list-resumable')).toBe(true)
    const resumeButton = [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('从断点继续'))
    expect(resumeButton).toBeUndefined()
  })

  it.each([
    ['zh-CN', '拆解结果不会自动写入本书。', '应用到本书文风', '以下样本仅供查阅。'],
    ['en-US', 'Analysis results are not added to this book automatically.', 'Apply to writing style', 'These samples are for reference only.'],
    ['ja-JP', '分析結果はこの作品に自動では反映されません。', 'この作品の文体に適用', '以下のサンプルは閲覧専用です。'],
  ] as const)('只含文风或只读样本时，档案说明与操作一致（%s）', async (interfaceLocale, note, apply, readOnly) => {
    useLocaleStore.setState({ interfaceLocale, locale: interfaceLocale === 'zh-CN' ? 'zh-CN' : 'en-US' })
    const style = {
      state: 'committed', stage: 'style', kind: 'project-writing-style',
      effectReceipt: { mode: 'reference-isolated', writingStyle: '短句白描' },
    }
    const outline = {
      state: 'committed', stage: 'blueprints', kind: 'chapter-blueprint-range',
      effectReceipt: { mode: 'reference-isolated', startChapter: 1, endChapter: 1, blueprints: [{ chapterNumber: 1, title: '雾港初遇' }] },
    }
    const invoke = vi.fn(async (channel: string, id: string) => {
      if (channel === 'db:import-run-list-effect-receipts') return [id === 'style' ? style : outline]
      if (channel === 'db:project-core-get') return { writingStyle: '' }
      return null
    })
    Object.defineProperty(window, 'aiNovelAPI', { configurable: true, value: { invoke, on: () => () => {} } })
    const run: WorkflowRun = {
      id: 'style', projectPath: session.projectPath, projectSession: session, writingLanguage: 'zh-CN', uiLocale: 'zh-CN',
      type: 'novel_import', title: '拆解参考书', status: 'completed', currentStepIndex: 1, createdAt: '2026-12-27T00:00:00Z',
      steps: [{ id: 's1', name: { key: 'import.style' }, status: 'completed', logs: [] }],
    }
    await act(async () => root.render(<RunCard key={run.id} run={run} primary />))
    const archive = page.getByTestId('run-reference-isolated-archive')
    await expect.element(archive.getByTestId('run-isolated-style-card')).toBeVisible()
    expect.soft(archive.element().querySelector('.run-note')?.textContent).toBe(note)
    expect.soft(archive.getByRole('button', { name: apply, exact: true }).query()).not.toBeNull()
    await act(async () => root.render(<RunCard key="outline" run={{ ...run, id: 'outline' }} primary />))
    await expect.element(archive.getByTestId('run-isolated-blueprints')).toBeVisible()
    expect(archive.element().querySelector('.run-note')?.textContent).toBe(readOnly)
    expect(archive.element().querySelector('button')).toBeNull()
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:project-core-update')).toBe(false)
  })

  it('renders isolated reference archive with explicit 复制到本书设定 and read-only cast/outline previews', async () => {
    const core: Record<string, unknown> = { genre: '都市', writingStyle: '原有作者文风', worldSetting: '' }
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-effect-receipt-get') {
        if (args[1] === 'style') {
          return {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: '短句凌厉，镜头切换快' },
          }
        }
        if (args[1] === 'global') {
          return {
            state: 'committed',
            stage: 'global',
            kind: 'project-global-facts',
            effectReceipt: {
              mode: 'reference-isolated',
              core: { genre: '奇幻', worldSetting: '蒸汽朋克浮空城' },
              characterEntries: [{ name: '参考主角', role: 'protagonist', personality: '沉着冷静' }],
            },
          }
        }
        return null
      }
      if (channel === 'db:import-run-list-effect-receipts') {
        return [
          {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: '短句凌厉，镜头切换快' },
          },
          {
            state: 'committed',
            stage: 'global',
            kind: 'project-global-facts',
            effectReceipt: {
              mode: 'reference-isolated',
              core: { genre: '奇幻', worldSetting: '蒸汽朋克浮空城' },
              characterEntries: [{ name: '参考主角', role: 'protagonist', personality: '沉着冷静' }],
            },
          },
          {
            state: 'committed',
            stage: 'blueprints',
            kind: 'chapter-blueprint-range',
            effectReceipt: {
              mode: 'reference-isolated',
              startChapter: 1,
              endChapter: 1,
              blueprints: [{ chapterNumber: 1, title: '雾港初遇', keyEvents: '参考开篇冲突' }],
            },
          },
        ]
      }
      if (channel === 'db:project-core-get') return { ...core }
      if (channel === 'db:project-core-update') {
        const patch = args[0] as Record<string, unknown>
        const expected = args[2] as Record<string, unknown> | undefined
        if (expected && !Object.entries(expected).every(([key, value]) => core[key] === value)) {
          return { success: false, failure: { code: 'PROJECT_CORE_CONFLICT' } }
        }
        Object.assign(core, patch)
        return { success: true }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const completedRun: WorkflowRun = {
      id: 'isolated-done-1',
      importRunId: 'isolated-done-1',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书（1 章）',
      status: 'completed',
      currentStepIndex: 2,
      createdAt: '2026-12-27T00:00:00Z',
      steps: [
        { id: 's1', name: { key: 'import.style' }, status: 'completed', logs: [] },
      ],
    }

    await act(async () => root.render(<RunCard run={completedRun} primary />))
    await expect.poll(() => host.querySelector('[data-testid="run-reference-isolated-archive"]')).not.toBeNull()
    expect(host.textContent).toContain('参考书拆解档案')
    expect(host.textContent).toContain('拆解结果不会自动写入本书。')
    expect(host.textContent).toContain('本书')
    expect(host.textContent).toContain('参考书')
    expect(host.textContent).toContain('仅供查阅借鉴，未写入本书角色与蓝图')
    expect(invoke.mock.calls.some(([channel]) => channel === 'db:project-core-update')).toBe(false)

    const copyGenre = page.getByRole('button', { name: '把「类型」复制到本书设定' })
    await expect.element(copyGenre).toBeEnabled()
    await act(async () => styleAction().click())

    await expect.poll(() => core.writingStyle).toBe('短句凌厉，镜头切换快')
    expect(core.genre).toBe('都市')
    await expect.element(page.getByRole('button', { name: '已应用到本书' })).toBeDisabled()
    await act(async () => copyGenre.click())
    await expect.poll(() => core.genre).toBe('奇幻')
    await expect.element(page.getByRole('button', { name: '已将「类型」复制到本书' })).toBeDisabled()
    expect(host.textContent).not.toContain('未写入本书。')
  })

  it('rejects stale 复制到本书设定 copy and refreshes preview when author edited the field', async () => {
    const core: Record<string, unknown> = { genre: '都市', writingStyle: '原有作者文风', worldSetting: '' }
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-effect-receipt-get') {
        if (args[1] === 'style') {
          return {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: '参考书文风' },
          }
        }
        return null
      }
      if (channel === 'db:import-run-list-effect-receipts') {
        return [{
          state: 'committed',
          stage: 'style',
          kind: 'project-writing-style',
          effectReceipt: { mode: 'reference-isolated', writingStyle: '参考书文风' },
        }]
      }
      if (channel === 'db:project-core-get') return { ...core }
      if (channel === 'db:project-core-update') {
        const patch = args[0] as Record<string, unknown>
        const expected = args[2] as Record<string, unknown> | undefined
        if (expected && !Object.entries(expected).every(([key, value]) => core[key] === value)) {
          return { success: false, failure: { code: 'PROJECT_CORE_CONFLICT' } }
        }
        Object.assign(core, patch)
        return { success: true }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const completedRun: WorkflowRun = {
      id: 'isolated-stale-1',
      importRunId: 'isolated-stale-1',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书（1 章）',
      status: 'completed',
      currentStepIndex: 1,
      createdAt: '2026-12-27T00:00:00Z',
      steps: [{ id: 's1', name: { key: 'import.style' }, status: 'completed', logs: [] }],
    }
    await act(async () => root.render(<RunCard run={completedRun} primary />))
    await expect.poll(() => host.querySelector('[data-testid="run-reference-isolated-archive"]')).not.toBeNull()

    core.writingStyle = '作者刚刚手改的新文风'
    await act(async () => styleAction().click())

    await expect.poll(() => host.querySelector('[role="alert"]')?.textContent).toContain('已被修改')
    expect(core.writingStyle).toBe('作者刚刚手改的新文风')
    await expect.poll(() => host.textContent).toContain('作者刚刚手改的新文风')
  })

  it('passes explicit checkpoint runId and purpose when opening import dialog for parsing reselection', async () => {
    const authorParsingSnapshot: ImportRunSnapshot = {
      id: 'author-parsing-2',
      purpose: 'author-manuscript',
      rootRunId: 'author-parsing-2',
      effectNamespace: 'import:author-manuscript:author-parsing-2',
      sourceDisplay: [{ displayName: '我的原稿.txt', mediaType: 'text/plain', size: 120 }],
      locale: 'zh-CN',
      stage: 'parsing',
      status: 'failed',
      completedBatches: {},
      resumable: true,
      cancelRequested: false,
      totalChapters: 0,
      totalContentSize: 0,
      manifestChapterCount: 0,
      manifestContentSize: 0,
      manifestWordCount: 0,
      completedChapters: 0,
      progressCompleted: 0,
      progressTotal: 1,
      createdAt: '2026-12-27T00:00:00Z',
      updatedAt: '2026-12-27T00:01:00Z',
    }
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [authorParsingSnapshot]
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const failedParsingRun: WorkflowRun = {
      id: authorParsingSnapshot.id,
      importRunId: authorParsingSnapshot.id,
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '导入作者原稿',
      status: 'failed',
      currentStepIndex: 0,
      createdAt: '2026-12-27T00:00:00Z',
      failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED' },
      steps: [{ id: 's1', name: { key: 'import.author-commit' }, status: 'failed', logs: [] }],
    }

    await act(async () => root.render(<RunCard run={failedParsingRun} primary />))
    const reselectButton = () => [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('重新选择文件继续'))
    await expect.poll(reselectButton).toBeDefined()

    await act(async () => reselectButton()!.click())
    expect(useLayoutStore.getState().importNovelOpen).toBe(true)
    expect(useLayoutStore.getState().importNovelResumeRequest).toEqual({
      runId: 'author-parsing-2',
      purpose: 'author-manuscript',
      styleOnly: undefined,
      moduleOptions: {
        authorInference: undefined,
        skipStyle: undefined,
        skipGlobal: undefined,
        skipBlueprints: undefined,
      },
    })
  })

  it('passes moduleOptions in importNovelResumeRequest when reopening reference parsing reselection', async () => {
    const refParsingSnapshot: ImportRunSnapshot = {
      id: 'ref-parsing-knowledge-1',
      purpose: 'reference',
      rootRunId: 'ref-parsing-knowledge-1',
      effectNamespace: 'import:reference:ref-parsing-knowledge-1',
      referenceIsolated: true,
      skipKnowledge: false,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: true,
      sourceDisplay: [{ displayName: '参考书.txt', mediaType: 'text/plain', size: 120 }],
      locale: 'zh-CN',
      stage: 'parsing',
      status: 'failed',
      completedBatches: {},
      resumable: true,
      cancelRequested: false,
      totalChapters: 0,
      totalContentSize: 0,
      manifestChapterCount: 0,
      manifestContentSize: 0,
      manifestWordCount: 0,
      completedChapters: 0,
      progressCompleted: 0,
      progressTotal: 1,
      createdAt: '2026-12-27T00:00:00Z',
      updatedAt: '2026-12-27T00:01:00Z',
    }
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [refParsingSnapshot]
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const failedParsingRun: WorkflowRun = {
      id: refParsingSnapshot.id,
      importRunId: refParsingSnapshot.id,
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书',
      status: 'failed',
      currentStepIndex: 0,
      createdAt: '2026-12-27T00:00:00Z',
      failure: { code: 'IMPORT_SOURCE_SELECTION_FAILED' },
      steps: [{ id: 's1', name: { key: 'import.knowledge' }, status: 'failed', logs: [] }],
    }

    await act(async () => root.render(<RunCard run={failedParsingRun} primary />))
    const reselectButton = () => [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('重新选择文件继续'))
    await expect.poll(reselectButton).toBeDefined()

    await act(async () => reselectButton()!.click())
    expect(useLayoutStore.getState().importNovelResumeRequest).toEqual({
      runId: 'ref-parsing-knowledge-1',
      purpose: 'reference',
      styleOnly: undefined,
      moduleOptions: {
        styleOnly: undefined,
        referenceIsolated: true,
        skipKnowledge: false,
        skipStyle: true,
        skipGlobal: true,
        skipBlueprints: true,
      },
    })
  })

  it('preserves structured backend Failure in toast when finalize-parsing fails during RunCard resume', async () => {
    const fullyParsedSnapshot: ImportRunSnapshot = {
      id: 'ref-parsing-finalize-fail',
      purpose: 'reference',
      rootRunId: 'ref-parsing-finalize-fail',
      effectNamespace: 'import:reference:ref-parsing-finalize-fail',
      referenceIsolated: true,
      skipKnowledge: true,
      skipStyle: false,
      skipGlobal: true,
      skipBlueprints: true,
      sourceDisplay: [{ displayName: '参考书.txt', mediaType: 'text/plain', size: 120 }],
      locale: 'zh-CN',
      stage: 'parsing',
      status: 'failed',
      completedBatches: {},
      resumable: true,
      cancelRequested: false,
      totalChapters: 0,
      totalContentSize: 0,
      manifestChapterCount: 0,
      manifestContentSize: 0,
      manifestWordCount: 0,
      completedChapters: 0,
      progressCompleted: 1,
      progressTotal: 1,
      createdAt: '2026-12-27T00:00:00Z',
      updatedAt: '2026-12-27T00:01:00Z',
    }
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [fullyParsedSnapshot]
      if (channel === 'db:import-run-get') return fullyParsedSnapshot
      if (channel === 'db:import-run-finalize-parsing') {
        return {
          success: false,
          failure: { code: 'IMPORT_RUN_OPTIONS_LOCKED' },
        }
      }
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })
    const toastSpy = vi.spyOn(toast, 'error').mockImplementation(() => '')

    const failedParsingRun: WorkflowRun = {
      id: fullyParsedSnapshot.id,
      importRunId: fullyParsedSnapshot.id,
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书',
      status: 'failed',
      currentStepIndex: 0,
      createdAt: '2026-12-27T00:00:00Z',
      failure: { code: 'NETWORK_ERROR' },
      steps: [{ id: 's1', name: { key: 'import.style' }, status: 'failed', logs: [] }],
    }

    await act(async () => root.render(<RunCard run={failedParsingRun} primary />))
    const resumeButton = () => [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('从断点继续'))
    await expect.poll(resumeButton).toBeDefined()

    await act(async () => resumeButton()!.click())
    await expect.poll(() => toastSpy.mock.calls.length).toBe(1)
    const message = toastSpy.mock.calls[0]?.[0] ?? ''
    expect(message).not.toContain('暂时说不清原因')
    expect(message).toContain('导入已开始，不能再改勾选模块')
  })

  it('flags leaked proper nouns in isolated style receipt and supports editing + append before applying', async () => {
    const core: Record<string, unknown> = { genre: '都市', writingStyle: '原有作者文风' }
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-effect-receipt-get') {
        if (args[1] === 'style') {
          return {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: '多用顾沉舟式的冷峻短句' },
          }
        }
        return null
      }
      if (channel === 'db:import-run-list-effect-receipts') {
        return [{
          state: 'committed',
          stage: 'style',
          kind: 'project-writing-style',
          effectReceipt: { mode: 'reference-isolated', writingStyle: '多用顾沉舟式的冷峻短句' },
        }]
      }
      if (channel === 'db:import-run-get-reference-archive') {
        return {
          summary: { runId: 'style-only-preview-1', sourceTitle: '长夜录' },
          writingStyle: '多用顾沉舟式的冷峻短句',
          core: {},
          characters: [],
          blueprints: [],
          leakCheckSource: {
            sourceTitle: '长夜录',
            sourceFileNames: ['长夜录.txt'],
            chapterTitles: ['第1章 雨夜'],
            sampleTexts: ['顾沉舟站在长街尽头。顾沉舟低声道。'],
            characterNames: ['顾沉舟'],
          },
        }
      }
      if (channel === 'db:project-core-get') return { ...core }
      if (channel === 'db:project-core-update') {
        const patch = args[0] as Record<string, unknown>
        Object.assign(core, patch)
        return { success: true }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const completedStyleOnlyRun: WorkflowRun = {
      id: 'style-only-preview-1',
      importRunId: 'style-only-preview-1',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '只学文风与写法（1 章）',
      status: 'completed',
      currentStepIndex: 1,
      createdAt: '2026-12-27T00:00:00Z',
      steps: [{ id: 's1', name: { key: 'import.style' }, status: 'completed', logs: [] }],
    }

    await act(async () => root.render(<RunCard run={completedStyleOnlyRun} primary />))
    await expect.poll(() => host.querySelector('[data-testid="style-leak-warning"]')?.textContent).toContain('顾沉舟')
    expect(core.writingStyle).toBe('原有作者文风')

    const editor = host.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(editor, '多用冷峻短句与动作收束')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await expect.poll(() => host.querySelector('[data-testid="style-leak-warning"]')).toBeNull()

    const appendBtn = [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('追加到当前文风'))!
    await act(async () => appendBtn.click())

    await act(async () => styleAction().click())

    await expect.poll(() => core.writingStyle).toBe('原有作者文风\n\n多用冷峻短句与动作收束')
    await expect.poll(() => styleAction().disabled).toBe(true)

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(editor, '补充节奏控制要求')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await expect.poll(() => styleAction().disabled).toBe(false)
  })

  it('keeps duplicate-append blocked when post-write reload fails, and clears obsolete applied state once a later reload brings a different writingStyle', async () => {
    const core: Record<string, string> = { genre: '都市', writingStyle: '原有作者文风' }
    let failCoreReadsAfterWrite = true
    let styleWrites = 0
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-effect-receipt-get') {
        if (args[1] === 'style') {
          return {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: '短句白描，留白克制' },
          }
        }
        if (args[1] === 'global') {
          return {
            state: 'committed',
            stage: 'global',
            kind: 'project-global-facts',
            effectReceipt: {
              mode: 'reference-isolated',
              core: { genre: '悬疑' },
              characterEntries: [],
            },
          }
        }
        return null
      }
      if (channel === 'db:import-run-list-effect-receipts') {
        return [
          {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: '短句白描，留白克制' },
          },
          {
            state: 'committed',
            stage: 'global',
            kind: 'project-global-facts',
            effectReceipt: {
              mode: 'reference-isolated',
              core: { genre: '悬疑' },
              characterEntries: [],
            },
          },
        ]
      }
      if (channel === 'db:import-run-get-reference-archive') return null
      if (channel === 'db:project-core-get') {
        if (styleWrites > 0 && failCoreReadsAfterWrite) {
          failCoreReadsAfterWrite = false
          throw new Error('TEMPORARY_CORE_READ_FAIL')
        }
        return { ...core }
      }
      if (channel === 'db:project-core-update') {
        const patch = args[0] as Record<string, string>
        if ('writingStyle' in patch) styleWrites += 1
        Object.assign(core, patch)
        return { success: true }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const completedRun: WorkflowRun = {
      id: 'isolated-reconcile-1',
      importRunId: 'isolated-reconcile-1',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书（1 章）',
      status: 'completed',
      currentStepIndex: 1,
      createdAt: '2026-12-27T00:00:00Z',
      steps: [{ id: 's1', name: { key: 'import.style' }, status: 'completed', logs: [] }],
    }

    await act(async () => root.render(<RunCard run={completedRun} primary />))
    await expect.poll(() => host.querySelector('[data-testid="run-isolated-style-card"]')).not.toBeNull()

    const appendBtn = [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('追加到当前文风'))!
    await act(async () => appendBtn.click())

    await act(async () => styleAction().click())
    await expect.poll(() => styleWrites).toBe(1)
    expect(core.writingStyle).toBe('原有作者文风\n\n短句白描，留白克制')
    await expect.poll(() => host.querySelector('[role="alert"]')).not.toBeNull()
    expect(styleAction().disabled).toBe(true)
    expect(useProjectStore.getState().currentProject?.novelConfig.writingStyle).toBe('原有作者文风\n\n短句白描，留白克制')

    failCoreReadsAfterWrite = false
    const styleTextarea = host.querySelector('textarea') as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(styleTextarea, '补充细节：善用留白')
      styleTextarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await expect.poll(() => styleAction().disabled).toBe(false)
    await act(async () => styleAction().click())
    await expect.poll(() => styleWrites).toBe(2)
    expect(core.writingStyle).toBe('原有作者文风\n\n短句白描，留白克制\n\n补充细节：善用留白')
    expect(useProjectStore.getState().currentProject?.novelConfig.writingStyle).toBe('原有作者文风\n\n短句白描，留白克制\n\n补充细节：善用留白')

    core.writingStyle = '作者外部修改后的新文风'
    const copyGenreBtn = [...host.querySelectorAll('button')].find(
      btn => btn.getAttribute('aria-label')?.includes('类型'),
    )!
    await act(async () => copyGenreBtn.click())

    await expect.poll(() => core.genre).toBe('悬疑')
    await expect.poll(() => styleAction().disabled).toBe(false)
  })

  it('反推蓝图失败卡：人话摘要替代原始 JSON、原始 JSON 收进「原始输出」折叠块，且不重复写「小说拆解与仿写」', async () => {
    const blueprintSnapshot: ImportRunSnapshot = {
      id: 'import-bp-failed-1',
      purpose: 'author-manuscript',
      rootRunId: 'import-bp-failed-1',
      effectNamespace: 'import:author-manuscript:import-bp-failed-1',
      sourceDisplay: [{ displayName: '原稿.txt', mediaType: 'text/plain', size: 300 }],
      locale: 'zh-CN',
      stage: 'blueprints',
      status: 'failed',
      completedBatches: {},
      resumable: true,
      cancelRequested: false,
      totalChapters: 3,
      totalContentSize: 300,
      manifestChapterCount: 3,
      manifestContentSize: 300,
      manifestWordCount: 9000,
      completedChapters: 3,
      createdAt: '2026-12-27T00:00:00Z',
      updatedAt: '2026-12-27T00:01:00Z',
    }
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [blueprintSnapshot]
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const failedBpRun: WorkflowRun = {
      id: blueprintSnapshot.id,
      importRunId: blueprintSnapshot.id,
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '导入作者原稿（3 章）',
      status: 'failed',
      currentStepIndex: 3,
      createdAt: '2026-12-27T00:00:00Z',
      failure: { code: 'AUTHOR_BLUEPRINT_NOT_INFERRED' },
      steps: [
        { id: 's1', name: { key: 'import.author-commit' }, status: 'completed', logs: [] },
        { id: 's2', name: { key: 'import.author-publish' }, status: 'completed', logs: [] },
        { id: 's3', name: { key: 'import.author-postprocess' }, status: 'completed', logs: [] },
        {
          id: 's4',
          name: { key: 'import.blueprints' },
          status: 'failed',
          result: '{"blueprints":[]}',
          failure: { code: 'AUTHOR_BLUEPRINT_NOT_INFERRED' },
          logs: [],
        },
        { id: 's5', name: { key: 'import.refresh' }, status: 'pending', logs: [] },
      ],
    }

    await act(async () => root.render(<RunCard run={failedBpRun} primary />))
    await expect.poll(() => [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('从断点继续'))).toBeDefined()

    expect([...host.querySelectorAll('.run-step-name')].map(el => el.textContent)).toEqual([
      '保存定稿',
      '写入正文文件',
      '更新章节要点与角色状态',
      '为缺蓝图的章补蓝图',
      '整理作品',
    ])
    expect(host.textContent).toContain('原稿已保存，还差蓝图')
    expect(host.textContent).not.toContain('小说拆解与仿写')

    const failedRow = [...host.querySelectorAll<HTMLButtonElement>('button.run-step-row')].find(el => el.textContent?.includes('蓝图'))!
    await act(async () => failedRow.click())
    expect(host.querySelector('.run-output-summary')?.textContent).toBe('没有生成可用的蓝图')
    expect(host.querySelector('.run-step-error')?.textContent).toBe('蓝图没生成出来')
    const rawDetails = host.querySelector<HTMLDetailsElement>('.run-raw-output')!
    expect(rawDetails).not.toBeNull()
    expect(rawDetails.open).toBe(false)
    expect(rawDetails.querySelector('summary')?.textContent).toContain('原始输出')
    expect(rawDetails.querySelector('.run-raw-pre')?.textContent).toBe('{"blueprints":[]}')
  })

  it('已完成的结构化 JSON 步骤显示准确成功摘要而非失败提示，且保留「原始输出」折叠块', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const completedJsonRun: WorkflowRun = {
      id: 'import-bp-ok-1',
      importRunId: 'import-bp-ok-1',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '导入作者原稿（2 章）',
      status: 'completed',
      currentStepIndex: 1,
      createdAt: '2026-12-27T00:00:00Z',
      steps: [
        {
          id: 's1',
          name: { key: 'import.global' },
          status: 'completed',
          result: '{"genre":"奇幻"}',
          logs: [],
        },
        {
          id: 's2',
          name: { key: 'import.blueprints' },
          status: 'completed',
          result: '{"blueprints":[{"chapterNumber":1,"title":"初雾"},{"chapterNumber":2,"title":"钟声"}]}',
          logs: [],
        },
      ],
    }

    await act(async () => root.render(<RunCard run={completedJsonRun} primary />))
    const rows = [...host.querySelectorAll<HTMLButtonElement>('button.run-step-row')]
    for (const row of rows) await act(async () => row.click())

    const summaries = [...host.querySelectorAll('.run-output-summary')].map(el => el.textContent)
    expect(summaries).toEqual(['已返回结构化结果', '已生成 2 章蓝图'])
    expect(host.textContent).not.toContain('没有生成可用的蓝图')
    expect(host.textContent).not.toContain('无法直接使用的格式')
    expect(host.querySelectorAll('.run-raw-output')).toHaveLength(2)
  })

  it('参考书拆解档案清理参考书模板头键且保留作者原文风标记并写入干净设定值', async () => {
    const authorStyle = '## 叙事要求\n- 叙述声线：冷峻克制'
    const core: Record<string, unknown> = { genre: '都市', writingStyle: authorStyle, worldSetting: '' }
    useProjectStore.setState(state => ({
      ...state,
      currentProject: state.currentProject
        ? {
            ...state.currentProject,
            novelConfig: { ...state.currentProject.novelConfig, writingStyle: authorStyle, worldSetting: '' },
          }
        : state.currentProject,
    }))
    let styleWrites = 0
    let worldWrites = 0
    const styleReceipt = '风格档案：\n- 节奏与结构：紧凑推进\n- 句式与场景：短句白描\n\n仿写指南：\n- 谨慎采用：每段都用感叹号'
    const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-effect-receipt-get') {
        if (args[1] === 'style') {
          return {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: styleReceipt },
          }
        }
        if (args[1] === 'global') {
          return {
            state: 'committed',
            stage: 'global',
            kind: 'project-global-facts',
            effectReceipt: {
              mode: 'reference-isolated',
              core: { worldSetting: '风格档案：\n- 节奏与结构：潮汐历\n- 潮汐历：角色常说：慢一点' },
              characterEntries: [],
            },
          }
        }
        return null
      }
      if (channel === 'db:import-run-list-effect-receipts') {
        return [
          {
            state: 'committed',
            stage: 'style',
            kind: 'project-writing-style',
            effectReceipt: { mode: 'reference-isolated', writingStyle: styleReceipt },
          },
          {
            state: 'committed',
            stage: 'global',
            kind: 'project-global-facts',
            effectReceipt: {
              mode: 'reference-isolated',
              core: { worldSetting: '风格档案：\n- 节奏与结构：潮汐历\n- 潮汐历：角色常说：慢一点' },
              characterEntries: [],
            },
          },
        ]
      }
      if (channel === 'db:import-run-get-reference-archive') return null
      if (channel === 'db:project-core-get') return { ...core }
      if (channel === 'db:project-core-update') {
        const patch = args[0] as Record<string, string>
        if ('writingStyle' in patch) styleWrites += 1
        if ('worldSetting' in patch) worldWrites += 1
        Object.assign(core, patch)
        return { success: true }
      }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const run: WorkflowRun = {
      id: 'isolated-clean-keys',
      importRunId: 'isolated-clean-keys',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书（1 章）',
      status: 'completed',
      currentStepIndex: 1,
      createdAt: '2026-12-27T00:00:00Z',
      steps: [{ id: 's1', name: { key: 'import.style' }, status: 'completed', logs: [] }],
    }

    await act(async () => root.render(<RunCard run={run} primary />))
    await expect.poll(() => host.querySelector('[data-testid="run-isolated-style-card"]')).not.toBeNull()

    const styleTextarea = host.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')!
    expect(styleTextarea.value).toBe('紧凑推进\n短句白描\n\n谨慎采用：每段都用感叹号')
    const styleCard = host.querySelector('[data-testid="run-isolated-style-card"]')!
    expect(styleCard.textContent).toContain(authorStyle)
    expect(styleCard.textContent).not.toContain('风格档案')
    expect(styleCard.textContent).not.toContain('节奏与结构')

    const appendBtn = [...styleCard.querySelectorAll('button')].find(btn => btn.textContent?.includes('追加到当前文风'))!
    await act(async () => appendBtn.click())
    await act(async () => styleAction().click())
    await expect.poll(() => styleWrites).toBe(1)
    expect(core.writingStyle).toBe(`${authorStyle}\n\n紧凑推进\n短句白描\n\n谨慎采用：每段都用感叹号`)

    expect(host.textContent).toContain('潮汐历\n潮汐历：角色常说：慢一点')
    expect(host.textContent).not.toContain('风格档案')
    const copyWorldBtn = [...host.querySelectorAll('button')].find(btn => btn.getAttribute('aria-label')?.includes('世界观（设定）'))!
    await act(async () => copyWorldBtn.click())
    await expect.poll(() => worldWrites).toBe(1)
    expect(core.worldSetting).toBe('潮汐历\n潮汐历：角色常说：慢一点')
  })

  it('蓝图步骤因 prompt_budget_exhausted 失败时保留底层诊断与修改指导，且参考书失败不用「原稿已保存」标题', async () => {
    const promptBudgetReport = {
      modelId: 'test-model',
      totalUtf8Bytes: 28000,
      maxUtf8Bytes: 20000,
      reservedOutputTokens: 1000,
      contextWindowTokens: 8000,
      estimatedInputTokens: 9600,
      sections: [
        { sectionName: 'global-guidance', utf8Bytes: 24000, protected: true, trimmed: false },
      ],
    }
    const authorSnapshot: ImportRunSnapshot = {
      id: 'import-bp-budget-1',
      purpose: 'author-manuscript',
      rootRunId: 'import-bp-budget-1',
      effectNamespace: 'import:author-manuscript:import-bp-budget-1',
      sourceDisplay: [{ displayName: '原稿.txt', mediaType: 'text/plain', size: 300 }],
      locale: 'zh-CN',
      stage: 'blueprints',
      status: 'failed',
      completedBatches: {},
      resumable: true,
      cancelRequested: false,
      totalChapters: 3,
      totalContentSize: 300,
      manifestChapterCount: 3,
      manifestContentSize: 300,
      manifestWordCount: 9000,
      completedChapters: 3,
      createdAt: '2026-12-27T00:00:00Z',
      updatedAt: '2026-12-27T00:01:00Z',
    }
    const refSnapshot: ImportRunSnapshot = {
      ...authorSnapshot,
      id: 'import-ref-bp-1',
      purpose: 'reference',
      rootRunId: 'import-ref-bp-1',
      effectNamespace: 'import:reference:import-ref-bp-1',
    }
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [authorSnapshot, refSnapshot]
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const authorBudgetRun: WorkflowRun = {
      id: authorSnapshot.id,
      importRunId: authorSnapshot.id,
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '导入作者原稿（3 章）',
      status: 'failed',
      currentStepIndex: 0,
      createdAt: '2026-12-27T00:00:00Z',
      failureCode: 'prompt_budget_exhausted',
      promptBudgetReport: promptBudgetReport as never,
      steps: [
        {
          id: 's1',
          name: { key: 'import.blueprints' },
          status: 'failed',
          failureCode: 'prompt_budget_exhausted',
          promptBudgetReport: promptBudgetReport as never,
          logs: [],
        },
      ],
    }

    await act(async () => root.render(<RunCard run={authorBudgetRun} primary />))
    await expect.poll(() => [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('从断点继续'))).toBeDefined()
    expect(host.textContent).toContain('原稿已保存，还差蓝图')
    expect(host.textContent).toContain('已完成的部分已保存，可以从断点继续。')
    expect(host.textContent).toContain('请在小说配置中缩短列出的项目配置字段后重试。')
    expect(host.textContent).toContain('打开小说配置')

    const failedRow = host.querySelector<HTMLButtonElement>('button.run-step-row')!
    await act(async () => failedRow.click())
    const stepErrors = [...host.querySelectorAll('.run-step-error')].map(el => el.textContent ?? '')
    expect(stepErrors[0]).toBe('蓝图没生成出来')
    expect(stepErrors.length).toBeGreaterThanOrEqual(2)
    expect(stepErrors.slice(1).join(' ')).toContain('全局指导')

    const refBlueprintRun: WorkflowRun = {
      ...authorBudgetRun,
      id: refSnapshot.id,
      importRunId: refSnapshot.id,
      title: '拆解参考书（3 章）',
      failureCode: undefined,
      promptBudgetReport: undefined,
      failure: { code: 'IMPORT_BLUEPRINT_NOT_INFERRED' },
      steps: [
        {
          id: 's1',
          name: { key: 'import.blueprints' },
          status: 'failed',
          failure: { code: 'IMPORT_BLUEPRINT_NOT_INFERRED' },
          logs: [],
        },
      ],
    }

    await act(async () => root.render(<RunCard run={refBlueprintRun} primary />))
    await expect.poll(() => host.textContent?.includes('拆解没有做完')).toBe(true)
    expect(host.textContent).not.toContain('原稿已保存，还差蓝图')
  })

  it('蓝图失败摘要固定在运行语言，英文运行切到中文界面时不中英混显 (#1625)', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return []
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const enRun: WorkflowRun = {
      id: 'import-bp-en-1',
      importRunId: 'import-bp-en-1',
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'en-US',
      type: 'novel_import',
      title: 'Break down reference novel (15 chapters)',
      status: 'failed',
      currentStepIndex: 0,
      createdAt: '2026-12-31T00:00:00Z',
      failure: { code: 'IMPORT_BLUEPRINT_NOT_INFERRED' },
      steps: [
        {
          id: 's1',
          name: { key: 'import.blueprints' },
          status: 'failed',
          failure: { code: 'IMPORT_BLUEPRINT_NOT_INFERRED' },
          logs: [],
        },
      ],
    }

    await act(async () => useLocaleStore.getState().setLocale('en-US'))
    await act(async () => root.render(<RunCard run={enRun} primary />))
    const row = host.querySelector<HTMLButtonElement>('button.run-step-row')!
    await act(async () => row.click())
    const errorsInEn = [...host.querySelectorAll('.run-step-error')].map(el => el.textContent ?? '')
    expect(errorsInEn[0]).toBe('Blueprints were not generated')
    expect(errorsInEn.join(' ')).not.toMatch(/\p{Script=Han}/u)

    await act(async () => useLocaleStore.getState().setLocale('zh-CN'))
    const errorsAfterSwitchToZh = [...host.querySelectorAll('.run-step-error')].map(el => el.textContent ?? '')
    expect(errorsAfterSwitchToZh).toEqual(errorsInEn)
    expect(errorsAfterSwitchToZh.join(' ')).not.toMatch(/\p{Script=Han}/u)

    await act(async () => useLocaleStore.getState().setLocale('ja-JP'))
    const errorsInJa = [...host.querySelectorAll('.run-step-error')].map(el => el.textContent ?? '')
    expect(errorsInJa[0]).toBe('ブループリントを生成できませんでした')

    const zhRun: WorkflowRun = { ...enRun, id: 'import-bp-zh-1', importRunId: 'import-bp-zh-1', uiLocale: 'zh-CN' }
    await act(async () => {
      await useLocaleStore.getState().setLocale('en-US')
      root.render(<RunCard run={zhRun} primary />)
    })
    const zhRow = host.querySelector<HTMLButtonElement>('button.run-step-row')!
    if (zhRow.getAttribute('aria-expanded') !== 'true') await act(async () => zhRow.click())
    const zhErrorsInEnUi = [...host.querySelectorAll('.run-step-error')].map(el => el.textContent ?? '')
    expect(zhErrorsInEnUi[0]).toBe('蓝图没生成出来')
  })

  it('拆书运行卡片支持安全批边界暂停、实时刷新剩余调用数，并在停稳后展示安全断点续跑提示', async () => {
    const pauseWorkflow = vi.fn()
    useWorkflowStore.setState({ pauseWorkflow })
    const pausedSnapshot: ImportRunSnapshot = {
      id: 'import-pause-card-1',
      purpose: 'reference',
      referenceIsolated: true,
      rootRunId: 'import-pause-card-1',
      effectNamespace: 'import:reference:import-pause-card-1',
      sourceDisplay: [{ displayName: '参考书.txt', mediaType: 'text/plain', size: 600 }],
      locale: 'zh-CN',
      stage: 'blueprints',
      status: 'cancelled',
      completedBatches: {},
      resumable: true,
      cancelRequested: true,
      totalChapters: 6,
      totalContentSize: 600,
      manifestChapterCount: 6,
      manifestContentSize: 600,
      manifestWordCount: 18000,
      completedChapters: 2,
      createdAt: '2027-01-01T00:00:00Z',
      updatedAt: '2027-01-01T00:01:00Z',
    }
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'db:import-run-list-resumable') return [pausedSnapshot]
      if (channel === 'db:import-run-effect-receipt-get') return null
      if (channel === 'db:import-run-list-effect-receipts') return []
      if (channel === 'db:recovery-candidate-list') return []
      if (channel === 'generation:list-recovery') return { planning: [], editors: [], reviews: [], drafts: [], batches: [], partial: false }
      return { success: true }
    })
    Object.defineProperty(window, 'aiNovelAPI', {
      configurable: true,
      value: { invoke, on: () => () => {}, once: vi.fn(), send: vi.fn() },
    })

    const runningImport: WorkflowRun = {
      id: pausedSnapshot.id,
      importRunId: pausedSnapshot.id,
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN',
      uiLocale: 'zh-CN',
      type: 'novel_import',
      title: '拆解参考书（6 章）',
      status: 'running',
      currentStepIndex: 0,
      createdAt: '2027-01-01T00:00:00Z',
      steps: [
        {
          id: 's1',
          name: { key: 'import.blueprints' },
          status: 'running',
          progress: 33,
          activityText: '正在反推第 1–2 章蓝图 · 当前每批 2 章 · 剩余约 3 次调用',
          logs: [],
        },
      ],
    }

    await act(async () => root.render(<RunCard run={runningImport} primary />))
    const pauseButton = host.querySelector<HTMLButtonElement>('button[aria-label="暂停导入任务"]')
    expect(pauseButton).not.toBeNull()
    expect(pauseButton?.title).toBe('当前这批保存后暂停')
    expect(host.querySelector('.run-step-wait')?.textContent).toBe('正在反推第 1–2 章蓝图 · 当前每批 2 章 · 剩余约 3 次调用')

    await act(async () => pauseButton!.click())
    expect(pauseWorkflow).toHaveBeenCalledWith(pausedSnapshot.id)

    const pausingAndDownscaled: WorkflowRun = {
      ...runningImport,
      pauseRequested: true,
      steps: [
        {
          ...runningImport.steps[0]!,
          activityText: '已降至每批 1 章 · 正在反推第 3 章蓝图 · 剩余约 4 次调用',
        },
      ],
    }
    await act(async () => root.render(<RunCard run={pausingAndDownscaled} primary />))
    expect(host.querySelector('button[aria-label="暂停导入任务"]')).toBeNull()
    expect(host.querySelector('.run-card-meta')?.textContent).toContain('当前这批存好后暂停')
    expect(host.querySelector('.run-step-wait')?.textContent).toBe('已降至每批 1 章 · 正在反推第 3 章蓝图 · 剩余约 4 次调用')

    const batchPauseRun: WorkflowRun = {
      ...pausingAndDownscaled,
      id: 'batch-pause-check',
      type: 'batch_generate',
      title: '批量创作',
    }
    await act(async () => root.render(<RunCard run={batchPauseRun} primary />))
    expect(host.querySelector('.run-card-meta')?.textContent).toContain('本章写完后暂停')

    const pausedAtCheckpoint: WorkflowRun = {
      ...runningImport,
      status: 'cancelled',
      pauseRequested: false,
      pausedAtSafeBoundary: true,
      steps: [{ ...runningImport.steps[0]!, status: 'cancelled', activityText: undefined }],
    }
    await act(async () => root.render(<RunCard run={pausedAtCheckpoint} primary />))
    await expect.poll(() => host.textContent?.includes('导入已停在安全断点')).toBe(true)
    expect(host.querySelector('.run-card-meta')?.textContent).toContain('已暂停')
    expect(host.querySelector('.run-step-meta')?.textContent).toBe('已暂停')
    expect(host.textContent).toContain('已完成的部分已保存，换模型或调整输出上限后可随时从断点继续。')
    expect([...host.querySelectorAll('button')].some(btn => btn.textContent?.includes('从断点继续'))).toBe(true)

    const ordinaryCancelled: WorkflowRun = {
      ...pausedAtCheckpoint,
      id: 'import-ordinary-cancelled',
      pausedAtSafeBoundary: false,
    }
    await act(async () => root.render(<RunCard run={ordinaryCancelled} primary />))
    await expect.poll(() => host.textContent?.includes('导入已停在安全断点')).toBe(true)
    expect(host.querySelector('.run-card-meta')?.textContent).toContain('已取消')
    expect(host.querySelector('.run-step-meta')?.textContent).toBe('已取消')
    expect(host.textContent).toContain('已完成的部分已保存，可以直接接着跑完。')

    useWorkflowStore.setState({ activeRuns: [], history: [pausedAtCheckpoint, ordinaryCancelled] })
    await act(async () => root.render(<RunSheet sheet={{ kind: 'run', tab: 'history' }} />))
    const historyRows = [...host.querySelectorAll('.run-history-row')]
    expect(historyRows).toHaveLength(2)
    expect(historyRows[0]?.querySelector('.run-visually-hidden')?.textContent).toBe('已暂停，')
    expect(historyRows[0]?.querySelector('svg.lucide-pause')).not.toBeNull()
    expect(historyRows[1]?.querySelector('.run-visually-hidden')?.textContent).toBe('已取消，')
    expect(historyRows[1]?.querySelector('svg.lucide-circle-minus')).not.toBeNull()

    await act(async () => useLocaleStore.getState().setLocale('en-US'))
    await act(async () => root.render(<RunCard run={{ ...pausedAtCheckpoint, uiLocale: 'en-US' }} primary />))
    await expect.poll(() => host.textContent?.includes('Import paused at a safe checkpoint')).toBe(true)
    expect(host.textContent).toContain('Switch models or adjust the output limit')

    await act(async () => useLocaleStore.getState().setLocale('ja-JP'))
    await act(async () => root.render(<RunCard run={{ ...pausedAtCheckpoint, uiLocale: 'en-US' }} primary />))
    await expect.poll(() => host.textContent?.includes('安全な中断箇所で一時停止しました')).toBe(true)
  })
})
