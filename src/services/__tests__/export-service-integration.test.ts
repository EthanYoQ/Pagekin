import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

type IpcHandler = (...args: unknown[]) => Promise<unknown>

const electronMocks = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
}))

vi.mock('electron', () => ({
  app: { getLocale: () => 'zh-CN' },
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: IpcHandler) => {
      electronMocks.handlers.set(channel, handler)
    }),
  },
}))

import { registerExternalFileGrantController } from '../../../electron/controllers/external-file-grant-controller'
import { closeProjectDatabase, getProjectDb } from '../../../electron/database'
import { openCanonicalProjectFixture as initProjectDatabase } from '../../../test/helpers/canonical-project-fixture'
import { FinalizationRepository } from '../../../electron/repositories/finalization-repository'
import { FinalizedDraftImportRepository } from '../../../electron/repositories/finalized-draft-import-repository'
import { ProjectCoreRepository } from '../../../electron/repositories/project-core-repository'
import type { AuthorImportDecision } from '../../shared/author-manuscript-import'
import { composeManuscript, manuscriptSections, parseReferenceChapters, splitReferenceText } from '../../../electron/services/manuscript-sections'
import { renderPlotOutlineSynopsis } from '../../shared/plot-outline-contract'
import { ExternalFileGrantService } from '../../../electron/services/external-file-grant-service'
import { nodeTestSecureFileSystem } from '../../../test/helpers/node-test-secure-file-system'
import { createWindowsSafeFileSystem, type SecureFileSystem } from '../../../electron/security/windows-safe-file-system'
import { setActiveProjectSessionContext } from '../../shared/project-session-context'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { exportNovel } from '../export-service'

const temporaryRoots: string[] = []

const exclusiveCreateTestSecureFileSystem: SecureFileSystem = {
  ...nodeTestSecureFileSystem,
  async writeTextAtomically(capability, content, beforeReplace, mode = 'replace') {
    if (mode !== 'create') {
      return nodeTestSecureFileSystem.writeTextAtomically(capability, content, beforeReplace, mode)
    }
    await nodeTestSecureFileSystem.writeTextAtomically(
      capability,
      content,
      async () => {
        await beforeReplace?.()
        if (await nodeTestSecureFileSystem.exists(capability)) {
          throw new Error('SECURE_FS_ALREADY_EXISTS')
        }
      },
      mode,
    )
  },
}

const outlineExportFileSystems: ReadonlyArray<readonly [string, () => SecureFileSystem]> = process.platform === 'win32'
  ? [
      ['Windows 真实文件助手', () => createWindowsSafeFileSystem()],
      ['非 Windows 排他创建适配器', () => exclusiveCreateTestSecureFileSystem],
    ]
  : [
      ['非 Windows 排他创建适配器', () => exclusiveCreateTestSecureFileSystem],
    ]

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

