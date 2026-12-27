import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: () => ({ isEmpty: () => true }),
  },
}))

import { BookCoverService, type BookCoverStoryBrief } from '../book-cover-service'
import { DEFAULT_BOOK_COVER, defaultRouteBMotifSvg } from '../../../src/shared/book-cover'
import type { ModelProfile } from '../../../src/shared/ipc-channels'

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
])
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])
const FAKE_MODEL: ModelProfile = {
  id: 'cover-model',
  name: 'Cover Model',
  provider: 'openai',
  protocol: 'openai',
  baseUrl: 'https://api.example.test/v1',
  apiKey: 'test-key',
  modelName: 'gpt-4.1',
  maxTokens: 4096,
  temperature: 0.7,
  purposes: ['generation'],
}
const BRIEF: BookCoverStoryBrief = {
  title: '塞北残阳',
  genre: '武侠',
  subGenre: '传统武侠',
  targetAudience: '成年读者',
  coreOutline: '孤骑守雁门关外残旗。',
  worldSetting: '大漠风沙。',
  protagonistProfile: '沈沧浪。',
  premise: '残旗之下藏旧盟。',
  writingStyle: '苍凉凝练',
  writingLanguage: 'zh-CN',
}

const roots: string[] = []
function createProjectDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'book-cover-service-'))
  roots.push(root)
  const storageRoot = path.join(root, '.ai-novel')
  fs.mkdirSync(storageRoot, { recursive: true })
  return { root, storageRoot }
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('BookCoverService', () => {
  it('saves, reads, updates overlay, cleans sibling extensions, and resets covers atomically', () => {
    const { root, storageRoot } = createProjectDir()
    const service = new BookCoverService({ compress: (bytes, extension) => ({ bytes, extension }) })

    expect(service.readFromProjectRoot(root)).toEqual({ config: DEFAULT_BOOK_COVER })

    const routeB = service.saveToStorageRoot(storageRoot, {
      kind: 'route-b',
      tone: 'umber',
      layout: 'thread-bound',
      sealText: '雁门卷',
      tagline: '孤骑立断崖',
      motifSvg: defaultRouteBMotifSvg('thread-bound'),
    })
    expect(routeB.config).toMatchObject({ kind: 'route-b', tone: 'umber', layout: 'thread-bound', sealText: '雁门卷' })
    expect(service.readFromProjectRoot(root).config).toEqual(routeB.config)

    const pngSaved = service.saveToStorageRoot(storageRoot, {
      kind: 'image',
      base64: PNG_BYTES.toString('base64'),
      showTitleOverlay: false,
    })
    expect(pngSaved.config).toMatchObject({ kind: 'image', fileName: 'cover.png', showTitleOverlay: false })
    expect(pngSaved.imageDataUrl?.startsWith('data:image/png;base64,')).toBe(true)
    expect(fs.existsSync(path.join(storageRoot, 'cover', 'cover.png'))).toBe(true)

    const overlayUpdated = service.saveToStorageRoot(storageRoot, { kind: 'image', showTitleOverlay: true })
    expect(overlayUpdated.config).toMatchObject({ kind: 'image', fileName: 'cover.png', showTitleOverlay: true })

    const jpgSaved = service.saveToStorageRoot(storageRoot, {
      kind: 'image',
      base64: JPG_BYTES.toString('base64'),
      showTitleOverlay: true,
    })
    expect(jpgSaved.config).toMatchObject({ kind: 'image', fileName: 'cover.jpg' })
    expect(fs.existsSync(path.join(storageRoot, 'cover', 'cover.png'))).toBe(false)
    expect(fs.existsSync(path.join(storageRoot, 'cover', 'cover.jpg'))).toBe(true)

    const routeASaved = service.saveToStorageRoot(storageRoot, {
      kind: 'route-a',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><rect width="300" height="400" fill="#141418"/><circle cx="150" cy="180" r="50" fill="#d97706"/></svg>',
      modelId: 'cover-model',
    })
    expect(routeASaved.config.kind).toBe('route-a')
    expect(routeASaved.svgDataUrl?.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    expect(fs.existsSync(path.join(storageRoot, 'cover', 'cover.jpg'))).toBe(false)

    const reset = service.resetInStorageRoot(storageRoot)
    expect(reset).toEqual({ config: DEFAULT_BOOK_COVER })
    expect(fs.existsSync(path.join(storageRoot, 'cover'))).toBe(false)
  })

  it('rejects spoofed image bytes and refuses symlinked cover files on read', async () => {
    const { root, storageRoot } = createProjectDir()
    const service = new BookCoverService({ compress: (bytes, extension) => ({ bytes, extension }) })

    const spoofedPath = path.join(root, 'fake.png')
    fs.writeFileSync(spoofedPath, '<svg><script>alert(1)</script></svg>', 'utf8')
    await expect(service.previewImageFile(spoofedPath)).rejects.toThrow('BOOK_COVER_IMAGE_FORMAT_INVALID')

    expect(() => service.saveToStorageRoot(storageRoot, {
      kind: 'image',
      base64: Buffer.from('not-an-image').toString('base64'),
    })).toThrow('BOOK_COVER_IMAGE_FORMAT_INVALID')

    const coverDir = path.join(storageRoot, 'cover')
    fs.mkdirSync(coverDir, { recursive: true })
    const hardLinked = path.join(coverDir, 'cover.json')
    const decoy = path.join(root, 'decoy.json')
    fs.writeFileSync(decoy, JSON.stringify({
      version: 1,
      kind: 'route-b',
      tone: 'navy',
      layout: 'modern-obi',
      sealText: '卷一',
      tagline: '风起云涌',
    }))
    fs.linkSync(decoy, hardLinked)
    expect(service.readFromProjectRoot(root)).toEqual({ config: DEFAULT_BOOK_COVER })
  })

  it('generates Route B JSON with automatic geometric fallback when model motif is unsafe', async () => {
    const service = new BookCoverService({
      callLlm: async () => ({
        success: true,
        finishReason: 'stop',
        content: `<think>thinking...</think>
        \`\`\`json
        {
          "tone": "umber",
          "layout": "framed-emblem",
          "sealText": "雁门卷超长截断测试",
          "tagline": "孤骑立断崖残旗映暮云超出长度",
          "motifSvg": "<svg viewBox=\\"0 0 120 120\\"><script>alert(1)</script></svg>"
        }
        \`\`\``,
      }),
    })

    const result = await service.generateAiCover({ route: 'route-b' }, FAKE_MODEL, BRIEF)
    expect(result.success).toBe(true)
    if (!result.success || result.route !== 'route-b') return
    expect(result.draft.tone).toBe('umber')
    expect(result.draft.layout).toBe('framed-emblem')
    expect([...result.draft.sealText].length).toBeLessThanOrEqual(6)
    expect([...result.draft.tagline].length).toBeLessThanOrEqual(12)
    expect(result.usedFallbackMotif).toBe(true)
    expect(result.draft.motifSvg).toBe(defaultRouteBMotifSvg('framed-emblem'))
  })

  it('sanitizes valid Route A SVG and rejects unsafe Route A SVG with SVG_INVALID', async () => {
    const okService = new BookCoverService({
      callLlm: async () => ({
        success: true,
        finishReason: 'stop',
        content: '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><!-- 远山 --><rect width="300" height="400" fill="#182030"/><text x="150" y="72" text-anchor="middle" fill="#f7f6f2">塞北残阳</text></svg>\n```',
      }),
    })
    const ok = await okService.generateAiCover({ route: 'route-a', modelId: 'cover-model', visualHint: '残阳与雁门' }, FAKE_MODEL, BRIEF)
    expect(ok.success).toBe(true)
    if (ok.success && ok.route === 'route-a') {
      expect(ok.svgDataUrl.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
      expect(ok.draft.svg).not.toContain('<!--')
    }

    const evilService = new BookCoverService({
      callLlm: async () => ({
        success: true,
        finishReason: 'stop',
        content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><script>alert(1)</script><rect width="300" height="400" fill="#000"/></svg>',
      }),
    })
    const failed = await evilService.generateAiCover({ route: 'route-a' }, FAKE_MODEL, BRIEF)
    expect(failed).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_AI_SVG_INVALID' },
      reasonCode: 'SVG_INVALID',
    })
  })
})
