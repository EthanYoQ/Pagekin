import { useEffect, useState } from 'react'
import { useProjectStore } from '../../stores/project-store'
import { useWorkflowStore } from '../../stores/workflow-store'
import { saveDirtyEditorChangesForExit, useEditorStore } from '../../stores/editor-store'
import { countUnsavedEditorItems } from '../../stores/editor-unsaved'
import { discardAllEditorChanges } from '../../stores/editor-discard'
import {
  flushUnsavedEdits,
  flushUnsavedEditsForDiscardExit,
  hasPendingChapterAnnotations,
  hasSurvivingCleanChapterAnnotationsOnDiscard,
} from '../../stores/unsaved-edits-mirror'
import { sameProjectPathKey } from '../../shared/project-session-context'
import { ipc } from '../../services/ipc-client'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { displayedErrorMessage, authorError, failureText } from '../../i18n/app-errors'
import { note } from '../../shared/failure'

export interface ExitRequest {
  requestId: string
  workflowBlocked?: boolean
  annotationFlushFailed?: 'save' | 'discard'
}

function annotationFlushFailureNote() {
  return note(
    '未执行批注写入失败，请重试或放弃后退出。',
    'Could not save pending annotations. Retry or exit anyway.',
    '注釈を退避できませんでした。再試行するか破棄して終了してください。',
  )
}

function annotationFlushFailureMessage(): string {
  return failureText(currentInterfaceLocale(), { note: annotationFlushFailureNote() })
}

function annotationFlushFailureError() {
  return authorError(currentInterfaceLocale(), { note: annotationFlushFailureNote() })
}

function expiredExitRequestError() {
  return authorError(currentInterfaceLocale(), {
    note: note(
      '退出请求已失效，请重试',
      'The exit request expired. Try again.',
      '終了の要求が無効になりました。もう一度お試しください。',
    ),
  })
}

export function useWindowCloseGuard() {
  const [exitRequest, setExitRequest] = useState<ExitRequest | null>(null)
  const [exitBusy, setExitBusy] = useState(false)
  const [exitError, setExitError] = useState<string | null>(null)

  const hasDirtyTab = useEditorStore(s => s.tabs.some(tab => tab.dirty))
  const draftLedgers = useEditorStore(s => s.draftLedgers)
  const unsaved = hasDirtyTab || countUnsavedEditorItems([], draftLedgers) > 0
  const unsavedReason = useLocaleStore(s => s.text('有未保存的修改', 'You have unsaved changes', '未保存の変更があります'))
  useEffect(() => {
    if (!unsaved) return
    const hold = (reason: string | null) => void ipc.invoke('window:hold-session-end', reason)
      .catch(error => console.error('[WindowCloseGuard] 登记未保存提醒失败:', error))
    hold(unsavedReason)
    return () => hold(null)
  }, [unsaved, unsavedReason])

  useEffect(() => ipc.on('window:close-requested', ({ requestId }) => {
    const projectPath = useProjectStore.getState().currentProject?.path
    const hasActiveWorkflow = !!projectPath && useWorkflowStore.getState().activeRuns.some(
      run => sameProjectPathKey(run.projectPath, projectPath),
    )
    if (hasActiveWorkflow) {
      setExitError(null)
      setExitRequest({ requestId, workflowBlocked: true })
      return
    }
    const editor = useEditorStore.getState()
    if (countUnsavedEditorItems(editor.tabs, editor.draftLedgers) === 0) {
      void (async () => {
        const flushed = await flushUnsavedEdits()
        if (!flushed && hasPendingChapterAnnotations()) {
          setExitError(annotationFlushFailureMessage())
          setExitRequest({ requestId, annotationFlushFailed: 'save' })
          return
        }
        try {
          const result = await ipc.invoke('window:resolve-close', requestId, 'proceed')
          if (!result.success) console.error('[WindowCloseGuard] 退出请求已失效')
        } catch (error) {
          console.error('[WindowCloseGuard] 退出请求失败:', error)
        }
      })()
      return
    }
    setExitError(null)
    setExitRequest({ requestId })
  }), [])

  const cancelExit = async () => {
    const request = exitRequest
    if (!request || exitBusy) return
    setExitBusy(true)
    try {
      const result = await ipc.invoke('window:resolve-close', request.requestId, 'cancel')
      if (!result.success) throw expiredExitRequestError()
      if (request.annotationFlushFailed) void flushUnsavedEdits()
      setExitRequest(null)
      setExitError(null)
    } catch (error) {
      setExitError(displayedErrorMessage(currentInterfaceLocale(), error))
    } finally {
      setExitBusy(false)
    }
  }

  const proceedAfterDiscardFlush = async (requestId: string) => {
    let preparedDiscardFlush = false
    try {
      const survivingCleanAnnotations = hasSurvivingCleanChapterAnnotationsOnDiscard()
      const flushed = await flushUnsavedEditsForDiscardExit()
      preparedDiscardFlush = flushed
      if (!flushed && survivingCleanAnnotations) {
        setExitRequest({ requestId, annotationFlushFailed: 'discard' })
        setExitError(annotationFlushFailureMessage())
        return
      }
      const result = await ipc.invoke('window:resolve-close', requestId, 'proceed')
      if (!result.success) throw expiredExitRequestError()
      discardAllEditorChanges()
      setExitRequest(null)
    } catch (error) {
      if (preparedDiscardFlush) void flushUnsavedEdits()
      throw error
    }
  }

  const discardAndExit = async () => {
    const request = exitRequest
    if (!request || request.workflowBlocked || exitBusy) return
    setExitBusy(true)
    setExitError(null)
    try {
      if (!request.annotationFlushFailed) {
        await proceedAfterDiscardFlush(request.requestId)
        return
      }
      const result = await ipc.invoke('window:resolve-close', request.requestId, 'proceed')
      if (!result.success) throw expiredExitRequestError()
      if (request.annotationFlushFailed === 'discard') discardAllEditorChanges()
      setExitRequest(null)
    } catch (error) {
      setExitError(displayedErrorMessage(currentInterfaceLocale(), error))
    } finally {
      setExitBusy(false)
    }
  }

  const saveAndExit = async () => {
    const request = exitRequest
    if (!request || request.workflowBlocked || exitBusy) return
    setExitBusy(true)
    setExitError(null)
    try {
      if (request.annotationFlushFailed === 'discard') {
        await proceedAfterDiscardFlush(request.requestId)
        return
      }
      if (!request.annotationFlushFailed) {
        await saveDirtyEditorChangesForExit(useProjectStore.getState().currentProject?.path)
      }
      const flushed = await flushUnsavedEdits()
      if (!flushed && hasPendingChapterAnnotations()) {
        setExitRequest({ requestId: request.requestId, annotationFlushFailed: 'save' })
        throw annotationFlushFailureError()
      }
      const result = await ipc.invoke('window:resolve-close', request.requestId, 'proceed')
      if (!result.success) throw expiredExitRequestError()
    } catch (error) {
      setExitError(displayedErrorMessage(currentInterfaceLocale(), error))
    } finally {
      setExitBusy(false)
    }
  }

  return { exitRequest, exitBusy, exitError, cancelExit, discardAndExit, saveAndExit }
}

export type WindowCloseGuard = ReturnType<typeof useWindowCloseGuard>
