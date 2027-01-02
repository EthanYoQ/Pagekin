import { describe, expect, it, vi } from 'vitest'

import { extractEpubChapters } from '../epub-extraction-service'
import { storedZip } from './epub-test-fixture'

function utf16Le(value: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(value, 'utf16le')])
}

function simpleBook(extraFiles: Record<string, string | Buffer> = {}): Buffer {
  return storedZip({
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    'book.opf': `<package><manifest>
      <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="chapter"/></spine></package>`,
    'chapter.xhtml': '<html><head><title>Arrival</title></head><body><p>正文内容。</p></body></html>',
    ...extraFiles,
  })
}

describe('EPUB chapter extraction', () => {
  it('follows an EPUB 2 package spine and preserves Unicode novel text', async () => {
    const archive = storedZip({
      'META-INF/container.xml': `<?xml version="1.0"?>
        <container xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
          <rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
        </container>`,
      'OPS/content.opf': `<?xml version="1.0"?>
        <package xmlns="http://www.idpf.org/2007/opf" version="2.0">
          <manifest>
            <item id="second" href="chapters/第二章.xhtml" media-type="application/xhtml+xml"/>
            <item id="first" href="chapters/chapter-1.xhtml" media-type="application/xhtml+xml"/>
          </manifest>
          <spine><itemref idref="first"/><itemref idref="second"/></spine>
        </package>`,
      'OPS/chapters/chapter-1.xhtml': `<?xml version="1.0"?>
        <html xmlns="http://www.w3.org/1999/xhtml"><head><title>初遇</title></head>
          <body><h1>第一章 初遇</h1><p>雨落在长安城。她说：“你好，世界。”</p></body></html>`,
      'OPS/chapters/第二章.xhtml': `<?xml version="1.0"?>
        <html xmlns="http://www.w3.org/1999/xhtml"><head><title>重逢</title></head>
          <body><h1>第二章 重逢</h1><p>Café 灯火未熄，陆云飞回来了。</p></body></html>`,
    })

    await expect(extractEpubChapters(archive)).resolves.toEqual([
      { title: '第一章 初遇', content: '第一章 初遇\n\n雨落在长安城。她说：“你好，世界。”' },
      { title: '第二章 重逢', content: '第二章 重逢\n\nCafé 灯火未熄，陆云飞回来了。' },
    ])
  })

  it('extracts EPUB 3 HTML in spine order while skipping navigation and non-linear resources', async () => {
    const archive = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book/package.opf"/></rootfiles></container>',
      'book/package.opf': `<package version="3.0"><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="one" href="text/part%201.html" media-type="text/html"/>
          <item id="two" href="text/part-2.xhtml" media-type="application/xhtml+xml"/>
          <item id="notes" href="text/notes.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine>
          <itemref idref="nav"/><itemref idref="two"/><itemref idref="one"/>
          <itemref idref="notes" linear="no"/>
        </spine></package>`,
      'book/nav.xhtml': '<html><body><nav><a href="text/part%201.html">目录</a></nav></body></html>',
      'book/text/part 1.html': '<html><head><title>First &amp; Last</title></head><body><p>你好&#x4E16;&#30028;。</p></body></html>',
      'book/text/part-2.xhtml': '<html><body><h2>第二幕</h2><p>élan &amp; courage</p></body></html>',
      'book/text/notes.xhtml': '<html><body><h2>注释</h2><p>不应导入</p></body></html>',
    })

    await expect(extractEpubChapters(archive)).resolves.toEqual([
      { title: '第二幕', content: '第二幕\n\nélan & courage' },
      { title: 'First & Last', content: '你好世界。' },
    ])
  })

  it('decodes UTF-16 XML and XHTML entries', async () => {
    const archive = storedZip({
      'META-INF/container.xml': utf16Le('<?xml version="1.0" encoding="UTF-16"?><container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>'),
      'book.opf': utf16Le('<?xml version="1.0" encoding="UTF-16"?><package><manifest><item id="one" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/></spine></package>'),
      'one.xhtml': utf16Le('<?xml version="1.0" encoding="UTF-16"?><html><head><title>Arrival</title></head><body><p>夜色降临，café 仍亮着灯。</p></body></html>'),
    })

    await expect(extractEpubChapters(archive)).resolves.toEqual([
      { title: 'Arrival', content: '夜色降临，café 仍亮着灯。' },
    ])
  })

  it('allows an encryption.xml that declares only standard font obfuscation', async () => {
    const archive = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
      'META-INF/encryption.xml': `<encryption>
        <EncryptedData>
          <EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
          <CipherData><CipherReference URI="OPS/fonts/book.otf"/></CipherData>
        </EncryptedData>
      </encryption>`,
      'OPS/book.opf': `<package><manifest>
        <item id="chapter" href="text/chapter.xhtml" media-type="application/xhtml+xml"/>
        <item id="font" href="fonts/book.otf" media-type="application/vnd.ms-opentype"/>
        </manifest><spine><itemref idref="chapter"/></spine></package>`,
      'OPS/text/chapter.xhtml': '<html><body><p>合法无 DRM 正文。</p></body></html>',
      'OPS/fonts/book.otf': Buffer.from([0, 1, 2, 3]),
    })

    await expect(extractEpubChapters(archive)).resolves.toEqual([
      { title: 'chapter', titleFromPath: true, content: '合法无 DRM 正文。' },
    ])
  })

  it('allows the legacy Adobe algorithm only when it targets a manifest font', async () => {
    const archive = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
      'META-INF/encryption.xml': `<encryption><EncryptedData>
        <EncryptionMethod Algorithm="http://ns.adobe.com/pdf/enc#RC"/>
        <CipherData><CipherReference URI="OPS/fonts/book.ttf"/></CipherData>
      </EncryptedData></encryption>`,
      'OPS/book.opf': `<package><manifest>
        <item id="chapter" href="text/chapter.xhtml" media-type="application/xhtml+xml"/>
        <item id="font" href="fonts/book.ttf" media-type="font/ttf"/>
        </manifest><spine><itemref idref="chapter"/></spine></package>`,
      'OPS/text/chapter.xhtml': '<html><body><p>Legacy font book.</p></body></html>',
      'OPS/fonts/book.ttf': Buffer.from([0, 1, 2, 3]),
    })

    await expect(extractEpubChapters(archive)).resolves.toEqual([
      { title: 'chapter', titleFromPath: true, content: 'Legacy font book.' },
    ])
  })

  it('rejects malformed empty encryption metadata as an invalid archive, not DRM', async () => {
    await expect(extractEpubChapters(simpleBook({
      'META-INF/encryption.xml': '<encryption/>',
    }))).rejects.toMatchObject({ code: 'EPUB_INVALID_ARCHIVE' })
  })

  it.each([
    {
      name: 'encrypted spine XHTML',
      encryption: `<encryption><EncryptedData>
        <EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/>
        <CipherData><CipherReference URI="chapter.xhtml"/></CipherData>
      </EncryptedData></encryption>`,
    },
    {
      name: 'unknown font encryption algorithm',
      encryption: `<encryption><EncryptedData>
        <EncryptionMethod Algorithm="urn:example:unknown"/>
        <CipherData><CipherReference URI="font.otf"/></CipherData>
      </EncryptedData></encryption>`,
    },
  ])('rejects $name with an explicit DRM error', async ({ encryption }) => {
    const archive = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'META-INF/encryption.xml': encryption,
      'book.opf': `<package><manifest>
        <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>
        <item id="font" href="font.otf" media-type="font/otf"/>
        </manifest><spine><itemref idref="chapter"/></spine></package>`,
      'chapter.xhtml': '<html><body><p>正文</p></body></html>',
      'font.otf': Buffer.from([1, 2, 3]),
    })

    await expect(extractEpubChapters(archive)).rejects.toMatchObject({
      code: 'EPUB_DRM_UNSUPPORTED',
    })
  })

  it.each([
    { name: 'corrupt ZIP data', archive: Buffer.from('not a zip archive') },
    { name: 'a missing container.xml', archive: storedZip({ 'book/content.opf': '<package/>' }) },
    { name: 'a zip-slip entry', archive: storedZip({ '../META-INF/container.xml': '<container/>' }) },
  ])('rejects $name as an invalid EPUB', async ({ archive }) => {
    await expect(extractEpubChapters(archive)).rejects.toMatchObject({
      code: 'EPUB_INVALID_ARCHIVE',
    })
  })

  it('bounds archive entry count before extracting content', async () => {
    const archive = storedZip({
      'META-INF/container.xml': '<container/>',
      'book.opf': '<package/>',
      'text/chapter.xhtml': '<html/>',
    })

    await expect(extractEpubChapters(archive, { maxEntries: 2 })).rejects.toMatchObject({
      code: 'EPUB_EXPANSION_LIMIT',
    })
  })

  it('bounds both one expanded entry and cumulative extracted bytes', async () => {
    const container = '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>'
    const opf = `<package><manifest>
      <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="chapter"/></spine></package>`
    const archive = storedZip({
      'META-INF/container.xml': container,
      'book.opf': opf,
      'chapter.xhtml': '<html><body><p>正文</p></body></html>',
    })

    await expect(extractEpubChapters(archive, { maxEntryBytes: container.length - 1 }))
      .rejects.toMatchObject({ code: 'EPUB_EXPANSION_LIMIT' })
    await expect(extractEpubChapters(archive, {
      maxEntryBytes: 1_000,
      maxExtractedBytes: Buffer.byteLength(container) + Buffer.byteLength(opf) - 1,
    })).rejects.toMatchObject({ code: 'EPUB_EXPANSION_LIMIT' })
  })

  it.each([
    { name: 'A-T1: double-quoted > in self-closing script', body: '<script data-note="a > b" src="a.js"/><p>正文甲</p>', expected: '正文甲' },
    { name: 'A-T2: single-quoted > in self-closing style', body: "<style data-note='a > b'/><p>正文乙</p>", expected: '正文乙' },
    { name: 'A-T3: hyphenated script-custom element', body: '<script-custom>甲</script-custom><p>乙</p>', expected: '甲\n\n乙' },
    { name: 'A-T4: quoted > in normal paragraph attribute', body: '<p title="a > b">正文丙</p>', expected: '正文丙' },
    { name: 'A-T5: paired script with quoted > attribute', body: '<script data-note="a > b">隐藏脚本</script><p>正文丁</p>', expected: '正文丁' },
    { name: 'A-T6: hyphenated style-custom alongside real style', body: '<style-custom>甲</style-custom><style>隐藏样式</style><p>乙</p>', expected: '甲\n\n乙' },
  ])('handles $name without dropping or leaking text', async ({ body, expected }) => {
    const archive = simpleBook({
      'chapter.xhtml': `<html><head><title>Arrival</title></head><body>${body}</body></html>`,
    })
    await expect(extractEpubChapters(archive)).resolves.toEqual([
      { title: 'Arrival', content: expected },
    ])
  })

  it('skips leading standard front-matter spine items while preserving real chapters', async () => {
    const archive = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/content.opf"/></rootfiles></container>',
      'OPS/content.opf': `<package version="2.0">
        <manifest>
          <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
          <item id="titlepage" href="titlepage.xhtml" media-type="application/xhtml+xml"/>
          <item id="copyright" href="copyright.xhtml" media-type="application/xhtml+xml"/>
          <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
          <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
        </manifest>
        <spine>
          <itemref idref="cover"/>
          <itemref idref="titlepage"/>
          <itemref idref="copyright"/>
          <itemref idref="ch1"/>
          <itemref idref="ch2"/>
        </spine>
      </package>`,
      'OPS/cover.xhtml': '<html><head><title>封面</title></head><body><h1>断碑录</h1></body></html>',
      'OPS/titlepage.xhtml': '<html><head><title>断碑录</title></head><body><h1>断碑录</h1><p>断碑录 · 作者：测试</p></body></html>',
      'OPS/copyright.xhtml': '<html><head><title>版权页</title></head><body><p>Copyright 2026</p></body></html>',
      'OPS/ch1.xhtml': '<html><head><title>第1章 碑裂</title></head><body><h1>第1章 碑裂</h1><p>正文一，风吹过断碑。</p></body></html>',
      'OPS/ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>第2章 潮生</h1><p>正文二，江水漫上石阶。</p></body></html>',
    })

    await expect(extractEpubChapters(archive)).resolves.toEqual([
      { title: '第1章 碑裂', content: '第1章 碑裂\n\n正文一，风吹过断碑。' },
      { title: '第2章 潮生', content: '第2章 潮生\n\n正文二，江水漫上石阶。' },
    ])
  })

  it('skips leading EPUB 3 epub:type and EPUB 2 guide title-page entries without dropping real chapter 1', async () => {
    const epub3Archive = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0">
        <manifest>
          <item id="front" href="p0.xhtml" media-type="application/xhtml+xml"/>
          <item id="ch1" href="p1.xhtml" media-type="application/xhtml+xml"/>
        </manifest>
        <spine><itemref idref="front"/><itemref idref="ch1"/></spine>
      </package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="titlepage"><h1>断碑录</h1><p>作者：测试</p></body></html>',
      'p1.xhtml': '<html><body><h1>第1章 碑裂</h1><p>正文一。</p></body></html>',
    })
    const epub2GuideArchive = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0">
        <manifest>
          <item id="front" href="p0.xhtml" media-type="application/xhtml+xml"/>
          <item id="ch1" href="p1.xhtml" media-type="application/xhtml+xml"/>
        </manifest>
        <spine><itemref idref="front"/><itemref idref="ch1"/></spine>
        <guide><reference type="title-page" href="p0.xhtml"/></guide>
      </package>`,
      'p0.xhtml': '<html><body><h1>断碑录</h1><p>作者：测试</p></body></html>',
      'p1.xhtml': '<html><body><h1>第1章 碑裂</h1><p>正文一。</p></body></html>',
    })

    await expect(extractEpubChapters(epub3Archive)).resolves.toEqual([
      { title: '第1章 碑裂', content: '第1章 碑裂\n\n正文一。' },
    ])
    await expect(extractEpubChapters(epub2GuideArchive)).resolves.toEqual([
      { title: '第1章 碑裂', content: '第1章 碑裂\n\n正文一。' },
    ])
  })

  it('never drops a front-matter filename that contains a real chapter or is the sole spine item', async () => {
    const chapterInTitlepage = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package><manifest>
        <item id="tp" href="titlepage.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="tp"/><itemref idref="ch2"/></spine></package>`,
      'titlepage.xhtml': '<html><body><h1>第1章 误放扉页</h1><p>第一章真实正文。</p></body></html>',
      'ch2.xhtml': '<html><body><h1>第2章 后续</h1><p>第二章正文。</p></body></html>',
    })
    const singleCoverOnly = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package><manifest>
        <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="cover"/></spine></package>`,
      'cover.xhtml': '<html><head><title>短篇</title></head><body><p>整篇只有这一页正文。</p></body></html>',
    })

    await expect(extractEpubChapters(chapterInTitlepage)).resolves.toHaveLength(2)
    await expect(extractEpubChapters(singleCoverOnly)).resolves.toEqual([
      { title: '短篇', content: '整篇只有这一页正文。' },
    ])
  })

  it.each([
    {
      name: 'zh chapter number and subtitle in head title with bare h1',
      html: '<html><head><title>第5章 暗潮</title></head><body><h1>暗潮</h1><p>正文五。</p></body></html>',
      expected: { title: '第5章 暗潮', content: '正文五。' },
    },
    {
      name: 'zh chapter number only in head title with subtitle in h1',
      html: '<html><head><title>第5章</title></head><body><h1>暗潮</h1><p>正文五。</p></body></html>',
      expected: { title: '第5章 暗潮', content: '正文五。' },
    },
    {
      name: 'book prefix plus chapter number in head title with bare h1',
      html: '<html><head><title>断碑录 - 第5章 暗潮</title></head><body><h1>暗潮</h1><p>正文五。</p></body></html>',
      expected: { title: '第5章 暗潮', content: '正文五。' },
    },
    {
      name: 'en chapter number in head title with bare h1',
      html: '<html><head><title>Chapter 5 Dark Tide</title></head><body><h1>Dark Tide</h1><p>Body five.</p></body></html>',
      expected: { title: 'Chapter 5 Dark Tide', content: 'Body five.' },
    },
    {
      name: 'non-chapter possessive phrase in head title does not override h1',
      html: '<html><head><title>第5章的秘密</title></head><body><h1>暗潮</h1><p>正文五。</p></body></html>',
      expected: { title: '暗潮', content: '暗潮\n\n正文五。' },
    },
    {
      name: 'multi-chapter spine keeps first chapter number from head title ahead of second heading',
      html: '<html><head><title>第5章 暗潮</title></head><body><h1>暗潮</h1><p>正文五。</p><h1>第6章 黎明</h1><p>正文六。</p></body></html>',
      expected: { title: '第5章 暗潮', content: '第5章 暗潮\n\n正文五。\n\n第6章 黎明\n\n正文六。' },
    },
    {
      name: 'book suffix after chapter subtitle in head title prefers bare h1',
      html: '<html><head><title>第5章 暗潮 - 断碑录</title></head><body><h1>暗潮</h1><p>正文五。</p></body></html>',
      expected: { title: '第5章 暗潮', content: '正文五。' },
    },
    {
      name: 'book suffix after chapter number in head title preserves bare h1 as real chapter title',
      html: '<html><head><title>第1章 - 断碑录</title></head><body><h1>碑裂</h1><p>正文一。</p></body></html>',
      expected: { title: '第1章 碑裂', content: '正文一。' },
    },
    {
      name: 'h2 subsection heading is never stripped as chapter heading',
      html: '<html><head><title>第1章 碑裂</title></head><body><h2>第一节 序幕</h2><p>正文一。</p><h2>第二节 尾声</h2><p>正文二。</p></body></html>',
      expected: { title: '第1章 碑裂', content: '第一节 序幕\n\n正文一。\n\n第二节 尾声\n\n正文二。' },
    },
    {
      name: 'differing h1 heading not represented in resolved title stays in content',
      html: '<html><head><title>第1章 碑裂</title></head><body><h1>第一幕：碑裂</h1><p>正文一。</p></body></html>',
      expected: { title: '第1章 碑裂', content: '第一幕：碑裂\n\n正文一。' },
    },
    {
      name: 'single-sentence question line mentioning chapter number stays as chapter body',
      html: '<html><head><title>第1章 碑裂</title></head><body><h1>碑裂</h1><p>第2章到底去哪儿了？</p></body></html>',
      expected: { title: '第1章 碑裂', content: '第2章到底去哪儿了？' },
    },
  ])('preserves chapter number from head title without duplicating bare h1 ($name)', async ({ html, expected }) => {
    const archive = simpleBook({ 'chapter.xhtml': html })
    await expect(extractEpubChapters(archive)).resolves.toEqual([expected])
  })

  it('keeps leading front-matter spine items intact in author mode', async () => {
    const archive = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/content.opf"/></rootfiles></container>',
      'OPS/content.opf': `<package version="2.0"><manifest>
        <item id="titlepage" href="titlepage.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="titlepage"/><itemref idref="ch1"/></spine></package>`,
      'OPS/titlepage.xhtml': '<html><head><title>断碑录</title></head><body><h1>卷首语</h1><p>十年前的那个雨夜，旧书楼烧成了灰烬。</p></body></html>',
      'OPS/ch1.xhtml': '<html><head><title>第1章 碑裂</title></head><body><h1>碑裂</h1><p>正文一。</p></body></html>',
    })

    const authorChapters = await extractEpubChapters(archive, {}, true)
    expect(authorChapters).toHaveLength(2)
    expect(authorChapters[0]?.content).toContain('十年前的那个雨夜')
  })

  it('preserves mixed titlepage+chapter EPUB 3 documents, substantive cover prose, and prefixed chapter titles', async () => {
    const mixedSections = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="p0" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="p0"/><itemref idref="p1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body><section epub:type="titlepage"><h1>断碑录</h1></section><section epub:type="chapter"><h1>Arrival</h1><p>The rain fell across the harbor.</p></section></body></html>',
      'p1.xhtml': '<html><body><h1>Chapter 2 Tide</h1><p>Second chapter prose.</p></body></html>',
    })
    const substantiveCover = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="cover"/><itemref idref="ch2"/></spine></package>`,
      'cover.xhtml': '<html><head><title>Arrival</title></head><body><h1>Arrival</h1><p>The rain fell hard across the harbor while she waited by the iron gate.</p><p>Nobody had opened that lock in ten years.</p></body></html>',
      'ch2.xhtml': '<html><body><h1>Chapter 2 Tide</h1><p>Second chapter prose.</p></body></html>',
    })
    const prefixedTitlepage = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="tp" href="titlepage.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="tp"/><itemref idref="ch2"/></spine></package>`,
      'titlepage.xhtml': '<html><head><title>Book - Chapter 1 One</title></head><body><h1>One</h1><p>Short body.</p></body></html>',
      'ch2.xhtml': '<html><head><title>Book - Chapter 2 Two</title></head><body><h1>Two</h1><p>Second body.</p></body></html>',
    })

    const mixedResult = await extractEpubChapters(mixedSections)
    expect(mixedResult).toHaveLength(2)
    expect(mixedResult[0]?.content).toContain('The rain fell across the harbor.')

    const coverResult = await extractEpubChapters(substantiveCover)
    expect(coverResult).toHaveLength(2)
    expect(coverResult[0]?.content).toContain('The rain fell hard across the harbor')

    await expect(extractEpubChapters(prefixedTitlepage)).resolves.toEqual([
      { title: 'Chapter 1 One', content: 'Short body.' },
      { title: 'Chapter 2 Two', content: 'Second body.' },
    ])
  })

  it('skips leading cover -> toc -> copyright chain without dropping real prose in a toc-named file', async () => {
    const withTocChain = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/content.opf"/></rootfiles></container>',
      'OPS/content.opf': `<package version="2.0"><manifest>
        <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
        <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
        <item id="copyright" href="copyright.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine>
        <itemref idref="cover"/><itemref idref="toc"/><itemref idref="copyright"/><itemref idref="ch1"/><itemref idref="ch2"/>
      </spine><guide>
        <reference type="cover" href="cover.xhtml"/>
        <reference type="toc" href="toc.xhtml"/>
        <reference type="copyright-page" href="copyright.xhtml"/>
      </guide></package>`,
      'OPS/cover.xhtml': '<html><head><title>封面</title></head><body><h1>断碑录</h1></body></html>',
      'OPS/toc.xhtml': '<html><head><title>目录</title></head><body><h1>目录</h1><ul><li><a href="ch1.xhtml">第1章 碑裂</a></li><li><a href="ch2.xhtml">第2章 潮生</a></li></ul><p>共 2 章</p></body></html>',
      'OPS/copyright.xhtml': '<html><head><title>版权页</title></head><body><p>版权所有 2026</p></body></html>',
      'OPS/ch1.xhtml': '<html><head><title>第1章 碑裂</title></head><body><h1>碑裂</h1><p>正文一。</p></body></html>',
      'OPS/ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>潮生</h1><p>正文二。</p></body></html>',
    })
    const tocWithRealProse = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="toc"/><itemref idref="ch2"/></spine></package>`,
      'toc.xhtml': '<html><head><title>第1章 误名</title></head><body><h1>第1章 误名</h1><p>十年前的那个雨夜，旧书楼烧成了灰烬。这是一段真实章节正文。</p></body></html>',
      'ch2.xhtml': '<html><head><title>第2章 后续</title></head><body><h1>第2章 后续</h1><p>第二章正文。</p></body></html>',
    })

    await expect(extractEpubChapters(withTocChain)).resolves.toEqual([
      { title: '第1章 碑裂', content: '正文一。' },
      { title: '第2章 潮生', content: '正文二。' },
    ])
    await expect(extractEpubChapters(tocWithRealProse)).resolves.toHaveLength(2)
  })

  it('protects short real chapters inside toc-named files while skipping numbered-list TOCs and standard publishing copyright pages', async () => {
    const shortZhChapterInToc = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="toc"/><itemref idref="ch2"/></spine></package>`,
      'toc.xhtml': '<html><head><title>第1章 归来</title></head><body><h1>第1章 归来</h1><p>他回来了。</p><p><a href="ch2.xhtml">下一章</a></p></body></html>',
      'ch2.xhtml': '<html><head><title>第2章 后续</title></head><body><h1>第2章 后续</h1><p>第二章正文。</p></body></html>',
    })
    const shortEnChapterWithFootnoteInToc = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="toc"/><itemref idref="ch2"/></spine></package>`,
      'toc.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1>Chapter 1 One</h1><p>Short body.<a href="#note">1</a></p></body></html>',
      'ch2.xhtml': '<html><head><title>Chapter 2 Two</title></head><body><h1>Chapter 2 Two</h1><p>Second body.</p></body></html>',
    })
    const numberedListTocAndEnCopyright = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/content.opf"/></rootfiles></container>',
      'OPS/content.opf': `<package version="2.0"><manifest>
        <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
        <item id="copyright" href="copyright.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="toc"/><itemref idref="copyright"/><itemref idref="ch1"/></spine>
      <guide><reference type="toc" href="toc.xhtml"/><reference type="copyright-page" href="copyright.xhtml"/></guide></package>`,
      'OPS/toc.xhtml': `<html><head><title>Contents</title></head><body><h1>Contents</h1><ol>${Array.from({ length: 25 }, (_, i) => `<li>${i + 1}. <a href="ch${i + 1}.xhtml">Title ${i + 1}</a></li>`).join('')}</ol></body></html>`,
      'OPS/copyright.xhtml': '<html><head><title>Copyright</title></head><body><p>eBook Edition</p><p>Edited by John Smith</p><p>Typesetting by Harbor Press</p><p>Library of Congress Cataloging-in-Publication Data</p><p>Names: Doe, Jane, author.</p><p>Title: Dark Harbor / Jane Doe.</p><p>10 9 8 7 6 5 4 3 2 1</p></body></html>',
      'OPS/ch1.xhtml': '<html><head><title>Chapter 1 Arrival</title></head><body><h1>Arrival</h1><p>Rain hit the pier.</p></body></html>',
    })

    await expect(extractEpubChapters(shortZhChapterInToc)).resolves.toHaveLength(2)
    await expect(extractEpubChapters(shortEnChapterWithFootnoteInToc)).resolves.toHaveLength(2)
    await expect(extractEpubChapters(numberedListTocAndEnCopyright)).resolves.toEqual([
      { title: 'Chapter 1 Arrival', content: 'Rain hit the pier.' },
    ])
  })

  it('parses guillemet/underscore title separators, avoids duplicating own chapter heading after volume label, and scans weak lines linearly', async () => {
    const separatorsAndVolume = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch3" href="ch3.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch4" href="ch4.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="ch1"/><itemref idref="ch2"/><itemref idref="ch3"/><itemref idref="ch4"/></spine></package>`,
      'ch1.xhtml': '<html><head><title>《断碑录》第5章 暗潮</title></head><body><h1>暗潮</h1><p>正文五。</p></body></html>',
      'ch2.xhtml': '<html><head><title>断碑录_第1章 碑裂</title></head><body><h1>碑裂</h1><p>正文一。</p></body></html>',
      'ch3.xhtml': '<html><head><title>第1章 碑裂_断碑录</title></head><body><h1>碑裂</h1><p>正文一。</p></body></html>',
      'ch4.xhtml': '<html><head><title>第1章 碑裂</title></head><body><p class="vol">第一卷</p><p class="title">第1章 碑裂</p><p>正文一。</p></body></html>',
    })

    await expect(extractEpubChapters(separatorsAndVolume)).resolves.toEqual([
      { title: '第5章 暗潮', content: '正文五。' },
      { title: '第1章 碑裂', content: '正文一。' },
      { title: '第1章 碑裂', content: '正文一。' },
      { title: '第1章 碑裂', content: '第一卷\n\n第1章 碑裂\n\n正文一。' },
    ])

    const repeatedWeakArchive = simpleBook({
      'chapter.xhtml': `<html><head><title>第1章 追问</title></head><body><h1>追问</h1>${'<p>第2章 到底在哪里？</p>'.repeat(200)}</body></html>`,
    })
    let sliceCalls = 0
    const originalSlice = Array.prototype.slice
    const spy = vi.spyOn(Array.prototype, 'slice').mockImplementation(function (this: unknown[], ...args: Parameters<typeof originalSlice>) {
      sliceCalls++
      return originalSlice.apply(this, args)
    })
    try {
      await expect(extractEpubChapters(repeatedWeakArchive)).resolves.toEqual([
        { title: '第1章 追问', content: Array.from({ length: 200 }, () => '第2章 到底在哪里？').join('\n\n') },
      ])
    } finally {
      spy.mockRestore()
    }
    expect(sliceCalls).toBeLessThan(20)
  })

  it('handles self-closing XHTML anchors, empty bookmarks, and unclosed anchors without swallowing real chapters', async () => {
    const calibreMergedTocAndCh1 = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/content.opf"/></rootfiles></container>',
      'OPS/content.opf': `<package version="2.0"><manifest>
        <item id="split0" href="index_split_000.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="split0"/><itemref idref="ch2"/></spine>
      <guide><reference type="toc" href="index_split_000.xhtml"/></guide></package>`,
      'OPS/index_split_000.xhtml': '<html><head><title>目录</title></head><body><ul><li><a href="#ch1">第1章 碑裂</a></li><li><a href="ch2.xhtml">第2章 潮生</a></li></ul><a id="ch1"/><h1>第1章 碑裂</h1><p>十年前的那个雨夜，旧书楼烧成了灰烬。</p><p><a href="#top">返回顶部</a></p></body></html>',
      'OPS/ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>第2章 潮生</h1><p>第二章正文。</p></body></html>',
    })
    const contentsWithSelfClosingAndFootnote = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="contents" href="contents.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="contents"/><itemref idref="ch2"/></spine></package>`,
      'contents.xhtml': '<html><head><title>第1章 归来</title></head><body><a id="p1"/><h1>第1章 归来</h1><p>十年前的那个雨夜，旧书楼烧成了灰烬。<a href="#fn1">1</a></p></body></html>',
      'ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>第2章 潮生</h1><p>第二章正文。</p></body></html>',
    })
    const tocWithSpacedSelfClosingPrologue = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="toc"/><itemref idref="ch2"/></spine></package>`,
      'toc.xhtml': '<html><head><title>序章</title></head><body><a id="filepos0" /><h1>序章</h1><p>十年前的那个雨夜，旧书楼烧成了灰烬。</p><p><a href="ch2.xhtml">下一章</a></p></body></html>',
      'ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>第2章 潮生</h1><p>第二章正文。</p></body></html>',
    })
    const emptyBookmarksAndUnclosedAnchor = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="toc"/><itemref idref="ch2"/></spine></package>`,
      'toc.xhtml': '<html><head><title>短序</title></head><body><a id="p1"></a><a id="p2"></a><p>短序正文。</p></body></html>',
      'ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>第2章 潮生</h1><p>第二章正文。</p></body></html>',
    })
    const unclosedHrefAnchor = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="toc"/><itemref idref="ch2"/></spine></package>`,
      'toc.xhtml': '<html><head><title>第1章 未闭</title></head><body><a href="#broken"><h1>第1章 未闭</h1><p>未闭合链接后的真实正文。</p><p><a href="#top">顶部</a></p></body></html>',
      'ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>第2章 潮生</h1><p>第二章正文。</p></body></html>',
    })
    const pureTocWithSelfClosingTop = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/content.opf"/></rootfiles></container>',
      'OPS/content.opf': `<package version="2.0"><manifest>
        <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="toc"/><itemref idref="ch1"/><itemref idref="ch2"/></spine>
      <guide><reference type="toc" href="toc.xhtml"/></guide></package>`,
      'OPS/toc.xhtml': '<html><head><title>目录</title></head><body><a id="top"/><h1>目录</h1><ul><li><a href="ch1.xhtml">第1章 碑裂</a></li><li><a href="ch2.xhtml">第2章 潮生</a></li></ul></body></html>',
      'OPS/ch1.xhtml': '<html><head><title>第1章 碑裂</title></head><body><h1>碑裂</h1><p>正文一。</p></body></html>',
      'OPS/ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>潮生</h1><p>正文二。</p></body></html>',
    })

    const calibreResult = await extractEpubChapters(calibreMergedTocAndCh1)
    expect(calibreResult).toHaveLength(2)
    expect(calibreResult[0]?.content).toContain('十年前的那个雨夜')

    const contentsResult = await extractEpubChapters(contentsWithSelfClosingAndFootnote)
    expect(contentsResult).toHaveLength(2)
    expect(contentsResult[0]?.title).toBe('第1章 归来')

    const prologueResult = await extractEpubChapters(tocWithSpacedSelfClosingPrologue)
    expect(prologueResult).toHaveLength(2)
    expect(prologueResult[0]?.title).toBe('序章')

    const bookmarkResult = await extractEpubChapters(emptyBookmarksAndUnclosedAnchor)
    expect(bookmarkResult).toHaveLength(2)
    expect(bookmarkResult[0]?.content).toBe('短序正文。')

    const unclosedResult = await extractEpubChapters(unclosedHrefAnchor)
    expect(unclosedResult).toHaveLength(2)
    expect(unclosedResult[0]?.content).toContain('未闭合链接后的真实正文。')

    await expect(extractEpubChapters(pureTocWithSelfClosingTop)).resolves.toEqual([
      { title: '第1章 碑裂', content: '正文一。' },
      { title: '第2章 潮生', content: '正文二。' },
    ])
  })

  it('preserves explicit HTML heading evidence for question-titled subsequent chapters while ignoring ordinary paragraph questions', async () => {
    const multiChapterQuestionHeading = simpleBook({
      'chapter.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1>One</h1><p>First body.</p><h2>Chapter 2 Where?</h2><p>Second body.</p></body></html>',
    })
    const paragraphQuestion = simpleBook({
      'chapter.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1>One</h1><p>First body.</p><p>Chapter 2 Where?</p><p>She wondered aloud.</p></body></html>',
    })

    await expect(extractEpubChapters(multiChapterQuestionHeading)).resolves.toEqual([
      { title: 'Chapter 1 One', content: 'Chapter 1 One\n\nFirst body.\n\nChapter 2 Where?\n\nSecond body.' },
    ])
    await expect(extractEpubChapters(paragraphQuestion)).resolves.toEqual([
      { title: 'Chapter 1 One', content: 'First body.\n\nChapter 2 Where?\n\nShe wondered aloud.' },
    ])
  })

  it('keeps narrative prose containing publishing terms inside leading front-matter filenames', async () => {
    const enPrintingNarrative = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="cover"/><itemref idref="ch2"/></spine></package>`,
      'cover.xhtml': '<html><head><title>Arrival</title></head><body><h1>Arrival</h1><p>The first printing press in the city stood silent while rain beat against its broken windows.</p></body></html>',
      'ch2.xhtml': '<html><head><title>Chapter 2 Tide</title></head><body><h1>Chapter 2 Tide</h1><p>Second chapter prose.</p></body></html>',
    })
    const zhPublisherNarrative = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="tp" href="titlepage.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="tp"/><itemref idref="ch2"/></spine></package>`,
      'titlepage.xhtml': '<html><head><title>旧街</title></head><body><h1>旧街</h1><p>十年前那家旧出版社在雨夜里关了门，橱窗上积满灰尘，没人知道地下室还藏着一箱未寄出的手稿。</p></body></html>',
      'ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>第2章 潮生</h1><p>第二章正文。</p></body></html>',
    })
    const zhWordCountNarrative = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="tp" href="titlepage.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="tp"/><itemref idref="ch2"/></spine></package>`,
      'titlepage.xhtml': '<html><head><title>长夜</title></head><body><h1>长夜</h1><p>他反复核对稿件上的字数，窗外的雨声越来越急，整条街只有书房的灯还亮着。</p></body></html>',
      'ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>第2章 潮生</h1><p>第二章正文。</p></body></html>',
    })
    const enCopyrightNarrative = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="tp" href="titlepage.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="tp"/><itemref idref="ch2"/></spine></package>`,
      'titlepage.xhtml': '<html><head><title>Midnight</title></head><body><h1>Midnight</h1><p>The old lawyer argued about copyright law until midnight while the rain hammered the roof.</p></body></html>',
      'ch2.xhtml': '<html><head><title>Chapter 2 Tide</title></head><body><h1>Chapter 2 Tide</h1><p>Second chapter prose.</p></body></html>',
    })

    const zhConsentNarrative = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="cover"/><itemref idref="ch2"/></spine></package>`,
      'cover.xhtml': '<html><head><title>离城</title></head><body><h1>离城</h1><p>未经他的同意，她独自离开了生活多年的城市。</p></body></html>',
      'ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>第2章 潮生</h1><p>第二章正文。</p></body></html>',
    })
    const zhCopyrightNotice = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="cp" href="copyright.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="cp"/><itemref idref="ch1"/></spine></package>`,
      'copyright.xhtml': '<html><head><title>版权页</title></head><body><p>未经出版社书面许可，不得以任何方式复制或转载本书任何部分。</p></body></html>',
      'ch1.xhtml': '<html><head><title>第1章 碑裂</title></head><body><h1>碑裂</h1><p>第一章正文。</p></body></html>',
    })

    expect(await extractEpubChapters(enPrintingNarrative)).toHaveLength(2)
    expect(await extractEpubChapters(zhPublisherNarrative)).toHaveLength(2)
    expect(await extractEpubChapters(zhWordCountNarrative)).toHaveLength(2)
    expect(await extractEpubChapters(enCopyrightNarrative)).toHaveLength(2)
    const consentResult = await extractEpubChapters(zhConsentNarrative)
    expect(consentResult).toHaveLength(2)
    expect(consentResult[0]?.content).toContain('未经他的同意，她独自离开了生活多年的城市。')
    await expect(extractEpubChapters(zhCopyrightNotice)).resolves.toEqual([
      { title: '第1章 碑裂', content: '第一章正文。' },
    ])
  })

  it('keeps head-title opening prose ahead of later numbered headings, quoted disclaimer prose in cover, and separator-prefixed English Chapter titles', async () => {
    const leadingProseBeforeLaterHeading = simpleBook({
      'chapter.xhtml': '<html><head><title>Chapter 5 Arrival</title></head><body><p>Rain fell.</p><h2>Chapter 6 Departure</h2><p>Sun rose.</p></body></html>',
    })
    const leadingProseBeforeLaterH1 = simpleBook({
      'chapter.xhtml': '<html><head><title>Chapter 5</title></head><body><p>Rain fell.</p><h1>Chapter 6 Departure</h1><p>Sun rose.</p></body></html>',
    })
    const quotedDisclaimerCover = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="cover"/><itemref idref="ch2"/></spine></package>`,
      'cover.xhtml': '<html><head><title>旧书</title></head><body><h1>旧书</h1><p>他读到“如有雷同，纯属巧合”时忽然停下了脚步，因为这书里写的每一件事情都和他昨天的经历一模一样。</p></body></html>',
      'ch2.xhtml': '<html><head><title>第2章 潮生</title></head><body><h1>第2章 潮生</h1><p>第二章正文。</p></body></html>',
    })
    const standaloneDisclaimerCopyright = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="2.0"><manifest>
        <item id="cp" href="copyright.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="cp"/><itemref idref="ch1"/></spine></package>`,
      'copyright.xhtml': '<html><head><title>版权页</title></head><body><p>本故事纯属虚构，如有雷同，纯属巧合。</p></body></html>',
      'ch1.xhtml': '<html><head><title>第1章 碑裂</title></head><body><h1>碑裂</h1><p>第一章正文。</p></body></html>',
    })
    const separatorPrefixedEnChapter = simpleBook({
      'chapter.xhtml': '<html><head><title>《海》_Chapter 5 Arrival</title></head><body><h1>Arrival</h1><p>Rain fell.</p></body></html>',
    })

    await expect(extractEpubChapters(leadingProseBeforeLaterHeading, {}, { includeHeadings: true })).resolves.toEqual([
      {
        title: 'Chapter 5 Arrival',
        content: 'Chapter 5 Arrival\n\nRain fell.\n\nChapter 6 Departure\n\nSun rose.',
        headings: [
          { title: 'Chapter 5 Arrival', level: 1, offset: 0 },
          { title: 'Chapter 6 Departure', level: 2, offset: 31 },
        ],
      },
    ])
    await expect(extractEpubChapters(leadingProseBeforeLaterH1)).resolves.toEqual([
      { title: 'Chapter 5', content: 'Chapter 5\n\nRain fell.\n\nChapter 6 Departure\n\nSun rose.' },
    ])
    const quotedCoverResult = await extractEpubChapters(quotedDisclaimerCover)
    expect(quotedCoverResult).toHaveLength(2)
    expect(quotedCoverResult[0]?.content).toContain('他读到“如有雷同，纯属巧合”时忽然停下了脚步')
    await expect(extractEpubChapters(standaloneDisclaimerCopyright)).resolves.toEqual([
      { title: '第1章 碑裂', content: '第一章正文。' },
    ])
    await expect(extractEpubChapters(separatorPrefixedEnChapter)).resolves.toEqual([
      { title: 'Chapter 5 Arrival', content: 'Rain fell.' },
    ])
  })

  it('does not let unclosed heading tags pollute subsequent prose lines as explicit headings', async () => {
    const unclosedBeforeParagraph = simpleBook({
      'chapter.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1>Chapter 1 One<p>First body.</p><p>Chapter 2 Where?</p><p>She wondered aloud.</p></body></html>',
    })
    const unclosedInDiv = simpleBook({
      'chapter.xhtml': '<html><head><title>Chapter 1 One</title></head><body><div><h1>Chapter 1 One</div><p>First body.</p><p>Chapter 2 Where?</p><p>She wondered aloud.</p></body></html>',
    })
    const unclosedBeforeH2 = simpleBook({
      'chapter.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1>Chapter 1 One<h2>Subtitle</h2><p>Chapter 2 Where?</p><p>She wondered aloud.</p></body></html>',
    })
    const unclosedToEofWithBr = simpleBook({
      'chapter.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1>Chapter 1 One<br/>First body.<br/>Chapter 2 Where?<br/>She wondered aloud.</body></html>',
    })
    const unclosedEmptyBeforeP = simpleBook({
      'chapter.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1><p>First body.</p><p>Chapter 2 Where?</p><p>She wondered aloud.</p></body></html>',
    })
    const validClosedMultiLine = simpleBook({
      'chapter.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1>Chapter 1<br/>One</h1><p>First body.</p><h2>Chapter 2 Where?</h2><p>Second body.</p></body></html>',
    })

    const [pChapter] = await extractEpubChapters(unclosedBeforeParagraph, {}, { includeHeadings: true })
    expect(pChapter?.headings?.map(h => h.title)).toEqual(['Chapter 1 One'])

    const [divChapter] = await extractEpubChapters(unclosedInDiv, {}, { includeHeadings: true })
    expect(divChapter?.headings?.map(h => h.title)).toEqual(['Chapter 1 One'])

    const [h2Chapter] = await extractEpubChapters(unclosedBeforeH2, {}, { includeHeadings: true })
    expect(h2Chapter?.headings?.map(h => h.title)).toEqual(['Chapter 1 One', 'Subtitle'])

    const [brChapter] = await extractEpubChapters(unclosedToEofWithBr, {}, { includeHeadings: true })
    expect(brChapter?.headings?.map(h => h.title)).toEqual(['Chapter 1 One'])

    const [emptyOpenChapter] = await extractEpubChapters(unclosedEmptyBeforeP, {}, { includeHeadings: true })
    expect(emptyOpenChapter?.headings ?? []).toEqual([])

    const [validChapter] = await extractEpubChapters(validClosedMultiLine, {}, { includeHeadings: true })
    expect(validChapter?.headings?.map(h => h.title)).toEqual(['Chapter 1\nOne', 'Chapter 2 Where?'])

    const mismatchedClosing = simpleBook({
      'chapter.xhtml': '<html><head><title>Chapter 1 One</title></head><body><h1>Chapter 1 One<br/>First body.<br/>Chapter 2 Where?</h2><p>She wondered.</p></body></html>',
    })
    const [mismatchedChapter] = await extractEpubChapters(mismatchedClosing, {}, { includeHeadings: true })
    expect(mismatchedChapter?.headings?.map(h => h.title)).toEqual(['Chapter 1 One'])

    const blockWrappedHeadingWithTitle = simpleBook({
      'chapter.xhtml': '<html><head><title>第一章</title></head><body><h1><div>风起</div></h1><p>正文。</p></body></html>',
    })
    await expect(extractEpubChapters(blockWrappedHeadingWithTitle)).resolves.toEqual([
      { title: '第一章 风起', content: '正文。' },
    ])

    const blockWrappedHeadings = simpleBook({
      'chapter.xhtml': '<html><body><h1><div>第1章 碑裂</div></h1><p>正文一。</p><h2><p>一、风起</p></h2><p>正文二。</p></body></html>',
    })
    const [wrappedChapter] = await extractEpubChapters(blockWrappedHeadings, {}, { includeHeadings: true })
    expect(wrappedChapter?.title).toBe('第1章 碑裂')
    expect(wrappedChapter?.headings?.map(h => ({ title: h.title, level: h.level }))).toEqual([
      { title: '第1章 碑裂', level: 1 },
      { title: '一、风起', level: 2 },
    ])

    const closedMultiLineH2 = simpleBook({
      'chapter.xhtml': '<html><body><h2>Title<br/>Sub</h2><p>First body.</p></body></html>',
    })
    const [h2MultiChapter] = await extractEpubChapters(closedMultiLineH2, {}, { includeHeadings: true })
    expect(h2MultiChapter?.headings).toEqual([{ title: 'Title\nSub', level: 2, offset: 0 }])

    const unclosedThenClosedH1 = simpleBook({
      'chapter.xhtml': '<html><body><h1>Chapter 1 One<p>First body.</p><h1>Chapter 2 Two</h1><p>Second body.</p></body></html>',
    })
    const [unclosedThenClosedRef] = await extractEpubChapters(unclosedThenClosedH1, {}, { includeHeadings: true })
    expect(unclosedThenClosedRef?.title).toBe('Chapter 1 One')
    expect(unclosedThenClosedRef?.headings?.map(h => h.title)).toEqual(['Chapter 1 One', 'Chapter 2 Two'])
    const unclosedThenClosedAuthor = await extractEpubChapters(unclosedThenClosedH1, {}, true)
    expect(unclosedThenClosedAuthor[0]?.title).toBe('Chapter 1 One')
    expect(unclosedThenClosedAuthor[0]?.headings).toEqual([
      { title: 'Chapter 1 One', level: 1 },
      { title: 'Chapter 2 Two', level: 1 },
    ])

    const farStrayHeadingClose = simpleBook({
      'chapter.xhtml': `<html><body><h1>第1章 碑裂<p>${'海风吹过荒废的旧码头，潮声在夜色里起落不停。'.repeat(30)}</p><p>第二段正文。</p></h1></body></html>`,
    })
    const [farStrayChapter] = await extractEpubChapters(farStrayHeadingClose, {}, { includeHeadings: true })
    expect(farStrayChapter?.title).toBe('第1章 碑裂')
    expect(farStrayChapter?.headings?.map(h => h.title)).toEqual(['第1章 碑裂'])

    const multiParagraphStrayHeadingClose = simpleBook({
      'chapter.xhtml': '<html><body><h1>Chapter 1 One<p>First body.</p><p>Chapter 2 Where?</p><p>She wondered aloud.</p></h1></body></html>',
    })
    const [multiParaStrayChapter] = await extractEpubChapters(multiParagraphStrayHeadingClose, {}, { includeHeadings: true })
    expect(multiParaStrayChapter?.title).toBe('Chapter 1 One')
    expect(multiParaStrayChapter?.headings?.map(h => h.title)).toEqual(['Chapter 1 One'])
  })

  it('strips explicit EPUB 3 front-matter and nested toc pages while protecting bare frontmatter prose and mixed documents', async () => {
    const explicitFrontmatterTitlepage = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="front" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="front"/><itemref idref="ch1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter titlepage"><h1>断碑录</h1><p>作者：测试</p></body></html>',
      'p1.xhtml': '<html><body><h1>第1章 碑裂</h1><p>正文一。</p></body></html>',
    })
    const explicitSectionTitlepage = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="front" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="front"/><itemref idref="ch1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body><section epub:type="titlepage"><h1>断碑录</h1><p>作者：测试</p></section></body></html>',
      'p1.xhtml': '<html><body><h1>第1章 碑裂</h1><p>正文一。</p></body></html>',
    })
    const bareBodyFrontmatterShortProse = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="front" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="front"/><itemref idref="ch1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter"><h1>题记</h1><p>夜雨初歇。</p></body></html>',
      'p1.xhtml': '<html><body><h1>第1章 碑裂</h1><p>正文一。</p></body></html>',
    })
    const bareSectionFrontmatterShortProse = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="front" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="front"/><itemref idref="ch1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body><section epub:type="frontmatter"><h1>题记</h1><p>夜雨初歇。</p></section></body></html>',
      'p1.xhtml': '<html><body><h1>第1章 碑裂</h1><p>正文一。</p></body></html>',
    })
    const frontmatterWithSubstantiveProse = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="front" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="front"/><itemref idref="ch1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter"><h1>卷首语</h1><p>十年前的那个雨夜，旧书楼烧成了灰烬，无人知道地下室还藏着一箱未寄出的手稿。</p></body></html>',
      'p1.xhtml': '<html><body><h1>第1章 碑裂</h1><p>正文一。</p></body></html>',
    })
    const frontmatterWithChapter = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="front" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="front"/><itemref idref="ch2"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter"><h1>第1章 碑裂</h1><p>短正文。</p></body></html>',
      'p1.xhtml': '<html><body><h1>第2章 潮生</h1><p>正文二。</p></body></html>',
    })
    const mixedFrontAndBodyMatter = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="front" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="front"/><itemref idref="ch2"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body><section epub:type="frontmatter"><h1>断碑录</h1></section><section epub:type="bodymatter"><h1>Arrival</h1><p>Rain fell.</p></section></body></html>',
      'p1.xhtml': '<html><body><h1>Chapter 2 Tide</h1><p>Second body.</p></body></html>',
    })

    await expect(extractEpubChapters(explicitFrontmatterTitlepage)).resolves.toEqual([
      { title: '第1章 碑裂', content: '第1章 碑裂\n\n正文一。' },
    ])
    await expect(extractEpubChapters(explicitSectionTitlepage)).resolves.toEqual([
      { title: '第1章 碑裂', content: '第1章 碑裂\n\n正文一。' },
    ])
    const bareBodyResult = await extractEpubChapters(bareBodyFrontmatterShortProse)
    expect(bareBodyResult).toHaveLength(2)
    expect(bareBodyResult[0]?.content).toContain('夜雨初歇。')
    const bareSectionResult = await extractEpubChapters(bareSectionFrontmatterShortProse)
    expect(bareSectionResult).toHaveLength(2)
    expect(bareSectionResult[0]?.content).toContain('夜雨初歇。')
    expect(await extractEpubChapters(frontmatterWithSubstantiveProse)).toHaveLength(2)
    expect(await extractEpubChapters(frontmatterWithChapter)).toHaveLength(2)
    expect(await extractEpubChapters(mixedFrontAndBodyMatter)).toHaveLength(2)

    const frontmatterWrappingNestedToc = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="p0" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
        <item id="p2" href="p2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="p0"/><itemref idref="p1"/><itemref idref="p2"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter"><section epub:type="toc"><ol><li><a href="p1.xhtml">第1章 碑裂</a></li><li><a href="p2.xhtml">第2章 潮生</a></li></ol></section></body></html>',
      'p1.xhtml': '<html><body><h1>第1章 碑裂</h1><p>正文一。</p></body></html>',
      'p2.xhtml': '<html><body><h1>第2章 潮生</h1><p>正文二。</p></body></html>',
    })
    const frontmatterWrappingHeadingAndNavToc = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="p0" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
        <item id="p2" href="p2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="p0"/><itemref idref="p1"/><itemref idref="p2"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter"><h1>目录</h1><nav epub:type="toc"><ol><li><a href="p1.xhtml">第1章 碑裂</a></li><li><a href="p2.xhtml">第2章 潮生</a></li></ol></nav></body></html>',
      'p1.xhtml': '<html><body><h1>第1章 碑裂</h1><p>正文一。</p></body></html>',
      'p2.xhtml': '<html><body><h1>第2章 潮生</h1><p>正文二。</p></body></html>',
    })
    const frontmatterNestedTocWithTrailingProse = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="p0" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="p0"/><itemref idref="p1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter"><section epub:type="toc"><ol><li><a href="p1.xhtml">第1章 碑裂</a></li><li><a href="p2.xhtml">第2章 潮生</a></li></ol></section><p>紧随其后的真实开篇正文。</p></body></html>',
      'p1.xhtml': '<html><body><h1>第2章 潮生</h1><p>正文二。</p></body></html>',
    })

    await expect(extractEpubChapters(frontmatterWrappingNestedToc)).resolves.toEqual([
      { title: '第1章 碑裂', content: '第1章 碑裂\n\n正文一。' },
      { title: '第2章 潮生', content: '第2章 潮生\n\n正文二。' },
    ])
    await expect(extractEpubChapters(frontmatterWrappingHeadingAndNavToc)).resolves.toEqual([
      { title: '第1章 碑裂', content: '第1章 碑裂\n\n正文一。' },
      { title: '第2章 潮生', content: '第2章 潮生\n\n正文二。' },
    ])
    expect(await extractEpubChapters(frontmatterNestedTocWithTrailingProse)).toHaveLength(2)

    const frontmatterHeadingNavTocWithShortProse = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="p0" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="p0"/><itemref idref="p1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter"><h1>目录</h1><nav epub:type="toc"><ol><li><a href="p1.xhtml">第1章 碑裂</a></li><li><a href="p2.xhtml">第2章 潮生</a></li></ol></nav><p>夜雨初歇。</p></body></html>',
      'p1.xhtml': '<html><body><h1>第2章 潮生</h1><p>正文二。</p></body></html>',
    })
    const shortProseResult = await extractEpubChapters(frontmatterHeadingNavTocWithShortProse)
    expect(shortProseResult).toHaveLength(2)
    expect(shortProseResult[0]?.content).toContain('夜雨初歇。')

    const frontmatterHeadingNavTocWithLinkedProse = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="p0" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="p0"/><itemref idref="p1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter"><h1>Introduction</h1><nav epub:type="toc"><ol><li><a href="p1.xhtml">Chapter 1</a></li><li><a href="p2.xhtml">Chapter 2</a></li></ol></nav><p><a href="n.xhtml">The old lighthouse stood above the harbor while winter rain kept falling through the night.</a></p></body></html>',
      'p1.xhtml': '<html><body><h1>Chapter 2 Tide</h1><p>Second body.</p></body></html>',
    })
    const linkedProseResult = await extractEpubChapters(frontmatterHeadingNavTocWithLinkedProse)
    expect(linkedProseResult).toHaveLength(2)
    expect(linkedProseResult[0]?.content).toContain('The old lighthouse stood above the harbor')

    const frontmatterTitlepageWithShortTrailingProse = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="p0" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="p0"/><itemref idref="p1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter"><section epub:type="titlepage"><h1>Book</h1></section><p>夜雨初歇。</p></body></html>',
      'p1.xhtml': '<html><body><h1>第2章 潮生</h1><p>正文二。</p></body></html>',
    })
    const shortTrailingProseResult = await extractEpubChapters(frontmatterTitlepageWithShortTrailingProse)
    expect(shortTrailingProseResult).toHaveLength(2)
    expect(shortTrailingProseResult[0]?.content).toContain('夜雨初歇。')

    const frontmatterUnclosedTitlepageWithShortProse = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="p0" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="p0"/><itemref idref="p1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter"><section epub:type="titlepage"><h1>Book</h1><p>夜雨初歇。</p></body></html>',
      'p1.xhtml': '<html><body><h1>第2章 潮生</h1><p>正文二。</p></body></html>',
    })
    const unclosedFrontBlockResult = await extractEpubChapters(frontmatterUnclosedTitlepageWithShortProse)
    expect(unclosedFrontBlockResult).toHaveLength(2)
    expect(unclosedFrontBlockResult[0]?.content).toContain('夜雨初歇。')

    const frontmatterPureNestedTitlepage = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="p0" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="p0"/><itemref idref="p1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter"><section epub:type="titlepage"><h1>Book</h1></section></body></html>',
      'p1.xhtml': '<html><body><h1>第1章 碑裂</h1><p>正文一。</p></body></html>',
    })
    await expect(extractEpubChapters(frontmatterPureNestedTitlepage)).resolves.toEqual([
      { title: '第1章 碑裂', content: '第1章 碑裂\n\n正文一。' },
    ])

    const frontmatterTitlepageWithCopyrightMetaFooter = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="p0" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="p0"/><itemref idref="p1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter titlepage"><section epub:type="titlepage"><h1>断碑录</h1></section><p>作者：测试</p><p>© 2026 出版社，版权所有。</p></body></html>',
      'p1.xhtml': '<html><body><h1>第1章 碑裂</h1><p>正文一。</p></body></html>',
    })
    await expect(extractEpubChapters(frontmatterTitlepageWithCopyrightMetaFooter)).resolves.toEqual([
      { title: '第1章 碑裂', content: '第1章 碑裂\n\n正文一。' },
    ])
  })

  it('preserves short prose after a leading empty anchor and titlepage inside bare frontmatter', async () => {
    const frontmatterLeadingAnchorTitlepageWithShortProse = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="p0" href="p0.xhtml" media-type="application/xhtml+xml"/>
        <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="p0"/><itemref idref="p1"/></spine></package>`,
      'p0.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="frontmatter"><a id="start"/><section epub:type="titlepage"><h1>Book</h1></section><p>夜雨初歇。</p></body></html>',
      'p1.xhtml': '<html><body><h1>第2章 潮生</h1><p>正文二。</p></body></html>',
    })
    const leadingAnchorProseResult = await extractEpubChapters(frontmatterLeadingAnchorTitlepageWithShortProse)
    expect(leadingAnchorProseResult).toHaveLength(2)
    expect(leadingAnchorProseResult[0]?.content).toContain('夜雨初歇。')
  })

  it('skips a toc.xhtml with a multiline heading before nav epub:type="toc" while preserving prose outside the toc', async () => {
    const multilineHeadingToc = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="toc"/><itemref idref="ch1"/><itemref idref="ch2"/></spine><guide><reference type="toc" href="toc.xhtml"/></guide></package>`,
      'toc.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body><h1>Table of<br/>Contents</h1><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Chapter 1 Dawn</a></li><li><a href="ch2.xhtml">Chapter 2 Tide</a></li></ol></nav></body></html>',
      'ch1.xhtml': '<html><body><h1>Chapter 1 Dawn</h1><p>First chapter body.</p></body></html>',
      'ch2.xhtml': '<html><body><h1>Chapter 2 Tide</h1><p>Second chapter body.</p></body></html>',
    })
    await expect(extractEpubChapters(multilineHeadingToc)).resolves.toEqual([
      { title: 'Chapter 1 Dawn', content: 'Chapter 1 Dawn\n\nFirst chapter body.' },
      { title: 'Chapter 2 Tide', content: 'Chapter 2 Tide\n\nSecond chapter body.' },
    ])

    const multilineHeadingTocWithProse = storedZip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      'book.opf': `<package version="3.0"><manifest>
        <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="toc"/><itemref idref="ch1"/></spine><guide><reference type="toc" href="toc.xhtml"/></guide></package>`,
      'toc.xhtml': '<html xmlns:epub="http://www.idpf.org/2007/ops"><body><h1>Table of<br/>Contents</h1><p>Rain began to fall before dawn.</p><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Chapter 1 Dawn</a></li><li><a href="ch2.xhtml">Chapter 2 Tide</a></li></ol></nav></body></html>',
      'ch1.xhtml': '<html><body><h1>Chapter 1 Dawn</h1><p>First chapter body.</p></body></html>',
    })
    const mixedResult = await extractEpubChapters(multilineHeadingTocWithProse)
    expect(mixedResult).toHaveLength(2)
    expect(mixedResult[0]?.content).toContain('Rain began to fall before dawn.')
  })
})
