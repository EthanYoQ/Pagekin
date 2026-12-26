import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { ignoreFailureSync } from '../../src/shared/ignore-failure'
import { retryWhileWindowsFileBusy } from '../utils/windows-file-busy-retry'
import {
  canonicalWritingSkillPathKey,
  createWritingSkillPathCollisionSet,
  inspectLocalWritingSkill,
  MAX_WRITING_SKILL_BYTES,
  parseWritingSkillBundleManifest,
  WRITING_SKILL_BUNDLE_MANIFEST,
  WRITING_SKILL_TEXT_EXTENSIONS,
  type InstalledWritingSkillBundle,
  type LocalWritingSkillSourceKind,
  type WritingSkillBundledFile,
  type WritingSkillPackageInspection,
} from '../../src/shared/writing-skills'
import {
  extractSafeZipEntries,
  MAX_ZIP_ARCHIVE_BYTES,
  MAX_ZIP_ENTRY_BYTES,
  MAX_ZIP_RAW_CENTRAL_DIRECTORY_ENTRIES,
  MAX_ZIP_UNCOMPRESSED_BYTES,
  SafeZipError,
} from './safe-zip-reader'

export {
  MAX_ZIP_ARCHIVE_BYTES,
  MAX_ZIP_ENTRY_BYTES,
  MAX_ZIP_RAW_CENTRAL_DIRECTORY_ENTRIES,
  MAX_ZIP_UNCOMPRESSED_BYTES,
  WRITING_SKILL_BUNDLE_MANIFEST,
}
export const MAX_FOLDER_ENTRIES = 200
export const MAX_FOLDER_DEPTH = 4
export const MAX_UNMANAGED_COPY_BYTES = 16 * 1024 * 1024
const OPEN_READ_NOFOLLOW_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
const OPEN_DIR_NOFOLLOW_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value)
}

export function renameSkillDirectorySync(from: string, to: string): void {
  retryWhileWindowsFileBusy(() => fs.renameSync(from, to))
}

function isSameFileIdentity(expected: fs.Stats, actual: fs.Stats): boolean {
  if (expected.ino === 0 && actual.ino === 0) return true
  return expected.dev === actual.dev && expected.ino === actual.ino
}

export type WritingSkillPackageErrorCode =
  | 'SOURCE_INVALID'
  | 'SYMLINK'
  | 'SKILL_MD_MISSING'
  | 'SKILL_MD_INVALID'
  | 'FOLDER_TOO_LARGE'

export class WritingSkillPackageError extends Error {
  constructor(readonly code: WritingSkillPackageErrorCode) {
    super(code)
  }
}

export interface WritingSkillSource {
  kind: LocalWritingSkillSourceKind
  path: string
}

export interface LoadedWritingSkillPackage {
  raw: string
  inspection: WritingSkillPackageInspection
  bundledFiles: WritingSkillBundledFile[]
  skippedFiles: string[]
  sourceName: string
  contentSha256: string
}

function decodeUtf8TextBytes(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength > MAX_WRITING_SKILL_BYTES || bytes.includes(0)) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

function readTextFile(filePath: string): string | undefined {
  const info = fs.lstatSync(filePath)
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.size > MAX_WRITING_SKILL_BYTES) return undefined
  return decodeUtf8TextBytes(fs.readFileSync(filePath))
}

function resolveCaseOrNfcChild(directory: string, targetSegment: string): string | undefined {
  const direct = path.join(directory, targetSegment)
  if (fs.existsSync(direct)) return direct
  const wantedNfc = targetSegment.normalize('NFC').toLowerCase()
  const wantedKey = canonicalWritingSkillPathKey(targetSegment)
  let nfkcFallback: string | undefined
  for (const entry of fs.readdirSync(directory)) {
    if (entry.normalize('NFC').toLowerCase() === wantedNfc) {
      return path.join(directory, entry)
    }
    if (nfkcFallback === undefined && canonicalWritingSkillPathKey(entry) === wantedKey) {
      nfkcFallback = path.join(directory, entry)
    }
  }
  return nfkcFallback
}

export function skillDirectoryFileReader(root: string, record?: Map<string, string>) {
  return (relativePath: string): string | undefined => {
    const segments = relativePath.split('/')
    if (!WRITING_SKILL_TEXT_EXTENSIONS.some(extension => relativePath.toLowerCase().endsWith(extension))) return undefined
    let cursor = root
    try {
      for (const segment of segments.slice(0, -1)) {
        const child = resolveCaseOrNfcChild(cursor, segment)
        if (!child) return undefined
        cursor = child
        const info = fs.lstatSync(cursor)
        if (info.isSymbolicLink() || !info.isDirectory()) return undefined
      }
      const leaf = resolveCaseOrNfcChild(cursor, segments[segments.length - 1])
      if (!leaf) return undefined
      const content = readTextFile(leaf)
      if (content !== undefined) record?.set(relativePath, content)
      return content
    } catch {
      return undefined
    }
  }
}

