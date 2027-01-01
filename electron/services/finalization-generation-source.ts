import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { FinalizedKeyItemSeparatorError } from '../../src/shared/character-key-items-merge'
import { KEY_ITEM_NAME_RULE } from '../../src/shared/key-item-name-rule'
import type { FinalizationGenerationContext, FinalizationGenerationSlot } from '../../src/shared/finalization-generation'
import {
  FinalizedCharacterEvidenceError,
  finalizedCharacterOutputContract,
  finalizedCharacterPromptCards,
  getFinalizedCharacterRejectedUpdates,
  replacedFinalFields,
  type FinalizedCharacterContext,
  type FinalizedCharacterRejectedUpdate,
} from '../../src/shared/finalized-continuity'
import { composePromptSystemRole, type PromptTemplate } from '../../src/services/builtin-prompt-templates'
import { renderPrompt } from '../../src/shared/render-prompt'
import type { GenerationTask } from '../../src/services/generation/generation-harness'
import type { WritingLanguage } from '../../src/shared/writing-language'
import { SummaryRepository } from '../repositories/summary-repository'
import { stripMutableCharacterContext } from '../repositories/character-key-items-replay'
import { canonicalizeAuthorRelations } from '../repositories/finalized-character-state-helpers'
import { textHash, type DurableGenerationRun } from '../repositories/generation-run-repository'
import { inNonceChain, type GenerationClick } from '../repositories/generation-run-index'

const finalizationOperation = (slot: FinalizationGenerationSlot) => slot.stepKey === 'chapter_notes' ? 'finalized-chapter-notes' : 'finalized-character-state'
export function finalizationSlotClick(slot: FinalizationGenerationSlot): (click: GenerationClick) => boolean {
  const operation = finalizationOperation(slot), inChain = inNonceChain(`finalization:${finalizationSlotKey(slot)}`)
  return click => click.operation === operation && inChain(click)
}
export function finalizationSlotKey(slot: FinalizationGenerationSlot): string {
  if (!slot || Object.keys(slot).some(key => !['source', 'stepKey'].includes(key)) || !['chapter_notes', 'character_cards'].includes(slot.stepKey)
    || !slot.source || Object.keys(slot.source).some(key => !['draftId', 'chapterNumber', 'finalizationId', 'contentHash'].includes(key))
    || !Number.isSafeInteger(slot.source.draftId) || slot.source.draftId < 1 || !Number.isSafeInteger(slot.source.chapterNumber) || slot.source.chapterNumber < 1
    || typeof slot.source.finalizationId !== 'string' || !slot.source.finalizationId.trim() || !/^[a-f0-9]{64}$/.test(slot.source.contentHash)) throw new Error('GENERATION_FINALIZATION_SLOT_INVALID')
  return textHash(JSON.stringify([slot.source.draftId, slot.source.finalizationId, slot.source.chapterNumber, slot.source.contentHash, slot.stepKey]))
}
export function finalizationNotesBaseline(db: Database.Database, slot: FinalizationGenerationSlot): FinalizationGenerationContext['notesBaseline'] {
  const blueprint = db.prepare('SELECT notes FROM blueprints WHERE chapter_number=?').get(slot.source.chapterNumber) as { notes: string } | undefined
  const rows = db.prepare('SELECT chapter_number,chapter_notes,continuity_facts,source_finalization_id,source_content_hash,projection_generation FROM summary_snapshots WHERE draft_id=? ORDER BY id').all(slot.source.draftId)
  return { blueprint: { exists: !!blueprint, notes: blueprint?.notes ?? '' }, continuityHash: textHash(JSON.stringify(rows)) }
}
const immutableIdentity = (context: FinalizedCharacterContext, includeAuthorRelations: boolean) => ({
  ...context,
  authorRelations: includeAuthorRelations ? canonicalizeAuthorRelations(context.authorRelations) : undefined,
  authorRelationsRevision: undefined,
  characters: stripMutableCharacterContext(context.characters),
})

