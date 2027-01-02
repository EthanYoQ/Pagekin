import { prepareCanonicalStorageFixture } from '../../../test/helpers/canonical-project-fixture'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, expect, it, vi } from 'vitest'
import { createMainGenerationOwner } from '../main-generation-owner'
import { FinalizationGeneration } from '../finalization-generation'
import { withPartialFinalizedCharacterCommitScope } from '../finalized-character-generation-proof'
import {
  hasOpenFinalizedCharacterRepair,
  listOpenFinalizedCharacterRepairs,
  upsertFinalizedCharacterRepair,
} from '../finalized-character-repair-store'
import { CharacterProposalService } from '../character-proposal-service'
import { proveCharacterProposal } from '../generation-character-proposal-proof'
import { ModelExecutionLeaseRegistry } from '../model-execution-lease'
import { readMainGenerationPolicy } from '../main-generation-plan'
import { buildGenerationSourceBinding, rebuildGenerationSourceBinding } from '../generation-source-binding'
import { FinalizationRepository } from '../../repositories/finalization-repository'
import { ChapterDeletionRepository } from '../../repositories/chapter-deletion-repository'
import { DraftRepository } from '../../repositories/draft-repository'
import { countDraftUnits } from '../../../src/shared/draft-units'
import { SummaryRepository, invalidateContinuityProjectionFrom } from '../../repositories/summary-repository'
import { refreshCharacterIdentityProjection } from '../../repositories/character-roster-repository'
import { PostProcessRepository } from '../../repositories/post-process-repository'
import { canRegenerateFinalizationStep, isReusableCompletedRefresh, refreshRetryRunId } from '../../../src/shared/finalization-generation'
import { getProjectDb } from '../../database'
import { GenerationRunRepository, textHash } from '../../repositories/generation-run-repository'
import { UNSETTLED_ROOTS, admitGenerationLedger } from '../../repositories/generation-ledger-admission'
import { damageLedger, enumerations, failingCalls, rootCount, type DamagedColumn } from './ledger-seal-fixture'
import { generationOutputContract, type BeginGenerationRequest } from '../../../src/shared/generation-owner-contract'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import type { GenerationRunServiceDependencies } from '../generation-run-service'
import type { MainGenerationExecuteReceipt } from '../../../src/services/generation/generation-runtime'
import { parseFinalizedCharacterStateResponse } from '../../../src/shared/finalized-continuity'
import { getBuiltinPromptTemplate } from '../../../src/services/builtin-prompt-templates'
import * as portableAuthority from '../portable-current-authority'
import { registerAsReopenDraft, reopenWithContent } from '../../../test/helpers/reopened-draft'

vi.mock('../../database', async importOriginal => ({ ...await importOriginal<typeof import('../../database')>(), getProjectDb: vi.fn() }))
const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); vi.restoreAllMocks() })
const prose = '林岚走进了北塔。'

function fixture(dispatch?: GenerationRunServiceDependencies['dispatch'], options: { content?: string; chapterTitle?: string; writingLanguage?: 'en-US'; builtinPrompts?: boolean; beforeFinalize?: (db: import('better-sqlite3').Database) => void; seed?: (db: import('better-sqlite3').Database) => void; transferOrigin?: () => string | undefined; secondCharacter?: boolean; model?: Partial<ModelProfile> } = {}) {
  const content = options.content ?? prose
  const base = path.resolve('.runtime/.cache/novel-quality-modernization/finalization-generation-tests')
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'owner-'))
  prepareCanonicalStorageFixture(root)
  let db = new Database(path.join(root,'.ai-novel','project.db'))
  vi.mocked(getProjectDb).mockReturnValue(db)
  db.exec("INSERT INTO characters(name,character_id,cs_provenance) VALUES('林岚','character-lan','{}')")
  if (options.secondCharacter) db.exec("INSERT INTO characters(name,character_id,cs_provenance) VALUES('沈砚','character-shen','{}')")
  db.exec("INSERT INTO project_core(id,project_name) VALUES('main','合成定稿'); INSERT INTO blueprints(chapter_number,title) VALUES(1,'北塔'); INSERT INTO contents(id,body) VALUES(1,'旧稿'); INSERT INTO drafts_all(id,chapter_number,version,status,content_id,word_count) VALUES(1,1,1,'draft',1,2)")
  if (options.writingLanguage) db.prepare("UPDATE project_core SET writing_language=? WHERE id='main'").run(options.writingLanguage)
  options.beforeFinalize?.(db)
  FinalizationRepository.commit({ finalizationId: 'finalized-1', draftId: 1, chapterNumber: 1, chapterTitle: options.chapterTitle ?? '北塔',
    content, contentHash: textHash(content), contentRevision: 1, targetFileName: '第一章.txt' })
  const characterId = db.prepare("SELECT character_id FROM characters WHERE name='林岚'").pluck().get() as string
  options.seed?.(db)
  const model: ModelProfile = { id: 'synthetic', name: '合成模型', provider: 'openai', protocol: 'openai', modelName: 'gpt-4.1',
    apiKey: 'synthetic-fixture-key', baseUrl: 'https://api.openai.com/v1', temperature: 0.7, maxTokens: 2048, purposes: ['generation'],
    capabilities: { contextWindowTokens: 32768, maxOutputTokens: 2048, reasoning: false, structuredOutput: true, usage: true }, ...options.model }
  const response = (updates = [{ characterId, currentState: { location: '北塔' }, evidence: { start: 0, end: content.length, text: content } }]) => JSON.stringify({ updates })
  const dispatchSpy = vi.fn<GenerationRunServiceDependencies['dispatch']>(dispatch ?? (async (_request, options) => {
    options.onVisible({ kind: 'delta', text: response() }); return { finishReason: 'stop', usage: null }
  }))
  let promptNote = ''
  const deps = { db, projectStorageRoot: root, globalDataRoot: root, readBuiltinPrompt: (key: string) => JSON.stringify(options.builtinPrompts
    ? getBuiltinPromptTemplate(key, options.writingLanguage ?? 'zh-CN')
    : {key,systemRole:'合成定稿编辑',content:`正文：{{chapter_content}} 角色：{{existing_cards_json}}${promptNote}`}) }
  const removedModels = new Set<string>()
  let modelSettingsReadable = true
  const byId = (id: string): ModelProfile | null => {
    if (!modelSettingsReadable) throw new Error('LLM_MODEL_CONFIG_CORRUPT')
    return removedModels.has(id) ? null : id === 'synthetic-b' ? { ...model, id, name: '合成模型 B', modelName: 'gpt-4.1-mini' } : model
  }
  let current = true
  const makeOwner = (epoch: string) => createMainGenerationOwner({ database: db, projectId: 'project', epoch,
    assertCurrent: () => { if (!current) throw new Error('GENERATION_EPOCH_STALE') },
    leases: new ModelExecutionLeaseRegistry({ loadModel: byId }), loadModel: byId, dispatch: dispatchSpy,
    buildBinding: (selection, modelReceipt, policy) => buildGenerationSourceBinding(deps, { ...selection, projectId: 'project', epoch,
      modelReceipt, policy, outputContract: generationOutputContract(selection) }).binding,
    rebuildBinding: (previous, modelReceipt) => rebuildGenerationSourceBinding(deps, previous, epoch, modelReceipt, readMainGenerationPolicy(previous.sourceManifest.policy)).binding,
    transferOrigin: options.transferOrigin,
  })
  const owner=makeOwner('epoch')
  const reopen=()=>{owner.suspendForProjectClose();db.close();db=new Database(path.join(root,'.ai-novel','project.db'));admitGenerationLedger(db);deps.db=db;vi.mocked(getProjectDb).mockReturnValue(db);const next=makeOwner('epoch-2');cleanup.unshift(()=>next.suspendForProjectClose());return next}
  cleanup.push(() => { owner.suspendForProjectClose(); db.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const prepared = owner.readFinalizedCharacterContext(1)
  const selection: BeginGenerationRequest = { operation: 'finalized-character-state', uiActionNonce: 'extract', modelId: model.id, chapterNumber: 1,
    selectedDraftIds: [], selectedFinalizedDraftIds: [1], promptKeys: ['character_state_update'], skillStages: [], output: 'structured-data',
    finalizedCharacterContextId: prepared.contextId, authorInputs: [{ id: 'finalized-character-context', text: JSON.stringify(prepared.context) }] }
  const task = { purpose: 'finalized-character-state', output: 'structured-data' as const, messages: [{ role: 'user' as const, content: '从冻结正文和角色 ID 提取状态。' }] }
  const artifactOf = (receipt: MainGenerationExecuteReceipt) => {
    const artifact = receipt.run.artifacts.at(-1)!
    return { artifactId: artifact.artifactId, revision: artifact.revision, textHash: artifact.textHash }
  }
  const run = async () => {
    const view = owner.begin(selection)
    const receipt = await owner.execute({ handle: view.handle, invocationNonce: 'extract-1', task })
    return { handle: view.handle, artifact: artifactOf(receipt), contextId: prepared.contextId }
  }
  return { owner, get db(){return db}, reopen, selection, prepared, characterId, dispatch: dispatchSpy, response, run, task, artifactOf, changePrompt: (note: string) => { promptNote = note }, removeModel: (id: string) => { removedModels.add(id) }, restoreModel: (id: string) => { removedModels.delete(id) }, setModelSettingsReadable: (readable: boolean) => { modelSettingsReadable = readable }, invalidate: () => { current = false } }
}

it('准备fixture：实际outbox和冻结角色来源，不调用模型',()=>{
 const f=fixture()
 expect(f.prepared.context.source).toMatchObject({draftId:1,finalizationId:'finalized-1',contentHash:textHash(prose)})
 expect(f.prepared.context.characters[0]?.characterId).toBe(f.characterId)
 expect(f.db.prepare('SELECT content_snapshot FROM finalization_outbox').pluck().get()).toBe(prose)
 expect(f.dispatch).not.toHaveBeenCalled()
})

import type { FinalizationGenerationSlot } from '../../../src/shared/finalization-generation'
async function generated(stepKey:FinalizationGenerationSlot['stepKey']='chapter_notes',finishReason='stop') {
 const f=fixture(stepKey==='chapter_notes'?async(_r,o)=>{o.onVisible({kind:'delta',text:'林岚进入北塔。'});return {finishReason,usage:null}}:undefined)
 const slot={source:f.prepared.context.source,stepKey}
 const recovery=f.owner.beginFinalizationGeneration({slot,modelId:'synthetic'})
 const receipt=await f.owner.executeFinalizationGeneration({handle:recovery.view.handle})
 return Object.assign(f,{slot,recovery,receipt,commitRequest:{handle:recovery.view.handle,artifact:f.artifactOf(receipt)}})
}
it.each([undefined, 'en-US'] as const)('notes源文支持合同随完整冻结正文出站：%s', async writingLanguage => {
  const content = writingLanguage
    ? 'Mira waited outside the archive. Her deposit was not refunded. She carried a sealed box.\n\nThe cause of the discrepancy remained unknown; the inspection had not started.'
    : '陆遥停在档案室外，预付款没有退还，封好的匣子由她随身携带。\n\n记录差异的原因仍未查明，核查尚未开始。'
  const notes = writingLanguage ? '# Chapter 1 Notes\n\n## Character Dynamics\nMira waited outside the archive.' : '# 第1章 要点\n\n## 角色动态\n陆遥停在档案室外。'
  const f = fixture(async (_request, options) => {
    options.onVisible({ kind: 'delta', text: notes }); return { finishReason: 'stop', usage: null }
  }, { content, writingLanguage, builtinPrompts: true })
  const recovery = f.owner.beginFinalizationGeneration({ slot: { source: f.prepared.context.source, stepKey: 'chapter_notes' }, modelId: 'synthetic' })
  const receipt = await f.owner.executeFinalizationGeneration({ handle: recovery.view.handle })
  const prompt = lastUserMessage(f.dispatch.mock.calls[0]![0])
  expect(prompt).toContain(content)
  expect(prompt).toContain(writingLanguage ? 'Leave a section empty or omit it when the manuscript states no corresponding fact' : '栏目没有对应的明示事实时可留空或省略')
  expect(prompt).toContain(writingLanguage ? 'Co-occurrence does not establish ownership, causation, responsibility, or narrative purpose' : '共现不构成归属、因果、责任或叙事用途的依据')
  expect(prompt).toContain(writingLanguage ? 'Preserve the original predicates and modality where possible' : '尽量保留原文谓词和模态')
  expect(f.owner.commitFinalizationGeneration({ handle: recovery.view.handle, artifact: f.artifactOf(receipt) })).toMatchObject({ chapterNotes: notes })
  expect(f.db.prepare('SELECT content_snapshot FROM finalization_outbox').pluck().get()).toBe(content)
  expect(f.dispatch).toHaveBeenCalledTimes(1)
})

it.each([
  ['中文', undefined, '', /^第1章 *$/mu],
  ['中文', undefined, '北塔', /^第1章 北塔$/mu],
  ['英文', 'en-US', '', /^Chapter 1 *$/mu],
  ['英文', 'en-US', 'North Tower', /^Chapter 1 North Tower$/mu],
] as const)('章节要点提示词的章头（%s，%s，章名「%s」）：没有章名时只写章号，不留标点', async (_label, writingLanguage, chapterTitle, heading) => {
  const f = fixture(async (_request, options) => {
    options.onVisible({ kind: 'delta', text: '# 要点' }); return { finishReason: 'stop', usage: null }
  }, { writingLanguage, chapterTitle, builtinPrompts: true })
  const recovery = f.owner.beginFinalizationGeneration({ slot: { source: f.prepared.context.source, stepKey: 'chapter_notes' }, modelId: 'synthetic' })
  await f.owner.executeFinalizationGeneration({ handle: recovery.view.handle })
  expect(lastUserMessage(f.dispatch.mock.calls[0]![0])).toMatch(heading)
})

it('notes提交和重开回读保留长事实末尾更正，不重算原ACK或覆盖作者后改', async () => {
 const content = '阿青听说宝剑已经售出，' + '这个尚未证实的消息在客栈内被反复转述，'.repeat(20) + '但消息并不属实，宝剑仍在木箱里。'
 const f = fixture(async (_request, options) => {
  options.onVisible({ kind: 'delta', text: content }); return { finishReason: 'stop', usage: null }
 }, { content })
 const slot = { source: f.prepared.context.source, stepKey: 'chapter_notes' as const }
 const recovery = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' })
 const generated = await f.owner.executeFinalizationGeneration({ handle: recovery.view.handle })
 const request = { handle: recovery.view.handle, artifact: f.artifactOf(generated) }
 const saved = f.owner.commitFinalizationGeneration(request)
 expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]?.facts).toEqual([
  expect.objectContaining({ statement: content, evidence: content, sourceChapter: 1 }),
 ])
 expect(saved).toMatchObject({ chapterNotes: content, factCount: 1 })
 f.db.prepare('UPDATE blueprints SET notes=? WHERE chapter_number=1').run('作者后改的章节要点')
 const next = f.reopen()
 const before = f.db.prepare('SELECT total_changes()').pluck().get()
 expect(next.commitFinalizationGeneration(request)).toEqual(saved)
 expect(f.db.prepare('SELECT total_changes()').pluck().get()).toBe(before)
 expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]?.facts).toEqual([
  expect.objectContaining({ statement: content, evidence: content }),
 ])
 expect(f.db.prepare('SELECT notes FROM blueprints').pluck().get()).toBe('作者后改的章节要点')
 expect(next.read(request.handle).artifacts).toEqual(generated.run.artifacts)
 expect(f.db.prepare('SELECT content_snapshot FROM finalization_outbox').pluck().get()).toBe(content)
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})

it('notes与blueprint及ACK同TX，注入写失败全部回滚；重复ACK零写',async()=>{
 const f=await generated()
 const before=f.db.prepare('SELECT * FROM summary_snapshots').all(),usage=f.db.prepare('SELECT usage_receipt_json FROM generation_attempts').pluck().get()
 f.db.exec("CREATE TRIGGER reject_notes BEFORE UPDATE OF notes ON blueprints BEGIN SELECT RAISE(ABORT,'合成蓝图写失败'); END")
 expect(()=>f.owner.commitFinalizationGeneration(f.commitRequest)).toThrow('合成蓝图写失败')
 expect(f.db.prepare('SELECT * FROM summary_snapshots').all()).toEqual(before)
 expect(f.db.prepare('SELECT usage_receipt_json FROM generation_attempts').pluck().get()).toEqual(usage)
 f.db.exec('DROP TRIGGER reject_notes')
 const saved=f.owner.commitFinalizationGeneration(f.commitRequest)
 expect(saved).toMatchObject({success:true,stepKey:'chapter_notes',chapterNotes:'林岚进入北塔。',blueprintUpdated:true})
 expect(f.db.prepare('SELECT notes FROM blueprints').pluck().get()).toBe('林岚进入北塔。')
 const changes=f.db.prepare('SELECT total_changes()').pluck().get()
 expect(f.owner.commitFinalizationGeneration(f.commitRequest)).toEqual(saved)
 expect(f.db.prepare('SELECT total_changes()').pluck().get()).toBe(changes)
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})
it('characters原ACK跨重开保持计数，作者后改不被回读覆盖',async()=>{
 const f=await generated('character_cards')
 const saved=f.owner.commitFinalizationGeneration(f.commitRequest)
 expect(saved).toMatchObject({success:true,stepKey:'character_cards',applied:1})
 f.db.prepare('UPDATE characters SET cs_location=? WHERE character_id=?').run('作者后来地点',f.characterId)
 const next=f.reopen(),read=next.readFinalizationGeneration({slot:f.slot})
 expect(read?.context).toEqual(f.recovery.context)
 expect(read?.modelId).toBe('synthetic')
 expect(read?.effect).toEqual(saved)
 expect(next.commitFinalizationGeneration(f.commitRequest)).toEqual(saved)
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get(f.characterId)).toBe('作者后来地点')
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})
it('恢复副本重新定稿：经验证origin epoch的derived字段被当前项目推进，无授权仍source-conflict',async()=>{
 const seed=(db:import('better-sqlite3').Database)=>{
  db.exec("UPDATE continuity_projection_meta SET generation=generation+1 WHERE id='main'; UPDATE summary_snapshots_all SET projection_generation=(SELECT generation FROM continuity_projection_meta WHERE id='main') WHERE draft_id=1")
  const generation=db.prepare("SELECT generation FROM continuity_projection_meta WHERE id='main'").pluck().get() as number
  const source={draftId:1,finalizationId:'origin-finalized-1',chapterNumber:1,contentHash:textHash('原项目定稿')}
  db.prepare("UPDATE characters SET cs_location='原项目地点',cs_provenance=? WHERE name='林岚'").run(JSON.stringify({location:{kind:'derived',source,revision:1,
   sourceOrder:{continuityEpoch:`origin-project:${generation-1}`,chapterNumber:1,authoritativeFinalizationRevision:1}}}))
 }
 const commit=async(transferOrigin?:()=>string|undefined)=>{
  const f=fixture(undefined,{seed,transferOrigin})
  const slot:FinalizationGenerationSlot={source:f.prepared.context.source,stepKey:'character_cards'}
  const recovery=f.owner.beginFinalizationGeneration({slot,modelId:'synthetic'})
  const receipt=await f.owner.executeFinalizationGeneration({handle:recovery.view.handle})
  return {f,run:()=>f.owner.commitFinalizationGeneration({handle:recovery.view.handle,artifact:f.artifactOf(receipt)})}
 }
 const denied=await commit()
 expect(denied.run).toThrow('FINALIZED_CHARACTER_SOURCE_CONFLICT')
 const restored=await commit(()=>'origin-project')
 expect(restored.run()).toMatchObject({success:true,stepKey:'character_cards',applied:1})
 expect(restored.f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get(restored.f.characterId)).toBe('北塔')
})
it('未提交characters作者字段改变拒绝覆盖，保留artifact',async()=>{
 const f=await generated('character_cards')
 f.db.prepare('UPDATE characters SET cs_location=? WHERE character_id=?').run('作者新地点',f.characterId)
 expect(()=>f.owner.commitFinalizationGeneration(f.commitRequest)).toThrow()
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get(f.characterId)).toBe('作者新地点')
 expect(f.owner.read(f.commitRequest.handle).artifacts).toHaveLength(1)
})
it('#484 生成期间字段被改：界面重试沿用冻结上下文仍拒写，重新定稿后才按新状态提交',async()=>{
 const f=await generated('character_cards')
 f.db.prepare('UPDATE characters SET cs_location=? WHERE character_id=?').run('作者新地点',f.characterId)
 expect(()=>f.owner.commitFinalizationGeneration(f.commitRequest)).toThrow('FINALIZED_CHARACTER_FIELD_CONFLICT')
 const retry=f.owner.beginFinalizationGeneration({slot:f.slot,modelId:'synthetic'})
 expect(retry.view.handle).toEqual(f.commitRequest.handle)
 const replay=await f.owner.executeFinalizationGeneration({handle:retry.view.handle,retryOf:f.commitRequest.artifact})
 expect(()=>f.owner.commitFinalizationGeneration({handle:retry.view.handle,artifact:f.artifactOf(replay)})).toThrow('FINALIZED_CHARACTER_FIELD_CONFLICT')
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get(f.characterId)).toBe('作者新地点')
 f.db.exec("INSERT INTO contents(id,body) VALUES(2,'新稿'); INSERT INTO drafts_all(id,chapter_number,version,status,content_id,word_count) VALUES(2,1,2,'draft',2,2)")
 registerAsReopenDraft(f.db,2)
 FinalizationRepository.commit({finalizationId:'finalized-2',draftId:2,chapterNumber:1,chapterTitle:'北塔',content:prose,contentHash:textHash(prose),contentRevision:2,targetFileName:'第一章.txt'})
 const source=f.owner.readFinalizedCharacterContext(2).context.source
 const notes=f.owner.beginFinalizationGeneration({slot:{source,stepKey:'chapter_notes'},modelId:'synthetic'})
 f.owner.commitFinalizationGeneration({handle:notes.view.handle,artifact:f.artifactOf(await f.owner.executeFinalizationGeneration({handle:notes.view.handle}))})
 const again=f.owner.beginFinalizationGeneration({slot:{source,stepKey:'character_cards'},modelId:'synthetic'})
 expect(again.view.handle.runId).not.toBe(f.commitRequest.handle.runId)
 const receipt=await f.owner.executeFinalizationGeneration({handle:again.view.handle})
 expect(f.owner.commitFinalizationGeneration({handle:again.view.handle,artifact:f.artifactOf(receipt)})).toMatchObject({success:true,stepKey:'character_cards'})
})
function notesFixture(replies: string[]) {
 const f = fixture(async (_request, options) => { options.onVisible({ kind: 'delta', text: replies.shift()! }); return { finishReason: 'stop', usage: null } })
 const notesFor = async (draftId: number) => {
  const recovery = f.owner.beginFinalizationGeneration({ slot: { source: f.owner.readFinalizedCharacterContext(draftId).context.source, stepKey: 'chapter_notes' }, modelId: 'synthetic' })
  const receipt = await f.owner.executeFinalizationGeneration({ handle: recovery.view.handle })
  return f.owner.commitFinalizationGeneration({ handle: recovery.view.handle, artifact: f.artifactOf(receipt) })
 }
 const reopenAndFinalize = (finalizationId: string, content: string) => {
  const draftId = reopenWithContent(1, content)
  FinalizationRepository.commit({ finalizationId, draftId, chapterNumber: 1, chapterTitle: '北塔', content, contentHash: textHash(content), contentRevision: 2, targetFileName: `${finalizationId}.txt` })
  return draftId
 }
 const blueprintNotes = (notes?: string) => notes === undefined
  ? f.db.prepare('SELECT notes FROM blueprints WHERE chapter_number=1').pluck().get()
  : f.db.prepare('UPDATE blueprints SET notes=? WHERE chapter_number=1').run(notes)
 return { f, notesFor, reopenAndFinalize, blueprintNotes }
}
async function refinalizeNotesAfterReopen(blueprintNotesBeforeReopen: string) {
 const { notesFor, reopenAndFinalize, blueprintNotes } = notesFixture(['林岚进入北塔。', '林岚再次进入北塔。'])
 await notesFor(1)
 blueprintNotes(blueprintNotesBeforeReopen)
 const saved = await notesFor(reopenAndFinalize('finalized-2', '林岚又一次走进了北塔。'))
 return { saved, blueprintNotes: blueprintNotes() }
}
it('重开再定稿：作者在两次定稿之间改过的章节要点不被新生成的要点覆盖', async () => {
 const { saved, blueprintNotes } = await refinalizeNotesAfterReopen('作者改过的章节要点')
 expect(saved).toMatchObject({ chapterNotes: '林岚再次进入北塔。', blueprintUpdated: false })
 expect(blueprintNotes).toBe('作者改过的章节要点')
})
it.each([['仍是上次生成的要点', '林岚进入北塔。'], ['作者清空了要点', '']])('重开再定稿：%s时照常写入新要点', async (_case, notes) => {
 const { saved, blueprintNotes } = await refinalizeNotesAfterReopen(notes)
 expect(saved).toMatchObject({ chapterNotes: '林岚再次进入北塔。', blueprintUpdated: true })
 expect(blueprintNotes).toBe('林岚再次进入北塔。')
})
async function refinalizeAfterTrashRestore(blueprintNotesBeforeReopen: string) {
 const { notesFor, reopenAndFinalize, blueprintNotes } = notesFixture(['林岚进入北塔。', '林岚在北塔停了一夜。', '林岚再次进入北塔。'])
 const trash = (operationId: string, draftId: number) => {
  ChapterDeletionRepository.begin({ operationId, draftId, chapterNumber: 1 })
  ChapterDeletionRepository.markProjection(operationId, 'manuscript', 'completed')
 }
 await notesFor(1)
 trash('delete-f1', 1)
 const gap = '林岚在北塔停了一夜。'
 const d2 = DraftRepository.create({ chapterNumber: 1, source: 'write', content: gap, wordCount: countDraftUnits(gap) })
 FinalizationRepository.commit({ finalizationId: 'finalized-d2', draftId: d2, chapterNumber: 1, chapterTitle: '北塔', content: gap, contentHash: textHash(gap), contentRevision: 1, targetFileName: '第一章-d2.txt' })
 await notesFor(d2)
 trash('delete-d2', d2)
 expect(ChapterDeletionRepository.restore({ deletionId: 'delete-f1', draftId: 1, expectedMode: 'into-gap' })).toMatchObject({ outcome: 'restored' })
 expect(ChapterDeletionRepository.restore({ deletionId: 'delete-d2', draftId: d2, expectedMode: 'as-history' })).toMatchObject({ outcome: 'restored-as-history' })
 blueprintNotes(blueprintNotesBeforeReopen)
 const saved = await notesFor(reopenAndFinalize('finalized-3', '林岚又一次走进了北塔。'))
 return { saved, blueprintNotes: blueprintNotes() }
}
it('回收站恢复后重开再定稿：作者把要点改成了已替换旧稿的要点，仍算作者改动，不被覆盖', async () => {
 const { saved, blueprintNotes } = await refinalizeAfterTrashRestore('林岚在北塔停了一夜。')
 expect(saved).toMatchObject({ chapterNotes: '林岚再次进入北塔。', blueprintUpdated: false })
 expect(blueprintNotes).toBe('林岚在北塔停了一夜。')
})
it('回收站恢复后重开再定稿：要点仍是被替换定稿生成的要点时照常写入', async () => {
 const { saved, blueprintNotes } = await refinalizeAfterTrashRestore('林岚进入北塔。')
 expect(saved).toMatchObject({ chapterNotes: '林岚再次进入北塔。', blueprintUpdated: true })
 expect(blueprintNotes).toBe('林岚再次进入北塔。')
})
it('连续重开：被替换的定稿没生成过要点时，沿它重开的那份定稿再往上找', async () => {
 const { notesFor, reopenAndFinalize, blueprintNotes } = notesFixture(['林岚进入北塔。', '林岚第三次进入北塔。'])
 await notesFor(1)
 blueprintNotes('作者改过的章节要点')
 reopenAndFinalize('finalized-2', '林岚又一次走进了北塔。')
 const saved = await notesFor(reopenAndFinalize('finalized-3', '林岚第三次走进了北塔。'))
 expect(saved).toMatchObject({ chapterNotes: '林岚第三次进入北塔。', blueprintUpdated: false })
 expect(blueprintNotes()).toBe('作者改过的章节要点')
})
it('首次定稿：只有旧版不带 draft 的状态快照时，蓝图里规划的要点照常被生成的要点替换', async () => {
 const f = fixture(async (_request, options) => { options.onVisible({ kind: 'delta', text: '林岚进入北塔。' }); return { finishReason: 'stop', usage: null } }, {
  seed: db => db.exec("UPDATE blueprints SET notes='蓝图规划的要点' WHERE chapter_number=1; INSERT INTO summary_snapshots_all(chapter_number,character_states) VALUES(1,'旧版角色状态')"),
 })
 const recovery = f.owner.beginFinalizationGeneration({ slot: { source: f.prepared.context.source, stepKey: 'chapter_notes' }, modelId: 'synthetic' })
 const receipt = await f.owner.executeFinalizationGeneration({ handle: recovery.view.handle })
 expect(f.owner.commitFinalizationGeneration({ handle: recovery.view.handle, artifact: f.artifactOf(receipt) })).toMatchObject({ blueprintUpdated: true })
 expect(f.db.prepare('SELECT notes FROM blueprints WHERE chapter_number=1').pluck().get()).toBe('林岚进入北塔。')
})
it('重开再定稿：旧稿只绑定了空要点的旧版快照时，蓝图里规划的要点照常被生成的要点替换', async () => {
 const f = fixture(async (_request, options) => { options.onVisible({ kind: 'delta', text: '林岚再次进入北塔。' }); return { finishReason: 'stop', usage: null } }, {
  seed: db => db.exec("UPDATE blueprints SET notes='蓝图规划的要点' WHERE chapter_number=1; INSERT INTO summary_snapshots_all(draft_id,chapter_number,character_states) VALUES(1,1,'旧版角色状态')"),
 })
 const content = '林岚又一次走进了北塔。'
 const draftId = reopenWithContent(1, content)
 FinalizationRepository.commit({ finalizationId: 'finalized-2', draftId, chapterNumber: 1, chapterTitle: '北塔', content, contentHash: textHash(content), contentRevision: 2, targetFileName: '第一章.txt' })
 const recovery = f.owner.beginFinalizationGeneration({ slot: { source: f.owner.readFinalizedCharacterContext(draftId).context.source, stepKey: 'chapter_notes' }, modelId: 'synthetic' })
 const receipt = await f.owner.executeFinalizationGeneration({ handle: recovery.view.handle })
 expect(f.owner.commitFinalizationGeneration({ handle: recovery.view.handle, artifact: f.artifactOf(receipt) })).toMatchObject({ chapterNotes: '林岚再次进入北塔。', blueprintUpdated: true })
 expect(f.db.prepare('SELECT notes FROM blueprints WHERE chapter_number=1').pluck().get()).toBe('林岚再次进入北塔。')
})
it('运行侧页的可恢复列表不列定稿后处理运行，无论提交与否',async()=>{
 const f=await generated()
 expect(f.reopen().listRecovery()).toMatchObject({drafts:[],planning:[],reviews:[],editors:[],batches:[],partial:false})
})
it('stop未提交重开保持原context和artifact，伪handle拒绝',async()=>{
 const f=await generated(),next=f.reopen()
 expect(next.readFinalizationGeneration({slot:f.slot})?.context).toEqual(f.recovery.context)
 const replay=await next.executeFinalizationGeneration({handle:f.commitRequest.handle})
 expect(replay.run.artifacts).toEqual(f.receipt.run.artifacts)
 expect(()=>next.commitFinalizationGeneration({...f.commitRequest,handle:{...f.commitRequest.handle,rootActionId:'伪根'}})).toThrow()
 expect(next.commitFinalizationGeneration(f.commitRequest)).toMatchObject({success:true})
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})
it('length不得formal commit，重开不重发',async()=>{
 const f=await generated('chapter_notes','length')
 expect(()=>f.owner.commitFinalizationGeneration(f.commitRequest)).toThrow()
 const next=f.reopen()
 await next.executeFinalizationGeneration({handle:f.commitRequest.handle})
 expect(next.readFinalizationGeneration({slot:f.slot})?.effect).toBeUndefined()
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})
it('#502 章节要点没有提交时，角色状态开始就记成需要先完成章节要点，不发模型请求',async()=>{
 const f=await generated('chapter_notes','length')
 expect(()=>f.owner.beginFinalizationGeneration({slot:{source:f.slot.source,stepKey:'character_cards'},modelId:'synthetic'})).toThrow('GENERATION_FINALIZATION_PREDECESSOR_REQUIRED')
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})
it('unknown保留原attempt，重开不得自动重发或产生effect',async()=>{
 const f=fixture(async(_r,o)=>{o.onVisible({kind:'delta',text:'林岚进入北塔。'});throw new Error('合成发送结果未知')})
 const slot:FinalizationGenerationSlot={source:f.prepared.context.source,stepKey:'chapter_notes'}
 const handle=f.owner.beginFinalizationGeneration({slot,modelId:'synthetic'}).view.handle
 const receipt=await f.owner.executeFinalizationGeneration({handle})
 const next=f.reopen(),replay=await next.executeFinalizationGeneration({handle})
 expect(replay.run.artifacts).toEqual(receipt.run.artifacts)
 expect(next.readFinalizationGeneration({slot})?.effect).toBeUndefined()
 expect(f.dispatch).toHaveBeenCalledTimes(1)
 if(receipt.run.artifacts.length)expect(()=>next.commitFinalizationGeneration({handle,artifact:f.artifactOf(receipt)})).toThrow()
})

