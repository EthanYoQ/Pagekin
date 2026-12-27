export type CoverSvgMode = 'route-b-motif' | 'route-a-full'

export const ROUTE_B_MOTIF_MAX_BYTES = 8_192
export const ROUTE_A_FULL_MAX_BYTES = 98_304

const MAX_NODES = 600
const MAX_DEPTH = 24
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'

const BASE_TAGS = new Set([
  'svg', 'g', 'defs', 'linearGradient', 'radialGradient', 'stop',
  'clipPath', 'mask', 'path', 'rect', 'circle', 'ellipse', 'line',
  'polyline', 'polygon',
])

const TEXT_TAGS = new Set(['text', 'tspan'])

const COMMON_ATTRS = new Set([
  'id', 'viewBox', 'width', 'height', 'preserveAspectRatio',
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width',
  'stroke-opacity', 'stroke-linecap', 'stroke-linejoin',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit',
  'opacity', 'transform', 'd', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
  'cx', 'cy', 'r', 'rx', 'ry', 'dx', 'dy', 'points', 'offset',
  'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform',
  'spreadMethod', 'fx', 'fy', 'clip-path', 'clip-rule', 'mask',
  'maskUnits', 'clipPathUnits', 'vector-effect', 'paint-order',
  'color', 'pointer-events', 'aria-hidden', 'focusable', 'role',
  'display', 'visibility',
])

const TEXT_ATTRS = new Set([
  'font-family', 'font-size', 'font-weight', 'font-style',
  'letter-spacing', 'text-anchor', 'dominant-baseline',
  'writing-mode', 'text-decoration',
])

const NON_RENDERING_CONTAINER_TAGS = new Set(['defs', 'clipPath', 'mask', 'linearGradient', 'radialGradient', 'stop'])
const DRAWABLE_SHAPE_TAGS = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text'])

const HREF_TAGS = new Set(['linearGradient', 'radialGradient'])

const CANONICAL_TAG_MAP = new Map<string, string>(
  [...BASE_TAGS, ...TEXT_TAGS].map(tag => [tag.toLowerCase(), tag]),
)

const CANONICAL_ATTR_MAP = new Map<string, string>(
  [...COMMON_ATTRS, ...TEXT_ATTRS, 'href', 'xlink:href'].map(attr => [attr.toLowerCase(), attr]),
)

const LOCAL_ID_REF = /^#[A-Za-z0-9_-]{1,64}$/u
const SAFE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u
const ALLOWED_DISPLAY_VALUES = new Set(['inline', 'block', 'none', 'inherit'])
const ALLOWED_VISIBILITY_VALUES = new Set(['visible', 'hidden', 'collapse', 'inherit'])
const LOCAL_URL_FUNC = /^url\(\s*#[A-Za-z0-9_-]{1,64}\s*\)$/iu
const FORBIDDEN_VALUE = /(?:javascript|vbscript|data|https?|file|ai-novel)\s*:|expression\s*\(|@import/iu
const FORBIDDEN_CSS_FUNC = /\b(?:image-set|image|cross-fade|src)\s*\(/iu
const FORBIDDEN_MARKUP = /<!doctype|<!entity|<!\[cdata\[|<\?|<!--/iu
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

export interface SafeSvgNode {
  tag: string
  attrs: Record<string, string>
  children: Array<SafeSvgNode | string>
}

export type SanitizeCoverSvgResult =
  | { ok: true; svg: string }
  | { ok: false; reason: string }

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

function isIllegalXmlCodePoint(code: number): boolean {
  if (code >= 0xd800 && code <= 0xdfff) return true
  if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f)) return true
  return code === 0xfffe || code === 0xffff
}

function hasIllegalXmlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return true
      index += 1
      continue
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return true
    if (isIllegalXmlCodePoint(unit)) return true
  }
  return false
}

function decodeEntities(value: string): { ok: true; value: string } | { ok: false; reason: string } {
  let illegal = false
  const decoded = value.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z]+));/gu, (whole, hex, dec, name) => {
    if (hex) {
      const code = Number.parseInt(hex, 16)
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff || isIllegalXmlCodePoint(code)) {
        illegal = true
        return whole
      }
      return String.fromCodePoint(code)
    }
    if (dec) {
      const code = Number.parseInt(dec, 10)
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff || isIllegalXmlCodePoint(code)) {
        illegal = true
        return whole
      }
      return String.fromCodePoint(code)
    }
    if (name) {
      const mapped = NAMED_ENTITIES[name.toLowerCase()]
      if (mapped !== undefined) return mapped
    }
    return whole
  })
  if (illegal || hasIllegalXmlChars(decoded)) return { ok: false, reason: 'SVG_ILLEGAL_CHAR' }
  return { ok: true, value: decoded }
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function escapeXmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function parseViewBox(raw: string | undefined): [number, number, number, number] | null {
  if (!raw) return null
  const parts = raw.trim().split(/[\s,]+/u)
  if (parts.length !== 4) return null
  const numbers = parts.map(Number)
  if (numbers.some(value => !Number.isFinite(value))) return null
  if (numbers[2]! <= 0 || numbers[3]! <= 0) return null
  return [numbers[0]!, numbers[1]!, numbers[2]!, numbers[3]!]
}

