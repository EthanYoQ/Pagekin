import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'
import { initializeLegacyBaselineSchema } from '../baseline-schema'
import { CURRENT_DESKTOP_SCHEMA_VERSION, getDesktopMigrationRegistry } from '../desktop-registry'
import { applyM14StorySecrets } from '../m14-story-secrets'
import { migrateSchema } from '../runner'
import { SqliteSchemaAdapter } from '../sqlite-schema-adapter'
import { openProjectSqlite } from '../../services/sqlite-project-migration'
import { ProjectCoreRepository } from '../../repositories/project-core-repository'
import fieldPolicy from '../../services/portable-project-field-policy.json'
import type { StorySecret } from '../../../src/shared/story-secrets'

const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3')
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function schema14Book(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm14-'))
  roots.push(root)
  const file = path.join(root, 'project.db')
  const db = new Database(file)
  try {
    db.pragma('foreign_keys=ON')
    db.transaction(() => initializeLegacyBaselineSchema(db))()
    migrateSchema(new SqliteSchemaAdapter(db), getDesktopMigrationRegistry(), 14)
    db.prepare("INSERT INTO project_core(id,project_name,writing_language) VALUES('main','合成','zh-CN')").run()
    return file
  } finally { db.close() }
}

describe('M14 story_secrets column', () => {
  it('upgrades a schema 14 book on open to schema 15, defaults story_secrets to [], and supports round-trip persistence', () => {
    const file = schema14Book()

    openProjectSqlite({ databasePath: file })

    const after = new Database(file)
    try {
      expect(CURRENT_DESKTOP_SCHEMA_VERSION).toBe(15)
      expect(after.pragma('user_version', { simple: true })).toBe(15)
      expect(after.prepare("SELECT story_secrets FROM project_core WHERE id='main'").pluck().get()).toBe('[]')
      expect(ProjectCoreRepository.getStorySecrets(after)).toEqual([])

      const secrets: StorySecret[] = [{
        id: 'sec-1',
        title: '沈舟是内鬼',
        truth: '沈舟早已把北塔密钥交给黑潮会。',
        visibility: 'selected',
        knownByCharacterIds: ['c-shen'],
        revealChapter: 12,
        revealedInFinalizedChapter: null,
      }]
      expect(ProjectCoreRepository.setStorySecrets(secrets, after)).toEqual(secrets)
      expect(ProjectCoreRepository.getStorySecrets(after)).toEqual(secrets)

      after.transaction(() => applyM14StorySecrets(after))()
      expect(ProjectCoreRepository.getStorySecrets(after)).toEqual(secrets)
    } finally { after.close() }
  })

  it('registers project_core.story_secrets in portable-project-field-policy.json', () => {
    expect((fieldPolicy as Record<string, unknown>).schemaVersion).toBe(15)
    expect((fieldPolicy as Record<string, unknown>).m14Fields).toEqual(['project_core.story_secrets'])
  })
})
