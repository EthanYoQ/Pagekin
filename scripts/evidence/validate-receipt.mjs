import fs from 'node:fs'
import { scenarioRunKey } from './scenario-catalog.mjs'

export const EXTERNAL_REQUEST_STATES = Object.freeze({ CLEAR: 'CLEAR', DETECTED: 'DETECTED', UNKNOWN: 'UNKNOWN' })
export const RECEIPT_VERDICTS = Object.freeze({ PASS: 'PASS', FAIL: 'FAIL', UNVERIFIED: 'UNVERIFIED' })
const REQUIRED_IDENTITY_FIELDS = Object.freeze(['theme', 'platform', 'architecture', 'locale', 'mode', 'variant'])
const MONITOR_BOOL_FLAGS = Object.freeze(['externalRequestsMonitorActive', 'monitorLostAfterRestart', 'externalRequestsCoverageIncomplete', 'earlyCrash'])
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

function parseHostIdentity(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (!parsed.hostname || parsed.origin === 'null') return null
      return { origin: parsed.origin.toLowerCase(), hostname: parsed.hostname.toLowerCase(), port: parsed.port || (parsed.protocol === 'https:' ? '443' : '80') }
    } catch { return null }
  }
  const match = /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::(\d{1,5}))?$/iu.exec(trimmed)
  if (!match) return null
  const port = match[2] ?? null
  if (port !== null && (Number(port) < 1 || Number(port) > 65535)) return null
  return { origin: null, hostname: match[1].toLowerCase(), port }
}

function isAllowedHost(requestValue, allowedEntries) {
  const target = parseHostIdentity(requestValue)
  if (!target) return false
  return allowedEntries.some(entry => {
    const allowed = parseHostIdentity(entry)
    if (!allowed) return false
    if (allowed.origin && target.origin) return allowed.origin === target.origin
    if (allowed.origin && !target.origin) return false
    return allowed.hostname === target.hostname && (allowed.port === null || allowed.port === target.port)
  })
}

export function evaluateExternalRequests(receipt, { expectedMode = null, allowedExternalHosts = [] } = {}) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return { state: EXTERNAL_REQUEST_STATES.UNKNOWN, reasons: ['RECEIPT_INVALID'], requests: null, unauthorized: null }
  }
  const hasField = Object.hasOwn(receipt, 'externalRequests')
  const requests = hasField && Array.isArray(receipt.externalRequests) ? receipt.externalRequests : null
  const isRealModel = expectedMode === 'real-model'
  const allowedHosts = isRealModel && Array.isArray(allowedExternalHosts) ? allowedExternalHosts : []
  const unauthorized = requests ? requests.filter(entry => !isRealModel || !isAllowedHost(entry, allowedHosts)) : null

  if (unauthorized && unauthorized.length > 0) {
    return { state: EXTERNAL_REQUEST_STATES.DETECTED, reasons: ['UNAUTHORIZED_EXTERNAL_REQUEST'], requests, unauthorized }
  }
  if (receipt.externalRequestsState === EXTERNAL_REQUEST_STATES.DETECTED) {
    return { state: EXTERNAL_REQUEST_STATES.DETECTED, reasons: ['EXTERNAL_REQUESTS_DECLARED_DETECTED'], requests, unauthorized: [] }
  }
  if (receipt.externalRequestsState !== undefined && (typeof receipt.externalRequestsState !== 'string' || !Object.hasOwn(EXTERNAL_REQUEST_STATES, receipt.externalRequestsState))) {
    return { state: EXTERNAL_REQUEST_STATES.UNKNOWN, reasons: ['EXTERNAL_REQUESTS_STATE_INVALID'], requests, unauthorized: null }
  }
  for (const flag of MONITOR_BOOL_FLAGS) {
    if (receipt[flag] !== undefined && typeof receipt[flag] !== 'boolean') {
      return { state: EXTERNAL_REQUEST_STATES.UNKNOWN, reasons: [`EXTERNAL_REQUESTS_FLAG_INVALID:${flag}`], requests, unauthorized: null }
    }
  }
  if (receipt.externalRequestsMonitorActive === false || receipt.monitorLostAfterRestart === true) {
    return { state: EXTERNAL_REQUEST_STATES.UNKNOWN, reasons: ['EXTERNAL_REQUESTS_MONITOR_INACTIVE'], requests, unauthorized: null }
  }
  if (receipt.externalRequestsState === EXTERNAL_REQUEST_STATES.UNKNOWN) {
    return { state: EXTERNAL_REQUEST_STATES.UNKNOWN, reasons: ['EXTERNAL_REQUESTS_DECLARED_UNKNOWN'], requests, unauthorized: null }
  }
  if (receipt.externalRequestsCoverageIncomplete === true || receipt.earlyCrash === true) {
    return { state: EXTERNAL_REQUEST_STATES.UNKNOWN, reasons: ['EXTERNAL_REQUESTS_COVERAGE_INCOMPLETE'], requests, unauthorized: null }
  }
  if (receipt.externalRequestsMonitorActive !== true) {
    return { state: EXTERNAL_REQUEST_STATES.UNKNOWN, reasons: ['EXTERNAL_REQUESTS_MONITOR_NOT_CONFIRMED'], requests, unauthorized: null }
  }
  if (!hasField || requests === null) {
    return { state: EXTERNAL_REQUEST_STATES.UNKNOWN, reasons: ['EXTERNAL_REQUESTS_MISSING'], requests: null, unauthorized: null }
  }
  return { state: EXTERNAL_REQUEST_STATES.CLEAR, reasons: [], requests, unauthorized: [] }
}

