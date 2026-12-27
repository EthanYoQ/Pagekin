import { useEffect, useRef, type ReactNode, type Ref } from 'react'
import { Check as CheckIcon, Minus } from 'lucide-react'

interface CheckProps {
  checked: boolean
  indeterminate?: boolean
  onChange: (checked: boolean) => void
  onFocus?: () => void
  inputRef?: Ref<HTMLInputElement>
  label: ReactNode
  kind?: 'checkbox' | 'switch'
  disabled?: boolean
}

function assignRef(ref: Ref<HTMLInputElement> | undefined, node: HTMLInputElement | null): void {
  if (!ref) return
  if (typeof ref === 'function') ref(node)
  else ref.current = node
}

export function Check({ checked, indeterminate = false, onChange, onFocus, inputRef, label, kind = 'checkbox', disabled }: CheckProps) {
  const localRef = useRef<HTMLInputElement>(null)
  const mixed = kind === 'checkbox' && indeterminate && !checked

  useEffect(() => {
    if (localRef.current) localRef.current.indeterminate = mixed
  }, [mixed])

  return (
    <label className="pi-check">
      <input
        ref={node => {
          localRef.current = node
          assignRef(inputRef, node)
        }}
        type="checkbox"
        role={kind === 'switch' ? 'switch' : undefined}
        className="pi-check-input"
        checked={checked}
        disabled={disabled}
        onFocus={onFocus}
        onChange={(event) => onChange(event.target.checked)}
      />
      {kind === 'switch'
        ? <span className="pi-switch" aria-hidden />
        : (
            <span className="pi-check-box" aria-hidden>
              {mixed ? <Minus strokeWidth={3} /> : <CheckIcon strokeWidth={3} />}
            </span>
          )}
      <span className="pi-check-label">{label}</span>
    </label>
  )
}
