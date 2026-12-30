import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { StoreApi } from 'zustand'

import { copyLocale } from '../../../../i18n/core'
import type { InterfaceLocale } from '../../../../i18n/types'
import { globalEventBus } from '../../../../shared/event-bus'
import type { KnowledgeRebuildProgress, KnowledgeRebuildUpdate, ProjectData } from '../../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { followKnowledgeRebuild, useKnowledgeRebuildStore } from '../../../../stores/knowledge-rebuild-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import { toast } from '../../../ui/Toast'
import KnowledgeIndexSection from '../../knowledge/KnowledgeIndexSection'
import RunCapsule from '../../RunCapsule'
import RunSheet from '../RunSheet'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session = { projectId: '灯塔', projectPath: 'C:/novels/lighthouse', leaseId: '本次打开' }
const restores = [useProjectStore, useWorkflowStore, useLocaleStore, useKnowledgeRebuildStore].map(store => {
  const typed = store as StoreApi<unknown>
  const state = typed.getState()
  return () => typed.setState(state, true)
})
const running: KnowledgeRebuildProgress = { projectPath: session.projectPath, done: 1_200, total: 18_000, waiting: false, remainingMs: 11.2 * 60_000 }
const idle = { embeddingConfigured: true, canRebuild: true, totalChunks: 18_000, vectorlessCount: 18_000, activeVectorDimension: 1024 }

let root: Root
let host: HTMLDivElement
let report: (update: KnowledgeRebuildUpdate) => void
let stopped: unknown[]
let status: Record<string, unknown>
let finish: (result: unknown) => void
let unfollow: () => void

const say = (interfaceLocale: InterfaceLocale) => useLocaleStore.setState({ interfaceLocale, locale: copyLocale(interfaceLocale) })
const section = () => host.querySelector('.stage-set-rows')!
const button = (name: string) => [...section().querySelectorAll('button')].find(item => item.textContent === name)
const reported = (update: KnowledgeRebuildUpdate) => act(async () => {
  status = { ...status, rebuilding: 'ended' in update ? undefined : update }
  report(update)
})

beforeEach(() => {
  stopped = []
  status = idle
  Object.defineProperty(window, 'aiNovelAPI', { configurable: true, value: {
    on: (channel: string, listener: typeof report) => { if (channel === 'kb:rebuild-progress') report = listener; return () => {} },
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'kb:rebuild-stop') { stopped.push(args[0]); return { success: true } }
      if (channel === 'kb:get-vector-rebuild-status') return status
      if (channel === 'kb:backfill-vectors') return new Promise(resolve => { finish = resolve })
      if (channel === 'generation:list-recovery') return { planning: [], editors: [], reviews: [], drafts: [], batches: [], partial: false }
      return []
    }),
  } })
  setActiveProjectSessionContext(session)
  useProjectStore.setState({ currentProject: { id: session.projectId, sessionLease: session.leaseId, name: '灯塔', path: session.projectPath, novelConfig: {} } as unknown as ProjectData })
  useWorkflowStore.setState({ activeRuns: [], history: [] })
  unfollow = followKnowledgeRebuild()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await act(async () => root.unmount())
  host.remove()
  unfollow()
  setActiveProjectSessionContext(null)
  for (const restore of restores) restore()
})

