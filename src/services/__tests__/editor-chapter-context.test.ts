import { afterEach, expect, it, vi } from 'vitest'
import { prepareEditorChapterContext } from '../editor-chapter-context'
import { getBuiltinPromptTemplate } from '../builtin-prompt-templates'
import { buildEditorInlineContext, editorInlineTask } from '../../../electron/services/editor-inline-generation'
import type { NarrativeThreadView } from '../../shared/narrative-thread'

const session = { projectId: '项目', leaseId: '会话', projectPath: 'C:/合成项目' }
const blueprint = { chapterNumber: 30, title: '北塔', role: '', purpose: '找钥匙', keyEvents: '林岚在北塔找到钥匙', characters: ['林岚'], suspenseHook: '', userGuidance: '别让周砚出场', notes: '', notesUpdatedAt: '' }
const thread: NarrativeThreadView = { id: 1, title: '青铜钥匙', type: '伏笔', targetStartChapter: 20, targetEndChapter: 40, authorIntent: '钥匙要有交代', status: 'progressing',
  dormantChapters: 0, overdue: false, createdAt: '', updatedAt: '', events: [
    { id: 1, planId: 1, draftId: 12, type: 'progressing', evidence: '钥匙落进井里', reason: '', chapterNumber: 12, chapterTitle: '', createdAt: '' },
    { id: 2, planId: 1, draftId: 31, type: 'resolved', evidence: 'LATER_THREAD_EVIDENCE', reason: '', chapterNumber: 31, chapterTitle: '', createdAt: '' }] }
const card = { name: '林岚', role: 'protagonist', currentState: { location: '北塔', mentalState: 'LATER_AUTHOR_STATE',
  provenance: { location: { kind: 'author', chapterNumber: 30 }, mentalState: { kind: 'author', chapterNumber: 31 } } } }
function bridge(handlers: Record<string, (...args: unknown[]) => unknown>) {
  const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    const handler = handlers[channel]
    if (!handler) throw new Error(`unexpected ${channel}`)
    return handler(...args)
  })
  vi.stubGlobal('window', { aiNovelAPI: { invoke, on: () => () => {} } })
  return invoke
}
const reads = {
  'db:blueprint-get': () => blueprint,
  'db:story-secrets-get': () => [],
  'db:character-roster-read': () => ({ status: 'ready', entries: [card], aliases: [] }),
  'db:narrative-thread-list-relevant': () => [thread],
  'db:draft-get-finalized': () => ({ id: 29 }),
  'db:draft-get-full': () => ({ id: 29, content: '第二十九章的结尾，雨停了。' }),
}
const prepareWithCounts = (action: 'continue' | 'refine' | 'dialogue', precedingChars = 0) => prepareEditorChapterContext({ session, novelConfig: { narrativePOV: 'first_person', writingStyle: '冷峻' },
  language: 'zh-CN', chapterNumber: 30, action, precedingChars })
const prepare = async (action: 'continue' | 'refine' | 'dialogue', precedingChars = 0) => (await prepareWithCounts(action, precedingChars)).context
afterEach(() => vi.unstubAllGlobals())

