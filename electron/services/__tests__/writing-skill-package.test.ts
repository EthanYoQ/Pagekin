import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  copyUnmanagedSkillEntriesToStagingSync,
  hashInstalledSkillMarkdownSync,
  hashManagedBundleSnapshotSync,
  hashUnmanagedSkillEntriesSync,
  loadLocalWritingSkill,
  MAX_FOLDER_DEPTH,
  MAX_FOLDER_ENTRIES,
  MAX_UNMANAGED_COPY_BYTES,
  MAX_ZIP_ARCHIVE_BYTES,
  readInstalledSkillFile,
  readInstalledWritingSkillBundle,
  readInstalledWritingSkillBundleSnapshotSync,
  removeOwnedSkillDirectorySync,
  WRITING_SKILL_BUNDLE_MANIFEST,
  writingSkillBundleManifest,
  WritingSkillPackageError,
} from '../writing-skill-package'
import { extractSafeZipEntries, SafeZipError } from '../safe-zip-reader'
import { buildZipArchive } from './zip-archive-fixture'

let parent = ''

beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-skill-file-'))
  fs.mkdirSync(path.join(parent, 'skill'))
  fs.writeFileSync(path.join(parent, 'skill', 'voice.md'), 'inside')
  fs.writeFileSync(path.join(parent, 'outside.md'), 'outside')
})

afterEach(() => {
  fs.rmSync(parent, { recursive: true, force: true })
})

describe('readInstalledSkillFile', () => {
  it('reads a plain file inside the skill directory', () => {
    expect(readInstalledSkillFile(path.join(parent, 'skill'), 'voice.md')?.toString('utf8')).toBe('inside')
  })

  it.each(['../outside.md', './voice.md'])('refuses the dot segment in %s', relativePath => {
    expect(() => readInstalledSkillFile(path.join(parent, 'skill'), relativePath)).toThrow('WRITING_SKILL_FILE_UNSAFE')
  })
})

