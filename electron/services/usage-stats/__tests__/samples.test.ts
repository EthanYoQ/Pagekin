import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { openCanonicalProjectFixture } from '../../../../test/helpers/canonical-project-fixture'
import { listTemporaryDirectory } from '../../../../test/helpers/temporary-directory'
import { closeProjectDatabase, getProjectDb } from '../../../database'
import { installGlobalDataLocator } from '../../app-data-locator'
import { projectAccess } from '../../project-access'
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
})

describe('sampleWork 采集字数与创作模式', () => {
  it('返回定稿总字数与原创/仿写/原稿续写模式', () => {
    const db = getProjectDb()!
    expect(sampleWork(db)).toMatchObject({ finalizedChapters: 0, finalizedChars: 0, workModes: ['original'] })

    const contentId = Number(db.prepare("INSERT INTO contents (body) VALUES ('正文')").run().lastInsertRowid)
    db.prepare("INSERT INTO drafts_all (chapter_number, version, status, source, content_id, word_count) VALUES (1, 1, 'finalized', 'write', ?, 32000)").run(contentId)
    expect(sampleWork(db)).toMatchObject({ finalizedChapters: 1, finalizedChars: 32000, workModes: ['original'] })

    db.prepare(`
      INSERT INTO import_runs (id, purpose, root_run_id, effect_namespace, source_fingerprint, manifest_fingerprint, source_display_json, locale, stage, status, completed_batches_json, resumable, cancel_requested, total_chapters, total_content_size, manifest_chapter_count, manifest_content_size, manifest_word_count, completed_chapters, created_at, updated_at)
      VALUES ('r1', 'reference', 'r1', 'import:reference:r1', 'fp', 'mfp', '[]', 'zh-CN', 'completed', 'completed', '{}', 0, 0, 1, 10, 1, 10, 10, 1, '2026-12-12', '2026-12-12')
    `).run()
    expect(sampleWork(db)).toMatchObject({ workModes: ['imitation'] })
  })
})