it('改第 30 章时，人物状态和线索证据只取到第 30 章为止', async () => {
  const invoke = bridge(reads)
  const context = await prepare('continue')
  const text = context.blocks.map(block => block.text).join('\n')
  expect(text).toContain('location@chapter30: 北塔')
  expect(text).toContain('来源第12章：钥匙落进井里')
  expect(text).not.toContain('LATER_AUTHOR_STATE')
  expect(text).not.toContain('LATER_THREAD_EVIDENCE')
  expect(context.blocks.map(block => block.kind)).toEqual(['style', 'blueprint', 'characters', 'threads', 'previous-ending'])
  expect(context.blocks.find(block => block.kind === 'blueprint')?.text).toContain('作者微操：别让周砚出场')
  expect(invoke.mock.calls.filter(([channel]) => channel === 'db:draft-get-finalized')).toHaveLength(1)
  expect(invoke.mock.calls.filter(([channel]) => channel === 'db:draft-get-full')).toHaveLength(1)
})
it('润色只读文风视角，不读蓝图、人物、线索', async () => {
  const invoke = bridge(reads)
  const context = await prepare('refine')
  expect(context.blocks).toEqual([{ kind: 'style', text: '叙事视角：第一人称\n文风：冷峻', required: true }])
  expect(invoke).not.toHaveBeenCalled()
})
it('选区前的本章正文够长时，续写不读上一章结尾', async () => {
  const invoke = bridge(reads)
  const context = await prepare('continue', 800)
  expect(context.blocks.map(block => block.kind)).not.toContain('previous-ending')
  expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('db:draft-get-full')
})
it('人物名册或线索读不出时只记 unreadable，其余块照常备好', async () => {
  bridge({ ...reads, 'db:character-roster-read': () => { throw new Error('SQLITE_CORRUPT') }, 'db:narrative-thread-list-relevant': () => { throw new Error('SQLITE_BUSY') } })
  const context = await prepare('dialogue')
  expect(context.unreadable).toEqual(['characters'])
  expect(context.blocks.map(block => block.kind)).toEqual(['style', 'blueprint'])
  bridge({ ...reads, 'db:narrative-thread-list-relevant': () => { throw new Error('SQLITE_BUSY') } })
  expect((await prepare('continue')).unreadable).toEqual(['threads'])
})
it('相关线索超出条数或长度上限时，记下没带上的条数', async () => {
  const many = Array.from({ length: 7 }, (_, index) => ({ ...thread, id: index + 1, title: `线索${index + 1}` }))
  bridge({ ...reads, 'db:narrative-thread-list-relevant': () => many })
  const trimmed = await prepareWithCounts('continue')
  expect(trimmed.context.blocks.find(block => block.kind === 'threads')?.text).not.toContain('线索7')
  expect(trimmed.threadsLeftOut).toBe(1)
  bridge({ ...reads, 'db:narrative-thread-list-relevant': () => [{ ...thread, authorIntent: '长'.repeat(1300) }] })
  const tooLong = await prepareWithCounts('continue')
  expect(tooLong.context.blocks.map(block => block.kind)).not.toContain('threads')
  expect(tooLong.threadsLeftOut).toBe(1)
})
it('视角人物不在出场人物里时，人物块仍带上他的档案，且同一人只带一次', async () => {
  const pov = { name: '苏晚', role: 'supporting', personality: 'POV_PROFILE', currentState: {} }
  for (const characters of [['林岚'], ['林岚', '苏晚'], []]) {
    bridge({ ...reads, 'db:blueprint-get': () => ({ ...blueprint, characters, povCharacter: '苏晚' }),
      'db:character-roster-read': () => ({ status: 'ready', entries: [card, pov], aliases: [] }) })
    const text = (await prepare('continue')).blocks.find(block => block.kind === 'characters')?.text ?? ''
    expect(text.split('POV_PROFILE').length - 1).toBe(1)
  }
})
it('蓝图填了本章起点、终点、不要写、视角人物时，续写的蓝图块逐项带上；没填时不出现', async () => {
  bridge({ ...reads, 'db:blueprint-get': () => ({ ...blueprint, startState: '林岚刚爬上灯室', endState: '林岚拿到钥匙下塔', mustAvoid: '周砚不出场', povCharacter: '林岚' }) })
  const filled = (await prepare('continue')).blocks.find(block => block.kind === 'blueprint')?.text
  expect(filled).toContain('本章起点（正文从这个局面接着写）：林岚刚爬上灯室')
  expect(filled).toContain('本章终点（正文写到这里收住，不越过）：林岚拿到钥匙下塔')
  expect(filled).toContain('本章不要写（正文不得出现）：周砚不出场')
  expect(filled).toContain('视角人物（本章以此人物的视角叙述）：林岚')

  bridge({ ...reads, 'db:blueprint-get': () => ({ ...blueprint, mustAvoid: '周砚不出场' }) })
  const one = (await prepare('continue')).blocks.find(block => block.kind === 'blueprint')?.text
  expect(one).toContain('本章不要写（正文不得出现）：周砚不出场')
  expect(one).not.toContain('本章起点')

  bridge(reads)
  const empty = (await prepare('continue')).blocks.find(block => block.kind === 'blueprint')?.text
  expect(empty).toBe('标题：北塔\n本章目的：找钥匙\n关键事件：林岚在北塔找到钥匙\n出场人物：林岚\n作者微操：别让周砚出场')
})

