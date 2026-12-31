import { execFile, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

import { describe, expect, it } from 'vitest'

import {
  ALL_HEAVY_UNIT_FILES,
  HEAVY_UNIT_GROUPS,
  REGULAR_SHARD_COUNT,
  UNIT_LEGS_BY_MACHINES,
  resolveUnitLegPlan,
  summarizeUnitShardReport,
} from '../pr-ci-unit-shard.mjs'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, '../..')
const WORKFLOW_PATH = resolve(REPO_ROOT, '.github/workflows/pr-ci.yml')
const JOB_KEY = /^ {2}([A-Za-z_][A-Za-z0-9_-]*):\s*$/u

function readWorkflow(): string {
  return readFileSync(WORKFLOW_PATH, 'utf8')
}

function listJobs(workflow: string): string[] {
  const lines = workflow.split(/\r?\n/u)
  const jobsStart = lines.indexOf('jobs:')
  expect(jobsStart).toBeGreaterThanOrEqual(0)
  const names: string[] = []
  for (const line of lines.slice(jobsStart + 1)) {
    if (line.trim() === '') continue
    const indent = line.length - line.trimStart().length
    expect(indent, `unexpected top-level line after jobs: ${line}`).toBeGreaterThanOrEqual(2)
    if (indent === 2) {
      const match = JOB_KEY.exec(line)
      expect(match, `unrecognized two-space job key: ${line}`).not.toBeNull()
      names.push(match![1]!)
    }
  }
  return names
}

function jobBlock(workflow: string, job: string): string {
  const lines = workflow.split(/\r?\n/u)
  const start = lines.findIndex(line => JOB_KEY.exec(line)?.[1] === job)
  expect(start, `workflow job "${job}"`).toBeGreaterThanOrEqual(0)
  const next = lines.findIndex((line, index) => {
    if (index <= start || line.trim() === '') return false
    return line.length - line.trimStart().length <= 2
  })
  return lines.slice(start, next === -1 ? lines.length : next).join('\n')
}

function desktopGateSpec(workflow: string): { needs: string[]; envBindings: Record<string, string>; script: string } {
  const block = jobBlock(workflow, 'desktop')
  const needsMatch = /^ {4}needs:\s*\[([^\]]+)\]/mu.exec(block)
  expect(needsMatch, 'desktop job needs list').not.toBeNull()
  const needs = needsMatch![1]!.split(',').map(item => item.trim()).filter(Boolean)
  const lines = block.split('\n')
  const envAt = lines.findIndex(line => /^ {8}env:\s*$/u.test(line))
  const runAt = lines.findIndex(line => /^ {8}run:\s*\|\s*$/u.test(line))
  expect(envAt).toBeGreaterThanOrEqual(0)
  expect(runAt).toBeGreaterThan(envAt)
  const envBindings: Record<string, string> = {}
  for (const line of lines.slice(envAt + 1, runAt)) {
    if (line.trim() === '') continue
    expect(line.length - line.trimStart().length).toBeGreaterThanOrEqual(10)
    const entry = /^ {10}([A-Z_]+):\s*(.+)$/u.exec(line)
    expect(entry, `desktop gate env binding: ${line}`).not.toBeNull()
    envBindings[entry![1]!] = entry![2]!.trim()
  }
  const scriptLines: string[] = []
  for (const line of lines.slice(runAt + 1)) {
    if (line.trim() !== '' && line.length - line.trimStart().length < 10) break
    if (line.trim() !== '') scriptLines.push(line)
  }
  expect(scriptLines.length).toBeGreaterThan(0)
  const indent = Math.min(...scriptLines.map(line => line.length - line.trimStart().length))
  const script = scriptLines.map(line => line.slice(indent)).join('\n')
  return { needs, envBindings, script }
}

function evaluateDesktopGate(script: string, env: Record<string, string>): number {
  const winGitBash = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']
    .find(candidate => existsSync(candidate))
  const bash = process.platform === 'win32' ? (winGitBash ?? 'bash') : 'bash'
  const result = spawnSync(bash, ['-e', '-c', script], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 15_000,
  })
  expect(result.error).toBeUndefined()
  return result.status ?? 1
}