function listFolderFiles(root: string): string[] {
  const files: string[] = []
  const collisions = createWritingSkillPathCollisionSet([])
  let visited = 0
  const walk = (directory: string, prefix: string, depth: number) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      if (++visited > MAX_FOLDER_ENTRIES) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
      const absolute = path.join(directory, entry.name)
      const info = fs.lstatSync(absolute)
      const normalizedEntryName = entry.name.normalize('NFC')
      const relative = prefix ? `${prefix}/${normalizedEntryName}` : normalizedEntryName
      if (info.isSymbolicLink()) throw new WritingSkillPackageError('SYMLINK')
      if (info.isDirectory()) {
        if (depth >= MAX_FOLDER_DEPTH) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
        if (!collisions.tryAddDirectory(relative)) throw new WritingSkillPackageError('SOURCE_INVALID')
        walk(absolute, relative, depth + 1)
      } else {
        if (!collisions.tryAddFile(relative)) throw new WritingSkillPackageError('SOURCE_INVALID')
        files.push(relative)
      }
    }
  }
  walk(root, '', 1)
  return files
}

function fileFallbackName(filePath: string): string {
  const stem = path.basename(filePath, path.extname(filePath)).normalize('NFC')
  return stem.toLowerCase() === 'skill' ? path.basename(path.dirname(filePath)).normalize('NFC') : stem
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function packageSha256(raw: string, bundledFiles: readonly WritingSkillBundledFile[]): string {
  return sha256(Buffer.from(JSON.stringify([raw, ...bundledFiles]), 'utf8'))
}

function assembleSkillPackage(params: {
  raw: string
  files: readonly string[]
  skillFile: string
  fallbackName: string
  sourceName: string
  readCandidateFile: (relativePath: string) => string | undefined
}): LoadedWritingSkillPackage {
  const read = new Map<string, string>()
  const inspection = inspectLocalWritingSkill(params.raw, {
    fallbackName: params.fallbackName,
    readFile: (relativePath: string) => {
      const content = params.readCandidateFile(relativePath)
      if (content !== undefined) read.set(relativePath, content)
      return content
    },
  })
  const bundledFiles = inspection.bundledFiles.map(file => ({ path: file, content: read.get(file)! }))
  const bundledKeys = new Set(inspection.bundledFiles.map(canonicalWritingSkillPathKey))
  const skillKey = canonicalWritingSkillPathKey(params.skillFile)
  return {
    raw: params.raw,
    inspection,
    bundledFiles,
    skippedFiles: params.files.filter((file) => {
      const key = canonicalWritingSkillPathKey(file)
      return key !== skillKey && !bundledKeys.has(key)
    }),
    sourceName: params.sourceName,
    contentSha256: packageSha256(params.raw, bundledFiles),
  }
}

function inspectVirtualSkillFolder(
  entries: ReadonlyMap<string, Buffer>,
  skillFile: string,
  fallbackName: string,
  sourceName: string,
): LoadedWritingSkillPackage {
  for (const relativePath of entries.keys()) {
    if (relativePath.split('/').length > MAX_FOLDER_DEPTH) {
      throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
    }
  }
  const raw = decodeUtf8TextBytes(entries.get(skillFile)!)
  if (raw === undefined) throw new WritingSkillPackageError('SKILL_MD_INVALID')

  const byKey = new Map<string, Buffer>()
  for (const [entryPath, bytes] of entries) {
    byKey.set(canonicalWritingSkillPathKey(entryPath), bytes)
  }
  return assembleSkillPackage({
    raw,
    files: [...entries.keys()],
    skillFile,
    fallbackName,
    sourceName,
    readCandidateFile: (relativePath: string) => {
      if (!WRITING_SKILL_TEXT_EXTENSIONS.some(ext => relativePath.toLowerCase().endsWith(ext))) return undefined
      const hit = byKey.get(canonicalWritingSkillPathKey(relativePath))
      return hit ? decodeUtf8TextBytes(hit) : undefined
    },
  })
}

function readBoundedZipArchive(zipPath: string): Buffer {
  let fd: number
  try {
    fd = fs.openSync(zipPath, 'r')
  } catch {
    throw new WritingSkillPackageError('SOURCE_INVALID')
  }
  try {
    let stat: fs.Stats
    try {
      stat = fs.fstatSync(fd)
    } catch {
      throw new WritingSkillPackageError('SOURCE_INVALID')
    }
    if (!stat.isFile() || stat.size < 22) {
      throw new WritingSkillPackageError('SOURCE_INVALID')
    }
    if (stat.size > MAX_ZIP_ARCHIVE_BYTES) {
      throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
    }
    const chunks: Buffer[] = []
    let totalBytes = 0
    const scratch = Buffer.allocUnsafe(Math.min(65_536, Math.max(stat.size + 1, 4_096)))
    for (;;) {
      const remainingBudget = MAX_ZIP_ARCHIVE_BYTES + 1 - totalBytes
      const toRead = Math.min(scratch.length, remainingBudget)
      let bytesRead: number
      try {
        bytesRead = fs.readSync(fd, scratch, 0, toRead, null)
      } catch {
        throw new WritingSkillPackageError('SOURCE_INVALID')
      }
      if (bytesRead === 0) break
      totalBytes += bytesRead
      if (totalBytes > MAX_ZIP_ARCHIVE_BYTES) {
        throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)))
    }
    if (totalBytes < 22) {
      throw new WritingSkillPackageError('SOURCE_INVALID')
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes)
  } finally {
    ignoreFailureSync('Failed to close zip file descriptor', () => fs.closeSync(fd))
  }
}

