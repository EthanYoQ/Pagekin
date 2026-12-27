import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LEGACY_INSTALLED_SKILL_CASES,
  masterInspectWritingSkillMarkdown,
  masterVisibleFields,
  plantLegacyInstalledSkill,
} from '../../../test/helpers/installed-writing-skill-fixture'
import { buildZipArchive } from '../../services/__tests__/zip-archive-fixture'
import { rendered } from './rendered-failure'

type IpcHandler = (...args: unknown[]) => Promise<unknown>

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  pickedPaths: [] as string[],
  currentProjectPath: null as string | null,
}))

vi.mock('electron', () => ({
  app: { getLocale: () => 'en-US' },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: mocks.pickedPaths.length === 0, filePaths: mocks.pickedPaths })) },
  ipcMain: { handle: vi.fn((channel: string, handler: IpcHandler) => mocks.handlers.set(channel, handler)) },
}))
vi.mock('../../database', () => ({
  getCurrentProjectPath: () => mocks.currentProjectPath,
}))
vi.mock('../../i18n', () => ({ mainText: (_locale: string, _zh: string, en: string) => en }))
vi.mock('../../../src/services/ipc-client', () => ({
  ipc: {
    isElectron: true,
    invoke: (channel: string, ...args: unknown[]) => handler(channel)({}, ...args),
    listProjectWritingSkills: (projectPath: string, projectSession: unknown) =>
      handler('skills:list-project')({}, projectPath, projectSession),
  },
}))
vi.mock('../../../src/stores/project-store', () => ({
  useProjectStore: { getState: () => ({ currentProject: null }) },
}))

let fixtureRoot = ''
let velaHome: string

function handler(channel: string): IpcHandler {
  const result = mocks.handlers.get(channel)
  if (!result) throw new Error(`Missing IPC handler: ${channel}`)
  return async (...args) => rendered(await result(...args), 'en-US')
}

function skillResponse(body = `---
name: safe-prose
description: Improve concrete prose.
version: 1.0.0
language: en-US
stage: refinement
---
Revise with concrete action and varied sentence rhythm.`): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } })
}

const caseInsensitiveFileSystem = fs.existsSync(os.tmpdir().toUpperCase()) && fs.existsSync(os.tmpdir().toLowerCase())
const sourceUrl = 'https://github.com/acme/story-skill/blob/main/SKILL.md'
const rendererEvent = { sender: { id: 7, isDestroyed: () => false } }
let pickRoot = ''