export function captureFinalizationGenerationContext(db: Database.Database, slot: FinalizationGenerationSlot, scope: { projectId: string; epoch: string },
  writingLanguage: WritingLanguage, template: PromptTemplate, frozen?: FinalizationGenerationContext, refreshMode = false): FinalizationGenerationContext {
  finalizationSlotKey(slot)
  const effectiveRefresh = frozen?.refreshMode === true || refreshMode
  const identity = effectiveRefresh
    ? SummaryRepository.readActiveFinalizedCharacterContext(slot.source.draftId, frozen?.identity ?? scope, db)
    : SummaryRepository.readFinalizedCharacterContext(slot.source.draftId, frozen?.identity ?? scope, db)
  if (!isDeepStrictEqual(identity.source, slot.source)) throw new Error('GENERATION_FINALIZATION_SOURCE_CHANGED')
  if (frozen && (!isDeepStrictEqual(slot, frozen.slot) || Boolean(frozen.refreshMode) !== effectiveRefresh || !isDeepStrictEqual(immutableIdentity(identity, effectiveRefresh), immutableIdentity(frozen.identity, effectiveRefresh)))) throw new Error('GENERATION_FINALIZATION_IDENTITY_CHANGED')
  const row = db.prepare('SELECT chapter_title FROM finalization_outbox WHERE draft_id=?').get(slot.source.draftId) as { chapter_title: string }
  const blueprint = db.prepare('SELECT characters FROM blueprints WHERE chapter_number=?').get(slot.source.chapterNumber) as { characters: string } | undefined
  return { slot: structuredClone(slot), identity: structuredClone(frozen?.identity ?? identity), chapterTitle: row.chapter_title,
    chapterEntities: JSON.parse(blueprint?.characters ?? '[]'), writingLanguage, template: structuredClone(template),
    notesBaseline: frozen?.notesBaseline ?? finalizationNotesBaseline(db, slot),
    ...(effectiveRefresh ? { refreshMode: true as const } : {}) }
}
export function readFinalizationGenerationContext(run: DurableGenerationRun): FinalizationGenerationContext {
  const manifest = run.binding.sourceManifest, context = manifest.finalizationGenerationContext as FinalizationGenerationContext | undefined
  if (!context || textHash(JSON.stringify(context)) !== manifest.finalizationGenerationContextHash
    || context.refreshMode !== undefined && context.refreshMode !== true
    || finalizationSlotKey(context.slot) !== manifest.finalizationGenerationSlotKey
    || context.identity.projectId !== run.binding.projectId || context.identity.epoch !== manifest.finalizationGenerationOriginEpoch
    || !isDeepStrictEqual(context.slot.source, context.identity.source) || textHash(context.identity.content) !== context.slot.source.contentHash
    || manifest.operation !== finalizationOperation(context.slot)) throw new Error('GENERATION_FINALIZATION_CONTEXT_INVALID')
  return structuredClone(context)
}
export function finalizationGenerationTask(context: FinalizationGenerationContext, originProjectId?: string): GenerationTask {
  const characters = context.slot.stepKey === 'character_cards'
  const contract = finalizedCharacterOutputContract(context.writingLanguage)
  const cards = characters ? finalizedCharacterPromptCards(context.identity, originProjectId)
    : context.identity.characters.map(character => ({ characterId: character.characterId, name: character.displayNameSnapshot, aliases: character.aliases,
      fields: character.fields.map(field => ({ field: field.field, value: field.value, provenance: field.provenance })) }))
  const prompt = renderPrompt(context.template, { chapter_content: context.identity.content, chapter_number: String(context.slot.source.chapterNumber), chapter_title: context.chapterTitle,
    existing_cards_json: JSON.stringify(cards, null, 2) }, context.writingLanguage)
  return { purpose: characters ? 'finalized-character-state' : 'finalized-chapter-notes', reasoningStage: 'extraction', output: characters ? 'structured-data' : 'visible-text',
    messages: [{ role: 'system', content: composePromptSystemRole(context.template, context.writingLanguage) },
      { role: 'user', content: characters ? [prompt, contract, replacedFinalRestatement(context, originProjectId), refreshChapterRestatement(context)].filter(Boolean).join('\n\n') : prompt }] }
}
function refreshChapterRestatement(context: FinalizationGenerationContext): string {
  if (!context.refreshMode) return ''
  return context.writingLanguage === 'en-US'
    ? '[Single-chapter character state regeneration] This run regenerates this finalized chapter\'s character state updates. For every character updated in this chapter\'s prose, include all dynamic fields supported by this chapter\'s prose even when a value matches the existing card; this overrides "list other fields only when the value differs" above. Omit fields that this chapter\'s prose does not support.'
    : '【本章角色状态重新生成】本次重新提取本章定稿的角色状态更新。对本章正文涉及更新的角色，凡本章正文支持的动态状态栏请完整给出当前值，与现有角色卡相同也要列出，这一条优先于上面的「其余字段只在值不同时列出」；本章正文未体现的字段不要返回。'
}
function replacedFinalRestatement(context: FinalizationGenerationContext, originProjectId?: string): string {
  const characters = replacedFinalFields(context.identity, originProjectId)
  if (!characters.length) return ''
  const en = context.writingLanguage === 'en-US'
  return [en
    ? '[This chapter replaced an earlier final: restate these fields] The fields below came from the replaced final of this chapter. Based on the current prose, give each one\'s current value in that character\'s update, even when it is the same as the existing card; this overrides "list other fields only when the value differs" above. Leave a field out only when the current prose no longer supports it.'
    : '【本章替换了旧定稿：逐项重新给出】下面这些字段来自本章被替换的旧定稿。请按现在的正文，在对应角色的 update 里逐项给出当前值，与现有角色卡相同也要列出，这一条优先于上面的「其余字段只在值不同时列出」；只有现在的正文已经不支持的字段才不返回。',
  ...characters.map(character => en
    ? `- ${character.name} (characterId: ${character.characterId}): ${character.fields.join(', ')}`
    : `- ${character.name}（characterId：${character.characterId}）：${character.fields.join('、')}`)].join('\n')
}
function formatRejectedTarget(item: FinalizedCharacterRejectedUpdate, english: boolean): string {
  const base = item.updateIndex >= 0 ? `updates[${item.updateIndex}]` : 'updates'
  const safeName = item.characterName && (!english || !/\p{Script=Han}/u.test(item.characterName)) ? item.characterName : undefined
  const safeId = item.characterId && (!english || !/\p{Script=Han}/u.test(item.characterId)) ? item.characterId : undefined
  const label = [safeName, safeId].filter(Boolean).join(' / ')
  return !label ? base : english ? `${base} (${label})` : `${base}（${label}）`
}

