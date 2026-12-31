import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyBuildManifest } from './build-manifest.mjs'
import { buildExpectedCatalog, DEFAULT_CATALOG_DEFAULTS, loadCatalogFile } from './scenario-catalog.mjs'
import { EXTERNAL_REQUEST_STATES, parseReceiptFile, RECEIPT_VERDICTS, validateReceiptRecord } from './validate-receipt.mjs'

export const EXIT_CODES = Object.freeze({ PASS: 0, FAIL: 1, UNVERIFIED: 2 })
const SHA1_HEX = /^[0-9a-f]{40}$/u
const toPosix = value => value.split(path.sep).join('/')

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
  return files.sort((a, b) => toPosix(path.relative(rootDir, a)).localeCompare(toPosix(path.relative(rootDir, b))))
}

function buildModeLookup(entries) {
  const lookup = new Map()
  for (const entry of entries) {
    const pair = `${entry.scenarioId}|${entry.theme}`
    if (!lookup.has(pair)) lookup.set(pair, entry.mode)
  }
  return lookup
}

export async function verifyEvidence({
  expectedSha,
  profile = 'baseline',
  evidenceDir,
  repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
  catalogFile = null,
  catalog = null,
  buildManifestPath = null,
  buildManifest = null,
  requireClean = false,
  requireProvenanceSha = true,
  platform = DEFAULT_CATALOG_DEFAULTS.platform,
  architecture = DEFAULT_CATALOG_DEFAULTS.architecture,
  locale = DEFAULT_CATALOG_DEFAULTS.locale,
  themes = ['light'],
  variant = DEFAULT_CATALOG_DEFAULTS.variant,
  gitState = null,
}) {
  if (typeof expectedSha !== 'string' || !SHA1_HEX.test(expectedSha)) throw new Error(`INVALID_EXPECTED_SHA:${expectedSha}`)

  const defaults = { platform, architecture, locale, theme: themes[0] ?? 'light', variant }
  let resolvedCatalog
  try {
    resolvedCatalog = catalog ?? (catalogFile ? loadCatalogFile(catalogFile, defaults)
      : await buildExpectedCatalog({ repoRoot, profile, platform, architecture, locale, themes, variant }))
  } catch (error) {
    return {
      schemaVersion: 1, verdict: RECEIPT_VERDICTS.UNVERIFIED, exitCode: EXIT_CODES.UNVERIFIED,
      headSha: expectedSha, profile, catalogDigest: null, reasons: [`CATALOG_LOAD_ERROR:${error.message}`],
      build: null, coverage: { expected: 0, passed: 0, ratio: 0 },
      missing: [], notExecuted: [], extra: [], duplicates: [], failed: [], forced: [],
      unverified: [{ file: catalogFile ? path.basename(catalogFile) : null, reasons: [`CATALOG_LOAD_ERROR:${error.message}`] }],
      externalRequests: { clear: 0, detected: 0, unknown: 0 },
    }
  }

  const expectedKeys = new Set(resolvedCatalog.entries.map(entry => entry.key))
  const modeLookup = buildModeLookup(resolvedCatalog.entries)

  let buildResult = null
  let expectedBuildId = null
  const topUnverified = []
  if (buildManifest || buildManifestPath) {
    let manifestObj = buildManifest
    if (!manifestObj && buildManifestPath) {
      try { manifestObj = JSON.parse(fs.readFileSync(buildManifestPath, 'utf8')) } catch (error) {
        topUnverified.push({ file: path.basename(buildManifestPath), reasons: [`BUILD_MANIFEST_UNREADABLE:${error.message}`] })
      }
    }
    if (manifestObj) {
      expectedBuildId = typeof manifestObj.buildId === 'string' ? manifestObj.buildId : null
      buildResult = verifyBuildManifest({ repoRoot, manifest: manifestObj, expectedSha, requireClean, gitState })
    }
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
      validatedRecords.push(validateReceiptRecord(record, { expectedSha, expectedBuildId, requireProvenanceSha, defaults, modeLookup, sourceFile: relFile }))
    }
  }

  const byKey = new Map()
  for (const record of validatedRecords) {
    if (!record.runKey) continue
    const list = byKey.get(record.runKey) ?? []
    list.push(record)
    byKey.set(record.runKey, list)
  }

  const passedKeys = new Set()
  const duplicates = []
  for (const [key, records] of [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (records.length > 1) {
      duplicates.push({ key, count: records.length, verdicts: records.map(r => r.verdict), files: [...new Set(records.map(r => r.sourceFile))].sort() })
    }
    if (records.some(r => r.verdict === RECEIPT_VERDICTS.PASS)
      && !records.some(r => r.verdict === RECEIPT_VERDICTS.FAIL || r.verdict === RECEIPT_VERDICTS.UNVERIFIED)) {
      passedKeys.add(key)
    }
  }

  const effectivePassed = [...expectedKeys].filter(key => passedKeys.has(key)).sort()
  const missing = [...expectedKeys].filter(key => !passedKeys.has(key)).sort()
  const notExecuted = [...expectedKeys].filter(key => !byKey.has(key)).sort()
  const extra = [...byKey.keys()].filter(key => !expectedKeys.has(key)).sort()
  const byKeyFile = (a, b) => `${a.key ?? ''}|${a.file ?? ''}`.localeCompare(`${b.key ?? ''}|${b.file ?? ''}`)

  const failed = validatedRecords.filter(r => r.verdict === RECEIPT_VERDICTS.FAIL)
    .map(r => ({ key: r.runKey, file: r.sourceFile, reasons: r.failReasons })).sort(byKeyFile)
  const forced = validatedRecords.filter(r => r.forcedQuit)
    .map(r => ({ key: r.runKey, file: r.sourceFile })).sort(byKeyFile)
  const unverified = [
    ...topUnverified,
    ...unreadableFiles,
    ...validatedRecords.filter(r => r.verdict === RECEIPT_VERDICTS.UNVERIFIED)
      .map(r => ({ key: r.runKey, file: r.sourceFile, reasons: r.unverifiedReasons })),
  ].sort(byKeyFile)

  const externalRequests = {
    clear: validatedRecords.filter(r => r.externalRequestsState === EXTERNAL_REQUEST_STATES.CLEAR).length,
    detected: validatedRecords.filter(r => r.externalRequestsState === EXTERNAL_REQUEST_STATES.DETECTED).length,
    unknown: validatedRecords.filter(r => r.externalRequestsState === EXTERNAL_REQUEST_STATES.UNKNOWN).length + unreadableFiles.length,
  }

  const reasons = []
  if (expectedKeys.size === 0) reasons.push('EMPTY_EXPECTED_CATALOG')
  if (receiptFiles.length === 0) reasons.push('NO_RECEIPTS_FOUND')
  if (buildResult && !buildResult.ok) reasons.push(buildResult.code)
  if (failed.length > 0) reasons.push('RECEIPT_FAILURES_PRESENT')
  if (forced.length > 0) reasons.push('FORCED_QUIT_DETECTED')
  if (unreadableFiles.length > 0) reasons.push('UNREADABLE_OR_TRUNCATED_RECEIPTS')
  if (notExecuted.length > 0 && unreadableFiles.length === 0 && receiptFiles.length > 0) reasons.push('INCOMPLETE_COVERAGE')
  if (unverified.length > 0) reasons.push('UNVERIFIED_EVIDENCE_PRESENT')

  const hasHardFailure = (buildResult && !buildResult.ok) || failed.length > 0
    || (unreadableFiles.length === 0 && receiptFiles.length > 0 && notExecuted.length > 0)
  const hasUnverified = expectedKeys.size === 0 || receiptFiles.length === 0 || unverified.length > 0
  const verdict = hasHardFailure ? RECEIPT_VERDICTS.FAIL : hasUnverified ? RECEIPT_VERDICTS.UNVERIFIED : RECEIPT_VERDICTS.PASS

  return {
    schemaVersion: 1,
    verdict,
    exitCode: EXIT_CODES[verdict],
    headSha: expectedSha,
    profile: resolvedCatalog.profile,
    catalogDigest: resolvedCatalog.digest,
    reasons: [...new Set(reasons)].sort(),
    build: buildResult ? { status: buildResult.status, code: buildResult.code, reasons: buildResult.reasons, buildId: buildResult.details.buildId } : null,
    coverage: {
      expected: expectedKeys.size,
      passed: effectivePassed.length,
      ratio: expectedKeys.size === 0 ? 0 : Number((effectivePassed.length / expectedKeys.size).toFixed(6)),
    },
    missing, notExecuted, extra, duplicates, failed, forced, unverified, externalRequests,
  }
}

