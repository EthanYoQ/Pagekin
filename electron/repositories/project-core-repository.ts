import { getProjectDb } from '../database'
import { CREATIVE_STRATEGIES, type CreativeStrategy } from '../../src/shared/reasoning-types'
import {
    DEFAULT_WRITING_LANGUAGE,
    resolveWritingLanguage,
    type WritingLanguage,
} from '../../src/shared/writing-language'
import { resolveNarrativeThreadDormantThreshold } from '../../src/shared/narrative-thread'
import { parseAiSources, type AiSources } from '../../src/shared/novel-config-ai-sources'
import { validateStorySecrets, type StorySecret } from '../../src/shared/story-secrets'

export interface ProjectCoreRow {
    id: string
    project_name: string
    genre: string
    sub_genre: string
    target_audience: string
    total_chapters: number
    words_per_chapter: number
    writing_language: string
    creative_strategy: string
    narrative_thread_dormant_threshold: number
    plot_structure: string
    narrative_pov: string
    writing_style: string
    reference_works: string
    global_guidance: string
    golden_finger: string
    core_outline: string
    world_setting: string
    protagonist_profile: string
    premise: string
    worldbuilding: string
    characters_arch: string
    synopsis: string
    character_states: string
    created_at: string
    updated_at: string
}

export interface ProjectCoreData {
    projectName: string
    genre: string
    subGenre: string
    targetAudience: string
    totalChapters: number
    wordsPerChapter: number
    writingLanguage: WritingLanguage
    creativeStrategy: CreativeStrategy
    narrativeThreadDormantChapterThreshold: number
    plotStructure: string
    narrativePov: string
    writingStyle: string
    referenceWorks: string
    globalGuidance: string
    goldenFinger: string
    coreOutline: string
    worldSetting: string
    protagonistProfile: string
    premise: string
    worldbuilding: string
    charactersArch: string
    synopsis: string
    characterStates: string
}

export type ProjectCoreSynopsisExpected = Pick<ProjectCoreData,
    | 'synopsis'
    | 'premise'
    | 'charactersArch'
    | 'worldbuilding'
    | 'genre'
    | 'totalChapters'
    | 'wordsPerChapter'
    | 'writingLanguage'
    | 'plotStructure'
    | 'narrativePov'
    | 'globalGuidance'
>

export interface ProjectCoreSynopsisCommitRequest {
    synopsis: string
    expected: ProjectCoreSynopsisExpected
    generationRunHandle?: import('../../src/services/generation/generation-runtime').MainGenerationRunHandle
    authorRecovery?: import('../../src/shared/plot-outline-contract').PlotOutlineAuthorEdit
}

function rowToData(row: ProjectCoreRow): ProjectCoreData {
    return {
        projectName: row.project_name,
        genre: row.genre,
        subGenre: row.sub_genre,
        targetAudience: row.target_audience,
        totalChapters: row.total_chapters,
        wordsPerChapter: row.words_per_chapter,
        writingLanguage: resolveWritingLanguage(row.writing_language),
        creativeStrategy: (
            CREATIVE_STRATEGIES.includes(row.creative_strategy as CreativeStrategy)
                ? row.creative_strategy
                : 'auto'
        ) as CreativeStrategy,
        narrativeThreadDormantChapterThreshold: resolveNarrativeThreadDormantThreshold(
            row.narrative_thread_dormant_threshold,
        ),
        plotStructure: row.plot_structure,
        narrativePov: row.narrative_pov,
        writingStyle: row.writing_style,
        referenceWorks: row.reference_works,
        globalGuidance: row.global_guidance,
        goldenFinger: row.golden_finger,
        coreOutline: row.core_outline,
        worldSetting: row.world_setting,
        protagonistProfile: row.protagonist_profile,
        premise: row.premise,
        worldbuilding: row.worldbuilding,
        charactersArch: row.characters_arch,
        synopsis: row.synopsis,
        characterStates: row.character_states,
    }
}

export class ProjectCoreRepository {
    static get(db = getProjectDb()): ProjectCoreData | null {
        if (!db) return null

        const row = db.prepare(
            'SELECT * FROM project_core WHERE id = ?'
        ).get('main') as ProjectCoreRow | undefined

        return row ? rowToData(row) : null
    }

