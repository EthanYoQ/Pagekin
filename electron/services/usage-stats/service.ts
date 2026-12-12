import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { ignoreFailure, ignoreFailureSync, parseJsonOrUndefined } from '../../../src/shared/ignore-failure'
import type { UsageReport } from '../../../src/shared/usage-report'
import type { UsageStatsView, UsedFeature } from '../../../src/shared/usage-stats'
import { writeJsonFile } from '../../utils/config-utils'
import { retryWhileWindowsFileBusy } from '../../utils/windows-file-busy-retry'
import {
  answered,
  connectionFailed,
  enabledState,
  openedAt,
  parseUsageState,
  reachedStep,
  sawWork,
  used,
  weeklyReport,
  type ConnectionFailure,
  type NewcomerStep,
  type Possession,
  type UsageProfile,
  type UsageState,
} from './state'

export type UsageStatsChoice = 'on' | 'off' | 'unasked' | 'unavailable'

export interface UsageStatsDependencies {
  readonly statePath: string
  readonly endpoint: string
  readonly startDelayMs: number
  readonly stopsAt: number
  readonly choice: () => UsageStatsChoice
  readonly saveChoice: (choice: 'on' | 'off') => boolean
  readonly profile: () => UsageProfile
  readonly isNewcomer: () => boolean
  readonly now?: () => Date
}

const REQUEST_TIMEOUT_MS = 10_000

export class UsageStatsService {
  private readonly attempted = new Set<string>()
  private sending = new AbortController()
  private readonly now: () => Date

  constructor(private readonly deps: UsageStatsDependencies) {
    this.now = deps.now ?? (() => new Date())
  }

  collecting(): boolean {
    return this.deps.choice() === 'on' && !this.expired()
  }

  start(): void {
    if (this.deps.choice() === 'off') this.forget()
    this.opened()
    setTimeout(() => { void ignoreFailure('使用统计没有发出', () => this.sendPending()) }, this.deps.startDelayMs)
  }

  opened(): void {
    this.update(state => state)
  }

  used(feature: UsedFeature): void {
    this.update(state => used(state, feature))
  }

  sawWork(has: readonly Possession[], finalizedChapters: number): void {
    this.update(state => sawWork(state, has, finalizedChapters))
  }

  reached(step: NewcomerStep): void {
    this.sendNew(this.update(state => reachedStep(state, step, this.deps.profile(), randomUUID)))
  }

  connectionFailed(failure: ConnectionFailure): void {
    this.sendNew(this.update(state => connectionFailed(state, failure, this.deps.profile(), randomUUID)))
  }

  choose(enabled: boolean): boolean {
    const previous = this.deps.choice()
    if (previous === 'unavailable') return false
    if (!enabled) {
      if (!this.deps.saveChoice('off')) return false
      this.sending.abort()
      this.sending = new AbortController()
      ignoreFailureSync('使用统计文件没删掉，下次启动再删', () => this.forget())
      return true
    }
    if (previous === 'on') return true
    const state = this.firstState(previous)
    if (!this.deps.saveChoice('on')) return false
    ignoreFailureSync('使用统计文件没写进去', () => this.save(state))
    this.sendNew(state)
    return true
  }

  view(): UsageStatsView {
    const choice = this.deps.choice()
    if (choice === 'unavailable') return { state: 'unavailable' }
    const state = choice === 'on' ? this.current() : this.firstState(choice)
    const stopped = state.stopped || this.expired()
    return {
      state: choice === 'on' && stopped ? 'stopped' : choice,
      upcoming: stopped ? [] : [...state.outbox, weeklyReport(state, this.deps.profile())],
      sentNewcomerReports: state.sentNewcomerReports,
      lastSentAt: state.lastSentAt,
    }
  }

  private firstState(previous: 'unasked' | 'off'): UsageState {
    const newcomer = previous === 'unasked' && this.deps.isNewcomer()
    return reachedStep(enabledState(this.now(), newcomer, randomUUID), 'stats_enabled', this.deps.profile(), randomUUID)
  }

  private expired(): boolean {
    return !(this.now().getTime() < this.deps.stopsAt)
  }

  private load(): UsageState | null {
    let text: string
    try {
      text = fs.readFileSync(this.deps.statePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    return parseUsageState(parseJsonOrUndefined(text, '使用统计文件不是 JSON，从头记'))
  }

  private save(state: UsageState): void {
    writeJsonFile(this.deps.statePath, state)
  }

  private forget(): void {
    retryWhileWindowsFileBusy(() => fs.rmSync(this.deps.statePath, { force: true }))
  }

  private current(): UsageState {
    const state = this.load() ?? enabledState(this.now(), false, randomUUID)
    return state.stopped ? state : openedAt(state, this.now(), this.deps.profile, randomUUID)
  }

  private update(change: (state: UsageState) => UsageState): UsageState | null {
    if (!this.collecting()) return null
    const before = this.load()
    if (before?.stopped) return null
    const after = change(openedAt(before ?? enabledState(this.now(), false, randomUUID), this.now(), this.deps.profile, randomUUID))
    if (JSON.stringify(after) !== JSON.stringify(before)) this.save(after)
    return after
  }

  private sendNew(state: UsageState | null): void {
    for (const report of state?.outbox ?? []) {
      if (report.kind !== 'weekly') void ignoreFailure('使用统计没有发出', () => this.send(report))
    }
  }

  private async sendPending(): Promise<void> {
    for (const report of this.update(state => state)?.outbox ?? []) await this.send(report)
  }

  private async send(report: UsageReport): Promise<void> {
    if (!this.collecting() || this.attempted.has(report.id)) return
    this.attempted.add(report.id)
    let status: number
    try {
      const response = await fetch(this.deps.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Pagekin' },
        body: JSON.stringify(report),
        redirect: 'manual',
        signal: AbortSignal.any([this.sending.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      })
      status = response.status
      await response.body?.cancel()
    } catch {
      return
    }
    if (this.deps.choice() !== 'on') return
    const state = this.load()
    if (state) this.save(answered(state, report, status, this.now()))
  }
}
