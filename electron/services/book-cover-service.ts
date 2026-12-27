import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { nativeImage } from 'electron'
import {
  BOOK_COVER_IMAGE_FILE_NAMES,
  BOOK_COVER_MAX_IMAGE_HEIGHT,
  BOOK_COVER_MAX_IMAGE_INPUT_BYTES,
  BOOK_COVER_MAX_IMAGE_WIDTH,
  BOOK_COVER_MAX_SEAL_CHARS,
  BOOK_COVER_MAX_TAGLINE_CHARS,
  BOOK_COVER_MAX_VISUAL_HINT_CHARS,
  BOOK_COVER_TONES,
  DEFAULT_BOOK_COVER,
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
  type BookCoverRouteBLayout,
  type BookCoverSaveInput,
  type BookCoverTone,
  type BookCoverView,
} from '../../src/shared/book-cover'
import { CANONICAL_PROJECT_DIRECTORY } from '../../src/shared/project-format'
import { coverSvgToDataUrl, sanitizeCoverSvg } from '../../src/shared/safe-cover-svg'
import type { ModelProfile } from '../../src/shared/ipc-channels'
import type { CreativeStrategy } from '../../src/shared/reasoning-types'
import { isLocalModelEndpoint } from '../../src/shared/provider-presets'
import { LLMFactory } from '../llm/llm-factory'
import { resolveGenerationParameters } from '../llm/generation-parameter-policy'
import type { LLMResponse } from '../llm/provider.interface'
import { avatarMime, detectAvatarExtension, type AvatarImageExtension } from './avatar-image'

const COVER_DIR_NAME = 'cover'
const COVER_JSON_NAME = 'cover.json'
const MAX_COVER_JSON_BYTES = 256 * 1024
const COVER_JPEG_QUALITY = 86
const ROUTE_B_MAX_TOKENS = 2_048
const ROUTE_A_MAX_TOKENS = 8_192
const ROUTE_B_CLOUD_TIMEOUT_MS = 45_000
const ROUTE_A_CLOUD_TIMEOUT_MS = 120_000
const LOCAL_COVER_TIMEOUT_MS = 150_000

const hashBytes = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')
const normalizePath = (value: string): string => process.platform === 'win32'
  ? path.resolve(value).toLocaleLowerCase('en-US')
  : path.resolve(value)

function contained(root: string, candidate: string): boolean {
  const relative = path.relative(normalizePath(root), normalizePath(candidate))
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function assertSafePathSegments(location: string, expected: 'file' | 'directory' | 'either' = 'either'): void {
  const absolute = path.resolve(location)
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

function readPhysicalFile(file: string, root: string, maxBytes: number): Buffer {
  const info = fs.lstatSync(file, { bigint: true })
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw new Error('BOOK_COVER_UNSAFE_PATH')
  const canonicalRoot = fs.realpathSync.native(root)
  const canonicalFile = fs.realpathSync.native(file)
  if (!contained(root, file) || !contained(canonicalRoot, canonicalFile)) throw new Error('BOOK_COVER_UNSAFE_PATH')
  if (info.size > BigInt(maxBytes)) throw new Error('BOOK_COVER_FILE_TOO_LARGE')
  return fs.readFileSync(file)
}

function writeFileAtomic(target: string, bytes: Buffer): void {
  const directory = path.dirname(target)
  fs.mkdirSync(directory, { recursive: true })
  assertSafePathSegments(directory, 'directory')
  const temporary = `${target}.${randomUUID()}.tmp`
  const fd = fs.openSync(temporary, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, bytes)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(temporary, target)
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }) } catch { void 0 }
    throw error
  }
}

function imageFileNameForExtension(extension: AvatarImageExtension): BookCoverImageFileName {
  if (extension === 'png') return 'cover.png'
  if (extension === 'webp') return 'cover.webp'
  return 'cover.jpg'
}

function extensionMatchesFileName(extension: AvatarImageExtension, fileName: BookCoverImageFileName): boolean {
  if (fileName === 'cover.png') return extension === 'png'
  if (fileName === 'cover.webp') return extension === 'webp'
  return extension === 'jpg' || extension === 'jpeg'
}

function validBase64(value: string): boolean {
  return value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(value)
}

export interface CompressedCoverImage {
  bytes: Buffer
  extension: AvatarImageExtension
}

