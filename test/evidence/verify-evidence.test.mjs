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
const HELPER_PATH = process.platform === 'darwin' ? 'electron/security/darwin-safe-file-system' : 'electron/security/windows-safe-file-system.exe'
const tempDirs = []
const makeTempDir = prefix => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tempDirs.push(dir); return dir }
const writeJson = (filePath, data) => { fs.mkdirSync(path.dirname(filePath), { recursive: true }); fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8') }

function createRepoWithBuild() {
  const repo = makeTempDir('pagekin-ev-repo-')
  const files = {
    'package.json': JSON.stringify({ name: 'pagekin-ev', packageManager: 'pnpm@11.11.0', devDependencies: { electron: '44.9.3' } }),
    'tsconfig.json': '{}', 'vite.config.ts': 'export default {}\n', 'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'dist/index.html': '<!doctype html><script src="./assets/app.js"></script>\n',
    'dist/assets/app.js': 'console.log("app-v1")\n', 'dist-electron/main.js': 'console.log("main-v1")\n',
    'dist-electron/preload.mjs': 'console.log("preload-v1")\n', [HELPER_PATH]: 'MZ-stub',
  }
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repo, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  for (const args of [['init', '-q'], ['config', 'user.email', 't@e.co'], ['config', 'user.name', 'T'], ['add', '.'], ['commit', '-q', '-m', 'init']]) {
    execFileSync('git', args, { cwd: repo, windowsHide: true })
  }
  const manifest = generateBuildManifest({ repoRoot: repo, buildId: 'b-valid' })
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

const makeCleanReceipt = (scenarioId, { headSha, buildId = 'b-valid', extra = {} } = {}) => ({
  scenario: scenarioId, theme: 'light', platform: 'win32', architecture: 'x64', locale: 'zh-CN', mode: 'mock', variant: 'default',
  rc: 0, quit: { forced: false }, residualProcesses: [], externalWrites: [], externalRequests: [],
  externalRequestsMonitorActive: true, provenance: { headSha, buildId }, ...extra,
})

const runCli = args => {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args, '--json'], { encoding: 'utf8' })
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, parsed: res.stdout ? JSON.parse(res.stdout) : null }
}

