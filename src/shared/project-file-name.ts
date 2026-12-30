export const PROJECT_DIRECTORY_OUTSIDE_PARENT = 'PROJECT_DIRECTORY_OUTSIDE_PARENT'
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu

function replaceInvalidCharacters(value: string): string {
  return Array.from(value, character => character.charCodeAt(0) < 32 ? '_' : character)
    .join('')
    .replace(/[<>:"/\\|?*]/gu, '_')
}

export function protectWindowsDeviceName(stem: string): string {
  return WINDOWS_DEVICE_NAME.test(stem) ? `_${stem}` : stem
}

export function sanitizeProjectName(name: string): string {
  const trimmed = name.trim()
  const baseName = trimmed.split(/[\\/]/u).pop() || trimmed
  return replaceInvalidCharacters(baseName).trim() || '未命名项目'
}

export function trimDirectoryNameEnd(name: string): string {
  return name.replace(/[.\s]+$/u, '')
}

export function projectDirectoryName(name: string): string {
  const displayName = sanitizeProjectName(name)
  if (displayName === '.' || displayName === '..') throw new Error(PROJECT_DIRECTORY_OUTSIDE_PARENT)
  const directoryName = trimDirectoryNameEnd(displayName) || '未命名项目'
  return WINDOWS_DEVICE_NAME.test(directoryName) ? `_${directoryName.slice(1)}` : directoryName
}

export function exportFileStem(name: string): { stem: string, renamedDevice: boolean } {
  const stem = replaceInvalidCharacters(name).replace(/[. ]+$/u, '').trim() || 'novel'
  const safeStem = protectWindowsDeviceName(stem)
  return { stem: safeStem, renamedDevice: safeStem !== stem }
}
