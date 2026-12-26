import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type BetterSqlite3 from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getProjectDb } from '../../database'
import { createLiveRowViews } from '../../../test/helpers/live-row-views'
import { DraftRepository } from '../draft-repository'

vi.mock('../../database', () => ({
  getProjectDb: vi.fn(),
}))

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')

let db: BetterSqlite3.Database

beforeEach(() => {
  db = new Database(':memory:')
  db.exec(`
    CREATE TABLE contents (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE drafts (
      id INTEGER PRIMARY KEY,
      chapter_number INTEGER NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      source TEXT NOT NULL DEFAULT 'write',
      content_id INTEGER NOT NULL,
      word_count INTEGER NOT NULL,
      source_dependencies TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE finalization_outbox (
      finalization_id TEXT PRIMARY KEY,
      draft_id INTEGER NOT NULL UNIQUE,
      chapter_number INTEGER NOT NULL,
      chapter_title TEXT NOT NULL,
      content_hash TEXT NOT NULL DEFAULT '',
      content_snapshot TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE blueprints (chapter_number INTEGER PRIMARY KEY);
  `)
  db.prepare('INSERT INTO contents (id, body) VALUES (?, ?)').run(1, '定稿快照正文')
  db.prepare(`
    INSERT INTO drafts (id, chapter_number, version, status, content_id, word_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(1, 1, 1, 'finalized', 1, 6)
  createLiveRowViews(db)
  vi.mocked(getProjectDb).mockReturnValue(db)
})

afterEach(() => {
  db.close()
  vi.clearAllMocks()
})

describe('DraftRepository finalized immutability guard', () => {
  it('lists the finalized outbox chapter title as authoritative draft metadata', () => {
    db.prepare(`
      INSERT INTO finalization_outbox_all (finalization_id, draft_id, chapter_number, chapter_title)
      VALUES (?, ?, ?, ?)
    `).run('finalization-1', 1, 1, '蓝镜初亮')

    expect(DraftRepository.listAll()).toMatchObject([{
      id: 1,
      chapterNumber: 1,
      chapterTitle: '蓝镜初亮',
      status: 'finalized',
    }])
  })

  it('keeps the finalized title in chapter-scoped metadata reloads', () => {
    db.prepare(`
      INSERT INTO finalization_outbox_all (finalization_id, draft_id, chapter_number, chapter_title)
      VALUES (?, ?, ?, ?)
    `).run('finalization-1', 1, 1, '蓝镜初亮')

    expect(DraftRepository.listByChapter(1)[0]?.chapterTitle).toBe('蓝镜初亮')
    expect(DraftRepository.getMeta(1)?.chapterTitle).toBe('蓝镜初亮')
    expect(DraftRepository.getLatestByChapter(1)?.chapterTitle).toBe('蓝镜初亮')
    expect(DraftRepository.getFinalizedByChapter(1)?.chapterTitle).toBe('蓝镜初亮')
  })

  it('lists draft metadata across chapters without relying on blueprint rows', () => {
    db.prepare('INSERT INTO contents (id, body) VALUES (?, ?)').run(2, '第二章定稿正文')
    db.prepare(`
      INSERT INTO drafts_all (id, chapter_number, version, status, content_id, word_count)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(2, 2, 1, 'finalized', 2, 7)

    expect(DraftRepository.listAll()).toMatchObject([
      { id: 1, chapterNumber: 1, version: 1, status: 'finalized' },
      { id: 2, chapterNumber: 2, version: 1, status: 'finalized' },
    ])
  })

  it('lists finalized chapters without a blueprint using the latest finalized draft, UTF-8 byte size, and content hash', () => {
    const bodyV1 = '第二章旧版定稿正文'
    const bodyV2 = '第二章改后最新定稿正文'
    db.prepare('INSERT INTO contents (id, body) VALUES (?, ?)').run(2, bodyV1)
    db.prepare('INSERT INTO contents (id, body) VALUES (?, ?)').run(3, bodyV2)
    db.prepare('INSERT INTO contents (id, body) VALUES (?, ?)').run(4, '第三章定稿正文')
    db.prepare(`
      INSERT INTO finalization_outbox_all (finalization_id, draft_id, chapter_number, chapter_title)
      VALUES (?, ?, ?, ?)
    `).run('finalization-2', 2, 2, '第二章初稿')
    db.prepare(`
      INSERT INTO finalization_outbox_all (finalization_id, draft_id, chapter_number, chapter_title)
      VALUES (?, ?, ?, ?)
    `).run('finalization-3', 3, 2, '第二章改后定稿')
    db.prepare(`
      INSERT INTO drafts_all (id, chapter_number, version, status, content_id, word_count)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(2, 2, 1, 'finalized', 2, 9)
    db.prepare(`
      INSERT INTO drafts_all (id, chapter_number, version, status, content_id, word_count)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(3, 2, 2, 'finalized', 3, 11)
    db.prepare(`
      INSERT INTO drafts_all (id, chapter_number, version, status, content_id, word_count)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(4, 3, 1, 'finalized', 4, 7)
    db.prepare('INSERT INTO blueprints (chapter_number) VALUES (1), (3)').run()

    expect(DraftRepository.listFinalizedWithoutBlueprint()).toEqual([
      {
        draftId: 3,
        chapterNumber: 2,
        title: '第二章改后定稿',
        wordCount: 11,
        contentBytes: Buffer.byteLength(bodyV2, 'utf8'),
        contentHash: createHash('sha256').update(bodyV2, 'utf8').digest('hex'),
      },
    ])
  })

  it('excludes a finalized chapter without a blueprint while an active reopen draft is open', () => {
    const body = '第二章定稿正文'
    const hash = createHash('sha256').update(body, 'utf8').digest('hex')
    db.prepare('INSERT INTO contents (id, body) VALUES (?, ?)').run(2, body)
    db.prepare('INSERT INTO contents (id, body) VALUES (?, ?)').run(3, '第二章重开修改中')
    db.prepare(`
      INSERT INTO finalization_outbox_all (finalization_id, draft_id, chapter_number, chapter_title, content_hash, content_snapshot)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('finalization-2', 2, 2, '第二章', hash, body)
    db.prepare(`
      INSERT INTO drafts_all (id, chapter_number, version, status, content_id, word_count)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(2, 2, 1, 'finalized', 2, 7)
    db.prepare(`
      INSERT INTO drafts_all (id, chapter_number, version, status, content_id, word_count, source_dependencies)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(3, 2, 2, 'revised', 3, 8, JSON.stringify([{
      draftId: 2,
      contentHash: hash,
      kind: 'finalized',
      chapterNumber: 2,
      finalizationId: 'finalization-2',
    }]))
    db.prepare('INSERT INTO blueprints (chapter_number) VALUES (1)').run()

    expect(DraftRepository.listFinalizedWithoutBlueprint()).toEqual([])
  })

  it('streams chapter bodies one by one and batches reopen checks across many multi-version chapters', () => {
    const insertContent = db.prepare('INSERT INTO contents (id, body) VALUES (?, ?)')
    const insertDraft = db.prepare(`
      INSERT INTO drafts_all (id, chapter_number, version, status, content_id, word_count, source_dependencies)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    const insertOutbox = db.prepare(`
      INSERT INTO finalization_outbox_all (finalization_id, draft_id, chapter_number, chapter_title, content_hash, content_snapshot)
      VALUES (?, ?, ?, ?, ?, ?)
    `)

    db.prepare('INSERT INTO blueprints (chapter_number) VALUES (1)').run()

    let nextId = 10
    const expected: Array<{
      draftId: number
      chapterNumber: number
      title: string
      wordCount: number
      contentBytes: number
      contentHash: string
    }> = []

    for (let chapter = 2; chapter <= 21; chapter += 1) {
      const oldBody = `第${chapter}章旧版定稿`.repeat(10)
      const oldId = nextId++
      insertContent.run(oldId, oldBody)
      insertDraft.run(oldId, chapter, 1, 'finalized', oldId, oldBody.length, '[]')
      insertOutbox.run(`fin-${oldId}`, oldId, chapter, `旧名${chapter}`, createHash('sha256').update(oldBody, 'utf8').digest('hex'), oldBody)

      const latestBody = `第${chapter}章最新定稿正文`.repeat(10)
      const latestHash = createHash('sha256').update(latestBody, 'utf8').digest('hex')
      const latestId = nextId++
      insertContent.run(latestId, latestBody)
      insertDraft.run(latestId, chapter, 2, 'finalized', latestId, latestBody.length, '[]')
      insertOutbox.run(`fin-${latestId}`, latestId, chapter, `新名${chapter}`, latestHash, latestBody)

      if (chapter === 5 || chapter === 12) {
        db.prepare('INSERT INTO blueprints (chapter_number) VALUES (?)').run(chapter)
        continue
      }

      if (chapter === 7 || chapter === 15) {
        const reopenId = nextId++
        insertContent.run(reopenId, `第${chapter}章重开草稿`)
        insertDraft.run(reopenId, chapter, 3, 'revised', reopenId, 12, JSON.stringify([{
          draftId: latestId,
          contentHash: latestHash,
          kind: 'finalized',
          chapterNumber: chapter,
          finalizationId: `fin-${latestId}`,
        }]))
        continue
      }

      if (chapter === 9) {
        const staleReopenId = nextId++
        insertContent.run(staleReopenId, '第9章过期重开草稿')
        insertDraft.run(staleReopenId, chapter, 3, 'revised', staleReopenId, 12, JSON.stringify([{
          draftId: oldId,
          contentHash: createHash('sha256').update(oldBody, 'utf8').digest('hex'),
          kind: 'finalized',
          chapterNumber: chapter,
          finalizationId: `fin-${oldId}`,
        }]))
      }

      expected.push({
        draftId: latestId,
        chapterNumber: chapter,
        title: `新名${chapter}`,
        wordCount: latestBody.length,
        contentBytes: Buffer.byteLength(latestBody, 'utf8'),
        contentHash: latestHash,
      })
    }

    const executedSql: string[] = []
    let bodyReads = 0
    let dependencyBodyAllCalls = 0
    let dependencyBodyIterateCalls = 0
    const originalPrepare = db.prepare.bind(db)
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      executedSql.push(sql)
      const stmt = originalPrepare(sql)
      if (/^\s*SELECT\s+body\s+FROM\s+contents\s+WHERE\s+id\s*=\s*\?\s*$/iu.test(sql)) {
        const originalGet = stmt.get.bind(stmt)
        stmt.get = ((...args: unknown[]) => {
          bodyReads += 1
          return originalGet(...args)
        }) as typeof stmt.get
      } else if (/\bcontents\.body\b/iu.test(sql)) {
        const originalAll = stmt.all.bind(stmt)
        stmt.all = ((...args: unknown[]) => {
          dependencyBodyAllCalls += 1
          return originalAll(...args)
        }) as typeof stmt.all
        const originalIterate = stmt.iterate.bind(stmt)
        stmt.iterate = ((...args: unknown[]) => {
          dependencyBodyIterateCalls += 1
          return originalIterate(...args)
        }) as typeof stmt.iterate
      }
      return stmt
    }) as typeof db.prepare)

    try {
      const actual = DraftRepository.listFinalizedWithoutBlueprint()
      expect(actual).toEqual(expected)
      expect(actual).toHaveLength(16)
      expect(executedSql[0]).not.toMatch(/contents\.body/iu)
      expect(executedSql.filter(sql => /WHERE\s+chapter_number\s*=\s*\?/iu.test(sql))).toHaveLength(0)
      expect(executedSql.filter(sql => /WHERE\s+chapter_number\s+IN\s*\(/iu.test(sql))).toHaveLength(1)
      expect(dependencyBodyAllCalls).toBe(0)
      expect(dependencyBodyIterateCalls).toBeGreaterThanOrEqual(1)
      expect(bodyReads).toBe(expected.length)
    } finally {
      prepareSpy.mockRestore()
    }
  })

  it('does not allow a generic content update to silently mutate finalized database fact', () => {
    expect(() => DraftRepository.updateContent(1, '后续编辑正文', 6))
      .toThrow('DRAFT_FINALIZED_READ_ONLY')
    expect(db.prepare('SELECT body FROM contents WHERE id = 1').get())
      .toEqual({ body: '定稿快照正文' })
    expect(db.prepare('SELECT word_count FROM drafts WHERE id = 1').get())
      .toEqual({ word_count: 6 })
  })

  it('does not allow a generic status update to reopen finalized fact', () => {
    expect(() => DraftRepository.updateStatus(1, 'draft'))
      .toThrow('DRAFT_FINALIZED_READ_ONLY')
    expect(db.prepare('SELECT status FROM drafts WHERE id = 1').get())
      .toEqual({ status: 'finalized' })
  })

  it('rechecks authoritative status and refuses generic deletion after finalization', () => {
    db.prepare(`
      INSERT INTO finalization_outbox_all (finalization_id, draft_id, chapter_number, chapter_title)
      VALUES (?, ?, ?, ?)
    `).run('finalization-1', 1, 1, '蓝镜初亮')

    expect(() => DraftRepository.delete(1)).toThrow('FINALIZED_DRAFT_DELETE_REQUIRED')
    expect(DraftRepository.getFull(1)).toMatchObject({
      id: 1,
      status: 'finalized',
      content: '定稿快照正文',
    })
    expect(db.prepare('SELECT finalization_id FROM finalization_outbox WHERE draft_id = 1').get())
      .toEqual({ finalization_id: 'finalization-1' })
  })

  it('rejects author draft creation with reopen dependencies, invalid payloads, or an existing working draft', () => {
    const finalizedHash = createHash('sha256').update('定稿快照正文').digest('hex')
    expect(() => DraftRepository.create({
      chapterNumber: 1,
      source: 'author',
      content: '',
      wordCount: 0,
      sourceDependencies: [{ kind: 'legacy-finalized', draftId: 1, chapterNumber: 1, contentHash: finalizedHash }],
    })).toThrow('GENERATION_DRAFT_DEPENDENCY_INVALID')

    expect(() => DraftRepository.create({
      chapterNumber: 1,
      source: 'author',
      content: '',
      wordCount: 0,
    })).toThrow('CHAPTER_FINALIZED_REOPEN_REQUIRED')

    expect(() => DraftRepository.create({
      chapterNumber: 2,
      source: 'unknown' as never,
      content: '',
      wordCount: 0,
    })).toThrow('DRAFT_SOURCE_INVALID')

    expect(() => DraftRepository.create({
      chapterNumber: 2,
      source: 'author',
      content: 123 as never,
      wordCount: 0,
    })).toThrow('DRAFT_CONTENT_INVALID')

    const firstId = DraftRepository.create({
      chapterNumber: 2,
      source: 'author',
      content: '',
      wordCount: 0,
    })
    expect(firstId).toBeGreaterThan(0)

    expect(() => DraftRepository.create({
      chapterNumber: 2,
      source: 'author',
      content: '',
      wordCount: 0,
    })).toThrow('DRAFT_AUTHOR_WORKING_EXISTS')
    expect(DraftRepository.listByChapter(2)).toHaveLength(1)
  })
})
