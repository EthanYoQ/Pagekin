import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { prepareCanonicalStorageFixture } from '../../../test/helpers/canonical-project-fixture'
import { getProjectDb } from '../../database'
import { FinalizationRepository } from '../../repositories/finalization-repository'
import { refreshCharacterIdentityProjection } from '../../repositories/character-roster-repository'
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
  const createOwner = () => createMainGenerationOwner({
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
  const owners: ReturnType<typeof createMainGenerationOwner>[] = []
  const owner = createOwner()
  owners.push(owner)
  cleanup.push(() => { for (const item of owners) item.suspendForProjectClose(); db.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const prepared = owner.readFinalizedCharacterContext(1)
  return {
    owner,
    db,
    dispatch,
    prepared,
    reopen: () => {
      const next = createOwner()
      owners.push(next)
      return next
    },
  }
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
    expect(zhMessage).toContain('重新核对并修正该条更新的全部字段')
    expect(zhMessage).not.toContain('仅修正上述问题项')
    expect(zhMessage).not.toContain('上一份回答未满足要求的 JSON 结构或原文证据校验')

    const repairEn = buildFinalizationRepairTask(initialTask, 'en-US', invalidJson, 1, parseErr)
    const enMessage = repairEn.messages.at(-1)!.content
    expect(enMessage).toContain('updates[1]')
    expect(enMessage).toContain('currentState.location')
    expect(enMessage).toContain('Keep the other valid character updates')
    expect(enMessage).toContain('recheck and fix all of its fields')
    expect(enMessage).not.toContain('fix only the listed issues')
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

  it('历史多轮 attempt 重放优先走完已存储链，不被新宽容解析在第 0 轮截胡覆盖后续修复产物', async () => {
    const firstLegacyHealable = JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '旧草稿地点' }, evidence: { start: 0, end: 5, text: '林岚冷声说：\u3000「快把银票交出来……」' } }],
    })
    const invalidPlaceholder = JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: { bad: true } }, evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' } }],
    })
    const secondRepaired = JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '北塔正门' }, evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' } }],
    })
    const f = makeOwnerFixture([invalidPlaceholder, secondRepaired])
    const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }
    const handle = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view.handle

    const initial = await f.owner.executeFinalizationGeneration({ handle })
    expect(f.dispatch).toHaveBeenCalledTimes(2)
    expect(initial.run.artifacts).toHaveLength(2)

    const attempt0ArtifactId = initial.run.artifacts[0]!.artifactId
    const attempt1ArtifactId = initial.run.artifacts[1]!.artifactId
    f.db.prepare("UPDATE generation_artifacts SET artifact_json=json_set(artifact_json,'$.text',?,'$.textHash',?) WHERE artifact_id=?")
      .run(firstLegacyHealable, textHash(firstLegacyHealable), attempt0ArtifactId)

    const replayed = await f.reopen().executeFinalizationGeneration({ handle })
    expect(f.dispatch).toHaveBeenCalledTimes(2)
    expect(replayed.outcome.status).toBe('completed')
    if (replayed.outcome.status === 'completed') {
      expect(replayed.outcome.receipt.visibleArtifact.artifactId).toBe(attempt1ArtifactId)
      expect(replayed.outcome.content).toBe(secondRepaired)
    }
  })

  it.each(['reserved', 'dispatch-marked'] as const)('崩溃残留的未落定下一轮 attempt (%s) 不触发空产物崩溃，且返回已落定上一轮结果', async residualStatus => {
    const settledValid = JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '北塔正门' }, evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' } }],
    })
    const f = makeOwnerFixture([settledValid])
    const slot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }
    const handle = f.owner.beginFinalizationGeneration({ slot, modelId: 'synthetic' }).view.handle

    const initial = await f.owner.executeFinalizationGeneration({ handle })
    expect(f.dispatch).toHaveBeenCalledTimes(1)
    const settledArtifactId = initial.run.artifacts[0]!.artifactId

    const residualAttemptId = `residual-${residualStatus}-1`
    f.db.prepare('INSERT INTO generation_attempts VALUES(?,?,?,?,?,?,?)').run(
      residualAttemptId,
      `res-${residualStatus}-1`,
      handle.runId,
      handle.rootActionId,
      JSON.stringify({ attemptId: residualAttemptId, reservationId: `res-${residualStatus}-1`, rootActionId: handle.rootActionId, status: residualStatus, reservedTokens: 1, requestedOutputTokens: 1 }),
      JSON.stringify({ requestHash: textHash(residualAttemptId), usagePolicy: null, purpose: 'finalized-character-state:repair:1' }),
      'finalization:1',
    )

    const replayed = await f.owner.executeFinalizationGeneration({ handle })
    expect(f.dispatch).toHaveBeenCalledTimes(1)
    expect(replayed.outcome.status).toBe('completed')
    if (replayed.outcome.status === 'completed') {
      expect(replayed.outcome.receipt.visibleArtifact.artifactId).toBe(settledArtifactId)
      expect(replayed.outcome.content).toBe(settledValid)
    }

    const badFirst = JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: { bad: true } }, evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' } }],
    })
    const f2 = makeOwnerFixture([badFirst, settledValid])
    const handle2 = f2.owner.beginFinalizationGeneration({ slot: { source: f2.prepared.context.source, stepKey: 'character_cards' }, modelId: 'synthetic' }).view.handle
    const twoRound = await f2.owner.executeFinalizationGeneration({ handle: handle2 })
    expect(f2.dispatch).toHaveBeenCalledTimes(2)
    const round1ArtifactId = twoRound.run.artifacts[1]!.artifactId
    const residualAttempt2 = `residual-${residualStatus}-2`
    f2.db.prepare('INSERT INTO generation_attempts VALUES(?,?,?,?,?,?,?)').run(
      residualAttempt2,
      `res-${residualStatus}-2`,
      handle2.runId,
      handle2.rootActionId,
      JSON.stringify({ attemptId: residualAttempt2, reservationId: `res-${residualStatus}-2`, rootActionId: handle2.rootActionId, status: residualStatus, reservedTokens: 1, requestedOutputTokens: 1 }),
      JSON.stringify({ requestHash: textHash(residualAttempt2), usagePolicy: null, purpose: 'finalized-character-state:repair:2' }),
      'finalization:2',
    )
    const replayed2 = await f2.owner.executeFinalizationGeneration({ handle: handle2 })
    expect(f2.dispatch).toHaveBeenCalledTimes(2)
    expect(replayed2.outcome.status).toBe('completed')
    if (replayed2.outcome.status === 'completed') {
      expect(replayed2.outcome.receipt.visibleArtifact.artifactId).toBe(round1ArtifactId)
      expect(replayed2.outcome.content).toBe(settledValid)
    }

    f2.db.prepare("DELETE FROM generation_artifacts WHERE attempt_id IN (SELECT attempt_id FROM generation_attempts WHERE run_id=? AND invocation_nonce='finalization:1')").run(handle2.runId)
    f2.db.prepare("UPDATE generation_attempts SET attempt_json=json_set(attempt_json,'$.status',?) WHERE run_id=? AND invocation_nonce='finalization:1'").run(residualStatus, handle2.runId)
    await expect(f2.owner.executeFinalizationGeneration({ handle: handle2 })).rejects.toThrow('GENERATION_DISPATCH_BLOCKED')
  })

  it('超过 10 条拒绝项时完整列出第 11 条以后错误，超出展开上限时不再指示仅修上述条目', () => {
    const f = makeOwnerFixture([])
    const initialTask: GenerationTask = {
      purpose: 'finalized-character-state',
      output: 'structured-data',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'user' },
      ],
    }

    const twelveInvalid = JSON.stringify({
      updates: Array.from({ length: 12 }, (_, idx) => ({
        characterId: idx % 2 === 0 ? 'char-lin' : 'char-zhou',
        currentState: { location: { bad: idx } },
        evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
      })),
    })
    let err12: Error | undefined
    try { parseFinalizedCharacterStateResponse(twelveInvalid, f.prepared.context) } catch (e) { err12 = e as Error }
    const prompt12Zh = buildFinalizationRepairTask(initialTask, 'zh-CN', twelveInvalid, 1, err12).messages.at(-1)!.content
    expect(prompt12Zh).toContain('updates[10].currentState.location')
    expect(prompt12Zh).toContain('updates[11].currentState.location')

    const thirtyInvalid = JSON.stringify({
      updates: Array.from({ length: 30 }, (_, idx) => ({
        characterId: idx % 2 === 0 ? 'char-lin' : 'char-zhou',
        currentState: { location: { bad: idx } },
        evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
      })),
    })
    let err30: Error | undefined
    try { parseFinalizedCharacterStateResponse(thirtyInvalid, f.prepared.context) } catch (e) { err30 = e as Error }
    const prompt30Zh = buildFinalizationRepairTask(initialTask, 'zh-CN', thirtyInvalid, 1, err30).messages.at(-1)!.content
    expect(prompt30Zh).not.toContain('仅修正上述问题项')
    expect(prompt30Zh).toContain('未展开')
    const prompt30En = buildFinalizationRepairTask(initialTask, 'en-US', thirtyInvalid, 1, err30).messages.at(-1)!.content
    expect(prompt30En).not.toContain('fix only the listed issues')
    expect(prompt30En).toContain('remaining invalid')
  })

  it('空 evidence.text 与带偏移的不匹配引文修复提示不输出自相矛盾的 start/end 纠偏指引', () => {
    const f = makeOwnerFixture([])
    const initialTask: GenerationTask = {
      purpose: 'finalized-character-state',
      output: 'structured-data',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'user' },
      ],
    }

    const emptyQuoteJson = JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '' } }],
    })
    let emptyErr: Error | undefined
    try { parseFinalizedCharacterStateResponse(emptyQuoteJson, f.prepared.context) } catch (e) { emptyErr = e as Error }
    const emptyPromptZh = buildFinalizationRepairTask(initialTask, 'zh-CN', emptyQuoteJson, 1, emptyErr).messages.at(-1)!.content
    expect(emptyPromptZh).not.toContain('start/end 与精确原文片段不符')
    expect(emptyPromptZh).toContain('省略 start/end')

    const badOffsetJson = JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { start: 0, end: 5, text: '改写过的假句子' } }],
    })
    let offsetErr: Error | undefined
    try { parseFinalizedCharacterStateResponse(badOffsetJson, f.prepared.context) } catch (e) { offsetErr = e as Error }
    const offsetPromptZh = buildFinalizationRepairTask(initialTask, 'zh-CN', badOffsetJson, 1, offsetErr).messages.at(-1)!.content
    expect(offsetPromptZh).not.toContain('start/end 与精确原文片段不符')
    expect(offsetPromptZh).toContain('原文中找不到逐字匹配')
    expect(offsetPromptZh).toContain('省略 start/end')
  })

  it('buildFinalizationRepairTask 对 5 类 field-invalid 给出精准中英双语修复指引，英文路径零汉字', () => {
    const f = makeOwnerFixture([])
    const initialTask: GenerationTask = {
      purpose: 'finalized-character-state',
      output: 'structured-data',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'user' },
      ],
    }
    const quote = '林岚冷声说：\u3000「快把银票交出来……」'
    const cases: Array<{
      label: string
      payload: unknown
      zhMustContain: string[]
      enMustContain: string[]
      zhMustNotContain?: string[]
      enMustNotContain?: string[]
    }> = [
      {
        label: 'unknown-state-field',
        payload: {
          updates: [{ characterId: 'char-lin', currentState: { location: '北塔', keyItemsDelta: [{ op: 'acquire', item: '银票' }] }, evidence: { text: quote } }],
        },
        zhMustContain: ['currentState.keyItemsDelta', 'location / powerLevel / physicalState / mentalState / keyItems / recentEvents', 'updates[0] 顶层'],
        enMustContain: ['currentState.keyItemsDelta', 'location, powerLevel, physicalState, mentalState, keyItems, and recentEvents', 'top level of updates[0]'],
      },
      {
        label: 'unknown-update-field',
        payload: {
          updates: [{ characterId: 'char-lin', aliases: ['阿岚'], currentState: { location: '北塔' }, evidence: { text: quote } }],
        },
        zhMustContain: ['updates[0].aliases', '删除不支持的多余字段'],
        enMustContain: ['updates[0].aliases', 'remove unsupported extra keys'],
      },
      {
        label: 'nested-flat-conflict',
        payload: {
          updates: [{ characterId: 'char-lin', currentState: { location: '南门' }, location: '北塔', evidence: { text: quote } }],
        },
        zhMustContain: ['currentState.location', '只保留 currentState 内的唯一字段值', '删去顶层重复字段'],
        enMustContain: ['currentState.location', 'keep only one value inside currentState', 'remove the duplicate top-level field'],
      },
      {
        label: 'identity-alias-conflict',
        payload: {
          updates: [{ character_id: 'char-lin', id: 'char-zhou', currentState: { location: '北塔' }, evidence: { text: quote } }],
        },
        zhMustContain: ['updates[0].characterId', '只保留一个', 'characterId'],
        enMustContain: ['updates[0].characterId', 'keep only one exact characterId'],
      },
      {
        label: 'consume-numeric-detail',
        payload: {
          updates: [{ characterId: 'char-lin', keyItemsDelta: [{ op: 'consume', item: '银票', detail: 2 }], evidence: { text: quote } }],
        },
        zhMustContain: ['keyItemsDelta[0].detail', 'quantity', 'delta', '不要把消耗数量写进 detail 或 unit'],
        enMustContain: ['keyItemsDelta[0].detail', 'quantity or delta', 'instead of putting a number in detail or unit'],
      },
      {
        label: 'consume-numeric-unit',
        payload: {
          updates: [{ characterId: 'char-lin', keyItemsDelta: [{ op: 'consume', item: '丹药', unit: '２枚' }], evidence: { text: quote } }],
        },
        zhMustContain: ['keyItemsDelta[0].unit', 'quantity', 'delta', 'detail 或 unit'],
        enMustContain: ['keyItemsDelta[0].unit', 'quantity or delta', 'detail or unit'],
      },
      {
        label: 'invalid-unit',
        payload: {
          updates: [{ characterId: 'char-lin', keyItemsDelta: [{ op: 'acquire', item: '银票', quantity: 5, unit: '123两' }], evidence: { text: quote } }],
        },
        zhMustContain: ['keyItemsDelta[0].unit', '纯单位'],
        enMustContain: ['keyItemsDelta[0].unit', 'plain unit'],
      },
      {
        label: 'blank-numeric-string',
        payload: {
          updates: [{ characterId: 'char-lin', keyItemsDelta: [{ op: 'consume', item: '银票', delta: ' ', unit: '两' }], evidence: { text: quote } }],
        },
        zhMustContain: ['keyItemsDelta[0].delta', '不留空数字串'],
        enMustContain: ['keyItemsDelta[0].delta', 'never leave a blank numeric string'],
      },
      {
        label: 'remove-with-string-quantity',
        payload: {
          updates: [{ characterId: 'char-lin', keyItemsDelta: [{ op: 'remove', item: '银票', quantity: '2' }], evidence: { text: quote } }],
        },
        zhMustContain: ['keyItemsDelta[0].op', 'remove/lose/drop', '"consume"', 'quantity/delta', '整项移除'],
        enMustContain: ['keyItemsDelta[0].op', 'remove/lose/drop', '"consume"', 'quantity/delta', 'full item removal'],
        zhMustNotContain: ['至多 6 位小数'],
        enMustNotContain: ['at most 6 decimal places'],
      },
      {
        label: 'remove-with-fullwidth-numeric-detail',
        payload: {
          updates: [{ characterId: 'char-lin', keyItemsDelta: [{ op: 'remove', item: '银票', detail: '２两' }], evidence: { text: quote } }],
        },
        zhMustContain: ['keyItemsDelta[0].detail', 'remove/lose/drop', '"consume"', 'quantity/delta', '整项移除'],
        enMustContain: ['keyItemsDelta[0].detail', 'remove/lose/drop', '"consume"', 'quantity/delta', 'full item removal'],
      },
      {
        label: 'lose-drop-with-quantity',
        payload: {
          updates: [{ characterId: 'char-lin', keyItemsDelta: [{ op: 'lose', item: '银票', quantity: 2 }], evidence: { text: quote } }],
        },
        zhMustContain: ['keyItemsDelta[0].op', 'lose/drop', '"consume"', 'quantity/delta', '整项移除'],
        enMustContain: ['keyItemsDelta[0].op', 'lose/drop', '"consume"', 'quantity/delta', 'full item removal'],
        zhMustNotContain: ['至多 6 位小数'],
        enMustNotContain: ['at most 6 decimal places'],
      },
      {
        label: 'lose-drop-with-numeric-detail',
        payload: {
          updates: [{ characterId: 'char-lin', keyItemsDelta: [{ op: 'drop', item: '银票', detail: '2两' }], evidence: { text: quote } }],
        },
        zhMustContain: ['keyItemsDelta[0].detail', 'lose/drop', '"consume"', 'quantity/delta', '整项移除'],
        enMustContain: ['keyItemsDelta[0].detail', 'lose/drop', '"consume"', 'quantity/delta', 'full item removal'],
      },
      {
        label: 'lose-drop-with-numeric-unit',
        payload: {
          updates: [{ characterId: 'char-lin', keyItemsDelta: [{ op: 'lose', item: '回春丹', unit: '颗（2）' }], evidence: { text: quote } }],
        },
        zhMustContain: ['keyItemsDelta[0].unit', 'lose/drop', '"consume"', 'quantity/delta'],
        enMustContain: ['keyItemsDelta[0].unit', 'lose/drop', '"consume"', 'quantity/delta'],
      },
      {
        label: 'key-items-delta-unknown-field',
        payload: {
          updates: [{ characterId: 'char-lin', keyItemsDelta: [{ op: 'consume', item: '银票', count: 2 }], evidence: { text: quote } }],
        },
        zhMustContain: ['keyItemsDelta[0].count', '移除未知字段', 'op / item / detail / quantity / delta / unit'],
        enMustContain: ['keyItemsDelta[0].count', 'remove unknown fields', 'op, item, detail, quantity, delta, and unit'],
      },
    ]

    for (const item of cases) {
      const json = JSON.stringify(item.payload)
      let err: Error | undefined
      try { parseFinalizedCharacterStateResponse(json, f.prepared.context) } catch (e) { err = e as Error }
      expect(err, item.label).toBeDefined()
      const zhPrompt = buildFinalizationRepairTask(initialTask, 'zh-CN', json, 1, err).messages.at(-1)!.content
      for (const token of item.zhMustContain) expect(zhPrompt, `${item.label} zh`).toContain(token)
      for (const token of item.zhMustNotContain ?? []) expect(zhPrompt, `${item.label} zh exclude`).not.toContain(token)
      const enPrompt = buildFinalizationRepairTask(initialTask, 'en-US', json, 1, err).messages.at(-1)!.content
      for (const token of item.enMustContain) expect(enPrompt, `${item.label} en`).toContain(token)
      for (const token of item.enMustNotContain ?? []) expect(enPrompt, `${item.label} en exclude`).not.toContain(token)
      expect(enPrompt, `${item.label} en zero Han`).not.toMatch(/\p{Script=Han}/u)
    }
  })

  it('英文修复提示过滤 characterId 中的汉字，且未知中文键被过滤时不重复拼接 target', () => {
    const f = makeOwnerFixture([])
    const initialTask: GenerationTask = {
      purpose: 'finalized-character-state',
      output: 'structured-data',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'user' },
      ],
    }
    const quote = '林岚冷声说：\u3000「快把银票交出来……」'

    const hanIdPayload = JSON.stringify({
      updates: [{ characterId: '林岚', currentState: { location: { bad: true } }, evidence: { text: quote } }],
    })
    let hanIdErr: Error | undefined
    try { parseFinalizedCharacterStateResponse(hanIdPayload, f.prepared.context) } catch (e) { hanIdErr = e as Error }
    expect(hanIdErr).toBeDefined()
    const hanIdPrompt = buildFinalizationRepairTask(initialTask, 'en-US', hanIdPayload, 1, hanIdErr).messages.at(-1)!.content
    expect(hanIdPrompt).toContain('updates[0].currentState.location (updates[0])')
    expect(hanIdPrompt).not.toMatch(/\p{Script=Han}/u)

    const hanFieldPayload = JSON.stringify({
      updates: [{ characterId: 'char-lin', 心情: '警惕', currentState: { location: '北塔' }, evidence: { text: quote } }],
    })
    let hanFieldErr: Error | undefined
    try { parseFinalizedCharacterStateResponse(hanFieldPayload, f.prepared.context) } catch (e) { hanFieldErr = e as Error }
    expect(hanFieldErr).toBeDefined()
    const hanFieldPrompt = buildFinalizationRepairTask(initialTask, 'en-US', hanFieldPayload, 1, hanFieldErr).messages.at(-1)!.content
    expect(hanFieldPrompt).toContain('updates[0] (char-lin) is not a supported top-level update field')
    expect(hanFieldPrompt).not.toContain('updates[0] (char-lin) (updates[0] (char-lin))')
    expect(hanFieldPrompt).not.toMatch(/\p{Script=Han}/u)
  })

  it('存量升级历史已封存产物与待审提议只读重放兼容未知键与顶层 updatedAtChapter，同时新运行首次提交仍严格拒收', async () => {
    const cleanReply = JSON.stringify({
      updates: [
        {
          characterId: 'char-lin',
          name: '林岚',
          currentState: { recentEvents: '逼问银票' },
          evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
        },
        {
          name: '黑衣人',
          currentState: { recentEvents: '守在北塔门前' },
          evidence: { text: '周研握紧长剑守在北塔门前。' },
        },
      ],
    })
    const legacyReplyWithExtraKeys = JSON.stringify({
      updates: [
        {
          characterId: 'char-lin',
          name: '林岚',
          aliases: ['阿岚'],
          role: 'protagonist',
          updatedAtChapter: 99,
          currentState: { recentEvents: '逼问银票', mood: '警惕' },
          evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
        },
        {
          name: '黑衣人',
          aliases: ['影卫'],
          currentState: { recentEvents: '守在北塔门前' },
          evidence: { text: '周研握紧长剑守在北塔门前。' },
        },
      ],
    })
    const f = makeOwnerFixture(['第一章剧情要点：林岚在北塔门前逼问银票。', cleanReply, legacyReplyWithExtraKeys, legacyReplyWithExtraKeys])
    const notesSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
    const cardsSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }

    const notesHandle = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' }).view.handle
    const notesExec = await f.owner.executeFinalizationGeneration({ handle: notesHandle })
    const notesArtifact = notesExec.run.artifacts.at(-1)!
    f.owner.commitFinalizationGeneration({
      handle: notesHandle,
      artifact: { artifactId: notesArtifact.artifactId, revision: notesArtifact.revision, textHash: notesArtifact.textHash },
    })

    const cardsHandle = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' }).view.handle
    const cardsExec = await f.owner.executeFinalizationGeneration({ handle: cardsHandle })
    const cardsArtifact = cardsExec.run.artifacts.at(-1)!
    const cardsReceipt = f.owner.commitFinalizationGeneration({
      handle: cardsHandle,
      artifact: { artifactId: cardsArtifact.artifactId, revision: cardsArtifact.revision, textHash: cardsArtifact.textHash },
    })
    expect(cardsReceipt.stepKey === 'character_cards' && cardsReceipt.proposalBatchId).toBeTruthy()
    const oldBatchId = cardsReceipt.stepKey === 'character_cards' ? cardsReceipt.proposalBatchId! : ''

    const legacyHash = textHash(legacyReplyWithExtraKeys)
    const oldAttemptRow = f.db.prepare('SELECT attempt_id, usage_receipt_json FROM generation_attempts WHERE run_id=?').get(cardsHandle.runId) as {
      attempt_id: string
      usage_receipt_json: string
    }
    f.db.prepare("UPDATE generation_artifacts SET artifact_json=json_set(artifact_json,'$.text',?,'$.textHash',?) WHERE artifact_id=?")
      .run(legacyReplyWithExtraKeys, legacyHash, cardsArtifact.artifactId)

    const oldProposalRow = f.db.prepare('SELECT source_key, raw_value FROM character_identity_proposals WHERE proposal_id=?').get(oldBatchId) as {
      source_key: string
      raw_value: string
    }
    const oldEnvelope = JSON.parse(oldProposalRow.raw_value) as {
      proof: { items: Array<{ rawValue: { rawValue: unknown } }>; sourceHash: string }
      batch: { proposalBatchId: string; source: { kind: 'finalized-generation'; handle: unknown; artifact: { artifactId: string; revision: number; textHash: string } }; items: Array<{ rawValue: { rawValue: unknown } }> }
    }
    const legacyUnresolvedInput = (JSON.parse(legacyReplyWithExtraKeys) as { updates: unknown[] }).updates[1]
    oldEnvelope.batch.source.artifact.textHash = legacyHash
    oldEnvelope.proof.items[0]!.rawValue.rawValue = legacyUnresolvedInput
    oldEnvelope.batch.items[0]!.rawValue.rawValue = legacyUnresolvedInput
    oldEnvelope.proof.sourceHash = textHash(JSON.stringify([oldEnvelope.batch.source, oldEnvelope.proof.items]))
    const newBatchId = `cpb:${textHash(JSON.stringify(['proj-1642', oldEnvelope.batch.source]))}`
    oldEnvelope.batch.proposalBatchId = newBatchId
    const newProposalRaw = JSON.stringify(oldEnvelope)
    f.db.prepare('DELETE FROM character_identity_proposals WHERE proposal_id=?').run(oldBatchId)
    f.db.prepare('INSERT INTO character_identity_proposals(proposal_id,owner_character_id,source_key,source_hash,raw_value,candidate_ids_json) VALUES(?,NULL,?,?,?,?)')
      .run(newBatchId, oldProposalRow.source_key, textHash(newProposalRaw), newProposalRaw, '[]')

    const usage = JSON.parse(oldAttemptRow.usage_receipt_json) as {
      finalizationEffect: {
        artifact: { textHash: string }
        receipt: { proposalBatchId?: string; unresolved?: Array<{ rawValue: unknown }> }
        receiptHash: string
      }
    }
    usage.finalizationEffect.artifact.textHash = legacyHash
    usage.finalizationEffect.receipt.proposalBatchId = newBatchId
    usage.finalizationEffect.receipt.unresolved![0]!.rawValue = legacyUnresolvedInput
    usage.finalizationEffect.receiptHash = textHash(JSON.stringify(usage.finalizationEffect.receipt))
    f.db.prepare('UPDATE generation_attempts SET usage_receipt_json=? WHERE attempt_id=?')
      .run(JSON.stringify(usage), oldAttemptRow.attempt_id)

    const reopened = f.reopen()
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db)).immediate()
    const readCards = reopened.readFinalizationGeneration({ slot: cardsSlot })
    expect(readCards?.effect?.stepKey).toBe('character_cards')
    const pendingList = reopened.characterProposals.listPendingFinalized()
    expect(pendingList).toHaveLength(1)
    expect(pendingList[0]!.proposalBatchId).toBe(newBatchId)
    const pendingBatch = reopened.characterProposals.readPendingFinalized(newBatchId)
    expect(pendingBatch.items.map(item => item.fields.name)).toEqual(['黑衣人'])
    const approved = reopened.characterProposals.approve({
      proposalBatchId: newBatchId,
      expectedRevision: pendingBatch.revision,
      operationId: 'op-approve-legacy-proposal',
      selections: [{ selectionKey: pendingBatch.items[0]!.selectionKey, action: 'create' }],
    })
    expect(approved.created).toHaveLength(1)

    const notesRefresh = reopened.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic', refreshMode: true })
    expect(notesRefresh.view.handle.runId).toBeTruthy()
    const cardsRefresh = reopened.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic', refreshMode: true })
    expect(cardsRefresh.view.handle.runId).toBeTruthy()

    const strictRefreshExec = await reopened.executeFinalizationGeneration({ handle: cardsRefresh.view.handle })
    const strictArtifact = strictRefreshExec.run.artifacts.at(-1)!
    expect(() => reopened.commitFinalizationGeneration({
      handle: cardsRefresh.view.handle,
      artifact: { artifactId: strictArtifact.artifactId, revision: strictArtifact.revision, textHash: strictArtifact.textHash },
    })).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => reopened.characterProposals.stage({
      kind: 'finalized-generation',
      handle: cardsRefresh.view.handle,
      artifact: { artifactId: strictArtifact.artifactId, revision: strictArtifact.revision, textHash: strictArtifact.textHash },
    })).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
  })

  it('老书历史封存按持久化 sourceHash 还原旧语义（顶层 location、id 别名、已批准态与 DUPLICATE_ID），且防篡改与新运行严格拒收不变', async () => {
    const cleanReply = JSON.stringify({
      updates: [
        {
          characterId: 'char-lin',
          name: '林岚',
          currentState: { recentEvents: '逼问银票' },
          evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
        },
        {
          name: '黑衣人',
          currentState: { recentEvents: '守在北塔门前' },
          evidence: { text: '周研握紧长剑守在北塔门前。' },
        },
      ],
    })
    const duplicateStrictReply = JSON.stringify({
      updates: [
        {
          characterId: 'char-lin',
          currentState: { location: '南门' },
          evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
        },
        {
          id: 'char-lin',
          name: '黑衣人',
          currentState: { location: '北塔' },
          evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
        },
      ],
    })

    const scenarioCases: Array<{
      name: string
      legacyReply: string
      approveBeforeUpgrade: boolean
      expectedUnresolvedReason: 'name-only'
      expectedCurrentState: Record<string, string>
      expectedUnresolvedKeyItemsDelta?: unknown[]
    }> = [
      {
        name: 'top-level-location-pending',
        legacyReply: JSON.stringify({
          updates: [
            {
              characterId: 'char-lin',
              currentState: { recentEvents: '逼问银票' },
              evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
            },
            {
              name: '黑衣人',
              location: '北塔门前',
              currentState: { recentEvents: '守在北塔门前' },
              evidence: { text: '周研握紧长剑守在北塔门前。' },
            },
          ],
        }),
        approveBeforeUpgrade: false,
        expectedUnresolvedReason: 'name-only',
        expectedCurrentState: { recentEvents: '守在北塔门前' },
      },
      {
        name: 'top-level-location-already-approved',
        legacyReply: JSON.stringify({
          updates: [
            {
              characterId: 'char-lin',
              currentState: { recentEvents: '逼问银票' },
              evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
            },
            {
              name: '黑衣人',
              location: '北塔门前',
              currentState: { recentEvents: '守在北塔门前' },
              evidence: { text: '周研握紧长剑守在北塔门前。' },
            },
          ],
        }),
        approveBeforeUpgrade: true,
        expectedUnresolvedReason: 'name-only',
        expectedCurrentState: { recentEvents: '守在北塔门前' },
      },
      {
        name: 'unresolved-id-alias-pending',
        legacyReply: JSON.stringify({
          updates: [
            {
              characterId: 'char-lin',
              currentState: { recentEvents: '逼问银票' },
              evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
            },
            {
              id: 'npc_1',
              name: '黑衣人',
              currentState: { recentEvents: '守在北塔门前' },
              evidence: { text: '周研握紧长剑守在北塔门前。' },
            },
          ],
        }),
        approveBeforeUpgrade: false,
        expectedUnresolvedReason: 'name-only',
        expectedCurrentState: { recentEvents: '守在北塔门前' },
      },
      {
        name: 'empty-character-id-with-bound-id-alias',
        legacyReply: JSON.stringify({
          updates: [
            {
              characterId: 'char-lin',
              currentState: { recentEvents: '逼问银票' },
              evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
            },
            {
              characterId: '',
              id: 'char-lin',
              name: '黑衣人',
              currentState: { recentEvents: '守在北塔门前' },
              evidence: { text: '周研握紧长剑守在北塔门前。' },
            },
          ],
        }),
        approveBeforeUpgrade: false,
        expectedUnresolvedReason: 'name-only',
        expectedCurrentState: { recentEvents: '守在北塔门前' },
      },
      {
        name: 'conflicting-bound-id-duplicate-id',
        legacyReply: duplicateStrictReply,
        approveBeforeUpgrade: false,
        expectedUnresolvedReason: 'name-only',
        expectedCurrentState: { location: '北塔' },
      },
      {
        name: 'legacy-whitespace-exact-offset-evidence',
        legacyReply: JSON.stringify({
          updates: [
            {
              characterId: 'char-lin',
              currentState: { recentEvents: '逼问银票' },
              evidence: { start: PROSE.indexOf('\u3000'), end: PROSE.indexOf('\u3000') + 1, text: '\u3000' },
            },
            {
              name: '黑衣人',
              currentState: { location: '北塔' },
              evidence: { start: PROSE.indexOf('\n'), end: PROSE.indexOf('\n') + 1, text: '\n' },
            },
          ],
        }),
        approveBeforeUpgrade: false,
        expectedUnresolvedReason: 'name-only',
        expectedCurrentState: { location: '北塔' },
      },
      {
        name: 'legacy-whitespace-unique-no-offset-evidence',
        legacyReply: JSON.stringify({
          updates: [
            {
              characterId: 'char-lin',
              currentState: { recentEvents: '逼问银票' },
              evidence: { text: '\u3000' },
            },
            {
              name: '黑衣人',
              currentState: { location: '北塔' },
              evidence: { text: '\n' },
            },
          ],
        }),
        approveBeforeUpgrade: false,
        expectedUnresolvedReason: 'name-only',
        expectedCurrentState: { location: '北塔' },
      },
      {
        name: 'legacy-fullwidth-unit-sealed',
        legacyReply: JSON.stringify({
          updates: [
            {
              characterId: 'char-lin',
              currentState: { recentEvents: '逼问银票' },
              keyItemsDelta: [
                { op: 'acquire', item: '银票', quantity: 5, unit: '２两' },
                { op: 'remove', item: '丹药', unit: '２枚' },
              ],
              evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
            },
            {
              name: '黑衣人',
              currentState: { recentEvents: '守在北塔门前' },
              keyItemsDelta: [
                { op: 'consume', item: '丹药', unit: '２枚' },
                { op: 'update', item: '灵石', quantity: 10, unit: '品２' },
              ],
              evidence: { text: '周研握紧长剑守在北塔门前。' },
            },
          ],
        }),
        approveBeforeUpgrade: false,
        expectedUnresolvedReason: 'name-only',
        expectedCurrentState: { recentEvents: '守在北塔门前' },
        expectedUnresolvedKeyItemsDelta: [
          { op: 'consume', item: '丹药', unit: '２枚' },
          { op: 'update', item: '灵石', quantity: 10, unit: '品２' },
        ],
      },
      {
        name: 'legacy-fullwidth-unit-proposal-source-hash',
        legacyReply: JSON.stringify({
          updates: [
            {
              characterId: 'char-lin',
              currentState: { recentEvents: '逼问银票' },
              evidence: { text: '林岚冷声说：\u3000「快把银票交出来……」' },
            },
            {
              name: '黑衣人',
              currentState: { recentEvents: '守在北塔门前' },
              keyItemsDelta: [{ op: 'acquire', item: '灵石', unit: '品２' }],
              evidence: { text: '周研握紧长剑守在北塔门前。' },
            },
          ],
        }),
        approveBeforeUpgrade: false,
        expectedUnresolvedReason: 'name-only',
        expectedCurrentState: { recentEvents: '守在北塔门前' },
        expectedUnresolvedKeyItemsDelta: [{ op: 'acquire', item: '灵石', unit: '品２' }],
      },
    ]

    for (const scenario of scenarioCases) {
      const isLegacyWhitespaceScenario = scenario.name === 'legacy-whitespace-exact-offset-evidence'
        || scenario.name === 'legacy-whitespace-unique-no-offset-evidence'
      const isLegacyFullwidthUnitStrictReject = scenario.name === 'legacy-fullwidth-unit-sealed'
      const strictReplyForRefresh = isLegacyWhitespaceScenario || isLegacyFullwidthUnitStrictReject ? scenario.legacyReply : duplicateStrictReply
      const f = makeOwnerFixture(['第一章要点：北塔对峙。', cleanReply, strictReplyForRefresh, strictReplyForRefresh])
      const notesSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'chapter_notes' }
      const cardsSlot: FinalizationGenerationSlot = { source: f.prepared.context.source, stepKey: 'character_cards' }

      const notesHandle = f.owner.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic' }).view.handle
      const notesExec = await f.owner.executeFinalizationGeneration({ handle: notesHandle })
      const notesArtifact = notesExec.run.artifacts.at(-1)!
      f.owner.commitFinalizationGeneration({
        handle: notesHandle,
        artifact: { artifactId: notesArtifact.artifactId, revision: notesArtifact.revision, textHash: notesArtifact.textHash },
      })

      const cardsHandle = f.owner.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic' }).view.handle
      const cardsExec = await f.owner.executeFinalizationGeneration({ handle: cardsHandle })
      const cardsArtifact = cardsExec.run.artifacts.at(-1)!
      const cardsReceipt = f.owner.commitFinalizationGeneration({
        handle: cardsHandle,
        artifact: { artifactId: cardsArtifact.artifactId, revision: cardsArtifact.revision, textHash: cardsArtifact.textHash },
      })
      expect(cardsReceipt.stepKey === 'character_cards' && cardsReceipt.proposalBatchId, scenario.name).toBeTruthy()
      const oldBatchId = cardsReceipt.stepKey === 'character_cards' ? cardsReceipt.proposalBatchId! : ''

      if (scenario.approveBeforeUpgrade) {
        f.db.transaction(() => refreshCharacterIdentityProjection(f.db)).immediate()
        const beforeUpgradeBatch = f.owner.characterProposals.readPendingFinalized(oldBatchId)
        f.owner.characterProposals.approve({
          proposalBatchId: oldBatchId,
          expectedRevision: beforeUpgradeBatch.revision,
          operationId: `op-pre-approve-${scenario.name}`,
          selections: [{ selectionKey: beforeUpgradeBatch.items[0]!.selectionKey, action: 'create' }],
        })
      }

      const legacyParsed = parseFinalizedCharacterStateResponse(scenario.legacyReply, f.prepared.context, { legacySealedReplay: true })
      expect(legacyParsed.unresolved, scenario.name).toHaveLength(1)
      expect(legacyParsed.unresolved[0]!.reason, scenario.name).toBe(scenario.expectedUnresolvedReason)
      expect(legacyParsed.unresolved[0]!.currentState, scenario.name).toEqual(scenario.expectedCurrentState)

      const legacyHash = textHash(scenario.legacyReply)
      const oldAttemptRow = f.db.prepare('SELECT attempt_id, usage_receipt_json FROM generation_attempts WHERE run_id=?').get(cardsHandle.runId) as {
        attempt_id: string
        usage_receipt_json: string
      }
      f.db.prepare("UPDATE generation_artifacts SET artifact_json=json_set(artifact_json,'$.text',?,'$.textHash',?) WHERE artifact_id=?")
        .run(scenario.legacyReply, legacyHash, cardsArtifact.artifactId)

      const oldProposalRow = f.db.prepare('SELECT source_key, raw_value FROM character_identity_proposals WHERE proposal_id=?').get(oldBatchId) as {
        source_key: string
        raw_value: string
      }
      const oldEnvelope = JSON.parse(oldProposalRow.raw_value) as {
        proof: { items: Array<{ selectionKey: string; sourceId: string; fields: Record<string, unknown>; relationships: unknown[]; rawValue: unknown }>; sourceHash: string }
        batch: {
          proposalBatchId: string
          source: { kind: 'finalized-generation'; handle: unknown; artifact: { artifactId: string; revision: number; textHash: string } }
          items: Array<{ selectionKey: string; sourceId: string; fields: Record<string, unknown>; relationships: unknown[]; rawValue: unknown }>
        }
      }
      const legacyUnresolved = legacyParsed.unresolved[0]!
      oldEnvelope.batch.source.artifact.textHash = legacyHash
      oldEnvelope.proof.items[0]!.rawValue = structuredClone(legacyUnresolved)
      oldEnvelope.batch.items[0]!.rawValue = structuredClone(legacyUnresolved)
      oldEnvelope.proof.sourceHash = textHash(JSON.stringify([oldEnvelope.batch.source, oldEnvelope.proof.items]))
      const newBatchId = `cpb:${textHash(JSON.stringify(['proj-1642', oldEnvelope.batch.source]))}`
      oldEnvelope.batch.proposalBatchId = newBatchId
      const newProposalRaw = JSON.stringify(oldEnvelope)
      f.db.prepare('DELETE FROM character_identity_proposals WHERE proposal_id=?').run(oldBatchId)
      f.db.prepare('INSERT INTO character_identity_proposals(proposal_id,owner_character_id,source_key,source_hash,raw_value,candidate_ids_json) VALUES(?,NULL,?,?,?,?)')
        .run(newBatchId, oldProposalRow.source_key, textHash(newProposalRaw), newProposalRaw, '[]')

      const usage = JSON.parse(oldAttemptRow.usage_receipt_json) as {
        finalizationEffect: {
          artifact: { textHash: string }
          receipt: { proposalBatchId?: string; unresolved?: unknown[] }
          receiptHash: string
        }
      }
      usage.finalizationEffect.artifact.textHash = legacyHash
      usage.finalizationEffect.receipt.proposalBatchId = newBatchId
      usage.finalizationEffect.receipt.unresolved = [structuredClone(legacyUnresolved)]
      usage.finalizationEffect.receiptHash = textHash(JSON.stringify(usage.finalizationEffect.receipt))
      f.db.prepare('UPDATE generation_attempts SET usage_receipt_json=? WHERE attempt_id=?')
        .run(JSON.stringify(usage), oldAttemptRow.attempt_id)

      const reopened = f.reopen()
      f.db.transaction(() => refreshCharacterIdentityProjection(f.db)).immediate()

      const readCards = reopened.readFinalizationGeneration({ slot: cardsSlot })
      expect(readCards?.effect?.stepKey, scenario.name).toBe('character_cards')

      if (!scenario.approveBeforeUpgrade) {
        const pendingList = reopened.characterProposals.listPendingFinalized()
        expect(pendingList, scenario.name).toHaveLength(1)
        expect(pendingList[0]!.proposalBatchId, scenario.name).toBe(newBatchId)
        const pendingBatch = reopened.characterProposals.readPendingFinalized(newBatchId)
        expect((pendingBatch.items[0]!.rawValue as { currentState: Record<string, string>; reason: string; keyItemsDelta?: unknown[] }), scenario.name).toMatchObject({
          currentState: scenario.expectedCurrentState,
          reason: scenario.expectedUnresolvedReason,
          ...(scenario.expectedUnresolvedKeyItemsDelta ? { keyItemsDelta: scenario.expectedUnresolvedKeyItemsDelta } : {}),
        })
        const approved = reopened.characterProposals.approve({
          proposalBatchId: newBatchId,
          expectedRevision: pendingBatch.revision,
          operationId: `op-approve-${scenario.name}`,
          selections: [{ selectionKey: pendingBatch.items[0]!.selectionKey, action: 'create' }],
        })
        expect(approved.created, scenario.name).toHaveLength(1)
      }

      const notesRefresh = reopened.beginFinalizationGeneration({ slot: notesSlot, modelId: 'synthetic', refreshMode: true })
      expect(notesRefresh.view.handle.runId, scenario.name).toBeTruthy()
      const cardsRefresh = reopened.beginFinalizationGeneration({ slot: cardsSlot, modelId: 'synthetic', refreshMode: true })
      expect(cardsRefresh.view.handle.runId, scenario.name).toBeTruthy()

      if (scenario.name === 'conflicting-bound-id-duplicate-id' || isLegacyWhitespaceScenario || isLegacyFullwidthUnitStrictReject) {
        const expectedCode = isLegacyWhitespaceScenario
          ? 'FINALIZED_CHARACTER_EVIDENCE_INVALID'
          : isLegacyFullwidthUnitStrictReject
            ? 'FINALIZED_CHARACTER_FIELD_INVALID'
            : 'FINALIZED_CHARACTER_DUPLICATE_ID'
        const strictRefreshExec = await reopened.executeFinalizationGeneration({ handle: cardsRefresh.view.handle })
        const strictArtifact = strictRefreshExec.run.artifacts.at(-1)!
        expect(() => reopened.commitFinalizationGeneration({
          handle: cardsRefresh.view.handle,
          artifact: { artifactId: strictArtifact.artifactId, revision: strictArtifact.revision, textHash: strictArtifact.textHash },
        })).toThrow(expectedCode)
        expect(() => reopened.characterProposals.stage({
          kind: 'finalized-generation',
          handle: cardsRefresh.view.handle,
          artifact: { artifactId: strictArtifact.artifactId, revision: strictArtifact.revision, textHash: strictArtifact.textHash },
        })).toThrow(expectedCode)
      }

      if (scenario.name === 'top-level-location-pending' || scenario.name === 'legacy-fullwidth-unit-proposal-source-hash') {
        const tampered = JSON.parse(newProposalRaw) as typeof oldEnvelope
        ;(tampered.proof.items[0]!.rawValue as { currentState: Record<string, string> }).currentState.recentEvents = '被篡改事件'
        tampered.proof.sourceHash = textHash(JSON.stringify([tampered.batch.source, tampered.proof.items]))
        const tamperedRaw = JSON.stringify(tampered)
        f.db.prepare('UPDATE character_identity_proposals SET source_hash=?, raw_value=? WHERE proposal_id=?')
          .run(textHash(tamperedRaw), tamperedRaw, newBatchId)
        expect(() => reopened.readFinalizationGeneration({ slot: cardsSlot })).toThrow('CHARACTER_PROPOSAL_SOURCE_CHANGED')
      }
    }
  })
})
