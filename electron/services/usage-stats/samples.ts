import fs from 'node:fs'
import path from 'node:path'
import type BetterSqlite3 from 'better-sqlite3'
import { parseJsonOrUndefined } from '../../../src/shared/ignore-failure'
import type { GlobalConfig } from '../../../src/shared/ipc-channels'
import { isGenerationModel, parseStageModelIds } from '../../../src/shared/model-stage-routing'
import { CANONICAL_PROJECT_DIRECTORY } from '../../../src/shared/project-format'
import { isLocalModelEndpoint } from '../../../src/shared/provider-presets'
import { parseWritingSkillId } from '../../../src/shared/writing-skills'
import { IMPORTED_FINALIZATION_PREFIX } from '../../repositories/finalized-draft-import-repository'
import { createSecureFileCapability, windowsSafeFileSystem } from '../../security/windows-safe-file-system'
import {
  DEFAULT_GLOBAL_CONFIG,
  GLOBAL_CONFIG_PATH,
  isGlobalConfigRecord,
  MODELS_CONFIG_PATH,
  readJsonFile,
  RECENT_PROJECTS_PATH,
  tryReadJsonFile,
  VELA_HOME,
} from '../../utils/config-utils'
import { normalizeModelProfiles, type StoredModelProfile } from '../../utils/model-profiles'
import { readInstalledWritingSkillBundleSnapshotSync } from '../writing-skill-package'
import type { UsageStatsChoice } from './service'
import { maxWritingSkillTier, type Possession, type UsageProfile, type WorkMode, type WritingSkillTier } from './state'

export function storedChoice(): UsageStatsChoice {
  const config = tryReadJsonFile<unknown>(GLOBAL_CONFIG_PATH)
  if (config.status === 'missing') return 'unasked'
  if (config.status === 'error' || !isGlobalConfigRecord(config.value)) return 'unavailable'
  return config.value.usageStats ?? 'unasked'
}

const generationModels = () =>
  normalizeModelProfiles(readJsonFile<StoredModelProfile[]>(MODELS_CONFIG_PATH, [])).filter(isGenerationModel)

function modelEndpoint(): UsageProfile['modelEndpoint'] {
  const local = new Set(generationModels().map(isLocalModelEndpoint))
  if (local.size === 2) return 'both'
  return local.size === 0 ? 'none' : local.has(true) ? 'local' : 'cloud'
}

function globalFolderHas(folder: string, matches: (entry: fs.Dirent) => boolean): boolean {
  const directory = path.join(VELA_HOME, folder)
  return fs.existsSync(directory) && fs.readdirSync(directory, { withFileTypes: true }).some(matches)
}

function inspectInstalledSkillsDirectoryTier(directory: string): WritingSkillTier {
  if (!fs.existsSync(directory)) return 'none'
  let tier: WritingSkillTier = 'none'
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
    const snapshot = readInstalledWritingSkillBundleSnapshotSync(path.join(directory, entry.name))
    if (snapshot.bundle.status === 'intact' && snapshot.bundle.files.length > 0) return 'custom_bundle'
    tier = maxWritingSkillTier(tier, 'custom_single')
  }
  return tier
}

export function currentSettings(): Pick<UsageProfile, 'modelEndpoint' | 'has' | 'writingSkillTier'> {
  const config = readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
  const has: Possession[] = []
  if (Object.keys(parseStageModelIds(config.stageModelIds)).length > 0) has.push('hasStageModels')
  if (globalFolderHas('prompts', entry => entry.isFile() && entry.name.endsWith('.json'))) has.push('hasCustomPrompts')
  const writingSkillTier = inspectInstalledSkillsDirectoryTier(path.join(VELA_HOME, 'skills'))
  if (writingSkillTier !== 'none') has.push('hasWritingSkills')
  return { modelEndpoint: modelEndpoint(), has, writingSkillTier }
}

export function startsFromScratch(): boolean {
  const models = tryReadJsonFile<StoredModelProfile[]>(MODELS_CONFIG_PATH)
  const recent = tryReadJsonFile<unknown[]>(RECENT_PROJECTS_PATH)
  if (models.status === 'error' || recent.status === 'error') return false
  return generationModels().length === 0 && (recent.status === 'missing' || recent.value.length === 0)
}

