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

function decodeXmlEntities(value: string): string {
  const named: Record<string, string> = {
    amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"',
  }
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (entity, body: string) => {
    if (body[0] !== '#') return named[body.toLowerCase()] ?? entity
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

function extractParagraphText(paragraphXml: string): string {
  const withBreaks = paragraphXml
    .replace(/<w:tab\b[^>]*\/>/giu, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/giu, '\n')
  const parts: string[] = []
  const pattern = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|\n|\t/giu
  let match = pattern.exec(withBreaks)
  while (match !== null) {
    parts.push(match[1] !== undefined ? decodeXmlEntities(match[1]) : match[0])
    match = pattern.exec(withBreaks)
  }
  return parts.join('').replace(/[ \t]+\n/g, '\n').trim()
}

export function extractDocxDocumentXmlText(documentXml: string): string {
  const paragraphs: string[] = []
  const paragraphPattern = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/giu
  let match = paragraphPattern.exec(documentXml)
  while (match !== null) {
    const paragraph = extractParagraphText(match[1] ?? '')
    if (paragraph) paragraphs.push(paragraph)
    match = paragraphPattern.exec(documentXml)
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

export async function extractDocxText(
  archive: Buffer,
  limits: Partial<DocxExtractionLimits> = {},
): Promise<string> {
  const resolved: DocxExtractionLimits = { ...DEFAULT_LIMITS, ...limits }
  if (!Buffer.isBuffer(archive) || archive.length < 4) {
    throw new DocxExtractionError('DOCX_INVALID_ARCHIVE')
  }
  const documentXml = await new Promise<string>((resolve, reject) => {
    yauzl.fromBuffer(archive, { lazyEntries: true, autoClose: true }, (openError, zipFile) => {
      if (openError || !zipFile) {
        reject(new DocxExtractionError('DOCX_INVALID_ARCHIVE'))
        return
      }
      let entries = 0
      let found: string | null = null
      let settled = false
      const finishError = (error: Error) => {
        if (settled) return
        settled = true
        zipFile.close()
        reject(error)
      }
      zipFile.on('error', () => finishError(new DocxExtractionError('DOCX_INVALID_ARCHIVE')))
      zipFile.on('entry', (entry: yauzl.Entry) => {
        entries += 1
        if (entries > resolved.maxEntries) {
          finishError(new DocxExtractionError('DOCX_EXPANSION_LIMIT'))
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
              found = buffer.toString('utf8')
              if (!settled) {
                settled = true
                zipFile.close()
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
  })
  return extractDocxDocumentXmlText(documentXml)
}
