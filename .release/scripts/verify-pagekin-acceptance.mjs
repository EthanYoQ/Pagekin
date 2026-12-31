import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const EXIT_CODES = Object.freeze({ PASS: 0, FAIL: 1, UNVERIFIED: 2 })
export const DEFAULT_POLICY_PATH = path.resolve(import.meta.dirname, '..', 'acceptance-policy.json')

const SHA1_HEX = /^[0-9a-f]{40}$/u
const SHA256_HEX = /^[0-9a-f]{64}$/u
const TECHNICAL_DOMAIN_PATTERN = /(?:架构|重构|数据库迁移|数据迁移|技术方案|并发|锁机制|代码拆分|框架|依赖选型|实现方案)/u
const APPROVAL_FRAMING_PATTERN = /(?:批准|同意|审批|采用|通过|是否)/u
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0
const isPositiveInt = value => Number.isSafeInteger(value) && value > 0
const isNonNegativeInt = value => Number.isSafeInteger(value) && value >= 0

function sha256FileSync(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function normalizeSafeFlatName(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.includes('/') || candidate.includes('\\') || candidate.includes('\0')) {
    return null
  }
  if (candidate === '.' || candidate === '..' || candidate.endsWith(' ') || candidate.endsWith('.')) return null
  return candidate
}

function readJsonStrict(filePath) {
  const raw = readFileSync(filePath, 'utf8')
  if (raw.charCodeAt(0) === 0xfeff) throw new Error(`BOM not allowed in ${path.basename(filePath)}`)
  return JSON.parse(raw)
}

export function validateAcceptancePolicy(policy, releaseProfile = null) {
  const errors = []
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    return { valid: false, errors: ['INVALID_ACCEPTANCE_POLICY'] }
  }
  if (policy.schemaVersion !== 1) errors.push('INVALID_POLICY_SCHEMA_VERSION')
  if (policy.protectedEnvironment !== 'production') errors.push('INVALID_PROTECTED_ENVIRONMENT')
  if (policy.requiredAcceptanceVerdict !== 'PASS') errors.push('INVALID_REQUIRED_ACCEPTANCE_VERDICT')
  if (!policy.requiredPlatforms || typeof policy.requiredPlatforms !== 'object' || Array.isArray(policy.requiredPlatforms)) {
    errors.push('MISSING_REQUIRED_PLATFORMS')
  } else {
    const names = Object.keys(policy.requiredPlatforms)
    if (names.length === 0) errors.push('EMPTY_REQUIRED_PLATFORMS')
    for (const name of names) {
      const entry = policy.requiredPlatforms[name]
      if (!entry || typeof entry !== 'object') {
        errors.push(`INVALID_PLATFORM_POLICY:${name}`)
        continue
      }
      if (!isNonEmptyString(entry.qualificationWorkflow) || !entry.qualificationWorkflow.startsWith('.github/workflows/')) {
        errors.push(`INVALID_PLATFORM_WORKFLOW:${name}`)
      }
      if (!isNonEmptyString(entry.artifactName)) errors.push(`INVALID_PLATFORM_ARTIFACT:${name}`)
      if (!isNonEmptyString(entry.architecture)) errors.push(`INVALID_PLATFORM_ARCH:${name}`)
    }
  }
  const req = policy.evidenceRequirements
  if (!req || typeof req !== 'object') {
    errors.push('MISSING_EVIDENCE_REQUIREMENTS')
  } else {
    if (req.requireMatchingFrozenSha !== true) errors.push('POLICY_MUST_REQUIRE_FROZEN_SHA')
    if (req.requireNonEmptyArtifactDigests !== true) errors.push('POLICY_MUST_REQUIRE_ARTIFACT_DIGESTS')
    if (!Array.isArray(req.allowedExternalRequestStates) || req.allowedExternalRequestStates.length !== 1 || req.allowedExternalRequestStates[0] !== 'CLEAR') {
      errors.push('POLICY_MUST_ALLOW_ONLY_CLEAR_EXTERNAL_REQUESTS')
    }
    if (req.maxUnresolvedBlockers !== 0 || req.maxForcedClose !== 0 || req.maxResidualProcesses !== 0 || req.maxExternalWrites !== 0) {
      errors.push('POLICY_MUST_REQUIRE_ZERO_SAFETY_VIOLATIONS')
    }
  }
  if (!Array.isArray(policy.disallowedBypassFlags) || policy.disallowedBypassFlags.length === 0) {
    errors.push('MISSING_DISALLOWED_BYPASS_FLAGS')
  }
  const fields = policy.decisionCardTemplate?.fields
  if (!Array.isArray(fields) || fields.length !== 6) errors.push('INVALID_DECISION_CARD_TEMPLATE')
  if (releaseProfile && typeof releaseProfile === 'object' && releaseProfile.platforms) {
    const profilePlatforms = Object.keys(releaseProfile.platforms).sort(cmp)
    const policyPlatforms = Object.keys(policy.requiredPlatforms ?? {}).sort(cmp)
    if (JSON.stringify(profilePlatforms) !== JSON.stringify(policyPlatforms)) {
      errors.push('POLICY_RELEASE_PROFILE_PLATFORM_MISMATCH')
    } else {
      for (const platform of policyPlatforms) {
        const pPolicy = policy.requiredPlatforms[platform]
        const pProfile = releaseProfile.platforms[platform]
        if (pProfile.qualificationWorkflow !== pPolicy.qualificationWorkflow) errors.push(`POLICY_PROFILE_WORKFLOW_MISMATCH:${platform}`)
        if (pProfile.artifactName !== pPolicy.artifactName) errors.push(`POLICY_PROFILE_ARTIFACT_MISMATCH:${platform}`)
        if (pProfile.architectures?.[0] !== pPolicy.architecture) errors.push(`POLICY_PROFILE_ARCH_MISMATCH:${platform}`)
      }
    }
  }
  return { valid: errors.length === 0, errors }
}

