import { describe, expect, it } from 'vitest'
import {
  buildBlueprintContinuityCheckTask, buildEpistemicCheckNodes, continuityFindingKey, isChapterAsChecked,
  isSecretActiveForContinuityCheck, parseBlueprintContinuityCheck, sameContinuityCheckNodeList,
  selectContinuityCheckScope, type ContinuityCheckChapter, type ContinuityCheckNode,
} from '../blueprint-continuity-check'
import type { ContinuityNode } from '../character-continuity'
import { exemptedFactKeys, findBlueprintContinuityRisks } from '../consistency-preflight'

const chapter = (chapterNumber: number, keyEvents = '并肩作战'): ContinuityCheckChapter => ({
  chapterNumber, title: `第${chapterNumber}章`, role: '', purpose: '', keyEvents, characters: [], suspenseHook: '', userGuidance: '', notes: '',
})
const node = (eventId: string, fromChapter: number): ContinuityCheckNode => ({ eventId, since: { zhCN: `第 ${fromChapter - 1} 章定稿后`, enUS: '' }, fromChapter, subjectName: '林岚', aspect: 'physicalState', value: '重伤' })
const line = (over: Record<string, unknown>) => JSON.stringify({ findings: [{ chapterNumber: 3, eventIds: ['e1'], issue: '矛盾', suggestion: '改', ...over }] })
const parse = (text: string) => parseBlueprintContinuityCheck(text, [chapter(2), chapter(3)], [node('真实节点', 2), node('后来的节点', 9)])

describe('parseBlueprintContinuityCheck', () => {
  it('把模型的短 id 换回真实 eventId', () => {
    expect(parse(line({})).findings).toEqual([{ chapterNumber: 3, eventIds: ['真实节点'], points: [{ issue: '矛盾', suggestion: '改' }] }])
  })
  it('引用该章还看不到的节点按编造处理', () => {
    expect(parse(line({ eventIds: ['e2'] }))).toMatchObject({ findings: [], droppedFindings: 1 })
  })
  it.each([
    ['章号不是数字', { chapterNumber: '3' }], ['eventIds 为空', { eventIds: [] }], ['eventIds 不是数组', { eventIds: 'e1' }],
    ['说明为空', { issue: ' ' }], ['建议过长', { suggestion: '长'.repeat(601) }],
  ])('%s：丢弃这一条', (_name, over) => {
    expect(parse(line(over))).toMatchObject({ findings: [], droppedFindings: 1 })
  })
  it('整段读不出来才抛错', () => {
    expect(() => parse('不是 JSON')).toThrow()
    expect(() => parse('{"wrong":[]}')).toThrow('GENERATION_GRAPH_CONTINUITY_RESULT_INVALID')
  })
  it('容忍代码围栏，空结果写明检查到第几章', () => {
    expect(parse('```json\n{"findings":[]}\n```')).toEqual({ checkedThroughChapter: 3, findings: [], droppedFindings: 0 })
  })
  it('同章同依据的几条矛盾并进一条结论，逐条都留着，原样重复的只留一次', () => {
    const items = [
      { chapterNumber: 3, eventIds: ['e1'], issue: '一', suggestion: '改甲' },
      { chapterNumber: 3, eventIds: ['e1'], issue: '二', suggestion: '改乙' },
      { chapterNumber: 3, eventIds: ['e1'], issue: '一', suggestion: '改甲' },
    ]
    expect(parse(JSON.stringify({ findings: items })).findings).toEqual([{ chapterNumber: 3, eventIds: ['真实节点'], points: [
      { issue: '一', suggestion: '改甲' }, { issue: '二', suggestion: '改乙' },
    ] }])
  })
})

