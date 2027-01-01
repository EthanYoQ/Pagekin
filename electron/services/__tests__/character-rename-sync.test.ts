import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'
import { prepareCanonicalStorageFixture } from '../../../test/helpers/canonical-project-fixture'
import { BlueprintRepository } from '../../repositories/blueprint-repository'
import {
  CharacterRosterRepository,
  commitCharacterIdentities,
  refreshCharacterIdentityProjection,
} from '../../repositories/character-roster-repository'
import { commitAuthorCharacterRoster } from '../character-roster-author'
import { hasCharacterRenameImpact, type CharacterRosterCommitRequest, type CharacterRosterCommitReceipt } from '../../../src/shared/character-roster'

const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).forEach(dispose => dispose()))

const scope = { projectId: 'rename-sync-test', epoch: 'session-1' }

function createFixture() {
  const base = path.resolve('.runtime/.cache/b22-1570-tests')
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'rename-'))
  prepareCanonicalStorageFixture(root)
  const file = path.join(root, '.ai-novel', 'project.db')
  const db = new Database(file)
  db.pragma('foreign_keys = ON')
  db.exec(`
    INSERT INTO project_core(
      id, project_name, writing_language,
      core_outline, world_setting, protagonist_profile,
      premise, worldbuilding, synopsis, global_guidance
    ) VALUES(
      'main', '盐港旧事', 'zh-CN',
      '陆九在盐港追查失踪案。', '旧港以潮汐记时。', '主角陆九性格冷静。',
      '陆九与沈青合作查案。', '盐港分南北两堤。', '第一章陆九登船，第二章沈青接应。', '保持克制悬疑。'
    )
  `)
  db.prepare(`
    INSERT INTO characters(character_id, name, role, background, notes)
    VALUES
      ('c-lujiu', '陆九', 'protagonist', '旧港巡夜人，陆九幼年失怙', '随身带怀表'),
      ('c-shenqing', '沈青', 'supporting', '南堤医者', '与陆九早年相识')
  `).run()
  db.prepare(`
    INSERT INTO character_aliases(character_id, name, source_key, valid_from, valid_through)
    VALUES
      ('c-lujiu', '陆九', 'seed', 0, NULL),
      ('c-shenqing', '沈青', 'seed', 0, NULL)
  `).run()
  db.transaction(() => refreshCharacterIdentityProjection(db))()

  BlueprintRepository.upsert({
    chapterNumber: 1,
    title: '陆九夜访盐港',
    role: 'opening',
    purpose: '让陆九与沈青在码头碰头',
    keyEvents: '陆九在雨夜码头拦住沈青，亮出旧怀表。',
    characters: ['沈青', '陆九'],
    suspenseHook: '陆九袖中掉出半张船票。',
    userGuidance: '重点写陆九的迟疑。',
    startState: '陆九刚下夜班。',
    endState: '陆九与沈青决定同行。',
    mustAvoid: '不要提前点破陆九身世。',
    povCharacter: '陆九',
    notes: '陆九登场要点',
    notesUpdatedAt: '2026-12-01',
  }, db)
  BlueprintRepository.upsert({
    chapterNumber: 2,
    title: '北堤问讯',
    role: 'rising',
    purpose: '追查旧船东',
    keyEvents: '陆九和陆沉分头打听消息。',
    characters: ['陆九', '陆沉', '沈青'],
    suspenseHook: '仓库暗门打开。',
    userGuidance: '',
    startState: '',
    endState: '',
    mustAvoid: '',
    povCharacter: '沈青',
    notes: '',
    notesUpdatedAt: '',
  }, db)
  BlueprintRepository.upsert({
    chapterNumber: 3,
    title: '孤身守塔',
    role: 'turning',
    purpose: '沈青独自留守',
    keyEvents: '沈青核对药柜账册。',
    characters: ['沈青'],
    suspenseHook: '',
    userGuidance: '',
    startState: '',
    endState: '',
    mustAvoid: '',
    povCharacter: '沈青',
    notes: '',
    notesUpdatedAt: '',
  }, db)

  db.prepare('INSERT INTO contents(id, body) VALUES(1, ?), (2, ?), (3, ?)').run(
    '雨夜里，陆九把怀表收进袖口。',
    '第二章草稿里陆九仍站在北堤。',
    '第三章定稿里只有沈青一人。',
  )
  db.prepare(`
    INSERT INTO drafts_all(id, chapter_number, version, status, source, content_id, word_count)
    VALUES
      (1, 1, 1, 'finalized', 'write', 1, 15),
      (2, 2, 1, 'draft', 'write', 2, 15),
      (3, 3, 1, 'finalized', 'write', 3, 15)
  `).run()

  cleanup.push(() => {
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  return {
    db,
    buildRequest(operationId: string): CharacterRosterCommitRequest {
      const current = CharacterRosterRepository.read(db)
      return {
        operationId,
        schemaVersion: 1,
        intent: 'manual_edit',
        expectedRevision: current.revision,
        expectedIdentityRevision: current.identityRevision,
        entries: structuredClone(current.entries),
      }
    },
    save(request: CharacterRosterCommitRequest): CharacterRosterCommitReceipt {
      return commitAuthorCharacterRoster(db, request, scope, () => {})
    },
  }
}

describe('角色改名同步蓝图结构化引用与影响统计', () => {
  it('单角色改名在同一事务同步 blueprints.characters 与 pov_character、去重保序，且自由文本与已定稿正文零改写', () => {
    const f = createFixture()
    const request = f.buildRequest('rename-lujiu')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'

    const receipt = f.save(request)

    expect(BlueprintRepository.getAll(f.db).map(bp => ({
      chapter: bp.chapterNumber,
      characters: bp.characters,
      pov: bp.povCharacter,
    }))).toEqual([
      { chapter: 1, characters: ['沈青', '陆沉'], pov: '陆沉' },
      { chapter: 2, characters: ['陆沉', '沈青'], pov: '沈青' },
      { chapter: 3, characters: ['沈青'], pov: '沈青' },
    ])

    const savedCh1 = BlueprintRepository.getAll(f.db)[0]!
    expect(savedCh1.title).toBe('陆九夜访盐港')
    expect(savedCh1.keyEvents).toBe('陆九在雨夜码头拦住沈青，亮出旧怀表。')
    expect(savedCh1.startState).toBe('陆九刚下夜班。')
    expect(savedCh1.endState).toBe('陆九与沈青决定同行。')
    expect(savedCh1.mustAvoid).toBe('不要提前点破陆九身世。')
    expect(savedCh1.userGuidance).toBe('重点写陆九的迟疑。')
    expect(savedCh1.notes).toBe('陆九登场要点')
    expect(f.db.prepare('SELECT body FROM contents WHERE id=1').pluck().get()).toBe('雨夜里，陆九把怀表收进袖口。')
    expect(f.db.prepare("SELECT synopsis FROM project_core WHERE id='main'").pluck().get()).toBe('第一章陆九登船，第二章沈青接应。')

    expect(receipt.renameImpact).toEqual({
      renames: [{ characterId: 'c-lujiu', previousName: '陆九', newName: '陆沉' }],
      approvedBlueprintReplacements: { 陆九: '陆沉' },
      syncedBlueprintChapters: [1, 2],
      syncedCharactersFieldCount: 2,
      syncedPovFieldCount: 1,
      skippedAmbiguousBlueprintChapters: [],
      remnants: {
        blueprintProseChapters: [1, 2],
        coreFields: ['coreOutline', 'protagonistProfile', 'premise', 'synopsis'],
        characterProfileCount: 2,
        finalizedChapters: [1],
        draftChapters: [2],
        continuityChapters: [],
      },
    })

    const replayed = f.save(request)
    expect(replayed.idempotent).toBe(true)
    expect(replayed.renameImpact).toEqual(receipt.renameImpact)
  })

  it('同时交换改名（A->B, B->A）按单轮映射同步，不发生串联误替换', () => {
    const f = createFixture()
    const request = f.buildRequest('swap-names')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '沈青'
    request.entries.find(entry => entry.characterId === 'c-shenqing')!.name = '陆九'

    const receipt = f.save(request)

    expect(BlueprintRepository.getAll(f.db).map(bp => ({
      chapter: bp.chapterNumber,
      characters: bp.characters,
      pov: bp.povCharacter,
    }))).toEqual([
      { chapter: 1, characters: ['陆九', '沈青'], pov: '沈青' },
      { chapter: 2, characters: ['沈青', '陆沉', '陆九'], pov: '陆九' },
      { chapter: 3, characters: ['陆九'], pov: '陆九' },
    ])
    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([1, 2, 3])
    expect(receipt.renameImpact?.syncedPovFieldCount).toBe(3)
    expect(receipt.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([])
    expect(receipt.renameImpact?.approvedBlueprintReplacements).toEqual({ 沈青: '陆九', 陆九: '沈青' })
  })

  it('链式改名（A->B, B->C）按单轮映射同步，不把原 A 误改为 C', () => {
    const f = createFixture()
    const request = f.buildRequest('chain-names')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '沈青'
    request.entries.find(entry => entry.characterId === 'c-shenqing')!.name = '沈砚'

    const receipt = f.save(request)

    expect(BlueprintRepository.getAll(f.db).map(bp => ({
      chapter: bp.chapterNumber,
      characters: bp.characters,
      pov: bp.povCharacter,
    }))).toEqual([
      { chapter: 1, characters: ['沈砚', '沈青'], pov: '沈青' },
      { chapter: 2, characters: ['沈青', '陆沉', '沈砚'], pov: '沈砚' },
      { chapter: 3, characters: ['沈砚'], pov: '沈砚' },
    ])
    expect(receipt.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([])
    expect(receipt.renameImpact?.approvedBlueprintReplacements).toEqual({ 沈青: '沈砚', 陆九: '沈青' })
  })

  it('两个同名活跃角色只改其中一位时，不盲目改写蓝图中的同名引用并标记同名跳过章号', () => {
    const f = createFixture()
    f.db.prepare("INSERT INTO characters(character_id, name, role, background) VALUES('c-lujiu-2', '陆九', 'minor', '南港船夫')").run()
    f.db.prepare("INSERT INTO character_aliases VALUES('c-lujiu-2', '陆九', 'seed-2', 0, NULL)").run()
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    const request = f.buildRequest('rename-duplicate')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'

    const receipt = f.save(request)

    expect(BlueprintRepository.getAll(f.db)[0]!.characters).toEqual(['沈青', '陆九'])
    expect(BlueprintRepository.getAll(f.db)[0]!.povCharacter).toBe('陆九')
    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([])
    expect(receipt.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([1, 2])
  })

  it('历史主名仅在唯一归属且未被其他角色复用时同步；活跃次级别名与被他角复用的旧名不被覆盖', () => {
    const f = createFixture()
    const rev = (f.db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number)
    commitCharacterIdentities(f.db, {
      approval: {
        operationId: 'pre-rename',
        expectedRevision: rev,
        action: 'author-edit',
        source: { kind: 'author', source: { projectId: scope.projectId, epoch: scope.epoch, sourceId: 'pre', revision: rev, contentHash: 'a'.repeat(64) } },
      },
      changes: [{ characterId: 'c-lujiu', fields: { name: '陆九郎' }, aliases: ['小九'] }],
      creations: [{ selectionKey: 'reuse-lujiu', fields: { name: '陆九', role: 'minor' } }],
      retireIds: [],
      relationships: [],
      resolutions: [],
    }, () => true)
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    BlueprintRepository.upsert({
      chapterNumber: 4,
      title: '次级别名与复用旧名测试',
      role: 'rising',
      purpose: '',
      keyEvents: '',
      characters: ['小九', '陆九', '陆九郎'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '小九',
      notes: '',
      notesUpdatedAt: '',
    }, f.db)

    const request = f.buildRequest('rename-after-reuse')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'
    f.save(request)

    const ch4 = BlueprintRepository.getAll(f.db).find(bp => bp.chapterNumber === 4)!
    expect(ch4.characters).toEqual(['小九', '陆九', '陆沉'])
    expect(ch4.povCharacter).toBe('小九')
  })

  it('新名包含旧名子串或英文短名改名时，残余扫描不误报新名或英文长词', () => {
    const f = createFixture()
    f.db.exec(`
      UPDATE project_core SET
        core_outline = '林晚晴来到码头，Always ready.',
        world_setting = '',
        protagonist_profile = '',
        premise = '',
        worldbuilding = '',
        synopsis = 'Al met 林晚 at dusk.',
        global_guidance = ''
      WHERE id = 'main'
    `)
    f.db.exec('DELETE FROM blueprints; DELETE FROM drafts_all; DELETE FROM contents;')
    f.db.prepare("INSERT INTO characters(character_id, name, role) VALUES('c-lin', '林晚', 'protagonist'), ('c-al', 'Al', 'supporting')").run()
    f.db.prepare("INSERT INTO character_aliases VALUES('c-lin', '林晚', 'seed-lin', 0, NULL), ('c-al', 'Al', 'seed-al', 0, NULL)").run()
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    const request = f.buildRequest('substring-and-ascii')
    request.entries.find(entry => entry.characterId === 'c-lin')!.name = '林晚晴'
    request.entries.find(entry => entry.characterId === 'c-al')!.name = 'Alex'

    const receipt = f.save(request)
    expect(receipt.renameImpact?.remnants.coreFields).toEqual(['synopsis'])
  })

  it('事务末尾失败时同时回滚角色改名与蓝图结构化同步', () => {
    const f = createFixture()
    const beforeBlueprints = BlueprintRepository.getAll(f.db)
    const request = f.buildRequest('rollback-rename')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'

    f.db.exec("CREATE TRIGGER reject_rename_ack BEFORE INSERT ON character_identity_approvals WHEN NEW.operation_id LIKE 'author-roster-request:%' BEGIN SELECT RAISE(ABORT,'FINAL_ACK_FAILED'); END")

    expect(() => f.save(request)).toThrow('FINAL_ACK_FAILED')
    expect(BlueprintRepository.getAll(f.db)).toEqual(beforeBlueprints)
    expect(CharacterRosterRepository.read(f.db).entries.find(entry => entry.characterId === 'c-lujiu')?.name).toBe('陆九')
  })

  it('未改名保存时不改动蓝图且不返回 renameImpact', () => {
    const f = createFixture()
    const request = f.buildRequest('edit-notes-only')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.notes = '只改备注'

    const receipt = f.save(request)
    expect(receipt.renameImpact).toBeUndefined()
    expect(BlueprintRepository.getAll(f.db)[0]!.characters).toEqual(['沈青', '陆九'])
  })

  it('历史主名唯一归属且未被他角复用时随本次改名一并同步', () => {
    const f = createFixture()
    const rev = f.db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number
    commitCharacterIdentities(f.db, {
      approval: {
        operationId: 'legacy-pre-rename',
        expectedRevision: rev,
        action: 'author-edit',
        source: { kind: 'author', source: { projectId: scope.projectId, epoch: scope.epoch, sourceId: 'pre-hist', revision: rev, contentHash: 'b'.repeat(64) } },
      },
      changes: [{ characterId: 'c-lujiu', fields: { name: '陆九郎' } }],
      creations: [],
      retireIds: [],
      relationships: [],
      resolutions: [],
    }, () => true)
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    const request = f.buildRequest('rename-heal-history')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'
    const receipt = f.save(request)

    expect(BlueprintRepository.getAll(f.db)[0]!.characters).toEqual(['沈青', '陆沉'])
    expect(BlueprintRepository.getAll(f.db)[0]!.povCharacter).toBe('陆沉')
    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([1, 2])
  })

  it('另一活跃角色把旧名用作活跃次级别名时跳过该旧名的自动改写', () => {
    const f = createFixture()
    const rev = f.db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number
    commitCharacterIdentities(f.db, {
      approval: {
        operationId: 'add-shared-alias',
        expectedRevision: rev,
        action: 'author-edit',
        source: { kind: 'author', source: { projectId: scope.projectId, epoch: scope.epoch, sourceId: 'shared', revision: rev, contentHash: 'c'.repeat(64) } },
      },
      changes: [{ characterId: 'c-shenqing', fields: {}, aliases: ['陆九'] }],
      creations: [],
      retireIds: [],
      relationships: [],
      resolutions: [],
    }, () => true)
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    const request = f.buildRequest('rename-with-shared-alias')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'
    const receipt = f.save(request)

    expect(BlueprintRepository.getAll(f.db)[0]!.characters).toEqual(['沈青', '陆九'])
    expect(BlueprintRepository.getAll(f.db)[0]!.povCharacter).toBe('陆九')
    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([])
    expect(receipt.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([1, 2])
  })

  it('纯英文大小写改名时同步蓝图拼写，且残余扫描只标旧大小写不误报新拼写', () => {
    const f = createFixture()
    f.db.exec('DELETE FROM blueprints; DELETE FROM drafts_all; DELETE FROM contents;')
    f.db.exec(`
      UPDATE project_core SET
        core_outline = 'Alice walks into the hall.',
        world_setting = '',
        protagonist_profile = '',
        premise = 'alice left a letter.',
        worldbuilding = '',
        synopsis = '',
        global_guidance = ''
      WHERE id = 'main'
    `)
    f.db.prepare("INSERT INTO characters(character_id, name, role) VALUES('c-alice', 'alice', 'protagonist')").run()
    f.db.prepare("INSERT INTO character_aliases VALUES('c-alice', 'alice', 'seed-alice', 0, NULL)").run()
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    BlueprintRepository.upsert({
      chapterNumber: 1,
      title: 'Arrival',
      role: 'opening',
      purpose: '',
      keyEvents: 'Alice checks the ledger.',
      characters: ['alice', 'Alice'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: 'alice',
      notes: '',
      notesUpdatedAt: '',
    }, f.db)

    const request = f.buildRequest('capitalize-alice')
    request.entries.find(entry => entry.characterId === 'c-alice')!.name = 'Alice'
    const receipt = f.save(request)

    const ch1 = BlueprintRepository.getAll(f.db)[0]!
    expect(ch1.characters).toEqual(['Alice'])
    expect(ch1.povCharacter).toBe('Alice')
    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([1])
    expect(receipt.renameImpact?.remnants.blueprintProseChapters).toEqual([])
    expect(receipt.renameImpact?.remnants.coreFields).toEqual(['premise'])
  })

  it('改名目标与另一活跃角色主名冲突时：跳过自动合并、保留蓝图原值并上报跳过章号', () => {
    const f = createFixture()
    const request = f.buildRequest('target-primary-conflict')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '沈青'

    const receipt = f.save(request)

    expect(BlueprintRepository.getAll(f.db).map(bp => ({
      chapter: bp.chapterNumber,
      characters: bp.characters,
      pov: bp.povCharacter,
    }))).toEqual([
      { chapter: 1, characters: ['沈青', '陆九'], pov: '陆九' },
      { chapter: 2, characters: ['陆九', '陆沉', '沈青'], pov: '沈青' },
      { chapter: 3, characters: ['沈青'], pov: '沈青' },
    ])
    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([])
    expect(receipt.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([1, 2])
  })

  it('改名目标与另一活跃角色次级别名冲突时：跳过自动合并、保留蓝图原值并上报跳过章号', () => {
    const f = createFixture()
    const rev = f.db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number
    commitCharacterIdentities(f.db, {
      approval: {
        operationId: 'add-target-alias',
        expectedRevision: rev,
        action: 'author-edit',
        source: { kind: 'author', source: { projectId: scope.projectId, epoch: scope.epoch, sourceId: 'target-alias', revision: rev, contentHash: 'd'.repeat(64) } },
      },
      changes: [{ characterId: 'c-shenqing', fields: {}, aliases: ['陆沉'] }],
      creations: [],
      retireIds: [],
      relationships: [],
      resolutions: [],
    }, () => true)
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    const request = f.buildRequest('target-alias-conflict')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'

    const receipt = f.save(request)

    expect(BlueprintRepository.getAll(f.db)[0]!.characters).toEqual(['沈青', '陆九'])
    expect(BlueprintRepository.getAll(f.db)[0]!.povCharacter).toBe('陆九')
    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([])
    expect(receipt.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([1, 2])
  })

  it('历史主名被另一活跃角色持有为别名时：改名跳过该历史引用并在影响提示中暴露对应章号，未命中蓝图时不产生空警报', () => {
    const f = createFixture()
    const rev = f.db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number
    commitCharacterIdentities(f.db, {
      approval: {
        operationId: 'hist-conflict-setup',
        expectedRevision: rev,
        action: 'author-edit',
        source: { kind: 'author', source: { projectId: scope.projectId, epoch: scope.epoch, sourceId: 'hist-conflict', revision: rev, contentHash: 'e'.repeat(64) } },
      },
      changes: [
        { characterId: 'c-lujiu', fields: { name: '陆九郎' } },
        { characterId: 'c-shenqing', fields: {}, aliases: ['陆九'] },
      ],
      creations: [],
      retireIds: [],
      relationships: [],
      resolutions: [],
    }, () => true)
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    const request = f.buildRequest('rename-with-hist-conflict')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'
    const receipt = f.save(request)

    expect(BlueprintRepository.getAll(f.db)[0]!.characters).toEqual(['沈青', '陆九'])
    expect(BlueprintRepository.getAll(f.db)[0]!.povCharacter).toBe('陆九')
    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([])
    expect(receipt.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([1, 2])

    const f2 = createFixture()
    f2.db.exec('DELETE FROM blueprints;')
    const rev2 = f2.db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number
    commitCharacterIdentities(f2.db, {
      approval: {
        operationId: 'hist-conflict-unused',
        expectedRevision: rev2,
        action: 'author-edit',
        source: { kind: 'author', source: { projectId: scope.projectId, epoch: scope.epoch, sourceId: 'hist-unused', revision: rev2, contentHash: 'f'.repeat(64) } },
      },
      changes: [
        { characterId: 'c-lujiu', fields: { name: '陆九郎' } },
        { characterId: 'c-shenqing', fields: {}, aliases: ['陆九'] },
      ],
      creations: [],
      retireIds: [],
      relationships: [],
      resolutions: [],
    }, () => true)
    f2.db.transaction(() => refreshCharacterIdentityProjection(f2.db))()
    const request2 = f2.buildRequest('rename-with-hist-conflict-unused')
    request2.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'
    const receipt2 = f2.save(request2)
    expect(receipt2.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([])
  })

  it('残余扫描只读覆盖 summary_snapshots 连续性记录并过滤已删除章节与已被新定稿替代的旧快照', () => {
    const f = createFixture()
    f.db.prepare('INSERT INTO contents(id, body) VALUES(4, ?), (5, ?), (6, ?)').run(
      '第四章定稿正文。',
      '第五章已删定稿。',
      '第六章旧版定稿。',
    )
    f.db.prepare(`
      INSERT INTO drafts_all(id, chapter_number, version, status, source, content_id, word_count, deletion_id, deleted_from_status, deleted_at)
      VALUES
        (4, 4, 1, 'finalized', 'write', 4, 10, '', '', ''),
        (5, 5, 1, 'deleted', 'write', 5, 10, 'del-5', 'finalized', '2026-12-01T00:00:00.000Z'),
        (6, 3, 0, 'superseded', 'write', 6, 10, '', '', '')
    `).run()
    f.db.prepare(`
      INSERT INTO summary_snapshots_all(
        draft_id, chapter_number, character_states, chapter_notes, continuity_facts, character_state_candidates
      ) VALUES
        (1, 1, '{"陆九":"旧港"}', '', '[]', '[]'),
        (4, 4, '', '本章要点提及陆九', '[{"fact":"陆九持怀表"}]', '[]'),
        (NULL, 6, '', '', '[]', '[{"characterName":"陆九","value":"受伤"}]'),
        (5, 5, '{"陆九":"已删章"}', '已删章陆九', '[]', '[]'),
        (6, 3, '{"陆九":"被新定稿覆盖的旧快照"}', '旧快照陆九', '[]', '[]'),
        (3, 3, '{"沈青":"灯塔"}', '第三章只有沈青', '[]', '[]')
    `).run()
    const beforeSnapshots = f.db.prepare('SELECT id, chapter_number, character_states, chapter_notes, continuity_facts, character_state_candidates FROM summary_snapshots_all ORDER BY id ASC').all()

    const request = f.buildRequest('continuity-remnants')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'
    const receipt = f.save(request)

    expect(receipt.renameImpact?.remnants.continuityChapters).toEqual([1, 4, 6])
    expect(f.db.prepare('SELECT id, chapter_number, character_states, chapter_notes, continuity_facts, character_state_candidates FROM summary_snapshots_all ORDER BY id ASC').all()).toEqual(beforeSnapshots)
  })

  it('受阻链式改名（A->B, B->C 且 C 已被他角占用）向上游传播阻塞，避免 [A, B] 被静默合并成 [B]', () => {
    const f = createFixture()
    f.db.prepare("INSERT INTO characters(character_id, name, role) VALUES('c-shenyan', '沈砚', 'minor')").run()
    f.db.prepare("INSERT INTO character_aliases VALUES('c-shenyan', '沈砚', 'seed-shenyan', 0, NULL)").run()
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    const request = f.buildRequest('blocked-chain-2hop')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '沈青'
    request.entries.find(entry => entry.characterId === 'c-shenqing')!.name = '沈砚'

    const receipt = f.save(request)

    expect(BlueprintRepository.getAll(f.db).map(bp => ({
      chapter: bp.chapterNumber,
      characters: bp.characters,
      pov: bp.povCharacter,
    }))).toEqual([
      { chapter: 1, characters: ['沈青', '陆九'], pov: '陆九' },
      { chapter: 2, characters: ['陆九', '陆沉', '沈青'], pov: '沈青' },
      { chapter: 3, characters: ['沈青'], pov: '沈青' },
    ])
    expect(receipt.renameImpact?.approvedBlueprintReplacements).toEqual({})
    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([])
    expect(receipt.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([1, 2, 3])
  })

  it('多跳受阻链（X->A, A->B, B->C 且他角持有别名 C，含历史主名）按不动点完全阻断，防止任意上游合并', () => {
    const f = createFixture()
    f.db.prepare("INSERT INTO characters(character_id, name, role) VALUES('c-x', '甲', 'minor'), ('c-d', '丁', 'minor')").run()
    f.db.prepare(`
      INSERT INTO character_aliases(character_id, name, source_key, valid_from, valid_through)
      VALUES
        ('c-x', '甲', 'seed-x', 0, NULL),
        ('c-d', '丁', 'seed-d', 0, NULL),
        ('c-d', '丙', 'alias:seed-d-c', 0, NULL),
        ('c-lujiu', '旧陆九', 'seed-hist-lujiu', 0, 1)
    `).run()
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    BlueprintRepository.upsert({
      chapterNumber: 4,
      title: '多跳链路',
      role: 'rising',
      purpose: '',
      keyEvents: '',
      characters: ['甲', '陆九', '旧陆九', '沈青'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '甲',
      notes: '',
      notesUpdatedAt: '',
    }, f.db)

    const request = f.buildRequest('blocked-chain-3hop')
    request.entries.find(entry => entry.characterId === 'c-x')!.name = '陆九'
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '沈青'
    request.entries.find(entry => entry.characterId === 'c-shenqing')!.name = '丙'

    const receipt = f.save(request)
    const ch4 = BlueprintRepository.getAll(f.db).find(bp => bp.chapterNumber === 4)!

    expect(ch4.characters).toEqual(['甲', '陆九', '旧陆九', '沈青'])
    expect(ch4.povCharacter).toBe('甲')
    expect(receipt.renameImpact?.approvedBlueprintReplacements).toEqual({})
    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([])
    expect(receipt.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([1, 2, 3, 4])
  })

  it('源别名冲突叠加链式接管（A:X->Y, B(别名X):Z->X）双向阻断，避免 [X, Z] 折叠成 [X]', () => {
    const f = createFixture()
    const rev = f.db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number
    commitCharacterIdentities(f.db, {
      approval: {
        operationId: 'setup-overlap-alias',
        expectedRevision: rev,
        action: 'author-edit',
        source: { kind: 'author', source: { projectId: scope.projectId, epoch: scope.epoch, sourceId: 'overlap', revision: rev, contentHash: '9'.repeat(64) } },
      },
      changes: [{ characterId: 'c-shenqing', fields: {}, aliases: ['陆九'] }],
      creations: [],
      retireIds: [],
      relationships: [],
      resolutions: [],
    }, () => true)
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    const request = f.buildRequest('overlap-alias-chain')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'
    const shen = request.entries.find(entry => entry.characterId === 'c-shenqing')!
    shen.name = '陆九'
    shen.aliases = undefined

    const receipt = f.save(request)

    expect(BlueprintRepository.getAll(f.db)[0]!.characters).toEqual(['沈青', '陆九'])
    expect(BlueprintRepository.getAll(f.db)[0]!.povCharacter).toBe('陆九')
    expect(receipt.renameImpact?.approvedBlueprintReplacements).toEqual({})
    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([])
    expect(receipt.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([1, 2, 3])
  })

  it('部分歧义且含历史主名时：approvedBlueprintReplacements 仅包含安全改名与唯一历史主名，严格排除冲突键', () => {
    const f = createFixture()
    f.db.prepare("INSERT INTO characters(character_id, name, role) VALUES('c-extra', '丙', 'minor')").run()
    f.db.prepare(`
      INSERT INTO character_aliases(character_id, name, source_key, valid_from, valid_through)
      VALUES
        ('c-extra', '丙', 'seed-extra', 0, NULL),
        ('c-extra', '陆九', 'alias:seed-extra-lujiu', 0, NULL),
        ('c-shenqing', '旧沈青', 'seed-hist-shen', 0, 1)
    `).run()
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    BlueprintRepository.upsert({
      chapterNumber: 4,
      title: '部分歧义',
      role: 'rising',
      purpose: '',
      keyEvents: '',
      characters: ['陆九', '旧沈青', '沈青'],
      suspenseHook: '',
      userGuidance: '',
      startState: '',
      endState: '',
      mustAvoid: '',
      povCharacter: '旧沈青',
      notes: '',
      notesUpdatedAt: '',
    }, f.db)

    const request = f.buildRequest('partial-ambiguity-with-history')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'
    request.entries.find(entry => entry.characterId === 'c-shenqing')!.name = '沈砚'

    const receipt = f.save(request)
    const ch4 = BlueprintRepository.getAll(f.db).find(bp => bp.chapterNumber === 4)!

    expect(ch4.characters).toEqual(['陆九', '沈砚'])
    expect(ch4.povCharacter).toBe('沈砚')
    expect(receipt.renameImpact?.approvedBlueprintReplacements).toEqual({ 旧沈青: '沈砚', 沈青: '沈砚' })
    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([1, 2, 3, 4])
    expect(receipt.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([1, 2, 4])
  })

  it('蓝图 characters 列为 NULL 且仅 pov_character 命中改名时，仅更新 pov_character 而不把 NULL 覆写为 []', () => {
    const f = createFixture()
    f.db.prepare(`
      INSERT INTO blueprints(chapter_number, title, role, purpose, key_events, characters, pov_character)
      VALUES(5, '空人物列', 'rising', '', '', NULL, '陆九')
    `).run()

    const request = f.buildRequest('null-characters-col')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'
    const receipt = f.save(request)

    const row = f.db.prepare('SELECT characters, pov_character FROM blueprints WHERE chapter_number = 5').get() as {
      characters: string | null
      pov_character: string | null
    }
    expect(row.characters).toBeNull()
    expect(row.pov_character).toBe('陆沉')
    expect(receipt.renameImpact?.syncedBlueprintChapters).toContain(5)
  })

  it('旧名仅残留在 project_core.golden_finger 中时：正确报出 goldenFinger 残余且不静默隐藏影响提示', () => {
    const f = createFixture()
    f.db.exec('DELETE FROM blueprints; DELETE FROM drafts_all; DELETE FROM contents;')
    f.db.exec(`
      UPDATE project_core SET
        core_outline = '',
        world_setting = '',
        protagonist_profile = '',
        golden_finger = '陆九继承的潮汐怀表能回溯一刻钟。',
        premise = '',
        worldbuilding = '',
        synopsis = '',
        global_guidance = ''
      WHERE id = 'main'
    `)
    f.db.exec("UPDATE characters SET background = '', notes = ''")
    f.db.transaction(() => refreshCharacterIdentityProjection(f.db))()

    const request = f.buildRequest('golden-finger-only-remnant')
    request.entries.find(entry => entry.characterId === 'c-lujiu')!.name = '陆沉'
    const receipt = f.save(request)

    expect(receipt.renameImpact?.syncedBlueprintChapters).toEqual([])
    expect(receipt.renameImpact?.skippedAmbiguousBlueprintChapters).toEqual([])
    expect(receipt.renameImpact?.remnants).toEqual({
      blueprintProseChapters: [],
      coreFields: ['goldenFinger'],
      characterProfileCount: 0,
      finalizedChapters: [],
      draftChapters: [],
      continuityChapters: [],
    })
    expect(hasCharacterRenameImpact(receipt.renameImpact)).toBe(true)
    expect(f.db.prepare("SELECT golden_finger FROM project_core WHERE id='main'").pluck().get())
      .toBe('陆九继承的潮汐怀表能回溯一刻钟。')
  })
})
