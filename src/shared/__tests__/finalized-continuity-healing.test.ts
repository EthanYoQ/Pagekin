import { describe, expect, it, vi } from 'vitest'
import {
  FinalizedKeyItemFieldError,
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
  parseFinalizedCharacterStateResponsePartial,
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

  it('已绑定角色消歧只信任冻结名与别名，拒绝用模型错填 name 错绑他人段落', () => {
    const repeatedLine = '“把密室钥匙立刻交出来，一个字也别多说。”'
    const content = [
      '陌生旅人推开客栈木门。',
      repeatedLine,
      '窗外风雪交加。',
      '城南渡口灯火通明。',
      '周研拦住去路，神色冷峻。',
      repeatedLine,
    ].join('\n\n')
    const ctx = makeContext(content)
    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        name: '周研',
        currentState: { recentEvents: '在渡口索要钥匙' },
        evidence: { text: repeatedLine },
      }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')
  })

  it('英文/拉丁角色名邻域消歧要求词边界：Ann 不匹配 Anna 或 announcement，独立词与所有格正常匹配', () => {
    const repeated = '"Hand over the cellar key right now."'
    const falseMatchContent = [
      'Anna stepped through the archway.',
      repeated,
      'Rain drummed against the roof.',
      'An announcement echoed across the square.',
      repeated,
    ].join('\n\n')
    const annCtx = makeContext(falseMatchContent, [
      { characterId: 'char-ann', displayNameSnapshot: 'Ann', aliases: [], fields: [] },
    ])
    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-ann', currentState: { recentEvents: 'demanded key' }, evidence: { text: repeated } }],
    }), annCtx)).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')

    const validContent = [
      'Anna stepped through the archway.',
      repeated,
      'Rain drummed against the roof.',
      "Ann's cloak brushed the stone wall.",
      repeated,
    ].join('\n\n')
    const validParsed = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-ann', currentState: { recentEvents: 'demanded key' }, evidence: { text: repeated } }],
    }), makeContext(validContent, [
      { characterId: 'char-ann', displayNameSnapshot: 'Ann', aliases: [], fields: [] },
    ]))
    const secondOffset = validContent.indexOf(repeated, validContent.indexOf(repeated) + 1)
    expect(validParsed.updates[0]!.evidence).toEqual({
      start: secondOffset,
      end: secondOffset + repeated.length,
      text: repeated,
    })
  })

  it('段尾带空格的空行严守段落边界：规范化回退一律拒绝跨空行匹配，仅保留历史精确原串与精确偏移兼容', () => {
    const forgedContent = '林岚在记录末尾写下核查安排。 \n\n林岚更正记录：原定安排取消。\n\n周研默默点头。'
    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { recentEvents: '原定安排取消' },
        evidence: { text: '林岚在记录末尾写下核查安排。林岚更正记录：原定安排取消。\n\n周研默默点头。' },
      }],
    }), makeContext(forgedContent))).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')

    const blankWithSpaces = '林岚在记录末尾写下核查安排。\n  \n林岚更正记录：原定安排取消。'
    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { recentEvents: '原定安排取消' },
        evidence: { text: '林岚在记录末尾写下核查安排。林岚更正记录：原定安排取消。' },
      }],
    }), makeContext(blankWithSpaces))).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')

    const crossParaNormalized = '林岚到了北塔。\n\n周研走了。'
    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: '北塔' },
        evidence: { text: '林岚到了北塔.\n\n周研走了.' },
      }],
    }), makeContext(crossParaNormalized))).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')

    const trailingSpaceCrossPara = '林岚冷声说：“快走！” \n\n周研点了点头。'
    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { recentEvents: '催促周研离开' },
        evidence: { text: '林岚冷声说：“快走！”\n\n周研点了点头。' },
      }],
    }), makeContext(trailingSpaceCrossPara))).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')

    const exactOffsetParsed = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { recentEvents: '催促周研离开' },
        evidence: { start: 0, end: trailingSpaceCrossPara.length, text: trailingSpaceCrossPara },
      }],
    }), makeContext(trailingSpaceCrossPara))
    expect(exactOffsetParsed.updates[0]!.evidence).toEqual({
      start: 0,
      end: trailingSpaceCrossPara.length,
      text: trailingSpaceCrossPara,
    })
  })

  it('空或纯空白 evidence.text 归为 missing 诊断而不归为 offset-mismatch', () => {
    const ctx = makeContext('林岚进入北塔。')
    for (const evidence of [{ text: '' }, { text: '   ' }, {}]) {
      const diag = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
        updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence }],
      }), ctx)
      expect(diag.rejected).toHaveLength(1)
      expect(diag.rejected[0]).toMatchObject({
        code: 'FINALIZED_CHARACTER_EVIDENCE_INVALID',
        reasonKind: 'evidence-missing',
      })
      let thrown: unknown
      try {
        parseFinalizedCharacterStateResponse(JSON.stringify({
          updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence }],
        }), ctx)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toMatchObject({
        code: 'FINALIZED_CHARACTER_EVIDENCE_INVALID',
        reason: 'missing',
      })
    }
  })
})

