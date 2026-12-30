import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import * as runSheet from './pages/run-sheet.mjs'
import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'

async function openImportDialog(page) {
  await page.keyboard.press('ControlOrMeta+K')
  const input = page.getByRole('dialog', { name: '搜索与跳转' }).getByRole('combobox')
  await input.waitFor({ state: 'visible' })
  await input.fill('小说拆解与仿写')
  await page.getByRole('option', { name: '小说拆解与仿写' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.waitFor({ state: 'visible' })
  return dialog
}

function writeSampleNovelFile(dir, name, chapters) {
  const filePath = path.join(dir, name)
  const content = chapters.map((body, index) => `第${index + 1}章 雾港旧事${index + 1}\n\n${body}`).join('\n\n')
  fs.writeFileSync(filePath, content, 'utf8')
  return filePath
}

async function stubOpenDialog(app, filePaths) {
  await app.evaluate(({ dialog }, selected) => {
    globalThis.__b19Import3Dialog = dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: selected })
  }, filePaths)
}

async function restoreOpenDialog(app) {
  await app.evaluate(({ dialog }) => {
    if (globalThis.__b19Import3Dialog) {
      dialog.showOpenDialog = globalThis.__b19Import3Dialog
      delete globalThis.__b19Import3Dialog
    }
  })
}

