import { spawn } from 'node:child_process'
import { constants as fsConstants, existsSync, realpathSync, statSync } from 'node:fs'
import * as fsp from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import * as electron from 'electron'

export interface SecureRootIdentity {
  readonly volumeSerialNumber: string
  readonly fileIndex: string
}

export interface SecureFileCapability {
  rootPath: string
  relativePath: string
  rootIdentity: SecureRootIdentity
}

export interface SecureDirectoryEntry {
  name: string
  isDirectory: boolean
}

export interface SecureFileSystem {
  readBytes(capability: SecureFileCapability, maxBytes?: number): Promise<Buffer>
  readText(capability: SecureFileCapability, maxBytes?: number): Promise<string>
  writeTextAtomically(
    capability: SecureFileCapability,
    content: string,
    beforeReplace?: () => void | Promise<void>,
  ): Promise<void>
  renameWithoutReplacing(capability: SecureFileCapability, targetRelativePath: string): Promise<void>
  mkdir(capability: SecureFileCapability): Promise<void>
  exists(capability: SecureFileCapability): Promise<boolean>
  listDirectory(capability: SecureFileCapability): Promise<SecureDirectoryEntry[]>
}

export type WindowsSafeFileSystem = SecureFileSystem

type HelperOperation = 'read' | 'write' | 'rename' | 'mkdir' | 'exists' | 'list'

interface HelperRequest {
  operation: HelperOperation
  rootPath: string
  relativePath: string
  rootIdentity: SecureRootIdentity
  contentBase64?: string
  maxBytes?: number
  targetRelativePath?: string
}

interface HelperResponse {
  ok: boolean
  code?: string
  phase?: string
  contentBase64?: string
  exists?: boolean
  entries?: unknown
}

export interface WindowsSafeFileSystemOptions {
  invoke?: (request: HelperRequest) => Promise<HelperResponse>
  helperPath?: string
  timeoutMs?: number
  platform?: NodeJS.Platform
  isPackaged?: boolean
  resourcesPath?: string
  cwd?: string
}

const MAX_PATH_CHARACTERS = 32_000
const MAX_SEGMENTS = 256
export const MAX_TEXT_BYTES = 64 * 1024 * 1024
const MAX_DIRECTORY_ENTRIES = 16_384
const MAX_HELPER_RESPONSE_BYTES = Math.ceil(MAX_TEXT_BYTES * 1.4) + (2 * 1024 * 1024)
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_UINT32 = BigInt('4294967295')
const MAX_UINT64 = BigInt('18446744073709551615')

const windowsReservedNames = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const unsignedDecimal = /^(?:0|[1-9]\d*)$/

export type AtomicWriteFailureCommitState = 'not_committed' | 'unknown'

export function atomicWriteFailureCommitState(error: unknown): AtomicWriteFailureCommitState | undefined {
  if (!error || typeof error !== 'object' || !('commitState' in error)) return undefined
  const value = (error as { commitState?: unknown }).commitState
  return value === 'not_committed' || value === 'unknown' ? value : undefined
}

function secureError(code: string): Error {
  return new Error(code)
}

function atomicWriteError(error: unknown, commitState: AtomicWriteFailureCommitState): Error {
  return Object.assign(
    error instanceof Error ? error : secureError('SECURE_FS_HELPER_FAILED'),
    { commitState },
  )
}

function normalizeReadByteLimit(maxBytes: number | undefined): number {
  if (maxBytes === undefined) return MAX_TEXT_BYTES
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw secureError('SECURE_FS_INVALID_OPERATION')
  }
  return Math.min(maxBytes, MAX_TEXT_BYTES)
}

function validatedUnsignedDecimal(value: unknown, maximum: bigint): string | null {
  if (typeof value !== 'string' || !unsignedDecimal.test(value)) return null
  try {
    return BigInt(value) <= maximum ? value : null
  } catch {
    return null
  }
}

