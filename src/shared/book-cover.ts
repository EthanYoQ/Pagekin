import type { Failure } from './failure'
import { sanitizeCoverSvg } from './safe-cover-svg'

export const BOOK_COVER_TONES = ['navy', 'sand', 'sage', 'umber', 'paper'] as const
export type BookCoverTone = typeof BOOK_COVER_TONES[number]

export const BOOK_COVER_ROUTE_B_LAYOUTS = ['thread-bound', 'modern-obi', 'framed-emblem'] as const
export type BookCoverRouteBLayout = typeof BOOK_COVER_ROUTE_B_LAYOUTS[number]

export const BOOK_COVER_IMAGE_FILE_NAMES = ['cover.png', 'cover.jpg', 'cover.webp'] as const
export type BookCoverImageFileName = typeof BOOK_COVER_IMAGE_FILE_NAMES[number]

export const BOOK_COVER_MAX_SEAL_CHARS = 6
export const BOOK_COVER_MAX_TAGLINE_CHARS = 12
export const BOOK_COVER_MAX_IMAGE_INPUT_BYTES = 10 * 1024 * 1024
export const BOOK_COVER_MAX_IMAGE_WIDTH = 900
export const BOOK_COVER_MAX_IMAGE_HEIGHT = 1200
export const BOOK_COVER_MAX_VISUAL_HINT_CHARS = 200

export type BookCoverConfig =
  | { version: 1; kind: 'default' }
  | {
    version: 1
    kind: 'route-b'
    tone: BookCoverTone
    layout: BookCoverRouteBLayout
    sealText: string
    tagline: string
    motifSvg?: string
  }
  | {
    version: 1
    kind: 'route-a'
    svg: string
    modelId?: string
  }
  | {
    version: 1
    kind: 'image'
    fileName: BookCoverImageFileName
    sha256: string
    byteSize: number
    showTitleOverlay?: boolean
  }

export interface BookCoverView {
  config: BookCoverConfig
  imageDataUrl?: string
  svgDataUrl?: string
}

export type BookCoverSaveInput =
  | { kind: 'default' }
  | {
    kind: 'route-b'
    tone: BookCoverTone
    layout: BookCoverRouteBLayout
    sealText: string
    tagline: string
    motifSvg?: string
  }
  | {
    kind: 'route-a'
    svg: string
    modelId?: string
  }
  | {
    kind: 'image'
    base64?: string
    showTitleOverlay?: boolean
  }

export interface BookCoverPickedImage {
  mime: 'image/png' | 'image/jpeg' | 'image/webp'
  base64: string
  dataUrl: string
  byteSize: number
}

export type BookCoverReadResponse =
  | { success: true; cover: BookCoverView }
  | { success: false; failure: Failure }

export type BookCoverPickImageResponse =
  | { success: true; cancelled: true }
  | { success: true; cancelled: false; image: BookCoverPickedImage }
  | { success: false; failure: Failure }

export type BookCoverSaveResponse =
  | { success: true; cover: BookCoverView }
  | { success: false; failure: Failure }

export interface BookCoverGenerateRequest {
  route: 'route-b' | 'route-a'
  modelId?: string
  visualHint?: string
}

export type BookCoverGenerateFailureReason =
  | 'MODEL_MISSING'
  | 'MODEL_UNAVAILABLE'
  | 'SVG_INVALID'
  | 'PROVIDER_FAILED'
  | 'TIMEOUT'

export type BookCoverGenerateResponse =
  | {
    success: true
    route: 'route-b'
    draft: Extract<BookCoverConfig, { kind: 'route-b' }>
    usedFallbackMotif?: boolean
    modelId: string
  }
  | {
    success: true
    route: 'route-a'
    draft: Extract<BookCoverConfig, { kind: 'route-a' }>
    svgDataUrl: string
    modelId: string
  }
  | {
    success: false
    failure: Failure
    reasonCode?: BookCoverGenerateFailureReason
  }

