import { resolveAutoProbeFingerprint } from '../../src/shared/reasoning-auto-probe'
import { isInsufficientBalance } from '../llm/connection-advice'
import { reasoningFieldRejected } from '../llm/provider-context-length'
import type { ReasoningReadiness } from '../llm/auto-reasoning-probe'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { nativeImage } from 'electron'
import {
  BOOK_COVER_IMAGE_FILE_NAME_PATTERN,
  BOOK_COVER_MAX_IMAGE_HEIGHT,
  BOOK_COVER_MAX_IMAGE_INPUT_BYTES,
  BOOK_COVER_MAX_IMAGE_WIDTH,
  BOOK_COVER_MAX_SEAL_CHARS,
  BOOK_COVER_MAX_TAGLINE_CHARS,
  BOOK_COVER_MAX_VISUAL_HINT_CHARS,
  DEFAULT_BOOK_COVER,
  defaultBookCoverTone,
  defaultRouteBMotifSvg,
  isBookCoverRouteBLayout,
  isBookCoverTone,
  trimCoverText,
  validateBookCoverConfig,
  type BookCoverConfig,
  type BookCoverGenerateRequest,
  type BookCoverGenerateResponse,
  type BookCoverImageFileName,
  type BookCoverPickedImage,
  type BookCoverReadResponse,
  type BookCoverRouteBLayout,
  type BookCoverSaveInput,
  type BookCoverTone,
  type BookCoverView,
} from '../../src/shared/book-cover'
import { CANONICAL_PROJECT_DIRECTORY } from '../../src/shared/project-format'
import { coverSvgToDataUrl, sanitizeCoverSvg } from '../../src/shared/safe-cover-svg'
import type { ModelProfile } from '../../src/shared/ipc-channels'
import type { CreativeStrategy, GenerationReasoningStage } from '../../src/shared/reasoning-types'
import { isLocalModelEndpoint } from '../../src/shared/provider-presets'
import { LLMFactory } from '../llm/llm-factory'
import { resolveGenerationParameters } from '../llm/generation-parameter-policy'
import type { LLMResponse } from '../llm/provider.interface'
import { avatarMime, detectAvatarExtension, type AvatarImageExtension } from './avatar-image'

const COVER_DIR_NAME = 'cover'
const COVER_JSON_NAME = 'cover.json'
const MAX_COVER_JSON_BYTES = 256 * 1024
const COVER_JPEG_QUALITY = 86
const ROUTE_B_MAX_TOKENS = 4_096
const ROUTE_A_MAX_TOKENS = 8_192
const ROUTE_B_CLOUD_TIMEOUT_MS = 180_000
const ROUTE_A_CLOUD_TIMEOUT_MS = 240_000
const LOCAL_COVER_TIMEOUT_MS = 240_000
const READ_CHUNK_BYTES = 64 * 1024

const hashBytes = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')

