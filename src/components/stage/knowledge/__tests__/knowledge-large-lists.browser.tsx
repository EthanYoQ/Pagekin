import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { StoreApi } from 'zustand'

import '../../../../index.css'
import '../../../../styles/paper-ink/index.css'
import '../../stage.css'
import { copyLocale } from '../../../../i18n/core'
import type { ProjectData } from '../../../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { useEditorStore } from '../../../../stores/editor-store'
import { useKnowledgeRebuildStore } from '../../../../stores/knowledge-rebuild-store'
import { useLayoutStore } from '../../../../stores/layout-store'
import { useLLMStore } from '../../../../stores/llm-store'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useStageStore } from '../../../../stores/navigation/stage-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import { ReferenceArchiveReader } from '../ReferenceArchiveReader'
import StageKnowledge from '../StageKnowledge'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session = { projectId: '长卷测试', projectPath: 'C:/novels/long-scroll', leaseId: '长卷会话' }
const KB_TAB = `knowledge-base:${encodeURIComponent(session.projectPath)}`
const project = () => ({
  id: session.projectId,
  path: session.projectPath,
  sessionLease: session.leaseId,
  name: '长卷测试',
  novelConfig: {},
}) as unknown as ProjectData

function snapshot<T>(store: StoreApi<T>): () => void {
  const state = store.getState()
  return () => store.setState(state, true)
}

const restores = [
  useProjectStore,
  useLocaleStore,
  useLayoutStore,
  useEditorStore,
  useStageStore,
  useLLMStore,
  useWorkflowStore,
  useKnowledgeRebuildStore,
].map(store => snapshot(store as StoreApi<unknown>))

const PAGE_LANG = document.documentElement.lang
let root: Root | undefined
let host: HTMLDivElement | undefined
let invoke: ReturnType<typeof vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>>

function buildDocuments(role: 'author-material' | 'finalized-chapter', count: number, prefix: string) {
  return Array.from({ length: count }, (_, index) => {
    const num = index + 1
    return {
      id: `${prefix}-${num}`,
      fileName: role === 'finalized-chapter' ? `第${num}章 远山夜雪.txt` : `设定卷${num}.md`,
      importedAt: '',
      chunkCount: 2,
      filePath: `knowledge-copy:${prefix}-${num}`,
      role,
      ...(role === 'finalized-chapter' ? { finalizedChapter: num } : {}),
    }
  })
}

beforeEach(() => {
  const authorDocs = buildDocuments('author-material', 260, 'doc')
  const finalDocs = buildDocuments('finalized-chapter', 255, 'final')
  invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === 'kb:list-documents') return [...authorDocs, ...finalDocs]
    if (channel === 'kb:missing-final-chapters') return []
    if (channel === 'kb:stats') return { documentCount: 515, totalChunks: 1030, vectorDimension: 0 }
    if (channel === 'kb:get-vector-rebuild-status') {
      return { embeddingConfigured: false, canRebuild: false, totalChunks: 1030, vectorlessCount: 1030, activeVectorDimension: 0 }
    }
    if (channel === 'kb:read-document-copy') {
      const id = String(args[0])
      return { available: true, content: `资料正文：${id}`, contentHash: `hash-${id}`, edited: false, indexStatus: 'current' }
    }
    if (channel === 'kb:list-stale-documents') return ['doc-1', 'doc-105', 'doc-260']
    if (channel === 'db:import-run-list-reference-archives') return []
    if (channel === 'db:project-core-get') return { genre: '奇幻', writingStyle: '' }
    throw new Error(`未配置调用：${channel}`)
  })
  Object.defineProperty(window, 'aiNovelAPI', { configurable: true, value: { invoke, on: () => () => {} } })
  useProjectStore.setState({ currentProject: project() })
  useEditorStore.setState({
    tabs: [{ id: KB_TAB, name: '知识库', type: 'knowledge', projectKey: session.projectPath }],
    activeTabId: KB_TAB,
  })
  setActiveProjectSessionContext(session)
  useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' })
  host = document.createElement('div')
  host.className = 'paper-ink stage-shell'
  host.style.cssText = 'width: 1280px; height: 800px; display: flex'
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  setActiveProjectSessionContext(null)
  for (const restore of restores) restore()
  document.documentElement.lang = PAGE_LANG
  vi.restoreAllMocks()
})

const findButton = (name: string | RegExp) => [...host!.querySelectorAll('button')]
  .find(candidate => typeof name === 'string'
    ? candidate.textContent?.trim() === name || candidate.getAttribute('aria-label') === name
    : name.test(candidate.textContent ?? ''))

const clickButton = async (name: string | RegExp) => {
  const target = findButton(name)
  expect(target, String(name)).toBeTruthy()
  await act(async () => target!.click())
}

const renderedDocButtons = () => [...host!.querySelectorAll<HTMLButtonElement>('.stage-kb-list .stage-kb-doc')]

