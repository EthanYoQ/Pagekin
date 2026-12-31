import assert from 'node:assert/strict'
import { afterEach, it } from 'vitest'
import { parseBlueprintContinuityCheck } from '../../../src/shared/blueprint-continuity-check.ts'
import { parseBlueprintRipplePatchResult } from '../../../src/shared/blueprint-ripple-patch.ts'
import { sanitizeCoverSvg } from '../../../src/shared/safe-cover-svg.ts'
import { parsePatchFieldOutcome } from '../../../src/services/workflows/commands/patch-field.command.ts'
import { FAKE_MODEL, startFakeModel, streamingProse } from '../fake-model.mjs'

let fake
afterEach(async () => { await fake?.close() })

async function writeProse() {
  const response = await fetch(`http://127.0.0.1:${fake.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${FAKE_MODEL.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: FAKE_MODEL.modelName, stream: true, messages: [{ role: 'user', content: '写第 3 章正文。' }] }),
  })
  const chunks = (await response.text()).split('\n\n')
    .filter(line => line.startsWith('data: {'))
    .flatMap(line => JSON.parse(line.slice('data: '.length)).choices)
  return { finish: chunks.map(choice => choice.finish_reason), text: chunks.map(choice => choice.delta.content ?? '').join('') }
}

it('failProse 之后流式正文也以 content_filter 结束', async () => {
  fake = await startFakeModel([])
  const chunks = streamingProse(2, 12)
  fake.streamProse({ chunks, intervalMs: 0 })
  fake.failProse()
  assert.deepEqual(await writeProse(), { finish: [null, null, 'content_filter'], text: chunks.join('') })
})

it('failProse(false) 恢复后流式正文照常以 stop 结束', async () => {
  fake = await startFakeModel([])
  const chunks = streamingProse(2, 12)
  fake.streamProse({ chunks, intervalMs: 0 })
  fake.failProse()
  fake.failProse(false)
  assert.deepEqual((await writeProse()).finish, [null, null, 'stop'])
})

async function embedWithoutKey() {
  const response = await fetch(`http://127.0.0.1:${fake.port}/v1/embeddings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'text-embedding-3-small', input: ['潮位'] }),
  })
  return response.status
}

it('acceptKeylessEmbeddings 只在打开期间接受不带 Key 的嵌入请求', async () => {
  fake = await startFakeModel([])
  const refusedBefore = await embedWithoutKey()
  fake.acceptKeylessEmbeddings()
  const accepted = await embedWithoutKey()
  fake.acceptKeylessEmbeddings(false)
  assert.deepEqual({ refusedBefore, accepted, refusedAfter: await embedWithoutKey(), authorizations: fake.embeddingAuthorizations },
    { refusedBefore: 403, accepted: 200, refusedAfter: 403, authorizations: [null] })
})

it('rejectContextLength 让对话请求回 400 上下文超长错误体，记成 context-length；关掉后照常回正文', async () => {
  fake = await startFakeModel([])
  fake.rejectContextLength()
  const response = await fetch(`http://127.0.0.1:${fake.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${FAKE_MODEL.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: FAKE_MODEL.modelName, stream: true, messages: [{ role: 'user', content: '写第 3 章正文。' }] }),
  })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error.message, /maximum context length is \d+ tokens/u)
  assert.deepEqual(fake.requests, ['context-length'])
  assert.deepEqual(fake.chats, [])
  fake.rejectContextLength(false)
  assert.deepEqual((await writeProse()).finish.at(-1), 'stop')
})

async function completeChat(prompt) {
  const response = await fetch(`http://127.0.0.1:${fake.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${FAKE_MODEL.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: FAKE_MODEL.modelName, stream: false, messages: [{ role: 'user', content: prompt }] }),
  })
  assert.equal(response.status, 200)
  return (await response.json()).choices[0].message.content
}