function loadZipWritingSkill(zipPath: string): LoadedWritingSkillPackage {
  const archive = readBoundedZipArchive(zipPath)
  let entries: Map<string, Buffer>
  try {
    entries = extractSafeZipEntries(archive, {
      maxVisibleEntries: MAX_FOLDER_ENTRIES,
      maxDirectoryDepth: MAX_FOLDER_DEPTH + 1,
    })
  } catch (error) {
    if (error instanceof SafeZipError) throw new WritingSkillPackageError(error.code)
    throw new WritingSkillPackageError('SOURCE_INVALID')
  }
  const filePaths = [...entries.keys()]
  if (filePaths.length === 0) throw new WritingSkillPackageError('SKILL_MD_MISSING')
  const sourceName = path.basename(zipPath).normalize('NFC')
  const zipStem = path.basename(zipPath, path.extname(zipPath)).normalize('NFC')

  const rootSkill = filePaths.find(file => canonicalWritingSkillPathKey(file) === 'skill.md')
  if (rootSkill) {
    return inspectVirtualSkillFolder(entries, rootSkill, zipStem, sourceName)
  }

  const firstSegments = filePaths.map(file => file.split('/'))
  if (
    firstSegments.every(
      parts => parts.length >= 2 && canonicalWritingSkillPathKey(parts[0]) === canonicalWritingSkillPathKey(firstSegments[0][0]),
    )
  ) {
    const topDir = firstSegments[0][0]
    const stripped = new Map<string, Buffer>()
    for (const [entryPath, bytes] of entries) {
      const slashIndex = entryPath.indexOf('/')
      stripped.set(entryPath.slice(slashIndex + 1), bytes)
    }
    const nestedSkill = [...stripped.keys()].find(file => canonicalWritingSkillPathKey(file) === 'skill.md')
    if (nestedSkill) {
      return inspectVirtualSkillFolder(stripped, nestedSkill, topDir.normalize('NFC'), sourceName)
    }
  }

  if (
    filePaths.length === 1
    && filePaths[0].split('/').length <= MAX_FOLDER_DEPTH + 1
    && WRITING_SKILL_TEXT_EXTENSIONS.some(extension => filePaths[0].toLowerCase().endsWith(extension))
  ) {
    const onlyPath = filePaths[0]
    const raw = decodeUtf8TextBytes(entries.get(onlyPath)!)
    if (raw === undefined) throw new WritingSkillPackageError('SKILL_MD_INVALID')
    const ext = path.posix.extname(onlyPath)
    const stem = path.posix.basename(onlyPath, ext).normalize('NFC')
    const dir = path.posix.dirname(onlyPath)
    const fallbackName = stem.toLowerCase() === 'skill'
      ? (dir !== '.' ? path.posix.basename(dir).normalize('NFC') : zipStem)
      : stem
    const inspection = inspectLocalWritingSkill(raw, { fallbackName })
    return {
      raw,
      inspection,
      bundledFiles: [],
      skippedFiles: [],
      sourceName,
      contentSha256: packageSha256(raw, []),
    }
  }

  throw new WritingSkillPackageError('SKILL_MD_MISSING')
}

