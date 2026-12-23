import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelProfile, ProjectSessionContext } from '../../../src/shared/ipc-channels'
import type { MainGenerationRunHandle } from '../../../src/services/generation/generation-runtime'
import type { MaterialDecisionReceipt } from '../../../src/shared/generation-owner-contract'
import type { ReviewRevisionOperation } from '../../../src/shared/review-revision-generation'

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>
const mocks = vi.hoisted(() => ({ handlers: new Map<string, Handler>(), globalRoot: '', beforeUpgrade: false, legacyBinding: false,
  embedding: null as null | { protocol: 'openai'; model: { provider: string; baseUrl: string; modelName: string; apiKey: string } }, rerank: { kind: 'none', reason: 'not-configured' } as object }))
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler) } }))
vi.mock('../../services/app-data-locator', async importOriginal => ({ ...await importOriginal<typeof import('../../services/app-data-locator')>(), getGlobalDataRoot: () => mocks.globalRoot }))
vi.mock('../kb-controller', () => ({ getEmbeddingConfig: () => mocks.embedding, getRerankConfig: () => mocks.rerank }))
vi.mock('../../services/generation-source-binding', async importOriginal => {
  const actual = await importOriginal<typeof import('../../services/generation-source-binding')>()
  const legacyDeps = (deps: Parameters<typeof actual.buildGenerationSourceBinding>[0]) =>
    mocks.legacyBinding ? { ...deps, readBuiltinExpressionConstraints: undefined } : deps
  const withoutConstraintField = (result: ReturnType<typeof actual.buildGenerationSourceBinding>) => {
    if (mocks.legacyBinding) delete (result.binding.sourceManifest as Record<string, unknown>).expressionConstraints
    return result
  }
  return { ...actual, buildGenerationSourceBinding: (
    deps: Parameters<typeof actual.buildGenerationSourceBinding>[0],
    input: Parameters<typeof actual.buildGenerationSourceBinding>[1],
    verbatimModelName?: boolean) =>
      withoutConstraintField(actual.buildGenerationSourceBinding(legacyDeps(deps), input, verbatimModelName)),
    rebuildGenerationSourceBinding: (...args: Parameters<typeof actual.rebuildGenerationSourceBinding>) =>
      withoutConstraintField(actual.rebuildGenerationSourceBinding(legacyDeps(args[0]), args[1], args[2], args[3], args[4], args[5])) }
})
vi.mock('../../../src/shared/knowledge-query', async importOriginal => {
  const original = await importOriginal<typeof import('../../../src/shared/knowledge-query')>()
  return { ...original, reviewKnowledgeQuery: (materials: Parameters<typeof original.reviewKnowledgeQuery>[0]) =>
    mocks.beforeUpgrade ? null : original.reviewKnowledgeQuery(materials) }
})
import { promptCatalog, saveCustomPrompt, deleteCustomPrompt } from '../../../src/services/prompt-templates'
import { registerGenerationController } from '../generation-controller'
import { registerDatabaseController } from '../db-controller'
import { ModelExecutionLeaseRegistry } from '../../services/model-execution-lease'
import { knowledgeBaseLoader } from '../../services/knowledge-base-loader'
import { projectAccess } from '../../services/project-access'
import { closeProjectDatabase, createProjectDatabase, getProjectDb, initProjectDatabase } from '../../database'
import { DraftRepository } from '../../repositories/draft-repository'
import { FinalizationRepository } from '../../repositories/finalization-repository'
import { ReviewRepository } from '../../repositories/review-repository'
import { RevisionRepository } from '../../repositories/revision-repository'
import { GenerationRunRepository, textHash } from '../../repositories/generation-run-repository'
import { ReviewChapterCommand } from '../../../src/services/workflows/commands/review-chapter.command'
import { RefineDraftCommand } from '../../../src/services/workflows/commands/refine-draft.command'
import { RefineFromReviewCommand } from '../../../src/services/workflows/commands/refine-from-review.command'
import { ipc } from '../../../src/services/ipc-client'
import { createReviewRevisionRecoveryWorkflow } from '../../../src/services/workflows/review-revision-recovery-workflow'
import { createHumanConfirmedReviewSnapshot, serializeHumanConfirmedReviewSnapshot } from '../../../src/shared/human-confirmed-review'
import type { KnowledgeUse } from '../../../src/shared/knowledge-use'
import { useProjectStore } from '../../../src/stores/project-store'
import type { StepCallbacks, WorkflowContext } from '../../../src/stores/workflow-store'
import { shown } from '../../../src/i18n/__tests__/shown-locale'
import { displayedErrorMessage } from '../../../src/i18n/app-errors'

