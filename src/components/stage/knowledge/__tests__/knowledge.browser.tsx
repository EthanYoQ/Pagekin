import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { cdp } from 'vitest/browser'
import type { StoreApi } from 'zustand'

import '../../../../index.css'
import '../../../../styles/paper-ink/index.css'
import '../../stage.css'
import { copyLocale, translate } from '../../../../i18n/core'
import type { Locale } from '../../../../i18n/types'
import { globalEventBus } from '../../../../shared/event-bus'
import type { ProjectData } from '../../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { saveDirtyEditorChangesForExit, useEditorStore } from '../../../../stores/editor-store'
import { reportKnowledgeRebuild, useKnowledgeRebuildStore } from '../../../../stores/knowledge-rebuild-store'
import { useLayoutStore } from '../../../../stores/layout-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import { toast } from '../../../ui/Toast'
import StageWorkspace from '../../StageWorkspace'
import { requestCloseTab } from '../../tab-close'
import { useStageShortcuts } from '../../use-stage-shortcuts'
import KnowledgeIndexSection from '../KnowledgeIndexSection'
import { ReferenceArchiveReader } from '../ReferenceArchiveReader'
import StageKnowledge from '../StageKnowledge'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session = { projectId: '雨夜列车', projectPath: 'C:/novels/night-train', leaseId: '本次打开' }
const KB_TAB = `knowledge-base:${encodeURIComponent(session.projectPath)}`
const project = (extra: Record<string, unknown> = {}) => ({ id: session.projectId, path: session.projectPath, sessionLease: session.leaseId, name: '雨夜列车', novelConfig: {}, ...extra }) as unknown as ProjectData
const IMPLEMENTATION_TERMS = /LanceDB|FTS|BM25|Embedding|向量|vector|chunk|query|MCP|token/i

function snapshot<T>(store: StoreApi<T>): () => void {
  const state = store.getState()
  return () => store.setState(state, true)
}
const restores = [useProjectStore, useLocaleStore, useLayoutStore, useEditorStore, useStageStore, useLLMStore, useWorkflowStore, useKnowledgeRebuildStore].map(store => snapshot(store as StoreApi<unknown>))

const copies: Record<string, string> = {
  station: '本报讯 三月十二日深夜，北郊车站三号站台发生一起列车事故。',
  people: '林舟，二十九岁，铁路调度员。',
  ch2: '林舟在抽屉底下翻出一张旧照片。',
}

const savedCopy = (args: readonly unknown[], indexStatus = 'current') =>
  ({ success: true, copy: { available: true, content: args[1], contentHash: `h-${args[0]}-saved`, edited: true, indexStatus } })
const saves = () => invoke.mock.calls.filter(([channel]) => channel === 'kb:save-document-copy').map(([, id, content]) => [id, content])
const fills = () => invoke.mock.calls.filter(([channel]) => channel === 'kb:fill-document-vectors').map(([, id]) => id)

const PAGE_LANG = document.documentElement.lang
let root: Root | undefined
let host: HTMLDivElement | undefined
let invoke: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>>

beforeEach(() => {
  invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'kb:list-documents') return [
      { id: 'station', fileName: '车站档案.md', importedAt: '', chunkCount: 3, filePath: 'knowledge-copy:station', role: 'author-material' },
      { id: 'people', fileName: '林舟人物小传.txt', importedAt: '', chunkCount: 2, filePath: 'knowledge-copy:people', role: 'author-material' },
      { id: 'ch2', fileName: '第2章 母亲的旧照片.txt', importedAt: '', chunkCount: 4, filePath: 'knowledge-copy:ch2', role: 'finalized-chapter', finalizedChapter: 2 },
      { id: 'legacy', protectedMaterial: true, fileName: '旧版地名表.txt', importedAt: '', chunkCount: 1, filePath: '', role: 'author-material' },
    ]
    if (channel === 'kb:missing-final-chapters') return []
    if (channel === 'kb:stats') return { documentCount: 4, totalChunks: 9, vectorDimension: 0 }
    if (channel === 'kb:get-vector-rebuild-status') return { embeddingConfigured: true, canRebuild: true, totalChunks: 9, vectorlessCount: 4, activeVectorDimension: 0 }
    if (channel === 'kb:read-document-copy') {
      const content = copies[args[0] as string]
      return content ? { available: true, content, contentHash: `h-${args[0]}`, edited: false, indexStatus: 'current' } : { available: false, indexStatus: 'unavailable' }
    }
    if (channel === 'kb:search') return [
      { text: '……最后一次被人看见，是在三号站台的候车长椅上，此后失踪。', score: 0.5, fileName: '失踪者名单.md', role: 'finalized-chapter' },
      { text: '……北郊车站三号站台发生一起列车事故……', score: 0.5, fileName: '车站档案.md', role: 'author-material' },
    ]
    if (channel === 'kb:clear-all') return { success: true, removedCount: 2, retainedFinalCount: 1 }
    if (channel === 'kb:save-document-copy') return savedCopy(args)
    if (channel === 'kb:fill-document-vectors') return { success: true }
    if (channel === 'kb:list-stale-documents') return []
    if (channel === 'db:import-run-list-reference-archives') return []
    if (channel === 'kb:backfill-vectors') return { success: true, processed: 4, failed: 0 }
    if (channel === 'db:blueprint-get-all') return []
    if (channel === 'dialog:select-knowledge-files') return [{ grantId: 'grant-1', displayName: '守塔人小传.txt' }]
    if (channel === 'fs:grant-read-file') return { success: true, content: '守塔人姓周，在灯塔守了三十年。' }
    if (channel === 'kb:planning-import-conflicts') return []
    throw new Error(`未配置调用：${channel}`)
  })
  Object.defineProperty(window, 'aiNovelAPI', { configurable: true, value: { invoke, on: () => () => {} } })
  useProjectStore.setState({ currentProject: project() })
  useEditorStore.setState({
    tabs: [
      { id: KB_TAB, name: '知识库', type: 'knowledge', projectKey: session.projectPath },
      { id: `version-history:${encodeURIComponent(session.projectPath)}`, name: '版本历史', type: 'version-history', projectKey: session.projectPath },
    ],
    activeTabId: KB_TAB,
  })
  setActiveProjectSessionContext(session)
  useLocaleStore.setState({ locale: 'zh-CN' })
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'width: 1280px; height: 800px; display: flex'
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  const toasts = document.querySelectorAll<HTMLButtonElement>(
    '.pi-toast:not([data-exiting]) button[aria-label="关闭通知"], .pi-toast:not([data-exiting]) button[aria-label="Dismiss notification"], .pi-toast:not([data-exiting]) button[aria-label="通知を閉じる"]',
  )
  for (const close of toasts) await act(async () => close.click())
  if (toasts.length) await vi.waitFor(() => expect(document.querySelector('.pi-toast')).toBeNull())
  host?.remove()
  setActiveProjectSessionContext(null)
  for (const restore of restores) restore()
  document.documentElement.lang = PAGE_LANG
  vi.restoreAllMocks()
})

const button = (name: string | RegExp) => [...document.querySelectorAll('button')]
  .find(candidate => typeof name === 'string'
    ? candidate.textContent?.trim() === name || candidate.getAttribute('aria-label') === name
    : name.test(candidate.textContent ?? ''))
const click = async (name: string | RegExp) => {
  const target = button(name)
  expect(target, String(name)).toBeTruthy()
  await act(async () => target!.click())
}
const reads = () => invoke.mock.calls.filter(([channel]) => channel === 'kb:read-document-copy').map(([, id]) => id)

async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!
  await act(async () => {
    setter.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function editorArea() {
  return vi.waitFor(() => {
    const textarea = document.querySelector('textarea')
    expect(textarea).toBeTruthy()
    return textarea!
  })
}

async function renderPage() {
  await act(async () => root!.render(<StageKnowledge tabId={KB_TAB} />))
  await vi.waitFor(() => expect(button(/车站档案/)).toBeTruthy())
}

function visibleWords(): string {
  const attributes = [...document.querySelectorAll('[aria-label], [title], [placeholder]')]
    .flatMap(node => ['aria-label', 'title', 'placeholder'].map(name => node.getAttribute(name) ?? ''))
  return [document.body.textContent ?? '', ...attributes].join('\n')
}

function wordCollector() {
  const toasts: string[] = []
  for (const kind of ['success', 'error', 'warning', 'info'] as const) {
    vi.spyOn(toast, kind).mockImplementation(message => { toasts.push(message) })
  }
  const pages: string[] = []
  return { snap: () => { pages.push(visibleWords()) }, all: () => [...pages, ...toasts].join('\n'), toasts }
}

describe('当前作品的检索索引', () => {
  const emptyIndex = { embeddingConfigured: true, canRebuild: false, totalChunks: 0, vectorlessCount: 0, activeVectorDimension: 0 }
  const refresh = (resource: 'all' | 'fileTree' | 'drafts', projectSession = session) =>
    globalEventBus.emit('REFRESH_RESOURCE', { resources: [resource], projectPath: projectSession.projectPath, projectSession })

  it('设置页停留时响应当前作品的资料导入，合并在途刷新，关闭后停止监听', async () => {
    invoke.mockResolvedValueOnce(emptyIndex)
    await act(async () => root!.render(<KnowledgeIndexSection />))
    expect(document.body.textContent).toContain('当前作品还没有可建立索引的内容')
    await act(async () => {
      refresh('all', { ...session, leaseId: '上次打开' })
      refresh('drafts')
    })
    expect(invoke).toHaveBeenCalledTimes(1)

    let finish!: () => void
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(emptyIndex) }))
    await act(async () => refresh('all'))
    expect(invoke).toHaveBeenCalledTimes(2)
    await act(async () => {
      refresh('fileTree')
      refresh('fileTree')
    })
    expect(invoke).toHaveBeenCalledTimes(2)
    await act(async () => finish())
    expect(button('检查并重建向量索引')).toBeTruthy()
    expect(document.body.textContent).not.toContain('当前作品还没有可建立索引的内容')
    await act(async () => root!.render(null))
    await act(async () => refresh('all'))
    expect(invoke).toHaveBeenCalledTimes(3)
  })

  it('切换作品后，旧作品延迟返回的索引状态不能覆盖新作品', async () => {
    await act(async () => root!.render(<KnowledgeIndexSection />))
    let finish!: () => void
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(emptyIndex) }))
    await act(async () => refresh('fileTree'))
    expect(invoke).toHaveBeenCalledTimes(2)
    const next = { projectId: '灯塔', projectPath: 'C:/novels/lighthouse', leaseId: '另一次打开' }
    setActiveProjectSessionContext(next)
    await act(async () => useProjectStore.setState({ currentProject: project({ id: next.projectId, path: next.projectPath, sessionLease: next.leaseId }) }))
    await act(async () => finish())
    expect(button('检查并重建向量索引')).toBeTruthy()
  })

  it.each([
    ['zh-CN', true, '当前作品还没有可建立索引的内容'],
    ['zh-CN', false, '配置并启用检索模型'],
    ['en-US', true, 'This book has no content to index yet.'],
    ['ja-JP', true, 'この作品にはまだインデックスを作成できる内容がありません。'],
  ] as const)('空书在 %s 下按检索模型启用状态（%s）给出说明', async (interfaceLocale, embeddingConfigured, expected) => {
    useLocaleStore.setState({ interfaceLocale, locale: copyLocale(interfaceLocale) })
    invoke.mockResolvedValue({ ...emptyIndex, embeddingConfigured })
    await act(async () => root!.render(<KnowledgeIndexSection />))
    const section = document.querySelector('section')!
    expect(section.textContent).toContain(expected)
    expect(section.querySelector('button')).toBeNull()
  })

  it('读取期间、首次读取失败及启用模型后刷新失败时均不保留配置模型提示或旧操作按钮', async () => {
    let fail!: () => void
    invoke.mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new Error('读取失败'))
    }))
    await act(async () => root!.render(<KnowledgeIndexSection />))
    expect(document.querySelector('.stage-set-row-desc')?.textContent).toBe('正在读取检索索引状态…')
    expect(document.body.textContent).not.toContain('配置并启用检索模型')
    await act(async () => fail())
    expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy()
    expect(document.querySelector('.stage-set-row-desc')).toBeNull()
    expect(document.body.textContent).not.toContain('配置并启用检索模型')
    expect(document.querySelector('section button')).toBeNull()

    invoke.mockResolvedValueOnce({ ...emptyIndex, embeddingConfigured: false })
    await act(async () => useLLMStore.setState({ models: [], defaultEmbeddingModelId: null }))
    expect(document.body.textContent).toContain('配置并启用检索模型')

    invoke.mockRejectedValueOnce(new Error('EMBEDDING_SPACE_REGISTRY_INVALID'))
    await act(async () => useLLMStore.setState({ models: [], defaultEmbeddingModelId: 'bge' }))
    expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy()
    expect(document.querySelector('.stage-set-row-desc')).toBeNull()
    expect(document.body.textContent).not.toContain('配置并启用检索模型')
    expect(document.querySelector('section button')).toBeNull()

    await act(async () => refresh('fileTree'))
    expect(button('检查并重建向量索引')).toBeTruthy()
    invoke.mockRejectedValueOnce(new Error('EMBEDDING_SPACE_REGISTRY_INVALID'))
    await act(async () => refresh('fileTree'))
    expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy()
    expect(document.querySelector('.stage-set-row-desc')).toBeNull()
    expect(document.querySelector('section button')).toBeNull()
  })

  it('首次读取失败后，同一渲染批次内连续到达的外部进度与结束通知仍只刷新一次状态', async () => {
    const statusReads = () => invoke.mock.calls.filter(([channel]) => channel === 'kb:get-vector-rebuild-status').length
    invoke.mockRejectedValueOnce(new Error('EMBEDDING_SPACE_REGISTRY_INVALID'))
    invoke.mockResolvedValue({ ...emptyIndex, canRebuild: true, totalChunks: 9, activeVectorDimension: 768 })
    await act(async () => root!.render(<KnowledgeIndexSection />))
    expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy()
    const before = statusReads()

    await act(async () => {
      reportKnowledgeRebuild({ projectPath: session.projectPath, done: 3, total: 9, waiting: false })
      reportKnowledgeRebuild({ projectPath: session.projectPath, ended: true })
    })
    await vi.waitFor(() => expect(statusReads() - before).toBe(1))
    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(document.body.textContent).toContain('检查当前模型的向量索引')
    expect(button('停止')).toBeUndefined()
    expect(useKnowledgeRebuildStore.getState().byProject.size).toBe(0)
  })
})

