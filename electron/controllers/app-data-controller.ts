import { ignoreFailureSync, parseJsonOrUndefined } from '../../src/shared/ignore-failure'
import { parsePromptKey } from '../../src/shared/prompt-key'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { app } from 'electron'
import { showOpenDialogInLastDirectory } from '../utils/remembered-dialog'
import type {
  AppPromptLoadReceipt,
  AppPromptTemplate,
  InstallWritingSkillOptions,
  SaveCustomWritingSkillRequest,
  UninstallProjectWritingSkillRequest,
} from '../../src/shared/ipc-channels'
import { CANONICAL_PROJECT_DIRECTORY } from '../../src/shared/project-format'
import { IPC_HANDLER_FAILED, registeredErrorCode, wireNote } from '../../src/i18n/app-errors'
import type { MessageKey } from '../../src/i18n/messages/en-US'
import { authorOwned, failureCode, type WireFailure, type WireNote } from '../../src/shared/failure'
import type { WritingLanguage } from '../../src/shared/writing-language'
import {
  deriveWritingSkillDirectoryName,
  inspectLocalWritingSkill,
  inspectWritingSkillMarkdown,
  isValidWritingSkillDirectoryName,
  isValidWritingSkillPathSegment,
  MAX_WRITING_SKILL_BUNDLED_FILES,
  MAX_WRITING_SKILL_BYTES,
  parseGitHubWritingSkillUrl,
  WRITING_SKILL_TEXT_EXTENSIONS,
  type CustomWritingSkillScope,
  type InstalledWritingSkill,
  type InstalledWritingSkillBundle,
  type LocalWritingSkillInspection,
  type LocalWritingSkillSourceKind,
  type RemoteWritingSkillInspection,
  type WritingSkillBundledFile,
  type WritingSkillInspection,
  type WritingSkillPackageInspection,
  type GitHubSkillUrlProblem,
} from '../../src/shared/writing-skills'
import { mainText } from '../i18n'
import { getCurrentProjectPath } from '../database'
import { VELA_HOME, writeJsonFile } from '../utils/config-utils'
import { assertRequiredExpectedProjectPath } from '../utils/project-context'
import { assertGlobalDataReady } from '../services/app-data-locator'
import { projectAccess } from '../services/project-access'
import { backupLegacyPrompt } from '../services/prompt-file-normalization'
import { isValidPromptTemplate } from '../../src/shared/prompt-template-validity'
import { handle } from '../ipc/handle'
import {
  loadLocalWritingSkill,
  MAX_FOLDER_DEPTH,
  MAX_FOLDER_ENTRIES,
  readInstalledSkillFile,
  readInstalledWritingSkillBundle,
  WRITING_SKILL_BUNDLE_MANIFEST,
  writingSkillBundleManifest,
  WritingSkillPackageError,
  type WritingSkillPackageErrorCode,
  type WritingSkillSource,
} from '../services/writing-skill-package'

type SkillEvent = { sender: { id: number; isDestroyed: () => boolean } }

function text(zhCNText: string, enUSText: string, jaJPText: string): string {
  return mainText(app.getLocale(), zhCNText, enUSText, jaJPText)
}

class SkillRejected extends Error {
  constructor(readonly note: WireNote) {
    super(note.key)
  }
}

function appDataFailure(error: unknown): WireFailure {
  if (error instanceof SkillRejected) return { code: 'WRITING_SKILL_REJECTED', note: error.note }
  const code = failureCode(registeredErrorCode(error))
  if (!code) console.error('[app-data] 提示词或写作 Skill 操作失败:', error)
  return { code: code ?? IPC_HANDLER_FAILED }
}

const URL_PROBLEM_NOTES = {
  'paste-skill': 'error.writingSkillUrlPasteSkill',
  'not-url': 'error.writingSkillUrlNotUrl',
  'https-only': 'error.writingSkillUrlHttpsOnly',
  'github-only': 'error.writingSkillUrlGithubOnly',
  'not-skill-md': 'error.writingSkillUrlNotSkillMarkdown',
  owner: 'error.writingSkillUrlOwnerUnsupported',
  repository: 'error.writingSkillUrlRepositoryUnsupported',
  branch: 'error.writingSkillUrlBranchUnsupported',
  path: 'error.writingSkillUrlPathUnsupported',
} as const satisfies Record<GitHubSkillUrlProblem, MessageKey>

function isContainedPath(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(rootPath, candidatePath)
  return !(
    relative === '..'
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  )
}

function promptKeyPath(key: string, writingLanguage: WritingLanguage): string {
  if (!parsePromptKey(key)) {
    throw new Error(text('提示词标识无效', 'The prompt identifier is invalid', 'プロンプトの識別子が無効です。'))
  }
  const promptsDirectory = path.join(VELA_HOME, 'prompts')
  const candidatePath = path.resolve(promptsDirectory, `${key}.${writingLanguage}.json`)
  if (!isContainedPath(promptsDirectory, candidatePath)) {
    throw new Error(text('提示词目标超出应用目录', 'The prompt target is outside the app directory', 'プロンプトの保存先がアプリのフォルダー外にあります。'))
  }
  return candidatePath
}

