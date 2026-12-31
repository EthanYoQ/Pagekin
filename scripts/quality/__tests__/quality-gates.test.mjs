import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..')
const SCOPE_SCRIPT = path.join(REPO_ROOT, 'scripts/quality/check-change-scope.mjs')
const CONTRACT_CHANGES_SCRIPT = path.join(REPO_ROOT, 'scripts/quality/check-contract-changes.mjs')
const RUN_CONTRACTS_SCRIPT = path.join(REPO_ROOT, 'scripts/quality/run-product-contracts.mjs')
const SCHEMA_SRC = path.join(REPO_ROOT, 'contracts/product/schema.json')

function runNode(scriptPath, args = [], options = {}) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    input: options.input,
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(result.error, undefined)
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

function writeFile(root, relPath, content) {
  const fullPath = path.join(root, relPath)
  mkdirSync(path.dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`, 'utf8')
}

function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

function initTempGitRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'quality-gates-test-'))
  const git = (...args) => {
    const res = spawnSync(
      'git',
      ['-c', 'user.name=Quality Gate Test', '-c', 'user.email=quality@example.invalid', ...args],
      { cwd: dir, encoding: 'utf8' },
    )
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }
  git('init', '-q', '-b', 'master')
  return { dir, git, cleanup: () => removeDir(dir) }
}

function sampleContract(overrides = {}) {
  return {
    id: 'import-recovery',
    version: 1,
    sourceIssues: [1615, 1618],
    promise: '长篇小说导入遇到输出超长时，保留自动拆分恢复能力',
    must: [
      {
        id: 'multi-chapter-split',
        given: '一次导入多个章节，模型返回输出超长',
        expect: '自动缩小批次继续处理',
        testId: 'import.multi-chapter-split',
      },
    ],
    mustNot: [
      {
        id: 'duplicate-dispatch',
        expect: '不得无预算重复发送相同请求',
        testId: 'import.no-duplicate-dispatch',
      },
    ],
    ...overrides,
  }
}

function validMigrationManifest(overrides = {}) {
  return {
    reason: 'Migrate contract assertions to stable public adapter boundary.',
    oldDefects: 'Previous assertion relied on private store hook removed in refactor.',
    equivalenceProof: 'Both old and new assertions verify batch shrinkage and zero duplicate dispatch.',
    negativeControlReplay: 'Replayed commit bf6a66e83 failure variant; new test fails as expected.',
    independentReview: 'Codex CLI independent review confirmed no capability reduction.',
    userCapabilityDecreased: false,
    ...overrides,
  }
}

function validDecisionCard(overrides = {}) {
  return {
    decision: '是否取消长篇小说导入时的自动拆分？',
    beforeExperience: '一次导入内容太长时，书童会自动拆成小批次继续处理。',
    afterImpact: '导入长篇小说的用户需要手动调整参数后重新导入。',
    options: [
      'A. 保留自动拆分并修复重复请求（推荐）',
      'B. 取消自动拆分并接受导入体验下降',
    ],
    reversibility: '可逆，后续版本可重新启用自动拆分。',
    defaultIfNoReply: '保留现有自动拆分能力，继续寻找技术方案。',
    ...overrides,
  }
}

describe('check-change-scope.mjs', () => {
  it('blocks a 9,000-line handwritten business PR and explains how to split', () => {
    const numstat = [
      '5000\t4000\telectron/services/main-generation-owner.ts',
    ].join('\n')
    const res = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: numstat })
    assert.equal(res.status, 1)
    const body = JSON.parse(res.stdout)
    assert.equal(body.status, 'BLOCK')
    assert.equal(body.handwrittenLines, 9000)
    assert.ok(body.reasons.some(reason => reason.includes('1500') && reason.includes('Split')))
  })

  it('passes a small PR under 800 lines and warns between 801 and 1500 lines', () => {
    const small = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], {
      input: '120\t30\tsrc/components/editor/EditorToolbar.tsx\n400\t200\tsrc/components/editor/__tests__/toolbar.test.ts\n',
    })
    assert.equal(small.status, 0)
    const smallBody = JSON.parse(small.stdout)
    assert.equal(smallBody.status, 'PASS')
    assert.equal(smallBody.handwrittenLines, 150)
    assert.equal(smallBody.testLines, 600)

    const highRisk = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], {
      input: '600\t350\tsrc/components/editor/EditorToolbar.tsx\n',
    })
    assert.equal(highRisk.status, 0)
    const highRiskBody = JSON.parse(highRisk.stdout)
    assert.equal(highRiskBody.status, 'WARN')
    assert.equal(highRiskBody.handwrittenLines, 950)
  })

  it('allows an over-1500-line PR with a verified commit-bound mechanical exception and blocks stale or incomplete exceptions', () => {
    const temp = mkdtempSync(path.join(tmpdir(), 'scope-exc-'))
    try {
      const headSha = 'a'.repeat(40)
      const validFile = path.join(temp, 'valid-exc.json')
      writeFileSync(validFile, JSON.stringify({
        type: 'mechanical-rename',
        boundCommit: headSha,
        splitCounterexample: 'Symbol rename spans exported IPC types and callers atomically.',
        independentReview: 'Independent reviewer verified AST-only rename with zero behavior change.',
        behaviorComparison: 'Full unit and contract tests identical before and after rename.',
        rollbackPlan: 'Single git revert restores previous symbol names cleanly.',
      }))
      const numstat = '1200\t1200\telectron/services/main-generation-owner.ts\n'
      const passRes = runNode(SCOPE_SCRIPT, [
        '--numstat-stdin',
        '--exception-file', validFile,
        '--head-sha', headSha,
        '--json',
      ], { input: numstat })
      assert.equal(passRes.status, 0)
      const passBody = JSON.parse(passRes.stdout)
      assert.equal(passBody.status, 'PASS')
      assert.equal(passBody.mechanicalExceptionVerified, true)

      const staleRes = runNode(SCOPE_SCRIPT, [
        '--numstat-stdin',
        '--exception-file', validFile,
        '--head-sha', 'b'.repeat(40),
        '--json',
      ], { input: numstat })
      assert.equal(staleRes.status, 1)
      const staleBody = JSON.parse(staleRes.stdout)
      assert.equal(staleBody.status, 'BLOCK')
      assert.ok(staleBody.reasons.some(reason => reason.includes('boundCommit')))
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('blocks PRs touching more than 3 independent business domains and passes 3 domains', () => {
    const threeDomains = [
      '20\t5\tsrc/components/editor/a.ts',
      '20\t5\tsrc/components/characters/b.ts',
      '20\t5\tsrc/components/settings/c.ts',
    ].join('\n')
    const okRes = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: threeDomains })
    assert.equal(okRes.status, 0)
    assert.equal(JSON.parse(okRes.stdout).affectedDomains.length, 3)

    const fourDomains = `${threeDomains}\n20\t5\telectron/security/d.ts\n`
    const blockRes = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: fourDomains })
    assert.equal(blockRes.status, 1)
    const blockBody = JSON.parse(blockRes.stdout)
    assert.equal(blockBody.status, 'BLOCK')
    assert.equal(blockBody.affectedDomains.length, 4)
    assert.ok(blockBody.reasons.some(reason => reason.includes('business domains')))
  })

  it('blocks simultaneous product implementation and protected contract/gate edits unless verified migration manifest exists', () => {
    const numstat = [
      '30\t10\tsrc/components/editor/a.ts',
      '5\t2\tcontracts/product/import-recovery.json',
    ].join('\n')
    const blocked = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: numstat })
    assert.equal(blocked.status, 1)
    const blockedBody = JSON.parse(blocked.stdout)
    assert.equal(blockedBody.status, 'BLOCK')
    assert.ok(blockedBody.reasons.some(reason => reason.includes('simultaneously modifies product implementation')))

    const temp = mkdtempSync(path.join(tmpdir(), 'scope-mig-'))
    try {
      const migFile = path.join(temp, 'migration.json')
      writeFileSync(migFile, JSON.stringify(validMigrationManifest()))
      const allowed = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--migration-file', migFile, '--json'], { input: numstat })
      assert.equal(allowed.status, 0)
      assert.equal(JSON.parse(allowed.stdout).migrationManifestVerified, true)
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('tracks generated/resource/docs/i18n lines, binary files, and renames out of protected paths separately', () => {
    const numstat = [
      '5000\t3000\tpnpm-lock.yaml',
      '900\t100\tsrc/i18n/zh-CN.ts',
      '-\t-\tpublic/icon.png',
      '10\t5\tcontracts/product/import-recovery.json => docs/old-contract.json',
      '15\t5\telectron/services/import-parser.ts',
    ].join('\n')
    const res = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: numstat })
    assert.equal(res.status, 1)
    const body = JSON.parse(res.stdout)
    assert.equal(body.generatedOrResourceLines, 9000)
    assert.deepEqual(body.binaryFiles, ['public/icon.png'])
    assert.ok(body.touchedContractAndGatePaths.includes('contracts/product/import-recovery.json'))
    assert.ok(body.touchedProductImplPaths.includes('electron/services/import-parser.ts'))
  })

  it('verifies commit-bound in-repo mechanical exception commit in real git repo', () => {
    const repo = initTempGitRepo()
    try {
      writeFile(repo.dir, 'src/components/editor/a.ts', 'export const a = 1\n')
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'base')
      repo.git('tag', 'base')

      writeFile(repo.dir, 'src/components/editor/a.ts', `${Array.from({ length: 1600 }, (_, i) => `export const v${i} = ${i}`).join('\n')}\n`)
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'big mechanical change')
      const codeCommit = repo.git('rev-parse', 'HEAD')

      writeFile(repo.dir, '.quality-exception.json', {
        type: 'reproducible-codegen',
        boundCommit: codeCommit,
        splitCounterexample: 'Generated parser table must match single grammar snapshot.',
        independentReview: 'Independent review confirmed generated output matches grammar.',
        behaviorComparison: 'Zero behavior regressions across grammar tests.',
        rollbackPlan: 'Revert both commits cleanly.',
      })
      repo.git('add', '.quality-exception.json')
      repo.git('commit', '-q', '-m', 'add commit-bound exception')

      const passRes = runNode(SCOPE_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(passRes.status, 0)
      assert.equal(JSON.parse(passRes.stdout).mechanicalExceptionVerified, true)

      writeFile(repo.dir, 'src/components/editor/extra.ts', 'export const extra = 1\n')
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'sneak extra code after exception')

      const expiredRes = runNode(SCOPE_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(expiredRes.status, 1)
      assert.equal(JSON.parse(expiredRes.stdout).status, 'BLOCK')
    } finally {
      repo.cleanup()
    }
  })
})

describe('check-contract-changes.mjs', () => {
  it('allows purely additive new contracts and additive clauses', () => {
    const repo = initTempGitRepo()
    try {
      writeFile(repo.dir, 'contracts/product/schema.json', JSON.parse(spawnSync(process.execPath, ['-e', `console.log(require('fs').readFileSync(${JSON.stringify(SCHEMA_SRC)}, 'utf8'))`], { encoding: 'utf8' }).stdout))
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'base')
      repo.git('tag', 'base')

      writeFile(repo.dir, 'contracts/product/import-recovery.json', sampleContract())
      writeFile(repo.dir, 'test/product-contracts/import-recovery.test.ts', "it('[import.multi-chapter-split]', () => {})\nit('[import.no-duplicate-dispatch]', () => {})\n")
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'add first contract')

      const addNew = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(addNew.status, 0)
      assert.equal(JSON.parse(addNew.stdout).status, 'PASS')

      repo.git('tag', 'with-contract')
      const strengthened = sampleContract({
        must: [
          ...sampleContract().must,
          {
            id: 'single-chapter-recovery',
            given: '单章仍然超长',
            expect: '提供恢复操作',
            testId: 'import.single-chapter-recovery',
          },
        ],
      })
      writeFile(repo.dir, 'contracts/product/import-recovery.json', strengthened)
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'add stricter clause')

      const addClause = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'with-contract', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(addClause.status, 0)
      assert.equal(JSON.parse(addClause.stdout).status, 'PASS')
    } finally {
      repo.cleanup()
    }
  })

  it('blocks removing or weakening a must/mustNot clause or testId and blocks modifying protected tests with src edits', () => {
    const repo = initTempGitRepo()
    try {
      writeFile(repo.dir, 'contracts/product/import-recovery.json', sampleContract())
      writeFile(repo.dir, 'test/product-contracts/import-recovery.test.ts', "it('[import.multi-chapter-split]', () => {})\nit('[import.no-duplicate-dispatch]', () => {})\n")
      writeFile(repo.dir, 'src/components/editor/a.ts', 'export const a = 1\n')
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'base')
      repo.git('tag', 'base')

      const droppedMust = sampleContract({ must: [] })
      writeFile(repo.dir, 'contracts/product/import-recovery.json', droppedMust)
      repo.git('commit', '-q', '-am', 'remove must clause')
      const dropRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(dropRes.status, 1)
      assert.ok(JSON.parse(dropRes.stdout).violations.some(v => v.includes('removed "must" clause "multi-chapter-split"')))

      repo.git('reset', '--hard', 'base')
      const changedTestId = sampleContract({
        must: [{ ...sampleContract().must[0], testId: 'import.renamed-split' }],
      })
      writeFile(repo.dir, 'contracts/product/import-recovery.json', changedTestId)
      repo.git('commit', '-q', '-am', 'rename testId')
      const renameIdRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(renameIdRes.status, 1)
      assert.ok(JSON.parse(renameIdRes.stdout).violations.some(v => v.includes('changed testId')))

      repo.git('reset', '--hard', 'base')
      writeFile(repo.dir, 'test/product-contracts/import-recovery.test.ts', "it.skip('[import.multi-chapter-split]', () => {})\nit('[import.no-duplicate-dispatch]', () => {})\n")
      repo.git('commit', '-q', '-am', 'skip contract test')
      const skipRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(skipRes.status, 1)
      assert.ok(JSON.parse(skipRes.stdout).violations.some(v => v.includes('.skip')))

      repo.git('reset', '--hard', 'base')
      writeFile(repo.dir, 'src/components/editor/a.ts', 'export const a = 2\n')
      writeFile(repo.dir, 'test/product-contracts/import-recovery.test.ts', "it('[import.multi-chapter-split]', () => {})\nit('[import.no-duplicate-dispatch]', () => {})\nexport const helper = 1\n")
      repo.git('commit', '-q', '-am', 'edit src and protected test together')
      const mixedRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(mixedRes.status, 1)
      assert.ok(JSON.parse(mixedRes.stdout).violations.some(v => v.includes('alongside product implementation')))
    } finally {
      repo.cleanup()
    }
  })

  it('requires complete migration manifest and 6-field decision card when user capability decreases', () => {
    const repo = initTempGitRepo()
    try {
      writeFile(repo.dir, 'contracts/product/import-recovery.json', sampleContract())
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'base')
      repo.git('tag', 'base')

      writeFile(repo.dir, 'contracts/product/import-recovery.json', sampleContract({ must: [] }))
      writeFile(repo.dir, 'contracts/product/migration.json', validMigrationManifest({ userCapabilityDecreased: true }))
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'capability decrease without decision card')

      const missingCard = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(missingCard.status, 1)
      assert.ok(JSON.parse(missingCard.stdout).violations.some(v => v.includes('maintainerDecisionCard')))

      writeFile(repo.dir, 'contracts/product/migration.json', validMigrationManifest({
        userCapabilityDecreased: true,
        maintainerDecisionCard: validDecisionCard(),
      }))
      repo.git('commit', '-q', '-am', 'add 6-field decision card')

      const withCard = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(withCard.status, 0)
      const body = JSON.parse(withCard.stdout)
      assert.equal(body.status, 'PASS')
      assert.equal(body.migrationManifestVerified, true)
      assert.equal(body.capabilityDecreased, true)
    } finally {
      repo.cleanup()
    }
  })
})

describe('run-product-contracts.mjs', () => {
  it('passes cleanly when 0 contracts are registered', () => {
    const temp = mkdtempSync(path.join(tmpdir(), 'contracts-empty-'))
    try {
      writeFile(temp, 'contracts/product/schema.json', { type: 'object' })
      const res = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(res.status, 0)
      const body = JSON.parse(res.stdout)
      assert.equal(body.status, 'PASS')
      assert.equal(body.contractCount, 0)
      assert.equal(body.message, '0 contracts registered')
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('passes when all registered testIds execute once and pass, and fails on missing, skipped, duplicated, or failed testIds', () => {
    const temp = mkdtempSync(path.join(tmpdir(), 'contracts-run-'))
    try {
      writeFile(temp, 'contracts/product/schema.json', { type: 'object' })
      writeFile(temp, 'contracts/product/import-recovery.json', sampleContract())

      const writeReport = (name, report) => {
        const rel = `reports/${name}.json`
        writeFile(temp, rel, report)
        return rel
      }

      const allPassedReport = writeReport('pass', {
        success: true,
        testResults: [{
          name: 'test/product-contracts/import-recovery.test.ts',
          assertionResults: [
            { fullName: 'import [import.multi-chapter-split] shrinks batch', title: '[import.multi-chapter-split] shrinks batch', status: 'passed' },
            { fullName: 'import [import.no-duplicate-dispatch] avoids duplicate calls', title: '[import.no-duplicate-dispatch] avoids duplicate calls', status: 'passed' },
          ],
        }],
      })
      const passRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', allPassedReport, '--json'])
      assert.equal(passRes.status, 0)
      assert.equal(JSON.parse(passRes.stdout).status, 'PASS')

      const missingReport = writeReport('missing', {
        success: true,
        testResults: [{
          name: 'test/product-contracts/import-recovery.test.ts',
          assertionResults: [
            { fullName: '[import.multi-chapter-split]', title: '[import.multi-chapter-split]', status: 'passed' },
          ],
        }],
      })
      const missingRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', missingReport, '--json'])
      assert.equal(missingRes.status, 1)
      assert.ok(JSON.parse(missingRes.stdout).errors.some(e => e.includes('Missing contract testIds') && e.includes('import.no-duplicate-dispatch')))

      const skippedReport = writeReport('skipped', {
        success: true,
        testResults: [{
          name: 'test/product-contracts/import-recovery.test.ts',
          assertionResults: [
            { fullName: '[import.multi-chapter-split]', title: '[import.multi-chapter-split]', status: 'pending' },
            { fullName: '[import.no-duplicate-dispatch]', title: '[import.no-duplicate-dispatch]', status: 'passed' },
          ],
        }],
      })
      const skippedRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', skippedReport, '--json'])
      assert.equal(skippedRes.status, 1)
      assert.ok(JSON.parse(skippedRes.stdout).errors.some(e => e.includes('Failed or skipped') && e.includes('pending')))

      const failedReport = writeReport('failed', {
        success: false,
        testResults: [{
          name: 'test/product-contracts/import-recovery.test.ts',
          assertionResults: [
            { fullName: '[import.multi-chapter-split]', title: '[import.multi-chapter-split]', status: 'failed' },
            { fullName: '[import.no-duplicate-dispatch]', title: '[import.no-duplicate-dispatch]', status: 'passed' },
          ],
        }],
      })
      const failedRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', failedReport, '--json'])
      assert.equal(failedRes.status, 1)
      assert.ok(JSON.parse(failedRes.stdout).errors.some(e => e.includes('Failed or skipped') && e.includes('failed')))

      const duplicateExecReport = writeReport('dup-exec', {
        success: true,
        testResults: [{
          name: 'test/product-contracts/import-recovery.test.ts',
          assertionResults: [
            { fullName: '[import.multi-chapter-split] case 1', title: '[import.multi-chapter-split] case 1', status: 'passed' },
            { fullName: '[import.multi-chapter-split] case 2', title: '[import.multi-chapter-split] case 2', status: 'passed' },
            { fullName: '[import.no-duplicate-dispatch]', title: '[import.no-duplicate-dispatch]', status: 'passed' },
          ],
        }],
      })
      const dupExecRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', duplicateExecReport, '--json'])
      assert.equal(dupExecRes.status, 1)
      assert.ok(JSON.parse(dupExecRes.stdout).errors.some(e => e.includes('Duplicate executed contract testIds')))

      writeFile(temp, 'contracts/product/second-contract.json', sampleContract({ id: 'second-contract' }))
      const dupRegRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', allPassedReport, '--json'])
      assert.equal(dupRegRes.status, 1)
      assert.ok(JSON.parse(dupRegRes.stdout).errors.some(e => e.includes('duplicate testId')))
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('rejects contracts that violate schema constraints', () => {
    const temp = mkdtempSync(path.join(tmpdir(), 'contracts-schema-'))
    try {
      writeFile(temp, 'contracts/product/schema.json', { type: 'object' })
      writeFile(temp, 'contracts/product/broken-contract.json', {
        id: 'broken-contract',
        version: 1,
        sourceIssues: [],
        promise: '',
        must: [],
        mustNot: [],
        unexpectedField: true,
      })
      const res = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(res.status, 1)
      const body = JSON.parse(res.stdout)
      assert.equal(body.status, 'FAIL')
      assert.ok(body.errors.some(e => e.includes('Unexpected top-level property')))
      assert.ok(body.errors.some(e => e.includes('sourceIssues')))
      assert.ok(body.errors.some(e => e.includes('at least one clause')))
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
})
