import { EditorView } from '@uiw/react-codemirror'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { languages } from '@codemirror/language-data'
import { EditorState, type Extension } from '@codemirror/state'
import { search } from '@codemirror/search'
import { paragraphIndent } from './paragraph-indent'
import { proseTab } from './prose-tab'
import { livePreview, paperHeadFacet, type PaperHead } from './live-preview'
import { annotationDecorationField } from './use-editor-annotations'
import { FindPanelHandle } from './find-panel'

const NO_PHRASES: Record<string, string> = {}
const FIND_PHRASES: Partial<Record<string, Record<string, string>>> = {
  'zh-CN': {
    'current match': '当前匹配',
    'on line': '所在行',
    'replaced match on line $': '已替换，所在行 $',
    'replaced $ matches': '已替换 $ 处',
  },
  'ja-JP': {
    'current match': '現在の一致',
    'on line': '行',
    'replaced match on line $': '置換しました。行 $',
    'replaced $ matches': '$件を置換しました',
  },
}

export function createEditorTheme(mode: 'document' | 'prose'): Extension {
  const fontFamily = mode === 'prose' || mode === 'document' ? 'var(--font-writing)' : 'inherit'
  return EditorView.theme({
    '&': {
      height: '100%',
      fontSize: mode === 'prose' ? '16px' : '14px',
      backgroundColor: 'transparent',
      fontFamily,
    },
    '.cm-scroller': {
      overflow: 'auto',
      paddingBottom: '100px',
      cursor: 'text',
      fontFamily,
    },
    '.cm-content': {
      width: '100%',
      maxWidth: '800px',
      margin: '0 auto',
      padding: '40px',
      lineHeight: '1.8',
      color: 'var(--ink)',
      cursor: 'text',
    },
    '&.cm-focused': { outline: 'none' },
    '.cm-cursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
    '.cm-activeLine': { backgroundColor: 'transparent' },
    '.cm-selectionBackground': { backgroundColor: 'var(--accent-soft) !important' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
      backgroundColor: 'var(--accent-track) !important',
    },
    '::selection': { backgroundColor: 'var(--accent-track)' },
    '.cm-editor-annotation': {
      backgroundColor: 'var(--sunken)',
      borderBottom: '2px solid var(--accent)',
    },
    '.cm-line': { padding: '0' },
    '.cm-placeholder': { color: 'var(--ink-3)' },
    '.cm-lp-paperhead': {
      padding: '8px 0 28px',
      textAlign: 'center',
      color: 'var(--ink)',
      fontFamily: 'var(--font-writing)',
    },
    '.cm-lp-paperhead h2': { margin: '0', fontSize: '1.65em', fontWeight: '600' },
    '.cm-lp-paperhead-sub': { marginTop: '6px', fontSize: '0.8em', color: 'var(--ink-3)' },
    '.cm-lp-h': { fontWeight: '600', lineHeight: '1.5' },
    '.cm-lp-h1': { fontSize: '1.5em' },
    '.cm-lp-h2': { fontSize: '1.3em' },
    '.cm-lp-h3': { fontSize: '1.15em' },
    '.cm-lp-strong': { fontWeight: '700' },
    '.cm-lp-em': { fontStyle: 'italic' },
    '.cm-lp-dropcap-char': {
      color: 'var(--accent)',
      fontSize: '2.4em',
      fontWeight: '600',
      lineHeight: '0.8',
    },
  })
}

export interface CreateEditorExtensionsOptions {
  mode: 'document' | 'prose'
  stablePaperHead: PaperHead | null
  findLocale: string
  indentParagraphs: boolean
  stickyTopInset?: (editor: HTMLElement) => number
  onFindPanelOpen: (panel: FindPanelHandle) => void
  onFindPanelClose: (panel: FindPanelHandle) => void
}

export function createEditorExtensions({
  mode,
  stablePaperHead,
  findLocale,
  indentParagraphs,
  stickyTopInset,
  onFindPanelOpen,
  onFindPanelClose,
}: CreateEditorExtensionsOptions): Extension[] {
  const exts: Extension[] = [
    search({
      top: true,
      createPanel: view => {
        const panel = new FindPanelHandle(view, onFindPanelClose)
        onFindPanelOpen(panel)
        return panel
      },
    }),
    EditorView.lineWrapping,
    ...(mode === 'prose' ? [proseTab] : []),
    EditorState.phrases.of(FIND_PHRASES[findLocale] ?? NO_PHRASES),
  ]

  if (mode === 'document' || mode === 'prose') {
    exts.push(markdown({
      base: markdownLanguage,
      codeLanguages: languages,
      extensions: mode === 'prose' ? {
        parseInline: [{
          name: 'HanRun',
          before: 'Escape',
          parse(cx, next, pos) {
            if (next < 0x4e00 || next > 0x9fff) return -1
            do { pos += 1 } while (pos < cx.end && cx.char(pos) >= 0x4e00 && cx.char(pos) <= 0x9fff)
            return pos
          },
        }],
      } : undefined,
    }))
  }

  if (mode === 'prose') exts.push(...livePreview())
  if (indentParagraphs) exts.push(paragraphIndent)
  exts.push(annotationDecorationField)
  if (stickyTopInset) {
    exts.push(EditorView.scrollMargins.of(view => ({ top: stickyTopInset(view.dom) })))
  }
  exts.push(paperHeadFacet.of(stablePaperHead))
  return exts
}

export function createEditorBasicSetup(mode: 'document' | 'prose') {
  return {
    lineNumbers: false,
    foldGutter: false,
    dropCursor: false,
    allowMultipleSelections: false,
    indentOnInput: false,
    highlightActiveLine: false,
    highlightActiveLineGutter: false,
    searchKeymap: true,
    autocompletion: mode !== 'prose',
    completionKeymap: mode !== 'prose',
  }
}