function validateRootIdentity(identity: unknown): SecureRootIdentity {
  if (!identity || typeof identity !== 'object') {
    throw secureError('SECURE_FS_INVALID_PATH')
  }
  const volumeSerialNumber = validatedUnsignedDecimal(
    (identity as SecureRootIdentity).volumeSerialNumber,
    MAX_UINT32,
  )
  const fileIndex = validatedUnsignedDecimal((identity as SecureRootIdentity).fileIndex, MAX_UINT64)
  if (!volumeSerialNumber || !fileIndex) throw secureError('SECURE_FS_INVALID_PATH')
  return Object.freeze({ volumeSerialNumber, fileIndex })
}

export function captureSecureRootIdentity(rootPath: string): SecureRootIdentity {
  try {
    const canonicalRoot = realpathSync.native(rootPath)
    const information = statSync(canonicalRoot, { bigint: true })
    if (!information.isDirectory() || information.dev < 0n || information.ino < 0n
      || information.dev > MAX_UINT32 || information.ino > MAX_UINT64) {
      throw secureError('SECURE_FS_INVALID_PATH')
    }
    return Object.freeze({
      volumeSerialNumber: information.dev.toString(),
      fileIndex: information.ino.toString(),
    })
  } catch (error) {
    if (error instanceof Error && /^SECURE_FS_[A-Z0-9_]+$/.test(error.message)) throw error
    throw secureError('SECURE_FS_NOT_FOUND')
  }
}

function assertSafeSegment(segment: string): void {
  if (
    segment.length === 0
    || segment === '.'
    || segment === '..'
    || segment.includes('\0')
    || segment.includes(':')
    || segment.endsWith('.')
    || segment.endsWith(' ')
    || windowsReservedNames.test(segment)
  ) {
    throw secureError('SECURE_FS_INVALID_PATH')
  }
}

export function normalizeSecureRelativePath(relativePath: string): string {
  if (
    typeof relativePath !== 'string'
    || relativePath.includes('\0')
    || path.isAbsolute(relativePath)
    || path.win32.isAbsolute(relativePath)
    || path.posix.isAbsolute(relativePath)
  ) {
    throw secureError('SECURE_FS_INVALID_PATH')
  }

  const segments = relativePath.split(/[\\/]+/).filter(segment => segment !== '' && segment !== '.')
  if (segments.length > MAX_SEGMENTS) throw secureError('SECURE_FS_INVALID_PATH')
  for (const segment of segments) assertSafeSegment(segment)
  return segments.join('\\')
}

export function createSecureFileCapability(
  rootPath: string,
  requestedPath: string,
): SecureFileCapability {
  if (
    typeof rootPath !== 'string'
    || typeof requestedPath !== 'string'
    || rootPath.length === 0
    || rootPath.length > MAX_PATH_CHARACTERS
    || requestedPath.length > MAX_PATH_CHARACTERS
  ) {
    throw secureError('SECURE_FS_INVALID_PATH')
  }
  const root = path.resolve(rootPath)
  const target = path.resolve(requestedPath)
  const relativePath = path.relative(root, target)
  if (
    relativePath === '..'
    || relativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativePath)
  ) {
    throw secureError('SECURE_FS_INVALID_PATH')
  }
  return Object.freeze({
    rootPath: root,
    relativePath: normalizeSecureRelativePath(relativePath),
    rootIdentity: captureSecureRootIdentity(root),
  })
}

function validateCapability(capability: SecureFileCapability): SecureFileCapability {
  if (
    !capability
    || typeof capability.rootPath !== 'string'
    || capability.rootPath.length === 0
    || capability.rootPath.length > MAX_PATH_CHARACTERS
    || capability.rootPath.includes('\0')
    || !path.isAbsolute(capability.rootPath)
  ) {
    throw secureError('SECURE_FS_INVALID_PATH')
  }
  return {
    rootPath: path.resolve(capability.rootPath),
    relativePath: normalizeSecureRelativePath(capability.relativePath),
    rootIdentity: validateRootIdentity(capability.rootIdentity),
  }
}

type SecureFileSystemPlatform = Extract<NodeJS.Platform, 'win32' | 'darwin'>

function helperFileName(platform: SecureFileSystemPlatform): string {
  return platform === 'win32'
    ? 'windows-safe-file-system.exe'
    : 'darwin-safe-file-system'
}