export function loadAcceptancePolicy(policyPath = DEFAULT_POLICY_PATH) {
  const policy = readJsonStrict(path.resolve(policyPath))
  const validation = validateAcceptancePolicy(policy)
  if (!validation.valid) throw new Error(`Invalid acceptance policy: ${validation.errors.join(', ')}`)
  return policy
}

export function normalizeAssetDigestMap(input) {
  if (!input) return { ok: false, reason: 'MISSING_ARTIFACT_DIGESTS', map: new Map() }
  const map = new Map()
  if (Array.isArray(input)) {
    if (input.length === 0) return { ok: false, reason: 'MISSING_ARTIFACT_DIGESTS', map }
    for (const item of input) {
      if (!item || typeof item !== 'object') return { ok: false, reason: 'INVALID_ARTIFACT_DIGEST', map }
      const name = normalizeSafeFlatName(item.name)
      const sha256 = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : ''
      if (!name || !SHA256_HEX.test(sha256)) return { ok: false, reason: 'INVALID_ARTIFACT_DIGEST', map }
      const key = name.toLowerCase()
      if (map.has(key)) return { ok: false, reason: 'DUPLICATE_ARTIFACT_NAME', map }
      map.set(key, { name, sha256, size: isNonNegativeInt(item.size) ? item.size : null })
    }
    return { ok: true, reason: null, map }
  }
  if (typeof input === 'object') {
    const entries = Object.entries(input)
    if (entries.length === 0) return { ok: false, reason: 'MISSING_ARTIFACT_DIGESTS', map }
    for (const [rawName, rawSha] of entries) {
      const name = normalizeSafeFlatName(rawName)
      const sha256 = typeof rawSha === 'string' ? rawSha.trim().toLowerCase() : ''
      if (!name || !SHA256_HEX.test(sha256)) return { ok: false, reason: 'INVALID_ARTIFACT_DIGEST', map }
      const key = name.toLowerCase()
      if (map.has(key)) return { ok: false, reason: 'DUPLICATE_ARTIFACT_NAME', map }
      map.set(key, { name, sha256, size: null })
    }
    return { ok: true, reason: null, map }
  }
  return { ok: false, reason: 'INVALID_ARTIFACT_DIGEST', map }
}

function compareDigestMaps(left, right) {
  if (left.size !== right.size) return false
  for (const [key, item] of left.entries()) {
    const other = right.get(key)
    if (!other || other.name !== item.name || other.sha256 !== item.sha256) return false
  }
  return true
}

function extractCount(value) {
  if (isNonNegativeInt(value)) return value
  if (Array.isArray(value)) return value.length
  return null
}

function extractBlockerCount(acceptance) {
  const direct = extractCount(acceptance.unresolvedBlockers ?? acceptance.evidence?.unresolvedBlockers ?? acceptance.p0Issues ?? acceptance.evidence?.p0Issues)
  if (direct !== null) return direct
  const blockers = acceptance.blockers ?? acceptance.evidence?.blockers
  if (Array.isArray(blockers)) {
    return blockers.filter(item => {
      if (!item || typeof item !== 'object') return true
      if (typeof item.resolved === 'boolean') return !item.resolved
      if (typeof item.status === 'string') return item.status !== 'FIXED' && item.status !== 'RESOLVED'
      return true
    }).length
  }
  const dispositions = acceptance.dispositions ?? acceptance.review?.dispositions
  if (Array.isArray(dispositions)) {
    return dispositions.filter(item => {
      if (!item || typeof item !== 'object') return true
      if (item.status === 'FAILED' || item.status === 'UNVERIFIED') return true
      return (item.blocker === true || item.severity === 'P0') && item.status !== 'FIXED'
    }).length
  }
  return null
}

function extractExternalRequestsState(acceptance) {
  const explicit = acceptance.externalRequestsState ?? acceptance.evidence?.externalRequestsState
  if (typeof explicit === 'string') {
    if (explicit === 'CLEAR' || explicit === 'DETECTED' || explicit === 'UNKNOWN') return explicit
    return 'INVALID'
  }
  const ext = acceptance.externalRequests ?? acceptance.evidence?.externalRequests
  if (typeof ext === 'string') {
    if (ext === 'CLEAR' || ext === 'DETECTED' || ext === 'UNKNOWN') return ext
    return 'INVALID'
  }
  if (ext && typeof ext === 'object' && !Array.isArray(ext)) {
    const clear = extractCount(ext.clear)
    const detected = extractCount(ext.detected)
    const unknown = extractCount(ext.unknown)
    if (clear === null || detected === null || unknown === null) return 'INVALID'
    if (detected > 0) return 'DETECTED'
    if (unknown > 0) return 'UNKNOWN'
    if (clear === 0) return 'UNKNOWN'
    return 'CLEAR'
  }
  return null
}

