import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildExpectedCatalog, classifyScenarioMode, expandScenarioNames,
  loadRedesignDefinitions, PREPARED_SESSIONS, scenarioRunKey,
} from '../../scripts/evidence/scenario-catalog.mjs'

const { test } = process.env.VITEST ? await import('vitest') : await import('node:test')
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

test('loads authoritative repo redesign definitions and expands baseline-all without double counting', async () => {
  const definitions = await loadRedesignDefinitions(path.join(REPO_ROOT, 'scripts', 'redesign'))
  const baselineLeafs = Object.values(definitions.baselineSessions).flat()
  assert.ok(baselineLeafs.length >= 8)

  const expanded = expandScenarioNames(['baseline-all', baselineLeafs[0]], definitions)
  assert.equal(expanded.length, new Set(baselineLeafs).size)
  assert.ok(!expanded.includes('baseline-all'))

  const catalog = await buildExpectedCatalog({
    repoRoot: REPO_ROOT, profile: 'baseline', platform: 'win32', architecture: 'x64',
    locale: 'zh-CN', themes: ['light'], definitions,
  })
  assert.equal(catalog.totalExpected, new Set(baselineLeafs).size)
  assert.equal(new Set(catalog.entries.map(e => e.key)).size, catalog.totalExpected)
  for (const entry of catalog.entries) assert.equal(entry.key, scenarioRunKey(entry))
})

test('classifies mock, real-model, timed, idle, and static modes and filters platform/theme requirements', async () => {
  const defs = {
    scenarios: {
      'mock-write': { model: true },
      'real-write': { real: true },
      'static-settings': { model: false },
      'mac-only': { model: false, requires: { platform: 'darwin' } },
      'dark-only': { model: false, requires: { theme: 'dark' } },
    },
    baselineSessions: { core: ['static-settings', 'mock-write'] },
    preparedSessions: [...PREPARED_SESSIONS],
  }
  assert.equal(classifyScenarioMode('mock-write', defs.scenarios['mock-write']), 'mock')
  assert.equal(classifyScenarioMode('real-write', defs.scenarios['real-write']), 'real-model')
  assert.equal(classifyScenarioMode('static-settings', defs.scenarios['static-settings']), 'static')
  assert.equal(classifyScenarioMode('startup-timing', undefined), 'timed')
  assert.equal(classifyScenarioMode('idle-memory', undefined), 'idle')

  const cat = await buildExpectedCatalog({
    profile: 'full-mock', platform: 'win32', architecture: 'x64', locale: 'zh-CN', themes: ['light', 'dark'], definitions: defs,
  })
  const ids = cat.entries.map(e => `${e.scenarioId}:${e.theme}`)
  assert.ok(!ids.some(id => id.startsWith('real-write:') || id.startsWith('mac-only:')))
  assert.ok(ids.includes('dark-only:dark') && !ids.includes('dark-only:light'))
  assert.ok(ids.includes('startup-timing:light') && ids.includes('idle-memory:dark'))
})

test('rejects unknown scenario names and unknown profiles', async () => {
  const defs = { scenarios: { settings: { model: false } }, baselineSessions: { shelf: ['settings'] }, preparedSessions: [...PREPARED_SESSIONS] }
  assert.throws(() => expandScenarioNames(['non-existent'], defs), /UNKNOWN_SCENARIO/)
  await assert.rejects(() => buildExpectedCatalog({ profile: 'mystery', definitions: defs }), /UNKNOWN_PROFILE/)
})
