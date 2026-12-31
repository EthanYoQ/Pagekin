import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadPolicy, runGit, validateMigrationManifest } from './check-change-scope.mjs'
import { validateContractDocument } from './run-product-contracts.mjs'

const DEFAULT_POLICY_PATH = path.resolve(import.meta.dirname, 'change-policy.json')
const CONTRACTS_PREFIX = 'contracts/product/'
const CONTRACT_TESTS_PREFIX = 'test/product-contracts/'
const SCHEMA_FILE = 'contracts/product/schema.json'
const README_FILE = 'contracts/product/README.md'
const SKIP_OR_ONLY_PATTERN = /\b(?:it|test|describe)\.(?:skip|todo|only)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\b/gu
const normalizePosix = filePath => filePath.replace(/\\/gu, '/').replace(/\/+/gu, '/').replace(/^\.\//u, '')
const countSkipMarkers = source => [...source.matchAll(SKIP_OR_ONLY_PATTERN)].length

function parseNameStatus(output) {
  const changes = []
  for (const rawLine of output.split(/\r?\n/u)) {
    if (!rawLine.trim()) continue
    const parts = rawLine.split('\t')
    const status = parts[0][0]
    if ((status === 'R' || status === 'C') && parts.length >= 3) {
      changes.push({ status, oldPath: normalizePosix(parts[1]), newPath: normalizePosix(parts[2]) })
    } else if (parts.length >= 2) {
      const filePath = normalizePosix(parts[1])
      changes.push({ status, oldPath: filePath, newPath: filePath })
    }
  }
  return changes
}

function readGitFile(ref, filePath, cwd) {
  try {
    return runGit(['show', `${ref}:${filePath}`], cwd)
  } catch {
    return null
  }
}

function collectBaseRegisteredTestIds(mergeBase, cwd, migrationFile) {
  const testIds = new Set()
  let files = []
  try {
    files = runGit(['ls-tree', '-r', '--name-only', mergeBase, CONTRACTS_PREFIX], cwd)
      .split(/\r?\n/u).map(line => normalizePosix(line.trim()))
      .filter(file => file.endsWith('.json') && file !== SCHEMA_FILE && file !== migrationFile)
  } catch {
    return testIds
  }
  for (const file of files) {
    const text = readGitFile(mergeBase, file, cwd)
    if (!text) continue
    try {
      const doc = JSON.parse(text)
      for (const clause of [...(doc.must ?? []), ...(doc.mustNot ?? [])]) {
        if (typeof clause?.testId === 'string' && clause.testId) testIds.add(clause.testId)
      }
    } catch {
      continue
    }
  }
  return testIds
}

function diffContractDocuments(filePath, baseDoc, headDoc) {
  const violations = []
  if (headDoc.id !== baseDoc.id) violations.push(`${filePath}: contract id changed from "${baseDoc.id}" to "${headDoc.id}".`)
  if (headDoc.version < baseDoc.version) violations.push(`${filePath}: contract version regressed from ${baseDoc.version} to ${headDoc.version}.`)
  if (headDoc.promise !== baseDoc.promise) violations.push(`${filePath}: top-level "promise" was modified.`)
  const headIssues = new Set(headDoc.sourceIssues ?? [])
  for (const issue of baseDoc.sourceIssues ?? []) {
    if (!headIssues.has(issue)) violations.push(`${filePath}: removed sourceIssue #${issue}.`)
  }
  for (const kind of ['must', 'mustNot']) {
    const headById = new Map((headDoc[kind] ?? []).map(clause => [clause.id, clause]))
    for (const baseClause of baseDoc[kind] ?? []) {
      const headClause = headById.get(baseClause.id)
      if (!headClause) {
        violations.push(`${filePath}: removed "${kind}" clause "${baseClause.id}" (testId: ${baseClause.testId}).`)
        continue
      }
      if (headClause.testId !== baseClause.testId) {
        violations.push(`${filePath}: changed testId of "${kind}" clause "${baseClause.id}" from "${baseClause.testId}" to "${headClause.testId}".`)
      }
      if ((headClause.given ?? '') !== (baseClause.given ?? '') || headClause.expect !== baseClause.expect) {
        violations.push(`${filePath}: modified/weakened "${kind}" clause "${baseClause.id}".`)
      }
    }
  }
  return violations
}

function loadMigrationManifest({ head, migrationFile, policy, cwd }) {
  if (migrationFile) {
    const abs = path.resolve(cwd, migrationFile)
    if (!existsSync(abs)) return { present: true, error: `Migration manifest file not found: ${migrationFile}` }
    try {
      return { present: true, value: JSON.parse(readFileSync(abs, 'utf8')) }
    } catch (error) {
      return { present: true, error: `Invalid JSON in ${migrationFile}: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  const targetFile = policy.contractMigrationMarker.file
  const text = readGitFile(head, targetFile, cwd)
  if (text === null) return { present: false, value: null }
  try {
    return { present: true, value: JSON.parse(text) }
  } catch (error) {
    return { present: true, error: `Invalid JSON in ${head}:${targetFile}: ${error instanceof Error ? error.message : String(error)}` }
  }
}

export function checkContractChanges({ base = 'origin/master', head = 'HEAD', policy = loadPolicy(), migrationFile = null, cwd = process.cwd() }) {
  const mergeBase = runGit(['merge-base', base, head], cwd).trim()
  const changes = parseNameStatus(runGit(['diff', '--name-status', '-M', mergeBase, head], cwd))
  const migrationRepoPath = policy.contractMigrationMarker.file
  const testRegexes = policy.testPathPatterns.map(pattern => new RegExp(pattern, 'u'))
  const generatedRegexes = policy.generatedOrResourcePatterns.map(pattern => new RegExp(pattern, 'u'))
  const isProdPath = p => policy.productImplPaths.some(prefix => p.startsWith(prefix)) && !testRegexes.some(r => r.test(p)) && !generatedRegexes.some(r => r.test(p))

  const contractChanges = changes.filter(c => (c.oldPath.startsWith(CONTRACTS_PREFIX) || c.newPath.startsWith(CONTRACTS_PREFIX)) && c.newPath !== migrationRepoPath && c.oldPath !== migrationRepoPath)
  const contractTestChanges = changes.filter(c => c.oldPath.startsWith(CONTRACT_TESTS_PREFIX) || c.newPath.startsWith(CONTRACT_TESTS_PREFIX))
  const productImplChanges = changes.filter(c => isProdPath(c.oldPath) || isProdPath(c.newPath))

  if (contractChanges.length === 0 && contractTestChanges.length === 0) {
    return { status: 'PASS', additiveOnly: true, migrationManifestVerified: false, violations: [], schemaErrors: [] }
  }

  const schemaErrors = []
  const weakeningViolations = []
  const baseTestIds = collectBaseRegisteredTestIds(mergeBase, cwd, migrationRepoPath)

  for (const change of contractChanges) {
    if (change.oldPath === README_FILE && change.newPath === README_FILE) continue
    if (change.oldPath === SCHEMA_FILE || change.newPath === SCHEMA_FILE) {
      if (change.status !== 'A') weakeningViolations.push(`${SCHEMA_FILE}: modifying or deleting existing contract schema requires a verified migration manifest.`)
      continue
    }
    if (change.status === 'D' || (change.status === 'R' && change.oldPath.startsWith(CONTRACTS_PREFIX))) {
      weakeningViolations.push(`${change.oldPath}: deleting or renaming an existing product contract requires a verified migration manifest.`)
      continue
    }
    if (!change.newPath.endsWith('.json')) continue
    let headDoc
    try {
      headDoc = JSON.parse(readGitFile(head, change.newPath, cwd) ?? '')
    } catch (error) {
      schemaErrors.push(`${change.newPath}: invalid JSON (${error instanceof Error ? error.message : String(error)}).`)
      continue
    }
    const validation = validateContractDocument(headDoc, change.newPath)
    if (!validation.valid) {
      schemaErrors.push(...validation.errors.map(err => `${change.newPath}: ${err}`))
      continue
    }
    if (change.status !== 'A') {
      const baseRaw = readGitFile(mergeBase, change.oldPath, cwd)
      if (baseRaw !== null) weakeningViolations.push(...diffContractDocuments(change.newPath, JSON.parse(baseRaw), headDoc))
    }
  }

  for (const change of contractTestChanges) {
    if (change.status === 'D' || change.status === 'R') {
      weakeningViolations.push(`${change.oldPath}: deleting or renaming an existing protected contract test requires a verified migration manifest.`)
      continue
    }
    const headText = readGitFile(head, change.newPath, cwd) ?? ''
    if (change.status === 'A') {
      if (countSkipMarkers(headText) > 0) weakeningViolations.push(`${change.newPath}: new contract test must not contain .skip, .todo, or .only directives.`)
      continue
    }
    if (productImplChanges.length > 0) {
      weakeningViolations.push(`${change.newPath}: modifying existing protected contract tests alongside product implementation (${productImplChanges.map(c => c.newPath).slice(0, 4).join(', ')}) requires a verified migration manifest.`)
    }
    const baseText = readGitFile(mergeBase, change.oldPath, cwd) ?? ''
    if (countSkipMarkers(headText) > countSkipMarkers(baseText)) weakeningViolations.push(`${change.newPath}: introduced .skip, .todo, or .only directive in protected contract test.`)
    for (const testId of baseTestIds) {
      if (baseText.includes(testId) && !headText.includes(testId)) weakeningViolations.push(`${change.newPath}: removed registered testId "${testId}" from protected contract test.`)
    }
  }

  if (schemaErrors.length > 0) {
    return { status: 'BLOCK', additiveOnly: false, migrationManifestVerified: false, violations: [...schemaErrors, ...weakeningViolations], schemaErrors }
  }
  if (weakeningViolations.length === 0) {
    return { status: 'PASS', additiveOnly: true, migrationManifestVerified: false, violations: [], schemaErrors: [] }
  }

  const migrationLoaded = loadMigrationManifest({ head, migrationFile, policy, cwd })
  if (migrationLoaded.present && !migrationLoaded.error) {
    const check = validateMigrationManifest(migrationLoaded.value, policy)
    if (check.valid) {
      return { status: 'PASS', additiveOnly: false, migrationManifestVerified: true, capabilityDecreased: check.capabilityDecreased, violations: [], schemaErrors: [] }
    }
    return { status: 'BLOCK', additiveOnly: false, migrationManifestVerified: false, violations: [...weakeningViolations, ...check.errors], schemaErrors: [] }
  }

  const extra = migrationLoaded.error
    ? [migrationLoaded.error]
    : [`Add a verified ${migrationRepoPath} manifest (with negativeControlReplay, equivalenceProof, independentReview, and maintainerDecisionCard if userCapabilityDecreased is true), or keep contract changes purely additive.`]
  return { status: 'BLOCK', additiveOnly: false, migrationManifestVerified: false, violations: [...weakeningViolations, ...extra], schemaErrors: [] }
}

function parseCliArgs(argv) {
  const opts = { base: 'origin/master', head: 'HEAD', policy: DEFAULT_POLICY_PATH, migrationFile: null, json: false, cwd: process.cwd() }
  const valueFlags = new Map([['--base', 'base'], ['--head', 'head'], ['--policy', 'policy'], ['--migration-file', 'migrationFile']])
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (valueFlags.has(arg)) opts[valueFlags.get(arg)] = argv[++i]
    else if (arg === '--cwd') opts.cwd = path.resolve(argv[++i])
    else if (arg === '--json') opts.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

function main() {
  const options = parseCliArgs(process.argv.slice(2))
  const result = checkContractChanges({ base: options.base, head: options.head, policy: loadPolicy(options.policy), migrationFile: options.migrationFile, cwd: options.cwd })
  if (options.json) console.log(JSON.stringify(result, null, 2))
  else if (result.status === 'PASS') console.log(`[contract-changes] PASS | ${result.migrationManifestVerified ? 'verified contract migration manifest' : 'additive or unchanged contracts'}`)
  else {
    console.error('[contract-changes] BLOCK')
    for (const violation of result.violations) console.error(`  - ${violation}`)
  }
  process.exit(result.status === 'PASS' ? 0 : 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(2)
  }
}
