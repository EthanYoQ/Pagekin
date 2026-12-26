import { describe, expect, it } from 'vitest'
import { parseJsonObjectEnvelope } from '../structured-json'

describe('parseJsonObjectEnvelope', () => {
  it('preserves literal <think> tags inside JSON string values verbatim', () => {
    expect(parseJsonObjectEnvelope('{"text":"A<think>B</think>C"}')).toEqual({
      text: 'A<think>B</think>C',
    })
    expect(parseJsonObjectEnvelope('```json\n{"text":"A<think>B</think>C"}\n```')).toEqual({
      text: 'A<think>B</think>C',
    })
  })

  it('rejects malformed JSON with embedded think tags instead of stitching tokens together', () => {
    expect(parseJsonObjectEnvelope('{"chapterNumber": 1<think>x</think>1}')).toBeNull()
    expect(parseJsonObjectEnvelope('```json\n{"chapterNumber": 1<think>x</think>1}\n```')).toBeNull()
    expect(parseJsonObjectEnvelope('<think>plan</think>\n{"chapterNumber": 1<think>x</think>1}')).toBeNull()
  })

  it('parses leading paired think blocks and orphan closing think preambles while preserving inner string tags', () => {
    expect(parseJsonObjectEnvelope('<think>reasoning</think>\n```json\n{"a":1}\n```')).toEqual({ a: 1 })
    expect(parseJsonObjectEnvelope('reasoning</think>\n{"a":1}')).toEqual({ a: 1 })
    expect(parseJsonObjectEnvelope('<think>reasoning</think>\n{"text":"A<think>B</think>C"}')).toEqual({
      text: 'A<think>B</think>C',
    })
    expect(parseJsonObjectEnvelope('reasoning</think>\n```json\n{"text":"A<think>B</think>C"}\n```')).toEqual({
      text: 'A<think>B</think>C',
    })
  })

  it('rejects array envelopes with or without leading thinking preambles', () => {
    expect(parseJsonObjectEnvelope('[{"a":1}]')).toBeNull()
    expect(parseJsonObjectEnvelope('reasoning</think>\n[{"a":1}]')).toBeNull()
  })

  it('handles unclosed fences with long whitespace runs and short backtick sequences linearly without corruption', () => {
    expect(parseJsonObjectEnvelope(`\`\`\`json${' '.repeat(5000)}`)).toBeNull()
    expect(parseJsonObjectEnvelope(`\`\`\`json${' '.repeat(5000)}x`)).toBeNull()
    expect(parseJsonObjectEnvelope('````')).toBeNull()
    expect(parseJsonObjectEnvelope('`````')).toBeNull()
    expect(parseJsonObjectEnvelope('``````')).toBeNull()
    expect(parseJsonObjectEnvelope('```json```')).toBeNull()
    expect(parseJsonObjectEnvelope('```json\n{}\n```')).toEqual({})
  })
})
