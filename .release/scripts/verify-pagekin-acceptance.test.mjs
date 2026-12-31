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
  renderReleaseDecisionCard,
  validateAcceptancePolicy,
  validateDecisionCard,
  verifyPagekinAcceptance,
} from './verify-pagekin-acceptance.mjs'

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
    if (indent <= 2) {
      end = i
      break
    }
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
    const filePath = path.join(dir, item.name)
    writeFileSync(filePath, item.bytes, 'utf8')
    const digest = sha256Hex(item.bytes)
    assetRecords.push({ name: item.name, size: Buffer.byteLength(item.bytes), sha256: digest })
    assetDigests[item.name] = digest
  }
  const qualifications = overrides.qualifications ?? [
    {
      platform: 'windows',
      runId: 1001,
      attempt: 1,
      artifactId: 2001,
      artifactName: 'qualified-windows',
      workflow: '.github/workflows/windows-cloud-build-test.yml',
      headSha: sha,
      status: 'completed',
      conclusion: 'success',
    },
    {
      platform: 'macos-arm64',
      runId: 1002,
      attempt: 1,
      artifactId: 2002,
      artifactName: 'qualified-macos-arm64',
      workflow: '.github/workflows/macos-arm64-cloud-build.yml',
      headSha: sha,
      status: 'completed',
      conclusion: 'success',
    },
    {
      platform: 'macos-x64',
      runId: 1003,
      attempt: 1,
      artifactId: 2003,
      artifactName: 'qualified-macos-x64',
      workflow: '.github/workflows/macos-x64-cloud-build.yml',
      headSha: sha,
      status: 'completed',
      conclusion: 'success',
    },
  ]
  const promotionPlan = overrides.promotionPlan ?? {
    schemaVersion: 1,
    expectedSha: sha,
    tag: 'v1.6.2',
    version: '1.6.2',
    qualifications,
    assets: assetRecords,
  }
  const acceptance = overrides.acceptance ?? {
    schemaVersion: 1,
    headSha: sha,
    verdict: 'PASS',
    workflow: '.github/workflows/release-acceptance.yml',
    runId: 3001,
    runAttempt: 1,
    evidence: {
      unresolvedBlockers: 0,
      externalRequestsState: 'CLEAR',
      forcedClose: 0,
      residualProcesses: 0,
      externalWrites: 0,
    },
    assetDigests,
    releaseSummary: {
      improvements: '修复长篇导入中断和审稿恢复体验。',
      knownIssues: [],
    },
  }
  const planPath = path.join(dir, 'promotion-plan.json')
  const acceptancePath = path.join(dir, 'acceptance-summary.json')
  const cardPath = path.join(dir, 'release-decision-card.md')
  writeFileSync(planPath, `${JSON.stringify(promotionPlan, null, 2)}\n`, 'utf8')
  if (overrides.writeAcceptance !== false) {
    writeFileSync(acceptancePath, `${JSON.stringify(acceptance, null, 2)}\n`, 'utf8')
  }
  return { dir, sha, planPath, acceptancePath, cardPath, promotionPlan, acceptance, assetRecords, assetDigests }
}

