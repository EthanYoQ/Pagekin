import { describe, expect, it } from 'vitest'
import { selectCopy } from '../../../../i18n/core'
import type { ContinuityCheckNode } from '../../../../shared/blueprint-continuity-check'
import { continuityBasis } from '../../../../shared/blueprint-relation-conflict'
import { basisLine } from '../basis-line'

const japanese = selectCopy.bind(null, 'ja-JP')

describe('basisLine in the Japanese interface', () => {
  it('writes the chapter and the state field in Japanese', () => {
    const node: ContinuityCheckNode = { eventId: 'e', since: { zhCN: '第 3 章起', enUS: 'from chapter 3', jaJP: '第3章から' }, fromChapter: 4, subjectName: '林岚', aspect: 'physicalState', value: '重伤' }
    expect(basisLine(node, japanese)).toBe('第3章から、林岚の身体の状態は「重伤」')
  })

  it('writes a relation in Japanese', () => {
    const node: ContinuityCheckNode = { eventId: 'e', since: { zhCN: '第 3 章起', enUS: 'from chapter 3', jaJP: '第3章から' }, fromChapter: 4, subjectName: '林岚', aspect: 'relation', targetName: '守塔人', value: '决裂' }
    expect(basisLine(node, japanese)).toBe('第3章から、林岚と守塔人の関係は「决裂」')
  })

  it('keeps the Chinese chapter phrase for nodes saved before the Japanese phrase existed', () => {
    const node: ContinuityCheckNode = { eventId: 'e', since: { zhCN: '第 3 章起', enUS: 'from chapter 3' }, fromChapter: 4, subjectName: '林岚', aspect: 'relation', targetName: '守塔人', value: '决裂' }
    expect(basisLine(node, japanese)).toBe('第 3 章起、林岚と守塔人の関係は「决裂」')
  })

  it('gives every provenance a Japanese chapter phrase', () => {
    const base = { eventId: 'e', subjectName: '林岚', aspect: 'relation' as const, value: '决裂', effectiveChapter: 8, draftId: null, seq: 1 }
    const phrases = [
      { kind: 'author', operationId: 'op' },
      { kind: 'legacy' },
    ].map(provenance => continuityBasis({ ...base, provenance } as Parameters<typeof continuityBasis>[0])!.since.jaJP)
    expect(phrases).toEqual(['第8章から', 'アップグレード前の設定で'])
  })
})
