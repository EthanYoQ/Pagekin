import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { openCanonicalProjectFixture } from '../../../../test/helpers/canonical-project-fixture'
import { listTemporaryDirectory } from '../../../../test/helpers/temporary-directory'
import { closeProjectDatabase, getProjectDb } from '../../../database'
import { installGlobalDataLocator } from '../../app-data-locator'
import { projectAccess } from '../../project-access'
import { IMPORTED_FINALIZATION_PREFIX } from '../../../repositories/finalized-draft-import-repository'
import { WRITING_SKILL_BUNDLE_MANIFEST, writingSkillBundleManifest } from '../../writing-skill-package'
import { currentSettings, sampleWork, sampleWorkCustomization } from '../samples'

const globalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-stats-samples-global-'))
let workspace: string
let projectPath: string

beforeAll(() => {
  installGlobalDataLocator(globalRoot, 'samples-test-generation', path.join(globalRoot, 'legacy'))
})

afterAll(() => {
  fs.rmSync(globalRoot, { recursive: true, force: true })
})

beforeEach(() => {
  for (const { name } of listTemporaryDirectory(globalRoot)) fs.rmSync(path.join(globalRoot, name), { recursive: true, force: true })
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-stats-samples-work-'))
  const lease = projectAccess.beginSession(projectAccess.createProject(workspace, '样本书'))
  projectPath = lease.rootPath
  openCanonicalProjectFixture(projectPath)
})

afterEach(() => {
  closeProjectDatabase()
  projectAccess.invalidateCurrentSession()
  vi.restoreAllMocks()
  fs.rmSync(workspace, { recursive: true, force: true })
})

