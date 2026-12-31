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

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
}

function createFakeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pagekin-manifest-'))
  tempDirs.push(dir)
  writeFiles(dir, {
    'package.json': JSON.stringify({ name: 'pagekin-fixture', packageManager: 'pnpm@11.11.0', devDependencies: { electron: '44.9.3' } }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
    'vite.config.ts': 'export default {}\n',
    'electron-builder.json5': '{ appId: "ai.novel.writer" }\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'dist/index.html': '<!doctype html><script src="./assets/index-aaa.js"></script>\n',
    'dist/assets/index-aaa.js': 'console.log("renderer-v1")\n',
    'dist-electron/main.js': 'console.log("main-v1")\n',
    'dist-electron/preload.mjs': 'console.log("preload-v1")\n',
    'electron/security/windows-safe-file-system.exe': 'MZ-stub-binary',
  })
  for (const args of [['init', '-q'], ['config', 'user.email', 't@e.co'], ['config', 'user.name', 'T'], ['add', '.'], ['commit', '-q', '-m', 'init']]) {
    execFileSync('git', args, { cwd: dir, windowsHide: true })
  }
  return dir
}

afterEach(() => { for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

test('generates and verifies a clean build manifest covering renderer, main, preload, and helper', () => {
  const repo = createFakeRepo()
  const manifest = generateBuildManifest({ repoRoot: repo, buildId: 'build-001', targetKind: 'source-dev-build' })
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.dirty, false)
  assert.deepEqual([manifest.toolchain.pnpm, manifest.toolchain.electron], ['11.11.0', '44.9.3'])
  const paths = manifest.outputs.map(item => item.path)
  for (const expected of ['dist/index.html', 'dist/assets/index-aaa.js', 'dist-electron/main.js', 'dist-electron/preload.mjs', 'electron/security/windows-safe-file-system.exe']) {
    assert.ok(paths.includes(expected), expected)
  }
  const verified = verifyBuildManifest({ repoRoot: repo, manifest, expectedSha: manifest.sourceSha, requireClean: true })
  assert.deepEqual([verified.ok, verified.status, verified.code], [true, 'PASS', 'OK'])
})

test('fails with BUILD_MISMATCH on stale build in the same worktree after HEAD advances', () => {
  const repo = createFakeRepo()
  const manifest = generateBuildManifest({ repoRoot: repo, buildId: 'build-stale' })
  writeFiles(repo, { 'README.md': 'new commit\n' })
  execFileSync('git', ['add', 'README.md'], { cwd: repo, windowsHide: true })
  execFileSync('git', ['commit', '-q', '-m', 'advance'], { cwd: repo, windowsHide: true })
  const verified = verifyBuildManifest({ repoRoot: repo, manifest })
  assert.deepEqual([verified.ok, verified.status, verified.code], [false, 'FAIL', 'BUILD_MISMATCH'])
  assert.ok(verified.reasons.some(r => r.startsWith('HEAD_SHA_MISMATCH:')))
})

test('fails with BUILD_MISMATCH when renderer output is swapped while main.js stays unchanged', () => {
  const repo = createFakeRepo()
  const manifest = generateBuildManifest({ repoRoot: repo, buildId: 'build-renderer-swap' })
  fs.writeFileSync(path.join(repo, 'dist/assets/index-aaa.js'), 'console.log("tampered")\n', 'utf8')
  const modified = verifyBuildManifest({ repoRoot: repo, manifest })
  assert.equal(modified.code, 'BUILD_MISMATCH')
  assert.ok(modified.reasons.includes('OUTPUT_HASH_MISMATCH:dist/assets/index-aaa.js'))

  fs.unlinkSync(path.join(repo, 'dist/assets/index-aaa.js'))
  fs.writeFileSync(path.join(repo, 'dist/assets/index-bbb.js'), 'console.log("v2")\n', 'utf8')
  const replaced = verifyBuildManifest({ repoRoot: repo, manifest })
  assert.equal(replaced.code, 'BUILD_MISMATCH')
  assert.ok(replaced.reasons.includes('MISSING_OUTPUT:dist/assets/index-aaa.js'))
  assert.ok(replaced.reasons.includes('UNEXPECTED_OUTPUT:dist/assets/index-bbb.js'))
})

test('rejects dirty worktree when requireClean is enabled and CLI exits 0 on pass, 1 on mismatch', () => {
  const repo = createFakeRepo()
  const manifestPath = path.join(repo, 'manifest.json')
  assert.equal(spawnSync(process.execPath, [CLI_PATH, 'generate', '--repo', repo, '--out', manifestPath, '--build-id', 'cli-1'], { encoding: 'utf8' }).status, 0)
  const dirty = spawnSync(process.execPath, [CLI_PATH, 'verify', '--repo', repo, '--manifest', manifestPath, '--require-clean'], { encoding: 'utf8' })
  assert.equal(dirty.status, 1)
  assert.equal(JSON.parse(dirty.stdout).code, 'BUILD_MISMATCH')

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pagekin-manifest-out-'))
  tempDirs.push(outDir)
  fs.unlinkSync(manifestPath)
  const extManifest = path.join(outDir, 'manifest.json')
  assert.equal(spawnSync(process.execPath, [CLI_PATH, 'generate', '--repo', repo, '--out', extManifest, '--build-id', 'cli-2'], { encoding: 'utf8' }).status, 0)
  const pass = spawnSync(process.execPath, [CLI_PATH, 'verify', '--repo', repo, '--manifest', extManifest, '--require-clean'], { encoding: 'utf8' })
  assert.equal(pass.status, 0, pass.stdout)
  assert.equal(JSON.parse(pass.stdout).status, 'PASS')
})
