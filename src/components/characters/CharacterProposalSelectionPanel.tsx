import { TriangleAlert } from 'lucide-react'
import type { LocalizedText } from '../../i18n/core'
import {
  characterProposalItemDecisionStatus,
  directoryProposalChapter,
  type CharacterProposalBatch,
  type CharacterProposalItem,
} from '../../shared/character-proposal'
import { extractProposalAliases, extractProposalStatePreview, type ProposalStatePreview } from '../../shared/character-proposal-state'
import { CHARACTER_STATE_TEXT_FIELDS } from '../../shared/character-roster'
import { CHARACTER_ROLES, getCharacterRoleLabels } from '../../shared/character-role'
import {
  adoptedRelationships,
  chooseMaterialGroup,
  choosePendingMaterialGroups,
  chooseRelationship,
  summarizeMaterialGroups,
  type CharacterProposalChoices,
  type MaterialGroupBatchSummary,
} from '../../services/character-proposal-choices'
import { materialApprovalView, materialCharacterGroups, type MaterialCharacterGroup } from '../../shared/material-character-groups'
import { pluralEn } from '../../shared/plural-en'
import { proposalRelations, sameRelationship } from '../../shared/character-proposal-preview'
import { useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'
import { NativeSelect } from '../ui/NativeSelect'
import {
  formatDifferingFieldsLabel,
  formatExistingMatchClue,
  groupDifferingFields,
  groupExistingMatches,
  identityShortId,
} from './material-group-clues'
import { STATE_FIELD_LABELS } from './use-pending-state-candidates'
import './character-proposal-selection.css'

const editableFields = [
  ['name', '姓名', 'Name', '名前'], ['gender', '性别', 'Gender', '性別'], ['age', '年龄', 'Age', '年齢'],
  ['appearance', '外貌', 'Appearance', '外見'], ['personality', '性格', 'Personality', '性格'],
  ['background', '背景', 'Background', '背景'], ['abilities', '能力', 'Abilities', '能力'],
  ['motivation', '动机', 'Motivation', '動機'], ['arc', '弧光', 'Arc', 'キャラクターアーク'], ['notes', '备注', 'Notes', 'メモ'],
] as const

function parseMaterialSourceId(sourceId: string): { documentId?: string; passage: string } {
  const separator = sourceId.indexOf(':')
  if (separator <= 0) return { passage: sourceId }
  const documentId = sourceId.slice(0, separator)
  const passage = sourceId.slice(separator + 1)
  return passage ? { documentId, passage } : { documentId, passage: sourceId }
}

function multiDocumentNames(batch: CharacterProposalBatch): Set<string> {
  if (batch.source.kind !== 'generation' || batch.source.inputKind !== 'planning-material') return new Set()
  const documentsByName = new Map<string, Set<string>>()
  for (const item of batch.items) {
    const { documentId } = parseMaterialSourceId(item.sourceId)
    if (!documentId) continue
    const name = item.fields.name.trim()
    if (!name) continue
    const documents = documentsByName.get(name) ?? new Set<string>()
    documents.add(documentId)
    documentsByName.set(name, documents)
  }
  return new Set(
    [...documentsByName.entries()]
      .filter(([, documents]) => documents.size > 1)
      .map(([name]) => name),
  )
}

function materialEntryLabel(
  sourceId: string,
  includeDocument: boolean,
  indexInPassage: number | undefined,
  text: LocalizedText,
): string {
  const { documentId, passage } = parseMaterialSourceId(sourceId)
  const prefix = includeDocument && documentId
    ? text(`资料 ${documentId} · `, `Document ${documentId} · `, `資料${documentId}・`)
    : ''
  const passageLabel = indexInPassage !== undefined
    ? text(
        `第 ${passage} 段 · 第 ${indexInPassage} 条`,
        `Passage ${passage} · #${indexInPassage}`,
        `第${passage}部分・${indexInPassage}件目`,
      )
    : text(`第 ${passage} 段`, `Passage ${passage}`, `第${passage}部分`)
  return `${prefix}${passageLabel}`
}

function materialGroupEntryLabels(
  group: MaterialCharacterGroup,
  includeDocument: boolean,
  text: LocalizedText,
): Map<string, string> {
  const counts = new Map<string, number>()
  for (const original of group.items) {
    counts.set(original.sourceId, (counts.get(original.sourceId) ?? 0) + 1)
  }
  const seen = new Map<string, number>()
  const labels = new Map<string, string>()
  for (const original of group.items) {
    const duplicatedInPassage = (counts.get(original.sourceId) ?? 0) > 1
    const indexInPassage = duplicatedInPassage ? (seen.get(original.sourceId) ?? 0) + 1 : undefined
    if (indexInPassage !== undefined) seen.set(original.sourceId, indexInPassage)
    labels.set(
      original.selectionKey,
      materialEntryLabel(original.sourceId, includeDocument, indexInPassage, text),
    )
  }
  return labels
}

function proposalItemSubtitle(
  batch: CharacterProposalBatch,
  item: CharacterProposalItem,
  sourceChapter: number | undefined,
  provenanceLabel: string | undefined,
  text: LocalizedText,
): string {
  if (provenanceLabel) {
    return item.fields.background ? `${provenanceLabel} · ${item.fields.background}` : provenanceLabel
  }
  if (item.fields.background) return item.fields.background
  if (batch.source.kind === 'directory') {
    const chapter = directoryProposalChapter(item.selectionKey)
    return text(`第 ${chapter} 章蓝图首次出场`, `First appears in the chapter ${chapter} blueprint`, `第${chapter}章のブループリントで初登場`)
  }
  if (batch.source.kind === 'finalized-generation') {
    return sourceChapter !== undefined
      ? text(`来自第 ${sourceChapter} 章定稿`, `From finalized chapter ${sourceChapter}`, `第${sourceChapter}章の定稿より`)
      : text('来自定稿章节', 'From finalized chapter', '定稿の章より')
  }
  return item.sourceId
}

function statePreviewHeading(
  sourceKind: CharacterProposalBatch['source']['kind'],
  sourceChapter: number | undefined,
  text: LocalizedText,
): string {
  if (sourceKind === 'finalized-generation') {
    return sourceChapter !== undefined
      ? text(`第 ${sourceChapter} 章状态更新`, `Chapter ${sourceChapter} state update`, `第${sourceChapter}章の状態更新`)
      : text('本章状态更新', 'Chapter state update', '本章の状態更新')
  }
  return text('当前状态', 'Current state', '現在の状態')
}

function ProposalStatePreviewCard({ sourceKind, sourceChapter, preview, text }: {
  sourceKind: CharacterProposalBatch['source']['kind']
  sourceChapter?: number
  preview: ProposalStatePreview
  text: LocalizedText
}) {
  const stateFields = CHARACTER_STATE_TEXT_FIELDS.filter(field => Object.hasOwn(preview.fields, field))
  if (!stateFields.length) return null
  return (
    <div className="space-y-1 rounded-[var(--radius-lg)] bg-[var(--sunken)] px-3 py-2 text-xs text-[var(--ink-2)]">
      <div className="font-medium text-[var(--ink)]">{statePreviewHeading(sourceKind, sourceChapter, text)}</div>
      <ul className="space-y-1">
        {stateFields.map(field => (
          <li key={field}>
            <span className="text-[var(--ink-3)]">{text(...STATE_FIELD_LABELS[field])}{text('：', ': ', '：')}</span>
            <span className="text-[var(--ink)]">{preview.fields[field]}</span>
          </li>
        ))}
      </ul>
      {preview.evidenceText && (
        <blockquote className="cast-suggestion-quote">{preview.evidenceText}</blockquote>
      )}
    </div>
  )
}

function batchToolbarHeading(summary: MaterialGroupBatchSummary, text: LocalizedText): string {
  if (summary.pendingCount === 0) {
    return text(
      `同名角色共 ${summary.total} 组 · 已全部选择`,
      `${summary.total} same-name ${pluralEn(summary.total, 'group')} · All chosen`,
      `同名の人物 ${summary.total}組・すべて選択済み`,
    )
  }
  if (summary.decidedCount > 0) {
    return text(
      `同名角色共 ${summary.total} 组 · 已选 ${summary.decidedCount} 组，待决定 ${summary.pendingCount} 组`,
      `${summary.total} same-name ${pluralEn(summary.total, 'group')} · ${summary.decidedCount} chosen, ${summary.pendingCount} pending`,
      `同名の人物 ${summary.total}組・選択済み ${summary.decidedCount}組、未決定 ${summary.pendingCount}組`,
    )
  }
  return text(
    `同名角色共 ${summary.total} 组 · 待决定 ${summary.pendingCount} 组`,
    `${summary.total} same-name ${pluralEn(summary.total, 'group')} · ${summary.pendingCount} pending`,
    `同名の人物 ${summary.total}組・未決定 ${summary.pendingCount}組`,
  )
}

function batchToolbarClue(summary: MaterialGroupBatchSummary, text: LocalizedText): string | undefined {
  if (summary.pendingCount === 0) {
    return text(
      '可随时在下方逐组调整合并或分别保留',
      'You can still adjust any group below before confirming.',
      '確定前に下の各組からいつでも変更できます',
    )
  }
  const {
    pendingWithConfirmedMatchCount: confirmed,
    pendingWithPossibleMatchCount: possible,
    pendingWithDiffCount: diff,
  } = summary
  if (confirmed > 0 && possible > 0) {
    return diff > 0
      ? text(
          `待决定组中 ${confirmed} 组匹配已有角色、${possible} 组可能匹配已有角色、${diff} 组有内容差异，建议重点核对`,
          `${confirmed} pending ${pluralEn(confirmed, 'group')} ${pluralEn(confirmed, 'matches', 'match')} existing characters, ${possible} may match existing characters, and ${diff} ${pluralEn(diff, 'has', 'have')} differing details. Review carefully.`,
          `未決定のうち既存の人物に一致する組が${confirmed}件、候補がある組が${possible}件、内容に差分がある組が${diff}件あります。重点的に確認してください`,
        )
      : text(
          `待决定组中 ${confirmed} 组匹配已有角色、${possible} 组可能匹配已有角色，建议先核对再合并`,
          `${confirmed} pending ${pluralEn(confirmed, 'group')} ${pluralEn(confirmed, 'matches', 'match')} existing characters and ${possible} may match existing characters. Review before merging.`,
          `未決定のうち既存の人物に一致する組が${confirmed}件、候補がある組が${possible}件あります。統合前に確認してください`,
        )
  }
  if (confirmed > 0) {
    return diff > 0
      ? text(
          `待决定组中 ${confirmed} 组匹配已有角色、${diff} 组有内容差异，建议重点核对`,
          `${confirmed} pending ${pluralEn(confirmed, 'group')} ${pluralEn(confirmed, 'matches', 'match')} existing characters and ${diff} ${pluralEn(diff, 'has', 'have')} differing details. Review carefully.`,
          `未決定のうち既存の人物に一致する組が${confirmed}件、内容に差分がある組が${diff}件あります。重点的に確認してください`,
        )
      : text(
          `待决定组中 ${confirmed} 组匹配已有角色，建议先核对再合并`,
          `${confirmed} pending ${pluralEn(confirmed, 'group')} ${pluralEn(confirmed, 'matches', 'match')} existing characters. Review before merging.`,
          `未決定のうち既存の人物に一致する組が${confirmed}件あります。統合前に確認してください`,
        )
  }
  if (possible > 0) {
    return diff > 0
      ? text(
          `待决定组中 ${possible} 组可能匹配已有角色、${diff} 组有内容差异，建议重点核对`,
          `${possible} pending ${pluralEn(possible, 'group')} may match existing characters and ${diff} ${pluralEn(diff, 'has', 'have')} differing details. Review carefully.`,
          `未決定のうち既存の人物候補がある組が${possible}件、内容に差分がある組が${diff}件あります。重点的に確認してください`,
        )
      : text(
          `待决定组中 ${possible} 组可能匹配已有角色，建议先核对再合并`,
          `${possible} pending ${pluralEn(possible, 'group')} may match existing characters. Review before merging.`,
          `未決定のうち既存の人物候補がある組が${possible}件あります。統合前に確認してください`,
        )
  }
  if (diff > 0) {
    return text(
      `${diff} 组有内容差异；合并保留各段不同内容（定位沿用第一条），可在下方核对编辑`,
      `${diff} ${pluralEn(diff, 'group')} ${pluralEn(diff, 'has', 'have')} differing details. Merging keeps distinct details (the first role is used) for editing below.`,
      `${diff}組に内容の差分があります。統合すると各箇所の異なる記述を残し（役割は最初のものを使用）、下で編集できます`,
    )
  }
  return undefined
}

function MaterialGroupBatchToolbar({
  summary,
  disabled,
  text,
  onBatchChoose,
}: {
  summary: MaterialGroupBatchSummary
  disabled: boolean
  text: LocalizedText
  onBatchChoose(mode: 'merge' | 'separate'): void
}) {
  const heading = batchToolbarHeading(summary, text)
  const clueText = batchToolbarClue(summary, text)

  return (
    <div
      className="proposal-group-toolbar"
      role="region"
      aria-label={text('同名角色批量处理', 'Batch actions for same-name groups', '同名候補の一括処理')}
    >
      <p className="proposal-group-toolbar-head">{heading}</p>
      {clueText && (
        <p className="proposal-group-toolbar-clue">
          {summary.pendingCount > 0 && summary.pendingWithMatchCount > 0 && (
            <TriangleAlert size={13} className="proposal-group-clue-icon" aria-hidden />
          )}
          <span>{clueText}</span>
        </p>
      )}
      {summary.pendingCount > 0 && (
        <div className="proposal-group-toolbar-actions">
          <Button
            variant="secondary"
            size="sm"
            disabled={disabled}
            onClick={() => onBatchChoose('merge')}
          >
            {summary.decidedCount > 0
              ? text('其余全部合并', 'Merge remaining', '残りをすべて統合')
              : text('全部合并', 'Merge all', 'すべて統合')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={disabled}
            onClick={() => onBatchChoose('separate')}
          >
            {summary.decidedCount > 0
              ? text('其余全部保留', 'Keep remaining separate', '残りをすべて別々に残す')
              : text('全部保留', 'Keep all separate', 'すべて別々に残す')}
          </Button>
        </div>
      )}
      {summary.pendingCount > 0 && summary.decidedCount > 0 && (
        <p className="proposal-group-toolbar-note">
          {text(
            '仅作用于未决分组，不改动已手选内容或取消的关系',
            'Applies to pending groups only. Manual choices and unchecked relationships stay unchanged.',
            '未決定の組のみに適用されます。選択済みの内容や外した関係は維持されます',
          )}
        </p>
      )}
    </div>
  )
}

export function CharacterProposalSelectionPanel({ batch, choices, sourceChapter, onChange, disabled = false }: {
  batch: CharacterProposalBatch
  choices: CharacterProposalChoices
  sourceChapter?: number
  onChange(choices: CharacterProposalChoices): void
  disabled?: boolean
}) {
  const text = useLocaleStore(state => state.text)
  const roleLabel = (role: string | undefined) => {
    if (!role) return undefined
    const { zhCN, enUS, jaJP } = getCharacterRoleLabels(role)
    return text(zhCN, enUS, jaJP)
  }
  if (choices.proposalBatchId !== batch.proposalBatchId || choices.revision !== batch.revision) return <p role="alert">{text('提议已改变，请重新载入选择。', 'The proposals changed. Reload the choices.', '提案内容が変わりました。選択肢を再度読み込んでください。')}</p>
  const { identities } = choices
  const passageMatch = ({ resolution }: CharacterProposalItem) => {
    if (resolution.status === 'resolved') {
      const name = identities.find(item => item.characterId === resolution.characterId)?.name
      return name && <p>{text(`已对应角色：${name}`, `Matched character: ${name}`, `対応する人物：${name}`)}</p>
    }
    const names = identities.filter(item => resolution.candidateIds.includes(item.characterId)).map(item => item.name)
    return names.length ? <p>{text(`可能对应：${names.join('、')}`, `Possible match: ${names.join(', ')}`, `候補：${names.join('、')}`)}</p> : null
  }
  const groups = materialCharacterGroups(batch)
  const sharedNames = multiDocumentNames(batch)
  const groupEntryLabels = new Map(
    groups.map(group => [
      group.selectionKey,
      materialGroupEntryLabels(group, sharedNames.has(group.items[0].fields.name.trim()), text),
    ]),
  )
  const itemProvenanceLabels = new Map<string, string>()
  for (const group of groups) {
    const chosenMode = choices.materialGroups?.find(choice => choice.selectionKey === group.selectionKey)?.mode
    if (chosenMode === 'separate') {
      const labels = groupEntryLabels.get(group.selectionKey)
      if (labels) {
        for (const [selectionKey, label] of labels) itemProvenanceLabels.set(selectionKey, label)
      }
    } else if (chosenMode === 'merge' && sharedNames.has(group.items[0].fields.name.trim())) {
      const { documentId } = parseMaterialSourceId(group.items[0].sourceId)
      if (documentId) itemProvenanceLabels.set(group.selectionKey, text(`资料 ${documentId}`, `Document ${documentId}`, `資料${documentId}`))
    }
  }
  const pending = new Set(groups.filter(group => !choices.materialGroups?.some(choice => choice.selectionKey === group.selectionKey))
    .flatMap(group => group.items.map(item => item.selectionKey)))
  const view = materialApprovalView(batch, choices.materialGroups, groups)
  for (const item of view.items) {
    if (itemProvenanceLabels.has(item.selectionKey) || pending.has(item.selectionKey)) continue
    if (!sharedNames.has(item.fields.name.trim())) continue
    if (!parseMaterialSourceId(item.sourceId).documentId) continue
    itemProvenanceLabels.set(item.selectionKey, materialEntryLabel(item.sourceId, true, undefined, text))
  }
  const relations = proposalRelations(view, identities, choices.selections)
  const groupSummary = summarizeMaterialGroups(groups, choices.materialGroups)
  const showBatchToolbar = batch.status === 'pending-approval' && groups.length >= 2
  return <section className="proposal-selection-panel" aria-label={text('批量选择角色采用方式', 'Choose character adoption in one batch', 'キャラクター候補の採用方法を一括で選択')}>
    <p className="text-xs text-[var(--ink-2)]">{text('同名或共享别名不会自动合并。可选择对应角色、新建或暂不采用；最后一次确认统一保存。', 'Matching names or shared aliases are not merged automatically. Choose a character, create one, or keep unresolved, then confirm the batch once.', '名前や別名が一致しても、自動では統合されません。既存の人物に紐づける、新規作成する、または採用を保留できます。最後にまとめて確定すると保存されます。')}</p>
    {showBatchToolbar && (
      <MaterialGroupBatchToolbar
        summary={groupSummary}
        disabled={disabled}
        text={text}
        onBatchChoose={mode => onChange(choosePendingMaterialGroups(batch, choices, mode))}
      />
    )}
    {view.items.map(item => {
      const group = groups.find(value => value.selectionKey === item.selectionKey)
      if (!group && pending.has(item.selectionKey)) return null
      const mode = choices.materialGroups?.find(value => value.selectionKey === item.selectionKey)?.mode
      const groupName = item.fields.name.trim()
      const groupDocumentId = group && sharedNames.has(groupName) ? parseMaterialSourceId(group.items[0].sourceId).documentId : undefined
      const hasSamePassageDuplicates = group ? new Set(group.items.map(original => original.sourceId)).size < group.items.length : false
      const entryLabels = group ? groupEntryLabels.get(group.selectionKey) : undefined
      const provenanceLabel = itemProvenanceLabels.get(item.selectionKey)
      const itemStatus = batch.source.kind === 'finalized-generation'
        ? characterProposalItemDecisionStatus(batch, item.selectionKey)
        : 'pending'
      const itemResolved = itemStatus !== 'pending'
      const choice = choices.selections.find(value => value.selectionKey === item.selectionKey)
      const editable = !itemResolved && batch.source.kind === 'generation' && batch.source.inputKind === 'planning-material'
      const edit = choices.edits?.find(value => value.selectionKey === item.selectionKey)
      const updateField = (field: string, value: string) => {
        const changed = { ...edit?.fields } as Record<string, string>
        if (value === (item.fields[field as keyof typeof item.fields] ?? '')) delete changed[field]
        else changed[field] = value
        const edits = (choices.edits ?? []).filter(value => value.selectionKey !== item.selectionKey)
        if (Object.keys(changed).length) edits.push({ selectionKey: item.selectionKey, fields: changed })
        onChange({ ...choices, edits })
      }
      const aliases = extractProposalAliases(item.rawValue, item.fields.name)
      const statePreview = extractProposalStatePreview(batch.source.kind, item.rawValue)
      const candidateIds = item.resolution.status === 'resolved' ? [] : item.resolution.candidateIds
      const matchedNames = (editable || batch.source.kind === 'finalized-generation' || batch.source.kind === 'import') && candidateIds.length > 0
        ? identities.filter(identity => candidateIds.includes(identity.characterId)).map(identity => identity.name)
        : []
      const showPreselectedMergeClue = Boolean(group && group.identical && !group.hasMatch && mode === 'merge')
      const showGroupClues = Boolean(group && (group.hasMatch || !group.identical || showPreselectedMergeClue))
      return <div className="block space-y-2" key={item.selectionKey}>
        {group && <div className="space-y-1 text-xs">
          <p className="font-medium text-[var(--ink)]">{groupDocumentId
            ? text(
                `资料 ${groupDocumentId} 中有 ${group.items.length} 条“${groupName}”的记录`,
                `${group.items.length} ${pluralEn(group.items.length, 'candidate')} named “${groupName}” in document ${groupDocumentId}`,
                `資料${groupDocumentId}に「${groupName}」の候補が${group.items.length}件あります`,
              )
            : text(
                `同一份资料中有 ${group.items.length} 条“${groupName}”的记录`,
                `${group.items.length} ${pluralEn(group.items.length, 'candidate')} named “${groupName}” in one document`,
                `同じ資料に「${groupName}」の候補が${group.items.length}件あります`,
              )}</p>
          {showGroupClues && <div className="proposal-group-clues">
            {group.hasMatch && (
              <p className="proposal-group-clue" data-kind="match">
                <TriangleAlert size={13} className="proposal-group-clue-icon" aria-hidden />
                <span>{formatExistingMatchClue(groupExistingMatches(group, identities), text, identities)}</span>
              </p>
            )}
            {!group.identical && (
              <p className="proposal-group-clue" data-kind="diff">
                {formatDifferingFieldsLabel(groupDifferingFields(group), text)}
              </p>
            )}
            {showPreselectedMergeClue && (
              <p className="proposal-group-clue" data-kind="identical">
                {text('内容一致，已建议合并', 'Identical details; merge preselected', '内容が一致するため統合を推奨')}
              </p>
            )}
          </div>}
          <details open={!mode}>
            <summary className="cursor-pointer font-medium text-[var(--ink-2)]">{hasSamePassageDuplicates
              ? text('核对各条候选', 'Compare candidates', '各候補の内容を確認')
              : text('核对各段资料', 'Compare passages', '各箇所の内容を確認')}</summary>
            {group.items.map(original => {
              const originalRole = roleLabel(original.fields.role)
              return <div className="mt-2 border-l-2 border-[var(--rule)] pl-2.5" key={original.selectionKey}>
                <p className="font-medium text-[var(--ink)]">{entryLabels?.get(original.selectionKey)}{originalRole ? ` · ${originalRole}` : ''}</p>
                {passageMatch(original)}
                {editableFields.map(([field, zh, en, ja]) => field !== 'name' && original.fields[field] &&
                  <p key={field}>{text(zh, en, ja)} · {original.fields[field]}</p>)}
                {original.relationships.map((edge, index) => <p key={index}>{edge.targetName} · {edge.relation}</p>)}
              </div>
            })}
          </details>
          <NativeSelect aria-label={groupDocumentId
            ? text(
                `同名角色：${groupName} · 资料 ${groupDocumentId}`,
                `Same name: ${groupName} · Document ${groupDocumentId}`,
                `同名の人物：${groupName}・資料${groupDocumentId}`,
              )
            : text(`同名角色：${groupName}`, `Same name: ${groupName}`, `同名の人物：${groupName}`)}
            disabled={disabled || batch.status !== 'pending-approval'} value={mode ?? ''}
            onChange={event => onChange(chooseMaterialGroup(batch, choices, group, event.target.value === 'merge' ? 'merge' : 'separate'))}>
            {!mode && <option value="" disabled>{text('请先选择同名角色的处理方式', 'Choose how to handle these candidates', '同名の人物の扱いを選択してください')}</option>}
            <option value="merge">{group.identical && !group.hasMatch
              ? text('资料相同，建议合为一张卡', 'Identical details. Merge into one card', '内容が同じため、1枚にまとめることを推奨')
              : text('合并资料，作为一张卡处理', 'Combine details into one card', '情報をまとめて1枚のカードにする')}</option>
            <option value="separate">{text('分别保留，逐张选择', 'Keep separate and choose for each', '別々に扱い、1枚ずつ選ぶ')}</option>
          </NativeSelect>
          {mode === 'merge' && !group.identical && <p className="text-[var(--ink-2)]">{hasSamePassageDuplicates
            ? text('已合并各条候选内容。定位沿用第一条，可在下方编辑', 'Details combined. The role comes from the first candidate. Edit it below.', '各候補の内容をまとめました。最初の役割を使います。下で編集できます')
            : text('已合并各段内容。定位沿用第一段，可在下方编辑', 'Details combined. The role comes from the first passage. Edit it below.', '各箇所の内容をまとめました。最初の役割を使います。下で編集できます')}</p>}
        </div>}
        {!pending.has(item.selectionKey) && <>
        <span>
          {item.fields.name} · {roleLabel(item.fields.role) ?? text('角色候选', 'Character candidate', 'キャラクター候補')}
          {itemResolved && (
            <span className="ml-2 text-xs text-[var(--ink-3)]">
              {itemStatus === 'approved'
                ? text('（已采用）', ' (Adopted)', '（採用済み）')
                : text('（已忽略）', ' (Ignored)', '（無視済み）')}
            </span>
          )}
        </span>
        <span className="block text-xs text-[var(--ink-2)]">{proposalItemSubtitle(batch, item, sourceChapter, provenanceLabel, text)}</span>
        {aliases.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 text-xs text-[var(--ink-3)]">
            <span>{text('别名：', 'Aliases: ', '別名：')}</span>
            {aliases.map(alias => (
              <span
                key={alias}
                data-alias-chip=""
                className="rounded-full bg-[var(--paper)] px-2 py-0.5 text-[var(--ink-2)] shadow-[0_0_0_1px_var(--rule-strong)]"
              >
                {alias}
              </span>
            ))}
          </div>
        )}
        {matchedNames.length > 0 && (
          <span className="block text-xs text-[var(--ink-3)]">
            {text(`已有匹配角色：${matchedNames.join('、')}`, `Existing match: ${matchedNames.join(', ')}`, `既存の候補：${matchedNames.join('、')}`)}
          </span>
        )}
        {statePreview && (
          <ProposalStatePreviewCard
            sourceKind={batch.source.kind}
            sourceChapter={sourceChapter}
            preview={statePreview}
            text={text}
          />
        )}
        <NativeSelect aria-label={text(`采用方式：${item.fields.name} · ${item.selectionKey}`, `Adoption: ${item.fields.name} · ${item.selectionKey}`, `採用方法：${item.fields.name} · ${item.selectionKey}`)} disabled={disabled || batch.status !== 'pending-approval' || itemResolved}
          value={itemResolved ? 'keep-unresolved' : choice?.action === 'map' ? `map:${choice.characterId}` : choice?.action ?? 'keep-unresolved'}
          onChange={event => {
            const value = event.target.value
            const selection = value.startsWith('map:')
              ? { selectionKey: item.selectionKey, action: 'map' as const, characterId: value.slice(4) }
              : { selectionKey: item.selectionKey, action: value === 'create' ? 'create' as const : 'keep-unresolved' as const }
            const selections = choices.selections.filter(current => current.selectionKey !== item.selectionKey).concat(selection)
            onChange({ ...choices, selections,
              edits: selection.action === 'keep-unresolved' ? choices.edits?.filter(edit => edit.selectionKey !== item.selectionKey) : choices.edits,
              relationships: adoptedRelationships(batch, { ...choices, selections }) })
          }}>
          <option value="keep-unresolved">{text('暂不采用，保留候选', 'Keep unresolved', '採用を保留')}</option>
          <option value="create">{text('新建独立角色', 'Create a separate character', '新しい人物として追加')}</option>
          {identities.map(identity => <option key={identity.characterId} value={`map:${identity.characterId}`}>{identity.name} · {roleLabel(identity.role) ?? ''} · {identityShortId(identity.characterId)}</option>)}
        </NativeSelect>
        {editable && choice?.action !== 'keep-unresolved' && <details className="text-xs" onClick={event => event.stopPropagation()}>
          <summary className="cursor-pointer">{text('编辑导入候选', 'Edit imported candidate', '取り込んだ候補を編集')}</summary>
          <div className="grid grid-cols-1 gap-2 pt-2">
            {editableFields.map(([field, zh, en, ja]) => <label key={field} className="grid gap-1">
              <span>{text(zh, en, ja)}</span>
              <input aria-label={text(`编辑候选${zh}：${item.selectionKey}`, `Edit candidate ${en}: ${item.selectionKey}`, `候補の${ja}を編集：${item.selectionKey}`)}
                className="pi-input w-full"
                disabled={disabled || batch.status !== 'pending-approval'}
                value={edit?.fields[field] ?? item.fields[field] ?? ''}
                onChange={event => updateField(field, event.target.value)} />
            </label>)}
            <label className="grid gap-1"><span>{text('角色定位', 'Role', '役割')}</span>
              <NativeSelect aria-label={text(`编辑候选角色定位：${item.selectionKey}`, `Edit candidate role: ${item.selectionKey}`, `候補の役割を編集：${item.selectionKey}`)}
                disabled={disabled || batch.status !== 'pending-approval'} value={edit?.fields.role ?? item.fields.role ?? ''}
                onChange={event => updateField('role', event.target.value)}>
                {!item.fields.role && !edit?.fields.role && <option value="" disabled>{text('未指定', 'Unspecified', '未指定')}</option>}
                {CHARACTER_ROLES.map(role => <option key={role} value={role}>{roleLabel(role)}</option>)}
              </NativeSelect>
            </label>
          </div>
        </details>}
        </>}
      </div>
    })}
    {relations.filter(relation => !pending.has(relation.sourceSelectionKey)).map(({ edge, ...relation }, index) => {
      const sourceLabel = itemProvenanceLabels.get(relation.sourceSelectionKey)
      return <label className="flex items-start gap-2 text-xs min-w-0" key={`${relation.sourceSelectionKey}:${edge?.targetSelectionKey ?? edge?.targetCharacterId}:${index}`}>
        <input className="mt-0.5 shrink-0" type="checkbox" disabled={disabled || batch.status !== 'pending-approval' || !relation.adoptable}
          checked={!!edge && choices.relationships.some(value => sameRelationship(value, edge))}
          onChange={event => onChange(chooseRelationship(batch, choices, { ...relation, edge }, event.target.checked))} />
        <span className="min-w-0">
          {batch.items.find(item => item.selectionKey === relation.sourceSelectionKey)?.fields.name} → {batch.items.find(item => item.selectionKey === edge?.targetSelectionKey)?.fields.name ?? relation.targetName}：{relation.relation}
          {sourceLabel ? ` · ${sourceLabel}` : ''}
          {!edge && text('（关系对象未确定，暂不采用）', ' (The other character is unresolved; relationship not adopted)', '（相手が未確定のため、関係は保留）')}
        </span>
      </label>
    })}
  </section>
}
