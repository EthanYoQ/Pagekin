import { describe, expect, it } from 'vitest'
import {
  BLUEPRINT_RIPPLE_FIELDS,
  MAX_BLUEPRINT_RIPPLE_CHAPTERS,
  REQUIRED_NON_EMPTY_BLUEPRINT_RIPPLE_FIELDS,
  blueprintRippleHash,
  buildBlueprintRipplePatchTask,
  defaultRippleBatchRange,
  parseBlueprintRipplePatchResult,
  validateRipplePatchPayload,
  type BlueprintRippleChapterSnapshot,
} from '../blueprint-ripple-patch'

function snapshot(chapterNumber: number, overrides: Partial<BlueprintRippleChapterSnapshot> = {}): BlueprintRippleChapterSnapshot {
  return {
    chapterNumber,
    title: `第${chapterNumber}章 旧标题`,
    role: '发展',
    purpose: `第${chapterNumber}章推进主线`,
    keyEvents: `第${chapterNumber}章旧事件`,
    suspenseHook: `第${chapterNumber}章旧悬念`,
    startState: `第${chapterNumber}章旧起点`,
    endState: `第${chapterNumber}章旧终点`,
    mustAvoid: '',
    povCharacter: '林舟',
    characters: ['林舟', '苏晚'],
    ...overrides,
  }
}

