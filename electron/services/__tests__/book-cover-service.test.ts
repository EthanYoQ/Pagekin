import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  createFromBuffer: vi.fn(),
}))

vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: (...args: unknown[]) => mockState.createFromBuffer(...args),
  },
}))

import { BookCoverService, compressCoverImage, writeFileAtomic, type BookCoverStoryBrief } from '../book-cover-service'
import { readProviderJson } from '../../llm/provider-http-failure'
import { DEFAULT_BOOK_COVER, defaultRouteBMotifSvg } from '../../../src/shared/book-cover'
import { createAutoReasoningProbeCoordinator } from '../../llm/auto-reasoning-probe'
import { resolveAutoProbeFingerprint } from '../../../src/shared/reasoning-auto-probe'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import { listTemporaryDirectory } from '../../../test/helpers/temporary-directory'

const VALID_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const TRUNCATED_PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
const VALID_JPG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01,
  0x00, 0x48, 0x00, 0x48, 0x00, 0x00, 0xff, 0xd9,
])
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
  const tmpBase = fs.realpathSync.native(os.tmpdir())
  const root = fs.mkdtempSync(path.join(tmpBase, 'book-cover-service-'))
  roots.push(root)
  const storageRoot = path.join(root, '.ai-novel')
  fs.mkdirSync(storageRoot, { recursive: true })
  return { root, storageRoot }
}

