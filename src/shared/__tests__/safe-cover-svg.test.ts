import { describe, expect, it } from 'vitest'
import {
  coverSvgToDataUrl,
  parseSafeCoverSvg,
  ROUTE_A_FULL_MAX_BYTES,
  ROUTE_B_MOTIF_MAX_BYTES,
  sanitizeCoverSvg,
} from '../safe-cover-svg'

describe('safe-cover-svg sanitizer', () => {
  it('accepts a valid route-b motif, strips full-bleed background rect, and normalizes colors to currentColor', () => {
    const raw = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">
      <rect x="0" y="0" width="120" height="120" fill="#112233"/>
      <circle cx="60" cy="60" r="32" stroke="#cc3300" stroke-width="2" fill="none"/>
      <path d="M24 84 L60 36 L96 84" stroke="rgb(10, 20, 30)" fill="#ffffff" opacity="0.7"/>
    </svg>`
    const result = sanitizeCoverSvg(raw, 'route-b-motif')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.svg).not.toContain('#112233')
    expect(result.svg).not.toContain('<rect')
    expect(result.svg).toContain('stroke="currentColor"')
    expect(result.svg).toContain('fill="currentColor"')
    expect(result.svg).toContain('viewBox="0 0 120 120"')
  })

  it('preserves full-size geometry inside <defs> and inherited paint attributes on route-b root', () => {
    const raw = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" fill="none" stroke="#334455" stroke-width="2">
      <defs>
        <clipPath id="frame"><rect x="0" y="0" width="120" height="120" fill="#ffffff"/></clipPath>
      </defs>
      <rect x="0" y="0" width="120" height="120" fill="#000000"/>
      <g clip-path="url(#frame)"><path d="M10 10 L110 110"/></g>
    </svg>`
    const result = sanitizeCoverSvg(raw, 'route-b-motif')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.svg).toContain('<clipPath id="frame"><rect')
    expect(result.svg).toContain('clip-path="url(#frame)"')
    expect(result.svg).toContain('stroke="currentColor"')
    expect(result.svg).toContain('stroke-width="2"')
    expect(result.svg).not.toContain('#000000')
  })

  it('forbids text and tspan in route-b-motif but allows them in route-a-full', () => {
    const withText = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400">
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#141824"/>
          <stop offset="100%" stop-color="#2c4a8c"/>
        </linearGradient>
        <clipPath id="frameClip"><rect x="0" y="0" width="300" height="400"/></clipPath>
      </defs>
      <g clip-path="url(#frameClip)">
        <rect x="0" y="0" width="300" height="400" fill="url(#sky)"/>
        <path d="M0 320 L120 240 L300 320 L300 400 L0 400 Z" fill="#0d111a"/>
        <text x="150" y="80" text-anchor="middle" font-size="32" fill="#f7f6f2"><tspan>塞北残阳</tspan></text>
      </g>
    </svg>`

    expect(sanitizeCoverSvg(withText, 'route-b-motif')).toMatchObject({ ok: false, reason: 'SVG_TEXT_FORBIDDEN_IN_MOTIF' })

    const routeA = sanitizeCoverSvg(withText, 'route-a-full')
    expect(routeA.ok).toBe(true)
    if (!routeA.ok) return
    expect(routeA.svg).toContain('fill="url(#sky)"')
    expect(routeA.svg).toContain('clip-path="url(#frameClip)"')
    expect(routeA.svg).toContain('<tspan>塞北残阳</tspan>')
    expect(coverSvgToDataUrl(routeA.svg).startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
  })

  it.each([
    ['script tag', '<svg viewBox="0 0 120 120"><script>alert(1)</script><circle cx="60" cy="60" r="10"/></svg>'],
    ['onload handler', '<svg viewBox="0 0 120 120" onload="alert(1)"><circle cx="60" cy="60" r="10"/></svg>'],
    ['onclick handler', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" onClick="alert(1)"/></svg>'],
    ['foreignObject', '<svg viewBox="0 0 120 120"><foreignObject width="100" height="100"><body/></foreignObject></svg>'],
    ['external image tag', '<svg viewBox="0 0 120 120"><image href="https://example.test/x.png" width="100" height="100"/></svg>'],
    ['iframe tag', '<svg viewBox="0 0 120 120"><iframe src="https://example.test"/></svg>'],
    ['style tag', '<svg viewBox="0 0 120 120"><style>rect{fill:red}</style><rect width="10" height="10"/></svg>'],
    ['inline style attr', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" style="fill:url(https://example.test/x)"/></svg>'],
    ['animate tag', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10"><animate attributeName="r" to="20"/></circle></svg>'],
    ['external url() fill', '<svg viewBox="0 0 300 400"><rect width="300" height="400" fill="url(https://example.test/evil.svg#g)"/></svg>'],
    ['css backslash escape in mask', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" mask="u\\72 l(\\68 ttps://example.test/mask.svg#m)"/></svg>'],
    ['css backslash escape in fill', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" fill="u\\72 l(https://example.test/a)"/></svg>'],
    ['css comment in fill', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" fill="/*x*/red"/></svg>'],
    ['css comment in stroke-width', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" stroke-width="1/*comment*/"/></svg>'],
    ['css image-set in opacity', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" opacity="image-set(foo)"/></svg>'],
    ['css backslash escape in transform', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" transform="translate(1\\20 2)"/></svg>'],
    ['css image-set function', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" fill="image-set(url(#a) 1x)"/></svg>'],
    ['css image function', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" fill="image(&quot;art.png&quot;)"/></svg>'],
    ['css cross-fade function', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" fill="cross-fade(red, blue)"/></svg>'],
    ['css src function', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" fill="src(#a)"/></svg>'],
    ['non-url clip-path', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" clip-path="inset(0)"/></svg>'],
    ['use tag disallowed', '<svg viewBox="0 0 120 120"><defs><circle id="dot" cx="0" cy="0" r="4"/></defs><use href="#dot" x="40" y="60"/></svg>'],
    ['duplicate id', '<svg viewBox="0 0 120 120"><circle id="dup" cx="30" cy="30" r="10"/><circle id="dup" cx="60" cy="60" r="10"/></svg>'],
    ['entity lone surrogate', '<svg viewBox="0 0 120 120"><circle id="a" cx="60" cy="60" r="10" fill="&#xD800;"/></svg>'],
    ['raw lone surrogate', `<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" fill="\uD800"/></svg>`],
    ['entity null control char', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" fill="&#0;red"/></svg>'],
    ['entity vertical tab control char', '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10" fill="&#x0B;red"/></svg>'],
    ['javascript href', '<svg viewBox="0 0 120 120"><use href="javascript:alert(1)"/></svg>'],
    ['entity-encoded javascript', '<svg viewBox="0 0 120 120"><path d="M0 0" fill="&#x6a;avascript:alert(1)"/></svg>'],
    ['xml entity doctype', '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10"/></svg>'],
    ['xml cdata', '<svg viewBox="0 0 120 120"><![CDATA[evil]]><circle cx="60" cy="60" r="10"/></svg>'],
    ['xml processing instruction', '<?xml-stylesheet type="text/xsl" href="https://example.test/x.xsl"?><svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="10"/></svg>'],
    ['xml comment', '<svg viewBox="0 0 120 120"><!-- comment --><circle cx="60" cy="60" r="10"/></svg>'],
    ['external use ref', '<svg viewBox="0 0 120 120"><use xlink:href="https://example.test/sprite.svg#a"/></svg>'],
    ['undefined local url ref', '<svg viewBox="0 0 300 400"><rect width="300" height="400" fill="url(#missing)"/></svg>'],
    ['data uri in attr', '<svg viewBox="0 0 300 400"><rect width="300" height="400" fill="data:text/html,evil"/></svg>'],
    ['nested svg', '<svg viewBox="0 0 120 120"><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="2"/></svg></svg>'],
  ])('rejects malicious or disallowed payload: %s', (_label, payload) => {
    expect(sanitizeCoverSvg(payload, 'route-a-full').ok).toBe(false)
    expect(sanitizeCoverSvg(payload, 'route-b-motif').ok).toBe(false)
  })

  it('enforces strict size limits for both modes', () => {
    const bigMotif = `<svg viewBox="0 0 120 120"><path d="M0 0 ${'L1 1 '.repeat(2000)}"/></svg>`
    expect(Buffer.byteLength(bigMotif, 'utf8')).toBeGreaterThan(ROUTE_B_MOTIF_MAX_BYTES)
    expect(sanitizeCoverSvg(bigMotif, 'route-b-motif')).toMatchObject({ ok: false, reason: 'SVG_TOO_LARGE' })

    const bigFull = `<svg viewBox="0 0 300 400"><path d="M0 0 ${'L1 1 '.repeat(22000)}"/></svg>`
    expect(Buffer.byteLength(bigFull, 'utf8')).toBeGreaterThan(ROUTE_A_FULL_MAX_BYTES)
    expect(sanitizeCoverSvg(bigFull, 'route-a-full')).toMatchObject({ ok: false, reason: 'SVG_TOO_LARGE' })
  })

  it('allows same-document linearGradient href referencing a defined gradient', () => {
    const raw = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400">
      <defs>
        <linearGradient id="base"><stop offset="0%" stop-color="#111"/><stop offset="100%" stop-color="#222"/></linearGradient>
        <linearGradient id="copy" href="#base" x1="0" y1="0" x2="1" y2="1"/>
      </defs>
      <rect width="300" height="400" fill="url(#copy)"/>
    </svg>`
    const parsed = parseSafeCoverSvg(raw, 'route-a-full')
    expect(parsed.ok).toBe(true)
  })

  it('rejects non-drawable SVGs that only contain shapes inside defs, clipPath, or mask while allowing clipped visible shapes', () => {
    const defsOnly = '<svg viewBox="0 0 120 120"><defs><rect width="120" height="120"/></defs></svg>'
    const clipOnly = '<svg viewBox="0 0 120 120"><clipPath id="c"><rect width="120" height="120"/></clipPath></svg>'
    const maskOnly = '<svg viewBox="0 0 120 120"><mask id="m"><circle cx="60" cy="60" r="30"/></mask></svg>'

    expect(sanitizeCoverSvg(defsOnly, 'route-a-full')).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(defsOnly, 'route-b-motif')).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(clipOnly, 'route-a-full')).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(maskOnly, 'route-a-full')).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })

    const withVisiblePath = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">
      <defs><clipPath id="c"><rect width="120" height="120"/></clipPath></defs>
      <path d="M16 96 L60 24 L104 96" stroke="currentColor" stroke-width="2" clip-path="url(#c)"/>
    </svg>`
    expect(sanitizeCoverSvg(withVisiblePath, 'route-b-motif').ok).toBe(true)
    expect(sanitizeCoverSvg(withVisiblePath, 'route-a-full').ok).toBe(true)
  })

  it('validates actual renderability of shapes, inherited paint, and non-rendering gradient containers', () => {
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><path d="M10 10 L110 110"/></svg>',
      'route-b-motif',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })

    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><rect width="0" height="10" fill="#111"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><rect width="0" height="10" fill="#111"/></svg>',
      'route-b-motif',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })

    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><linearGradient id="g"><rect width="10" height="10" fill="#111"/></linearGradient></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><radialGradient id="rg"><circle cx="60" cy="60" r="10" fill="#111"/></radialGradient></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })

    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><line x1="10" y1="10" x2="10" y2="10" stroke="currentColor"/></svg>',
      'route-b-motif',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><line x1="10" y1="10" x2="90" y2="90" fill="currentColor"/></svg>',
      'route-b-motif',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="24" stroke="currentColor" stroke-width="0"/></svg>',
      'route-b-motif',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="24" stroke="currentColor" opacity="0"/></svg>',
      'route-b-motif',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })

    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><path d="M10 10 L110 110" stroke="currentColor"/></svg>',
      'route-b-motif',
    ).ok).toBe(true)
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><g stroke="currentColor"><circle cx="60" cy="60" r="24"/></g></svg>',
      'route-b-motif',
    ).ok).toBe(true)
  })

  it('handles SVG/CSS length units, ellipse auto-radius, empty Z paths, fill-only polylines, zero-alpha colors, and stop containers', () => {
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><line x1="1in" x2="1px" y1="10" y2="10" stroke="red"/></svg>',
      'route-a-full',
    ).ok).toBe(true)
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><line x1="1in" x2="96px" y1="10" y2="10" stroke="red"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><line x1="1em" x2="1px" y1="10" y2="10" stroke="red"/></svg>',
      'route-a-full',
    ).ok).toBe(true)
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="1ex" fill="red"/></svg>',
      'route-a-full',
    ).ok).toBe(true)
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><ellipse cx="20" cy="20" rx="10" fill="red"/></svg>',
      'route-a-full',
    ).ok).toBe(true)
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><ellipse cx="20" cy="20" rx="auto" ry="10" fill="red"/></svg>',
      'route-a-full',
    ).ok).toBe(true)
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><ellipse cx="20" cy="20" rx="0" fill="red"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })

    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><path d="M10 10Z" fill="red"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><polyline points="0,0 10,10" fill="red"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><polyline points="0,0 5,5 10,10" fill="red"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><polyline points="0,0 10,10" stroke="red"/></svg>',
      'route-a-full',
    ).ok).toBe(true)
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><polygon points="0,0 20,0 10,20" fill="red"/></svg>',
      'route-a-full',
    ).ok).toBe(true)

    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><rect width="20" height="20" fill="#0000"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><rect width="20" height="20" fill="#11223300"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><rect width="20" height="20" fill="rgba(0, 0, 0, 0)"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><rect width="20" height="20" fill="rgb(0 0 0 / 0%)"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><rect width="20" height="20" fill="#11223380"/></svg>',
      'route-a-full',
    ).ok).toBe(true)
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><rect width="20" height="20" fill="rgba(0,0,0,0.5)"/></svg>',
      'route-a-full',
    ).ok).toBe(true)
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><stop offset="0%"><rect width="20" height="20" fill="#111"/></stop></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })

    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 0.00001 0.00001"><polygon points="0,0 0.00001,0 0,0.00001" fill="red"/></svg>',
      'route-a-full',
    ).ok).toBe(true)
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 0.0000000005 0.0000000005"><line x1="0" x2="0.0000000005px" stroke-width="0.0000000005" stroke="red"/></svg>',
      'route-a-full',
    ).ok).toBe(true)
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 20 20"><polygon points="0,0 10,10 10,0 0,10" fill="red"/></svg>',
      'route-a-full',
    ).ok).toBe(true)
    expect(sanitizeCoverSvg(
      '<svg viewBox="1000 1000 1 1"><polyline points="1000,1000 1000.001,1000.002 1000.002,1000.004" fill="red"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><g transform="scale(0)"><rect x="10" y="10" width="20" height="20" fill="red"/></g></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><rect x="10" y="10" width="20" height="20" fill="red" transform="translate(5,5) scaleY(0)"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><g transform="scale(0.5, 1)"><rect x="10" y="10" width="20" height="20" fill="red"/></g></svg>',
      'route-a-full',
    ).ok).toBe(true)
  })

  it('handles malformed color and numeric attributes in strictly linear time without ReDoS', () => {
    const spaces60 = ' '.repeat(60)
    const malformedComma = `<svg viewBox="0 0 120 120"><rect width="20" height="20" fill="rgba(${spaces60},${spaces60},${spaces60},${spaces60}x"/></svg>`
    const malformedClosedComma = `<svg viewBox="0 0 120 120"><rect width="20" height="20" fill="rgba(${spaces60},${spaces60},${spaces60},${spaces60}0)"/></svg>`
    const malformedSlash = `<svg viewBox="0 0 120 120"><rect width="20" height="20" fill="rgb(/${' '.repeat(20_000)}x"/></svg>`
    const malformedClosedSlash = `<svg viewBox="0 0 120 120"><rect width="20" height="20" fill="rgb(0 0 0 /${' '.repeat(20_000)}0)"/></svg>`
    const malformedDigits = `<svg viewBox="0 0 120 120"><rect width="${'9'.repeat(20_000)}!" height="20" fill="#111"/></svg>`

    expect(sanitizeCoverSvg(malformedComma, 'route-a-full').ok).toBe(true)
    expect(sanitizeCoverSvg(malformedClosedComma, 'route-a-full')).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(malformedSlash, 'route-a-full').ok).toBe(true)
    expect(sanitizeCoverSvg(malformedClosedSlash, 'route-a-full')).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(malformedDigits, 'route-a-full')).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
  })

  it('preserves full-bleed rects inside top-level clipPath and mask containers in route-b-motif mode', () => {
    const raw = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">
      <clipPath id="topClip"><rect x="0" y="0" width="120" height="120" fill="#ffffff"/></clipPath>
      <mask id="topMask"><rect x="0" y="0" width="120" height="120" fill="#ffffff"/></mask>
      <rect x="0" y="0" width="120" height="120" fill="#112233"/>
      <g clip-path="url(#topClip)" mask="url(#topMask)">
        <path d="M16 96 L60 24 L104 96" stroke="#223344" stroke-width="2"/>
      </g>
    </svg>`
    const result = sanitizeCoverSvg(raw, 'route-b-motif')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.svg).toContain('<clipPath id="topClip"><rect')
    expect(result.svg).toContain('<mask id="topMask"><rect')
    expect(result.svg).not.toContain('#112233')
  })

  it('preserves allowlisted display and visibility attributes and excludes hidden elements from renderable shapes', () => {
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><g display="none"><circle cx="60" cy="60" r="24" fill="#111"/></g></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><rect x="10" y="10" width="40" height="40" fill="#111" visibility="hidden"/></svg>',
      'route-a-full',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })
    expect(sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><g display="none"><path d="M10 10 L110 110" stroke="currentColor"/></g></svg>',
      'route-b-motif',
    )).toEqual({ ok: false, reason: 'SVG_EMPTY_DRAWABLE' })

    const mixed = sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><g display="none"><rect x="10" y="10" width="40" height="40" fill="#111"/></g><rect x="20" y="20" width="20" height="20" fill="#222" visibility="hidden"/><circle cx="60" cy="60" r="20" fill="#333"/></svg>',
      'route-a-full',
    )
    expect(mixed.ok).toBe(true)
    if (mixed.ok) {
      expect(mixed.svg).toContain('<g display="none">')
      expect(mixed.svg).toContain('visibility="hidden"')
    }

    const revealedChild = sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><g visibility="hidden"><circle cx="60" cy="60" r="20" fill="#333" visibility="visible"/></g></svg>',
      'route-a-full',
    )
    expect(revealedChild.ok).toBe(true)
    if (revealedChild.ok) {
      expect(revealedChild.svg).toContain('visibility="hidden"')
      expect(revealedChild.svg).toContain('visibility="visible"')
    }

    const invalidKeyword = sanitizeCoverSvg(
      '<svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="20" fill="#333" display="flex" visibility="bogus"/></svg>',
      'route-a-full',
    )
    expect(invalidKeyword.ok).toBe(true)
    if (invalidKeyword.ok) {
      expect(invalidKeyword.svg).not.toContain('display=')
      expect(invalidKeyword.svg).not.toContain('visibility=')
    }
  })
})
