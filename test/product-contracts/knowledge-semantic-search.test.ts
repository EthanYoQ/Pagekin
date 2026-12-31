import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { prepareCanonicalStorageFixture } from '../helpers/canonical-project-fixture'

const { generateEmbeddingsMock } = vi.hoisted(() => ({
  generateEmbeddingsMock: vi.fn(),
}))

vi.mock('../../electron/embedding', () => ({
  chunkText: (text: string) => [text],
  generateEmbeddings: generateEmbeddingsMock,
}))

import {
  backfillVectors,
  getKnowledgeStats,
  getVectorlessCount,
  importText,
  searchKnowledge,
  searchKnowledgeFTS,
} from '../../electron/knowledge-base'
import { closeConnection, type SearchResult } from '../../electron/vector-store'
import { removeDirectoryWithWindowsRetry } from '../../electron/utils/remove-directory'
import { EmbeddingResponseValidationError } from '../../electron/services/embedding-response-error'
import { getVectorRebuildPresentation } from '../../src/components/pages/knowledge-rebuild-presentation'
import type { VectorRebuildStatus } from '../../src/services/knowledge-service'

const CACHE_ROOT = path.resolve('.runtime', '.cache')
const CONFIGURED_MODEL = {
  provider: 'openai' as const,
  baseUrl: 'https://embedding.contract.invalid/v1',
  apiKey: 'contract-embedding-key',
  modelName: 'contract-embed-v1',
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

const projects: string[] = []

beforeAll(() => {
  fs.mkdirSync(CACHE_ROOT, { recursive: true })
})

afterEach(async () => {
  generateEmbeddingsMock.mockReset()
  for (const projectPath of projects.splice(0)) {
    closeConnection(projectPath)
    await removeDirectoryWithWindowsRetry(projectPath)
  }
})

function createTempProject(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(CACHE_ROOT, prefix))
  projects.push(dir)
  prepareCanonicalStorageFixture(dir)
  return dir
}

function vectorForText(text: string): number[] {
  if (text === NON_LEXICAL_SEMANTIC_QUERY) return QUERY_VECTOR
  if (text.includes('青铜密匣')) return VAULT_VECTOR
  return TAVERN_VECTOR
}

