import { describe, expect, it } from 'vitest'
import { parseKeyItemsDelta } from '../character-key-items-merge'
import { extractFinalizedProposalStateForApproval, extractProposalStatePreview } from '../character-proposal-state'

describe('character-proposal-state preview', () => {
  it('混合 keyItemsDelta 含 remove 或 consume 时同时展示移除与新增操作，不隐藏破坏性变更', () => {
    const preview = extractProposalStatePreview('finalized-generation', {
      currentState: { recentEvents: '以旧剑换钥匙' },
      keyItemsDelta: [
        { op: 'remove', item: 'Sword' },
        { op: 'acquire', item: 'Key' },
      ],
      evidence: { start: 0, end: 6, text: '以旧剑换钥匙' },
    })

    expect(preview?.fields.keyItems).toBe('remove: Sword, acquire: Key')

    const consumePreview = extractProposalStatePreview('finalized-generation', {
      currentState: { keyItems: '铜钥匙' },
      keyItemsDelta: [
        { op: 'consume', item: '回春丹' },
        { op: 'acquire', item: '铜钥匙', detail: '刻字' },
      ],
    })
    expect(consumePreview?.fields.keyItems).toBe('consume: 回春丹, acquire: 铜钥匙 (刻字)')
  })

  it('仅含 acquire 时沿用简洁清单预览', () => {
    const preview = extractProposalStatePreview('finalized-generation', {
      currentState: {},
      keyItemsDelta: [{ op: 'acquire', item: '铜钥匙', detail: '刻字' }],
    })

    expect(preview?.fields.keyItems).toBe('铜钥匙（刻字）')
  })

  it('同时携带 currentState.keyItems 与 keyItemsDelta 时，预览优先派生自 keyItemsDelta 而非旧字段', () => {
    const preview = extractProposalStatePreview('finalized-generation', {
      currentState: { keyItems: '旧罗盘', recentEvents: '拾到铜钥匙' },
      keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
    })

    expect(preview?.fields.keyItems).toBe('铜钥匙')
  })

  it('含 update 增量时显式展示 update 操作，不把无基线更新误格式化为新增字面量', () => {
    const legacyUpdatePreview = extractProposalStatePreview('finalized-generation', {
      currentState: { keyItems: '长剑（已修复）' },
      keyItemsDelta: [{ op: 'update', item: '长剑（受损）', detail: '已修复' }],
    })

    expect(legacyUpdatePreview?.fields.keyItems).toBe('update: 长剑（受损） (已修复)')

    const plainUpdatePreview = extractProposalStatePreview('finalized-generation', {
      currentState: { keyItems: '银两（30两）' },
      keyItemsDelta: [{ op: 'update', item: '银两', detail: '30两' }],
    })

    expect(plainUpdatePreview?.fields.keyItems).toBe('update: 银两 (30两)')
  })

  it('历史已验证提案审批与预览保留旧版 consume 纯数字串 detail，且新模型直接解析仍严格拒收', () => {
    const content = '林岚服下丹药后略作调息。'
    const rawValue = {
      currentState: {},
      keyItemsDelta: [{ op: 'consume', item: 'pills', detail: '2' }],
      evidence: { start: 0, end: content.length, text: content },
    }

    const approved = extractFinalizedProposalStateForApproval(rawValue, content)
    expect(approved).toEqual({
      currentState: {},
      keyItemsDelta: [{ op: 'consume', item: 'pills', detail: '2' }],
      evidence: { start: 0, end: content.length, text: content },
    })

    const preview = extractProposalStatePreview('finalized-generation', rawValue)
    expect(preview?.fields.keyItems).toBe('consume: pills (2)')

    expect(() => parseKeyItemsDelta([{ op: 'consume', item: 'pills', detail: '2' }])).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(parseKeyItemsDelta([{ op: 'consume', item: 'pills', detail: 'all' }])).toEqual([
      { op: 'consume', item: 'pills', detail: 'all' },
    ])

    const legacyUnitRawValue = {
      currentState: {},
      keyItemsDelta: [
        { op: 'acquire', item: '银票', quantity: 5, unit: '２两' },
        { op: 'remove', item: '丹药', unit: '２枚' },
        { op: 'acquire', item: '灵石', unit: '品２' },
      ],
      evidence: { start: 0, end: content.length, text: content },
    }
    expect(extractFinalizedProposalStateForApproval(legacyUnitRawValue, content)).toEqual({
      currentState: {},
      keyItemsDelta: legacyUnitRawValue.keyItemsDelta,
      evidence: { start: 0, end: content.length, text: content },
    })
    expect(extractProposalStatePreview('finalized-generation', legacyUnitRawValue)?.fields.keyItems)
      .toBe('acquire: 银票, remove: 丹药, acquire: 灵石')
  })
})
