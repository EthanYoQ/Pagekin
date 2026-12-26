import fs from 'node:fs'
import path from 'node:path'
import type BetterSqlite3 from 'better-sqlite3'
import { parseJsonOrUndefined } from '../../../src/shared/ignore-failure'
import type { GlobalConfig } from '../../../src/shared/ipc-channels'
import { isGenerationModel, parseStageModelIds } from '../../../src/shared/model-stage-routing'
import { CANONICAL_PROJECT_DIRECTORY } from '../../../src/shared/project-format'
import { isLocalModelEndpoint } from '../../../src/shared/provider-presets'
import {
  MAX_WRITING_SKILL_BYTES,
  parseWritingSkillBundleManifest,
  parseWritingSkillId,
  WRITING_SKILL_BUNDLE_MANIFEST,
} from '../../../src/shared/writing-skills'
import { IMPORTED_FINALIZATION_PREFIX } from '../../repositories/finalized-draft-import-repository'
import { createSecureFileCapability, windowsSafeFileSystem, type SecureFileCapability } from '../../security/windows-safe-file-system'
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

const USER_SKILLS_TIER_CACHE_TTL_MS = 5_000

interface UserSkillsTierCache {
  directory: string
  mtimeMs: number
  ctimeMs: number
  ino: number
  checkedAt: number
  tier: WritingSkillTier
}

let userSkillsTierCache: UserSkillsTierCache | null = null

function globalFolderHas(folder: string, matches: (entry: fs.Dirent) => boolean): boolean {
  const directory = path.join(VELA_HOME, folder)
  try {
    return fs.existsSync(directory) && fs.readdirSync(directory, { withFileTypes: true }).some(matches)
  } catch {
    return false
  }
}

function classifySkillManifestTier(manifestText: string | null): WritingSkillTier {
  if (manifestText === null) return 'custom_single'
  const entries = parseWritingSkillBundleManifest(manifestText)
  if (!entries) return 'none'
  return entries.length > 0 ? 'custom_bundle' : 'custom_single'
}

function inspectUserSkillDirTier(skillDir: string): WritingSkillTier {
  try {
    const dirInfo = fs.lstatSync(skillDir)
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return 'none'
    const skillInfo = fs.lstatSync(path.join(skillDir, 'SKILL.md'))
    if (skillInfo.isSymbolicLink() || !skillInfo.isFile()) return 'none'
  } catch {
    return 'none'
  }
  const manifestPath = path.join(skillDir, WRITING_SKILL_BUNDLE_MANIFEST)
  try {
    const manifestInfo = fs.lstatSync(manifestPath)
    if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile() || manifestInfo.size > MAX_WRITING_SKILL_BYTES) return 'none'
    return classifySkillManifestTier(fs.readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'custom_single' : 'none'
  }
}

function inspectInstalledUserSkillsTier(directory: string): WritingSkillTier {
  try {
    const dirStat = fs.statSync(directory)
    if (!dirStat.isDirectory()) {
      userSkillsTierCache = null
      return 'none'
    }
    const now = Date.now()
    if (
      userSkillsTierCache
      && userSkillsTierCache.directory === directory
      && userSkillsTierCache.mtimeMs === dirStat.mtimeMs
      && userSkillsTierCache.ctimeMs === dirStat.ctimeMs
      && userSkillsTierCache.ino === dirStat.ino
      && now >= userSkillsTierCache.checkedAt
      && now - userSkillsTierCache.checkedAt < USER_SKILLS_TIER_CACHE_TTL_MS
    ) {
      return userSkillsTierCache.tier
    }
    let tier: WritingSkillTier = 'none'
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
      tier = maxWritingSkillTier(tier, inspectUserSkillDirTier(path.join(directory, entry.name)))
      if (tier === 'custom_bundle') break
    }
    userSkillsTierCache = {
      directory,
      mtimeMs: dirStat.mtimeMs,
      ctimeMs: dirStat.ctimeMs,
      ino: dirStat.ino,
      checkedAt: now,
      tier,
    }
    return tier
  } catch {
    userSkillsTierCache = null
    return 'none'
  }
}