afterEach(() => { for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

test('case 1: valid build manifest + complete clean receipts pass exit 0; missing/null manifest or unpinned catalog never pass', () => {
  const { repo, manifest, manifestPath } = createRepoWithBuild()
  const evidenceDir = makeTempDir('pagekin-ev-pass-')
  const { catalogPath, digest } = writeCatalog(3)
  writeJson(path.join(evidenceDir, 'run.json'), ['sc-0001', 'sc-0002', 'sc-0003'].map(id => makeCleanReceipt(id, { headSha: manifest.sourceSha })))

  const ok = runCli(['--sha', manifest.sourceSha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--catalog-digest', digest, '--build-manifest', manifestPath, '--repo', repo])
  assert.deepEqual([ok.status, ok.parsed.verdict, ok.parsed.coverage.passed, ok.parsed.coverage.expected, ok.parsed.externalRequests.clear], [EXIT_CODES.PASS, 'PASS', 3, 3, 3])

  const noManifest = runCli(['--sha', manifest.sourceSha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--catalog-digest', digest, '--repo', repo])
  assert.equal(noManifest.status, EXIT_CODES.UNVERIFIED)
  const nullManifestPath = path.join(makeTempDir('pagekin-null-'), 'null.json')
  fs.writeFileSync(nullManifestPath, 'null', 'utf8')
  const nullMan = runCli(['--sha', manifest.sourceSha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--catalog-digest', digest, '--build-manifest', nullManifestPath, '--repo', repo])
  assert.equal(nullMan.status, EXIT_CODES.FAIL)
  const unpinned = runCli(['--sha', manifest.sourceSha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--build-manifest', manifestPath, '--repo', repo])
  assert.equal(unpinned.status, EXIT_CODES.UNVERIFIED)
})

test('case 2 & 3: stale worktree build and swapped renderer file fail with BUILD_MISMATCH exit 1', () => {
  const { repo, manifest, manifestPath } = createRepoWithBuild()
  const evidenceDir = makeTempDir('pagekin-ev-build-')
  const { catalogPath, digest } = writeCatalog(1)
  writeJson(path.join(evidenceDir, 'run.json'), [makeCleanReceipt('sc-0001', { headSha: manifest.sourceSha })])

  fs.writeFileSync(path.join(repo, 'dist/assets/app.js'), 'console.log("swapped")\n', 'utf8')
  const swapped = runCli(['--sha', manifest.sourceSha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--catalog-digest', digest, '--build-manifest', manifestPath, '--repo', repo])
  assert.deepEqual([swapped.status, swapped.parsed.verdict, swapped.parsed.build.code], [EXIT_CODES.FAIL, 'FAIL', 'BUILD_MISMATCH'])

  fs.writeFileSync(path.join(repo, 'dist/assets/app.js'), 'console.log("app-v1")\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'note.txt'), 'advance\n', 'utf8')
  execFileSync('git', ['add', 'note.txt'], { cwd: repo, windowsHide: true })
  execFileSync('git', ['commit', '-q', '-m', 'stale'], { cwd: repo, windowsHide: true })
  const stale = runCli(['--sha', manifest.sourceSha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--catalog-digest', digest, '--build-manifest', manifestPath, '--repo', repo])
  assert.deepEqual([stale.status, stale.parsed.build.code], [EXIT_CODES.FAIL, 'BUILD_MISMATCH'])
})

test('case 4 & 5: cross-SHA spliced receipts and partial coverage 58/828 fail with exit 1', async () => {
  const { repo, manifest } = createRepoWithBuild()
  const shaA = manifest.sourceSha
  const shaB = 'b'.repeat(40)
  const shaDir = makeTempDir('pagekin-ev-sha-')
  const shaCat = writeCatalog(2)
  writeJson(path.join(shaDir, 'run.json'), [makeCleanReceipt('sc-0001', { headSha: shaA }), makeCleanReceipt('sc-0002', { headSha: shaB })])
  const spliced = await verifyEvidence({ expectedSha: shaA, profile: 'synthetic', evidenceDir: shaDir, catalogFile: shaCat.catalogPath, expectedCatalogDigest: shaCat.digest, buildManifest: manifest, repoRoot: repo })
  assert.deepEqual([spliced.verdict, spliced.exitCode, spliced.failed.length], ['FAIL', EXIT_CODES.FAIL, 1])
  assert.ok(spliced.failed[0].reasons.some(r => r.startsWith('CROSS_SHA_MISMATCH:')))

  const partialDir = makeTempDir('pagekin-ev-partial-')
  const partialCat = writeCatalog(828)
  writeJson(path.join(partialDir, 'partial.json'), Array.from({ length: 58 }, (_, i) => makeCleanReceipt(`sc-${String(i + 1).padStart(4, '0')}`, { headSha: shaA })))
  const partial = await verifyEvidence({ expectedSha: shaA, profile: 'synthetic', evidenceDir: partialDir, catalogFile: partialCat.catalogPath, expectedCatalogDigest: partialCat.digest, buildManifest: manifest, repoRoot: repo })
  assert.deepEqual([partial.verdict, partial.coverage.passed, partial.coverage.expected, partial.missing.length], ['FAIL', 58, 828, 770])
})

test('case 6: duplicate scenarios inflating 830/829 never exceed 100%, fail on unregistered duplicate, missing, or prior failure', async () => {
  const { repo, manifest } = createRepoWithBuild()
  const sha = manifest.sourceSha
  const dupCat = writeCatalog(829)
  const dupDir = makeTempDir('pagekin-ev-dup-')
  const receipts = Array.from({ length: 829 }, (_, i) => makeCleanReceipt(`sc-${String(i + 1).padStart(4, '0')}`, { headSha: sha }))
  receipts.push(makeCleanReceipt('sc-0001', { headSha: sha }))
  assert.equal(receipts.length, 830)
  writeJson(path.join(dupDir, 'inflated.json'), receipts)

  const inflated = await verifyEvidence({ expectedSha: sha, profile: 'synthetic', evidenceDir: dupDir, catalogFile: dupCat.catalogPath, expectedCatalogDigest: dupCat.digest, buildManifest: manifest, repoRoot: repo })
  assert.deepEqual([inflated.verdict, inflated.coverage.expected, inflated.coverage.passed, inflated.duplicates.length], ['FAIL', 829, 829, 1])
  assert.ok(inflated.reasons.includes('UNREGISTERED_DUPLICATE_EXECUTION'))

  const retryDir = makeTempDir('pagekin-ev-retry-')
  const smallCat = writeCatalog(1)
  writeJson(path.join(retryDir, 'retry.json'), [
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { error: 'first attempt crashed' } }),
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { retryOf: 'attempt-1' } }),
  ])
  const hidden = await verifyEvidence({ expectedSha: sha, profile: 'synthetic', evidenceDir: retryDir, catalogFile: smallCat.catalogPath, expectedCatalogDigest: smallCat.digest, buildManifest: manifest, repoRoot: repo })
  assert.deepEqual([hidden.verdict, hidden.coverage.passed, hidden.failed.length], ['FAIL', 0, 1])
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
  ]) {
    const dir = makeTempDir(`pagekin-ev-${label}-`)
    writeJson(path.join(dir, 'run.json'), [makeCleanReceipt('sc-0001', { headSha: sha, extra })])
    const res = runCli(['--sha', sha, '--profile', 'synthetic', '--evidence-dir', dir, '--catalog-file', catalogPath, '--catalog-digest', digest, '--build-manifest', manifestPath, '--repo', repo])
    assert.deepEqual([res.status, res.parsed.verdict], [EXIT_CODES.FAIL, 'FAIL'], label)
    assert.ok(res.parsed.failed[0].reasons.includes(reason), label)
  }
  const realPolicy = { expectedMode: 'real-model', allowedExternalHosts: ['https://api.siliconflow.cn', 'api.example:443'] }
  assert.equal(evaluateExternalRequests({ externalRequests: ['https://api.siliconflow.cn/v1/chat'], externalRequestsMonitorActive: true }, realPolicy).state, 'CLEAR')
  assert.equal(evaluateExternalRequests({ externalRequests: ['https://api.siliconflow.cn.evil.example/v1/chat'], externalRequestsMonitorActive: true }, realPolicy).state, 'DETECTED')
  assert.equal(evaluateExternalRequests({ externalRequests: ['evil.example:123'], externalRequestsMonitorActive: true }, realPolicy).state, 'DETECTED')
})

test('case 10, 11, 12: missing externalRequests, monitor lost/unconfirmed, incomplete receipt evidence, and truncated JSON return UNVERIFIED exit 2', () => {
  const { repo, manifest, manifestPath } = createRepoWithBuild()
  const sha = manifest.sourceSha
  const { catalogPath, digest } = writeCatalog(1)
  const checkUnverified = (dir, expectedUnknown) => {
    const res = runCli(['--sha', sha, '--profile', 'synthetic', '--evidence-dir', dir, '--catalog-file', catalogPath, '--catalog-digest', digest, '--build-manifest', manifestPath, '--repo', repo])
    assert.deepEqual([res.status, res.parsed.verdict, res.parsed.externalRequests.unknown], [EXIT_CODES.UNVERIFIED, 'UNVERIFIED', expectedUnknown])
  }

  const missingDir = makeTempDir('pagekin-ev-missing-ext-')
  const missingRec = makeCleanReceipt('sc-0001', { headSha: sha })
  delete missingRec.externalRequests
  writeJson(path.join(missingDir, 'run.json'), [missingRec])
  checkUnverified(missingDir, 1)

  const restartDir = makeTempDir('pagekin-ev-restart-')
  writeJson(path.join(restartDir, 'run.json'), [makeCleanReceipt('sc-0001', { headSha: sha, extra: { monitorLostAfterRestart: true, externalRequestsMonitorActive: false } })])
  checkUnverified(restartDir, 1)

  const sparseDir = makeTempDir('pagekin-ev-sparse-')
  writeJson(path.join(sparseDir, 'run.json'), [{ scenario: 'sc-0001', provenance: { headSha: sha, buildId: 'b-valid' }, externalRequests: [] }])
  checkUnverified(sparseDir, 1)

  const truncatedDir = makeTempDir('pagekin-ev-trunc-')
  fs.writeFileSync(path.join(truncatedDir, 'run.json'), '[{"scenario":"sc-0001","theme":"light"', 'utf8')
  checkUnverified(truncatedDir, 1)
})

test('case 13: produces byte-for-byte identical JSON verdict across hosts and validates summary + decision card + review binding', () => {
  const { repo, manifest, manifestPath } = createRepoWithBuild()
  const sha = manifest.sourceSha
  const evidenceDir = makeTempDir('pagekin-ev-hosts-')
  const { catalogPath, digest } = writeCatalog(2)
  writeJson(path.join(evidenceDir, 'run.json'), [
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { provenance: { headSha: sha, buildId: 'b-valid', host: 'agy' } } }),
    makeCleanReceipt('sc-0002', { headSha: sha, extra: { provenance: { headSha: sha, buildId: 'b-valid', host: 'codex' } } }),
  ])
  const outputs = ['agy', 'codex', 'claude'].map(host => runCli([
    '--sha', sha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--catalog-digest', digest, '--build-manifest', manifestPath, '--repo', repo, '--host', host,
  ]))
  assert.equal(outputs[0].status, EXIT_CODES.PASS)
  assert.equal(outputs[0].stdout, outputs[1].stdout)
  assert.equal(outputs[1].stdout, outputs[2].stdout)

  const dispositions = [
    { issueId: 1539, title: '长思考被硬墙截断', status: 'FIXED', summary: '恢复按进展续写' },
    { issueId: 1591, title: '安装器提示', status: 'MITIGATED', summary: '仅补充说明' },
    { issueId: 1590, title: '设置承诺调整', status: 'SCOPE_CHANGED', summary: '经维护者确认缩窄' },
  ]
  const stats = summarizeDispositions(dispositions)
  assert.deepEqual([stats.fixedCount, stats.scopeChangedCount, stats.unresolvedCount], [1, 1, 1])

  const card = {
    whatToDecide: '是否取消长篇导入自动拆分？', beforeExperience: '内容过长时自动拆分批次继续导入。',
    afterGainOrLoss: '取消后用户需要手动调整参数，部分长篇可能导入失败。',
    options: ['A. 保留自动拆分（推荐）', 'B. 取消自动拆分'], reversibility: '可逆，后续版本可恢复。', ifNoReply: '保留现有自动拆分能力。',
  }
  const review = { schemaVersion: 1, headSha: sha, verdict: 'PASS', dispositions, decisionCards: [card] }
  const md = renderEvidenceSummary(outputs[0].parsed, { review })
  for (const field of ['要决定什么', '用户之前能做什么', '用户以后会得到或失去什么', '有哪些选择', '能否恢复', '不回复会怎样']) {
    assert.ok(md.includes(field), field)
  }
  assert.throws(() => renderDecisionCard({ ...card, whatToDecide: '是否批准数据库迁移方案？' }), /FORBIDDEN_TECHNICAL_DECISION_TITLE/)
  assert.throws(() => renderEvidenceSummary(outputs[0].parsed, { review: { ...review, verdict: 'FAIL' } }), /REVIEW_VERDICT_MISMATCH/)
})
