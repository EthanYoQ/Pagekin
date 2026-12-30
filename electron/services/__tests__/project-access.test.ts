import { initializeLegacyBaselineSchema } from '../../migrations/baseline-schema'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSecureFileCapability, createWindowsSafeFileSystem } from '../../security/windows-safe-file-system'
import {
  PROJECT_MANIFEST_RELATIVE_PATH,
  ProjectAccessService,
  type TrustedProject,
} from '../project-access'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')
const temporaryRoots: string[] = []

function makeProjectRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-project-access-'))
  temporaryRoots.push(root)
  fs.mkdirSync(path.dirname(path.join(root, PROJECT_MANIFEST_RELATIVE_PATH)), { recursive: true })
  fs.writeFileSync(
    path.join(root, PROJECT_MANIFEST_RELATIVE_PATH),
    JSON.stringify({
      schemaVersion: 1,
      kind: 'ai-novel-project',
      projectId: '11111111-1111-4111-8111-111111111111',
      createdAt: '2026-07-26T00:00:00.000Z',
      storageFormat: 'ai-novel',
      storageVersion: 1,
    }),
    'utf8',
  )
  return root
}

function makeLegacyProjectRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-legacy-project-'))
  temporaryRoots.push(root)
  fs.mkdirSync(path.join(root, '.vela'), { recursive: true })
  const database = new Database(path.join(root, '.vela', 'vela.db'))
  database.transaction(() => initializeLegacyBaselineSchema(database))()
  database.close()
  return root
}

function makeUnrelatedSqliteRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-unrelated-sqlite-'))
  temporaryRoots.push(root)
  fs.mkdirSync(path.join(root, '.vela'), { recursive: true })
  const database = new Database(path.join(root, '.vela', 'vela.db'))
  database.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY, value TEXT)')
  database.close()
  return root
}

function inventory(root: string): string[] {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()
}

describe('canonical migration admission boundary', () => {
  it('does not admit target-installed before switched even when its manifest is valid', () => {
    const root = makeProjectRoot(), access = new ProjectAccessService()
    const control = path.join(root, '.ai-novel-migration'); fs.mkdirSync(control)
    fs.writeFileSync(path.join(control, 'journal.json'), JSON.stringify({ version: 1, projectId: '11111111-1111-4111-8111-111111111111', phase: 'target-installed' }))
    const before = inventory(root)
    expect(() => access.probeExistingProject(root)).toThrow('PROJECT_MIGRATION_RECOVERY_REQUIRED')
    expect(inventory(root)).toEqual(before)
  })
})

