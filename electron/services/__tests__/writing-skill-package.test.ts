import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  loadLocalWritingSkill,
  MAX_FOLDER_ENTRIES,
  readInstalledSkillFile,
  readInstalledWritingSkillBundle,
  WRITING_SKILL_BUNDLE_MANIFEST,
  writingSkillBundleManifest,
  WritingSkillPackageError,
} from '../writing-skill-package'

interface ZipFixtureEntry {
  name: string | Buffer
  data?: string | Buffer
  method?: 0 | 8
  flags?: number
  externalAttributes?: number
  uncompressedSizeOverride?: number
}

function buildZipArchive(entries: readonly ZipFixtureEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const utf8 = typeof entry.name === 'string'
    const nameBytes: Buffer = typeof entry.name === 'string' ? Buffer.from(entry.name, 'utf8') : entry.name
    const rawData = entry.data === undefined
      ? Buffer.alloc(0)
      : typeof entry.data === 'string'
        ? Buffer.from(entry.data, 'utf8')
        : entry.data
    const method = entry.method ?? 8
    const compressed = method === 8 ? zlib.deflateRawSync(rawData) : rawData
    const crc = zlib.crc32(rawData) >>> 0
    const flags = entry.flags ?? (utf8 ? 0x0800 : 0)
    const uncompressedSize = entry.uncompressedSizeOverride ?? rawData.length
    const externalAttributes = entry.externalAttributes ?? 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(uncompressedSize, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)

    localParts.push(local, nameBytes, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(uncompressedSize, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(externalAttributes >>> 0, 38)
    central.writeUInt32LE(offset, 42)

    centralParts.push(central, nameBytes)
    offset += local.length + nameBytes.length + compressed.length
  }

  const centralBuffer = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuffer, eocd])
}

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

  it('reads an installed skill bundle manifest containing Chinese reference file paths', () => {
    const skillDir = path.join(parent, '金庸武侠-古风润色')
    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true })
    const files = [{ path: 'references/武侠词表.md', content: '刀剑招式宜精炼。' }]
    fs.writeFileSync(path.join(skillDir, 'references', '武侠词表.md'), files[0].content, 'utf8')
    fs.writeFileSync(path.join(skillDir, WRITING_SKILL_BUNDLE_MANIFEST), writingSkillBundleManifest(files), 'utf8')

    const bundle = readInstalledWritingSkillBundle(relative => readInstalledSkillFile(skillDir, relative))
    expect(bundle).toEqual({ status: 'intact', files })
  })
})
