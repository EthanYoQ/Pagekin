import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'
import { STAGE_SAMPLE } from './stage-sample.mjs'

const EXPECTED_ALERT = '未能安全新建文件。请检查权限或改选本地文件夹。'

function denyDirectoryWrite(directory, onCleanup) {
  execFileSync('icacls', [directory, '/deny', '*S-1-1-0:(WD,AD,WEA,WA)'], { stdio: 'ignore' })
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    if (fs.existsSync(directory)) {
      execFileSync('icacls', [directory, '/remove:d', '*S-1-1-0'], { stdio: 'ignore' })
    }
  }
  onCleanup(restore)
  return restore
}

export const I1610_SCENARIOS = {
  'i1610-export-readonly-dir': {
    model: false,
    requires: { platform: 'win32' },
    setup: seedStageSample,
    run: async ({ app, page, roots, shoot, onCleanup }) => {
      const txtTarget = path.join(roots.projects, 'i1610-readonly-txt')
      const writableTarget = path.join(roots.projects, 'i1610-writable-ok')
      const splitTarget = path.join(roots.projects, 'i1610-readonly-split')
      fs.mkdirSync(txtTarget, { recursive: true })
      fs.mkdirSync(writableTarget, { recursive: true })
      fs.mkdirSync(splitTarget, { recursive: true })
      const restoreTxt = denyDirectoryWrite(txtTarget, onCleanup)
      const restoreSplit = denyDirectoryWrite(splitTarget, onCleanup)
      try {
        await app.evaluate(({ dialog }, targets) => {
          globalThis.__i1610DialogCalls = 0
          dialog.showOpenDialog = async () => {
            const index = globalThis.__i1610DialogCalls
            globalThis.__i1610DialogCalls += 1
            return { canceled: false, filePaths: [targets[Math.min(index, targets.length - 1)]] }
          }
        }, [txtTarget, writableTarget, splitTarget])

        await stage.workMenuButton(page, STAGE_SAMPLE.name).click()
        await page.getByRole('menuitem', { name: '导出…' }).click()
        const dialog = page.getByRole('dialog', { name: '导出项目' })
        await dialog.waitFor({ state: 'visible', timeout: 30_000 })
        const exportButton = dialog.getByRole('button', { name: '选择目录并导出', exact: true })
        const alert = dialog.getByRole('alert')
        const status = dialog.getByRole('status')

        await dialog.getByRole('radio', { name: '纯文本 TXT' }).check()
        await exportButton.click()
        await alert.waitFor({ state: 'visible', timeout: 30_000 })
        const txtAlert = (await alert.innerText()).trim()
        assert.equal(txtAlert, EXPECTED_ALERT)
        assert.doesNotMatch(txtAlert, /外部文件授权操作失败/u)
        assert.deepEqual(fs.readdirSync(txtTarget), [])
        await shoot('i1610-export-readonly-txt')

        await exportButton.click()
        await status.waitFor({ state: 'visible', timeout: 30_000 })
        const writableStatus = (await status.innerText()).trim()
        assert.match(writableStatus, /^已导出到：i1610-writable-ok\//u)
        assert.equal(fs.readdirSync(writableTarget).length, 1)

        await dialog.getByRole('radio', { name: '分章 Markdown' }).check()
        await exportButton.click()
        await alert.waitFor({ state: 'visible', timeout: 30_000 })
        const openDialogCalls = await app.evaluate(() => globalThis.__i1610DialogCalls)
        assert.equal(openDialogCalls, 3)
        const splitMdAlert = (await alert.innerText()).trim()
        assert.equal(splitMdAlert, EXPECTED_ALERT)
        assert.doesNotMatch(splitMdAlert, /外部文件授权操作失败/u)
        assert.deepEqual(fs.readdirSync(splitTarget), [])
        await shoot('i1610-export-readonly-split-md')

        return { txtAlert, writableStatus, splitMdAlert, openDialogCalls }
      } finally {
        restoreTxt()
        restoreSplit()
      }
    },
  },
}
