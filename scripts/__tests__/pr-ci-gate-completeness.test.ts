import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const WORKFLOW_PATH = resolve(import.meta.dirname, '../../.github/workflows/pr-ci.yml')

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

function desktopGateScript(workflow: string): { needs: string[]; script: string } {
  const block = jobBlock(workflow, 'desktop')
  const needsMatch = /^ {4}needs:\s*\[([^\]]+)\]/mu.exec(block)
  expect(needsMatch, 'desktop job needs list').not.toBeNull()
  const needs = needsMatch![1]!.split(',').map(item => item.trim()).filter(Boolean)
  const lines = block.split('\n')
  const runAt = lines.findIndex(line => line.trim() === 'run: |')
  expect(runAt).toBeGreaterThanOrEqual(0)
  const body = lines.slice(runAt + 1).filter(line => line.trim() !== '')
  const indent = Math.min(...body.map(line => line.length - line.trimStart().length))
  const script = body.map(line => line.slice(indent)).join('\n')
  return { needs, script }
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

describe('PR CI parallel topology and merge gate completeness', () => {
  it('keeps pr-ci.yml free of inline YAML comments per ADR-0034', () => {
    const commentLines = readWorkflow()
      .split(/\r?\n/u)
      .filter(line => /^\s*#/u.test(line))
    expect(commentLines).toEqual([])
  })

  it('splits static checks and build, browser shards, and 8-way unit shards into parallel Windows jobs', () => {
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
    expect(unitBlock).toContain('[1,2,3,4,5,6,7,8]')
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

  it('wires every non-push PR job into Desktop PR CI (Windows) and fails closed on any failure or unexpected skip', () => {
    const workflow = readWorkflow()
    expect(jobBlock(workflow, 'desktop')).toContain('name: Desktop PR CI (Windows)')
    const { needs, script } = desktopGateScript(workflow)
    expect(needs).toEqual([
      'changes',
      'desktop-tests',
      'desktop-checks',
      'desktop-browser-tests',
      'linux-tests',
      'docs-tests',
    ])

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