describe('知识库', () => {
  for (const locale of ['zh-CN', 'en-US'] as Locale[]) {
    const say = (zh: string, en: string) => locale === 'zh-CN' ? zh : en

    it(`${locale} 下资料、原文不可用、保存、查找、清空与外发提取确认里都没有实现术语`, async () => {
      useLocaleStore.setState({ locale })
      useLLMStore.setState({ loaded: true, models: [{ id: 'm1', name: '夹具模型', modelName: 'fixture', baseUrl: 'http://127.0.0.1:9', purposes: ['generation'] }] as never, defaultModelId: 'm1' })
      useWorkflowStore.setState({ startWorkflow: async () => 'local-run', history: [{ id: 'local-run', status: 'completed' }] as never })
      const words = wordCollector()
      await renderPage()
      words.snap()
      await click(/旧版地名表/)
      await vi.waitFor(() => expect(document.body.textContent).toContain(say('完整原文不可用', 'The full text is unavailable')))
      words.snap()
      await click(say('定稿章节 1', 'Final chapters 1'))
      await click(/母亲的旧照片/)
      words.snap()
      await click(say('创作资料 3', 'Planning material 3'))
      await click(/车站档案/)
      await type(await editorArea(), `${copies.station}站台已封闭。`)
      await click(say('保存副本', 'Save copy'))
      await vi.waitFor(() => expect(words.toasts.length).toBeGreaterThan(0))
      await type(document.querySelector<HTMLInputElement>('form[role="search"] input')!, '三号站台 失踪')
      await act(async () => document.querySelector<HTMLFormElement>('form[role="search"]')!.requestSubmit())
      await vi.waitFor(() => expect(document.querySelectorAll('mark').length).toBeGreaterThan(0))
      words.snap()
      await click(say('更多操作', 'More actions'))
      await click(say('清空创作资料…', 'Clear planning material…'))
      expect(document.querySelector('[role="dialog"]')).toBeTruthy()
      words.snap()
      await click(say('取消', 'Cancel'))
      await click(say('导入创作资料', 'Import material'))
      await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain('http://127.0.0.1:9'))
      words.snap()
      expect(words.all()).not.toMatch(IMPLEMENTATION_TERMS)
    })

    it(`${locale} 下空知识库、可按意思查找与检索检查的提示里都没有实现术语`, async () => {
      useLocaleStore.setState({ locale })
      const plain = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
        if (channel === 'kb:list-documents') return []
        if (channel === 'kb:stats') return { documentCount: 0, totalChunks: 0, vectorDimension: 768 }
        return plain(channel, ...args)
      })
      const words = wordCollector()
      await act(async () => root!.render(<StageKnowledge tabId={KB_TAB} />))
      await vi.waitFor(() => expect(document.body.textContent).toContain(say('知识库里还没有资料', 'No material yet')))
      expect(document.body.textContent).toContain(say('可以按意思和字词查找。', 'Search by meaning and by words.'))
      words.snap()
      await act(async () => root!.render(<KnowledgeIndexSection />))
      await vi.waitFor(() => expect(document.querySelector('section button')).toBeTruthy())
      await act(async () => document.querySelector<HTMLButtonElement>('section button')!.click())
      await vi.waitFor(() => expect(words.toasts.length).toBeGreaterThan(0))
      expect(words.toasts.join('\n')).not.toMatch(IMPLEMENTATION_TERMS)
      expect(words.all()).not.toMatch(IMPLEMENTATION_TERMS)
    })

    const expectExplained = (message: string | undefined, zh: string, en: string) => {
      expect(message).toContain(say(zh, en))
      expect(message).not.toMatch(locale === 'en-US' ? /[A-Z]{3,}_|\p{Script=Han}/u : /[A-Z]{3,}_/u)
    }

    it(`${locale} 下没更新成检索与保存被拒时按界面语言说明原因`, async () => {
      useLocaleStore.setState({ locale })
      const plain = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
        if (channel === 'kb:read-document-copy' && args[0] === 'station') return { available: true, content: copies.station, contentHash: 'h-station', edited: false, indexStatus: 'stale' }
        if (channel === 'kb:save-document-copy') return args[1] === copies.station ? { ...savedCopy(args, 'stale'), searchError: 'CATALOG_WRITE_FAILED' } : { success: false, error: 'KNOWLEDGE_BASE_COPY_CHANGED' }
        return plain(channel, ...args)
      })
      const words = wordCollector()
      await renderPage()
      await click(/车站档案/)
      await vi.waitFor(() => expect((document.querySelector('textarea') as HTMLTextAreaElement | null)?.value).toBe(copies.station))
      await click(say('重试', 'Retry'))
      await vi.waitFor(() => expect(words.toasts).toHaveLength(1))
      expectExplained(words.toasts[0], '已保存，还查不到', 'Saved, but it can’t be found yet')

      await type(await editorArea(), `${copies.station}站台已封闭。`)
      await click(say('保存副本', 'Save copy'))
      await vi.waitFor(() => expect(words.toasts).toHaveLength(2))
      expectExplained(words.toasts[1], '请重新打开再改', 'Reopen it, then edit.')
    })

    it.each([
      [{ success: false, processed: 0, failed: 0, error: 'EMBEDDING_SPACE_REGISTRY_INVALID' }, '检索索引坏了', 'The search index is damaged'],
      [{ success: false, errorCode: 'LEGACY_VECTOR_MIGRATION_BLOCKED', error: '旧知识库数据要修复。请修好 vectors.json 再试。' }, '旧知识库数据要修复', 'The old knowledge base data must be repaired'],
    ])(`${locale} 下检查并重建被拒时按界面语言说明原因 %#`, async (result, zh, en) => {
      useLocaleStore.setState({ locale })
      const plain = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel: string, ...args: unknown[]) => channel === 'kb:backfill-vectors' ? result : plain(channel, ...args))
      const words = wordCollector()
      await act(async () => root!.render(<KnowledgeIndexSection />))
      await vi.waitFor(() => expect(document.querySelector('section button')).toBeTruthy())
      await act(async () => document.querySelector<HTMLButtonElement>('section button')!.click())
      await vi.waitFor(() => expect(words.toasts).toHaveLength(1))
      expectExplained(words.toasts[0], zh, en)
    })

    it(`${locale} 下没登记的码不进提示，只给按界面语言写的说明（#787）`, async () => {
      useLocaleStore.setState({ locale })
      const plain = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel: string, ...args: unknown[]) => channel === 'kb:backfill-vectors'
        ? { success: false, processed: 0, failed: 1, error: 'EMBEDDING_SPACE_VERIFY_FAILED' }
        : plain(channel, ...args))
      const words = wordCollector()
      await act(async () => root!.render(<KnowledgeIndexSection />))
      await vi.waitFor(() => expect(document.querySelector('section button')).toBeTruthy())
      await act(async () => document.querySelector<HTMLButtonElement>('section button')!.click())
      await vi.waitFor(() => expect(words.toasts).toHaveLength(1))
      expect(words.toasts[0]).toBe(say('重建检索失败：出了意外问题，暂时说不清原因。请再试一次。', 'Could not rebuild search. Something unexpected went wrong. Try again.'))
    })
  }

  it('ja-JP 下检查并重建被拒时，日文概述后接日文目录里的原因', async () => {
    useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: 'en-US' })
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => channel === 'kb:backfill-vectors'
      ? { success: false, processed: 0, failed: 0, error: 'EMBEDDING_SPACE_REGISTRY_INVALID' } : plain(channel, ...args))
    const words = wordCollector()
    await act(async () => root!.render(<KnowledgeIndexSection />))
    await vi.waitFor(() => expect(document.querySelector('section button')).toBeTruthy())
    await act(async () => document.querySelector<HTMLButtonElement>('section button')!.click())
    await vi.waitFor(() => expect(words.toasts).toHaveLength(1))
    expect(words.toasts[0]).toBe(`検索を再構築できませんでした。${translate('ja-JP', 'error.knowledgeIndexDamaged')}`)
  })

  it('上一本书的重建还没返回就换了书，新书的重建按钮仍可点', async () => {
    let finishBackfill!: () => void
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => channel === 'kb:backfill-vectors'
      ? new Promise(resolve => { finishBackfill = () => resolve({ success: true, processed: 4, failed: 0 }) })
      : plain(channel, ...args))
    await act(async () => root!.render(<KnowledgeIndexSection />))
    await vi.waitFor(() => expect(button('检查并重建向量索引')).toBeTruthy())
    await act(async () => button('检查并重建向量索引')!.click())
    await vi.waitFor(() => expect(button('检查与重建中…')?.disabled).toBe(true))

    const next = { projectId: '灯塔', projectPath: 'C:/novels/lighthouse', leaseId: '另一次打开' }
    setActiveProjectSessionContext(next)
    await act(async () => useProjectStore.setState({ currentProject: { id: next.projectId, path: next.projectPath, sessionLease: next.leaseId, name: '灯塔', novelConfig: {} } as unknown as ProjectData }))
    await act(async () => finishBackfill())

    await vi.waitFor(() => expect(button('检查并重建向量索引')?.disabled).toBe(false))
  })

  it('查找结果里标出查找词和所在书架', async () => {
    await renderPage()
    await type(document.querySelector<HTMLInputElement>('form[role="search"] input')!, '三号站台 失踪')
    await act(async () => document.querySelector<HTMLFormElement>('form[role="search"]')!.requestSubmit())
    await vi.waitFor(() => expect(document.body.textContent).toContain('找到 2 条'))
    expect([...document.querySelectorAll('mark')].map(node => node.textContent)).toEqual(expect.arrayContaining(['三号站台', '失踪']))
    expect(invoke.mock.calls.find(([channel]) => channel === 'kb:search')?.slice(1, 3)).toEqual(['三号站台 失踪', 10])
    expect([...document.querySelectorAll('.stage-kb-result-source')].map(node => [...node.querySelectorAll('span')].map(span => span.textContent))).toEqual([['失踪者名单', '定稿章节'], ['车站档案', '创作资料']])

  })

  describe('重排回退小字', () => {
    const hits = [
      { text: '第一段。', score: 0.9, fileName: '甲.md' },
      { text: '第二段。', score: 0.8, fileName: '乙.md' },
    ]
    const NOTE = { zh: '这次没能重排，结果按原顺序显示。', en: 'Reranking was unavailable this time, so results are in their original order.' }
    const search = async (results: unknown[]) => {
      const base = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel, ...args) => channel === 'kb:search' ? results : base(channel, ...args))
      await renderPage()
      await type(document.querySelector<HTMLInputElement>('form[role="search"] input')!, '三号站台')
      await act(async () => document.querySelector<HTMLFormElement>('form[role="search"]')!.requestSubmit())
      await vi.waitFor(() => expect(document.querySelectorAll('.stage-kb-result')).toHaveLength(results.length))
    }
    const shownResults = () => [...document.querySelectorAll('.stage-kb-result p')].map(node => node.textContent)

    it.each(['http-error', 'timeout', 'request-failed', 'invalid-response'])('%s 时在结果上方出一行告知，结果顺序不变', async reason => {
      await search(hits.map(hit => ({ ...hit, rerankFallback: reason })))
      const note = [...document.querySelectorAll('.stage-kb-help')].find(node => node.textContent === NOTE.zh)
      expect(note, '小字存在').toBeTruthy()
      expect(note!.compareDocumentPosition(document.querySelector('.stage-kb-results')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(note!.closest('.pi-notice')).toBeNull()
      expect(note!.querySelector('button')).toBeNull()
      expect(shownResults()).toEqual(['第一段。', '第二段。'])
    })

    it('没有回退时不显示提示，按返回的名次显示，即使分数有高有低', async () => {
      await search([...hits, { text: '第三段。', score: 0.95, fileName: '丙.md' }])
      expect(document.body.textContent).not.toContain(NOTE.zh)
      expect(shownResults()).toEqual(['第一段。', '第二段。', '第三段。'])
    })

    it('英文界面显示英文，文案不含端点和 Key', async () => {
      useLocaleStore.setState({ locale: 'en-US' })
      await search(hits.map(hit => ({ ...hit, rerankFallback: 'http-error' })))
      expect(document.body.textContent).toContain(NOTE.en)
      expect(document.body.textContent).not.toMatch(/https?:|sk-|API key/i)
    })

    it('清除查找后小字跟着消失', async () => {
      await search(hits.map(hit => ({ ...hit, rerankFallback: 'timeout' })))
      await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="清除查找"]')!.click())
      expect(document.body.textContent).not.toContain(NOTE.zh)
    })
  })

  it('改「最多显示」按上次查找的词重查，不用输入框里还没提交的字', async () => {
    await renderPage()
    const input = document.querySelector<HTMLInputElement>('form[role="search"] input')!
    await type(input, '三号站台 失踪')
    await act(async () => document.querySelector<HTMLFormElement>('form[role="search"]')!.requestSubmit())
    await vi.waitFor(() => expect(document.body.textContent).toContain('找到 2 条'))
    await type(input, '还没提交')
    const limit = document.querySelector<HTMLSelectElement>('.stage-kb-topk')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(limit, '5')
      limit.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await vi.waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === 'kb:search').map(call => call.slice(1, 3)))
      .toEqual([['三号站台 失踪', 10], ['三号站台 失踪', 5]]))
  })

  it('资料列表读完之前阅读栏与左栏都说正在读取，不说没有资料、不显示 0，读完才列出与计数', async () => {
    let release!: () => void
    const listed = new Promise<void>(resolve => { release = resolve })
    const base = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:list-documents') await listed
      return base(channel, ...args)
    })
    await act(async () => root!.render(<StageKnowledge tabId={KB_TAB} />))
    await vi.waitFor(() => expect(invoke.mock.calls.some(([channel]) => channel === 'kb:list-documents')).toBe(true))
    expect(document.body.textContent).not.toContain('知识库里还没有资料')
    expect(host!.querySelector('[aria-label="资料原文"] [role="status"]')?.textContent).toBe('正在读取资料…')
    const shelves = () => [...host!.querySelectorAll('[aria-label="资料书架"] button')].map(option => option.textContent)
    expect(shelves()).toEqual(['创作资料', '定稿章节'])
    expect(host!.querySelector('.stage-kb-list')?.textContent).toBe('正在读取…')
    await act(async () => release())
    await vi.waitFor(() => expect(button(/车站档案/)).toBeTruthy())
    expect(host!.querySelector('[aria-label="资料原文"] [role="status"]')).toBeNull()
    expect(shelves()).toEqual(['创作资料 3', '定稿章节 1'])
  })

  it('资料列表读取失败：只显示读取失败，不说知识库是空的、不叫作者去左边选资料、不显示 0；点「刷新资料」读到就列出', async () => {
    const base = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:list-documents' ? Promise.reject(new Error('磁盘忙')) : base(channel, ...args))
    await act(async () => root!.render(<StageKnowledge tabId={KB_TAB} />))
    const reader = () => host!.querySelector('[aria-label="资料原文"]')!.textContent
    await vi.waitFor(() => expect(reader()).toContain('读取知识库失败'))
    const page = host!.textContent
    expect(page).not.toContain('知识库里还没有资料')
    expect(page).not.toContain('从左边选一份资料查看原文')
    expect(page).not.toContain('还没有导入资料')
    const shelves = () => [...host!.querySelectorAll('[aria-label="资料书架"] button')].map(option => option.textContent)
    expect(shelves()).toEqual(['创作资料', '定稿章节'])

    invoke.mockImplementation(base)
    await click('刷新资料')
    await vi.waitFor(() => expect(button(/车站档案/)).toBeTruthy())
    expect(reader()).not.toContain('读取知识库失败')
    expect(shelves()).toEqual(['创作资料 3', '定稿章节 1'])
  })

  describe('连续改「最多显示」，两次查找乱序返回', () => {
    const hits = (count: number) => Array.from({ length: count }, (_, index) => ({ text: `……三号站台第 ${index + 1} 段……`, score: 0.5, fileName: '车站档案.md' }))
    let replies: Map<number, (count: number) => void>

    async function searchThenChange(limits: number[]) {
      await renderPage()
      await type(document.querySelector<HTMLInputElement>('form[role="search"] input')!, '三号站台')
      await act(async () => document.querySelector<HTMLFormElement>('form[role="search"]')!.requestSubmit())
      await vi.waitFor(() => expect(document.body.textContent).toContain('找到 2 条'))
      replies = new Map()
      const base = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel, ...args) => channel === 'kb:search'
        ? new Promise(resolve => replies.set(args[1] as number, count => resolve(hits(count))))
        : base(channel, ...args))
      const limit = document.querySelector<HTMLSelectElement>('.stage-kb-topk')!
      for (const value of limits) {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(limit, String(value))
          limit.dispatchEvent(new Event('change', { bubbles: true }))
        })
      }
      await vi.waitFor(() => expect([...replies.keys()]).toEqual(limits))
    }
    const findButton = () => [...document.querySelectorAll('button')].find(button => button.textContent === '查找')!
    const reply = async (limit: number, count: number) => act(async () => replies.get(limit)!(count))

    it('先改的那次晚到，不盖掉后改的结果', async () => {
      await searchThenChange([5, 20])
      await reply(20, 7)
      await vi.waitFor(() => expect(document.body.textContent).toContain('找到 7 条'))
      await reply(5, 5)
      expect(document.body.textContent).toContain('找到 7 条')
      expect(document.querySelector<HTMLSelectElement>('.stage-kb-topk')!.value).toBe('20')
    })

    it('先改的那次先到，后改的还在查：仍在查找中，查找按钮不可点', async () => {
      await searchThenChange([5, 20])
      await reply(5, 5)
      expect(findButton().disabled).toBe(true)
      await reply(20, 7)
      await vi.waitFor(() => expect(document.body.textContent).toContain('找到 7 条'))
      expect(findButton().disabled).toBe(false)
    })
  })

  describe('查找还没返回时又有操作', () => {
    let held: Map<string, (count: number) => void>
    const hitsFor = (query: string, count: number) => Array.from({ length: count }, (_, index) => ({ text: `……${query}第 ${index + 1} 段……`, score: 0.5, fileName: '车站档案.md' }))
    const holdSearches = () => {
      held = new Map()
      const base = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel, ...args) => channel === 'kb:search'
        ? new Promise(resolve => held.set(`${args[0]}|${args[1]}`, count => resolve(hitsFor(args[0] as string, count))))
        : base(channel, ...args))
    }
    const submit = async (query: string) => {
      await type(document.querySelector<HTMLInputElement>('form[role="search"] input')!, query)
      await act(async () => document.querySelector<HTMLFormElement>('form[role="search"]')!.requestSubmit())
    }
    const results = () => [...document.querySelectorAll('[aria-label="查找结果"] li p')].map(node => node.textContent)

    it('查 A 出结果后提交 B，B 还没回来时改「最多显示」：按 B 重查，最后显示的是 B 的结果', async () => {
      await renderPage()
      await submit('三号站台')
      await vi.waitFor(() => expect(document.body.textContent).toContain('找到 2 条'))
      holdSearches()
      await submit('母亲的照片')
      await vi.waitFor(() => expect([...held.keys()]).toEqual(['母亲的照片|10']))
      const limit = document.querySelector<HTMLSelectElement>('.stage-kb-topk')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(limit, '20')
        limit.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await vi.waitFor(() => expect(held.size).toBe(2))
      for (const [key, resolve] of held) await act(async () => resolve(key.endsWith('|20') ? 3 : 1))
      await vi.waitFor(() => expect(document.body.textContent).toContain('找到 3 条'))
      expect([...held.keys()]).toEqual(['母亲的照片|10', '母亲的照片|20'])
      expect(results()).toEqual(['……母亲的照片第 1 段……', '……母亲的照片第 2 段……', '……母亲的照片第 3 段……'])
    })

    it('查找还没返回时点清除：结果不再冒出来，也不说没有找到', async () => {
      await renderPage()
      holdSearches()
      await submit('三号站台')
      await vi.waitFor(() => expect([...held.keys()]).toEqual(['三号站台|10']))
      await click('清除查找')
      await act(async () => held.get('三号站台|10')!(2))
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
      expect(results()).toEqual([])
      expect(document.body.textContent).not.toContain('找到 2 条')
      expect(document.body.textContent).not.toContain('没有找到相关的资料')
    })
  })

  it('定稿章节与创作资料分架：有项目副本也不进「创作资料」，旧版无副本的导入资料不算定稿', async () => {
    await renderPage()
    expect(button(/创作资料 3/)).toBeTruthy()
    expect(button(/旧版地名表/)).toBeTruthy()
    expect(button(/母亲的旧照片/)).toBeUndefined()

    await click(/旧版地名表/)
    await vi.waitFor(() => expect(document.body.textContent).toContain('完整原文不可用'))
    expect(document.body.textContent).not.toContain('这一章由定稿自动收入')

    await click(/定稿章节 1/)
    expect(button(/车站档案/)).toBeUndefined()
    await click(/母亲的旧照片/)
    await vi.waitFor(() => expect(document.body.textContent).toContain('这一章由定稿自动收入'))
    expect(document.querySelector('textarea')).toBeNull()
    expect(document.body.textContent).toContain('要修改，在正文里重新打开这一章，改完再定稿，新的定稿会替换这一份。')
  })

  describe('拆书得来的参考', () => {
    const novel = { id: 'novel', fileName: '雾港往事.txt', importedAt: '', chunkCount: 8, filePath: '', role: 'reference' }
    const shelfNames = () => [...host!.querySelectorAll('[aria-label="资料书架"] button')].map(option => option.textContent)
    const shelfUse = () => [...host!.querySelectorAll('.stage-kb-help')].map(help => help.textContent)
    let referenceListed: boolean

    beforeEach(() => {
      referenceListed = true
      const base = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel, ...args) => channel === 'kb:list-documents' && referenceListed
        ? [...await base(channel, ...args) as unknown[], novel]
        : base(channel, ...args))
    })

    it('单独一个书架，每个书架说明写作时查不查；不混进「创作资料」', async () => {
      await renderPage()
      expect(shelfNames()).toEqual(['创作资料 3', '定稿章节 1', '拆书参考 1'])
      expect(button(/雾港往事/)).toBeUndefined()
      expect(shelfUse()).toContain('写作、审稿、修稿时会查这里')

      await click(/定稿章节 1/)
      expect(shelfUse()).toContain('定稿后自动收进来，写后面的章时会查')

      await click(/拆书参考 1/)
      expect(button(/车站档案/)).toBeUndefined()
      expect(host!.textContent).toContain('写作、审稿、修稿都不引用')
      await click(/雾港往事/)
      await vi.waitFor(() => expect(host!.textContent).toContain('拆书参考 · 只保存要点，不保存原文'))
      expect(host!.textContent).toContain('可以在右边的查找里搜到它的内容。')
      expect(host!.querySelector('.stage-kb-reader .pi-notice')).toBeNull()
      expect(host!.textContent).not.toContain('这一章由定稿自动收入')
    })

    it('从旧作品带来原文的参考只能看，不说它是定稿的章，也不说更新后写作时能查到', async () => {
      const base = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel, ...args) => channel === 'kb:read-document-copy' && args[0] === 'novel'
        ? { available: true, content: '铜铃响了三声。', contentHash: 'h-novel', edited: false, indexStatus: 'stale' }
        : base(channel, ...args))
      await renderPage()
      await click(/拆书参考 1/)
      await click(/雾港往事/)
      await vi.waitFor(() => expect(host!.textContent).toContain('铜铃响了三声。'))
      const reader = host!.querySelector('[aria-label="资料原文"]')!
      expect(reader.querySelector('textarea')).toBeNull()
      expect(reader.textContent).not.toContain('定稿')
      expect(reader.textContent).not.toContain('写作时')
      expect(button('重试')?.disabled).toBe(false)
    })

    it('参考没有了，这个书架就收起，回到「创作资料」', async () => {
      await renderPage()
      await click(/拆书参考 1/)
      referenceListed = false
      await click('刷新资料')
      await vi.waitFor(() => expect(shelfNames()).toEqual(['创作资料 3', '定稿章节 1']))
      expect(button('创作资料 3')!.getAttribute('aria-checked')).toBe('true')
      expect(button(/车站档案/)).toBeTruthy()
    })
  })

  it('还没关联章号的定稿排在定稿章节最后，只能看', async () => {
    const base = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:list-documents'
      ? [{ id: 'fresh', fileName: '第3章 北堤.txt', importedAt: '', chunkCount: 2, filePath: 'knowledge-copy:fresh', role: 'finalized-chapter' }, ...await base(channel, ...args) as unknown[]]
      : channel === 'kb:read-document-copy' && args[0] === 'fresh'
        ? { available: true, content: '风从北堤灌进来。', contentHash: 'h-fresh', edited: false, indexStatus: 'current' }
        : base(channel, ...args))
    await renderPage()
    await click(/定稿章节 2/)
    expect([...host!.querySelectorAll('.stage-kb-doc')].map(item => item.textContent)).toEqual(['第2章 母亲的旧照片', '第3章 北堤'])
    await click(/第3章 北堤/)
    await vi.waitFor(() => expect(host!.textContent).toContain('风从北堤灌进来。'))
    expect(host!.querySelector('.stage-kb-reader textarea')).toBeNull()
  })

  it('定稿章节只读显示原文；旧外壳改过副本还没更新检索时提示并能重试，说明里不说重新定稿会自动更新', async () => {
    const edited = `${copies.ch2}照片背面写着一个日期。`
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'kb:read-document-copy' && args[0] === 'ch2') return { available: true, content: edited, contentHash: 'h-ch2-edited', edited: true, indexStatus: 'stale' }
      return plain(channel, ...args)
    })
    await renderPage()
    await click(/定稿章节 1/)
    await click(/母亲的旧照片/)
    await vi.waitFor(() => expect(document.body.textContent).toContain(edited))
    expect(document.querySelector('textarea')).toBeNull()
    expect(document.body.textContent).toContain('这一章由定稿自动收入')
    expect(document.body.textContent).toContain('还查不到这份资料')
    expect(document.body.textContent).not.toContain('自动更新')
    expect(button('重试')?.disabled).toBe(false)

    await click('重试')
    expect(saves()).toEqual([['ch2', edited]])
    await vi.waitFor(() => expect(button('重试')).toBeUndefined())
  })

  it('定稿章节没改过、检索却过时：提示不说改过，照样能重试', async () => {
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'kb:read-document-copy' && args[0] === 'ch2') return { available: true, content: copies.ch2, contentHash: 'h-ch2', edited: false, indexStatus: 'stale' }
      return plain(channel, ...args)
    })
    await renderPage()
    await click(/定稿章节 1/)
    await click(/母亲的旧照片/)
    await vi.waitFor(() => expect(document.body.textContent).toContain(copies.ch2))
    const notice = [...document.querySelectorAll('.stage-kb-reader .pi-notice')].map(node => node.textContent).join('\n')
    expect(notice).toContain('还查不到这份资料')
    expect(notice).not.toMatch(/改过|改动/)
    await click('重试')
    expect(saves()).toEqual([['ch2', copies.ch2]])
    await vi.waitFor(() => expect(button('重试')).toBeUndefined())
  })

  it('导入的资料没改过、检索却过时：提示不说改过，照样能重试', async () => {
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'kb:read-document-copy' && args[0] === 'station') return { available: true, content: copies.station, contentHash: 'h-station', edited: false, indexStatus: 'stale' }
      return plain(channel, ...args)
    })
    await renderPage()
    await click(/车站档案/)
    await vi.waitFor(() => expect((document.querySelector('textarea') as HTMLTextAreaElement | null)?.value).toBe(copies.station))
    const notice = [...document.querySelectorAll('.stage-kb-reader .pi-notice')].map(node => node.textContent).join('\n')
    expect(notice).toContain('还查不到这份资料')
    expect(notice).not.toMatch(/改过|改动|旧内容/)
    await click('重试')
    expect(saves()).toEqual([['station', copies.station]])
    await vi.waitFor(() => expect(button('重试')).toBeUndefined())
  })

  it('定稿章节的副本已进入检索时只读显示原文，没有重试', async () => {
    await renderPage()
    await click(/定稿章节 1/)
    await click(/母亲的旧照片/)
    await vi.waitFor(() => expect(document.body.textContent).toContain(copies.ch2))
    expect(document.querySelector('textarea')).toBeNull()
    expect(button('重试')).toBeUndefined()
    expect(document.body.textContent).not.toContain('自动更新')
  })

  it('没有项目副本的资料不叫作者重新导入：说明只能用来查找，不能在这里查看或修改', async () => {
    await renderPage()
    await click(/旧版地名表/)
    const reader = () => document.querySelector('[aria-label="资料原文"]')?.textContent ?? ''
    await vi.waitFor(() => expect(reader()).toContain('完整原文不可用'))
    expect(reader()).not.toContain('重新导入')
    expect(reader()).toContain('仍能用来查找')
  })

  it('项目副本有未保存修改时切换资料先确认；继续编辑留住修改，放弃才切换', async () => {
    await renderPage()
    await click(/车站档案/)
    const editor = await vi.waitFor(() => {
      const textarea = document.querySelector('textarea')
      expect(textarea).toBeTruthy()
      return textarea!
    })
    await type(editor, `${copies.station}站台已封闭。`)
    expect(document.body.textContent).toContain('有未保存的修改')

    await click(/林舟人物小传/)
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('放弃未保存的修改？')
    expect(dialog.textContent).toContain('「车站档案」的项目副本有未保存的修改')
    expect(reads()).toEqual(['station'])

    await click('继续编辑')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.querySelector('textarea')!.value).toBe(`${copies.station}站台已封闭。`)
    expect(reads()).toEqual(['station'])

    await click(/林舟人物小传/)
    await click('放弃并切换')
    await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toBe(copies.people))
    expect(reads()).toEqual(['station', 'people'])
  })

  it('外壳快捷键也在时，Ctrl S 保存项目副本', async () => {
    function WithShell() {
      useStageShortcuts({ library: false, focus: false, mac: false })
      return <StageKnowledge tabId={KB_TAB} />
    }
    await act(async () => root!.render(<WithShell />))
    await vi.waitFor(() => expect(button(/车站档案/)).toBeTruthy())
    await click(/车站档案/)
    const editor = await vi.waitFor(() => {
      const textarea = document.querySelector('textarea')
      expect(textarea).toBeTruthy()
      return textarea!
    })
    await type(editor, `${copies.station}站台已封闭。`)
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true })) })
    await vi.waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === 'kb:save-document-copy').map(([, id, content]) => [id, content]))
      .toEqual([['station', `${copies.station}站台已封闭。`]]))
  })

  it('Ctrl S 连按两次只保存一次', async () => {
    let finishSave: (value: unknown) => void = () => {}
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation((channel: string, ...args: unknown[]) => channel === 'kb:save-document-copy'
      ? new Promise(resolve => { finishSave = resolve })
      : plain(channel, ...args))
    function WithShell() {
      useStageShortcuts({ library: false, focus: false, mac: false })
      return <StageKnowledge tabId={KB_TAB} />
    }
    await act(async () => root!.render(<WithShell />))
    await vi.waitFor(() => expect(button(/车站档案/)).toBeTruthy())
    await click(/车站档案/)
    await type(await editorArea(), `${copies.station}站台已封闭。`)
    const ctrlS = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true }))
    await act(async () => { ctrlS(); ctrlS() })
    await act(async () => finishSave(savedCopy(['station', `${copies.station}站台已封闭。`])))
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('有未保存的修改'))
    expect(invoke.mock.calls.filter(([channel]) => channel === 'kb:save-document-copy')).toHaveLength(1)
  })

  describe('保存资料', () => {
    it('保存后不用再点别的：提示能查到新内容，接着补能按意思查的部分，再刷新缺的段数', async () => {
      await renderPage()
      await click(/车站档案/)
      const text = `${copies.station}站台已封闭。`
      await type(await editorArea(), text)
      const words = wordCollector()
      const statusReads = () => invoke.mock.calls.filter(([channel]) => channel === 'kb:get-vector-rebuild-status').length
      const before = statusReads()
      await click('保存副本')

      await vi.waitFor(() => expect(fills()).toEqual(['station']))
      expect(saves()).toEqual([['station', text]])
      expect(words.toasts).toEqual(['已保存，现在能查到新内容'])
      await vi.waitFor(() => expect(statusReads()).toBeGreaterThan(before))
      expect(button('重试')).toBeUndefined()
      expect(document.body.textContent).not.toContain('更新检索')
      expect(document.querySelector('textarea')?.value).toBe(text)
    })

    it('补能按意思查的部分还没回来，作者可以接着改', async () => {
      const plain = invoke.getMockImplementation()!
      invoke.mockImplementation((channel, ...args) => channel === 'kb:fill-document-vectors' ? new Promise(() => {}) : plain(channel, ...args))
      await renderPage()
      await click(/车站档案/)
      await type(await editorArea(), `${copies.station}站台已封闭。`)
      await click('保存副本')
      await vi.waitFor(() => expect(fills()).toEqual(['station']))

      expect(document.querySelector('textarea')?.disabled).toBe(false)
      await type(await editorArea(), `${copies.station}站台重新开放。`)
      expect(button('保存副本')?.disabled).toBe(false)
    })

    it('保存资料并关闭知识库后，异步向量补全完成不会再次读取索引状态或写回旧进度', async () => {
      let finishFill!: () => void
      const plain = invoke.getMockImplementation()!
      invoke.mockImplementation((channel, ...args) => {
        if (channel === 'kb:fill-document-vectors') {
          return new Promise(resolve => { finishFill = () => resolve({ success: true }) })
        }
        return plain(channel, ...args)
      })
      await renderPage()
      await click(/车站档案/)
      await type(await editorArea(), `${copies.station}站台已封闭。`)
      await click('保存副本')
      await vi.waitFor(() => expect(fills()).toEqual(['station']))

      await act(async () => root!.render(null))
      const statusReads = () => invoke.mock.calls.filter(([channel]) => channel === 'kb:get-vector-rebuild-status').length
      const before = statusReads()
      invoke.mockImplementation(async (channel, ...args) => channel === 'kb:get-vector-rebuild-status'
        ? { embeddingConfigured: true, canRebuild: true, totalChunks: 9, vectorlessCount: 0, activeVectorDimension: 768,
            rebuilding: { projectPath: session.projectPath, done: 5, total: 9, waiting: false } }
        : plain(channel, ...args))

      await act(async () => finishFill())
      expect(statusReads() - before).toBe(0)
      expect(useKnowledgeRebuildStore.getState().byProject.size).toBe(0)
    })

    it('文字存住了但没更新成：列表标出这一份，点重试就好', async () => {
      let stale = false
      const plain = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel, ...args) => {
        if (channel === 'kb:list-stale-documents') return stale ? ['station'] : []
        if (channel !== 'kb:save-document-copy') return plain(channel, ...args)
        stale = !stale
        return stale ? { ...savedCopy(args, 'stale'), searchError: 'CATALOG_WRITE_FAILED' } : savedCopy(args)
      })
      await renderPage()
      await click(/车站档案/)
      const text = `${copies.station}站台已封闭。`
      await type(await editorArea(), text)
      const words = wordCollector()
      await click('保存副本')

      await vi.waitFor(() => expect(button(/车站档案/)?.textContent).toContain('还查不到'))
      expect(button(/林舟人物小传/)?.textContent).not.toContain('还查不到')
      expect(words.toasts[0]).toContain('已保存，还查不到')
      expect(document.body.textContent).not.toContain('有未保存的修改')
      expect(fills()).toEqual([])

      await click('重试')
      await vi.waitFor(() => expect(button(/车站档案/)?.textContent).not.toContain('还查不到'))
      expect(saves()).toEqual([['station', text], ['station', text]])
      expect(button('重试')).toBeUndefined()
    })

    it('重新读标记失败时，保存结果自己就能标上、去掉', async () => {
      let stale = true
      let reads = 0
      const plain = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel, ...args) => {
        if (channel === 'kb:list-stale-documents') {
          reads += 1
          if (reads > 1) throw new Error('KNOWLEDGE_BASE_OPERATION_FAILED')
          return []
        }
        if (channel !== 'kb:save-document-copy') return plain(channel, ...args)
        const saved = stale ? { ...savedCopy(args, 'stale'), searchError: 'CATALOG_WRITE_FAILED' } : savedCopy(args)
        stale = false
        return saved
      })
      await renderPage()
      await click(/车站档案/)
      await type(await editorArea(), `${copies.station}站台已封闭。`)
      await click('保存副本')
      await vi.waitFor(() => expect(button(/车站档案/)?.textContent).toContain('还查不到'))

      await click('重试')
      await vi.waitFor(() => expect(button(/车站档案/)?.textContent).not.toContain('还查不到'))
    })

    it('过期标记还没读完时，列表照样能用', async () => {
      const plain = invoke.getMockImplementation()!
      let finish!: (stale: string[]) => void
      invoke.mockImplementation((channel, ...args) => channel === 'kb:list-stale-documents' ? new Promise(resolve => { finish = resolve }) : plain(channel, ...args))
      await renderPage()
      await click(/车站档案/)
      await editorArea()
      await act(async () => finish(['people']))
      expect(button(/林舟人物小传/)?.textContent).toContain('还查不到')
      expect(button(/车站档案/)?.textContent).not.toContain('还查不到')
    })

    it('存成空的：说明内容是空的，不给重试', async () => {
      const plain = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel, ...args) => channel === 'kb:save-document-copy'
        ? { ...savedCopy(args, 'stale'), searchError: 'KNOWLEDGE_BASE_COPY_EMPTY' } : plain(channel, ...args))
      await renderPage()
      await click(/车站档案/)
      await type(await editorArea(), '')
      const words = wordCollector()
      await click('保存副本')
      await vi.waitFor(() => expect(document.querySelector('.stage-kb-reader .pi-notice')?.textContent).toContain('内容是空的'))
      expect(button('重试')).toBeUndefined()
      expect(words.toasts).toEqual(['已保存'])
    })

    it('没有改动、也没过期时按 Ctrl S 不重复保存', async () => {
      function WithShell() {
        useStageShortcuts({ library: false, focus: false, mac: false })
        return <StageKnowledge tabId={KB_TAB} />
      }
      await act(async () => root!.render(<WithShell />))
      await vi.waitFor(() => expect(button(/车站档案/)).toBeTruthy())
      await click(/车站档案/)
      await editorArea()
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true })) })
      expect(saves()).toEqual([])
    })
  })

  describe('新外壳里未保存的项目副本不会悄悄丢掉', () => {
    async function editStation() {
      await vi.waitFor(() => expect(button(/车站档案/)).toBeTruthy())
      await click(/车站档案/)
      await type(await editorArea(), `${copies.station}站台已封闭。`)
    }

    it('切到别的标签再切回来，修改还在，标签带着未保存标记', async () => {
      await act(async () => root!.render(<StageWorkspace library={false} focus={false} />))
      await editStation()
      await act(async () => useEditorStore.getState().setActiveTab(`version-history:${encodeURIComponent(session.projectPath)}`))
      expect(document.querySelector('textarea')).toBeNull()
      expect(useEditorStore.getState().tabs.find(tab => tab.id === KB_TAB)?.dirty).toBe(true)
      await act(async () => useEditorStore.getState().setActiveTab(KB_TAB))
      await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toBe(`${copies.station}站台已封闭。`))
      expect(document.body.textContent).toContain('有未保存的修改')
    })

    it('切走标签后退出前保存，仍把改动存进项目副本并清掉未保存标记', async () => {
      await act(async () => root!.render(<StageWorkspace library={false} focus={false} />))
      await editStation()
      await act(async () => useEditorStore.getState().setActiveTab(`version-history:${encodeURIComponent(session.projectPath)}`))
      await act(async () => saveDirtyEditorChangesForExit(session.projectPath))
      expect(invoke.mock.calls.filter(([channel]) => channel === 'kb:save-document-copy').map(([, id, content, hash]) => [id, content, hash]))
        .toEqual([['station', `${copies.station}站台已封闭。`, 'h-station']])
      expect(useEditorStore.getState().tabs.find(tab => tab.id === KB_TAB)?.dirty).toBe(false)
    })

    it('关闭标签（含 Ctrl W）先请作者确认', async () => {
      await act(async () => root!.render(<StageWorkspace library={false} focus={false} />))
      await editStation()
      await act(async () => requestCloseTab(KB_TAB))
      expect(useStageStore.getState().closingTabId).toBe(KB_TAB)
      expect(useEditorStore.getState().tabs.some(tab => tab.id === KB_TAB)).toBe(true)
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain('「知识库」有未保存的修改')
    })

    it('切走前点的资料读得慢，切回后改了另一份资料，迟到的读取不会盖掉这些修改', async () => {
      let releaseFirstRead: () => void = () => {}
      let heldFirstRead = false
      const plain = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
        if (channel === 'kb:read-document-copy' && args[0] === 'station' && !heldFirstRead) {
          heldFirstRead = true
          await new Promise<void>(resolve => { releaseFirstRead = resolve })
        }
        return plain(channel, ...args)
      })
      await act(async () => root!.render(<StageWorkspace library={false} focus={false} />))
      await vi.waitFor(() => expect(button(/车站档案/)).toBeTruthy())
      await click(/车站档案/)
      await act(async () => useEditorStore.getState().setActiveTab(`version-history:${encodeURIComponent(session.projectPath)}`))
      await act(async () => useEditorStore.getState().setActiveTab(KB_TAB))
      await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toBe(copies.station))
      await click(/林舟人物小传/)
      await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toBe(copies.people))
      await type(await editorArea(), `${copies.people}左手有旧伤。`)
      await act(async () => { releaseFirstRead(); await new Promise(resolve => setTimeout(resolve, 20)) })
      expect(document.querySelector('textarea')?.value).toBe(`${copies.people}左手有旧伤。`)
      expect(document.querySelector('[aria-current="true"]')?.textContent).toContain('林舟人物小传')
      expect(useEditorStore.getState().tabs.find(tab => tab.id === KB_TAB)?.dirty).toBe(true)
    })

    it('保存还没返回时切走再切回，再按 Ctrl S 不重复保存', async () => {
      let finishSave: (value: unknown) => void = () => {}
      const plain = invoke.getMockImplementation()!
      invoke.mockImplementation((channel: string, ...args: unknown[]) => channel === 'kb:save-document-copy'
        ? new Promise(resolve => { finishSave = resolve })
        : plain(channel, ...args))
      function WithShell() {
        useStageShortcuts({ library: false, focus: false, mac: false })
        return <StageWorkspace library={false} focus={false} />
      }
      await act(async () => root!.render(<WithShell />))
      await editStation()
      const ctrlS = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true }))
      await act(async () => ctrlS())
      await act(async () => useEditorStore.getState().setActiveTab(`version-history:${encodeURIComponent(session.projectPath)}`))
      await act(async () => useEditorStore.getState().setActiveTab(KB_TAB))
      await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toBe(`${copies.station}站台已封闭。`))
      await act(async () => ctrlS())
      await act(async () => finishSave(savedCopy(['station', `${copies.station}站台已封闭。`])))
      expect(invoke.mock.calls.filter(([channel]) => channel === 'kb:save-document-copy')).toHaveLength(1)
    })

    it('重试还没返回时切走再切回，按钮仍禁用、不重复发起；返回后恢复', async () => {
      let finishRetry: (value: unknown) => void = () => {}
      const plain = invoke.getMockImplementation()!
      invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
        if (channel === 'kb:save-document-copy') return new Promise(resolve => { finishRetry = resolve })
        const result = await plain(channel, ...args)
        return channel === 'kb:read-document-copy' ? { ...(result as object), indexStatus: 'stale' } : result
      })
      const retries = () => invoke.mock.calls.filter(([channel]) => channel === 'kb:save-document-copy')
      await act(async () => root!.render(<StageWorkspace library={false} focus={false} />))
      await vi.waitFor(() => expect(button(/车站档案/)).toBeTruthy())
      await click(/车站档案/)
      await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toBe(copies.station))
      await click('重试')
      await act(async () => useEditorStore.getState().setActiveTab(`version-history:${encodeURIComponent(session.projectPath)}`))
      await act(async () => useEditorStore.getState().setActiveTab(KB_TAB))
      await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toBe(copies.station))
      await act(async () => new Promise(resolve => setTimeout(resolve, 50)))
      expect(button('重试')?.disabled).toBe(true)
      await act(async () => button('重试')!.click())
      expect(retries()).toHaveLength(1)
      await act(async () => finishRetry(savedCopy(['station', copies.station])))
      await vi.waitFor(() => expect(button('重试')).toBeUndefined())
      expect(document.querySelector('textarea')?.disabled).toBe(false)
      expect(document.querySelector('[aria-current="true"]')?.textContent).toContain('车站档案')
      expect(document.querySelector('textarea')?.value).toBe(copies.station)
      expect(retries()).toHaveLength(1)
    })

    it('同一次打开里作品数据换成新对象（后台运行写回设定），修改还在', async () => {
      await renderPage()
      await click(/车站档案/)
      await type(await editorArea(), `${copies.station}站台已封闭。`)
      await act(async () => useProjectStore.setState({ currentProject: project({ novelConfig: { topic: '后台写回' } }) }))
      await act(async () => { await Promise.resolve() })
      expect(document.querySelector('textarea')?.value).toBe(`${copies.station}站台已封闭。`)
      expect(reads()).toEqual(['station'])
    })
  })

  it('先点的资料读得慢，后点的资料不会被它盖掉', async () => {
    let releaseStation: () => void = () => {}
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'kb:read-document-copy' && args[0] === 'station') await new Promise<void>(resolve => { releaseStation = resolve })
      return plain(channel, ...args)
    })
    await renderPage()
    await click(/车站档案/)
    await click(/林舟人物小传/)
    await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toBe(copies.people))
    await act(async () => { releaseStation(); await Promise.resolve() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    expect(document.querySelector('textarea')?.value).toBe(copies.people)
    expect(document.querySelector('[aria-current="true"]')?.textContent).toContain('林舟人物小传')
  })

  it('没有修改时直接切换，不弹确认', async () => {
    await renderPage()
    await click(/车站档案/)
    await vi.waitFor(() => expect(document.querySelector('textarea')).toBeTruthy())
    await click(/林舟人物小传/)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toBe(copies.people))
  })

  it.each(['kb:stats', 'kb:missing-final-chapters'])('%s 辅助查询失败时仍能读创作资料', async failed => {
    const base = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => channel === failed ? Promise.reject(new Error('EIO')) : base(channel, ...args))
    await renderPage()
    await click(/车站档案/)
    expect(document.querySelector<HTMLTextAreaElement>('.stage-kb-editor')?.value).toBe(copies.station)
    expect(document.body.textContent).not.toContain('读取知识库失败')
  })

  const missingFinals = [
    { chapterNumber: 2, draftId: 16, status: 'recoverable' },
    { chapterNumber: 3, draftId: 17, status: 'conflict' },
  ]

  it('定稿检索检查失败时保留上次的恢复和旧副本入口，重新检查确认后才移除', async () => {
    const base = invoke.getMockImplementation()!
    let reads = 0
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel !== 'kb:missing-final-chapters') return base(channel, ...args)
      reads++
      if (reads === 2) throw new Error('EIO')
      return reads === 1 ? missingFinals : []
    })
    await renderPage()
    expect(button('恢复定稿检索')).toBeTruthy()
    await act(async () => globalEventBus.emit('REFRESH_RESOURCE', {
      resources: ['all'], projectPath: session.projectPath, projectSession: session,
    }))
    expect(button('恢复定稿检索')).toBeTruthy()
    expect(button('查看第 3 章旧副本')).toBeTruthy()
    expect(document.body.textContent).toContain('暂时无法确认定稿检索状态')
    await click('重新检查')
    expect(button('恢复定稿检索')).toBeUndefined()
    expect(button('查看第 3 章旧副本')).toBeUndefined()
    expect(button('重新检查')).toBeUndefined()
  })

  it('切换作品的同一轮点击不会把旧列表中的定稿编号交给新作品', async () => {
    const base = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') {
        if (args[0] !== session.projectPath) throw new Error('EIO')
        return missingFinals
      }
      if (channel === 'kb:read-protected-final-copy') return '新作品同号副本'
      if (channel === 'kb:restore-final-chapters') return { success: true, restored: 1 }
      return base(channel, ...args)
    })
    await renderPage()
    const restore = button('恢复定稿检索')!
    const view = button('查看第 3 章旧副本')!
    const next = { projectId: '灯塔', projectPath: 'C:/novels/lighthouse', leaseId: '另一次打开' }
    await act(async () => {
      setActiveProjectSessionContext(next)
      useProjectStore.setState({ currentProject: project({ id: next.projectId, path: next.projectPath, sessionLease: next.leaseId }) })
      restore.click()
      view.click()
    })
    expect(invoke.mock.calls.filter(([c]) => c === 'kb:restore-final-chapters' || c === 'kb:read-protected-final-copy')).toEqual([])
    expect(button('恢复定稿检索')).toBeUndefined()
    expect(button('查看第 3 章旧副本')).toBeUndefined()
    expect(button('重新检查')).toBeTruthy()
  })

  it('保护旧副本和旧资料，永久冲突不提供无效重试', async () => {
    const base = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return [
        { chapterNumber: 3, draftId: 17, status: 'conflict' },
        { chapterNumber: 4, draftId: 18, status: 'unverified' },
      ]
      if (channel === 'kb:read-protected-final-copy') return '孤立副本全文'
      return base(channel, ...args)
    })
    await renderPage()
    expect(document.body.textContent).not.toContain('恢复定稿检索')
    expect(document.body.textContent).toContain('无法核实第 4 章')
    expect(document.body.textContent).toContain('批量清空时保留')
    await click('查看第 3 章旧副本')
    const copy = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!
    expect(copy.value).toBe('孤立副本全文')
    expect(copy.readOnly).toBe(true)
    expect(copy.clientHeight).toBeGreaterThan(parseFloat(getComputedStyle(copy).fontSize) * 3)
    expect(invoke.mock.calls.some(([channel]) => channel === 'kb:restore-final-chapters')).toBe(false)
  })

  it('知识库在恢复成功后重新检查当前状态，失败可以重试', async () => {
    const base = invoke.getMockImplementation()!
    let attempts = 0
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return attempts < 2 ? [{ chapterNumber: 3, draftId: 17, status: 'recoverable' }] : []
      if (channel === 'kb:restore-final-chapters') return { success: ++attempts === 2, restored: attempts === 2 ? 1 : 0 }
      return base(channel, ...args)
    })
    await renderPage()
    await vi.waitFor(() => expect(document.body.textContent).toContain('有 1 章定稿还查不到'))
    await click('恢复定稿检索')
    await vi.waitFor(() => expect(attempts).toBe(1))
    await click('恢复定稿检索')
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('有 1 章定稿还查不到'))
    expect(attempts).toBe(2)
  })

  it.each([
    ['zh-CN', '更多操作', '清空创作资料…', '取消', [
      /2 份创作资料/, /序章/, /修改/, /正文导出/, /保留.*定稿.*拆书/, /旧版/,
    ]],
    ['en-US', 'More actions', 'Clear planning material…', 'Cancel', [
      /2 planning/, /prologue/i, /edits/i, /export/i, /final chapters/i, /reference/i, /legacy/i,
    ]],
    ['ja-JP', 'その他の操作', '創作資料を消去…', 'キャンセル', [
      /創作資料/, /序章/, /変更/, /書き出/, /定稿/, /参考/, /旧版/,
    ]],
  ] as const)('%s 清空前说明创作资料范围、转存风险和保留内容，取消不清空', async (locale, menu, open, cancel, warnings) => {
    useLocaleStore.setState({ locale: copyLocale(locale), interfaceLocale: locale })
    await renderPage()
    await click(menu)
    await click(open)
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    const message = dialog.innerText
    await click(cancel)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('kb:clear-all')
    for (const warning of warnings) expect(message).toMatch(warning)
  })

  it('清空创作资料收在更多操作菜单里，先危险确认，确认后才清空', async () => {
    await renderPage()
    expect(document.querySelector('.stage-kb-danger')).toBeNull()
    await click('更多操作')
    expect(document.querySelector('[role="menu"] [role="separator"]')).toBeTruthy()
    expect(document.querySelector('[role="menuitem"][data-tone="danger"]')?.textContent).toBe('清空创作资料…')
    await click('清空创作资料…')
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('kb:clear-all')
    await click('清空创作资料')
    await vi.waitFor(() => expect(invoke.mock.calls.find(([channel]) => channel === 'kb:clear-all')?.[2]).toEqual(['station', 'people']))
  })

  it('三书架用单选组导航：支持方向键切换、流动焦点、当前书架下方显示说明，并按书架同步中间原文与眉标', async () => {
    await renderPage()
    const groupLabels = [...host!.querySelectorAll('.stage-kb-group-label')].map(node => node.textContent)
    expect(groupLabels).toEqual(['书架', '资料'])
    const group = host!.querySelector<HTMLElement>('[role="radiogroup"][aria-label="资料书架"]')!
    expect(group).toBeTruthy()
    const radios = () => [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    expect(radios().map(radio => radio.tabIndex)).toEqual([0, -1])
    expect(group.querySelectorAll('.stage-kb-shelf-use')).toHaveLength(1)

    await click(/车站档案/)
    await vi.waitFor(() => expect(host!.querySelector('.stage-kb-eyebrow')?.textContent).toBe('创作资料 · 知识库'))

    await act(async () => {
      radios()[0].focus()
      radios()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    expect(radios().map(radio => radio.getAttribute('aria-checked'))).toEqual(['false', 'true'])
    expect(radios().map(radio => radio.tabIndex)).toEqual([-1, 0])
    expect(document.activeElement).toBe(radios()[1])
    expect(host!.querySelector('[aria-label="资料原文"]')?.textContent).toContain('从左边选一份资料查看原文。')

    await click(/母亲的旧照片/)
    await vi.waitFor(() => expect(host!.querySelector('.stage-kb-eyebrow')?.textContent).toBe('定稿章节 · 知识库'))

    await click(/创作资料 3/)
    expect(host!.querySelector('[aria-label="资料原文"]')?.textContent).toContain('从左边选一份资料查看原文。')

    await click(/车站档案/)
    await type(await editorArea(), `${copies.station}未保存改动`)
    await click(/定稿章节 1/)
    expect(host!.querySelector('textarea')?.value).toBe(`${copies.station}未保存改动`)
    expect(host!.querySelector('.stage-kb-eyebrow')?.textContent).toBe('创作资料 · 知识库')
  })

  it.each([
    ['zh-CN', '更多操作', '清空创作资料…', '清空创作资料', '作品切换或重新打开过', '清空创作资料失败：出了意外问题，暂时说不清原因。请再试一次。'],
    ['en-US', 'More actions', 'Clear planning material…', 'Clear planning material', 'the book was switched', 'Could not clear planning material. Something unexpected went wrong. Try again.'],
  ] as const)('%s 界面：清空被主进程拒绝时，登记的码显示说明，未登记的码和没有原因时都用兜底', async (locale, menuLabel, open, confirmLabel, stale, fallback) => {
    useLocaleStore.setState({ locale })
    const error = vi.spyOn(toast, 'error').mockImplementation(() => undefined)
    const base = invoke.getMockImplementation()!
    let reason: string | undefined
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:clear-all' ? { success: false, error: reason } : base(channel, ...args))
    await act(async () => root!.render(<StageKnowledge tabId={KB_TAB} />))
    await vi.waitFor(() => expect(button(/车站档案/)).toBeTruthy())
    for (const [raw, shown] of [
      ['PROJECT_SESSION_STALE', expect.stringContaining(stale)],
      ['SOMETHING_NEW_FROM_MAIN', fallback],
      [undefined, fallback],
    ] as const) {
      reason = raw
      error.mockClear()
      await click(menuLabel)
      await click(open)
      await click(confirmLabel)
      await vi.waitFor(() => expect(error).toHaveBeenCalledWith(shown))
    }
  })

  it('查找之后清空创作资料，或查找出错：不说「没有找到相关的资料」', async () => {
    vi.spyOn(toast, 'error').mockImplementation(() => undefined)
    await renderPage()
    await type(document.querySelector<HTMLInputElement>('form[role="search"] input')!, '三号站台')
    await act(async () => document.querySelector<HTMLFormElement>('form[role="search"]')!.requestSubmit())
    await vi.waitFor(() => expect(document.body.textContent).toContain('找到 2 条'))
    await click('更多操作')
    await click('清空创作资料…')
    await click('清空创作资料')
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('找到 2 条'))
    expect(document.body.textContent).not.toContain('没有找到相关的资料。')

    const base = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:search' ? Promise.reject(new Error('检索服务不可用')) : base(channel, ...args))
    await act(async () => document.querySelector<HTMLFormElement>('form[role="search"]')!.requestSubmit())
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(document.body.textContent).not.toContain('没有找到相关的资料。')
  })

  it('查到了才记一次知识库搜索，回报失败的不记', async () => {
    vi.spyOn(toast, 'error').mockImplementation(() => undefined)
    const marked = () => invoke.mock.calls.filter(([channel]) => channel === 'usage-stats:mark-used').map(([, feature]) => feature)
    const base = invoke.getMockImplementation()!
    let failing = true
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:search' && failing
      ? { success: false, failure: { code: 'KNOWLEDGE_SEARCH_FAILED' } } : base(channel, ...args))
    await renderPage()
    await type(document.querySelector<HTMLInputElement>('form[role="search"] input')!, '三号站台')
    const submit = () => act(async () => document.querySelector<HTMLFormElement>('form[role="search"]')!.requestSubmit())
    await submit()
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(marked()).toEqual([])
    failing = false
    await submit()
    await vi.waitFor(() => expect(marked()).toEqual(['usedKnowledgeSearch']))
  })

  it('读资料的项目副本失败：提示后不停在正在读取，再点同一份会重读', async () => {
    const error = vi.spyOn(toast, 'error').mockImplementation(() => undefined)
    const base = invoke.getMockImplementation()!
    let failing = true
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:read-document-copy' && failing ? Promise.reject(new Error('磁盘忙')) : base(channel, ...args))
    await renderPage()
    await click(/车站档案/)
    await vi.waitFor(() => expect(error).toHaveBeenCalled())
    expect(document.body.textContent).not.toContain('正在读取…')
    failing = false
    await click(/车站档案/)
    await vi.waitFor(() => expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="项目副本内容"]')?.value).toBe(copies.station))
  })

  it('设置里保存或删除检索模型后，后台挂着的知识库页随之重新检查索引', async () => {
    await renderPage()
    await vi.waitFor(() => expect(document.body.textContent).toContain('有 4 段资料还不能按意思查找'))
    const base = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:get-vector-rebuild-status'
      ? { embeddingConfigured: false, canRebuild: false, totalChunks: 9, vectorlessCount: 9, activeVectorDimension: 0 }
      : base(channel, ...args))
    await act(async () => useLLMStore.setState({ models: [], defaultEmbeddingModelId: null }))
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('还不能按意思查找'))
  })

  it('检索模型连改两次、两次索引检查乱序返回：先改的那次晚到，不把过时的提示写回来', async () => {
    await renderPage()
    await vi.waitFor(() => expect(document.body.textContent).toContain('有 4 段资料还不能按意思查找'))
    const base = invoke.getMockImplementation()!
    const answers = [
      { embeddingConfigured: true, canRebuild: true, totalChunks: 9, vectorlessCount: 2, activeVectorDimension: 0 },
      { embeddingConfigured: false, canRebuild: false, totalChunks: 9, vectorlessCount: 9, activeVectorDimension: 0 },
    ]
    const releases: (() => void)[] = []
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel !== 'kb:get-vector-rebuild-status') return base(channel, ...args)
      const answer = answers[releases.length]
      await new Promise<void>(resolve => releases.push(resolve))
      return answer
    })
    await act(async () => useLLMStore.setState({ models: [] }))
    await act(async () => useLLMStore.setState({ models: [] }))
    await vi.waitFor(() => expect(releases).toHaveLength(2))
    await act(async () => releases[1]())
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('还不能按意思查找'))
    await act(async () => releases[0]())
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
    expect(document.body.textContent).not.toContain('有 2 段资料还不能按意思查找')
  })

  for (const locale of ['zh-CN', 'en-US', 'ja-JP'] as Locale[]) {
    it(`${locale} 下同样宽度、计数到四位数时资料栏里的按钮与分段都不伸出各自的框，文案与计数不被截断`, async () => {
      useLocaleStore.setState({ locale })
      document.documentElement.lang = locale
      host!.style.width = '623px'
      const plain = invoke.getMockImplementation()!
      const contentBox = (element: HTMLElement) => {
        const box = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return {
          left: box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
          right: box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
        }
      }
      for (const [imported, chapters, references] of [[3, 1, 0], [30, 1200, 1500]]) {
        if (imported !== 3) invoke.mockImplementation(async (channel, ...args) => channel === 'kb:list-documents' ? [
          ...Array.from({ length: imported }, (_, index) => ({ id: `doc-${index}`, fileName: `资料${index}.md`, importedAt: '', chunkCount: 1, filePath: `knowledge-copy:doc-${index}`, role: 'author-material' })),
          ...Array.from({ length: chapters }, (_, index) => ({ id: `ch-${index}`, fileName: `第${index + 1}章.txt`, importedAt: '', chunkCount: 1, filePath: `knowledge-copy:ch-${index}`, role: 'finalized-chapter', finalizedChapter: index + 1 })),
          ...Array.from({ length: references }, (_, index) => ({ id: `ref-${index}`, fileName: `参考${index}.txt`, importedAt: '', chunkCount: 1, filePath: '', role: 'reference' })),
        ] : plain(channel, ...args))
        const labels = {
          'zh-CN': [`创作资料 ${imported}`, `定稿章节 ${chapters}`, `拆书参考 ${references}`],
          'en-US': [`Planning material ${imported}`, `Final chapters ${chapters}`, `Analyzed novels ${references}`],
          'ja-JP': [`創作資料 ${imported}件`, `定稿済みの章 ${chapters}件`, `分析した小説 ${references}件`],
        }[locale as 'zh-CN' | 'en-US' | 'ja-JP'].slice(0, references === 0 ? 2 : 3)
        await act(async () => root!.render(<StageKnowledge key={imported} tabId={KB_TAB} />))
        await vi.waitFor(() => expect(button(new RegExp(`^${labels[0]}$`))).toBeTruthy())
        const column = document.querySelector<HTMLElement>('.stage-kb-docs')!
        const items = [...column.querySelectorAll<HTMLButtonElement>('.stage-kb-shelf')]
        expect(items.map(item => item.textContent)).toEqual(labels)
        for (const item of items) expect(item.scrollHeight, `${item.textContent} 折行`).toBeLessThanOrEqual(item.clientHeight)
        const buttons = [...column.querySelectorAll<HTMLButtonElement>('button')]
        expect(buttons.map(item => item.textContent)).toEqual(expect.arrayContaining([...labels, ...{ 'zh-CN': ['导入创作资料'], 'en-US': ['Import material'], 'ja-JP': ['創作資料をインポート'] }[locale as 'zh-CN' | 'en-US' | 'ja-JP']]))
        expect(column.querySelector('.stage-kb-danger')).toBeNull()
        for (const item of buttons) {
          const name = `${item.textContent || item.getAttribute('aria-label')}（${imported}/${chapters}）`
          expect(item.scrollWidth, `${name} 的文字伸出按钮`).toBeLessThanOrEqual(item.clientWidth)
          const rect = item.getBoundingClientRect()
          const frame = contentBox(item.parentElement!)
          expect(rect.left, `${name} 伸出左边`).toBeGreaterThanOrEqual(frame.left - 0.5)
          expect(rect.right, `${name} 伸出右边`).toBeLessThanOrEqual(frame.right + 0.5)
        }
        expect(column.scrollWidth, `资料栏横向溢出（${imported}/${chapters}）`).toBeLessThanOrEqual(column.clientWidth)
      }
    })
  }

  it('索引状态读取失败后再读成功：失败提示消失', async () => {
    const plain = invoke.getMockImplementation()!
    let statusFails = true
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'kb:get-vector-rebuild-status' && statusFails) throw new Error('索引状态暂时读不出来')
      return plain(channel, ...args)
    })
    await renderPage()
    await vi.waitFor(() => expect(document.body.textContent).toContain('读取知识库失败'))
    statusFails = false
    await click('刷新资料')
    await vi.waitFor(() => expect(document.body.textContent).toContain('有 4 段资料还不能按意思查找'))
    expect(document.body.textContent).not.toContain('读取知识库失败')
  })

  it('打开知识库页只读一次索引状态；点「刷新资料」再读一次', async () => {
    const statusReads = () => invoke.mock.calls.filter(([channel]) => channel === 'kb:get-vector-rebuild-status').length
    await renderPage()
    await vi.waitFor(() => expect(document.body.textContent).toContain('有 4 段资料还不能按意思查找'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
    expect(statusReads()).toBe(1)
    await click('刷新资料')
    await vi.waitFor(() => expect(statusReads()).toBe(2))
  })

  it('写作用的模型配好、检索模型没配时，知识库页才提检索模型', async () => {
    const base = invoke.getMockImplementation()!
    let embeddingConfigured = false
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:get-vector-rebuild-status'
      ? { embeddingConfigured, canRebuild: false, totalChunks: 9, vectorlessCount: 4, activeVectorDimension: 0 } : base(channel, ...args))
    const suggestion = '配置检索模型后，还能按意思查找。'
    useLLMStore.setState({ loaded: true, models: [], defaultModelId: null, defaultEmbeddingModelId: null })
    await renderPage()
    expect(document.body.textContent).toContain('可以按字词查找。')
    expect(document.body.textContent).not.toContain(suggestion)

    await act(async () => useLLMStore.setState({ defaultModelId: 'm1' }))
    await vi.waitFor(() => expect(document.body.textContent).toContain(suggestion))

    embeddingConfigured = true
    await act(async () => useLLMStore.setState({ defaultEmbeddingModelId: 'bge' }))
    await vi.waitFor(() => expect(document.body.textContent).toContain('有 4 段资料还不能按意思查找'))
    expect(document.body.textContent).not.toContain(suggestion)
  })

  it.each([
    ['换了检索模型还没重建', { vectorlessCount: 9 }],
    ['重建到一半停下', { vectorlessCount: 4, resumable: true }],
  ])('%s，不说能按意思查找', async (_name, unfinished) => {
    const base = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:stats') return { documentCount: 4, totalChunks: 9, vectorDimension: 768 }
      if (channel === 'kb:get-vector-rebuild-status') return { embeddingConfigured: true, canRebuild: true, totalChunks: 9, activeVectorDimension: 768, ...unfinished }
      return base(channel, ...args)
    })
    await renderPage()
    await vi.waitFor(() => expect(document.body.textContent).toContain('段资料还不能按意思查找'))
    expect(document.body.textContent).toContain('可以按字词查找。')
    expect(document.body.textContent).not.toContain('可以按意思和字词查找。')
  })

  it('迟到的状态把已结束的重建写了回来，下一次读状态就去掉', async () => {
    const base = invoke.getMockImplementation()!
    let late: object | undefined = { projectPath: session.projectPath, done: 5, total: 9, waiting: false }
    const shown: unknown[] = []
    const off = useKnowledgeRebuildStore.subscribe(({ byProject }) => { shown.push([...byProject.values()]) })
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel !== 'kb:get-vector-rebuild-status') return base(channel, ...args)
      const rebuilding = late
      late = undefined
      return { embeddingConfigured: true, canRebuild: true, totalChunks: 9, vectorlessCount: 0, activeVectorDimension: 768, rebuilding }
    })
    try {
      await renderPage()
      await vi.waitFor(() => expect(shown.at(-1)).toEqual([]))
      expect(shown).toContainEqual([expect.objectContaining({ done: 5 })])
    } finally { off(); useKnowledgeRebuildStore.setState({ byProject: new Map() }) }
  })

  it('建过索引后删掉检索模型：不再说能按意思查找，提醒去设置', async () => {
    const base = invoke.getMockImplementation()!
    let embeddingConfigured = true
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:stats') return { documentCount: 4, totalChunks: 9, vectorDimension: 768 }
      if (channel === 'kb:get-vector-rebuild-status') return { embeddingConfigured, canRebuild: embeddingConfigured, totalChunks: 9, vectorlessCount: 0, activeVectorDimension: 768 }
      return base(channel, ...args)
    })
    useLLMStore.setState({ loaded: true, models: [], defaultModelId: 'm1', defaultEmbeddingModelId: 'bge' })
    await renderPage()
    await vi.waitFor(() => expect(document.body.textContent).toContain('可以按意思和字词查找。'))

    embeddingConfigured = false
    await act(async () => useLLMStore.setState({ models: [], defaultEmbeddingModelId: null }))
    await vi.waitFor(() => expect(document.body.textContent).toContain('配置检索模型后，还能按意思查找。'))
    expect(document.body.textContent).not.toContain('可以按意思和字词查找。')
    await click('去设置')
    expect(useLayoutStore.getState()).toMatchObject({ settingsOpen: true, settingsSection: 'embedding' })
  })

  it('知识库右侧检索栏对缺语义索引的资料提供一键补全语义索引与模型设置入口，重建中显示进度与停止', async () => {
    await renderPage()
    expect(document.body.textContent).toContain('有 4 段资料还不能按意思查找')
    expect(button('补全语义索引')).toBeTruthy()
    await click('模型设置')
    expect(useLayoutStore.getState()).toMatchObject({ settingsOpen: true, settingsSection: 'embedding' })

    await click('补全语义索引')
    await vi.waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === 'kb:backfill-vectors')).toHaveLength(1))

    await act(async () => reportKnowledgeRebuild({ projectPath: session.projectPath, done: 2, total: 4, waiting: false }))
    expect(document.body.textContent).toContain('正在重建检索，可以照常写')
    expect(document.body.textContent).toContain('已完成 2 / 4 段')
    expect(button('补全语义索引')).toBeUndefined()
    expect(button('停止重建检索')).toBeTruthy()
    await act(async () => reportKnowledgeRebuild({ projectPath: session.projectPath, ended: true }))

    await act(async () => root!.render(<KnowledgeIndexSection />))
    await vi.waitFor(() => expect(button(/检查并重建/)).toBeTruthy())
    await click(/检查并重建/)
    await vi.waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === 'kb:backfill-vectors')).toHaveLength(2))
  })

  it('恢复失败列具体章号和人话原因并支持单章重试；超过 5 章折叠进 details 且切换作品隔离', async () => {
    const base = invoke.getMockImplementation()!
    let missing = [1, 2, 3, 4, 5, 6, 7].map(n => ({ chapterNumber: n, draftId: n * 10, status: 'recoverable' as const }))
    const restoreCalls: number[][] = []
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:restore-final-chapters') {
        const draftIds = args[1] as number[]
        restoreCalls.push(draftIds)
        if (draftIds.length > 1) {
          missing = missing.filter(item => item.draftId !== 10)
          return {
            success: false,
            restored: 1,
            restoredDraftIds: [10],
            failed: [2, 3, 4, 5, 6, 7].map(n => ({
              draftId: n * 10,
              chapterNumber: n,
              error: n === 2 ? 'KNOWLEDGE_BASE_DISK_FULL' : 'KNOWLEDGE_BASE_UNWRITABLE',
            })),
            error: 'KNOWLEDGE_BASE_DISK_FULL',
          }
        }
        missing = missing.filter(item => item.draftId !== draftIds[0])
        return { success: true, restored: 1, restoredDraftIds: draftIds, failed: [] }
      }
      if (channel === 'kb:get-vector-rebuild-status') return { embeddingConfigured: false, canRebuild: false, totalChunks: 9, vectorlessCount: 0, activeVectorDimension: 0 }
      return base(channel, ...args)
    })

    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => undefined)
    await renderPage()
    await vi.waitFor(() => expect(button('恢复定稿检索')).toBeTruthy())
    await click('恢复定稿检索')

    await vi.waitFor(() => expect(button('重试第 2 章')).toBeTruthy())
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('第 2、3、4、5、6 等 6 章定稿恢复失败'))
    expect(document.body.textContent).toContain('第 2 章恢复失败：磁盘空间不足')
    expect(button('重试第 6 章')).toBeTruthy()
    const details = host!.querySelector<HTMLDetailsElement>('.pi-notice details')
    expect(details).toBeTruthy()
    expect(details!.open).toBe(false)
    expect(details!.querySelector('summary')?.textContent).toContain('查看其余 1 章失败原因')

    await click('重试第 2 章')
    await vi.waitFor(() => expect(restoreCalls).toEqual([[10, 20, 30, 40, 50, 60, 70], [20]]))
    await vi.waitFor(() => expect(button('重试第 2 章')).toBeUndefined())
    expect(button('重试第 3 章')).toBeTruthy()
    expect(host!.querySelector('.pi-notice details')).toBeNull()

    const next = { projectId: '灯塔', projectPath: 'C:/novels/lighthouse', leaseId: '另一次打开' }
    setActiveProjectSessionContext(next)
    await act(async () => useProjectStore.setState({ currentProject: project({ id: next.projectId, path: next.projectPath, sessionLease: next.leaseId }) }))
    await vi.waitFor(() => expect(button('重试第 3 章')).toBeUndefined())
  })

  it('恢复字词后重新读取最新索引状态：已配置检索模型且存在缺语义分片时弹带按钮通知并防重入，未配置时不弹误导入口', async () => {
    const base = invoke.getMockImplementation()!
    let missing = [{ chapterNumber: 3, draftId: 30, status: 'recoverable' as const }]
    let vectorless = 0
    let embeddingConfigured = true
    let resolveBackfill!: () => void
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:restore-final-chapters') {
        missing = []
        vectorless = 2
        return { success: true, restored: 1, restoredDraftIds: [30], failed: [] }
      }
      if (channel === 'kb:get-vector-rebuild-status') {
        return { embeddingConfigured, canRebuild: embeddingConfigured, totalChunks: 9, vectorlessCount: vectorless, activeVectorDimension: embeddingConfigured ? 768 : 0 }
      }
      if (channel === 'kb:backfill-vectors') {
        return new Promise(resolve => { resolveBackfill = () => resolve({ success: true, processed: 2, failed: 0 }) })
      }
      return base(channel, ...args)
    })

    await renderPage()
    await vi.waitFor(() => expect(button('恢复定稿检索')).toBeTruthy())
    expect(button('补全语义索引')).toBeUndefined()

    await click('恢复定稿检索')
    const toastAction = await vi.waitFor(() => {
      const btn = [...document.querySelectorAll<HTMLButtonElement>('.pi-toast:not([data-exiting]) button')]
        .find(node => node.textContent?.trim() === '补全语义索引')
      expect(btn).toBeTruthy()
      return btn!
    })
    expect(document.querySelector('.pi-toast:not([data-exiting])')?.textContent).toContain('已恢复 1 章定稿的字词检索')
    expect(document.querySelector('.pi-toast:not([data-exiting])')?.textContent).toContain('当前已启用检索模型，可顺手补全语义索引。')

    await act(async () => {
      toastAction.click()
      button('补全语义索引')?.click()
    })
    await vi.waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === 'kb:backfill-vectors')).toHaveLength(1))
    await act(async () => resolveBackfill())

    embeddingConfigured = false
    missing = [{ chapterNumber: 4, draftId: 40, status: 'recoverable' as const }]
    await click('刷新资料')
    await vi.waitFor(() => expect(button('恢复定稿检索')).toBeTruthy())
    await click('恢复定稿检索')
    await vi.waitFor(() => expect([...document.querySelectorAll('.pi-toast:not([data-exiting])')]
      .some(node => node.textContent?.includes('已恢复 1 章定稿的字词检索'))).toBe(true))
    expect([...document.querySelectorAll('.pi-toast:not([data-exiting]) button')].some(node => node.textContent?.trim() === '补全语义索引')).toBe(false)
    expect([...host!.querySelectorAll('button')].find(node => node.textContent?.trim() === '补全语义索引')).toBeUndefined()
    await vi.waitFor(() => expect(button('补全语义索引')).toBeUndefined())

    embeddingConfigured = true
    vectorless = 0
    missing = [{ chapterNumber: 5, draftId: 50, status: 'recoverable' as const }]
    const prevImpl = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:restore-final-chapters') {
        missing = []
        vectorless = 0
        return { success: true, restored: 1, restoredDraftIds: [50], failed: [] }
      }
      return prevImpl(channel, ...args)
    })
    await click('刷新资料')
    await vi.waitFor(() => expect(button('恢复定稿检索')).toBeTruthy())
    await click('恢复定稿检索')
    await vi.waitFor(() => expect(missing).toEqual([]))
    expect([...document.querySelectorAll('.pi-toast:not([data-exiting]) button')].some(node => node.textContent?.trim() === '补全语义索引')).toBe(false)
  })

  it.each([
    { locale: 'zh-CN' as const, menu: '更多操作', open: '清空创作资料…', confirmLabel: '清空创作资料', retainedFinalCount: 1, expectedToast: '已清空创作资料，已保留 1 篇定稿章节。' },
    { locale: 'zh-CN' as const, menu: '更多操作', open: '清空创作资料…', confirmLabel: '清空创作资料', retainedFinalCount: 0, expectedToast: '已清空创作资料，当前无已入库定稿章节，正文不受影响。' },
    { locale: 'en-US' as const, menu: 'More actions', open: 'Clear planning material…', confirmLabel: 'Clear planning material', retainedFinalCount: 1, expectedToast: 'Planning material cleared. Kept 1 final chapter.' },
    { locale: 'en-US' as const, menu: 'More actions', open: 'Clear planning material…', confirmLabel: 'Clear planning material', retainedFinalCount: 3, expectedToast: 'Planning material cleared. Kept 3 final chapters.' },
    { locale: 'en-US' as const, menu: 'More actions', open: 'Clear planning material…', confirmLabel: 'Clear planning material', retainedFinalCount: 0, expectedToast: 'Planning material cleared. No final chapters are stored here yet, and your manuscript is untouched.' },
    { locale: 'ja-JP' as const, menu: 'その他の操作', open: '創作資料を消去…', confirmLabel: '創作資料を消去', retainedFinalCount: 2, expectedToast: '創作資料を消去しました。定稿済みの章2件を保持しています。' },
    { locale: 'ja-JP' as const, menu: 'その他の操作', open: '創作資料を消去…', confirmLabel: '創作資料を消去', retainedFinalCount: 0, expectedToast: '創作資料を消去しました。登録済みの定稿の章はなく、本文に影響はありません。' },
  ])('$locale 清空创作资料正向反馈保留定稿数（retained=$retainedFinalCount）', async ({ locale, menu, open, confirmLabel, retainedFinalCount, expectedToast }) => {
    useLocaleStore.setState({ locale: copyLocale(locale), interfaceLocale: locale })
    const success = vi.spyOn(toast, 'success').mockImplementation(() => undefined)
    const base = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:clear-all'
      ? { success: true, removedCount: 2, retainedFinalCount, retainedProtectedCount: 0 }
      : base(channel, ...args))
    await renderPage()
    await click(menu)
    await click(open)
    await click(confirmLabel)
    await vi.waitFor(() => expect(success).toHaveBeenCalledWith(expectedToast))
    expect(expectedToast).not.toMatch(IMPLEMENTATION_TERMS)
  })

  it.each([
    {
      locale: 'zh-CN' as const, menu: '更多操作', open: '清空创作资料…', confirmLabel: '清空创作资料',
      removedCount: 2, retainedProtectedCount: 1, retainedFinalCount: 1, tone: 'success' as const,
      expectedToast: '已清理 2 份创作资料，保留 1 份受保护资料与 1 篇定稿章节。',
    },
    {
      locale: 'zh-CN' as const, menu: '更多操作', open: '清空创作资料…', confirmLabel: '清空创作资料',
      removedCount: 2, retainedProtectedCount: 1, retainedFinalCount: 0, tone: 'success' as const,
      expectedToast: '已清理 2 份创作资料，保留 1 份受保护资料，当前无已入库定稿章节，正文不受影响。',
    },
    {
      locale: 'zh-CN' as const, menu: '更多操作', open: '清空创作资料…', confirmLabel: '清空创作资料',
      removedCount: 0, retainedProtectedCount: 2, retainedFinalCount: 1, tone: 'info' as const,
      expectedToast: '无可清理的创作资料，已保留 2 份受保护资料与 1 篇定稿章节。',
    },
    {
      locale: 'zh-CN' as const, menu: '更多操作', open: '清空创作资料…', confirmLabel: '清空创作资料',
      removedCount: 0, retainedProtectedCount: 1, retainedFinalCount: 0, tone: 'info' as const,
      expectedToast: '无可清理的创作资料，已保留 1 份受保护资料，当前无已入库定稿章节，正文不受影响。',
    },
    {
      locale: 'en-US' as const, menu: 'More actions', open: 'Clear planning material…', confirmLabel: 'Clear planning material',
      removedCount: 2, retainedProtectedCount: 1, retainedFinalCount: 3, tone: 'success' as const,
      expectedToast: 'Removed 2 planning materials. Kept 1 protected item and 3 final chapters.',
    },
    {
      locale: 'en-US' as const, menu: 'More actions', open: 'Clear planning material…', confirmLabel: 'Clear planning material',
      removedCount: 0, retainedProtectedCount: 2, retainedFinalCount: 0, tone: 'info' as const,
      expectedToast: 'No planning material was removed. Kept 2 protected items. No final chapters are stored here yet, and your manuscript is untouched.',
    },
    {
      locale: 'ja-JP' as const, menu: 'その他の操作', open: '創作資料を消去…', confirmLabel: '創作資料を消去',
      removedCount: 2, retainedProtectedCount: 1, retainedFinalCount: 2, tone: 'success' as const,
      expectedToast: '創作資料を2件削除し、保護された資料1件と定稿済みの章2件を保持しました。',
    },
    {
      locale: 'ja-JP' as const, menu: 'その他の操作', open: '創作資料を消去…', confirmLabel: '創作資料を消去',
      removedCount: 0, retainedProtectedCount: 1, retainedFinalCount: 1, tone: 'info' as const,
      expectedToast: '削除対象の創作資料はありませんでした。保護された資料1件と定稿済みの章1件を保持しています。',
    },
  ])('$locale 存在受保护旧资料时清空回执如实反馈（removed=$removedCount, protected=$retainedProtectedCount, final=$retainedFinalCount）', async ({
    locale, menu, open, confirmLabel, removedCount, retainedProtectedCount, retainedFinalCount, tone, expectedToast,
  }) => {
    useLocaleStore.setState({ locale: copyLocale(locale), interfaceLocale: locale })
    const spy = vi.spyOn(toast, tone).mockImplementation(() => undefined)
    const base = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:clear-all'
      ? { success: true, removedCount, retainedFinalCount, retainedProtectedCount }
      : base(channel, ...args))
    await renderPage()
    await click(menu)
    await click(open)
    await click(confirmLabel)
    await vi.waitFor(() => expect(spy).toHaveBeenCalledWith(expectedToast))
    expect(expectedToast).not.toMatch(IMPLEMENTATION_TERMS)
  })

  it.each([
    {
      locale: 'en-US' as const,
      restoreLabel: 'Restore search',
      retry2: 'Retry chapter 2',
      summaryPattern: /Show 1 more failed chapter/,
      failureLinePattern: /Chapter 2 failed:/,
    },
    {
      locale: 'ja-JP' as const,
      restoreLabel: '検索を復元',
      retry2: '第2章を再試行',
      summaryPattern: /ほか1章の失敗理由を表示/,
      failureLinePattern: /第2章の復元に失敗しました：/,
    },
  ])('$locale 下定稿恢复部分失败展示多语言失败章号、折叠与单章重试，且不含实现术语', async ({ locale, restoreLabel, retry2, summaryPattern, failureLinePattern }) => {
    useLocaleStore.setState({ locale: copyLocale(locale), interfaceLocale: locale })
    const base = invoke.getMockImplementation()!
    const missing = [2, 3, 4, 5, 6, 7].map(n => ({ chapterNumber: n, draftId: n * 10, status: 'recoverable' as const }))
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:restore-final-chapters') {
        return {
          success: false,
          restored: 0,
          restoredDraftIds: [],
          failed: missing.map(item => ({ draftId: item.draftId, chapterNumber: item.chapterNumber, error: 'KNOWLEDGE_BASE_UNWRITABLE' })),
          error: 'KNOWLEDGE_BASE_UNWRITABLE',
        }
      }
      return base(channel, ...args)
    })
    const words = wordCollector()
    await renderPage()
    await vi.waitFor(() => expect(button(restoreLabel)).toBeTruthy())
    await click(restoreLabel)
    await vi.waitFor(() => expect(button(retry2)).toBeTruthy())
    words.snap()
    expect(document.body.textContent).toMatch(failureLinePattern)
    expect(host!.querySelector('.pi-notice details summary')?.textContent).toMatch(summaryPattern)
    expect(words.all()).not.toMatch(IMPLEMENTATION_TERMS)
    expect(words.all()).not.toMatch(/KNOWLEDGE_BASE_UNWRITABLE/)
  })

  it('单章重试进行中禁用批量与其余重试按钮；切换作品后旧的补全语义索引通知自动收起', async () => {
    const base = invoke.getMockImplementation()!
    let missing = [
      { chapterNumber: 2, draftId: 20, status: 'recoverable' as const },
      { chapterNumber: 3, draftId: 30, status: 'recoverable' as const },
    ]
    let finishRetry!: () => void
    let callCount = 0
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:restore-final-chapters') {
        callCount += 1
        if (callCount === 1) {
          return {
            success: false,
            restored: 0,
            restoredDraftIds: [],
            failed: [
              { draftId: 20, chapterNumber: 2, error: 'KNOWLEDGE_BASE_UNWRITABLE' },
              { draftId: 30, chapterNumber: 3, error: 'KNOWLEDGE_BASE_DISK_FULL' },
            ],
            error: 'KNOWLEDGE_BASE_UNWRITABLE',
          }
        }
        return new Promise(resolve => {
          finishRetry = () => {
            missing = [{ chapterNumber: 3, draftId: 30, status: 'recoverable' }]
            resolve({ success: true, restored: 1, restoredDraftIds: [20], failed: [] })
          }
        })
      }
      if (channel === 'kb:get-vector-rebuild-status') {
        return { embeddingConfigured: true, canRebuild: true, totalChunks: 9, vectorlessCount: 3, activeVectorDimension: 768 }
      }
      return base(channel, ...args)
    })

    await renderPage()
    await vi.waitFor(() => expect(button('恢复定稿检索')).toBeTruthy())
    await click('恢复定稿检索')
    await vi.waitFor(() => expect(button('重试第 2 章')).toBeTruthy())

    await click('重试第 2 章')
    expect(button('重试中…')?.disabled).toBe(true)
    expect(button('重试第 3 章')?.disabled).toBe(true)
    expect(button('恢复定稿检索')?.disabled).toBe(true)

    await act(async () => finishRetry())
    await vi.waitFor(() => expect([...document.querySelectorAll('.pi-toast:not([data-exiting]) button')].some(node => node.textContent?.trim() === '补全语义索引')).toBe(true))

    const next = { projectId: '灯塔', projectPath: 'C:/novels/lighthouse', leaseId: '另一次打开' }
    setActiveProjectSessionContext(next)
    await act(async () => useProjectStore.setState({ currentProject: project({ id: next.projectId, path: next.projectPath, sessionLease: next.leaseId }) }))
    await vi.waitFor(() => expect([...document.querySelectorAll('.pi-toast:not([data-exiting]) button')].some(node => node.textContent?.trim() === '补全语义索引')).toBe(false))
  })

  it('离开知识库页签卸载、模拟 openProject 先卸载再换书、切回书房置空作品与卸载后状态回包均不残留或补弹引导通知', async () => {
    const base = invoke.getMockImplementation()!
    let missing = [{ chapterNumber: 2, draftId: 20, status: 'recoverable' as const }]
    let holdNextStatus = false
    let releaseStatus!: () => void
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:restore-final-chapters') {
        missing = []
        return { success: true, restored: 1, restoredDraftIds: [20], failed: [] }
      }
      if (channel === 'kb:get-vector-rebuild-status') {
        const status = { embeddingConfigured: true, canRebuild: true, totalChunks: 9, vectorlessCount: 3, activeVectorDimension: 768 }
        if (holdNextStatus) {
          holdNextStatus = false
          return new Promise(resolve => { releaseStatus = () => resolve(status) })
        }
        return status
      }
      return base(channel, ...args)
    })
    const liveActionButtons = () => [...document.querySelectorAll<HTMLButtonElement>('.pi-toast:not([data-exiting]) button')]
      .filter(node => node.textContent?.trim() === '补全语义索引')

    await act(async () => root!.render(<StageWorkspace library={false} focus={false} />))
    await vi.waitFor(() => expect(button('恢复定稿检索')).toBeTruthy())
    await click('恢复定稿检索')
    await vi.waitFor(() => expect(liveActionButtons()).toHaveLength(1))

    await act(async () => useEditorStore.getState().setActiveTab(`version-history:${encodeURIComponent(session.projectPath)}`))
    await vi.waitFor(() => expect(liveActionButtons()).toHaveLength(0))

    missing = [{ chapterNumber: 3, draftId: 30, status: 'recoverable' }]
    await act(async () => useEditorStore.getState().setActiveTab(KB_TAB))
    await vi.waitFor(() => expect(button('恢复定稿检索')).toBeTruthy())
    await click('恢复定稿检索')
    await vi.waitFor(() => expect(liveActionButtons()).toHaveLength(1))

    await act(async () => useEditorStore.getState().clearProjectTabs(session.projectPath))
    await vi.waitFor(() => expect(liveActionButtons()).toHaveLength(0))
    const next = { projectId: '灯塔', projectPath: 'C:/novels/lighthouse', leaseId: '另一次打开' }
    setActiveProjectSessionContext(next)
    await act(async () => useProjectStore.setState({ currentProject: project({ id: next.projectId, path: next.projectPath, sessionLease: next.leaseId }) }))
    expect(liveActionButtons()).toHaveLength(0)

    setActiveProjectSessionContext(session)
    await act(async () => {
      useProjectStore.setState({ currentProject: project() })
      useEditorStore.setState({
        tabs: [{ id: KB_TAB, name: '知识库', type: 'knowledge', projectKey: session.projectPath }],
        activeTabId: KB_TAB,
      })
    })
    missing = [{ chapterNumber: 4, draftId: 40, status: 'recoverable' }]
    await renderPage()
    await vi.waitFor(() => expect(button('恢复定稿检索')).toBeTruthy())
    await click('恢复定稿检索')
    await vi.waitFor(() => expect(liveActionButtons()).toHaveLength(1))

    setActiveProjectSessionContext(null)
    await act(async () => useProjectStore.setState({ currentProject: null }))
    await vi.waitFor(() => expect(liveActionButtons()).toHaveLength(0))

    await act(async () => root!.render(null))
    setActiveProjectSessionContext(session)
    missing = [{ chapterNumber: 5, draftId: 50, status: 'recoverable' }]
    await act(async () => useProjectStore.setState({ currentProject: project() }))
    await renderPage()
    await vi.waitFor(() => expect(button('恢复定稿检索')).toBeTruthy())
    holdNextStatus = true
    await click('恢复定稿检索')
    await vi.waitFor(() => expect(releaseStatus).toBeTypeOf('function'))
    await act(async () => root!.render(null))
    await act(async () => releaseStatus())
    await Promise.resolve()
    expect(liveActionButtons()).toHaveLength(0)
  })

  it('恢复后点击右侧栏补全语义索引立即收起旧引导通知且不重复触发；执行清空资料同样同步收起旧引导通知', async () => {
    const base = invoke.getMockImplementation()!
    let missing = [{ chapterNumber: 3, draftId: 30, status: 'recoverable' as const }]
    let vectorless = 0
    let resolveBackfill!: () => void
    let resolveClear!: () => void
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:restore-final-chapters') {
        missing = []
        vectorless = 2
        return { success: true, restored: 1, restoredDraftIds: [30], failed: [] }
      }
      if (channel === 'kb:get-vector-rebuild-status') {
        return { embeddingConfigured: true, canRebuild: true, totalChunks: 9, vectorlessCount: vectorless, activeVectorDimension: 768 }
      }
      if (channel === 'kb:backfill-vectors') {
        return new Promise(resolve => {
          resolveBackfill = () => {
            vectorless = 0
            resolve({ success: true, processed: 2, failed: 0 })
          }
        })
      }
      if (channel === 'kb:clear-all') {
        return new Promise(resolve => {
          resolveClear = () => resolve({ success: true, removedCount: 2, retainedFinalCount: 1, retainedProtectedCount: 0 })
        })
      }
      return base(channel, ...args)
    })
    const liveActionButtons = () => [...document.querySelectorAll<HTMLButtonElement>('.pi-toast:not([data-exiting]) button')]
      .filter(node => node.textContent?.trim() === '补全语义索引')

    await renderPage()
    await vi.waitFor(() => expect(button('恢复定稿检索')).toBeTruthy())
    await click('恢复定稿检索')
    await vi.waitFor(() => expect(liveActionButtons()).toHaveLength(1))
    const staleToastButton = liveActionButtons()[0]!
    const sidebarButton = await vi.waitFor(() => {
      const btn = [...document.querySelectorAll<HTMLButtonElement>('.stage-kb-search button')]
        .find(node => node.textContent?.trim() === '补全语义索引')
      expect(btn).toBeTruthy()
      return btn!
    })

    await act(async () => sidebarButton.click())
    await vi.waitFor(() => expect(liveActionButtons()).toHaveLength(0))
    await vi.waitFor(() => expect(resolveBackfill).toBeTypeOf('function'))
    await act(async () => resolveBackfill())
    await vi.waitFor(() => expect([...document.querySelectorAll('.pi-toast:not([data-exiting])')]
      .some(node => node.textContent?.includes('检索已重建：处理了 2 段资料'))).toBe(true))
    expect(liveActionButtons()).toHaveLength(0)

    await act(async () => staleToastButton.click())
    expect(invoke.mock.calls.filter(([channel]) => channel === 'kb:backfill-vectors')).toHaveLength(1)

    missing = [{ chapterNumber: 4, draftId: 40, status: 'recoverable' }]
    await click('刷新资料')
    await vi.waitFor(() => expect(button('恢复定稿检索')).toBeTruthy())
    await click('恢复定稿检索')
    await vi.waitFor(() => expect(liveActionButtons()).toHaveLength(1))

    await click('更多操作')
    await click('清空创作资料…')
    await click('清空创作资料')
    await vi.waitFor(() => expect(liveActionButtons()).toHaveLength(0))
    await vi.waitFor(() => expect(resolveClear).toBeTypeOf('function'))
    await act(async () => resolveClear())
    await vi.waitFor(() => expect([...document.querySelectorAll('.pi-toast:not([data-exiting])')]
      .some(node => node.textContent?.includes('已清空创作资料，已保留 1 篇定稿章节。'))).toBe(true))
    expect(liveActionButtons()).toHaveLength(0)
  })

  it('部分恢复失败在等待索引状态期间切换作品，不会把旧作品的失败错误通知弹到新作品', async () => {
    const base = invoke.getMockImplementation()!
    const missing = [
      { chapterNumber: 1, draftId: 10, status: 'recoverable' as const },
      { chapterNumber: 2, draftId: 20, status: 'recoverable' as const },
    ]
    let statusCalls = 0
    let releaseAfterRestoreStatus!: () => void
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:restore-final-chapters') {
        return {
          success: false,
          restored: 1,
          restoredDraftIds: [10],
          failed: [{ draftId: 20, chapterNumber: 2, error: 'KNOWLEDGE_BASE_UNWRITABLE' }],
          error: 'KNOWLEDGE_BASE_UNWRITABLE',
        }
      }
      if (channel === 'kb:get-vector-rebuild-status') {
        statusCalls += 1
        const status = { embeddingConfigured: true, canRebuild: true, totalChunks: 9, vectorlessCount: 2, activeVectorDimension: 768 }
        if (statusCalls === 2) {
          return new Promise(resolve => { releaseAfterRestoreStatus = () => resolve(status) })
        }
        return status
      }
      return base(channel, ...args)
    })
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => undefined)
    const successSpy = vi.spyOn(toast, 'success').mockImplementation(() => undefined)

    await renderPage()
    await vi.waitFor(() => expect(button('恢复定稿检索')).toBeTruthy())
    await click('恢复定稿检索')
    await vi.waitFor(() => expect(releaseAfterRestoreStatus).toBeTypeOf('function'))

    const next = { projectId: '灯塔', projectPath: 'C:/novels/lighthouse', leaseId: '另一次打开' }
    setActiveProjectSessionContext(next)
    await act(async () => useProjectStore.setState({ currentProject: project({ id: next.projectId, path: next.projectPath, sessionLease: next.leaseId }) }))

    await act(async () => releaseAfterRestoreStatus())
    await Promise.resolve()
    expect(errorSpy).not.toHaveBeenCalled()
    expect(successSpy).not.toHaveBeenCalled()
    expect([...document.querySelectorAll('.pi-toast:not([data-exiting]) button')].some(node => node.textContent?.trim() === '补全语义索引')).toBe(false)
    expect(button('重试第 2 章')).toBeUndefined()
  })

  it('非空冲突旧副本弹窗明示影响、执行中防关闭与互斥、成功后关窗消警并按检索模型状态提供一键补语义索引', async () => {
    const base = invoke.getMockImplementation()!
    let missing = [
      { chapterNumber: 2, draftId: 16, status: 'recoverable' as const },
      { chapterNumber: 3, draftId: 17, status: 'conflict' as const },
    ]
    let embeddingConfigured = true
    let vectorlessCount = 0
    let resolveSync!: () => void
    const resolveCalls: unknown[][] = []
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:read-protected-final-copy') return '旧副本手改批注：三号站台暗门。'
      if (channel === 'kb:resolve-protected-final-copy') {
        resolveCalls.push(args)
        return new Promise(resolve => {
          resolveSync = () => {
            missing = [{ chapterNumber: 2, draftId: 16, status: 'recoverable' }]
            vectorlessCount = 2
            resolve({
              success: true,
              backupDocId: 'backup-3',
              backupFileName: '第3章旧副本备份.txt',
            })
          }
        })
      }
      if (channel === 'kb:get-vector-rebuild-status') {
        return {
          embeddingConfigured,
          canRebuild: embeddingConfigured,
          totalChunks: 10,
          vectorlessCount,
          activeVectorDimension: embeddingConfigured ? 768 : 0,
        }
      }
      if (channel === 'kb:backfill-vectors') return { success: true, processed: 2, failed: 0 }
      return base(channel, ...args)
    })

    await renderPage()
    await vi.waitFor(() => expect(button('查看第 3 章旧副本')).toBeTruthy())
    await click('查看第 3 章旧副本')

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).toBeTruthy()
    expect(dialog.textContent).toContain('可将这份旧副本另存到「创作资料」书架（写作、审稿时会参考，不需要时可随时编辑或清空）')
    expect(dialog.textContent).toContain('原定稿正文不变。')
    expect(visibleWords()).not.toMatch(IMPLEMENTATION_TERMS)

    const syncBtn = button('另存为创作资料并覆盖同步')!
    expect(syncBtn).toBeTruthy()
    await act(async () => syncBtn.click())

    expect(button('同步中…')?.disabled).toBe(true)
    expect(button('关闭')?.disabled).toBe(true)
    expect(button('恢复定稿检索')?.disabled).toBe(true)
    expect(button('查看第 3 章旧副本')?.disabled).toBe(true)

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.querySelector('[role="dialog"]')).toBeTruthy()

    await act(async () => resolveSync())
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())
    await vi.waitFor(() => expect(button('查看第 3 章旧副本')).toBeUndefined())
    expect(resolveCalls).toEqual([[session.projectPath, 17, '旧副本手改批注：三号站台暗门。', session]])

    const toastAction = await vi.waitFor(() => {
      const btn = [...document.querySelectorAll<HTMLButtonElement>('.pi-toast:not([data-exiting]) button')]
        .find(node => node.textContent?.trim() === '补全语义索引')
      expect(btn).toBeTruthy()
      return btn!
    })
    expect(document.querySelector('.pi-toast:not([data-exiting])')?.textContent).toContain('已将旧副本另存为「第3章旧副本备份.txt」，并完成第 3 章定稿同步。')
    await act(async () => toastAction.click())
    await vi.waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === 'kb:backfill-vectors')).toHaveLength(1))

    embeddingConfigured = false
    missing = [{ chapterNumber: 4, draftId: 18, status: 'conflict' }]
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:read-protected-final-copy') return '第四章旧副本'
      if (channel === 'kb:resolve-protected-final-copy') {
        missing = []
        return { success: true, backupDocId: 'backup-4', backupFileName: '第4章旧副本备份.txt' }
      }
      if (channel === 'kb:get-vector-rebuild-status') {
        return { embeddingConfigured: false, canRebuild: false, totalChunks: 10, vectorlessCount: 4, activeVectorDimension: 0 }
      }
      return base(channel, ...args)
    })
    await click('刷新资料')
    await vi.waitFor(() => expect(button('查看第 4 章旧副本')).toBeTruthy())
    await click('查看第 4 章旧副本')
    await click('另存为创作资料并覆盖同步')
    await vi.waitFor(() => expect([...document.querySelectorAll('.pi-toast:not([data-exiting])')]
      .some(node => node.textContent?.includes('已将旧副本另存为「第4章旧副本备份.txt」，并完成第 4 章定稿同步。'))).toBe(true))
    expect([...document.querySelectorAll('.pi-toast:not([data-exiting]) button')].some(node => node.textContent?.trim() === '补全语义索引')).toBe(false)
  })

  it('纯空白冲突旧副本显示空副本说明与「覆盖同步定稿」按钮，alreadyResolved 幂等友好提示', async () => {
    const base = invoke.getMockImplementation()!
    let missing = [{ chapterNumber: 3, draftId: 17, status: 'conflict' as const }]
    let mode: 'empty' | 'already' = 'empty'
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:read-protected-final-copy') return '   \n  '
      if (channel === 'kb:resolve-protected-final-copy') {
        missing = []
        return mode === 'empty'
          ? { success: true, backupSkippedEmpty: true }
          : { success: true, alreadyResolved: true }
      }
      if (channel === 'kb:get-vector-rebuild-status') {
        return { embeddingConfigured: false, canRebuild: false, totalChunks: 9, vectorlessCount: 0, activeVectorDimension: 0 }
      }
      return base(channel, ...args)
    })
    const successSpy = vi.spyOn(toast, 'success').mockImplementation(() => undefined)
    const infoSpy = vi.spyOn(toast, 'info').mockImplementation(() => undefined)

    await renderPage()
    await vi.waitFor(() => expect(button('查看第 3 章旧副本')).toBeTruthy())
    await click('查看第 3 章旧副本')
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.textContent).toContain('这份旧副本内容为空，可直接用当前定稿重新同步第 3 章检索并消除告警。原定稿正文不变。')
    expect(button('覆盖同步定稿')).toBeTruthy()
    expect(button('另存为创作资料并覆盖同步')).toBeUndefined()

    await click('覆盖同步定稿')
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())
    await vi.waitFor(() => expect(successSpy).toHaveBeenCalledWith('已用当前定稿重新同步第 3 章检索。'))

    mode = 'already'
    missing = [{ chapterNumber: 3, draftId: 17, status: 'conflict' }]
    await click('刷新资料')
    await vi.waitFor(() => expect(button('查看第 3 章旧副本')).toBeTruthy())
    await click('查看第 3 章旧副本')
    await click('覆盖同步定稿')
    await vi.waitFor(() => expect(infoSpy).toHaveBeenCalledWith('第 3 章定稿已同步，无需重复处理。'))
  })

  it('冲突旧副本返回 KNOWLEDGE_BASE_COPY_CHANGED 时自动重读最新旧副本内容，切书后会话隔离不越界提示', async () => {
    const base = invoke.getMockImplementation()!
    const missing = [{ chapterNumber: 3, draftId: 17, status: 'conflict' as const }]
    let currentCopy = '初次打开看到的旧副本'
    let holdResolve = false
    let releaseResolve!: () => void
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:read-protected-final-copy') return currentCopy
      if (channel === 'kb:resolve-protected-final-copy') {
        if (holdResolve) {
          return new Promise(resolve => {
            releaseResolve = () => resolve({ success: true, backupDocId: 'b3', backupFileName: '第3章旧副本备份.txt' })
          })
        }
        currentCopy = '外部刚修改后的最新旧副本'
        return { success: false, error: 'KNOWLEDGE_BASE_COPY_CHANGED' }
      }
      return base(channel, ...args)
    })
    const warnSpy = vi.spyOn(toast, 'warning').mockImplementation(() => undefined)
    const successSpy = vi.spyOn(toast, 'success').mockImplementation(() => undefined)

    await renderPage()
    await vi.waitFor(() => expect(button('查看第 3 章旧副本')).toBeTruthy())
    await click('查看第 3 章旧副本')
    expect(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe('初次打开看到的旧副本')

    await click('另存为创作资料并覆盖同步')
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledWith('第 3 章旧副本已变化，已重新读取，请核对后再操作。'))
    await vi.waitFor(() => expect(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe('外部刚修改后的最新旧副本'))

    holdResolve = true
    await click('另存为创作资料并覆盖同步')
    await vi.waitFor(() => expect(releaseResolve).toBeTypeOf('function'))

    const next = { projectId: '灯塔', projectPath: 'C:/novels/lighthouse', leaseId: '另一次打开' }
    setActiveProjectSessionContext(next)
    await act(async () => useProjectStore.setState({ currentProject: project({ id: next.projectId, path: next.projectPath, sessionLease: next.leaseId }) }))
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    await act(async () => releaseResolve())
    await Promise.resolve()
    expect(successSpy).not.toHaveBeenCalled()
    expect([...document.querySelectorAll('.pi-toast:not([data-exiting]) button')].some(node => node.textContent?.trim() === '补全语义索引')).toBe(false)
  })

  it.each([
    ['reject', async (): Promise<unknown> => { throw new Error('KNOWLEDGE_BASE_UNWRITABLE') }],
    ['undefined', async (): Promise<unknown> => undefined],
  ] as const)('冲突旧副本返回 KNOWLEDGE_BASE_COPY_CHANGED 且重读失败（%s）时，不谎称已重读、给出错误提示并保持覆写按钮禁用', async (_kind, failRead) => {
    const base = invoke.getMockImplementation()!
    const missing = [{ chapterNumber: 3, draftId: 17, status: 'conflict' as const }]
    let readCount = 0
    let resolveCalls = 0
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:read-protected-final-copy') {
        readCount += 1
        if (readCount === 1) return '初次打开看到的旧副本'
        return failRead()
      }
      if (channel === 'kb:resolve-protected-final-copy') {
        resolveCalls += 1
        return { success: false, error: 'KNOWLEDGE_BASE_COPY_CHANGED' }
      }
      return base(channel, ...args)
    })
    const warnSpy = vi.spyOn(toast, 'warning').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => undefined)

    await renderPage()
    await vi.waitFor(() => expect(button('查看第 3 章旧副本')).toBeTruthy())
    await click('查看第 3 章旧副本')

    const syncButton = () => button('另存为创作资料并覆盖同步')!
    expect(syncButton().disabled).toBe(false)
    await click('另存为创作资料并覆盖同步')

    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1))
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errorSpy.mock.calls[0]?.[0]).toContain('第 3 章旧副本已变化')
    expect(errorSpy.mock.calls[0]?.[0]).not.toMatch(IMPLEMENTATION_TERMS)

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).toBeTruthy()
    expect(dialog.querySelector('.pi-notice[data-tone="danger"]')?.textContent).toContain('旧副本已变化，未能重新读取')
    expect(dialog.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('初次打开看到的旧副本')
    expect(syncButton().disabled).toBe(true)
    expect(button('关闭')?.disabled).toBe(false)

    await act(async () => syncButton().click())
    expect(resolveCalls).toBe(1)

    await click('关闭')
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())
  })

  it('英文界面下冲突旧副本重读失败显示英文错误且不启用覆写按钮', async () => {
    useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' })
    const base = invoke.getMockImplementation()!
    const missing = [{ chapterNumber: 3, draftId: 17, status: 'conflict' as const }]
    let readCount = 0
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:missing-final-chapters') return missing
      if (channel === 'kb:read-protected-final-copy') {
        readCount += 1
        if (readCount === 1) return 'Initial edited old copy'
        throw new Error('KNOWLEDGE_BASE_UNWRITABLE')
      }
      if (channel === 'kb:resolve-protected-final-copy') {
        return { success: false, error: 'KNOWLEDGE_BASE_COPY_CHANGED' }
      }
      return base(channel, ...args)
    })
    const warnSpy = vi.spyOn(toast, 'warning').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => undefined)

    await act(async () => root!.render(<StageKnowledge tabId={KB_TAB} />))
    await vi.waitFor(() => expect(button('View old copy of chapter 3')).toBeTruthy())
    await click('View old copy of chapter 3')
    await click('Save to planning material and sync')

    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1))
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errorSpy.mock.calls[0]?.[0]).toContain('could not be reloaded')
    expect(errorSpy.mock.calls[0]?.[0]).not.toMatch(/[A-Z]{3,}_|\p{Script=Han}/u)
    expect(errorSpy.mock.calls[0]?.[0]).not.toMatch(IMPLEMENTATION_TERMS)
    expect(button('Save to planning material and sync')?.disabled).toBe(true)
    expect(button('Close')?.disabled).toBe(false)
  })
})