function describeFieldInvalidIssue(fieldPath: string, target: string, item: FinalizedCharacterRejectedUpdate, english: boolean): string {
  const detail = item.detail ?? '', field = item.field ?? ''
  const head = fieldPath === target ? target : english ? `${fieldPath} (${target})` : `${fieldPath}（${target}）`
  const updateRef = item.updateIndex >= 0 ? `updates[${item.updateIndex}]` : 'updates[i]'
  if (detail.startsWith('unsupported state field')) {
    return english
      ? `${head} is not a supported currentState field; currentState only allows location, powerLevel, physicalState, mentalState, keyItems, and recentEvents, and keyItemsDelta must be placed at the top level of ${updateRef}.`
      : `${head}不是受支持的 currentState 字段；currentState 仅支持 location / powerLevel / physicalState / mentalState / keyItems / recentEvents，且 keyItemsDelta 必须放在 ${updateRef} 顶层。`
  }
  if (detail.startsWith('unsupported update field')) {
    return english
      ? `${head} is not a supported top-level update field; remove unsupported extra keys or move the value to a supported field such as currentState.* or keyItemsDelta.`
      : `${head}不是受支持的更新顶层字段，请删除不支持的多余字段或改写至合法键名（如 currentState.* 或 keyItemsDelta）。`
  }
  if (detail.startsWith('conflicting nested and flat')) {
    return english
      ? `${head} conflicts with the top-level field of the same name; keep only one value inside currentState and remove the duplicate top-level field.`
      : `${head}与顶层同名字段取值冲突，请只保留 currentState 内的唯一字段值并删去顶层重复字段。`
  }
  if (detail.startsWith('conflicting character name aliases')) {
    return english ? `${head} has conflicting character name aliases; keep only one accurate name field on this update entry.` : `${head}存在冲突的角色姓名别名，同一更新项请只保留一个准确的 name 字段。`
  }
  if (detail.startsWith('conflicting character identity aliases')) {
    return english ? `${head} has conflicting character identity aliases; keep only one exact characterId from the frozen list on this update entry.` : `${head}存在冲突的角色标识别名，同一更新项请只保留一个准确的 characterId。`
  }
  if (detail.includes('consume numeric detail')) {
    return english
      ? `${head} puts a numeric consumption amount in detail or unit without quantity or delta; move the consumed amount to numeric quantity or delta (with a plain unit if applicable) instead of putting a number in detail or unit.`
      : `${head}在 consume 上将消耗数量写进了 detail 或 unit；请将消耗数值改写至纯数字 quantity 或 delta（可配纯 unit），不要把消耗数量写进 detail 或 unit。`
  }
  if (detail.includes('remove/lose/drop')) {
    return english ? `${head} uses remove/lose/drop with a quantity, delta, or numeric detail; for partial deduction change op to "consume" with numeric quantity/delta (and plain unit if applicable), or for full item removal omit quantity, delta, and numeric detail.` : `${head}在 remove/lose/drop 上附带了数量或数字描述；部分扣减请将 op 改为 "consume" 并填纯数字 quantity/delta（可配纯 unit），整项移除则不要带 quantity、delta 或数字描述。`
  }
  if (detail.includes('unknown field')) {
    return english ? `${head} is an unsupported key on keyItemsDelta; remove unknown fields and use only op, item, detail, quantity, delta, and unit.` : `${head}不是 keyItemsDelta 支持的键，请移除未知字段，仅使用 op / item / detail / quantity / delta / unit。`
  }
  if (field.startsWith('keyItemsDelta') && (field.endsWith('.unit') || detail.includes('unit'))) {
    return english ? `${head} has an invalid unit; use a plain unit without digits, forbidden separators, or unbalanced delimiters (put extra notes in detail).` : `${head}的 unit 不合法，请填写不含数字、禁止分隔符或未闭合括号的纯单位（补充说明放进 detail）。`
  }
  if (field.startsWith('keyItemsDelta') && (field.endsWith('.quantity') || field.endsWith('.delta') || detail.includes('quantity') || detail.includes('delta'))) {
    return english ? `${head} has an invalid numeric quantity or delta; use a valid finite number in range (at most 6 decimal places, positive for acquire) and never leave a blank numeric string.` : `${head}的数值不合法，请为 quantity 或 delta 填写合法纯数字（至多 6 位小数，acquire 须大于 0），不留空数字串。`
  }
  if (field.startsWith('keyItemsDelta')) {
    return english ? `${head} has an invalid keyItemsDelta entry; use a supported op (acquire/consume/update/remove), a non-empty item name, valid numeric quantity/delta without blank strings, and a plain unit.` : `${head}的 keyItemsDelta 不合法，请使用合法 op（acquire/consume/update/remove）、非空 item、合法纯数字 quantity/delta（不留空数字串）与纯单位。`
  }
  if (field === 'updatedAtChapter' || field === 'currentState.updatedAtChapter') {
    return english ? `${head} has a mismatched updatedAtChapter; omit updatedAtChapter or match the current chapter number.` : `${head}的 updatedAtChapter 与本章章号不匹配，请删除该字段或改为本章章号。`
  }
  return english ? `${head} has an invalid format or value; use strings for state fields, valid op/number values for keyItemsDelta, and omit mismatched updatedAtChapter.` : `${head}格式或取值不合法，请将状态栏改为字符串、keyItemsDelta 使用合法 op 与数值，并删除不匹配的 updatedAtChapter。`
}

