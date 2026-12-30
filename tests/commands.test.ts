import { describe, expect, it } from 'vitest'
import { BaseAdapter } from '../src/adapters/base.js'
import { TelegramAdapter } from '../src/adapters/telegram.js'
import { WebhookAdapter } from '../src/adapters/webhook.js'
import { parseConfig } from '../src/config.js'
import { MessageBus } from '../src/core/bus.js'
import { CommandEngine, parseSlashCommand, SLASH_COMMANDS } from '../src/core/commands.js'
import { BridgeStore } from '../src/core/store.js'
import type { GatewayLike, InboundEvent, OutboundRequest, PeerInfo } from '../src/types.js'

function makeFixture() {
  const store = new BridgeStore(':memory:')
  const bus = new MessageBus({ store, sendMinIntervalMs: 0, sleep: async () => {} })
  const sent: OutboundRequest[] = []
  bus.setOutboundHandler(async (req) => {
    sent.push(req)
    return {
      ok: true,
      uid: req.uid || '200',
      nickname: req.uid === '201' ? 'Bob' : 'Alice',
      conversationId: req.uid === '201' ? '0:1:100:201' : '0:1:100:200',
      serverMessageId: req.dryRun ? null : `srv-${sent.length}`,
      dryRun: Boolean(req.dryRun),
    }
  })

  const peers = new Map<string, PeerInfo>([
    ['200', { uid: '200', nickname: 'Alice', conversationId: '0:1:100:200', conversationShortId: '991' }],
    ['201', { uid: '201', nickname: 'Bob', conversationId: '0:1:100:201', conversationShortId: '992' }],
  ])
  for (const p of peers.values()) store.upsertPeer(p)

  let refreshed = 0
  const gateway: GatewayLike = {
    ownerUid: '100',
    listFriends: () => [...peers.values()],
    refreshFriends: async () => {
      refreshed++
      return [...peers.values()]
    },
    resolveTarget: ({ uid, conversationId, query }) => {
      if (uid && peers.has(String(uid))) return peers.get(String(uid)) ?? null
      if (conversationId) {
        for (const p of peers.values()) if (p.conversationId === conversationId) return p
      }
      if (query) {
        const aliased = store.resolveAlias(query)
        if (aliased && peers.has(aliased)) return peers.get(aliased) ?? null
        if (peers.has(query)) return peers.get(query) ?? null
        return [...peers.values()].find((p) => p.nickname === query) ?? null
      }
      return null
    },
    formatPeerLabel: (uid) => {
      const aliases = store.getAliasesForUid(uid)
      const base = peers.get(String(uid))?.nickname || String(uid)
      return aliases[0] ? `${aliases[0]} (${base})` : base
    },
    getChatHistory: async (target) => {
      const peerUid = typeof target === 'string' ? target : target.uid || '200'
      return [
        {
          senderUid: peerUid,
          content: JSON.stringify({ text: '早安' }),
          createTime: Date.parse('2026-12-29T08:00:00+08:00'),
        },
        {
          senderUid: '100',
          content: JSON.stringify({ text: '🔥' }),
          createTime: Date.parse('2026-12-29T08:05:00+08:00'),
        },
      ]
    },
    getHealth: async () => ({
      ownerUid: '100',
      sdkConnected: true,
      friendsCount: peers.size,
      queueDepth: 0,
      cdp: { reachable: true, loggedIn: true },
    }),
  }

  return { store, bus, gateway, sent, getRefreshed: () => refreshed, baseCfg: parseConfig({}) }
}