export function parseCliArgs(argv) {
  const options = {
    expectedSha: null, profile: 'baseline', evidenceDir: null, catalogFile: null, buildManifestPath: null,
    repoRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
    requireClean: false, platform: DEFAULT_CATALOG_DEFAULTS.platform, architecture: DEFAULT_CATALOG_DEFAULTS.architecture,
    locale: DEFAULT_CATALOG_DEFAULTS.locale, themes: ['light'], variant: DEFAULT_CATALOG_DEFAULTS.variant, json: false,
  }
  const next = (flag, index) => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
    return value
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--sha') options.expectedSha = next(arg, i++)
    else if (arg === '--profile') options.profile = next(arg, i++)
    else if (arg === '--evidence-dir') options.evidenceDir = path.resolve(next(arg, i++))
    else if (arg === '--catalog-file') options.catalogFile = path.resolve(next(arg, i++))
    else if (arg === '--build-manifest') options.buildManifestPath = path.resolve(next(arg, i++))
    else if (arg === '--repo') options.repoRoot = path.resolve(next(arg, i++))
    else if (arg === '--platform') options.platform = next(arg, i++)
    else if (arg === '--arch') options.architecture = next(arg, i++)
    else if (arg === '--locale') options.locale = next(arg, i++)
    else if (arg === '--themes') options.themes = next(arg, i++).split(',').map(v => v.trim()).filter(Boolean)
    else if (arg === '--variant') options.variant = next(arg, i++)
    else if (arg === '--host') next(arg, i++)
    else if (arg === '--require-clean') options.requireClean = true
    else if (arg === '--json') options.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!options.expectedSha) throw new Error('Missing required --sha <40-hex>')
  if (!options.evidenceDir) throw new Error('Missing required --evidence-dir <dir>')
  return options
}

async function main() {
  let options
  try { options = parseCliArgs(process.argv.slice(2)) } catch (error) { process.stderr.write(`${error.message}\n`); process.exit(EXIT_CODES.UNVERIFIED) }
  let result
  try { result = await verifyEvidence(options) } catch (error) { process.stderr.write(`${error.message}\n`); process.exit(EXIT_CODES.UNVERIFIED) }
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  else {
    process.stdout.write(`Verdict: ${result.verdict} (${result.coverage.passed}/${result.coverage.expected})\n`)
    if (result.reasons.length > 0) process.stdout.write(`Reasons: ${result.reasons.join(', ')}\n`)
  }
  process.exit(result.exitCode)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
