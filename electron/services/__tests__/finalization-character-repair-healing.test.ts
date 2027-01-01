import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { prepareCanonicalStorageFixture } from '../../../test/helpers/canonical-project-fixture'
import { getProjectDb } from '../../database'
import { FinalizationRepository } from '../../repositories/finalization-repository'
import { textHash } from '../../repositories/generation-run-repository'
import { createMainGenerationOwner } from '../main-generation-owner'
import { ModelExecutionLeaseRegistry } from '../model-execution-lease'
import { readMainGenerationPolicy } from '../main-generation-plan'
import { buildGenerationSourceBinding, rebuildGenerationSourceBinding } from '../generation-source-binding'
import { buildFinalizationRepairTask } from '../finalization-generation-source'
import type { GenerationRunServiceDependencies } from '../generation-run-service'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import type { FinalizationGenerationSlot } from '../../../src/shared/finalization-generation'
import { generationOutputContract } from '../../../src/shared/generation-owner-contract'
import { parseFinalizedCharacterStateResponse } from '../../../src/shared/finalized-continuity'
import type { GenerationTask } from '../../../src/services/generation/generation-harness'

vi.mock('../../database', async importOriginal => ({ ...await importOriginal<typeof import('../../database')>(), getProjectDb: vi.fn() }))
const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); vi.restoreAllMocks() })

const PROSE = '林岚冷声说：\u3000「快把银票交出来……」\n周研握紧长剑守在北塔门前。'

