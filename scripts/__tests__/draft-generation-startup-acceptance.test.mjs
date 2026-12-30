import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { it, vi } from 'vitest'
vi.mock('playwright', () => ({ _electron: { launch: () => { throw new Error('UNIT_TEST_MUST_NOT_LAUNCH_ELECTRON') } } }))
import { assertShortOutlineRecovery, generate, installDraftAcceptanceProvider, plan, prepare } from '../draft-generation-startup-acceptance.mjs'
import { countDraftUnits, draftTargetUnitRange } from '../../src/shared/draft-units'

const hash = text => createHash('sha256').update(text).digest('hex')
const expected = { artifactId: 'outline-artifact', text: '先走到灯塔，再询问守塔人。', promptHash: hash('outline-input'),
  initialDraftTask: { purpose: 'chapter-draft', output: 'visible-text', messages: [
    { role: 'system', content: '原系统提示' }, { role: 'user', content: '原正文和细纲组合提示' },
  ] } }
const recovery = () => ({ attemptedPurposes: ['chapter-draft-short-outline', 'chapter-draft'], draftShortOutline: { structured: true, skipped: false,
  artifactIds: [expected.artifactId], completedOutput: expected.text, promptHash: expected.promptHash,
  initialDraftTask: structuredClone(expected.initialDraftTask),
  retry: { kind: 'unavailable' },
} })

it('启动验收按请求用途区分探测和规划，拒绝重复规划与无关请求', async () => {
  const previous = globalThis.fetch
  try {
    installDraftAcceptanceProvider(null, { syntheticKey: 'fixture', visibleText: '正文', outlineText: '规划', responseModes: ['outline', 'prose'], allowProbe: true })
    const send = (messages, extra = {}) => globalThis.fetch('https://api.openai.com/v1/chat/completions',
      { headers: { Authorization: 'Bearer fixture' }, body: JSON.stringify({ messages, ...extra }) })
    const probe = [{ role: 'user', content: 'The recorded inventory, entries, exits and movements are complete. Report holder0842.' }]
    const outline = [{ role: 'user', content: '只写短细纲。' }]
    const draft = [{ role: 'system', content: '只输出本章合成正文。' }, { role: 'user', content: '本章材料' }]
    for (const options of [{ reasoning_effort: 'low' }, {}]) {
      assert.match(await (await send(probe, options)).text(), /holder0842/)
    }
    assert.match(await (await send(outline)).text(), /规划/)
    await assert.rejects(send(outline), /UNEXPECTED_SYNTHETIC_DISPATCH/)
    await assert.rejects(send([{ role: 'user', content: '其他任务' }]), /UNEXPECTED_SYNTHETIC_DISPATCH/)
    await assert.rejects(send(probe), /UNEXPECTED_SYNTHETIC_DISPATCH/)
    assert.match(await (await send(draft)).text(), /正文/)
    assert.equal(globalThis.__draftAcceptance.unexpected, 3)
    assert.deepEqual(globalThis.__draftAcceptance.requests.map(request => request.messages), [outline, draft])
    assert.equal(globalThis.__draftAcceptance.probes, 2)
  } finally {
    globalThis.fetch = previous
    delete globalThis.__draftAcceptance
  }
})

it('reopen evidence rejects missing or changed persisted outline identity', () => {
  assertShortOutlineRecovery(recovery(), expected, true)
  for (const mutate of [
    value => { delete value.draftShortOutline },
    value => { value.draftShortOutline.retry = { kind: 'available', failedAttemptId: '' } },
    value => { value.draftShortOutline.artifactIds = ['replacement'] },
    value => { value.draftShortOutline.completedOutput += '新增计划' },
    value => { value.draftShortOutline.promptHash = hash('changed-input') },
    value => { value.attemptedPurposes.push('chapter-draft-short-outline') },
  ]) {
    const value = recovery(); mutate(value)
    assert.throws(() => assertShortOutlineRecovery(value, expected, true))
  }
})

it('prose execution consumes the exact recovered task and composes only the prose artifact on the same root', async () => {
  const previousWindow = globalThis.window
  const handle = { runId: 'run', rootActionId: 'original-root' }
  const prose = Array.from({ length: 80 }, (_, index) => `林岚数到第${index + 1}块青石，仍能看见灯塔上的微光。`).join('\n')
  let physicalRequests = 2
  const calls = []
  globalThis.window = { aiNovelAPI: { invoke: async (channel, ...args) => {
    calls.push(channel)
    if (channel === 'generation:execute') {
      assert.deepEqual(args[0].task, expected.initialDraftTask)
      assert.deepEqual(args[0].handle, handle)
      return { outcome: { finishReason: 'stop', receipt: { visibleArtifact: { artifactId: 'prose' } } }, run: { handle, ledger: { physicalRequests }, artifacts: [
        { artifactId: 'prose', status: 'completed', compositionEligible: true },
      ] } }
    }
    if (channel === 'generation:compose-visible') {
      assert.deepEqual(args.slice(0, 4), [handle, ['prose'], hash(prose), 'draft-visible-v1'])
      return { text: prose, textHash: hash(prose) }
    }
    assert.equal(channel, 'generation:read-context')
    return recovery()
  } } }
  try {
    const page = { evaluate: (callback, input) => callback(input) }
    assert.deepEqual(await generate(page, {}, { handle, expected, chapterNumber: 1 }), {
      handle, expectedCompositionHash: hash(prose), chapterNumber: 1, source: 'write',
    })
    assert.deepEqual(calls, ['generation:execute', 'generation:compose-visible', 'generation:read-context'])
    physicalRequests = 1
    await assert.rejects(generate(page, {}, { handle, expected, chapterNumber: 1 }))
  } finally { globalThis.window = previousWindow }
})