function stripExtendedPrefix(value: string): string {
  if (process.platform !== 'win32') return value
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`
  if (value.startsWith('\\\\?\\')) return value.slice(4)
  return value
}

const normalizePath = (value: string): string => {
  const resolved = path.resolve(stripExtendedPrefix(value))
  return process.platform === 'win32' ? resolved.toLocaleLowerCase('en-US') : resolved
}

function contained(root: string, candidate: string): boolean {
  const relative = path.relative(normalizePath(root), normalizePath(candidate))
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function assertSafePathSegments(location: string, expected: 'file' | 'directory' | 'either' = 'either'): void {
  const absolute = path.resolve(stripExtendedPrefix(location))
  let cursor = path.parse(absolute).root
  const parts = absolute.slice(cursor.length).split(path.sep).filter(Boolean)
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part)
    try {
      const info = fs.lstatSync(cursor)
      if (info.isSymbolicLink()) throw new Error('BOOK_COVER_UNSAFE_PATH')
      if (index < parts.length - 1 && !info.isDirectory()) throw new Error('BOOK_COVER_UNSAFE_PATH')
      if (index === parts.length - 1 && expected !== 'either') {
        if (expected === 'file' && !info.isFile()) throw new Error('BOOK_COVER_UNSAFE_PATH')
        if (expected === 'directory' && !info.isDirectory()) throw new Error('BOOK_COVER_UNSAFE_PATH')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

function assertPhysicalDirectory(directory: string, root: string): void {
  const info = fs.lstatSync(directory, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('BOOK_COVER_UNSAFE_PATH')
  const canonical = fs.realpathSync.native(directory)
  if (normalizePath(canonical) !== normalizePath(directory)) throw new Error('BOOK_COVER_UNSAFE_PATH')
  if (normalizePath(directory) !== normalizePath(root) && !contained(root, directory)) {
    throw new Error('BOOK_COVER_UNSAFE_PATH')
  }
}

function statIfExists(target: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(target, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function readPhysicalFile(file: string, root: string, maxBytes: number): Buffer {
  const before = fs.lstatSync(file, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) throw new Error('BOOK_COVER_UNSAFE_PATH')
  const canonicalRoot = fs.realpathSync.native(root)
  const canonicalFile = fs.realpathSync.native(file)
  if (!contained(root, file) || !contained(canonicalRoot, canonicalFile)) throw new Error('BOOK_COVER_UNSAFE_PATH')
  if (before.size > BigInt(maxBytes)) throw new Error('BOOK_COVER_FILE_TOO_LARGE')

  const fd = fs.openSync(file, 'r')
  try {
    const opened = fs.fstatSync(fd, { bigint: true })
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error('BOOK_COVER_UNSAFE_PATH')
    }
    if (opened.size > BigInt(maxBytes)) throw new Error('BOOK_COVER_FILE_TOO_LARGE')

    const chunks: Buffer[] = []
    let total = 0
    const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1))
    for (;;) {
      const read = fs.readSync(fd, scratch, 0, scratch.length, total)
      if (read === 0) break
      total += read
      if (total > maxBytes) throw new Error('BOOK_COVER_FILE_TOO_LARGE')
      chunks.push(Buffer.from(scratch.subarray(0, read)))
    }
    return Buffer.concat(chunks, total)
  } finally {
    fs.closeSync(fd)
  }
}

export function writeFileAtomic(target: string, bytes: Buffer): void {
  const directory = path.dirname(target)
  fs.mkdirSync(directory, { recursive: true })
  assertSafePathSegments(directory, 'directory')
  const temporary = `${target}.${randomUUID()}.tmp`
  let fd: number | null = null
  let renamed = false
  try {
    fd = fs.openSync(temporary, 'wx', 0o600)
    fs.writeFileSync(fd, bytes)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    fs.renameSync(temporary, target)
    renamed = true
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch { void 0 }
    }
    if (!renamed) {
      try { fs.rmSync(temporary, { force: true }) } catch { void 0 }
    }
  }
}

function imageFileNameFor(extension: AvatarImageExtension, sha256: string): BookCoverImageFileName {
  const ext = extension === 'jpeg' ? 'jpg' : extension
  return `cover-${sha256.slice(0, 16)}.${ext}`
}

function extensionMatchesFileName(extension: AvatarImageExtension, fileName: BookCoverImageFileName): boolean {
  if (fileName.endsWith('.png')) return extension === 'png'
  if (fileName.endsWith('.webp')) return extension === 'webp'
  return fileName.endsWith('.jpg') && (extension === 'jpg' || extension === 'jpeg')
}

function validBase64(value: string): boolean {
  return value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(value)
}

function safeErrorSummary(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 120)
  return 'UNKNOWN'
}

export interface CompressedCoverImage {
  bytes: Buffer
  extension: AvatarImageExtension
}

export function compressCoverImage(bytes: Buffer, extension: AvatarImageExtension): CompressedCoverImage {
  let image: ReturnType<typeof nativeImage.createFromBuffer>
  try {
    image = nativeImage.createFromBuffer(bytes)
  } catch {
    throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')
  }
  if (!image || image.isEmpty()) {
    throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')
  }
  const { width, height } = image.getSize()
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')
  }

  const normalizedExt: AvatarImageExtension = extension === 'jpeg' ? 'jpg' : extension
  const needsResize = width > BOOK_COVER_MAX_IMAGE_WIDTH || height > BOOK_COVER_MAX_IMAGE_HEIGHT
  if (!needsResize && normalizedExt === 'webp') {
    return { bytes, extension: 'webp' }
  }

  try {
    let target = image
    if (needsResize) {
      const scale = Math.min(BOOK_COVER_MAX_IMAGE_WIDTH / width, BOOK_COVER_MAX_IMAGE_HEIGHT / height)
      const resizedWidth = Math.min(BOOK_COVER_MAX_IMAGE_WIDTH, Math.max(1, Math.round(width * scale)))
      const resizedHeight = Math.min(BOOK_COVER_MAX_IMAGE_HEIGHT, Math.max(1, Math.round(height * scale)))
      target = image.resize({
        width: resizedWidth,
        height: resizedHeight,
        quality: 'good',
      })
    }
    const outputExt: AvatarImageExtension = normalizedExt === 'png' ? 'png' : 'jpg'
    const encoded = outputExt === 'png' ? target.toPNG() : target.toJPEG(COVER_JPEG_QUALITY)
    if (encoded.byteLength <= 0) {
      if (needsResize) throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')
      return { bytes, extension: normalizedExt }
    }
    if (!needsResize && encoded.byteLength >= bytes.byteLength) {
      return { bytes, extension: normalizedExt }
    }
    return {
      bytes: encoded,
      extension: outputExt,
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'BOOK_COVER_IMAGE_FORMAT_INVALID') throw error
    throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')
  }
}

export interface BookCoverStoryBrief {
  title: string
  genre: string
  subGenre: string
  targetAudience: string
  coreOutline: string
  worldSetting: string
  protagonistProfile: string
  premise: string
  writingStyle: string
  writingLanguage: 'zh-CN' | 'en-US'
  creativeStrategy?: CreativeStrategy
}

export type BookCoverLlmCaller = (
  model: ModelProfile,
  messages: Array<{ role: string; content: string }>,
  options: {
    maxTokens: number
    creativeStrategy?: CreativeStrategy
    reasoningStage?: GenerationReasoningStage
    signal?: AbortSignal
  },
) => Promise<LLMResponse>

export interface BookCoverServiceDependencies {
  compress?: (bytes: Buffer, extension: AvatarImageExtension) => CompressedCoverImage
  callLlm?: BookCoverLlmCaller
  writeFile?: (target: string, bytes: Buffer) => void
}

function defaultCallLlm(
  model: ModelProfile,
  messages: Array<{ role: string; content: string }>,
  options: {
    maxTokens: number
    creativeStrategy?: CreativeStrategy
    reasoningStage?: GenerationReasoningStage
    signal?: AbortSignal
  },
): Promise<LLMResponse> {
  const provider = LLMFactory.getProvider(model)
  const generationParams = resolveGenerationParameters(model, {
    maxTokens: options.maxTokens,
    reasoningStage: options.reasoningStage ?? 'general',
    creativeStrategy: options.creativeStrategy ?? 'auto',
  })
  return provider.generate(model, messages, {
    ...generationParams,
    signal: options.signal,
  })
}

function clipText(value: string, maxChars: number): string {
  const cleaned = value.trim()
  if (!cleaned) return ''
  return [...cleaned].slice(0, maxChars).join('')
}

function stripLeadingThinkBlocks(raw: string): string {
  let text = raw.trimStart()
  while (/^<think>[\s\S]*?<\/think>/iu.test(text)) {
    text = text.replace(/^<think>[\s\S]*?<\/think>/iu, '').trimStart()
  }
  return text.trim()
}

function buildStoryContextLines(brief: BookCoverStoryBrief, visualHint?: string): string {
  const parts: string[] = [
    `Title: ${clipText(brief.title, 80) || 'Untitled'}`,
  ]
  if (brief.genre.trim()) parts.push(`Genre: ${clipText(brief.genre, 40)}`)
  if (brief.subGenre.trim()) parts.push(`Subgenre: ${clipText(brief.subGenre, 60)}`)
  if (brief.targetAudience.trim()) parts.push(`Audience: ${clipText(brief.targetAudience, 60)}`)
  if (brief.coreOutline.trim()) parts.push(`Core outline: ${clipText(brief.coreOutline, 420)}`)
  if (brief.premise.trim()) parts.push(`Premise: ${clipText(brief.premise, 320)}`)
  if (brief.worldSetting.trim()) parts.push(`World setting: ${clipText(brief.worldSetting, 320)}`)
  if (brief.protagonistProfile.trim()) parts.push(`Protagonist: ${clipText(brief.protagonistProfile, 260)}`)
  if (brief.writingStyle.trim()) parts.push(`Style: ${clipText(brief.writingStyle, 160)}`)
  if (visualHint && visualHint.trim()) {
    parts.push(`Author visual hint: ${clipText(visualHint, BOOK_COVER_MAX_VISUAL_HINT_CHARS)}`)
  }
  return parts.join('\n')
}

function buildRouteBMessages(brief: BookCoverStoryBrief, visualHint?: string): Array<{ role: string; content: string }> {
  const isEnglish = brief.writingLanguage === 'en-US'
  const system = isEnglish
    ? 'You are a literary bookbinding designer. Output ONLY a strict JSON object with no markdown fences and no extra commentary.'
    : '你是一位克制、讲究排版的中文文学装帧设计师。只输出一个严格 JSON 对象，不要 markdown 代码块，不要解释文字。'

  const user = [
    isEnglish
      ? 'Design a minimalist paper-ink bookbinding cover scheme for the novel below.'
      : '请为下面这部小说设计纸墨装帧简封方案。',
    '',
    buildStoryContextLines(brief, visualHint),
    '',
    'Return ONLY JSON matching this exact schema:',
    '{',
    '  "tone": "navy" | "sand" | "sage" | "umber" | "paper",',
    '  "layout": "thread-bound" | "modern-obi" | "framed-emblem",',
    `  "sealText": "short volume seal, <= ${BOOK_COVER_MAX_SEAL_CHARS} characters",`,
    `  "tagline": "poetic cover obi tagline, <= ${BOOK_COVER_MAX_TAGLINE_CHARS} characters",`,
    '  "motifSvg": "<svg xmlns=\\"http://www.w3.org/2000/svg\\" viewBox=\\"0 0 120 120\\" fill=\\"none\\">...</svg>"',
    '}',
    'Rules for motifSvg:',
    '- Minimal geometric line-art emblem (4-12 primitives: path, circle, ellipse, rect, line, polyline, polygon).',
    '- Use ONLY stroke="currentColor" or fill="currentColor" with subtle opacity; NO background rectangle, NO text/tspan, NO comments, NO filters, NO external URLs.',
  ].join('\n')

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ]
}

function buildRouteAMessages(brief: BookCoverStoryBrief, visualHint?: string): Array<{ role: string; content: string }> {
  const isEnglish = brief.writingLanguage === 'en-US'
  const system = isEnglish
    ? 'You are a book cover illustrator. Output ONLY one self-contained SVG element (<svg ...>...</svg>) with no markdown fences and no surrounding prose.'
    : '你是一位小说封面插画设计师。只输出一个完整的 <svg ...>...</svg> 根元素，不要 markdown 代码块，不要多余解释文字。'

  const user = [
    isEnglish
      ? 'Create a rich, atmospheric 3:4 vector book cover (viewBox="0 0 300 400") for the novel below.'
      : '请为下面这部小说创作一幅 3:4 比例（viewBox="0 0 300 400"）的意象矢量封面。',
    '',
    buildStoryContextLines(brief, visualHint),
    '',
    'Strict SVG requirements:',
    '- Root element: <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"> ... </svg>.',
    '- Allowed tags ONLY: svg, g, defs, linearGradient, radialGradient, stop, clipPath, mask, path, rect, circle, ellipse, line, polyline, polygon, text, tspan.',
    '- Do NOT use <filter>, <style>, <script>, <image>, <foreignObject>, <animate>, <use>, XML comments (<!-- -->), inline style="", or any external URLs.',
    '- Include layered atmospheric scenery/symbolism matching the story plus clear serif title typography for the book title.',
  ].join('\n')

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ]
}

function unwrapOptionalJsonFence(value: string): string {
  const trimmed = value.trim()
  const match = /^```(?:json)?(?:\s*\r?\n|\s+)([\s\S]*?)```$/iu.exec(trimmed)
  return match ? match[1]!.trim() : trimmed
}

function parseRouteBJson(rawText: string, brief: BookCoverStoryBrief): {
  draft: Extract<BookCoverConfig, { kind: 'route-b' }>
  usedFallbackMotif: boolean
} | null {
  const jsonText = unwrapOptionalJsonFence(stripLeadingThinkBlocks(rawText))
  if (!jsonText) return null

  let parsed: Record<string, unknown>
  try {
    const candidate = JSON.parse(jsonText) as unknown
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null
    parsed = candidate as Record<string, unknown>
  } catch {
    return null
  }

  const hasValidTone = isBookCoverTone(parsed.tone)
  const hasValidLayout = isBookCoverRouteBLayout(parsed.layout)
  const tone: BookCoverTone = hasValidTone ? parsed.tone as BookCoverTone : defaultBookCoverTone(brief.title)
  const layout: BookCoverRouteBLayout = hasValidLayout ? parsed.layout as BookCoverRouteBLayout : 'thread-bound'
  const fallbackSeal = brief.writingLanguage === 'en-US' ? 'VOL I' : '初卷'
  const rawSeal = typeof parsed.sealText === 'string' ? trimCoverText(parsed.sealText, BOOK_COVER_MAX_SEAL_CHARS) : ''
  const rawTagline = typeof parsed.tagline === 'string' ? trimCoverText(parsed.tagline, BOOK_COVER_MAX_TAGLINE_CHARS) : ''
  const sealText = rawSeal || fallbackSeal
  const tagline = rawTagline

  let motifSvg = defaultRouteBMotifSvg(layout)
  let usedFallbackMotif = true
  if (typeof parsed.motifSvg === 'string' && parsed.motifSvg.trim()) {
    const cleanedMotif = extractRawSvgFromLlm(parsed.motifSvg)
    if (cleanedMotif) {
      const sanitized = sanitizeCoverSvg(cleanedMotif, 'route-b-motif')
      if (sanitized.ok) {
        motifSvg = sanitized.svg
        usedFallbackMotif = false
      }
    }
  }

  const hasRecognizedField = hasValidTone
    || hasValidLayout
    || rawSeal.length > 0
    || rawTagline.length > 0
    || !usedFallbackMotif
  if (!hasRecognizedField) return null

  return {
    draft: {
      version: 1,
      kind: 'route-b',
      tone,
      layout,
      sealText,
      tagline,
      motifSvg,
    },
    usedFallbackMotif,
  }
}

function extractRawSvgFromLlm(rawText: string): string | null {
  const stripped = stripLeadingThinkBlocks(rawText)
  const startMatch = /<svg(?:\s|>)/iu.exec(stripped)
  if (!startMatch) return null
  const endIndex = stripped.toLowerCase().lastIndexOf('</svg>')
  if (endIndex < startMatch.index) return null
  const slice = stripped.slice(startMatch.index, endIndex + '</svg>'.length)
  if (/<!doctype|<!entity|<!\[cdata\[|<\?/iu.test(slice)) return null

  let cleaned = slice
  let previous: string
  do {
    previous = cleaned
    cleaned = cleaned.replace(/<!--[\s\S]*?-->/gu, '')
  } while (cleaned !== previous)
  if (cleaned.includes('<!--') || cleaned.includes('-->')) return null
  return cleaned.trim()
}

export class BookCoverService {
  private readonly compress: (bytes: Buffer, extension: AvatarImageExtension) => CompressedCoverImage
  private readonly callLlm: BookCoverLlmCaller
  private readonly writeFile: (target: string, bytes: Buffer) => void

  constructor(dependencies: BookCoverServiceDependencies = {}) {
    this.compress = dependencies.compress ?? compressCoverImage
    this.callLlm = dependencies.callLlm ?? defaultCallLlm
    this.writeFile = dependencies.writeFile ?? writeFileAtomic
  }

  readFromProjectRoot(projectRoot: string): BookCoverReadResponse {
    try {
      const resolvedRoot = path.resolve(stripExtendedPrefix(projectRoot))
      assertPhysicalDirectory(resolvedRoot, resolvedRoot)
      const storageRoot = path.join(resolvedRoot, CANONICAL_PROJECT_DIRECTORY)
      if (!statIfExists(storageRoot)) return { success: true, cover: { config: DEFAULT_BOOK_COVER } }
      assertPhysicalDirectory(storageRoot, resolvedRoot)
      return this.readFromStorageRoot(storageRoot)
    } catch (error) {
      console.error('[BookCoverService] readFromProjectRoot failed:', safeErrorSummary(error))
      return { success: false, failure: { code: 'BOOK_COVER_READ_FAILED' } }
    }
  }

  readFromStorageRoot(storageRoot: string): BookCoverReadResponse {
    try {
      const resolvedStorage = path.resolve(stripExtendedPrefix(storageRoot))
      assertPhysicalDirectory(resolvedStorage, resolvedStorage)
      const coverDir = path.join(resolvedStorage, COVER_DIR_NAME)
      if (!statIfExists(coverDir)) return { success: true, cover: { config: DEFAULT_BOOK_COVER } }
      assertPhysicalDirectory(coverDir, resolvedStorage)
      const jsonPath = path.join(coverDir, COVER_JSON_NAME)
      if (!statIfExists(jsonPath)) return { success: true, cover: { config: DEFAULT_BOOK_COVER } }
      const rawBytes = readPhysicalFile(jsonPath, coverDir, MAX_COVER_JSON_BYTES)
      const parsed = JSON.parse(rawBytes.toString('utf8')) as unknown
      const validated = validateBookCoverConfig(parsed)
      if (!validated.ok) return { success: false, failure: { code: 'BOOK_COVER_READ_FAILED' } }
      const { config } = validated

      if (config.kind === 'route-a') {
        return { success: true, cover: { config, svgDataUrl: coverSvgToDataUrl(config.svg) } }
      }
      if (config.kind === 'image') {
        const imagePath = path.join(coverDir, config.fileName)
        if (!statIfExists(imagePath)) return { success: false, failure: { code: 'BOOK_COVER_READ_FAILED' } }
        const imageBytes = readPhysicalFile(imagePath, coverDir, BOOK_COVER_MAX_IMAGE_INPUT_BYTES)
        const extension = detectAvatarExtension(imageBytes)
        if (!extension || !extensionMatchesFileName(extension, config.fileName)
          || imageBytes.byteLength !== config.byteSize || hashBytes(imageBytes) !== config.sha256) {
          return { success: false, failure: { code: 'BOOK_COVER_READ_FAILED' } }
        }
        const mime = avatarMime(extension)
        return {
          success: true,
          cover: {
            config,
            imageDataUrl: `data:${mime};base64,${imageBytes.toString('base64')}`,
          },
        }
      }
      return { success: true, cover: { config } }
    } catch (error) {
      console.error('[BookCoverService] readFromStorageRoot failed:', safeErrorSummary(error))
      return { success: false, failure: { code: 'BOOK_COVER_READ_FAILED' } }
    }
  }

  async previewImageFile(filePath: string): Promise<BookCoverPickedImage> {
    assertSafePathSegments(filePath, 'file')
    const before = await fs.promises.lstat(filePath, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink() || before.size <= 0n) {
      throw new Error('BOOK_COVER_IMAGE_READ_FAILED')
    }
    if (before.size > BigInt(BOOK_COVER_MAX_IMAGE_INPUT_BYTES)) {
      throw new Error('BOOK_COVER_IMAGE_TOO_LARGE')
    }
    const handle = await fs.promises.open(filePath, 'r')
    try {
      const opened = await handle.stat({ bigint: true })
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
        throw new Error('BOOK_COVER_IMAGE_READ_FAILED')
      }
      const byteLength = Number(opened.size)
      const bytes = Buffer.alloc(byteLength)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) throw new Error('BOOK_COVER_IMAGE_READ_FAILED')
        offset += bytesRead
      }
      const extension = detectAvatarExtension(bytes)
      if (!extension) throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')
      const compressed = this.compress(bytes, extension)
      const finalExt = detectAvatarExtension(compressed.bytes)
      if (!finalExt) throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')
      const mime = avatarMime(finalExt)
      const base64 = compressed.bytes.toString('base64')
      return {
        mime,
        base64,
        dataUrl: `data:${mime};base64,${base64}`,
        byteSize: compressed.bytes.byteLength,
      }
    } finally {
      await handle.close()
    }
  }

  saveToStorageRoot(storageRoot: string, input: BookCoverSaveInput): BookCoverView {
    const resolvedStorage = path.resolve(stripExtendedPrefix(storageRoot))
    assertPhysicalDirectory(resolvedStorage, resolvedStorage)
    if (!input || typeof input !== 'object') throw new Error('BOOK_COVER_SAVE_FAILED')

    if (input.kind === 'default') {
      return this.resetInStorageRoot(resolvedStorage)
    }

    const coverDir = path.join(resolvedStorage, COVER_DIR_NAME)
    if (fs.existsSync(coverDir)) {
      assertPhysicalDirectory(coverDir, resolvedStorage)
    } else {
      fs.mkdirSync(coverDir, { recursive: true })
      assertPhysicalDirectory(coverDir, resolvedStorage)
    }

    if (input.kind === 'route-b') {
      const validated = validateBookCoverConfig({
        version: 1,
        kind: 'route-b',
        tone: input.tone,
        layout: input.layout,
        sealText: input.sealText,
        tagline: input.tagline,
        ...(input.motifSvg !== undefined ? { motifSvg: input.motifSvg } : {}),
      })
      if (!validated.ok) throw new Error('BOOK_COVER_SAVE_FAILED')
      this.writeFile(path.join(coverDir, COVER_JSON_NAME), Buffer.from(JSON.stringify(validated.config, null, 2), 'utf8'))
      this.cleanupImageSiblings(coverDir, null)
      return { config: validated.config }
    }

    if (input.kind === 'route-a') {
      const validated = validateBookCoverConfig({
        version: 1,
        kind: 'route-a',
        svg: input.svg,
        ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      })
      if (!validated.ok || validated.config.kind !== 'route-a') throw new Error('BOOK_COVER_SAVE_FAILED')
      const svgDataUrl = coverSvgToDataUrl(validated.config.svg)
      this.writeFile(path.join(coverDir, COVER_JSON_NAME), Buffer.from(JSON.stringify(validated.config, null, 2), 'utf8'))
      this.cleanupImageSiblings(coverDir, null)
      return {
        config: validated.config,
        svgDataUrl,
      }
    }

    if (input.kind === 'image') {
      if (input.base64 === undefined) {
        const current = this.readFromStorageRoot(resolvedStorage)
        if (!current.success || current.cover.config.kind !== 'image' || !current.cover.imageDataUrl) {
          throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')
        }
        const nextConfig: Extract<BookCoverConfig, { kind: 'image' }> = {
          ...current.cover.config,
          showTitleOverlay: Boolean(input.showTitleOverlay),
        }
        this.writeFile(path.join(coverDir, COVER_JSON_NAME), Buffer.from(JSON.stringify(nextConfig, null, 2), 'utf8'))
        return { config: nextConfig, imageDataUrl: current.cover.imageDataUrl }
      }

      if (typeof input.base64 !== 'string' || !validBase64(input.base64)) {
        throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')
      }
      if (input.base64.length > Math.ceil(BOOK_COVER_MAX_IMAGE_INPUT_BYTES * 4 / 3) + 4) {
        throw new Error('BOOK_COVER_IMAGE_TOO_LARGE')
      }
      const rawBytes = Buffer.from(input.base64, 'base64')
      if (!rawBytes.length) throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')
      if (rawBytes.length > BOOK_COVER_MAX_IMAGE_INPUT_BYTES) throw new Error('BOOK_COVER_IMAGE_TOO_LARGE')
      const extension = detectAvatarExtension(rawBytes)
      if (!extension) throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')
      const compressed = this.compress(rawBytes, extension)
      const finalExt = detectAvatarExtension(compressed.bytes)
      if (!finalExt) throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')

      const sha256 = hashBytes(compressed.bytes)
      const fileName = imageFileNameFor(finalExt, sha256)
      const config: Extract<BookCoverConfig, { kind: 'image' }> = {
        version: 1,
        kind: 'image',
        fileName,
        sha256,
        byteSize: compressed.bytes.byteLength,
        showTitleOverlay: Boolean(input.showTitleOverlay),
      }
      const targetImagePath = path.join(coverDir, fileName)
      const previous = this.readFromStorageRoot(resolvedStorage)
      const reusingActiveImage = previous.success
        && previous.cover.config.kind === 'image'
        && previous.cover.config.fileName === fileName
        && previous.cover.config.sha256 === sha256
      let wroteNewImage = false
      if (!reusingActiveImage) {
        this.writeFile(targetImagePath, compressed.bytes)
        wroteNewImage = true
      }
      try {
        this.writeFile(path.join(coverDir, COVER_JSON_NAME), Buffer.from(JSON.stringify(config, null, 2), 'utf8'))
      } catch (error) {
        if (wroteNewImage) {
          try { fs.rmSync(targetImagePath, { force: true }) } catch { void 0 }
        }
        throw error
      }
      this.cleanupImageSiblings(coverDir, fileName)
      const mime = avatarMime(finalExt)
      return {
        config,
        imageDataUrl: `data:${mime};base64,${compressed.bytes.toString('base64')}`,
      }
    }

    throw new Error('BOOK_COVER_SAVE_FAILED')
  }

  resetInStorageRoot(storageRoot: string): BookCoverView {
    const resolvedStorage = path.resolve(stripExtendedPrefix(storageRoot))
    assertPhysicalDirectory(resolvedStorage, resolvedStorage)
    const coverDir = path.join(resolvedStorage, COVER_DIR_NAME)
    if (!statIfExists(coverDir)) return { config: DEFAULT_BOOK_COVER }
    assertPhysicalDirectory(coverDir, resolvedStorage)
    const jsonPath = path.join(coverDir, COVER_JSON_NAME)
    const jsonInfo = statIfExists(jsonPath)
    if (jsonInfo) {
      if (!jsonInfo.isFile() || jsonInfo.isSymbolicLink()) {
        throw new Error('BOOK_COVER_UNSAFE_PATH')
      }
      fs.unlinkSync(jsonPath)
    }
    if (statIfExists(jsonPath)) {
      throw new Error('BOOK_COVER_SAVE_FAILED')
    }
    this.cleanupImageSiblings(coverDir, null)
    try {
      if (fs.readdirSync(coverDir).length === 0) fs.rmdirSync(coverDir)
    } catch {
      void 0
    }
    return { config: DEFAULT_BOOK_COVER }
  }

  async generateAiCover(
    request: BookCoverGenerateRequest,
    model: ModelProfile,
    brief: BookCoverStoryBrief,
    externalSignal?: AbortSignal,
    gate?: ReasoningReadiness,
  ): Promise<BookCoverGenerateResponse> {
    const isRouteB = request.route === 'route-b'
    let timeoutMs = ROUTE_A_CLOUD_TIMEOUT_MS
    if (isLocalModelEndpoint(model)) {
      timeoutMs = LOCAL_COVER_TIMEOUT_MS
    } else if (isRouteB) {
      timeoutMs = ROUTE_B_CLOUD_TIMEOUT_MS
    }
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const onExternalAbort = () => controller.abort()
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort()
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }

    try {
      const messages = isRouteB
        ? buildRouteBMessages(brief, request.visualHint)
        : buildRouteAMessages(brief, request.visualHint)
      const response = await this.callLlm(model, messages, {
        maxTokens: isRouteB ? ROUTE_B_MAX_TOKENS : ROUTE_A_MAX_TOKENS,
        creativeStrategy: brief.creativeStrategy,
        reasoningStage: isRouteB ? 'extraction' : 'general',
        signal: controller.signal,
      })

      if (timedOut) {
        return { success: false, failure: { code: 'CONNECTION_TIMED_OUT' } }
      }
      if (!response.success && (
        response.httpFailure
          ? isInsufficientBalance(response.httpFailure)
          : response.advice === 'error.connectionTestNoBalance'
      )) {
        return { success: false, failure: { code: 'GENERATION_PROVIDER_NO_BALANCE' } }
      }
      const fingerprint = gate && resolveAutoProbeFingerprint(model)
      if (gate && fingerprint && !controller.signal.aborted) {
        if (response.thinking || response.usage?.reasoningTokens) gate.invalidateNegativeCache(model.id, fingerprint, model.apiKey)
        const failure = response.httpFailure
        if (failure && !response.content?.trim()) {
          const { reasoning } = resolveGenerationParameters(model, {
            reasoningStage: isRouteB ? 'extraction' : 'general', creativeStrategy: brief.creativeStrategy,
          })
          if (reasoning && reasoningFieldRejected(failure.status, failure.body, reasoning)) gate.quarantineDirective(model.id, fingerprint, reasoning, model.apiKey)
        }
      }
      if (!response.success || !response.content?.trim()) {
        return { success: false, failure: { code: 'BOOK_COVER_AI_FAILED' } }
      }

      if (isRouteB) {
        const parsedRouteB = parseRouteBJson(response.content, brief)
        if (!parsedRouteB) {
          return { success: false, failure: { code: 'BOOK_COVER_AI_FAILED' } }
        }
        return {
          success: true,
          route: 'route-b',
          draft: parsedRouteB.draft,
          ...(parsedRouteB.usedFallbackMotif ? { usedFallbackMotif: true } : {}),
          modelId: model.id,
        }
      }

      const extracted = extractRawSvgFromLlm(response.content)
      if (!extracted) {
        return { success: false, failure: { code: 'BOOK_COVER_AI_SVG_INVALID' } }
      }
      const sanitized = sanitizeCoverSvg(extracted, 'route-a-full')
      if (!sanitized.ok) {
        return { success: false, failure: { code: 'BOOK_COVER_AI_SVG_INVALID' } }
      }
      return {
        success: true,
        route: 'route-a',
        draft: {
          version: 1,
          kind: 'route-a',
          svg: sanitized.svg,
          modelId: model.id,
        },
        svgDataUrl: coverSvgToDataUrl(sanitized.svg),
        modelId: model.id,
      }
    } catch (error) {
      if (timedOut) {
        return { success: false, failure: { code: 'CONNECTION_TIMED_OUT' } }
      }
      console.error('[BookCoverService] generateAiCover failed:', safeErrorSummary(error))
      return { success: false, failure: { code: 'BOOK_COVER_AI_FAILED' } }
    } finally {
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }

  private cleanupImageSiblings(coverDir: string, keepFileName: BookCoverImageFileName | null): void {
    let entries: string[]
    try {
      entries = fs.readdirSync(coverDir)
    } catch {
      return
    }
    for (const candidate of entries) {
      if (candidate === keepFileName) continue
      const isManagedImage = BOOK_COVER_IMAGE_FILE_NAME_PATTERN.test(candidate)
      const isStaleTemp = candidate.endsWith('.tmp')
      if (!isManagedImage && !isStaleTemp) continue
      const target = path.join(coverDir, candidate)
      try {
        const info = fs.lstatSync(target)
        if (!info.isFile() || info.isSymbolicLink()) continue
        fs.rmSync(target, { force: true })
      } catch {
        void 0
      }
    }
  }
}
