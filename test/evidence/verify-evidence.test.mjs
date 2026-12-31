import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateBuildManifest } from '../../scripts/evidence/build-manifest.mjs'
import { loadCatalogFile } from '../../scripts/evidence/scenario-catalog.mjs'
import { renderDecisionCard, renderEvidenceSummary, summarizeDispositions } from '../../scripts/evidence/summarize-evidence.mjs'
import { evaluateExternalRequests } from '../../scripts/evidence/validate-receipt.mjs'
import { EXIT_CODES, verifyEvidence } from '../../scripts/evidence/verify-evidence.mjs'

const { afterEach, test } = process.env.VITEST ? await import('vitest') : await import('node:test')
const CLI_PATH = fileURLToPath(new URL('../../scripts/evidence/verify-evidence.mjs', import.meta.url))
const tempDirs = []
const makeTempDir = prefix => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tempDirs.push(dir); return dir }
const writeJson = (filePath, data) => { fs.mkdirSync(path.dirname(filePath), { recursive: true }); fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8') }

function createRepoWithBuild(extraFiles = {}, { targetKind = 'source-dev-build', extraOutputs = [] } = {}) {
  const repo = makeTempDir('pagekin-ev-repo-')
  const write = map => { for (const [rel, content] of Object.entries(map)) { const f = path.join(repo, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content, 'utf8') } }
  write({
    '.gitignore': 'dist/\ndist-electron/\nnode_modules/\n',
    'package.json': JSON.stringify({ name: 'pagekin-ev', packageManager: 'pnpm@11.11.0', devDependencies: { electron: '44.9.3' } }),
    'tsconfig.json': '{}', 'vite.config.ts': 'export default {}\n', 'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'electron/security/windows-safe-file-system.exe': 'MZ-stub', ...extraFiles,
  })
  for (const args of [['init', '-q'], ['config', 'user.email', 't@e.co'], ['config', 'user.name', 'T'], ['add', '.'], ['commit', '-q', '-m', 'init']]) {
    execFileSync('git', args, { cwd: repo, windowsHide: true })
  }
  write({
    'dist/index.html': '<!doctype html><script src="./assets/app.js"></script>\n', 'dist/assets/app.js': 'console.log("app-v1")\n',
    'dist-electron/main.js': 'console.log("main-v1")\n', 'dist-electron/preload.mjs': 'console.log("preload-v1")\n',
    'node_modules/electron/package.json': JSON.stringify({ name: 'electron', version: '44.9.3' }),
    'node_modules/.modules.yaml': JSON.stringify({ packageManager: 'pnpm@11.11.0' }),
  })
  const manifest = generateBuildManifest({ repoRoot: repo, buildId: 'b-valid', targetKind, platform: 'win32', arch: 'x64', extraOutputs })
  const manifestPath = path.join(makeTempDir('pagekin-man-'), 'manifest.json')
  writeJson(manifestPath, manifest)
  return { repo, manifest, manifestPath }
}

function writeCatalog(count) {
  const catalogPath = path.join(makeTempDir('pagekin-cat-'), `cat-${count}.json`)
  writeJson(catalogPath, {
    profile: 'synthetic',
    entries: Array.from({ length: count }, (_, i) => ({
      scenarioId: `sc-${String(i + 1).padStart(4, '0')}`,
      platform: 'win32', architecture: 'x64', locale: 'zh-CN', theme: 'light', mode: 'mock', variant: 'default',
    })),
  })
  return { catalogPath, digest: loadCatalogFile(catalogPath).digest }
}

const makeCleanReceipt = (scenarioId, { headSha, buildId = 'b-valid', targetKind = 'source-dev-build', extra = {} } = {}) => ({
  scenario: scenarioId, theme: 'light', platform: 'win32', architecture: 'x64', locale: 'zh-CN', mode: 'mock', variant: 'default',
  rc: 0, quit: { forced: false }, residualProcesses: [], externalWrites: [], externalRequests: [],
  externalRequestsMonitorActive: true, provenance: { headSha, buildId, targetKind }, ...extra,
})

const runCli = args => {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args, '--json'], { encoding: 'utf8' })
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, parsed: res.stdout ? JSON.parse(res.stdout) : null }
}

