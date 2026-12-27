import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { CANONICAL_PROJECT_DIRECTORY } from '../../src/shared/project-format'
import { isBookCoverImageFileName, validateBookCoverConfig } from '../../src/shared/book-cover'
import {
  readPortableKnowledgeSnapshot,
  serializePortableKnowledgeSnapshot,
} from '../vector-store'
import { CANONICAL_RAW_PROJECT_ASSETS } from './project-format-migration'
import { portablePathKey } from './portable-project-format'
import type { PortableAssetProvider, PortableProvidedFile, PortableSourceDigest } from './project-archive-service'

export const PORTABLE_KNOWLEDGE_SOURCE_PATH = 'portable-knowledge-source.json'

const KNOWN_OMITTED_TOP_LEVEL = new Set([
  'avatars', 'project.db', 'project.db-wal', 'project.db-shm', 'project.db-journal', 'project.json',
  'lancedb', 'embedding-spaces.json', 'vectors.json', 'vectors.json.migrated',
  'vectors.json.migration-journal.json', 'portable-transfer-authority.json', 'portable-runtime-freeze.json',
  PORTABLE_KNOWLEDGE_SOURCE_PATH, 'knowledge-copies', 'cache', 'logs', 'temp', 'trash',
])

const fileNameKey = (name: string) => process.platform === 'win32' || process.platform === 'darwin' ? name.toLowerCase() : name
const OPERATING_SYSTEM_FILES = new Set(['desktop.ini', 'Thumbs.db', '.DS_Store'].map(fileNameKey))
const operatingSystemFile = (name: string, info: fs.BigIntStats) => info.isFile() && OPERATING_SYSTEM_FILES.has(fileNameKey(name))

function fail(): never { throw new Error('PORTABLE_ASSET_UNSAFE') }
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const normalized = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)
const contained = (root: string, candidate: string) => {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function disposition(topLevel: string): PortableProvidedFile['disposition'] {
  if (topLevel === 'prompts') return 'prompt'
  if (topLevel === 'skills' || topLevel === 'writing-skills.json') return 'skill'
  return 'author-content'
}

function physicalDirectory(directory: string, root: string): void {
  const info = fs.lstatSync(directory, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink()
    || normalized(fs.realpathSync.native(directory)) !== normalized(directory)
    || (directory !== root && !contained(root, directory))) fail()
}

const MAX_COVER_JSON_BYTES = 256 * 1024
const COVER_JSON_READ_CHUNK_BYTES = 16 * 1024

function physicalFile(file: string, root: string): fs.BigIntStats {
  const info = fs.lstatSync(file, { bigint: true })
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n
    || !contained(root, file) || !contained(fs.realpathSync.native(root), fs.realpathSync.native(file))) fail()
  return info
}

function readPhysicalFileUtf8(file: string, checked: fs.BigIntStats, maxBytes: number): string | null {
  if (checked.size > BigInt(maxBytes)) return null
  const openFlags = typeof fs.constants.O_NOFOLLOW === 'number'
    ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    : 'r'
  let fd: number
  try {
    fd = fs.openSync(file, openFlags)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') fail()
    throw error
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true })
    if (
      !opened.isFile()
      || opened.nlink !== 1n
      || opened.dev !== checked.dev
      || opened.ino !== checked.ino
    ) fail()
    if (opened.size > BigInt(maxBytes)) return null
    const chunks: Buffer[] = []
    let total = 0
    const scratch = Buffer.allocUnsafe(Math.min(COVER_JSON_READ_CHUNK_BYTES, maxBytes + 1))
    for (;;) {
      const read = fs.readSync(fd, scratch, 0, scratch.length, total)
      if (read === 0) break
      total += read
      if (total > maxBytes) return null
      chunks.push(Buffer.from(scratch.subarray(0, read)))
    }
    return Buffer.concat(chunks, total).toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

type CoverExportPolicy =
  | { mode: 'active-only'; fileName: string }
  | { mode: 'preserve-managed' }
  | { mode: 'none' }