function defaultHelperPath(options: {
  platform: SecureFileSystemPlatform
  isPackaged: boolean
  resourcesPath: string | undefined
  cwd: string
}): string {
  const packagedPath = typeof options.resourcesPath === 'string'
    ? path.join(options.resourcesPath, 'security', helperFileName(options.platform))
    : null
  if (packagedPath && existsSync(packagedPath)) return packagedPath
  if (options.isPackaged) throw secureError('SECURE_FS_HELPER_UNAVAILABLE')

  const sourcePath = path.resolve(options.cwd, 'electron', 'security', helperFileName(options.platform))
  if (existsSync(sourcePath)) return sourcePath
  throw secureError('SECURE_FS_HELPER_UNAVAILABLE')
}

function electronAppIsPackaged(): boolean {
  try {
    return electron.app.isPackaged === true
  } catch {
    return false
  }
}

function parseResponse(raw: string): HelperResponse {
  if (raw.length === 0 || raw.length > MAX_HELPER_RESPONSE_BYTES) {
    throw secureError('SECURE_FS_HELPER_INVALID_RESPONSE')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw secureError('SECURE_FS_HELPER_INVALID_RESPONSE')
  }
  if (!parsed || typeof parsed !== 'object' || typeof (parsed as HelperResponse).ok !== 'boolean') {
    throw secureError('SECURE_FS_HELPER_INVALID_RESPONSE')
  }
  return parsed as HelperResponse
}

function spawnPlatformHelper(platform: SecureFileSystemPlatform, helperPath: string) {
  return spawn(helperPath, [], {
    windowsHide: platform === 'win32',
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

async function invokeBundledHelper(
  request: HelperRequest,
  platform: SecureFileSystemPlatform,
  helperPath: string,
  timeoutMs: number,
): Promise<HelperResponse> {
  const input = JSON.stringify(request)
  if (Buffer.byteLength(input, 'utf8') > MAX_HELPER_RESPONSE_BYTES) {
    throw secureError('SECURE_FS_REQUEST_TOO_LARGE')
  }

  return new Promise<HelperResponse>((resolve, reject) => {
    const child = spawnPlatformHelper(platform, helperPath)
    const chunks: Buffer[] = []
    let received = 0
    let settled = false
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      callback()
    }
    const timeout = setTimeout(() => {
      child.kill()
      finish(() => reject(secureError('SECURE_FS_HELPER_TIMEOUT')))
    }, timeoutMs)

    child.once('error', () => finish(() => reject(secureError('SECURE_FS_HELPER_UNAVAILABLE'))))
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      chunks.push(chunk)
      received += chunk.length
      if (received > MAX_HELPER_RESPONSE_BYTES) {
        child.kill()
        finish(() => reject(secureError('SECURE_FS_HELPER_INVALID_RESPONSE')))
      }
    })
    child.stderr.resume()
    child.once('close', () => finish(() => {
      try {
        resolve(parseResponse(Buffer.concat(chunks).toString('utf8').trim()))
      } catch (error) {
        reject(error)
      }
    }))
    child.stdin.end(`${input}\n`, 'utf8')
  })
}