describe('selectContinuityCheckScope', () => {
  const blueprint = (chapterNumber: number, keyEvents = '事件') => ({ ...chapter(chapterNumber, keyEvents), notesUpdatedAt: '' })
  const author = (eventId: string, value: string, effectiveChapter: number): ContinuityNode => ({ eventId, subjectId: '甲', subjectName: '林岚', aspect: 'physicalState', value, effectiveChapter, provenance: { kind: 'author', operationId: eventId }, draftId: null, seq: 1, quote: null })

  it('同系列只留各章生效的最新节点，未来才生效的节点按章进入', () => {
    const scope = selectContinuityCheckScope([blueprint(5)], [author('旧', '轻伤', 1), author('新', '重伤', 3), author('未来', '痊愈', 9)], 100_000)
    expect(scope.nodes.map(item => item.eventId)).toEqual(['新'])
  })
  it('没有定稿原文的派生节点不进输入', () => {
    const derived = { ...author('派生', '重伤', 1), provenance: { kind: 'derived' as const, source: { draftId: 1, chapterNumber: 1, finalizationId: 'f', contentHash: 'h' } } }
    expect(selectContinuityCheckScope([blueprint(5)], [derived], 100_000).nodes).toEqual([])
  })
  it('窗口连一章都放不下：仍放第一章，不拒绝检查', () => {
    expect(selectContinuityCheckScope([blueprint(3), blueprint(2)], [], 0).chapters.map(item => item.chapterNumber)).toEqual([2])
  })
  it('按章号从小到大放，放不下就停，不跳过', () => {
    const scope = selectContinuityCheckScope([blueprint(4, '短'), blueprint(2, '长'.repeat(900)), blueprint(3, '短')], [], 2_000)
    expect(scope.chapters.map(item => item.chapterNumber)).toEqual([2])
  })
  it.each([
    ['后来清空', author('清空', '', 3)],
    ['后来换了值', author('痊愈', '痊愈', 3)],
  ])('节点在后面的章%s：后面那章引用它的结论丢弃，前面的章照常', (_name, later) => {
    const scope = selectContinuityCheckScope([blueprint(2), blueprint(3)], [author('重伤', '重伤', 1), later], 100_000)
    const injuryId = `e${scope.nodes.findIndex(item => item.eventId === '重伤') + 1}`
    const cite = (chapterNumber: number) => JSON.stringify({ findings: [{ chapterNumber, eventIds: [injuryId], issue: '矛盾', suggestion: '改' }] })
    expect(parseBlueprintContinuityCheck(cite(2), scope.chapters, scope.nodes)).toMatchObject({ findings: [{ chapterNumber: 2 }], droppedFindings: 0 })
    expect(parseBlueprintContinuityCheck(cite(3), scope.chapters, scope.nodes)).toMatchObject({ findings: [], droppedFindings: 1 })
    const task = buildBlueprintContinuityCheckTask({ writingLanguage: 'zh-CN', ...scope })
    expect(JSON.parse(task.messages[1]!.content).timeline).toContainEqual({ id: injuryId, character: '林岚', aspect: 'physicalState', value: '重伤', appliesFrom: 1, noLongerAppliesFrom: 3 })
  })
})

describe('依据的来历和规则卡同一种说法', () => {
  const SOURCE = { draftId: 8, finalizationId: 'f8', chapterNumber: 8, contentHash: 'h8' }
  const relation = (provenance: ContinuityNode['provenance']): ContinuityNode => ({
    eventId: 'relation:line', subjectId: 'a', subjectName: '林晚', targetId: 'b', targetName: '沈舟', relationshipId: 'line', aspect: 'relation',
    value: '决裂', effectiveChapter: 8, provenance, draftId: null, seq: 1, quote: { start: 0, end: 7, text: '两人当场决裂。' },
  })
  const plan = { chapterNumber: 12, title: '同行', role: '发展', purpose: '两人赶路', keyEvents: '山路遇雨', characters: ['林晚', '沈舟'],
    suspenseHook: '', userGuidance: '', notes: '', relationshipHints: [{ from: '林晚', to: '沈舟', relation: '亲密同伴' }] }
  it.each([
    ['角色页或名册设的', { kind: 'author', operationId: 'op' }, '第 8 章起', 'from chapter 8'],
    ['定稿派生的', { kind: 'derived', source: SOURCE }, '第 8 章定稿后', 'since chapter 8 was finalized'],
    ['升级前的', { kind: 'legacy' }, '升级前的设定里', 'in your notes from before the upgrade'],
  ] as const)('%s', (_name, provenance, zhCN, enUS) => {
    const relationNode = relation(provenance)
    const [aiNode] = selectContinuityCheckScope([{ ...plan, notesUpdatedAt: '' }], [relationNode], 100_000).nodes
    const [rule] = findBlueprintContinuityRisks([], plan, [], [relationNode])
    expect(aiNode!.since).toEqual({ zhCN, enUS })
    expect(rule!.issue.zhCN).toContain(`但${zhCN}两人是`)
    expect(rule!.issue.enUS).toContain(`but ${enUS} they are`)
  })
})

