import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { takeFlagValue } from './check-change-scope.mjs'

const DEFAULT_SCHEMA_PATH = path.resolve(import.meta.dirname, '../../contracts/product/schema.json')
const CONTRACTS_VITEST_CONFIG = path.resolve(import.meta.dirname, 'vitest.contracts.config.mjs')
const TEST_ID_EXACT = /^[a-z0-9]+(?:[.-][a-z0-9]+)+$/u
const BRACKET_TEST_ID = /\[([a-z0-9]+(?:[.-][a-z0-9]+)+)\]/gu
const IGNORED_CONTRACT_JSONS = new Set(['schema.json', 'migration.json'])
const SKIP_DIRECTIVE_NAMES = new Set(['skip', 'todo', 'only', 'skipIf', 'runIf'])
const TEST_OWNER_NAMES = new Set(['it', 'test', 'describe', 'suite', 'ctx', 't'])
const REGEX_PRECEDER = /(?:^|[([=,;:!&|?{}\n]|\b(?:return|case|throw|in|of|typeof|void|delete|new))$/u

function tryLoadTypeScript(cwd) {
  if (process.env.QUALITY_DISABLE_TS_SCAN === '1') return null
  for (const root of [cwd, path.resolve(import.meta.dirname, '../..')]) {
    const pkgJson = path.join(root, 'package.json')
    if (!existsSync(pkgJson)) continue
    try { return createRequire(pkgJson)('typescript') } catch { continue }
  }
  return null
}

function scanWithTypeScript(ts, source, fileName) {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true)
  const bareExpectLines = []
  const skipDirectiveLines = []
  const assertNamespaces = new Set(['assert', 'nodeAssert', 'strictAssert'])
  const assertNamedImports = new Set()
  let hasAssertionCall = false
  const lineOf = node => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  const memberName = node => ts.isPropertyAccessExpression(node)
    ? node.name.text
    : (ts.isElementAccessExpression(node) && node.argumentExpression && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : null)
  const rootIdent = node => {
    let cur = node
    while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) cur = cur.expression
    return ts.isIdentifier(cur) ? cur.text : null
  }
  const visit = node => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /^(?:node:)?assert(?:\/strict)?$/u.test(node.moduleSpecifier.text) && node.importClause) {
      if (node.importClause.name) assertNamespaces.add(node.importClause.name.text)
      const nb = node.importClause.namedBindings
      if (nb && ts.isNamespaceImport(nb)) assertNamespaces.add(nb.name.text)
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          const imported = (el.propertyName ?? el.name).text
          if (imported === 'strict' || imported === 'default') assertNamespaces.add(el.name.text)
          else assertNamedImports.add(el.name.text)
        }
      }
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = memberName(node)
      if (name && SKIP_DIRECTIVE_NAMES.has(name) && TEST_OWNER_NAMES.has(rootIdent(node.expression))) skipDirectiveLines.push(lineOf(node))
    }
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === 'expect') {
        let cur = node
        let chained = false
        while (cur.parent && (ts.isPropertyAccessExpression(cur.parent) || ts.isElementAccessExpression(cur.parent)) && cur.parent.expression === cur) {
          chained = true
          cur = cur.parent
        }
        if (chained && cur.parent && ts.isCallExpression(cur.parent) && cur.parent.expression === cur) hasAssertionCall = true
        else bareExpectLines.push(lineOf(node))
      } else if ((ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression)) && assertNamespaces.has(rootIdent(node.expression))) {
        hasAssertionCall = true
      } else if (ts.isIdentifier(node.expression) && assertNamedImports.has(node.expression.text)) {
        hasAssertionCall = true
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { bareExpectLines, skipDirectiveLines, hasAssertionCall }
}

