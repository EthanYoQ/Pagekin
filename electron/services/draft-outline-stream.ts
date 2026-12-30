import { DRAFT_SHORT_OUTLINE_LIMIT } from '../../src/shared/draft-short-outline'

export function createOutlineStreamLimit() {
  let received = 0
  let start = 0
  let exceeds = visibleLimit()
  return {
    onFinalStart(offset: number) {
      start = offset
      exceeds = visibleLimit()
    },
    exceeded(chunk: string) {
      const skip = Math.max(0, start - received)
      received += chunk.length
      return exceeds(chunk.slice(skip))
    },
  }
}

function visibleLimit() {
  let count = 0
  let mode: 'start' | 'json' | 'string' | 'plain' = 'start'
  let prefix = ''
  let key = false
  let framing = 0
  let escape = ''
  let high = false

  function add(code: number) {
    if (!(high && code >= 0xdc00 && code <= 0xdfff)) count++
    high = code >= 0xd800 && code <= 0xdbff
  }

  return (chunk: string) => {
    for (let i = 0; i < chunk.length; i++) {
      const char = chunk[i]!
      if (mode !== 'plain' && (mode !== 'string' || !escape && char === '"')) {
        if (++framing > DRAFT_SHORT_OUTLINE_LIMIT) return true
      }
      if (mode === 'string') {
        if (escape) {
          escape += char
          if (escape[1] === 'u' && escape.length < 6) continue
          add(escape[1] === 'u' ? parseInt(escape.slice(2), 16) : char.charCodeAt(0))
          escape = ''
        } else if (char === '\\') escape = char
        else if (char === '"') {
          mode = 'json'
          if (key && count <= 'items'.length) count = 0
          key = false
          high = false
        } else add(char.charCodeAt(0))
      } else if (mode === 'plain') add(char.charCodeAt(0))
      else if (/\s/u.test(char)) continue
      else if (mode === 'start' && char === '{') {
        mode = 'json'
        key = true
      } else if (mode === 'start' && '```json'.startsWith(prefix + char.toLowerCase())) prefix += char.toLowerCase()
      else if (mode === 'json' && char === '"') mode = 'string'
      else if (mode === 'json' && ':,[]{}`'.includes(char)) key = false
      else {
        if (mode === 'start') count += prefix.length
        mode = 'plain'
        add(char.charCodeAt(0))
      }
      if (count > DRAFT_SHORT_OUTLINE_LIMIT) return true
    }
    return false
  }
}
