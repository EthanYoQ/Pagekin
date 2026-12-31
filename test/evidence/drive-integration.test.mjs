import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateBuildManifest } from '../../scripts/evidence/build-manifest.mjs'
import { loadCatalogFile } from '../../scripts/evidence/scenario-catalog.mjs'
import { EXIT_CODES, verifyEvidence } from '../../scripts/evidence/verify-evidence.mjs'
import {
  assertPaperInkDialogVisibility,
  buildSanitizedProvenance,
  classifyExternalRequestsState,
  driveSessions,
  evaluateSurfaceGeometry,
  parseArgs,
  sessionIsClean,
  verifyBuildBeforeLaunch,
} from '../../scripts/redesign/drive.mjs'
import { assertNoSpuriousAuthRetries, AUTH401_SCENARIOS } from '../../scripts/redesign/auth401-scenarios.mjs'
import { parseTailwindColorScaleBaseline, tailwindScaleAdditions } from '../../scripts/check-baseline-shrink.mjs'

const { afterEach, test } = process.env.VITEST ? await import('vitest') : await import('node:test')
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DRIVE_CLI = path.join(REPO_ROOT, 'scripts', 'redesign', 'drive.mjs')
const SHRINK_CLI = path.join(REPO_ROOT, 'scripts', 'check-baseline-shrink.mjs')
const tempDirs = []
const makeTempDir = prefix => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tempDirs.push(dir); return dir }
const writeJson = (filePath, data) => { fs.mkdirSync(path.dirname(filePath), { recursive: true }); fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8') }

function createBuiltTempRepo() {
  const repo = makeTempDir('pagekin-drive-repo-')
  const write = map => {
    for (const [rel, content] of Object.entries(map)) {
      const full = path.join(repo, rel)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, content, 'utf8')
    }
  }
  const helperFiles = process.platform === 'win32'
    ? { 'electron/security/windows-safe-file-system.exe': 'MZ-stub' }
    : process.platform === 'darwin'
      ? { 'electron/security/darwin-safe-file-system': 'mach-o-stub' }
      : {}
  write({
    '.gitignore': 'dist/\ndist-electron/\nnode_modules/\n',
    'package.json': JSON.stringify({ name: 'pagekin-drive-test', packageManager: 'pnpm@11.11.0', devDependencies: { electron: '44.9.3' } }),
    'tsconfig.json': '{}',
    'vite.config.ts': 'export default {}\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    ...helperFiles,
  })
  for (const args of [['init', '-q'], ['config', 'user.email', 't@e.co'], ['config', 'user.name', 'T'], ['add', '.'], ['commit', '-q', '-m', 'init']]) {
    execFileSync('git', args, { cwd: repo, windowsHide: true })
  }
  write({
    'dist/index.html': '<!doctype html><script src="./assets/app.js"></script>\n',
    'dist/assets/app.js': 'console.log("app-v1")\n',
    'dist-electron/main.js': 'console.log("main-v1")\n',
    'dist-electron/preload.mjs': 'console.log("preload-v1")\n',
    'node_modules/electron/package.json': JSON.stringify({ name: 'electron', version: '44.9.3' }),
    'node_modules/.modules.yaml': JSON.stringify({ packageManager: 'pnpm@11.11.0' }),
  })
  const manifest = generateBuildManifest({ repoRoot: repo, buildId: 'build-drive-test', targetKind: 'source-dev-build', platform: process.platform, arch: process.arch })
  const manifestPath = path.join(makeTempDir('pagekin-drive-man-'), 'manifest.json')
  writeJson(manifestPath, manifest)
  return { repo, manifest, manifestPath }
}