function parseAssertImportsFallback(source) {
  const namespaces = new Set(['assert', 'nodeAssert', 'strictAssert'])
  const named = new Set()
  const clean = source.replace(/\/\*[\s\S]*?\*\//gu, ' ').replace(/\/\/[^\r\n]*/gu, '')
  for (const match of clean.matchAll(/\bimport\s+([^;'"]+?)from\s*['"](?:node:)?assert(?:\/strict)?['"]/gu)) {
    let clause = match[1].trim()
    const braced = /\{([^}]*)\}/u.exec(clause)
    if (braced) {
      for (const part of braced[1].split(',')) {
        const m = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/u.exec(part)
        if (!m) continue
        if (m[1] === 'strict' || m[1] === 'default') namespaces.add(m[2] ?? m[1])
        else named.add(m[2] ?? m[1])
      }
      clause = clause.replace(braced[0], '')
    }
    const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/u.exec(clause)
    if (ns) namespaces.add(ns[1])
    const def = /^\s*([A-Za-z_$][\w$]*)/u.exec(clause.replace(/,.*$/u, ''))
    if (def && def[1] !== 'type') namespaces.add(def[1])
  }
  return { namespaces: [...namespaces], named: [...named] }
}

function extractSimpleString(source, start, quote) {
  if (quote === '`') return null
  const end = source.indexOf(quote, start + 1)
  if (end < 0) return null
  const body = source.slice(start + 1, end)
  return /^[A-Za-z]+$/u.test(body) ? { token: body, end } : null
}

export function stripCommentsAndStrings(source) {
  let out = ''
  let quote = null
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote || (ch === '\n' && quote !== '`')) { quote = null; out += ' ' }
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
    } else if (ch === '/' && REGEX_PRECEDER.test(out.trimEnd())) {
      let inClass = false
      for (i += 1; i < source.length; i += 1) {
        if (source[i] === '\\') i += 1
        else if (source[i] === '[') inClass = true
        else if (source[i] === ']') inClass = false
        else if ((source[i] === '/' && !inClass) || source[i] === '\n') break
      }
      out += ' '
    } else if (ch === '"' || ch === "'" || ch === '`') {
      const bracketKey = out.trimEnd().endsWith('[') ? extractSimpleString(source, i, ch) : null
      if (bracketKey !== null) { out += bracketKey.token; i = bracketKey.end }
      else { quote = ch; out += ' ' }
    } else out += ch
  }
  return out
}