async function invokeBundledAtomicWrite(
  request: HelperRequest,
  platform: SecureFileSystemPlatform,
  helperPath: string,
  timeoutMs: number,
  beforeReplace: (() => void | Promise<void>) | undefined,
): Promise<HelperResponse> {
  const input = JSON.stringify(request)
  if (Buffer.byteLength(input, 'utf8') > MAX_HELPER_RESPONSE_BYTES) {
    throw secureError('SECURE_FS_REQUEST_TOO_LARGE')
  }

  return new Promise<HelperResponse>((resolve, reject) => {
    const child = spawnPlatformHelper(platform, helperPath)
    let outputBuffer = ''
    let finalResponse: HelperResponse | null = null
    let ready = false
    let settled = false
    let beforeReplaceError: unknown
    let commitSent = false
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      callback()
    }
    const timeout = setTimeout(() => {
      child.kill()
      finish(() => reject(atomicWriteError(
        secureError('SECURE_FS_HELPER_TIMEOUT'),
        commitSent ? 'unknown' : 'not_committed',
      )))
    }, timeoutMs)
    const sendCommand = (command: 'commit' | 'cancel') => {
      if (!child.stdin.destroyed) {
        if (command === 'commit') commitSent = true
        child.stdin.end(`${JSON.stringify({ command })}\n`, 'utf8')
      }
    }
    const handleLine = (line: string) => {
      if (!line) return
      const response = parseResponse(line)
      if (!ready) {
        if (!response.ok) {
          finalResponse = response
          return
        }
        if (response.phase !== 'ready') throw secureError('SECURE_FS_HELPER_INVALID_RESPONSE')
        ready = true
        void Promise.resolve()
          .then(() => beforeReplace?.())
          .then(() => sendCommand('commit'))
          .catch((error: unknown) => {
            beforeReplaceError = error
            sendCommand('cancel')
          })
        return
      }
      finalResponse = response
    }

    child.once('error', () => finish(() => reject(atomicWriteError(
      secureError('SECURE_FS_HELPER_UNAVAILABLE'),
      commitSent ? 'unknown' : 'not_committed',
    ))))
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      outputBuffer += chunk.toString('utf8')
      if (Buffer.byteLength(outputBuffer, 'utf8') > MAX_HELPER_RESPONSE_BYTES) {
        child.kill()
        finish(() => reject(atomicWriteError(
          secureError('SECURE_FS_HELPER_INVALID_RESPONSE'),
          commitSent ? 'unknown' : 'not_committed',
        )))
        return
      }
      try {
        let newline = outputBuffer.indexOf('\n')
        while (newline >= 0) {
          const line = outputBuffer.slice(0, newline).trim()
          outputBuffer = outputBuffer.slice(newline + 1)
          handleLine(line)
          newline = outputBuffer.indexOf('\n')
        }
      } catch (error) {
        child.kill()
        finish(() => reject(atomicWriteError(error, commitSent ? 'unknown' : 'not_committed')))
      }
    })
    child.stderr.resume()
    child.once('close', () => finish(() => {
      if (beforeReplaceError !== undefined) {
        reject(beforeReplaceError)
        return
      }
      try {
        if (outputBuffer.trim()) handleLine(outputBuffer.trim())
        if (!finalResponse) throw atomicWriteError(
          secureError('SECURE_FS_HELPER_INVALID_RESPONSE'),
          commitSent ? 'unknown' : 'not_committed',
        )
        resolve(finalResponse)
      } catch (error) {
        reject(atomicWriteError(error, commitSent ? 'unknown' : 'not_committed'))
      }
    }))
    child.stdin.write(`${input}\n`, 'utf8')
  })
}

function responseError(response: HelperResponse): never {
  const code = typeof response.code === 'string' && /^SECURE_FS_[A-Z0-9_]+$/.test(response.code)
    ? response.code
    : 'SECURE_FS_HELPER_FAILED'
  throw secureError(code)
}

function parseDirectoryEntries(entries: unknown): SecureDirectoryEntry[] {
  if (!Array.isArray(entries) || entries.length > MAX_DIRECTORY_ENTRIES) {
    throw secureError('SECURE_FS_HELPER_INVALID_RESPONSE')
  }
  return entries.map((entry) => {
    if (
      !entry
      || typeof entry !== 'object'
      || typeof (entry as SecureDirectoryEntry).name !== 'string'
      || typeof (entry as SecureDirectoryEntry).isDirectory !== 'boolean'
    ) {
      throw secureError('SECURE_FS_HELPER_INVALID_RESPONSE')
    }
    assertSafeSegment((entry as SecureDirectoryEntry).name)
    return {
      name: (entry as SecureDirectoryEntry).name,
      isDirectory: (entry as SecureDirectoryEntry).isDirectory,
    }
  })
}

