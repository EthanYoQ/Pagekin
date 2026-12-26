import { describe, expect, it } from 'vitest'

import { buildUnsavedEdits, LEDGER_KEYS, ledgerEntries, planRestore, type ChapterAnnotationsSource, type EditorTabSource, type SavedWork, type UnsavedChapterAnnotations, type UnsavedEdits, type UnsavedLedger, type UnsavedTab } from '../unsaved-edits'

const BOOK = 'C:\\novels\\灯塔'
const prose: EditorTabSource = {
  name: '第 3 章', type: 'chapter', projectKey: BOOK, filePath: 'ai-novel://draft/3', content: '改过的正文', savedContent: '原文', dirty: true,
}
const ledger = (...projects: object[]) => JSON.stringify({ version: 1, projects })

function build({ tabs = [], draftLedgers = {}, keys = [BOOK], rosterRevisions = new Map(), chapterAnnotations = [] }: {
  tabs?: EditorTabSource[]
  draftLedgers?: Record<string, string>
  keys?: string[]
  rosterRevisions?: Parameters<typeof buildUnsavedEdits>[0]['rosterRevisions']
  chapterAnnotations?: ChapterAnnotationsSource[]
}) {
  const ledgers = Object.fromEntries(LEDGER_KEYS.map(key => [key, draftLedgers[key] ? ledgerEntries(key, draftLedgers[key]) : []]))
  return buildUnsavedEdits({ projectKeys: new Set(keys), tabs, ledgers, rosterRevisions, chapterAnnotations })
}