export function loadLocalWritingSkill(source: WritingSkillSource): LoadedWritingSkillPackage {
  if (!path.isAbsolute(source.path)) throw new WritingSkillPackageError('SOURCE_INVALID')
  let info: fs.Stats
  try {
    info = fs.lstatSync(source.path)
  } catch {
    throw new WritingSkillPackageError('SOURCE_INVALID')
  }
  if (info.isSymbolicLink()) throw new WritingSkillPackageError('SYMLINK')

  if (source.kind === 'file') {
    if (!info.isFile()) throw new WritingSkillPackageError('SOURCE_INVALID')
    if (/\.zip$/iu.test(source.path)) {
      return loadZipWritingSkill(source.path)
    }
    if (!WRITING_SKILL_TEXT_EXTENSIONS.some(extension => source.path.toLowerCase().endsWith(extension))) {
      throw new WritingSkillPackageError('SOURCE_INVALID')
    }
    const raw = readTextFile(source.path)
    if (raw === undefined) throw new WritingSkillPackageError('SKILL_MD_INVALID')
    const inspection = inspectLocalWritingSkill(raw, { fallbackName: fileFallbackName(source.path) })
    return {
      raw,
      inspection,
      bundledFiles: [],
      skippedFiles: [],
      sourceName: path.basename(source.path).normalize('NFC'),
      contentSha256: packageSha256(raw, []),
    }
  }

  if (!info.isDirectory()) throw new WritingSkillPackageError('SOURCE_INVALID')
  const files = listFolderFiles(source.path)
  const skillFile = files.find(file => canonicalWritingSkillPathKey(file) === 'skill.md')
  if (!skillFile) throw new WritingSkillPackageError('SKILL_MD_MISSING')
  const resolvedSkillPath = resolveCaseOrNfcChild(source.path, skillFile)
  const raw = resolvedSkillPath ? readTextFile(resolvedSkillPath) : undefined
  if (raw === undefined) throw new WritingSkillPackageError('SKILL_MD_INVALID')
  const reader = skillDirectoryFileReader(source.path)
  return assembleSkillPackage({
    raw,
    files,
    skillFile,
    fallbackName: path.basename(source.path).normalize('NFC'),
    sourceName: path.basename(source.path).normalize('NFC'),
    readCandidateFile: reader,
  })
}

export function writingSkillBundleManifest(files: readonly WritingSkillBundledFile[]): string {
  const entries = files.map(file => ({ path: file.path, sha256: sha256(Buffer.from(file.content, 'utf8')) }))
  return `${JSON.stringify({ version: 1, files: entries }, null, 2)}\n`
}

export function readInstalledWritingSkillBundle(read: (relativePath: string) => Buffer | null): InstalledWritingSkillBundle {
  const damaged: InstalledWritingSkillBundle = { status: 'damaged' }
  try {
    const manifestBytes = read(WRITING_SKILL_BUNDLE_MANIFEST)
    if (manifestBytes === null) return { status: 'none' }
    const entries = parseWritingSkillBundleManifest(manifestBytes.toString('utf8'))
    if (!entries) return damaged
    const files: WritingSkillBundledFile[] = []
    for (const entry of entries) {
      const bytes = read(entry.path)
      if (bytes === null || sha256(bytes) !== entry.sha256) return damaged
      files.push({ path: entry.path, content: bytes.toString('utf8') })
    }
    return { status: 'intact', files }
  } catch {
    return damaged
  }
}

export function readInstalledSkillFile(root: string, relativePath: string): Buffer | null {
  let cursor = root
  const segments = relativePath.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) throw new Error('WRITING_SKILL_FILE_UNSAFE')
  let leafInfo: fs.Stats | undefined
  for (const [index, segment] of segments.entries()) {
    cursor = path.join(cursor, segment)
    let info: fs.Stats
    try {
      info = fs.lstatSync(cursor)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    const last = index === segments.length - 1
    if (info.isSymbolicLink() || (!last && !info.isDirectory()) || (last && (!info.isFile() || info.nlink !== 1))) {
      throw new Error('WRITING_SKILL_FILE_UNSAFE')
    }
    if (last) {
      if (info.size > MAX_UNMANAGED_COPY_BYTES) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
      leafInfo = info
    }
  }
  let fd: number
  try {
    fd = fs.openSync(cursor, OPEN_READ_NOFOLLOW_FLAGS)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    if (code === 'ELOOP') throw new Error('WRITING_SKILL_FILE_UNSAFE')
    throw error
  }
  try {
    const fdInfo = fs.fstatSync(fd)
    if (!fdInfo.isFile() || fdInfo.nlink !== 1 || (leafInfo && !isSameFileIdentity(leafInfo, fdInfo))) {
      throw new Error('WRITING_SKILL_FILE_UNSAFE')
    }
    if (fdInfo.size > MAX_UNMANAGED_COPY_BYTES) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
    const chunks: Buffer[] = []
    let totalBytes = 0
    const scratch = Buffer.allocUnsafe(Math.min(65_536, Math.max(fdInfo.size + 1, 4_096)))
    for (;;) {
      const remaining = MAX_UNMANAGED_COPY_BYTES + 1 - totalBytes
      const bytesRead = fs.readSync(fd, scratch, 0, Math.min(scratch.length, remaining), null)
      if (bytesRead === 0) break
      totalBytes += bytesRead
      if (totalBytes > MAX_UNMANAGED_COPY_BYTES) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)))
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes)
  } finally {
    ignoreFailureSync('Failed to close installed skill file descriptor', () => fs.closeSync(fd))
  }
}