afterEach(() => { for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

test('drive.mjs pre-launch build verification passes on clean manifest and fails closed with BUILD_MISMATCH on tamper/SHA/dirty/unreadable without launching Electron', () => {
  const { repo, manifest, manifestPath } = createBuiltTempRepo()
  const okCheck = verifyBuildBeforeLaunch(parseArgs([
    '--scenario', 'settings', '--app-root', repo, '--build-manifest', manifestPath, '--expected-sha', manifest.sourceSha,
  ]))
  assert.equal(okCheck.ok, true)
  assert.equal(okCheck.code, 'OK')
  assert.equal(okCheck.manifestFile, 'manifest.json')
  assert.match(okCheck.manifestDigest, /^[0-9a-f]{64}$/u)

  const runDrive = extraArgs => {
    const out = makeTempDir('pagekin-drive-out-')
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_OPTIONS'))
    const res = spawnSync(process.execPath, [DRIVE_CLI, '--scenario', 'settings', '--app-root', repo, '--out', out, ...extraArgs], { encoding: 'utf8', env })
    const receiptPath = path.join(out, 'settings-light.json')
    const records = fs.existsSync(receiptPath) ? JSON.parse(fs.readFileSync(receiptPath, 'utf8')) : null
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, records }
  }

  const wrongSha = runDrive(['--build-manifest', manifestPath, '--expected-sha', 'a'.repeat(40)])
  assert.equal(wrongSha.status, 1)
  assert.match(wrongSha.stderr, /BUILD_MISMATCH/)
  assert.equal(wrongSha.records[0].code, 'BUILD_MISMATCH')
  assert.equal(wrongSha.records[0].buildMismatch, true)
  assert.equal(wrongSha.records[0].externalRequests, null)
  assert.equal(wrongSha.records[0].externalRequestsState, 'UNKNOWN')
  assert.equal(wrongSha.records[0].externalRequestsMonitorActive, false)

  const missingManifest = runDrive(['--build-manifest', path.join(repo, 'no-such-manifest.json')])
  assert.equal(missingManifest.status, 1)
  assert.ok(missingManifest.records[0].buildVerification.reasons.includes('BUILD_MANIFEST_UNREADABLE'))

  fs.writeFileSync(path.join(repo, 'dist/assets/app.js'), 'console.log("tampered")\n', 'utf8')
  const tampered = runDrive(['--build-manifest', manifestPath, '--expected-sha', manifest.sourceSha])
  assert.equal(tampered.status, 1)
  assert.ok(tampered.records[0].buildVerification.reasons.includes('OUTPUT_HASH_MISMATCH:dist/assets/app.js'))
  fs.writeFileSync(path.join(repo, 'dist/assets/app.js'), 'console.log("app-v1")\n', 'utf8')

  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'untracked\n', 'utf8')
  const dirty = runDrive(['--build-manifest', manifestPath, '--expected-sha', manifest.sourceSha])
  assert.equal(dirty.status, 1)
  assert.ok(dirty.records[0].buildVerification.reasons.includes('DIRTY_WORKTREE_FORBIDDEN'))
})

test('drive.mjs emits sanitized provenance and 3-state externalRequests that validate directly against verifyEvidence', async () => {
  const { repo, manifest, manifestPath } = createBuiltTempRepo()
  const buildCheck = verifyBuildBeforeLaunch(parseArgs([
    '--scenario', 'settings', '--app-root', repo, '--build-manifest', manifestPath, '--expected-sha', manifest.sourceSha, '--host', 'agy',
  ]))
  const fakeUserData = path.join(makeTempDir('pagekin-secret-root-'), 'iso-123', 'userData')
  const provenance = buildSanitizedProvenance({
    buildContext: buildCheck,
    appRoot: repo,
    appPath: repo,
    userDataDir: fakeUserData,
    targetKind: 'source-dev-build',
    keySourceLabel: 'real-env:SILICONFLOW_API_KEY',
    host: 'agy',
  })
  assert.equal(provenance.headSha, manifest.sourceSha)
  assert.equal(provenance.buildId, manifest.buildId)
  assert.equal(provenance.targetKind, 'source-dev-build')
  assert.equal(provenance.buildKind, 'source-dev-build')
  assert.equal(provenance.manifestFile, 'manifest.json')
  assert.match(provenance.manifestDigest, /^[0-9a-f]{64}$/u)
  assert.equal(provenance.userDataDir, 'iso-123/userData')
  assert.equal(provenance.keySourceLabel, 'real-env:SILICONFLOW_API_KEY')
  assert.equal(provenance.host, 'agy')
  assert.equal(JSON.stringify(provenance).includes(os.tmpdir()), false)

  const evidenceDir = makeTempDir('pagekin-ev-dir-')
  const catalogPath = path.join(makeTempDir('pagekin-cat-'), 'single.json')
  writeJson(catalogPath, {
    profile: 'single-settings',
    entries: [{
      scenarioId: 'settings', platform: process.platform, architecture: process.arch,
      locale: 'zh-CN', theme: 'light', mode: 'static', variant: 'default',
    }],
  })
  const digest = loadCatalogFile(catalogPath).digest
  const origWrite = process.stdout.write
  const origErr = process.stderr.write
  process.stdout.write = () => true
  process.stderr.write = () => true
  let code
  try {
    code = await driveSessions({
      sessions: [['settings', ['settings']]],
      options: { out: evidenceDir, theme: 'light', scenario: 'settings' },
      realKey: null,
      buildContext: buildCheck,
      makeRoots: () => ({ root: path.dirname(fakeUserData), userData: fakeUserData }),
      run: async (_sessionName, names, options) => names.map(scenario => ({
        scenario, theme: options.theme, platform: process.platform, architecture: process.arch,
        locale: 'zh-CN', mode: 'static', variant: 'default', rc: 0, exitCode: 0,
        quit: { forced: false }, residualProcesses: [], externalWrites: [],
        externalRequests: [], externalRequestsState: 'CLEAR', externalRequestsMonitorActive: true,
        monitorLostAfterRestart: false, externalRequestsCoverageIncomplete: false, earlyCrash: false,
        provenance,
      })),
    })
  } finally {
    process.stdout.write = origWrite
    process.stderr.write = origErr
  }
  assert.equal(code, 0)
  const verified = await verifyEvidence({
    expectedSha: manifest.sourceSha, profile: 'single-settings', evidenceDir,
    catalogFile: catalogPath, expectedCatalogDigest: digest, buildManifestPath: manifestPath,
    repoRoot: repo, platform: process.platform, architecture: process.arch,
  })
  assert.equal(verified.verdict, 'PASS')
  assert.equal(verified.exitCode, EXIT_CODES.PASS)
  assert.equal(verified.externalRequests.clear, 1)
  assert.equal(verified.coverage.passed, 1)
  assert.equal(verified.coverage.expected, 1)
})