it('内置默认分类器为封面 Route A/B、蓝图联动微调、单栏局部微调与连续性/视角信息差校对返回合法结构，且 setScenarioRequestHandler 优先', async () => {
  fake = await startFakeModel([])

  const routeASvg = await completeChat('请创作一幅 viewBox="0 0 300 400" 的意象矢量封面。')
  assert.equal(sanitizeCoverSvg(routeASvg, 'route-a-full').ok, true)

  const routeBJson = JSON.parse(await completeChat('请为下面这部小说设计纸墨装帧简封方案。\n{"layout":"thread-bound","motifSvg":"<svg viewBox=\\"0 0 120 120\\"></svg>"}\nRules for motifSvg:'))
  assert.equal(routeBJson.tone, 'navy')
  assert.equal(routeBJson.layout, 'thread-bound')
  assert.equal(sanitizeCoverSvg(routeBJson.motifSvg, 'route-b-motif').ok, true)

  const reviewWithMotifMention = JSON.parse(await completeChat('请按 goalReviews 格式审稿，正文提到 motifSvg 字样。'))
  assert.ok(Array.isArray(reviewWithMotifMention.items) && Array.isArray(reviewWithMotifMention.goalReviews))

  const epistemicWithMotifMention = JSON.parse(await completeChat('你是长篇小说的连续性与视角信息差校对，文本提到 motifSvg。'))
  assert.deepEqual(epistemicWithMotifMention, { findings: [] })

  const rippleText = await completeChat('readOnlySeamAnchors 与 downstreamImpactWarning 规则\n{"range":{"startChapter":1,"endChapter":2}}')
  const rippleParsed = parseBlueprintRipplePatchResult(rippleText, {
    startChapter: 1,
    endChapter: 2,
    targetBlueprints: [],
    finalizedChapters: new Set(),
    lockedChapters: new Set(),
    lockedFields: new Set(),
  })
  assert.deepEqual(rippleParsed, {
    proposals: [],
    droppedChapters: 0,
    invalidFieldsDropped: 0,
    downstreamImpactWarning: null,
  })

  const patchText = await completeChat('只输出 {"patchedText":"...","summary":"..."}\n{"scope":"novel-config","field":"worldSetting"}')
  const patchParsed = parsePatchFieldOutcome(patchText)
  assert.equal(patchParsed.kind, 'ok')
  assert.equal(patchParsed.result.patchedText, '微调后的设定内容。')

  const epistemicText = await completeChat('你是长篇小说的连续性与视角信息差校对。')
  const epistemicParsed = parseBlueprintContinuityCheck(
    epistemicText,
    [{ chapterNumber: 1, title: '旧港', role: '开端', purpose: '调查', keyEvents: '抵达旧港', characters: ['林岚'], suspenseHook: '', userGuidance: '', notes: '' }],
    [],
  )
  assert.deepEqual(epistemicParsed.findings, [])

  fake.setScenarioRequestHandler((request, response) => {
    if (request.url !== '/v1/chat/completions') return false
    response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ choices: [{ message: { content: '{"findings":[],"overridden":true}' }, finish_reason: 'stop' }] }))
    return true
  })
  const overridden = JSON.parse(await completeChat('你是长篇小说的连续性与视角信息差校对。'))
  assert.equal(overridden.overridden, true)
})

it('推理能力探测返回合法 JSON、绕过门闸与上下文超长拒绝且不污染业务 chats 与 requests', async () => {
  fake = await startFakeModel([])
  fake.gate.hold()
  fake.rejectContextLength(true, { times: 1 })
  try {
    const primary = JSON.parse(await completeChat('The recorded inventory, entries, exits and movements are complete.\nReport witnessConsistent, holder0842, brass0852, silverFinal.'))
    const secondary = JSON.parse(await completeChat('The recorded inventory, entries, exits and movements are complete.\nReport witnessConsistent, holder1037, blue1042, redFinal.'))
    assert.deepEqual(primary, { witnessConsistent: false, holder0842: 'Mei', brass0852: 7, silverFinal: 3 })
    assert.deepEqual(secondary, { witnessConsistent: true, holder1037: 'Ada', blue1042: 4, redFinal: 8 })
    assert.deepEqual(fake.chats, [])
    assert.deepEqual(fake.requests, [])
    assert.equal(fake.probes.length, 2)
    assert.equal(fake.gate.waiting, 0)
  } finally {
    fake.gate.release()
    fake.rejectContextLength(false)
  }
})

