import zlib from 'node:zlib'

export interface ZipFixtureEntry {
  name: string | Buffer
  localNameOverride?: string | Buffer
  data?: string | Buffer
  method?: 0 | 8
  flags?: number
  externalAttributes?: number
  uncompressedSizeOverride?: number
}

export function buildZipArchive(entries: readonly ZipFixtureEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const utf8 = typeof entry.name === 'string'
    const nameBytes: Buffer = typeof entry.name === 'string' ? Buffer.from(entry.name, 'utf8') : entry.name
    const localNameBytes: Buffer = entry.localNameOverride === undefined
      ? nameBytes
      : typeof entry.localNameOverride === 'string'
        ? Buffer.from(entry.localNameOverride, 'utf8')
        : entry.localNameOverride
    const rawData = entry.data === undefined
      ? Buffer.alloc(0)
      : typeof entry.data === 'string'
        ? Buffer.from(entry.data, 'utf8')
        : entry.data
    const method = entry.method ?? 8
    const compressed = method === 8 ? zlib.deflateRawSync(rawData) : rawData
    const crc = zlib.crc32(rawData) >>> 0
    const flags = entry.flags ?? (utf8 ? 0x0800 : 0)
    const uncompressedSize = entry.uncompressedSizeOverride ?? rawData.length
    const externalAttributes = entry.externalAttributes ?? 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(uncompressedSize, 22)
    local.writeUInt16LE(localNameBytes.length, 26)
    local.writeUInt16LE(0, 28)

    localParts.push(local, localNameBytes, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(uncompressedSize, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(externalAttributes >>> 0, 38)
    central.writeUInt32LE(offset, 42)

    centralParts.push(central, nameBytes)
    offset += local.length + localNameBytes.length + compressed.length
  }

  const centralBuffer = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuffer, eocd])
}