function extractFailedCountByReason(acceptance, reasonCode) {
  const failed = acceptance.failed
  if (!Array.isArray(failed)) return null
  const unverified = Array.isArray(acceptance.unverified) ? acceptance.unverified : []
  const missingTag = reasonCode === 'RESIDUAL_PROCESSES' ? 'MISSING_RESIDUAL_PROCESSES_CHECK' : 'MISSING_EXTERNAL_WRITES_CHECK'
  if (unverified.some(item => Array.isArray(item?.reasons) && item.reasons.includes(missingTag))) return null
  return failed.filter(item => Array.isArray(item?.reasons) && item.reasons.includes(reasonCode)).length
}

function extractSafetyMetrics(acceptance) {
  const ev = acceptance.evidence && typeof acceptance.evidence === 'object' ? acceptance.evidence : {}
  const forcedClose = extractCount(acceptance.forcedClose ?? ev.forcedClose ?? acceptance.forced)
  const residualProcesses = extractCount(acceptance.residualProcesses ?? ev.residualProcesses)
    ?? extractFailedCountByReason(acceptance, 'RESIDUAL_PROCESSES')
  const externalWrites = extractCount(acceptance.externalWrites ?? ev.externalWrites)
    ?? extractFailedCountByReason(acceptance, 'EXTERNAL_WRITES')
  const unresolvedBlockers = extractBlockerCount(acceptance)
  const externalRequestsState = extractExternalRequestsState(acceptance)
  return { unresolvedBlockers, forcedClose, residualProcesses, externalWrites, externalRequestsState }
}

export function validateDecisionCard(card, policy = null) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) throw new Error('DECISION_CARD_INVALID')
  const fields = policy?.decisionCardTemplate?.fields ?? [
    { key: 'whatToDecide', heading: '要决定什么' },
    { key: 'beforeExperience', heading: '用户之前能做什么' },
    { key: 'afterGainOrLoss', heading: '用户以后会得到或失去什么' },
    { key: 'options', heading: '有哪些选择' },
    { key: 'reversibility', heading: '能否恢复' },
    { key: 'ifNoReply', heading: '不回复会怎样' },
  ]
  const maxOptions = policy?.decisionCardTemplate?.maxOptions ?? 3
  for (const { key } of fields) {
    const value = card[key]
    if (key === 'options') {
      if (!Array.isArray(value) || value.length < 1 || value.length > maxOptions || value.some(item => !isNonEmptyString(item))) {
        throw new Error('DECISION_CARD_OPTIONS_INVALID')
      }
    } else if (!isNonEmptyString(value)) {
      throw new Error(`DECISION_CARD_FIELD_MISSING:${key}`)
    }
  }
  const forbidden = policy?.decisionCardTemplate?.forbiddenTitlePatterns ?? ['架构升级', '大规模重构', '技术方案审批']
  const title = card.whatToDecide.trim()
  if (forbidden.some(pattern => title.includes(pattern)) || (TECHNICAL_DOMAIN_PATTERN.test(title) && APPROVAL_FRAMING_PATTERN.test(title))) {
    throw new Error(`FORBIDDEN_TECHNICAL_DECISION_TITLE:${title}`)
  }
  return true
}

export function buildDefaultDecisionCard({ result, releaseTag = '', releaseVersion = '', acceptance = null, policy = null }) {
  const label = isNonEmptyString(releaseTag) ? releaseTag.trim() : isNonEmptyString(releaseVersion) ? `v${releaseVersion.trim()}` : '本次候选版本'
  const summary = acceptance?.releaseSummary && typeof acceptance.releaseSummary === 'object' ? acceptance.releaseSummary : {}
  if (result.verdict === 'PASS') {
    const customCard = acceptance?.decisionCard
    if (customCard && typeof customCard === 'object') {
      validateDecisionCard(customCard, policy)
      return customCard
    }
    const improvements = isNonEmptyString(summary.improvements)
      ? summary.improvements.trim()
      : `用户升级到 ${label} 后将获得本次版本包含的功能改进与问题修复。`
    const knownIssues = Array.isArray(summary.knownIssues) && summary.knownIssues.length > 0
      ? `仍存在的非阻断已知问题：${summary.knownIssues.join('；')}。`
      : '未发现发布阻断问题，未发现影响用户作品安全的问题。'
    const platformCount = Object.keys(policy?.requiredPlatforms ?? {}).length || 3
    return {
      whatToDecide: `是否正式发布书童 ${label} 给所有用户？`,
      beforeExperience: isNonEmptyString(summary.beforeExperience)
        ? summary.beforeExperience.trim()
        : '用户当前继续使用上一个已发布的稳定版本。',
      afterGainOrLoss: `${improvements}${knownIssues}全部 ${platformCount} 个目标平台已完成规定验证并核验一致。`,
      options: [
        `A．批准在 production 环境中正式发布 ${label}（推荐）`,
        'B．暂缓本次发布，继续保持当前已发布版本',
      ],
      reversibility: isNonEmptyString(summary.reversibility)
        ? summary.reversibility.trim()
        : '发布后可暂停继续推广，并保留上一稳定版本安装包供下载；已升级数据的降级能力以实机升级验证结论为准。',
      ifNoReply: '维持当前发布冻结状态，不会向任何用户发布新版本。',
    }
  }
  const verdictText = result.verdict === 'FAIL' ? '未通过校验' : '证据尚不完整'
  return {
    whatToDecide: `是否继续维持书童 ${label} 的发布冻结状态？`,
    beforeExperience: '用户当前正常使用上一个已发布的稳定版本，不受未通过验证的候选版本影响。',
    afterGainOrLoss: `当前候选版本${verdictText}，不能展示检查通过，系统已自动阻断对外发布，直到所有必验项全部通过。`,
    options: [
      'A．维持发布冻结，等待问题修复并重新完成独立验收（推荐）',
      'B．取消本次候选版本发布计划',
    ],
    reversibility: '尚未执行任何对外发布操作，无需回滚。',
    ifNoReply: '系统自动维持发布冻结状态，不会产生对外发布。',
  }
}