describe('#1642 目标 2：安全 JSON 提取、小模型字段归一、同章重复合并与单角色隔离解析', () => {
  it('剥离思考标签、前后解释文字与尾逗号，将空数组 [] 归一为空更新并拒收缺失 updates 的 {}', () => {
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

    expect(() => parseFinalizedCharacterStateResponse('{}', ctx)).toThrow('FINALIZED_CHARACTER_UPDATES_INVALID')
    expect(parseFinalizedCharacterStateResponse('[]', ctx)).toEqual({ updates: [], unresolved: [], relations: [] })
    expect(() => parseFinalizedCharacterStateResponse('{"updates": [', ctx)).toThrow(SyntaxError)
  })

  it('多 fenced JSON 块歧义拒绝而不盲选首块；合法 JSON 内字面 think 标签保留；支持孤立 </think> 与说明中 [1]/[] 干扰', () => {
    const content = '纸条写着<think>暗号</think>，林岚抵达青石镇。'
    const ctx = makeContext(content)

    const twoFences = [
      '示例：',
      '```json',
      '{}',
      '```',
      '实际结果：',
      '```json',
      JSON.stringify({ updates: [{ characterId: 'char-lin', currentState: { location: '青石镇' }, evidence: { text: content } }] }),
      '```',
    ].join('\n')
    expect(() => parseFinalizedCharacterStateResponse(twoFences, ctx)).toThrow(SyntaxError)

    const literalThinkJson = JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { recentEvents: '看到<think>暗号</think>' },
        evidence: { text: content },
      }],
    })
    const literalParsed = parseFinalizedCharacterStateResponse(literalThinkJson, ctx)
    expect(literalParsed.updates[0]!.currentState.recentEvents).toBe('看到<think>暗号</think>')
    expect(literalParsed.updates[0]!.evidence.text).toBe(content)

    const outerAndInnerThink = `<think>先分析本章内容</think>\n${literalThinkJson}`
    const outerAndInnerParsed = parseFinalizedCharacterStateResponse(outerAndInnerThink, ctx)
    expect(outerAndInnerParsed.updates[0]!.currentState.recentEvents).toBe('看到<think>暗号</think>')

    const orphanThink = `思考过程：检查林岚位置。\n</think>\n${JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '青石镇' }, evidence: { text: content } }],
    })}`
    expect(parseFinalizedCharacterStateResponse(orphanThink, ctx).updates[0]!.currentState.location).toBe('青石镇')

    const withCitationAndEmptyArr = `根据第[1]段（relations: []，注意[无其他变化），更新如下：\n${JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '青石镇' }, evidence: { text: content } }],
    })}`
    expect(parseFinalizedCharacterStateResponse(withCitationAndEmptyArr, ctx).updates[0]!.currentState.location).toBe('青石镇')

    expect(() => parseFinalizedCharacterStateResponse('<think>未闭合思考 {"updates":[]}', ctx)).toThrow(SyntaxError)
    expect(() => parseFinalizedCharacterStateResponse('{"updates":[{"characterId":"char-lin","currentState":{},"evidence":{"text":"x"}}]', ctx)).toThrow(SyntaxError)
    expect(() => parseFinalizedCharacterStateResponse('{"updates":[{"characterId":"char-lin","bad":foo,"currentState":{"location":"北塔"}}]}', ctx)).toThrow(SyntaxError)
  })

  it('兼容缺失 currentState 的纯 keyItemsDelta、别名、null/字符章号、无变化占位与 keyItemsDelta 同义词/数值串', () => {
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
            { op: 'consume', item: '干粮', delta: '-1' },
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
          currentState: { powerLevel: '筑基三层', updatedAtChapter: null },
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
        { op: 'acquire', item: '回春丹', quantity: 2, unit: '瓶', detail: '每瓶3颗' },
        { op: 'remove', item: '破布袋' },
        { op: 'consume', item: '干粮', delta: -1 },
      ],
    })
    expect(applyKeyItemsDelta('', parsed.updates[0]!.keyItemsDelta!)).toContain('银票（50两）')
    expect(parsed.unresolved).toHaveLength(1)
    expect(parsed.unresolved[0]).toMatchObject({
      displayName: '新出场掌柜',
      currentState: { powerLevel: '筑基三层' },
      reason: 'name-only',
    })

    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '玉佩、钥匙' }], 0)).toThrow(FinalizedKeyItemSeparatorError)
    expect(() => parseKeyItemsDelta([{ op: 'constructor', item: '玄铁剑' }], 0)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: '__proto__', item: '玄铁剑' }], 0)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'toString', item: '玄铁剑' }], 0)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'use', item: '玄铁剑', detail: '斩断铁锁' }], 0)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'use', item: '回春丹', detail: '服下一颗，剩余2颗' }], 0)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'use', item: '干粮', delta: '-1' }], 0)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
  })

  it('同章同 characterId 安全合并：按原文顺序合并且空串不覆写前项；双 delta/双全量/重叠冲突均判 DUPLICATE_ID', () => {
    const content = '林岚先来到北塔，拿到铜钥匙。随后林岚转去南门，神色疲惫。'
    const ctx = makeContext(content)
    const outOfOrderMerged = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        {
          characterId: 'char-lin',
          currentState: { location: '南门', physicalState: '', recentEvents: '转去南门。' },
          evidence: { text: '随后林岚转去南门，神色疲惫。' },
        },
        {
          characterId: 'char-lin',
          currentState: { location: '北塔', physicalState: '左臂轻伤', recentEvents: '到达北塔。' },
          keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
          evidence: { text: '林岚先来到北塔，拿到铜钥匙。' },
        },
      ],
    }), ctx)

    expect(outOfOrderMerged.updates).toHaveLength(1)
    expect(outOfOrderMerged.updates[0]).toEqual({
      characterId: 'char-lin',
      currentState: { location: '南门', physicalState: '左臂轻伤', recentEvents: '到达北塔；转去南门。' },
      keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
      evidence: {
        start: content.indexOf('随后林岚转去南门，神色疲惫。'),
        end: content.length,
        text: '随后林岚转去南门，神色疲惫。',
      },
    })

    const doubleDelta = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [
        {
          characterId: 'char-lin',
          currentState: { recentEvents: '付银票' },
          keyItemsDelta: [{ op: 'consume', item: '银票', delta: -20, unit: '两' }],
          evidence: { text: '林岚先来到北塔，拿到铜钥匙。' },
        },
        {
          characterId: 'char-lin',
          currentState: { recentEvents: '离塔' },
          keyItemsDelta: [{ op: 'consume', item: '银票', delta: -20, unit: '两' }],
          evidence: { text: '随后林岚转去南门，神色疲惫。' },
        },
      ],
    }), ctx)
    expect(doubleDelta.updates).toEqual([])
    expect(doubleDelta.rejected).toEqual([
      expect.objectContaining({ updateIndex: 1, code: 'FINALIZED_CHARACTER_DUPLICATE_ID', reasonKind: 'duplicate-id' }),
    ])

    const doubleFullKeyItems = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [
        {
          characterId: 'char-lin',
          currentState: { keyItems: '铜钥匙' },
          evidence: { text: '林岚先来到北塔，拿到铜钥匙。' },
        },
        {
          characterId: 'char-lin',
          currentState: { keyItems: '地图' },
          evidence: { text: '随后林岚转去南门，神色疲惫。' },
        },
      ],
    }), ctx)
    expect(doubleFullKeyItems.updates).toEqual([])
    expect(doubleFullKeyItems.rejected).toEqual([
      expect.objectContaining({ updateIndex: 1, code: 'FINALIZED_CHARACTER_DUPLICATE_ID', reasonKind: 'duplicate-id' }),
    ])

    const overlappingConflict = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [
        {
          characterId: 'char-lin',
          currentState: { location: '北塔' },
          evidence: { text: '林岚先来到北塔，拿到铜钥匙。' },
        },
        {
          characterId: 'char-lin',
          currentState: { location: '南门' },
          evidence: { text: '林岚先来到北塔，拿到铜钥匙。' },
        },
      ],
    }), ctx)
    expect(overlappingConflict.updates).toEqual([])
    expect(overlappingConflict.rejected).toEqual([
      expect.objectContaining({ updateIndex: 1, code: 'FINALIZED_CHARACTER_DUPLICATE_ID', reasonKind: 'duplicate-id' }),
    ])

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
          evidence: { text: '随后林岚转去南门，神色疲惫。' },
        },
        {
          characterId: 'char-zhou',
          currentState: { location: '北塔' },
          evidence: { text: '林岚先来到北塔，拿到铜钥匙。' },
        },
      ],
    }), ctx)
    expect(conflicting.updates.map(u => u.characterId)).toEqual(['char-zhou'])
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

  it('parseFinalizedCharacterStateResponsePartial 分离合法与失败项、全失败返回错误，并按 rejected characterId 精确过滤同名共享标签 unresolved', () => {
    const content = '林岚进入北塔。周研站在渡口。王五提灯巡夜。另一位王五在库房清点账册。陌生掌柜在门前迎客。'
    const ctx = makeContext(content, [
      { characterId: 'char-wang-1', displayNameSnapshot: '王五', aliases: [], fields: [] },
      { characterId: 'char-wang-2', displayNameSnapshot: '王五', aliases: [], fields: [] },
    ])

    const cleanRaw = JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔。' } }],
    })
    const cleanPartial = parseFinalizedCharacterStateResponsePartial(cleanRaw, ctx)
    expect(cleanPartial.ok).toBe(true)
    if (!cleanPartial.ok) throw new Error('expected ok')
    expect(cleanPartial.rejectedItems).toEqual([])
    expect(cleanPartial.response).toEqual(parseFinalizedCharacterStateResponse(cleanRaw, ctx))

    const emptyPartial = parseFinalizedCharacterStateResponsePartial('{"updates":[]}', ctx)
    expect(emptyPartial).toEqual({ ok: true, response: { updates: [], unresolved: [], relations: [] }, rejectedItems: [] })

    const mixedRaw = JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔。' } },
        { characterId: 'char-zhou', currentState: { location: '渡口' } },
        { name: '周研', currentState: { recentEvents: '在渡口停留' }, evidence: { text: '周研站在渡口。' } },
        { characterId: 'char-wang-1', currentState: { recentEvents: '提灯巡夜' }, evidence: { text: '王五提灯巡夜。' } },
        { characterId: 'char-wang-2', currentState: { recentEvents: '清点账册' }, evidence: { text: '另一位王五在库房清点账册。' } },
        { characterId: 'char-wang-2', currentState: { location: { bad: true } }, evidence: { text: '另一位王五在库房清点账册。' } },
        { name: '陌生掌柜', currentState: { location: '门前' }, evidence: { text: '陌生掌柜在门前迎客。' } },
      ],
      relations: [
        { source: 'char-lin', target: 'char-zhou', relation: '对峙', evidence: { text: '林岚进入北塔。' } },
      ],
    })
    const partial = parseFinalizedCharacterStateResponsePartial(mixedRaw, ctx)
    expect(partial.ok).toBe(true)
    if (!partial.ok) throw new Error('expected partial ok')
    expect(partial.response.updates.map(item => item.characterId)).toEqual(['char-lin'])
    expect(partial.response.relations).toEqual([])
    expect(partial.response.unresolved.map(item => item.selectionKey)).toEqual(['update:3', 'update:6'])
    expect(partial.response.unresolved.map(item => item.displayName)).toEqual(['王五', '陌生掌柜'])
    expect(partial.rejectedItems.map(item => ({ characterId: item.characterId, code: item.code }))).toEqual([
      { characterId: 'char-zhou', code: 'FINALIZED_CHARACTER_EVIDENCE_MISSING' },
      { characterId: 'char-wang-2', code: 'FINALIZED_CHARACTER_FIELD_INVALID' },
    ])

    const allFailed = parseFinalizedCharacterStateResponsePartial(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { location: '北塔' } },
        { characterId: 'char-zhou', currentState: { location: { bad: true } }, evidence: { text: '周研站在渡口。' } },
      ],
    }), ctx)
    expect(allFailed.ok).toBe(false)
    if (!allFailed.ok) expect(allFailed.error.message).toBe('FINALIZED_CHARACTER_EVIDENCE_MISSING')

    const syntaxBroken = parseFinalizedCharacterStateResponsePartial('{"updates": [', ctx)
    expect(syntaxBroken.ok).toBe(false)
    if (!syntaxBroken.ok) expect(syntaxBroken.error).toBeInstanceOf(SyntaxError)

    const missingUpdates = parseFinalizedCharacterStateResponsePartial('{}', ctx)
    expect(missingUpdates.ok).toBe(false)
    if (!missingUpdates.ok) expect(missingUpdates.error.message).toBe('FINALIZED_CHARACTER_UPDATES_INVALID')
  })

  it('parseFinalizedCharacterStateResponsePartial 禁止仅含空白 displayName 的未知 ID 撑起空壳部分提交', () => {
    const content = '林岚进入北塔。周研站在渡口。'
    const ctx = makeContext(content)
    const shellOnly = parseFinalizedCharacterStateResponsePartial(JSON.stringify({
      updates: [
        { characterId: 'char-zhou', currentState: { location: '渡口' } },
        { characterId: 'unknown-ghost', name: '   ', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔。' } },
      ],
    }), ctx)
    expect(shellOnly.ok).toBe(false)
    if (!shellOnly.ok) expect(shellOnly.error.message).toBe('FINALIZED_CHARACTER_EVIDENCE_MISSING')

    const cleanEmpty = parseFinalizedCharacterStateResponsePartial('{"updates":[]}', ctx)
    expect(cleanEmpty).toEqual({ ok: true, response: { updates: [], unresolved: [], relations: [] }, rejectedItems: [] })
  })

  it('parseFinalizedCharacterStateResponsePartial 仅对已知 ID 走显式短路，被拒角色套未知 ID 仍按 candidateIds 拦截且不误杀同名他角', () => {
    const content = '林岚进入北塔。周研站在渡口。王五提灯巡夜。另一位王五清点账册。'
    const ctx = makeContext(content, [
      { characterId: 'char-wang-1', displayNameSnapshot: '王五', aliases: [], fields: [] },
      { characterId: 'char-wang-2', displayNameSnapshot: '王五', aliases: [], fields: [] },
    ])
    const forgedUnknownId = parseFinalizedCharacterStateResponsePartial(JSON.stringify({
      updates: [
        { characterId: 'char-zhou', currentState: { location: '渡口' } },
        { characterId: 'unknown-zhou-alias', name: '周研', currentState: { recentEvents: '在渡口停留' }, evidence: { text: '周研站在渡口。' } },
      ],
    }), ctx)
    expect(forgedUnknownId.ok).toBe(false)
    if (!forgedUnknownId.ok) expect(forgedUnknownId.error.message).toBe('FINALIZED_CHARACTER_EVIDENCE_MISSING')

    const keepSameNameKnown = parseFinalizedCharacterStateResponsePartial(JSON.stringify({
      updates: [
        { characterId: 'char-zhou', currentState: { location: '渡口' } },
        { characterId: 'unknown-zhou-alias', name: '周研', currentState: { recentEvents: '在渡口停留' }, evidence: { text: '周研站在渡口。' } },
        { characterId: 'char-wang-1', currentState: { recentEvents: '提灯巡夜' }, evidence: { text: '王五提灯巡夜。' } },
        { characterId: 'char-wang-2', currentState: { location: { bad: true } }, evidence: { text: '另一位王五清点账册。' } },
      ],
    }), ctx)
    expect(keepSameNameKnown.ok).toBe(true)
    if (!keepSameNameKnown.ok) throw new Error('expected ok')
    expect(keepSameNameKnown.response.unresolved.map(item => item.selectionKey)).toEqual(['update:2'])
  })

  it('parseFinalizedCharacterStateResponsePartial 在 characterId/id 别名冲突时不连坐无辜角色的合法关系与更新', () => {
    const content = '林岚进入北塔。周研站在渡口。王五提灯巡夜。'
    const ctx = makeContext(content, [
      { characterId: 'char-wang', displayNameSnapshot: '王五', aliases: [], fields: [] },
    ])
    const namedConflict = parseFinalizedCharacterStateResponsePartial(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔。' } },
        { characterId: 'char-zhou', id: 'char-lin', name: '周研', currentState: { location: '渡口' }, evidence: { text: '周研站在渡口。' } },
        { characterId: 'char-wang', currentState: { location: '南门' }, evidence: { text: '王五提灯巡夜。' } },
      ],
      relations: [
        { source: 'char-lin', target: 'char-wang', relation: '同行', evidence: { text: '林岚进入北塔。' } },
        { source: 'char-zhou', target: 'char-wang', relation: '对峙', evidence: { text: '周研站在渡口。' } },
      ],
    }), ctx)
    expect(namedConflict.ok).toBe(true)
    if (!namedConflict.ok) throw new Error('expected ok')
    expect(namedConflict.response.updates.map(item => item.characterId)).toEqual(['char-lin', 'char-wang'])
    expect(namedConflict.response.relations).toEqual([
      expect.objectContaining({ sourceId: 'char-lin', targetId: 'char-wang', relation: '同行' }),
    ])
    expect(namedConflict.rejectedItems).toEqual([
      expect.objectContaining({ updateIndex: 1, characterId: 'char-zhou', characterName: '周研', code: 'FINALIZED_CHARACTER_FIELD_INVALID' }),
    ])

    const unnamedConflict = parseFinalizedCharacterStateResponsePartial(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔。' } },
        { character_id: 'char-zhou', id: 'char-lin', currentState: { location: '渡口' }, evidence: { text: '周研站在渡口。' } },
        { characterId: 'char-zhou', currentState: { location: '渡口' }, evidence: { text: '周研站在渡口。' } },
        { characterId: 'char-wang', currentState: { location: '南门' }, evidence: { text: '王五提灯巡夜。' } },
      ],
      relations: [
        { source: 'char-lin', target: 'char-wang', relation: '同行', evidence: { text: '林岚进入北塔。' } },
      ],
    }), ctx)
    expect(unnamedConflict.ok).toBe(true)
    if (!unnamedConflict.ok) throw new Error('expected ok')
    expect(unnamedConflict.response.updates.map(item => item.characterId)).toEqual(['char-wang'])
    expect(unnamedConflict.response.relations).toEqual([
      expect.objectContaining({ sourceId: 'char-lin', targetId: 'char-wang', relation: '同行' }),
    ])
    expect(unnamedConflict.rejectedItems).toEqual([
      expect.objectContaining({
        updateIndex: 1,
        characterId: 'char-zhou',
        characterName: '周研',
        code: 'FINALIZED_CHARACTER_FIELD_INVALID',
        reasonKind: 'field-invalid',
        field: 'characterId',
        detail: 'conflicting character identity aliases',
      }),
      expect.objectContaining({
        updateIndex: 1,
        characterId: 'char-lin',
        characterName: '林岚',
        code: 'FINALIZED_CHARACTER_FIELD_INVALID',
        reasonKind: 'field-invalid',
        field: 'characterId',
        detail: 'conflicting character identity aliases',
      }),
    ])
  })

  it('STATE_OUTPUT_CONTRACT 明确要求只返回 evidence.text，不再诱发手算 start/end', () => {
    const zhContract = finalizedCharacterOutputContract('zh-CN')
    const enContract = finalizedCharacterOutputContract('en-US')
    expect(zhContract).toContain('不要输出 start 或 end')
    expect(zhContract).not.toContain('若提供 start/end')
    expect(enContract).toContain('do not output start or end')
    expect(enContract).not.toContain('If you supply start/end')
  })

  it('严禁静默吞掉非空未知状态键或增量键，且拒绝 currentState 非字符串数字类型', () => {
    const content = '林岚进入北塔拿到铜钥匙。周研站在渡口。'
    const ctx = makeContext(content)
    const invalidPayloads = [
      {
        updates: [{
          character_id: 'char-lin',
          currentState: { recent_events: '进入北塔拿到铜钥匙', physical_state: '左臂重伤', power_level: '筑基中期' },
          key_items_delta: [{ op: 'acquire', item: '铜钥匙' }],
          evidence: { text: '林岚进入北塔拿到铜钥匙。' },
        }],
      },
      {
        updates: [{
          characterId: 'char-lin',
          currentState: { status: '重伤濒死', items: '铜钥匙' },
          evidence: { text: '林岚进入北塔拿到铜钥匙。' },
        }],
      },
      {
        updates: [{
          characterId: 'char-lin',
          currentState: { keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }] },
          evidence: { text: '林岚进入北塔拿到铜钥匙。' },
        }],
      },
      {
        updates: [{
          characterId: 'char-lin',
          currentState: { 位置: '北塔', 近期事件: '拿到铜钥匙' },
          evidence: { text: '林岚进入北塔拿到铜钥匙。' },
        }],
      },
      {
        updates: [{
          characterId: 'char-lin',
          currentState: {},
          key_items_delta: [{ op: 'acquire', item: '铜钥匙' }],
          evidence: { text: '林岚进入北塔拿到铜钥匙。' },
        }],
      },
      {
        updates: [{
          characterId: 'char-lin',
          currentState: { location: 7 },
          evidence: { text: '林岚进入北塔拿到铜钥匙。' },
        }],
      },
      {
        updates: [{
          characterId: 'char-lin',
          currentState: { powerLevel: 3 },
          evidence: { text: '林岚进入北塔拿到铜钥匙。' },
        }],
      },
    ]
    for (const payload of invalidPayloads) {
      expect(() => parseFinalizedCharacterStateResponse(JSON.stringify(payload), ctx))
        .toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    }
  })

  it('parseKeyItemsDelta 拆分括号附注并保留主单位护栏，拒绝非法数值串与带数值非法单位', () => {
    const pillsDelta = parseKeyItemsDelta([{ op: 'gain', item: '回春丹', quantity: '2', unit: '瓶（每瓶3颗）' }], 0)!
    expect(pillsDelta).toEqual([{ op: 'acquire', item: '回春丹', quantity: 2, unit: '瓶', detail: '每瓶3颗' }])
    const afterCh1 = applyKeyItemsDelta('', pillsDelta)
    expect(afterCh1).toBe('回春丹（2瓶，每瓶3颗）')
    const ch2CrossUnit = parseKeyItemsDelta([{ op: 'consume', item: '回春丹', delta: -1, unit: '颗' }], 0)!
    expect(applyKeyItemsDelta(afterCh1, ch2CrossUnit)).toBe('回春丹（2瓶，每瓶3颗）')
    const ch2SameUnit = parseKeyItemsDelta([{ op: 'consume', item: '回春丹', delta: -1, unit: '瓶' }], 0)!
    expect(applyKeyItemsDelta(afterCh1, ch2SameUnit)).toBe('回春丹（1瓶，每瓶3颗）')

    const silverConsume = parseKeyItemsDelta([{ op: 'consume', item: '银票', delta: -20, unit: '两（碎银）' }], 0)!
    expect(silverConsume).toEqual([{ op: 'consume', item: '银票', delta: -20, unit: '两', detail: '碎银' }])
    expect(applyKeyItemsDelta('银票（100文）', silverConsume)).toBe('银票（100文）')

    const silverAcquire = parseKeyItemsDelta([{ op: 'acquire', item: '银票', quantity: 50, unit: '两（折银）' }], 0)!
    expect(applyKeyItemsDelta('银票（100文）', silverAcquire)).toBe('银票（100文）')

    const kgApprox = parseKeyItemsDelta([{ op: 'consume', item: '银票', delta: -5, unit: 'kg (approx)' }], 0)!
    expect(kgApprox).toEqual([{ op: 'consume', item: '银票', delta: -5, unit: 'kg', detail: 'approx' }])
    expect(applyKeyItemsDelta('银票（100两）', kgApprox)).toBe('银票（100两）')

    for (const badUnit of ['0两', '+两', '.两', '123', 'pts:bad', 'kg - approx']) {
      expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '银票', quantity: 1, unit: badUnit }], 0))
        .toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    }
    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '令牌', unit: '123' }], 0))
      .toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(parseKeyItemsDelta([{ op: 'acquire', item: '令牌', unit: 'pts:special' }], 0))
      .toEqual([{ op: 'acquire', item: '令牌', detail: 'pts:special' }])

    expect(() => parseKeyItemsDelta([{ op: 'acquire', item: '银票', quantity: '1000000000.00000001', unit: '两' }], 0))
      .toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'update', item: '灵砂', delta: '0.00000100000000000000001', unit: '两' }], 0))
      .toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(parseKeyItemsDelta([{ op: 'acquire', item: '银票', quantity: '1000000000.000000', unit: '两' }], 0))
      .toEqual([{ op: 'acquire', item: '银票', quantity: 1_000_000_000, unit: '两' }])
  })

  it('拒绝围栏与未加围栏竞争 JSON 以及裸对象数组配空对象，避免静默丢更新', () => {
    const content = '林岚进入北塔拿到铜钥匙。周研站在渡口。'
    const ctx = makeContext(content)
    const validUpdate = { characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔拿到铜钥匙。' } }

    const fencedPlusUnfenced = [
      '示例：',
      '```json',
      '{}',
      '```',
      JSON.stringify({ updates: [validUpdate] }),
    ].join('\n')
    expect(() => parseFinalizedCharacterStateResponse(fencedPlusUnfenced, ctx)).toThrow(SyntaxError)

    const emptyFencePlusUnfenced = [
      '```json',
      '{"updates":[]}',
      '```',
      JSON.stringify({ updates: [validUpdate] }),
    ].join('\n')
    expect(() => parseFinalizedCharacterStateResponse(emptyFencePlusUnfenced, ctx)).toThrow(SyntaxError)

    const bareArrayAndEmptyObj = `updates: ${JSON.stringify([validUpdate])}\nrelations: {}`
    expect(() => parseFinalizedCharacterStateResponse(bareArrayAndEmptyObj, ctx)).toThrow(SyntaxError)

    const bareArrayAndEmptyUpdates = `updates: ${JSON.stringify([validUpdate])}\n{"updates":[]}`
    expect(() => parseFinalizedCharacterStateResponse(bareArrayAndEmptyUpdates, ctx)).toThrow(SyntaxError)
  })

  it('单角色原子隔离：同角色任一失败或冲突重复均整体撤出 updates，仅保留干净角色', () => {
    const content = '林岚先来到北塔，拿到铜钥匙。随后林岚转去南门。周研站在渡口。'
    const ctx = makeContext(content)

    const passThenFail = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚先来到北塔，拿到铜钥匙。' } },
        { characterId: 'char-lin', currentState: { location: '南门' }, evidence: { text: '不存在的伪造句子' } },
        { characterId: 'char-zhou', currentState: { location: '渡口' }, evidence: { text: '周研站在渡口。' } },
      ],
    }), ctx)
    expect(passThenFail.updates.map(u => u.characterId)).toEqual(['char-zhou'])
    expect(passThenFail.rejected).toEqual([
      expect.objectContaining({ updateIndex: 1, characterId: 'char-lin', code: 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE' }),
    ])

    const failThenPass = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { location: { bad: true } }, evidence: { text: '林岚先来到北塔，拿到铜钥匙。' } },
        { characterId: 'char-lin', currentState: { location: '南门' }, evidence: { text: '随后林岚转去南门。' } },
        { characterId: 'char-zhou', currentState: { location: '渡口' }, evidence: { text: '周研站在渡口。' } },
      ],
    }), ctx)
    expect(failThenPass.updates.map(u => u.characterId)).toEqual(['char-zhou'])
    expect(failThenPass.rejected).toEqual([
      expect.objectContaining({ updateIndex: 0, characterId: 'char-lin', code: 'FINALIZED_CHARACTER_FIELD_INVALID' }),
    ])

    const clearThenDeltaConflict = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { keyItems: '' }, evidence: { text: '林岚先来到北塔，拿到铜钥匙。' } },
        { characterId: 'char-lin', currentState: { location: '南门' }, keyItemsDelta: [{ op: 'acquire', item: '地图' }], evidence: { text: '随后林岚转去南门。' } },
        { characterId: 'char-zhou', currentState: { location: '渡口' }, evidence: { text: '周研站在渡口。' } },
      ],
    }), ctx)
    expect(clearThenDeltaConflict.updates.map(u => u.characterId)).toEqual(['char-zhou'])
    expect(clearThenDeltaConflict.rejected).toEqual([
      expect.objectContaining({ updateIndex: 1, characterId: 'char-lin', code: 'FINALIZED_CHARACTER_DUPLICATE_ID' }),
    ])
  })

  it('带说明前缀或围栏响应中完整保留合法 JSON 字符串内的字面 think 与闭合标签', () => {
    const content = '林岚抄下 </think> 标签后离开北塔。周研站在渡口。'
    const ctx = makeContext(content)

    const withPrefix = `以下是更新：\n${JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { recentEvents: '看到</think>暗号' }, evidence: { text: '林岚抄下 </think> 标签后离开北塔。' } }],
    })}`
    expect(parseFinalizedCharacterStateResponse(withPrefix, ctx).updates[0]!.currentState.recentEvents).toBe('看到</think>暗号')

    const fenced = [
      '```json',
      JSON.stringify({
        updates: [{ characterId: 'char-lin', currentState: { recentEvents: '抄下</think>标签' }, evidence: { text: '林岚抄下 </think> 标签后离开北塔。' } }],
      }),
      '```',
    ].join('\n')
    const fencedParsed = parseFinalizedCharacterStateResponse(fenced, ctx)
    expect(fencedParsed.updates[0]!.currentState.recentEvents).toBe('抄下</think>标签')
    expect(fencedParsed.updates[0]!.evidence.text).toBe('林岚抄下 </think> 标签后离开北塔。')

    const nonLeadingThinkWithBrace = `说明：<think>参考示例 {"a":1}</think>\n${JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { recentEvents: '看到<think>暗号</think>' }, evidence: { text: '林岚抄下 </think> 标签后离开北塔。' } }],
    })}`
    expect(parseFinalizedCharacterStateResponse(nonLeadingThinkWithBrace, ctx).updates[0]!.currentState.recentEvents)
      .toBe('看到<think>暗号</think>')

    const prefixTwoUpdates = `以下是更新：\n${JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { recentEvents: '看到</think>暗号' }, evidence: { text: '林岚抄下 </think> 标签后离开北塔。' } },
        { characterId: 'char-zhou', currentState: { location: '渡口' }, evidence: { text: '周研站在渡口。' } },
      ],
    })}`
    const twoParsed = parseFinalizedCharacterStateResponse(prefixTwoUpdates, ctx)
    expect(twoParsed.updates).toHaveLength(2)
    expect(twoParsed.updates[0]!.currentState.recentEvents).toBe('看到</think>暗号')
  })

  it('同章合并按完整事件句去重且重叠冲突仅按实际重叠来源项逐项比对', () => {
    const reversalContent = '林岚在门外徘徊，尚未抵达北塔。随后林岚推门抵达北塔。'
    const reversalParsed = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { recentEvents: '尚未抵达北塔' }, evidence: { text: '林岚在门外徘徊，尚未抵达北塔。' } },
        { characterId: 'char-lin', currentState: { recentEvents: '抵达北塔' }, evidence: { text: '随后林岚推门抵达北塔。' } },
      ],
    }), makeContext(reversalContent))
    expect(reversalParsed.updates[0]!.currentState.recentEvents).toBe('尚未抵达北塔；抵达北塔')

    const exactClauseDup = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { recentEvents: '抵达北塔；拿到钥匙。' }, evidence: { text: '林岚在门外徘徊，尚未抵达北塔。' } },
        { characterId: 'char-lin', currentState: { recentEvents: '拿到钥匙；检查门锁' }, evidence: { text: '随后林岚推门抵达北塔。' } },
      ],
    }), makeContext(reversalContent))
    expect(exactClauseDup.updates[0]!.currentState.recentEvents).toBe('抵达北塔；拿到钥匙；检查门锁')

    const roundTripContent = 'Lin stayed at home. Lin left home for the pier. Lin returned home at dusk.'
    const consecutiveDup = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { recentEvents: 'At home.' }, evidence: { text: 'Lin stayed at home.' } },
        { characterId: 'char-lin', currentState: { recentEvents: 'At home; At home' }, evidence: { text: 'Lin left home for the pier.' } },
      ],
    }), makeContext(roundTripContent))
    expect(consecutiveDup.updates[0]!.currentState.recentEvents).toBe('At home.')

    const roundTripReturn = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { recentEvents: 'At home' }, evidence: { text: 'Lin stayed at home.' } },
        { characterId: 'char-lin', currentState: { recentEvents: 'Left home' }, evidence: { text: 'Lin left home for the pier.' } },
        { characterId: 'char-lin', currentState: { recentEvents: 'At home' }, evidence: { text: 'Lin returned home at dusk.' } },
      ],
    }), makeContext(roundTripContent))
    expect(roundTripReturn.updates[0]!.currentState.recentEvents).toBe('At home; Left home; At home')

    const threeStepContent = '林岚来到北塔。林岚渐感疲惫，随后林岚走到南门。'
    const threeStepParsed = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚来到北塔。' } },
        { characterId: 'char-lin', currentState: { physicalState: '疲惫' }, evidence: { text: '林岚渐感疲惫，随后林岚走到南门。' } },
        { characterId: 'char-lin', currentState: { location: '南门' }, evidence: { text: '随后林岚走到南门。' } },
      ],
    }), makeContext(threeStepContent))
    expect(threeStepParsed.updates).toHaveLength(1)
    expect(threeStepParsed.updates[0]!.currentState).toEqual({ location: '南门', physicalState: '疲惫' })

    const realOverlapConflict = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚来到北塔。林岚渐感疲惫' } },
        { characterId: 'char-lin', currentState: { physicalState: '疲惫' }, evidence: { text: '林岚渐感疲惫，随后林岚走到南门。' } },
        { characterId: 'char-lin', currentState: { location: '南门' }, evidence: { text: '林岚渐感疲惫，随后林岚走到南门。' } },
      ],
    }), makeContext(threeStepContent))
    expect(realOverlapConflict.updates).toEqual([])
    expect(realOverlapConflict.rejected).toEqual([
      expect.objectContaining({ updateIndex: 2, characterId: 'char-lin', code: 'FINALIZED_CHARACTER_DUPLICATE_ID' }),
    ])
  })

  it('保留非 ASCII 拉丁词间空格边界、拦截带精确偏移的空白证据并支持 6 点省略号等价', () => {
    const latinContent = 'Lin waited outside café noir until dawn.'
    const latinCtx = makeContext(latinContent)
    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: 'café noir' }, evidence: { text: 'Lin waited outside cafénoir until dawn.' } }],
    }), latinCtx)).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')
    expect(parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: 'café noir' }, evidence: { text: 'Lin waited outside café   noir until dawn.' } }],
    }), latinCtx).updates[0]!.evidence.text).toBe(latinContent)

    const blankContent = '  林岚进入北塔。\n\n周研站在渡口。'
    const blankCtx = makeContext(blankContent)
    for (const blankEvidence of [{ start: 0, end: 2, text: '  ' }, { start: 9, end: 11, text: '\n\n' }]) {
      const diag = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
        updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence: blankEvidence }],
      }), blankCtx)
      expect(diag.rejected).toEqual([
        expect.objectContaining({ code: 'FINALIZED_CHARACTER_EVIDENCE_INVALID', reasonKind: 'evidence-missing' }),
      ])
    }

    const ellipsisContent = '林岚低声道：“别再追问了……”'
    const ellipsisParsed = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { recentEvents: '制止追问' }, evidence: { text: '林岚低声道:"别再追问了......"' } }],
    }), makeContext(ellipsisContent))
    expect(ellipsisParsed.updates[0]!.evidence.text).toBe(ellipsisContent)
  })

  it('拒收损坏围栏、损坏平衡 JSON 对象与散落正文 []，防止静默丢更新', () => {
    const content = '林岚说：“快走！”然后离开北塔。周研留在旧站。'
    const ctx = makeContext(content)
    const brokenFenceWithProseEmptyArr = [
      '说明：relations 为 []，updates 如下：',
      '```json',
      '{"updates":[{"characterId":"char-lin","currentState":{"recentEvents":"林岚说"快走""},"evidence":{"text":"林岚说：“快走！”"}}]}',
      '```',
    ].join('\n')
    const unfencedProseEmptyArrWithBrokenObj = '本章无新增关系 relations: []，角色更新：\n{"updates":[{"characterId":"char-lin","currentState":{"recentEvents":"林岚说"快走""}}]}'
    const brokenFencePlusEmptyArrFence = [
      '```json',
      '{"updates":[{"characterId":"char-lin","currentState":{"recentEvents":"林岚说"快走""},"evidence":{"text":"林岚说：“快走！”"}}]}',
      '```',
      '```json',
      '[]',
      '```',
    ].join('\n')
    const brokenFencePlusEmptyUpdatesFence = [
      '```json',
      '{"updates":[{"characterId":"char-lin","currentState":{"recentEvents":"林岚说"快走""},"evidence":{"text":"林岚说：“快走！”"}}]}',
      '```',
      '```json',
      '{"updates":[]}',
      '```',
    ].join('\n')
    const prefixEmptyUpdatesWithBrokenObj = '按规则无变化时返回 {"updates":[]}，本章更新如下：\n{"updates":[{"characterId":"char-lin","currentState":{"recentEvents":"林岚说"快走""},"evidence":{"text":"林岚说：“快走！”"}}]}'
    const twoObjectsSecondBroken = '{"updates":[{"characterId":"char-lin","currentState":{"location":"北塔"},"evidence":{"text":"林岚说：“快走！”然后离开北塔。"}}]}\n{"updates":[{"characterId":"char-zhou","location":南门}]}'
    const refusalTextWithEmptyArr = '抱歉，我无法解析本章内容（newCharacters: []），请重新提供正文。'

    for (const malformed of [
      brokenFenceWithProseEmptyArr,
      unfencedProseEmptyArrWithBrokenObj,
      brokenFencePlusEmptyArrFence,
      brokenFencePlusEmptyUpdatesFence,
      prefixEmptyUpdatesWithBrokenObj,
      twoObjectsSecondBroken,
      refusalTextWithEmptyArr,
    ]) {
      expect(() => parseFinalizedCharacterStateResponse(malformed, ctx), malformed).toThrow(SyntaxError)
    }

    expect(parseFinalizedCharacterStateResponse('<think>本章无变化</think>\n[]', ctx)).toEqual({ updates: [], unresolved: [], relations: [] })
    expect(parseFinalizedCharacterStateResponse('说明：无变化\n```json\n[]\n```', ctx)).toEqual({ updates: [], unresolved: [], relations: [] })
    expect(parseFinalizedCharacterStateResponse(
      `说明：{注意}\n${JSON.stringify({ updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚说：“快走！”然后离开北塔。' } }] })}`,
      ctx,
    ).updates[0]!.currentState.location).toBe('北塔')
  })

  it('stripTrailingCommas 拒收空位逗号如 {"updates":[,]} 与 {,}，仅移除合法值后的尾逗号', () => {
    const content = '林岚进入北塔，拿到铜钥匙。'
    const ctx = makeContext(content)
    for (const malformed of ['{"updates":[,]}', '{,}', '[,]', '{"updates":[1,,]}', '{"updates":[ , ]}']) {
      expect(() => parseFinalizedCharacterStateResponse(malformed, ctx), malformed).toThrow(SyntaxError)
    }
    const validTrailing = '{"updates":[{"characterId":"char-lin","currentState":{"location":"北塔",},"evidence":{"text":"林岚进入北塔，拿到铜钥匙。",},},],}'
    expect(parseFinalizedCharacterStateResponse(validTrailing, ctx).updates[0]!.currentState).toEqual({ location: '北塔' })
  })

  it('拒绝空白数字串，防止 consume 误清空物品库存', () => {
    const content = '林岚进入北塔，拿到铜钥匙。'
    const ctx = makeContext(content)
    expect(() => parseKeyItemsDelta([{ op: 'consume', item: '银票', delta: ' ', unit: '两' }], 0))
      .toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseKeyItemsDelta([{ op: 'consume', item: '银票', quantity: '', unit: '两' }], 0))
      .toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        keyItemsDelta: [{ op: 'consume', item: '银票', delta: ' ', unit: '两' }],
        evidence: { text: content },
      }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
  })

  it('空 currentState 不吞掉同级扁平有效字段，冲突双写拒收', () => {
    const content = '林岚进入北塔，拿到铜钥匙。'
    const ctx = makeContext(content)
    const emptyCurrentStateWithFlat = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: {},
        location: '北塔',
        evidence: { text: content },
      }],
    }), ctx)
    expect(emptyCurrentStateWithFlat.updates).toHaveLength(1)
    expect(emptyCurrentStateWithFlat.updates[0]!.currentState).toEqual({ location: '北塔' })

    const partialNestedWithFlat = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { recentEvents: '拿到铜钥匙' },
        location: '北塔',
        evidence: { text: content },
      }],
    }), ctx)
    expect(partialNestedWithFlat.updates[0]!.currentState).toEqual({ recentEvents: '拿到铜钥匙', location: '北塔' })

    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: '南门' },
        location: '北塔',
        evidence: { text: content },
      }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
  })

  it('仅含 keyItemsDelta 或嵌套状态的更新同样校验顶层 updatedAtChapter', () => {
    const content = '林岚进入北塔，拿到铜钥匙。'
    const ctx = makeContext(content)
    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
        updatedAtChapter: 4,
        evidence: { text: content },
      }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')

    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: '北塔' },
        updatedAtChapter: 4,
        evidence: { text: content },
      }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')

    const matchingDeltaChapter = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }],
        updatedAtChapter: '5',
        evidence: { text: content },
      }],
    }), ctx)
    expect(matchingDeltaChapter.updates[0]!.keyItemsDelta).toEqual([{ op: 'acquire', item: '铜钥匙' }])
  })

  it('存在受支持兄弟字段时同样拒收非空未知状态键与未知增量键', () => {
    const content = '林岚进入北塔，拿到铜钥匙。'
    const ctx = makeContext(content)
    const flatWithUnknownDelta = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        location: '北塔',
        key_items_delta: [{ op: 'acquire', item: '铜钥匙' }],
        evidence: { text: content },
      }],
    }), ctx)
    expect(flatWithUnknownDelta.updates).toEqual([])
    expect(flatWithUnknownDelta.rejected).toEqual([
      expect.objectContaining({ code: 'FINALIZED_CHARACTER_FIELD_INVALID', field: 'key_items_delta' }),
    ])

    const nestedWithUnknownState = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: '北塔', recent_events: '拿到铜钥匙' },
        evidence: { text: content },
      }],
    }), ctx)
    expect(nestedWithUnknownState.updates).toEqual([])
    expect(nestedWithUnknownState.rejected).toEqual([
      expect.objectContaining({ code: 'FINALIZED_CHARACTER_FIELD_INVALID', field: 'currentState.recent_events' }),
    ])

    const nestedWithMisplacedDelta = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: '北塔', keyItemsDelta: [{ op: 'acquire', item: '铜钥匙' }] },
        evidence: { text: content },
      }],
    }), ctx)
    expect(nestedWithMisplacedDelta.updates).toEqual([])
    expect(nestedWithMisplacedDelta.rejected).toEqual([
      expect.objectContaining({ code: 'FINALIZED_CHARACTER_FIELD_INVALID', field: 'currentState.keyItemsDelta' }),
    ])

    const emptyUnknownKeysAllowed = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: '北塔', extraNote: null, unused: '' },
        key_items_delta: [],
        evidence: { text: content },
      }],
    }), ctx)
    expect(emptyUnknownKeysAllowed.updates[0]!.currentState).toEqual({ location: '北塔' })
  })

  it('同章重复角色分组一次性合并：支持上限 1000 条兼容重复并准确检出逆序重叠冲突', () => {
    const content = '林岚进入北塔。林岚渐感疲惫，随后林岚走到南门。周研站在渡口。'
    const ctx = makeContext(content)
    const repeatedCompatible = Array.from({ length: 1_000 }, () => ({
      characterId: 'char-lin',
      currentState: { location: '北塔', physicalState: '疲惫' },
      evidence: { text: '林岚进入北塔。' },
    }))
    const mergedMany = parseFinalizedCharacterStateResponse(JSON.stringify({ updates: repeatedCompatible }), ctx)
    expect(mergedMany.updates).toHaveLength(1)
    expect(mergedMany.updates[0]!.currentState).toEqual({ location: '北塔', physicalState: '疲惫' })

    const reverseOrderConflict = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { location: '南门' }, evidence: { text: '林岚渐感疲惫，随后林岚走到南门。' } },
        { characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔。林岚渐感疲惫' } },
        { characterId: 'char-zhou', currentState: { location: '渡口' }, evidence: { text: '周研站在渡口。' } },
      ],
    }), ctx)
    expect(reverseOrderConflict.updates.map(u => u.characterId)).toEqual(['char-zhou'])
    expect(reverseOrderConflict.rejected).toEqual([
      expect.objectContaining({ updateIndex: 1, characterId: 'char-lin', code: 'FINALIZED_CHARACTER_DUPLICATE_ID' }),
    ])
  })

  it('consume 拒收无显式数量的纯数字 detail，避免清空既有库存，同时保留合法消耗与定性说明', () => {
    const content = '林岚服下两颗丹药。'
    const ctx = makeContext(content)
    let numDetailErr: unknown
    try {
      parseKeyItemsDelta([{ op: 'consume', item: 'pills', detail: 2 }], 0)
    } catch (error) {
      numDetailErr = error
    }
    expect(numDetailErr).toBeInstanceOf(FinalizedKeyItemFieldError)
    expect(numDetailErr).toMatchObject({ field: 'keyItemsDelta[0].detail', detail: 'consume numeric detail requires explicit quantity or delta' })

    expect(() => parseKeyItemsDelta([{ op: 'consume', item: 'pills', detail: '2' }], 0)).toThrow(FinalizedKeyItemFieldError)
    expect(() => parseKeyItemsDelta([{ op: 'consume', item: 'pills', detail: '-2' }], 0)).toThrow(FinalizedKeyItemFieldError)

    const diag = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        keyItemsDelta: [{ op: 'consume', item: 'pills', detail: 2 }],
        evidence: { text: content },
      }],
    }), ctx)
    expect(diag.updates).toEqual([])
    expect(diag.rejected).toEqual([
      expect.objectContaining({
        code: 'FINALIZED_CHARACTER_FIELD_INVALID',
        reasonKind: 'field-invalid',
        field: 'keyItemsDelta[0].detail',
        detail: 'consume numeric detail requires explicit quantity or delta',
      }),
    ])

    expect(parseKeyItemsDelta([{ op: 'consume', item: 'pills', delta: -2 }], 0)).toEqual([
      { op: 'consume', item: 'pills', delta: -2 },
    ])
    expect(parseKeyItemsDelta([{ op: 'consume', item: 'pills', detail: '全部耗尽' }], 0)).toEqual([
      { op: 'consume', item: 'pills', detail: '全部耗尽' },
    ])
  })

  it('拒收冲突的角色标识别名（characterId/character_id/id 与 name/characterName），并隔离全部涉事角色', () => {
    const content = '林岚进入北塔。周研站在渡口。'
    const ctx = makeContext(content)

    const aliasConflict = parseFinalizedCharacterStateResponseWithDiagnostics(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔。' } },
        { character_id: 'char-lin', id: 'char-zhou', currentState: { location: '渡口' }, evidence: { text: '周研站在渡口。' } },
        { characterId: 'char-zhou', currentState: { location: '渡口' }, evidence: { text: '周研站在渡口。' } },
      ],
    }), ctx)
    expect(aliasConflict.updates).toEqual([])
    expect(aliasConflict.rejected).toEqual([
      expect.objectContaining({
        updateIndex: 1,
        characterId: 'char-lin',
        characterName: '林岚',
        code: 'FINALIZED_CHARACTER_FIELD_INVALID',
        reasonKind: 'field-invalid',
        field: 'characterId',
        detail: 'conflicting character identity aliases',
      }),
      expect.objectContaining({
        updateIndex: 1,
        characterId: 'char-zhou',
        characterName: '周研',
        code: 'FINALIZED_CHARACTER_FIELD_INVALID',
        reasonKind: 'field-invalid',
        field: 'characterId',
        detail: 'conflicting character identity aliases',
      }),
    ])

    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        character_id: 'char-zhou',
        currentState: { location: '北塔' },
        evidence: { text: '林岚进入北塔。' },
      }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')

    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        name: '林岚',
        characterName: '周研',
        currentState: { location: '北塔' },
        evidence: { text: '林岚进入北塔。' },
      }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')

    const matchingAliases = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        character_id: 'char-lin',
        id: 'char-lin',
        name: '林岚',
        characterName: '林岚',
        currentState: { location: '北塔' },
        evidence: { text: '林岚进入北塔。' },
      }],
    }), ctx)
    expect(matchingAliases.updates).toHaveLength(1)
    expect(matchingAliases.updates[0]!.characterId).toBe('char-lin')
  })

  it('拒收被截断的 JSON 数组包裹，防止静默吞掉后半截响应，同时保留正文普通方括号兼容', () => {
    const content = '林岚进入北塔，拿到铜钥匙。'
    const ctx = makeContext(content)
    const truncatedArrays = [
      '[{"updates":[]},',
      `[{"updates":[{"characterId":"char-lin","currentState":{"location":"北塔"},"evidence":{"text":"${content}"}}]},`,
      '[1, {"updates":[]},',
      '["prefix", {"updates":[]},',
      '[\n  {"updates":[]}\n',
      '说明：\n[{"updates":[]},',
      '[[[{"updates":[]},',
    ]
    for (const malformed of truncatedArrays) {
      expect(() => parseFinalizedCharacterStateResponse(malformed, ctx), malformed).toThrow(SyntaxError)
    }

    const validWithProseBracket = `根据第[1]段（注意[无其他变化），结果如下：\n${JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: content } }],
    })}`
    expect(parseFinalizedCharacterStateResponse(validWithProseBracket, ctx).updates[0]!.currentState).toEqual({ location: '北塔' })

    const malformedBalancedArrays = [
      '[{"updates":[]},,]',
      '[ {"updates":[]},,]',
      '[[{"updates":[]}],,]',
      '[1, {"updates":[]},,]',
      '["prefix", {"updates":[]},,]',
      '说明：\n[{"updates":[]},,]',
      '{"updates":[]}\n[{"updates":[]},,]',
    ]
    for (const malformed of malformedBalancedArrays) {
      expect(() => parseFinalizedCharacterStateResponse(malformed, ctx), malformed).toThrow(SyntaxError)
    }

    expect(parseFinalizedCharacterStateResponse('[说明] {"updates":[]}', ctx))
      .toEqual({ updates: [], unresolved: [], relations: [] })
    const proseBracketPrefix = `[Note: chapter 5] ${JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: content } }],
    })}`
    expect(parseFinalizedCharacterStateResponse(proseBracketPrefix, ctx).updates[0]!.currentState).toEqual({ location: '北塔' })
  })

  it('增补平面 Unicode 字母按完整码点保留词边界与精确 UTF-16 偏移映射', () => {
    const supplementary = 'Lin read 𐐀 𐐁 aloud.'
    const ctx = makeContext(supplementary)
    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { recentEvents: 'read' }, evidence: { text: 'Lin read 𐐀𐐁 aloud.' } }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')

    const matched = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { recentEvents: 'read' }, evidence: { text: 'Lin read 𐐀   𐐁 aloud.' } }],
    }), ctx)
    expect(matched.updates[0]!.evidence).toEqual({ start: 0, end: supplementary.length, text: supplementary })

    const mixedPlane = 'Lin read 𐐀 a aloud.'
    const mixedCtx = makeContext(mixedPlane)
    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { recentEvents: 'read' }, evidence: { text: 'Lin read 𐐀a aloud.' } }],
    }), mixedCtx)).toThrow('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE')
    expect(parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { recentEvents: 'read' }, evidence: { text: 'Lin read 𐐀  a aloud.' } }],
    }), mixedCtx).updates[0]!.evidence).toEqual({ start: 0, end: mixedPlane.length, text: mixedPlane })
  })

  it('畸形深嵌套 JSON 与外层思考剥离受工作预算封顶，16KB 畸形输入极短时间拒绝且保留竞争信封检测', () => {
    const content = '林岚进入北塔，拿到铜钥匙。'
    const ctx = makeContext(content)
    const deepNested = `${'['.repeat(8_000)}x${']'.repeat(8_000)}`
    const deepNestedWithThink = `${deepNested}<think>notes</think>`
    const deepUnclosed = '['.repeat(16_000)
    const deepTruncatedEnvelope = `${'['.repeat(8_000)}{"updates":[]},`
    const deepValidNestedEnvelope = `${'['.repeat(8_000)}{"updates":[]}${']'.repeat(8_000)}`

    for (const payload of [deepNested, deepNestedWithThink, deepUnclosed, deepTruncatedEnvelope]) {
      const parseSpy = vi.spyOn(JSON, 'parse')
      try {
        expect(() => parseFinalizedCharacterStateResponse(payload, ctx)).toThrow(SyntaxError)
        expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(20)
      } finally {
        parseSpy.mockRestore()
      }
    }
    const validDeepSpy = vi.spyOn(JSON, 'parse')
    try {
      expect(() => parseFinalizedCharacterStateResponse(deepValidNestedEnvelope, ctx)).toThrow('FINALIZED_CHARACTER_UPDATES_INVALID')
      expect(validDeepSpy.mock.calls.length).toBeLessThanOrEqual(4)
    } finally {
      validDeepSpy.mockRestore()
    }

    const competing = '{"updates":[]}\n{"updates":[]}'
    expect(() => parseFinalizedCharacterStateResponse(competing, ctx)).toThrow(SyntaxError)
  })

  it('嵌套与顶层字段对比规范化后的值，允许等值字符串数组且保持显式空串与省略语义差异', () => {
    const content = '林岚进入北塔，拿到铜钥匙。'
    const ctx = makeContext(content)

    const sameArray = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: ['北塔'] },
        location: ['北塔'],
        evidence: { text: content },
      }],
    }), ctx)
    expect(sameArray.updates[0]!.currentState).toEqual({ location: '北塔' })

    const arrayMatchesString = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: ['北塔'] },
        location: '北塔',
        evidence: { text: content },
      }],
    }), ctx)
    expect(arrayMatchesString.updates[0]!.currentState).toEqual({ location: '北塔' })

    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { keyItems: '' },
        keyItems: [],
        evidence: { text: content },
      }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')

    expect(() => parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: ['北塔'] },
        location: ['南门'],
        evidence: { text: content },
      }],
    }), ctx)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
  })

  it('disambiguateSpans 使用移动段落游标并提前终止，大量重复句下准确消歧且无二次卡顿', () => {
    const repeatedQuote = '钟声敲响三下后，密室石门缓缓开启。'
    const paragraphs = Array.from({ length: 1_000 }, (_, idx) => {
      if (idx === 500) return `林岚上前一步。${repeatedQuote}`
      if (idx === 499 || idx === 501) return `第${idx}段过渡，四周寂静无声。`
      return `第${idx}段背景。${repeatedQuote}`
    })
    const content = paragraphs.join('\n\n')
    const ctx = makeContext(content)
    const expectedStart = content.indexOf(repeatedQuote, content.indexOf('林岚上前一步。'))

    const singleUnique = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: '密室' },
        evidence: { text: repeatedQuote },
      }],
    }), ctx)
    expect(singleUnique.updates).toHaveLength(1)
    expect(singleUnique.updates[0]!.evidence).toEqual({
      start: expectedStart,
      end: expectedStart + repeatedQuote.length,
      text: repeatedQuote,
    })

    const ambiguousParagraphs = Array.from({ length: 1_000 }, (_, idx) =>
      idx === 0 || idx === 4 ? `林岚低声吩咐。${repeatedQuote}` : `第${idx}段背景。${repeatedQuote}`,
    )
    const ambiguousCtx = makeContext(ambiguousParagraphs.join('\n\n'))
    const ambiguousPayload = JSON.stringify({
      updates: Array.from({ length: 500 }, () => ({
        characterId: 'char-lin',
        currentState: { location: '密室' },
        evidence: { text: repeatedQuote },
      })),
    })
    const includesSpy = vi.spyOn(String.prototype, 'includes')
    let ambiguousDiag: ReturnType<typeof parseFinalizedCharacterStateResponseWithDiagnostics>
    try {
      ambiguousDiag = parseFinalizedCharacterStateResponseWithDiagnostics(ambiguousPayload, ambiguousCtx)
    } finally {
      const callCount = includesSpy.mock.calls.length
      includesSpy.mockRestore()
      expect(callCount).toBeLessThan(10_000)
    }
    expect(ambiguousDiag.updates).toEqual([])
    expect(ambiguousDiag.rejected).toHaveLength(500)
    expect(ambiguousDiag.rejected[0]).toMatchObject({
      code: 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
      reasonKind: 'multiple-exact-matches',
    })
  })

  it('8,000 层嵌套未知字段返回结构化 FINALIZED_CHARACTER_FIELD_INVALID 而不抛 RangeError 栈溢出', () => {
    const content = '林岚站在北塔门前。'
    const ctx = makeContext(content)
    const nested = `${'{"x":'.repeat(8_000)}null${'}'.repeat(8_000)}`
    const topLevelPayload = `{"updates":[{"characterId":"char-lin","currentState":{"location":"北塔"},"extra":${nested},"evidence":{"text":"${content}"}}]}`
    const stateLevelPayload = `{"updates":[{"characterId":"char-lin","currentState":{"location":"北塔","nestedExtra":${nested}},"evidence":{"text":"${content}"}}]}`

    const topDiag = parseFinalizedCharacterStateResponseWithDiagnostics(topLevelPayload, ctx)
    expect(topDiag.updates).toEqual([])
    expect(topDiag.rejected).toEqual([
      expect.objectContaining({
        updateIndex: 0,
        code: 'FINALIZED_CHARACTER_FIELD_INVALID',
        reasonKind: 'field-invalid',
        field: 'extra',
      }),
    ])
    expect(() => parseFinalizedCharacterStateResponse(topLevelPayload, ctx)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')

    const stateDiag = parseFinalizedCharacterStateResponseWithDiagnostics(stateLevelPayload, ctx)
    expect(stateDiag.updates).toEqual([])
    expect(stateDiag.rejected).toEqual([
      expect.objectContaining({
        updateIndex: 0,
        code: 'FINALIZED_CHARACTER_FIELD_INVALID',
        reasonKind: 'field-invalid',
        field: 'currentState.nestedExtra',
      }),
    ])

    const emptyUnknownPayload = JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: '北塔', harmless: { a: '', b: null, c: [] } },
        extraEmpty: { nested: { empty: '   ' } },
        evidence: { text: content },
      }],
    })
    expect(parseFinalizedCharacterStateResponse(emptyUnknownPayload, ctx).updates).toHaveLength(1)
  })

  it('legacySealedReplay 放行历史精确偏移与无偏移唯一纯空白证据切片，严格路径、多处匹配与无效偏移继续拒收', () => {
    const content = '林岚  站在北塔。周研点头。'
    const ctx = makeContext(content)
    const wsStart = content.indexOf('  ')
    const wsEnd = wsStart + 2
    const payload = JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: '北塔' },
        evidence: { start: wsStart, end: wsEnd, text: '  ' },
      }],
      relations: [{
        source: 'char-lin',
        target: 'char-zhou',
        relation: '同行',
        evidence: { start: wsStart, end: wsEnd, text: '  ' },
      }],
    })

    expect(() => parseFinalizedCharacterStateResponse(payload, ctx)).toThrow(expect.objectContaining({
      name: 'Error',
      code: 'FINALIZED_CHARACTER_EVIDENCE_INVALID',
      reason: 'missing',
    }))
    const strictDiag = parseFinalizedCharacterStateResponseWithDiagnostics(payload, ctx)
    expect(strictDiag.updates).toEqual([])
    expect(strictDiag.relations).toEqual([])
    expect(strictDiag.rejected[0]).toMatchObject({
      code: 'FINALIZED_CHARACTER_EVIDENCE_INVALID',
      reasonKind: 'evidence-missing',
    })

    const legacy = parseFinalizedCharacterStateResponse(payload, ctx, { legacySealedReplay: true })
    expect(legacy.updates).toHaveLength(1)
    expect(legacy.updates[0]!.evidence).toEqual({ start: wsStart, end: wsEnd, text: '  ' })
    expect(legacy.relations).toHaveLength(1)
    expect(legacy.relations[0]!.evidence).toEqual({ start: wsStart, end: wsEnd, text: '  ' })

    const abCtx = makeContext('A B')
    const noOffsetPayload = JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: '北塔' },
        evidence: { text: ' ' },
      }],
      relations: [{
        source: 'char-lin',
        target: 'char-zhou',
        relation: '同行',
        evidence: { text: ' ' },
      }],
    })
    expect(() => parseFinalizedCharacterStateResponse(noOffsetPayload, abCtx)).toThrow(expect.objectContaining({
      code: 'FINALIZED_CHARACTER_EVIDENCE_INVALID',
      reason: 'missing',
    }))
    const legacyNoOffset = parseFinalizedCharacterStateResponse(noOffsetPayload, abCtx, { legacySealedReplay: true })
    expect(legacyNoOffset.updates).toHaveLength(1)
    expect(legacyNoOffset.updates[0]!.evidence).toEqual({ start: 1, end: 2, text: ' ' })
    expect(legacyNoOffset.relations).toHaveLength(1)
    expect(legacyNoOffset.relations[0]!.evidence).toEqual({ start: 1, end: 2, text: ' ' })

    const multiSpaceCtx = makeContext('A B C')
    expect(() => parseFinalizedCharacterStateResponse(noOffsetPayload, multiSpaceCtx, { legacySealedReplay: true }))
      .toThrow('FINALIZED_CHARACTER_EVIDENCE_INVALID')

    for (const badEvidence of [
      { start: 0, end: 0, text: '' },
      { start: 0, end: 2, text: '  ' },
      { text: '\t' },
    ]) {
      const badPayload = JSON.stringify({
        updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence: badEvidence }],
      })
      expect(() => parseFinalizedCharacterStateResponse(badPayload, ctx, { legacySealedReplay: true }))
        .toThrow('FINALIZED_CHARACTER_EVIDENCE_INVALID')
    }
  })

  it('stripOuterThinking 对 8,000 个孤立 </think> 标签保持线性单趟扫描而非 O(n²) 反复切片与重扫', () => {
    const content = '林岚站在北塔门前。'
    const ctx = makeContext(content)
    const envelope = JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: content } }],
    })
    const payload = `${'</think>'.repeat(8_000)}${envelope}`

    let openGlobalCalls = 0
    let structuralGlobalCalls = 0
    const origExec = RegExp.prototype.exec
    const execSpy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, str: string) {
      if (this.source === '<think>' && this.global) openGlobalCalls += 1
      if (this.source.includes('```') && this.global) structuralGlobalCalls += 1
      return origExec.call(this, str)
    })
    const sliceSpy = vi.spyOn(String.prototype, 'slice')
    let parsed: ReturnType<typeof parseFinalizedCharacterStateResponse>
    try {
      parsed = parseFinalizedCharacterStateResponse(payload, ctx)
    } finally {
      const sliceCalls = sliceSpy.mock.calls.length
      execSpy.mockRestore()
      sliceSpy.mockRestore()
      expect(openGlobalCalls).toBe(1)
      expect(structuralGlobalCalls).toBe(1)
      expect(sliceCalls).toBeLessThan(20)
    }
    expect(parsed.updates).toHaveLength(1)
    expect(parsed.updates[0]!.currentState).toEqual({ location: '北塔' })

    const interleaved = `${'</think><think>note</think>'.repeat(200)}${envelope}`
    expect(parseFinalizedCharacterStateResponse(interleaved, ctx).updates).toHaveLength(1)
  })

  it('带首尾空白的 characterId 与别名在严格路径下 trim 归一化并正确命中名单、合并与隔离，同时保留 legacySealedReplay 原语义', () => {
    const content = '林岚进入北塔。林岚巡查高台。周研守在渡口。'
    const ctx = makeContext(content)

    const mergedPayload = JSON.stringify({
      updates: [
        { characterId: ' char-lin ', id: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔。' } },
        { characterId: 'char-lin', currentState: { recentEvents: '巡查高台' }, evidence: { text: '林岚巡查高台。' } },
      ],
    })
    const merged = parseFinalizedCharacterStateResponse(mergedPayload, ctx)
    expect(merged.updates).toHaveLength(1)
    expect(merged.updates[0]).toMatchObject({
      characterId: 'char-lin',
      currentState: { location: '北塔', recentEvents: '巡查高台' },
    })

    const isolatedPayload = JSON.stringify({
      updates: [
        { characterId: ' char-lin ', id: 'char-lin', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔。' } },
        { characterId: 'char-lin', currentState: { location: { bad: true } }, evidence: { text: '林岚巡查高台。' } },
        { characterId: 'char-zhou', currentState: { location: '渡口' }, evidence: { text: '周研守在渡口。' } },
      ],
    })
    const isolated = parseFinalizedCharacterStateResponseWithDiagnostics(isolatedPayload, ctx)
    expect(isolated.updates.map(item => item.characterId)).toEqual(['char-zhou'])
    expect(isolated.rejected).toHaveLength(1)
    expect(isolated.rejected[0]).toMatchObject({ updateIndex: 1, characterId: 'char-lin', code: 'FINALIZED_CHARACTER_FIELD_INVALID' })

    const blankIdPayload = JSON.stringify({
      updates: [{ characterId: '   ', name: ' 黑衣人 ', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔。' } }],
    })
    const blankIdParsed = parseFinalizedCharacterStateResponse(blankIdPayload, ctx)
    expect(blankIdParsed.unresolved).toEqual([
      expect.objectContaining({ displayName: ' 黑衣人 ', originalText: ' 黑衣人 ', reason: 'name-only' }),
    ])

    const legacyPayload = JSON.stringify({
      updates: [{ characterId: ' char-lin ', name: '林岚', currentState: { location: '北塔' }, evidence: { text: '林岚进入北塔。' } }],
    })
    const legacy = parseFinalizedCharacterStateResponse(legacyPayload, ctx, { legacySealedReplay: true })
    expect(legacy.updates).toEqual([])
    expect(legacy.unresolved).toEqual([
      expect.objectContaining({ displayName: '林岚', reason: 'unknown-id' }),
    ])
  })

  it('scanLooseJsonValues 对数千短方括号注解 [1] 后接合法信封保持单调游标线性 O(n) 扫描', () => {
    const content = '林岚站在北塔门前。'
    const ctx = makeContext(content)
    const envelope = JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: '北塔' }, evidence: { text: content } }],
    })
    const payload = `${'[1]'.repeat(5_000)} ${envelope}`

    let braceIndexOfCalls = 0
    const origIndexOf = String.prototype.indexOf
    const indexOfSpy = vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (this: string, search: string, position?: number) {
      if (this === payload && search === '{') braceIndexOfCalls += 1
      return origIndexOf.call(this, search, position)
    })
    let parsed: ReturnType<typeof parseFinalizedCharacterStateResponse>
    try {
      parsed = parseFinalizedCharacterStateResponse(payload, ctx)
    } finally {
      indexOfSpy.mockRestore()
    }
    expect(braceIndexOfCalls).toBeLessThanOrEqual(2)
    expect(parsed.updates).toHaveLength(1)
    expect(parsed.updates[0]!.currentState).toEqual({ location: '北塔' })
  })

  it('keyItems 字符串数组若含顶层物品分隔符或破坏条目边界的未闭合括号/引号则严格拒收，常规条目正常合并', () => {
    const content = '林岚收好随身物件。'
    const ctx = makeContext(content)

    for (const badItems of [
      ['Washington, D.C. map', 'hat'],
      ['Washington, D.C. map'],
      ['剑、盾', '玉佩'],
      ['长剑; 匕首', '玉佩'],
      ['长剑\n匕首', '玉佩'],
      [','],
      ['foo,', 'bar'],
      ['foo (bar', 'baz)'],
      ['"foo', 'bar"'],
    ]) {
      const nestedPayload = JSON.stringify({
        updates: [{ characterId: 'char-lin', currentState: { keyItems: badItems }, evidence: { text: content } }],
      })
      const diag = parseFinalizedCharacterStateResponseWithDiagnostics(nestedPayload, ctx)
      expect(diag.updates, JSON.stringify(badItems)).toEqual([])
      expect(diag.rejected, JSON.stringify(badItems)).toEqual([
        expect.objectContaining({ code: 'FINALIZED_CHARACTER_FIELD_INVALID', field: 'currentState.keyItems' }),
      ])
      expect(() => parseFinalizedCharacterStateResponse(nestedPayload, ctx), JSON.stringify(badItems))
        .toThrow('FINALIZED_CHARACTER_FIELD_INVALID')
    }

    const flatBadPayload = JSON.stringify({
      updates: [{ characterId: 'char-lin', keyItems: ['Washington, D.C. map', 'hat'], evidence: { text: content } }],
    })
    expect(() => parseFinalizedCharacterStateResponse(flatBadPayload, ctx)).toThrow('FINALIZED_CHARACTER_FIELD_INVALID')

    const zhNormal = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { keyItems: ['青铜钥匙', '旧怀表'] }, evidence: { text: content } }],
    }), ctx)
    expect(zhNormal.updates[0]!.currentState.keyItems).toBe('青铜钥匙、旧怀表')

    const parenNormal = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { keyItems: ['银票（100两，折银）', '青铜钥匙'] }, evidence: { text: content } }],
    }), ctx)
    expect(parenNormal.updates[0]!.currentState.keyItems).toBe('银票（100两，折银）、青铜钥匙')

    const quotedNormal = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { keyItems: ['"Washington, D.C. map"', 'hat'] }, evidence: { text: content } }],
    }), ctx)
    expect(quotedNormal.updates[0]!.currentState.keyItems).toBe('"Washington, D.C. map", hat')
    expect(applyKeyItemsDelta(quotedNormal.updates[0]!.currentState.keyItems!, [{ op: 'remove', item: 'Washington, D.C. map' }])).toBe('hat')
  })

  it('围栏 JSON 提取尊重 JSON 字符串内部字面量三反引号并兼容历史封存重放与竞争信封拦截', () => {
    const content = 'Alice saw ``` there.'
    const ctx = makeContext(content)
    const rawJson = JSON.stringify({
      updates: [{
        characterId: 'char-lin',
        currentState: { location: 'home', recentEvents: 'saw ``` and "```"' },
        evidence: { start: 0, end: content.length, text: content },
      }],
    })

    expect(parseFinalizedCharacterStateResponse(rawJson, ctx).updates[0]!.evidence.text).toBe(content)

    const fencedJson = `\`\`\`json\n${rawJson}\n\`\`\``
    const fencedBare = `\`\`\`\n${rawJson}\n\`\`\``
    const fencedFourTicks = `\`\`\`\`json\n${rawJson}\n\`\`\`\``
    const fencedTrailingComma = [
      '```json',
      '{',
      '  "updates": [',
      '    {',
      '      "characterId": "char-lin",',
      '      "currentState": { "location": "home", },',
      `      "evidence": { "text": ${JSON.stringify(content)}, },`,
      '    },',
      '  ],',
      '}',
      '```',
    ].join('\n')

    for (const payload of [fencedJson, fencedBare, fencedFourTicks, fencedTrailingComma]) {
      const parsed = parseFinalizedCharacterStateResponse(payload, ctx)
      expect(parsed.updates, payload).toHaveLength(1)
      expect(parsed.updates[0]!.evidence, payload).toEqual({ start: 0, end: content.length, text: content })
    }

    const legacyReplayed = parseFinalizedCharacterStateResponse(fencedJson, ctx, { legacySealedReplay: true })
    expect(legacyReplayed.updates).toHaveLength(1)
    expect(legacyReplayed.updates[0]!.evidence).toEqual({ start: 0, end: content.length, text: content })

    const thinkContent = 'Alice saw ``` and <think>note</think> there.'
    const thinkCtx = makeContext(thinkContent)
    const fencedWithThink = [
      '<think>outer plan</think>',
      '```json',
      JSON.stringify({
        updates: [{
          characterId: 'char-lin',
          currentState: { recentEvents: 'saw ``` and <think>note</think>' },
          evidence: { text: thinkContent },
        }],
      }),
      '```',
      '<think>trailing note</think>',
    ].join('\n')
    const parsedWithThink = parseFinalizedCharacterStateResponse(fencedWithThink, thinkCtx)
    expect(parsedWithThink.updates[0]!.currentState.recentEvents).toBe('saw ``` and <think>note</think>')
    expect(parsedWithThink.updates[0]!.evidence.text).toBe(thinkContent)

    const unfencedContent = 'Alice saw ``` {"a":1} ``` there.'
    const unfencedCtx = makeContext(unfencedContent)
    const unfencedWithPrefix = `以下是结果：\n${JSON.stringify({
      updates: [{ characterId: 'char-lin', currentState: { location: 'home' }, evidence: { text: unfencedContent } }],
    })}`
    expect(parseFinalizedCharacterStateResponse(unfencedWithPrefix, unfencedCtx).updates[0]!.evidence.text).toBe(unfencedContent)

    const proseBraceWrappedFence = `说明：{开始\n${fencedJson}\n说明：结束}`
    expect(parseFinalizedCharacterStateResponse(proseBraceWrappedFence, ctx).updates[0]!.evidence.text).toBe(content)

    const competingTwoFences = `${fencedJson}\n\`\`\`json\n{"updates":[]}\n\`\`\``
    const competingOutside = `${fencedJson}\n{"updates":[]}`
    const brokenInnerQuoteFence = '```json\n{"updates":[{"characterId":"char-lin","currentState":{"recentEvents":"say "hi""},"evidence":{"text":"Alice saw ``` there."}}]}\n```'
    const twoObjectsOneFence = `\`\`\`json\n${rawJson}\n{"updates":[]}\n\`\`\``
    for (const bad of [competingTwoFences, competingOutside, brokenInnerQuoteFence, twoObjectsOneFence]) {
      expect(() => parseFinalizedCharacterStateResponse(bad, ctx), bad).toThrow(SyntaxError)
    }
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
      expect(zhCopy, `${code} zh`).toContain('「定稿后处理」')
      expect(refreshZh, `${code} refresh.zh`).toContain('「定稿后处理」')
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

    expect(describeFinalizationStepError('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE', zh)).toContain('依据找不到或重复')
    expect(describeFinalizationRefreshError('FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE', zh)).toContain('依据找不到或重复')
    expect(describeFinalizedCharacterRejectionReason('FINALIZED_CHARACTER_UPDATES_INVALID', 'updates-invalid', zh)).toContain('未读出角色更新')
  })
})