const CHAPTER = 3
const prose = (light: string) => Array.from({ length: 12 }, (_, index) => `林岚登上北塔第${index + 1}层，${light}照亮石阶，她记下墙上第${index + 1}道刻痕，又继续往上走。`).join('\n\n')
const SOURCE = prose('灯火'), REVISED = prose('月光')
const PATCH_REVISED = JSON.stringify({
  edits: REVISED.split('\n\n').map((text, index) => ({ p: index + 1, op: 'replace', text, for: [1] })),
})
const replyFor = (operation: ReviewRevisionOperation) => operation === 'review-chapter' ? REPORT : operation === 'refine-from-review' ? PATCH_REVISED : REVISED
const REPORT = JSON.stringify({ summary: '逐项核对', items: [{ category: '连贯性', severity: 'pass', description: '正文与计划相符。' }],
  goalReviews: [{ id: 'ch3:keyEvents:1', status: 'met', description: '已经登塔。', evidence: [{ quote: '灯火照亮石阶，她记下墙上第1道刻痕' }] }] })
const history = (chapter: number) => Array.from({ length: chapter === 1 ? 200 : 40 }, (_, index) => `第${chapter}章第${index + 1}段：陈伯守着南堤，把第${index + 1}根断绳收进木箱，天亮后交给渡口。`).join('\n\n')
const FERRY = ['渡口规矩.txt', '北塔的灯火由守塔人看管，逢初七不点灯，塔里只许摸黑走。'] as const
const model: ModelProfile = { id: 'fixture', name: '合成模型', provider: 'openai', protocol: 'openai', modelName: 'gpt-4.1',
  baseUrl: 'https://api.openai.com/v1', apiKey: 'synthetic-only', maxTokens: 4096, temperature: 0.7, purposes: ['generation'],
  capabilities: { contextWindowTokens: 13_000, maxOutputTokens: 4096, reasoning: false, structuredOutput: true, usage: true } }
const OPERATIONS: ReviewRevisionOperation[] = ['review-chapter', 'refine-draft', 'refine-from-review']
const stubs: Record<string, unknown> = { 'prompt:load-global': { templates: [], diagnostics: [] }, 'fs:check-exists': false, 'fs:list-dir': [] }
const sender = { isDestroyed: () => false, send: () => {} }
let root: string, session: ProjectSessionContext, handle: MainGenerationRunHandle | undefined
let replies: string[], requests: { messages: { role: string; content: string }[] }[], closeAt: string | undefined, appClosed: Promise<void>
let dispatchedTasks: { purpose?: string; expressionConstraintsText?: string }[], rendererConstraintFields: (string | undefined)[]
let beforeInvoke: (channel: string) => void
let callbacks: StepCallbacks, knowledgeUse: KnowledgeUse | undefined, urls: string[], saveAgain: () => Promise<unknown>

beforeAll(() => {
  registerGenerationController({ modelExecutionLeases: new ModelExecutionLeaseRegistry({ loadModel: () => model }), loadModel: () => model, rememberContextWindow: () => {} })
  registerDatabaseController()
})

