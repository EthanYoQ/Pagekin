import fs from 'node:fs'
import { DEFAULT_CATALOG_DEFAULTS, scenarioRunKey } from './scenario-catalog.mjs'

export const EXTERNAL_REQUEST_STATES = Object.freeze({ CLEAR: 'CLEAR', DETECTED: 'DETECTED', UNKNOWN: 'UNKNOWN' })
export const RECEIPT_VERDICTS = Object.freeze({ PASS: 'PASS', FAIL: 'FAIL', UNVERIFIED: 'UNVERIFIED' })

function parseHostIdentity(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null
  const trimmed = raw.trim()
  try {
    const parsed = new URL(trimmed)
    return { origin: parsed.origin.toLowerCase(), host: parsed.host.toLowerCase(), hostname: parsed.hostname.toLowerCase() }
  } catch {
    const lowered = trimmed.toLowerCase()
    if (!/^[a-z0-9.-]+(?::\d+)?$/u.test(lowered)) return null
    return { origin: null, host: lowered, hostname: lowered.split(':')[0] }
  }
}

function isAllowedHost(requestValue, allowedEntries) {
  const target = parseHostIdentity(requestValue)
  if (!target) return false
  return allowedEntries.some(entry => {
    const allowed = parseHostIdentity(entry)
    if (!allowed) return false
    if (allowed.origin && target.origin) return allowed.origin === target.origin
    return !allowed.origin && (allowed.host === target.host || allowed.hostname === target.hostname)
  })
}

