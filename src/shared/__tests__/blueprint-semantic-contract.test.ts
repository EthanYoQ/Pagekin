import { describe, expect, it } from 'vitest'

import {
  candidateBlueprintsByChapter,
  decodeBlueprintAuthorPayload,
  decodeBlueprintSemanticPayload,
  blueprintBridgeGenerationContract,
  blueprintSemanticGenerationContract,
  parseBlueprintSemanticResponseText,
  parseImportBlueprintSemanticResponseText,
  validateBlueprintSemanticItem,
} from '../blueprint-semantic-contract'
import { StructuredContractDiagnostic } from '../structured-contract-diagnostic'

function validBlueprint(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chapterNumber: 1,
    title: '雨夜来信',
    role: '开篇建置',
    purpose: '让主角接下无法回避的委托',
    keyEvents: '主角收到失踪多年的兄长寄来的密信，并在信封夹层发现追踪器。',
    characters: ['林岚', '周砚'],
    relationships: [{ from: '林岚', to: '周砚', relation: '临时盟友' }],
    suspenseHook: '追踪器忽然亮起，显示信件刚从屋内发出。',
    ...overrides,
  }
}

describe('import blueprint relationship filtering', () => {
  const supported = { from: '林岚', to: '周砚', relation: '盟友' }
  const offStage = { from: '林岚', to: '陈九', relation: '旧识' }

  it('preserves five names and four supported hints in an out-of-order three-chapter batch', () => {
    const characters = ['林岚', '周砚', '苏绾', '陆舟', '顾岩']
    const kept = characters.slice(1).map(to => ({ from: '林岚', to, relation: '同行' }))
    const relationships = [
      { from: '阿福', to: '周砚', relation: '朋友' },
      ...kept.slice(0, 2),
      offStage,
      ...kept.slice(2),
      { from: '陈九', to: '阿福', relation: '师徒' },
    ]
    const first = validBlueprint()
    const third = validBlueprint({ chapterNumber: 3, relationships: [] })
    const second = validBlueprint({ chapterNumber: 2, characters, relationships })
    const text = JSON.stringify({ blueprints: [second, third, first] })
    expect(() => parseBlueprintSemanticResponseText(text, [1, 2, 3]))
      .toThrow('code=relationship_endpoint_not_in_characters path=blueprints[0].relationships[0]')
    const { blueprints, droppedRelationshipHints } = parseImportBlueprintSemanticResponseText(text, [1, 2, 3])
    expect(blueprints).toEqual(decodeBlueprintSemanticPayload([first, { ...second, relationships: kept }, third], [1, 2, 3]))
    expect(droppedRelationshipHints).toEqual(new Map([[2, 3]]))
    expect(blueprints.map(validateBlueprintSemanticItem)).toEqual([undefined, undefined, undefined])
  })

  it('accepts all-off-stage hints and counts them separately per chapter using normalized aliases', () => {
    const text = JSON.stringify([
      validBlueprint({ relationships: [offStage] }),
      validBlueprint({ chapterNumber: 2, relationships: undefined, relations: [
        { source: ' 陈九 ', target: '周砚', relation: '旧识' }, offStage,
      ] }),
    ])
    const result = parseImportBlueprintSemanticResponseText(`\`\`\`json\n${text}\n\`\`\``, [1, 2])
    expect(result.blueprints.map(item => item.relationshipHints)).toEqual([[], []])
    expect(result.droppedRelationshipHints).toEqual(new Map([[1, 1], [2, 2]]))
  })

  it('checks duplicate off-stage triples before dropping them while strict parsing rejects the first endpoint', () => {
    const text = JSON.stringify([validBlueprint({ relationships: [offStage, supported, { ...offStage, to: ' 陈九 ' }] })])
    expect(() => parseImportBlueprintSemanticResponseText(text, [1])).toThrow('code=duplicate_item path=blueprints[0].relationships')
    expect(() => parseBlueprintSemanticResponseText(text, [1]))
      .toThrow('code=relationship_endpoint_not_in_characters path=blueprints[0].relationships[0]')
  })

  describe.each([
    { mode: 'strict', parse: parseBlueprintSemanticResponseText },
    { mode: 'drop-unlisted', parse: parseImportBlueprintSemanticResponseText },
  ])('$mode', ({ parse }) => {
    it.each([
      ['missing array', undefined, 'missing_field'],
      ['non-array', offStage, 'invalid_type'],
      ['non-object', [null], 'invalid_type'],
      ['array entry', [[]], 'invalid_type'],
      ['on-stage self-reference', [{ ...supported, to: supported.from }], 'relationship_self_reference'],
      ['off-stage self-reference', [{ ...offStage, from: ' 陈九 ' }], 'relationship_self_reference'],
      ['duplicate on-stage triple', [supported, supported], 'duplicate_item'],
    ] as const)('rejects %s', (_, relationships, code) => {
      const text = JSON.stringify([validBlueprint({ relationships })])
      expect(() => parse(text, [1])).toThrow(`code=${code} path=blueprints[0].relationships`)
    })

    it.each(['from', 'to', 'relation'])('validates %s even on off-stage hints', field => {
      for (const [value, code] of [[undefined, 'missing_field'], [' ', 'empty_value'], [42, 'invalid_type']] as const) {
        const relationships = [{ ...offStage, from: '阿福', [field]: value }]
        expect(() => parse(JSON.stringify([validBlueprint({ relationships })]), [1]))
          .toThrow(`code=${code} path=blueprints[0].relationships[0].${field}`)
      }
    })

    it('rejects duplicate cast names and unlisted candidates', () => {
      expect(() => parse(JSON.stringify([validBlueprint({ characters: ['林岚', ' 林岚 '] })]), [1]))
        .toThrow('code=duplicate_item path=blueprints[0].characters')
      const newCharacterCandidates = [{ name: '陈九', role: 'supporting' }]
      expect(() => parse(JSON.stringify([validBlueprint({ newCharacterCandidates })]), [1]))
        .toThrow('code=invalid_value path=blueprints[0].newCharacterCandidates[0].name')
    })

    it.each([
      [[1], 'missing_item'],
      [[1, 1], 'duplicate_item'],
      [[1, 3], 'unexpected_item'],
    ] as const)('requires exact coverage for chapters %j', (numbers, code) => {
      const text = JSON.stringify(numbers.map(chapterNumber => validBlueprint({ chapterNumber })))
      expect(() => parse(text, [1, 2])).toThrow(`code=${code} path=blueprints`)
    })
  })
})

