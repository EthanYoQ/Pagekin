import type { Readable } from 'node:stream'
import * as yauzl from 'yauzl'

export const DOCX_MAX_ARCHIVE_ENTRIES = 2_000
export const DOCX_MAX_DOCUMENT_BYTES = 16 * 1024 * 1024

export type DocxExtractionErrorCode =
  | 'DOCX_EXPANSION_LIMIT'
  | 'DOCX_INVALID_ARCHIVE'

export class DocxExtractionError extends Error {
  constructor(readonly code: DocxExtractionErrorCode) {
    super(code)
    this.name = 'DocxExtractionError'
  }
}

export interface DocxExtractionLimits {
  maxEntries: number
  maxDocumentBytes: number
}

const DEFAULT_LIMITS: Readonly<DocxExtractionLimits> = Object.freeze({
  maxEntries: DOCX_MAX_ARCHIVE_ENTRIES,
  maxDocumentBytes: DOCX_MAX_DOCUMENT_BYTES,
})

const XML_NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, {
    amp: '&',
    apos: "'",
    gt: '>',
    lt: '<',
    nbsp: ' ',
    quot: '"',
  }),
)

function decodeXmlEntities(value: string): string {
  if (!value.includes('&')) return value
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (entity, body: string) => {
    if (body[0] !== '#') {
      const key = body.toLowerCase()
      return Object.hasOwn(XML_NAMED_ENTITIES, key) ? XML_NAMED_ENTITIES[key]! : entity
    }
    const hex = body[1]?.toLowerCase() === 'x'
    const codePoint = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
    if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return entity
    try {
      return String.fromCodePoint(codePoint)
    } catch {
      return entity
    }
  })
}

function findTagClose(xml: string, start: number): number {
  let quote = ''
  for (let i = start; i < xml.length; i += 1) {
    const ch = xml[i]!
    if (quote) {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '>') return i
  }
  return -1
}

function localTagName(rawName: string): string {
  const colon = rawName.lastIndexOf(':')
  return colon >= 0 ? rawName.slice(colon + 1) : rawName
}

function parseTagHeader(xml: string, openIndex: number, closeIndex: number): {
  localName: string
  closing: boolean
  selfClosing: boolean
} | null {
  let cursor = openIndex + 1
  while (cursor < closeIndex && xml.charCodeAt(cursor) <= 32) cursor += 1
  if (cursor >= closeIndex) return null

  const closing = xml[cursor] === '/'
  if (closing) {
    cursor += 1
    while (cursor < closeIndex && xml.charCodeAt(cursor) <= 32) cursor += 1
  }

  const nameStart = cursor
  while (cursor < closeIndex) {
    const code = xml.charCodeAt(cursor)
    if (code <= 32 || code === 47) break
    cursor += 1
  }
  if (cursor === nameStart) return null
  const rawName = xml.slice(nameStart, cursor)

  let tail = closeIndex - 1
  while (tail > openIndex && xml.charCodeAt(tail) <= 32) tail -= 1
  const selfClosing = !closing && xml[tail] === '/'

  return {
    localName: localTagName(rawName),
    closing,
    selfClosing,
  }
}