export function validateReceiptRecord(receipt, options = {}) {
  const {
    expectedSha = null, expectedBuildId = null, requireProvenanceSha = Boolean(expectedSha),
    expectedEntriesByKey = null, allowedExternalHosts = [], sourceFile = null,
  } = options

  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return {
      verdict: RECEIPT_VERDICTS.UNVERIFIED, scenarioId: null, runKey: null, sourceFile, attemptId: null, retryOf: null,
      externalRequestsState: EXTERNAL_REQUEST_STATES.UNKNOWN, unauthorizedExternalRequests: [],
      forcedQuit: false, failReasons: [], unverifiedReasons: ['MALFORMED_RECEIPT'],
    }
  }

  const failReasons = []
  const unverifiedReasons = []
  const nonEmpty = value => typeof value === 'string' && value.length > 0
  const scenarioId = nonEmpty(receipt.scenario) ? receipt.scenario : nonEmpty(receipt.scenarioId) ? receipt.scenarioId : null
  if (!scenarioId) unverifiedReasons.push('MISSING_SCENARIO_ID')

  for (const field of REQUIRED_IDENTITY_FIELDS) {
    if (!nonEmpty(receipt[field])) unverifiedReasons.push(`MISSING_IDENTITY_FIELD:${field}`)
  }
  const hasFullIdentity = Boolean(scenarioId) && REQUIRED_IDENTITY_FIELDS.every(field => nonEmpty(receipt[field]))
  const runKey = hasFullIdentity ? scenarioRunKey({
    scenarioId, platform: receipt.platform, architecture: receipt.architecture,
    locale: receipt.locale, theme: receipt.theme, mode: receipt.mode, variant: receipt.variant,
  }) : null

  const hasRc = typeof receipt.rc === 'number' && Number.isInteger(receipt.rc)
  const hasExitCode = typeof receipt.exitCode === 'number' && Number.isInteger(receipt.exitCode)
  if (!hasRc && !hasExitCode) unverifiedReasons.push('MISSING_EXIT_STATUS')
  if (receipt.rc !== undefined && receipt.rc !== null && receipt.rc !== 0) failReasons.push(`NON_ZERO_RC:${receipt.rc}`)
  if (receipt.exitCode !== undefined && receipt.exitCode !== null && receipt.exitCode !== 0) failReasons.push(`NON_ZERO_EXIT_CODE:${receipt.exitCode}`)
  if (typeof receipt.error === 'string' ? receipt.error.trim().length > 0 : Boolean(receipt.error)) failReasons.push('RECEIPT_ERROR')
  if (Array.isArray(receipt.errors) && receipt.errors.length > 0) failReasons.push('RECEIPT_ERRORS')

  const forcedQuit = receipt.quit?.forced === true
  if (forcedQuit) failReasons.push('FORCED_QUIT')
  else if (!receipt.quit || typeof receipt.quit !== 'object' || typeof receipt.quit.forced !== 'boolean') unverifiedReasons.push('MISSING_QUIT_STATUS')

  if (Array.isArray(receipt.notRun) ? receipt.notRun.length > 0 : Boolean(receipt.notRun)) failReasons.push('SCENARIO_NOT_RUN')
  if (!Array.isArray(receipt.residualProcesses)) unverifiedReasons.push('MISSING_RESIDUAL_PROCESSES_CHECK')
  else if (receipt.residualProcesses.length > 0) failReasons.push('RESIDUAL_PROCESSES')
  if (!Array.isArray(receipt.externalWrites)) unverifiedReasons.push('MISSING_EXTERNAL_WRITES_CHECK')
  else if (receipt.externalWrites.length > 0) failReasons.push('EXTERNAL_WRITES')

  const ks = receipt.keyScan
  if (ks && (ks.hits?.length > 0 || ks.unreadable?.length > 0 || ks.removeFailures?.length > 0 || Boolean(ks.error))) failReasons.push('KEY_SCAN_FAILED')
  if (receipt.secretRedacted === true) failReasons.push('SECRET_REDACTED')
  if (receipt.buildMismatch === true || receipt.code === 'BUILD_MISMATCH') failReasons.push('BUILD_MISMATCH')

  const provenance = receipt.provenance && typeof receipt.provenance === 'object' ? receipt.provenance : null
  if (expectedSha) {
    if (nonEmpty(provenance?.headSha)) {
      if (provenance.headSha !== expectedSha) failReasons.push(`CROSS_SHA_MISMATCH:${provenance.headSha}!=${expectedSha}`)
    } else if (requireProvenanceSha) unverifiedReasons.push('MISSING_PROVENANCE_SHA')
  }
  if (expectedBuildId) {
    if (nonEmpty(provenance?.buildId)) {
      if (provenance.buildId !== expectedBuildId) failReasons.push(`BUILD_ID_MISMATCH:${provenance.buildId}!=${expectedBuildId}`)
    } else unverifiedReasons.push('MISSING_BUILD_ID')
  }

  const authoritativeMode = runKey && expectedEntriesByKey?.get(runKey)?.mode ? expectedEntriesByKey.get(runKey).mode : null
  const external = evaluateExternalRequests(receipt, { expectedMode: authoritativeMode, allowedExternalHosts })
  if (external.state === EXTERNAL_REQUEST_STATES.DETECTED) failReasons.push(...external.reasons)
  else if (external.state === EXTERNAL_REQUEST_STATES.UNKNOWN) unverifiedReasons.push(...external.reasons)

  const sortedFail = [...new Set(failReasons)].sort(cmp)
  const sortedUnverified = [...new Set(unverifiedReasons)].sort(cmp)
  const verdict = sortedFail.length > 0 ? RECEIPT_VERDICTS.FAIL : sortedUnverified.length > 0 ? RECEIPT_VERDICTS.UNVERIFIED : RECEIPT_VERDICTS.PASS
  return {
    verdict, scenarioId, runKey, sourceFile,
    attemptId: nonEmpty(receipt.attemptId) ? receipt.attemptId : null,
    retryOf: nonEmpty(receipt.retryOf) ? receipt.retryOf : null,
    externalRequestsState: external.state, unauthorizedExternalRequests: external.unauthorized ?? [],
    forcedQuit, failReasons: sortedFail, unverifiedReasons: sortedUnverified,
  }
}

export function parseReceiptFile(filePath) {
  let text
  try { text = fs.readFileSync(filePath, 'utf8') } catch (error) {
    return { ok: false, verdict: RECEIPT_VERDICTS.UNVERIFIED, reason: 'RECEIPT_UNREADABLE', error: error.code ?? 'READ_ERROR', records: [] }
  }
  if (text.trim().length === 0) return { ok: false, verdict: RECEIPT_VERDICTS.UNVERIFIED, reason: 'TRUNCATED_OR_MALFORMED_RECEIPT', error: 'EMPTY', records: [] }
  let parsed
  try { parsed = JSON.parse(text) } catch {
    return { ok: false, verdict: RECEIPT_VERDICTS.UNVERIFIED, reason: 'TRUNCATED_OR_MALFORMED_RECEIPT', error: 'SYNTAX_ERROR', records: [] }
  }
  const records = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? [parsed] : null)
  if (!records || records.length === 0) return { ok: false, verdict: RECEIPT_VERDICTS.UNVERIFIED, reason: 'EMPTY_OR_MALFORMED_RECEIPT', error: 'EMPTY_RECORDS', records: [] }
  return { ok: true, verdict: null, reason: null, error: null, records }
}