function parseNumberAttr(raw: string | undefined, basis: number): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (trimmed.endsWith('%')) {
    const pct = Number(trimmed.slice(0, -1))
    return Number.isFinite(pct) ? (pct / 100) * basis : null
  }
  const num = Number(trimmed)
  return Number.isFinite(num) ? num : null
}

function isFullBleedBackgroundRect(node: SafeSvgNode, viewBox: [number, number, number, number]): boolean {
  if (node.tag !== 'rect') return false
  const fill = (node.attrs.fill ?? '').trim().toLowerCase()
  if (!fill || fill === 'none' || fill === 'transparent') return false
  const [vx, vy, vw, vh] = viewBox
  const width = parseNumberAttr(node.attrs.width, vw)
  const height = parseNumberAttr(node.attrs.height, vh)
  if (width === null || height === null) return false
  const x = parseNumberAttr(node.attrs.x ?? '0', vw) ?? 0
  const y = parseNumberAttr(node.attrs.y ?? '0', vh) ?? 0
  return width >= vw * 0.9 && height >= vh * 0.9 && Math.abs(x - vx) <= vw * 0.08 && Math.abs(y - vy) <= vh * 0.08
}

function normalizeMotifColor(value: string): string {
  const lower = value.trim().toLowerCase()
  if (lower === 'none' || lower === 'transparent' || lower === 'currentcolor') {
    return lower === 'currentcolor' ? 'currentColor' : lower
  }
  return 'currentColor'
}

interface ParseState {
  source: string
  cursor: number
  nodeCount: number
}

function skipWhitespace(state: ParseState): void {
  while (state.cursor < state.source.length && /\s/u.test(state.source[state.cursor]!)) {
    state.cursor += 1
  }
}

function readName(state: ParseState): string {
  const start = state.cursor
  while (state.cursor < state.source.length && /[A-Za-z0-9_:-]/u.test(state.source[state.cursor]!)) {
    state.cursor += 1
  }
  return state.source.slice(start, state.cursor)
}

