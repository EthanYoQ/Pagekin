import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TARGET_KINDS, verifyBuildManifest } from './build-manifest.mjs'
import { buildExpectedCatalog, BUILTIN_PROFILES, DEFAULT_CATALOG_DEFAULTS, loadCatalogFile, normalizeCatalogObject } from './scenario-catalog.mjs'
import { EXTERNAL_REQUEST_STATES, parseReceiptFile, RECEIPT_VERDICTS, validateReceiptRecord } from './validate-receipt.mjs'

export const EXIT_CODES = Object.freeze({ PASS: 0, FAIL: 1, UNVERIFIED: 2 })
const SHA1_HEX = /^[0-9a-f]{40}$/u
const SHA256_HEX = /^[0-9a-f]{64}$/u
const toPosix = value => value.split(path.sep).join('/')
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

function listJsonFiles(rootDir, excludedAbsPaths) {
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) return []
  const files = []
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.json') && !excludedAbsPaths.has(path.resolve(full))) files.push(full)
    }
  }
  walk(rootDir)
  return files.sort((a, b) => cmp(toPosix(path.relative(rootDir, a)), toPosix(path.relative(rootDir, b))))
}

function emptyErrorReport(expectedSha, profile, reason, file = null) {
  return {
    schemaVersion: 1, verdict: RECEIPT_VERDICTS.UNVERIFIED, exitCode: EXIT_CODES.UNVERIFIED,
    headSha: expectedSha, profile, catalogDigest: null, reasons: [reason], build: null,
    coverage: { expected: 0, passed: 0, ratio: 0 },
    missing: [], notExecuted: [], extra: [], duplicates: [], failed: [], forced: [],
    unverified: [{ file, reasons: [reason] }], externalRequests: { clear: 0, detected: 0, unknown: 0 },
  }
}

function auditAttemptChain(records) {
  const byId = new Map(), reasons = [], retried = new Set(), invalid = new Set()
  let rootSeen = false
  for (const rec of records) {
    if (rec.attemptId) {
      if (byId.has(rec.attemptId)) { reasons.push('DUPLICATE_ATTEMPT_ID'); invalid.add(rec) }
      else byId.set(rec.attemptId, rec)
    }
    if (!rec.retryOf) {
      if (rootSeen) { reasons.push('UNREGISTERED_DUPLICATE_EXECUTION'); invalid.add(rec) }
      else rootSeen = true
    }
  }
  if (!rootSeen && records.length > 0) { reasons.push('INVALID_RETRY_REFERENCE'); invalid.add(records[0]) }
  for (const rec of records) {
    if (!rec.retryOf) continue
    if (!byId.has(rec.retryOf) || rec.retryOf === rec.attemptId || retried.has(rec.retryOf)) { reasons.push('INVALID_RETRY_REFERENCE'); invalid.add(rec); continue }
    retried.add(rec.retryOf)
    const seen = new Set(rec.attemptId ? [rec.attemptId] : [])
    for (let cur = byId.get(rec.retryOf); cur?.retryOf; cur = byId.get(cur.retryOf)) {
      if (seen.has(cur.attemptId ?? cur.retryOf)) { reasons.push('INVALID_RETRY_REFERENCE'); invalid.add(rec); break }
      if (cur.attemptId) seen.add(cur.attemptId)
    }
  }
  return { unregistered: invalid.size, reasons: [...new Set(reasons)].sort(cmp) }
}

