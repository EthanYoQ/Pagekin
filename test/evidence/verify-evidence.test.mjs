import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateBuildManifest } from '../../scripts/evidence/build-manifest.mjs'
import { renderDecisionCard, renderEvidenceSummary, summarizeDispositions } from '../../scripts/evidence/summarize-evidence.mjs'
import { evaluateExternalRequests } from '../../scripts/evidence/validate-receipt.mjs'
import { EXIT_CODES, verifyEvidence } from '../../scripts/evidence/verify-evidence.mjs'

const { afterEach, test } = process.env.VITEST ? await import('vitest') : await import('node:test')
const CLI_PATH = fileURLToPath(new URL('../../scripts/evidence/verify-evidence.mjs', import.meta.url))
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
  }
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repo, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  for (const args of [['init', '-q'], ['config', 'user.email', 't@e.co'], ['config', 'user.name', 'T'], ['add', '.'], ['commit', '-q', '-m', 'init']]) {
    execFileSync('git', args, { cwd: repo, windowsHide: true })
  }
  return { repo, manifest: generateBuildManifest({ repoRoot: repo, buildId: 'b-valid' }) }
}

const makeCatalog = count => ({
  profile: 'synthetic',
  entries: Array.from({ length: count }, (_, i) => ({
    scenarioId: `sc-${String(i + 1).padStart(4, '0')}`,
    platform: 'win32', architecture: 'x64', locale: 'zh-CN', theme: 'light', mode: 'mock', variant: 'default',
  })),
})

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

