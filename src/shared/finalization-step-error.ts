import type { StepCopy } from './run-step-names'
import type {
  FinalizedCharacterRejectionReasonKind,
  FinalizedCharacterValidationErrorCode,
} from './finalized-continuity'

type StepRetry = 'prompt' | 'described' | 'never' | { after: string; rerunIfSucceeded?: true }

export const CHAPTER_RESTORED_REPROJECTION_PENDING = 'CHAPTER_RESTORED_REPROJECTION_PENDING'

export const POST_PROCESS_INTERRUPTED = 'POST_PROCESS_INTERRUPTED'
export const POST_PROCESS_STEP_FAILED = 'POST_PROCESS_STEP_FAILED'

export const FINALIZATION_CONTENT_FILTERED = 'FINALIZATION_GENERATION_CONTENT_FILTERED'
export const FINALIZATION_REQUEST_REJECTED = 'FINALIZATION_GENERATION_REQUEST_REJECTED'

const REFRESH_SOURCE_OR_CAST_CHANGED = {
  zh: '角色名单或模型设置刚改过，请点重试按最新内容生成。',
  en: 'The cast or model settings changed during regeneration. Retry to use the latest state.',
  ja: '再生成中に登場人物またはモデル設定が変わりました。再試行すると最新の内容で生成します。',
} as const