it('notes后characters沿同root原模型，attemptCount只统计本阶段',async()=>{
 const f=await generated()
 f.owner.commitFinalizationGeneration(f.commitRequest)
 const slot:FinalizationGenerationSlot={source:f.slot.source,stepKey:'character_cards'}
 const child=f.owner.beginFinalizationGeneration({slot,modelId:'different-current-default'})
 expect(child.view.handle.rootActionId).toBe(f.recovery.view.handle.rootActionId)
 expect(child.modelId).toBe(f.recovery.modelId)
 expect(child.attemptCount).toBe(0)
 f.dispatch.mockImplementationOnce(async(_request,options)=>{options.onVisible({kind:'delta',text:f.response()});return {finishReason:'stop',usage:null}})
 const result=await f.owner.executeFinalizationGeneration({handle:child.view.handle})
 expect(f.owner.commitFinalizationGeneration({handle:child.view.handle,artifact:f.artifactOf(result)})).toMatchObject({success:true,stepKey:'character_cards',applied:1})
 expect(f.owner.readFinalizationGeneration({slot})?.attemptCount).toBe(1)
 expect(f.owner.readFinalizationGeneration({slot:f.slot})?.attemptCount).toBe(1)
 expect(result.run.ledger?.physicalRequests).toBe(2)
 expect(f.dispatch).toHaveBeenCalledTimes(2)
})

it('定稿的要点、角色两步各自保存后，这棵生成根当场收尾，下次开书不用再处理',async()=>{
 const f=await generated()
 const root=f.recovery.view.handle.rootActionId
 const state=()=>({status:JSON.parse(f.db.prepare('SELECT action_json FROM generation_roots WHERE root_action_id=?').pluck().get(root) as string).status,
  runs:f.db.prepare('SELECT status FROM generation_runs WHERE root_action_id=? ORDER BY rowid').pluck().all(root),
  unsettled:(f.db.prepare(UNSETTLED_ROOTS).pluck().all() as string[]).includes(root)})
 f.owner.commitFinalizationGeneration(f.commitRequest)
 expect(state()).toEqual({status:'paused',runs:['paused'],unsettled:false})
 const child=f.owner.beginFinalizationGeneration({slot:{source:f.slot.source,stepKey:'character_cards'},modelId:'synthetic'})
 expect(child.view.handle.rootActionId).toBe(root)
 expect(state()).toEqual({status:'active',runs:['paused','running'],unsettled:true})
 f.dispatch.mockImplementationOnce(async(_request,options)=>{options.onVisible({kind:'delta',text:f.response()});return {finishReason:'stop',usage:null}})
 const result=await f.owner.executeFinalizationGeneration({handle:child.view.handle})
 f.owner.commitFinalizationGeneration({handle:child.view.handle,artifact:f.artifactOf(result)})
 expect(state()).toEqual({status:'paused',runs:['paused','paused'],unsettled:false})
})

it('notes ACK封存后resume、compose、discard、restart全部拒绝且零写',async()=>{
 const f=await generated(),saved=f.owner.commitFinalizationGeneration(f.commitRequest)
 const changes=f.db.prepare('SELECT total_changes()').pluck().get()
 await expect(f.owner.resume(f.commitRequest.handle)).rejects.toThrow('GENERATION_FINALIZATION_EFFECT_SEALED')
 expect(()=>f.owner.composeVisible(f.commitRequest.handle,[f.commitRequest.artifact.artifactId],f.commitRequest.artifact.textHash)).toThrow('GENERATION_FINALIZATION_EFFECT_SEALED')
 expect(()=>f.owner.discardCandidate(f.commitRequest.handle,f.commitRequest.artifact.artifactId)).toThrow('GENERATION_FINALIZATION_EFFECT_SEALED')
 expect(()=>f.owner.restart(f.commitRequest.handle,f.selection)).toThrow('GENERATION_FINALIZATION_EFFECT_SEALED')
 expect(f.db.prepare('SELECT total_changes()').pluck().get()).toBe(changes)
 expect(f.owner.readFinalizationGeneration({slot:f.slot})?.effect).toEqual(saved)
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})

it('slot重复打开沿原模型原run，伪来源和伪epoch不获授权',async()=>{
 const f=await generated()
 const before=f.db.prepare('SELECT total_changes()').pluck().get()
 const reopened=f.owner.beginFinalizationGeneration({slot:f.slot,modelId:'另一个默认模型'})
 expect(reopened.view.handle).toEqual(f.recovery.view.handle)
 expect(reopened.modelId).toBe('synthetic')
 const forged={...f.slot,source:{...f.slot.source,contentHash:textHash('另一个正文')}}
 expect(f.owner.readFinalizationGeneration({slot:forged})).toBeNull()
 expect(()=>f.owner.beginFinalizationGeneration({slot:forged,modelId:'synthetic'})).toThrow()
 await expect(f.owner.executeFinalizationGeneration({handle:{...f.commitRequest.handle,epoch:'伪epoch'}})).rejects.toThrow()
 expect(f.db.prepare('SELECT total_changes()').pluck().get()).toBe(before)
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})

it('characters坏JSON仅同run修复一次，原坏artifact保留且重开合法结果不再请求',async()=>{
 const f=fixture()
 f.dispatch.mockImplementationOnce(async(_request,options)=>{options.onVisible({kind:'delta',text:'{"updates": ['});return {finishReason:'stop',usage:null}})
 const slot:FinalizationGenerationSlot={source:f.prepared.context.source,stepKey:'character_cards'}
 const recovery=f.owner.beginFinalizationGeneration({slot,modelId:'synthetic'})
 const result=await f.owner.executeFinalizationGeneration({handle:recovery.view.handle})
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 expect(result.run.handle).toEqual(recovery.view.handle)
 expect(result.run.artifacts.map(item=>item.text)).toEqual(['{"updates": [',f.response()])
 const attempts=f.db.prepare('SELECT run_id,invocation_nonce FROM generation_attempts ORDER BY rowid').all()
 expect(attempts).toEqual([{run_id:recovery.view.handle.runId,invocation_nonce:'finalization:0'},{run_id:recovery.view.handle.runId,invocation_nonce:'finalization:1'}])
 const next=f.reopen()
 const cached=await next.executeFinalizationGeneration({handle:recovery.view.handle})
 expect(cached.run.artifacts).toEqual(result.run.artifacts)
 expect(next.readFinalizationGeneration({slot})?.modelId).toBe('synthetic')
 expect(next.commitFinalizationGeneration({handle:recovery.view.handle,artifact:f.artifactOf(cached)})).toMatchObject({success:true,applied:1})
 expect(f.dispatch).toHaveBeenCalledTimes(2)
})

it('characters连续两次坏JSON封顶，重开保留两候选不再请求',async()=>{
 const f=fixture(async(_request,options)=>{options.onVisible({kind:'delta',text:'坏的角色JSON'});return {finishReason:'stop',usage:null}})
 const slot:FinalizationGenerationSlot={source:f.prepared.context.source,stepKey:'character_cards'}
 const handle=f.owner.beginFinalizationGeneration({slot,modelId:'synthetic'}).view.handle
 const result=await f.owner.executeFinalizationGeneration({handle})
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 expect(result.run.artifacts).toHaveLength(2)
 expect(f.db.prepare('SELECT invocation_nonce FROM generation_attempts ORDER BY rowid').pluck().all()).toEqual(['finalization:0','finalization:1'])
 const next=f.reopen(),cached=await next.executeFinalizationGeneration({handle})
 expect(cached.run.artifacts).toEqual(result.run.artifacts)
 expect(()=>next.commitFinalizationGeneration({handle,artifact:f.artifactOf(cached)})).toThrow(/^FINALIZED_CHARACTER_UPDATES_INVALID$/)
 expect(next.readFinalizationGeneration({slot})?.effect).toBeUndefined()
 expect(f.dispatch).toHaveBeenCalledTimes(2)
})

it('characters首请求在途取消后不发JSON修复请求',async()=>{
 let release!:()=>void,started!:()=>void
 const pending=new Promise<void>(resolve=>{release=resolve}),entered=new Promise<void>(resolve=>{started=resolve})
 const f=fixture(async(_request,options)=>{started();await pending;options.onVisible({kind:'delta',text:'坏的角色JSON'});return {finishReason:'stop',usage:null}})
 const slot:FinalizationGenerationSlot={source:f.prepared.context.source,stepKey:'character_cards'}
 const handle=f.owner.beginFinalizationGeneration({slot,modelId:'synthetic'}).view.handle
 const executing=f.owner.executeFinalizationGeneration({handle})
 await entered
 f.owner.cancelFinalizationGeneration({handle})
 release()
 await executing.catch(()=>undefined)
 expect(f.dispatch).toHaveBeenCalledTimes(1)
 expect(f.owner.readFinalizationGeneration({slot})?.effect).toBeUndefined()
 expect(f.db.prepare('SELECT COUNT(*) FROM generation_attempts').pluck().get()).toBe(1)
})

it.each(['length','unknown'] as const)('characters %s坏JSON不能触发修复或重开发送',async mode=>{
 const f=fixture(async(_request,options)=>{options.onVisible({kind:'delta',text:'{"updates": ['});if(mode==='unknown')throw new Error('发送结果未知');return {finishReason:'length',usage:null}})
 const slot:FinalizationGenerationSlot={source:f.prepared.context.source,stepKey:'character_cards'}
 const handle=f.owner.beginFinalizationGeneration({slot,modelId:'synthetic'}).view.handle
 const result=await f.owner.executeFinalizationGeneration({handle})
 expect(f.dispatch).toHaveBeenCalledTimes(1)
 const next=f.reopen(),cached=await next.executeFinalizationGeneration({handle})
 expect(cached.run.artifacts).toEqual(result.run.artifacts)
 expect(next.readFinalizationGeneration({slot})?.effect).toBeUndefined()
 await expect(next.executeFinalizationGeneration({handle,retryOf:f.artifactOf(result)})).rejects.toThrow('GENERATION_FINALIZATION_ARTIFACT_INVALID')
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})

const splitProse='林岚在记录末尾写下核查安排。\n\n林岚更正记录：核查仍未开始，原定安排等待雨停。'
const joinedQuote='林岚在记录末尾写下核查安排。林岚更正记录：核查仍未开始，原定安排等待雨停。'
const lastUserMessage=(request:unknown)=>{
 const messages=(request as {task:{messages:{role:string;content:unknown}[]}}).task.messages
 const content=messages.filter(message=>message.role==='user').at(-1)?.content
 return typeof content==='string'?content:JSON.stringify(content)
}
it.each(['same-project', 'authorized-origin', 'unknown-origin'] as const)('cards冻结消息只移除可证同章旧derived事件，CAS基线保留：%s', async origin => {
 const previous = '更正记录：核查仍未开始，原定安排等待雨停。'
 const content = '林岚更正记录：核查仍未开始，原定安排等待雨停。\n\n林岚撤回先前核查安排，等待新的通行许可。'
 const authorized = origin === 'authorized-origin'
 if (authorized) vi.spyOn(portableAuthority, 'readPortableCurrentAuthority').mockReturnValue({ receiptId: 'verified-transfer', originProjectId: 'origin-project', snapshotGeneration: 'fixture' })
 const f = fixture(async (_request, options) => {
  options.onVisible({ kind: 'delta', text: JSON.stringify({ updates: [{ characterId: f.characterId,
   currentState: { recentEvents: '撤回核查安排，等待新的通行许可。' }, evidence: { text: '林岚撤回先前核查安排，等待新的通行许可。' } }] }) })
  return { finishReason: 'stop', usage: null }
 }, { content, transferOrigin: () => authorized ? 'origin-project' : undefined, seed: db => {
  db.exec("UPDATE drafts_all SET version=4 WHERE id=1; UPDATE continuity_projection_meta SET generation=3 WHERE id='main'; UPDATE summary_snapshots_all SET projection_generation=3 WHERE draft_id=1")
  const provenance = { recentEvents: { kind: 'derived', source: { draftId: 3, chapterNumber: 1, finalizationId: 'previous-finalization', contentHash: textHash('previous prose') }, revision: 3,
   sourceOrder: { continuityEpoch: `${origin === 'same-project' ? 'project' : 'origin-project'}:2`, chapterNumber: 1, authoritativeFinalizationRevision: 3 } },
   location: { kind: 'author', chapterNumber: 1, revision: 1 } }
  db.prepare("UPDATE characters SET cs_recent_events=?,cs_location='作者地点',cs_provenance=? WHERE name='林岚'").run(previous, JSON.stringify(provenance))
 } })
 expect(f.prepared).toMatchObject(authorized ? { originProjectId: 'origin-project' } : { context: { projectId: 'project' } })
 const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }
 const recovery = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' })
 const frozen = structuredClone(recovery.context.identity)
 const receipt = await f.owner.executeFinalizationGeneration({ handle: recovery.view.handle })
 const prompt = lastUserMessage(f.dispatch.mock.calls[0]![0])
 const cards = JSON.parse(prompt.slice(prompt.indexOf('角色：') + 3, prompt.indexOf('\n\n【最终输出合同')))
 const fields = cards.find((card: { characterId: string }) => card.characterId === f.characterId).fields
 expect(fields.some((field: { field: string }) => field.field === 'recentEvents')).toBe(origin === 'unknown-origin')
 expect(fields).toContainEqual(expect.objectContaining({ field: 'location', value: '作者地点', provenance: { kind: 'author', chapterNumber: 1 } }))
 expect(prompt).toContain(content)
 expect(f.owner.readFinalizationGeneration({ slot })?.context.identity).toEqual(frozen)
 expect(frozen.characters[0]!.fields).toContainEqual(expect.objectContaining({ field: 'recentEvents', value: previous, revision: 3 }))
 const request = { handle: recovery.view.handle, artifact: f.artifactOf(receipt) }
 f.db.prepare('UPDATE characters SET cs_recent_events=? WHERE character_id=?').run('作者运行中修改', f.characterId)
 expect(() => f.owner.commitFinalizationGeneration(request)).toThrow(origin === 'unknown-origin' ? 'FINALIZED_CHARACTER_SOURCE_CONFLICT' : 'FINALIZED_CHARACTER_FIELD_CONFLICT')
 f.db.prepare('UPDATE characters SET cs_recent_events=? WHERE character_id=?').run(previous, f.characterId)
 if (origin !== 'unknown-origin') expect(f.owner.commitFinalizationGeneration(request)).toMatchObject({ applied: 1 })
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})
async function splitEvidenceRun(writingLanguage?:'en-US',replies:((characterId:string)=>unknown)[]=[]){
 const f=fixture(undefined,{content:splitProse,writingLanguage})
 for(const reply of replies)f.dispatch.mockImplementationOnce(async(_request,options)=>{
  const value=reply(f.characterId);options.onVisible({kind:'delta',text:typeof value==='string'?value:JSON.stringify(value)});return {finishReason:'stop',usage:null}})
 const slot:FinalizationGenerationSlot={source:f.prepared.context.source,stepKey:'character_cards'}
 const handle=f.owner.beginFinalizationGeneration({slot,modelId:'synthetic'}).view.handle
 const result=await f.owner.executeFinalizationGeneration({handle})
 return Object.assign(f,{slot,handle,result})
}
const joined=(offsets:boolean)=>(characterId:string)=>({updates:[{characterId,currentState:{location:'记录室'},evidence:offsets?{start:0,end:joinedQuote.length,text:joinedQuote}:{text:joinedQuote}}]})
const single=(characterId:string)=>({updates:[{characterId,currentState:{location:'记录室'},evidence:{text:'林岚更正记录：核查仍未开始，原定安排等待雨停。'}}]})

async function keyItemRun(replies: string[][], writingLanguage?: 'en-US') {
  const first = '沈砚拿到铜镜。'
  const second = '林岚收下了玉佩、钥匙和地图。'
  const f = fixture(undefined, { content: first + second, writingLanguage, secondCharacter: true })
  for (const items of replies) {
    f.dispatch.mockImplementationOnce(reply(JSON.stringify({ updates: [
      { characterId: 'character-shen', currentState: { recentEvents: first }, evidence: { text: first },
        keyItemsDelta: [{ op: 'acquire', item: '铜镜' }] },
      { characterId: f.characterId, currentState: { recentEvents: second }, evidence: { text: second },
        keyItemsDelta: items.map(item => ({ op: 'acquire', item })) },
    ] })))
  }
  const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }
  const handle = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view.handle
  const result = await f.owner.executeFinalizationGeneration({ handle })
  return { ...f, slot, commit: () => f.owner.commitFinalizationGeneration({ handle, artifact: f.artifactOf(result) }) }
}

it.each([
  [undefined, '、', 1],
  [undefined, '；', 0],
  ['en-US', ';', 1],
  ['en-US', '\n', 0],
] as const)('道具修补指出本轮违规位置和分隔符，逐件返回后才写入（%s %s）', async (language, separator, index) => {
  const badItems = index === 1 ? ['玉佩', `钥匙${separator}地图`] : [`玉佩${separator}钥匙`, '地图']
  const f = await keyItemRun([badItems, ['玉佩', '钥匙', '地图']], language)
  expect(f.dispatch).toHaveBeenCalledTimes(2)
  const repair = lastUserMessage(f.dispatch.mock.calls[1]![0])
  expect(repair).toContain(`updates[1].keyItemsDelta[${index}].item`)
  expect(repair).toContain(JSON.stringify(separator))
  expect(repair).toContain(language ? 'Use separate entries for separate items' : '多件物品分条列出')
  if (language === 'en-US') expect(repair).not.toMatch(/\p{Script=Han}/u)
  expect(repair).toContain(language ? 'Do not change or invent evidence' : '不得改写或虚构证据')
  expect(repair).not.toMatch(/玉佩|钥匙|地图/)
  expect(f.commit()).toMatchObject({ success: true })
  expect(f.db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(f.characterId)).toBe('玉佩、钥匙、地图')
})

it('道具修补一轮仍非法时封顶保留错误码，整次拒写', async () => {
  const invalid = ['玉佩\r钥匙']
  const f = await keyItemRun([invalid, invalid])
  expect(f.dispatch).toHaveBeenCalledTimes(2)
  expect(lastUserMessage(f.dispatch.mock.calls[1]![0])).toContain('updates[1].keyItemsDelta[0].item')
  expect(lastUserMessage(f.dispatch.mock.calls[1]![0])).toContain('"\\r"')
  expect(f.commit).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
  expect(f.owner.readFinalizationGeneration({ slot: f.slot })?.effect).toBeUndefined()
  expect(f.db.prepare("SELECT COUNT(*) FROM characters WHERE COALESCE(cs_key_items, '') <> ''").pluck().get()).toBe(0)
})

it('characters初始提示要求evidence为单一连续片段（中英）',async()=>{
 const zh=await splitEvidenceRun(undefined,[single])
 expect(lastUserMessage(zh.dispatch.mock.calls[0]![0])).toContain('不得跨段落或空行拼接')
 const en=await splitEvidenceRun('en-US',[single])
 expect(lastUserMessage(en.dispatch.mock.calls[0]![0])).toContain('never join sentences across paragraphs or blank lines')
})