export interface BookCoverChannels {
  'book-cover:read-current': {
    args: []
    return: BookCoverReadResponse
  }
  'book-cover:read-preview': {
    args: [capabilityId: string]
    return: BookCoverReadResponse
  }
  'book-cover:pick-image': {
    args: []
    return: BookCoverPickImageResponse
  }
  'book-cover:save': {
    args: [input: BookCoverSaveInput]
    return: BookCoverSaveResponse
  }
  'book-cover:reset': {
    args: []
    return: BookCoverSaveResponse
  }
  'book-cover:generate-ai': {
    args: [request: BookCoverGenerateRequest]
    return: BookCoverGenerateResponse
  }
}

export const DEFAULT_BOOK_COVER: BookCoverConfig = Object.freeze({ version: 1, kind: 'default' })

const SHA256_HEX = /^[a-f0-9]{64}$/u

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const FALLBACK_MOTIFS: Readonly<Record<BookCoverRouteBLayout, string>> = Object.freeze({
  'thread-bound': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" fill="none"><circle cx="60" cy="46" r="18" stroke="currentColor" stroke-width="1.8" opacity="0.82"/><path d="M18 82 L44 58 L64 74 L84 54 L102 82" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" opacity="0.78"/><line x1="14" y1="88" x2="106" y2="88" stroke="currentColor" stroke-width="1.4" opacity="0.45"/><line x1="32" y1="98" x2="88" y2="98" stroke="currentColor" stroke-width="1.2" opacity="0.3"/></svg>',
  'modern-obi': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" fill="none"><circle cx="60" cy="60" r="38" stroke="currentColor" stroke-width="1.5" opacity="0.45"/><circle cx="60" cy="60" r="24" stroke="currentColor" stroke-width="1.8" opacity="0.8"/><line x1="20" y1="60" x2="100" y2="60" stroke="currentColor" stroke-width="1.3" opacity="0.5"/><line x1="60" y1="20" x2="60" y2="100" stroke="currentColor" stroke-width="1.3" opacity="0.5"/><circle cx="60" cy="60" r="4" fill="currentColor"/></svg>',
  'framed-emblem': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" fill="none"><polygon points="60,16 100,60 60,104 20,60" stroke="currentColor" stroke-width="1.8" opacity="0.78"/><polygon points="60,30 86,60 60,90 34,60" stroke="currentColor" stroke-width="1.2" opacity="0.42"/><circle cx="60" cy="60" r="9" stroke="currentColor" stroke-width="1.8"/><circle cx="60" cy="60" r="3" fill="currentColor"/></svg>',
})

export function defaultRouteBMotifSvg(layout: BookCoverRouteBLayout): string {
  return FALLBACK_MOTIFS[layout]
}

export function isBookCoverTone(value: unknown): value is BookCoverTone {
  return typeof value === 'string' && (BOOK_COVER_TONES as readonly string[]).includes(value)
}

export function isBookCoverRouteBLayout(value: unknown): value is BookCoverRouteBLayout {
  return typeof value === 'string' && (BOOK_COVER_ROUTE_B_LAYOUTS as readonly string[]).includes(value)
}

export function isBookCoverImageFileName(value: unknown): value is BookCoverImageFileName {
  return typeof value === 'string' && (BOOK_COVER_IMAGE_FILE_NAMES as readonly string[]).includes(value)
}

export function countCoverChars(value: string): number {
  return [...value].length
}

export function trimCoverText(value: string, maxChars: number): string {
  const cleaned = value.replace(/[\r\n\t]+/gu, ' ').trim()
  return [...cleaned].slice(0, maxChars).join('').trim()
}

export type ValidateBookCoverResult =
  | { ok: true; config: BookCoverConfig }
  | { ok: false; reason: string }

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed)
  return Object.keys(value).every(key => allowedSet.has(key))
}

