import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import * as blueprint from './pages/blueprint.mjs'
import * as chapterView from './pages/chapter-view.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import * as stage from './pages/stage.mjs'
import { deleteChapter3Drafts } from './auth401-scenarios.mjs'
import { FAKE_MODEL, isReasoningProbePrompt } from './fake-model.mjs'
import { trackOpenedSession, uiSession } from './opened-session.mjs'
import { assertAutomaticAcceptanceProfile, resolveRealProviderConfig } from './real-model.mjs'
import { seedBook, writeChapter } from './real-scenarios.mjs'
import { seedStageSample } from './scenarios.mjs'
import { STAGE_SAMPLE } from './stage-sample.mjs'

const Database = createRequire(import.meta.url)('better-sqlite3')
const CONTEXT_LENGTH_SAMPLE = JSON.parse(
  fs.readFileSync(new URL('../../electron/llm/__tests__/provider-context-length-samples.json', import.meta.url), 'utf8'),
).deepseek
const MODEL_WAIT = 10 * 60_000
const BOOK = STAGE_SAMPLE.name

function findFileRecursive(rootDir, targetName) {
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name)
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, targetName)
      if (found) return found
    } else if (entry.name === targetName) {
      return full
    }
  }
  return null
}

function queryLlmCalls(projectPath) {
  const db = new Database(path.join(projectPath, '.ai-novel', 'project.db'), { readonly: true, fileMustExist: true })
  try {
    return db.prepare(`
      SELECT
        id,
        model_id AS modelId,
        purpose,
        prompt_tokens AS promptTokens,
        completion_tokens AS completionTokens,
        total_tokens AS totalTokens,
        duration_ms AS durationMs,
        success,
        error_message AS errorMessage
      FROM llm_calls
      ORDER BY id
    `).all()
  } finally {
    db.close()
  }
}

async function closeRunSheetIfOpen(page) {
  if (await runSheet.sheet(page).isVisible()) {
    await page.keyboard.press('Escape')
    await runSheet.sheet(page).waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => {})
  }
}

async function waitForLlmCallCount(projectPath, minCount, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const rows = queryLlmCalls(projectPath)
    if (rows.length >= minCount) return rows
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return queryLlmCalls(projectPath)
}

async function startWriteChapter3(page) {
  await closeRunSheetIfOpen(page)
  await blueprint.open(page)
  await blueprint.writeNext(page)
  await runSheet.waitUntilOpen(page)
}

async function waitForSettledRun(page, expectedStates, timeout = 30_000) {
  const selector = expectedStates.map(state => `[data-state="${state}"]`).join(', ')
  await runSheet.lastRun(page).and(page.locator(selector)).waitFor({ state: 'visible', timeout })
}

async function readBodyJson(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function promptOf(body) {
  return (body.messages ?? [])
    .map(message => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)))
    .join('\n')
}

const watchProbePhases = (page, modelId) => page.evaluate(targetId => {
  window.__i1561ProbePhases = window.__i1561ProbePhases ?? {}
  window.__i1561ProbePhases[targetId] = []
  if (!window.__i1561ProbeSubscribed) {
    window.__i1561ProbeSubscribed = true
    window.aiNovelAPI.on('llm:reasoning-auto-probe-updated', ({ modelId: id, phase }) => {
      window.__i1561ProbePhases[id] = window.__i1561ProbePhases[id] ?? []
      window.__i1561ProbePhases[id].push(phase)
    })
  }
}, modelId)

const readProbePhases = (page, modelId) => page.evaluate(targetId => window.__i1561ProbePhases?.[targetId] ?? [], modelId)

const readChatRequests = app => app.evaluate(() => globalThis.__driveModelRequests
  .filter(({ path: reqPath }) => /(?:\/chat\/completions|:generateContent|:streamGenerateContent)$/.test(reqPath))
  .map(({ path: reqPath, status, ms, wireDirective }) => ({ path: reqPath, status, ms, wireDirective })))

