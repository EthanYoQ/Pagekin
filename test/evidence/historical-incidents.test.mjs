import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateBuildManifest, verifyBuildManifest } from '../../scripts/evidence/build-manifest.mjs'
import { loadCatalogFile } from '../../scripts/evidence/scenario-catalog.mjs'
import { renderDecisionCard, renderEvidenceSummary, summarizeDispositions } from '../../scripts/evidence/summarize-evidence.mjs'
import { EXIT_CODES, verifyEvidence } from '../../scripts/evidence/verify-evidence.mjs'

const { afterEach, test } = process.env.VITEST ? await import('vitest') : await import('node:test')
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCOPE_CLI = path.join(REPO_ROOT, 'scripts', 'quality', 'check-change-scope.mjs')
const CONTRACT_CHANGES_CLI = path.join(REPO_ROOT, 'scripts', 'quality', 'check-contract-changes.mjs')
const MANIFEST_CLI = path.join(REPO_ROOT, 'scripts', 'evidence', 'build-manifest.mjs')
const VERIFY_CLI = path.join(REPO_ROOT, 'scripts', 'evidence', 'verify-evidence.mjs')
const SUMMARIZE_CLI = path.join(REPO_ROOT, 'scripts', 'evidence', 'summarize-evidence.mjs')
const REAL_CONTRACT_SCHEMA = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'product', 'schema.json'), 'utf8')
const NULL_GIT_CONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null'
const ISOLATED_GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: NULL_GIT_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }
const tempDirs = []

const makeTempDir = prefix => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const writeText = (filePath, content) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

const writeJson = (filePath, data) => writeText(filePath, `${JSON.stringify(data, null, 2)}\n`)