it('线索意图带导演暗线隔离包裹，故事秘密独立成块按视角拆分已知事实与视角禁区', async () => {
  const invoke = bridge({
    ...reads,
    'db:blueprint-get': () => ({ ...blueprint, chapterNumber: 4, povCharacter: '林岚' }),
    'db:narrative-thread-list-relevant': () => [{ ...thread, targetStartChapter: 2, targetEndChapter: 10 }],
    'db:character-roster-read': () => ({ status: 'ready', entries: [{ ...card, characterId: 'c-lin' }, { name: '沈舟', characterId: 'c-shen', role: 'antagonist', currentState: {} }], aliases: [] }),
    'db:story-secrets-get': () => [
      { id: 's-forbid', title: '沈舟是内鬼', truth: '沈舟暗中勾结黑潮会。', visibility: 'selected', knownByCharacterIds: ['c-shen'], revealChapter: 12, revealedInFinalizedChapter: null },
      { id: 's-known', title: '林岚藏有印章', truth: '林岚暗袋藏着旧印章。', visibility: 'selected', knownByCharacterIds: ['c-lin'], revealChapter: 12, revealedInFinalizedChapter: null },
    ],
  })
  const context = (await prepareEditorChapterContext({
    session,
    novelConfig: { narrativePOV: 'third_limited' },
    language: 'zh-CN',
    chapterNumber: 4,
    action: 'continue',
    precedingChars: 0,
  })).context
  const threadsText = context.blocks.find(block => block.kind === 'threads')?.text ?? ''
  const secretsBlock = context.blocks.find(block => block.kind === 'secrets')
  expect(threadsText).toContain('<director_foreshadowing_only>')
  expect(threadsText).toContain('钥匙要有交代')
  expect(secretsBlock?.required).toBe(true)
  expect(secretsBlock?.text).toContain('【当前视角已知真相】')
  expect(secretsBlock?.text).toContain('林岚藏有印章')
  expect(secretsBlock?.text).toContain('<epistemic_forbidden_knowledge>')
  expect(secretsBlock?.text).toContain('沈舟是内鬼')
  expect(invoke.mock.calls.filter(([channel]) => channel === 'db:character-roster-read')).toHaveLength(1)
})

it('故事秘密读取失败或格式损坏时直接阻断生成，蓝图读取失败仍保留故事秘密约束且无 POV 时仍解析角色名', async () => {
  bridge({ ...reads, 'db:story-secrets-get': () => { throw new Error('SQLITE_BUSY') } })
  await expect(prepare('continue')).rejects.toThrow('无法读取故事秘密，本次没有生成。')

  bridge({ ...reads, 'db:story-secrets-get': () => 'bad' })
  await expect(prepare('continue')).rejects.toThrow('无法读取故事秘密，本次没有生成。')

  const invoke = bridge({
    ...reads,
    'db:blueprint-get': () => { throw new Error('SQLITE_BUSY') },
    'db:character-roster-read': () => ({
      status: 'ready',
      entries: [{ ...card, characterId: 'c-lin' }, { name: '沈舟', characterId: 'c-shen', role: 'antagonist', currentState: {} }],
      aliases: [],
    }),
    'db:story-secrets-get': () => [
      { id: 's-forbid', title: '沈舟是内鬼', truth: '沈舟暗中勾结黑潮会。', visibility: 'selected', knownByCharacterIds: ['c-shen'], revealChapter: 40, revealedInFinalizedChapter: null },
    ],
  })
  const failedBlueprint = await prepare('continue')
  expect(failedBlueprint.unreadable).toContain('blueprint')
  const secretsText = failedBlueprint.blocks.find(block => block.kind === 'secrets')?.text ?? ''
  expect(secretsText).toContain('<epistemic_forbidden_knowledge>')
  expect(secretsText).toContain('知情范围：沈舟')
  expect(secretsText).not.toContain('c-shen')
  expect(invoke.mock.calls.filter(([channel]) => channel === 'db:character-roster-read')).toHaveLength(1)
})

