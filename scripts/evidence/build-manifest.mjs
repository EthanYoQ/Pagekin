import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const TARGET_KINDS = Object.freeze(['source-dev-build', 'packaged-app', 'installed-artifact'])
const SHA1_HEX = /^[0-9a-f]{40}$/u
const SHA256_HEX = /^[0-9a-f]{64}$/u
const INPUT_FILE_PATTERN = /^(?:package\.json|electron-builder\.json5|tsconfig(?:\.[^.]+)?\.json|vite\.config\.[^.]+)$/u
const SECURITY_HELPERS = Object.freeze(['electron/security/windows-safe-file-system.exe', 'electron/security/darwin-safe-file-system'])
const toPosix = value => value.split(path.sep).join('/')

export const sha256Text = value => createHash('sha256').update(value, 'utf8').digest('hex')
export const sha256File = filePath => createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')

function isSafeRelativeOutput(repoRoot, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0 || path.isAbsolute(relativePath)) return false
  const resolvedRoot = path.resolve(repoRoot)
  const rel = path.relative(resolvedRoot, path.resolve(resolvedRoot, relativePath))
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function listFilesRecursive(rootDir, subDir) {
  const base = path.join(rootDir, subDir)
  if (!fs.existsSync(base)) return []
  const files = []
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) files.push(toPosix(path.relative(rootDir, full)))
    }
  }
  walk(base)
  return files
}

export function collectBuildOutputs(repoRoot, { extraOutputs = [] } = {}) {
  const candidates = new Set([...listFilesRecursive(repoRoot, 'dist'), ...listFilesRecursive(repoRoot, 'dist-electron')])
  for (const helper of SECURITY_HELPERS) {
    if (fs.existsSync(path.join(repoRoot, helper))) candidates.add(helper)
  }
  for (const extra of extraOutputs) {
    const normalized = toPosix(extra)
    if (!isSafeRelativeOutput(repoRoot, normalized)) throw new Error(`INVALID_OUTPUT_PATH:${extra}`)
    const full = path.join(repoRoot, normalized)
    if (fs.existsSync(full) && fs.statSync(full).isFile()) candidates.add(normalized)
  }
  return [...candidates].sort().map(rel => ({ path: rel, sha256: sha256File(path.join(repoRoot, rel)) }))
}

export function readGitState(repoRoot) {
  const run = args => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true }).trim()
  return { headSha: run(['rev-parse', 'HEAD']), dirty: run(['status', '--porcelain']).length > 0 }
}

export function readToolchain(repoRoot) {
  const pkgPath = path.join(repoRoot, 'package.json')
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {}
  const pmMatch = typeof pkg.packageManager === 'string' ? /^pnpm@(.+)$/u.exec(pkg.packageManager) : null
  const electronPkgPath = path.join(repoRoot, 'node_modules', 'electron', 'package.json')
  const electron = fs.existsSync(electronPkgPath)
    ? JSON.parse(fs.readFileSync(electronPkgPath, 'utf8')).version
    : (pkg.devDependencies?.electron ?? pkg.dependencies?.electron ?? 'unknown')
  return { node: process.version, pnpm: pmMatch ? pmMatch[1] : 'unknown', electron: String(electron) }
}

export function computeInputDigest(repoRoot) {
  const names = fs.readdirSync(repoRoot, { withFileTypes: true })
    .filter(entry => entry.isFile() && INPUT_FILE_PATTERN.test(entry.name))
    .map(entry => entry.name)
    .sort()
  if (names.length === 0) throw new Error('BUILD_INPUTS_MISSING')
  return sha256Text(`${names.map(name => `${name}:${sha256File(path.join(repoRoot, name))}`).join('\n')}\n`)
}

export function computeLockfileDigest(repoRoot) {
  const lockfile = path.join(repoRoot, 'pnpm-lock.yaml')
  if (!fs.existsSync(lockfile)) throw new Error('LOCKFILE_MISSING')
  return sha256File(lockfile)
}