    static getAiSources(db = getProjectDb()): AiSources {
        if (!db) return {}
        const row = db.prepare("SELECT ai_sources FROM project_core WHERE id = 'main'").get() as { ai_sources: string } | undefined
        return parseAiSources(row?.ai_sources)
    }

    static setAiSources(sources: AiSources, db = getProjectDb()): void {
        if (!db) throw new Error('PROJECT_NOT_OPEN')
        db.prepare("UPDATE project_core SET ai_sources = ? WHERE id = 'main'").run(JSON.stringify(parseAiSources(sources)))
    }

    static getStorySecrets(db = getProjectDb()): StorySecret[] {
        if (!db) return []
        const row = db.prepare("SELECT story_secrets FROM project_core WHERE id = 'main'").get() as { story_secrets: unknown } | undefined
        const raw = row?.story_secrets
        if (raw === null || raw === undefined) return []
        if (typeof raw !== 'string') throw new Error('STORY_SECRETS_INVALID')
        const trimmed = raw.trim()
        if (trimmed === '' || trimmed === '[]') return []
        let parsed: unknown
        try {
            parsed = JSON.parse(trimmed)
        } catch {
            throw new Error('STORY_SECRETS_INVALID')
        }
        return validateStorySecrets(parsed)
    }

    static setStorySecrets(secrets: readonly StorySecret[], db = getProjectDb()): StorySecret[] {
        if (!db) throw new Error('PROJECT_NOT_OPEN')
        const validated = validateStorySecrets(secrets)
        db.prepare("UPDATE project_core SET story_secrets = ?, updated_at = datetime('now') WHERE id = 'main'")
            .run(JSON.stringify(validated))
        return validated
    }

    static init(
        projectName: string,
        writingLanguage: WritingLanguage = DEFAULT_WRITING_LANGUAGE,
    ): void {
        const db = getProjectDb()
        if (!db) return

        db.prepare(`
      INSERT OR IGNORE INTO project_core (id, project_name, writing_language)
      VALUES ('main', ?, ?)
    `).run(projectName, writingLanguage)
    }

    static update(data: Partial<ProjectCoreData>, db = getProjectDb()): void {
        if (!db) throw new Error('PROJECT_NOT_OPEN')
        if (Object.hasOwn(data, 'charactersArch')) {
            throw new Error('PROJECT_CORE_CHARACTERS_ARCH_READ_ONLY')
        }

        const fieldMap: Record<string, string> = {
            projectName: 'project_name',
            genre: 'genre',
            subGenre: 'sub_genre',
            targetAudience: 'target_audience',
            totalChapters: 'total_chapters',
            wordsPerChapter: 'words_per_chapter',
            writingLanguage: 'writing_language',
            creativeStrategy: 'creative_strategy',
            narrativeThreadDormantChapterThreshold: 'narrative_thread_dormant_threshold',
            plotStructure: 'plot_structure',
            narrativePov: 'narrative_pov',
            writingStyle: 'writing_style',
            referenceWorks: 'reference_works',
            globalGuidance: 'global_guidance',
            goldenFinger: 'golden_finger',
            coreOutline: 'core_outline',
            worldSetting: 'world_setting',
            protagonistProfile: 'protagonist_profile',
            premise: 'premise',
            worldbuilding: 'worldbuilding',
            synopsis: 'synopsis',
            characterStates: 'character_states',
        }

        const setClauses: string[] = []
        const values: unknown[] = []

        for (const [camel, col] of Object.entries(fieldMap)) {
            if (camel in data) {
                setClauses.push(`${col} = ?`)
                const value = (data as Record<string, unknown>)[camel]
                values.push(camel === 'narrativeThreadDormantChapterThreshold'
                    ? resolveNarrativeThreadDormantThreshold(value)
                    : value)
            }
        }

        if (setClauses.length === 0) return

        setClauses.push("updated_at = datetime('now')")
        values.push('main')

        db.prepare(`
      UPDATE project_core SET ${setClauses.join(', ')} WHERE id = ?
    `).run(...values)
    }