export function renderReleaseDecisionCard({ result, card = null, policy = null, releaseTag = '', releaseVersion = '', acceptance = null }) {
  const activeCard = card ?? buildDefaultDecisionCard({ result, releaseTag, releaseVersion, acceptance, policy })
  validateDecisionCard(activeCard, policy)
  const fields = policy?.decisionCardTemplate?.fields ?? [
    { key: 'whatToDecide', heading: '要决定什么' },
    { key: 'beforeExperience', heading: '用户之前能做什么' },
    { key: 'afterGainOrLoss', heading: '用户以后会得到或失去什么' },
    { key: 'options', heading: '有哪些选择' },
    { key: 'reversibility', heading: '能否恢复' },
    { key: 'ifNoReply', heading: '不回复会怎样' },
  ]
  const lines = [`### 需要决定：${activeCard.whatToDecide.trim()}`, '']
  for (const { key, heading } of fields) {
    lines.push(`**${heading}**`)
    if (key === 'options') {
      for (const option of activeCard.options) lines.push(`- ${option.trim()}`)
    } else {
      lines.push(activeCard[key].trim())
    }
    lines.push('')
  }
  lines.push('<details>', '<summary>技术附录（供查验，无需据此审批）</summary>', '')
  lines.push(`- 机器裁决：\`${result.verdict}\`（退出码 \`${result.exitCode}\`）`)
  lines.push(`- 冻结提交：\`${result.expectedSha}\``)
  if (result.reasons.length > 0) lines.push(`- 阻断/未验原因：${result.reasons.map(r => `\`${r}\``).join('、')}`)
  if (result.verifiedPlatforms.length > 0) lines.push(`- 已核验平台：${result.verifiedPlatforms.map(p => `\`${p}\``).join('、')}`)
  if (result.verifiedAssets.length > 0) {
    lines.push('- 已核验资产摘要：')
    for (const asset of result.verifiedAssets) lines.push(`  - \`${asset.name}\`: \`sha256:${asset.sha256}\``)
  }
  lines.push('', '</details>', '')
  return lines.join('\n')
}

