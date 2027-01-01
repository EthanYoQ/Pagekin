import { describe, expect, it } from 'vitest'
import {
  FinalizedKeyItemSeparatorError,
  applyKeyItemsDelta,
  parseKeyItemsDelta,
} from '../character-key-items-merge'
import { extractFinalizedProposalStateForApproval } from '../character-proposal-state'
import {
  canAutomaticallyRetryFinalizationStep,
  describeFinalizationRefreshError,
  describeFinalizationStepError,
  describeFinalizedCharacterRejection,
  describeFinalizedCharacterRejectionReason,
  planFinalizationRetry,
} from '../finalization-step-error'
import {
  finalizedCharacterOutputContract,
  getFinalizedCharacterRejectedUpdates,
  parseFinalizedCharacterStateResponse,
  parseFinalizedCharacterStateResponseWithDiagnostics,
  type FinalizedCharacterContext,
} from '../finalized-continuity'

const zh = (zhText: string) => zhText
const en = (_zhText: string, enText: string) => enText
const ja = (_zhText: string, _enText: string, jaText: string) => jaText

function makeContext(content: string, extraCharacters: FinalizedCharacterContext['characters'] = []): FinalizedCharacterContext {
  return {
    projectId: 'proj-1642',
    epoch: 'proj-1642:1',
    source: {
      draftId: 11,
      finalizationId: 'fin-11',
      chapterNumber: 5,
      contentHash: 'a'.repeat(64),
    },
    content,
    projectionGeneration: 1,
    identityRevision: 1,
    identityStatus: 'bound',
    sourceOrder: {
      continuityEpoch: 'proj-1642:1',
      chapterNumber: 5,
      authoritativeFinalizationRevision: 1,
    },
    characters: [
      {
        characterId: 'char-lin',
        displayNameSnapshot: '林岚',
        aliases: ['阿岚'],
        fields: [],
      },
      {
        characterId: 'char-zhou',
        displayNameSnapshot: '周研',
        aliases: ['老周'],
        fields: [],
      },
      ...extraCharacters,
    ],
  }
}