describe('blueprint-ripple-patch pure contract', () => {
  it('exposes the 8-chapter cap and all 10 patchable fields', () => {
    expect(MAX_BLUEPRINT_RIPPLE_CHAPTERS).toBe(8)
    expect(BLUEPRINT_RIPPLE_FIELDS).toEqual([
      'title', 'role', 'purpose', 'keyEvents', 'suspenseHook',
      'startState', 'endState', 'mustAvoid', 'povCharacter', 'characters',
    ])
  })

  it('computes a deterministic canonical hash that changes on any ripple field change', () => {
    const base = snapshot(11)
    const same = snapshot(11)
    const changed = snapshot(11, { keyEvents: '林舟隐藏身份潜入船坞' })
    expect(blueprintRippleHash(base)).toBe(blueprintRippleHash(same))
    expect(blueprintRippleHash(base)).toMatch(/^[0-9a-f]{64}$/)
    expect(blueprintRippleHash(changed)).not.toBe(blueprintRippleHash(base))
  })

  it('builds a single structured-data prompt with S-1/E+1 seam anchors, finalized read-only flags, and locks', () => {
    const targets = [snapshot(11), snapshot(12), snapshot(13)]
    const task = buildBlueprintRipplePatchTask({
      writingLanguage: 'zh-CN',
      startChapter: 11,
      endChapter: 13,
      instruction: '把第11章暴露身份推迟到第13章，并补齐铺垫',
      targetBlueprints: targets,
      finalizedChapters: new Set([11]),
      lockedChapters: new Set([12]),
      lockedFields: new Set(['title', 'povCharacter']),
      seamAnchors: { before: snapshot(10), after: snapshot(14) },
      novelContext: { name: '雾港', genre: '悬疑', coreOutline: '雾港旧案' },
      characterSummaries: [{ name: '林舟', role: 'protagonist', currentState: '在旧港潜伏' }],
      timelineHighlights: ['第10章：林舟拿到通行证'],
    })

    expect(task.purpose).toBe('blueprint-ripple-patch')
    expect(task.output).toBe('structured-data')
    expect(task.reasoningStage).toBe('planning')
    const userPayload = JSON.parse(task.messages[1]!.content) as {
      range: { startChapter: number; endChapter: number }
      lockedFields: string[]
      readOnlySeamAnchors: { before?: { chapterNumber: number }; after?: { chapterNumber: number } }
      chapters: Array<{ chapterNumber: number; readOnlyFinalized?: boolean; readOnlyLocked?: boolean }>
    }
    expect(userPayload.range).toEqual({ startChapter: 11, endChapter: 13 })
    expect(userPayload.lockedFields).toEqual(['title', 'povCharacter'])
    expect(userPayload.readOnlySeamAnchors.before?.chapterNumber).toBe(10)
    expect(userPayload.readOnlySeamAnchors.after?.chapterNumber).toBe(14)
    expect(userPayload.chapters.find(item => item.chapterNumber === 11)?.readOnlyFinalized).toBe(true)
    expect(userPayload.chapters.find(item => item.chapterNumber === 12)?.readOnlyLocked).toBe(true)
    expect(userPayload.chapters.find(item => item.chapterNumber === 13)?.readOnlyFinalized).toBeUndefined()
  })

  it('rejects ranges larger than 8 chapters', () => {
    const targets = Array.from({ length: 9 }, (_, index) => snapshot(index + 1))
    expect(() => buildBlueprintRipplePatchTask({
      writingLanguage: 'zh-CN',
      startChapter: 1,
      endChapter: 9,
      instruction: '调整节奏',
      targetBlueprints: targets,
      finalizedChapters: new Set(),
      lockedChapters: new Set(),
      lockedFields: new Set(),
      seamAnchors: {},
      novelContext: { name: '雾港' },
      characterSummaries: [],
      timelineHighlights: [],
    })).toThrow('BLUEPRINT_RIPPLE_RANGE_EXCEEDED')
  })

  it('filters out-of-range, finalized, locked chapters/fields, and unchanged fields while validating characters and downstream warning', () => {
    const targets = [snapshot(11), snapshot(12), snapshot(13), snapshot(14), snapshot(15)]
    const raw = JSON.stringify({
      chapters: [
        { chapterNumber: 10, reason: '越界锚点', patch: { purpose: '不该改' } },
        { chapterNumber: 11, reason: '已定稿章', patch: { purpose: '不该改定稿' } },
        { chapterNumber: 12, reason: '作者锁定章', patch: { purpose: '不该改锁定' } },
        {
          chapterNumber: 13,
          reason: '延后身份暴露并补伏笔',
          patch: {
            title: '被锁定的标题不该改',
            purpose: targets[2]!.purpose,
            keyEvents: '林舟假借巡检躲过盘查，留下线索',
            characters: ['林舟', '苏晚', '老周', '林舟'],
            unknownField: '忽略',
          },
        },
        {
          chapterNumber: 14,
          reason: '所有字段与原文一致',
          patch: {
            keyEvents: targets[3]!.keyEvents,
            characters: ['林舟', '苏晚'],
          },
        },
        {
          chapterNumber: 15,
          reason: '在十五章收束暴露桥段',
          patch: {
            endState: '林舟当众暴露身份并反制巡检官',
            suspenseHook: '码头警报拉响，退路被封',
          },
        },
      ],
      downstreamImpactWarning: '第 15 章提前拉响码头警报，请检查第 16 章起点衔接。',
    })

    const parsed = parseBlueprintRipplePatchResult(raw, {
      startChapter: 11,
      endChapter: 15,
      targetBlueprints: targets,
      finalizedChapters: new Set([11]),
      lockedChapters: new Set([12]),
      lockedFields: new Set(['title']),
    })

    expect(parsed.downstreamImpactWarning).toBe('第 15 章提前拉响码头警报，请检查第 16 章起点衔接。')
    expect(parsed.droppedChapters).toBe(3)
    expect(parsed.proposals).toHaveLength(2)

    const ch13 = parsed.proposals[0]!
    expect(ch13.chapterNumber).toBe(13)
    expect(ch13.baseBlueprintHash).toBe(blueprintRippleHash(targets[2]!))
    expect(ch13.reason).toBe('延后身份暴露并补伏笔')
    expect(ch13.after).toEqual({
      keyEvents: '林舟假借巡检躲过盘查，留下线索',
      characters: ['林舟', '苏晚', '老周'],
    })
    expect(ch13.before).toEqual({
      keyEvents: targets[2]!.keyEvents,
      characters: ['林舟', '苏晚'],
    })

    const ch15 = parsed.proposals[1]!
    expect(ch15.chapterNumber).toBe(15)
    expect(ch15.after).toEqual({
      endState: '林舟当众暴露身份并反制巡检官',
      suspenseHook: '码头警报拉响，退路被封',
    })
  })

  it('rejects array envelopes and strips orphan </think> tags before parsing strict JSON objects', () => {
    const targets = [snapshot(11)]
    const options = {
      startChapter: 11,
      endChapter: 11,
      targetBlueprints: targets,
      finalizedChapters: new Set<number>(),
      lockedChapters: new Set<number>(),
      lockedFields: new Set<never>(),
    }

    expect(() => parseBlueprintRipplePatchResult('[{"chapters":[]}]', options)).toThrow('BLUEPRINT_RIPPLE_RESULT_INVALID')

    const withOrphanThink = '推理过程：仅微调第11章事件</think>\n```json\n{"chapters":[{"chapterNumber":11,"reason":"调整","patch":{"keyEvents":"林舟抄下电文：\\n```\\nSOS-11\\n```"}}],"downstreamImpactWarning":null}\n```'
    const parsed = parseBlueprintRipplePatchResult(withOrphanThink, options)
    expect(parsed.proposals).toHaveLength(1)
    expect(parsed.proposals[0]!.after).toEqual({ keyEvents: '林舟抄下电文：\n```\nSOS-11\n```' })
    expect(parsed.invalidFieldsDropped).toBe(0)
  })

  it('tracks invalidFieldsDropped for malformed field values like characters: [1] separately from genuine no-op', () => {
    const targets = [snapshot(11)]
    const options = {
      startChapter: 11,
      endChapter: 11,
      targetBlueprints: targets,
      finalizedChapters: new Set<number>(),
      lockedChapters: new Set<number>(),
      lockedFields: new Set<never>(),
    }

    const malformed = parseBlueprintRipplePatchResult(
      JSON.stringify({ chapters: [{ chapterNumber: 11, reason: 'bad', patch: { characters: [1] } }] }),
      options,
    )
    expect(malformed.proposals).toEqual([])
    expect(malformed.droppedChapters).toBe(0)
    expect(malformed.invalidFieldsDropped).toBe(1)

    const noop = parseBlueprintRipplePatchResult(
      JSON.stringify({ chapters: [] }),
      options,
    )
    expect(noop.proposals).toEqual([])
    expect(noop.droppedChapters).toBe(0)
    expect(noop.invalidFieldsDropped).toBe(0)
  })

  it('computes default ripple batch ranges and validates patch payload boundaries', () => {
    expect(defaultRippleBatchRange([])).toBeNull()
    expect(defaultRippleBatchRange([10, 11, 12, 13, 14, 15, 16], 11)).toEqual({ start: 11, end: 15 })
    expect(defaultRippleBatchRange([10, 11, 13, 18], 11)).toEqual({ start: 11, end: 13 })
    expect(defaultRippleBatchRange([10, 11, 12], 12)).toEqual({ start: 12, end: 12 })

    expect(validateRipplePatchPayload(null)).toBeNull()
    expect(validateRipplePatchPayload([])).toBeNull()
    expect(validateRipplePatchPayload({})).toBeNull()
    expect(validateRipplePatchPayload({ unknown: 'x' })).toBeNull()
    expect(validateRipplePatchPayload({ title: 'a'.repeat(4001) })).toBeNull()
    expect(validateRipplePatchPayload({ characters: [1] })).toBeNull()
    expect(validateRipplePatchPayload({ characters: [''] })).toBeNull()
    expect(validateRipplePatchPayload({ characters: ['林舟', '林舟', '苏晚'] })).toEqual({ characters: ['林舟', '苏晚'] })
  })

  it('drops empty required core fields into invalidFieldsDropped and rejects them in payload validation while keeping optional fields clearable', () => {
    expect(REQUIRED_NON_EMPTY_BLUEPRINT_RIPPLE_FIELDS).toEqual(['title', 'role', 'purpose', 'keyEvents'])
    const targets = [snapshot(11, { mustAvoid: '旧禁忌', suspenseHook: '旧悬念' })]
    const parsed = parseBlueprintRipplePatchResult(
      JSON.stringify({
        chapters: [{
          chapterNumber: 11,
          reason: '清理可选字段并误返空必填字段',
          patch: {
            title: '',
            role: '   ',
            purpose: '',
            keyEvents: '\t',
            mustAvoid: '',
            suspenseHook: '  ',
            povCharacter: '',
          },
        }],
        downstreamImpactWarning: null,
      }),
      {
        startChapter: 11,
        endChapter: 11,
        targetBlueprints: targets,
        finalizedChapters: new Set<number>(),
        lockedChapters: new Set<number>(),
        lockedFields: new Set<never>(),
      },
    )

    expect(parsed.invalidFieldsDropped).toBe(4)
    expect(parsed.proposals).toHaveLength(1)
    expect(parsed.proposals[0]?.after).toEqual({
      mustAvoid: '',
      suspenseHook: '',
      povCharacter: '',
    })

    for (const field of REQUIRED_NON_EMPTY_BLUEPRINT_RIPPLE_FIELDS) {
      expect(validateRipplePatchPayload({ [field]: '' })).toBeNull()
      expect(validateRipplePatchPayload({ [field]: '   ' })).toBeNull()
    }
    expect(validateRipplePatchPayload({ mustAvoid: '', suspenseHook: '', startState: '', endState: '', povCharacter: '' })).toEqual({
      mustAvoid: '',
      suspenseHook: '',
      startState: '',
      endState: '',
      povCharacter: '',
    })
  })
})