export function compressCoverImage(bytes: Buffer, extension: AvatarImageExtension): CompressedCoverImage {
  const unchanged = (): CompressedCoverImage => ({ bytes, extension: extension === 'jpeg' ? 'jpg' : extension })
  try {
    const image = nativeImage.createFromBuffer(bytes)
    if (!image || image.isEmpty()) return unchanged()
    const { width, height } = image.getSize()
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return unchanged()
    const needsResize = width > BOOK_COVER_MAX_IMAGE_WIDTH || height > BOOK_COVER_MAX_IMAGE_HEIGHT
    if (!needsResize && extension === 'webp') return unchanged()
    let target = image
    if (needsResize) {
      const scale = Math.min(BOOK_COVER_MAX_IMAGE_WIDTH / width, BOOK_COVER_MAX_IMAGE_HEIGHT / height)
      target = image.resize({
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
        quality: 'good',
      })
    }
    const encoded = extension === 'png' ? target.toPNG() : target.toJPEG(COVER_JPEG_QUALITY)
    if (encoded.byteLength <= 0) return unchanged()
    if (!needsResize && encoded.byteLength >= bytes.byteLength) return unchanged()
    return {
      bytes: encoded,
      extension: extension === 'png' ? 'png' : 'jpg',
    }
  } catch {
    return unchanged()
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
  options: { maxTokens: number; creativeStrategy?: CreativeStrategy; signal?: AbortSignal },
) => Promise<LLMResponse>

export interface BookCoverServiceDependencies {
  compress?: (bytes: Buffer, extension: AvatarImageExtension) => CompressedCoverImage
  callLlm?: BookCoverLlmCaller
}

function defaultCallLlm(
  model: ModelProfile,
  messages: Array<{ role: string; content: string }>,
  options: { maxTokens: number; creativeStrategy?: CreativeStrategy; signal?: AbortSignal },
): Promise<LLMResponse> {
  const provider = LLMFactory.getProvider(model)
  const generationParams = resolveGenerationParameters(model, {
    maxTokens: options.maxTokens,
    reasoningStage: 'general',
    creativeStrategy: options.creativeStrategy ?? 'auto',
  })
  return provider.generate(model, messages, {
    ...generationParams,
    signal: options.signal,
  })
}

function fallbackToneForTitle(title: string): BookCoverTone {
  let hash = 0
  for (const char of title) hash = (hash * 31 + char.codePointAt(0)!) >>> 0
  return BOOK_COVER_TONES[hash % BOOK_COVER_TONES.length]!
}

function clipText(value: string, maxChars: number): string {
  const cleaned = value.trim()
  if (!cleaned) return ''
  return [...cleaned].slice(0, maxChars).join('')
}

function stripThinkBlocks(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/giu, '').trim()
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
    '- Do NOT use <filter>, <style>, <script>, <image>, <foreignObject>, <animate>, XML comments (<!-- -->), inline style="", or any external URLs.',
    '- Include layered atmospheric scenery/symbolism matching the story plus clear serif title typography for the book title.',
  ].join('\n')

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ]
}

