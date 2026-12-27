import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import * as lance from '@lancedb/lancedb'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  parsePortableKnowledgeSnapshot,
  restorePortableKnowledgeSnapshot,
  verifyPortableKnowledgeSnapshot,
} from '../../vector-store'
import { createPortableProjectAssetProvider, PORTABLE_KNOWLEDGE_SOURCE_PATH } from '../portable-project-assets'
import { exportPortableProject, type PortableSourceDigest } from '../project-archive-service'
import { restorePortableProject } from '../project-restore-service'
import { createCanonicalProjectManifest } from '../../../src/shared/project-format'
import { createProjectDatabase, initProjectDatabase, closeProjectDatabase } from '../../database'
import { ProjectCoreRepository } from '../../repositories/project-core-repository'
import { randomUUID } from 'node:crypto'

const roots: string[] = []
const knowledge = {
  version: 1 as const,
  documents: [{
    docId: '世界观-1', fileName: '世界观.txt', corpusKind: 'project-knowledge' as const,
    chunks: [{ chunkIndex: 0, text: '雨城终年潮湿。' }, { chunkIndex: 1, text: '铜钥匙只能开启北门。' }],
  }],
}

function fixture() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'portable-project-assets-'))
  roots.push(root)
  const storage = path.join(root, '.ai-novel')
  fs.mkdirSync(storage)
  fs.writeFileSync(path.join(storage, 'project.db'), 'db')
  fs.writeFileSync(path.join(storage, 'project.json'), '{}')
  return { root, storage }
}

