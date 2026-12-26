export const DRAFT_SOURCES = ['write', 'rewrite', 'author'] as const

export type DraftSource = (typeof DRAFT_SOURCES)[number]

export function isDraftSource(value: unknown): value is DraftSource {
  return typeof value === 'string' && (DRAFT_SOURCES as readonly string[]).includes(value)
}