const FINALIZATION_STEP_ERRORS = [
  { code: /^FINALIZATION_GENERATION_INCOMPLETE$/, retry: 'prompt',
    zh: '这一步没生成完。', en: 'This step did not finish generating.',
    ja: 'このステップは生成の途中で止まりました。' },
  { code: /^FINALIZATION_GENERATION_(ARTIFACT_REQUIRED|OUTCOME_UNKNOWN|REQUEST_REJECTED)$/, retry: 'prompt',
    zh: '定稿已保存，这一步没拿到结果。', en: 'The chapter is final, but this step got no result.',
    ja: '定稿は保存済みですが、このステップの結果を受け取れませんでした。',
    refresh: {
      zh: '这一步没拿到结果，请重试。',
      en: 'This step received no result. Retry.',
      ja: 'このステップの結果を受け取れませんでした。再試行してください。',
    } },
  { code: /^FINALIZATION_GENERATION_RESULT_UNUSABLE$/, retry: 'prompt',
    zh: 'AI 返回的内容不能用。', en: 'The AI’s reply could not be used.',
    ja: 'AI の応答を使えませんでした。' },
  { code: /^FINALIZATION_GENERATION_CONTENT_FILTERED$/, retry: 'described',
    zh: '内容被模型服务拦截。请给「定稿后处理」换模型再重试。',
    en: 'The model service blocked this content. Change the model for After finalizing, then retry.',
    ja: 'モデルサービスが内容をブロックしました。「定稿後処理」のモデルを変えてから再試行してください。' },
  { code: /^GENERATION_FINALIZATION_RECOVERY_UNAVAILABLE$/, retry: 'prompt',
    zh: '旧记录不能用了，这一步没有生成。', en: 'The old record can’t be used, so this step did not run.',
    ja: '以前の記録を使えないため、このステップは生成していません。' },
  { code: /^GENERATION_DISPATCH_BLOCKED$/, retry: 'prompt',
    zh: '上一次请求还没结束，这一步没有生成。', en: 'The last request is still running, so this step did not run.',
    ja: '前回のリクエストが終わっていないため、このステップは生成していません。' },
  { code: /^GENERATION_REASONING_LIMIT_EXCEEDED$/, retry: 'never',
    zh: '本次生成因思考超限停止。调低或关闭思考后，打开已有重开稿，或重新打开本章修改，再定稿。',
    en: 'Generation stopped at the reasoning limit. Lower the reasoning level or turn it off. Open the existing reopened draft or reopen this chapter for editing, then finalize it again.',
    ja: '思考が上限に達したため、今回の生成は停止しました。思考レベルを下げるか、思考をオフにしてください。開き直した原稿があればそれを開き、なければこの章を開き直して、もう一度定稿してください。',
    refresh: {
      zh: '本次生成因思考超限停止。可调低或关闭思考后重试。',
      en: 'Generation stopped at the reasoning limit. Try again with reasoning set lower or turned off.',
      ja: '思考が上限に達したため、今回の生成は停止しました。思考レベルを下げるか、思考をオフにして再試行してください。',
    } },
  { code: /^GENERATION_CONTEXT_LENGTH_EXCEEDED$/, retry: 'never',
    zh: '内容太长。请给「定稿后处理」换上下文更长的模型，再重新定稿。',
    en: 'The text is too long; retrying won’t help. Choose a model with a longer context for After finalizing, then finalize again.',
    ja: '内容が長すぎるため、再試行しても変わりません。「定稿後処理」を、より長い入力に対応するモデルに変えてから定稿し直してください。',
    refresh: {
      zh: '内容太长，请为「定稿后处理」换长上下文模型再重试。',
      en: 'The text is too long. Choose a longer-context model for After finalizing, then retry.',
      ja: '内容が長すぎます。「定稿後処理」をより長い入力に対応するモデルに変えて再試行してください。',
    } },
  { code: /^GENERATION_PROVIDER_NO_BALANCE$/, retry: 'described',
    zh: '定稿已保存。余额或额度不足，请充值或换密钥后重试。',
    en: 'The chapter is final. Balance or quota is too low. Top up or change API keys, then retry.',
    ja: '定稿は保存済みです。残高または利用枠が足りません。チャージするか、別の API Key で再試行してください。',
    refresh: {
      zh: '余额或额度不足，请充值或换密钥后重试。',
      en: 'Balance or quota is too low. Top up or change API keys, then retry.',
      ja: '残高または利用枠が足りません。チャージするか、別の API Key で再試行してください。',
    } },
  { code: /^GENERATION_PROVIDER_AUTH_FAILED$/, retry: 'described',
    zh: '定稿已保存。API Key 无效或没余额，请查设置再重试。',
    en: 'The chapter is final. The API key is invalid or the account is out of credit. Check Settings, then retry.',
    ja: '定稿は保存済みです。API Key が無効か、残高が足りません。設定で確認してから再試行してください。',
    refresh: {
      zh: 'API Key 无效或没余额，请查设置再重试。',
      en: 'The API key is invalid or out of credit. Check Settings, then retry.',
      ja: 'API Key が無効か残高不足です。設定を確認してから再試行してください。',
    } },
  { code: /^(ROOT_BUDGET_EXHAUSTED|USAGE_EXCEEDED_RESERVATION)$/, retry: 'never',
    zh: '这次的请求额度用完了，重试没用。请重新定稿。',
    en: 'This run’s request limit is used up; retrying won’t help. Finalize the chapter again.',
    ja: '今回のリクエスト枠を使い切ったため、再試行しても変わりません。定稿し直してください。',
    refresh: {
      zh: '本次重算请求次数已达上限，请重试或换模型。',
      en: 'This regeneration reached its request limit. Retry or change the model.',
      ja: '今回の再生成はリクエスト上限に達しました。再試行するかモデルを変えてください。',
    } },
  { code: /^(FINALIZATION_GENERATION_SOURCE_CHANGED|GENERATION_FINALIZATION_SOURCE_CHANGED|GENERATION_SOURCE_CHANGED|GENERATION_SOURCE_CHANGED_MODEL|GENERATION_MODEL_CHANGED)$/, retry: 'never',
    zh: '定稿或模型设置改过，请重新定稿本章。', en: 'The final text or model settings changed. Finalize this chapter again.',
    ja: '定稿かモデル設定が変わりました。この章を定稿し直してください。',
    refresh: REFRESH_SOURCE_OR_CAST_CHANGED },
  { code: /^SOURCE_DRAFT_CHANGED$/, retry: 'never',
    zh: '草稿刚有新保存，已暂停自动定稿，请核对后再定稿。',
    en: 'The draft was just saved. Auto-finalization paused; check the latest draft before finalizing.',
    ja: '草稿が新たに保存されたため、自動定稿を停止しました。最新の草稿を確認してから定稿してください。' },
  { code: /^GENERATION_STORAGE_FAILED$/, retry: 'never',
    zh: '记录没存下来。请检查磁盘空间，再重新定稿本章。',
    en: 'The record was not saved. Check disk space, then finalize this chapter again.',
    ja: '記録を保存できませんでした。ディスクの空きを確認し、この章を定稿し直してください。',
    refresh: {
      zh: '记录没存下来，请检查磁盘空间后重试。',
      en: 'The record was not saved. Check disk space, then retry.',
      ja: '記録を保存できませんでした。ディスクの空きを確認してから再試行してください。',
    } },
  { code: /^GENERATION_FINALIZATION_ARTIFACT_INVALID$/, retry: 'never',
    zh: '旧记录不能用了，请重新定稿本章。', en: 'The old record can’t be used. Finalize this chapter again.',
    ja: '以前の記録を使えません。この章を定稿し直してください。',
    refresh: {
      zh: '上次重算记录不可用，请重试。',
      en: 'The previous regeneration record cannot be used. Retry.',
      ja: '前回の再生成の記録を使えません。再試行してください。',
    } },
  { code: /^FINALIZED_CHARACTER_SOURCE_CONFLICT$/, retry: 'described',
    zh: '定稿已保存，角色状态没更新。请重试，不行就到角色名单改。',
    en: 'The chapter is final, but character states were not updated. Retry, or edit them on the Cast page.',
    ja: '定稿は保存済みですが、人物の状態は未更新です。再試行するか、「登場人物一覧」で編集してください。',
    refresh: {
      zh: '角色状态没更新，请重试，不行就到角色名单改。',
      en: 'Character states were not updated. Retry, or edit them on the Cast page.',
      ja: '人物の状態は更新されませんでした。再試行するか「登場人物一覧」で編集してください。',
    } },
  { code: /^FINALIZED_CHARACTER_IDENTITY_REQUIRED$/, retry: 'described',
    zh: '定稿已保存，角色名对不上。请重试，或给「定稿后处理」换模型。',
    en: 'The chapter is final, but the AI’s characters don’t match the cast. Retry, or change the model for After finalizing.',
    ja: '定稿は保存済みですが、AI の返した人物が登場人物一覧と一致しません。再試行するか、「定稿後処理」のモデルを変えてください。',
    refresh: {
      zh: '角色名与名单对不上，请重试或给「定稿后处理」换模型。',
      en: 'The AI’s characters don’t match the cast. Retry, or change the model for After finalizing.',
      ja: 'AI の人物が登場人物一覧と一致しません。再試行するか「定稿後処理」のモデルを変えてください。',
    } },
  { code: /^FINALIZED_CHARACTER_UPDATES_INVALID$/, retry: 'described',
    zh: '定稿已保存，返回格式不完整。请重试或换「定稿后处理」模型。',
    en: 'The chapter is final, but the AI reply format was incomplete. Retry, or change the model for After finalizing.',
    ja: '定稿は保存済みですが、応答の形式が不完全でした。再試行するか、「定稿後処理」のモデルを変えてください。',
    refresh: { zh: '返回内容格式不完整，请重试或换「定稿后处理」模型。', en: 'The AI reply format was incomplete. Retry, or change the model for After finalizing.', ja: '応答の形式が不完全でした。再試行するか、「定稿後処理」のモデルを変えてください。' } },
  { code: /^FINALIZED_CHARACTER_UPDATE_INVALID$/, retry: 'described',
    zh: '定稿已保存，部分更新缺状态。请重试或换「定稿后处理」模型。',
    en: 'The chapter is final, but some character updates lacked state details. Retry, or change the model for After finalizing.',
    ja: '定稿は保存済みですが、一部の人物更新に状態がありませんでした。再試行するか、「定稿後処理」のモデルを変えてください。',
    refresh: { zh: '部分角色更新缺少状态，请重试或换「定稿后处理」模型。', en: 'Some character updates lacked state details. Retry, or change the model for After finalizing.', ja: '一部の人物更新に状態がありませんでした。再試行するか、「定稿後処理」のモデルを変えてください。' } },
  { code: /^FINALIZED_CHARACTER_EVIDENCE_MISSING$/, retry: 'described',
    zh: '定稿已保存，未提供正文依据。请重试或换「定稿后处理」模型。',
    en: 'The chapter is final, but the AI omitted supporting quotes from the text. Retry, or change the model for After finalizing.',
    ja: '定稿は保存済みですが、AI が本文の根拠を示しませんでした。再試行するか、「定稿後処理」のモデルを変えてください。',
    refresh: { zh: '模型未提供正文依据，请重试或换「定稿后处理」模型。', en: 'The AI omitted supporting quotes from the text. Retry, or change the model for After finalizing.', ja: 'AI が本文の根拠を示しませんでした。再試行するか、「定稿後処理」のモデルを変えてください。' } },
  { code: /^FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE$/, retry: 'described',
    zh: '定稿已保存，依据找不到或重复。请重试或换「定稿后处理」模型。',
    en: 'The chapter is final, but a quoted passage was missing or appeared multiple times. Retry, or change the model for After finalizing.',
    ja: '定稿は保存済みですが、引用した本文が見つからないか複数箇所に一致しました。再試行するか、「定稿後処理」のモデルを変えてください。',
    refresh: { zh: '引用的依据找不到或重复，请重试或换「定稿后处理」模型。', en: 'A quoted passage was missing or appeared multiple times. Retry, or change the model for After finalizing.', ja: '引用した本文が見つからないか複数箇所に一致しました。再試行するか、「定稿後処理」のモデルを変えてください。' } },
  { code: /^FINALIZED_CHARACTER_EVIDENCE_INVALID$/, retry: 'described',
    zh: '定稿已保存，正文依据对不上。请重试或换「定稿后处理」模型。',
    en: 'The chapter is final, but a quoted passage did not match the text. Retry, or change the model for After finalizing.',
    ja: '定稿は保存済みですが、引用した本文が原文と一致しませんでした。再試行するか、「定稿後処理」のモデルを変えてください。',
    refresh: { zh: '引用的正文依据对不上，请重试或换「定稿后处理」模型。', en: 'A quoted passage did not match the text. Retry, or change the model for After finalizing.', ja: '引用した本文が原文と一致しませんでした。再試行するか、「定稿後処理」のモデルを変えてください。' } },
  { code: /^FINALIZED_CHARACTER_FIELD_INVALID$/, retry: 'described',
    zh: '定稿已保存，状态物品格式不符。请重试或换「定稿后处理」模型。',
    en: 'The chapter is final, but some state or item fields had an invalid format. Retry, or change the model for After finalizing.',
    ja: '定稿は保存済みですが、一部の状態や持ち物の形式が要件に合いませんでした。再試行するか、「定稿後処理」のモデルを変えてください。',
    refresh: { zh: '状态栏或物品格式不符，请重试或换「定稿后处理」模型。', en: 'Some state or item fields had an invalid format. Retry, or change the model for After finalizing.', ja: '一部の状態や持ち物の形式が要件に合いませんでした。再試行するか、「定稿後処理」のモデルを変えてください。' } },
  { code: /^FINALIZED_CHARACTER_DUPLICATE_ID$/, retry: 'described',
    zh: '定稿已保存，同一角色记录重复。请重试或换「定稿后处理」模型。',
    en: 'The chapter is final, but the AI returned duplicate updates for a character. Retry, or change the model for After finalizing.',
    ja: '定稿は保存済みですが、同じ人物の更新が重複していました。再試行するか、「定稿後処理」のモデルを変えてください。',
    refresh: { zh: '同一角色返回了重复记录，请重试或换「定稿后处理」模型。', en: 'The AI returned duplicate updates for a character. Retry, or change the model for After finalizing.', ja: '同じ人物の更新が重複していました。再試行するか、「定稿後処理」のモデルを変えてください。' } },
  { code: /^FINALIZED_CHARACTER_FIELD_CONFLICT$/, retry: 'never',
    zh: '定稿已保存。角色状态中途变过，没有覆盖，请到角色名单改。',
    en: 'The chapter is final. This character’s state changed in the meantime, so it was kept. Update it on the Cast page.',
    ja: '定稿は保存済みです。途中で変わった人物の状態は上書きしていません。「登場人物一覧」で変更してください。',
    refresh: {
      zh: '角色状态中途变过，没有覆盖，请到角色名单改。',
      en: 'This character’s state changed in the meantime and was kept. Update it on the Cast page.',
      ja: '途中で変わった人物の状態は上書きしていません。「登場人物一覧」で変更してください。',
    } },
  { code: /^CONTINUITY_GENERATION_STALE$/, retry: 'described',
    zh: '定稿已保存，前序章节或要点变过，请重试以同步更新。',
    en: 'The chapter is final, but earlier chapters or plot notes changed. Retry to sync.',
    ja: '定稿は保存済みですが、前の章または要点が変わりました。再試行して同期してください。',
    refresh: {
      zh: '前序章节或剧情要点已变化，请先更新章节剧情要点后再重试。',
      en: 'Earlier chapters or plot notes changed. Update Chapter plot notes first, then retry.',
      ja: '前の章またはプロット要点が変わりました。先に章のプロット要点を更新してから再試行してください。',
    } },
  { code: /^(GENERATION_FINALIZATION_IDENTITY_CHANGED|FINALIZED_CHARACTER_CONTEXT_CHANGED)$/, retry: 'never',
    zh: '定稿已保存，这一步没写入，别的章变了。请重新定稿本章。',
    en: 'The chapter is final, but this step was not saved because another chapter changed. Finalize this chapter again.',
    ja: '定稿は保存済みですが、別の章が変わったため、このステップは保存していません。この章を定稿し直してください。',
    refresh: REFRESH_SOURCE_OR_CAST_CHANGED },
  { code: /^FINALIZED_CHARACTER_ID_RETIRED$/, retry: 'never',
    zh: '定稿已保存，这一步没写入，有角色被删了。请重新定稿本章。',
    en: 'The chapter is final, but this step was not saved because one of its characters was deleted. Finalize this chapter again.',
    ja: '定稿は保存済みですが、登場人物が削除されたため、このステップは保存していません。この章を定稿し直してください。',
    refresh: {
      zh: '有角色刚被移出名单，请点重试按最新名单生成。',
      en: 'A character was removed from the cast. Retry to regenerate with the latest cast.',
      ja: '登場人物が一覧から外れました。再試行すると最新の一覧で生成します。',
    } },
  { code: /^GENERATION_FINALIZATION_NOTES_CHANGED$/, retry: 'described',
    zh: '章节要点中途变过，已保留。重试会换成新的，请先复制。',
    en: 'The chapter notes changed in the meantime and were kept. Retrying replaces them, so copy them first.',
    ja: '途中で変わった章の要点は残っています。再試行すると置き換わるため、先にコピーしてください。' },
  { code: /^KNOWLEDGE_BASE_VOLUME_UNSUPPORTED$/, retry: 'described',
    zh: '已定稿。退出书童，把作品移到 NTFS/APFS 盘后重试。',
    en: 'The chapter is final, but this drive can’t hold the knowledge base. Quit Pagekin, move the book to an NTFS or APFS drive, then open it from there and retry.',
    ja: '定稿は保存済みですが、このドライブではナレッジベースを使えません。アプリを終了し、作品を NTFS か APFS のドライブに移し、開き直してから再試行してください。' },
  { code: /^GENERATION_FINALIZATION_PREDECESSOR_REQUIRED$/, retry: { after: 'chapter_notes', rerunIfSucceeded: true },
    zh: '需要先完成「章节剧情要点」。', en: 'Chapter plot notes must finish first.',
    ja: '先に「章のプロット要点」を完了してください。' },
  { code: /^FINALIZATION_REPLACED_KNOWLEDGE_IMPORT_REQUIRED$/, retry: { after: 'kb_import' },
    zh: '请先完成「导入知识库」。旧版本先留着。',
    en: 'Finish Import into knowledge base first. The old version is kept for now.',
    ja: '先に「ナレッジベースに取り込む」を完了してください。旧版は残してあります。' },
  { code: /^FINALIZATION_REPLACED_KNOWLEDGE_EDITED$/, retry: 'never',
    zh: '知识库里的旧版本可能改过，没有删，写作时仍会查到。',
    en: 'The old version in the knowledge base may have been edited, so it was kept. Writing may still find it.',
    ja: 'ナレッジベースの旧版は編集された可能性があるため残しました。執筆時に検索されることがあります。' },
  { code: /^FINALIZATION_REPLACED_KNOWLEDGE_NOT_REMOVED$/, retry: 'described',
    zh: '知识库里的旧版本没删掉，请稍后重试。',
    en: 'The old version in the knowledge base was not removed. Retry later.',
    ja: 'ナレッジベースの旧版を削除できませんでした。しばらくしてから再試行してください。' },
  { code: /^FINALIZATION_REPLACED_MANUSCRIPT_PUBLICATION_REQUIRED$/, retry: 'described',
    zh: '请先重新写入本章的正文文件，再重试。旧文件还在。',
    en: 'Write this chapter’s manuscript file again, then retry. The old file is still there.',
    ja: 'この章の本文ファイルを書き直してから再試行してください。旧ファイルは残っています。' },
  { code: /^FINALIZATION_REPLACED_MANUSCRIPT_KEPT(?::.*)?$/su, retry: 'described',
    zh: '旧文件{names}改过，没有删。不要了就自己删掉再重试。',
    en: 'The old file {names} was edited, so it was kept. Delete it yourself if you don’t need it, then retry.',
    enMany: 'The old files {names} were edited, so they were kept. Delete them yourself if you don’t need them, then retry.',
    ja: '旧ファイル{names}は編集されたため残しました。不要なら削除してから再試行してください。' },
  { code: /^FINALIZATION_REPLACED_MANUSCRIPT_BUSY(?::.*)?$/su, retry: 'described',
    zh: '旧文件{names}正被占用或只读，没删掉。请处理后重试。',
    en: 'The old file {names} is in use or read-only and was not deleted. Fix that, then retry.',
    enMany: 'The old files {names} are in use or read-only and were not deleted. Fix that, then retry.',
    ja: '旧ファイル{names}は使用中か読み取り専用のため削除できませんでした。解除してから再試行してください。' },
  { code: /^FINALIZATION_REPLACED_CLEANUP_PENDING$/, retry: 'described',
    zh: '旧定稿还没清理，请重试。改过的内容会留着。',
    en: 'The old final version is not cleaned up yet. Retry; anything you edited is kept.',
    ja: '旧版の定稿がまだ片付いていません。再試行してください。編集した内容は残ります。' },
  { code: /^POST_PROCESS_INTERRUPTED$/, retry: 'described',
    zh: '这一步中途停了，请重试。', en: 'This step stopped partway. Retry it.',
    ja: 'このステップは途中で止まりました。再試行してください。' },
  { code: /^CHAPTER_RESTORED_REPROJECTION_PENDING$/, retry: 'described',
    zh: '这一章恢复后还没进知识库，请重试。',
    en: 'This restored chapter is not in the knowledge base yet. Retry to add it.',
    ja: '復元した章がまだナレッジベースにありません。再試行してください。' },
] as const