it('任务把节点换成短 id，不带真实 eventId，也不带来历说法', () => {
  const task = buildBlueprintContinuityCheckTask({ writingLanguage: 'zh-CN', chapters: [chapter(2)], nodes: [node('derived:很长的UUID', 2)] })
  expect(task.messages[1]!.content).toContain('"id":"e1"')
  expect(task.messages[1]!.content).not.toContain('很长的UUID')
  expect(JSON.parse(task.messages[1]!.content).timeline).toEqual([{ id: 'e1', character: '林岚', aspect: 'physicalState', value: '重伤', appliesFrom: 2 }])
})

it('蓝图改过就不算已检查，空保存和时间戳不算改', () => {
  const checked = chapter(2)
  expect(isChapterAsChecked(checked, { ...checked, notesUpdatedAt: '今天' })).toBe(true)
  expect(isChapterAsChecked(checked, { ...checked, keyEvents: '改了', notesUpdatedAt: '' })).toBe(false)
  expect(isChapterAsChecked(checked, undefined)).toBe(false)
})

it('豁免键与 eventIds 顺序无关，按章和全书豁免都经同一过滤', () => {
  const key = continuityFindingKey(['b', 'a'])
  expect(key).toBe(continuityFindingKey(['a', 'b']))
  expect(key).toMatch(/^ai:[0-9a-f]{16}$/u)
  expect(exemptedFactKeys([{ stableFactKey: key, reason: '', revoked: false, chapterNumber: 3 }], 3).has(key)).toBe(true)
  expect(exemptedFactKeys([{ stableFactKey: key, reason: '', revoked: false, chapterNumber: 3 }], 4).has(key)).toBe(false)
  expect(exemptedFactKeys([{ stableFactKey: key, reason: '', revoked: false, chapterNumber: null }], 4).has(key)).toBe(true)
  expect(exemptedFactKeys([{ stableFactKey: key, reason: '', revoked: true, chapterNumber: 3 }], 3).has(key)).toBe(false)
})

