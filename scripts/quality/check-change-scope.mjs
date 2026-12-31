import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_POLICY_PATH = path.resolve(import.meta.dirname, 'change-policy.json')
const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0
const matchesPrefix = (filePath, prefixes) => prefixes.some(prefix => filePath === prefix || filePath.startsWith(prefix))
const normalizePosix = filePath => filePath.replace(/\\/gu, '/').replace(/\/+/gu, '/').replace(/^\.\//u, '').replace(/^\//u, '')

export function loadPolicy(policyPath = DEFAULT_POLICY_PATH) {
  return JSON.parse(readFileSync(path.resolve(policyPath), 'utf8'))
}

export function expandNumstatPath(rawPath) {
  const trimmed = rawPath.trim()
  const brace = /^(?<prefix>.*)\{(?<from>[^}]*) => (?<to>[^}]*)\}(?<suffix>.*)$/u.exec(trimmed)
  if (brace?.groups) {
    const oldPath = normalizePosix(`${brace.groups.prefix}${brace.groups.from}${brace.groups.suffix}`)
    const newPath = normalizePosix(`${brace.groups.prefix}${brace.groups.to}${brace.groups.suffix}`)
    return { paths: oldPath === newPath ? [newPath] : [oldPath, newPath], displayPath: newPath, renamedFrom: oldPath }
  }
  const plain = /^(?<from>.+) => (?<to>.+)$/u.exec(trimmed)
  if (plain?.groups) {
    const oldPath = normalizePosix(plain.groups.from)
    const newPath = normalizePosix(plain.groups.to)
    return { paths: oldPath === newPath ? [newPath] : [oldPath, newPath], displayPath: newPath, renamedFrom: oldPath }
  }
  const normalized = normalizePosix(trimmed)
  return { paths: [normalized], displayPath: normalized, renamedFrom: null }
}

export function parseNumstat(output) {
  const entries = []
  for (const rawLine of output.split(/\r?\n/u)) {
    if (!rawLine.trim()) continue
    const t1 = rawLine.indexOf('\t')
    const t2 = t1 >= 0 ? rawLine.indexOf('\t', t1 + 1) : -1
    if (t1 < 0 || t2 < 0) continue
    const addedRaw = rawLine.slice(0, t1).trim()
    const deletedRaw = rawLine.slice(t1 + 1, t2).trim()
    const isBinary = addedRaw === '-' || deletedRaw === '-'
    const added = isBinary ? 0 : Number.parseInt(addedRaw, 10)
    const deleted = isBinary ? 0 : Number.parseInt(deletedRaw, 10)
    if (!isBinary && (Number.isNaN(added) || Number.isNaN(deleted))) continue
    entries.push({ ...expandNumstatPath(rawLine.slice(t2 + 1)), added, deleted, total: added + deleted, isBinary })
  }
  return entries
}

export function classifyBusinessDomain(filePath, policy) {
  if (!matchesPrefix(filePath, policy.productImplPaths)) return null
  for (const rule of policy.businessDomainRules ?? []) {
    if (matchesPrefix(filePath, rule.prefixes)) return rule.domain
  }
  const segments = filePath.split('/')
  return segments.length >= 3 ? `${segments[0]}/${segments[1]}` : segments[0]
}

export function validateMechanicalException(raw, policy, { expectedCommits = [] } = {}) {
  const errors = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['Mechanical exception manifest must be a JSON object.'] }
  }
  const spec = policy.mechanicalExceptionMarker
  for (const field of spec.requiredFields) {
    if (!isNonEmptyString(raw[field])) errors.push(`Mechanical exception missing required non-empty field "${field}".`)
  }
  if (isNonEmptyString(raw.type) && !spec.allowedTypes.includes(raw.type)) {
    errors.push(`Mechanical exception type "${raw.type}" must be one of: ${spec.allowedTypes.join(', ')}.`)
  }
  if (expectedCommits.length > 0 && isNonEmptyString(raw.boundCommit)) {
    const normalized = raw.boundCommit.trim().toLowerCase()
    if (!expectedCommits.some(commit => commit.toLowerCase() === normalized)) {
      errors.push(`Mechanical exception boundCommit "${raw.boundCommit}" does not match current commit (${expectedCommits.join(' or ')}).`)
    }
  }
  return { valid: errors.length === 0, errors }
}

