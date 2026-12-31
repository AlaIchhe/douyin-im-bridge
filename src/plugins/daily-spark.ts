import { randomInt } from 'node:crypto'
import type { DailySparkPluginConfig } from '../config.js'
import type { BridgeStore } from '../core/store.js'
import type { SparkFriendConfig, SparkScheduleRow } from '../types.js'
import { BasePlugin, type BasePluginOptions } from './base.js'

function parseHHMM(str: string): number {
  const [h = 0, m = 0] = str.split(':').map(Number)
  return (h * 60 + m) * 60 * 1000
}

export function normalizeEpochMs(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n <= 0) return null
  return n < 1e11 ? n * 1000 : n
}

export function formatLocalDay(ms: number, tzOffsetHours = 8): string {
  const n = Number(ms)
  return new Date(n + tzOffsetHours * 3600 * 1000).toISOString().slice(0, 10)
}

export function formatLocalDateTime(ms: number, tzOffsetHours = 8): string {
  const n = Number(ms)
  const sign = tzOffsetHours >= 0 ? '+' : '-'
  const abs = Math.abs(tzOffsetHours)
  const hh = String(Math.floor(abs)).padStart(2, '0')
  const mm = String(Math.round((abs % 1) * 60)).padStart(2, '0')
  return `${new Date(n + tzOffsetHours * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19)} ${sign}${hh}:${mm}`
}

export function dayStartEpochMs(dayStr: string, tzOffsetHours = 8): number {
  return Date.parse(`${dayStr}T00:00:00.000Z`) - tzOffsetHours * 3600 * 1000
}

export function pickRandomRunAt(
  dayStr: string,
  {
    windowStart = '00:05',
    windowEnd = '23:45',
    tzOffsetHours = 8,
    minMs = 0,
  }: { windowStart?: string; windowEnd?: string; tzOffsetHours?: number; minMs?: number } = {},
): number {
  const base = dayStartEpochMs(dayStr, tzOffsetHours)
  const startMs = Math.max(base + parseHHMM(windowStart), minMs)
  const endMs = base + parseHHMM(windowEnd)
  if (startMs >= endMs) return endMs
  return randomInt(startMs, endMs + 1)
}

export function getSparkRuntimeState(
  store: BridgeStore,
  config: Partial<DailySparkPluginConfig> = {},
): { enabled: boolean; friends: SparkFriendConfig[] } {
  const enabledOverride = store.getKv('spark:enabled')
  const enabled = enabledOverride != null ? enabledOverride === 'true' : Boolean(config.enabled)

  const friendsRaw = store.getKv('spark:friends')
  let friends: SparkFriendConfig[] = Array.isArray(config.friends)
    ? config.friends.map((f) => ({ uid: String(f.uid), message: f.message || config.defaultMessage || '🔥' }))
    : []
  if (friendsRaw) {
    try {
      const parsed = JSON.parse(friendsRaw) as unknown
      if (Array.isArray(parsed)) friends = parsed as SparkFriendConfig[]
    } catch {}
  }
  return { enabled, friends }
}

export function setSparkEnabled(store: BridgeStore, enabled: boolean): void {
  store.setKv('spark:enabled', enabled ? 'true' : 'false')
}

export function saveSparkFriends(store: BridgeStore, friends: SparkFriendConfig[]): void {
  store.setKv('spark:friends', JSON.stringify(friends))
}

export interface SparkTickResult {
  ran: boolean
  reason?: string
  sentCount?: number
  results?: Array<{ uid: string; status: string; reason?: string; serverMessageId?: string | null; error?: string }>
  schedule?: SparkScheduleRow
}

/**
 * Daily Random-Time Spark Plugin.
 */
export class DailySparkPlugin extends BasePlugin<Partial<DailySparkPluginConfig>> {
  private timer: NodeJS.Timeout | null = null
  private running = false
  private readonly sleep: (ms: number) => Promise<void>
  private readonly jitterFn: () => number

  constructor(
    opts: Omit<BasePluginOptions<Partial<DailySparkPluginConfig>>, 'name'> & {
      sleep?: (ms: number) => Promise<void>
      jitterFn?: () => number
    },
  ) {
    super({ ...opts, name: 'dailySpark' })
    this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.jitterFn =
      opts.jitterFn ||
      (() => {
        const min = Math.max(0, Number(this.config.minJitterMs ?? 5000))
        const max = Math.max(min + 1, Number(this.config.maxJitterMs ?? 20000))
        return randomInt(min, max)
      })
  }

