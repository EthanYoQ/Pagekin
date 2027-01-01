import { useId } from 'react'
import type { ModelProfile } from '../../shared/ipc-channels'
import { useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'

export interface RunModelFieldProps {
  generationModels: readonly ModelProfile[]
  defaultModelId: string | null
  selectedModelId: string | null
  error: string | null
  disabled?: boolean
  onSelect: (modelId: string | null) => void
  onOpenSettings: () => void
}

export function RunModelField({
  generationModels,
  defaultModelId,
  selectedModelId,
  error,
  disabled = false,
  onSelect,
  onOpenSettings,
}: RunModelFieldProps) {
  const text = useLocaleStore(s => s.text)
  const fieldId = useId()
  const errorId = useId()
  const selectedModel = generationModels.find(model => model.id === selectedModelId) ?? null

  return (
    <div className="pi-field">
      <label htmlFor={fieldId}>
        {text('本次模型', 'Model for this run', '今回使うモデル')} <em>{text('只用于这一次', 'This run only', '今回のみ')}</em>
      </label>
      <select
        id={fieldId}
        className="pi-input"
        value={selectedModel?.id ?? ''}
        disabled={disabled || generationModels.length === 0}
        aria-describedby={error ? errorId : undefined}
        onChange={event => onSelect(event.target.value || null)}
      >
        <option value="" disabled>{text('请选择 AI 模型', 'Select an AI model', 'AIモデルを選択')}</option>
        {generationModels.map(model => (
          <option key={model.id} value={model.id}>
            {model.name || model.modelName}{model.id === defaultModelId ? text('（默认）', ' (default)', '（デフォルト）') : ''}
          </option>
        ))}
      </select>
      {error && (
        <div className="flex items-center justify-between gap-2">
          <p id={errorId} className="stage-dialog-error m-0 text-xs text-[var(--danger)]" role="alert">{error}</p>
          {generationModels.length === 0 && (
            <Button variant="secondary" size="sm" disabled={disabled} onClick={onOpenSettings}>
              {text('去设置', 'Open settings', '設定を開く')}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
