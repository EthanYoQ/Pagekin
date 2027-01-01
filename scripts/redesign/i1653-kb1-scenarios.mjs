import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { FAKE_MODEL } from './fake-model.mjs'
import { trackOpenedSession, uiSession } from './opened-session.mjs'
import * as refs from './pages/refs.mjs'
import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'
import { countUnits, STAGE_SAMPLE, stageChapterTitle } from './stage-sample.mjs'

const EMBEDDING_MODEL = Object.freeze({
  ...FAKE_MODEL,
  id: 'i1653-kb1-embedding',
  name: '驱动检索模型',
  modelName: 'text-embedding-3-small',
  purposes: ['embedding'],
})

const MATERIALS = [
  ['灯塔笔记.txt', '北堤灯塔建于三十年前，退潮时能看见旧礁石上的刻痕。'],
  ['潮汐记录.txt', '每逢朔望大潮，雾钟会在子时前响三声。'],
]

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

async function assertNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth - window.innerWidth,
    kb: (() => {
      const node = document.querySelector('.stage-kb')
      return node ? node.scrollWidth - node.clientWidth : 0
    })(),
  }))
  assert.ok(overflow.page <= 0 && overflow.kb <= 0, `知识库页面不应出现横向溢出：${JSON.stringify(overflow)}`)
  return overflow
}

