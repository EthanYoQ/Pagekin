import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { app } from 'electron'
import { ignoreFailureSync, parseJsonOrUndefined } from '../../src/shared/ignore-failure'
import type {
  InstalledWritingSkillEntry,
  InstallWritingSkillOptions,
  ProjectSessionContext,
  SaveCustomWritingSkillRequest,
  UninstallProjectWritingSkillRequest,
} from '../../src/shared/ipc-channels'
import { CANONICAL_PROJECT_DIRECTORY } from '../../src/shared/project-format'
import { wireNote } from '../../src/i18n/app-errors'
import type { MessageKey } from '../../src/i18n/core'
import { authorOwned, type WireNote } from '../../src/shared/failure'
import {
  canonicalWritingSkillPathKey,
  createWritingSkillPathCollisionSet,
  deriveWritingSkillDirectoryName,
  inspectInstalledWritingSkill,
  inspectLocalWritingSkill,
  inspectWritingSkillMarkdown,
  isValidWritingSkillDirectoryName,
  isValidWritingSkillHumanName,
  isValidWritingSkillPathSegment,
  MAX_WRITING_SKILL_BUNDLED_FILES,
  MAX_WRITING_SKILL_BYTES,
  parseGitHubWritingSkillUrl,
  WRITING_SKILL_TEXT_EXTENSIONS,
  type CustomWritingSkillScope,
  type GitHubSkillUrlProblem,
  type InstalledWritingSkill,
  type LocalWritingSkillInspection,
  type LocalWritingSkillSourceKind,
  type RemoteWritingSkillInspection,
  type WritingSkillBundledFile,
  type WritingSkillInspection,
  type WritingSkillPackageInspection,
} from '../../src/shared/writing-skills'
import { mainText } from '../i18n'
import { getCurrentProjectPath } from '../database'
import { VELA_HOME } from '../utils/config-utils'
import { assertRequiredExpectedProjectPath } from '../utils/project-context'
import { assertGlobalDataReady } from './app-data-locator'
import { projectAccess } from './project-access'
import {
  copyUnmanagedSkillEntriesToStagingSync,
  hashInstalledSkillMarkdownSync,
  isSha256Hex,
  loadLocalWritingSkill,
  MAX_FOLDER_DEPTH,
  MAX_FOLDER_ENTRIES,
  readInstalledWritingSkillBundleSnapshotSync,
  removeOwnedSkillDirectorySync,
  renameSkillDirectorySync,
  verifyPreservedSkillBackupSync,
  WRITING_SKILL_BUNDLE_MANIFEST,
  writingSkillBundleManifest,
  WritingSkillPackageError,
  type ManagedBundleSnapshot,
  type PreservedSkillBackupExpectation,
  type WritingSkillPackageErrorCode,
  type WritingSkillSource,
} from './writing-skill-package'

export { removeOwnedSkillDirectorySync }

function text(zhCNText: string, enUSText: string, jaJPText: string): string {
  return mainText(app.getLocale(), zhCNText, enUSText, jaJPText)
}

