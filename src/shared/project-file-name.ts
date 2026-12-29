const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu

function replaceInvalidCharacters(value: string): string {
  return Array.from(value, character => character.charCodeAt(0) < 32 ? '_' : character)
    .join('')
    .replace(/[<>:"/\\|?*]/gu, '_')
}

function portableStem(value: string, fallback: string): string {
  const stem = value.replace(/[. ]+$/u, '')
  if (!stem) return fallback
  return WINDOWS_DEVICE_NAME.test(stem) ? `_${stem}` : stem
}

export function sanitizeProjectName(name: string): string {
  const trimmed = name.trim()
  const baseName = trimmed.split(/[\\/]/u).pop() || trimmed
  return replaceInvalidCharacters(baseName).trim() || '未命名项目'
}

export function projectDirectoryName(name: string): string {
  const displayName = sanitizeProjectName(name)
  if (displayName === '.' || displayName === '..') throw new Error('PROJECT_DIRECTORY_OUTSIDE_PARENT')
  return portableStem(displayName, '未命名项目')
}

export function exportFileStem(name: string): string {
  return portableStem(replaceInvalidCharacters(name).trim(), 'novel')
}
