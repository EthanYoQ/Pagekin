import assert from 'node:assert/strict'

import * as arch from './pages/architecture.mjs'
import * as blueprint from './pages/blueprint.mjs'
import { dismissCompletionToasts } from './pages/shell.mjs'
import * as stage from './pages/stage.mjs'
import { FAKE_MODEL } from './fake-model.mjs'
import { runsSettled, seedStageSample } from './scenarios.mjs'

const PLANNER = Object.freeze({
  ...FAKE_MODEL,
  id: 'i1635-planner',
  name: '规划专用模型',
  modelName: 'gpt-planner-1635',
})

const BACKUP = Object.freeze({
  ...FAKE_MODEL,
  id: 'i1635-backup',
  name: '备用强模型',
  modelName: 'gpt-backup-1635',
})

async function nextChat(fake, before, kind, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const chat = fake.chats.slice(before).find(candidate => !kind || candidate.kind === kind)
    if (chat) return chat
    assert.ok(Date.now() < deadline, `${timeoutMs} ms 内假模型没有收到${kind ?? '新的'}请求`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

async function measureDialogBox(page) {
  return page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    if (!(dialog instanceof HTMLElement)) return null
    const rect = dialog.getBoundingClientRect()
    const select = dialog.querySelector('select.pi-input')
    const selectRect = select instanceof HTMLElement ? select.getBoundingClientRect() : null
    return {
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      left: Math.round(rect.left),
      top: Math.round(rect.top),
      right: Math.round(rect.right),
      bottom: Math.round(rect.bottom),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      overflowX: rect.left < 0 || rect.right > window.innerWidth,
      overflowY: rect.top < 0 || rect.bottom > window.innerHeight,
      selectVisible: Boolean(selectRect && selectRect.width > 0 && selectRect.height > 0),
    }
  })
}

async function dismissAllToasts(page) {
  await dismissCompletionToasts(page)
  await page.waitForFunction(() => {
    const closeButtons = [...document.querySelectorAll('.pi-toast:not([data-exiting]) button[aria-label="关闭通知"]')]
    for (const button of closeButtons) button.click()
    return document.querySelectorAll('.pi-toast').length === 0
  })
}

