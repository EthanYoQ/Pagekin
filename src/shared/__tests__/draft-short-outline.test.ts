import { expect, it } from 'vitest'
import { DRAFT_SHORT_OUTLINE_UNITS, draftShortOutlineBlock, isDraftShortOutlinePlan, stripDraftShortOutlineBlock } from '../draft-short-outline'

it.each([
  ['核对“东门”“西门”两处入口。'],
  ['依次把“开门。”贴在入口，把“关门。”贴在出口，把“请等候。”贴在窗口。'],
  ['找到档案“旧港账簿”。', '核对印章“北塔密钥”。'],
  ['他说“走”。', '她说“留”。'],
  ['“走！”', 'Go. Run. Hide.', 'Ask Lt. Rivera. Report to Sgt. Diaz.', 'Wait?!. Then leave.', '…', '6'],
  ...[500, 501, 600, 1200, 1500].map(length => ['𠮷'.repeat(length)]),
  ['灯'.repeat(250), '🌧'.repeat(250)],
].map(items => ({ items })))('结构化短细纲只按清单结构接纳完整要点 %#', ({ items }) => {
  const reply = JSON.stringify({ items })
  expect(isDraftShortOutlinePlan(reply)).toBe(true)
  for (const language of ['zh-CN', 'en-US'] as const) {
    const block = draftShortOutlineBlock(language, reply)
    for (const item of items) expect(block).toContain(item)
    expect(stripDraftShortOutlineBlock('source\n\n' + block, reply)).toBe('source')
  }
})

it('结构化短细纲只计解码后的要点字符，保留引号和反斜线', () => {
  const reply = ' \n {"items":[ "' + '\\u706f'.repeat(1497) + '", "\\"\\\\\\u706f" ]} \n'
  expect(JSON.parse(reply).items).toEqual(['灯'.repeat(1497), '"\\灯'])
  const block = draftShortOutlineBlock('zh-CN', reply)
  expect(block).toContain('灯'.repeat(1497))
  expect(block).toContain('"\\灯')
})

it.each([
  '- 核对“东门”“西门”两处入口。', '本章原目标：进城。', 'Verify the ledger.',
  '说明\n```json\n{"items":["回港"]}\n```', '```json\n{"items":["回港"]}\n```\n正文',
  '```json\n{"items":["回港"]}', '```json\n```json\n{"items":["回港"]}\n```\n```',
  '["回港"]', '{}', '{"items":["回港"],"other":true}', '{"items":["回港",]}', '{"items":["回港"',
  '{"items":["回港"]}\n说明', '{"items":["回港"]} {"items":["离港"]}',
  ...[[], [null], [0], [['回港']], ['回港', ' \n '], ['回港', true], '回港',
    ['回港', '离港', '取信', '回信', '放行', '回家', '锁门'], ['a'.repeat(1501)],
    ['灯'.repeat(250), '🌧'.repeat(1251)], ['灯'.repeat(3107)]].map(items => JSON.stringify({ items })),
])('结构化短细纲不接收普通文本、错误结构或超长清单 %#', reply => {
  expect(isDraftShortOutlinePlan(reply)).toBe(false)
})