function validateAndNormalizeAttribute(
  tag: string,
  rawName: string,
  rawValue: string,
  mode: CoverSvgMode,
): { ok: true; name: string | null; value: string } | { ok: false; reason: string } {
  const lowerName = rawName.toLowerCase()
  if (lowerName.startsWith('on')) return { ok: false, reason: 'SVG_EVENT_HANDLER_FORBIDDEN' }
  if (lowerName === 'style') return { ok: false, reason: 'SVG_STYLE_ATTR_FORBIDDEN' }

  const decodedResult = decodeEntities(rawValue)
  if (!decodedResult.ok) return decodedResult
  const decoded = decodedResult.value.trim()

  if (lowerName === 'xmlns') {
    if (tag === 'svg' && decoded === SVG_NAMESPACE) return { ok: true, name: null, value: '' }
    return { ok: false, reason: 'SVG_NAMESPACE_INVALID' }
  }
  if (lowerName === 'xmlns:xlink') {
    if (tag === 'svg' && decoded === 'http://www.w3.org/1999/xlink') return { ok: true, name: null, value: '' }
    return { ok: false, reason: 'SVG_NAMESPACE_INVALID' }
  }

  if (lowerName === 'href' || lowerName === 'xlink:href') {
    if (!HREF_TAGS.has(tag)) return { ok: false, reason: 'SVG_HREF_FORBIDDEN' }
    if (!LOCAL_ID_REF.test(decoded)) return { ok: false, reason: 'SVG_EXTERNAL_REF_FORBIDDEN' }
    return { ok: true, name: 'href', value: decoded }
  }

  if (FORBIDDEN_VALUE.test(decoded)) return { ok: false, reason: 'SVG_FORBIDDEN_PROTOCOL' }
  if (/url\s*\(/iu.test(decoded) && !LOCAL_URL_FUNC.test(decoded)) {
    return { ok: false, reason: 'SVG_EXTERNAL_URL_FORBIDDEN' }
  }

  const canonicalName = CANONICAL_ATTR_MAP.get(lowerName)
  if (!canonicalName) return { ok: true, name: null, value: '' }
  if (TEXT_ATTRS.has(canonicalName) && mode !== 'route-a-full') {
    return { ok: true, name: null, value: '' }
  }

  if (decoded.includes('\\')) return { ok: false, reason: 'SVG_CSS_ESCAPE_FORBIDDEN' }
  if (decoded.includes('/*') || decoded.includes('*/')) return { ok: false, reason: 'SVG_CSS_COMMENT_FORBIDDEN' }
  if (FORBIDDEN_CSS_FUNC.test(decoded)) return { ok: false, reason: 'SVG_FORBIDDEN_CSS_FUNCTION' }

  if (canonicalName === 'clip-path' || canonicalName === 'mask') {
    if (decoded.toLowerCase() !== 'none' && !LOCAL_URL_FUNC.test(decoded)) {
      return { ok: false, reason: 'SVG_EXTERNAL_URL_FORBIDDEN' }
    }
  }

  if (canonicalName === 'id' && !SAFE_ID.test(decoded)) {
    return { ok: false, reason: 'SVG_ID_INVALID' }
  }
  if (canonicalName === 'display') {
    const lower = decoded.toLowerCase()
    if (!ALLOWED_DISPLAY_VALUES.has(lower)) return { ok: true, name: null, value: '' }
    return { ok: true, name: canonicalName, value: lower }
  }
  if (canonicalName === 'visibility') {
    const lower = decoded.toLowerCase()
    if (!ALLOWED_VISIBILITY_VALUES.has(lower)) return { ok: true, name: null, value: '' }
    return { ok: true, name: canonicalName, value: lower }
  }
  if (mode === 'route-b-motif' && (canonicalName === 'fill' || canonicalName === 'stroke' || canonicalName === 'stop-color')) {
    return { ok: true, name: canonicalName, value: normalizeMotifColor(decoded) }
  }
  return { ok: true, name: canonicalName, value: decoded }
}

function parseElement(state: ParseState, mode: CoverSvgMode, depth: number): { ok: true; node: SafeSvgNode } | { ok: false; reason: string } {
  if (depth > MAX_DEPTH) return { ok: false, reason: 'SVG_DEPTH_EXCEEDED' }
  state.nodeCount += 1
  if (state.nodeCount > MAX_NODES) return { ok: false, reason: 'SVG_NODE_LIMIT_EXCEEDED' }
  if (state.source[state.cursor] !== '<') return { ok: false, reason: 'SVG_MALFORMED' }
  state.cursor += 1

  const rawTag = readName(state)
  if (!rawTag) return { ok: false, reason: 'SVG_MALFORMED' }
  const canonicalTag = CANONICAL_TAG_MAP.get(rawTag.toLowerCase())
  if (!canonicalTag) return { ok: false, reason: `SVG_TAG_FORBIDDEN:${rawTag}` }
  if (canonicalTag === 'svg' && depth > 0) return { ok: false, reason: 'SVG_NESTED_ROOT_FORBIDDEN' }
  if (TEXT_TAGS.has(canonicalTag) && mode !== 'route-a-full') {
    return { ok: false, reason: 'SVG_TEXT_FORBIDDEN_IN_MOTIF' }
  }

  const attrs: Record<string, string> = {}
  let selfClosing = false

  while (state.cursor < state.source.length) {
    skipWhitespace(state)
    if (state.cursor >= state.source.length) return { ok: false, reason: 'SVG_UNCLOSED_TAG' }
    if (state.source[state.cursor] === '/' && state.source[state.cursor + 1] === '>') {
      selfClosing = true
      state.cursor += 2
      break
    }
    if (state.source[state.cursor] === '>') {
      state.cursor += 1
      break
    }

    const attrName = readName(state)
    if (!attrName) return { ok: false, reason: 'SVG_ATTR_MALFORMED' }
    skipWhitespace(state)
    if (state.source[state.cursor] !== '=') return { ok: false, reason: 'SVG_ATTR_MALFORMED' }
    state.cursor += 1
    skipWhitespace(state)
    const quote = state.source[state.cursor]
    if (quote !== '"' && quote !== "'") return { ok: false, reason: 'SVG_ATTR_UNQUOTED' }
    state.cursor += 1
    const valueStart = state.cursor
    const closeIndex = state.source.indexOf(quote, valueStart)
    if (closeIndex < 0) return { ok: false, reason: 'SVG_ATTR_UNTERMINATED' }
    const rawValue = state.source.slice(valueStart, closeIndex)
    state.cursor = closeIndex + 1

    const checked = validateAndNormalizeAttribute(canonicalTag, attrName, rawValue, mode)
    if (!checked.ok) return checked
    if (checked.name !== null) attrs[checked.name] = checked.value
  }

  const children: Array<SafeSvgNode | string> = []
  if (!selfClosing) {
    while (state.cursor < state.source.length) {
      if (state.source[state.cursor] === '<') {
        if (state.source[state.cursor + 1] === '/') {
          state.cursor += 2
          const closingTag = readName(state)
          skipWhitespace(state)
          if (state.source[state.cursor] !== '>') return { ok: false, reason: 'SVG_MALFORMED_CLOSE_TAG' }
          state.cursor += 1
          if (closingTag.toLowerCase() !== rawTag.toLowerCase()) {
            return { ok: false, reason: 'SVG_MISMATCHED_TAG' }
          }
          return { ok: true, node: { tag: canonicalTag, attrs, children } }
        }
        const child = parseElement(state, mode, depth + 1)
        if (!child.ok) return child
        children.push(child.node)
      } else {
        const nextTag = state.source.indexOf('<', state.cursor)
        if (nextTag < 0) return { ok: false, reason: 'SVG_UNCLOSED_TAG' }
        const textChunk = state.source.slice(state.cursor, nextTag)
        state.cursor = nextTag
        if (TEXT_TAGS.has(canonicalTag) && mode === 'route-a-full') {
          const decodedText = decodeEntities(textChunk)
          if (!decodedText.ok) return decodedText
          if (decodedText.value.length > 0) children.push(decodedText.value)
        } else if (textChunk.trim().length > 0) {
          return { ok: false, reason: 'SVG_UNEXPECTED_TEXT' }
        }
      }
    }
    return { ok: false, reason: 'SVG_UNCLOSED_TAG' }
  }

  return { ok: true, node: { tag: canonicalTag, attrs, children } }
}

function collectDefinedIds(node: SafeSvgNode, ids: Set<string>): boolean {
  if (node.attrs.id) {
    if (ids.has(node.attrs.id)) return false
    ids.add(node.attrs.id)
  }
  for (const child of node.children) {
    if (typeof child !== 'string' && !collectDefinedIds(child, ids)) return false
  }
  return true
}

function validateLocalRefs(node: SafeSvgNode, definedIds: ReadonlySet<string>): boolean {
  for (const [name, value] of Object.entries(node.attrs)) {
    if (name === 'href') {
      if (!definedIds.has(value.slice(1))) return false
    } else if (/^url\(/iu.test(value)) {
      const match = /^url\(\s*#([A-Za-z0-9_-]{1,64})\s*\)$/iu.exec(value)
      if (!match || !definedIds.has(match[1]!)) return false
    }
  }
  return node.children.every(child => typeof child === 'string' || validateLocalRefs(child, definedIds))
}

function stripMotifBackgrounds(node: SafeSvgNode, viewBox: [number, number, number, number]): SafeSvgNode {
  if (NON_RENDERING_CONTAINER_TAGS.has(node.tag)) return node
  const nextChildren: Array<SafeSvgNode | string> = []
  for (const child of node.children) {
    if (typeof child === 'string') continue
    if (isFullBleedBackgroundRect(child, viewBox)) continue
    nextChildren.push(stripMotifBackgrounds(child, viewBox))
  }
  return { ...node, children: nextChildren }
}

interface DrawContext {
  fill: string
  stroke: string
  fillOpacity: number
  strokeOpacity: number
  strokeWidth: number
  visible: boolean
  viewBox: [number, number, number, number]
}

type SvgLengthUnit =
  | '' | 'px' | 'pt' | 'pc' | 'mm' | 'cm' | 'in'
  | 'em' | 'ex' | 'ch' | 'rem' | 'vw' | 'vh' | 'vmin' | 'vmax' | '%'

interface ParsedSvgLength {
  value: number
  unit: SvgLengthUnit
}

const ABSOLUTE_UNIT_TO_PX: Readonly<Record<string, number>> = {
  '': 1,
  px: 1,
  pt: 96 / 72,
  pc: 16,
  mm: 96 / 25.4,
  cm: 96 / 2.54,
  in: 96,
}

function parseSvgLengthWithUnit(raw: string | undefined, basis: number): ParsedSvgLength | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(px|pt|pc|mm|cm|in|em|ex|ch|rem|vw|vh|vmin|vmax|%)?$/iu.exec(trimmed)
  if (!match) return null
  const num = Number(match[1])
  if (!Number.isFinite(num)) return null
  const unit = (match[2]?.toLowerCase() ?? '') as SvgLengthUnit
  if (unit === '%') {
    return { value: (num / 100) * basis, unit: 'px' }
  }
  const factor = ABSOLUTE_UNIT_TO_PX[unit]
  if (factor !== undefined) {
    return { value: num * factor, unit: 'px' }
  }
  return { value: num, unit }
}

function svgLengthsEqual(a: ParsedSvgLength, b: ParsedSvgLength): boolean {
  if (a.value === 0 && b.value === 0) return true
  if (a.unit !== b.unit) return false
  const scale = Math.max(Math.abs(a.value), Math.abs(b.value))
  return Math.abs(a.value - b.value) <= scale * 1e-12
}

function parseSvgOpacity(raw: string | undefined): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.endsWith('%')) {
    const pct = Number(trimmed.slice(0, -1))
    return Number.isFinite(pct) ? pct / 100 : null
  }
  const num = Number(trimmed)
  return Number.isFinite(num) ? num : null
}

