import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { test } from 'vitest'
import { markdownAnchors } from '../../test/helpers/markdown-anchors'
import { docProblems, linkProblems, parseTokens } from '../brand/paper-ink-tokens.mjs'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const read = file => fs.readFileSync(path.resolve(REPO_ROOT, file), 'utf8')
const TOKENS = 'src/styles/paper-ink/tokens.css'
const DOCS = ['docs/brand/README.md', 'DESIGN.md']
const UI_DESIGN_SKILL_DIR = '.claude/skills/pagekin-ui-design'
const UI_DESIGN_SKILL_FILES = [
  `${UI_DESIGN_SKILL_DIR}/SKILL.md`,
  `${UI_DESIGN_SKILL_DIR}/references/shell-and-stages.md`,
  `${UI_DESIGN_SKILL_DIR}/references/overlays-and-feedback.md`,
  `${UI_DESIGN_SKILL_DIR}/references/controls-and-recipes.md`,
  `${UI_DESIGN_SKILL_DIR}/references/drift-gallery.md`,
  `${UI_DESIGN_SKILL_DIR}/references/mechanical-lint-spec.md`,
]

const theme = (light, dark, english = '') => `.paper-ink {\n${light}\n}\n${english}\n.paper-ink[data-theme="dark"],\n[data-theme="dark"] .paper-ink {\n${dark}\n}\n`

test('块里最后一条声明省略分号时照样读出', () => {
  const { dark } = parseTokens(theme('--frame: #EEEDE8; --danger-press: red;', '  --frame: #111113;\n  --danger-press: color-mix(in srgb, var(--danger) 80%, var(--frame))'))
  assert.deepEqual([...dark], [
    ['frame', '#111113'],
    ['danger-press', 'color-mix(in srgb, var(--danger) 80%, var(--frame))'],
  ])
})

test('深色块里相邻声明之间没有空白时两条都读出', () => {
  const { dark } = parseTokens(theme('--a: red; --b: blue;', '--a: red;--b: blue;'))
  assert.deepEqual([...dark], [['a', 'red'], ['b', 'blue']])
})

test('tokens.css 出现两条主题规则以外的块时报错', () => {
  assert.throws(() => parseTokens(theme('--a: red;', '--a: blue;') + '@media (min-width: 1px) { .paper-ink { --a: green; } }'), /只支持/)
})

test('带标题的行内链接指向不存在的文件时报坏链接', () => {
  const doc = '[在](../assets/brand/pagekin-icon.svg "预览") [缺](../assets/brand/missing.svg "预览")'
  assert.deepEqual(linkProblems(doc), ['链接到不存在的文件：../assets/brand/missing.svg'])
})

test('出现尖括号链接目标时直接失败', () => {
  assert.deepEqual(linkProblems('[图](<../assets/brand/pagekin-icon.svg missing>)'), ['出现尖括号链接目标，请使用不带尖括号的行内链接'])
})

test('浅色规则的选择器不是 .paper-ink 时报错', () => {
  assert.throws(() => parseTokens(theme('--a: red;', '--a: blue;').replace('.paper-ink {', '.other {')), /只支持/)
})

test('img src 指向不存在的文件时报坏链接', () => {
  assert.deepEqual(linkProblems('<img src="../gone.png" />'), ['链接到不存在的文件：../gone.png'])
})

test('出现引用式链接定义时直接失败', () => {
  assert.deepEqual(linkProblems('[x][id]\n\n  [id]: ../assets/brand/pagekin-icon.svg\n'), ['出现引用式链接定义，请使用行内链接'])
})

test('令牌值里有被分号截断的引号或 url( 时报错，成对引号的字体值照常读出', () => {
  assert.throws(() => parseTokens(theme('--a: url("data:image/png;base64,AAAA");', '--a: red;')), /不支持的写法/)
  assert.throws(() => parseTokens(theme('--a: red;', '--a: "x;y";')), /不支持的写法/)
  const { light } = parseTokens(theme('--font-ui: "Inter", system-ui;', '--font-ui: "Inter", system-ui;'))
  assert.equal(light.get('font-ui'), '"Inter", system-ui')
})

test('选择器后的不换行空格不算空白，结构校验失败', () => {
  assert.throws(() => parseTokens(theme('--a: red;', '--a: blue;').replace('.paper-ink {', '.paper-ink {')), /只支持/)
})

test('双引号里的单引号合法，引号内的空白原样保留', () => {
  const { light } = parseTokens(theme('--font-ui: "O\'Brien  Sans",\n    sans-serif;', '--a: red;'.replace('--a', '--font-ui')))
  assert.equal(light.get('font-ui'), '"O\'Brien  Sans", sans-serif')
})

test('声明里出现反斜杠转义时报错，不静默跳过', () => {
  assert.throws(() => parseTokens(theme('--frame: red;', '--frame: red; --\\66 rame: blue;')), /转义/)
})