describe('blueprint semantic contract', () => {
  it('decodes one complete blueprint and preserves its structured relationship facts', () => {
    expect(decodeBlueprintSemanticPayload(
      { blueprints: [validBlueprint()] },
      [1],
    )).toEqual([{
      chapterNumber: 1,
      title: '雨夜来信',
      role: '开篇建置',
      purpose: '让主角接下无法回避的委托',
      keyEvents: '主角收到失踪多年的兄长寄来的密信，并在信封夹层发现追踪器。',
      characters: ['林岚', '周砚'],
      newCharacterCandidates: [],
      relationshipHints: [{ from: '林岚', to: '周砚', relation: '临时盟友' }],
      suspenseHook: '追踪器忽然亮起，显示信件刚从屋内发出。',
    }])
  })

  it('accepts one direct or fenced JSON root but rejects narrative prefix extraction', () => {
    const payload = JSON.stringify({ blueprints: [validBlueprint()] })
    expect(parseBlueprintSemanticResponseText(payload, [1])).toHaveLength(1)
    expect(parseBlueprintSemanticResponseText(`\`\`\`json\n${payload}\n\`\`\``, [1])).toHaveLength(1)
    expect(() => parseBlueprintSemanticResponseText(`以下是结果：\n${payload}`, [1]))
      .toThrow(/code=invalid_envelope path=\$/u)
    expect(() => parseBlueprintSemanticResponseText(`${payload}\n补充说明`, [1]))
      .toThrow(/code=invalid_json path=\$/u)
  })

  it.each([
    ['title', '标题'],
    ['role', '章节功能'],
    ['purpose', '核心目的'],
    ['keyEvents', '关键事件'],
    ['characters', '出场角色'],
    ['relationships', '角色关系'],
    ['suspenseHook', '悬念钩子'],
  ])('rejects a missing %s field instead of synthesizing a default', (field) => {
    const incomplete = validBlueprint()
    delete incomplete[field]

    expect(() => decodeBlueprintSemanticPayload(
      { blueprints: [incomplete] },
      [1],
    )).toThrow(`code=missing_field path=blueprints[0].${field}`)
  })

  it.each([
    ['relationships', undefined, 'missing_field', 'blueprints[0].relationships'],
    ['characters', '林岚、周砚', 'invalid_type', 'blueprints[0].characters'],
    ['role', { label: '发展' }, 'invalid_type', 'blueprints[0].role'],
    ['keyEvents', ' ', 'empty_value', 'blueprints[0].keyEvents'],
    ['suspenseHook', undefined, 'missing_field', 'blueprints[0].suspenseHook'],
  ])('reports a sanitized typed diagnostic for likely model shape at %s', (field, value, code, path) => {
    const candidate = validBlueprint()
    if (value === undefined) delete candidate[field]
    else candidate[field] = value

    const failure = (() => {
      try {
        decodeBlueprintSemanticPayload({ blueprints: [candidate] }, [1])
        return null
      } catch (error) {
        return error
      }
    })()

    expect(failure).toBeInstanceOf(StructuredContractDiagnostic)
    expect(failure).toMatchObject({ code, path, field })
    expect((failure as Error).message).not.toContain(JSON.stringify(value))
  })

  it('requires at least one valid, unique character name', () => {
    expect(validateBlueprintSemanticItem(validBlueprint({ characters: [] })))
      .toContain('code=invalid_value path=blueprint.characters')
    expect(validateBlueprintSemanticItem(validBlueprint({ characters: ['林岚', ' 林岚 '] })))
      .toContain('code=duplicate_item path=blueprint.characters')
  })

  it('accepts long narrative fields and full names, thirteen characters and candidates, and nine distinct relations', () => {
    const longName = '亚历山德拉'.repeat(7) + '完整姓名尾部'
    const characters = [longName, ...Array.from({ length: 12 }, (_, index) => `角色${index}`)]
    const candidate = validBlueprint({ title: '题'.repeat(500), role: 'r'.repeat(500), purpose: 'p'.repeat(1000),
      keyEvents: '事'.repeat(2000), suspenseHook: '悬'.repeat(1000), characters,
      newCharacterCandidates: characters.map(name => ({ name, role: 'supporting' })),
      relationships: characters.slice(1, 10).map(to => ({ from: characters[0], to, relation: '同行' })),
    })
    expect(decodeBlueprintSemanticPayload([candidate], [1])[0]).toMatchObject({
      title: candidate.title, role: candidate.role, purpose: candidate.purpose, keyEvents: candidate.keyEvents,
      suspenseHook: candidate.suspenseHook, characters, newCharacterCandidates: candidate.newCharacterCandidates,
      relationshipHints: candidate.relationships,
    })
    const duplicate = { from: '林岚', to: '周砚', relation: '同行' }
    expect(validateBlueprintSemanticItem(validBlueprint({ relationships: [duplicate, duplicate] }))).toContain('duplicate_item')
  })

  it('accepts an explicit empty relationship list but rejects malformed or dangling relationships', () => {
    expect(validateBlueprintSemanticItem(validBlueprint({ relationships: [] }))).toBeUndefined()
    expect(validateBlueprintSemanticItem(validBlueprint({
      relationships: [{ from: '林岚', to: '未出场者', relation: '追踪' }],
    }))).toContain('code=relationship_endpoint_not_in_characters path=blueprint.relationships[0]')
    expect(validateBlueprintSemanticItem(validBlueprint({
      relationships: [{ from: '林岚', to: '周砚', relation: '' }],
    }))).toContain('code=empty_value path=blueprint.relationships[0].relation')
  })

  it('defaults omitted candidates and validates explicit recurring candidates', () => {
    expect(decodeBlueprintSemanticPayload({ blueprints: [validBlueprint()] }, [1])[0]
      .newCharacterCandidates).toEqual([])
    expect(decodeBlueprintSemanticPayload({
      blueprints: [validBlueprint({
        newCharacterCandidates: [{ name: '周砚', role: 'supporting' }],
      })],
    }, [1])[0].newCharacterCandidates).toEqual([{ name: '周砚', role: 'supporting' }])
    expect(validateBlueprintSemanticItem(validBlueprint({
      newCharacterCandidates: [{ name: '未出场者', role: 'supporting' }],
    }))).toContain('code=invalid_value path=blueprint.newCharacterCandidates[0].name')
    expect(validateBlueprintSemanticItem(validBlueprint({
      newCharacterCandidates: [{ name: '周砚', role: 'guest-star' }],
    }))).toContain('code=invalid_value path=blueprint.newCharacterCandidates[0].role')
    expect(blueprintSemanticGenerationContract('zh-CN')).toContain('一次性路人不得声明为候选')
    expect(blueprintSemanticGenerationContract('en-US')).toContain('never include incidental figures')
  })

  it.each([
    [
      { from: '林岚', to: '林岚', relation: '内心冲突' },
      'relationship_self_reference',
    ],
    [
      { from: '林岚', to: '周砚（化名）', relation: '追踪' },
      'relationship_endpoint_not_in_characters',
    ],
  ])('reports a stable sanitized relationship diagnostic without normalizing endpoints', (relationship, code) => {
    const failure = (() => {
      try {
        decodeBlueprintSemanticPayload({
          blueprints: [validBlueprint({ relationships: [relationship] })],
        }, [1])
        return null
      } catch (error) {
        return error
      }
    })()

    expect(failure).toBeInstanceOf(StructuredContractDiagnostic)
    expect(failure).toMatchObject({
      code,
      path: 'blueprints[0].relationships[0]',
      field: 'relationships',
    })
    expect((failure as Error).message).not.toContain(relationship.to)
  })

  it('tells generators to copy exact character endpoints and omit unsupported relations', () => {
    const contract = blueprintSemanticGenerationContract('zh-CN')
    expect(contract).toContain('from/to 必须逐字复制同一项 characters 中的完整字符串')
    expect(contract).toContain('任一端点不在 characters 时，删除该关系或使用 []')
    expect(contract).toContain('不得发明别名')
  })

  it('requires generators to emit a concrete suspense hook even without a mystery', () => {
    expect(blueprintSemanticGenerationContract('en-US'))
      .toContain('suspenseHook is always required')
    expect(blueprintSemanticGenerationContract('zh-CN'))
      .toContain('suspenseHook 始终必填')
  })

  it('keeps narrative instructions free of the retired prose and count ceilings', () => {
    for (const language of ['en-US', 'zh-CN'] as const) {
      expect(blueprintSemanticGenerationContract(language)).not.toMatch(/1,?200|900|100–150|最多 (?:12|32|80)|at most (?:12|32|80)/u)
    }
  })

  it('requires exact chapter coverage with no missing, extra, or duplicate chapter', () => {
    expect(() => decodeBlueprintSemanticPayload(
      { blueprints: [validBlueprint(), validBlueprint({ chapterNumber: 3 })] },
      [1, 2],
    )).toThrow(/code=unexpected_item path=blueprints/u)
    expect(() => decodeBlueprintSemanticPayload(
      { blueprints: [validBlueprint(), validBlueprint()] },
      [1],
    )).toThrow(/code=duplicate_item path=blueprints/u)
  })

  it('作者载荷带着前后衔接字段，缺省为空；恢复稿里模型写成列表的照收，写错的只丢这一项', () => {
    const bridge = { startState: '林岚刚收到密信', endState: '林岚决定连夜出城', mustAvoid: '不要写兄长的下落', povCharacter: '林岚' }
    expect(decodeBlueprintAuthorPayload([validBlueprint(bridge)], [1])[0]).toMatchObject(bridge)
    expect(decodeBlueprintAuthorPayload([validBlueprint()], [1])[0]).toMatchObject({ startState: '', endState: '', mustAvoid: '', povCharacter: '' })
    expect(decodeBlueprintAuthorPayload([validBlueprint({ startState: '林岚刚收到密信', endState: 3, mustAvoid: ['不要写兄长的下落', '周砚不露面'], povCharacter: '陌生人' })], [1])[0])
      .toMatchObject({ startState: '林岚刚收到密信', endState: '', mustAvoid: '不要写兄长的下落\n周砚不露面', povCharacter: '' })
  })

  it('AI 产出的衔接字段随蓝图解出；没有、写错或视角人物不在出场人物里时只丢这一项，蓝图照常通过', () => {
    const bridge = { startState: '林岚刚收到密信', endState: '林岚决定连夜出城', mustAvoid: '不要写兄长的下落', povCharacter: '林岚' }
    expect(parseBlueprintSemanticResponseText(JSON.stringify({ blueprints: [validBlueprint(bridge)] }), [1])[0]).toMatchObject(bridge)
    expect(decodeBlueprintSemanticPayload([validBlueprint({ start_state: '林岚刚收到密信', must_avoid: ['不要写兄长的下落', ' ', '周砚不露面'] })], [1])[0])
      .toMatchObject({ startState: '林岚刚收到密信', mustAvoid: '不要写兄长的下落\n周砚不露面' })

    const [dropped] = decodeBlueprintSemanticPayload([validBlueprint({ startState: '林岚刚收到密信', endState: 3, mustAvoid: ' ', povCharacter: '陌生人' })], [1])
    expect(dropped!.startState).toBe('林岚刚收到密信')
    expect(dropped).not.toHaveProperty('endState')
    expect(dropped).not.toHaveProperty('mustAvoid')
    expect(dropped).not.toHaveProperty('povCharacter')
    expect(dropped!.title).toBe('雨夜来信')
  })

  it('衔接字段说明逐项写出，并把已经定下的衔接内容交给模型去接', () => {
    const contract = blueprintBridgeGenerationContract('zh-CN', [
      { chapterNumber: 4, endState: '林岚决定连夜出城', mustAvoid: '' },
      { chapterNumber: 5, startState: '', endState: '' },
      { chapterNumber: 6, mustAvoid: '不要写兄长的下落' },
    ])
    for (const field of ['startState', 'endState', 'mustAvoid', 'povCharacter']) expect(contract).toContain(field)
    expect(contract).toContain(JSON.stringify([{ chapterNumber: 4, endState: '林岚决定连夜出城' }, { chapterNumber: 6, mustAvoid: '不要写兄长的下落' }]))
    expect(blueprintBridgeGenerationContract('en-US', [])).toContain('[Chapter bridge fields]')
    expect(blueprintBridgeGenerationContract('zh-CN', [{ chapterNumber: 5 }])).not.toContain('已经定下')
  })

  it('逐章读出被截断的候选原文：完整的章照生成口径解析，截断、写坏或章号重复的章读不出', () => {
    const items = [
      validBlueprint({ title: '标题里有 } 和 ] 与 " 号', mustAvoid: ['不要写兄长下落', ' 反派不露面 '], povCharacter: '不在出场人物里' }),
      validBlueprint({ chapterNumber: 2, characters: [] }),
      validBlueprint({ chapterNumber: 3, endState: '第一份' }),
      validBlueprint({ chapterNumber: 3, endState: '第二份' }),
      validBlueprint({ chapterNumber: 4, endState: '林岚出城' }),
    ]
    const raw = '<think>先想想 {"blueprints":[ 不算数</think>```json\n' + JSON.stringify({ blueprints: items }).slice(0, -2) + ',{"chapterNumber":5,"title":"未完'
    const parsed = candidateBlueprintsByChapter(raw)
    expect([...parsed.keys()]).toEqual([1, 4])
    expect(parsed.get(1)).toMatchObject({ title: '标题里有 } 和 ] 与 " 号', mustAvoid: '不要写兄长下落\n反派不露面' })
    expect(parsed.get(1)).not.toHaveProperty('povCharacter')
    expect(parsed.get(4)?.endState).toBe('林岚出城')
    expect(candidateBlueprintsByChapter('## 第1章 不是 JSON').size).toBe(0)
    expect([...candidateBlueprintsByChapter('```json\n' + JSON.stringify([validBlueprint(), validBlueprint({ chapterNumber: 2 })]) + '\n```').keys()]).toEqual([1, 2])
  })
})
