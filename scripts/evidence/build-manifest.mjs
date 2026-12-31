import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const TARGET_KINDS = Object.freeze(['source-dev-build', 'packaged-app', 'installed-artifact'])
const SHA1_HEX = /^[0-9a-f]{40}$/u
const SHA256_HEX = /^[0-9a-f]{64}$/u
const SEMVER_NODE = /^v\d+\.\d+\.\d+/u
const INPUT_FILE_PATTERN = /^(?:package\.json|electron-builder\.json5|tsconfig(?:\.[^.]+)?\.json|vite\.config\.[^.]+)$/u
const SECURITY_HELPERS = Object.freeze({ win32: 'electron/security/windows-safe-file-system.exe', darwin: 'electron/security/darwin-safe-file-system' })
const PACKAGED_BUNDLE = /(?:^|\/)resources\/app\.asar$/iu
const PACKAGED_BIN = /(?:\.exe|\.app\/Contents\/MacOS\/[^/]+|\.AppImage)$/iu
const INSTALLER_ARTIFACT = /\.(?:exe|msi|dmg|pkg|deb|AppImage)$/iu
const NON_ARTIFACT_DIR = /^(?:docs|test|scripts|src|electron\/security)\//u
const toPosix = value => value.split(path.sep).join('/')
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const nonEmpty = value => typeof value === 'string' && value.length > 0

export const sha256Text = value => createHash('sha256').update(value, 'utf8').digest('hex')
export const sha256File = filePath => createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')

function canonicalRelativeOutput(repoRoot, relativePath) {
  if (!nonEmpty(relativePath) || path.isAbsolute(relativePath)) return null
  const resolvedRoot = path.resolve(repoRoot)
  const resolvedTarget = path.resolve(resolvedRoot, relativePath)
  const rel = path.relative(resolvedRoot, resolvedTarget)
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) return null
  if (fs.existsSync(resolvedTarget)) {
    const realRoot = fs.realpathSync(resolvedRoot)
    let current = resolvedRoot
    for (const segment of rel.split(path.sep)) {
      current = path.join(current, segment)
      if (fs.lstatSync(current).isSymbolicLink()) return null
    }
    const realRel = path.relative(realRoot, fs.realpathSync(resolvedTarget))
    if (realRel.length === 0 || realRel.startsWith('..') || path.isAbsolute(realRel)) return null
  }
  return toPosix(rel)
}

function scanSubdir(rootDir, subDir) {
  const base = path.join(rootDir, subDir)
  if (!fs.existsSync(base)) return { files: [], symlinks: [] }
  if (fs.lstatSync(base).isSymbolicLink()) return { files: [], symlinks: [toPosix(subDir)] }
  const files = []
  const symlinks = []
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      const rel = toPosix(path.relative(rootDir, full))
      if (entry.isSymbolicLink()) { symlinks.push(rel); continue }
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) files.push(rel)
    }
  }
  walk(base)
  return { files, symlinks }
}

export function validateRequiredOutputs(outputPaths, targetKind, platform) {
  const missing = []
  const set = new Set(outputPaths)
  if (targetKind === 'source-dev-build') {
    if (!set.has('dist/index.html')) missing.push('REQUIRED_OUTPUT_MISSING:dist/index.html')
    if (!outputPaths.some(p => /^dist\/assets\/.+\.(?:js|mjs)$/u.test(p))) missing.push('REQUIRED_OUTPUT_MISSING:dist/assets/*.js')
    if (!set.has('dist-electron/main.js')) missing.push('REQUIRED_OUTPUT_MISSING:dist-electron/main.js')
    if (!outputPaths.some(p => /^dist-electron\/preload\.(?:js|mjs|cjs)$/u.test(p))) missing.push('REQUIRED_OUTPUT_MISSING:dist-electron/preload.*')
    const helper = SECURITY_HELPERS[platform]
    if (helper && !set.has(helper)) missing.push(`REQUIRED_OUTPUT_MISSING:${helper}`)
  } else if (targetKind === 'packaged-app') {
    const clean = outputPaths.filter(p => !NON_ARTIFACT_DIR.test(p))
    if (!clean.some(p => PACKAGED_BUNDLE.test(p))) missing.push('REQUIRED_ARTIFACT_MISSING:packaged-app:app.asar')
    if (!clean.some(p => PACKAGED_BIN.test(p))) missing.push('REQUIRED_ARTIFACT_MISSING:packaged-app:executable')
  } else if (targetKind === 'installed-artifact') {
    const clean = outputPaths.filter(p => !NON_ARTIFACT_DIR.test(p))
    if (!clean.some(p => INSTALLER_ARTIFACT.test(p))) missing.push('REQUIRED_ARTIFACT_MISSING:installed-artifact:installer')
  }
  return missing
}