describe('#1642 目标 1：原文证据匹配安全放宽与反伪证边界', () => {
  it('忽略错误、越界或 null 的 start/end，自动重定位为精确 UTF-16 切片', () => {
    const content = '🌙林岚走进了北塔。周研留在旧站。'
    const ctx = makeContext(content)
    const cases = [
      { start: 0, end: 5, text: '林岚走进了北塔。' },
      { start: null, end: null, text: '林岚走进了北塔。' },
      { start: 2, text: '林岚走进了北塔。' },
      { start: 999, end: 1200, text: '林岚走进了北塔。' },
      { start: '2', end: '10', text: '林岚走进了北塔。' },
    ]
    for (const evidence of cases) {
      const parsed = parseFinalizedCharacterStateResponse(JSON.stringify({
        updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence }],
      }), ctx)
      expect(parsed.updates).toHaveLength(1)
      expect(parsed.updates[0]!.evidence).toEqual({
        start: 2,
        end: 10,
        text: '林岚走进了北塔。',
      })
      expect(content.slice(parsed.updates[0]!.evidence.start, parsed.updates[0]!.evidence.end))
        .toBe(parsed.updates[0]!.evidence.text)
    }
  })

  it('带位置映射的空白、段内单换行、全半角标点与外层多余引号规范化命中后还原原文精确切片', () => {
    const content = '  林岚冷声说：\u3000「快把银票交出来……\n不然别怪我不客气——」\r\n周研默默退后半步（手按剑柄）！'
    const ctx = makeContext(content)
    const quoteWithPunctAndSpaceDiff = '“林岚冷声说: "快把银票交出来... 不然别怪我不客气--"”'
    const parsed = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { recentEvents: '逼迫交出银票' },
        evidence: { text: quoteWithPunctAndSpaceDiff },
      }, {
        name: '陌生守卫',
        currentState: { location: '门口' },
        evidence: { text: '  周研默默退后半步(手按剑柄)!  ' },
      }],
      relations: [{
        source: 'char-lin',
        target: 'char-zhou',
        relation: '对峙',
        evidence: { start: 0, end: 3, text: '周研默默退后半步(手按剑柄)!' },
      }],
    }), ctx)

    const ev = parsed.updates[0]!.evidence
    expect(ev.text).toBe('林岚冷声说：\u3000「快把银票交出来……\n不然别怪我不客气——」')
    expect(content.slice(ev.start, ev.end)).toBe(ev.text)

    const relEv = parsed.relations[0]!.evidence
    expect(relEv.text).toBe('周研默默退后半步（手按剑柄）！')
    expect(content.slice(relEv.start, relEv.end)).toBe(relEv.text)

    const unresolvedEv = parsed.unresolved[0]!.evidence
    expect(unresolvedEv.text).toBe('周研默默退后半步（手按剑柄）！')
    expect(content.slice(unresolvedEv.start, unresolvedEv.end)).toBe(unresolvedEv.text)
    expect(extractFinalizedProposalStateForApproval(parsed.unresolved[0], content)).toMatchObject({
      currentState: { location: '门口' },
      evidence: unresolvedEv,
    })
  })

  it('坚守反伪证红线：异体字替换、跨空行拼接与虚构句子一律拒绝', () => {
    const content = '林岚在记录末尾写下核查安排。\n\n林岚更正记录：核查仍未开始，原定安排等待雨停。'
    const ctx = makeContext(content)

    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林嵐在记录末尾写下核查安排。' } }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')

    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: '北塔' },
        evidence: { text: '林岚在记录末尾写下核查安排。林岚更正记录：核查仍未开始，原定安排等待雨停。' },
      }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')

    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚独自登上了南楼顶层。' } }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')
  })

  it('严格门槛多处匹配角色邻域消歧：长句唯一落在该角色段落邻域时消歧，短词/单人名/标点/同角色多处拒绝', () => {
    const repeatedLine = '“把密室钥匙立刻交出来，一个字也别多说。”'
    const content = [
      '阿岚推开北塔铁门，目光如刀。',
      repeatedLine,
      '风雪扑打在石阶上。',
      '城南渡口灯火通明。',
      '周研拦住去路，神色冷峻。',
      repeatedLine,
    ].join('\n\n')
    const ctx = makeContext(content)

    const disambiguated = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { recentEvents: '在北塔索要钥匙' }, evidence: { text: repeatedLine } },
        { characterId: 'char-zhou', currentState: { recentEvents: '在渡口索要钥匙' }, evidence: { text: repeatedLine } },
      ],
    }), ctx)

    const firstOffset = content.indexOf(repeatedLine)
    const secondOffset = content.indexOf(repeatedLine, firstOffset + 1)
    expect(disambiguated.updates[0]!.evidence).toEqual({ start: firstOffset, end: firstOffset + repeatedLine.length, text: repeatedLine })
    expect(disambiguated.updates[1]!.evidence).toEqual({ start: secondOffset, end: secondOffset + repeatedLine.length, text: repeatedLine })

    for (const shortQuote of ['。', '林岚', '推开铁门']) {
      const shortContent = `林岚${shortQuote}，然后离开。\n\n陌生人也说${shortQuote}。`
      const shortCtx = makeContext(shortContent)
      expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
        updates: [{ characterId: 'char-lin', currentState: { recentEvents: '离开' }, evidence: { text: shortQuote } }],
      }), shortCtx)).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')
    }

    const sameCharTwice = `${repeatedLine}\n\n林岚冷冷重复。\n\n${repeatedLine}`
    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { recentEvents: '重复喊话' }, evidence: { text: repeatedLine } }],
    }), makeContext(sameCharTwice))).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')
  })
})

