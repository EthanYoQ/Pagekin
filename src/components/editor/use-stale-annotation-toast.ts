import { useEffect, useRef } from 'react'
import { pluralEn } from '../../shared/plural-en'
import { sameProjectPathKey } from '../../shared/project-session-context'
import type { StaleAnnotationWarning } from '../../shared/unsaved-edits'
import { useEditorStore, type EditorTab } from '../../stores/editor-store'
import { useLocaleStore } from '../../stores/locale-store'
import { isChapterAnnotationCopyName } from '../../stores/unsaved-copy-text'
import { pushToast } from '../ui/ToastStack'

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

function findStaleAnnotationCopyTab(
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

export interface StaleAnnotationToastOptions {
  warning: StaleAnnotationWarning | null
  projectKey?: string
  chapterNumber?: number
  onDismiss?: () => void
}

export function useStaleAnnotationToast({
  warning,
  projectKey,
  chapterNumber,
  onDismiss,
}: StaleAnnotationToastOptions): void {
  const uiText = useLocaleStore(s => s.text)
  const locale = useLocaleStore(s => s.interfaceLocale)
  const count = warning?.invalidatedCount ?? 0
  const warningFingerprint = warning && count > 0
    ? `${count}\0${warning.snippets.join('\0')}`
    : ''
  const copyTabId = useEditorStore(state => (
    count > 0 ? (findStaleAnnotationCopyTab(state.tabs, projectKey, chapterNumber)?.id ?? null) : null
  ))
  const onDismissRef = useRef(onDismiss)

  useEffect(() => {
    onDismissRef.current = onDismiss
  }, [onDismiss])

  useEffect(() => {
    if (count <= 0) return
    let cleanupDismissing = false
    let handledDismiss = false
    const notifyDismiss = () => {
      if (handledDismiss) return
      handledDismiss = true
      onDismissRef.current?.()
    }
    const title = uiText(
      `有 ${count} 条批注因正文改动已失效`,
      `${count} ${pluralEn(count, 'annotation')} became stale after edits`,
      `本文変更により${count}件の注釈が失効しました`,
    )
    const detail = uiText(
      '已另存为只读「未保存副本」标签页供查阅。',
      'Saved in a read-only “Unsaved copy” tab for reference.',
      '参照用に読み取り専用の「未保存のコピー」タブへ退避しました。',
    )
    const actions = copyTabId && projectKey && chapterNumber !== undefined
      ? [{
          label: uiText('查看副本', 'View copy', 'コピーを見る'),
          emphasis: 'secondary' as const,
          onClick: () => {
            if (cleanupDismissing) return
            const target = useEditorStore.getState().tabs.find(tab => (
              tab.id === copyTabId
              && isProjectAnnotationCopy(tab, projectKey)
              && matchesChapterAnnotationCopy(tab, chapterNumber)
            ))
            if (!target) return
            notifyDismiss()
            useEditorStore.getState().setActiveTab(target.id)
          },
        }]
      : undefined
    const dismiss = pushToast({
      tone: 'warn',
      message: `${title}\n\n${detail}`,
      duration: 0,
      actions,
      onDismiss: () => {
        if (!cleanupDismissing) notifyDismiss()
      },
    })
    return () => {
      cleanupDismissing = true
      dismiss()
    }
  }, [chapterNumber, copyTabId, count, locale, projectKey, uiText, warningFingerprint])
}