export function buildAcceptanceSummary({
  expectedSha,
  evidenceReport = null,
  checks = {},
  review = null,
  assetDigests = null,
  releaseSummary = null,
  workflow = '.github/workflows/release-acceptance.yml',
  runId = null,
  runAttempt = null,
}) {
  if (!SHA1_HEX.test(String(expectedSha || ''))) throw new Error(`INVALID_EXPECTED_SHA:${expectedSha}`)
  const normalizedChecks = Object.fromEntries(Object.entries(checks).sort((a, b) => cmp(a[0], b[0])))
  const failedChecks = Object.entries(normalizedChecks).filter(([, ok]) => ok !== true).map(([name]) => name)
  const failReasons = []
  const unverifiedReasons = []
  if (failedChecks.length > 0) failReasons.push(...failedChecks.map(name => `CHECK_FAILED:${name}`))

  let externalRequestsState = 'UNKNOWN'
  let forcedClose = null
  let residualProcesses = null
  let externalWrites = null
  let unresolvedBlockers = null

  if (!evidenceReport || typeof evidenceReport !== 'object') {
    unverifiedReasons.push('MISSING_EVIDENCE_BUNDLE')
  } else {
    if (String(evidenceReport.headSha || '').toLowerCase() !== expectedSha) failReasons.push('EVIDENCE_REPORT_SHA_MISMATCH')
    if (evidenceReport.verdict === 'FAIL') failReasons.push('EVIDENCE_REPORT_FAILED')
    else if (evidenceReport.verdict !== 'PASS') unverifiedReasons.push('EVIDENCE_REPORT_UNVERIFIED')

    const metrics = extractSafetyMetrics(evidenceReport)
    externalRequestsState = metrics.externalRequestsState ?? 'UNKNOWN'
    forcedClose = metrics.forcedClose
    residualProcesses = metrics.residualProcesses
    externalWrites = metrics.externalWrites
    if (externalRequestsState === 'DETECTED') failReasons.push('EXTERNAL_REQUESTS_DETECTED')
    else if (externalRequestsState !== 'CLEAR') unverifiedReasons.push('EXTERNAL_REQUESTS_UNKNOWN')
    if (forcedClose === null) unverifiedReasons.push('MISSING_FORCED_CLOSE_METRIC')
    else if (forcedClose > 0) failReasons.push('FORCED_CLOSE_DETECTED')
    if (residualProcesses === null) unverifiedReasons.push('MISSING_RESIDUAL_PROCESSES_METRIC')
    else if (residualProcesses > 0) failReasons.push('RESIDUAL_PROCESSES_DETECTED')
    if (externalWrites === null) unverifiedReasons.push('MISSING_EXTERNAL_WRITES_METRIC')
    else if (externalWrites > 0) failReasons.push('EXTERNAL_WRITES_DETECTED')
  }

  if (review && typeof review === 'object') {
    if (review.headSha && String(review.headSha).toLowerCase() !== expectedSha) failReasons.push('REVIEW_SHA_MISMATCH')
    unresolvedBlockers = extractBlockerCount(review)
    if (unresolvedBlockers === null) unverifiedReasons.push('MISSING_BLOCKER_CHECK')
    else if (unresolvedBlockers > 0) failReasons.push('UNRESOLVED_RELEASE_BLOCKERS')
  } else if (evidenceReport && typeof evidenceReport === 'object') {
    const direct = extractBlockerCount(evidenceReport)
    unresolvedBlockers = direct !== null ? direct : 0
    if (unresolvedBlockers > 0) failReasons.push('UNRESOLVED_RELEASE_BLOCKERS')
  }

  const verdict = failReasons.length > 0 ? 'FAIL' : unverifiedReasons.length > 0 ? 'UNVERIFIED' : 'PASS'
  const summary = {
    schemaVersion: 1,
    headSha: expectedSha,
    verdict,
    workflow,
    ...(isPositiveInt(runId) ? { runId } : {}),
    ...(isPositiveInt(runAttempt) ? { runAttempt } : {}),
    checks: normalizedChecks,
    evidence: {
      unresolvedBlockers,
      externalRequestsState,
      forcedClose,
      residualProcesses,
      externalWrites,
      ...(evidenceReport?.coverage ? { coverage: evidenceReport.coverage } : {}),
    },
    reasons: [...new Set([...failReasons, ...unverifiedReasons])].sort(cmp),
    ...(assetDigests ? { assetDigests } : {}),
    ...(releaseSummary ? { releaseSummary } : {}),
  }
  return summary
}

