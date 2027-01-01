import { AuthorError, type AuthorNote } from '../../shared/failure'

export interface ConfirmationPauseDetail {
  readonly kind: 'short_draft'
  readonly chapterNumber: number
  readonly batchId?: string
  readonly draftId?: number
  readonly notice: AuthorNote
}

export class WorkflowConfirmationPauseError extends AuthorError {
  constructor(message: string, readonly detail: ConfirmationPauseDetail) {
    super({ note: detail.notice }, message)
  }
}

export function isWorkflowConfirmationPause(error: unknown): error is WorkflowConfirmationPauseError {
  return error instanceof WorkflowConfirmationPauseError
}