const COLOR_FUNC_PREFIXES = ['rgba(', 'rgb(', 'hsla(', 'hsl('] as const

function isLowerHexDigit(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x66)
}

function isZeroAlphaColor(lower: string): boolean {
  if (lower.startsWith('#')) {
    if (lower.length === 5 && lower[4] === '0') {
      return isLowerHexDigit(lower.charCodeAt(1))
        && isLowerHexDigit(lower.charCodeAt(2))
        && isLowerHexDigit(lower.charCodeAt(3))
    }
    if (lower.length === 9 && lower[7] === '0' && lower[8] === '0') {
      for (let index = 1; index <= 6; index += 1) {
        if (!isLowerHexDigit(lower.charCodeAt(index))) return false
      }
      return true
    }
    return false
  }
  if (!lower.endsWith(')')) return false
  const prefix = COLOR_FUNC_PREFIXES.find(candidate => lower.startsWith(candidate))
  if (!prefix) return false
  const interior = lower.slice(prefix.length, -1)
  if (interior.includes('(') || interior.includes(')')) return false
  if (interior.includes('/')) {
    const parts = interior.split('/')
    if (parts.length !== 2) return false
    const alpha = parseSvgOpacity(parts[1])
    return alpha !== null && alpha <= 0
  }
  const parts = interior.split(',')
  if (parts.length !== 4) return false
  const alpha = parseSvgOpacity(parts[3])
  return alpha !== null && alpha <= 0
}

