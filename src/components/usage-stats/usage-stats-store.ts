import { create } from 'zustand'
import { authorErrorOr, catalogNote, resultFailure } from '../../i18n/app-errors'
import { ipc } from '../../services/ipc-client'
import { ignoreFailure } from '../../shared/ignore-failure'
import type { ScreenMarkedFeature, UsageStatsView } from '../../shared/usage-stats'
import { currentInterfaceLocale } from '../../stores/locale-store'

interface UsageStatsStore {
  view: UsageStatsView
  asking: boolean | null
  load: () => Promise<void>
  ask: () => Promise<void>
  answerLater: () => void
  choose: (enabled: boolean) => Promise<void>
}

export const useUsageStats = create<UsageStatsStore>()((set, get) => ({
  view: { state: 'unavailable' },
  asking: null,
  async load() {
    const view = ipc.isElectron
      ? await ignoreFailure('使用统计状态读不出', () => ipc.invoke('usage-stats:read')) : undefined
    set({ view: view?.state ? view : { state: 'unavailable' } })
  },
  async ask() {
    await get().load()
    set({ asking: get().view.state === 'unasked' })
  },
  answerLater: () => set({ asking: false }),
  async choose(enabled) {
    const result = await ipc.invoke('usage-stats:choose', enabled)
    if (!result.success) throw authorErrorOr(currentInterfaceLocale(), resultFailure(result), catalogNote('error.unregisteredCode'))
    set({ asking: false })
    await get().load()
  },
}))

export const usageNoticeComesFirst = ({ asking }: Pick<UsageStatsStore, 'asking'>) => asking ?? ipc.isElectron

export const markUsed = (feature: ScreenMarkedFeature) =>
  void ignoreFailure(`使用统计没有记下 ${feature}`, () => ipc.invoke('usage-stats:mark-used', feature))
