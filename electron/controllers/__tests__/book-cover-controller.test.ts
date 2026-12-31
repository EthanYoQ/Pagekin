import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelProfile } from '../../../src/shared/ipc-channels'
import { DEFAULT_BOOK_COVER } from '../../../src/shared/book-cover'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  storedModels: [] as ModelProfile[],
  globalConfig: { defaultModelId: null as string | null, stageModelIds: {} as Record<string, string> },
  openDialogResult: { canceled: true, filePaths: [] as string[] },
}))

vi.mock('electron', () => ({
  app: { getLocale: () => 'zh-CN' },
  nativeImage: { createFromBuffer: vi.fn() },
}))
vi.mock('../../utils/remembered-dialog', () => ({
  showOpenDialogInLastDirectory: vi.fn(async () => mocks.openDialogResult),
}))
vi.mock('../../ipc/handle', () => ({
  handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
    mocks.handlers.set(channel, handler)
  },
}))
vi.mock('../../utils/config-utils', () => ({
  DEFAULT_GLOBAL_CONFIG: { defaultModelId: null, stageModelIds: {} },
  GLOBAL_CONFIG_PATH: 'global.json',
  MODELS_CONFIG_PATH: 'models.json',
  readJsonFile: (target: string) => (target === 'models.json' ? mocks.storedModels : mocks.globalConfig),
}))

import { registerBookCoverController } from '../book-cover-controller'
import { BookCoverService } from '../../services/book-cover-service'

const VALID_EVENT = {
  sender: {
    id: 1,
    isDestroyed: () => false,
    once: vi.fn(),
    removeListener: vi.fn(),
  },
}
const SESSION = { projectId: 'p1', leaseId: 'l1', projectPath: 'C:\\novels\\demo' }
const BRIEF = {
  title: '塞北残阳',
  genre: '武侠',
  subGenre: '',
  targetAudience: '成年读者',
  coreOutline: '孤骑守雁门。',
  worldSetting: '',
  protagonistProfile: '',
  premise: '',
  writingStyle: '',
  writingLanguage: 'zh-CN' as const,
}

const tempRoots: string[] = []

beforeEach(() => {
  mocks.handlers.clear()
  mocks.storedModels = []
  mocks.globalConfig = { defaultModelId: null, stageModelIds: {} }
})