function isVisiblePaint(value: string): boolean {
  const lower = value.trim().toLowerCase()
  return lower.length > 0 && lower !== 'none' && lower !== 'transparent' && !isZeroAlphaColor(lower)
}

function hasVisibleFill(ctx: DrawContext): boolean {
  return isVisiblePaint(ctx.fill) && ctx.fillOpacity > 0
}

function hasVisibleStroke(ctx: DrawContext): boolean {
  return isVisiblePaint(ctx.stroke) && ctx.strokeOpacity > 0 && ctx.strokeWidth > 0
}

function isTransformNameChar(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a)
}

function hasZeroScaleTransform(transform: string | undefined): boolean {
  if (!transform) return false
  const lower = transform.toLowerCase()
  let index = 0
  while (index < lower.length) {
    if (!isTransformNameChar(lower.charCodeAt(index))) {
      index += 1
      continue
    }
    const nameStart = index
    while (index < lower.length && isTransformNameChar(lower.charCodeAt(index))) {
      index += 1
    }
    const name = lower.slice(nameStart, index)
    while (index < lower.length && (lower[index] === ' ' || lower[index] === '\t' || lower[index] === '\r' || lower[index] === '\n')) {
      index += 1
    }
    if (lower[index] !== '(') continue
    const argsStart = index + 1
    const closeIndex = lower.indexOf(')', argsStart)
    if (closeIndex < 0) return false
    index = closeIndex + 1
    if (name !== 'scale' && name !== 'scalex' && name !== 'scaley') continue
    const rawArgs = lower.slice(argsStart, closeIndex).trim()
    if (!rawArgs) continue
    const parts = rawArgs.split(/[\s,]+/u)
    if (name === 'scale') {
      if (parts.length < 1 || parts.length > 2) continue
      const sx = Number(parts[0])
      const sy = parts.length === 2 ? Number(parts[1]) : sx
      if ((Number.isFinite(sx) && sx === 0) || (Number.isFinite(sy) && sy === 0)) return true
    } else {
      if (parts.length !== 1) continue
      const factor = Number(parts[0])
      if (Number.isFinite(factor) && factor === 0) return true
    }
  }
  return false
}