export function validateBookCoverConfig(raw: unknown): ValidateBookCoverResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'COVER_NOT_OBJECT' }
  }
  const source = raw as Record<string, unknown>
  if (source.version !== 1) return { ok: false, reason: 'COVER_VERSION_UNSUPPORTED' }

  if (source.kind === 'default') {
    if (!hasOnlyKeys(source, ['version', 'kind'])) return { ok: false, reason: 'COVER_EXTRA_FIELDS' }
    return { ok: true, config: { version: 1, kind: 'default' } }
  }

  if (source.kind === 'route-b') {
    if (!hasOnlyKeys(source, ['version', 'kind', 'tone', 'layout', 'sealText', 'tagline', 'motifSvg'])) {
      return { ok: false, reason: 'COVER_EXTRA_FIELDS' }
    }
    if (!isBookCoverTone(source.tone)) return { ok: false, reason: 'COVER_TONE_INVALID' }
    if (!isBookCoverRouteBLayout(source.layout)) return { ok: false, reason: 'COVER_LAYOUT_INVALID' }
    if (typeof source.sealText !== 'string' || hasControlChars(source.sealText)
      || countCoverChars(source.sealText) > BOOK_COVER_MAX_SEAL_CHARS) {
      return { ok: false, reason: 'COVER_SEAL_INVALID' }
    }
    if (typeof source.tagline !== 'string' || hasControlChars(source.tagline)
      || countCoverChars(source.tagline) > BOOK_COVER_MAX_TAGLINE_CHARS) {
      return { ok: false, reason: 'COVER_TAGLINE_INVALID' }
    }
    let motifSvg: string | undefined
    if (source.motifSvg !== undefined) {
      if (typeof source.motifSvg !== 'string') return { ok: false, reason: 'COVER_MOTIF_INVALID' }
      const trimmed = source.motifSvg.trim()
      if (trimmed.length > 0) {
        const sanitized = sanitizeCoverSvg(trimmed, 'route-b-motif')
        if (!sanitized.ok) return { ok: false, reason: sanitized.reason }
        motifSvg = sanitized.svg
      }
    }
    return {
      ok: true,
      config: {
        version: 1,
        kind: 'route-b',
        tone: source.tone,
        layout: source.layout,
        sealText: source.sealText.trim(),
        tagline: source.tagline.trim(),
        ...(motifSvg ? { motifSvg } : {}),
      },
    }
  }

  if (source.kind === 'route-a') {
    if (!hasOnlyKeys(source, ['version', 'kind', 'svg', 'modelId'])) {
      return { ok: false, reason: 'COVER_EXTRA_FIELDS' }
    }
    if (typeof source.svg !== 'string') return { ok: false, reason: 'COVER_SVG_INVALID' }
    const sanitized = sanitizeCoverSvg(source.svg, 'route-a-full')
    if (!sanitized.ok) return { ok: false, reason: sanitized.reason }
    if (source.modelId !== undefined && (typeof source.modelId !== 'string' || source.modelId.length > 256 || hasControlChars(source.modelId))) {
      return { ok: false, reason: 'COVER_MODEL_ID_INVALID' }
    }
    const modelId = typeof source.modelId === 'string' && source.modelId.trim() ? source.modelId.trim() : undefined
    return {
      ok: true,
      config: {
        version: 1,
        kind: 'route-a',
        svg: sanitized.svg,
        ...(modelId ? { modelId } : {}),
      },
    }
  }

  if (source.kind === 'image') {
    if (!hasOnlyKeys(source, ['version', 'kind', 'fileName', 'sha256', 'byteSize', 'showTitleOverlay'])) {
      return { ok: false, reason: 'COVER_EXTRA_FIELDS' }
    }
    if (!isBookCoverImageFileName(source.fileName)) return { ok: false, reason: 'COVER_IMAGE_NAME_INVALID' }
    if (typeof source.sha256 !== 'string' || !SHA256_HEX.test(source.sha256)) {
      return { ok: false, reason: 'COVER_IMAGE_HASH_INVALID' }
    }
    if (typeof source.byteSize !== 'number' || !Number.isSafeInteger(source.byteSize)
      || source.byteSize <= 0 || source.byteSize > BOOK_COVER_MAX_IMAGE_INPUT_BYTES) {
      return { ok: false, reason: 'COVER_IMAGE_SIZE_INVALID' }
    }
    if (source.showTitleOverlay !== undefined && typeof source.showTitleOverlay !== 'boolean') {
      return { ok: false, reason: 'COVER_OVERLAY_INVALID' }
    }
    return {
      ok: true,
      config: {
        version: 1,
        kind: 'image',
        fileName: source.fileName,
        sha256: source.sha256,
        byteSize: source.byteSize,
        ...(source.showTitleOverlay !== undefined ? { showTitleOverlay: source.showTitleOverlay } : {}),
      },
    }
  }

  return { ok: false, reason: 'COVER_KIND_INVALID' }
}