function parseRouteBJson(rawText: string, brief: BookCoverStoryBrief): {
  draft: Extract<BookCoverConfig, { kind: 'route-b' }>
  usedFallbackMotif: boolean
} {
  const stripped = stripThinkBlocks(rawText)
  const firstBrace = stripped.indexOf('{')
  const lastBrace = stripped.lastIndexOf('}')
  let parsed: Record<string, unknown> = {}
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const candidate = JSON.parse(stripped.slice(firstBrace, lastBrace + 1)) as unknown
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>
      }
    } catch {
      parsed = {}
    }
  }

  const tone: BookCoverTone = isBookCoverTone(parsed.tone) ? parsed.tone : fallbackToneForTitle(brief.title)
  const layout: BookCoverRouteBLayout = isBookCoverRouteBLayout(parsed.layout) ? parsed.layout : 'thread-bound'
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
  const stripped = stripThinkBlocks(rawText)
  const startMatch = /<svg(?:\s|>)/iu.exec(stripped)
  if (!startMatch) return null
  const endIndex = stripped.toLowerCase().lastIndexOf('</svg>')
  if (endIndex < startMatch.index) return null
  const slice = stripped.slice(startMatch.index, endIndex + '</svg>'.length)
  if (/<!doctype|<!entity|<!\[cdata\[|<\?/iu.test(slice)) return null
  return slice.replace(/<!--[\s\S]*?-->/gu, '').trim()
}

export class BookCoverService {
  private readonly compress: (bytes: Buffer, extension: AvatarImageExtension) => CompressedCoverImage
  private readonly callLlm: BookCoverLlmCaller

  constructor(dependencies: BookCoverServiceDependencies = {}) {
    this.compress = dependencies.compress ?? compressCoverImage
    this.callLlm = dependencies.callLlm ?? defaultCallLlm
  }

  readFromProjectRoot(projectRoot: string): BookCoverView {
    try {
      const resolvedRoot = path.resolve(projectRoot)
      assertPhysicalDirectory(resolvedRoot, resolvedRoot)
      const storageRoot = path.join(resolvedRoot, CANONICAL_PROJECT_DIRECTORY)
      if (!fs.existsSync(storageRoot)) return { config: DEFAULT_BOOK_COVER }
      assertPhysicalDirectory(storageRoot, resolvedRoot)
      return this.readFromStorageRoot(storageRoot)
    } catch {
      return { config: DEFAULT_BOOK_COVER }
    }
  }

  readFromStorageRoot(storageRoot: string): BookCoverView {
    try {
      const resolvedStorage = path.resolve(storageRoot)
      assertPhysicalDirectory(resolvedStorage, resolvedStorage)
      const coverDir = path.join(resolvedStorage, COVER_DIR_NAME)
      if (!fs.existsSync(coverDir)) return { config: DEFAULT_BOOK_COVER }
      assertPhysicalDirectory(coverDir, resolvedStorage)
      const jsonPath = path.join(coverDir, COVER_JSON_NAME)
      if (!fs.existsSync(jsonPath)) return { config: DEFAULT_BOOK_COVER }
      const rawBytes = readPhysicalFile(jsonPath, coverDir, MAX_COVER_JSON_BYTES)
      const parsed = JSON.parse(rawBytes.toString('utf8')) as unknown
      const validated = validateBookCoverConfig(parsed)
      if (!validated.ok) return { config: DEFAULT_BOOK_COVER }
      const { config } = validated

      if (config.kind === 'route-a') {
        return { config, svgDataUrl: coverSvgToDataUrl(config.svg) }
      }
      if (config.kind === 'image') {
        const imagePath = path.join(coverDir, config.fileName)
        if (!fs.existsSync(imagePath)) return { config: DEFAULT_BOOK_COVER }
        const imageBytes = readPhysicalFile(imagePath, coverDir, BOOK_COVER_MAX_IMAGE_INPUT_BYTES)
        const extension = detectAvatarExtension(imageBytes)
        if (!extension || !extensionMatchesFileName(extension, config.fileName)
          || imageBytes.byteLength !== config.byteSize || hashBytes(imageBytes) !== config.sha256) {
          return { config: DEFAULT_BOOK_COVER }
        }
        const mime = avatarMime(extension)
        return {
          config,
          imageDataUrl: `data:${mime};base64,${imageBytes.toString('base64')}`,
        }
      }
      return { config }
    } catch {
      return { config: DEFAULT_BOOK_COVER }
    }
  }

  async previewImageFile(filePath: string): Promise<BookCoverPickedImage> {
    assertSafePathSegments(filePath, 'file')
    const before = await fs.promises.lstat(filePath)
    if (!before.isFile() || before.isSymbolicLink() || before.size <= 0) {
      throw new Error('BOOK_COVER_IMAGE_READ_FAILED')
    }
    if (before.size > BOOK_COVER_MAX_IMAGE_INPUT_BYTES) {
      throw new Error('BOOK_COVER_IMAGE_TOO_LARGE')
    }
    const handle = await fs.promises.open(filePath, 'r')
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.size !== before.size) {
        throw new Error('BOOK_COVER_IMAGE_READ_FAILED')
      }
      const bytes = Buffer.alloc(opened.size)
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
    const resolvedStorage = path.resolve(storageRoot)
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
      writeFileAtomic(path.join(coverDir, COVER_JSON_NAME), Buffer.from(JSON.stringify(validated.config, null, 2), 'utf8'))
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
      writeFileAtomic(path.join(coverDir, COVER_JSON_NAME), Buffer.from(JSON.stringify(validated.config, null, 2), 'utf8'))
      this.cleanupImageSiblings(coverDir, null)
      return {
        config: validated.config,
        svgDataUrl: coverSvgToDataUrl(validated.config.svg),
      }
    }

    if (input.kind === 'image') {
      if (input.base64 === undefined) {
        const current = this.readFromStorageRoot(resolvedStorage)
        if (current.config.kind !== 'image' || !current.imageDataUrl) {
          throw new Error('BOOK_COVER_IMAGE_FORMAT_INVALID')
        }
        const nextConfig: Extract<BookCoverConfig, { kind: 'image' }> = {
          ...current.config,
          showTitleOverlay: Boolean(input.showTitleOverlay),
        }
        writeFileAtomic(path.join(coverDir, COVER_JSON_NAME), Buffer.from(JSON.stringify(nextConfig, null, 2), 'utf8'))
        return { config: nextConfig, imageDataUrl: current.imageDataUrl }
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
      const fileName = imageFileNameForExtension(finalExt)
      const config: Extract<BookCoverConfig, { kind: 'image' }> = {
        version: 1,
        kind: 'image',
        fileName,
        sha256: hashBytes(compressed.bytes),
        byteSize: compressed.bytes.byteLength,
        showTitleOverlay: Boolean(input.showTitleOverlay),
      }
      writeFileAtomic(path.join(coverDir, fileName), compressed.bytes)
      writeFileAtomic(path.join(coverDir, COVER_JSON_NAME), Buffer.from(JSON.stringify(config, null, 2), 'utf8'))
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
    const resolvedStorage = path.resolve(storageRoot)
    assertPhysicalDirectory(resolvedStorage, resolvedStorage)
    const coverDir = path.join(resolvedStorage, COVER_DIR_NAME)
    if (!fs.existsSync(coverDir)) return { config: DEFAULT_BOOK_COVER }
    assertPhysicalDirectory(coverDir, resolvedStorage)
    const jsonPath = path.join(coverDir, COVER_JSON_NAME)
    if (fs.existsSync(jsonPath)) {
      assertSafePathSegments(jsonPath, 'file')
      fs.rmSync(jsonPath, { force: true })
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
        signal: controller.signal,
      })

      if (timedOut) {
        return { success: false, failure: { code: 'CONNECTION_TIMED_OUT' }, reasonCode: 'TIMEOUT' }
      }
      if (!response.success || !response.content?.trim()) {
        return { success: false, failure: { code: 'BOOK_COVER_AI_FAILED' }, reasonCode: 'PROVIDER_FAILED' }
      }

      if (isRouteB) {
        const { draft, usedFallbackMotif } = parseRouteBJson(response.content, brief)
        return {
          success: true,
          route: 'route-b',
          draft,
          ...(usedFallbackMotif ? { usedFallbackMotif: true } : {}),
          modelId: model.id,
        }
      }

      const extracted = extractRawSvgFromLlm(response.content)
      if (!extracted) {
        return { success: false, failure: { code: 'BOOK_COVER_AI_SVG_INVALID' }, reasonCode: 'SVG_INVALID' }
      }
      const sanitized = sanitizeCoverSvg(extracted, 'route-a-full')
      if (!sanitized.ok) {
        return { success: false, failure: { code: 'BOOK_COVER_AI_SVG_INVALID' }, reasonCode: 'SVG_INVALID' }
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
    } catch {
      if (timedOut) {
        return { success: false, failure: { code: 'CONNECTION_TIMED_OUT' }, reasonCode: 'TIMEOUT' }
      }
      return { success: false, failure: { code: 'BOOK_COVER_AI_FAILED' }, reasonCode: 'PROVIDER_FAILED' }
    } finally {
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }

  private cleanupImageSiblings(coverDir: string, keepFileName: BookCoverImageFileName | null): void {
    for (const candidate of BOOK_COVER_IMAGE_FILE_NAMES) {
      if (candidate === keepFileName) continue
      const target = path.join(coverDir, candidate)
      if (!fs.existsSync(target)) continue
      try {
        assertSafePathSegments(target, 'file')
        fs.rmSync(target, { force: true })
      } catch {
        void 0
      }
    }
  }
}
