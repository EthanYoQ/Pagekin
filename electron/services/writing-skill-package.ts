import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { createHash } from 'node:crypto'
import {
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

export { WRITING_SKILL_BUNDLE_MANIFEST }
export const MAX_FOLDER_ENTRIES = 200
export const MAX_FOLDER_DEPTH = 4
export const MAX_ZIP_ARCHIVE_BYTES = 4 * 1024 * 1024
export const MAX_ZIP_UNCOMPRESSED_BYTES = 2 * 1024 * 1024
export const MAX_ZIP_ENTRY_BYTES = 1024 * 1024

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
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_WRITING_SKILL_BYTES) return undefined
  return decodeUtf8TextBytes(fs.readFileSync(filePath))
}

function resolveCaseOrNfcChild(directory: string, targetSegment: string): string | undefined {
  const direct = path.join(directory, targetSegment)
  if (fs.existsSync(direct)) return direct
  const wanted = targetSegment.normalize('NFC').toLowerCase()
  for (const entry of fs.readdirSync(directory)) {
    if (entry.normalize('NFC').toLowerCase() === wanted) {
      return path.join(directory, entry)
    }
  }
  return undefined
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
  let visited = 0
  const walk = (directory: string, prefix: string, depth: number) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      if (++visited > MAX_FOLDER_ENTRIES) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
      const absolute = path.join(directory, entry.name)
      const info = fs.lstatSync(absolute)
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (info.isSymbolicLink()) throw new WritingSkillPackageError('SYMLINK')
      if (info.isDirectory()) {
        if (depth >= MAX_FOLDER_DEPTH) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
        walk(absolute, relative, depth + 1)
      } else {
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

function findZipEndOfCentralDirectory(archive: Buffer): number {
  const minOffset = Math.max(0, archive.length - 22 - 0xffff)
  for (let offset = archive.length - 22; offset >= minOffset; offset--) {
    if (archive.readUInt32LE(offset) !== 0x06054b50) continue
    const commentLength = archive.readUInt16LE(offset + 20)
    if (offset + 22 + commentLength === archive.length) return offset
  }
  throw new WritingSkillPackageError('SOURCE_INVALID')
}

function decodeZipUnicodeExtraPath(nameBytes: Buffer, extraBytes: Buffer): string | undefined {
  let offset = 0
  const expectedCrc = zlib.crc32(nameBytes) >>> 0
  while (offset + 4 <= extraBytes.length) {
    const headerId = extraBytes.readUInt16LE(offset)
    const dataSize = extraBytes.readUInt16LE(offset + 2)
    const blockEnd = offset + 4 + dataSize
    if (blockEnd > extraBytes.length) break
    if (headerId === 0x7075 && dataSize >= 5 && extraBytes[offset + 4] === 1) {
      const nameCrc = extraBytes.readUInt32LE(offset + 5) >>> 0
      if (nameCrc === expectedCrc) {
        try {
          return new TextDecoder('utf-8', { fatal: true }).decode(extraBytes.subarray(offset + 9, blockEnd))
        } catch {
          return undefined
        }
      }
    }
    offset = blockEnd
  }
  return undefined
}

function decodeZipEntryName(nameBytes: Buffer, extraBytes: Buffer, flags: number): string {
  const fromExtra = decodeZipUnicodeExtraPath(nameBytes, extraBytes)
  if (fromExtra !== undefined) return fromExtra.normalize('NFC')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(nameBytes).normalize('NFC')
  } catch {
    if ((flags & 0x0800) !== 0) throw new WritingSkillPackageError('SOURCE_INVALID')
  }
  try {
    return new TextDecoder('gb18030', { fatal: true }).decode(nameBytes).normalize('NFC')
  } catch {
    throw new WritingSkillPackageError('SOURCE_INVALID')
  }
}

function extractSafeZipEntries(archive: Buffer): Map<string, Buffer> {
  const eocdOffset = findZipEndOfCentralDirectory(archive)
  const diskNumber = archive.readUInt16LE(eocdOffset + 4)
  const centralDirDisk = archive.readUInt16LE(eocdOffset + 6)
  const diskEntries = archive.readUInt16LE(eocdOffset + 8)
  const totalEntries = archive.readUInt16LE(eocdOffset + 10)
  const centralDirSize = archive.readUInt32LE(eocdOffset + 12)
  const centralDirOffset = archive.readUInt32LE(eocdOffset + 16)

  if (
    diskNumber !== 0
    || centralDirDisk !== 0
    || diskEntries !== totalEntries
    || totalEntries === 0xffff
    || centralDirSize === 0xffffffff
    || centralDirOffset === 0xffffffff
    || centralDirOffset + centralDirSize > eocdOffset
  ) {
    throw new WritingSkillPackageError('SOURCE_INVALID')
  }
  if (totalEntries > MAX_FOLDER_ENTRIES * 4) {
    throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
  }

  const files = new Map<string, Buffer>()
  const seenLower = new Set<string>()
  const centralDirEnd = centralDirOffset + centralDirSize
  let cdPos = centralDirOffset
  let visited = 0
  let totalUncompressed = 0

  for (let index = 0; index < totalEntries; index++) {
    if (cdPos + 46 > centralDirEnd || archive.readUInt32LE(cdPos) !== 0x02014b50) {
      throw new WritingSkillPackageError('SOURCE_INVALID')
    }
    const flags = archive.readUInt16LE(cdPos + 8)
    if ((flags & 0x0001) !== 0) throw new WritingSkillPackageError('SOURCE_INVALID')
    const method = archive.readUInt16LE(cdPos + 10)
    const crc = archive.readUInt32LE(cdPos + 16) >>> 0
    const compressedSize = archive.readUInt32LE(cdPos + 20)
    const uncompressedSize = archive.readUInt32LE(cdPos + 24)
    const nameLen = archive.readUInt16LE(cdPos + 28)
    const extraLen = archive.readUInt16LE(cdPos + 30)
    const commentLen = archive.readUInt16LE(cdPos + 32)
    const externalAttrs = archive.readUInt32LE(cdPos + 38) >>> 0
    const localHeaderOffset = archive.readUInt32LE(cdPos + 42)
    const nextCdPos = cdPos + 46 + nameLen + extraLen + commentLen
    if (nextCdPos > centralDirEnd) throw new WritingSkillPackageError('SOURCE_INVALID')

    const unixMode = (externalAttrs >>> 16) & 0xffff
    if ((unixMode & 0o170000) === 0o120000) {
      throw new WritingSkillPackageError('SYMLINK')
    }

    const nameBytes = archive.subarray(cdPos + 46, cdPos + 46 + nameLen)
    const extraBytes = archive.subarray(cdPos + 46 + nameLen, cdPos + 46 + nameLen + extraLen)
    const rawName = decodeZipEntryName(nameBytes, extraBytes, flags)
    cdPos = nextCdPos

    if (
      !rawName
      || /[\p{Cc}\p{Cf}]/u.test(rawName)
      || rawName.startsWith('/')
      || rawName.startsWith('\\')
      || /^[A-Za-z]:/u.test(rawName)
    ) {
      throw new WritingSkillPackageError('SOURCE_INVALID')
    }

    const normalizedPath = rawName.replace(/\\/gu, '/')
    const isDirectory = normalizedPath.endsWith('/') || (unixMode & 0o170000) === 0o040000
    const trimmedPath = isDirectory ? normalizedPath.replace(/\/+$/u, '') : normalizedPath
    if (!trimmedPath) throw new WritingSkillPackageError('SOURCE_INVALID')
    const segments = trimmedPath.split('/')
    if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.includes(':'))) {
      throw new WritingSkillPackageError('SOURCE_INVALID')
    }

    if (segments[0] === '__MACOSX' || segments.some(segment => segment.startsWith('.'))) {
      continue
    }

    if (++visited > MAX_FOLDER_ENTRIES) {
      throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
    }
    if (isDirectory) {
      if (segments.length > MAX_FOLDER_DEPTH) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
      continue
    }
    if (
      uncompressedSize > MAX_ZIP_ENTRY_BYTES
      || totalUncompressed + uncompressedSize > MAX_ZIP_UNCOMPRESSED_BYTES
    ) {
      throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
    }
    totalUncompressed += uncompressedSize

    if (method !== 0 && method !== 8) throw new WritingSkillPackageError('SOURCE_INVALID')
    if (localHeaderOffset + 30 > centralDirOffset || archive.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new WritingSkillPackageError('SOURCE_INVALID')
    }
    const localNameLen = archive.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = archive.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > centralDirOffset) throw new WritingSkillPackageError('SOURCE_INVALID')

    const compressedSlice = archive.subarray(dataStart, dataEnd)
    let uncompressedBytes: Buffer
    if (method === 0) {
      if (compressedSize !== uncompressedSize) throw new WritingSkillPackageError('SOURCE_INVALID')
      uncompressedBytes = Buffer.from(compressedSlice)
    } else {
      try {
        uncompressedBytes = zlib.inflateRawSync(compressedSlice, { maxOutputLength: uncompressedSize })
      } catch {
        throw new WritingSkillPackageError('SOURCE_INVALID')
      }
    }
    if (uncompressedBytes.length !== uncompressedSize || (zlib.crc32(uncompressedBytes) >>> 0) !== crc) {
      throw new WritingSkillPackageError('SOURCE_INVALID')
    }

    const canonicalRelative = segments.join('/')
    const lowerKey = canonicalRelative.toLowerCase()
    if (seenLower.has(lowerKey)) throw new WritingSkillPackageError('SOURCE_INVALID')
    seenLower.add(lowerKey)
    files.set(canonicalRelative, uncompressedBytes)
  }

  return files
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

  const byLower = new Map<string, { path: string; bytes: Buffer }>()
  for (const [entryPath, bytes] of entries) {
    byLower.set(entryPath.toLowerCase(), { path: entryPath, bytes })
  }
  const read = new Map<string, string>()
  const inspection = inspectLocalWritingSkill(raw, {
    fallbackName,
    readFile: (relativePath: string) => {
      if (!WRITING_SKILL_TEXT_EXTENSIONS.some(ext => relativePath.toLowerCase().endsWith(ext))) return undefined
      const hit = byLower.get(relativePath.normalize('NFC').toLowerCase())
      if (!hit) return undefined
      const decoded = decodeUtf8TextBytes(hit.bytes)
      if (decoded !== undefined) read.set(relativePath, decoded)
      return decoded
    },
  })
  const bundledFiles = inspection.bundledFiles.map(file => ({ path: file, content: read.get(file)! }))
  const bundledLower = new Set(inspection.bundledFiles.map(file => file.toLowerCase()))
  const files = [...entries.keys()]
  return {
    raw,
    inspection,
    bundledFiles,
    skippedFiles: files.filter(file => file !== skillFile && !bundledLower.has(file.toLowerCase())),
    sourceName,
    contentSha256: packageSha256(raw, bundledFiles),
  }
}