test('3-state externalRequests fails closed on DETECTED and UNKNOWN and drive.mjs has zero ?? [] fallback', async () => {
  assert.equal(classifyExternalRequestsState({ requests: [], monitorActive: true }), 'CLEAR')
  assert.equal(classifyExternalRequestsState({ requests: ['https://tracker.invalid'], monitorActive: true }), 'DETECTED')
  assert.equal(classifyExternalRequestsState({ requests: ['https://tracker.invalid'], monitorActive: false }), 'DETECTED')
  assert.equal(classifyExternalRequestsState({ requests: null, monitorActive: true }), 'UNKNOWN')
  assert.equal(classifyExternalRequestsState({ requests: [], monitorActive: false }), 'UNKNOWN')
  assert.equal(classifyExternalRequestsState({ requests: [], monitorActive: true, monitorLostAfterRestart: true }), 'UNKNOWN')
  assert.equal(classifyExternalRequestsState({ requests: [], monitorActive: true, coverageIncomplete: true }), 'UNKNOWN')
  assert.equal(classifyExternalRequestsState({ requests: [], monitorActive: true, earlyCrash: true }), 'UNKNOWN')

  const driveSource = fs.readFileSync(DRIVE_CLI, 'utf8')
  assert.equal(/externalRequests\s*\?\?\s*\[\s*\]/u.test(driveSource), false)

  const cleanBase = { failedAt: null, sessionErrors: [], residualProcesses: [], externalWrites: [], quit: { forced: false } }
  assert.equal(sessionIsClean({ ...cleanBase, externalRequestsState: 'CLEAR', externalRequestsMonitorActive: true }), true)
  assert.equal(sessionIsClean({ ...cleanBase, externalRequestsState: 'DETECTED', externalRequestsMonitorActive: true }), false)
  assert.equal(sessionIsClean({ ...cleanBase, externalRequestsState: 'UNKNOWN', externalRequestsMonitorActive: false }), false)
  assert.equal(sessionIsClean({ ...cleanBase, monitorLostAfterRestart: true }), false)
  assert.equal(sessionIsClean({ ...cleanBase, buildMismatch: true }), false)

  const out = makeTempDir('pagekin-3state-')
  const origWrite = process.stdout.write
  const origErr = process.stderr.write
  process.stdout.write = () => true
  process.stderr.write = () => true
  try {
    for (const bad of [
      { externalRequests: ['https://evil.example'], externalRequestsState: 'DETECTED', externalRequestsMonitorActive: true },
      { externalRequests: null, externalRequestsState: 'UNKNOWN', externalRequestsMonitorActive: false },
      { externalRequests: [], externalRequestsState: 'UNKNOWN', externalRequestsMonitorActive: true, monitorLostAfterRestart: true },
      { externalRequests: [], externalRequestsState: 'CLEAR', externalRequestsMonitorActive: true, earlyCrash: true },
    ]) {
      const exitCode = await driveSessions({
        sessions: [['settings', ['settings']]],
        options: { out, theme: 'light', scenario: 'settings' },
        realKey: null,
        makeRoots: () => ({ root: out }),
        run: async (_sessionName, names, options) => names.map(scenario => ({
          scenario, theme: options.theme, quit: { forced: false }, residualProcesses: [], externalWrites: [], ...bad,
        })),
      })
      assert.equal(exitCode, 1)
    }
  } finally {
    process.stdout.write = origWrite
    process.stderr.write = origErr
  }
})

