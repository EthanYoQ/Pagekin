import assert from 'node:assert/strict'

import * as arch from './pages/architecture.mjs'
import * as blueprint from './pages/blueprint.mjs'
import { dismissCompletionToasts } from './pages/shell.mjs'
import * as stage from './pages/stage.mjs'
import { FAKE_MODEL } from './fake-model.mjs'
import { runsSettled, seedStageSample } from './scenarios.mjs'
import { STAGE_SAMPLE } from './stage-sample.mjs'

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

const TOAST_CLOSE_SELECTOR = [
  '关闭通知',
  'Dismiss notification',
  '通知を閉じる',
].map(label => `.pi-toast:not([data-exiting]) button[aria-label="${label}"]`).join(', ')

function chatPromptText(chat) {
  return (chat.messages ?? [])
    .map(message => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '')))
    .join('\n')
}

async function nextChat(fake, before, kind, { predicate = null, timeoutMs = 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const chat = fake.chats.slice(before).find(candidate => (
      (!kind || candidate.kind === kind) && (!predicate || predicate(candidate))
    ))
    if (chat) return chat
    assert.ok(Date.now() < deadline, `${timeoutMs} ms 内假模型没有收到${kind ?? '新的'}请求`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

async function measureDialogBox(dialog) {
  return dialog.evaluate(element => {
    if (!(element instanceof HTMLElement)) return null
    const rect = element.getBoundingClientRect()
    const select = element.querySelector('select.pi-input')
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
      selectVisible: Boolean(
        selectRect
        && selectRect.width > 0
        && selectRect.height > 0
        && selectRect.top >= rect.top
        && selectRect.bottom <= rect.bottom,
      ),
    }
  })
}

async function setViewportWidth(page, width) {
  await page.setViewportSize({ width, height: 900 })
  await page.waitForFunction(expectedWidth => window.innerWidth === expectedWidth, width)
}

async function verifyDialogAtViewports(context, { dialog, select, label, shotPrefix, defaultModelId, targetModelId }) {
  const { page } = context
  await select.waitFor({ state: 'visible' })
  const defaultValue = await select.inputValue()
  assert.equal(defaultValue, defaultModelId, `${label} 默认选中 planning 分工模型`)

  const box1440 = await measureDialogBox(dialog)
  assert.ok(box1440, `${label} 1440px 弹窗测量失败`)
  assert.equal(box1440.viewportWidth, 1440, `${label} 1440px 视口宽度未就绪`)
  assert.ok(!box1440.overflowX && !box1440.overflowY && box1440.selectVisible, `${label} 1440px 弹窗溢出或模型下拉不可见`)
  await context.shoot(`${shotPrefix}-1440`)

  await select.selectOption(targetModelId)
  assert.equal(await select.inputValue(), targetModelId, `${label} 切换临时模型失败`)
  await setViewportWidth(page, 1280)
  const box1280 = await measureDialogBox(dialog)
  assert.ok(box1280, `${label} 1280px 弹窗测量失败`)
  assert.equal(box1280.viewportWidth, 1280, `${label} 1280px 视口宽度未生效`)
  assert.ok(!box1280.overflowX && !box1280.overflowY && box1280.selectVisible, `${label} 1280px 弹窗溢出或模型下拉不可见`)
  await context.shoot(`${shotPrefix}-1280`)
  await setViewportWidth(page, 1440)

  return { defaultValue, box1440, box1280 }
}

async function dismissAllToasts(page) {
  await dismissCompletionToasts(page)
  await page.waitForFunction(selector => {
    const closeButtons = [...document.querySelectorAll(selector)]
    for (const button of closeButtons) button.click()
    return document.querySelectorAll('.pi-toast').length === 0
  }, TOAST_CLOSE_SELECTOR)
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
      const {
        defaultValue: archDefaultValue,
        box1440: archBox1440,
        box1280: archBox1280,
      } = await verifyDialogAtViewports(context, {
        dialog: archDialog,
        select: archDialog.getByLabel(/本次模型/),
        label: '生成架构弹窗',
        shotPrefix: 'i1635-arch-dialog',
        defaultModelId: PLANNER.id,
        targetModelId: BACKUP.id,
      })

      const beforeArch = fake.chats.length
      await arch.startGenerate(page)
      const archChat = await nextChat(fake, beforeArch, 'prose', {
        predicate: candidate => chatPromptText(candidate).includes(STAGE_SAMPLE.core.coreOutline),
      })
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
      const {
        defaultValue: bpDefaultValue,
        box1440: bpBox1440,
        box1280: bpBox1280,
      } = await verifyDialogAtViewports(context, {
        dialog: bpDialog,
        select: bpSelect,
        label: 'AI 生成蓝图弹窗',
        shotPrefix: 'i1635-blueprint-dialog',
        defaultModelId: PLANNER.id,
        targetModelId: BACKUP.id,
      })

      await bpDialog.getByLabel('本次蓝图章数').fill('2')
      await bpDialog.getByRole('button', { name: '开始生成' }).click()
      const incompleteWarning = page.getByRole('dialog', { name: '架构还不完整' })
      await incompleteWarning.waitFor({ state: 'visible', timeout: 60_000 })
      await incompleteWarning.getByRole('button', { name: '取消' }).click()
      await bpDialog.waitFor({ state: 'visible' })
      const bpPreservedAfterCancel = await bpSelect.inputValue()
      assert.equal(bpPreservedAfterCancel, BACKUP.id, '取消二次确认后重开蓝图弹窗保留临时模型')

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
        bpPreservedAfterCancel,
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