export class SkillRejected extends Error {
  constructor(readonly note: WireNote) {
    super(note.key)
  }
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

export function isContainedPath(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(rootPath, candidatePath)
  return !(
    relative === '..'
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  )
}

function normalizeComparisonPath(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isSameOrContainedPath(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(normalizeComparisonPath(rootPath), normalizeComparisonPath(candidatePath))
  return relative === '' || !(
    relative === '..'
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  )
}

function assertValidHumanReadableSkillName(name: string): void {
  if (!isValidWritingSkillHumanName(name)) {
    throw new SkillRejected(wireNote('error.writingSkillNameUnsupported', { name: authorOwned(name) }))
  }
}

function alreadyInstalledRejection(name: string): SkillRejected {
  return new SkillRejected(wireNote('error.writingSkillAlreadyInstalled', { name: authorOwned(name) }))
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

function assertValidUninstallSkillSegment(name: string): void {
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
}

function validateUninstallSkillDirectoryName(canonicalRoot: string, name: string): string {
  assertValidUninstallSkillSegment(name)
  const candidate = path.resolve(canonicalRoot, name)
  if (!isContainedPath(canonicalRoot, candidate) || candidate === path.resolve(canonicalRoot)) {
    throw new Error(text('写作 Skill 目标超出允许目录', 'The writing skill target is outside the allowed directory', '執筆用Skillの対象が許可されたフォルダー外にあります。'))
  }
  return candidate
}

export function ensureOwnedUserSkillsRoot(options: { createIfMissing: boolean }): string | null {
  assertGlobalDataReady()
  if (fs.existsSync(VELA_HOME)) {
    const homeInfo = fs.lstatSync(VELA_HOME)
    if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) {
      throw new Error(text('应用数据目录不是受信任的本地目录', 'The app data root is not a trusted local directory', 'アプリのデータフォルダーが信頼できるローカルフォルダーではありません。'))
    }
  } else if (!options.createIfMissing) {
    return null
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
  } else if (!options.createIfMissing) {
    return null
  } else {
    fs.mkdirSync(skillsRoot)
  }
  const canonicalRoot = fs.realpathSync.native(skillsRoot)
  if (!isContainedPath(canonicalVelaHome, canonicalRoot)) {
    throw new Error(text('用户 Skill 目录超出应用目录', 'The user skill root is outside the app directory', 'ユーザーのSkillフォルダーがアプリのフォルダー外にあります。'))
  }
  return canonicalRoot
}

export function ensureOwnedProjectSkillsRoot(options: {
  projectPath?: string
  projectSession?: ProjectSessionContext
  createIfMissing: boolean
}): string | null {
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
  } else if (!options.createIfMissing) {
    return null
  } else {
    fs.mkdirSync(skillsRoot)
  }
  const canonicalSkillsRoot = fs.realpathSync.native(skillsRoot)
  if (!isContainedPath(canonicalDataDir, canonicalSkillsRoot)) {
    throw new Error('PROJECT_DIRECTORY_UNSAFE')
  }
  return canonicalSkillsRoot
}

function resolveWritableSkillsScope(options?: InstallWritingSkillOptions): {
  scope: CustomWritingSkillScope
  canonicalRoot: string
} {
  const scope = options?.scope ?? 'user'
  if (scope === 'user') {
    return { scope: 'user', canonicalRoot: ensureOwnedUserSkillsRoot({ createIfMissing: true })! }
  }
  if (scope === 'project') {
    return {
      scope: 'project',
      canonicalRoot: ensureOwnedProjectSkillsRoot({
        projectPath: options?.projectPath,
        projectSession: options?.projectSession,
        createIfMissing: true,
      })!,
    }
  }
  throw new Error(text('Skill 作用域无效', 'The writing skill scope is invalid', '執筆用Skillの保存先範囲が無効です。'))
}

type ResolvedSkillDirectory =
  | { readonly kind: 'missing' }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'symlink' }
  | { readonly kind: 'not-directory' }
  | { readonly kind: 'outside-root' }
  | { readonly kind: 'alias-mismatch'; readonly canonicalDirectory: string; readonly diskBasename: string }
  | { readonly kind: 'matched'; readonly entryPath: string; readonly canonicalDirectory: string; readonly diskBasename: string }