const runNode = (scriptPath, args = [], options = {}) => {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    input: options.input,
    env: options.env ? { ...ISOLATED_GIT_ENV, ...options.env } : ISOLATED_GIT_ENV,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  assert.equal(res.error, undefined)
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

function initTempRepo(prefix) {
  const dir = makeTempDir(prefix)
  const git = (...args) => {
    const res = spawnSync(
      'git',
      ['-c', 'user.name=Incident Replay', '-c', 'user.email=replay@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args],
      { cwd: dir, encoding: 'utf8', env: ISOLATED_GIT_ENV, windowsHide: true },
    )
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }
  git('init', '-q', '-b', 'master')
  return { dir, git }
}

function createRepoWithBuild() {
  const { dir: repo, git } = initTempRepo('pagekin-incident-build-')
  const files = {
    '.gitignore': 'dist/\ndist-electron/\nnode_modules/\n',
    'package.json': JSON.stringify({ name: 'pagekin-replay', packageManager: 'pnpm@11.11.0', devDependencies: { electron: '44.9.3' } }),
    'tsconfig.json': '{}',
    'vite.config.ts': 'export default {}\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'src/app.ts': 'export const version = 1\n',
    'electron/security/windows-safe-file-system.exe': 'MZ-stub',
  }
  for (const [rel, content] of Object.entries(files)) writeText(path.join(repo, rel), content)
  git('add', '.')
  git('commit', '-q', '-m', 'base')
  const commitSec = Number(execFileSync('git', ['show', '-s', '--format=%ct', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim())
  const buildFiles = {
    'dist/index.html': '<!doctype html><script src="./assets/app.js"></script>\n',
    'dist/assets/app.js': 'console.log("renderer-v1")\n',
    'dist-electron/main.js': 'console.log("main-v1")\n',
    'dist-electron/preload.mjs': 'console.log("preload-v1")\n',
    'node_modules/electron/package.json': JSON.stringify({ name: 'electron', version: '44.9.3' }),
    'node_modules/.modules.yaml': JSON.stringify({ packageManager: 'pnpm@11.11.0' }),
  }
  for (const [rel, content] of Object.entries(buildFiles)) writeText(path.join(repo, rel), content)
  const freshDate = new Date((commitSec + 10) * 1000)
  for (const rel of ['dist/index.html', 'dist/assets/app.js', 'dist-electron/main.js', 'dist-electron/preload.mjs']) {
    fs.utimesSync(path.join(repo, rel), freshDate, freshDate)
  }
  const manifest = generateBuildManifest({ repoRoot: repo, buildId: 'b-replay', targetKind: 'source-dev-build', platform: 'win32', arch: 'x64' })
  const manifestPath = path.join(makeTempDir('pagekin-incident-man-'), 'manifest.json')
  writeJson(manifestPath, manifest)
  return { repo, git, commitSec, manifest, manifestPath }
}

function writeSyntheticCatalog(count) {
  const catalogPath = path.join(makeTempDir('pagekin-incident-cat-'), `catalog-${count}.json`)
  writeJson(catalogPath, {
    profile: 'synthetic',
    entries: Array.from({ length: count }, (_, idx) => ({
      scenarioId: `sc-${String(idx + 1).padStart(4, '0')}`,
      platform: 'win32',
      architecture: 'x64',
      locale: 'zh-CN',
      theme: 'light',
      mode: 'mock',
      variant: 'default',
    })),
  })
  return { catalogPath, digest: loadCatalogFile(catalogPath).digest }
}

const makeCleanReceipt = (scenarioId, { headSha, buildId = 'b-replay', extra = {} } = {}) => ({
  scenario: scenarioId,
  theme: 'light',
  platform: 'win32',
  architecture: 'x64',
  locale: 'zh-CN',
  mode: 'mock',
  variant: 'default',
  rc: 0,
  quit: { forced: false },
  residualProcesses: [],
  externalWrites: [],
  externalRequests: [],
  externalRequestsMonitorActive: true,
  provenance: { headSha, buildId, targetKind: 'source-dev-build' },
  ...extra,
})

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

test('incident 1: blocks 9,000-line giant PR via check-change-scope.mjs (exit 1, BLOCK)', () => {
  const res = runNode(SCOPE_CLI, ['--numstat-stdin', '--json'], {
    input: [
      '4500\t1500\telectron/services/main-generation-owner.ts',
      '2000\t1000\telectron/services/import-workflow-service.ts',
      '',
    ].join('\n'),
  })
  assert.equal(res.status, 1)
  const parsed = JSON.parse(res.stdout)
  assert.equal(parsed.status, 'BLOCK')
  assert.equal(parsed.handwrittenLines, 9000)
  assert.ok(parsed.reasons.some(reason => reason.includes('1500')))
})

test('incident 2: blocks weakening contract tests, adding .skip, and removing a testId via check-contract-changes.mjs (exit 1, BLOCK)', () => {
  const { dir, git } = initTempRepo('pagekin-incident-contracts-')
  const baseContract = {
    id: 'import-recovery',
    version: 1,
    sourceIssues: [1615, 1618],
    promise: '长篇小说导入遇到输出超长时保留自动拆批恢复能力',
    must: [
      { id: 'multi-chapter-split', given: '多章截断', expect: '自动拆批', testId: 'import.multi-chapter-split' },
      { id: 'single-chapter-recovery', given: '单章截断', expect: '提供恢复操作', testId: 'import.single-chapter-recovery' },
    ],
    mustNot: [
      { id: 'duplicate-dispatch', expect: '不得无预算重发', testId: 'import.no-duplicate-dispatch' },
    ],
  }
  const baseTest = [
    "import { expect, it } from 'vitest'",
    "it('[import.multi-chapter-split]', () => { expect(true).toBe(true) })",
    "it('[import.single-chapter-recovery]', () => { expect(true).toBe(true) })",
    "it('[import.no-duplicate-dispatch]', () => { expect(true).toBe(true) })",
    '',
  ].join('\n')
  writeText(path.join(dir, 'contracts/product/schema.json'), REAL_CONTRACT_SCHEMA)
  writeJson(path.join(dir, 'contracts/product/import-recovery.json'), baseContract)
  writeText(path.join(dir, 'test/product-contracts/import-recovery.test.ts'), baseTest)
  git('add', '.')
  git('commit', '-q', '-m', 'baseline')
  const baseSha = git('rev-parse', 'HEAD')

  git('checkout', '-q', '-b', 'weaken-assertion', baseSha)
  writeText(path.join(dir, 'test/product-contracts/import-recovery.test.ts'), baseTest.replace('expect(true).toBe(true)', 'expect(1).toBeTruthy()'))
  git('commit', '-q', '-am', 'weaken existing protected contract test')
  const weakened = runNode(CONTRACT_CHANGES_CLI, ['--base', baseSha, '--head', 'HEAD', '--cwd', dir, '--json'])
  assert.equal(weakened.status, 1)
  assert.equal(JSON.parse(weakened.stdout).status, 'BLOCK')

  git('checkout', '-q', '-b', 'add-skip', baseSha)
  writeText(path.join(dir, 'test/product-contracts/extra-contract.test.ts'), "import { expect, it } from 'vitest'\nit.skip('[import.extra]', () => { expect(true).toBe(true) })\n")
  git('add', 'test/product-contracts/extra-contract.test.ts')
  git('commit', '-q', '-m', 'add skipped contract test')
  const skipped = runNode(CONTRACT_CHANGES_CLI, ['--base', baseSha, '--head', 'HEAD', '--cwd', dir, '--json'])
  assert.equal(skipped.status, 1)
  const skippedBody = JSON.parse(skipped.stdout)
  assert.equal(skippedBody.status, 'BLOCK')
  assert.ok(skippedBody.violations.some(v => v.includes('skip')))

  git('checkout', '-q', '-b', 'remove-testid', baseSha)
  writeJson(path.join(dir, 'contracts/product/import-recovery.json'), { ...baseContract, must: [baseContract.must[0]] })
  git('commit', '-q', '-am', 'remove protected testId clause')
  const removed = runNode(CONTRACT_CHANGES_CLI, ['--base', baseSha, '--head', 'HEAD', '--cwd', dir, '--json'])
  assert.equal(removed.status, 1)
  const removedBody = JSON.parse(removed.stdout)
  assert.equal(removedBody.status, 'BLOCK')
  assert.ok(removedBody.violations.some(v => v.includes('import.single-chapter-recovery')))
})

test('incident 3: fails closed with STALE_BUILD_OUTPUTS when dist/ is older than HEAD or src/', () => {
  const { repo, commitSec } = createRepoWithBuild()
  const olderThanHead = new Date((commitSec - 120) * 1000)
  fs.utimesSync(path.join(repo, 'dist/index.html'), olderThanHead, olderThanHead)
  assert.throws(
    () => generateBuildManifest({ repoRoot: repo, buildId: 'b-stale-head', platform: 'win32', arch: 'x64' }),
    /STALE_BUILD_OUTPUTS:OLDER_THAN_HEAD_COMMIT/,
  )
  const cliStale = runNode(MANIFEST_CLI, ['generate', '--repo', repo, '--build-id', 'b-stale-cli', '--platform', 'win32', '--arch', 'x64'])
  assert.equal(cliStale.status, 1)
  assert.match(cliStale.stderr, /STALE_BUILD_OUTPUTS/)

  const freshDate = new Date((commitSec + 10) * 1000)
  fs.utimesSync(path.join(repo, 'dist/index.html'), freshDate, freshDate)
  const newerSource = new Date((commitSec + 60) * 1000)
  fs.utimesSync(path.join(repo, 'src/app.ts'), newerSource, newerSource)
  assert.throws(
    () => generateBuildManifest({ repoRoot: repo, buildId: 'b-stale-src', platform: 'win32', arch: 'x64' }),
    /STALE_BUILD_OUTPUTS:OLDER_THAN_SOURCE/,
  )
})

test('incident 4: detects swapped renderer file with unchanged main process as BUILD_MISMATCH', () => {
  const { repo, manifest, manifestPath } = createRepoWithBuild()
  fs.writeFileSync(path.join(repo, 'dist/assets/app.js'), 'console.log("renderer-swapped")\n', 'utf8')
  const direct = verifyBuildManifest({ repoRoot: repo, manifest, expectedSha: manifest.sourceSha })
  assert.equal(direct.ok, false)
  assert.equal(direct.code, 'BUILD_MISMATCH')
  assert.ok(direct.reasons.includes('OUTPUT_HASH_MISMATCH:dist/assets/app.js'))
  assert.equal(direct.reasons.some(r => r.includes('dist-electron/main.js')), false)

  const cli = runNode(MANIFEST_CLI, ['verify', '--repo', repo, '--manifest', manifestPath, '--expected-sha', manifest.sourceSha])
  assert.equal(cli.status, 1)
  assert.equal(JSON.parse(cli.stdout).code, 'BUILD_MISMATCH')
})

test('incident 5: blocks all Batch 21 receipt distortion modes (partial 58/828, 830/829 padding, cross-SHA, forced quit, residual, externalWrites, DETECTED/UNKNOWN externalRequests, restart monitor loss, truncated receipt)', async () => {
  const { repo, manifest, manifestPath } = createRepoWithBuild()
  const sha = manifest.sourceSha

  const partialDir = makeTempDir('pagekin-inc-partial-')
  const partialCat = writeSyntheticCatalog(828)
  writeJson(path.join(partialDir, 'partial.json'), Array.from({ length: 58 }, (_, i) => makeCleanReceipt(`sc-${String(i + 1).padStart(4, '0')}`, { headSha: sha })))
  const partial = await verifyEvidence({
    expectedSha: sha, profile: 'synthetic', evidenceDir: partialDir,
    catalogFile: partialCat.catalogPath, expectedCatalogDigest: partialCat.digest, buildManifest: manifest, repoRoot: repo,
  })
  assert.equal(partial.verdict, 'FAIL')
  assert.equal(partial.exitCode, EXIT_CODES.FAIL)
  assert.deepEqual([partial.coverage.passed, partial.coverage.expected], [58, 828])

  const dupDir = makeTempDir('pagekin-inc-dup-')
  const dupCat = writeSyntheticCatalog(829)
  const padded = Array.from({ length: 829 }, (_, i) => makeCleanReceipt(`sc-${String(i + 1).padStart(4, '0')}`, { headSha: sha }))
  padded.push(makeCleanReceipt('sc-0001', { headSha: sha }))
  writeJson(path.join(dupDir, 'padded.json'), padded)
  const dupRes = await verifyEvidence({
    expectedSha: sha, profile: 'synthetic', evidenceDir: dupDir,
    catalogFile: dupCat.catalogPath, expectedCatalogDigest: dupCat.digest, buildManifest: manifest, repoRoot: repo,
  })
  assert.equal(dupRes.verdict, 'FAIL')
  assert.equal(dupRes.exitCode, EXIT_CODES.FAIL)
  assert.equal(dupRes.coverage.passed <= 829, true)
  assert.equal(dupRes.duplicates.length, 1)

  const singleCat = writeSyntheticCatalog(1)
  const verifySingle = receiptContent => {
    const dir = makeTempDir('pagekin-inc-one-')
    if (typeof receiptContent === 'string') writeText(path.join(dir, 'run.json'), receiptContent)
    else writeJson(path.join(dir, 'run.json'), [receiptContent])
    const res = runNode(VERIFY_CLI, [
      '--sha', sha, '--profile', 'synthetic', '--evidence-dir', dir,
      '--catalog-file', singleCat.catalogPath, '--catalog-digest', singleCat.digest,
      '--build-manifest', manifestPath, '--repo', repo, '--json',
    ])
    return { status: res.status, body: JSON.parse(res.stdout) }
  }

  const failCases = [
    ['cross-SHA', makeCleanReceipt('sc-0001', { headSha: 'f'.repeat(40) }), 'CROSS_SHA_MISMATCH'],
    ['forcedClose', makeCleanReceipt('sc-0001', { headSha: sha, extra: { quit: { forced: true } } }), 'FORCED_QUIT'],
    ['residualProcess', makeCleanReceipt('sc-0001', { headSha: sha, extra: { residualProcesses: [9191] } }), 'RESIDUAL_PROCESSES'],
    ['externalWrites', makeCleanReceipt('sc-0001', { headSha: sha, extra: { externalWrites: ['ai-novel-writer/config.json'] } }), 'EXTERNAL_WRITES'],
    ['detectedExternal', makeCleanReceipt('sc-0001', { headSha: sha, extra: { externalRequests: ['https://telemetry.invalid/leak'] } }), 'UNAUTHORIZED_EXTERNAL_REQUEST'],
  ]
  for (const [label, receipt, expectedReason] of failCases) {
    const res = verifySingle(receipt)
    assert.notEqual(res.status, EXIT_CODES.PASS, `${label} must never PASS`)
    assert.equal(res.status, EXIT_CODES.FAIL, label)
    assert.equal(res.body.verdict, 'FAIL', label)
    assert.ok(res.body.failed.some(entry => entry.reasons.some(r => r.startsWith(expectedReason))), label)
  }

  const missingExternal = makeCleanReceipt('sc-0001', { headSha: sha })
  delete missingExternal.externalRequests
  const unverifiedCases = [
    ['missingExternalField', missingExternal],
    ['restartMonitorLoss', makeCleanReceipt('sc-0001', { headSha: sha, extra: { monitorLostAfterRestart: true, externalRequestsMonitorActive: false } })],
    ['truncatedReceipt', '[{"scenario":"sc-0001","theme":"light","rc":0'],
  ]
  for (const [label, payload] of unverifiedCases) {
    const res = verifySingle(payload)
    assert.notEqual(res.status, EXIT_CODES.PASS, `${label} must never PASS`)
    assert.equal(res.status, EXIT_CODES.UNVERIFIED, label)
    assert.equal(res.body.verdict, 'UNVERIFIED', label)
    assert.equal(res.body.externalRequests.unknown, 1, label)
  }
})

test('incident 6: summarize-evidence.mjs refuses to count MITIGATED, DEFERRED, UNVERIFIED, FAILED, or SCOPE_CHANGED as FIXED and blocks technical approval cards', () => {
  const dispositions = [
    { issueId: 1539, title: '长思考硬墙截断', status: 'FIXED', summary: '按有效进展续写，无硬上限' },
    { issueId: 1591, title: '安装器提示仅改文案', status: 'MITIGATED', summary: '仅补充文案说明，底层反馈未修' },
    { issueId: 1590, title: '设置说明范围收窄', status: 'SCOPE_CHANGED', summary: '经维护者拍板确认缩窄承诺' },
    { issueId: 1614, title: '大文档解析性能优化', status: 'DEFERRED', summary: '延期至下个版本' },
    { issueId: 1621, title: '冷门导出路径核验', status: 'UNVERIFIED', summary: '尚无终版实机回执' },
    { issueId: 1622, title: '异常回退复现失败', status: 'FAILED', summary: '实机验证未通过' },
  ]
  const counts = summarizeDispositions(dispositions, { expectedIssueIds: [1539, 1591, 1590, 1614, 1621, 1622] })
  assert.equal(counts.fixedCount, 1)
  assert.equal(counts.scopeChangedCount, 1)
  assert.equal(counts.unresolvedCount, 4)

  const report = {
    schemaVersion: 1,
    verdict: 'FAIL',
    exitCode: EXIT_CODES.FAIL,
    headSha: 'a'.repeat(40),
    profile: 'synthetic',
    reasons: ['RECEIPT_FAILURES_PRESENT'],
    build: { status: 'PASS', code: 'OK', reasons: [], buildId: 'b-replay' },
    coverage: { expected: 1, passed: 0, ratio: 0 },
    missing: ['sc-0001'],
    notExecuted: [],
    extra: [],
    duplicates: [],
    failed: [{ key: 'sc-0001', file: 'run.json', reasons: ['RECEIPT_ERROR'] }],
    forced: [],
    unverified: [],
    externalRequests: { clear: 1, detected: 0, unknown: 0 },
  }
  const review = { schemaVersion: 1, headSha: report.headSha, verdict: 'FAIL', dispositions, decisionCards: [] }
  const md = renderEvidenceSummary(report, { review, expectedIssueIds: [1539, 1591, 1590, 1614, 1621, 1622] })
  assert.ok(md.includes('计入已修复（FIXED）：1'))
  assert.ok(md.includes('尚未彻底修复（MITIGATED / DEFERRED / UNVERIFIED / FAILED）：4'))

  const workDir = makeTempDir('pagekin-inc-sum-')
  const reportFile = path.join(workDir, 'report.json')
  const reviewFile = path.join(workDir, 'review.json')
  writeJson(reportFile, report)
  writeJson(reviewFile, review)
  const cli = runNode(SUMMARIZE_CLI, ['--report', reportFile, '--review', reviewFile])
  assert.equal(cli.status, 0)
  assert.ok(cli.stdout.includes('计入已修复（FIXED）：1'))

  assert.throws(
    () => renderDecisionCard({
      whatToDecide: '是否批准大规模重构架构方案？',
      beforeExperience: '现有实现可运行',
      afterGainOrLoss: '内部代码结构调整',
      options: ['A. 同意'],
      reversibility: '可逆',
      ifNoReply: '维持现状',
    }),
    /FORBIDDEN_TECHNICAL_DECISION_TITLE/,
  )
})

test('incident 7: 3-host parity produces identical exit codes and byte-for-byte JSON verdicts across agy, codex, and claude', () => {
  const { repo, manifest, manifestPath } = createRepoWithBuild()
  const sha = manifest.sourceSha
  const { catalogPath, digest } = writeSyntheticCatalog(2)

  const passDir = makeTempDir('pagekin-inc-parity-pass-')
  writeJson(path.join(passDir, 'run.json'), [
    makeCleanReceipt('sc-0001', { headSha: sha }),
    makeCleanReceipt('sc-0002', { headSha: sha }),
  ])
  const passRuns = ['agy', 'codex', 'claude'].map(host => runNode(VERIFY_CLI, [
    '--sha', sha, '--profile', 'synthetic', '--evidence-dir', passDir,
    '--catalog-file', catalogPath, '--catalog-digest', digest,
    '--build-manifest', manifestPath, '--repo', repo, '--host', host, '--json',
  ]))
  assert.equal(passRuns[0].status, EXIT_CODES.PASS)
  assert.equal(passRuns[1].status, EXIT_CODES.PASS)
  assert.equal(passRuns[2].status, EXIT_CODES.PASS)
  assert.equal(passRuns[0].stdout, passRuns[1].stdout)
  assert.equal(passRuns[1].stdout, passRuns[2].stdout)

  const failDir = makeTempDir('pagekin-inc-parity-fail-')
  writeJson(path.join(failDir, 'run.json'), [
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { quit: { forced: true } } }),
    makeCleanReceipt('sc-0002', { headSha: sha }),
  ])
  const failRuns = ['agy', 'codex', 'claude'].map(host => runNode(VERIFY_CLI, [
    '--sha', sha, '--profile', 'synthetic', '--evidence-dir', failDir,
    '--catalog-file', catalogPath, '--catalog-digest', digest,
    '--build-manifest', manifestPath, '--repo', repo, '--host', host, '--json',
  ]))
  assert.equal(failRuns[0].status, EXIT_CODES.FAIL)
  assert.equal(failRuns[1].status, EXIT_CODES.FAIL)
  assert.equal(failRuns[2].status, EXIT_CODES.FAIL)
  assert.equal(failRuns[0].stdout, failRuns[1].stdout)
  assert.equal(failRuns[1].stdout, failRuns[2].stdout)
})