const IPC_PREFIX = /^Error invoking remote method '[^']+': Error: /u

const entryOf = (error: string) => FINALIZATION_STEP_ERRORS.find(item => item.code.test(error.replace(IPC_PREFIX, '')))
const retryOf = (error: string | undefined): StepRetry => (error && entryOf(error)?.retry) || 'prompt'

export function finalizationStepErrorCode(message: string): string | undefined {
  return entryOf(message) ? message.replace(IPC_PREFIX, '') : undefined
}

function detailNames(error: string): string[] {
  const detail = /^[A-Z][A-Z0-9_]*:(\[.*\])$/su.exec(error.replace(IPC_PREFIX, ''))?.[1]
  if (!detail) return []
  try {
    const parsed: unknown = JSON.parse(detail)
    return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === 'string') : []
  } catch {
    return []
  }
}

function formatStepEntry(entry: (typeof FINALIZATION_STEP_ERRORS)[number], error: string): { zh: string; en: string; ja: string } {
  const names = detailNames(error)
  const prompt = entry.retry === 'prompt'
  const enBase = names.length > 1 && 'enMany' in entry ? entry.enMany : entry.en
  return {
    zh: entry.zh.replace('{names}', () => names.map(name => `「${name}」`).join('、')) + (prompt ? '请重试。' : ''),
    en: enBase.replace('{names}', () => names.map(name => `“${name}”`).join(', ')) + (prompt ? ' Try again.' : ''),
    ja: entry.ja.replace('{names}', () => names.map(name => `「${name}」`).join('、')) + (prompt ? '再試行してください。' : ''),
  }
}