function trustedProject(access: ProjectAccessService, root: string): TrustedProject {
  const probed = access.probeExistingProject(root)
  if (probed.kind !== 'manifest') throw new Error('Expected a manifest project')
  return probed
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('ProjectAccessService project session seam', () => {
  it('设备名改写后能在 Windows 预检边界创建并重开作品', () => {
    const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pk-dir-')))
    temporaryRoots.push(parent)
    const title = 'CON.星'
    const expectedLength = path.join(parent, title).length
    const access = new ProjectAccessService({
      platform: 'win32',
      maxNativePathCharacters: 259 - 85 + expectedLength,
    })
    const project = access.createProject(parent, title)
    expect(project.rootPath.length).toBe(expectedLength)
    expect(() => access.createProject(parent, title + 'a')).toThrow(expect.objectContaining({
      code: 'PROJECT_STORAGE_PATH_UNSUPPORTED', maxProjectRootLength: expectedLength,
    }))
    expect(access.probeExistingProject(project.rootPath)).toEqual(project)
  })

  it.runIf(process.platform === 'linux')('设备名占满 255 字节时仍能新建并读回项目清单', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-dir-'))
    temporaryRoots.push(parent)
    const title = 'CON.' + '星'.repeat(81) + '𠮷𠮷'
    const access = new ProjectAccessService()
    const project = access.createProject(parent, title)
    expect(Buffer.byteLength(path.basename(project.rootPath))).toBe(255)
    expect(access.probeExistingProject(project.rootPath)).toEqual(project)
  })

  it('设备名与普通名落在同一目录时保留已有作品和相邻的旧作品', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-dir-'))
    temporaryRoots.push(parent)
    const access = new ProjectAccessService()
    const neighbor = access.createProject(parent, '_CON.星')
    const project = access.createProject(parent, 'CON.星...')
    expect(() => access.createProject(parent, '_ON.星')).toThrow('PROJECT_DIRECTORY_EXISTS')
    expect(access.probeExistingProject(project.rootPath)).toEqual(project)
    expect(access.probeExistingProject(neighbor.rootPath)).toEqual(neighbor)
    expect(neighbor.projectId).not.toBe(project.projectId)
  })

  it.each([
    ['星夜', '星夜\u3000...'],
    ['星夜\u00a0...', '星夜'],
    ['COM1.\u3000..', '_OM1'],
  ])('先建 %s 后再建 %s 时拒绝第二次创建并保留第一部作品', (first, second) => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-name-'))
    temporaryRoots.push(parent)
    const access = new ProjectAccessService()
    const original = access.createProject(parent, first)
    expect(() => access.createProject(parent, second)).toThrow('PROJECT_DIRECTORY_EXISTS')
    expect(access.probeExistingProject(original.rootPath)).toEqual(original)
  })

  it('标题生成的目录重名时保留原作品', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-name-'))
    temporaryRoots.push(parent)
    const access = new ProjectAccessService()
    const created = access.createProject(parent, '星夜...')
    expect(path.basename(created.rootPath)).toBe('星夜')
    expect(() => access.createProject(parent, '星夜')).toThrow('PROJECT_DIRECTORY_EXISTS')
    expect(access.probeExistingProject(created.rootPath)).toEqual(created)
  })

  it.each(['旧书...', '旧书\u3000'])('按选中的旧目录 %s 识别清单，即使同名的新目录已经存在', oldDirectory => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-name-'))
    temporaryRoots.push(parent)
    const access = new ProjectAccessService()
    const oldBook = access.createProject(parent, '旧书')
    const oldPath = path.join(parent, oldDirectory)
    fs.renameSync(oldBook.rootPath, oldPath)
    const newBook = access.createProject(parent, '旧书')
    expect(access.probeExistingProject(oldPath)).toMatchObject({
      projectId: oldBook.projectId, rootPath: fs.realpathSync.native(oldPath),
    })
    expect(access.probeExistingProject(newBook.rootPath)).toEqual(newBook)
    for (const dotSegment of ['.', '..']) {
      expect(() => access.createProject(parent, dotSegment)).toThrow('PROJECT_DIRECTORY_OUTSIDE_PARENT')
    }
  })

  it.runIf(process.platform === 'win32')('尾点旧目录的文件读取不会返回相邻作品的内容', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-name-'))
    temporaryRoots.push(parent)
    const oldPath = path.join(parent, '星夜...')
    const newPath = path.join(parent, '星夜')
    fs.mkdirSync(oldPath)
    fs.mkdirSync(newPath)
    fs.writeFileSync(path.join(oldPath, 'note.txt'), '旧书')
    fs.writeFileSync(path.join(newPath, 'note.txt'), '新书')
    const capability = createSecureFileCapability(oldPath, path.join(oldPath, 'note.txt'))
    try {
      expect(await createWindowsSafeFileSystem().readText(capability)).toBe('旧书')
    } catch (error) {
      expect(error).toMatchObject({ message: 'SECURE_FS_ROOT_CHANGED' })
    }
  })

  it('rejects a Windows project whose derived native storage path is unsafe before creating the project root', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-storage-preflight-'))
    temporaryRoots.push(parent)
    const options = {
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
      platform: 'win32' as NodeJS.Platform,
    }
    const access = new ProjectAccessService(options)
    const projectName = 'x'.repeat(246 - parent.length - 1)
    const requestedRoot = path.join(parent, projectName)
    expect(requestedRoot.length).toBe(246)

    expect(() => access.createProject(parent, projectName)).toThrow(expect.objectContaining({
      code: 'PROJECT_STORAGE_PATH_UNSUPPORTED',
    }))
    expect(fs.existsSync(requestedRoot)).toBe(false)
  })

  it('rejects opening an existing Windows project with an unsafe derived storage path without changing its files', () => {
    const root = makeProjectRoot()
    const before = inventory(root)
    const options = {
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
      platform: 'win32' as NodeJS.Platform,
      maxNativePathCharacters: root.length + path.win32.join('.vela', 'vela.db-wal').length,
    }
    const access = new ProjectAccessService(options)

    expect(() => access.probeExistingProject(root)).toThrow(expect.objectContaining({
      code: 'PROJECT_STORAGE_PATH_UNSUPPORTED',
    }))
    expect(inventory(root)).toEqual(before)
  })

  it('keeps an existing project recoverable when SQLite is safe but its knowledge-base path is too deep', () => {
    const root = makeProjectRoot()
    const access = new ProjectAccessService({
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
      platform: 'win32',
      maxNativePathCharacters: 120,
    })

    expect(access.probeExistingProject(root)).toMatchObject({
      kind: 'manifest',
      projectId: '11111111-1111-4111-8111-111111111111',
      rootPath: fs.realpathSync.native(root),
    })
  })

  it('issues a new lease when the same Windows root is reopened and rejects the old lease', () => {
    const root = makeProjectRoot()
    const access = new ProjectAccessService({
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
      newLeaseId: (() => {
        let next = 0
        return () => `lease-${++next}`
      })(),
    })

    const first = access.beginSession(trustedProject(access, root))
    const reopened = access.beginSession(
      trustedProject(access, process.platform === 'win32' ? root.toLocaleUpperCase('en-US') : root),
    )

    expect(reopened.projectId).toBe(first.projectId)
    expect(reopened.rootPath).toBe(first.rootPath)
    expect(reopened.leaseId).not.toBe(first.leaseId)
    expect(() => access.assertCurrentSession(first)).toThrow('PROJECT_SESSION_STALE')
    expect(access.assertCurrentSession(reopened)).toEqual(reopened)
  })

  it('captures an immutable current-lease snapshot without exposing the live lease object', () => {
    const root = makeProjectRoot()
    const access = new ProjectAccessService({
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
      newLeaseId: (() => {
        let next = 0
        return () => `lease-${++next}`
      })(),
    })

    const first = access.beginSession(trustedProject(access, root))
    const snapshot = access.captureCurrentSession()
    const reopened = access.beginSession(trustedProject(access, root))

    expect(snapshot).toEqual(first)
    expect(snapshot).not.toBe(first)
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(snapshot?.leaseId).toBe('lease-1')
    expect(reopened.leaseId).toBe('lease-2')
    expect(() => access.assertCurrentSession(snapshot!)).toThrow('PROJECT_SESSION_STALE')
  })

  it('accepts only the active lease bound to the active canonical project root', () => {
    const root = makeProjectRoot()
    const otherRoot = makeProjectRoot()
    const access = new ProjectAccessService({
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
      newLeaseId: (() => {
        let next = 0
        return () => `lease-${++next}`
      })(),
    })
    const oldLease = access.beginSession(trustedProject(access, root))
    const activeLease = access.beginSession(trustedProject(access, root))

    expect(() => access.assertCurrentProjectContext({
      projectId: oldLease.projectId,
      leaseId: oldLease.leaseId,
      projectPath: root,
    }, root)).toThrow('PROJECT_SESSION_STALE')
    expect(access.assertCurrentProjectContext({
      projectId: activeLease.projectId,
      leaseId: activeLease.leaseId,
      projectPath: process.platform === 'win32' ? root.toLocaleUpperCase('en-US') : root,
    }, root)).toEqual(activeLease)
    expect(() => access.assertCurrentProjectContext({
      projectId: activeLease.projectId,
      leaseId: activeLease.leaseId,
      projectPath: otherRoot,
    }, root)).toThrow('PROJECT_SESSION_ROOT_MISMATCH')
  })

  it('creates a stable manifest before a new directory can be probed as a project', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-project-parent-'))
    temporaryRoots.push(parent)
    const access = new ProjectAccessService({
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
    })

    const created = access.createProject(parent, '新小说')
    const manifestPath = path.join(created.rootPath, PROJECT_MANIFEST_RELATIVE_PATH)
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

    expect(manifest).toMatchObject({
      schemaVersion: 1,
      kind: 'ai-novel-project',
      projectId: created.projectId,
    })
    expect(access.probeExistingProject(created.rootPath)).toEqual(created)
  })

  it('reopens a created manifest project after its previous session is closed', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-project-reopen-'))
    temporaryRoots.push(parent)
    const access = new ProjectAccessService({
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
      newLeaseId: (() => {
        let next = 0
        return () => `lease-${++next}`
      })(),
    })

    const created = access.createProject(parent, '可重开小说')
    const firstSession = access.beginSession(created)
    access.invalidateCurrentSession()
    const reopened = access.beginSession(trustedProject(access, created.rootPath))

    expect(reopened).toMatchObject({
      projectId: created.projectId,
      rootPath: created.rootPath,
      leaseId: 'lease-2',
    })
    expect(() => access.assertCurrentSession(firstSession)).toThrow('PROJECT_SESSION_STALE')
  })

  it('identifies an ordinary parent directory as a selection error without trusting it', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-project-parent-only-'))
    temporaryRoots.push(parent)
    const access = new ProjectAccessService({
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
    })

    expect(() => access.probeExistingProject(parent)).toThrow(expect.objectContaining({
      code: 'PROJECT_ROOT_REQUIRED',
    }))
    expect(inventory(parent)).toEqual([])
  })

  it('allows a new child project below the user home without ever treating the home itself as a project', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-home-parent-'))
    temporaryRoots.push(home)
    const access = new ProjectAccessService({ homePath: home })

    const created = access.createProject(home, 'home-child')

    expect(access.sameCanonicalProjectRoot(created.rootPath, path.join(home, 'home-child'))).toBe(true)
    expect(() => access.probeExistingProject(home)).toThrow('PROJECT_DIRECTORY_HOME')
  })

  it('recognizes only a trusted legacy SQLite fingerprint without writing during probe, then refuses unqualified adoption', () => {
    const root = makeLegacyProjectRoot()
    const access = new ProjectAccessService({
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
    })
    const beforeProbe = inventory(root)
    const databasePath = path.join(root, '.vela', 'vela.db')
    const beforeBytes = fs.readFileSync(databasePath)

    const legacy = access.probeExistingProject(root)

    expect(legacy).toMatchObject({
      kind: 'legacy',
      legacyFingerprint: 'vela-sqlite-v1',
      rootPath: expect.any(String),
    })
    if (legacy.kind !== 'legacy') throw new Error('Expected a legacy project probe')
    expect(inventory(root)).toEqual(beforeProbe)
    expect(fs.readFileSync(databasePath)).toEqual(beforeBytes)
    expect(() => access.adoptLegacyProject(legacy)).toThrow('PROJECT_MIGRATION_NOT_QUALIFIED')
    expect(fs.readFileSync(databasePath)).toEqual(beforeBytes)
    expect(inventory(root)).toEqual(beforeProbe)
  })

  it('rejects an unrelated SQLite file that merely uses the legacy database filename', () => {
    const root = makeUnrelatedSqliteRoot()
    const access = new ProjectAccessService({
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
    })

    expect(() => access.probeExistingProject(root)).toThrow('PROJECT_ROOT_REQUIRED')
  })

  it('canonicalizes a Windows junction to the same trusted project root', () => {
    const root = makeProjectRoot()
    const junctionParent = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-junction-parent-'))
    temporaryRoots.push(junctionParent)
    const junction = path.join(junctionParent, 'project-link')
    fs.symlinkSync(root, junction, 'junction')
    const access = new ProjectAccessService({
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
    })

    expect(trustedProject(access, junction)).toEqual(trustedProject(access, root))
    expect(access.sameCanonicalProjectRoot(junction, root)).toBe(true)
  })

  it('rejects a project manifest reached through an internal junction that escapes the root', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-escaped-root-'))
    temporaryRoots.push(root)
    const externalProject = makeProjectRoot()
    fs.symlinkSync(path.join(externalProject, '.ai-novel'), path.join(root, '.ai-novel'), 'junction')
    const access = new ProjectAccessService({
      homePath: path.join(os.tmpdir(), 'not-the-project-home'),
    })

    expect(() => access.probeExistingProject(root)).toThrow('PROJECT_DIRECTORY_UNSAFE')
  })

  it('authorizes deletion only for the active leased project root', () => {
    const root = makeProjectRoot()
    const home = makeProjectRoot()
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-delete-outside-'))
    temporaryRoots.push(outside)
    const access = new ProjectAccessService({
      homePath: home,
      newLeaseId: () => 'active-lease',
    })
    const lease = access.beginSession(trustedProject(access, root))

    expect(access.authorizeDeletion(lease, root)).toEqual(lease.rootPath)
    expect(() => access.authorizeDeletion(lease, path.dirname(root)))
      .toThrow('PROJECT_DELETE_TARGET_MISMATCH')
    expect(() => access.authorizeDeletion(lease, outside))
      .toThrow('PROJECT_DELETE_TARGET_MISMATCH')
    expect(() => access.authorizeDeletion(lease, path.parse(root).root))
      .toThrow('PROJECT_DIRECTORY_DRIVE_ROOT')
    expect(() => access.authorizeDeletion(lease, home))
      .toThrow('PROJECT_DIRECTORY_HOME')
    expect(() => access.authorizeDeletion({ ...lease, leaseId: 'old-lease' }, root))
      .toThrow('PROJECT_SESSION_STALE')
  })

  it('rejects an ordinary directory, the user home, and a drive root as project roots', () => {
    const ordinaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-ordinary-'))
    temporaryRoots.push(ordinaryDirectory)
    const home = makeProjectRoot()
    const access = new ProjectAccessService({ homePath: home })

    expect(() => access.probeExistingProject(ordinaryDirectory))
      .toThrow('PROJECT_ROOT_REQUIRED')
    expect(() => access.probeExistingProject(home))
      .toThrow('PROJECT_DIRECTORY_HOME')
    expect(() => access.probeExistingProject(path.parse(home).root))
      .toThrow('PROJECT_DIRECTORY_DRIVE_ROOT')
  })
})

