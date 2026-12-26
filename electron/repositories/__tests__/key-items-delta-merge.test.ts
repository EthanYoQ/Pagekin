import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initializeLegacyBaselineSchema } from '../../migrations/baseline-schema'
import { CURRENT_DESKTOP_SCHEMA_VERSION, getDesktopMigrationRegistry } from '../../migrations/desktop-registry'
import { SqliteSchemaAdapter } from '../../migrations/sqlite-schema-adapter'
import { migrateSchema } from '../../migrations/runner'
import { getProjectDb } from '../../database'
import { FinalizationRepository } from '../finalization-repository'
import { SummaryRepository } from '../summary-repository'
import { CharacterRosterRepository, refreshCharacterIdentityProjection } from '../character-roster-repository'
import { commitAuthorCharacterRoster } from '../../services/character-roster-author'
import { parseFinalizedCharacterStateResponse } from '../../../src/shared/finalized-continuity'
import { readCharacterContinuityNodes } from '../character-continuity-repository'
import { registerAsReopenDraft } from '../../../test/helpers/reopened-draft'

vi.mock('../../database', () => ({ getProjectDb: vi.fn() }))
const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
type Db = import('better-sqlite3').Database
const open: Db[] = []
afterEach(() => { for (const db of open.splice(0)) db.close(); vi.restoreAllMocks() })

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const scope = { projectId: 'keyitems-delta', epoch: 'epoch-1' }

function setupBook() {
  const db = new Database(':memory:'); open.push(db)
  db.pragma('foreign_keys=ON')
  vi.mocked(getProjectDb).mockReturnValue(db)
  initializeLegacyBaselineSchema(db)
  db.exec("INSERT INTO characters(name) VALUES('林舟')")
  migrateSchema(new SqliteSchemaAdapter(db), getDesktopMigrationRegistry(), CURRENT_DESKTOP_SCHEMA_VERSION)
  db.exec("INSERT INTO project_core(id,project_name,writing_language) VALUES('main','测试','zh-CN')")
  db.transaction(() => refreshCharacterIdentityProjection(db))()
  const lin = db.prepare("SELECT character_id FROM characters WHERE name='林舟'").pluck().get() as string
  let op = 0

  const finalize = (draftId: number, chapter: number, content: string, version = 1) => {
    db.prepare('INSERT OR IGNORE INTO blueprints(chapter_number,title) VALUES(?,?)').run(chapter, `第${chapter}章`)
    db.prepare('INSERT INTO contents(id,body) VALUES(?,?)').run(draftId, content)
    db.prepare("INSERT INTO drafts_all(id,chapter_number,version,status,content_id,word_count) VALUES(?,?,?,'draft',?,0)").run(draftId, chapter, version, draftId)
    registerAsReopenDraft(db, draftId)
    FinalizationRepository.commit({
      finalizationId: `final-${draftId}`,
      draftId,
      chapterNumber: chapter,
      chapterTitle: `第${chapter}章`,
      content,
      contentHash: hash(content),
      contentRevision: 1,
      targetFileName: `${chapter}-${draftId}.txt`,
    })
    const ctx = SummaryRepository.readFinalizedCharacterContext(draftId, scope, db)
    SummaryRepository.saveFinalizedContinuity({
      draftId,
      chapterNumber: chapter,
      chapterNotes: `第${chapter}章要点`,
      facts: [],
      source: ctx.source,
      projectionGeneration: ctx.projectionGeneration,
    }, db)
  }

  const saveAuthorKeyItems = (keyItems: string, effectiveChapter: number) => {
    const read = CharacterRosterRepository.read(db)
    const entries = structuredClone(read.entries)
    const entry = entries.find(item => item.characterId === lin)!
    entry.currentState = {
      location: '', powerLevel: '', physicalState: '', mentalState: '', recentEvents: '',
      ...entry.currentState,
      keyItems,
      updatedAtChapter: effectiveChapter,
    }
    commitAuthorCharacterRoster(db, {
      operationId: `author-op-${++op}`,
      schemaVersion: 1,
      intent: 'manual_edit',
      expectedRevision: read.revision,
      expectedIdentityRevision: read.identityRevision!,
      entries,
      stateEffectiveChapter: effectiveChapter,
    }, scope, () => {})
  }

  return { db, lin, finalize, saveAuthorKeyItems }
}