export interface ManagedBundleSnapshot {
  readonly bundle: InstalledWritingSkillBundle
  readonly hasManifest: boolean
  readonly managedPaths: readonly string[]
  readonly managedTreeSha256: string
}

export interface PreservedSkillBackupExpectation {
  readonly unmanaged?: {
    readonly managedPaths: readonly string[]
    readonly treeSha256: string
  }
  readonly managed?: {
    readonly managedPaths: readonly string[]
    readonly hasManifest: boolean
    readonly treeSha256: string
  }
}

function computeManagedBundleSnapshotDigest(
  manifestSha256: string | null,
  fileDigests: ReadonlyArray<readonly [path: string, sha256: string]>,
): string {
  const sorted = [...fileDigests].sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
  return createHash('sha256')
    .update(JSON.stringify({ manifest: manifestSha256, files: sorted }), 'utf8')
    .digest('hex')
}

export function readInstalledWritingSkillBundleSnapshotSync(directory: string): ManagedBundleSnapshot {
  const damaged: ManagedBundleSnapshot = {
    bundle: { status: 'damaged' },
    hasManifest: true,
    managedPaths: [],
    managedTreeSha256: '',
  }
  try {
    const rootInfo = fs.lstatSync(directory)
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return damaged
    const manifestBytes = readInstalledSkillFile(directory, WRITING_SKILL_BUNDLE_MANIFEST)
    if (manifestBytes === null) {
      return {
        bundle: { status: 'none' },
        hasManifest: false,
        managedPaths: [],
        managedTreeSha256: computeManagedBundleSnapshotDigest(null, []),
      }
    }
    const entries = parseWritingSkillBundleManifest(manifestBytes.toString('utf8'))
    if (!entries) return damaged
    const files: WritingSkillBundledFile[] = []
    const fileDigests: Array<readonly [string, string]> = []
    for (const entry of entries) {
      const bytes = readInstalledSkillFile(directory, entry.path)
      if (bytes === null) return damaged
      const digest = sha256(bytes)
      if (digest !== entry.sha256) return damaged
      files.push({ path: entry.path, content: bytes.toString('utf8') })
      fileDigests.push([entry.path, digest])
    }
    return {
      bundle: { status: 'intact', files },
      hasManifest: true,
      managedPaths: files.map(file => file.path),
      managedTreeSha256: computeManagedBundleSnapshotDigest(sha256(manifestBytes), fileDigests),
    }
  } catch {
    return damaged
  }
}

export function hashManagedBundleSnapshotSync(
  directory: string,
  managedPaths: readonly string[],
  expectedHasManifest: boolean,
): string {
  let rootInfo: fs.Stats
  try {
    rootInfo = fs.lstatSync(directory)
  } catch {
    throw new WritingSkillPackageError('SOURCE_INVALID')
  }
  if (rootInfo.isSymbolicLink()) throw new WritingSkillPackageError('SYMLINK')
  if (!rootInfo.isDirectory()) throw new WritingSkillPackageError('SOURCE_INVALID')

  const manifestBytes = readInstalledSkillFile(directory, WRITING_SKILL_BUNDLE_MANIFEST)
  if (!expectedHasManifest) {
    if (manifestBytes !== null) throw new WritingSkillPackageError('SOURCE_INVALID')
    return computeManagedBundleSnapshotDigest(null, [])
  }
  if (manifestBytes === null) throw new WritingSkillPackageError('SOURCE_INVALID')
  const fileDigests: Array<readonly [string, string]> = []
  for (const relativePath of managedPaths) {
    const bytes = readInstalledSkillFile(directory, relativePath)
    if (bytes === null) throw new WritingSkillPackageError('SOURCE_INVALID')
    fileDigests.push([relativePath, sha256(bytes)])
  }
  return computeManagedBundleSnapshotDigest(sha256(manifestBytes), fileDigests)
}

function unlinkSymbolicLinkOrJunctionSync(linkPath: string): void {
  try {
    fs.unlinkSync(linkPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EISDIR') {
      fs.rmdirSync(linkPath)
      return
    }
    throw error
  }
}