afterEach(() => {
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('book-cover-controller', () => {
  it('returns failure instead of default cover when preview capability is empty or revoked', async () => {
    registerBookCoverController({
      resolveCurrentStorageRoot: () => 'C:\\novels\\demo\\.ai-novel',
      resolvePreviewProjectRoot: () => null,
      readStoryBrief: () => BRIEF,
    })

    const readPreview = mocks.handlers.get('book-cover:read-preview')!
    expect(await readPreview(VALID_EVENT, '')).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_PROJECT_NOT_OPEN' },
    })
    expect(await readPreview(VALID_EVENT, 'revoked-cap')).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_PROJECT_NOT_OPEN' },
    })
  })

  it('falls back to the first enabled generation model consistently when no default/stage model is set', async () => {
    const fallbackModel: ModelProfile = {
      id: 'first-gen',
      name: 'First Gen',
      provider: 'openai',
      protocol: 'openai',
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'test-key',
      modelName: 'gpt-4.1',
      maxTokens: 4096,
      temperature: 0.7,
      purposes: ['generation'],
    }
    mocks.storedModels = [
      {
        ...fallbackModel,
        id: 'embed-only',
        purposes: ['embedding'],
      },
      fallbackModel,
    ]

    const callLlm = vi.fn(async () => ({
      success: true as const,
      finishReason: 'stop' as const,
      content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><rect width="300" height="400" fill="#111"/></svg>',
    }))
    const service = new BookCoverService({ callLlm })
    registerBookCoverController({
      service,
      resolveCurrentStorageRoot: () => 'C:\\novels\\demo\\.ai-novel',
      resolvePreviewProjectRoot: () => null,
      readStoryBrief: () => BRIEF,
    })

    const generate = mocks.handlers.get('book-cover:generate-ai')!
    const result = await generate(VALID_EVENT, { route: 'route-a' }, SESSION) as { success: boolean; modelId?: string }
    expect(result.success).toBe(true)
    expect(result.modelId).toBe('first-gen')
    expect(callLlm).toHaveBeenCalledTimes(1)
  })

  it('propagates BOOK_COVER_READ_FAILED for corrupted covers while returning default when absent', async () => {
    const projectRoot = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'book-cover-ctrl-'))
    tempRoots.push(projectRoot)
    const storageRoot = path.join(projectRoot, '.ai-novel')
    fs.mkdirSync(storageRoot, { recursive: true })

    registerBookCoverController({
      resolveCurrentStorageRoot: () => storageRoot,
      resolvePreviewProjectRoot: () => projectRoot,
      readStoryBrief: () => BRIEF,
    })

    const readCurrent = mocks.handlers.get('book-cover:read-current')!
    const readPreview = mocks.handlers.get('book-cover:read-preview')!

    expect(await readCurrent(VALID_EVENT, SESSION)).toEqual({
      success: true,
      cover: { config: DEFAULT_BOOK_COVER },
    })
    expect(await readPreview(VALID_EVENT, 'cap-1')).toEqual({
      success: true,
      cover: { config: DEFAULT_BOOK_COVER },
    })

    const coverDir = path.join(storageRoot, 'cover')
    fs.mkdirSync(coverDir, { recursive: true })
    fs.writeFileSync(path.join(coverDir, 'cover.json'), '{broken', 'utf8')

    expect(await readCurrent(VALID_EVENT, SESSION)).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_READ_FAILED' },
    })
    expect(await readPreview(VALID_EVENT, 'cap-1')).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_READ_FAILED' },
    })
  })

  it('returns failure from book-cover:reset when cover.json cannot be removed safely', async () => {
    const projectRoot = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'book-cover-ctrl-reset-'))
    tempRoots.push(projectRoot)
    const storageRoot = path.join(projectRoot, '.ai-novel')
    fs.mkdirSync(path.join(storageRoot, 'cover', 'cover.json'), { recursive: true })

    registerBookCoverController({
      resolveCurrentStorageRoot: () => storageRoot,
      resolvePreviewProjectRoot: () => projectRoot,
      readStoryBrief: () => BRIEF,
    })

    const reset = mocks.handlers.get('book-cover:reset')!
    expect(await reset(VALID_EVENT, SESSION)).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_SAVE_FAILED' },
    })
  })

  it('maps unsafe path and fs errors during book-cover:pick-image to BOOK_COVER_IMAGE_READ_FAILED instead of SAVE_FAILED', async () => {
    mocks.openDialogResult = { canceled: false, filePaths: ['C:\\novels\\demo\\picked.png'] }
    const service = new BookCoverService()
    const previewSpy = vi.spyOn(service, 'previewImageFile')
      .mockRejectedValueOnce(new Error('BOOK_COVER_UNSAFE_PATH'))
      .mockRejectedValueOnce(Object.assign(new Error('ENOENT: missing'), { code: 'ENOENT' }))

    registerBookCoverController({
      service,
      resolveCurrentStorageRoot: () => 'C:\\novels\\demo\\.ai-novel',
      resolvePreviewProjectRoot: () => null,
      readStoryBrief: () => BRIEF,
    })

    const pickImage = mocks.handlers.get('book-cover:pick-image')!
    expect(await pickImage(VALID_EVENT, SESSION)).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_IMAGE_READ_FAILED' },
    })
    expect(await pickImage(VALID_EVENT, SESSION)).toEqual({
      success: false,
      failure: { code: 'BOOK_COVER_IMAGE_READ_FAILED' },
    })
    expect(previewSpy).toHaveBeenCalledTimes(2)
  })
})