describe('keyItems 确定性增量合并与幂等重算', () => {
  it('按章前清单确定性合并 acquire/consume/update/remove，保留未提及物品，同章单步重刷绝不双扣且不覆写高章作者锚点', () => {
    const { db, lin, finalize, saveAuthorKeyItems } = setupBook()
    saveAuthorKeyItems('青霜剑、碎玉佩、银两（50两）', 1)

    const ch2 = '林舟在茶馆付了二十两银子买下一枚铜钥匙。'
    finalize(2, 2, ch2)
    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    const res2 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '在茶馆买下铜钥匙' },
        keyItemsDelta: [
          { op: 'update', item: '银两', detail: '30两' },
          { op: 'acquire', item: '铜钥匙' },
        ],
        evidence: { text: ch2 },
      }],
    }), ctx2)
    SummaryRepository.commitFinalizedCharacterStates(ctx2, res2, db)

    const afterCh2 = db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin) as string
    expect(afterCh2).toContain('青霜剑')
    expect(afterCh2).toContain('碎玉佩')
    expect(afterCh2).toContain('银两（30两）')
    expect(afterCh2).toContain('铜钥匙')

    const ch3 = '林舟把碎玉佩交给了守塔人，换取渡船令牌。'
    finalize(3, 3, ch3)
    const ctx3 = SummaryRepository.readFinalizedCharacterContext(3, scope, db)
    const res3 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '换取渡船令牌' },
        keyItemsDelta: [
          { op: 'remove', item: '碎玉佩' },
          { op: 'acquire', item: '渡船令牌' },
        ],
        evidence: { text: ch3 },
      }],
    }), ctx3)
    SummaryRepository.commitFinalizedCharacterStates(ctx3, res3, db)

    const afterCh3 = db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin) as string
    expect(afterCh3).toContain('青霜剑')
    expect(afterCh3).not.toContain('碎玉佩')
    expect(afterCh3).toContain('银两（30两）')
    expect(afterCh3).toContain('铜钥匙')
    expect(afterCh3).toContain('渡船令牌')

    const refreshCtx2 = SummaryRepository.readActiveFinalizedCharacterContext(2, scope, db)
    const refreshRes2 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '在茶馆买下铜钥匙与地图' },
        keyItemsDelta: [
          { op: 'update', item: '银两', detail: '25两' },
          { op: 'acquire', item: '铜钥匙' },
          { op: 'acquire', item: '残缺海图' },
        ],
        evidence: { text: ch2 },
      }],
    }), refreshCtx2)
    SummaryRepository.commitRefreshedFinalizedCharacterStates(refreshCtx2, refreshRes2, db, undefined, 'refresh-1')

    const afterRefreshCh2 = db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin) as string
    expect(afterRefreshCh2).toContain('银两（25两）')
    expect(afterRefreshCh2).toContain('残缺海图')
    expect(afterRefreshCh2).toContain('渡船令牌')
    expect(afterRefreshCh2).not.toContain('碎玉佩')

    saveAuthorKeyItems('作者锁定的青霜剑、密信', 4)
    const refreshCtx2Again = SummaryRepository.readActiveFinalizedCharacterContext(2, scope, db)
    SummaryRepository.commitRefreshedFinalizedCharacterStates(refreshCtx2Again, refreshRes2, db, undefined, 'refresh-2')

    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('作者锁定的青霜剑、密信')
    const nodes = readCharacterContinuityNodes(db, [lin]).filter(node => node.aspect === 'keyItems')
    expect(nodes.some(node => node.effectiveChapter === 4 && node.provenance.kind === 'author' && node.value === '作者锁定的青霜剑、密信')).toBe(true)
  })
})