function resolveDrawContext(node: SafeSvgNode, parent: DrawContext): DrawContext | null {
  if ((node.attrs.display ?? '').trim().toLowerCase() === 'none') return null
  if (hasZeroScaleTransform(node.attrs.transform)) return null
  const opacity = parseSvgOpacity(node.attrs.opacity)
  if (opacity !== null && opacity <= 0) return null

  const rawFill = node.attrs.fill?.trim().toLowerCase()
  const fill = rawFill && rawFill !== 'inherit' ? rawFill : parent.fill

  const rawStroke = node.attrs.stroke?.trim().toLowerCase()
  const stroke = rawStroke && rawStroke !== 'inherit' ? rawStroke : parent.stroke

  const rawFillOpacity = node.attrs['fill-opacity']?.trim().toLowerCase()
  const parsedFillOpacity = rawFillOpacity && rawFillOpacity !== 'inherit'
    ? parseSvgOpacity(rawFillOpacity)
    : null
  const fillOpacity = parsedFillOpacity ?? parent.fillOpacity

  const rawStrokeOpacity = node.attrs['stroke-opacity']?.trim().toLowerCase()
  const parsedStrokeOpacity = rawStrokeOpacity && rawStrokeOpacity !== 'inherit'
    ? parseSvgOpacity(rawStrokeOpacity)
    : null
  const strokeOpacity = parsedStrokeOpacity ?? parent.strokeOpacity

  const [, , vw, vh] = parent.viewBox
  const strokeBasis = Math.hypot(vw, vh) / Math.SQRT2
  const rawStrokeWidth = node.attrs['stroke-width']?.trim().toLowerCase()
  const parsedStrokeWidth = rawStrokeWidth && rawStrokeWidth !== 'inherit'
    ? parseSvgLengthWithUnit(rawStrokeWidth, strokeBasis)
    : null
  const strokeWidth = parsedStrokeWidth ? parsedStrokeWidth.value : parent.strokeWidth

  const rawVisibility = node.attrs.visibility?.trim().toLowerCase()
  let visible = parent.visible
  if (rawVisibility === 'hidden' || rawVisibility === 'collapse') {
    visible = false
  } else if (rawVisibility === 'visible') {
    visible = true
  }

  return {
    fill,
    stroke,
    fillOpacity,
    strokeOpacity,
    strokeWidth,
    visible,
    viewBox: parent.viewBox,
  }
}

function hasDrawablePoints(rawPoints: string | undefined, stroked: boolean): boolean {
  if (!rawPoints) return false
  const trimmed = rawPoints.trim()
  if (!trimmed) return false
  const tokenPattern = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/giu
  const remainder = trimmed.replace(tokenPattern, '').replace(/[\s,]+/gu, '')
  if (remainder.length > 0) return false
  const matches = trimmed.match(tokenPattern)
  if (!matches || matches.length < 4 || matches.length % 2 !== 0) return false
  const coords = matches.map(Number)
  if (coords.some(value => !Number.isFinite(value))) return false
  if (stroked) {
    const firstX = coords[0]!
    const firstY = coords[1]!
    for (let index = 2; index < coords.length; index += 2) {
      if (coords[index] !== firstX || coords[index + 1] !== firstY) return true
    }
    return false
  }
  const pointCount = coords.length / 2
  if (pointCount < 3) return false
  let minX = coords[0]!
  let maxX = coords[0]!
  let minY = coords[1]!
  let maxY = coords[1]!
  let maxAbsCoord = Math.max(Math.abs(coords[0]!), Math.abs(coords[1]!))
  for (let index = 2; index < coords.length; index += 2) {
    const x = coords[index]!
    const y = coords[index + 1]!
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
    const absCoord = Math.max(Math.abs(x), Math.abs(y))
    if (absCoord > maxAbsCoord) maxAbsCoord = absCoord
  }
  const maxCoordSpan = Math.max(maxX - minX, maxY - minY)
  if (maxCoordSpan <= 0) return false
  const epsBound = Math.max(
    maxCoordSpan * maxCoordSpan * 1e-12,
    maxAbsCoord * maxCoordSpan * 64 * Number.EPSILON,
  )
  const originX = coords[0]!
  const originY = coords[1]!
  for (let index = 1; index < pointCount - 1; index += 1) {
    const x1 = coords[index * 2]! - originX
    const y1 = coords[index * 2 + 1]! - originY
    const x2 = coords[(index + 1) * 2]! - originX
    const y2 = coords[(index + 1) * 2 + 1]! - originY
    if (Math.abs(x1 * y2 - y1 * x2) > epsBound) return true
  }
  return false
}