export async function verifyEvidence({
  expectedSha, profile = 'baseline', evidenceDir,
  repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
  catalogFile = null, catalog = null, expectedCatalogDigest = null,
  buildManifestPath = null, buildManifest = null, requireClean = true, requireProvenanceSha = true,
  expectedTargetKind = 'source-dev-build', allowedExternalHosts = [],
  platform = DEFAULT_CATALOG_DEFAULTS.platform, architecture = DEFAULT_CATALOG_DEFAULTS.architecture,
  locale = DEFAULT_CATALOG_DEFAULTS.locale, themes = ['light'], variant = DEFAULT_CATALOG_DEFAULTS.variant,
  gitState = null,
}) {
  if (typeof expectedSha !== 'string' || !SHA1_HEX.test(expectedSha)) throw new Error(`INVALID_EXPECTED_SHA:${expectedSha}`)
  if (!Array.isArray(themes) || themes.length === 0) return emptyErrorReport(expectedSha, profile, 'INVALID_THEMES')

  const defaults = { platform, architecture, locale, theme: themes[0], variant }
  const catalogFailures = []
  const topUnverified = []
  let resolvedCatalog
  try {
    resolvedCatalog = catalog !== null
      ? normalizeCatalogObject(catalog, defaults)
      : catalogFile
        ? loadCatalogFile(catalogFile, defaults)
        : await buildExpectedCatalog({ repoRoot, profile, platform, architecture, locale, themes, variant })
  } catch (error) {
    return emptyErrorReport(expectedSha, profile, `CATALOG_LOAD_ERROR:${error.code ?? 'INVALID'}`, catalogFile ? path.basename(catalogFile) : null)
  }

  if (expectedCatalogDigest !== null) {
    if (typeof expectedCatalogDigest !== 'string' || !SHA256_HEX.test(expectedCatalogDigest) || resolvedCatalog.digest !== expectedCatalogDigest) {
      catalogFailures.push('CATALOG_DIGEST_MISMATCH')
    }
  }
  if (catalogFile || catalog !== null) {
    const hasRepo = fs.existsSync(path.join(repoRoot, 'scripts', 'redesign', 'scenarios.mjs'))
    const isBuiltin = BUILTIN_PROFILES.includes(profile) || BUILTIN_PROFILES.includes(resolvedCatalog.profile)
    if (isBuiltin && hasRepo) {
      const targetProfile = BUILTIN_PROFILES.includes(profile) ? profile : resolvedCatalog.profile
      const authoritative = await buildExpectedCatalog({ repoRoot, profile: targetProfile, platform, architecture, locale, themes, variant })
      const providedKeys = new Set(resolvedCatalog.entries.map(e => e.key))
      const dropped = authoritative.entries.filter(e => !providedKeys.has(e.key))
      if (authoritative.entries.length === 0 || dropped.length > 0) catalogFailures.push(`CATALOG_SCENARIOS_DROPPED:${dropped.length}`)
    } else if (expectedCatalogDigest === null) {
      topUnverified.push({ file: catalogFile ? path.basename(catalogFile) : null, reasons: ['UNTRUSTED_CATALOG_FILE'] })
    }
  }

  const expectedEntriesByKey = new Map(resolvedCatalog.entries.map(entry => [entry.key, entry]))
  const expectedKeys = new Set(expectedEntriesByKey.keys())

  let buildResult = null
  let expectedBuildId = null
  let effectiveTargetKind = expectedTargetKind
  if (expectedTargetKind !== null && !TARGET_KINDS.includes(expectedTargetKind)) catalogFailures.push('INVALID_EXPECTED_TARGET_KIND')
  if (buildManifest !== null || buildManifestPath !== null) {
    let manifestObj = buildManifest
    let manifestReadable = true
    if (manifestObj === null && buildManifestPath) {
      try { manifestObj = JSON.parse(fs.readFileSync(buildManifestPath, 'utf8')) } catch {
        manifestReadable = false
        topUnverified.push({ file: path.basename(buildManifestPath), reasons: ['BUILD_MANIFEST_UNREADABLE'] })
      }
    }
    if (manifestReadable) {
      expectedBuildId = manifestObj && typeof manifestObj === 'object' && typeof manifestObj.buildId === 'string' ? manifestObj.buildId : null
      const manifestTargetKind = manifestObj && typeof manifestObj === 'object' && TARGET_KINDS.includes(manifestObj.targetKind) ? manifestObj.targetKind : null
      if (effectiveTargetKind === null) effectiveTargetKind = manifestTargetKind
      buildResult = verifyBuildManifest({
        repoRoot, manifest: manifestObj, expectedSha, requireClean,
        expectedPlatform: platform, expectedArch: architecture, expectedTargetKind: effectiveTargetKind, gitState,
      })
    }
  } else {
    topUnverified.push({ file: null, reasons: ['MISSING_BUILD_MANIFEST'] })
  }

  const excluded = new Set([buildManifestPath, catalogFile].filter(Boolean).map(file => path.resolve(file)))
  const resolvedEvidenceDir = path.resolve(evidenceDir)
  const receiptFiles = listJsonFiles(resolvedEvidenceDir, excluded)

  const unreadableFiles = []
  const validatedRecords = []
  for (const file of receiptFiles) {
    const relFile = toPosix(path.relative(resolvedEvidenceDir, file))
    const parsed = parseReceiptFile(file)
    if (!parsed.ok) { unreadableFiles.push({ file: relFile, reasons: [parsed.reason] }); continue }
    for (const record of parsed.records) {
      validatedRecords.push(validateReceiptRecord(record, {
        expectedSha, expectedBuildId, expectedTargetKind: effectiveTargetKind, requireProvenanceSha, expectedEntriesByKey, allowedExternalHosts, sourceFile: relFile,
      }))
    }
  }

  const byKey = new Map()
  for (const record of validatedRecords) {
    if (!record.runKey) continue
    const list = byKey.get(record.runKey) ?? []
    list.push(record)
    byKey.set(record.runKey, list)
  }
  const passedKeys = new Set(), duplicates = [], attemptFailures = []
  for (const [key, records] of [...byKey.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    const chain = auditAttemptChain(records), files = [...new Set(records.map(r => r.sourceFile))].sort(cmp)
    if (records.length > 1) duplicates.push({ key, count: records.length, unregisteredCount: chain.unregistered, verdicts: records.map(r => r.verdict), files })
    if (chain.reasons.length > 0) attemptFailures.push({ key, file: files[0] ?? null, reasons: chain.reasons })
    if (chain.reasons.length === 0 && records.some(r => r.verdict === RECEIPT_VERDICTS.PASS) && !records.some(r => r.verdict !== RECEIPT_VERDICTS.PASS)) passedKeys.add(key)
  }
  const effectivePassed = [...expectedKeys].filter(k => passedKeys.has(k)).sort(cmp)
  const missing = [...expectedKeys].filter(k => !passedKeys.has(k)).sort(cmp)
  const notExecuted = [...expectedKeys].filter(k => !byKey.has(k)).sort(cmp)
  const extra = [...byKey.keys()].filter(k => !expectedKeys.has(k)).sort(cmp)
  const byKeyFile = (a, b) => cmp(`${a.key ?? ''}|${a.file ?? ''}`, `${b.key ?? ''}|${b.file ?? ''}`)
  const failed = [
    ...catalogFailures.map(reason => ({ key: null, file: catalogFile ? path.basename(catalogFile) : null, reasons: [reason] })),
    ...attemptFailures,
    ...validatedRecords.filter(r => r.verdict === RECEIPT_VERDICTS.FAIL).map(r => ({ key: r.runKey, file: r.sourceFile, reasons: r.failReasons })),
  ].sort(byKeyFile)
  const forced = validatedRecords.filter(r => r.forcedQuit).map(r => ({ key: r.runKey, file: r.sourceFile })).sort(byKeyFile)
  const unverified = [
    ...topUnverified, ...unreadableFiles,
    ...validatedRecords.filter(r => r.verdict === RECEIPT_VERDICTS.UNVERIFIED).map(r => ({ key: r.runKey, file: r.sourceFile, reasons: r.unverifiedReasons })),
  ].sort(byKeyFile)
  const externalRequests = {
    clear: validatedRecords.filter(r => r.externalRequestsState === EXTERNAL_REQUEST_STATES.CLEAR).length,
    detected: validatedRecords.filter(r => r.externalRequestsState === EXTERNAL_REQUEST_STATES.DETECTED).length,
    unknown: validatedRecords.filter(r => r.externalRequestsState === EXTERNAL_REQUEST_STATES.UNKNOWN).length + unreadableFiles.length,
  }
  const hasUnidentifiable = unreadableFiles.length > 0 || validatedRecords.some(r => r.runKey === null)
  const reasons = [...catalogFailures, ...attemptFailures.flatMap(f => f.reasons)]
  for (const [cond, code] of [
    [expectedKeys.size === 0, 'EMPTY_EXPECTED_CATALOG'], [receiptFiles.length === 0, 'NO_RECEIPTS_FOUND'],
    [Boolean(buildResult && !buildResult.ok), buildResult?.code], [failed.length > 0, 'RECEIPT_FAILURES_PRESENT'],
    [forced.length > 0, 'FORCED_QUIT_DETECTED'], [unreadableFiles.length > 0, 'UNREADABLE_OR_TRUNCATED_RECEIPTS'],
    [notExecuted.length > 0 && !hasUnidentifiable && receiptFiles.length > 0, 'INCOMPLETE_COVERAGE'],
    [unverified.length > 0, 'UNVERIFIED_EVIDENCE_PRESENT'],
  ]) if (cond && code) reasons.push(code)

  const hasHardFailure = (buildResult && !buildResult.ok) || failed.length > 0
    || (!hasUnidentifiable && receiptFiles.length > 0 && notExecuted.length > 0)
  const hasUnverified = expectedKeys.size === 0 || receiptFiles.length === 0 || unverified.length > 0
  const verdict = hasHardFailure ? RECEIPT_VERDICTS.FAIL : hasUnverified ? RECEIPT_VERDICTS.UNVERIFIED : RECEIPT_VERDICTS.PASS

  return {
    schemaVersion: 1, verdict, exitCode: EXIT_CODES[verdict], headSha: expectedSha, profile,
    catalogDigest: resolvedCatalog.digest, reasons: [...new Set(reasons)].sort(cmp),
    build: buildResult ? { status: buildResult.status, code: buildResult.code, reasons: buildResult.reasons, buildId: buildResult.details.buildId } : null,
    coverage: { expected: expectedKeys.size, passed: effectivePassed.length, ratio: expectedKeys.size === 0 ? 0 : Number((effectivePassed.length / expectedKeys.size).toFixed(6)) },
    missing, notExecuted, extra, duplicates, failed, forced, unverified, externalRequests,
  }
}

export function parseCliArgs(argv) {
  const options = {
    expectedSha: null, profile: 'baseline', evidenceDir: null, catalogFile: null, expectedCatalogDigest: null,
    buildManifestPath: null, repoRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
    requireClean: true, expectedTargetKind: 'source-dev-build', allowedExternalHosts: [],
    platform: DEFAULT_CATALOG_DEFAULTS.platform, architecture: DEFAULT_CATALOG_DEFAULTS.architecture,
    locale: DEFAULT_CATALOG_DEFAULTS.locale, themes: ['light'], variant: DEFAULT_CATALOG_DEFAULTS.variant, json: false,
  }
  const valueFlags = {
    '--sha': ['expectedSha', false], '--profile': ['profile', false], '--evidence-dir': ['evidenceDir', true],
    '--catalog-file': ['catalogFile', true], '--catalog-digest': ['expectedCatalogDigest', false],
    '--build-manifest': ['buildManifestPath', true], '--repo': ['repoRoot', true], '--target-kind': ['expectedTargetKind', false],
    '--platform': ['platform', false], '--arch': ['architecture', false], '--locale': ['locale', false], '--variant': ['variant', false],
  }
  const reqVal = (flag, value) => { if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith('--')) throw new Error(`Missing value for ${flag}`); return value }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg in valueFlags) {
      const value = reqVal(arg, argv[++i])
      if (arg === '--target-kind' && !TARGET_KINDS.includes(value)) throw new Error(`Invalid --target-kind: ${value}`)
      const [key, isPath] = valueFlags[arg]
      options[key] = isPath ? path.resolve(value) : value
    } else if (arg === '--themes') {
      const value = argv[++i]
      if (typeof value !== 'string' || value.startsWith('--')) throw new Error('Missing value for --themes')
      options.themes = value.split(',').map(v => v.trim()).filter(Boolean)
    } else if (arg === '--allowed-host') options.allowedExternalHosts.push(reqVal(arg, argv[++i]))
    else if (arg === '--host') reqVal(arg, argv[++i])
    else if (arg === '--require-clean') options.requireClean = true
    else if (arg === '--json') options.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!options.expectedSha) throw new Error('Missing required --sha <40-hex>')
  if (!options.evidenceDir) throw new Error('Missing required --evidence-dir <dir>')
  return options
}

async function main() {
  let options, result
  try { options = parseCliArgs(process.argv.slice(2)); result = await verifyEvidence(options) }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exit(EXIT_CODES.UNVERIFIED) }
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  else process.stdout.write(`Verdict: ${result.verdict} (${result.coverage.passed}/${result.coverage.expected})${result.reasons.length ? `\nReasons: ${result.reasons.join(', ')}` : ''}\n`)
  process.exit(result.exitCode)
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) await main()