describe('知识库与参考书档案大体量长列表分批挂载（Issue #1614）', () => {
  it('超过 250 份资料时按 100 项渐进加载、精确标记失效条目并在切换书架后重置为首屏 100 项', async () => {
    await act(async () => root!.render(<StageKnowledge tabId={KB_TAB} />))
    await vi.waitFor(() => expect(renderedDocButtons()).toHaveLength(100))

    expect(renderedDocButtons()[0]?.textContent).toContain('设定卷1')
    expect(renderedDocButtons()[0]?.querySelector('.stage-kb-doc-stale')?.textContent).toContain('还查不到')
    expect(renderedDocButtons()[99]?.textContent).toContain('设定卷100')
    expect(findButton('加载更多（剩余 160 项）')).toBeTruthy()

    await act(async () => useLocaleStore.setState({ interfaceLocale: 'en-US', locale: copyLocale('en-US') }))
    expect(findButton('Show more (160 left)')).toBeTruthy()
    await act(async () => useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: copyLocale('ja-JP') }))
    expect(findButton('さらに表示（残り160件）')).toBeTruthy()
    await act(async () => useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' }))

    await clickButton('加载更多（剩余 160 项）')
    expect(renderedDocButtons()).toHaveLength(200)
    expect(renderedDocButtons()[104]?.textContent).toContain('设定卷105')
    expect(renderedDocButtons()[104]?.querySelector('.stage-kb-doc-stale')?.textContent).toContain('还查不到')
    expect(findButton('加载更多（剩余 60 项）')).toBeTruthy()

    await clickButton('加载更多（剩余 60 项）')
    expect(renderedDocButtons()).toHaveLength(260)
    expect(renderedDocButtons()[259]?.textContent).toContain('设定卷260')
    expect(renderedDocButtons()[259]?.querySelector('.stage-kb-doc-stale')?.textContent).toContain('还查不到')
    expect(host!.querySelector('.stage-kb-list-more')).toBeNull()

    await clickButton(/定稿章节 255/)
    expect(renderedDocButtons()).toHaveLength(100)
    expect(findButton('加载更多（剩余 155 项）')).toBeTruthy()

    await clickButton(/创作资料 260/)
    expect(renderedDocButtons()).toHaveLength(100)
    expect(findButton('加载更多（剩余 160 项）')).toBeTruthy()
  })

  it('selectedDocId 定位到第 225 项时自动扩展可见上限以挂载 aria-current 条目，点击前排条目不回缩列表', async () => {
    useEditorStore.setState({
      tabs: [{
        id: KB_TAB,
        name: '知识库',
        type: 'knowledge',
        projectKey: session.projectPath,
        knowledgeDraft: {
          docId: 'doc-225',
          copy: { available: true, content: '资料正文：doc-225', contentHash: 'hash-doc-225', edited: false, indexStatus: 'current' },
          content: '资料正文：doc-225',
        },
      }],
      activeTabId: KB_TAB,
    })

    await act(async () => root!.render(<StageKnowledge tabId={KB_TAB} />))
    await vi.waitFor(() => expect(renderedDocButtons()).toHaveLength(225))

    const currentItem = host!.querySelector<HTMLButtonElement>('.stage-kb-doc[aria-current="true"]')
    expect(currentItem?.textContent).toContain('设定卷225')
    expect(findButton('加载更多（剩余 35 项）')).toBeTruthy()

    await act(async () => renderedDocButtons()[4]!.click())
    await vi.waitFor(() => {
      expect(host!.querySelector<HTMLButtonElement>('.stage-kb-doc[aria-current="true"]')?.textContent).toContain('设定卷5')
    })
    expect(renderedDocButtons()).toHaveLength(225)
    expect(findButton('加载更多（剩余 35 项）')).toBeTruthy()

    await clickButton('加载更多（剩余 35 项）')
    expect(renderedDocButtons()).toHaveLength(260)
    expect(host!.querySelector('.stage-kb-list-more')).toBeNull()
  })

  it('ReferenceArchiveReader 默认折叠且零挂载内部长列表，展开后按 100 项分页加载并在切换档案时重置', async () => {
    const makeArchive = (runId: string, title: string, charCount: number, bpCount: number) => {
      const summary = {
        runId,
        sourceTitle: title,
        sourceDisplay: [{ displayName: `${title}.txt`, mediaType: 'text/plain', size: 102400 }],
        styleOnly: false,
        referenceIsolated: true,
        status: 'completed' as const,
        resumable: false,
        modules: ['style', 'global', 'blueprints'] as const,
        totalChapters: bpCount,
        completedChapters: bpCount,
        manifestWordCount: bpCount * 2100,
        hasStyle: true,
        hasGlobal: true,
        hasBlueprints: true,
        hasKnowledge: false,
        blueprintCount: bpCount,
        characterCount: charCount,
        createdAt: '2026-12-28 10:00:00',
        updatedAt: '2026-12-28 10:30:00',
        completedAt: '2026-12-28 10:30:00',
      }
      const detail = {
        summary,
        writingStyle: `${title}的克制白描文风`,
        core: { genre: '奇幻' },
        characters: Array.from({ length: charCount }, (_, index) => ({
          name: `角色${index + 1}`,
          role: 'supporting' as const,
          personality: `性格特质${index + 1}`,
        })),
        blueprints: Array.from({ length: bpCount }, (_, index) => ({
          chapterNumber: index + 1,
          title: `章名${index + 1}`,
          keyEvents: `关键冲突${index + 1}`,
          characters: ['角色1'],
        })),
        leakCheckSource: {
          sourceTitle: title,
          sourceFileNames: [`${title}.txt`],
          chapterTitles: ['第1章 章名1'],
          sampleTexts: ['寒风掠过孤城。'],
          characterNames: ['角色1'],
        },
      }
      return { summary, detail }
    }

    const large = makeArchive('archive-265', '雪原长卷', 135, 265)
    const second = makeArchive('archive-120', '铁道残章', 10, 120)
    const plain = invoke.getMockImplementation()!
    invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'db:import-run-list-reference-archives') return [large.summary, second.summary]
      if (channel === 'db:import-run-get-reference-archive') {
        return args[0] === 'archive-120' ? second.detail : large.detail
      }
      return plain(channel, ...args)
    })

    await act(async () => root!.render(<ReferenceArchiveReader runId="archive-265" onDeleted={vi.fn()} />))
    const bpDetails = () => host!.querySelector<HTMLDetailsElement>('[data-testid="kb-archive-blueprints"]')!
    const charDetails = () => host!.querySelector<HTMLDetailsElement>('[data-testid="kb-archive-characters"]')!

    await vi.waitFor(() => expect(bpDetails()).toBeTruthy())
    expect(bpDetails().open).toBe(false)
    expect(charDetails().open).toBe(false)
    expect(bpDetails().querySelectorAll('li')).toHaveLength(0)
    expect(charDetails().querySelectorAll('li')).toHaveLength(0)

    await act(async () => {
      bpDetails().querySelector('summary')!.click()
    })
    await vi.waitFor(() => expect(bpDetails().querySelectorAll('li')).toHaveLength(100))
    expect(bpDetails().open).toBe(true)
    expect(bpDetails().querySelector('li')?.textContent).toContain('第 1 章 章名1')
    expect(bpDetails().querySelectorAll('li')[99]?.textContent).toContain('第 100 章 章名100')
    expect(findButton('显示后 100 章（共 265 章）')).toBeTruthy()

    await act(async () => useLocaleStore.setState({ interfaceLocale: 'en-US', locale: copyLocale('en-US') }))
    expect(findButton('Show next 100 chapters (265 total)')).toBeTruthy()
    await act(async () => useLocaleStore.setState({ interfaceLocale: 'ja-JP', locale: copyLocale('ja-JP') }))
    expect(findButton('次の100章を表示（全265章）')).toBeTruthy()
    await act(async () => useLocaleStore.setState({ interfaceLocale: 'zh-CN', locale: 'zh-CN' }))

    await clickButton('显示后 100 章（共 265 章）')
    expect(bpDetails().querySelectorAll('li')).toHaveLength(200)
    expect(findButton('显示后 65 章（共 265 章）')).toBeTruthy()

    await clickButton('显示后 65 章（共 265 章）')
    expect(bpDetails().querySelectorAll('li')).toHaveLength(265)
    expect(bpDetails().querySelectorAll('li')[264]?.textContent).toContain('第 265 章 章名265')
    expect(bpDetails().querySelector('button')).toBeNull()

    await act(async () => {
      charDetails().querySelector('summary')!.click()
    })
    await vi.waitFor(() => expect(charDetails().querySelectorAll('li')).toHaveLength(100))
    expect(findButton('显示后 35 位（共 135 位）')).toBeTruthy()
    await clickButton('显示后 35 位（共 135 位）')
    expect(charDetails().querySelectorAll('li')).toHaveLength(135)
    expect(charDetails().querySelector('button')).toBeNull()

    await act(async () => root!.render(<ReferenceArchiveReader runId="archive-120" onDeleted={vi.fn()} />))
    await vi.waitFor(() => expect(host!.textContent).toContain('逐章细纲（120 章）'))
    expect(bpDetails().open).toBe(false)
    expect(charDetails().open).toBe(false)
    expect(bpDetails().querySelectorAll('li')).toHaveLength(0)
    expect(charDetails().querySelectorAll('li')).toHaveLength(0)

    await act(async () => {
      bpDetails().querySelector('summary')!.click()
    })
    await vi.waitFor(() => expect(bpDetails().querySelectorAll('li')).toHaveLength(100))
    expect(findButton('显示后 20 章（共 120 章）')).toBeTruthy()
  })
})