it.each([
  '- 对照“离开。”与“留下。”两块牌子和“稍候。”字条。',
  '- 核对“东门”“西门”两处入口。',
  '- 核对“东门”和“西门”两处入口。',
  '- 核对“东门”、“西门”两处入口。',
  '- 找到档案“旧港账簿”。\n- 核对印章“北塔密钥”。',
  '- “旧港”。',
  '- “谁在敲门？”一章保留悬念。',
  '- 行动与结果：在入口贴上“开门。”\n- 结尾状态：在出口贴上“关门。”',
  '- Ask Lt. Rivera. Report to Sgt. Diaz.',
  '- Wait?!. Then leave.',
  '## 短细纲\n- 搜查码头\n- 核对船名',
  '本章原目标：寻人。\n前章已完成的事：进城。\n时点与约束：黎明。\n本章拟安排的行动和结果：找到了线索。\n结尾状态：失踪。',
  'Original goal: Search\nWhat the previous chapter accomplished: Arrival\nTiming and constraints: Dawn\nProposed actions and results: Find the witness\nEnding state: Safe',
  '- 对比“甲”和“乙”。\n- 将“甲”改为“丙”。',
  '- “旧港”',
  '- 行动：“找回账簿。”',
  '- Goal: “Find the key.”',
  '- 比较‘入口。’和‘出口。’再离场。\n- 在门旁写下“请绕行。”',
  '- Compare “A.” vs. “B.”\n- Compare “Closed.” versus “Open.”',
  '- Compare “Closed.” vs “Open.” vs. “Locked.”',
  '- Check “Keep out.” i.e. the warning above.',
  '- Recall “Keep out.” e.g. the door sign.',
  '- Contrast ‘Don’t move.’ vs. ‘Go now.’\n- Keep ‘It’s time.’ on the board.',
  "- Replace 'don’t' with 'do not'\n- Compare 'won't' and 'will not'",
  '- 核实第3.2节的版本1.5.6。\n- Read the U.S. report at 3 p.m.',
  'Verify the U.S. Army ledger.',
  'Read 2 U.S. Army reports.',
  'Meet J. K. Hale at the archive.',
  'Confirm F. Scott arrived on Monday.',
  'Confirm 3 p.m. Monday.',
  'Wait until 3 p.m. Then leave.',
  '- Wait until 3 p.m. Then leave.',
  'Meet Dr. Smith at 6 a.m. in the city.',
  'Meet at Ft. Worth.',
  'Dr. Li leaves.',
  'Inspect Dr. Li and Mr. Smith at dawn.',
  '- 林岚问“什么？！”',
  '- She asked "What?!"',
  '- What? Why?!',
  '- 快走！！然后离开。',
  '- The note reads “Dr. Li left.”',
  'Dr. Li.',
  '- Meet Dr. Smith. Bring the letter.',
  '- Find Mr. Lu. Return to camp.',
  '- Ask Capt. Rivera. Send the answer to Col. Diaz.',
  '- 比较“走。”、“停。”\n- 比较“有。”、“无。”',
  '- 比较“禁止进入！”和“禁止停车！”\n- 把告示从“停！”改成“走！”',
  '- 把“通行。”贴在门上，再把“禁行。”贴在窗前。',
  '- Compare “Keep out.” and “Do not enter.”\n- Replace “Closed.” with “Open.”',
  '- Compare the notices “Keep out.” and “Enter here.” before the meeting.',
  '- 把“请走西门。”的标牌改成“请走南门。”',
  '- 比较“走。”、“停。”、“回。”三张牌子。',
  '- 在告示上写下“门已锁好。”再去见值班员。',
  '•打开盒子\r\n•带走信件',
  '1.取回信封\n2.递给他',
  '* 取回信封\n* 递给他',
  '- Verify the signature on “Capt. Rivera’s report” before noon.\n- Seal the envelope.',
  '- Inspect Dr. Li and Mr. Smith.\n- Seal the envelope.',
  '- 参考“Vol. IV”',
  '- “U.S.” Army report',
  '- 把“门已锁好。”写在告示上。',
  '- Obtain 2 U.S. Army reports.',
  '- In 1969 Mr. Smith landed.',
  '- On page 5 Dr. Li signed.',
  '- Inspect 3.14 kg of ore. Report the finding.',
  '- Read “Vol. IV” and “Capt. Rivera’s report” together.',
  '- 进门\r- 开灯\r- 搜查\r- 取信\r- 熄灯\r- 离开',
  '- Goal: verify the "Gen. Smith" file\n- Keep the witness safe.',
  '- Compare “Capt. Rivera” and “Rev. Gray” in the index.',
  '- Inspect “No. 1” and “Ex. A” first.',
  '- Check "Gen. A. Smith" against the list.',
  '- Meet at Ft. Worth.\n- Keep all the evidence.',
  '- Leave a 10 Ft. marker at the gate.',
  '- Bring the ledger to Ft. Worth before dawn.\n- Deliver the witness statement at noon.',
  '- Bring the ledger to Fort Worth before dawn.\n- Deliver the witness statement at noon.',
  '- 把告示上的“门已锁好。”改成“请走侧门”。\n- Obtain the “U.S.” Army report.',
  '- Replace "Door locked." with "Use side entrance."\n- Collect the key.',
  '- 把告示上的“门已锁好。”改成“请走侧门”。\n- 把钥匙交给值班员。',
  '- 把‘门已锁好。’改成‘开’。',
  '- Obtain the “U.S.” Army report.\n- Return the ledger before dawn.',
  '- Obtain the U.S. Army report.\n- Return the ledger before dawn.',
  '- Compare Plan A vs. Plan B.',
  '- Meet the archivist in St. Paul.\n- Return the ledger before dawn.',
  '- Meet J. K. Hale at the archive.\n- Return the ledger before dawn.',
  '- Visit the U.S. embassy at 3 p.m. sharp.',
  '- Send the file to Col. Alvarez.',
  '- 林岚问：「可以吗？」',
  '- 问清“谁看见了？”并核对口供。',
  '- Ask “Who?” and record the answer.',
  '- She asks, “Who?”',
  '- Dr. Li waits at the gate.\n- 林岚问：「可以吗？」',
  '- Dr. Hale visits Mr. Chen at 3 p.m. sharp.\n- Bring folder No. 3.',
  '- 问清“谁看见了？”并核对口供。\n- 带回档案。',
  '短细纲：\n- 进门。\n- 开灯。\n- 搜查。\n- 取信。\n- 熄灯。\n- 离开。',
  '原目标：寻人。\n前章已完成：进城。\n时点与约束：黎明。\n行动与结果：找到了线索。\n结尾状态：失踪。',
  '灯'.repeat(DRAFT_SHORT_OUTLINE_UNITS - 1) + '。',
  '- ' + 'a'.repeat(DRAFT_SHORT_OUTLINE_UNITS * 3 - 2),
])('短细纲保留完整计划并可复核原任务 %#', text => {
  const reply = JSON.stringify({ items: [text] })
  const block = draftShortOutlineBlock('en-US', reply)
  expect(block).toContain(text)
  expect(stripDraftShortOutlineBlock('source\n\n' + block, reply)).toBe('source')
})