export function describeFinalizationStepError(error: string, text: (zhCNText: string, enUSText: string, jaJPText: string) => string): string | undefined {
  const entry = entryOf(error)
  if (!entry) return undefined
  const copy = formatStepEntry(entry, error)
  return text(copy.zh, copy.en, copy.ja)
}

export function findFinalizationRefreshOverride(error: string) {
  const entry = entryOf(error)
  if (!entry || 'enMany' in entry) return undefined
  if ('refresh' in entry) return entry.refresh
  if (entry.retry === 'prompt') {
    return {
      zh: `${entry.zh}请重试。` as const,
      en: `${entry.en} Try again.` as const,
      ja: `${entry.ja}再試行してください。` as const,
    }
  }
  return { zh: entry.zh, en: entry.en, ja: entry.ja }
}

export function describeFinalizationRefreshError(
  error: string,
  text: (zhCNText: string, enUSText: string, jaJPText: string) => string,
): string | undefined {
  const copy = findFinalizationRefreshOverride(error)
  return copy ? text(copy.zh, copy.en, copy.ja) : describeFinalizationStepError(error, text)
}

const FINALIZE_POST_PROCESS_STEP_KEYS = ['kb_import', 'chapter_notes', 'character_cards', 'remove_replaced_knowledge', 'remove_replaced_manuscripts'] as const
export type FinalizePostProcessStepKey = typeof FINALIZE_POST_PROCESS_STEP_KEYS[number]
export const REGENERABLE_FINALIZATION_STEP_KEYS = ['chapter_notes', 'character_cards'] as const
export type RegenerableFinalizationStepKey = typeof REGENERABLE_FINALIZATION_STEP_KEYS[number]
const CURRENT_STEPS: ReadonlySet<string> = new Set(FINALIZE_POST_PROCESS_STEP_KEYS)
const REGENERABLE_STEPS: ReadonlySet<string> = new Set(REGENERABLE_FINALIZATION_STEP_KEYS)

