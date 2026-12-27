import { describe, expect, it } from 'vitest'
import {
  BLUEPRINT_RIPPLE_FIELDS,
  MAX_BLUEPRINT_RIPPLE_CHAPTERS,
  REQUIRED_NON_EMPTY_BLUEPRINT_RIPPLE_FIELDS,
  blueprintRippleHash,
  buildBlueprintRippleHistoricalContext,
  buildBlueprintRipplePatchTask,
  changedFieldsOfRippleProposal,
  defaultRippleBatchRange,
  parseBlueprintRipplePatchResult,
  pickRippleProposalPatch,
  validateRipplePatchPayload,
  type BlueprintRippleChapterSnapshot,
} from '../blueprint-ripple-patch'
import {
  ADOPT_RELATION_OPERATION,
  type ContinuityNode,
} from '../character-continuity'
import type { CharacterRosterEntry } from '../character-roster'
import type { NarrativeThreadView } from '../narrative-thread'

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

  it('enforces targetField scoping in both prompt task and result parser, and picks only checked fields', () => {
    const targets = [snapshot(11)]
    const task = buildBlueprintRipplePatchTask({
      writingLanguage: 'zh-CN',
      startChapter: 11,
      endChapter: 11,
      instruction: '只把冲突改成暗中试探',
      targetField: 'keyEvents',
      targetBlueprints: targets,
      finalizedChapters: new Set(),
      lockedChapters: new Set(),
      lockedFields: new Set(),
      seamAnchors: { before: snapshot(10), after: snapshot(12) },
      novelContext: { name: '雾港' },
      characterSummaries: [],
      timelineHighlights: [],
    })
    const payload = JSON.parse(task.messages[1]!.content) as {
      targetField?: string
      lockedFields: string[]
      historicalAnchorChapter: number
    }
    expect(payload.targetField).toBe('keyEvents')
    expect(payload.historicalAnchorChapter).toBe(11)
    expect(payload.lockedFields).toHaveLength(BLUEPRINT_RIPPLE_FIELDS.length - 1)
    expect(payload.lockedFields).not.toContain('keyEvents')

    const parsed = parseBlueprintRipplePatchResult(
      JSON.stringify({
        chapters: [{
          chapterNumber: 11,
          reason: '按要求仅改冲突',
          patch: {
            title: '模型擅自改的标题',
            purpose: '模型擅自改的目标',
            keyEvents: '林舟暗中试探守塔人',
            characters: ['林舟', '老周'],
          },
        }],
        downstreamImpactWarning: null,
      }),
      {
        startChapter: 11,
        endChapter: 11,
        targetField: 'keyEvents',
        targetBlueprints: targets,
        finalizedChapters: new Set(),
        lockedChapters: new Set(),
        lockedFields: new Set(),
      },
    )
    expect(parsed.invalidFieldsDropped).toBe(3)
    expect(parsed.proposals).toHaveLength(1)
    expect(parsed.proposals[0]?.after).toEqual({ keyEvents: '林舟暗中试探守塔人' })
    expect(changedFieldsOfRippleProposal(parsed.proposals[0]!)).toEqual(['keyEvents'])

    const multiProposal = {
      chapterNumber: 11,
      baseBlueprintHash: blueprintRippleHash(targets[0]!),
      reason: '多栏微调',
      before: { title: '旧标题', keyEvents: '旧事件', characters: ['林舟'] },
      after: { title: '新标题', keyEvents: '新事件', characters: ['林舟', '苏晚'] },
    }
    expect(changedFieldsOfRippleProposal(multiProposal)).toEqual(['title', 'keyEvents', 'characters'])
    expect(pickRippleProposalPatch(multiProposal, ['keyEvents'])).toEqual({ keyEvents: '新事件' })
    expect(pickRippleProposalPatch(multiProposal, ['title', 'characters'])).toEqual({
      title: '新标题',
      characters: ['林舟', '苏晚'],
    })
    expect(pickRippleProposalPatch(multiProposal, [])).toBeNull()
  })

  it('builds strictly historical character states, lost items, timeline highlights, and thread statuses without post-range leakage', () => {
    const fillerRoster: CharacterRosterEntry[] = Array.from({ length: 26 }, (_, index) => ({
      characterId: `c-filler-${index + 1}`,
      name: `路人${index + 1}`,
      role: 'minor',
      gender: '',
      age: '',
      appearance: '',
      personality: '',
      background: '',
      abilities: '',
      motivation: '',
      relationships: [],
      arc: '',
      notes: '',
    }))
    const hero: CharacterRosterEntry = {
      characterId: 'c-hero',
      name: '林舟',
      role: 'protagonist',
      gender: '',
      age: '',
      appearance: '',
      personality: '',
      background: '',
      abilities: '',
      motivation: '',
      relationships: [],
      arc: '',
      notes: '',
      currentState: {
        location: '第30章皇城废墟',
        powerLevel: '大宗师',
        physicalState: '痊愈',
        mentalState: '',
        keyItems: '龙渊剑',
        recentEvents: '第30章击败黑潮会首领',
        updatedAtChapter: 30,
      },
    }
    const noNodeFutureChar: CharacterRosterEntry = {
      characterId: 'c-su',
      name: '苏晚',
      role: 'supporting',
      gender: '',
      age: '',
      appearance: '',
      personality: '',
      background: '',
      abilities: '',
      motivation: '',
      relationships: [],
      arc: '',
      notes: '',
      currentState: {
        location: '第30章海外孤岛',
        powerLevel: '',
        physicalState: '',
        mentalState: '',
        keyItems: '',
        recentEvents: '第30章登船远航',
        updatedAtChapter: 30,
      },
    }
    const nodes: ContinuityNode[] = [
      {
        eventId: 'ev-5-loc',
        subjectId: 'c-hero',
        subjectName: '林舟',
        aspect: 'location',
        value: '雾港旧码头',
        effectiveChapter: 5,
        provenance: { kind: 'derived', source: { draftId: 5, finalizationId: 'f-5', chapterNumber: 5, contentHash: 'h5' } },
        draftId: 5,
        seq: 1,
        quote: { text: '林舟停在雾港旧码头。', start: 0, end: 10 },
      },
      {
        eventId: 'ev-8-item',
        subjectId: 'c-hero',
        subjectName: '林舟',
        aspect: 'keyItems',
        value: '铜钥匙、短刀',
        effectiveChapter: 8,
        provenance: { kind: 'derived', source: { draftId: 8, finalizationId: 'f-8', chapterNumber: 8, contentHash: 'h8' } },
        draftId: 8,
        seq: 2,
        quote: { text: '林舟拾起铜钥匙。', start: 0, end: 8 },
        keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
      },
      {
        eventId: 'ev-9-loss',
        subjectId: 'c-hero',
        subjectName: '林舟',
        aspect: 'keyItems',
        value: '短刀',
        effectiveChapter: 9,
        provenance: { kind: 'derived', source: { draftId: 9, finalizationId: 'f-9', chapterNumber: 9, contentHash: 'h9' } },
        draftId: 9,
        seq: 3,
        quote: { text: '林舟在暗巷遗失了铜钥匙。', start: 0, end: 12 },
        keyItemsDelta: [{ op: 'remove', item: '铜钥匙' }],
      },
      {
        eventId: 'ev-12-token',
        subjectId: 'c-hero',
        subjectName: '林舟',
        aspect: 'keyItems',
        value: '短刀、青铜令牌',
        effectiveChapter: 12,
        provenance: { kind: 'derived', source: { draftId: 12, finalizationId: 'f-12', chapterNumber: 12, contentHash: 'h12' } },
        draftId: 12,
        seq: 4,
        quote: { text: '第12章林舟在客栈拿到青铜令牌。', start: 0, end: 16 },
        keyItemsDelta: [{ op: 'acquire', item: '青铜令牌' }],
      },
      {
        eventId: 'ev-14-end',
        subjectId: 'c-hero',
        subjectName: '林舟',
        aspect: 'location',
        value: '第14章结束后才抵达的密道',
        effectiveChapter: 14,
        provenance: { kind: 'derived', source: { draftId: 14, finalizationId: 'f-14', chapterNumber: 14, contentHash: 'h14' } },
        draftId: 14,
        seq: 5,
        quote: { text: '第14章结尾进入密道。', start: 0, end: 11 },
      },
      {
        eventId: 'ev-30-future',
        subjectId: 'c-hero',
        subjectName: '林舟',
        aspect: 'keyItems',
        value: '龙渊剑',
        effectiveChapter: 30,
        provenance: { kind: 'derived', source: { draftId: 30, finalizationId: 'f-30', chapterNumber: 30, contentHash: 'h30' } },
        draftId: 30,
        seq: 6,
        quote: { text: '第30章获得龙渊剑。', start: 0, end: 10 },
        keyItemsDelta: [{ op: 'acquire', item: '龙渊剑' }],
      },
    ]
    const threads: NarrativeThreadView[] = [
      {
        id: 1,
        title: '早年已结旧案',
        type: '支线',
        targetStartChapter: 2,
        targetEndChapter: 8,
        authorIntent: '第8章已彻底结案',
        status: 'resolved',
        dormantChapters: 0,
        overdue: false,
        events: [
          { id: 1, planId: 1, draftId: 2, type: 'planted', evidence: '埋线', reason: '', chapterNumber: 2, chapterTitle: '', createdAt: '' },
          { id: 2, planId: 1, draftId: 8, type: 'resolved', evidence: '结案', reason: '', chapterNumber: 8, chapterTitle: '', createdAt: '' },
        ],
        createdAt: '',
        updatedAt: '',
      },
      {
        id: 2,
        title: '沉船密信',
        type: '主线',
        targetStartChapter: 5,
        targetEndChapter: 25,
        authorIntent: '第25章才揭晓沉船密信',
        status: 'resolved',
        dormantChapters: 0,
        overdue: false,
        events: [
          { id: 3, planId: 2, draftId: 5, type: 'planted', evidence: '第5章发现密信残片', reason: '', chapterNumber: 5, chapterTitle: '', createdAt: '' },
          { id: 4, planId: 2, draftId: 25, type: 'resolved', evidence: '第25章破译密信', reason: '', chapterNumber: 25, chapterTitle: '', createdAt: '' },
        ],
        createdAt: '',
        updatedAt: '',
      },
    ]

    const rangeContext = buildBlueprintRippleHistoricalContext({
      startChapter: 10,
      endChapter: 14,
      allBlueprints: [snapshot(10), snapshot(11), snapshot(12), snapshot(13), snapshot(14)],
      instruction: '调整第10到14章节奏',
      characters: [...fillerRoster, hero, noNodeFutureChar],
      nodes,
      narrativeThreads: threads,
      writingLanguage: 'zh-CN',
    })

    const heroSummary = rangeContext.characterSummaries.find(entry => entry.name === '林舟')
    const suSummary = rangeContext.characterSummaries.find(entry => entry.name === '苏晚')
    expect(heroSummary).toBeDefined()
    expect(heroSummary?.stateBeforeStartChapter).toContain('雾港旧码头')
    expect(heroSummary?.stateBeforeStartChapter).toContain('短刀')
    expect(heroSummary?.stateBeforeStartChapter).toContain('已不再持有：铜钥匙（第9章已失去）')
    expect(heroSummary?.stateBeforeStartChapter).not.toContain('青铜令牌')
    expect(heroSummary?.stateBeforeStartChapter).not.toContain('龙渊剑')
    expect(heroSummary?.stateBeforeStartChapter).not.toContain('第30章')
    expect(suSummary?.stateBeforeStartChapter).toBeUndefined()

    const joinedTimeline = rangeContext.timelineHighlights.join('\n')
    expect(joinedTimeline).toContain('雾港旧码头')
    expect(joinedTimeline).toContain('第12章变化（仅自第13章起生效，第10–12章尚未发生）')
    expect(joinedTimeline).not.toContain('第14章结束后才抵达的密道')
    expect(joinedTimeline).not.toContain('龙渊剑')

    expect(rangeContext.activeThreads.map(item => item.title)).toEqual(['沉船密信'])
    expect(rangeContext.activeThreads[0]?.status).toBe('planted')
    expect(rangeContext.activeThreads[0]?.events.every(event => event.chapterNumber < 10)).toBe(true)

    const ch1Context = buildBlueprintRippleHistoricalContext({
      startChapter: 1,
      endChapter: 1,
      allBlueprints: [snapshot(1)],
      instruction: '调整开篇',
      characters: [
        {
          ...hero,
          currentState: {
            location: '第1章结束后状态',
            powerLevel: '',
            physicalState: '',
            mentalState: '',
            keyItems: '',
            recentEvents: '',
            updatedAtChapter: 1,
          },
        },
        {
          ...noNodeFutureChar,
          currentState: {
            location: '初始设定：北岸渔村',
            powerLevel: '',
            physicalState: '',
            mentalState: '',
            keyItems: '',
            recentEvents: '',
            updatedAtChapter: 0,
          },
        },
      ],
      nodes: [
        {
          eventId: 'ev-1-author',
          subjectId: 'c-hero',
          subjectName: '林舟',
          aspect: 'location',
          value: '开篇设定：旧灯塔',
          effectiveChapter: 1,
          provenance: { kind: 'author', operationId: 'op-seed' },
          draftId: null,
          seq: 1,
          quote: null,
        },
        {
          eventId: 'ev-1-derived',
          subjectId: 'c-hero',
          subjectName: '林舟',
          aspect: 'location',
          value: '第1章定稿后离开灯塔',
          effectiveChapter: 1,
          provenance: { kind: 'derived', source: { draftId: 1, finalizationId: 'f-1', chapterNumber: 1, contentHash: 'h1' } },
          draftId: 1,
          seq: 2,
          quote: { text: '林舟离开灯塔。', start: 0, end: 7 },
        },
      ],
      writingLanguage: 'zh-CN',
    })

    const ch1Hero = ch1Context.characterSummaries.find(entry => entry.name === '林舟')
    const ch1Su = ch1Context.characterSummaries.find(entry => entry.name === '苏晚')
    expect(ch1Hero?.stateBeforeStartChapter).toContain('开篇设定：旧灯塔')
    expect(ch1Hero?.stateBeforeStartChapter).not.toContain('第1章定稿后离开灯塔')
    expect(ch1Su?.stateBeforeStartChapter).toContain('初始设定：北岸渔村')
    expect(ch1Context.timelineHighlights.join('\n')).not.toContain('第1章定稿后离开灯塔')
  })

  it('aligns adopted finalized visibility to source+1, excludes all-never rosters from timeline, and enforces timelineLimit when preRangeBudget is 0', () => {
    const hero: CharacterRosterEntry = {
      characterId: 'c-hero',
      name: '林舟',
      role: 'protagonist',
      gender: '',
      age: '',
      appearance: '',
      personality: '',
      background: '',
      abilities: '',
      motivation: '',
      relationships: [],
      arc: '',
      notes: '',
    }
    const adoptedCh12Node: ContinuityNode = {
      eventId: 'ev-12-adopted',
      subjectId: 'c-hero',
      subjectName: '林舟',
      aspect: 'keyItems',
      value: '密室金钥',
      effectiveChapter: 12,
      provenance: {
        kind: 'adopted',
        operationId: 'op-adopt-12',
        source: { draftId: 12, finalizationId: 'f-12', chapterNumber: 12, contentHash: 'h12' },
      },
      draftId: 12,
      seq: 1,
      quote: { text: '第12章林舟取得密室金钥。', start: 0, end: 13 },
    }
    const adoptedRelationCh12: ContinuityNode = {
      eventId: 'ev-12-rel',
      subjectId: 'c-hero',
      subjectName: '林舟',
      aspect: 'relation',
      targetId: 'c-ally',
      targetName: '老周',
      relationshipId: 'rel-1',
      value: '暗中结盟',
      effectiveChapter: 12,
      provenance: { kind: 'author', operationId: `${ADOPT_RELATION_OPERATION}12` },
      draftId: 12,
      seq: 2,
      quote: null,
    }

    const ch12Alone = buildBlueprintRippleHistoricalContext({
      startChapter: 12,
      endChapter: 12,
      allBlueprints: [snapshot(12)],
      instruction: '调整第12章',
      characters: [hero],
      nodes: [adoptedCh12Node, adoptedRelationCh12],
      writingLanguage: 'zh-CN',
    })
    expect(ch12Alone.characterSummaries[0]?.stateBeforeStartChapter).toBeUndefined()
    expect(ch12Alone.timelineHighlights).toEqual([])

    const range10To12 = buildBlueprintRippleHistoricalContext({
      startChapter: 10,
      endChapter: 12,
      allBlueprints: [snapshot(10), snapshot(11), snapshot(12)],
      instruction: '调整10到12章',
      characters: [hero],
      nodes: [adoptedCh12Node, adoptedRelationCh12],
      writingLanguage: 'zh-CN',
    })
    expect(range10To12.timelineHighlights).toEqual([])

    const range10To14 = buildBlueprintRippleHistoricalContext({
      startChapter: 10,
      endChapter: 14,
      allBlueprints: [snapshot(10), snapshot(11), snapshot(12), snapshot(13), snapshot(14)],
      instruction: '调整10到14章',
      characters: [hero],
      nodes: [adoptedCh12Node, adoptedRelationCh12],
      writingLanguage: 'zh-CN',
    })
    expect(range10To14.characterSummaries[0]?.stateBeforeStartChapter).toBeUndefined()
    expect(range10To14.timelineHighlights.join('\n')).toContain('仅自第13章起生效，第10–12章尚未发生')
    expect(range10To14.timelineHighlights.join('\n')).not.toContain('仅自第12章起生效')

    const ch13Start = buildBlueprintRippleHistoricalContext({
      startChapter: 13,
      endChapter: 15,
      allBlueprints: [snapshot(13), snapshot(14), snapshot(15)],
      instruction: '调整13到15章',
      characters: [hero],
      nodes: [adoptedCh12Node, adoptedRelationCh12],
      writingLanguage: 'zh-CN',
    })
    expect(ch13Start.characterSummaries[0]?.stateBeforeStartChapter).toContain('密室金钥')
    expect(ch13Start.timelineHighlights.join('\n')).toContain('密室金钥')

    const allNeverContext = buildBlueprintRippleHistoricalContext({
      startChapter: 13,
      endChapter: 15,
      allBlueprints: [snapshot(13)],
      instruction: '测试全排除角色',
      characters: [{ ...hero, contextInclusion: 'never' }],
      nodes: [adoptedCh12Node],
      writingLanguage: 'zh-CN',
    })
    expect(allNeverContext.characterSummaries).toEqual([])
    expect(allNeverContext.timelineHighlights).toEqual([])

    const allNeverNoIdContext = buildBlueprintRippleHistoricalContext({
      startChapter: 13,
      endChapter: 13,
      allBlueprints: [snapshot(13)],
      instruction: '调整第13章',
      characters: [{ ...hero, characterId: undefined, contextInclusion: 'never' }],
      nodes: [adoptedCh12Node],
      writingLanguage: 'zh-CN',
    })
    expect(allNeverNoIdContext.characterSummaries).toEqual([])
    expect(allNeverNoIdContext.timelineHighlights).toEqual([])

    const preNodeA: ContinuityNode = {
      eventId: 'ev-5-a',
      subjectId: 'c-hero',
      subjectName: '林舟',
      aspect: 'location',
      value: '第5章旧港',
      effectiveChapter: 5,
      provenance: { kind: 'author', operationId: 'op-5' },
      draftId: null,
      seq: 1,
      quote: null,
    }
    const preNodeB: ContinuityNode = {
      eventId: 'ev-8-b',
      subjectId: 'c-hero',
      subjectName: '林舟',
      aspect: 'physicalState',
      value: '第8章左臂轻伤',
      effectiveChapter: 8,
      provenance: { kind: 'author', operationId: 'op-8' },
      draftId: null,
      seq: 2,
      quote: null,
    }
    const tightLimit1 = buildBlueprintRippleHistoricalContext({
      startChapter: 10,
      endChapter: 14,
      allBlueprints: [snapshot(10), snapshot(11), snapshot(12), snapshot(13), snapshot(14)],
      instruction: '极窄时间线预算',
      characters: [hero],
      nodes: [preNodeA, preNodeB, adoptedCh12Node],
      writingLanguage: 'zh-CN',
      timelineLimit: 1,
    })
    expect(tightLimit1.timelineHighlights).toHaveLength(1)
    expect(tightLimit1.timelineHighlights[0]).toContain('密室金钥')

    const tightLimit2 = buildBlueprintRippleHistoricalContext({
      startChapter: 10,
      endChapter: 14,
      allBlueprints: [snapshot(10), snapshot(11), snapshot(12), snapshot(13), snapshot(14)],
      instruction: '双条时间线预算',
      characters: [hero],
      nodes: [preNodeA, preNodeB, adoptedCh12Node],
      writingLanguage: 'zh-CN',
      timelineLimit: 2,
    })
    expect(tightLimit2.timelineHighlights).toHaveLength(2)
    expect(tightLimit2.timelineHighlights[0]).toContain('第8章左臂轻伤')
    expect(tightLimit2.timelineHighlights[1]).toContain('密室金钥')

    const includedFriend: CharacterRosterEntry = {
      ...hero,
      characterId: 'c-friend',
      name: '沈青',
      role: 'supporting',
    }
    const excludedSecretTarget: CharacterRosterEntry = {
      ...hero,
      characterId: 'c-hidden',
      name: '影阁主',
      role: 'antagonist',
      contextInclusion: 'never',
    }
    const relationToIncluded: ContinuityNode = {
      eventId: 'ev-rel-inc',
      relationshipId: 'rel-inc',
      subjectId: 'c-hero',
      subjectName: '林舟',
      aspect: 'relation',
      targetId: 'c-friend',
      targetName: '沈青',
      value: '暗中互助的同盟',
      effectiveChapter: 6,
      provenance: { kind: 'author', operationId: 'op-6' },
      draftId: null,
      seq: 3,
      quote: null,
    }
    const relationToExcluded: ContinuityNode = {
      eventId: 'ev-rel-exc',
      relationshipId: 'rel-exc',
      subjectId: 'c-hero',
      subjectName: '林舟',
      aspect: 'relation',
      targetId: 'c-hidden',
      targetName: '影阁主',
      value: '隐秘血缘关系',
      effectiveChapter: 7,
      provenance: { kind: 'author', operationId: 'op-7' },
      draftId: null,
      seq: 4,
      quote: null,
    }
    const filteredRelContext = buildBlueprintRippleHistoricalContext({
      startChapter: 10,
      endChapter: 12,
      allBlueprints: [snapshot(10)],
      instruction: '排查排除关系目标',
      characters: [hero, includedFriend, excludedSecretTarget],
      nodes: [relationToIncluded, relationToExcluded],
      writingLanguage: 'zh-CN',
    })
    const heroSummary = filteredRelContext.characterSummaries.find(item => item.name === '林舟')
    expect(heroSummary?.stateBeforeStartChapter).toContain('沈青')
    expect(heroSummary?.stateBeforeStartChapter).toContain('暗中互助的同盟')
    expect(heroSummary?.stateBeforeStartChapter).not.toContain('影阁主')
    expect(heroSummary?.stateBeforeStartChapter).not.toContain('隐秘血缘关系')
    expect(filteredRelContext.timelineHighlights.join('\n')).not.toContain('影阁主')
  })
})
