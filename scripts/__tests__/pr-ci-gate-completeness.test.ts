import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const WORKFLOW_PATH = resolve(REPO_ROOT, '.github/workflows/pr-ci.yml')

function readWorkflow(): string {
  return readFileSync(WORKFLOW_PATH, 'utf8')
}

function listJobs(workflow: string): string[] {
  const lines = workflow.split(/\r?\n/u)
  const jobsStart = lines.indexOf('jobs:')
  expect(jobsStart).toBeGreaterThanOrEqual(0)
  const names: string[] = []
  for (const line of lines.slice(jobsStart + 1)) {
    const match = /^ {2}([a-z0-9-]+):$/u.exec(line)
    if (match) names.push(match[1]!)
  }
  return names
}

function jobBlock(workflow: string, job: string): string {
  const lines = workflow.split(/\r?\n/u)
  const start = lines.indexOf(`  ${job}:`)
  expect(start, `workflow job "${job}"`).toBeGreaterThanOrEqual(0)
  const next = lines.findIndex((line, index) => index > start && /^ {2}[a-z0-9-]+:$/u.test(line))
  return lines.slice(start, next === -1 ? lines.length : next).join('\n')
}

function parsePowerShellStringArray(block: string, variableName: string): string[] {
  const pattern = new RegExp(`\\$${variableName}\\s*=\\s*@\\(([\\s\\S]*?)\\)`, 'u')
  const match = pattern.exec(block)
  expect(match, `PowerShell array $${variableName}`).not.toBeNull()
  return [...match![1]!.matchAll(/'([^']+)'/gu)].map(entry => entry[1]!)
}

function desktopGateSpec(workflow: string): { needs: string[]; envBindings: Record<string, string>; script: string } {
  const block = jobBlock(workflow, 'desktop')
  const needsMatch = /^ {4}needs:\s*\[([^\]]+)\]/mu.exec(block)
  expect(needsMatch, 'desktop job needs list').not.toBeNull()
  const needs = needsMatch![1]!.split(',').map(item => item.trim()).filter(Boolean)
  const lines = block.split('\n')
  const envAt = lines.findIndex(line => line.trim() === 'env:')
  const runAt = lines.findIndex(line => line.trim() === 'run: |')
  expect(envAt).toBeGreaterThanOrEqual(0)
  expect(runAt).toBeGreaterThan(envAt)
  const envBindings: Record<string, string> = {}
  for (const line of lines.slice(envAt + 1, runAt)) {
    const entry = /^\s+([A-Z_]+):\s*(.+)$/u.exec(line)
    if (entry) envBindings[entry[1]!] = entry[2]!.trim()
  }
  const body = lines.slice(runAt + 1).filter(line => line.trim() !== '')
  const indent = Math.min(...body.map(line => line.length - line.trimStart().length))
  const script = body.map(line => line.slice(indent)).join('\n')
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

function listVitestUnitFiles(extraArgs: string[]): string[] {
  const stdout = execFileSync(
    process.execPath,
    ['node_modules/vitest/vitest.mjs', 'list', '--filesOnly', ...extraArgs],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 45_000 },
  )
  return stdout
    .split(/\r?\n/u)
    .map(line => line.trim().replace(/\\/gu, '/'))
    .filter(line => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(line))
}

