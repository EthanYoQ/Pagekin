import { useEffect, useRef } from 'react'
import type { LocalizedText } from '../../i18n/core'
import { chapterLabel } from '../../shared/chapter-label'
import { pluralEn } from '../../shared/plural-en'
import { sameProjectPathKey } from '../../shared/project-session-context'
import type { StaleAnnotationWarning } from '../../shared/unsaved-edits'
import { useEditorStore, type EditorTab } from '../../stores/editor-store'
import { useLocaleStore } from '../../stores/locale-store'
import { chapterAnnotationCopyName } from '../../stores/unsaved-copy-text'
import { pushToast } from '../ui/ToastStack'

const COPY_MARKERS = ['批注', 'Annotations', '注釈'] as const

function matchesChapterAnnotationCopy(tab: EditorTab, chapterNumber: number, uiText: LocalizedText): boolean {
  if (tab.chapterNumber === chapterNumber) return true
  const expected = chapterAnnotationCopyName(chapterNumber, uiText)
  if (tab.name.startsWith(expected)) return true
  return tab.name.startsWith(`第 ${chapterNumber} 章 · 批注`)
    || tab.name.startsWith(`Chapter ${chapterNumber} · Annotations`)
    || tab.name.startsWith(`第${chapterNumber}章・注釈`)
}

function findStaleAnnotationCopyTab(
  tabs: readonly EditorTab[],
  projectKey: string | undefined,
  chapterNumber: number | undefined,
  uiText: LocalizedText,
): EditorTab | undefined {
  const candidates = tabs.filter(tab => (
    tab.unsavedCopy === true
    && (projectKey === undefined || Boolean(tab.projectKey && sameProjectPathKey(tab.projectKey, projectKey)))
  ))
  if (candidates.length === 0) return undefined
  if (chapterNumber !== undefined) {
    const exact = candidates.find(tab => matchesChapterAnnotationCopy(tab, chapterNumber, uiText))
    if (exact) return exact
    const label = chapterLabel(chapterNumber, uiText)
    return candidates.find(tab => tab.name.startsWith(label))
  }
  return candidates.find(tab => COPY_MARKERS.some(marker => tab.name.includes(marker))) ?? candidates[0]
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
  const copyTabId = useEditorStore(state => (
    count > 0 ? (findStaleAnnotationCopyTab(state.tabs, projectKey, chapterNumber, uiText)?.id ?? null) : null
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
    const dismiss = pushToast({
      tone: 'warn',
      message: `${title}\n\n${detail}`,
      duration: 0,
      actions: copyTabId
        ? [{
            label: uiText('查看副本', 'View copy', 'コピーを見る'),
            emphasis: 'secondary',
            onClick: () => {
              notifyDismiss()
              useEditorStore.getState().setActiveTab(copyTabId)
            },
          }]
        : undefined,
      onDismiss: () => {
        if (!cleanupDismissing) notifyDismiss()
      },
    })
    return () => {
      cleanupDismissing = true
      dismiss()
    }
  }, [count, copyTabId, locale, uiText])
}
