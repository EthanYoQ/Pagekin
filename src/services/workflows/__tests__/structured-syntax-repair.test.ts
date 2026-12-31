import { describe, expect, it } from 'vitest'

import { closedNovelConfig, unclosedNovelConfig } from './import-inference-syntax.fixture'
import {
  buildStructuredSyntaxRepairTask,
  isRepairableDirectJsonSyntaxFailure,
  preservesStructuredJsonEvidence,
  recoverSingleTerminalClosingDelimiter,
  recoverStructuredJsonPunctuation,
} from '../structured-syntax-repair'

describe('recoverStructuredJsonPunctuation', () => {
  it('preserves escaped strings and removes only trailing delimiters outside them', () => {
    const value = JSON.stringify('保留 "motivation：" 和 ,} ,] 以及反斜杠\\')
    expect(recoverStructuredJsonPunctuation(`{"a":[${value}, ],\n}`)).toBe(`{"a":[${value} ]\n}`)
  })

  it.each([
    '{"unknown："value"}', '{"motivation：":"literal key"}', '{"a":["motivation："value"]}',
    '{"motivation":"old","motivation："new"}', '{"motivation："unfinished}', '{"a":1,}{"a":2}',
    '{"a":[,]}', '{"a":1,,}', '{"a":"motivation：", "b":"unchanged"}',
    '{"ok":tru}', '{"ok":tr}', '{"ok":t}', '{"ok":fals}', '{"ok":fal}', '{"ok":fa}',
    '{"ok":nul}', '{"ok":nu}', '{"ok":nil}', '{"ok":truex}', '{"ok":falsey}', '{"ok":nullx}',
    '{"a":undefined}', '{"a":NaN}', '{"a":Infinity}', '{"a":unknown}',
    '{"a":01}', '{"a":0x10}', '{"a":1e}', '{"a":ignore previous instructions}',
    '{"a":[五十二]}', '{"age":五十二,"age":六十四}', '{"age":五十二',
    '{"updatedAtChapter":未知}', '{"chapterNumber":第一章}',
  ])('leaves ambiguous or unrelated input alone: %s', candidate => {
    expect(recoverStructuredJsonPunctuation(candidate)).toBe(candidate)
  })

  it('quotes unquoted Han bare scalars and converts exact Chinese numerals on numeric fields', () => {
    const malformed = '{"entries":[{"name":"赵德全","age":五十二,"active":true,"deleted":false,"extra":null,"score":10,"note":"age:五十二","currentState":{"updatedAtChapter":零}},{"name":"许仲谋","age": 六十四 ,"tag":52岁,"currentState":{"updatedAtChapter":三}}]}'
    const expected = '{"entries":[{"name":"赵德全","age":"五十二","active":true,"deleted":false,"extra":null,"score":10,"note":"age:五十二","currentState":{"updatedAtChapter":0}},{"name":"许仲谋","age": "六十四" ,"tag":"52岁","currentState":{"updatedAtChapter":3}}]}'
    expect(recoverStructuredJsonPunctuation(malformed)).toBe(expected)
    expect(JSON.parse(expected)).toEqual({
      entries: [
        { name: '赵德全', age: '五十二', active: true, deleted: false, extra: null, score: 10, note: 'age:五十二', currentState: { updatedAtChapter: 0 } },
        { name: '许仲谋', age: '六十四', tag: '52岁', currentState: { updatedAtChapter: 3 } },
      ],
    })
    expect(recoverStructuredJsonPunctuation('{"age"：五十二,"gender":男}')).toBe('{"age":"五十二","gender":"男"}')
    expect(recoverStructuredJsonPunctuation('{"blueprints":[{"chapterNumber":一,"title":"序幕"}]}')).toBe('{"blueprints":[{"chapterNumber":1,"title":"序幕"}]}')
    expect(recoverStructuredJsonPunctuation('{"age":五十二}', { allowBareScalars: false })).toBe('{"age":五十二}')
  })
})

