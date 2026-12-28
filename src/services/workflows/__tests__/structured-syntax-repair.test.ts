import { describe, expect, it } from 'vitest'

import { closedNovelConfig, unclosedNovelConfig } from './import-inference-syntax.fixture'
import {
  buildStructuredSyntaxRepairTask,
  isRepairableDirectJsonSyntaxFailure,
  preservesStructuredJsonEvidence,
} from '../structured-syntax-repair'

describe('preservesStructuredJsonEvidence', () => {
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