function loadZipWritingSkill(zipPath: string, info: fs.Stats): LoadedWritingSkillPackage {
  if (!info.isFile() || info.size < 22) throw new WritingSkillPackageError('SOURCE_INVALID')
  if (info.size > MAX_ZIP_ARCHIVE_BYTES) throw new WritingSkillPackageError('FOLDER_TOO_LARGE')
  let archive: Buffer
  try {
    archive = fs.readFileSync(zipPath)
  } catch {
    throw new WritingSkillPackageError('SOURCE_INVALID')
  }
  const entries = extractSafeZipEntries(archive)
  const filePaths = [...entries.keys()]
  if (filePaths.length === 0) throw new WritingSkillPackageError('SKILL_MD_MISSING')
  const sourceName = path.basename(zipPath).normalize('NFC')
  const zipStem = path.basename(zipPath, path.extname(zipPath)).normalize('NFC')

  const rootSkill = filePaths.find(file => file.toLowerCase() === 'skill.md')
  if (rootSkill) {
    return inspectVirtualSkillFolder(entries, rootSkill, zipStem, sourceName)
  }

  const firstSegments = filePaths.map(file => file.split('/'))
  if (firstSegments.every(parts => parts.length >= 2 && parts[0].toLowerCase() === firstSegments[0][0].toLowerCase())) {
    const topDir = firstSegments[0][0]
    const stripped = new Map<string, Buffer>()
    for (const [entryPath, bytes] of entries) {
      stripped.set(entryPath.slice(topDir.length + 1), bytes)
    }
    const nestedSkill = [...stripped.keys()].find(file => file.toLowerCase() === 'skill.md')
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
      return loadZipWritingSkill(source.path, info)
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
  const skillFile = files.find(file => file.toLowerCase() === 'skill.md')
  if (!skillFile) throw new WritingSkillPackageError('SKILL_MD_MISSING')
  const raw = readTextFile(path.join(source.path, skillFile))
  if (raw === undefined) throw new WritingSkillPackageError('SKILL_MD_INVALID')
  const read = new Map<string, string>()
  const inspection = inspectLocalWritingSkill(raw, {
    readFile: skillDirectoryFileReader(source.path, read),
    fallbackName: path.basename(source.path).normalize('NFC'),
  })
  const bundledFiles = inspection.bundledFiles.map(file => ({ path: file, content: read.get(file)! }))
  const bundledLower = new Set(inspection.bundledFiles.map(file => file.toLowerCase()))
  return {
    raw,
    inspection,
    bundledFiles,
    skippedFiles: files.filter(file => file !== skillFile && !bundledLower.has(file.toLowerCase())),
    sourceName: path.basename(source.path).normalize('NFC'),
    contentSha256: packageSha256(raw, bundledFiles),
  }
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
  if (segments.some(segment => segment === '.' || segment === '..')) throw new Error('WRITING_SKILL_FILE_UNSAFE')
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
  }
  return fs.readFileSync(cursor)
}
