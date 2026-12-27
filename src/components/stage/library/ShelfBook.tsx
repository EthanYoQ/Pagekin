import { MoreHorizontal } from 'lucide-react'
import { useLocaleStore } from '../../../stores/locale-store'
import type { BookCoverView } from '../../../shared/book-cover'
import { Menu, type MenuGroupSpec } from '../../ui/Menu'
import BookCoverArt from './BookCoverArt'
import { resolveBookCoverClassName, resolveBookCoverTone } from './shelf-format'
import type { ShelfBook as Book } from './use-shelf-overview'

interface ShelfBookProps {
  book: Book
  cover?: BookCoverView | null
  selected: boolean
  kicker?: string
  figure?: string
  caption: string
  menu: readonly MenuGroupSpec[]
  onSelect: () => void
  onOpen: () => void
}

export default function ShelfBook({ book, cover, selected, kicker, figure, caption, menu, onSelect, onOpen }: ShelfBookProps) {
  const text = useLocaleStore(s => s.text)
  return (
    <li className="stage-book" data-tone={resolveBookCoverTone(book.name, cover)} data-selected={selected || undefined}>
      <button
        type="button"
        className={resolveBookCoverClassName(cover)}
        aria-label={text(`预览《${book.name}》`, `Preview “${book.name}”`, `『${book.name}』をプレビュー`)}
        aria-pressed={selected}
        onClick={onSelect}
        onDoubleClick={onOpen}
      >
        <BookCoverArt
          title={book.name}
          cover={cover}
          kicker={kicker}
          figure={figure}
        />
      </button>
      <div className="stage-book-foot">
        <div className="stage-book-caption">
          <span className="stage-book-name">{book.name}</span>
          <span className="stage-book-meta">{caption}</span>
        </div>
        <Menu
          label={text(`《${book.name}》更多操作`, `More for “${book.name}”`, `『${book.name}』のその他の操作`)}
          icon={<MoreHorizontal size={16} aria-hidden="true" />}
          align="end"
          groups={menu}
        />
      </div>
    </li>
  )
}