export const I1561_SCENARIOS = {
  'i1561-llm-call-errors': {
    model: true,
    setup: async context => {
      await trackOpenedSession(context.app)
      await seedStageSample(context, { landOnChapter3: false, beforeReload: deleteChapter3Drafts })
    },
    run: async context => {
      const { page, fake, invoke, samplePath, shoot } = context
      const openSockets = new Set()
      context.onCleanup?.(() => {
        fake.setScenarioRequestHandler(null)
        for (const socket of openSockets) socket.destroy()
        openSockets.clear()
      })

      const verifiedCases = {}
      const runFailureCase = async (label, expectedError, handler) => {
        const beforeCount = queryLlmCalls(samplePath).length
        fake.setScenarioRequestHandler((request, response) => {
          if (request.url !== '/v1/chat/completions') return false
          handler(request, response)
          return true
        })
        await startWriteChapter3(page)
        await waitForSettledRun(page, ['failed'])
        const rows = await waitForLlmCallCount(samplePath, beforeCount + 1)
        const added = rows.slice(beforeCount)
        assert.equal(added.length, 1, `${label} 应只写入 1 条 llm_calls，实际 ${JSON.stringify(added)}`)
        assert.equal(added[0].success, 0, `${label} 应记为失败`)
        assert.equal(added[0].errorMessage, expectedError, `${label} error_message 不符预期：${JSON.stringify(added[0])}`)
        verifiedCases[label] = added[0]
      }

      await runFailureCase('auth-401', 'GENERATION_PROVIDER_AUTH_FAILED', (_req, res) => {
        res.writeHead(401, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ code: 20015, message: 'Invalid token' }))
      })

      await runFailureCase('balance-402', 'GENERATION_PROVIDER_NO_BALANCE', (_req, res) => {
        res.writeHead(402, { 'Content-Type': 'application/json' }).end('')
      })

      await runFailureCase('context-length-400', 'GENERATION_CONTEXT_LENGTH_EXCEEDED', (_req, res) => {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify(CONTEXT_LENGTH_SAMPLE))
      })

      await runFailureCase('rate-limit-429', 'HTTP_429', (_req, res) => {
        res.writeHead(429, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'rate limit exceeded' } }))
      })

      await runFailureCase('gateway-timeout-504', 'HTTP_504', (_req, res) => {
        res.writeHead(504, { 'Content-Type': 'text/plain' }).end('gateway timeout')
      })

      await runFailureCase('stream-invalid', 'GENERATION_STREAM_INVALID', (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: {not json}\n\n')
      })

      await runFailureCase('network-drop', 'NETWORK_ERROR', (_req, res) => {
        res.socket?.destroy()
      })

      const cancelBefore = queryLlmCalls(samplePath).length
      let markHeld
      const heldArrived = new Promise(resolve => { markHeld = resolve })
      fake.setScenarioRequestHandler((request, response) => {
        if (request.url !== '/v1/chat/completions') return false
        if (response.socket) openSockets.add(response.socket)
        markHeld()
        request.on('close', () => {
          if (response.socket) openSockets.delete(response.socket)
          if (!response.writableEnded) response.end()
        })
        return true
      })
      await startWriteChapter3(page)
      await heldArrived
      await runSheet.sheet(page).getByRole('button', { name: /^取消「/ }).first().click()
      await waitForSettledRun(page, ['cancelled'])
      const afterCancel = await waitForLlmCallCount(samplePath, cancelBefore + 1)
      const cancelAdded = afterCancel.slice(cancelBefore)
      assert.equal(cancelAdded.length, 1, `用户取消应只写入 1 条 llm_calls，实际 ${JSON.stringify(cancelAdded)}`)
      assert.equal(cancelAdded[0].errorMessage, 'GENERATION_CANCELLED')
      const session = await uiSession(context.app)
      const historyAfterCancel = await invoke(page, 'db:get-llm-history', 5, samplePath, session)
      assert.equal(historyAfterCancel[0]?.finishReason, 'cancelled', `LLMHistoryRepository 应识别 GENERATION_CANCELLED 为 cancelled：${JSON.stringify(historyAfterCancel[0])}`)
      verifiedCases['user-cancel'] = { row: cancelAdded[0], historyFinishReason: historyAfterCancel[0]?.finishReason }

      const models = await invoke(page, 'llm:list-models')
      const currentModel = models.find(item => item.id === FAKE_MODEL.id)
      assert.ok(currentModel)
      const saved = await invoke(page, 'llm:save-model', {
        ...currentModel,
        reasoningOverride: 'low',
        reasoningMapping: {
          adapter: 'openai-reasoning-effort',
          supportedEfforts: ['low'],
          providerValues: { low: 'low' },
        },
        reasoningMappingProvenance: { source: 'manual' },
      }, { deferAutoProbe: true })
      assert.equal(saved.success, true)

      const reasoningBefore = queryLlmCalls(samplePath).length
      let rejectedOnce = false
      fake.setScenarioRequestHandler((request, response) => {
        if (request.url !== '/v1/chat/completions') return false
        if (!rejectedOnce) {
          rejectedOnce = true
          response.writeHead(400, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: { param: 'reasoning_effort', code: 'unsupported_parameter' } }))
          return true
        }
        return false
      })
      await startWriteChapter3(page)
      await runSheet.waitForRunDone(page)
      const afterRetry = await waitForLlmCallCount(samplePath, reasoningBefore + 2)
      const retryAdded = afterRetry.slice(reasoningBefore)
      assert.ok(retryAdded.length >= 2, `思考参数被拒兼容重试应至少写入 2 条 llm_calls，实际 ${JSON.stringify(retryAdded)}`)
      assert.equal(retryAdded[0].success, 0)
      assert.equal(retryAdded[0].errorMessage, 'GENERATION_REASONING_REJECTED')
      assert.ok(retryAdded.slice(1).every(row => row.success === 1 && row.errorMessage === ''), `兼容重试应成功落库：${JSON.stringify(retryAdded)}`)
      verifiedCases['reasoning-rejected-and-retry'] = retryAdded
      await shoot('i1561-llm-call-errors')

      const allRows = queryLlmCalls(samplePath)
      const serialized = JSON.stringify(allRows)
      assert.ok(!serialized.includes(FAKE_MODEL.apiKey), 'llm_calls 不得包含 API Key')
      assert.ok(!serialized.includes('Invalid token'), 'llm_calls 不得包含服务商原始错误体')
      assert.ok(!allRows.some(row => row.errorMessage === 'GENERATION_PROVIDER_FAILED'), `不应出现笼统 GENERATION_PROVIDER_FAILED：${serialized}`)
      assert.ok(!allRows.some(row => row.errorMessage === 'cancelled'), `不应再出现旧版裸 cancelled：${serialized}`)

      return { totalCalls: allRows.length, verifiedCases, sqliteRows: allRows }
    },
  },

  'i1561-auto-probe-restart-backoff': {
    model: true,
    setup: async context => {
      const customModel = {
        ...FAKE_MODEL,
        id: 'custom-slow-1561',
        name: '自定义慢响应思考模型',
        modelName: 'custom-slow-reasoner-1561',
        reasoningOverride: 'auto',
      }
      await seedStageSample(context, {
        landOnChapter3: false,
        withModel: false,
        beforeReload: async seed => {
          await deleteChapter3Drafts(seed)
          for (const draft of await seed.invoke(seed.page, 'db:draft-list', 4, seed.path, seed.session)) {
            assert.equal((await seed.invoke(seed.page, 'db:draft-delete', draft.id, seed.path, seed.session)).success, true)
          }
          assert.equal((await seed.invoke(seed.page, 'llm:save-model', customModel, { deferAutoProbe: true })).success, true)
          assert.equal((await seed.invoke(seed.page, 'llm:set-default-model', customModel.id)).success, true)
        },
      })
    },
    run: async context => {
      const { fake, roots, shoot } = context
      const openSockets = new Set()
      const customModel = {
        ...FAKE_MODEL,
        id: 'custom-slow-1561',
        name: '自定义慢响应思考模型',
        modelName: 'custom-slow-reasoner-1561',
        reasoningOverride: 'auto',
      }
      context.onCleanup?.(() => {
        fake.setScenarioRequestHandler(null)
        for (const socket of openSockets) socket.destroy()
        openSockets.clear()
      })

      let probeMode = 'timeout-504'
      let probeCallsBeforeRestart = 0
      let probeCallsAfterRestart = 0
      fake.setScenarioRequestHandler((request, response) => {
        if (request.url !== '/v1/chat/completions') return false
        const currentMode = probeMode
        void (async () => {
          const body = await readBodyJson(request)
          if (isReasoningProbePrompt(promptOf(body))) {
            if (currentMode === 'timeout-504') {
              probeCallsBeforeRestart++
              response.writeHead(504, { 'Content-Type': 'text/plain' }).end('gateway timeout')
              return
            }
            probeCallsAfterRestart++
            if (response.socket) openSockets.add(response.socket)
            request.on('close', () => {
              if (response.socket) openSockets.delete(response.socket)
              if (!response.writableEnded) response.end()
            })
            return
          }
          response.writeHead(200, { 'Content-Type': 'text/event-stream' })
          response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '林岚走上北堤，听见远处雾钟准时响起。' }, finish_reason: 'stop' }] })}\n\n`)
          response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 } })}\n\n`)
          response.end('data: [DONE]\n\n')
        })()
        return true
      })

      await startWriteChapter3(context.page)
      await runSheet.waitForRunDone(context.page)

      const storedBefore = (await context.invoke(context.page, 'llm:list-models')).find(item => item.id === customModel.id)
      assert.equal(storedBefore?.reasoningAutoProbe, undefined, `504 超时不得写入假阴性记录：${JSON.stringify(storedBefore?.reasoningAutoProbe)}`)
      const backoffFile = findFileRecursive(roots.canonical, 'reasoning-probe-backoff.json')
      assert.ok(backoffFile, '超时后应落盘 reasoning-probe-backoff.json')
      const backoffRaw = fs.readFileSync(backoffFile, 'utf8')
      assert.ok(!backoffRaw.includes(customModel.apiKey), '退避文件不得落明文 API Key')
      const backoffMarkers = JSON.parse(backoffRaw)
      assert.match(
        backoffMarkers[customModel.id]?.apiKeyHash ?? '',
        /^scrypt:[0-9a-f]{32}:[0-9a-f]{64}$/u,
        `退避标记格式异常：${backoffRaw}`,
      )

      probeMode = 'hang'
      await context.restart()
      await trackOpenedSession(context.app)
      await stage.openAfterRestart(context.page, BOOK)
      await blueprint.open(context.page)
      const startedAfterRestart = Date.now()
      await blueprint.writeNext(context.page)
      await runSheet.waitUntilOpen(context.page)
      await runSheet.waitForRunDone(context.page)
      const afterRestartMs = Date.now() - startedAfterRestart
      assert.ok(afterRestartMs < 15_000, `重启后不应再同步卡 60 秒，实际耗时 ${afterRestartMs}ms`)

      const storedAfter = (await context.invoke(context.page, 'llm:list-models')).find(item => item.id === customModel.id)
      assert.equal(storedAfter?.reasoningAutoProbe, undefined, `重启后挂起探测不得写入假阴性记录：${JSON.stringify(storedAfter?.reasoningAutoProbe)}`)
      await shoot('i1561-auto-probe-restart-backoff')

      return {
        probeCallsBeforeRestart,
        probeCallsAfterRestart,
        afterRestartMs,
        backoffPersisted: Boolean(backoffMarkers[customModel.id]),
        backoffContainsPlaintextKey: backoffRaw.includes(customModel.apiKey),
        storedProbeBeforeRestart: storedBefore?.reasoningAutoProbe ?? null,
        storedProbeAfterRestart: storedAfter?.reasoningAutoProbe ?? null,
      }
    },
  },

  'real-i1561-reasoning-write': {
    real: true,
    setup: async context => {
      const originalInstall = context.installRealModels
      context.installRealModels = () => originalInstall(undefined, {}, assertAutomaticAcceptanceProfile, { deferAutoProbe: true })
      try {
        await seedBook(context, { finalized: [1, 2] })
      } finally {
        context.installRealModels = originalInstall
      }
      await watchProbePhases(context.page, 'realtest-generation')
    },
    run: async context => {
      const { shoot } = context
      const { provider, protocol, generationModel: modelName } = resolveRealProviderConfig()
      const confirmations = []

      const autoWrite = await writeChapter(context, 3, confirmations, MODEL_WAIT)
      assert.ok(autoWrite.units > 0, '默认自动档应写出第 3 章正文')
      await context.page.waitForFunction(
        () => (window.__i1561ProbePhases?.['realtest-generation'] ?? []).at(-1) !== 'running',
        null,
        { timeout: MODEL_WAIT },
      )
      const autoModel = (await context.invoke(context.page, 'llm:list-models')).find(item => item.id === 'realtest-generation')
      const autoProbe = autoModel?.reasoningAutoProbe ?? null
      const autoPhases = await readProbePhases(context.page, 'realtest-generation')
      const autoRequests = await readChatRequests(context.app)
      assert.ok(autoProbe?.status !== 'non-reasoning', `真实思考模型不得误判为 non-reasoning：${JSON.stringify(autoProbe)}`)
      await shoot('real-i1561-auto-ch3')

      await context.restart()
      await watchProbePhases(context.page, 'realtest-generation')
      await trackOpenedSession(context.app)
      await stage.openAfterRestart(context.page, BOOK)
      const sessionDeadline = Date.now() + 30_000
      while (!await context.app.evaluate(() => Boolean(globalThis.__driveOpened?.leaseId))) {
        assert.ok(Date.now() < sessionDeadline, '重启后未捕获到作品会话')
        await context.page.waitForTimeout(200)
      }
      const storedAfterRestart = (await context.invoke(context.page, 'llm:list-models')).find(item => item.id === 'realtest-generation')
      assert.ok(isDeepStrictEqual(storedAfterRestart?.reasoningAutoProbe ?? null, autoProbe), '重启后自动探测记录应保持一致')
      const phasesAfterRestart = await readProbePhases(context.page, 'realtest-generation')
      assert.equal(phasesAfterRestart.includes('running'), false, `重启后不应重复同步探测：${JSON.stringify(phasesAfterRestart)}`)

      const highModelId = 'realtest-generation-high'
      const session = await uiSession(context.app)
      for (const draft of await context.invoke(context.page, 'db:draft-list', 3, context.samplePath, session)) {
        assert.equal((await context.invoke(context.page, 'db:draft-delete', draft.id, context.samplePath, session)).success, true)
      }
      const requestsBeforeHigh = (await readChatRequests(context.app)).length
      const manualHighMapping = protocol === 'gemini'
        ? {
            adapter: 'gemini-thinking-level',
            supportedEfforts: ['low', 'medium', 'high'],
            providerValues: { low: 'low', medium: 'medium', high: 'high' },
          }
        : provider === 'deepseek'
          ? {
              adapter: 'deepseek-v4-thinking',
              supportedEfforts: ['off', 'low', 'high', 'max'],
              providerValues: { off: 'disabled', low: 'low', high: 'high', max: 'max' },
              requestAliases: { medium: 'high' },
            }
          : undefined
      const highModel = {
        ...storedAfterRestart,
        id: highModelId,
        name: '真实测试手动高档模型',
        reasoningOverride: 'high',
        reasoningAutoProbe: undefined,
        reasoningMapping: manualHighMapping,
        reasoningMappingProvenance: manualHighMapping ? { source: 'manual' } : undefined,
      }
      assert.equal((await context.invoke(context.page, 'llm:save-model', highModel)).success, true)
      assert.equal((await context.invoke(context.page, 'llm:set-default-model', highModelId)).success, true)
      await context.reload()
      await stage.openFromLibrary(context.page, BOOK)
      await watchProbePhases(context.page, highModelId)
      const highWrite = await writeChapter(context, 3, confirmations, MODEL_WAIT)
      assert.ok(highWrite.units > 0, '手动高档应写出第 3 章正文')
      const highPhases = await readProbePhases(context.page, highModelId)
      const highRequests = (await readChatRequests(context.app)).slice(requestsBeforeHigh)
      assert.deepEqual(highPhases, [], `手动高档不应启动自动探测：${JSON.stringify(highPhases)}`)
      assert.ok(highRequests.length > 0, '手动高档应发出真实写作请求')
      const expectedHighDirective = protocol === 'gemini' ? 'thinkingLevel=high' : 'reasoning_effort=high'
      assert.ok(
        highRequests.some(req => req.wireDirective.includes(expectedHighDirective)),
        `手动高档请求应携带高档思考指令（${expectedHighDirective}）：${JSON.stringify(highRequests)}`,
      )
      await chapterView.open(context.page, 3)
      await shoot('real-i1561-high-ch3')

      const sqliteRows = queryLlmCalls(context.samplePath)
      assert.ok(sqliteRows.some(row => row.modelId === 'realtest-generation' && row.success === 1), '数据库应记录自动档成功调用')
      assert.ok(sqliteRows.some(row => row.modelId === highModelId && row.success === 1), '数据库应记录手动高档成功调用')
      assert.ok(sqliteRows.every(row => row.success === 1 && row.errorMessage === ''), `在线写作全部 llm_calls 应成功且无错误码：${JSON.stringify(sqliteRows)}`)

      return {
        provider,
        modelName,
        auto: {
          write: autoWrite,
          phases: autoPhases,
          probe: autoProbe,
          requests: autoRequests,
        },
        restart: {
          phasesAfterRestart,
          probePreserved: true,
        },
        high: {
          write: highWrite,
          phases: highPhases,
          requests: highRequests,
        },
        sqliteRows,
        confirmations,
      }
    },
  },
}
