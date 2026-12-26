import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const HEAVY_UNIT_GROUPS = Object.freeze({
  'heavy-1': Object.freeze([
    'electron/services/__tests__/import-generation-budget.test.ts',
    'electron/services/__tests__/corrupt-review-cycle-export.test.ts',
    'electron/services/__tests__/finalization-generation.test.ts',
  ]),
  'heavy-2': Object.freeze([
    'electron/services/__tests__/main-generation-owner.test.ts',
    'electron/services/__tests__/project-peek-readonly.test.ts',
    'scripts/__tests__/smoke-win-installer.test.ts',
  ]),
})

export const ALL_HEAVY_UNIT_FILES = Object.freeze(Object.values(HEAVY_UNIT_GROUPS).flat())

export const REGULAR_SHARD_COUNT = 7

const shardRange = count => Object.freeze(Array.from({ length: count }, (_, index) => `${index + 1}/${count}`))

export const UNIT_LEGS_BY_MACHINES = Object.freeze({
  '1': shardRange(1),
  '4': shardRange(4),
  '9': Object.freeze([...Object.keys(HEAVY_UNIT_GROUPS), ...shardRange(REGULAR_SHARD_COUNT)]),
})

const PLAIN_SHARDS = new Set([...UNIT_LEGS_BY_MACHINES['1'], ...UNIT_LEGS_BY_MACHINES['4']])
const EXCLUDING_HEAVY_SHARDS = new Set(shardRange(REGULAR_SHARD_COUNT))

export function resolveUnitLegPlan(leg) {
  if (typeof leg === 'string' && Object.hasOwn(HEAVY_UNIT_GROUPS, leg)) {
    const files = HEAVY_UNIT_GROUPS[leg]
    return { kind: 'heavy', leg, files, vitestArgs: [...files] }
  }
  if (typeof leg === 'string' && EXCLUDING_HEAVY_SHARDS.has(leg)) {
    return {
      kind: 'regular-excluding-heavy',
      leg,
      excludedFiles: ALL_HEAVY_UNIT_FILES,
      vitestArgs: [...ALL_HEAVY_UNIT_FILES.map(spec => `--exclude=${spec}`), `--shard=${leg}`],
    }
  }
  if (typeof leg === 'string' && PLAIN_SHARDS.has(leg)) {
    return { kind: 'plain-shard', leg, vitestArgs: [`--shard=${leg}`] }
  }
  throw new Error(`Unsupported TEST_SHARD value: ${String(leg)}`)
}

export function summarizeUnitShardReport({ leg, report, cwd = process.cwd(), testedCommit = '' }) {
  const plan = resolveUnitLegPlan(leg)
  const fileSummaries = report.testResults.map((suite) => {
    const counts = {}
    for (const test of suite.assertionResults) counts[test.status] = (counts[test.status] || 0) + 1
    return {
      file: path.relative(cwd, suite.name).split(path.sep).join('/'),
      status: suite.status,
      tests: suite.assertionResults.length,
      counts,
    }
  })
  const summary = {
    testedCommit,
    shard: leg,
    files: report.testResults.length,
    tests: report.numTotalTests,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
    pending: report.numPendingTests,
    todo: report.numTodoTests,
    success: report.success,
  }
  if (summary.files < 1 || summary.tests < 1) {
    throw new Error(`Empty unit test shard: ${leg}`)
  }
  if (plan.kind === 'heavy') {
    const actual = fileSummaries.map(entry => entry.file).sort()
    const expected = [...plan.files].sort()
    if (actual.length !== expected.length || actual.some((file, index) => file !== expected[index])) {
      throw new Error(`Expected heavy files [${expected.join(', ')}] in ${leg}, got [${actual.join(', ')}]`)
    }
  }
  return { fileSummaries, summary }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [command, leg, reportPath] = process.argv.slice(2)
    if (command === 'run') {
      if (!reportPath) throw new Error('Missing unit test report output path')
      const plan = resolveUnitLegPlan(leg)
      const result = spawnSync(
        process.execPath,
        [
          'node_modules/vitest/vitest.mjs',
          'run',
          '--reporter=default',
          '--reporter=./scripts/vitest-worker-diagnostics.cjs',
          '--fileParallelism=false',
          ...plan.vitestArgs,
          '--reporter=json',
          `--outputFile.json=${reportPath}`,
        ],
        { stdio: 'inherit' },
      )
      if (result.error) throw result.error
      process.exit(result.status ?? 1)
    } else if (command === 'record') {
      if (!reportPath || !existsSync(reportPath)) {
        throw new Error(`Missing unit test report: ${reportPath ?? ''}`)
      }
      const report = JSON.parse(readFileSync(reportPath, 'utf8'))
      const { fileSummaries, summary } = summarizeUnitShardReport({
        leg,
        report,
        testedCommit: process.env.TESTED_COMMIT ?? '',
      })
      for (const entry of fileSummaries) console.log(`CI_UNIT_FILE=${JSON.stringify(entry)}`)
      console.log(`CI_UNIT_RESULT=${JSON.stringify(summary)}`)
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          `Commit ${summary.testedCommit}, shard ${summary.shard}: ${summary.files} files, ${summary.tests} tests, ${summary.passed} passed, ${summary.failed} failed, ${summary.pending} pending, ${summary.todo} todo.\n`,
        )
      }
    } else {
      throw new Error(`Unsupported subcommand: ${String(command)}`)
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