it('characters跨空行拼接证据：修复消息给出连续片段规则，合法单句后提交',async()=>{
 const f=await splitEvidenceRun(undefined,[joined(true),single])
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 const repair=lastUserMessage(f.dispatch.mock.calls[1]![0])
 expect(repair).toContain('不得跨段落或空行拼接')
 expect(repair).toContain('省略 start/end')
 expect(repair).not.toContain('上一份回答未满足要求的 JSON 结构或原文证据校验')
 expect(repair).not.toContain(joinedQuote)
 expect(f.owner.commitFinalizationGeneration({handle:f.handle,artifact:f.artifactOf(f.result)})).toMatchObject({success:true,applied:1})
})

it('characters英文项目证据修复消息为英文',async()=>{
 const f=await splitEvidenceRun('en-US',[joined(false),single])
 const repair=lastUserMessage(f.dispatch.mock.calls[1]![0])
 expect(repair).toContain('never join sentences across paragraphs or blank lines')
 expect(repair).toContain('omit start/end')
 expect(repair).not.toMatch(/[一-鿿]/)
})

it('characters两次跨段拼接证据仍封顶拒写，事实门不放宽',async()=>{
 const f=await splitEvidenceRun(undefined,[joined(true),joined(false)])
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 expect(lastUserMessage(f.dispatch.mock.calls[1]![0])).toContain('不得跨段落或空行拼接')
 expect(()=>f.owner.commitFinalizationGeneration({handle:f.handle,artifact:f.artifactOf(f.result)})).toThrow(/FINALIZED_CHARACTER_EVIDENCE_/)
 expect(f.owner.readFinalizationGeneration({slot:f.slot})?.effect).toBeUndefined()
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get(f.characterId)).not.toBe('记录室')
})

const unclosedState=(characterId:string)=>JSON.stringify(single(characterId)).replace('"location":"记录室"}','"location":"记录室"')
const sentMessages=(request:unknown)=>(request as {task:{messages:{role:string;content:string}[]}}).task.messages
const FORMAT_NOTE='【上次回答的格式问题】上次返回的内容不是合法 JSON，程序无法解析。'
const expectRegeneration=(f:Awaited<ReturnType<typeof splitEvidenceRun>>,call:number,note=FORMAT_NOTE)=>{
 const [system,user]=sentMessages(f.dispatch.mock.calls[0]![0]),sent=sentMessages(f.dispatch.mock.calls[call]![0])
 expect(sent.map(message=>message.role)).toEqual(['system','user'])
 expect(sent[0]).toEqual(system)
 expect(sent[1]!.content.startsWith(`${user!.content}\n\n${note}`)).toBe(true)
 expect(JSON.stringify(sent)).not.toContain(JSON.stringify(unclosedState(f.characterId)).slice(1,-1))
}

it('characters少一个右花括号：重试不带坏回复、按原任务重做，合法后提交',async()=>{
 const f=await splitEvidenceRun(undefined,[unclosedState,single])
 expect(()=>JSON.parse(unclosedState(f.characterId))).toThrow(SyntaxError)
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 expectRegeneration(f,1)
 expect(f.owner.commitFinalizationGeneration({handle:f.handle,artifact:f.artifactOf(f.result)})).toMatchObject({success:true,applied:1})
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get(f.characterId)).toBe('记录室')
})

it('characters两次都少右花括号：封顶停下，角色卡不变；作者再试也不带坏回复',async()=>{
 const f=await splitEvidenceRun(undefined,[unclosedState,unclosedState,single])
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 expectRegeneration(f,1)
 const artifact=f.artifactOf(f.result)
 expect(()=>f.owner.commitFinalizationGeneration({handle:f.handle,artifact})).toThrow(/^FINALIZED_CHARACTER_UPDATES_INVALID$/)
 expect(f.owner.readFinalizationGeneration({slot:f.slot})?.effect).toBeUndefined()
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get(f.characterId)).not.toBe('记录室')
 const retried=await f.owner.executeFinalizationGeneration({handle:f.handle,retryOf:artifact})
 expect(f.dispatch).toHaveBeenCalledTimes(3)
 expectRegeneration(f,2)
 expect(f.owner.commitFinalizationGeneration({handle:f.handle,artifact:f.artifactOf(retried)})).toMatchObject({success:true,applied:1})
})

it('characters英文项目少右花括号：重试说明为英文',async()=>{
 const f=await splitEvidenceRun('en-US',[unclosedState,single])
 expectRegeneration(f,1,'[Format problem in the previous response] The previous response was not valid JSON and could not be parsed.')
})

it.each([
 ['缺 updates',()=>({characters:[]}),'顶层 JSON 必须是包含 updates 数组'],
 ['字段类型不对',(characterId:string)=>({updates:[{characterId,currentState:{location:{bad:true}},evidence:{text:'林岚更正记录：核查仍未开始，原定安排等待雨停。'}}]}),'updates[0].currentState.location'],
] as const)('characters能解析但不合规（%s）：仍带上一份回答请求定向修正',async(_label,reply,expectedFeedback)=>{
 const f=await splitEvidenceRun(undefined,[reply,single])
 const sent=sentMessages(f.dispatch.mock.calls[1]![0])
 expect(sent.map(message=>message.role)).toEqual(['system','user','assistant','user'])
 expect(sent[2]!.content).toBe(JSON.stringify(reply(f.characterId)))
 expect(sent[3]!.content).toContain(expectedFeedback)
})

it('characters可选状态字段返回 null 时按未提及省略并单次提交成功',async()=>{
 const mixedNull=(characterId:string)=>({updates:[{characterId,currentState:{location:null,recentEvents:'林岚更正记录：核查仍未开始。'},evidence:{text:'林岚更正记录：核查仍未开始，原定安排等待雨停。'}}],relations:[]})
 const f=await splitEvidenceRun(undefined,[mixedNull])
 expect(f.dispatch).toHaveBeenCalledTimes(1)
 expect(f.owner.commitFinalizationGeneration({handle:f.handle,artifact:f.artifactOf(f.result)})).toMatchObject({success:true,applied:1})
})

it('characters旧版已存 1 份坏回复的暂停运行：重开只补余下 1 次请求，指纹不冲突',async()=>{
 const f=fixture(undefined,{content:splitProse})
 f.dispatch.mockImplementationOnce(async(_request,options)=>{
  f.removeModel('synthetic')
  options.onVisible({kind:'delta',text:unclosedState(f.characterId)});return {finishReason:'stop',usage:null}})
 const slot:FinalizationGenerationSlot={source:f.prepared.context.source,stepKey:'character_cards'}
 const handle=f.owner.beginFinalizationGeneration({slot,modelId:'synthetic'}).view.handle
 await expect(f.owner.executeFinalizationGeneration({handle})).rejects.toThrow()
 expect(f.db.prepare('SELECT COUNT(*) FROM generation_attempts').pluck().get()).toBe(1)
 f.restoreModel('synthetic')
 f.dispatch.mockImplementationOnce(async(_request,options)=>{options.onVisible({kind:'delta',text:JSON.stringify(single(f.characterId))});return {finishReason:'stop',usage:null}})
 const next=f.reopen(),result=await next.executeFinalizationGeneration({handle})
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 expect(f.db.prepare('SELECT invocation_nonce FROM generation_attempts ORDER BY rowid').pluck().all()).toEqual(['finalization:0','finalization:1'])
 expect(sentMessages(f.dispatch.mock.calls[1]![0]).map(message=>message.role)).toEqual(['system','user'])
 expect(next.commitFinalizationGeneration({handle:result.run.handle,artifact:f.artifactOf(result)})).toMatchObject({success:true,applied:1})
})

const templateShaped=()=>({updates:[{name:'林岚',currentState:{location:'记录室',powerLevel:'未变',physicalState:'疲惫',mentalState:'警觉',keyItems:'记录本',recentEvents:'更正记录',updatedAtChapter:1}}],newCharacters:[{name:'守夜人',role:'minor',currentState:{location:'北塔'}}]})

it('characters缺evidence按独立错误码拒绝，字符串证据按原文校验，结构错误码不变',async()=>{
 const f=await splitEvidenceRun(undefined,[single])
 const identity=f.prepared.context
 expect(()=>parseFinalizedCharacterStateResponse(JSON.stringify(templateShaped()),identity)).toThrow('FINALIZED_CHARACTER_EVIDENCE_MISSING')
 expect(()=>parseFinalizedCharacterStateResponse(JSON.stringify({updates:[{characterId:f.characterId,currentState:{location:'记录室'},evidence:123}]}),identity)).toThrow('FINALIZED_CHARACTER_EVIDENCE_MISSING')
 expect(()=>parseFinalizedCharacterStateResponse(JSON.stringify({updates:[{characterId:f.characterId,currentState:{location:'记录室'},evidence:'林岚'}]}),identity)).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')
 expect(()=>parseFinalizedCharacterStateResponse(JSON.stringify({updates:[{characterId:f.characterId,evidence:{text:'林岚'}}]}),identity)).toThrow('FINALIZED_CHARACTER_UPDATE_INVALID')
 expect(()=>parseFinalizedCharacterStateResponse('{"updates":[null]}',identity)).toThrow('FINALIZED_CHARACTER_UPDATE_INVALID')
})

it('characters缺evidence：修复消息点名缺失字段并要求保留有据更新，合法后提交',async()=>{
 const f=await splitEvidenceRun(undefined,[templateShaped,single])
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 const repair=lastUserMessage(f.dispatch.mock.calls[1]![0])
 expect(repair).toContain('上一份回答的更新项缺少 evidence')
 expect(repair).toContain('不要因缺少 evidence 而返回空列表')
 expect(repair).toContain('characterId')
 expect(repair).toContain('删除 newCharacters')
 expect(repair).not.toContain('上一份回答未满足要求的 JSON 结构或原文证据校验')
 expect(repair).not.toContain('不得跨段落或空行拼接')
 expect(repair).not.toContain('守夜人')
 expect(f.owner.commitFinalizationGeneration({handle:f.handle,artifact:f.artifactOf(f.result)})).toMatchObject({success:true,applied:1})
})

it('characters英文项目缺evidence修复消息为英文',async()=>{
 const f=await splitEvidenceRun('en-US',[templateShaped,single])
 const repair=lastUserMessage(f.dispatch.mock.calls[1]![0])
 expect(repair).toContain('At least one update had no evidence object')
 expect(repair).toContain('instead of returning an empty list because evidence was missing')
 expect(repair).toContain('only the other fields that actually changed')
 expect(repair).toContain('remove newCharacters')
 expect(repair).not.toContain('never join sentences across paragraphs or blank lines')
 expect(repair).not.toMatch(/[一-鿿]/)
})

it.each([undefined, 'en-US'] as const)('characters单步刷新模式缺evidence修复消息要求保留正文支持的全部动态状态栏（含与角色卡相同值）：%s', async writingLanguage => {
 const f = fixture(undefined, { content: splitProse, writingLanguage })
 const notesSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
 const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }
 f.dispatch.mockImplementationOnce(async (_request, options) => {
  options.onVisible({ kind: 'delta', text: '# Notes' })
  return { finishReason: 'stop', usage: null }
 })
 const notesRun = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 const notesExec = await f.owner.executeFinalizationGeneration({ handle: notesRun.view.handle })
 f.owner.commitFinalizationGeneration({ handle: notesRun.view.handle, artifact: f.artifactOf(notesExec) })

 f.dispatch.mockImplementationOnce(async (_request, options) => {
  options.onVisible({ kind: 'delta', text: '{"updates":[]}' })
  return { finishReason: 'stop', usage: null }
 })
 const base = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' })
 const baseExec = await f.owner.executeFinalizationGeneration({ handle: base.view.handle })
 f.owner.commitFinalizationGeneration({ handle: base.view.handle, artifact: f.artifactOf(baseExec) })

 for (const reply of [templateShaped, single]) {
  f.dispatch.mockImplementationOnce(async (_request, options) => {
   const value = reply(f.characterId)
   options.onVisible({ kind: 'delta', text: typeof value === 'string' ? value : JSON.stringify(value) })
   return { finishReason: 'stop', usage: null }
  })
 }
 const refresh = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic', refreshMode: true })
 const refreshExec = await f.owner.executeFinalizationGeneration({ handle: refresh.view.handle })
 const repair = lastUserMessage(f.dispatch.mock.calls[3]![0])
 if (writingLanguage === 'en-US') {
  expect(repair).toContain('At least one update had no evidence object')
  expect(repair).toContain('all dynamic state fields supported by this chapter')
  expect(repair).toContain('even when a value matches the existing character card')
  expect(repair).not.toContain('only the other fields that actually changed')
  expect(repair).not.toMatch(/[一-鿿]/)
 } else {
  expect(repair).toContain('上一份回答的更新项缺少 evidence')
  expect(repair).toContain('本章正文支持的全部动态状态栏')
  expect(repair).toContain('与现有角色卡相同时也要保留')
  expect(repair).not.toContain('其余只保留实际变化的字段')
 }
 expect(f.owner.commitFinalizationGeneration({ handle: refresh.view.handle, artifact: f.artifactOf(refreshExec) })).toMatchObject({ success: true, applied: 1 })
})

it('characters缺evidence两次仍封顶拒写',async()=>{
 const f=await splitEvidenceRun(undefined,[templateShaped,templateShaped])
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 expect(lastUserMessage(f.dispatch.mock.calls[1]![0])).toContain('上一份回答的更新项缺少 evidence')
 expect(()=>f.owner.commitFinalizationGeneration({handle:f.handle,artifact:f.artifactOf(f.result)})).toThrow('FINALIZED_CHARACTER_EVIDENCE_MISSING')
 expect(f.owner.readFinalizationGeneration({slot:f.slot})?.effect).toBeUndefined()
})

it('characters初始提示以最终合同覆盖模板示例（中英）',async()=>{
 const zh=lastUserMessage((await splitEvidenceRun(undefined,[single])).dispatch.mock.calls[0]![0])
 expect(zh).toContain('【最终输出合同，覆盖上文【输出格式（JSON）】】')
 expect(zh.indexOf('【最终输出合同')).toBeLessThan(zh.indexOf('只返回一个 JSON 对象'))
 const en=lastUserMessage((await splitEvidenceRun('en-US',[single])).dispatch.mock.calls[0]![0])
 expect(en).toContain('[Final output contract: this overrides the [JSON output contract] above]')
 expect(en).toContain("that card's exact characterId")
 expect(en.indexOf('[Final output contract')).toBeLessThan(en.indexOf('Return one JSON object'))
})

it.each([undefined, 'en-US'] as const)('末次安排合同保留原snapshot并按原来源保存单次角色提取：%s', async writingLanguage => {
 const cases = [
  { content: '林岚被拒绝入塔，已经损失六枚铜币。\n\n顾砚决定留守渡口。\n\n林岚更正记录：核查尚未开始，原定安排等待雨停。',
    current: '林岚更正记录：核查尚未开始，原定安排等待雨停。' },
  { content: '林岚决定雨停后核查北塔，核查尚未开始。', current: '林岚决定雨停后核查北塔，核查尚未开始。' },
  { content: '林岚决定雨停后核查北塔，核查尚未开始。\n\n顾砚撤回巡河安排，等待许可。', current: '林岚决定雨停后核查北塔，核查尚未开始。' },
 ]
 for (const { content, current } of cases) {
  const f = fixture(async (_request, options) => {
   options.onVisible({ kind: 'delta', text: JSON.stringify({ updates: [{ characterId: f.characterId,
    currentState: { recentEvents: current }, evidence: { text: current } }] }) })
   return { finishReason: 'stop', usage: null }
  }, { content, writingLanguage, seed: db => { db.exec("INSERT INTO characters(name,character_id,cs_recent_events,cs_provenance) VALUES('顾砚','character-gu','顾砚原有状态','{}')") } })
  const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }
  const handle = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view.handle
  const result = await f.owner.executeFinalizationGeneration({ handle })
  const prompt = lastUserMessage(f.dispatch.mock.calls[0]![0])
  expect(prompt).toContain(content)
  expect(prompt).toContain(writingLanguage === 'en-US'
   ? 'prioritize that correction and its current conditions over a more prominent earlier event'
   : '优先保留该更正及当前条件，不得被更显著的旧事件挤掉')
  expect(prompt).toContain(writingLanguage === 'en-US'
   ? 'Do not apply another character\'s change of plan to this character'
   : '不得将其他角色的安排变化套到该角色')
  expect(prompt).toContain(writingLanguage === 'en-US'
   ? 'Without a correction, retain this character\'s relevant event or still-pending plan'
   : '没有更正时，保留该角色有关事件或仍待执行的安排')
  expect(f.owner.commitFinalizationGeneration({ handle, artifact: f.artifactOf(result) })).toMatchObject({ success: true, applied: 1 })
  expect(f.db.prepare('SELECT cs_recent_events FROM characters WHERE character_id=?').pluck().get(f.characterId)).toBe(current)
  expect(f.db.prepare("SELECT cs_recent_events FROM characters WHERE character_id='character-gu'").pluck().get()).toBe('顾砚原有状态')
  expect(f.db.prepare('SELECT content_snapshot FROM finalization_outbox').pluck().get()).toBe(content)
  expect(f.dispatch).toHaveBeenCalledTimes(1)
 }
})

it('关系随角色状态在同一次请求里返回，模型只调用一次，时间线上出现该章节点',async()=>{
 const f=fixture(async(_request,options)=>{options.onVisible({kind:'delta',text:JSON.stringify({
  updates:[{characterId:'character-lan',currentState:{recentEvents:'北塔'},evidence:{text:prose}}],
  relations:[{source:'character-lan',target:'character-shen',relation:'结盟',evidence:{text:prose}}]})});return {finishReason:'stop',usage:null}},{secondCharacter:true})
 const slot={source:f.prepared.context.source,stepKey:'character_cards' as const}
 const recovery=f.owner.beginFinalizationGeneration({slot,modelId:'synthetic'})
 const receipt=await f.owner.executeFinalizationGeneration({handle:recovery.view.handle})
 expect(f.owner.commitFinalizationGeneration({handle:recovery.view.handle,artifact:f.artifactOf(receipt)})).toMatchObject({success:true,applied:1})
 expect(f.dispatch).toHaveBeenCalledTimes(1)
 expect(f.db.prepare('SELECT COUNT(*) FROM generation_attempts').pluck().get()).toBe(1)
 expect(f.db.prepare("SELECT value,effective_chapter AS chapter,draft_id AS draftId FROM character_continuity_events WHERE aspect='relation'").all()).toEqual([{value:'结盟',chapter:1,draftId:1}])
})
it('relations 畸形而 updates 合格的回答照常提交，不进合同修复，也不多调模型',async()=>{
 const f=fixture(async(_request,options)=>{options.onVisible({kind:'delta',text:JSON.stringify({
  updates:[{characterId:'character-lan',currentState:{recentEvents:'北塔'},evidence:{text:prose}}],relations:'无变化'})});return {finishReason:'stop',usage:null}})
 const slot={source:f.prepared.context.source,stepKey:'character_cards' as const}
 const recovery=f.owner.beginFinalizationGeneration({slot,modelId:'synthetic'})
 const receipt=await f.owner.executeFinalizationGeneration({handle:recovery.view.handle})
 expect(f.owner.commitFinalizationGeneration({handle:recovery.view.handle,artifact:f.artifactOf(receipt)})).toMatchObject({success:true,applied:1})
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})
it('characters最终合同要求每个update含recentEvents（中英）',async()=>{
 const zh=lastUserMessage((await splitEvidenceRun(undefined,[single])).dispatch.mock.calls[0]![0])
 const en=lastUserMessage((await splitEvidenceRun('en-US',[single])).dispatch.mock.calls[0]![0])
 expect(zh).toContain('每个 update 必须填写 recentEvents（本章结束时该角色的最新状态，50字以内）')
 expect(zh).toContain('location 只写正文明确写出的人物当前所在地点，不写事件或进度')
 expect(zh).toContain('正文只写了计划、决定或打算前往某处时，人物仍在原处')
 expect(zh).toContain('正文没有明确写出地点变化时不要列出 location')
 expect(zh).not.toContain('location 只写地点，不写事件或进度')
 expect(zh).toContain('只返回一个 JSON 对象：{"updates":[{"characterId":"冻结名单中的精确ID","currentState":{"recentEvents":"本章事件","location":"新地点"},"keyItemsDelta":[{"op":"acquire","item":"铜钥匙"}],"evidence":{"text":"原文精确引用"}}]}')
 expect(zh).not.toContain('只列出实际变化的字段')
 expect(en).toContain("Every update must include recentEvents (this character's latest state at the end of the chapter, within 50 words)")
 expect(en).toContain('location is only the place the chapter prose explicitly states the character is currently in, never an event or progress')
 expect(en).toContain('the character is still where they were')
 expect(en).toContain('do not list location')
 expect(en).not.toContain('location is a place, never an event or progress')
 expect(en).toContain('Return one JSON object: {"updates":[{"characterId":"exact ID from the frozen list","currentState":{"recentEvents":"this chapter\'s event","location":"new place"},"keyItemsDelta":[{"op":"acquire","item":"brass key"}],"evidence":{"text":"exact source quote"}}]}')
 expect(en).not.toContain('list only the fields that actually changed')
})

it.each(['cancelled', 'notes-changed'] as const)('starts an explicit fresh finalization attempt after %s, preserving history and sealed replay', async reason => {
 const f=await generated(), oldHandle=f.recovery.view.handle
 if(reason==='cancelled') f.owner.cancelFinalizationGeneration({handle:oldHandle})
 else {
  f.db.prepare('UPDATE blueprints SET notes=? WHERE chapter_number=1').run('作者新要点')
  expect(()=>f.owner.commitFinalizationGeneration(f.commitRequest)).toThrow('GENERATION_FINALIZATION_NOTES_CHANGED')
 }
 const next=f.owner.beginFinalizationGeneration({slot:f.slot,modelId:'synthetic'})
 expect(next.view.handle.runId).not.toBe(oldHandle.runId)
 expect(f.owner.beginFinalizationGeneration({slot:f.slot,modelId:'synthetic'}).view.handle).toEqual(next.view.handle)
 expect(()=>f.owner.commitFinalizationGeneration(f.commitRequest)).toThrow('GENERATION_FINALIZATION_SUPERSEDED')
 const receipt=await f.owner.executeFinalizationGeneration({handle:next.view.handle})
 const committed=f.owner.commitFinalizationGeneration({handle:next.view.handle,artifact:f.artifactOf(receipt)})
 expect(f.owner.beginFinalizationGeneration({slot:f.slot,modelId:'synthetic'}).effect).toEqual(committed)
 expect(f.db.prepare("SELECT COUNT(*) FROM generation_runs WHERE json_extract(binding_json,'$.sourceManifest.finalizationGenerationSlotKey') IS NOT NULL").pluck().get()).toBe(2)
 expect(f.dispatch).toHaveBeenCalledTimes(2)
})

it('显式重试两份坏引用只追加第三次，同 run/root 保留历史；普通恢复不生成', async () => {
 const wrong = (id: string) => ({ updates: [{ characterId: id, currentState: { location: '记录室' }, evidence: { text: '林岚更正记录，核查仍未开始，原定安排等待雨停。' } }] })
 const f = await splitEvidenceRun(undefined, [wrong, wrong, single])
 const retryOf = f.artifactOf(f.result)
 expect(() => f.owner.commitFinalizationGeneration({ handle: f.handle, artifact: retryOf })).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')
 const recovered = await f.owner.executeFinalizationGeneration({ handle: f.handle })
 expect(recovered.outcome.receipt.visibleArtifact.artifactId).toBe(retryOf.artifactId)
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 const request = { handle: f.handle, retryOf }
 const fixed = await f.owner.executeFinalizationGeneration(request)
 expect(f.dispatch).toHaveBeenCalledTimes(3)
 expect(fixed.run.handle).toEqual(f.handle)
 expect(fixed.run.artifacts).toHaveLength(3)
 expect(fixed.run.ledger?.physicalRequests).toBe(3)
 expect(lastUserMessage(f.dispatch.mock.calls[2]![0])).toContain('updates[0].evidence.text')
 expect(lastUserMessage(f.dispatch.mock.calls[2]![0])).toContain('精确匹配 0 次')
 expect(f.owner.commitFinalizationGeneration({ handle: f.handle, artifact: f.artifactOf(fixed) })).toMatchObject({ success: true, applied: 1 })
 expect((await f.owner.executeFinalizationGeneration(request)).outcome.receipt.visibleArtifact).toEqual(fixed.outcome.receipt.visibleArtifact)
 expect((await f.owner.executeFinalizationGeneration({ handle: f.handle })).outcome.receipt.visibleArtifact).toEqual(fixed.outcome.receipt.visibleArtifact)
 expect(f.dispatch).toHaveBeenCalledTimes(3)
})

it('同 retryOf 并发与 ACK 丢失重开只追加一次，普通恢复和旧 retryOf 回放各自候选', async () => {
 const f = await splitEvidenceRun(undefined, [joined(false), joined(false), joined(false), single])
 const request = { handle: f.handle, retryOf: f.artifactOf(f.result) }
 const next = f.reopen()
 const [a, b] = await Promise.all([next.executeFinalizationGeneration(request), next.executeFinalizationGeneration(request)])
 expect(a.outcome.receipt.visibleArtifact).toEqual(b.outcome.receipt.visibleArtifact)
 expect(f.dispatch).toHaveBeenCalledTimes(3)
 expect((await next.executeFinalizationGeneration({ handle: a.run.handle })).outcome.receipt.visibleArtifact).toEqual(a.outcome.receipt.visibleArtifact)
 expect(f.dispatch).toHaveBeenCalledTimes(3)
 const failed = a.outcome.receipt.visibleArtifact
 const fixed = await next.executeFinalizationGeneration({ handle: a.run.handle, retryOf: { artifactId: failed.artifactId, revision: failed.revision, textHash: failed.textHash } })
 expect(f.dispatch).toHaveBeenCalledTimes(4)
 const oldReplay = await next.executeFinalizationGeneration(request)
 expect(oldReplay.outcome.receipt.visibleArtifact).toEqual(a.outcome.receipt.visibleArtifact)
 expect(oldReplay.outcome.receipt.visibleArtifact).not.toEqual(fixed.outcome.receipt.visibleArtifact)
 expect((await next.executeFinalizationGeneration({ handle: a.run.handle })).outcome.receipt.visibleArtifact).toEqual(fixed.outcome.receipt.visibleArtifact)
 expect(f.dispatch).toHaveBeenCalledTimes(4)
})