it('角色更名与同名冲突时，行内上下文将碰撞角色秘密保留在视角禁区内', async () => {
  bridge({
    ...reads,
    'db:blueprint-get': () => ({ ...blueprint, chapterNumber: 4, povCharacter: '林岚' }),
    'db:character-roster-read': () => ({
      status: 'ready',
      entries: [
        { ...card, characterId: 'char-a', name: '林青' },
        { ...card, characterId: 'char-b', name: '林岚' },
      ],
      aliases: [
        { characterId: 'char-a', name: '林岚', sourceKey: 'op-1', validFrom: 0, validThrough: 1 },
      ],
    }),
    'db:story-secrets-get': () => [
      {
        id: 'sec-b-only',
        title: '林岚密室钥匙',
        truth: '新角色林岚藏着北塔密室钥匙。',
        visibility: 'selected',
        knownByCharacterIds: ['char-b'],
        revealChapter: 15,
        revealedInFinalizedChapter: null,
      },
    ],
  })
  const context = (await prepareEditorChapterContext({
    session,
    novelConfig: { narrativePOV: 'third_limited' },
    language: 'zh-CN',
    chapterNumber: 4,
    action: 'continue',
    precedingChars: 0,
  })).context
  const secretsText = context.blocks.find(block => block.kind === 'secrets')?.text ?? ''
  expect(secretsText).toContain('<epistemic_forbidden_knowledge>')
  expect(secretsText).toContain('林岚密室钥匙')
  expect(secretsText).not.toContain('【当前视角已知真相】')
})

it('存在未揭晓指定角色秘密且角色名册不可用时阻断行内生成，仅有无人知晓或已揭晓秘密时仍放行', async () => {
  const activeSelected = {
    id: 'sec-selected-active',
    title: '林岚暗格密钥',
    truth: '林岚手里藏着北塔暗格密钥。',
    visibility: 'selected' as const,
    knownByCharacterIds: ['c-lin'],
    revealChapter: 40,
    revealedInFinalizedChapter: null,
  }
  bridge({
    ...reads,
    'db:character-roster-read': () => { throw new Error('SQLITE_BUSY') },
    'db:story-secrets-get': () => [activeSelected],
  })
  await expect(prepare('continue')).rejects.toThrow('角色名册读取失败，无法核对秘密归属。')

  bridge({
    ...reads,
    'db:character-roster-read': () => ({ status: 'legacy_repair_required', entries: [], aliases: [] }),
    'db:story-secrets-get': () => [activeSelected],
  })
  await expect(prepare('continue')).rejects.toThrow('角色名册读取失败，无法核对秘密归属。')

  bridge({
    ...reads,
    'db:character-roster-read': () => { throw new Error('SQLITE_BUSY') },
    'db:story-secrets-get': () => [
      { id: 'sec-nobody', title: '幕后黑手', truth: '灯塔底藏着黑潮会电台。', visibility: 'nobody', knownByCharacterIds: [], revealChapter: 40, revealedInFinalizedChapter: null },
      { id: 'sec-revealed', title: '已揭晓秘密', truth: '旧船票已在第10章公开。', visibility: 'selected', knownByCharacterIds: ['c-lin'], revealChapter: 10, publiclyKnownFromChapter: 10, revealedInFinalizedChapter: null },
    ],
  })
  const allowed = await prepare('continue')
  expect(allowed.blocks.find(block => block.kind === 'secrets')?.text).toContain('幕后黑手')
})