describe('loadLocalWritingSkill for .txt, .zip, and Chinese bundle manifests', () => {
  it('loads a standalone Chinese .txt skill file and derives its fallback name from the filename', () => {
    const txtPath = path.join(parent, '金庸武侠润色.txt')
    fs.writeFileSync(txtPath, '---\n语言：中文\n阶段：修稿\n---\n以短促招式与留白传达人物心绪。', 'utf8')

    const loaded = loadLocalWritingSkill({ kind: 'file', path: txtPath })
    expect(loaded.sourceName).toBe('金庸武侠润色.txt')
    expect(loaded.bundledFiles).toEqual([])
    expect(loaded.inspection).toMatchObject({
      compatible: true,
      metadata: {
        name: '金庸武侠润色',
        language: 'zh-CN',
        stage: 'refinement',
      },
    })
  })

  it('loads a root-level .zip skill package with deflate and store Chinese reference files', () => {
    const zipPath = path.join(parent, '武侠包.zip')
    fs.writeFileSync(zipPath, buildZipArchive([
      {
        name: 'SKILL.md',
        method: 8,
        data: '---\n名称：金庸武侠：古风润色\n语言：中文\n阶段：修稿\n---\n遵循 references/武侠词表.md 与 [句式](references/古风句式.txt)。',
      },
      {
        name: 'references/武侠词表.md',
        method: 0,
        data: '刀光宜敛，忌堆砌形容词。',
      },
      {
        name: 'references/古风句式.txt',
        method: 8,
        data: '对话不出现现代网络口头禅。',
      },
    ]))

    const loaded = loadLocalWritingSkill({ kind: 'file', path: zipPath })
    expect(loaded.sourceName).toBe('武侠包.zip')
    expect(loaded.inspection).toMatchObject({
      compatible: true,
      metadata: { name: '金庸武侠：古风润色', language: 'zh-CN', stage: 'refinement' },
      bundledFiles: ['references/武侠词表.md', 'references/古风句式.txt'],
    })
    expect(loaded.bundledFiles).toEqual([
      { path: 'references/武侠词表.md', content: '刀光宜敛，忌堆砌形容词。' },
      { path: 'references/古风句式.txt', content: '对话不出现现代网络口头禅。' },
    ])
  })

  it('unwraps a single top-level directory inside .zip, ignores __MACOSX and dot files, and reports skipped files', () => {
    const zipPath = path.join(parent, 'archive.zip')
    fs.writeFileSync(zipPath, buildZipArchive([
      { name: '__MACOSX/._SKILL.md', data: 'appledouble' },
      { name: '去AI味润色/.DS_Store', data: 'finder' },
      { name: '去AI味润色/SKILL.md', data: '---\n描述：减少套话\n---\n参考 references/高频套话.md。' },
      { name: '去AI味润色/references/高频套话.md', data: '删掉“空气仿佛凝固了”。' },
      { name: '去AI味润色/scripts/lint.py', data: 'print(1)' },
    ]))

    const loaded = loadLocalWritingSkill({ kind: 'file', path: zipPath })
    expect(loaded.inspection).toMatchObject({
      compatible: true,
      metadata: { name: '去AI味润色', description: '减少套话' },
      bundledFiles: ['references/高频套话.md'],
    })
    expect(loaded.skippedFiles).toEqual(['scripts/lint.py'])
  })

  it('imports a .zip containing only a single .md or .txt file as a single-file skill and decodes GB18030 filenames', () => {
    const singleTxtZip = path.join(parent, 'single.zip')
    fs.writeFileSync(singleTxtZip, buildZipArchive([
      { name: '古风对话打磨.txt', data: '人物对话须贴合身份阶层。' },
    ]))
    const single = loadLocalWritingSkill({ kind: 'file', path: singleTxtZip })
    expect(single.inspection).toMatchObject({
      compatible: true,
      metadata: { name: '古风对话打磨' },
      bundledFiles: [],
    })

    const gbkZip = path.join(parent, 'gbk.zip')
    const gbkName = Buffer.from([0xbd, 0xf0, 0xd3, 0xb9, 0x2f, 0x53, 0x4b, 0x49, 0x4c, 0x4c, 0x2e, 0x6d, 0x64])
    fs.writeFileSync(gbkZip, buildZipArchive([
      { name: gbkName, flags: 0, data: '保留江湖人物行止气度。' },
    ]))
    const gbkLoaded = loadLocalWritingSkill({ kind: 'file', path: gbkZip })
    expect(gbkLoaded.inspection.metadata.name).toBe('金庸')
  })

  it.each([
    ['parent escape ../', [{ name: '../outside.md', data: 'escape' }], 'SOURCE_INVALID'],
    ['nested escape a/../../outside.md', [{ name: 'a/../../outside.md', data: 'escape' }], 'SOURCE_INVALID'],
    ['backslash escape ..\\outside.md', [{ name: '..\\outside.md', data: 'escape' }], 'SOURCE_INVALID'],
    ['absolute POSIX path', [{ name: '/etc/passwd', data: 'escape' }], 'SOURCE_INVALID'],
    ['Windows drive path', [{ name: 'C:/evil/SKILL.md', data: 'escape' }], 'SOURCE_INVALID'],
    ['POSIX symlink external attribute', [
      { name: 'SKILL.md', data: 'Write.' },
      { name: 'references/link.md', data: '../outside.md', externalAttributes: (0o120777 << 16) >>> 0 },
    ], 'SYMLINK'],
    ['DOS reparse point external attribute', [
      { name: 'SKILL.md', data: 'Write.' },
      { name: 'references/junction.md', data: 'target', externalAttributes: 0x0400 },
    ], 'SYMLINK'],
    ['NFKC duplicate filenames inside .zip', [
      { name: 'SKILL.md', data: 'Write.' },
      { name: 'references/词表（一）.md', data: 'one' },
      { name: 'references/词表(一).md', data: 'two' },
    ], 'SOURCE_INVALID'],
    ['file vs parent directory prefix conflict inside .zip', [
      { name: 'SKILL.md', data: 'Write.' },
      { name: 'foo.md', data: 'file' },
      { name: 'foo.md/bar.md', data: 'child' },
    ], 'SOURCE_INVALID'],
    ['falsely declared 0-byte deflated entry', [
      { name: 'SKILL.md', data: 'Write.' },
      { name: 'README.md', method: 8, data: 'non-empty', uncompressedSizeOverride: 0 },
    ], 'SOURCE_INVALID'],
    ['entry count over MAX_FOLDER_ENTRIES', Array.from({ length: MAX_FOLDER_ENTRIES + 2 }, (_, i) => ({
      name: i === 0 ? 'SKILL.md' : `extra-${i}.md`,
      data: 'x',
    })), 'FOLDER_TOO_LARGE'],
    ['uncompressed total over 2 MiB', [
      { name: 'SKILL.md', data: 'Write.' },
      { name: 'assets/huge.bin', data: Buffer.alloc(2 * 1024 * 1024 + 1024, 0x61) },
    ], 'FOLDER_TOO_LARGE'],
    ['forged header decompression bomb', [
      { name: 'SKILL.md', data: Buffer.alloc(128 * 1024, 0x61), uncompressedSizeOverride: 32 },
    ], 'SOURCE_INVALID'],
    ['binary NUL byte disguised as SKILL.md', [
      { name: 'SKILL.md', data: Buffer.from([0x23, 0x20, 0x00, 0x61]) },
    ], 'SKILL_MD_INVALID'],
    ['multi-file zip missing SKILL.md', [
      { name: 'a.md', data: 'one' },
      { name: 'b.md', data: 'two' },
    ], 'SKILL_MD_MISSING'],
  ] as const)('rejects malicious or malformed .zip (%s)', (_label, entries, expectedCode) => {
    const zipPath = path.join(parent, 'unsafe.zip')
    fs.writeFileSync(zipPath, buildZipArchive(entries))
    expect(() => loadLocalWritingSkill({ kind: 'file', path: zipPath })).toThrowError(
      new WritingSkillPackageError(expectedCode),
    )
  })

  it('accepts a valid 0-byte deflated entry and a zipped Git repository with >800 hidden .git entries', () => {
    const emptyDeflateZip = path.join(parent, 'empty-deflate.zip')
    fs.writeFileSync(emptyDeflateZip, buildZipArchive([
      { name: 'SKILL.md', method: 8, data: '---\nname: clean-zip\n---\nKeep scenes active.' },
      { name: 'README.md', method: 8, data: '' },
    ]))
    const loadedEmpty = loadLocalWritingSkill({ kind: 'file', path: emptyDeflateZip })
    expect(loadedEmpty.inspection.compatible).toBe(true)
    expect(loadedEmpty.skippedFiles).toEqual(['README.md'])

    const gitRepoZip = path.join(parent, 'git-repo.zip')
    const gitEntries = Array.from({ length: 950 }, (_, index) => ({
      name: `武侠仓库/.git/objects/aa/obj-${index}`,
      method: 0 as const,
      data: 'x',
    }))
    fs.writeFileSync(gitRepoZip, buildZipArchive([
      ...gitEntries,
      { name: '武侠仓库/.git/logs/refs/remotes/origin/feat/wuxia/deep-branch/', method: 0, data: '' },
      { name: '武侠仓库/.git/logs/refs/remotes/origin/feat/wuxia/deep-branch/history', method: 0, data: 'reflog' },
      { name: '__MACOSX/武侠仓库/a/b/c/d/e/f/._SKILL.md', method: 0, data: 'appledouble' },
      { name: '武侠仓库/references/', method: 0, data: '' },
      { name: '武侠仓库/SKILL.md', data: '---\n名称：武侠仓库\n---\n遵循 references/武侠词表.md。' },
      { name: '武侠仓库/references/武侠词表.md', data: '招式干脆。' },
    ]))
    const loadedRepo = loadLocalWritingSkill({ kind: 'file', path: gitRepoZip })
    expect(loadedRepo.inspection).toMatchObject({
      compatible: true,
      metadata: { name: '武侠仓库' },
      bundledFiles: ['references/武侠词表.md'],
    })
  })

  it('normalizes macOS NFD filenames in listFolderFiles so bundled NFD files are not misreported in skippedFiles', () => {
    const nfdFolder = path.join(parent, 'nfd-folder')
    fs.mkdirSync(path.join(nfdFolder, 'references'), { recursive: true })
    fs.writeFileSync(path.join(nfdFolder, 'SKILL.md'), '---\nname: nfd-skill\n---\nFollow references/\u00e9clair.md.', 'utf8')
    fs.writeFileSync(path.join(nfdFolder, 'references', 'e\u0301clair.md'), 'Crisp pastry prose.', 'utf8')
    fs.writeFileSync(path.join(nfdFolder, 'n\u0303ote.md'), 'Unreferenced note.', 'utf8')

    const loaded = loadLocalWritingSkill({ kind: 'folder', path: nfdFolder })
    expect(loaded.inspection).toMatchObject({
      compatible: true,
      bundledFiles: ['references/\u00e9clair.md'],
    })
    expect(loaded.skippedFiles).toEqual(['\u00f1ote.md'])
  })

  it('reads an installed skill bundle manifest containing Chinese reference file paths', () => {
    const skillDir = path.join(parent, '金庸武侠-古风润色')
    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true })
    const files = [{ path: 'references/武侠词表.md', content: '刀剑招式宜精炼。' }]
    fs.writeFileSync(path.join(skillDir, 'references', '武侠词表.md'), files[0].content, 'utf8')
    fs.writeFileSync(path.join(skillDir, WRITING_SKILL_BUNDLE_MANIFEST), writingSkillBundleManifest(files), 'utf8')

    const bundle = readInstalledWritingSkillBundle(relative => readInstalledSkillFile(skillDir, relative))
    expect(bundle).toEqual({ status: 'intact', files })
  })

  it('tolerates ./ entries from zip -r . and enforces consistent directory and file depth bounds', () => {
    const dotSlashZip = path.join(parent, 'dot-slash.zip')
    fs.writeFileSync(dotSlashZip, buildZipArchive([
      { name: './', method: 0, data: '' },
      { name: './.git/HEAD', method: 0, data: 'ref: refs/heads/main' },
      { name: './SKILL.md', data: '---\n名称：点斜杠包\n---\n参考 references/a/b/词表.md。' },
      { name: './references/', method: 0, data: '' },
      { name: './references/a/b/词表.md', data: '四段路径附带文件。' },
    ]))

    const loadedDotSlash = loadLocalWritingSkill({ kind: 'file', path: dotSlashZip })
    expect(loadedDotSlash.inspection).toMatchObject({
      compatible: true,
      metadata: { name: '点斜杠包' },
      bundledFiles: ['references/a/b/词表.md'],
    })
    expect(loadedDotSlash.bundledFiles).toEqual([{ path: 'references/a/b/词表.md', content: '四段路径附带文件。' }])

    for (const badDotPath of ['./../outside.md', 'a//b.md', '.']) {
      expect(() => extractSafeZipEntries(buildZipArchive([{ name: badDotPath, data: 'bad' }]), {
        maxVisibleEntries: MAX_FOLDER_ENTRIES,
        maxDirectoryDepth: MAX_FOLDER_DEPTH + 1,
      }), badDotPath).toThrowError(new SafeZipError('SOURCE_INVALID'))
    }

    const maxDepthOk = buildZipArchive([
      { name: 'd1/d2/', method: 0, data: '' },
      { name: 'd1/d2/file.md', data: 'ok' },
    ])
    expect([...extractSafeZipEntries(maxDepthOk, { maxVisibleEntries: 10, maxDirectoryDepth: 2 }).keys()]).toEqual(['d1/d2/file.md'])

    const dirTooDeep = buildZipArchive([{ name: 'd1/d2/d3/', method: 0, data: '' }])
    expect(() => extractSafeZipEntries(dirTooDeep, { maxVisibleEntries: 10, maxDirectoryDepth: 2 }))
      .toThrowError(new SafeZipError('FOLDER_TOO_LARGE'))

    const fileTooDeep = buildZipArchive([{ name: 'd1/d2/d3/file.md', data: 'too deep' }])
    expect(() => extractSafeZipEntries(fileTooDeep, { maxVisibleEntries: 10, maxDirectoryDepth: 2 }))
      .toThrowError(new SafeZipError('FOLDER_TOO_LARGE'))
  })

  it('enforces MAX_ZIP_ARCHIVE_BYTES via fstatSync and bounded fd reads even if the archive grows after stat', () => {
    const oversizedZip = path.join(parent, 'oversized.zip')
    fs.writeFileSync(oversizedZip, Buffer.alloc(MAX_ZIP_ARCHIVE_BYTES + 1024, 0x50))

    expect(() => loadLocalWritingSkill({ kind: 'file', path: oversizedZip })).toThrowError(
      new WritingSkillPackageError('FOLDER_TOO_LARGE'),
    )

    const realLstat = fs.lstatSync
    const realFstat = fs.fstatSync
    const realRead = fs.readSync
    let totalReadBytes = 0
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stat = realLstat(target, options as never)
      if (String(target) === oversizedZip) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size: 128 })
      }
      return stat
    }) as typeof fs.lstatSync)
    const fstatSpy = vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: fs.StatSyncOptions) => {
      const stat = realFstat(fd, options as never)
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size: 128 })
    }) as typeof fs.fstatSync)
    const readSpy = vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const count = realRead(...args)
      totalReadBytes += count
      return count
    }) as typeof fs.readSync)

    try {
      expect(() => loadLocalWritingSkill({ kind: 'file', path: oversizedZip })).toThrowError(
        new WritingSkillPackageError('FOLDER_TOO_LARGE'),
      )
      expect(totalReadBytes).toBe(MAX_ZIP_ARCHIVE_BYTES + 1)
    } finally {
      readSpy.mockRestore()
      fstatSpy.mockRestore()
      lstatSpy.mockRestore()
    }
  })
})