it('历史 finalization:1 的旧提示 hash 只回放原 receipt，不与新反馈冲突', async () => {
 const f = await splitEvidenceRun(undefined, [joined(false), joined(false), single])
 f.db.prepare("UPDATE generation_attempts SET usage_receipt_json=json_set(usage_receipt_json,'$.requestHash',?) WHERE invocation_nonce='finalization:1'").run(textHash('old repair prompt'))
 const replay = await f.owner.executeFinalizationGeneration({ handle: f.handle })
 expect(replay.outcome.receipt.visibleArtifact).toEqual(f.result.outcome.receipt.visibleArtifact)
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 const fixed = await f.owner.executeFinalizationGeneration({ handle: f.handle, retryOf: f.artifactOf(f.result) })
 expect(f.dispatch).toHaveBeenCalledTimes(3)
 const retry = f.db.prepare("SELECT attempt_id FROM generation_attempts WHERE invocation_nonce LIKE 'finalization:retry:%'").pluck().get()
 f.db.prepare("UPDATE generation_attempts SET usage_receipt_json=json_set(usage_receipt_json,'$.requestHash',?) WHERE attempt_id=?").run(textHash('prior explicit repair prompt'), retry)
 expect((await f.owner.executeFinalizationGeneration({ handle: f.handle, retryOf: f.artifactOf(f.result) })).outcome.receipt.visibleArtifact).toEqual(fixed.outcome.receipt.visibleArtifact)
 expect(f.dispatch).toHaveBeenCalledTimes(3)
})

it('有效角色候选写入失败时显式重试仍只提交同一 artifact', async () => {
 const f = await generated('character_cards')
 f.db.exec("CREATE TRIGGER reject_character BEFORE UPDATE OF cs_location ON characters BEGIN SELECT RAISE(ABORT,'synthetic-write-failure'); END")
 expect(() => f.owner.commitFinalizationGeneration(f.commitRequest)).toThrow('synthetic-write-failure')
 const replay = await f.owner.executeFinalizationGeneration({ handle: f.commitRequest.handle, retryOf: f.commitRequest.artifact })
 expect(replay.outcome.receipt.visibleArtifact).toEqual(f.receipt.outcome.receipt.visibleArtifact)
 expect(f.dispatch).toHaveBeenCalledTimes(1)
 f.db.exec('DROP TRIGGER reject_character')
 expect(f.owner.commitFinalizationGeneration(f.commitRequest)).toMatchObject({ applied: 1 })
})

it('显式重试耗尽原 root 的时间预算后 begin 不得换根绕过', async () => {
 const f = await splitEvidenceRun(undefined, [joined(false), joined(false)])
 f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(f.result.run.ledger!.policy.maxActiveElapsedMs, f.handle.rootActionId)
 await expect(f.owner.executeFinalizationGeneration({ handle: f.handle, retryOf: f.artifactOf(f.result) })).rejects.toThrow(/BUDGET|ELAPSED/)
 const recovery = f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic' })
 expect(recovery.view.handle).toEqual(f.handle)
 expect(recovery.view.ledger?.physicalRequests).toBe(2)
 expect(f.db.prepare('SELECT COUNT(*) FROM generation_roots').pluck().get()).toBe(1)
 expect(f.dispatch).toHaveBeenCalledTimes(2)
})

it('#552 作者重试两次坏结果的运行：同 root 另开运行，给与首跑相同的 2 次请求；重复 begin 不再开第三个运行', async () => {
 const f = await splitEvidenceRun(undefined, [joined(false), joined(false), joined(false), single])
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 const retry = f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: f.handle.runId })
 expect(retry.view.handle.runId).not.toBe(f.handle.runId)
 expect(retry.view.handle.rootActionId).toBe(f.handle.rootActionId)
 expect(f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: f.handle.runId }).view.handle).toEqual(retry.view.handle)
 const fixed = await f.owner.executeFinalizationGeneration({ handle: retry.view.handle })
 expect(f.dispatch).toHaveBeenCalledTimes(4)
 expect(f.owner.commitFinalizationGeneration({ handle: retry.view.handle, artifact: f.artifactOf(fixed) })).toMatchObject({ success: true, applied: 1 })
 expect(f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: retry.view.handle.runId }).effect).toMatchObject({ applied: 1 })
 expect(f.db.prepare('SELECT COUNT(*) FROM generation_roots').pluck().get()).toBe(1)
})

it('同一根里重试的定稿保存后，被它取代的那次运行不再拦着这棵根收尾', async () => {
 const f = await splitEvidenceRun(undefined, [joined(false), joined(false), joined(false), single])
 const retry = f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: f.handle.runId })
 const fixed = await f.owner.executeFinalizationGeneration({ handle: retry.view.handle })
 f.owner.commitFinalizationGeneration({ handle: retry.view.handle, artifact: f.artifactOf(fixed) })
 const root = retry.view.handle.rootActionId
 expect(JSON.parse(f.db.prepare('SELECT action_json FROM generation_roots WHERE root_action_id=?').pluck().get(root) as string).status).toBe('paused')
 expect(f.db.prepare('SELECT status FROM generation_runs WHERE root_action_id=? ORDER BY rowid').pluck().all(root)).toEqual(['paused', 'paused'])
 expect(f.db.prepare(UNSETTLED_ROOTS).pluck().all()).not.toContain(root)
})

it('#552 作者重试有可提交结果的运行：沿用原运行，不另发请求', async () => {
 const f = await generated('character_cards')
 f.db.exec("CREATE TRIGGER reject_character BEFORE UPDATE OF cs_location ON characters BEGIN SELECT RAISE(ABORT,'synthetic-write-failure'); END")
 expect(() => f.owner.commitFinalizationGeneration(f.commitRequest)).toThrow('synthetic-write-failure')
 expect(f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: f.commitRequest.handle.runId }).view.handle).toEqual(f.commitRequest.handle)
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})

it.each(['elapsed', 'blocked'] as const)('#552 作者重试时原 root 已不能再发请求（%s）：报出原因，不换根也不另开运行', async mode => {
 const f = await splitEvidenceRun(undefined, [joined(false), joined(false)])
 if (mode === 'elapsed') f.db.prepare('UPDATE generation_roots SET active_elapsed_ms=? WHERE root_action_id=?').run(f.result.run.ledger!.policy.maxActiveElapsedMs, f.handle.rootActionId)
 else f.db.prepare("UPDATE generation_roots SET blocked_code='ROOT_BUDGET_EXHAUSTED' WHERE root_action_id=?").run(f.handle.rootActionId)
 expect(() => f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: f.handle.runId })).toThrow('ROOT_BUDGET_EXHAUSTED')
 expect(f.db.prepare('SELECT COUNT(*) FROM generation_runs').pluck().get()).toBe(1)
 expect(f.dispatch).toHaveBeenCalledTimes(2)
})

it('ADR-0030 已提交角色卡的运行绑定被封存后，同槽位换模型不能另开新根', async () => {
 const f = await generated('character_cards')
 expect(f.owner.commitFinalizationGeneration(f.commitRequest)).toMatchObject({ success: true })
 vi.spyOn(console, 'warn').mockImplementation(() => {})
 f.db.prepare("UPDATE generation_runs SET binding_json='{坏' WHERE run_id=?").run(f.commitRequest.handle.runId)
 admitGenerationLedger(f.db)
 const runs = () => f.db.prepare('SELECT COUNT(*) FROM generation_runs').pluck().get()
 const before = runs()
 expect(() => f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic-b' })).toThrow('GENERATION_LEDGER_UNREADABLE')
 expect(runs()).toBe(before)
})

it('ADR-0030 同槽位第一条运行的 open_key 读不出：报槽位冲突，不当作可用的前驱', async () => {
 const f = await generated('chapter_notes')
 f.db.prepare("UPDATE generation_runs SET open_key='{坏' WHERE run_id=?").run(f.commitRequest.handle.runId)
 expect(() => f.reopen().beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic' })).toThrow('GENERATION_FINALIZATION_SLOT_CONFLICT')
})

it("ADR-0030 跨记录认运行只看身份键：点击号属于别的槽位的运行不算这个槽位的，绑定里写的槽位不看", async () => {
  const f = await generated("chapter_notes")
  forgeSlotRetry(f.db, f.commitRequest.handle.runId, "finalization:另一个槽位")
  expect(() => f.reopen().beginFinalizationGeneration({ slot: f.slot, modelId: "synthetic" })).not.toThrow("GENERATION_FINALIZATION_SLOT_CONFLICT")
})

it("ADR-0030 跨记录认运行只看身份键：点击号同槽位、操作不是这一步定稿的运行不算前驱", async () => {
  const f = await generated("chapter_notes")
  forgeOtherOperation(f.db, f.commitRequest.handle.runId, "chapter-draft")
  expect(f.reopen().beginFinalizationGeneration({ slot: f.slot, modelId: "synthetic" }).view.handle).toEqual(f.commitRequest.handle)
})

it('#569 请求超时把根阻断后又取消了后处理：作者重试另开新根，真正发出请求并可提交', async () => {
 const f = fixture()
 const defaultDispatch = f.dispatch.getMockImplementation()!
 let hangFirstAttempt = true
 f.dispatch.mockImplementation((request, options) => hangFirstAttempt
  ? new Promise((_resolve, reject) => {
   options.signal.addEventListener('abort', () => reject(new Error('synthetic provider aborted')), { once: true })
  })
  : defaultDispatch(request, options))
 const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }
 const handle = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view.handle
 f.db.prepare("UPDATE generation_roots SET active_elapsed_ms=json_extract(budget_json,'$.maxActiveElapsedMs')-300 WHERE root_action_id=?").run(handle.rootActionId)
 try {
  await f.owner.executeFinalizationGeneration({ handle }).catch(() => undefined)
  expect(f.dispatch).toHaveBeenCalledTimes(1)
  expect(f.db.prepare('SELECT blocked_code FROM generation_roots WHERE root_action_id=?').pluck().get(handle.rootActionId)).toBe('ROOT_BUDGET_EXHAUSTED')
 } finally {
  hangFirstAttempt = false
 }
 f.owner.cancelFinalizationGeneration({ handle })
 const retry = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic', retryRunId: handle.runId })
 expect(retry.view.handle.rootActionId).not.toBe(handle.rootActionId)
 const receipt = await f.owner.executeFinalizationGeneration({ handle: retry.view.handle })
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 expect(f.owner.commitFinalizationGeneration({ handle: retry.view.handle, artifact: f.artifactOf(receipt) })).toMatchObject({ success: true, applied: 1 })
})

it('#569 根的请求次数已用完时作者重试：报出 ROOT_BUDGET_EXHAUSTED，不另开运行', async () => {
 const f = await splitEvidenceRun(undefined, [joined(false), joined(false)])
 f.dispatch.mockImplementation(async (_request, options) => {
  options.onVisible({ kind: 'delta', text: JSON.stringify(joined(false)(f.characterId)) }); return { finishReason: 'stop', usage: null }
 })
 let handle = f.handle
 const limit = f.result.run.ledger!.policy.maxPhysicalRequests
 for (let retry = 0; retry < limit && f.dispatch.mock.calls.length < limit; retry++) {
  handle = f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: handle.runId }).view.handle
  await f.owner.executeFinalizationGeneration({ handle }).catch(() => undefined)
 }
 expect(f.dispatch).toHaveBeenCalledTimes(limit)
 const runs = () => f.db.prepare('SELECT COUNT(*) FROM generation_runs').pluck().get()
 const before = runs()
 expect(() => f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: handle.runId })).toThrow('ROOT_BUDGET_EXHAUSTED')
 expect(runs()).toBe(before)
})

it('#552 作者重试被截断（length）的章节要点：结果不能提交，另开运行重新请求', async () => {
 const f = await generated('chapter_notes', 'length')
 expect(() => f.owner.commitFinalizationGeneration(f.commitRequest)).toThrow()
 const retry = f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: f.commitRequest.handle.runId })
 expect(retry.view.handle.runId).not.toBe(f.commitRequest.handle.runId)
 expect(retry.view.handle.rootActionId).toBe(f.commitRequest.handle.rootActionId)
})

it('#552 作者重试被截断（length）但合同合格的角色状态：结果不能提交，另开运行重新请求', async () => {
 const f = await splitEvidenceRun()
 f.dispatch.mockReset()
 f.dispatch.mockImplementation(async (_request, options) => {
  options.onVisible({ kind: 'delta', text: JSON.stringify(single(f.characterId)) }); return { finishReason: 'length', usage: null }
 })
 const fresh = fixture(f.dispatch.getMockImplementation(), { content: splitProse })
 const slot: FinalizationGenerationSlot = { source: fresh.prepared.context.source, stepKey: 'character_cards' }
 const handle = fresh.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view.handle
 const result = await fresh.owner.executeFinalizationGeneration({ handle })
 expect(() => fresh.owner.commitFinalizationGeneration({ handle, artifact: fresh.artifactOf(result) })).toThrow()
 const retry = fresh.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic', retryRunId: handle.runId })
 expect(retry.view.handle.runId).not.toBe(handle.runId)
 expect(retry.view.handle.rootActionId).toBe(handle.rootActionId)
})

it('#552 章节要点被作者改过后重试：另开的运行用作者现在选的模型', async () => {
 const f = await generated()
 f.db.prepare('UPDATE blueprints SET notes=? WHERE chapter_number=1').run('作者新要点')
 expect(() => f.owner.commitFinalizationGeneration(f.commitRequest)).toThrow('GENERATION_FINALIZATION_NOTES_CHANGED')
 const retry = f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic-b', retryRunId: f.commitRequest.handle.runId })
 expect(retry.view.handle.runId).not.toBe(f.commitRequest.handle.runId)
 expect(retry.modelId).toBe('synthetic-b')
})

it('#1367 升级后提示词变了：作者重试没写入的角色状态，按现在的提示词另开运行并提交', async () => {
 const f = await generated('character_cards')
 const binding = JSON.parse(f.db.prepare('SELECT binding_json FROM generation_runs WHERE run_id=?').pluck().get(f.commitRequest.handle.runId) as string)
 const task = binding.sourceManifest.finalizationGenerationTask
 const current = task.messages[1].content
 task.messages[1].content = '旧版提示词'
 binding.sourceManifest.finalizationGenerationTaskHash = textHash(JSON.stringify(task))
 f.db.prepare('UPDATE generation_runs SET binding_json=? WHERE run_id=?').run(JSON.stringify(binding), f.commitRequest.handle.runId)
 const retry = f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: f.commitRequest.handle.runId })
 expect(retry.sourceStatus).toBe('current')
 expect(retry.view.handle.runId).not.toBe(f.commitRequest.handle.runId)
 const receipt = await f.owner.executeFinalizationGeneration({ handle: retry.view.handle })
 expect(JSON.stringify(f.dispatch.mock.calls.at(-1)![0])).toContain(JSON.stringify(current).slice(1, -1))
 expect(f.owner.commitFinalizationGeneration({ handle: retry.view.handle, artifact: f.artifactOf(receipt) })).toMatchObject({ success: true, applied: 1 })
})

it.each(['character_cards', 'chapter_notes'] as const)('#1367 模板改过后作者重试没写入的结果，按现在的模板另开运行并提交：%s', async stepKey => {
 const f = await generated(stepKey)
 f.changePrompt(' 新版要求')
 expect(f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic' })).toMatchObject({ sourceStatus: 'conflict', view: { handle: f.commitRequest.handle } })
 const retry = f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: f.commitRequest.handle.runId })
 expect(retry.sourceStatus).toBe('current')
 expect(retry.view.handle.runId).not.toBe(f.commitRequest.handle.runId)
 const receipt = await f.owner.executeFinalizationGeneration({ handle: retry.view.handle })
 expect(lastUserMessage(f.dispatch.mock.calls.at(-1)![0])).toContain('新版要求')
 expect(f.owner.commitFinalizationGeneration({ handle: retry.view.handle, artifact: f.artifactOf(receipt) })).toMatchObject({ success: true })
})

it.each(['模板没变', '只换了模型', '换了写作语言', '定稿角色已删除'] as const)('#1367 %s时作者重试有结果的运行：沿用原运行，不另发请求', async kind => {
 const f = await generated('character_cards')
 if (kind === '换了写作语言') { f.changePrompt(' English'); f.db.exec("UPDATE project_core SET writing_language='en-US'") }
 if (kind === '定稿角色已删除') { f.changePrompt(' 新版要求'); f.db.exec('UPDATE characters SET retired=1') }
 const retry = f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: kind === '只换了模型' ? 'synthetic-b' : 'synthetic', retryRunId: f.commitRequest.handle.runId })
 expect(retry.view.handle).toEqual(f.commitRequest.handle)
 expect(f.dispatch).toHaveBeenCalledTimes(1)
})

it('#552 retryRunId 不是当前运行时按普通恢复处理，不另开运行', async () => {
 const f = await splitEvidenceRun(undefined, [joined(false), joined(false)])
 expect(f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: 'not-the-current-run' }).view.handle).toEqual(f.handle)
 expect(f.dispatch).toHaveBeenCalledTimes(2)
})

it.each(['stale-target', 'forged-hash', 'discarded', 'source-changed', 'root-pending', 'blocked'] as const)('显式修正拒绝 %s 且不发新请求', async mode => {
 const f = await splitEvidenceRun(undefined, [joined(false), joined(false)])
 let retryOf = f.artifactOf(f.result)
 if (mode === 'stale-target') { const first = f.result.run.artifacts[0]!; retryOf = { artifactId: first.artifactId, revision: first.revision, textHash: first.textHash } }
 if (mode === 'forged-hash') retryOf = { ...retryOf, textHash: textHash('forged') }
 if (mode === 'discarded') f.owner.discardCandidate(f.handle, retryOf.artifactId)
 if (mode === 'source-changed') f.db.prepare('UPDATE finalization_outbox_all SET content_snapshot=?,content_hash=?').run('作者新正文', textHash('作者新正文'))
 if (mode === 'root-pending') f.db.prepare("UPDATE generation_attempts SET attempt_json=json_set(attempt_json,'$.status','dispatch-marked') WHERE invocation_nonce='finalization:0'").run()
 if (mode === 'blocked') f.db.prepare("UPDATE generation_roots SET blocked_code='ROOT_BUDGET_EXHAUSTED'").run()
 await expect(f.owner.executeFinalizationGeneration({ handle: f.handle, retryOf })).rejects.toThrow()
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 expect(f.db.prepare('SELECT COUNT(*) FROM generation_attempts').pluck().get()).toBe(2)
})

it('显式修正重复调用在请求在途时加入原 promise，不多发请求', async () => {
 const f = await splitEvidenceRun(undefined, [joined(false), joined(false)])
 let release!: () => void, entered!: () => void
 const pause = new Promise<void>(resolve => { release = resolve }), started = new Promise<void>(resolve => { entered = resolve })
 f.dispatch.mockImplementationOnce(async (_request, options) => { entered(); await pause; options.onVisible({ kind: 'delta', text: JSON.stringify(single(f.characterId)) }); return { finishReason: 'stop', usage: null } })
 const request = { handle: f.handle, retryOf: f.artifactOf(f.result) }
 const first = f.owner.executeFinalizationGeneration(request)
 await started
 const duplicate = f.owner.executeFinalizationGeneration(request)
 const ordinary = f.owner.executeFinalizationGeneration({ handle: f.handle })
 expect(f.dispatch).toHaveBeenCalledTimes(3)
 release()
 const receipts = await Promise.all([first, duplicate, ordinary])
 expect(receipts.map(receipt => receipt.outcome.receipt.visibleArtifact)).toEqual(Array(3).fill(receipts[0]!.outcome.receipt.visibleArtifact))
 expect(f.dispatch).toHaveBeenCalledTimes(3)
})

it('角色显式重试保留共享 notes root 的 effect 与累计预算', async () => {
 const f = await generated()
 const notes = f.owner.commitFinalizationGeneration(f.commitRequest)
 const slot: FinalizationGenerationSlot = { source: f.slot.source, stepKey: 'character_cards' }
 const handle = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view.handle
 for (let i = 0; i < 2; i++) f.dispatch.mockImplementationOnce(async (_request, options) => { options.onVisible({ kind: 'delta', text: '{"updates": [' }); return { finishReason: 'stop', usage: null } })
 const bad = await f.owner.executeFinalizationGeneration({ handle })
 f.dispatch.mockImplementationOnce(async (_request, options) => { options.onVisible({ kind: 'delta', text: f.response() }); return { finishReason: 'stop', usage: null } })
 const fixed = await f.owner.executeFinalizationGeneration({ handle, retryOf: f.artifactOf(bad) })
 expect(fixed.run.handle.rootActionId).toBe(f.recovery.view.handle.rootActionId)
 expect(fixed.run.ledger?.policy).toEqual(bad.run.ledger?.policy)
 expect(fixed.run.ledger?.physicalRequests).toBe(4)
 expect(fixed.run.ledger!.tokenLiability).toBeGreaterThan(bad.run.ledger!.tokenLiability)
 expect(f.owner.readFinalizationGeneration({ slot: f.slot })?.effect).toEqual(notes)
 expect(f.owner.read(f.recovery.view.handle).status).not.toBe('cancelled')
 expect(f.owner.commitFinalizationGeneration({ handle, artifact: f.artifactOf(fixed) })).toMatchObject({ success: true, applied: 1 })
 expect(f.dispatch).toHaveBeenCalledTimes(4)
})

it('证据反馈区分至少两次精确匹配与偏移错误，仍保留原错误码', async () => {
 const f = await splitEvidenceRun(undefined, [single])
 const repeated = { updates: [{ characterId: f.characterId, currentState: { location: '记录室' }, evidence: { text: '林岚' } }] }
 expect(() => parseFinalizedCharacterStateResponse(JSON.stringify(repeated), f.prepared.context)).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')
 const duplicate = fixture(undefined, { content: splitProse })
 duplicate.dispatch.mockImplementationOnce(async (_request, options) => { options.onVisible({ kind: 'delta', text: JSON.stringify({ updates: repeated.updates.map(update => ({ ...update, characterId: duplicate.characterId })) }) }); return { finishReason: 'stop', usage: null } })
 const handle = duplicate.owner.beginFinalizationGeneration({ slot: { source: duplicate.prepared.context.source, stepKey: 'character_cards' }, modelId: 'synthetic' }).view.handle
 await duplicate.owner.executeFinalizationGeneration({ handle })
 expect(lastUserMessage(duplicate.dispatch.mock.calls[1]![0])).toContain('精确匹配至少 2 次')
 const offset = await splitEvidenceRun(undefined, [joined(true), single])
 expect(lastUserMessage(offset.dispatch.mock.calls[1]![0])).toContain('updates[0].evidence.text：原文中找不到逐字匹配')
 expect(lastUserMessage(offset.dispatch.mock.calls[1]![0])).toContain('省略 start/end')
})

it('resume 等待期间失败 artifact 被丢弃后，不得按旧快照发修正请求', async () => {
 const f = await splitEvidenceRun(undefined, [joined(false), joined(false)])
 const next = f.reopen(), retryOf = f.artifactOf(f.result)
 const executing = next.executeFinalizationGeneration({ handle: f.handle, retryOf })
 f.db.prepare("UPDATE generation_artifacts SET status='discarded' WHERE artifact_id=?").run(retryOf.artifactId)
 await expect(executing).rejects.toThrow('GENERATION_FINALIZATION_ARTIFACT_INVALID')
 expect(f.dispatch).toHaveBeenCalledTimes(2)
})

it.each([['chapter_notes', 'before-visible'], ['chapter_notes', 'partial'], ['character_cards', 'partial']] as const)('#420 %s 传输失败（%s）后显式恢复只重发一次，并发、重开与提交后都收敛', async (stepKey, failure) => {
 let failNext = false
 const f = fixture(async (request, options) => {
  const characters = (request as { task: { purpose: string } }).task.purpose.includes('character')
  if (failNext && characters === (stepKey === 'character_cards')) {
   failNext = false
   if (failure === 'partial') options.onVisible({ kind: 'delta', text: '林岚' })
   throw new Error('合成断流')
  }
  options.onVisible({ kind: 'delta', text: characters ? f.response() : '林岚进入北塔。' }); return { finishReason: 'stop', usage: null }
 })
 const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey }
 if (stepKey === 'character_cards') {
  const notes = f.owner.beginFinalizationGeneration({ slot: { ...slot, stepKey: 'chapter_notes' }, modelId: 'synthetic' })
  f.owner.commitFinalizationGeneration({ handle: notes.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: notes.view.handle })) })
 }
 const before = f.dispatch.mock.calls.length
 failNext = true
 const { handle } = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view
 expect((await f.owner.executeFinalizationGeneration({ handle })).outcome.status).not.toBe('completed')
 expect((await f.owner.executeFinalizationGeneration({ handle })).outcome.status).not.toBe('completed')
 expect(f.dispatch).toHaveBeenCalledTimes(before + 1)
 const recoverFrom = f.owner.readFinalizationGeneration({ slot })!.view.budgetDiagnostics!.at(-1)!.attemptId
 const [recovered, duplicate] = await Promise.all([f.owner.executeFinalizationGeneration({ handle, recoverFrom }), f.owner.executeFinalizationGeneration({ handle, recoverFrom })])
 expect(recovered.outcome).toMatchObject({ status: 'completed', finishReason: 'stop' })
 expect(duplicate.outcome.receipt.visibleArtifact).toEqual(recovered.outcome.receipt.visibleArtifact)
 expect(f.dispatch).toHaveBeenCalledTimes(before + 2)
 const next = f.reopen()
 expect((await next.executeFinalizationGeneration({ handle, recoverFrom })).outcome.receipt.visibleArtifact).toEqual(recovered.outcome.receipt.visibleArtifact)
 expect((await next.executeFinalizationGeneration({ handle })).outcome.receipt.visibleArtifact).toEqual(recovered.outcome.receipt.visibleArtifact)
 const succeeded = next.readFinalizationGeneration({ slot })!.view.budgetDiagnostics!.at(-1)!.attemptId
 await expect(next.executeFinalizationGeneration({ handle, recoverFrom: succeeded })).rejects.toThrow('GENERATION_FINALIZATION_RECOVERY_UNAVAILABLE')
 await expect(next.executeFinalizationGeneration({ handle, recoverFrom: `${recoverFrom}:2` })).rejects.toThrow('GENERATION_FINALIZATION_REQUEST_INVALID')
 expect(next.commitFinalizationGeneration({ handle, artifact: f.artifactOf(recovered) })).toMatchObject({ success: true, stepKey })
 const changes = f.db.prepare('SELECT total_changes()').pluck().get()
 expect((await next.executeFinalizationGeneration({ handle, recoverFrom })).outcome.receipt.visibleArtifact).toEqual(recovered.outcome.receipt.visibleArtifact)
 expect(f.db.prepare('SELECT total_changes()').pluck().get()).toBe(changes)
 expect(f.dispatch).toHaveBeenCalledTimes(before + 2)
 expect(f.db.prepare('SELECT COUNT(*) FROM generation_attempts WHERE run_id=?').pluck().get(handle.runId)).toBe(2)
})

