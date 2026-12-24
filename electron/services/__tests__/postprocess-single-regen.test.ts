import { prepareCanonicalStorageFixture } from '../../../test/helpers/canonical-project-fixture'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMainGenerationOwner } from '../main-generation-owner'
import { ModelExecutionLeaseRegistry } from '../model-execution-lease'
import { readMainGenerationPolicy } from '../main-generation-plan'
import { buildGenerationSourceBinding, rebuildGenerationSourceBinding } from '../generation-source-binding'
import { FinalizationRepository } from '../../repositories/finalization-repository'
import { PostProcessRepository } from '../../repositories/post-process-repository'
import { SummaryRepository } from '../../repositories/summary-repository'
import { CharacterRosterRepository, commitCharacterIdentities, refreshCharacterIdentityProjection } from '../../repositories/character-roster-repository'
import { readFrozenCharacterSnapshot } from '../../repositories/finalized-character-state-helpers'
import { readCharacterContinuityNodes } from '../../repositories/character-continuity-repository'
import { commitAuthorCharacterRoster } from '../character-roster-author'
import { getProjectDb } from '../../database'
import { textHash } from '../../repositories/generation-run-repository'
import { generationOutputContract } from '../../../src/shared/generation-owner-contract'
import { CHARACTER_ROSTER_SCHEMA_VERSION } from '../../../src/shared/character-roster'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import type { GenerationRunServiceDependencies } from '../generation-run-service'
import type { MainGenerationExecuteReceipt } from '../../../src/services/generation/generation-runtime'
import type { FinalizationGenerationSlot } from '../../../src/shared/finalization-generation'
import type { FinalizedSourceIdentity } from '../../../src/shared/finalized-continuity'

vi.mock('../../database', async importOriginal => ({ ...await importOriginal<typeof import('../../database')>(), getProjectDb: vi.fn() }))
const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); vi.restoreAllMocks() })

const CHAPTER_PROSE = {
  1: '林岚走进北塔，握住青铜钥匙。沈砚站在石阶下守望。新来客秦川在门外驻足。',
  2: '林岚登上中庭，收起青铜钥匙。沈砚离开石阶前往西廊。',
  3: '林岚抵达塔顶，俯瞰群山。顾青在塔顶等候多时。',
} as const

function evidenceOf(content: string, snippet: string) {
  const start = content.indexOf(snippet)
  if (start < 0) throw new Error(`missing snippet: ${snippet}`)
  return { start, end: start + snippet.length, text: snippet }
}

