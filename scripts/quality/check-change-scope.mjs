import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_POLICY_PATH = path.resolve(import.meta.dirname, 'change-policy.json')
const CONTRACT_PROTECTED_PREFIXES = ['contracts/product/', 'test/product-contracts/']
const MAX_CLEANUP_DELETION_ADDED_LINES = 100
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

function parseCounts(addedRaw, deletedRaw, context) {
  const isBinary = addedRaw === '-' && deletedRaw === '-'
  if (isBinary) return { added: 0, deleted: 0, total: 0, isBinary: true }
  if (!/^\d+$/u.test(addedRaw) || !/^\d+$/u.test(deletedRaw)) {
    throw new Error(`Malformed numstat counts in record: ${context}`)
  }
  const added = Number.parseInt(addedRaw, 10)
  const deleted = Number.parseInt(deletedRaw, 10)
  return { added, deleted, total: added + deleted, isBinary: false }
}

export function parseNumstatZ(output) {
  if (!output) return []
  if (!output.endsWith('\0')) throw new Error('Malformed NUL numstat output: missing terminal NUL byte.')
  const tokens = output.slice(0, -1).split('\0')
  const entries = []
  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i]
    const t1 = record.indexOf('\t')
    const t2 = t1 >= 0 ? record.indexOf('\t', t1 + 1) : -1
    if (t1 < 0 || t2 < 0) throw new Error(`Malformed NUL numstat record: ${JSON.stringify(record)}`)
    const counts = parseCounts(record.slice(0, t1), record.slice(t1 + 1, t2), record)
    const rest = record.slice(t2 + 1)
    if (rest === '') {
      if (i + 2 >= tokens.length) throw new Error(`Truncated NUL rename record after: ${JSON.stringify(record)}`)
      const oldPath = normalizePosix(tokens[++i])
      const newPath = normalizePosix(tokens[++i])
      if (!oldPath || !newPath) throw new Error('Empty path in NUL rename record.')
      entries.push({ paths: oldPath === newPath ? [newPath] : [oldPath, newPath], displayPath: newPath, renamedFrom: oldPath, ...counts })
    } else {
      const normalized = normalizePosix(rest)
      if (!normalized) throw new Error('Empty path in NUL numstat record.')
      entries.push({ paths: [normalized], displayPath: normalized, renamedFrom: null, ...counts })
    }
  }
  return entries
}