test('链接目标或属性等号两侧带空白时直接失败', () => {
  assert.equal(linkProblems('[坏]( ../does-not-exist.png)').length, 1)
  assert.equal(linkProblems('<img src = "../does-not-exist.png" />').length, 1)
})

test('英文界面的规则块单独读出，不混进浅色和深色', () => {
  const { light, english, dark } = parseTokens(theme('--font-ui: "A"; --a: red;', '--a: blue;', '.paper-ink:lang(en) { --font-ui: "B"; }'))
  assert.equal(light.get('font-ui'), '"A"')
  assert.deepEqual([...english], [['font-ui', '"B"']])
  assert.deepEqual([...dark], [['a', 'blue']])
})

test('英文规则块里出现浅色没有的令牌时报错', () => {
  assert.throws(() => parseTokens(theme('--a: red;', '--a: blue;', '.paper-ink:lang(en) { --b: green; }')), /只在英文里声明/)
})

test('英文以外的语言规则块照旧报错', () => {
  assert.throws(() => parseTokens(theme('--a: red;', '--a: blue;', '.paper-ink:lang(ja) { --a: green; }')), /只支持/)
})

for (const file of DOCS) {
  test(`${file} 的数值与 tokens.css 一致，源码改错一个数就报它`, () => {
    const css = read(TOKENS)
    assert.deepEqual(docProblems(css, file, read(file)), [])
    for (const [from, to] of [['--accent: #2C4A8C', '--accent: #2C4A8D'], ['--s-4: 16px', '--s-4: 17px'], ['--dur-fast: 140ms', '--dur-fast: 150ms']]) {
      assert.ok(css.includes(from))
      assert.match(docProblems(css.replace(from, to), file, read(file)).join('\n'), /不一致/)
    }
  })

  test(`${file} 里手改一个生成的数值时报它`, () => {
    const doc = read(file)
    const edited = doc.replace('#A9BEF0', '#A9BEF1')
    assert.notEqual(edited, doc)
    assert.match(docProblems(read(TOKENS), file, edited).join('\n'), /不一致/)
  })
}

test('DESIGN.md 的 @ 引用指向不存在的文件时报它，代码片段里的包名不算引用', () => {
  const doc = read('DESIGN.md')
  assert.deepEqual(docProblems(read(TOKENS), 'DESIGN.md', `${doc}\n\`@docs/gone.md#x\` \`@media\` \`@scope/package\`\n`), ['DESIGN.md 链接到不存在的文件：docs/gone.md'])
})

test('DESIGN.md 引用了没有生成的令牌时报它', () => {
  const doc = read('DESIGN.md')
  assert.deepEqual(docProblems(read(TOKENS), 'DESIGN.md', `${doc}\n{colors.light.gone} {spacing.s-4}\n`), ['DESIGN.md 引用了不存在的令牌：{colors.light.gone}'])
})

for (const reference of ['{spacing.s-4.length}', '{colors.light.toString}', '{colors.light}', '{colours.light.ink}']) {
  test(`DESIGN.md 引用 ${reference} 这种不是令牌的路径时报它`, () => {
    const doc = read('DESIGN.md')
    assert.deepEqual(docProblems(read(TOKENS), 'DESIGN.md', `${doc}\n${reference} {typography.ui} {motion.state-change}\n`), [`DESIGN.md 引用了不存在的令牌：${reference}`])
  })
}