it.each([
  ['zh-CN', '重建检索已完成 1,200 / 18,000 段约还要 12 分钟', '重建知识库检索已完成 1,200 / 18,000 段，约还要 12 分钟 · 可以照常写停止', '正在重建检索，可以照常写已完成 1,200 / 18,000 段，约还要 12 分钟停止', '等限额恢复后接着做'],
  ['en-US', 'Rebuilding search1,200 / 18,000 doneabout 12 min left', 'Rebuild knowledge base search1,200 / 18,000 done, about 12 min left · you can keep writingStop', 'Rebuilding search. You can keep writing1,200 / 18,000 done, about 12 min leftStop', 'waiting on the rate limit'],
  ['ja-JP', '検索を再構築中18,000件中1,200件完了残り約12分', 'ナレッジベースの検索を再構築18,000件中1,200件完了、残り約12分・執筆は続けられます停止', '検索を再構築しています。執筆は続けられます18,000件中1,200件完了、残り約12分停止', '利用上限の解除待ち'],
] as const)('胶囊、运行侧页和检索索引栏都显示进度，两处都能停（%s）', async (locale, capsule, runCard, sectionCard, waiting) => {
  say(locale)
  await act(async () => root.render(<><RunCapsule /><RunSheet sheet={{ kind: 'run', tab: 'active' }} /><KnowledgeIndexSection /></>))
  await reported(running)

  expect(host.querySelector('.stage-capsule')?.textContent).toBe(capsule)
  expect(host.querySelector('.run-card')?.textContent).toBe(runCard)
  expect(host.querySelector('.run-card [role="status"]')).not.toBeNull()
  expect(host.querySelector('.run-card [role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('1200')
  expect(section().textContent).toBe(sectionCard)
  for (const place of ['.run-card button', '.stage-set-rows button']) await act(async () => host.querySelector<HTMLButtonElement>(place)!.click())
  expect(stopped).toEqual([session.projectPath, session.projectPath])

  await reported({ ...running, waiting: true, remainingMs: undefined })
  for (const place of ['.stage-capsule', '.run-card', '.stage-set-rows']) expect(host.querySelector(place)?.textContent).toContain(waiting)
})

it.each([
  [undefined, '已完成 1,200 / 18,000 段'],
  [59_000, '已完成 1,200 / 18,000 段，还要不到 1 分钟'],
  [60_000, '已完成 1,200 / 18,000 段，约还要 1 分钟'],
])('剩余时间算不准就不显示，不足一分钟说不到一分钟（%s）', async (remainingMs, words) => {
  await act(async () => root.render(<KnowledgeIndexSection />))
  await reported({ ...running, remainingMs })
  expect(section().querySelector('p')?.textContent).toBe(words)
})

it('停下后不报失败，按钮变成继续；再点接着做', async () => {
  const [info, error] = [vi.spyOn(toast, 'info'), vi.spyOn(toast, 'error')]
  await act(async () => root.render(<KnowledgeIndexSection />))
  await vi.waitFor(() => expect(button('检查并重建向量索引')).toBeTruthy())
  await act(async () => button('检查并重建向量索引')!.click())
  await reported(running)
  expect(button('停止')).toBeTruthy()

  status = { ...idle, vectorlessCount: 16_800, resumable: true }
  await reported({ projectPath: session.projectPath, ended: true })
  await act(async () => finish({ success: true, stopped: true, processed: 1_200, failed: 16_800 }))

  await vi.waitFor(() => expect(button('继续重建')).toBeTruthy())
  expect(section().textContent).toBe('检索还没重建完已完成 1,200 / 18,000 段，建完前只按字词查找。继续重建')
  expect(info.mock.calls).toEqual([['已停下，以后可以在检索模型设置里继续。']])
  expect(error).not.toHaveBeenCalled()

  await act(async () => button('继续重建')!.click())
  expect(vi.mocked(window.aiNovelAPI!.invoke).mock.calls.filter(([channel]) => channel === 'kb:backfill-vectors')).toHaveLength(2)
  await act(async () => finish({ success: true, processed: 16_800, failed: 0 }))
})

it.each([
  ['补全完成', idle, { success: true, processed: 18_000, failed: 0 }, { vectorlessCount: 0 }, '检查当前模型的向量索引'],
  ['无需重建', { ...idle, vectorlessCount: 0 }, { success: true, processed: 0, failed: 0 }, { vectorlessCount: 0 }, '检查当前模型的向量索引'],
  ['部分失败', idle, { success: false, processed: 1_200, failed: 16_800, errorCode: 'EMBEDDING_NO_BALANCE' }, { vectorlessCount: 16_800, resumable: true }, '已完成 1,200 / 18,000 段'],
] as const)('手动检查没有进度通知时，%s 后只读取一次最新索引状态', async (_label, before, result, changes, expected) => {
  status = before
  await act(async () => root.render(<KnowledgeIndexSection />))
  const reads = () => vi.mocked(window.aiNovelAPI!.invoke).mock.calls.filter(([channel]) => channel === 'kb:get-vector-rebuild-status').length
  const initial = reads()
  await act(async () => button('检查并重建向量索引')!.click())
  status = { ...idle, ...changes }
  await act(async () => finish(result))
  expect(section().textContent).toContain(expected)
  expect(reads() - initial).toBe(1)
})

it.each([
  ['已补全', { success: true, processed: 18_000, failed: 0 }, { vectorlessCount: 0 }, '检查当前模型的向量索引'],
  ['部分失败', { success: false, processed: 1_200, failed: 16_800, errorCode: 'EMBEDDING_NO_BALANCE' },
    { vectorlessCount: 16_800, resumable: true }, '已完成 1,200 / 18,000 段'],
  ['用户停止', { success: true, stopped: true, processed: 1_200, failed: 16_800 },
    { vectorlessCount: 16_800, resumable: true }, '继续重建'],
] as const)('手动检查收到进度通知后，%s 由回填结束刷新索引状态', async (_label, result, changes, expected) => {
  await act(async () => root.render(<KnowledgeIndexSection />))
  const reads = () => vi.mocked(window.aiNovelAPI!.invoke).mock.calls.filter(([channel]) => channel === 'kb:get-vector-rebuild-status').length
  const initial = reads()
  await act(async () => button('检查并重建向量索引')!.click())
  await reported(running)
  expect(button('停止')).toBeTruthy()
  if ('stopped' in result) await act(async () => button('停止')!.click())
  status = { ...idle, ...changes }
  await reported({ projectPath: session.projectPath, ended: true })
  await act(async () => finish(result))
  expect(section().textContent).toContain(expected)
  expect(button('停止')).toBeUndefined()
  expect(reads() - initial).toBe(1)
})

it('重建开始前发出的空闲状态读取迟到返回时，不抹掉进行中的进度与停止按钮', async () => {
  await act(async () => root.render(<><RunCapsule /><RunSheet sheet={{ kind: 'run', tab: 'active' }} /><KnowledgeIndexSection /></>))
  await vi.waitFor(() => expect(button('检查并重建向量索引')).toBeTruthy())

  let releaseStaleIdle!: () => void
  const base = vi.mocked(window.aiNovelAPI!.invoke).getMockImplementation()!
  let holdNextRead = true
  vi.mocked(window.aiNovelAPI!.invoke).mockImplementation(async (channel, ...args) => {
    if (channel === 'kb:get-vector-rebuild-status' && holdNextRead) {
      holdNextRead = false
      const snapshot = status
      await new Promise<void>(resolve => { releaseStaleIdle = resolve })
      return snapshot
    }
    return base(channel, ...args)
  })

  await act(async () => {
    globalEventBus.emit('REFRESH_RESOURCE', { resources: ['fileTree'], projectPath: session.projectPath, projectSession: session })
  })
  await act(async () => button('检查并重建向量索引')!.click())
  await reported(running)
  expect(host.querySelector('.stage-capsule')?.textContent).toContain('1,200 / 18,000')
  expect(host.querySelector('.run-card')?.textContent).toContain('1,200 / 18,000')
  expect(button('停止')).toBeTruthy()

  await act(async () => releaseStaleIdle())
  expect(host.querySelector('.stage-capsule')?.textContent).toContain('1,200 / 18,000')
  expect(host.querySelector('.run-card')?.textContent).toContain('1,200 / 18,000')
  expect(host.querySelector('.run-card button')?.textContent).toBe('停止')
  expect(button('停止')).toBeTruthy()

  const reads = () => vi.mocked(window.aiNovelAPI!.invoke).mock.calls.filter(([channel]) => channel === 'kb:get-vector-rebuild-status').length
  const beforeEnd = reads()
  status = { ...idle, vectorlessCount: 0 }
  await reported({ projectPath: session.projectPath, ended: true })
  await act(async () => finish({ success: true, processed: 18_000, failed: 0 }))
  expect(section().textContent).toContain('检查当前模型的向量索引')
  expect(button('停止')).toBeUndefined()
  expect(host.querySelector('.run-card')).toBeNull()
  expect(reads() - beforeEnd).toBe(1)
})

it('重建途中才打开设置，也看得到进度和停止，已收到实时进度时打开与结束各只读一次状态', async () => {
  const reads = () => vi.mocked(window.aiNovelAPI!.invoke).mock.calls.filter(([channel]) => channel === 'kb:get-vector-rebuild-status').length
  await reported(running)
  await act(async () => root.render(<KnowledgeIndexSection />))
  await vi.waitFor(() => expect(button('停止')).toBeTruthy())
  expect(reads()).toBe(1)

  status = { ...idle, vectorlessCount: 0 }
  await reported({ projectPath: session.projectPath, ended: true })
  await vi.waitFor(() => expect(section().textContent).toContain('检查当前模型的向量索引'))
  expect(button('停止')).toBeUndefined()
  expect(reads()).toBe(2)
})

it('还没有实时进度时打开设置，核实一次快照状态后停住，并在结束后刷新一次', async () => {
  const reads = () => vi.mocked(window.aiNovelAPI!.invoke).mock.calls.filter(([channel]) => channel === 'kb:get-vector-rebuild-status').length
  status = { ...idle, rebuilding: running }
  await act(async () => root.render(<KnowledgeIndexSection />))
  await vi.waitFor(() => expect(button('停止')).toBeTruthy())
  await vi.waitFor(() => expect(reads()).toBe(2))

  status = { ...idle, vectorlessCount: 0 }
  await reported({ projectPath: session.projectPath, ended: true })
  await vi.waitFor(() => expect(section().textContent).toContain('检查当前模型的向量索引'))
  expect(button('停止')).toBeUndefined()
  expect(reads()).toBe(3)
})

it('空闲或读状态失败后，外部发起的重建仅凭进度结束通知也会刷新一次最新状态', async () => {
  const reads = () => vi.mocked(window.aiNovelAPI!.invoke).mock.calls.filter(([channel]) => channel === 'kb:get-vector-rebuild-status').length
  await act(async () => root.render(<KnowledgeIndexSection />))
  const afterMount = reads()
  await reported(running)
  expect(button('停止')).toBeTruthy()
  expect(reads() - afterMount).toBe(0)

  status = { ...idle, vectorlessCount: 0 }
  await reported({ projectPath: session.projectPath, ended: true })
  await vi.waitFor(() => expect(section().textContent).toContain('检查当前模型的向量索引'))
  expect(button('停止')).toBeUndefined()
  expect(reads() - afterMount).toBe(1)

  await act(async () => root.render(null))
  const base = vi.mocked(window.aiNovelAPI!.invoke).getMockImplementation()!
  let failOnce = true
  vi.mocked(window.aiNovelAPI!.invoke).mockImplementation(async (channel, ...args) => {
    if (channel === 'kb:get-vector-rebuild-status' && failOnce) {
      failOnce = false
      throw new Error('EMBEDDING_SPACE_REGISTRY_INVALID')
    }
    return base(channel, ...args)
  })
  await act(async () => root.render(<KnowledgeIndexSection />))
  await vi.waitFor(() => expect(section().querySelector('[role="alert"]')).not.toBeNull())
  const afterFailedMount = reads()
  await reported(running)
  expect(button('停止')).toBeTruthy()
  status = { ...idle, vectorlessCount: 0 }
  await reported({ projectPath: session.projectPath, ended: true })
  await vi.waitFor(() => expect(section().textContent).toContain('检查当前模型的向量索引'))
  expect(section().querySelector('[role="alert"]')).toBeNull()
  expect(reads() - afterFailedMount).toBe(1)
})

it('手动回填期间收到资源刷新事件，不会在进度结束时产生重复状态读取', async () => {
  await act(async () => root.render(<KnowledgeIndexSection />))
  const reads = () => vi.mocked(window.aiNovelAPI!.invoke).mock.calls.filter(([channel]) => channel === 'kb:get-vector-rebuild-status').length
  const initial = reads()
  await act(async () => button('检查并重建向量索引')!.click())
  await reported(running)
  await act(async () => {
    globalEventBus.emit('REFRESH_RESOURCE', { resources: ['fileTree'], projectPath: session.projectPath, projectSession: session })
  })
  expect(reads() - initial).toBe(1)

  status = { ...idle, vectorlessCount: 0 }
  await reported({ projectPath: session.projectPath, ended: true })
  await act(async () => finish({ success: true, processed: 18_000, failed: 0 }))
  expect(section().textContent).toContain('检查当前模型的向量索引')
  expect(reads() - initial).toBe(2)
})
