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
      'c-primary',
      'c-alias2',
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

  it('按确定性层级排序：POV > 显式 > always > 唯一主名 > 唯一别名（含历史主名） > 上章尾段 > 泛称/消歧', () => {
    const entries: SelectableCharacter[] = [
      { characterId: 'c-generic-single', name: '钱老伯', aliases: ['大夫'], contextInclusion: 'on_mention' },
      { characterId: 'c-prev', name: '顾城', contextInclusion: 'on_mention' },
      { characterId: 'c-hist', name: '林岚', contextInclusion: 'on_mention' },
      { characterId: 'c-alias', name: '苏晚', aliases: ['阿晚'], contextInclusion: 'on_mention' },
      { characterId: 'c-primary', name: '周砚', contextInclusion: 'on_mention' },
      { characterId: 'c-always', name: '守钟人', contextInclusion: 'always' },
      { characterId: 'c-explicit', name: '陈九', contextInclusion: 'on_mention' },
      { characterId: 'c-pov', name: '沈青', contextInclusion: 'on_mention' },
    ]

    const result = selectActiveCast({
      entries,
      povCharacterName: '沈青',
      explicitNames: ['陈九'],
      mentionTexts: ['大夫在堂前候着，阿晚递来密信，林小岚旧名被提起，周砚推门而入。'],
      previousEndingText: '顾城在雨夜离开渡口。',
      historicalAliases: [
        { characterId: 'c-hist', name: '林小岚', sourceKey: 'seed', validThrough: 1 },
        { characterId: 'c-primary', name: '已弃外号', sourceKey: 'alias:author', validThrough: 2 },
      ],
    })

    expect(result.map(item => item.characterId)).toEqual([
      'c-pov',
      'c-explicit',
      'c-always',
      'c-primary',
      'c-hist',
      'c-alias',
      'c-prev',
      'c-generic-single',
    ])
  })

  it('9 名角色共享泛称别名「掌柜」时绝不挤占 8 个自动召回槽位，且优先用上章出场或显式关系消歧', () => {
    const shopkeepers: SelectableCharacter[] = Array.from({ length: 9 }, (_, index) => ({
      characterId: `sk-${index + 1}`,
      name: `客栈老板${index + 1}`,
      aliases: ['掌柜'],
      contextInclusion: 'on_mention',
      ...(index === 4 ? { relationships: [{ targetCharacterId: 'c-hero', target: '林舟' }] } : {}),
    }))
    const others: SelectableCharacter[] = [
      { characterId: 'c-hero', name: '林舟', contextInclusion: 'on_mention' },
      { characterId: 'c-named', name: '周砚', contextInclusion: 'on_mention' },
      { characterId: 'c-prev', name: '苏晚', contextInclusion: 'on_mention' },
    ]

    const unresolvedOnly = selectActiveCast({
      entries: [...shopkeepers, ...others],
      explicitNames: [],
      mentionTexts: ['掌柜端上一壶热茶。'],
    })
    expect(unresolvedOnly).toEqual([])

    const withUnambiguousAndPrev = selectActiveCast({
      entries: [...shopkeepers, ...others],
      explicitNames: [],
      mentionTexts: ['掌柜点头致意，周砚坐到靠窗的桌子旁。'],
      previousEndingText: '苏晚收好账簿离开。',
    })
    expect(withUnambiguousAndPrev.map(item => item.characterId)).toEqual(['c-named', 'c-prev'])

    const disambiguatedByRelation = selectActiveCast({
      entries: [...shopkeepers, ...others],
      explicitNames: ['林舟'],
      mentionTexts: ['掌柜认出了林舟的腰牌。'],
    })
    expect(disambiguatedByRelation.map(item => item.characterId)).toEqual(['c-hero', 'sk-5'])

    const disambiguatedByPrevious = selectActiveCast({
      entries: [...shopkeepers, ...others],
      explicitNames: [],
      mentionTexts: ['掌柜擦亮柜台。'],
      previousEndingText: '客栈老板7关上了客栈大门。',
    })
    expect(disambiguatedByPrevious.map(item => item.characterId)).toEqual(['sk-7'])

    const satisfiedByExplicit = selectActiveCast({
      entries: [...shopkeepers, ...others],
      explicitNames: ['客栈老板2'],
      mentionTexts: ['掌柜端出茶碗。'],
    })
    expect(satisfiedByExplicit.map(item => item.characterId)).toEqual(['sk-2'])
  })

  it('歧义泛称仅在最高证据层存在唯一胜出者时召回，平票、重名主名与错误 targetCharacterId 绝不误召回', () => {
    const allRelatedShopkeepers: SelectableCharacter[] = Array.from({ length: 9 }, (_, index) => ({
      characterId: `sk-${index + 1}`,
      name: `客栈老板${index + 1}`,
      aliases: ['掌柜'],
      contextInclusion: 'on_mention',
      relationships: [{ targetCharacterId: 'c-hero', target: '林舟' }],
    }))
    const hero: SelectableCharacter = {
      characterId: 'c-hero',
      name: '林舟',
      contextInclusion: 'on_mention',
    }

    const tiedRelation = selectActiveCast({
      entries: [...allRelatedShopkeepers, hero],
      explicitNames: ['林舟'],
      mentionTexts: ['掌柜站在柜台后打量林舟。'],
    })
    expect(tiedRelation.map(item => item.characterId)).toEqual(['c-hero'])

    const uniquePreviousWinner = selectActiveCast({
      entries: [...allRelatedShopkeepers, hero],
      explicitNames: ['林舟'],
      mentionTexts: ['掌柜站在柜台后打量林舟。'],
      previousEndingText: '客栈老板7点亮了柜台上的灯笼。',
    })
    expect(uniquePreviousWinner.map(item => item.characterId)).toEqual(['c-hero', 'sk-7'])

    const duplicateGenericPrimaries: SelectableCharacter[] = Array.from({ length: 9 }, (_, index) => ({
      characterId: `dup-${index + 1}`,
      name: '掌柜',
      contextInclusion: 'on_mention',
    }))
    const duplicatePrevFloodGuard = selectActiveCast({
      entries: [...duplicateGenericPrimaries, hero],
      explicitNames: ['林舟'],
      mentionTexts: ['掌柜递来账簿。'],
      previousEndingText: '掌柜擦拭着桌面。',
    })
    expect(duplicatePrevFloodGuard.map(item => item.characterId)).toEqual(['c-hero'])

    const mismatchedTargetIdShopkeepers: SelectableCharacter[] = [
      {
        characterId: 'sk-wrong-id',
        name: '北门老板',
        aliases: ['掌柜'],
        contextInclusion: 'on_mention',
        relationships: [{ targetCharacterId: 'c-other-lin', target: '林舟' }],
      },
      {
        characterId: 'sk-no-rel',
        name: '南门老板',
        aliases: ['掌柜'],
        contextInclusion: 'on_mention',
      },
    ]
    const strictTargetIdResult = selectActiveCast({
      entries: [...mismatchedTargetIdShopkeepers, hero],
      explicitNames: ['林舟'],
      mentionTexts: ['掌柜抬头看了林舟一眼。'],
    })
    expect(strictTargetIdResult.map(item => item.characterId)).toEqual(['c-hero'])

    const primaryAliasCollision: SelectableCharacter[] = [
      { characterId: 'c-primary-aqing', name: '阿青', contextInclusion: 'on_mention' },
      { characterId: 'c-alias-aqing', name: '沈青锋', aliases: ['阿青'], contextInclusion: 'on_mention' },
    ]
    expect(selectActiveCast({
      entries: primaryAliasCollision,
      explicitNames: [],
      mentionTexts: ['阿青从石阶走来。'],
    })).toEqual([])
    expect(selectActiveCast({
      entries: primaryAliasCollision,
      explicitNames: [],
      mentionTexts: ['阿青从石阶走来。'],
      previousEndingText: '阿青独自离开渡口。',
    })).toEqual([])
    expect(selectActiveCast({
      entries: primaryAliasCollision,
      explicitNames: [],
      mentionTexts: ['阿青从石阶走来。'],
      previousEndingText: '沈青锋独自离开渡口。',
    }).map(item => item.characterId)).toEqual(['c-alias-aqing'])
  })

  it('仅修改主名大小写后，显式点名旧拼写仍能选中该角色且归属索引不重复判歧义', () => {
    const renamed: SelectableCharacter[] = [
      { characterId: 'c-alice', name: 'ALICE', contextInclusion: 'on_mention' },
      { characterId: 'c-bob', name: 'Bob', contextInclusion: 'on_mention' },
    ]
    const historicalAliases = [
      { characterId: 'c-alice', name: 'Alice', sourceKey: 'primary', validThrough: 1 },
    ]

    expect(selectActiveCast({
      entries: renamed,
      explicitNames: ['Alice'],
      historicalAliases,
    }).map(item => item.characterId)).toEqual(['c-alice'])

    expect(selectActiveCast({
      entries: renamed,
      explicitNames: [],
      povCharacterName: 'Alice',
      historicalAliases,
    }).map(item => item.characterId)).toEqual(['c-alice'])

    expect(selectActiveCast({
      entries: renamed,
      explicitNames: [],
      mentionTexts: ['Alice opened the locked gate.'],
      historicalAliases,
    }).map(item => item.characterId)).toEqual(['c-alice'])
  })

  it('多个泛称组按同一消歧前快照计分，不因名册顺序把平手变成误选', () => {
    const linZhou: SelectableCharacter = { characterId: 'c-lin', name: '林舟', contextInclusion: 'on_mention' }
    const charA: SelectableCharacter = {
      characterId: 'c-a',
      name: '钱掌柜',
      aliases: ['掌柜', '老板'],
      contextInclusion: 'on_mention',
      relationships: [{ targetCharacterId: 'c-lin', target: '林舟' }],
    }
    const charB: SelectableCharacter = {
      characterId: 'c-b',
      name: '赵掌柜',
      aliases: ['掌柜'],
      contextInclusion: 'on_mention',
    }
    const charC: SelectableCharacter = {
      characterId: 'c-c',
      name: '孙老板',
      aliases: ['老板'],
      contextInclusion: 'on_mention',
      relationships: [{ targetCharacterId: 'c-lin', target: '林舟' }],
    }

    const forward = selectActiveCast({
      entries: [linZhou, charA, charB, charC],
      explicitNames: ['林舟'],
      mentionTexts: ['掌柜和老板正在等林舟。'],
    })
    const reversed = selectActiveCast({
      entries: [linZhou, charC, charB, charA],
      explicitNames: ['林舟'],
      mentionTexts: ['掌柜和老板正在等林舟。'],
    })

    expect(forward.map(item => item.characterId)).toEqual(['c-lin', 'c-a'])
    expect(reversed.map(item => item.characterId)).toEqual(['c-lin', 'c-a'])
  })
})
