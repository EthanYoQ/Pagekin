import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelProfile } from '../../../src/shared/ipc-channels'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  storedModels: [] as ModelProfile[],
  globalConfig: { defaultModelId: null as string | null, stageModelIds: {} as Record<string, string> },
}))

vi.mock('electron', () => ({
  app: { getLocale: () => 'zh-CN' },
  nativeImage: { createFromBuffer: vi.fn() },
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

beforeEach(() => {
  mocks.handlers.clear()
  mocks.storedModels = []
  mocks.globalConfig = { defaultModelId: null, stageModelIds: {} }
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
})