function launchApp() {
  let closed = false, announceClosed = () => {}
  appClosed = new Promise(resolve => { announceClosed = resolve })
  replies = []; requests = []; urls = []; dispatchedTasks = []; rendererConstraintFields = []; closeAt = undefined; knowledgeUse = undefined; beforeInvoke = () => {}
  callbacks = { log: vi.fn(), setProgress: vi.fn(), appendText: vi.fn(), replaceText: vi.fn(), setKnowledgeUse: use => { knowledgeUse = use } }
  vi.stubGlobal('window', { aiNovelAPI: { on: () => () => {}, invoke: async (channel: string, ...args: unknown[]) => {
    if (closed || closeAt === channel) { closed = true; announceClosed(); return new Promise(() => {}) }
    if (channel in stubs) return stubs[channel]
    if (channel === 'prompt:save-global') {
      const template = args[0] as { key: string; writingLanguage: string }
      const target = globalPromptPath(template.key, template.writingLanguage)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, JSON.stringify(template, null, 2))
      return { success: true }
    }
    if (channel === 'prompt:delete-global') {
      fs.rmSync(globalPromptPath(args[0] as string, args[1] as string), { force: true })
      return { success: true }
    }
    if (channel === 'generation:execute') {
      const task = (args[0] as { task: { purpose?: string; expressionConstraintsText?: string } }).task
      rendererConstraintFields.push(task.expressionConstraintsText)
      if (mocks.legacyBinding) delete task.expressionConstraintsText
      dispatchedTasks.push({ ...task })
    }
    beforeInvoke(channel)
    if (channel.startsWith('review-revision:commit-')) saveAgain = () => mocks.handlers.get(channel)!({ sender }, ...args)
    const result = await mocks.handlers.get(channel)!({ sender }, ...args)
    if (channel === 'generation:begin' || channel === 'generation:bind-material-decision') handle = (result as { handle: MainGenerationRunHandle }).handle
    return result
  } } })
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    urls.push(String(url))
    if (!String(url).startsWith(model.baseUrl)) return { ok: false, status: 503, headers: new Headers(), text: async () => '' }
    requests.push(JSON.parse(init.body))
    return { ok: true, body: new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: replies.shift()! }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`))
      controller.close()
    } }) }
  })
}

function openProject(project: { projectId: string; rootPath: string }) {
  initProjectDatabase(project.rootPath)
  const lease = projectAccess.beginSession(project as Parameters<typeof projectAccess.beginSession>[0])
  session = { projectId: project.projectId, projectPath: project.rootPath, leaseId: lease.leaseId }
  useProjectStore.setState({ currentProject: { id: session.projectId, path: session.projectPath, sessionLease: session.leaseId,
    name: '合成小说', novelConfig: { writingLanguage: 'zh-CN', wordsPerChapter: 300 } } as never })
}

function reopenApp() {
  closeProjectDatabase(); projectAccess.invalidateCurrentSession()
  launchApp()
  openProject(projectAccess.probeExistingProject(session.projectPath) as { projectId: string; rootPath: string })
}

const context = (): WorkflowContext => ({ runId: crypto.randomUUID(), projectPath: session.projectPath, projectSession: session,
  writingLanguage: 'zh-CN', uiLocale: 'zh-CN', interfaceLocale: shown('zh-CN'), writingSkills: {}, generationModelId: model.id, cancelled: false, data: {} })
const draftId = () => getProjectDb()!.prepare("SELECT id FROM drafts_all WHERE chapter_number=? AND status='draft'").pluck().get(CHAPTER) as number
const manifest = () => new GenerationRunRepository().get(handle!.runId).binding.sourceManifest
const decision = () => manifest().materialDecision as MaterialDecisionReceipt
const sentPrompt = () => requests.at(-1)!.messages.find(message => message.role === 'user')!.content

async function importMaterial([fileName, content]: readonly [string, string]) {
  const kb = await knowledgeBaseLoader.load()
  const imported = await kb.importText(content, fileName, session.projectPath, 'openai', { provider: '', baseUrl: '', apiKey: '' }, 'author-material')
  expect(imported.success).toBe(true)
  return imported.docId!
}

async function commandFor(operation: ReviewRevisionOperation) {
  const id = draftId()
  const params = { draftPath: `ai-novel://draft/${id}`, draftContent: SOURCE, chapterNumber: CHAPTER,
    sourceDraft: { id, chapterNumber: CHAPTER, version: 1, status: 'draft' as const, contentRevision: 1 } }
  if (operation === 'review-chapter') return new ReviewChapterCommand({ ...params, reviewFocus: '看灯火写得对不对' })
  if (operation === 'refine-draft') return new RefineDraftCommand({ ...params, userRefinePrompt: '把登塔写得更紧凑' })
  replies = [REPORT]
  await new ReviewChapterCommand(params).execute({ step: {}, context: context(), callbacks })
  const sourceReviewId = getProjectDb()!.prepare('SELECT max(id) FROM reviews').pluck().get() as number
  const sourceDraft = { id, chapterNumber: CHAPTER, version: 1, status: 'draft' as const, content: SOURCE }
  const confirmedReviewContent = serializeHumanConfirmedReviewSnapshot(createHumanConfirmedReviewSnapshot({ sourceReviewId, sourceDraft, summary: '', authorGuidance: '',
    items: [{ category: '设定', severity: 'warning', description: '灯火和守塔人的规矩对不上', quote: '灯火照亮石阶，她记下墙上第1道刻痕', decision: 'apply', origin: 'ai' }] })!)
  const { id: reviewSourceId } = ReviewRepository.create({ baseDraftId: id, content: confirmedReviewContent, expectedSource: sourceDraft }, getProjectDb()!)
  return new RefineFromReviewCommand({ ...params, reviewSourceId, confirmedReviewContent })
}