function ensureOwnedDirectoryWritableForRemovalSync(directoryPath: string, dirStat: fs.Stats): void {
  if (process.platform === 'win32' || (dirStat.mode & 0o700) === 0o700) return
  const desiredMode = (dirStat.mode & 0o777) | 0o700
  if (fs.constants.O_DIRECTORY) {
    let fd: number
    try {
      fd = fs.openSync(directoryPath, OPEN_DIR_NOFOLLOW_FLAGS)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ELOOP') throw new Error('WRITING_SKILL_FILE_UNSAFE')
      if (code === 'EACCES') {
        const recheck = fs.lstatSync(directoryPath)
        if (recheck.isSymbolicLink() || !recheck.isDirectory() || !isSameFileIdentity(dirStat, recheck)) {
          throw new Error('WRITING_SKILL_FILE_UNSAFE')
        }
        fs.chmodSync(directoryPath, desiredMode)
        return
      }
      throw error
    }
    try {
      const fdStat = fs.fstatSync(fd)
      if (!fdStat.isDirectory() || !isSameFileIdentity(dirStat, fdStat)) {
        throw new Error('WRITING_SKILL_FILE_UNSAFE')
      }
      fs.fchmodSync(fd, desiredMode)
    } finally {
      ignoreFailureSync('Failed to close owned skill directory descriptor', () => fs.closeSync(fd))
    }
    return
  }
  fs.chmodSync(directoryPath, desiredMode)
}

function removeDirectoryContentsWithoutFollowingLinksSync(directoryPath: string, dirStat: fs.Stats): void {
  ensureOwnedDirectoryWritableForRemovalSync(directoryPath, dirStat)
  for (const entryName of fs.readdirSync(directoryPath)) {
    const childPath = path.join(directoryPath, entryName)
    const childStat = fs.lstatSync(childPath)
    if (childStat.isSymbolicLink()) {
      unlinkSymbolicLinkOrJunctionSync(childPath)
    } else if (childStat.isDirectory()) {
      removeDirectoryContentsWithoutFollowingLinksSync(childPath, childStat)
      fs.rmdirSync(childPath)
    } else {
      fs.unlinkSync(childPath)
    }
  }
}

export function removeOwnedSkillDirectorySync(dirPath: string): void {
  let topStat: fs.Stats
  try {
    topStat = fs.lstatSync(dirPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (topStat.isSymbolicLink() || !topStat.isDirectory()) {
    throw new Error('WRITING_SKILL_FILE_UNSAFE')
  }
  removeDirectoryContentsWithoutFollowingLinksSync(dirPath, topStat)
  fs.rmdirSync(dirPath)
}

export function hashInstalledSkillMarkdownSync(skillDirectory: string): string {
  let dirInfo: fs.Stats
  try {
    dirInfo = fs.lstatSync(skillDirectory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new WritingSkillPackageError('SKILL_MD_MISSING')
    throw error
  }
  if (dirInfo.isSymbolicLink()) throw new WritingSkillPackageError('SYMLINK')
  if (!dirInfo.isDirectory()) throw new WritingSkillPackageError('SOURCE_INVALID')

  const skillFilePath = path.join(skillDirectory, 'SKILL.md')
  let fileInfo: fs.Stats
  try {
    fileInfo = fs.lstatSync(skillFilePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new WritingSkillPackageError('SKILL_MD_MISSING')
    throw error
  }
  if (fileInfo.isSymbolicLink()) throw new WritingSkillPackageError('SYMLINK')
  if (!fileInfo.isFile()) throw new WritingSkillPackageError('SOURCE_INVALID')
  if (fileInfo.nlink !== 1) throw new WritingSkillPackageError('SYMLINK')
  if (fileInfo.size > MAX_UNMANAGED_COPY_BYTES) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')

  let fd: number
  try {
    fd = fs.openSync(skillFilePath, OPEN_READ_NOFOLLOW_FLAGS)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new WritingSkillPackageError('SKILL_MD_MISSING')
    if (code === 'ELOOP') throw new WritingSkillPackageError('SYMLINK')
    throw error
  }
  try {
    const fdInfo = fs.fstatSync(fd)
    if (!fdInfo.isFile()) throw new WritingSkillPackageError('SOURCE_INVALID')
    if (fdInfo.nlink !== 1 || !isSameFileIdentity(fileInfo, fdInfo)) throw new WritingSkillPackageError('SYMLINK')
    if (fdInfo.size > MAX_UNMANAGED_COPY_BYTES) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')

    const hash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(65_536)
    let totalBytes = 0
    for (;;) {
      const remaining = MAX_UNMANAGED_COPY_BYTES + 1 - totalBytes
      const bytesRead = fs.readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null)
      if (bytesRead === 0) break
      totalBytes += bytesRead
      if (totalBytes > MAX_UNMANAGED_COPY_BYTES) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
      hash.update(chunk.subarray(0, bytesRead))
    }
    return hash.digest('hex')
  } finally {
    ignoreFailureSync('Failed to close skill markdown descriptor', () => fs.closeSync(fd))
  }
}

function readOrCopyBoundedRegularFileSync(
  sourcePath: string,
  expectedInfo: fs.Stats,
  destPath: string | undefined,
  remainingBytes: number,
): { bytes: number; sha256: string; modeOctal: string } {
  let srcFd: number
  try {
    srcFd = fs.openSync(sourcePath, OPEN_READ_NOFOLLOW_FLAGS)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new WritingSkillPackageError('SYMLINK')
    throw new WritingSkillPackageError('SOURCE_INVALID')
  }
  let dstFd: number | undefined
  try {
    const fdInfo = fs.fstatSync(srcFd)
    if (!fdInfo.isFile()) throw new WritingSkillPackageError('SOURCE_INVALID')
    if (fdInfo.nlink !== 1 || !isSameFileIdentity(expectedInfo, fdInfo)) throw new WritingSkillPackageError('SYMLINK')
    if (fdInfo.size > remainingBytes) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')

    const rawMode = fdInfo.mode & 0o777
    const fileMode = rawMode || 0o600
    if (destPath !== undefined) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true })
      dstFd = fs.openSync(destPath, 'wx', fileMode)
    }
    const fileHash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(65_536)
    let copied = 0
    for (;;) {
      const budget = remainingBytes + 1 - copied
      const bytesRead = fs.readSync(srcFd, chunk, 0, Math.min(chunk.length, budget), null)
      if (bytesRead === 0) break
      copied += bytesRead
      if (copied > remainingBytes) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
      fileHash.update(chunk.subarray(0, bytesRead))
      if (dstFd !== undefined) {
        let written = 0
        while (written < bytesRead) {
          written += fs.writeSync(dstFd, chunk, written, bytesRead - written)
        }
      }
    }
    if (dstFd !== undefined) {
      if (process.platform !== 'win32') {
        fs.fchmodSync(dstFd, fileMode)
      }
      const fdToClose = dstFd
      dstFd = undefined
      fs.closeSync(fdToClose)
      if (process.platform === 'win32' && (fileMode & 0o222) === 0 && destPath !== undefined) {
        fs.chmodSync(destPath, fileMode)
      }
    }
    return { bytes: copied, sha256: fileHash.digest('hex'), modeOctal: rawMode.toString(8) }
  } finally {
    if (dstFd !== undefined) {
      const fdToClose = dstFd
      ignoreFailureSync('Failed to close staging destination file descriptor', () => fs.closeSync(fdToClose))
    }
    ignoreFailureSync('Failed to close unmanaged source file descriptor', () => fs.closeSync(srcFd))
  }
}