export function verifyPagekinAcceptance({
  expectedSha,
  policy,
  releaseProfile = null,
  acceptance = null,
  acceptanceMissing = false,
  acceptanceInvalidReason = null,
  promotionPlan = null,
  qualifications = null,
  expectedDigests = null,
  assetsDir = null,
  disallowedFlags = [],
  requireQualifications = true,
  requireAssetDigests = true,
}) {
  const failReasons = []
  const unverifiedReasons = []
  const normalizedSha = typeof expectedSha === 'string' ? expectedSha.trim().toLowerCase() : ''
  if (!SHA1_HEX.test(normalizedSha)) failReasons.push('INVALID_EXPECTED_SHA')

  const policyCheck = validateAcceptancePolicy(policy, releaseProfile)
  if (!policyCheck.valid) failReasons.push(...policyCheck.errors)

  if (Array.isArray(disallowedFlags) && disallowedFlags.length > 0) {
    for (const flag of disallowedFlags) failReasons.push(`DISALLOWED_BYPASS_FLAG:${flag}`)
  }

  if (acceptanceMissing || acceptance === null || acceptance === undefined) {
    unverifiedReasons.push(acceptanceInvalidReason || 'MISSING_ACCEPTANCE_EVIDENCE')
  } else if (typeof acceptance !== 'object' || Array.isArray(acceptance)) {
    unverifiedReasons.push('INVALID_ACCEPTANCE_EVIDENCE')
  } else {
    const accSha = typeof acceptance.headSha === 'string' ? acceptance.headSha.trim().toLowerCase() : ''
    if (!SHA1_HEX.test(accSha)) unverifiedReasons.push('MISSING_ACCEPTANCE_SHA')
    else if (normalizedSha && accSha !== normalizedSha) failReasons.push('SHA_MISMATCH')

    const accVerdict = acceptance.verdict
    if (accVerdict === 'FAIL') failReasons.push('ACCEPTANCE_VERDICT_FAIL')
    else if (accVerdict === 'UNVERIFIED') unverifiedReasons.push('ACCEPTANCE_VERDICT_UNVERIFIED')
    else if (accVerdict !== (policy?.requiredAcceptanceVerdict ?? 'PASS')) unverifiedReasons.push('INVALID_ACCEPTANCE_VERDICT')

    const req = policy?.evidenceRequirements ?? {}
    const metrics = extractSafetyMetrics(acceptance)
    if (metrics.unresolvedBlockers === null) {
      if (accVerdict === 'PASS') failReasons.push('MISSING_BLOCKER_CHECK')
      else unverifiedReasons.push('MISSING_BLOCKER_CHECK')
    } else if (metrics.unresolvedBlockers > (req.maxUnresolvedBlockers ?? 0)) {
      failReasons.push('UNRESOLVED_RELEASE_BLOCKERS')
    }
    if (metrics.forcedClose === null) {
      if (accVerdict === 'PASS') failReasons.push('MISSING_FORCED_CLOSE_METRIC')
      else unverifiedReasons.push('MISSING_FORCED_CLOSE_METRIC')
    } else if (metrics.forcedClose > (req.maxForcedClose ?? 0)) {
      failReasons.push('FORCED_CLOSE_DETECTED')
    }
    if (metrics.residualProcesses === null) {
      if (accVerdict === 'PASS') failReasons.push('MISSING_RESIDUAL_PROCESSES_METRIC')
      else unverifiedReasons.push('MISSING_RESIDUAL_PROCESSES_METRIC')
    } else if (metrics.residualProcesses > (req.maxResidualProcesses ?? 0)) {
      failReasons.push('RESIDUAL_PROCESSES_DETECTED')
    }
    if (metrics.externalWrites === null) {
      if (accVerdict === 'PASS') failReasons.push('MISSING_EXTERNAL_WRITES_METRIC')
      else unverifiedReasons.push('MISSING_EXTERNAL_WRITES_METRIC')
    } else if (metrics.externalWrites > (req.maxExternalWrites ?? 0)) {
      failReasons.push('EXTERNAL_WRITES_DETECTED')
    }
    if (metrics.externalRequestsState === 'DETECTED') {
      failReasons.push('EXTERNAL_REQUESTS_DETECTED')
    } else if (metrics.externalRequestsState === 'UNKNOWN' || metrics.externalRequestsState === 'INVALID') {
      if (accVerdict === 'UNVERIFIED') unverifiedReasons.push('EXTERNAL_REQUESTS_UNKNOWN')
      else failReasons.push('EXTERNAL_REQUESTS_UNKNOWN')
    } else if (metrics.externalRequestsState === null) {
      if (accVerdict === 'PASS') failReasons.push('EXTERNAL_REQUESTS_UNKNOWN')
      else unverifiedReasons.push('MISSING_EXTERNAL_REQUESTS_METRIC')
    }
  }

  if (promotionPlan !== null) {
    if (!promotionPlan || typeof promotionPlan !== 'object' || Array.isArray(promotionPlan)) {
      failReasons.push('INVALID_PROMOTION_PLAN')
    } else {
      const planSha = typeof promotionPlan.expectedSha === 'string' ? promotionPlan.expectedSha.trim().toLowerCase() : ''
      if (normalizedSha && planSha !== normalizedSha) failReasons.push('SHA_MISMATCH')
    }
  }

  const verifiedPlatforms = []
  const qualSource = qualifications ?? promotionPlan?.qualifications ?? null
  if (requireQualifications) {
    const requiredPlatforms = policy?.requiredPlatforms ?? {}
    if (!Array.isArray(qualSource) || qualSource.length === 0) {
      failReasons.push('MISSING_QUALIFICATION_RUNS')
    } else {
      const byPlatform = new Map()
      for (const entry of qualSource) {
        if (!entry || typeof entry !== 'object' || !isNonEmptyString(entry.platform)) {
          failReasons.push('INVALID_QUALIFICATION_ENTRY')
          continue
        }
        if (byPlatform.has(entry.platform)) {
          failReasons.push(`DUPLICATE_PLATFORM_QUALIFICATION:${entry.platform}`)
          continue
        }
        byPlatform.set(entry.platform, entry)
      }
      for (const [platform, pPolicy] of Object.entries(requiredPlatforms)) {
        const entry = byPlatform.get(platform)
        if (!entry) {
          failReasons.push(`MISSING_PLATFORM_QUALIFICATION:${platform}`)
          continue
        }
        const entrySha = typeof entry.headSha === 'string' ? entry.headSha.trim().toLowerCase() : ''
        if (!SHA1_HEX.test(entrySha) || (normalizedSha && entrySha !== normalizedSha)) failReasons.push('SHA_MISMATCH')
        if (!isPositiveInt(entry.runId) || !isPositiveInt(entry.attempt) || !isPositiveInt(entry.artifactId)) {
          failReasons.push(`INVALID_QUALIFICATION_IDENTITY:${platform}`)
        }
        if (entry.status !== undefined && entry.status !== 'completed') failReasons.push(`QUALIFICATION_NOT_SUCCEEDED:${platform}`)
        if (entry.conclusion !== undefined && entry.conclusion !== 'success') failReasons.push(`QUALIFICATION_NOT_SUCCEEDED:${platform}`)
        if (entry.succeeded !== undefined && entry.succeeded !== true) failReasons.push(`QUALIFICATION_NOT_SUCCEEDED:${platform}`)
        if (entry.workflow !== undefined && entry.workflow !== pPolicy.qualificationWorkflow) {
          failReasons.push(`QUALIFICATION_WORKFLOW_MISMATCH:${platform}`)
        }
        if (entry.artifactName !== undefined && entry.artifactName !== pPolicy.artifactName) {
          failReasons.push(`QUALIFICATION_ARTIFACT_NAME_MISMATCH:${platform}`)
        }
        verifiedPlatforms.push(platform)
      }
    }
  }

  let verifiedAssets = []
  if (requireAssetDigests) {
    const primarySource = promotionPlan?.assets ?? expectedDigests ?? acceptance?.assetDigests ?? null
    const primary = normalizeAssetDigestMap(primarySource)
    if (!primary.ok) {
      failReasons.push(primary.reason)
    } else {
      verifiedAssets = [...primary.map.values()].sort((a, b) => cmp(a.name, b.name))
      if (promotionPlan?.assets && expectedDigests) {
        const secondary = normalizeAssetDigestMap(expectedDigests)
        if (!secondary.ok || !compareDigestMaps(primary.map, secondary.map)) failReasons.push('ARTIFACT_DIGEST_MISMATCH')
      }
      if (acceptance?.assetDigests) {
        const accDigests = normalizeAssetDigestMap(acceptance.assetDigests)
        if (!accDigests.ok || !compareDigestMaps(primary.map, accDigests.map)) failReasons.push('ARTIFACT_DIGEST_MISMATCH')
      }
      if (assetsDir) {
        const resolvedDir = path.resolve(assetsDir)
        for (const asset of verifiedAssets) {
          const assetPath = path.join(resolvedDir, asset.name)
          if (!existsSync(assetPath)) {
            failReasons.push('ARTIFACT_DIGEST_MISMATCH')
            continue
          }
          const linkStat = lstatSync(assetPath)
          if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
            failReasons.push('ARTIFACT_DIGEST_MISMATCH')
            continue
          }
          const actualSha = sha256FileSync(assetPath)
          const actualSize = statSync(assetPath).size
          if (actualSha !== asset.sha256 || (asset.size !== null && actualSize !== asset.size)) {
            failReasons.push('ARTIFACT_DIGEST_MISMATCH')
          }
        }
      }
    }
  }

  const uniqueFail = [...new Set(failReasons)].sort(cmp)
  const uniqueUnverified = [...new Set(unverifiedReasons)].sort(cmp)
  const verdict = uniqueFail.length > 0 ? 'FAIL' : uniqueUnverified.length > 0 ? 'UNVERIFIED' : 'PASS'
  return {
    schemaVersion: 1,
    verdict,
    exitCode: EXIT_CODES[verdict],
    expectedSha: normalizedSha,
    reasons: [...new Set([...uniqueFail, ...uniqueUnverified])].sort(cmp),
    failReasons: uniqueFail,
    unverifiedReasons: uniqueUnverified,
    verifiedPlatforms: verifiedPlatforms.sort(cmp),
    verifiedAssets,
  }
}

