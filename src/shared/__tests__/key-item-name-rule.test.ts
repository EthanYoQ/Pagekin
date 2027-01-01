import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REPO_ROOT, repoSourceFiles } from '../../../test/helpers/repo-source-files'
import { FinalizedKeyItemSeparatorError, parseKeyItemsDelta } from '../character-key-items-merge'
import {
  FORBIDDEN_ITEM_CHAR_LIST,
  FORBIDDEN_ITEM_CHARS,
  KEY_ITEM_NAME_RULE,
} from '../key-item-name-rule'

function nonTestSourceFiles(rootDir: string): string[] {
  return repoSourceFiles(rootDir).filter(file =>
    !file.includes('/__tests__/')
    && /\.[cm]?[jt]sx?$/u.test(file)
    && !/\.(?:test|spec|browser)\.[cm]?[jt]sx?$/u.test(file),
  )
}

describe('key-item-name-rule 单一真相源', () => {
  it('FORBIDDEN_ITEM_CHARS 与历史正则 /[、;；\\r\\n]/u 在全量边界字符上行为完全一致且无状态', () => {
    const expectedPattern = /[、;；\r\n]/u
    expect(FORBIDDEN_ITEM_CHARS.source).toBe(expectedPattern.source)
    expect(FORBIDDEN_ITEM_CHARS.flags).toBe('u')
    expect(FORBIDDEN_ITEM_CHAR_LIST).toEqual(['、', ';', '；', '\r', '\n'])

    const probeChars = [
      ...FORBIDDEN_ITEM_CHAR_LIST,
      ',',
      '，',
      '.',
      '。',
      ':',
      '：',
      '(',
      ')',
      '（',
      '）',
      '[',
      ']',
      '【',
      '】',
      '"',
      '\'',
      '-',
      '—',
      '/',
      '\\',
      ' ',
      '\t',
      '玉',
      'A',
      '0',
    ]

    for (const ch of probeChars) {
      const sample = `玉佩${ch}钥匙`
      expect(FORBIDDEN_ITEM_CHARS.test(sample)).toBe(expectedPattern.test(sample))
      expect(sample.match(FORBIDDEN_ITEM_CHARS)?.[0]).toBe(sample.match(expectedPattern)?.[0])
    }
  })

  it('KEY_ITEM_NAME_RULE 中英文文案与禁止字符清单保持精确同步', () => {
    expect(KEY_ITEM_NAME_RULE['zh-CN']).toBe(
      'keyItemsDelta[].item 每条只写一件物品的名称，禁止使用顿号（、）、分号（; 或 ；）或换行（CR/LF）。多件物品分条列出，只写正文能证实的变化，不要猜测归属或数量。',
    )
    expect(KEY_ITEM_NAME_RULE['en-US']).toBe(
      'In keyItemsDelta[].item, name one item per entry. Do not use 、, semicolons (; or ；), or line breaks (CR/LF). Use separate entries for separate items. Include only changes supported by the chapter. Do not guess ownership or quantities.',
    )
    expect(KEY_ITEM_NAME_RULE['en-US']).not.toMatch(/\p{Script=Han}/u)

    for (const ch of FORBIDDEN_ITEM_CHAR_LIST) {
      if (ch === '\r' || ch === '\n') {
        expect(KEY_ITEM_NAME_RULE['zh-CN']).toContain('CR/LF')
        expect(KEY_ITEM_NAME_RULE['en-US']).toContain('CR/LF')
      } else {
        expect(KEY_ITEM_NAME_RULE['zh-CN']).toContain(ch)
        expect(KEY_ITEM_NAME_RULE['en-US']).toContain(ch)
      }
    }
  })

  it('parseKeyItemsDelta 对清单中每个禁止字符都抛分隔符错误，对合法标点放行', () => {
    for (const ch of FORBIDDEN_ITEM_CHAR_LIST) {
      const item = `玉佩${ch}钥匙`
      expect(() => parseKeyItemsDelta([{ op: 'acquire', item }], 2)).toThrow(
        expect.objectContaining({
          constructor: FinalizedKeyItemSeparatorError,
          updateIndex: 2,
          itemIndex: 0,
          separator: ch,
        }),
      )
      expect(() => parseKeyItemsDelta([{ op: 'acquire', item }])).toThrow(
        expect.objectContaining({
          constructor: Error,
          message: 'FINALIZED_CHARACTER_FIELD_INVALID',
        }),
      )
    }

    for (const allowedItem of ['Blade, ancient', 'Ring (Gold)', '玉佩，旧', '手札-上']) {
      expect(FORBIDDEN_ITEM_CHARS.test(allowedItem)).toBe(false)
      expect(parseKeyItemsDelta([{ op: 'acquire', item: allowedItem }], 0)).toEqual([
        { op: 'acquire', item: allowedItem },
      ])
    }
  })

  it('src/ 与 electron/ 源码中不再存在重复的 FORBIDDEN_ITEM_CHARS 定义', () => {
    const mergeSource = readFileSync(new URL('../character-key-items-merge.ts', import.meta.url), 'utf8')
    expect(mergeSource).toMatch(/import\s+\{[^}]*\bFORBIDDEN_ITEM_CHARS\b[^}]*\}\s+from\s+['"]\.\/key-item-name-rule['"]/u)
    expect(mergeSource).not.toMatch(/\bconst\s+FORBIDDEN_ITEM_CHARS\b/u)

    const duplicateDefinitions: string[] = []
    for (const dir of ['src', 'electron']) {
      for (const file of nonTestSourceFiles(dir)) {
        if (file === 'src/shared/key-item-name-rule.ts') continue
        const source = readFileSync(join(REPO_ROOT, file), 'utf8')
        if (/\b(?:const|let|var)\s+FORBIDDEN_ITEM_CHARS\b/u.test(source) || /\/\[(?:、|;|；|\\r|\\n){5}\]\/[a-z]*/u.test(source)) {
          duplicateDefinitions.push(file)
        }
      }
    }
    expect(duplicateDefinitions).toEqual([])
  })
})
