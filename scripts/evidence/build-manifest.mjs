import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const TARGET_KINDS = Object.freeze(['source-dev-build', 'packaged-app', 'installed-artifact'])
const SHA1_HEX = /^[0-9a-f]{40}$/u
const SHA256_HEX = /^[0-9a-f]{64}$/u
const SEMVER_NODE = /^v\d+\.\d+\.\d+/u
const SEMVER_CORE = /^\d+\.\d+\.\d+(?:[-+][^\s"',}]+)?$/u
const INPUT_FILE_PATTERN = /^(?:package\.json|electron-builder\.json5|tsconfig(?:\.[^.]+)?\.json|vite\.config\.[^.]+)$/u
const SECURITY_HELPERS = Object.freeze({ win32: 'electron/security/windows-safe-file-system.exe', darwin: 'electron/security/darwin-safe-file-system' })
const PACKAGED_BUNDLE = /(?:^|\/)resources\/app\.asar$/iu
const PACKAGED_BIN = /(?:\.exe|\.app\/Contents\/MacOS\/[^/]+|\.AppImage|\/(?:ai-novel-writer|pagekin))$/iu
const INSTALLER_ARTIFACT = /\.(?:exe|msi|dmg|pkg|deb|AppImage)$/iu
const NON_ARTIFACT_DIR = /^(?:docs|test|scripts|src|node_modules|electron\/security)\//iu
const toPosix = value => value.split(path.sep).join('/')
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0
let cachedLivePnpm

export const sha256Text = value => createHash('sha256').update(value, 'utf8').digest('hex')
export const sha256File = filePath => createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')

function canonicalRelativeOutput(repoRoot, relativePath) {
  if (!nonEmpty(relativePath) || path.isAbsolute(relativePath)) return null
  const resolvedRoot = path.resolve(repoRoot)
  const resolvedTarget = path.resolve(resolvedRoot, relativePath)
  const rel = path.relative(resolvedRoot, resolvedTarget)
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) return null
  try {
    if (fs.existsSync(resolvedTarget)) {
      const realRoot = fs.realpathSync.native(resolvedRoot)
      let current = resolvedRoot
      for (const segment of rel.split(path.sep)) {
        current = path.join(current, segment)
        if (fs.lstatSync(current).isSymbolicLink()) return null
      }
      const realRel = path.relative(realRoot, fs.realpathSync.native(resolvedTarget))
      if (realRel.length === 0 || realRel.startsWith('..') || path.isAbsolute(realRel)) return null
      return toPosix(realRel)
    }
  } catch { return toPosix(rel) }
  return toPosix(rel)
}

function scanSubdir(rootDir, subDir) {
  const base = path.join(rootDir, subDir)
  if (!fs.existsSync(base)) return { files: [], symlinks: [] }
  const baseStat = fs.lstatSync(base)
  if (baseStat.isSymbolicLink()) return { files: [], symlinks: [toPosix(subDir)] }
  if (!baseStat.isDirectory()) throw Object.assign(new Error('NOT_A_DIRECTORY'), { code: 'ENOTDIR' })
  const files = [], symlinks = []
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isSymbolicLink()) symlinks.push(toPosix(path.relative(rootDir, full)))
      else if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) files.push(toPosix(path.relative(rootDir, full)))
    }
  }
  walk(base)
  return { files, symlinks }
}

function newestSourceMtimeMs(repoRoot) {
  const helperSet = new Set(Object.values(SECURITY_HELPERS).map(p => p.toLowerCase()))
  let newest = 0
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && !helperSet.has(toPosix(path.relative(repoRoot, full)).toLowerCase())) newest = Math.max(newest, fs.statSync(full).mtimeMs)
    }
  }
  for (const dir of ['src', 'electron', 'public']) { const base = path.join(repoRoot, dir); if (fs.existsSync(base) && fs.lstatSync(base).isDirectory()) walk(base) }
  return newest
}

