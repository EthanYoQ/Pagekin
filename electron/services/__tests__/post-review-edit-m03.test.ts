import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initializeLegacyBaselineSchema } from '../../migrations/baseline-schema'
import { CURRENT_DESKTOP_SCHEMA_VERSION, getDesktopMigrationRegistry } from '../../migrations/desktop-registry'
import { inspectM03ReviewCycles, verifyM03ReviewCycleById } from '../../migrations/m03-review-cycle'
import { migrateSchema } from '../../migrations/runner'
import { SqliteSchemaAdapter } from '../../migrations/sqlite-schema-adapter'
import { getProjectDb } from '../../database'
import { textHash } from '../../repositories/generation-run-repository'
import { DraftRepository } from '../../repositories/draft-repository'
import { RevisionRepository } from '../../repositories/revision-repository'
import { buildGenerationSourceBinding, rebuildGenerationSourceBinding } from '../generation-source-binding'
import { createMainGenerationOwner } from '../main-generation-owner'
import { ModelExecutionLeaseRegistry } from '../model-execution-lease'
import { readMainGenerationPolicy } from '../main-generation-plan'
import { sanitizePortableDatabase } from '../project-archive-service'
import type { GenerationRunServiceDependencies } from '../generation-run-service'
import { generationOutputContract, type BeginGenerationRequest } from '../../../src/shared/generation-owner-contract'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import { assessPostReviewDrift, formatPostReviewRefinePrompt } from '../../../src/shared/post-review-drift'
import { countDraftUnits } from '../../../src/shared/draft-units'

vi.mock('../../database', () => ({ getProjectDb: vi.fn(), getCurrentProjectPath: vi.fn(() => null) }))

const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
const cleanup: (() => void)[] = []

afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  vi.restoreAllMocks()
})

const DRAFT_A = [
  '林岚提着防风灯走进北塔，潮湿的石阶泛着青苔与冷光，远处港口的雾笛隔着海风隐约传来，塔身在夜色里显得格外孤寂。',
  '守塔人低声说：“钥匙一直在你父亲那里。”他随后把铜壶放到炭炉边，没有再看林岚一眼，只静静听着窗外拍岸的潮声。',
  '他想起母亲说过，这座车站在三十年前就该拆了。风声穿过走廊的缝隙，把墙上那张发黄的值班表吹得微微作响。',
].join('\n\n')

const DRAFT_B = DRAFT_A.replace(
  '他想起母亲说过，这座车站在三十年前就该拆了。',
  '他望着站牌上滑落的雨水，忽然觉得这座老站比记忆里更窄。',
)

const REVISED_B = DRAFT_B.replace('低声说', '缓缓开口')

const REVIEW_REPORT = JSON.stringify({
  summary: '两处待修意见',
  items: [
    { category: '前后矛盾', severity: 'error', description: '母亲早已离开。', quote: '他想起母亲说过，这座车站在三十年前就该拆了。' },
    { category: '节奏', severity: 'warning', description: '守塔人台词可更沉稳。', quote: '守塔人低声说：“钥匙一直在你父亲那里。”' },
  ],
})

const materialDecision = (prompt: string): NonNullable<BeginGenerationRequest['materialDecision']> => ({
  version: 1,
  verdict: 'admitted',
  promptHash: textHash(prompt),
  capacity: { maxInputUnits: 18_000, methodVersion: 'utf8-bytes-v1', admittedUnits: 0 },
  coverage: { required: 0, included: 0, complete: true },
  included: [],
  omitted: [],
})