export function parseNumstat(output) {
  if (output.includes('\0')) return parseNumstatZ(output)
  const entries = []
  for (const rawLine of output.split(/\r?\n/u)) {
    if (!rawLine.trim()) continue
    const t1 = rawLine.indexOf('\t')
    const t2 = t1 >= 0 ? rawLine.indexOf('\t', t1 + 1) : -1
    if (t1 < 0 || t2 < 0) throw new Error(`Malformed numstat line: ${JSON.stringify(rawLine)}`)
    const counts = parseCounts(rawLine.slice(0, t1).trim(), rawLine.slice(t1 + 1, t2).trim(), rawLine)
    const pathSpec = rawLine.slice(t2 + 1)
    if (!pathSpec.trim()) throw new Error(`Empty path in numstat line: ${JSON.stringify(rawLine)}`)
    entries.push({ ...expandNumstatPath(pathSpec), ...counts })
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
  if (expectedCommits.length === 0) {
    errors.push('Mechanical exception cannot be verified without an expected commit SHA (pass --head-sha or run against a git diff).')
  } else if (isNonEmptyString(raw.boundCommit)) {
    const normalized = raw.boundCommit.trim().toLowerCase()
    if (!expectedCommits.some(commit => commit.toLowerCase() === normalized)) {
      errors.push(`Mechanical exception boundCommit "${raw.boundCommit}" does not match current commit (${expectedCommits.join(' or ')}).`)
    }
  }
  return { valid: errors.length === 0, errors }
}

export function validateMigrationManifest(raw, policy, { expectedBaseCommit = null, requiredPaths = [], isFreshInDiff = true } = {}) {
  const errors = []
  if (!isFreshInDiff) {
    return { valid: false, errors: [`Contract migration manifest "${policy.contractMigrationMarker.file}" was inherited from base and not freshly updated in this PR.`], capabilityDecreased: false }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['Contract migration manifest must be a JSON object.'], capabilityDecreased: false }
  }
  const spec = policy.contractMigrationMarker
  for (const field of spec.requiredFields) {
    if (!isNonEmptyString(raw[field])) errors.push(`Contract migration manifest missing required non-empty field "${field}".`)
  }
  if (!expectedBaseCommit) {
    errors.push('Contract migration manifest cannot be verified without an expected merge-base commit SHA (pass --base-sha or run against a git diff).')
  } else if (isNonEmptyString(raw.boundBaseCommit) && raw.boundBaseCommit.trim().toLowerCase() !== expectedBaseCommit.trim().toLowerCase()) {
    errors.push(`Contract migration manifest boundBaseCommit "${raw.boundBaseCommit}" does not match PR merge-base "${expectedBaseCommit}".`)
  }
  const affectedField = spec.affectedPathsField ?? 'affectedPaths'
  const affectedRaw = raw[affectedField]
  if (!Array.isArray(affectedRaw) || affectedRaw.length === 0 || !affectedRaw.every(isNonEmptyString)) {
    errors.push(`Contract migration manifest field "${affectedField}" must be a non-empty array of file paths.`)
  } else if (requiredPaths.length > 0) {
    const declared = new Set(affectedRaw.map(normalizePosix))
    const uncovered = requiredPaths.filter(p => !declared.has(normalizePosix(p)))
    if (uncovered.length > 0) {
      errors.push(`Contract migration manifest "${affectedField}" does not cover modified protected paths: ${uncovered.join(', ')}.`)
    }
  }
  const capValue = raw[spec.capabilityDecreaseField]
  if (typeof capValue !== 'boolean') {
    errors.push(`Contract migration manifest field "${spec.capabilityDecreaseField}" must be a boolean (true or false).`)
  }
  const capabilityDecreased = capValue === true
  if (capabilityDecreased) {
    const card = raw[spec.decisionCardField]
    if (!card || typeof card !== 'object' || Array.isArray(card)) {
      errors.push(`User capability decrease requires "${spec.decisionCardField}" with all 6 non-technical decision-card fields.`)
    } else {
      for (const field of spec.decisionCardRequiredFields) {
        const value = card[field]
        if (field === 'options') {
          if (!Array.isArray(value) || value.length < 1 || value.length > 3 || !value.every(isNonEmptyString)) {
            errors.push('Maintainer decision card field "options" must be an array of 1 to 3 non-empty strings.')
          }
        } else if (!isNonEmptyString(value)) {
          errors.push(`Maintainer decision card missing valid non-empty string field "${field}".`)
        }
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
  expectedBaseCommit = null,
  migrationFreshInDiff = true,
  allowMigration = false,
}) {
  const testRegexes = policy.testPathPatterns.map(pattern => new RegExp(pattern, 'u'))
  const generatedRegexes = policy.generatedOrResourcePatterns.map(pattern => new RegExp(pattern, 'u'))
  const isTestPath = filePath => testRegexes.some(regex => regex.test(filePath))
  const isGeneratedPath = filePath => generatedRegexes.some(regex => regex.test(filePath))

  let handwrittenLines = 0
  let handwrittenAdded = 0
  let handwrittenDeleted = 0
  let testLines = 0
  let generatedOrResourceLines = 0
  const binaryFiles = []
  const unexpectedBinaryImplFiles = []
  const affectedDomains = new Set()
  const touchedProtectedPaths = new Set()
  const touchedProductImplPaths = new Set()
  let touchesCleanupExcludedPath = false
  const handwrittenFiles = []
  const exceptionMarkerFile = policy.mechanicalExceptionMarker.file
  const migrationMarkerFile = policy.contractMigrationMarker.file

  for (const entry of entries) {
    const isMarkerOnly = entry.paths.every(p => p === exceptionMarkerFile || p === migrationMarkerFile)
    if (entry.isBinary) {
      binaryFiles.push(entry.displayPath)
      const binaryImpl = entry.paths.some(p => matchesPrefix(p, policy.productImplPaths) && !isTestPath(p) && !isGeneratedPath(p))
      if (binaryImpl) unexpectedBinaryImplFiles.push(entry.displayPath)
    } else if (entry.paths.every(isTestPath)) {
      testLines += entry.total
    } else if (entry.paths.every(isGeneratedPath) || isMarkerOnly) {
      generatedOrResourceLines += entry.total
    } else {
      handwrittenLines += entry.total
      handwrittenAdded += entry.added
      handwrittenDeleted += entry.deleted
      handwrittenFiles.push({ path: entry.displayPath, added: entry.added, deleted: entry.deleted, total: entry.total })
    }

    for (const filePath of entry.paths) {
      if (
        matchesPrefix(filePath, policy.productImplPaths) ||
        matchesPrefix(filePath, policy.protectedPaths) ||
        matchesPrefix(filePath, CONTRACT_PROTECTED_PREFIXES)
      ) {
        touchesCleanupExcludedPath = true
      }
      if (filePath === migrationMarkerFile || filePath === exceptionMarkerFile) continue
      if (matchesPrefix(filePath, policy.protectedPaths)) touchedProtectedPaths.add(filePath)
      if (matchesPrefix(filePath, policy.productImplPaths) && !isTestPath(filePath) && !isGeneratedPath(filePath)) {
        touchedProductImplPaths.add(filePath)
        const domain = classifyBusinessDomain(filePath, policy)
        if (domain) affectedDomains.add(domain)
      }
    }
  }

  const reasons = []
  const warnings = []
  let highRiskWarning = false
  let cleanupDeletionDowngraded = false
  const protectedList = [...touchedProtectedPaths].sort()
  const exceptionResult = mechanicalException !== null ? validateMechanicalException(mechanicalException, policy, { expectedCommits }) : null
  const migrationResult = migrationManifest !== null
    ? validateMigrationManifest(migrationManifest, policy, { expectedBaseCommit, requiredPaths: protectedList, isFreshInDiff: migrationFreshInDiff })
    : null
  const hasValidMigration = allowMigration || Boolean(migrationResult?.valid)
  const hasValidException = Boolean(exceptionResult?.valid)
  const isPureNonProductCleanup =
    !touchesCleanupExcludedPath &&
    binaryFiles.length === 0 &&
    handwrittenDeleted > 0 &&
    handwrittenAdded <= MAX_CLEANUP_DELETION_ADDED_LINES

  if (unexpectedBinaryImplFiles.length > 0 && !hasValidException) {
    reasons.push(`Unexpected binary-classified product implementation file(s): ${unexpectedBinaryImplFiles.sort().join(', ')}. Binary files under src/ or electron/ cannot bypass handwritten line limits.`)
  }

  if (handwrittenLines > policy.maxHandwrittenLines) {
    if (hasValidException) {
      warnings.push(`Handwritten diff (${handwrittenLines} lines) exceeds ${policy.maxHandwrittenLines} lines, allowed by verified mechanical exception (${mechanicalException.type}).`)
    } else if (isPureNonProductCleanup) {
      highRiskWarning = true
      cleanupDeletionDowngraded = true
      warnings.push(`Pure non-product cleanup deletion (+${handwrittenAdded}/-${handwrittenDeleted}, ${handwrittenLines} lines) exceeds ${policy.maxHandwrittenLines} lines; marked as high-risk WARN and must complete independent review before merge.`)
    } else {
      const detail = exceptionResult && !exceptionResult.valid ? ` Invalid mechanical exception: ${exceptionResult.errors.join(' ')}` : ''
      reasons.push(`Handwritten diff has ${handwrittenLines} changed lines (limit: ${policy.maxHandwrittenLines}). Split this PR into smaller independently verifiable PRs under ${policy.maxHandwrittenLines} handwritten lines each, or supply a verified commit-bound ${exceptionMarkerFile} for pure mechanical changes.${detail}`)
    }
  } else if (handwrittenLines > policy.highRiskHandwrittenLines) {
    highRiskWarning = true
    warnings.push(`Handwritten diff has ${handwrittenLines} changed lines (high-risk threshold: ${policy.highRiskHandwrittenLines}). Trigger independent high-risk cross-model review before merge.`)
  }

  const domainList = [...affectedDomains].sort()
  if (domainList.length > policy.maxBusinessDomains) {
    if (!hasValidException) {
      reasons.push(`PR touches ${domainList.length} independent business domains (${domainList.join(', ')}), exceeding limit ${policy.maxBusinessDomains}. Split into separate PRs with at most ${policy.maxBusinessDomains} business domains each.`)
    } else {
      warnings.push(`PR touches ${domainList.length} business domains (${domainList.join(', ')}), allowed by verified mechanical exception (${mechanicalException.type}).`)
    }
  }

  if (touchedProductImplPaths.size > 0 && protectedList.length > 0 && !hasValidMigration) {
    const detail = migrationResult && !migrationResult.valid ? ` Invalid migration manifest: ${migrationResult.errors.join(' ')}` : ''
    reasons.push(`PR simultaneously modifies product implementation (${[...touchedProductImplPaths].sort().slice(0, 5).join(', ')}) and protected paths (${protectedList.slice(0, 5).join(', ')}). Split product changes from protected path changes, or add a fresh verified ${migrationMarkerFile} manifest.${detail}`)
  }

  const status = reasons.length > 0 ? 'BLOCK' : (highRiskWarning ? 'WARN' : 'PASS')

  return {
    status,
    handwrittenLines,
    handwrittenAdded,
    handwrittenDeleted,
    cleanupDeletionDowngraded,
    testLines,
    generatedOrResourceLines,
    binaryFiles: binaryFiles.sort(),
    unexpectedBinaryImplFiles: unexpectedBinaryImplFiles.sort(),
    affectedDomains: domainList,
    touchedProtectedPaths: protectedList,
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

export function gitPathExists(ref, repoPath, cwd) {
  const out = runGit(['ls-tree', '--name-only', '-z', ref, '--', repoPath], cwd)
  return out.split('\0').map(normalizePosix).includes(normalizePosix(repoPath))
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
  if (!gitRef || !gitPathExists(gitRef, repoPath, cwd)) return { present: false, value: null }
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
    const headFiles = runGit(['diff-tree', '--no-commit-id', '--name-only', '-z', '-r', resolvedHead], cwd)
      .split('\0').map(normalizePosix).filter(Boolean)
    if (headFiles.length === 1 && headFiles[0] === markerFile) commits.push(parentSha)
  } catch {
    return commits
  }
  return commits
}

export function takeFlagValue(argv, index, flag) {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for argument: ${flag}`)
  return value
}

function parseCliArgs(argv) {
  const opts = {
    base: 'origin/master', head: 'HEAD', baseExplicit: false, headExplicit: false,
    policy: DEFAULT_POLICY_PATH, numstatFile: null, numstatStdin: false,
    exceptionFile: null, migrationFile: null, headSha: null, baseSha: null,
    allowMigration: false, json: false, cwd: process.cwd(),
  }
  const valueFlags = new Map([
    ['--base', 'base'], ['--head', 'head'], ['--policy', 'policy'], ['--numstat-file', 'numstatFile'],
    ['--exception-file', 'exceptionFile'], ['--migration-file', 'migrationFile'], ['--head-sha', 'headSha'], ['--base-sha', 'baseSha'],
  ])
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (valueFlags.has(arg)) {
      opts[valueFlags.get(arg)] = takeFlagValue(argv, i, arg)
      if (arg === '--base') opts.baseExplicit = true
      if (arg === '--head') opts.headExplicit = true
      i += 1
    } else if (arg === '--cwd') {
      opts.cwd = path.resolve(takeFlagValue(argv, i, arg))
      i += 1
    } else if (arg === '--numstat-stdin') opts.numstatStdin = true
    else if (arg === '--allow-migration') opts.allowMigration = true
    else if (arg === '--json') opts.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (opts.numstatStdin && opts.numstatFile) throw new Error('Conflicting input modes: --numstat-stdin and --numstat-file cannot both be set.')
  if ((opts.numstatStdin || opts.numstatFile) && (opts.baseExplicit || opts.headExplicit)) {
    throw new Error('Conflicting input modes: --numstat-stdin/--numstat-file cannot be combined with --base/--head.')
  }
  return opts
}

function main() {
  const options = parseCliArgs(process.argv.slice(2))
  const policy = loadPolicy(options.policy)
  let entries = []
  let gitHeadRef = null
  let mergeBase = options.baseSha
  if (options.numstatStdin) {
    entries = parseNumstat(readFileSync(0, 'utf8'))
  } else if (options.numstatFile) {
    entries = parseNumstat(readFileSync(path.resolve(options.cwd, options.numstatFile), 'utf8'))
  } else {
    try {
      mergeBase = runGit(['merge-base', options.base, options.head], options.cwd).trim()
      entries = parseNumstatZ(runGit(['diff', '--numstat', '-M', '-z', mergeBase, options.head], options.cwd))
      gitHeadRef = options.head
    } catch (error) {
      const message = `Unable to compute git diff between "${options.base}" and "${options.head}": ${error instanceof Error ? error.message : String(error)}`
      if (options.json) console.log(JSON.stringify({ status: 'ERROR', error: message }, null, 2))
      else console.error(message)
      process.exit(2)
    }
  }

  const migrationMarkerFile = policy.contractMigrationMarker.file
  const migrationFreshInDiff = Boolean(options.migrationFile)
    || entries.some(entry => entry.displayPath === migrationMarkerFile)
  const exceptionLoaded = readJsonFromGitOrDisk({ gitRef: gitHeadRef, repoPath: policy.mechanicalExceptionMarker.file, explicitFile: options.exceptionFile, cwd: options.cwd })
  const migrationLoaded = readJsonFromGitOrDisk({ gitRef: gitHeadRef, repoPath: migrationMarkerFile, explicitFile: options.migrationFile, cwd: options.cwd })
  const expectedCommits = resolveExpectedExceptionCommits({ head: gitHeadRef, headSha: options.headSha, markerFile: policy.mechanicalExceptionMarker.file, cwd: options.cwd })
  const result = evaluateChangeScope({
    entries,
    policy,
    mechanicalException: exceptionLoaded.present ? (exceptionLoaded.value ?? { invalidJsonError: exceptionLoaded.error }) : null,
    expectedCommits,
    migrationManifest: migrationLoaded.present ? (migrationLoaded.value ?? { invalidJsonError: migrationLoaded.error }) : null,
    expectedBaseCommit: mergeBase,
    migrationFreshInDiff,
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