it('reopen evidence requires the original full draft task only after prose starts', () => {
  const before = recovery()
  before.attemptedPurposes.pop()
  delete before.draftShortOutline.initialDraftTask
  assertShortOutlineRecovery(before, expected, false)
  assert.throws(() => assertShortOutlineRecovery(before, expected, true))
  for (const mutate of [
    task => { task.messages[0].content += 'changed' },
    task => { task.messages[1].content += 'changed' },
    task => { task.reasoningStage = 'planning' },
  ]) {
    const value = recovery(); mutate(value.draftShortOutline.initialDraftTask)
    assert.throws(() => assertShortOutlineRecovery(value, expected, true))
  }
})

it('startup preparation consumes captured sources through production material and outline helpers', async () => {
  const previousWindow = globalThis.window
  const prepared = { preparationId: 'prepared-native-context', materialBudget: { inputTokens: 1_000_000 }, knowledgeSnapshot: { version: 2, passages: [
    { documentId: 'knowledge-native-id', chunkId: 'chunk-0', fileName: '灯塔.md', score: 1, text: '灯塔在北岸。' },
  ] }, selectedDrafts: [{ draftId: 7, chapterNumber: 1, version: 3, content: '林岚走到北岸。', contentHash: hash('林岚走到北岸。') }] }
  globalThis.window = { aiNovelAPI: { invoke: async channel => {
    assert.equal(channel, 'generation:prepare-draft-context')
    return prepared
  } } }
  try {
    const result = await prepare({ evaluate: (callback, input) => callback(input) },
      { projectId: 'project', leaseId: 'lease' }, 2, [7])
    assert.equal(result.selection.preparationId, prepared.preparationId)
    const decision = result.selection.materialDecision
    assert.equal(decision.promptHash, hash(result.sourcePrompt))
    assert.equal(decision.shortOutlinePromptHash, hash(result.outlineTask.messages[0].content))
    assert.equal(result.outlineTask.purpose, 'chapter-draft-short-outline')
    assert.ok(decision.included.some(item => item.sourceId === 'candidate:7' && item.revision === 3 && item.required))
    assert.ok(decision.included.some(item => item.sourceId === 'author:required'))
    assert.ok(decision.included.some(item => item.sourceId === 'kb:knowledge-native-id:chunk-0'))
    assert.ok(result.sourcePrompt.includes('林岚走到北岸。'))
    assert.ok(result.sourcePrompt.includes('灯塔在北岸。'))
    const planning = result.outlineTask.messages[0].content
    for (const fact of ['林岚走到北岸。', '灯塔在北岸。', '沿岸调查']) assert.ok(planning.includes(fact), fact)
    assert.ok(!planning.includes('合成中文正文'))
    const fixtureProse = Array.from({ length: 80 }, (_, index) => `林岚数到第${index + 1}块青石，仍能看见灯塔上的微光。`).join('\n')
    const target = Number(result.selection.authorInputs.find(input => input.id === 'draft:target-units').text)
    assert.ok(countDraftUnits(fixtureProse) <= draftTargetUnitRange(target).maximum, 'synthetic prose must pass the unchanged production length gate')
  } finally { globalThis.window = previousWindow }
})

it('启动验收将合成计划实际注入首稿', async () => {
  const handle = { runId: 'run' }
  const points = '- 沿岸调查。\n- 林岚沿北岸数过青石并观察灯塔。\n- 抵达能看见灯塔的位置。'
  const text = JSON.stringify({ items: points.split('\n') })
  const page = { evaluate: async (_, { channel }) => {
    if (channel === 'generation:begin') return { handle }
    if (channel === 'generation:execute') return { outcome: { finishReason: 'stop' },
      run: { artifacts: [{ artifactId: 'outline', status: 'completed', compositionEligible: false, text }] } }
    assert.equal(channel, 'generation:read-context')
    return { attemptedPurposes: ['chapter-draft-short-outline'], draftShortOutline: { structured: true, skipped: false,
      artifactIds: ['outline'], completedOutput: text, promptHash: hash('outline'), retry: { kind: 'unavailable' },
    } }
  } }
  const planned = await plan(page, {}, { selection: { chapterNumber: 1, materialDecision: { shortOutlinePromptHash: hash('outline') } },
    sourcePrompt: '合成正文任务', outlineTask: {} })
  const prompt = planned.expected.initialDraftTask.messages[1].content
  assert.ok(prompt.includes('合成正文任务'))
  assert.ok(prompt.includes(points))
})
