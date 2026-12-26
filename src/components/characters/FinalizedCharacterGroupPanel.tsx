import { useState } from 'react'
import { ChevronRight, Layers, Split } from 'lucide-react'
import type { LocalizedText } from '../../i18n/core'
import type {
  CharacterStaticFields,
  PendingFinalizedCharacterGroup,
  PendingFinalizedCharacterOccurrence,
} from '../../shared/character-proposal'
import { CHARACTER_ROLES, getCharacterRoleLabels, type CharacterRole } from '../../shared/character-role'
import { CHARACTER_STATE_TEXT_FIELDS } from '../../shared/character-roster'
import { pluralEn } from '../../shared/plural-en'
import { useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'
import { Check } from '../ui/Check'
import { NativeSelect } from '../ui/NativeSelect'
import { SegmentedControl } from '../ui/SegmentedControl'
import {
  buildMapGroupInput,
  canAddGroupAlias,
  formatIdentityOptionLabel,
  type IdentityOption,
} from './finalized-character-group-helpers'
import { OccurrenceStateDetails, SplitOccurrenceCard } from './FinalizedCharacterGroupSplitCard'
import type { ResolveFinalizedGroupInput } from './use-pending-character-proposals'
import './finalized-character-group.css'

type ProfileTextKey = 'gender' | 'age' | 'appearance' | 'personality' | 'background'

const PROFILE_TEXT_FIELDS: readonly [ProfileTextKey, string, string, string, 'normal' | 'span2' | 'wide'][] = [
  ['gender', '性别', 'Gender', '性別', 'normal'],
  ['age', '年龄', 'Age', '年齢', 'normal'],
  ['appearance', '外貌', 'Appearance', '外見', 'span2'],
  ['personality', '性格', 'Personality', '性格', 'span2'],
  ['background', '背景', 'Background', '背景', 'wide'],
]

interface FinalizedCharacterGroupPanelProps {
  group: PendingFinalizedCharacterGroup
  identities: readonly IdentityOption[]
  disabled?: boolean
  laterDisabled?: boolean
  onResolve(input: ResolveFinalizedGroupInput): void
  onLater(): void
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

function initialDraftProfile(group: PendingFinalizedCharacterGroup): Record<ProfileTextKey, string> {
  return {
    gender: group.mergedProfile.gender ?? '',
    age: group.mergedProfile.age ?? '',
    appearance: group.mergedProfile.appearance ?? '',
    personality: group.mergedProfile.personality ?? '',
    background: group.mergedProfile.background ?? '',
  }
}

function profileFieldClass(span: 'normal' | 'span2' | 'wide'): string {
  if (span === 'wide') return 'pi-field cast-group-field cast-group-field-wide'
  if (span === 'span2') return 'pi-field cast-group-field cast-group-field-span2'
  return 'pi-field cast-group-field'
}

function confirmActionLabel(mode: 'create' | 'map', chapterCount: number, text: LocalizedText): string {
  if (mode === 'create') {
    return chapterCount > 1
      ? text(`新建并合并 ${chapterCount} 章状态`, `Create & merge ${chapterCount} ${pluralEn(chapterCount, 'chapter')}`, `作成して${chapterCount}章分を統合`)
      : text('新建角色', 'Create character', '人物を作成')
  }
  return chapterCount > 1
    ? text(`归入并合并 ${chapterCount} 章状态`, `Merge ${chapterCount} ${pluralEn(chapterCount, 'chapter')}`, `${chapterCount}章分を統合`)
    : text('归入已有角色', 'Merge into character', '既存人物に統合')
}

export function FinalizedCharacterGroupPanel({
  group,
  identities,
  disabled = false,
  laterDisabled,
  onResolve,
  onLater,
}: FinalizedCharacterGroupPanelProps) {
  const text = useLocaleStore(s => s.text)
  const roleLabel = (role: string | undefined) => {
    if (!role) return undefined
    const { zhCN, enUS, jaJP } = getCharacterRoleLabels(role)
    return text(zhCN, enUS, jaJP)
  }

  const occurrenceSignature = `${group.groupKey}|${group.occurrences.map(occ => `${occ.proposalBatchId}:${occ.selectionKey}`).join('|')}`
  const singleMatchedId = group.candidateIds.length === 1 && identities.some(i => i.characterId === group.candidateIds[0])
    ? group.candidateIds[0]!
    : ''
  const [trackedSignature, setTrackedSignature] = useState(occurrenceSignature)
  const [trackedSingleMatchedId, setTrackedSingleMatchedId] = useState(singleMatchedId)
  const [selectionTouched, setSelectionTouched] = useState(false)
  const [splitMode, setSplitMode] = useState(false)
  const [mode, setMode] = useState<'create' | 'map'>(singleMatchedId ? 'map' : 'create')
  const [targetId, setTargetId] = useState(singleMatchedId || identities[0]?.characterId || '')
  const [addAlias, setAddAlias] = useState(true)
  const [draftName, setDraftName] = useState(group.displayName)
  const [draftRole, setDraftRole] = useState<CharacterRole | ''>(group.mergedProfile.role ?? '')
  const [draftProfile, setDraftProfile] = useState<Record<ProfileTextKey, string>>(() => initialDraftProfile(group))

  if (trackedSignature !== occurrenceSignature) {
    setTrackedSignature(occurrenceSignature)
    setTrackedSingleMatchedId(singleMatchedId)
    setSelectionTouched(false)
    if (group.occurrences.length <= 1 && splitMode) setSplitMode(false)
    setMode(singleMatchedId ? 'map' : 'create')
    setTargetId(singleMatchedId || identities[0]?.characterId || '')
    setAddAlias(true)
    setDraftName(group.displayName)
    setDraftRole(group.mergedProfile.role ?? '')
    setDraftProfile(initialDraftProfile(group))
  } else {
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
    group.mergedProfile.role || PROFILE_TEXT_FIELDS.some(([key]) => Boolean(group.mergedProfile[key])),
  )
  const allRefs = group.occurrences.map(occ => ({ proposalBatchId: occ.proposalBatchId, selectionKey: occ.selectionKey }))

  const metaLine = text(
    `首次出场 第 ${group.firstChapter} 章 · 共 ${group.chapterCount} 章动态证据`,
    `First appears Ch. ${group.firstChapter} · ${group.chapterCount} ${pluralEn(group.chapterCount, 'chapter')} of state evidence`,
    `初登場 第${group.firstChapter}章 · 全${group.chapterCount}章の状態記録`,
  )

  const handleConfirm = () => {
    if (mode === 'create') {
      const trimmedName = draftName.trim()
      if (!trimmedName) return
      const fields: CharacterStaticFields = { name: trimmedName }
      if (draftRole) fields.role = draftRole
      for (const [key] of PROFILE_TEXT_FIELDS) {
        const val = draftProfile[key].trim()
        if (val) fields[key] = val
      }
      onResolve({ action: 'create', items: allRefs, fields })
      return
    }
    if (!selectedTarget) return
    onResolve(buildMapGroupInput({
      items: allRefs,
      target: selectedTarget,
      displayName: group.displayName,
      addAlias,
      fields: group.mergedProfile,
    }))
  }

  return (
    <section
      className="cast-group-panel"
      aria-label={text(`定稿人物聚合决策：${group.displayName}`, `Grouped finalized character decision: ${group.displayName}`, `定稿人物の統合確認：${group.displayName}`)}
    >
      <div className="cast-group-head">
        <div className="cast-group-title-wrap">
          <h4 className="cast-group-title">{group.displayName}</h4>
          <span className="cast-group-meta">{metaLine}</span>
        </div>
        {(splitMode || group.occurrences.length > 1) && (
          <Button
            variant="text"
            size="sm"
            disabled={disabled}
            onClick={() => setSplitMode(current => !current)}
          >
            {splitMode ? <Layers size={14} aria-hidden /> : <Split size={14} aria-hidden />}
            {splitMode
              ? text('返回合并视图', 'Back to merged view', '統合表示に戻る')
              : text('拆分为逐章处理', 'Split by chapter', '章ごとに分けて処理')}
          </Button>
        )}
      </div>

      {matchedNames.length > 0 && (
        <p className="cast-group-hint">
          {text(`已有匹配角色：${matchedNames.join('、')}`, `Existing match: ${matchedNames.join(', ')}`, `既存の候補：${matchedNames.join('、')}`)}
        </p>
      )}

      {splitMode ? (
        <div className="cast-group-split-list">
          <p className="cast-group-hint">
            {text('逐章单独处理：每章可分别新建、归入已有角色或忽略，不影响其余章节。', 'Handle each chapter separately without affecting other chapters.', '章ごとに新規作成・既存統合・無視を選べます。他の章には影響しません。')}
          </p>
          {group.occurrences.map(occ => (
            <SplitOccurrenceCard
              key={`${occ.proposalBatchId}:${occ.selectionKey}`}
              occ={occ}
              identities={identities}
              disabled={disabled}
              roleLabel={roleLabel}
              onResolve={onResolve}
            />
          ))}
          <div className="cast-suggestion-decide">
            <Button variant="text" size="sm" disabled={laterDisabled ?? disabled} onClick={onLater}>
              {text('以后再说', 'Decide later', '後で決める')}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="cast-group-mode">
            <SegmentedControl
              label={text('处理方式', 'Resolution mode', '処理方法')}
              value={mode}
              onChange={nextMode => {
                setSelectionTouched(true)
                setMode(nextMode)
              }}
              options={[
                {
                  value: 'create',
                  label: group.chapterCount > 1
                    ? text('新建角色并合并', 'Create & merge', '新規作成して統合')
                    : text('新建独立角色', 'Create character', '新規人物として追加'),
                },
                {
                  value: 'map',
                  label: text('归入已有角色', 'Merge into existing', '既存人物に統合'),
                  disabled: identities.length === 0,
                },
              ]}
            />
          </div>

          {mode === 'create' ? (
            <div className="cast-group-profile">
              <div className="cast-group-section-title">
                {text('轻量档案初稿（可微调）', 'Light profile draft (editable)', 'プロフィール下書き（編集可）')}
              </div>
              <div className="cast-group-profile-grid">
                <label className="pi-field cast-group-field">
                  <span>{text('姓名', 'Name', '名前')}</span>
                  <input
                    className="pi-input cast-group-input"
                    aria-label={text('人物姓名', 'Character name', '人物名')}
                    disabled={disabled}
                    value={draftName}
                    onChange={event => setDraftName(event.target.value)}
                  />
                </label>
                <label className="pi-field cast-group-field">
                  <span>{text('角色定位', 'Role', '役割')}</span>
                  <NativeSelect
                    aria-label={text('角色定位', 'Role', '役割')}
                    disabled={disabled}
                    value={draftRole}
                    onChange={event => setDraftRole(event.target.value as CharacterRole | '')}
                  >
                    <option value="">{text('未指定', 'Unspecified', '未指定')}</option>
                    {CHARACTER_ROLES.map(role => (
                      <option key={role} value={role}>{roleLabel(role)}</option>
                    ))}
                  </NativeSelect>
                </label>
                {PROFILE_TEXT_FIELDS.map(([key, zh, en, ja, span]) => (
                  <label
                    key={key}
                    className={profileFieldClass(span)}
                  >
                    <span>{text(zh, en, ja)}</span>
                    <input
                      className="pi-input cast-group-input"
                      aria-label={text(zh, en, ja)}
                      placeholder={text('正文未提及，可留空', 'Not stated in prose', '本文に記載なし')}
                      disabled={disabled}
                      value={draftProfile[key]}
                      onChange={event => setDraftProfile(prev => ({ ...prev, [key]: event.target.value }))}
                    />
                  </label>
                ))}
              </div>
            </div>
          ) : (
            <div className="cast-group-map">
              <label className="pi-field cast-group-field">
                <span>{text('归入目标角色', 'Target character', '統合先の人物')}</span>
                <NativeSelect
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
              </label>
              {aliasEligible && (
                <Check
                  checked={addAlias}
                  onChange={setAddAlias}
                  disabled={disabled}
                  label={text(`将「${group.displayName}」记为该角色别名`, `Add “${group.displayName}” as an alias`, `「${group.displayName}」をこの人物の別名に登録`)}
                />
              )}
              {hasMergedStaticProfile && (
                <div className="cast-group-profile-preview">
                  <div className="cast-group-section-title">
                    {text('提取到的静态初稿（仅补充空白项，不覆盖已有设定）', 'Extracted profile (fills empty fields only)', '抽出プロフィール（空欄のみ補完）')}
                  </div>
                  <ul className="cast-group-state-list">
                    {group.mergedProfile.role && (
                      <li>
                        <span className="cast-group-state-label">{text('角色定位：', 'Role: ', '役割：')}</span>
                        <span className="cast-group-state-value">{roleLabel(group.mergedProfile.role)}</span>
                      </li>
                    )}
                    {PROFILE_TEXT_FIELDS.map(([key, zh, en, ja]) => group.mergedProfile[key] ? (
                      <li key={key}>
                        <span className="cast-group-state-label">{text(`${zh}：`, `${en}: `, `${ja}：`)}</span>
                        <span className="cast-group-state-value">{group.mergedProfile[key]}</span>
                      </li>
                    ) : null)}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="cast-group-chapters">
            <div className="cast-group-section-title">
              {text(
                `按章动态证据（共 ${group.chapterCount} 章，按章号升序写入时间线）`,
                `Chapter state evidence (${group.chapterCount} ${pluralEn(group.chapterCount, 'chapter')}, replayed in chapter order)`,
                `章別の状態記録（全${group.chapterCount}章・章順にタイムラインへ反映）`,
              )}
            </div>
            <div className="cast-group-chapter-list">
              {group.occurrences.map((occ, index) => (
                <details
                  key={`${occ.proposalBatchId}:${occ.selectionKey}`}
                  className="cast-group-chapter"
                  open={index === 0}
                >
                  <summary className="cast-group-chapter-summary">
                    <ChevronRight size={14} className="cast-group-chevron" aria-hidden />
                    <span className="cast-group-chapter-num">
                      {text(`第 ${occ.chapterNumber} 章`, `Ch. ${occ.chapterNumber}`, `第${occ.chapterNumber}章`)}
                    </span>
                    <span className="cast-group-chapter-preview">{summarizeOccurrence(occ)}</span>
                  </summary>
                  <OccurrenceStateDetails occ={occ} text={text} />
                </details>
              ))}
            </div>
          </div>

          <div className="cast-suggestion-decide">
            <Button variant="text" size="sm" disabled={laterDisabled ?? disabled} onClick={onLater}>
              {text('以后再说', 'Decide later', '後で決める')}
            </Button>
            <Button
              variant="text"
              size="sm"
              disabled={disabled}
              onClick={() => onResolve({ action: 'reject', items: allRefs })}
            >
              {text('忽略', 'Ignore', '無視')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={disabled || (mode === 'create' ? !draftName.trim() : !selectedTarget)}
              onClick={handleConfirm}
            >
              {confirmActionLabel(mode, group.chapterCount, text)}
            </Button>
          </div>
        </>
      )}
    </section>
  )
}