function makeOwnerFixture(replies: string[], writingLanguage?: 'en-US') {
  const base = path.resolve('.runtime/.cache/novel-quality-modernization/b22-1642-p1-tests')
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'owner-'))
  prepareCanonicalStorageFixture(root)
  const db = new Database(path.join(root, '.ai-novel', 'project.db'))
  vi.mocked(getProjectDb).mockReturnValue(db)
  db.exec("INSERT INTO characters(name,character_id,cs_provenance) VALUES('林岚','char-lin','{}'),('周研','char-zhou','{}')")
  db.exec("INSERT INTO project_core(id,project_name) VALUES('main','1642测试'); INSERT INTO blueprints(chapter_number,title) VALUES(1,'北塔'); INSERT INTO contents(id,body) VALUES(1,'旧稿'); INSERT INTO drafts_all(id,chapter_number,version,status,content_id,word_count) VALUES(1,1,1,'draft',1,2)")
  if (writingLanguage) db.prepare("UPDATE project_core SET writing_language=? WHERE id='main'").run(writingLanguage)
  FinalizationRepository.commit({
    finalizationId: 'fin-1',
    draftId: 1,
    chapterNumber: 1,
    chapterTitle: '北塔',
    content: PROSE,
    contentHash: textHash(PROSE),
    contentRevision: 1,
    targetFileName: '第一章.txt',
  })
  const model: ModelProfile = {
    id: 'synthetic',
    name: '合成模型',
    provider: 'openai',
    protocol: 'openai',
    modelName: 'gpt-4.1',
    apiKey: 'synthetic-fixture-key',
    baseUrl: 'https://api.openai.com/v1',
    temperature: 0,
    maxTokens: 2048,
    purposes: ['generation'],
    capabilities: { contextWindowTokens: 32768, maxOutputTokens: 2048, reasoning: false, structuredOutput: true, usage: true },
  }
  const queue = [...replies]
  const dispatch = vi.fn<GenerationRunServiceDependencies['dispatch']>(async (_request, options) => {
    const next = queue.shift() ?? '{"updates":[]}'
    options.onVisible({ kind: 'delta', text: next })
    return { finishReason: 'stop', usage: null }
  })
  const deps = {
    db,
    projectStorageRoot: root,
    globalDataRoot: root,
    readBuiltinPrompt: (key: string) => JSON.stringify({
      key,
      systemRole: '角色状态编辑',
      content: '正文：{{chapter_content}} 角色：{{existing_cards_json}}',
    }),
  }
  const byId = (id: string) => (id === model.id ? model : null)
  const owner = createMainGenerationOwner({
    database: db,
    projectId: 'proj-1642',
    epoch: 'epoch-1',
    assertCurrent: () => {},
    leases: new ModelExecutionLeaseRegistry({ loadModel: byId }),
    loadModel: byId,
    dispatch,
    buildBinding: (selection, modelReceipt, policy) => buildGenerationSourceBinding(deps, {
      ...selection,
      projectId: 'proj-1642',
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
  cleanup.push(() => { owner.suspendForProjectClose(); db.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const prepared = owner.readFinalizedCharacterContext(1)
  return { owner, db, dispatch, prepared }
}

const lastUserPrompt = (request: unknown) => {
  const messages = (request as { task: { messages: Array<{ role: string; content: string }> } }).task.messages
  return messages.filter(message => message.role === 'user').at(-1)!.content
}

describe('#1642 目标 4：主进程手术刀定向修复与降耗止损', () => {
  it('buildFinalizationRepairTask 消费精确 rejected 清单，逐条指出字段、角色与修法并要求保留有效更新', () => {
    const f = makeOwnerFixture([])
    const invalidJson = JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { recentEvents: '逼问银票' }, evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' } },
        { characterId: 'char-zhou', currentState: { location: { bad: true } }, evidence: { text: '周研握紧长剑守在北塔门前。' } },
      ],
    })
    let parseErr: Error | undefined
    try {
      parseFinalizedCharacterStateResponse(invalidJson, f.prepared.context)
    } catch (error) {
      parseErr = error as Error
    }
    expect(parseErr).toBeDefined()

    const initialTask: GenerationTask = {
      purpose: 'finalized-character-state',
      output: 'structured-data',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'user' },
      ],
    }
    const repairZh = buildFinalizationRepairTask(initialTask, 'zh-CN', invalidJson, 1, parseErr)
    const zhMessage = repairZh.messages.at(-1)!.content
    expect(zhMessage).toContain('updates[1]')
    expect(zhMessage).toContain('周研')
    expect(zhMessage).toContain('currentState.location')
    expect(zhMessage).toContain('保留本轮已通过校验的其余角色更新')
    expect(zhMessage).not.toContain('上一份回答未满足要求的 JSON 结构或原文证据校验')

    const repairEn = buildFinalizationRepairTask(initialTask, 'en-US', invalidJson, 1, parseErr)
    const enMessage = repairEn.messages.at(-1)!.content
    expect(enMessage).toContain('updates[1]')
    expect(enMessage).toContain('currentState.location')
    expect(enMessage).toContain('Keep the other valid character updates')
    expect(enMessage).not.toMatch(/\p{Script=Han}/u)
  })

  it('generateWithRepairs 将 character_cards 最多收敛为 1 轮精准定向修复（共最多 2 次请求）并给出精准字段提示', async () => {
    const badReply = JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { location: { bad: true } }, evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' } },
      ],
    })
    const f = makeOwnerFixture([badReply, badReply, badReply])
    const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }
    const handle = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view.handle

    const result = await f.owner.executeFinalizationGeneration({ handle })
    expect(f.dispatch).toHaveBeenCalledTimes(2)
    expect(result.run.artifacts).toHaveLength(2)
    expect(lastUserPrompt(f.dispatch.mock.calls[1]![0])).toContain('updates[0].currentState.location')
    const artifact = result.run.artifacts.at(-1)!
    expect(() => f.owner.commitFinalizationGeneration({
      handle,
      artifact: { artifactId: artifact.artifactId, revision: artifact.revision, textHash: artifact.textHash },
    })).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
  })

  it('端到端自愈：带解释文字、尾逗号、标点差异、错误 start/end 与 op 同义词的回复一次成功落盘且通过 proof 校验', async () => {
    const messyReply = [
      '好的，本章角色更新如下：',
      '```json',
      '{',
      '  "updates": [',
      '    {',
      '      "characterId": "char-lin",',
      '      "currentState": { "recentEvents": "要求交出银票" },',
      '      "keyItemsDelta": [{ "op": "add", "item": "银票", "quantity": "50", "unit": "两" },],',
      '      "evidence": { "start": 0, "end": 3, "text": "林岚冷声说: \\"快把银票交出来...\\"" },',
      '    },',
      '  ],',
      '}',
      '```',
    ].join('\n')
    const f = makeOwnerFixture([messyReply])
    const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }
    const handle = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view.handle

    const result = await f.owner.executeFinalizationGeneration({ handle })
    expect(f.dispatch).toHaveBeenCalledTimes(1)
    const artifact = result.run.artifacts.at(-1)!
    const receipt = f.owner.commitFinalizationGeneration({
      handle,
      artifact: { artifactId: artifact.artifactId, revision: artifact.revision, textHash: artifact.textHash },
    })
    expect(receipt).toMatchObject({ success: true, stepKey: 'character_cards', applied: 2 })
    expect(f.db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get('char-lin')).toBe('银票（50两）')
  })
})
