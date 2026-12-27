import { useId, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import type { LocalizedText } from '../../i18n/core'
import type {
  CharacterStaticFields,
  FinalizedProposalItemRef,
  PendingFinalizedCharacterGroup,
  PendingFinalizedCharacterOccurrence,
} from '../../shared/character-proposal'
import { CHARACTER_ROLES, getCharacterRoleLabels, type CharacterRole } from '../../shared/character-role'
import { CHARACTER_STATE_TEXT_FIELDS } from '../../shared/character-roster'
import { pluralEn } from '../../shared/plural-en'
import { useLocaleStore } from '../../stores/locale-store'
import { InkDialog } from '../stage/InkDialog'
import { Button } from '../ui/Button'
import { Check } from '../ui/Check'
import { NativeSelect } from '../ui/NativeSelect'
import {
  buildMapGroupInput,
  canAddGroupAlias,
  extractMutableProfileFields,
  formatIdentityOptionLabel,
  type IdentityOption,
} from './finalized-character-group-helpers'
import { STATE_FIELD_LABELS } from './use-pending-state-candidates'
import type { ResolveFinalizedGroupInput } from './use-pending-character-proposals'
import './finalized-character-group.css'

type ProfileTextKey = 'gender' | 'age' | 'appearance' | 'personality' | 'background'
type ChapterOverride = 'follow' | 'create' | 'skip' | `map:${string}`

const COMPACT_PROFILE_FIELDS: readonly [Extract<ProfileTextKey, 'gender' | 'age'>, string, string, string][] = [
  ['gender', '性别', 'Gender', '性別'],
  ['age', '年龄', 'Age', '年齢'],
]

const LONG_PROFILE_FIELDS: readonly [Exclude<ProfileTextKey, 'gender' | 'age'>, string, string, string][] = [
  ['appearance', '外貌', 'Appearance', '外見'],
  ['personality', '性格', 'Personality', '性格'],
  ['background', '背景', 'Background', '背景'],
]

const ALL_PROFILE_FIELDS: readonly [ProfileTextKey, string, string, string][] = [
  ...COMPACT_PROFILE_FIELDS,
  ...LONG_PROFILE_FIELDS,
]

interface FinalizedCharacterGroupPanelProps {
  group: PendingFinalizedCharacterGroup
  identities: readonly IdentityOption[]
  disabled?: boolean
  laterDisabled?: boolean
  error?: string
  reloadDisabled?: boolean
  onResolve(steps: ResolveFinalizedGroupInput | readonly ResolveFinalizedGroupInput[]): void
  onLater(): void
  onReload?(): void
}

function occurrenceKey(occ: PendingFinalizedCharacterOccurrence): string {
  return `${occ.proposalBatchId}:${occ.selectionKey}`
}

function occurrenceRef(occ: PendingFinalizedCharacterOccurrence): FinalizedProposalItemRef {
  return { proposalBatchId: occ.proposalBatchId, selectionKey: occ.selectionKey }
}

function summarizeOccurrence(occ: PendingFinalizedCharacterOccurrence): string {
  const parts: string[] = []
  if (occ.currentState.location) parts.push(occ.currentState.location)
  if (occ.currentState.recentEvents) parts.push(occ.currentState.recentEvents)
  if (parts.length > 0) return parts.join(' · ')
  for (const field of CHARACTER_STATE_TEXT_FIELDS) {
    if (occ.currentState[field]) return occ.currentState[field]!
  }
  return occ.evidenceText ?? ''
}

function extractProfileField(
  profile: Partial<Omit<CharacterStaticFields, 'name'>>,
  key: ProfileTextKey,
): string {
  return profile[key] ?? ''
}

function mergeOccurrenceProfileFields(
  occurrences: readonly PendingFinalizedCharacterOccurrence[],
): Partial<Omit<CharacterStaticFields, 'name'>> {
  const merged: Record<string, string> = {}
  for (const occ of occurrences) {
    const fields = extractMutableProfileFields(occ.fields)
    for (const [key, value] of Object.entries(fields)) {
      if (value && !merged[key]) {
        merged[key] = value
      }
    }
  }
  return merged as Partial<Omit<CharacterStaticFields, 'name'>>
}

function primaryActionLabel(
  mode: 'create' | 'map',
  hasMixedActions: boolean,
  activeCount: number,
  text: LocalizedText,
): string {
  if (activeCount === 0) {
    return text('跳过全部章节', 'Skip all chapters', 'すべての章をスキップ')
  }
  if (hasMixedActions) {
    return text(
      `按所选写入 ${activeCount} 章`,
      `Apply ${activeCount} ${pluralEn(activeCount, 'chapter')}`,
      `${activeCount}章分を反映`,
    )
  }
  if (mode === 'create') {
    return text(
      `新建并写入 ${activeCount} 章`,
      `Create & write ${activeCount} ${pluralEn(activeCount, 'chapter')}`,
      `作成して${activeCount}章を反映`,
    )
  }
  return text(
    `归入并写入 ${activeCount} 章`,
    `Merge & write ${activeCount} ${pluralEn(activeCount, 'chapter')}`,
    `統合して${activeCount}章を反映`,
  )
}

export function FinalizedCharacterGroupPanel({
  group,
  identities,
  disabled = false,
  laterDisabled,
  error = '',
  reloadDisabled = false,
  onResolve,
  onLater,
  onReload,
}: FinalizedCharacterGroupPanelProps) {
  const text = useLocaleStore(s => s.text)
  const radioName = useId()
  const nameId = useId()
  const roleId = useId()
  const targetIdInput = useId()
  const roleLabel = (role: string | undefined) => {
    if (!role) return undefined
    const { zhCN, enUS, jaJP } = getCharacterRoleLabels(role)
    return text(zhCN, enUS, jaJP)
  }

  const occurrenceSignature = `${group.groupKey}|${group.occurrences.map(occurrenceKey).join('|')}`
  const singleMatchedId = group.candidateIds.length === 1 && identities.some(i => i.characterId === group.candidateIds[0])
    ? group.candidateIds[0]!
    : ''
  const [trackedGroupKey, setTrackedGroupKey] = useState(group.groupKey)
  const [trackedSignature, setTrackedSignature] = useState(occurrenceSignature)
  const [trackedSingleMatchedId, setTrackedSingleMatchedId] = useState(singleMatchedId)
  const [selectionTouched, setSelectionTouched] = useState(false)
  const [mode, setMode] = useState<'create' | 'map'>(singleMatchedId ? 'map' : 'create')
  const [targetId, setTargetId] = useState(singleMatchedId || identities[0]?.characterId || '')
  const [addAlias, setAddAlias] = useState(true)
  const [draftName, setDraftName] = useState(group.displayName)
  const [editedRole, setEditedRole] = useState<CharacterRole | '' | undefined>(undefined)
  const [editedProfile, setEditedProfile] = useState<Partial<Record<ProfileTextKey, string>>>({})
  const [overrides, setOverrides] = useState<Record<string, ChapterOverride>>({})
  const [overrideAliases, setOverrideAliases] = useState<Record<string, boolean>>({})

  if (trackedGroupKey !== group.groupKey) {
    setTrackedGroupKey(group.groupKey)
    setTrackedSignature(occurrenceSignature)
    setTrackedSingleMatchedId(singleMatchedId)
    setSelectionTouched(false)
    setMode(singleMatchedId ? 'map' : 'create')
    setTargetId(singleMatchedId || identities[0]?.characterId || '')
    setAddAlias(true)
    setDraftName(group.displayName)
    setEditedRole(undefined)
    setEditedProfile({})
    setOverrides({})
    setOverrideAliases({})
  } else {
    if (trackedSignature !== occurrenceSignature) {
      setTrackedSignature(occurrenceSignature)
      const liveKeys = new Set(group.occurrences.map(occurrenceKey))
      const prunedOverrides: Record<string, ChapterOverride> = {}
      const liveOverrideTargets = new Set<string>()
      for (const [key, value] of Object.entries(overrides)) {
        if (!liveKeys.has(key)) continue
        prunedOverrides[key] = value
        if (value.startsWith('map:')) liveOverrideTargets.add(value.slice(4))
      }
      setOverrides(prunedOverrides)
      const prunedAliases: Record<string, boolean> = {}
      for (const [id, flag] of Object.entries(overrideAliases)) {
        if (liveOverrideTargets.has(id)) prunedAliases[id] = flag
      }
      setOverrideAliases(prunedAliases)
    }
    let targetUpdated = false
    if (trackedSingleMatchedId !== singleMatchedId) {
      setTrackedSingleMatchedId(singleMatchedId)
      if (!selectionTouched) {
        setMode(singleMatchedId ? 'map' : 'create')
        setTargetId(singleMatchedId || identities[0]?.characterId || '')
        targetUpdated = true
      }
    }
    if (!targetUpdated && !targetId && identities.length > 0) {
      setTargetId(singleMatchedId || identities[0]!.characterId)
    }
  }

  const matchedNames = group.candidateIds.length > 0
    ? identities.filter(i => group.candidateIds.includes(i.characterId)).map(i => i.name)
    : []
  const selectedTarget = identities.find(i => i.characterId === targetId)
  const aliasEligible = canAddGroupAlias(group.displayName, selectedTarget)
  const hasMergedStaticProfile = Boolean(
    group.mergedProfile.role || ALL_PROFILE_FIELDS.some(([key]) => Boolean(group.mergedProfile[key])),
  )
  const allRefs = group.occurrences.map(occurrenceRef)

  const getOverride = (occ: PendingFinalizedCharacterOccurrence): ChapterOverride =>
    overrides[occurrenceKey(occ)] ?? 'follow'

  const followOccurrences = group.occurrences.filter(occ => getOverride(occ) === 'follow')
  const activeOccurrences = group.occurrences.filter(occ => getOverride(occ) !== 'skip')
  const groupCreateBaseProfile = followOccurrences.length === group.occurrences.length
    ? group.mergedProfile
    : mergeOccurrenceProfileFields(followOccurrences)
  const effectiveRole: CharacterRole | '' = editedRole !== undefined
    ? editedRole
    : (groupCreateBaseProfile.role ?? '')
  const effectiveProfileValue = (key: ProfileTextKey): string => (
    Object.hasOwn(editedProfile, key)
      ? (editedProfile[key] ?? '')
      : extractProfileField(groupCreateBaseProfile, key)
  )
  const hasPerChapterOverride = group.occurrences.some(occ => getOverride(occ) !== 'follow')
  const missingOverrideTarget = group.occurrences.some(occ => {
    const value = getOverride(occ)
    if (!value.startsWith('map:')) return false
    const mappedId = value.slice(4)
    return !identities.some(item => item.characterId === mappedId)
  })
  const needsGroupCreateName = followOccurrences.length > 0 && mode === 'create'
  const needsGroupMapTarget = followOccurrences.length > 0 && mode === 'map'
  const confirmDisabled = disabled
    || group.occurrences.length === 0
    || missingOverrideTarget
    || (needsGroupCreateName && !draftName.trim())
    || (needsGroupMapTarget && !selectedTarget)

  const handleConfirm = () => {
    if (confirmDisabled) return
    const steps: ResolveFinalizedGroupInput[] = []
    const followCreate: PendingFinalizedCharacterOccurrence[] = []
    const separateCreates: PendingFinalizedCharacterOccurrence[] = []
    const mapBuckets = new Map<string, PendingFinalizedCharacterOccurrence[]>()
    const skipped: PendingFinalizedCharacterOccurrence[] = []

    for (const occ of group.occurrences) {
      const choice = getOverride(occ)
      if (choice === 'skip') {
        skipped.push(occ)
      } else if (choice === 'create') {
        separateCreates.push(occ)
      } else if (choice.startsWith('map:')) {
        const mappedId = choice.slice(4)
        const bucket = mapBuckets.get(mappedId) ?? []
        bucket.push(occ)
        mapBuckets.set(mappedId, bucket)
      } else if (mode === 'create') {
        followCreate.push(occ)
      } else if (selectedTarget) {
        const bucket = mapBuckets.get(selectedTarget.characterId) ?? []
        bucket.push(occ)
        mapBuckets.set(selectedTarget.characterId, bucket)
      }
    }

    if (followCreate.length > 0) {
      const trimmedName = draftName.trim()
      if (!trimmedName) return
      const fields: CharacterStaticFields = { name: trimmedName }
      if (effectiveRole) fields.role = effectiveRole
      for (const [key] of ALL_PROFILE_FIELDS) {
        const val = effectiveProfileValue(key).trim()
        if (val) fields[key] = val
      }
      steps.push({
        action: 'create',
        items: followCreate.map(occurrenceRef),
        fields,
      })
    }

    for (const occ of separateCreates) {
      steps.push({
        action: 'create',
        items: [occurrenceRef(occ)],
        fields: occ.fields,
      })
    }

    for (const [mappedId, occs] of mapBuckets) {
      const target = identities.find(item => item.characterId === mappedId)
      if (!target) return
      const isSelectedGroupTarget = mode === 'map' && selectedTarget?.characterId === mappedId
      const fields = occs.length === group.occurrences.length
        ? group.mergedProfile
        : mergeOccurrenceProfileFields(occs)
      const shouldAddAlias = isSelectedGroupTarget
        ? addAlias
        : (Object.hasOwn(overrideAliases, mappedId) ? overrideAliases[mappedId]! : true)
      steps.push(buildMapGroupInput({
        items: occs.map(occurrenceRef),
        target,
        displayName: group.displayName,
        addAlias: shouldAddAlias,
        fields,
      }))
    }

    if (skipped.length > 0) {
      steps.push({
        action: 'reject',
        items: skipped.map(occurrenceRef),
      })
    }

    if (steps.length === 1) {
      onResolve(steps[0]!)
      return
    }
    onResolve(steps)
  }

  const subtitle = text(
    `首次出场第 ${group.firstChapter} 章，共 ${group.chapterCount} 章有状态记录`,
    `First appears in Chapter ${group.firstChapter}; ${group.chapterCount} ${pluralEn(group.chapterCount, 'chapter')} with state records`,
    `初登場は第${group.firstChapter}章、全${group.chapterCount}章の状態記録があります`,
  )

  return (
    <InkDialog
      open
      onOpenChange={next => { if (!next && !(laterDisabled ?? disabled)) onLater() }}
      className="cast-group-dialog"
      title={text(`处理定稿角色：${group.displayName}`, `Handle finalized character: ${group.displayName}`, `定稿人物の処理：${group.displayName}`)}
      description={subtitle}
      footer={(
        <>
          <Button
            variant="text"
            size="sm"
            className="cast-group-later"
            disabled={laterDisabled ?? disabled}
            onClick={onLater}
          >
            {text('以后再说', 'Decide later', '後で決める')}
          </Button>
          <Button
            variant="text"
            size="sm"
            disabled={disabled}
            onClick={() => onResolve({ action: 'reject', items: allRefs })}
          >
            {text('忽略这个角色', 'Ignore character', 'この人物を無視')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={confirmDisabled}
            onClick={handleConfirm}
          >
            {primaryActionLabel(mode, hasPerChapterOverride, activeOccurrences.length, text)}
          </Button>
        </>
      )}
    >
      <div className="cast-group-body">
        {error && (
          <div role="alert" className="cast-group-alert">
            <span>{error}</span>
            {onReload && (
              <Button variant="text" size="sm" disabled={reloadDisabled} onClick={onReload}>
                {text('重新读取', 'Read again', '再読み込み')}
              </Button>
            )}
          </div>
        )}

        {matchedNames.length > 0 && (
          <p className="cast-group-note">
            {text(`已有匹配角色：${matchedNames.join('、')}`, `Existing match: ${matchedNames.join(', ')}`, `既存の候補：${matchedNames.join('、')}`)}
          </p>
        )}

        <fieldset className="cast-group-fieldset">
          <legend>{text('处理方式', 'How to handle', '処理方法')}</legend>
          <div className="cast-group-modes">
            <label className="cast-group-mode">
              <input
                type="radio"
                name={radioName}
                value="create"
                checked={mode === 'create'}
                disabled={disabled}
                onChange={() => {
                  setSelectionTouched(true)
                  setMode('create')
                }}
              />
              <span>
                <b>{text('新建为角色', 'Create as new character', '新しい人物として作成')}</b>
                <small>
                  {text(
                    `按 ${group.chapterCount} 章记录建一张新角色卡`,
                    `Create a new profile from ${group.chapterCount} ${pluralEn(group.chapterCount, 'chapter')}`,
                    `${group.chapterCount}章分の記録で新しい人物カードを作成`,
                  )}
                </small>
              </span>
            </label>

            <label className="cast-group-mode">
              <input
                type="radio"
                name={radioName}
                value="map"
                checked={mode === 'map'}
                disabled={disabled || identities.length === 0}
                onChange={() => {
                  setSelectionTouched(true)
                  setMode('map')
                }}
              />
              <span>
                <b>{text('归入已有角色', 'Merge into existing', '既存の人物に統合')}</b>
                <small>{text('记录写进已有角色的时间线', 'Write records into an existing timeline', '既存の人物のタイムラインに反映')}</small>
              </span>
            </label>
          </div>
        </fieldset>

        {mode === 'create' ? (
          <div className="cast-group-section">
            <div className="cast-group-two-col">
              <div className="pi-field">
                <label htmlFor={nameId}>{text('姓名', 'Name', '名前')}</label>
                <input
                  id={nameId}
                  className="pi-input"
                  aria-label={text('人物姓名', 'Character name', '人物名')}
                  disabled={disabled}
                  value={draftName}
                  onChange={event => setDraftName(event.target.value)}
                />
              </div>
              <div className="pi-field">
                <label htmlFor={roleId}>{text('角色定位', 'Role', '役割')}</label>
                <NativeSelect
                  id={roleId}
                  aria-label={text('角色定位', 'Role', '役割')}
                  disabled={disabled}
                  value={effectiveRole}
                  onChange={event => setEditedRole(event.target.value as CharacterRole | '')}
                >
                  <option value="">{text('未指定', 'Unspecified', '未指定')}</option>
                  {CHARACTER_ROLES.map(role => (
                    <option key={role} value={role}>{roleLabel(role)}</option>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <details className="cast-group-details">
              <summary className="cast-group-details-summary pi-focusable">
                <ChevronRight size={14} className="cast-group-chevron" aria-hidden="true" />
                {text('补充档案（正文里提到的，可改）', 'Additional profile details (from prose, editable)', '補足プロフィール（本文から抽出・編集可）')}
              </summary>
              <div className="cast-group-details-body">
                <div className="cast-group-two-col">
                  {COMPACT_PROFILE_FIELDS.map(([key, zh, en, ja]) => (
                    <label key={key} className="pi-field">
                      <span>{text(zh, en, ja)}</span>
                      <input
                        className="pi-input"
                        aria-label={text(zh, en, ja)}
                        placeholder={text('正文未提及，可留空', 'Not stated in prose', '本文に記載なし')}
                        disabled={disabled}
                        value={effectiveProfileValue(key)}
                        onChange={event => setEditedProfile(prev => ({ ...prev, [key]: event.target.value }))}
                      />
                    </label>
                  ))}
                </div>
                {LONG_PROFILE_FIELDS.map(([key, zh, en, ja]) => (
                  <label key={key} className="pi-field">
                    <span>{text(zh, en, ja)}</span>
                    {key === 'background' ? (
                      <textarea
                        className="pi-input cast-group-textarea"
                        rows={2}
                        aria-label={text(zh, en, ja)}
                        placeholder={text('正文未提及，可留空', 'Not stated in prose', '本文に記載なし')}
                        disabled={disabled}
                        value={effectiveProfileValue(key)}
                        onChange={event => setEditedProfile(prev => ({ ...prev, [key]: event.target.value }))}
                      />
                    ) : (
                      <input
                        className="pi-input"
                        aria-label={text(zh, en, ja)}
                        placeholder={text('正文未提及，可留空', 'Not stated in prose', '本文に記載なし')}
                        disabled={disabled}
                        value={effectiveProfileValue(key)}
                        onChange={event => setEditedProfile(prev => ({ ...prev, [key]: event.target.value }))}
                      />
                    )}
                  </label>
                ))}
              </div>
            </details>
          </div>
        ) : (
          <div className="cast-group-section">
            <div className="pi-field">
              <label htmlFor={targetIdInput}>{text('归入哪位角色', 'Merge into character', '統合先の人物')}</label>
              <NativeSelect
                id={targetIdInput}
                aria-label={text(`归入目标角色：${group.displayName}`, `Target character: ${group.displayName}`, `統合先の人物：${group.displayName}`)}
                disabled={disabled}
                value={targetId}
                onChange={event => {
                  setSelectionTouched(true)
                  setTargetId(event.target.value)
                }}
              >
                {targetId && !selectedTarget && (
                  <option value={targetId} disabled>
                    {text('原目标角色已移除，请重新选择', 'Selected target was removed; choose another character', '選択先の人物は削除されました。別の人物を選んでください')}
                  </option>
                )}
                {identities.map(identity => (
                  <option key={identity.characterId} value={identity.characterId}>
                    {formatIdentityOptionLabel(identity, roleLabel, { includeSuffix: true })}
                  </option>
                ))}
              </NativeSelect>
            </div>
            {aliasEligible && (
              <Check
                checked={addAlias}
                onChange={setAddAlias}
                disabled={disabled}
                label={text(`把「${group.displayName}」记为别名`, `Add “${group.displayName}” as an alias`, `「${group.displayName}」を別名として登録`)}
              />
            )}
            <p className="cast-group-quiet-note">
              {text('只补空白项，不覆盖已有设定。', 'Only fills blank fields; never overwrites existing details.', '空欄のみ補完し、既存の設定は上書きしません。')}
            </p>
            {hasMergedStaticProfile && (
              <details className="cast-group-details">
                <summary className="cast-group-details-summary pi-focusable">
                  <ChevronRight size={14} className="cast-group-chevron" aria-hidden="true" />
                  {text('正文里提到的档案补充', 'Profile details extracted from prose', '本文から抽出された補足情報')}
                </summary>
                <ul className="cast-group-state-list">
                  {group.mergedProfile.role && (
                    <li>
                      <span className="cast-group-state-label">{text('角色定位：', 'Role: ', '役割：')}</span>
                      <span className="cast-group-state-value">{roleLabel(group.mergedProfile.role)}</span>
                    </li>
                  )}
                  {ALL_PROFILE_FIELDS.map(([key, zh, en, ja]) => group.mergedProfile[key] ? (
                    <li key={key}>
                      <span className="cast-group-state-label">{text(`${zh}：`, `${en}: `, `${ja}：`)}</span>
                      <span className="cast-group-state-value">{group.mergedProfile[key]}</span>
                    </li>
                  ) : null)}
                </ul>
              </details>
            )}
          </div>
        )}

        <div className="cast-group-chapters">
          <div className="cast-group-section-heading">{text('各章记录', 'Chapter records', '各章の記録')}</div>
          <ul className="cast-group-chapter-list">
            {group.occurrences.map(occ => {
              const key = occurrenceKey(occ)
              const overrideValue = getOverride(occ)
              const overrideTargetId = overrideValue.startsWith('map:') ? overrideValue.slice(4) : ''
              const overrideTarget = overrideTargetId
                ? identities.find(item => item.characterId === overrideTargetId)
                : undefined
              const missingTarget = Boolean(overrideTargetId && !overrideTarget)
              const showOverrideAlias = Boolean(
                overrideTarget
                && !(mode === 'map' && selectedTarget?.characterId === overrideTarget.characterId)
                && canAddGroupAlias(occ.displayName, overrideTarget),
              )
              const presentStateFields = CHARACTER_STATE_TEXT_FIELDS.filter(field => Boolean(occ.currentState[field]))
              const hasDetails = Boolean(occ.evidenceText) || presentStateFields.length > 0
              return (
                <li key={key} className="cast-group-chapter-item" data-chapter={occ.chapterNumber}>
                  <div className="cast-group-chapter-row">
                    <span className="cast-group-chapter-no">{occ.chapterNumber}</span>
                    <span className="cast-group-chapter-summary">{summarizeOccurrence(occ)}</span>
                    <NativeSelect
                      className="cast-group-chapter-select"
                      aria-label={text(`第 ${occ.chapterNumber} 章处理方式`, `Chapter ${occ.chapterNumber} action`, `第${occ.chapterNumber}章の処理`)}
                      disabled={disabled}
                      value={overrideValue}
                      onChange={event => {
                        const nextValue = event.target.value as ChapterOverride
                        setOverrides(prev => ({ ...prev, [key]: nextValue }))
                      }}
                    >
                      {missingTarget && (
                        <option value={overrideValue} disabled>
                          {text('原目标角色已移除，请重新选择', 'Selected target was removed; choose another action', '選択先の人物は削除されました。別の操作を選んでください')}
                        </option>
                      )}
                      <option value="follow">{text('随上面的选择', 'Follow above', '上の選択に従う')}</option>
                      <option value="create">{text('单独新建', 'Create separately', '個別に新規作成')}</option>
                      {identities.map(identity => (
                        <option key={identity.characterId} value={`map:${identity.characterId}`}>
                          {text('归入：', 'Merge into: ', '統合先：')}{formatIdentityOptionLabel(identity, roleLabel, { includeSuffix: true })}
                        </option>
                      ))}
                      <option value="skip">{text('跳过这一章', 'Skip this chapter', 'この章をスキップ')}</option>
                    </NativeSelect>
                  </div>
                  {showOverrideAlias && overrideTarget && (
                    <div className="cast-group-chapter-alias">
                      <Check
                        checked={Object.hasOwn(overrideAliases, overrideTarget.characterId) ? overrideAliases[overrideTarget.characterId]! : true}
                        onChange={checked => setOverrideAliases(prev => ({ ...prev, [overrideTarget.characterId]: checked }))}
                        disabled={disabled}
                        label={text(
                          `把「${occ.displayName}」记为「${overrideTarget.name}」的别名`,
                          `Add “${occ.displayName}” as an alias of “${overrideTarget.name}”`,
                          `「${occ.displayName}」を「${overrideTarget.name}」の別名に登録`,
                        )}
                      />
                    </div>
                  )}
                  {hasDetails && (
                    <details className="cast-group-quote-details">
                      <summary className="cast-group-details-summary pi-focusable">
                        <ChevronRight size={13} className="cast-group-chevron" aria-hidden="true" />
                        {text('原文', 'Excerpt', '原文')}
                      </summary>
                      <div className="cast-group-quote-body">
                        {presentStateFields.length > 0 && (
                          <ul className="cast-group-state-list">
                            {presentStateFields.map(field => (
                              <li key={field}>
                                <span className="cast-group-state-label">{text(...STATE_FIELD_LABELS[field])}{text('：', ': ', '：')}</span>
                                <span className="cast-group-state-value">{occ.currentState[field]}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {occ.evidenceText && <blockquote className="cast-group-quote">{occ.evidenceText}</blockquote>}
                      </div>
                    </details>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      </div>
    </InkDialog>
  )
}
