import { prepareCanonicalStorageFixture } from '../../../test/helpers/canonical-project-fixture'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMainGenerationOwner } from '../main-generation-owner'
import { ModelExecutionLeaseRegistry } from '../model-execution-lease'
import { readMainGenerationPolicy } from '../main-generation-plan'
import { buildGenerationSourceBinding, rebuildGenerationSourceBinding } from '../generation-source-binding'
import { FinalizationRepository } from '../../repositories/finalization-repository'
import { PostProcessRepository } from '../../repositories/post-process-repository'
import { SummaryRepository, invalidateContinuityProjectionFrom } from '../../repositories/summary-repository'
import { CharacterRosterRepository, commitCharacterIdentities, refreshCharacterIdentityProjection } from '../../repositories/character-roster-repository'
import { readFrozenCharacterSnapshot } from '../../repositories/finalized-character-state-helpers'
import { readCharacterContinuityNodes, readCharacterContinuityTimeline } from '../../repositories/character-continuity-repository'
import { latestNodesBefore } from '../../../src/shared/character-continuity'
import { commitAuthorCharacterRoster } from '../character-roster-author'
import { hasRecordedFinalizedCharacterRepair, markFinalizedCharacterRepairHandled, upsertFinalizedCharacterRepair } from '../finalized-character-repair-store'
import { getProjectDb } from '../../database'
import { textHash, GenerationRunRepository } from '../../repositories/generation-run-repository'
import { generationOutputContract } from '../../../src/shared/generation-owner-contract'
import { CHARACTER_ROSTER_SCHEMA_VERSION } from '../../../src/shared/character-roster'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import type { GenerationRunServiceDependencies } from '../generation-run-service'
import type { MainGenerationExecuteReceipt } from '../../../src/services/generation/generation-runtime'
import type { FinalizationGenerationSlot } from '../../../src/shared/finalization-generation'
import { canRegenerateFinalizationStep } from '../../../src/shared/finalization-generation'
import { describeFinalizationRefreshError } from '../../../src/shared/finalization-step-error'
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-regen-'))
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

  let promptSuffix = ''
  const deps = {
    db,
    projectStorageRoot: root,
    globalDataRoot: root,
    readBuiltinPrompt: (key: string) => JSON.stringify({
      key,
      systemRole: '定稿整理编辑',
      content: `章节：{{chapter_number}} {{chapter_title}}\n正文：{{chapter_content}}\n角色：{{existing_cards_json}}${promptSuffix}`,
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

  return {
    db,
    owner,
    dispatchSpy,
    setReply: (fn: () => string | Promise<string>) => { nextReply = fn },
    setPromptSuffix: (suffix: string) => { promptSuffix = suffix },
    finalizeChapter,
    artifactOf,
    runSlot,
  }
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

  it('活跃名册或作者关系变更后重试失败刷新不抛 IDENTITY_CHANGED；0-attempt 未执行刷新判为 failed 不卡 running；cancel 保护已封存基线根', async () => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    const notesSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'character_cards' }

    const baseNotes = await f.runSlot(notesSlot, '林岚走进北塔。沈砚站在石阶下守望。')
    const baseCards = await f.runSlot(cardsSlot, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '北塔', recentEvents: '走进北塔' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
      }],
    }))

    const runsRepo = new GenerationRunRepository(() => f.db)
    const rootStatusBeforeCancel = runsRepo.budget(baseNotes.recovery.view.handle.rootActionId).root.status
    expect(rootStatusBeforeCancel).toBe('paused')
    f.owner.cancelFinalizationGeneration({ handle: baseNotes.recovery.view.handle })
    expect(runsRepo.budget(baseNotes.recovery.view.handle.rootActionId).root.status).toBe('paused')
    expect(f.owner.readFinalizationGeneration({ slot: notesSlot })?.sourceStatus).toBe('current')

    const zeroAttemptRefresh = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'model-b', refreshMode: true })
    const readZeroAttempt = f.owner.readFinalizationGeneration({ slot: cardsSlot })
    expect(readZeroAttempt?.effect).toEqual(baseCards.effect)
    expect(readZeroAttempt?.latestRefresh).toMatchObject({
      state: 'failed',
      failureCode: 'POST_PROCESS_INTERRUPTED',
      attemptCount: 0,
    })

    const roster = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'rename-shen-after-failed-refresh',
      expectedRevision: roster.revision,
      expectedIdentityRevision: roster.identityRevision!,
      renames: [{ characterId: 'char-shen', originalName: '沈砚', newName: '沈舟' }],
      entries: roster.entries.map(entry => entry.characterId === 'char-shen'
        ? { ...entry, name: '沈舟', relationships: [{ targetCharacterId: 'char-lan', target: '林岚', relation: '搭档' }] }
        : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    expect(f.owner.readFinalizationGeneration({ slot: cardsSlot })?.latestRefresh).toMatchObject({
      state: 'failed',
      failureCode: 'GENERATION_SOURCE_CHANGED',
    })

    const implicitRetryBegin = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'model-b', refreshMode: true })
    expect(implicitRetryBegin.view.handle.runId).not.toBe(zeroAttemptRefresh.view.handle.runId)
    expect(implicitRetryBegin.context.identity.characters.find(c => c.characterId === 'char-shen')?.displayNameSnapshot).toBe('沈舟')

    const rosterAfterRename = CharacterRosterRepository.read(f.db)
    f.db.prepare("UPDATE character_relationships SET relation='挚友' WHERE source_character_id='char-shen' AND target_character_id='char-lan'").run()
    expect(CharacterRosterRepository.read(f.db).identityRevision).toBe(rosterAfterRename.identityRevision)
    expect(f.owner.readFinalizationGeneration({ slot: cardsSlot })?.latestRefresh).toMatchObject({
      state: 'failed',
      failureCode: 'GENERATION_SOURCE_CHANGED',
    })
    const explicitRetry = await f.runSlot(
      cardsSlot,
      JSON.stringify({
        updates: [{
          characterId: 'char-lan',
          currentState: { location: '北塔内殿', recentEvents: '在北塔内殿握住钥匙' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
        }],
      }),
      { retryRunId: implicitRetryBegin.view.handle.runId, modelId: 'model-a', refreshMode: true },
    )
    expect(explicitRetry.effect).toMatchObject({ stepKey: 'character_cards', applied: 2 })
    expect(explicitRetry.recovery.context.identity.authorRelations).toEqual(
      expect.arrayContaining([expect.objectContaining({ sourceId: 'char-shen', targetId: 'char-lan', relation: '挚友' })]),
    )
  })

  it('M08 带 authorChapter 的 legacy 节点受局部保护且后续章正常派生；saveChapter 不虚抬 cs_updated_at_chapter；纯删旧派生节点仍推进名单修订号', async () => {
    const f = createBookFixture()
    f.db.exec(`
      UPDATE characters
        SET cs_location='第二章升级前作者设定地点',
            cs_updated_at_chapter=2,
            cs_provenance='{"location":{"kind":"author","chapterNumber":2,"revision":1}}'
        WHERE character_id='char-lan';
      INSERT INTO character_continuity_events(event_id,subject_id,subject_name,target_id,target_name,aspect,value,effective_chapter,provenance_json,draft_id,evidence_json)
        VALUES('m08:char-lan:location','char-lan','林岚',NULL,NULL,'location','第二章升级前作者设定地点',0,'{"kind":"legacy"}',NULL,'{"seq":1,"fieldProvenance":{"kind":"author","chapterNumber":2}}');
    `)
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    const s1 = f.finalizeChapter(1)
    const s2 = f.finalizeChapter(2)
    const s3 = f.finalizeChapter(3)

    await f.runSlot({ source: s1, stepKey: 'chapter_notes' }, '林岚走进北塔。沈砚站在石阶下守望。')
    await f.runSlot({ source: s1, stepKey: 'character_cards' }, JSON.stringify({
      updates: [{
        characterId: 'char-shen',
        currentState: { location: '石阶下', recentEvents: '第1章守望' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '沈砚站在石阶下守望。'),
      }],
    }))
    await f.runSlot({ source: s2, stepKey: 'chapter_notes' }, '林岚登上中庭。沈砚前往西廊。')
    await f.runSlot({ source: s2, stepKey: 'character_cards' }, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { keyItems: '中庭令牌', recentEvents: '第2章中庭' },
        evidence: evidenceOf(CHAPTER_PROSE[2], '林岚登上中庭，收起青铜钥匙。'),
      }],
    }))
    await f.runSlot({ source: s3, stepKey: 'chapter_notes' }, '林岚抵达塔顶。')
    await f.runSlot({ source: s3, stepKey: 'character_cards' }, '{"updates":[]}')
    await f.runSlot({ source: s3, stepKey: 'character_cards' }, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '塔顶', keyItems: '塔顶金钥', recentEvents: '第3章抵达塔顶' },
        evidence: evidenceOf(CHAPTER_PROSE[3], '林岚抵达塔顶，俯瞰群山。'),
      }],
    }), { refreshMode: true, modelId: 'model-b' })

    await f.runSlot({ source: s2, stepKey: 'character_cards' }, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '中庭篡改地点', keyItems: '中庭新令牌', recentEvents: '第2章重算' },
        evidence: evidenceOf(CHAPTER_PROSE[2], '林岚登上中庭，收起青铜钥匙。'),
      }],
    }), { refreshMode: true, modelId: 'model-b' })

    const beforeCh3States = latestNodesBefore(SummaryRepository.readContinuityNodesForWriting(['char-lan'], f.db), 3).states
    expect(beforeCh3States.find(node => node.aspect === 'location')?.value).toBe('第二章升级前作者设定地点')
    expect(beforeCh3States.find(node => node.aspect === 'keyItems')?.value).toBe('中庭新令牌')
    expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('char-lan')).toBe('塔顶')

    const rosterRevisionBeforeDeleteOnly = CharacterRosterRepository.read(f.db).revision
    await f.runSlot({ source: s2, stepKey: 'character_cards' }, JSON.stringify({ updates: [] }), {
      refreshMode: true,
      modelId: 'model-b',
    })
    expect(CharacterRosterRepository.read(f.db).revision).toBeGreaterThan(rosterRevisionBeforeDeleteOnly)

    const rosterAtM3 = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'shen-mental-effective-ch1-saved-at-m3',
      expectedRevision: rosterAtM3.revision,
      expectedIdentityRevision: rosterAtM3.identityRevision!,
      stateEffectiveChapter: 1,
      entries: rosterAtM3.entries.map(entry => entry.characterId === 'char-shen'
        ? {
            ...entry,
            currentState: {
              ...entry.currentState!,
              mentalState: '作者在第三章后回填第一章心境',
              updatedAtChapter: 1,
            },
          }
        : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await f.runSlot({ source: s1, stepKey: 'character_cards' }, JSON.stringify({ updates: [] }), {
      refreshMode: true,
      modelId: 'model-b',
    })
    expect(f.db.prepare('SELECT cs_updated_at_chapter FROM characters WHERE character_id=?').pluck().get('char-shen')).toBe(1)
    expect(readCharacterContinuityTimeline(f.db, 'char-shen').stateUpdatedChapter).toBe(1)
  })

  it('同名角色退场单刷 chapter_notes 写入 preservedCharacterRefs；新角色复用非角色名不误降级；无 fcs 旧章刷新写回 fcs 并保留无 source 历史 pending；水位失效拒刷且不阻断普通修复', async () => {
    const f = createBookFixture()
    const roster0 = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'add-duplicate-lan',
      expectedRevision: roster0.revision,
      expectedIdentityRevision: roster0.identityRevision!,
      entries: [
        ...roster0.entries,
        {
          characterId: 'draft:22222222-2222-4222-8222-222222222222',
          name: '林岚',
          role: 'supporting',
          gender: '', age: '', appearance: '', personality: '', background: '', abilities: '', motivation: '', arc: '', notes: '',
          relationships: [],
        },
      ],
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    f.db.prepare('UPDATE blueprints SET characters=? WHERE chapter_number=1').run(JSON.stringify(['林岚', '沈砚', '秦川']))
    const s1 = f.finalizeChapter(1)
    const notesSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'character_cards' }

    await f.runSlot(notesSlot, '沈砚站在石阶下守望。新来客秦川在门外驻足。')
    expect(() => f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'model-b', refreshMode: true }))
      .toThrow('GENERATION_FINALIZATION_SLOT_CONFLICT')

    await f.runSlot(cardsSlot, JSON.stringify({
      updates: [{
        characterId: 'char-shen',
        currentState: { location: '石阶下', recentEvents: '守望' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '沈砚站在石阶下守望。'),
      }],
    }))

    const rosterWithDup = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'retire-dup-lan-and-add-qin',
      expectedRevision: rosterWithDup.revision,
      expectedIdentityRevision: rosterWithDup.identityRevision!,
      entries: [
        ...rosterWithDup.entries.filter(entry => entry.characterId === 'char-lan' || entry.characterId === 'char-shen'),
        {
          characterId: 'draft:33333333-3333-4333-8333-333333333333',
          name: '秦川',
          role: 'supporting',
          gender: '', age: '', appearance: '', personality: '', background: '', abilities: '', motivation: '', arc: '', notes: '',
          relationships: [],
        },
      ],
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await f.runSlot(notesSlot, '林岚走进北塔，握住青铜钥匙。', { refreshMode: true, modelId: 'model-b' })
    expect(readFrozenCharacterSnapshot(f.db, s1)?.preservedCharacterRefs).toEqual([
      { characterId: 'char-lan', displayNameSnapshot: '林岚' },
    ])
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'current' })

    await f.runSlot(notesSlot, '沈砚站在石阶下守望。', { refreshMode: true, modelId: 'model-b' })
    f.db.prepare('UPDATE summary_snapshots_all SET continuity_facts=? WHERE draft_id=1').run(JSON.stringify([{
      category: 'plot',
      entities: ['沈砚', '北塔石门'],
      characterRefs: [{ characterId: 'char-shen', displayNameSnapshot: '沈砚' }],
      statement: '沈砚在北塔石门外守望',
      sourceChapter: 1,
      evidence: '沈砚站在石阶下守望。',
    }]))
    const rosterBeforeReuse = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'add-new-char-reusing-entity-name',
      expectedRevision: rosterBeforeReuse.revision,
      expectedIdentityRevision: rosterBeforeReuse.identityRevision!,
      entries: [
        ...rosterBeforeReuse.entries,
        {
          characterId: 'draft:44444444-4444-4444-8444-444444444444',
          name: '北塔石门',
          role: 'minor',
          gender: '', age: '', appearance: '', personality: '', background: '', abilities: '', motivation: '', arc: '', notes: '',
          relationships: [],
        },
      ],
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await f.runSlot(cardsSlot, JSON.stringify({
      updates: [{
        characterId: 'char-shen',
        currentState: { location: '石阶前', recentEvents: '在石阶下守望' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '沈砚站在石阶下守望。'),
      }],
    }), { refreshMode: true, modelId: 'model-b' })
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'current' })

    f.db.prepare('DELETE FROM character_identity_proposals WHERE proposal_id=?').run(`fcs:${s1.finalizationId}`)
    f.db.prepare('UPDATE summary_snapshots_all SET character_state_candidates=? WHERE draft_id=1').run(JSON.stringify({
      version: 2,
      pending: [{ characterName: '历史角色', field: 'location', value: '旧版遗留待确认地点' }],
      relationPending: [],
      receipts: [],
    }))

    await f.runSlot(notesSlot, '林岚走进北塔，握住青铜钥匙。', { refreshMode: true, modelId: 'model-b' })
    await f.runSlot(cardsSlot, JSON.stringify({ updates: [] }), { refreshMode: true, modelId: 'model-b' })

    expect(readFrozenCharacterSnapshot(f.db, s1)?.characters.map(c => c.characterId)).toEqual(
      expect.arrayContaining(['char-lan', 'char-shen']),
    )
    expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('char-shen')).toBe('')
    const storedCandidates = JSON.parse(
      f.db.prepare('SELECT character_state_candidates FROM summary_snapshots_all WHERE draft_id=1').pluck().get() as string,
    ) as { pending: Array<{ characterName: string; value: string }> }
    expect(storedCandidates.pending).toEqual([
      { characterName: '历史角色', field: 'location', value: '旧版遗留待确认地点' },
    ])

    f.setReply(() => { throw new Error('GENERATION_PROVIDER_FAILED') })
    const tailFailedRefresh = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'model-b', refreshMode: true })
    await f.owner.executeFinalizationGeneration({ handle: tailFailedRefresh.view.handle })

    invalidateContinuityProjectionFrom(f.db, 1)
    expect(() => f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'model-b', refreshMode: true }))
      .toThrow('GENERATION_FINALIZATION_SLOT_CONFLICT')

    const repairedNotes = await f.runSlot(notesSlot, '水位推进后正常修复第一章要点：林岚走进北塔。', { modelId: 'model-a' })
    expect(repairedNotes.recovery.context.refreshMode).toBeUndefined()
    expect(repairedNotes.effect).toMatchObject({
      stepKey: 'chapter_notes',
      chapterNotes: '水位推进后正常修复第一章要点：林岚走进北塔。',
    })
  })

  it.each(['GENERATION_PROVIDER_AUTH_FAILED', 'GENERATION_PROVIDER_NO_BALANCE'])('无账本历史定稿章首次单步刷新失败（%s）或取消后保持可重试，且提交冲突只读推断 CONTINUITY_GENERATION_STALE 与 FINALIZED_CHARACTER_FIELD_CONFLICT', async code => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    SummaryRepository.saveFinalizedContinuity({
      draftId: s1.draftId,
      chapterNumber: 1,
      source: s1,
      chapterNotes: '升级前旧章要点：林岚走进北塔。',
      facts: [{
        category: 'plot',
        entities: ['林岚'],
        characterRefs: [{ characterId: 'char-lan', displayNameSnapshot: '林岚' }],
        statement: '林岚走进北塔',
        sourceChapter: 1,
        evidence: '林岚走进北塔，握住青铜钥匙。',
      }],
      projectionGeneration: 0,
    }, f.db)

    const notesSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'character_cards' }
    expect(f.owner.readFinalizationGeneration({ slot: notesSlot })).toBeNull()
    expect(canRegenerateFinalizationStep(null, true)).toBe(true)

    f.setReply(() => { throw new Error(code) })
    const firstFailedNotes = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'model-b', refreshMode: true })
    const failedExec = await f.owner.executeFinalizationGeneration({ handle: firstFailedNotes.view.handle })
    expect(failedExec.outcome.status).toBe('incomplete')

    const afterFailedNotes = f.owner.readFinalizationGeneration({ slot: notesSlot })
    expect(afterFailedNotes?.effect).toBeUndefined()
    expect(afterFailedNotes?.context.refreshMode).toBe(true)
    expect(afterFailedNotes?.latestRefresh).toMatchObject({ state: 'failed', failureCode: code })
    expect(canRegenerateFinalizationStep(afterFailedNotes, true)).toBe(true)

    const firstCancelledCards = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'model-b', refreshMode: true })
    f.owner.cancelFinalizationGeneration({ handle: firstCancelledCards.view.handle })
    const afterCancelledCards = f.owner.readFinalizationGeneration({ slot: cardsSlot })
    expect(afterCancelledCards?.effect).toBeUndefined()
    expect(afterCancelledCards?.context.refreshMode).toBe(true)
    expect(afterCancelledCards?.latestRefresh).toMatchObject({ state: 'cancelled' })
    expect(canRegenerateFinalizationStep(afterCancelledCards, true)).toBe(true)

    const retriedCards = await f.runSlot(cardsSlot, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '北塔一层', recentEvents: '走进北塔' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
      }],
    }), { refreshMode: true, modelId: 'model-b', retryRunId: firstCancelledCards.view.handle.runId })
    expect(retriedCards.effect).toMatchObject({ stepKey: 'character_cards', applied: 2 })

    f.setReply(() => JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '北塔二层', recentEvents: '继续登塔' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
      }],
    }))
    const conflictRun = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'model-b', refreshMode: true })
    const conflictExec = await f.owner.executeFinalizationGeneration({ handle: conflictRun.view.handle })
    f.db.prepare('UPDATE characters SET cs_location=? WHERE character_id=?').run('并发篡改地点', 'char-lan')
    expect(() => f.owner.commitFinalizationGeneration({
      handle: conflictRun.view.handle,
      artifact: f.artifactOf(conflictExec),
    })).toThrow('FINALIZED_CHARACTER_FIELD_CONFLICT')
    expect(f.owner.readFinalizationGeneration({ slot: cardsSlot })?.latestRefresh).toMatchObject({
      state: 'failed',
      failureCode: 'FINALIZED_CHARACTER_FIELD_CONFLICT',
    })

    f.db.prepare('UPDATE characters SET cs_location=? WHERE character_id=?').run('北塔一层', 'char-lan')
    const staleRun = f.owner.beginFinalizationGeneration({
      slot: cardsSlot,
      modelId: 'model-b',
      refreshMode: true,
      retryRunId: conflictRun.view.handle.runId,
    })
    const staleExec = await f.owner.executeFinalizationGeneration({ handle: staleRun.view.handle })
    f.db.prepare('UPDATE summary_snapshots_all SET projection_generation = 9 WHERE draft_id = 1').run()
    f.db.prepare("UPDATE continuity_projection_meta SET generation = 9 WHERE id = 'main'").run()
    expect(() => f.owner.commitFinalizationGeneration({
      handle: staleRun.view.handle,
      artifact: f.artifactOf(staleExec),
    })).toThrow(/GENERATION_FINALIZATION_IDENTITY_CHANGED|CONTINUITY_GENERATION_STALE/)
    expect(f.owner.readFinalizationGeneration({ slot: cardsSlot })?.latestRefresh).toMatchObject({
      state: 'failed',
      failureCode: 'CONTINUITY_GENERATION_STALE',
    })
    invalidateContinuityProjectionFrom(f.db, 1)
    expect(f.owner.readFinalizationGeneration({ slot: cardsSlot })?.latestRefresh).toMatchObject({
      state: 'failed',
      failureCode: 'CONTINUITY_GENERATION_STALE',
    })
    expect(describeFinalizationRefreshError('CONTINUITY_GENERATION_STALE', (zh: string) => zh)).toContain('章节剧情要点')
  })

  it('factsCharacters 与无 fcs 历史章快照补写：拦截在册角色空 characterRefs，新角色复用普通名词无论旧事实有无 characterRefs 均不误降级，无 fcs 旧章单刷与改名续刷保持 current', async () => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    const notesSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'character_cards' }

    await f.runSlot(notesSlot, '林岚走进北塔，握住青铜钥匙。沈砚站在石阶下守望。')
    await f.runSlot(cardsSlot, JSON.stringify({ updates: [] }))

    f.db.prepare('UPDATE summary_snapshots_all SET continuity_facts=? WHERE draft_id=1').run(JSON.stringify([{
      category: 'character-state',
      entities: ['林岚'],
      characterRefs: [],
      statement: '林岚已身亡',
      sourceChapter: 1,
      evidence: '林岚走进北塔，握住青铜钥匙。',
    }]))
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'legacy' })

    f.db.prepare('UPDATE summary_snapshots_all SET continuity_facts=? WHERE draft_id=1').run(JSON.stringify([
      {
        category: 'plot',
        entities: ['北塔石门'],
        statement: '北塔石门紧闭',
        sourceChapter: 1,
        evidence: '林岚走进北塔，握住青铜钥匙。',
      },
      {
        category: 'plot',
        entities: ['沈砚', '北塔石门'],
        characterRefs: [{ characterId: 'char-shen', displayNameSnapshot: '沈砚' }],
        statement: '沈砚守在北塔石门外',
        sourceChapter: 1,
        evidence: '沈砚站在石阶下守望。',
      },
    ]))
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'current' })

    const rosterBeforeDoor = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'add-door-and-qin-and-zhou',
      expectedRevision: rosterBeforeDoor.revision,
      expectedIdentityRevision: rosterBeforeDoor.identityRevision!,
      entries: [
        ...rosterBeforeDoor.entries,
        {
          characterId: 'draft:55555555-5555-4555-8555-555555555555',
          name: '北塔石门',
          role: 'minor',
          gender: '', age: '', appearance: '', personality: '', background: '', abilities: '', motivation: '', arc: '', notes: '',
          relationships: [],
        },
        {
          characterId: 'draft:66666666-6666-4666-8666-666666666666',
          name: '秦川',
          role: 'supporting',
          gender: '', age: '', appearance: '', personality: '', background: '', abilities: '', motivation: '', arc: '', notes: '',
          relationships: [],
        },
      ],
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await f.runSlot(cardsSlot, JSON.stringify({ updates: [] }), { refreshMode: true, modelId: 'model-b' })
    expect(readFrozenCharacterSnapshot(f.db, s1)?.factsCharacters).toEqual([
      { characterId: 'char-lan', displayNameSnapshot: '林岚' },
      { characterId: 'char-shen', displayNameSnapshot: '沈砚' },
    ])
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'current' })

    const s2 = f.finalizeChapter(2)
    const notesSlot2: FinalizationGenerationSlot = { source: s2, stepKey: 'chapter_notes' }
    const cardsSlot2: FinalizationGenerationSlot = { source: s2, stepKey: 'character_cards' }
    await f.runSlot(notesSlot2, '林岚登上中庭。沈砚离开石阶前往西廊。')
    await f.runSlot(cardsSlot2, JSON.stringify({ updates: [] }))

    const qinId = (CharacterRosterRepository.read(f.db).entries.find(e => e.name === '秦川')!).characterId!
    f.db.prepare('UPDATE summary_snapshots_all SET continuity_facts=? WHERE draft_id=2').run(JSON.stringify([{
      category: 'plot',
      entities: ['林岚', '秦川'],
      characterRefs: [
        { characterId: 'char-lan', displayNameSnapshot: '林岚' },
        { characterId: qinId, displayNameSnapshot: '秦川' },
      ],
      statement: '林岚与秦川先后经过中庭',
      sourceChapter: 2,
      evidence: '林岚登上中庭，收起青铜钥匙。',
    }]))
    f.db.prepare('DELETE FROM character_identity_proposals WHERE proposal_id=?').run(`fcs:${s2.finalizationId}`)

    const rosterBeforeRetireAndRename = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'retire-qin-and-rename-lan',
      expectedRevision: rosterBeforeRetireAndRename.revision,
      expectedIdentityRevision: rosterBeforeRetireAndRename.identityRevision!,
      entries: rosterBeforeRetireAndRename.entries
        .filter(entry => entry.characterId !== qinId)
        .map(entry => entry.characterId === 'char-lan' ? { ...entry, name: '林青' } : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await f.runSlot(cardsSlot2, JSON.stringify({ updates: [] }), { refreshMode: true, modelId: 'model-b' })
    expect(readFrozenCharacterSnapshot(f.db, s2)?.preservedCharacterRefs).toEqual(expect.arrayContaining([
      { characterId: 'char-lan', displayNameSnapshot: '林岚' },
      { characterId: qinId, displayNameSnapshot: '秦川' },
    ]))
    expect(readFrozenCharacterSnapshot(f.db, s2)?.factsCharacters).toBeUndefined()
    expect(SummaryRepository.listFinalizedContinuityBefore(3, f.db).find(item => item.chapterNumber === 2)).toMatchObject({
      sourceStatus: 'current',
    })

    const s3 = f.finalizeChapter(3)
    const notesSlot3: FinalizationGenerationSlot = { source: s3, stepKey: 'chapter_notes' }
    const cardsSlot3: FinalizationGenerationSlot = { source: s3, stepKey: 'character_cards' }
    await f.runSlot(notesSlot3, '塔顶群山。')
    await f.runSlot(cardsSlot3, JSON.stringify({ updates: [] }))
    f.db.prepare('DELETE FROM character_identity_proposals WHERE proposal_id=?').run(`fcs:${s3.finalizationId}`)
    expect(SummaryRepository.listFinalizedContinuityBefore(4, f.db).find(item => item.chapterNumber === 3)).toMatchObject({
      sourceStatus: 'legacy',
    })

    const rosterForCh3 = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'add-guqing',
      expectedRevision: rosterForCh3.revision,
      expectedIdentityRevision: rosterForCh3.identityRevision!,
      entries: [
        ...rosterForCh3.entries,
        {
          characterId: 'draft:77777777-7777-4777-8777-777777777777',
          name: '顾青',
          role: 'supporting',
          gender: '', age: '', appearance: '', personality: '', background: '', abilities: '', motivation: '', arc: '', notes: '',
          relationships: [],
        },
      ],
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await f.runSlot(notesSlot3, '顾青在塔顶等候多时。', { refreshMode: true, modelId: 'model-b' })
    expect(SummaryRepository.listFinalizedContinuityBefore(4, f.db).find(item => item.chapterNumber === 3)).toMatchObject({
      sourceStatus: 'current',
    })

    const rosterRenameGu = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'rename-guqing',
      expectedRevision: rosterRenameGu.revision,
      expectedIdentityRevision: rosterRenameGu.identityRevision!,
      entries: rosterRenameGu.entries.map(entry => entry.name === '顾青' ? { ...entry, name: '顾长青' } : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await f.runSlot(cardsSlot3, JSON.stringify({ updates: [] }), { refreshMode: true, modelId: 'model-b' })
    expect(SummaryRepository.listFinalizedContinuityBefore(4, f.db).find(item => item.chapterNumber === 3)).toMatchObject({
      sourceStatus: 'current',
    })
  })

  it('factsCharacters 保留抽取时点姓名快照：角色改名后先单刷要点或改名为旧非角色词后先单刷角色卡均保持 current，同时拦截新名缺绑定事实', async () => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    const notesSlot1: FinalizationGenerationSlot = { source: s1, stepKey: 'chapter_notes' }
    const cardsSlot1: FinalizationGenerationSlot = { source: s1, stepKey: 'character_cards' }
    await f.runSlot(notesSlot1, '林岚走进北塔，握住青铜钥匙。')
    await f.runSlot(cardsSlot1, JSON.stringify({ updates: [] }))
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'current' })

    const rosterA = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'rename-lan-to-linzhao',
      expectedRevision: rosterA.revision,
      expectedIdentityRevision: rosterA.identityRevision!,
      entries: rosterA.entries.map(entry => entry.characterId === 'char-lan' ? { ...entry, name: '林昭' } : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await f.runSlot(notesSlot1, '林岚走进北塔，握住青铜钥匙。', { refreshMode: true, modelId: 'model-b' })
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'current' })

    f.db.prepare('UPDATE summary_snapshots_all SET continuity_facts=? WHERE draft_id=1').run(JSON.stringify([{
      category: 'character-state',
      entities: ['林昭'],
      characterRefs: [],
      statement: '林昭已身亡',
      sourceChapter: 1,
      evidence: '林岚走进北塔，握住青铜钥匙。',
    }]))
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'legacy' })

    const f2 = createBookFixture()
    const ch1 = f2.finalizeChapter(1)
    const notesSlotB: FinalizationGenerationSlot = { source: ch1, stepKey: 'chapter_notes' }
    const cardsSlotB: FinalizationGenerationSlot = { source: ch1, stepKey: 'character_cards' }
    await f2.runSlot(notesSlotB, '林岚走进北塔，握住青铜钥匙。')
    await f2.runSlot(cardsSlotB, JSON.stringify({ updates: [] }))
    f2.db.prepare('UPDATE summary_snapshots_all SET continuity_facts=? WHERE draft_id=1').run(JSON.stringify([{
      category: 'plot',
      entities: ['秦川'],
      characterRefs: [],
      statement: '秦川旧事未解',
      sourceChapter: 1,
      evidence: '林岚走进北塔，握住青铜钥匙。',
    }]))
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f2.db)[0]).toMatchObject({ sourceStatus: 'current' })

    const rosterB = CharacterRosterRepository.read(f2.db)
    commitAuthorCharacterRoster(f2.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'rename-lan-to-qinchuan',
      expectedRevision: rosterB.revision,
      expectedIdentityRevision: rosterB.identityRevision!,
      entries: rosterB.entries.map(entry => entry.characterId === 'char-lan' ? { ...entry, name: '秦川' } : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await f2.runSlot(cardsSlotB, JSON.stringify({ updates: [] }), { refreshMode: true, modelId: 'model-b' })
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f2.db)[0]).toMatchObject({ sourceStatus: 'current' })
  })

  it('水位失效后普通修复 saveFinalizedContinuity 清除单步刷新遗留的 factsCharacters 与 preservedCharacterRefs，不把刚修复的章节降级为 legacy', async () => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    const s2 = f.finalizeChapter(2)
    await f.runSlot({ source: s1, stepKey: 'chapter_notes' }, '林岚走进北塔，握住青铜钥匙。')
    await f.runSlot({ source: s1, stepKey: 'character_cards' }, JSON.stringify({ updates: [] }))
    await f.runSlot({ source: s2, stepKey: 'chapter_notes' }, '林岚登上中庭，收起青铜钥匙。')
    await f.runSlot({ source: s2, stepKey: 'character_cards' }, JSON.stringify({ updates: [] }))
    expect(SummaryRepository.listFinalizedContinuityBefore(3, f.db).find(item => item.chapterNumber === 2)).toMatchObject({
      sourceStatus: 'current',
    })

    const roster = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'rename-lan-for-watermark-repair',
      expectedRevision: roster.revision,
      expectedIdentityRevision: roster.identityRevision!,
      entries: roster.entries.map(entry => entry.characterId === 'char-lan' ? { ...entry, name: '林昭' } : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await f.runSlot({ source: s2, stepKey: 'character_cards' }, JSON.stringify({ updates: [] }), {
      refreshMode: true,
      modelId: 'model-b',
    })
    expect(readFrozenCharacterSnapshot(f.db, s2)?.factsCharacters).toEqual([
      { characterId: 'char-lan', displayNameSnapshot: '林岚' },
      { characterId: 'char-shen', displayNameSnapshot: '沈砚' },
    ])
    expect(readFrozenCharacterSnapshot(f.db, s2)?.preservedCharacterRefs).toEqual([
      { characterId: 'char-lan', displayNameSnapshot: '林岚' },
    ])
    expect(SummaryRepository.listFinalizedContinuityBefore(3, f.db).find(item => item.chapterNumber === 2)).toMatchObject({
      sourceStatus: 'current',
    })

    invalidateContinuityProjectionFrom(f.db, 2)
    expect(SummaryRepository.listFinalizedContinuityBefore(3, f.db).find(item => item.chapterNumber === 2)).toMatchObject({
      sourceStatus: 'stale',
    })

    await f.runSlot({ source: s2, stepKey: 'chapter_notes' }, '林岚登上中庭，收起青铜钥匙。', {
      modelId: 'model-b',
    })
    expect(SummaryRepository.listFinalizedContinuityBefore(3, f.db).find(item => item.chapterNumber === 2)).toMatchObject({
      sourceStatus: 'current',
    })
    const repairedFrozen = readFrozenCharacterSnapshot(f.db, s2)
    expect(repairedFrozen?.factsCharacters).toBeUndefined()
    expect(repairedFrozen?.preservedCharacterRefs).toBeUndefined()
  })

  it('无 fcs 历史定稿章含未绑定实体事实时，改名后仅单刷 character_cards 维持 legacy 不误抬升为 current，直至刷新 chapter_notes 后清除', async () => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    const notesSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'character_cards' }
    await f.runSlot(notesSlot, '林岚走进北塔，握住青铜钥匙。')
    await f.runSlot(cardsSlot, JSON.stringify({ updates: [] }))
    f.db.prepare('DELETE FROM character_identity_proposals WHERE proposal_id=?').run(`fcs:${s1.finalizationId}`)
    f.db.prepare('UPDATE summary_snapshots_all SET continuity_facts=? WHERE draft_id=1').run(JSON.stringify([{
      category: 'character-state',
      entities: ['林岚'],
      statement: '林岚已身亡',
      sourceChapter: 1,
      evidence: '林岚走进北塔，握住青铜钥匙。',
    }]))
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'legacy' })

    const roster = CharacterRosterRepository.read(f.db)
    commitAuthorCharacterRoster(f.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'rename-lan-legacy-unbound',
      expectedRevision: roster.revision,
      expectedIdentityRevision: roster.identityRevision!,
      entries: roster.entries.map(entry => entry.characterId === 'char-lan' ? { ...entry, name: '林昭' } : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await f.runSlot(cardsSlot, JSON.stringify({ updates: [] }), { refreshMode: true, modelId: 'model-b' })
    expect(readFrozenCharacterSnapshot(f.db, s1)?.factsLegacyUnbound).toBe(true)
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'legacy' })

    await f.runSlot(cardsSlot, JSON.stringify({ updates: [] }), { refreshMode: true, modelId: 'model-b' })
    expect(readFrozenCharacterSnapshot(f.db, s1)?.factsLegacyUnbound).toBe(true)
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'legacy' })

    await f.runSlot(notesSlot, '林岚走进北塔，握住青铜钥匙。', { refreshMode: true, modelId: 'model-b' })
    expect(readFrozenCharacterSnapshot(f.db, s1)?.factsLegacyUnbound).toBeUndefined()
    expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'current' })

    const fEmpty = createBookFixture()
    const sEmpty = fEmpty.finalizeChapter(1)
    const emptyNotesSlot: FinalizationGenerationSlot = { source: sEmpty, stepKey: 'chapter_notes' }
    const emptyCardsSlot: FinalizationGenerationSlot = { source: sEmpty, stepKey: 'character_cards' }
    await fEmpty.runSlot(emptyNotesSlot, '林岚走进北塔，握住青铜钥匙。')
    await fEmpty.runSlot(emptyCardsSlot, JSON.stringify({ updates: [] }))
    fEmpty.db.prepare('DELETE FROM character_identity_proposals WHERE proposal_id=?').run(`fcs:${sEmpty.finalizationId}`)
    invalidateContinuityProjectionFrom(fEmpty.db, 1)
    await fEmpty.runSlot(emptyNotesSlot, '林岚走进北塔，握住青铜钥匙。', { modelId: 'model-b' })
    const storedEmptyFacts = JSON.parse(
      String((fEmpty.db.prepare('SELECT continuity_facts FROM summary_snapshots_all WHERE draft_id=1').get() as { continuity_facts: string }).continuity_facts),
    ) as Array<{ entities: string[]; characterRefs?: unknown[] }>
    expect(storedEmptyFacts.some(fact => fact.entities.includes('林岚') && Array.isArray(fact.characterRefs) && fact.characterRefs.length === 0)).toBe(true)
    expect(SummaryRepository.listFinalizedContinuityBefore(2, fEmpty.db)[0]).toMatchObject({ sourceStatus: 'legacy' })

    const rosterEmpty = CharacterRosterRepository.read(fEmpty.db)
    commitAuthorCharacterRoster(fEmpty.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'rename-lan-legacy-empty-refs',
      expectedRevision: rosterEmpty.revision,
      expectedIdentityRevision: rosterEmpty.identityRevision!,
      entries: rosterEmpty.entries.map(entry => entry.characterId === 'char-lan' ? { ...entry, name: '林昭' } : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await fEmpty.runSlot(emptyCardsSlot, JSON.stringify({ updates: [] }), { refreshMode: true, modelId: 'model-b' })
    expect(readFrozenCharacterSnapshot(fEmpty.db, sEmpty)?.factsLegacyUnbound).toBe(true)
    expect(SummaryRepository.listFinalizedContinuityBefore(2, fEmpty.db)[0]).toMatchObject({ sourceStatus: 'legacy' })

    invalidateContinuityProjectionFrom(fEmpty.db, 1)
    await fEmpty.runSlot(emptyNotesSlot, '林岚走进北塔，握住青铜钥匙。', { modelId: 'model-c' })
    expect(readFrozenCharacterSnapshot(fEmpty.db, sEmpty)?.factsLegacyUnbound).toBeUndefined()
    expect(SummaryRepository.listFinalizedContinuityBefore(2, fEmpty.db)[0]).toMatchObject({ sourceStatus: 'current' })

    const fPartial = createBookFixture()
    const sPartial = fPartial.finalizeChapter(1)
    const partialNotesSlot: FinalizationGenerationSlot = { source: sPartial, stepKey: 'chapter_notes' }
    const partialCardsSlot: FinalizationGenerationSlot = { source: sPartial, stepKey: 'character_cards' }
    await fPartial.runSlot(partialNotesSlot, '林岚走进北塔，握住青铜钥匙。')
    await fPartial.runSlot(partialCardsSlot, JSON.stringify({ updates: [] }))
    fPartial.db.prepare('DELETE FROM character_identity_proposals WHERE proposal_id=?').run(`fcs:${sPartial.finalizationId}`)
    fPartial.db.prepare('UPDATE summary_snapshots_all SET continuity_facts=? WHERE draft_id=1').run(JSON.stringify([{
      category: 'character-state',
      entities: ['林岚', '沈砚'],
      characterRefs: [{ characterId: 'char-shen', displayNameSnapshot: '沈砚' }],
      statement: '林岚与沈砚曾在北塔碰面',
      sourceChapter: 1,
      evidence: '林岚走进北塔，握住青铜钥匙。',
    }]))
    expect(SummaryRepository.listFinalizedContinuityBefore(2, fPartial.db)[0]).toMatchObject({ sourceStatus: 'legacy' })

    const rosterPartial = CharacterRosterRepository.read(fPartial.db)
    commitAuthorCharacterRoster(fPartial.db, {
      schemaVersion: CHARACTER_ROSTER_SCHEMA_VERSION,
      intent: 'manual_edit',
      operationId: 'rename-lan-legacy-partial-refs',
      expectedRevision: rosterPartial.revision,
      expectedIdentityRevision: rosterPartial.identityRevision!,
      entries: rosterPartial.entries.map(entry => entry.characterId === 'char-lan' ? { ...entry, name: '林昭' } : entry),
    }, { projectId: 'project', epoch: 'epoch' }, () => {})

    await fPartial.runSlot(partialCardsSlot, JSON.stringify({ updates: [] }), { refreshMode: true, modelId: 'model-b' })
    expect(readFrozenCharacterSnapshot(fPartial.db, sPartial)?.factsLegacyUnbound).toBe(true)
    expect(SummaryRepository.listFinalizedContinuityBefore(2, fPartial.db)[0]).toMatchObject({ sourceStatus: 'legacy' })
  })

  it('末章作废留下失效 cs_provenance 时，重算早章不覆盖也不清空仍在生效的中间章权威状态；水位失效旧列归属不阻断前序章单步刷新', async () => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    const s2 = f.finalizeChapter(2)
    const s3 = f.finalizeChapter(3)

    await f.runSlot({ source: s1, stepKey: 'chapter_notes' }, '林岚走进北塔。')
    await f.runSlot({ source: s1, stepKey: 'character_cards' }, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '北塔', recentEvents: '第1章进北塔' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
      }],
    }))
    await f.runSlot({ source: s2, stepKey: 'chapter_notes' }, '林岚登上中庭。')
    await f.runSlot({ source: s2, stepKey: 'character_cards' }, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '中庭', keyItems: '青铜钥匙', recentEvents: '第2章登中庭' },
        evidence: evidenceOf(CHAPTER_PROSE[2], '林岚登上中庭，收起青铜钥匙。'),
      }],
    }))
    await f.runSlot({ source: s3, stepKey: 'chapter_notes' }, '林岚抵达塔顶。')
    await f.runSlot({ source: s3, stepKey: 'character_cards' }, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '塔顶', recentEvents: '第3章抵达塔顶' },
        evidence: evidenceOf(CHAPTER_PROSE[3], '林岚抵达塔顶，俯瞰群山。'),
      }],
    }))

    f.db.prepare("UPDATE drafts_all SET status='archived' WHERE id=3").run()

    await f.runSlot({ source: s1, stepKey: 'character_cards' }, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '北塔一层', recentEvents: '第1章重算' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
      }],
    }), { refreshMode: true, modelId: 'model-b' })

    expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('char-lan')).not.toBe('北塔一层')
    const currentStates = latestNodesBefore(SummaryRepository.readContinuityNodesForWriting(['char-lan'], f.db), 4).states
    expect(currentStates.find(node => node.aspect === 'location')?.value).toBe('中庭')
    const beforeCh2States = latestNodesBefore(SummaryRepository.readContinuityNodesForWriting(['char-lan'], f.db), 2).states
    expect(beforeCh2States.find(node => node.aspect === 'location')?.value).toBe('北塔一层')

    const corruptProv = JSON.parse(f.db.prepare('SELECT cs_provenance FROM characters WHERE character_id=?').pluck().get('char-lan') as string) as Record<string, unknown>
    corruptProv.location = {
      kind: 'derived',
      source: s1,
      revision: 5,
      sourceOrder: { continuityEpoch: 'project:0', chapterNumber: 1, authoritativeFinalizationRevision: 1 },
    }
    f.db.prepare('UPDATE characters SET cs_location=?, cs_provenance=? WHERE character_id=?')
      .run('北塔一层', JSON.stringify(corruptProv), 'char-lan')

    await f.runSlot({ source: s1, stepKey: 'character_cards' }, JSON.stringify({ updates: [] }), {
      refreshMode: true,
      modelId: 'model-b',
    })
    expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('char-lan')).toBe('中庭')

    f.db.prepare("UPDATE drafts_all SET status='finalized' WHERE id=3").run()
    f.db.prepare('UPDATE summary_snapshots_all SET projection_generation=0 WHERE draft_id=3').run()
    f.db.prepare("UPDATE continuity_projection_meta SET generation=2, stale_from_chapter=3 WHERE id='main'").run()
    const provWithInvalidatedHigherEpoch = JSON.parse(
      f.db.prepare('SELECT cs_provenance FROM characters WHERE character_id=?').pluck().get('char-lan') as string,
    ) as Record<string, unknown>
    provWithInvalidatedHigherEpoch.keyItems = {
      kind: 'derived',
      source: s3,
      revision: 6,
      sourceOrder: { continuityEpoch: 'project:1', chapterNumber: 3, authoritativeFinalizationRevision: 1 },
    }
    f.db.prepare('UPDATE characters SET cs_key_items=?, cs_provenance=? WHERE character_id=?')
      .run('作废塔顶旧物', JSON.stringify(provWithInvalidatedHigherEpoch), 'char-lan')

    const refreshedCh2 = await f.runSlot({ source: s2, stepKey: 'character_cards' }, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '中庭西侧', keyItems: '中庭青铜钥匙', recentEvents: '第2章重刷' },
        evidence: evidenceOf(CHAPTER_PROSE[2], '林岚登上中庭，收起青铜钥匙。'),
      }],
    }), { refreshMode: true, modelId: 'model-b' })
    expect(refreshedCh2.effect).toMatchObject({ stepKey: 'character_cards', applied: 3 })
    expect(f.db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get('char-lan')).toBe('中庭青铜钥匙')
  })

  it('C1: 已封存的 character_cards 刷新随水位失效后，不复活已被替代的旧生效结果，也不把已封存过期刷新误标为待处理或可单刷', async () => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    const notesSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'character_cards' }

    await f.runSlot(notesSlot, '林岚走进北塔，握住青铜钥匙。')
    const baseCards = await f.runSlot(cardsSlot, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '北塔一层', recentEvents: '走进北塔' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
      }],
    }))
    expect(baseCards.effect.stepKey).toBe('character_cards')
    if (baseCards.effect.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
    expect(baseCards.effect.proposalBatchId).toBeUndefined()

    const refreshedCards = await f.runSlot(cardsSlot, JSON.stringify({
      updates: [
        {
          characterId: 'char-lan',
          currentState: { location: '北塔二层', recentEvents: '在北塔握住钥匙' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
        },
        {
          name: '秦川',
          currentState: { location: '门外', recentEvents: '驻足门外' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '新来客秦川在门外驻足。'),
        },
      ],
    }), { refreshMode: true, modelId: 'model-b' })
    expect(refreshedCards.effect.stepKey).toBe('character_cards')
    if (refreshedCards.effect.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
    expect(refreshedCards.effect.proposalBatchId).toBeTruthy()

    invalidateContinuityProjectionFrom(f.db, 1)

    const staleCardsRead = f.owner.readFinalizationGeneration({ slot: cardsSlot })
    expect(staleCardsRead).not.toBeNull()
    expect(staleCardsRead?.effect).toBeUndefined()
    expect(staleCardsRead?.latestRefresh).toBeUndefined()
    expect(canRegenerateFinalizationStep(staleCardsRead, true)).toBe(false)
    expect(() => f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'model-b', refreshMode: true }))
      .toThrow('GENERATION_FINALIZATION_PREDECESSOR_REQUIRED')

    await f.runSlot(notesSlot, '水位推进后重建第一章要点：林岚走进北塔。', { modelId: 'model-a' })
    expect(() => f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'model-b', refreshMode: true }))
      .toThrow('GENERATION_FINALIZATION_SLOT_CONFLICT')
    const repairedCardsBegin = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'model-a' })
    expect(repairedCardsBegin.effect).toBeUndefined()
    expect(repairedCardsBegin.context.refreshMode).toBeUndefined()
    expect(repairedCardsBegin.view.handle.runId).not.toBe(baseCards.recovery.view.handle.runId)
    expect(repairedCardsBegin.view.handle.runId).not.toBe(refreshedCards.recovery.view.handle.runId)

    const fLegacy = createBookFixture()
    const sLegacy = fLegacy.finalizeChapter(1)
    SummaryRepository.saveFinalizedContinuity({
      draftId: sLegacy.draftId,
      chapterNumber: 1,
      source: sLegacy,
      chapterNotes: '旧章要点：林岚走进北塔。',
      facts: [{
        category: 'plot',
        entities: ['林岚'],
        characterRefs: [{ characterId: 'char-lan', displayNameSnapshot: '林岚' }],
        statement: '林岚走进北塔',
        sourceChapter: 1,
        evidence: '林岚走进北塔，握住青铜钥匙。',
      }],
      projectionGeneration: 0,
    }, fLegacy.db)
    const legacyNotesSlot: FinalizationGenerationSlot = { source: sLegacy, stepKey: 'chapter_notes' }
    const legacyCardsSlot: FinalizationGenerationSlot = { source: sLegacy, stepKey: 'character_cards' }
    await fLegacy.runSlot(legacyNotesSlot, '林岚走进北塔，握住青铜钥匙。', { refreshMode: true, modelId: 'model-b' })
    await fLegacy.runSlot(legacyCardsSlot, JSON.stringify({
      updates: [{
        name: '秦川',
        currentState: { location: '门外', recentEvents: '在门外驻足' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '新来客秦川在门外驻足。'),
      }],
    }), { refreshMode: true, modelId: 'model-b' })

    invalidateContinuityProjectionFrom(fLegacy.db, 1)

    const legacyNotesRead = fLegacy.owner.readFinalizationGeneration({ slot: legacyNotesSlot })
    expect(legacyNotesRead).not.toBeNull()
    expect(legacyNotesRead?.effect).toBeUndefined()
    expect(legacyNotesRead?.latestRefresh).toBeUndefined()
    expect(legacyNotesRead?.context.refreshMode).toBe(true)
    expect(canRegenerateFinalizationStep(legacyNotesRead, true)).toBe(false)

    const legacyCardsRead = fLegacy.owner.readFinalizationGeneration({ slot: legacyCardsSlot })
    expect(legacyCardsRead).not.toBeNull()
    expect(legacyCardsRead?.effect).toBeUndefined()
    expect(legacyCardsRead?.latestRefresh).toBeUndefined()
    expect(legacyCardsRead?.context.refreshMode).toBe(true)
    expect(canRegenerateFinalizationStep(legacyCardsRead, true)).toBe(false)
  })

  it('C2: 历史定稿章在已封存刷新过期后执行普通修复不误走 refreshMode，也不挂载到相邻槽位的刷新根，未封存刷新仍受 refreshMode:false 保护', async () => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    SummaryRepository.saveFinalizedContinuity({
      draftId: s1.draftId,
      chapterNumber: 1,
      source: s1,
      chapterNotes: '旧章要点：林岚走进北塔。',
      facts: [{
        category: 'plot',
        entities: ['林岚'],
        characterRefs: [{ characterId: 'char-lan', displayNameSnapshot: '林岚' }],
        statement: '林岚走进北塔',
        sourceChapter: 1,
        evidence: '林岚走进北塔，握住青铜钥匙。',
      }],
      projectionGeneration: 0,
    }, f.db)
    const notesSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'character_cards' }

    const notesRefresh = await f.runSlot(notesSlot, '林岚走进北塔，握住青铜钥匙。', { refreshMode: true, modelId: 'model-b' })
    const cardsRefresh = await f.runSlot(cardsSlot, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '北塔', recentEvents: '走进北塔' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
      }],
    }), { refreshMode: true, modelId: 'model-b' })

    invalidateContinuityProjectionFrom(f.db, 1)

    const repairWithRetryId = f.owner.beginFinalizationGeneration({
      slot: notesSlot,
      modelId: 'model-a',
      retryRunId: notesRefresh.recovery.view.handle.runId,
    })
    expect(repairWithRetryId.context.refreshMode).toBeUndefined()
    expect(repairWithRetryId.modelId).toBe('model-a')
    expect(repairWithRetryId.view.handle.rootActionId).not.toBe(notesRefresh.recovery.view.handle.rootActionId)
    expect(repairWithRetryId.view.handle.rootActionId).not.toBe(cardsRefresh.recovery.view.handle.rootActionId)

    f.setReply(() => '水位推进后普通修复要点：林岚走进北塔。')
    const repairedExec = await f.owner.executeFinalizationGeneration({ handle: repairWithRetryId.view.handle })
    f.owner.commitFinalizationGeneration({ handle: repairWithRetryId.view.handle, artifact: f.artifactOf(repairedExec) })

    f.setReply(() => { throw new Error('GENERATION_PROVIDER_FAILED') })
    const unsealedRefresh = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'model-b', refreshMode: true })
    await f.owner.executeFinalizationGeneration({ handle: unsealedRefresh.view.handle })
    expect(() => f.owner.beginFinalizationGeneration({
      slot: notesSlot,
      modelId: 'model-a',
      retryRunId: unsealedRefresh.view.handle.runId,
      refreshMode: false,
    })).toThrow('GENERATION_FINALIZATION_SLOT_INVALID')

    const fExplicitFalse = createBookFixture()
    const s2 = fExplicitFalse.finalizeChapter(1)
    SummaryRepository.saveFinalizedContinuity({
      draftId: s2.draftId,
      chapterNumber: 1,
      source: s2,
      chapterNotes: '旧章要点：林岚走进北塔。',
      facts: [{
        category: 'plot',
        entities: ['林岚'],
        characterRefs: [{ characterId: 'char-lan', displayNameSnapshot: '林岚' }],
        statement: '林岚走进北塔',
        sourceChapter: 1,
        evidence: '林岚走进北塔，握住青铜钥匙。',
      }],
      projectionGeneration: 0,
    }, fExplicitFalse.db)
    const notesSlot2: FinalizationGenerationSlot = { source: s2, stepKey: 'chapter_notes' }
    const cardsSlot2: FinalizationGenerationSlot = { source: s2, stepKey: 'character_cards' }
    const notesRefresh2 = await fExplicitFalse.runSlot(notesSlot2, '林岚走进北塔，握住青铜钥匙。', { refreshMode: true, modelId: 'model-b' })
    const cardsRefresh2 = await fExplicitFalse.runSlot(cardsSlot2, JSON.stringify({ updates: [] }), { refreshMode: true, modelId: 'model-b' })
    invalidateContinuityProjectionFrom(fExplicitFalse.db, 1)

    const repairExplicitFalse = fExplicitFalse.owner.beginFinalizationGeneration({
      slot: notesSlot2,
      modelId: 'model-a',
      retryRunId: notesRefresh2.recovery.view.handle.runId,
      refreshMode: false,
    })
    expect(repairExplicitFalse.context.refreshMode).toBeUndefined()
    expect(repairExplicitFalse.modelId).toBe('model-a')
    expect(repairExplicitFalse.view.handle.rootActionId).not.toBe(cardsRefresh2.recovery.view.handle.rootActionId)
  })

  it('C3: 刷新候选已完成但提交中断时，即使已用满尝试上限仍可零次额外请求复用提交；提示词变更后只读判为 GENERATION_SOURCE_CHANGED 并改开新运行', async () => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    const notesSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source: s1, stepKey: 'character_cards' }

    await f.runSlot(notesSlot, '林岚走进北塔。')
    await f.runSlot(cardsSlot, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '北塔一层', recentEvents: '进入北塔' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
      }],
    }))

    let cardsAttempt = 0
    f.setReply(() => {
      cardsAttempt += 1
      if (cardsAttempt < 2) return '坏JSON{{{'
      return JSON.stringify({
        updates: [{
          characterId: 'char-lan',
          currentState: { location: '北塔三层', recentEvents: '一次修复后完成' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
        }],
      })
    })
    const cardsRefreshBegin = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'model-b', refreshMode: true })
    await f.owner.executeFinalizationGeneration({ handle: cardsRefreshBegin.view.handle })
    const runsRepo = new GenerationRunRepository(() => f.db)
    const cardsBudget = runsRepo.budget(cardsRefreshBegin.view.handle.rootActionId)
    expect(cardsBudget.attempts.length).toBe(2)
    f.db.prepare("UPDATE generation_roots SET budget_json = json_set(budget_json, '$.maxPhysicalRequests', 2) WHERE root_action_id = ?")
      .run(cardsRefreshBegin.view.handle.rootActionId)

    const readInterruptedCards = f.owner.readFinalizationGeneration({ slot: cardsSlot })
    expect(readInterruptedCards?.latestRefresh).toMatchObject({
      state: 'failed',
      failureCode: null,
      attemptCount: 2,
    })

    const callsBeforeReuse = f.dispatchSpy.mock.calls.length
    const reusedCardsBegin = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'model-b', refreshMode: true })
    expect(reusedCardsBegin.view.handle.runId).toBe(cardsRefreshBegin.view.handle.runId)
    const replayedCardsExec = await f.owner.executeFinalizationGeneration({ handle: reusedCardsBegin.view.handle })
    const committedCards = f.owner.commitFinalizationGeneration({
      handle: reusedCardsBegin.view.handle,
      artifact: f.artifactOf(replayedCardsExec),
    })
    expect(committedCards).toMatchObject({ stepKey: 'character_cards', applied: 2 })
    expect(f.dispatchSpy.mock.calls.length).toBe(callsBeforeReuse)

    f.setReply(() => '林岚走进北塔，握住青铜钥匙并察觉门外动静。')
    const notesRefreshBegin = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'model-b', refreshMode: true })
    await f.owner.executeFinalizationGeneration({ handle: notesRefreshBegin.view.handle })
    expect(f.owner.readFinalizationGeneration({ slot: notesSlot })?.latestRefresh).toMatchObject({
      state: 'failed',
      failureCode: null,
      attemptCount: 1,
    })

    f.setPromptSuffix('\n补充提示词版本 v2')
    expect(f.owner.readFinalizationGeneration({ slot: notesSlot })?.latestRefresh).toMatchObject({
      state: 'failed',
      failureCode: 'GENERATION_SOURCE_CHANGED',
    })
    const freshAfterPromptChange = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'model-b', refreshMode: true })
    expect(freshAfterPromptChange.view.handle.runId).not.toBe(notesRefreshBegin.view.handle.runId)
  })

  it('#1642 circuit-broken 与 chapter-failed 标记已处理后仍放行 refreshMode:true 重抽，且水位失效红线保持拒绝', async () => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    const s2 = f.finalizeChapter(2)
    const notes1: FinalizationGenerationSlot = { source: s1, stepKey: 'chapter_notes' }
    const cards1: FinalizationGenerationSlot = { source: s1, stepKey: 'character_cards' }
    const notes2: FinalizationGenerationSlot = { source: s2, stepKey: 'chapter_notes' }
    const cards2: FinalizationGenerationSlot = { source: s2, stepKey: 'character_cards' }

    await f.runSlot(notes1, '林岚走进北塔，握住青铜钥匙。')
    f.setReply(() => '不是合法JSON{{{')
    const failedBegin = f.owner.beginFinalizationGeneration({ slot: cards1, modelId: 'model-a' })
    await f.owner.executeFinalizationGeneration({ handle: failedBegin.view.handle })
    upsertFinalizedCharacterRepair(f.db, {
      finalizationId: s1.finalizationId, draftId: s1.draftId, chapterNumber: 1, chapterTitle: '第1章',
      kind: 'chapter-failed', failureCode: 'FINALIZED_CHARACTER_UPDATES_INVALID',
      summary: '格式无效', failedItems: [{ characterName: '第 1 章', code: 'FINALIZED_CHARACTER_UPDATES_INVALID', reason: '格式无效' }],
    })
    markFinalizedCharacterRepairHandled(f.db, s1.finalizationId)
    expect(hasRecordedFinalizedCharacterRepair(f.db, s1.finalizationId)).toBe(true)

    const ch1Read = f.owner.readFinalizationGeneration({ slot: cards1 })
    expect(ch1Read).not.toBeNull()
    expect(canRegenerateFinalizationStep(ch1Read, false)).toBe(false)
    expect(canRegenerateFinalizationStep(ch1Read, true)).toBe(true)
    expect(canRegenerateFinalizationStep({ ...ch1Read!, view: { ...ch1Read!.view, status: 'sealed' as never } }, true)).toBe(false)

    const ch1Refreshed = await f.runSlot(cards1, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '北塔一层', recentEvents: '标记已处理后重抽成功' },
        evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
      }],
    }), { refreshMode: true, modelId: 'model-b' })
    expect(ch1Refreshed.effect).toMatchObject({ stepKey: 'character_cards', applied: 2 })
    expect(hasRecordedFinalizedCharacterRepair(f.db, s1.finalizationId)).toBe(false)

    await f.runSlot(notes2, '林岚登上中庭，收起青铜钥匙。')
    upsertFinalizedCharacterRepair(f.db, {
      finalizationId: s2.finalizationId, draftId: s2.draftId, chapterNumber: 2, chapterTitle: '第2章',
      kind: 'circuit-broken', failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '已熔断跳过', failedItems: [],
    })
    markFinalizedCharacterRepairHandled(f.db, s2.finalizationId)
    expect(f.owner.readFinalizationGeneration({ slot: cards2 })).toBeNull()
    expect(canRegenerateFinalizationStep(null, true)).toBe(true)

    const ch2Refreshed = await f.runSlot(cards2, JSON.stringify({
      updates: [{
        characterId: 'char-lan',
        currentState: { location: '中庭', recentEvents: '熔断标记处理后重抽成功' },
        evidence: evidenceOf(CHAPTER_PROSE[2], '林岚登上中庭，收起青铜钥匙。'),
      }],
    }), { refreshMode: true, modelId: 'model-b' })
    expect(ch2Refreshed.effect).toMatchObject({ stepKey: 'character_cards', applied: 2 })
    expect(hasRecordedFinalizedCharacterRepair(f.db, s2.finalizationId)).toBe(false)

    invalidateContinuityProjectionFrom(f.db, 2)
    upsertFinalizedCharacterRepair(f.db, {
      finalizationId: s2.finalizationId, draftId: s2.draftId, chapterNumber: 2, chapterTitle: '第2章',
      kind: 'circuit-broken', failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '已熔断跳过', failedItems: [],
    })
    markFinalizedCharacterRepairHandled(f.db, s2.finalizationId)
    expect(() => f.owner.beginFinalizationGeneration({ slot: cards2, modelId: 'model-b', refreshMode: true }))
      .toThrow('GENERATION_FINALIZATION_PREDECESSOR_REQUIRED')
  })

  it('#1642 已封存 partial 提交随水位失效时拒刷，无 fcr: 记录的普通未封存失败章也严格拒收 refreshMode:true', async () => {
    const f = createBookFixture()
    const s1 = f.finalizeChapter(1)
    const s2 = f.finalizeChapter(2)
    const notes1: FinalizationGenerationSlot = { source: s1, stepKey: 'chapter_notes' }
    const cards1: FinalizationGenerationSlot = { source: s1, stepKey: 'character_cards' }
    const notes2: FinalizationGenerationSlot = { source: s2, stepKey: 'chapter_notes' }
    const cards2: FinalizationGenerationSlot = { source: s2, stepKey: 'character_cards' }

    await f.runSlot(notes1, '林岚走进北塔，握住青铜钥匙。')
    f.setReply(() => JSON.stringify({
      updates: [
        {
          characterId: 'char-lan',
          currentState: { location: '北塔一层', recentEvents: '走进北塔' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '林岚走进北塔，握住青铜钥匙。'),
        },
        {
          characterId: 'char-shen',
          currentState: { location: '不存在的地方' },
          evidence: { text: '正文里没有这句引文' },
        },
        {
          name: '秦川',
          currentState: { location: '门外', recentEvents: '驻足门外' },
          evidence: evidenceOf(CHAPTER_PROSE[1], '新来客秦川在门外驻足。'),
        },
      ],
    }))
    const partialBegin = f.owner.beginFinalizationGeneration({ slot: cards1, modelId: 'model-a' })
    const partialExec = await f.owner.executeFinalizationGeneration({ handle: partialBegin.view.handle })
    const partialCommit = f.owner.commitFinalizationGeneration({
      handle: partialBegin.view.handle,
      artifact: f.artifactOf(partialExec),
      allowPartialCommit: true,
    })
    expect(partialCommit).toMatchObject({ stepKey: 'character_cards', partialRepair: { failedCount: 1 } })

    invalidateContinuityProjectionFrom(f.db, 1)
    const stalePartialRead = f.owner.readFinalizationGeneration({ slot: cards1 })
    expect(stalePartialRead).not.toBeNull()
    expect(stalePartialRead?.effect).toBeUndefined()
    expect(canRegenerateFinalizationStep(stalePartialRead, true)).toBe(false)

    await f.runSlot(notes1, '水位推进后重建第 1 章要点。', { modelId: 'model-a' })
    expect(() => f.owner.beginFinalizationGeneration({ slot: cards1, modelId: 'model-b', refreshMode: true }))
      .toThrow('GENERATION_FINALIZATION_SLOT_CONFLICT')

    await f.runSlot(notes2, '林岚登上中庭，收起青铜钥匙。')
    f.setReply(() => '不是合法JSON{{{')
    const plainFailed = f.owner.beginFinalizationGeneration({ slot: cards2, modelId: 'model-a' })
    await f.owner.executeFinalizationGeneration({ handle: plainFailed.view.handle })
    expect(hasRecordedFinalizedCharacterRepair(f.db, s2.finalizationId)).toBe(false)
    expect(() => f.owner.beginFinalizationGeneration({ slot: cards2, modelId: 'model-b', refreshMode: true }))
      .toThrow('GENERATION_FINALIZATION_SLOT_CONFLICT')
  })
})