function deriveMeaningSearchReady(status: VectorRebuildStatus | null): boolean {
  return status?.embeddingConfigured === true
    && status.activeVectorDimension > 0
    && !status.resumable
    && status.totalChunks > 0
    && status.vectorlessCount < status.totalChunks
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
    generateEmbeddingsMock.mockImplementation(async (texts: string[]) => texts.map(vectorForText))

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
  })

  it('[knowledge.truthful-index-states] distinguishes unconfigured, unindexed, failed-resumable, and ready states from real backend state', async () => {
    const projectPath = createTempProject('contract-kb-states-')

    const unconfiguredStatus: VectorRebuildStatus = {
      embeddingConfigured: false,
      canRebuild: false,
      totalChunks: 0,
      vectorlessCount: 0,
      activeVectorDimension: 0,
    }
    expect(getVectorRebuildPresentation(unconfiguredStatus)).toBeNull()
    expect(deriveMeaningSearchReady(unconfiguredStatus)).toBe(false)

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

    const unindexedStats = await getKnowledgeStats(projectPath)
    const unindexedCount = await getVectorlessCount(projectPath, 'openai', CONFIGURED_MODEL)
    const unindexedStatus: VectorRebuildStatus = {
      embeddingConfigured: true,
      canRebuild: unindexedStats.totalChunks > 0,
      totalChunks: unindexedStats.totalChunks,
      vectorlessCount: unindexedCount.count,
      activeVectorDimension: unindexedStats.vectorDimension,
      resumable: unindexedCount.resumable,
    }
    expect(unindexedStats.totalChunks).toBe(2)
    expect(unindexedStats.vectorDimension).toBe(0)
    expect(unindexedCount.count).toBe(2)
    expect(getVectorRebuildPresentation(unindexedStatus)?.kind).toBe('missing-vectors')
    expect(deriveMeaningSearchReady(unindexedStatus)).toBe(false)

    let failAttempt = 0
    generateEmbeddingsMock.mockImplementation(async (texts: string[]) => {
      failAttempt += 1
      if (failAttempt === 2) {
        throw new EmbeddingResponseValidationError('EMBEDDING_RESPONSE_INVALID', 'simulated partial failure')
      }
      return texts.map(vectorForText)
    })
    const partialRebuild = await backfillVectors(projectPath, 'openai', CONFIGURED_MODEL)
    expect(partialRebuild.success).toBe(false)
    expect(partialRebuild.processed).toBe(1)
    expect(partialRebuild.failed).toBe(1)

    const partialStats = await getKnowledgeStats(projectPath)
    const partialCount = await getVectorlessCount(projectPath, 'openai', CONFIGURED_MODEL)
    const partialStatus: VectorRebuildStatus = {
      embeddingConfigured: true,
      canRebuild: partialStats.totalChunks > 0,
      totalChunks: partialStats.totalChunks,
      vectorlessCount: partialCount.count,
      activeVectorDimension: partialStats.vectorDimension,
      resumable: partialCount.resumable,
    }
    expect(partialCount.count).toBe(1)
    expect(partialCount.resumable).toBe(true)
    expect(getVectorRebuildPresentation(partialStatus)?.kind).toBe('resumable')
    expect(deriveMeaningSearchReady(partialStatus)).toBe(false)

    generateEmbeddingsMock.mockImplementation(async (texts: string[]) => texts.map(vectorForText))
    const completedRebuild = await backfillVectors(projectPath, 'openai', CONFIGURED_MODEL)
    expect(completedRebuild.success).toBe(true)
    expect(completedRebuild.failed).toBe(0)

    const readyStats = await getKnowledgeStats(projectPath)
    const readyCount = await getVectorlessCount(projectPath, 'openai', CONFIGURED_MODEL)
    const readyStatus: VectorRebuildStatus = {
      embeddingConfigured: true,
      canRebuild: readyStats.totalChunks > 0,
      totalChunks: readyStats.totalChunks,
      vectorlessCount: readyCount.count,
      activeVectorDimension: readyStats.vectorDimension,
      resumable: readyCount.resumable,
    }
    expect(readyStats.vectorDimension).toBe(4)
    expect(readyCount.count).toBe(0)
    expect(readyCount.resumable).toBeFalsy()
    expect(getVectorRebuildPresentation(readyStatus)?.kind).toBe('check-current-model')
    expect(deriveMeaningSearchReady(readyStatus)).toBe(true)

    const semanticAfterRebuild = await searchKnowledge(
      NON_LEXICAL_SEMANTIC_QUERY,
      projectPath,
      'openai',
      CONFIGURED_MODEL,
      5,
    )
    assertSemanticSearchHitsNonLexicalDoc(semanticAfterRebuild, 'ancient-vault.md')
  })

  it('[knowledge.no-keyword-only-degradation] catches 431df9e47 keyword-only regression against indexed semantic store', async () => {
    const projectPath = createTempProject('contract-kb-no-degrade-')
    generateEmbeddingsMock.mockImplementation(async (texts: string[]) => texts.map(vectorForText))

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

    const historical431df9e47KeywordOnlyResult = await searchKnowledge(
      NON_LEXICAL_SEMANTIC_QUERY,
      projectPath,
      'openai',
      UNCONFIGURED_MODEL,
      5,
    )
    expect(historical431df9e47KeywordOnlyResult).toEqual([])
    expect(() => assertSemanticSearchHitsNonLexicalDoc(
      historical431df9e47KeywordOnlyResult,
      'ancient-vault.md',
    )).toThrow()
  })

  it('[knowledge.no-false-ready-status] never reports semantic search ready when unconfigured, empty, unindexed, or resumable', async () => {
    const projectPath = createTempProject('contract-kb-no-false-ready-')
    await expect(importText(
      VAULT_DOC_TEXT,
      'ancient-vault.md',
      projectPath,
      'openai',
      UNCONFIGURED_MODEL,
      'author-material',
    )).resolves.toMatchObject({ success: true })

    const realStats = await getKnowledgeStats(projectPath)
    const realMissing = await getVectorlessCount(projectPath, 'openai', CONFIGURED_MODEL)

    const notReadyStatuses: VectorRebuildStatus[] = [
      {
        embeddingConfigured: false,
        canRebuild: false,
        totalChunks: realStats.totalChunks,
        vectorlessCount: realMissing.count,
        activeVectorDimension: 0,
      },
      {
        embeddingConfigured: true,
        canRebuild: false,
        totalChunks: 0,
        vectorlessCount: 0,
        activeVectorDimension: 0,
      },
      {
        embeddingConfigured: true,
        canRebuild: true,
        totalChunks: realStats.totalChunks,
        vectorlessCount: realMissing.count,
        activeVectorDimension: realStats.vectorDimension,
      },
      {
        embeddingConfigured: true,
        canRebuild: true,
        totalChunks: 2,
        vectorlessCount: 1,
        activeVectorDimension: 4,
        resumable: true,
      },
    ]

    for (const status of notReadyStatuses) {
      expect(deriveMeaningSearchReady(status)).toBe(false)
    }
    expect(getVectorRebuildPresentation(notReadyStatuses[0])).toBeNull()
    expect(getVectorRebuildPresentation(notReadyStatuses[1])).toBeNull()
    expect(getVectorRebuildPresentation(notReadyStatuses[2])?.kind).toBe('missing-vectors')
    expect(getVectorRebuildPresentation(notReadyStatuses[3])?.kind).toBe('resumable')
  })
})