describe('Slash Command System', () => {
  it('parses / and ! prefixes, @bot suffix, multiline args, and stays O(n) on adversarial whitespace', () => {
    expect(parseSlashCommand('/help')).toEqual({ name: 'help', rest: '' })
    expect(parseSlashCommand('/friends@my_douyin_bot Alice')).toEqual({ name: 'friends', rest: 'Alice' })
    expect(parseSlashCommand('!to 小明 第一行\n第二行')).toEqual({ name: 'to', rest: '小明 第一行\n第二行' })
    expect(parseSlashCommand('hello world')).toBeNull()
    const start = Date.now()
    expect(parseSlashCommand(`!A ${'  '.repeat(20_000)}!`)).toEqual({ name: 'a', rest: '!' })
    expect(Date.now() - start).toBeLessThan(200)
  })

  it('covers alias, focus/chat, history, refresh, mute, dryrun, whoami, and status', async () => {
    const { store, bus, gateway, sent, getRefreshed, baseCfg } = makeFixture()
    const adapter = new BaseAdapter({
      name: 'test',
      config: {},
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      log: () => {},
    })

    expect(await adapter.handleExternalText({ text: '/help' })).toMatch(/douyin-im-bridge 指令列表/)
    expect(await adapter.handleExternalText({ text: '/whoami' })).toMatch(/100/)
    expect(await adapter.handleExternalText({ text: '/status' })).toMatch(/SDK 接收: ✅ 在线/)
    expect(await adapter.handleExternalText({ text: '/refresh' })).toMatch(/共 2 位好友/)
    expect(getRefreshed()).toBe(1)

    expect(await adapter.handleExternalText({ text: '/alias 200 小明' })).toMatch(/小明 → Alice/)
    expect(await adapter.handleExternalText({ text: '/friends 小明' })).toMatch(/Alice.*\[别名: 小明\]/)
    expect(await adapter.handleExternalText({ text: '/to 小明 你好呀' })).toMatch(/已发送给 小明/)
    expect(sent[0]?.uid).toBe('200')
    expect(sent[0]?.text).toBe('你好呀')
    expect(await adapter.handleExternalText({ text: '/aliases' })).toMatch(/小明 → 200/)

    expect(await adapter.handleExternalText({ text: '/chat 小明', contextId: 'c1' })).toMatch(/已锁定默认聊天对象/)
    const plainSent = await adapter.handleExternalText({ text: '直接发消息', contextId: 'c1' })
    expect(plainSent).toMatchObject({ sent: true, via: 'focus' })
    expect(sent[1]?.uid).toBe('200')
    expect(sent[1]?.text).toBe('直接发消息')

    const histOut = await adapter.handleExternalText({ text: '/history 5', contextId: 'c1' })
    expect(histOut).toMatch(/早安/)
    expect(histOut).toMatch(/🔥/)

    expect(await adapter.handleExternalText({ text: '/unfocus', contextId: 'c1' })).toMatch(/已取消/)
    expect(await adapter.handleExternalText({ text: '不会被转发', contextId: 'c1' })).toBeNull()

    expect(await adapter.handleExternalText({ text: '/dryrun Bob 测试' })).toMatch(/演练校验通过/)
    expect(sent[2]?.dryRun).toBe(true)
    expect(sent[2]?.uid).toBe('201')

    const received: InboundEvent[] = []
    bus.on('inbound', (e: InboundEvent) => received.push(e))
    expect(await adapter.handleExternalText({ text: '/mute Bob' })).toMatch(/已静音/)
    expect(await adapter.handleExternalText({ text: '/muted' })).toMatch(/Bob/)
    expect(
      bus.emitInbound({
        ownerUid: '100',
        senderUid: '201',
        senderName: 'Bob',
        conversationId: '0:1:100:201',
        msgId: 'x1',
        text: 'muted',
      }),
    ).toBe(false)
    expect(received).toHaveLength(0)

    expect(await adapter.handleExternalText({ text: '/unmute Bob' })).toMatch(/已取消静音/)
    expect(
      bus.emitInbound({
        ownerUid: '100',
        senderUid: '201',
        senderName: 'Bob',
        conversationId: '0:1:100:201',
        msgId: 'x2',
        text: 'visible',
      }),
    ).toBe(true)
    expect(received).toHaveLength(1)

    expect(await adapter.handleExternalText({ text: '/unalias 小明' })).toMatch(/已删除别名/)
    store.close()
  })

  it('reports Bilibili video upload results for /to and /dryrun', async () => {
    const store = new BridgeStore(':memory:')
    const bus = new MessageBus({ store, sendMinIntervalMs: 0, sleep: async () => {} })
    const requests: OutboundRequest[] = []
    bus.setOutboundHandler(async (req) => {
      requests.push(req)
      return {
        ok: true,
        uid: req.uid || '200',
        nickname: 'Alice',
        conversationId: '0:1:100:200',
        serverMessageId: req.dryRun ? null : 'video-msg-1',
        dryRun: Boolean(req.dryRun),
        mediaKind: 'video',
        mediaTitle: '测试视频',
      }
    })
    const peer: PeerInfo = {
      uid: '200',
      nickname: 'Alice',
      conversationId: '0:1:100:200',
      conversationShortId: '991',
    }
    store.upsertPeer(peer)
    const gateway: GatewayLike = {
      ownerUid: '100',
      listFriends: () => [peer],
      resolveTarget: ({ uid, query }: { uid?: string; query?: string }) =>
        uid === peer.uid || query === peer.nickname ? peer : null,
      getChatHistory: async () => [],
      getHealth: async () => ({
        ownerUid: '100',
        sdkConnected: true,
        friendsCount: 1,
        queueDepth: 0,
        cdp: { reachable: true, loggedIn: true },
      }),
    }
    const engine = new CommandEngine({ adapterName: 'qqOfficial', store, bus, gateway })
    const url = 'https://www.bilibili.com/video/BV1Ab2Cd3Ef4'
    try {
      const sent = await engine.execute(`/to Alice ${url}`, { contextId: 'media-test' })
      expect(sent).toContain('已发送视频给 Alice')
      expect(sent).toContain('测试视频')
      expect(requests[0]?.text).toBe(url)
      const dry = await engine.execute(`/dryrun Alice ${url}`, { contextId: 'media-test' })
      expect(dry).toContain('演练校验通过')
      expect(dry).toContain('测试视频')
      expect(requests[1]?.dryRun).toBe(true)
    } finally {
      store.close()
    }
  })

  it('handles all /spark subcommands cleanly', async () => {
    const { store, bus, gateway, sent, baseCfg } = makeFixture()
    const cmd = new CommandEngine({
      adapterName: 'test',
      store,
      bus,
      gateway,
      rootConfig: baseCfg,
    })

    const now = Date.parse('2026-12-29T10:00:00+08:00')
    expect(await cmd.execute('/spark on', { now })).toMatch(/已开启/)
    expect(await cmd.execute('/spark add Alice 🔥', { now })).toMatch(/已加入续火花名单/)
    expect(await cmd.execute('/spark list', { now })).toMatch(/Alice.*🔥/)
    expect(await cmd.execute('/spark reroll', { now })).toMatch(/已重抽今日/)
    expect(await cmd.execute('/spark status', { now })).toMatch(/已开启/)
    expect(await cmd.execute('/spark send Bob 🌟', { now })).toMatch(/已立即向 Bob 发送「🌟」/)
    expect(sent[0]?.uid).toBe('201')
    expect(sent[0]?.text).toBe('🌟')
    expect(await cmd.execute('/spark remove Alice', { now })).toMatch(/已从续火花名单移出/)
    expect(await cmd.execute('/spark off', { now })).toMatch(/已暂停/)
    store.close()
  })

  it('registers Telegram SLASH_COMMANDS and serves Webhook POST /command', async () => {
    const { store, bus, gateway, baseCfg } = makeFixture()
    const tgCalls: Array<{ method: string; body: { commands?: unknown[] } }> = []
    const tg = new TelegramAdapter({
      config: { ...baseCfg.adapters.telegram, botToken: 'fake', chatId: '1' },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      fetchImpl: async (url, init) => {
        tgCalls.push({
          method: String(url).split('/').pop() || '',
          body: JSON.parse(String(init?.body || '{}')) as { commands?: unknown[] },
        })
        return new Response(JSON.stringify({ ok: true, result: true }))
      },
      log: () => {},
    })
    await tg.registerCommands()
    expect(tgCalls[0]?.method).toBe('setMyCommands')
    expect(tgCalls[0]?.body.commands).toHaveLength(SLASH_COMMANDS.length)

    const wh = new WebhookAdapter({
      config: { ...baseCfg.adapters.webhook, host: '127.0.0.1', port: 0, token: 'tok' },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      log: () => {},
    })
    await wh.start()
    try {
      const res = (await fetch(`http://127.0.0.1:${wh.boundPort}/command`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: '/friends Alice' }),
      }).then((r) => r.json())) as { ok: boolean; reply: string }
      expect(res.ok).toBe(true)
      expect(res.reply).toMatch(/Alice/)
    } finally {
      await wh.stop()
    }
    store.close()
  })
})
