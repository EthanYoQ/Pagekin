import zlib from 'node:zlib'
import { createWritingSkillPathCollisionSet } from '../../src/shared/writing-skills'

export const MAX_ZIP_ARCHIVE_BYTES = 4 * 1024 * 1024
export const MAX_ZIP_UNCOMPRESSED_BYTES = 2 * 1024 * 1024
export const MAX_ZIP_ENTRY_BYTES = 1024 * 1024
export const MAX_ZIP_RAW_CENTRAL_DIRECTORY_ENTRIES = 4096

export type SafeZipErrorCode = 'SOURCE_INVALID' | 'SYMLINK' | 'FOLDER_TOO_LARGE'

export class SafeZipError extends Error {
  constructor(readonly code: SafeZipErrorCode) {
    super(code)
  }
}

export interface ExtractSafeZipOptions {
  maxVisibleEntries: number
  maxDirectoryDepth: number
}

function findZipEndOfCentralDirectory(archive: Buffer): number {
  const minOffset = Math.max(0, archive.length - 22 - 0xffff)
  for (let offset = archive.length - 22; offset >= minOffset; offset--) {
    if (archive.readUInt32LE(offset) !== 0x06054b50) continue
    const commentLength = archive.readUInt16LE(offset + 20)
    if (offset + 22 + commentLength === archive.length) return offset
  }
  throw new SafeZipError('SOURCE_INVALID')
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
    if ((flags & 0x0800) !== 0) throw new SafeZipError('SOURCE_INVALID')
  }
  try {
    return new TextDecoder('gb18030', { fatal: true }).decode(nameBytes).normalize('NFC')
  } catch {
    throw new SafeZipError('SOURCE_INVALID')
  }
}

export function extractSafeZipEntries(
  archive: Buffer,
  options: ExtractSafeZipOptions,
): Map<string, Buffer> {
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
    throw new SafeZipError('SOURCE_INVALID')
  }
  if (totalEntries > MAX_ZIP_RAW_CENTRAL_DIRECTORY_ENTRIES) {
    throw new SafeZipError('FOLDER_TOO_LARGE')
  }

  const files = new Map<string, Buffer>()
  const collisions = createWritingSkillPathCollisionSet([])
  const centralDirEnd = centralDirOffset + centralDirSize
  let cdPos = centralDirOffset
  let visibleFiles = 0
  let totalUncompressed = 0

  for (let index = 0; index < totalEntries; index++) {
    if (cdPos + 46 > centralDirEnd || archive.readUInt32LE(cdPos) !== 0x02014b50) {
      throw new SafeZipError('SOURCE_INVALID')
    }
    const flags = archive.readUInt16LE(cdPos + 8)
    if ((flags & 0x0001) !== 0) throw new SafeZipError('SOURCE_INVALID')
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
    if (nextCdPos > centralDirEnd) throw new SafeZipError('SOURCE_INVALID')

    const unixMode = (externalAttrs >>> 16) & 0xffff
    if (
      (unixMode & 0o170000) === 0o120000
      || (externalAttrs & 0x0400) !== 0
    ) {
      throw new SafeZipError('SYMLINK')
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
      throw new SafeZipError('SOURCE_INVALID')
    }

    const normalizedPath = rawName.replace(/\\/gu, '/')
    if (normalizedPath.includes('//')) throw new SafeZipError('SOURCE_INVALID')
    const isDirectory = normalizedPath.endsWith('/') || (unixMode & 0o170000) === 0o040000
    const trimmedPath = isDirectory ? normalizedPath.slice(0, normalizedPath.endsWith('/') ? -1 : normalizedPath.length) : normalizedPath
    if (!trimmedPath) throw new SafeZipError('SOURCE_INVALID')
    const rawSegments = trimmedPath.split('/')
    if (rawSegments.some(segment => !segment || segment === '..' || segment.includes(':'))) {
      throw new SafeZipError('SOURCE_INVALID')
    }
    if (isDirectory && rawSegments.length === 1 && rawSegments[0] === '.') {
      continue
    }
    const segments = rawSegments[0] === '.' ? rawSegments.slice(1) : rawSegments
    if (segments.length === 0 || segments.some(segment => segment === '.')) {
      throw new SafeZipError('SOURCE_INVALID')
    }

    if (segments[0] === '__MACOSX' || segments.some(segment => segment.startsWith('.'))) {
      continue
    }

    const canonicalRelative = segments.join('/')
    if (isDirectory) {
      if (segments.length > options.maxDirectoryDepth) throw new SafeZipError('FOLDER_TOO_LARGE')
      if (!collisions.tryAddDirectory(canonicalRelative)) throw new SafeZipError('SOURCE_INVALID')
      continue
    }
    if (segments.length > options.maxDirectoryDepth + 1) {
      throw new SafeZipError('FOLDER_TOO_LARGE')
    }

    if (++visibleFiles > options.maxVisibleEntries) {
      throw new SafeZipError('FOLDER_TOO_LARGE')
    }
    if (
      uncompressedSize > MAX_ZIP_ENTRY_BYTES
      || totalUncompressed + uncompressedSize > MAX_ZIP_UNCOMPRESSED_BYTES
    ) {
      throw new SafeZipError('FOLDER_TOO_LARGE')
    }
    totalUncompressed += uncompressedSize

    if (method !== 0 && method !== 8) throw new SafeZipError('SOURCE_INVALID')
    if (localHeaderOffset + 30 > centralDirOffset || archive.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new SafeZipError('SOURCE_INVALID')
    }
    const localNameLen = archive.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = archive.readUInt16LE(localHeaderOffset + 28)
    const localNameEnd = localHeaderOffset + 30 + localNameLen
    const dataStart = localNameEnd + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > centralDirOffset) throw new SafeZipError('SOURCE_INVALID')
    if (!archive.subarray(localHeaderOffset + 30, localNameEnd).equals(nameBytes)) {
      throw new SafeZipError('SOURCE_INVALID')
    }

    const compressedSlice = archive.subarray(dataStart, dataEnd)
    let uncompressedBytes: Buffer
    if (method === 0) {
      if (compressedSize !== uncompressedSize) throw new SafeZipError('SOURCE_INVALID')
      uncompressedBytes = Buffer.from(compressedSlice)
    } else {
      try {
        uncompressedBytes = zlib.inflateRawSync(compressedSlice, {
          maxOutputLength: Math.max(1, uncompressedSize),
        })
      } catch {
        throw new SafeZipError('SOURCE_INVALID')
      }
    }
    if (uncompressedBytes.length !== uncompressedSize || (zlib.crc32(uncompressedBytes) >>> 0) !== crc) {
      throw new SafeZipError('SOURCE_INVALID')
    }

    if (!collisions.tryAddFile(canonicalRelative)) throw new SafeZipError('SOURCE_INVALID')
    files.set(canonicalRelative, uncompressedBytes)
  }

  return files
}