export const I1635_SCENARIOS = {
  'i1635-planning-model-override': {
    model: true,
    setup: context => seedStageSample(context, {
      totalChapters: 16,
      beforeReload: async ({ page, invoke }) => {
        for (const model of [PLANNER, BACKUP]) {
          const saved = await invoke(page, 'llm:save-model', model, { deferAutoProbe: true })
          assert.equal(saved.success, true, `llm:save-model ${model.id}: ${saved.error}`)
        }
        const assigned = await invoke(page, 'llm:set-stage-model', { stage: 'planning', modelId: PLANNER.id })
        assert.equal(assigned.success, true, `llm:set-stage-model planning: ${assigned.error}`)
      },
    }),
    run: async context => {
      const { page, fake, invoke } = context
      fake.replyDirectoryBlueprints(true)

      await arch.open(page)
      await arch.openSectionMenu(page, 'premise')
      await page.getByRole('menuitem', { name: 'AI 重新生成此节…' }).click()
      const archDialog = arch.dialog(page)
      await archDialog.waitFor({ state: 'visible' })
      const archSelect = archDialog.getByLabel(/本次模型/)
      await archSelect.waitFor({ state: 'visible' })
      const archDefaultValue = await archSelect.inputValue()
      assert.equal(archDefaultValue, PLANNER.id, '生成架构弹窗默认选中 planning 分工模型')
      const archBox1440 = await measureDialogBox(page)
      assert.ok(archBox1440 && !archBox1440.overflowX && !archBox1440.overflowY && archBox1440.selectVisible)
      await context.shoot('i1635-arch-dialog-1440')

      await archSelect.selectOption(BACKUP.id)
      assert.equal(await archSelect.inputValue(), BACKUP.id)
      await page.setViewportSize({ width: 1280, height: 900 })
      const archBox1280 = await measureDialogBox(page)
      assert.ok(archBox1280 && !archBox1280.overflowX && !archBox1280.overflowY && archBox1280.selectVisible)
      await context.shoot('i1635-arch-dialog-1280')
      await page.setViewportSize({ width: 1440, height: 900 })

      const beforeArch = fake.chats.length
      await arch.startGenerate(page)
      const archChat = await nextChat(fake, beforeArch)
      assert.equal(archChat.model, BACKUP.modelName, '生成故事架构向备用模型发出请求')
      await runsSettled(page)
      await dismissAllToasts(page)

      const stagesAfterArch = await invoke(page, 'llm:get-stage-models')
      const defaultAfterArch = await invoke(page, 'llm:get-default-model')
      assert.equal(stagesAfterArch.planning, PLANNER.id, '运行后全局 planning 分工模型未变')
      assert.equal(defaultAfterArch, FAKE_MODEL.id, '运行后全局默认模型未变')

      await arch.openSectionMenu(page, 'premise')
      await page.getByRole('menuitem', { name: 'AI 重新生成此节…' }).click()
      await archDialog.waitFor({ state: 'visible' })
      const archReopenedValue = await archDialog.getByLabel(/本次模型/).inputValue()
      assert.equal(archReopenedValue, PLANNER.id, '重开生成架构弹窗恢复默认 planning 分工模型')
      await archDialog.getByRole('button', { name: '取消' }).click()
      await archDialog.waitFor({ state: 'hidden' })

      await blueprint.open(page)
      await blueprint.openGenerate(page)
      const bpDialog = blueprint.generateDialog(page)
      const bpSelect = bpDialog.getByLabel(/本次模型/)
      await bpSelect.waitFor({ state: 'visible' })
      const bpDefaultValue = await bpSelect.inputValue()
      assert.equal(bpDefaultValue, PLANNER.id, 'AI 生成蓝图弹窗默认选中 planning 分工模型')
      const bpBox1440 = await measureDialogBox(page)
      assert.ok(bpBox1440 && !bpBox1440.overflowX && !bpBox1440.overflowY && bpBox1440.selectVisible)
      await context.shoot('i1635-blueprint-dialog-1440')

      await bpSelect.selectOption(BACKUP.id)
      assert.equal(await bpSelect.inputValue(), BACKUP.id)
      await page.setViewportSize({ width: 1280, height: 900 })
      const bpBox1280 = await measureDialogBox(page)
      assert.ok(bpBox1280 && !bpBox1280.overflowX && !bpBox1280.overflowY && bpBox1280.selectVisible)
      await context.shoot('i1635-blueprint-dialog-1280')
      await page.setViewportSize({ width: 1440, height: 900 })

      await bpDialog.getByLabel('本次蓝图章数').fill('2')
      const beforeBp = fake.chats.length
      await bpDialog.getByRole('button', { name: '开始生成' }).click()
      await blueprint.continuePastArchitectureWarning(page)
      const bpChat = await nextChat(fake, beforeBp, 'directory-blueprints')
      assert.equal(bpChat.model, BACKUP.modelName, 'AI 生成蓝图向备用模型发出请求')
      await runsSettled(page)
      await dismissAllToasts(page)

      const stagesAfterBp = await invoke(page, 'llm:get-stage-models')
      const defaultAfterBp = await invoke(page, 'llm:get-default-model')
      assert.equal(stagesAfterBp.planning, PLANNER.id, '蓝图运行后全局 planning 分工模型未变')
      assert.equal(defaultAfterBp, FAKE_MODEL.id, '蓝图运行后全局默认模型未变')

      await blueprint.openGenerate(page)
      const bpReopenedValue = await bpDialog.getByLabel(/本次模型/).inputValue()
      assert.equal(bpReopenedValue, PLANNER.id, '重开蓝图生成弹窗恢复默认 planning 分工模型')
      await bpDialog.getByRole('button', { name: '取消' }).click()
      await bpDialog.waitFor({ state: 'hidden' })

      await stage.openSettings(page)
      await stage.showSettingsPage(page, '分工模型')
      const settingsLede = await stage.root(page).locator('.stage-set-lede').innerText()
      assert.match(settingsLede, /生成架构、生成蓝图、写作此章、批量创作等操作可临时换模型/u)
      assert.equal(await page.getByLabel('规划', { exact: true }).inputValue(), PLANNER.id)
      await context.shoot('i1635-stage-models-settings')

      return {
        archDefaultValue,
        archReopenedValue,
        archRequestModel: archChat.model,
        bpDefaultValue,
        bpReopenedValue,
        bpRequestModel: bpChat.model,
        stagesAfterArch,
        defaultAfterArch,
        stagesAfterBp,
        defaultAfterBp,
        archBox1440,
        archBox1280,
        bpBox1440,
        bpBox1280,
        settingsLede,
      }
    },
  },
}
