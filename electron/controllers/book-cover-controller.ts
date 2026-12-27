import { app } from 'electron'
import { handle } from '../ipc/handle'
import { showOpenDialogInLastDirectory } from '../utils/remembered-dialog'
import {
  DEFAULT_GLOBAL_CONFIG,
  GLOBAL_CONFIG_PATH,
  MODELS_CONFIG_PATH,
  readJsonFile,
} from '../utils/config-utils'
import { normalizeModelProfiles, type StoredModelProfile } from '../utils/model-profiles'
import type { FailureCode } from '../../src/shared/failure'
import type { GlobalConfig, ModelProfile, ProjectSessionContext } from '../../src/shared/ipc-channels'
import { isProjectSessionContext } from '../../src/shared/project-session-context'
import {
  isGenerationModel,
  parseStageModelIds,
  routeStageModel,
} from '../../src/shared/model-stage-routing'
import { resolveWritingLanguage } from '../../src/shared/writing-language'
import {
  DEFAULT_BOOK_COVER,
  type BookCoverGenerateRequest,
  type BookCoverGenerateResponse,
  type BookCoverPickImageResponse,
  type BookCoverReadResponse,
  type BookCoverSaveInput,
  type BookCoverSaveResponse,
} from '../../src/shared/book-cover'
import { mainText } from '../i18n'
import { ProjectCoreRepository } from '../repositories/project-core-repository'
import { BookCoverService, type BookCoverStoryBrief } from '../services/book-cover-service'

interface CoverEvent {
  sender?: {
    id?: number
    isDestroyed?: () => boolean
    once?: (event: 'destroyed', listener: () => void) => void
    removeListener?: (event: 'destroyed', listener: () => void) => void
  }
}

export interface BookCoverControllerDependencies {
  service?: BookCoverService
  resolveCurrentStorageRoot(event: CoverEvent, context: ProjectSessionContext): string | null
  resolvePreviewProjectRoot(capabilityId: string): string | null
  loadModel?(modelId: string): ModelProfile | null
  readStoryBrief?(): BookCoverStoryBrief | null
}

function text(zh: string, en: string, ja: string): string {
  return mainText(app.getLocale(), zh, en, ja)
}

function validSender(event: CoverEvent): boolean {
  return Boolean(
    event.sender
    && Number.isSafeInteger(event.sender.id)
    && (event.sender.id ?? 0) > 0
    && typeof event.sender.isDestroyed === 'function'
    && !event.sender.isDestroyed(),
  )
}

const KNOWN_COVER_ERRORS = new Set<FailureCode>([
  'BOOK_COVER_IMAGE_READ_FAILED',
  'BOOK_COVER_IMAGE_FORMAT_INVALID',
  'BOOK_COVER_IMAGE_TOO_LARGE',
  'BOOK_COVER_SAVE_FAILED',
])

function coverErrorCode(error: unknown): FailureCode {
  if (error instanceof Error && KNOWN_COVER_ERRORS.has(error.message as FailureCode)) {
    return error.message as FailureCode
  }
  return 'BOOK_COVER_SAVE_FAILED'
}

function defaultReadStoryBrief(): BookCoverStoryBrief | null {
  const core = ProjectCoreRepository.get()
  if (!core) return null
  return {
    title: core.projectName,
    genre: core.genre,
    subGenre: core.subGenre,
    targetAudience: core.targetAudience,
    coreOutline: core.coreOutline,
    worldSetting: core.worldSetting,
    protagonistProfile: core.protagonistProfile,
    premise: core.premise,
    writingStyle: core.writingStyle,
    writingLanguage: resolveWritingLanguage(core.writingLanguage),
    creativeStrategy: core.creativeStrategy,
  }
}