test('品牌页和 DESIGN.md 里带 # 的链接都指到现有标题', () => {
  const links = DOCS.flatMap(file => [...read(file).matchAll(/\]\((?!https?:)([^\s)#]*)#([^\s)]+)\)|`@([^\s`#]+)#([^\s`]+)`/g)]
    .map(([, link, anchor, reference, referenceAnchor]) => ({
      target: reference ?? (link ? path.posix.join(path.posix.dirname(file), link) : file),
      anchor: anchor ?? referenceAnchor,
    })))
  assert.ok(links.length > 0)
  assert.deepEqual(links.filter(({ target, anchor }) => !markdownAnchors(read(target)).includes(anchor)), [])
})

function splitUnescapedPipes(line) {
  const parts = []
  let current = ''
  let backslashes = 0
  for (const ch of line) {
    if (ch === '\\') {
      backslashes += 1
      current += ch
      continue
    }
    if (ch === '|' && backslashes % 2 === 0) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
    backslashes = 0
  }
  parts.push(current)
  return parts
}

function markdownTableColumnProblems(file, content) {
  const problems = []
  const lines = content.split(/\r?\n/)
  let fenceChar = null
  let fenceLen = 0
  let expectedCols = null
  const isDelimiterRow = line => /^\|?\s*:?-+?:?\s*(\|\s*:?-+?:?\s*)*\|?$/.test(line)
  const countCells = line => {
    const parts = splitUnescapedPipes(line.trim())
    const start = parts[0] === '' ? 1 : 0
    const end = parts.length > start && parts[parts.length - 1] === '' ? parts.length - 1 : parts.length
    return Math.max(0, end - start)
  }
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    const openMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceChar) {
      const closeMatch = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`).exec(trimmed)
      if (closeMatch) {
        fenceChar = null
        fenceLen = 0
      }
      expectedCols = null
      continue
    }
    if (openMatch) {
      fenceChar = openMatch[1][0]
      fenceLen = openMatch[1].length
      expectedCols = null
      continue
    }
    const hasUnescapedPipe = splitUnescapedPipes(trimmed).length > 1
    if (expectedCols !== null) {
      if (trimmed && hasUnescapedPipe) {
        const cols = countCells(trimmed)
        if (cols !== expectedCols) problems.push(`${file}:${i + 1} 表格列数 ${cols} != 表头 ${expectedCols}`)
      } else {
        expectedCols = null
      }
      continue
    }
    if (trimmed && hasUnescapedPipe && i + 1 < lines.length) {
      const nextTrimmed = lines[i + 1].trim()
      if (isDelimiterRow(nextTrimmed)) {
        const headerCols = countCells(trimmed)
        if (countCells(nextTrimmed) === headerCols) {
          expectedCols = headerCols
          i += 1
        }
      }
    }
  }
  return problems
}

function visibleText(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(visibleText).join('')
  if (node && typeof node === 'object' && 'props' in node) return visibleText(node.props?.children)
  return ''
}

function hasClickableMarkdownLink(markdown, targetPath) {
  let found = false
  renderToStaticMarkup(createElement(Markdown, {
    remarkPlugins: [remarkGfm],
    components: {
      a: ({ href, children }) => {
        if (typeof href === 'string' && href.split('#')[0] === targetPath && visibleText(children).trim().length > 0) {
          found = true
        }
        return createElement('a', { href }, children)
      },
    },
  }, markdown))
  return found
}

test('pagekin-ui-design 设计技能全部 6 个文件已被 Git 跟踪、链接可达且表格列完整（K0）', () => {
  const tracked = execFileSync(
    'git',
    ['--no-pager', '--no-optional-locks', 'ls-files', '-z', '--', UI_DESIGN_SKILL_DIR],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  ).split('\0').filter(Boolean)
  const missingTracked = UI_DESIGN_SKILL_FILES.filter(file => !tracked.includes(file))
  assert.deepEqual(missingTracked, [])

  const target = `${UI_DESIGN_SKILL_DIR}/SKILL.md`
  const designDoc = read('DESIGN.md')
  assert.equal(hasClickableMarkdownLink(designDoc, target), true)
  assert.equal(hasClickableMarkdownLink(`[skill](${target}#intro)`, target), true)
  assert.equal(hasClickableMarkdownLink(`[skill](${target} "Guide")`, target), true)
  assert.equal(hasClickableMarkdownLink(`[\`skill\`](${target})`, target), true)
  for (const nonLink of [
    target,
    `[](${target})`,
    `[ ](${target})`,
    `![skill](${target})`,
    `\`[skill](${target})\``,
    `\`\`\`md\n[skill](${target})\n\`\`\``,
    `~~~md\n[skill](${target})\n~~~`,
    `<!-- [skill](${target}) -->`,
    `\\[skill](${target})`,
    `    [skill](${target})`,
  ]) {
    assert.equal(hasClickableMarkdownLink(nonLink, target), false)
  }

  for (const file of UI_DESIGN_SKILL_FILES) {
    assert.deepEqual(linkProblems(read(file), file), [])
  }

  const tableProblems = ['DESIGN.md', ...UI_DESIGN_SKILL_FILES].flatMap(file =>
    markdownTableColumnProblems(file, read(file)),
  )
  assert.deepEqual(tableProblems, [])
  assert.deepEqual(markdownTableColumnProblems('sample.md', '~~~md\n| a | b |\n| --- | --- |\n| 1 |\n~~~\n````md\n```\n| a | b |\n| --- | --- |\n| 1 |\n```\n````\n'), [])
  assert.equal(markdownTableColumnProblems('sample.md', '| A | B |\n| --- | --- |\n| a | b | c\n').length, 1)
  assert.equal(markdownTableColumnProblems('sample.md', '| A | B |\n| - | - |\n| a | b | c |\n').length, 1)
  assert.deepEqual(markdownTableColumnProblems('sample.md', 'A | B\n|-|\nfoo | bar\n'), [])
  assert.equal(markdownTableColumnProblems('sample.md', '| A\\\\| B | C |\n| - | - | - |\n| a | b | c | d |\n').length, 1)
  assert.deepEqual(markdownTableColumnProblems('sample.md', '| A\\| B | C |\n| - | - |\n| a | b |\n'), [])
})
