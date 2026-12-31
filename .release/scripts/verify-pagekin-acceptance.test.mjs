import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildAcceptanceSummary,
  EXIT_CODES,
  loadAcceptancePolicy,
  normalizeSafeFlatName,
  renderReleaseDecisionCard,
  validateAcceptancePolicy,
  validateDecisionCard,
  verifyPagekinAcceptance,
} from './verify-pagekin-acceptance.mjs'
import { BUILTIN_PROFILES } from '../../scripts/evidence/scenario-catalog.mjs'

const registerTest = process.env.VITEST
  ? (await import('vitest')).test
  : (await import('node:test')).default

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..')
const ADAPTER_PATH = path.join(SCRIPT_DIR, 'verify-pagekin-acceptance.mjs')
const POLICY_PATH = path.join(REPO_ROOT, '.release', 'acceptance-policy.json')
const RELEASE_PROFILE_PATH = path.join(REPO_ROOT, '.release', 'release-profile.json')
const SHARED_PROMOTION_PATH = path.join(SCRIPT_DIR, 'github-desktop-promotion.mjs')
const sha256Hex = content => createHash('sha256').update(content).digest('hex')

function readRepoFile(relPath) {
  const full = path.join(REPO_ROOT, ...relPath.split('/'))
  assert.equal(existsSync(full), true, `Expected file to exist: ${relPath}`)
  return readFileSync(full, 'utf8').replaceAll('\r\n', '\n')
}

function extractJobBlock(workflowText, jobName) {
  const lines = workflowText.split('\n')
  const start = lines.findIndex(line => line === `  ${jobName}:`)
  assert.ok(start >= 0, `Missing job "${jobName}"`)
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '') continue
    const indent = line.length - line.trimStart().length
    if (indent <= 2) { end = i; break }
  }
  return lines.slice(start, end).join('\n')
}

function createFixtureDir(overrides = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pagekin-acceptance-'))
  const sha = overrides.sha ?? 'a'.repeat(40)
  const assets = overrides.assets ?? [
    { name: 'ai-novel-writer-setup-1.6.2.exe', bytes: 'win-installer-bytes-v1.6.2' },
    { name: 'ai-novel-writer-setup-1.6.2.exe.blockmap', bytes: 'win-blockmap-v1.6.2' },
    { name: 'latest.yml', bytes: 'version: 1.6.2\n' },
    { name: 'ai-novel-writer-mac-arm64-1.6.2-installer.dmg', bytes: 'mac-arm64-dmg-v1.6.2' },
    { name: 'ai-novel-writer-mac-arm64-1.6.2-installer.dmg.sha256', bytes: 'arm64-sha\n' },
    { name: 'ai-novel-writer-mac-x64-1.6.2-installer.dmg', bytes: 'mac-x64-dmg-v1.6.2' },
    { name: 'ai-novel-writer-mac-x64-1.6.2-installer.dmg.sha256', bytes: 'x64-sha\n' },
  ]
  const assetRecords = []
  const assetDigests = {}
  for (const item of assets) {
    writeFileSync(path.join(dir, item.name), item.bytes, 'utf8')
    const digest = sha256Hex(item.bytes)
    assetRecords.push({ name: item.name, size: Buffer.byteLength(item.bytes), sha256: digest })
    assetDigests[item.name] = digest
  }
  const qualifications = overrides.qualifications ?? [
    { platform: 'windows', runId: 1001, attempt: 1, artifactId: 2001, artifactName: 'qualified-windows', workflow: '.github/workflows/windows-cloud-build-test.yml', headSha: sha, status: 'completed', conclusion: 'success' },
    { platform: 'macos-arm64', runId: 1002, attempt: 1, artifactId: 2002, artifactName: 'qualified-macos-arm64', workflow: '.github/workflows/macos-arm64-cloud-build.yml', headSha: sha, status: 'completed', conclusion: 'success' },
    { platform: 'macos-x64', runId: 1003, attempt: 1, artifactId: 2003, artifactName: 'qualified-macos-x64', workflow: '.github/workflows/macos-x64-cloud-build.yml', headSha: sha, status: 'completed', conclusion: 'success' },
  ]
  const promotionPlan = overrides.promotionPlan ?? {
    schemaVersion: 1, expectedSha: sha, tag: 'v1.6.2', version: '1.6.2', qualifications, assets: assetRecords,
  }
  const acceptance = overrides.acceptance ?? {
    schemaVersion: 1, headSha: sha, verdict: 'PASS', workflow: '.github/workflows/release-acceptance.yml',
    runId: 3001, runAttempt: 1,
    checks: { acceptanceAdapterTests: true, evidenceTests: true, productContracts: true },
    evidence: { evidenceProfile: 'baseline', unresolvedBlockers: 0, externalRequestsState: 'CLEAR', forcedClose: 0, residualProcesses: 0, externalWrites: 0 },
    reasons: [], assetDigests,
    releaseSummary: { improvements: '修复长篇导入中断和审稿恢复体验。', knownIssues: [] },
  }
  const planPath = path.join(dir, 'promotion-plan.json')
  const acceptancePath = path.join(dir, 'acceptance-summary.json')
  const cardPath = path.join(dir, 'release-decision-card.md')
  writeFileSync(planPath, `${JSON.stringify(promotionPlan, null, 2)}\n`, 'utf8')
  if (overrides.writeAcceptance !== false) writeFileSync(acceptancePath, `${JSON.stringify(acceptance, null, 2)}\n`, 'utf8')
  return { dir, sha, planPath, acceptancePath, cardPath, promotionPlan, acceptance, assetRecords, assetDigests }
}