export function isRegenerableFinalizationStep(key: string): key is RegenerableFinalizationStepKey {
  return REGENERABLE_STEPS.has(key)
}

export type ReplacedFinalCleanupStepKey = Extract<FinalizePostProcessStepKey, `remove_replaced_${string}`>

export const FINALIZE_POST_PROCESS_STEP_NAMES: Readonly<Record<FinalizePostProcessStepKey, StepCopy>> = {
  kb_import: ['导入知识库', 'Import into knowledge base', 'ナレッジベースに取り込む'],
  chapter_notes: ['章节剧情要点', 'Chapter plot notes', '章のプロット要点'],
  character_cards: ['角色状态更新', 'Update character state', 'キャラクターの状態を更新'],
  remove_replaced_knowledge: ['删除旧版本的知识库文档', 'Remove the replaced version from the knowledge base', '置き換えられた版をナレッジベースから削除'],
  remove_replaced_manuscripts: ['删除旧版本的正文文件', "Delete the replaced version's manuscript file", '置き換えられた版の原稿ファイルを削除'],
}

export function planFinalizationRetry(steps: Readonly<Record<string, { ok: boolean; error?: string }>>): { rows: ReadonlyMap<string, readonly string[]>; card: readonly string[]; retired: ReadonlySet<string> } {
  const entries = Object.entries(steps)
  const retired = new Set(entries.map(([key]) => key).filter(key => !CURRENT_STEPS.has(key)))
  const succeeded = new Set(entries.filter(([, step]) => step.ok).map(([key]) => key))
  const unfinished = entries.filter(([key, step]) => !step.ok && !retired.has(key)).map(([key, step]) => ({ key, retry: retryOf(step.error) }))
  const direct = new Set(unfinished.filter(step => step.retry === 'prompt' || step.retry === 'described').map(step => step.key))
  const pick = (ready: (key: string) => boolean) => unfinished
    .filter(step => direct.has(step.key) || typeof step.retry === 'object' && ready(step.retry.after))
    .map(step => step.key)
  const withSucceededPredecessors = (keys: readonly string[]) => {
    const rerun = unfinished.flatMap(step => keys.includes(step.key) && typeof step.retry === 'object' && step.retry.rerunIfSucceeded && succeeded.has(step.retry.after) ? [step.retry.after] : [])
    return entries.map(([key]) => key).filter(key => keys.includes(key) || rerun.includes(key))
  }
  return { rows: new Map(pick(key => succeeded.has(key)).map(key => [key, withSucceededPredecessors([key])])), card: withSucceededPredecessors(pick(key => succeeded.has(key) || direct.has(key))), retired }
}