export function validateRequiredOutputs(outputPaths, targetKind, platform) {
  const missing = [], set = new Set(outputPaths.map(p => (platform === 'win32' ? p.toLowerCase() : p)))
  const has = target => set.has(platform === 'win32' ? target.toLowerCase() : target)
  if (targetKind === 'source-dev-build') {
    for (const [ok, code] of [
      [has('dist/index.html'), 'REQUIRED_OUTPUT_MISSING:dist/index.html'],
      [outputPaths.some(p => /^dist\/assets\/.+\.(?:js|mjs)$/iu.test(p)), 'REQUIRED_OUTPUT_MISSING:dist/assets/*.js'],
      [has('dist-electron/main.js'), 'REQUIRED_OUTPUT_MISSING:dist-electron/main.js'],
      [outputPaths.some(p => /^dist-electron\/preload\.(?:js|mjs|cjs)$/iu.test(p)), 'REQUIRED_OUTPUT_MISSING:dist-electron/preload.*'],
      [!SECURITY_HELPERS[platform] || has(SECURITY_HELPERS[platform]), `REQUIRED_OUTPUT_MISSING:${SECURITY_HELPERS[platform]}`],
    ]) if (!ok) missing.push(code)
  } else if (targetKind === 'packaged-app') {
    const clean = outputPaths.filter(p => !NON_ARTIFACT_DIR.test(p))
    if (!clean.some(p => PACKAGED_BUNDLE.test(p))) missing.push('REQUIRED_ARTIFACT_MISSING:packaged-app:app.asar')
    if (!clean.some(p => PACKAGED_BIN.test(p))) missing.push('REQUIRED_ARTIFACT_MISSING:packaged-app:executable')
  } else if (targetKind === 'installed-artifact') {
    if (!outputPaths.some(p => !NON_ARTIFACT_DIR.test(p) && INSTALLER_ARTIFACT.test(p))) missing.push('REQUIRED_ARTIFACT_MISSING:installed-artifact:installer')
  }
  return missing
}