function validSender(event: SkillEvent): boolean {
  return Boolean(event?.sender && Number.isSafeInteger(event.sender.id) && event.sender.id > 0
    && typeof event.sender.isDestroyed === 'function' && !event.sender.isDestroyed())
}

function isValidHumanReadableSkillName(name: string): boolean {
  if (typeof name !== 'string') return false
  const trimmed = name.trim()
  return trimmed.length > 0
    && Array.from(trimmed).length <= 128
    && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(trimmed)
}

function assertValidHumanReadableSkillName(name: string): void {
  if (!isValidHumanReadableSkillName(name)) {
    throw new SkillRejected(wireNote('error.writingSkillNameUnsupported', { name: authorOwned(name) }))
  }
}

function skillDirectoryUnderRoot(canonicalRoot: string, name: string): string {
  if (!isValidWritingSkillDirectoryName(name)) {
    throw new SkillRejected(wireNote('error.writingSkillNameInvalid'))
  }
  const candidate = path.resolve(canonicalRoot, name)
  if (!isContainedPath(canonicalRoot, candidate) || candidate === path.resolve(canonicalRoot)) {
    throw new Error(text('写作 Skill 目标超出允许目录', 'The writing skill target is outside the allowed directory', '執筆用Skillの対象が許可されたフォルダー外にあります。'))
  }
  return candidate
}

function validateUninstallSkillDirectoryName(canonicalRoot: string, name: string): string {
  if (
    typeof name !== 'string'
    || !name
    || name === '.'
    || name === '..'
    || /[\\/\0]/.test(name)
    || path.basename(name) !== name
  ) {
    throw new SkillRejected(wireNote('error.writingSkillNameInvalid'))
  }
  const candidate = path.resolve(canonicalRoot, name)
  if (!isContainedPath(canonicalRoot, candidate) || candidate === path.resolve(canonicalRoot)) {
    throw new Error(text('写作 Skill 目标超出允许目录', 'The writing skill target is outside the allowed directory', '執筆用Skillの対象が許可されたフォルダー外にあります。'))
  }
  return candidate
}

function ensureOwnedSkillsRoot(): string {
  assertGlobalDataReady()
  if (fs.existsSync(VELA_HOME)) {
    const homeInfo = fs.lstatSync(VELA_HOME)
    if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) {
      throw new Error(text('应用数据目录不是受信任的本地目录', 'The app data root is not a trusted local directory', 'アプリのデータフォルダーが信頼できるローカルフォルダーではありません。'))
    }
  } else {
    fs.mkdirSync(VELA_HOME, { recursive: true })
  }
  const canonicalVelaHome = fs.realpathSync.native(VELA_HOME)
  const skillsRoot = path.join(VELA_HOME, 'skills')
  if (fs.existsSync(skillsRoot)) {
    const rootInfo = fs.lstatSync(skillsRoot)
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      throw new Error(text('用户 Skill 目录不是受信任的本地目录', 'The user skill root is not a trusted local directory', 'ユーザーのSkillフォルダーが信頼できるローカルフォルダーではありません。'))
    }
  } else {
    fs.mkdirSync(skillsRoot)
  }
  const canonicalRoot = fs.realpathSync.native(skillsRoot)
  if (!isContainedPath(canonicalVelaHome, canonicalRoot)) {
    throw new Error(text('用户 Skill 目录超出应用目录', 'The user skill root is outside the app directory', 'ユーザーのSkillフォルダーがアプリのフォルダー外にあります。'))
  }
  return canonicalRoot
}

function ensureOwnedProjectSkillsRoot(options: Pick<InstallWritingSkillOptions, 'projectPath' | 'projectSession'>): string {
  const active = projectAccess.assertCurrentProjectContext(options.projectSession, getCurrentProjectPath())
  assertRequiredExpectedProjectPath(active.rootPath, options.projectPath)
  const canonicalProjectRoot = fs.realpathSync.native(active.rootPath)
  const projectDataDir = path.join(canonicalProjectRoot, CANONICAL_PROJECT_DIRECTORY)
  if (!fs.existsSync(projectDataDir)) {
    throw new Error('PROJECT_ROOT_REQUIRED')
  }
  const dataInfo = fs.lstatSync(projectDataDir)
  if (dataInfo.isSymbolicLink() || !dataInfo.isDirectory()) {
    throw new Error('PROJECT_DIRECTORY_UNSAFE')
  }
  const canonicalDataDir = fs.realpathSync.native(projectDataDir)
  if (!isContainedPath(canonicalProjectRoot, canonicalDataDir)) {
    throw new Error('PROJECT_DIRECTORY_UNSAFE')
  }
  const skillsRoot = path.join(canonicalDataDir, 'skills')
  if (fs.existsSync(skillsRoot)) {
    const rootInfo = fs.lstatSync(skillsRoot)
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      throw new Error('PROJECT_DIRECTORY_UNSAFE')
    }
  } else {
    fs.mkdirSync(skillsRoot)
  }
  const canonicalSkillsRoot = fs.realpathSync.native(skillsRoot)
  if (!isContainedPath(canonicalDataDir, canonicalSkillsRoot)) {
    throw new Error('PROJECT_DIRECTORY_UNSAFE')
  }
  return canonicalSkillsRoot
}