async function inspectProjectSkillDirTier(
  at: (relativePath: string) => SecureFileCapability,
  name: string,
): Promise<WritingSkillTier> {
  try {
    const entries = await windowsSafeFileSystem.listDirectory(at(`skills/${name}`))
    const skillEntry = entries.find(entry => !entry.isDirectory && entry.name === 'SKILL.md')
    if (!skillEntry || !(await windowsSafeFileSystem.exists(at(`skills/${name}/SKILL.md`)))) return 'none'
    const manifestEntry = entries.find(entry => entry.name === WRITING_SKILL_BUNDLE_MANIFEST)
    if (!manifestEntry) return 'custom_single'
    if (manifestEntry.isDirectory) return 'none'
    const manifestText = await windowsSafeFileSystem.readText(
      at(`skills/${name}/${WRITING_SKILL_BUNDLE_MANIFEST}`),
      MAX_WRITING_SKILL_BYTES,
    )
    return classifySkillManifestTier(manifestText)
  } catch {
    return 'none'
  }
}

export function currentSettings(): Pick<UsageProfile, 'modelEndpoint' | 'has' | 'writingSkillTier'> {
  const config = readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
  const has: Possession[] = []
  if (Object.keys(parseStageModelIds(config.stageModelIds)).length > 0) has.push('hasStageModels')
  if (globalFolderHas('prompts', entry => entry.isFile() && entry.name.endsWith('.json'))) has.push('hasCustomPrompts')
  const writingSkillTier = inspectInstalledUserSkillsTier(path.join(VELA_HOME, 'skills'))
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
  const hasArchitecture = found("SELECT 1 FROM project_core WHERE TRIM(COALESCE(premise, '') || COALESCE(worldbuilding, '') || COALESCE(characters_arch, '') || COALESCE(synopsis, '')) <> ''")
  if (hasArchitecture) has.push('hasArchitecture')
  const hasBlueprint = found('SELECT 1 FROM blueprints LIMIT 1')
  if (hasBlueprint) has.push('hasBlueprint')
  const hasImitation = found("SELECT 1 FROM import_runs WHERE purpose = 'reference' LIMIT 1")
  if (hasImitation) has.push('hasImitation')
  const hasImportedManuscript = found("SELECT 1 FROM import_runs WHERE purpose = 'author-manuscript' LIMIT 1")
    || found('SELECT 1 FROM finalized_draft_import_operations LIMIT 1')
  if (hasImportedManuscript) has.push('hasImportedManuscript')
  const { chapters, chars } = database.prepare(`
    WITH authoritative AS (
      SELECT chapter_number, MAX(0, COALESCE(word_count, 0)) AS chars,
             ROW_NUMBER() OVER (PARTITION BY chapter_number ORDER BY version DESC, id DESC) AS rank
      FROM drafts
      WHERE status = 'finalized'
        AND NOT EXISTS (
          SELECT 1 FROM finalization_outbox_all published
          WHERE published.draft_id = drafts.id AND published.finalization_id LIKE ? || '%'
        )
    )
    SELECT COUNT(*) AS chapters, COALESCE(SUM(chars), 0) AS chars
    FROM authoritative
    WHERE rank = 1
  `).get(IMPORTED_FINALIZATION_PREFIX) as { chapters: number; chars: number }
  const workModes: WorkMode[] = []
  if (hasImitation) workModes.push('imitation')
  if (hasImportedManuscript) workModes.push('manuscript_continuation')
  if (workModes.length === 0 && (hasArchitecture || hasBlueprint || found('SELECT 1 FROM drafts LIMIT 1'))) {
    workModes.push('original')
  }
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
      writingSkillTier = maxWritingSkillTier(writingSkillTier, await inspectProjectSkillDirTier(at, name))
      if (writingSkillTier === 'custom_bundle') break
    }
  }
  if (writingSkillTier !== 'custom_bundle' && await windowsSafeFileSystem.exists(at('writing-skills.json'))) {
    const file = parseJsonOrUndefined(await windowsSafeFileSystem.readText(at('writing-skills.json')), '写作 Skill 绑定读不出') as { bindings?: Record<string, unknown> } | undefined
    const boundIds = Object.values(file?.bindings ?? {}).filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    const checkedUserSkills = new Set<string>()
    for (const skillId of boundIds) {
      const parsed = parseWritingSkillId(skillId)
      if (!parsed) continue
      if (parsed.source === 'builtin') {
        writingSkillTier = maxWritingSkillTier(writingSkillTier, 'builtin_only')
      } else if (parsed.source === 'user' && !checkedUserSkills.has(parsed.name)) {
        checkedUserSkills.add(parsed.name)
        writingSkillTier = maxWritingSkillTier(
          writingSkillTier,
          inspectUserSkillDirTier(path.join(VELA_HOME, 'skills', parsed.name)),
        )
      }
      if (writingSkillTier === 'custom_bundle') break
    }
  }
  if (writingSkillTier !== 'none') has.push('hasWritingSkills')
  return { has, writingSkillTier }
}