describe('PR CI parallel topology and merge gate completeness', () => {
  it('keeps pr-ci.yml free of inline YAML comments per ADR-0034', () => {
    const commentLines = readWorkflow()
      .split(/\r?\n/u)
      .filter(line => /^\s*#/u.test(line))
    expect(commentLines).toEqual([])
  })

  it('splits static checks and build, browser shards, and isolated heavy + 7 regular unit legs into parallel Windows jobs', () => {
    const workflow = readWorkflow()
    const jobs = listJobs(workflow)
    expect(jobs).toEqual([
      'changes',
      'desktop-tests',
      'desktop-checks',
      'desktop-browser-tests',
      'linux-tests',
      'docs-tests',
      'desktop',
      'master-guards',
    ])

    const unitBlock = jobBlock(workflow, 'desktop-tests')
    expect(unitBlock).toContain('["heavy-1","heavy-2","1/7","2/7","3/7","4/7","5/7","6/7","7/7"]')
    expect(unitBlock).not.toContain('pnpm run typecheck')
    expect(unitBlock).not.toContain('pnpm run lint')
    expect(unitBlock).not.toContain('pnpm run test:browser')
    expect(unitBlock).not.toContain('pnpm run build')
    expect(unitBlock).toContain('result.files < 1 || result.tests < 1')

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

  it('proves heavy unit groups and excluded regular pool form an exact disjoint partition of all unit test files', () => {
    const unitBlock = jobBlock(readWorkflow(), 'desktop-tests')
    const heavy1 = parsePowerShellStringArray(unitBlock, 'heavyGroup1')
    const heavy2 = parsePowerShellStringArray(unitBlock, 'heavyGroup2')
    expect(heavy1).toHaveLength(3)
    expect(heavy2).toHaveLength(3)

    const allHeavy = [...heavy1, ...heavy2]
    expect(new Set(allHeavy).size).toBe(6)
    for (const spec of allHeavy) {
      expect(existsSync(resolve(REPO_ROOT, spec)), `heavy spec must exist: ${spec}`).toBe(true)
    }

    const fullFiles = listVitestUnitFiles([])
    const regularPool = listVitestUnitFiles(allHeavy.map(spec => `--exclude=${spec}`))
    expect(regularPool.length).toBe(fullFiles.length - allHeavy.length)
    for (const spec of allHeavy) {
      expect(fullFiles).toContain(spec)
      expect(regularPool).not.toContain(spec)
    }
    const reconstructed = [...new Set([...allHeavy, ...regularPool])].sort()
    expect(reconstructed).toEqual([...fullFiles].sort())
  }, 60_000)

  it('wires every non-push PR job into Desktop PR CI (Windows) and fails closed on any failure or unexpected skip', () => {
    const workflow = readWorkflow()
    expect(jobBlock(workflow, 'desktop')).toContain('name: Desktop PR CI (Windows)')
    const { needs, envBindings, script } = desktopGateSpec(workflow)
    expect(needs).toEqual([
      'changes',
      'desktop-tests',
      'desktop-checks',
      'desktop-browser-tests',
      'linux-tests',
      'docs-tests',
    ])
    expect(envBindings).toEqual({
      CHANGES_RESULT: '${{ needs.changes.result }}',
      DOCS_ONLY: '${{ needs.changes.outputs.docs_only }}',
      SHARD_RESULT: '${{ needs.desktop-tests.result }}',
      CHECKS_RESULT: '${{ needs.desktop-checks.result }}',
      BROWSER_RESULT: '${{ needs.desktop-browser-tests.result }}',
      LINUX_RESULT: '${{ needs.linux-tests.result }}',
      DOCS_TESTS_RESULT: '${{ needs.docs-tests.result }}',
    })

    const allGreenCodePr = {
      CHANGES_RESULT: 'success',
      DOCS_ONLY: 'false',
      SHARD_RESULT: 'success',
      CHECKS_RESULT: 'success',
      BROWSER_RESULT: 'success',
      LINUX_RESULT: 'success',
      DOCS_TESTS_RESULT: 'skipped',
    }
    expect(evaluateDesktopGate(script, allGreenCodePr)).toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenCodePr, DOCS_ONLY: '' })).toBe(0)

    for (const key of ['CHANGES_RESULT', 'SHARD_RESULT', 'CHECKS_RESULT', 'BROWSER_RESULT', 'LINUX_RESULT'] as const) {
      for (const bad of ['failure', 'cancelled', 'skipped']) {
        expect(
          evaluateDesktopGate(script, { ...allGreenCodePr, [key]: bad }),
          `${key}=${bad} must block merge`,
        ).not.toBe(0)
      }
    }

    const allGreenDocsPr = {
      CHANGES_RESULT: 'success',
      DOCS_ONLY: 'true',
      SHARD_RESULT: 'skipped',
      CHECKS_RESULT: 'skipped',
      BROWSER_RESULT: 'skipped',
      LINUX_RESULT: 'skipped',
      DOCS_TESTS_RESULT: 'success',
    }
    expect(evaluateDesktopGate(script, allGreenDocsPr)).toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenDocsPr, DOCS_TESTS_RESULT: 'failure' })).not.toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenDocsPr, DOCS_TESTS_RESULT: 'skipped' })).not.toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenDocsPr, CHANGES_RESULT: 'failure' })).not.toBe(0)
    expect(evaluateDesktopGate(script, { ...allGreenDocsPr, CHECKS_RESULT: 'failure' })).not.toBe(0)
  })
})