function resolveTargetSkillsScope(options?: InstallWritingSkillOptions): {
  scope: CustomWritingSkillScope
  canonicalRoot: string
} {
  const scope = options?.scope ?? 'user'
  if (scope === 'user') {
    return { scope: 'user', canonicalRoot: ensureOwnedSkillsRoot() }
  }
  if (scope === 'project') {
    return { scope: 'project', canonicalRoot: ensureOwnedProjectSkillsRoot(options ?? {}) }
  }
  throw new Error(text('Skill 作用域无效', 'The writing skill scope is invalid', '執筆用Skillの保存先範囲が無効です。'))
}

function packageRejection(code: WritingSkillPackageErrorCode): SkillRejected {
  if (code === 'FOLDER_TOO_LARGE') {
    return new SkillRejected(wireNote('error.writingSkillFolderTooLarge', { entries: MAX_FOLDER_ENTRIES, depth: MAX_FOLDER_DEPTH }))
  }
  const keys = {
    SOURCE_INVALID: 'error.writingSkillSourceUnreadable',
    SYMLINK: 'error.writingSkillSymlink',
    SKILL_MD_MISSING: 'error.writingSkillMarkdownMissing',
    SKILL_MD_INVALID: 'error.writingSkillMarkdownInvalid',
  } as const satisfies Record<Exclude<WritingSkillPackageErrorCode, 'FOLDER_TOO_LARGE'>, MessageKey>
  return new SkillRejected(wireNote(keys[code]))
}

function loadLocalSkillOrThrow(source: WritingSkillSource) {
  let loaded: ReturnType<typeof loadLocalWritingSkill>
  try {
    loaded = loadLocalWritingSkill(source)
  } catch (error) {
    if (error instanceof WritingSkillPackageError) throw packageRejection(error.code)
    console.error('[skills] reading a local writing skill failed', error)
    throw packageRejection('SOURCE_INVALID')
  }
  assertValidHumanReadableSkillName(loaded.inspection.metadata.name)
  return loaded
}

function writeWritingSkillAtomically(params: {
  scope: CustomWritingSkillScope
  canonicalRoot: string
  directoryName: string
  inspection: Pick<WritingSkillInspection, 'metadata' | 'compatible' | 'reasons' | 'utf8Bytes'>
  raw: string
  bundledFiles: readonly WritingSkillBundledFile[]
  overwrite: boolean
}): InstalledWritingSkill {
  const { scope, canonicalRoot, directoryName, inspection, raw, bundledFiles, overwrite } = params
  if (!inspection.compatible) {
    throw new SkillRejected(wireNote('error.writingSkillNotSelfContained', { reasons: authorOwned(inspection.reasons.join(', ')) }))
  }
  const requestedDirectory = skillDirectoryUnderRoot(canonicalRoot, directoryName)
  const exists = fs.existsSync(requestedDirectory)
  if (exists) {
    const directoryInfo = fs.lstatSync(requestedDirectory)
    if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
      throw new Error(text('拒绝写入链接或非目录 Skill 目标', 'Refusing to write to a linked or non-directory skill target', 'Skillの保存先がリンクかフォルダー以外のため、書き込めません。'))
    }
    const canonicalExisting = fs.realpathSync.native(requestedDirectory)
    if (!isContainedPath(canonicalRoot, canonicalExisting) || path.basename(canonicalExisting) !== directoryName) {
      throw new SkillRejected(wireNote('error.writingSkillNameInvalid'))
    }
    const existingSkillFile = path.join(canonicalExisting, 'SKILL.md')
    if (fs.existsSync(existingSkillFile)) {
      const fileInfo = fs.lstatSync(existingSkillFile)
      if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
        throw new Error(text('拒绝覆盖链接或非文件 SKILL.md', 'Refusing to overwrite a linked or non-file SKILL.md', 'SKILL.mdがリンクか通常のファイル以外のため、上書きできません。'))
      }
    }
    if (!overwrite) {
      throw new SkillRejected(wireNote('error.writingSkillAlreadyInstalled', { name: authorOwned(directoryName) }))
    }
  }

  const stagingDir = path.join(canonicalRoot, `.staging-${randomUUID()}`)
  fs.mkdirSync(stagingDir, { mode: 0o700 })
  try {
    fs.writeFileSync(
      path.join(stagingDir, WRITING_SKILL_BUNDLE_MANIFEST),
      writingSkillBundleManifest(bundledFiles),
      { encoding: 'utf8', mode: 0o600, flag: 'wx' },
    )
    fs.writeFileSync(path.join(stagingDir, 'SKILL.md'), raw, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    for (const { path: relativePath, content } of bundledFiles) {
      const target = path.resolve(stagingDir, ...relativePath.split('/'))
      if (!isContainedPath(stagingDir, target) || target === stagingDir) {
        throw new Error(text('附带文件超出 Skill 目录', 'A bundled file is outside its skill directory', '付属ファイルがSkillフォルダー外にあります。'))
      }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    }

    if (!exists) {
      fs.renameSync(stagingDir, requestedDirectory)
    } else {
      const backupDir = path.join(canonicalRoot, `.backup-${randomUUID()}`)
      fs.renameSync(requestedDirectory, backupDir)
      try {
        fs.renameSync(stagingDir, requestedDirectory)
      } catch (renameError) {
        try {
          if (!fs.existsSync(requestedDirectory) && fs.existsSync(backupDir)) {
            fs.renameSync(backupDir, requestedDirectory)
          }
        } catch (restoreError) {
          console.error('[skills] restoring previous skill directory failed', restoreError)
        }
        throw renameError
      } finally {
        fs.rmSync(backupDir, { recursive: true, force: true })
      }
    }
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true })
    if (typeof (error as NodeJS.ErrnoException)?.code !== 'string') throw error
    console.error('[skills] writing skill write failed', error)
    throw new SkillRejected(wireNote('error.writingSkillWriteFailed'))
  }

  return {
    name: inspection.metadata.name,
    directoryName,
    skillId: `${scope}:${directoryName}`,
    source: scope,
    version: inspection.metadata.version,
    language: inspection.metadata.language,
    compatible: true,
    utf8Bytes: inspection.utf8Bytes,
  }
}