describe('未保存内容的留存范围', () => {
  it('正文和架构文件的修改连同已保存的原文一起留', () => {
    const architecture = { ...prose, name: '核心设定', type: 'arch-file', filePath: 'ai-novel://core/premise' }
    expect(build({ tabs: [prose, architecture] })?.tabs).toEqual([
      { kind: 'resource', uri: 'ai-novel://draft/3', name: '第 3 章', content: '改过的正文', savedContent: '原文' },
      { kind: 'resource', uri: 'ai-novel://core/premise', name: '核心设定', content: '改过的正文', savedContent: '原文' },
    ])
  })

  it('知识库副本和恢复候选的修改只留内容', () => {
    expect(build({ tabs: [
      { name: '知识库', type: 'knowledge', projectKey: BOOK, dirty: true, knowledgeDraft: { content: '改过的资料' } },
      { ...prose, name: '恢复候选', filePath: 'ai-novel://recovery/abc' },
    ] })?.tabs).toEqual([
      { kind: 'copy', name: '知识库', content: '改过的资料' },
      { kind: 'copy', name: '恢复候选', content: '改过的正文' },
    ])
  })

  it.each([
    ['没有改过的标签', { ...prose, dirty: false }],
    ['别的作品的标签', { ...prose, projectKey: 'C:\\novels\\别的书' }],
    ['规划恢复稿', { ...prose, type: 'arch-file', planningRecovery: {} }],
    ['内容记在账本里的角色页', { name: '角色', type: 'character', projectKey: BOOK, dirty: true, content: '' }],
  ] satisfies Array<[string, EditorTabSource]>)('%s不留', (_name, tab) => {
    expect(build({ tabs: [tab] })).toBeNull()
  })

  it('三种账本只留这本作品的那一项，不带作品路径', () => {
    const edits = build({
      draftLedgers: {
        'character-editor-drafts': ledger({ projectKey: BOOK, baseValue: [{ name: '林岚' }], draftValue: [{ name: '林岚', age: '29' }] }),
        config: ledger({ projectKey: 'C:\\novels\\别的书', baseValue: { genre: '悬疑' }, draftValue: { genre: '科幻' } }, { projectKey: BOOK, baseValue: { genre: '悬疑' }, draftValue: { genre: '奇幻' } }),
        'chapter-card-editor': ledger({ projectKey: BOOK, blueprints: [{ chapterNumber: 5 }], dirtyChapterNumbers: [5] }),
      },
      rosterRevisions: new Map([[BOOK, { rosterRevision: 7, identityRevision: 2 }]]),
    })
    expect(edits?.ledgers).toEqual([
      { key: 'character-editor-drafts', entry: { baseValue: [{ name: '林岚' }], draftValue: [{ name: '林岚', age: '29' }] }, revisions: { rosterRevision: 7, identityRevision: 2 } },
      { key: 'config', entry: { baseValue: { genre: '悬疑' }, draftValue: { genre: '奇幻' } } },
      { key: 'chapter-card-editor', entry: { blueprints: [{ chapterNumber: 5 }], dirtyChapterNumbers: [5] } },
    ])
    expect(JSON.stringify(edits)).not.toContain('novels')
  })

  it('只换了头像时角色账本里的占位项不留', () => {
    const cards = [{ name: '林岚' }]
    expect(build({ draftLedgers: { 'character-editor-drafts': ledger({ projectKey: BOOK, baseValue: cards, draftValue: cards }) } })).toBeNull()
  })

  it('同一部作品的两份目录都有未保存内容时两边都留', () => {
    const copy = 'D:\\备份\\灯塔'
    const edits = build({
      keys: [BOOK, copy],
      tabs: [prose, { ...prose, projectKey: copy, content: '副本里改的正文' }],
      draftLedgers: { config: ledger({ projectKey: BOOK, baseValue: 1, draftValue: 2 }, { projectKey: copy, baseValue: 1, draftValue: 3 }) },
    })
    expect(edits?.tabs.map(tab => tab.content)).toEqual(['改过的正文', '副本里改的正文'])
    expect(edits?.ledgers.map(({ entry }) => entry.draftValue)).toEqual([2, 3])
  })

  it('干净草稿仅有未执行批注时也写入 chapterAnnotations，并剔除作品路径；无批注时省略该字段', () => {
    const withoutAnnotations = build({ tabs: [prose] })
    expect(withoutAnnotations).not.toBeNull()
    expect('chapterAnnotations' in withoutAnnotations!).toBe(false)

    const edits = build({
      chapterAnnotations: [
        {
          projectKey: BOOK,
          draftId: 3,
          chapterNumber: 3,
          docText: '雨从傍晚开始没停过。\n\n他第三次展开信纸。',
          savedContent: '雨从傍晚开始没停过。\n\n他第三次展开信纸。',
          annotations: [{ id: 'a1', from: 0, to: 10, selectedText: '雨从傍晚开始没停过。', instruction: '放慢节奏' }],
        },
        {
          projectKey: 'C:\\novels\\别的书',
          draftId: 4,
          chapterNumber: 4,
          docText: '别的书正文',
          savedContent: '别的书正文',
          annotations: [{ id: 'a2', from: 0, to: 5, selectedText: '别的书正文', instruction: '不该进入当前书' }],
        },
      ],
    })
    expect(edits).toEqual({
      version: 1,
      tabs: [],
      ledgers: [],
      chapterAnnotations: [{
        draftId: 3,
        chapterNumber: 3,
        docText: '雨从傍晚开始没停过。\n\n他第三次展开信纸。',
        savedContent: '雨从傍晚开始没停过。\n\n他第三次展开信纸。',
        annotations: [{ id: 'a1', from: 0, to: 10, selectedText: '雨从傍晚开始没停过。', instruction: '放慢节奏' }],
      }],
    })
    expect(JSON.stringify(edits)).not.toContain('novels')
  })
})

