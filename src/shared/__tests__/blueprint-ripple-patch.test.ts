import { describe, expect, it } from 'vitest'
import {
  BLUEPRINT_RIPPLE_FIELDS,
  MAX_BLUEPRINT_RIPPLE_CHAPTERS,
  blueprintRippleHash,
  buildBlueprintRipplePatchTask,
  parseBlueprintRipplePatchResult,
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
})