it('行内续写第 30 章最终发往模型的消息：远期 later 线索剥离剧透标题与状态只留第 5 章表面事实，未揭晓秘密进入视角禁区并在第 80 章转入已知真相', async () => {
  const laterThread: NarrativeThreadView = {
    id: 9,
    title: '师父正是灭门真凶',
    type: '暗线',
    targetStartChapter: 80,
    targetEndChapter: 80,
    authorIntent: '第80章揭晓师父是灭门真凶。',
    status: 'planted',
    dormantChapters: 25,
    overdue: false,
    createdAt: '',
    updatedAt: '',
    events: [{
      id: 1,
      planId: 9,
      draftId: 5,
      type: 'planted',
      evidence: '师父挽袖露出手腕剑痕。',
      reason: '真凶伏笔',
      chapterNumber: 5,
      chapterTitle: '',
      createdAt: '',
    }],
  }
  const secret = {
    id: 'sec-mentor',
    title: '灭门血书真相',
    truth: '师父当年亲手烧毁了血书原件。',
    visibility: 'selected' as const,
    knownByCharacterIds: ['c-villain', 'c-lin'],
    knownByFromChapter: { 'c-lin': 80 },
    revealChapter: 20,
    readerRevealedChapter: 20,
    revealedInFinalizedChapter: null,
  }
  const roster = {
    status: 'ready',
    entries: [
      { ...card, characterId: 'c-lin', name: '林岚' },
      { name: '反派', characterId: 'c-villain', role: 'antagonist', currentState: {} },
    ],
    aliases: [],
  }
  const documentText = '山门风紧，林岚接过热茶，目光掠过师父垂在案边的手腕。'
  const template = getBuiltinPromptTemplate('edit_selected_text', 'zh-CN')!

  const buildSentMessagesAt = async (chapterNumber: number) => {
    bridge({
      ...reads,
      'db:blueprint-get': () => ({ ...blueprint, chapterNumber, povCharacter: '林岚', characters: ['林岚', '反派'] }),
      'db:character-roster-read': () => roster,
      'db:story-secrets-get': () => [secret],
      'db:narrative-thread-list-relevant': () => [laterThread],
    })
    const { context: chapterContext } = await prepareEditorChapterContext({
      session,
      novelConfig: { narrativePOV: 'third_limited', writingStyle: '冷峻' },
      language: 'zh-CN',
      chapterNumber,
      action: 'continue',
      precedingChars: 0,
    })
    const inlineContext = buildEditorInlineContext(
      {
        action: 'continue',
        documentText,
        from: 0,
        to: documentText.length,
        selectedText: documentText,
        chapterContext,
      },
      'zh-CN',
      template,
    )
    return editorInlineTask(inlineContext).messages
  }

  const messagesCh30 = await buildSentMessagesAt(30)
  const sentCh30 = messagesCh30.map(message => message.content).join('\n')
  expect(sentCh30).toContain('师父挽袖露出手腕剑痕。')
  expect(sentCh30).toContain('来源第5章')
  expect(sentCh30).not.toContain('灭门真凶')
  expect(sentCh30).not.toContain('[planted]')
  expect(sentCh30).not.toContain('真凶伏笔')
  expect(sentCh30).not.toContain('<director_foreshadowing_only>')
  expect(sentCh30).toContain('<epistemic_forbidden_knowledge>')
  expect(sentCh30).toContain('灭门血书真相')
  expect(sentCh30).not.toContain('【当前视角已知真相】')

  const messagesCh80 = await buildSentMessagesAt(80)
  const sentCh80 = messagesCh80.map(message => message.content).join('\n')
  expect(sentCh80).toContain('【当前视角已知真相】')
  expect(sentCh80).toContain('灭门血书真相')
  expect(sentCh80).not.toContain('<epistemic_forbidden_knowledge>')
})
