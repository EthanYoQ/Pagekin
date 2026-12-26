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

  it('超过 400 字时截断至 CHARACTER_KEY_ITEMS_MAX_CHARS', () => {
    const deltas = Array.from({ length: 40 }, (_, index) => ({
      op: 'acquire' as const,
      item: `玄铁法器第${index + 1}号`,
      detail: '上古铭文完整无损',
    }))
    const merged = applyKeyItemsDelta('', deltas)
    expect([...merged].length).toBeLessThanOrEqual(CHARACTER_KEY_ITEMS_MAX_CHARS)
  })
})