  get tzOffsetHours(): number {
    return Number(this.rootConfig.timezoneOffsetHours ?? 8)
  }

  getRuntimeState(): { enabled: boolean; friends: SparkFriendConfig[] } {
    return getSparkRuntimeState(this.store, this.config)
  }

  ensureTodaySchedule(now = Date.now()): SparkScheduleRow {
    const dayStr = formatLocalDay(now, this.tzOffsetHours)
    let sched = this.store.getSparkSchedule(dayStr)
    if (!sched) {
      const runAt = pickRandomRunAt(dayStr, {
        windowStart: this.config.windowStart || '00:05',
        windowEnd: this.config.windowEnd || '23:45',
        tzOffsetHours: this.tzOffsetHours,
        minMs: now,
      })
      sched = this.store.saveSparkSchedule(dayStr, runAt)
      this.log(`[plugin:dailySpark] scheduled ${dayStr} at ${formatLocalDateTime(sched.runAt, this.tzOffsetHours)}`)
    }
    return sched
  }

  rerollToday(now = Date.now()): SparkScheduleRow {
    const dayStr = formatLocalDay(now, this.tzOffsetHours)
    const runAt = pickRandomRunAt(dayStr, {
      windowStart: this.config.windowStart || '00:05',
      windowEnd: this.config.windowEnd || '23:45',
      tzOffsetHours: this.tzOffsetHours,
      minMs: now + 60000,
    })
    return this.store.updateSparkScheduleRunAt(dayStr, runAt)
  }

  async tick(now = Date.now()): Promise<SparkTickResult> {
    if (this.running) return { ran: false, reason: 'busy' }
    const { enabled, friends } = this.getRuntimeState()
    if (!enabled) return { ran: false, reason: 'disabled' }
    if (!friends.length) return { ran: false, reason: 'no_friends' }

    const sched = this.ensureTodaySchedule(now)
    if (sched.done) return { ran: false, reason: 'already_done', schedule: sched }
    if (now < sched.runAt) return { ran: false, reason: 'waiting', schedule: sched }

    this.running = true
    const results: NonNullable<SparkTickResult['results']> = []
    let sentCount = 0
    try {
      const ownerUid = this.gateway.ownerUid
      for (const item of friends) {
        const uid = String(item.uid || '').trim()
        const message = String(item.message || this.config.defaultMessage || '🔥')
        if (!uid) continue

        const dedupKey = `spark:${sched.day}:${ownerUid}:${uid}`
        if (this.store.isSeen(dedupKey)) {
          results.push({ uid, status: 'skipped', reason: 'dedup' })
          continue
        }

        try {
          const history = await this.gateway.getChatHistory({ uid }, 50)
          const todayMsgs = (history || []).filter((m) => {
            const ts = normalizeEpochMs(m.createTime)
            return ts !== null && formatLocalDay(ts, this.tzOffsetHours) === sched.day
          })
          if (todayMsgs.length >= 50) {
            results.push({ uid, status: 'skipped', reason: 'history_overflow' })
            continue
          }
          if (todayMsgs.some((m) => String(m.senderUid) === String(ownerUid))) {
            this.store.markSeen(dedupKey, 'spark', null, now)
            results.push({ uid, status: 'skipped', reason: 'already_sent_today' })
            continue
          }

          if (!this.store.markSeen(dedupKey, 'spark', null, now)) {
            results.push({ uid, status: 'skipped', reason: 'dedup_race' })
            continue
          }

          if (sentCount > 0) {
            await this.sleep(this.jitterFn())
          }
          const res = await this.bus.enqueueOutbound({ uid, text: message, source: 'plugin:dailySpark' })
          sentCount++
          results.push({ uid, status: 'ok', serverMessageId: res.serverMessageId })
        } catch (err) {
          results.push({ uid, status: 'error', error: String(err instanceof Error ? err.message : err).slice(0, 140) })
        }
      }

      this.store.completeSparkSchedule(sched.day, results)
      this.log(`[plugin:dailySpark] completed ${sched.day} sent=${sentCount} results=${JSON.stringify(results)}`)
      return { ran: true, sentCount, results, schedule: { ...sched, done: 1 } }
    } finally {
      this.running = false
    }
  }

  override async start(): Promise<void> {
    if (this.getRuntimeState().enabled) {
      this.ensureTodaySchedule(Date.now())
    }
    this.timer = setInterval(() => {
      this.tick(Date.now()).catch((err: unknown) => {
        this.log(`[plugin:dailySpark] tick error: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, 60000)
  }

  override async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