export function evaluateExternalRequests(receipt) {
  if (!receipt || typeof receipt !== 'object') {
    return { state: EXTERNAL_REQUEST_STATES.UNKNOWN, reasons: ['RECEIPT_INVALID'], requests: null, unauthorized: null }
  }
  const hasField = Object.hasOwn(receipt, 'externalRequests')
  const requests = hasField && Array.isArray(receipt.externalRequests) ? receipt.externalRequests : null
  const isRealModel = receipt.mode === 'real-model' || Boolean(receipt.realModels)
  const allowedHosts = isRealModel && Array.isArray(receipt.externalRequestsAllowedHosts) ? receipt.externalRequestsAllowedHosts : []
  const unauthorized = requests ? requests.filter(entry => !isRealModel || !isAllowedHost(entry, allowedHosts)) : null

  if (unauthorized && unauthorized.length > 0) {
    return { state: EXTERNAL_REQUEST_STATES.DETECTED, reasons: ['UNAUTHORIZED_EXTERNAL_REQUEST'], requests, unauthorized }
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
  if (!hasField || requests === null) {
    return { state: EXTERNAL_REQUEST_STATES.UNKNOWN, reasons: ['EXTERNAL_REQUESTS_MISSING'], requests: null, unauthorized: null }
  }
  return { state: EXTERNAL_REQUEST_STATES.CLEAR, reasons: [], requests, unauthorized: [] }
}

export function validateReceiptRecord(receipt, options = {}) {
  const {
    expectedSha = null,
    expectedBuildId = null,
    requireProvenanceSha = Boolean(expectedSha),
    defaults = DEFAULT_CATALOG_DEFAULTS,
    modeLookup = null,
    sourceFile = null,
  } = options

  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return {
      verdict: RECEIPT_VERDICTS.UNVERIFIED, scenarioId: null, runKey: null, sourceFile,
      externalRequestsState: EXTERNAL_REQUEST_STATES.UNKNOWN, unauthorizedExternalRequests: [],
      forcedQuit: false, failReasons: [], unverifiedReasons: ['MALFORMED_RECEIPT'],
    }
  }

  const failReasons = []
  const unverifiedReasons = []
  const str = (value, fallback) => (typeof value === 'string' && value.length > 0 ? value : fallback)
  const scenarioId = str(receipt.scenario, str(receipt.scenarioId, null))
  if (!scenarioId) unverifiedReasons.push('MISSING_SCENARIO_ID')

  const theme = str(receipt.theme, defaults.theme)
  const platform = str(receipt.platform, defaults.platform)
  const architecture = str(receipt.architecture, defaults.architecture)
  const locale = str(receipt.locale, defaults.locale)
  const variant = str(receipt.variant, defaults.variant)
  const mode = str(receipt.mode, (scenarioId && modeLookup?.get(`${scenarioId}|${theme}`)) ?? 'static')

  if (receipt.rc !== undefined && receipt.rc !== null && receipt.rc !== 0) failReasons.push(`NON_ZERO_RC:${receipt.rc}`)
  if (receipt.exitCode !== undefined && receipt.exitCode !== null && receipt.exitCode !== 0) failReasons.push(`NON_ZERO_EXIT_CODE:${receipt.exitCode}`)
  if (typeof receipt.error === 'string' ? receipt.error.trim().length > 0 : Boolean(receipt.error)) failReasons.push('RECEIPT_ERROR')
  if (Array.isArray(receipt.errors) && receipt.errors.length > 0) failReasons.push('RECEIPT_ERRORS')

  const forcedQuit = receipt.quit?.forced === true
  if (forcedQuit) failReasons.push('FORCED_QUIT')
  if (Array.isArray(receipt.notRun) ? receipt.notRun.length > 0 : Boolean(receipt.notRun)) failReasons.push('SCENARIO_NOT_RUN')
  if (Array.isArray(receipt.residualProcesses) && receipt.residualProcesses.length > 0) failReasons.push('RESIDUAL_PROCESSES')
  if (Array.isArray(receipt.externalWrites) && receipt.externalWrites.length > 0) failReasons.push('EXTERNAL_WRITES')

  const ks = receipt.keyScan
  if (ks && (ks.hits?.length > 0 || ks.unreadable?.length > 0 || ks.removeFailures?.length > 0 || Boolean(ks.error))) {
    failReasons.push('KEY_SCAN_FAILED')
  }
  if (receipt.secretRedacted === true) failReasons.push('SECRET_REDACTED')
  if (receipt.buildMismatch === true || receipt.code === 'BUILD_MISMATCH') failReasons.push('BUILD_MISMATCH')

  const provenance = receipt.provenance && typeof receipt.provenance === 'object' ? receipt.provenance : null
  if (expectedSha) {
    if (typeof provenance?.headSha === 'string' && provenance.headSha.length > 0) {
      if (provenance.headSha !== expectedSha) failReasons.push(`CROSS_SHA_MISMATCH:${provenance.headSha}!=${expectedSha}`)
    } else if (requireProvenanceSha) unverifiedReasons.push('MISSING_PROVENANCE_SHA')
  }
  if (expectedBuildId) {
    if (typeof provenance?.buildId === 'string' && provenance.buildId.length > 0) {
      if (provenance.buildId !== expectedBuildId) failReasons.push(`BUILD_ID_MISMATCH:${provenance.buildId}!=${expectedBuildId}`)
    } else unverifiedReasons.push('MISSING_BUILD_ID')
  }

  const external = evaluateExternalRequests(receipt)
  if (external.state === EXTERNAL_REQUEST_STATES.DETECTED) failReasons.push(...external.reasons)
  else if (external.state === EXTERNAL_REQUEST_STATES.UNKNOWN) unverifiedReasons.push(...external.reasons)

  const sortedFail = [...new Set(failReasons)].sort()
  const sortedUnverified = [...new Set(unverifiedReasons)].sort()
  const verdict = sortedFail.length > 0
    ? RECEIPT_VERDICTS.FAIL
    : sortedUnverified.length > 0
      ? RECEIPT_VERDICTS.UNVERIFIED
      : RECEIPT_VERDICTS.PASS

  return {
    verdict,
    scenarioId,
    runKey: scenarioId ? scenarioRunKey({ scenarioId, platform, architecture, locale, theme, mode, variant }) : null,
    sourceFile,
    externalRequestsState: external.state,
    unauthorizedExternalRequests: external.unauthorized ?? [],
    forcedQuit,
    failReasons: sortedFail,
    unverifiedReasons: sortedUnverified,
  }
}

export function parseReceiptFile(filePath) {
  let text
  try { text = fs.readFileSync(filePath, 'utf8') } catch (error) {
    return { ok: false, verdict: RECEIPT_VERDICTS.UNVERIFIED, reason: 'RECEIPT_UNREADABLE', error: error.message, records: [] }
  }
  if (text.trim().length === 0) {
    return { ok: false, verdict: RECEIPT_VERDICTS.UNVERIFIED, reason: 'TRUNCATED_OR_MALFORMED_RECEIPT', error: 'Empty receipt file', records: [] }
  }
  let parsed
  try { parsed = JSON.parse(text) } catch (error) {
    return { ok: false, verdict: RECEIPT_VERDICTS.UNVERIFIED, reason: 'TRUNCATED_OR_MALFORMED_RECEIPT', error: error.message, records: [] }
  }
  const records = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? [parsed] : null)
  if (!records || records.length === 0) {
    return { ok: false, verdict: RECEIPT_VERDICTS.UNVERIFIED, reason: 'EMPTY_OR_MALFORMED_RECEIPT', error: 'Empty receipt', records: [] }
  }
  return { ok: true, verdict: null, reason: null, error: null, records }
}
