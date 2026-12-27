import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getProjectDb } from '../../database'
import { ProjectCoreRepository } from '../project-core-repository'

vi.mock('../../database', () => ({
  getProjectDb: vi.fn(),
}))

beforeEach(() => {
  vi.mocked(getProjectDb).mockReturnValue(null)
})

describe('ProjectCoreRepository without an opened project DB', () => {
  it('throws when updating project core data', () => {
    expect(() => ProjectCoreRepository.update({ writingStyle: '冷峻紧凑' })).toThrow('PROJECT_NOT_OPEN')
  })
})

const expectedSynopsisSource = {
  synopsis: 'Original outline',
  premise: 'Premise v1',
  charactersArch: 'Characters v1',
  worldbuilding: 'World v1',
  genre: 'mystery',
  totalChapters: 80,
  wordsPerChapter: 2500,
  writingLanguage: 'zh-CN' as const,
  plotStructure: 'three_act',
  narrativePov: 'third_limited',
  globalGuidance: 'Keep the reveal private.',
}

describe('ProjectCoreRepository synopsis compare-and-set', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    db.exec(`
      CREATE TABLE project_core (
        id TEXT PRIMARY KEY,
        synopsis TEXT,
        premise TEXT,
        characters_arch TEXT,
        worldbuilding TEXT,
        genre TEXT,
        total_chapters INTEGER,
        words_per_chapter INTEGER,
        writing_language TEXT,
        plot_structure TEXT,
        narrative_pov TEXT,
        global_guidance TEXT,
        updated_at TEXT
      );
    `)
    db.prepare(`
      INSERT INTO project_core (
        id, synopsis, premise, characters_arch, worldbuilding, genre,
        total_chapters, words_per_chapter, writing_language, plot_structure,
        narrative_pov, global_guidance, updated_at
      ) VALUES ('main', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'before')
    `).run(
      expectedSynopsisSource.synopsis,
      expectedSynopsisSource.premise,
      expectedSynopsisSource.charactersArch,
      expectedSynopsisSource.worldbuilding,
      expectedSynopsisSource.genre,
      expectedSynopsisSource.totalChapters,
      expectedSynopsisSource.wordsPerChapter,
      expectedSynopsisSource.writingLanguage,
      expectedSynopsisSource.plotStructure,
      expectedSynopsisSource.narrativePov,
      expectedSynopsisSource.globalGuidance,
    )
    vi.mocked(getProjectDb).mockReturnValue(db)
  })

  afterEach(() => db.close())

  it('updates synopsis when the body and every prompt source still match exactly', () => {
    expect(ProjectCoreRepository.commitSynopsis({
      synopsis: 'Replacement outline',
      expected: expectedSynopsisSource,
    })).toBe(true)

    expect(db.prepare("SELECT synopsis FROM project_core WHERE id = 'main'").get())
      .toEqual({ synopsis: 'Replacement outline' })
  })

  it('does not treat unrelated updated_at churn as a source conflict', () => {
    db.prepare("UPDATE project_core SET updated_at = 'changed elsewhere' WHERE id = 'main'").run()

    expect(ProjectCoreRepository.commitSynopsis({
      synopsis: 'Replacement outline',
      expected: expectedSynopsisSource,
    })).toBe(true)
  })

  it.each([
    ['synopsis', 'Changed outline'],
    ['premise', 'Premise v2'],
    ['characters_arch', 'Characters v2'],
    ['worldbuilding', 'World v2'],
    ['genre', 'romance'],
    ['total_chapters', 81],
    ['words_per_chapter', 2600],
    ['writing_language', 'en-US'],
    ['plot_structure', 'multi_thread'],
    ['narrative_pov', 'first_person'],
    ['global_guidance', 'Reveal everything.'],
  ])('does not overwrite a synopsis after %s changes', (column, changedValue) => {
    db.prepare(`UPDATE project_core SET ${column} = ? WHERE id = 'main'`).run(changedValue)

    expect(ProjectCoreRepository.commitSynopsis({
      synopsis: 'Replacement outline',
      expected: expectedSynopsisSource,
    })).toBe(false)
    expect(db.prepare("SELECT synopsis FROM project_core WHERE id = 'main'").get())
      .not.toEqual({ synopsis: 'Replacement outline' })
  })

  it.each([null, ''])('accepts legacy writing_language=%j when the read model resolves it to zh-CN', (legacyValue) => {
    db.prepare("UPDATE project_core SET writing_language = ? WHERE id = 'main'").run(legacyValue)
    expect(ProjectCoreRepository.get()?.writingLanguage).toBe('zh-CN')

    expect(ProjectCoreRepository.commitSynopsis({
      synopsis: 'Replacement outline',
      expected: expectedSynopsisSource,
    })).toBe(true)
  })

  it.each([null, ''])('accepts legacy writing_language=%j in conditional ProjectCoreRepository.update CAS', (legacyValue) => {
    db.prepare("UPDATE project_core SET writing_language = ? WHERE id = 'main'").run(legacyValue)

    ProjectCoreRepository.update(
      { synopsis: 'Updated on legacy language' },
      db,
      { writingLanguage: 'zh-CN' },
    )
    expect(db.prepare("SELECT synopsis FROM project_core WHERE id = 'main'").get())
      .toEqual({ synopsis: 'Updated on legacy language' })

    db.prepare("UPDATE project_core SET writing_language = 'en-US' WHERE id = 'main'").run()
    expect(() => ProjectCoreRepository.update(
      { synopsis: 'Should conflict' },
      db,
      { writingLanguage: 'zh-CN' },
    )).toThrow('PROJECT_CORE_CONFLICT')
  })

  it('matches trailing newline whitespace identically in conditional update and rejects genuine divergence', () => {
    db.prepare("UPDATE project_core SET synopsis = ? WHERE id = 'main'").run('outline\n')

    ProjectCoreRepository.update(
      { synopsis: 'updated outline' },
      db,
      { synopsis: 'outline' },
    )
    expect(db.prepare("SELECT synopsis FROM project_core WHERE id = 'main'").get())
      .toEqual({ synopsis: 'updated outline' })

    expect(() => ProjectCoreRepository.update(
      { synopsis: 'stale overwrite' },
      db,
      { synopsis: 'outline' },
    )).toThrow('PROJECT_CORE_CONFLICT')
    expect(db.prepare("SELECT synopsis FROM project_core WHERE id = 'main'").get())
      .toEqual({ synopsis: 'updated outline' })
  })

  it('rejects null, non-plain-object, unknown, and read-only keys in expected preconditions fail-closed', () => {
    expect(() => ProjectCoreRepository.update({ synopsis: 'next' }, db, null as never))
      .toThrow('PROJECT_CORE_EXPECTED_INVALID')
    expect(() => ProjectCoreRepository.update({ synopsis: 'next' }, db, ['outline'] as never))
      .toThrow('PROJECT_CORE_EXPECTED_INVALID')
    expect(() => ProjectCoreRepository.update({ synopsis: 'next' }, db, 'outline' as never))
      .toThrow('PROJECT_CORE_EXPECTED_INVALID')
    expect(() => ProjectCoreRepository.update({ synopsis: 'next' }, db, new Date() as never))
      .toThrow('PROJECT_CORE_EXPECTED_INVALID')
    expect(() => ProjectCoreRepository.update({ synopsis: 'next' }, db, { unknownField: 'x' } as never))
      .toThrow('PROJECT_CORE_EXPECTED_INVALID')
    expect(() => ProjectCoreRepository.update({ synopsis: 'next' }, db, { charactersArch: 'Characters v1' }))
      .toThrow('PROJECT_CORE_EXPECTED_INVALID')
    expect(db.prepare("SELECT synopsis FROM project_core WHERE id = 'main'").get())
      .toEqual({ synopsis: 'Original outline' })
  })
})