function hasDrawablePathData(rawD: string | undefined): boolean {
  if (!rawD) return false
  const trimmed = rawD.trim()
  if (!trimmed) return false
  if (!/^[Mm]\s*[+-]?(?:\d|\.\d)/u.test(trimmed)) return false
  if (/[LlHhVvCcSsQqTtAa]/u.test(trimmed)) return true
  const moveSegments = trimmed.split(/[MmZz]/u)
  for (const segment of moveSegments) {
    const numbers = segment.match(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/giu)
    if (numbers && numbers.length >= 4) return true
  }
  return false
}

function hasDrawableText(node: SafeSvgNode, ctx: DrawContext): boolean {
  const hasPaint = ctx.visible && (hasVisibleFill(ctx) || hasVisibleStroke(ctx))
  for (const child of node.children) {
    if (typeof child === 'string') {
      if (hasPaint && child.trim().length > 0) return true
      continue
    }
    if (child.tag === 'tspan') {
      const childCtx = resolveDrawContext(child, ctx)
      if (childCtx && hasDrawableText(child, childCtx)) return true
    }
  }
  return false
}

function hasDrawableShapeGeometry(node: SafeSvgNode, ctx: DrawContext): boolean {
  const [, , vw, vh] = ctx.viewBox
  if (node.tag === 'text') return hasDrawableText(node, ctx)
  if (!ctx.visible) return false

  if (node.tag === 'line') {
    if (!hasVisibleStroke(ctx)) return false
    const zero: ParsedSvgLength = { value: 0, unit: 'px' }
    const x1 = parseSvgLengthWithUnit(node.attrs.x1, vw) ?? zero
    const y1 = parseSvgLengthWithUnit(node.attrs.y1, vh) ?? zero
    const x2 = parseSvgLengthWithUnit(node.attrs.x2, vw) ?? zero
    const y2 = parseSvgLengthWithUnit(node.attrs.y2, vh) ?? zero
    return !svgLengthsEqual(x1, x2) || !svgLengthsEqual(y1, y2)
  }

  const stroked = hasVisibleStroke(ctx)
  if (!hasVisibleFill(ctx) && !stroked) return false

  if (node.tag === 'rect') {
    const width = parseSvgLengthWithUnit(node.attrs.width, vw)
    const height = parseSvgLengthWithUnit(node.attrs.height, vh)
    return width !== null && width.value > 0 && height !== null && height.value > 0
  }
  if (node.tag === 'circle') {
    const radius = parseSvgLengthWithUnit(node.attrs.r, Math.hypot(vw, vh) / Math.SQRT2)
    return radius !== null && radius.value > 0
  }
  if (node.tag === 'ellipse') {
    const rawRx = node.attrs.rx?.trim().toLowerCase()
    const rawRy = node.attrs.ry?.trim().toLowerCase()
    const rxAuto = !rawRx || rawRx === 'auto'
    const ryAuto = !rawRy || rawRy === 'auto'
    const rx = rxAuto ? null : parseSvgLengthWithUnit(rawRx, vw)
    const ry = ryAuto ? null : parseSvgLengthWithUnit(rawRy, vh)
    const effectiveRx = rxAuto ? ry : rx
    const effectiveRy = ryAuto ? rx : ry
    return effectiveRx !== null && effectiveRx.value > 0 && effectiveRy !== null && effectiveRy.value > 0
  }
  if (node.tag === 'polygon' || node.tag === 'polyline') {
    return hasDrawablePoints(node.attrs.points, stroked)
  }
  if (node.tag === 'path') {
    return hasDrawablePathData(node.attrs.d)
  }
  return false
}

function hasDrawableShape(node: SafeSvgNode, parentContext: DrawContext): boolean {
  if (NON_RENDERING_CONTAINER_TAGS.has(node.tag)) return false
  const ctx = resolveDrawContext(node, parentContext)
  if (!ctx) return false
  if (DRAWABLE_SHAPE_TAGS.has(node.tag)) return hasDrawableShapeGeometry(node, ctx)
  return node.children.some(child => typeof child !== 'string' && hasDrawableShape(child, ctx))
}

function serializeSvgNode(node: SafeSvgNode): string {
  const attrParts = Object.entries(node.attrs).map(([name, value]) => ` ${name}="${escapeXmlAttr(value)}"`)
  if (node.children.length === 0) {
    return `<${node.tag}${attrParts.join('')}/>`
  }
  const inner = node.children
    .map(child => (typeof child === 'string' ? escapeXmlText(child) : serializeSvgNode(child)))
    .join('')
  return `<${node.tag}${attrParts.join('')}>${inner}</${node.tag}>`
}