describe('copyUnmanagedSkillEntriesToStagingSync', () => {
  it('copies unmanaged files, binary assets, and empty subdirectories while skipping SKILL.md, bundle manifest, and managed paths', () => {
    const existing = path.join(parent, 'existing-skill')
    const staging = path.join(parent, 'staging-skill')
    fs.mkdirSync(path.join(existing, 'references'), { recursive: true })
    fs.mkdirSync(path.join(existing, 'dropped-dir'), { recursive: true })
    fs.mkdirSync(path.join(existing, 'examples'), { recursive: true })
    fs.mkdirSync(path.join(existing, 'empty-dir'), { recursive: true })
    fs.mkdirSync(path.join(staging, 'references'), { recursive: true })

    fs.writeFileSync(path.join(existing, 'SKILL.md'), 'old skill', 'utf8')
    fs.writeFileSync(path.join(existing, WRITING_SKILL_BUNDLE_MANIFEST), '{}', 'utf8')
    fs.writeFileSync(path.join(existing, 'references', 'kept.md'), 'old kept', 'utf8')
    fs.writeFileSync(path.join(existing, 'references', 'notes.txt'), 'unmanaged sibling', 'utf8')
    fs.writeFileSync(path.join(existing, 'dropped-dir', 'old.md'), 'dropped managed', 'utf8')
    fs.writeFileSync(path.join(existing, 'README.md'), '# README', 'utf8')
    fs.writeFileSync(path.join(existing, 'examples', 'script.py'), 'print(42)\n', 'utf8')
    const binaryBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02])
    fs.writeFileSync(path.join(existing, 'examples', 'badge.bin'), binaryBytes)

    fs.writeFileSync(path.join(staging, 'SKILL.md'), 'new skill', 'utf8')
    fs.writeFileSync(path.join(staging, WRITING_SKILL_BUNDLE_MANIFEST), '{"version":1,"files":[]}\n', 'utf8')
    fs.writeFileSync(path.join(staging, 'references', 'kept.md'), 'new kept', 'utf8')

    const copyResult = copyUnmanagedSkillEntriesToStagingSync({
      existingDirectory: existing,
      stagingDirectory: staging,
      managedPaths: ['references/kept.md', 'dropped-dir/old.md'],
    })

    expect(copyResult.unmanagedTreeSha256).toMatch(/^[a-f0-9]{64}$/u)
    expect(hashUnmanagedSkillEntriesSync(existing, ['references/kept.md', 'dropped-dir/old.md'])).toBe(
      copyResult.unmanagedTreeSha256,
    )

    expect(fs.readFileSync(path.join(staging, 'SKILL.md'), 'utf8')).toBe('new skill')
    expect(fs.readFileSync(path.join(staging, 'references', 'kept.md'), 'utf8')).toBe('new kept')
    expect(fs.readFileSync(path.join(staging, 'references', 'notes.txt'), 'utf8')).toBe('unmanaged sibling')
    expect(fs.readFileSync(path.join(staging, 'README.md'), 'utf8')).toBe('# README')
    expect(fs.readFileSync(path.join(staging, 'examples', 'script.py'), 'utf8')).toBe('print(42)\n')
    expect(fs.readFileSync(path.join(staging, 'examples', 'badge.bin')).equals(binaryBytes)).toBe(true)
    expect(fs.existsSync(path.join(staging, 'empty-dir'))).toBe(true)
    expect(fs.existsSync(path.join(staging, 'dropped-dir', 'old.md'))).toBe(false)
    expect(fs.existsSync(path.join(staging, 'dropped-dir'))).toBe(false)

    fs.writeFileSync(path.join(existing, 'README.md'), '# README edited', 'utf8')
    expect(hashUnmanagedSkillEntriesSync(existing, ['references/kept.md', 'dropped-dir/old.md'])).not.toBe(
      copyResult.unmanagedTreeSha256,
    )
    fs.writeFileSync(path.join(existing, 'README.md'), '# README', 'utf8')
    expect(hashUnmanagedSkillEntriesSync(existing, ['references/kept.md', 'dropped-dir/old.md'])).toBe(
      copyResult.unmanagedTreeSha256,
    )
    fs.writeFileSync(path.join(existing, 'added.txt'), 'extra', 'utf8')
    expect(hashUnmanagedSkillEntriesSync(existing, ['references/kept.md', 'dropped-dir/old.md'])).not.toBe(
      copyResult.unmanagedTreeSha256,
    )
    fs.rmSync(path.join(existing, 'added.txt'))
    fs.rmdirSync(path.join(existing, 'empty-dir'))
    expect(hashUnmanagedSkillEntriesSync(existing, ['references/kept.md', 'dropped-dir/old.md'])).not.toBe(
      copyResult.unmanagedTreeSha256,
    )
  })

  it('preserves source file mode bits, propagates staging closeSync failures, and rejects ELOOP or inode swaps', () => {
    const modeExisting = path.join(parent, 'mode-existing')
    const modeStaging = path.join(parent, 'mode-staging')
    fs.mkdirSync(modeExisting, { recursive: true })
    fs.mkdirSync(modeStaging, { recursive: true })
    const scriptPath = path.join(modeExisting, 'run.sh')
    fs.writeFileSync(scriptPath, '#!/bin/sh\necho hi\n', 'utf8')

    const realFstat = fs.fstatSync
    const realOpen = fs.openSync
    const observedDestModes: Array<number | string | null | undefined> = []
    const fstatSpy = vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: fs.StatSyncOptions) => {
      const stat = realFstat(fd, options as never)
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mode: (stat.mode & ~0o777) | 0o755 })
    }) as typeof fs.fstatSync)
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
      if (String(target) === path.join(modeStaging, 'run.sh')) {
        observedDestModes.push(mode)
      }
      return realOpen(target, flags as never, mode as never)
    }) as typeof fs.openSync)
    try {
      copyUnmanagedSkillEntriesToStagingSync({
        existingDirectory: modeExisting,
        stagingDirectory: modeStaging,
        managedPaths: [],
      })
      expect(observedDestModes).toEqual([0o755])
      if (process.platform !== 'win32') {
        expect(fs.statSync(path.join(modeStaging, 'run.sh')).mode & 0o777).toBe(0o755)
      }
    } finally {
      openSpy.mockRestore()
      fstatSpy.mockRestore()
    }

    const closeFailStaging = path.join(parent, 'close-fail-staging')
    fs.mkdirSync(closeFailStaging, { recursive: true })
    const realClose = fs.closeSync
    let destFdToFail: number | undefined
    const captureOpenSpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
      const fd = realOpen(target, flags as never, mode as never)
      if (String(target) === path.join(closeFailStaging, 'run.sh')) {
        destFdToFail = fd
      }
      return fd
    }) as typeof fs.openSync)
    const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation((fd: number) => {
      if (destFdToFail !== undefined && fd === destFdToFail) {
        realClose(fd)
        throw Object.assign(new Error('EIO: delayed write flush failed'), { code: 'EIO' })
      }
      return realClose(fd)
    })
    try {
      expect(() => copyUnmanagedSkillEntriesToStagingSync({
        existingDirectory: modeExisting,
        stagingDirectory: closeFailStaging,
        managedPaths: [],
      })).toThrow(/EIO: delayed write flush failed/u)
    } finally {
      closeSpy.mockRestore()
      captureOpenSpy.mockRestore()
    }

    const eloopOpenSpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
      if (String(target) === scriptPath) {
        throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' })
      }
      return realOpen(target, flags as never, mode as never)
    }) as typeof fs.openSync)
    try {
      expect(() => hashUnmanagedSkillEntriesSync(modeExisting, [])).toThrowError(new WritingSkillPackageError('SYMLINK'))
    } finally {
      eloopOpenSpy.mockRestore()
    }

    const swappedInoSpy = vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: fs.StatSyncOptions) => {
      const stat = realFstat(fd, options as never)
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: stat.ino + 999 })
    }) as typeof fs.fstatSync)
    try {
      expect(() => hashUnmanagedSkillEntriesSync(modeExisting, [])).toThrowError(new WritingSkillPackageError('SYMLINK'))
    } finally {
      swappedInoSpy.mockRestore()
    }
  })

  it('snapshots and revalidates managed bundle manifests and files consistently', () => {
    const bundleDir = path.join(parent, 'managed-snapshot')
    fs.mkdirSync(path.join(bundleDir, 'references'), { recursive: true })
    const files = [
      { path: 'references/a.md', content: 'Alpha.' },
      { path: 'references/b.md', content: 'Beta.' },
    ]
    fs.writeFileSync(path.join(bundleDir, 'references', 'a.md'), files[0].content, 'utf8')
    fs.writeFileSync(path.join(bundleDir, 'references', 'b.md'), files[1].content, 'utf8')
    fs.writeFileSync(path.join(bundleDir, WRITING_SKILL_BUNDLE_MANIFEST), writingSkillBundleManifest(files), 'utf8')

    const snapshot = readInstalledWritingSkillBundleSnapshotSync(bundleDir)
    expect(snapshot.bundle).toEqual({ status: 'intact', files })
    expect(snapshot.hasManifest).toBe(true)
    expect(hashManagedBundleSnapshotSync(bundleDir, snapshot.managedPaths, true)).toBe(snapshot.managedTreeSha256)

    fs.writeFileSync(path.join(bundleDir, 'references', 'b.md'), 'Beta edited.', 'utf8')
    expect(hashManagedBundleSnapshotSync(bundleDir, snapshot.managedPaths, true)).not.toBe(snapshot.managedTreeSha256)
  })

  it('changes unmanaged tree digest when a regular file permission mode changes', () => {
    const modeHashDir = path.join(parent, 'unmanaged-mode-hash')
    fs.mkdirSync(modeHashDir, { recursive: true })
    const notePath = path.join(modeHashDir, 'README.md')
    fs.writeFileSync(notePath, 'Keep permissions.', 'utf8')
    fs.chmodSync(notePath, 0o644)
    try {
      const writableHash = hashUnmanagedSkillEntriesSync(modeHashDir, [])
      fs.chmodSync(notePath, 0o444)
      const readOnlyHash = hashUnmanagedSkillEntriesSync(modeHashDir, [])
      expect(readOnlyHash).not.toBe(writableHash)
      fs.chmodSync(notePath, 0o644)
      expect(hashUnmanagedSkillEntriesSync(modeHashDir, [])).toBe(writableHash)
    } finally {
      fs.chmodSync(notePath, 0o644)
    }

    const dirModeRoot = path.join(parent, 'unmanaged-dir-mode')
    const nestedDir = path.join(dirModeRoot, 'outer', 'inner')
    fs.mkdirSync(nestedDir, { recursive: true })
    fs.writeFileSync(path.join(nestedDir, 'note.txt'), 'nested', 'utf8')
    const realLstat = fs.lstatSync
    let simulatedDirMode = 0o755
    const dirModeSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stat = realLstat(target, options as never)
      if (String(target) === nestedDir) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mode: (stat.mode & ~0o777) | simulatedDirMode })
      }
      return stat
    }) as typeof fs.lstatSync)
    try {
      const hash755 = hashUnmanagedSkillEntriesSync(dirModeRoot, [])
      simulatedDirMode = 0o700
      const hash700 = hashUnmanagedSkillEntriesSync(dirModeRoot, [])
      expect(hash700).not.toBe(hash755)
    } finally {
      dirModeSpy.mockRestore()
    }

    if (process.platform !== 'win32') {
      const posixStaging = path.join(parent, 'unmanaged-dir-mode-staging')
      fs.mkdirSync(posixStaging, { recursive: true })
      fs.chmodSync(nestedDir, 0o550)
      fs.chmodSync(path.join(dirModeRoot, 'outer'), 0o750)
      try {
        copyUnmanagedSkillEntriesToStagingSync({
          existingDirectory: dirModeRoot,
          stagingDirectory: posixStaging,
          managedPaths: [],
        })
        expect(fs.statSync(path.join(posixStaging, 'outer', 'inner')).mode & 0o777).toBe(0o550)
        expect(fs.statSync(path.join(posixStaging, 'outer')).mode & 0o777).toBe(0o750)
        removeOwnedSkillDirectorySync(posixStaging)
        expect(fs.existsSync(posixStaging)).toBe(false)
      } finally {
        fs.chmodSync(path.join(dirModeRoot, 'outer'), 0o755)
        fs.chmodSync(nestedDir, 0o755)
        if (fs.existsSync(posixStaging)) {
          fs.chmodSync(path.join(posixStaging, 'outer'), 0o755)
          fs.chmodSync(path.join(posixStaging, 'outer', 'inner'), 0o755)
        }
      }
    }

    const nfcNfdDir = path.join(parent, 'nfc-nfd-dir-collision')
    fs.mkdirSync(path.join(nfcNfdDir, 'caf\u00e9'), { recursive: true })
    const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target) === nfcNfdDir) {
        return [
          { name: 'caf\u00e9', isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false },
          { name: 'cafe\u0301', isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false },
        ]
      }
      return []
    }) as unknown as typeof fs.readdirSync)
    const lstatNfdSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      const targetStr = String(target)
      if (targetStr.endsWith('cafe\u0301')) {
        return realLstat(path.join(nfcNfdDir, 'caf\u00e9'), options as never)
      }
      return realLstat(target, options as never)
    }) as typeof fs.lstatSync)
    try {
      expect(() => hashUnmanagedSkillEntriesSync(nfcNfdDir, [])).toThrowError(new WritingSkillPackageError('SOURCE_INVALID'))
    } finally {
      lstatNfdSpy.mockRestore()
      readdirSpy.mockRestore()
    }
  })

  it('rejects symlinks and excessive depth or entry counts fail-closed', () => {
    const symlinkExisting = path.join(parent, 'symlink-existing')
    const symlinkStaging = path.join(parent, 'symlink-staging')
    const outside = path.join(parent, 'outside-target')
    fs.mkdirSync(symlinkExisting, { recursive: true })
    fs.mkdirSync(symlinkStaging, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    fs.symlinkSync(outside, path.join(symlinkExisting, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')

    expect(() => copyUnmanagedSkillEntriesToStagingSync({
      existingDirectory: symlinkExisting,
      stagingDirectory: symlinkStaging,
      managedPaths: [],
    })).toThrowError(new WritingSkillPackageError('SYMLINK'))

    const deepExisting = path.join(parent, 'deep-existing')
    const deepStaging = path.join(parent, 'deep-staging')
    fs.mkdirSync(path.join(deepExisting, 'a', 'b', 'c', 'd'), { recursive: true })
    fs.mkdirSync(deepStaging, { recursive: true })

    expect(() => copyUnmanagedSkillEntriesToStagingSync({
      existingDirectory: deepExisting,
      stagingDirectory: deepStaging,
      managedPaths: [],
    })).toThrowError(new WritingSkillPackageError('FOLDER_TOO_LARGE'))
  })

  it('rejects hard links, symlinked root directory, unmanaged byte cap overflow, and canonical-key aliases without dropping files', () => {
    const hardLinkExisting = path.join(parent, 'hardlink-existing')
    const hardLinkStaging = path.join(parent, 'hardlink-staging')
    fs.mkdirSync(hardLinkExisting, { recursive: true })
    fs.mkdirSync(hardLinkStaging, { recursive: true })
    const outsideSecret = path.join(parent, 'outside-secret.txt')
    fs.writeFileSync(outsideSecret, 'secret', 'utf8')
    fs.linkSync(outsideSecret, path.join(hardLinkExisting, 'linked-note.txt'))

    expect(() => copyUnmanagedSkillEntriesToStagingSync({
      existingDirectory: hardLinkExisting,
      stagingDirectory: hardLinkStaging,
      managedPaths: [],
    })).toThrowError(new WritingSkillPackageError('SYMLINK'))

    const hardLinkFolder = path.join(parent, 'hardlink-import-folder')
    fs.mkdirSync(path.join(hardLinkFolder, 'references'), { recursive: true })
    fs.writeFileSync(path.join(hardLinkFolder, 'SKILL.md'), '---\nname: hardlink-import\n---\nFollow references/voice.md.', 'utf8')
    fs.linkSync(outsideSecret, path.join(hardLinkFolder, 'references', 'voice.md'))
    expect(loadLocalWritingSkill({ kind: 'folder', path: hardLinkFolder }).inspection).toMatchObject({
      compatible: false,
      reasons: expect.arrayContaining(['relative-reference']),
    })

    const rootTarget = path.join(parent, 'root-target')
    const rootLink = path.join(parent, 'root-link')
    fs.mkdirSync(rootTarget, { recursive: true })
    fs.symlinkSync(rootTarget, rootLink, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => copyUnmanagedSkillEntriesToStagingSync({
      existingDirectory: rootLink,
      stagingDirectory: path.join(parent, 'root-link-staging'),
      managedPaths: [],
    })).toThrowError(new WritingSkillPackageError('SYMLINK'))

    const rootFile = path.join(parent, 'root-file.txt')
    fs.writeFileSync(rootFile, 'not a dir', 'utf8')
    expect(() => copyUnmanagedSkillEntriesToStagingSync({
      existingDirectory: rootFile,
      stagingDirectory: path.join(parent, 'root-file-staging'),
      managedPaths: [],
    })).toThrowError(new WritingSkillPackageError('SOURCE_INVALID'))

    const hugeExisting = path.join(parent, 'huge-existing')
    const hugeStaging = path.join(parent, 'huge-staging')
    fs.mkdirSync(hugeExisting, { recursive: true })
    fs.mkdirSync(hugeStaging, { recursive: true })
    const hugeFile = path.join(hugeExisting, 'huge.bin')
    fs.writeFileSync(hugeFile, 'small')
    const realLstat = fs.lstatSync
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stat = realLstat(target, options as never)
      if (String(target) === hugeFile) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size: MAX_UNMANAGED_COPY_BYTES + 1 })
      }
      return stat
    }) as typeof fs.lstatSync)
    try {
      expect(() => copyUnmanagedSkillEntriesToStagingSync({
        existingDirectory: hugeExisting,
        stagingDirectory: hugeStaging,
        managedPaths: [],
      })).toThrowError(new WritingSkillPackageError('FOLDER_TOO_LARGE'))
      expect(fs.existsSync(path.join(hugeStaging, 'huge.bin'))).toBe(false)
    } finally {
      lstatSpy.mockRestore()
    }

    const nfkcManagedExisting = path.join(parent, 'nfkc-managed-existing')
    const nfkcManagedStaging = path.join(parent, 'nfkc-managed-staging')
    fs.mkdirSync(path.join(nfkcManagedExisting, 'references'), { recursive: true })
    fs.mkdirSync(nfkcManagedStaging, { recursive: true })
    fs.writeFileSync(path.join(nfkcManagedExisting, 'SKILL.md'), 'skill', 'utf8')
    fs.writeFileSync(path.join(nfkcManagedExisting, 'references', 'voice.md'), 'managed', 'utf8')
    fs.writeFileSync(path.join(nfkcManagedExisting, 'references', 'ｖｏｉｃｅ.md'), 'unmanaged nfkc sibling', 'utf8')
    expect(() => copyUnmanagedSkillEntriesToStagingSync({
      existingDirectory: nfkcManagedExisting,
      stagingDirectory: nfkcManagedStaging,
      managedPaths: ['references/voice.md'],
    })).toThrowError(new WritingSkillPackageError('SOURCE_INVALID'))

    const caseAliasExisting = path.join(parent, 'case-alias-existing')
    const caseAliasStaging = path.join(parent, 'case-alias-staging')
    fs.mkdirSync(path.join(caseAliasExisting, 'references'), { recursive: true })
    fs.mkdirSync(caseAliasStaging, { recursive: true })
    fs.writeFileSync(path.join(caseAliasExisting, 'SKILL.md'), 'skill', 'utf8')
    fs.writeFileSync(path.join(caseAliasExisting, 'references', 'Voice.md'), 'distinct cased sibling', 'utf8')
    expect(() => copyUnmanagedSkillEntriesToStagingSync({
      existingDirectory: caseAliasExisting,
      stagingDirectory: caseAliasStaging,
      managedPaths: ['references/voice.md'],
    })).toThrowError(new WritingSkillPackageError('SOURCE_INVALID'))

    const rootAliasExisting = path.join(parent, 'root-alias-existing')
    const rootAliasStaging = path.join(parent, 'root-alias-staging')
    fs.mkdirSync(rootAliasExisting, { recursive: true })
    fs.mkdirSync(rootAliasStaging, { recursive: true })
    fs.writeFileSync(path.join(rootAliasExisting, 'SKILL.md'), 'real', 'utf8')
    fs.writeFileSync(path.join(rootAliasExisting, 'ＳＫＩＬＬ.md'), 'nfkc root sibling', 'utf8')
    expect(() => copyUnmanagedSkillEntriesToStagingSync({
      existingDirectory: rootAliasExisting,
      stagingDirectory: rootAliasStaging,
      managedPaths: [],
    })).toThrowError(new WritingSkillPackageError('SOURCE_INVALID'))

    const lowerRootExisting = path.join(parent, 'lower-root-existing')
    const lowerRootStaging = path.join(parent, 'lower-root-staging')
    fs.mkdirSync(lowerRootExisting, { recursive: true })
    fs.mkdirSync(lowerRootStaging, { recursive: true })
    fs.writeFileSync(path.join(lowerRootExisting, 'skill.md'), 'lowercase alias', 'utf8')
    expect(() => copyUnmanagedSkillEntriesToStagingSync({
      existingDirectory: lowerRootExisting,
      stagingDirectory: lowerRootStaging,
      managedPaths: [],
    })).toThrowError(new WritingSkillPackageError('SOURCE_INVALID'))
  })
})