test('case 1: valid build manifest and complete clean receipts pass with exit 0', () => {
  const { repo, manifest } = createRepoWithBuild()
  const evidenceDir = makeTempDir('pagekin-ev-pass-')
  const catalogPath = path.join(makeTempDir('pagekin-cat-'), 'catalog.json')
  const manifestPath = path.join(makeTempDir('pagekin-man-'), 'manifest.json')
  writeJson(catalogPath, makeCatalog(3))
  writeJson(manifestPath, manifest)
  writeJson(path.join(evidenceDir, 'run.json'), ['sc-0001', 'sc-0002', 'sc-0003'].map(id => makeCleanReceipt(id, { headSha: manifest.sourceSha })))

  const res = runCli(['--sha', manifest.sourceSha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--build-manifest', manifestPath, '--repo', repo, '--require-clean'])
  assert.deepEqual([res.status, res.parsed.verdict, res.parsed.coverage.passed, res.parsed.coverage.expected, res.parsed.externalRequests.clear], [EXIT_CODES.PASS, 'PASS', 3, 3, 3])
})

test('case 2 & 3: stale worktree build and swapped renderer file fail with BUILD_MISMATCH exit 1', () => {
  const { repo, manifest } = createRepoWithBuild()
  const evidenceDir = makeTempDir('pagekin-ev-build-')
  const catalogPath = path.join(makeTempDir('pagekin-cat-'), 'catalog.json')
  const manifestPath = path.join(makeTempDir('pagekin-man-'), 'manifest.json')
  writeJson(catalogPath, makeCatalog(1))
  writeJson(manifestPath, manifest)
  writeJson(path.join(evidenceDir, 'run.json'), [makeCleanReceipt('sc-0001', { headSha: manifest.sourceSha })])

  fs.writeFileSync(path.join(repo, 'dist/assets/app.js'), 'console.log("swapped")\n', 'utf8')
  const swapped = runCli(['--sha', manifest.sourceSha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--build-manifest', manifestPath, '--repo', repo])
  assert.deepEqual([swapped.status, swapped.parsed.verdict, swapped.parsed.build.code], [EXIT_CODES.FAIL, 'FAIL', 'BUILD_MISMATCH'])

  fs.writeFileSync(path.join(repo, 'dist/assets/app.js'), 'console.log("app-v1")\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'note.txt'), 'advance\n', 'utf8')
  execFileSync('git', ['add', 'note.txt'], { cwd: repo, windowsHide: true })
  execFileSync('git', ['commit', '-q', '-m', 'stale'], { cwd: repo, windowsHide: true })
  const stale = runCli(['--sha', manifest.sourceSha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--build-manifest', manifestPath, '--repo', repo])
  assert.deepEqual([stale.status, stale.parsed.build.code], [EXIT_CODES.FAIL, 'BUILD_MISMATCH'])
})

test('case 4 & 5: cross-SHA spliced receipts and partial coverage 58/828 fail with exit 1', async () => {
  const shaA = 'a'.repeat(40)
  const shaB = 'b'.repeat(40)
  const shaDir = makeTempDir('pagekin-ev-sha-')
  const shaCat = path.join(makeTempDir('pagekin-cat-'), 'two.json')
  writeJson(shaCat, makeCatalog(2))
  writeJson(path.join(shaDir, 'run.json'), [makeCleanReceipt('sc-0001', { headSha: shaA }), makeCleanReceipt('sc-0002', { headSha: shaB })])
  const spliced = await verifyEvidence({ expectedSha: shaA, evidenceDir: shaDir, catalogFile: shaCat })
  assert.deepEqual([spliced.verdict, spliced.exitCode, spliced.failed.length], ['FAIL', EXIT_CODES.FAIL, 1])
  assert.ok(spliced.failed[0].reasons.some(r => r.startsWith('CROSS_SHA_MISMATCH:')))

  const partialDir = makeTempDir('pagekin-ev-partial-')
  const partialCat = path.join(makeTempDir('pagekin-cat-'), '828.json')
  writeJson(partialCat, makeCatalog(828))
  writeJson(path.join(partialDir, 'partial.json'), Array.from({ length: 58 }, (_, i) => makeCleanReceipt(`sc-${String(i + 1).padStart(4, '0')}`, { headSha: shaA })))
  const partial = await verifyEvidence({ expectedSha: shaA, evidenceDir: partialDir, catalogFile: partialCat })
  assert.deepEqual([partial.verdict, partial.coverage.passed, partial.coverage.expected, partial.missing.length], ['FAIL', 58, 828, 770])
})

test('case 6: duplicate scenarios inflating 830/829 never exceed 100%, report duplicates separately, and fail on missing or prior failure', async () => {
  const sha = 'd'.repeat(40)
  const evidenceDir = makeTempDir('pagekin-ev-dup-')
  const catalogPath = path.join(makeTempDir('pagekin-cat-'), '829.json')
  writeJson(catalogPath, makeCatalog(829))
  const receipts = Array.from({ length: 828 }, (_, i) => makeCleanReceipt(`sc-${String(i + 1).padStart(4, '0')}`, { headSha: sha }))
  receipts.push(makeCleanReceipt('sc-0001', { headSha: sha }), makeCleanReceipt('sc-0002', { headSha: sha }))
  assert.equal(receipts.length, 830)
  writeJson(path.join(evidenceDir, 'inflated.json'), receipts)

  const inflated = await verifyEvidence({ expectedSha: sha, evidenceDir, catalogFile: catalogPath })
  assert.deepEqual([inflated.verdict, inflated.coverage.expected, inflated.coverage.passed, inflated.missing.length, inflated.duplicates.length], ['FAIL', 829, 828, 1, 2])
  assert.ok(inflated.coverage.ratio < 1)

  const retryDir = makeTempDir('pagekin-ev-retry-')
  const smallCat = path.join(makeTempDir('pagekin-cat-'), 'small.json')
  writeJson(smallCat, makeCatalog(1))
  writeJson(path.join(retryDir, 'retry.json'), [makeCleanReceipt('sc-0001', { headSha: sha, extra: { error: 'first attempt crashed' } }), makeCleanReceipt('sc-0001', { headSha: sha })])
  const hidden = await verifyEvidence({ expectedSha: sha, evidenceDir: retryDir, catalogFile: smallCat })
  assert.deepEqual([hidden.verdict, hidden.coverage.passed, hidden.failed.length, hidden.duplicates.length], ['FAIL', 0, 1, 1])
})

test('case 7, 8, 9: forced quit, residual processes, and unauthorized external request fail with exit 1', () => {
  const sha = 'e'.repeat(40)
  const catalogPath = path.join(makeTempDir('pagekin-cat-'), 'one.json')
  writeJson(catalogPath, makeCatalog(1))
  for (const [label, extra, reason] of [
    ['forced', { quit: { forced: true } }, 'FORCED_QUIT'],
    ['residual', { residualProcesses: [4242] }, 'RESIDUAL_PROCESSES'],
    ['external', { externalRequests: ['https://tracker.invalid/ping'] }, 'UNAUTHORIZED_EXTERNAL_REQUEST'],
  ]) {
    const dir = makeTempDir(`pagekin-ev-${label}-`)
    writeJson(path.join(dir, 'run.json'), [makeCleanReceipt('sc-0001', { headSha: sha, extra })])
    const res = runCli(['--sha', sha, '--profile', 'synthetic', '--evidence-dir', dir, '--catalog-file', catalogPath])
    assert.deepEqual([res.status, res.parsed.verdict], [EXIT_CODES.FAIL, 'FAIL'], label)
    assert.ok(res.parsed.failed[0].reasons.includes(reason), label)
    if (label === 'forced') assert.equal(res.parsed.forced.length, 1)
    if (label === 'external') assert.equal(res.parsed.externalRequests.detected, 1)
  }
  assert.equal(evaluateExternalRequests({ mode: 'real-model', externalRequests: ['https://api.siliconflow.cn/v1/chat'], externalRequestsAllowedHosts: ['https://api.siliconflow.cn'], externalRequestsMonitorActive: true }).state, 'CLEAR')
  assert.equal(evaluateExternalRequests({ mode: 'real-model', externalRequests: ['https://api.siliconflow.cn.evil.example/v1/chat'], externalRequestsAllowedHosts: ['https://api.siliconflow.cn'], externalRequestsMonitorActive: true }).state, 'DETECTED')
})

test('case 10, 11, 12: missing externalRequests, monitor lost after restart, and truncated JSON return UNVERIFIED exit 2', () => {
  const sha = 'f'.repeat(40)
  const catalogPath = path.join(makeTempDir('pagekin-cat-'), 'one.json')
  writeJson(catalogPath, makeCatalog(1))

  const missingDir = makeTempDir('pagekin-ev-missing-ext-')
  const missingRec = makeCleanReceipt('sc-0001', { headSha: sha })
  delete missingRec.externalRequests
  writeJson(path.join(missingDir, 'run.json'), [missingRec])
  const missingRes = runCli(['--sha', sha, '--profile', 'synthetic', '--evidence-dir', missingDir, '--catalog-file', catalogPath])
  assert.deepEqual([missingRes.status, missingRes.parsed.verdict, missingRes.parsed.externalRequests.unknown], [EXIT_CODES.UNVERIFIED, 'UNVERIFIED', 1])

  const restartDir = makeTempDir('pagekin-ev-restart-')
  writeJson(path.join(restartDir, 'run.json'), [makeCleanReceipt('sc-0001', { headSha: sha, extra: { monitorLostAfterRestart: true, externalRequestsMonitorActive: false } })])
  const restartRes = runCli(['--sha', sha, '--profile', 'synthetic', '--evidence-dir', restartDir, '--catalog-file', catalogPath])
  assert.deepEqual([restartRes.status, restartRes.parsed.verdict, restartRes.parsed.externalRequests.unknown], [EXIT_CODES.UNVERIFIED, 'UNVERIFIED', 1])

  const truncatedDir = makeTempDir('pagekin-ev-trunc-')
  fs.writeFileSync(path.join(truncatedDir, 'run.json'), '[{"scenario":"sc-0001","theme":"light"', 'utf8')
  const truncatedRes = runCli(['--sha', sha, '--profile', 'synthetic', '--evidence-dir', truncatedDir, '--catalog-file', catalogPath])
  assert.deepEqual([truncatedRes.status, truncatedRes.parsed.verdict, truncatedRes.parsed.externalRequests.unknown], [EXIT_CODES.UNVERIFIED, 'UNVERIFIED', 1])
})

test('case 13: produces byte-for-byte identical JSON verdict across agy, codex, and claude hosts and renders deterministic summary + decision card', () => {
  const sha = '1'.repeat(40)
  const evidenceDir = makeTempDir('pagekin-ev-hosts-')
  const catalogPath = path.join(makeTempDir('pagekin-cat-'), 'two.json')
  writeJson(catalogPath, makeCatalog(2))
  writeJson(path.join(evidenceDir, 'run.json'), [
    makeCleanReceipt('sc-0001', { headSha: sha, extra: { provenance: { headSha: sha, buildId: 'b-valid', host: 'agy' } } }),
    makeCleanReceipt('sc-0002', { headSha: sha, extra: { provenance: { headSha: sha, buildId: 'b-valid', host: 'codex' } } }),
  ])
  const outputs = ['agy', 'codex', 'claude'].map(host => runCli(['--sha', sha, '--profile', 'synthetic', '--evidence-dir', evidenceDir, '--catalog-file', catalogPath, '--host', host]))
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
    whatToDecide: '是否取消长篇导入自动拆分？',
    beforeExperience: '内容过长时自动拆分批次继续导入。',
    afterGainOrLoss: '取消后用户需要手动调整参数，部分长篇可能导入失败。',
    options: ['A. 保留自动拆分（推荐）', 'B. 取消自动拆分'],
    reversibility: '可逆，后续版本可恢复。',
    ifNoReply: '保留现有自动拆分能力。',
  }
  const md = renderEvidenceSummary(outputs[0].parsed, { dispositions, decisionCards: [card] })
  for (const field of ['要决定什么', '用户之前能做什么', '用户以后会得到或失去什么', '有哪些选择', '能否恢复', '不回复会怎样']) {
    assert.ok(md.includes(field), field)
  }
  assert.throws(() => renderDecisionCard({ ...card, whatToDecide: '是否批准架构升级？' }), /FORBIDDEN_TECHNICAL_DECISION_TITLE/)
})
