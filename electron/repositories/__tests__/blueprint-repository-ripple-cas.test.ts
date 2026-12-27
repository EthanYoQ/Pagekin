import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import type BetterSqlite3 from 'better-sqlite3'

import { getProjectDb } from '../../database'
import { BlueprintRepository, type BlueprintData } from '../blueprint-repository'
import { blueprintRippleHash } from '../../../src/shared/blueprint-ripple-patch'

vi.mock('../../database', () => ({
  getProjectDb: vi.fn(),
}))

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')

function createTestDb(): BetterSqlite3.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE blueprints (
      chapter_number INTEGER PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      role TEXT DEFAULT '',
      purpose TEXT DEFAULT '',
      key_events TEXT DEFAULT '',
      characters TEXT DEFAULT '[]',
      suspense_hook TEXT DEFAULT '',
      user_guidance TEXT DEFAULT '',
      start_state TEXT NOT NULL DEFAULT '',
      end_state TEXT NOT NULL DEFAULT '',
      must_avoid TEXT NOT NULL DEFAULT '',
      pov_character TEXT NOT NULL DEFAULT '',
      notes TEXT DEFAULT '',
      notes_updated_at TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chapter_number INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft'
    );
  `)
  return db
}

function sampleBlueprint(chapterNumber: number): BlueprintData {
  return {
    chapterNumber,
    title: `旧第${chapterNumber}章`,
    role: '发展',
    purpose: `旧目的${chapterNumber}`,
    keyEvents: `旧事件${chapterNumber}`,
    characters: ['林舟', '苏晚'],
    suspenseHook: `旧钩子${chapterNumber}`,
    userGuidance: `保留作者微操${chapterNumber}`,
    startState: `旧起点${chapterNumber}`,
    endState: `旧终点${chapterNumber}`,
    mustAvoid: '',
    povCharacter: '林舟',
    notes: `保留章节要点${chapterNumber}`,
    notesUpdatedAt: '2026-12-01 08:00:00',
  }
}

let db: BetterSqlite3.Database

beforeEach(() => {
  db = createTestDb()
  vi.mocked(getProjectDb).mockReturnValue(db)
})

afterEach(() => {
  db.close()
  vi.mocked(getProjectDb).mockReturnValue(null)
})

describe('BlueprintRepository.applyRipplePatches CAS', () => {
  it('merges multi-field patches atomically when baseBlueprintHash matches, preserving notes and userGuidance', () => {
    const ch11 = sampleBlueprint(11)
    const ch12 = sampleBlueprint(12)
    BlueprintRepository.upsertMany([ch11, ch12])

    const result = BlueprintRepository.applyRipplePatches([
      {
        chapterNumber: 11,
        baseBlueprintHash: blueprintRippleHash(ch11),
        patch: {
          title: '雾夜渡口',
          keyEvents: '林舟借巡检名义藏身货舱',
          characters: ['林舟', '苏晚', '老周'],
        },
      },
      {
        chapterNumber: 12,
        baseBlueprintHash: blueprintRippleHash(ch12),
        patch: {
          startState: '林舟已在货舱待命',
          suspenseHook: '舱门外响起脚步声',
        },
      },
    ])

    expect(result).toEqual({ appliedChapters: [11, 12], staleChapters: [] })
    const saved11 = BlueprintRepository.getByChapter(11)!
    expect(saved11.title).toBe('雾夜渡口')
    expect(saved11.keyEvents).toBe('林舟借巡检名义藏身货舱')
    expect(saved11.characters).toEqual(['林舟', '苏晚', '老周'])
    expect(saved11.purpose).toBe('旧目的11')
    expect(saved11.userGuidance).toBe('保留作者微操11')
    expect(saved11.notes).toBe('保留章节要点11')
    expect(saved11.notesUpdatedAt).toBe('2026-12-01 08:00:00')

    const saved12 = BlueprintRepository.getByChapter(12)!
    expect(saved12.startState).toBe('林舟已在货舱待命')
    expect(saved12.suspenseHook).toBe('舱门外响起脚步声')
    expect(saved12.title).toBe('旧第12章')
  })

  it('marks hash-mismatched, finalized, and missing chapters as stale without blocking healthy chapters', () => {
    const ch11 = sampleBlueprint(11)
    const ch12 = sampleBlueprint(12)
    const ch13 = sampleBlueprint(13)
    BlueprintRepository.upsertMany([ch11, ch12, ch13])
    db.prepare("INSERT INTO drafts (chapter_number, status) VALUES (11, 'finalized')").run()
    db.prepare("INSERT INTO drafts (chapter_number, status) VALUES (13, 'draft')").run()

    const hash11 = blueprintRippleHash(ch11)
    const staleHash12 = blueprintRippleHash(ch12)
    const hash13 = blueprintRippleHash(ch13)
    BlueprintRepository.upsert({ ...ch12, purpose: '作者中途手动改过' })

    const result = BlueprintRepository.applyRipplePatches([
      { chapterNumber: 11, baseBlueprintHash: hash11, patch: { purpose: '不应覆盖定稿章' } },
      { chapterNumber: 12, baseBlueprintHash: staleHash12, patch: { purpose: '不应覆盖已改章' } },
      { chapterNumber: 13, baseBlueprintHash: hash13, patch: { purpose: '健康未定稿章应写入' } },
      { chapterNumber: 99, baseBlueprintHash: hash13, patch: { purpose: '不存在的章' } },
    ])

    expect(result).toEqual({ appliedChapters: [13], staleChapters: [11, 12, 99] })
    expect(BlueprintRepository.getByChapter(11)?.purpose).toBe('旧目的11')
    expect(BlueprintRepository.getByChapter(12)?.purpose).toBe('作者中途手动改过')
    expect(BlueprintRepository.getByChapter(13)?.purpose).toBe('健康未定稿章应写入')
  })

  it('rejects invalid apply requests before mutating any blueprint row', () => {
    const ch11 = sampleBlueprint(11)
    const ch12 = sampleBlueprint(12)
    BlueprintRepository.upsertMany([ch11, ch12])
    const hash11 = blueprintRippleHash(ch11)
    const hash12 = blueprintRippleHash(ch12)

    const nineItems = Array.from({ length: 9 }, (_, index) => ({
      chapterNumber: index + 1,
      baseBlueprintHash: hash11,
      patch: { title: `新第${index + 1}章` },
    }))
    expect(() => BlueprintRepository.applyRipplePatches(nineItems)).toThrow('BLUEPRINT_RIPPLE_APPLY_INVALID')

    expect(() => BlueprintRepository.applyRipplePatches([
      { chapterNumber: 11, baseBlueprintHash: hash11, patch: { title: '不应写入' } },
      { chapterNumber: 11, baseBlueprintHash: hash11, patch: { purpose: '重复章号' } },
    ])).toThrow('BLUEPRINT_RIPPLE_APPLY_INVALID')

    expect(() => BlueprintRepository.applyRipplePatches([
      { chapterNumber: 11, baseBlueprintHash: hash11, patch: { title: '不应写入' } },
      { chapterNumber: 12, baseBlueprintHash: hash12, patch: {} },
    ])).toThrow('BLUEPRINT_RIPPLE_APPLY_INVALID')

    expect(() => BlueprintRepository.applyRipplePatches([
      { chapterNumber: 11, baseBlueprintHash: hash11, patch: { title: '不应写入' } },
      { chapterNumber: 12, baseBlueprintHash: hash12, patch: { unknownKey: '非法字段' } as never },
    ])).toThrow('BLUEPRINT_RIPPLE_APPLY_INVALID')

    expect(() => BlueprintRepository.applyRipplePatches([
      { chapterNumber: 11, baseBlueprintHash: hash11, patch: { title: '不应写入' } },
      { chapterNumber: 12, baseBlueprintHash: hash12, patch: { characters: [1] as unknown as string[] } },
    ])).toThrow('BLUEPRINT_RIPPLE_APPLY_INVALID')

    expect(() => BlueprintRepository.applyRipplePatches([
      { chapterNumber: 11, baseBlueprintHash: hash11, patch: { title: '   ' } },
    ])).toThrow('BLUEPRINT_RIPPLE_APPLY_INVALID')

    expect(() => BlueprintRepository.applyRipplePatches([
      { chapterNumber: 11, baseBlueprintHash: hash11, patch: { keyEvents: '' } },
    ])).toThrow('BLUEPRINT_RIPPLE_APPLY_INVALID')

    expect(BlueprintRepository.getByChapter(11)?.title).toBe('旧第11章')
    expect(BlueprintRepository.getByChapter(12)?.title).toBe('旧第12章')

    const clearOptional = BlueprintRepository.applyRipplePatches([
      { chapterNumber: 11, baseBlueprintHash: hash11, patch: { suspenseHook: '', povCharacter: '' } },
    ])
    expect(clearOptional).toEqual({ appliedChapters: [11], staleChapters: [] })
    expect(BlueprintRepository.getByChapter(11)?.suspenseHook).toBe('')
    expect(BlueprintRepository.getByChapter(11)?.povCharacter).toBeUndefined()
  })

  it('merges partial per-field selections while keeping unchecked fields and rejects stale hash after external edit', () => {
    const ch11 = sampleBlueprint(11)
    BlueprintRepository.upsert(ch11)
    const initialHash = blueprintRippleHash(ch11)

    const partial = BlueprintRepository.applyRipplePatches([
      {
        chapterNumber: 11,
        baseBlueprintHash: initialHash,
        patch: { keyEvents: '仅接受冲突改动' },
      },
    ])
    expect(partial).toEqual({ appliedChapters: [11], staleChapters: [] })

    const updated = BlueprintRepository.getByChapter(11)!
    expect(updated.keyEvents).toBe('仅接受冲突改动')
    expect(updated.title).toBe('旧第11章')
    expect(updated.purpose).toBe('旧目的11')
    expect(updated.suspenseHook).toBe('旧钩子11')
    expect(updated.notes).toBe('保留章节要点11')
    expect(updated.userGuidance).toBe('保留作者微操11')

    const staleRetry = BlueprintRepository.applyRipplePatches([
      {
        chapterNumber: 11,
        baseBlueprintHash: initialHash,
        patch: { title: '旧哈希不应覆盖' },
      },
    ])
    expect(staleRetry).toEqual({ appliedChapters: [], staleChapters: [11] })
    expect(BlueprintRepository.getByChapter(11)?.title).toBe('旧第11章')
  })
})