describe('导入同名资料', () => {
  const imports = () => invoke.mock.calls.filter(([channel]) => channel === 'kb:import-planning-text').map(([, text, name, , replaces]) => [text, name, replaces])
  const opened = () => document.querySelector('[role="dialog"]')

  function configureGenerationModel() {
    useLLMStore.setState({
      loaded: true, defaultModelId: 'm1',
      models: [{
        id: 'm1', name: '夹具模型', provider: 'custom', protocol: 'openai', modelName: 'fixture',
        baseUrl: 'http://127.0.0.1:9', apiKey: '', temperature: 0.7, maxTokens: 4096, purposes: ['generation'],
      }],
    })
  }

  async function importWithoutConflict(files: Array<{ id: string; name: string; contentUnchanged?: true }>) {
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'dialog:select-knowledge-files') return files.map(file => ({ grantId: file.id, displayName: file.name }))
      if (channel === 'fs:grant-read-file') return { success: true, content: copies[String(args[0])] ?? '新内容' }
      if (channel === 'kb:import-planning-text') {
        const file = files.find(file => file.name === args[1])!
        return { success: true, docId: file.id, contentUnchanged: file.contentUnchanged }
      }
      if (channel === 'skills:list-user' || channel === 'skills:list-project') return []
      if (channel === 'fs:check-exists') return false
      return plain(channel, ...args)
    })
    await renderPage()
    await click('导入创作资料')
    await vi.waitFor(() => expect(imports()).toHaveLength(files.length))
  }

  const station = { id: 'station', name: '车站档案.md', contentUnchanged: true } as const
  const people = { id: 'people', name: '林舟人物小传.txt', contentUnchanged: true } as const
  const added = { id: 'new', name: '新资料.txt' }

  for (const configured of [true, false]) {
    it(`全部资料内容未变，${configured ? '有' : '没有'}生成模型时只提示一次，不询问提取角色卡`, async () => {
      if (configured) configureGenerationModel()
      const words = wordCollector()
      await importWithoutConflict([station, people])
      await vi.waitFor(() => expect(opened() || words.toasts.length).toBeTruthy())
      expect(opened()?.textContent).toBeUndefined()
      expect(words.toasts).toEqual(['资料已存在，内容没有变化。'])
      await vi.waitFor(() => expect(button('导入创作资料')?.disabled).toBe(false))
    })
  }

  for (const files of [[added], [added, station], [station, added], [{ id: station.id, name: station.name }]]) {
    it(`有新资料或旧版导入结果时仍询问提取角色卡（${files.map(file => file.name).join('、')}）`, async () => {
      configureGenerationModel()
      await importWithoutConflict(files)
      await vi.waitFor(() => expect(opened()?.textContent).toContain('把资料发给模型提取角色卡？'))
      await click('取消')
    })
  }

  async function importSameName(edited = false, importText: (fileName: string, replaces: Array<{ id: string }>) => unknown = (_fileName, replaces) =>
    ({ success: true, docId: 'imported', chunkCount: 1, replaced: replaces.map(({ id }) => id) })) {
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'dialog:select-knowledge-files') return [{ grantId: 'new', displayName: '新资料.txt' }, { grantId: 'same', displayName: '车站档案.md' }]
      if (channel === 'fs:grant-read-file') return { success: true, content: args[0] === 'same' ? '车站另一份档案' : '新的' }
      if (channel === 'kb:planning-import-conflicts') return [{ materialIndex: 1, fileName: '车站档案.md', documents: [{ id: 'station', contentHash: 'station-1', importedAt: '2026-12-15T06:03:00.000Z', edited }] }]
      if (channel === 'kb:import-planning-text') return importText(String(args[1]), args[3] as Array<{ id: string }>)
      if (channel === 'skills:list-user' || channel === 'skills:list-project') return []
      if (channel === 'fs:check-exists') return false
      return plain(channel, ...args)
    })
  }
  const startImport = async () => {
    await click('导入创作资料')
    await vi.waitFor(() => expect(opened()?.textContent).toContain('知识库里已有同名资料'))
  }

  it('默认按钮是两份都留：不带替换指令', async () => {
    await importSameName()
    await renderPage()
    await startImport()
    expect(opened()!.querySelector('.pi-btn--primary')?.textContent).toBe('两份都留')
    expect(opened()!.textContent).not.toContain('改过')
    await click('两份都留')
    await vi.waitFor(() => expect(imports()).toEqual([['新的', '新资料.txt', []], ['车站另一份档案', '车站档案.md', []]]))
  })

  it('替换旧的：只有撞名的那份带上旧资料的 id；正开着的旧资料收起，未保存的修改事先标出', async () => {
    await importSameName()
    await renderPage()
    await click(/车站档案/)
    await type(await editorArea(), `${copies.station}站台已封闭。`)
    await startImport()
    expect(opened()!.textContent).toContain('改过')
    expect(opened()!.textContent).toContain('无法恢复')
    await click('替换旧的')
    await vi.waitFor(() => expect(imports()).toEqual([['新的', '新资料.txt', []], ['车站另一份档案', '车站档案.md', [{ id: 'station', contentHash: 'station-1' }]]]))
    await vi.waitFor(() => expect(useEditorStore.getState().tabs.find(tab => tab.id === KB_TAB)?.knowledgeDraft?.docId ?? null).toBeNull())
  })

  it('两份都留时，正在改的旧资料和未保存的修改都还在', async () => {
    await importSameName()
    await renderPage()
    await click(/车站档案/)
    await type(await editorArea(), '改到一半')
    await startImport()
    await click('两份都留')
    await vi.waitFor(() => expect(imports()).toHaveLength(2))
    expect((await editorArea()).value).toBe('改到一半')
  })

  const openDraft = () => useEditorStore.getState().tabs.find(tab => tab.id === KB_TAB)?.knowledgeDraft

  it('旧资料没删成时，打开的副本和未保存的修改都留着，并告诉作者没替换', async () => {
    await importSameName(false, () => ({ success: true, docId: 'imported', chunkCount: 1, replaced: [] }))
    const shown = vi.spyOn(toast, 'warning').mockImplementation(() => '')
    await renderPage()
    await click(/车站档案/)
    await type(await editorArea(), '改到一半')
    await startImport()
    await click('替换旧的')
    await vi.waitFor(() => expect(shown).toHaveBeenCalledWith('没能替换「车站档案.md」，两份都留着。'))
    expect((await editorArea()).value).toBe('改到一半')
  })

  async function replaceWhileHeld() {
    let finish!: (result: unknown) => void
    await importSameName(false, fileName => fileName === '车站档案.md'
      ? new Promise(resolve => { finish = resolve })
      : { success: true, docId: 'imported', chunkCount: 1, replaced: [] })
    await renderPage()
    await click(/车站档案/)
    await editorArea()
    await startImport()
    await click('替换旧的')
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    return finish
  }

  it('替换进行中，正要被替换的那份不能改，离开再回来也一样；替换完就收起', async () => {
    const finish = await replaceWhileHeld()
    await vi.waitFor(async () => expect((await editorArea()).disabled).toBe(true))
    await act(async () => root!.render(null))
    await renderPage()
    expect((await editorArea()).disabled).toBe(true)
    await act(async () => finish({ success: true, docId: 'imported', chunkCount: 1, replaced: ['station'] }))
    await vi.waitFor(() => expect(openDraft()?.docId ?? null).toBeNull())
  })

  for (const [outcome, result] of [
    ['没替换成', { success: true, docId: 'imported', chunkCount: 1, replaced: [] }],
    ['导入失败', { success: false, error: 'KNOWLEDGE_BASE_OPERATION_FAILED' }],
  ] as const) {
    it(`替换进行中锁住的那份，${outcome}后恢复可改`, async () => {
      const finish = await replaceWhileHeld()
      await vi.waitFor(async () => expect((await editorArea()).disabled).toBe(true))
      await act(async () => finish(result))
      await vi.waitFor(async () => expect((await editorArea()).disabled).toBe(false))
    })
  }

  it('替换进行中，不在替换名单里的资料照常能改', async () => {
    const finish = await replaceWhileHeld()
    await click(/林舟人物小传/)
    await vi.waitFor(() => expect(openDraft()?.copy).toBeTruthy())
    expect((await editorArea()).disabled).toBe(false)
    await act(async () => finish({ success: true, docId: 'imported', chunkCount: 1, replaced: ['station'] }))
  })

  it('一批里后面的失败时，前面已替换的旧资料不再开着', async () => {
    await importSameName(false, fileName => fileName === '新资料.txt'
      ? { success: true, docId: 'imported', chunkCount: 1, replaced: ['station'] }
      : { success: false, error: 'KNOWLEDGE_BASE_OPERATION_FAILED' })
    await renderPage()
    await click(/车站档案/)
    await editorArea()
    await startImport()
    await click('替换旧的')
    await vi.waitFor(() => expect(button('导入创作资料')!.disabled).toBe(false))
    expect(openDraft()?.docId ?? null).toBeNull()
  })

  it('查同名还没回来就离开知识库页，按取消处理', async () => {
    await importSameName()
    const plain = invoke.getMockImplementation()!
    let answer!: () => void
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'kb:planning-import-conflicts') await new Promise<void>(resolve => { answer = resolve })
      return plain(channel, ...args)
    })
    await renderPage()
    await click('导入创作资料')
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'))
    await act(async () => root!.render(null))
    await act(async () => answer())
    await renderPage()
    expect(opened()).toBeNull()
    expect(imports()).toEqual([])
  })

  it('导入的内容和打开的旧资料相同时，重读它的检索状态', async () => {
    await importSameName(false, () => ({ success: true, docId: 'station', chunkCount: 1 }))
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:planning-import-conflicts' ? [] : plain(channel, ...args))
    await renderPage()
    await click(/车站档案/)
    await editorArea()
    const before = reads().length
    await click('导入创作资料')
    await vi.waitFor(() => expect(reads().length).toBeGreaterThan(before))
    expect(openDraft()?.docId).toBe('station')
  })

  for (const leave of ['取消', 'Escape']) {
    it(`用${leave}离开确认框：什么都不导入，还能再点导入`, async () => {
      await importSameName()
      await renderPage()
      await startImport()
      if (leave === 'Escape') await act(async () => { opened()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      else await click('取消')
      await vi.waitFor(() => expect(opened()).toBeNull())
      await vi.waitFor(() => expect(button('导入创作资料')!.disabled).toBe(false))
      expect(imports()).toEqual([])
    })
  }

  it('日文界面的导入时间用日文写法', async () => {
    await cdp().send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' })
    try {
      await importSameName(true)
      await renderPage()
      await act(async () => useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'ja-JP' }))
      await click('創作資料をインポート')
      await vi.waitFor(() => expect(opened()?.querySelector('li')?.textContent).toBe('车站档案.md12/15 14:03にインポート · 編集済み'))
    } finally {
      await cdp().send('Emulation.setTimezoneOverride', { timezoneId: '' })
    }
  })

  it('查同名失败时说明原因，什么都不导入，还能再点导入', async () => {
    await importSameName()
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:planning-import-conflicts'
      ? { success: false, error: 'PROJECT_STORAGE_PATH_UNSUPPORTED', errorCode: 'PROJECT_STORAGE_PATH_UNSUPPORTED' }
      : plain(channel, ...args))
    const shown = vi.spyOn(toast, 'error').mockImplementation(() => '')
    await renderPage()
    await click('导入创作资料')
    await vi.waitFor(() => expect(shown).toHaveBeenCalledWith(expect.stringContaining('文件夹路径太长')))
    expect(opened()).toBeNull()
    expect(imports()).toEqual([])
    expect(button('导入创作资料')!.disabled).toBe(false)
  })

  it('从备份恢复的旧资料没有导入时间，不显示假日期；不可恢复句使用朱色衬线样式', async () => {
    await importSameName(true)
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel, ...args) => channel === 'kb:planning-import-conflicts'
      ? [{ materialIndex: 1, fileName: '车站档案.md', documents: [{ id: 'station', contentHash: 'station-1', importedAt: '1970-01-01T00:00:00.000Z', edited: true }] }]
      : plain(channel, ...args))
    await renderPage()
    await startImport()
    expect(opened()!.querySelector('li')?.textContent).toBe('车站档案.md改过')
    expect(opened()!.querySelector('.pi-dialog-recover')?.textContent).toBe('替换后，旧的和里面的修改无法恢复。')
  })
})