it('#420 请求在途时关闭项目，重开后显式恢复经 resume 只重发一次并可提交', async () => {
 let hang = true
 const f = fixture(async (_request, options) => {
  if (hang) { hang = false; return new Promise<never>(() => {}) }
  options.onVisible({ kind: 'delta', text: '林岚进入北塔。' }); return { finishReason: 'stop', usage: null }
 })
 const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
 const { handle } = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view
 void f.owner.executeFinalizationGeneration({ handle }).catch(() => undefined)
 await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(1))
 const next = f.reopen()
 expect((await next.executeFinalizationGeneration({ handle })).outcome.status).not.toBe('completed')
 expect(f.dispatch).toHaveBeenCalledTimes(1)
 const recoverFrom = next.readFinalizationGeneration({ slot })!.view.budgetDiagnostics!.at(-1)!.attemptId
 const recovered = await next.executeFinalizationGeneration({ handle, recoverFrom })
 expect(recovered.outcome).toMatchObject({ status: 'completed', content: '林岚进入北塔。' })
 expect(f.dispatch).toHaveBeenCalledTimes(2)
 expect(next.commitFinalizationGeneration({ handle, artifact: f.artifactOf(recovered) })).toMatchObject({ success: true, chapterNotes: '林岚进入北塔。' })
 expect((await next.executeFinalizationGeneration({ handle, recoverFrom })).outcome.receipt.visibleArtifact).toEqual(recovered.outcome.receipt.visibleArtifact)
 expect(f.dispatch).toHaveBeenCalledTimes(2)
})

it('#420 recoverFrom 指向同 root 另一步骤的尝试时，按本运行的普通路径只请求一次', async () => {
 const f = fixture(async (request, options) => {
  const characters = (request as { task: { purpose: string } }).task.purpose.includes('character')
  options.onVisible({ kind: 'delta', text: characters ? f.response() : '林岚进入北塔。' }); return { finishReason: 'stop', usage: null }
 })
 const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }
 const notes = f.owner.beginFinalizationGeneration({ slot: { ...slot, stepKey: 'chapter_notes' }, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: notes.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: notes.view.handle })) })
 const notesAttempt = f.owner.readFinalizationGeneration({ slot: { ...slot, stepKey: 'chapter_notes' } })!.latestAttempt!.attemptId
 const characters = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' })
 expect(characters.view.handle.rootActionId).toBe(notes.view.handle.rootActionId)
 expect(characters.view.budgetDiagnostics!.at(-1)!.attemptId).toBe(notesAttempt)
 expect(characters.latestAttempt).toBeUndefined()
 const before = f.dispatch.mock.calls.length
 const result = await f.owner.executeFinalizationGeneration({ handle: characters.view.handle, recoverFrom: notesAttempt })
 expect(result.outcome).toMatchObject({ status: 'completed', finishReason: 'stop' })
 expect(f.dispatch).toHaveBeenCalledTimes(before + 1)
 expect(f.owner.readFinalizationGeneration({ slot })!.latestAttempt).toMatchObject({ inFlight: false, finishReason: 'stop', failureCode: null })
})

it('#420 生成记录写入失败后点重试：报出写入失败本身，而不是界面认不出的记录无效', async () => {
 const f = fixture(async (_request, options) => { options.onVisible({ kind: 'delta', text: '林岚进入北塔。' }); return { finishReason: 'stop', usage: null } })
 const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
 const { handle } = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view
 const snapshot = vi.spyOn(GenerationRunRepository.prototype, 'snapshot').mockImplementation(() => { throw new Error('disk full') })
 const failed = await f.owner.executeFinalizationGeneration({ handle })
 expect(failed.outcome.status).not.toBe('completed')
 snapshot.mockRestore()
 const recoverFrom = f.owner.readFinalizationGeneration({ slot })!.latestAttempt!.attemptId
 await expect(f.owner.executeFinalizationGeneration({ handle, recoverFrom })).rejects.toThrow('GENERATION_STORAGE_FAILED')
 expect(f.dispatch).toHaveBeenCalledTimes(1)
 f.owner.discardCandidate(handle, f.artifactOf(failed).artifactId)
})

it('ADR-0030 已取消的定稿运行 action_json 读不出：重开后不能提交', async () => {
 const f = await generated()
 vi.spyOn(console, 'warn').mockImplementation(() => {})
 f.owner.cancelFinalizationGeneration({ handle: f.commitRequest.handle })
 expect(() => f.owner.commitFinalizationGeneration(f.commitRequest)).toThrow('GENERATION_ACTION_CANCELLED')
 f.owner.suspendForProjectClose()
 damageLedger(f.db, 'action_json', f.commitRequest.handle)
 const next = f.reopen()
 expect(() => next.commitFinalizationGeneration(f.commitRequest)).toThrow('GENERATION_LEDGER_UNREADABLE')
})

it.each<DamagedColumn>(['binding_json', 'action_json', 'usage_receipt_json', 'artifact_json', 'budget_json'])('ADR-0030 已提交角色卡的运行 %s 读不出：同槽位换模型被拒绝，不另开新根；其余列举照常', async column => {
 const f = await generated('character_cards')
 vi.spyOn(console, 'warn').mockImplementation(() => {})
 f.owner.commitFinalizationGeneration(f.commitRequest)
 f.owner.suspendForProjectClose()
 damageLedger(f.db, column, f.commitRequest.handle)
 const next = f.reopen(), roots = rootCount(f.db)
 expect(() => next.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic-b' })).toThrow('GENERATION_LEDGER_UNREADABLE')
 expect(rootCount(f.db)).toBe(roots)
 expect(await failingCalls(enumerations(next))).toEqual([])
})

it.each([['character_cards', 'chapter_notes'], ['chapter_notes', 'character_cards']] as const)('ADR-0030 %s 的运行绑定读不出：同一章的 %s 不能开跑', async (sealed, other) => {
 const f = await generated(sealed)
 vi.spyOn(console, 'warn').mockImplementation(() => {})
 f.owner.commitFinalizationGeneration(f.commitRequest)
 f.owner.suspendForProjectClose()
 damageLedger(f.db, 'binding_json', f.commitRequest.handle)
 const next = f.reopen(), roots = rootCount(f.db)
 expect(() => next.beginFinalizationGeneration({ slot: { ...f.slot, stepKey: other }, modelId: 'synthetic' })).toThrow('GENERATION_LEDGER_UNREADABLE')
 expect(rootCount(f.db)).toBe(roots)
})

it('ADR-0030 取消后没提交效果的要点运行 budget_json 读不出：同槽位重试被拒绝，不另开新根', async () => {
 const f = await generated('chapter_notes')
 vi.spyOn(console, 'warn').mockImplementation(() => {})
 f.owner.cancelFinalizationGeneration({ handle: f.commitRequest.handle })
 f.owner.suspendForProjectClose()
 damageLedger(f.db, 'budget_json', f.commitRequest.handle)
 const next = f.reopen(), roots = rootCount(f.db)
 expect(() => next.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic', retryRunId: f.commitRequest.handle.runId })).toThrow('GENERATION_LEDGER_UNREADABLE')
 expect(rootCount(f.db)).toBe(roots)
})

function forgeSlotRetry(db: import("better-sqlite3").Database, runId: string, nonce: string) {
  const columns = (db.prepare("SELECT name FROM pragma_table_info('generation_runs')").pluck().all() as string[]).filter(name => name !== "run_id" && name !== "open_key")
  const [click, root] = JSON.parse(db.prepare("SELECT open_key FROM generation_runs WHERE run_id=?").pluck().get(runId) as string) as [string, string]
  const parts = JSON.parse(click) as string[]
  parts[2] = nonce
  db.prepare(`INSERT INTO generation_runs(run_id,open_key,${columns.join(",")}) SELECT ?,?,${columns.join(",")} FROM generation_runs WHERE run_id=?`)
    .run(`${runId}-forged`, JSON.stringify([JSON.stringify(parts), root]), runId)
}

function forgeOtherOperation(db: import("better-sqlite3").Database, runId: string, operation: string) {
  const columns = (db.prepare("SELECT name FROM pragma_table_info('generation_runs')").pluck().all() as string[]).filter(name => !["run_id", "open_key", "binding_json"].includes(name))
  const [click, root] = JSON.parse(db.prepare("SELECT open_key FROM generation_runs WHERE run_id=?").pluck().get(runId) as string) as [string, string]
  const parts = JSON.parse(click) as string[]
  parts[1] = operation
  db.prepare(`INSERT INTO generation_runs(run_id,open_key,binding_json,${columns.join(",")}) SELECT ?,?,json_remove(json_set(binding_json,'$.sourceManifest.operation',?),'$.sourceManifest.finalizationGenerationSlotKey'),${columns.join(",")} FROM generation_runs WHERE run_id=?`)
    .run(`${runId}-other`, JSON.stringify([JSON.stringify(parts), root]), operation, runId)
}

const SILICON_V41 = { provider: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1', modelName: 'deepseek-ai/DeepSeek-V4.1-Flash' } as const
const sentReasoning = (request: unknown) => (request as { plan: { options: { reasoning?: unknown } } }).plan.options.reasoning
it.each(['chapter_notes', 'character_cards'] as const)('%s：硅基 V4.1 Flash 自动档关思考，生成记录记下这次的推理参数', async stepKey => {
  const f = fixture(stepKey === 'chapter_notes' ? async (_r, o) => { o.onVisible({ kind: 'delta', text: '林岚进入北塔。' }); return { finishReason: 'stop', usage: null } } : undefined,
    { model: { ...SILICON_V41, reasoningOverride: 'auto' } })
  const recovery = f.owner.beginFinalizationGeneration({ slot: { source: f.prepared.context.source, stepKey }, modelId: 'synthetic' })
  await f.owner.executeFinalizationGeneration({ handle: recovery.view.handle })
  const off = { adapter: 'siliconflow-v4-thinking', reasoningEffort: 'off' }
  expect(f.dispatch).toHaveBeenCalledOnce()
  expect(sentReasoning(f.dispatch.mock.calls[0]![0])).toEqual(off)
  expect(JSON.parse(f.db.prepare('SELECT usage_receipt_json FROM generation_attempts').pluck().get() as string).reasoning).toEqual(off)
})
it.each(['high', 'max'] as const)('作者选了 %s：定稿后整理照发思考参数并记进生成记录', async reasoningOverride => {
  const f = fixture(undefined, { model: { ...SILICON_V41, reasoningOverride } })
  const recovery = f.owner.beginFinalizationGeneration({ slot: { source: f.prepared.context.source, stepKey: 'character_cards' }, modelId: 'synthetic' })
  await f.owner.executeFinalizationGeneration({ handle: recovery.view.handle })
  const chosen = { adapter: 'siliconflow-v4-thinking', reasoningEffort: reasoningOverride }
  expect(sentReasoning(f.dispatch.mock.calls[0]![0])).toEqual(chosen)
  expect(JSON.parse(f.db.prepare('SELECT usage_receipt_json FROM generation_attempts').pluck().get() as string).reasoning).toEqual(chosen)
})

const dispatchedModels = (f: ReturnType<typeof fixture>) => f.dispatch.mock.calls.map(([request]) => (request as { model: ModelProfile }).model.id)
const reply = (text: string): GenerationRunServiceDependencies['dispatch'] => async (_request, options) => { options.onVisible({ kind: 'delta', text }); return { finishReason: 'stop', usage: null } }

it.each(['GENERATION_PROVIDER_AUTH_FAILED', 'GENERATION_PROVIDER_NO_BALANCE'])('#1293 章节要点请求失败（%s）后模型被删：作者重试用现在选的模型另开一份预算，要点和角色状态都能写入', async code => {
 const f = fixture(async () => { throw new Error(code) }, { model: { maxTokens: 1024, capabilities: { contextWindowTokens: 16384, maxOutputTokens: 1024, reasoning: false, structuredOutput: true, usage: true } } })
 const notes: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
 const failed = f.owner.beginFinalizationGeneration({ slot: notes, modelId: 'synthetic' }).view.handle
 await f.owner.executeFinalizationGeneration({ handle: failed })
 f.removeModel('synthetic')
 const owner = f.reopen()
 f.dispatch.mockClear()
 f.dispatch.mockImplementation(reply('林岚进入北塔。'))

 const retry = owner.beginFinalizationGeneration({ slot: notes, modelId: 'synthetic-b', retryRunId: failed.runId })
 expect(retry).toMatchObject({ modelId: 'synthetic-b', sourceStatus: 'current' })
 expect(retry.view.handle.rootActionId).not.toBe(failed.rootActionId)
 const written = await owner.executeFinalizationGeneration({ handle: retry.view.handle })
 owner.commitFinalizationGeneration({ handle: retry.view.handle, artifact: f.artifactOf(written) })
 f.dispatch.mockImplementation(reply(f.response()))
 const cards = owner.beginFinalizationGeneration({ slot: { ...notes, stepKey: 'character_cards' }, modelId: 'synthetic-b' })
 expect(cards.view.handle.rootActionId).toBe(retry.view.handle.rootActionId)
 const states = await owner.executeFinalizationGeneration({ handle: cards.view.handle })
 expect(owner.commitFinalizationGeneration({ handle: cards.view.handle, artifact: f.artifactOf(states) })).toMatchObject({ success: true, applied: 1 })
 expect(dispatchedModels(f)).toEqual(['synthetic-b', 'synthetic-b'])
})

it('#1293 章节要点已写入后模型被删：角色状态用现在选的模型另开一份预算', async () => {
 const f = await generated('chapter_notes')
 f.owner.commitFinalizationGeneration(f.commitRequest)
 f.removeModel('synthetic')
 const owner = f.reopen()
 f.dispatch.mockClear()
 f.dispatch.mockImplementation(reply(f.response()))
 const cards = owner.beginFinalizationGeneration({ slot: { ...f.slot, stepKey: 'character_cards' }, modelId: 'synthetic-b' })
 expect(cards.modelId).toBe('synthetic-b')
 expect(cards.view.handle.rootActionId).not.toBe(f.commitRequest.handle.rootActionId)
 const states = await owner.executeFinalizationGeneration({ handle: cards.view.handle })
 expect(owner.commitFinalizationGeneration({ handle: cards.view.handle, artifact: f.artifactOf(states) })).toMatchObject({ success: true, applied: 1 })
 expect(dispatchedModels(f)).toEqual(['synthetic-b'])
})

it.each(['chapter_notes', 'character_cards'] as const)('#1293 %s 已生成还没写入时模型被删：来源没变就照常写入，不发请求', async stepKey => {
 const f = await generated(stepKey)
 f.removeModel('synthetic')
 const owner = f.reopen()
 f.dispatch.mockClear()
 const read = owner.readFinalizationGeneration({ slot: f.slot })!
 expect(read.sourceStatus).toBe('current')
 const opened = owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic-b', retryRunId: read.view.handle.runId })
 expect(opened.view.handle.runId).toBe(f.commitRequest.handle.runId)
 expect(owner.commitFinalizationGeneration({ handle: opened.view.handle, artifact: f.commitRequest.artifact })).toMatchObject({ success: true })
 expect(f.dispatch).not.toHaveBeenCalled()
})

it('#1293 章节要点已生成还没写入时模型被删、正文也改过：仍按来源变化拒绝写入', async () => {
 const f = await generated('chapter_notes')
 f.removeModel('synthetic')
 f.db.prepare("UPDATE project_core SET writing_language='en-US' WHERE id='main'").run()
 const owner = f.reopen()
 const read = owner.readFinalizationGeneration({ slot: f.slot })!
 expect(read.sourceStatus).toBe('conflict')
 expect(() => owner.commitFinalizationGeneration({ handle: read.view.handle, artifact: f.commitRequest.artifact })).toThrow('GENERATION_SOURCE_CHANGED')
})

it('#1293 章节要点开了运行还没发请求时模型被删：换现在选的模型另开运行', async () => {
 const f = fixture(reply('林岚进入北塔。'))
 const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
 const opened = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view.handle
 f.removeModel('synthetic')
 const owner = f.reopen()
 const next = owner.beginFinalizationGeneration({ slot, modelId: 'synthetic-b' })
 expect(next.view.handle.runId).not.toBe(opened.runId)
 const written = await owner.executeFinalizationGeneration({ handle: next.view.handle })
 expect(owner.commitFinalizationGeneration({ handle: next.view.handle, artifact: f.artifactOf(written) })).toMatchObject({ success: true })
 expect(dispatchedModels(f)).toEqual(['synthetic-b'])
})

it('#1293 模型被删、现在也没有可用模型：开不了新运行，报没有模型', async () => {
 const f = fixture(async () => { throw new Error('GENERATION_PROVIDER_AUTH_FAILED') })
 const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
 const failed = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view.handle
 await f.owner.executeFinalizationGeneration({ handle: failed })
 f.removeModel('synthetic')
 expect(() => f.reopen().beginFinalizationGeneration({ slot, modelId: '', retryRunId: failed.runId })).toThrow('GENERATION_MODEL_REQUIRED')
 expect(f.db.prepare('SELECT COUNT(*) FROM generation_runs').pluck().get()).toBe(1)
})

it('#1293 批量写作里的定稿后处理不放宽：模型被删后仍按来源变化处理', async () => {
 const f = await generated('chapter_notes')
 f.db.prepare("UPDATE generation_roots SET action_json=json_set(action_json,'$.operation','batch-chapters') WHERE root_action_id=?").run(f.commitRequest.handle.rootActionId)
 expect(f.owner.readFinalizationGeneration({ slot: f.slot })?.sourceStatus).toBe('current')
 f.removeModel('synthetic')
 expect(f.owner.readFinalizationGeneration({ slot: f.slot })?.sourceStatus).toBe('conflict')
 expect(() => f.owner.commitFinalizationGeneration(f.commitRequest)).toThrow('GENERATION_MODEL_MISSING')
 const runs = f.db.prepare('SELECT COUNT(*) FROM generation_runs').pluck()
 const before = runs.get()
 const parentRootActionId = f.commitRequest.handle.rootActionId
 expect(f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic-b', parentRootActionId })).toMatchObject({ modelId: 'synthetic', sourceStatus: 'conflict' })
 expect(runs.get()).toBe(before)
})

it('#1293 批量写作里的章节要点已写入后模型被删：角色状态不换成别的模型', async () => {
 const f = await generated('chapter_notes')
 f.owner.commitFinalizationGeneration(f.commitRequest)
 f.db.prepare("UPDATE generation_roots SET action_json=json_set(action_json,'$.operation','batch-chapters') WHERE root_action_id=?").run(f.commitRequest.handle.rootActionId)
 f.removeModel('synthetic')
 expect(() => f.owner.beginFinalizationGeneration({ slot: { ...f.slot, stepKey: 'character_cards' }, modelId: 'synthetic-b' })).toThrow('MODEL_NOT_FOUND')
})

it('#1293 章节要点用完根的额度后模型被删：角色状态不靠换模型绕过，报额度用完', async () => {
 const f = await generated('chapter_notes')
 f.owner.commitFinalizationGeneration(f.commitRequest)
 f.db.prepare("UPDATE generation_roots SET blocked_code='ROOT_BUDGET_EXHAUSTED' WHERE root_action_id=?").run(f.commitRequest.handle.rootActionId)
 f.removeModel('synthetic')
 const owner = f.reopen()
 const roots = f.db.prepare('SELECT COUNT(*) FROM generation_roots').pluck()
 const before = roots.get()
 expect(() => owner.beginFinalizationGeneration({ slot: { ...f.slot, stepKey: 'character_cards' }, modelId: 'synthetic-b' })).toThrow('ROOT_BUDGET_EXHAUSTED')
 expect(roots.get()).toBe(before)
})

it('#1293 读不到模型设置：没写入的要点报模型设置坏了，不说来源变了；恢复后照常写入，写入后读不到也能回放', async () => {
 const f = await generated('chapter_notes')
 f.setModelSettingsReadable(false)
 expect(() => f.owner.readFinalizationGeneration({ slot: f.slot })).toThrow('LLM_MODEL_CONFIG_CORRUPT')
 expect(() => f.owner.beginFinalizationGeneration({ slot: f.slot, modelId: 'synthetic' })).toThrow('LLM_MODEL_CONFIG_CORRUPT')
 f.setModelSettingsReadable(true)
 expect(f.owner.readFinalizationGeneration({ slot: f.slot })?.sourceStatus).toBe('current')
 f.owner.commitFinalizationGeneration(f.commitRequest)
 f.setModelSettingsReadable(false)
 expect(f.owner.readFinalizationGeneration({ slot: f.slot })?.effect).toMatchObject({ success: true, stepKey: 'chapter_notes' })
})

it('#1371 过期待审角色建议拒绝 cancel/readPendingFinalized，不堵死同槽位重试', async () => {
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: JSON.stringify({ updates: [{ name: '周明', currentState: { location: '北塔' }, evidence: { text: prose } }] }) })
  return { finishReason: 'stop', usage: null }
 })
 const slot = { source: f.prepared.context.source, stepKey: 'character_cards' as const }
 const opened = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' })
 const firstExecuted = await f.owner.executeFinalizationGeneration({ handle: opened.view.handle })
 const first = f.owner.commitFinalizationGeneration({ handle: opened.view.handle, artifact: f.artifactOf(firstExecuted) })
 if (first.stepKey !== 'character_cards' || !first.proposalBatchId) throw new Error('expected staged proposal')
 const staleBatch = f.owner.characterProposals.read(first.proposalBatchId)

 invalidateContinuityProjectionFrom(f.db, 1)
 expect(() => f.owner.characterProposals.readPendingFinalized(staleBatch.proposalBatchId)).toThrow('CHARACTER_PROPOSAL_SOURCE_CHANGED')
 expect(() => f.owner.characterProposals.cancel({
  proposalBatchId: staleBatch.proposalBatchId,
  expectedRevision: staleBatch.revision,
 })).toThrow('CHARACTER_PROPOSAL_SOURCE_CHANGED')
 expect(f.owner.characterProposals.read(staleBatch.proposalBatchId).status).toBe('pending-approval')

 const retry = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' })
 expect(retry.view.handle.runId).not.toBe(opened.view.handle.runId)
 const executed = await f.owner.executeFinalizationGeneration({ handle: retry.view.handle })
 const second = f.owner.commitFinalizationGeneration({ handle: retry.view.handle, artifact: f.artifactOf(executed) })
 if (second.stepKey !== 'character_cards' || !second.proposalBatchId) throw new Error('expected fresh staged proposal')
 expect(second.proposalBatchId).not.toBe(staleBatch.proposalBatchId)
})

it('#1371 旧摘要行不让当前代 character_cards 效果误判失效或在刷新摘要后翻回', async () => {
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: JSON.stringify({ updates: [{ name: '周明', currentState: { location: '北塔' }, evidence: { text: prose } }] }) })
  return { finishReason: 'stop', usage: null }
 })
 SummaryRepository.saveFinalizedContinuity({
  draftId: 1,
  chapterNumber: 1,
  chapterNotes: '旧代摘要',
  facts: [],
  projectionGeneration: 0,
  source: f.prepared.context.source,
 }, f.db)
 invalidateContinuityProjectionFrom(f.db, 1)

 const slot = { source: f.prepared.context.source, stepKey: 'character_cards' as const }
 const opened = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' })
 const executed = await f.owner.executeFinalizationGeneration({ handle: opened.view.handle })
 const committed = f.owner.commitFinalizationGeneration({ handle: opened.view.handle, artifact: f.artifactOf(executed) })
 if (committed.stepKey !== 'character_cards' || !committed.proposalBatchId) throw new Error('expected staged proposal')

 expect(f.owner.readFinalizationGeneration({ slot })?.effect).toMatchObject({ stepKey: 'character_cards', proposalBatchId: committed.proposalBatchId })
 const replayBeforeRefresh = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' })
 expect(replayBeforeRefresh.view.handle.runId).toBe(opened.view.handle.runId)
 expect(replayBeforeRefresh.effect).toMatchObject({ stepKey: 'character_cards', proposalBatchId: committed.proposalBatchId })

 const generation = f.db.prepare("SELECT generation FROM continuity_projection_meta WHERE id='main'").pluck().get() as number
 SummaryRepository.saveFinalizedContinuity({
  draftId: 1,
  chapterNumber: 1,
  chapterNotes: '刷新后的摘要',
  facts: [],
  projectionGeneration: generation,
  source: f.prepared.context.source,
 }, f.db)
 const replayAfterRefresh = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' })
 expect(replayAfterRefresh.view.handle.runId).toBe(opened.view.handle.runId)
 expect(replayAfterRefresh.effect).toMatchObject({ stepKey: 'character_cards', proposalBatchId: committed.proposalBatchId })
 expect(f.owner.characterProposals.readPendingFinalized(committed.proposalBatchId).proposalBatchId).toBe(committed.proposalBatchId)
})

it('#1371 当前代角色建议在旧摘要行尚未刷新时仍可取消，而旧代建议仍拒绝取消', async () => {
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: JSON.stringify({ updates: [{ name: '周明', currentState: { location: '北塔' }, evidence: { text: prose } }] }) })
  return { finishReason: 'stop', usage: null }
 })
 SummaryRepository.saveFinalizedContinuity({
  draftId: 1,
  chapterNumber: 1,
  chapterNotes: '旧代摘要',
  facts: [],
  projectionGeneration: 0,
  source: f.prepared.context.source,
 }, f.db)
 const slot = { source: f.prepared.context.source, stepKey: 'character_cards' as const }
 const oldRun = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' })
 const oldExec = await f.owner.executeFinalizationGeneration({ handle: oldRun.view.handle })
 const oldCommit = f.owner.commitFinalizationGeneration({ handle: oldRun.view.handle, artifact: f.artifactOf(oldExec) })
 if (oldCommit.stepKey !== 'character_cards' || !oldCommit.proposalBatchId) throw new Error('expected old staged proposal')
 const oldBatch = f.owner.characterProposals.read(oldCommit.proposalBatchId)

 invalidateContinuityProjectionFrom(f.db, 1)
 expect(() => f.owner.characterProposals.cancel({
  proposalBatchId: oldBatch.proposalBatchId,
  expectedRevision: oldBatch.revision,
 })).toThrow('CHARACTER_PROPOSAL_SOURCE_CHANGED')

 const currentRun = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' })
 const currentExec = await f.owner.executeFinalizationGeneration({ handle: currentRun.view.handle })
 const currentCommit = f.owner.commitFinalizationGeneration({ handle: currentRun.view.handle, artifact: f.artifactOf(currentExec) })
 if (currentCommit.stepKey !== 'character_cards' || !currentCommit.proposalBatchId) throw new Error('expected current staged proposal')
 const currentBatch = f.owner.characterProposals.read(currentCommit.proposalBatchId)

 const cancelled = f.owner.characterProposals.cancel({
  proposalBatchId: currentBatch.proposalBatchId,
  expectedRevision: currentBatch.revision,
 })
 expect(cancelled.status).toBe('cancelled')
})

