import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const TEST_ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)+$/u
const ALLOWED_ROOT_KEYS = new Set(['id', 'version', 'sourceIssues', 'promise', 'must', 'mustNot'])
const ALLOWED_CLAUSE_KEYS = new Set(['id', 'given', 'expect', 'testId'])
const IGNORED_CONTRACT_JSONS = new Set(['schema.json', 'migration.json'])
const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

export function validateContractDocument(contract, fileName = null) {
  const errors = []
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
    return { valid: false, errors: ['Contract document must be a JSON object.'], testIds: [] }
  }
  for (const key of Object.keys(contract)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) errors.push(`Unexpected top-level property "${key}".`)
  }
  for (const requiredKey of ALLOWED_ROOT_KEYS) {
    if (!(requiredKey in contract)) errors.push(`Missing required property "${requiredKey}".`)
  }
  if (!isNonEmptyString(contract.id) || !ID_PATTERN.test(contract.id)) {
    errors.push('Field "id" must be a non-empty kebab-case identifier.')
  } else if (fileName && path.basename(fileName, '.json') !== contract.id) {
    errors.push(`Field "id" ("${contract.id}") must match filename "${path.basename(fileName)}".`)
  }
  if (!Number.isInteger(contract.version) || contract.version < 1) errors.push('Field "version" must be an integer >= 1.')
  if (!Array.isArray(contract.sourceIssues) || contract.sourceIssues.length < 1) {
    errors.push('Field "sourceIssues" must be a non-empty array of positive integers.')
  } else {
    const seenIssues = new Set()
    for (const issue of contract.sourceIssues) {
      if (!Number.isInteger(issue) || issue < 1) errors.push(`Invalid issue number in "sourceIssues": ${String(issue)}.`)
      else if (seenIssues.has(issue)) errors.push(`Duplicate issue number in "sourceIssues": ${issue}.`)
      seenIssues.add(issue)
    }
  }
  if (!isNonEmptyString(contract.promise)) errors.push('Field "promise" must be a non-empty string.')

  const testIds = []
  const clauseIds = new Set()
  const validateClauses = (list, kind, requireGiven) => {
    if (!Array.isArray(list)) {
      errors.push(`Field "${kind}" must be an array.`)
      return
    }
    list.forEach((clause, index) => {
      const label = `${kind}[${index}]`
      if (!clause || typeof clause !== 'object' || Array.isArray(clause)) {
        errors.push(`${label} must be an object.`)
        return
      }
      for (const key of Object.keys(clause)) {
        if (!ALLOWED_CLAUSE_KEYS.has(key)) errors.push(`${label} has unexpected property "${key}".`)
      }
      if (!isNonEmptyString(clause.id) || !ID_PATTERN.test(clause.id)) {
        errors.push(`${label}.id must be a non-empty kebab-case identifier.`)
      } else if (clauseIds.has(`${kind}:${clause.id}`)) {
        errors.push(`Duplicate clause id "${clause.id}" in "${kind}".`)
      } else {
        clauseIds.add(`${kind}:${clause.id}`)
      }
      if (requireGiven && !isNonEmptyString(clause.given)) errors.push(`${label}.given must be a non-empty string.`)
      else if (!requireGiven && 'given' in clause && !isNonEmptyString(clause.given)) errors.push(`${label}.given must be a non-empty string when provided.`)
      if (!isNonEmptyString(clause.expect)) errors.push(`${label}.expect must be a non-empty string.`)
      if (!isNonEmptyString(clause.testId) || !TEST_ID_PATTERN.test(clause.testId)) errors.push(`${label}.testId must match "${TEST_ID_PATTERN.source}".`)
      else testIds.push(clause.testId)
    })
  }
  validateClauses(contract.must, 'must', true)
  validateClauses(contract.mustNot, 'mustNot', false)
  if (Array.isArray(contract.must) && Array.isArray(contract.mustNot) && contract.must.length + contract.mustNot.length === 0) {
    errors.push('Contract must define at least one clause in "must" or "mustNot".')
  }
  return { valid: errors.length === 0, errors, testIds }
}

function collectTestFiles(dirPath) {
  if (!existsSync(dirPath)) return []
  const files = []
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name)
      if (entry.isDirectory()) walk(fullPath)
      else if (/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(entry.name)) files.push(fullPath)
    }
  }
  walk(dirPath)
  return files.sort()
}

