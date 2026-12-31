import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateBuildManifest, verifyBuildManifest } from '../../scripts/evidence/build-manifest.mjs'

const { afterEach, test } = process.env.VITEST ? await import('vitest') : await import('node:test')
const CLI_PATH = fileURLToPath(new URL('../../scripts/evidence/build-manifest.mjs', import.meta.url))
const tempDirs = []
const WIN_HELPER = 'electron/security/windows-safe-file-system.exe'

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
}

function createFakeRepo(extraFiles = {}, { withNodeModules = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pagekin-manifest-'))
  tempDirs.push(dir)
  writeFiles(dir, {
    '.gitignore': 'dist/\ndist-electron/\nnode_modules/\n',
    'package.json': JSON.stringify({ name: 'pagekin-fixture', packageManager: 'pnpm@11.11.0', devDependencies: { electron: '^44.9.3' } }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
    'vite.config.ts': 'export default {}\n',
    'electron-builder.json5': '{ appId: "ai.novel.writer" }\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'src/app.ts': 'export const app = 1\n',
    [WIN_HELPER]: 'MZ-stub-binary',
    ...extraFiles,
  })
  for (const args of [['init', '-q'], ['config', 'user.email', 't@e.co'], ['config', 'user.name', 'T'], ['add', '.'], ['commit', '-q', '-m', 'init']]) {
    execFileSync('git', args, { cwd: dir, windowsHide: true })
  }
  writeFiles(dir, {
    'dist/index.html': '<!doctype html><script src="./assets/index-aaa.js"></script>\n',
    'dist/assets/index-aaa.js': 'console.log("renderer-v1")\n',
    'dist-electron/main.js': 'console.log("main-v1")\n',
    'dist-electron/preload.mjs': 'console.log("preload-v1")\n',
    ...(withNodeModules ? {
      'node_modules/electron/package.json': JSON.stringify({ name: 'electron', version: '44.9.3' }),
      'node_modules/.modules.yaml': JSON.stringify({ packageManager: 'pnpm@11.11.0' }),
    } : {}),
  })
  return dir
}

afterEach(() => { for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

test('generates/verifies clean manifests; rejects incomplete, stale, mixed-case/node_modules bypasses, missing electron install, and duplicate casing', () => {
  const noNmRepo = createFakeRepo({}, { withNodeModules: false })
  assert.throws(() => generateBuildManifest({ repoRoot: noNmRepo, buildId: 'b-no-nm', platform: 'win32', arch: 'x64' }), /TOOLCHAIN_METADATA_INCOMPLETE/)

  const repo = createFakeRepo({
    'docs/sample.zip': 'x',
    'release/Pagekin.app/Contents/Resources/app.asar': 'asar', 'release/Pagekin.app/Contents/MacOS/Pagekin': 'bin',
  })
  writeFiles(repo, { 'node_modules/electron/dist/electron.exe': 'MZ' })
  const manifest = generateBuildManifest({ repoRoot: repo, buildId: 'build-001', targetKind: 'source-dev-build', platform: 'win32', arch: 'x64' })
  assert.deepEqual([manifest.schemaVersion, manifest.dirty, manifest.toolchain.pnpm, manifest.toolchain.electron], [1, false, '11.11.0', '44.9.3'])
  assert.equal(verifyBuildManifest({ repoRoot: repo, manifest, expectedSha: manifest.sourceSha, expectedPlatform: 'win32', expectedArch: 'x64', expectedTargetKind: 'source-dev-build' }).ok, true)

  const oldTime = new Date(Date.now() - 120_000)
  fs.utimesSync(path.join(repo, 'dist/index.html'), oldTime, oldTime)
  assert.throws(() => generateBuildManifest({ repoRoot: repo, buildId: 'b-stale-gen', platform: 'win32', arch: 'x64' }), /STALE_BUILD_OUTPUTS/)
  const now = new Date()
  fs.utimesSync(path.join(repo, 'dist/index.html'), now, now)

  const macPkg = generateBuildManifest({
    repoRoot: repo, buildId: 'b-mac', targetKind: 'packaged-app', platform: 'darwin', arch: 'arm64',
    extraOutputs: ['release/Pagekin.app/Contents/Resources/app.asar', 'release/Pagekin.app/Contents/MacOS/Pagekin'],
  })
  assert.equal(verifyBuildManifest({ repoRoot: repo, manifest: macPkg, expectedPlatform: 'darwin', expectedArch: 'arm64', expectedTargetKind: 'packaged-app' }).ok, true)

  for (const extraOutputs of [['docs/sample.zip'], ['Electron/security/windows-safe-file-system.exe'], ['node_modules/electron/dist/electron.exe']]) {
    assert.throws(() => generateBuildManifest({ repoRoot: repo, buildId: 'b-bad', targetKind: 'installed-artifact', platform: 'win32', extraOutputs }), /INCOMPLETE_BUILD/)
  }
  const dupCase = verifyBuildManifest({ repoRoot: repo, manifest: { ...manifest, outputs: [...manifest.outputs, { path: 'DIST/index.html', sha256: manifest.outputs.find(o => o.path === 'dist/index.html').sha256 }] } })
  assert.ok(!dupCase.ok && (dupCase.reasons.includes('DUPLICATE_OUTPUT:dist/index.html') || dupCase.reasons.includes('MISSING_OUTPUT:DIST/index.html')))
  const fakeTool = verifyBuildManifest({ repoRoot: repo, manifest: { ...manifest, toolchain: { node: 'v0.0.1', pnpm: '99.0.0', electron: '0.0.1' } } })
  assert.ok(!fakeTool.ok && ['TOOLCHAIN_NODE_MISMATCH', 'TOOLCHAIN_PNPM_MISMATCH', 'TOOLCHAIN_ELECTRON_MISMATCH'].every(r => fakeTool.reasons.includes(r)))
  const cssOnly = verifyBuildManifest({ repoRoot: repo, manifest: { ...manifest, outputs: manifest.outputs.filter(o => !o.path.endsWith('.js') || o.path === 'dist-electron/main.js') } })
  assert.ok(!cssOnly.ok && cssOnly.reasons.includes('REQUIRED_OUTPUT_MISSING:dist/assets/*.js'))
})

test('fails with BUILD_MISMATCH on stale build, swapped renderer, dist-as-file ENOTDIR, or dirty worktree and enforces CLI flags', () => {
  const repo = createFakeRepo()
  const manifest = generateBuildManifest({ repoRoot: repo, buildId: 'build-stale', platform: 'win32', arch: 'x64' })
  fs.writeFileSync(path.join(repo, 'dist/assets/index-aaa.js'), 'console.log("tampered")\n', 'utf8')
  assert.ok(verifyBuildManifest({ repoRoot: repo, manifest, requireClean: false }).reasons.includes('OUTPUT_HASH_MISMATCH:dist/assets/index-aaa.js'))
  fs.unlinkSync(path.join(repo, 'dist/assets/index-aaa.js'))
  fs.writeFileSync(path.join(repo, 'dist/assets/index-bbb.js'), 'console.log("v2")\n', 'utf8')
  const swapped = verifyBuildManifest({ repoRoot: repo, manifest, requireClean: false })
  assert.ok(swapped.reasons.includes('MISSING_OUTPUT:dist/assets/index-aaa.js') && swapped.reasons.includes('UNEXPECTED_OUTPUT:dist/assets/index-bbb.js'))
  fs.rmSync(path.join(repo, 'dist'), { recursive: true, force: true })
  fs.writeFileSync(path.join(repo, 'dist'), 'not-a-dir', 'utf8')
  const enotdir = verifyBuildManifest({ repoRoot: repo, manifest, requireClean: false })
  assert.ok(!enotdir.ok && enotdir.code === 'BUILD_MISMATCH' && enotdir.reasons.includes('OUTPUT_SCAN_ERROR:ENOTDIR') && enotdir.reasons.includes('MISSING_OUTPUT:dist/index.html'))
  fs.unlinkSync(path.join(repo, 'dist'))
  writeFiles(repo, { 'dist/index.html': '<!doctype html><script src="./assets/index-aaa.js"></script>\n', 'dist/assets/index-aaa.js': 'console.log("renderer-v1")\n' })

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pagekin-manifest-out-'))
  tempDirs.push(outDir)
  const extManifest = path.join(outDir, 'manifest.json')
  assert.equal(spawnSync(process.execPath, [CLI_PATH, 'generate', '--repo', repo, '--out', extManifest, '--build-id', 'cli-1', '--platform', 'win32', '--arch', 'x64'], { encoding: 'utf8' }).status, 0)
  assert.equal(spawnSync(process.execPath, [CLI_PATH, 'verify', '--repo', repo, '--manifest', extManifest, '--target-kind', 'source-dev-build', '--platform', 'win32', '--arch', 'x64'], { encoding: 'utf8' }).status, 0)
  assert.equal(spawnSync(process.execPath, [CLI_PATH, 'verify', '--repo', repo, '--manifest', extManifest, '--target-kind', ''], { encoding: 'utf8' }).status, 2)
  const wrongKind = spawnSync(process.execPath, [CLI_PATH, 'verify', '--repo', repo, '--manifest', extManifest, '--target-kind', 'packaged-app'], { encoding: 'utf8' })
  assert.ok(wrongKind.status === 1 && JSON.parse(wrongKind.stdout).reasons.some(r => r.startsWith('TARGET_KIND_MISMATCH:')))
  writeFiles(repo, { 'README.md': 'new commit\n' })
  assert.equal(spawnSync(process.execPath, [CLI_PATH, 'verify', '--repo', repo, '--manifest', extManifest], { encoding: 'utf8' }).status, 1)
  execFileSync('git', ['add', 'README.md'], { cwd: repo, windowsHide: true })
  execFileSync('git', ['commit', '-q', '-m', 'advance'], { cwd: repo, windowsHide: true })
  assert.ok(verifyBuildManifest({ repoRoot: repo, manifest }).reasons.some(r => r.startsWith('HEAD_SHA_MISMATCH:')))
})
