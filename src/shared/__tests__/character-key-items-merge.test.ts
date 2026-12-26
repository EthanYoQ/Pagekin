import { describe, expect, it } from 'vitest'
import {
  applyKeyItemsDelta,
  CHARACTER_KEY_ITEMS_MAX_CHARS,
  parseKeyItemsDelta,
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
    expect(() => parseKeyItemsDelta([{ op: 'drop', item: '铜钥匙' }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '   ' }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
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
})