describe('别处改了资料后知识库页重新读', () => {
  it('收到本次打开的 fileTree 刷新请求就重读资料列表；上次打开的请求不理会', async () => {
    const plain = invoke.getMockImplementation()!
    let added = false
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      const result = await plain(channel, ...args)
      return channel === 'kb:list-documents' && added
        ? [...(result as unknown[]), { id: 'keeper', fileName: '守塔人小传.txt', importedAt: '', chunkCount: 1, filePath: 'knowledge-copy:keeper', role: 'author-material' }]
        : result
    })
    await renderPage()
    added = true

    const earlierOpen = { ...session, leaseId: '上次打开' }
    await act(async () => globalEventBus.emit('REFRESH_RESOURCE', { resources: ['fileTree'], projectPath: session.projectPath, projectSession: earlierOpen }))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
    expect(button(/守塔人小传/)).toBeUndefined()

    await act(async () => globalEventBus.emit('REFRESH_RESOURCE', { resources: ['fileTree'], projectPath: session.projectPath, projectSession: session }))
    await vi.waitFor(() => expect(button(/守塔人小传/)).toBeTruthy())
  })
})

describe('常驻参考书档案（拆书参考书架，不受运行历史重启或 50 条截断影响）', () => {
  it('即使内存运行历史已清空且没有参考文档，也能在拆书参考书架打开参考书档案、核对专名、应用文风与删除档案', async () => {
    useWorkflowStore.setState({ activeRuns: [], history: [], globalLogs: [], waitingRuns: {} })
    const core: Record<string, unknown> = { genre: '都市', writingStyle: '', worldSetting: '' }
    let deleted = false
    const archiveSummary = {
      runId: 'persisted-archive-1',
      sourceTitle: '雪夜长歌',
      sourceDisplay: [{ displayName: '雪夜长歌.txt', mediaType: 'text/plain', size: 240 }],
      styleOnly: false,
      referenceIsolated: true,
      status: 'completed' as const,
      resumable: false,
      modules: ['style', 'global', 'blueprints'] as const,
      totalChapters: 24,
      completedChapters: 24,
      manifestWordCount: 72000,
      hasStyle: true,
      hasGlobal: true,
      hasBlueprints: true,
      hasKnowledge: false,
      blueprintCount: 1,
      characterCount: 1,
      createdAt: '2026-12-20 10:00:00',
      updatedAt: '2026-12-20 10:15:00',
      completedAt: '2026-12-20 10:15:00',
    }
    const archiveDetail = {
      summary: archiveSummary,
      writingStyle: '像沈砚那样用冷峻短句推进',
      core: { genre: '悬疑', worldSetting: '北境孤城' },
      characters: [{ name: '沈砚', role: 'protagonist', personality: '沉着寡言' }],
      blueprints: [{ chapterNumber: 1, title: '雪夜来信', keyEvents: '孤城封门', characters: ['沈砚'] }],
      leakCheckSource: {
        sourceTitle: '雪夜长歌',
        sourceFileNames: ['雪夜长歌.txt'],
        chapterTitles: ['第1章 雪夜来信'],
        sampleTexts: ['沈砚推开铁门。沈砚没有说话。'],
        characterNames: ['沈砚'],
      },
    }

    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-reference-archives') return deleted ? [] : [archiveSummary]
      if (channel === 'db:import-run-get-reference-archive') return deleted ? null : archiveDetail
      if (channel === 'db:import-run-delete-reference-archive') {
        deleted = true
        return { success: true, deleted: true }
      }
      if (channel === 'db:project-core-get') return { ...core }
      if (channel === 'db:project-core-update') {
        Object.assign(core, args[0] as Record<string, unknown>)
        return { success: true }
      }
      return plain(channel, ...args)
    })

    await renderPage()
    const refShelfButton = await vi.waitFor(() => {
      const btn = button(/拆书参考 1/)
      expect(btn).toBeTruthy()
      return btn!
    })
    await act(async () => refShelfButton.click())

    const archiveButton = await vi.waitFor(() => {
      const btn = host!.querySelector<HTMLButtonElement>('[data-testid="kb-reference-archive-persisted-archive-1"]')
      expect(btn).not.toBeNull()
      return btn!
    })
    await act(async () => archiveButton.click())

    await vi.waitFor(() => expect(host!.querySelector('[data-testid="kb-reference-archive-reader"]')).not.toBeNull())
    expect(host!.querySelector('[data-testid="style-leak-warning"]')?.textContent).toContain('沈砚')
    expect(host!.textContent).toContain('参考角色（1 位）')
    expect(host!.textContent).toContain('逐章细纲（1 章）')
    expect(core.writingStyle).toBe('')

    const editor = host!.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(editor, '用冷峻短句推进，收束干脆')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await vi.waitFor(() => expect(host!.querySelector('[data-testid="style-leak-warning"]')).toBeNull())

    const applyBtn = host!.querySelector<HTMLButtonElement>('button[aria-label*="文风"]')!
    await act(async () => applyBtn.click())
    await vi.waitFor(() => expect(core.writingStyle).toBe('用冷峻短句推进，收束干脆'))

    const deleteTrigger = [...host!.querySelectorAll('button')].find(btn => btn.textContent?.includes('删除档案'))!
    await act(async () => deleteTrigger.click())
    const confirmDelete = await vi.waitFor(() => {
      const btn = [...document.querySelectorAll('button')].find(item => item.textContent === '删除档案')
      expect(btn).toBeDefined()
      return btn!
    })
    await act(async () => confirmDelete.click())
    await vi.waitFor(() => expect(deleted).toBe(true))
    await vi.waitFor(() => expect(host!.querySelector('[data-testid="kb-reference-archive-persisted-archive-1"]')).toBeNull())
    expect(core.writingStyle).toBe('用冷峻短句推进，收束干脆')
  })

  it('从档案 A 切换到加载中或加载失败的档案 B 时，不会残留 A 的正文或删除按钮，也不会误删 B', async () => {
    const archiveA = {
      runId: 'archive-a',
      sourceTitle: '参考书甲',
      sourceDisplay: [{ displayName: '参考书甲.txt', mediaType: 'text/plain', size: 120 }],
      styleOnly: true,
      referenceIsolated: false,
      status: 'completed' as const,
      resumable: false,
      modules: ['style'] as const,
      totalChapters: 10,
      completedChapters: 10,
      manifestWordCount: 20000,
      hasStyle: true,
      hasGlobal: false,
      hasBlueprints: false,
      hasKnowledge: false,
      blueprintCount: 0,
      characterCount: 0,
      createdAt: '2026-12-20 10:00:00',
      updatedAt: '2026-12-20 10:05:00',
      completedAt: '2026-12-20 10:05:00',
    }
    const archiveB = {
      ...archiveA,
      runId: 'archive-b',
      sourceTitle: '参考书乙',
      sourceDisplay: [{ displayName: '参考书乙.txt', mediaType: 'text/plain', size: 120 }],
    }
    const detailA = {
      summary: archiveA,
      writingStyle: '参考书甲独有文风',
      core: {},
      characters: [],
      blueprints: [],
      leakCheckSource: { sourceTitle: '参考书甲', sourceFileNames: ['参考书甲.txt'], chapterTitles: [], sampleTexts: [], characterNames: [] },
    }
    let rejectB!: (error: Error) => void
    const deletedRunIds: string[] = []
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-reference-archives') return [archiveA, archiveB]
      if (channel === 'db:import-run-get-reference-archive') {
        if (args[0] === 'archive-a') return detailA
        if (args[0] === 'archive-b') return new Promise((_resolve, reject) => { rejectB = reject })
      }
      if (channel === 'db:import-run-delete-reference-archive') {
        deletedRunIds.push(String(args[0]))
        return { success: true, deleted: true }
      }
      if (channel === 'db:project-core-get') return { genre: '都市', writingStyle: '' }
      return plain(channel, ...args)
    })

    await renderPage()
    await click(/拆书参考 2/)
    const btnA = await vi.waitFor(() => {
      const btn = host!.querySelector<HTMLButtonElement>('[data-testid="kb-reference-archive-archive-a"]')
      expect(btn).not.toBeNull()
      return btn!
    })
    await act(async () => btnA.click())
    await vi.waitFor(() => expect(host!.textContent).toContain('参考书甲独有文风'))

    const btnB = host!.querySelector<HTMLButtonElement>('[data-testid="kb-reference-archive-archive-b"]')!
    await act(async () => btnB.click())
    await vi.waitFor(() => expect(host!.querySelector('[aria-label="资料原文"] [role="status"]')?.textContent).toBe('正在读取参考书档案…'))
    expect(host!.textContent).not.toContain('参考书甲独有文风')
    expect(host!.querySelector('[data-testid="kb-reference-archive-reader"]')).toBeNull()
    expect(button(/删除档案/)).toBeUndefined()
    expect(button(/应用到本书文风/)).toBeUndefined()

    await act(async () => rejectB(new Error('ARCHIVE_B_READ_FAILED')))
    await vi.waitFor(() => expect(host!.textContent).toContain('读取参考书档案失败'))
    expect(host!.textContent).not.toContain('参考书甲独有文风')
    expect(host!.querySelector('[data-testid="kb-reference-archive-reader"]')).toBeNull()
    expect(button(/删除档案/)).toBeUndefined()
    expect(button(/应用到本书文风/)).toBeUndefined()
    expect(deletedRunIds).toEqual([])

    let rejectDirectB!: (error: Error) => void
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get-reference-archive') {
        if (args[0] === 'archive-a') return detailA
        if (args[0] === 'archive-b') return new Promise((_resolve, reject) => { rejectDirectB = reject })
      }
      if (channel === 'db:project-core-get') return { genre: '都市', writingStyle: '' }
      return plain(channel, ...args)
    })
    await act(async () => root!.render(<ReferenceArchiveReader runId="archive-a" onDeleted={vi.fn()} />))
    await vi.waitFor(() => expect(host!.textContent).toContain('参考书甲独有文风'))
    await act(async () => root!.render(<ReferenceArchiveReader runId="archive-b" onDeleted={vi.fn()} />))
    expect(host!.textContent).not.toContain('参考书甲独有文风')
    expect(button(/删除档案/)).toBeUndefined()
    await act(async () => rejectDirectB(new Error('DIRECT_FAIL')))
    await vi.waitFor(() => expect(host!.textContent).toContain('读取参考书档案失败'))
    expect(button(/删除档案/)).toBeUndefined()
    expect(deletedRunIds).toEqual([])
  })

  it('编辑创作资料后确认放弃并切换到参考书档案时，清空未保存草稿、不弹二次空白确认、回切重载原稿且退出保存不落盘', async () => {
    const archiveA = {
      runId: 'archive-discard-a',
      sourceTitle: '归途笔记',
      sourceDisplay: [{ displayName: '归途笔记.txt', mediaType: 'text/plain', size: 120 }],
      styleOnly: true,
      referenceIsolated: false,
      status: 'completed' as const,
      resumable: false,
      modules: ['style'] as const,
      totalChapters: 6,
      completedChapters: 6,
      manifestWordCount: 12000,
      hasStyle: true,
      hasGlobal: false,
      hasBlueprints: false,
      hasKnowledge: false,
      blueprintCount: 0,
      characterCount: 0,
      createdAt: '2026-12-20 10:00:00',
      updatedAt: '2026-12-20 10:05:00',
      completedAt: '2026-12-20 10:05:00',
    }
    const archiveB = {
      ...archiveA,
      runId: 'archive-discard-b',
      sourceTitle: '白夜长街',
      sourceDisplay: [{ displayName: '白夜长街.txt', mediaType: 'text/plain', size: 120 }],
    }
    const detailFor = (summary: typeof archiveA) => ({
      summary,
      writingStyle: `${summary.sourceTitle}的文风`,
      core: {},
      characters: [],
      blueprints: [],
      leakCheckSource: { sourceTitle: summary.sourceTitle, sourceFileNames: [summary.sourceDisplay[0].displayName], chapterTitles: [], sampleTexts: [], characterNames: [] },
    })
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-reference-archives') return [archiveA, archiveB]
      if (channel === 'db:import-run-get-reference-archive') {
        return args[0] === 'archive-discard-b' ? detailFor(archiveB) : detailFor(archiveA)
      }
      if (channel === 'db:project-core-get') return { genre: '都市', writingStyle: '' }
      return plain(channel, ...args)
    })

    await renderPage()
    await click(/车站档案/)
    await type(await editorArea(), `${copies.station}这段要放弃的改动。`)
    expect(host!.textContent).toContain('有未保存的修改')

    await click(/拆书参考 2/)
    await act(async () => host!.querySelector<HTMLButtonElement>('[data-testid="kb-reference-archive-archive-discard-a"]')!.click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('「车站档案」的项目副本有未保存的修改')
    await click('放弃并切换')

    await vi.waitFor(() => expect(host!.textContent).toContain('归途笔记的文风'))
    expect(useEditorStore.getState().tabs.find(tab => tab.id === KB_TAB)?.knowledgeDraft).toEqual({ docId: null, copy: null, content: '' })

    await act(async () => host!.querySelector<HTMLButtonElement>('[data-testid="kb-reference-archive-archive-discard-b"]')!.click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await vi.waitFor(() => expect(host!.textContent).toContain('白夜长街的文风'))

    await act(async () => saveDirtyEditorChangesForExit(session.projectPath))
    expect(saves()).toEqual([])

    await click(/创作资料 3/)
    await click(/车站档案/)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await vi.waitFor(() => expect(document.querySelector('textarea')?.value).toBe(copies.station))
    expect(reads()).toEqual(['station', 'station'])
  })

  it('工作流历史已满 50 条后完成第 51 次只学文风导入时，已打开的知识库页仍自动刷新参考书档案列表', async () => {
    const makeHistoryRun = (index: number) => ({
      id: `import-run-${index}`,
      projectPath: session.projectPath,
      projectSession: session,
      writingLanguage: 'zh-CN' as const,
      uiLocale: 'zh-CN' as const,
      type: 'novel_import' as const,
      title: `只学文风（${index}）`,
      status: 'completed' as const,
      steps: [],
      currentStepIndex: 0,
      createdAt: `2026-12-20T10:${String(index).padStart(2, '0')}:00.000Z`,
      completedAt: `2026-12-20T10:${String(index).padStart(2, '0')}:30.000Z`,
    })
    const initialHistory = Array.from({ length: 50 }, (_, idx) => makeHistoryRun(50 - idx))
    useWorkflowStore.setState({ activeRuns: [], history: initialHistory, globalLogs: [], waitingRuns: {} })

    let hasFiftyFirst = false
    const archive51 = {
      runId: 'import-run-51',
      sourceTitle: '第五十一部参考书',
      sourceDisplay: [{ displayName: '第五十一部参考书.txt', mediaType: 'text/plain', size: 120 }],
      styleOnly: true,
      referenceIsolated: false,
      status: 'completed' as const,
      resumable: false,
      modules: ['style'] as const,
      totalChapters: 8,
      completedChapters: 8,
      manifestWordCount: 16000,
      hasStyle: true,
      hasGlobal: false,
      hasBlueprints: false,
      hasKnowledge: false,
      blueprintCount: 0,
      characterCount: 0,
      createdAt: '2026-12-20 11:00:00',
      updatedAt: '2026-12-20 11:01:00',
      completedAt: '2026-12-20 11:01:00',
    }
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-reference-archives') return hasFiftyFirst ? [archive51] : []
      return plain(channel, ...args)
    })

    await renderPage()
    expect(button(/拆书参考/)).toBeUndefined()

    hasFiftyFirst = true
    await act(async () => {
      useWorkflowStore.setState({
        history: [makeHistoryRun(51), ...initialHistory].slice(0, 50),
      })
    })

    await vi.waitFor(() => expect(button(/拆书参考 1/)).toBeTruthy())
    await click(/拆书参考 1/)
    expect(host!.querySelector('[data-testid="kb-reference-archive-import-run-51"]')?.textContent).toContain('第五十一部参考书')
  })

  it('知识库原生检索不可用时，仍独立加载并可查阅 SQLite 参考书档案，同时保留知识库错误提示', async () => {
    const styleArchive = {
      runId: 'archive-native-down',
      sourceTitle: '孤城夜雪',
      sourceDisplay: [{ displayName: '孤城夜雪.txt', mediaType: 'text/plain', size: 120 }],
      styleOnly: true,
      referenceIsolated: false,
      status: 'completed' as const,
      resumable: false,
      modules: ['style'] as const,
      totalChapters: 5,
      completedChapters: 5,
      manifestWordCount: 12000,
      hasStyle: true,
      hasGlobal: false,
      hasBlueprints: false,
      hasKnowledge: false,
      blueprintCount: 0,
      characterCount: 0,
      createdAt: '2026-12-20 12:00:00',
      updatedAt: '2026-12-20 12:01:00',
      completedAt: '2026-12-20 12:01:00',
    }
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'kb:list-documents') return { success: false, failure: { code: 'KNOWLEDGE_BASE_NATIVE_UNAVAILABLE' } }
      if (channel === 'kb:stats') return { success: false, failure: { code: 'KNOWLEDGE_BASE_NATIVE_UNAVAILABLE' } }
      if (channel === 'db:import-run-list-reference-archives') return [styleArchive]
      if (channel === 'db:import-run-get-reference-archive') {
        return {
          summary: styleArchive,
          writingStyle: '孤城夜雪克制白描文风',
          core: {},
          characters: [],
          blueprints: [],
          leakCheckSource: { sourceTitle: '孤城夜雪', sourceFileNames: ['孤城夜雪.txt'], chapterTitles: [], sampleTexts: [], characterNames: [] },
        }
      }
      if (channel === 'db:project-core-get') return { genre: '悬疑', writingStyle: '' }
      return plain(channel, ...args)
    })

    await act(async () => root!.render(<StageKnowledge tabId={KB_TAB} />))
    await vi.waitFor(() => expect(host!.textContent).toContain('读取知识库失败'))
    await vi.waitFor(() => expect(button(/拆书参考/)).toBeTruthy())
    await click(/拆书参考/)
    await act(async () => host!.querySelector<HTMLButtonElement>('[data-testid="kb-reference-archive-archive-native-down"]')!.click())
    await vi.waitFor(() => expect(host!.textContent).toContain('孤城夜雪克制白描文风'))
    expect(host!.textContent).toContain('读取知识库失败')
  })

  it('参考书档案页切换界面语言不重置文风草稿，追加写入后即便刷新失败也阻止重复追加，写入失败则允许重试', async () => {
    const archiveSummary = {
      runId: 'archive-append-guard',
      sourceTitle: '寒江独钓',
      sourceDisplay: [{ displayName: '寒江独钓.txt', mediaType: 'text/plain', size: 120 }],
      styleOnly: true,
      referenceIsolated: false,
      status: 'completed' as const,
      resumable: false,
      modules: ['style'] as const,
      totalChapters: 4,
      completedChapters: 4,
      manifestWordCount: 8000,
      hasStyle: true,
      hasGlobal: false,
      hasBlueprints: false,
      hasKnowledge: false,
      blueprintCount: 0,
      characterCount: 0,
      createdAt: '2026-12-20 12:00:00',
      updatedAt: '2026-12-20 12:01:00',
      completedAt: '2026-12-20 12:01:00',
    }
    let currentStyle = '作者原有文风'
    let failWriteOnce = true
    let failReloadAfterWrite = true
    let writeCalls = 0
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-reference-archives') return [archiveSummary]
      if (channel === 'db:import-run-get-reference-archive') {
        if (writeCalls > 0 && failReloadAfterWrite) {
          throw new Error('ARCHIVE_RELOAD_TEMPORARY_ERROR')
        }
        return {
          summary: archiveSummary,
          writingStyle: '短句白描，留白克制',
          core: {},
          characters: [],
          blueprints: [],
          leakCheckSource: { sourceTitle: '寒江独钓', sourceFileNames: ['寒江独钓.txt'], chapterTitles: [], sampleTexts: [], characterNames: [] },
        }
      }
      if (channel === 'db:project-core-get') return { genre: '都市', writingStyle: currentStyle }
      if (channel === 'db:project-core-update') {
        if (failWriteOnce) {
          failWriteOnce = false
          throw new Error('WRITE_TEMP_FAIL')
        }
        writeCalls += 1
        currentStyle = String((args[0] as { writingStyle?: string }).writingStyle ?? currentStyle)
        return { success: true }
      }
      return plain(channel, ...args)
    })

    await act(async () => root!.render(<ReferenceArchiveReader runId="archive-append-guard" onDeleted={vi.fn()} />))
    await vi.waitFor(() => expect(host!.querySelector('[data-testid="style-draft-editor"]')).toBeTruthy())

    const editor = host!.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')!
    await type(editor, '我手改后的参考文风')
    await click('追加到当前文风')

    await act(async () => useLocaleStore.setState({ locale: 'en-US', interfaceLocale: 'en-US' }))
    expect(host!.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')!.value).toBe('我手改后的参考文风')
    await act(async () => useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN' }))
    expect(host!.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')!.value).toBe('我手改后的参考文风')

    const applyBtn = () => host!.querySelector<HTMLButtonElement>('[aria-label="把「文风」应用到本书设定"]')!
    await act(async () => applyBtn().click())
    await vi.waitFor(() => expect(host!.textContent).toContain('操作未完成'))
    expect(writeCalls).toBe(0)
    expect(applyBtn().disabled).toBe(false)

    await act(async () => applyBtn().click())
    await vi.waitFor(() => expect(writeCalls).toBe(1))
    expect(currentStyle).toBe('作者原有文风\n\n我手改后的参考文风')
    expect(applyBtn().disabled).toBe(true)

    failReloadAfterWrite = false
    await type(host!.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')!, '再次修改后的文风')
    expect(applyBtn().disabled).toBe(false)
  })

  it('参考书档案页成功刷新带回外部改过的文风时，清除旧已应用标记，允许重新应用先前草稿', async () => {
    const archiveSummary = {
      runId: 'archive-reconcile-style',
      sourceTitle: '青崖风录',
      sourceDisplay: [{ displayName: '青崖风录.txt', mediaType: 'text/plain', size: 120 }],
      styleOnly: false,
      referenceIsolated: true,
      status: 'completed' as const,
      resumable: false,
      modules: ['style', 'global'] as const,
      totalChapters: 6,
      completedChapters: 6,
      manifestWordCount: 12000,
      hasStyle: true,
      hasGlobal: true,
      hasBlueprints: false,
      hasKnowledge: false,
      blueprintCount: 0,
      characterCount: 0,
      createdAt: '2026-12-20 12:00:00',
      updatedAt: '2026-12-20 12:01:00',
      completedAt: '2026-12-20 12:01:00',
    }
    const core: Record<string, string> = { genre: '都市', writingStyle: '原有作者文风' }
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-get-reference-archive') {
        return {
          summary: archiveSummary,
          writingStyle: '短句白描，收束干脆',
          core: { genre: '悬疑' },
          characters: [],
          blueprints: [],
          leakCheckSource: { sourceTitle: '青崖风录', sourceFileNames: ['青崖风录.txt'], chapterTitles: [], sampleTexts: [], characterNames: [] },
        }
      }
      if (channel === 'db:project-core-get') return { ...core }
      if (channel === 'db:project-core-update') {
        Object.assign(core, args[0] as Record<string, string>)
        return { success: true }
      }
      return plain(channel, ...args)
    })

    await act(async () => root!.render(<ReferenceArchiveReader runId="archive-reconcile-style" onDeleted={vi.fn()} />))
    await vi.waitFor(() => expect(host!.querySelector('[data-testid="style-draft-editor"]')).toBeTruthy())

    await click('追加到当前文风')
    const applyStyleBtn = () => host!.querySelector<HTMLButtonElement>('[aria-label="把「文风」应用到本书设定"]')!
    await act(async () => applyStyleBtn().click())
    await vi.waitFor(() => expect(core.writingStyle).toBe('原有作者文风\n\n短句白描，收束干脆'))
    await vi.waitFor(() => expect(applyStyleBtn().disabled).toBe(true))

    core.writingStyle = '作者在别处改回的全新文风'
    const copyGenreBtn = host!.querySelector<HTMLButtonElement>('[aria-label="把「类型」复制到本书设定"]')!
    await act(async () => copyGenreBtn.click())

    await vi.waitFor(() => expect(core.genre).toBe('悬疑'))
    await vi.waitFor(() => expect(applyStyleBtn().disabled).toBe(false))
  })

  it('参考书档案列表读取失败时保留「拆书参考」书架并展示原地错误提示，重试成功后恢复列表', async () => {
    const styleArchive = {
      runId: 'archive-retry-ok',
      sourceTitle: '旧巷微光',
      sourceDisplay: [{ displayName: '旧巷微光.txt', mediaType: 'text/plain', size: 120 }],
      styleOnly: true,
      referenceIsolated: false,
      status: 'completed' as const,
      resumable: false,
      modules: ['style'] as const,
      totalChapters: 5,
      completedChapters: 5,
      manifestWordCount: 10000,
      hasStyle: true,
      hasGlobal: false,
      hasBlueprints: false,
      hasKnowledge: false,
      blueprintCount: 0,
      characterCount: 0,
      createdAt: '2026-12-20 12:00:00',
      updatedAt: '2026-12-20 12:01:00',
      completedAt: '2026-12-20 12:01:00',
    }
    let failArchiveList = true
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-reference-archives') {
        if (failArchiveList) throw new Error('PROJECT_DATABASE_LOCKED')
        return [styleArchive]
      }
      return plain(channel, ...args)
    })

    await renderPage()
    const reader = () => host!.querySelector('[aria-label="资料原文"]')!
    await vi.waitFor(() => expect(reader().textContent).toContain('读取参考书档案失败'))
    const dangerNotice = reader().querySelector('.pi-notice[data-tone="danger"]')
    expect(dangerNotice).not.toBeNull()
    const shelves = () => [...host!.querySelectorAll('[aria-label="资料书架"] button')].map(option => option.textContent)
    expect(shelves()).toEqual(['创作资料 3', '定稿章节 1', '拆书参考'])

    await click('拆书参考')
    expect(host!.querySelector('.stage-kb-list')?.textContent).not.toContain('还没有参考书拆解档案')

    failArchiveList = false
    const retryBtn = dangerNotice!.querySelector<HTMLButtonElement>('button')!
    await act(async () => retryBtn.click())

    await vi.waitFor(() => expect(reader().querySelector('.pi-notice[data-tone="danger"]')).toBeNull())
    expect(shelves()).toEqual(['创作资料 3', '定稿章节 1', '拆书参考 1'])
    expect(host!.querySelector('[data-testid="kb-reference-archive-archive-retry-ok"]')?.textContent).toContain('旧巷微光')
  })

  it('参考书档案文风有未应用修改时，点击或键盘切换书架都保留档案与草稿，点开其他资料先弹出放弃确认', async () => {
    const styleArchive = {
      runId: 'archive-style-dirty',
      sourceTitle: '青灯夜语',
      sourceDisplay: [{ displayName: '青灯夜语.txt', mediaType: 'text/plain', size: 120 }],
      styleOnly: true,
      referenceIsolated: false,
      status: 'completed' as const,
      resumable: false,
      modules: ['style'] as const,
      totalChapters: 5,
      completedChapters: 5,
      manifestWordCount: 10000,
      hasStyle: true,
      hasGlobal: false,
      hasBlueprints: false,
      hasKnowledge: false,
      blueprintCount: 0,
      characterCount: 0,
      createdAt: '2026-12-20 12:00:00',
      updatedAt: '2026-12-20 12:01:00',
      completedAt: '2026-12-20 12:01:00',
    }
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-reference-archives') return [styleArchive]
      if (channel === 'db:import-run-get-reference-archive') {
        return {
          summary: styleArchive,
          writingStyle: '原本拆解出的克制白描',
          core: {},
          characters: [],
          blueprints: [],
          leakCheckSource: { sourceTitle: '青灯夜语', sourceFileNames: ['青灯夜语.txt'], chapterTitles: [], sampleTexts: [], characterNames: [] },
        }
      }
      if (channel === 'db:project-core-get') return { genre: '悬疑', writingStyle: '' }
      return plain(channel, ...args)
    })

    await renderPage()
    await click('拆书参考 1')
    await act(async () => host!.querySelector<HTMLButtonElement>('[data-testid="kb-reference-archive-archive-style-dirty"]')!.click())
    const styleEditor = await vi.waitFor(() => {
      const node = host!.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')
      expect(node).toBeTruthy()
      return node!
    })

    await click('创作资料 3')
    expect(host!.querySelector('[data-testid="kb-reference-archive-reader"]')).toBeNull()

    await click('拆书参考 1')
    await act(async () => host!.querySelector<HTMLButtonElement>('[data-testid="kb-reference-archive-archive-style-dirty"]')!.click())
    const reopenedEditor = await vi.waitFor(() => {
      const node = host!.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')
      expect(node).toBeTruthy()
      return node!
    })
    expect(reopenedEditor.value).toBe('原本拆解出的克制白描')
    await type(reopenedEditor, '我手改后的未应用文风')

    await click('创作资料 3')
    expect(host!.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')?.value).toBe('我手改后的未应用文风')

    const shelfRadios = () => [...host!.querySelectorAll<HTMLButtonElement>('[aria-label="资料书架"] button[role="radio"]')]
    await act(async () => {
      shelfRadios()[2]!.click()
    })
    await act(async () => {
      shelfRadios()[2]!.focus()
      shelfRadios()[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    })
    expect(shelfRadios()[1]!.getAttribute('aria-checked')).toBe('true')
    expect(host!.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')?.value).toBe('我手改后的未应用文风')

    await click('创作资料 3')
    await click(/车站档案/)
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain('放弃未应用的文风修改？'))
    await click('继续编辑')
    expect(host!.querySelector<HTMLTextAreaElement>('[data-testid="style-draft-editor"]')?.value).toBe('我手改后的未应用文风')

    await click(/车站档案/)
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain('放弃未应用的文风修改？'))
    await click('放弃并切换')
    await vi.waitFor(() => expect(host!.querySelector('[data-testid="kb-reference-archive-reader"]')).toBeNull())
    expect(styleEditor).toBeTruthy()
  })
})