it('0 定稿时间线时可合成 secret/thread/bp 节点并校验 epistemic_leak 与揭晓章边界', () => {
  const scope = selectContinuityCheckScope(
    [
      { ...chapter(2, '林岚怀疑沈舟是内鬼'), povCharacter: '林岚', mustAvoid: '勿剧透', notesUpdatedAt: '' },
      { ...chapter(10, '第10章揭晓真相'), povCharacter: '林岚', notesUpdatedAt: '' },
    ],
    [],
    100_000,
    {
      includeBlueprintNodes: true,
      characters: [{ characterId: 'c-shen', name: '沈舟' }],
      secrets: [{
        id: 'sec-mole',
        title: '沈舟是内鬼',
        truth: '沈舟已将密钥交给黑潮会。',
        visibility: 'selected',
        knownByCharacterIds: ['c-shen'],
        revealChapter: 10,
        publiclyKnownFromChapter: 10,
        revealedInFinalizedChapter: null,
      }],
      threads: [{
        id: 7,
        title: '北塔密谋',
        type: '暗线',
        targetStartChapter: 8,
        targetEndChapter: 12,
        authorIntent: '第10章揭示幕后主使。',
        status: 'planned',
        dormantChapters: 0,
        overdue: false,
        events: [],
        createdAt: '',
        updatedAt: '',
      }],
    },
  )
  expect(scope.nodes.map(item => item.eventId)).toEqual(['secret:sec-mole', 'thread:7', 'bp:2', 'bp:10'])
  const parsed = parseBlueprintContinuityCheck(
    JSON.stringify({
      findings: [
        { chapterNumber: 2, eventIds: ['secret:sec-mole'], category: 'epistemic_leak', issue: '第 2 章提前剧透', suggestion: '删去剧透' },
        { chapterNumber: 10, eventIds: ['secret:sec-mole'], category: 'epistemic_leak', issue: '第 10 章已到揭晓章不应算越界', suggestion: '忽略' },
      ],
    }),
    scope.chapters,
    scope.nodes,
  )
  expect(parsed).toEqual({
    checkedThroughChapter: 10,
    droppedFindings: 1,
    findings: [{
      chapterNumber: 2,
      eventIds: ['secret:sec-mole'],
      points: [{ category: 'epistemic_leak', issue: '第 2 章提前剧透', suggestion: '删去剧透' }],
    }],
  })
  expect(isChapterAsChecked(scope.chapters[0]!, { ...scope.chapters[0]!, povCharacter: '沈舟', notesUpdatedAt: '' })).toBe(false)
})

it('公开秘密与已揭晓秘密不生成 epistemic 节点，且位置别名 eN 不得映射到合成节点', () => {
  const scope = selectContinuityCheckScope(
    [
      { ...chapter(5, '第5章事件'), povCharacter: '林岚', notesUpdatedAt: '' },
      { ...chapter(6, '第6章事件'), povCharacter: '林岚', notesUpdatedAt: '' },
    ],
    [],
    100_000,
    {
      includeBlueprintNodes: true,
      characters: [{ characterId: 'c-shen', name: '沈舟' }],
      secrets: [
        {
          id: 'sec-public',
          title: '公开秘密',
          truth: '所有人早已知道。',
          visibility: 'public',
          knownByCharacterIds: [],
          revealChapter: null,
          revealedInFinalizedChapter: null,
        },
        {
          id: 'sec-revealed',
          title: '已揭晓秘密',
          truth: '第3章已揭晓。',
          visibility: 'nobody',
          knownByCharacterIds: [],
          revealChapter: 10,
          revealedInFinalizedChapter: 3,
        },
        {
          id: 'sec-active',
          title: '未揭晓秘密',
          truth: '第12章才揭晓。',
          visibility: 'selected',
          knownByCharacterIds: ['c-shen'],
          revealChapter: 12,
          revealedInFinalizedChapter: null,
        },
      ],
    },
  )
  expect(scope.nodes.map(item => item.eventId)).toEqual(['secret:sec-active', 'bp:5', 'bp:6'])
  const rejectedPositional = parseBlueprintContinuityCheck(
    JSON.stringify({
      findings: [
        { chapterNumber: 5, eventIds: ['e1'], category: 'epistemic_leak', issue: '误用位置别名', suggestion: '应丢弃' },
      ],
    }),
    scope.chapters,
    scope.nodes,
  )
  expect(rejectedPositional).toEqual({
    checkedThroughChapter: 6,
    findings: [],
    droppedFindings: 1,
  })
})

it('已揭晓秘密不占 4096 token 预算，不会挤掉候选章节覆盖', () => {
  const revealedSecrets = Array.from({ length: 20 }, (_, index) => ({
    id: `sec-revealed-${index + 1}`,
    title: `旧卷秘密${index + 1}`,
    truth: '已揭晓的历史真相详情。'.repeat(25),
    visibility: 'nobody' as const,
    knownByCharacterIds: [],
    revealChapter: 10,
    revealedInFinalizedChapter: 5,
  }))
  const candidateChapters = [15, 16, 17, 18].map(chapterNumber => ({
    ...chapter(chapterNumber, `第${chapterNumber}章推进调查`),
    povCharacter: '林岚',
    notesUpdatedAt: '',
  }))
  const scope = selectContinuityCheckScope(
    candidateChapters,
    [],
    4_096,
    {
      includeBlueprintNodes: true,
      secrets: revealedSecrets,
    },
  )
  expect(scope.chapters.map(item => item.chapterNumber)).toEqual([15, 16, 17, 18])
  expect(scope.nodes.filter(item => item.aspect === 'story_secret')).toEqual([])
})

