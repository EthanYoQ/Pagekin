import nodeAssert from 'node:assert'
import strictAssert from 'node:assert/strict'
import { assert, beforeEach, expect } from 'vitest'

function wrapAssertMethods(target) {
  for (const key of Object.keys(target)) {
    const orig = target[key]
    if (typeof orig !== 'function') continue
    try {
      Object.defineProperty(target, key, {
        configurable: true,
        writable: true,
        value(...args) {
          expect.getState().assertionCalls += 1
          return orig.apply(this, args)
        },
      })
    } catch {
      continue
    }
  }
}

wrapAssertMethods(assert)
wrapAssertMethods(nodeAssert)
wrapAssertMethods(strictAssert)

beforeEach(ctx => {
  if ((ctx.task.retry ?? 0) > 0 || (ctx.task.repeats ?? 0) > 0) {
    throw new Error('Product contract tests must not configure retry or repeats.')
  }
})