function tryLstatSync(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function inspectExistingSkillDirectoryEntry(
  canonicalRoot: string,
  entryPath: string,
  targetNfc: string,
): Exclude<ResolvedSkillDirectory, { readonly kind: 'missing' } | { readonly kind: 'ambiguous' }> {
  const info = fs.lstatSync(entryPath)
  if (info.isSymbolicLink()) return { kind: 'symlink' }
  if (!info.isDirectory()) return { kind: 'not-directory' }
  const canonicalDirectory = fs.realpathSync.native(entryPath)
  if (!isContainedPath(canonicalRoot, canonicalDirectory)) return { kind: 'outside-root' }
  const diskBasename = path.basename(canonicalDirectory)
  if (diskBasename.normalize('NFC') !== targetNfc) {
    return { kind: 'alias-mismatch', canonicalDirectory, diskBasename }
  }
  return { kind: 'matched', entryPath, canonicalDirectory, diskBasename }
}

function resolveSkillDirectoryInRoot(canonicalRoot: string, name: string): ResolvedSkillDirectory {
  const directPath = path.resolve(canonicalRoot, name)
  if (!isContainedPath(canonicalRoot, directPath) || directPath === path.resolve(canonicalRoot)) {
    return { kind: 'outside-root' }
  }
  const targetNfc = name.normalize('NFC')
  const nfcSiblings = fs.readdirSync(canonicalRoot, { withFileTypes: true })
    .filter(entry => !entry.name.startsWith('.') && entry.name.normalize('NFC') === targetNfc)
  if (nfcSiblings.length > 1) {
    for (const sibling of nfcSiblings) {
      if (sibling.isSymbolicLink()) return { kind: 'symlink' }
    }
    return { kind: 'ambiguous' }
  }
  if (fs.existsSync(directPath) || tryLstatSync(directPath) !== null) {
    return inspectExistingSkillDirectoryEntry(canonicalRoot, directPath, targetNfc)
  }
  if (nfcSiblings.length === 0) return { kind: 'missing' }
  const siblingPath = path.resolve(canonicalRoot, nfcSiblings[0].name)
  if (!isContainedPath(canonicalRoot, siblingPath) || siblingPath === path.resolve(canonicalRoot)) {
    return { kind: 'outside-root' }
  }
  return inspectExistingSkillDirectoryEntry(canonicalRoot, siblingPath, targetNfc)
}

export function listInstalledSkillsInRoot(canonicalSkillsDirectory: string): InstalledWritingSkillEntry[] {
  const directoryEntries = fs.readdirSync(canonicalSkillsDirectory, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.'))
  const keyCounts = new Map<string, number>()
  for (const entry of directoryEntries) {
    const key = canonicalWritingSkillPathKey(entry.name)
    keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1)
  }
  const skills: InstalledWritingSkillEntry[] = []
  for (const entry of directoryEntries) {
    if ((keyCounts.get(canonicalWritingSkillPathKey(entry.name)) ?? 0) > 1) continue
    ignoreFailureSync(`Failed to read installed skill ${entry.name}`, () => {
      const baseDir = fs.realpathSync.native(path.join(canonicalSkillsDirectory, entry.name))
      if (!isContainedPath(canonicalSkillsDirectory, baseDir)) return
      const filePath = fs.realpathSync.native(path.join(baseDir, 'SKILL.md'))
      if (!isContainedPath(baseDir, filePath) || !fs.statSync(filePath).isFile()) return
      const rawBytes = fs.readFileSync(filePath)
      const content = rawBytes.toString('utf8')
      const snapshot = readInstalledWritingSkillBundleSnapshotSync(baseDir)
      const { bundle } = snapshot
      skills.push({
        name: entry.name.normalize('NFC'),
        content,
        contentSha256: createHash('sha256').update(rawBytes).digest('hex'),
        ...(bundle.status !== 'damaged' ? { managedBundleSha256: snapshot.managedTreeSha256 } : {}),
        baseDir,
        filePath,
        bundle,
        ...(bundle.status === 'intact' && bundle.files.length > 0 ? { bundledFiles: bundle.files } : {}),
      })
    })
  }
  return skills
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

function assertExistingSkillMatchesExpected(
  directory: string,
  expectedContentSha256: string | undefined,
): void {
  let currentHash: string
  try {
    currentHash = hashInstalledSkillMarkdownSync(directory)
  } catch (error) {
    if (error instanceof WritingSkillPackageError) {
      if (error.code === 'SYMLINK') throw packageRejection('SYMLINK')
      if (error.code === 'FOLDER_TOO_LARGE') throw packageRejection('FOLDER_TOO_LARGE')
      throw new SkillRejected(wireNote('error.writingSkillChangedExternally'))
    }
    throw error
  }
  if (expectedContentSha256 !== undefined && currentHash !== expectedContentSha256) {
    throw new SkillRejected(wireNote('error.writingSkillChangedExternally'))
  }
}

function assertPreservedBackupMatchesExpected(
  directory: string,
  expected: PreservedSkillBackupExpectation,
): void {
  try {
    verifyPreservedSkillBackupSync(directory, expected)
  } catch {
    throw new SkillRejected(wireNote('error.writingSkillChangedExternally'))
  }
}

function resolveWriteTargetInRoot(
  canonicalRoot: string,
  directoryName: string,
  overwrite: boolean,
  expectedContentSha256: string | undefined,
): { matchedEntryPath?: string; canonicalExisting?: string } {
  const requestedKey = canonicalWritingSkillPathKey(directoryName)
  const resolved = resolveSkillDirectoryInRoot(canonicalRoot, directoryName)
  if (resolved.kind === 'symlink' || resolved.kind === 'not-directory') {
    throw new Error(text('拒绝写入链接或非目录 Skill 目标', 'Refusing to write to a linked or non-directory skill target', 'Skillの保存先がリンクかフォルダー以外のため、書き込めません。'))
  }
  if (resolved.kind === 'outside-root') throw new SkillRejected(wireNote('error.writingSkillNameInvalid'))
  if (resolved.kind === 'alias-mismatch') throw alreadyInstalledRejection(resolved.diskBasename.normalize('NFC'))
  if (resolved.kind === 'ambiguous') throw alreadyInstalledRejection(directoryName)

  let matchedEntryPath: string | undefined
  let canonicalExisting: string | undefined
  if (resolved.kind === 'matched') {
    if (!overwrite) throw alreadyInstalledRejection(directoryName)
    matchedEntryPath = resolved.entryPath
    canonicalExisting = resolved.canonicalDirectory
    assertExistingSkillMatchesExpected(canonicalExisting, expectedContentSha256)
  }

  for (const entry of fs.readdirSync(canonicalRoot, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || canonicalWritingSkillPathKey(entry.name) !== requestedKey) continue
    if (!overwrite) throw alreadyInstalledRejection(directoryName)
    const entryPath = path.join(canonicalRoot, entry.name)
    let canonicalEntry: string | undefined
    try {
      canonicalEntry = entry.isSymbolicLink() ? undefined : fs.realpathSync.native(entryPath)
    } catch {
      canonicalEntry = undefined
    }
    if (!canonicalExisting || !canonicalEntry || normalizeComparisonPath(canonicalEntry) !== normalizeComparisonPath(canonicalExisting)) {
      throw alreadyInstalledRejection(entry.name.normalize('NFC'))
    }
  }
  if (overwrite && !matchedEntryPath) throw new SkillRejected(wireNote('error.writingSkillChangedExternally'))
  return { matchedEntryPath, canonicalExisting }
}

function writeWritingSkillAtomically(params: {
  scope: CustomWritingSkillScope
  canonicalRoot: string
  directoryName: string
  inspection: Pick<WritingSkillInspection, 'metadata' | 'compatible' | 'reasons' | 'utf8Bytes'>
  raw: string
  bundledFiles: readonly WritingSkillBundledFile[]
  overwrite: boolean
  expectedContentSha256?: string
  preserveUnmanaged?: boolean
  expectedManagedSnapshot?: Pick<ManagedBundleSnapshot, 'hasManifest' | 'managedPaths' | 'managedTreeSha256'>
  writeBundleManifest?: boolean
}): InstalledWritingSkill {
  const {
    scope,
    canonicalRoot,
    directoryName,
    inspection,
    raw,
    bundledFiles,
    overwrite,
    expectedContentSha256,
    preserveUnmanaged = false,
    expectedManagedSnapshot,
    writeBundleManifest = true,
  } = params
  if (!inspection.compatible) {
    throw new SkillRejected(wireNote('error.writingSkillNotSelfContained', { reasons: authorOwned(inspection.reasons.join(', ')) }))
  }
  const requestedDirectory = skillDirectoryUnderRoot(canonicalRoot, directoryName)
  const { matchedEntryPath, canonicalExisting } = resolveWriteTargetInRoot(
    canonicalRoot,
    directoryName,
    overwrite,
    expectedContentSha256,
  )

  const stagingDir = path.join(canonicalRoot, `.staging-${randomUUID()}`)
  fs.mkdirSync(stagingDir, { mode: 0o700 })
  let stagingCommitted = false
  try {
    if (writeBundleManifest) {
      fs.writeFileSync(
        path.join(stagingDir, WRITING_SKILL_BUNDLE_MANIFEST),
        writingSkillBundleManifest(bundledFiles),
        { encoding: 'utf8', mode: 0o600, flag: 'wx' },
      )
    }
    fs.writeFileSync(path.join(stagingDir, 'SKILL.md'), raw, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    for (const { path: relativePath, content } of bundledFiles) {
      const target = path.resolve(stagingDir, ...relativePath.split('/'))
      if (!isContainedPath(stagingDir, target) || target === stagingDir) {
        throw new Error(text('附带文件超出 Skill 目录', 'A bundled file is outside its skill directory', '付属ファイルがSkillフォルダー外にあります。'))
      }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    }
    const unmanagedManagedPaths = [...bundledFiles.map(file => file.path), ...(expectedManagedSnapshot?.managedPaths ?? [])]
    let unmanagedExpectation: PreservedSkillBackupExpectation['unmanaged']
    if (preserveUnmanaged && matchedEntryPath) {
      try {
        const { unmanagedTreeSha256 } = copyUnmanagedSkillEntriesToStagingSync({
          existingDirectory: matchedEntryPath,
          stagingDirectory: stagingDir,
          managedPaths: unmanagedManagedPaths,
        })
        unmanagedExpectation = { managedPaths: unmanagedManagedPaths, treeSha256: unmanagedTreeSha256 }
      } catch (error) {
        if (error instanceof WritingSkillPackageError) throw packageRejection(error.code)
        throw error
      }
    }
    const managedExpectation: PreservedSkillBackupExpectation['managed'] = expectedManagedSnapshot
      ? { managedPaths: expectedManagedSnapshot.managedPaths, hasManifest: expectedManagedSnapshot.hasManifest, treeSha256: expectedManagedSnapshot.managedTreeSha256 }
      : undefined
    const backupExpectation = (unmanagedExpectation || managedExpectation)
      ? { unmanaged: unmanagedExpectation, managed: managedExpectation }
      : undefined

    if (!matchedEntryPath) {
      renameSkillDirectorySync(stagingDir, requestedDirectory)
      stagingCommitted = true
    } else {
      const preRenameInfo = tryLstatSync(matchedEntryPath)
      if (!preRenameInfo) throw new SkillRejected(wireNote('error.writingSkillChangedExternally'))
      if (preRenameInfo.isSymbolicLink()) throw packageRejection('SYMLINK')
      if (!preRenameInfo.isDirectory()) throw new SkillRejected(wireNote('error.writingSkillChangedExternally'))
      const preRenameCanonical = fs.realpathSync.native(matchedEntryPath)
      if (!isContainedPath(canonicalRoot, preRenameCanonical) || normalizeComparisonPath(preRenameCanonical) !== normalizeComparisonPath(canonicalExisting!)) {
        throw new SkillRejected(wireNote('error.writingSkillChangedExternally'))
      }
      assertExistingSkillMatchesExpected(preRenameCanonical, expectedContentSha256)
      const backupDir = path.join(canonicalRoot, `.backup-${randomUUID()}`)
      renameSkillDirectorySync(matchedEntryPath, backupDir)
      try {
        if (backupExpectation) {
          assertPreservedBackupMatchesExpected(backupDir, backupExpectation)
        }
        assertExistingSkillMatchesExpected(backupDir, expectedContentSha256)
        renameSkillDirectorySync(stagingDir, requestedDirectory)
        stagingCommitted = true
      } catch (renameError) {
        try {
          if (tryLstatSync(matchedEntryPath) === null && tryLstatSync(requestedDirectory) === null && tryLstatSync(backupDir) !== null) {
            renameSkillDirectorySync(backupDir, matchedEntryPath)
          }
        } catch (restoreError) {
          console.error('[skills] restoring previous skill directory failed; backup retained', restoreError)
        }
        throw renameError
      }
      try {
        removeOwnedSkillDirectorySync(backupDir)
      } catch (cleanupError) {
        console.warn('[skills] cleaning replaced skill backup failed', cleanupError)
      }
    }
  } catch (error) {
    if (!stagingCommitted) {
      try {
        removeOwnedSkillDirectorySync(stagingDir)
      } catch (cleanupError) {
        console.warn('[skills] cleaning failed skill staging directory failed', cleanupError)
      }
    }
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
  const { scope, canonicalRoot } = resolveWritableSkillsScope(options)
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
  validateUninstallSkillDirectoryName(canonicalRoot, name)
  const resolved = resolveSkillDirectoryInRoot(canonicalRoot, name)
  if (resolved.kind === 'missing') return
  if (resolved.kind === 'symlink') {
    throw new Error(text('拒绝删除符号链接 Skill', 'Refusing to delete a symlinked skill', 'シンボリックリンクのSkillは削除できません。'))
  }
  if (resolved.kind === 'outside-root') {
    throw new Error(text('写作 Skill 目标超出允许目录', 'The writing skill target is outside the allowed directory', '執筆用Skillの対象が許可されたフォルダー外にあります。'))
  }
  if (resolved.kind === 'not-directory' || resolved.kind === 'alias-mismatch' || resolved.kind === 'ambiguous') {
    throw new SkillRejected(wireNote('error.writingSkillNameInvalid'))
  }
  removeOwnedSkillDirectorySync(resolved.canonicalDirectory)
}

function validateSuppliedBundledFiles(files: unknown): WritingSkillBundledFile[] {
  if (!Array.isArray(files) || files.length > MAX_WRITING_SKILL_BUNDLED_FILES) {
    throw packageRejection('FOLDER_TOO_LARGE')
  }
  const collisions = createWritingSkillPathCollisionSet(['SKILL.md'])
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
    if (!collisions.tryAddFile(normalizedPath)) {
      throw packageRejection('SOURCE_INVALID')
    }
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
  const ext = path.posix.extname(location.path)
  const stem = path.posix.basename(location.path, ext)
  const dir = path.posix.dirname(location.path)
  const fallbackFromUrl = stem.toLowerCase() !== 'skill'
    ? stem
    : (dir !== '.' ? path.posix.basename(dir) : location.repo)
  const inspected = inspectInstalledWritingSkill(raw, { status: 'intact', files: [] }, fallbackFromUrl)
  const validName = isValidWritingSkillHumanName(inspected.metadata.name)
  const reasons = validName || inspected.reasons.includes('invalid-directory-name')
    ? inspected.reasons
    : [...inspected.reasons, 'invalid-directory-name' as const]
  const contentSha256 = createHash('sha256').update(raw, 'utf8').digest('hex')
  const publicInspection = {
    metadata: inspected.metadata,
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

export function createWritingSkillStoreService() {
  const inspectedWritingSkills = new Map<string, Pick<RemoteWritingSkillInspection, 'contentSha256' | 'resolvedUrl'>>()
  const localCandidates = new Map<number, { candidateId: string; source: WritingSkillSource; contentSha256: string }>()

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

  return {
    clearLocalCandidate(senderId: number): void {
      localCandidates.delete(senderId)
    },

    listUserWritingSkills(): InstalledWritingSkillEntry[] {
      const canonicalRoot = ensureOwnedUserSkillsRoot({ createIfMissing: false })
      return canonicalRoot ? listInstalledSkillsInRoot(canonicalRoot) : []
    },

    listProjectWritingSkills(projectPath: string, projectSession?: ProjectSessionContext): InstalledWritingSkillEntry[] {
      const canonicalRoot = ensureOwnedProjectSkillsRoot({
        projectPath,
        projectSession,
        createIfMissing: false,
      })
      return canonicalRoot ? listInstalledSkillsInRoot(canonicalRoot) : []
    },

    async inspectGitHubWritingSkill(sourceUrl: string): Promise<RemoteWritingSkillInspection> {
      try {
        if (typeof sourceUrl !== 'string' || sourceUrl.length > 2_048) {
          throw new SkillRejected(wireNote('error.writingSkillGithubUrlInvalid'))
        }
        const { inspection } = await fetchGitHubWritingSkill(sourceUrl)
        inspectedWritingSkills.set(sourceUrl, {
          contentSha256: inspection.contentSha256,
          resolvedUrl: inspection.resolvedUrl,
        })
        return inspection
      } catch (error) {
        if (typeof sourceUrl === 'string') inspectedWritingSkills.delete(sourceUrl)
        throw error
      }
    },

    async installGitHubWritingSkill(sourceUrl: string, options?: InstallWritingSkillOptions): Promise<InstalledWritingSkill> {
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
      return installWritingSkillToScope(inspection, raw, [], options)
    },

    inspectPickedLocalWritingSkill(senderId: number, source: WritingSkillSource): LocalWritingSkillInspection {
      localCandidates.delete(senderId)
      return inspectLocalCandidate(senderId, source)
    },

    inspectDroppedWritingSkillPath(senderId: number, targetPath: string): LocalWritingSkillInspection {
      localCandidates.delete(senderId)
      if (typeof targetPath !== 'string' || !targetPath.trim() || !path.isAbsolute(targetPath)) {
        throw new SkillRejected(wireNote('error.writingSkillLocalSourceInvalid'))
      }
      if (isSameOrContainedPath(VELA_HOME, targetPath)) {
        throw new SkillRejected(wireNote('error.writingSkillLocalSourceInvalid'))
      }
      let info: fs.Stats
      try {
        info = fs.lstatSync(targetPath)
      } catch {
        throw new SkillRejected(wireNote('error.writingSkillLocalSourceInvalid'))
      }
      if (info.isSymbolicLink()) throw packageRejection('SYMLINK')
      if (!info.isDirectory() && !info.isFile()) {
        throw new SkillRejected(wireNote('error.writingSkillLocalSourceInvalid'))
      }
      const canonicalTarget = fs.realpathSync.native(targetPath)
      const canonicalVelaHome = fs.existsSync(VELA_HOME) ? fs.realpathSync.native(VELA_HOME) : path.resolve(VELA_HOME)
      if (isSameOrContainedPath(canonicalVelaHome, canonicalTarget)) {
        throw new SkillRejected(wireNote('error.writingSkillLocalSourceInvalid'))
      }
      const kind: LocalWritingSkillSourceKind = info.isDirectory() ? 'folder' : 'file'
      return inspectLocalCandidate(senderId, { kind, path: targetPath })
    },

    installLocalWritingSkill(senderId: number, candidateId: string, options?: InstallWritingSkillOptions): InstalledWritingSkill {
      const pending = localCandidates.get(senderId)
      if (!pending || pending.candidateId !== candidateId) {
        throw new SkillRejected(wireNote('error.writingSkillInspectLocalFirst'))
      }
      localCandidates.delete(senderId)
      const loaded = loadLocalSkillOrThrow(pending.source)
      if (loaded.contentSha256 !== pending.contentSha256) {
        throw new SkillRejected(wireNote('error.writingSkillChangedAfterInspection'))
      }
      return installWritingSkillToScope(loaded.inspection, loaded.raw, loaded.bundledFiles, options)
    },

    saveCustomWritingSkill(request: SaveCustomWritingSkillRequest): InstalledWritingSkill {
      if (!request || typeof request !== 'object' || typeof request.markdown !== 'string' || !request.markdown.trim()) {
        throw packageRejection('SKILL_MD_INVALID')
      }
      if (Buffer.byteLength(request.markdown, 'utf8') > MAX_WRITING_SKILL_BYTES || request.markdown.includes('\0')) {
        throw new SkillRejected(
          Buffer.byteLength(request.markdown, 'utf8') > MAX_WRITING_SKILL_BYTES
            ? wireNote('error.writingSkillTooLarge')
            : wireNote('error.writingSkillMarkdownInvalid'),
        )
      }
      const { overwrite, directoryName: requestedDir, deduplicateDirectoryName, expectedContentSha256, expectedManagedBundleSha256 } = request as {
        overwrite?: unknown
        directoryName?: unknown
        deduplicateDirectoryName?: unknown
        expectedContentSha256?: unknown
        expectedManagedBundleSha256?: unknown
      }
      if (
        (expectedContentSha256 !== undefined && !isSha256Hex(expectedContentSha256))
        || (expectedManagedBundleSha256 !== undefined && !isSha256Hex(expectedManagedBundleSha256))
      ) {
        throw new SkillRejected(wireNote('error.writingSkillMarkdownInvalid'))
      }
      if (overwrite === true && (typeof requestedDir !== 'string' || deduplicateDirectoryName === true)) {
        throw new SkillRejected(wireNote('error.writingSkillNameInvalid'))
      }

      const targetScope: InstallWritingSkillOptions = request.scope === 'project'
        ? { scope: 'project', projectPath: request.projectPath, projectSession: request.projectSession }
        : { scope: request.scope }
      const { scope, canonicalRoot } = resolveWritableSkillsScope(targetScope)

      const preserveUnmanaged = request.overwrite === true && request.bundledFiles === undefined
      let availableBundled: WritingSkillBundledFile[] = []
      let existingBundleStatus: 'none' | 'intact' = 'none'
      let expectedManagedSnapshot: ManagedBundleSnapshot | undefined
      if (request.bundledFiles !== undefined) {
        availableBundled = validateSuppliedBundledFiles(request.bundledFiles)
      }
      if (request.overwrite === true && typeof request.directoryName === 'string') {
        skillDirectoryUnderRoot(canonicalRoot, request.directoryName)
        const existingCanonicalDir = resolveWriteTargetInRoot(canonicalRoot, request.directoryName, true, expectedContentSha256).canonicalExisting
        if (existingCanonicalDir && (preserveUnmanaged || expectedManagedBundleSha256 !== undefined)) {
          const snapshot = readInstalledWritingSkillBundleSnapshotSync(existingCanonicalDir)
          if (expectedManagedBundleSha256 !== undefined) {
            if (snapshot.bundle.status === 'damaged' || snapshot.managedTreeSha256 !== expectedManagedBundleSha256) {
              throw new SkillRejected(wireNote('error.writingSkillChangedExternally'))
            }
          } else if (snapshot.bundle.status === 'damaged') {
            throw packageRejection('SOURCE_INVALID')
          }
          expectedManagedSnapshot = snapshot
          if (preserveUnmanaged && snapshot.bundle.status === 'intact') {
            existingBundleStatus = 'intact'
            availableBundled = snapshot.bundle.files
          }
        }
      }

      const preserveLegacyWithoutManifest = preserveUnmanaged && existingBundleStatus === 'none'
      const availableMap = new Map(availableBundled.map(file => [canonicalWritingSkillPathKey(file.path), file]))
      let inspected: WritingSkillInspection
      let inspectedBundledPaths: readonly string[] = []
      if (preserveLegacyWithoutManifest) {
        inspected = inspectWritingSkillMarkdown(request.markdown, request.directoryName)
      } else {
        const packageInspection = inspectLocalWritingSkill(request.markdown, {
          fallbackName: request.directoryName,
          readFile: relativePath => availableMap.get(canonicalWritingSkillPathKey(relativePath))?.content,
        })
        inspected = packageInspection
        inspectedBundledPaths = packageInspection.bundledFiles
      }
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
            .map(entry => entry.name.normalize('NFC'))
          : undefined
        directoryName = deriveWritingSkillDirectoryName(inspected.metadata.name, existingNames)
      }

      const referencedBundled = inspectedBundledPaths
        .map(relativePath => availableMap.get(canonicalWritingSkillPathKey(relativePath)))
        .filter((item): item is WritingSkillBundledFile => item !== undefined)
      const writeBundleManifest = !preserveLegacyWithoutManifest

      return writeWritingSkillAtomically({
        scope,
        canonicalRoot,
        directoryName,
        inspection: inspected,
        raw: request.markdown,
        bundledFiles: referencedBundled,
        overwrite: request.overwrite === true,
        expectedContentSha256,
        preserveUnmanaged,
        expectedManagedSnapshot,
        writeBundleManifest,
      })
    },

    uninstallUserWritingSkill(name: string): void {
      assertValidUninstallSkillSegment(name)
      const canonicalRoot = ensureOwnedUserSkillsRoot({ createIfMissing: false })
      if (!canonicalRoot) return
      uninstallWritingSkillFromRoot(canonicalRoot, name)
    },

    uninstallProjectWritingSkill(request: UninstallProjectWritingSkillRequest): void {
      if (!request || typeof request !== 'object') {
        throw new SkillRejected(wireNote('error.writingSkillNameInvalid'))
      }
      assertValidUninstallSkillSegment(request.name)
      const canonicalRoot = ensureOwnedProjectSkillsRoot({
        projectPath: request.projectPath,
        projectSession: request.projectSession,
        createIfMissing: false,
      })
      if (!canonicalRoot) return
      uninstallWritingSkillFromRoot(canonicalRoot, request.name)
    },
  }
}