it('#1463 普通章 A(封存) -> B(封存过期) -> C(未封存失败刷新)：读回无生效与待处理刷新、不可单刷且 refreshMode 报槽位冲突', async () => {
 let mode: 'notes' | 'cards-base' | 'cards-proposal' | 'cards-fail' = 'notes'
 const f = fixture(async (_req, opts) => {
  if (mode === 'cards-fail') throw new Error('GENERATION_PROVIDER_FAILED')
  if (mode === 'notes') {
   opts.onVisible({ kind: 'delta', text: '林岚走进北塔。' })
  } else if (mode === 'cards-base') {
   opts.onVisible({ kind: 'delta', text: f.response() })
  } else {
   opts.onVisible({ kind: 'delta', text: JSON.stringify({ updates: [{ name: '周明', currentState: { location: '北塔' }, evidence: { text: prose } }] }) })
  }
  return { finishReason: 'stop', usage: null }
 })
 const notesSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }

 mode = 'notes'
 const notesBase = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 const notesExec = await f.owner.executeFinalizationGeneration({ handle: notesBase.view.handle })
 f.owner.commitFinalizationGeneration({ handle: notesBase.view.handle, artifact: f.artifactOf(notesExec) })

 mode = 'cards-base'
 const runA = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 const execA = await f.owner.executeFinalizationGeneration({ handle: runA.view.handle })
 f.owner.commitFinalizationGeneration({ handle: runA.view.handle, artifact: f.artifactOf(execA) })

 mode = 'cards-proposal'
 const runB = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 const execB = await f.owner.executeFinalizationGeneration({ handle: runB.view.handle })
 f.owner.commitFinalizationGeneration({ handle: runB.view.handle, artifact: f.artifactOf(execB) })

 mode = 'cards-fail'
 const runC = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 await f.owner.executeFinalizationGeneration({ handle: runC.view.handle })

 invalidateContinuityProjectionFrom(f.db, 1)

 mode = 'notes'
 const repairedNotes = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 const repairedNotesExec = await f.owner.executeFinalizationGeneration({ handle: repairedNotes.view.handle })
 f.owner.commitFinalizationGeneration({ handle: repairedNotes.view.handle, artifact: f.artifactOf(repairedNotesExec) })

 const recovery = f.owner.readFinalizationGeneration({ slot: cardsSlot })
 expect(recovery).not.toBeNull()
 expect(recovery?.effect).toBeUndefined()
 expect(recovery?.latestRefresh).toBeUndefined()
 expect(canRegenerateFinalizationStep(recovery, true)).toBe(false)
 expect(() => f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true }))
  .toThrow('GENERATION_FINALIZATION_SLOT_CONFLICT')
})

it('#1463 无账本历史章 B(封存过期) -> C(未封存失败刷新)：修复要点后仍无生效与待处理刷新、不可单刷且 refreshMode 报槽位冲突', async () => {
 let mode: 'notes' | 'cards-proposal' | 'cards-fail' = 'cards-proposal'
 const f = fixture(async (_req, opts) => {
  if (mode === 'cards-fail') throw new Error('GENERATION_PROVIDER_FAILED')
  if (mode === 'notes') {
   opts.onVisible({ kind: 'delta', text: '林岚走进北塔。' })
  } else {
   opts.onVisible({ kind: 'delta', text: JSON.stringify({ updates: [{ name: '周明', currentState: { location: '北塔' }, evidence: { text: prose } }] }) })
  }
  return { finishReason: 'stop', usage: null }
 })
 const source = f.prepared.context.source
 SummaryRepository.saveFinalizedContinuity({
  draftId: source.draftId,
  chapterNumber: 1,
  chapterNotes: '旧章要点：林岚走进北塔。',
  facts: [],
  projectionGeneration: 0,
  source,
 }, f.db)
 const ppRunId = PostProcessRepository.createRun({
  triggerSourceType: 'chapter_finalize',
  triggerSourceId: '1',
  sourceLabel: '第1章',
  finalizedSource: source,
  steps: [
   { key: 'kb_import', label: '导入知识库', critical: true },
   { key: 'chapter_notes', label: '章节剧情要点', critical: true },
   { key: 'character_cards', label: '角色状态更新', critical: false },
  ],
 })
 for (const key of ['kb_import', 'chapter_notes', 'character_cards'] as const) {
  PostProcessRepository.markStepOk(ppRunId, key)
 }
 const notesSlot: FinalizationGenerationSlot = { source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source, stepKey: 'character_cards' }

 mode = 'cards-proposal'
 const runB = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 const execB = await f.owner.executeFinalizationGeneration({ handle: runB.view.handle })
 f.owner.commitFinalizationGeneration({ handle: runB.view.handle, artifact: f.artifactOf(execB) })

 mode = 'cards-fail'
 const runC = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 await f.owner.executeFinalizationGeneration({ handle: runC.view.handle })

 invalidateContinuityProjectionFrom(f.db, 1)

 const recoveryBeforeRepair = f.owner.readFinalizationGeneration({ slot: cardsSlot })
 expect(recoveryBeforeRepair).not.toBeNull()
 expect(recoveryBeforeRepair?.effect).toBeUndefined()
 expect(recoveryBeforeRepair?.latestRefresh).toBeUndefined()
 expect(canRegenerateFinalizationStep(recoveryBeforeRepair, true)).toBe(false)

 mode = 'notes'
 const repairedNotes = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 const repairedNotesExec = await f.owner.executeFinalizationGeneration({ handle: repairedNotes.view.handle })
 f.owner.commitFinalizationGeneration({ handle: repairedNotes.view.handle, artifact: f.artifactOf(repairedNotesExec) })

 const recoveryAfterRepair = f.owner.readFinalizationGeneration({ slot: cardsSlot })
 expect(recoveryAfterRepair).not.toBeNull()
 expect(recoveryAfterRepair?.effect).toBeUndefined()
 expect(recoveryAfterRepair?.latestRefresh).toBeUndefined()
 expect(canRegenerateFinalizationStep(recoveryAfterRepair, true)).toBe(false)
 expect(() => f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true }))
  .toThrow('GENERATION_FINALIZATION_SLOT_CONFLICT')

 const normalRepair = f.owner.beginFinalizationGeneration({
  slot: cardsSlot,
  modelId: 'synthetic',
  retryRunId: runC.view.handle.runId,
 })
 expect(normalRepair.context.refreshMode).toBeUndefined()
 expect(normalRepair.view.handle.runId).not.toBe(runC.view.handle.runId)
})

it.each(['chapter_notes', 'character_cards'] as const)(
 '#1463 planBegin 跨模型直接复用已完成待提交刷新候选（含原刷新模型已删除），零次重发提交：%s',
 async stepKey => {
  let stage: 'notes' | 'cards' = 'notes'
  const f = fixture(async (_req, opts) => {
   opts.onVisible({ kind: 'delta', text: stage === 'notes' ? '林岚走进北塔。' : f.response() })
   return { finishReason: 'stop', usage: null }
  })
  const notesSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
  const cardsSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }

  const baseNotes = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
  const baseNotesExec = await f.owner.executeFinalizationGeneration({ handle: baseNotes.view.handle })
  f.owner.commitFinalizationGeneration({ handle: baseNotes.view.handle, artifact: f.artifactOf(baseNotesExec) })

  stage = 'cards'
  const baseCards = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
  const baseCardsExec = await f.owner.executeFinalizationGeneration({ handle: baseCards.view.handle })
  f.owner.commitFinalizationGeneration({ handle: baseCards.view.handle, artifact: f.artifactOf(baseCardsExec) })

  stage = stepKey === 'chapter_notes' ? 'notes' : 'cards'
  const targetSlot = stepKey === 'chapter_notes' ? notesSlot : cardsSlot
  const refreshBegin = f.owner.beginFinalizationGeneration({ slot: targetSlot, modelId: 'synthetic', refreshMode: true })
  const refreshExec = await f.owner.executeFinalizationGeneration({ handle: refreshBegin.view.handle })

  f.removeModel('synthetic')
  const readPending = f.owner.readFinalizationGeneration({ slot: targetSlot })
  expect(readPending?.latestRefresh).toMatchObject({
   state: 'failed',
   failureCode: null,
   modelId: 'synthetic',
   attemptCount: 1,
  })
  expect(isReusableCompletedRefresh(readPending?.latestRefresh)).toBe(true)
  expect(refreshRetryRunId(readPending)).toBeUndefined()

  const callsBeforeReuse = f.dispatch.mock.calls.length
  const reused = f.owner.beginFinalizationGeneration({ slot: targetSlot, modelId: 'synthetic-b', refreshMode: true })
  expect(reused.view.handle.runId).toBe(refreshBegin.view.handle.runId)
  expect(reused.sourceStatus).toBe('current')
  expect(reused.modelId).toBe('synthetic')

  const artifact = stepKey === 'character_cards'
   ? f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: reused.view.handle }))
   : f.artifactOf(refreshExec)
  const committed = f.owner.commitFinalizationGeneration({ handle: reused.view.handle, artifact })
  expect(committed).toMatchObject({ success: true, stepKey })
  expect(f.dispatch.mock.calls.length).toBe(callsBeforeReuse)
 },
)

it('#1463 崩溃中断的刷新尝试（attemptCount=1、无 finishReason）报 POST_PROCESS_INTERRUPTED，删除旧模型后用新默认模型重试成功', async () => {
 let hang = false
 const f = fixture(async (_req, opts) => {
  if (hang) return new Promise<never>(() => {})
  opts.onVisible({ kind: 'delta', text: '林岚走进北塔。' })
  return { finishReason: 'stop', usage: null }
 })
 const notesSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }

 const base = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 const baseExec = await f.owner.executeFinalizationGeneration({ handle: base.view.handle })
 f.owner.commitFinalizationGeneration({ handle: base.view.handle, artifact: f.artifactOf(baseExec) })

 hang = true
 const crashed = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic', refreshMode: true })
 void f.owner.executeFinalizationGeneration({ handle: crashed.view.handle }).catch(() => undefined)
 await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(2))

 hang = false
 const next = f.reopen()
 f.removeModel('synthetic')

 const readAfterCrash = next.readFinalizationGeneration({ slot: notesSlot })
 expect(readAfterCrash?.latestRefresh).toMatchObject({
  state: 'failed',
  failureCode: 'POST_PROCESS_INTERRUPTED',
  attemptCount: 1,
  latestAttempt: { inFlight: false, finishReason: null, failureCode: null },
 })
 expect(isReusableCompletedRefresh(readAfterCrash?.latestRefresh)).toBe(false)
 const derivedRetryId = refreshRetryRunId(readAfterCrash)
 expect(derivedRetryId).toBe(crashed.view.handle.runId)

 const retried = next.beginFinalizationGeneration({
  slot: notesSlot,
  modelId: 'synthetic-b',
  retryRunId: derivedRetryId,
  refreshMode: true,
 })
 expect(retried.view.handle.runId).not.toBe(crashed.view.handle.runId)
 expect(retried.modelId).toBe('synthetic-b')
 const retriedExec = await next.executeFinalizationGeneration({ handle: retried.view.handle })
 expect(next.commitFinalizationGeneration({ handle: retried.view.handle, artifact: f.artifactOf(retriedExec) }))
  .toMatchObject({ success: true, stepKey: 'chapter_notes', chapterNotes: '林岚走进北塔。' })
})

it('#1463 崩溃中断的刷新尝试省略 retryRunId 调用 begin 也不误复用，直接以新模型开新运行', async () => {
 let hang = false
 const f = fixture(async (_req, opts) => {
  if (hang) return new Promise<never>(() => {})
  opts.onVisible({ kind: 'delta', text: '林岚走进北塔。' })
  return { finishReason: 'stop', usage: null }
 })
 const notesSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }

 const base = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 const baseExec = await f.owner.executeFinalizationGeneration({ handle: base.view.handle })
 f.owner.commitFinalizationGeneration({ handle: base.view.handle, artifact: f.artifactOf(baseExec) })

 hang = true
 const crashed = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic', refreshMode: true })
 void f.owner.executeFinalizationGeneration({ handle: crashed.view.handle }).catch(() => undefined)
 await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledTimes(2))

 hang = false
 const next = f.reopen()
 f.removeModel('synthetic')

 const fresh = next.beginFinalizationGeneration({
  slot: notesSlot,
  modelId: 'synthetic-b',
  refreshMode: true,
 })
 expect(fresh.view.handle.runId).not.toBe(crashed.view.handle.runId)
 expect(fresh.modelId).toBe('synthetic-b')
})

it('#1463 finishReason 为 stop 但最新候选被丢弃不可用时，refreshAttempt 报 FINALIZATION_GENERATION_RESULT_UNUSABLE 且 begin 另开新运行', async () => {
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: '林岚走进北塔。' })
  return { finishReason: 'stop', usage: null }
 })
 const notesSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }

 const base = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 const baseExec = await f.owner.executeFinalizationGeneration({ handle: base.view.handle })
 f.owner.commitFinalizationGeneration({ handle: base.view.handle, artifact: f.artifactOf(baseExec) })

 const refresh = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic', refreshMode: true })
 const refreshExec = await f.owner.executeFinalizationGeneration({ handle: refresh.view.handle })
 f.owner.discardCandidate(refresh.view.handle, f.artifactOf(refreshExec).artifactId)

 const readDiscarded = f.owner.readFinalizationGeneration({ slot: notesSlot })
 expect(readDiscarded?.latestRefresh).toMatchObject({
  state: 'failed',
  failureCode: 'FINALIZATION_GENERATION_RESULT_UNUSABLE',
  attemptCount: 1,
  latestAttempt: { inFlight: false, finishReason: 'stop', failureCode: null },
 })
 expect(isReusableCompletedRefresh(readDiscarded?.latestRefresh)).toBe(false)
 expect(refreshRetryRunId(readDiscarded)).toBe(refresh.view.handle.runId)

 const fresh = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic-b', refreshMode: true })
 expect(fresh.view.handle.runId).not.toBe(refresh.view.handle.runId)
 expect(fresh.modelId).toBe('synthetic-b')
})

it('#1463 character_cards 已完成待提交刷新出现角色字段冲突时，省略 retryRunId 直接调用 begin 也不复用冲突候选，按请求模型另开新运行', async () => {
 let stage: 'notes' | 'cards' = 'notes'
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: stage === 'notes' ? '林岚走进北塔。' : f.response() })
  return { finishReason: 'stop', usage: null }
 })
 const notesSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }

 const baseNotes = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 const baseNotesExec = await f.owner.executeFinalizationGeneration({ handle: baseNotes.view.handle })
 f.owner.commitFinalizationGeneration({ handle: baseNotes.view.handle, artifact: f.artifactOf(baseNotesExec) })

 stage = 'cards'
 const baseCards = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 const baseCardsExec = await f.owner.executeFinalizationGeneration({ handle: baseCards.view.handle })
 f.owner.commitFinalizationGeneration({ handle: baseCards.view.handle, artifact: f.artifactOf(baseCardsExec) })

 const refresh = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic', refreshMode: true })
 await f.owner.executeFinalizationGeneration({ handle: refresh.view.handle })

 f.db.prepare('UPDATE characters SET cs_location=? WHERE character_id=?').run('作者运行中修改', f.characterId)

 const readConflicted = f.owner.readFinalizationGeneration({ slot: cardsSlot })
 expect(readConflicted?.latestRefresh).toMatchObject({
  state: 'failed',
  failureCode: 'FINALIZED_CHARACTER_FIELD_CONFLICT',
  sourceStatus: 'current',
  attemptCount: 1,
 })
 expect(isReusableCompletedRefresh(readConflicted?.latestRefresh)).toBe(false)
 expect(refreshRetryRunId(readConflicted)).toBe(refresh.view.handle.runId)

 const fresh = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 expect(fresh.view.handle.runId).not.toBe(refresh.view.handle.runId)
 expect(fresh.modelId).toBe('synthetic-b')
 expect(fresh.context.refreshMode).toBe(true)

 const freshExec = await f.owner.executeFinalizationGeneration({ handle: fresh.view.handle })
 expect(f.owner.commitFinalizationGeneration({ handle: fresh.view.handle, artifact: f.artifactOf(freshExec) }))
  .toMatchObject({ success: true, stepKey: 'character_cards', applied: 1 })
})

it('#1642 部分提交默认严格拒写，allowPartialCommit:true 落库合法角色并原子记待修，随后 refreshMode 完整补修自动清除待修', async () => {
 const content = '林岚走进北塔。沈砚站在石阶下。陌生旅人推门而入。'
 const partialPayload = JSON.stringify({
  updates: [
   { characterId: 'character-lan', currentState: { location: '北塔', recentEvents: '走进北塔' }, evidence: { text: '林岚走进北塔。' } },
   { characterId: 'character-shen', currentState: { location: '石阶下' } },
   { name: '陌生旅人', currentState: { location: '塔门' }, evidence: { text: '陌生旅人推门而入。' } },
  ],
 })
 const fullPayload = JSON.stringify({
  updates: [
   { characterId: 'character-lan', currentState: { location: '北塔', recentEvents: '走进北塔' }, evidence: { text: '林岚走进北塔。' } },
   { characterId: 'character-shen', currentState: { location: '石阶下', recentEvents: '在石阶下守望' }, evidence: { text: '沈砚站在石阶下。' } },
  ],
 })
 let mode: 'notes' | 'partial' | 'full' = 'notes'
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: mode === 'notes' ? '林岚走进北塔。沈砚站在石阶下。' : mode === 'partial' ? partialPayload : fullPayload })
  return { finishReason: 'stop', usage: null }
 }, { content, secondCharacter: true })
 const notesSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }

 const notesBegin = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 const notesExec = await f.owner.executeFinalizationGeneration({ handle: notesBegin.view.handle })
 f.owner.commitFinalizationGeneration({ handle: notesBegin.view.handle, artifact: f.artifactOf(notesExec) })

 mode = 'partial'
 const cardsBegin = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 const cardsExec = await f.owner.executeFinalizationGeneration({ handle: cardsBegin.view.handle })
 const partialArtifact = f.artifactOf(cardsExec)

 expect(() => f.owner.commitFinalizationGeneration({ handle: cardsBegin.view.handle, artifact: partialArtifact }))
  .toThrow('FINALIZED_CHARACTER_EVIDENCE_MISSING')
 expect(listOpenFinalizedCharacterRepairs(f.db)).toEqual([])
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-lan')).toBe('')

 const runs = new GenerationRunRepository(() => f.db)
 const characters = new CharacterProposalService(f.db, 'project', (source, forWrite) =>
  proveCharacterProposal(f.db, runs, 'project', source, forWrite, () => {}),
 )
 const finalizations = new FinalizationGeneration(f.db, runs, 'project', characters)
 const partialReceipt = finalizations.commit(cardsBegin.view.handle, partialArtifact, characters, () => {}, { allowPartialCommit: true })
 expect(partialReceipt.stepKey).toBe('character_cards')
 if (partialReceipt.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
 expect(partialReceipt.applied).toBe(2)
 expect(partialReceipt.proposalBatchId).toBeTruthy()
 expect(partialReceipt.partialRepair).toMatchObject({
  recordId: `fcr:${cardsSlot.source.finalizationId}`,
  failedCount: 1,
  failedItems: [{ characterId: 'character-shen', characterName: '沈砚', code: 'FINALIZED_CHARACTER_EVIDENCE_MISSING', field: 'evidence' }],
 })
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-lan')).toBe('北塔')
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-shen')).toBe('')
 expect(hasOpenFinalizedCharacterRepair(f.db, cardsSlot.source.finalizationId)).toBe(true)
 expect(listOpenFinalizedCharacterRepairs(f.db)).toEqual([
  expect.objectContaining({
   finalizationId: cardsSlot.source.finalizationId,
   kind: 'partial',
   status: 'open',
   appliedCharacterNames: ['林岚'],
  }),
 ])

 const reopened = f.reopen()
 const reread = reopened.readFinalizationGeneration({ slot: cardsSlot })
 expect(reread?.effect).toEqual(partialReceipt)
 expect(reopened.characterProposals.read(partialReceipt.proposalBatchId!).items).toHaveLength(1)

 mode = 'full'
 const repairedBegin = reopened.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 expect(repairedBegin.modelId).toBe('synthetic-b')
 expect(repairedBegin.view.handle.rootActionId).not.toBe(cardsBegin.view.handle.rootActionId)
 const repairedExec = await reopened.executeFinalizationGeneration({ handle: repairedBegin.view.handle })
 const repairedReceipt = reopened.commitFinalizationGeneration({ handle: repairedBegin.view.handle, artifact: f.artifactOf(repairedExec) })
 expect(repairedReceipt).toMatchObject({ success: true, stepKey: 'character_cards' })
 if (repairedReceipt.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
 expect(repairedReceipt.partialRepair).toBeUndefined()
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-shen')).toBe('石阶下')
 expect(hasOpenFinalizedCharacterRepair(f.db, cardsSlot.source.finalizationId)).toBe(false)
 expect(listOpenFinalizedCharacterRepairs(f.db)).toEqual([])
})

it('#1642 未封存整章失败与熔断跳过章节经 refreshMode:true 乱序补修不覆盖后章状态并自动清除待修', async () => {
 const ch1Content = '林岚走进北塔。沈砚留在石阶下。'
 const ch2Content = '林岚抵达南门，收起信件。'
 let replyText = ''
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: replyText })
  return { finishReason: 'stop', usage: null }
 }, { content: ch1Content, secondCharacter: true })

 const finalizeCh2 = () => {
  f.db.exec("INSERT INTO blueprints(chapter_number,title) VALUES(2,'南门'); INSERT INTO contents(id,body) VALUES(2,'二稿'); INSERT INTO drafts_all(id,chapter_number,version,status,content_id,word_count) VALUES(2,2,1,'draft',2,10)")
  FinalizationRepository.commit({
   finalizationId: 'finalized-2', draftId: 2, chapterNumber: 2, chapterTitle: '南门',
   content: ch2Content, contentHash: textHash(ch2Content), contentRevision: 1, targetFileName: '第二章.txt',
  })
  return f.owner.readFinalizedCharacterContext(2).context.source
 }

 const ch1Source = f.prepared.context.source
 const ch1NotesSlot: FinalizationGenerationSlot = { source: ch1Source, stepKey: 'chapter_notes' }
 const ch1CardsSlot: FinalizationGenerationSlot = { source: ch1Source, stepKey: 'character_cards' }
 replyText = '林岚走进北塔。沈砚留在石阶下。'
 const ch1Notes = f.owner.beginFinalizationGeneration({ slot: ch1NotesSlot, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: ch1Notes.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: ch1Notes.view.handle })) })

 replyText = '坏JSON{{{'
 const ch1Failed = f.owner.beginFinalizationGeneration({ slot: ch1CardsSlot, modelId: 'synthetic' })
 await f.owner.executeFinalizationGeneration({ handle: ch1Failed.view.handle })
 upsertFinalizedCharacterRepair(f.db, {
  finalizationId: ch1Source.finalizationId,
  draftId: ch1Source.draftId,
  chapterNumber: 1,
  chapterTitle: '北塔',
  kind: 'chapter-failed',
  failureCode: 'FINALIZED_CHARACTER_UPDATES_INVALID',
  summary: '返回格式不完整',
  failedItems: [{ characterName: '全章角色提取', code: 'FINALIZED_CHARACTER_UPDATES_INVALID', reason: '返回格式不完整' }],
 })

 const ch2Source = finalizeCh2()
 replyText = '林岚抵达南门。'
 const ch2Notes = f.owner.beginFinalizationGeneration({ slot: { source: ch2Source, stepKey: 'chapter_notes' }, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: ch2Notes.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: ch2Notes.view.handle })) })
 replyText = JSON.stringify({
  updates: [{ characterId: 'character-lan', currentState: { location: '南门', recentEvents: '第2章抵达南门' }, evidence: { text: ch2Content } }],
 })
 const ch2Cards = f.owner.beginFinalizationGeneration({ slot: { source: ch2Source, stepKey: 'character_cards' }, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: ch2Cards.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: ch2Cards.view.handle })) })

 replyText = JSON.stringify({
  updates: [
   { characterId: 'character-lan', currentState: { location: '北塔', recentEvents: '第1章进北塔' }, evidence: { text: '林岚走进北塔。' } },
   { characterId: 'character-shen', currentState: { location: '石阶下', recentEvents: '第1章守石阶' }, evidence: { text: '沈砚留在石阶下。' } },
  ],
 })
 const ch1Repair = f.owner.beginFinalizationGeneration({ slot: ch1CardsSlot, modelId: 'synthetic-b', refreshMode: true })
 expect(ch1Repair.context.refreshMode).toBe(true)
 expect(ch1Repair.modelId).toBe('synthetic-b')
 expect(ch1Repair.view.handle.rootActionId).not.toBe(ch1Failed.view.handle.rootActionId)
 const ch1RepairExec = await f.owner.executeFinalizationGeneration({ handle: ch1Repair.view.handle })
 f.owner.commitFinalizationGeneration({ handle: ch1Repair.view.handle, artifact: f.artifactOf(ch1RepairExec) })

 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-lan')).toBe('南门')
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-shen')).toBe('石阶下')
 expect(hasOpenFinalizedCharacterRepair(f.db, ch1Source.finalizationId)).toBe(false)

 const fCircuit = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: replyText })
  return { finishReason: 'stop', usage: null }
 }, { content: ch1Content, secondCharacter: true })
 const cbSource = fCircuit.prepared.context.source
 replyText = '林岚走进北塔。'
 const cbNotes = fCircuit.owner.beginFinalizationGeneration({ slot: { source: cbSource, stepKey: 'chapter_notes' }, modelId: 'synthetic' })
 fCircuit.owner.commitFinalizationGeneration({ handle: cbNotes.view.handle, artifact: fCircuit.artifactOf(await fCircuit.owner.executeFinalizationGeneration({ handle: cbNotes.view.handle })) })
 upsertFinalizedCharacterRepair(fCircuit.db, {
  finalizationId: cbSource.finalizationId,
  draftId: cbSource.draftId,
  chapterNumber: 1,
  chapterTitle: '北塔',
  kind: 'circuit-broken',
  failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
  summary: '已自动暂停后续章节角色提取',
  failedItems: [],
 })
 const cbCardsSlot: FinalizationGenerationSlot = { source: cbSource, stepKey: 'character_cards' }
 replyText = '坏JSON{{{'
 const cbRefresh1 = fCircuit.owner.beginFinalizationGeneration({ slot: cbCardsSlot, modelId: 'synthetic-b', refreshMode: true })
 expect(cbRefresh1.modelId).toBe('synthetic-b')
 expect(cbRefresh1.view.handle.rootActionId).not.toBe(cbNotes.view.handle.rootActionId)
 await fCircuit.owner.executeFinalizationGeneration({ handle: cbRefresh1.view.handle })

 replyText = JSON.stringify({
  updates: [{ characterId: 'character-shen', currentState: { location: '石阶下', recentEvents: '补修成功' }, evidence: { text: '沈砚留在石阶下。' } }],
 })
 const cbRefresh2 = fCircuit.owner.beginFinalizationGeneration({ slot: cbCardsSlot, modelId: 'synthetic-b', refreshMode: true })
 expect(cbRefresh2.view.handle.runId).not.toBe(cbRefresh1.view.handle.runId)
 const cbRefreshExec = await fCircuit.owner.executeFinalizationGeneration({ handle: cbRefresh2.view.handle })
 fCircuit.owner.commitFinalizationGeneration({ handle: cbRefresh2.view.handle, artifact: fCircuit.artifactOf(cbRefreshExec) })
 expect(fCircuit.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-shen')).toBe('石阶下')
 expect(hasOpenFinalizedCharacterRepair(fCircuit.db, cbSource.finalizationId)).toBe(false)
})

