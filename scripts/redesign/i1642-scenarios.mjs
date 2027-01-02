import assert from 'node:assert/strict'
import { FAKE_MODEL } from './fake-model.mjs'
import { runsStarted, waitRunDone } from './i686-scenarios.mjs'
import { trackOpenedSession, uiSession } from './opened-session.mjs'
import * as architecture from './pages/architecture.mjs'
import * as chapterView from './pages/chapter-view.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'
import { STAGE_SAMPLE, stageChapterTitle } from './stage-sample.mjs'

const CH2_QUOTE = '北堤比地图上画得更长。'

const makeBackupModel = port => Object.freeze({
  ...FAKE_MODEL,
  id: 'i1642-backup-model',
  name: '备用补修模型',
  modelName: 'gpt-5.5-mini',
  baseUrl: `http://127.0.0.1:${port}/v1`,
})

const CH1_QUOTE = '林岚沿着旧港的石阶往下走，潮水刚退，青石上还留着一层薄薄的盐霜。'

async function assertFrameless(locator, label) {
  const style = await locator.evaluate(node => {
    const s = getComputedStyle(node)
    return { top: s.borderTopWidth, bottom: s.borderBottomWidth, left: s.borderLeftWidth, right: s.borderRightWidth, bg: s.backgroundColor }
  })
  assert.deepEqual(style, { top: '0px', bottom: '0px', left: '0px', right: '0px', bg: 'rgba(0, 0, 0, 0)' }, `${label} 不得带框线或底色：${JSON.stringify(style)}`)
  return style
}

async function measureOverflow(page) {
  return page.evaluate(() => {
    const sheet = document.querySelector('aside.pi-sheet')
    return Math.max(
      0,
      document.documentElement.scrollWidth - window.innerWidth,
      sheet ? sheet.scrollWidth - sheet.clientWidth : 0,
    )
  })
}

