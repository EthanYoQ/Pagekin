import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createHumanConfirmedReviewSnapshot,
  parseHumanConfirmedReviewSnapshot,
  serializeHumanConfirmedReviewSnapshot,
} from '../../../../shared/human-confirmed-review'
import type { ModelExecutionLeaseReceipt } from '../../../../shared/ipc-channels'
import { useEditorStore } from '../../../../stores/editor-store'
import { useProjectStore } from '../../../../stores/project-store'
import type { StepCallbacks, WorkflowContext } from '../../../../stores/workflow-store'
import type { CompletionPort } from '../../../generation/test-harness'
import { fakeRuntimeDependencies } from './workflow-generation-runtime.fixture'
import { ReviewRevisionRuntimeFixture } from './review-revision-runtime.fixture'
import { RefineFromReviewCommand as RuntimeRefineFromReviewCommand } from '../refine-from-review.command'
import type { CommandExecuteParams, WorkflowGenerationRuntimeDependencies } from '../base-command'
import { shown } from '../../../../i18n/__tests__/shown-locale'
import { getBuiltinPromptTemplate, type PromptTemplate } from '../../../prompt-templates'

const PROJECT_PATH = 'C:\\novels\\refine-constraints'
const CUSTOM_CONSTRAINT = '不要使用模板化转折。'
const CUSTOM_CONSTRAINT_KEY = 'expression_constraint_user_review_rule'
let opened = 0
let PROJECT_SESSION: Readonly<{ projectId: string; leaseId: string; projectPath: string }>
let mainFixture: ReviewRevisionRuntimeFixture

class RefineFromReviewCommand extends RuntimeRefineFromReviewCommand {
  private readonly fixtureSource: ConstructorParameters<typeof RuntimeRefineFromReviewCommand>[0]
  constructor(...args: ConstructorParameters<typeof RuntimeRefineFromReviewCommand>) {
    super(args[0], { createRuntime: (options, main) => mainFixture.wrap(args[1]!).createRuntime(options, main) })
    this.fixtureSource = args[0]
  }
  override execute(params: CommandExecuteParams) {
    mainFixture.selected = this.fixtureSource
    mainFixture.writingLanguage = params.context.writingLanguage ?? 'zh-CN'
    return super.execute(params)
  }
}

const CONFIRMED_SOURCE_DRAFT = Object.freeze({
  id: 1,
  chapterNumber: 1,
  version: 1,
  status: 'draft' as const,
  content: '原稿正文。'.repeat(250),
})

const CONFIRMED_REVIEW_CONTENT = (() => {
  const snapshot = createHumanConfirmedReviewSnapshot({
    sourceReviewId: 41,
    sourceDraft: CONFIRMED_SOURCE_DRAFT,
    summary: '审稿意见清单',
    authorGuidance: '保留开头的悬念。',
    items: [{
      category: '连续性',
      severity: 'error',
      description: '角色位置前后矛盾。',
      decision: 'apply',
      origin: 'ai',
    }],
  })
  if (!snapshot) throw new Error('test fixture must form a valid confirmation snapshot')
  return serializeHumanConfirmedReviewSnapshot(snapshot)
})()

const capabilityEvidence: ModelExecutionLeaseReceipt['capabilityEvidence'] = {
  source: {
    contextWindowTokens: 'unknown',
    maxOutputTokens: 'user-operational-cap',
    featureFlags: 'unknown',
  },
  subjectFingerprint: 'c'.repeat(64),
  contextWindowTokens: 32_768,
  maxOutputTokens: 8192,
  reasoning: null,
  structuredOutput: true,
  usage: null,
}

const customConstraint: PromptTemplate = {
  key: CUSTOM_CONSTRAINT_KEY,
  writingLanguage: 'zh-CN',
  name: '审稿修稿自定义约束',
  description: '',
  content: CUSTOM_CONSTRAINT,
  variables: {},
  enabled: true,
}

function workflowContext(): WorkflowContext {
  return {
    runId: 'refine-from-review-run',
    projectPath: PROJECT_PATH,
    projectSession: PROJECT_SESSION,
    writingLanguage: 'zh-CN',
    uiLocale: 'zh-CN',
    interfaceLocale: shown('zh-CN'),
    writingSkills: {},
    data: {},
    cancelled: false,
  }
}

