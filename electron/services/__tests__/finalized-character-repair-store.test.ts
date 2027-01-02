import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CURRENT_DESKTOP_SCHEMA_VERSION } from '../../migrations/desktop-registry'
import { prepareCanonicalStorageFixture } from '../../../test/helpers/canonical-project-fixture'
import { getProjectDb } from '../../database'
import { FinalizationRepository } from '../../repositories/finalization-repository'
import { readFrozenCharacterSnapshot } from '../../repositories/finalized-character-state-helpers'
import { writeFrozenCharacterSnapshot } from '../../repositories/finalized-character-state-refresh'
import { textHash } from '../../repositories/generation-run-repository'
import { registerAsReopenDraft } from '../../../test/helpers/reopened-draft'
import {
  FINALIZED_CHARACTER_REPAIR_SOURCE_KEY,
  MAX_FINALIZED_CHARACTER_REPAIR_EXCERPT_CHARS,
  finalizedCharacterRepairProposalId,
} from '../../../src/shared/finalization-character-repair'
import {
  clearFinalizedCharacterRepair,
  hasOpenFinalizedCharacterRepair,
  listOpenFinalizedCharacterRepairs,
  markFinalizedCharacterRepairHandled,
  readFinalizedCharacterRepair,
  upsertFinalizedCharacterRepair,
} from '../finalized-character-repair-store'
import { CharacterProposalService } from '../character-proposal-service'

vi.mock('../../database', async importOriginal => ({
  ...await importOriginal<typeof import('../../database')>(),
  getProjectDb: vi.fn(),
}))

const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
const cleanup: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  vi.restoreAllMocks()
})