export interface FinalizedCharacterRejectionSummary {
  code: FinalizedCharacterValidationErrorCode
  reasonKind?: FinalizedCharacterRejectionReasonKind
  chapterNumber?: number
  characterName?: string
  field?: string
}

const REJECTION_REASON_COPY: Readonly<Record<FinalizedCharacterRejectionReasonKind, readonly [string, string, string]>> = {
  'updates-invalid': ['返回内容格式不完整，未读出角色更新', 'The reply format was incomplete and no character updates could be parsed', '応答の形式が不完全で人物更新を読み取れませんでした'],
  'update-invalid': ['角色更新缺少状态内容', 'The character update lacked state details', '人物更新に状態の内容がありませんでした'],
  'evidence-missing': ['模型未提供对应的正文依据', 'No supporting quote from the chapter text was provided', '本文の根拠が示されていませんでした'],
  'no-exact-match': ['引用的正文依据在原文中找不到', 'The quoted passage was not found in the chapter text', '引用した根拠が本文に見つかりませんでした'],
  'multiple-exact-matches': ['引用的正文依据在原文中出现多处', 'The quoted passage appeared multiple times in the chapter text', '引用した根拠が本文の複数箇所に一致しました'],
  'offset-mismatch': ['引用的正文依据与原文对不上', 'The quoted passage did not match the chapter text', '引用した根拠が原文と一致しませんでした'],
  'separator-forbidden': ['关键物品名称中混入了多个物品或禁止分隔符', 'A key item name combined multiple items or used a forbidden separator', '持ち物名に複数の項目または使用できない区切り記号が含まれています'],
  'field-invalid': ['部分角色状态栏或物品格式不合要求', 'Some character state or item fields had an invalid format', '一部の状態または持ち物の形式が要件に合いませんでした'],
  'identity-required': ['角色名与角色名单对不上', 'The character could not be matched to the cast', '人物が登場人物一覧と一致しませんでした'],
  'duplicate-id': ['同一角色返回了冲突的重复更新记录', 'Conflicting duplicate updates were returned for the same character', '同じ人物に対して矛盾する重複更新が返されました'],
}