async function stopAt(operation: ReviewRevisionOperation, channel: string, answers: string[] = []) {
  const command = await commandFor(operation)
  closeAt = channel; replies = answers
  await Promise.race([appClosed, command.execute({ step: {}, context: context(), callbacks }).then(() => { throw new Error('应当在中断点停下') })])
}

async function resume() {
  const workflow = await createReviewRevisionRecoveryWorkflow(session, handle!)
  const recovery = await ipc.invokeWithProjectSession(session, 'review-revision:read-recovery', { handle: handle! })
  replies = [replyFor(recovery.context.operation)]
  await workflow.steps[0]!.executor({} as never, context(), callbacks)
}

beforeEach(async () => {
  const cache = path.resolve('.runtime/.cache/t1312')
  fs.mkdirSync(cache, { recursive: true })
  root = fs.mkdtempSync(path.join(cache, 'r-'))
  mocks.globalRoot = path.join(root, 'global'); fs.mkdirSync(mocks.globalRoot)
  mocks.beforeUpgrade = false; mocks.legacyBinding = false; mocks.embedding = null; mocks.rerank = { kind: 'none', reason: 'not-configured' }
  handle = undefined
  launchApp()
  const project = projectAccess.createProject(root, '合成小说')
  createProjectDatabase(project.rootPath)
  openProject(project)
  const db = getProjectDb()!
  db.exec(`INSERT INTO project_core(id,project_name,global_guidance,words_per_chapter,worldbuilding) VALUES('main','合成小说','保留作者事实',300,'北塔共十二层。');
    INSERT INTO blueprints(chapter_number,title,role,purpose,key_events,characters) VALUES(1,'南堤','开端','起头','陈伯守堤','["陈伯"]'),(2,'渡口','发展','推进','断绳交给渡口','["陈伯"]'),
      (3,'北塔','发展','推进','林岚登上北塔','["林岚"]')`)
  for (const chapterNumber of [1, 2]) {
    const content = history(chapterNumber), id = DraftRepository.create({ chapterNumber, source: 'write', content, wordCount: content.length })
    FinalizationRepository.commit({ finalizationId: `定稿${chapterNumber}`, draftId: id, chapterNumber, chapterTitle: ['南堤', '渡口'][chapterNumber - 1]!, content,
      contentHash: textHash(content), contentRevision: 1, targetFileName: `第${chapterNumber}章.txt` })
  }
  DraftRepository.create({ chapterNumber: CHAPTER, source: 'write', content: SOURCE, wordCount: SOURCE.length })
})

