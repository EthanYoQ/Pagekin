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
import {
  readCharacterContinuityNodes,
  readCharacterStateNodes,
  replayDerivedKeyItemsAfterChapterDetailed,
} from '../character-continuity-repository'
import { applyFinalizedProposalCharacterStates } from '../character-proposal-state-repository'
import { parseCharacterStateCandidateStore } from '../finalized-character-state-helpers'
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

  it('首章单步刷新从空基线重算，不把被替换的同章旧物品当作基线残留', () => {
    const { db, lin, finalize } = setupBook()
    const ch1 = '林舟在旧码头拾到青霜剑，又捡到一把铜钥匙。'
    finalize(1, 1, ch1)
    const ctx1 = SummaryRepository.readFinalizedCharacterContext(1, scope, db)
    const res1 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '拾到青霜剑' },
        keyItemsDelta: [{ op: 'acquire', item: '青霜剑' }],
        evidence: { text: ch1 },
      }],
    }), ctx1)
    SummaryRepository.commitFinalizedCharacterStates(ctx1, res1, db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('青霜剑')

    const refreshCtx1 = SummaryRepository.readActiveFinalizedCharacterContext(1, scope, db)
    const refreshRes1 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '拾到铜钥匙' },
        keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
        evidence: { text: ch1 },
      }],
    }), refreshCtx1)
    SummaryRepository.commitRefreshedFinalizedCharacterStates(refreshCtx1, refreshRes1, db, undefined, 'refresh-ch1')
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('铜钥匙')
  })

  it('乱序迟到的低章定稿提交仍记录低章增量并重放高章派生库存', () => {
    const { db, lin, finalize } = setupBook()
    const ch1 = '林舟在船舱捡起青霜剑。'
    const ch2 = '林舟在渡口拿到铜钥匙。'
    finalize(1, 1, ch1)
    finalize(2, 2, ch2)

    const ctx1 = SummaryRepository.readFinalizedCharacterContext(1, scope, db)
    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)

    const res2 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '拿到铜钥匙' },
        keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
        evidence: { text: ch2 },
      }],
    }), ctx2)
    SummaryRepository.commitFinalizedCharacterStates(ctx2, res2, db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('铜钥匙')

    const res1 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '捡起青霜剑' },
        keyItemsDelta: [{ op: 'acquire', item: '青霜剑' }],
        evidence: { text: ch1 },
      }],
    }), ctx1)
    SummaryRepository.commitFinalizedCharacterStates(ctx1, res1, db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('青霜剑、铜钥匙')
  })

  it('高章存在作者锚点时刷新低章，会更新低章历史节点并重放锚点前的派生章，同时保留高章作者锚点', () => {
    const { db, lin, finalize, saveAuthorKeyItems } = setupBook()
    const ch2 = '林舟换上短匕。'
    const ch3 = '林舟领到铁盾。'
    finalize(2, 2, ch2)
    finalize(3, 3, ch3)

    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx2, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '得到青霜剑' },
        keyItemsDelta: [{ op: 'acquire', item: '青霜剑' }],
        evidence: { text: ch2 },
      }],
    }), ctx2), db)

    const ctx3 = SummaryRepository.readFinalizedCharacterContext(3, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx3, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '领到铁盾' },
        keyItemsDelta: [{ op: 'acquire', item: '铁盾' }],
        evidence: { text: ch3 },
      }],
    }), ctx3), db)

    saveAuthorKeyItems('王冠', 5)

    const refreshCtx2 = SummaryRepository.readActiveFinalizedCharacterContext(2, scope, db)
    SummaryRepository.commitRefreshedFinalizedCharacterStates(refreshCtx2, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '换上短匕' },
        keyItemsDelta: [{ op: 'acquire', item: '短匕' }],
        evidence: { text: ch2 },
      }],
    }), refreshCtx2), db, undefined, 'refresh-below-anchor')

    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('王冠')
    const keyItemNodes = readCharacterContinuityNodes(db, [lin]).filter(node => node.aspect === 'keyItems')
    const ch2Latest = keyItemNodes.filter(node => node.effectiveChapter === 2).sort((a, b) => a.seq - b.seq).at(-1)
    const ch3Latest = keyItemNodes.filter(node => node.effectiveChapter === 3).sort((a, b) => a.seq - b.seq).at(-1)
    expect(ch2Latest?.value).toBe('短匕')
    expect(ch3Latest?.value).toBe('短匕、铁盾')
  })

  it('显式 consume 或 remove 可清空更早章作者持有的唯一物品（普通定稿与单步刷新一致）', () => {
    const { db, lin, finalize, saveAuthorKeyItems } = setupBook()
    saveAuthorKeyItems('回春丹', 1)

    const ch2 = '林舟服下最后一颗回春丹。'
    finalize(2, 2, ch2)
    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    const consumeRes = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '服下回春丹' },
        keyItemsDelta: [{ op: 'consume', item: '回春丹' }],
        evidence: { text: ch2 },
      }],
    }), ctx2)
    SummaryRepository.commitFinalizedCharacterStates(ctx2, consumeRes, db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('')

    const refreshCtx2 = SummaryRepository.readActiveFinalizedCharacterContext(2, scope, db)
    SummaryRepository.commitRefreshedFinalizedCharacterStates(refreshCtx2, consumeRes, db, undefined, 'refresh-empty')
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('')
  })

  it('待确认角色提案携带 keyItemsDelta 时，新建或归入已有角色都会应用增量', () => {
    const { db, lin, finalize, saveAuthorKeyItems } = setupBook()
    saveAuthorKeyItems('青霜剑', 1)
    const ch2 = '守塔人取出青铜账簿，并把铜钥匙交给了旧友。'
    finalize(2, 2, ch2)
    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    const parsed = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        {
          name: '守塔人',
          currentState: { recentEvents: '取出青铜账簿' },
          keyItemsDelta: [{ op: 'acquire', item: '青铜账簿' }],
          evidence: { text: ch2 },
        },
        {
          name: '旧友',
          currentState: { recentEvents: '接过铜钥匙' },
          keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
          evidence: { text: ch2 },
        },
      ],
    }), ctx2)
    expect(parsed.unresolved).toHaveLength(2)

    const read = CharacterRosterRepository.read(db)
    const newId = 'draft:11111111-1111-4111-8111-111111111111'
    const createdReceipt = commitAuthorCharacterRoster(db, {
      operationId: 'create-keeper',
      schemaVersion: 1,
      intent: 'manual_edit',
      expectedRevision: read.revision,
      expectedIdentityRevision: read.identityRevision!,
      entries: [
        ...read.entries,
        {
          characterId: newId,
          name: '守塔人',
          role: 'supporting',
          gender: '',
          age: '',
          appearance: '',
          personality: '',
          background: '',
          abilities: '',
          motivation: '',
          relationships: [],
          arc: '',
          notes: '',
        },
      ],
    }, scope, () => {})
    const keeperId = createdReceipt.created![0]!.characterId

    const items = parsed.unresolved.map(entry => ({
      selectionKey: entry.selectionKey,
      sourceId: ctx2.source.finalizationId,
      fields: { name: entry.displayName },
      relationships: [],
      resolution: { status: 'unresolved' as const, candidateIds: entry.candidateIds },
      rawValue: {
        ...((entry.rawValue as Record<string, unknown>) ?? {}),
        evidence: entry.evidence,
      },
    }))

    db.transaction(() => {
      applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: 'approve-delta-proposals',
        context: ctx2,
        items,
        selections: [
          { selectionKey: 'update:0', action: 'create' },
          { selectionKey: 'update:1', action: 'map', characterId: lin },
        ],
        created: [{ selectionKey: 'update:0', characterId: keeperId }],
      })
    })()

    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(keeperId)).toBe('青铜账簿')
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('青霜剑、铜钥匙')
  })

  it('同章多条未解析提案同批或分次归入同一角色时，累加保留全部 keyItemsDelta 且后续重放不丢失', () => {
    const { db, lin, finalize } = setupBook()
    const ch2 = '黑衣人拾起青霜剑，随后又从暗格取出铜钥匙。'
    finalize(2, 2, ch2)
    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    const parsed = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        {
          name: '黑衣人',
          currentState: { recentEvents: '拾起青霜剑' },
          keyItemsDelta: [{ op: 'acquire', item: '青霜剑' }],
          evidence: { text: ch2 },
        },
        {
          name: '暗格访客',
          currentState: { recentEvents: '取出铜钥匙' },
          keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
          evidence: { text: ch2 },
        },
      ],
    }), ctx2)
    expect(parsed.unresolved).toHaveLength(2)

    const items = parsed.unresolved.map(entry => ({
      selectionKey: entry.selectionKey,
      sourceId: ctx2.source.finalizationId,
      fields: { name: entry.displayName },
      relationships: [],
      resolution: { status: 'unresolved' as const, candidateIds: entry.candidateIds },
      rawValue: {
        ...((entry.rawValue as Record<string, unknown>) ?? {}),
        evidence: entry.evidence,
      },
    }))

    db.transaction(() => {
      applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: 'approve-same-batch-two-deltas',
        context: ctx2,
        items,
        selections: [
          { selectionKey: 'update:0', action: 'map', characterId: lin },
          { selectionKey: 'update:1', action: 'map', characterId: lin },
        ],
        created: [],
      })
    })()

    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('青霜剑、铜钥匙')

    const ch3 = '渡口客先收下铁盾，随后再添一块火折子。'
    finalize(3, 3, ch3)
    const ctx3 = SummaryRepository.readFinalizedCharacterContext(3, scope, db)
    const parsed3 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        {
          name: '渡口客甲',
          currentState: { recentEvents: '收下铁盾' },
          keyItemsDelta: [{ op: 'acquire', item: '铁盾' }],
          evidence: { text: ch3 },
        },
        {
          name: '渡口客乙',
          currentState: { recentEvents: '添置火折子' },
          keyItemsDelta: [{ op: 'acquire', item: '火折子' }],
          evidence: { text: ch3 },
        },
      ],
    }), ctx3)
    const items3 = parsed3.unresolved.map(entry => ({
      selectionKey: entry.selectionKey,
      sourceId: ctx3.source.finalizationId,
      fields: { name: entry.displayName },
      relationships: [],
      resolution: { status: 'unresolved' as const, candidateIds: entry.candidateIds },
      rawValue: {
        ...((entry.rawValue as Record<string, unknown>) ?? {}),
        evidence: entry.evidence,
      },
    }))

    db.transaction(() => {
      applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: 'approve-seq-first',
        context: ctx3,
        items: items3,
        selections: [
          { selectionKey: 'update:0', action: 'map', characterId: lin },
          { selectionKey: 'update:1', action: 'keep-unresolved' },
        ],
        created: [],
      })
    })()
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('青霜剑、铜钥匙、铁盾')

    db.transaction(() => {
      applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: 'approve-seq-second',
        context: ctx3,
        items: items3,
        selections: [
          { selectionKey: 'update:1', action: 'map', characterId: lin },
        ],
        created: [],
      })
    })()
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('青霜剑、铜钥匙、铁盾、火折子')

    const ch1 = '林舟在开篇带上了旧罗盘。'
    finalize(1, 1, ch1)
    const ctx1 = SummaryRepository.readFinalizedCharacterContext(1, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx1, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '带上旧罗盘' },
        keyItemsDelta: [{ op: 'acquire', item: '旧罗盘' }],
        evidence: { text: ch1 },
      }],
    }), ctx1), db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('旧罗盘、青霜剑、铜钥匙、铁盾、火折子')
  })

  it('迟到低章 later-source-owns + keyItemsDelta 连续重试 3 次保持幂等，不插重复事件且不抛 UNIQUE constraint failed', () => {
    const replayChanged = setupBook()
    const ch1 = '林舟在船舱捡起青霜剑。'
    const ch2 = '林舟在渡口拿到铜钥匙。'
    replayChanged.finalize(1, 1, ch1)
    replayChanged.finalize(2, 2, ch2)
    const ctx1Changed = SummaryRepository.readFinalizedCharacterContext(1, scope, replayChanged.db)
    const ctx2Changed = SummaryRepository.readFinalizedCharacterContext(2, scope, replayChanged.db)
    SummaryRepository.commitFinalizedCharacterStates(ctx2Changed, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: replayChanged.lin,
        currentState: { recentEvents: '拿到铜钥匙' },
        keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
        evidence: { text: ch2 },
      }],
    }), ctx2Changed), replayChanged.db)

    const res1Changed = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: replayChanged.lin,
        currentState: { recentEvents: '捡起青霜剑' },
        keyItemsDelta: [{ op: 'acquire', item: '青霜剑' }],
        evidence: { text: ch1 },
      }],
    }), ctx1Changed)
    const r1 = SummaryRepository.commitFinalizedCharacterStates(ctx1Changed, res1Changed, replayChanged.db)
    const countAfterFirst = readCharacterContinuityNodes(replayChanged.db, [replayChanged.lin]).filter(node => node.aspect === 'keyItems').length
    const r2 = SummaryRepository.commitFinalizedCharacterStates(ctx1Changed, res1Changed, replayChanged.db)
    const r3 = SummaryRepository.commitFinalizedCharacterStates(ctx1Changed, res1Changed, replayChanged.db)
    const countAfterThird = readCharacterContinuityNodes(replayChanged.db, [replayChanged.lin]).filter(node => node.aspect === 'keyItems').length

    expect(r1.applied).toBe(1)
    expect(r2.applied).toBe(0)
    expect(r3.applied).toBe(0)
    expect(countAfterThird).toBe(countAfterFirst)
    expect(replayChanged.db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(replayChanged.lin)).toBe('青霜剑、铜钥匙')

    const replayUnchanged = setupBook()
    replayUnchanged.finalize(1, 1, ch1)
    replayUnchanged.finalize(2, 2, ch2)
    const ctx1Unchanged = SummaryRepository.readFinalizedCharacterContext(1, scope, replayUnchanged.db)
    const ctx2Unchanged = SummaryRepository.readFinalizedCharacterContext(2, scope, replayUnchanged.db)
    SummaryRepository.commitFinalizedCharacterStates(ctx2Unchanged, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: replayUnchanged.lin,
        currentState: { keyItems: '青霜剑、铜钥匙', recentEvents: '整理行囊' },
        evidence: { text: ch2 },
      }],
    }), ctx2Unchanged), replayUnchanged.db)

    const res1Unchanged = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: replayUnchanged.lin,
        currentState: { recentEvents: '捡起青霜剑' },
        keyItemsDelta: [{ op: 'acquire', item: '青霜剑' }],
        evidence: { text: ch1 },
      }],
    }), ctx1Unchanged)
    const u1 = SummaryRepository.commitFinalizedCharacterStates(ctx1Unchanged, res1Unchanged, replayUnchanged.db)
    const unchangedCountAfterFirst = readCharacterContinuityNodes(replayUnchanged.db, [replayUnchanged.lin]).filter(node => node.aspect === 'keyItems').length
    const u2 = SummaryRepository.commitFinalizedCharacterStates(ctx1Unchanged, res1Unchanged, replayUnchanged.db)
    const u3 = SummaryRepository.commitFinalizedCharacterStates(ctx1Unchanged, res1Unchanged, replayUnchanged.db)
    const unchangedCountAfterThird = readCharacterContinuityNodes(replayUnchanged.db, [replayUnchanged.lin]).filter(node => node.aspect === 'keyItems').length

    expect(u1.applied).toBe(1)
    expect(u2.applied).toBe(0)
    expect(u3.applied).toBe(0)
    expect(unchangedCountAfterThird).toBe(unchangedCountAfterFirst)
  })

  it('作者修改次级别名大小写及将主名改为已有别名大小写变体都能成功保存且无残留冲突行', () => {
    const { db, lin } = setupBook()
    let read = CharacterRosterRepository.read(db)
    let entries = structuredClone(read.entries)
    entries.find(item => item.characterId === lin)!.name = 'Alex'
    entries.find(item => item.characterId === lin)!.aliases = ['Old']
    let saved = commitAuthorCharacterRoster(db, {
      operationId: 'alias-case-seed',
      schemaVersion: 1,
      intent: 'manual_edit',
      expectedRevision: read.revision,
      expectedIdentityRevision: read.identityRevision!,
      entries,
    }, scope, () => {})
    expect(saved.snapshot.entries.find(item => item.characterId === lin)?.aliases).toEqual(['Old'])

    read = saved.snapshot
    entries = structuredClone(read.entries)
    entries.find(item => item.characterId === lin)!.aliases = ['OLD']
    saved = commitAuthorCharacterRoster(db, {
      operationId: 'alias-case-replace',
      schemaVersion: 1,
      intent: 'manual_edit',
      expectedRevision: read.revision,
      expectedIdentityRevision: read.identityRevision!,
      entries,
    }, scope, () => {})
    expect(saved.snapshot.entries.find(item => item.characterId === lin)?.aliases).toEqual(['OLD'])

    read = saved.snapshot
    entries = structuredClone(read.entries)
    entries.find(item => item.characterId === lin)!.name = 'old'
    entries.find(item => item.characterId === lin)!.aliases = undefined
    saved = commitAuthorCharacterRoster(db, {
      operationId: 'primary-matches-alias-case',
      schemaVersion: 1,
      intent: 'manual_edit',
      expectedRevision: read.revision,
      expectedIdentityRevision: read.identityRevision!,
      entries,
    }, scope, () => {})
    expect(saved.snapshot.entries.find(item => item.characterId === lin)?.name).toBe('old')
    expect(saved.snapshot.entries.find(item => item.characterId === lin)?.aliases).toBeUndefined()
    const activeAliasRows = db.prepare('SELECT name FROM character_aliases WHERE character_id=? AND valid_through IS NULL').pluck().all(lin) as string[]
    expect(activeAliasRows).toEqual(['old'])
  })

  it('同章显式整串快照叠加提案 delta 后保留快照重放边界，迟到早章重放不抹掉原物品', () => {
    const { db, lin, finalize } = setupBook()
    const ch2 = '林舟整理行囊中的古籍，神秘人递来一把铜钥匙。'
    finalize(2, 2, ch2)
    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx2, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { keyItems: '古籍', recentEvents: '整理古籍' },
        evidence: { text: ch2 },
      }],
    }), ctx2), db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('古籍')

    const parsedProp = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        name: '神秘人',
        currentState: { recentEvents: '递来铜钥匙' },
        keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
        evidence: { text: ch2 },
      }],
    }), ctx2)
    const propItems = parsedProp.unresolved.map(entry => ({
      selectionKey: entry.selectionKey,
      sourceId: ctx2.source.finalizationId,
      fields: { name: entry.displayName },
      relationships: [],
      resolution: { status: 'unresolved' as const, candidateIds: entry.candidateIds },
      rawValue: { ...((entry.rawValue as Record<string, unknown>) ?? {}), evidence: entry.evidence },
    }))
    db.transaction(() => {
      applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: 'approve-snapshot-plus-delta',
        context: ctx2,
        items: propItems,
        selections: [{ selectionKey: 'update:0', action: 'map', characterId: lin }],
        created: [],
      })
    })()
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('古籍、铜钥匙')

    const ch1 = '林舟在船舱里拾到一枚旧罗盘。'
    finalize(1, 1, ch1)
    const ctx1 = SummaryRepository.readFinalizedCharacterContext(1, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx1, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '拾到旧罗盘' },
        keyItemsDelta: [{ op: 'acquire', item: '旧罗盘' }],
        evidence: { text: ch1 },
      }],
    }), ctx1), db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('古籍、铜钥匙')
  })

  it('同章二次提案追加 remove delta 且当章文本暂未变化时仍落盘 delta，迟到早章重放正确移除物品', () => {
    const { db, lin, finalize } = setupBook()
    const ch2 = '旅人甲拾起铜钥匙，旅人乙丢弃青霜剑。'
    finalize(2, 2, ch2)
    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    const parsed2 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        {
          name: '旅人甲',
          currentState: { recentEvents: '拾起铜钥匙' },
          keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
          evidence: { text: ch2 },
        },
        {
          name: '旅人乙',
          currentState: { recentEvents: '丢弃青霜剑' },
          keyItemsDelta: [{ op: 'remove', item: '青霜剑' }],
          evidence: { text: ch2 },
        },
      ],
    }), ctx2)
    const items2 = parsed2.unresolved.map(entry => ({
      selectionKey: entry.selectionKey,
      sourceId: ctx2.source.finalizationId,
      fields: { name: entry.displayName },
      relationships: [],
      resolution: { status: 'unresolved' as const, candidateIds: entry.candidateIds },
      rawValue: { ...((entry.rawValue as Record<string, unknown>) ?? {}), evidence: entry.evidence },
    }))

    db.transaction(() => {
      applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: 'approve-ch2-acquire',
        context: ctx2,
        items: items2,
        selections: [
          { selectionKey: 'update:0', action: 'map', characterId: lin },
          { selectionKey: 'update:1', action: 'keep-unresolved' },
        ],
        created: [],
      })
    })()
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('铜钥匙')

    const secondReceipt = db.transaction(() => applyFinalizedProposalCharacterStates(db, {
      projectId: scope.projectId,
      operationId: 'approve-ch2-remove-unchanged-text',
      context: ctx2,
      items: items2,
      selections: [{ selectionKey: 'update:1', action: 'map', characterId: lin }],
      created: [],
    }))()
    expect(secondReceipt.applied).toBeGreaterThanOrEqual(1)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('铜钥匙')

    const ch1 = '林舟在起程前背上青霜剑。'
    finalize(1, 1, ch1)
    const ctx1 = SummaryRepository.readFinalizedCharacterContext(1, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx1, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '背上青霜剑' },
        keyItemsDelta: [{ op: 'acquire', item: '青霜剑' }],
        evidence: { text: ch1 },
      }],
    }), ctx1), db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('铜钥匙')
  })

  it('高章持有当前状态时对历史早章连续批准 acquire A -> acquire B -> remove B，最新节点收敛回 A 并正确重放', () => {
    const { db, lin, finalize } = setupBook()
    const ch1 = '无名客甲拿到A，无名客乙拿到B，无名客丙丢掉B。'
    const ch3 = '林舟在第三章领到C。'
    finalize(1, 1, ch1)
    finalize(3, 3, ch3)

    const ctx3 = SummaryRepository.readFinalizedCharacterContext(3, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx3, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '领到C' },
        keyItemsDelta: [{ op: 'acquire', item: 'C' }],
        evidence: { text: ch3 },
      }],
    }), ctx3), db)

    const ctx1 = SummaryRepository.readFinalizedCharacterContext(1, scope, db)
    const parsed1 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        {
          name: '无名客甲',
          currentState: { recentEvents: '拿到A' },
          keyItemsDelta: [{ op: 'acquire', item: 'A' }],
          evidence: { text: ch1 },
        },
        {
          name: '无名客乙',
          currentState: { recentEvents: '拿到B' },
          keyItemsDelta: [{ op: 'acquire', item: 'B' }],
          evidence: { text: ch1 },
        },
        {
          name: '无名客丙',
          currentState: { recentEvents: '丢掉B' },
          keyItemsDelta: [{ op: 'remove', item: 'B' }],
          evidence: { text: ch1 },
        },
      ],
    }), ctx1)
    const items1 = parsed1.unresolved.map(entry => ({
      selectionKey: entry.selectionKey,
      sourceId: ctx1.source.finalizationId,
      fields: { name: entry.displayName },
      relationships: [],
      resolution: { status: 'unresolved' as const, candidateIds: entry.candidateIds },
      rawValue: { ...((entry.rawValue as Record<string, unknown>) ?? {}), evidence: entry.evidence },
    }))

    for (const [idx, opId] of ['hist-acquire-a', 'hist-acquire-b', 'hist-remove-b'].entries()) {
      db.transaction(() => {
        applyFinalizedProposalCharacterStates(db, {
          projectId: scope.projectId,
          operationId: opId,
          context: ctx1,
          items: items1,
          selections: [{ selectionKey: `update:${idx}`, action: 'map', characterId: lin }],
          created: [],
        })
      })()
    }

    const ch1Latest = readCharacterContinuityNodes(db, [lin])
      .filter(node => node.aspect === 'keyItems' && node.effectiveChapter === 1)
      .sort((a, b) => a.seq - b.seq)
      .at(-1)
    expect(ch1Latest?.value).toBe('A')
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('A, C')
  })

  it('单条提案同时携带 currentState.keyItems 与 keyItemsDelta 时保留 delta 语义并在早章迟到定稿后正确重放', () => {
    const { db, lin, finalize } = setupBook()
    const ch2 = '黑衣人在渡口收下铜钥匙。'
    finalize(2, 2, ch2)
    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    const parsed2 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        name: '黑衣人',
        currentState: { keyItems: '铜钥匙', recentEvents: '收下铜钥匙' },
        keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
        evidence: { text: ch2 },
      }],
    }), ctx2)
    const items2 = parsed2.unresolved.map(entry => ({
      selectionKey: entry.selectionKey,
      sourceId: ctx2.source.finalizationId,
      fields: { name: entry.displayName },
      relationships: [],
      resolution: { status: 'unresolved' as const, candidateIds: entry.candidateIds },
      rawValue: { ...((entry.rawValue as Record<string, unknown>) ?? {}), evidence: entry.evidence },
    }))

    db.transaction(() => {
      applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: 'approve-dual-field-proposal',
        context: ctx2,
        items: items2,
        selections: [{ selectionKey: 'update:0', action: 'map', characterId: lin }],
        created: [],
      })
    })()
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('铜钥匙')

    const ch1 = '林舟在船舱里拾到旧罗盘。'
    finalize(1, 1, ch1)
    const ctx1 = SummaryRepository.readFinalizedCharacterContext(1, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx1, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '拾到旧罗盘' },
        keyItemsDelta: [{ op: 'acquire', item: '旧罗盘' }],
        evidence: { text: ch1 },
      }],
    }), ctx1), db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('旧罗盘、铜钥匙')
  })

  it('同批 [delta, explicit] 与 [explicit, delta] 归入同一角色结果一致且均维持快照重放边界', () => {
    const runOrder = (deltaFirst: boolean) => {
      const { db, lin, finalize } = setupBook()
      const ch2 = '神秘人整理古籍并接过铜钥匙。'
      finalize(2, 2, ch2)
      const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
      const deltaUpdate = {
        name: '神秘人甲',
        currentState: { recentEvents: '接过铜钥匙' },
        keyItemsDelta: [{ op: 'acquire' as const, item: '铜钥匙' }],
        evidence: { text: ch2 },
      }
      const explicitUpdate = {
        name: '神秘人乙',
        currentState: { keyItems: '古籍', recentEvents: '整理古籍' },
        evidence: { text: ch2 },
      }
      const parsed2 = parseFinalizedCharacterStateResponse(JSON.stringify({
        updates: deltaFirst ? [deltaUpdate, explicitUpdate] : [explicitUpdate, deltaUpdate],
      }), ctx2)
      const items2 = parsed2.unresolved.map(entry => ({
        selectionKey: entry.selectionKey,
        sourceId: ctx2.source.finalizationId,
        fields: { name: entry.displayName },
        relationships: [],
        resolution: { status: 'unresolved' as const, candidateIds: entry.candidateIds },
        rawValue: { ...((entry.rawValue as Record<string, unknown>) ?? {}), evidence: entry.evidence },
      }))

      db.transaction(() => {
        applyFinalizedProposalCharacterStates(db, {
          projectId: scope.projectId,
          operationId: deltaFirst ? 'approve-delta-first' : 'approve-explicit-first',
          context: ctx2,
          items: items2,
          selections: [
            { selectionKey: 'update:0', action: 'map', characterId: lin },
            { selectionKey: 'update:1', action: 'map', characterId: lin },
          ],
          created: [],
        })
      })()
      const afterCh2 = db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin) as string

      const ch1 = '林舟在开篇带着旧罗盘。'
      finalize(1, 1, ch1)
      const ctx1 = SummaryRepository.readFinalizedCharacterContext(1, scope, db)
      SummaryRepository.commitFinalizedCharacterStates(ctx1, parseFinalizedCharacterStateResponse(JSON.stringify({
        updates: [{
          characterId: lin,
          currentState: { recentEvents: '带着旧罗盘' },
          keyItemsDelta: [{ op: 'acquire', item: '旧罗盘' }],
          evidence: { text: ch1 },
        }],
      }), ctx1), db)
      const afterLateCh1 = db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin) as string
      return { afterCh2, afterLateCh1 }
    }

    const deltaFirstResult = runOrder(true)
    const explicitFirstResult = runOrder(false)
    expect(deltaFirstResult.afterCh2).toBe('古籍、铜钥匙')
    expect(explicitFirstResult.afterCh2).toBe('古籍、铜钥匙')
    expect(deltaFirstResult.afterLateCh1).toBe('古籍、铜钥匙')
    expect(explicitFirstResult.afterLateCh1).toBe('古籍、铜钥匙')
  })

  it('同批 [explicit Sword, consume Sword] 既能清空早章作者库存，也能在更高章已持有当前状态时成功回填历史空节点', () => {
    const runConsumeBatch = (withLaterOwner: boolean) => {
      const { db, lin, finalize, saveAuthorKeyItems } = setupBook()
      saveAuthorKeyItems('Sword', 1)
      const ch2 = 'Traveler drew Sword and shattered Sword.'
      finalize(2, 2, ch2)

      if (withLaterOwner) {
        const ch3 = 'Lin received Shield.'
        finalize(3, 3, ch3)
        const ctx3 = SummaryRepository.readFinalizedCharacterContext(3, scope, db)
        SummaryRepository.commitFinalizedCharacterStates(ctx3, parseFinalizedCharacterStateResponse(JSON.stringify({
          updates: [{
            characterId: lin,
            currentState: { recentEvents: 'received Shield' },
            keyItemsDelta: [{ op: 'acquire', item: 'Shield' }],
            evidence: { text: ch3 },
          }],
        }), ctx3), db)
      }

      const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
      const parsed2 = parseFinalizedCharacterStateResponse(JSON.stringify({
        updates: [
          {
            name: 'Traveler A',
            currentState: { keyItems: 'Sword', recentEvents: 'drew Sword' },
            evidence: { text: ch2 },
          },
          {
            name: 'Traveler B',
            currentState: { recentEvents: 'shattered Sword' },
            keyItemsDelta: [{ op: 'consume', item: 'Sword' }],
            evidence: { text: ch2 },
          },
        ],
      }), ctx2)
      const items2 = parsed2.unresolved.map(entry => ({
        selectionKey: entry.selectionKey,
        sourceId: ctx2.source.finalizationId,
        fields: { name: entry.displayName },
        relationships: [],
        resolution: { status: 'unresolved' as const, candidateIds: entry.candidateIds },
        rawValue: { ...((entry.rawValue as Record<string, unknown>) ?? {}), evidence: entry.evidence },
      }))

      const receipt = db.transaction(() => applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: withLaterOwner ? 'approve-backfill-empty' : 'approve-clear-author',
        context: ctx2,
        items: items2,
        selections: [
          { selectionKey: 'update:0', action: 'map', characterId: lin },
          { selectionKey: 'update:1', action: 'map', characterId: lin },
        ],
        created: [],
      }))()

      const currentKeyItems = db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin) as string
      const ch2Latest = readCharacterContinuityNodes(db, [lin])
        .filter(node => node.aspect === 'keyItems' && node.effectiveChapter === 2)
        .sort((a, b) => a.seq - b.seq)
        .at(-1)
      return { receipt, currentKeyItems, ch2Latest }
    }

    const directClear = runConsumeBatch(false)
    expect(directClear.receipt.applied).toBeGreaterThanOrEqual(1)
    expect(directClear.currentKeyItems).toBe('')
    expect(directClear.ch2Latest?.value).toBe('')

    const historicalBackfill = runConsumeBatch(true)
    expect(historicalBackfill.receipt.applied).toBeGreaterThanOrEqual(1)
    expect(historicalBackfill.ch2Latest?.value).toBe('')
    expect(historicalBackfill.currentKeyItems).toBe('Shield')
  })

  it('同批三条提案含多份快照与 consume delta 时，无论排列顺序如何均一致收敛清空早章作者库存', () => {
    const runThreeProposalOrder = (order: readonly ('consume' | 'snapshot')[]) => {
      const { db, lin, finalize, saveAuthorKeyItems } = setupBook()
      saveAuthorKeyItems('Sword', 1)
      const ch2 = 'Traveler drew Sword, checked Sword, and shattered Sword.'
      finalize(2, 2, ch2)
      const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
      const updates = order.map((kind, idx) => (
        kind === 'consume'
          ? {
              name: `Traveler ${idx}`,
              currentState: { recentEvents: 'shattered Sword' },
              keyItemsDelta: [{ op: 'consume' as const, item: 'Sword' }],
              evidence: { text: ch2 },
            }
          : {
              name: `Traveler ${idx}`,
              currentState: { keyItems: 'Sword', recentEvents: 'checked Sword' },
              evidence: { text: ch2 },
            }
      ))
      const parsed2 = parseFinalizedCharacterStateResponse(JSON.stringify({ updates }), ctx2)
      const items2 = parsed2.unresolved.map(entry => ({
        selectionKey: entry.selectionKey,
        sourceId: ctx2.source.finalizationId,
        fields: { name: entry.displayName },
        relationships: [],
        resolution: { status: 'unresolved' as const, candidateIds: entry.candidateIds },
        rawValue: { ...((entry.rawValue as Record<string, unknown>) ?? {}), evidence: entry.evidence },
      }))

      const receipt = db.transaction(() => applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: `approve-three-${order.join('-')}`,
        context: ctx2,
        items: items2,
        selections: items2.map(item => ({ selectionKey: item.selectionKey, action: 'map' as const, characterId: lin })),
        created: [],
      }))()

      const currentKeyItems = db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin) as string
      const ch2Latest = readCharacterStateNodes(db, [lin])
        .filter(node => node.aspect === 'keyItems' && node.effectiveChapter === 2)
        .sort((a, b) => a.seq - b.seq)
        .at(-1)
      return { receipt, currentKeyItems, ch2Latest }
    }

    for (const order of [
      ['consume', 'snapshot', 'snapshot'],
      ['snapshot', 'consume', 'snapshot'],
      ['snapshot', 'snapshot', 'consume'],
    ] as const) {
      const result = runThreeProposalOrder(order)
      expect(result.receipt.applied).toBeGreaterThanOrEqual(1)
      expect(result.currentKeyItems).toBe('')
      expect(result.ch2Latest?.value).toBe('')
      expect(result.ch2Latest?.keyItemsDelta).toBeUndefined()
    }
  })

  it('同章先批准 delta 提案再分次批准显式快照提案，保留先前的 delta 合并结果并维持快照重放边界', () => {
    const { db, lin, finalize } = setupBook()
    const ch2 = 'Traveler picked up Sword and cataloged Key.'
    finalize(2, 2, ch2)
    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    const parsed2 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        {
          name: 'Traveler A',
          currentState: { recentEvents: 'picked up Sword' },
          keyItemsDelta: [{ op: 'acquire', item: 'Sword' }],
          evidence: { text: ch2 },
        },
        {
          name: 'Traveler B',
          currentState: { keyItems: 'Key', recentEvents: 'cataloged Key' },
          evidence: { text: ch2 },
        },
      ],
    }), ctx2)
    const items2 = parsed2.unresolved.map(entry => ({
      selectionKey: entry.selectionKey,
      sourceId: ctx2.source.finalizationId,
      fields: { name: entry.displayName },
      relationships: [],
      resolution: { status: 'unresolved' as const, candidateIds: entry.candidateIds },
      rawValue: { ...((entry.rawValue as Record<string, unknown>) ?? {}), evidence: entry.evidence },
    }))

    db.transaction(() => {
      applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: 'approve-seq-delta-first',
        context: ctx2,
        items: items2,
        selections: [
          { selectionKey: 'update:0', action: 'map', characterId: lin },
          { selectionKey: 'update:1', action: 'keep-unresolved' },
        ],
        created: [],
      })
    })()
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('Sword')

    db.transaction(() => {
      applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: 'approve-seq-explicit-second',
        context: ctx2,
        items: items2,
        selections: [{ selectionKey: 'update:1', action: 'map', characterId: lin }],
        created: [],
      })
    })()
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('Key, Sword')

    const ch2Latest = readCharacterStateNodes(db, [lin])
      .filter(node => node.aspect === 'keyItems' && node.effectiveChapter === 2)
      .sort((a, b) => a.seq - b.seq)
      .at(-1)
    expect(ch2Latest?.value).toBe('Key, Sword')
    expect(ch2Latest?.keyItemsDelta).toBeUndefined()

    const ch1 = 'Lin carried Compass.'
    finalize(1, 1, ch1)
    const ctx1 = SummaryRepository.readFinalizedCharacterContext(1, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx1, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: 'carried Compass' },
        keyItemsDelta: [{ op: 'acquire', item: 'Compass' }],
        evidence: { text: ch1 },
      }],
    }), ctx1), db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('Key, Sword')
  })

  it('存在多章派生 keyItemsDelta（含旧基线衍生节点）时，作者以更早 stateEffectiveChapter 保存 keyItems 成功落库且不破坏中间章时间线', () => {
    const { db, lin, finalize, saveAuthorKeyItems } = setupBook()
    const ch2 = '林舟在茶馆拾到铜钥匙。'
    const ch3 = '林舟在渡口拿到渡船令牌。'
    finalize(2, 2, ch2)
    finalize(3, 3, ch3)

    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx2, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '拾到铜钥匙' },
        keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
        evidence: { text: ch2 },
      }],
    }), ctx2), db)

    const ch2Event = db.prepare(`SELECT provenance_json, draft_id FROM character_continuity_events
      WHERE subject_id=? AND aspect='keyItems' AND effective_chapter=2 ORDER BY rowid DESC LIMIT 1`).get(lin) as { provenance_json: string; draft_id: number }
    db.prepare(`INSERT INTO character_continuity_events(event_id,subject_id,subject_name,target_id,target_name,aspect,value,effective_chapter,provenance_json,draft_id,evidence_json)
      VALUES(?,?,?,NULL,NULL,'keyItems',?,2,?,?,?)`).run(
      `derived:${ctx2.source.finalizationId}:${lin}:keyItems:legacy-seeded`,
      lin,
      '林舟',
      '旧罗盘、铜钥匙',
      ch2Event.provenance_json,
      ch2Event.draft_id,
      JSON.stringify({ quote: ch2, keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }], seq: 2 }),
    )
    db.prepare('UPDATE characters SET cs_key_items=? WHERE character_id=?').run('旧罗盘、铜钥匙', lin)
    db.transaction(() => refreshCharacterIdentityProjection(db))()

    const ctx3 = SummaryRepository.readFinalizedCharacterContext(3, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx3, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '拿到渡船令牌' },
        keyItemsDelta: [{ op: 'acquire', item: '渡船令牌' }],
        evidence: { text: ch3 },
      }],
    }), ctx3), db)

    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('旧罗盘、铜钥匙、渡船令牌')

    expect(() => saveAuthorKeyItems('作者锁定清单', 1)).not.toThrow()

    const row = db.prepare('SELECT cs_key_items, cs_provenance FROM characters WHERE character_id=?').get(lin) as { cs_key_items: string; cs_provenance: string }
    expect(row.cs_key_items).toBe('作者锁定清单')
    expect(JSON.parse(row.cs_provenance).keyItems.kind).toBe('author')

    const ch2Nodes = readCharacterStateNodes(db, [lin])
      .filter(node => node.aspect === 'keyItems' && node.effectiveChapter === 2)
      .sort((a, b) => a.seq - b.seq)
    expect(ch2Nodes).toHaveLength(2)
    expect(ch2Nodes.at(-1)?.value).toBe('旧罗盘、铜钥匙')
  })

  it('同章两条待确认提案分次审批 update(长剑（受损）, 已修复) 与 remove(长剑（受损）) 时，共享旧名映射并清空库存', () => {
    const { db, lin, finalize, saveAuthorKeyItems } = setupBook()
    saveAuthorKeyItems('长剑（受损）', 1)

    const ch2 = '黑衣人修好了受损的长剑，随后在渡口弃剑而去。'
    finalize(2, 2, ch2)
    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    const parsed2 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        {
          name: '黑衣人甲',
          currentState: { recentEvents: '修好受损长剑' },
          keyItemsDelta: [{ op: 'update', item: '长剑（受损）', detail: '已修复' }],
          evidence: { text: ch2 },
        },
        {
          name: '黑衣人乙',
          currentState: { recentEvents: '弃剑而去' },
          keyItemsDelta: [{ op: 'remove', item: '长剑（受损）' }],
          evidence: { text: ch2 },
        },
      ],
    }), ctx2)
    const items2 = parsed2.unresolved.map(entry => ({
      selectionKey: entry.selectionKey,
      sourceId: ctx2.source.finalizationId,
      fields: { name: entry.displayName },
      relationships: [],
      resolution: { status: 'unresolved' as const, candidateIds: entry.candidateIds },
      rawValue: { ...((entry.rawValue as Record<string, unknown>) ?? {}), evidence: entry.evidence },
    }))

    db.transaction(() => {
      applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: 'approve-legacy-update-first',
        context: ctx2,
        items: items2,
        selections: [
          { selectionKey: 'update:0', action: 'map', characterId: lin },
          { selectionKey: 'update:1', action: 'keep-unresolved' },
        ],
        created: [],
      })
    })()
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('长剑（已修复）')

    db.transaction(() => {
      applyFinalizedProposalCharacterStates(db, {
        projectId: scope.projectId,
        operationId: 'approve-legacy-remove-second',
        context: ctx2,
        items: items2,
        selections: [{ selectionKey: 'update:1', action: 'map', characterId: lin }],
        created: [],
      })
    })()
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('')
  })

  it('跨四章数值增量重算余额并在修改第 2 章后确定性重放且绝不双扣，未知 update 不凭空造物', () => {
    const { db, lin, finalize } = setupBook()
    const ch1 = '林舟领到一百两银票。'
    const ch2 = '林舟在药铺花掉二十两银票，又听说一块青铜令牌。'
    const ch3 = '林舟押镖赚得五十两银票。'
    const ch4 = '林舟收回二十两欠款银票。'
    finalize(1, 1, ch1)
    finalize(2, 2, ch2)
    finalize(3, 3, ch3)
    finalize(4, 4, ch4)

    const ctx1 = SummaryRepository.readFinalizedCharacterContext(1, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx1, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '领到一百两银票' },
        keyItemsDelta: [{ op: 'acquire', item: '银票', quantity: 100, unit: '两' }],
        evidence: { text: ch1 },
      }],
    }), ctx1), db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('银票（100两）')

    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx2, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '药铺花费二十两' },
        keyItemsDelta: [
          { op: 'update', item: '银票', delta: -20, detail: '90两' },
          { op: 'update', item: '令牌', detail: '青铜' },
        ],
        evidence: { text: ch2 },
      }],
    }), ctx2), db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('银票（80两）')

    const ctx3 = SummaryRepository.readFinalizedCharacterContext(3, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx3, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '押镖赚得五十两' },
        keyItemsDelta: [{ op: 'update', item: '银票', delta: 50 }],
        evidence: { text: ch3 },
      }],
    }), ctx3), db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('银票（130两）')

    const ctx4 = SummaryRepository.readFinalizedCharacterContext(4, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx4, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '收回二十两欠款' },
        keyItemsDelta: [{ op: 'update', item: '银票', delta: 20 }],
        evidence: { text: ch4 },
      }],
    }), ctx4), db)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('银票（150两）')

    const refreshCtx2 = SummaryRepository.readActiveFinalizedCharacterContext(2, scope, db)
    const refreshRes2 = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '药铺实际花费十两' },
        keyItemsDelta: [{ op: 'update', item: '银票', delta: -10 }],
        evidence: { text: ch2 },
      }],
    }), refreshCtx2)
    SummaryRepository.commitRefreshedFinalizedCharacterStates(refreshCtx2, refreshRes2, db, undefined, 'refresh-delta-1')
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('银票（160两）')

    const refreshCtx2Repeat = SummaryRepository.readActiveFinalizedCharacterContext(2, scope, db)
    SummaryRepository.commitRefreshedFinalizedCharacterStates(refreshCtx2Repeat, refreshRes2, db, undefined, 'refresh-delta-2')
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('银票（160两）')
  })

  it('replayDerivedKeyItemsAfterChapterDetailed 遇到历史整串快照边界时停止重放并标记待核对起始章', () => {
    const { db, lin, finalize } = setupBook()
    const ch1 = '林舟得到一百两银票。'
    const ch2 = '林舟花掉二十两银票。'
    const ch3 = '旧版快照记下古籍和银票。'
    finalize(1, 1, ch1)
    finalize(2, 2, ch2)
    finalize(3, 3, ch3)

    const ctx1 = SummaryRepository.readFinalizedCharacterContext(1, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx1, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '得到银票' },
        keyItemsDelta: [{ op: 'acquire', item: '银票', quantity: 100, unit: '两' }],
        evidence: { text: ch1 },
      }],
    }), ctx1), db)

    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx2, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '花掉二十两' },
        keyItemsDelta: [{ op: 'update', item: '银票', delta: -20 }],
        evidence: { text: ch2 },
      }],
    }), ctx2), db)

    const ctx3 = SummaryRepository.readFinalizedCharacterContext(3, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx3, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { keyItems: '古籍、银票（80两）', recentEvents: '旧版全量快照' },
        evidence: { text: ch3 },
      }],
    }), ctx3), db)

    const replayResult = db.transaction(() => replayDerivedKeyItemsAfterChapterDetailed(db, {
      characterId: lin,
      characterName: '林舟',
      afterChapter: 1,
      replayToken: 'check-legacy-boundary',
    }))()
    expect(replayResult.stopReason).toBe('legacy-full-snapshot')
    expect(replayResult.stoppedAtChapter).toBe(3)
    expect(replayResult.needsRecheckFromChapter).toBe(3)
    expect(db.prepare('SELECT cs_key_items FROM characters WHERE character_id=?').pluck().get(lin)).toBe('古籍、银票（80两）')

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const refreshCtx2 = SummaryRepository.readActiveFinalizedCharacterContext(2, scope, db)
      const refreshRes2 = parseFinalizedCharacterStateResponse(JSON.stringify({
        updates: [{
          characterId: lin,
          currentState: { recentEvents: '改为花掉十两' },
          keyItemsDelta: [{ op: 'update', item: '银票', delta: -10 }],
          evidence: { text: ch2 },
        }],
      }), refreshCtx2)
      const refreshReceipt = SummaryRepository.commitRefreshedFinalizedCharacterStates(
        refreshCtx2,
        refreshRes2,
        db,
        undefined,
        'refresh-legacy-boundary',
      )
      expect(refreshReceipt.keyItemsRecheckNotices).toEqual([
        {
          characterId: lin,
          characterName: '林舟',
          stoppedAtChapter: 3,
          stopReason: 'legacy-full-snapshot',
          needsRecheckFromChapter: 3,
        },
      ])
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('decideFinalizedCharacterStateCandidate 采纳 keyItems 候选触发复核提醒后，同 operationId 幂等重试与持久化读回均保留 keyItemsRecheckNotices', () => {
    const { db, lin, finalize, saveAuthorKeyItems } = setupBook()
    const ch1 = '林舟得到一百两银票。'
    const ch2 = '旧版快照记下古籍和银票。'
    const ch3 = '林舟在渡口拾到一枚铜钥匙。'
    finalize(1, 1, ch1)
    finalize(2, 2, ch2)
    finalize(3, 3, ch3)

    const ctx2 = SummaryRepository.readFinalizedCharacterContext(2, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx2, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { keyItems: '古籍、银票（100两）', recentEvents: '旧版全量快照' },
        evidence: { text: ch2 },
      }],
    }), ctx2), db)

    const ctx3 = SummaryRepository.readFinalizedCharacterContext(3, scope, db)
    SummaryRepository.commitFinalizedCharacterStates(ctx3, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '拾到铜钥匙' },
        keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
        evidence: { text: ch3 },
      }],
    }), ctx3), db)

    saveAuthorKeyItems('作者当前行囊', 3)

    const ctx1 = SummaryRepository.readFinalizedCharacterContext(1, scope, db)
    const commitReceipt = SummaryRepository.commitFinalizedCharacterStates(ctx1, parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: lin,
        currentState: { recentEvents: '得到一百两银票' },
        keyItemsDelta: [{ op: 'acquire', item: '银票', quantity: 100, unit: '两' }],
        evidence: { text: ch1 },
      }],
    }), ctx1), db)
    expect(commitReceipt.candidates.some(candidate => candidate.field === 'keyItems')).toBe(true)

    const pendingSummaries = SummaryRepository.listPendingFinalizedCharacterStateCandidates(db)
    const keyItemsSummary = pendingSummaries.find(item => item.draftId === 1 && item.field === 'keyItems')!
    const pending = SummaryRepository.readPendingFinalizedCharacterStateCandidate(1, keyItemsSummary.candidateKey, db)
    const request = {
      draftId: 1,
      candidateKey: pending.candidateKey,
      characterId: pending.characterId,
      field: pending.field,
      expectedFieldRevision: pending.expectedFieldRevision,
      expectedFieldValueHash: pending.expectedFieldValueHash,
      operationId: 'accept-key-items-recheck-idempotent',
      decision: 'accept' as const,
    }
    const expectedNotices = [{
      characterId: lin,
      characterName: '林舟',
      stoppedAtChapter: 2,
      stopReason: 'legacy-full-snapshot' as const,
      needsRecheckFromChapter: 2,
    }]

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const first = SummaryRepository.decideFinalizedCharacterStateCandidate(request, db)
      expect(first.idempotent).toBe(false)
      expect(first.keyItemsRecheckNotices).toEqual(expectedNotices)

      const rawStore = db.prepare('SELECT character_state_candidates FROM summary_snapshots_all WHERE draft_id=1')
        .pluck().get() as string
      const parsedStore = parseCharacterStateCandidateStore(rawStore)
      expect(parsedStore.receipts.find(item => item.operationId === request.operationId)?.keyItemsRecheckNotices)
        .toEqual(expectedNotices)

      const retry = SummaryRepository.decideFinalizedCharacterStateCandidate(request, db)
      expect(retry.idempotent).toBe(true)
      expect(retry.keyItemsRecheckNotices).toEqual(expectedNotices)
    } finally {
      warn.mockRestore()
    }
  })
})