export const I1653_KB1_SCENARIOS = {
  'i1653-kb1-restore-closure': {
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
        for (const [fileName, text] of MATERIALS) {
          const imported = await invoke(page, 'kb:import-planning-text', text, fileName, projectPath, session)
          assert.equal(imported.success, true, imported.error)
        }
        const ch4Content = STAGE_SAMPLE.drafts[4].text
        const ch4Imported = await invoke(page, 'kb:import-text', ch4Content, `第4章 ${stageChapterTitle(4)}.txt`, projectPath, session)
        assert.equal(ch4Imported.success, true, ch4Imported.error)
        const ch4Draft = await invoke(page, 'db:draft-get-finalized', 4, projectPath, session)
        assert.equal((await invoke(page, 'db:finalization-link-knowledge-document', ch4Draft.id, ch4Imported.docId, projectPath, session)).success, true)
        for (const number of [1, 2, 3]) {
          const draft = await invoke(page, 'db:draft-get-finalized', number, projectPath, session)
          assert.equal((await invoke(page, 'db:finalization-link-knowledge-document', draft.id, `missing-final-${number}`, projectPath, session)).success, true)
        }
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
      assert.equal(missingBefore.length, 3, `应有 3 章待恢复定稿：${JSON.stringify(missingBefore)}`)
      const ch2 = missingBefore.find(item => item.chapterNumber === 2)
      assert.ok(ch2, `待恢复定稿中应包含第 2 章：${JSON.stringify(missingBefore)}`)
      const ch2DraftId = ch2.draftId

      await refs.open(page, 'knowledge')
      await page.getByText('有 3 章定稿还查不到').waitFor({ state: 'visible', timeout: 15_000 })
      assert.equal(await page.getByRole('button', { name: '补全语义索引' }).count(), 0)

      await app.evaluate(({ ipcMain }, failingDraftId) => {
        const channel = 'kb:restore-final-chapters'
        const original = ipcMain._invokeHandlers.get(channel)
        ipcMain._invokeHandlers.set(channel, async (event, expectedProjectPath, draftIds, ...rest) => {
          ipcMain._invokeHandlers.set(channel, original)
          const passIds = Array.isArray(draftIds) ? draftIds.filter(id => id !== failingDraftId) : draftIds
          const partial = await original(event, expectedProjectPath, passIds, ...rest)
          return {
            success: false,
            restored: partial.restored,
            restoredDraftIds: partial.restoredDraftIds ?? [],
            failed: [{ draftId: failingDraftId, chapterNumber: 2, error: 'KNOWLEDGE_BASE_UNWRITABLE' }],
            error: 'KNOWLEDGE_BASE_UNWRITABLE',
          }
        })
      }, ch2DraftId)

      await page.getByRole('button', { name: '恢复定稿检索', exact: true }).click()
      const retryCh2 = page.getByRole('button', { name: '重试第 2 章', exact: true })
      await retryCh2.waitFor({ state: 'visible', timeout: 15_000 })
      await page.getByText(/第 2 章恢复失败：/).waitFor({ state: 'visible', timeout: 10_000 })

      const toastBackfill = stage.toastStack(page).locator(stage.LIVE_TOAST).getByRole('button', { name: '补全语义索引', exact: true })
      await toastBackfill.waitFor({ state: 'visible', timeout: 10_000 })
      const sidebarBackfill = page.locator('.stage-kb-search').getByRole('button', { name: '补全语义索引', exact: true })
      await sidebarBackfill.waitFor({ state: 'visible', timeout: 10_000 })
      const sidebarSettings = page.locator('.stage-kb-search').getByRole('button', { name: '模型设置', exact: true })
      await sidebarSettings.waitFor({ state: 'visible', timeout: 10_000 })

      const noticeStyles = await assertNoticeFrameless(page)
      const overflow1440 = await assertNoHorizontalOverflow(page)
      await shoot('i1653-kb1-a1-a2-1440')

      await page.setViewportSize({ width: 1280, height: 900 })
      await page.waitForFunction(() => window.innerWidth === 1280)
      const overflow1280 = await assertNoHorizontalOverflow(page)
      await shoot('i1653-kb1-a1-a2-1280')
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.waitForFunction(() => window.innerWidth === 1440)

      await retryCh2.click()
      await page.getByText('有 1 章定稿还查不到').waitFor({ state: 'hidden', timeout: 15_000 })
      await page.getByRole('radio', { name: '定稿章节 4' }).waitFor({ state: 'visible', timeout: 15_000 })

      const retryToastBackfill = stage.toastStack(page).locator(stage.LIVE_TOAST).getByRole('button', { name: '补全语义索引', exact: true }).last()
      await retryToastBackfill.waitFor({ state: 'visible', timeout: 10_000 })
      await retryToastBackfill.click()
      await stage.toastStack(page).locator(stage.LIVE_TOAST).filter({ hasText: '检索已重建' }).waitFor({ state: 'visible', timeout: 20_000 })
      assert.equal(await stage.toastStack(page).locator(stage.LIVE_TOAST).getByRole('button', { name: '补全语义索引', exact: true }).count(), 0)
      await page.locator('.stage-kb-search').getByText('可以按意思和字词查找。').waitFor({ state: 'visible', timeout: 15_000 })
      const statusAfterBackfill = await invoke(page, 'kb:get-vector-rebuild-status', session.projectPath, session)
      assert.equal(statusAfterBackfill.vectorlessCount, 0, `补全后缺语义分片应清零：${JSON.stringify(statusAfterBackfill)}`)

      await refs.materials(page).getByRole('button', { name: '更多操作', exact: true }).click()
      await refs.menuItem(page, '清空创作资料…').click()
      const confirmDialog = refs.dialog(page)
      await confirmDialog.waitFor({ state: 'visible', timeout: 10_000 })
      await confirmDialog.getByRole('button', { name: '清空创作资料', exact: true }).click()
      await confirmDialog.waitFor({ state: 'hidden', timeout: 10_000 })

      const clearedToast = stage.toastStack(page).locator(stage.LIVE_TOAST).filter({ hasText: '已清空创作资料，已保留 4 篇定稿章节。' })
      await clearedToast.waitFor({ state: 'visible', timeout: 15_000 })
      await page.getByRole('radio', { name: '创作资料 0' }).waitFor({ state: 'visible', timeout: 10_000 })
      const finalShelf = page.getByRole('radio', { name: '定稿章节 4' })
      await finalShelf.waitFor({ state: 'visible', timeout: 10_000 })
      const finalShelfText = (await finalShelf.innerText()).replace(/\s+/g, ' ').trim()
      const overflowAfterClear = await assertNoHorizontalOverflow(page)
      await shoot('i1653-kb1-a3-cleared-1440')

      return {
        noticeStylesCount: noticeStyles.length,
        overflow1440,
        overflow1280,
        overflowAfterClear,
        vectorlessAfterBackfill: statusAfterBackfill.vectorlessCount,
        finalShelfText,
        clearedToastText: (await clearedToast.innerText()).trim(),
      }
    },
  },
}