export function generateBuildManifest({
  repoRoot,
  buildId = randomUUID(),
  targetKind = 'source-dev-build',
  platform = process.platform,
  arch = process.arch,
  extraOutputs = [],
  gitState = null,
}) {
  if (!TARGET_KINDS.includes(targetKind)) throw new Error(`INVALID_TARGET_KIND:${targetKind}`)
  if (typeof buildId !== 'string' || buildId.length === 0) throw new Error('INVALID_BUILD_ID')
  const resolvedRoot = path.resolve(repoRoot)
  const git = gitState ?? readGitState(resolvedRoot)
  if (!SHA1_HEX.test(git.headSha)) throw new Error(`INVALID_HEAD_SHA:${git.headSha}`)
  const outputs = collectBuildOutputs(resolvedRoot, { extraOutputs })
  if (outputs.length === 0) throw new Error('BUILD_OUTPUTS_EMPTY')
  return {
    schemaVersion: 1,
    buildId,
    sourceSha: git.headSha,
    dirty: Boolean(git.dirty),
    inputDigest: computeInputDigest(resolvedRoot),
    lockfileDigest: computeLockfileDigest(resolvedRoot),
    toolchain: readToolchain(resolvedRoot),
    platform,
    arch,
    targetKind,
    outputs,
  }
}