export function collectBuildOutputs(repoRoot, { extraOutputs = [] } = {}) {
  const distScan = scanSubdir(repoRoot, 'dist')
  const electronScan = scanSubdir(repoRoot, 'dist-electron')
  const symlinks = [...distScan.symlinks, ...electronScan.symlinks]
  const candidates = new Set([...distScan.files, ...electronScan.files])
  for (const helper of Object.values(SECURITY_HELPERS)) {
    const full = path.join(repoRoot, helper)
    if (!fs.existsSync(full)) continue
    const canonical = canonicalRelativeOutput(repoRoot, helper)
    if (!canonical) { symlinks.push(helper); continue }
    if (fs.statSync(full).isFile()) candidates.add(canonical)
  }
  for (const extra of extraOutputs) {
    const canonical = canonicalRelativeOutput(repoRoot, extra)
    if (!canonical) throw new Error(`INVALID_OUTPUT_PATH:${extra}`)
    const full = path.join(repoRoot, canonical)
    if (fs.existsSync(full) && fs.statSync(full).isFile()) candidates.add(canonical)
  }
  const outputs = [...candidates].sort(cmp).map(rel => ({ path: rel, sha256: sha256File(path.join(repoRoot, rel)) }))
  outputs.symlinks = [...new Set(symlinks)].sort(cmp)
  return outputs
}

export function readGitState(repoRoot) {
  const run = args => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true }).trim()
  return { headSha: run(['rev-parse', 'HEAD']), dirty: run(['status', '--porcelain']).length > 0 }
}

export function readToolchain(repoRoot) {
  const pkgPath = path.join(repoRoot, 'package.json')
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {}
  const pmMatch = typeof pkg.packageManager === 'string' ? /^pnpm@(\d+\.\d+\.\d+(?:[-+][^\s]+)?)$/u.exec(pkg.packageManager) : null
  const electronPkgPath = path.join(repoRoot, 'node_modules', 'electron', 'package.json')
  const rawElectron = fs.existsSync(electronPkgPath)
    ? JSON.parse(fs.readFileSync(electronPkgPath, 'utf8')).version
    : (pkg.devDependencies?.electron ?? pkg.dependencies?.electron ?? '')
  const electron = typeof rawElectron === 'string' ? rawElectron.replace(/^[~^]/u, '') : ''
  return { node: process.version, pnpm: pmMatch ? pmMatch[1] : '', electron }
}