function walkUnmanagedSkillEntriesSync(options: {
  existingDirectory: string
  stagingDirectory?: string
  managedPaths: Iterable<string>
}): { unmanagedTreeSha256: string } {
  let rootInfo: fs.Stats
  try {
    rootInfo = fs.lstatSync(options.existingDirectory)
  } catch {
    throw new WritingSkillPackageError('SOURCE_INVALID')
  }
  if (rootInfo.isSymbolicLink()) throw new WritingSkillPackageError('SYMLINK')
  if (!rootInfo.isDirectory()) throw new WritingSkillPackageError('SOURCE_INVALID')

  const reserved = ['SKILL.md', WRITING_SKILL_BUNDLE_MANIFEST, ...options.managedPaths]
  const exactManagedPaths = new Set(reserved.map(item => item.normalize('NFC')))
  const canonicalManagedKeys = new Set(reserved.map(canonicalWritingSkillPathKey))
  const seenManagedCanonicalKeys = new Set<string>()
  const seenDirectoriesByKey = new Map<string, string>()
  const collisionSet = createWritingSkillPathCollisionSet(reserved)
  const skillKey = canonicalWritingSkillPathKey('SKILL.md')
  const manifestKey = canonicalWritingSkillPathKey(WRITING_SKILL_BUNDLE_MANIFEST)
  const snapshotRecords: Array<readonly [kind: 'dir' | 'file', relative: string, sha256: string, modeOctal: string]> = []
  const stagedDirectories: Array<{ destDir: string; mode: number }> = []
  let visited = 0
  let copiedBytes = 0

  const walk = (currentDirectory: string, prefix: string, depth: number): boolean => {
    const entries = fs.readdirSync(currentDirectory, { withFileTypes: true })
    if (entries.length === 0) return prefix !== ''
    let hasUnmanaged = false
    for (const entry of entries) {
      const sourcePath = path.join(currentDirectory, entry.name)
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      const normalizedRelative = relative.normalize('NFC')
      const relativeKey = canonicalWritingSkillPathKey(normalizedRelative)
      const info = fs.lstatSync(sourcePath)
      if (info.isSymbolicLink()) throw new WritingSkillPackageError('SYMLINK')
      if (info.isFile()) {
        if (info.nlink !== 1) throw new WritingSkillPackageError('SYMLINK')
        if (canonicalManagedKeys.has(relativeKey)) {
          if (!exactManagedPaths.has(normalizedRelative) || seenManagedCanonicalKeys.has(relativeKey)) {
            throw new WritingSkillPackageError('SOURCE_INVALID')
          }
          seenManagedCanonicalKeys.add(relativeKey)
          if (depth === 1 && (relativeKey === skillKey || relativeKey === manifestKey)) {
            continue
          }
          if (++visited > MAX_FOLDER_ENTRIES) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
          continue
        }
        if (++visited > MAX_FOLDER_ENTRIES) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
        if (!collisionSet.tryAddFile(normalizedRelative)) throw new WritingSkillPackageError('SOURCE_INVALID')
        if (copiedBytes + info.size > MAX_UNMANAGED_COPY_BYTES) {
          throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
        }
        const destPath = options.stagingDirectory !== undefined
          ? path.join(options.stagingDirectory, ...relative.split('/'))
          : undefined
        const fileResult = readOrCopyBoundedRegularFileSync(
          sourcePath,
          info,
          destPath,
          MAX_UNMANAGED_COPY_BYTES - copiedBytes,
        )
        copiedBytes += fileResult.bytes
        snapshotRecords.push(['file', relative, fileResult.sha256, fileResult.modeOctal])
        hasUnmanaged = true
        continue
      }
      if (++visited > MAX_FOLDER_ENTRIES) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
      if (info.isDirectory()) {
        if (depth >= MAX_FOLDER_DEPTH) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
        const seenDir = seenDirectoriesByKey.get(relativeKey)
        if (seenDir !== undefined && seenDir !== relative) {
          throw new WritingSkillPackageError('SOURCE_INVALID')
        }
        if (!collisionSet.tryAddDirectory(normalizedRelative)) throw new WritingSkillPackageError('SOURCE_INVALID')
        seenDirectoriesByKey.set(relativeKey, relative)
        if (walk(sourcePath, relative, depth + 1)) {
          const rawDirMode = info.mode & 0o777
          if (options.stagingDirectory !== undefined) {
            const destDir = path.join(options.stagingDirectory, ...relative.split('/'))
            fs.mkdirSync(destDir, { recursive: true })
            stagedDirectories.push({ destDir, mode: rawDirMode || 0o700 })
          }
          snapshotRecords.push(['dir', relative, '', rawDirMode.toString(8)])
          hasUnmanaged = true
        }
        continue
      }
      throw new WritingSkillPackageError('SOURCE_INVALID')
    }
    return hasUnmanaged
  }

  walk(options.existingDirectory, '', 1)
  if (options.stagingDirectory !== undefined && process.platform !== 'win32') {
    for (const { destDir, mode } of stagedDirectories) {
      fs.chmodSync(destDir, mode)
    }
  }
  snapshotRecords.sort((left, right) => (
    left[1] < right[1]
      ? -1
      : left[1] > right[1]
        ? 1
        : (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0)
  ))
  return {
    unmanagedTreeSha256: createHash('sha256')
      .update(JSON.stringify(snapshotRecords), 'utf8')
      .digest('hex'),
  }
}

