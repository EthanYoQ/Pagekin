import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { gitPathExists, loadPolicy, runGit, takeFlagValue, validateMigrationManifest } from './check-change-scope.mjs'
import { validateContractDocument } from './run-product-contracts.mjs'

const DEFAULT_POLICY_PATH = path.resolve(import.meta.dirname, 'change-policy.json')
const CONTRACTS_PREFIX = 'contracts/product/'
const CONTRACT_TESTS_PREFIX = 'test/product-contracts/'
const SCHEMA_FILE = 'contracts/product/schema.json'
const README_FILE = 'contracts/product/README.md'
const SKIP_OR_CONDITIONAL_DIRECTIVE = /\b(?:it|test|describe|suite|ctx|t)\s*\.\s*(?:skip|todo|only|skipIf|runIf)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(|\[\s*(?:skip|todo|only|skipIf|runIf)\s*\]/gu
const ASSERTION_CALL = /\b(?:expect|assert)\s*(?:\(|\.)/u
const normalizePosix = filePath => filePath.replace(/\\/gu, '/').replace(/\/+/gu, '/').replace(/^\.\//u, '')

function stripCommentsAndStrings(source) {
  let out = ''
  let quote = null
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote || (ch === '\n' && quote !== '`')) {
        quote = null
        out += ' '
      }
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i)
      i = end < 0 ? source.length : end
      out += '\n'
    } else if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end < 0 ? source.length : end + 1
      out += ' '
    } else if (ch === '"' || ch === "'" || ch === '`') {
      const bracketKey = out.trimEnd().endsWith('[') ? extractSimpleString(source, i, ch) : null
      if (bracketKey !== null) {
        out += bracketKey.token
        i = bracketKey.end
      } else {
        quote = ch
        out += ' '
      }
    } else {
      out += ch
    }
  }
  return out
}

function extractSimpleString(source, start, quote) {
  if (quote === '`') return null
  const end = source.indexOf(quote, start + 1)
  if (end < 0) return null
  const body = source.slice(start + 1, end)
  return /^[A-Za-z]+$/u.test(body) ? { token: body, end } : null
}

export function parseNameStatusZ(output) {
  if (!output) return []
  const tokens = output.split('\0')
  if (tokens[tokens.length - 1] === '') tokens.pop()
  const changes = []
  for (let i = 0; i < tokens.length; i += 1) {
    const rawStatus = tokens[i]
    const status = rawStatus[0]
    if (!status || !/^[ACDMRTUXB]$/u.test(status)) throw new Error(`Malformed git name-status token: ${JSON.stringify(rawStatus)}`)
    if (status === 'R' || status === 'C') {
      if (i + 2 >= tokens.length) throw new Error(`Truncated rename/copy record for status: ${rawStatus}`)
      changes.push({ status, oldPath: normalizePosix(tokens[++i]), newPath: normalizePosix(tokens[++i]) })
    } else {
      if (i + 1 >= tokens.length) throw new Error(`Truncated name-status record for status: ${rawStatus}`)
      const filePath = normalizePosix(tokens[++i])
      changes.push({ status, oldPath: filePath, newPath: filePath })
    }
  }
  return changes
}

function readGitFileStrict(ref, filePath, cwd) {
  if (!gitPathExists(ref, filePath, cwd)) return null
  return runGit(['show', `${ref}:${filePath}`], cwd)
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
  const text = readGitFileStrict(head, targetFile, cwd)
  if (text === null) return { present: false, value: null }
  try {
    return { present: true, value: JSON.parse(text) }
  } catch (error) {
    return { present: true, error: `Invalid JSON in ${head}:${targetFile}: ${error instanceof Error ? error.message : String(error)}` }
  }
}

