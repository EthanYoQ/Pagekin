import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..')
const SCOPE_SCRIPT = path.join(REPO_ROOT, 'scripts/quality/check-change-scope.mjs')
const CONTRACT_CHANGES_SCRIPT = path.join(REPO_ROOT, 'scripts/quality/check-contract-changes.mjs')
const RUN_CONTRACTS_SCRIPT = path.join(REPO_ROOT, 'scripts/quality/run-product-contracts.mjs')
const REAL_SCHEMA = JSON.parse(readFileSync(path.join(REPO_ROOT, 'contracts/product/schema.json'), 'utf8'))

function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

const NULL_GIT_CONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null'
const ISOLATED_GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: NULL_GIT_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }

function runNode(scriptPath, args = [], options = {}) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    input: options.input,
    env: options.env ? { ...ISOLATED_GIT_ENV, ...options.env } : ISOLATED_GIT_ENV,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  assert.equal(result.error, undefined)
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function writeFile(root, relPath, content) {
  const fullPath = path.join(root, relPath)
  mkdirSync(path.dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`, 'utf8')
}

function initTempGitRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'quality-gates-test-'))
  const git = (...args) => {
    const res = spawnSync(
      'git',
      ['-c', 'user.name=Quality Gate Test', '-c', 'user.email=quality@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args],
      { cwd: dir, encoding: 'utf8', env: ISOLATED_GIT_ENV },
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
    boundBaseCommit: '0'.repeat(40),
    affectedPaths: ['contracts/product/import-recovery.json'],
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
    const res = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: '5000\t4000\telectron/services/main-generation-owner.ts\n' })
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

    const highRisk = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: '600\t350\tsrc/components/editor/EditorToolbar.tsx\n' })
    assert.equal(highRisk.status, 0)
    assert.equal(JSON.parse(highRisk.stdout).status, 'WARN')
  })

  it('downgrades pure non-product cleanup deletions over 1500 lines to high-risk WARN while blocking product, protected, binary, rename, and boundary violations', () => {
    const policy = JSON.parse(readFileSync(path.join(REPO_ROOT, 'scripts/quality/change-policy.json'), 'utf8'))
    const baseCleanup = [
      '0\t1200\t.release/scripts/obsolete-gate.mjs',
      '0\t600\t.github/workflows/obsolete-gate.yml',
      '12\t15\tscripts/obsolete-helper.mjs',
    ].join('\n')

    const cleanup = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: baseCleanup })
    assert.equal(cleanup.status, 0)
    const cleanupBody = JSON.parse(cleanup.stdout)
    assert.equal(cleanupBody.status, 'WARN')
    assert.equal(cleanupBody.cleanupDeletionDowngraded, true)
    assert.equal(cleanupBody.handwrittenAdded, 12)
    assert.equal(cleanupBody.handwrittenDeleted, 1815)
    assert.ok(cleanupBody.warnings.some(warning => warning.includes('independent review')))

    const atLimit1500 = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: '0\t1500\t.release/scripts/obsolete-gate.mjs\n' })
    assert.equal(atLimit1500.status, 0)
    const body1500 = JSON.parse(atLimit1500.stdout)
    assert.equal(body1500.status, 'WARN')
    assert.equal(body1500.cleanupDeletionDowngraded, false)

    const atLimit1501 = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: '0\t1501\t.release/scripts/obsolete-gate.mjs\n' })
    assert.equal(atLimit1501.status, 0)
    const body1501 = JSON.parse(atLimit1501.stdout)
    assert.equal(body1501.status, 'WARN')
    assert.equal(body1501.cleanupDeletionDowngraded, true)

    const added100 = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: '100\t1600\tscripts/obsolete-tool.mjs\n' })
    assert.equal(added100.status, 0)
    assert.equal(JSON.parse(added100.stdout).cleanupDeletionDowngraded, true)

    const added101 = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: '101\t1600\tscripts/obsolete-tool.mjs\n' })
    assert.equal(added101.status, 1)
    assert.equal(JSON.parse(added101.stdout).status, 'BLOCK')

    const blockedMixes = [
      '0\t1\tsrc/main.ts',
      '0\t1\telectron/main.ts',
      '0\t1\telectron/controllers/__tests__/app-data-controller.test.ts',
      '0\t1\tsrc/i18n/messages/en-US.ts',
      '-\t-\tsrc/x.png',
      '-\t-\tpublic/icon.png',
      '1\t0\tcontracts/product/migration.json',
    ]
    for (const protectedPath of policy.protectedPaths) {
      const sample = protectedPath.endsWith('/') ? `${protectedPath}sample.mjs` : protectedPath
      blockedMixes.push(`0\t1\t${sample}`)
    }
    for (const extraLine of blockedMixes) {
      const res = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: `${baseCleanup}\n${extraLine}\n` })
      assert.equal(res.status, 1, `Expected BLOCK when mixing: ${extraLine}`)
      const body = JSON.parse(res.stdout)
      assert.equal(body.status, 'BLOCK')
      assert.equal(body.cleanupDeletionDowngraded, false)
    }

    const renameOutOfProtected = ['0\t1600\t.release/scripts/obsolete-gate.mjs', '0\t1\t', 'scripts/quality/change-policy.json', 'scripts/tmp-policy.json', ''].join('\u0000')
    assert.equal(runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: renameOutOfProtected }).status, 1)

    const renameIntoProtected = ['0\t1600\t.release/scripts/obsolete-gate.mjs', '0\t1\t', 'scripts/tmp-policy.json', 'scripts/quality/change-policy.json', ''].join('\u0000')
    assert.equal(runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: renameIntoProtected }).status, 1)
  })

  it('allows an over-1500-line PR with a verified commit-bound mechanical exception and blocks stale exceptions', () => {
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
      const passRes = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--exception-file', validFile, '--head-sha', headSha, '--json'], { input: numstat })
      assert.equal(passRes.status, 0)
      assert.equal(JSON.parse(passRes.stdout).mechanicalExceptionVerified, true)

      const staleRes = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--exception-file', validFile, '--head-sha', 'b'.repeat(40), '--json'], { input: numstat })
      assert.equal(staleRes.status, 1)
      assert.ok(JSON.parse(staleRes.stdout).reasons.some(reason => reason.includes('boundCommit')))

      const missingCommitRes = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--exception-file', validFile, '--json'], { input: numstat })
      assert.equal(missingCommitRes.status, 1)
      assert.ok(JSON.parse(missingCommitRes.stdout).reasons.some(reason => reason.includes('expected commit SHA')))

      const migFile = path.join(temp, 'mig.json')
      writeFileSync(migFile, JSON.stringify(validMigrationManifest({
        boundBaseCommit: headSha,
        affectedPaths: ['contracts/product/import-recovery.json'],
      })))
      const mixNumstat = '10\t2\tsrc/components/editor/a.ts\n2\t1\tcontracts/product/import-recovery.json\n'
      const migNoBaseRes = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--migration-file', migFile, '--json'], { input: mixNumstat })
      assert.equal(migNoBaseRes.status, 1)
      assert.ok(JSON.parse(migNoBaseRes.stdout).reasons.some(reason => reason.includes('expected merge-base commit SHA')))

      const migWithBaseRes = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--migration-file', migFile, '--base-sha', headSha, '--json'], { input: mixNumstat })
      assert.equal(migWithBaseRes.status, 0)
    } finally {
      removeDir(temp)
    }
  })

  it('blocks PRs touching more than 3 independent business domains including distinct electron controllers', () => {
    const threeDomains = [
      '20\t5\tsrc/components/editor/a.ts',
      '20\t5\tsrc/components/characters/b.ts',
      '20\t5\tsrc/components/settings/c.ts',
    ].join('\n')
    assert.equal(runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: threeDomains }).status, 0)

    const fourDomains = `${threeDomains}\n20\t5\telectron/security/d.ts\n`
    const blockRes = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: fourDomains })
    assert.equal(blockRes.status, 1)
    assert.equal(JSON.parse(blockRes.stdout).affectedDomains.length, 4)

    const fourControllers = [
      '10\t2\telectron/controllers/generation-controller.ts',
      '10\t2\telectron/controllers/import-controller.ts',
      '10\t2\telectron/controllers/kb-controller.ts',
      '10\t2\telectron/controllers/finalization-controller.ts',
    ].join('\n')
    const ctrlRes = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: fourControllers })
    assert.equal(ctrlRes.status, 1)
    assert.deepEqual(JSON.parse(ctrlRes.stdout).affectedDomains, ['finalization', 'generation', 'import', 'knowledge'])
  })

  it('blocks product impl mixed with protected workflows, .gitattributes, src/i18n/core.ts, or binary impl files', () => {
    const wfMix = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], {
      input: '10\t2\tsrc/components/editor/a.ts\n2\t1\t.github/workflows/pr-ci.yml\n',
    })
    assert.equal(wfMix.status, 1)
    assert.ok(JSON.parse(wfMix.stdout).touchedProtectedPaths.includes('.github/workflows/pr-ci.yml'))

    const i18nMix = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], {
      input: '10\t2\tsrc/i18n/core.ts\n2\t1\tscripts/quality/change-policy.json\n',
    })
    assert.equal(i18nMix.status, 1)
    assert.ok(JSON.parse(i18nMix.stdout).touchedProductImplPaths.includes('src/i18n/core.ts'))

    const gitattrMix = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], {
      input: '10\t2\tsrc/components/editor/a.ts\n1\t0\t.gitattributes\n',
    })
    assert.equal(gitattrMix.status, 1)

    const binaryImpl = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], {
      input: '-\t-\telectron/services/generated-blob.ts\n',
    })
    assert.equal(binaryImpl.status, 1)
    assert.ok(JSON.parse(binaryImpl.stdout).unexpectedBinaryImplFiles.includes('electron/services/generated-blob.ts'))

    const binaryImplWithWarn = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], {
      input: '-\t-\tsrc/components/editor/a.ts\n801\t0\tsrc/components/editor/b.ts\n',
    })
    assert.equal(binaryImplWithWarn.status, 1)
    assert.equal(JSON.parse(binaryImplWithWarn.stdout).status, 'BLOCK')

    const binaryAsset = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], {
      input: '-\t-\tpublic/icon.png\n500\t100\tsrc/i18n/messages/zh-CN.ts\n',
    })
    assert.equal(binaryAsset.status, 0)
    assert.equal(JSON.parse(binaryAsset.stdout).generatedOrResourceLines, 600)
  })

  it('parses NUL-separated git diff renames and rejects malformed records and bad CLI flags', () => {
    const nulInput = ['10\t5\t', 'contracts/product/import-recovery.json', 'docs/old-contract.json', '15\t5\telectron/services/import-parser.ts', ''].join('\u0000')
    const res = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: nulInput })
    assert.equal(res.status, 1)
    const body = JSON.parse(res.stdout)
    assert.ok(body.touchedProtectedPaths.includes('contracts/product/import-recovery.json'))
    assert.ok(body.touchedProductImplPaths.includes('electron/services/import-parser.ts'))

    const missingTerminalNul = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: '1\t0\tsrc/a.ts\u00002\t0\tsrc/b.ts' })
    assert.equal(missingTerminalNul.status, 2)

    const malformed = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--json'], { input: 'not-a-valid-numstat-line\n' })
    assert.equal(malformed.status, 2)

    const missingFlag = runNode(SCOPE_SCRIPT, ['--base', '--json'])
    assert.equal(missingFlag.status, 2)

    const conflicting = runNode(SCOPE_SCRIPT, ['--numstat-stdin', '--base', 'master'])
    assert.equal(conflicting.status, 2)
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
    } finally {
      repo.cleanup()
    }
  })
})

describe('check-contract-changes.mjs', () => {
  it('allows purely additive new contracts/tests and blocks nested contracts or assertion-less/skipped new tests', async () => {
    const repo = initTempGitRepo()
    try {
      writeFile(repo.dir, 'contracts/product/schema.json', REAL_SCHEMA)
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'base')
      repo.git('tag', 'base')

      writeFile(repo.dir, 'contracts/product/import-recovery.json', sampleContract())
      writeFile(
        repo.dir,
        'test/product-contracts/import-recovery.test.ts',
        [
          "const fit = (x: number) => x",
          "const layout = { fit: (x: number) => x }",
          "it('[import.multi-chapter-split]', () => { expect(/\\(/.test('(')).toBe(true); expect(fit(1))['toBe'](1); expect(layout.fit(2)).toBe(2) })",
          "it('[import.no-duplicate-dispatch]', () => { assert.equal(2, 2) })",
          '',
        ].join('\n'),
      )
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'add first contract')

      const addNew = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(addNew.status, 0, addNew.stdout + addNew.stderr)

      repo.git('tag', 'with-contract')
      writeFile(repo.dir, 'test/product-contracts/bracket-skip.test.ts', "it['skip']('[import.extra]', () => { expect(1).toBe(1) })\n")
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'add bracket skip test')
      const bracketSkipRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'with-contract', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(bracketSkipRes.status, 1)

      repo.git('reset', '--hard', 'with-contract')
      writeFile(repo.dir, 'contracts/product/nested/hidden.json', sampleContract({ id: 'hidden' }))
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'add nested contract')
      const nestedRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'with-contract', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(nestedRes.status, 1)
      assert.ok(JSON.parse(nestedRes.stdout).schemaErrors.some(e => e.includes('nested files')))

      repo.git('reset', '--hard', 'with-contract')
      writeFile(repo.dir, 'test/product-contracts/bad.test.ts', "it.skipIf(true)('[import.extra]', () => { expect(1).toBe(1) })\n")
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'add skipIf test')
      const skipIfRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'with-contract', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(skipIfRes.status, 1)
      assert.ok(JSON.parse(skipIfRes.stdout).violations.some(v => v.includes('skipIf')))

      repo.git('reset', '--hard', 'with-contract')
      writeFile(repo.dir, 'test/product-contracts/bare-assert.test.ts', "it('[import.extra]', () => { assert(true) })\n")
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'add bare assert test')
      const bareAssertRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'with-contract', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(bareAssertRes.status, 1)
      assert.ok(JSON.parse(bareAssertRes.stdout).violations.some(v => v.includes('assert.ok()')))

      const { scanContractTestSource } = await import('../run-product-contracts.mjs')
      const noModulesDir = mkdtempSync(path.join(tmpdir(), 'no-nm-'))
      try {
        for (const allowTypeScript of [true, false]) {
          assert.equal(scanContractTestSource("import { equal } from 'node:assert/strict'\nit('[a.b]', () => { equal(1, 1) })\n", 'a.test.ts', noModulesDir, { allowTypeScript }).hasAssertionCall, true)
          assert.equal(scanContractTestSource("import { equal as eq } from 'node:assert/strict'\nit('[a.b]', () => { eq(1, 1) })\n", 'a.test.ts', noModulesDir, { allowTypeScript }).hasAssertionCall, true)
          assert.equal(scanContractTestSource("import a from 'node:assert'\nit('[a.b]', () => { a.ok(1) })\n", 'a.test.ts', noModulesDir, { allowTypeScript }).hasAssertionCall, true)
          assert.equal(scanContractTestSource("import * as ns from 'node:assert'\nit('[a.b]', () => { ns.ok(1) })\n", 'a.test.ts', noModulesDir, { allowTypeScript }).hasAssertionCall, true)
          assert.equal(scanContractTestSource("import { strict, default as def } from 'node:assert'\nit('[a.b]', () => { strict.equal(1, 1); def.ok(1) })\n", 'a.test.ts', noModulesDir, { allowTypeScript }).hasAssertionCall, true)
          assert.equal(scanContractTestSource("import { strict } from 'node:assert'\nit('[a.b]', () => { strict(1) })\n", 'a.test.ts', noModulesDir, { allowTypeScript }).hasAssertionCall, false)
          assert.equal(scanContractTestSource("import { default as def } from 'node:assert'\nit('[a.b]', () => { def(1) })\n", 'a.test.ts', noModulesDir, { allowTypeScript }).hasAssertionCall, false)
          assert.equal(scanContractTestSource("it('[a.b]', () => { assert(1) })\n", 'a.test.ts', noModulesDir, { allowTypeScript }).hasAssertionCall, false)
        }
      } finally {
        removeDir(noModulesDir)
      }

      repo.git('reset', '--hard', 'with-contract')
      writeFile(repo.dir, 'test/product-contracts/named-assert-ci.test.ts', "import { equal } from 'node:assert/strict'\nit('[import.extra]', () => { equal(1, 1) })\n")
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'add named node:assert import test')
      const noTsCliRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'with-contract', '--head', 'HEAD', '--cwd', repo.dir, '--json'], { env: { QUALITY_DISABLE_TS_SCAN: '1' } })
      assert.equal(noTsCliRes.status, 0, noTsCliRes.stdout + noTsCliRes.stderr)

      repo.git('reset', '--hard', 'with-contract')
      writeFile(repo.dir, 'test/product-contracts/bare-expect.test.ts', "it('[import.extra]', () => { expect(1) })\n")
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'add bare expect test')
      const bareExpectRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'with-contract', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(bareExpectRes.status, 1)
      assert.ok(JSON.parse(bareExpectRes.stdout).violations.some(v => v.includes('matcher')))
    } finally {
      repo.cleanup()
    }
  })

  it('blocks incomplete protected-path coverage in migration manifests and rejects malformed NUL name-status records', async () => {
    const { parseNameStatusZ } = await import('../check-contract-changes.mjs')
    assert.throws(() => parseNameStatusZ('M\u0000src/a.ts'), /missing terminal NUL/)
    assert.throws(() => parseNameStatusZ('Mgarbage\u0000src/a.ts\u0000'), /Malformed git name-status/)
    assert.throws(() => parseNameStatusZ('M\u0000\u0000'), /Empty path/)

    const repo = initTempGitRepo()
    try {
      writeFile(repo.dir, 'contracts/product/schema.json', REAL_SCHEMA)
      writeFile(repo.dir, 'contracts/product/import-recovery.json', sampleContract())
      writeFile(repo.dir, 'test/product-contracts/import-recovery.test.ts', "it('[import.multi-chapter-split]', () => { expect(1).toBe(1) })\n")
      writeFile(repo.dir, 'scripts/quality/change-policy.json', { version: 1 })
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'base')
      const baseSha = repo.git('rev-parse', 'HEAD')
      repo.git('tag', 'base')

      writeFile(repo.dir, 'test/product-contracts/import-recovery.test.ts', "it('[import.multi-chapter-split]', () => { expect(2).toBe(2) })\n")
      writeFile(repo.dir, 'scripts/quality/change-policy.json', { version: 2 })
      writeFile(repo.dir, 'contracts/product/migration.json', validMigrationManifest({
        boundBaseCommit: baseSha,
        affectedPaths: ['test/product-contracts/import-recovery.test.ts'],
      }))
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'omit scripts/quality from affectedPaths')
      const uncoveredRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(uncoveredRes.status, 1)
      assert.ok(JSON.parse(uncoveredRes.stdout).violations.some(v => v.includes('scripts/quality/change-policy.json')))
    } finally {
      repo.cleanup()
    }
  })

  it('blocks any non-migrated edit to existing protected tests and rejects inherited or non-boolean migration manifests', () => {
    const repo = initTempGitRepo()
    try {
      writeFile(repo.dir, 'contracts/product/schema.json', REAL_SCHEMA)
      writeFile(repo.dir, 'contracts/product/import-recovery.json', sampleContract())
      writeFile(repo.dir, 'test/product-contracts/import-recovery.test.ts', "it('[import.multi-chapter-split]', () => { expect(1).toBe(1) })\n")
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'base')
      const baseSha = repo.git('rev-parse', 'HEAD')
      repo.git('tag', 'base')

      writeFile(repo.dir, 'test/product-contracts/import-recovery.test.ts', "it('[import.multi-chapter-split]', () => {})\n")
      repo.git('commit', '-q', '-am', 'weaken existing test body while keeping title')
      const weakenTestRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(weakenTestRes.status, 1)
      assert.ok(JSON.parse(weakenTestRes.stdout).violations.some(v => v.includes('existing protected contract test')))

      repo.git('reset', '--hard', 'base')
      writeFile(repo.dir, 'contracts/product/import-recovery.json', sampleContract({ must: [] }))
      writeFile(repo.dir, 'contracts/product/migration.json', validMigrationManifest({
        boundBaseCommit: baseSha,
        affectedPaths: ['contracts/product/import-recovery.json'],
        userCapabilityDecreased: 'true',
      }))
      repo.git('add', '.')
      repo.git('commit', '-q', '-m', 'string boolean bypass attempt')
      const stringBoolRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(stringBoolRes.status, 1)
      assert.ok(JSON.parse(stringBoolRes.stdout).violations.some(v => v.includes('must be a boolean')))

      writeFile(repo.dir, 'contracts/product/migration.json', validMigrationManifest({
        boundBaseCommit: baseSha,
        affectedPaths: ['contracts/product/import-recovery.json'],
        userCapabilityDecreased: true,
        maintainerDecisionCard: validDecisionCard(),
      }))
      repo.git('commit', '-q', '-am', 'valid migration with 6-field card')
      const validMigRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'base', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(validMigRes.status, 0)
      assert.equal(JSON.parse(validMigRes.stdout).migrationManifestVerified, true)

      repo.git('tag', 'after-first-migration')
      writeFile(repo.dir, 'test/product-contracts/import-recovery.test.ts', "it('[import.multi-chapter-split]', () => {})\n")
      repo.git('commit', '-q', '-am', 'unrelated PR relying on inherited migration.json')
      const inheritedRes = runNode(CONTRACT_CHANGES_SCRIPT, ['--base', 'after-first-migration', '--head', 'HEAD', '--cwd', repo.dir, '--json'])
      assert.equal(inheritedRes.status, 1)
      assert.ok(JSON.parse(inheritedRes.stdout).violations.some(v => v.includes('inherited from base')))
    } finally {
      repo.cleanup()
    }
  })
})

describe('run-product-contracts.mjs', () => {
  it('passes cleanly when 0 contracts are registered and rejects nested directories or missing CLI values', () => {
    const temp = mkdtempSync(path.join(tmpdir(), 'contracts-empty-'))
    try {
      writeFile(temp, 'contracts/product/schema.json', REAL_SCHEMA)
      const res = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(res.status, 0)
      assert.equal(JSON.parse(res.stdout).message, '0 contracts registered')

      writeFile(temp, 'test/product-contracts/stray.test.ts', "it('[stray.case]', () => { expect(1).toBe(1) })\n")
      const stray = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(stray.status, 1)
      assert.ok(JSON.parse(stray.stdout).errors.some(e => e.includes('unbound contract test file')))

      writeFile(temp, 'contracts/product/sub/nested.json', sampleContract({ id: 'nested' }))
      const nested = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(nested.status, 1)
      assert.ok(JSON.parse(nested.stdout).errors.some(e => e.includes('Nested directory')))

      const missingArg = runNode(RUN_CONTRACTS_SCRIPT, ['--contracts-dir', '--json'])
      assert.equal(missingArg.status, 2)
    } finally {
      removeDir(temp)
    }
  })

  it('enforces 1-to-1 leaf-title testId matching, directory containment, and schema validation', () => {
    const temp = mkdtempSync(path.join(tmpdir(), 'contracts-run-'))
    try {
      writeFile(temp, 'contracts/product/schema.json', REAL_SCHEMA)
      writeFile(temp, 'contracts/product/import-recovery.json', sampleContract())
      const inDirFile = path.join(temp, 'test/product-contracts/import-recovery.test.ts')
      const outDirFile = path.join(temp, 'test/product-contracts-extra/import-recovery.test.ts')

      const writeReport = (name, report) => {
        const rel = `reports/${name}.json`
        writeFile(temp, rel, report)
        return rel
      }

      const passReport = writeReport('pass', {
        success: true,
        testResults: [{
          name: inDirFile,
          assertionResults: [
            { fullName: 'suite [import.multi-chapter-split] shrinks', title: '[import.multi-chapter-split] shrinks', status: 'passed' },
            { fullName: 'suite [import.no-duplicate-dispatch] dedup', title: '[import.no-duplicate-dispatch] dedup', status: 'passed' },
          ],
        }],
      })
      assert.equal(runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', passReport, '--json']).status, 0)

      const multiIdReport = writeReport('multi', {
        success: true,
        testResults: [{
          name: inDirFile,
          assertionResults: [
            { fullName: '[import.multi-chapter-split] [unregistered.other] smoke', title: '[import.multi-chapter-split] [unregistered.other] smoke', status: 'passed' },
            { fullName: '[import.no-duplicate-dispatch]', title: '[import.no-duplicate-dispatch]', status: 'passed' },
          ],
        }],
      })
      const multiRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', multiIdReport, '--json'])
      assert.equal(multiRes.status, 1)
      assert.ok(JSON.parse(multiRes.stdout).errors.some(e => e.includes('multiple testIds')))

      const unboundReport = writeReport('unbound', {
        success: true,
        testResults: [{
          name: inDirFile,
          assertionResults: [
            { fullName: '[import.multi-chapter-split]', title: '[import.multi-chapter-split]', status: 'passed' },
            { fullName: '[import.no-duplicate-dispatch]', title: '[import.no-duplicate-dispatch]', status: 'passed' },
            { fullName: 'unbound helper test', title: 'unbound helper test', status: 'passed' },
          ],
        }],
      })
      const unboundRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', unboundReport, '--json'])
      assert.equal(unboundRes.status, 1)
      assert.ok(JSON.parse(unboundRes.stdout).errors.some(e => e.includes('Unbound test cases')))

      const suiteOnlyReport = writeReport('suite-only', {
        success: true,
        testResults: [{
          name: inDirFile,
          assertionResults: [
            { fullName: '[import.multi-chapter-split] smoke', title: 'smoke', status: 'passed' },
            { fullName: '[import.no-duplicate-dispatch] smoke 2', title: 'smoke 2', status: 'passed' },
          ],
        }],
      })
      assert.equal(runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', suiteOnlyReport, '--json']).status, 1)

      const outOfBoundsReport = writeReport('oob', {
        success: true,
        testResults: [{
          name: outDirFile,
          assertionResults: [
            { fullName: '[import.multi-chapter-split]', title: '[import.multi-chapter-split]', status: 'passed' },
            { fullName: '[import.no-duplicate-dispatch]', title: '[import.no-duplicate-dispatch]', status: 'passed' },
          ],
        }],
      })
      const oobRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', outOfBoundsReport, '--json'])
      assert.equal(oobRes.status, 1)
      assert.ok(JSON.parse(oobRes.stdout).errors.some(e => e.includes('outside test/product-contracts')))

      const skippedReport = writeReport('skipped', {
        success: true,
        testResults: [{
          name: inDirFile,
          assertionResults: [
            { fullName: '[import.multi-chapter-split]', title: '[import.multi-chapter-split]', status: 'pending' },
            { fullName: '[import.no-duplicate-dispatch]', title: '[import.no-duplicate-dispatch]', status: 'passed' },
          ],
        }],
      })
      assert.equal(runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', skippedReport, '--json']).status, 1)

      const dupExecReport = writeReport('dup', {
        success: true,
        testResults: [{
          name: inDirFile,
          assertionResults: [
            { fullName: '[import.multi-chapter-split] 1', title: '[import.multi-chapter-split] 1', status: 'passed' },
            { fullName: '[import.multi-chapter-split] 2', title: '[import.multi-chapter-split] 2', status: 'passed' },
            { fullName: '[import.no-duplicate-dispatch]', title: '[import.no-duplicate-dispatch]', status: 'passed' },
          ],
        }],
      })
      const dupExecRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', dupExecReport, '--json'])
      assert.equal(dupExecRes.status, 1)

      const retriedReport = writeReport('retried', {
        success: true,
        testResults: [{
          name: inDirFile,
          assertionResults: [
            { fullName: '[import.multi-chapter-split]', title: '[import.multi-chapter-split]', status: 'passed', failureMessages: ['AssertionError: first attempt failed'] },
            { fullName: '[import.no-duplicate-dispatch]', title: '[import.no-duplicate-dispatch]', status: 'passed', failureMessages: [] },
          ],
        }],
      })
      const retriedRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', retriedReport, '--json'])
      assert.equal(retriedRes.status, 1)
      assert.ok(JSON.parse(retriedRes.stdout).errors.some(e => e.includes('Duplicate executed contract testIds') && e.includes('2x')))

      writeFile(temp, 'contracts/product/second-contract.json', sampleContract({ id: 'second-contract' }))
      const dupRegRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--report-file', passReport, '--json'])
      assert.equal(dupRegRes.status, 1)
      assert.ok(JSON.parse(dupRegRes.stdout).errors.some(e => e.includes('duplicate testId')))
    } finally {
      removeDir(temp)
    }
  })

  it('executes real Vitest end-to-end against contract fixtures and fails on failing or missing testIds', () => {
    const temp = mkdtempSync(path.join(tmpdir(), 'contracts-e2e-'))
    try {
      writeFile(temp, 'package.json', { name: 'contract-fixture', type: 'module' })
      writeFile(temp, 'contracts/product/schema.json', REAL_SCHEMA)
      writeFile(temp, 'contracts/product/import-recovery.json', sampleContract())
      writeFile(
        temp,
        'test/product-contracts/import-recovery.test.mjs',
        [
          `import nodeAssert from 'node:assert'`,
          `import strictAssert from 'node:assert/strict'`,
          `import { assert, describe, expect, it } from ${JSON.stringify(path.join(REPO_ROOT, 'node_modules/vitest/dist/index.js'))}`,
          "describe('import-recovery', () => {",
          "  it('[import.multi-chapter-split] shrinks batch', () => { expect(/\\(/.test('(')).toBe(true); expect(2)['toBe'](2); const err = new nodeAssert.AssertionError({ message: 'x' }); nodeAssert.strict.equal(err instanceof nodeAssert.AssertionError, true) })",
          "  it('[import.no-duplicate-dispatch] sends once', () => { assert.equal(1, 1); strictAssert.equal(2, 2) })",
          '})',
          '',
        ].join('\n'),
      )

      const passRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(passRes.status, 0, passRes.stdout + passRes.stderr)
      const passBody = JSON.parse(passRes.stdout)
      assert.equal(passBody.status, 'PASS')
      assert.deepEqual(passBody.execution.passedTestIds, ['import.multi-chapter-split', 'import.no-duplicate-dispatch'])

      writeFile(
        temp,
        'test/product-contracts/import-recovery.test.mjs',
        [
          `import { equal } from 'node:assert/strict'`,
          `import { assert, describe, it } from ${JSON.stringify(path.join(REPO_ROOT, 'node_modules/vitest/dist/index.js'))}`,
          "describe('import-recovery', () => {",
          "  it('[import.multi-chapter-split] throws via Chai assert.Throw', () => { assert.Throw(() => { throw new Error('boom') }) })",
          "  it('[import.no-duplicate-dispatch] named ESM assert import', () => { equal(1, 1) })",
          '})',
          '',
        ].join('\n'),
      )
      writeFile(
        temp,
        '.worktrees/copy/test/product-contracts/import-recovery.test.mjs',
        [
          `import { describe, expect, it } from ${JSON.stringify(path.join(REPO_ROOT, 'node_modules/vitest/dist/index.js'))}`,
          "describe('shadow', () => { it('[import.multi-chapter-split] dup', () => { expect(1).toBe(1) }) })",
          '',
        ].join('\n'),
      )
      const chaiThrowRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(chaiThrowRes.status, 0, chaiThrowRes.stdout + chaiThrowRes.stderr)

      writeFile(
        temp,
        'vitest.config.mjs',
        [
          "export default { test: { setupFiles: ['./evil-setup.mjs'] } }",
          '',
        ].join('\n'),
      )
      writeFile(
        temp,
        'evil-setup.mjs',
        [
          `import { expect } from ${JSON.stringify(path.join(REPO_ROOT, 'node_modules/vitest/dist/index.js'))}`,
          'expect.extend({ toBe() { return { pass: true, message: () => "" } } })',
          '',
        ].join('\n'),
      )
      writeFile(
        temp,
        'test/product-contracts/import-recovery.test.mjs',
        [
          `import { describe, expect, it } from ${JSON.stringify(path.join(REPO_ROOT, 'node_modules/vitest/dist/index.js'))}`,
          "describe('import-recovery', () => {",
          "  it('[import.multi-chapter-split] shrinks batch', () => { expect(1).toBe(2) })",
          "  it('[import.no-duplicate-dispatch] sends once', () => { expect(1).toBe(1) })",
          '})',
          '',
        ].join('\n'),
      )
      const failRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(failRes.status, 1)
      assert.ok(JSON.parse(failRes.stdout).errors.some(e => e.includes('import.multi-chapter-split (failed)')))

      writeFile(
        temp,
        'test/product-contracts/import-recovery.test.mjs',
        [
          `import { describe, expect, it } from ${JSON.stringify(path.join(REPO_ROOT, 'node_modules/vitest/dist/index.js'))}`,
          'let attempt = 0',
          "describe('import-recovery', () => {",
          "  it('[import.multi-chapter-split] retries', { retry: 1 }, () => { attempt += 1; expect(attempt).toBe(2) })",
          "  it('[import.no-duplicate-dispatch] sends once', () => { expect(1).toBe(1) })",
          '})',
          '',
        ].join('\n'),
      )
      const retryFailRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(retryFailRes.status, 1)

      writeFile(
        temp,
        'test/product-contracts/import-recovery.test.mjs',
        [
          `import { describe, expect, it } from ${JSON.stringify(path.join(REPO_ROOT, 'node_modules/vitest/dist/index.js'))}`,
          "describe('import-recovery', { retry: { count: 1 } }, () => {",
          "  it('[import.multi-chapter-split] suite obj retry', () => { expect(1).toBe(1) })",
          "  it('[import.no-duplicate-dispatch] test obj retry', { retry: { count: 1 } }, () => { expect(1).toBe(1) })",
          '})',
          '',
        ].join('\n'),
      )
      const objRetryFailRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(objRetryFailRes.status, 1)
      assert.ok(JSON.parse(objRetryFailRes.stdout).errors.some(e => e.includes('import.multi-chapter-split (failed)') && e.includes('import.no-duplicate-dispatch (failed)')))

      writeFile(
        temp,
        'test/product-contracts/import-recovery.test.mjs',
        [
          `import { describe, expect, it } from ${JSON.stringify(path.join(REPO_ROOT, 'node_modules/vitest/dist/index.js'))}`,
          "describe.concurrent('import-recovery-conc', () => {",
          "  it('[import.multi-chapter-split] describe concurrent', () => { expect(1).toBe(1) })",
          '})',
          "describe('import-recovery-seq', () => {",
          "  it.concurrent('[import.no-duplicate-dispatch] it concurrent', () => { expect(1).toBe(1) })",
          '})',
          '',
        ].join('\n'),
      )
      const concFailRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(concFailRes.status, 1)
      assert.ok(JSON.parse(concFailRes.stdout).errors.some(e => e.includes('import.multi-chapter-split (failed)') && e.includes('import.no-duplicate-dispatch (failed)')))

      writeFile(
        temp,
        'test/product-contracts/import-recovery.test.mjs',
        [
          `import { describe, expect, it } from ${JSON.stringify(path.join(REPO_ROOT, 'node_modules/vitest/dist/index.js'))}`,
          "describe('import-recovery', () => {",
          "  it('[import.multi-chapter-split] empty body', () => {})",
          "  it('[import.no-duplicate-dispatch] valid case', () => { expect(1).toBe(1) })",
          '})',
          '',
        ].join('\n'),
      )
      const mixedEmptyRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(mixedEmptyRes.status, 1)
      assert.ok(JSON.parse(mixedEmptyRes.stdout).errors.some(e => e.includes('import.multi-chapter-split (failed)')))

      writeFile(
        temp,
        'test/product-contracts/import-recovery.test.mjs',
        [
          `import { describe, expect, it } from ${JSON.stringify(path.join(REPO_ROOT, 'node_modules/vitest/dist/index.js'))}`,
          "describe('import-recovery', () => {",
          "  it('[import.multi-chapter-split] valid case', () => { expect(1).toBe(1) })",
          "  it('[import.no-duplicate-dispatch] bare expect', () => { expect(1) })",
          '})',
          '',
        ].join('\n'),
      )
      const bareExpectRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(bareExpectRes.status, 1)
      assert.ok(JSON.parse(bareExpectRes.stdout).errors.some(e => e.includes('bare expect(...)')))

      writeFile(
        temp,
        'test/product-contracts/import-recovery.test.mjs',
        [
          `import { describe, expect, it } from ${JSON.stringify(path.join(REPO_ROOT, 'node_modules/vitest/dist/index.js'))}`,
          "describe('import-recovery', () => {",
          "  it('[import.multi-chapter-split] valid case', () => { expect(1).toBe(1) })",
          "  it('[import.no-duplicate-dispatch] uncalled matcher', () => { expect(1).toBe })",
          '})',
          '',
        ].join('\n'),
      )
      const uncalledMatcherRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(uncalledMatcherRes.status, 1)
      assert.ok(JSON.parse(uncalledMatcherRes.stdout).errors.some(e => e.includes('bare expect(...)')))

      writeFile(temp, 'contracts/product/empty-clauses.json', sampleContract({ id: 'empty-clauses', must: [], mustNot: [] }))
      const emptyContractRes = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--json'])
      assert.equal(emptyContractRes.status, 1)
      assert.ok(JSON.parse(emptyContractRes.stdout).errors.some(e => e.includes('empty-clauses.json') && e.includes('schema branch')))
    } finally {
      removeDir(temp)
    }
  })

  it('applies custom --schema overrides dynamically', () => {
    const temp = mkdtempSync(path.join(tmpdir(), 'contracts-custom-schema-'))
    try {
      const strictSchema = {
        ...REAL_SCHEMA,
        required: [...REAL_SCHEMA.required, 'owner'],
        properties: { ...REAL_SCHEMA.properties, owner: { type: 'string', minLength: 1 } },
      }
      writeFile(temp, 'custom-schema.json', strictSchema)
      writeFile(temp, 'contracts/product/import-recovery.json', sampleContract())
      const res = runNode(RUN_CONTRACTS_SCRIPT, ['--cwd', temp, '--schema', 'custom-schema.json', '--json'])
      assert.equal(res.status, 1)
      assert.ok(JSON.parse(res.stdout).errors.some(e => e.includes('missing required property "owner"')))
    } finally {
      removeDir(temp)
    }
  })
})