afterEach(() => { for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

test('case 1: valid build + clean receipts pass exit 0; missing/null manifest, wrong platform, empty themes, or forged catalog fail/unverify', async () => {
  const { repo, manifest, manifestPath } = createRepoWithBuild()
  const evidenceDir = makeTempDir('pagekin-ev-pass-')
  const { catalogPath, digest } = writeCatalog(3)
  writeJson(path.join(evidenceDir, 'run.json'), ['sc-0001', 'sc-0002', 'sc-0003'].map(id => makeCleanReceipt(id, { headSha: manifest.sourceSha })))
  const baseArgs = ['--sha', manifest.sourceSha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--repo', repo]

  const ok = runCli([...baseArgs, '--catalog-digest', digest, '--build-manifest', manifestPath])
  assert.deepEqual([ok.status, ok.parsed.verdict, ok.parsed.coverage.passed, ok.parsed.coverage.expected], [EXIT_CODES.PASS, 'PASS', 3, 3])
  assert.equal(runCli([...baseArgs, '--catalog-digest', digest]).status, EXIT_CODES.UNVERIFIED)
  assert.equal(runCli([...baseArgs, '--build-manifest', manifestPath]).status, EXIT_CODES.UNVERIFIED)
  assert.equal(runCli([...baseArgs, '--catalog-digest', digest, '--build-manifest', manifestPath, '--themes', '']).status, EXIT_CODES.UNVERIFIED)
  assert.equal(runCli([...baseArgs, '--catalog-digest', digest, '--build-manifest', manifestPath, '--target-kind', '']).status, EXIT_CODES.UNVERIFIED)
  assert.equal(runCli([...baseArgs, '--catalog-digest', digest, '--build-manifest', manifestPath, '--platform', 'darwin']).status, EXIT_CODES.FAIL)

  const inst = createRepoWithBuild({ 'release/Pagekin-Setup.exe': 'MZ' }, { targetKind: 'installed-artifact', extraOutputs: ['release/Pagekin-Setup.exe'] })
  const instDir = makeTempDir('pagekin-ev-inst-')
  const instCat = writeCatalog(1)
  writeJson(path.join(instDir, 'r.json'), [makeCleanReceipt('sc-0001', { headSha: inst.manifest.sourceSha, targetKind: 'source-dev-build' })])
  const unbound = await verifyEvidence({ expectedSha: inst.manifest.sourceSha, profile: 'synthetic', evidenceDir: instDir, catalogFile: instCat.catalogPath, expectedCatalogDigest: instCat.digest, buildManifest: inst.manifest, expectedTargetKind: null, repoRoot: inst.repo })
  assert.ok(unbound.verdict === 'FAIL' && unbound.failed[0].reasons.includes('PROVENANCE_TARGET_KIND_MISMATCH:source-dev-build!=installed-artifact'))

  const forgedCatalog = { profile: 'synthetic', entries: [{ scenarioId: 'sc-0001', platform: 'win32', architecture: 'x64', locale: 'zh-CN', theme: 'light', mode: 'mock', variant: 'default' }], digest }
  const forged = await verifyEvidence({ expectedSha: manifest.sourceSha, profile: 'synthetic', evidenceDir, catalog: forgedCatalog, expectedCatalogDigest: digest, buildManifest: manifest, repoRoot: repo })
  assert.equal(forged.verdict, 'FAIL')
  assert.ok(forged.reasons.includes('CATALOG_DIGEST_MISMATCH'))
})

test('case 2 & 3: stale worktree build and swapped renderer file fail with BUILD_MISMATCH exit 1', () => {
  const { repo, manifest, manifestPath } = createRepoWithBuild()
  const evidenceDir = makeTempDir('pagekin-ev-build-')
  const { catalogPath, digest } = writeCatalog(1)
  writeJson(path.join(evidenceDir, 'run.json'), [makeCleanReceipt('sc-0001', { headSha: manifest.sourceSha })])
  const args = ['--sha', manifest.sourceSha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--catalog-digest', digest, '--build-manifest', manifestPath, '--repo', repo]

  fs.writeFileSync(path.join(repo, 'dist/assets/app.js'), 'console.log("swapped")\n', 'utf8')
  const swapped = runCli(args)
  assert.deepEqual([swapped.status, swapped.parsed.build.code], [EXIT_CODES.FAIL, 'BUILD_MISMATCH'])
  fs.writeFileSync(path.join(repo, 'dist/assets/app.js'), 'console.log("app-v1")\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'note.txt'), 'advance\n', 'utf8')
  execFileSync('git', ['add', 'note.txt'], { cwd: repo, windowsHide: true })
  execFileSync('git', ['commit', '-q', '-m', 'stale'], { cwd: repo, windowsHide: true })
  const stale = runCli(args)
  assert.deepEqual([stale.status, stale.parsed.build.code], [EXIT_CODES.FAIL, 'BUILD_MISMATCH'])
})

test('case 4 & 5: cross-SHA spliced receipts and partial coverage 58/828 fail with exit 1', async () => {
  const { repo, manifest } = createRepoWithBuild()
  const shaA = manifest.sourceSha
  const shaDir = makeTempDir('pagekin-ev-sha-')
  const shaCat = writeCatalog(2)
  writeJson(path.join(shaDir, 'run.json'), [makeCleanReceipt('sc-0001', { headSha: shaA }), makeCleanReceipt('sc-0002', { headSha: 'b'.repeat(40) })])
  const spliced = await verifyEvidence({ expectedSha: shaA, profile: 'synthetic', evidenceDir: shaDir, catalogFile: shaCat.catalogPath, expectedCatalogDigest: shaCat.digest, buildManifest: manifest, repoRoot: repo })
  assert.ok(spliced.verdict === 'FAIL' && spliced.failed[0].reasons.some(r => r.startsWith('CROSS_SHA_MISMATCH:')))

  const partialDir = makeTempDir('pagekin-ev-partial-')
  const partialCat = writeCatalog(828)
  writeJson(path.join(partialDir, 'partial.json'), Array.from({ length: 58 }, (_, i) => makeCleanReceipt(`sc-${String(i + 1).padStart(4, '0')}`, { headSha: shaA })))
  const partial = await verifyEvidence({ expectedSha: shaA, profile: 'synthetic', evidenceDir: partialDir, catalogFile: partialCat.catalogPath, expectedCatalogDigest: partialCat.digest, buildManifest: manifest, repoRoot: repo })
  assert.deepEqual([partial.verdict, partial.coverage.passed, partial.coverage.expected, partial.missing.length], ['FAIL', 58, 828, 770])
})

test('case 6: duplicate 830/829 never >100%; rejects unregistered duplicates, dangling retryOf, and prior failures', async () => {
  const { repo, manifest } = createRepoWithBuild()
  const sha = manifest.sourceSha
  const dupCat = writeCatalog(829)
  const dupDir = makeTempDir('pagekin-ev-dup-')
  const receipts = Array.from({ length: 829 }, (_, i) => makeCleanReceipt(`sc-${String(i + 1).padStart(4, '0')}`, { headSha: sha }))
  receipts.push(makeCleanReceipt('sc-0001', { headSha: sha, extra: { retryOf: 'nonexistent' } }))
  writeJson(path.join(dupDir, 'inflated.json'), receipts)
  const inflated = await verifyEvidence({ expectedSha: sha, profile: 'synthetic', evidenceDir: dupDir, catalogFile: dupCat.catalogPath, expectedCatalogDigest: dupCat.digest, buildManifest: manifest, repoRoot: repo })
  assert.deepEqual([inflated.verdict, inflated.coverage.expected, inflated.coverage.passed, inflated.duplicates.length], ['FAIL', 829, 828, 1])
  assert.ok(inflated.reasons.includes('INVALID_RETRY_REFERENCE'))

  const retryDir = makeTempDir('pagekin-ev-retry-')
  const smallCat = writeCatalog(1)
  writeJson(path.join(retryDir, 'retry.json'), [
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { attemptId: 'a1', error: 'crashed' } }),
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { attemptId: 'a2', retryOf: 'a1' } }),
  ])
  const hidden = await verifyEvidence({ expectedSha: sha, profile: 'synthetic', evidenceDir: retryDir, catalogFile: smallCat.catalogPath, expectedCatalogDigest: smallCat.digest, buildManifest: manifest, repoRoot: repo })
  assert.deepEqual([hidden.verdict, hidden.coverage.passed, hidden.failed.length], ['FAIL', 0, 1])

  const badSingleDir = makeTempDir('pagekin-ev-single-retry-')
  writeJson(path.join(badSingleDir, 'r.json'), [
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { attemptId: 'a1' } }),
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { attemptId: 'a1', retryOf: 'a1' } }),
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { attemptId: 'a1', retryOf: 'a1' } }),
  ])
  const badSingle = await verifyEvidence({ expectedSha: sha, profile: 'synthetic', evidenceDir: badSingleDir, catalogFile: smallCat.catalogPath, expectedCatalogDigest: smallCat.digest, buildManifest: manifest, repoRoot: repo })
  assert.ok(badSingle.verdict === 'FAIL' && badSingle.reasons.includes('DUPLICATE_ATTEMPT_ID') && badSingle.reasons.includes('INVALID_RETRY_REFERENCE'))
  assert.deepEqual([badSingle.duplicates[0].count, badSingle.duplicates[0].unregisteredCount], [3, 2])
})