function createBookFixture() {
  const base = path.resolve('.runtime/.cache/novel-quality-modernization/postprocess-single-regen-tests')
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'book-'))
  prepareCanonicalStorageFixture(root)
  const db = new Database(path.join(root, '.ai-novel', 'project.db'))
  vi.mocked(getProjectDb).mockReturnValue(db)

  db.exec(`
    INSERT INTO project_core(id, project_name) VALUES('main', '单步重算测试');
    INSERT INTO characters(name, role, character_id, identity_revision, static_provenance, cs_provenance)
      VALUES('林岚', 'protagonist', 'char-lan', 1, '{"kind":"author","source":{"projectId":"project","epoch":"epoch","sourceId":"seed","revision":1,"contentHash":"${'a'.repeat(64)}"}}', '{}');
    INSERT INTO characters(name, role, character_id, identity_revision, static_provenance, cs_provenance)
      VALUES('沈砚', 'supporting', 'char-shen', 1, '{"kind":"author","source":{"projectId":"project","epoch":"epoch","sourceId":"seed","revision":1,"contentHash":"${'a'.repeat(64)}"}}', '{}');
    INSERT INTO character_aliases(character_id, name, source_key, valid_from, valid_through)
      VALUES('char-lan', '林岚', 'author', 0, NULL), ('char-shen', '沈砚', 'author', 0, NULL);
    UPDATE character_identity_meta SET revision = 1 WHERE id = 'main';
  `)
  db.transaction(() => refreshCharacterIdentityProjection(db))()

  for (const chapterNumber of [1, 2, 3] as const) {
    db.prepare('INSERT INTO blueprints(chapter_number, title, characters) VALUES(?, ?, ?)').run(
      chapterNumber,
      `第${chapterNumber}章`,
      JSON.stringify(['林岚', '沈砚']),
    )
    db.prepare('INSERT INTO contents(id, body) VALUES(?, ?)').run(chapterNumber, '草稿初稿')
    db.prepare("INSERT INTO drafts_all(id, chapter_number, version, status, content_id, word_count) VALUES(?, ?, 1, 'draft', ?, 10)").run(
      chapterNumber,
      chapterNumber,
      chapterNumber,
    )
  }

  let nextReply: (() => string | Promise<string>) = () => '# 要点'
  const dispatchSpy = vi.fn<GenerationRunServiceDependencies['dispatch']>(async (_request, options) => {
    const out = await nextReply()
    options.onVisible({ kind: 'delta', text: out })
    return { finishReason: 'stop', usage: null }
  })

  const modelA: ModelProfile = {
    id: 'model-a', name: '模型 A', provider: 'openai', protocol: 'openai', modelName: 'gpt-4.1',
    apiKey: 'synthetic-key-a', baseUrl: 'https://api.openai.com/v1', temperature: 0.7, maxTokens: 2048, purposes: ['generation'],
    capabilities: { contextWindowTokens: 32768, maxOutputTokens: 2048, reasoning: false, structuredOutput: true, usage: true },
  }
  const modelB: ModelProfile = { ...modelA, id: 'model-b', name: '模型 B', modelName: 'gpt-4.1-mini' }
  const loadModel = (id: string) => id === 'model-a' ? modelA : id === 'model-b' ? modelB : null

  const deps = {
    db,
    projectStorageRoot: root,
    globalDataRoot: root,
    readBuiltinPrompt: (key: string) => JSON.stringify({
      key,
      systemRole: '定稿整理编辑',
      content: '章节：{{chapter_number}} {{chapter_title}}\n正文：{{chapter_content}}\n角色：{{existing_cards_json}}',
    }),
  }

  const owner = createMainGenerationOwner({
    database: db,
    projectId: 'project',
    epoch: 'epoch',
    assertCurrent: () => {},
    leases: new ModelExecutionLeaseRegistry({ loadModel }),
    loadModel,
    dispatch: dispatchSpy,
    buildBinding: (selection, modelReceipt, policy) => buildGenerationSourceBinding(deps, {
      ...selection, projectId: 'project', epoch: 'epoch', modelReceipt, policy, outputContract: generationOutputContract(selection),
    }).binding,
    rebuildBinding: (previous, modelReceipt) => rebuildGenerationSourceBinding(
      deps, previous, 'epoch', modelReceipt, readMainGenerationPolicy(previous.sourceManifest.policy),
    ).binding,
  })

  cleanup.push(() => {
    owner.suspendForProjectClose()
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const finalizeChapter = (chapterNumber: 1 | 2 | 3): FinalizedSourceIdentity => {
    const content = CHAPTER_PROSE[chapterNumber]
    const finalizationId = `finalized-${chapterNumber}`
    const contentHash = textHash(content)
    FinalizationRepository.commit({
      finalizationId,
      draftId: chapterNumber,
      chapterNumber,
      chapterTitle: `第${chapterNumber}章`,
      content,
      contentHash,
      contentRevision: 1,
      targetFileName: `第${chapterNumber}章.txt`,
    })
    const finalizedSource: FinalizedSourceIdentity = { draftId: chapterNumber, finalizationId, chapterNumber, contentHash }
    const runId = PostProcessRepository.createRun({
      triggerSourceType: 'chapter_finalize',
      triggerSourceId: String(chapterNumber),
      sourceLabel: `第${chapterNumber}章`,
      finalizedSource,
      steps: [
        { key: 'kb_import', label: '导入知识库', critical: true },
        { key: 'chapter_notes', label: '章节剧情要点', critical: true },
        { key: 'character_cards', label: '角色状态更新', critical: false },
      ],
    })
    for (const key of ['kb_import', 'chapter_notes', 'character_cards'] as const) {
      PostProcessRepository.markStepOk(runId, key)
    }
    return finalizedSource
  }

  const artifactOf = (receipt: MainGenerationExecuteReceipt) => {
    const artifact = (receipt.run.candidates ?? receipt.run.artifacts).at(-1)!
    return { artifactId: artifact.artifactId, revision: artifact.revision, textHash: artifact.textHash }
  }

  const runSlot = async (
    slot: FinalizationGenerationSlot,
    reply: string | (() => string | Promise<string>),
    options: { modelId?: string; refreshMode?: boolean; retryRunId?: string } = {},
  ) => {
    nextReply = typeof reply === 'function' ? reply : () => reply
    const recovery = owner.beginFinalizationGeneration({
      slot,
      modelId: options.modelId ?? 'model-a',
      ...(options.refreshMode !== undefined ? { refreshMode: options.refreshMode } : {}),
      ...(options.retryRunId ? { retryRunId: options.retryRunId } : {}),
    })
    const executed = await owner.executeFinalizationGeneration({ handle: recovery.view.handle })
    const effect = owner.commitFinalizationGeneration({ handle: recovery.view.handle, artifact: artifactOf(executed) })
    return { recovery, executed, effect }
  }

  return { db, owner, dispatchSpy, setReply: (fn: () => string | Promise<string>) => { nextReply = fn }, finalizeChapter, artifactOf, runSlot }
}

describe('ADR-0017 #1422 已定稿章节单步重新生成', () => {
  it('槽位链支持显式 refreshMode 独立开根、保留 latestInForce 与 latestRefresh 叠加态、耗尽根重试另开新根且绝不改动 post_process_runs', async () => {
    const f = createBookFixture()
    const source1 = f.finalizeChapter(1)
    const notesSlot: FinalizationGenerationSlot = { source: source1, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source: source1, stepKey: 'character_cards' }

    const initialNotes = await f.runSlot(notesSlot, '林岚走进北塔，握住青铜钥匙。')
    expect(initialNotes.effect).toMatchObject({ stepKey: 'chapter_notes', chapterNotes: '林岚走进北塔，握住青铜钥匙。' })

    const idempotentNotes = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'model-b' })
    expect(idempotentNotes.view.handle.runId).toBe(initialNotes.recovery.view.handle.runId)
    expect(idempotentNotes.effect).toEqual(initialNotes.effect)

    f.setReply(() => '不是合法JSON{{{')
    const initialCardsBegin = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'model-a' })
    expect(initialCardsBegin.view.handle.rootActionId).toBe(initialNotes.recovery.view.handle.rootActionId)
    await f.owner.executeFinalizationGeneration({ handle: initialCardsBegin.view.handle })

    const notesRefreshBegin = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'model-b', refreshMode: true })
    expect(notesRefreshBegin.context.refreshMode).toBe(true)
    expect(notesRefreshBegin.modelId).toBe('model-b')
    expect(notesRefreshBegin.view.handle.rootActionId).not.toBe(initialNotes.recovery.view.handle.rootActionId)

    f.setReply(() => { throw new Error('GENERATION_PROVIDER_FAILED') })
    const failedNotesExec = await f.owner.executeFinalizationGeneration({ handle: notesRefreshBegin.view.handle })
    expect(failedNotesExec.outcome.receipt.failureCode).toBe('GENERATION_PROVIDER_FAILED')

    const readAfterFailedNotesRefresh = f.owner.readFinalizationGeneration({ slot: notesSlot })
    expect(readAfterFailedNotesRefresh?.effect).toEqual(initialNotes.effect)
    expect(readAfterFailedNotesRefresh?.view.handle.runId).toBe(initialNotes.recovery.view.handle.runId)
    expect(readAfterFailedNotesRefresh?.latestRefresh).toMatchObject({
      modelId: 'model-b',
      state: 'failed',
      failureCode: 'GENERATION_PROVIDER_FAILED',
    })
    expect(readAfterFailedNotesRefresh?.latestRefresh?.view.handle.runId).toBe(notesRefreshBegin.view.handle.runId)

    const ppRun = PostProcessRepository.getLatestRun('chapter_finalize', '1')
    expect(ppRun?.allCriticalPassed).toBe(true)

    const normalCardsRetry = await f.runSlot(
      cardsSlot,
      JSON.stringify({
        updates: [{
          characterId: 'char-lan',
          currentState: { location: '北塔', recentEvents: '走进北塔' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
        }],
      }),
      { retryRunId: initialCardsBegin.view.handle.runId, modelId: 'model-a' },
    )
    expect(normalCardsRetry.recovery.context.refreshMode).toBeUndefined()
    expect(normalCardsRetry.recovery.view.handle.rootActionId).toBe(initialNotes.recovery.view.handle.rootActionId)

    f.setReply(() => '依然不是JSON{{{')
    const cardsRefresh1 = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'model-b', refreshMode: true })
    expect(cardsRefresh1.view.handle.rootActionId).not.toBe(normalCardsRetry.recovery.view.handle.rootActionId)
    await f.owner.executeFinalizationGeneration({ handle: cardsRefresh1.view.handle })
    const failedCardsRead = f.owner.readFinalizationGeneration({ slot: cardsSlot })
    expect(failedCardsRead?.effect).toEqual(normalCardsRetry.effect)
    expect(failedCardsRead?.latestRefresh).toMatchObject({
      state: 'failed',
      modelId: 'model-b',
    })

    const cardsRefresh2 = await f.runSlot(
      cardsSlot,
      JSON.stringify({
        updates: [{
          characterId: 'char-lan',
          currentState: { location: '北塔一层', recentEvents: '踏入北塔握住钥匙' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
        }],
      }),
      { retryRunId: cardsRefresh1.view.handle.runId, modelId: 'model-a' },
    )
    expect(cardsRefresh2.recovery.context.refreshMode).toBe(true)
    expect(cardsRefresh2.recovery.view.handle.rootActionId).not.toBe(cardsRefresh1.view.handle.rootActionId)
    expect(cardsRefresh2.recovery.modelId).toBe('model-a')
    expect(f.owner.readFinalizationGeneration({ slot: cardsSlot })?.latestRefresh).toBeUndefined()
    expect(f.owner.readFinalizationGeneration({ slot: cardsSlot })?.effect).toEqual(cardsRefresh2.effect)
  })

  it('活跃名册上下文分离：角色退场、改名、新增复用旧名后单刷 chapter_notes 与 character_cards，维护 preservedCharacterRefs、取消旧提议且保留 receipts 去重', async () => {
    const f = createBookFixture()
    const source1 = f.finalizeChapter(1)
    const notesSlot: FinalizationGenerationSlot = { source: source1, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source: source1, stepKey: 'character_cards' }

    const roster0 = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'author-protect-lan-items',
      expectedRevision: roster0.revision,
      expectedIdentityRevision: roster0.identityRevision!,
      stateEffectiveChapter: 1,
      entries: roster0.entries.map(entry => entry.characterId === 'char-lan'
        ? {
            ...entry,
            currentState: {
              location: '', powerLevel: '', physicalState: '', mentalState: '',
              keyItems: '作者钦定玉佩', recentEvents: '', updatedAtChapter: 1,
            },
          }
        : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await f.runSlot(notesSlot, '林岚走进北塔。沈砚站在石阶下守望。')
    const initialCards = await f.runSlot(
      cardsSlot,
      JSON.stringify({
        updates: [
          {
            characterId: 'char-lan',
            currentState: { keyItems: '青铜钥匙', recentEvents: '握住青铜钥匙' },
            evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
          },
          {
            name: '秦川',
            currentState: { location: '北塔门外', recentEvents: '在门外驻足' },
            evidence: evidenceOf(CHAPTER_PROSE[1], '新来客秦川在门外驻足。'),
          },
        ],
      }),
    )
    expect(initialCards.effect.stepKey).toBe('character_cards')
    if (initialCards.effect.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
    const oldProposalBatchId = initialCards.effect.proposalBatchId
    expect(oldProposalBatchId).toBeTruthy()
    expect(initialCards.effect.candidates).toHaveLength(1)

    const pendingCandidate = SummaryRepository.listPendingFinalizedCharacterStateCandidates(f.db)[0]!
    const fullCandidate = SummaryRepository.readPendingFinalizedCharacterStateCandidate(1, pendingCandidate.candidateKey, f.db)
    SummaryRepository.decideFinalizedCharacterStateCandidate({
      draftId: 1,
      candidateKey: fullCandidate.candidateKey,
      characterId: 'char-lan',
      field: 'keyItems',
      expectedFieldRevision: fullCandidate.expectedFieldRevision,
      expectedFieldValueHash: fullCandidate.expectedFieldValueHash,
      operationId: 'decline-bronze-key-once',
      decision: 'decline',
    }, f.db)

    const roster1 = CharacterRosterRepository.read(f.db)
    const lanEntry = roster1.entries.find(item => item.characterId === 'char-lan')!
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'retire-shen-rename-lan-add-new-shen',
      expectedRevision: roster1.revision,
      expectedIdentityRevision: roster1.identityRevision!,
      renames: [{ characterId: 'char-lan', originalName: '林岚', newName: '林昭' }],
      entries: [
        { ...lanEntry, name: '林昭', aliases: ['阿昭'] },
        {
          characterId: 'draft:11111111-1111-4111-8111-111111111111',
          name: '沈砚',
          role: 'supporting',
          gender: '', age: '', appearance: '', personality: '', background: '', abilities: '', motivation: '', arc: '', notes: '',
          relationships: [],
        },
      ],
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    const afterRoster1 = CharacterRosterRepository.read(f.db)
    commitCharacterIdentities(f.db, {
      approval: {
        operationId: 'add-secondary-alias-azhao',
        expectedRevision: afterRoster1.identityRevision!,
        action: 'author-edit',
        source: {
          kind: 'author',
          source: {
            projectId: 'project',
            epoch: 'epoch',
            sourceId: 'alias-edit',
            revision: afterRoster1.identityRevision!,
            contentHash: 'b'.repeat(64),
          },
        },
      },
      changes: [{ characterId: 'char-lan', fields: {}, aliases: ['阿昭'] }],
      creations: [],
      retireIds: [],
      relationships: [],
      resolutions: [],
    }, () => true)
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    f.db.prepare('UPDATE blueprints SET notes=? WHERE chapter_number=1').run('作者手改过的第一章蓝图要点')
    const generationBeforeNotesRefresh = f.db.prepare("SELECT generation FROM continuity_projection_meta WHERE id='main'").pluck().get()

    const refreshedCardsFirst = await f.runSlot(
      cardsSlot,
      JSON.stringify({
        updates: [
          {
            characterId: 'char-lan',
            currentState: { keyItems: '青铜钥匙', location: '北塔大厅', recentEvents: '林昭握住钥匙' },
            evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
          },
        ],
      }),
      { refreshMode: true, modelId: 'model-b' },
    )
    expect(refreshedCardsFirst.recovery.context.identity.characters.map(c => c.displayNameSnapshot)).toEqual(
      expect.arrayContaining(['林昭', '沈砚']),
    )
    expect(refreshedCardsFirst.recovery.context.identity.characters.some(c => c.characterId === 'char-shen')).toBe(false)
    expect(refreshedCardsFirst.recovery.context.identity.characters.find(c => c.characterId === 'char-lan')?.aliases).toContain('阿昭')

    const frozenAfterCardsRefresh = readFrozenCharacterSnapshot(f.db, source1)!
    expect(frozenAfterCardsRefresh.characters.some(c => c.characterId === 'char-shen')).toBe(false)
    expect(frozenAfterCardsRefresh.preservedCharacterRefs).toEqual(
      expect.arrayContaining([
        { characterId: 'char-lan', displayNameSnapshot: '林岚' },
        { characterId: 'char-shen', displayNameSnapshot: '沈砚' },
      ]),
    )
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'current' })

    const oldProposalRow = f.db.prepare('SELECT raw_value FROM character_identity_proposals WHERE proposal_id=?').get(oldProposalBatchId!) as { raw_value: string } | undefined
    expect(oldProposalRow).toBeDefined()
    expect(JSON.parse(oldProposalRow!.raw_value).batch.status).toBe('cancelled')
    expect(f.owner.characterProposals.listPendingFinalized()).toEqual([])

    expect(SummaryRepository.listPendingFinalizedCharacterStateCandidates(f.db)).toEqual([])

    const refreshedNotes = await f.runSlot(
      notesSlot,
      '林岚走进北塔，握住青铜钥匙。沈砚站在石阶下守望。',
      { refreshMode: true, modelId: 'model-b' },
    )
    expect(refreshedNotes.effect).toMatchObject({ stepKey: 'chapter_notes', blueprintUpdated: false })
    expect(f.db.prepare('SELECT notes FROM blueprints WHERE chapter_number=1').pluck().get()).toBe('作者手改过的第一章蓝图要点')
    expect(f.db.prepare("SELECT generation FROM continuity_projection_meta WHERE id='main'").pluck().get()).toBe(generationBeforeNotesRefresh)
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'current' })
  })

  it('3章已定稿后重算中间第 k 章：保留 effective_chapter=k 与无碰撞 event_id、执行四类局部保护含 saveChapter>=k、遗漏字段确定性回退并重算 cs_updated_at_chapter', async () => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    const s2 = f.finalizeChapter(2)

    await f.runSlot({ source: s1, stepKey: 'chapter_notes' }, '林岚走进北塔。沈砚站在石阶下守望。')
    await f.runSlot({ source: s1, stepKey: 'character_cards' }, JSON.stringify({
      updates: [
        {
          characterId: 'char-lan',
          currentState: { location: '北塔一层', keyItems: '青铜钥匙', recentEvents: '第1章进入北塔' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
        },
        {
          characterId: 'char-shen',
          currentState: { location: '石阶下', recentEvents: '第1章守望' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '沈砚站在石阶下守望。'),
        },
      ],
    }))

    await f.runSlot({ source: s2, stepKey: 'chapter_notes' }, '林岚登上中庭。沈砚前往西廊。')
    await f.runSlot({ source: s2, stepKey: 'character_cards' }, JSON.stringify({
      updates: [
        {
          characterId: 'char-lan',
          currentState: { location: '中庭', powerLevel: '二阶', recentEvents: '第2章登上中庭' },
          evidence: evidenceOf(CHAPTER_PROSE[2], '林岚登上中庭，收起青铜钥匙。'),
        },
        {
          characterId: 'char-shen',
          currentState: { location: '西廊', recentEvents: '第2章前往西廊' },
          evidence: evidenceOf(CHAPTER_PROSE[2], '沈砚离开石阶前往西廊。'),
        },
      ],
    }))

    const rosterAfterCh2 = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'author-mental-save-at-ch2-effective-ch1',
      expectedRevision: rosterAfterCh2.revision,
      expectedIdentityRevision: rosterAfterCh2.identityRevision!,
      stateEffectiveChapter: 1,
      entries: rosterAfterCh2.entries.map(entry => entry.characterId === 'char-lan'
        ? {
            ...entry,
            currentState: {
              ...entry.currentState!,
              mentalState: '作者在第二章定稿后回填的心境',
              updatedAtChapter: 1,
            },
          }
        : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    const s3 = f.finalizeChapter(3)
    await f.runSlot({ source: s3, stepKey: 'chapter_notes' }, '林岚抵达塔顶。')
    await f.runSlot({ source: s3, stepKey: 'character_cards' }, JSON.stringify({
      updates: [
        {
          characterId: 'char-lan',
          currentState: { location: '塔顶', mentalState: '登顶豁然开朗', recentEvents: '第3章抵达塔顶' },
          evidence: evidenceOf(CHAPTER_PROSE[3], '林岚抵达塔顶，俯瞰群山。'),
        },
      ],
    }))

    const refreshCh2First = await f.runSlot({ source: s2, stepKey: 'character_cards' }, JSON.stringify({
      updates: [
        {
          characterId: 'char-lan',
          currentState: {
            location: '中庭东侧',
            mentalState: '第二章试图越过saveChapter=3写入的心境',
            recentEvents: '第2章重算中庭东侧',
          },
          evidence: evidenceOf(CHAPTER_PROSE[2], '林岚登上中庭，收起青铜钥匙。'),
        },
      ],
    }), { refreshMode: true, modelId: 'model-b' })
    expect(refreshCh2First.effect.stepKey).toBe('character_cards')

    const lanRowAfterCh2Refresh = f.db.prepare('SELECT * FROM characters WHERE character_id=?').get('char-lan') as Record<string, unknown>
    expect(lanRowAfterCh2Refresh.cs_location).toBe('塔顶')
    expect(lanRowAfterCh2Refresh.cs_mental_state).toBe('登顶豁然开朗')
    expect(lanRowAfterCh2Refresh.cs_power_level).toBe('')
    const lanProvAfterCh2Refresh = JSON.parse(String(lanRowAfterCh2Refresh.cs_provenance)) as Record<string, { kind: string; revision: number }>
    expect(lanProvAfterCh2Refresh.powerLevel).toMatchObject({ kind: 'legacy' })
    expect(lanProvAfterCh2Refresh.powerLevel.revision).toBeGreaterThan(1)

    const shenRowAfterCh2Omit = f.db.prepare('SELECT * FROM characters WHERE character_id=?').get('char-shen') as Record<string, unknown>
    expect(shenRowAfterCh2Omit.cs_location).toBe('石阶下')
    expect(shenRowAfterCh2Omit.cs_recent_events).toBe('第1章守望')
    expect(shenRowAfterCh2Omit.cs_updated_at_chapter).toBe(1)
    const shenProvAfterCh2Omit = JSON.parse(String(shenRowAfterCh2Omit.cs_provenance))
    expect(shenProvAfterCh2Omit.location).toMatchObject({
      kind: 'derived',
      source: s1,
      sourceOrder: { continuityEpoch: 'project:0', chapterNumber: 1, authoritativeFinalizationRevision: 1 },
    })

    const ch2NodesFirst = readCharacterContinuityNodes(f.db, ['char-lan']).filter(
      node => node.provenance.kind === 'derived' && node.provenance.source.finalizationId === s2.finalizationId,
    )
    expect(ch2NodesFirst.every(node => node.effectiveChapter === 2)).toBe(true)
    expect(ch2NodesFirst.some(node => node.aspect === 'mentalState')).toBe(false)
    expect(ch2NodesFirst.find(node => node.aspect === 'location')?.value).toBe('中庭东侧')
    expect(SummaryRepository.listPendingFinalizedCharacterStateCandidates(f.db)).toEqual([])
    const firstLocationEventId = ch2NodesFirst.find(node => node.aspect === 'location')!.eventId

    await f.runSlot({ source: s2, stepKey: 'character_cards' }, JSON.stringify({
      updates: [
        {
          characterId: 'char-lan',
          currentState: { location: '中庭北侧', recentEvents: '第2章二次重算中庭北侧' },
          evidence: evidenceOf(CHAPTER_PROSE[2], '林岚登上中庭，收起青铜钥匙。'),
        },
      ],
    }), { refreshMode: true, modelId: 'model-b' })
    const ch2NodesSecond = readCharacterContinuityNodes(f.db, ['char-lan']).filter(
      node => node.provenance.kind === 'derived' && node.provenance.source.finalizationId === s2.finalizationId,
    )
    const secondLocationEventId = ch2NodesSecond.find(node => node.aspect === 'location')!.eventId
    expect(secondLocationEventId).not.toBe(firstLocationEventId)
    expect(ch2NodesSecond.find(node => node.aspect === 'location')?.effectiveChapter).toBe(2)

    await f.runSlot({ source: s1, stepKey: 'character_cards' }, JSON.stringify({
      updates: [
        {
          characterId: 'char-lan',
          currentState: { location: '北塔门廊', keyItems: '青铜钥匙', recentEvents: '第1章重算' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
        },
      ],
    }), { refreshMode: true, modelId: 'model-b' })

    const shenRowAfterCh1Omit = f.db.prepare('SELECT * FROM characters WHERE character_id=?').get('char-shen') as Record<string, unknown>
    expect(shenRowAfterCh1Omit.cs_location).toBe('')
    expect(shenRowAfterCh1Omit.cs_recent_events).toBe('')
    expect(shenRowAfterCh1Omit.cs_updated_at_chapter).toBeNull()
    const shenProvAfterCh1Omit = JSON.parse(String(shenRowAfterCh1Omit.cs_provenance))
    expect(shenProvAfterCh1Omit.location.kind).toBe('legacy')
    expect(shenProvAfterCh1Omit.location.revision).toBeGreaterThan(2)
  })

  it('先刷 chapter_notes 不因旧快照退休角色报错且未手改蓝图同步更新；legacy 非空保留 cs_updated_at_chapter=0；死亡保护与派生关系整章替换生效', async () => {
    const f = createBookFixture()
    f.db.exec(`
      UPDATE characters SET cs_key_items='祖传古镜', cs_updated_at_chapter=0, cs_provenance='{"keyItems":{"kind":"legacy","revision":1}}' WHERE character_id='char-shen';
      INSERT INTO character_continuity_events(event_id,subject_id,subject_name,target_id,target_name,aspect,value,effective_chapter,provenance_json,draft_id,evidence_json)
        VALUES('m08:char-shen:keyItems','char-shen','沈砚',NULL,NULL,'keyItems','祖传古镜',0,'{"kind":"legacy"}',NULL,'{"seq":1}');
    `)
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()
    const roster0 = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'seed-relation-and-death',
      expectedRevision: roster0.revision,
      expectedIdentityRevision: roster0.identityRevision!,
      stateEffectiveChapter: 1,
      entries: roster0.entries.map(entry => entry.characterId === 'char-lan'
        ? {
            ...entry,
            relationships: [{ targetCharacterId: 'char-shen', target: '沈砚', relation: '师徒' }],
            currentState: {
              location: '', powerLevel: '', physicalState: '已死，气息全无', mentalState: '', keyItems: '', recentEvents: '', updatedAtChapter: 1,
            },
          }
        : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    const s1 = f.finalizeChapter(1)
    await f.runSlot({ source: s1, stepKey: 'chapter_notes' }, '林岚走进北塔。沈砚站在石阶下守望。')
    await f.runSlot({ source: s1, stepKey: 'character_cards' }, JSON.stringify({
      updates: [
        {
          characterId: 'char-shen',
          currentState: { location: '石阶下', recentEvents: '守望' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '沈砚站在石阶下守望。'),
        },
      ],
      relations: [
        {
          source: 'char-lan',
          target: 'char-shen',
          relation: '决裂宿敌',
          evidence: evidenceOf(CHAPTER_PROSE[1], '沈砚站在石阶下守望。'),
        },
      ],
    }))
    expect(SummaryRepository.listPendingFinalizedRelationCandidates(f.db)).toHaveLength(1)

    const deathProtectedRefresh = await f.runSlot({ source: s1, stepKey: 'character_cards' }, JSON.stringify({
      updates: [
        {
          characterId: 'char-lan',
          currentState: { physicalState: '重伤醒来，走出北塔' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
        },
      ],
      relations: [],
    }), { refreshMode: true, modelId: 'model-b' })
    expect(deathProtectedRefresh.effect.stepKey).toBe('character_cards')
    if (deathProtectedRefresh.effect.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
    expect(deathProtectedRefresh.effect.candidates.map(c => c.field)).toEqual(['physicalState'])
    expect(SummaryRepository.listPendingFinalizedRelationCandidates(f.db)).toEqual([])

    const shenAfterOmitWithLegacy = f.db.prepare('SELECT cs_location, cs_key_items, cs_updated_at_chapter FROM characters WHERE character_id=?').get('char-shen') as Record<string, unknown>
    expect(shenAfterOmitWithLegacy).toEqual({
      cs_location: '',
      cs_key_items: '祖传古镜',
      cs_updated_at_chapter: 0,
    })

    const roster1 = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'retire-shen-before-notes-first-refresh',
      expectedRevision: roster1.revision,
      expectedIdentityRevision: roster1.identityRevision!,
      entries: roster1.entries.filter(entry => entry.characterId !== 'char-shen').map(entry => ({
        ...entry,
        relationships: [],
      })),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    const notesFirstAfterRetire = await f.runSlot(
      { source: s1, stepKey: 'chapter_notes' },
      '林岚走进北塔，握住青铜钥匙。',
      { refreshMode: true, modelId: 'model-b' },
    )
    expect(notesFirstAfterRetire.effect).toMatchObject({
      stepKey: 'chapter_notes',
      chapterNotes: '林岚走进北塔，握住青铜钥匙。',
      blueprintUpdated: true,
    })
    expect(f.db.prepare('SELECT notes FROM blueprints WHERE chapter_number=1').pluck().get()).toBe('林岚走进北塔，握住青铜钥匙。')
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'current' })
  })
})