afterEach(() => {
  closeProjectDatabase(); projectAccess.invalidateCurrentSession()
  useProjectStore.setState({ currentProject: null })
  vi.unstubAllGlobals(); vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

const PROMPTS: Record<ReviewRevisionOperation, string> = {
  'review-chapter': '1f96ace0e9145f716935658d5c13cbbcf6db02a2a394e563494494732a090814',
  'refine-draft': 'f68fbe6e8ba2ca5df2030a082fb1d7dd77c72b3ee7893e68624d2bb438cd66ac',
  'refine-from-review': 'c16eaf4487b38f28347a109ab8d35cc2c516fb513fd5c180adb5a56449494537',
}

const disabledConstraint = { key: 'expression_constraint_empty_summary', writingLanguage: 'zh-CN' as const,
  name: '避免空泛总结', description: '运行开始后才改的约束', variables: {}, enabled: false,
  content: '运行开始后才改的约束。' }
const globalPromptPath = (key: string, language: string) => path.join(mocks.globalRoot, 'prompts', `${key}.${language}.json`)
const constraintFile = () => globalPromptPath(disabledConstraint.key, 'zh-CN')

describe('升级前开出的审修运行，恢复后提示词一字不变（#1312）', () => {
  it('升级前清单没有约束字段；默认状态恢复也被现有来源变化保护挡下', async () => {
    const operation = 'refine-draft'
    mocks.beforeUpgrade = true
    mocks.legacyBinding = true
    await finish(operation)
    const preUpgradePrompt = sentPrompt()
    expect(preUpgradePrompt).toContain('【表达约束】')
    expect(rendererConstraintFields.at(-1)).toContain('【表达约束】')
    expect(dispatchedTasks.at(-1)).toMatchObject({ purpose: 'refine-draft' })
    expect(dispatchedTasks.at(-1)?.expressionConstraintsText).toBeUndefined()

    await stopAt(operation, 'generation:execute')
    expect(manifest().expressionConstraints).toBeUndefined()
    const before = savedCount()
    mocks.legacyBinding = false
    mocks.beforeUpgrade = false
    reopenApp()
    try {
      await expect(saveCustomPrompt(disabledConstraint)).resolves.toBe(true)
      expect(fs.existsSync(constraintFile())).toBe(true)
      const listing = await promptCatalog.list(undefined, 'zh-CN')
      expect(listing.prompts.find(item => item.template.key === disabledConstraint.key)).toMatchObject({
        source: 'global', template: { enabled: false, content: disabledConstraint.content } })

      const error = await resume().then(() => undefined, (caught: unknown) => caught)
      expect(displayedErrorMessage(shown('zh-CN'), error)).toBe('没有保存，原稿中途被改过。请打开当前稿再试。')
      expect(requests).toHaveLength(0)
      expect(dispatchedTasks).toHaveLength(0)
      expect(savedCount()).toBe(before)

      await expect(deleteCustomPrompt(disabledConstraint.key, 'zh-CN')).resolves.toBe(true)
      expect((await promptCatalog.list(undefined, 'zh-CN')).prompts.find(item => item.template.key === disabledConstraint.key))
        .toMatchObject({ source: 'builtin' })
      const restoredError = await resume().then(() => undefined, (caught: unknown) => caught)
      expect(displayedErrorMessage(shown('zh-CN'), restoredError)).toBe('没有保存，原稿中途被改过。请打开当前稿再试。')
      expect(requests).toHaveLength(0)
      expect(savedCount()).toBe(before)
      expect(manifest().expressionConstraints).toBeUndefined()
    } finally {
      mocks.legacyBinding = false
      if (fs.existsSync(constraintFile())) fs.rmSync(constraintFile())
    }
  })
  it.each(OPERATIONS.flatMap(operation => [[operation, '还没绑材料收据', 'generation:bind-material-decision'], [operation, '绑了收据还没发出', 'generation:execute']] as const))('%s，%s', async (operation, _kind, channel) => {
    await importMaterial(FERRY)
    mocks.beforeUpgrade = true
    await stopAt(operation, channel)
    expect(manifest().knowledgeSnapshot).toBeUndefined()
    expect(Boolean(manifest().materialDecision)).toBe(channel === 'generation:execute')

    mocks.beforeUpgrade = false
    reopenApp()
    await resume()

    expect(decision().omitted.map(item => [item.sourceId, item.reason])).toEqual([['finalized:1', 'budget']])
    expect(textHash(sentPrompt())).toBe(PROMPTS[operation])
  })
})

async function finish(operation: ReviewRevisionOperation) {
  const command = await commandFor(operation)
  replies = [replyFor(operation)]
  return command.execute({ step: {}, context: context(), callbacks })
}
const savedCount = () => getProjectDb()!.prepare('SELECT (SELECT count(*) FROM reviews) + (SELECT count(*) FROM revisions)').pluck().get() as number

describe.each(OPERATIONS)('%s 会查作者的创作资料（#1312）', operation => {
  it('查到的资料进提示词，侧页说得出用了哪份', async () => {
    await importMaterial(FERRY)
    await finish(operation)

    expect(sentPrompt()).toContain(FERRY[1])
    expect(knowledgeUse).toMatchObject({ kind: 'used', materials: [{ name: '渡口规矩', openings: [FERRY[1]] }], leftOut: 0 })
    expect(decision().included.filter(item => item.required).map(item => item.sourceId)).toEqual(expect.arrayContaining(['author:required', 'finalized:2']))
  })

  it('库里没有资料时，提示词和没接资料时一字不差', async () => {
    await finish(operation)

    expect(textHash(sentPrompt())).toBe(PROMPTS[operation])
    expect(knowledgeUse).toEqual({ kind: 'no-material' })
  })

  it('知识库查不成时照常做完，并说明没查成', async () => {
    fs.writeFileSync(path.join(session.projectPath, '.ai-novel', 'vectors.json'), '[]')
    await finish(operation)

    expect(knowledgeUse).toEqual({ kind: 'unavailable' })
    expect(textHash(sentPrompt())).toBe(PROMPTS[operation])
  })

  const commit = operation === 'review-chapter' ? 'review-revision:commit-review' : 'review-revision:commit-revision'
  const stopBeforeSaving = () => stopAt(operation, commit, [replyFor(operation)])

  it.each([['还没绑材料收据', 'generation:bind-material-decision'], ['绑了收据还没发出', 'generation:execute'], ['写完还没保存', commit]])(
    '%s就停下，途中删掉被用到的资料，点继续时作者看到资料有变动，不保存结果', async (_kind, channel) => {
      const documentId = await importMaterial(FERRY)
      await stopAt(operation, channel, [replyFor(operation)])
      reopenApp()
      const before = savedCount()
      await (await knowledgeBaseLoader.load()).removeDocument(documentId, session.projectPath)

      const error = await resume().then(() => undefined, (caught: unknown) => caught)
      expect(displayedErrorMessage(shown('zh-CN'), error)).toBe('没有保存，知识库资料有变动。请重新生成。')
      expect(requests).toHaveLength(0)
      expect(savedCount()).toBe(before)
    })

  it('写完还没保存就停下，重开后直接保存，保存前侧页已说明用了哪份', async () => {
    await importMaterial(FERRY)
    await stopBeforeSaving()
    reopenApp()
    const before = savedCount()
    let useAtSave: KnowledgeUse | undefined
    beforeInvoke = channel => { if (channel === commit) useAtSave = knowledgeUse }
    await resume()

    expect(requests).toHaveLength(0)
    expect(savedCount()).toBe(before + 1)
    expect(useAtSave).toEqual({ kind: 'used', materials: [{ name: '渡口规矩', openings: [FERRY[1]] }], leftOut: 0, staleDocuments: 0 })
    expect(callbacks.log).toHaveBeenCalledWith('  用了 1 段创作资料')
  })

  it('保存前原稿被改，资料没变，作者看到的是原稿变了', async () => {
    await importMaterial(FERRY)
    const command = await commandFor(operation), before = savedCount()
    replies = [replyFor(operation)]
    beforeInvoke = channel => {
      if (channel === commit) getProjectDb()!.prepare('UPDATE contents SET body=? WHERE id=(SELECT content_id FROM drafts_all WHERE id=?)').run('作者刚改过的原稿', draftId())
    }

    await expect(command.execute({ step: {}, context: context(), callbacks })).rejects.toMatchObject({ code: 'SOURCE_DRAFT_CHANGED',
      message: expect.stringMatching(/^源草稿在 AI (审稿|修稿)期间已变化/u) })
    expect(sentPrompt()).toContain(FERRY[1])
    expect(savedCount()).toBe(before)
  })

  it('途中导入别的资料，照常保存；存好以后再删，重复保存仍拿回同一份结果', async () => {
    const documentId = await importMaterial(FERRY)
    await stopBeforeSaving()
    reopenApp()
    const before = savedCount()
    await importMaterial(['街巷.txt', '集市往东第三条街，铺子天亮才开。'])
    await resume()
    expect(savedCount()).toBe(before + 1)

    await (await knowledgeBaseLoader.load()).removeDocument(documentId, session.projectPath)
    await expect(saveAgain()).resolves.toMatchObject({ success: true })
    expect(savedCount()).toBe(before + 1)
  })

  it.each([['还没绑材料收据', 'generation:bind-material-decision'], ['绑了收据还没发出', 'generation:execute']])('%s就停下，重开后按原来查到的资料接着做', async (_kind, channel) => {
    await importMaterial(FERRY)
    await stopAt(operation, channel)
    reopenApp()
    await importMaterial(['灯火.txt', '北塔的灯火换过三次灯芯。'])
    await resume()

    expect(sentPrompt()).toContain(FERRY[1])
    expect(sentPrompt()).not.toContain('换过三次灯芯')
    expect(knowledgeUse).toMatchObject({ kind: 'used', materials: [{ name: '渡口规矩' }] })
  })

  it('检索词和资料只发往作者配好的检索模型和重排服务', async () => {
    await importMaterial(FERRY)
    mocks.embedding = { protocol: 'openai', model: { provider: 'openai', baseUrl: 'https://retrieval.example/v1', modelName: 'bge', apiKey: 'synthetic-only' } }
    await finish(operation)

    expect(new Set(urls.map(url => new URL(url).origin))).toEqual(new Set(['https://retrieval.example', 'https://api.openai.com']))
    expect(sentPrompt()).toContain(FERRY[1])
  })
})

it('合并后的定向复验不查资料（#1312）', async () => {
  await importMaterial(FERRY)
  const id = draftId()
  const source = { id, chapterNumber: CHAPTER, version: 1, status: 'draft' as const, content: SOURCE }
  const params = { draftPath: `ai-novel://draft/${id}`, draftContent: SOURCE, chapterNumber: CHAPTER,
    sourceDraft: { id, chapterNumber: CHAPTER, version: 1, status: 'draft' as const, contentRevision: 1 } }
  const quote = '灯火照亮石阶，她记下墙上第1道刻痕'
  replies = [JSON.stringify({ ...JSON.parse(REPORT), goalReviews: [{ id: 'ch3:keyEvents:1', status: 'unmet', description: '还没到塔顶。', evidence: [{ quote }] }] })]
  await new ReviewChapterCommand(params).execute({ step: {}, context: context(), callbacks })
  const confirmedReviewContent = serializeHumanConfirmedReviewSnapshot(createHumanConfirmedReviewSnapshot({ sourceReviewId: 1, sourceDraft: source, summary: '', authorGuidance: '',
    items: [{ category: '本章目标', severity: 'error', description: '林岚登上北塔\n还没到塔顶。', quote, goalId: 'ch3:keyEvents:1', decision: 'apply', origin: 'ai' }] })!)
  const { id: reviewSourceId } = ReviewRepository.create({ baseDraftId: id, content: confirmedReviewContent, expectedSource: source }, getProjectDb()!)
  replies = [PATCH_REVISED]
  await new RefineFromReviewCommand({ ...params, reviewSourceId, confirmedReviewContent }).execute({ step: {}, context: context(), callbacks })
  RevisionRepository.mergeIntoDraft({ revisionId: 1, targetDraftId: id, expectedDraftContent: SOURCE, mergedContent: REVISED, wordCount: REVISED.length }, getProjectDb()!)
  const cycle = getProjectDb()!.prepare("SELECT cycle_id AS id, merged_hash AS mergedHash FROM review_cycles WHERE revision_status='merge-committed'").get() as { id: string; mergedHash: string }
  const finding = getProjectDb()!.prepare('SELECT finding_id AS findingId, target_id AS targetId FROM review_findings WHERE cycle_id=? AND target_id IS NOT NULL').get(cycle.id) as object
  replies = [JSON.stringify({ summary: '已经登顶。', items: [{ ...finding, resolved: true, evidenceQuote: '林岚登上北塔第12层', reason: '正文写到了塔顶。' }] })]
  await new ReviewChapterCommand({ ...params, draftContent: REVISED, sourceDraft: { ...params.sourceDraft, status: 'revised' },
    reviewCycleId: cycle.id, expectedMergedHash: cycle.mergedHash }).execute({ step: {}, context: context(), callbacks })

  expect(sentPrompt()).toContain('【一次性定向复核】')
  expect(sentPrompt()).not.toContain(FERRY[1])
  expect(manifest().knowledgeSnapshot).toBeUndefined()
  expect(knowledgeUse).toBeUndefined()
})