async function listVitestUnitFiles(extraArgs: string[]): Promise<string[]> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['node_modules/vitest/vitest.mjs', 'list', '--filesOnly', ...extraArgs],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 45_000, maxBuffer: 16 * 1024 * 1024 },
  )
  return stdout
    .split(/\r?\n/u)
    .map(line => line.trim().replace(/\\/gu, '/'))
    .filter(line => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(line))
}

describe('PR CI parallel topology and merge gate completeness', () => {
  it('keeps pr-ci.yml free of YAML comments per ADR-0034', () => {
    const commentLines = readWorkflow()
      .split(/\r?\n/u)
      .filter(line => line.includes('#'))
    expect(commentLines).toEqual([])
  })

  it('splits static checks and build, browser shards, and isolated heavy + 7 regular unit legs into parallel Windows jobs', () => {
    const workflow = readWorkflow()
    const jobs = listJobs(workflow)
    expect(jobs).toEqual([
      'changes',
      'quality-policy',
      'quality-gates',
      'desktop-tests',
      'desktop-checks',
      'desktop-browser-tests',
      'linux-tests',
      'docs-tests',
      'desktop',
      'master-guards',
    ])

    const policyBlock = jobBlock(workflow, 'quality-policy')
    expect(policyBlock).toContain('git archive "$BASE_SHA" scripts/quality')
    expect(policyBlock).toContain('check-change-scope.mjs')
    expect(policyBlock).toContain('check-contract-changes.mjs')
    expect(policyBlock).not.toContain('pnpm install')
    expect(policyBlock).not.toContain('quality-gates.test.mjs')

    const qualityBlock = jobBlock(workflow, 'quality-gates')
    expect(qualityBlock).toContain('needs: [changes, quality-policy]')
    expect(qualityBlock).toContain('run-product-contracts.mjs')
    expect(qualityBlock).toContain('node --test scripts/quality/__tests__/quality-gates.test.mjs')
    expect(qualityBlock).toContain('node --test test/evidence/*.test.mjs')
    expect(qualityBlock.indexOf('run-product-contracts.mjs')).toBeLessThan(qualityBlock.indexOf('quality-gates.test.mjs'))

    const unitBlock = jobBlock(workflow, 'desktop-tests')
    for (const mode of ['1', '4', '9'] as const) {
      expect(unitBlock).toContain(JSON.stringify(UNIT_LEGS_BY_MACHINES[mode]))
    }
    expect(unitBlock).toContain('node scripts/pr-ci-unit-shard.mjs run $env:TEST_SHARD $env:UNIT_REPORT')
    expect(unitBlock).toContain('node scripts/pr-ci-unit-shard.mjs record $env:TEST_SHARD $env:UNIT_REPORT')
    expect(unitBlock).not.toContain('pnpm run typecheck')
    expect(unitBlock).not.toContain('pnpm run lint')
    expect(unitBlock).not.toContain('pnpm run test:browser')
    expect(unitBlock).not.toContain('pnpm run build')

    const checksBlock = jobBlock(workflow, 'desktop-checks')
    expect(checksBlock).toContain('runs-on: windows-2022')
    expect(checksBlock).toContain('pnpm run typecheck')
    expect(checksBlock).toContain('tsc -p tsconfig.node.json --noEmit')
    expect(checksBlock).toContain('pnpm run lint')
    expect(checksBlock).toContain('node scripts/check-comments.mjs')
    expect(checksBlock).toContain('pnpm run check:i18n')
    expect(checksBlock).toContain('pnpm run build')

    const browserBlock = jobBlock(workflow, 'desktop-browser-tests')
    expect(browserBlock).toContain('runs-on: windows-2022')
    expect(browserBlock).toContain('[1,2,3]')
    expect(browserBlock).toContain('playwright install chromium')
    expect(browserBlock).toContain('vitest.browser.config.ts')
    expect(browserBlock).toContain('--shard=$env:BROWSER_SHARD')
    expect(browserBlock).toContain('result.files < 1 || result.tests < 1')
  })

  it('validates unit leg routing and exact heavy-file report checks across all machine modes', () => {
    for (const leg of ['heavy-1', 'heavy-2'] as const) {
      const plan = resolveUnitLegPlan(leg)
      expect(plan).toEqual({
        kind: 'heavy',
        leg,
        files: HEAVY_UNIT_GROUPS[leg],
        vitestArgs: [...HEAVY_UNIT_GROUPS[leg]],
      })
    }

    for (const leg of UNIT_LEGS_BY_MACHINES['9'].filter(entry => !entry.startsWith('heavy-'))) {
      const plan = resolveUnitLegPlan(leg)
      expect(plan).toEqual({
        kind: 'regular-excluding-heavy',
        leg,
        excludedFiles: ALL_HEAVY_UNIT_FILES,
        vitestArgs: [...ALL_HEAVY_UNIT_FILES.map(spec => `--exclude=${spec}`), `--shard=${leg}`],
      })
    }

    for (const leg of [...UNIT_LEGS_BY_MACHINES['1'], ...UNIT_LEGS_BY_MACHINES['4']]) {
      expect(resolveUnitLegPlan(leg)).toEqual({
        kind: 'plain-shard',
        leg,
        vitestArgs: [`--shard=${leg}`],
      })
    }

    for (const invalid of ['', '0/7', '8/7', '1/8', 'heavy-3', '2/8']) {
      expect(() => resolveUnitLegPlan(invalid)).toThrow(/Unsupported TEST_SHARD/u)
    }

    const makeSuite = (relPath: string) => ({
      name: resolve(REPO_ROOT, relPath),
      status: 'passed',
      assertionResults: [{ status: 'passed' }],
    })
    const validHeavyReport = {
      testResults: HEAVY_UNIT_GROUPS['heavy-1'].map(makeSuite),
      numTotalTests: 3,
      numPassedTests: 3,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      success: true,
    }
    const { summary } = summarizeUnitShardReport({
      leg: 'heavy-1',
      report: validHeavyReport,
      cwd: REPO_ROOT,
      testedCommit: 'abc123',
    })
    expect(summary).toMatchObject({ testedCommit: 'abc123', shard: 'heavy-1', files: 3, tests: 3, passed: 3 })

    const wrongFileHeavyReport = {
      ...validHeavyReport,
      testResults: [
        ...HEAVY_UNIT_GROUPS['heavy-1'].slice(0, 2).map(makeSuite),
        makeSuite('scripts/__tests__/smoke-win-installer.test.ts'),
      ],
    }
    expect(() => summarizeUnitShardReport({ leg: 'heavy-1', report: wrongFileHeavyReport, cwd: REPO_ROOT }))
      .toThrow(/Expected heavy files/u)

    const emptyReport = { ...validHeavyReport, testResults: [], numTotalTests: 0, numPassedTests: 0 }
    expect(() => summarizeUnitShardReport({ leg: '1/7', report: emptyReport, cwd: REPO_ROOT }))
      .toThrow(/Empty unit test shard/u)
  })

  it('proves heavy unit groups and excluded regular pool form an exact disjoint partition under Vitest CLI resolution', async () => {
    expect(new Set(ALL_HEAVY_UNIT_FILES).size).toBe(ALL_HEAVY_UNIT_FILES.length)
    for (const spec of ALL_HEAVY_UNIT_FILES) {
      expect(existsSync(resolve(REPO_ROOT, spec)), `heavy spec must exist: ${spec}`).toBe(true)
    }

    const excludedReleaseTest = '.release/scripts/release-artifact-retention.test.mjs'
    expect(existsSync(resolve(REPO_ROOT, excludedReleaseTest))).toBe(true)

    const [fullFiles, heavy1Files, heavy2Files, regularPool] = await Promise.all([
      listVitestUnitFiles([]),
      listVitestUnitFiles(resolveUnitLegPlan('heavy-1').vitestArgs),
      listVitestUnitFiles(resolveUnitLegPlan('heavy-2').vitestArgs),
      listVitestUnitFiles(ALL_HEAVY_UNIT_FILES.map(spec => `--exclude=${spec}`)),
    ])

    expect([...heavy1Files].sort()).toEqual([...HEAVY_UNIT_GROUPS['heavy-1']].sort())
    expect([...heavy2Files].sort()).toEqual([...HEAVY_UNIT_GROUPS['heavy-2']].sort())
    expect(regularPool.length).toBeGreaterThanOrEqual(REGULAR_SHARD_COUNT)
    expect(fullFiles).not.toContain(excludedReleaseTest)
    expect(regularPool).not.toContain(excludedReleaseTest)

    const regularSet = new Set(regularPool)
    const heavy1Set = new Set(heavy1Files)
    for (const file of heavy1Files) expect(regularSet.has(file)).toBe(false)
    for (const file of heavy2Files) {
      expect(heavy1Set.has(file)).toBe(false)
      expect(regularSet.has(file)).toBe(false)
    }

    const combined = [...heavy1Files, ...heavy2Files, ...regularPool].sort()
    expect(combined).toEqual([...fullFiles].sort())
  }, 60_000)

  it('wires every non-push PR job into Desktop PR CI (Windows) and fails closed on any failure or unexpected skip', () => {
    const workflow = readWorkflow()
    expect(jobBlock(workflow, 'desktop')).toContain('name: Desktop PR CI (Windows)')
    const { needs, envBindings, script } = desktopGateSpec(workflow)
    expect(needs).toEqual([
      'changes',
      'quality-policy',
      'quality-gates',
      'desktop-tests',
      'desktop-checks',
      'desktop-browser-tests',
      'linux-tests',
      'docs-tests',
    ])
    expect(envBindings).toEqual({
      CHANGES_RESULT: '${{ needs.changes.result }}',
      QUALITY_POLICY_RESULT: '${{ needs.quality-policy.result }}',
      QUALITY_GATES_RESULT: '${{ needs.quality-gates.result }}',
      DOCS_ONLY: '${{ needs.changes.outputs.docs_only }}',
      SHARD_RESULT: '${{ needs.desktop-tests.result }}',
      CHECKS_RESULT: '${{ needs.desktop-checks.result }}',
      BROWSER_RESULT: '${{ needs.desktop-browser-tests.result }}',
      LINUX_RESULT: '${{ needs.linux-tests.result }}',
      DOCS_TESTS_RESULT: '${{ needs.docs-tests.result }}',
    })

    const allGreenCodePr = {
      CHANGES_RESULT: 'success',
      QUALITY_POLICY_RESULT: 'success',
      QUALITY_GATES_RESULT: 'success',
      DOCS_ONLY: 'false',
      SHARD_RESULT: 'success',
      CHECKS_RESULT: 'success',
      BROWSER_RESULT: 'success',
      LINUX_RESULT: 'success',
      DOCS_TESTS_RESULT: 'skipped',
    }
    expect(evaluateDesktopGate(script, allGreenCodePr)).toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenCodePr, DOCS_ONLY: '' })).toBe(0)

    for (const key of ['CHANGES_RESULT', 'QUALITY_POLICY_RESULT', 'QUALITY_GATES_RESULT', 'SHARD_RESULT', 'CHECKS_RESULT', 'BROWSER_RESULT', 'LINUX_RESULT'] as const) {
      for (const bad of ['failure', 'cancelled', 'skipped']) {
        expect(
          evaluateDesktopGate(script, { ...allGreenCodePr, [key]: bad }),
          `${key}=${bad} must block merge`,
        ).not.toBe(0)
      }
    }

    const allGreenDocsPr = {
      CHANGES_RESULT: 'success',
      QUALITY_POLICY_RESULT: 'success',
      QUALITY_GATES_RESULT: 'success',
      DOCS_ONLY: 'true',
      SHARD_RESULT: 'skipped',
      CHECKS_RESULT: 'skipped',
      BROWSER_RESULT: 'skipped',
      LINUX_RESULT: 'skipped',
      DOCS_TESTS_RESULT: 'success',
    }
    expect(evaluateDesktopGate(script, allGreenDocsPr)).toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenDocsPr, QUALITY_POLICY_RESULT: 'failure' })).not.toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenDocsPr, QUALITY_POLICY_RESULT: 'skipped' })).not.toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenDocsPr, QUALITY_GATES_RESULT: 'failure' })).not.toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenDocsPr, QUALITY_GATES_RESULT: 'skipped' })).not.toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenDocsPr, DOCS_TESTS_RESULT: 'failure' })).not.toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenDocsPr, DOCS_TESTS_RESULT: 'skipped' })).not.toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenDocsPr, CHANGES_RESULT: 'failure' })).not.toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenDocsPr, CHECKS_RESULT: 'failure' })).not.toBe(0)
  })
})