it('更换未解析角色归属时 targetName 不泄露 UUID 且 scopeSignature 触发过期检测并可经 JSON 持久化', () => {
  const checkedChapters = [chapter(2, '第2章调查')]
  const secretOwnerA = {
    id: 'sec-owner',
    title: '密室钥匙',
    truth: '只有内鬼持有备用钥匙。',
    visibility: 'selected' as const,
    knownByCharacterIds: ['char-uuid-a'],
    revealChapter: 12,
    revealedInFinalizedChapter: null,
  }
  const secretOwnerB = {
    ...secretOwnerA,
    knownByCharacterIds: ['char-uuid-b'],
  }

  const zhNodesA = buildEpistemicCheckNodes(checkedChapters, { secrets: [secretOwnerA], characters: [] }, 'zh-CN')
  const zhNodesB = buildEpistemicCheckNodes(checkedChapters, { secrets: [secretOwnerB], characters: [] }, 'zh-CN')
  const enNodesA = buildEpistemicCheckNodes(checkedChapters, { secrets: [secretOwnerA], characters: [] }, 'en-US')
  const enNodesB = buildEpistemicCheckNodes(checkedChapters, { secrets: [secretOwnerB], characters: [] }, 'en-US')

  expect(zhNodesA[0]!.targetName).toBe('1 位未命名角色')
  expect(zhNodesB[0]!.targetName).toBe('1 位未命名角色')
  expect(enNodesA[0]!.targetName).toBe('1 unnamed character')
  expect(enNodesB[0]!.targetName).toBe('1 unnamed character')
  expect(JSON.stringify(zhNodesA)).not.toContain('char-uuid-a')
  expect(JSON.stringify(zhNodesB)).not.toContain('char-uuid-b')
  expect(zhNodesA[0]!.scopeSignature).toMatch(/^[0-9a-f]{16}$/u)
  expect(zhNodesB[0]!.scopeSignature).toMatch(/^[0-9a-f]{16}$/u)
  expect(zhNodesA[0]!.scopeSignature).not.toBe(zhNodesB[0]!.scopeSignature)

  const persisted = JSON.parse(JSON.stringify(zhNodesA)) as ContinuityCheckNode[]
  expect(sameContinuityCheckNodeList(new Map(zhNodesA.map(item => [item.eventId, item])), persisted)).toBe(true)
  expect(sameContinuityCheckNodeList(new Map(zhNodesB.map(item => [item.eventId, item])), persisted)).toBe(false)

  const promptPayload = buildBlueprintContinuityCheckTask({ writingLanguage: 'zh-CN', chapters: checkedChapters, nodes: zhNodesA })
  expect(promptPayload.messages[1]!.content).not.toContain('scopeSignature')
  expect(promptPayload.messages[1]!.content).not.toContain(zhNodesA[0]!.scopeSignature!)

  expect(isSecretActiveForContinuityCheck({ ...secretOwnerA, revealChapter: 2 }, 2)).toBe(true)
  expect(isSecretActiveForContinuityCheck({ ...secretOwnerA, readerRevealedChapter: 2 }, 2)).toBe(true)
  expect(isSecretActiveForContinuityCheck({ ...secretOwnerA, publiclyKnownFromChapter: 2 }, 2)).toBe(false)
  expect(isSecretActiveForContinuityCheck({ ...secretOwnerA, publiclyKnownFromChapter: 3 }, 2)).toBe(true)
  expect(isSecretActiveForContinuityCheck({ ...secretOwnerA, revealChapter: null }, 2)).toBe(true)
})