export function extractDocxDocumentXmlText(documentXml: string): string {
  const paragraphs: string[] = []
  const paragraphStack: string[][] = []
  const alternateStack: Array<{ depth: number; selected: boolean; branchProducedText: boolean }> = []
  let elementDepth = 0
  let skipBranchDepth: number | null = null
  let textDepth = 0
  let skipDepth = 0
  let cursor = 0
  const length = documentXml.length

  const appendText = (chunk: string) => {
    paragraphStack[paragraphStack.length - 1]!.push(chunk)
    if (chunk.trim().length > 0) {
      for (const frame of alternateStack) frame.branchProducedText = true
    }
  }

  const flushBuffer = (buffer: string[]) => {
    if (buffer.length === 0) return
    const text = buffer.join('').replace(/[ \t]+\n/g, '\n').trim()
    buffer.length = 0
    if (text) paragraphs.push(text)
  }

  while (cursor < length) {
    if (documentXml[cursor] !== '<') {
      const nextTag = documentXml.indexOf('<', cursor)
      const end = nextTag === -1 ? length : nextTag
      if (paragraphStack.length > 0 && textDepth > 0 && skipDepth === 0 && skipBranchDepth === null) {
        appendText(decodeXmlEntities(documentXml.slice(cursor, end)))
      }
      cursor = end
      continue
    }

    if (documentXml.startsWith('<!--', cursor)) {
      const end = documentXml.indexOf('-->', cursor + 4)
      if (end === -1) break
      cursor = end + 3
      continue
    }

    if (documentXml.startsWith('<![CDATA[', cursor)) {
      const end = documentXml.indexOf(']]>', cursor + 9)
      if (end === -1) break
      if (paragraphStack.length > 0 && textDepth > 0 && skipDepth === 0 && skipBranchDepth === null) {
        appendText(documentXml.slice(cursor + 9, end))
      }
      cursor = end + 3
      continue
    }

    if (documentXml.startsWith('<?', cursor)) {
      const end = documentXml.indexOf('?>', cursor + 2)
      if (end === -1) break
      cursor = end + 2
      continue
    }

    if (documentXml.startsWith('<!', cursor)) {
      const end = findTagClose(documentXml, cursor + 2)
      if (end === -1) break
      cursor = end + 1
      continue
    }

    const closeIndex = findTagClose(documentXml, cursor + 1)
    if (closeIndex === -1) break

    const tag = parseTagHeader(documentXml, cursor, closeIndex)
    cursor = closeIndex + 1
    if (!tag) continue

    const { localName, closing, selfClosing } = tag
    let tagDepth: number
    if (closing) {
      tagDepth = elementDepth
      if (elementDepth > 0) elementDepth -= 1
    } else if (selfClosing) {
      tagDepth = elementDepth + 1
    } else {
      elementDepth += 1
      tagDepth = elementDepth
    }

    if (skipBranchDepth !== null) {
      if (closing && tagDepth === skipBranchDepth) {
        skipBranchDepth = null
      }
      continue
    }

    if (localName === 'AlternateContent') {
      if (!selfClosing) {
        if (closing) {
          while (alternateStack.length > 0 && alternateStack[alternateStack.length - 1]!.depth >= tagDepth) {
            alternateStack.pop()
          }
        } else {
          alternateStack.push({ depth: tagDepth, selected: false, branchProducedText: false })
        }
      }
      continue
    }

    if ((localName === 'Choice' || localName === 'Fallback') && alternateStack.length > 0) {
      const frame = alternateStack[alternateStack.length - 1]!
      if (tagDepth === frame.depth + 1) {
        if (closing) {
          if (frame.branchProducedText) frame.selected = true
          frame.branchProducedText = false
        } else if (frame.selected) {
          if (!selfClosing) skipBranchDepth = tagDepth
        } else if (!selfClosing) {
          frame.branchProducedText = false
        }
        continue
      }
    }

    if (localName === 'delText' || localName === 'instrText') {
      if (!selfClosing) {
        if (closing) {
          if (skipDepth > 0) skipDepth -= 1
        } else {
          skipDepth += 1
        }
      }
      continue
    }

    if (localName === 'p') {
      if (selfClosing) continue
      if (closing) {
        const buffer = paragraphStack.pop()
        if (buffer) flushBuffer(buffer)
      } else {
        if (paragraphStack.length > 0) flushBuffer(paragraphStack[paragraphStack.length - 1]!)
        paragraphStack.push([])
      }
      continue
    }

    if (localName === 't') {
      if (selfClosing) continue
      if (closing) {
        if (textDepth > 0) textDepth -= 1
      } else {
        textDepth += 1
      }
      continue
    }

    if (paragraphStack.length > 0 && skipDepth === 0 && !closing) {
      if (localName === 'br' || localName === 'cr') {
        paragraphStack[paragraphStack.length - 1]!.push('\n')
      } else if (localName === 'tab') {
        paragraphStack[paragraphStack.length - 1]!.push('\t')
      }
    }
  }

  return paragraphs.join('\n\n')
}

