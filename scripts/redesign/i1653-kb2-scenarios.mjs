import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { FAKE_MODEL } from './fake-model.mjs'
import { trackOpenedSession, uiSession } from './opened-session.mjs'
import * as refs from './pages/refs.mjs'
import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'
import { countUnits, STAGE_SAMPLE, stageChapterTitle } from './stage-sample.mjs'

const EMBEDDING_MODEL = Object.freeze({
  ...FAKE_MODEL,
  id: 'i1653-kb2-embedding',
  name: '驱动检索模型',
  modelName: 'text-embedding-3-small',
  purposes: ['embedding'],
})

const OLD_COPY_CONTENT = '旧版手改批注：三号灯塔下藏着祖父留下的铜钥匙。'
const CONFLICT_DOC_ID = 'conflict-final-3'

async function assertNoticeFrameless(page) {
  const styles = await page.locator('.stage-kb .pi-notice').evaluateAll(nodes => nodes.map(node => {
    const computed = getComputedStyle(node)
    return {
      borderTop: computed.borderTopWidth,
      borderBottom: computed.borderBottomWidth,
      borderLeft: computed.borderLeftWidth,
      borderRight: computed.borderRightWidth,
      background: computed.backgroundColor,
    }
  }))
  assert.ok(styles.length > 0, '应存在可见的页内 Notice')
  for (const style of styles) {
    assert.deepEqual(style, {
      borderTop: '0px',
      borderBottom: '0px',
      borderLeft: '0px',
      borderRight: '0px',
      background: 'rgba(0, 0, 0, 0)',
    }, `Notice 不得套底色或框线：${JSON.stringify(style)}`)
  }
  return styles
}

async function measureOverflow(page) {
  return page.evaluate(() => ({
    page: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
    kb: (() => {
      const node = document.querySelector('.stage-kb')
      return node ? Math.max(0, node.scrollWidth - node.clientWidth) : 0
    })(),
  }))
}

async function assertDialogWithinViewport(page) {
  const rect = await page.locator('[role="dialog"]').evaluate(node => {
    const box = node.getBoundingClientRect()
    return {
      left: box.left,
      top: box.top,
      right: box.right,
      bottom: box.bottom,
      width: box.width,
      height: box.height,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    }
  })
  assert.ok(rect.width > 0 && rect.height > 0, `弹窗尺寸应非零：${JSON.stringify(rect)}`)
  assert.ok(rect.left >= 0 && rect.top >= 0 && rect.right <= rect.innerWidth + 1 && rect.bottom <= rect.innerHeight + 1,
    `弹窗不应超出视口：${JSON.stringify(rect)}`)
  return rect
}

