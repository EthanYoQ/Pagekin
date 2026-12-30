import { describe, expect, it } from 'vitest'
import { assertCheckpointDbMirrorCurrent, synopsisFactsFingerprint } from '../../shared/plot-outline-checkpoint'
import { describeFinalizationRefreshError, describeFinalizationStepError, planFinalizationRetry } from '../../shared/finalization-step-error'
import { appErrorMessage, authorError } from '../app-errors'
import { translate } from '../core'
import { shown } from './shown-locale'

const LOCALES = ['zh-CN', 'en-US', 'ja-JP'] as const

describe('报错改短后，影响作者判断的信息三种语言都在', () => {
  it.each([
    ['zh-CN', /手动改过.*盖掉.*先复制/u],
    ['en-US', /edited by hand.*replaces your edits.*copy them first/u],
    ['ja-JP', /手動で変更.*置き換わる.*先にコピー/u],
  ] as const)('大纲手动改过、不能接着写：%s 提醒重来会盖掉，要先复制', (locale, expected) => {
    const partial = { synopsis_result: '## 第1章：雨夜\n正文', synopsis_covered_to: 1, synopsis_range: { from: 1, to: 1 }, synopsis_db_hash: synopsisFactsFingerprint(['原来的大纲']) }
    expect(() => assertCheckpointDbMirrorCurrent(partial, '改过的大纲', 'zh-CN', 3, note => authorError(shown(locale), { note }))).toThrow(expected)
  })

  it('上次没保存的内容坏了：日文说以后的修改留的是未保存的副本，不说会自动保存', () => {
    const text = translate('ja-JP', 'error.unsavedEditsDamaged')
    expect(text).toContain('未保存のコピー')
    expect(text).not.toContain('保存されます')
  })

  it.each([
    ['zh-CN', '本次生成因思考超限停止。可调低或关闭思考后重试。'],
    ['en-US', 'Generation stopped at the reasoning limit. Try again with reasoning set lower or turned off.'],
    ['ja-JP', '思考が上限に達したため、今回の生成は停止しました。思考レベルを下げるか、思考をオフにして再試行してください。'],
  ] as const)('旧思考上限回执区分普通生成、定稿与重算的后续操作：%s', (locale, expected) => {
    const code = 'GENERATION_REASONING_LIMIT_EXCEEDED'
    expect(appErrorMessage(shown(locale), new Error(code))).toBe(expected)
    const text = (zh: string, en: string, ja: string) => ({ 'zh-CN': zh, 'en-US': en, 'ja-JP': ja })[locale]
    expect(describeFinalizationStepError(code, text)).toMatch({
      'zh-CN': /调低或关闭思考.*打开已有重开稿.*重新打开本章修改.*定稿/u,
      'en-US': /lower.*off.*open the existing reopened draft.*reopen this chapter for editing.*finalize/iu,
      'ja-JP': /思考レベルを下げるか.*オフ.*開き直した原稿.*なければ.*この章を開き直し.*定稿/u,
    }[locale])
    expect(describeFinalizationRefreshError(code, text)).toBe(expected)
  })

  it('旧思考上限不开放定稿步骤或整卡的重试', () => {
    const plan = planFinalizationRetry({ chapter_notes: { ok: false, error: 'GENERATION_REASONING_LIMIT_EXCEEDED' } })
    expect(plan.rows.has('chapter_notes')).toBe(false)
    expect(plan.card).toEqual([])
  })

  it.each(LOCALES)('磁盘放不了知识库：%s 的定稿步骤说明写明退出书童、移到哪里、再重试', locale => {
    const text = describeFinalizationStepError('KNOWLEDGE_BASE_VOLUME_UNSUPPORTED', (zh, en, ja) => ({ 'zh-CN': zh, 'en-US': en, 'ja-JP': ja })[locale])
    expect(text).toMatch({ 'zh-CN': /退出书童.*NTFS\/APFS.*重试/u, 'en-US': /Quit Pagekin.*NTFS or APFS.*retry/u, 'ja-JP': /アプリを終了.*NTFS か APFS.*再試行/u }[locale])
  })

  it.each([
    ['zh-CN', /没有保存.*知识库.*重新生成/u],
    ['en-US', /Not saved.*knowledge base.*Generate again/u],
    ['ja-JP', /保存されていません.*ナレッジベース.*もう一度生成/u],
  ] as const)('知识库资料在生成途中变了：%s 说明没保存、是知识库变了、要重新生成', (locale, expected) => {
    const raw = "Error invoking remote method 'project-session:invoke': Error: GENERATION_KNOWLEDGE_SOURCE_STALE"
    expect(appErrorMessage(shown(locale), new Error(raw))).toMatch(expected)
  })

  it.each([
    ['error.chapterReopenVersionInvalid', 'ja-JP', 'バージョン履歴'],
    ['error.chapterDeleteKnowledgeNotRemoved', 'ja-JP', '片付けを再試行'],
    ['error.knowledgeVolumeUnsupported', 'zh-CN', '退出书童'],
    ['error.fileHelperUnavailable', 'zh-CN', '重装书童'],
    ['error.finalizedCharacterIdentityMismatch', 'zh-CN', '对不上名单'],
    ['error.portableAssetUnsafe', 'zh-CN', '作品文件夹'],
    ['error.writingSkillUrlGithubOnly', 'zh-CN', '粘贴 GitHub'],
    ['error.writingSkillUrlGithubOnly', 'en-US', 'Paste a GitHub URL'],
    ['error.writingSkillUrlGithubOnly', 'ja-JP', 'GitHub のアドレスを貼り付け'],
  ] as const)('%s（%s）写明「%s」', (key, locale, phrase) => {
    expect(translate(locale, key)).toContain(phrase)
  })
})
