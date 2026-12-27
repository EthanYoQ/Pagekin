import { describe, expect, it } from 'vitest'

import {
  createImportRunChapterBatchCheckpointId,
  expectedImportRunEffectKey,
  hasActiveReferenceModule,
  importStagesFor,
  parseImportRunChapterBatchCheckpointId,
} from '../import-run'

describe('import-run chapter batch checkpoint IDs', () => {
  const chapters = [
    { number: 7, contentFingerprint: 'a'.repeat(64) },
    { number: 8, contentFingerprint: 'b'.repeat(64) },
  ]

  it('uses one canonical range-and-content identity for blueprint checkpoints and receipt keys', () => {
    const checkpointId = createImportRunChapterBatchCheckpointId(chapters)

    expect(checkpointId).toBe('7-8-aaaaaaaa.bbbbbbbb')
    expect(parseImportRunChapterBatchCheckpointId(checkpointId)).toEqual({
      startChapter: 7,
      endChapter: 8,
      contentFingerprintPrefixes: ['aaaaaaaa', 'bbbbbbbb'],
    })
    expect(expectedImportRunEffectKey('chapter-blueprint-range', 'blueprints', checkpointId))
      .toBe(`blueprints:${checkpointId}`)
  })

  it.each([
    '7-8',
    '7-8-aaaaaaaa',
    '8-7-aaaaaaaa.bbbbbbbb',
    '07-8-aaaaaaaa.bbbbbbbb',
    '7-8-AAAAAAAA.bbbbbbbb',
    '7-8-aaaaaaaa.bbbbbbbz',
  ])('rejects a non-canonical checkpoint ID: %s', checkpointId => {
    expect(parseImportRunChapterBatchCheckpointId(checkpointId)).toBeNull()
    expect(expectedImportRunEffectKey('chapter-blueprint-range', 'blueprints', checkpointId)).toBeNull()
  })

  it('rejects non-contiguous chapters and invalid content fingerprints at construction', () => {
    expect(() => createImportRunChapterBatchCheckpointId([
      chapters[0]!,
      { ...chapters[1]!, number: 9 },
    ])).toThrow(/连续/)
    expect(() => createImportRunChapterBatchCheckpointId([
      { number: 7, contentFingerprint: 'not-a-sha256' },
    ])).toThrow(/指纹/)
  })
})

describe('importStagesFor modular stage plans', () => {
  it('preserves legacy plans when new module flags are absent', () => {
    expect(importStagesFor({ purpose: 'reference' })).toEqual([
      'knowledge', 'global', 'style', 'blueprints', 'refresh', 'completed',
    ])
    expect(importStagesFor({ purpose: 'reference', blueprintsBeforeGlobal: true })).toEqual([
      'knowledge', 'style', 'blueprints', 'global', 'refresh', 'completed',
    ])
    expect(importStagesFor({ purpose: 'author-manuscript', authorInference: false })).toEqual([
      'author-commit', 'author-publish', 'author-postprocess', 'refresh', 'completed',
    ])
    expect(importStagesFor({ purpose: 'author-manuscript', authorInference: true, blueprintsBeforeGlobal: true })).toEqual([
      'author-commit', 'author-publish', 'author-postprocess', 'style', 'blueprints', 'global', 'refresh', 'completed',
    ])
  })

  it('plans styleOnly reference runs with only style and refresh', () => {
    expect(importStagesFor({ purpose: 'reference', styleOnly: true })).toEqual([
      'style', 'refresh', 'completed',
    ])
    expect(hasActiveReferenceModule({ styleOnly: true })).toBe(true)
  })

  it('plans modular reference and author subsets respecting blueprintsBeforeGlobal', () => {
    expect(importStagesFor({
      purpose: 'reference',
      referenceIsolated: true,
      blueprintsBeforeGlobal: true,
      skipKnowledge: true,
      skipBlueprints: true,
    })).toEqual(['style', 'global', 'refresh', 'completed'])

    expect(importStagesFor({
      purpose: 'reference',
      referenceIsolated: true,
      blueprintsBeforeGlobal: true,
      skipKnowledge: true,
      skipStyle: true,
    })).toEqual(['blueprints', 'global', 'refresh', 'completed'])

    expect(importStagesFor({
      purpose: 'author-manuscript',
      authorInference: true,
      blueprintsBeforeGlobal: true,
      skipBlueprints: true,
    })).toEqual([
      'author-commit', 'author-publish', 'author-postprocess', 'style', 'global', 'refresh', 'completed',
    ])

    expect(hasActiveReferenceModule({
      skipKnowledge: true,
      skipStyle: true,
      skipGlobal: true,
      skipBlueprints: true,
    })).toBe(false)
  })
})