export function checkContractChanges({ base = 'origin/master', head = 'HEAD', policy = loadPolicy(), migrationFile = null, cwd = process.cwd() }) {
  const mergeBase = runGit(['merge-base', base, head], cwd).trim()
  const changes = parseNameStatusZ(runGit(['diff', '--name-status', '-M', '-z', mergeBase, head], cwd))
  const migrationRepoPath = policy.contractMigrationMarker.file
  const isOnlyMigrationFile = c => c.oldPath === migrationRepoPath && c.newPath === migrationRepoPath

  const contractChanges = changes.filter(c => (c.oldPath.startsWith(CONTRACTS_PREFIX) || c.newPath.startsWith(CONTRACTS_PREFIX)) && !isOnlyMigrationFile(c))
  const contractTestChanges = changes.filter(c => c.oldPath.startsWith(CONTRACT_TESTS_PREFIX) || c.newPath.startsWith(CONTRACT_TESTS_PREFIX))

  if (contractChanges.length === 0 && contractTestChanges.length === 0) {
    return { status: 'PASS', additiveOnly: true, migrationManifestVerified: false, violations: [], schemaErrors: [] }
  }

  const schemaErrors = []
  const weakeningViolations = []
  const modifiedProtectedFiles = new Set()
  const activeSchemaText = readGitFileStrict(head, SCHEMA_FILE, cwd) ?? readGitFileStrict(mergeBase, SCHEMA_FILE, cwd)
  const activeSchema = activeSchemaText ? JSON.parse(activeSchemaText) : null

  for (const change of contractChanges) {
    const relNew = change.newPath.startsWith(CONTRACTS_PREFIX) ? change.newPath.slice(CONTRACTS_PREFIX.length) : null
    if (relNew && relNew.includes('/')) {
      schemaErrors.push(`${change.newPath}: nested files under ${CONTRACTS_PREFIX} are not allowed. Store contracts flat as <id>.json.`)
      continue
    }
    if (change.oldPath === README_FILE && change.newPath === README_FILE) continue
    if (change.oldPath === SCHEMA_FILE || change.newPath === SCHEMA_FILE) {
      if (change.status !== 'A') {
        weakeningViolations.push(`${SCHEMA_FILE}: modifying or deleting existing contract schema requires a verified migration manifest.`)
        modifiedProtectedFiles.add(SCHEMA_FILE)
      }
      continue
    }
    if (change.status === 'D' || (change.status === 'R' && change.oldPath.startsWith(CONTRACTS_PREFIX))) {
      weakeningViolations.push(`${change.oldPath}: deleting or renaming an existing product contract requires a verified migration manifest.`)
      modifiedProtectedFiles.add(change.oldPath)
      if (change.newPath.startsWith(CONTRACTS_PREFIX) && change.newPath !== migrationRepoPath) modifiedProtectedFiles.add(change.newPath)
      continue
    }
    if (!change.newPath.endsWith('.json')) continue
    let headDoc
    try {
      headDoc = JSON.parse(readGitFileStrict(head, change.newPath, cwd) ?? '')
    } catch (error) {
      schemaErrors.push(`${change.newPath}: invalid JSON (${error instanceof Error ? error.message : String(error)}).`)
      continue
    }
    const validation = validateContractDocument(headDoc, change.newPath, activeSchema)
    if (!validation.valid) {
      schemaErrors.push(...validation.errors.map(err => `${change.newPath}: ${err}`))
      continue
    }
    if (change.status !== 'A') {
      const baseRaw = readGitFileStrict(mergeBase, change.oldPath, cwd)
      if (baseRaw === null) {
        schemaErrors.push(`${change.oldPath}: missing baseline contract document at ${mergeBase}.`)
        continue
      }
      let baseDoc
      try {
        baseDoc = JSON.parse(baseRaw)
      } catch (error) {
        schemaErrors.push(`${change.oldPath}: malformed baseline contract JSON at ${mergeBase} (${error instanceof Error ? error.message : String(error)}).`)
        continue
      }
      const diffErrors = diffContractDocuments(change.newPath, baseDoc, headDoc)
      if (diffErrors.length > 0) {
        weakeningViolations.push(...diffErrors)
        modifiedProtectedFiles.add(change.newPath)
      }
    }
  }

  for (const change of contractTestChanges) {
    if (change.status === 'A') {
      const headText = readGitFileStrict(head, change.newPath, cwd) ?? ''
      const stripped = stripCommentsAndStrings(headText)
      if (SKIP_OR_CONDITIONAL_DIRECTIVE.test(stripped)) {
        weakeningViolations.push(`${change.newPath}: new contract test must not contain skip, todo, only, skipIf, or runIf directives.`)
        modifiedProtectedFiles.add(change.newPath)
      }
      SKIP_OR_CONDITIONAL_DIRECTIVE.lastIndex = 0
      if (/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(change.newPath) && !ASSERTION_CALL.test(stripped)) {
        weakeningViolations.push(`${change.newPath}: new contract test must contain explicit expect/assert assertions.`)
        modifiedProtectedFiles.add(change.newPath)
      }
      continue
    }
    weakeningViolations.push(`${change.oldPath}: modifying, deleting, or renaming an existing protected contract test file requires a fresh verified migration manifest.`)
    modifiedProtectedFiles.add(change.oldPath)
    if (change.newPath !== change.oldPath) modifiedProtectedFiles.add(change.newPath)
  }

  if (schemaErrors.length > 0) {
    return { status: 'BLOCK', additiveOnly: false, migrationManifestVerified: false, violations: [...schemaErrors, ...weakeningViolations], schemaErrors }
  }
  if (weakeningViolations.length === 0) {
    return { status: 'PASS', additiveOnly: true, migrationManifestVerified: false, violations: [], schemaErrors: [] }
  }

  const migrationFreshInDiff = Boolean(migrationFile) || changes.some(c => c.newPath === migrationRepoPath && (c.status === 'A' || c.status === 'M'))
  const migrationLoaded = loadMigrationManifest({ head, migrationFile, policy, cwd })
  if (migrationLoaded.present && !migrationLoaded.error) {
    const check = validateMigrationManifest(migrationLoaded.value, policy, {
      expectedBaseCommit: mergeBase,
      requiredPaths: [...modifiedProtectedFiles].sort(),
      isFreshInDiff: migrationFreshInDiff,
    })
    if (check.valid) {
      return { status: 'PASS', additiveOnly: false, migrationManifestVerified: true, capabilityDecreased: check.capabilityDecreased, violations: [], schemaErrors: [] }
    }
    return { status: 'BLOCK', additiveOnly: false, migrationManifestVerified: false, violations: [...weakeningViolations, ...check.errors], schemaErrors: [] }
  }

  const extra = migrationLoaded.error
    ? [migrationLoaded.error]
    : [`Add a fresh verified ${migrationRepoPath} manifest bound to merge-base "${mergeBase}" covering [${[...modifiedProtectedFiles].sort().join(', ')}], or keep contract changes purely additive.`]
  return { status: 'BLOCK', additiveOnly: false, migrationManifestVerified: false, violations: [...weakeningViolations, ...extra], schemaErrors: [] }
}

function parseCliArgs(argv) {
  const opts = { base: 'origin/master', head: 'HEAD', policy: DEFAULT_POLICY_PATH, migrationFile: null, json: false, cwd: process.cwd() }
  const valueFlags = new Map([['--base', 'base'], ['--head', 'head'], ['--policy', 'policy'], ['--migration-file', 'migrationFile']])
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (valueFlags.has(arg)) {
      opts[valueFlags.get(arg)] = takeFlagValue(argv, i, arg)
      i += 1
    } else if (arg === '--cwd') {
      opts.cwd = path.resolve(takeFlagValue(argv, i, arg))
      i += 1
    } else if (arg === '--json') opts.json = true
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
