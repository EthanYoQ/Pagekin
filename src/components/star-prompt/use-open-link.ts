import { useState } from 'react'
import { ipc } from '../../services/ipc-client'

type OpenLinkChannel = 'official-homepage:open' | 'user-survey:open'

const opening = new Set<OpenLinkChannel>()

export function useOpenLink(channel: OpenLinkChannel, onOpened: () => void) {
  const [failed, setFailed] = useState(false)
  const open = async () => {
    if (opening.has(channel)) return
    opening.add(channel)
    setFailed(false)
    const opened = await ipc.invoke(channel).then(result => result.success, () => false)
    opening.delete(channel)
    if (opened) onOpened()
    else setFailed(true)
  }
  return { failed, open: () => void open() }
}