export function computeInputDigest(repoRoot) {
  const names = fs.readdirSync(repoRoot, { withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.isSymbolicLink() && INPUT_FILE_PATTERN.test(entry.name))
    .map(entry => entry.name).sort(cmp)
  if (names.length === 0) throw new Error('BUILD_INPUTS_MISSING')
  return sha256Text(`${names.map(name => `${name}:${sha256File(path.join(repoRoot, name))}`).join('\n')}\n`)
}

export function computeLockfileDigest(repoRoot) {
  const lockfile = path.join(repoRoot, 'pnpm-lock.yaml')
  if (!fs.existsSync(lockfile) || fs.lstatSync(lockfile).isSymbolicLink()) throw new Error('LOCKFILE_MISSING')
  return sha256File(lockfile)
}

export function generateBuildManifest({
  repoRoot, buildId = randomUUID(), targetKind = 'source-dev-build',
  platform = process.platform, arch = process.arch, extraOutputs = [], gitState = null,
}) {
  if (!TARGET_KINDS.includes(targetKind)) throw new Error(`INVALID_TARGET_KIND:${targetKind}`)
  if (!nonEmpty(buildId)) throw new Error('INVALID_BUILD_ID')
  const resolvedRoot = path.resolve(repoRoot)
  const git = gitState ?? readGitState(resolvedRoot)
  if (!SHA1_HEX.test(git.headSha)) throw new Error(`INVALID_HEAD_SHA:${git.headSha}`)
  const outputs = collectBuildOutputs(resolvedRoot, { extraOutputs })
  if (outputs.symlinks.length > 0) throw new Error(`SYMLINK_OUTPUT_FORBIDDEN:${outputs.symlinks.join(',')}`)
  const missingReq = validateRequiredOutputs(outputs.map(o => o.path), targetKind, platform)
  if (missingReq.length > 0) throw new Error(`INCOMPLETE_BUILD:${missingReq.join(',')}`)
  const toolchain = readToolchain(resolvedRoot)
  if (!toolchain.node || !toolchain.pnpm || !toolchain.electron) throw new Error('TOOLCHAIN_METADATA_INCOMPLETE')
  return {
    schemaVersion: 1, buildId, sourceSha: git.headSha, dirty: Boolean(git.dirty),
    inputDigest: computeInputDigest(resolvedRoot), lockfileDigest: computeLockfileDigest(resolvedRoot),
    toolchain, platform, arch, targetKind, outputs: [...outputs],
  }
}

export function verifyBuildManifest({
  repoRoot, manifest, expectedSha = null, requireClean = true,
  expectedPlatform = null, expectedArch = null, expectedTargetKind = null, gitState = null,
}) {
  const reasons = []
  const resolvedRoot = path.resolve(repoRoot)
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, status: 'FAIL', code: 'BUILD_MISMATCH', reasons: ['MANIFEST_INVALID'], details: {} }
  }
  if (manifest.schemaVersion !== 1) reasons.push('MANIFEST_SCHEMA_VERSION_INVALID')
  if (!nonEmpty(manifest.buildId)) reasons.push('MANIFEST_BUILD_ID_MISSING')
  if (!nonEmpty(manifest.sourceSha) || !SHA1_HEX.test(manifest.sourceSha)) reasons.push('MANIFEST_SOURCE_SHA_INVALID')
  if (typeof manifest.dirty !== 'boolean') reasons.push('MANIFEST_DIRTY_FLAG_INVALID')
  if (!nonEmpty(manifest.inputDigest) || !SHA256_HEX.test(manifest.inputDigest)) reasons.push('MANIFEST_INPUT_DIGEST_INVALID')
  if (!nonEmpty(manifest.lockfileDigest) || !SHA256_HEX.test(manifest.lockfileDigest)) reasons.push('MANIFEST_LOCKFILE_DIGEST_INVALID')
  if (!nonEmpty(manifest.platform)) reasons.push('MANIFEST_PLATFORM_MISSING')
  if (!nonEmpty(manifest.arch)) reasons.push('MANIFEST_ARCH_MISSING')
  if (!manifest.toolchain || typeof manifest.toolchain !== 'object' || !nonEmpty(manifest.toolchain.node)
    || !SEMVER_NODE.test(manifest.toolchain.node) || !nonEmpty(manifest.toolchain.pnpm) || !nonEmpty(manifest.toolchain.electron)) {
    reasons.push('MANIFEST_TOOLCHAIN_INVALID')
  } else {
    try {
      const liveTool = readToolchain(resolvedRoot)
      if (manifest.toolchain.node !== liveTool.node) reasons.push('TOOLCHAIN_NODE_MISMATCH')
      if (!liveTool.pnpm || manifest.toolchain.pnpm !== liveTool.pnpm) reasons.push('TOOLCHAIN_PNPM_MISMATCH')
      if (!liveTool.electron || manifest.toolchain.electron !== liveTool.electron) reasons.push('TOOLCHAIN_ELECTRON_MISMATCH')
    } catch { reasons.push('TOOLCHAIN_READ_ERROR') }
  }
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
  } catch { reasons.push('GIT_STATE_UNAVAILABLE') }

  try { if (computeInputDigest(resolvedRoot) !== manifest.inputDigest) reasons.push('INPUT_DIGEST_MISMATCH') }
  catch (error) { reasons.push(`INPUT_DIGEST_ERROR:${error.code ?? (error.message === 'BUILD_INPUTS_MISSING' ? 'MISSING' : 'READ_ERROR')}`) }

  try { if (computeLockfileDigest(resolvedRoot) !== manifest.lockfileDigest) reasons.push('LOCKFILE_DIGEST_MISMATCH') }
  catch (error) { reasons.push(`LOCKFILE_DIGEST_ERROR:${error.code ?? (error.message === 'LOCKFILE_MISSING' ? 'MISSING' : 'READ_ERROR')}`) }

  const declaredPaths = new Set()
  if (Array.isArray(manifest.outputs)) {
    for (const item of manifest.outputs) {
      if (!item || !nonEmpty(item.path) || !nonEmpty(item.sha256) || !SHA256_HEX.test(item.sha256)) { reasons.push('MANIFEST_OUTPUT_ENTRY_INVALID'); continue }
      const canonical = canonicalRelativeOutput(resolvedRoot, item.path)
      if (!canonical) { reasons.push(`UNSAFE_OUTPUT_PATH:${item.path}`); continue }
      if (declaredPaths.has(canonical)) reasons.push(`DUPLICATE_OUTPUT:${canonical}`)
      declaredPaths.add(canonical)
      const fullPath = path.join(resolvedRoot, canonical)
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) { reasons.push(`MISSING_OUTPUT:${canonical}`); continue }
      if (sha256File(fullPath) !== item.sha256) reasons.push(`OUTPUT_HASH_MISMATCH:${canonical}`)
    }
    if (TARGET_KINDS.includes(manifest.targetKind) && nonEmpty(manifest.platform)) {
      reasons.push(...validateRequiredOutputs([...declaredPaths], manifest.targetKind, manifest.platform))
    }
  }
  const liveOutputs = collectBuildOutputs(resolvedRoot)
  for (const link of liveOutputs.symlinks) reasons.push(`SYMLINK_OUTPUT_FORBIDDEN:${link}`)
  for (const output of liveOutputs) {
    if (!declaredPaths.has(output.path)) reasons.push(`UNEXPECTED_OUTPUT:${output.path}`)
  }
  const sortedReasons = [...new Set(reasons)].sort(cmp)
  const ok = sortedReasons.length === 0
  return {
    ok, status: ok ? 'PASS' : 'FAIL', code: ok ? 'OK' : 'BUILD_MISMATCH', reasons: sortedReasons,
    details: {
      buildId: manifest.buildId ?? null, sourceSha: manifest.sourceSha ?? null, liveHeadSha: liveGit?.headSha ?? null,
      dirty: manifest.dirty ?? null, liveDirty: liveGit?.dirty ?? null, checkedOutputs: declaredPaths.size, liveOutputs: liveOutputs.length,
    },
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = { command, repo: process.cwd(), out: null, manifest: null, buildId: undefined,
    targetKind: null, platform: null, arch: null, expectedSha: null, requireClean: true, extraOutputs: [] }
  const valueFlags = { '--repo': ['repo', true], '--out': ['out', true], '--manifest': ['manifest', true],
    '--build-id': ['buildId', false], '--target-kind': ['targetKind', false], '--platform': ['platform', false],
    '--arch': ['arch', false], '--expected-sha': ['expectedSha', false] }
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg in valueFlags) {
      const value = rest[++i]
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`)
      const [key, isPath] = valueFlags[arg]
      options[key] = isPath ? path.resolve(value) : value
    } else if (arg === '--extra-output') {
      const value = rest[++i]
      if (value === undefined || value.startsWith('--')) throw new Error('Missing value for --extra-output')
      options.extraOutputs.push(value)
    } else if (arg === '--require-clean') options.requireClean = true
    else if (arg === '--allow-dirty') options.requireClean = false
    else if (arg !== '--json') throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

function main() {
  let options
  try { options = parseArgs(process.argv.slice(2)) } catch (error) { process.stderr.write(`${error.message}\n`); process.exit(2) }
  if (options.command === 'generate') {
    try {
      const manifest = generateBuildManifest({ repoRoot: options.repo, buildId: options.buildId,
        targetKind: options.targetKind ?? 'source-dev-build', platform: options.platform ?? process.platform,
        arch: options.arch ?? process.arch, extraOutputs: options.extraOutputs })
      const serialized = `${JSON.stringify(manifest, null, 2)}\n`
      if (options.out) { fs.mkdirSync(path.dirname(options.out), { recursive: true }); fs.writeFileSync(options.out, serialized, 'utf8') }
      else process.stdout.write(serialized)
      process.exit(0)
    } catch (error) { process.stderr.write(`${error.message}\n`); process.exit(1) }
  }
  if (options.command === 'verify') {
    if (!options.manifest || !fs.existsSync(options.manifest)) { process.stderr.write('Missing or unreadable --manifest file\n'); process.exit(2) }
    let manifest
    try { manifest = JSON.parse(fs.readFileSync(options.manifest, 'utf8')) } catch (error) {
      process.stderr.write(`Malformed manifest JSON: ${error.message}\n`); process.exit(2)
    }
    const result = verifyBuildManifest({ repoRoot: options.repo, manifest, expectedSha: options.expectedSha,
      requireClean: options.requireClean, expectedTargetKind: options.targetKind, expectedPlatform: options.platform, expectedArch: options.arch })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exit(result.ok ? 0 : 1)
  }
  process.stderr.write('Usage: node scripts/evidence/build-manifest.mjs <generate|verify> [options]\n')
  process.exit(2)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