function describeRejectedIssue(item: FinalizedCharacterRejectedUpdate, english: boolean): string {
  const target = formatRejectedTarget(item, english)
  const safeField = item.field && (!english || !/\p{Script=Han}/u.test(item.field)) ? item.field : undefined
  const fieldPath = item.updateIndex >= 0 && safeField ? `updates[${item.updateIndex}].${safeField}` : target
  switch (item.reasonKind) {
    case 'separator-forbidden': {
      const path = `updates[${item.updateIndex}].keyItemsDelta[${item.itemIndex ?? 0}].item`
      const separator = JSON.stringify(item.separator ?? '')
      return english ? `${path} contains the forbidden separator ${separator}. ${KEY_ITEM_NAME_RULE['en-US']}` : `${path} 含有禁止使用的分隔符 ${separator}。${KEY_ITEM_NAME_RULE['zh-CN']}`
    }
    case 'evidence-missing':
      return english
        ? `updates[${item.updateIndex}].evidence.text: evidence text is missing; copy one verbatim quote from the frozen chapter and omit start/end.`
        : `updates[${item.updateIndex}].evidence.text：缺少原文依据，请从冻结正文逐字复制一句原文并省略 start/end。`
    case 'no-exact-match':
      return english ? `updates[${item.updateIndex}].evidence.text: 0 exact matches.` : `updates[${item.updateIndex}].evidence.text：精确匹配 0 次。`
    case 'multiple-exact-matches':
      return english ? `updates[${item.updateIndex}].evidence.text: at least 2 exact matches.` : `updates[${item.updateIndex}].evidence.text：精确匹配至少 2 次。`
    case 'offset-mismatch':
      return english
        ? `updates[${item.updateIndex}].evidence.text: no verbatim match in the frozen chapter (provided start/end did not match); copy one contiguous verbatim quote from the frozen chapter and omit start/end.`
        : `updates[${item.updateIndex}].evidence.text：原文中找不到逐字匹配（且提供的 start/end 与原文不符），请从冻结正文逐字复制一句连续原文并省略 start/end。`
    case 'updates-invalid':
      return english ? 'The top-level JSON must be an object with an updates array (at most 1000 items).' : '顶层 JSON 必须是包含 updates 数组（不超过 1000 项）的对象。'
    case 'update-invalid':
      return english ? `${target} is missing a valid currentState object (or is not an object); provide currentState or keyItemsDelta.` : `${target} 缺少合法的 currentState 对象（或该项不是对象），请补齐 currentState 或 keyItemsDelta。`
    case 'field-invalid':
      return describeFieldInvalidIssue(fieldPath, target, item, english)
    case 'identity-required':
      return english ? `${target} is missing character identity; provide the exact characterId from the frozen list or name for a new character.` : `${target} 缺少角色标识，现有角色请填冻结名单中的精确 characterId，新人物请填 name。`
    case 'duplicate-id':
      return english
        ? `${target} conflicts with an earlier update for the same characterId; merge all state and key item changes for this character into one consistent update.`
        : `${target} 与同章前项存在冲突的重复 characterId，请将该角色本章的所有状态与物品变化合并为唯一一条更新。`
  }
}

