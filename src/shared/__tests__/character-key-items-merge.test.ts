import { describe, expect, it } from 'vitest'
import {
  applyKeyItemsDelta,
  applyKeyItemsDeltaDetailed,
  CHARACTER_KEY_ITEMS_MAX_CHARS,
  extractRecentlyChangedItemNames,
  FinalizedKeyItemFieldError,
  FinalizedKeyItemSeparatorError,
  KEY_ITEM_DELTA_OPS,
  parseKeyItemsDelta,
  parseQuantityDetail,
  selectKeyItemsForPrompt,
  summarizeLostKeyItemsBeforeChapter,
} from '../character-key-items-merge'

describe('character-key-items-merge', () => {
  it('确定性合并 acquire/update/consume/remove 并保留未提及物品', () => {
    const merged = applyKeyItemsDelta('青霜剑、碎玉佩、银两（50两）、回春丹（2颗）', [
      { op: 'update', item: '银两', detail: '30两' },
      { op: 'acquire', item: '铜钥匙' },
      { op: 'consume', item: '回春丹' },
      { op: 'remove', item: '碎玉佩' },
    ])
    expect(merged).toBe('青霜剑、银两（30两）、铜钥匙')
  })

  it('空基线或占位词基线新增物品时不残留占位词', () => {
    expect(applyKeyItemsDelta('暂无', [{ op: 'acquire', item: '铜钥匙', detail: '刻字' }])).toBe('铜钥匙（刻字）')
    expect(applyKeyItemsDelta('', [{ op: 'acquire', item: 'Brass Key', detail: 'engraved' }])).toBe('Brass Key (engraved)')
  })

  it('解析并校验 keyItemsDelta，非法 op 或空 item 报错', () => {
    expect(parseKeyItemsDelta(undefined)).toBeUndefined()
    expect(parseKeyItemsDelta([])).toBeUndefined()
    expect(parseKeyItemsDelta([{ op: 'acquire', item: ' 铜钥匙 ', detail: ' 刻字 ' }]))
      .toEqual([{ op: 'acquire', item: '铜钥匙', detail: '刻字' }])
    expect(parseKeyItemsDelta([{ op: 'drop', item: '铜钥匙' }])).toEqual([{ op: 'remove', item: '铜钥匙' }])
    expect(() => parseKeyItemsDelta([{ op: 'steal', item: '铜钥匙' }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '   ' }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
  })

  it('首条定稿更新的分隔符错误带道具位置，省略更新下标时仍抛普通错误', () => {
    const items = [{ op: 'acquire', item: '玉佩' }, { op: 'acquire', item: '钥匙、地图' }]
    expect(() => parseKeyItemsDelta(items, 0)).toThrow(expect.objectContaining({
      constructor: FinalizedKeyItemSeparatorError, updateIndex: 0, itemIndex: 1, separator: '、',
    }))
    expect(() => parseKeyItemsDelta(items)).toThrow(expect.objectContaining({
      constructor: Error, message: 'FINALIZED_CHARACTER_FIELD_INVALID',
    }))
  })

  it('持久化合并不截断物品标识，超 400 字后新增并再次移除仍可精确命中', () => {
    const longBaseline = 'x'.repeat(CHARACTER_KEY_ITEMS_MAX_CHARS - 5)
    const acquired = applyKeyItemsDelta(longBaseline, [{ op: 'acquire', item: 'ring' }])
    expect(acquired).toBe(`${longBaseline}, ring`)
    expect(acquired).not.toContain('…')

    const removed = applyKeyItemsDelta(acquired, [{ op: 'remove', item: 'ring' }])
    expect(removed).toBe(longBaseline)
  })

  it('物品名包含括号或逗号时 acquire 后 remove 与 update 可精确往返不残留', () => {
    const withParens = applyKeyItemsDelta('', [{ op: 'acquire', item: 'Ring (Gold)' }])
    expect(withParens).toBe('"Ring (Gold)"')
    expect(applyKeyItemsDelta(withParens, [{ op: 'remove', item: 'Ring (Gold)' }])).toBe('')

    const withParensThenPlain = applyKeyItemsDelta(withParens, [{ op: 'acquire', item: 'Ring' }])
    expect(applyKeyItemsDelta(withParensThenPlain, [{ op: 'remove', item: 'Ring (Gold)' }])).toBe('Ring')

    const withParensThenZh = applyKeyItemsDelta(withParens, [{ op: 'acquire', item: '铜钥匙' }])
    expect(applyKeyItemsDelta(withParensThenZh, [{ op: 'remove', item: 'Ring (Gold)' }])).toBe('铜钥匙')

    const tightParens = applyKeyItemsDelta('', [{ op: 'acquire', item: 'Ring(Gold)' }])
    const tightParensThenTorch = applyKeyItemsDelta(tightParens, [{ op: 'acquire', item: 'Torch' }])
    expect(applyKeyItemsDelta(tightParensThenTorch, [{ op: 'remove', item: 'Ring(Gold)' }])).toBe('Torch')

    const updatedParens = applyKeyItemsDelta(withParens, [{ op: 'update', item: 'Ring (Gold)', detail: 'cracked' }])
    expect(updatedParens).toBe('"Ring (Gold)" (cracked)')
    expect(applyKeyItemsDelta(updatedParens, [{ op: 'remove', item: 'Ring (Gold)' }])).toBe('')

    expect(applyKeyItemsDelta('长剑（受损）、铜钥匙', [{ op: 'remove', item: '长剑（受损）' }])).toBe('铜钥匙')
    expect(applyKeyItemsDelta('长剑（受损）、铜钥匙', [{ op: 'remove', item: '长剑 (受损)' }])).toBe('铜钥匙')

    const withComma = applyKeyItemsDelta('', [{ op: 'acquire', item: 'Blade, ancient' }])
    expect(applyKeyItemsDelta(withComma, [{ op: 'remove', item: 'Blade, ancient' }])).toBe('')

    const withCommaAndTorch = applyKeyItemsDelta('Torch', [{ op: 'acquire', item: 'Blade, ancient' }])
    const updatedComma = applyKeyItemsDelta(withCommaAndTorch, [{ op: 'update', item: 'Blade, ancient', detail: 'sharp' }])
    expect(applyKeyItemsDelta(updatedComma, [{ op: 'remove', item: 'Blade, ancient' }])).toBe('Torch')
  })

  it('带引号的括号字面量与同名带括号详情物品并存时不互相覆写，且旧无引号括号与嵌套括号详情可准确移除', () => {
    const step1 = applyKeyItemsDelta('', [{ op: 'acquire', item: 'Ring (Gold)' }])
    const step2 = applyKeyItemsDelta(step1, [{ op: 'acquire', item: 'Ring', detail: 'Gold' }])
    const step3 = applyKeyItemsDelta(step2, [{ op: 'acquire', item: '铜钥匙' }])
    expect(applyKeyItemsDelta(step3, [{ op: 'remove', item: 'Ring (Gold)' }])).toBe('Ring（Gold）、铜钥匙')

    const legacyEnglish = applyKeyItemsDelta('Ring(Gold), Torch', [{ op: 'acquire', item: 'Map' }])
    expect(applyKeyItemsDelta(legacyEnglish, [{ op: 'remove', item: 'Ring(Gold)' }])).toBe('Torch, Map')
    expect(applyKeyItemsDelta('长剑(受损)、铜钥匙', [{ op: 'remove', item: '长剑（受损）' }])).toBe('铜钥匙')
    expect(applyKeyItemsDelta('长剑（受损）、铜钥匙', [{ op: 'remove', item: '长剑(受损)' }])).toBe('铜钥匙')

    expect(applyKeyItemsDelta('Ring (a(b)), Torch', [{ op: 'remove', item: 'Ring' }])).toBe('Torch')
    expect(applyKeyItemsDelta('铜钥匙（a(b)）、玉佩', [{ op: 'remove', item: '铜钥匙' }])).toBe('玉佩')
  })

  it('先 acquire 无引号带详情物品再 acquire 同形括号字面量时保留两者而不覆写', () => {
    const step1 = applyKeyItemsDelta('', [{ op: 'acquire', item: 'Ring', detail: 'Gold' }])
    expect(step1).toBe('Ring (Gold)')
    expect(applyKeyItemsDelta(step1, [{ op: 'acquire', item: 'Ring (Gold)' }])).toBe('Ring (Gold), "Ring (Gold)"')
    expect(applyKeyItemsDelta('', [
      { op: 'acquire', item: 'Ring', detail: 'Gold' },
      { op: 'acquire', item: 'Ring (Gold)' },
    ])).toBe('Ring (Gold), "Ring (Gold)"')
  })

  it('基线含同名前缀不同括号详情或引号与非引号同形项时，无关增量不折叠基线', () => {
    expect(applyKeyItemsDelta('Ring (Gold), Ring (Silver), Torch', [
      { op: 'acquire', item: 'Map' },
    ])).toBe('Ring (Gold), Ring (Silver), Torch, Map')

    expect(applyKeyItemsDelta('"Ring (Gold)", Ring (Gold)', [
      { op: 'acquire', item: 'Map' },
    ])).toBe('"Ring (Gold)", Ring (Gold), Map')
  })

  it('update 命中无引号括号旧项时保留基础物品名与 key，不套引号且后续可按基础名 remove', () => {
    const updated = applyKeyItemsDelta('长剑（受损）、玉佩', [
      { op: 'update', item: '长剑（受损）', detail: '已修复' },
    ])
    expect(updated).toBe('长剑（已修复）、玉佩')
    expect(applyKeyItemsDelta(updated, [{ op: 'remove', item: '长剑' }])).toBe('玉佩')

    const clearedDetail = applyKeyItemsDelta('长剑（受损）、玉佩', [
      { op: 'update', item: '长剑（受损）' },
    ])
    expect(clearedDetail).toBe('长剑、玉佩')
    expect(applyKeyItemsDelta(clearedDetail, [{ op: 'remove', item: '长剑' }])).toBe('玉佩')
  })

  it('同批 update 命中旧括号原名后，后续继续引用旧括号原名的 remove、consume 与重复 update 仍命中同一物品', () => {
    expect(applyKeyItemsDelta('长剑（受损）', [
      { op: 'update', item: '长剑（受损）', detail: '已修复' },
      { op: 'remove', item: '长剑（受损）' },
    ])).toBe('')

    expect(applyKeyItemsDelta('长剑（受损）、玉佩', [
      { op: 'update', item: '长剑（受损）', detail: '已修复' },
      { op: 'consume', item: '长剑（受损）' },
    ])).toBe('玉佩')

    expect(applyKeyItemsDelta('长剑（受损）、玉佩', [
      { op: 'update', item: '长剑（受损）', detail: '已修复' },
      { op: 'update', item: '长剑（受损）', detail: '铭文强化' },
    ])).toBe('长剑（铭文强化）、玉佩')
  })

  it('update 命中不存在的物品时绝不凭空新增，并返回 unmatchedUpdates 记录', () => {
    const detailed = applyKeyItemsDeltaDetailed('银票（100两）、匕首', [
      { op: 'update', item: '令牌', detail: '青铜' },
    ])
    expect(detailed.value).toBe('银票（100两）、匕首')
    expect(detailed.unmatchedUpdates).toEqual([
      {
        delta: { op: 'update', item: '令牌', detail: '青铜' },
        reason: 'not-owned',
      },
    ])
    expect(applyKeyItemsDelta('', [{ op: 'update', item: '青铜令牌', detail: '刻字' }])).toBe('')
  })

  it('确定性数值增减与余额算术（含遗留字符串解析、纠偏模型错算与定性物品兼容）', () => {
    const ch1 = applyKeyItemsDelta('', [
      { op: 'acquire', item: '银票', quantity: 100, unit: '两' },
      { op: 'acquire', item: '青铜匕首' },
      { op: 'acquire', item: '法力', detail: '筑基中期' },
    ])
    expect(ch1).toBe('银票（100两）、青铜匕首、法力（筑基中期）')

    const ch2 = applyKeyItemsDelta(ch1, [
      { op: 'update', item: '银票', delta: -20, detail: '90两' },
    ])
    expect(ch2).toBe('银票（80两）、青铜匕首、法力（筑基中期）')

    const ch3 = applyKeyItemsDelta(ch2, [
      { op: 'update', item: '银票', delta: 50 },
    ])
    expect(ch3).toBe('银票（130两）、青铜匕首、法力（筑基中期）')

    const ch4 = applyKeyItemsDelta(ch3, [
      { op: 'update', item: '银票', delta: 20 },
    ])
    expect(ch4).toBe('银票（150两）、青铜匕首、法力（筑基中期）')

    const replayedCh2 = applyKeyItemsDelta(ch1, [{ op: 'update', item: '银票', delta: -10 }])
    const replayedCh3 = applyKeyItemsDelta(replayedCh2, [{ op: 'update', item: '银票', delta: 50 }])
    const replayedCh4 = applyKeyItemsDelta(replayedCh3, [{ op: 'update', item: '银票', delta: 20 }])
    expect(replayedCh4).toBe('银票（160两）、青铜匕首、法力（筑基中期）')

    expect(applyKeyItemsDelta('Gold Coins (100 coins)', [
      { op: 'update', item: 'Gold Coins', delta: -25 },
    ])).toBe('Gold Coins (75 coins)')

    expect(applyKeyItemsDelta('回春丹（3颗）', [
      { op: 'consume', item: '回春丹', delta: -1 },
    ])).toBe('回春丹（2颗）')

    expect(applyKeyItemsDelta('回春丹（2颗）', [
      { op: 'consume', item: '回春丹', delta: -2 },
    ])).toBe('')

    expect(parseKeyItemsDelta([
      { op: 'acquire', item: '银票', quantity: 100, unit: '两' },
      { op: 'update', item: '银票', delta: -20 },
    ])).toEqual([
      { op: 'acquire', item: '银票', quantity: 100, unit: '两' },
      { op: 'update', item: '银票', delta: -20 },
    ])
    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '银票', quantity: -5 }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'update', item: '银票', delta: Number.NaN }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
  })

  it('selectKeyItemsForPrompt 在长清单超预算时优先保留本章提及、固定关注与尾部新近变化物品', () => {
    const oldItems = Array.from({ length: 45 }, (_, index) => `旧法器${index + 1}号（玄铁雕纹第${index + 1}式普通随身旧藏）`)
    const inventory = [...oldItems, '密室铜钥匙（刻有潮汐铭文）', '北塔通行令（守塔人签发）'].join('、')
    expect([...inventory].length).toBeGreaterThan(CHARACTER_KEY_ITEMS_MAX_CHARS)

    const selected = selectKeyItemsForPrompt(inventory, {
      maxChars: 160,
      mentionTexts: ['林舟掏出密室铜钥匙尝试开启暗门。'],
      recentlyChangedItems: ['北塔通行令'],
      pinnedItems: ['旧法器2号'],
      language: 'zh-CN',
    })
    expect([...selected].length).toBeLessThanOrEqual(160)
    expect(selected).toContain('旧法器2号')
    expect(selected).toContain('密室铜钥匙')
    expect(selected).toContain('北塔通行令')
    expect(selected).toContain('已省略')
  })

  it('防止 unit 或 detail 中的分隔符与未闭合括号在 update 或 acquire 中伪造新物品', () => {
    expect(applyKeyItemsDelta('银（2两）', [
      { op: 'update', item: '银', unit: '两）、宝剑（新' },
    ])).toBe('银（2两）')

    expect(applyKeyItemsDelta('银（2两）', [
      { op: 'update', item: '银', delta: 1, unit: '两）、宝剑（新' },
    ])).toBe('银（2两）')

    expect(applyKeyItemsDelta('', [
      { op: 'acquire', item: '银', quantity: 2, unit: '两）、宝剑（新' },
    ])).toBe('')

    const detailInjection = applyKeyItemsDelta('银（2两）', [
      { op: 'update', item: '银', detail: '2两）、宝剑（新' },
    ])
    expect(detailInjection).toBe('银（2两、宝剑新）')
    expect(applyKeyItemsDelta(detailInjection, [{ op: 'remove', item: '宝剑' }])).toBe(detailInjection)
    expect(applyKeyItemsDelta(detailInjection, [{ op: 'remove', item: '银' }])).toBe('')

    expect(() => parseKeyItemsDelta([
      { op: 'update', item: '银', unit: '两）、宝剑（新' },
    ])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([
      { op: 'acquire', item: '银、宝剑' },
    ])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
  })

  it('校验单位一致、千分位与括号备注解析、定性基线保护及定点有界算术安全', () => {
    expect(applyKeyItemsDelta('银票（100两）', [
      { op: 'update', item: '银票', delta: -1, unit: '钱' },
    ])).toBe('银票（100两）')
    expect(applyKeyItemsDelta('银票（100两）', [
      { op: 'consume', item: '银票', delta: -1, unit: '钱' },
    ])).toBe('银票（100两）')
    expect(applyKeyItemsDelta('银票（100两）', [
      { op: 'acquire', item: '银票', quantity: 1, unit: '钱' },
    ])).toBe('银票（100两）')

    expect(applyKeyItemsDelta('银票（若干两）', [
      { op: 'consume', item: '银票', delta: -1, unit: '两' },
    ])).toBe('银票（若干两）')
    expect(applyKeyItemsDelta('银票（若干两）', [
      { op: 'update', item: '银票', delta: -1, unit: '两' },
    ])).toBe('银票（若干两）')
    expect(applyKeyItemsDelta('法力（筑基中期）', [
      { op: 'update', item: '法力', delta: -10 },
    ])).toBe('法力（筑基中期）')
    expect(applyKeyItemsDelta('法力（筑基中期）', [
      { op: 'acquire', item: '法力', quantity: 5 },
    ])).toBe('法力（筑基中期）')
    expect(applyKeyItemsDelta('银票（若干两）', [
      { op: 'consume', item: '银票' },
    ])).toBe('')

    expect(parseQuantityDetail('1,000两')).toEqual({ quantity: 1000, unit: '两' })
    expect(parseQuantityDetail('3颗（上品）')).toEqual({ quantity: 3, unit: '颗', note: '上品' })
    expect(applyKeyItemsDelta('银票（1,000两）', [
      { op: 'update', item: '银票', delta: -10, unit: '两' },
    ])).toBe('银票（990两）')
    expect(applyKeyItemsDelta('回春丹（3颗（上品））', [
      { op: 'consume', item: '回春丹', delta: -1, unit: '颗' },
    ])).toBe('回春丹（2颗，上品）')

    expect(applyKeyItemsDelta('', [{ op: 'acquire', item: '银票', delta: -5 }])).toBe('')
    expect(applyKeyItemsDelta('', [{ op: 'acquire', item: '银票', quantity: 0, unit: '两' }])).toBe('')
    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '银票', delta: -5 }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '银票', quantity: 0 }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')

    expect(applyKeyItemsDelta('银票（100两）', [
      { op: 'update', item: '银票', delta: 1e308 },
    ])).toBe('银票（100两）')
    expect(() => parseKeyItemsDelta([{ op: 'update', item: '银票', delta: 1e308 }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'update', item: '银票', delta: 1e-9 }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')

    expect(applyKeyItemsDelta('灵砂（0.1两）', [
      { op: 'update', item: '灵砂', delta: 0.2 },
    ])).toBe('灵砂（0.3两）')
    expect(applyKeyItemsDelta('灵砂（0.3两）', [
      { op: 'update', item: '灵砂', delta: -0.1 },
    ])).toBe('灵砂（0.2两）')

    expect(applyKeyItemsDelta('银票（100两）', [
      { op: 'update', item: '银票', delta: -150 },
    ])).toBe('银票（0两）')

    expect(() => parseKeyItemsDelta([{ op: 'update', item: '灵砂', delta: 0.0000006 }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '灵砂', quantity: 0.0000006 }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(applyKeyItemsDelta('灵砂（1两）', [{ op: 'update', item: '灵砂', delta: 0.0000006 }])).toBe('灵砂（1两）')
    expect(parseQuantityDetail('0.0000006两')).toBeNull()
    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '银票', quantity: 1_000_000_001 }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')

    const maxMinusMicro = applyKeyItemsDelta('银票（1000000000两）', [
      { op: 'update', item: '银票', delta: -0.000001 },
    ])
    expect(maxMinusMicro).toBe('银票（999999999.999999两）')
    expect(applyKeyItemsDelta(maxMinusMicro, [
      { op: 'update', item: '银票', delta: 0.000001 },
    ])).toBe('银票（1000000000两）')

    expect(() => parseKeyItemsDelta([
      { op: 'acquire', item: '银票', quantity: 1, unit: '0两' },
    ])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([
      { op: 'acquire', item: '银票', quantity: 1, unit: '.两' },
    ])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([
      { op: 'acquire', item: '银票', quantity: 1, unit: '+两' },
    ])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([
      { op: 'acquire', item: '银票', quantity: 1, unit: '两、克' },
    ])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(applyKeyItemsDelta('', [
      { op: 'acquire', item: '银票', quantity: 1, unit: '0两' },
    ])).toBe('')

    expect(applyKeyItemsDelta('银票（100两）', [
      { op: 'consume', item: '银票', unit: '克' },
    ])).toBe('银票（100两）')
    expect(applyKeyItemsDelta('银票（100两）', [
      { op: 'consume', item: '银票', unit: '两' },
    ])).toBe('')
    expect(applyKeyItemsDelta('银票（若干两）', [
      { op: 'update', item: '银票', quantity: 2, unit: '两' },
    ])).toBe('银票（若干两）')
  })

  it('summarizeLostKeyItemsBeforeChapter 不会对从未持有物品伪造已失去记录，且对齐 adopted 与 legacy 可见性', () => {
    const neverOwnedLost = summarizeLostKeyItemsBeforeChapter([
      {
        effectiveChapter: 1,
        seq: 1,
        value: '青霜剑',
        provenance: { kind: 'derived', source: { chapterNumber: 1 } },
        keyItemsDelta: [{ op: 'acquire', item: '青霜剑' }],
      },
      {
        effectiveChapter: 2,
        seq: 2,
        value: '青霜剑',
        provenance: { kind: 'derived', source: { chapterNumber: 2 } },
        keyItemsDelta: [{ op: 'remove', item: '从未拥有的密室钥匙' }],
        quote: { text: '林舟翻遍袖口也没找到钥匙。' },
      },
    ], 5)
    expect(neverOwnedLost).toEqual([])

    const adoptedNotYetVisible = summarizeLostKeyItemsBeforeChapter([
      {
        effectiveChapter: 1,
        seq: 1,
        value: '铜钥匙',
        provenance: { kind: 'derived', source: { chapterNumber: 1 } },
        keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
      },
      {
        effectiveChapter: 2,
        seq: 2,
        value: '',
        provenance: { kind: 'derived', source: { chapterNumber: 2 } },
        keyItemsDelta: [{ op: 'remove', item: '铜钥匙' }],
      },
      {
        effectiveChapter: 3,
        seq: 3,
        value: '铜钥匙',
        provenance: { kind: 'adopted', source: { chapterNumber: 3 } },
      },
    ], 3)
    expect(adoptedNotYetVisible).toEqual([{ item: '铜钥匙', chapter: 2, op: 'remove' }])

    const legacyDoesNotResurrectAndShiftLostChapter = summarizeLostKeyItemsBeforeChapter([
      {
        effectiveChapter: 1,
        seq: 1,
        value: '铜钥匙',
        provenance: { kind: 'derived', source: { chapterNumber: 1 } },
        keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
      },
      {
        effectiveChapter: 2,
        seq: 2,
        value: '',
        provenance: { kind: 'derived', source: { chapterNumber: 2 } },
        keyItemsDelta: [{ op: 'remove', item: '铜钥匙' }],
      },
      {
        effectiveChapter: 3,
        seq: 3,
        value: '铜钥匙',
        provenance: { kind: 'legacy' },
      },
      {
        effectiveChapter: 4,
        seq: 4,
        value: '',
        provenance: { kind: 'derived', source: { chapterNumber: 4 } },
        keyItemsDelta: [{ op: 'remove', item: '铜钥匙' }],
      },
    ], 5)
    expect(legacyDoesNotResurrectAndShiftLostChapter).toEqual([{ item: '铜钥匙', chapter: 2, op: 'remove' }])
  })

  it('统一单位语法支持多词英文单位完整往返且拒绝含备注分隔符的非法单位', () => {
    const acquired = applyKeyItemsDelta('', [
      { op: 'acquire', item: 'Mana', quantity: 100, unit: 'spirit energy points' },
    ])
    expect(acquired).toBe('Mana (100 spirit energy points)')

    const updated = applyKeyItemsDelta(acquired, [
      { op: 'update', item: 'Mana', delta: -20 },
    ])
    expect(updated).toBe('Mana (80 spirit energy points)')

    const consumed = applyKeyItemsDelta(updated, [
      { op: 'consume', item: 'Mana', delta: -30 },
    ])
    expect(consumed).toBe('Mana (50 spirit energy points)')

    const reacquired = applyKeyItemsDelta(consumed, [
      { op: 'acquire', item: 'Mana', quantity: 15, unit: 'spirit   energy   points' },
    ])
    expect(reacquired).toBe('Mana (65 spirit energy points)')

    expect(parseQuantityDetail('80 spirit energy points, steady')).toEqual({
      quantity: 80,
      unit: 'spirit energy points',
      note: 'steady',
    })
    expect(() => parseKeyItemsDelta([
      { op: 'acquire', item: 'Mana', quantity: 10, unit: 'pts:bad' },
    ])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([
      { op: 'acquire', item: 'Mana', quantity: 10, unit: 'pts-bad' },
    ])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([
      { op: 'acquire', item: 'Mana', quantity: 10, unit: 'pts(bad' },
    ])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
  })

  it('extractRecentlyChangedItemNames 将部分消耗且仍持有的资源纳入近期变化优先级，并排除已耗尽或移除项', () => {
    const recent = extractRecentlyChangedItemNames([
      {
        effectiveChapter: 1,
        seq: 1,
        value: '回春丹（3颗）、火折子、铁剑',
        keyItemsDelta: [{ op: 'acquire', item: '铁剑' }],
      },
      {
        effectiveChapter: 2,
        seq: 2,
        value: '回春丹（2颗）、铁剑',
        keyItemsDelta: [
          { op: 'consume', item: '回春丹', delta: -1 },
          { op: 'consume', item: '火折子' },
        ],
      },
      {
        effectiveChapter: 3,
        seq: 3,
        value: '回春丹（2颗）、铁剑',
        keyItemsDelta: [
          { op: 'consume', item: '止血散', delta: -2 },
          { op: 'remove', item: '木盾' },
        ],
      },
    ])
    expect(recent).toEqual(['回春丹', '铁剑'])

    const oldItems = Array.from({ length: 40 }, (_, index) => `旧器物${index + 1}号（普通随身旧藏第${index + 1}件）`)
    const inventory = ['回春丹（2颗）', ...oldItems].join('、')
    const selected = selectKeyItemsForPrompt(inventory, {
      maxChars: 120,
      recentlyChangedItems: recent,
      language: 'zh-CN',
    })
    expect(selected).toContain('回春丹（2颗）')
  })

  it('summarizeLostKeyItemsBeforeChapter 按两阶段查找区分同形带引号项，并先推进 update 再匹配后续 remove 或 consume', () => {
    const quotedVsUnquoted = summarizeLostKeyItemsBeforeChapter([
      {
        effectiveChapter: 1,
        seq: 1,
        value: 'Ring (Gold), "Ring (Gold)"',
        provenance: { kind: 'author' },
      },
      {
        effectiveChapter: 2,
        seq: 2,
        value: 'Ring (Gold)',
        provenance: { kind: 'derived', source: { chapterNumber: 2 } },
        keyItemsDelta: [{ op: 'remove', item: 'Ring (Gold)' }],
        quote: { text: 'She dropped the literal Ring (Gold).' },
      },
    ], 5)
    expect(quotedVsUnquoted).toEqual([
      { item: 'Ring (Gold)', chapter: 2, op: 'remove', quote: 'She dropped the literal Ring (Gold).' },
    ])

    const updateThenRemoveNewName = summarizeLostKeyItemsBeforeChapter([
      {
        effectiveChapter: 1,
        seq: 1,
        value: '长剑（受损）',
        provenance: { kind: 'author' },
      },
      {
        effectiveChapter: 2,
        seq: 2,
        value: '',
        provenance: { kind: 'derived', source: { chapterNumber: 2 } },
        keyItemsDelta: [
          { op: 'update', item: '长剑（受损）', detail: '已修复' },
          { op: 'remove', item: '长剑（已修复）' },
        ],
        quote: { text: '林舟修好长剑后将其赠予守塔人。' },
      },
    ], 5)
    expect(updateThenRemoveNewName).toEqual([
      { item: '长剑', chapter: 2, op: 'remove', quote: '林舟修好长剑后将其赠予守塔人。' },
    ])

    const updateThenRemoveLegacyName = summarizeLostKeyItemsBeforeChapter([
      {
        effectiveChapter: 1,
        seq: 1,
        value: '长剑（受损）',
        provenance: { kind: 'author' },
      },
      {
        effectiveChapter: 2,
        seq: 2,
        value: '',
        provenance: { kind: 'derived', source: { chapterNumber: 2 } },
        keyItemsDelta: [
          { op: 'update', item: '长剑（受损）', detail: '已修复' },
          { op: 'remove', item: '长剑（受损）' },
        ],
      },
    ], 5)
    expect(updateThenRemoveLegacyName).toEqual([
      { item: '长剑', chapter: 2, op: 'remove' },
    ])

    const updateThenConsumeToZero = summarizeLostKeyItemsBeforeChapter([
      {
        effectiveChapter: 1,
        seq: 1,
        value: '银票（100两）',
        provenance: { kind: 'author' },
      },
      {
        effectiveChapter: 2,
        seq: 2,
        value: '',
        provenance: { kind: 'derived', source: { chapterNumber: 2 } },
        keyItemsDelta: [
          { op: 'update', item: '银票', delta: -40 },
          { op: 'consume', item: '银票', delta: -60 },
        ],
      },
    ], 5)
    expect(updateThenConsumeToZero).toEqual([
      { item: '银票', chapter: 2, op: 'consume' },
    ])
  })

  it('selectKeyItemsForPrompt 在预算截断前保留换行分隔并召回被提及或置顶的末尾物品', () => {
    const rawNewlineInventory = [
      ...Array.from({ length: 60 }, (_, index) => `OldItem${index + 1}`),
      'Brass Key',
    ].join('\n')

    const selected = selectKeyItemsForPrompt(rawNewlineInventory, {
      language: 'en-US',
      maxChars: 120,
      mentionTexts: ['She unlocked the cellar with the Brass Key.'],
    })

    expect(selected).toContain('Brass Key')

    expect(selectKeyItemsForPrompt('OldItem1\nBrass Key', {
      language: 'en-US',
      maxChars: 120,
    })).toBe('OldItem1, Brass Key')
    expect(selectKeyItemsForPrompt('青铜钥匙\n银票（10两）', {
      language: 'zh-CN',
      maxChars: 120,
    })).toBe('青铜钥匙、银票（10两）')
  })

  it('consume 无显式数量时拒收带单位数字 detail 并保留 legacySealedReplay 兼容，同时覆盖 op 派生与千分位数值解析', () => {
    for (const detail of ['2颗', '-2颗', '1,000两', '2 pills', '-1,000']) {
      let caught: unknown
      try {
        parseKeyItemsDelta([{ op: 'consume', item: '回春丹', detail }], 0)
      } catch (error) {
        caught = error
      }
      expect(caught, detail).toBeInstanceOf(FinalizedKeyItemFieldError)
      expect(caught, detail).toMatchObject({
        updateIndex: 0,
        itemIndex: 0,
        field: 'keyItemsDelta[0].detail',
        detail: 'consume numeric detail requires explicit quantity or delta',
      })
    }
    expect(parseKeyItemsDelta([{ op: 'consume', item: '回春丹', detail: '2颗' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'consume', item: '回春丹', detail: '2颗' }])
    expect(parseKeyItemsDelta([{ op: 'consume', item: '回春丹', delta: -2, detail: '2颗' }], 0))
      .toEqual([{ op: 'consume', item: '回春丹', delta: -2, detail: '2颗' }])
    expect(parseKeyItemsDelta([{ op: 'consume', item: '回春丹', detail: '全部耗尽' }], 0))
      .toEqual([{ op: 'consume', item: '回春丹', detail: '全部耗尽' }])

    for (const op of KEY_ITEM_DELTA_OPS) {
      expect(parseKeyItemsDelta([{ op, item: '铜钥匙' }])).toEqual([{ op, item: '铜钥匙' }])
    }
    for (const [alias, expected] of [['add', 'acquire'], ['gain', 'acquire'], ['lose', 'remove'], ['drop', 'remove']] as const) {
      expect(parseKeyItemsDelta([{ op: alias, item: '铜钥匙' }])).toEqual([{ op: expected, item: '铜钥匙' }])
    }

    for (const [raw, expected] of [['1,000', 1000], ['  -1,250.5  ', -1250.5], ['+1,000,000', 1_000_000], ['1,000,000,000', 1_000_000_000]] as const) {
      expect(parseKeyItemsDelta([{ op: 'update', item: '银票', delta: raw }], 0), raw)
        .toEqual([{ op: 'update', item: '银票', delta: expected }])
    }
    for (const raw of ['1,2,3', '10,00', ',100', '1,000,', '1,000,000,001', '1,000.0000006', '   ']) {
      expect(() => parseKeyItemsDelta([{ op: 'update', item: '银票', delta: raw }], 0), raw)
        .toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    }
  })

  it('consume 无显式数量时拒收带数字括号附注的 unit 防止误删库存，并保留 legacySealedReplay 与定性附注兼容', () => {
    for (const unit of ['颗（2）', '颗（2颗）', '颗(-2)', '两（1,000）']) {
      let caught: unknown
      try {
        parseKeyItemsDelta([{ op: 'consume', item: '回春丹', unit }], 0)
      } catch (error) {
        caught = error
      }
      expect(caught, unit).toBeInstanceOf(FinalizedKeyItemFieldError)
      expect(caught, unit).toMatchObject({
        updateIndex: 0,
        itemIndex: 0,
        field: 'keyItemsDelta[0].unit',
        detail: 'consume numeric detail requires explicit quantity or delta',
      })
    }
    expect(applyKeyItemsDelta('回春丹（10颗）', [{ op: 'consume', item: '回春丹', unit: '颗（2）' }]))
      .toBe('回春丹（10颗）')
    const explicitDelta = parseKeyItemsDelta([{ op: 'consume', item: '回春丹', delta: -2, unit: '颗（2）' }], 0)!
    expect(applyKeyItemsDelta('回春丹（10颗）', explicitDelta)).toBe('回春丹（8颗，(2)）')
    expect(parseKeyItemsDelta([{ op: 'consume', item: '回春丹', unit: '颗（2）' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'consume', item: '回春丹', unit: '颗', detail: '(2)' }])
    expect(parseKeyItemsDelta([{ op: 'consume', item: '回春丹', unit: '颗（上品）' }], 0))
      .toEqual([{ op: 'consume', item: '回春丹', unit: '颗', detail: '上品' }])
  })

  it('remove/lose/drop 携带 quantity 或 delta、未知非空数量键及纯括号数字 detail/unit 一律拒收并保留 legacySealedReplay 兼容', () => {
    for (const entry of [
      { op: 'remove', item: 'coins', quantity: 2 },
      { op: 'remove', item: 'coins', quantity: '2' },
      { op: 'remove', item: 'coins', delta: -2 },
      { op: 'lose', item: 'coins', quantity: 2 },
      { op: 'drop', item: 'coins', delta: -2 },
      { op: 'LOSE', item: 'coins', quantity: '2' },
    ]) {
      let caught: unknown
      try {
        parseKeyItemsDelta([entry], 0)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(FinalizedKeyItemFieldError)
      expect(caught).toMatchObject({
        updateIndex: 0,
        itemIndex: 0,
        field: 'keyItemsDelta[0].op',
        detail: 'remove/lose/drop cannot carry quantity or delta; use consume instead',
      })
    }
    expect(parseKeyItemsDelta([{ op: 'lose', item: 'coins' }], 0)).toEqual([{ op: 'remove', item: 'coins' }])
    expect(parseKeyItemsDelta([{ op: 'remove', item: 'coins', quantity: '2' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: 'coins', quantity: 2 }])
    expect(parseKeyItemsDelta([{ op: 'lose', item: 'coins', quantity: 2 }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: 'coins', quantity: 2 }])

    for (const detail of ['(2)', '（2颗）', '(-2颗)']) {
      expect(() => parseKeyItemsDelta([{ op: 'consume', item: '回春丹', detail }], 0))
        .toThrow(expect.objectContaining({ field: 'keyItemsDelta[0].detail', detail: 'consume numeric detail requires explicit quantity or delta' }))
      expect(parseKeyItemsDelta([{ op: 'consume', item: '回春丹', detail }], 0, { legacySealedReplay: true }))
        .toEqual([{ op: 'consume', item: '回春丹', detail }])
    }
    for (const unit of ['(2)', '（2颗）']) {
      expect(() => parseKeyItemsDelta([{ op: 'consume', item: '回春丹', unit }], 0))
        .toThrow(expect.objectContaining({ field: 'keyItemsDelta[0].unit', detail: 'consume numeric detail requires explicit quantity or delta' }))
      expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '回春丹', unit }], 0))
        .toThrow(expect.objectContaining({ field: 'keyItemsDelta[0].unit', detail: 'invalid unit cannot be safely downgraded' }))
    }
    expect(parseKeyItemsDelta([{ op: 'consume', item: '回春丹', unit: '（上品）' }], 0))
      .toEqual([{ op: 'consume', item: '回春丹', detail: '（上品）' }])

    for (const entry of [
      { op: 'Consume', item: 'coins', count: 2 },
      { op: 'Consume', item: 'coins', count: 0 },
      { op: 'Consume', item: 'coins', amount: '2' },
    ]) {
      const unknownKey = 'count' in entry ? 'count' : 'amount'
      let caught: unknown
      try {
        parseKeyItemsDelta([entry], 0)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(FinalizedKeyItemFieldError)
      expect(caught).toMatchObject({
        updateIndex: 0,
        itemIndex: 0,
        field: `keyItemsDelta[0].${unknownKey}`,
        detail: 'unknown field on keyItemsDelta entry',
      })
    }
    expect(applyKeyItemsDelta('coins (10)', [])).toBe('coins (10)')
    expect(parseKeyItemsDelta([{ op: 'Consume', item: 'coins', count: null, amount: '   ', extra: undefined }], 0))
      .toEqual([{ op: 'consume', item: 'coins' }])
    expect(parseKeyItemsDelta([{ op: 'Consume', item: 'coins', count: 2 }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'consume', item: 'coins' }])
  })

  it('remove/lose/drop 与全角数字 detail 及数字括号附注 unit 一律在严格路径拒收并保留 legacySealedReplay 兼容', () => {
    for (const [entry, expectedField] of [
      [{ op: 'remove', item: 'coins', detail: '2' }, 'keyItemsDelta[0].detail'],
      [{ op: 'remove', item: 'coins', detail: 2 }, 'keyItemsDelta[0].detail'],
      [{ op: 'remove', item: 'coins', detail: '２枚' }, 'keyItemsDelta[0].detail'],
      [{ op: 'remove', item: 'coins', unit: '枚（２）' }, 'keyItemsDelta[0].unit'],
      [{ op: 'lose', item: 'coins', detail: '2' }, 'keyItemsDelta[0].detail'],
      [{ op: 'lose', item: 'coins', detail: 2 }, 'keyItemsDelta[0].detail'],
      [{ op: 'drop', item: 'coins', detail: '2枚' }, 'keyItemsDelta[0].detail'],
      [{ op: 'drop', item: 'coins', detail: '２枚' }, 'keyItemsDelta[0].detail'],
      [{ op: 'drop', item: 'coins', detail: '（２）' }, 'keyItemsDelta[0].detail'],
      [{ op: 'drop', item: 'coins', detail: '１，０００两' }, 'keyItemsDelta[0].detail'],
      [{ op: 'drop', item: 'coins', detail: '－２．５枚' }, 'keyItemsDelta[0].detail'],
      [{ op: 'drop', item: 'coins', detail: '(2)' }, 'keyItemsDelta[0].detail'],
      [{ op: 'lose', item: 'coins', unit: '枚（2）' }, 'keyItemsDelta[0].unit'],
    ] as const) {
      let caught: unknown
      try {
        parseKeyItemsDelta([entry], 0)
      } catch (error) {
        caught = error
      }
      expect(caught, JSON.stringify(entry)).toBeInstanceOf(FinalizedKeyItemFieldError)
      expect(caught, JSON.stringify(entry)).toMatchObject({
        updateIndex: 0,
        itemIndex: 0,
        field: expectedField,
        detail: 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta',
      })
    }

    for (const detail of ['２枚', '（２）', '１，０００两']) {
      expect(() => parseKeyItemsDelta([{ op: 'consume', item: 'coins', detail }], 0))
        .toThrow(expect.objectContaining({ field: 'keyItemsDelta[0].detail', detail: 'consume numeric detail requires explicit quantity or delta' }))
    }
    expect(() => parseKeyItemsDelta([{ op: 'consume', item: 'coins', unit: '（２）' }], 0))
      .toThrow(expect.objectContaining({ field: 'keyItemsDelta[0].unit', detail: 'consume numeric detail requires explicit quantity or delta' }))
    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: 'coins', unit: '（２）' }], 0))
      .toThrow(expect.objectContaining({ field: 'keyItemsDelta[0].unit', detail: 'invalid unit cannot be safely downgraded' }))

    expect(parseKeyItemsDelta([{ op: 'remove', item: 'coins', detail: '2' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: 'coins', detail: '2' }])
    expect(parseKeyItemsDelta([{ op: 'drop', item: 'coins', detail: '２枚' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: 'coins', detail: '２枚' }])
    expect(parseKeyItemsDelta([{ op: 'lose', item: 'coins', detail: '2' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: 'coins', detail: '2' }])
    expect(parseKeyItemsDelta([{ op: 'lose', item: 'coins', detail: 2 }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: 'coins', detail: '2' }])
    expect(parseKeyItemsDelta([{ op: 'lose', item: 'coins', unit: '枚（2）' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: 'coins', unit: '枚', detail: '(2)' }])
    expect(parseKeyItemsDelta([{ op: 'remove', item: 'coins', detail: '遗失于北塔' }], 0))
      .toEqual([{ op: 'remove', item: 'coins', detail: '遗失于北塔' }])
    expect(parseKeyItemsDelta([{ op: 'lose', item: 'coins', detail: '遗失于北塔' }], 0))
      .toEqual([{ op: 'remove', item: 'coins', detail: '遗失于北塔' }])
    expect(parseKeyItemsDelta([{ op: 'drop', item: 'coins', unit: '枚（旧铸）' }], 0))
      .toEqual([{ op: 'remove', item: 'coins', unit: '枚', detail: '旧铸' }])
  })

  it('VALID_UNIT_PATTERN 拦截所有 Unicode 数字 unit 且损耗操作统一按 /\\p{Nd}/u 拒收含数字部分损耗描述', () => {
    for (const [entry, expectedField, expectedDetail] of [
      [{ op: 'drop', item: 'coins', unit: '２枚' }, 'keyItemsDelta[0].unit', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'remove', item: 'coins', unit: '２枚' }, 'keyItemsDelta[0].unit', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'lose', item: 'coins', unit: '枚２' }, 'keyItemsDelta[0].unit', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'drop', item: 'coins', unit: '٢枚' }, 'keyItemsDelta[0].unit', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'drop', item: 'coins', unit: '约2枚' }, 'keyItemsDelta[0].unit', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'drop', item: 'coins', unit: '2 of 10' }, 'keyItemsDelta[0].unit', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'drop', item: 'coins', unit: '2/10' }, 'keyItemsDelta[0].unit', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'drop', item: 'coins', unit: '枚（2/10）' }, 'keyItemsDelta[0].unit', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'drop', item: 'coins', unit: '枚（约2枚）' }, 'keyItemsDelta[0].unit', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'drop', item: 'coins', detail: '2 of 10' }, 'keyItemsDelta[0].detail', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'lose', item: 'coins', detail: '2/10' }, 'keyItemsDelta[0].detail', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'remove', item: 'coins', detail: '约2颗' }, 'keyItemsDelta[0].detail', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'remove', item: 'coins', detail: 'lost 2 coins' }, 'keyItemsDelta[0].detail', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'drop', item: 'coins', detail: '２／１０' }, 'keyItemsDelta[0].detail', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'consume', item: 'coins', unit: '２枚' }, 'keyItemsDelta[0].unit', 'consume numeric detail requires explicit quantity or delta'],
      [{ op: 'consume', item: 'coins', unit: '约2枚' }, 'keyItemsDelta[0].unit', 'consume numeric detail requires explicit quantity or delta'],
      [{ op: 'consume', item: 'coins', unit: '枚（2/10）' }, 'keyItemsDelta[0].unit', 'consume numeric detail requires explicit quantity or delta'],
      [{ op: 'consume', item: 'coins', detail: '2 of 10' }, 'keyItemsDelta[0].detail', 'consume numeric detail requires explicit quantity or delta'],
      [{ op: 'consume', item: 'coins', detail: '2/10' }, 'keyItemsDelta[0].detail', 'consume numeric detail requires explicit quantity or delta'],
      [{ op: 'consume', item: 'coins', detail: '约2颗' }, 'keyItemsDelta[0].detail', 'consume numeric detail requires explicit quantity or delta'],
      [{ op: 'consume', item: 'coins', detail: 'lost 2 coins' }, 'keyItemsDelta[0].detail', 'consume numeric detail requires explicit quantity or delta'],
      [{ op: 'acquire', item: 'coins', quantity: 5, unit: '２枚' }, 'keyItemsDelta[0].unit', 'invalid unit for numeric quantity or delta'],
      [{ op: 'acquire', item: 'coins', unit: '２枚' }, 'keyItemsDelta[0].unit', 'invalid unit cannot be safely downgraded'],
    ] as const) {
      let caught: unknown
      try {
        parseKeyItemsDelta([entry], 0)
      } catch (error) {
        caught = error
      }
      expect(caught, JSON.stringify(entry)).toBeInstanceOf(FinalizedKeyItemFieldError)
      expect(caught, JSON.stringify(entry)).toMatchObject({
        updateIndex: 0,
        itemIndex: 0,
        field: expectedField,
        detail: expectedDetail,
      })
    }

    expect(applyKeyItemsDelta('coins (10), key', [{ op: 'remove', item: 'coins', unit: '２枚' }]))
      .toBe('coins (10), key')

    expect(parseKeyItemsDelta([{ op: 'consume', item: 'coins', delta: -2, detail: '2 of 10' }], 0))
      .toEqual([{ op: 'consume', item: 'coins', delta: -2, detail: '2 of 10' }])
    expect(parseKeyItemsDelta([{ op: 'consume', item: 'coins', delta: -2, unit: '枚（2/10）' }], 0))
      .toEqual([{ op: 'consume', item: 'coins', delta: -2, unit: '枚', detail: '2/10' }])
    expect(parseKeyItemsDelta([{ op: 'drop', item: 'coins', detail: '2 of 10' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: 'coins', detail: '2 of 10' }])
    expect(parseKeyItemsDelta([{ op: 'lose', item: 'coins', detail: '2/10' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: 'coins', detail: '2/10' }])
    expect(parseKeyItemsDelta([{ op: 'consume', item: 'coins', detail: '约2颗' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'consume', item: 'coins', detail: '约2颗' }])
    expect(parseKeyItemsDelta([{ op: 'drop', item: 'coins', unit: '枚（2/10）' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: 'coins', unit: '枚', detail: '2/10' }])
    expect(parseKeyItemsDelta([{ op: 'drop', item: 'coins', detail: 'lost in tower' }], 0))
      .toEqual([{ op: 'remove', item: 'coins', detail: 'lost in tower' }])
  })

  it('legacySealedReplay 保留 origin/master 原 ASCII \\d 单位规则以兼容历史已封存全角数字 unit，严格路径与 applyKeyItemsDelta 仍用 \\p{Nd} 拦截', () => {
    for (const [entry, expectedDetail] of [
      [{ op: 'acquire', item: '银票', quantity: 5, unit: '２两' }, 'invalid unit for numeric quantity or delta'],
      [{ op: 'update', item: '灵石', quantity: 10, unit: '品２' }, 'invalid unit for numeric quantity or delta'],
      [{ op: 'remove', item: '丹药', unit: '２枚' }, 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'consume', item: '丹药', unit: '２枚' }, 'consume numeric detail requires explicit quantity or delta'],
      [{ op: 'acquire', item: '灵石', quantity: 1, unit: '品２' }, 'invalid unit for numeric quantity or delta'],
    ] as const) {
      expect(() => parseKeyItemsDelta([entry], 0), JSON.stringify(entry))
        .toThrow(expect.objectContaining({ field: 'keyItemsDelta[0].unit', detail: expectedDetail }))
    }
    expect(parseKeyItemsDelta([{ op: 'acquire', item: '灵石', unit: '品２' }], 0))
      .toEqual([{ op: 'acquire', item: '灵石', detail: '品２' }])
    expect(applyKeyItemsDelta('', [{ op: 'acquire', item: '银票', quantity: 5, unit: '２两' }])).toBe('')
    expect(applyKeyItemsDelta('丹药（5枚）', [{ op: 'remove', item: '丹药', unit: '２枚' }])).toBe('丹药（5枚）')

    for (const entry of [
      { op: 'acquire', item: '银票', quantity: 5, unit: '２两' },
      { op: 'update', item: '灵石', quantity: 10, unit: '品２' },
      { op: 'remove', item: '丹药', unit: '２枚' },
      { op: 'consume', item: '丹药', unit: '２枚' },
      { op: 'acquire', item: '灵石', unit: '品２' },
    ] as const) {
      expect(parseKeyItemsDelta([entry], 0, { legacySealedReplay: true }), JSON.stringify(entry))
        .toEqual([entry])
    }

    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '银票', quantity: 5, unit: '2两' }], 0, { legacySealedReplay: true }))
      .toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '灵石', quantity: 5, unit: '２'.repeat(49) }], 0, { legacySealedReplay: true }))
      .toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
  })

  it('中文数量词与模糊部分损耗在严格路径拒收整项删除，合法纯单位、完整耗尽、叙事完整遗失与 legacySealedReplay 保持放行', () => {
    const ambiguousDetails = [
      '两枚', '（两枚）', '三颗', '约三颗', '半瓶', '十两', '一半', '三分之一',
      '几张', '数块', '部分', '少量', '少许', '若干', '半数', '大半', '小半',
      '一些', '用掉一些', '损失了一些', '一批', '消耗一点', '丢失两把火把',
      '耗去三灵石', '消耗两百灵石', '支付五十金币', '扣除三十积分', '花费五百元',
      '扣除二十点', '消耗十点积分', '十符', '五丹药', '二十银', '激战中，消耗两枚丹药',
      '两', '三', '半', '几', '数', '两个', '吃掉三个', '耗去三成', '用掉半灵石', '损失两枚气血丹',
      '十余枚', '几十颗', '贰两',
    ] as const
    for (const detail of ambiguousDetails) {
      for (const [op, expectedDetail] of [
        ['lose', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
        ['drop', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
        ['remove', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
        ['consume', 'consume numeric detail requires explicit quantity or delta'],
      ] as const) {
        let caught: unknown
        try {
          parseKeyItemsDelta([{ op, item: '丹药', detail }], 0)
        } catch (error) {
          caught = error
        }
        expect(caught, `${op}:${detail}`).toBeInstanceOf(FinalizedKeyItemFieldError)
        expect(caught, `${op}:${detail}`).toMatchObject({
          updateIndex: 0,
          itemIndex: 0,
          field: 'keyItemsDelta[0].detail',
          detail: expectedDetail,
        })
      }
    }

    for (const [entry, expectedDetail] of [
      [{ op: 'lose', item: '丹药', unit: '两枚' }, 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'drop', item: '灵石', unit: '十块' }, 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'consume', item: '灵液', unit: '半瓶' }, 'consume numeric detail requires explicit quantity or delta'],
      [{ op: 'lose', item: '丹药', unit: '三颗' }, 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'drop', item: '金币', unit: '五十金币' }, 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'consume', item: '丹药', unit: '一些' }, 'consume numeric detail requires explicit quantity or delta'],
      [{ op: 'lose', item: '丹药', unit: '两枚（上品）' }, 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'lose', item: '丹药', unit: '枚（两枚）' }, 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'consume', item: '丹药', unit: '瓶（半瓶）' }, 'consume numeric detail requires explicit quantity or delta'],
      [{ op: 'lose', item: '丹药', unit: '（两枚）' }, 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
      [{ op: 'consume', item: '丹药', unit: '（一半）' }, 'consume numeric detail requires explicit quantity or delta'],
    ] as const) {
      let caught: unknown
      try {
        parseKeyItemsDelta([entry], 0)
      } catch (error) {
        caught = error
      }
      expect(caught, JSON.stringify(entry)).toBeInstanceOf(FinalizedKeyItemFieldError)
      expect(caught, JSON.stringify(entry)).toMatchObject({
        updateIndex: 0,
        itemIndex: 0,
        field: 'keyItemsDelta[0].unit',
        detail: expectedDetail,
      })
    }

    expect(parseKeyItemsDelta([{ op: 'lose', item: '银子', unit: '两' }], 0))
      .toEqual([{ op: 'remove', item: '银子', unit: '两' }])
    expect(parseKeyItemsDelta([{ op: 'remove', item: '丹药', unit: '枚' }], 0))
      .toEqual([{ op: 'remove', item: '丹药', unit: '枚' }])
    expect(parseKeyItemsDelta([{ op: 'consume', item: '银票', unit: '两', detail: '全部花光' }], 0))
      .toEqual([{ op: 'consume', item: '银票', unit: '两', detail: '全部花光' }])
    for (const unit of ['两', '斤', '枚', '颗', '瓶', '个', '点', '元', '灵石', '金币', '积分']) {
      expect(parseKeyItemsDelta([{ op: 'lose', item: '库存', unit }], 0), unit)
        .toEqual([{ op: 'remove', item: '库存', unit }])
      expect(parseKeyItemsDelta([{ op: 'consume', item: '库存', unit }], 0), unit)
        .toEqual([{ op: 'consume', item: '库存', unit }])
    }

    const allowedFullLossDetails = [
      '全部耗尽', '尽数耗尽', '彻底碎裂', '完全失落', '一颗不剩', '一颗也不剩',
      '一枚都没剩', '一点不剩', '一点不留', '被一把火烧光',
      '被二师兄夺走', '第一战中折断', '在第一战中折断', '落入万剑宗手中', '遗失于北塔',
      '在三岔口遗失', '被九幽殿抢走', '沉入三江底', '在第十一层遗失',
      '断成两截', '碎成数块', '一分为二', '十分破损后弃置', '一次性用尽',
      '被一个黑衣人夺走', '交由另一个同伴保管', '在一次伏击中遗失', '在一次战斗中遗失',
      '被一道天雷劈毁', '被一道雷劈碎', '挡下一道致命剑气后损毁', '化作一片灰烬',
      '化为一缕青烟', '化作一缕青烟', '在三层塔遗失', '被一只妖兽叼走',
      '掉进一条暗河', '被妖兽一口吞下', '三两下被毁', '多半已毁于大火',
    ] as const
    for (const detail of allowedFullLossDetails) {
      expect(parseKeyItemsDelta([{ op: 'lose', item: '丹药', detail }], 0), detail)
        .toEqual([{ op: 'remove', item: '丹药', detail }])
      expect(parseKeyItemsDelta([{ op: 'consume', item: '丹药', detail }], 0), detail)
        .toEqual([{ op: 'consume', item: '丹药', detail }])
    }
    expect(applyKeyItemsDelta('青霜剑、钥匙', parseKeyItemsDelta([{ op: 'lose', item: '青霜剑', detail: '第一战中折断' }], 0)!))
      .toBe('钥匙')

    expect(parseKeyItemsDelta([{ op: 'consume', item: '丹药', delta: -2, detail: '两枚' }], 0))
      .toEqual([{ op: 'consume', item: '丹药', delta: -2, detail: '两枚' }])
    expect(parseKeyItemsDelta([{ op: 'lose', item: '丹药', detail: '两枚' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: '丹药', detail: '两枚' }])
    expect(parseKeyItemsDelta([{ op: 'lose', item: '丹药', unit: '两枚' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: '丹药', unit: '两枚' }])
    expect(parseKeyItemsDelta([{ op: 'consume', item: '丹药', detail: '半瓶' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'consume', item: '丹药', detail: '半瓶' }])
    expect(parseKeyItemsDelta([{ op: 'lose', item: '丹药', unit: '枚（两枚）' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'remove', item: '丹药', unit: '枚', detail: '两枚' }])
    expect(parseKeyItemsDelta([{ op: 'consume', item: '丹药', unit: '（一半）' }], 0, { legacySealedReplay: true }))
      .toEqual([{ op: 'consume', item: '丹药', detail: '（一半）' }])
  })

  it('放行一口气完整消耗表达，同时继续拦截一口气部分损耗与单口消耗', () => {
    for (const detail of ['一口气吃完', '一口气喝光', '一口气服下', '一口气吃掉了所有丹药'] as const) {
      expect(parseKeyItemsDelta([{ op: 'consume', item: '丹药', detail }], 0), detail)
        .toEqual([{ op: 'consume', item: '丹药', detail }])
      expect(parseKeyItemsDelta([{ op: 'lose', item: '丹药', detail }], 0), detail)
        .toEqual([{ op: 'remove', item: '丹药', detail }])
    }

    for (const detail of ['一口气吃掉两枚', '一口气喝下半瓶', '喝了一口', '两口', '半口'] as const) {
      for (const [op, expectedDetail] of [
        ['lose', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
        ['drop', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
        ['remove', 'remove/lose/drop cannot carry numeric detail; use consume with quantity or delta'],
        ['consume', 'consume numeric detail requires explicit quantity or delta'],
      ] as const) {
        let caught: unknown
        try {
          parseKeyItemsDelta([{ op, item: '丹药', detail }], 0)
        } catch (error) {
          caught = error
        }
        expect(caught, `${op}:${detail}`).toBeInstanceOf(FinalizedKeyItemFieldError)
        expect(caught, `${op}:${detail}`).toMatchObject({
          updateIndex: 0,
          itemIndex: 0,
          field: 'keyItemsDelta[0].detail',
          detail: expectedDetail,
        })
      }
    }
  })

  it('放行合法国际单位千克，同时继续拦截含内嵌数量的千克单位', () => {
    expect(parseKeyItemsDelta([{ op: 'consume', item: '粮食', unit: '千克' }], 0))
      .toEqual([{ op: 'consume', item: '粮食', unit: '千克' }])
    expect(parseKeyItemsDelta([{ op: 'lose', item: '粮食', unit: '千克' }], 0))
      .toEqual([{ op: 'remove', item: '粮食', unit: '千克' }])
    expect(() => parseKeyItemsDelta([{ op: 'consume', item: '粮食', unit: '两千克' }], 0))
      .toThrow(expect.objectContaining({
        field: 'keyItemsDelta[0].unit',
        detail: 'consume numeric detail requires explicit quantity or delta',
      }))
  })
})