it('#1642 失败或熔断后换新模型真正切用模型 B 并独立开新预算根（不撞旧根 ROOT_BUDGET_EXHAUSTED）', async () => {
 let cardsText = '坏JSON{{{'
 const f = fixture(async (request, opts) => {
  const isCards = (request as { task: { purpose: string } }).task.purpose.includes('character')
  opts.onVisible({ kind: 'delta', text: isCards ? cardsText : '林岚走进北塔。' })
  return { finishReason: 'stop', usage: null }
 })
 const notesSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }
 const notesBegin = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: notesBegin.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: notesBegin.view.handle })) })

 const failedCards = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 await f.owner.executeFinalizationGeneration({ handle: failedCards.view.handle })
 f.db.prepare("UPDATE generation_roots SET blocked_code='ROOT_BUDGET_EXHAUSTED' WHERE root_action_id=?")
  .run(failedCards.view.handle.rootActionId)

 expect(() => f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic', retryRunId: failedCards.view.handle.runId }))
  .toThrow('ROOT_BUDGET_EXHAUSTED')

 cardsText = f.response()
 const switched = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b' })
 expect(switched.modelId).toBe('synthetic-b')
 expect(switched.view.handle.runId).not.toBe(failedCards.view.handle.runId)
 expect(switched.view.handle.rootActionId).not.toBe(failedCards.view.handle.rootActionId)
 const switchedExec = await f.owner.executeFinalizationGeneration({ handle: switched.view.handle })
 expect(f.owner.commitFinalizationGeneration({ handle: switched.view.handle, artifact: f.artifactOf(switchedExec) }))
  .toMatchObject({ success: true, applied: 1 })
 expect(dispatchedModels(f).at(-1)).toBe('synthetic-b')

 const fSkipped = fixture(async (request, opts) => {
  const isCards = (request as { task: { purpose: string } }).task.purpose.includes('character')
  opts.onVisible({ kind: 'delta', text: isCards ? fSkipped.response() : '林岚走进北塔。' })
  return { finishReason: 'stop', usage: null }
 })
 const skSource = fSkipped.prepared.context.source
 const skNotes = fSkipped.owner.beginFinalizationGeneration({ slot: { source: skSource, stepKey: 'chapter_notes' }, modelId: 'synthetic' })
 fSkipped.owner.commitFinalizationGeneration({ handle: skNotes.view.handle, artifact: fSkipped.artifactOf(await fSkipped.owner.executeFinalizationGeneration({ handle: skNotes.view.handle })) })
 fSkipped.db.prepare("UPDATE generation_roots SET blocked_code='ROOT_BUDGET_EXHAUSTED' WHERE root_action_id=?")
  .run(skNotes.view.handle.rootActionId)
 upsertFinalizedCharacterRepair(fSkipped.db, {
  finalizationId: skSource.finalizationId,
  draftId: skSource.draftId,
  chapterNumber: 1,
  chapterTitle: '北塔',
  kind: 'circuit-broken',
  failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
  summary: '熔断跳过',
  failedItems: [],
 })
 const skCards = fSkipped.owner.beginFinalizationGeneration({ slot: { source: skSource, stepKey: 'character_cards' }, modelId: 'synthetic-b' })
 expect(skCards.modelId).toBe('synthetic-b')
 expect(skCards.view.handle.rootActionId).not.toBe(skNotes.view.handle.rootActionId)
 const skExec = await fSkipped.owner.executeFinalizationGeneration({ handle: skCards.view.handle })
 expect(fSkipped.owner.commitFinalizationGeneration({ handle: skCards.view.handle, artifact: fSkipped.artifactOf(skExec) }))
  .toMatchObject({ success: true, applied: 1 })
 expect(dispatchedModels(fSkipped).at(-1)).toBe('synthetic-b')
 expect(hasOpenFinalizedCharacterRepair(fSkipped.db, skSource.finalizationId)).toBe(false)
})

it('#1672 部分补修刷新仅替换已接受角色并完整保留被拒角色的既有字段、衍生事件与关系', async () => {
 const ch1Content = '林岚初到青城。'
 const ch2Content = '林岚登上北塔顶层。沈砚守在石阶下。林岚与沈砚结盟。'
 let replyText = ''
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: replyText })
  return { finishReason: 'stop', usage: null }
 }, { content: ch1Content, secondCharacter: true })

 f.db.exec("INSERT INTO blueprints(chapter_number,title) VALUES(2,'北塔结盟'); INSERT INTO contents(id,body) VALUES(2,'二稿'); INSERT INTO drafts_all(id,chapter_number,version,status,content_id,word_count) VALUES(2,2,1,'draft',2,25)")
 FinalizationRepository.commit({
  finalizationId: 'finalized-2', draftId: 2, chapterNumber: 2, chapterTitle: '北塔结盟',
  content: ch2Content, contentHash: textHash(ch2Content), contentRevision: 1, targetFileName: '第二章.txt',
 })
 const ch2Source = f.owner.readFinalizedCharacterContext(2).context.source
 const ch2NotesSlot: FinalizationGenerationSlot = { source: ch2Source, stepKey: 'chapter_notes' }
 const ch2CardsSlot: FinalizationGenerationSlot = { source: ch2Source, stepKey: 'character_cards' }

 replyText = '林岚登上北塔顶层，沈砚守在石阶下。'
 const notesRun = f.owner.beginFinalizationGeneration({ slot: ch2NotesSlot, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: notesRun.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: notesRun.view.handle })) })

 replyText = JSON.stringify({
  updates: [
   { characterId: 'character-lan', currentState: { location: '北塔底层', recentEvents: '抵达北塔' }, evidence: { text: '林岚登上北塔顶层。' } },
   { characterId: 'character-shen', currentState: { location: '石阶下', recentEvents: '在石阶下守望' }, evidence: { text: '沈砚守在石阶下。' } },
  ],
  relations: [
   { source: 'character-lan', target: 'character-shen', relation: '结盟', evidence: { text: '林岚与沈砚结盟。' } },
  ],
 })
 const baseCards = f.owner.beginFinalizationGeneration({ slot: ch2CardsSlot, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: baseCards.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: baseCards.view.handle })) })
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-lan')).toBe('北塔底层')
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-shen')).toBe('石阶下')

 replyText = JSON.stringify({
  updates: [
   { characterId: 'character-lan', currentState: { location: '北塔顶层', recentEvents: '登上北塔顶层' }, evidence: { text: '林岚登上北塔顶层。' } },
   { characterId: 'character-shen', currentState: { location: '偏殿' } },
  ],
  relations: [
   { source: 'character-lan', target: 'character-shen', relation: '反目', evidence: { text: '林岚与沈砚结盟。' } },
  ],
 })
 const refreshRun = f.owner.beginFinalizationGeneration({ slot: ch2CardsSlot, modelId: 'synthetic-b', refreshMode: true })
 const refreshExec = await f.owner.executeFinalizationGeneration({ handle: refreshRun.view.handle })
 const runs = new GenerationRunRepository(() => f.db)
 const characters = new CharacterProposalService(f.db, 'project', (source, forWrite) =>
  proveCharacterProposal(f.db, runs, 'project', source, forWrite, () => {}),
 )
 const finalizations = new FinalizationGeneration(f.db, runs, 'project', characters)
 const partialReceipt = finalizations.commit(refreshRun.view.handle, f.artifactOf(refreshExec), characters, () => {}, { allowPartialCommit: true })

 expect(partialReceipt).toMatchObject({ success: true, stepKey: 'character_cards', applied: 2, appliedCharacterIds: ['character-lan'] })
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-lan')).toBe('北塔顶层')
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-shen')).toBe('石阶下')
 expect(f.db.prepare("SELECT value FROM character_continuity_events WHERE subject_id='character-shen' AND aspect='location' AND json_extract(provenance_json,'$.source.finalizationId')=?")
  .pluck().all(ch2Source.finalizationId)).toEqual(['石阶下'])
 expect(f.db.prepare("SELECT value FROM character_continuity_events WHERE aspect='relation' AND json_extract(provenance_json,'$.source.finalizationId')=?")
  .pluck().all(ch2Source.finalizationId)).toEqual(['结盟'])
 expect(listOpenFinalizedCharacterRepairs(f.db)).toEqual([
  expect.objectContaining({
   finalizationId: ch2Source.finalizationId,
   kind: 'partial',
   appliedCharacterNames: ['林岚'],
   failedItems: [expect.objectContaining({ characterId: 'character-shen', characterName: '沈砚', code: 'FINALIZED_CHARACTER_EVIDENCE_MISSING' })],
  }),
 ])

 replyText = JSON.stringify({
  updates: [
   { characterId: 'character-lan', currentState: { location: '北塔顶层', recentEvents: '登上北塔顶层' }, evidence: { text: '林岚登上北塔顶层。' } },
  ],
  relations: [],
 })
 const cleanRefresh = f.owner.beginFinalizationGeneration({ slot: ch2CardsSlot, modelId: 'synthetic-b', refreshMode: true })
 const cleanExec = await f.owner.executeFinalizationGeneration({ handle: cleanRefresh.view.handle })
 f.owner.commitFinalizationGeneration({ handle: cleanRefresh.view.handle, artifact: f.artifactOf(cleanExec) })
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-shen')).toBe('')
 expect(f.db.prepare("SELECT value FROM character_continuity_events WHERE aspect='relation' AND json_extract(provenance_json,'$.source.finalizationId')=?")
  .pluck().all(ch2Source.finalizationId)).toEqual([])
 expect(listOpenFinalizedCharacterRepairs(f.db)).toEqual([])
})

it('#1672 合法角色仅命中保护字段生成 candidate（applied=0）时待修记录不虚报已更新角色', async () => {
 const content = '林岚走进北塔。沈砚站在石阶下。'
 const f = fixture(async (_req, opts) => {
  opts.onVisible({
   kind: 'delta',
   text: JSON.stringify({
    updates: [
     { characterId: 'character-lan', currentState: { location: '北塔' }, evidence: { text: '林岚走进北塔。' } },
     { characterId: 'character-shen', currentState: { location: '石阶下' } },
    ],
   }),
  })
  return { finishReason: 'stop', usage: null }
 }, {
  content,
  secondCharacter: true,
  seed: db => {
   db.prepare("UPDATE characters SET cs_location='旧城驿站', cs_provenance='{}' WHERE character_id='character-lan'").run()
  },
 })
 const source = f.prepared.context.source
 SummaryRepository.saveFinalizedContinuity({
  draftId: source.draftId,
  chapterNumber: 1,
  chapterNotes: '林岚走进北塔。',
  facts: [],
  projectionGeneration: 0,
  source,
 }, f.db)
 const cardsSlot: FinalizationGenerationSlot = { source, stepKey: 'character_cards' }
 const cardsBegin = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 const cardsExec = await f.owner.executeFinalizationGeneration({ handle: cardsBegin.view.handle })
 const runs = new GenerationRunRepository(() => f.db)
 const characters = new CharacterProposalService(f.db, 'project', (src, forWrite) =>
  proveCharacterProposal(f.db, runs, 'project', src, forWrite, () => {}),
 )
 const finalizations = new FinalizationGeneration(f.db, runs, 'project', characters)
 const receipt = finalizations.commit(cardsBegin.view.handle, f.artifactOf(cardsExec), characters, () => {}, { allowPartialCommit: true })

 expect(receipt).toMatchObject({ success: true, stepKey: 'character_cards', applied: 0 })
 if (receipt.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
 expect(receipt.candidates).toHaveLength(1)
 expect(receipt.appliedCharacterIds).toBeUndefined()
 expect(listOpenFinalizedCharacterRepairs(f.db)).toEqual([
  expect.objectContaining({
   finalizationId: source.finalizationId,
   appliedCharacterNames: [],
   summary: '已保留有效部分，暂无新增字段变更，另有 1 项待补修',
  }),
 ])
})

it('#1672 未封存补修槽位在途/可提交/失败重试以及非生效 sealedEffect 前序换模型均保持一致不顶号', async () => {
 const content = '林岚走进北塔。沈砚留在石阶下。'
 let releaseInFlight!: () => void
 let enteredInFlight!: () => void
 const inFlightPause = new Promise<void>(resolve => { releaseInFlight = resolve })
 const inFlightStarted = new Promise<void>(resolve => { enteredInFlight = resolve })
 let cardsMode: 'hang' | 'fail' | 'ok' = 'hang'
 const f = fixture(async (request, opts) => {
  const isCards = (request as { task: { purpose: string } }).task.purpose.includes('character')
  if (!isCards) {
   opts.onVisible({ kind: 'delta', text: '林岚走进北塔。' })
   return { finishReason: 'stop', usage: null }
  }
  if (cardsMode === 'hang') {
   enteredInFlight()
   await inFlightPause
   opts.onVisible({ kind: 'delta', text: JSON.stringify({ updates: [{ characterId: 'character-lan', currentState: { location: '北塔' }, evidence: { text: '林岚走进北塔。' } }] }) })
   return { finishReason: 'stop', usage: null }
  }
  if (cardsMode === 'fail') {
   opts.onVisible({ kind: 'delta', text: '坏JSON{{{' })
   return { finishReason: 'stop', usage: null }
  }
  opts.onVisible({ kind: 'delta', text: JSON.stringify({ updates: [{ characterId: 'character-lan', currentState: { location: '北塔' }, evidence: { text: '林岚走进北塔。' } }] }) })
  return { finishReason: 'stop', usage: null }
 }, { content, secondCharacter: true })
 const source = f.prepared.context.source
 const notesSlot: FinalizationGenerationSlot = { source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source, stepKey: 'character_cards' }
 const notesRun = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: notesRun.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: notesRun.view.handle })) })
 upsertFinalizedCharacterRepair(f.db, {
  finalizationId: source.finalizationId,
  draftId: source.draftId,
  chapterNumber: 1,
  chapterTitle: '北塔',
  kind: 'circuit-broken',
  failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
  summary: '待补修',
  failedItems: [],
 })

 const pendingRefresh = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 const executing = f.owner.executeFinalizationGeneration({ handle: pendingRefresh.view.handle })
 await inFlightStarted
 const reusedWhileInFlight = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 expect(reusedWhileInFlight.view.handle).toEqual(pendingRefresh.view.handle)
 releaseInFlight()
 await executing

 const reusedWhenCommittable = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 expect(reusedWhenCommittable.view.handle).toEqual(pendingRefresh.view.handle)

 const fFail = fixture(async (request, opts) => {
  const isCards = (request as { task: { purpose: string } }).task.purpose.includes('character')
  opts.onVisible({ kind: 'delta', text: isCards ? (cardsMode === 'fail' ? '坏JSON{{{' : JSON.stringify({ updates: [{ characterId: 'character-lan', currentState: { location: '北塔' }, evidence: { text: '林岚走进北塔。' } }] })) : '林岚走进北塔。' })
  return { finishReason: 'stop', usage: null }
 }, { content, secondCharacter: true })
 const failSource = fFail.prepared.context.source
 const failNotes = fFail.owner.beginFinalizationGeneration({ slot: { source: failSource, stepKey: 'chapter_notes' }, modelId: 'synthetic' })
 fFail.owner.commitFinalizationGeneration({ handle: failNotes.view.handle, artifact: fFail.artifactOf(await fFail.owner.executeFinalizationGeneration({ handle: failNotes.view.handle })) })
 upsertFinalizedCharacterRepair(fFail.db, {
  finalizationId: failSource.finalizationId,
  draftId: failSource.draftId,
  chapterNumber: 1,
  chapterTitle: '北塔',
  kind: 'circuit-broken',
  failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
  summary: '待补修',
  failedItems: [],
 })
 cardsMode = 'fail'
 const failCardsSlot: FinalizationGenerationSlot = { source: failSource, stepKey: 'character_cards' }
 const failedRefresh = fFail.owner.beginFinalizationGeneration({ slot: failCardsSlot, modelId: 'synthetic', refreshMode: true })
 await fFail.owner.executeFinalizationGeneration({ handle: failedRefresh.view.handle })

 expect(() => fFail.owner.beginFinalizationGeneration({ slot: failCardsSlot, modelId: 'synthetic-b', refreshMode: false }))
  .toThrow('GENERATION_FINALIZATION_SLOT_INVALID')
 expect(() => fFail.owner.beginFinalizationGeneration({
  slot: failCardsSlot,
  modelId: 'synthetic-b',
  parentRootActionId: failNotes.view.handle.rootActionId,
 })).toThrow('GENERATION_FINALIZATION_PARENT_INVALID')
 expect(() => fFail.owner.beginFinalizationGeneration({
  slot: failCardsSlot,
  modelId: 'synthetic-b',
  retryRunId: failedRefresh.view.handle.runId,
  parentRootActionId: failNotes.view.handle.rootActionId,
 })).toThrow('GENERATION_FINALIZATION_PARENT_INVALID')
 const retriedAsRefresh = fFail.owner.beginFinalizationGeneration({ slot: failCardsSlot, modelId: 'synthetic-b' })
 expect(retriedAsRefresh.context.refreshMode).toBe(true)
 expect(retriedAsRefresh.modelId).toBe('synthetic-b')
 expect(retriedAsRefresh.view.handle.runId).not.toBe(failedRefresh.view.handle.runId)
 expect(retriedAsRefresh.view.handle.rootActionId).not.toBe(failedRefresh.view.handle.rootActionId)

 const fExpired = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: JSON.stringify({ updates: [{ name: '周明', currentState: { location: '北塔' }, evidence: { text: prose } }] }) })
  return { finishReason: 'stop', usage: null }
 })
 const expiredSlot: FinalizationGenerationSlot = { source: fExpired.prepared.context.source, stepKey: 'character_cards' }
 const sealedRun = fExpired.owner.beginFinalizationGeneration({ slot: expiredSlot, modelId: 'synthetic' })
 const sealedExec = await fExpired.owner.executeFinalizationGeneration({ handle: sealedRun.view.handle })
 fExpired.owner.commitFinalizationGeneration({ handle: sealedRun.view.handle, artifact: fExpired.artifactOf(sealedExec) })
 invalidateContinuityProjectionFrom(fExpired.db, 1)

 const ordinaryAfterExpired = fExpired.owner.beginFinalizationGeneration({ slot: expiredSlot, modelId: 'synthetic-b' })
 expect(ordinaryAfterExpired.modelId).toBe('synthetic')
 expect(ordinaryAfterExpired.view.handle.runId).not.toBe(sealedRun.view.handle.runId)
 expect(ordinaryAfterExpired.view.handle.rootActionId).toBe(sealedRun.view.handle.rootActionId)

 const fExpiredRepair = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: JSON.stringify({ updates: [{ name: '周明', currentState: { location: '北塔' }, evidence: { text: prose } }] }) })
  return { finishReason: 'stop', usage: null }
 })
 const repairExpiredSlot: FinalizationGenerationSlot = { source: fExpiredRepair.prepared.context.source, stepKey: 'character_cards' }
 const sealedRepairRun = fExpiredRepair.owner.beginFinalizationGeneration({ slot: repairExpiredSlot, modelId: 'synthetic' })
 const sealedRepairExec = await fExpiredRepair.owner.executeFinalizationGeneration({ handle: sealedRepairRun.view.handle })
 fExpiredRepair.owner.commitFinalizationGeneration({ handle: sealedRepairRun.view.handle, artifact: fExpiredRepair.artifactOf(sealedRepairExec) })
 invalidateContinuityProjectionFrom(fExpiredRepair.db, 1)
 upsertFinalizedCharacterRepair(fExpiredRepair.db, {
  finalizationId: repairExpiredSlot.source.finalizationId,
  draftId: repairExpiredSlot.source.draftId,
  chapterNumber: 1,
  chapterTitle: '北塔',
  kind: 'partial',
  failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
  summary: '部分失败待补修',
  failedItems: [{ characterName: '沈砚', code: 'FINALIZED_CHARACTER_EVIDENCE_MISSING', reason: '缺少原文依据' }],
 })

 const switchedWithOpenRepair = fExpiredRepair.owner.beginFinalizationGeneration({ slot: repairExpiredSlot, modelId: 'synthetic-b' })
 expect(switchedWithOpenRepair.modelId).toBe('synthetic-b')
 expect(switchedWithOpenRepair.view.handle.runId).not.toBe(sealedRepairRun.view.handle.runId)
 expect(switchedWithOpenRepair.view.handle.rootActionId).not.toBe(sealedRepairRun.view.handle.rootActionId)
})

it('#1672 局部部分刷新重写 fcs 后过滤退场/改名/同名/无 characterId 的失效 pending 候选，保持章节 current 且保留有效未提及候选', async () => {
 const content = '林岚走进北塔。沈砚留在石阶下。周退离开城门。苏改站在桥头。陆同守着古井。顾清留在书房。'
 let replyText = ''
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: replyText })
  return { finishReason: 'stop', usage: null }
 }, {
  content,
  secondCharacter: true,
  beforeFinalize: db => {
   db.exec(`
    INSERT INTO characters(name,character_id,cs_location,cs_provenance) VALUES
      ('周退','character-retire','旧城门','{}'),
      ('苏改','character-rename','旧桥头','{}'),
      ('陆同','character-dup','旧古井','{}'),
      ('顾清','character-keep','旧书房','{}');
   `)
  },
 })
 const source = f.prepared.context.source
 const notesSlot: FinalizationGenerationSlot = { source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source, stepKey: 'character_cards' }

 replyText = '林岚走进北塔。'
 const notesRun = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: notesRun.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: notesRun.view.handle })) })

 replyText = JSON.stringify({
  updates: [
   { characterId: 'character-lan', currentState: { location: '北塔' }, evidence: { text: '林岚走进北塔。' } },
   { characterId: 'character-retire', currentState: { location: '城门' }, evidence: { text: '周退离开城门。' } },
   { characterId: 'character-rename', currentState: { location: '桥头' }, evidence: { text: '苏改站在桥头。' } },
   { characterId: 'character-dup', currentState: { location: '古井' }, evidence: { text: '陆同守着古井。' } },
   { characterId: 'character-keep', currentState: { location: '书房' }, evidence: { text: '顾清留在书房。' } },
  ],
 })
 const baseCards = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: baseCards.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: baseCards.view.handle })) })

 const rawStore = JSON.parse(
  f.db.prepare('SELECT character_state_candidates FROM summary_snapshots_all WHERE draft_id=1').pluck().get() as string,
 ) as { version: number; pending: Array<Record<string, unknown>>; relationPending: unknown[]; receipts: unknown[] }
 expect(rawStore.pending).toHaveLength(4)
 rawStore.pending.push({
  source,
  characterName: '无编号旧角色',
  field: 'location',
  value: '旧驿站',
 })
 f.db.prepare('UPDATE summary_snapshots_all SET character_state_candidates=? WHERE draft_id=1')
  .run(JSON.stringify(rawStore))

 f.db.prepare("UPDATE characters SET retired=1 WHERE character_id='character-retire'").run()
 f.db.prepare("UPDATE characters SET name='苏新名' WHERE character_id='character-rename'").run()
 f.db.exec("INSERT INTO characters(name,character_id,cs_provenance) VALUES('陆同','character-dup-2','{}')")

 replyText = JSON.stringify({
  updates: [
   { characterId: 'character-lan', currentState: { location: '北塔顶层' }, evidence: { text: '林岚走进北塔。' } },
   { characterId: 'character-shen', currentState: { location: '石阶下' } },
  ],
 })
 const refreshRun = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 const refreshExec = await f.owner.executeFinalizationGeneration({ handle: refreshRun.view.handle })
 const runs = new GenerationRunRepository(() => f.db)
 const characters = new CharacterProposalService(f.db, 'project', (src, forWrite) =>
  proveCharacterProposal(f.db, runs, 'project', src, forWrite, () => {}),
 )
 const finalizations = new FinalizationGeneration(f.db, runs, 'project', characters)
 const partialReceipt = finalizations.commit(refreshRun.view.handle, f.artifactOf(refreshExec), characters, () => {}, { allowPartialCommit: true })

 expect(partialReceipt).toMatchObject({ success: true, stepKey: 'character_cards', applied: 1 })
 expect(SummaryRepository.listFinalizedContinuityBefore(2, f.db)[0]).toMatchObject({ sourceStatus: 'current' })
 const storedAfter = JSON.parse(
  f.db.prepare('SELECT character_state_candidates FROM summary_snapshots_all WHERE draft_id=1').pluck().get() as string,
 ) as { pending: Array<{ characterId?: string; characterName: string; value: string }> }
 expect(storedAfter.pending).toHaveLength(1)
 expect(storedAfter.pending[0]).toMatchObject({ characterId: 'character-keep', characterName: '顾清', value: '书房' })
 const visibleCandidates = SummaryRepository.listPendingFinalizedCharacterStateCandidates(f.db)
 expect(visibleCandidates).toHaveLength(1)
 expect(visibleCandidates[0]).toMatchObject({ characterId: 'character-keep', characterName: '顾清', field: 'location' })
})