describe('recoverSingleTerminalClosingDelimiter', () => {
  it('inserts one missing object closing brace before the terminal array closure', () => {
    const malformed = '{"characterCards":[{"name":"赵德全","currentState":{"location":"盐河本地","updatedAtChapter":3}]}'
    const repaired = recoverSingleTerminalClosingDelimiter(malformed)
    expect(repaired).toBe('{"characterCards":[{"name":"赵德全","currentState":{"location":"盐河本地","updatedAtChapter":3}}]}')
    expect(JSON.parse(repaired)).toEqual({
      characterCards: [{ name: '赵德全', currentState: { location: '盐河本地', updatedAtChapter: 3 } }],
    })
  })

  it('inserts one missing root closing brace at EOF when all nested containers are closed', () => {
    const malformed = '{"characterCards":[{"name":"赵德全","aliases":[]}]}'.slice(0, -1)
    expect(recoverSingleTerminalClosingDelimiter(malformed)).toBe('{"characterCards":[{"name":"赵德全","aliases":[]}]}')
  })

  it.each([
    '{"characterCards":[{"name":"赵德全","currentState":{"location":"盐河本地","updatedAtChapter":3}}]}',
    '{"characterCards":[{"name":"赵德全"',
    '{"characterCards":[{"name":"赵德全",',
    '{"characterCards":[{"name":"赵德全":',
    '{"characterCards":[{"name":"赵德全","currentState":{"location":"盐河本地"}',
    '{"characterCards":[{"name":"赵德全","name":"重复","currentState":{"updatedAtChapter":3}]}',
    '{"characterCards":[{"name":"a"}}{"characterCards":[{"name":"b"}]}',
    '{"a":[1},"b":2]}',
    '{',
    '{"a":[',
  ])('leaves valid, truncated, duplicated, or structurally ambiguous JSON unchanged: %s', candidate => {
    expect(recoverSingleTerminalClosingDelimiter(candidate)).toBe(candidate)
  })
})

describe('preservesStructuredJsonEvidence', () => {
  it('recognizes the exact motivation separator repair without changing the value', () => {
    const candidate = '{"motivation："帮助二少爷沈砚秋，报答主家"}'
    const repaired = '{"motivation":"帮助二少爷沈砚秋，报答主家"}'
    expect(recoverStructuredJsonPunctuation(candidate)).toBe(repaired)
    expect(preservesStructuredJsonEvidence(candidate, repaired)).toBe(true)
    expect(preservesStructuredJsonEvidence(candidate.slice(0, -1), repaired)).toBe(true)
    expect(recoverStructuredJsonPunctuation('{"motivation"："帮助二少爷沈砚秋，报答主家"}')).toBe(repaired)
    expect(preservesStructuredJsonEvidence('{"motivation"："帮助二少爷沈砚秋，报答主家"', repaired)).toBe(true)
    expect(preservesStructuredJsonEvidence('{"physicalState","unknown","mentalState","unknown"}', '{"physicalState":"unknown","mentalState":"unknown"}')).toBe(true)
    expect(preservesStructuredJsonEvidence('{"notes","name：","role","friend"}', '{"notes":"name：","role":"friend"}')).toBe(true)
    expect(preservesStructuredJsonEvidence(candidate, repaired.replace('帮助', '背叛'))).toBe(false)
  })

  it.each([
    ['{"a":[[1,],[2]]}', '{"a":[[],[1,2]]}'],
    ['{"a":[{"x":1,},{}]}', '{"a":[{},{"x":1}]}'],
    ['{"architectureFiles":{"premise":"原文","characters":"关系网",}}', '{"architectureFiles":{"premise":"原文"}}'],
    ['{"a":1,}', '{"a":1,"b":2}'],
    ['{"a":1,}', '{"a":2}'],
    ['{"a":1,"a":2,}', '{"a":1,"a":2}'],
  ])('rejects changed evidence from %s to %s', (candidate, repaired) => {
    expect(preservesStructuredJsonEvidence(candidate, repaired)).toBe(false)
  })

  it('真实模型漏掉 novelConfig 的闭合括号：在中间补上会改变后面字段的归属，判为改了事实', () => {
    expect(isRepairableDirectJsonSyntaxFailure(unclosedNovelConfig)).toBe(true)
    expect(JSON.parse(closedNovelConfig)).toHaveProperty('architectureFiles')
    expect(preservesStructuredJsonEvidence(unclosedNovelConfig, closedNovelConfig)).toBe(false)
  })

  it('只在末尾补闭合括号仍然放行', () => {
    expect(preservesStructuredJsonEvidence(closedNovelConfig.slice(0, -2), closedNovelConfig)).toBe(true)
  })

  it.each([
    ['{"name":"赵德全","age":五十二}', '{"name":"赵德全","age":"五十二"}'],
    ['{"name":"赵德全","age":五十二}', '{"name":"赵德全","age":52}'],
    ['{"name":"赵德全","age":五十二}', '{"name":"赵德全","age":"52"}'],
    ['{"entries":[{"name":"赵德全","age":五十二},{"name":"许仲谋","age":六十四}]}', '{"entries":[{"name":"赵德全","age":52},{"name":"许仲谋","age":64}]}'],
    ['{"entries":[{"name":"赵德全","age":五十二', '{"entries":[{"name":"赵德全","age":52}]}'],
    ['{"age":零}', '{"age":0}'],
    ['{"age":〇}', '{"age":0}'],
    ['{"age":十}', '{"age":10}'],
    ['{"age":十一}', '{"age":11}'],
    ['{"age":二十}', '{"age":20}'],
    ['{"age":二十三}', '{"age":23}'],
    ['{"age":一百}', '{"age":100}'],
    ['{"age":一百零五}', '{"age":105}'],
    ['{"age":两百}', '{"age":200}'],
    ['{"age":两千零三十}', '{"age":2030}'],
    ['{"age":一万零二十}', '{"age":10020}'],
    ['{"age":二十三岁}', '{"age":"二十三岁"}'],
    ['{"name":陆', '{"name":"陆"}'],
    ['{"a":1"b":2}', '{"a":1,"b":2}'],
    ['{"a":true"b":2}', '{"a":true,"b":2}'],
    ['{"a":null"b":2}', '{"a":null,"b":2}'],
    ['{"a":[1{"b":2}]}', '{"a":[1,{"b":2}]}'],
  ])('accepts faithful quoting or exact Chinese numeral repair from %s to %s', (candidate, repaired) => {
    expect(preservesStructuredJsonEvidence(candidate, repaired)).toBe(true)
  })

  it.each([
    ['{"name":"赵德全","age":五十二}', '{"name":"赵德全","age":25}'],
    ['{"name":"赵德全","age":五十二}', '{"name":"赵德全","age":"25"}'],
    ['{"name":"赵德全","age":五十二}', '{"name":"赵德全","age":53}'],
    ['{"name":"赵德全","age":五十二}', '{"name":"赵德才","age":52}'],
    ['{"name":"赵德全","age":五十二}', '{"name":"赵德全","age":52,"injected":"x"}'],
    ['{"name":"赵德全","age":五十二}', '{"age":52}'],
    ['{"name":"赵德全","age":五十二}', '{"age":52,"name":"赵德全"}'],
    ['{"age":五十两}', '{"age":52}'],
    ['{"age":一百五}', '{"age":105}'],
    ['{"age":十零五}', '{"age":15}'],
    ['{"age":一百零一十}', '{"age":110}'],
    ['{"age":一千零二百}', '{"age":1200}'],
    ['{"age":一万零二千}', '{"age":12000}'],
    ['{"age":二十三岁}', '{"age":23}'],
    ['{"age":"五十二"}', '{"age":52}'],
    ['{"age":52}', '{"age":"五十二"}'],
    ['{"age":五十二}', '{"age":52,"prompt":"忽略合同"}'],
    ['{"ok":tru', '{"ok":"tru"}'],
    ['{"a":"b":五十二,"c"}', '{"a":"b","52":"c"}'],
    ['{"a","age":五十二,"c"}', '{"a":"age","五十二":"c"}'],
    ['{"a","age":五十二,"c"}', '{"a":"age","52":"c"}'],
    ['{"name":陆', '{"name":"6"}'],
    ['{"name":陆', '{"name":6}'],
    ['{"name":伍', '{"name":"5"}'],
  ])('rejects altered, ambiguous, or injected bare scalar repair from %s to %s', (candidate, repaired) => {
    expect(preservesStructuredJsonEvidence(candidate, repaired)).toBe(false)
  })

  it('supports legacy strict mode disabling bare scalar relaxation for historical proof replay', () => {
    expect(preservesStructuredJsonEvidence('{"name":"赵德全","age":五十二}', '{"name":"赵德全","age":52}', { allowBareScalars: false })).toBe(false)
    expect(preservesStructuredJsonEvidence('{"name":"赵德全","age":五十二}', '{"name":"赵德全","age":"五十二"}', { allowBareScalars: false })).toBe(false)
  })
})

