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
const HELPER_PATH = process.platform === 'darwin' ? 'electron/security/darwin-safe-file-system' : 'electron/security/windows-safe-file-system.exe'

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
    [HELPER_PATH]: 'MZ-stub-binary',
  })
  for (const args of [['init', '-q'], ['config', 'user.email', 't@e.co'], ['config', 'user.name', 'T'], ['add', '.'], ['commit', '-q', '-m', 'init']]) {
    execFileSync('git', args, { cwd: dir, windowsHide: true })
  }
  return dir
}

afterEach(() => { for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

test('generates and verifies a clean build manifest and rejects incomplete or malformed manifests', () => {
  const repo = createFakeRepo()
  const manifest = generateBuildManifest({ repoRoot: repo, buildId: 'build-001', targetKind: 'source-dev-build' })
  assert.deepEqual([manifest.schemaVersion, manifest.dirty, manifest.toolchain.pnpm, manifest.toolchain.electron], [1, false, '11.11.0', '44.9.3'])
  const verified = verifyBuildManifest({ repoRoot: repo, manifest, expectedSha: manifest.sourceSha, requireClean: true, expectedTargetKind: 'source-dev-build' })
  assert.deepEqual([verified.ok, verified.status, verified.code], [true, 'PASS', 'OK'])

  assert.throws(() => generateBuildManifest({ repoRoot: repo, buildId: 'b-inc', targetKind: 'installed-artifact' }), /INCOMPLETE_BUILD/)
  const missingMeta = verifyBuildManifest({ repoRoot: repo, manifest: { ...manifest, toolchain: null, platform: '', arch: '' } })
  assert.equal(missingMeta.ok, false)
  assert.ok(missingMeta.reasons.includes('MANIFEST_TOOLCHAIN_INVALID') && missingMeta.reasons.includes('MANIFEST_PLATFORM_MISSING'))
})

test('fails with BUILD_MISMATCH on stale build, swapped renderer output, or dirty worktree', () => {
  const repo = createFakeRepo()
  const manifest = generateBuildManifest({ repoRoot: repo, buildId: 'build-stale' })

  fs.writeFileSync(path.join(repo, 'dist/assets/index-aaa.js'), 'console.log("tampered")\n', 'utf8')
  const modified = verifyBuildManifest({ repoRoot: repo, manifest, requireClean: false })
  assert.equal(modified.code, 'BUILD_MISMATCH')
  assert.ok(modified.reasons.includes('OUTPUT_HASH_MISMATCH:dist/assets/index-aaa.js'))

  fs.unlinkSync(path.join(repo, 'dist/assets/index-aaa.js'))
  fs.writeFileSync(path.join(repo, 'dist/assets/index-bbb.js'), 'console.log("v2")\n', 'utf8')
  const replaced = verifyBuildManifest({ repoRoot: repo, manifest, requireClean: false })
  assert.ok(replaced.reasons.includes('MISSING_OUTPUT:dist/assets/index-aaa.js') && replaced.reasons.includes('UNEXPECTED_OUTPUT:dist/assets/index-bbb.js'))

  fs.unlinkSync(path.join(repo, 'dist/assets/index-bbb.js'))
  fs.writeFileSync(path.join(repo, 'dist/assets/index-aaa.js'), 'console.log("renderer-v1")\n', 'utf8')
  writeFiles(repo, { 'README.md': 'new commit\n' })
  execFileSync('git', ['add', 'README.md'], { cwd: repo, windowsHide: true })
  execFileSync('git', ['commit', '-q', '-m', 'advance'], { cwd: repo, windowsHide: true })
  const stale = verifyBuildManifest({ repoRoot: repo, manifest })
  assert.equal(stale.code, 'BUILD_MISMATCH')
  assert.ok(stale.reasons.some(r => r.startsWith('HEAD_SHA_MISMATCH:')))
})

test('CLI enforces clean worktree by default and checks --target-kind during verify', () => {
  const repo = createFakeRepo()
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pagekin-manifest-out-'))
  tempDirs.push(outDir)
  const extManifest = path.join(outDir, 'manifest.json')
  assert.equal(spawnSync(process.execPath, [CLI_PATH, 'generate', '--repo', repo, '--out', extManifest, '--build-id', 'cli-1'], { encoding: 'utf8' }).status, 0)

  const pass = spawnSync(process.execPath, [CLI_PATH, 'verify', '--repo', repo, '--manifest', extManifest, '--target-kind', 'source-dev-build'], { encoding: 'utf8' })
  assert.equal(pass.status, 0, pass.stdout)
  const wrongKind = spawnSync(process.execPath, [CLI_PATH, 'verify', '--repo', repo, '--manifest', extManifest, '--target-kind', 'packaged-app'], { encoding: 'utf8' })
  assert.equal(wrongKind.status, 1)
  assert.ok(JSON.parse(wrongKind.stdout).reasons.some(r => r.startsWith('TARGET_KIND_MISMATCH:')))

  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'untracked\n', 'utf8')
  const dirty = spawnSync(process.execPath, [CLI_PATH, 'verify', '--repo', repo, '--manifest', extManifest], { encoding: 'utf8' })
  assert.equal(dirty.status, 1)
  assert.ok(JSON.parse(dirty.stdout).reasons.includes('DIRTY_WORKTREE_FORBIDDEN'))
})