export const I1642_SCENARIOS = {
  'i1642-character-repairs': {
    model: true,
    setup: context => seedStageSample(context, {
      landOnChapter3: false,
      beforeReload: async ({ page, invoke, path: projectPath, session }) => {
        await trackOpenedSession(context.app)
        const backupModel = makeBackupModel(context.fake.port)
        assert.equal((await invoke(page, 'llm:save-model', backupModel, { deferAutoProbe: true })).success, true)
        const roster = await invoke(page, 'db:character-roster-read', projectPath, session)
        const linLanId = roster.entries.find(entry => entry.name === '林岚')?.characterId
        assert.ok(linLanId, '预置角色林岚应存在')
        context.i1642LinLanId = linLanId
        context.i1642BackupModel = backupModel

        for (const chapterNumber of [1, 2]) {
          const draft = await invoke(page, 'db:draft-get-finalized', chapterNumber, projectPath, session)
          assert.ok(draft?.id, `第 ${chapterNumber} 章定稿应存在`)
          const read = await invoke(page, 'db:continuity-read-source', draft.id, projectPath, session)
          assert.equal(read.status, 'valid')
          const notesBegin = await invoke(page, 'finalization-generation:begin', {
            slot: { source: read.snapshot.source, stepKey: 'chapter_notes' },
            modelId: FAKE_MODEL.id,
          }, session)
          const notesExec = await invoke(page, 'finalization-generation:execute', {
            handle: notesBegin.view.handle,
          }, session)
          const notesArt = notesExec.outcome.receipt.visibleArtifact
          const notesCommit = await invoke(page, 'finalization-generation:commit', {
            handle: notesBegin.view.handle,
            artifact: { artifactId: notesArt.artifactId, revision: notesArt.revision, textHash: notesArt.textHash },
          }, session)
          assert.equal(notesCommit.stepKey, 'chapter_notes')
          const steps = [
            { key: 'kb_import', label: '导入知识库', critical: true },
            { key: 'chapter_notes', label: '章节剧情要点', critical: true },
            { key: 'character_cards', label: '角色状态更新', critical: false },
          ]
          const run = await invoke(page, 'db:post-process-create-run', {
            triggerSourceType: 'chapter_finalize',
            triggerSourceId: String(chapterNumber),
            sourceLabel: `第${chapterNumber}章作者原稿定稿`,
            steps,
            finalizedSource: read.snapshot.source,
          }, projectPath, session)
          assert.equal(run.success, true)
          for (const step of steps) {
            if (chapterNumber === 2 && step.key === 'character_cards') {
              assert.equal((await invoke(page, 'db:post-process-mark-step-failed', run.id, step.key, 'FINALIZED_CHARACTER_EVIDENCE_MISSING', projectPath, session)).success, true)
            } else {
              assert.equal((await invoke(page, 'db:post-process-mark-step-ok', run.id, step.key, projectPath, session)).success, true)
            }
          }
          const repairInput = chapterNumber === 1
            ? {
                finalizationId: read.snapshot.source.finalizationId,
                draftId: draft.id,
                chapterNumber: 1,
                chapterTitle: stageChapterTitle(1),
                kind: 'partial',
                failureCode: 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
                summary: '已更新 1 位角色，另有 1 项待补修',
                failedItems: [{
                  characterName: '守塔人',
                  code: 'FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE',
                  field: 'evidence.text',
                  reason: '引用的正文依据在原文中找不到',
                }],
                appliedCharacterNames: ['林岚'],
                rawExcerpt: '{"updates":[{"name":"守塔人","currentState":{"location":"灯塔下"}}]}',
              }
            : {
                finalizationId: read.snapshot.source.finalizationId,
                draftId: draft.id,
                chapterNumber: 2,
                chapterTitle: stageChapterTitle(2),
                kind: 'circuit-broken',
                failureCode: 'FINALIZED_CHARACTER_EVIDENCE_MISSING',
                summary: '已连续 3 章角色状态提取失败，本章已自动跳过角色提取以节省调用，结束后可在待修清单切换模型补修',
                failedItems: [],
              }
          const recorded = await invoke(page, 'finalization:character-repairs-record', repairInput, session)
          assert.equal(recorded.status, 'open')
        }
      },
    }),
    run: async context => {
      const { app, page, fake, invoke, shoot } = context
      const session = await uiSession(app)
      assert.ok(STAGE_SAMPLE.finalized[1].includes(CH1_QUOTE))
      fake.replyCharacterState(() => JSON.stringify({
        updates: [{
          characterId: context.i1642LinLanId,
          currentState: { location: '旧港石阶', recentEvents: '林岚沿旧港石阶核对灯塔位置' },
          evidence: { text: CH1_QUOTE },
        }],
        relations: [],
      }))

      const capsule = stage.root(page).getByRole('banner').locator('.stage-capsule[data-kind="character-repairs"][data-tone="warn"]')
      await capsule.waitFor({ state: 'visible', timeout: 15_000 })
      const capsuleText = (await capsule.innerText()).replace(/\s+/g, ' ').trim()
      assert.equal(capsuleText, '2 章角色待补修')

      await stage.chapterButton(page, 1).click()
      const postSection = page.locator('.stage-ch-post')
      await postSection.waitFor({ state: 'visible', timeout: 15_000 })
      await page.locator('.stage-ch-post:not([aria-busy="true"])').waitFor({ state: 'visible', timeout: 15_000 })
      const warnStep = postSection.locator('.stage-ch-post-step[data-state="warn"]')
      await warnStep.waitFor({ state: 'visible', timeout: 15_000 })
      const postProcessTitle = (await postSection.locator('.stage-ch-post-title').innerText()).replace(/\s+/g, ' ').trim()
      assert.equal(postProcessTitle, '定稿后处理2 / 3 完成')
      assert.match(await warnStep.innerText(), /部分完成 · 有待修项（1 项）/u)
      await warnStep.locator('details.stage-ch-post-reason summary').click()
      await warnStep.locator('.run-repair-diag-code').waitFor({ state: 'visible' })
      await page.waitForTimeout(150)
      await shoot('i1642-post-process-1440')

      await architecture.open(page)
      await architecture.openCast(page)
      const castNotice = page.locator('.cast-repairs-notice .pi-notice[data-tone="warn"]')
      await castNotice.waitFor({ state: 'visible', timeout: 15_000 })
      const castNoticeStyle = await assertFrameless(castNotice, '角色页待修 Notice')
      assert.match(await castNotice.innerText(), /有 2 章定稿的角色状态尚待补修/u)
      await page.waitForTimeout(200)
      await shoot('i1642-cast-notice-1440')

      await castNotice.getByRole('button', { name: '前往待修清单', exact: true }).click()
      await runSheet.waitUntilOpen(page)
      const card = runSheet.sheet(page).locator('article.run-card[data-state="character-repairs"]')
      await card.waitFor({ state: 'visible', timeout: 15_000 })
      assert.match(await card.locator('.run-card-title').innerText(), /角色状态待补修 · 2 章/u)
      assert.equal(await card.locator('details[open]').count(), 0)
      const overflow1440 = await measureOverflow(page)
      assert.equal(overflow1440, 0)
      await page.waitForTimeout(200)
      await shoot('i1642-run-sheet-1440')

      const firstDetails = card.locator('details.run-repair-details').first()
      await firstDetails.locator('summary').click()
      await firstDetails.locator('.run-repair-diag-code').waitFor({ state: 'visible' })
      assert.match(await firstDetails.innerText(), /FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE/u)
      await page.waitForTimeout(150)
      await shoot('i1642-diagnostics-1440')

      await page.setViewportSize({ width: 1280, height: 900 })
      await page.waitForFunction(() => window.innerWidth === 1280)
      await page.waitForTimeout(200)
      const overflow1280 = await measureOverflow(page)
      assert.equal(overflow1280, 0, `1280 宽下不应横向溢出：${overflow1280}`)
      await shoot('i1642-run-sheet-1280')

      await page.setViewportSize({ width: 1440, height: 900 })
      await page.waitForFunction(() => window.innerWidth === 1440)

      const rosterBefore = await invoke(page, 'db:character-roster-read', context.samplePath, session)
      const linLanBefore = rosterBefore.entries.find(entry => entry.name === '林岚')
      assert.notEqual(linLanBefore?.currentState?.location, '旧港石阶')

      await card.locator('select').selectOption(context.i1642BackupModel.id)
      const chapter1Row = card.locator('.run-repair-item[data-chapter="1"]')
      await chapter1Row.waitFor({ state: 'visible', timeout: 5_000 })
      await chapter1Row.getByRole('button', { name: '补修此章', exact: true }).click()
      await chapter1Row.waitFor({ state: 'detached', timeout: 30_000 })
      assert.equal(await card.locator('.run-repair-item').count(), 1)
      await card.locator('.run-repair-item[data-chapter="2"]').waitFor({ state: 'visible', timeout: 5_000 })
      assert.ok(fake.chats.some(chat => chat.kind === 'character-state' && chat.model === context.i1642BackupModel.modelName), '应使用临时切换的备用模型完成单章补修')

      const rosterAfter = await invoke(page, 'db:character-roster-read', context.samplePath, session)
      const linLanAfter = rosterAfter.entries.find(entry => entry.name === '林岚')
      assert.equal(linLanAfter?.currentState?.location, '旧港石阶')
      assert.equal(linLanAfter?.currentState?.recentEvents, '林岚沿旧港石阶核对灯塔位置')

      await card.locator('.run-repair-item').first().getByRole('button', { name: '标记已处理', exact: true }).click()
      const inlineConfirm = card.locator('.pi-inline-confirm')
      await inlineConfirm.waitFor({ state: 'visible', timeout: 5_000 })
      const inlineConfirmStyle = await assertFrameless(inlineConfirm, '标记已处理 InlineConfirm')
      await page.waitForTimeout(150)
      await shoot('i1642-inline-confirm-1440')
      await inlineConfirm.getByRole('button', { name: '确认已处理', exact: true }).click()

      await card.waitFor({ state: 'detached', timeout: 10_000 })
      await capsule.waitFor({ state: 'detached', timeout: 10_000 })
      await castNotice.waitFor({ state: 'detached', timeout: 10_000 })
      const remainingRepairs = await invoke(page, 'finalization:character-repairs-list', session)
      assert.deepEqual(remainingRepairs, [])
      const ch2Run = await invoke(page, 'db:post-process-get-latest-run', 'chapter_finalize', '2', context.samplePath, session)
      const ch2Steps = await invoke(page, 'db:post-process-get-steps', ch2Run.id, context.samplePath, session)
      assert.equal(ch2Steps.find(step => step.stepKey === 'character_cards')?.ok, true, '第 2 章标记已处理后应同步步骤为已完成以保持日后可重抽')
      await page.waitForTimeout(200)
      await shoot('i1642-cleared-1440')

      assert.ok(STAGE_SAMPLE.finalized[2].includes(CH2_QUOTE))
      fake.replyCharacterState(() => JSON.stringify({
        updates: [{
          characterId: context.i1642LinLanId,
          currentState: { location: '北堤尽头', recentEvents: '林岚沿北堤走到礁石刻痕处' },
          evidence: { text: CH2_QUOTE },
        }],
        relations: [],
      }))
      await stage.stageButton(page, '正文').click()
      await chapterView.open(page, 2)
      await stage.chapterButton(page, 2).and(page.locator('[aria-current="page"]')).waitFor({ state: 'visible', timeout: 15_000 })
      await page.locator('.stage-ch-post:not([aria-busy="true"])').waitFor({ state: 'visible', timeout: 15_000 })
      const regenAttempt = await runsStarted(page)
      await chapterView.more(page, '重新生成角色状态更新…')
      const regenDialog = page.getByRole('dialog', { name: '重新生成角色状态更新？' })
      await regenDialog.waitFor({ state: 'visible', timeout: 10_000 })
      await regenDialog.getByRole('button', { name: '开始重新生成', exact: true }).click()
      await waitRunDone(page, regenAttempt)
      await chapterView.postProcess(page).locator('.stage-ch-post-step[data-refresh]').waitFor({ state: 'detached', timeout: 30_000 })
      const rosterCh2 = await invoke(page, 'db:character-roster-read', context.samplePath, session)
      const linLanCh2 = rosterCh2.entries.find(entry => entry.name === '林岚')
      assert.equal(linLanCh2?.currentState?.location, '北堤尽头', '第 2 章标记已处理后仍可触发重新生成并真实落库')

      return {
        capsuleText,
        postProcessTitle,
        castNoticeStyle,
        inlineConfirmStyle,
        overflow1440,
        overflow1280,
        remainingRepairsCount: remainingRepairs.length,
        repairedWithBackupModel: true,
        repairedLocation: linLanAfter.currentState.location,
        ch2StepSyncedOk: true,
        ch2RegenLocation: linLanCh2.currentState.location,
      }
    },
  },
}