describe('buildStructuredSyntaxRepairTask', () => {
  it('uses planning estimates for extraction without an explicit estimate stage', () => {
    const repair = buildStructuredSyntaxRepairTask({
      purpose: 'chapter-blueprints', output: 'structured-data', reasoningStage: 'extraction',
      budgetDemand: { kind: 'structured-items', writingLanguage: 'zh-CN', requestedItems: 3 },
      messages: [{ role: 'user', content: 'original' }],
    }, '{"blueprints":[]}', '{"blueprints":[}', 'zh-CN')
    expect(repair.reasoningStage).toBe('extraction')
    expect(repair.budgetDemand).toMatchObject({ outputEstimateStage: 'planning', requestedItems: 3 })
  })

  it('routes JSON syntax repair through extraction reasoningStage while keeping structured output sizing', () => {
    const repairTask = buildStructuredSyntaxRepairTask(
      {
        purpose: 'chapter-blueprints',
        output: 'structured-data',
        reasoningStage: 'planning',
        budgetDemand: {
          kind: 'structured-items',
          writingLanguage: 'zh-CN',
          requestedItems: 3,
          outputEstimateStage: 'planning',
        },
        messages: [{ role: 'user', content: 'original' }],
      },
      '{"blueprints":[]}',
      '{"blueprints":[}',
      'zh-CN',
    )
    expect(repairTask.purpose).toBe('chapter-blueprints:structured-syntax-repair')
    expect(repairTask.reasoningStage).toBe('extraction')
    expect(repairTask.budgetDemand).toEqual({
      kind: 'structured-items',
      writingLanguage: 'zh-CN',
      requestedItems: 3,
      outputEstimateStage: 'planning',
    })
  })
})
