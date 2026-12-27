import { useRef, type KeyboardEvent } from 'react'

export interface SegmentOption<T extends string> {
  value: T
  label: string
  disabled?: boolean
  testId?: string
}

interface SegmentedControlProps<T extends string> {
  label: string
  options: readonly SegmentOption<T>[]
  value: T
  onChange: (value: T) => void
}

const KEYS: Record<string, (index: number, count: number) => number> = {
  ArrowRight: (index, count) => (index + 1) % count,
  ArrowDown: (index, count) => (index + 1) % count,
  ArrowLeft: (index, count) => (index - 1 + count) % count,
  ArrowUp: (index, count) => (index - 1 + count) % count,
  Home: () => 0,
  End: (_, count) => count - 1,
}

export function SegmentedControl<T extends string>({ label, options, value, onChange }: SegmentedControlProps<T>) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const enabledIndices = options.flatMap((option, index) => option.disabled ? [] : [index])
  const selectedIndex = options.findIndex(option => option.value === value)
  const focusableIndex = selectedIndex >= 0 && !options[selectedIndex].disabled
    ? selectedIndex
    : (enabledIndices[0] ?? -1)

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const move = KEYS[event.key]
    if (!move || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (enabledIndices.length <= 1) return
    event.preventDefault()
    const currentPos = Math.max(0, enabledIndices.indexOf(focusableIndex))
    const nextPos = move(currentPos, enabledIndices.length)
    const nextIndex = enabledIndices[nextPos]
    onChange(options[nextIndex].value)
    buttons.current[nextIndex]?.focus()
  }

  return (
    <div className="pi-seg" role="group" aria-label={label} onKeyDown={onKeyDown}>
      {options.map((option, index) => (
        <button
          key={option.value}
          ref={element => { buttons.current[index] = element }}
          type="button"
          className="pi-seg-item"
          aria-pressed={option.value === value}
          data-testid={option.testId}
          disabled={option.disabled}
          tabIndex={index === focusableIndex ? 0 : -1}
          onClick={() => { if (!option.disabled) onChange(option.value) }}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