function installWritingSkillToScope(
  inspection: Pick<WritingSkillInspection, 'metadata' | 'compatible' | 'reasons' | 'utf8Bytes'>,
  raw: string,
  bundledFiles: readonly WritingSkillBundledFile[],
  options?: InstallWritingSkillOptions,
): InstalledWritingSkill {
  const { scope, canonicalRoot } = resolveTargetSkillsScope(options)
  const directoryName = deriveWritingSkillDirectoryName(inspection.metadata.name)
  return writeWritingSkillAtomically({
    scope,
    canonicalRoot,
    directoryName,
    inspection,
    raw,
    bundledFiles,
    overwrite: false,
  })
}

function uninstallWritingSkillFromRoot(canonicalRoot: string, name: string): void {
  const directory = validateUninstallSkillDirectoryName(canonicalRoot, name)
  if (!fs.existsSync(directory)) return
  if (fs.lstatSync(directory).isSymbolicLink()) {
    throw new Error(text('拒绝删除符号链接 Skill', 'Refusing to delete a symlinked skill', 'シンボリックリンクのSkillは削除できません。'))
  }
  const canonicalDirectory = fs.realpathSync.native(directory)
  if (!isContainedPath(canonicalRoot, canonicalDirectory)) {
    throw new Error(text('写作 Skill 目标超出允许目录', 'The writing skill target is outside the allowed directory', '執筆用Skillの対象が許可されたフォルダー外にあります。'))
  }
  if (path.basename(canonicalDirectory) !== name) {
    throw new SkillRejected(wireNote('error.writingSkillNameInvalid'))
  }
  fs.rmSync(canonicalDirectory, { recursive: true, force: false })
}

function validateSuppliedBundledFiles(files: unknown): WritingSkillBundledFile[] {
  if (!Array.isArray(files) || files.length > MAX_WRITING_SKILL_BUNDLED_FILES) {
    throw packageRejection('FOLDER_TOO_LARGE')
  }
  const seen = new Set(['skill.md'])
  const validated: WritingSkillBundledFile[] = []
  for (const item of files) {
    if (!item || typeof item !== 'object') {
      throw packageRejection('SOURCE_INVALID')
    }
    const candidate = item as { path?: unknown; content?: unknown }
    if (typeof candidate.path !== 'string' || typeof candidate.content !== 'string') {
      throw packageRejection('SOURCE_INVALID')
    }
    const normalizedPath = candidate.path.normalize('NFC').replace(/\\/gu, '/')
    const segments = normalizedPath.split('/')
    if (
      segments.length === 0
      || segments.length > MAX_FOLDER_DEPTH
      || segments.some(part => !isValidWritingSkillDirectoryName(part))
      || !WRITING_SKILL_TEXT_EXTENSIONS.some(ext => normalizedPath.toLowerCase().endsWith(ext))
    ) {
      throw packageRejection('SOURCE_INVALID')
    }
    if (candidate.content.includes('\0') || Buffer.byteLength(candidate.content, 'utf8') > MAX_WRITING_SKILL_BYTES) {
      throw packageRejection('SKILL_MD_INVALID')
    }
    const lower = normalizedPath.toLowerCase()
    if (seen.has(lower)) throw packageRejection('SOURCE_INVALID')
    seen.add(lower)
    validated.push({ path: normalizedPath, content: candidate.content.trim() })
  }
  return validated
}

