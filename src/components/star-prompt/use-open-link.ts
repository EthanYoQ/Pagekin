import { useRef, useState } from 'react'
import { ipc } from '../../services/ipc-client'

export function useOpenLink(channel: 'official-homepage:open' | 'user-survey:open', onOpened: () => void) {
  const [failed, setFailed] = useState(false)
  const opening = useRef(false)
  const open = async () => {
    if (opening.current) return
    opening.current = true
    setFailed(false)
    const opened = await ipc.invoke(channel).then(result => result.success, () => false)
    opening.current = false
    if (opened) onOpened()
    else setFailed(true)
  }
  return { failed, open: () => void open() }
}
