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
  ])('leaves ambiguous or unrelated input alone: %s', candidate => {
    expect(recoverStructuredJsonPunctuation(candidate)).toBe(candidate)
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