test('case 7, 8, 9: forced quit, residual processes, unauthorized external request, and self-authorized/host:port bypass fail', () => {
  const { repo, manifest, manifestPath } = createRepoWithBuild()
  const sha = manifest.sourceSha
  const { catalogPath, digest } = writeCatalog(1)
  for (const [label, extra, reason] of [
    ['forced', { quit: { forced: true } }, 'FORCED_QUIT'],
    ['residual', { residualProcesses: [4242] }, 'RESIDUAL_PROCESSES'],
    ['external', { externalRequests: ['https://tracker.invalid/ping'] }, 'UNAUTHORIZED_EXTERNAL_REQUEST'],
    ['declared-detected', { externalRequests: [], externalRequestsState: 'DETECTED' }, 'EXTERNAL_REQUESTS_DECLARED_DETECTED'],
    ['self-auth', { realModels: [], externalRequestsAllowedHosts: ['https://evil.example'], externalRequests: ['https://evil.example'] }, 'UNAUTHORIZED_EXTERNAL_REQUEST'],
    ['wrong-target', { provenance: { headSha: sha, buildId: 'b-valid', targetKind: 'installed-artifact' } }, 'PROVENANCE_TARGET_KIND_MISMATCH:installed-artifact!=source-dev-build'],
    ['bad-retry-type', { retryOf: ['nonexistent'], attemptId: 123 }, 'MALFORMED_ATTEMPT_METADATA'],
  ]) {
    const dir = makeTempDir(`pagekin-ev-${label}-`)
    writeJson(path.join(dir, 'run.json'), [makeCleanReceipt('sc-0001', { headSha: sha, extra })])
    const res = runCli(['--sha', sha, '--profile', 'synthetic', '--evidence-dir', dir, '--catalog-file', catalogPath, '--catalog-digest', digest, '--build-manifest', manifestPath, '--repo', repo])
    assert.ok(res.status === EXIT_CODES.FAIL && res.parsed.failed[0].reasons.includes(reason), label)
  }
  const realPolicy = { expectedMode: 'real-model', allowedExternalHosts: ['https://api.siliconflow.cn', 'api.example:443'] }
  assert.equal(evaluateExternalRequests({ externalRequests: ['https://api.siliconflow.cn/v1/chat'], externalRequestsMonitorActive: true }, realPolicy).state, 'CLEAR')
  assert.equal(evaluateExternalRequests({ externalRequests: ['https://api.siliconflow.cn.evil.example/v1/chat'], externalRequestsMonitorActive: true }, realPolicy).state, 'DETECTED')
  assert.equal(evaluateExternalRequests({ externalRequests: ['evil.example:123'], externalRequestsMonitorActive: true }, realPolicy).state, 'DETECTED')
})