function takeValue(argv, index, flag) {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
  return value
}

export function parseCliArgs(argv, disallowedBypassFlags = []) {
  const subcommand = argv[0] === 'build-summary' ? 'build-summary' : 'verify'
  const rest = subcommand === 'build-summary' ? argv.slice(1) : argv
  const options = {
    subcommand,
    policyPath: DEFAULT_POLICY_PATH,
    releaseProfilePath: null,
    expectedSha: null,
    acceptancePath: null,
    promotionPlanPath: null,
    qualificationsPath: null,
    expectedDigestsPath: null,
    assetsDir: null,
    evidenceReportPath: null,
    reviewPath: null,
    outputPath: null,
    workflow: '.github/workflows/release-acceptance.yml',
    runId: null,
    runAttempt: null,
    checks: {},
    releaseTag: '',
    releaseVersion: '',
    emitDecisionCardPath: null,
    json: false,
    disallowedFlags: [],
  }
  const disallowedSet = new Set(disallowedBypassFlags)
  const valueFlags = new Map([
    ['--policy', 'policyPath'],
    ['--release-profile', 'releaseProfilePath'],
    ['--expected-sha', 'expectedSha'],
    ['--acceptance', 'acceptancePath'],
    ['--promotion-plan', 'promotionPlanPath'],
    ['--qualifications', 'qualificationsPath'],
    ['--expected-digests', 'expectedDigestsPath'],
    ['--assets-dir', 'assetsDir'],
    ['--evidence-report', 'evidenceReportPath'],
    ['--review', 'reviewPath'],
    ['--output', 'outputPath'],
    ['--workflow', 'workflow'],
    ['--release-tag', 'releaseTag'],
    ['--release-version', 'releaseVersion'],
    ['--emit-decision-card', 'emitDecisionCardPath'],
  ])
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (disallowedSet.has(arg)) {
      options.disallowedFlags.push(arg)
      continue
    }
    if (valueFlags.has(arg)) {
      options[valueFlags.get(arg)] = takeValue(rest, i, arg)
      i += 1
    } else if (arg === '--run-id') {
      options.runId = Number(takeValue(rest, i, arg))
      i += 1
    } else if (arg === '--run-attempt') {
      options.runAttempt = Number(takeValue(rest, i, arg))
      i += 1
    } else if (arg === '--check') {
      const pair = takeValue(rest, i, arg)
      const sep = pair.indexOf('=')
      if (sep <= 0) throw new Error(`Invalid --check format: ${pair}`)
      const key = pair.slice(0, sep)
      const rawVal = pair.slice(sep + 1)
      if (rawVal !== 'pass' && rawVal !== 'fail') throw new Error(`Invalid --check status: ${pair}`)
      options.checks[key] = rawVal === 'pass'
      i += 1
    } else if (arg === '--json') {
      options.json = true
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

function writeTextFile(filePath, content) {
  const resolved = path.resolve(filePath)
  mkdirSync(path.dirname(resolved), { recursive: true })
  writeFileSync(resolved, content, 'utf8')
}

function runCli(argv) {
  const rawPolicyFlagIndex = argv.indexOf('--policy')
  const prePolicyPath = rawPolicyFlagIndex >= 0 && argv[rawPolicyFlagIndex + 1] && !argv[rawPolicyFlagIndex + 1].startsWith('--')
    ? argv[rawPolicyFlagIndex + 1]
    : DEFAULT_POLICY_PATH
  const policy = loadAcceptancePolicy(prePolicyPath)
  const options = parseCliArgs(argv, policy.disallowedBypassFlags)

  if (options.subcommand === 'build-summary') {
    if (!options.expectedSha) throw new Error('Missing required --expected-sha <40-hex>')
    if (!options.outputPath) throw new Error('Missing required --output <path>')
    const evidenceReport = options.evidenceReportPath && existsSync(options.evidenceReportPath)
      ? readJsonStrict(path.resolve(options.evidenceReportPath))
      : null
    const review = options.reviewPath && existsSync(options.reviewPath)
      ? readJsonStrict(path.resolve(options.reviewPath))
      : null
    const assetDigests = options.expectedDigestsPath && existsSync(options.expectedDigestsPath)
      ? readJsonStrict(path.resolve(options.expectedDigestsPath))
      : null
    const summary = buildAcceptanceSummary({
      expectedSha: options.expectedSha.trim().toLowerCase(),
      evidenceReport,
      checks: options.checks,
      review,
      assetDigests,
      workflow: options.workflow,
      runId: options.runId,
      runAttempt: options.runAttempt,
    })
    writeTextFile(options.outputPath, `${JSON.stringify(summary, null, 2)}\n`)
    const result = verifyPagekinAcceptance({
      expectedSha: summary.headSha,
      policy,
      acceptance: summary,
      requireQualifications: false,
      requireAssetDigests: false,
      disallowedFlags: options.disallowedFlags,
    })
    if (options.emitDecisionCardPath) {
      const cardMd = renderReleaseDecisionCard({
        result,
        policy,
        releaseTag: options.releaseTag,
        releaseVersion: options.releaseVersion,
        acceptance: summary,
      })
      writeTextFile(options.emitDecisionCardPath, cardMd)
    }
    if (options.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    else process.stdout.write(`Acceptance Summary: ${summary.verdict} (sha=${summary.headSha})\n`)
    return EXIT_CODES[summary.verdict] ?? EXIT_CODES.UNVERIFIED
  }

  if (!options.expectedSha) throw new Error('Missing required --expected-sha <40-hex>')
  const releaseProfile = options.releaseProfilePath ? readJsonStrict(path.resolve(options.releaseProfilePath)) : null
  const promotionPlan = options.promotionPlanPath ? readJsonStrict(path.resolve(options.promotionPlanPath)) : null
  const qualifications = options.qualificationsPath ? readJsonStrict(path.resolve(options.qualificationsPath)) : null
  const expectedDigests = options.expectedDigestsPath ? readJsonStrict(path.resolve(options.expectedDigestsPath)) : null

  let acceptance = null
  let acceptanceMissing = false
  let acceptanceInvalidReason = null
  if (!options.acceptancePath) {
    acceptanceMissing = true
  } else {
    const resolvedAcceptance = path.resolve(options.acceptancePath)
    if (!existsSync(resolvedAcceptance)) {
      acceptanceMissing = true
    } else {
      try {
        acceptance = readJsonStrict(resolvedAcceptance)
      } catch {
        acceptanceMissing = true
        acceptanceInvalidReason = 'INVALID_ACCEPTANCE_EVIDENCE'
      }
    }
  }

  const result = verifyPagekinAcceptance({
    expectedSha: options.expectedSha,
    policy,
    releaseProfile,
    acceptance,
    acceptanceMissing,
    acceptanceInvalidReason,
    promotionPlan,
    qualifications,
    expectedDigests,
    assetsDir: options.assetsDir,
    disallowedFlags: options.disallowedFlags,
  })

  if (options.emitDecisionCardPath) {
    const cardMd = renderReleaseDecisionCard({
      result,
      policy,
      releaseTag: options.releaseTag || promotionPlan?.tag || '',
      releaseVersion: options.releaseVersion || promotionPlan?.version || '',
      acceptance,
    })
    writeTextFile(options.emitDecisionCardPath, cardMd)
  }

  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  else process.stdout.write(`Verdict: ${result.verdict} (sha=${result.expectedSha})${result.reasons.length ? `\nReasons: ${result.reasons.join(', ')}` : ''}\n`)
  return result.exitCode
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.exit(runCli(process.argv.slice(2)))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(EXIT_CODES.UNVERIFIED)
  }
}