export const I1653_KB2_SCENARIOS = {
  'i1653-kb2-conflict-resolve': {
    model: true,
    setup: context => seedStageSample(context, {
      landOnChapter3: false,
      totalChapters: 6,
      beforeReload: async ({ page, invoke, path: projectPath, session }) => {
        await trackOpenedSession(context.app)
        const finalized = await invoke(page, 'db:draft-import-finalized-batch', {
          operationId: randomUUID(),
          chapters: [3, 4].map(number => {
            const content = STAGE_SAMPLE.drafts[number].text
            return { chapterNumber: number, title: stageChapterTitle(number), content, wordCount: countUnits(content) }
          }),
        }, projectPath, session)
        assert.equal(finalized.success, true, finalized.failure?.code)
        assert.equal((await invoke(page, 'llm:save-model', EMBEDDING_MODEL)).success, true)
        assert.equal((await invoke(page, 'llm:set-default-embedding-model', EMBEDDING_MODEL.id)).success, true)

        const importedMaterial = await invoke(
          page,
          'kb:import-planning-text',
          '北堤灯塔建于三十年前，退潮时能看见旧礁石上的刻痕。',
          '灯塔笔记.txt',
          projectPath,
          session,
        )
        assert.equal(importedMaterial.success, true, importedMaterial.error)

        const ch4Content = STAGE_SAMPLE.drafts[4].text
        const ch4Imported = await invoke(page, 'kb:import-text', ch4Content, `第4章 ${stageChapterTitle(4)}.txt`, projectPath, session)
        assert.equal(ch4Imported.success, true, ch4Imported.error)
        const ch4Draft = await invoke(page, 'db:draft-get-finalized', 4, projectPath, session)
        assert.equal((await invoke(page, 'db:finalization-link-knowledge-document', ch4Draft.id, ch4Imported.docId, projectPath, session)).success, true)

        const ch3Draft = await invoke(page, 'db:draft-get-finalized', 3, projectPath, session)
        assert.equal((await invoke(page, 'db:finalization-link-knowledge-document', ch3Draft.id, CONFLICT_DOC_ID, projectPath, session)).success, true)
        const copiesDir = path.join(projectPath, '.ai-novel', 'knowledge-copies')
        fs.mkdirSync(copiesDir, { recursive: true })
        const copyPath = path.join(copiesDir, `${createHash('sha256').update(CONFLICT_DOC_ID, 'utf8').digest('hex')}.json`)
        fs.writeFileSync(copyPath, JSON.stringify({
          content: OLD_COPY_CONTENT,
          edited: true,
          indexedHash: '',
          indexDirty: true,
        }), 'utf8')

        const rebuilt = await invoke(page, 'kb:backfill-vectors', projectPath, session)
        assert.equal(rebuilt.success, true, rebuilt.error)
        const status = await invoke(page, 'kb:get-vector-rebuild-status', projectPath, session)
        assert.deepEqual([status.embeddingConfigured, status.vectorlessCount], [true, 0], '初始状态下已有资料无缺语义分片')
      },
    }),
    run: async context => {
      const { app, page, invoke, shoot } = context
      const session = await uiSession(app)
      const missingBefore = await invoke(page, 'kb:missing-final-chapters', session.projectPath, session)
      assert.equal(missingBefore.length, 1, `应有 1 章冲突定稿：${JSON.stringify(missingBefore)}`)
      assert.equal(missingBefore[0].status, 'conflict')
      assert.equal(missingBefore[0].chapterNumber, 3)

      await refs.open(page, 'knowledge')
      await page.getByText('部分定稿无法自动恢复检索').waitFor({ state: 'visible', timeout: 15_000 })
      const viewBtn = page.getByRole('button', { name: '查看第 3 章旧副本', exact: true })
      await viewBtn.waitFor({ state: 'visible', timeout: 10_000 })
      const noticeStyles = await assertNoticeFrameless(page)

      await viewBtn.click()
      const dialog = refs.dialog(page)
      await dialog.waitFor({ state: 'visible', timeout: 10_000 })
      await dialog.getByText(/可将这份旧副本另存到「创作资料」书架/).waitFor({ state: 'visible', timeout: 10_000 })
      const copyArea = dialog.getByRole('textbox', { name: '旧副本全文' })
      assert.equal(await copyArea.inputValue(), OLD_COPY_CONTENT)
      const syncBtn = dialog.getByRole('button', { name: '另存为创作资料并覆盖同步', exact: true })
      await syncBtn.waitFor({ state: 'visible', timeout: 10_000 })

      const dialogRect1440 = await assertDialogWithinViewport(page)
      const overflowDialog1440 = await measureOverflow(page)
      assert.equal(overflowDialog1440.page, 0)
      assert.equal(overflowDialog1440.kb, 0)
      await shoot('i1653-kb2-dialog-1440')

      await page.setViewportSize({ width: 1280, height: 900 })
      await page.waitForFunction(() => window.innerWidth === 1280)
      const dialogRect1280 = await assertDialogWithinViewport(page)
      const overflowDialog1280 = await measureOverflow(page)
      const overflow1280 = Math.max(overflowDialog1280.page, overflowDialog1280.kb)
      assert.equal(overflow1280, 0, `1280 宽下不应横向溢出：${JSON.stringify(overflowDialog1280)}`)
      await shoot('i1653-kb2-dialog-1280')

      await page.setViewportSize({ width: 1440, height: 900 })
      await page.waitForFunction(() => window.innerWidth === 1440)

      await syncBtn.click()
      await dialog.waitFor({ state: 'hidden', timeout: 15_000 })
      await page.getByText('部分定稿无法自动恢复检索').waitFor({ state: 'hidden', timeout: 15_000 })

      await page.getByRole('radio', { name: '创作资料 2' }).waitFor({ state: 'visible', timeout: 15_000 })
      await page.getByRole('radio', { name: '定稿章节 2' }).waitFor({ state: 'visible', timeout: 15_000 })
      await page.getByRole('button', { name: '第3章旧副本备份', exact: true }).waitFor({ state: 'visible', timeout: 10_000 })

      const resolvedToast = stage.toastStack(page).locator(stage.LIVE_TOAST).filter({
        hasText: '已将旧副本另存为「第3章旧副本备份.txt」，并完成第 3 章定稿同步。',
      })
      await resolvedToast.waitFor({ state: 'visible', timeout: 15_000 })
      const toastBackfill = resolvedToast.getByRole('button', { name: '补全语义索引', exact: true })
      await toastBackfill.waitFor({ state: 'visible', timeout: 10_000 })

      const missingAfter = await invoke(page, 'kb:missing-final-chapters', session.projectPath, session)
      assert.deepEqual(missingAfter, [], `同步后冲突告警应清零：${JSON.stringify(missingAfter)}`)

      const chapterKeyword = STAGE_SAMPLE.drafts[3].text.replace(/\s+/g, '').slice(0, 6)
      let backupHits
      let chapterHits
      assert.equal((await invoke(page, 'llm:set-default-embedding-model', null)).success, true)
      try {
        backupHits = await invoke(page, 'kb:search', '铜钥匙', 5, session.projectPath, session)
        chapterHits = await invoke(page, 'kb:search', chapterKeyword, 5, session.projectPath, session)
      } finally {
        assert.equal((await invoke(page, 'llm:set-default-embedding-model', EMBEDDING_MODEL.id)).success, true)
      }
      assert.ok(backupHits.some(hit => hit.role === 'author-material' && hit.fileName === '第3章旧副本备份.txt' && hit.text.includes('铜钥匙')),
        `创作资料书架应可按字词检索到备份旧副本：${JSON.stringify(backupHits)}`)
      assert.ok(chapterHits.some(hit => hit.role === 'finalized-chapter' && hit.docId === CONFLICT_DOC_ID && hit.text.includes(chapterKeyword)),
        `定稿章节字词检索应命中已恢复的第 3 章文档（docId=${CONFLICT_DOC_ID}，关键词=${chapterKeyword}）：${JSON.stringify(chapterHits)}`)

      const overflowResolved1440 = await measureOverflow(page)
      assert.equal(overflowResolved1440.page, 0)
      assert.equal(overflowResolved1440.kb, 0)
      await shoot('i1653-kb2-resolved-1440')

      await toastBackfill.click()
      await stage.toastStack(page).locator(stage.LIVE_TOAST).filter({ hasText: '检索已重建' }).waitFor({ state: 'visible', timeout: 20_000 })
      const statusAfterBackfill = await invoke(page, 'kb:get-vector-rebuild-status', session.projectPath, session)
      assert.equal(statusAfterBackfill.vectorlessCount, 0, `补全后缺语义分片应清零：${JSON.stringify(statusAfterBackfill)}`)

      return {
        noticeStylesCount: noticeStyles.length,
        dialogRect1440,
        dialogRect1280,
        overflow1280,
        overflowDialog1440,
        overflowResolved1440,
        missingAfterCount: missingAfter.length,
        backupHitCount: backupHits.length,
        chapterHitCount: chapterHits.length,
        vectorlessAfterBackfill: statusAfterBackfill.vectorlessCount,
      }
    },
  },
}