test('case 10, 11, 12: missing/malformed externalRequests, monitor lost, sparse receipts, and truncated JSON return UNVERIFIED exit 2', () => {
  const { repo, manifest, manifestPath } = createRepoWithBuild()
  const sha = manifest.sourceSha
  const { catalogPath, digest } = writeCatalog(1)
  const checkUnverified = dir => {
    const res = runCli(['--sha', sha, '--profile', 'synthetic', '--evidence-dir', dir, '--catalog-file', catalogPath, '--catalog-digest', digest, '--build-manifest', manifestPath, '--repo', repo])
    assert.deepEqual([res.status, res.parsed.verdict, res.parsed.externalRequests.unknown], [EXIT_CODES.UNVERIFIED, 'UNVERIFIED', 1])
  }
  const fixtures = [
    (() => { const r = makeCleanReceipt('sc-0001', { headSha: sha }); delete r.externalRequests; return r })(),
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { monitorLostAfterRestart: true, externalRequestsMonitorActive: false } }),
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { externalRequestsState: ['DETECTED'] } }),
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { monitorLostAfterRestart: 'true' } }),
    { scenario: 'sc-0001', provenance: { headSha: sha, buildId: 'b-valid' }, externalRequests: [] },
  ]
  for (const rec of fixtures) { const d = makeTempDir('pagekin-ev-unv-'); writeJson(path.join(d, 'run.json'), [rec]); checkUnverified(d) }
  const trunc = makeTempDir('pagekin-ev-trunc-')
  fs.writeFileSync(path.join(trunc, 'run.json'), '[{"scenario":"sc-0001","theme":"light"', 'utf8')
  checkUnverified(trunc)
})

