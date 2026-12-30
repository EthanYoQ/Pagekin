import { expect, it } from 'vitest'
import { DRAFT_SHORT_OUTLINE_UNITS, draftShortOutlineBlock, stripDraftShortOutlineBlock } from '../draft-short-outline'

it.each([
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
  const block = draftShortOutlineBlock('en-US', text)
  expect(block).toContain(text)
  expect(stripDraftShortOutlineBlock('source\n\n' + block, text)).toBe('source')
})

it.each([
  '- Inspect Dr. Li and Mr. Smith at dawn.',
  '- Dr. Smith met Mr. Jones.',
  '- Inspect Dr. Li and Mr. Smith.',
  '- Inspect Dr. Li and Mr. Smith, then return.',
  '- Mr. Chu confirmed Dr. Al’s order.',
  '- Meet Dr. Xu and Mr. Ma。',
  '- I saw Alice. She saw Bob. He saw Tim.',
])('短细纲回灌保留两个称谓与同形的短项，不把豁免扩展到整段 %#', text => {
  expect(draftShortOutlineBlock('en-US', text)).toContain(text)
  const paragraph = '- ' + (text.slice(2) + ' ').repeat(5)
  expect(draftShortOutlineBlock('en-US', paragraph)).toBe('[Use the original chapter goals, author constraints and prior material directly.]')
})

it.each([
  '- I saw Kim. She saw Ann.',
  '- Find Bob. He waits.',
  '- Find John. He waits.',
  '- Open door 3. Then leave.',
  '- He jumped 10 Ft. Then he fell.',
  '- He walked 10 ft. Then he stopped.',
  '- Wait until 3 p.m. Then leave.',
  '- He said “Leave. Hide”',
  '- Run. Hide.',
  '- 来人了。门开了。',
  '- 打开信封。找到证据。',
  '- 他说“走。”她点头。',
])('有标记的短要点可以写行动和结果，无标记的多句叙述不作简纲 %#', text => {
  expect(draftShortOutlineBlock('en-US', text)).toContain(text)
  expect(draftShortOutlineBlock('en-US', text.slice(2))).toBe('[Use the original chapter goals, author constraints and prior material directly.]')
})

it.each([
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
  '- Dr. Chen leaves. She watches.',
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
  '- She said “Wait. Keep quiet.”',
  '- 林岚说：「好。」她走了。',
  '- She asks, “Who?” He answers, “Me!”',
  '- She asks “Who?” He leaves.',
  '- “你是谁？”“我是守门人。”他推开了门。',
  '- She says, “Wait.” He leaves.',
  '- 进门。\n'.repeat(7),
  ...['\r', '\r\n', '\v', '\f', '\u0085', '\u2028', '\u2029'].map(separator => ('- 进门' + separator).repeat(7)),
])('短细纲不带入超出预留或不合格式的文本 %#', text => {
  expect(draftShortOutlineBlock('en-US', text)).toBe('[Use the original chapter goals, author constraints and prior material directly.]')
})