describe('hashInstalledSkillMarkdownSync', () => {
  it('hashes oversized and NUL-containing SKILL.md consistently with UTF-8 sha256 while rejecting hard links and missing files', () => {
    const oversizedDir = path.join(parent, 'oversized-skill')
    fs.mkdirSync(oversizedDir, { recursive: true })
    const oversizedText = `---\nname: huge\n---\n${'文'.repeat(30_000)}\0tail`
    fs.writeFileSync(path.join(oversizedDir, 'SKILL.md'), oversizedText, 'utf8')
    const expected = createHash('sha256').update(oversizedText, 'utf8').digest('hex')
    expect(hashInstalledSkillMarkdownSync(oversizedDir)).toBe(expected)

    const linkedDir = path.join(parent, 'linked-skill-md')
    fs.mkdirSync(linkedDir, { recursive: true })
    fs.linkSync(path.join(oversizedDir, 'SKILL.md'), path.join(linkedDir, 'SKILL.md'))
    expect(() => hashInstalledSkillMarkdownSync(linkedDir)).toThrowError(new WritingSkillPackageError('SYMLINK'))

    const emptyDir = path.join(parent, 'missing-skill-md')
    fs.mkdirSync(emptyDir, { recursive: true })
    expect(() => hashInstalledSkillMarkdownSync(emptyDir)).toThrowError(new WritingSkillPackageError('SKILL_MD_MISSING'))

    const malformedDir = path.join(parent, 'malformed-utf8-skill')
    fs.mkdirSync(malformedDir, { recursive: true })
    const rawFf = Buffer.concat([Buffer.from('---\nname: raw-bytes\n---\n', 'utf8'), Buffer.from([0xff])])
    const rawFe = Buffer.concat([Buffer.from('---\nname: raw-bytes\n---\n', 'utf8'), Buffer.from([0xfe])])
    fs.writeFileSync(path.join(malformedDir, 'SKILL.md'), rawFf)
    const hashFf = hashInstalledSkillMarkdownSync(malformedDir)
    expect(hashFf).toBe(createHash('sha256').update(rawFf).digest('hex'))
    fs.writeFileSync(path.join(malformedDir, 'SKILL.md'), rawFe)
    const hashFe = hashInstalledSkillMarkdownSync(malformedDir)
    expect(hashFe).toBe(createHash('sha256').update(rawFe).digest('hex'))
    expect(hashFe).not.toBe(hashFf)

    const realOpen = fs.openSync
    const eloopSpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
      if (String(target) === path.join(malformedDir, 'SKILL.md')) {
        throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' })
      }
      return realOpen(target, flags as never, mode as never)
    }) as typeof fs.openSync)
    try {
      expect(() => hashInstalledSkillMarkdownSync(malformedDir)).toThrowError(new WritingSkillPackageError('SYMLINK'))
    } finally {
      eloopSpy.mockRestore()
    }
  })
})