export function validateMigrationManifest(raw, policy) {
  const errors = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['Contract migration manifest must be a JSON object.'] }
  }
  const spec = policy.contractMigrationMarker
  for (const field of spec.requiredFields) {
    if (!isNonEmptyString(raw[field])) errors.push(`Contract migration manifest missing required non-empty field "${field}".`)
  }
  const capabilityDecreased = raw[spec.capabilityDecreaseField] === true
  if (capabilityDecreased) {
    const card = raw[spec.decisionCardField]
    if (!card || typeof card !== 'object' || Array.isArray(card)) {
      errors.push(`User capability decrease requires "${spec.decisionCardField}" with all 6 non-technical decision-card fields.`)
    } else {
      for (const field of spec.decisionCardRequiredFields) {
        const value = card[field]
        const validOptions = field === 'options' && Array.isArray(value) && value.length >= 1 && value.length <= 3 && value.every(isNonEmptyString)
        if (!isNonEmptyString(value) && !validOptions) errors.push(`Maintainer decision card missing valid field "${field}".`)
      }
    }
  }
  return { valid: errors.length === 0, errors, capabilityDecreased }
}

export function evaluateChangeScope({
  entries,
  policy,
  mechanicalException = null,
  expectedCommits = [],
  migrationManifest = null,
  allowMigration = false,
}) {
  const testRegexes = policy.testPathPatterns.map(pattern => new RegExp(pattern, 'u'))
  const generatedRegexes = policy.generatedOrResourcePatterns.map(pattern => new RegExp(pattern, 'u'))
  const contractAndGatePaths = policy.contractAndGatePaths ?? ['contracts/product/', 'test/product-contracts/', 'scripts/quality/']
  const isTestPath = filePath => testRegexes.some(regex => regex.test(filePath))
  const isGeneratedPath = filePath => generatedRegexes.some(regex => regex.test(filePath))

  let handwrittenLines = 0
  let testLines = 0
  let generatedOrResourceLines = 0
  const binaryFiles = []
  const affectedDomains = new Set()
  const touchedProtectedPaths = new Set()
  const touchedContractAndGatePaths = new Set()
  const touchedProductImplPaths = new Set()
  const handwrittenFiles = []
  const exceptionMarkerFile = policy.mechanicalExceptionMarker.file
  const migrationMarkerFile = policy.contractMigrationMarker.file

  for (const entry of entries) {
    const isMarkerOnly = entry.paths.every(p => p === exceptionMarkerFile || p === migrationMarkerFile)
    if (entry.isBinary) binaryFiles.push(entry.displayPath)
    else if (entry.paths.every(isTestPath)) testLines += entry.total
    else if (entry.paths.every(isGeneratedPath) || isMarkerOnly) generatedOrResourceLines += entry.total
    else {
      handwrittenLines += entry.total
      handwrittenFiles.push({ path: entry.displayPath, added: entry.added, deleted: entry.deleted, total: entry.total })
    }

    for (const filePath of entry.paths) {
      if (filePath === migrationMarkerFile || filePath === exceptionMarkerFile) continue
      if (matchesPrefix(filePath, policy.protectedPaths)) touchedProtectedPaths.add(filePath)
      if (matchesPrefix(filePath, contractAndGatePaths)) touchedContractAndGatePaths.add(filePath)
      if (matchesPrefix(filePath, policy.productImplPaths) && !isTestPath(filePath) && !isGeneratedPath(filePath)) {
        touchedProductImplPaths.add(filePath)
        const domain = classifyBusinessDomain(filePath, policy)
        if (domain) affectedDomains.add(domain)
      }
    }
  }

  const reasons = []
  const warnings = []
  let status = 'PASS'
  const exceptionResult = mechanicalException !== null ? validateMechanicalException(mechanicalException, policy, { expectedCommits }) : null
  const migrationResult = migrationManifest !== null ? validateMigrationManifest(migrationManifest, policy) : null
  const hasValidMigration = allowMigration || Boolean(migrationResult?.valid)
  const hasValidException = Boolean(exceptionResult?.valid)

  if (handwrittenLines > policy.maxHandwrittenLines) {
    if (hasValidException) {
      warnings.push(`Handwritten diff (${handwrittenLines} lines) exceeds ${policy.maxHandwrittenLines} lines, allowed by verified mechanical exception (${mechanicalException.type}).`)
    } else {
      status = 'BLOCK'
      const detail = exceptionResult && !exceptionResult.valid ? ` Invalid mechanical exception: ${exceptionResult.errors.join(' ')}` : ''
      reasons.push(`Handwritten diff has ${handwrittenLines} changed lines (limit: ${policy.maxHandwrittenLines}). Split this PR into smaller independently verifiable PRs under ${policy.maxHandwrittenLines} handwritten lines each, or supply a verified commit-bound ${exceptionMarkerFile} for pure mechanical changes.${detail}`)
    }
  } else if (handwrittenLines > policy.highRiskHandwrittenLines) {
    status = 'WARN'
    warnings.push(`Handwritten diff has ${handwrittenLines} changed lines (high-risk threshold: ${policy.highRiskHandwrittenLines}). Trigger independent high-risk cross-model review before merge.`)
  }

  const domainList = [...affectedDomains].sort()
  if (domainList.length > policy.maxBusinessDomains) {
    if (!hasValidException) {
      status = 'BLOCK'
      reasons.push(`PR touches ${domainList.length} independent business domains (${domainList.join(', ')}), exceeding limit ${policy.maxBusinessDomains}. Split into separate PRs with at most ${policy.maxBusinessDomains} business domains each.`)
    } else {
      warnings.push(`PR touches ${domainList.length} business domains (${domainList.join(', ')}), allowed by verified mechanical exception (${mechanicalException.type}).`)
    }
  }

  if (touchedProductImplPaths.size > 0 && touchedContractAndGatePaths.size > 0 && !hasValidMigration) {
    status = 'BLOCK'
    const detail = migrationResult && !migrationResult.valid ? ` Invalid migration manifest: ${migrationResult.errors.join(' ')}` : ''
    reasons.push(`PR simultaneously modifies product implementation (${[...touchedProductImplPaths].sort().slice(0, 5).join(', ')}) and protected contract/gate paths (${[...touchedContractAndGatePaths].sort().slice(0, 5).join(', ')}). Split product changes from contract/gate changes, or add a verified ${migrationMarkerFile} manifest.${detail}`)
  }

  return {
    status,
    handwrittenLines,
    testLines,
    generatedOrResourceLines,
    binaryFiles: binaryFiles.sort(),
    affectedDomains: domainList,
    touchedProtectedPaths: [...touchedProtectedPaths].sort(),
    touchedContractAndGatePaths: [...touchedContractAndGatePaths].sort(),
    touchedProductImplPaths: [...touchedProductImplPaths].sort(),
    handwrittenFiles,
    mechanicalExceptionVerified: hasValidException,
    migrationManifestVerified: hasValidMigration,
    warnings,
    reasons,
  }
}