const writeSkill = (root: string, name: string, bundledFiles: { path: string; content: string }[] = []) => {
  const dir = path.join(root, 'skills', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\nlanguage: zh-CN\nstage: drafting\n---\n规则正文。`, 'utf8')
  fs.writeFileSync(path.join(dir, WRITING_SKILL_BUNDLE_MANIFEST), writingSkillBundleManifest(bundledFiles), 'utf8')
  for (const file of bundledFiles) {
    const target = path.join(dir, ...file.path.split('/'))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, file.content, 'utf8')
  }
}

describe('writing_skill_tier 区分 builtin_only / custom_single / custom_bundle', () => {
  it('没有任何 Skill 时返回 none', async () => {
    expect(currentSettings().writingSkillTier).toBe('none')
    expect((await sampleWorkCustomization(projectPath)).writingSkillTier).toBe('none')
  })

  it('仅绑定内置 Skill 时返回 builtin_only', async () => {
    fs.writeFileSync(
      path.join(projectPath, '.ai-novel', 'writing-skills.json'),
      JSON.stringify({ version: 1, bindings: { drafting: 'builtin:writing-coach' } }),
      'utf8',
    )
    expect(await sampleWorkCustomization(projectPath)).toEqual({
      has: ['hasWritingSkills'],
      writingSkillTier: 'builtin_only',
    })
  })

  it('单文件自定义 Skill 即使落盘了空 files 的 .pagekin-bundle.json 也必须识别为 custom_single', async () => {
    writeSkill(globalRoot, 'single-style', [])
    expect(currentSettings()).toMatchObject({
      has: expect.arrayContaining(['hasWritingSkills']),
      writingSkillTier: 'custom_single',
    })

    writeSkill(path.join(projectPath, '.ai-novel'), 'project-single', [])
    expect((await sampleWorkCustomization(projectPath)).writingSkillTier).toBe('custom_single')
  })

  it('包含有效附属文件的 Skill 包识别为 custom_bundle', async () => {
    writeSkill(globalRoot, 'bundle-style', [{ path: 'references/tone.md', content: '语调说明' }])
    expect(currentSettings().writingSkillTier).toBe('custom_bundle')

    writeSkill(path.join(projectPath, '.ai-novel'), 'project-bundle', [{ path: 'references/guide.md', content: '指南' }])
    expect((await sampleWorkCustomization(projectPath)).writingSkillTier).toBe('custom_bundle')
  })

  it('空目录、缺少 SKILL.md、损坏清单与悬挂绑定都返回 none 且不标 hasWritingSkills', async () => {
    fs.mkdirSync(path.join(globalRoot, 'skills', 'empty-user-skill'), { recursive: true })
    const damagedUserDir = path.join(globalRoot, 'skills', 'damaged-user-skill')
    fs.mkdirSync(damagedUserDir, { recursive: true })
    fs.writeFileSync(path.join(damagedUserDir, 'SKILL.md'), '规则正文', 'utf8')
    fs.writeFileSync(path.join(damagedUserDir, WRITING_SKILL_BUNDLE_MANIFEST), '{ broken', 'utf8')
    expect(currentSettings()).toMatchObject({ has: [], writingSkillTier: 'none' })

    fs.mkdirSync(path.join(projectPath, '.ai-novel', 'skills', 'empty-project-skill'), { recursive: true })
    const damagedProjectDir = path.join(projectPath, '.ai-novel', 'skills', 'damaged-project-skill')
    fs.mkdirSync(damagedProjectDir, { recursive: true })
    fs.writeFileSync(path.join(damagedProjectDir, 'SKILL.md'), '规则正文', 'utf8')
    fs.writeFileSync(path.join(damagedProjectDir, WRITING_SKILL_BUNDLE_MANIFEST), JSON.stringify({ version: 1, files: 'bad' }), 'utf8')
    fs.writeFileSync(
      path.join(projectPath, '.ai-novel', 'writing-skills.json'),
      JSON.stringify({ version: 1, bindings: { drafting: 'project:missing-skill', review: 'user:missing-user-skill' } }),
      'utf8',
    )
    expect(await sampleWorkCustomization(projectPath)).toEqual({ has: [], writingSkillTier: 'none' })

    fs.writeFileSync(
      path.join(projectPath, '.ai-novel', 'writing-skills.json'),
      JSON.stringify({ version: 1, bindings: { drafting: 'builtin:writing-coach', review: 'project:missing-skill' } }),
      'utf8',
    )
    expect(await sampleWorkCustomization(projectPath)).toEqual({
      has: ['hasWritingSkills'],
      writingSkillTier: 'builtin_only',
    })
  })

  it('用户 skills 或 prompts 目录不可读时安全回退不抛错，且未变更时复用层级缓存并在目录变更后立即失效', () => {
    writeSkill(globalRoot, 'single-style', [])
    const skillsDir = path.join(globalRoot, 'skills')
    const readdirSpy = vi.spyOn(fs, 'readdirSync')

    expect(currentSettings().writingSkillTier).toBe('custom_single')
    const skillsCallsFirst = readdirSpy.mock.calls.filter(([dir]) => String(dir) === skillsDir).length
    expect(skillsCallsFirst).toBe(1)

    expect(currentSettings().writingSkillTier).toBe('custom_single')
    const skillsCallsSecond = readdirSpy.mock.calls.filter(([dir]) => String(dir) === skillsDir).length
    expect(skillsCallsSecond).toBe(1)

    const baseNow = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow - 10_000)
    expect(currentSettings().writingSkillTier).toBe('custom_single')
    const skillsCallsAfterClockRewind = readdirSpy.mock.calls.filter(([dir]) => String(dir) === skillsDir).length
    expect(skillsCallsAfterClockRewind).toBe(2)
    nowSpy.mockRestore()

    writeSkill(globalRoot, 'bundle-style', [{ path: 'references/tone.md', content: '语调说明' }])
    const bumped = new Date(Date.now() + 2_000)
    fs.utimesSync(skillsDir, bumped, bumped)
    expect(currentSettings().writingSkillTier).toBe('custom_bundle')
    const skillsCallsThird = readdirSpy.mock.calls.filter(([dir]) => String(dir) === skillsDir).length
    expect(skillsCallsThird).toBe(3)

    fs.mkdirSync(path.join(globalRoot, 'prompts'), { recursive: true })
    const accessErr = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    const bumpedAgain = new Date(Date.now() + 4_000)
    fs.utimesSync(skillsDir, bumpedAgain, bumpedAgain)
    readdirSpy.mockImplementation(() => { throw accessErr })
    expect(currentSettings()).toMatchObject({ has: [], writingSkillTier: 'none' })
  })
})

describe('sampleWork 采集字数与创作模式', () => {
  it('空项目返回空模式，有实质创作后记为 original，导入后准确区分仿写与原稿续写且字数排除导入与非权威重复定稿', () => {
    const db = getProjectDb()!
    expect(sampleWork(db)).toMatchObject({ finalizedChapters: 0, finalizedChars: 0, workModes: [] })

    const contentId = Number(db.prepare("INSERT INTO contents (body) VALUES ('正文')").run().lastInsertRowid)
    const importedDraftId = Number(db.prepare(
      "INSERT INTO drafts_all (chapter_number, version, status, source, content_id, word_count) VALUES (1, 1, 'finalized', 'import', ?, 90000)",
    ).run(contentId).lastInsertRowid)
    db.prepare(`
      INSERT INTO finalization_outbox_all (finalization_id, draft_id, chapter_number, chapter_title, content_hash, content_revision, content_snapshot, target_file_name, publication_status)
      VALUES (?, ?, 1, '导入章', 'hash-import', 0, '正文', '001.md', 'published')
    `).run(`${IMPORTED_FINALIZATION_PREFIX}op-1-1`, importedDraftId)
    db.prepare(`
      INSERT INTO finalized_draft_import_operations (operation_id, payload_hash, receipt_json)
      VALUES ('op-1', 'hash-op-1', '{}')
    `).run()
    expect(sampleWork(db)).toMatchObject({ finalizedChapters: 0, finalizedChars: 0, workModes: ['manuscript_continuation'] })

    db.prepare("INSERT INTO drafts_all (chapter_number, version, status, source, content_id, word_count) VALUES (2, 1, 'finalized', 'write', ?, 12000)").run(contentId)
    db.prepare("INSERT INTO drafts_all (chapter_number, version, status, source, content_id, word_count) VALUES (2, 2, 'finalized', 'write', ?, 32000)").run(contentId)
    expect(sampleWork(db)).toMatchObject({ finalizedChapters: 1, finalizedChars: 32000, workModes: ['manuscript_continuation'] })

    db.prepare('DELETE FROM finalized_draft_import_operations').run()
    expect(sampleWork(db)).toMatchObject({ finalizedChapters: 1, finalizedChars: 32000, workModes: ['original'] })

    db.prepare(`
      INSERT INTO import_runs (id, purpose, root_run_id, effect_namespace, source_fingerprint, manifest_fingerprint, source_display_json, locale, stage, status, completed_batches_json, resumable, cancel_requested, total_chapters, total_content_size, manifest_chapter_count, manifest_content_size, manifest_word_count, completed_chapters, created_at, updated_at)
      VALUES ('r1', 'reference', 'r1', 'import:reference:r1', 'fp', 'mfp', '[]', 'zh-CN', 'completed', 'completed', '{}', 0, 0, 1, 10, 1, 10, 10, 1, '2026-12-12', '2026-12-12')
    `).run()
    expect(sampleWork(db)).toMatchObject({ workModes: ['imitation'] })
  })
})