function withoutContent(inspection: WritingSkillPackageInspection): Omit<WritingSkillPackageInspection, 'content'> {
  const { metadata, compatible, reasons, suggestedStage, utf8Bytes, bundledFiles, unbundledReferences } = inspection
  return { metadata, compatible, reasons, suggestedStage, utf8Bytes, bundledFiles, unbundledReferences }
}

function githubRawUrl(owner: string, repo: string, ref: string, filePath: string): string {
  const segments = [owner, repo, ref, ...filePath.split('/')].map(encodeURIComponent)
  return `https://raw.githubusercontent.com/${segments.join('/')}`
}

async function fetchGitHubWritingSkill(sourceUrl: string): Promise<{
  raw: string
  inspection: RemoteWritingSkillInspection
}> {
  const location = parseGitHubWritingSkillUrl(sourceUrl, problem => new SkillRejected(wireNote(URL_PROBLEM_NOTES[problem])))
  const tooLarge = () => new SkillRejected(wireNote('error.writingSkillTooLarge'))
  const unreachable = (error: unknown) => {
    console.warn('[Skills] GitHub 请求失败:', error)
    return new SkillRejected(wireNote('error.writingSkillGithubUnreachable'))
  }
  const githubGet = async (url: string, accept: string, notFound: SkillRejected) => {
    let response: Response
    try {
      response = await fetch(url, { headers: { Accept: accept, 'User-Agent': 'AI-Novel-Writer' }, redirect: 'error', signal: AbortSignal.timeout(10_000) })
    } catch (error) {
      throw unreachable(error)
    }
    if (response.status === 404) throw notFound
    if (!response.ok) throw new SkillRejected(wireNote('error.writingSkillGithubRefused'))
    if (Number(response.headers.get('content-length') ?? 0) > MAX_WRITING_SKILL_BYTES) throw tooLarge()
    try {
      return await response.text()
    } catch (error) {
      throw unreachable(error)
    }
  }
  let ref = location.ref
  if (!ref) {
    const body = await githubGet(
      `https://api.github.com/repos/${encodeURIComponent(location.owner)}/${encodeURIComponent(location.repo)}`,
      'application/vnd.github+json',
      new SkillRejected(wireNote('error.writingSkillRepositoryNotFound')),
    )
    const repository = parseJsonOrUndefined(body, 'GitHub skill repository metadata is not JSON') as { default_branch?: unknown } | undefined
    if (
      typeof repository?.default_branch !== 'string'
      || !isValidWritingSkillPathSegment(repository.default_branch.normalize('NFC'))
    ) {
      throw new SkillRejected(wireNote('error.writingSkillDefaultBranchUnreadable'))
    }
    ref = repository.default_branch.normalize('NFC')
  }

  const resolvedUrl = githubRawUrl(location.owner, location.repo, ref, location.path)
  const raw = await githubGet(resolvedUrl, 'text/plain', new SkillRejected(wireNote('error.writingSkillMarkdownNotFound')))
  if (Buffer.byteLength(raw, 'utf8') > MAX_WRITING_SKILL_BYTES) throw tooLarge()
  const inspected = inspectWritingSkillMarkdown(raw)
  const ext = path.posix.extname(location.path)
  const stem = path.posix.basename(location.path, ext)
  const dir = path.posix.dirname(location.path)
  const fallbackFromUrl = stem.toLowerCase() !== 'skill'
    ? stem
    : (dir !== '.' ? path.posix.basename(dir) : location.repo)
  const effectiveName = inspected.metadata.name === 'unnamed-writing-skill' && fallbackFromUrl
    ? fallbackFromUrl
    : inspected.metadata.name
  const metadata = effectiveName === inspected.metadata.name
    ? inspected.metadata
    : { ...inspected.metadata, name: effectiveName }
  const validName = isValidHumanReadableSkillName(metadata.name)
  const reasons = validName || inspected.reasons.includes('invalid-directory-name')
    ? inspected.reasons
    : [...inspected.reasons, 'invalid-directory-name' as const]
  const contentSha256 = createHash('sha256').update(raw, 'utf8').digest('hex')
  const publicInspection = {
    metadata,
    compatible: inspected.compatible && validName,
    reasons,
    suggestedStage: inspected.suggestedStage,
    utf8Bytes: inspected.utf8Bytes,
  }
  return {
    raw,
    inspection: {
      ...publicInspection,
      sourceUrl,
      resolvedUrl,
      contentSha256,
    },
  }
}

function promptDiagnosticCode(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message === 'PROMPT_TEMPLATE_INVALID' || message === 'PROMPT_FILENAME_MISMATCH') return message
  console.error('[prompts] 读不出全局提示词文件:', error)
  return 'PROMPT_FILE_UNREADABLE'
}

function promptFilename(template: AppPromptTemplate): string {
  return `${template.key}.${template.writingLanguage}`
}