const DEFAULT_REASON_BY_CODE: Readonly<Record<FinalizedCharacterValidationErrorCode, FinalizedCharacterRejectionReasonKind>> = {
  FINALIZED_CHARACTER_UPDATES_INVALID: 'updates-invalid', FINALIZED_CHARACTER_UPDATE_INVALID: 'update-invalid',
  FINALIZED_CHARACTER_EVIDENCE_MISSING: 'evidence-missing', FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE: 'no-exact-match',
  FINALIZED_CHARACTER_EVIDENCE_INVALID: 'offset-mismatch', FINALIZED_CHARACTER_FIELD_INVALID: 'field-invalid',
  FINALIZED_CHARACTER_IDENTITY_REQUIRED: 'identity-required', FINALIZED_CHARACTER_DUPLICATE_ID: 'duplicate-id',
}

export function describeFinalizedCharacterRejectionReason(
  code: FinalizedCharacterValidationErrorCode, reasonKind: FinalizedCharacterRejectionReasonKind | undefined,
  text: (zhCNText: string, enUSText: string, jaJPText: string) => string,
): string {
  const [zhCopy, enCopy, jaCopy] = REJECTION_REASON_COPY[reasonKind ?? DEFAULT_REASON_BY_CODE[code]]
  return text(zhCopy, enCopy, jaCopy)
}

