import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'

import * as architecture from './pages/architecture.mjs'
import * as blueprint from './pages/blueprint.mjs'
import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'

function installRippleFakeHandler(fake) {
  fake.setScenarioRequestHandler((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return false
    void (async () => {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'))
      const prompt = (body.messages ?? [])
        .map(message => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)))
        .join('\n')
      let content = ''
      if (prompt.includes('"scope":"novel-config"')) {
        content = JSON.stringify({
          patchedText: '旧港以潮汐计时，港务局档案按潮期装订；大雾夜港务局会封锁北堤灯塔。',
          summary: '补充大雾夜封锁灯塔的制度规则',
        })
      } else if (prompt.includes('"scope":"character-profile"')) {
        content = JSON.stringify({
          patchedText: '眉骨有一道浅疤，常穿褪色深蓝防风外套，指节沾着海图铅灰。',
          summary: '结合旧港测绘师身份补全外貌特征',
        })
      } else if (prompt.includes('"readOnlySeamAnchors"')) {
        content = JSON.stringify({
          chapters: [
            {
              chapterNumber: 3,
              reason: '延后守塔人透露真相，先埋下潮汐表缺页伏笔',
              patch: {
                keyEvents: '林岚在灯塔底层发现潮汐表缺了三页，守塔人回避追问。',
                characters: ['林岚', '守塔人'],
              },
            },
            {
              chapterNumber: 4,
              reason: '补齐中段调查阻力与人物动向',
              patch: {
                purpose: '核对港务局档案室的旧潮期记录并摆脱跟踪',
                suspenseHook: '档案封皮内侧夹着半张父亲笔迹的船位图',
              },
            },
          ],
          downstreamImpactWarning: '第 4 章提前引入船位图，请核对第 7 章后的收束衔接。',
        })
      } else {
        content = JSON.stringify({ patchedText: '已按要求微调。', summary: '局部微调' })
      }

      if (body.stream !== true) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\n`)
      response.write('data: {"choices":[],"usage":{"prompt_tokens":320,"completion_tokens":140,"total_tokens":460}}\n\n')
      response.end('data: [DONE]\n\n')
    })()
    return true
  })
}

async function discardDirtyTab(page, name) {
  await stage.closeTabButton(page, name).click()
  const confirm = page.getByRole('dialog', { name: '放弃未保存的修改？' })
  await confirm.getByRole('button', { name: '放弃并关闭', exact: true }).click()
  await confirm.waitFor({ state: 'hidden' })
}

export const B19_RIPPLE_SCENARIOS = {
  'b19-ripple-all': {
    model: true,
    setup: context => seedStageSample(context, { landOnChapter3: false }),
    run: async ({ page, fake, shoot }) => {
      installRippleFakeHandler(fake)
      const root = stage.root(page)

      await stage.stageButton(page, '设定').click()
      const worldInput = root.getByRole('textbox', { name: '世界观' })
      await worldInput.waitFor({ state: 'visible', timeout: 15_000 })
      await worldInput.fill('旧港以潮汐计时，港务局档案按潮期装订。')
      const setupPatchTrigger = root.getByRole('button', { name: 'AI 微调「世界观」' })
      await setupPatchTrigger.waitFor({ state: 'visible', timeout: 15_000 })
      await setupPatchTrigger.click()
      const setupPopover = page.getByRole('dialog', { name: 'AI 微调「世界观」' })
      await setupPopover.waitFor({ state: 'visible', timeout: 15_000 })
      await setupPopover.getByRole('textbox').fill('补充大雾夜港务局封锁北堤灯塔的规则')
      await setupPopover.getByRole('button', { name: '生成预览' }).click()
      await setupPopover.locator('ins').first().waitFor({ state: 'visible', timeout: 20_000 })
      await shoot('b19-ripple-1-setup')
      await setupPopover.getByRole('button', { name: '采用修改' }).click()
      await setupPopover.waitFor({ state: 'hidden', timeout: 10_000 })

      await architecture.open(page)
      await architecture.openCast(page)
      await architecture.castRow(page, '林岚').click()
      const charFillTrigger = root.getByRole('button', { name: 'AI 补全「外貌」' })
      await charFillTrigger.waitFor({ state: 'visible', timeout: 15_000 })
      await charFillTrigger.click()
      const charPopover = page.getByRole('dialog', { name: 'AI 补全「外貌」' })
      await charPopover.waitFor({ state: 'visible', timeout: 15_000 })
      await charPopover.getByRole('button', { name: '生成预览' }).click()
      await charPopover.locator('ins').first().waitFor({ state: 'visible', timeout: 20_000 })
      await shoot('b19-ripple-2-character')
      await charPopover.getByRole('button', { name: '采用修改' }).click()
      await charPopover.waitFor({ state: 'hidden', timeout: 10_000 })

      await blueprint.open(page)
      await blueprint.planItem(page, 3).click()
      await root.getByRole('button', { name: '按指令微调本章…' }).waitFor({ state: 'visible', timeout: 10_000 })
      await blueprint.pageMenu(page, '按指令微调多章…')
      const rippleDialog = page.getByRole('dialog', { name: '按指令局部微调蓝图' })
      await rippleDialog.waitFor({ state: 'visible', timeout: 15_000 })
      await rippleDialog.getByRole('textbox', { name: '微调指令' }).fill('延后守塔人透露真相，并在第4章补齐船位图线索')
      await rippleDialog.getByRole('button', { name: '生成预览', exact: true }).click()
      await rippleDialog.getByText('越界衔接提醒').waitFor({ state: 'visible', timeout: 20_000 })
      const draftNotices = rippleDialog.getByText('已有草稿，正文不会跟着改。')
      await draftNotices.first().waitFor({ state: 'visible', timeout: 10_000 })
      assert.ok(await draftNotices.count() >= 1)
      await rippleDialog.locator('ins').first().waitFor({ state: 'visible', timeout: 10_000 })
      await shoot('b19-ripple-3-blueprint')

      await rippleDialog.getByRole('button', { name: '写入已选的 2 章', exact: true }).click()
      await rippleDialog.locator('.stage-ripple-card[data-status="accepted"]').nth(1).waitFor({ state: 'visible', timeout: 15_000 })
      const acceptedCount = await rippleDialog.locator('.stage-ripple-card[data-status="accepted"]').count()
      assert.equal(acceptedCount, 2)
      await rippleDialog.getByRole('button', { name: '取消', exact: true }).click()
      await rippleDialog.waitFor({ state: 'hidden', timeout: 10_000 })

      const updatedEvents = await blueprint.card(page).getByRole('textbox', { name: '冲突与转折' }).inputValue()
      assert.equal(updatedEvents, '林岚在灯塔底层发现潮汐表缺了三页，守塔人回避追问。')

      await blueprint.planItem(page, 4).click()
      const updatedCh4Purpose = await blueprint.card(page).getByRole('textbox', { name: '主角小目标' }).inputValue()
      const updatedCh4Hook = await blueprint.card(page).getByRole('textbox', { name: '悬念钩子' }).inputValue()
      assert.equal(updatedCh4Purpose, '核对港务局档案室的旧潮期记录并摆脱跟踪')
      assert.equal(updatedCh4Hook, '档案封皮内侧夹着半张父亲笔迹的船位图')

      return {
        setupPatched: true,
        characterFilled: true,
        rippleAppliedChapters: [3, 4],
        updatedChapter3Events: updatedEvents,
        updatedChapter4Purpose: updatedCh4Purpose,
        updatedChapter4Hook: updatedCh4Hook,
      }
    },
    after: async ({ page }) => {
      await discardDirtyTab(page, '设定')
      await discardDirtyTab(page, '角色名单')
    },
  },
}
