import { useState } from 'react'
import type { LocalizedText } from '../../i18n/core'
import type {
  FinalizedProposalItemRef,
  PendingFinalizedCharacterOccurrence,
} from '../../shared/character-proposal'
import { CHARACTER_STATE_TEXT_FIELDS } from '../../shared/character-roster'
import { useLocaleStore } from '../../stores/locale-store'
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

export function OccurrenceStateDetails({ occ, text }: { occ: PendingFinalizedCharacterOccurrence; text: LocalizedText }) {
  const presentFields = CHARACTER_STATE_TEXT_FIELDS.filter(field => Boolean(occ.currentState[field]))
  return (
    <div className="cast-group-chapter-body">
      {presentFields.length > 0 && (
        <ul className="cast-group-state-list">
          {presentFields.map(field => (
            <li key={field}>
              <span className="cast-group-state-label">{text(...STATE_FIELD_LABELS[field])}{text('：', ': ', '：')}</span>
              <span className="cast-group-state-value">{occ.currentState[field]}</span>
            </li>
          ))}
        </ul>
      )}
      {occ.evidenceText && <blockquote className="cast-suggestion-quote">{occ.evidenceText}</blockquote>}
    </div>
  )
}

export function SplitOccurrenceCard({
  occ,
  identities,
  disabled,
  roleLabel,
  onResolve,
}: {
  occ: PendingFinalizedCharacterOccurrence
  identities: readonly IdentityOption[]
  disabled: boolean
  roleLabel: (role: string | undefined) => string | undefined
  onResolve(input: ResolveFinalizedGroupInput): void
}) {
  const text = useLocaleStore(s => s.text)
  const defaultActionValue = occ.candidateIds.length === 1 && identities.some(i => i.characterId === occ.candidateIds[0])
    ? `map:${occ.candidateIds[0]}`
    : 'create'
  const [trackedDefaultAction, setTrackedDefaultAction] = useState(defaultActionValue)
  const [selectionTouched, setSelectionTouched] = useState(false)
  const [actionValue, setActionValue] = useState(defaultActionValue)
  const [addAlias, setAddAlias] = useState(true)

  if (trackedDefaultAction !== defaultActionValue) {
    setTrackedDefaultAction(defaultActionValue)
    if (!selectionTouched) {
      setActionValue(defaultActionValue)
      setAddAlias(true)
    }
  }

  const mappedId = actionValue.startsWith('map:') ? actionValue.slice(4) : ''
  const mappedTarget = mappedId ? identities.find(i => i.characterId === mappedId) : undefined
  const missingMapTarget = actionValue.startsWith('map:') && !mappedTarget
  const aliasEligible = canAddGroupAlias(occ.displayName, mappedTarget)
  const itemRef: FinalizedProposalItemRef = { proposalBatchId: occ.proposalBatchId, selectionKey: occ.selectionKey }

  return (
    <div className="cast-group-split-item" data-chapter={occ.chapterNumber}>
      <div className="cast-group-split-head">
        <strong>{text(`第 ${occ.chapterNumber} 章`, `Chapter ${occ.chapterNumber}`, `第${occ.chapterNumber}章`)} · {occ.displayName}</strong>
      </div>
      <OccurrenceStateDetails occ={occ} text={text} />
      <div className="cast-group-split-controls">
        <NativeSelect
          aria-label={text(`第 ${occ.chapterNumber} 章处理方式：${occ.displayName}`, `Chapter ${occ.chapterNumber} action: ${occ.displayName}`, `第${occ.chapterNumber}章の処理：${occ.displayName}`)}
          disabled={disabled}
          value={actionValue}
          onChange={event => {
            setSelectionTouched(true)
            setActionValue(event.target.value)
          }}
        >
          {missingMapTarget && (
            <option value={actionValue} disabled>
              {text('原目标角色已移除，请重新选择', 'Selected target was removed; choose another action', '選択先の人物は削除されました。別の操作を選んでください')}
            </option>
          )}
          <option value="create">{text('新建独立角色', 'Create separate character', '新しい人物として作成')}</option>
          {identities.map(identity => (
            <option key={identity.characterId} value={`map:${identity.characterId}`}>
              {text('归入：', 'Merge into: ', '統合先：')}{formatIdentityOptionLabel(identity, roleLabel)}
            </option>
          ))}
        </NativeSelect>
        {aliasEligible && (
          <Check
            checked={addAlias}
            onChange={setAddAlias}
            disabled={disabled}
            label={text(`将「${occ.displayName}」记为别名`, `Add “${occ.displayName}” as alias`, `「${occ.displayName}」を別名に登録`)}
          />
        )}
        <div className="cast-group-split-actions">
          <Button
            variant="text"
            size="sm"
            disabled={disabled}
            onClick={() => onResolve({ action: 'reject', items: [itemRef] })}
          >
            {text('忽略本章', 'Ignore chapter', 'この章を無視')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={disabled || missingMapTarget}
            onClick={() => {
              if (mappedTarget) {
                onResolve(buildMapGroupInput({
                  items: [itemRef],
                  target: mappedTarget,
                  displayName: occ.displayName,
                  addAlias,
                  fields: extractMutableProfileFields(occ.fields),
                }))
              } else if (actionValue === 'create') {
                onResolve({
                  action: 'create',
                  items: [itemRef],
                  fields: occ.fields,
                })
              }
            }}
          >
            {text('确认本章', 'Apply chapter', 'この章を確定')}
          </Button>
        </div>
      </div>
    </div>
  )
}
