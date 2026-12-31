const FORBIDDEN_ITEM_CHAR_GROUPS = {
  ideographicComma: '、',
  semicolons: [';', '；'],
  lineBreaks: ['\r', '\n'],
} as const

function escapeRegExpCharClass(char: string): string {
  if (char === '\r') return '\\r'
  if (char === '\n') return '\\n'
  return char.replace(/[\\\]^-]/gu, '\\$&')
}

export const FORBIDDEN_ITEM_CHAR_LIST = [
  FORBIDDEN_ITEM_CHAR_GROUPS.ideographicComma,
  ...FORBIDDEN_ITEM_CHAR_GROUPS.semicolons,
  ...FORBIDDEN_ITEM_CHAR_GROUPS.lineBreaks,
] as const

export const FORBIDDEN_ITEM_CHARS = new RegExp(
  `[${FORBIDDEN_ITEM_CHAR_LIST.map(escapeRegExpCharClass).join('')}]`,
  'u',
)

export const KEY_ITEM_NAME_RULE = {
  'zh-CN': `keyItemsDelta[].item 每条只写一件物品的名称，禁止使用顿号（${FORBIDDEN_ITEM_CHAR_GROUPS.ideographicComma}）、分号（${FORBIDDEN_ITEM_CHAR_GROUPS.semicolons.join(' 或 ')}）或换行（CR/LF）。多件物品分条列出，只写正文能证实的变化，不要猜测归属或数量。`,
  'en-US': `In keyItemsDelta[].item, name one item per entry. Do not use ${FORBIDDEN_ITEM_CHAR_GROUPS.ideographicComma}, semicolons (${FORBIDDEN_ITEM_CHAR_GROUPS.semicolons.join(' or ')}), or line breaks (CR/LF). Use separate entries for separate items. Include only changes supported by the chapter. Do not guess ownership or quantities.`,
} as const