function resolveCoverGenerationModel(
  requestedModelId: string | undefined,
  loadModel?: (modelId: string) => ModelProfile | null,
): { ok: true; model: ModelProfile } | { ok: false; code: 'BOOK_COVER_MODEL_MISSING' | 'BOOK_COVER_MODEL_UNAVAILABLE'; reason: 'MODEL_MISSING' | 'MODEL_UNAVAILABLE' } {
  const explicitId = typeof requestedModelId === 'string' && requestedModelId.trim() ? requestedModelId.trim() : null
  if (explicitId) {
    const model = loadModel
      ? loadModel(explicitId)
      : normalizeModelProfiles(readJsonFile<StoredModelProfile[]>(MODELS_CONFIG_PATH, [])).find(item => item.id === explicitId) ?? null
    if (!model || !isGenerationModel(model)) {
      return { ok: false, code: 'BOOK_COVER_MODEL_UNAVAILABLE', reason: 'MODEL_UNAVAILABLE' }
    }
    return { ok: true, model }
  }

  const models = normalizeModelProfiles(readJsonFile<StoredModelProfile[]>(MODELS_CONFIG_PATH, []))
  const config = readJsonFile<GlobalConfig>(GLOBAL_CONFIG_PATH, DEFAULT_GLOBAL_CONFIG)
  const route = routeStageModel('planning', {
    models,
    defaultModelId: config.defaultModelId ?? null,
    stageModelIds: parseStageModelIds(config.stageModelIds),
  })
  if (!route.modelId) {
    return { ok: false, code: 'BOOK_COVER_MODEL_MISSING', reason: 'MODEL_MISSING' }
  }
  const resolved = loadModel ? loadModel(route.modelId) : models.find(item => item.id === route.modelId) ?? null
  if (!resolved || !isGenerationModel(resolved)) {
    return { ok: false, code: 'BOOK_COVER_MODEL_UNAVAILABLE', reason: 'MODEL_UNAVAILABLE' }
  }
  return { ok: true, model: resolved }
}