it('#1672 部分刷新拒绝旧未决角色 A 并暂存新未决角色 B（及刷新角色 C）时，保留 A 可审批、替换 C 无重复且 B 正常待审批', async () => {
 const content = '林岚走进北塔。陌生旅人推门而入。老掌柜守在柜台后。黑衣客跃上屋檐。'
 let replyText = ''
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: replyText })
  return { finishReason: 'stop', usage: null }
 }, {
  content,
  beforeFinalize: db => {
   db.transaction(() => refreshCharacterIdentityProjection(db))()
  },
 })
 const source = f.prepared.context.source
 const notesSlot: FinalizationGenerationSlot = { source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source, stepKey: 'character_cards' }

 replyText = '林岚走进北塔。'
 const notesRun = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: notesRun.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: notesRun.view.handle })) })

 replyText = JSON.stringify({
  updates: [
   { name: '陌生旅人', currentState: { location: '塔门' }, evidence: { text: '陌生旅人推门而入。' } },
   { name: '老掌柜', currentState: { location: '旧客栈' }, evidence: { text: '老掌柜守在柜台后。' } },
  ],
 })
 const cleanRun = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 const cleanExec = await f.owner.executeFinalizationGeneration({ handle: cleanRun.view.handle })
 const cleanReceipt = f.owner.commitFinalizationGeneration({ handle: cleanRun.view.handle, artifact: f.artifactOf(cleanExec) })
 expect(cleanReceipt.stepKey).toBe('character_cards')
 if (cleanReceipt.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
 const firstBatchId = cleanReceipt.proposalBatchId!
 expect(firstBatchId).toBeTruthy()

 replyText = JSON.stringify({
  updates: [
   { name: '陌生旅人', currentState: { location: '塔内' } },
   { name: '老掌柜', currentState: { location: '柜台后' }, evidence: { text: '老掌柜守在柜台后。' } },
   { name: '黑衣客', currentState: { location: '屋檐' }, evidence: { text: '黑衣客跃上屋檐。' } },
  ],
 })
 const refreshRun = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 const refreshExec = await f.owner.executeFinalizationGeneration({ handle: refreshRun.view.handle })
 const runs = new GenerationRunRepository(() => f.db)
 const characters = new CharacterProposalService(f.db, 'project', (src, forWrite) =>
  proveCharacterProposal(f.db, runs, 'project', src, forWrite, () => {}),
 )
 const finalizations = new FinalizationGeneration(f.db, runs, 'project', characters)
 const partialReceipt = finalizations.commit(refreshRun.view.handle, f.artifactOf(refreshExec), characters, () => {}, { allowPartialCommit: true })
 expect(partialReceipt.stepKey).toBe('character_cards')
 if (partialReceipt.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
 expect(partialReceipt.proposalBatchId).toBeTruthy()
 expect(partialReceipt.proposalBatchId).not.toBe(firstBatchId)

 const groups = characters.listPendingFinalizedGroups()
 expect(groups.map(group => group.displayName).sort()).toEqual(['老掌柜', '陌生旅人', '黑衣客'].sort())
 const groupA = groups.find(group => group.displayName === '陌生旅人')!
 const groupB = groups.find(group => group.displayName === '黑衣客')!
 const groupC = groups.find(group => group.displayName === '老掌柜')!
 expect(groupA.occurrences).toHaveLength(1)
 expect(groupA.occurrences[0]!.proposalBatchId).toBe(firstBatchId)
 expect(groupB.occurrences).toHaveLength(1)
 expect(groupB.occurrences[0]!.proposalBatchId).toBe(partialReceipt.proposalBatchId)
 expect(groupC.occurrences).toHaveLength(1)
 expect(groupC.occurrences[0]!.proposalBatchId).toBe(partialReceipt.proposalBatchId)
 expect(groupC.occurrences[0]!.currentState.location).toBe('柜台后')

 const firstBatchAfter = characters.read(firstBatchId)
 expect(firstBatchAfter.status).toBe('pending-approval')
 const approvedA = characters.resolveFinalizedGroup({
  action: 'create',
  expectedRevision: groupA.occurrences[0]!.revision,
  operationId: 'approve-preserved-a',
  fields: { name: '陌生旅人' },
  items: [{ proposalBatchId: groupA.occurrences[0]!.proposalBatchId, selectionKey: groupA.occurrences[0]!.selectionKey }],
 })
 expect(approvedA).toMatchObject({ action: 'create', resolvedCount: 1 })
 expect(f.db.prepare("SELECT name FROM characters WHERE name='陌生旅人' AND retired=0").pluck().get()).toBe('陌生旅人')

 const groupBAfterA = characters.listPendingFinalizedGroups().find(group => group.displayName === '黑衣客')!
 const approvedB = characters.resolveFinalizedGroup({
  action: 'create',
  expectedRevision: groupBAfterA.occurrences[0]!.revision,
  operationId: 'approve-new-b',
  fields: { name: '黑衣客' },
  items: [{ proposalBatchId: groupBAfterA.occurrences[0]!.proposalBatchId, selectionKey: groupBAfterA.occurrences[0]!.selectionKey }],
 })
 expect(approvedB).toMatchObject({ action: 'create', resolvedCount: 1 })
 expect(f.db.prepare("SELECT name FROM characters WHERE name='黑衣客' AND retired=0").pluck().get()).toBe('黑衣客')

 const reopened = f.reopen()
 expect(reopened.readFinalizationGeneration({ slot: cardsSlot })?.effect).toEqual(partialReceipt)
})

it('#1672 withPartialFinalizedCharacterCommitScope 拒绝异步 Promise 回调并清理作用域栈', () => {
 const f = fixture()
 const fakeArtifact = { artifactId: 'art-1', revision: 1, textHash: textHash('test') }
 expect(() => withPartialFinalizedCharacterCommitScope(
  f.db,
  'run-async',
  fakeArtifact,
  (() => Promise.resolve('async-result')) as unknown as () => string,
 )).toThrow('FINALIZED_CHARACTER_TRANSACTION_REQUIRED')
 expect(withPartialFinalizedCharacterCommitScope(f.db, 'run-sync', fakeArtifact, () => 'sync-ok')).toBe('sync-ok')
})

it('#1642 经 MainGenerationOwner 生产入口校验 allowPartialCommit：默认与 false 严格拒绝、非布尔报无效、true 部分落库并封存待修', async () => {
 const content = '林岚走进北塔。沈砚站在石阶下。陌生旅人推门而入。'
 const partialPayload = JSON.stringify({
  updates: [
   { characterId: 'character-lan', currentState: { location: '北塔', recentEvents: '走进北塔' }, evidence: { text: '林岚走进北塔。' } },
   { characterId: 'character-shen', currentState: { location: '石阶下' } },
   { name: '陌生旅人', currentState: { location: '塔门' }, evidence: { text: '陌生旅人推门而入。' } },
  ],
 })
 const fullPayload = JSON.stringify({
  updates: [
   { characterId: 'character-lan', currentState: { location: '北塔', recentEvents: '走进北塔' }, evidence: { text: '林岚走进北塔。' } },
   { characterId: 'character-shen', currentState: { location: '石阶下', recentEvents: '在石阶下守望' }, evidence: { text: '沈砚站在石阶下。' } },
  ],
 })
 let mode: 'notes' | 'partial' | 'full' = 'notes'
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: mode === 'notes' ? '林岚走进北塔。沈砚站在石阶下。' : mode === 'partial' ? partialPayload : fullPayload })
  return { finishReason: 'stop', usage: null }
 }, { content, secondCharacter: true })
 const notesSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }

 const notesBegin = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 const notesExec = await f.owner.executeFinalizationGeneration({ handle: notesBegin.view.handle })
 f.owner.commitFinalizationGeneration({ handle: notesBegin.view.handle, artifact: f.artifactOf(notesExec) })

 mode = 'partial'
 const cardsBegin = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 const cardsExec = await f.owner.executeFinalizationGeneration({ handle: cardsBegin.view.handle })
 const partialArtifact = f.artifactOf(cardsExec)

 expect(() => f.owner.commitFinalizationGeneration({ handle: cardsBegin.view.handle, artifact: partialArtifact }))
  .toThrow('FINALIZED_CHARACTER_EVIDENCE_MISSING')
 expect(() => f.owner.commitFinalizationGeneration({ handle: cardsBegin.view.handle, artifact: partialArtifact, allowPartialCommit: false }))
  .toThrow('FINALIZED_CHARACTER_EVIDENCE_MISSING')
 for (const badFlag of ['yes', 1, null, {}]) {
  expect(() => f.owner.commitFinalizationGeneration({
   handle: cardsBegin.view.handle,
   artifact: partialArtifact,
   allowPartialCommit: badFlag as unknown as boolean,
  })).toThrow('GENERATION_FINALIZATION_REQUEST_INVALID')
 }
 expect(() => f.owner.commitFinalizationGeneration({
  handle: cardsBegin.view.handle,
  artifact: partialArtifact,
  allowPartialCommit: true,
  extra: true,
 } as unknown as Parameters<typeof f.owner.commitFinalizationGeneration>[0])).toThrow('GENERATION_FINALIZATION_REQUEST_INVALID')
 expect(listOpenFinalizedCharacterRepairs(f.db)).toEqual([])
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-lan')).toBe('')

 const partialReceipt = f.owner.commitFinalizationGeneration({
  handle: cardsBegin.view.handle,
  artifact: partialArtifact,
  allowPartialCommit: true,
 })
 expect(partialReceipt.stepKey).toBe('character_cards')
 if (partialReceipt.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
 expect(partialReceipt.applied).toBe(2)
 expect(partialReceipt.proposalBatchId).toBeTruthy()
 expect(partialReceipt.partialRepair).toMatchObject({
  recordId: `fcr:${cardsSlot.source.finalizationId}`,
  failedCount: 1,
  failedItems: [{ characterId: 'character-shen', characterName: '沈砚', code: 'FINALIZED_CHARACTER_EVIDENCE_MISSING', field: 'evidence' }],
 })
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-lan')).toBe('北塔')
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-shen')).toBe('')
 expect(hasOpenFinalizedCharacterRepair(f.db, cardsSlot.source.finalizationId)).toBe(true)

 const reopened = f.reopen()
 expect(reopened.readFinalizationGeneration({ slot: cardsSlot })?.effect).toEqual(partialReceipt)
 expect(reopened.characterProposals.read(partialReceipt.proposalBatchId!).items).toHaveLength(1)

 mode = 'full'
 const repairedBegin = reopened.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 const repairedExec = await reopened.executeFinalizationGeneration({ handle: repairedBegin.view.handle })
 const repairedReceipt = reopened.commitFinalizationGeneration({ handle: repairedBegin.view.handle, artifact: f.artifactOf(repairedExec) })
 expect(repairedReceipt.stepKey).toBe('character_cards')
 if (repairedReceipt.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
 expect(repairedReceipt.partialRepair).toBeUndefined()
 expect(hasOpenFinalizedCharacterRepair(f.db, cardsSlot.source.finalizationId)).toBe(false)
 expect(listOpenFinalizedCharacterRepairs(f.db)).toEqual([])
})

it('#1642 存在待修记录时，普通非刷新 character_cards 已产出可提交合法候选则 refreshMode:true 优先复用而不顶号；普通前序失败才新开刷新', async () => {
 const content = '林岚走进北塔。沈砚留在石阶下。'
 const validCards = JSON.stringify({
  updates: [
   { characterId: 'character-lan', currentState: { location: '北塔' }, evidence: { text: '林岚走进北塔。' } },
  ],
 })
 let stage: 'notes' | 'cards' = 'notes'
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: stage === 'notes' ? '林岚走进北塔。' : validCards })
  return { finishReason: 'stop', usage: null }
 }, { content, secondCharacter: true })
 const source = f.prepared.context.source
 const notesSlot: FinalizationGenerationSlot = { source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source, stepKey: 'character_cards' }

 const notesRun = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: notesRun.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: notesRun.view.handle })) })
 upsertFinalizedCharacterRepair(f.db, {
  finalizationId: source.finalizationId,
  draftId: source.draftId,
  chapterNumber: 1,
  chapterTitle: '北塔',
  kind: 'circuit-broken',
  failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
  summary: '待补修',
  failedItems: [],
 })

 stage = 'cards'
 const normalRun = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 const normalExec = await f.owner.executeFinalizationGeneration({ handle: normalRun.view.handle })
 const reused = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 expect(reused.view.handle).toEqual(normalRun.view.handle)
 expect(reused.context.refreshMode).toBeUndefined()

 const committed = f.owner.commitFinalizationGeneration({ handle: normalRun.view.handle, artifact: f.artifactOf(normalExec) })
 expect(committed).toMatchObject({ success: true, stepKey: 'character_cards', applied: 1 })
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-lan')).toBe('北塔')
 expect(hasOpenFinalizedCharacterRepair(f.db, source.finalizationId)).toBe(false)

 let failStage: 'notes' | 'cards' = 'notes'
 const fFail = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: failStage === 'notes' ? '林岚走进北塔。' : '坏JSON{{{' })
  return { finishReason: 'stop', usage: null }
 }, { content, secondCharacter: true })
 const failSource = fFail.prepared.context.source
 const failNotes = fFail.owner.beginFinalizationGeneration({ slot: { source: failSource, stepKey: 'chapter_notes' }, modelId: 'synthetic' })
 fFail.owner.commitFinalizationGeneration({ handle: failNotes.view.handle, artifact: fFail.artifactOf(await fFail.owner.executeFinalizationGeneration({ handle: failNotes.view.handle })) })
 upsertFinalizedCharacterRepair(fFail.db, {
  finalizationId: failSource.finalizationId,
  draftId: failSource.draftId,
  chapterNumber: 1,
  chapterTitle: '北塔',
  kind: 'circuit-broken',
  failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
  summary: '待补修',
  failedItems: [],
 })
 failStage = 'cards'
 const failCardsSlot: FinalizationGenerationSlot = { source: failSource, stepKey: 'character_cards' }
 const failedNormal = fFail.owner.beginFinalizationGeneration({ slot: failCardsSlot, modelId: 'synthetic' })
 await fFail.owner.executeFinalizationGeneration({ handle: failedNormal.view.handle })
 const refreshed = fFail.owner.beginFinalizationGeneration({ slot: failCardsSlot, modelId: 'synthetic-b', refreshMode: true })
 expect(refreshed.context.refreshMode).toBe(true)
 expect(refreshed.modelId).toBe('synthetic-b')
 expect(refreshed.view.handle.runId).not.toBe(failedNormal.view.handle.runId)
 expect(refreshed.view.handle.rootActionId).not.toBe(failedNormal.view.handle.rootActionId)
})

it('#1642 局部部分刷新接受已手动建卡角色的 updates 时，清理同章同名旧 pending 提案并保留被拒角色旧提案', async () => {
 const content = '林岚走进北塔。陌生旅人推门而入。老掌柜守在柜台后。'
 let replyText = ''
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: replyText })
  return { finishReason: 'stop', usage: null }
 }, {
  content,
  beforeFinalize: db => {
   db.transaction(() => refreshCharacterIdentityProjection(db))()
  },
 })
 const source = f.prepared.context.source
 const notesSlot: FinalizationGenerationSlot = { source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source, stepKey: 'character_cards' }

 replyText = '林岚走进北塔。'
 const notesRun = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: notesRun.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: notesRun.view.handle })) })

 replyText = JSON.stringify({
  updates: [
   { name: '陌生旅人', currentState: { location: '塔门' }, evidence: { text: '陌生旅人推门而入。' } },
   { name: '老掌柜', currentState: { location: '旧客栈' }, evidence: { text: '老掌柜守在柜台后。' } },
  ],
 })
 const initialRun = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 const initialExec = await f.owner.executeFinalizationGeneration({ handle: initialRun.view.handle })
 const initialReceipt = f.owner.commitFinalizationGeneration({ handle: initialRun.view.handle, artifact: f.artifactOf(initialExec) })
 expect(initialReceipt.stepKey).toBe('character_cards')
 if (initialReceipt.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
 const firstBatchId = initialReceipt.proposalBatchId!
 expect(firstBatchId).toBeTruthy()

 f.db.exec("INSERT INTO characters(name,character_id,cs_provenance) VALUES('老掌柜','character-innkeeper','{}')")
 f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()
 expect(f.owner.characterProposals.listPendingFinalizedGroups().map(group => group.displayName).sort()).toEqual(['老掌柜', '陌生旅人'].sort())

 replyText = JSON.stringify({
  updates: [
   { characterId: 'character-innkeeper', currentState: { location: '柜台后' }, evidence: { text: '老掌柜守在柜台后。' } },
   { name: '陌生旅人', currentState: { location: '塔内' } },
  ],
 })
 const refreshRun = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 const refreshExec = await f.owner.executeFinalizationGeneration({ handle: refreshRun.view.handle })
 const partialReceipt = f.owner.commitFinalizationGeneration({
  handle: refreshRun.view.handle,
  artifact: f.artifactOf(refreshExec),
  allowPartialCommit: true,
 })
 expect(partialReceipt).toMatchObject({ success: true, stepKey: 'character_cards', applied: 1 })
 expect(f.db.prepare("SELECT cs_location FROM characters WHERE character_id='character-innkeeper'").pluck().get()).toBe('柜台后')

 const groupsAfter = f.owner.characterProposals.listPendingFinalizedGroups()
 expect(groupsAfter.map(group => group.displayName)).toEqual(['陌生旅人'])
 expect(groupsAfter[0]!.occurrences).toHaveLength(1)
 expect(groupsAfter[0]!.occurrences[0]!.proposalBatchId).toBe(firstBatchId)

 const approved = f.owner.characterProposals.resolveFinalizedGroup({
  action: 'create',
  expectedRevision: groupsAfter[0]!.occurrences[0]!.revision,
  operationId: 'approve-kept-stranger',
  fields: { name: '陌生旅人' },
  items: [{ proposalBatchId: firstBatchId, selectionKey: groupsAfter[0]!.occurrences[0]!.selectionKey }],
 })
 expect(approved).toMatchObject({ action: 'create', resolvedCount: 1 })
 expect(f.db.prepare("SELECT name FROM characters WHERE name='陌生旅人' AND retired=0").pluck().get()).toBe('陌生旅人')
 expect(hasOpenFinalizedCharacterRepair(f.db, source.finalizationId)).toBe(true)
})

it('#1642 局部部分刷新清理旧待审提案时计入别名并保护多候选歧义提案', async () => {
 const content = '林岚走进北塔。小七站在廊下。陌生旅人推门而入。'
 let replyText = ''
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: replyText })
  return { finishReason: 'stop', usage: null }
 }, {
  content,
  secondCharacter: true,
  beforeFinalize: db => {
   db.transaction(() => refreshCharacterIdentityProjection(db))()
  },
 })
 const source = f.prepared.context.source
 const notesSlot: FinalizationGenerationSlot = { source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source, stepKey: 'character_cards' }

 replyText = '林岚走进北塔。'
 const notesRun = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 f.owner.commitFinalizationGeneration({ handle: notesRun.view.handle, artifact: f.artifactOf(await f.owner.executeFinalizationGeneration({ handle: notesRun.view.handle })) })

 replyText = JSON.stringify({
  updates: [
   { name: '小七', currentState: { location: '廊下' }, evidence: { text: '小七站在廊下。' } },
   { name: '陌生旅人', currentState: { location: '塔门' }, evidence: { text: '陌生旅人推门而入。' } },
  ],
 })
 const initialRun = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 const initialExec = await f.owner.executeFinalizationGeneration({ handle: initialRun.view.handle })
 const initialReceipt = f.owner.commitFinalizationGeneration({ handle: initialRun.view.handle, artifact: f.artifactOf(initialExec) })
 expect(initialReceipt.stepKey).toBe('character_cards')
 if (initialReceipt.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
 const firstBatchId = initialReceipt.proposalBatchId!
 expect(firstBatchId).toBeTruthy()

 const identityRevision = f.owner.characterProposals.identitySnapshot().revision
 f.db.exec(`
  INSERT INTO characters(name,character_id,cs_provenance) VALUES('小七','character-xiaoqi','{}');
  INSERT INTO character_aliases(character_id,name,source_key,valid_from,valid_through) VALUES
   ('character-xiaoqi','小七','seed-xiaoqi',${identityRevision},NULL),
   ('character-shen','小七','alias:seed-shen-xiaoqi',${identityRevision},NULL);
 `)
 f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

 const groupsBefore = f.owner.characterProposals.listPendingFinalizedGroups()
 const ambiguousBefore = groupsBefore.find(group => group.displayName === '小七')
 expect(ambiguousBefore?.occurrences).toHaveLength(1)
 expect(ambiguousBefore?.occurrences[0]!.candidateIds).toEqual(['character-shen', 'character-xiaoqi'])

 replyText = JSON.stringify({
  updates: [
   { characterId: 'character-xiaoqi', currentState: { location: '北塔廊下' }, evidence: { text: '小七站在廊下。' } },
   { name: '陌生旅人', currentState: { location: '塔内' } },
  ],
 })
 const refreshRun = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic-b', refreshMode: true })
 const refreshExec = await f.owner.executeFinalizationGeneration({ handle: refreshRun.view.handle })
 const partialReceipt = f.owner.commitFinalizationGeneration({
  handle: refreshRun.view.handle,
  artifact: f.artifactOf(refreshExec),
  allowPartialCommit: true,
 })
 expect(partialReceipt).toMatchObject({ success: true, stepKey: 'character_cards', applied: 1 })
 expect(f.db.prepare("SELECT cs_location FROM characters WHERE character_id='character-xiaoqi'").pluck().get()).toBe('北塔廊下')

 const groupsAfter = f.owner.characterProposals.listPendingFinalizedGroups()
 expect(groupsAfter.map(group => group.displayName).sort()).toEqual(['小七', '陌生旅人'].sort())
 const ambiguousAfter = groupsAfter.find(group => group.displayName === '小七')!
 expect(ambiguousAfter.occurrences).toHaveLength(1)
 expect(ambiguousAfter.occurrences[0]!.proposalBatchId).toBe(firstBatchId)
 expect(ambiguousAfter.occurrences[0]!.candidateIds).toEqual(['character-shen', 'character-xiaoqi'])

 const mappedToShen = f.owner.characterProposals.resolveFinalizedGroup({
  action: 'map',
  expectedRevision: ambiguousAfter.occurrences[0]!.revision,
  operationId: 'map-ambiguous-xiaoqi-to-shen',
  characterId: 'character-shen',
  items: [{ proposalBatchId: firstBatchId, selectionKey: ambiguousAfter.occurrences[0]!.selectionKey }],
 })
 expect(mappedToShen).toMatchObject({ action: 'map', resolvedCount: 1 })
 expect(f.db.prepare("SELECT cs_location FROM characters WHERE character_id='character-shen'").pluck().get()).toBe('廊下')
 expect(hasOpenFinalizedCharacterRepair(f.db, source.finalizationId)).toBe(true)
})

it('#1642 501 条无名双已知 ID 冲突展开为 1002 条待修项时，部分落库仍保留其他角色合法更新且不抛 FINALIZED_CHARACTER_UPDATES_INVALID', async () => {
 const content = '林岚走进北塔。沈砚留在石阶下。王五守在渡口。'
 const conflictingUpdates = Array.from({ length: 501 }, () => ({
  character_id: 'character-shen',
  id: 'character-lan',
  currentState: { location: '北塔' },
  evidence: { text: '林岚走进北塔。' },
 }))
 const replyWithManyConflicts = JSON.stringify({
  updates: [
   ...conflictingUpdates,
   { characterId: 'character-wang', currentState: { location: '渡口' }, evidence: { text: '王五守在渡口。' } },
  ],
 })
 let stage: 'notes' | 'cards' = 'notes'
 const f = fixture(async (_req, opts) => {
  opts.onVisible({ kind: 'delta', text: stage === 'notes' ? '林岚走进北塔。' : replyWithManyConflicts })
  return { finishReason: 'stop', usage: null }
 }, {
  content,
  secondCharacter: true,
  beforeFinalize: db => {
   db.exec("INSERT INTO characters(name,character_id,cs_provenance) VALUES('王五','character-wang','{}')")
  },
 })
 const source = f.prepared.context.source
 const notesSlot: FinalizationGenerationSlot = { source, stepKey: 'chapter_notes' }
 const cardsSlot: FinalizationGenerationSlot = { source, stepKey: 'character_cards' }

 const notesBegin = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' })
 const notesExec = await f.owner.executeFinalizationGeneration({ handle: notesBegin.view.handle })
 f.owner.commitFinalizationGeneration({ handle: notesBegin.view.handle, artifact: f.artifactOf(notesExec) })

 stage = 'cards'
 const cardsBegin = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' })
 const cardsExec = await f.owner.executeFinalizationGeneration({ handle: cardsBegin.view.handle })
 const partialReceipt = f.owner.commitFinalizationGeneration({
  handle: cardsBegin.view.handle,
  artifact: f.artifactOf(cardsExec),
  allowPartialCommit: true,
 })

 expect(partialReceipt.stepKey).toBe('character_cards')
 if (partialReceipt.stepKey !== 'character_cards') throw new Error('unexpected stepKey')
 expect(partialReceipt.applied).toBe(1)
 expect(partialReceipt.partialRepair?.failedCount).toBe(1_002)
 expect(partialReceipt.partialRepair?.failedItems).toHaveLength(1_002)
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-wang')).toBe('渡口')
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-lan')).toBe('')
 expect(f.db.prepare('SELECT cs_location FROM characters WHERE character_id=?').pluck().get('character-shen')).toBe('')

 const openRepairs = listOpenFinalizedCharacterRepairs(f.db)
 expect(openRepairs).toHaveLength(1)
 expect(openRepairs[0]!.failedItems).toHaveLength(1_002)
 expect(openRepairs[0]!.appliedCharacterNames).toEqual(['王五'])

 const reopened = f.reopen()
 expect(reopened.readFinalizationGeneration({ slot: cardsSlot })?.effect).toEqual(partialReceipt)
})