function assertionMatchesTestId(assertion, testId) {
  const fullName = typeof assertion.fullName === 'string' ? assertion.fullName.trim() : ''
  const title = typeof assertion.title === 'string' ? assertion.title.trim() : ''
  if (fullName === testId || title === testId || fullName.includes(`[${testId}]`) || title.includes(`[${testId}]`)) return true
  const tokenPattern = new RegExp(`(?:^|\\s|\\[)${escapeRegExp(testId)}(?:$|\\s|\\])`, 'u')
  return tokenPattern.test(fullName) || tokenPattern.test(title)
}

export function evaluateVitestContractReport({ registeredTestIds, report, exitStatus = 0 }) {
  const assertions = (report?.testResults ?? []).flatMap(suite =>
    (suite.assertionResults ?? []).map(a => ({
      file: suite.name ?? '', fullName: a.fullName ?? '', title: a.title ?? '', status: a.status ?? 'unknown',
    })),
  )
  const missingTestIds = []
  const duplicateExecutedTestIds = []
  const failedOrSkippedTestIds = []
  const passedTestIds = []

  for (const testId of registeredTestIds) {
    const matches = assertions.filter(assertion => assertionMatchesTestId(assertion, testId))
    if (matches.length === 0) missingTestIds.push(testId)
    else if (matches.length > 1) duplicateExecutedTestIds.push({ testId, count: matches.length })
    else if (matches[0].status !== 'passed') failedOrSkippedTestIds.push({ testId, status: matches[0].status })
    else passedTestIds.push(testId)
  }

  return {
    passed: exitStatus === 0 && report?.success === true && missingTestIds.length === 0 && duplicateExecutedTestIds.length === 0 && failedOrSkippedTestIds.length === 0,
    exitStatus,
    reportSuccess: Boolean(report?.success),
    totalRegisteredTestIds: registeredTestIds.length,
    passedTestIds,
    missingTestIds,
    duplicateExecutedTestIds,
    failedOrSkippedTestIds,
  }
}

