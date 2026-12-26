import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'
import { initializeLegacyBaselineSchema } from '../baseline-schema'
import { CURRENT_DESKTOP_SCHEMA_VERSION, getDesktopMigrationRegistry } from '../desktop-registry'
import { migrateSchema } from '../runner'
import { SqliteSchemaAdapter } from '../sqlite-schema-adapter'
import { openProjectSqlite } from '../../services/sqlite-project-migration'
import { CharacterRosterRepository } from '../../repositories/character-roster-repository'
import { commitAuthorCharacterRoster } from '../../services/character-roster-author'
import fieldPolicy from '../../services/portable-project-field-policy.json'

const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
const roots: string[] = []
const LEGACY_SCHEMA13_PAYLOAD = JSON.stringify([{
  name: '林舟',
  role: 'protagonist',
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
}])
const LEGACY_SCHEMA13_FACT_HASH = 'ab31d3b50f697d55a77cad3799c54ee7991fe37fa8e5e1a56ce1218b0032af8a'
const LEGACY_SCHEMA13_PROJECTION = '# 角色图谱\n\n## 主角：林舟'

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function schema13Book(): { file: string; factHashBefore: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm13-'))
  roots.push(root)
  const file = path.join(root, 'project.db')
  const db = new Database(file)
  try {
    db.pragma('foreign_keys=ON')
    db.transaction(() => initializeLegacyBaselineSchema(db))()
    migrateSchema(new SqliteSchemaAdapter(db), getDesktopMigrationRegistry(), 13)
    const projectionHash = createHash('sha256').update(LEGACY_SCHEMA13_PROJECTION, 'utf8').digest('hex')
    const factHashBefore = createHash('sha256').update(LEGACY_SCHEMA13_PAYLOAD, 'utf8').digest('hex')
    expect(factHashBefore).toBe(LEGACY_SCHEMA13_FACT_HASH)
    db.prepare("INSERT INTO project_core(id,project_name,writing_language,characters_arch) VALUES('main','合成','zh-CN',?)")
      .run(LEGACY_SCHEMA13_PROJECTION)
    db.prepare('INSERT INTO characters(character_id,name,role) VALUES(?,?,?)').run('c-lin', '林舟', 'protagonist')
    db.prepare('INSERT INTO character_aliases VALUES(?,?,?,?,NULL)').run('c-lin', '林舟', 'seed', 0)
    db.prepare('INSERT INTO character_aliases VALUES(?,?,?,?,NULL)').run('c-lin', '青霜剑客', 'alias:import', 0)
    db.prepare("UPDATE character_roster_meta SET revision=1,migration_state='ready',projection_hash=?,fact_hash=? WHERE id='main'")
      .run(projectionHash, factHashBefore)
    return { file, factHashBefore }
  } finally { db.close() }
}

describe('M13 character context_inclusion column', () => {
  it('upgrades a schema 13 book on open to schema 14, defaults context_inclusion to on_mention, and keeps character_roster_meta.fact_hash ready', () => {
    const { file, factHashBefore } = schema13Book()

    openProjectSqlite({ databasePath: file })

    const after = new Database(file)
    try {
      expect(CURRENT_DESKTOP_SCHEMA_VERSION).toBe(14)
      expect(after.pragma('user_version', { simple: true })).toBe(14)
      expect(after.prepare("SELECT context_inclusion FROM characters WHERE character_id='c-lin'").pluck().get()).toBe('on_mention')
      const roster = CharacterRosterRepository.read(after)
      expect(roster.status).toBe('ready')
      expect(roster.nameOnlyFactHash).toBe(factHashBefore)
      expect(roster.factHash).not.toBe(factHashBefore)
      expect(roster.entries[0]?.aliases).toEqual(['青霜剑客'])
      expect(() => after.prepare("UPDATE characters SET context_inclusion='invalid' WHERE character_id='c-lin'").run())
        .toThrow(/CHECK constraint failed/)

      const saved = commitAuthorCharacterRoster(after, {
        operationId: 'm13-post-upgrade-save',
        schemaVersion: 1,
        intent: 'manual_edit',
        expectedRevision: roster.revision,
        expectedIdentityRevision: roster.identityRevision!,
        entries: roster.entries.map(entry => ({ ...entry, contextInclusion: 'always' })),
      }, { projectId: 'm13-book', epoch: 'epoch-1' }, () => {})
      expect(saved.snapshot.status).toBe('ready')
      expect(saved.snapshot.entries[0]?.contextInclusion).toBe('always')
      expect(saved.snapshot.entries[0]?.aliases).toEqual(['青霜剑客'])
    } finally { after.close() }
  })

  it('registers characters.context_inclusion in portable-project-field-policy.json', () => {
    expect((fieldPolicy as Record<string, unknown>).schemaVersion).toBe(14)
    expect((fieldPolicy as Record<string, unknown>).m13Fields).toEqual(['characters.context_inclusion'])
  })
})