export function findBareExpectCalls(strippedSource) {
  const hits = []
  for (const match of strippedSource.matchAll(/(?<![.\w$])expect\s*\(/gu)) {
    let depth = 1
    let pos = match.index + match[0].length
    while (pos < strippedSource.length && depth > 0) {
      if (strippedSource[pos] === '(') depth += 1
      else if (strippedSource[pos] === ')') depth -= 1
      pos += 1
    }
    if (!/^(?:\s*(?:\.\s*[A-Za-z_$][\w$]*|\[\s*[A-Za-z_$][\w$]*\s*\]))+\s*\(/u.test(strippedSource.slice(pos))) {
      hits.push(strippedSource.slice(0, match.index).split('\n').length)
    }
  }
  return hits
}

export function scanContractTestSource(source, fileName = 'contract.test.ts', cwd = process.cwd(), { allowTypeScript = true } = {}) {
  const ts = allowTypeScript ? tryLoadTypeScript(cwd) : null
  if (ts) return scanWithTypeScript(ts, source, fileName)
  const stripped = stripCommentsAndStrings(source)
  const bareExpectLines = findBareExpectCalls(stripped)
  const skipPattern = /\b(?:it|test|describe|suite|ctx|t)\s*(?:\.\s*(?:skip|todo|only|skipIf|runIf)\b|\[\s*(?:skip|todo|only|skipIf|runIf)\s*\])/gu
  const skipDirectiveLines = [...stripped.matchAll(skipPattern)].map(m => stripped.slice(0, m.index).split('\n').length)
  const expectCalls = [...stripped.matchAll(/(?<![.\w$])expect\s*\(/gu)].length
  const { namespaces, named } = parseAssertImportsFallback(source)
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const nsRe = new RegExp(`(?<![.\\w$])(?:${namespaces.map(escape).join('|')})(?:\\s*(?:\\.\\s*[A-Za-z_$][\\w$]*|\\[\\s*[A-Za-z_$][\\w$]*\\s*\\]))+\\s*\\(`, 'u')
  const namedRe = named.length > 0 ? new RegExp(`(?<![.\\w$])(?:${named.map(escape).join('|')})\\s*\\(`, 'u') : null
  const hasAssert = nsRe.test(stripped) || Boolean(namedRe?.test(stripped))
  return { bareExpectLines, skipDirectiveLines, hasAssertionCall: hasAssert || expectCalls > bareExpectLines.length }
}

const loadDefaultSchema = () => JSON.parse(readFileSync(DEFAULT_SCHEMA_PATH, 'utf8'))

function validateAgainstSchema(value, schema, label, errors) {
  if (!schema || typeof schema !== 'object') return
  if (schema.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) return void errors.push(`${label} must be an object.`)
  if (schema.type === 'array' && !Array.isArray(value)) return void errors.push(`${label} must be an array.`)
  if (schema.type === 'string' && typeof value !== 'string') return void errors.push(`${label} must be a string.`)
  if (schema.type === 'integer' && !Number.isInteger(value)) return void errors.push(`${label} must be an integer.`)
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties ?? {}
    if (schema.additionalProperties === false) for (const k of Object.keys(value)) if (!(k in props)) errors.push(`${label} has unexpected property "${k}".`)
    for (const req of schema.required ?? []) if (!(req in value)) errors.push(`${label} missing required property "${req}".`)
    for (const [key, propSchema] of Object.entries(props)) if (key in value) validateAgainstSchema(value[key], propSchema, `${label}.${key}`, errors)
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${label} must contain at least ${schema.minItems} item(s).`)
    if (schema.uniqueItems) {
      const seen = new Set()
      for (const item of value) {
        const key = JSON.stringify(item)
        if (seen.has(key)) errors.push(`${label} contains duplicate item ${key}.`)
        seen.add(key)
      }
    }
    if (schema.items) value.forEach((item, index) => validateAgainstSchema(item, schema.items, `${label}[${index}]`, errors))
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.trim().length < schema.minLength) errors.push(`${label} must be a non-empty string (minLength ${schema.minLength}).`)
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${label} must match pattern "${schema.pattern}".`)
  }
  if (typeof value === 'number' && typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${label} must be >= ${schema.minimum}.`)
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const anyPassed = schema.anyOf.some(branch => { const branchErrors = []; validateAgainstSchema(value, branch, label, branchErrors); return branchErrors.length === 0 })
    if (!anyPassed) errors.push(`${label} must satisfy at least one schema branch (e.g. non-empty "must" or "mustNot").`)
  }
}

export function validateContractDocument(contract, fileName = null, schema = null) {
  const activeSchema = schema ?? loadDefaultSchema()
  const errors = []
  validateAgainstSchema(contract, activeSchema, 'contract', errors)
  const testIds = []
  if (contract && typeof contract === 'object' && !Array.isArray(contract)) {
    if (fileName && typeof contract.id === 'string' && path.basename(fileName, '.json') !== contract.id) {
      errors.push(`Field "id" ("${contract.id}") must match filename "${path.basename(fileName)}".`)
    }
    const clauseIds = new Set()
    for (const kind of ['must', 'mustNot']) {
      for (const clause of Array.isArray(contract[kind]) ? contract[kind] : []) {
        if (!clause || typeof clause !== 'object') continue
        if (typeof clause.id === 'string') {
          const scoped = `${kind}:${clause.id}`
          if (clauseIds.has(scoped)) errors.push(`Duplicate clause id "${clause.id}" in "${kind}".`)
          clauseIds.add(scoped)
        }
        if (typeof clause.testId === 'string' && TEST_ID_EXACT.test(clause.testId)) testIds.push(clause.testId)
      }
    }
  }
  return { valid: errors.length === 0, errors, testIds }
}

function discoverContractsFlat(absContractsDir) {
  const contractFiles = []
  const nestedViolations = []
  if (!existsSync(absContractsDir)) return { contractFiles, nestedViolations }
  for (const entry of readdirSync(absContractsDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      nestedViolations.push(`Nested directory "${entry.name}" is not allowed under contracts/product/. Store contracts flat as <id>.json.`)
    } else if (entry.name.endsWith('.json') && !IGNORED_CONTRACT_JSONS.has(entry.name)) {
      contractFiles.push(entry.name)
    }
  }
  return { contractFiles: contractFiles.sort(), nestedViolations: nestedViolations.sort() }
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

export function extractLeafTitleTestIds(title) {
  const trimmed = typeof title === 'string' ? title.trim() : ''
  if (!trimmed) return []
  if (TEST_ID_EXACT.test(trimmed)) return [trimmed]
  return [...trimmed.matchAll(BRACKET_TEST_ID)].map(match => match[1])
}

function isFileInsideDir(filePath, absDir, cwd) {
  if (!filePath) return false
  const resolvedFile = path.resolve(cwd, filePath)
  const rel = path.relative(absDir, resolvedFile)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

export function evaluateVitestContractReport({ registeredTestIds, report, exitStatus = 0, absTestsDir = null, cwd = process.cwd() }) {
  const registeredSet = new Set(registeredTestIds)
  const matchesById = new Map(registeredTestIds.map(id => [id, []]))
  const multiIdAssertions = []
  const outOfBoundsAssertions = []
  const unboundAssertions = []
  const unknownTestIds = []

  for (const suite of report?.testResults ?? []) {
    const suiteFile = suite.name ?? ''
    const inside = absTestsDir === null ? true : isFileInsideDir(suiteFile, absTestsDir, cwd)
    for (const assertion of suite.assertionResults ?? []) {
      const extractedIds = [...new Set(extractLeafTitleTestIds(assertion.title ?? ''))]
      if (!inside) {
        if (extractedIds.some(id => registeredSet.has(id))) {
          outOfBoundsAssertions.push({ file: suiteFile, title: assertion.title ?? '', testIds: extractedIds })
        }
        continue
      }
      if (extractedIds.length === 0) {
        unboundAssertions.push({ file: suiteFile, title: assertion.title ?? '' })
        continue
      }
      if (extractedIds.length > 1) {
        multiIdAssertions.push({ file: suiteFile, title: assertion.title ?? '', testIds: extractedIds })
        continue
      }
      const [singleId] = extractedIds
      if (!registeredSet.has(singleId)) {
        unknownTestIds.push({ file: suiteFile, title: assertion.title ?? '', testId: singleId })
        continue
      }
      const priorFailures = Array.isArray(assertion.failureMessages) ? assertion.failureMessages.length : 0
      const retryCount = Array.isArray(assertion.retryReasons) ? assertion.retryReasons.length : 0
      const attempts = Math.max(
        typeof assertion.invocations === 'number' ? assertion.invocations : 1,
        assertion.status === 'passed' && priorFailures > 0 ? priorFailures + 1 : 1,
        retryCount + 1,
      )
      matchesById.get(singleId).push({ file: suiteFile, title: assertion.title ?? '', status: assertion.status ?? 'unknown', attempts })
    }
  }

  const missingTestIds = []
  const duplicateExecutedTestIds = []
  const failedOrSkippedTestIds = []
  const passedTestIds = []

  for (const testId of registeredTestIds) {
    const matches = matchesById.get(testId) ?? []
    const totalAttempts = matches.reduce((sum, entry) => sum + entry.attempts, 0)
    if (matches.length === 0) missingTestIds.push(testId)
    else if (matches.length > 1 || totalAttempts > 1) duplicateExecutedTestIds.push({ testId, count: totalAttempts })
    else if (matches[0].status !== 'passed') failedOrSkippedTestIds.push({ testId, status: matches[0].status })
    else passedTestIds.push(testId)
  }

  return {
    passed: exitStatus === 0
      && report?.success === true
      && multiIdAssertions.length === 0
      && outOfBoundsAssertions.length === 0
      && unboundAssertions.length === 0
      && unknownTestIds.length === 0
      && missingTestIds.length === 0
      && duplicateExecutedTestIds.length === 0
      && failedOrSkippedTestIds.length === 0,
    exitStatus,
    reportSuccess: Boolean(report?.success),
    totalRegisteredTestIds: registeredTestIds.length,
    passedTestIds,
    missingTestIds,
    duplicateExecutedTestIds,
    failedOrSkippedTestIds,
    multiIdAssertions,
    outOfBoundsAssertions,
    unboundAssertions,
    unknownTestIds,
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
  let schema
  try {
    schema = JSON.parse(readFileSync(absSchemaPath, 'utf8'))
  } catch (error) {
    return { status: 'FAIL', contractCount: 0, registeredTestIds: [], errors: [`Invalid JSON in ${schemaPath}: ${error instanceof Error ? error.message : String(error)}`] }
  }

  const { contractFiles, nestedViolations } = discoverContractsFlat(absContractsDir)
  if (nestedViolations.length > 0) {
    return { status: 'FAIL', contractCount: contractFiles.length, registeredTestIds: [], errors: nestedViolations }
  }
  if (contractFiles.length === 0) {
    const strayTests = collectTestFiles(absTestsDir).map(f => path.relative(cwd, f).replace(/\\/gu, '/'))
    if (strayTests.length > 0) {
      return {
        status: 'FAIL',
        contractCount: 0,
        registeredTestIds: [],
        errors: [`0 contracts registered, but found unbound contract test file(s) under ${testsDir}: ${strayTests.join(', ')}.`],
      }
    }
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
    const validation = validateContractDocument(doc, fileName, schema)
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
    const testFiles = collectTestFiles(absTestsDir)
    if (testFiles.length === 0) {
      return { status: 'FAIL', contractCount: contractFiles.length, registeredTestIds, errors: [`${contractFiles.length} contract(s) registered but no test files found under ${testsDir}.`] }
    }
    for (const file of testFiles) {
      const scan = scanContractTestSource(readFileSync(file, 'utf8'), file, cwd)
      if (scan.bareExpectLines.length > 0) {
        const rel = path.relative(cwd, file).replace(/\\/gu, '/')
        errors.push(`${rel}: bare expect(...) without a matcher at line(s) ${scan.bareExpectLines.join(', ')}.`)
      }
    }
    if (errors.length > 0) {
      return { status: 'FAIL', contractCount: contractFiles.length, registeredTestIds, errors }
    }
    const repoRoot = path.resolve(import.meta.dirname, '../..')
    const vitestBin = existsSync(path.join(cwd, 'node_modules/vitest/vitest.mjs'))
      ? path.join(cwd, 'node_modules/vitest/vitest.mjs')
      : path.join(repoRoot, 'node_modules/vitest/vitest.mjs')
    const tempDir = mkdtempSync(path.join(tmpdir(), 'product-contracts-'))
    const tempReport = path.join(tempDir, 'vitest-report.json')
    try {
      const relFiles = testFiles.map(file => path.relative(cwd, file).replace(/\\/gu, '/'))
      const run = spawnSync(
        process.execPath,
        [vitestBin, 'run', ...relFiles, '--config', CONTRACTS_VITEST_CONFIG, '--root', cwd, '--reporter=default', '--reporter=json', `--outputFile.json=${tempReport}`],
        { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300_000 },
      )
      exitStatus = run.status ?? 1
      if (run.error) {
        return { status: 'FAIL', contractCount: contractFiles.length, registeredTestIds, errors: [`Vitest execution error: ${run.error.message}`] }
      }
      if (!existsSync(tempReport)) {
        return { status: 'FAIL', contractCount: contractFiles.length, registeredTestIds, errors: [`Vitest did not produce a JSON report (exit=${exitStatus}): ${(run.stderr || run.stdout || '').trim()}`] }
      }
      report = JSON.parse(readFileSync(tempReport, 'utf8'))
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }

  const execution = evaluateVitestContractReport({ registeredTestIds, report, exitStatus, absTestsDir, cwd })
  if (!execution.passed) {
    if (execution.outOfBoundsAssertions.length > 0) errors.push(`Contract testIds matched outside ${testsDir}: ${execution.outOfBoundsAssertions.map(o => `${o.file} (${o.testIds.join(', ')})`).join('; ')}`)
    if (execution.multiIdAssertions.length > 0) errors.push(`Single test case cannot claim multiple testIds: ${execution.multiIdAssertions.map(m => `${m.title} (${m.testIds.join(', ')})`).join('; ')}`)
    if (execution.unboundAssertions.length > 0) errors.push(`Unbound test cases inside ${testsDir} must declare a registered testId: ${execution.unboundAssertions.map(u => u.title).join(', ')}`)
    if (execution.unknownTestIds.length > 0) errors.push(`Unknown unregistered testIds inside ${testsDir}: ${execution.unknownTestIds.map(u => u.testId).join(', ')}`)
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