export function verifyBuildManifest({
  repoRoot,
  manifest,
  expectedSha = null,
  requireClean = false,
  expectedPlatform = null,
  expectedArch = null,
  expectedTargetKind = null,
  gitState = null,
}) {
  const reasons = []
  const resolvedRoot = path.resolve(repoRoot)
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, status: 'FAIL', code: 'BUILD_MISMATCH', reasons: ['MANIFEST_INVALID'], details: {} }
  }
  if (manifest.schemaVersion !== 1) reasons.push('MANIFEST_SCHEMA_VERSION_INVALID')
  if (typeof manifest.buildId !== 'string' || manifest.buildId.length === 0) reasons.push('MANIFEST_BUILD_ID_MISSING')
  if (typeof manifest.sourceSha !== 'string' || !SHA1_HEX.test(manifest.sourceSha)) reasons.push('MANIFEST_SOURCE_SHA_INVALID')
  if (typeof manifest.dirty !== 'boolean') reasons.push('MANIFEST_DIRTY_FLAG_INVALID')
  if (typeof manifest.inputDigest !== 'string' || !SHA256_HEX.test(manifest.inputDigest)) reasons.push('MANIFEST_INPUT_DIGEST_INVALID')
  if (typeof manifest.lockfileDigest !== 'string' || !SHA256_HEX.test(manifest.lockfileDigest)) reasons.push('MANIFEST_LOCKFILE_DIGEST_INVALID')
  if (!TARGET_KINDS.includes(manifest.targetKind)) reasons.push('MANIFEST_TARGET_KIND_INVALID')
  if (!Array.isArray(manifest.outputs) || manifest.outputs.length === 0) reasons.push('MANIFEST_OUTPUTS_EMPTY')
  if (expectedSha && manifest.sourceSha !== expectedSha) reasons.push(`EXPECTED_SHA_MISMATCH:${manifest.sourceSha}!=${expectedSha}`)
  if (expectedPlatform && manifest.platform !== expectedPlatform) reasons.push(`PLATFORM_MISMATCH:${manifest.platform}!=${expectedPlatform}`)
  if (expectedArch && manifest.arch !== expectedArch) reasons.push(`ARCH_MISMATCH:${manifest.arch}!=${expectedArch}`)
  if (expectedTargetKind && manifest.targetKind !== expectedTargetKind) reasons.push(`TARGET_KIND_MISMATCH:${manifest.targetKind}!=${expectedTargetKind}`)

  let liveGit = null
  try {
    liveGit = gitState ?? readGitState(resolvedRoot)
    if (liveGit.headSha !== manifest.sourceSha) reasons.push(`HEAD_SHA_MISMATCH:${liveGit.headSha}!=${manifest.sourceSha}`)
    if (requireClean && (manifest.dirty || liveGit.dirty)) reasons.push('DIRTY_WORKTREE_FORBIDDEN')
  } catch (error) { reasons.push(`GIT_STATE_UNAVAILABLE:${error.message}`) }

  try {
    if (computeInputDigest(resolvedRoot) !== manifest.inputDigest) reasons.push('INPUT_DIGEST_MISMATCH')
  } catch (error) { reasons.push(`INPUT_DIGEST_ERROR:${error.message}`) }

  try {
    if (computeLockfileDigest(resolvedRoot) !== manifest.lockfileDigest) reasons.push('LOCKFILE_DIGEST_MISMATCH')
  } catch (error) { reasons.push(`LOCKFILE_DIGEST_ERROR:${error.message}`) }

  const declaredPaths = new Set()
  if (Array.isArray(manifest.outputs)) {
    for (const item of manifest.outputs) {
      if (!item || typeof item.path !== 'string' || typeof item.sha256 !== 'string' || !SHA256_HEX.test(item.sha256)) {
        reasons.push('MANIFEST_OUTPUT_ENTRY_INVALID')
        continue
      }
      const normalized = toPosix(item.path)
      if (!isSafeRelativeOutput(resolvedRoot, normalized)) { reasons.push(`UNSAFE_OUTPUT_PATH:${item.path}`); continue }
      if (declaredPaths.has(normalized)) reasons.push(`DUPLICATE_OUTPUT:${normalized}`)
      declaredPaths.add(normalized)
      const fullPath = path.join(resolvedRoot, normalized)
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) { reasons.push(`MISSING_OUTPUT:${normalized}`); continue }
      if (sha256File(fullPath) !== item.sha256) reasons.push(`OUTPUT_HASH_MISMATCH:${normalized}`)
    }
  }
  const liveOutputs = collectBuildOutputs(resolvedRoot)
  for (const output of liveOutputs) {
    if (!declaredPaths.has(output.path)) reasons.push(`UNEXPECTED_OUTPUT:${output.path}`)
  }
  const sortedReasons = [...new Set(reasons)].sort()
  const ok = sortedReasons.length === 0
  return {
    ok,
    status: ok ? 'PASS' : 'FAIL',
    code: ok ? 'OK' : 'BUILD_MISMATCH',
    reasons: sortedReasons,
    details: {
      buildId: manifest.buildId ?? null,
      sourceSha: manifest.sourceSha ?? null,
      liveHeadSha: liveGit?.headSha ?? null,
      dirty: manifest.dirty ?? null,
      liveDirty: liveGit?.dirty ?? null,
      checkedOutputs: declaredPaths.size,
      liveOutputs: liveOutputs.length,
    },
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = { command, repo: process.cwd(), out: null, manifest: null, buildId: undefined,
    targetKind: 'source-dev-build', expectedSha: null, requireClean: false }
  const next = (flag, index) => {
    const value = rest[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
    return value
  }
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg === '--repo') options.repo = path.resolve(next(arg, i++))
    else if (arg === '--out') options.out = path.resolve(next(arg, i++))
    else if (arg === '--manifest') options.manifest = path.resolve(next(arg, i++))
    else if (arg === '--build-id') options.buildId = next(arg, i++)
    else if (arg === '--target-kind') options.targetKind = next(arg, i++)
    else if (arg === '--expected-sha') options.expectedSha = next(arg, i++)
    else if (arg === '--require-clean') options.requireClean = true
    else if (arg !== '--json') throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

function main() {
  let options
  try { options = parseArgs(process.argv.slice(2)) } catch (error) { process.stderr.write(`${error.message}\n`); process.exit(2) }
  if (options.command === 'generate') {
    const manifest = generateBuildManifest({ repoRoot: options.repo, buildId: options.buildId, targetKind: options.targetKind })
    const serialized = `${JSON.stringify(manifest, null, 2)}\n`
    if (options.out) { fs.mkdirSync(path.dirname(options.out), { recursive: true }); fs.writeFileSync(options.out, serialized, 'utf8') }
    else process.stdout.write(serialized)
    process.exit(0)
  }
  if (options.command === 'verify') {
    if (!options.manifest || !fs.existsSync(options.manifest)) { process.stderr.write('Missing or unreadable --manifest file\n'); process.exit(2) }
    let manifest
    try { manifest = JSON.parse(fs.readFileSync(options.manifest, 'utf8')) } catch (error) {
      process.stderr.write(`Malformed manifest JSON: ${error.message}\n`); process.exit(2)
    }
    const result = verifyBuildManifest({ repoRoot: options.repo, manifest, expectedSha: options.expectedSha, requireClean: options.requireClean })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exit(result.ok ? 0 : 1)
  }
  process.stderr.write('Usage: node scripts/evidence/build-manifest.mjs <generate|verify> [options]\n')
  process.exit(2)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
