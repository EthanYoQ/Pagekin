import { describe, expect, it } from 'vitest'
import { selectActiveCast, type SelectableCharacter } from '../character-context-selection'

describe('selectActiveCast (E01 出场带入策略与按名/别名自动带入)', () => {
  it('执行 (蓝图显式 \\ {never}) ∪ {always} ∪ (on_mention 主名或 >=2 字别名命中，上限 +8)', () => {
    const entries: SelectableCharacter[] = [
      { characterId: 'c-explicit', name: '林舟', contextInclusion: 'on_mention' },
      { characterId: 'c-never', name: '路人甲', contextInclusion: 'never' },
      { characterId: 'c-always', name: '系统导师', contextInclusion: 'always' },
      { characterId: 'c-alias2', name: '苏晚', aliases: ['阿晚', '晚'], contextInclusion: 'on_mention' },
      { characterId: 'c-alias1', name: '陈九', aliases: ['九'], contextInclusion: 'on_mention' },
      { characterId: 'c-primary', name: '周砚', contextInclusion: 'on_mention' },
      { characterId: 'c-unused', name: '顾城', aliases: ['老顾'], contextInclusion: 'on_mention' },
    ]

    const result = selectActiveCast({
      entries,
      explicitNames: ['林舟', '路人甲'],
      mentionTexts: [
        '第10章：旧港暗潮',
        '阿晚在码头留下暗号，九点钟方向亮起信号灯，周砚现身。',
      ],
    })

    expect(result.map(item => item.characterId)).toEqual([
      'c-explicit',
      'c-always',
      'c-alias2',
      'c-primary',
    ])
  })

  it('1 字别名不触发自动带入，自动带入额外角色上限为 +8 人', () => {
    const extra: SelectableCharacter[] = Array.from({ length: 12 }, (_, index) => ({
      characterId: `c-${index + 1}`,
      name: `侠客${index + 1}号`,
      contextInclusion: 'on_mention',
    }))
    const corpus = extra.map(item => `${item.name}到场`).join('，')
    const result = selectActiveCast({
      entries: [
        { characterId: 'c-single', name: '沈青', aliases: ['青'], contextInclusion: 'on_mention' },
        ...extra,
      ],
      explicitNames: [],
      mentionTexts: [`青石阶上：${corpus}`],
    })

    expect(result).toHaveLength(8)
    expect(result.some(item => item.characterId === 'c-single')).toBe(false)
  })

  it('支持蓝图显式命中历史别名与次级别名，且英文别名按词边界匹配不误命中子串', () => {
    const entries: SelectableCharacter[] = [
      { characterId: 'c-old', name: '林岚', aliases: ['海图测绘师'], contextInclusion: 'on_mention' },
      { characterId: 'c-al', name: 'Albert', aliases: ['Al'], contextInclusion: 'on_mention' },
      { characterId: 'c-alice', name: 'Alice', contextInclusion: 'on_mention' },
    ]
    const result = selectActiveCast({
      entries,
      explicitNames: ['旧名林青'],
      historicalAliases: [{ characterId: 'c-old', name: '旧名林青' }],
      mentionTexts: ['Alice crossed the hall alone.'],
    })

    expect(result.map(item => item.characterId)).toEqual(['c-old', 'c-alice'])
  })

  it('忽略已退役次级别名，避免与另一角色主名重名时互相抵消或误选旧角色，但保留改名前历史主名', () => {
    const entries: SelectableCharacter[] = [
      { characterId: 'c-a', name: '林舟', contextInclusion: 'on_mention' },
      { characterId: 'c-b', name: '青霜', contextInclusion: 'on_mention' },
    ]
    const historicalAliases = [
      { characterId: 'c-a', name: '青霜', sourceKey: 'alias:author', validThrough: 2 },
      { characterId: 'c-a', name: '旧外号', sourceKey: 'alias:import', validThrough: 2 },
      { characterId: 'c-a', name: '林小舟', sourceKey: 'seed', validThrough: 1 },
    ]

    const resolvedPrimary = selectActiveCast({
      entries,
      explicitNames: ['青霜'],
      historicalAliases,
    })
    expect(resolvedPrimary.map(item => item.characterId)).toEqual(['c-b'])

    const retiredOnly = selectActiveCast({
      entries,
      explicitNames: ['旧外号'],
      historicalAliases,
    })
    expect(retiredOnly).toEqual([])

    const formerPrimary = selectActiveCast({
      entries,
      explicitNames: ['林小舟'],
      historicalAliases,
    })
    expect(formerPrimary.map(item => item.characterId)).toEqual(['c-a'])
  })
})
