import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { StoreApi } from 'zustand'
import '../../../styles/paper-ink/tokens.css'
import '../styles/stage-topbar.css'

import { ipc } from '../../../services/ipc-client'
import type { MainGenerationRunHandle } from '../../../services/generation/generation-runtime'
import type { ProjectData, ProjectSessionContext } from '../../../shared/ipc-channels'
import { globalEventBus } from '../../../shared/event-bus'
import { showKnowledgeRebuild, useKnowledgeRebuildStore } from '../../../stores/knowledge-rebuild-store'
import { showKnowledgeTidy, useKnowledgeTidyStore } from '../../../stores/knowledge-tidy-store'
import { useDraftStore } from '../../../stores/draft-store'
import { useEditorStore } from '../../../stores/editor-store'
import { useProjectStore } from '../../../stores/project-store'
import { useStageStore } from '../../../stores/navigation/stage-store'
import { useWorkflowStore, type WorkflowRun } from '../../../stores/workflow-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { copyLocale } from '../../../i18n/core'
import type { InterfaceLocale } from '../../../i18n/types'
import { note } from '../../../shared/failure'
import RunCapsule from '../RunCapsule'
import { useShortDraftConfirmationState } from '../run/use-short-draft-confirmation'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HERE = 'C:\\novels\\here'
const ELSEWHERE = 'C:\\novels\\elsewhere'
const THERE = 'C:\\novels\\there'
const HERE_SESSION: ProjectSessionContext = { projectId: 'here', leaseId: 'l', projectPath: HERE }

function snapshot<T>(store: StoreApi<T>): () => void {
  const state = store.getState()
  return () => store.setState(state, true)
}
const restores = [
  snapshot(useProjectStore),
  snapshot(useWorkflowStore),
  snapshot(useKnowledgeTidyStore),
  snapshot(useKnowledgeRebuildStore),
  snapshot(useStageStore),
  snapshot(useLocaleStore),
  snapshot(useEditorStore),
  snapshot(useDraftStore),
]

let root: Root | undefined
let host: HTMLDivElement | undefined
let recoveryBatches: Array<{ batchId: string; shortDraftChapter?: number; rootHandle?: MainGenerationRunHandle }>
let recoveryPartial = false
let invokeSpy: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>>

function parseRgba(raw: string): [number, number, number, number] {
  const srgb = raw.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/)
  if (srgb) {
    return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] === undefined ? 1 : Number(srgb[4])]
  }
  const match = raw.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/)
  if (!match) throw new Error(`Unable to parse color: ${raw}`)
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? 1 : Number(match[4])]
}

function compositeOver(fg: [number, number, number, number], bg: [number, number, number]): [number, number, number] {
  const alpha = fg[3]
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ]
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const linear = [r, g, b].map(channel => {
    const s = channel / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!
}

function contrastRatio(fg: [number, number, number], bg: [number, number, number]): number {
  const l1 = relativeLuminance(fg)
  const l2 = relativeLuminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function shortPausedRun(id = 'short', chapterNumber = 3): WorkflowRun {
  return {
    ...run(id, 'awaiting_confirmation'),
    type: 'batch_generate',
    confirmationPause: {
      kind: 'short_draft',
      chapterNumber,
      batchId: 'batch-short-3',
      draftId: 101,
      notice: note(
        '第 {chapterNumber} 章草稿偏短，已保存，待你确认后再继续自动定稿。',
        'Chapter {chapterNumber} draft is short and saved. Confirm before resuming auto-finalization.',
        '第{chapterNumber}章の草稿は短めのため保存しました。確認してから自動確定を再開してください。',
        { chapterNumber },
      ),
    },
  }
}

function run(id: string, status: WorkflowRun['status'], projectPath = HERE): WorkflowRun {
  return {
    id, projectPath, status, title: `运行 ${id}`, currentStepIndex: 0,
    steps: [{ id: 'write', name: { key: 'chapter.draft' }, status: status === 'running' ? 'running' : 'completed', progress: 40, logs: [] }],
    ...(status === 'running' ? {} : { completedAt: new Date().toISOString() }),
  } as unknown as WorkflowRun
}

const capsule = () => host!.querySelector('.stage-capsule')?.textContent ?? null

async function set(state: Partial<{ activeRuns: WorkflowRun[]; history: WorkflowRun[] }>) {
  await act(async () => useWorkflowStore.setState(state))
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  recoveryBatches = []
  recoveryPartial = false
  invokeSpy = vi.fn(async (channel: string) => {
    if (channel === 'generation:list-recovery') {
      return { planning: [], editors: [], reviews: [], drafts: [], batches: recoveryBatches, partial: recoveryPartial }
    }
    return undefined
  })
  ;(window as unknown as { aiNovelAPI?: unknown }).aiNovelAPI = {
    invoke: invokeSpy,
    on: vi.fn(() => () => {}),
    once: vi.fn(),
  }
  useProjectStore.setState({ currentProject: { id: 'here', sessionLease: 'l', name: '这里', path: HERE, novelConfig: {} } as unknown as ProjectData })
  useWorkflowStore.setState({ activeRuns: [], history: [] })
  useEditorStore.setState({ tabs: [], activeTabId: null })
  useDraftStore.setState({ draftsByChapter: {}, dataProjectKey: HERE, dataProjectSession: HERE_SESSION })
  host = document.createElement('div')
  host.className = 'paper-ink'
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root!.render(<RunCapsule />))
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  delete (window as unknown as { aiNovelAPI?: unknown }).aiNovelAPI
  vi.useRealTimers()
  for (const restore of restores) restore()
})