function isLinuxMissingFile(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function linuxErrorCode(error: unknown, fallback: string): string {
  const code = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
  if (code === 'EEXIST') return 'SECURE_FS_ALREADY_EXISTS'
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'SECURE_FS_NOT_FOUND'
  return fallback
}

/** Linux 回退：把 capability 的每段路径都解析到根目录内，符号链接不得越界。 */
async function resolveLinuxTarget(rootReal: string, relativePath: string): Promise<{ fullPath: string; finalSegment: string } | null> {
  const segments = relativePath.split('\\').filter(segment => segment.length > 0)
  if (!segments.length) return null
  let current = rootReal
  for (const segment of segments) {
    const candidate = path.join(current, segment)
    let info
    try {
      info = await fsp.lstat(candidate)
    } catch (error) {
      if (!isLinuxMissingFile(error)) return null
      // 尚不存在的路径：只要此前各段都在根目录内即可，剩余段由调用方创建。
      return { fullPath: path.resolve(candidate, ...segments.slice(segments.indexOf(segment) + 1)), finalSegment: segment }
    }
    if (info.isSymbolicLink()) return null
    try {
      const real = await fsp.realpath(candidate)
      const relative = path.relative(rootReal, real)
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null
      current = real
    } catch (error) {
      if (!isLinuxMissingFile(error)) return null
      current = candidate
    }
  }
  return { fullPath: current, finalSegment: segments[segments.length - 1]! }
}

async function linuxFileHandle(target: string): Promise<fsp.FileHandle> {
  // O_NOFOLLOW 阻止最后一段是符号链接；O_NONBLOCK 防止命名管道阻塞打开。
  return fsp.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
}

async function linuxRead(handle: fsp.FileHandle, limit: number): Promise<Buffer> {
  const info = await handle.stat()
  if (!info.isFile()) throw new Error('SECURE_FS_READ_FAILED')
  const chunks: Buffer[] = []
  const scratch = Buffer.allocUnsafe(Math.min(limit + 1, 64 * 1024))
  let total = 0
  while (total <= limit) {
    const { bytesRead } = await handle.read(scratch, 0, Math.min(scratch.length, limit + 1 - total), total)
    if (bytesRead === 0) break
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)))
    total += bytesRead
    if (total > limit) throw new Error('SECURE_FS_FILE_TOO_LARGE')
  }
  return Buffer.concat(chunks, total)
}

async function linuxAtomicWrite(
  rootReal: string,
  target: string,
  buffer: Buffer,
  beforeReplace: (() => void | Promise<void>) | undefined,
  timeoutMs: number,
): Promise<HelperResponse> {
  const fail = (code: string): HelperResponse => ({ ok: false, code })
  const parent = path.dirname(target)
  let temporary: string | undefined
  let staged: fsp.FileHandle | undefined
  let committed = false
  let guardRejected = false
  let timerCancel: () => void = () => {}
  const timer = new Promise<never>((_resolve, reject) => {
    const id = setTimeout(() => reject(new Error('SECURE_FS_HELPER_TIMEOUT')), timeoutMs)
    timerCancel = () => { clearTimeout(id) }
  })
  try {
    await Promise.race([(async () => {
      // 目录必须已解析且位于根目录内；写入不能穿越符号链接。
      const parentReal = await fsp.realpath(parent)
      const parentRelative = path.relative(rootReal, parentReal)
      if (parentRelative === '..' || parentRelative.startsWith(`..${path.sep}`)
        || path.isAbsolute(parentRelative)) throw new Error('SECURE_FS_INVALID_PATH')
      let mode = 0o600
      try {
        const existing = await fsp.lstat(target)
        if (existing.isSymbolicLink()) throw new Error('SECURE_FS_INVALID_PATH')
        mode = existing.mode & 0o777
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'SECURE_FS_INVALID_PATH') {
          if (!isLinuxMissingFile(error)) throw error
        } else throw error
      }
      temporary = path.join(parentReal, `.pagekin-${randomUUID()}.tmp`)
      staged = await fsp.open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
      await staged.writeFile(buffer)
      await staged.sync()
      await staged.close()
      staged = undefined
      await fsp.chmod(temporary, mode)
      // guard 必须在替换之前执行，拒绝时目标文件保持原样。
      try { await beforeReplace?.() } catch (error) { guardRejected = true; throw error }
      await fsp.rename(temporary, target)
      committed = true
      const directory = await fsp.open(parentReal, fsConstants.O_RDONLY)
      try { await directory.sync() } finally { await directory.close() }
    })(), timer])
    return { ok: true }
  } catch (error) {
    if (guardRejected) throw error
    if (temporary && !committed) await fsp.rm(temporary, { force: true }).catch(() => undefined)
    if (staged) await staged.close().catch(() => undefined)
    const code = error instanceof Error && /^SECURE_FS_[A-Z0-9_]+$/.test(error.message)
      ? error.message
      : linuxErrorCode(error, 'SECURE_FS_WRITE_FAILED')
    return fail(code)
  } finally {
    timerCancel()
  }
}