it.each([
  '- Inspect Dr. Li and Mr. Smith at dawn.',
  '- Dr. Smith met Mr. Jones.',
  '- Inspect Dr. Li and Mr. Smith.',
  '- Inspect Dr. Li and Mr. Smith, then return.',
  '- Mr. Chu confirmed Dr. Al’s order.',
  '- Meet Dr. Xu and Mr. Ma。',
])('结构化要点保留称谓，普通段落不采用 %#', text => {
  expect(draftShortOutlineBlock('en-US', JSON.stringify({ items: [text] }))).toContain(text)
  const paragraph = '- ' + (text.slice(2) + ' ').repeat(5)
  expect(draftShortOutlineBlock('en-US', paragraph)).toBe('')
})

it.each([
  '- I saw Kim. She saw Ann.',
  '- Find Bob. He waits.',
  '- Find John. He waits.',
  '- Open door 3. Then leave.',
  '- He jumped 10 Ft. Then he fell.',
  '- He walked 10 ft. Then he stopped.',
  '- Wait until 3. Then leave.',
  '- Dr. Chen leaves. She watches.',
  '- He said “Leave. Hide”',
  '- Run. Hide.',
  '- 来人了。门开了。',
  '- 打开信封。找到证据。',
  '- 他说“走。”她点头。',
])('短要点采用与否只看 JSON 结构和长度 %#', text => {
  expect(draftShortOutlineBlock('en-US', JSON.stringify({ items: [text] }))).toContain(text)
  expect(draftShortOutlineBlock('en-US', text.slice(2))).toBe('')
})