function openFixtureDb() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-repair-store-'))
  prepareCanonicalStorageFixture(root)
  const db = new Database(path.join(root, '.ai-novel', 'project.db'))
  vi.mocked(getProjectDb).mockReturnValue(db)
  cleanup.push(() => {
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  db.exec(`
    INSERT INTO project_core(id, project_name) VALUES('main', '待修清单测试');
    INSERT INTO characters(name, character_id, cs_provenance) VALUES('林岚', 'char-lin', '{}');
    INSERT INTO characters(name, character_id, cs_provenance) VALUES('周研', 'char-zhou', '{}');
  `)
  const finalizeChapter = (chapterNumber: number, draftId: number, finalizationId: string, body: string, version = 1) => {
    db.prepare('INSERT OR REPLACE INTO blueprints(chapter_number, title) VALUES(?, ?)').run(chapterNumber, `第${chapterNumber}章`)
    db.prepare('INSERT INTO contents(id, body) VALUES(?, ?)').run(draftId, body)
    db.prepare("INSERT INTO drafts_all(id, chapter_number, version, status, content_id, word_count) VALUES(?, ?, ?, 'draft', ?, ?)").run(
      draftId, chapterNumber, version, draftId, body.length,
    )
    if (version > 1) registerAsReopenDraft(db, draftId)
    FinalizationRepository.commit({
      finalizationId,
      draftId,
      chapterNumber,
      chapterTitle: `第${chapterNumber}章`,
      content: body,
      contentHash: textHash(body),
      contentRevision: version,
      targetFileName: `ch${chapterNumber}-v${version}.txt`,
    })
  }
  return { db, finalizeChapter }
}

describe('finalized-character-repair-store 零迁移持久化存储 (#1642)', () => {
  it('保持 Schema 15 零迁移，按章号升序读写待修项，支持幂等标记已处理、截断摘录与原子清除', () => {
    const { db, finalizeChapter } = openFixtureDb()
    expect(CURRENT_DESKTOP_SCHEMA_VERSION).toBe(15)
    expect(db.pragma('user_version', { simple: true })).toBe(15)

    finalizeChapter(1, 1, 'fin-1', '林岚走进北塔。')
    finalizeChapter(3, 3, 'fin-3', '林岚到达南门。')

    const longExcerpt = `开头\u0000${'摘'.repeat(MAX_FINALIZED_CHARACTER_REPAIR_EXCERPT_CHARS + 200)}`
    const ch3 = upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-3',
      draftId: 3,
      chapterNumber: 3,
      chapterTitle: '第3章',
      kind: 'circuit-broken',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '已自动暂停后续角色提取，等待补修',
      failedItems: [],
      rawExcerpt: longExcerpt,
    }, () => '2027-01-01T00:00:00.000Z')

    const ch1 = upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-1',
      draftId: 1,
      chapterNumber: 1,
      chapterTitle: '第1章',
      kind: 'partial',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
      summary: '已更新 1 位角色，另有 1 项待补修',
      failedItems: [{
        characterId: 'char-zhou',
        characterName: '周研',
        code: 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
        field: 'evidence.text',
        reason: '引用的正文依据在原文中找不到',
      }],
      appliedCharacterNames: ['林岚', '林岚', ' '],
      rawExcerpt: '{"updates":[]}',
    }, () => '2027-01-01T00:01:00.000Z')

    expect([...ch3.rawExcerpt!]).toHaveLength(MAX_FINALIZED_CHARACTER_REPAIR_EXCERPT_CHARS)
    expect(ch3.rawExcerpt).not.toContain('\u0000')
    expect(ch1.appliedCharacterNames).toEqual(['林岚'])

    const rawRow = db.prepare(
      'SELECT proposal_id, owner_character_id, source_key, source_hash, raw_value, candidate_ids_json, resolved_character_id, approval_id FROM character_identity_proposals WHERE proposal_id = ?',
    ).get(finalizedCharacterRepairProposalId('fin-1')) as Record<string, unknown>
    expect(rawRow).toMatchObject({
      proposal_id: 'fcr:fin-1',
      owner_character_id: null,
      source_key: FINALIZED_CHARACTER_REPAIR_SOURCE_KEY,
      candidate_ids_json: '[]',
      resolved_character_id: null,
      approval_id: null,
    })
    expect(rawRow.source_hash).toBe(textHash(String(rawRow.raw_value)))

    const open = listOpenFinalizedCharacterRepairs(db)
    expect(open.map(item => item.chapterNumber)).toEqual([1, 3])
    expect(hasOpenFinalizedCharacterRepair(db, 'fin-1')).toBe(true)
    expect(hasOpenFinalizedCharacterRepair(db, 'fin-3')).toBe(true)

    const handled = markFinalizedCharacterRepairHandled(db, 'fin-1', () => '2027-01-01T00:05:00.000Z')
    expect(handled).toMatchObject({ finalizationId: 'fin-1', status: 'handled', createdAt: '2027-01-01T00:01:00.000Z', updatedAt: '2027-01-01T00:05:00.000Z' })
    expect(hasOpenFinalizedCharacterRepair(db, 'fin-1')).toBe(false)
    expect(listOpenFinalizedCharacterRepairs(db).map(item => item.finalizationId)).toEqual(['fin-3'])

    const changesBeforeIdempotent = db.prepare('SELECT total_changes()').pluck().get()
    const handledAgain = markFinalizedCharacterRepairHandled(db, 'fin-1', () => '2027-01-01T00:06:00.000Z')
    expect(handledAgain).toEqual(handled)
    expect(db.prepare('SELECT total_changes()').pluck().get()).toBe(changesBeforeIdempotent)

    const reopened = upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-1',
      draftId: 1,
      chapterNumber: 1,
      chapterTitle: '第1章',
      kind: 'chapter-failed',
      failureCode: 'FINALIZED_CHARACTER_UPDATES_INVALID',
      summary: '返回格式不完整',
      failedItems: [{ characterName: '全章角色提取', code: 'FINALIZED_CHARACTER_UPDATES_INVALID', reason: '返回格式不完整' }],
    }, () => '2027-01-01T00:10:00.000Z')
    expect(reopened).toMatchObject({ status: 'open', createdAt: '2027-01-01T00:01:00.000Z', updatedAt: '2027-01-01T00:10:00.000Z' })
    expect(hasOpenFinalizedCharacterRepair(db, 'fin-1')).toBe(true)
    expect(readFinalizedCharacterRepair(db, '  fin-1  ')).toEqual(reopened)

    expect(clearFinalizedCharacterRepair(db, 'fin-1')).toBe(true)
    expect(clearFinalizedCharacterRepair(db, 'fin-1')).toBe(false)
    expect(readFinalizedCharacterRepair(db, 'fin-1')).toBeNull()
    expect(hasOpenFinalizedCharacterRepair(db, 'fin-1')).toBe(false)
  })

  it('拒读 source_hash 被篡改或结构损坏的行，并在重开再定稿或进回收站后自动过滤旧 finalizationId', () => {
    const { db, finalizeChapter } = openFixtureDb()
    finalizeChapter(1, 1, 'fin-1-v1', '第一版正文。', 1)
    finalizeChapter(2, 2, 'fin-2-v1', '第二章正文。', 1)

    upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-1-v1',
      draftId: 1,
      chapterNumber: 1,
      chapterTitle: '第1章',
      kind: 'chapter-failed',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '缺少正文依据',
      failedItems: [{ characterName: '林岚', code: 'FINALIZED_CHARACTER_EVIDENCE_MISSING', reason: '缺少正文依据' }],
    })
    upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-2-v1',
      draftId: 2,
      chapterNumber: 2,
      chapterTitle: '第2章',
      kind: 'chapter-failed',
      failureCode: 'FINALIZED_CHARACTER_FIELD_INVALID',
      summary: '字段格式错误',
      failedItems: [{ characterName: '周研', code: 'FINALIZED_CHARACTER_FIELD_INVALID', reason: '字段格式错误' }],
    })

    db.prepare('UPDATE character_identity_proposals SET raw_value = ? WHERE proposal_id = ?')
      .run('{"tampered":true}', finalizedCharacterRepairProposalId('fin-2-v1'))
    expect(readFinalizedCharacterRepair(db, 'fin-2-v1')).toBeNull()
    expect(hasOpenFinalizedCharacterRepair(db, 'fin-2-v1')).toBe(false)
    expect(listOpenFinalizedCharacterRepairs(db).map(item => item.finalizationId)).toEqual(['fin-1-v1'])

    finalizeChapter(1, 3, 'fin-1-v2', '第二版正文。', 2)
    expect(hasOpenFinalizedCharacterRepair(db, 'fin-1-v1')).toBe(false)
    expect(listOpenFinalizedCharacterRepairs(db)).toEqual([])

    upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-1-v2',
      draftId: 3,
      chapterNumber: 1,
      chapterTitle: '第1章',
      kind: 'partial',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_INVALID',
      summary: '部分失败',
      failedItems: [{ characterName: '周研', code: 'FINALIZED_CHARACTER_EVIDENCE_INVALID', reason: '依据对不上' }],
    })
    expect(listOpenFinalizedCharacterRepairs(db).map(item => item.finalizationId)).toEqual(['fin-1-v2'])

    db.prepare("UPDATE drafts_all SET status='deleted', deletion_id='trash-1', deleted_from_status='finalized', deleted_at='2027-01-01' WHERE id = 3").run()
    expect(hasOpenFinalizedCharacterRepair(db, 'fin-1-v2')).toBe(false)
    expect(listOpenFinalizedCharacterRepairs(db)).toEqual([])
  })

  it('与 fcs: 快照及 character-proposal-v1: 待审批提案 100% 隔离互不干扰', () => {
    const { db, finalizeChapter } = openFixtureDb()
    const body = '林岚进入北塔。'
    finalizeChapter(1, 1, 'fin-1', body, 1)
    const source = { draftId: 1, finalizationId: 'fin-1', chapterNumber: 1, contentHash: textHash(body) }
    writeFrozenCharacterSnapshot(db, {
      kind: 'finalized-character-snapshot:v1',
      source,
      identityRevision: 0,
      characters: [{ characterId: 'char-lin', displayNameSnapshot: '林岚', aliases: [] }],
    })
    const proposalPayload = JSON.stringify({
      version: 1,
      projectId: 'proj-1',
      proof: { items: [], sourceHash: textHash('empty'), provenance: null },
      batch: { proposalBatchId: 'cpb:test-1', revision: 0, status: 'pending-approval', source: { kind: 'import', operationId: 'op-1' }, items: [] },
    })
    db.prepare(
      'INSERT INTO character_identity_proposals(proposal_id, owner_character_id, source_key, source_hash, raw_value, candidate_ids_json) VALUES(?, NULL, ?, ?, ?, ?)',
    ).run('cpb:test-1', 'character-proposal-v1:proj-1', textHash(proposalPayload), proposalPayload, '[]')

    upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-1',
      draftId: 1,
      chapterNumber: 1,
      chapterTitle: '第1章',
      kind: 'partial',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '部分失败',
      failedItems: [{ characterId: 'char-zhou', characterName: '周研', code: 'FINALIZED_CHARACTER_EVIDENCE_MISSING', reason: '缺少依据' }],
      appliedCharacterNames: ['林岚'],
    })

    expect(readFrozenCharacterSnapshot(db, source)?.characters.map(item => item.characterId)).toEqual(['char-lin'])
    const proposalService = new CharacterProposalService(db, 'proj-1', () => ({ items: [], sourceHash: textHash('empty'), provenance: null }))
    expect(proposalService.listPendingFinalized()).toEqual([])
    expect(listOpenFinalizedCharacterRepairs(db)).toHaveLength(1)

    expect(clearFinalizedCharacterRepair(db, 'fin-1')).toBe(true)
    expect(readFrozenCharacterSnapshot(db, source)?.characters.map(item => item.characterId)).toEqual(['char-lin'])
    expect(db.prepare('SELECT COUNT(*) FROM character_identity_proposals WHERE proposal_id = ?').pluck().get('cpb:test-1')).toBe(1)
  })

  it('拒绝重开或错配定稿写入并保护原待修记录，且校验 partial/chapter-failed 的非空 failedItems 与表存在性', () => {
    const { db, finalizeChapter } = openFixtureDb()
    finalizeChapter(1, 1, 'fin-1-v1', '第一版正文。', 1)

    expect(() => upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-1-v1',
      draftId: 1,
      chapterNumber: 1,
      chapterTitle: '第1章',
      kind: 'partial',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '空明细应被拒绝',
      failedItems: [],
    })).toThrow('FINALIZED_CHARACTER_UPDATES_INVALID')

    expect(() => upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-1-v1',
      draftId: 1,
      chapterNumber: 1,
      chapterTitle: '第1章',
      kind: 'chapter-failed',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '整章失败空明细应被拒绝',
      failedItems: [],
    })).toThrow('FINALIZED_CHARACTER_UPDATES_INVALID')

    const saved = upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-1-v1',
      draftId: 1,
      chapterNumber: 1,
      chapterTitle: '第1章',
      kind: 'partial',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '原始合法待修记录',
      failedItems: [{ characterId: 'char-zhou', characterName: '周研', code: 'FINALIZED_CHARACTER_EVIDENCE_MISSING', reason: '缺少正文依据' }],
    })
    expect(readFinalizedCharacterRepair(db, ' fin-1-v1 ')).toEqual(saved)

    expect(() => upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-1-v1',
      draftId: 1,
      chapterNumber: 2,
      chapterTitle: '第2章',
      kind: 'circuit-broken',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '章号错配不得覆盖',
      failedItems: [],
    })).toThrow('GENERATION_FINALIZATION_SOURCE_CHANGED')
    expect(readFinalizedCharacterRepair(db, 'fin-1-v1')?.summary).toBe('原始合法待修记录')

    finalizeChapter(1, 2, 'fin-1-v2', '重开后新版正文。', 2)
    expect(() => upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-1-v1',
      draftId: 1,
      chapterNumber: 1,
      chapterTitle: '第1章',
      kind: 'circuit-broken',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '旧定稿已被取代应拒写',
      failedItems: [],
    })).toThrow('GENERATION_FINALIZATION_SOURCE_CHANGED')

    db.exec('DROP TABLE character_identity_proposals')
    expect(() => upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-1-v2',
      draftId: 2,
      chapterNumber: 1,
      chapterTitle: '第1章',
      kind: 'circuit-broken',
      failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      summary: '缺表应抛已登记错误码',
      failedItems: [],
    })).toThrow('GENERATION_FINALIZATION_SOURCE_CHANGED')
  })

  it('failedItems 上限容纳单次 1000 更新按 3 个冲突别名展开的 3000 条并拒绝 3001 条', () => {
    const { db, finalizeChapter } = openFixtureDb()
    finalizeChapter(1, 1, 'fin-limit-1', '林岚走进北塔。', 1)
    const makeItems = (count: number) => Array.from({ length: count }, (_, index) => ({
      characterId: index % 2 === 0 ? 'char-lin' : 'char-zhou',
      characterName: index % 2 === 0 ? '林岚' : '周研',
      code: 'FINALIZED_CHARACTER_FIELD_INVALID',
      field: 'characterId',
      reason: '角色身份别名冲突',
    }))

    const saved = upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-limit-1',
      draftId: 1,
      chapterNumber: 1,
      chapterTitle: '第1章',
      kind: 'partial',
      failureCode: 'FINALIZED_CHARACTER_FIELD_INVALID',
      summary: '已更新 1 位角色，另有 3000 项待补修',
      failedItems: makeItems(3_000),
      appliedCharacterNames: ['王五'],
    })
    expect(saved.failedItems).toHaveLength(3_000)
    expect(readFinalizedCharacterRepair(db, 'fin-limit-1')?.failedItems).toHaveLength(3_000)

    expect(() => upsertFinalizedCharacterRepair(db, {
      finalizationId: 'fin-limit-1',
      draftId: 1,
      chapterNumber: 1,
      chapterTitle: '第1章',
      kind: 'partial',
      failureCode: 'FINALIZED_CHARACTER_FIELD_INVALID',
      summary: '超过 3000 项应拒写',
      failedItems: makeItems(3_001),
    })).toThrow('FINALIZED_CHARACTER_UPDATES_INVALID')
  })
})