export function runProductContracts({
  cwd = process.cwd(),
  contractsDir = 'contracts/product',
  testsDir = 'test/product-contracts',
  schemaPath = 'contracts/product/schema.json',
  reportFile = null,
}) {
  const absContractsDir = path.resolve(cwd, contractsDir)
  const absTestsDir = path.resolve(cwd, testsDir)
  const absSchemaPath = path.resolve(cwd, schemaPath)
  const errors = []

  if (!existsSync(absSchemaPath)) {
    return { status: 'FAIL', contractCount: 0, registeredTestIds: [], errors: [`Missing contract schema: ${schemaPath}`] }
  }
  try {
    JSON.parse(readFileSync(absSchemaPath, 'utf8'))
  } catch (error) {
    return { status: 'FAIL', contractCount: 0, registeredTestIds: [], errors: [`Invalid JSON in ${schemaPath}: ${error instanceof Error ? error.message : String(error)}`] }
  }

  const contractFiles = existsSync(absContractsDir)
    ? readdirSync(absContractsDir).filter(name => name.endsWith('.json') && !IGNORED_CONTRACT_JSONS.has(name)).sort()
    : []
  if (contractFiles.length === 0) {
    return { status: 'PASS', contractCount: 0, registeredTestIds: [], message: '0 contracts registered', errors: [] }
  }

  const seenContractIds = new Set()
  const seenTestIds = new Map()
  const registeredTestIds = []
  for (const fileName of contractFiles) {
    let doc
    try {
      doc = JSON.parse(readFileSync(path.join(absContractsDir, fileName), 'utf8'))
    } catch (error) {
      errors.push(`${fileName}: invalid JSON (${error instanceof Error ? error.message : String(error)})`)
      continue
    }
    const validation = validateContractDocument(doc, fileName)
    if (!validation.valid) {
      errors.push(...validation.errors.map(err => `${fileName}: ${err}`))
      continue
    }
    if (seenContractIds.has(doc.id)) errors.push(`${fileName}: duplicate contract id "${doc.id}".`)
    seenContractIds.add(doc.id)
    for (const testId of validation.testIds) {
      if (seenTestIds.has(testId)) errors.push(`${fileName}: duplicate testId "${testId}" (already registered in ${seenTestIds.get(testId)}).`)
      else {
        seenTestIds.set(testId, fileName)
        registeredTestIds.push(testId)
      }
    }
  }
  if (errors.length > 0) return { status: 'FAIL', contractCount: contractFiles.length, registeredTestIds, errors }

  let report
  let exitStatus = 0
  if (reportFile) {
    const absReport = path.resolve(cwd, reportFile)
    if (!existsSync(absReport)) return { status: 'FAIL', contractCount: contractFiles.length, registeredTestIds, errors: [`Vitest report file not found: ${reportFile}`] }
    report = JSON.parse(readFileSync(absReport, 'utf8'))
  } else {
    if (collectTestFiles(absTestsDir).length === 0) {
      return { status: 'FAIL', contractCount: contractFiles.length, registeredTestIds, errors: [`${contractFiles.length} contract(s) registered but no test files found under ${testsDir}.`] }
    }
    const repoRoot = path.resolve(import.meta.dirname, '../..')
    const vitestBin = existsSync(path.join(cwd, 'node_modules/vitest/vitest.mjs'))
      ? path.join(cwd, 'node_modules/vitest/vitest.mjs')
      : path.join(repoRoot, 'node_modules/vitest/vitest.mjs')
    const tempDir = mkdtempSync(path.join(tmpdir(), 'product-contracts-'))
    const tempReport = path.join(tempDir, 'vitest-report.json')
    try {
      const targetArg = path.relative(cwd, absTestsDir).replace(/\\/gu, '/')
      const run = spawnSync(process.execPath, [vitestBin, 'run', targetArg, '--reporter=default', '--reporter=json', `--outputFile.json=${tempReport}`], { cwd, encoding: 'utf8' })
      exitStatus = run.status ?? 1
      if (!existsSync(tempReport)) {
        return { status: 'FAIL', contractCount: contractFiles.length, registeredTestIds, errors: [`Vitest did not produce a JSON report (exit=${exitStatus}): ${(run.stderr || run.stdout || '').trim()}`] }
      }
      report = JSON.parse(readFileSync(tempReport, 'utf8'))
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }

  const execution = evaluateVitestContractReport({ registeredTestIds, report, exitStatus })
  if (!execution.passed) {
    if (execution.missingTestIds.length > 0) errors.push(`Missing contract testIds (never executed): ${execution.missingTestIds.join(', ')}`)
    if (execution.duplicateExecutedTestIds.length > 0) errors.push(`Duplicate executed contract testIds: ${execution.duplicateExecutedTestIds.map(d => `${d.testId} (${d.count}x)`).join(', ')}`)
    if (execution.failedOrSkippedTestIds.length > 0) errors.push(`Failed or skipped contract testIds: ${execution.failedOrSkippedTestIds.map(f => `${f.testId} (${f.status})`).join(', ')}`)
    if (errors.length === 0) errors.push(`Vitest contract run failed (exit=${execution.exitStatus}, success=${execution.reportSuccess}).`)
  }
  return { status: errors.length === 0 ? 'PASS' : 'FAIL', contractCount: contractFiles.length, registeredTestIds, execution, errors }
}

function parseCliArgs(argv) {
  const opts = { cwd: process.cwd(), contractsDir: 'contracts/product', testsDir: 'test/product-contracts', schemaPath: 'contracts/product/schema.json', reportFile: null, json: false }
  const valueFlags = new Map([['--contracts-dir', 'contractsDir'], ['--tests-dir', 'testsDir'], ['--schema', 'schemaPath'], ['--report-file', 'reportFile']])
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
  const result = runProductContracts(options)
  if (options.json) {
    console.log(JSON.stringify(result, null, 2))
  } else if (result.status === 'PASS') {
    const detail = result.contractCount === 0 ? '0 contracts registered' : `${result.contractCount} contract(s), ${result.registeredTestIds.length}/${result.registeredTestIds.length} testIds passed`
    console.log(`[product-contracts] PASS | ${detail}`)
  } else {
    console.error(`[product-contracts] FAIL | ${result.contractCount} contract(s)`)
    for (const error of result.errors) console.error(`  - ${error}`)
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