it.each([
  '- 他说：“走”。\n- 她说：“留”。',
  '- 他说“走。”\n- 她说“留。”',
  '- 她说“走！”他说“好！”',
  '- 林岚退后低声说“别过来。”，陈默举高灯笼冷笑道“太晚了。”',
  '- Stepping back, she whispered "Leave," and he answered "Never."',
  '- 她推门问“谁在外面？”他低声答“是我。”随即把灯吹灭。\n'.repeat(6),
  '- 林岚说：“别走”然后关灯。\n- 小陈说：“我得走”然后关灯。',
  '- Go to Plan A. Then run. Hide now.',
  'I waited until 3 p.m. She waited until 6 p.m. We left.',
  '- She said ‘Don’t go. Please stay’.',
  '- 他说“走”。\n- 她说“留”。',
  '- “走。”',
  '- 「请离开」！',
  '- “你是谁”？\n- “我是守门人”。',
  '- 林岚说：“别走”\n- 小陈说：“我得走”',
  '- 彼は言った：「行くな」\n- 彼女は答えた：「行かないと」',
  '- ‘Don’t wait.’\n- ‘Don’t go.’',
  "- 'Don't wait.'\n- 'Don't go.'",
  '- She said ‘Don’t go. Please stay.’',
  "- She said 'Don't go. Please stay.'",
  '- Dr. Kelly says ‘It’s fine.’\n- M. Li replies ‘I’ll wait.’',
  '- 她走了.他留了.灯灭了.',
  '灯'.repeat(DRAFT_SHORT_OUTLINE_UNITS) + '。',
  '- ' + 'a'.repeat(DRAFT_SHORT_OUTLINE_UNITS * 3 - 1),
  '- ' + ' '.repeat(4000) + '进门。',
  'I saw Alice. She saw Bob. He saw Charlie.',
  'I saw Bob. She saw Tom. He saw Tim.',
  'Go. Run.',
  'He opened the door. 12 guards rushed in. 3 ran away.',
  'He opened the door. 他们进来了。',
  'He opened the door. an alarm sounded.',
  '- He opened the door. 12 guards rushed in. 3 ran away.',
  '- The rain poured. I waited. Silence.',
  '- Go. Run. Hide.',
  '- Go. Run. Hide inside.',
  '1.5 小时后。她醒来。',
  '- I saw Alice. She left. He stayed.',
  '- I saw Alice. She saw Bob. He saw Tim.',
  '- ' + 'I saw Alice. She saw Bob. He saw Tim. '.repeat(5),
  '- He saw Leo. He saw Bob. He saw Tim.',
  '- 她说「走。」他说「好。」她喊「等等！」他问「怎么了？」她说「没事。」',
  '- 她说「走。」\n- 他说「好。」\n- 她喊「等等！」\n- 他问「怎么了？」\n- 她说「没事。」',
  '- “Leave.” he said. “Wait.” she whispered. “Please.” he replied.',
  '- 他说：「什么？！」她反问：「今天？！」她摇头说：「真的？」',
  '- 她说“停。 ”他又说“走。 ”她说“等等。 ”',
  '- “走， ”她说，“快点！”',
  '- “先等等，”她低声道，“门外有人。”',
  '- "Leave," he said. "Too late," she answered.',
  '"Wait here," she whispered. "They are coming," he replied.',
  '*今晚很冷。*\n*有人在等她。*',
  '**The door opens.**\n**He steps in.**',
  '--Rain stopped.\n--He ran out.',
  '-1℃。风停了。',
  '---',
  '***',
  '- ？！',
  'Goal:',
  '行动：\n结尾：拿到信。',
  'Dr. Chen leaves. She watches.',
  '- ' + 'He looked at Ann. He looked at Bob. He looked at Eve. '.repeat(5),
  '- 林岚说“快走。门要关了。再晚就来不及了”',
  '- 来人了。门开了。她举起灯。',
  '- ' + '风把窗户吹开了。雨水落到地板上。'.repeat(20),
  '- ' + '“快来！”“别过去！”'.repeat(25),
  '- Confirm "Leave. Hide." before entering.',
  '- 文书写道：“今晚见。”他离开。',
  '- 阅读“门开了。快走。”上的编号。',
  'Go. Hide.',
  'I saw Alice. She saw Bob.',
  '- 林岚说“快走。门要关了。”',
  '- He said “Wait.” Dr. Li left.',
  '- “Wait.”He left.',
  '- "Wait."Then he ran.',
  '- She knocked. "Who is it?"',
  '- She said “Wait here. Keep quiet.”',
  '- She said “Wait. Keep quiet.”',
  '- She said “Call Capt. Rivera. Dr. Li left.”',
  '- She said “Call Capt. Rivera. The U.S. team left.”',
  'Silence. She waited. He left.',
  'I saw Alice. She saw Bob. He ran.',
  'I found May. June found Dan. Both left.',
  '- I saw Alice. She saw Bob. He ran.',
  '- Stop. Bob chased Carol. Dave left.',
  '- 她说“走！”他说“好！”\n- 她问“谁？”他答“我！”',
  '- “你是谁”\n- “我是守门人”',
  '- “Please wait”\n- “At your service”',
  '- She said “Wait! Keep quiet.”',
  '- She said “Wait. Keep quiet.”\n- He said “Wait. Keep quiet.”',
  '- 林岚说：「好。」她走了。',
  '- She asks, “Who?” He answers, “Me!”',
  '- She asks “Who?” He leaves.',
  '- “你是谁？”“我是守门人。”他推开了门。',
  '- She says, “Wait.” He leaves.',
  '- 进门。\n'.repeat(7),
  ...['\r', '\r\n', '\v', '\f', '\u0085', '\u2028', '\u2029'].map(separator => ('- 进门' + separator).repeat(7)),
])('短细纲不带入超出预留或不合格式的文本 %#', text => {
  expect(draftShortOutlineBlock('en-US', text)).toBe('')
})

it.each(['。', '！', '？', '……', ''])('短细纲保留嵌入动作中的多处告示，不受顺序和标点影响 %s', end => {
  const signs = ['开门', '关门', '请等候', '绕行', '检票']
  const places = ['入口', '出口', '窗口', '码头', '门岗']
  for (const names of [signs, [...signs].reverse()]) {
    for (let count = 1; count <= names.length; count++) {
      const steps = names.slice(0, count).map((name, i) => '把“' + name + end + '”贴在' + places[i])
      for (const prefix of ['- 依次', '- 行动与结果：依次']) {
        const plan = prefix + steps.join('，') + '。'
        expect(draftShortOutlineBlock('zh-CN', JSON.stringify({ items: [plan] }))).toContain(plan)
      }
    }
  }
})