test('structural .paper-ink dialog visibility check enforces non-zero bbox, 1280px zero-clipping, opacity/visibility, and non-occlusion', async () => {
  const validSurface = {
    label: '导入对话框', insidePaperInk: true, display: 'block', visibility: 'visible', opacity: 1,
    rect: { left: 160, top: 100, right: 920, bottom: 640, width: 760, height: 540 }, hitContained: true, hitTag: 'div',
  }
  const pass = evaluateSurfaceGeometry([validSurface], { viewport: { width: 1280, height: 900 }, maxWidth: 1280, scrollWidth: 1280, requireVisible: true })
  assert.equal(pass.ok, true)
  assert.deepEqual(pass.violations, [])

  const badCases = [
    [{ ...validSurface, insidePaperInk: false }, 'OUTSIDE_PAPER_INK_ROOT'],
    [{ ...validSurface, rect: { left: 100, top: 100, right: 100, bottom: 300, width: 0, height: 200 } }, 'ZERO_BOUNDING_BOX'],
    [{ ...validSurface, rect: { left: 800, top: 100, right: 1320, bottom: 600, width: 520, height: 500 } }, 'EXCEEDS_MAX_WIDTH'],
    [{ ...validSurface, hitContained: false, hitTag: 'aside' }, 'OCCLUDED_BY_OTHER_ELEMENT'],
    [{ ...validSurface, opacity: 0 }, 'INVISIBLE_STYLE'],
    [{ ...validSurface, visibility: 'hidden' }, 'INVISIBLE_STYLE'],
  ]
  for (const [surface, expectedCode] of badCases) {
    const result = evaluateSurfaceGeometry([surface], { viewport: { width: 1280, height: 900 }, maxWidth: 1280 })
    assert.equal(result.ok, false, expectedCode)
    assert.ok(result.violations.some(v => v.code === expectedCode), `expected ${expectedCode}, got ${JSON.stringify(result.violations)}`)
  }

  const overflow = evaluateSurfaceGeometry([validSurface], { viewport: { width: 1280, height: 900 }, maxWidth: 1280, scrollWidth: 1340 })
  assert.equal(overflow.ok, false)
  assert.ok(overflow.violations.some(v => v.code === 'HORIZONTAL_OVERFLOW'))

  const fakePage = { evaluate: async () => ({ viewport: { width: 1280, height: 900 }, scrollWidth: 1280, surfaces: [validSurface] }) }
  const asserted = await assertPaperInkDialogVisibility(fakePage, { maxWidth: 1280, checkHorizontalOverflow: true, requireVisible: true })
  assert.equal(asserted.ok, true)
})

test('auth401-scenarios enforces end-of-session request-count guard against spurious post-401/403 retries', () => {
  for (const name of ['real-auth401-invalid-key', 'auth401-draft', 'auth403-fix-key']) {
    assert.equal(typeof AUTH401_SCENARIOS[name].after, 'function', `${name} must define end-of-session after hook`)
  }
  assertNoSpuriousAuthRetries({ observed: [401], expected: [401], label: 'real-auth401-invalid-key' })
  assertNoSpuriousAuthRetries({ observed: ['chat-401'], expected: ['chat-401'], label: 'auth401-draft' })
  assertNoSpuriousAuthRetries({ observed: ['chat-403', 'outline', 'prose'], expected: ['chat-403', 'outline', 'prose'], label: 'auth403-fix-key' })

  assert.throws(() => assertNoSpuriousAuthRetries({ observed: [401, 401], expected: [401], label: 'real-auth401-invalid-key' }), /额外重试请求/)
  assert.throws(() => assertNoSpuriousAuthRetries({ observed: ['chat-401', 'chat-401'], expected: ['chat-401'], label: 'auth401-draft' }), /额外重试请求/)
  assert.throws(() => assertNoSpuriousAuthRetries({ observed: ['chat-403', 'outline', 'prose', 'prose'], expected: ['chat-403', 'outline', 'prose'], label: 'auth403-fix-key' }), /额外重试请求/)
})