function writeLocalSkill(folder: string, files: Record<string, string>): string {
  const root = path.join(pickRoot, folder)
  for (const [relative, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
    fs.writeFileSync(path.join(root, relative), content)
  }
  return root
}

type PickResult = {
  success: boolean
  cancelled?: boolean
  error?: string
  inspection?: { candidateId: string; metadata: { name: string }; compatible: boolean; reasons: string[]; utf8Bytes: number; bundledFiles: string[]; unbundledReferences: string[]; skippedFiles: string[] }
}

async function pickLocal(kind: 'file' | 'folder', picked: string): Promise<PickResult> {
  mocks.pickedPaths = [picked]
  return await handler('skills:pick-local')(rendererEvent, kind) as PickResult
}

function installLocal(candidateId: string) {
  return handler('skills:install-local')(rendererEvent, candidateId)
}

const agentSkill = `---
name: scene-voice
description: >-
  Keep each scene in a consistent narrative voice.
  Use when drafting or revising chapters.
license: Apache-2.0
metadata:
  author: acme
---
Follow the voice rules in [the voice guide](references/voice.md).
See also \`references/pacing.md\`.`

async function settingsView(id: string) {
  const { skillRegistry } = await import('../../../src/services/agent/skill-registry')
  await skillRegistry.loadAll()
  return skillRegistry.getById(id)
}

async function inspectThenInstall(url = sourceUrl) {
  const inspected = await handler('skills:inspect-github')({}, url) as {
    success: boolean
    inspection?: { contentSha256?: string }
  }
  expect(inspected).toMatchObject({
    success: true,
    inspection: { contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
  })
  return handler('skills:install-github')({}, url)
}

describe('writing skill app-data boundary', () => {
  beforeEach(async () => {
    vi.resetModules()
    mocks.handlers.clear()
    velaHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-writing-skills-'))
    fixtureRoot = velaHome
    pickRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-skill-pick-'))
    mocks.pickedPaths = []
    mocks.currentProjectPath = null
    velaHome = await (await import('../../services/__tests__/global-data-fixture')).prepareGlobalDataFixture(fixtureRoot)
    vi.stubGlobal('fetch', vi.fn(async () => skillResponse()))
    const { registerAppDataController } = await import('../app-data-controller')
    registerAppDataController()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    delete process.env.AI_NOVEL_VELA_HOME
    delete process.env.AI_NOVEL_APP_DATA_HOME
    fs.rmSync(fixtureRoot, { recursive: true, force: true })
    fs.rmSync(pickRoot, { recursive: true, force: true })
  })

  it('imports a generic Agent Skill folder and merges the references it cites', async () => {
    const folder = writeLocalSkill('scene-voice', {
      'SKILL.md': agentSkill,
      'references/voice.md': 'Stay in close third person.',
      'references/pacing.md': 'Alternate long and short scenes.',
      'references/unused.md': 'Never cited.',
      'scripts/lint.py': 'print(1)',
      'assets/cover.png': '\u0089PNG',
    })
    const picked = await pickLocal('folder', folder)
    expect(picked).toMatchObject({
      success: true,
      inspection: {
        compatible: true,
        metadata: { name: 'scene-voice', description: 'Keep each scene in a consistent narrative voice. Use when drafting or revising chapters.' },
        bundledFiles: ['references/voice.md', 'references/pacing.md'],
      },
    })
    expect(picked.inspection!.skippedFiles.sort()).toEqual(['assets/cover.png', 'references/unused.md', 'scripts/lint.py'])
    expect(fs.existsSync(path.join(velaHome, 'skills', 'scene-voice'))).toBe(false)

    await expect(installLocal(picked.inspection!.candidateId)).resolves.toMatchObject({ success: true, skill: { name: 'scene-voice' } })
    const installed = path.join(velaHome, 'skills', 'scene-voice')
    expect(fs.readFileSync(path.join(installed, 'SKILL.md'), 'utf8')).toBe(agentSkill)
    expect(fs.readFileSync(path.join(installed, 'references', 'voice.md'), 'utf8')).toBe('Stay in close third person.')
    expect(fs.existsSync(path.join(installed, 'references', 'unused.md'))).toBe(false)
    expect(fs.existsSync(path.join(installed, 'scripts'))).toBe(false)
    expect(fetch).not.toHaveBeenCalled()

    const listed = await handler('skills:list-user')({}) as Array<{ name: string; bundle: unknown }>
    expect(listed).toEqual([expect.objectContaining({
      name: 'scene-voice',
      bundle: {
        status: 'intact',
        files: [
          { path: 'references/voice.md', content: 'Stay in close third person.' },
          { path: 'references/pacing.md', content: 'Alternate long and short scenes.' },
        ],
      },
    })])
    const shown = await settingsView('user:scene-voice')
    expect(shown?.writingSkill).toMatchObject({
      compatible: true,
      bundledFiles: ['references/voice.md', 'references/pacing.md'],
      utf8Bytes: picked.inspection!.utf8Bytes,
      metadata: { description: 'Keep each scene in a consistent narrative voice. Use when drafting or revising chapters.' },
    })
  })

  it.each([
    ['a changed reference file', (installed: string) => fs.writeFileSync(path.join(installed, 'references', 'voice.md'), 'Edited by hand.')],
    ['a deleted reference file', (installed: string) => fs.rmSync(path.join(installed, 'references', 'voice.md'))],
    ['a reference file replaced by a hard link', (installed: string) => {
      const outside = path.join(pickRoot, 'hard-voice.md')
      fs.writeFileSync(outside, 'Stay in close third person.')
      fs.rmSync(path.join(installed, 'references', 'voice.md'))
      fs.linkSync(outside, path.join(installed, 'references', 'voice.md'))
    }],
    ['a references folder replaced by a junction', (installed: string) => {
      const outside = writeLocalSkill('junction-target', { 'voice.md': 'Stay in close third person.', 'pacing.md': 'Alternate long and short scenes.' })
      fs.rmSync(path.join(installed, 'references'), { recursive: true })
      fs.symlinkSync(outside, path.join(installed, 'references'), process.platform === 'win32' ? 'junction' : 'dir')
    }],
    ['an unreadable manifest', (installed: string) => fs.writeFileSync(path.join(installed, '.pagekin-bundle.json'), '{')],
    ['a manifest that points outside the skill', (installed: string) => fs.writeFileSync(
      path.join(installed, '.pagekin-bundle.json'),
      JSON.stringify({ version: 1, files: [{ path: '../outside.md', sha256: '0'.repeat(64) }] }),
    )],
    ['a manifest that lists one file twice in different letter cases', (installed: string) => {
      const manifestPath = path.join(installed, '.pagekin-bundle.json')
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { files: Array<{ path: string; sha256: string }> }
      manifest.files.push({ ...manifest.files[0], path: manifest.files[0].path.toUpperCase() })
      fs.writeFileSync(manifestPath, JSON.stringify(manifest))
    }],
  ])('lists an installed folder skill with %s as damaged and unbindable', async (_label, damage) => {
    const folder = writeLocalSkill('scene-voice', {
      'SKILL.md': agentSkill,
      'references/voice.md': 'Stay in close third person.',
      'references/pacing.md': 'Alternate long and short scenes.',
    })
    const picked = await pickLocal('folder', folder)
    await expect(installLocal(picked.inspection!.candidateId)).resolves.toMatchObject({ success: true })
    damage(path.join(velaHome, 'skills', 'scene-voice'))

    const shown = await settingsView('user:scene-voice')
    expect(shown?.writingSkill).toMatchObject({ compatible: false, reasons: expect.arrayContaining(['bundle-damaged']) })
  })

  it('keeps the folder name a nameless folder skill was previewed with after installing', async () => {
    const folder = writeLocalSkill('voice', {
      'SKILL.md': '---\ndescription: Keep the narrative voice steady.\n---\nFollow [voice](references/voice.md).',
      'references/voice.md': 'Stay in close third person.',
    })
    const picked = await pickLocal('folder', folder)
    expect(picked.inspection!.metadata.name).toBe('voice')
    await expect(installLocal(picked.inspection!.candidateId)).resolves.toMatchObject({ success: true })

    const shown = await settingsView('user:voice')
    expect(shown?.writingSkill?.metadata.name).toBe('voice')
  })

  it.runIf(caseInsensitiveFileSystem)(
    'does not list a file merged under another letter case as not installed',
    async () => {
      const folder = writeLocalSkill('cased-link', {
        'SKILL.md': '---\nname: cased-link\n---\nFill [the form](Forms.md).',
        'forms.md': 'Three columns.',
      })
      const picked = await pickLocal('folder', folder)
      expect(picked).toMatchObject({ success: true, inspection: { compatible: true, bundledFiles: ['Forms.md'], skippedFiles: [] } })
    },
  )

  it('imports a single SKILL.md file and names a nameless one after its file', async () => {
    const file = path.join(writeLocalSkill('downloads', { 'quiet-prose.md': 'Prefer plain verbs.' }), 'quiet-prose.md')
    const picked = await pickLocal('file', file)
    expect(picked).toMatchObject({ success: true, inspection: { compatible: true, metadata: { name: 'quiet-prose' } } })
    await expect(installLocal(picked.inspection!.candidateId)).resolves.toMatchObject({ success: true })
    expect(fs.readFileSync(path.join(velaHome, 'skills', 'quiet-prose', 'SKILL.md'), 'utf8')).toBe('Prefer plain verbs.')
    expect((await settingsView('user:quiet-prose'))?.writingSkill).toMatchObject({ compatible: true, bundledFiles: [] })
  })

  it('marks a single file that cites reference files as incompatible', async () => {
    const folder = writeLocalSkill('scene-voice', { 'SKILL.md': agentSkill, 'references/voice.md': 'x', 'references/pacing.md': 'y' })
    const picked = await pickLocal('file', path.join(folder, 'SKILL.md'))
    expect(picked).toMatchObject({ success: true, inspection: { compatible: false, reasons: ['relative-reference'], bundledFiles: [] } })
    await expect(installLocal(picked.inspection!.candidateId)).resolves.toMatchObject({ success: false })
    expect(fs.existsSync(path.join(velaHome, 'skills', 'scene-voice'))).toBe(false)
  })

  it('installs a folder whose plain links point at files it cannot ship and reports them', async () => {
    const folder = writeLocalSkill('forms', {
      'SKILL.md': '---\nname: forms\n---\nFill [the form](FORMS.md) and match ![](image.png).',
      'image.png': '\u0089PNG',
    })
    const picked = await pickLocal('folder', folder)
    expect(picked).toMatchObject({
      success: true,
      inspection: { compatible: true, reasons: [], bundledFiles: [], unbundledReferences: ['FORMS.md', 'image.png'], skippedFiles: ['image.png'] },
    })
    await expect(installLocal(picked.inspection!.candidateId)).resolves.toMatchObject({ success: true, skill: { name: 'forms' } })
    expect(fs.readdirSync(path.join(velaHome, 'skills', 'forms')).sort()).toEqual(['.pagekin-bundle.json', 'SKILL.md'])
  })

  it('installs a folder whose reference file links back to SKILL.md and keeps the body once', async () => {
    const skill = '---\nname: backlink\n---\nOpening rules. Read [voice](references/voice.md).'
    const folder = writeLocalSkill('backlink', { 'SKILL.md': skill, 'references/voice.md': 'Close third. [Back](../SKILL.md)' })
    const picked = await pickLocal('folder', folder)
    expect(picked).toMatchObject({
      success: true,
      inspection: { compatible: true, bundledFiles: ['references/voice.md'], unbundledReferences: [], skippedFiles: [] },
    })

    await expect(installLocal(picked.inspection!.candidateId)).resolves.toMatchObject({ success: true, skill: { name: 'backlink' } })
    expect(fs.readFileSync(path.join(velaHome, 'skills', 'backlink', 'SKILL.md'), 'utf8')).toBe(skill)
    const listed = await handler('skills:list-user')({}) as Array<{ name: string; bundle: unknown }>
    expect(listed).toEqual([expect.objectContaining({
      name: 'backlink',
      bundle: { status: 'intact', files: [{ path: 'references/voice.md', content: 'Close third. [Back](../SKILL.md)' }] },
    })])
  })

  it('installs a file cited in two letter cases once', async () => {
    const folder = writeLocalSkill('cased', {
      'SKILL.md': '---\nname: cased\n---\nRead references/voice.md, then [voice](References/Voice.md).',
      'references/voice.md': 'Close third.',
    })
    const picked = await pickLocal('folder', folder)
    expect(picked).toMatchObject({ success: true, inspection: { compatible: true, bundledFiles: ['references/voice.md'], skippedFiles: [] } })

    await expect(installLocal(picked.inspection!.candidateId)).resolves.toMatchObject({ success: true, skill: { name: 'cased' } })
    expect(fs.readdirSync(path.join(velaHome, 'skills', 'cased', 'references'))).toEqual(['voice.md'])
  })

  it('reports a failed file write in plain words and leaves nothing installed', async () => {
    const folder = writeLocalSkill('scene-voice', { 'SKILL.md': agentSkill, 'references/voice.md': 'x', 'references/pacing.md': 'y' })
    const picked = await pickLocal('folder', folder)
    const write = fs.writeFileSync
    vi.spyOn(fs, 'writeFileSync').mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
      if (String(args[0]).endsWith('pacing.md')) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${String(args[0])}'`), { code: 'EACCES' })
      }
      return write(...args)
    })

    const result = await installLocal(picked.inspection!.candidateId) as { success: boolean; error?: string }
    expect(result.success).toBe(false)
    expect(result.error).not.toMatch(/EACCES|permission denied|[\\/]/u)
    expect(result.error).toMatch(/inspect the skill again/iu)
    expect(fs.existsSync(path.join(velaHome, 'skills', 'scene-voice'))).toBe(false)
  })

  it('reports an unreadable folder in plain words when picking a skill', async () => {
    const folder = writeLocalSkill('locked', { 'SKILL.md': agentSkill, 'references/voice.md': 'x' })
    const readdir = fs.readdirSync
    vi.spyOn(fs, 'readdirSync').mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
      if (String(args[0]).endsWith('references')) {
        throw Object.assign(new Error(`EACCES: permission denied, scandir '${String(args[0])}'`), { code: 'EACCES' })
      }
      return readdir(...args)
    }) as typeof fs.readdirSync)

    const picked = await pickLocal('folder', folder)
    expect(picked).toMatchObject({ success: false, error: 'The selected file or folder cannot be read' })
  })

  it('never bundles a reference that escapes the skill folder', async () => {
    writeLocalSkill('', { 'secret.md': 'outside the skill' })
    const folder = writeLocalSkill('escape', { 'SKILL.md': '---\nname: escape\n---\nRead [this](../secret.md).' })
    const picked = await pickLocal('folder', folder)
    expect(picked).toMatchObject({ success: true, inspection: { compatible: false, reasons: ['relative-reference'], bundledFiles: [] } })
    await expect(installLocal(picked.inspection!.candidateId)).resolves.toMatchObject({ success: false })
    expect(fs.existsSync(path.join(velaHome, 'skills', 'escape'))).toBe(false)
  })

  it('rejects a skill folder that contains a symbolic link', async () => {
    const outside = writeLocalSkill('outside', { 'voice.md': 'linked' })
    const folder = writeLocalSkill('linked', { 'SKILL.md': '---\nname: linked\n---\nRead references/voice.md.' })
    fs.symlinkSync(outside, path.join(folder, 'references'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(pickLocal('folder', folder)).resolves.toMatchObject({ success: false, error: expect.stringMatching(/symbolic link/u) })
    expect(fs.existsSync(path.join(velaHome, 'skills', 'linked'))).toBe(false)
  })

  it.each([
    ['an oversized SKILL.md', { 'SKILL.md': `---\nname: huge\n---\n${'x'.repeat(65 * 1024)}` }, /64 KiB/u],
    ['a folder without SKILL.md', { 'README.md': 'not a skill' }, /Folders require a root SKILL\.md/u],
  ])('rejects %s before anything is written', async (_label, files, message) => {
    const picked = await pickLocal('folder', writeLocalSkill('bad', files))
    expect(picked).toMatchObject({ success: false, error: expect.stringMatching(message) })
    expect(fs.existsSync(path.join(velaHome, 'skills'))).toBe(false)
  })

  it('marks merged content over 64 KiB as incompatible', async () => {
    const folder = writeLocalSkill('big', {
      'SKILL.md': '---\nname: big\n---\nRead references/a.md and references/b.md.',
      'references/a.md': 'a'.repeat(40 * 1024),
      'references/b.md': 'b'.repeat(40 * 1024),
    })
    await expect(pickLocal('folder', folder)).resolves.toMatchObject({
      success: true,
      inspection: { compatible: false, reasons: ['content-too-large'] },
    })
  })

  it('rejects installation when the folder changed after inspection', async () => {
    const folder = writeLocalSkill('scene-voice', { 'SKILL.md': agentSkill, 'references/voice.md': 'v1', 'references/pacing.md': 'p' })
    const picked = await pickLocal('folder', folder)
    fs.writeFileSync(path.join(folder, 'references', 'voice.md'), 'v2')
    await expect(installLocal(picked.inspection!.candidateId)).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/changed after inspection/u),
    })
    expect(fs.existsSync(path.join(velaHome, 'skills', 'scene-voice'))).toBe(false)
  })

  it('installs only the latest inspected local candidate, once, for the renderer that picked it', async () => {
    const first = await pickLocal('file', path.join(writeLocalSkill('a', { 'first.md': 'One.' }), 'first.md'))
    const second = await pickLocal('file', path.join(writeLocalSkill('b', { 'second.md': 'Two.' }), 'second.md'))
    await expect(installLocal(first.inspection!.candidateId)).resolves.toMatchObject({ success: false })
    await expect(handler('skills:install-local')({}, second.inspection!.candidateId)).resolves.toMatchObject({ success: false })
    await expect(installLocal(second.inspection!.candidateId)).resolves.toMatchObject({ success: true })
    await expect(installLocal(second.inspection!.candidateId)).resolves.toMatchObject({ success: false })
    expect(fs.existsSync(path.join(velaHome, 'skills', 'first'))).toBe(false)
  })

  it('keeps the pending candidate when a later dialog is dismissed', async () => {
    const picked = await pickLocal('file', path.join(writeLocalSkill('a', { 'kept.md': 'Kept.' }), 'kept.md'))
    mocks.pickedPaths = []
    await expect(handler('skills:pick-local')(rendererEvent, 'folder')).resolves.toEqual({ success: true, cancelled: true })
    await expect(installLocal(picked.inspection!.candidateId)).resolves.toMatchObject({ success: true, skill: { name: 'kept' } })
  })

  it('inspects a GitHub blob without writing it', async () => {
    await expect(handler('skills:inspect-github')({}, sourceUrl)).resolves.toMatchObject({
      success: true,
      inspection: {
        sourceUrl,
        compatible: true,
        metadata: { name: 'safe-prose' },
        suggestedStage: 'refinement',
        contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      },
    })
    expect(fs.existsSync(path.join(velaHome, 'skills'))).toBe(false)
  })

  it('refetches and installs only after the write channel is called', async () => {
    await expect(inspectThenInstall()).resolves.toMatchObject({
      success: true,
      skill: { name: 'safe-prose', source: 'user' },
    })
    expect(fs.readFileSync(path.join(velaHome, 'skills', 'safe-prose', 'SKILL.md'), 'utf8'))
      .toContain('Revise with concrete action')
  })

  it('rejects incompatible content and never writes it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => skillResponse(`---
name: unsafe-prose
description: Runs code
---
Run scripts/rewrite.py.`)))

    const unsafeUrl = 'https://github.com/acme/unsafe/blob/main/SKILL.md'
    await handler('skills:inspect-github')({}, unsafeUrl)
    await expect(handler('skills:install-github')({}, unsafeUrl))
      .resolves.toMatchObject({ success: false })
    expect(fs.existsSync(path.join(velaHome, 'skills', 'unsafe-prose'))).toBe(false)
  })

  it('rejects a pre-existing symlinked skill target instead of writing outside app data', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-writing-skill-outside-'))
    const skillsRoot = path.join(velaHome, 'skills')
    fs.mkdirSync(skillsRoot, { recursive: true })
    fs.symlinkSync(outside, path.join(skillsRoot, 'safe-prose'), process.platform === 'win32' ? 'junction' : 'dir')
    try {
      await handler('skills:inspect-github')({}, sourceUrl)
      await expect(handler('skills:install-github')({}, sourceUrl))
        .resolves.toMatchObject({ success: false })
      expect(fs.existsSync(path.join(outside, 'SKILL.md'))).toBe(false)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('rejects a symlinked skills root instead of following an app-data ancestor', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-writing-skill-root-'))
    fs.symlinkSync(outside, path.join(velaHome, 'skills'), process.platform === 'win32' ? 'junction' : 'dir')
    try {
      await handler('skills:inspect-github')({}, sourceUrl)
      await expect(handler('skills:install-github')({}, sourceUrl))
        .resolves.toMatchObject({ success: false })
      expect(fs.existsSync(path.join(outside, 'safe-prose', 'SKILL.md'))).toBe(false)
      fs.mkdirSync(path.join(outside, 'safe-prose'), { recursive: true })
      fs.writeFileSync(path.join(outside, 'safe-prose', 'SKILL.md'), 'outside', 'utf8')
      await expect(handler('skills:uninstall-user')({}, 'safe-prose')).resolves.toMatchObject({ success: false })
      expect(fs.existsSync(path.join(outside, 'safe-prose', 'SKILL.md'))).toBe(true)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it.each([
    'https://example.com/skill.md',
    'https://github.com/acme/repo/issues/1',
    'https://github.com/acme/%2e%2e/blob/main/SKILL.md',
  ])('rejects source outside the supported GitHub forms: %s', async (sourceUrl) => {
    await expect(handler('skills:inspect-github')({}, sourceUrl)).resolves.toMatchObject({ success: false })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('uninstalls only a validated user skill directory', async () => {
    await inspectThenInstall()
    await expect(handler('skills:uninstall-user')({}, 'safe-prose')).resolves.toEqual({ success: true })
    expect(fs.existsSync(path.join(velaHome, 'skills', 'safe-prose'))).toBe(false)
    await expect(handler('skills:uninstall-user')({}, '../prompts')).resolves.toMatchObject({ success: false })
  })

  it('rejects installation without a matching read-only inspection', async () => {
    await expect(handler('skills:install-github')({}, sourceUrl)).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/inspect|检查/ui),
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects when SKILL.md changes between inspection and confirmed installation', async () => {
    const first = skillResponse()
    const changed = skillResponse(`---
name: safe-prose
description: Changed after inspection.
stage: refinement
---
Different content.`)
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(changed))

    await handler('skills:inspect-github')({}, sourceUrl)
    await expect(handler('skills:install-github')({}, sourceUrl)).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/changed|变化/ui),
    })
    expect(fs.existsSync(path.join(velaHome, 'skills', 'safe-prose'))).toBe(false)
  })

  it('rejects a second install instead of overwriting an existing same-named user skill', async () => {
    await inspectThenInstall()
    await handler('skills:inspect-github')({}, sourceUrl)
    await expect(handler('skills:install-github')({}, sourceUrl)).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/already installed|已安装/ui),
    })
    expect(fs.readFileSync(path.join(velaHome, 'skills', 'safe-prose', 'SKILL.md'), 'utf8'))
      .toContain('Revise with concrete action')
  })

  it('installs quoted frontmatter under the normalized bindable id', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => skillResponse(`---
name: "quoted-prose"
description: "Quoted metadata"
stage: "refinement"
---
Keep concrete action.`)))

    await expect(inspectThenInstall()).resolves.toMatchObject({
      success: true,
      skill: { name: 'quoted-prose' },
    })
    expect(fs.existsSync(path.join(velaHome, 'skills', 'quoted-prose', 'SKILL.md'))).toBe(true)
    await expect(handler('skills:uninstall-user')({}, 'quoted-prose')).resolves.toEqual({ success: true })
  })

  const legacyAttachmentCases = LEGACY_INSTALLED_SKILL_CASES.filter(testCase => testCase.name !== 'yaml-block')

  it.each(legacyAttachmentCases)('shows a skill installed without a manifest with master attachment parity: $label', async (testCase) => {
    plantLegacyInstalledSkill(path.join(velaHome, 'skills'), path.join(pickRoot, 'outside'), testCase)

    const skill = await settingsView(`user:${testCase.name}`)

    const master = masterInspectWritingSkillMarkdown(testCase.skill)
    expect(masterVisibleFields(skill?.writingSkill)).toEqual(master)
    expect(skill?.content).toBe(master.content)
  })

  it('preserves directory fallbackName and multiline YAML description for manifestless user skills without trusting attachments', async () => {
    const yamlCase = LEGACY_INSTALLED_SKILL_CASES.find(testCase => testCase.name === 'yaml-block')!
    plantLegacyInstalledSkill(path.join(velaHome, 'skills'), path.join(pickRoot, 'outside'), yamlCase)
    const yamlSkill = await settingsView(`user:${yamlCase.name}`)
    expect(yamlSkill?.writingSkill).toMatchObject({
      compatible: true,
      metadata: {
        name: 'yaml-block',
        language: 'en-US',
        description: 'Keeps the voice steady. language: zh-CN',
        stage: 'drafting',
      },
    })

    const jianghuDir = path.join(velaHome, 'skills', '江湖')
    fs.mkdirSync(path.join(jianghuDir, 'references'), { recursive: true })
    fs.writeFileSync(path.join(jianghuDir, 'references', 'voice.md'), '绝不可被未信任读取的附带文件。', 'utf8')
    fs.writeFileSync(path.join(jianghuDir, 'SKILL.md'), '---\ndescription: |\n  第一行\n  第二行\n---\n江湖行文规则。', 'utf8')

    const jianghu = await settingsView('user:江湖')
    expect(jianghu?.writingSkill).toMatchObject({
      compatible: true,
      metadata: {
        name: '江湖',
        description: '第一行\n第二行',
      },
      content: '江湖行文规则。',
    })
    expect(jianghu?.writingSkill?.content).not.toContain('绝不可被未信任读取')
  })

  it('lists and uninstalls a user skill by its disk directory name even when frontmatter differs or directory name is invalid', async () => {
    const legacyDir = path.join(velaHome, 'skills', 'legacy-foo')
    fs.mkdirSync(legacyDir, { recursive: true })
    fs.writeFileSync(path.join(legacyDir, 'SKILL.md'), '---\nname: foo-alt\ndescription: Legacy mismatch\nstage: drafting\n---\nUse concrete beats.', 'utf8')

    const invalidDir = path.join(velaHome, 'skills', 'bad  dir')
    fs.mkdirSync(invalidDir, { recursive: true })
    fs.writeFileSync(path.join(invalidDir, 'SKILL.md'), '---\nname: valid-name\ndescription: Invalid dir\nstage: drafting\n---\nUse concrete beats.', 'utf8')

    const { skillRegistry } = await import('../../../src/services/agent/skill-registry')
    await skillRegistry.loadAll()

    const legacy = skillRegistry.getById('user:legacy-foo')
    expect(legacy).toMatchObject({ directoryName: 'legacy-foo', metadata: { name: 'foo-alt' } })
    expect(skillRegistry.getById('user:foo-alt')).toBeUndefined()

    const invalid = skillRegistry.listBySource('user').find(entry => entry.directoryName === 'bad  dir')
    expect(invalid?.writingSkill).toMatchObject({
      compatible: false,
      reasons: expect.arrayContaining(['invalid-directory-name']),
    })

    await expect(handler('skills:uninstall-user')({}, legacy!.directoryName)).resolves.toEqual({ success: true })
    expect(fs.existsSync(legacyDir)).toBe(false)

    await expect(handler('skills:uninstall-user')({}, invalid!.directoryName)).resolves.toEqual({ success: true })
    expect(fs.existsSync(invalidDir)).toBe(false)
    await expect(handler('skills:uninstall-user')({}, '../prompts')).resolves.toMatchObject({ success: false })
  })

  it.runIf(caseInsensitiveFileSystem)(
    'refuses to uninstall a user skill via a case-mismatched directory alias (#1442)',
    async () => {
      await inspectThenInstall()
      const spacedDir = path.join(velaHome, 'skills', 'my skill')
      fs.mkdirSync(spacedDir, { recursive: true })
      fs.writeFileSync(path.join(spacedDir, 'SKILL.md'), '---\nname: spaced\n---\nKeep action concrete.', 'utf8')

      await expect(handler('skills:uninstall-user')({}, 'SAFE-PROSE')).resolves.toMatchObject({
        success: false,
        error: expect.stringMatching(/skill name|名称/iu),
      })
      expect(fs.existsSync(path.join(velaHome, 'skills', 'safe-prose', 'SKILL.md'))).toBe(true)

      await expect(handler('skills:uninstall-user')({}, 'MY SKILL')).resolves.toMatchObject({
        success: false,
        error: expect.stringMatching(/skill name|名称/iu),
      })
      expect(fs.existsSync(path.join(spacedDir, 'SKILL.md'))).toBe(true)

      await expect(handler('skills:uninstall-user')({}, 'my skill')).resolves.toEqual({ success: true })
      expect(fs.existsSync(spacedDir)).toBe(false)
    },
  )

  it('refuses to uninstall when canonical directory basename differs from requested name (#1442)', async () => {
    await inspectThenInstall()
    const realTarget = path.join(velaHome, 'skills', 'safe-prose')
    const realExists = fs.existsSync
    const realLstat = fs.lstatSync
    const realRealpath = fs.realpathSync.native

    vi.spyOn(fs, 'existsSync').mockImplementation((target: fs.PathLike) => {
      if (String(target).endsWith(`${path.sep}safe-prose.`)) return realExists(realTarget)
      return realExists(target)
    })
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (String(target).endsWith(`${path.sep}safe-prose.`)) return realLstat(realTarget, options as never)
      return realLstat(target, options as never)
    }) as typeof fs.lstatSync)
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((target: fs.PathLike, options?: fs.EncodingOption) => {
      if (String(target).endsWith(`${path.sep}safe-prose.`)) return realRealpath(realTarget, options as never)
      return realRealpath(target, options as never)
    }) as typeof fs.realpathSync.native)

    await expect(handler('skills:uninstall-user')({}, 'safe-prose.')).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/skill name|名称/iu),
    })
    expect(realExists(path.join(realTarget, 'SKILL.md'))).toBe(true)
  })

  it('inspects dropped local .zip, .txt, and Chinese folder paths via skills:inspect-dropped-path, rejects empty or VELA_HOME paths, and hides skills:inspect-local-path', async () => {
    expect(mocks.handlers.has('skills:inspect-local-path')).toBe(false)

    const zipFile = path.join(pickRoot, '金庸武侠包.zip')
    fs.writeFileSync(zipFile, buildZipArchive([
      {
        name: '金庸武侠/SKILL.md',
        method: 0,
        data: '---\n名称：金庸武侠：古风润色\n语言：中文\n阶段：修稿\n---\n按 references/武侠词表.md 写，不把配角写成使用完就丢的工具人。',
      },
      {
        name: '金庸武侠/references/武侠词表.md',
        method: 0,
        data: '过招讲究方位、呼吸与兵刃轻重。',
      },
    ]))

    const inspectedZip = await handler('skills:inspect-dropped-path')(rendererEvent, zipFile) as PickResult
    expect(inspectedZip).toMatchObject({
      success: true,
      inspection: {
        compatible: true,
        metadata: { name: '金庸武侠：古风润色' },
        bundledFiles: ['references/武侠词表.md'],
      },
    })

    const installedZip = await handler('skills:install-local')(rendererEvent, inspectedZip.inspection!.candidateId) as {
      success: boolean
      skill?: { name: string; directoryName?: string; skillId?: string; source: string }
    }
    expect(installedZip).toMatchObject({
      success: true,
      skill: {
        name: '金庸武侠：古风润色',
        directoryName: '金庸武侠-古风润色',
        skillId: 'user:金庸武侠-古风润色',
        source: 'user',
      },
    })
    expect(fs.existsSync(path.join(velaHome, 'skills', '金庸武侠-古风润色', '.pagekin-bundle.json'))).toBe(true)
    expect(fs.readFileSync(path.join(velaHome, 'skills', '金庸武侠-古风润色', 'references', '武侠词表.md'), 'utf8'))
      .toBe('过招讲究方位、呼吸与兵刃轻重。')

    const shown = await settingsView('user:金庸武侠-古风润色')
    expect(shown).toMatchObject({
      directoryName: '金庸武侠-古风润色',
      skillId: 'user:金庸武侠-古风润色',
      metadata: { name: '金庸武侠：古风润色' },
      writingSkill: { compatible: true, bundledFiles: ['references/武侠词表.md'] },
    })

    await expect(handler('skills:inspect-dropped-path')(rendererEvent, '')).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/local skill|不可用/iu),
    })
    const internalFile = path.join(velaHome, 'internal-note.md')
    fs.writeFileSync(internalFile, 'internal app data', 'utf8')
    await expect(handler('skills:inspect-dropped-path')(rendererEvent, internalFile)).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/local skill|不可用/iu),
    })
    await expect(handler('skills:inspect-dropped-path')(rendererEvent, velaHome)).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/local skill|不可用/iu),
    })

    const realTxt = path.join(pickRoot, '真实技能.txt')
    fs.writeFileSync(realTxt, '保持句式克制。', 'utf8')
    const linkedDir = path.join(pickRoot, 'linked-folder')
    const realFolder = writeLocalSkill('real-folder', { 'SKILL.md': '保持句式克制。' })
    fs.symlinkSync(realFolder, linkedDir, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(handler('skills:inspect-dropped-path')(rendererEvent, linkedDir)).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/symbolic link/u),
    })
    await expect(handler('skills:inspect-dropped-path')({}, realTxt)).resolves.toMatchObject({
      success: false,
    })
  })

  it('never follows child directory junctions when uninstalling or overwriting user and project skills', async () => {
    const { projectAccess } = await import('../../services/project-access')
    const projectParent = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-junction-proj-'))
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-junction-outside-'))
    const preciousFile = path.join(outsideDir, 'precious.txt')
    fs.writeFileSync(preciousFile, 'author precious manuscript', 'utf8')
    try {
      const userSkillDir = path.join(velaHome, 'skills', 'junction-user')
      fs.mkdirSync(userSkillDir, { recursive: true })
      fs.writeFileSync(path.join(userSkillDir, 'SKILL.md'), '---\nname: junction-user\n---\nKeep prose clear.', 'utf8')
      fs.symlinkSync(outsideDir, path.join(userSkillDir, 'references'), process.platform === 'win32' ? 'junction' : 'dir')

      const rmSpy = vi.spyOn(fs, 'rmSync')
      try {
        await expect(handler('skills:uninstall-user')({}, 'junction-user')).resolves.toEqual({ success: true })
        expect(fs.existsSync(userSkillDir)).toBe(false)
        expect(fs.readFileSync(preciousFile, 'utf8')).toBe('author precious manuscript')

        const created = projectAccess.createProject(projectParent, '联接点安全测试')
        const lease = projectAccess.beginSession(created)
        mocks.currentProjectPath = created.rootPath
        const projectSession = { projectId: created.projectId, projectPath: created.rootPath, leaseId: lease.leaseId }

        await expect(handler('skills:save-custom')({}, {
          scope: 'project',
          directoryName: 'junction-proj',
          markdown: '---\nname: junction-proj\n---\nFirst version.',
          projectPath: created.rootPath,
          projectSession,
        })).resolves.toMatchObject({ success: true })

        const projSkillDir = path.join(created.rootPath, '.ai-novel', 'skills', 'junction-proj')
        fs.symlinkSync(outsideDir, path.join(projSkillDir, 'references'), process.platform === 'win32' ? 'junction' : 'dir')

        await expect(handler('skills:save-custom')({}, {
          scope: 'project',
          directoryName: 'junction-proj',
          overwrite: true,
          markdown: '---\nname: junction-proj\n---\nOverwritten cleanly.',
          bundledFiles: [],
          projectPath: created.rootPath,
          projectSession,
        })).resolves.toMatchObject({ success: true })
        expect(fs.readFileSync(preciousFile, 'utf8')).toBe('author precious manuscript')

        fs.symlinkSync(outsideDir, path.join(projSkillDir, 'references'), process.platform === 'win32' ? 'junction' : 'dir')
        await expect(handler('skills:uninstall-project')({}, {
          name: 'junction-proj',
          projectPath: created.rootPath,
          projectSession,
        })).resolves.toEqual({ success: true })
        expect(fs.existsSync(projSkillDir)).toBe(false)
        expect(fs.readFileSync(preciousFile, 'utf8')).toBe('author precious manuscript')
        expect(rmSpy).not.toHaveBeenCalled()
      } finally {
        rmSpy.mockRestore()
      }
    } finally {
      projectAccess.invalidateCurrentSession()
      mocks.currentProjectPath = null
      fs.rmSync(projectParent, { recursive: true, force: true })
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('aligns GitHub inspection with post-install bundle parsing, blocks NFKC/case collisions, preserves failed-rollback backups, and keeps skills:list-project / uninstall-project read-only on missing roots', async () => {
    const refLinkUrl = 'https://github.com/acme/story-skill/blob/main/zh-ref.md'
    vi.stubGlobal('fetch', vi.fn(async () => skillResponse('---\n名称：缺失词表引用\n描述: >-\n  第一行\n  第二行\n---\n先读 [词表][vocab]。\n\n[vocab]: ./references/词表.md')))
    const inspectedRef = await handler('skills:inspect-github')({}, refLinkUrl) as {
      success: boolean
      inspection?: { compatible: boolean; reasons: string[]; metadata: { description: string } }
    }
    expect(inspectedRef).toMatchObject({
      success: true,
      inspection: {
        compatible: false,
        reasons: ['relative-reference'],
        metadata: { description: '第一行 第二行' },
      },
    })

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'scene-voice',
      markdown: '---\nname: scene-voice\n---\nBase skill.',
    })).resolves.toMatchObject({ success: true })
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'Scene-Voice',
      markdown: '---\nname: Scene-Voice\n---\nCase variant.',
    })).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/already installed|已安装/iu),
    })

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: '金庸（新修版）',
      markdown: '---\n名称：金庸（新修版）\n---\n全角括号版本。',
    })).resolves.toMatchObject({ success: true })
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: '金庸(新修版)',
      markdown: '---\n名称：金庸(新修版)\n---\n半角括号碰撞版本。',
    })).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/already installed|已安装/iu),
    })
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: '金庸(新修版)',
      overwrite: true,
      markdown: '---\n名称：金庸(新修版)\n---\n试图以异形目录名覆盖。',
    })).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/already installed|已安装/iu),
    })

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'prefix-conflict',
      markdown: '---\nname: prefix-conflict\n---\nTest.',
      bundledFiles: [
        { path: 'foo.md', content: 'file' },
        { path: 'foo.md/bar.md', content: 'nested' },
      ],
    })).resolves.toMatchObject({ success: false })

    const realRename = fs.renameSync
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (String(oldPath).includes('.staging-') && String(newPath).endsWith('scene-voice')) {
        fs.mkdirSync(String(newPath), { recursive: true })
        fs.writeFileSync(path.join(String(newPath), 'intruder.txt'), 'busy', 'utf8')
        throw Object.assign(new Error('ENOTEMPTY: directory not empty'), { code: 'ENOTEMPTY' })
      }
      return realRename(oldPath, newPath)
    })
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'scene-voice',
      overwrite: true,
      markdown: '---\nname: scene-voice\n---\nReplacement fails.',
    })).resolves.toMatchObject({ success: false })
    renameSpy.mockRestore()

    const userRootEntries = fs.readdirSync(path.join(velaHome, 'skills'))
    const preservedBackup = userRootEntries.find(name => name.startsWith('.backup-'))
    expect(preservedBackup).toBeDefined()
    expect(fs.readFileSync(path.join(velaHome, 'skills', preservedBackup!, 'SKILL.md'), 'utf8')).toContain('Base skill.')

    fs.mkdirSync(path.join(velaHome, 'skills', '.staging-leftover'), { recursive: true })
    fs.writeFileSync(path.join(velaHome, 'skills', '.staging-leftover', 'SKILL.md'), '---\nname: ghost\n---\nGhost.', 'utf8')
    const listedUser = await handler('skills:list-user')({}) as Array<{ name: string }>
    expect(listedUser.some(item => item.name.startsWith('.'))).toBe(false)

    const { projectAccess } = await import('../../services/project-access')
    const projectParent = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-list-proj-'))
    try {
      const created = projectAccess.createProject(projectParent, '列表与幂等卸载')
      const lease = projectAccess.beginSession(created)
      mocks.currentProjectPath = created.rootPath
      const projectSession = { projectId: created.projectId, projectPath: created.rootPath, leaseId: lease.leaseId }
      const projectSkillsRoot = path.join(created.rootPath, '.ai-novel', 'skills')

      expect(await handler('skills:list-project')({}, created.rootPath, projectSession)).toEqual([])
      expect(fs.existsSync(projectSkillsRoot)).toBe(false)

      await expect(handler('skills:uninstall-project')({}, {
        name: 'non-existent',
        projectPath: created.rootPath,
        projectSession,
      })).resolves.toEqual({ success: true })
      expect(fs.existsSync(projectSkillsRoot)).toBe(false)

      await expect(handler('skills:save-custom')({}, {
        scope: 'project',
        directoryName: '项目词表',
        markdown: '---\n名称：项目词表\n---\n遵循 references/词表.md。',
        bundledFiles: [{ path: 'references/词表.md', content: '词表正文。' }],
        projectPath: created.rootPath,
        projectSession,
      })).resolves.toMatchObject({ success: true })
      fs.mkdirSync(path.join(projectSkillsRoot, '.backup-leftover'), { recursive: true })
      fs.writeFileSync(path.join(projectSkillsRoot, '.backup-leftover', 'SKILL.md'), 'old', 'utf8')

      const listedProj = await handler('skills:list-project')({}, created.rootPath, projectSession) as Array<{
        name: string
        content: string
        bundledFiles?: Array<{ path: string; content: string }>
      }>
      expect(listedProj).toHaveLength(1)
      expect(listedProj[0]).toMatchObject({
        name: '项目词表',
        bundledFiles: [{ path: 'references/词表.md', content: '词表正文。' }],
      })
    } finally {
      projectAccess.invalidateCurrentSession()
      mocks.currentProjectPath = null
      fs.rmSync(projectParent, { recursive: true, force: true })
    }
  })

  it('installs non-SKILL.md Chinese GitHub URLs and supports project-scope install, save-custom, fork deduplication, atomic overwrite, and uninstall-project', async () => {
    const { projectAccess } = await import('../../services/project-access')
    const projectParent = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-skill-proj-'))
    try {
      const created = projectAccess.createProject(projectParent, '武侠测试书')
      const lease = projectAccess.beginSession(created)
      mocks.currentProjectPath = created.rootPath
      const projectSession = { projectId: created.projectId, projectPath: created.rootPath, leaseId: lease.leaseId }
      const staleSession = { ...projectSession, leaseId: 'stale-lease' }

      const zhGithubUrl = 'https://github.com/acme/%E5%B0%8F%E8%AF%B4%E6%8A%80%E8%83%BD/blob/main/%E6%AD%A6%E4%BE%A0/%E5%8F%A4%E9%A3%8E%E6%B6%A6%E8%89%B2.md'
      vi.stubGlobal('fetch', vi.fn(async () => skillResponse(`---
名称：古风：对话润色
语言：中文
阶段：修稿
---
少用现代口头语，动作与潜台词并重。`)))

      await expect(handler('skills:inspect-github')({}, zhGithubUrl)).resolves.toMatchObject({
        success: true,
        inspection: {
          compatible: true,
          metadata: { name: '古风：对话润色', language: 'zh-CN' },
        },
      })
      await expect(handler('skills:install-github')({}, zhGithubUrl, {
        scope: 'project',
        projectPath: created.rootPath,
        projectSession: staleSession,
      })).resolves.toMatchObject({ success: false })

      await handler('skills:inspect-github')({}, zhGithubUrl)
      await expect(handler('skills:install-github')({}, zhGithubUrl, {
        scope: 'project',
        projectPath: created.rootPath,
        projectSession,
      })).resolves.toMatchObject({
        success: true,
        skill: {
          name: '古风：对话润色',
          directoryName: '古风-对话润色',
          skillId: 'project:古风-对话润色',
          source: 'project',
        },
      })
      const projectSkillDir = path.join(created.rootPath, '.ai-novel', 'skills', '古风-对话润色')
      expect(fs.existsSync(path.join(projectSkillDir, '.pagekin-bundle.json'))).toBe(true)
      expect(fs.readFileSync(path.join(projectSkillDir, 'SKILL.md'), 'utf8')).toContain('少用现代口头语')

      const folder = writeLocalSkill('项目词表包', {
        'SKILL.md': '---\n名称：项目武侠词表\n语言：中文\n---\n参考 references/词表.md。',
        'references/词表.md': '原版词表内容。',
      })
      const picked = await handler('skills:inspect-dropped-path')(rendererEvent, folder) as PickResult
      await expect(handler('skills:install-local')(rendererEvent, picked.inspection!.candidateId, {
        scope: 'project',
        projectPath: created.rootPath,
        projectSession,
      })).resolves.toMatchObject({
        success: true,
        skill: { directoryName: '项目武侠词表', skillId: 'project:项目武侠词表', source: 'project' },
      })

      await expect(handler('skills:save-custom')({}, {
        scope: 'project',
        directoryName: '项目武侠词表',
        overwrite: true,
        markdown: '---\n名称：项目武侠词表\n语言：中文\n---\n更新后的正文，仍参考 references/词表.md。',
        projectPath: created.rootPath,
        projectSession,
      })).resolves.toMatchObject({
        success: true,
        skill: { directoryName: '项目武侠词表', skillId: 'project:项目武侠词表', source: 'project' },
      })
      expect(fs.readFileSync(path.join(created.rootPath, '.ai-novel', 'skills', '项目武侠词表', 'references', '词表.md'), 'utf8'))
        .toBe('原版词表内容。')

      const realWrite = fs.writeFileSync
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
        if (String(args[0]).includes('.staging-') && String(args[0]).endsWith('SKILL.md')) {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
        }
        return realWrite(...args)
      })
      await expect(handler('skills:save-custom')({}, {
        scope: 'project',
        directoryName: '项目武侠词表',
        overwrite: true,
        markdown: '---\n名称：项目武侠词表\n---\n这段写入会失败，不应覆盖旧文件。',
        projectPath: created.rootPath,
        projectSession,
      })).resolves.toMatchObject({ success: false })
      writeSpy.mockRestore()
      expect(fs.readFileSync(path.join(created.rootPath, '.ai-novel', 'skills', '项目武侠词表', 'SKILL.md'), 'utf8'))
        .toContain('更新后的正文')
      expect(fs.readFileSync(path.join(created.rootPath, '.ai-novel', 'skills', '项目武侠词表', 'references', '词表.md'), 'utf8'))
        .toBe('原版词表内容。')

      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        deduplicateDirectoryName: true,
        markdown: '---\n名称：古风：派生版\n语言：中文\n---\n派生版第一份。',
      })).resolves.toMatchObject({
        success: true,
        skill: { directoryName: '古风-派生版', skillId: 'user:古风-派生版', source: 'user' },
      })
      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        deduplicateDirectoryName: true,
        markdown: '---\n名称：古风：派生版\n语言：中文\n---\n派生版第二份。',
      })).resolves.toMatchObject({
        success: true,
        skill: { directoryName: '古风-派生版-2', skillId: 'user:古风-派生版-2', source: 'user' },
      })

      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        markdown: '---\n名称：非法工具技能\n---\n写作前先使用搜索工具查资料。',
      })).resolves.toMatchObject({ success: false })

      await expect(handler('skills:uninstall-project')({}, {
        name: '../project.json',
        projectPath: created.rootPath,
        projectSession,
      })).resolves.toMatchObject({ success: false })
      await expect(handler('skills:uninstall-project')({}, {
        name: '古风-对话润色',
        projectPath: created.rootPath,
        projectSession: staleSession,
      })).resolves.toMatchObject({ success: false })
      expect(fs.existsSync(projectSkillDir)).toBe(true)

      await expect(handler('skills:uninstall-project')({}, {
        name: '古风-对话润色',
        projectPath: created.rootPath,
        projectSession,
      })).resolves.toEqual({ success: true })
      expect(fs.existsSync(projectSkillDir)).toBe(false)
    } finally {
      projectAccess.invalidateCurrentSession()
      mocks.currentProjectPath = null
      fs.rmSync(projectParent, { recursive: true, force: true })
    }
  })

  it('resolves legacy NFD directories for uninstall and atomic overwrite, excludes NFKC/case collisions in listings, and rejects case-variant overwrite with alreadyInstalled', async () => {
    const { writingSkillBundleManifest } = await import('../../services/writing-skill-package')
    const userSkillsRoot = path.join(velaHome, 'skills')
    const nfdName = 'cafe\u0301'
    const nfcName = 'caf\u00e9'
    const nfdDir = path.join(userSkillsRoot, nfdName)
    fs.mkdirSync(path.join(nfdDir, 'references'), { recursive: true })
    const bundled = [{ path: 'references/tone.md', content: 'Dry cadence.' }]
    fs.writeFileSync(path.join(nfdDir, 'SKILL.md'), '---\nname: voice\n---\nFollow references/tone.md.', 'utf8')
    fs.writeFileSync(path.join(nfdDir, 'references', 'tone.md'), bundled[0].content, 'utf8')
    fs.writeFileSync(path.join(nfdDir, '.pagekin-bundle.json'), writingSkillBundleManifest(bundled), 'utf8')

    const initialList = await handler('skills:list-user')({}) as Array<{ name: string }>
    expect(initialList.map(entry => entry.name)).toEqual([nfcName])

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: nfcName,
      overwrite: true,
      markdown: '---\nname: voice\n---\nUpdated rules, still following references/tone.md.',
    })).resolves.toMatchObject({
      success: true,
      skill: { directoryName: nfcName, skillId: `user:${nfcName}` },
    })

    const entriesAfterOverwrite = fs.readdirSync(userSkillsRoot).filter(entry => !entry.startsWith('.'))
    expect(entriesAfterOverwrite).toEqual([nfcName])
    expect(fs.readFileSync(path.join(userSkillsRoot, nfcName, 'references', 'tone.md'), 'utf8')).toBe('Dry cadence.')

    await expect(handler('skills:uninstall-user')({}, nfcName)).resolves.toEqual({ success: true })
    expect(fs.readdirSync(userSkillsRoot).filter(entry => !entry.startsWith('.'))).toEqual([])

    fs.mkdirSync(nfdDir, { recursive: true })
    fs.writeFileSync(path.join(nfdDir, 'SKILL.md'), '---\nname: voice\n---\nLegacy NFD.', 'utf8')
    await expect(handler('skills:uninstall-user')({}, nfcName)).resolves.toEqual({ success: true })
    expect(fs.readdirSync(userSkillsRoot).filter(entry => !entry.startsWith('.'))).toEqual([])

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'Scene-Voice',
      markdown: '---\nname: Scene-Voice\n---\nUpper-case install.',
    })).resolves.toMatchObject({ success: true })
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'scene-voice',
      overwrite: true,
      markdown: '---\nname: scene-voice\n---\nCase-variant overwrite attempt.',
    })).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/(?:already installed|已安装).*Scene-Voice/iu),
    })

    const fullwidthDir = path.join(userSkillsRoot, '武侠（一）')
    const asciiParenDir = path.join(userSkillsRoot, '武侠(一)')
    fs.mkdirSync(fullwidthDir, { recursive: true })
    fs.mkdirSync(asciiParenDir, { recursive: true })
    fs.writeFileSync(path.join(fullwidthDir, 'SKILL.md'), '---\n名称：武侠甲\n---\n甲。', 'utf8')
    fs.writeFileSync(path.join(asciiParenDir, 'SKILL.md'), '---\n名称：武侠乙\n---\n乙。', 'utf8')
    const collidedList = await handler('skills:list-user')({}) as Array<{ name: string }>
    expect(collidedList.map(entry => entry.name)).toEqual(['Scene-Voice'])
  })

  it('preserves unmanaged files without silently adopting them during in-place edits while dropping unreferenced managed bundle files and rejecting hard links, aliases, and symlinks (C4)', async () => {
    const { writingSkillBundleManifest } = await import('../../services/writing-skill-package')
    const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
    const managedDir = path.join(velaHome, 'skills', 'managed-keep')
    fs.mkdirSync(path.join(managedDir, 'references'), { recursive: true })
    fs.mkdirSync(path.join(managedDir, 'dropped-only'), { recursive: true })
    fs.mkdirSync(path.join(managedDir, 'examples'), { recursive: true })
    fs.mkdirSync(path.join(managedDir, 'empty-notes'), { recursive: true })
    const initialManaged = '---\nname: managed-keep\n---\nFollow references/voice.md and dropped-only/old.md.'
    const initialBundled = [
      { path: 'references/voice.md', content: 'Keep dialogue crisp.' },
      { path: 'dropped-only/old.md', content: 'Old dropped reference.' },
    ]
    fs.writeFileSync(path.join(managedDir, 'SKILL.md'), initialManaged, 'utf8')
    fs.writeFileSync(path.join(managedDir, 'references', 'voice.md'), initialBundled[0].content, 'utf8')
    fs.writeFileSync(path.join(managedDir, 'dropped-only', 'old.md'), initialBundled[1].content, 'utf8')
    fs.writeFileSync(path.join(managedDir, '.pagekin-bundle.json'), writingSkillBundleManifest(initialBundled), 'utf8')
    fs.writeFileSync(path.join(managedDir, 'README.md'), '# Skill README\nKeep me.', 'utf8')
    fs.writeFileSync(path.join(managedDir, 'examples', 'script.py'), 'print("hello")\n', 'utf8')

    const withReadmeLink = '---\nname: managed-keep\n---\nFollow references/voice.md only. See [说明](README.md).'
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'managed-keep',
      overwrite: true,
      expectedContentSha256: sha256(initialManaged),
      markdown: withReadmeLink,
    })).resolves.toMatchObject({ success: true })

    expect(fs.readFileSync(path.join(managedDir, 'README.md'), 'utf8')).toBe('# Skill README\nKeep me.')
    expect(fs.readFileSync(path.join(managedDir, 'examples', 'script.py'), 'utf8')).toBe('print("hello")\n')
    expect(fs.existsSync(path.join(managedDir, 'empty-notes'))).toBe(true)
    expect(fs.readFileSync(path.join(managedDir, 'references', 'voice.md'), 'utf8')).toBe('Keep dialogue crisp.')
    expect(fs.existsSync(path.join(managedDir, 'dropped-only', 'old.md'))).toBe(false)
    expect(fs.existsSync(path.join(managedDir, 'dropped-only'))).toBe(false)
    const manifestAfterLink = JSON.parse(fs.readFileSync(path.join(managedDir, '.pagekin-bundle.json'), 'utf8')) as {
      files: Array<{ path: string }>
    }
    expect(manifestAfterLink.files.map(file => file.path)).toEqual(['references/voice.md'])

    const withoutReadmeLink = '---\nname: managed-keep\n---\nFollow references/voice.md only.'
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'managed-keep',
      overwrite: true,
      expectedContentSha256: sha256(withReadmeLink),
      markdown: withoutReadmeLink,
    })).resolves.toMatchObject({ success: true })
    expect(fs.readFileSync(path.join(managedDir, 'README.md'), 'utf8')).toBe('# Skill README\nKeep me.')

    const legacyDir = path.join(velaHome, 'skills', 'legacy-manual')
    fs.mkdirSync(path.join(legacyDir, 'references'), { recursive: true })
    fs.mkdirSync(path.join(legacyDir, 'examples'), { recursive: true })
    const legacyV1 = '---\nname: legacy-manual\n---\nKeep scenes vivid.'
    fs.writeFileSync(path.join(legacyDir, 'SKILL.md'), legacyV1, 'utf8')
    fs.writeFileSync(path.join(legacyDir, 'README.md'), 'Manual README', 'utf8')
    fs.writeFileSync(path.join(legacyDir, 'examples', 'script.py'), 'x = 1\n', 'utf8')
    fs.writeFileSync(path.join(legacyDir, 'references', 'guide.md'), 'Legacy guide text.', 'utf8')

    const legacyV2 = '---\nname: legacy-manual\n---\nKeep scenes vivid and tight.'
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'legacy-manual',
      overwrite: true,
      expectedContentSha256: sha256(legacyV1),
      markdown: legacyV2,
    })).resolves.toMatchObject({ success: true })

    expect(fs.existsSync(path.join(legacyDir, '.pagekin-bundle.json'))).toBe(false)
    expect(fs.readFileSync(path.join(legacyDir, 'README.md'), 'utf8')).toBe('Manual README')
    expect(fs.readFileSync(path.join(legacyDir, 'examples', 'script.py'), 'utf8')).toBe('x = 1\n')
    expect(fs.readFileSync(path.join(legacyDir, 'references', 'guide.md'), 'utf8')).toBe('Legacy guide text.')

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'legacy-manual',
      overwrite: true,
      expectedContentSha256: sha256(legacyV2),
      markdown: '---\nname: legacy-manual\n---\nNow cite references/guide.md.',
    })).resolves.toMatchObject({ success: false })
    expect(fs.existsSync(path.join(legacyDir, '.pagekin-bundle.json'))).toBe(false)
    expect(fs.readFileSync(path.join(legacyDir, 'SKILL.md'), 'utf8')).toBe(legacyV2)
    expect(fs.readFileSync(path.join(legacyDir, 'references', 'guide.md'), 'utf8')).toBe('Legacy guide text.')

    const nfkcAliasPath = path.join(managedDir, 'references', 'ｖｏｉｃｅ.md')
    fs.writeFileSync(nfkcAliasPath, 'Keep distinct unmanaged alias.', 'utf8')
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'managed-keep',
      overwrite: true,
      expectedContentSha256: sha256(withoutReadmeLink),
      markdown: '---\nname: managed-keep\n---\nShould reject canonical alias.',
    })).resolves.toMatchObject({ success: false })
    expect(fs.readFileSync(nfkcAliasPath, 'utf8')).toBe('Keep distinct unmanaged alias.')
    fs.rmSync(nfkcAliasPath)

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-c4-symlink-'))
    try {
      const outsideSecret = path.join(outsideDir, 'secret.txt')
      fs.writeFileSync(outsideSecret, 'outside', 'utf8')
      const hardLinkPath = path.join(managedDir, 'hardlinked-note.txt')
      fs.linkSync(outsideSecret, hardLinkPath)
      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        directoryName: 'managed-keep',
        overwrite: true,
        expectedContentSha256: sha256(withoutReadmeLink),
        markdown: '---\nname: managed-keep\n---\nShould fail closed on hard link.',
      })).resolves.toMatchObject({
        success: false,
        error: expect.stringMatching(/symbolic link/iu),
      })
      fs.rmSync(hardLinkPath)

      fs.symlinkSync(outsideDir, path.join(managedDir, 'linked-extra'), process.platform === 'win32' ? 'junction' : 'dir')

      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        directoryName: 'managed-keep',
        overwrite: true,
        expectedContentSha256: sha256(withoutReadmeLink),
        markdown: '---\nname: managed-keep\n---\nShould fail closed on inner symlink.',
      })).resolves.toMatchObject({
        success: false,
        error: expect.stringMatching(/symbolic link/iu),
      })
      expect(fs.readFileSync(path.join(managedDir, 'SKILL.md'), 'utf8')).toBe(withoutReadmeLink)
      expect(fs.readFileSync(path.join(managedDir, 'README.md'), 'utf8')).toBe('# Skill README\nKeep me.')
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('guards in-place edits with expectedContentSha256 including post-rename TOCTOU recovery, hard-link rejection, and repairing oversized or NUL-byte skills (C5)', async () => {
    const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
    const initialMarkdown = '---\nname: concurrency-guard\n---\nVersion one.'
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'concurrency-guard',
      markdown: initialMarkdown,
    })).resolves.toMatchObject({ success: true })

    const listedInitial = await handler('skills:list-user')({}) as Array<{ name: string; contentSha256?: string }>
    expect(listedInitial.find(item => item.name === 'concurrency-guard')?.contentSha256).toBe(sha256(initialMarkdown))

    const skillDir = path.join(velaHome, 'skills', 'concurrency-guard')
    const externalEdit = '---\nname: concurrency-guard\n---\nModified externally.'
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), externalEdit, 'utf8')

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'concurrency-guard',
      overwrite: true,
      expectedContentSha256: sha256(initialMarkdown),
      markdown: '---\nname: concurrency-guard\n---\nStale editor overwrite.',
    })).resolves.toMatchObject({
      success: false,
      error: 'This skill was modified or deleted on disk. Reload and try again.',
    })
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(externalEdit)

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'concurrency-guard',
      overwrite: true,
      expectedContentSha256: 'not-a-valid-sha256',
      markdown: '---\nname: concurrency-guard\n---\nInvalid expected.',
    })).resolves.toMatchObject({ success: false })

    const racingExternalEdit = '---\nname: concurrency-guard\n---\nChanged during staging.'
    const realWriteFile = fs.writeFileSync
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
      const result = realWriteFile(...args)
      if (String(args[0]).includes('.staging-') && String(args[0]).endsWith('SKILL.md')) {
        realWriteFile(path.join(skillDir, 'SKILL.md'), racingExternalEdit, 'utf8')
      }
      return result
    })
    try {
      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        directoryName: 'concurrency-guard',
        overwrite: true,
        expectedContentSha256: sha256(externalEdit),
        markdown: '---\nname: concurrency-guard\n---\nLost race edit.',
      })).resolves.toMatchObject({
        success: false,
        error: 'This skill was modified or deleted on disk. Reload and try again.',
      })
    } finally {
      writeSpy.mockRestore()
    }
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(racingExternalEdit)

    const midSwapExternalEdit = '---\nname: concurrency-guard\n---\nChanged right before backup rename.'
    const realRename = fs.renameSync
    let injectedMidSwap = false
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (!injectedMidSwap && String(newPath).includes('.backup-')) {
        injectedMidSwap = true
        realWriteFile(path.join(String(oldPath), 'SKILL.md'), midSwapExternalEdit, 'utf8')
      }
      return realRename(oldPath, newPath)
    })
    try {
      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        directoryName: 'concurrency-guard',
        overwrite: true,
        expectedContentSha256: sha256(racingExternalEdit),
        markdown: '---\nname: concurrency-guard\n---\nMust abort after backup verification.',
      })).resolves.toMatchObject({
        success: false,
        error: 'This skill was modified or deleted on disk. Reload and try again.',
      })
    } finally {
      renameSpy.mockRestore()
    }
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(midSwapExternalEdit)
    expect(fs.readdirSync(path.join(velaHome, 'skills')).some(name => name.startsWith('.backup-'))).toBe(false)

    const oversizedSkillDir = path.join(velaHome, 'skills', 'oversized-repair')
    fs.mkdirSync(oversizedSkillDir, { recursive: true })
    const oversizedOriginal = `---\nname: oversized-repair\n---\n${'a'.repeat(70 * 1024)}\0trailing`
    fs.writeFileSync(path.join(oversizedSkillDir, 'SKILL.md'), oversizedOriginal, 'utf8')
    const listedOversized = await handler('skills:list-user')({}) as Array<{ name: string; contentSha256?: string }>
    const oversizedEntry = listedOversized.find(item => item.name === 'oversized-repair')
    expect(oversizedEntry?.contentSha256).toBe(sha256(oversizedOriginal))

    const repairedMarkdown = '---\nname: oversized-repair\n---\nTrimmed below 64 KiB cleanly.'
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'oversized-repair',
      overwrite: true,
      expectedContentSha256: oversizedEntry!.contentSha256,
      markdown: repairedMarkdown,
    })).resolves.toMatchObject({ success: true })
    expect(fs.readFileSync(path.join(oversizedSkillDir, 'SKILL.md'), 'utf8')).toBe(repairedMarkdown)

    const hardLinkedOutside = path.join(pickRoot, 'external-skill.md')
    fs.writeFileSync(hardLinkedOutside, midSwapExternalEdit, 'utf8')
    fs.rmSync(path.join(skillDir, 'SKILL.md'))
    fs.linkSync(hardLinkedOutside, path.join(skillDir, 'SKILL.md'))
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'concurrency-guard',
      overwrite: true,
      expectedContentSha256: sha256(midSwapExternalEdit),
      markdown: '---\nname: concurrency-guard\n---\nReject hard-linked SKILL.md cleanly.',
    })).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/symbolic link/iu),
    })

    fs.rmSync(skillDir, { recursive: true, force: true })
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'concurrency-guard',
      overwrite: true,
      expectedContentSha256: sha256(midSwapExternalEdit),
      markdown: '---\nname: concurrency-guard\n---\nMust not resurrect deleted dir.',
    })).resolves.toMatchObject({
      success: false,
      error: 'This skill was modified or deleted on disk. Reload and try again.',
    })
    expect(fs.existsSync(skillDir)).toBe(false)

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'never-existed',
      overwrite: true,
      markdown: '---\nname: never-existed\n---\nMust not create missing dir on overwrite.',
    })).resolves.toMatchObject({
      success: false,
      error: 'This skill was modified or deleted on disk. Reload and try again.',
    })
    expect(fs.existsSync(path.join(velaHome, 'skills', 'never-existed'))).toBe(false)
  })

  it('revalidates unmanaged files in backup before commit, matches legacy manifest-free inspection parity, and hashes raw SKILL.md bytes', async () => {
    const { inspectInstalledWritingSkill } = await import('../../../src/shared/writing-skills')
    const sha256Bytes = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
    const sha256Text = (value: string) => sha256Bytes(Buffer.from(value, 'utf8'))

    const raceDir = path.join(velaHome, 'skills', 'unmanaged-race')
    fs.mkdirSync(raceDir, { recursive: true })
    const raceSkillMd = '---\nname: unmanaged-race\n---\nKeep dialogue natural.'
    fs.writeFileSync(path.join(raceDir, 'SKILL.md'), raceSkillMd, 'utf8')
    fs.writeFileSync(path.join(raceDir, 'README.md'), 'Initial README', 'utf8')

    const realRename = fs.renameSync
    let injectedModify = false
    const modifySpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (!injectedModify && String(newPath).includes('.backup-')) {
        injectedModify = true
        fs.writeFileSync(path.join(String(oldPath), 'README.md'), 'Edited externally mid-save', 'utf8')
        fs.writeFileSync(path.join(String(oldPath), 'added-mid-save.txt'), 'Brand new unmanaged file', 'utf8')
      }
      return realRename(oldPath, newPath)
    })
    try {
      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        directoryName: 'unmanaged-race',
        overwrite: true,
        expectedContentSha256: sha256Text(raceSkillMd),
        markdown: '---\nname: unmanaged-race\n---\nUpdated dialogue rules.',
      })).resolves.toMatchObject({
        success: false,
        error: 'This skill was modified or deleted on disk. Reload and try again.',
      })
    } finally {
      modifySpy.mockRestore()
    }
    expect(fs.readFileSync(path.join(raceDir, 'SKILL.md'), 'utf8')).toBe(raceSkillMd)
    expect(fs.readFileSync(path.join(raceDir, 'README.md'), 'utf8')).toBe('Edited externally mid-save')
    expect(fs.readFileSync(path.join(raceDir, 'added-mid-save.txt'), 'utf8')).toBe('Brand new unmanaged file')
    expect(fs.readdirSync(path.join(velaHome, 'skills')).some(name => name.startsWith('.backup-') || name.startsWith('.staging-'))).toBe(false)

    const outsideTarget = path.join(pickRoot, 'mid-swap-outside.txt')
    fs.writeFileSync(outsideTarget, 'outside secret', 'utf8')
    let injectedHardLink = false
    const linkSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (!injectedHardLink && String(newPath).includes('.backup-')) {
        injectedHardLink = true
        fs.linkSync(outsideTarget, path.join(String(oldPath), 'hardlinked-mid-save.txt'))
      }
      return realRename(oldPath, newPath)
    })
    try {
      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        directoryName: 'unmanaged-race',
        overwrite: true,
        expectedContentSha256: sha256Text(raceSkillMd),
        markdown: '---\nname: unmanaged-race\n---\nMust abort on mid-swap hard link.',
      })).resolves.toMatchObject({
        success: false,
        error: 'This skill was modified or deleted on disk. Reload and try again.',
      })
    } finally {
      linkSpy.mockRestore()
    }
    expect(fs.existsSync(path.join(raceDir, 'hardlinked-mid-save.txt'))).toBe(true)
    expect(fs.readFileSync(path.join(raceDir, 'SKILL.md'), 'utf8')).toBe(raceSkillMd)

    const legacyParityDir = path.join(velaHome, 'skills', 'legacy-parity')
    fs.mkdirSync(legacyParityDir, { recursive: true })
    const legacyInitial = '---\nname: legacy-parity\n---\nInitial legacy body.'
    fs.writeFileSync(path.join(legacyParityDir, 'SKILL.md'), legacyInitial, 'utf8')
    const selfRelativeMarkdown = '---\nname: legacy-parity\n---\nSee [this](./SKILL.md#tips).'
    const reloadInspection = inspectInstalledWritingSkill(selfRelativeMarkdown, { status: 'none' }, 'legacy-parity')
    expect(reloadInspection.compatible).toBe(false)
    expect(reloadInspection.reasons).toContain('relative-reference')

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'legacy-parity',
      overwrite: true,
      expectedContentSha256: sha256Text(legacyInitial),
      markdown: selfRelativeMarkdown,
    })).resolves.toMatchObject({ success: false })
    expect(fs.existsSync(path.join(legacyParityDir, '.pagekin-bundle.json'))).toBe(false)
    expect(fs.readFileSync(path.join(legacyParityDir, 'SKILL.md'), 'utf8')).toBe(legacyInitial)

    const manifestedParityDir = path.join(velaHome, 'skills', 'manifested-parity')
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'manifested-parity',
      markdown: '---\nname: manifested-parity\n---\nInitial manifested body.',
    })).resolves.toMatchObject({ success: true })
    const manifestedInitial = fs.readFileSync(path.join(manifestedParityDir, 'SKILL.md'), 'utf8')
    const manifestedSelfRelative = '---\nname: manifested-parity\n---\nSee [this](./SKILL.md#tips).'
    expect(inspectInstalledWritingSkill(manifestedSelfRelative, { status: 'intact', files: [] }, 'manifested-parity').compatible).toBe(true)
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'manifested-parity',
      overwrite: true,
      expectedContentSha256: sha256Text(manifestedInitial),
      markdown: manifestedSelfRelative,
    })).resolves.toMatchObject({ success: true })

    const rawBytesDir = path.join(velaHome, 'skills', 'raw-byte-hash')
    fs.mkdirSync(rawBytesDir, { recursive: true })
    const bytesFf = Buffer.concat([Buffer.from('---\nname: raw-byte-hash\n---\nByte ', 'utf8'), Buffer.from([0xff])])
    const bytesFe = Buffer.concat([Buffer.from('---\nname: raw-byte-hash\n---\nByte ', 'utf8'), Buffer.from([0xfe])])
    fs.writeFileSync(path.join(rawBytesDir, 'SKILL.md'), bytesFf)

    const listFf = await handler('skills:list-user')({}) as Array<{ name: string; contentSha256?: string }>
    const entryFf = listFf.find(item => item.name === 'raw-byte-hash')
    expect(entryFf?.contentSha256).toBe(sha256Bytes(bytesFf))

    fs.writeFileSync(path.join(rawBytesDir, 'SKILL.md'), bytesFe)
    const listFe = await handler('skills:list-user')({}) as Array<{ name: string; contentSha256?: string }>
    const entryFe = listFe.find(item => item.name === 'raw-byte-hash')
    expect(entryFe?.contentSha256).toBe(sha256Bytes(bytesFe))
    expect(entryFe?.contentSha256).not.toBe(entryFf?.contentSha256)

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'raw-byte-hash',
      overwrite: true,
      expectedContentSha256: entryFf!.contentSha256,
      markdown: '---\nname: raw-byte-hash\n---\nClean UTF-8 repair.',
    })).resolves.toMatchObject({
      success: false,
      error: 'This skill was modified or deleted on disk. Reload and try again.',
    })
    expect(fs.readFileSync(path.join(rawBytesDir, 'SKILL.md')).equals(bytesFe)).toBe(true)

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'raw-byte-hash',
      overwrite: true,
      expectedContentSha256: entryFe!.contentSha256,
      markdown: '---\nname: raw-byte-hash\n---\nClean UTF-8 repair.',
    })).resolves.toMatchObject({ success: true })

    const { writingSkillBundleManifest } = await import('../../services/writing-skill-package')
    const managedRaceDir = path.join(velaHome, 'skills', 'managed-bundle-race')
    fs.mkdirSync(path.join(managedRaceDir, 'references'), { recursive: true })
    fs.mkdirSync(path.join(managedRaceDir, 'dropped-only'), { recursive: true })
    const managedRaceSkillMd = '---\nname: managed-bundle-race\n---\nFollow references/voice.md and dropped-only/old.md.'
    const managedRaceFiles = [
      { path: 'references/voice.md', content: 'Original kept voice.' },
      { path: 'dropped-only/old.md', content: 'Original dropped rule.' },
    ]
    const managedManifestJson = writingSkillBundleManifest(managedRaceFiles)
    fs.writeFileSync(path.join(managedRaceDir, 'SKILL.md'), managedRaceSkillMd, 'utf8')
    fs.writeFileSync(path.join(managedRaceDir, 'references', 'voice.md'), managedRaceFiles[0].content, 'utf8')
    fs.writeFileSync(path.join(managedRaceDir, 'dropped-only', 'old.md'), managedRaceFiles[1].content, 'utf8')
    fs.writeFileSync(path.join(managedRaceDir, '.pagekin-bundle.json'), managedManifestJson, 'utf8')

    let injectedKeptEdit = false
    const keptSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (!injectedKeptEdit && String(newPath).includes('.backup-')) {
        injectedKeptEdit = true
        fs.writeFileSync(path.join(String(oldPath), 'references', 'voice.md'), 'Externally edited kept voice.', 'utf8')
      }
      return realRename(oldPath, newPath)
    })
    try {
      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        directoryName: 'managed-bundle-race',
        overwrite: true,
        expectedContentSha256: sha256Text(managedRaceSkillMd),
        markdown: '---\nname: managed-bundle-race\n---\nUpdated body citing references/voice.md.',
      })).resolves.toMatchObject({
        success: false,
        error: 'This skill was modified or deleted on disk. Reload and try again.',
      })
    } finally {
      keptSpy.mockRestore()
    }
    expect(fs.readFileSync(path.join(managedRaceDir, 'references', 'voice.md'), 'utf8')).toBe('Externally edited kept voice.')
    fs.writeFileSync(path.join(managedRaceDir, 'references', 'voice.md'), managedRaceFiles[0].content, 'utf8')

    let injectedDroppedEdit = false
    const droppedSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (!injectedDroppedEdit && String(newPath).includes('.backup-')) {
        injectedDroppedEdit = true
        fs.writeFileSync(path.join(String(oldPath), 'dropped-only', 'old.md'), 'Externally edited dropped rule.', 'utf8')
      }
      return realRename(oldPath, newPath)
    })
    try {
      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        directoryName: 'managed-bundle-race',
        overwrite: true,
        expectedContentSha256: sha256Text(managedRaceSkillMd),
        markdown: '---\nname: managed-bundle-race\n---\nUpdated body dropping old reference, citing references/voice.md.',
      })).resolves.toMatchObject({
        success: false,
        error: 'This skill was modified or deleted on disk. Reload and try again.',
      })
    } finally {
      droppedSpy.mockRestore()
    }
    expect(fs.readFileSync(path.join(managedRaceDir, 'dropped-only', 'old.md'), 'utf8')).toBe('Externally edited dropped rule.')
    fs.writeFileSync(path.join(managedRaceDir, 'dropped-only', 'old.md'), managedRaceFiles[1].content, 'utf8')

    let injectedManifestEdit = false
    const manifestSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (!injectedManifestEdit && String(newPath).includes('.backup-')) {
        injectedManifestEdit = true
        fs.writeFileSync(path.join(String(oldPath), '.pagekin-bundle.json'), `${managedManifestJson}\n`, 'utf8')
      }
      return realRename(oldPath, newPath)
    })
    try {
      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        directoryName: 'managed-bundle-race',
        overwrite: true,
        expectedContentSha256: sha256Text(managedRaceSkillMd),
        markdown: '---\nname: managed-bundle-race\n---\nUpdated body citing references/voice.md.',
      })).resolves.toMatchObject({
        success: false,
        error: 'This skill was modified or deleted on disk. Reload and try again.',
      })
    } finally {
      manifestSpy.mockRestore()
    }
    expect(fs.readFileSync(path.join(managedRaceDir, '.pagekin-bundle.json'), 'utf8')).toBe(`${managedManifestJson}\n`)

    let injectedLegacyManifest = false
    const legacyManifestSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (!injectedLegacyManifest && String(newPath).includes('.backup-')) {
        injectedLegacyManifest = true
        fs.writeFileSync(path.join(String(oldPath), '.pagekin-bundle.json'), writingSkillBundleManifest([]), 'utf8')
      }
      return realRename(oldPath, newPath)
    })
    try {
      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        directoryName: 'legacy-parity',
        overwrite: true,
        expectedContentSha256: sha256Text(legacyInitial),
        markdown: '---\nname: legacy-parity\n---\nClean updated legacy body.',
      })).resolves.toMatchObject({
        success: false,
        error: 'This skill was modified or deleted on disk. Reload and try again.',
      })
    } finally {
      legacyManifestSpy.mockRestore()
    }
    expect(fs.existsSync(path.join(legacyParityDir, '.pagekin-bundle.json'))).toBe(true)
    expect(fs.readFileSync(path.join(legacyParityDir, 'SKILL.md'), 'utf8')).toBe(legacyInitial)

    const bundleConcurrencyDir = path.join(velaHome, 'skills', 'bundle-concurrency-guard')
    fs.mkdirSync(path.join(bundleConcurrencyDir, 'references'), { recursive: true })
    const bundleConcurrencySkillMd = '---\nname: bundle-concurrency-guard\n---\nFollow references/style.md.'
    const initialRefFiles = [{ path: 'references/style.md', content: 'Version 1 style.' }]
    fs.writeFileSync(path.join(bundleConcurrencyDir, 'SKILL.md'), bundleConcurrencySkillMd, 'utf8')
    fs.writeFileSync(path.join(bundleConcurrencyDir, 'references', 'style.md'), initialRefFiles[0].content, 'utf8')
    fs.writeFileSync(path.join(bundleConcurrencyDir, '.pagekin-bundle.json'), writingSkillBundleManifest(initialRefFiles), 'utf8')

    const initialBundleList = await handler('skills:list-user')({}) as Array<{
      name: string
      contentSha256?: string
      managedBundleSha256?: string
    }>
    const listedBefore = initialBundleList.find(item => item.name === 'bundle-concurrency-guard')
    expect(listedBefore?.managedBundleSha256).toMatch(/^[a-f0-9]{64}$/u)

    const updatedRefFiles = [{ path: 'references/style.md', content: 'Version 2 external style.' }]
    fs.writeFileSync(path.join(bundleConcurrencyDir, 'references', 'style.md'), updatedRefFiles[0].content, 'utf8')
    fs.writeFileSync(path.join(bundleConcurrencyDir, '.pagekin-bundle.json'), writingSkillBundleManifest(updatedRefFiles), 'utf8')

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'bundle-concurrency-guard',
      overwrite: true,
      expectedContentSha256: listedBefore!.contentSha256,
      expectedManagedBundleSha256: listedBefore!.managedBundleSha256,
      markdown: '---\nname: bundle-concurrency-guard\n---\nStale editor save without reloading updated reference.',
    })).resolves.toMatchObject({
      success: false,
      error: 'This skill was modified or deleted on disk. Reload and try again.',
    })
    expect(fs.readFileSync(path.join(bundleConcurrencyDir, 'references', 'style.md'), 'utf8')).toBe('Version 2 external style.')
    expect(fs.readFileSync(path.join(bundleConcurrencyDir, 'SKILL.md'), 'utf8')).toBe(bundleConcurrencySkillMd)

    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'bundle-concurrency-guard',
      overwrite: true,
      expectedContentSha256: listedBefore!.contentSha256,
      expectedManagedBundleSha256: 'not-valid-hex',
      markdown: '---\nname: bundle-concurrency-guard\n---\nInvalid hash rejected.',
    })).resolves.toMatchObject({ success: false })

    const reloadedBundleList = await handler('skills:list-user')({}) as Array<{
      name: string
      contentSha256?: string
      managedBundleSha256?: string
    }>
    const listedAfter = reloadedBundleList.find(item => item.name === 'bundle-concurrency-guard')
    expect(listedAfter?.managedBundleSha256).not.toBe(listedBefore?.managedBundleSha256)
    await expect(handler('skills:save-custom')({}, {
      scope: 'user',
      directoryName: 'bundle-concurrency-guard',
      overwrite: true,
      expectedContentSha256: listedAfter!.contentSha256,
      expectedManagedBundleSha256: listedAfter!.managedBundleSha256,
      markdown: '---\nname: bundle-concurrency-guard\n---\nFresh editor save citing references/style.md.',
    })).resolves.toMatchObject({ success: true })
    expect(fs.readFileSync(path.join(bundleConcurrencyDir, 'references', 'style.md'), 'utf8')).toBe('Version 2 external style.')

    const beforeExplicit = (await handler('skills:list-user')({}) as Array<{
      name: string
      contentSha256?: string
      managedBundleSha256?: string
    }>).find(item => item.name === 'bundle-concurrency-guard')!
    let injectedExplicitRace = false
    const explicitRaceSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (!injectedExplicitRace && String(newPath).includes('.backup-')) {
        injectedExplicitRace = true
        fs.writeFileSync(path.join(String(oldPath), 'references', 'style.md'), 'Version 3 mid-explicit-swap style.', 'utf8')
      }
      return realRename(oldPath, newPath)
    })
    try {
      await expect(handler('skills:save-custom')({}, {
        scope: 'user',
        directoryName: 'bundle-concurrency-guard',
        overwrite: true,
        expectedContentSha256: beforeExplicit.contentSha256,
        expectedManagedBundleSha256: beforeExplicit.managedBundleSha256,
        markdown: '---\nname: bundle-concurrency-guard\n---\nExplicit bundle replacement citing references/style.md.',
        bundledFiles: [{ path: 'references/style.md', content: 'Replaced style.' }],
      })).resolves.toMatchObject({
        success: false,
        error: 'This skill was modified or deleted on disk. Reload and try again.',
      })
    } finally {
      explicitRaceSpy.mockRestore()
    }
    expect(fs.readFileSync(path.join(bundleConcurrencyDir, 'references', 'style.md'), 'utf8')).toBe('Version 3 mid-explicit-swap style.')
  })

  it('keeps writingSkill error catalog keys unified without inline shadowing in app-errors', async () => {
    const { messages } = await import('../../../src/i18n/core')
    expect(messages['zh-CN']['error.writingSkillLocalSourceInvalid']).toBe('所选的本机 Skill 文件或文件夹不可用。')
    expect(messages['en-US']['error.writingSkillLocalSourceInvalid']).toBe('The selected local skill file or folder cannot be used.')
    expect(messages['ja-JP']['error.writingSkillLocalSourceInvalid']).toBe('選択したローカルの Skill ファイルまたはフォルダーは使えません。')
    expect(messages['zh-CN']['error.writingSkillNameUnsupported']).toContain('请去掉控制符')
    expect(messages['zh-CN']['error.writingSkillUrlNotSkillMarkdown']).toContain('.md/.markdown/.txt')
    expect(messages['en-US']['error.writingSkillUrlNotSkillMarkdown']).toContain('.md/.markdown/.txt')
    expect(messages['ja-JP']['error.writingSkillUrlNotSkillMarkdown']).toContain('.md/.markdown/.txt')
    expect(messages['en-US']['error.writingSkillMarkdownMissing']).toContain('single skill text file')
  })
})
