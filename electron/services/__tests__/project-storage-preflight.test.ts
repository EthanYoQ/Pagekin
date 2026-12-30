import path from 'node:path'
import { projectDirectoryName } from '../../../src/shared/project-file-name'
import { describe, expect, it } from 'vitest'

import {
  isProjectStoragePreflightError,
  projectStoragePreflightFailure,
  ProjectStoragePreflightError,
  assertProjectMigrationPathsSupported,
  assertProjectStoragePathSupported,
} from '../project-storage-preflight'
import { failureText, publicWireFailure, wireFailure } from '../../../src/i18n/app-errors'
import type { ErrorDisplayLocale } from '../../../src/i18n/types'

describe('project storage preflight failure seam', () => {
  it('设备名新建目录在 Windows 默认的 85 码元边界通过，超出一个码元时拒绝', () => {
    const parent = 'C:\\books'
    const title = 'CON.'.padEnd(85 - parent.length - 1, 'a')
    const root = path.win32.join(parent, projectDirectoryName(title))
    expect(root.length).toBe(85)
    expect(() => assertProjectStoragePathSupported(root, { platform: 'win32' })).not.toThrow()
    expect(() => assertProjectStoragePathSupported(root + 'a', { platform: 'win32' })).toThrow(
      expect.objectContaining({ projectRootLength: 86, maxProjectRootLength: 85 }),
    )
  })

  it('includes the longer vector staging path before any project migration write', () => {
    expect(() => assertProjectMigrationPathsSupported('C:\\short', { platform: 'win32' })).not.toThrow()
    expect(() => assertProjectMigrationPathsSupported(`C:\\${'a'.repeat(140)}`, { platform: 'win32' })).toThrow(ProjectStoragePreflightError)
  })
  it('maps the typed preflight error to one sanitized AppFailure contract', () => {
    const error = new ProjectStoragePreflightError(250, 120, 'knowledge-base')

    expect(isProjectStoragePreflightError(error)).toBe(true)
    expect(projectStoragePreflightFailure(error)).toEqual({
      success: false,
      errorCode: 'PROJECT_STORAGE_PATH_UNSUPPORTED',
      error: error.message,
      failure: { code: 'PROJECT_STORAGE_PATH_UNSUPPORTED', note: { key: 'error.projectPathTooDeepForKnowledgeBase', params: { max: 120 } } },
    })
  })

  it('路径过深的说明过 IPC 后按界面语言显示，旧 error 字段用同一句', () => {
    for (const [storage, zh] of [
      ['project', '路径超过 120 字符，请把作品移到 D:\\Novels 下。'],
      ['knowledge-base', '路径超过 120 字符，知识库不可用，作品能用。请移到短路径。'],
    ] as const) {
      const shown = projectStoragePreflightFailure(new ProjectStoragePreflightError(250, 120, storage))!
      expect(shown.error).toBe(zh)
      const received = wireFailure(publicWireFailure(JSON.parse(JSON.stringify(shown.failure))))!
      expect(failureText('zh-CN' as ErrorDisplayLocale, received)).toBe(zh)
      expect(failureText('en-US' as ErrorDisplayLocale, received)).toContain('over 120 characters')
      expect(failureText('ja-JP' as ErrorDisplayLocale, received)).toContain('120 文字を超えて')
    }
  })

  it('accepts a cross-realm Error carrying the exact stable code but rejects plain duck-typed objects', () => {
    const serializedError = Object.assign(new Error('move the project'), {
      code: 'PROJECT_STORAGE_PATH_UNSUPPORTED',
    })

    expect(projectStoragePreflightFailure(serializedError)).toEqual({
      success: false,
      errorCode: 'PROJECT_STORAGE_PATH_UNSUPPORTED',
      error: 'move the project',
      failure: { code: 'PROJECT_STORAGE_PATH_UNSUPPORTED' },
    })
    expect(isProjectStoragePreflightError({
      code: 'PROJECT_STORAGE_PATH_UNSUPPORTED',
      message: 'forged object',
    })).toBe(false)
    expect(projectStoragePreflightFailure(new Error('ordinary failure'))).toBeUndefined()
  })
})