describe('审稿后正文改动（B !== A）走 refine-draft 保持 M03 与便携导出完整（#1462）', () => {
  it('对 A 审稿建 M03 周期后，正文改写为 B 并经 refine-draft 修稿合并：M03 全验通过且便携清洗 0 省略', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'post-review-m03-'))
    const dbPath = path.join(root, 'project.db')
    const db = new Database(dbPath)
    vi.mocked(getProjectDb).mockReturnValue(db)
    db.transaction(() => initializeLegacyBaselineSchema(db))()
    migrateSchema(new SqliteSchemaAdapter(db), getDesktopMigrationRegistry(), CURRENT_DESKTOP_SCHEMA_VERSION)
    db.exec("INSERT INTO project_core(id,project_name,words_per_chapter) VALUES('main','审后修稿','200'); INSERT INTO blueprints(chapter_number,title) VALUES(1,'北塔');")
    db.prepare('INSERT INTO contents(id,body) VALUES(1,?)').run(DRAFT_A)
    db.prepare("INSERT INTO drafts_all(id,chapter_number,version,status,content_id,word_count) VALUES(1,1,1,'draft',1,?)").run(countDraftUnits(DRAFT_A))

    const model: ModelProfile = {
      id: 'synthetic',
      name: '合成模型',
      provider: 'openai',
      protocol: 'openai',
      modelName: 'gpt-4.1',
      apiKey: 'synthetic-key',
      baseUrl: 'https://api.openai.com/v1',
      temperature: 0.7,
      maxTokens: 2048,
      purposes: ['generation'],
      capabilities: { contextWindowTokens: 32768, maxOutputTokens: 2048, reasoning: false, structuredOutput: true, usage: true },
    }
    const deps = { db, projectStorageRoot: root, globalDataRoot: root, readBuiltinPrompt: () => '冻结提示词' }
    let replyText = REVIEW_REPORT
    const dispatch: GenerationRunServiceDependencies['dispatch'] = async (_request, options) => {
      options.onVisible({ kind: 'delta', text: replyText })
      return { finishReason: 'stop', usage: null }
    }
    const owner = createMainGenerationOwner({
      database: db,
      projectId: 'project-1462',
      epoch: 'epoch-1',
      assertCurrent: () => {},
      leases: new ModelExecutionLeaseRegistry({ loadModel: id => id === model.id ? model : null }),
      loadModel: id => id === model.id ? model : null,
      dispatch,
      onSnapshot: () => {},
      buildBinding: (selection, modelReceipt, policy) => buildGenerationSourceBinding(deps, {
        ...selection,
        projectId: 'project-1462',
        epoch: 'epoch-1',
        modelReceipt,
        policy,
        outputContract: generationOutputContract(selection),
      }).binding,
      rebuildBinding: (previous, modelReceipt) => rebuildGenerationSourceBinding(
        deps,
        previous,
        'epoch-1',
        modelReceipt,
        readMainGenerationPolicy(previous.sourceManifest.policy),
      ).binding,
    })
    cleanup.push(() => {
      owner.suspendForProjectClose()
      db.close()
      fs.rmSync(root, { recursive: true, force: true })
    })

    const reviewPrepared = owner.prepareReviewRevision({
      operation: 'review-chapter',
      draftId: 1,
      expectedDraft: { chapterNumber: 1, version: 1, status: 'draft', contentHash: textHash(DRAFT_A) },
      authorInputs: [],
      uiLocale: 'zh-CN',
    })
    const reviewBegin: BeginGenerationRequest = {
      operation: 'review-chapter',
      uiActionNonce: 'review-a',
      modelId: model.id,
      chapterNumber: 1,
      selectedDraftIds: [1],
      selectedFinalizedDraftIds: [],
      promptKeys: ['consistency_check'],
      skillStages: ['review'],
      output: 'structured-data',
      reviewRevisionContextId: reviewPrepared.contextId,
      authorInputs: [{ id: 'review-revision-context', text: JSON.stringify(reviewPrepared.context) }],
    }
    const reviewView = owner.begin(reviewBegin)
    owner.bindMaterialDecision(reviewView.handle, materialDecision('审稿提示'))
    const reviewExec = await owner.execute({
      handle: reviewView.handle,
      invocationNonce: 'req-review',
      task: { purpose: 'review-chapter', output: 'structured-data', messages: [{ role: 'user', content: '审稿提示' }] },
    })
    const reviewArtifact = reviewExec.run.artifacts.at(-1)!
    const reviewReceipt = owner.commitReview({
      contextId: reviewPrepared.contextId,
      handle: reviewView.handle,
      artifact: { artifactId: reviewArtifact.artifactId, revision: reviewArtifact.revision, textHash: reviewArtifact.textHash },
    })
    expect(reviewReceipt.kind).toBe('review')
    const cycleRow = db.prepare('SELECT cycle_id FROM review_cycles WHERE review_id=?').get(reviewReceipt.id) as { cycle_id: string }

    DraftRepository.updateContent(1, DRAFT_B, countDraftUnits(DRAFT_B))
    const drift = assessPostReviewDrift(DRAFT_A, DRAFT_B, [
      { id: 'ai-1', category: '前后矛盾', severity: 'error', description: '母亲早已离开。', quote: '他想起母亲说过，这座车站在三十年前就该拆了。', decision: 'apply', origin: 'ai' },
      { id: 'ai-2', category: '节奏', severity: 'warning', description: '守塔人台词可更沉稳。', quote: '守塔人低声说：“钥匙一直在你父亲那里。”', decision: 'apply', origin: 'ai' },
    ])
    expect(drift.survivingApplied.map(entry => entry.item.id)).toEqual(['ai-2'])

    const refinePrompt = formatPostReviewRefinePrompt({
      survivingItems: drift.survivingApplied,
      authorGuidance: '',
      writingLanguage: 'zh-CN',
    })
    replyText = REVISED_B
    const refinePrepared = owner.prepareReviewRevision({
      operation: 'refine-draft',
      draftId: 1,
      expectedDraft: { chapterNumber: 1, version: 1, status: 'draft', contentHash: textHash(DRAFT_B) },
      authorInputs: [
        { id: 'user-prompt', text: refinePrompt },
        { id: 'merged-guidance', text: '' },
      ],
      uiLocale: 'zh-CN',
    })
    const refineBegin: BeginGenerationRequest = {
      operation: 'refine-draft',
      uiActionNonce: 'refine-b',
      modelId: model.id,
      chapterNumber: 1,
      selectedDraftIds: [1],
      selectedFinalizedDraftIds: [],
      promptKeys: ['refine_chapter'],
      skillStages: ['refinement'],
      output: 'visible-text',
      reviewRevisionContextId: refinePrepared.contextId,
      authorInputs: [{ id: 'review-revision-context', text: JSON.stringify(refinePrepared.context) }],
    }
    const refineView = owner.begin(refineBegin)
    owner.bindMaterialDecision(refineView.handle, materialDecision('修稿提示'))
    const refineExec = await owner.execute({
      handle: refineView.handle,
      invocationNonce: 'req-refine',
      task: { purpose: 'refine-draft', output: 'visible-text', messages: [{ role: 'user', content: '修稿提示' }] },
    })
    const refineArtifact = refineExec.run.artifacts.at(-1)!
    const composition = owner.composeVisible(refineView.handle, [refineArtifact.artifactId], textHash(REVISED_B), 'visible-append-v1')
    const revisionReceipt = owner.commitRevision({
      contextId: refinePrepared.contextId,
      handle: refineView.handle,
      expectedCompositionHash: composition.textHash,
    })
    expect(revisionReceipt.kind).toBe('revision')
    expect(revisionReceipt.source.content).toBe(DRAFT_B)
    expect(revisionReceipt.content).toBe(REVISED_B)

    const merged = RevisionRepository.mergeIntoDraft({
      revisionId: revisionReceipt.id,
      targetDraftId: 1,
      expectedDraftContent: DRAFT_B,
      mergedContent: REVISED_B,
      wordCount: countDraftUnits(REVISED_B),
    }, db, 'project-1462')
    expect(merged.status).toBe('revised')

    expect(() => verifyM03ReviewCycleById(db, cycleRow.cycle_id)).not.toThrow()
    const inspection = inspectM03ReviewCycles(db)
    expect(inspection.structureOk).toBe(true)
    expect(inspection.unprovable).toEqual([])

    const portableCopy = path.join(root, 'portable.db')
    await db.backup(portableCopy)
    const sanitized = sanitizePortableDatabase(portableCopy)
    expect(sanitized.omittedReviewCycles).toEqual([])
  })
})