export function collectBuildOutputs(repoRoot, { extraOutputs = [] } = {}) {
  const distScan = scanSubdir(repoRoot, 'dist'), electronScan = scanSubdir(repoRoot, 'dist-electron')
  const symlinks = [...distScan.symlinks, ...electronScan.symlinks], candidates = new Set([...distScan.files, ...electronScan.files])
  for (const helper of Object.values(SECURITY_HELPERS)) {
    const full = path.join(repoRoot, helper)
    if (!fs.existsSync(full)) continue
    const canonical = canonicalRelativeOutput(repoRoot, helper)
    if (!canonical) symlinks.push(helper)
    else if (fs.statSync(full).isFile()) candidates.add(canonical)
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
  const commitSec = Number(run(['show', '-s', '--format=%ct', 'HEAD']))
  return { headSha: run(['rev-parse', 'HEAD']), dirty: run(['status', '--porcelain']).length > 0, commitSec: Number.isFinite(commitSec) ? commitSec : null }
}

function probeLivePnpmVersion() {
  if (cachedLivePnpm !== undefined) return cachedLivePnpm
  try {
    const raw = (process.platform === 'win32'
      ? execFileSync('cmd', ['/c', 'pnpm', '--version'], { encoding: 'utf8', windowsHide: true })
      : execFileSync('pnpm', ['--version'], { encoding: 'utf8', windowsHide: true })).trim()
    cachedLivePnpm = SEMVER_CORE.test(raw) ? raw : ''
  } catch { cachedLivePnpm = '' }
  return cachedLivePnpm
}

export function readToolchain(repoRoot) {
  const pkgPath = path.join(repoRoot, 'package.json'), pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {}
  const declaredPm = typeof pkg.packageManager === 'string' ? /^pnpm@(\d+\.\d+\.\d+(?:[-+][^\s]+)?)$/u.exec(pkg.packageManager)?.[1] ?? '' : ''
  const modulesYaml = path.join(repoRoot, 'node_modules', '.modules.yaml')
  const installedPm = fs.existsSync(modulesYaml)
    ? /"?packageManager"?:\s*"?pnpm@(\d+\.\d+\.\d+(?:[-+][^\s"',}]+)?)/u.exec(fs.readFileSync(modulesYaml, 'utf8'))?.[1] ?? '' : probeLivePnpmVersion()
  const pnpm = installedPm && (!declaredPm || installedPm === declaredPm) ? installedPm : ''
  const electronPkgPath = path.join(repoRoot, 'node_modules', 'electron', 'package.json')
  const rawElectron = fs.existsSync(electronPkgPath) ? JSON.parse(fs.readFileSync(electronPkgPath, 'utf8')).version : ''
  return { node: process.version, pnpm, electron: typeof rawElectron === 'string' && SEMVER_CORE.test(rawElectron) ? rawElectron : '' }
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

function isVerbatimPublicCopy(repoRoot, output) {
  if (!output.path.startsWith('dist/')) return false
  const publicRoot = path.join(repoRoot, 'public')
  const relFromDist = output.path.slice('dist/'.length)
  if (!relFromDist) return false
  try {
    const rootStat = fs.lstatSync(publicRoot)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false
    const realPublicRoot = fs.realpathSync.native(publicRoot)
    let current = publicRoot
    for (const segment of relFromDist.split('/')) {
      if (!segment || segment === '.' || segment === '..') return false
      current = path.join(current, segment)
      if (fs.lstatSync(current).isSymbolicLink()) return false
    }
    const stat = fs.lstatSync(current)
    if (!stat.isFile() || stat.isSymbolicLink()) return false
    const realTarget = fs.realpathSync.native(current)
    const realRel = path.relative(realPublicRoot, realTarget)
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return false
    return sha256File(realTarget) === output.sha256
  } catch { return false }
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
  if (targetKind === 'source-dev-build') {
    const allCore = outputs.filter(o => o.path.startsWith('dist/') || o.path.startsWith('dist-electron/'))
    const compiled = allCore.filter(o => !isVerbatimPublicCopy(resolvedRoot, o))
    const core = compiled.length > 0 ? compiled : allCore
    const oldestMtime = Math.min(...core.map(o => fs.statSync(path.join(resolvedRoot, o.path)).mtimeMs))
    if (typeof git.commitSec === 'number' && Math.floor(oldestMtime / 1000) < git.commitSec) throw new Error('STALE_BUILD_OUTPUTS:OLDER_THAN_HEAD_COMMIT')
    if (newestSourceMtimeMs(resolvedRoot) > oldestMtime) throw new Error('STALE_BUILD_OUTPUTS:OLDER_THAN_SOURCE')
  }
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
  for (const [ok, code] of [
    [nonEmpty(manifest.buildId), 'MANIFEST_BUILD_ID_MISSING'],
    [nonEmpty(manifest.sourceSha) && SHA1_HEX.test(manifest.sourceSha), 'MANIFEST_SOURCE_SHA_INVALID'],
    [typeof manifest.dirty === 'boolean', 'MANIFEST_DIRTY_FLAG_INVALID'],
    [nonEmpty(manifest.inputDigest) && SHA256_HEX.test(manifest.inputDigest), 'MANIFEST_INPUT_DIGEST_INVALID'],
    [nonEmpty(manifest.lockfileDigest) && SHA256_HEX.test(manifest.lockfileDigest), 'MANIFEST_LOCKFILE_DIGEST_INVALID'],
    [nonEmpty(manifest.platform), 'MANIFEST_PLATFORM_MISSING'],
    [nonEmpty(manifest.arch), 'MANIFEST_ARCH_MISSING'],
    [TARGET_KINDS.includes(manifest.targetKind), 'MANIFEST_TARGET_KIND_INVALID'],
    [Array.isArray(manifest.outputs) && manifest.outputs.length > 0, 'MANIFEST_OUTPUTS_EMPTY'],
  ]) if (!ok) reasons.push(code)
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
  for (const [expected, actual, tag] of [
    [expectedSha, manifest.sourceSha, 'EXPECTED_SHA_MISMATCH'],
    [expectedPlatform, manifest.platform, 'PLATFORM_MISMATCH'],
    [expectedArch, manifest.arch, 'ARCH_MISMATCH'],
    [expectedTargetKind, manifest.targetKind, 'TARGET_KIND_MISMATCH'],
  ]) if (expected && actual !== expected) reasons.push(`${tag}:${actual}!=${expected}`)

  let liveGit = null
  try {
    liveGit = gitState ?? readGitState(resolvedRoot)
    if (liveGit.headSha !== manifest.sourceSha) reasons.push(`HEAD_SHA_MISMATCH:${liveGit.headSha}!=${manifest.sourceSha}`)
    if (requireClean && (manifest.dirty || liveGit.dirty)) reasons.push('DIRTY_WORKTREE_FORBIDDEN')
  } catch { reasons.push('GIT_STATE_UNAVAILABLE') }
  try { if (computeInputDigest(resolvedRoot) !== manifest.inputDigest) reasons.push('INPUT_DIGEST_MISMATCH') }
  catch (e) { reasons.push(`INPUT_DIGEST_ERROR:${e.code ?? (e.message === 'BUILD_INPUTS_MISSING' ? 'MISSING' : 'READ_ERROR')}`) }
  try { if (computeLockfileDigest(resolvedRoot) !== manifest.lockfileDigest) reasons.push('LOCKFILE_DIGEST_MISMATCH') }
  catch (e) { reasons.push(`LOCKFILE_DIGEST_ERROR:${e.code ?? (e.message === 'LOCKFILE_MISSING' ? 'MISSING' : 'READ_ERROR')}`) }
  const declaredPaths = new Set(), dedupKeys = new Set()
  if (Array.isArray(manifest.outputs)) {
    for (const item of manifest.outputs) {
      if (!item || !nonEmpty(item.path) || !nonEmpty(item.sha256) || !SHA256_HEX.test(item.sha256)) { reasons.push('MANIFEST_OUTPUT_ENTRY_INVALID'); continue }
      const canonical = canonicalRelativeOutput(resolvedRoot, item.path)
      if (!canonical) { reasons.push(`UNSAFE_OUTPUT_PATH:${item.path}`); continue }
      const dedupKey = process.platform === 'win32' ? canonical.toLowerCase() : canonical
      if (dedupKeys.has(dedupKey)) reasons.push(`DUPLICATE_OUTPUT:${canonical}`)
      dedupKeys.add(dedupKey)
      declaredPaths.add(canonical)
      const fullPath = path.join(resolvedRoot, canonical)
      let stat = null
      try { stat = fs.statSync(fullPath) } catch { stat = null }
      if (!stat || !stat.isFile()) { reasons.push(`MISSING_OUTPUT:${canonical}`); continue }
      try { if (sha256File(fullPath) !== item.sha256) reasons.push(`OUTPUT_HASH_MISMATCH:${canonical}`) }
      catch (e) { reasons.push(`OUTPUT_READ_ERROR:${canonical}:${e.code ?? 'READ_ERROR'}`) }
    }
    if (TARGET_KINDS.includes(manifest.targetKind) && nonEmpty(manifest.platform)) reasons.push(...validateRequiredOutputs([...declaredPaths], manifest.targetKind, manifest.platform))
  }
  let liveOutputsCount = 0
  try {
    const liveOutputs = collectBuildOutputs(resolvedRoot)
    liveOutputsCount = liveOutputs.length
    for (const link of liveOutputs.symlinks) reasons.push(`SYMLINK_OUTPUT_FORBIDDEN:${link}`)
    for (const output of liveOutputs) if (!dedupKeys.has(process.platform === 'win32' ? output.path.toLowerCase() : output.path)) reasons.push(`UNEXPECTED_OUTPUT:${output.path}`)
  } catch (e) { reasons.push(`OUTPUT_SCAN_ERROR:${e.code ?? 'SCAN_ERROR'}`) }
  const sortedReasons = [...new Set(reasons)].sort(cmp), ok = sortedReasons.length === 0
  return {
    ok, status: ok ? 'PASS' : 'FAIL', code: ok ? 'OK' : 'BUILD_MISMATCH', reasons: sortedReasons,
    details: { buildId: manifest.buildId ?? null, sourceSha: manifest.sourceSha ?? null, liveHeadSha: liveGit?.headSha ?? null,
      dirty: manifest.dirty ?? null, liveDirty: liveGit?.dirty ?? null, checkedOutputs: declaredPaths.size, liveOutputs: liveOutputsCount },
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = { command, repo: process.cwd(), out: null, manifest: null, buildId: undefined,
    targetKind: null, platform: null, arch: null, expectedSha: null, requireClean: true, extraOutputs: [] }
  const valueFlags = { '--repo': ['repo', true], '--out': ['out', true], '--manifest': ['manifest', true],
    '--build-id': ['buildId', false], '--target-kind': ['targetKind', false], '--platform': ['platform', false],
    '--arch': ['arch', false], '--expected-sha': ['expectedSha', false] }
  const reqVal = (flag, value) => { if (!nonEmpty(value) || value.startsWith('--')) throw new Error(`Missing value for ${flag}`); return value }
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg === '--') continue
    if (arg in valueFlags) {
      const value = reqVal(arg, rest[++i])
      if (arg === '--target-kind' && !TARGET_KINDS.includes(value)) throw new Error(`Invalid --target-kind: ${value}`)
      const [key, isPath] = valueFlags[arg]
      options[key] = isPath ? path.resolve(value) : value
    } else if (arg === '--extra-output') options.extraOutputs.push(reqVal(arg, rest[++i]))
    else if (arg === '--require-clean') options.requireClean = true
    else if (arg === '--allow-dirty') options.requireClean = false
    else if (arg !== '--json') throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

function main() {
  let o
  try { o = parseArgs(process.argv.slice(2)) } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(2) }
  if (o.command === 'generate') {
    try {
      const text = `${JSON.stringify(generateBuildManifest({ repoRoot: o.repo, buildId: o.buildId, targetKind: o.targetKind ?? 'source-dev-build', platform: o.platform ?? process.platform, arch: o.arch ?? process.arch, extraOutputs: o.extraOutputs }), null, 2)}\n`
      if (o.out) { fs.mkdirSync(path.dirname(o.out), { recursive: true }); fs.writeFileSync(o.out, text, 'utf8') } else process.stdout.write(text)
      process.exit(0)
    } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(1) }
  }
  if (o.command === 'verify') {
    if (!o.manifest || !fs.existsSync(o.manifest)) { process.stderr.write('Missing or unreadable --manifest file\n'); process.exit(2) }
    let manifest
    try { manifest = JSON.parse(fs.readFileSync(o.manifest, 'utf8')) } catch (e) { process.stderr.write(`Malformed manifest JSON: ${e.message}\n`); process.exit(2) }
    const result = verifyBuildManifest({ repoRoot: o.repo, manifest, expectedSha: o.expectedSha, requireClean: o.requireClean, expectedTargetKind: o.targetKind, expectedPlatform: o.platform, expectedArch: o.arch })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exit(result.ok ? 0 : 1)
  }
  process.stderr.write('Usage: node scripts/evidence/build-manifest.mjs <generate|verify> [options]\n')
  process.exit(2)
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) main()
