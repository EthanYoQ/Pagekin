import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { prepareCanonicalStorageFixture } from '../helpers/canonical-project-fixture'

type IpcHandler = (...args: unknown[]) => Promise<unknown>

const mocks = vi.hoisted(() => ({
  currentProjectPath: '',
  handlers: new Map<string, IpcHandler>(),
  generateEmbeddingsMock: vi.fn(),
  configuredModels: [] as Array<Record<string, unknown>>,
}))

vi.mock('electron', () => ({
  app: { getLocale: vi.fn(() => 'zh-CN') },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: IpcHandler) => {
      mocks.handlers.set(channel, handler)
    }),
  },
}))

vi.mock('../../electron/database', async importOriginal => {
  const original = await importOriginal<typeof import('../../electron/database')>()
  return {
    ...original,
    getCurrentProjectPath: () => mocks.currentProjectPath,
    onProjectDatabaseBeforeClose: vi.fn(),
  }
})

vi.mock('../../electron/services/project-access', () => ({
  projectAccess: {
    assertCurrentProjectContext: (context: { projectPath?: string } | undefined, currentPath: string) => {
      if (!context?.projectPath) throw new Error('PROJECT_SESSION_REQUIRED')
      if (context.projectPath !== currentPath) throw new Error('PROJECT_SESSION_DATABASE_MISMATCH')
      return { rootPath: currentPath }
    },
  },
}))

vi.mock('../../electron/services/project-storage-preflight', () => ({
  assertKnowledgeBaseStoragePathSupported: vi.fn(),
  projectStoragePreflightFailure: vi.fn(() => undefined),
}))

vi.mock('../../electron/utils/config-utils', () => ({
  readJsonFile: (filePath: string, fallback: unknown) => {
    if (filePath === 'global.json') {
      return {
        defaultEmbeddingModelId: mocks.configuredModels[0]?.id ?? '',
      }
    }
    if (filePath === 'models.json') {
      return mocks.configuredModels
    }
    return fallback
  },
  GLOBAL_CONFIG_PATH: 'global.json',
  DEFAULT_GLOBAL_CONFIG: {},
  MODELS_CONFIG_PATH: 'models.json',
}))

vi.mock('../../electron/i18n', () => ({
  mainText: vi.fn((_locale: string, zh: string) => zh),
  mainErrorDisplayLocale: vi.fn((locale: string | undefined) => locale ?? 'zh-CN'),
}))

vi.mock('../../electron/embedding', () => ({
  chunkText: (text: string) => [text],
  generateEmbeddings: mocks.generateEmbeddingsMock,
}))

import * as realKnowledgeBase from '../../electron/knowledge-base'

vi.mock('../../electron/services/knowledge-base-loader', () => ({
  knowledgeBaseLoader: {
    run: <T>(operation: (kb: typeof realKnowledgeBase) => Promise<T> | T) => operation(realKnowledgeBase),
  },
}))

import { registerKBController } from '../../electron/controllers/kb-controller'
import {
  backfillVectors,
  importText,
  searchKnowledge,
  searchKnowledgeFTS,
} from '../../electron/knowledge-base'
import { stopKnowledgeRebuild } from '../../electron/services/knowledge-rebuild'
import { deactivateProjectData } from '../../electron/services/project-data-locator'
import { closeConnection, type SearchResult } from '../../electron/vector-store'
import { removeDirectoryWithWindowsRetry } from '../../electron/utils/remove-directory'
import { EmbeddingResponseValidationError } from '../../electron/services/embedding-response-error'
import { getVectorRebuildPresentation } from '../../src/components/pages/knowledge-rebuild-presentation'
import type { VectorRebuildStatus } from '../../src/services/knowledge-service'

const CACHE_ROOT = path.resolve('.runtime', '.cache')
const CONFIGURED_MODEL = {
  id: 'embed-contract-1',
  name: '契约向量模型',
  provider: 'openai' as const,
  protocol: 'openai' as const,
  baseUrl: 'https://embedding.contract.invalid/v1',
  apiKey: 'contract-embedding-key',
  modelName: 'contract-embed-v1',
  purposes: ['embedding'],
  embeddingOptions: { batchSize: 1 },
}
const UNCONFIGURED_MODEL = {
  ...CONFIGURED_MODEL,
  apiKey: '',
}

