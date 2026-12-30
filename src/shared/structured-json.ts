export function unwrapCodeFence(text: string): string {
  const trimmed = text.trim()
  const open = /^```(?:json)?/iu.exec(trimmed)
  if (!open || trimmed.length < open[0].length + 3 || !trimmed.endsWith('```')) return trimmed
  return trimmed.slice(open[0].length, -3).trim()
}

export function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function parseStrictPlainRecord(text: string): Record<string, unknown> | null {
  if (!text) return null
  try {
    return asPlainRecord(JSON.parse(text))
  } catch {
    return null
  }
}

export function parseJsonObjectEnvelope(raw: string): Record<string, unknown> | null {
  const candidate = unwrapCodeFence(raw)
  if (!candidate) return null

  const direct = parseStrictPlainRecord(candidate)
  if (direct) return direct
  if (candidate.startsWith('{') || candidate.startsWith('[')) return null

  const afterLeadingThink = candidate.replace(/^(?:\s*<think>[\s\S]*?<\/think>)+\s*/iu, '')
  if (afterLeadingThink !== candidate) {
    const parsed = parseStrictPlainRecord(unwrapCodeFence(afterLeadingThink))
    if (parsed) return parsed
    if (afterLeadingThink.startsWith('{') || afterLeadingThink.startsWith('[')) return null
  }

  const closingTag = /<\/think>/giu
  let match: RegExpExecArray | null
  while ((match = closingTag.exec(afterLeadingThink)) !== null) {
    const afterClose = unwrapCodeFence(afterLeadingThink.slice(match.index + match[0].length))
    const parsed = parseStrictPlainRecord(afterClose)
    if (parsed) return parsed
  }

  return null
}