it('legacy discovery with WAL and no SHM leaves the source inventory and bytes unchanged', () => {
  const root = makeLegacyProjectRoot(), file = path.join(root, '.vela', 'vela.db')
  const seed = path.join(root, 'seed.db'), db = new Database(seed)
  try {
    db.pragma('journal_mode = WAL'); db.pragma('wal_autocheckpoint = 0')
    db.transaction(() => initializeLegacyBaselineSchema(db))()
    db.prepare('INSERT INTO contents(body) VALUES (?)').run('WAL-only author text')
    fs.copyFileSync(seed, file); fs.copyFileSync(seed + '-wal', file + '-wal')
  } finally { db.close(); fs.unlinkSync(seed) }
  const snapshot = () => fs.readdirSync(path.dirname(file)).sort().map(name => [name, fs.readFileSync(path.join(path.dirname(file), name)).toString('base64')])
  const before = snapshot()
  expect(new ProjectAccessService().probeExistingProject(root)).toMatchObject({ kind: 'legacy' })
  expect(snapshot()).toEqual(before)
  expect(fs.existsSync(file + '-shm')).toBe(false)
})
it('refuses a switched journal supplied through an external directory junction', () => {
  const root = makeProjectRoot(), external = makeProjectRoot()
  fs.writeFileSync(path.join(external, 'journal.json'), JSON.stringify({ version: 1, phase: 'switched', projectId: '11111111-1111-4111-8111-111111111111' }))
  fs.symlinkSync(external, path.join(root, '.ai-novel-migration'), 'junction')
  expect(() => new ProjectAccessService().probeExistingProject(root)).toThrow('PROJECT_MIGRATION_RECOVERY_REQUIRED')
})
