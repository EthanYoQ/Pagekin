import { createElement, useId, useMemo, type ReactNode } from 'react'
import {
  DEFAULT_BOOK_COVER,
  defaultRouteBMotifSvg,
  type BookCoverConfig,
  type BookCoverRouteBLayout,
  type BookCoverView,
} from '../../../shared/book-cover'
import { parseSafeCoverSvg, type SafeSvgNode } from '../../../shared/safe-cover-svg'
import { containsHan } from '../../../i18n/app-errors'

const SVG_ATTR_TO_REACT: Readonly<Record<string, string>> = {
  'fill-opacity': 'fillOpacity',
  'fill-rule': 'fillRule',
  'stroke-width': 'strokeWidth',
  'stroke-opacity': 'strokeOpacity',
  'stroke-linecap': 'strokeLinecap',
  'stroke-linejoin': 'strokeLinejoin',
  'stroke-dasharray': 'strokeDasharray',
  'stroke-dashoffset': 'strokeDashoffset',
  'stroke-miterlimit': 'strokeMiterlimit',
  'stop-color': 'stopColor',
  'stop-opacity': 'stopOpacity',
  'clip-path': 'clipPath',
  'clip-rule': 'clipRule',
  'vector-effect': 'vectorEffect',
  'paint-order': 'paintOrder',
  'pointer-events': 'pointerEvents',
}

const LOCAL_URL_REF = /^url\(\s*#([A-Za-z0-9_-]{1,64})\s*\)$/iu

function scopeSvgAttrValue(name: string, value: string, idPrefix: string): string {
  if (name === 'id') return `${idPrefix}${value}`
  if (name === 'href' && value.startsWith('#')) return `#${idPrefix}${value.slice(1)}`
  const urlMatch = LOCAL_URL_REF.exec(value)
  if (urlMatch) return `url(#${idPrefix}${urlMatch[1]!})`
  return value
}

function toReactSvgProps(attrs: Record<string, string>, idPrefix: string, key?: number): Record<string, unknown> {
  const props: Record<string, unknown> = key === undefined ? {} : { key }
  for (const [name, value] of Object.entries(attrs)) {
    if (name === 'xmlns') continue
    const mapped = SVG_ATTR_TO_REACT[name] ?? name
    props[mapped] = scopeSvgAttrValue(name, value, idPrefix)
  }
  return props
}

function renderSafeSvgNode(node: SafeSvgNode, idPrefix: string, key?: number): ReactNode {
  const children = node.children.map((child, index) => (
    typeof child === 'string' ? child : renderSafeSvgNode(child, idPrefix, index)
  ))
  return createElement(node.tag, toReactSvgProps(node.attrs, idPrefix, key), ...children)
}

function SafeRouteBMotif({ motifSvg, layout, className }: { motifSvg?: string; layout: BookCoverRouteBLayout; className: string }) {
  const instanceId = useId()
  const idPrefix = useMemo(() => `motif-${instanceId.replace(/[^A-Za-z0-9_-]/gu, '')}-`, [instanceId])

  const root = useMemo(() => {
    if (motifSvg) {
      const parsed = parseSafeCoverSvg(motifSvg, 'route-b-motif')
      if (parsed.ok) return parsed.root
    }
    const fallback = parseSafeCoverSvg(defaultRouteBMotifSvg(layout), 'route-b-motif')
    return fallback.ok ? fallback.root : null
  }, [motifSvg, layout])

  if (!root) return null
  return (
    <span className={`stage-rb-motif ${className}`} aria-hidden="true">
      {renderSafeSvgNode(root, idPrefix)}
    </span>
  )
}

export interface BookCoverArtProps {
  title: string
  cover?: BookCoverView | null
  kicker?: string
  figure?: string
}

export default function BookCoverArt({ title, cover, kicker, figure }: BookCoverArtProps) {
  const config: BookCoverConfig = cover?.config ?? DEFAULT_BOOK_COVER
  const isCjk = containsHan(title)

  if (config.kind === 'route-a' && cover?.svgDataUrl) {
    return (
      <span className="stage-book-cover-media-frame">
        <img
          className="stage-book-cover-media"
          src={cover.svgDataUrl}
          alt=""
          draggable={false}
        />
      </span>
    )
  }

  if (config.kind === 'image' && cover?.imageDataUrl) {
    return (
      <span className="stage-book-cover-media-frame">
        <img
          className="stage-book-cover-media"
          src={cover.imageDataUrl}
          alt=""
          draggable={false}
        />
        {config.showTitleOverlay && (
          <span className="stage-book-image-scrim">
            {kicker && <span className="stage-book-image-kicker">{kicker}</span>}
            <span className="stage-book-image-title">{title}</span>
          </span>
        )}
      </span>
    )
  }

  if (config.kind === 'route-b') {
    if (config.layout === 'thread-bound') {
      return (
        <>
          <span className="stage-rb-stitches" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </span>
          <span className="stage-rb-thread-grid">
            <span className="stage-rb-thread-left">
              <span className="stage-rb-kicker">{kicker ?? ''}</span>
              <SafeRouteBMotif motifSvg={config.motifSvg} layout={config.layout} className="stage-rb-motif--thread" />
              <span className="stage-rb-thread-meta">
                {config.sealText && <span className="stage-rb-seal">{config.sealText}</span>}
                {config.tagline && <span className="stage-rb-tagline">{config.tagline}</span>}
              </span>
            </span>
            <span className="stage-rb-title-slip">
              <span className="stage-rb-title-vertical" data-script={isCjk ? 'cjk' : 'latin'}>{title}</span>
            </span>
          </span>
        </>
      )
    }

    if (config.layout === 'modern-obi') {
      return (
        <>
          <span className="stage-rb-obi-top">
            <span className="stage-rb-obi-head">
              <span className="stage-rb-kicker">{kicker ?? ''}</span>
              {config.sealText && <span className="stage-rb-seal-inline">{config.sealText}</span>}
            </span>
            <span className="stage-rb-title-horizontal">{title}</span>
            <SafeRouteBMotif motifSvg={config.motifSvg} layout={config.layout} className="stage-rb-motif--obi" />
          </span>
          <span className="stage-rb-obi-band">
            {config.tagline && <span className="stage-rb-tagline stage-rb-tagline--obi">{config.tagline}</span>}
            {figure && <span className="stage-rb-obi-figure pi-num">{figure}</span>}
          </span>
        </>
      )
    }

    return (
      <span className="stage-rb-framed-inner">
        <span className="stage-rb-framed-head">
          {kicker && <span className="stage-rb-kicker">{kicker}</span>}
          {kicker && config.sealText && <span className="stage-rb-framed-dot" aria-hidden="true">·</span>}
          {config.sealText && <span className="stage-rb-kicker">{config.sealText}</span>}
        </span>
        <SafeRouteBMotif motifSvg={config.motifSvg} layout={config.layout} className="stage-rb-motif--framed" />
        <span className="stage-rb-framed-foot">
          <span className="stage-rb-title-framed">{title}</span>
          <span className="stage-rb-rule" aria-hidden="true" />
          {config.tagline && <span className="stage-rb-tagline stage-rb-tagline--center">{config.tagline}</span>}
        </span>
      </span>
    )
  }

  return (
    <>
      {kicker && <span className="stage-book-kicker">{kicker}</span>}
      <span className="stage-book-title" data-script={isCjk ? 'cjk' : 'latin'}>{title}</span>
      {figure && <span className="stage-book-figure pi-num">{figure}</span>}
    </>
  )
}
