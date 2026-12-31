import { describe, expect, it } from 'vitest'
import { MessageBus } from '../src/core/bus.js'
import { BridgeStore } from '../src/core/store.js'
import { AuthAlertPlugin } from '../src/plugins/auth-alert.js'
import { DailySparkPlugin, dayStartEpochMs, normalizeEpochMs } from '../src/plugins/daily-spark.js'
import type { GatewayLike, HistoryMessage, OutboundRequest, SystemAlert } from '../src/types.js'

describe('Plugins', () => {
  it('DailySparkPlugin persists daily random time, respects window, skips already-sent-today, and never duplicates', async () => {
    const store = new BridgeStore(':memory:')
    const bus = new MessageBus({ store, sendMinIntervalMs: 0, sleep: async () => {} })
    const sent: OutboundRequest[] = []
    bus.setOutboundHandler(async (req) => {
      sent.push(req)
      return {
        ok: true,
        uid: req.uid || '201',
        nickname: req.uid || '201',
        conversationId: '0:1:100:201',
        serverMessageId: `m-${sent.length}`,
      }
    })

    const dayStr = '2026-12-30'
    const baseMs = dayStartEpochMs(dayStr, 8)
    const historyByUid: Record<string, HistoryMessage[]> = {
      '201': [],
      '202': [{ senderUid: '100', createTime: baseMs + 3600 * 1000 }],
    }

    const gateway: GatewayLike = {
      ownerUid: '100',
      listFriends: () => [],
      getHealth: async () => ({
        ownerUid: '100',
        sdkConnected: true,
        friendsCount: 2,
        queueDepth: 0,
        cdp: { reachable: true, loggedIn: true },
      }),
      getChatHistory: async (target) => {
        const uid = typeof target === 'string' ? target : target.uid || ''
        return historyByUid[uid] || []
      },
    }

    const plugin = new DailySparkPlugin({
      config: {
        enabled: true,
        windowStart: '00:05',
        windowEnd: '23:45',
        friends: [
          { uid: '201', message: '🔥' },
          { uid: '202', message: '🔥' },
        ],
      },
      rootConfig: { timezoneOffsetHours: 8 },
      bus,
      store,
      gateway,
      sleep: async () => {},
      jitterFn: () => 0,
      log: () => {},
    })

    const s1 = plugin.ensureTodaySchedule(baseMs + 60 * 1000)
    const s2 = plugin.ensureTodaySchedule(baseMs + 120 * 1000)
    expect(s1.runAt).toBe(s2.runAt)
    expect(s1.runAt).toBeGreaterThanOrEqual(baseMs + 5 * 60 * 1000)
    expect(s1.runAt).toBeLessThanOrEqual(baseMs + (23 * 60 + 45) * 60 * 1000)

    const early = await plugin.tick(s1.runAt - 1)
    expect(early.ran).toBe(false)
    expect(sent).toHaveLength(0)

    const due = await plugin.tick(s1.runAt)
    expect(due.ran).toBe(true)
    expect(due.sentCount).toBe(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.uid).toBe('201')
    expect(sent[0]?.text).toBe('🔥')

    const again = await plugin.tick(s1.runAt + 60000)
    expect(again.ran).toBe(false)
    expect(sent).toHaveLength(1)

    store.close()
  })

  it('DailySparkPlugin handles string and malformed createTime values from SDK history without Invalid time value', async () => {
    expect(normalizeEpochMs('1768970039191')).toBe(1768970039191)
    expect(normalizeEpochMs('1768970039')).toBe(1768970039000)
    expect(normalizeEpochMs('bad')).toBeNull()
    expect(normalizeEpochMs(undefined)).toBeNull()

    const store = new BridgeStore(':memory:')
    const bus = new MessageBus({ store, sendMinIntervalMs: 0, sleep: async () => {} })
    const sent: OutboundRequest[] = []
    bus.setOutboundHandler(async (req) => {
      sent.push(req)
      return {
        ok: true,
        uid: req.uid || '201',
        nickname: req.uid || '201',
        conversationId: '0:1:100:201',
        serverMessageId: `m-${sent.length}`,
      }
    })

    const dayStr = '2026-12-30'
    const baseMs = dayStartEpochMs(dayStr, 8)
    const historyByUid: Record<string, HistoryMessage[]> = {
      '201': [
        { senderUid: '201', createTime: String(baseMs - 86400 * 1000) as unknown as number },
        { senderUid: '201', createTime: 'not-a-timestamp' as unknown as number },
      ],
      '202': [{ senderUid: '100', createTime: String(baseMs + 3600 * 1000) as unknown as number }],
    }

    const gateway: GatewayLike = {
      ownerUid: '100',
      listFriends: () => [],
      getHealth: async () => ({
        ownerUid: '100',
        sdkConnected: true,
        friendsCount: 2,
        queueDepth: 0,
        cdp: { reachable: true, loggedIn: true },
      }),
      getChatHistory: async (target) => {
        const uid = typeof target === 'string' ? target : target.uid || ''
        return historyByUid[uid] || []
      },
    }

    const plugin = new DailySparkPlugin({
      config: {
        enabled: true,
        windowStart: '00:05',
        windowEnd: '23:45',
        friends: [
          { uid: '201', message: '🔥' },
          { uid: '202', message: '🔥' },
        ],
      },
      rootConfig: { timezoneOffsetHours: 8 },
      bus,
      store,
      gateway,
      sleep: async () => {},
      jitterFn: () => 0,
      log: () => {},
    })

    const sched = plugin.ensureTodaySchedule(baseMs + 60 * 1000)
    const res = await plugin.tick(sched.runAt)
    expect(res.ran).toBe(true)
    expect(res.sentCount).toBe(1)
    expect(res.results).toEqual([
      { uid: '201', status: 'ok', serverMessageId: 'm-1' },
      { uid: '202', status: 'skipped', reason: 'already_sent_today' },
    ])
    expect(sent).toHaveLength(1)
    expect(sent[0]?.uid).toBe('201')

    store.close()
  })

  it('AuthAlertPlugin emits alert with cooldown when CDP login expires', async () => {
    const store = new BridgeStore(':memory:')
    const bus = new MessageBus({ store })
    const alerts: SystemAlert[] = []
    bus.on('alert', (a: SystemAlert) => alerts.push(a))

    const gateway: GatewayLike = {
      ownerUid: '100',
      listFriends: () => [],
      getChatHistory: async () => [],
      getHealth: async () => ({
        ownerUid: '100',
        sdkConnected: true,
        friendsCount: 0,
        queueDepth: 0,
        cdp: { reachable: true, loggedIn: false },
      }),
    }

    const plugin = new AuthAlertPlugin({
      config: { enabled: true, cooldownMs: 60000 },
      bus,
      store,
      gateway,
      log: () => {},
    })

    const r1 = await plugin.checkOnce(100000)
    const r2 = await plugin.checkOnce(110000)
    const r3 = await plugin.checkOnce(170000)

    expect(r1.alerted).toBe(true)
    expect(r2.alerted).toBe(false)
    expect(r3.alerted).toBe(true)
    expect(alerts).toHaveLength(2)
    store.close()
  })
})