function promptKeyFromFilename(filename: string): string {
  return path.basename(filename, '.json').replace(/\.(?:zh-CN|en-US)$/u, '')
}

function promptLanguageFromFilename(filename: string): WritingLanguage | undefined {
  const match = filename.match(/\.(zh-CN|en-US)\.json$/u)
  return match?.[1] as WritingLanguage | undefined
}

export function registerAppDataController(): void {
  assertGlobalDataReady()
  const inspectedWritingSkills = new Map<string, Pick<RemoteWritingSkillInspection, 'contentSha256' | 'resolvedUrl'>>()
  const localCandidates = new Map<number, { candidateId: string; source: WritingSkillSource; contentSha256: string }>()
  handle('prompt:load-global', async (): Promise<AppPromptLoadReceipt> => {
    const promptsDirectory = path.join(VELA_HOME, 'prompts')
    if (!fs.existsSync(promptsDirectory)) return { templates: [], diagnostics: [] }

    const prompts: AppPromptTemplate[] = []
    const diagnostics: AppPromptLoadReceipt['diagnostics'] = []
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(promptsDirectory, { withFileTypes: true })
    } catch (error) {
      console.error('[prompts] 读不出全局提示词目录:', error)
      return { templates: [], diagnostics: [{ path: 'prompts', error: 'PROMPT_FILE_UNREADABLE' }] }
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      try {
        const candidatePath = path.join(promptsDirectory, entry.name)
        const canonicalPath = fs.realpathSync.native(candidatePath)
        if (!isContainedPath(fs.realpathSync.native(promptsDirectory), canonicalPath)) continue
        const parsed = JSON.parse(fs.readFileSync(canonicalPath, 'utf8')) as unknown
        if (!isValidPromptTemplate(parsed)) throw new Error('PROMPT_TEMPLATE_INVALID')
        const filenameKey = path.basename(entry.name, '.json')
        if (promptFilename(parsed) !== filenameKey) throw new Error('PROMPT_FILENAME_MISMATCH')
        prompts.push(parsed)
      } catch (error) {
        diagnostics.push({
          key: promptKeyFromFilename(entry.name),
          ...(promptLanguageFromFilename(entry.name)
            ? { writingLanguage: promptLanguageFromFilename(entry.name) }
            : {}),
          path: entry.name,
          error: promptDiagnosticCode(error),
        })
      }
    }
    return {
      templates: prompts,
      diagnostics: diagnostics.filter(item => item.writingLanguage || !prompts.some(
        prompt => prompt.key === item.key && prompt.writingLanguage === 'zh-CN',
      )),
    }
  })

  handle('prompt:save-global', async (_event, template: AppPromptTemplate) => {
    try {
      if (!isValidPromptTemplate(template)) {
        throw new Error(text('提示词内容无效', 'The prompt content is invalid', 'プロンプトの内容が無効です。'))
      }
      const filePath = promptKeyPath(template.key, template.writingLanguage)
      writeJsonFile(filePath, template)
      if (template.writingLanguage === 'zh-CN') {
        const legacyName = `${template.key}.json`
        try {
          backupLegacyPrompt(path.dirname(filePath), legacyName)
        } catch (error) {
          console.error('[prompts] 规整提示词失败:', path.join(path.dirname(filePath), legacyName), error)
        }
      }
      return { success: true }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('prompt:delete-global', async (_event, key: string, writingLanguage: WritingLanguage) => {
    try {
      const filePath = promptKeyPath(key, writingLanguage)
      if (writingLanguage === 'zh-CN') backupLegacyPrompt(path.dirname(filePath), `${key}.json`)
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
      return { success: true }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:list-user', async () => {
    const skillsDirectory = path.join(VELA_HOME, 'skills')
    if (!fs.existsSync(skillsDirectory)) return []

    const canonicalSkillsDirectory = ensureOwnedSkillsRoot()
    const skills: Array<{ name: string; content: string; baseDir: string; filePath: string; bundle: InstalledWritingSkillBundle }> = []
    for (const entry of fs.readdirSync(canonicalSkillsDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      ignoreFailureSync(`Failed to read user skill ${entry.name}`, () => {
        const baseDir = fs.realpathSync.native(path.join(canonicalSkillsDirectory, entry.name))
        if (!isContainedPath(canonicalSkillsDirectory, baseDir)) return
        const filePath = fs.realpathSync.native(path.join(baseDir, 'SKILL.md'))
        if (!isContainedPath(baseDir, filePath) || !fs.statSync(filePath).isFile()) return
        skills.push({
          name: entry.name,
          content: fs.readFileSync(filePath, 'utf8'),
          baseDir,
          filePath,
          bundle: readInstalledWritingSkillBundle(relativePath => readInstalledSkillFile(baseDir, relativePath)),
        })
      })
    }
    return skills
  })

  handle('skills:inspect-github', async (_event, sourceUrl: string) => {
    try {
      if (typeof sourceUrl !== 'string' || sourceUrl.length > 2_048) {
        throw new SkillRejected(wireNote('error.writingSkillGithubUrlInvalid'))
      }
      const { inspection } = await fetchGitHubWritingSkill(sourceUrl)
      inspectedWritingSkills.set(sourceUrl, {
        contentSha256: inspection.contentSha256,
        resolvedUrl: inspection.resolvedUrl,
      })
      return { success: true, inspection }
    } catch (error) {
      if (typeof sourceUrl === 'string') inspectedWritingSkills.delete(sourceUrl)
      return { success: false, failure: appDataFailure(error) }
    }
  })

  const inspectLocalCandidate = (senderId: number, source: WritingSkillSource): LocalWritingSkillInspection => {
    const loaded = loadLocalSkillOrThrow(source)
    const candidateId = randomUUID()
    localCandidates.set(senderId, { candidateId, source, contentSha256: loaded.contentSha256 })
    return {
      ...withoutContent(loaded.inspection),
      candidateId,
      sourceKind: source.kind,
      sourceName: loaded.sourceName,
      contentSha256: loaded.contentSha256,
      skippedFiles: loaded.skippedFiles,
    }
  }

  handle('skills:install-github', async (_event, sourceUrl: string, options?: InstallWritingSkillOptions) => {
    try {
      if (typeof sourceUrl !== 'string' || sourceUrl.length > 2_048) {
        throw new SkillRejected(wireNote('error.writingSkillGithubUrlInvalid'))
      }
      const confirmedInspection = inspectedWritingSkills.get(sourceUrl)
      if (!confirmedInspection) {
        throw new SkillRejected(wireNote('error.writingSkillInspectGithubFirst'))
      }
      inspectedWritingSkills.delete(sourceUrl)
      const { raw, inspection } = await fetchGitHubWritingSkill(sourceUrl)
      if (
        inspection.contentSha256 !== confirmedInspection.contentSha256
        || inspection.resolvedUrl !== confirmedInspection.resolvedUrl
      ) {
        throw new SkillRejected(wireNote('error.writingSkillChangedAfterInspection'))
      }
      return { success: true, skill: installWritingSkillToScope(inspection, raw, [], options) }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:pick-local', async (event: SkillEvent, kind: LocalWritingSkillSourceKind) => {
    try {
      if (!validSender(event)) throw new Error(text('请求来源无效', 'The request sender is invalid', 'リクエストの送信元が無効です。'))
      if (kind !== 'file' && kind !== 'folder') throw new Error(text('导入方式无效', 'The import kind is invalid', '取り込み方法が無効です。'))
      const selection = await showOpenDialogInLastDirectory('writing-skill', kind === 'folder'
        ? { title: text('选择 Skill 文件夹', 'Choose a skill folder', 'Skillフォルダーを選択'), properties: ['openDirectory'] }
        : {
            title: text('选择写作 Skill 文件或压缩包', 'Choose a writing skill file or zip', '執筆SkillファイルまたはZIPを選択'),
            properties: ['openFile'],
            filters: [{
              name: text('写作 Skill 文件', 'Writing Skill files', '執筆Skillファイル'),
              extensions: ['md', 'markdown', 'txt', 'zip'],
            }],
          })
      if (selection.canceled || selection.filePaths.length === 0) return { success: true, cancelled: true }
      localCandidates.delete(event.sender.id)
      if (selection.filePaths.length !== 1) throw new Error(text('请只选择一项', 'Choose exactly one item', '1件だけ選んでください。'))
      const inspection = inspectLocalCandidate(event.sender.id, { kind, path: selection.filePaths[0] })
      return { success: true, cancelled: false, inspection }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:inspect-local-path', async (event: SkillEvent, targetPath: string) => {
    try {
      if (!validSender(event)) throw new Error(text('请求来源无效', 'The request sender is invalid', 'リクエストの送信元が無効です。'))
      localCandidates.delete(event.sender.id)
      if (typeof targetPath !== 'string' || !targetPath.trim() || !path.isAbsolute(targetPath)) {
        throw packageRejection('SOURCE_INVALID')
      }
      let info: fs.Stats
      try {
        info = fs.lstatSync(targetPath)
      } catch {
        throw packageRejection('SOURCE_INVALID')
      }
      if (info.isSymbolicLink()) throw packageRejection('SYMLINK')
      if (!info.isDirectory() && !info.isFile()) throw packageRejection('SOURCE_INVALID')
      const kind: LocalWritingSkillSourceKind = info.isDirectory() ? 'folder' : 'file'
      const inspection = inspectLocalCandidate(event.sender.id, { kind, path: targetPath })
      return { success: true, inspection }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:install-local', async (event: SkillEvent, candidateId: string, options?: InstallWritingSkillOptions) => {
    try {
      if (!validSender(event)) throw new Error(text('请求来源无效', 'The request sender is invalid', 'リクエストの送信元が無効です。'))
      const pending = localCandidates.get(event.sender.id)
      if (!pending || pending.candidateId !== candidateId) {
        throw new SkillRejected(wireNote('error.writingSkillInspectLocalFirst'))
      }
      localCandidates.delete(event.sender.id)
      const loaded = loadLocalSkillOrThrow(pending.source)
      if (loaded.contentSha256 !== pending.contentSha256) {
        throw new SkillRejected(wireNote('error.writingSkillChangedAfterInspection'))
      }
      return {
        success: true,
        skill: installWritingSkillToScope(loaded.inspection, loaded.raw, loaded.bundledFiles, options),
      }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:save-custom', async (_event, request: SaveCustomWritingSkillRequest) => {
    try {
      if (!request || typeof request !== 'object' || typeof request.markdown !== 'string') {
        throw packageRejection('SKILL_MD_INVALID')
      }
      if (!request.markdown.trim()) {
        throw packageRejection('SKILL_MD_INVALID')
      }
      if (Buffer.byteLength(request.markdown, 'utf8') > MAX_WRITING_SKILL_BYTES || request.markdown.includes('\0')) {
        throw new SkillRejected(
          Buffer.byteLength(request.markdown, 'utf8') > MAX_WRITING_SKILL_BYTES
            ? wireNote('error.writingSkillTooLarge')
            : wireNote('error.writingSkillMarkdownInvalid'),
        )
      }
      const { scope, canonicalRoot } = resolveTargetSkillsScope({
        scope: request.scope,
        projectPath: request.projectPath,
        projectSession: request.projectSession,
      })

      let availableBundled: WritingSkillBundledFile[] = []
      if (request.bundledFiles !== undefined) {
        availableBundled = validateSuppliedBundledFiles(request.bundledFiles)
      } else if (request.overwrite === true && typeof request.directoryName === 'string') {
        const existingTarget = skillDirectoryUnderRoot(canonicalRoot, request.directoryName)
        if (fs.existsSync(existingTarget)) {
          const info = fs.lstatSync(existingTarget)
          if (info.isSymbolicLink() || !info.isDirectory()) {
            throw packageRejection('SYMLINK')
          }
          const canonicalExisting = fs.realpathSync.native(existingTarget)
          if (!isContainedPath(canonicalRoot, canonicalExisting)) {
            throw packageRejection('SOURCE_INVALID')
          }
          const existingBundle = readInstalledWritingSkillBundle(relative => readInstalledSkillFile(canonicalExisting, relative))
          if (existingBundle.status === 'damaged') {
            throw packageRejection('SOURCE_INVALID')
          }
          if (existingBundle.status === 'intact') {
            availableBundled = existingBundle.files
          }
        }
      }

      const availableMap = new Map(availableBundled.map(file => [file.path.toLowerCase(), file]))
      const inspected = inspectLocalWritingSkill(request.markdown, {
        fallbackName: request.directoryName,
        readFile: relativePath => availableMap.get(relativePath.normalize('NFC').toLowerCase())?.content,
      })
      assertValidHumanReadableSkillName(inspected.metadata.name)

      let directoryName: string
      if (request.directoryName !== undefined) {
        if (!isValidWritingSkillDirectoryName(request.directoryName)) {
          throw new SkillRejected(wireNote('error.writingSkillNameInvalid'))
        }
        directoryName = request.directoryName
      } else {
        const existingNames = request.deduplicateDirectoryName
          ? fs.readdirSync(canonicalRoot, { withFileTypes: true })
            .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.'))
            .map(entry => entry.name)
          : undefined
        directoryName = deriveWritingSkillDirectoryName(inspected.metadata.name, existingNames)
      }

      const referencedBundled = inspected.bundledFiles
        .map(relativePath => availableMap.get(relativePath.toLowerCase()))
        .filter((item): item is WritingSkillBundledFile => item !== undefined)

      const skill = writeWritingSkillAtomically({
        scope,
        canonicalRoot,
        directoryName,
        inspection: inspected,
        raw: request.markdown,
        bundledFiles: referencedBundled,
        overwrite: request.overwrite === true,
      })
      return { success: true, skill }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:uninstall-user', async (_event, name: string) => {
    try {
      validateUninstallSkillDirectoryName(path.join(VELA_HOME, 'skills'), name)
      const skillsRoot = path.join(VELA_HOME, 'skills')
      if (!fs.existsSync(skillsRoot)) return { success: true }
      const canonicalRoot = ensureOwnedSkillsRoot()
      uninstallWritingSkillFromRoot(canonicalRoot, name)
      return { success: true }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:uninstall-project', async (_event, request: UninstallProjectWritingSkillRequest) => {
    try {
      if (!request || typeof request !== 'object') {
        throw new SkillRejected(wireNote('error.writingSkillNameInvalid'))
      }
      const canonicalRoot = ensureOwnedProjectSkillsRoot({
        projectPath: request.projectPath,
        projectSession: request.projectSession,
      })
      uninstallWritingSkillFromRoot(canonicalRoot, request.name)
      return { success: true }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })
}