describe('ProjectCoreRepository story secrets', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    db.exec(`
      CREATE TABLE project_core (
        id TEXT PRIMARY KEY,
        story_secrets TEXT,
        updated_at TEXT
      );
      INSERT INTO project_core (id, story_secrets, updated_at) VALUES ('main', '[]', 'before');
    `)
    vi.mocked(getProjectDb).mockReturnValue(db)
  })

  afterEach(() => db.close())

  it.each([null, '', '  ', '[]'])('treats empty persisted story_secrets=%j as an empty list', (raw) => {
    db.prepare("UPDATE project_core SET story_secrets = ? WHERE id = 'main'").run(raw)
    expect(ProjectCoreRepository.getStorySecrets(db)).toEqual([])
  })

  it.each([
    ['malformed JSON', '{not-json'],
    ['non-array JSON', '{"id":"sec-1"}'],
    ['invalid secret item', '[{"id":"","title":"坏数据","truth":"无效","visibility":"nobody","knownByCharacterIds":[],"revealChapter":null,"revealedInFinalizedChapter":null}]'],
    ['non-array knownByCharacterIds', '[{"id":"sec-1","title":"坏数据","truth":"无效","visibility":"selected","knownByCharacterIds":"char-1","revealChapter":null,"revealedInFinalizedChapter":null}]'],
    ['non-string entry in knownByCharacterIds', '[{"id":"sec-1","title":"坏数据","truth":"无效","visibility":"selected","knownByCharacterIds":["char-1",42],"revealChapter":null,"revealedInFinalizedChapter":null}]'],
    ['missing revealChapter', '[{"id":"sec-1","title":"坏数据","truth":"无效","visibility":"nobody","knownByCharacterIds":[],"revealedInFinalizedChapter":null}]'],
    ['empty-string revealedInFinalizedChapter', '[{"id":"sec-1","title":"坏数据","truth":"无效","visibility":"nobody","knownByCharacterIds":[],"revealChapter":null,"revealedInFinalizedChapter":""}]'],
  ])('throws STORY_SECRETS_INVALID on corrupt persisted story_secrets (%s)', (_label, raw) => {
    db.prepare("UPDATE project_core SET story_secrets = ? WHERE id = 'main'").run(raw)
    expect(() => ProjectCoreRepository.getStorySecrets(db)).toThrow('STORY_SECRETS_INVALID')
  })
})
