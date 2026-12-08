import assert from 'node:assert/strict'
import { afterEach, it, vi } from 'vitest'
vi.mock('playwright', () => ({ _electron: { launch: () => { throw new Error('UNIT_TEST_MUST_NOT_LAUNCH_ELECTRON') } } }))
const { reviewReviseMerge, writeChapter } = await import('../real-scenarios.mjs')

afterEach(() => { vi.restoreAllMocks() })

function neverEndingRun() {
  let now = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const locator = new Proxy(() => {}, {
    get: (_target, key) => key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '运行侧页' : () => locator,
    apply: () => locator,
  })
  const page = new Proxy({}, {
    get: (_target, key) => {
      if (key === 'then') return undefined
      if (key === 'waitForTimeout') return async ms => { now += ms }
      if (key === 'evaluate') return async (_fn, arg) => arg?.selector ? { started: true, running: ['第 113 章 · 写稿 · 思考中'] } : 0
      return () => locator
    },
  })
  return { page, elapsed: () => now }
}

async function gaveUpAfter(action) {
  const run = neverEndingRun()
  const error = await action(run.page).then(() => null, failure => failure)
  assert.ok(error, '模型一直不结束时等待最终会放弃')
  return { message: error.message, elapsedMs: run.elapsed() }
}

it('传了 15 分钟上限时，写章要等满 15 分钟才放弃，报错写 15 分钟', async () => {
  const { message, elapsedMs } = await gaveUpAfter(page => writeChapter(page, 113, [], 15 * 60_000))
  assert.match(message, /^写第 113 章：15 分钟内运行没有结束/)
  assert.ok(elapsedMs > 15 * 60_000 && elapsedMs <= 15 * 60_000 + 1000, `放弃时已等 ${elapsedMs} ms`)
})

it('传了 15 分钟上限时，审稿也按 15 分钟等', async () => {
  const { message, elapsedMs } = await gaveUpAfter(page => reviewReviseMerge(page, 113, [], 15 * 60_000))
  assert.match(message, /^第 113 章审稿：15 分钟内运行没有结束/)
  assert.ok(elapsedMs > 15 * 60_000 && elapsedMs <= 15 * 60_000 + 1000, `放弃时已等 ${elapsedMs} ms`)
})

it('不传上限时仍是 10 分钟', async () => {
  const { message, elapsedMs } = await gaveUpAfter(page => writeChapter(page, 4, []))
  assert.match(message, /^写第 4 章：10 分钟内运行没有结束/)
  assert.ok(elapsedMs > 10 * 60_000 && elapsedMs <= 10 * 60_000 + 1000, `放弃时已等 ${elapsedMs} ms`)
})