export function buildFinalizationRepairTask(
  initialTask: GenerationTask,
  writingLanguage: WritingLanguage,
  invalidText: string | undefined,
  ordinal: number | string,
  error?: Error,
  refreshMode = false,
): GenerationTask {
  if (error instanceof SyntaxError) {
    const formatNote = writingLanguage === 'en-US'
      ? '[Format problem in the previous response] The previous response was not valid JSON and could not be parsed. Regenerate the complete JSON object according to the requirements above, and do not reuse the previous wording.'
      : '【上次回答的格式问题】上次返回的内容不是合法 JSON，程序无法解析。请按以上要求重新生成完整的 JSON 对象，不要沿用上次的写法。'
    return {
      ...initialTask,
      purpose: `${initialTask.purpose}:repair:${ordinal}`,
      messages: initialTask.messages.map((message, index, all) =>
        index === all.length - 1 ? { ...message, content: `${message.content}\n\n${formatNote}` } : message),
    }
  }
  const english = writingLanguage === 'en-US'
  const rejected: readonly FinalizedCharacterRejectedUpdate[] | undefined = getFinalizedCharacterRejectedUpdates(error)
    ?? (error instanceof FinalizedKeyItemSeparatorError
      ? [{ updateIndex: error.updateIndex, code: 'FINALIZED_CHARACTER_FIELD_INVALID', reasonKind: 'separator-forbidden', itemIndex: error.itemIndex, separator: error.separator, rawSnippet: '' }]
      : error instanceof FinalizedCharacterEvidenceError
        ? [{ updateIndex: error.updateIndex, code: error.code, reasonKind: error.reason === 'missing' ? 'evidence-missing' : error.reason, rawSnippet: '' }]
        : undefined)
  const fieldRetentionEn = refreshMode
    ? 'Keep recentEvents and all dynamic state fields supported by this chapter\'s prose in every update (even when a value matches the existing character card), and remove newCharacters.'
    : 'Keep recentEvents in every update and only the other fields that actually changed, and remove newCharacters.'
  const fieldRetentionZh = refreshMode
    ? '每项保留 recentEvents 以及本章正文支持的全部动态状态栏（与现有角色卡相同时也要保留）；删除 newCharacters。'
    : '每项保留 recentEvents，其余只保留实际变化的字段；删除 newCharacters。'

  let problem: string
  if (rejected && rejected.length > 0) {
    const hasEvidenceMissing = rejected.some(item => item.reasonKind === 'evidence-missing')
    const hasEvidenceSpan = rejected.some(item =>
      item.reasonKind === 'no-exact-match' || item.reasonKind === 'multiple-exact-matches' || item.reasonKind === 'offset-mismatch')
    const parts: string[] = []
    if (hasEvidenceMissing) {
      parts.push(english
        ? `At least one update had no evidence object. Keep the supported updates from the preceding response instead of returning an empty list because evidence was missing. Give every update an evidence.text copied as one contiguous, verbatim span of the frozen chapter, and omit start/end so the program calculates them. For a person who has an existing character card, use that card's characterId rather than a name alone. ${fieldRetentionEn}`
        : `上一份回答的更新项缺少 evidence。请保留上一份回答中有正文支持的更新，不要因缺少 evidence 而返回空列表：每项都必须填写逐字复制的单一连续原文 evidence.text，省略 start/end，由程序计算；现有角色卡中的人物必须填写其 characterId，不能只写 name；${fieldRetentionZh}`)
    }
    if (hasEvidenceSpan) {
      parts.push(english
        ? 'The evidence.text was not one contiguous, verbatim span of the frozen chapter that occurs exactly once, or its start/end did not match. Copy a single contiguous span verbatim; never join sentences across paragraphs or blank lines, and do not alter punctuation or whitespace. Quote only one sentence; do not rewrite recentEvents to fit a quote: it must still state the latest state of this character at the end of the chapter (when later prose corrects, withdraws, or postpones an earlier plan, follow the last correction), and the evidence must be the one sentence that directly supports that latest state; if that sentence appears more than once, extend it with adjacent text into a longer contiguous span that is unique, and omit start/end so the program calculates them.'
        : '上一份回答的 evidence.text 不是冻结正文中单一连续、只出现一次的逐字片段，或 start/end 与正文不符。只能逐字复制一段连续原文；不得跨段落或空行拼接多句，不得删改标点或空白。请只引用一句；不要为了迁就引用而改写 recentEvents：它仍须写本章结束时该角色的最新状态（正文后文更正、撤回或推迟前文安排时，以最后的更正为准），evidence 选直接支持这一最新状态的那一句；若该句在正文中不唯一，扩展为包含相邻文字的更长连续片段。省略 start/end，由程序计算。')
    }
    const maxListedRejections = 25
    for (const item of rejected.slice(0, maxListedRejections)) parts.push(describeRejectedIssue(item, english))
    const omittedCount = Math.max(0, rejected.length - maxListedRejections)
    if (omittedCount > 0) {
      parts.push(english
        ? `(${omittedCount} additional invalid update entries were omitted; validate and fix every remaining invalid entry in the response as well, while keeping the valid character updates.)`
        : `（另有 ${omittedCount} 条未展开的问题项，请一并逐条核对并修正其余所有不合规条目，同时保留已通过校验的角色更新。）`)
    } else if (rejected.some(item => item.updateIndex >= 0)) {
      parts.push(english
        ? 'Keep the other valid character updates from the preceding response; for each listed rejected update, recheck and fix all of its fields (not only the first listed error).'
        : '请保留本轮已通过校验的其余角色更新；对上述每条问题更新，请重新核对并修正该条更新的全部字段（不仅限于列出的首项错误）。')
    }
    problem = parts.join(english ? ' ' : '')
  } else {
    problem = english
      ? 'The preceding response does not satisfy the required JSON structure or exact source evidence.'
      : '上一份回答未满足要求的 JSON 结构或原文证据校验。'
  }
  return invalidText === undefined ? initialTask : {
    ...initialTask,
    purpose: `${initialTask.purpose}:repair:${ordinal}`,
    messages: [
      ...initialTask.messages,
      { role: 'assistant', content: invalidText },
      {
        role: 'user',
        content: english
          ? `${problem} Return a corrected JSON object using only the original frozen source and character IDs. Do not change or invent evidence. Return {"updates":[]} when there is no supported update.`
          : `${problem}请仅依据原始冻结正文和角色 ID 返回修正后的 JSON 对象，不得改写或虚构证据。没有可靠更新时返回 {"updates":[]}。`,
      },
    ],
  }
}
