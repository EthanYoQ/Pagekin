import { useLocaleStore } from '../../../stores/locale-store'

export interface StageModelOption {
  id: string
  name?: string
  modelName: string
}

export interface StageModelSelectProps {
  id: string
  value: string | null
  models: readonly StageModelOption[]
  defaultModelId: string | null
  disabled?: boolean
  hint?: string
  onChange: (modelId: string | null) => void
}

export function StageModelSelect({
  id,
  value,
  models,
  defaultModelId,
  disabled = false,
  hint,
  onChange,
}: StageModelSelectProps) {
  const text = useLocaleStore(s => s.text)
  const defaultSuffix = text('（默认）', ' (default)', '（デフォルト）')
  return (
    <div className="pi-field">
      <label htmlFor={id}>
        {text('本次模型', 'Model for this run', '今回使うモデル')}
        {hint && <> <em>{hint}</em></>}
      </label>
      <select
        id={id}
        className="pi-input"
        value={value ?? ''}
        disabled={disabled || models.length === 0}
        onChange={event => onChange(event.target.value || null)}
      >
        <option value="" disabled>{text('请选择 AI 模型', 'Select an AI model', 'AIモデルを選択')}</option>
        {models.map(model => (
          <option key={model.id} value={model.id}>
            {(model.name || model.modelName) + (model.id === defaultModelId ? defaultSuffix : '')}
          </option>
        ))}
      </select>
    </div>
  )
}