afterEach(() => {
  closeProjectDatabase()
  setActiveProjectSessionContext(null)
  vi.unstubAllGlobals()
  electronMocks.handlers.clear()
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('authoritative finalized export integration', () => {
  it.runIf(process.platform === 'win32').each([
    ['merged-md', '灯塔'], ['txt', '灯塔'],
    ['merged-md', 'CON'], ['txt', 'CON'],
    ['merged-md', 'cOn.星夜'], ['split-md', 'cOn.星夜'], ['txt', 'cOn.星夜'],
  ] as const)(
    '%s 经真实文件助手导出 %s，保留原有文件和正文书名',
    async (format, name) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-export-'))
      temporaryRoots.push(directory)
      const grants = new ExternalFileGrantService()
      const grant = grants.issueDirectory({
        webContentsId: 17, directoryPath: directory, operations: ['write', 'create'],
        ttlMs: 60_000, maxUses: 4,
      })
      registerExternalFileGrantController(grants, createWindowsSafeFileSystem())
      const session = { projectId: 'book', leaseId: 'lease', projectPath: directory }
      setActiveProjectSessionContext(session)
      const event = { sender: { id: 17, once: vi.fn() } }
      const content = '月亮升起来了。'
      const otherBook = path.join(directory, `${name === '灯塔' ? '' : '_'}${name}.${format === 'txt' ? 'txt' : 'md'}`)
      fs.writeFileSync(otherBook, '另一部作品的定稿', 'utf8')
      vi.stubGlobal('window', { aiNovelAPI: {
        invoke: async (channel: string, ...args: unknown[]) => {
          if (channel === 'db:draft-export-snapshot') return [{
            finalizationId: 'final', draftId: 1, chapterNumber: 1, version: 1,
            title: '第一夜', content, contentHash: sha256(content),
          }]
          if (channel === 'db:draft-export-authority-current') return true
          const handler = electronMocks.handlers.get(channel)
          if (!handler) throw new Error(`Missing IPC handler: ${channel}`)
          return handler(event, ...args)
        },
      } })
      const result = await exportNovel({ format, grantId: grant.grantId }, {
        id: session.projectId, sessionLease: session.leaseId, path: directory, name,
        novelConfig: { genre: 'fantasy', targetAudience: 'general', writingLanguage: 'zh-CN' },
      }, session)
      expect(result, result.error).toMatchObject({ success: true, path: expect.any(String) })
      if (!result.path) throw new Error('缺少导出路径')
      const output = path.join(directory, result.path)
      const file = format === 'split-md' ? path.join(output, 'chapter_1.md') : output
      const saved = fs.readFileSync(file, 'utf8')
      expect(saved).toContain(content)
      expect(fs.readFileSync(otherBook, 'utf8')).toBe('另一部作品的定稿')
      if (format !== 'split-md') expect(saved).toContain(name)
    },
  )

  it('reads sparse finalized facts from SQLite and writes exact files through the production grant controller', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-export-integration-'))
    temporaryRoots.push(root)
    const projectPath = path.join(root, 'project')
    const exportPath = path.join(root, 'export')
    fs.mkdirSync(projectPath)
    fs.mkdirSync(exportPath)
    initProjectDatabase(projectPath, Buffer.alloc(32, 7))

    const db = getProjectDb()
    if (!db) throw new Error('Expected project database')
    const insertContent = db.prepare('INSERT INTO contents (body) VALUES (?)')
    const insertDraft = db.prepare(`
      INSERT INTO drafts_all (chapter_number, version, status, content_id, word_count)
      VALUES (?, ?, 'draft', ?, 0)
    `)
    const facts = [
      { chapterNumber: 1, title: '起航', content: '第一章：The sign reads “夜航 Café”.' },
      { chapterNumber: 4, title: '归来', content: '第四章：归航。' },
    ]
    for (const fact of facts) {
      const contentId = Number(insertContent.run('old draft').lastInsertRowid)
      const draftId = Number(insertDraft.run(fact.chapterNumber, 1, contentId).lastInsertRowid)
      FinalizationRepository.commit({
        finalizationId: `finalization-${fact.chapterNumber}`,
        draftId,
        chapterNumber: fact.chapterNumber,
        chapterTitle: fact.title,
        content: fact.content,
        contentHash: sha256(fact.content),
        contentRevision: 1,
        targetFileName: `第${fact.chapterNumber}章 ${fact.title}.txt`,
      })
    }

    const grants = new ExternalFileGrantService({
      now: () => 1_000,
      newGrantId: () => 'integration-export-grant',
    })
    const grant = grants.issueDirectory({
      webContentsId: 17,
      directoryPath: exportPath,
      operations: ['write', 'create'],
      ttlMs: 60_000,
      maxUses: 10,
    })
    registerExternalFileGrantController(grants, nodeTestSecureFileSystem)

    const projectSession: ProjectSessionContext = {
      projectId: 'project-integration',
      leaseId: 'lease-integration',
      projectPath,
    }
    setActiveProjectSessionContext(projectSession)
    const event = { sender: { id: 17, once: vi.fn() } }
    vi.stubGlobal('window', {
      aiNovelAPI: {
        invoke: async (channel: string, ...args: unknown[]) => {
          if (channel === 'db:draft-export-snapshot') {
            expect(args).toEqual([projectPath, projectSession])
            return FinalizationRepository.listAuthoritativeForExport()
          }
          if (channel === 'db:draft-export-authority-current') {
            expect(args.slice(1)).toEqual([projectPath, projectSession])
            return FinalizationRepository.matchesAuthoritativeExportReceipt(args[0] as never)
          }
          const ipcHandler = electronMocks.handlers.get(channel)
          if (!ipcHandler) throw new Error(`Missing IPC handler: ${channel}`)
          return ipcHandler(event, ...args)
        },
      },
    })

    const first = await exportNovel(
      { format: 'split-md', grantId: grant.grantId },
      {
        id: projectSession.projectId,
        sessionLease: projectSession.leaseId,
        path: projectPath,
        name: 'Sparse Novel',
        novelConfig: {
          genre: 'fantasy',
          targetAudience: 'general',
          writingLanguage: 'zh-CN',
        },
      },
      projectSession,
    )
    expect(first).toMatchObject({ success: true })
    if (!first.path) throw new Error('Expected first export path')

    expect(fs.readFileSync(path.join(exportPath, first.path, 'chapter_1.md'), 'utf8'))
      .toBe(`# 第1章 ${facts[0].title}\n\n${facts[0].content}`)
    expect(fs.readFileSync(path.join(exportPath, first.path, 'chapter_4.md'), 'utf8'))
      .toBe(`# 第4章 ${facts[1].title}\n\n${facts[1].content}`)
    expect(fs.readdirSync(path.join(exportPath, first.path)).sort())
      .toEqual(['chapter_1.md', 'chapter_4.md'])

    db.prepare("UPDATE drafts_all SET status = 'archived' WHERE chapter_number = 4").run()
    const second = await exportNovel(
      { format: 'split-md', grantId: grant.grantId },
      {
        id: projectSession.projectId,
        sessionLease: projectSession.leaseId,
        path: projectPath,
        name: 'Sparse Novel',
        novelConfig: { genre: 'fantasy', targetAudience: 'general', writingLanguage: 'zh-CN' },
      },
      projectSession,
    )
    expect(second).toMatchObject({ success: true })
    expect(second.path).not.toBe(first.path)
    if (!second.path) throw new Error('Expected second export path')
    expect(fs.readdirSync(path.join(exportPath, second.path)))
      .toEqual(['chapter_1.md'])
  })

  it.runIf(process.platform === 'win32')('目标文件被其他程序打开时另存，保持原文件不变', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-export-held-'))
    temporaryRoots.push(root)
    const projectPath = path.join(root, 'project')
    const exportPath = path.join(root, 'export')
    fs.mkdirSync(projectPath)
    fs.mkdirSync(exportPath)
    initProjectDatabase(projectPath, Buffer.alloc(32, 7))
    const db = getProjectDb()
    if (!db) throw new Error('Expected project database')
    const contentId = Number(db.prepare('INSERT INTO contents (body) VALUES (?)').run('old draft').lastInsertRowid)
    const draftId = Number(db.prepare(`
      INSERT INTO drafts_all (chapter_number, version, status, content_id, word_count)
      VALUES (1, 1, 'draft', ?, 0)
    `).run(contentId).lastInsertRowid)
    FinalizationRepository.commit({
      finalizationId: 'finalization-held',
      draftId,
      chapterNumber: 1,
      chapterTitle: '起航',
      content: '第一章正文。',
      contentHash: sha256('第一章正文。'),
      contentRevision: 1,
      targetFileName: '第1章 起航.txt',
    })
    const grants = new ExternalFileGrantService({ now: () => 1_000, newGrantId: () => 'held-export-grant' })
    const grant = grants.issueDirectory({
      webContentsId: 17,
      directoryPath: exportPath,
      operations: ['write', 'create'],
      ttlMs: 60_000,
      maxUses: 10,
    })
    registerExternalFileGrantController(grants, createWindowsSafeFileSystem())
    const projectSession: ProjectSessionContext = { projectId: 'project-held', leaseId: 'lease-held', projectPath }
    setActiveProjectSessionContext(projectSession)
    const event = { sender: { id: 17, once: vi.fn() } }
    vi.stubGlobal('window', {
      aiNovelAPI: {
        invoke: async (channel: string, ...args: unknown[]) => {
          if (channel === 'db:draft-export-snapshot') return FinalizationRepository.listAuthoritativeForExport()
          if (channel === 'db:draft-export-authority-current') {
            return FinalizationRepository.matchesAuthoritativeExportReceipt(args[0] as never)
          }
          const ipcHandler = electronMocks.handlers.get(channel)
          if (!ipcHandler) throw new Error(`Missing IPC handler: ${channel}`)
          return ipcHandler(event, ...args)
        },
      },
    })
    const targetPath = path.join(exportPath, 'Held Novel.md')
    fs.writeFileSync(targetPath, 'earlier export', 'utf8')

    const holder = fs.openSync(targetPath, 'r+')
    let result: Awaited<ReturnType<typeof exportNovel>>
    try {
      result = await exportNovel(
        { format: 'merged-md', grantId: grant.grantId },
        {
          id: projectSession.projectId,
          sessionLease: projectSession.leaseId,
          path: projectPath,
          name: 'Held Novel',
          novelConfig: { genre: 'fantasy', targetAudience: 'general', writingLanguage: 'zh-CN' },
        },
        projectSession,
      )
    } finally {
      fs.closeSync(holder)
    }

    expect(fs.readFileSync(targetPath, 'utf8')).toBe('earlier export')
    expect(result).toMatchObject({ success: true, path: expect.stringMatching(/^Held Novel-.+\.md$/) })
    if (!result.path) throw new Error('缺少导出路径')
    expect(fs.readFileSync(path.join(exportPath, result.path), 'utf8')).toContain('第一章正文。')
    expect(fs.readdirSync(exportPath).sort()).toEqual(['Held Novel.md', result.path].sort())
  })

  it.runIf(process.platform === 'win32').each(['txt', 'merged-md', 'split-md'] as const)(
    '只读 ACL 目录执行 %s 导出时提示检查权限或改选本地文件夹',
    async (format) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-export-ro-'))
      temporaryRoots.push(directory)
      execFileSync('icacls', [directory, '/deny', '*S-1-1-0:(WD,AD,WEA,WA)'], { stdio: 'ignore' })
      try {
        const grants = new ExternalFileGrantService()
        const grant = grants.issueDirectory({
          webContentsId: 17, directoryPath: directory, operations: ['write', 'create'],
          ttlMs: 60_000, maxUses: 10,
        })
        registerExternalFileGrantController(grants, createWindowsSafeFileSystem())
        const session = { projectId: 'book-ro', leaseId: 'lease-ro', projectPath: directory }
        setActiveProjectSessionContext(session)
        const event = { sender: { id: 17, once: vi.fn() } }
        const content = '只读目录测试正文。'
        vi.stubGlobal('window', { aiNovelAPI: {
          invoke: async (channel: string, ...args: unknown[]) => {
            if (channel === 'db:draft-export-snapshot') return [{
              finalizationId: 'final-ro', draftId: 1, chapterNumber: 1, version: 1,
              title: '第一夜', content, contentHash: sha256(content),
            }]
            if (channel === 'db:draft-export-authority-current') return true
            const handler = electronMocks.handlers.get(channel)
            if (!handler) throw new Error(`Missing IPC handler: ${channel}`)
            return handler(event, ...args)
          },
        } })
        const result = await exportNovel({ format, grantId: grant.grantId }, {
          id: session.projectId, sessionLease: session.leaseId, path: directory, name: '只读之书',
          novelConfig: { genre: 'fantasy', targetAudience: 'general', writingLanguage: 'zh-CN' },
        }, session)
        expect(result).toEqual({
          success: false,
          error: '未能安全新建文件。请检查权限或改选本地文件夹。',
        })
        expect(fs.readdirSync(directory)).toEqual([])
      } finally {
        if (fs.existsSync(directory)) {
          execFileSync('icacls', [directory, '/remove:d', '*S-1-1-0'], { stdio: 'ignore' })
        }
      }
    },
  )

  it.each(outlineExportFileSystems)('三种格式按 includeOutline 落盘输出故事大纲，且保留目标目录已有同名文件（%s）', async (_label, createFileSystem) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-export-outline-'))
    temporaryRoots.push(root)
    const projectPath = path.join(root, 'project')
    const exportPath = path.join(root, 'export')
    fs.mkdirSync(projectPath)
    fs.mkdirSync(exportPath)
    initProjectDatabase(projectPath, Buffer.alloc(32, 9))

    const synopsis = '# 情节大纲\n\n## 第1章：雨夜残拓\n沈砚收到半块**断碑**拓片。\n\n## 第2章：水下三响\n潜入旧闸口寻找暗格。'
    ProjectCoreRepository.init('断碑录', 'zh-CN')
    ProjectCoreRepository.update({ synopsis })
    const db = getProjectDb()
    if (!db) throw new Error('Expected project database')
    const insertContent = db.prepare('INSERT INTO contents (body) VALUES (?)')
    const insertDraft = db.prepare(`
      INSERT INTO drafts_all (chapter_number, version, status, content_id, word_count)
      VALUES (?, ?, 'draft', ?, 0)
    `)
    const chapters = [
      { chapterNumber: 1, title: '雨夜叩门声', content: '雨点砸在青石瓦片上。' },
      { chapterNumber: 2, title: '水下三下板', content: '水底浑浊不堪。' },
    ]
    for (const ch of chapters) {
      const contentId = Number(insertContent.run('draft').lastInsertRowid)
      const draftId = Number(insertDraft.run(ch.chapterNumber, 1, contentId).lastInsertRowid)
      FinalizationRepository.commit({
        finalizationId: `fin-${ch.chapterNumber}`,
        draftId,
        chapterNumber: ch.chapterNumber,
        chapterTitle: ch.title,
        content: ch.content,
        contentHash: sha256(ch.content),
        contentRevision: 1,
        targetFileName: `第${ch.chapterNumber}章 ${ch.title}.txt`,
      })
    }

    const existingMd = path.join(exportPath, '断碑录.md')
    const existingTxt = path.join(exportPath, '断碑录.txt')
    fs.writeFileSync(existingMd, '旧版合并原稿', 'utf8')
    fs.writeFileSync(existingTxt, '旧版纯文本原稿', 'utf8')

    const grants = new ExternalFileGrantService()
    const grant = grants.issueDirectory({
      webContentsId: 17,
      directoryPath: exportPath,
      operations: ['write', 'create'],
      ttlMs: 60_000,
      maxUses: 30,
    })
    registerExternalFileGrantController(
      grants,
      createFileSystem(),
    )
    const projectSession: ProjectSessionContext = { projectId: 'proj-outline', leaseId: 'lease-outline', projectPath }
    setActiveProjectSessionContext(projectSession)
    const event = { sender: { id: 17, once: vi.fn() } }
    vi.stubGlobal('window', {
      aiNovelAPI: {
        invoke: async (channel: string, ...args: unknown[]) => {
          if (channel === 'db:draft-export-snapshot') return FinalizationRepository.listAuthoritativeForExport()
          if (channel === 'db:draft-export-authority-current') {
            return FinalizationRepository.matchesAuthoritativeExportReceipt(args[0] as never)
          }
          if (channel === 'db:project-core-get') return ProjectCoreRepository.get()
          const ipcHandler = electronMocks.handlers.get(channel)
          if (!ipcHandler) throw new Error(`Missing IPC handler: ${channel}`)
          return ipcHandler(event, ...args)
        },
      },
    })
    const snapshot = {
      id: projectSession.projectId,
      sessionLease: projectSession.leaseId,
      path: projectPath,
      name: '断碑录',
      novelConfig: { genre: '悬疑', targetAudience: '全龄', writingLanguage: 'zh-CN' as const },
    }

    const mergedWith = await exportNovel({ format: 'merged-md', grantId: grant.grantId, includeOutline: true }, snapshot, projectSession)
    expect(mergedWith).toMatchObject({ success: true, path: expect.stringMatching(/^断碑录-.+\.md$/u) })
    expect(fs.readFileSync(existingMd, 'utf8')).toBe('旧版合并原稿')
    expect(fs.readFileSync(path.join(exportPath, mergedWith.path!), 'utf8')).toContain(synopsis)

    const splitWith = await exportNovel({ format: 'split-md', grantId: grant.grantId, includeOutline: true }, snapshot, projectSession)
    expect(splitWith).toMatchObject({ success: true })
    expect(fs.readdirSync(path.join(exportPath, splitWith.path!)).sort()).toEqual([
      '00_故事大纲.md', 'chapter_1.md', 'chapter_2.md',
    ])
    expect(fs.readFileSync(path.join(exportPath, splitWith.path!, '00_故事大纲.md'), 'utf8')).toBe(synopsis)

    const splitWithout = await exportNovel({ format: 'split-md', grantId: grant.grantId, includeOutline: false }, snapshot, projectSession)
    expect(splitWithout).toMatchObject({ success: true })
    expect(fs.readdirSync(path.join(exportPath, splitWithout.path!)).sort()).toEqual([
      'chapter_1.md', 'chapter_2.md',
    ])

    const txtWith = await exportNovel({ format: 'txt', grantId: grant.grantId, includeOutline: true }, snapshot, projectSession)
    expect(txtWith).toMatchObject({ success: true, path: expect.stringMatching(/^断碑录-.+\.txt$/u) })
    expect(fs.readFileSync(existingTxt, 'utf8')).toBe('旧版纯文本原稿')
    const txtWithContent = fs.readFileSync(path.join(exportPath, txtWith.path!), 'utf8')
    expect(txtWithContent).toBe([
      '断碑录',
      '======',
      '',
      '情节大纲',
      '',
      '第1章：雨夜残拓',
      '沈砚收到半块断碑拓片。',
      '',
      '第2章：水下三响',
      '潜入旧闸口寻找暗格。',
      '',
      '======',
      '',
      '第1章 雨夜叩门声',
      '',
      '雨点砸在青石瓦片上。',
      '',
      '第2章 水下三下板',
      '',
      '水底浑浊不堪。',
      '',
      '',
    ].join('\n'))

    const txtWithout = await exportNovel({ format: 'txt', grantId: grant.grantId, includeOutline: false }, snapshot, projectSession)
    expect(txtWithout).toMatchObject({ success: true, path: expect.stringMatching(/^断碑录-.+\.txt$/u) })
    expect(fs.readFileSync(path.join(exportPath, txtWithout.path!), 'utf8')).toBe(
      '断碑录\n======\n\n第1章 雨夜叩门声\n\n雨点砸在青石瓦片上。\n\n第2章 水下三下板\n\n水底浑浊不堪。\n\n',
    )

    const roundtripped = splitReferenceText(txtWithContent, 10, true)
    expect(roundtripped.chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '雨夜叩门声', content: '雨点砸在青石瓦片上。' },
      { number: 2, title: '水下三下板', content: '水底浑浊不堪。' },
    ])
    expect(parseReferenceChapters(txtWithContent, '断碑录.txt', 10, { sourceKind: 'text' }).map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '雨夜叩门声', content: '雨点砸在青石瓦片上。' },
      { number: 2, title: '水下三下板', content: '水底浑浊不堪。' },
    ])

    const generatedSynopsis = renderPlotOutlineSynopsis(
      [
        '## 第1章：雨夜残拓',
        '沈砚在**雨夜**收到半块拓片。',
        '',
        '**======**',
        '',
        '# ======',
        '',
        '`======`',
        '',
        '---======---',
        '',
        '## 第2章：水下三响',
        '旧闸口水底传来三声敲击。',
      ].join('\n'),
      10,
      { totalChapters: 100, writingLanguage: 'zh-CN' },
    )
    ProjectCoreRepository.update({ synopsis: generatedSynopsis })
    const txtGenerated = await exportNovel({ format: 'txt', grantId: grant.grantId, includeOutline: true }, snapshot, projectSession)
    expect(txtGenerated).toMatchObject({ success: true, path: expect.stringMatching(/^断碑录-.+\.txt$/u) })
    const txtGeneratedContent = fs.readFileSync(path.join(exportPath, txtGenerated.path!), 'utf8')
    expect(txtGeneratedContent).not.toContain('> ')
    expect(txtGeneratedContent).toContain('本大纲已覆盖至第 10 章（全书 100 章），其余章节将在后续批次继续生成。')
    expect(txtGeneratedContent.split('\n======\n')).toHaveLength(3)
    expect(splitReferenceText(txtGeneratedContent, 10, true).chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '雨夜叩门声', content: '雨点砸在青石瓦片上。' },
      { number: 2, title: '水下三下板', content: '水底浑浊不堪。' },
    ])
    const sections = manuscriptSections([{ sourceIndex: 0, title: '断碑录', content: txtGeneratedContent }])
    const front = sections.find(section => section.choice.kind === 'front')
    expect(front).toBeDefined()
    const composed = composeManuscript(sections, [{ id: front!.choice.id, action: 'skip' }])
    expect(composed.choices.some(choice => choice.problem === 'duplicate')).toBe(false)
    expect(composed.chapters.map(ch => ({ number: ch.number, title: ch.title, content: ch.content }))).toEqual([
      { number: 1, title: '雨夜叩门声', content: '雨点砸在青石瓦片上。' },
      { number: 2, title: '水下三下板', content: '水底浑浊不堪。' },
    ])
    expect(FinalizedDraftImportRepository.preview(composed.chapters.map(ch => ({
      chapterNumber: ch.number,
      title: ch.title,
      content: ch.content,
      wordCount: ch.wordCount,
    })))).toMatchObject({
      classification: 'exact-duplicate',
      duplicateChapterNumbers: [1, 2],
      conflictChapterNumbers: [],
      newChapterNumbers: [],
    })
  })

  it('真实导出 TXT、合并 Markdown 与分章 Markdown 经原稿分章导回当前已有定稿作品时全章判重零冲突（#1673）', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-export-roundtrip-1673-'))
    temporaryRoots.push(root)
    const projectPath = path.join(root, 'project')
    const exportPath = path.join(root, 'export')
    fs.mkdirSync(projectPath)
    fs.mkdirSync(exportPath)
    initProjectDatabase(projectPath, Buffer.alloc(32, 11))

    const synopsis = '# 情节大纲\n\n## 第1章：雨夜残拓\n沈砚收到半块拓片。\n\n## 第2章：水下三响\n暗流中传来敲击。\n\n## 第3章：兽腹暗纹\n火折子照出刻痕。'
    ProjectCoreRepository.init('断碑录', 'zh-CN')
    ProjectCoreRepository.update({ synopsis })
    const db = getProjectDb()
    if (!db) throw new Error('Expected project database')
    const insertContent = db.prepare('INSERT INTO contents (body) VALUES (?)')
    const insertDraft = db.prepare(`
      INSERT INTO drafts_all (chapter_number, version, status, content_id, word_count)
      VALUES (?, ?, 'draft', ?, 0)
    `)
    const seedChapters = (
      items: ReadonlyArray<{ chapterNumber: number; title: string; content: string }>,
      version = 1,
    ) => {
      for (const ch of items) {
        const contentId = Number(insertContent.run('draft').lastInsertRowid)
        const draftId = Number(insertDraft.run(ch.chapterNumber, version, contentId).lastInsertRowid)
        FinalizationRepository.commit({
          finalizationId: `fin-1673-${ch.chapterNumber}-${randomSuffix()}`,
          draftId,
          chapterNumber: ch.chapterNumber,
          chapterTitle: ch.title,
          content: ch.content,
          contentHash: sha256(ch.content),
          contentRevision: 1,
          targetFileName: `第${ch.chapterNumber}章 ${ch.title}.txt`,
        })
      }
    }
    let suffixSeq = 0
    const randomSuffix = () => String(++suffixSeq)

    const threeChapters = [
      { chapterNumber: 1, title: '雨夜叩门声', content: '雨点砸在青石瓦片上，门外传来三声急促的叩门。' },
      { chapterNumber: 2, title: '水下三下板', content: '水底浑浊不堪，锈蚀的铜环在暗流里发出闷响。' },
      { chapterNumber: 3, title: '兽腹下的三响', content: '火折子亮起，照出青铜兽腹上深浅不一的刻痕。' },
    ]
    seedChapters(threeChapters)

    const grants = new ExternalFileGrantService()
    const grant = grants.issueDirectory({
      webContentsId: 19,
      directoryPath: exportPath,
      operations: ['write', 'create'],
      ttlMs: 60_000,
      maxUses: 40,
    })
    registerExternalFileGrantController(grants, nodeTestSecureFileSystem)
    const projectSession: ProjectSessionContext = { projectId: 'proj-1673', leaseId: 'lease-1673', projectPath }
    setActiveProjectSessionContext(projectSession)
    const event = { sender: { id: 19, once: vi.fn() } }
    vi.stubGlobal('window', {
      aiNovelAPI: {
        invoke: async (channel: string, ...args: unknown[]) => {
          if (channel === 'db:draft-export-snapshot') return FinalizationRepository.listAuthoritativeForExport()
          if (channel === 'db:draft-export-authority-current') {
            return FinalizationRepository.matchesAuthoritativeExportReceipt(args[0] as never)
          }
          if (channel === 'db:project-core-get') return ProjectCoreRepository.get()
          const ipcHandler = electronMocks.handlers.get(channel)
          if (!ipcHandler) throw new Error(`Missing IPC handler: ${channel}`)
          return ipcHandler(event, ...args)
        },
      },
    })
    const snapshot = {
      id: projectSession.projectId,
      sessionLease: projectSession.leaseId,
      path: projectPath,
      name: '断碑录',
      novelConfig: { genre: '悬疑', targetAudience: '全龄', writingLanguage: 'zh-CN' as const },
    }
    const previewFromPages = (
      pages: Parameters<typeof manuscriptSections>[0],
      pickDecisions: (sections: ReturnType<typeof manuscriptSections>) => AuthorImportDecision[],
    ) => {
      const sections = manuscriptSections(pages)
      const composed = composeManuscript(sections, pickDecisions(sections))
      expect(composed.choices.some(choice => choice.requiresDecision || choice.problem)).toBe(false)
      return FinalizedDraftImportRepository.preview(composed.chapters.map(ch => ({
        chapterNumber: ch.number,
        title: ch.title,
        content: ch.content,
        wordCount: ch.wordCount,
      })))
    }
    const skipFront = (sections: ReturnType<typeof manuscriptSections>): AuthorImportDecision[] => sections
      .filter(section => section.choice.kind === 'front')
      .map(section => ({ id: section.choice.id, action: 'skip' as const }))
    const skipFrontAndSeparators = (
      sections: ReturnType<typeof manuscriptSections>,
      withOutlineStart = false,
    ): AuthorImportDecision[] => {
      const decisions: AuthorImportDecision[] = []
      let pickedStart = false
      for (const section of sections) {
        if (section.choice.kind === 'front') decisions.push({ id: section.choice.id, action: 'skip' })
        if (withOutlineStart && !pickedStart && section.start && section.choice.number === 1 && section.source.includes('雨点砸在青石瓦片上')) {
          decisions.push({ id: section.start.id, action: 'start' })
          pickedStart = true
        }
        if (section.separator) decisions.push({ id: section.separator.id, action: 'skip' })
      }
      return decisions
    }

    for (const includeOutline of [false, true]) {
      const txtExport = await exportNovel({ format: 'txt', grantId: grant.grantId, includeOutline }, snapshot, projectSession)
      expect(txtExport.success).toBe(true)
      const txtContent = fs.readFileSync(path.join(exportPath, txtExport.path!), 'utf8')
      expect(txtContent.endsWith('\n\n')).toBe(true)
      expect(previewFromPages([{ sourceIndex: 0, title: '断碑录', content: txtContent }], skipFront)).toMatchObject({
        classification: 'exact-duplicate',
        duplicateChapterNumbers: [1, 2, 3],
        conflictChapterNumbers: [],
        newChapterNumbers: [],
      })

      const crlfContent = txtContent.replace(/\n/g, '\r\n')
      expect(previewFromPages([{ sourceIndex: 0, title: '断碑录', content: crlfContent }], skipFront)).toMatchObject({
        classification: 'exact-duplicate',
        duplicateChapterNumbers: [1, 2, 3],
        conflictChapterNumbers: [],
      })

      const appendedTxt = `${txtContent}第4章 续章\n\n新写一章。\n\n`
      expect(previewFromPages([{ sourceIndex: 0, title: '断碑录', content: appendedTxt }], skipFront)).toMatchObject({
        classification: 'ready',
        duplicateChapterNumbers: [1, 2, 3],
        newChapterNumbers: [4],
        conflictChapterNumbers: [],
      })

      const editedLastChapter = txtContent.replace('深浅不一的刻痕。', '深浅不一的刻痕与暗记。')
      expect(previewFromPages([{ sourceIndex: 0, title: '断碑录', content: editedLastChapter }], skipFront)).toMatchObject({
        classification: 'conflict',
        duplicateChapterNumbers: [1, 2],
        conflictChapterNumbers: [3],
      })

      const mdExport = await exportNovel({ format: 'merged-md', grantId: grant.grantId, includeOutline }, snapshot, projectSession)
      expect(mdExport.success).toBe(true)
      const mdContent = fs.readFileSync(path.join(exportPath, mdExport.path!), 'utf8')
      expect(previewFromPages(
        [{ sourceIndex: 0, title: '断碑录', content: mdContent }],
        sections => skipFrontAndSeparators(sections, includeOutline),
      )).toMatchObject({
        classification: 'exact-duplicate',
        duplicateChapterNumbers: [1, 2, 3],
        conflictChapterNumbers: [],
      })
    }

    const splitExport = await exportNovel({ format: 'split-md', grantId: grant.grantId, includeOutline: false }, snapshot, projectSession)
    expect(splitExport.success).toBe(true)
    const splitDir = path.join(exportPath, splitExport.path!)
    const splitFiles = fs.readdirSync(splitDir).sort()
    expect(splitFiles).toEqual(['chapter_1.md', 'chapter_2.md', 'chapter_3.md'])
    const splitPages = splitFiles.map((file, sourceIndex) => ({
      sourceIndex,
      title: path.parse(file).name,
      number: sourceIndex + 1,
      content: fs.readFileSync(path.join(splitDir, file), 'utf8'),
    }))
    expect(previewFromPages(splitPages, () => [])).toMatchObject({
      classification: 'exact-duplicate',
      duplicateChapterNumbers: [1, 2, 3],
      conflictChapterNumbers: [],
    })

    db.prepare("UPDATE drafts_all SET status = 'archived' WHERE chapter_number > 1").run()
    for (const includeOutline of [false, true]) {
      const singleTxt = await exportNovel({ format: 'txt', grantId: grant.grantId, includeOutline }, snapshot, projectSession)
      expect(singleTxt.success).toBe(true)
      const singleContent = fs.readFileSync(path.join(exportPath, singleTxt.path!), 'utf8')
      expect(singleContent.endsWith('\n\n')).toBe(true)
      expect(previewFromPages([{ sourceIndex: 0, title: '断碑录', content: singleContent }], skipFront)).toMatchObject({
        classification: 'exact-duplicate',
        duplicateChapterNumbers: [1],
        conflictChapterNumbers: [],
      })
      const singleEdited = singleContent.replace('急促的叩门。', '急促的拍门。')
      expect(previewFromPages([{ sourceIndex: 0, title: '断碑录', content: singleEdited }], skipFront)).toMatchObject({
        classification: 'conflict',
        conflictChapterNumbers: [1],
      })
    }

    db.prepare("UPDATE drafts_all SET status = 'archived'").run()
    const trailingNewlineChapters = [
      { chapterNumber: 1, title: '雨夜叩门声', content: '雨点砸在青石瓦片上。\n' },
      { chapterNumber: 2, title: '水下三下板', content: '水底浑浊不堪。\n' },
    ]
    seedChapters(trailingNewlineChapters, 2)
    const mdTrailingExport = await exportNovel(
      { format: 'merged-md', grantId: grant.grantId, includeOutline: false },
      snapshot,
      projectSession,
    )
    expect(mdTrailingExport.success).toBe(true)
    const mdTrailingContent = fs.readFileSync(path.join(exportPath, mdTrailingExport.path!), 'utf8')
    const mdTrailingSections = manuscriptSections([{ sourceIndex: 0, title: '断碑录', content: mdTrailingContent }])
    const mdTrailingComposed = composeManuscript(mdTrailingSections, skipFrontAndSeparators(mdTrailingSections, false))
    expect(mdTrailingComposed.chapters.map(ch => ch.content)).toEqual([
      '雨点砸在青石瓦片上。\n',
      '水底浑浊不堪。\n',
    ])
    expect(FinalizedDraftImportRepository.preview(mdTrailingComposed.chapters.map(ch => ({
      chapterNumber: ch.number,
      title: ch.title,
      content: ch.content,
      wordCount: ch.wordCount,
    })))).toMatchObject({
      classification: 'exact-duplicate',
      duplicateChapterNumbers: [1, 2],
      conflictChapterNumbers: [],
    })
  })
})

const globalEnvironmentKeys = ['AI_NOVEL_APP_DATA_HOME', 'AI_NOVEL_LEGACY_SOURCE_HOME', 'AI_NOVEL_VELA_HOME'] as const
let globalFixtureRoot = ''
const previousGlobalEnvironment = new Map<string, string | undefined>()
beforeAll(async () => {
  for (const key of globalEnvironmentKeys) previousGlobalEnvironment.set(key, process.env[key])
  const cache = path.resolve('.runtime/.cache')
  fs.mkdirSync(cache, { recursive: true })
  globalFixtureRoot = fs.mkdtempSync(path.join(cache, 'export-service-integration-global-'))
  process.env.AI_NOVEL_LEGACY_SOURCE_HOME = path.join(globalFixtureRoot, 'legacy')
  await (await import('../../../electron/services/__tests__/global-data-fixture')).prepareGlobalDataFixture(globalFixtureRoot)
})
afterAll(() => {
  for (const key of globalEnvironmentKeys) {
    const previous = previousGlobalEnvironment.get(key)
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
  vi.resetModules()
  if (globalFixtureRoot) fs.rmSync(globalFixtureRoot, { recursive: true, force: true })
})
