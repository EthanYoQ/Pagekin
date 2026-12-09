import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useLLMStore } from '../../../stores/llm-store'
import { useProjectStore } from '../../../stores/project-store'
import { chapterWriteFormFromPrefill, launchChapterWrite } from '../../chapter-write-launch'

vi.mock('../../authoritative-chapter-sequence', () => ({ readWritableChapters: async () => ({ writable: [2] }) }))
vi.mock('../../workflow-guards', () => ({ guardChapterWriting: async () => ({ ok: true }) }))

const session = { projectId: 'novel', leaseId: 'lease', projectPath: 'C:/novel' }
const invoke = vi.fn()

beforeEach(() => {
  vi.stubGlobal('window', { aiNovelAPI: { invoke } })
  useProjectStore.setState({ currentProject: { id: session.projectId, path: session.projectPath, sessionLease: session.leaseId } as never })
  useLLMStore.setState({ models: [{ id: 'writer', purposes: ['generation'] } as never] })
})

afterEach(() => {
  vi.unstubAllGlobals()
  useProjectStore.setState({ currentProject: null })
  useLLMStore.setState({ models: [] })
})

it('写前一致性预检拿去和回执比对的蓝图带着已保存的衔接字段', async () => {
  const bridge = { startState: '林舟刚逃出地牢', mustAvoid: '不要揭示苏晚的身份' }
  const persisted = { chapterNumber: 2, title: '雨夜', role: '发展', purpose: '', keyEvents: '', characters: ['林舟'], suspenseHook: '', userGuidance: '', notes: '', ...bridge }
  invoke.mockImplementation(async (channel: string) => {
    if (channel === 'db:blueprint-get') return persisted
    if (channel === 'db:blueprint-relationship-hints') useProjectStore.setState({ currentProject: null })
    return []
  })
  const outcome = await launchChapterWrite({
    session, form: chapterWriteFormFromPrefill({ ...persisted, characters: '林舟' }, 2000), generationModelId: 'writer',
    wordsPerChapter: 2000, ignoreFindingsOnce: false, locale: 'zh-CN',
  })
  expect(outcome).toEqual({ kind: 'stale' })
  const hints = invoke.mock.calls.find(([channel]) => channel === 'db:blueprint-relationship-hints')
  expect(hints).toContainEqual([expect.objectContaining(bridge)])
})
