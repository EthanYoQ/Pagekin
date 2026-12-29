import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { describe, expect, it } from 'vitest'

import {
  DRAFT_UNIT_ALGORITHM_VERSION,
  DRAFT_UNIT_SPAN_PATTERN,
  collectDraftUnitSpans,
  countDraftUnits,
  draftTargetUnitRange,
  draftUnitName,
  draftUnitsText,
} from '../draft-units'

describe('draft unit counting', () => {
  it('versions the persisted count contract', () => {
    expect(DRAFT_UNIT_ALGORITHM_VERSION).toBe(3)
  })

  it('counts mixed Chinese and English with one shared generation metric', () => {
    expect(countDraftUnits('林岚 walked into the room.')).toBe(6)
  })

  it('counts a 500,000-character chapter with a bounded heap', async () => {
    const moduleUrl = new URL('../draft-units.ts', import.meta.url)
    const source = `
      import { parentPort } from 'node:worker_threads'
      import { countDraftUnits } from ${JSON.stringify(moduleUrl.href)}
      parentPort.postMessage(countDraftUnits('风'.repeat(500_000)))
    `
    const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)), {
      execArgv: ['--experimental-strip-types'],
      resourceLimits: { maxOldGenerationSizeMb: 24, maxYoungGenerationSizeMb: 4 },
    })
    let units: unknown
    worker.once('message', value => { units = value })
    try {
      expect(await once(worker, 'exit')).toEqual([0])
      expect(units).toBe(500_000)
    } finally {
      await worker.terminate()
    }
  })

  it('keeps accented and decomposed Unicode words whole', () => {
    expect(countDraftUnits('Café naïve résumé déjà vu')).toBe(5)
    expect(countDraftUnits('Cafe\u0301')).toBe(1)
  })

  it('counts non-BMP Han characters by code point rather than UTF-16 units', () => {
    expect(countDraftUnits('𠀀𠮷')).toBe(2)
  })

  it('preserves the historical per-code-point count for digits', () => {
    expect(countDraftUnits('2026')).toBe(4)
  })

  it('does not treat punctuation, whitespace, or emoji as prose units', () => {
    expect(countDraftUnits('... ！😀 🚀')).toBe(0)
  })

  it('counts each text on its own when two texts of the same length alternate', () => {
    expect(['林岚推门', '....', '林岚推门', '....'].map(countDraftUnits)).toEqual([4, 0, 4, 0])
  })

  it('counts the full text on a cache miss and leaves the span cursor alone on a hit', () => {
    const text = "𠮷Cafe\u0301’s猫 ２０२６"
    countDraftUnits('')
    DRAFT_UNIT_SPAN_PATTERN.lastIndex = 2
    expect(countDraftUnits(text)).toBe(7)
    expect(DRAFT_UNIT_SPAN_PATTERN.lastIndex).toBe(0)
    DRAFT_UNIT_SPAN_PATTERN.lastIndex = 2
    expect(countDraftUnits(text)).toBe(7)
    expect(DRAFT_UNIT_SPAN_PATTERN.lastIndex).toBe(2)
    expect(collectDraftUnitSpans(text.normalize('NFC'))).toHaveLength(7)
  })

  it('defines the inclusive persisted draft target range', () => {
    expect(draftTargetUnitRange(2000)).toEqual({ minimum: 1400, maximum: 2600 })
    expect(() => draftTargetUnitRange(0)).toThrow('DRAFT_TARGET_UNITS_INVALID')
  })

  it('collects exact NFC draft unit spans aligned with countDraftUnits even after external regex state mutation', () => {
    const sample = "林岚 don't 26 𠀀!".normalize('NFC')
    DRAFT_UNIT_SPAN_PATTERN.lastIndex = 7
    const spans = collectDraftUnitSpans(sample)
    expect(spans.map(([start, end]) => sample.slice(start, end))).toEqual(['林', '岚', "don't", '2', '6', '𠀀'])
    expect(spans).toHaveLength(countDraftUnits(sample))

    for (const raw of ['Cafe\u0301 naïve', '... ！😀 🚀', 'cat\'林 do’s', 'recharacterization']) {
      expect(collectDraftUnitSpans(raw.normalize('NFC'))).toHaveLength(countDraftUnits(raw))
    }
  })
})

describe('draft unit names follow the writing language in every interface language', () => {
  it.each([
    ['en-US', 'zh-CN', 600, '600 词'],
    ['en-US', 'en-US', 600, '600 words'],
    ['en-US', 'en-US', 1, '1 word'],
    ['en-US', 'ja-JP', 600, '600語'],
    ['zh-CN', 'zh-CN', 600, '600 字'],
    ['zh-CN', 'en-US', 600, '600 characters'],
    ['zh-CN', 'en-US', 1, '1 character'],
    ['zh-CN', 'ja-JP', 600, '600字'],
  ] as const)('%s work in %s interface shows %i as %s', (language, locale, count, shown) => {
    expect(draftUnitsText(count, language, locale)).toBe(shown)
  })

  it('keeps a formatted number while pluralizing by the raw count', () => {
    expect(draftUnitsText(1200, 'en-US', 'en-US', '1,200')).toBe('1,200 words')
  })

  it.each([
    ['en-US', 'zh-CN', '词'],
    ['en-US', 'en-US', 'words'],
    ['en-US', 'ja-JP', '語'],
    ['zh-CN', 'en-US', 'characters'],
    ['zh-CN', 'ja-JP', '字'],
  ] as const)('names the %s unit in %s interface as %s', (language, locale, name) => {
    expect(draftUnitName(language, locale)).toBe(name)
  })
})
