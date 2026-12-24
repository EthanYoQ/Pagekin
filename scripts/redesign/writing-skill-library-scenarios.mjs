import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'

import * as stage from './pages/stage.mjs'
import { contrastFailures, seedStageSample } from './scenarios.mjs'
import { crushedText, resize } from './visual-scenarios.mjs'

const SKILL_CONTRAST = [
  ['.skill-dropzone', 4.5],
  ['.pi-seg-item[aria-pressed="true"]', 4.5],
  ['.skill-viewer-pre', 4.5],
  ['.skill-editor-textarea', 4.5],
]

function expectedByteBudget(markdown) {
  const bytes = Buffer.byteLength(markdown, 'utf8')
  if (bytes < 1024) return `${bytes} B / 64 KiB`
  if (bytes === 65536) return '64.0 KiB / 64 KiB'
  if (bytes > 65536) return `${Math.max(64.1, Math.ceil((bytes / 1024) * 10) / 10).toFixed(1)} KiB / 64 KiB`
  return `${Math.min(63.9, Math.round((bytes / 1024) * 10) / 10).toFixed(1)} KiB / 64 KiB`
}

async function dispatchRealFileDrop(page, targetSelector, filePath) {
  await page.evaluate(() => {
    const existing = document.getElementById('__drive-skill-drop-input')
    existing?.remove()
    const input = document.createElement('input')
    input.type = 'file'
    input.id = '__drive-skill-drop-input'
    input.style.position = 'fixed'
    input.style.left = '-9999px'
    document.body.append(input)
  })
  const input = page.locator('#__drive-skill-drop-input')
  await input.setInputFiles(filePath)
  await page.evaluate((selector) => {
    const fileInput = document.getElementById('__drive-skill-drop-input')
    const file = fileInput?.files?.[0]
    fileInput?.remove()
    if (!file) throw new Error('Missing real File from setInputFiles')
    const transfer = new DataTransfer()
    transfer.items.add(file)
    const zone = document.querySelector(selector)
    if (!zone) throw new Error(`Missing dropzone ${selector}`)
    zone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }))
    zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
  }, targetSelector)
}