/** Linux 上的安全文件操作：在已校验 capability 的范围内使用 Node fs 完成。 */
async function invokeLinux(request: HelperRequest, timeoutMs: number): Promise<HelperResponse> {
  const fail = (code: string): HelperResponse => ({ ok: false, code })
  let cancelTimer: () => void = () => {}
  const timer = new Promise<never>((_resolve, reject) => {
    const id = setTimeout(() => reject(new Error('SECURE_FS_HELPER_TIMEOUT')), timeoutMs)
    cancelTimer = () => clearTimeout(id)
  })
  try {
    return await Promise.race([linuxInvokeCore(request, timeoutMs), timer])
  } catch (error) {
    if (error instanceof Error && /^SECURE_FS_[A-Z0-9_]+$/.test(error.message)) return fail(error.message)
    return fail('SECURE_FS_HELPER_FAILED')
  } finally {
    cancelTimer()
  }
}

async function linuxInvokeCore(request: HelperRequest, timeoutMs: number): Promise<HelperResponse> {
  const fail = (code: string): HelperResponse => ({ ok: false, code })
  try {
    if (!request || typeof request.rootPath !== 'string' || typeof request.relativePath !== 'string') {
      return fail('SECURE_FS_INVALID_PATH')
    }
    const root = path.resolve(request.rootPath)
    const rootReal = await fsp.realpath(root)
    const identity = captureSecureRootIdentity(rootReal)
    if (identity.volumeSerialNumber !== request.rootIdentity?.volumeSerialNumber
      || identity.fileIndex !== request.rootIdentity?.fileIndex) {
      return fail('SECURE_FS_ROOT_CHANGED')
    }
    const resolved = await resolveLinuxTarget(rootReal, request.relativePath)
    if (!resolved) return fail('SECURE_FS_INVALID_PATH')
    const target = resolved.fullPath

    switch (request.operation) {
      case 'read': {
        const limit = normalizeReadByteLimit(request.maxBytes)
        let handle: fsp.FileHandle | undefined
        try {
          handle = await linuxFileHandle(target)
          return { ok: true, contentBase64: (await linuxRead(handle, limit)).toString('base64') }
        } catch (error) {
          if (error instanceof Error && /^SECURE_FS_[A-Z0-9_]+$/.test(error.message)) return fail(error.message)
          return fail(linuxErrorCode(error, 'SECURE_FS_READ_FAILED'))
        } finally {
          await handle?.close().catch(() => undefined)
        }
      }
      case 'write': {
        if (typeof request.contentBase64 !== 'string') return fail('SECURE_FS_INVALID_OPERATION')
        const buffer = Buffer.from(request.contentBase64, 'base64')
        if (buffer.length > MAX_TEXT_BYTES) return fail('SECURE_FS_FILE_TOO_LARGE')
        return linuxAtomicWrite(rootReal, target, buffer, undefined, timeoutMs)
      }
      case 'rename': {
        if (typeof request.targetRelativePath !== 'string') return fail('SECURE_FS_INVALID_OPERATION')
        const destinationResolved = await resolveLinuxTarget(rootReal, request.targetRelativePath)
        if (!destinationResolved) return fail('SECURE_FS_INVALID_PATH')
        try {
          // link 在目标已存在时原子失败，避免检查后 renamed 覆盖已有备份。
          await fsp.link(target, destinationResolved.fullPath)
          await fsp.unlink(target)
          return { ok: true }
        } catch (error) {
          return fail(linuxErrorCode(error, 'SECURE_FS_RENAME_FAILED'))
        }
      }
      case 'mkdir': {
        try {
          await fsp.mkdir(target, { recursive: true })
          return { ok: true }
        } catch (error) {
          return fail(linuxErrorCode(error, 'SECURE_FS_WRITE_FAILED'))
        }
      }
      case 'exists': {
        try {
          const info = await fsp.lstat(target)
          if (info.isSymbolicLink()) return fail('SECURE_FS_INVALID_PATH')
          return { ok: true, exists: true }
        } catch (error) {
          if (isLinuxMissingFile(error)) return { ok: true, exists: false }
          return fail(linuxErrorCode(error, 'SECURE_FS_READ_FAILED'))
        }
      }
      case 'list': {
        let directory: Awaited<ReturnType<typeof fsp.opendir>> | undefined
        try {
          const stats = await fsp.lstat(target)
          if (!stats.isDirectory()) return fail('SECURE_FS_INVALID_PATH')
          directory = await fsp.opendir(target)
          const entries: SecureDirectoryEntry[] = []
          for await (const entry of directory) {
            // capability 把反斜杠当分隔符；包含反斜杠的文件名不能无损表示。
            if (entry.name.includes('\\')) return fail('SECURE_FS_INVALID_PATH')
            try { assertSafeSegment(entry.name) } catch { return fail('SECURE_FS_INVALID_PATH') }
            if (entries.length >= MAX_DIRECTORY_ENTRIES) return fail('SECURE_FS_DIRECTORY_TOO_LARGE')
            entries.push({ name: entry.name, isDirectory: entry.isDirectory() })
          }
          return { ok: true, entries }
        } catch (error) {
          if (error instanceof Error && /^SECURE_FS_[A-Z0-9_]+$/.test(error.message)) return fail(error.message)
          return fail(linuxErrorCode(error, 'SECURE_FS_READ_FAILED'))
        } finally {
          await directory?.close().catch(() => undefined)
        }
      }
      default:
        return fail('SECURE_FS_INVALID_OPERATION')
    }
  } catch (error) {
    return fail(error instanceof Error && /^SECURE_FS_[A-Z0-9_]+$/.test(error.message)
      ? error.message : 'SECURE_FS_HELPER_FAILED')
  }
}

