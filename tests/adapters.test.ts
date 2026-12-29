import { describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { DiscordAdapter } from '../src/adapters/discord.js'
import { FeishuAdapter } from '../src/adapters/feishu.js'
import { OneBot11Adapter } from '../src/adapters/onebot11.js'
import { QqOfficialAdapter } from '../src/adapters/qq-official.js'
import { TelegramAdapter } from '../src/adapters/telegram.js'
import { WebhookAdapter } from '../src/adapters/webhook.js'
import { parseConfig } from '../src/config.js'
import { MessageBus } from '../src/core/bus.js'
import { BridgeStore } from '../src/core/store.js'
import type { FetchLike, GatewayLike, OutboundRequest } from '../src/types.js'

function makeEnv() {
  const store = new BridgeStore(':memory:')
  const bus = new MessageBus({ store, sendMinIntervalMs: 0, sleep: async () => {} })
  const sent: OutboundRequest[] = []
  bus.setOutboundHandler(async (req) => {
    sent.push(req)
    return {
      ok: true,
      uid: req.uid || '200',
      nickname: 'Alice',
      conversationId: '0:1:100:200',
      serverMessageId: `srv-${sent.length}`,
    }
  })
  const gateway: GatewayLike = {
    ownerUid: '100',
    listFriends: () => [{ uid: '200', nickname: 'Alice', conversationId: '0:1:100:200', conversationShortId: '999' }],
    getHealth: async () => ({
      ownerUid: '100',
      sdkConnected: true,
      friendsCount: 1,
      queueDepth: 0,
      cdp: { reachable: true, loggedIn: true },
    }),
    getChatHistory: async () => [],
  }
  const baseCfg = parseConfig({})
  return { store, bus, gateway, sent, baseCfg }
}

describe('Bidirectional Adapters', () => {
  it('WebhookAdapter handles HTTP REST + WebSocket with Bearer auth', async () => {
    const { store, bus, gateway, sent, baseCfg } = makeEnv()
    const adapter = new WebhookAdapter({
      config: { ...baseCfg.adapters.webhook, enabled: true, host: '127.0.0.1', port: 0, token: 'secret-tok' },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      log: () => {},
    })
    await adapter.start()
    try {
      const base = `http://127.0.0.1:${adapter.boundPort}`
      const unauth = await fetch(`${base}/health`)
      expect(unauth.status).toBe(401)

      const fr = (await fetch(`${base}/friends`, { headers: { Authorization: 'Bearer secret-tok' } }).then((r) =>
        r.json(),
      )) as { ok: boolean; friends: Array<{ nickname: string }> }
      expect(fr.ok).toBe(true)
      expect(fr.friends[0]?.nickname).toBe('Alice')

      const sendRes = (await fetch(`${base}/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer secret-tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid: '200', text: 'hi from http' }),
      }).then((r) => r.json())) as { ok: boolean }
      expect(sendRes.ok).toBe(true)
      expect(sent[0]?.text).toBe('hi from http')

      const ws = new WebSocket(`ws://127.0.0.1:${adapter.boundPort}/ws?token=secret-tok`)
      const msgs: Array<Record<string, unknown>> = []
      await new Promise<void>((resolve) => {
        ws.on('message', (d) => {
          const obj = JSON.parse(d.toString('utf8')) as Record<string, unknown>
          msgs.push(obj)
          if (obj.type === 'hello') {
            bus.emitInbound({
              ownerUid: '100',
              senderUid: '200',
              senderName: 'Alice',
              conversationId: '0:1:100:200',
              msgId: 'm1',
              text: 'from douyin',
            })
            ws.send(JSON.stringify({ type: 'send', id: 'req-1', uid: '200', text: 'reply via ws' }))
          }
          if (msgs.some((m) => m.type === 'message') && msgs.some((m) => m.type === 'send_result')) {
            resolve()
          }
        })
      })
      ws.close()
      expect((msgs.find((m) => m.type === 'message')?.data as { text?: string })?.text).toBe('from douyin')
      expect(msgs.find((m) => m.type === 'send_result')?.ok).toBe(true)
      expect(sent[1]?.text).toBe('reply via ws')
    } finally {
      await adapter.stop()
      store.close()
    }
  })

  it('OneBot11Adapter server mode bridges inbound & send_private_msg', async () => {
    const { store, bus, gateway, sent, baseCfg } = makeEnv()
    const adapter = new OneBot11Adapter({
      config: {
        ...baseCfg.adapters.onebot11,
        enabled: true,
        mode: 'onebot-server',
        serverHost: '127.0.0.1',
        serverPort: 0,
        accessToken: 'ob-tok',
      },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      log: () => {},
    })
    await adapter.start()
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${adapter.boundPort}/?access_token=ob-tok`)
      const received: Array<Record<string, unknown>> = []
      await new Promise<void>((resolve) => {
        ws.on('message', (d) => {
          const obj = JSON.parse(d.toString('utf8')) as Record<string, unknown>
          received.push(obj)
          if (obj.meta_event_type === 'lifecycle') {
            bus.emitInbound({
              ownerUid: '100',
              senderUid: '200',
              senderName: 'Alice',
              conversationId: '0:1:100:200',
              msgId: 'm2',
              text: 'ping ob',
            })
            ws.send(
              JSON.stringify({
                action: 'send_private_msg',
                params: { user_id: '200', message: 'pong ob' },
                echo: 'e1',
              }),
            )
          }
          if (received.some((m) => m.post_type === 'message') && received.some((m) => m.echo === 'e1')) {
            resolve()
          }
        })
      })
      ws.close()
      expect(received.find((m) => m.post_type === 'message')?.raw_message).toBe('ping ob')
      expect(received.find((m) => m.echo === 'e1')?.status).toBe('ok')
      expect(sent[0]?.text).toBe('pong ob')
    } finally {
      await adapter.stop()
      store.close()
    }
  })

  it('TelegramAdapter supports Forum Topics and quote-reply routing', async () => {
    const { store, bus, gateway, sent, baseCfg } = makeEnv()
    const apiCalls: Array<{ method: string; body: Record<string, unknown> }> = []
    const fetchImpl: FetchLike = async (url, init) => {
      const method = String(url).split('/').pop() || ''
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
      apiCalls.push({ method, body })
      if (method === 'createForumTopic') {
        return new Response(JSON.stringify({ ok: true, result: { message_thread_id: 777 } }))
      }
      if (method === 'sendMessage') {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 888 } }))
      }
      return new Response(JSON.stringify({ ok: true, result: [] }))
    }

    const adapter = new TelegramAdapter({
      config: {
        ...baseCfg.adapters.telegram,
        botToken: 'fake',
        chatId: '-100123',
        useTopics: true,
        allowedUserIds: ['42'],
      },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      fetchImpl,
      log: () => {},
    })
    await adapter.onInbound({
      ownerUid: '100',
      senderUid: '200',
      senderName: 'Alice',
      conversationId: '0:1:100:200',
      msgId: 'm3',
      text: 'hello tg',
    })
    expect(apiCalls[0]?.method).toBe('createForumTopic')
    expect(apiCalls[1]?.body.message_thread_id).toBe(777)

    await adapter.handleUpdateMessage({
      message_id: 900,
      chat: { id: -100123 },
      from: { id: 42, is_bot: false },
      message_thread_id: 777,
      text: 'reply in topic',
    })
    expect(sent[0]?.uid).toBe('200')
    expect(sent[0]?.text).toBe('reply in topic')
    store.close()
  })

  it('DiscordAdapter, FeishuAdapter, and QqOfficialAdapter support bidirectional routing', async () => {
    const { store, bus, gateway, sent, baseCfg } = makeEnv()

    const discordFetch: FetchLike = async (url) => {
      if (String(url).endsWith('/threads')) return new Response(JSON.stringify({ id: 'thr-1' }))
      return new Response(JSON.stringify({ id: 'dmsg-1' }))
    }
    const discord = new DiscordAdapter({
      config: {
        ...baseCfg.adapters.discord,
        botToken: 'fake',
        channelId: 'ch-1',
        useThreads: true,
        allowedUserIds: ['u-1'],
      },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      fetchImpl: discordFetch,
      log: () => {},
    })
    await discord.onInbound({
      ownerUid: '100',
      senderUid: '200',
      senderName: 'Alice',
      conversationId: '0:1:100:200',
      msgId: 'm4',
      text: 'hi discord',
    })
    await discord.handleDiscordMessage({
      id: 'dmsg-2',
      channel_id: 'thr-1',
      author: { id: 'u-1', bot: false },
      content: 'reply from discord',
    })
    expect(sent[0]?.uid).toBe('200')
    expect(sent[0]?.text).toBe('reply from discord')

    const feishuFetch: FetchLike = async (url) => {
      if (String(url).includes('tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'ftok', expire: 7200 }))
      }
      return new Response(JSON.stringify({ code: 0, data: { message_id: 'fmsg-1' } }))
    }
    const feishu = new FeishuAdapter({
      config: { ...baseCfg.adapters.feishu, appId: 'a', appSecret: 's', receiveId: 'ou_1', callbackPort: 0 },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      fetchImpl: feishuFetch,
      log: () => {},
    })
    await feishu.onInbound({
      ownerUid: '100',
      senderUid: '200',
      senderName: 'Alice',
      conversationId: '0:1:100:200',
      msgId: 'm5',
      text: 'hi feishu',
    })
    await feishu.handleFeishuEvent({
      sender: { sender_id: { open_id: 'ou_1' } },
      message: { message_type: 'text', parent_id: 'fmsg-1', content: JSON.stringify({ text: 'reply from feishu' }) },
    })
    expect(sent[1]?.text).toBe('reply from feishu')

    const qqFetch: FetchLike = async (url) => {
      if (String(url).includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'qtok', expires_in: 600 }))
      }
      return new Response(JSON.stringify({ id: 'qmsg-1' }))
    }
    const qq = new QqOfficialAdapter({
      config: { ...baseCfg.adapters.qqOfficial, appId: 'a', secret: 's', openid: 'openid_1', callbackPort: 0 },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      fetchImpl: qqFetch,
      log: () => {},
    })
    await qq.handleC2CEvent({ id: 'q-in-1', author: { user_openid: 'openid_1' }, content: '/to Alice reply from qq' })
    expect(sent[2]?.text).toBe('reply from qq')

    store.close()
  })
})
