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

  it('allows same-document <use href="#id"> referencing a defined element', () => {
    const raw = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">
      <defs><circle id="dot" cx="0" cy="0" r="4" fill="currentColor"/></defs>
      <use href="#dot" x="40" y="60"/>
      <use href="#dot" x="80" y="60"/>
    </svg>`
    const parsed = parseSafeCoverSvg(raw, 'route-b-motif')
    expect(parsed.ok).toBe(true)
  })
})
