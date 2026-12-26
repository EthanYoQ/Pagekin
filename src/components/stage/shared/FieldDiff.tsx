import { useMemo } from 'react'
import { diffProse } from '../history/version-diff'

export interface FieldDiffProps {
  before: string
  after: string
  className?: string
}

type DiffSegment = ReturnType<typeof diffProse>['paragraphs'][number][number]

function renderSegment(segment: DiffSegment, key: number) {
  if (segment.kind === 'added') return <ins key={key}>{segment.text}</ins>
  if (segment.kind === 'removed') return <del key={key}>{segment.text}</del>
  return <span key={key}>{segment.text}</span>
}

export function FieldDiff({ before, after, className }: FieldDiffProps) {
  const diff = useMemo(() => diffProse(before, after), [before, after])
  return (
    <div className={className ? `stage-field-diff ${className}` : 'stage-field-diff'}>
      {diff.paragraphs.map((paragraph, index) => (
        <p key={index}>
          {paragraph.map((segment, part) => renderSegment(segment, part))}
        </p>
      ))}
    </div>
  )
}
