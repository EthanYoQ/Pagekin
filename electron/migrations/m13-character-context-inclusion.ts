import type Database from 'better-sqlite3'
import type { MigrationImplementation, SchemaReader } from './registry'

export const M13_CHARACTER_COLUMNS = Object.freeze(['context_inclusion'] as const)

export const M13_CHARACTER_CONTEXT_INCLUSION_SQL = `
ALTER TABLE characters ADD COLUMN context_inclusion TEXT NOT NULL DEFAULT 'on_mention' CHECK(context_inclusion IN ('always', 'on_mention', 'never'));
`

export function applyM13CharacterContextInclusion(db: Database.Database): void {
  if (!db.inTransaction) throw new Error('M13_MIGRATION_TRANSACTION_REQUIRED')
  db.exec(M13_CHARACTER_CONTEXT_INCLUSION_SQL)
}

export function createM13Migration(deps: { database(reader: SchemaReader): Database.Database; verifyKnownSchema(reader: SchemaReader): boolean }): MigrationImplementation {
  return { id: 'M13', from: 13, to: 14, owner: 'character-context-inclusion',
    migrate: reader => applyM13CharacterContextInclusion(deps.database(reader)), verify: reader => deps.verifyKnownSchema(reader) }
}