    static updateConditional(
        patch: Partial<ProjectCoreData>,
        expected: Partial<ProjectCoreData>,
        db = getProjectDb(),
    ): boolean {
        if (!db) throw new Error('PROJECT_NOT_OPEN')
        if (Object.hasOwn(patch, 'charactersArch')) {
            throw new Error('PROJECT_CORE_CHARACTERS_ARCH_READ_ONLY')
        }

        const fieldMap: Record<string, string> = {
            projectName: 'project_name',
            genre: 'genre',
            subGenre: 'sub_genre',
            targetAudience: 'target_audience',
            totalChapters: 'total_chapters',
            wordsPerChapter: 'words_per_chapter',
            writingLanguage: 'writing_language',
            creativeStrategy: 'creative_strategy',
            narrativeThreadDormantChapterThreshold: 'narrative_thread_dormant_threshold',
            plotStructure: 'plot_structure',
            narrativePov: 'narrative_pov',
            writingStyle: 'writing_style',
            referenceWorks: 'reference_works',
            globalGuidance: 'global_guidance',
            goldenFinger: 'golden_finger',
            coreOutline: 'core_outline',
            worldSetting: 'world_setting',
            protagonistProfile: 'protagonist_profile',
            premise: 'premise',
            worldbuilding: 'worldbuilding',
            synopsis: 'synopsis',
            characterStates: 'character_states',
        }

        const setClauses: string[] = []
        const setValues: unknown[] = []
        const whereClauses: string[] = ["id = 'main'"]
        const whereValues: unknown[] = []

        for (const [camel, col] of Object.entries(fieldMap)) {
            if (!(camel in patch)) continue
            if (!(camel in expected)) throw new Error('PROJECT_CORE_EXPECTED_VALUE_REQUIRED')
            setClauses.push(`${col} = ?`)
            const patchValue = (patch as Record<string, unknown>)[camel]
            setValues.push(camel === 'narrativeThreadDormantChapterThreshold'
                ? resolveNarrativeThreadDormantThreshold(patchValue)
                : patchValue)

            const expectedValue = (expected as Record<string, unknown>)[camel]
            if (typeof expectedValue === 'string') {
                whereClauses.push(`TRIM(COALESCE(${col}, '')) = ?`)
                whereValues.push(expectedValue.trim())
            } else {
                whereClauses.push(`${col} = ?`)
                whereValues.push(expectedValue)
            }
        }

        if (setClauses.length === 0) return true
        setClauses.push("updated_at = datetime('now')")

        const result = db.prepare(`
          UPDATE project_core
          SET ${setClauses.join(', ')}
          WHERE ${whereClauses.join(' AND ')}
        `).run(...setValues, ...whereValues)
        return result.changes === 1
    }

    static commitSynopsis(request: ProjectCoreSynopsisCommitRequest, db = getProjectDb()): boolean {
        if (!db) throw new Error('PROJECT_NOT_OPEN')
        const { expected } = request
        const result = db.prepare(`
          UPDATE project_core
          SET synopsis = ?, updated_at = datetime('now')
          WHERE id = 'main'
            AND synopsis = ?
            AND premise = ?
            AND characters_arch = ?
            AND worldbuilding = ?
            AND genre = ?
            AND total_chapters = ?
            AND words_per_chapter = ?
            AND CASE WHEN writing_language = 'en-US' THEN 'en-US' ELSE 'zh-CN' END = ?
            AND plot_structure = ?
            AND narrative_pov = ?
            AND global_guidance = ?
        `).run(
            request.synopsis,
            expected.synopsis,
            expected.premise,
            expected.charactersArch,
            expected.worldbuilding,
            expected.genre,
            expected.totalChapters,
            expected.wordsPerChapter,
            expected.writingLanguage,
            expected.plotStructure,
            expected.narrativePov,
            expected.globalGuidance,
        )
        return result.changes === 1
    }

    static resetCreativeFields(): void {
        ProjectCoreRepository.update({
            writingStyle: '',
            referenceWorks: '',
            globalGuidance: '',
            goldenFinger: '',
            coreOutline: '',
            worldSetting: '',
            protagonistProfile: '',
            premise: '',
            worldbuilding: '',
            synopsis: '',
            characterStates: '',
        })
    }
}