export function registerBookCoverController(deps: BookCoverControllerDependencies): void {
  const service = deps.service ?? new BookCoverService()
  const readStoryBrief = deps.readStoryBrief ?? defaultReadStoryBrief
  let mutationTail: Promise<void> = Promise.resolve()

  const serialize = <T>(operation: () => Promise<T> | T): Promise<T> => {
    const scheduled = mutationTail.then(operation, operation)
    mutationTail = scheduled.then(() => undefined, () => undefined)
    return scheduled
  }

  const resolveStorage = (event: CoverEvent, context: ProjectSessionContext | undefined): string | null => {
    if (!validSender(event) || !isProjectSessionContext(context)) return null
    return deps.resolveCurrentStorageRoot(event, context)
  }

  handle('book-cover:read-current', async (event: CoverEvent, context?: ProjectSessionContext): Promise<BookCoverReadResponse> => {
    if (!validSender(event)) return { success: false, failure: { code: 'BOOK_COVER_SENDER_INVALID' } }
    const storageRoot = resolveStorage(event, context)
    if (!storageRoot) return { success: false, failure: { code: 'BOOK_COVER_PROJECT_NOT_OPEN' } }
    return { success: true, cover: service.readFromStorageRoot(storageRoot) }
  })

  handle('book-cover:read-preview', async (event: CoverEvent, capabilityId: string): Promise<BookCoverReadResponse> => {
    if (!validSender(event)) return { success: false, failure: { code: 'BOOK_COVER_SENDER_INVALID' } }
    if (typeof capabilityId !== 'string' || !capabilityId.trim()) {
      return { success: true, cover: { config: DEFAULT_BOOK_COVER } }
    }
    const projectRoot = deps.resolvePreviewProjectRoot(capabilityId)
    if (!projectRoot) {
      return { success: true, cover: { config: DEFAULT_BOOK_COVER } }
    }
    return { success: true, cover: service.readFromProjectRoot(projectRoot) }
  })

  handle('book-cover:pick-image', (event: CoverEvent, context?: ProjectSessionContext): Promise<BookCoverPickImageResponse> => serialize(async () => {
    if (!validSender(event)) return { success: false, failure: { code: 'BOOK_COVER_SENDER_INVALID' } }
    const storageRoot = resolveStorage(event, context)
    if (!storageRoot) return { success: false, failure: { code: 'BOOK_COVER_PROJECT_NOT_OPEN' } }
    let selection: Awaited<ReturnType<typeof showOpenDialogInLastDirectory>>
    try {
      selection = await showOpenDialogInLastDirectory('book-cover', {
        title: text('选择作品封面图片', 'Choose a book cover image', '作品の表紙画像を選択'),
        properties: ['openFile'],
        filters: [{ name: 'PNG / JPG / WebP', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
      })
    } catch {
      return { success: false, failure: { code: 'BOOK_COVER_IMAGE_READ_FAILED' } }
    }
    if (selection.canceled || selection.filePaths.length === 0) return { success: true, cancelled: true }
    if (selection.filePaths.length !== 1) {
      return { success: false, failure: { code: 'BOOK_COVER_IMAGE_READ_FAILED' } }
    }
    try {
      const image = await service.previewImageFile(selection.filePaths[0]!)
      return { success: true, cancelled: false, image }
    } catch (error) {
      return { success: false, failure: { code: coverErrorCode(error) } }
    }
  }))

  handle('book-cover:save', (event: CoverEvent, input: BookCoverSaveInput, context?: ProjectSessionContext): Promise<BookCoverSaveResponse> => serialize(async () => {
    if (!validSender(event)) return { success: false, failure: { code: 'BOOK_COVER_SENDER_INVALID' } }
    const storageRoot = resolveStorage(event, context)
    if (!storageRoot) return { success: false, failure: { code: 'BOOK_COVER_PROJECT_NOT_OPEN' } }
    try {
      const cover = service.saveToStorageRoot(storageRoot, input)
      return { success: true, cover }
    } catch (error) {
      return { success: false, failure: { code: coverErrorCode(error) } }
    }
  }))

  handle('book-cover:reset', (event: CoverEvent, context?: ProjectSessionContext): Promise<BookCoverSaveResponse> => serialize(async () => {
    if (!validSender(event)) return { success: false, failure: { code: 'BOOK_COVER_SENDER_INVALID' } }
    const storageRoot = resolveStorage(event, context)
    if (!storageRoot) return { success: false, failure: { code: 'BOOK_COVER_PROJECT_NOT_OPEN' } }
    try {
      const cover = service.resetInStorageRoot(storageRoot)
      return { success: true, cover }
    } catch (error) {
      return { success: false, failure: { code: coverErrorCode(error) } }
    }
  }))

  handle('book-cover:generate-ai', async (
    event: CoverEvent,
    request: BookCoverGenerateRequest,
    context?: ProjectSessionContext,
  ): Promise<BookCoverGenerateResponse> => {
    if (!validSender(event)) {
      return { success: false, failure: { code: 'BOOK_COVER_SENDER_INVALID' }, reasonCode: 'PROVIDER_FAILED' }
    }
    const storageRoot = resolveStorage(event, context)
    if (!storageRoot) {
      return { success: false, failure: { code: 'BOOK_COVER_PROJECT_NOT_OPEN' }, reasonCode: 'PROVIDER_FAILED' }
    }
    if (!request || (request.route !== 'route-b' && request.route !== 'route-a')) {
      return { success: false, failure: { code: 'BOOK_COVER_AI_FAILED' }, reasonCode: 'PROVIDER_FAILED' }
    }
    const modelResolution = resolveCoverGenerationModel(request.modelId, deps.loadModel)
    if (!modelResolution.ok) {
      return { success: false, failure: { code: modelResolution.code }, reasonCode: modelResolution.reason }
    }
    const brief = readStoryBrief()
    if (!brief) {
      return { success: false, failure: { code: 'BOOK_COVER_PROJECT_NOT_OPEN' }, reasonCode: 'PROVIDER_FAILED' }
    }

    const abortController = new AbortController()
    const onDestroyed = () => abortController.abort()
    event.sender?.once?.('destroyed', onDestroyed)
    try {
      return await service.generateAiCover(request, modelResolution.model, brief, abortController.signal)
    } finally {
      event.sender?.removeListener?.('destroyed', onDestroyed)
    }
  })
}