export const WRITING_SKILL_LIBRARY_SCENARIOS = {
  'writing-skill-library': {
    model: false,
    setup: seedStageSample,
    run: async ({ page, roots, shoot }) => {
      await stage.openSettings(page)
      await stage.showSettingsPage(page, '写作 Skills')

      const library = page.getByRole('region', { name: 'Skill 库' })
      await library.waitFor({ state: 'visible' })
      await library.getByText('AI 写作痕迹审阅', { exact: true }).waitFor({ state: 'visible' })

      const initialViewButtons = await library.getByRole('button', { name: /^查看 / }).count()
      assert.equal(initialViewButtons, 8, '初始应包含全部 8 个内置写作 Skill')

      await page.getByLabel('AI 审稿 Skill').selectOption('builtin:ai-trace-review')
      await page.getByLabel('修稿与定稿前润色 Skill').selectOption('builtin:natural-prose-refinement')
      await library.getByText('启用阶段: AI 审稿', { exact: true }).waitFor({ state: 'visible' })
      await library.getByText('启用阶段: 修稿与定稿前润色', { exact: true }).waitFor({ state: 'visible' })

      const droppedFilePath = path.join(roots.temp, '金庸古风对白.md')
      fs.writeFileSync(
        droppedFilePath,
        [
          '---',
          '名称：金庸武侠：古风对白',
          '简介：以人物行止、停顿与潜台词推进江湖交锋，忌现代口头禅。',
          '语言：中文',
          '阶段：章节正文',
          '版本：1.2.0',
          '---',
          '',
          '人物过招与对白须扣紧身份地位与当下利害，少做直白心理旁白。',
        ].join('\n'),
        'utf8',
      )

      await dispatchRealFileDrop(page, '[data-testid="skill-dropzone"]', droppedFilePath)
      const candidateCard = page.getByRole('group', { name: '待安装的 Skill' })
      await candidateCard.waitFor({ state: 'visible' })
      await candidateCard.getByText('金庸武侠：古风对白', { exact: true }).waitFor({ state: 'visible' })
      await candidateCard.getByRole('button', { name: '当前作品', exact: true }).click()
      assert.equal(
        await candidateCard.getByRole('button', { name: '当前作品', exact: true }).getAttribute('aria-pressed'),
        'true',
      )
      await shoot('writing-skill-library-upload')

      await candidateCard.getByRole('button', { name: '确认安装', exact: true }).click()
      const confirmDialog = page.getByRole('dialog')
      await confirmDialog.waitFor({ state: 'visible' })
      assert.match(await confirmDialog.innerText(), /当前作品（随项目存档携带）/)
      await confirmDialog.getByRole('button', { name: '确认', exact: true }).click()
      await candidateCard.waitFor({ state: 'detached' })

      await page.getByLabel('章节正文 Skill').selectOption('project:金庸武侠-古风对白')
      await library.getByText('启用阶段: 章节正文', { exact: true }).waitFor({ state: 'visible' })
      assert.equal(await library.getByRole('button', { name: /^查看 / }).count(), 9)

      const traceCardSize = await library
        .getByRole('button', { name: '查看 AI 写作痕迹审阅', exact: true })
        .locator('xpath=..')
        .evaluate((card) => {
          const match = (card.textContent ?? '').match(/大小:\s*([0-9.]+\s*(?:B|KiB))/)
          return match ? match[1] : ''
        })
      assert.ok(traceCardSize, '库卡片应显示 AI 写作痕迹审阅大小')

      await library.getByRole('button', { name: '查看 AI 写作痕迹审阅', exact: true }).click()
      const viewer = page.getByRole('dialog')
      await viewer.waitFor({ state: 'visible' })
      const viewerText = await viewer.innerText()
      assert.ok(viewerText.includes(`大小: ${traceCardSize}`), `查看弹窗大小应与卡片一致（${traceCardSize}）`)
      assert.ok(viewerText.includes('机械重复') && viewerText.includes('情绪直说'), '查看弹窗展示完整 8 类反 AI 痕迹正文')
      assert.deepEqual(await contrastFailures(page, SKILL_CONTRAST), [], '查看弹窗对比度应满足纸墨标准')
      await shoot('writing-skill-library-viewer')

      await viewer.getByRole('button', { name: '复制并编辑…', exact: true }).click()
      const editor = page.getByRole('dialog')
      await editor.waitFor({ state: 'visible' })
      const textarea = editor.getByLabel('SKILL.md 内容')
      await textarea.waitFor({ state: 'visible' })
      const editorMarkdown = await textarea.inputValue()
      assert.ok(editorMarkdown.includes('AI 写作痕迹审阅（自定义）'), '派生编辑器自动生成不重名自定义名称')
      assert.ok(editorMarkdown.includes('language: "zh-CN"'), '派生内置 Skill 按实际单语正文写入 language: "zh-CN"')
      await editor.getByText('语言: zh-CN', { exact: true }).waitFor({ state: 'visible' })
      const expectedCounter = expectedByteBudget(editorMarkdown)
      await editor.getByText(expectedCounter, { exact: true }).waitFor({ state: 'visible' })
      assert.deepEqual(await contrastFailures(page, SKILL_CONTRAST), [], '在线编辑弹窗对比度应满足纸墨标准')
      await shoot('writing-skill-library-editor')

      await editor.getByRole('button', { name: '保存 Skill', exact: true }).click()
      await editor.waitFor({ state: 'detached' })
      await library.getByText('AI 写作痕迹审阅（自定义）', { exact: true }).waitFor({ state: 'visible' })
      const finalCardCount = await library.getByRole('button', { name: /^查看 / }).count()
      assert.equal(finalCardCount, 10, '保存派生 Skill 后库列表应包含 8 个内置 + 1 个用户 + 1 个项目 Skill')

      const projectCard = library.getByRole('button', { name: '删除 金庸武侠：古风对白', exact: true }).locator('xpath=..')
      await projectCard.scrollIntoViewIfNeeded()
      const projectCardText = await projectCard.innerText()
      assert.ok(projectCardText.includes('大小: 87 B') && projectCardText.includes('启用阶段: 章节正文'))
      await shoot('writing-skill-library-cards')

      await resize(page, 683, 512)
      await page.waitForTimeout(250)
      const narrowOverflow = await page.evaluate(() => {
        const body = document.querySelector('.stage-set-body')
        return body ? body.scrollWidth - body.clientWidth : 0
      })
      assert.equal(narrowOverflow, 0, '683 窄视口下写作 Skills 页无横向溢出')
      assert.deepEqual(await crushedText(page), [], '683 窄视口下写作 Skills 页无挤压竖排文字')

      await resize(page, 1440, 900)
      await page.waitForTimeout(250)
      await page.getByRole('heading', { name: '当前项目阶段绑定', exact: true }).scrollIntoViewIfNeeded()
      assert.deepEqual(await contrastFailures(page, SKILL_CONTRAST), [], '写作 Skills 主界面对比度应满足纸墨标准')

      return {
        initialBuiltins: initialViewButtons,
        traceCardSize,
        editorByteCounter: expectedCounter,
        finalCardCount,
        narrowOverflow,
      }
    },
  },
}
