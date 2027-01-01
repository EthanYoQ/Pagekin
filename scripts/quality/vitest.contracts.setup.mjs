import nodeAssert from 'node:assert'
import strictAssert from 'node:assert/strict'
import { syncBuiltinESMExports } from 'node:module'
import { assert, beforeEach, expect } from 'vitest'

const SKIP_ASSERT_KEYS = new Set(['strict', 'AssertionError', 'CallTracker', 'Assert'])
const WRAPPED = Symbol.for('pagekin.assert.wrapped')
const retryCountOf = value => (typeof value === 'number' ? value : Number(value?.count ?? 0))

function wrapAssertMethods(target) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return
  for (const key of Object.keys(target)) {
    if (SKIP_ASSERT_KEYS.has(key)) continue
    const orig = target[key]
    if (typeof orig !== 'function' || orig[WRAPPED]) continue
    const wrapped = function (...args) {
      expect.getState().assertionCalls += 1
      return orig.apply(this, args)
    }
    wrapped[WRAPPED] = true
    try { Object.defineProperty(target, key, { configurable: true, writable: true, value: wrapped }) } catch { continue }
  }
}

for (const target of [assert, nodeAssert, strictAssert, nodeAssert.strict]) wrapAssertMethods(target)
syncBuiltinESMExports()

beforeEach(ctx => {
  for (let cur = ctx.task; cur; cur = cur.suite) {
    if (retryCountOf(cur.retry) > 0 || (cur.repeats ?? 0) > 0) throw new Error('Product contract tests must not configure retry or repeats.')
    if (cur.concurrent) throw new Error('Product contract tests must not use concurrent execution.')
  }
})