beforeEach(() => {
  mockState.createFromBuffer.mockReset()
  mockState.createFromBuffer.mockImplementation((bytes: Buffer) => {
    if (bytes.equals(TRUNCATED_PNG_BYTES)) {
      return { isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) }
    }
    return {
      isEmpty: () => false,
      getSize: () => ({ width: 600, height: 800 }),
      resize: ({ width, height }: { width: number; height: number }) => ({
        getSize: () => ({ width, height }),
        toPNG: () => VALID_PNG_BYTES,
        toJPEG: () => VALID_JPG_BYTES,
      }),
      toPNG: () => bytes,
      toJPEG: () => bytes,
    }
  })
})

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('BookCoverService', () => {
  it('saves revisioned image files, updates overlay, cleans sibling files, and resets cleanly even with stray subdirs', () => {
    const { root, storageRoot } = createProjectDir()
    const service = new BookCoverService()

    expect(service.readFromProjectRoot(root)).toEqual({ success: true, cover: { config: DEFAULT_BOOK_COVER } })

    const routeB = service.saveToStorageRoot(storageRoot, {
      kind: 'route-b',
      tone: 'umber',
      layout: 'thread-bound',
      sealText: '雁门卷',
      tagline: '孤骑立断崖',
      motifSvg: defaultRouteBMotifSvg('thread-bound'),
    })
    expect(routeB.config).toMatchObject({ kind: 'route-b', tone: 'umber', layout: 'thread-bound', sealText: '雁门卷' })
    expect(service.readFromProjectRoot(root)).toEqual({ success: true, cover: routeB })

    const pngSaved = service.saveToStorageRoot(storageRoot, {
      kind: 'image',
      base64: VALID_PNG_BYTES.toString('base64'),
      showTitleOverlay: false,
    })
    expect(pngSaved.config.kind).toBe('image')
    if (pngSaved.config.kind !== 'image') return
    expect(pngSaved.config.fileName).toMatch(/^cover-[a-f0-9]{16}\.png$/u)
    expect(pngSaved.imageDataUrl?.startsWith('data:image/png;base64,')).toBe(true)
    const firstPngFile = path.join(storageRoot, 'cover', pngSaved.config.fileName)
    expect(fs.existsSync(firstPngFile)).toBe(true)

    const overlayUpdated = service.saveToStorageRoot(storageRoot, { kind: 'image', showTitleOverlay: true })
    expect(overlayUpdated.config).toMatchObject({ kind: 'image', fileName: pngSaved.config.fileName, showTitleOverlay: true })

    const jpgSaved = service.saveToStorageRoot(storageRoot, {
      kind: 'image',
      base64: VALID_JPG_BYTES.toString('base64'),
      showTitleOverlay: true,
    })
    expect(jpgSaved.config.kind).toBe('image')
    if (jpgSaved.config.kind !== 'image') return
    expect(jpgSaved.config.fileName).toMatch(/^cover-[a-f0-9]{16}\.jpg$/u)
    expect(fs.existsSync(firstPngFile)).toBe(false)
    expect(fs.existsSync(path.join(storageRoot, 'cover', jpgSaved.config.fileName))).toBe(true)

    const routeASaved = service.saveToStorageRoot(storageRoot, {
      kind: 'route-a',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><rect width="300" height="400" fill="#141418"/><circle cx="150" cy="180" r="50" fill="#d97706"/></svg>',
      modelId: 'cover-model',
    })
    expect(routeASaved.config.kind).toBe('route-a')
    expect(routeASaved.svgDataUrl?.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    expect(fs.existsSync(path.join(storageRoot, 'cover', jpgSaved.config.fileName))).toBe(false)

    fs.mkdirSync(path.join(storageRoot, 'cover', 'stray-subdir'), { recursive: true })
    const resetWithSubdir = service.resetInStorageRoot(storageRoot)
    expect(resetWithSubdir).toEqual({ config: DEFAULT_BOOK_COVER })
    expect(fs.existsSync(path.join(storageRoot, 'cover', 'cover.json'))).toBe(false)
    expect(fs.existsSync(path.join(storageRoot, 'cover', 'stray-subdir'))).toBe(true)

    fs.rmSync(path.join(storageRoot, 'cover', 'stray-subdir'), { recursive: true, force: true })
    expect(service.resetInStorageRoot(storageRoot)).toEqual({ config: DEFAULT_BOOK_COVER })
    expect(fs.existsSync(path.join(storageRoot, 'cover'))).toBe(false)
  })

  it('preserves previous cover intact and cleans staged image when cover.json write fails', () => {
    const { root, storageRoot } = createProjectDir()
    const baseService = new BookCoverService()
    const initial = baseService.saveToStorageRoot(storageRoot, {
      kind: 'image',
      base64: VALID_PNG_BYTES.toString('base64'),
      showTitleOverlay: false,
    })
    expect(initial.config.kind).toBe('image')
    if (initial.config.kind !== 'image') return

    const faultyService = new BookCoverService({
      writeFile: (target, bytes) => {
        if (path.basename(target) === 'cover.json') {
          throw new Error('ENOSPC')
        }
        writeFileAtomic(target, bytes)
      },
    })

    expect(() => faultyService.saveToStorageRoot(storageRoot, {
      kind: 'image',
      base64: VALID_JPG_BYTES.toString('base64'),
      showTitleOverlay: true,
    })).toThrow('ENOSPC')

    const coverDir = path.join(storageRoot, 'cover')
    const remainingFiles = listTemporaryDirectory(coverDir).map(entry => entry.name).sort()
    expect(remainingFiles).toEqual([initial.config.fileName, 'cover.json'].sort())
    expect(baseService.readFromProjectRoot(root)).toEqual({ success: true, cover: initial })
  })

  it('rejects corrupt/truncated images and resizes oversized images to <= 900x1200', () => {
    expect(() => compressCoverImage(TRUNCATED_PNG_BYTES, 'png')).toThrow('BOOK_COVER_IMAGE_FORMAT_INVALID')

    const resizeSpy = vi.fn(({ width, height }: { width: number; height: number }) => ({
      getSize: () => ({ width, height }),
      toPNG: () => VALID_PNG_BYTES,
      toJPEG: () => VALID_JPG_BYTES,
    }))
    mockState.createFromBuffer.mockReturnValueOnce({
      isEmpty: () => false,
      getSize: () => ({ width: 1800, height: 2400 }),
      resize: resizeSpy,
      toPNG: () => VALID_PNG_BYTES,
      toJPEG: () => VALID_JPG_BYTES,
    })

    const resized = compressCoverImage(VALID_PNG_BYTES, 'png')
    expect(resizeSpy).toHaveBeenCalledWith({ width: 900, height: 1200, quality: 'good' })
    expect(resized.extension).toBe('png')
  })

  it('rejects spoofed image bytes and refuses hardlinked cover files on read', async () => {
    const { root, storageRoot } = createProjectDir()
    const service = new BookCoverService()

    const spoofedPath = path.join(root, 'fake.png')
    fs.writeFileSync(spoofedPath, '<svg><script>alert(1)</script></svg>', 'utf8')
    await expect(service.previewImageFile(spoofedPath)).rejects.toThrow('BOOK_COVER_IMAGE_FORMAT_INVALID')

    const truncatedPath = path.join(root, 'truncated.png')
    fs.writeFileSync(truncatedPath, TRUNCATED_PNG_BYTES)
    await expect(service.previewImageFile(truncatedPath)).rejects.toThrow('BOOK_COVER_IMAGE_FORMAT_INVALID')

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
    expect(service.readFromProjectRoot(root)).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_READ_FAILED' },
    })
  })

  it('distinguishes absent cover from unreadable, invalid, or hash-mismatched saved covers', () => {
    const { root, storageRoot } = createProjectDir()
    const service = new BookCoverService()

    expect(service.readFromProjectRoot(root)).toEqual({ success: true, cover: { config: DEFAULT_BOOK_COVER } })

    const coverDir = path.join(storageRoot, 'cover')
    fs.mkdirSync(coverDir, { recursive: true })
    expect(service.readFromProjectRoot(root)).toEqual({ success: true, cover: { config: DEFAULT_BOOK_COVER } })

    const jsonPath = path.join(coverDir, 'cover.json')
    fs.writeFileSync(jsonPath, '{bad json', 'utf8')
    expect(service.readFromProjectRoot(root)).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_READ_FAILED' },
    })

    fs.writeFileSync(jsonPath, JSON.stringify({ version: 1, kind: 'route-b', tone: 'unknown' }), 'utf8')
    expect(service.readFromProjectRoot(root)).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_READ_FAILED' },
    })

    const savedImage = service.saveToStorageRoot(storageRoot, {
      kind: 'image',
      base64: VALID_PNG_BYTES.toString('base64'),
      showTitleOverlay: true,
    })
    expect(savedImage.config.kind).toBe('image')
    if (savedImage.config.kind !== 'image') return
    const imagePath = path.join(coverDir, savedImage.config.fileName)
    fs.writeFileSync(imagePath, VALID_JPG_BYTES)
    expect(service.readFromProjectRoot(root)).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_READ_FAILED' },
    })

    fs.rmSync(imagePath, { force: true })
    expect(service.readFromProjectRoot(root)).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_READ_FAILED' },
    })
  })

  it('generates Route B JSON with automatic geometric fallback and fails honestly on non-JSON responses', async () => {
    const okService = new BookCoverService({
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

    const result = await okService.generateAiCover({ route: 'route-b' }, FAKE_MODEL, BRIEF)
    expect(result.success).toBe(true)
    if (!result.success || result.route !== 'route-b') return
    expect(result.draft.tone).toBe('umber')
    expect(result.draft.layout).toBe('framed-emblem')
    expect([...result.draft.sealText].length).toBeLessThanOrEqual(6)
    expect([...result.draft.tagline].length).toBeLessThanOrEqual(12)
    expect(result.usedFallbackMotif).toBe(true)
    expect(result.draft.motifSvg).toBe(defaultRouteBMotifSvg('framed-emblem'))

    const invalidPayloads = [
      '抱歉，我暂时无法为您提供封面设计方案。',
      '[{}]',
      '{} trailing',
      '{"tone": "navy"} trailing',
      '{}',
      '```json\n{}\n```',
      '{"tone": "unknown", "layout": "bad", "sealText": "", "tagline": "   ", "motifSvg": "<svg><script/></svg>"}',
    ]
    for (const content of invalidPayloads) {
      const badService = new BookCoverService({
        callLlm: async () => ({
          success: true,
          finishReason: 'stop',
          content,
        }),
      })
      const failed = await badService.generateAiCover({ route: 'route-b' }, FAKE_MODEL, BRIEF)
      expect(failed).toEqual({
        success: false,
        failure: { code: 'BOOK_COVER_AI_FAILED' },
      })
    }
  })

  it.each(['route-a', 'route-b'] as const)('keeps balance advice for %s', async route => {
    const service = new BookCoverService({ callLlm: async () => ({
      success: false, content: '', finishReason: 'error', error: 'LLM_REQUEST_FAILED',
      advice: 'error.connectionTestNoBalance', httpFailure: { status: 402, body: '' },
    }) })
    expect(await service.generateAiCover({ route }, FAKE_MODEL, BRIEF)).toEqual({
      success: false, failure: { code: 'GENERATION_PROVIDER_NO_BALANCE' },
    })
  })

  it('preserves strict balance verdict from full provider responses without misclassifying HTML or generic quota errors', async () => {
    const longJson = JSON.stringify({ error: { message: `${'a'.repeat(2_200)} insufficient_quota` } })
    const longRead = await readProviderJson(new Response(longJson, { status: 400, headers: { 'content-type': 'application/json' } }), FAKE_MODEL)
    expect(longRead.ok).toBe(false)
    if (!longRead.ok) {
      const service = new BookCoverService({ callLlm: async () => longRead.failure })
      expect(await service.generateAiCover({ route: 'route-b' }, FAKE_MODEL, BRIEF)).toEqual({
        success: false, failure: { code: 'GENERATION_PROVIDER_NO_BALANCE' },
      })
    }

    const htmlRead = await readProviderJson(
      new Response('<div>Your account balance is insufficient</div>', { status: 400, headers: { 'content-type': 'text/html' } }),
      FAKE_MODEL,
    )
    expect(htmlRead.ok).toBe(false)
    if (!htmlRead.ok) {
      const service = new BookCoverService({ callLlm: async () => htmlRead.failure })
      expect(await service.generateAiCover({ route: 'route-b' }, FAKE_MODEL, BRIEF)).toEqual({
        success: false, failure: { code: 'BOOK_COVER_AI_FAILED' },
      })
    }

    const quotaRead = await readProviderJson(
      new Response('{"error":{"message":"max_tokens exceeds the per-request quota"}}', { status: 400, headers: { 'content-type': 'application/json' } }),
      FAKE_MODEL,
    )
    expect(quotaRead.ok).toBe(false)
    if (!quotaRead.ok) {
      const service = new BookCoverService({ callLlm: async () => quotaRead.failure })
      expect(await service.generateAiCover({ route: 'route-b' }, FAKE_MODEL, BRIEF)).toEqual({
        success: false, failure: { code: 'BOOK_COVER_AI_FAILED' },
      })
    }
  })

  it('sanitizes valid Route A SVG, strips nested comment markers convergently, and rejects unsafe Route A SVG', async () => {
    const okService = new BookCoverService({
      callLlm: async () => ({
        success: true,
        finishReason: 'stop',
        content: '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><!-- 远山 --><!<!-- nested -->--><rect width="300" height="400" fill="#182030"/><text x="150" y="72" text-anchor="middle" fill="#f7f6f2">塞北残阳</text></svg>\n```',
      }),
    })
    const ok = await okService.generateAiCover({ route: 'route-a', modelId: 'cover-model', visualHint: '残阳与雁门' }, FAKE_MODEL, BRIEF)
    expect(ok).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_AI_SVG_INVALID' },
    })

    const cleanCommentService = new BookCoverService({
      callLlm: async () => ({
        success: true,
        finishReason: 'stop',
        content: '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><!-- 远山 --><rect width="300" height="400" fill="#182030"/><text x="150" y="72" text-anchor="middle" fill="#f7f6f2">塞北残阳</text></svg>\n```',
      }),
    })
    const clean = await cleanCommentService.generateAiCover({ route: 'route-a', modelId: 'cover-model' }, FAKE_MODEL, BRIEF)
    expect(clean.success).toBe(true)
    if (clean.success && clean.route === 'route-a') {
      expect(clean.svgDataUrl.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
      expect(clean.draft.svg).not.toContain('<!--')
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
    })
  })

  it('fails closed in resetInStorageRoot when cover.json is a directory or symlink', () => {
    const dirCase = createProjectDir()
    const service = new BookCoverService()
    const dirCover = path.join(dirCase.storageRoot, 'cover')
    fs.mkdirSync(path.join(dirCover, 'cover.json'), { recursive: true })
    expect(() => service.resetInStorageRoot(dirCase.storageRoot)).toThrow('BOOK_COVER_UNSAFE_PATH')
    expect(fs.lstatSync(path.join(dirCover, 'cover.json')).isDirectory()).toBe(true)

    const linkCase = createProjectDir()
    const linkCover = path.join(linkCase.storageRoot, 'cover')
    fs.mkdirSync(linkCover, { recursive: true })
    const outsideTarget = path.join(linkCase.root, 'outside-target')
    fs.mkdirSync(outsideTarget)
    fs.symlinkSync(
      outsideTarget,
      path.join(linkCover, 'cover.json'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    expect(() => service.resetInStorageRoot(linkCase.storageRoot)).toThrow('BOOK_COVER_UNSAFE_PATH')
    expect(fs.lstatSync(path.join(linkCover, 'cover.json')).isSymbolicLink()).toBe(true)
  })

  it.each(['rejection', 'thinking'] as const)('ignores delayed cover %s after key rotation', async feedback => {
    const model: ModelProfile = { ...FAKE_MODEL, reasoningMapping: {
      adapter: 'openai-reasoning-effort', supportedEfforts: ['low'], providerValues: { low: 'low' },
    } }
    let stored = model
    const probe = vi.fn()
    const saveModels = vi.fn()
    const gate = createAutoReasoningProbeCoordinator({ loadModelsForUpdate: () => [stored], saveModels, emit: vi.fn(), probe })
    const observe = vi.spyOn(gate, feedback === 'thinking' ? 'invalidateNegativeCache' : 'quarantineDirective')
    const service = new BookCoverService({ callLlm: async () => {
      stored = { ...model, apiKey: 'rotated', reasoningAutoProbe: {
        version: 2, status: 'non-reasoning', probedFor: resolveAutoProbeFingerprint(model)!, probedAt: new Date().toISOString(),
      } }
      return feedback === 'thinking'
        ? { success: true, finishReason: 'stop', content: '{"tone":"navy"}', thinking: true }
        : { success: false, finishReason: 'error', content: '', httpFailure: {
            status: 400, body: JSON.stringify({ error: { param: 'reasoning_effort', code: 'unsupported_parameter' } }),
          } }
    } })
    await service.generateAiCover({ route: 'route-b' }, model, BRIEF, undefined, gate)
    expect(observe).toHaveBeenCalledOnce()
    expect(saveModels).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
    expect(await gate.ensureReady(stored, { signal: new AbortController().signal, waitMs: 60_000 })).toMatchObject({ kind: 'verified' })
  })

  it('strips only leading <think> blocks in Route B JSON without rewriting embedded JSON strings or syntax', async () => {
    const leadingThinkService = new BookCoverService({
      callLlm: async () => ({
        success: true,
        finishReason: 'stop',
        content: '<think>reasoning</think>\n{"tone":"navy"}',
      }),
    })
    const leadingResult = await leadingThinkService.generateAiCover({ route: 'route-b' }, FAKE_MODEL, BRIEF)
    expect(leadingResult.success).toBe(true)
    if (leadingResult.success && leadingResult.route === 'route-b') {
      expect(leadingResult.draft.tone).toBe('navy')
    }

    const midSyntaxService = new BookCoverService({
      callLlm: async () => ({
        success: true,
        finishReason: 'stop',
        content: '{"tone":<think>junk</think>"navy"}',
      }),
    })
    expect(await midSyntaxService.generateAiCover({ route: 'route-b' }, FAKE_MODEL, BRIEF)).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_AI_FAILED' },
    })

    const literalTaglineService = new BookCoverService({
      callLlm: async () => ({
        success: true,
        finishReason: 'stop',
        content: '{"tagline":"a<think>b</think>c"}',
      }),
    })
    const literalResult = await literalTaglineService.generateAiCover({ route: 'route-b' }, FAKE_MODEL, BRIEF)
    expect(literalResult.success).toBe(true)
    if (literalResult.success && literalResult.route === 'route-b') {
      expect(literalResult.draft.tagline).toBe('a<think>b</t')
      expect(literalResult.draft.tagline).not.toBe('ac')
    }
  })

  it('uses extraction reasoning stage and extended timeout budget for Route B so slow reasoning models do not abort at 45s', async () => {
    vi.useFakeTimers()
    try {
      const seenOptions: Array<{ maxTokens: number; reasoningStage?: string }> = []
      const slowService = new BookCoverService({
        callLlm: (_model, _messages, options) => new Promise((resolve, reject) => {
          seenOptions.push({ maxTokens: options.maxTokens, reasoningStage: options.reasoningStage })
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
          options.signal?.addEventListener('abort', onAbort, { once: true })
          setTimeout(() => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve({
              success: true,
              finishReason: 'stop',
              content: '{"tone":"navy","layout":"thread-bound","sealText":"海图卷","tagline":"潮声未歇"}',
            })
          }, 95_000)
        }),
      })

      const slowPromise = slowService.generateAiCover({ route: 'route-b' }, FAKE_MODEL, BRIEF)
      await vi.advanceTimersByTimeAsync(95_000)
      const slowResult = await slowPromise
      expect(slowResult.success).toBe(true)
      expect(seenOptions).toEqual([{ maxTokens: 4_096, reasoningStage: 'extraction' }])

      const stuckService = new BookCoverService({
        callLlm: (_model, _messages, options) => new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        }),
      })
      const stuckPromise = stuckService.generateAiCover({ route: 'route-b' }, FAKE_MODEL, BRIEF)
      await vi.advanceTimersByTimeAsync(180_000)
      expect(await stuckPromise).toEqual({
        success: false,
        failure: { code: 'CONNECTION_TIMED_OUT' },
      })
    } finally {
      vi.useRealTimers()
    }
  })
})
