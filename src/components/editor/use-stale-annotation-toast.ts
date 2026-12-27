import { useEffect, useRef } from 'react'
import type { LocalizedText } from '../../i18n/core'
import { pluralEn } from '../../shared/plural-en'
import { sameProjectPathKey } from '../../shared/project-session-context'
import type { StaleAnnotationWarning } from '../../shared/unsaved-edits'
import { useEditorStore, type EditorTab } from '../../stores/editor-store'
import { useLocaleStore } from '../../stores/locale-store'
import { isChapterAnnotationCopyName } from '../../stores/unsaved-copy-text'
import { pushToast } from '../ui/ToastStack'

export const STALE_ANNOTATION_TOAST_MS = 8000

function isProjectAnnotationCopy(tab: EditorTab, projectKey: string): boolean {
  return tab.unsavedCopy === true && Boolean(tab.projectKey && sameProjectPathKey(tab.projectKey, projectKey))
}

function matchesChapterAnnotationCopyMeta(tab: EditorTab, chapterNumber: number): boolean {
  return tab.unsavedCopyMeta?.kind === 'annotations' && tab.unsavedCopyMeta.chapterNumber === chapterNumber
}

function matchesLegacyChapterAnnotationCopy(tab: EditorTab, chapterNumber: number): boolean {
  return !tab.unsavedCopyMeta && isChapterAnnotationCopyName(tab.name, chapterNumber)
}

function matchesChapterAnnotationCopy(tab: EditorTab, chapterNumber: number): boolean {
  return matchesChapterAnnotationCopyMeta(tab, chapterNumber) || matchesLegacyChapterAnnotationCopy(tab, chapterNumber)
}

export function findStaleAnnotationCopyTab(
  tabs: readonly EditorTab[],
  projectKey: string | undefined,
  chapterNumber: number | undefined,
): EditorTab | undefined {
  if (!projectKey || chapterNumber === undefined) return undefined
  for (let index = tabs.length - 1; index >= 0; index -= 1) {
    const tab = tabs[index]!
    if (isProjectAnnotationCopy(tab, projectKey) && matchesChapterAnnotationCopyMeta(tab, chapterNumber)) {
      return tab
    }
  }
  for (let index = tabs.length - 1; index >= 0; index -= 1) {
    const tab = tabs[index]!
    if (isProjectAnnotationCopy(tab, projectKey) && matchesLegacyChapterAnnotationCopy(tab, chapterNumber)) {
      return tab
    }
  }
  return undefined
}

export function openStaleAnnotationCopyTab(
  copyTabId: string,
  projectKey: string,
  chapterNumber: number,
  onOpened?: () => void,
): boolean {
  const target = useEditorStore.getState().tabs.find(tab => (
    tab.id === copyTabId
    && isProjectAnnotationCopy(tab, projectKey)
    && matchesChapterAnnotationCopy(tab, chapterNumber)
  ))
  if (!target) return false
  onOpened?.()
  useEditorStore.getState().setActiveTab(target.id)
  return true
}

export function staleAnnotationCopyText(count: number, uiText: LocalizedText): { title: string; detail: string } {
  return {
    title: uiText(
      `有 ${count} 条批注因正文改动已失效`,
      `${count} ${pluralEn(count, 'annotation')} became stale after edits`,
      `本文変更により${count}件の注釈が失効しました`,
    ),
    detail: uiText(
      '已放进「失效批注（只读）」标签页供查阅。',
      'Saved in the “Stale annotations (read-only)” tab for reference.',
      '参照用に「失効した注釈（読み取り専用）」タブへ退避しました。',
    ),
  }
}

export interface StaleAnnotationToastOptions {
  warning: StaleAnnotationWarning | null
  projectKey?: string
  chapterNumber?: number
  suppressed?: boolean
  onDismiss?: () => void
}

export function useStaleAnnotationToast({
  warning,
  projectKey,
  chapterNumber,
  suppressed = false,
  onDismiss,
}: StaleAnnotationToastOptions): void {
  const uiText = useLocaleStore(s => s.text)
  const locale = useLocaleStore(s => s.interfaceLocale)
  const count = warning?.invalidatedCount ?? 0
  const warningFingerprint = warning && count > 0
    ? `${count}\0${warning.snippets.join('\0')}`
    : ''
  const copyTabId = useEditorStore(state => (
    !suppressed && count > 0 ? (findStaleAnnotationCopyTab(state.tabs, projectKey, chapterNumber)?.id ?? null) : null
  ))
  const onDismissRef = useRef(onDismiss)
  const notifiedFingerprintRef = useRef('')
  const activeToastFingerprintRef = useRef('')

  useEffect(() => {
    onDismissRef.current = onDismiss
  }, [onDismiss])

  useEffect(() => {
    if (count <= 0) {
      notifiedFingerprintRef.current = ''
      activeToastFingerprintRef.current = ''
      return
    }
    if (suppressed) {
      activeToastFingerprintRef.current = ''
      return
    }
    if (
      notifiedFingerprintRef.current === warningFingerprint
      && activeToastFingerprintRef.current !== warningFingerprint
    ) {
      return
    }
    notifiedFingerprintRef.current = warningFingerprint
    activeToastFingerprintRef.current = warningFingerprint
    let cleanupDismissing = false
    let handledDismiss = false
    const notifyDismiss = () => {
      if (handledDismiss) return
      handledDismiss = true
      activeToastFingerprintRef.current = ''
      onDismissRef.current?.()
    }
    const { title, detail } = staleAnnotationCopyText(count, uiText)
    const actions = copyTabId && projectKey && chapterNumber !== undefined
      ? [{
          label: uiText('查看副本', 'View copy', 'コピーを見る'),
          emphasis: 'secondary' as const,
          onClick: () => {
            if (cleanupDismissing) return
            openStaleAnnotationCopyTab(copyTabId, projectKey, chapterNumber, notifyDismiss)
          },
        }]
      : undefined
    const dismiss = pushToast({
      tone: 'warn',
      message: `${title}\n\n${detail}`,
      duration: STALE_ANNOTATION_TOAST_MS,
      actions,
      onDismiss: reason => {
        if (cleanupDismissing) return
        if (reason === 'user') {
          notifyDismiss()
        } else {
          activeToastFingerprintRef.current = ''
        }
      },
    })
    return () => {
      cleanupDismissing = true
      dismiss()
    }
  }, [chapterNumber, copyTabId, count, locale, projectKey, suppressed, uiText, warningFingerprint])
}