function respondChatCompletion(request, response, content) {
  const chunks = []
  request.on('data', chunk => chunks.push(chunk))
  request.on('end', () => {
    let stream = false
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      stream = parsed.stream === true
    } catch {
      stream = false
    }
    if (!stream) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }))
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\n`)
    response.write('data: {"choices":[],"usage":{"prompt_tokens":320,"completion_tokens":180,"total_tokens":500}}\n\n')
    response.end('data: [DONE]\n\n')
  })
}

function backgroundAlpha(color) {
  if (!color || color === 'transparent') return 0
  const match = /^rgba?\(([^)]+)\)$/u.exec(color.trim())
  if (!match) return 0
  const slash = match[1].split('/')
  if (slash.length === 2) {
    const raw = slash[1].trim()
    const parsed = raw.endsWith('%') ? Number.parseFloat(raw) / 100 : Number.parseFloat(raw)
    return Number.isFinite(parsed) ? parsed : 0
  }
  const parts = match[1].split(',').map(part => part.trim())
  if (parts.length < 4) return 1
  const parsed = Number.parseFloat(parts[3])
  return Number.isFinite(parsed) ? parsed : 0
}

export const B19_IMPORT3_SCENARIOS = {
  'import-3way-dialog': {
    model: false,
    setup: context => seedStageSample(context, { landOnChapter3: false }),
    run: async ({ page, shoot }) => {
      const dialog = await openImportDialog(page)
      const step1Surface = await dialog.evaluate(node => ({
        insidePaperInk: Boolean(node.closest('.paper-ink')),
        backgroundColor: getComputedStyle(node).backgroundColor,
      }))
      assert.equal(step1Surface.insidePaperInk, true, '导入弹窗第一步必须挂载在纸墨根容器内')
      assert.ok(backgroundAlpha(step1Surface.backgroundColor) > 0, `导入弹窗第一步背景不应透明：${step1Surface.backgroundColor}`)
      const cards = await dialog.locator('.import-intent-card').count()
      assert.equal(cards, 3)
      await dialog.getByTestId('import-purpose-reference').click()
      await shoot('import-3way-dialog')
      await dialog.getByTestId('import-step-next').click()
      await dialog.getByTestId('reference-modules-option').waitFor({ state: 'visible' })
      const step2Surface = await dialog.evaluate(node => ({
        insidePaperInk: Boolean(node.closest('.paper-ink')),
        backgroundColor: getComputedStyle(node).backgroundColor,
      }))
      assert.equal(step2Surface.insidePaperInk, true, '导入弹窗第二步必须挂载在纸墨根容器内')
      assert.ok(backgroundAlpha(step2Surface.backgroundColor) > 0, `导入弹窗第二步背景不应透明：${step2Surface.backgroundColor}`)
      return { intentCards: cards, step1Background: step1Surface.backgroundColor, step2Background: step2Surface.backgroundColor }
    },
  },
  'setup-style-extract': {
    model: true,
    setup: context => seedStageSample(context, { landOnChapter3: false }),
    run: async ({ page, fake, shoot }) => {
      const styleReply = [
        '风格档案：',
        '- 节奏与结构：以短句切入动作细节，段落收束留白，信息分层释放。',
        '- 句式与场景：多用白描与感官特写推进场景，少用抽象情绪概括。',
        '- 对话与情绪：对白克制含蓄，潜台词通过停顿与动作落点传达。',
        '- 叙述声线：第三人称有限视角，叙述距离贴近人物观察但保持冷静。',
        '',
        '仿写指南：',
        '- 可选有效技法：每段控制在二至四句，转场先给环境触感再接人物反应。',
      ].join('\n')
      fake.setScenarioRequestHandler((request, response) => {
        if (request.url !== '/v1/chat/completions') return false
        respondChatCompletion(request, response, styleReply)
        return true
      })
      await stage.stageButton(page, '设定').click()
      const trigger = page.getByTestId('setup-extract-style-trigger')
      await trigger.waitFor({ state: 'visible' })
      await trigger.click()
      const dialog = page.getByRole('dialog', { name: '从样章提取文风' })
      await dialog.waitFor({ state: 'visible' })
      await dialog.getByRole('textbox').fill('细雨斜打在码头石阶上，潮水退去后露出半截锈蚀的铁环。他停在灯影外，数着远处雾钟的间隔，没有先开口。')
      await dialog.getByRole('button', { name: '提取文风', exact: true }).click()
      const preview = dialog.getByTestId('style-extract-diff-preview')
      await preview.waitFor({ state: 'visible', timeout: 30_000 })
      await preview.getByText('提取结果', { exact: true }).waitFor({ state: 'visible' })
      const previewText = (await preview.locator('.stage-style-extract-prose').innerText()).trim()
      assert.ok(previewText.includes('短句切入动作细节'))
      const hasDiff = await dialog.locator('.stage-field-diff ins').count()
      assert.equal(hasDiff, 0)
      await shoot('setup-style-extract')
      return { previewLength: previewText.length, diffAddedSegments: hasDiff }
    },
  },
  'runcard-import-resume-and-isolated': {
    model: true,
    setup: context => seedStageSample(context, { landOnChapter3: false }),
    run: async ({ app, page, roots, fake, shoot }) => {
      const refBook = writeSampleNovelFile(roots.temp, '蒸汽钟楼参考.txt', [
        '高空蒸汽阀在黎明前嘶鸣，钟表学徒沿着铜管攀上塔顶，远处浮空港的信号灯依次亮起。'.repeat(25),
        '议会厅的齿轮在穹顶下缓慢咬合，老技师翻开泛黄的航道图，指向禁航区边缘。'.repeat(25),
      ])

      const styleReply = [
        '风格档案：',
        '- 节奏与结构：短句凌厉，镜头切入干脆，段尾留白制造悬念。',
        '- 句式与场景：重机械与声响感官白描，先给物理细节再落人物反应。',
        '',
        '仿写指南：',
        '- 可选有效技法：每段以动作或声响起笔，对白克制不铺陈。',
      ].join('\n')

      let callIndex = 0
      fake.setScenarioRequestHandler((request, response) => {
        if (request.url !== '/v1/chat/completions') return false
        callIndex += 1
        if (callIndex === 1) {
          respondChatCompletion(request, response, styleReply)
          return true
        }
        request.resume()
        request.on('end', () => {
          response.writeHead(500, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: { message: 'simulated transient failure for checkpoint resume', type: 'server_error' } }))
        })
        return true
      })

      const dialog = await openImportDialog(page)
      await dialog.getByTestId('import-purpose-reference').click()
      await dialog.getByTestId('import-step-next').click()
      await dialog.getByTestId('import-target-current').click()
      await dialog.getByText('宏观结构与设定', { exact: true }).click()
      await stubOpenDialog(app, [refBook])
      try {
        await dialog.getByTestId('import-source-choose').click()
        await dialog.getByText(/共 2 章/).waitFor({ state: 'visible', timeout: 20_000 })
      } finally {
        await restoreOpenDialog(app)
      }
      await dialog.getByRole('button', { name: /开始拆解（2 章）/ }).click()
      await runSheet.waitUntilOpen(page)
      await runSheet.lastRun(page).and(page.locator('[data-state="failed"]')).waitFor({ state: 'visible', timeout: 60_000 })
      await runSheet.sheet(page).getByRole('button', { name: '从断点继续', exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
      await page.getByTestId('run-reference-isolated-archive').waitFor({ state: 'visible', timeout: 15_000 })
      const archive = page.getByTestId('run-reference-isolated-archive')
      const applyStyle = archive.getByRole('button', { name: '应用到本书文风', exact: true })
      assert.ok(await applyStyle.isEnabled())
      assert.equal(await archive.getByRole('button', { name: /复制到本书设定/ }).count(), 0)
      await shoot('runcard-import-resume-and-isolated')
      return {
        hasResumeButton: true,
        hasIsolatedArchive: true,
        hasApplyStyleButton: true,
      }
    },
  },
}