function readStreamBounded(stream: Readable, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      stream.destroy()
      reject(error)
    }
    stream.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        fail(new DocxExtractionError('DOCX_EXPANSION_LIMIT'))
        return
      }
      chunks.push(chunk)
    })
    stream.on('error', () => fail(new DocxExtractionError('DOCX_INVALID_ARCHIVE')))
    stream.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks, total))
    })
  })
}

function openZipBuffer(archive: Buffer): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(
      archive,
      {
        lazyEntries: true,
        autoClose: false,
        strictFileNames: true,
        validateEntrySizes: true,
      },
      (openError, zipFile) => {
        if (openError || !zipFile) {
          reject(new DocxExtractionError('DOCX_INVALID_ARCHIVE'))
          return
        }
        resolve(zipFile)
      },
    )
  })
}

function decodeXmlBuffer(content: Buffer): string {
  try {
    if (content.length >= 2 && content[0] === 0xff && content[1] === 0xfe) {
      return new TextDecoder('utf-16le', { fatal: true }).decode(content)
    }
    if (content.length >= 2 && content[0] === 0xfe && content[1] === 0xff) {
      return new TextDecoder('utf-16be', { fatal: true }).decode(content)
    }
    if (content.length >= 4 && content[0] === 0x3c && content[1] === 0x00
      && content[2] === 0x3f && content[3] === 0x00) {
      return new TextDecoder('utf-16le', { fatal: true }).decode(content)
    }
    if (content.length >= 4 && content[0] === 0x00 && content[1] === 0x3c
      && content[2] === 0x00 && content[3] === 0x3f) {
      return new TextDecoder('utf-16be', { fatal: true }).decode(content)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(content)
  } catch {
    throw new DocxExtractionError('DOCX_INVALID_ARCHIVE')
  }
}

export async function extractDocxText(
  archive: Buffer,
  limits: Partial<DocxExtractionLimits> = {},
): Promise<string> {
  const resolved: DocxExtractionLimits = { ...DEFAULT_LIMITS, ...limits }
  if (!Buffer.isBuffer(archive) || archive.length < 4) {
    throw new DocxExtractionError('DOCX_INVALID_ARCHIVE')
  }
  const zipFile = await openZipBuffer(archive)
  let documentXml: string
  try {
    if (zipFile.entryCount > resolved.maxEntries) {
      throw new DocxExtractionError('DOCX_EXPANSION_LIMIT')
    }
    documentXml = await new Promise<string>((resolve, reject) => {
      let entries = 0
      let found: string | null = null
      let settled = false
      const finishError = (error: Error) => {
        if (settled) return
        settled = true
        reject(error)
      }
      zipFile.on('error', () => finishError(new DocxExtractionError('DOCX_INVALID_ARCHIVE')))
      zipFile.on('entry', (entry: yauzl.Entry) => {
        entries += 1
        if (entries > resolved.maxEntries) {
          finishError(new DocxExtractionError('DOCX_EXPANSION_LIMIT'))
          return
        }
        if (entry.isEncrypted()) {
          finishError(new DocxExtractionError('DOCX_INVALID_ARCHIVE'))
          return
        }
        const normalized = entry.fileName.replace(/^\/+/u, '')
        if (normalized !== 'word/document.xml') {
          zipFile.readEntry()
          return
        }
        if (entry.uncompressedSize > resolved.maxDocumentBytes) {
          finishError(new DocxExtractionError('DOCX_EXPANSION_LIMIT'))
          return
        }
        zipFile.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            finishError(new DocxExtractionError('DOCX_INVALID_ARCHIVE'))
            return
          }
          void readStreamBounded(stream, resolved.maxDocumentBytes)
            .then(buffer => {
              found = decodeXmlBuffer(buffer)
              if (!settled) {
                settled = true
                resolve(found)
              }
            })
            .catch(error => finishError(error instanceof Error ? error : new DocxExtractionError('DOCX_INVALID_ARCHIVE')))
        })
      })
      zipFile.on('end', () => {
        if (settled) return
        settled = true
        if (found === null) reject(new DocxExtractionError('DOCX_INVALID_ARCHIVE'))
        else resolve(found)
      })
      zipFile.readEntry()
    })
  } finally {
    zipFile.close()
  }
  return extractDocxDocumentXmlText(documentXml)
}
