import { useMemo } from 'react'
import { diffProse } from '../history/version-diff'

export interface FieldDiffProps {
  before: string
  after: string
  className?: string
}

export function FieldDiff({ before, after, className }: FieldDiffProps) {
  const diff = useMemo(() => diffProse(before, after), [before, after])
  return (
    <div className={className ? `stage-field-diff ${className}` : 'stage-field-diff'}>
      {diff.paragraphs.map((paragraph, index) => (
        <p key={index}>
          {paragraph.map((segment, part) => (
            segment.kind === 'added'
              ? <ins key={part}>{segment.text}</ins>
              : segment.kind === 'removed'
                ? <del key={part}>{segment.text}</del>
                : <span key={part}>{segment.text}</span>
          ))}
        </p>
      ))}
    </div>
  )
}
