import { useState } from 'react'
import { ipc } from '../../services/ipc-client'

export function useOpenLink(channel: 'official-homepage:open' | 'user-survey:open', onOpened: () => void) {
  const [failed, setFailed] = useState(false)
  const open = async () => {
    setFailed(false)
    const opened = await ipc.invoke(channel).then(result => result.success, () => false)
    if (opened) onOpened()
    else setFailed(true)
  }
  return { failed, open: () => void open() }
}