const runAdapterCli = args => spawnSync(process.execPath, [ADAPTER_PATH, ...args], { cwd: REPO_ROOT, encoding: 'utf8' })

registerTest('valid frozen SHA + all 3 qualifications + PASS acceptance + matching digests exit 0 and emit 6-field plain-Chinese decision card', () => {
  const fixture = createFixtureDir()
  try {
    const run = runAdapterCli([
      '--policy', POLICY_PATH, '--release-profile', RELEASE_PROFILE_PATH,
      '--expected-sha', fixture.sha, '--expected-acceptance-run-id', '3001', '--expected-acceptance-run-attempt', '1',
      '--acceptance', fixture.acceptancePath, '--promotion-plan', fixture.planPath,
      '--assets-dir', fixture.dir, '--emit-decision-card', fixture.cardPath, '--json',
    ])
    assert.equal(run.status, EXIT_CODES.PASS, run.stderr || run.stdout)
    const result = JSON.parse(run.stdout)
    assert.equal(result.verdict, 'PASS')
    assert.deepEqual(result.reasons, [])
    assert.deepEqual(result.verifiedPlatforms, ['macos-arm64', 'macos-x64', 'windows'])
    assert.equal(result.verifiedAssets.length, 7)
    const card = readFileSync(fixture.cardPath, 'utf8')
    assert.match(card, /^### 需要决定：是否正式发布书童 v1\.6\.2/u)
    for (const heading of ['**要决定什么**', '**用户之前能做什么**', '**用户以后会得到或失去什么**', '**有哪些选择**', '**能否恢复**', '**不回复会怎样**']) {
      assert.ok(card.includes(heading), `Missing heading: ${heading}`)
    }
    assert.ok(card.includes('<details>') && card.includes(fixture.sha))
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

registerTest('missing or extra platform qualification fails closed with exit 1', () => {
  for (const dropped of ['windows', 'macos-arm64', 'macos-x64']) {
    const fixture = createFixtureDir()
    try {
      fixture.promotionPlan.qualifications = fixture.promotionPlan.qualifications.filter(q => q.platform !== dropped)
      writeFileSync(fixture.planPath, `${JSON.stringify(fixture.promotionPlan, null, 2)}\n`, 'utf8')
      const run = runAdapterCli(['--policy', POLICY_PATH, '--expected-sha', fixture.sha, '--acceptance', fixture.acceptancePath, '--promotion-plan', fixture.planPath, '--assets-dir', fixture.dir, '--json'])
      assert.equal(run.status, EXIT_CODES.FAIL)
      assert.ok(JSON.parse(run.stdout).reasons.includes(`MISSING_PLATFORM_QUALIFICATION:${dropped}`))
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true })
    }
  }
  const extraFixture = createFixtureDir()
  try {
    extraFixture.promotionPlan.qualifications.push({ platform: 'linux-x64', runId: 1004, attempt: 1, artifactId: 2004, headSha: extraFixture.sha })
    writeFileSync(extraFixture.planPath, `${JSON.stringify(extraFixture.promotionPlan, null, 2)}\n`, 'utf8')
    const run = runAdapterCli(['--policy', POLICY_PATH, '--expected-sha', extraFixture.sha, '--acceptance', extraFixture.acceptancePath, '--promotion-plan', extraFixture.planPath, '--assets-dir', extraFixture.dir, '--json'])
    assert.equal(run.status, EXIT_CODES.FAIL)
    assert.ok(JSON.parse(run.stdout).reasons.includes('UNEXPECTED_PLATFORM_QUALIFICATION:linux-x64'))
  } finally {
    rmSync(extraFixture.dir, { recursive: true, force: true })
  }
})

registerTest('missing independent acceptance evidence returns exit 2 UNVERIFIED and blocks card PASS claim', () => {
  const fixture = createFixtureDir({ writeAcceptance: false })
  try {
    const run = runAdapterCli(['--policy', POLICY_PATH, '--expected-sha', fixture.sha, '--acceptance', fixture.acceptancePath, '--promotion-plan', fixture.planPath, '--assets-dir', fixture.dir, '--emit-decision-card', fixture.cardPath, '--json'])
    assert.equal(run.status, EXIT_CODES.UNVERIFIED)
    assert.ok(JSON.parse(run.stdout).reasons.includes('MISSING_ACCEPTANCE_EVIDENCE'))
    const card = readFileSync(fixture.cardPath, 'utf8')
    assert.ok(card.includes('不能展示检查通过') && card.includes('维持发布冻结'))
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

registerTest('changing frozen SHA, swapping installer bytes/digests, omitting acceptance assetDigests, or incomplete release assets all exit 1 FAIL', () => {
  const fixture = createFixtureDir()
  try {
    const shaRun = runAdapterCli(['--policy', POLICY_PATH, '--expected-sha', 'b'.repeat(40), '--acceptance', fixture.acceptancePath, '--promotion-plan', fixture.planPath, '--assets-dir', fixture.dir, '--json'])
    assert.equal(shaRun.status, EXIT_CODES.FAIL)
    assert.ok(JSON.parse(shaRun.stdout).reasons.includes('SHA_MISMATCH'))

    writeFileSync(path.join(fixture.dir, 'ai-novel-writer-setup-1.6.2.exe'), 'tampered-installer-payload', 'utf8')
    const diskSwap = runAdapterCli(['--policy', POLICY_PATH, '--expected-sha', fixture.sha, '--acceptance', fixture.acceptancePath, '--promotion-plan', fixture.planPath, '--assets-dir', fixture.dir, '--json'])
    assert.equal(diskSwap.status, EXIT_CODES.FAIL)
    assert.ok(JSON.parse(diskSwap.stdout).reasons.includes('ARTIFACT_DIGEST_MISMATCH'))
    writeFileSync(path.join(fixture.dir, 'ai-novel-writer-setup-1.6.2.exe'), 'win-installer-bytes-v1.6.2', 'utf8')

    delete fixture.acceptance.assetDigests
    writeFileSync(fixture.acceptancePath, `${JSON.stringify(fixture.acceptance, null, 2)}\n`, 'utf8')
    const missingDigests = runAdapterCli(['--policy', POLICY_PATH, '--expected-sha', fixture.sha, '--acceptance', fixture.acceptancePath, '--promotion-plan', fixture.planPath, '--assets-dir', fixture.dir, '--json'])
    assert.equal(missingDigests.status, EXIT_CODES.FAIL)
    assert.ok(JSON.parse(missingDigests.stdout).reasons.includes('MISSING_ACCEPTANCE_ASSET_DIGESTS'))

    fixture.promotionPlan.assets = fixture.promotionPlan.assets.slice(0, 1)
    fixture.acceptance.assetDigests = { [fixture.promotionPlan.assets[0].name]: fixture.promotionPlan.assets[0].sha256 }
    writeFileSync(fixture.planPath, `${JSON.stringify(fixture.promotionPlan, null, 2)}\n`, 'utf8')
    writeFileSync(fixture.acceptancePath, `${JSON.stringify(fixture.acceptance, null, 2)}\n`, 'utf8')
    const incompleteAssets = runAdapterCli(['--policy', POLICY_PATH, '--release-profile', RELEASE_PROFILE_PATH, '--release-version', '1.6.2', '--expected-sha', fixture.sha, '--acceptance', fixture.acceptancePath, '--promotion-plan', fixture.planPath, '--assets-dir', fixture.dir, '--json'])
    assert.equal(incompleteAssets.status, EXIT_CODES.FAIL)
    assert.ok(JSON.parse(incompleteAssets.stdout).reasons.includes('INCOMPLETE_RELEASE_ASSETS'))
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

registerTest('safety violations, conflicting duplicate metrics, bad workflow/checks/reasons, and unsafe asset names all exit 1 FAIL', () => {
  assert.equal(normalizeSafeFlatName('C:evil.exe'), null)
  assert.equal(normalizeSafeFlatName('../escape.exe'), null)
  assert.equal(normalizeSafeFlatName('app\nname.exe'), null)

  const cases = [
    ['unresolved P0', acc => { acc.evidence.unresolvedBlockers = 1 }, 'UNRESOLVED_RELEASE_BLOCKERS'],
    ['forcedClose', acc => { acc.evidence.forcedClose = 1 }, 'FORCED_CLOSE_DETECTED'],
    ['residualProcesses', acc => { acc.evidence.residualProcesses = 2 }, 'RESIDUAL_PROCESSES_DETECTED'],
    ['externalWrites', acc => { acc.evidence.externalWrites = 1 }, 'EXTERNAL_WRITES_DETECTED'],
    ['UNKNOWN externalRequests', acc => { acc.evidence.externalRequestsState = 'UNKNOWN' }, 'EXTERNAL_REQUESTS_UNKNOWN'],
    ['DETECTED externalRequests', acc => { acc.evidence.externalRequestsState = 'DETECTED' }, 'EXTERNAL_REQUESTS_DETECTED'],
    ['conflicting duplicate metrics', acc => { acc.forcedClose = 0; acc.evidence.forcedClose = 1 }, 'CONFLICTING_ACCEPTANCE_METRICS:forcedClose'],
    ['conflicting externalRequests', acc => { acc.externalRequestsState = 'CLEAR'; acc.evidence.externalRequestsState = 'DETECTED' }, 'CONFLICTING_ACCEPTANCE_METRICS:externalRequests'],
    ['evil workflow', acc => { acc.workflow = '.github/workflows/evil.yml' }, 'ACCEPTANCE_WORKFLOW_MISMATCH'],
    ['failed check on PASS', acc => { acc.checks.productContracts = false }, 'ACCEPTANCE_CHECK_FAILED:productContracts'],
    ['non-empty reasons on PASS', acc => { acc.reasons = ['CHECK_FAILED:productContracts'] }, 'ACCEPTANCE_REASONS_NON_EMPTY'],
    ['mismatched runId', acc => { acc.runId = 9999 }, 'ACCEPTANCE_RUN_ID_MISMATCH'],
    ['disallowed partial profile', acc => { acc.evidence.evidenceProfile = 'prepared' }, 'DISALLOWED_EVIDENCE_PROFILE:prepared'],
    ['conflicting evidenceProfile', acc => { acc.evidenceProfile = 'baseline'; acc.evidence.evidenceProfile = 'prepared' }, 'CONFLICTING_ACCEPTANCE_METRICS:evidenceProfile'],
    ['missing evidenceProfile', acc => { delete acc.evidence.evidenceProfile }, 'MISSING_EVIDENCE_PROFILE'],
  ]
  for (const [label, mutate, expectedCode] of cases) {
    const fixture = createFixtureDir()
    try {
      mutate(fixture.acceptance)
      writeFileSync(fixture.acceptancePath, `${JSON.stringify(fixture.acceptance, null, 2)}\n`, 'utf8')
      const run = runAdapterCli([
        '--policy', POLICY_PATH, '--expected-sha', fixture.sha,
        '--expected-acceptance-run-id', '3001', '--expected-acceptance-run-attempt', '1',
        '--acceptance', fixture.acceptancePath, '--promotion-plan', fixture.planPath, '--assets-dir', fixture.dir, '--json',
      ])
      assert.equal(run.status, EXIT_CODES.FAIL, `${label} must fail with exit 1`)
      assert.ok(JSON.parse(run.stdout).reasons.includes(expectedCode), `${label} expected ${expectedCode}`)
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true })
    }
  }
})

registerTest('disallowed bypass flags in verify and build-summary and forbidden technical titles fail closed', () => {
  const fixture = createFixtureDir()
  try {
    const verifyBypass = runAdapterCli(['--policy', POLICY_PATH, '--expected-sha', fixture.sha, '--acceptance', fixture.acceptancePath, '--promotion-plan', fixture.planPath, '--assets-dir', fixture.dir, '--skip-acceptance', '--json'])
    assert.equal(verifyBypass.status, EXIT_CODES.FAIL)
    assert.ok(JSON.parse(verifyBypass.stdout).reasons.includes('DISALLOWED_BYPASS_FLAG:--skip-acceptance'))
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }

  const policy = loadAcceptancePolicy(POLICY_PATH)
  assert.throws(() => validateDecisionCard({
    whatToDecide: '是否批准架构升级与大规模重构？',
    beforeExperience: 'a', afterGainOrLoss: 'b', options: ['A'], reversibility: 'c', ifNoReply: 'd',
  }, policy), /FORBIDDEN_TECHNICAL_DECISION_TITLE/u)
})

registerTest('build-summary enforces strict review, digest, bypass-flag, missing-file, and atomic card semantics', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pagekin-summary-'))
  try {
    const sha = 'c'.repeat(40)
    const reportPath = path.join(dir, 'evidence-report.json')
    const reviewPath = path.join(dir, 'review.json')
    const digestsPath = path.join(dir, 'asset-digests.json')
    const outPath = path.join(dir, 'summary.json')
    const cardPath = path.join(dir, 'card.md')

    writeFileSync(reportPath, JSON.stringify({
      schemaVersion: 1, verdict: 'PASS', exitCode: 0, headSha: sha, profile: 'baseline', catalogDigest: 'e'.repeat(64),
      coverage: { expected: 10, passed: 10, ratio: 1 }, failed: [], forced: [], unverified: [],
      externalRequests: { clear: 10, detected: 0, unknown: 0 },
    }), 'utf8')
    writeFileSync(reviewPath, JSON.stringify({
      schemaVersion: 1, headSha: sha, verdict: 'PASS',
      dispositions: [{ issueId: 1639, title: '治理门禁', status: 'FIXED', summary: '已修复' }],
    }), 'utf8')
    writeFileSync(digestsPath, JSON.stringify({ 'ai-novel-writer-setup-1.6.2.exe': 'd'.repeat(64) }), 'utf8')

    const passRun = runAdapterCli([
      'build-summary', '--policy', POLICY_PATH, '--expected-sha', sha,
      '--evidence-report', reportPath, '--review', reviewPath, '--expected-digests', digestsPath,
      '--output', outPath, '--check', 'productContracts=pass', '--emit-decision-card', cardPath, '--json',
    ])
    assert.equal(passRun.status, EXIT_CODES.PASS, passRun.stderr || passRun.stdout)
    const passSummary = JSON.parse(readFileSync(outPath, 'utf8'))
    assert.equal(passSummary.verdict, 'PASS')
    assert.equal(passSummary.evidence.evidenceProfile, 'baseline')
    assert.equal(passSummary.evidence.catalogDigest, 'e'.repeat(64))
    const summaryCard = readFileSync(cardPath, 'utf8')
    assert.ok(!summaryCard.includes('全部 3 个目标平台已完成规定验证'), 'summary card must not claim platform verification before qualifications are checked')
    assert.ok(summaryCard.includes('待推广阶段完成全部目标平台资格核验') && summaryCard.includes('证据配置：`baseline`'))

    const preparedReportPath = path.join(dir, 'evidence-report-prepared.json')
    writeFileSync(preparedReportPath, JSON.stringify({
      schemaVersion: 1, verdict: 'PASS', exitCode: 0, headSha: sha, profile: 'prepared',
      coverage: { expected: 1, passed: 1, ratio: 1 }, failed: [], forced: [], unverified: [],
      externalRequests: { clear: 1, detected: 0, unknown: 0 },
    }), 'utf8')
    const preparedRun = runAdapterCli([
      'build-summary', '--policy', POLICY_PATH, '--expected-sha', sha,
      '--evidence-report', preparedReportPath, '--review', reviewPath, '--expected-digests', digestsPath,
      '--output', outPath, '--check', 'productContracts=pass', '--json',
    ])
    assert.equal(preparedRun.status, EXIT_CODES.FAIL)
    assert.ok(JSON.parse(readFileSync(outPath, 'utf8')).reasons.includes('DISALLOWED_EVIDENCE_PROFILE:prepared'))

    const bypassRun = runAdapterCli([
      'build-summary', '--policy', POLICY_PATH, '--expected-sha', sha,
      '--evidence-report', reportPath, '--review', reviewPath, '--expected-digests', digestsPath,
      '--output', outPath, '--check', 'productContracts=pass', '--skip-acceptance', '--emit-decision-card', cardPath, '--json',
    ])
    assert.equal(bypassRun.status, EXIT_CODES.FAIL)
    const bypassSummary = JSON.parse(readFileSync(outPath, 'utf8'))
    assert.equal(bypassSummary.verdict, 'FAIL')
    assert.ok(bypassSummary.reasons.includes('DISALLOWED_BYPASS_FLAG:--skip-acceptance'))

    const missingExplicitRun = runAdapterCli([
      'build-summary', '--policy', POLICY_PATH, '--expected-sha', sha,
      '--evidence-report', reportPath, '--review', path.join(dir, 'no-such-review.json'),
      '--expected-digests', path.join(dir, 'no-such-digests.json'),
      '--output', outPath, '--check', 'productContracts=pass', '--json',
    ])
    assert.equal(missingExplicitRun.status, EXIT_CODES.UNVERIFIED)
    const missingSummary = JSON.parse(readFileSync(outPath, 'utf8'))
    assert.ok(missingSummary.reasons.includes('MISSING_REVIEW_FILE'))
    assert.ok(missingSummary.reasons.includes('MISSING_EXPECTED_DIGESTS_FILE'))

    const noReviewNoDigests = runAdapterCli([
      'build-summary', '--policy', POLICY_PATH, '--expected-sha', sha,
      '--evidence-report', reportPath, '--output', outPath, '--check', 'productContracts=pass', '--json',
    ])
    assert.equal(noReviewNoDigests.status, EXIT_CODES.UNVERIFIED)
    const noReviewSummary = JSON.parse(readFileSync(outPath, 'utf8'))
    assert.ok(noReviewSummary.reasons.includes('MISSING_BLOCKER_CHECK'))
    assert.ok(noReviewSummary.reasons.includes('MISSING_ACCEPTANCE_ASSET_DIGESTS'))

    const deferredReviewPath = path.join(dir, 'review-deferred.json')
    writeFileSync(deferredReviewPath, JSON.stringify({
      schemaVersion: 1, headSha: sha, verdict: 'PASS',
      dispositions: [{ issueId: 1, title: 'p0', status: 'DEFERRED', summary: 'still broken' }],
    }), 'utf8')
    const deferredRun = runAdapterCli([
      'build-summary', '--policy', POLICY_PATH, '--expected-sha', sha,
      '--evidence-report', reportPath, '--review', deferredReviewPath, '--expected-digests', digestsPath,
      '--output', outPath, '--check', 'productContracts=pass', '--json',
    ])
    assert.equal(deferredRun.status, EXIT_CODES.FAIL)
    assert.ok(JSON.parse(readFileSync(outPath, 'utf8')).reasons.includes('UNRESOLVED_RELEASE_BLOCKERS'))

    const noShaReviewPath = path.join(dir, 'review-no-sha.json')
    writeFileSync(noShaReviewPath, JSON.stringify({ schemaVersion: 1, verdict: 'FAIL', dispositions: [] }), 'utf8')
    const noShaRun = runAdapterCli([
      'build-summary', '--policy', POLICY_PATH, '--expected-sha', sha,
      '--evidence-report', reportPath, '--review', noShaReviewPath, '--expected-digests', digestsPath,
      '--output', outPath, '--check', 'productContracts=pass', '--json',
    ])
    assert.equal(noShaRun.status, EXIT_CODES.FAIL)
    const noShaReasons = JSON.parse(readFileSync(outPath, 'utf8')).reasons
    assert.ok(noShaReasons.includes('MISSING_REVIEW_SHA') && noShaReasons.includes('REVIEW_VERDICT_FAIL'))

    const conflictReviewPath = path.join(dir, 'review-conflict.json')
    writeFileSync(conflictReviewPath, JSON.stringify({ schemaVersion: 1, headSha: sha, verdict: 'PASS', unresolvedBlockers: 1, dispositions: [] }), 'utf8')
    const conflictRun = runAdapterCli([
      'build-summary', '--policy', POLICY_PATH, '--expected-sha', sha,
      '--evidence-report', reportPath, '--review', conflictReviewPath, '--expected-digests', digestsPath,
      '--output', outPath, '--check', 'productContracts=pass', '--json',
    ])
    assert.equal(conflictRun.status, EXIT_CODES.FAIL)
    const conflictReasons = JSON.parse(readFileSync(outPath, 'utf8')).reasons
    assert.ok(conflictReasons.includes('CONFLICTING_ACCEPTANCE_METRICS:unresolvedBlockers') && conflictReasons.includes('UNRESOLVED_RELEASE_BLOCKERS'))

    const badTitleRun = runAdapterCli([
      'build-summary', '--policy', POLICY_PATH, '--expected-sha', sha,
      '--evidence-report', reportPath, '--review', reviewPath, '--expected-digests', digestsPath,
      '--release-tag', '架构升级', '--output', outPath, '--check', 'productContracts=pass', '--emit-decision-card', cardPath, '--json',
    ])
    assert.equal(badTitleRun.status, EXIT_CODES.FAIL)
    assert.equal(JSON.parse(readFileSync(outPath, 'utf8')).verdict, 'FAIL')
    assert.ok(readFileSync(cardPath, 'utf8').includes('不能展示检查通过'))

    const directSummary = buildAcceptanceSummary({ expectedSha: sha, checks: { productContracts: true } })
    const policy = loadAcceptancePolicy(POLICY_PATH)
    const directVerdict = verifyPagekinAcceptance({ expectedSha: sha, policy, acceptance: directSummary, requireQualifications: false, requireAssetDigests: false })
    assert.equal(directVerdict.verdict, 'UNVERIFIED')
    assert.ok(renderReleaseDecisionCard({ result: directVerdict, policy, acceptance: directSummary }).includes('不能展示检查通过'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

registerTest('acceptance policy matches release-profile.json platform contract and BUILTIN_PROFILES', () => {
  const policy = loadAcceptancePolicy(POLICY_PATH)
  const releaseProfile = JSON.parse(readFileSync(RELEASE_PROFILE_PATH, 'utf8'))
  const validation = validateAcceptancePolicy(policy, releaseProfile)
  assert.equal(validation.valid, true, validation.errors.join(', '))
  assert.equal(policy.protectedEnvironment, 'production')
  assert.deepEqual(Object.keys(policy.requiredPlatforms).sort(), ['macos-arm64', 'macos-x64', 'windows'])
  for (const profile of policy.evidenceRequirements.allowedEvidenceProfiles) {
    assert.ok(BUILTIN_PROFILES.includes(profile), `Unknown evidence profile in policy: ${profile}`)
  }
  assert.ok(policy.evidenceRequirements.allowedEvidenceProfiles.includes('full'))
  assert.ok(!policy.evidenceRequirements.allowedEvidenceProfiles.includes('prepared'))
})

registerTest('workflow static contracts enforce privilege separation, default-branch provenance, merge-multiple, cache-safe checkout, and untouched shared promotion script', () => {
  const promotionWorkflow = readRepoFile('.github/workflows/cross-platform-runtime-artifact-promotion.yml')
  const acceptanceWorkflow = readRepoFile('.github/workflows/release-acceptance.yml')
  const appendLinuxWorkflow = readRepoFile('.github/workflows/append-linux-release.yml')
  const winCloudWorkflow = readRepoFile('.github/workflows/windows-cloud-build-test.yml')
  const macArm64Workflow = readRepoFile('.github/workflows/macos-arm64-cloud-build.yml')
  const macX64Workflow = readRepoFile('.github/workflows/macos-x64-cloud-build.yml')
  const sharedPromotionScript = readFileSync(SHARED_PROMOTION_PATH, 'utf8')

  const planJob = extractJobBlock(promotionWorkflow, 'plan-and-verify')
  const publishJob = extractJobBlock(promotionWorkflow, 'publish')
  const cleanupJob = extractJobBlock(promotionWorkflow, 'cleanup-published-artifacts')

  assert.match(promotionWorkflow, /^permissions: \{\}$/m)
  assert.ok(!planJob.includes('contents: write') && !planJob.includes('environment: production'))
  assert.ok(planJob.includes('actions: read') && planJob.includes('contents: read'))
  assert.ok(planJob.includes('test "$RUN_BRANCH" = "$DEFAULT_BRANCH"'))
  assert.ok(planJob.includes('test "$ART_BRANCH" = "$DEFAULT_BRANCH"'))
  assert.ok(planJob.includes('test "$ACTUAL_ZIP_SHA" = "$ART_DIGEST"'))
  assert.ok(planJob.includes('unzip -Z1 acceptance.zip'))
  assert.ok(planJob.includes('--expected-acceptance-run-id "$ACCEPTANCE_RUN_ID"'))
  assert.ok(planJob.includes('node .release/scripts/verify-pagekin-acceptance.mjs'))
  assert.ok(planJob.includes('--emit-decision-card') && planJob.includes('GITHUB_STEP_SUMMARY'))

  assert.ok(publishJob.includes('environment: production') && publishJob.includes('contents: write'))
  assert.ok(publishJob.includes('test "$GITHUB_REF" = "refs/heads/$DEFAULT_BRANCH"'))
  assert.ok(publishJob.includes('ref: ${{ github.sha }}') && publishJob.includes('persist-credentials: false'))
  const dlStart = publishJob.indexOf('Download only this run\'s verified package')
  const dlNext = publishJob.indexOf('- name:', dlStart + 1)
  const dlStep = publishJob.slice(dlStart, dlNext)
  assert.ok(dlStep.includes('merge-multiple: true'), 'publish download-artifact must set merge-multiple: true')
  assert.ok(publishJob.includes('node .release/scripts/verify-pagekin-acceptance.mjs'))
  assert.ok(publishJob.indexOf('verify-pagekin-acceptance.mjs') < publishJob.indexOf('github-desktop-promotion.mjs publish'))
  assert.ok(!/(?:electron-builder|pnpm run build|vite build|build:win|build:mac)/u.test(publishJob))
  assert.ok(!cleanupJob.includes('contents: write') && !cleanupJob.includes('environment: production'))

  assert.ok(acceptanceWorkflow.includes('workflow_dispatch:') && acceptanceWorkflow.includes('workflow_call:'))
  assert.ok(!acceptanceWorkflow.includes('contents: write') && !acceptanceWorkflow.includes('environment: production'))
  assert.ok(acceptanceWorkflow.includes('test "$GITHUB_REF" = "refs/heads/$DEFAULT_BRANCH"'))
  assert.ok(!acceptanceWorkflow.includes('ref: ${{ inputs.target_sha }}'), 'checkout must not pass untrusted inputs.target_sha directly')
  assert.ok(acceptanceWorkflow.includes('ref: ${{ github.sha }}'))
  const contractsJob = extractJobBlock(acceptanceWorkflow, 'contracts')
  const acceptJob = extractJobBlock(acceptanceWorkflow, 'accept')
  assert.ok(acceptanceWorkflow.includes('merge-base --is-ancestor "$TARGET_SHA" HEAD'))
  assert.ok(contractsJob.includes('pnpm --dir trusted-verifier install --frozen-lockfile --ignore-scripts'))
  assert.ok(contractsJob.indexOf('pnpm --dir trusted-verifier install --frozen-lockfile --ignore-scripts') < contractsJob.indexOf('run-product-contracts.mjs'))
  assert.ok(acceptJob.includes('needs: contracts'), 'accept job must run isolated from target contract tests')
  assert.ok(acceptJob.includes('pnpm --dir trusted-verifier install --frozen-lockfile --ignore-scripts'), 'accept job must install trusted-verifier deps for evidence tests')
  assert.ok(acceptJob.indexOf('pnpm --dir trusted-verifier install --frozen-lockfile --ignore-scripts') < acceptJob.indexOf('node --test test/evidence/*.test.mjs'))
  assert.ok(acceptJob.includes('(windows-cloud-build-test|macos-arm64-cloud-build|macos-x64-cloud-build|linux-x64-cloud-build|release-acceptance)'), 'EVIDENCE_RUN_PATH must use explicit trusted workflow allowlist')
  assert.ok(contractsJob.includes('--config.ignore-pnpmfile=true') && acceptJob.includes('--config.ignore-pnpmfile=true'))
  assert.ok(!acceptJob.includes('cp -R "$RUNNER_TEMP/evidence-bundle/build-outputs/."'), 'must copy only allowlisted build-outputs into target-checkout')
  assert.ok(acceptJob.includes('for DIR in dist dist-electron release') && acceptJob.includes('darwin-safe-file-system') && acceptJob.includes('--git-path info/exclude'))
  assert.ok(!acceptanceWorkflow.includes('cp "$RUNNER_TEMP/evidence-bundle/evidence-report.json"'), 'must never skip verify-evidence.mjs via artifact-supplied evidence-report.json')
  assert.ok(acceptanceWorkflow.includes('node trusted-verifier/scripts/evidence/verify-evidence.mjs'))
  assert.ok(acceptanceWorkflow.includes('actions/runs/$ART_RUN_ID'))
  assert.ok(acceptanceWorkflow.includes('receipts-only'))
  assert.ok(acceptanceWorkflow.includes('if: always() && steps.validate-sha.outcome == \'success\''))
  assert.ok(acceptanceWorkflow.includes('test "$VERDICT" = "PASS"') && acceptanceWorkflow.includes('test "$SUMMARY_EXIT" = "0"'))
  assert.ok(!/\b(?:gh\s+release|git\s+push|git\s+tag)\b/u.test(acceptanceWorkflow))

  const linuxVerifyJob = extractJobBlock(appendLinuxWorkflow, 'verify')
  const linuxPublishJob = extractJobBlock(appendLinuxWorkflow, 'publish')
  assert.match(appendLinuxWorkflow, /^permissions: \{\}$/m)
  assert.ok(!linuxVerifyJob.includes('contents: write') && !linuxVerifyJob.includes('environment: production'))
  assert.ok(linuxPublishJob.includes('environment: production') && linuxPublishJob.includes('contents: write'))
  assert.ok(linuxPublishJob.includes('test "$GITHUB_REF" = "refs/heads/$DEFAULT_BRANCH"') && linuxPublishJob.includes('ref: ${{ github.sha }}'))

  for (const [name, workflow] of [
    ['windows-cloud-build-test.yml', winCloudWorkflow],
    ['macos-arm64-cloud-build.yml', macArm64Workflow],
    ['macos-x64-cloud-build.yml', macX64Workflow],
  ]) {
    assert.match(workflow, /^permissions:\n {2}contents: read$/m, `${name} must declare read-only contents: read`)
    assert.ok(!workflow.includes('contents: write') && !workflow.includes('environment: production'))
    assert.ok(workflow.includes("github.ref == format('refs/heads/{0}', github.event.repository.default_branch)"), `${name} must guard default-branch dispatch`)
    assert.ok(workflow.includes('git merge-base --is-ancestor HEAD'), `${name} must enforce default-branch ancestry`)
    assert.ok(workflow.indexOf('git merge-base --is-ancestor HEAD') < workflow.indexOf('Set up pnpm'), `${name} ancestry guard must run before Set up pnpm`)
  }

  for (const [name, workflow] of [
    ['cross-platform-runtime-artifact-promotion.yml', promotionWorkflow],
    ['release-acceptance.yml', acceptanceWorkflow],
    ['append-linux-release.yml', appendLinuxWorkflow],
  ]) {
    const uses = [...workflow.matchAll(/^\s*uses:\s*(\S+)/gm)].map(m => m[1])
    assert.ok(uses.length > 0, `${name} must pin actions`)
    for (const action of uses) assert.match(action, /@[0-9a-f]{40}$/u, `${name} unpinned action: ${action}`)
  }

  assert.ok(!sharedPromotionScript.includes('verify-pagekin-acceptance'))
  assert.ok(!sharedPromotionScript.includes('acceptance-policy.json'))
  assert.ok(sharedPromotionScript.includes('workflow-run-attempt-artifact-id'))
})
