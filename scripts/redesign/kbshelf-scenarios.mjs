import assert from 'node:assert/strict'

import * as chapterView from './pages/chapter-view.mjs'
import * as refs from './pages/refs.mjs'
import * as runSheet from './pages/run-sheet.mjs'
import * as stage from './pages/stage.mjs'
import { switchInterface } from './err914-scenarios.mjs'
import { inferenceReply, manuscript } from './import-infer-scenarios.mjs'
import { importMaterials, seedRefs } from './refs-scenarios.mjs'
import { STAGE_SAMPLE } from './stage-sample.mjs'

const REFERENCE_CHAPTERS = [[1, '匿名信'], [2, '茶馆']]
const WORDS = {
  'zh-CN': { shelves: '资料书架', labels: ['创作资料 2', '定稿章节 1', '拆书参考 3'],
    uses: ['写作、审稿、修稿时会查这里', '定稿后自动收进来，写后面的章时会查', '拆书得来的参考档案与原文，写作、审稿、修稿都不引用'] },
  'ja-JP': { shelves: '資料の本棚', labels: ['創作資料 2件', '定稿済みの章 1件', '分析した小説 3件'],
    uses: ['執筆・レビュー・改稿時に参照します', '定稿時に自動で追加され、後の章の執筆時に参照します', '小説の分析アーカイブと資料です。執筆・レビュー・改稿には使いません'] },
  'en-US': { shelves: 'Material shelves', labels: ['Planning material 2', 'Final chapters 1', 'Analyzed novels 3'],
    uses: ['Looked up while drafting, reviewing and revising', 'Added when finalized, looked up for later chapters', 'Saved reference archives and texts, never used for drafting, reviewing or revising'] },
}

const shelvesIn = (page, locale) => page.getByRole('radiogroup', { name: WORDS[locale].shelves })
const shelfTexts = async locator => (await locator.allInnerTexts()).map(text => text.replace(/\s+/gu, ' ').trim())
const listed = page => page.locator('.stage-kb-doc').allInnerTexts()

export async function importReferenceNovel({ app, page, roots, fake }) {
  fake.replyReview(inferenceReply)
  const file = manuscript(roots, REFERENCE_CHAPTERS)
  await app.evaluate(({ dialog }, selected) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] }) }, file)
  await stage.openWorkMenuItem(page, STAGE_SAMPLE.name, '小说拆解与仿写…')
  const dialog = page.getByRole('dialog')
  await dialog.getByTestId('import-purpose-reference').click()
  await dialog.getByTestId('import-step-next').click()
  await dialog.getByTestId('reference-modules-option').getByText('设定查阅资料', { exact: true }).click()
  await dialog.getByTestId('import-target-current').click()
  await dialog.getByTestId('import-source-choose').click()
  await dialog.getByRole('button', { name: `开始拆解（${REFERENCE_CHAPTERS.length} 章）`, exact: true, disabled: false }).click()
  await dialog.waitFor({ state: 'hidden' })
  await runSheet.waitUntilOpen(page)
  await runSheet.waitForRunDone(page, 120_000)
}

async function assertNamesFit(page, locale) {
  const fits = await shelvesIn(page, locale).getByRole('radio').evaluateAll(items => items.every(item => item.scrollWidth <= item.clientWidth))
  assert.ok(fits, `${locale} 书架名没有被截断`)
}

async function checkShelves(page, locale) {
  const { labels, uses } = WORDS[locale]
  const buttons = shelvesIn(page, locale).getByRole('radio')
  await shelvesIn(page, locale).getByRole('radio', { name: labels[2] }).waitFor({ state: 'visible', timeout: 30_000 })
  assert.deepEqual(await shelfTexts(buttons), labels)
  const contents = []
  for (const [index, use] of uses.entries()) {
    await buttons.nth(index).click()
    await refs.knowledgeHelp(page).filter({ hasText: use }).waitFor({ state: 'visible' })
    contents.push(await listed(page))
  }
  await assertNamesFit(page, locale)
  return contents
}

export const KBSHELF_SCENARIOS = {
  'kbshelf-three-shelves': { model: true, setup: seedRefs, run: async context => {
    const { page, shoot } = context
    await refs.open(page, 'knowledge')
    await page.getByRole('heading', { name: '知识库里还没有资料' }).waitFor({ state: 'visible' })
    assert.deepEqual(await shelfTexts(shelvesIn(page, 'zh-CN').getByRole('radio')), ['创作资料 0', '定稿章节 0'], '没有拆书参考时不出现这个书架')
    await shoot('kbshelf-empty')

    await stage.openChapter(page, 3)
    await chapterView.finalize(page, 3, { untilReadOnly: false })
    await runSheet.waitForRunDone(page)
    await importMaterials(context)
    await importReferenceNovel(context)
    await refs.open(page, 'knowledge')

    const measured = { 'zh-CN': await checkShelves(page, 'zh-CN') }
    const [materials, chapters, references] = measured['zh-CN']
    assert.deepEqual([...materials].sort(), ['守塔人小传', '沉船名录'])
    assert.equal(chapters.length, 1)
    assert.match(chapters[0], /第\s*3\s*章/u)
    assert.equal(references.length, REFERENCE_CHAPTERS.length + 1)
    await page.locator('.stage-kb-doc:not([data-testid^="kb-reference-archive-"])').first().click()
    await page.getByText('拆书参考 · 只保存要点，不保存原文').waitFor({ state: 'visible' })
    await shoot('kbshelf-references-zh')

    await shelvesIn(page, 'zh-CN').getByRole('radio', { name: WORDS['zh-CN'].labels[1] }).click()
    await page.locator('.stage-kb-doc').first().click()
    await page.getByText('这一章由定稿自动收入').waitFor({ state: 'visible' })
    await shoot('kbshelf-chapters-zh')

    await shelvesIn(page, 'zh-CN').getByRole('radio', { name: WORDS['zh-CN'].labels[0] }).click()
    await refs.materialButton(page, '守塔人小传').click()
    await refs.copyEditor(page).waitFor({ state: 'visible' })
    await shoot('kbshelf-materials-zh')

    for (const locale of ['en-US', 'ja-JP']) {
      await switchInterface(page, locale)
      measured[locale] = await checkShelves(page, locale)
      await shoot(`kbshelf-references-${locale}`)
      await page.setViewportSize({ width: 1280, height: 800 })
      await assertNamesFit(page, locale)
      await shoot(`kbshelf-narrow-${locale}`)
      await page.setViewportSize({ width: 1440, height: 900 })
    }
    return measured
  } },
}