function digestFile(sourcePath: string): PortableSourceDigest {
  const bytes = fs.readFileSync(sourcePath)
  return { byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('production portable project assets', () => {
  it('projects only canonical raw bytes and strict canonical knowledge without avatars or vectors', async () => {
    const f = fixture()
    fs.mkdirSync(path.join(f.storage, 'prompts'))
    fs.mkdirSync(path.join(f.storage, 'skills', '作者'), { recursive: true })
    fs.mkdirSync(path.join(f.storage, 'skills', '金庸武侠-古风润色', 'references'), { recursive: true })
    fs.mkdirSync(path.join(f.storage, 'skills', '.staging-crash-leftover'), { recursive: true })
    fs.mkdirSync(path.join(f.storage, 'skills', '.backup-crash-leftover'), { recursive: true })
    fs.mkdirSync(path.join(f.storage, 'avatars', 'ignored'), { recursive: true })
    fs.writeFileSync(path.join(f.storage, 'prompts', '章节.json'), '{"提示":"保持雨夜"}')
    fs.writeFileSync(path.join(f.storage, 'skills', '作者', 'SKILL.md'), '保留作者语气。')
    fs.writeFileSync(path.join(f.storage, 'skills', '金庸武侠-古风润色', '.pagekin-bundle.json'), '{"version":1,"files":[]}\n')
    fs.writeFileSync(path.join(f.storage, 'skills', '金庸武侠-古风润色', 'SKILL.md'), '保持江湖气度。')
    fs.writeFileSync(path.join(f.storage, 'skills', '金庸武侠-古风润色', 'references', '武侠词表.md'), '刀剑招式短促有力。')
    fs.writeFileSync(path.join(f.storage, 'skills', '.staging-crash-leftover', 'SKILL.md'), '崩溃残留暂存目录不应进入便携包。')
    fs.writeFileSync(path.join(f.storage, 'skills', '.backup-crash-leftover', 'SKILL.md'), '崩溃残留备份目录不应进入便携包。')
    fs.writeFileSync(path.join(f.storage, 'writing-skills.json'), '{"version":1}')
    fs.writeFileSync(path.join(f.storage, 'partial_arch.json'), '{"候选":"未采用"}')
    fs.writeFileSync(path.join(f.storage, 'avatars', 'ignored', 'avatar.png'), 'avatar')
    await restorePortableKnowledgeSnapshot(f.storage, knowledge)

    const snapshot = await createPortableProjectAssetProvider().snapshot({
      sourceProjectRoot: f.root,
      sourceDatabasePath: path.join(f.storage, 'project.db'),
      projectSession: { projectId: 'p', projectPath: f.root, leaseId: 'l' },
      snapshotGeneration: 'g',
      digestFile,
    })

    expect(snapshot.files.map(file => file.archivePath)).toEqual([
      'partial_arch.json',
      'prompts/章节.json',
      'skills/作者/SKILL.md',
      'skills/金庸武侠-古风润色/.pagekin-bundle.json',
      'skills/金庸武侠-古风润色/SKILL.md',
      'skills/金庸武侠-古风润色/references/武侠词表.md',
      'writing-skills.json',
      PORTABLE_KNOWLEDGE_SOURCE_PATH,
    ])
    expect(snapshot.files.some(file => file.archivePath.includes('avatar') || file.archivePath.includes('lancedb'))).toBe(false)
    const portableKnowledge = snapshot.files.find(file => file.archivePath === PORTABLE_KNOWLEDGE_SOURCE_PATH)!
    expect(parsePortableKnowledgeSnapshot(JSON.parse(portableKnowledge.bytes!.toString('utf8')))).toEqual(knowledge)
  })

  it.each([
    { ...knowledge, documents: [{ ...knowledge.documents[0], filePath: 'C:\\secret.txt' }] },
    { ...knowledge, documents: [{ ...knowledge.documents[0], vector: [1, 2] }] },
    { ...knowledge, secret: 'token' },
    { ...knowledge, documents: [{ ...knowledge.documents[0], fileName: 'C:\\作者\\资料.txt' }] },
    { ...knowledge, documents: [{ ...knowledge.documents[0], fileName: '/tmp/资料.txt' }] },
    { ...knowledge, documents: [{ ...knowledge.documents[0], fileName: '' }] },
    { ...knowledge, documents: [{ ...knowledge.documents[0], fileName: '资'.repeat(513) }] },
    { ...knowledge, documents: [knowledge.documents[0], knowledge.documents[0]] },
    { ...knowledge, documents: [{ ...knowledge.documents[0], chunks: [knowledge.documents[0].chunks[0], knowledge.documents[0].chunks[0]] }] },
  ])('rejects corrupt, duplicate or non-portable knowledge fields', (value) => {
    expect(() => parsePortableKnowledgeSnapshot(value)).toThrow('PORTABLE_KNOWLEDGE_INVALID')
  })

  it.each(['第1章 为什么？.txt', '第1章 真相：开始.txt', '第1章 半角?问号.txt', 'Chapter 1 A/B.txt', '../资料.txt'])(
    '知识库文档名只是标签，章名里的标点原样带过去：%s（#723）', fileName => {
      const value = { ...knowledge, documents: [{ ...knowledge.documents[0], fileName }] }
      expect(parsePortableKnowledgeSnapshot(value).documents[0]?.fileName).toBe(fileName)
    })

  it('rejects a renderer-imported path-like canonical fileName before archive construction', async () => {
    const f = fixture()
    const db = await lance.connect(path.join(f.storage, 'lancedb'))
    await db.createTable('documents', [{ id: 'renderer-doc', fileName: 'C:\\Users\\作者\\秘密资料.txt',
      importedAt: '2026-09-21T00:00:00.000Z', chunkCount: 1, filePath: 'C:\\Users\\作者\\秘密资料.txt',
      corpusKind: 'reference' }])
    await db.createTable('chunks', [{ id: 'chunk-1', docId: 'renderer-doc',
      fileName: 'C:\\Users\\作者\\秘密资料.txt', text: '可保留的正文。', chunkIndex: 0, totalChunks: 1,
      importedAt: '2026-09-21T00:00:00.000Z', corpusKind: 'reference' }])
    db.close()

    await expect(createPortableProjectAssetProvider().snapshot({ sourceProjectRoot: f.root,
      sourceDatabasePath: path.join(f.storage, 'project.db'),
      projectSession: { projectId: 'p', projectPath: f.root, leaseId: 'l' }, snapshotGeneration: 'g', digestFile }))
      .rejects.toThrow('PORTABLE_KNOWLEDGE_INVALID')
  })

  it('fails closed on unknown top-level entries, hardlinks and NFKC collisions', async () => {
    const unknown = fixture()
    fs.writeFileSync(path.join(unknown.storage, 'unknown.txt'), 'x')
    await expect(createPortableProjectAssetProvider().snapshot({ sourceProjectRoot: unknown.root,
      sourceDatabasePath: '', projectSession: { projectId: 'p', projectPath: unknown.root, leaseId: 'l' },
      snapshotGeneration: 'g', digestFile })).rejects.toThrow('PORTABLE_ASSET_UNSAFE')

    const linked = fixture()
    fs.mkdirSync(path.join(linked.storage, 'prompts'))
    fs.writeFileSync(path.join(linked.storage, 'prompts', 'one.txt'), 'x')
    fs.linkSync(path.join(linked.storage, 'prompts', 'one.txt'), path.join(linked.storage, 'prompts', 'two.txt'))
    await expect(createPortableProjectAssetProvider().snapshot({ sourceProjectRoot: linked.root,
      sourceDatabasePath: '', projectSession: { projectId: 'p', projectPath: linked.root, leaseId: 'l' },
      snapshotGeneration: 'g', digestFile })).rejects.toThrow('PORTABLE_ASSET_UNSAFE')

    const collision = fixture()
    fs.mkdirSync(path.join(collision.storage, 'prompts'))
    fs.writeFileSync(path.join(collision.storage, 'prompts', 'A.txt'), 'a')
    fs.writeFileSync(path.join(collision.storage, 'prompts', 'Ａ.txt'), 'b')
    await expect(createPortableProjectAssetProvider().snapshot({ sourceProjectRoot: collision.root,
      sourceDatabasePath: '', projectSession: { projectId: 'p', projectPath: collision.root, leaseId: 'l' },
      snapshotGeneration: 'g', digestFile })).rejects.toThrow('PORTABLE_ASSET_UNSAFE')

    const linkedDirectory = fixture()
    const outside = path.join(linkedDirectory.root, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'escape.txt'), 'outside')
    fs.symlinkSync(outside, path.join(linkedDirectory.storage, 'prompts'), 'junction')
    await expect(createPortableProjectAssetProvider().snapshot({ sourceProjectRoot: linkedDirectory.root,
      sourceDatabasePath: '', projectSession: { projectId: 'p', projectPath: linkedDirectory.root, leaseId: 'l' },
      snapshotGeneration: 'g', digestFile })).rejects.toThrow('PORTABLE_ASSET_UNSAFE')
  })

  it('rebuilds and strictly verifies canonical full text without embeddings', async () => {
    const f = fixture()
    await restorePortableKnowledgeSnapshot(f.storage, knowledge)
    expect(await verifyPortableKnowledgeSnapshot(f.storage, knowledge)).toBe(true)
    expect(fs.existsSync(path.join(f.storage, 'embedding-spaces.json'))).toBe(false)
    expect(fs.readdirSync(path.join(f.storage, 'lancedb')).some(name => name.startsWith('chunks__space_'))).toBe(false)
  })

  it('exports and restores .ai-novel/cover/cover.json and revisioned cover image while omitting stray tmp files', async () => {
    const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'portable-cover-roundtrip-'))
    roots.push(base)
    const sourceRoot = path.join(base, 'source-book')
    const sourceStorage = path.join(sourceRoot, '.ai-novel')
    const attemptParent = path.join(base, 'attempts')
    const archivePath = path.join(base, 'book.ainovel')
    const targetRoot = path.join(base, 'restored-book')
    fs.mkdirSync(sourceStorage, { recursive: true })
    fs.mkdirSync(attemptParent, { recursive: true })

    const projectId = randomUUID()
    fs.writeFileSync(path.join(sourceStorage, 'project.json'), JSON.stringify(createCanonicalProjectManifest({
      projectId,
      createdAt: '2026-12-27T00:00:00.000Z',
    })))
    createProjectDatabase(sourceRoot, Buffer.alloc(32, 3))
    initProjectDatabase(sourceRoot)
    ProjectCoreRepository.init('塞北残阳', 'zh-CN')
    closeProjectDatabase()

    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const digest = createHash('sha256').update(pngBytes).digest('hex')
    const imageFileName = `cover-${digest.slice(0, 16)}.png`
    const coverJson = JSON.stringify({
      version: 1,
      kind: 'image',
      fileName: imageFileName,
      sha256: digest,
      byteSize: pngBytes.byteLength,
      showTitleOverlay: true,
    })
    const coverDir = path.join(sourceStorage, 'cover')
    fs.mkdirSync(coverDir, { recursive: true })
    fs.writeFileSync(path.join(coverDir, 'cover.json'), coverJson, 'utf8')
    fs.writeFileSync(path.join(coverDir, imageFileName), pngBytes)
    fs.writeFileSync(path.join(coverDir, 'cover.json.leftover.tmp'), 'stale-tmp', 'utf8')

    await exportPortableProject({
      sourceProjectRoot: sourceRoot,
      projectSession: { projectId, projectPath: sourceRoot, leaseId: 'lease-cover' },
      targetArchivePath: archivePath,
      attemptParentPath: attemptParent,
      assertCurrentContext: () => undefined,
      assets: createPortableProjectAssetProvider(),
      snapshotGeneration: 'cover-roundtrip-1',
      now: () => new Date('2026-12-27T00:00:00.000Z'),
    })

    await restorePortableProject({ archivePath, targetProjectRoot: targetRoot })
    const restoredCoverDir = path.join(targetRoot, '.ai-novel', 'cover')
    expect(fs.readdirSync(restoredCoverDir).sort()).toEqual([imageFileName, 'cover.json'].sort())
    expect(fs.readFileSync(path.join(restoredCoverDir, 'cover.json'), 'utf8')).toBe(coverJson)
    expect(fs.readFileSync(path.join(restoredCoverDir, imageFileName))).toEqual(pngBytes)
  })

  it('exports only the active cover.json-referenced cover image and omits obsolete sibling images', async () => {
    const f = fixture()
    const coverDir = path.join(f.storage, 'cover')
    fs.mkdirSync(coverDir, { recursive: true })

    const activeBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const activeDigest = createHash('sha256').update(activeBytes).digest('hex')
    const activeFileName = `cover-${activeDigest.slice(0, 16)}.png`
    const obsoleteFileName = 'cover-0123456789abcdef.png'

    fs.writeFileSync(path.join(coverDir, 'cover.json'), JSON.stringify({
      version: 1,
      kind: 'image',
      fileName: activeFileName,
      sha256: activeDigest,
      byteSize: activeBytes.byteLength,
      showTitleOverlay: false,
    }), 'utf8')
    fs.writeFileSync(path.join(coverDir, activeFileName), activeBytes)
    fs.writeFileSync(path.join(coverDir, obsoleteFileName), Buffer.from('stale-image'))

    const snapshot = await createPortableProjectAssetProvider().snapshot({
      sourceProjectRoot: f.root,
      sourceDatabasePath: path.join(f.storage, 'project.db'),
      projectSession: { projectId: 'p', projectPath: f.root, leaseId: 'l' },
      snapshotGeneration: 'g-active',
      digestFile,
    })

    expect(snapshot.files.map(file => file.archivePath)).toEqual([
      `cover/${activeFileName}`,
      'cover/cover.json',
      PORTABLE_KNOWLEDGE_SOURCE_PATH,
    ])

    fs.writeFileSync(path.join(coverDir, 'cover.json'), JSON.stringify({
      version: 1,
      kind: 'route-b',
      tone: 'navy',
      layout: 'thread-bound',
      sealText: '初卷',
      tagline: '',
    }), 'utf8')
    const routeBSnapshot = await createPortableProjectAssetProvider().snapshot({
      sourceProjectRoot: f.root,
      sourceDatabasePath: path.join(f.storage, 'project.db'),
      projectSession: { projectId: 'p', projectPath: f.root, leaseId: 'l' },
      snapshotGeneration: 'g-route-b',
      digestFile,
    })
    expect(routeBSnapshot.files.map(file => file.archivePath)).toEqual([
      'cover/cover.json',
      PORTABLE_KNOWLEDGE_SOURCE_PATH,
    ])

    const linkedCover = fixture()
    const linkedCoverDir = path.join(linkedCover.storage, 'cover')
    fs.mkdirSync(linkedCoverDir, { recursive: true })
    const outside = path.join(linkedCover.root, 'outside.png')
    fs.writeFileSync(outside, activeBytes)
    fs.linkSync(outside, path.join(linkedCoverDir, obsoleteFileName))
    await expect(createPortableProjectAssetProvider().snapshot({
      sourceProjectRoot: linkedCover.root,
      sourceDatabasePath: path.join(linkedCover.storage, 'project.db'),
      projectSession: { projectId: 'p', projectPath: linkedCover.root, leaseId: 'l' },
      snapshotGeneration: 'g-hardlink',
      digestFile,
    })).rejects.toThrow('PORTABLE_ASSET_UNSAFE')

    const linkedOsFile = fixture()
    const linkedOsCoverDir = path.join(linkedOsFile.storage, 'cover')
    fs.mkdirSync(linkedOsCoverDir, { recursive: true })
    const outsideThumbs = path.join(linkedOsFile.root, 'outside-thumbs.db')
    fs.writeFileSync(outsideThumbs, 'thumbs')
    fs.linkSync(outsideThumbs, path.join(linkedOsCoverDir, 'Thumbs.db'))
    await expect(createPortableProjectAssetProvider().snapshot({
      sourceProjectRoot: linkedOsFile.root,
      sourceDatabasePath: path.join(linkedOsFile.storage, 'project.db'),
      projectSession: { projectId: 'p', projectPath: linkedOsFile.root, leaseId: 'l' },
      snapshotGeneration: 'g-hardlink-os',
      digestFile,
    })).rejects.toThrow('PORTABLE_ASSET_UNSAFE')

    const linkedTopOs = fixture()
    const outsideTopThumbs = path.join(linkedTopOs.root, 'outside-top-thumbs.db')
    fs.writeFileSync(outsideTopThumbs, 'thumbs')
    fs.linkSync(outsideTopThumbs, path.join(linkedTopOs.storage, 'Thumbs.db'))
    await expect(createPortableProjectAssetProvider().snapshot({
      sourceProjectRoot: linkedTopOs.root,
      sourceDatabasePath: path.join(linkedTopOs.storage, 'project.db'),
      projectSession: { projectId: 'p', projectPath: linkedTopOs.root, leaseId: 'l' },
      snapshotGeneration: 'g-hardlink-top-os',
      digestFile,
    })).rejects.toThrow('PORTABLE_ASSET_UNSAFE')

    const linkedOmitted = fixture()
    fs.linkSync(path.join(linkedOmitted.storage, 'project.json'), path.join(linkedOmitted.root, 'project-link.json'))
    const omittedSnapshot = await createPortableProjectAssetProvider().snapshot({
      sourceProjectRoot: linkedOmitted.root,
      sourceDatabasePath: path.join(linkedOmitted.storage, 'project.db'),
      projectSession: { projectId: 'p', projectPath: linkedOmitted.root, leaseId: 'l' },
      snapshotGeneration: 'g-hardlink-omitted',
      digestFile,
    })
    expect(omittedSnapshot.files.map(file => file.archivePath)).toEqual([
      PORTABLE_KNOWLEDGE_SOURCE_PATH,
    ])

    const corruptCover = fixture()
    const corruptCoverDir = path.join(corruptCover.storage, 'cover')
    fs.mkdirSync(corruptCoverDir, { recursive: true })
    fs.writeFileSync(path.join(corruptCoverDir, 'cover.json'), '{broken', 'utf8')
    fs.writeFileSync(path.join(corruptCoverDir, activeFileName), activeBytes)
    fs.writeFileSync(path.join(corruptCoverDir, 'cover.json.leftover.tmp'), 'stale-tmp', 'utf8')
    const corruptSnapshot = await createPortableProjectAssetProvider().snapshot({
      sourceProjectRoot: corruptCover.root,
      sourceDatabasePath: path.join(corruptCover.storage, 'project.db'),
      projectSession: { projectId: 'p', projectPath: corruptCover.root, leaseId: 'l' },
      snapshotGeneration: 'g-corrupt',
      digestFile,
    })
    expect(corruptSnapshot.files.map(file => file.archivePath)).toEqual([
      `cover/${activeFileName}`,
      'cover/cover.json',
      PORTABLE_KNOWLEDGE_SOURCE_PATH,
    ])
  })

  it('reads cover.json via fd + fstatSync and fails closed when inode changes between lstat and open', async () => {
    const f = fixture()
    const coverDir = path.join(f.storage, 'cover')
    fs.mkdirSync(coverDir, { recursive: true })
    const coverJsonPath = path.join(coverDir, 'cover.json')
    fs.writeFileSync(coverJsonPath, JSON.stringify({ version: 1, kind: 'default' }), 'utf8')

    const realFstatSync = fs.fstatSync.bind(fs)
    const fstatSpy = vi.spyOn(fs, 'fstatSync').mockImplementation((fd, options) => {
      const stats = realFstatSync(fd, options as { bigint: true })
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
        ino: stats.ino + 1n,
      })
    })
    try {
      await expect(createPortableProjectAssetProvider().snapshot({
        sourceProjectRoot: f.root,
        sourceDatabasePath: path.join(f.storage, 'project.db'),
        projectSession: { projectId: 'p', projectPath: f.root, leaseId: 'l' },
        snapshotGeneration: 'g-toctou',
        digestFile,
      })).rejects.toThrow('PORTABLE_ASSET_UNSAFE')
    } finally {
      fstatSpy.mockRestore()
    }
  })

  it('preserves managed cover images when cover.json exceeds the 256 KiB bounded fd read cap', async () => {
    const f = fixture()
    const coverDir = path.join(f.storage, 'cover')
    fs.mkdirSync(coverDir, { recursive: true })
    const activeBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const digest = createHash('sha256').update(activeBytes).digest('hex')
    const fileName = `cover-${digest.slice(0, 16)}.png`
    fs.writeFileSync(path.join(coverDir, fileName), activeBytes)
    fs.writeFileSync(path.join(coverDir, 'cover.json'), ' '.repeat(256 * 1024 + 16), 'utf8')

    const snapshot = await createPortableProjectAssetProvider().snapshot({
      sourceProjectRoot: f.root,
      sourceDatabasePath: path.join(f.storage, 'project.db'),
      projectSession: { projectId: 'p', projectPath: f.root, leaseId: 'l' },
      snapshotGeneration: 'g-oversize-json',
      digestFile,
    })
    expect(snapshot.files.map(file => file.archivePath)).toEqual([
      `cover/${fileName}`,
      'cover/cover.json',
      PORTABLE_KNOWLEDGE_SOURCE_PATH,
    ])
  })
})
