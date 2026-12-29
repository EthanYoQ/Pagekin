import { expect, it } from 'vitest'
import { DRAFT_SHORT_OUTLINE_UNITS, draftShortOutlineBlock, stripDraftShortOutlineBlock } from '../draft-short-outline'

it.each([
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
  '灯'.repeat(DRAFT_SHORT_OUTLINE_UNITS) + '。',
  '- ' + 'a'.repeat(DRAFT_SHORT_OUTLINE_UNITS * 3 - 1),
  '- ' + ' '.repeat(4000) + '进门。',
  'I saw Alice. She saw Bob. He saw Charlie.',
  'I saw Bob. She saw Tom. He saw Tim.',
  '- I saw Kim. She saw Ann.',
  'Go. Run.',
  '- Find Bob. He waits.',
  '- Find John. He waits.',
  '- Open door 3. Then leave.',
  '- Run. Hide.',
  '- Dr. Chen leaves. She watches.',
  '- 林岚说：「好。」她走了。',
  '- She asks, “Who?” He answers, “Me!”',
  '- She asks “Who?” He leaves.',
  '- 他说“走。”她点头。',
  '- “你是谁？”“我是守门人。”他推开了门。',
  '- She says, “Wait.” He leaves.',
  '- 来人了。门开了。',
  '- 进门。\n'.repeat(7),
])('短细纲不带入超出预留或不合格式的文本 %#', text => {
  expect(draftShortOutlineBlock('en-US', text)).toBe('[Use the original chapter goals, author constraints and prior material directly.]')
})