const VAULT_DOC_TEXT = '玄青阁禁地深处封存着先祖遗留的青铜密匣。'
const TAVERN_DOC_TEXT = '城南酒肆今夜供应桂花酿与炭火烤羊排。'
const NON_LEXICAL_SEMANTIC_QUERY = 'ancient bronze relic chamber'

const VAULT_VECTOR = [0.99, 0.01, 0, 0]
const TAVERN_VECTOR = [0.01, 0.99, 0, 0]
const QUERY_VECTOR = [0.98, 0.02, 0, 0]

const LANCE_TEST_TIMEOUT_MS = 30_000
const projects: string[] = []

beforeAll(() => {
  fs.mkdirSync(CACHE_ROOT, { recursive: true })
  registerKBController()
})

beforeEach(() => {
  mocks.generateEmbeddingsMock.mockReset()
  mocks.configuredModels = []
  mocks.currentProjectPath = ''
})

afterEach(async () => {
  mocks.generateEmbeddingsMock.mockReset()
  mocks.configuredModels = []
  mocks.currentProjectPath = ''
  for (const projectPath of projects.splice(0)) {
    try {
      await stopKnowledgeRebuild(projectPath)
    } finally {
      try {
        closeConnection(projectPath)
      } finally {
        deactivateProjectData(projectPath)
        await removeDirectoryWithWindowsRetry(projectPath)
      }
    }
  }
})

function createTempProject(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(CACHE_ROOT, prefix))
  projects.push(dir)
  prepareCanonicalStorageFixture(dir)
  mocks.currentProjectPath = dir
  return dir
}

async function queryRealVectorRebuildStatus(projectPath: string): Promise<VectorRebuildStatus> {
  const handler = mocks.handlers.get('kb:get-vector-rebuild-status')
  if (!handler) throw new Error('kb:get-vector-rebuild-status handler was not registered')
  mocks.currentProjectPath = projectPath
  return await handler({}, projectPath, {
    projectId: 'contract-kb-project',
    leaseId: 'contract-kb-lease',
    projectPath,
  }) as VectorRebuildStatus
}

function vectorForText(text: string): number[] {
  if (text === NON_LEXICAL_SEMANTIC_QUERY) return QUERY_VECTOR
  if (text.includes('青铜密匣')) return VAULT_VECTOR
  return TAVERN_VECTOR
}

function assertSemanticSearchHitsNonLexicalDoc(
  results: readonly SearchResult[],
  expectedFileName: string,
): void {
  expect(results.length).toBeGreaterThan(0)
  expect(results[0]?.fileName).toBe(expectedFileName)
  expect(results[0]?.score ?? 0).toBeGreaterThan(0.5)
}