export function runGit(args, cwd) {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  })
}

function readJsonFromGitOrDisk({ gitRef, repoPath, explicitFile, cwd }) {
  if (explicitFile) {
    const abs = path.resolve(cwd, explicitFile)
    if (!existsSync(abs)) return { present: true, error: `Manifest file not found: ${explicitFile}` }
    try {
      return { present: true, value: JSON.parse(readFileSync(abs, 'utf8')) }
    } catch (error) {
      return { present: true, error: `Invalid JSON in ${explicitFile}: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  if (!gitRef) return { present: false, value: null }
  try {
    runGit(['cat-file', '-e', `${gitRef}:${repoPath}`], cwd)
  } catch {
    return { present: false, value: null }
  }
  try {
    return { present: true, value: JSON.parse(runGit(['show', `${gitRef}:${repoPath}`], cwd)) }
  } catch (error) {
    return { present: true, error: `Invalid JSON in ${gitRef}:${repoPath}: ${error instanceof Error ? error.message : String(error)}` }
  }
}

function resolveExpectedExceptionCommits({ head, headSha, markerFile, cwd }) {
  if (!head) return headSha ? [headSha] : []
  const resolvedHead = runGit(['rev-parse', '--verify', `${head}^{commit}`], cwd).trim()
  const commits = [resolvedHead]
  try {
    const parentSha = runGit(['rev-parse', '--verify', `${head}^1^{commit}`], cwd).trim()
    const headFiles = runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', resolvedHead], cwd)
      .split(/\r?\n/u).map(line => normalizePosix(line.trim())).filter(Boolean)
    if (headFiles.length === 1 && headFiles[0] === markerFile) commits.push(parentSha)
  } catch {
    return commits
  }
  return commits
}

function parseCliArgs(argv) {
  const opts = {
    base: 'origin/master', head: 'HEAD', policy: DEFAULT_POLICY_PATH, numstatFile: null,
    numstatStdin: false, exceptionFile: null, migrationFile: null, headSha: null,
    allowMigration: false, json: false, cwd: process.cwd(),
  }
  const valueFlags = new Map([
    ['--base', 'base'], ['--head', 'head'], ['--policy', 'policy'], ['--numstat-file', 'numstatFile'],
    ['--exception-file', 'exceptionFile'], ['--migration-file', 'migrationFile'], ['--head-sha', 'headSha'],
  ])
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (valueFlags.has(arg)) opts[valueFlags.get(arg)] = argv[++i]
    else if (arg === '--cwd') opts.cwd = path.resolve(argv[++i])
    else if (arg === '--numstat-stdin') opts.numstatStdin = true
    else if (arg === '--allow-migration') opts.allowMigration = true
    else if (arg === '--json') opts.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

function main() {
  const options = parseCliArgs(process.argv.slice(2))
  const policy = loadPolicy(options.policy)
  let numstatText = ''
  let gitHeadRef = null
  if (options.numstatStdin) {
    numstatText = readFileSync(0, 'utf8')
  } else if (options.numstatFile) {
    numstatText = readFileSync(path.resolve(options.cwd, options.numstatFile), 'utf8')
  } else {
    try {
      const mergeBase = runGit(['merge-base', options.base, options.head], options.cwd).trim()
      numstatText = runGit(['diff', '--numstat', '-M', mergeBase, options.head], options.cwd)
      gitHeadRef = options.head
    } catch (error) {
      const message = `Unable to compute git diff between "${options.base}" and "${options.head}": ${error instanceof Error ? error.message : String(error)}`
      if (options.json) console.log(JSON.stringify({ status: 'ERROR', error: message }, null, 2))
      else console.error(message)
      process.exit(2)
    }
  }

  const exceptionLoaded = readJsonFromGitOrDisk({ gitRef: gitHeadRef, repoPath: policy.mechanicalExceptionMarker.file, explicitFile: options.exceptionFile, cwd: options.cwd })
  const migrationLoaded = readJsonFromGitOrDisk({ gitRef: gitHeadRef, repoPath: policy.contractMigrationMarker.file, explicitFile: options.migrationFile, cwd: options.cwd })
  const expectedCommits = resolveExpectedExceptionCommits({ head: gitHeadRef, headSha: options.headSha, markerFile: policy.mechanicalExceptionMarker.file, cwd: options.cwd })
  const result = evaluateChangeScope({
    entries: parseNumstat(numstatText),
    policy,
    mechanicalException: exceptionLoaded.present ? (exceptionLoaded.value ?? { invalidJsonError: exceptionLoaded.error }) : null,
    expectedCommits,
    migrationManifest: migrationLoaded.present ? (migrationLoaded.value ?? { invalidJsonError: migrationLoaded.error }) : null,
    allowMigration: options.allowMigration,
  })
  if (exceptionLoaded.error && result.status === 'BLOCK') result.reasons.push(exceptionLoaded.error)
  if (migrationLoaded.error && result.status === 'BLOCK') result.reasons.push(migrationLoaded.error)

  if (options.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(`[change-scope] ${result.status} | handwritten=${result.handwrittenLines} test=${result.testLines} generated/docs=${result.generatedOrResourceLines} binary=${result.binaryFiles.length} domains=${result.affectedDomains.length} (${result.affectedDomains.join(', ') || 'none'})`)
    for (const warning of result.warnings) console.warn(`WARN: ${warning}`)
    for (const reason of result.reasons) console.error(`BLOCK: ${reason}`)
  }
  process.exit(result.status === 'BLOCK' ? 1 : 0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(2)
  }
}