export function parseSafeCoverSvg(rawSvg: string, mode: CoverSvgMode): { ok: true; root: SafeSvgNode } | { ok: false; reason: string } {
  if (typeof rawSvg !== 'string') return { ok: false, reason: 'SVG_NOT_STRING' }
  const maxBytes = mode === 'route-b-motif' ? ROUTE_B_MOTIF_MAX_BYTES : ROUTE_A_FULL_MAX_BYTES
  if (utf8ByteLength(rawSvg) > maxBytes) return { ok: false, reason: 'SVG_TOO_LARGE' }
  if (hasIllegalXmlChars(rawSvg)) return { ok: false, reason: 'SVG_ILLEGAL_CHAR' }
  if (FORBIDDEN_MARKUP.test(rawSvg)) return { ok: false, reason: 'SVG_FORBIDDEN_MARKUP' }

  const trimmed = rawSvg.trim()
  if (!/^<svg(?:\s|>)/iu.test(trimmed)) return { ok: false, reason: 'SVG_ROOT_REQUIRED' }

  const state: ParseState = { source: trimmed, cursor: 0, nodeCount: 0 }
  const parsed = parseElement(state, mode, 0)
  if (!parsed.ok) return parsed
  skipWhitespace(state)
  if (state.cursor !== trimmed.length) return { ok: false, reason: 'SVG_TRAILING_CONTENT' }
  if (parsed.node.tag !== 'svg') return { ok: false, reason: 'SVG_ROOT_REQUIRED' }

  if (!collectDefinedIds(parsed.node, new Set<string>())) {
    return { ok: false, reason: 'SVG_DUPLICATE_ID' }
  }

  let root = parsed.node
  let resolvedViewBox: [number, number, number, number]
  if (mode === 'route-b-motif') {
    resolvedViewBox = parseViewBox(root.attrs.viewBox) ?? [0, 0, 120, 120]
    root = stripMotifBackgrounds(root, resolvedViewBox)
    const preserved = { ...root.attrs }
    delete preserved.width
    delete preserved.height
    delete preserved.viewBox
    delete preserved.xmlns
    root = {
      ...root,
      attrs: {
        xmlns: SVG_NAMESPACE,
        viewBox: resolvedViewBox.join(' '),
        fill: 'none',
        ...preserved,
      },
    }
  } else {
    resolvedViewBox = parseViewBox(root.attrs.viewBox) ?? [0, 0, 300, 400]
    const preserved = { ...root.attrs }
    delete preserved.width
    delete preserved.height
    delete preserved.viewBox
    delete preserved.xmlns
    root = {
      ...root,
      attrs: {
        xmlns: SVG_NAMESPACE,
        viewBox: resolvedViewBox.join(' '),
        width: '100%',
        height: '100%',
        ...preserved,
      },
    }
  }

  const finalIds = new Set<string>()
  if (!collectDefinedIds(root, finalIds)) {
    return { ok: false, reason: 'SVG_DUPLICATE_ID' }
  }
  if (!validateLocalRefs(root, finalIds)) {
    return { ok: false, reason: 'SVG_UNKNOWN_LOCAL_REF' }
  }

  const initialDrawContext: DrawContext = {
    fill: mode === 'route-b-motif' ? 'none' : 'currentColor',
    stroke: 'none',
    fillOpacity: 1,
    strokeOpacity: 1,
    strokeWidth: 1,
    visible: true,
    viewBox: resolvedViewBox,
  }
  if (!hasDrawableShape(root, initialDrawContext)) return { ok: false, reason: 'SVG_EMPTY_DRAWABLE' }
  return { ok: true, root }
}

export function sanitizeCoverSvg(rawSvg: string, mode: CoverSvgMode): SanitizeCoverSvgResult {
  const parsed = parseSafeCoverSvg(rawSvg, mode)
  if (!parsed.ok) return parsed
  const svg = serializeSvgNode(parsed.root)
  const maxBytes = mode === 'route-b-motif' ? ROUTE_B_MOTIF_MAX_BYTES : ROUTE_A_FULL_MAX_BYTES
  if (utf8ByteLength(svg) > maxBytes) return { ok: false, reason: 'SVG_TOO_LARGE' }
  return { ok: true, svg }
}

export function coverSvgToDataUrl(sanitizedSvg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sanitizedSvg)}`
}