describe('product contract: knowledge-semantic-search (#1535)', () => {
  it('[knowledge.semantic-query-hits-non-lexical] returns semantically matching record when query has zero lexical overlap', async () => {
    const projectPath = createTempProject('contract-kb-semantic-')
    mocks.generateEmbeddingsMock.mockImplementation(async (texts: string[]) => texts.map(vectorForText))

    await expect(importText(
      VAULT_DOC_TEXT,
      'ancient-vault.md',
      projectPath,
      'openai',
      CONFIGURED_MODEL,
      'author-material',
    )).resolves.toMatchObject({ success: true, chunkCount: 1 })
    await expect(importText(
      TAVERN_DOC_TEXT,
      'tavern-menu.md',
      projectPath,
      'openai',
      CONFIGURED_MODEL,
      'author-material',
    )).resolves.toMatchObject({ success: true, chunkCount: 1 })

    const lexicalOnly = await searchKnowledgeFTS(NON_LEXICAL_SEMANTIC_QUERY, projectPath, 5)
    expect(lexicalOnly).toEqual([])

    const semanticResults = await searchKnowledge(
      NON_LEXICAL_SEMANTIC_QUERY,
      projectPath,
      'openai',
      CONFIGURED_MODEL,
      5,
    )
    assertSemanticSearchHitsNonLexicalDoc(semanticResults, 'ancient-vault.md')

    expect(() => assertSemanticSearchHitsNonLexicalDoc(lexicalOnly, 'ancient-vault.md')).toThrow()
  }, LANCE_TEST_TIMEOUT_MS)

  it('[knowledge.truthful-index-states] drives real kb:get-vector-rebuild-status across unconfigured, empty, unindexed, failed-resumable, and ready states', async () => {
    const projectPath = createTempProject('contract-kb-states-')

    mocks.configuredModels = []
    const unconfiguredStatus = await queryRealVectorRebuildStatus(projectPath)
    expect(unconfiguredStatus).toMatchObject({
      embeddingConfigured: false,
      canRebuild: false,
      totalChunks: 0,
      vectorlessCount: 0,
      activeVectorDimension: 0,
    })
    expect(getVectorRebuildPresentation(unconfiguredStatus)).toBeNull()

    mocks.configuredModels = [CONFIGURED_MODEL]
    const emptyConfiguredStatus = await queryRealVectorRebuildStatus(projectPath)
    expect(emptyConfiguredStatus).toMatchObject({
      embeddingConfigured: true,
      canRebuild: false,
      totalChunks: 0,
      vectorlessCount: 0,
      activeVectorDimension: 0,
    })
    expect(getVectorRebuildPresentation(emptyConfiguredStatus)).toBeNull()

    await expect(importText(
      VAULT_DOC_TEXT,
      'ancient-vault.md',
      projectPath,
      'openai',
      UNCONFIGURED_MODEL,
      'author-material',
    )).resolves.toMatchObject({ success: true, chunkCount: 1 })
    await expect(importText(
      TAVERN_DOC_TEXT,
      'tavern-menu.md',
      projectPath,
      'openai',
      UNCONFIGURED_MODEL,
      'author-material',
    )).resolves.toMatchObject({ success: true, chunkCount: 1 })

    const unindexedStatus = await queryRealVectorRebuildStatus(projectPath)
    expect(unindexedStatus).toMatchObject({
      embeddingConfigured: true,
      canRebuild: true,
      totalChunks: 2,
      vectorlessCount: 2,
      activeVectorDimension: 0,
    })
    expect(unindexedStatus.resumable).toBeFalsy()
    expect(getVectorRebuildPresentation(unindexedStatus)?.kind).toBe('missing-vectors')

    let failAttempt = 0
    mocks.generateEmbeddingsMock.mockImplementation(async (texts: string[]) => {
      failAttempt += 1
      if (failAttempt === 2) {
        throw new EmbeddingResponseValidationError('OpenAI', 'simulated partial failure')
      }
      return texts.map(vectorForText)
    })
    const partialRebuild = await backfillVectors(projectPath, 'openai', CONFIGURED_MODEL)
    expect(partialRebuild.success).toBe(false)
    expect(partialRebuild.processed).toBe(1)
    expect(partialRebuild.failed).toBe(1)

    const partialStatus = await queryRealVectorRebuildStatus(projectPath)
    expect(partialStatus).toMatchObject({
      embeddingConfigured: true,
      canRebuild: true,
      totalChunks: 2,
      vectorlessCount: 1,
      resumable: true,
    })
    expect(getVectorRebuildPresentation(partialStatus)?.kind).toBe('resumable')

    mocks.generateEmbeddingsMock.mockImplementation(async (texts: string[]) => texts.map(vectorForText))
    const completedRebuild = await backfillVectors(projectPath, 'openai', CONFIGURED_MODEL)
    expect(completedRebuild.success).toBe(true)
    expect(completedRebuild.failed).toBe(0)

    const readyStatus = await queryRealVectorRebuildStatus(projectPath)
    expect(readyStatus).toMatchObject({
      embeddingConfigured: true,
      canRebuild: true,
      totalChunks: 2,
      vectorlessCount: 0,
      activeVectorDimension: 4,
    })
    expect(readyStatus.resumable).toBeFalsy()
    expect(getVectorRebuildPresentation(readyStatus)?.kind).toBe('check-current-model')

    const semanticAfterRebuild = await searchKnowledge(
      NON_LEXICAL_SEMANTIC_QUERY,
      projectPath,
      'openai',
      CONFIGURED_MODEL,
      5,
    )
    assertSemanticSearchHitsNonLexicalDoc(semanticAfterRebuild, 'ancient-vault.md')
  }, LANCE_TEST_TIMEOUT_MS)

  it('[knowledge.no-keyword-only-degradation] catches configured-model degradation to keyword-only retrieval (431df9e47 negative control)', async () => {
    const projectPath = createTempProject('contract-kb-no-degrade-')
    mocks.generateEmbeddingsMock.mockImplementation(async (texts: string[]) => texts.map(vectorForText))

    await expect(importText(
      VAULT_DOC_TEXT,
      'ancient-vault.md',
      projectPath,
      'openai',
      CONFIGURED_MODEL,
      'author-material',
    )).resolves.toMatchObject({ success: true })

    const semanticHit = await searchKnowledge(
      NON_LEXICAL_SEMANTIC_QUERY,
      projectPath,
      'openai',
      CONFIGURED_MODEL,
      5,
    )
    assertSemanticSearchHitsNonLexicalDoc(semanticHit, 'ancient-vault.md')

    mocks.generateEmbeddingsMock.mockImplementationOnce(async () => [])
    const configuredVectorDroppedResult = await searchKnowledge(
      NON_LEXICAL_SEMANTIC_QUERY,
      projectPath,
      'openai',
      CONFIGURED_MODEL,
      5,
    )
    expect(configuredVectorDroppedResult).toEqual([])
    expect(() => assertSemanticSearchHitsNonLexicalDoc(
      configuredVectorDroppedResult,
      'ancient-vault.md',
    )).toThrow()

    const lexicalOnlyDegraded = await searchKnowledgeFTS(NON_LEXICAL_SEMANTIC_QUERY, projectPath, 5)
    expect(lexicalOnlyDegraded).toEqual([])
    expect(() => assertSemanticSearchHitsNonLexicalDoc(
      lexicalOnlyDegraded,
      'ancient-vault.md',
    )).toThrow()
  }, LANCE_TEST_TIMEOUT_MS)

  it('[knowledge.no-false-ready-status] never reports complete vector status from real backend when unconfigured, empty, partially unindexed, or resumable', async () => {
    const projectPath = createTempProject('contract-kb-no-false-ready-')

    mocks.configuredModels = []
    const unconfigured = await queryRealVectorRebuildStatus(projectPath)
    expect(unconfigured.embeddingConfigured).toBe(false)
    expect(getVectorRebuildPresentation(unconfigured)).toBeNull()

    mocks.configuredModels = [CONFIGURED_MODEL]
    const emptyBook = await queryRealVectorRebuildStatus(projectPath)
    expect(emptyBook.canRebuild).toBe(false)
    expect(emptyBook.totalChunks).toBe(0)
    expect(getVectorRebuildPresentation(emptyBook)).toBeNull()

    mocks.generateEmbeddingsMock.mockImplementation(async (texts: string[]) => texts.map(vectorForText))
    await expect(importText(
      VAULT_DOC_TEXT,
      'ancient-vault.md',
      projectPath,
      'openai',
      CONFIGURED_MODEL,
      'author-material',
    )).resolves.toMatchObject({ success: true })

    mocks.generateEmbeddingsMock.mockRejectedValueOnce(new EmbeddingResponseValidationError('OpenAI', 'transient failure on second doc'))
    await expect(importText(
      TAVERN_DOC_TEXT,
      'tavern-menu.md',
      projectPath,
      'openai',
      CONFIGURED_MODEL,
      'author-material',
    )).resolves.toMatchObject({ success: true })

    const partiallyIndexed = await queryRealVectorRebuildStatus(projectPath)
    expect(partiallyIndexed.embeddingConfigured).toBe(true)
    expect(partiallyIndexed.totalChunks).toBe(2)
    expect(partiallyIndexed.vectorlessCount).toBe(1)
    expect(getVectorRebuildPresentation(partiallyIndexed)?.kind).toBe('missing-vectors')
    expect(getVectorRebuildPresentation(partiallyIndexed)?.kind).not.toBe('check-current-model')
  }, LANCE_TEST_TIMEOUT_MS)
})