describe('运行胶囊', () => {
  it('整理知识库时说明可以照常写和第几步，有运行等作者确认时先让给它', async () => {
    const tidy = async (projectPath: string) => act(async () => showKnowledgeTidy({ projectPath, step: 2, total: 5, stopping: false }))
    await set({ activeRuns: [run('a', 'running')] })
    await tidy(ELSEWHERE)
    expect(capsule()).toContain('运行 a')

    await tidy(HERE)
    expect(capsule()).toBe('正在整理知识库，可以照常写第 2/5 步')
    await act(async () => showKnowledgeTidy({ projectPath: HERE, step: 1, total: 5, stopping: false }))
    expect(capsule()).toBe('资料已存好，正在整理知识库第 1/5 步')
    await tidy(HERE)

    await set({ activeRuns: [run('a', 'waiting')] })
    expect(capsule()).toContain('等你确认')

    await act(async () => showKnowledgeTidy({ projectPath: ELSEWHERE, ended: true }))
    await set({ activeRuns: [] })
    expect(capsule()).toBe('正在整理知识库，可以照常写第 2/5 步')

    await act(async () => showKnowledgeTidy({ projectPath: HERE, ended: true }))
    await set({ activeRuns: [] })
    expect(capsule()).toBeNull()
  })

  it('重建检索让位给整理和正在跑的写作，它们结束后再显示', async () => {
    await act(async () => showKnowledgeRebuild({ projectPath: HERE, done: 3, total: 9, waiting: false }))
    expect(capsule()).toBe('重建检索已完成 3 / 9 段')
    await set({ activeRuns: [run('a', 'running')] })
    expect(capsule()).toContain('运行 a')
    await act(async () => showKnowledgeTidy({ projectPath: HERE, step: 2, total: 5, stopping: false }))
    expect(capsule()).toContain('正在整理知识库')
    await act(async () => showKnowledgeTidy({ projectPath: HERE, ended: true }))
    expect(capsule()).toContain('运行 a')
    await set({ activeRuns: [] })
    expect(capsule()).toBe('重建检索已完成 3 / 9 段')
    await act(async () => showKnowledgeRebuild({ projectPath: HERE, ended: true }))
    expect(capsule()).toBeNull()
  })

  it('完成后显示 1.8 秒「运行已完成」再收起', async () => {
    await set({ activeRuns: [run('a', 'running')] })
    expect(capsule()).toContain('运行 a')
    await set({ activeRuns: [], history: [run('a', 'completed')] })
    expect(capsule()).toBe('运行已完成')
    await act(async () => vi.advanceTimersByTime(1900))
    expect(capsule()).toBeNull()
  })

  it('定稿后角色没更新：不说「运行已完成」，一直提示到下一次运行结束；重试成功后照常显示完成', async () => {
    const steps = (ok: boolean) => ({ chapterNumber: 1, steps: { kb_import: { storedLabel: '导入', ok: true }, character_cards: { storedLabel: '角色', ok } } })
    await set({ activeRuns: [], history: [{ ...run('a', 'completed'), finalizeOutcome: steps(false) }] })
    expect(capsule()).toBe('角色没更新')
    expect(host!.querySelector('.stage-capsule')?.getAttribute('data-tone')).toBe('warn')
    await act(async () => vi.advanceTimersByTime(60_000))
    expect(capsule()).toBe('角色没更新')

    await set({ activeRuns: [run('b', 'running')] })
    expect(capsule()).toContain('运行 b')
    await set({ activeRuns: [], history: [{ ...run('b', 'completed'), finalizeOutcome: steps(true) }, { ...run('a', 'completed'), finalizeOutcome: steps(true) }] })
    expect(capsule()).toBe('运行已完成')
    await act(async () => vi.advanceTimersByTime(1900))
    expect(capsule()).toBeNull()
  })

  it('完成后 1.8 秒内又开始一次运行、这次失败了：不显示「运行已完成」，也不会一直卡着', async () => {
    await set({ activeRuns: [], history: [run('a', 'completed')] })
    expect(capsule()).toBe('运行已完成')
    await act(async () => vi.advanceTimersByTime(500))
    await set({ activeRuns: [run('b', 'running')] })
    expect(capsule()).toContain('运行 b')
    await set({ activeRuns: [], history: [run('b', 'failed'), run('a', 'completed')] })
    expect(capsule()).toBeNull()
    await act(async () => vi.advanceTimersByTime(5000))
    expect(capsule()).toBeNull()
  })

  it('历史里出现一条结束已超过 1.8 秒的完成运行时不显示完成提示', async () => {
    await act(async () => vi.advanceTimersByTime(10_000))
    const late = { ...run('z', 'completed'), completedAt: new Date(Date.now() - 5000).toISOString() } as WorkflowRun
    await set({ activeRuns: [], history: [late] })
    await act(async () => vi.advanceTimersByTime(60_000))
    expect(capsule()).toBeNull()
  })

  it('别的作品的运行完成不显示在这部作品的胶囊上，换作品时也不会把别处的完成带过来', async () => {
    await set({ activeRuns: [run('a', 'running'), run('x', 'running', ELSEWHERE)] })
    await set({ activeRuns: [run('a', 'running')], history: [run('x', 'completed', ELSEWHERE)] })
    expect(capsule()).toContain('运行 a')
    await act(async () => useProjectStore.setState({ currentProject: { id: 'there', sessionLease: 'l', name: '那里', path: THERE, novelConfig: {} } as unknown as ProjectData }))
    await act(async () => vi.advanceTimersByTime(10))
    expect(capsule()).toBeNull()
  })

  it.each<[InterfaceLocale, string, string]>([
    ['zh-CN', '第 3 章草稿偏短 · 待确认', '第 3 章草稿偏短 · 待确认'],
    ['en-US', 'Confirm Ch. 3 draft', 'Chapter 3 short draft · Needs confirmation'],
    ['ja-JP', '第3章の草稿は短め・確認待ち', '第3章の草稿は短め・確認待ち'],
  ])('批量自动定稿因偏短草稿待确认暂停时显示非失败待确认胶囊并点击打开进行中侧页（%s）', async (interfaceLocale, expectedLabel, expectedTitle) => {
    recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 3 }]
    await act(async () => useLocaleStore.setState({ interfaceLocale, locale: copyLocale(interfaceLocale) }))
    await set({ activeRuns: [], history: [shortPausedRun()] })
    const button = host!.querySelector<HTMLButtonElement>('.stage-capsule')
    expect(button?.textContent).toBe(expectedLabel)
    expect(button?.getAttribute('title')).toBe(expectedTitle)
    expect(button?.getAttribute('data-tone')).toBe('warn')
    expect(button?.getAttribute('data-kind')).toBe('confirmation')
    await act(async () => vi.advanceTimersByTime(60_000))
    expect(capsule()).toBe(expectedLabel)

    await act(async () => button!.click())
    expect(useStageStore.getState().sheet).toEqual({ kind: 'run', tab: 'active', runId: undefined })
  })

  it('点击不再恢复后待确认胶囊立即收起且历史保持待确认，撤销不再恢复后胶囊重新可见', async () => {
    recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 3 }]
    await set({ activeRuns: [], history: [shortPausedRun()] })
    expect(capsule()).toBe('第 3 章草稿偏短 · 待确认')

    recoveryBatches = []
    await act(async () => {
      globalEventBus.emit('PLANNING_RECOVERY_CHANGED', { projectSession: HERE_SESSION })
    })
    expect(capsule()).toBeNull()
    expect(useWorkflowStore.getState().history[0]?.status).toBe('awaiting_confirmation')

    recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 3 }]
    await act(async () => {
      globalEventBus.emit('PLANNING_RECOVERY_CHANGED', { projectSession: HERE_SESSION })
    })
    expect(capsule()).toBe('第 3 章草稿偏短 · 待确认')
  })

  it('手动编辑保存草稿或手动定稿使批次恢复失效后，待确认胶囊立即收起', async () => {
    recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 3 }]
    await act(async () => {
      useEditorStore.setState({
        tabs: [{
          id: 'ai-novel://draft/101',
          name: '第3章',
          type: 'chapter',
          chapterNumber: 3,
          draftId: 101,
          filePath: 'ai-novel://draft/101',
          projectKey: HERE,
          content: '雾钟比往常早响了一刻。',
          savedContent: '雾钟比往常早响了一刻。',
          contentRevision: 1,
          dirty: false,
        }],
        activeTabId: 'ai-novel://draft/101',
      })
    })
    await set({ activeRuns: [], history: [shortPausedRun()] })
    expect(capsule()).toBe('第 3 章草稿偏短 · 待确认')

    await act(async () => {
      useEditorStore.getState().updateTabContent('ai-novel://draft/101', '雾钟比往常早响了一刻，林岚沿着石阶走下北堤。')
    })
    expect(capsule()).toBe('第 3 章草稿偏短 · 待确认')

    recoveryBatches = []
    await act(async () => {
      useEditorStore.getState().settleTabSave('ai-novel://draft/101', {
        content: '雾钟比往常早响了一刻，林岚沿着石阶走下北堤。',
        contentRevision: 2,
      })
    })
    expect(capsule()).toBeNull()

    recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 3 }]
    await set({ activeRuns: [], history: [shortPausedRun('short-2', 3)] })
    expect(capsule()).toBe('第 3 章草稿偏短 · 待确认')

    recoveryBatches = [{ batchId: 'batch-short-3' }]
    await act(async () => {
      globalEventBus.emit('FINALIZE_COMPLETE', {
        tabId: 'ai-novel://draft/101',
        chapterNumber: 3,
        chapterTitle: '雾钟',
        projectPath: HERE,
        projectSession: HERE_SESSION,
        draftId: 101,
        finalizationId: 'fin-3',
        contentHash: 'hash',
        contentRevision: 2,
        snapshotContent: '雾钟比往常早响了一刻。',
        publicationStatus: 'published',
        source: 'manual',
      })
    })
    expect(capsule()).toBeNull()
  })

  it.each(['light', 'dark'] as const)('待确认胶囊在 %s 主题默认态与展开态文字对比度均达到 4.5:1', async theme => {
    host!.dataset.theme = theme
    recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 3 }]
    await set({ activeRuns: [], history: [shortPausedRun()] })
    const frameBg = parseRgba(getComputedStyle(host!).backgroundColor).slice(0, 3) as [number, number, number]

    const measure = () => {
      const button = host!.querySelector<HTMLButtonElement>('.stage-capsule[data-kind="confirmation"]')!
      const style = getComputedStyle(button)
      const bg = compositeOver(parseRgba(style.backgroundColor), frameBg)
      const fg = compositeOver(parseRgba(style.color), bg)
      return contrastRatio(fg, bg)
    }

    expect(measure()).toBeGreaterThanOrEqual(4.5)
    await act(async () => useStageStore.setState({ sheet: { kind: 'run', tab: 'active' } }))
    expect(host!.querySelector('.stage-capsule')?.getAttribute('aria-expanded')).toBe('true')
    expect(measure()).toBeGreaterThanOrEqual(4.5)
  })

  it('英文窄屏 200px 胶囊宽度下确认文案完整可见不截断', async () => {
    recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 128 }]
    await act(async () => useLocaleStore.setState({ interfaceLocale: 'en-US', locale: 'en-US' }))
    await set({ activeRuns: [], history: [shortPausedRun('short-128', 128)] })
    const button = host!.querySelector<HTMLButtonElement>('.stage-capsule[data-kind="confirmation"]')!
    button.style.maxWidth = '200px'
    const label = button.querySelector<HTMLElement>('.stage-capsule-label')!
    expect(label.textContent).toBe('Confirm Ch. 128 draft')
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth)
  })

  it('单次保存仅发一次恢复查询且撤回原稿再保存时对称广播恢复变化', async () => {
    const original = '雾钟比往常早响了一刻。'
    const edited = '雾钟比往常早响了一刻，林岚沿着石阶走下北堤。'
    recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 3 }]
    await act(async () => {
      useDraftStore.setState({
        draftsByChapter: { 3: [{ id: 101, version: 1, status: 'draft', wordCount: 11 } as never] },
        dataProjectKey: HERE,
        dataProjectSession: HERE_SESSION,
      })
      useEditorStore.setState({
        tabs: [{
          id: 'ai-novel://draft/101',
          name: '第3章',
          type: 'chapter',
          chapterNumber: 3,
          draftId: 101,
          filePath: 'ai-novel://draft/101',
          projectKey: HERE,
          content: original,
          savedContent: original,
          contentRevision: 1,
          dirty: false,
        }],
        activeTabId: 'ai-novel://draft/101',
      })
    })
    await set({ activeRuns: [], history: [shortPausedRun()] })
    expect(capsule()).toBe('第 3 章草稿偏短 · 待确认')

    const listCalls = () => invokeSpy.mock.calls.filter(([channel]) => channel === 'generation:list-recovery').length
    const planningEvents = vi.fn()
    const offPlanning = globalEventBus.on('PLANNING_RECOVERY_CHANGED', planningEvents)
    try {
      const beforeEditSave = listCalls()
      recoveryBatches = []
      await act(async () => {
        useDraftStore.getState().updateCachedDraftWordCount(101, 22, HERE_SESSION)
        useEditorStore.getState().settleTabSave('ai-novel://draft/101', {
          content: edited,
          contentRevision: 2,
        })
      })
      expect(capsule()).toBeNull()
      expect(planningEvents).toHaveBeenCalledTimes(1)
      expect(listCalls() - beforeEditSave).toBe(1)

      const beforeRevertSave = listCalls()
      recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 3 }]
      await act(async () => {
        useDraftStore.getState().updateCachedDraftWordCount(101, 11, HERE_SESSION)
        useEditorStore.getState().settleTabSave('ai-novel://draft/101', {
          content: original,
          contentRevision: 3,
        })
      })
      expect(capsule()).toBe('第 3 章草稿偏短 · 待确认')
      expect(planningEvents).toHaveBeenCalledTimes(2)
      expect(listCalls() - beforeRevertSave).toBe(1)
    } finally {
      offPlanning()
    }
  })

  it('修改当前作品设定等非会话字段时，待确认胶囊不卸载闪烁也不重查主进程', async () => {
    recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 3 }]
    await set({ activeRuns: [], history: [shortPausedRun()] })
    const buttonBefore = host!.querySelector<HTMLButtonElement>('.stage-capsule[data-kind="confirmation"]')!
    expect(buttonBefore).not.toBeNull()

    const listCalls = () => invokeSpy.mock.calls.filter(([channel]) => channel === 'generation:list-recovery').length
    const beforeCalls = listCalls()
    let detached = false
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if ([...record.removedNodes].includes(buttonBefore)) detached = true
      }
    })
    observer.observe(host!, { childList: true, subtree: true })
    try {
      await act(async () => {
        useProjectStore.setState(state => ({
          currentProject: {
            ...state.currentProject!,
            novelConfig: { ...state.currentProject!.novelConfig, chapterWordsTarget: 2000 },
          },
        }))
      })
    } finally {
      observer.disconnect()
    }
    expect(detached).toBe(false)
    expect(host!.querySelector('.stage-capsule[data-kind="confirmation"]')).toBe(buttonBefore)
    expect(listCalls()).toBe(beforeCalls)
  })

  it('恢复列表 partial 为 true 时，放弃特定短稿批次仍立即收起胶囊且撤销后恢复', async () => {
    const shortHandle: MainGenerationRunHandle = {
      projectId: HERE_SESSION.projectId,
      epoch: HERE_SESSION.leaseId,
      rootActionId: 'root-short-3',
      runId: 'batch-run-3',
    }
    const otherHandle: MainGenerationRunHandle = {
      projectId: HERE_SESSION.projectId,
      epoch: HERE_SESSION.leaseId,
      rootActionId: 'root-other',
      runId: 'other-run',
    }
    recoveryPartial = true
    recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 3, rootHandle: shortHandle }]
    await set({ activeRuns: [], history: [shortPausedRun()] })
    expect(capsule()).toBe('第 3 章草稿偏短 · 待确认')

    await act(async () => {
      await ipc.invokeWithProjectSession(HERE_SESSION, 'generation:set-recovery-abandoned', { handle: otherHandle, abandoned: true })
      globalEventBus.emit('PLANNING_RECOVERY_CHANGED', { projectSession: HERE_SESSION })
    })
    expect(capsule()).toBe('第 3 章草稿偏短 · 待确认')

    recoveryBatches = []
    await act(async () => {
      await ipc.invokeWithProjectSession(HERE_SESSION, 'generation:set-recovery-abandoned', { handle: shortHandle, abandoned: true })
      globalEventBus.emit('PLANNING_RECOVERY_CHANGED', { projectSession: HERE_SESSION })
    })
    expect(capsule()).toBeNull()

    recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 3, rootHandle: shortHandle }]
    await act(async () => {
      await ipc.invokeWithProjectSession(HERE_SESSION, 'generation:set-recovery-abandoned', { handle: shortHandle, abandoned: false })
      globalEventBus.emit('PLANNING_RECOVERY_CHANGED', { projectSession: HERE_SESSION })
    })
    expect(capsule()).toBe('第 3 章草稿偏短 · 待确认')
  })

  it('作者主动取消的运行不显示待确认胶囊', async () => {
    await set({ activeRuns: [], history: [run('cancel', 'cancelled')] })
    expect(capsule()).toBeNull()
  })

  it('多组件同时挂载不同短稿目标时各自独立收敛，不会互相覆盖导致永久 loading', async () => {
    function ShortDraftProbe({ testId, targetRun }: { testId: string; targetRun: WorkflowRun }) {
      const state = useShortDraftConfirmationState(targetRun)
      return <span data-testid={testId}>{state}</span>
    }

    const runA = shortPausedRun('short-a', 3)
    const runB: WorkflowRun = {
      ...shortPausedRun('short-b', 4),
      confirmationPause: {
        ...shortPausedRun('short-b', 4).confirmationPause!,
        batchId: 'batch-short-4',
        draftId: 102,
      },
    }
    recoveryBatches = [{ batchId: 'batch-short-3', shortDraftChapter: 3 }]

    await act(async () => {
      root!.render(
        <>
          <ShortDraftProbe testId="probe-a" targetRun={runA} />
          <ShortDraftProbe testId="probe-b" targetRun={runB} />
        </>,
      )
    })

    expect(host!.querySelector('[data-testid="probe-a"]')?.textContent).toBe('active')
    expect(host!.querySelector('[data-testid="probe-b"]')?.textContent).toBe('inactive')

    recoveryBatches = [
      { batchId: 'batch-short-3', shortDraftChapter: 3 },
      { batchId: 'batch-short-4', shortDraftChapter: 4 },
    ]
    await act(async () => {
      globalEventBus.emit('PLANNING_RECOVERY_CHANGED', { projectSession: HERE_SESSION })
    })
    expect(host!.querySelector('[data-testid="probe-a"]')?.textContent).toBe('active')
    expect(host!.querySelector('[data-testid="probe-b"]')?.textContent).toBe('active')

    await act(async () => { root!.render(<ShortDraftProbe testId="probe-a" targetRun={runA} />) })
    const callsAfterUnmountB = invokeSpy.mock.calls.filter(([channel]) => channel === 'generation:list-recovery').length
    await act(async () => {
      globalEventBus.emit('PLANNING_RECOVERY_CHANGED', { projectSession: HERE_SESSION })
    })
    const callsAfterRefreshOnlyA = invokeSpy.mock.calls.filter(([channel]) => channel === 'generation:list-recovery').length
    expect(callsAfterRefreshOnlyA - callsAfterUnmountB).toBe(1)

    await act(async () => { root!.render(null) })
    const callsAfterUnmountAll = invokeSpy.mock.calls.filter(([channel]) => channel === 'generation:list-recovery').length
    await act(async () => {
      globalEventBus.emit('PLANNING_RECOVERY_CHANGED', { projectSession: HERE_SESSION })
    })
    expect(invokeSpy.mock.calls.filter(([channel]) => channel === 'generation:list-recovery').length).toBe(callsAfterUnmountAll)
  })
})