test('check-baseline-shrink.mjs enforces shrink-only TAILWIND_COLOR_SCALE_BASELINE even when copied outside the repo', () => {
  const realSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'check-color-literals.mjs'), 'utf8')
  const parsed = parseTailwindColorScaleBaseline(realSource)
  assert.ok(Object.keys(parsed).length >= 1)
  assert.ok(Array.isArray(parsed['src/components/settings/PromptSettings.tsx']))
  assert.deepEqual(tailwindScaleAdditions(parsed, parsed), [])
  assert.deepEqual(tailwindScaleAdditions({ 'a.tsx': ['bg-red-500/10'] }, { 'a.tsx': ['bg-red-500/10', 'bg-red-500/10'] }), [])
  const added = tailwindScaleAdditions({ 'a.tsx': ['bg-red-500/10', 'bg-red-500/10'], 'b.tsx': ['text-blue-500'] }, { 'a.tsx': ['bg-red-500/10'] })
  assert.equal(added.length, 2)

  const repo = makeTempDir('pagekin-shrink-repo-')
  const standaloneDir = makeTempDir('pagekin-shrink-runner-')
  const copiedScript = path.join(standaloneDir, 'check-baseline-shrink.mjs')
  fs.copyFileSync(SHRINK_CLI, copiedScript)
  const colorFile = path.join(repo, 'scripts', 'check-color-literals.mjs')
  fs.mkdirSync(path.dirname(colorFile), { recursive: true })
  fs.writeFileSync(colorFile, `export const TAILWIND_COLOR_SCALE_BASELINE = Object.freeze({\n  'src/a.tsx': Object.freeze(['bg-red-500/10', 'bg-red-500/10']),\n})\n`, 'utf8')
  for (const args of [['init', '-q'], ['config', 'user.email', 't@e.co'], ['config', 'user.name', 'T'], ['add', '.'], ['commit', '-q', '-m', 'base']]) {
    execFileSync('git', args, { cwd: repo, windowsHide: true })
  }

  fs.writeFileSync(colorFile, `export const TAILWIND_COLOR_SCALE_BASELINE = Object.freeze({\n  'src/a.tsx': Object.freeze(['bg-red-500/10']),\n})\n`, 'utf8')
  const shrunk = spawnSync(process.execPath, [copiedScript, 'HEAD'], { cwd: repo, encoding: 'utf8' })
  assert.equal(shrunk.status, 0, shrunk.stderr)

  fs.writeFileSync(colorFile, `export const TAILWIND_COLOR_SCALE_BASELINE = Object.freeze({\n  'src/a.tsx': Object.freeze(['bg-red-500/10', 'bg-red-500/10', 'bg-red-500/10']),\n})\n`, 'utf8')
  const ratcheted = spawnSync(process.execPath, [copiedScript, 'HEAD'], { cwd: repo, encoding: 'utf8' })
  assert.equal(ratcheted.status, 1)
  assert.match(ratcheted.stderr, /TAILWIND|bg-red-500\/10/)
})

test('generateBuildManifest tolerates preserved mtime on verbatim public/ copies while rejecting diverged stale public copies', () => {
  const { repo } = createBuiltTempRepo()
  const pubFile = path.join(repo, 'public', 'fonts', 'sample.woff2')
  const distFile = path.join(repo, 'dist', 'fonts', 'sample.woff2')
  fs.mkdirSync(path.dirname(pubFile), { recursive: true })
  fs.mkdirSync(path.dirname(distFile), { recursive: true })
  fs.writeFileSync(pubFile, 'font-bytes-v1', 'utf8')
  execFileSync('git', ['add', 'public/fonts/sample.woff2'], { cwd: repo, windowsHide: true })
  execFileSync('git', ['commit', '-q', '-m', 'add public font'], { cwd: repo, windowsHide: true })
  fs.writeFileSync(distFile, 'font-bytes-v1', 'utf8')
  const oldDate = new Date(Date.now() - 600_000)
  fs.utimesSync(pubFile, oldDate, oldDate)
  fs.utimesSync(distFile, oldDate, oldDate)
  const freshNow = new Date(Date.now() + 2_000)
  for (const rel of ['dist/index.html', 'dist/assets/app.js', 'dist-electron/main.js', 'dist-electron/preload.mjs']) {
    fs.utimesSync(path.join(repo, rel), freshNow, freshNow)
  }

  const okManifest = generateBuildManifest({ repoRoot: repo, buildId: 'b-pub-ok', targetKind: 'source-dev-build', platform: process.platform, arch: process.arch })
  assert.ok(okManifest.outputs.some(o => o.path === 'dist/fonts/sample.woff2'))

  fs.writeFileSync(distFile, 'font-bytes-stale', 'utf8')
  fs.utimesSync(distFile, oldDate, oldDate)
  assert.throws(
    () => generateBuildManifest({ repoRoot: repo, buildId: 'b-pub-stale', targetKind: 'source-dev-build', platform: process.platform, arch: process.arch }),
    /STALE_BUILD_OUTPUTS/,
  )
})
