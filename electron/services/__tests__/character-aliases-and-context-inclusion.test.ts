import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'
import { prepareCanonicalStorageFixture } from '../../../test/helpers/canonical-project-fixture'
import {
  CharacterRosterRepository,
  readActiveCharacterAliases,
  refreshCharacterIdentityProjection,
} from '../../repositories/character-roster-repository'
import { selectActiveCast } from '../../../src/shared/character-context-selection'
import { commitAuthorCharacterRoster } from '../character-roster-author'
import {
  normalizeCharacterContextInclusion,
  type CharacterRosterCommitRequest,
} from '../../../src/shared/character-roster'
import {
  characterCardFromRosterEntry,
  characterRosterEntryFromCard,
} from '../../../src/services/character-roster-client'

const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(dispose => dispose()))
const scope = { projectId: '别名与出场策略', epoch: '会话1' }

function fixture() {
  const base = path.resolve('.runtime/.cache/novel-quality-modernization/b19-state100')
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'alias-ctx-'))
  prepareCanonicalStorageFixture(root)
  const file = path.join(root, '.ai-novel', 'project.db')
  const db = new Database(file)
  db.pragma('foreign_keys = ON')
  db.exec("INSERT INTO project_core(id,project_name,writing_language) VALUES('main','别名测试','zh-CN')")
  db.prepare('INSERT INTO characters(character_id,name,role,background) VALUES(?,?,?,?)')
    .run('char-lin', '林澈', 'protagonist', '落魄剑客')
  db.transaction(() => refreshCharacterIdentityProjection(db))()
  cleanups.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }) })
  return {
    db,
    request(operationId: string): CharacterRosterCommitRequest {
      const read = CharacterRosterRepository.read(db)
      return {
        operationId,
        schemaVersion: 1,
        intent: 'manual_edit',
        expectedRevision: read.revision,
        expectedIdentityRevision: read.identityRevision,
        entries: structuredClone(read.entries),
      }
    },
  }
}

describe('B07 角色别名管理与 E01 出场带入策略', () => {
  it('老库默认 on_mention 且无别名时 fact_hash 保持 ready 不漂移', () => {
    const f = fixture()
    const read = CharacterRosterRepository.read(f.db)
    expect(read.status).toBe('ready')
    expect(read.entries[0]?.contextInclusion).toBeUndefined()
    expect(normalizeCharacterContextInclusion(read.entries[0]?.contextInclusion)).toBe('on_mention')
    expect(read.entries[0]?.aliases).toBeUndefined()
  })

  it('作者新增别名、修改 contextInclusion 并移除别名时通过 valid_through 退休旧别名且支持 card 往返', () => {
    const f = fixture()
    const addReq = f.request('add-aliases-and-policy')
    addReq.entries[0]!.aliases = ['阿澈', '青霜剑客']
    addReq.entries[0]!.contextInclusion = 'always'
    const added = commitAuthorCharacterRoster(f.db, addReq, scope, () => {})
    const entryAfterAdd = added.snapshot.entries[0]!
    expect(entryAfterAdd.aliases).toEqual(['阿澈', '青霜剑客'])
    expect(entryAfterAdd.contextInclusion).toBe('always')

    const roundTripped = characterRosterEntryFromCard(characterCardFromRosterEntry(entryAfterAdd))
    expect(roundTripped.aliases).toEqual(['阿澈', '青霜剑客'])
    expect(roundTripped.contextInclusion).toBe('always')

    const removeReq = f.request('remove-one-alias')
    removeReq.entries[0]!.aliases = ['阿澈']
    removeReq.entries[0]!.contextInclusion = 'never'
    const removed = commitAuthorCharacterRoster(f.db, removeReq, scope, () => {})
    const entryAfterRemove = removed.snapshot.entries[0]!
    expect(entryAfterRemove.aliases).toEqual(['阿澈'])
    expect(entryAfterRemove.contextInclusion).toBe('never')

    const retiredRow = f.db.prepare(
      "SELECT valid_from, valid_through FROM character_aliases WHERE character_id='char-lin' AND name='青霜剑客'",
    ).get() as { valid_from: number; valid_through: number | null } | undefined
    expect(retiredRow).toBeDefined()
    expect(retiredRow?.valid_through).not.toBeNull()
    expect(CharacterRosterRepository.read(f.db).status).toBe('ready')
  })

  it('无效的 contextInclusion 值被拒绝且零写入', () => {
    const f = fixture()
    const req = f.request('bad-inclusion')
    ;(req.entries[0] as unknown as { contextInclusion: string }).contextInclusion = 'invalid'
    expect(() => commitAuthorCharacterRoster(f.db, req, scope, () => {})).toThrow('CHARACTER_ROSTER_CONTEXT_INCLUSION_INVALID')
    expect(normalizeCharacterContextInclusion(CharacterRosterRepository.read(f.db).entries[0]?.contextInclusion)).toBe('on_mention')
  })

  it('次级别名先晋升为主名、再改名退役后，仍作为历史主名被 selectActiveCast 匹配', () => {
    const f = fixture()
    const seedReq = f.request('promote-alias-seed')
    seedReq.entries[0]!.name = 'Alex'
    seedReq.entries[0]!.aliases = ['Old']
    commitAuthorCharacterRoster(f.db, seedReq, scope, () => {})

    const promoteReq = f.request('promote-alias-to-primary')
    promoteReq.entries[0]!.name = 'Old'
    promoteReq.entries[0]!.aliases = undefined
    commitAuthorCharacterRoster(f.db, promoteReq, scope, () => {})

    const renameReq = f.request('rename-promoted-primary-to-new')
    renameReq.entries[0]!.name = 'New'
    const finalSaved = commitAuthorCharacterRoster(f.db, renameReq, scope, () => {})

    const aliases = readActiveCharacterAliases(f.db)
    expect(aliases.some(alias => alias.name === 'Old' && !alias.sourceKey.startsWith('alias:'))).toBe(true)

    const selected = selectActiveCast({
      entries: finalSaved.snapshot.entries,
      explicitNames: ['Old'],
      historicalAliases: aliases,
    })
    expect(selected.map(entry => entry.characterId)).toEqual(['char-lin'])
  })
})