function runAdapterCli(args) {
  return spawnSync(process.execPath, [ADAPTER_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
}

registerTest('valid frozen SHA + all 3 qualifications + PASS acceptance + matching digests exit 0 and emit 6-field plain-Chinese decision card', () => {
  const fixture = createFixtureDir()
  try {
    const run = runAdapterCli([
      '--policy', POLICY_PATH,
      '--release-profile', RELEASE_PROFILE_PATH,
      '--expected-sha', fixture.sha,
      '--acceptance', fixture.acceptancePath,
      '--promotion-plan', fixture.planPath,
      '--assets-dir', fixture.dir,
      '--emit-decision-card', fixture.cardPath,
      '--json',
    ])
    assert.equal(run.status, EXIT_CODES.PASS, run.stderr || run.stdout)
    const result = JSON.parse(run.stdout)
    assert.equal(result.verdict, 'PASS')
    assert.equal(result.exitCode, 0)
    assert.deepEqual(result.reasons, [])
    assert.deepEqual(result.verifiedPlatforms, ['macos-arm64', 'macos-x64', 'windows'])
    assert.equal(result.verifiedAssets.length, 7)

    const card = readFileSync(fixture.cardPath, 'utf8')
    assert.match(card, /^### 需要决定：是否正式发布书童 v1\.6\.2/u)
    for (const heading of [
      '**要决定什么**',
      '**用户之前能做什么**',
      '**用户以后会得到或失去什么**',
      '**有哪些选择**',
      '**能否恢复**',
      '**不回复会怎样**',
    ]) {
      assert.ok(card.includes(heading), `Decision card missing heading: ${heading}`)
    }
    assert.ok(card.includes('<details>'))
    assert.ok(card.includes(fixture.sha))
    assert.ok(!card.split('<details>')[0].includes('allowPostDispatchIncompleteRetry'))
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

registerTest('missing any required platform qualification fails closed with exit 1', () => {
  for (const dropped of ['windows', 'macos-arm64', 'macos-x64']) {
    const fixture = createFixtureDir()
    try {
      fixture.promotionPlan.qualifications = fixture.promotionPlan.qualifications.filter(q => q.platform !== dropped)
      writeFileSync(fixture.planPath, `${JSON.stringify(fixture.promotionPlan, null, 2)}\n`, 'utf8')
      const run = runAdapterCli([
        '--policy', POLICY_PATH,
        '--expected-sha', fixture.sha,
        '--acceptance', fixture.acceptancePath,
        '--promotion-plan', fixture.planPath,
        '--assets-dir', fixture.dir,
        '--json',
      ])
      assert.equal(run.status, EXIT_CODES.FAIL, `Dropping ${dropped} must exit 1`)
      const result = JSON.parse(run.stdout)
      assert.equal(result.verdict, 'FAIL')
      assert.ok(result.reasons.includes(`MISSING_PLATFORM_QUALIFICATION:${dropped}`))
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true })
    }
  }
})

registerTest('missing independent acceptance evidence returns exit 2 UNVERIFIED and blocks card PASS claim', () => {
  const fixture = createFixtureDir({ writeAcceptance: false })
  try {
    const run = runAdapterCli([
      '--policy', POLICY_PATH,
      '--expected-sha', fixture.sha,
      '--acceptance', fixture.acceptancePath,
      '--promotion-plan', fixture.planPath,
      '--assets-dir', fixture.dir,
      '--emit-decision-card', fixture.cardPath,
      '--json',
    ])
    assert.equal(run.status, EXIT_CODES.UNVERIFIED)
    const result = JSON.parse(run.stdout)
    assert.equal(result.verdict, 'UNVERIFIED')
    assert.ok(result.reasons.includes('MISSING_ACCEPTANCE_EVIDENCE'))
    const card = readFileSync(fixture.cardPath, 'utf8')
    assert.ok(card.includes('不能展示检查通过'))
    assert.ok(card.includes('维持发布冻结'))
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

registerTest('changing frozen SHA after prior approval or evidence invalidates with exit 1 SHA_MISMATCH', () => {
  const fixture = createFixtureDir()
  try {
    const newSha = 'b'.repeat(40)
    const run = runAdapterCli([
      '--policy', POLICY_PATH,
      '--expected-sha', newSha,
      '--acceptance', fixture.acceptancePath,
      '--promotion-plan', fixture.planPath,
      '--assets-dir', fixture.dir,
      '--json',
    ])
    assert.equal(run.status, EXIT_CODES.FAIL)
    const result = JSON.parse(run.stdout)
    assert.equal(result.verdict, 'FAIL')
    assert.ok(result.reasons.includes('SHA_MISMATCH'))
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

registerTest('swapping installer bytes on disk or asset digest after acceptance fails with exit 1 ARTIFACT_DIGEST_MISMATCH', () => {
  const fixture = createFixtureDir()
  try {
    writeFileSync(path.join(fixture.dir, 'ai-novel-writer-setup-1.6.2.exe'), 'tampered-installer-payload', 'utf8')
    const diskSwap = runAdapterCli([
      '--policy', POLICY_PATH,
      '--expected-sha', fixture.sha,
      '--acceptance', fixture.acceptancePath,
      '--promotion-plan', fixture.planPath,
      '--assets-dir', fixture.dir,
      '--json',
    ])
    assert.equal(diskSwap.status, EXIT_CODES.FAIL)
    const diskResult = JSON.parse(diskSwap.stdout)
    assert.ok(diskResult.reasons.includes('ARTIFACT_DIGEST_MISMATCH'))

    writeFileSync(path.join(fixture.dir, 'ai-novel-writer-setup-1.6.2.exe'), 'win-installer-bytes-v1.6.2', 'utf8')
    fixture.acceptance.assetDigests['ai-novel-writer-setup-1.6.2.exe'] = 'f'.repeat(64)
    writeFileSync(fixture.acceptancePath, `${JSON.stringify(fixture.acceptance, null, 2)}\n`, 'utf8')
    const recordSwap = runAdapterCli([
      '--policy', POLICY_PATH,
      '--expected-sha', fixture.sha,
      '--acceptance', fixture.acceptancePath,
      '--promotion-plan', fixture.planPath,
      '--assets-dir', fixture.dir,
      '--json',
    ])
    assert.equal(recordSwap.status, EXIT_CODES.FAIL)
    const recordResult = JSON.parse(recordSwap.stdout)
    assert.ok(recordResult.reasons.includes('ARTIFACT_DIGEST_MISMATCH'))
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

registerTest('unresolved P0 blockers, forcedClose, residualProcesses, externalWrites, and UNKNOWN/DETECTED externalRequests all exit 1 FAIL', () => {
  const cases = [
    ['unresolved P0', acc => { acc.evidence.unresolvedBlockers = 1 }, 'UNRESOLVED_RELEASE_BLOCKERS'],
    ['forcedClose', acc => { acc.evidence.forcedClose = 1 }, 'FORCED_CLOSE_DETECTED'],
    ['residualProcesses', acc => { acc.evidence.residualProcesses = 2 }, 'RESIDUAL_PROCESSES_DETECTED'],
    ['externalWrites', acc => { acc.evidence.externalWrites = 1 }, 'EXTERNAL_WRITES_DETECTED'],
    ['UNKNOWN externalRequests', acc => { acc.evidence.externalRequestsState = 'UNKNOWN' }, 'EXTERNAL_REQUESTS_UNKNOWN'],
    ['DETECTED externalRequests', acc => { acc.evidence.externalRequestsState = 'DETECTED' }, 'EXTERNAL_REQUESTS_DETECTED'],
    ['verify-evidence object UNKNOWN', acc => {
      delete acc.evidence.externalRequestsState
      acc.evidence.externalRequests = { clear: 10, detected: 0, unknown: 1 }
    }, 'EXTERNAL_REQUESTS_UNKNOWN'],
  ]
  for (const [label, mutate, expectedCode] of cases) {
    const fixture = createFixtureDir()
    try {
      mutate(fixture.acceptance)
      writeFileSync(fixture.acceptancePath, `${JSON.stringify(fixture.acceptance, null, 2)}\n`, 'utf8')
      const run = runAdapterCli([
        '--policy', POLICY_PATH,
        '--expected-sha', fixture.sha,
        '--acceptance', fixture.acceptancePath,
        '--promotion-plan', fixture.planPath,
        '--assets-dir', fixture.dir,
        '--json',
      ])
      assert.equal(run.status, EXIT_CODES.FAIL, `${label} must fail with exit 1`)
      const result = JSON.parse(run.stdout)
      assert.equal(result.verdict, 'FAIL')
      assert.ok(result.reasons.includes(expectedCode), `${label} expected ${expectedCode}, got ${result.reasons.join(', ')}`)
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true })
    }
  }
})

registerTest('disallowed bypass flags and technical decision-card titles are rejected fail-closed', () => {
  const fixture = createFixtureDir()
  try {
    const bypass = runAdapterCli([
      '--policy', POLICY_PATH,
      '--expected-sha', fixture.sha,
      '--acceptance', fixture.acceptancePath,
      '--promotion-plan', fixture.planPath,
      '--assets-dir', fixture.dir,
      '--skip-acceptance',
      '--json',
    ])
    assert.equal(bypass.status, EXIT_CODES.FAIL)
    const result = JSON.parse(bypass.stdout)
    assert.ok(result.reasons.includes('DISALLOWED_BYPASS_FLAG:--skip-acceptance'))
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }

  const policy = loadAcceptancePolicy(POLICY_PATH)
  assert.throws(() => validateDecisionCard({
    whatToDecide: '是否批准架构升级与大规模重构？',
    beforeExperience: 'a',
    afterGainOrLoss: 'b',
    options: ['A'],
    reversibility: 'c',
    ifNoReply: 'd',
  }, policy), /FORBIDDEN_TECHNICAL_DECISION_TITLE/u)
})

registerTest('build-summary CLI assembles SHA-bound PASS and UNVERIFIED acceptance summaries compatible with verify-evidence.mjs', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pagekin-summary-'))
  try {
    const sha = 'c'.repeat(40)
    const evidenceReportPath = path.join(dir, 'evidence-report.json')
    const outPass = path.join(dir, 'summary-pass.json')
    const outUnverified = path.join(dir, 'summary-unverified.json')
    const cardPath = path.join(dir, 'card.md')

    writeFileSync(evidenceReportPath, JSON.stringify({
      schemaVersion: 1,
      verdict: 'PASS',
      exitCode: 0,
      headSha: sha,
      coverage: { expected: 10, passed: 10, ratio: 1 },
      failed: [],
      forced: [],
      unverified: [],
      externalRequests: { clear: 10, detected: 0, unknown: 0 },
    }), 'utf8')

    const passRun = runAdapterCli([
      'build-summary',
      '--policy', POLICY_PATH,
      '--expected-sha', sha,
      '--evidence-report', evidenceReportPath,
      '--output', outPass,
      '--check', 'productContracts=pass',
      '--check', 'evidenceTests=pass',
      '--check', 'acceptanceAdapterTests=pass',
      '--emit-decision-card', cardPath,
      '--json',
    ])
    assert.equal(passRun.status, EXIT_CODES.PASS, passRun.stderr || passRun.stdout)
    const passSummary = JSON.parse(readFileSync(outPass, 'utf8'))
    assert.equal(passSummary.verdict, 'PASS')
    assert.equal(passSummary.headSha, sha)
    assert.equal(passSummary.evidence.externalRequestsState, 'CLEAR')

    const unverifiedRun = runAdapterCli([
      'build-summary',
      '--policy', POLICY_PATH,
      '--expected-sha', sha,
      '--output', outUnverified,
      '--check', 'productContracts=pass',
      '--json',
    ])
    assert.equal(unverifiedRun.status, EXIT_CODES.UNVERIFIED)
    const unverifiedSummary = JSON.parse(readFileSync(outUnverified, 'utf8'))
    assert.equal(unverifiedSummary.verdict, 'UNVERIFIED')
    assert.ok(unverifiedSummary.reasons.includes('MISSING_EVIDENCE_BUNDLE'))

    const directSummary = buildAcceptanceSummary({ expectedSha: sha, checks: { productContracts: true } })
    const policy = loadAcceptancePolicy(POLICY_PATH)
    const directVerdict = verifyPagekinAcceptance({
      expectedSha: sha,
      policy,
      acceptance: directSummary,
      requireQualifications: false,
      requireAssetDigests: false,
    })
    assert.equal(directVerdict.verdict, 'UNVERIFIED')
    const rendered = renderReleaseDecisionCard({ result: directVerdict, policy, acceptance: directSummary })
    assert.ok(rendered.includes('不能展示检查通过'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

registerTest('acceptance policy matches release-profile.json platform contract', () => {
  const policy = loadAcceptancePolicy(POLICY_PATH)
  const releaseProfile = JSON.parse(readFileSync(RELEASE_PROFILE_PATH, 'utf8'))
  const validation = validateAcceptancePolicy(policy, releaseProfile)
  assert.equal(validation.valid, true, validation.errors.join(', '))
  assert.equal(policy.protectedEnvironment, 'production')
  assert.deepEqual(Object.keys(policy.requiredPlatforms).sort(), ['macos-arm64', 'macos-x64', 'windows'])
})

registerTest('workflow static contracts enforce privilege separation, production environment gate, acceptance verification, and untouched shared promotion script', () => {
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
  assert.ok(!planJob.includes('contents: write'))
  assert.ok(!planJob.includes('environment: production'))
  assert.ok(planJob.includes('actions: read'))
  assert.ok(planJob.includes('contents: read'))
  assert.ok(planJob.includes('node .release/scripts/verify-pagekin-acceptance.mjs'))
  assert.ok(planJob.includes('--emit-decision-card'))
  assert.ok(planJob.includes('GITHUB_STEP_SUMMARY'))
  assert.ok(planJob.includes('test "$GITHUB_REF" = "refs/heads/$DEFAULT_BRANCH"'))

  assert.ok(publishJob.includes('environment: production'))
  assert.ok(publishJob.includes('contents: write'))
  assert.ok(publishJob.includes('test "$GITHUB_REF" = "refs/heads/$DEFAULT_BRANCH"'))
  assert.ok(publishJob.includes('ref: ${{ github.sha }}'))
  assert.ok(publishJob.includes('persist-credentials: false'))
  assert.ok(publishJob.includes('node .release/scripts/verify-pagekin-acceptance.mjs'))
  assert.ok(publishJob.indexOf('verify-pagekin-acceptance.mjs') < publishJob.indexOf('github-desktop-promotion.mjs publish'))
  assert.ok(!/(?:electron-builder|pnpm run build|vite build|build:win|build:mac)/u.test(publishJob))

  assert.ok(!cleanupJob.includes('contents: write'))
  assert.ok(!cleanupJob.includes('environment: production'))

  assert.ok(acceptanceWorkflow.includes('workflow_dispatch:'))
  assert.ok(acceptanceWorkflow.includes('workflow_call:'))
  assert.ok(!acceptanceWorkflow.includes('contents: write'))
  assert.ok(!acceptanceWorkflow.includes('environment: production'))
  assert.ok(acceptanceWorkflow.includes('contents: read'))
  assert.ok(acceptanceWorkflow.includes('actions: read'))
  assert.ok(acceptanceWorkflow.includes('node scripts/quality/run-product-contracts.mjs'))
  assert.ok(acceptanceWorkflow.includes('node --test test/evidence/*.test.mjs'))
  assert.ok(acceptanceWorkflow.includes('node --test .release/scripts/verify-pagekin-acceptance.test.mjs'))
  assert.ok(acceptanceWorkflow.includes('scripts/evidence/verify-evidence.mjs'))
  assert.ok(acceptanceWorkflow.includes('release-acceptance-${{ inputs.target_sha }}'))
  assert.ok(acceptanceWorkflow.includes('GITHUB_STEP_SUMMARY'))
  assert.ok(!/\b(?:gh\s+release|git\s+push|git\s+tag)\b/u.test(acceptanceWorkflow))

  const linuxVerifyJob = extractJobBlock(appendLinuxWorkflow, 'verify')
  const linuxPublishJob = extractJobBlock(appendLinuxWorkflow, 'publish')
  assert.match(appendLinuxWorkflow, /^permissions: \{\}$/m)
  assert.ok(!linuxVerifyJob.includes('contents: write'))
  assert.ok(!linuxVerifyJob.includes('environment: production'))
  assert.ok(linuxPublishJob.includes('environment: production'))
  assert.ok(linuxPublishJob.includes('contents: write'))
  assert.ok(linuxPublishJob.includes('test "$GITHUB_REF" = "refs/heads/$DEFAULT_BRANCH"'))
  assert.ok(linuxPublishJob.includes('ref: ${{ github.sha }}'))

  for (const [name, workflow] of [
    ['windows-cloud-build-test.yml', winCloudWorkflow],
    ['macos-arm64-cloud-build.yml', macArm64Workflow],
    ['macos-x64-cloud-build.yml', macX64Workflow],
  ]) {
    assert.match(workflow, /^permissions:\n {2}contents: read$/m, `${name} must declare read-only contents: read`)
    assert.ok(!workflow.includes('contents: write'), `${name} must not declare contents: write`)
    assert.ok(!workflow.includes('environment: production'), `${name} must not access production environment`)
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
