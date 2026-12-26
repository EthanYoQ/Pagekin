import { stripDraftThinkingTags } from './draft-visible-text'

function unwrapCodeFence(text: string): string {
  const trimmed = text.trim()
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed)
  return match ? match[1]!.trim() : trimmed
}

export function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

export function parseJsonObjectEnvelope(raw: string): Record<string, unknown> | null {
  const cleaned = unwrapCodeFence(stripDraftThinkingTags(raw))
  if (!cleaned) return null
  try {
    return asPlainRecord(JSON.parse(cleaned))
  } catch {
    return null
  }
}