export function createSecureFileSystem(
  options: WindowsSafeFileSystemOptions = {},
): WindowsSafeFileSystem {
  const platform = options.platform ?? process.platform
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const helperPath = options.helperPath
  const isPackaged = options.isPackaged ?? false
  const resourcesPath = options.resourcesPath ?? (
    typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined
  )
  const cwd = options.cwd ?? process.cwd()
  // Linux 没有官方安全文件 helper；用受 capability 约束的 Node fs 实现等价语义，
  // 路径边界校验仍由 validateCapability / normalizeSecureRelativePath 完成。
  const linuxFallback = options.invoke === undefined && platform === 'linux'
  const usingTestInvoke = options.invoke !== undefined
  // Linux 原子写使用同目录 staging + guard + rename，语义由 linuxAtomicWrite 承担。
  const securePlatform = (): SecureFileSystemPlatform => {
    if (platform === 'win32' || platform === 'darwin') return platform
    throw secureError('SECURE_FS_UNSUPPORTED_PLATFORM')
  }
  const resolveHelperPath = (): string => {
    const supportedPlatform = securePlatform()
    if (helperPath === undefined) {
      return defaultHelperPath({ platform: supportedPlatform, isPackaged, resourcesPath, cwd })
    }
    if (isPackaged) {
      const packagedPath = resourcesPath
        ? path.join(resourcesPath, 'security', helperFileName(supportedPlatform))
        : null
      if (
        !packagedPath
        || (
          supportedPlatform === 'win32'
            ? path.resolve(helperPath).toLocaleLowerCase('en-US')
              !== path.resolve(packagedPath).toLocaleLowerCase('en-US')
            : path.resolve(helperPath) !== path.resolve(packagedPath)
        )
        || !existsSync(packagedPath)
      ) {
        throw secureError('SECURE_FS_HELPER_UNAVAILABLE')
      }
      return packagedPath
    }
    if (!existsSync(helperPath)) throw secureError('SECURE_FS_HELPER_UNAVAILABLE')
    return helperPath
  }
  const invoke = options.invoke ?? (linuxFallback ? (request: HelperRequest) => invokeLinux(request, timeoutMs) : (request: HelperRequest) => {
    const supportedPlatform = securePlatform()
    return invokeBundledHelper(request, supportedPlatform, resolveHelperPath(), timeoutMs)
  })

  const run = async (
    operation: HelperOperation,
    capability: SecureFileCapability,
    fields: Pick<HelperRequest, 'maxBytes' | 'targetRelativePath'> = {},
  ): Promise<HelperResponse> => {
    const safeCapability = validateCapability(capability)
    const response = await invoke({
      operation,
      rootPath: safeCapability.rootPath,
      relativePath: safeCapability.relativePath,
      rootIdentity: safeCapability.rootIdentity,
      ...fields,
    })
    if (!response.ok) responseError(response)
    return response
  }

  const readBytes = async (capability: SecureFileCapability, maxBytes?: number): Promise<Buffer> => {
    const readByteLimit = normalizeReadByteLimit(maxBytes)
    const response = await run('read', capability, { maxBytes: readByteLimit })
    if (typeof response.contentBase64 !== 'string') {
      throw secureError('SECURE_FS_HELPER_INVALID_RESPONSE')
    }
    const maximumEncodedLength = Math.ceil(readByteLimit / 3) * 4
    if (response.contentBase64.length > maximumEncodedLength) {
      throw secureError('SECURE_FS_FILE_TOO_LARGE')
    }
    const buffer = Buffer.from(response.contentBase64, 'base64')
    if (buffer.length > readByteLimit) throw secureError('SECURE_FS_FILE_TOO_LARGE')
    return buffer
  }

  return {
    readBytes,

    async readText(capability, maxBytes) {
      const buffer = await readBytes(capability, maxBytes)
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
      } catch {
        throw secureError('SECURE_FS_INVALID_TEXT')
      }
    },

    async writeTextAtomically(capability, content, beforeReplace) {
      if (typeof content !== 'string') throw secureError('SECURE_FS_INVALID_TEXT')
      const buffer = Buffer.from(content, 'utf8')
      if (buffer.length > MAX_TEXT_BYTES) throw secureError('SECURE_FS_FILE_TOO_LARGE')
      const safeCapability = validateCapability(capability)
      const request: HelperRequest = {
        operation: 'write',
        rootPath: safeCapability.rootPath,
        relativePath: safeCapability.relativePath,
        rootIdentity: safeCapability.rootIdentity,
        contentBase64: buffer.toString('base64'),
      }
      if (linuxFallback) {
        const resolved = await resolveLinuxTarget(
          await fsp.realpath(safeCapability.rootPath), safeCapability.relativePath)
        if (!resolved) throw secureError('SECURE_FS_INVALID_PATH')
        const rootReal = await fsp.realpath(safeCapability.rootPath)
        const response = await linuxAtomicWrite(rootReal,
          resolved.fullPath, buffer, beforeReplace, timeoutMs)
        if (!response.ok) responseError(response)
        return
      }
      if (usingTestInvoke) {
        const response = await invoke(request)
        if (!response.ok) responseError(response)
        await beforeReplace?.()
        return
      }
      const supportedPlatform = securePlatform()
      const response = await invokeBundledAtomicWrite(
        request,
        supportedPlatform,
        resolveHelperPath(),
        timeoutMs,
        beforeReplace,
      )
      if (!response.ok) responseError(response)
    },

    async renameWithoutReplacing(capability, targetRelativePath) {
      const target = normalizeSecureRelativePath(targetRelativePath)
      if (!target) throw secureError('SECURE_FS_INVALID_PATH')
      await run('rename', capability, { targetRelativePath: target })
    },

    async mkdir(capability) {
      await run('mkdir', capability)
    },

    async exists(capability) {
      const response = await run('exists', capability)
      if (typeof response.exists !== 'boolean') throw secureError('SECURE_FS_HELPER_INVALID_RESPONSE')
      return response.exists
    },

    async listDirectory(capability) {
      const response = await run('list', capability)
      return parseDirectoryEntries(response.entries)
    },
  }
}

export const createWindowsSafeFileSystem = createSecureFileSystem

export const windowsSafeFileSystem = createSecureFileSystem({
  isPackaged: electronAppIsPackaged(),
})