it('waits for low before starting the cover timeout and rechecks the project', async () => {
  const model: ModelProfile = { id: 'cover', name: 'Cover', provider: 'custom', protocol: 'openai',
    baseUrl: 'https://cover.example/v1', apiKey: 'placeholder', modelName: 'cover', maxTokens: 4096, temperature: 0.7, purposes: ['generation'] }
  const callLlm = vi.fn<import('../../services/book-cover-service').BookCoverLlmCaller>(async () => ({
    success: false, content: '', error: 'LLM_RESPONSE_EMPTY', finishReason: 'error',
  }))
  const service = new BookCoverService({ callLlm })
  let root: string | null = 'project'
  let release!: (result: import('../../llm/auto-reasoning-probe').ReadinessResult) => void
  const ensureReady = vi.fn<import('../../llm/auto-reasoning-probe').ReasoningReadiness['ensureReady']>(() => new Promise(resolve => { release = resolve }))
  registerBookCoverController({ service, resolveCurrentStorageRoot: () => root, resolvePreviewProjectRoot: () => null,
    loadModel: () => model, readStoryBrief: () => BRIEF, reasoningReadiness: { ensureReady, quarantineDirective: vi.fn(), invalidateNegativeCache: vi.fn() } })
  const generate = () => mocks.handlers.get('book-cover:generate-ai')!(VALID_EVENT, { route: 'route-b', modelId: 'cover' }, SESSION)
  const pending = generate()
  expect(ensureReady.mock.calls[0][1].waitMs).toBe(60_000)
  expect(callLlm).not.toHaveBeenCalled()
  const mapping = { adapter: 'openai-reasoning-effort', supportedEfforts: ['low'], providerValues: { low: 'low' } } as const
  release({ kind: 'verified', mapping })
  await pending
  const [execution, , options] = callLlm.mock.calls[0]
  expect(options.maxTokens).toBe(4096)
  const { resolveGenerationParameters } = await import('../../llm/generation-parameter-policy')
  expect(resolveGenerationParameters(execution, options).reasoning).toEqual({ adapter: 'openai-reasoning-effort', reasoningEffort: 'low' })
  expect(model.reasoningMapping).toBeUndefined()
  const stale = generate()
  root = null
  release({ kind: 'verified', mapping })
  expect(await stale).toMatchObject({ failure: { code: 'BOOK_COVER_PROJECT_NOT_OPEN' } })
  expect(callLlm).toHaveBeenCalledTimes(1)
})

it.each(['GENERATION_PROVIDER_AUTH_FAILED', 'GENERATION_PROVIDER_NO_BALANCE'] as const)(
  'fails fast with %s when reasoning readiness hits terminal auth or balance failure',
  async failureCode => {
    const model: ModelProfile = { id: 'cover', name: 'Cover', provider: 'custom', protocol: 'openai',
      baseUrl: 'https://cover.example/v1', apiKey: 'placeholder', modelName: 'cover', maxTokens: 4096, temperature: 0.7, purposes: ['generation'] }
    const callLlm = vi.fn<import('../../services/book-cover-service').BookCoverLlmCaller>()
    const service = new BookCoverService({ callLlm })
    const ensureReady = vi.fn<import('../../llm/auto-reasoning-probe').ReasoningReadiness['ensureReady']>(
      async () => ({ kind: 'failed', failureCode }),
    )
    registerBookCoverController({ service, resolveCurrentStorageRoot: () => 'project', resolvePreviewProjectRoot: () => null,
      loadModel: () => model, readStoryBrief: () => BRIEF, reasoningReadiness: { ensureReady, quarantineDirective: vi.fn(), invalidateNegativeCache: vi.fn() } })
    const result = await mocks.handlers.get('book-cover:generate-ai')!(VALID_EVENT, { route: 'route-b', modelId: 'cover' }, SESSION)
    expect(result).toEqual({ success: false, failure: { code: failureCode } })
    expect(callLlm).not.toHaveBeenCalled()
  },
)