function callbacks(): StepCallbacks {
  return { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn() }
}

function runtimeDependencies(completeWithLease: CompletionPort['complete']): WorkflowGenerationRuntimeDependencies {
  return fakeRuntimeDependencies(completeWithLease, capabilityEvidence)
}

function revisionIpc() {
  return vi.fn(async (channel: string) => {
    if (channel === 'db:draft-get-meta') {
      return { id: 1, chapterNumber: 1, version: 1, status: 'draft', source: 'write' }
    }
    if (channel === 'db:draft-get-full') return CONFIRMED_SOURCE_DRAFT
    if (channel === 'db:review-get-full') {
      return {
        id: 91,
        baseDraftId: 1,
        reviewIndex: 2,
        contentId: 7,
        createdAt: '2026-08-22T00:00:00.000Z',
        content: CONFIRMED_REVIEW_CONTENT,
        sourceDraft: parseHumanConfirmedReviewSnapshot(CONFIRMED_REVIEW_CONTENT)?.sourceDraft ?? null,
      }
    }
    if (channel === 'RevisionRepository.replacePending') return { success: true, id: 9, revisionIndex: 2 }
    throw new Error(`unexpected IPC: ${channel}`)
  })
}

beforeEach(() => {
  opened += 1
  PROJECT_SESSION = Object.freeze({
    projectId: 'refine-constraints',
    leaseId: `project-lease-refine-constraints-${opened}`,
    projectPath: PROJECT_PATH,
  })
  mainFixture = new ReviewRevisionRuntimeFixture(revisionIpc())
  vi.stubGlobal('window', {
    aiNovelAPI: {
      invoke: (channel: string, ...args: unknown[]) => (
        channel === 'prompt:load-global'
          ? Promise.resolve({ templates: [customConstraint], diagnostics: [] })
          : channel === 'fs:check-exists' && String(args[0]).endsWith('/.ai-novel/prompts')
            ? Promise.resolve(false)
            : mainFixture.invoke(channel, ...args)
      ),
    },
  })
  useProjectStore.setState({
    currentProject: {
      id: 'refine-constraints',
      name: 'Refine constraints',
      path: PROJECT_PATH,
      sessionLease: PROJECT_SESSION.leaseId,
      novelConfig: { globalGuidance: '', wordsPerChapter: 3000 },
    } as never,
  })
  useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useProjectStore.setState({ currentProject: null })
  useEditorStore.setState({ tabs: [], activeTabId: null, draftLedgers: {} })
})

describe('RefineFromReviewCommand expression constraints', () => {
  it('injects the constraint block into paragraph-replacement instructions before the JSON contract', async () => {
    const revision = '修订正文。'.repeat(250)
    const completeWithLease = vi.fn<CompletionPort['complete']>()
      .mockResolvedValue({
        content: JSON.stringify({ edits: [{ p: 1, op: 'replace', text: revision, for: [1] }] }),
        finishReason: 'stop',
      })
    const command = new RefineFromReviewCommand({
      draftPath: 'ai-novel://draft/1',
      draftContent: CONFIRMED_SOURCE_DRAFT.content,
      confirmedReviewContent: CONFIRMED_REVIEW_CONTENT,
      reviewSourceId: 91,
      chapterNumber: 1,
    }, runtimeDependencies(completeWithLease))

    await expect(command.execute({
      step: {},
      context: workflowContext(),
      callbacks: callbacks(),
    })).resolves.toBe(revision)

    const prompt = completeWithLease.mock.calls[0]?.[0].messages
      .map(message => message.content).join('\n') ?? ''
    expect(prompt).toContain('【表达约束】')
    expect(prompt).toContain(CUSTOM_CONSTRAINT)
    expect(prompt).toContain(getBuiltinPromptTemplate('expression_constraint_empty_summary', 'zh-CN')!.content)
    expect(prompt).toContain('约束只管理创作表达')
    expect(prompt.indexOf('【表达约束】')).toBeLessThan(prompt.indexOf('【标点与格式要求】'))
    expect(prompt.indexOf(CUSTOM_CONSTRAINT)).toBeLessThan(prompt.indexOf('【按段修稿任务合同】'))
    expect(prompt).toMatch(/【表达约束】[\s\S]*最终只返回一个完整 JSON 对象/)
  })
})
