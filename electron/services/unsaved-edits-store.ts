import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { WebContents } from 'electron'
import { ignoreFailureSync, parseJsonOrUndefined } from '../../src/shared/ignore-failure'
import type { UnsavedEdits, UnsavedEditsChannels } from '../../src/shared/unsaved-edits'
import { removeInterruptedJsonWrites, writeJsonFile } from '../utils/config-utils'
import { retryWhileWindowsFileBusy } from '../utils/windows-file-busy-retry'
import { assertGlobalPathAccess, getGlobalDataRoot } from './app-data-locator'

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

interface RendererClaims {
  projectIds: Set<string>
  onlyAnnotationsProjects: Set<string>
  closing: boolean
}

const claimsByRenderer = new WeakMap<WebContents, RendererClaims>()

function claimsOf(renderer: WebContents): RendererClaims {
  const claims = claimsByRenderer.get(renderer) ?? {
    projectIds: new Set<string>(),
    onlyAnnotationsProjects: new Set<string>(),
    closing: false,
  }
  claimsByRenderer.set(renderer, claims)
  return claims
}

function isOnlyChapterAnnotations(edits: UnsavedEdits | null): boolean {
  return Boolean(
    edits
    && edits.tabs.length === 0
    && edits.ledgers.length === 0
    && Array.isArray(edits.chapterAnnotations)
    && edits.chapterAnnotations.some(item => Array.isArray(item.annotations) && item.annotations.length > 0),
  )
}

function editsPath(projectId: string): string {
  if (!UUID.test(projectId)) throw new Error('UNSAVED_EDITS_PROJECT_ID_INVALID')
  return path.join(getGlobalDataRoot(), 'unsaved-edits', `${projectId}.json`)
}

function removeEdits(projectId: string): void {
  retryWhileWindowsFileBusy(() => fs.rmSync(editsPath(projectId), { force: true }))
}

function readIfExists(filePath: string): string | null {
  assertGlobalPathAccess(filePath)
  try {
    return fs.readFileSync(filePath, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function readUnsavedEdits(renderer: WebContents, projectId: string): UnsavedEditsChannels['unsaved-edits:read']['return'] {
  const filePath = editsPath(projectId)
  if (claimsOf(renderer).projectIds.has(projectId)) return null
  const content = readIfExists(filePath)
  if (content === null) return null
  const stored = parseJsonOrUndefined(content, '未保存内容的留存不是完整的 JSON') as { version?: unknown } | null | undefined
  if (stored?.version === 1) return stored as UnsavedEdits
  return Number(stored?.version) > 1 ? 'newer' : 'damaged'
}

export function setAsideUnsavedEdits(projectId: string): void {
  const filePath = editsPath(projectId)
  assertGlobalPathAccess(filePath)
  retryWhileWindowsFileBusy(() => fs.renameSync(filePath, `${filePath}.${randomUUID()}.bad`))
}

export function writeUnsavedEdits(renderer: WebContents, projectId: string, edits: UnsavedEdits | null): boolean {
  const filePath = editsPath(projectId)
  const claims = claimsOf(renderer)
  if (claims.closing) return false
  if (!claims.projectIds.has(projectId)) {
    ignoreFailureSync('没能清掉写到一半的留存', () => removeInterruptedJsonWrites(filePath))
    claims.projectIds.add(projectId)
  }
  if (edits) writeJsonFile(filePath, edits)
  else removeEdits(projectId)
  if (isOnlyChapterAnnotations(edits)) claims.onlyAnnotationsProjects.add(projectId)
  else claims.onlyAnnotationsProjects.delete(projectId)
  return true
}

export function releaseUnsavedEdits(renderer: WebContents, projectId: string): void {
  editsPath(projectId)
  const claims = claimsByRenderer.get(renderer)
  if (!claims) return
  claims.projectIds.delete(projectId)
  claims.onlyAnnotationsProjects.delete(projectId)
}

export function settleUnsavedEditsOnClose(renderer: WebContents): void {
  const claims = claimsOf(renderer)
  claims.closing = true
  for (const projectId of claims.projectIds) {
    if (claims.onlyAnnotationsProjects.has(projectId)) continue
    ignoreFailureSync('关窗时没能删除未保存内容的留存', () => {
      removeEdits(projectId)
    })
  }
}

export function forgetUnsavedEditsClaims(renderer: WebContents): void {
  claimsByRenderer.delete(renderer)
}