function readCoverExportPolicy(coverDir: string, storageRoot: string): CoverExportPolicy {
  const jsonPath = path.join(coverDir, 'cover.json')
  try {
    fs.lstatSync(jsonPath, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { mode: 'none' }
    throw error
  }
  const checked = physicalFile(jsonPath, storageRoot)
  const raw = readPhysicalFileUtf8(jsonPath, checked, MAX_COVER_JSON_BYTES)
  if (raw === null) return { mode: 'preserve-managed' }
  try {
    const parsed = JSON.parse(raw) as unknown
    const validated = validateBookCoverConfig(parsed)
    if (!validated.ok) return { mode: 'preserve-managed' }
    if (validated.config.kind === 'image') {
      return { mode: 'active-only', fileName: validated.config.fileName }
    }
    return { mode: 'none' }
  } catch {
    return { mode: 'preserve-managed' }
  }
}

function enumerateRawFiles(storageRoot: string, digestFile: (sourcePath: string, checked: fs.BigIntStats) => PortableSourceDigest): PortableProvidedFile[] {
  physicalDirectory(storageRoot, storageRoot)
  const topKeys = new Set<string>()
  for (const name of fs.readdirSync(storageRoot)) {
    const topLevel = fs.lstatSync(path.join(storageRoot, name), { bigint: true })
    if (topLevel.isSymbolicLink()) fail()
    if (KNOWN_OMITTED_TOP_LEVEL.has(name)) {
      if (name === 'knowledge-copies' && !topLevel.isDirectory()) fail()
      const key = portablePathKey(name)
      if (topKeys.has(key)) fail()
      topKeys.add(key)
      continue
    }
    if (topLevel.isFile() && topLevel.nlink !== 1n) fail()
    if (operatingSystemFile(name, topLevel)) continue
    const key = portablePathKey(name)
    if (topKeys.has(key)) fail()
    topKeys.add(key)
    if (!CANONICAL_RAW_PROJECT_ASSETS.includes(name as typeof CANONICAL_RAW_PROJECT_ASSETS[number])) fail()
  }
  const files: PortableProvidedFile[] = []
  const keys = new Set<string>()
  const skillsTopLevelDir = path.join(storageRoot, 'skills')
  const coverTopLevelDir = path.join(storageRoot, 'cover')
  const visit = (topLevel: string, entry: string) => {
    const info = fs.lstatSync(entry, { bigint: true })
    if (info.isSymbolicLink()) fail()
    if (info.isFile() && info.nlink !== 1n) fail()
    if (operatingSystemFile(path.basename(entry), info)) return
    if (info.isDirectory()) {
      physicalDirectory(entry, storageRoot)
      const coverPolicy: CoverExportPolicy = topLevel === 'cover' && entry === coverTopLevelDir
        ? readCoverExportPolicy(entry, storageRoot)
        : { mode: 'none' }
      for (const child of fs.readdirSync(entry).sort()) {
        const childPath = path.join(entry, child)
        if (topLevel === 'skills' && entry === skillsTopLevelDir && child.startsWith('.')) {
          const childInfo = fs.lstatSync(childPath, { bigint: true })
          if (childInfo.isSymbolicLink()) fail()
          if (childInfo.isDirectory()) continue
        }
        if (topLevel === 'cover' && entry === coverTopLevelDir) {
          const childInfo = fs.lstatSync(childPath, { bigint: true })
          if (childInfo.isSymbolicLink()) fail()
          if (childInfo.isFile() && childInfo.nlink !== 1n) fail()
          if (operatingSystemFile(child, childInfo)) continue
          const includeCoverFile = child === 'cover.json'
            || (coverPolicy.mode === 'active-only' && child === coverPolicy.fileName)
            || (coverPolicy.mode === 'preserve-managed' && isBookCoverImageFileName(child))
          if (!childInfo.isFile() || !includeCoverFile) continue
        }
        visit(topLevel, childPath)
      }
      return
    }
    const fileInfo = physicalFile(entry, storageRoot)
    const archivePath = path.relative(storageRoot, entry).split(path.sep).join('/')
    const key = portablePathKey(archivePath)
    if (keys.has(key)) fail()
    keys.add(key)
    const { byteSize, sha256: digest } = digestFile(entry, fileInfo)
    files.push({ id: `raw:${archivePath}`, archivePath, sourcePath: entry, byteSize, sha256: digest, disposition: disposition(topLevel) })
  }
  for (const name of CANONICAL_RAW_PROJECT_ASSETS) {
    const entry = path.join(storageRoot, name)
    if (fs.existsSync(entry)) {
      const info = fs.lstatSync(entry)
      const directoryExpected = name === 'prompts' || name === 'skills' || name === 'partial_arch' || name === 'cover'
      if (info.isSymbolicLink() || directoryExpected !== info.isDirectory()) fail()
      visit(name, entry)
    }
  }
  return files.sort((left, right) => (
    left.archivePath < right.archivePath ? -1 : left.archivePath > right.archivePath ? 1 : 0
  ))
}

export function createPortableProjectAssetProvider(): PortableAssetProvider {
  return {
    async snapshot({ sourceProjectRoot, digestFile }) {
      const storageRoot = path.join(path.resolve(sourceProjectRoot), CANONICAL_PROJECT_DIRECTORY)
      const rawFiles = enumerateRawFiles(storageRoot, digestFile)
      const knowledgeBytes = serializePortableKnowledgeSnapshot(await readPortableKnowledgeSnapshot(storageRoot))
      const knowledgeFile: PortableProvidedFile = {
        id: 'canonical-knowledge',
        archivePath: PORTABLE_KNOWLEDGE_SOURCE_PATH,
        bytes: knowledgeBytes,
        byteSize: knowledgeBytes.length,
        sha256: sha256(knowledgeBytes),
        disposition: 'knowledge-source',
      }
      return {
        files: [...rawFiles, knowledgeFile],
        semanticCounts: { 'raw-assets': rawFiles.length, 'knowledge-snapshots': 1 },
      }
    },
  }
}
