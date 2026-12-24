import { describe, expect, it } from 'vitest'
import { extractSafeZipEntries, SafeZipError } from '../safe-zip-reader'
import { buildZipArchive } from './zip-archive-fixture'

const OPTIONS = { maxVisibleEntries: 200, maxDirectoryDepth: 5 } as const

describe('extractSafeZipEntries symlink and reparse point guards', () => {
  it('rejects DOS FILE_ATTRIBUTE_REPARSE_POINT (0x0400) even when Unix regular-file mode bits are also set', () => {
    const mixedUnixAndReparse = (((0o100644 << 16) | 0x0400) >>> 0)
    const archive = buildZipArchive([
      { name: 'SKILL.md', data: 'Write.' },
      { name: 'references/reparse.md', data: 'target', externalAttributes: mixedUnixAndReparse },
    ])

    expect(() => extractSafeZipEntries(archive, OPTIONS)).toThrowError(new SafeZipError('SYMLINK'))
  })

  it('rejects POSIX symlinks and plain DOS reparse points while accepting ordinary Unix regular files', () => {
    const posixSymlink = buildZipArchive([
      { name: 'SKILL.md', data: 'Write.', externalAttributes: (0o120777 << 16) >>> 0 },
    ])
    expect(() => extractSafeZipEntries(posixSymlink, OPTIONS)).toThrowError(new SafeZipError('SYMLINK'))

    const dosReparse = buildZipArchive([
      { name: 'SKILL.md', data: 'Write.', externalAttributes: 0x0400 },
    ])
    expect(() => extractSafeZipEntries(dosReparse, OPTIONS)).toThrowError(new SafeZipError('SYMLINK'))

    const regularUnix = buildZipArchive([
      { name: 'SKILL.md', data: 'Write.', externalAttributes: (0o100644 << 16) >>> 0 },
    ])
    const extracted = extractSafeZipEntries(regularUnix, OPTIONS)
    expect(extracted.get('SKILL.md')?.toString('utf8')).toBe('Write.')
  })
})