describe('重新打开时怎么处理留存', () => {
  const uri = 'ai-novel://draft/3'
  const tab: UnsavedTab = { kind: 'resource', uri, name: '第 3 章', content: '新', savedContent: '旧' }
  const copy: UnsavedTab = { kind: 'copy', name: '第 3 章', content: '新' }
  const saved = (changes: Partial<SavedWork> = {}): SavedWork => ({ resources: new Map(), openLedgers: new Set(), ...changes })
  const resource = (content: string, editable = true) => saved({ resources: new Map([[uri, { content, editable }]]) })
  const edits = (changes: Partial<UnsavedEdits>): UnsavedEdits => ({ version: 1, tabs: [], ledgers: [], ...changes })

  it.each([
    ['原文没变就接回', resource('旧'), [tab]],
    ['已经存进去了就丢掉', resource('新'), []],
    ['已经存进去又变成只读也丢掉', resource('新', false), []],
    ['原文变了给副本', resource('别的'), [copy]],
    ['稿子变成只读给副本', resource('旧', false), [copy]],
    ['稿子被删了给副本', saved(), [copy]],
  ])('%s', (_name, work, tabs) => {
    expect(planRestore(edits({ tabs: [tab] }), work).tabs).toEqual(tabs)
  })

  it('同一篇有两份未保存内容时，第二份给副本，顺序不变', () => {
    const second: UnsavedTab = { ...tab, content: '另一份' }
    const old: UnsavedTab = { kind: 'copy', name: '旧副本', content: '留着' }
    expect(planRestore(edits({ tabs: [old, tab, second] }), resource('旧')).tabs)
      .toEqual([old, tab, { kind: 'copy', name: '第 3 章', content: '另一份' }])
  })

  const config: UnsavedLedger = { key: 'config', entry: { baseValue: { genre: '悬疑', subGenre: '' }, draftValue: { genre: '奇幻', subGenre: '' } } }
  const roster: UnsavedLedger = { key: 'character-editor-drafts', entry: { baseValue: [], draftValue: [{ name: '林岚' }] }, revisions: { rosterRevision: 7, identityRevision: 2 } }
  const cards = (title: string, withSaved = true): UnsavedLedger => ({ key: 'chapter-card-editor', entry: {
    blueprints: [{ chapterNumber: 1, title: '没动' }, { chapterNumber: 2, title }], dirtyChapterNumbers: [2],
    ...(withSaved ? { savedBlueprints: [{ title: '旧题', chapterNumber: 2, startState: '' }] } : {}),
  } })
  const rosterAt = (rosterRevision: number, list: unknown = []) => saved({ roster: { cards: list, revisions: { rosterRevision, identityRevision: 2 } } })

  it.each([
    ['设定：基线没变，字段顺序和空字段不算变', config, saved({ config: { genre: '悬疑' } }), 'reconnect'],
    ['设定：已经存进去了', config, saved({ config: { genre: '奇幻' } }), 'drop'],
    ['设定：别处改过', config, saved({ config: { genre: '武侠' } }), 'copy'],
    ['设定：本次已有未保存的设定', config, saved({ config: { genre: '悬疑' }, openLedgers: new Set(['config']) }), 'copy'],
    ['角色：修订号没变', roster, rosterAt(7), 'reconnect'],
    ['角色：修订号变了', roster, rosterAt(8), 'copy'],
    ['角色：修订号相同但名单不是原来那份', roster, rosterAt(7, [{ name: '沈砺' }]), 'copy'],
    ['角色：名单读不出来', roster, saved(), 'copy'],
    ['角色：留存里没有修订号', { ...roster, revisions: { rosterRevision: null, identityRevision: null } }, rosterAt(7), 'copy'],
    ['角色：已经存进去了', roster, rosterAt(8, [{ name: '林岚' }]), 'drop'],
    ['蓝图：只看改过的章，别的章变了不影响', cards('新题'), saved({ blueprints: [{ chapterNumber: 1, title: '后台改过' }, { chapterNumber: 2, title: '旧题' }] as never }), 'reconnect'],
    ['蓝图：改过的章在别处变了', cards('新题'), saved({ blueprints: [{ chapterNumber: 2, title: '又一题' }] as never }), 'copy'],
    ['蓝图：已经存进去了', cards('新题'), saved({ blueprints: [{ chapterNumber: 2, title: '新题' }] as never }), 'drop'],
    ['蓝图：新增的章现在仍没有', cards('新题', false), saved({ blueprints: [] }), 'reconnect'],
    ['蓝图：读不出来', cards('新题', false), saved(), 'copy'],
    ['蓝图：新增的章后来有了', cards('新题', false), saved({ blueprints: [{ chapterNumber: 2, title: '别处写的' }] as never }), 'copy'],
  ] as [string, UnsavedLedger, SavedWork, string][])('%s', (_name, ledger, work, outcome) => {
    const plan = planRestore(edits({ ledgers: [ledger] }), work)
    expect(plan.ledgers).toEqual(outcome === 'reconnect' ? [ledger] : [])
    expect(plan.changedLedgers).toEqual(outcome === 'copy' ? [ledger] : [])
  })

  const doc = '雨从傍晚开始没停过。\n\n灯火晃了一下。\n\n他第三次展开信纸。\n\n灯火晃了一下。'
  const ann1 = { id: 'a1', from: 0, to: 10, selectedText: '雨从傍晚开始没停过。', instruction: '放慢节奏' }
  const ann2 = { id: 'a2', from: doc.indexOf('他第三次展开信纸。'), to: doc.indexOf('他第三次展开信纸。') + 9, selectedText: '他第三次展开信纸。', instruction: '补出字迹' }
  const annAmbiguous = { id: 'a3', from: doc.indexOf('灯火晃了一下。'), to: doc.indexOf('灯火晃了一下。') + 7, selectedText: '灯火晃了一下。', instruction: '改写第一处灯光' }
  const chapterAnno = (overrides: Partial<UnsavedChapterAnnotations> = {}): UnsavedChapterAnnotations => ({
    draftId: 3,
    chapterNumber: 3,
    docText: doc,
    savedContent: doc,
    annotations: [ann1, ann2],
    ...overrides,
  })

  it('正文未变且可编辑时直接还原批注，无失效警告也无副本', () => {
    const plan = planRestore(edits({ chapterAnnotations: [chapterAnno()] }), resource(doc))
    expect(plan.chapterAnnotations).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: doc,
      savedContent: doc,
      annotations: [ann1, ann2],
    }])
    expect(plan.annotationCopies).toEqual([])
  })

  it('脏草稿与批注并存且原稿未变时，按接回后的脏正文还原批注', () => {
    const dirtyDoc = `${doc}\n\n新加的一句。`
    const annDirty = { id: 'a-dirty', from: dirtyDoc.indexOf('新加的一句。'), to: dirtyDoc.length, selectedText: '新加的一句。', instruction: '润色收尾' }
    const plan = planRestore(
      edits({
        tabs: [{ kind: 'resource', uri, name: '第 3 章', content: dirtyDoc, savedContent: doc }],
        chapterAnnotations: [chapterAnno({ docText: dirtyDoc, savedContent: doc, annotations: [ann1, annDirty] })],
      }),
      resource(doc),
    )
    expect(plan.tabs).toHaveLength(1)
    expect(plan.tabs[0]?.kind).toBe('resource')
    expect(plan.chapterAnnotations).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: dirtyDoc,
      savedContent: doc,
      annotations: [ann1, annDirty],
    }])
    expect(plan.annotationCopies).toEqual([])
  })

  it('外部改动正文时：唯一匹配的批注重锚保留，原文已改或重复歧义的批注记录失效警告并生成只读副本', () => {
    const externallyEdited = '新增前奏段落。\n\n雨从傍晚开始没停过。\n\n灯火晃了一下。\n\n信纸已被雨淋透。\n\n灯火晃了一下。'
    const plan = planRestore(
      edits({ chapterAnnotations: [chapterAnno({ annotations: [ann1, annAmbiguous, ann2] })] }),
      resource(externallyEdited),
    )
    expect(plan.chapterAnnotations).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: externallyEdited,
      savedContent: externallyEdited,
      annotations: [{
        ...ann1,
        from: externallyEdited.indexOf('雨从傍晚开始没停过。'),
        to: externallyEdited.indexOf('雨从傍晚开始没停过。') + 10,
      }],
      staleWarning: {
        invalidatedCount: 2,
        snippets: ['灯火晃了一下。', '他第三次展开信纸。'],
      },
    }])
    expect(plan.annotationCopies).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      reason: 'drifted',
      annotations: [annAmbiguous, ann2],
    }])
  })

  it('原稿已定稿或已删除时，全部未执行批注转为只读未保存副本，不回填到编辑器', () => {
    for (const work of [resource(doc, false), saved()]) {
      const plan = planRestore(edits({ chapterAnnotations: [chapterAnno()] }), work)
      expect(plan.chapterAnnotations).toEqual([])
      expect(plan.annotationCopies).toEqual([{
        draftId: 3,
        chapterNumber: 3,
        reason: 'unavailable',
        annotations: [ann1, ann2],
      }])
    }
  })

  it.each([
    ['不是数组', 'bad'],
    ['草稿编号非法', [{ draftId: 0, chapterNumber: 3, docText: doc, savedContent: doc, annotations: [ann1] }]],
    ['章号非法', [{ draftId: 3, chapterNumber: -1, docText: doc, savedContent: doc, annotations: [ann1] }]],
    ['docText 非字符串', [{ draftId: 3, chapterNumber: 3, docText: 123, savedContent: doc, annotations: [ann1] }]],
    ['savedContent 非字符串', [{ draftId: 3, chapterNumber: 3, docText: doc, savedContent: null, annotations: [ann1] }]],
    ['annotations 非数组', [{ draftId: 3, chapterNumber: 3, docText: doc, savedContent: doc, annotations: {} }]],
    ['批注区间倒置', [{ draftId: 3, chapterNumber: 3, docText: doc, savedContent: doc, annotations: [{ ...ann1, from: 5, to: 5 }] }]],
    ['批注区间越界', [{ draftId: 3, chapterNumber: 3, docText: 'cat', savedContent: 'cat', annotations: [{ id: 'a-oob', from: 44, to: 47, selectedText: 'cat', instruction: '修辞' }] }]],
    ['批注选段与区间正文不符', [{ draftId: 3, chapterNumber: 3, docText: 'cat Alice', savedContent: 'cat Alice', annotations: [{ id: 'a-mismatch', from: 0, to: 3, selectedText: 'dog', instruction: '修辞' }] }]],
    ['同稿批注编号重复', [{ draftId: 3, chapterNumber: 3, docText: doc, savedContent: doc, annotations: [ann1, { ...ann2, id: ann1.id }] }]],
    ['跨条目同稿批注编号重复', [
      { draftId: 3, chapterNumber: 3, docText: doc, savedContent: doc, annotations: [ann1] },
      { draftId: 3, chapterNumber: 3, docText: doc, savedContent: doc, annotations: [{ ...ann2, id: ann1.id }] },
    ]],
    ['批注指令为空', [{ draftId: 3, chapterNumber: 3, docText: doc, savedContent: doc, annotations: [{ ...ann1, instruction: '   ' }] }]],
    ['批注选段为空', [{ draftId: 3, chapterNumber: 3, docText: doc, savedContent: doc, annotations: [{ ...ann1, selectedText: '' }] }]],
  ] as const)('损坏的 chapterAnnotations（%s）抛错以便归类 damaged', (_name, bad) => {
    expect(() => planRestore(edits({ chapterAnnotations: bad as never }), resource(doc))).toThrow()
  })

  it('外部改动引入重复选段时不使用原偏移捷径，防止错位挂到另一处', () => {
    const sourceDoc = 'cat Alice'
    const driftedDoc = 'cat Bob cat Alice'
    const noteOnCat = { id: 'a-cat', from: 0, to: 3, selectedText: 'cat', instruction: '把 Alice 的猫改成黑猫' }
    const plan = planRestore(
      edits({ chapterAnnotations: [chapterAnno({ docText: sourceDoc, savedContent: sourceDoc, annotations: [noteOnCat] })] }),
      resource(driftedDoc),
    )
    expect(plan.chapterAnnotations).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: driftedDoc,
      savedContent: driftedDoc,
      annotations: [],
      staleWarning: { invalidatedCount: 1, snippets: ['cat'] },
    }])
    expect(plan.annotationCopies).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      reason: 'drifted',
      annotations: [noteOnCat],
    }])
  })

  it('外部删除重复选段的第一处时，原第一处批注绝不跳挂到第二处，双条同选段也不张冠李戴', () => {
    const sourceDoc = '灯火晃了一下。\n\n他走进屋子。\n\n灯火晃了一下。'
    const deletedFirst = '他走进屋子。\n\n灯火晃了一下。'
    const secondStart = sourceDoc.lastIndexOf('灯火晃了一下。')
    const firstNote = { id: 'a-first', from: 0, to: 7, selectedText: '灯火晃了一下。', instruction: '改开头灯光' }
    const secondNote = { id: 'a-second', from: secondStart, to: secondStart + 7, selectedText: '灯火晃了一下。', instruction: '改结尾灯光' }

    const singlePlan = planRestore(
      edits({ chapterAnnotations: [chapterAnno({ docText: sourceDoc, savedContent: sourceDoc, annotations: [firstNote] })] }),
      resource(deletedFirst),
    )
    expect(singlePlan.chapterAnnotations[0]?.annotations).toEqual([])
    expect(singlePlan.annotationCopies).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      reason: 'drifted',
      annotations: [firstNote],
    }])

    const dualPlan = planRestore(
      edits({ chapterAnnotations: [chapterAnno({ docText: sourceDoc, savedContent: sourceDoc, annotations: [firstNote, secondNote] })] }),
      resource(deletedFirst),
    )
    expect(dualPlan.chapterAnnotations[0]?.annotations).toEqual([])
    expect(dualPlan.chapterAnnotations[0]?.staleWarning).toEqual({
      invalidatedCount: 2,
      snippets: ['灯火晃了一下。', '灯火晃了一下。'],
    })
    expect(dualPlan.annotationCopies).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      reason: 'drifted',
      annotations: [firstNote, secondNote],
    }])
  })

  it('脏草稿因外部改稿无法接回而转为只读副本时，其批注不挂到外部新版本上，改为失效提示与只读副本', () => {
    const baseDoc = '雨从傍晚开始没停过。\n\n旧第二段。'
    const dirtyDoc = '雨从傍晚开始没停过。\n\n作者未保存的第二段。'
    const externalDoc = '雨从傍晚开始没停过。\n\n别处改写的第二段。'
    const note = { id: 'a-keep', from: 0, to: 10, selectedText: '雨从傍晚开始没停过。', instruction: '配合我未保存的第二段调整节奏' }
    const plan = planRestore(
      edits({
        tabs: [{ kind: 'resource', uri, name: '第 3 章', content: dirtyDoc, savedContent: baseDoc }],
        chapterAnnotations: [chapterAnno({ docText: dirtyDoc, savedContent: baseDoc, annotations: [note] })],
      }),
      resource(externalDoc),
    )
    expect(plan.tabs).toEqual([{ kind: 'copy', name: '第 3 章', content: dirtyDoc }])
    expect(plan.chapterAnnotations).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      docText: externalDoc,
      savedContent: externalDoc,
      annotations: [],
      staleWarning: { invalidatedCount: 1, snippets: ['雨从傍晚开始没停过。'] },
    }])
    expect(plan.annotationCopies).toEqual([{
      draftId: 3,
      chapterNumber: 3,
      reason: 'drifted',
      annotations: [note],
    }])
  })
})