export function copyUnmanagedSkillEntriesToStagingSync(options: {
  existingDirectory: string
  stagingDirectory: string
  managedPaths: Iterable<string>
}): { unmanagedTreeSha256: string } {
  return walkUnmanagedSkillEntriesSync(options)
}

export function hashUnmanagedSkillEntriesSync(
  directory: string,
  managedPaths: Iterable<string>,
): string {
  return walkUnmanagedSkillEntriesSync({
    existingDirectory: directory,
    managedPaths,
  }).unmanagedTreeSha256
}

export function verifyPreservedSkillBackupSync(
  backupDirectory: string,
  expected: PreservedSkillBackupExpectation,
): void {
  if (expected.unmanaged) {
    const actualUnmanaged = hashUnmanagedSkillEntriesSync(backupDirectory, expected.unmanaged.managedPaths)
    if (actualUnmanaged !== expected.unmanaged.treeSha256) {
      throw new WritingSkillPackageError('SOURCE_INVALID')
    }
  }
  if (expected.managed) {
    const actualManaged = hashManagedBundleSnapshotSync(
      backupDirectory,
      expected.managed.managedPaths,
      expected.managed.hasManifest,
    )
    if (actualManaged !== expected.managed.treeSha256) {
      throw new WritingSkillPackageError('SOURCE_INVALID')
    }
  }
}