export function describeFinalizedCharacterRejection(
  summary: FinalizedCharacterRejectionSummary, text: (zhCNText: string, enUSText: string, jaJPText: string) => string,
): string {
  const reason = describeFinalizedCharacterRejectionReason(summary.code, summary.reasonKind, text)
  const chapter = summary.chapterNumber, name = summary.characterName?.trim()
  if (chapter !== undefined && name) return text(`第 ${chapter} 章 · ${name}：${reason}`, `Chapter ${chapter} · ${name}: ${reason}`, `第 ${chapter} 章・${name}：${reason}`)
  if (chapter !== undefined) return text(`第 ${chapter} 章：${reason}`, `Chapter ${chapter}: ${reason}`, `第 ${chapter} 章：${reason}`)
  return name ? text(`${name}：${reason}`, `${name}: ${reason}`, `${name}：${reason}`) : reason
}

const MANUAL_ONLY_RETRY_CODES: ReadonlySet<string> = new Set([
  'GENERATION_PROVIDER_AUTH_FAILED',
  'GENERATION_PROVIDER_NO_BALANCE',
  'GENERATION_MODEL_REQUIRED',
  FINALIZATION_CONTENT_FILTERED,
  FINALIZATION_REQUEST_REJECTED,
  'KNOWLEDGE_BASE_VOLUME_UNSUPPORTED',
  'FINALIZATION_GENERATION_ARTIFACT_REQUIRED',
  'FINALIZATION_GENERATION_OUTCOME_UNKNOWN',
  ...Object.keys(DEFAULT_REASON_BY_CODE),
])

export function canAutomaticallyRetryFinalizationStep(
  error: string,
  stepKey?: string,
  completedSteps: Readonly<Record<string, { ok: boolean; error?: string }>> = {},
): boolean {
  const normalized = error.replace(IPC_PREFIX, '')
  if (MANUAL_ONLY_RETRY_CODES.has(normalized)) return false
  const targetStepKey = stepKey && CURRENT_STEPS.has(stepKey) ? stepKey : 'chapter_notes'
  const planned = planFinalizationRetry({
    ...completedSteps,
    [targetStepKey]: { ok: false, error: normalized },
  }).rows.get(targetStepKey)
  return planned?.length === 1 && planned[0] === targetStepKey
}