export function sampleWork(database: BetterSqlite3.Database): {
  has: Possession[]
  finalizedChapters: number
  finalizedChars: number
  workModes: WorkMode[]
} {
  const found = (sql: string) => database.prepare(sql).get() !== undefined
  const has: Possession[] = []
  if (found("SELECT 1 FROM project_core WHERE TRIM(COALESCE(premise, '') || COALESCE(worldbuilding, '') || COALESCE(characters_arch, '') || COALESCE(synopsis, '')) <> ''")) has.push('hasArchitecture')
  if (found('SELECT 1 FROM blueprints LIMIT 1')) has.push('hasBlueprint')
  const hasImitation = found("SELECT 1 FROM import_runs WHERE purpose = 'reference' LIMIT 1")
  if (hasImitation) has.push('hasImitation')
  const hasImportedManuscript = found("SELECT 1 FROM import_runs WHERE purpose = 'author-manuscript' LIMIT 1")
    || found('SELECT 1 FROM finalized_draft_import_operations LIMIT 1')
  if (hasImportedManuscript) has.push('hasImportedManuscript')
  const { chapters } = database.prepare(`
    SELECT COUNT(DISTINCT chapter_number) AS chapters FROM drafts WHERE status = 'finalized' AND NOT EXISTS (
      SELECT 1 FROM finalization_outbox_all published
      WHERE published.draft_id = drafts.id AND published.finalization_id LIKE ? || '%'
    )
  `).get(IMPORTED_FINALIZATION_PREFIX) as { chapters: number }
  const { chars } = database.prepare(`
    SELECT COALESCE(SUM(MAX(0, COALESCE(word_count, 0))), 0) AS chars FROM drafts WHERE status = 'finalized'
  `).get() as { chars: number }
  const workModes: WorkMode[] = []
  if (hasImitation) workModes.push('imitation')
  if (hasImportedManuscript) workModes.push('manuscript_continuation')
  if (workModes.length === 0) workModes.push('original')
  return { has, finalizedChapters: chapters, finalizedChars: chars, workModes }
}

export async function sampleWorkCustomization(projectRoot: string): Promise<{
  has: Possession[]
  writingSkillTier: WritingSkillTier
}> {
  const at = (name: string) => createSecureFileCapability(projectRoot, path.join(projectRoot, CANONICAL_PROJECT_DIRECTORY, name))
  const has: Possession[] = []
  let writingSkillTier: WritingSkillTier = 'none'
  if (await windowsSafeFileSystem.exists(at('prompts'))) {
    for (const { name, isDirectory } of await windowsSafeFileSystem.listDirectory(at('prompts'))) {
      if (isDirectory || !name.endsWith('.json') || !(await windowsSafeFileSystem.readText(at(`prompts/${name}`))).trim()) continue
      has.push('hasCustomPrompts')
      break
    }
  }
  if (await windowsSafeFileSystem.exists(at('skills'))) {
    for (const { name, isDirectory } of await windowsSafeFileSystem.listDirectory(at('skills'))) {
      if (!isDirectory || name.startsWith('.')) continue
      const snapshot = readInstalledWritingSkillBundleSnapshotSync(path.join(projectRoot, CANONICAL_PROJECT_DIRECTORY, 'skills', name))
      const tier: WritingSkillTier = snapshot.bundle.status === 'intact' && snapshot.bundle.files.length > 0 ? 'custom_bundle' : 'custom_single'
      writingSkillTier = maxWritingSkillTier(writingSkillTier, tier)
    }
  }
  if (await windowsSafeFileSystem.exists(at('writing-skills.json'))) {
    const file = parseJsonOrUndefined(await windowsSafeFileSystem.readText(at('writing-skills.json')), '写作 Skill 绑定读不出') as { bindings?: Record<string, unknown> } | undefined
    const boundIds = Object.values(file?.bindings ?? {}).filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    if (boundIds.length > 0) {
      has.push('hasWritingSkills')
      for (const skillId of boundIds) {
        const parsed = parseWritingSkillId(skillId)
        if (!parsed) continue
        if (parsed.source === 'builtin') {
          writingSkillTier = maxWritingSkillTier(writingSkillTier, 'builtin_only')
        } else {
          const baseRoot = parsed.source === 'user' ? path.join(VELA_HOME, 'skills') : path.join(projectRoot, CANONICAL_PROJECT_DIRECTORY, 'skills')
          const snapshot = readInstalledWritingSkillBundleSnapshotSync(path.join(baseRoot, parsed.name))
          const tier: WritingSkillTier = snapshot.bundle.status === 'intact' && snapshot.bundle.files.length > 0 ? 'custom_bundle' : 'custom_single'
          writingSkillTier = maxWritingSkillTier(writingSkillTier, tier)
        }
      }
    }
  }
  if (writingSkillTier !== 'none' && !has.includes('hasWritingSkills')) has.push('hasWritingSkills')
  return { has, writingSkillTier }
}
