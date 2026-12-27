import { describe, expect, it } from 'vitest'
import {
  BOOK_COVER_ROUTE_B_LAYOUTS,
  BOOK_COVER_TONES,
  DEFAULT_BOOK_COVER,
  defaultBookCoverTone,
  defaultRouteBMotifSvg,
  validateBookCoverConfig,
} from '../book-cover'
import { sanitizeCoverSvg } from '../safe-cover-svg'

describe('book-cover schema and validation', () => {
  it('provides valid built-in offline motifs for all three Route B layouts', () => {
    for (const layout of BOOK_COVER_ROUTE_B_LAYOUTS) {
      const svg = defaultRouteBMotifSvg(layout)
      expect(sanitizeCoverSvg(svg, 'route-b-motif').ok).toBe(true)
    }
  })

  it('validates default, route-b, route-a, and image v1 configs', () => {
    expect(validateBookCoverConfig(DEFAULT_BOOK_COVER)).toEqual({ ok: true, config: DEFAULT_BOOK_COVER })

    for (const tone of BOOK_COVER_TONES) {
      const routeB = validateBookCoverConfig({
        version: 1,
        kind: 'route-b',
        tone,
        layout: 'thread-bound',
        sealText: '雁门卷',
        tagline: '孤骑立断崖，残旗映暮云',
        motifSvg: defaultRouteBMotifSvg('thread-bound'),
      })
      expect(routeB.ok).toBe(true)
    }

    const routeA = validateBookCoverConfig({
      version: 1,
      kind: 'route-a',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><rect width="300" height="400" fill="#111827"/><text x="150" y="70" fill="#f8fafc">灯塔</text></svg>',
      modelId: 'model-1',
    })
    expect(routeA.ok).toBe(true)

    const image = validateBookCoverConfig({
      version: 1,
      kind: 'image',
      fileName: 'cover.png',
      sha256: 'a'.repeat(64),
      byteSize: 2048,
      showTitleOverlay: true,
    })
    expect(image.ok).toBe(true)

    const revisionedImage = validateBookCoverConfig({
      version: 1,
      kind: 'image',
      fileName: 'cover-0123456789abcdef.webp',
      sha256: 'b'.repeat(64),
      byteSize: 4096,
    })
    expect(revisionedImage.ok).toBe(true)
    expect(BOOK_COVER_TONES).toContain(defaultBookCoverTone('塞北残阳'))
  })

  it('rejects oversized seal/tagline, unknown fields, unsafe filenames, and malicious SVGs', () => {
    expect(validateBookCoverConfig({
      version: 1,
      kind: 'route-b',
      tone: 'navy',
      layout: 'modern-obi',
      sealText: '超过六个字的卷印',
      tagline: '短句',
    })).toMatchObject({ ok: false, reason: 'COVER_SEAL_INVALID' })

    expect(validateBookCoverConfig({
      version: 1,
      kind: 'route-b',
      tone: 'navy',
      layout: 'modern-obi',
      sealText: '初卷',
      tagline: '这是一句明显超过了十二个字符上限的腰封题词',
    })).toMatchObject({ ok: false, reason: 'COVER_TAGLINE_INVALID' })

    expect(validateBookCoverConfig({
      version: 1,
      kind: 'image',
      fileName: '../evil.png',
      sha256: 'a'.repeat(64),
      byteSize: 100,
    })).toMatchObject({ ok: false, reason: 'COVER_IMAGE_NAME_INVALID' })

    expect(validateBookCoverConfig({
      version: 1,
      kind: 'image',
      fileName: 'cover-nothex.png',
      sha256: 'a'.repeat(64),
      byteSize: 100,
    })).toMatchObject({ ok: false, reason: 'COVER_IMAGE_NAME_INVALID' })

    expect(validateBookCoverConfig({
      version: 1,
      kind: 'route-a',
      svg: '<svg viewBox="0 0 300 400"><script>alert(1)</script></svg>',
    }).ok).toBe(false)
  })
})
