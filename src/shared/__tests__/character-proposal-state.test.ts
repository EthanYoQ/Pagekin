import { describe, expect, it } from 'vitest'
import { extractProposalStatePreview } from '../character-proposal-state'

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

  it('仅含 acquire 或 update 时沿用简洁清单预览', () => {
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
})
