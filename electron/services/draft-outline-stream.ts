import { DRAFT_SHORT_OUTLINE_LIMIT } from '../../src/shared/draft-short-outline'

export function createOutlineStreamLimit() {
  let count = 0
  let mode: 'start' | 'object' | 'key' | 'array' | 'item' | 'plain' = 'start'
  let escape = ''
  let high = false

  function add(code: number) {
    if (!(high && code >= 0xdc00 && code <= 0xdfff)) count++
    high = code >= 0xd800 && code <= 0xdbff
  }

  return (chunk: string) => {
    for (let i = 0; i < chunk.length; i++) {
      const char = chunk[i]!
      if (mode === 'item' || mode === 'key') {
        if (escape) {
          escape += char
          if (escape[1] === 'u' && escape.length < 6) continue
          if (mode === 'item') add(escape[1] === 'u' ? parseInt(escape.slice(2), 16) : char.charCodeAt(0))
          escape = ''
        } else if (char === '\\') escape = char
        else if (char === '"') {
          mode = mode === 'key' ? 'object' : 'array'
          high = false
        } else if (mode === 'item') add(char.charCodeAt(0))
      } else if (mode === 'plain') add(char.charCodeAt(0))
      else if (/\s/u.test(char)) continue
      else if (mode === 'start' && char === '{') mode = 'object'
      else if (mode === 'object' && char === '"') mode = 'key'
      else if (mode === 'object' && char === '[') mode = 'array'
      else if (mode === 'array' && char === '"') mode = 'item'
      else if (!':,]}'.includes(char)) {
        mode = 'plain'
        add(char.charCodeAt(0))
      }
      if (count > DRAFT_SHORT_OUTLINE_LIMIT) return true
    }
    return false
  }
}