describe('#1642 目标 2：安全 JSON 提取、小模型字段归一、同章重复合并与单角色隔离解析', () => {
  it('剥离思考标签、前后解释文字与尾逗号，并将空容器 [] 与 {} 归一为空更新', () => {
    const content = '林岚抵达青石镇。'
    const ctx = makeContext(content)
    const wrapped = [
      '<think>检查本章角色变化</think>',
      '以下是整理好的角色状态更新：',
      '```json',
      '{',
      '  "updates": [',
      '    {',
      '      "character_id": "char-lin",',
      '      "location": "青石镇",',
      '      "recentEvents": ["抵达青石镇", "准备探查"],',
      '      "evidence": "林岚抵达青石镇。",',
      '    },',
      '  ],',
      '}',
      '```',
      '以上为全部结果。',
    ].join('\n')

    const parsed = parseFinalizedCharacterStateResponse(wrapped, ctx)
    expect(parsed.updates).toEqual([{
      characterId: 'char-lin',
      currentState: { location: '青石镇', recentEvents: '抵达青石镇；准备探查' },
      evidence: { start: 0, end: content.length, text: content },
    }])

    expect(parseFinalizedCharacterStateResponse('{}', ctx)).toEqual({ updates: [], unresolved: [], relations: [] })
    expect(parseFinalizedCharacterStateResponse('[]', ctx)).toEqual({ updates: [], unresolved: [], relations: [] })
    expect(() => parseFinalizedCharacterStateResponse('{"updates": [', ctx)).toThrow(SyntaxError)
  })

  it('兼容缺失 currentState 的纯 keyItemsDelta、别名、数字转字符串、null/字符章号、无变化占位与 keyItemsDelta 同义词/数值串', () => {
    const content = '林岚拿到五十两银票，顺手收起回春丹，又丢掉破布袋。周研站在原地。'
    const ctx = makeContext(content)
    const payload = {
      updates: [
        {
          id: 'char-lin',
          currentState: null,
          keyItemsDelta: [
            { op: 'add', item: '银票', quantity: '50', unit: '两', detail: 50 },
            { op: 'gain', item: '回春丹', quantity: '2', unit: '瓶（每瓶3颗）' },
            { op: 'drop', item: '破布袋' },
            { op: 'use', item: '干粮', delta: '-1' },
          ],
          evidence: { quote: '林岚拿到五十两银票，顺手收起回春丹，又丢掉破布袋。' },
        },
        {
          characterId: 'char-zhou',
          currentState: { location: null, recentEvents: null, updatedAtChapter: '5' },
          keyItemsDelta: [],
        },
        {
          characterName: '新出场掌柜',
          currentState: { powerLevel: 3, updatedAtChapter: null },
          evidence: '周研站在原地。',
        },
      ],
    }

    const parsed = parseFinalizedCharacterStateResponse(JSON.stringify(payload), ctx)
    expect(parsed.updates).toHaveLength(1)
    expect(parsed.updates[0]).toMatchObject({
      characterId: 'char-lin',
      currentState: {},
      keyItemsDelta: [
        { op: 'acquire', item: '银票', quantity: 50, unit: '两', detail: '50' },
        { op: 'acquire', item: '回春丹', quantity: 2, detail: '瓶（每瓶3颗）' },
        { op: 'remove', item: '破布袋' },
        { op: 'consume', item: '干粮', delta: -1 },
      ],
    })
    expect(applyKeyItemsDelta('', parsed.updates[0]!.keyItemsDelta!)).toContain('银票（50两）')
    expect(parsed.unresolved).toHaveLength(1)
    expect(parsed.unresolved[0]).toMatchObject({
      displayName: '新出场掌柜',
      currentState: { powerLevel: '3' },
      reason: 'name-only',
    })

    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '玉佩、钥匙' }], 0)).toThrow(FinalizedKeyItemSeparatorError)
  })

  it('合并同章同 characterId 的多条合法更新，保留最后有效证据并去重 recentEvents；结构冲突仍报 DUPLICATE_ID', () => {
    const content = '林岚先来到北塔，拿到铜钥匙。随后林岚转去南门，收起地图。'
    const ctx = makeContext(content)
    const merged = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        {
          characterId: 'char-lin',
          currentState: { location: '北塔', recentEvents: '到达北塔' },
          keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
          evidence: { text: '林岚先来到北塔，拿到铜钥匙。' },
        },
        {
          characterId: 'char-lin',
          currentState: { location: '南门', recentEvents: '转去南门' },
          keyItemsDelta: [{ op: 'acquire', item: '地图' }],
          evidence: { text: '随后林岚转去南门，收起地图。' },
        },
      ],
    }), ctx)

    expect(merged.updates).toHaveLength(1)
    expect(merged.updates[0]).toEqual({
      characterId: 'char-lin',
      currentState: { location: '南门', recentEvents: '到达北塔；转去南门' },
      keyItemsDelta: [
        { op: 'acquire', item: '铜钥匙' },
        { op: 'acquire', item: '地图' },
      ],
      evidence: {
        start: content.indexOf('随后林岚转去南门，收起地图。'),
        end: content.length,
        text: '随后林岚转去南门，收起地图。',
      },
    })

    const conflicting = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [
        {
          characterId: 'char-lin',
          currentState: { keyItems: '铜钥匙' },
          evidence: { text: '林岚先来到北塔，拿到铜钥匙。' },
        },
        {
          characterId: 'char-lin',
          currentState: { location: '南门' },
          keyItemsDelta: [{ op: 'acquire', item: '地图' }],
          evidence: { text: '随后林岚转去南门，收起地图。' },
        },
      ],
    }), ctx)
    expect(conflicting.updates).toHaveLength(1)
    expect(conflicting.rejected).toEqual([
      expect.objectContaining({
        updateIndex: 1,
        characterId: 'char-lin',
        characterName: '林岚',
        code: 'FINALIZED_CHARACTER_DUPLICATE_ID',
        reasonKind: 'duplicate-id',
      }),
    ])
  })

  it('单角色隔离解析返回全部合法 updates 与精确 rejected 诊断，严格版抛出带完整 rejected 清单的错误', () => {
    const content = '林岚进入北塔。周研站在渡口。'
    const ctx = makeContext(content)
    const raw = JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔。' } },
        { characterId: 'char-zhou', currentState: { location: '渡口' } },
        { characterId: 'char-zhou', currentState: { location: { bad: true } }, evidence: { text: '周研站在渡口。' } },
      ],
    })

    const diagnostic = parseFinalizedCharacterStateResponseWithDiagnostics(raw, ctx)
    expect(diagnostic.updates).toHaveLength(1)
    expect(diagnostic.updates[0]!.characterId).toBe('char-lin')
    expect(diagnostic.rejected).toHaveLength(2)
    expect(diagnostic.rejected[0]).toMatchObject({
      updateIndex: 1,
      characterId: 'char-zhou',
      characterName: '周研',
      code: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
      reasonKind: 'evidence-missing',
      field: 'evidence',
    })
    expect(diagnostic.rejected[1]).toMatchObject({
      updateIndex: 2,
      characterId: 'char-zhou',
      characterName: '周研',
      code: 'FINALIZED_CHARACTER_FIELD_INVALID',
      reasonKind: 'field-invalid',
      field: 'currentState.location',
    })
    expect(diagnostic.rejected[0]!.rawSnippet.length).toBeGreaterThan(0)

    let thrown: unknown
    try {
      parseFinalizedCharacterStateResponse(raw, ctx)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toBe('FINALIZED_CHARACTER_EVIDENCE_MISSING')
    expect(getFinalizedCharacterRejectedUpdates(thrown)).toEqual(diagnostic.rejected)
  })

  it('STATE_OUTPUT_CONTRACT 明确要求只返回 evidence.text，不再诱发手算 start/end', () => {
    const zhContract = finalizedCharacterOutputContract('zh-CN')
    const enContract = finalizedCharacterOutputContract('en-US')
    expect(zhContract).toContain('不要输出 start 或 end')
    expect(zhContract).not.toContain('若提供 start/end')
    expect(enContract).toContain('do not output start or end')
    expect(enContract).not.toContain('If you supply start/end')
  })
})

