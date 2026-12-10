import assert from 'node:assert/strict'

import * as chapterView from './pages/chapter-view.mjs'
import * as stage from './pages/stage.mjs'
import { seedBook, uiSession, writeChapter } from './real-scenarios.mjs'
import { STAGE_SAMPLE } from './stage-sample.mjs'

const LIGHTHOUSE = {
  chapterNumber: 3,
  bridge: {
    startState: '林岚刚从北堤回来，站在灯塔底层，手里攥着刻有潮位年份的拓片',
    endState: '林岚把纸条夹进父亲的地图，下楼时听见守塔人在楼下咳嗽，章节到此为止',
    mustAvoid: '守塔人本章不开口说话；不要写出沉船的船名',
    povCharacter: '林岚',
  },
  forbidden: ['船名'],
}

const WUXIA = {
  chapterNumber: 1,
  core: {
    coreOutline: '江南剑客林岚为查师父遇害真相，孤身北上，途中卷入漕帮与朝廷暗探的争斗。',
    premise: '师父死于一柄失传的短剑之下，林岚带着半块剑谱离开江南，沿运河北上寻找铸剑人。',
    worldbuilding: '运河两岸由漕帮把持，朝廷暗探混迹于各个渡口；江湖规矩是夜里不在水上动刀。',
    synopsis: '第一卷林岚北上，在渡口结识漕帮少主沈既白；第二卷两人追查短剑来历；第三卷真相指向朝廷。',
  },
  genre: '武侠',
  protagonist: { personality: '冷静、执拗', background: '江南剑客，师父死于一柄失传的短剑。', abilities: '快剑', motivation: '查明师父遇害的真相。' },
  characters: [{ name: '沈既白', role: 'supporting', personality: '圆滑、重义', background: '漕帮少主。', motivation: '守住漕帮的码头。' }],
  blueprints: [
    { chapterNumber: 1, title: '夜渡', role: '开篇', purpose: '林岚渡过运河，找到铸剑人的线索',
      keyEvents: '林岚在清江浦渡口拦下一条夜船，与船上的沈既白交手后得知铸剑人住在淮安城北。', characters: ['林岚', '沈既白'],
      suspenseHook: '沈既白收剑时，袖口露出与师父伤口相同形状的剑痕。' },
    { chapterNumber: 2, title: '淮安', role: '发展', purpose: '林岚进淮安城寻铸剑人', keyEvents: '林岚在淮安城北找到铸剑铺，铺子已人去楼空。',
      characters: ['林岚'], suspenseHook: '铺子炉灰尚温。' },
  ],
  bridge: {
    startState: '林岚背着半块剑谱，冒雨站在清江浦渡口的石阶上，身上只剩三枚铜钱',
    endState: '沈既白答应天亮后带她进淮安城，两人在船舱里各自守着一盏灯，章节到此为止',
    mustAvoid: '不要写林岚进入淮安城；不要揭示谁杀了师父',
    povCharacter: '林岚',
  },
  forbidden: ['淮安城门', '凶手是'],
}

async function upsertAll(context, items) {
  const session = await uiSession(context.app)
  for (const item of items) {
    const current = await context.invoke(context.page, 'db:blueprint-get', item.chapterNumber, session.projectPath, session)
    assert.equal((await context.invoke(context.page, 'db:blueprint-upsert', { ...current, ...item }, session.projectPath, session)).success, true)
  }
  return session
}

async function reopen(context) {
  await context.reload()
  await stage.openFromLibrary(context.page, STAGE_SAMPLE.name)
}

async function writeAndRecord(context, fixture) {
  const confirmations = []
  const written = await writeChapter(context, fixture.chapterNumber, confirmations)
  const { content: prose } = await chapterView.savedDraft(context, await uiSession(context.app), fixture.chapterNumber)
  return { ...written, confirmations, bridge: fixture.bridge, forbiddenHits: fixture.forbidden.filter(word => prose.includes(word)), prose }
}

export const E05REAL_SCENARIOS = {
  'real-e05-lighthouse': { real: true, setup: context => seedBook(context, { finalized: [1, 2] }), run: async context => {
    await upsertAll(context, [{ chapterNumber: LIGHTHOUSE.chapterNumber, characters: ['林岚', '守塔人'], ...LIGHTHOUSE.bridge }])
    await reopen(context)
    return writeAndRecord(context, LIGHTHOUSE)
  } },

  'real-e05-wuxia': { real: true, setup: context => seedBook(context, { core: WUXIA.core, characters: WUXIA.characters, genre: WUXIA.genre, protagonist: WUXIA.protagonist }), run: async context => {
    const session = await upsertAll(context, [{ ...WUXIA.blueprints[0], ...WUXIA.bridge }, WUXIA.blueprints[1]])
    for (let chapterNumber = 3; chapterNumber <= 8; chapterNumber++) {
      assert.equal((await context.invoke(context.page, 'db:blueprint-delete', chapterNumber, session.projectPath, session)).success, true)
    }
    await reopen(context)
    return writeAndRecord(context, WUXIA)
  } },
}
