export type AuthorManuscriptPreviewClassification = 'ready' | 'exact-duplicate' | 'conflict'

export interface AuthorManuscriptPreviewChapter {
  number: number
  title: string
  wordCount: number
  disposition: 'new' | 'duplicate' | 'conflict'
}

export type AuthorImportAction = 'append' | 'material' | 'skip' | 'keep' | 'split' | 'start' | 'order'

export interface AuthorImportChoice {
  id: number
  sourceIndex: number
  page?: number
  line: number
  endLine: number
  excerpt: string
  kind: 'front' | 'zero' | 'separator' | 'start' | 'heading' | 'order'
  attachTo?: 'previous' | 'next'
  actions: AuthorImportAction[]
  selected?: AuthorImportAction
  number?: number
  problem?: 'duplicate' | 'empty' | 'invalid' | 'limit'
  savedName?: string
  requiresDecision?: boolean
}

export interface AuthorImportDecision {
  id: number
  action: AuthorImportAction
}

export interface AuthorManuscriptImportPreview {
  choices?: AuthorImportChoice[]
  requiresDecision?: boolean
  selectionToken?: string
  classification: AuthorManuscriptPreviewClassification
  authorityFingerprint: string
  manifestFingerprint: string
  chapterCount: number
  targetStatus: 'finalized'
  nextChapterNumber?: number
  chapters: AuthorManuscriptPreviewChapter[]
  newChapterNumbers: number[]
  duplicateChapterNumbers: number[]
  conflictChapterNumbers: number[]
  firstGapChapterNumber?: number
  authorityInvalid: boolean
}