test('case 13: byte-for-byte identical JSON verdict across hosts + summary, reconciliation, and decision card validation', () => {
  const { repo, manifest, manifestPath } = createRepoWithBuild()
  const sha = manifest.sourceSha
  const evidenceDir = makeTempDir('pagekin-ev-hosts-')
  const { catalogPath, digest } = writeCatalog(2)
  writeJson(path.join(evidenceDir, 'run.json'), [
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { provenance: { headSha: sha, buildId: 'b-valid', targetKind: 'source-dev-build', host: 'agy' } } }),
    makeCleanReceipt('sc-0002', { headSha: sha, extra: { provenance: { headSha: sha, buildId: 'b-valid', targetKind: 'source-dev-build', host: 'codex' } } }),
  ])
  const outputs = ['agy', 'codex', 'claude'].map(host => runCli([
    '--sha', sha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--catalog-digest', digest, '--build-manifest', manifestPath, '--repo', repo, '--host', host,
  ]))
  assert.ok(outputs[0].status === EXIT_CODES.PASS && outputs[0].stdout === outputs[1].stdout && outputs[1].stdout === outputs[2].stdout)

  const dispositions = [
    { issueId: 1539, title: '长思考被硬墙截断', status: 'FIXED', summary: '恢复按进展续写' },
    { issueId: 1591, title: '安装器提示', status: 'MITIGATED', summary: '仅补充说明' },
    { issueId: 1590, title: '设置承诺调整', status: 'SCOPE_CHANGED', summary: '经维护者确认缩窄' },
  ]
  assert.deepEqual(Object.values(summarizeDispositions(dispositions)).slice(2), [1, 1, 1])
  assert.throws(() => summarizeDispositions([{ status: 'FIXED' }]), /DISPOSITION_ISSUE_ID_MISSING/)
  assert.throws(() => summarizeDispositions([{ issueId: 1, title: 'x', summary: 'y', status: ['FIXED'] }]), /UNKNOWN_DISPOSITION_STATUS/)
  assert.throws(() => summarizeDispositions(dispositions, { expectedIssueIds: [1539, 9999] }), /MISSING_EXPECTED_ISSUE_DISPOSITION/)
  assert.throws(() => summarizeDispositions(dispositions, { expectedIssueIds: [1539] }), /UNEXPECTED_ISSUE_DISPOSITION/)

  const card = {
    whatToDecide: '是否取消长篇导入自动拆分？', beforeExperience: '内容过长时自动拆分批次继续导入。',
    afterGainOrLoss: '取消后用户需要手动调整参数，部分长篇可能导入失败。',
    options: ['A. 保留自动拆分（推荐）', 'B. 取消自动拆分'], reversibility: '可逆，后续版本可恢复。', ifNoReply: '保留现有自动拆分能力。',
  }
  const review = { schemaVersion: 1, headSha: sha, verdict: 'PASS', dispositions, decisionCards: [card] }
  const md = renderEvidenceSummary(outputs[0].parsed, { review, expectedIssueIds: [1539, 1591, 1590] })
  for (const field of ['要决定什么', '用户之前能做什么', '用户以后会得到或失去什么', '有哪些选择', '能否恢复', '不回复会怎样']) assert.ok(md.includes(field), field)
  assert.throws(() => renderDecisionCard({ ...card, whatToDecide: '数据库迁移是否批准？' }), /FORBIDDEN_TECHNICAL_DECISION_TITLE/)
  assert.throws(() => renderEvidenceSummary(outputs[0].parsed, { review: { ...review, verdict: 'FAIL' } }), /REVIEW_VERDICT_MISMATCH/)
})
