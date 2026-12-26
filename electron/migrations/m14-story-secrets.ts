import type Database from 'better-sqlite3'
import type { MigrationImplementation, SchemaReader } from './registry'

export const M14_PROJECT_CORE_COLUMNS = Object.freeze(['story_secrets'] as const)

export const M14_STORY_SECRETS_SQL = `
ALTER TABLE project_core ADD COLUMN story_secrets TEXT NOT NULL DEFAULT '[]';
`

export function applyM14StorySecrets(db: Database.Database): void {
  if (!db.inTransaction) throw new Error('M14_MIGRATION_TRANSACTION_REQUIRED')
  const columns = db.prepare("PRAGMA table_info('project_core')").all() as Array<{ name: string }>
  if (!columns.some(column => column.name === 'story_secrets')) {
    db.exec(M14_STORY_SECRETS_SQL)
  }
}

export function createM14Migration(deps: { database(reader: SchemaReader): Database.Database; verifyKnownSchema(reader: SchemaReader): boolean }): MigrationImplementation {
  return { id: 'M14', from: 14, to: 15, owner: 'story-secrets',
    migrate: reader => applyM14StorySecrets(deps.database(reader)), verify: reader => deps.verifyKnownSchema(reader) }
}