describe('#1642 目标 3：7 类校验错误人话拆分、细分诊断与 MANUAL_ONLY_RETRY_CODES', () => {
  const sevenCodes = [
    'FINALIZED_CHARACTER_UPDATES_INVALID',
    'FINALIZED_CHARACTER_UPDATE_INVALID',
    'FINALIZED_CHARACTER_EVIDENCE_MISSING',
    'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
    'FINALIZED_CHARACTER_EVIDENCE_INVALID',
    'FINALIZED_CHARACTER_FIELD_INVALID',
    'FINALIZED_CHARACTER_DUPLICATE_ID',
  ] as const

  it('7 类错误码拆分为互不相同且 ≤ 30 字的三语人话文案，保留手动重试资格并禁止外层自动空转重试', () => {
    const seenZh = new Set<string>()
    const seenEn = new Set<string>()
    const seenJa = new Set<string>()

    for (const code of sevenCodes) {
      const zhCopy = describeFinalizationStepError(code, zh)!
      const enCopy = describeFinalizationStepError(code, en)!
      const jaCopy = describeFinalizationStepError(code, ja)!
      const refreshZh = describeFinalizationRefreshError(code, zh)!
      const refreshEn = describeFinalizationRefreshError(code, en)!
      const refreshJa = describeFinalizationRefreshError(code, ja)!

      expect([...zhCopy].length, `${code} zh: ${zhCopy}`).toBeLessThanOrEqual(30)
      expect([...refreshZh].length, `${code} refresh.zh: ${refreshZh}`).toBeLessThanOrEqual(30)
      expect(zhCopy).not.toMatch(/JSON|evidence|updates|FINALIZED_CHARACTER/u)
      expect(enCopy).not.toMatch(/FINALIZED_CHARACTER|\p{Script=Han}/u)
      expect(jaCopy).not.toMatch(/FINALIZED_CHARACTER/u)
      expect(refreshEn).not.toMatch(/FINALIZED_CHARACTER|\p{Script=Han}/u)
      expect(refreshJa).not.toMatch(/FINALIZED_CHARACTER/u)

      seenZh.add(zhCopy)
      seenEn.add(enCopy)
      seenJa.add(jaCopy)

      expect(planFinalizationRetry({
        kb_import: { ok: true },
        chapter_notes: { ok: true },
        character_cards: { ok: false, error: code },
      })).toMatchObject({
        rows: new Map([['character_cards', ['character_cards']]]),
        card: ['character_cards'],
      })

      expect(canAutomaticallyRetryFinalizationStep(code, 'character_cards'), code).toBe(false)
    }

    expect(seenZh.size).toBe(7)
    expect(seenEn.size).toBe(7)
    expect(seenJa.size).toBe(7)
    expect(canAutomaticallyRetryFinalizationStep('FINALIZED_CHARACTER_IDENTITY_REQUIRED', 'character_cards')).toBe(false)
  })

  it('诊断详情函数明确区分 no-exact-match 与 multiple-exact-matches 并带上章号与角色名', () => {
    const missingQuoteZh = describeFinalizedCharacterRejectionReason('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE', 'no-exact-match', zh)
    const multiQuoteZh = describeFinalizedCharacterRejectionReason('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE', 'multiple-exact-matches', zh)
    expect(missingQuoteZh).not.toBe(multiQuoteZh)
    expect(missingQuoteZh).toContain('找不到')
    expect(multiQuoteZh).toContain('多处')

    const formattedZh = describeFinalizedCharacterRejection({
      chapterNumber: 12,
      characterName: '林岚',
      code: 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
      reasonKind: 'no-exact-match',
    }, zh)
    expect(formattedZh).toContain('12')
    expect(formattedZh).toContain('林岚')
    expect(formattedZh).toContain('找不到')

    const formattedEn = describeFinalizedCharacterRejection({
      chapterNumber: 12,
      characterName: 'Lin Lan',
      code: 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
      reasonKind: 'multiple-exact-matches',
    }, en)
    expect(formattedEn).toContain('Chapter 12')
    expect(formattedEn).toContain('Lin Lan')
    expect(formattedEn).toMatch(/multiple times/i)
  })
})
