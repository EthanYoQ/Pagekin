import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { resolveProjectDir } from '../project-path'
import { normalizeSecureRelativePath } from '../../security/windows-safe-file-system'

describe('resolveProjectDir', () => {
  it.each([
    ['CON', '_ON'],
    ['CON .星夜', '_ON .星夜'],
    ['...', '未命名项目'],
    ['   ', '未命名项目'],
    ['cOn.alpha', '_On.alpha'],
    ['LPT¹.卷一', '_PT¹.卷一'],
    ['测试书... ', '测试书'],
    ['星夜\u3000...', '星夜'],
    ['星夜.\u00a0..\u3000.', '星夜'],
    ['卷\u3000二.章\ufeff...', '卷\u3000二.章'],
    ['.\u3000..', '未命名项目'],
    ['COM1\u3000...', '_OM1'],
    ['COM1.\u00a0..', '_OM1'],
    ['COM10', 'COM10'],
    ['目录/第一卷\\书\u0001名', '书_名'],
  ])('作品名 %s 生成可用于文件操作的目录段', (title, expected) => {
    const parent = path.resolve('books')
    const directory = path.relative(parent, resolveProjectDir(parent, title))
    expect(normalizeSecureRelativePath(directory)).toBe(expected)
    expect(directory).toBe(expected)
  })

  it.each([
    'cOn.' + '星'.repeat(83) + 'ab',
    'LPT³.𠮷.卷二',
    'COM9 .笔记',
    'AUX',
    'prn',
    'NuL.序',
  ])('设备名 %s 改写后保留原长度及扩展名', title => {
    const directory = path.basename(resolveProjectDir('books', title))
    expect(normalizeSecureRelativePath(directory)).toBe(directory)
    expect(directory.slice(1)).toBe(title.slice(1))
    expect(directory.length).toBe(title.length)
    expect(Buffer.byteLength(directory)).toBe(Buffer.byteLength(title))
  })

  it('does not append a Windows absolute path as a child project name', () => {
    const projectDir = resolveProjectDir('C:\\SoftWare\\FUN\\Taven', 'C:\\Users\\Example\\OneDrive\\Desktop\\蓝天航空公司的空姐')

    expect(projectDir).toBe(path.join('C:\\SoftWare\\FUN\\Taven', '蓝天航空公司的空姐'))
  })
})
