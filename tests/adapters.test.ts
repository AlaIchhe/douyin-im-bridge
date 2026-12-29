import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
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

  it('QqOfficialAdapter connects to WS Gateway, dispatches C2C_MESSAGE_CREATE, increments msg_seq, and reuses passive reply slot', async () => {
    const { store, bus, gateway, sent, baseCfg } = makeEnv()
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => wss.once('listening', resolve))
    const addr = wss.address()
    const wsPort = typeof addr === 'object' && addr ? addr.port : 0

    const c2cPayloads: Array<Record<string, unknown>> = []
    let failPassiveOnce = false
    const qqFetch: FetchLike = async (url, init) => {
      const u = String(url)
      if (u.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'qtok-ws', expires_in: 600 }))
      }
      if (u.endsWith('/gateway')) {
        return new Response(JSON.stringify({ url: `ws://127.0.0.1:${wsPort}` }))
      }
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
      c2cPayloads.push(body)
      if (failPassiveOnce && body.msg_id) {
        failPassiveOnce = false
        return new Response(JSON.stringify({ code: 40054005, message: 'passive expired' }), { status: 400 })
      }
      return new Response(JSON.stringify({ id: `qmsg-${c2cPayloads.length}` }))
    }

    let identifyToken = ''
    let identifyIntents = 0
    const receivedC2C = new Promise<void>((resolve) => {
      wss.on('connection', (sock) => {
        sock.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }))
        sock.on('message', (raw) => {
          const pkt = JSON.parse(raw.toString('utf8')) as { op?: number; d?: { token?: string; intents?: number } }
          if (pkt.op === 2) {
            identifyToken = pkt.d?.token || ''
            identifyIntents = pkt.d?.intents || 0
            sock.send(
              JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-1', user: { username: 'DouyinBot' } } }),
            )
            // Unauthorized openid should be ignored
            sock.send(
              JSON.stringify({
                op: 0,
                s: 2,
                t: 'C2C_MESSAGE_CREATE',
                d: { id: 'q-unauth', author: { user_openid: 'other_user' }, content: '/to Alice hijack' },
              }),
            )
            // Authorized openid should dispatch and reply passively
            sock.send(
              JSON.stringify({
                op: 0,
                s: 3,
                t: 'C2C_MESSAGE_CREATE',
                d: { id: 'q-ws-1', author: { user_openid: 'openid_1' }, content: '/to Alice hello via ws' },
              }),
            )
            resolve()
          }
        })
      })
    })

    const adapter = new QqOfficialAdapter({
      config: {
        ...baseCfg.adapters.qqOfficial,
        enabled: true,
        appId: '1906844936',
        secret: 'fake-secret',
        openid: 'openid_1',
        wsEnabled: true,
        callbackPort: 0,
      },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      fetchImpl: qqFetch,
      log: () => {},
    })

    try {
      await adapter.start()
      await receivedC2C
      // Wait briefly for async C2C handler + reply to settle
      for (let i = 0; i < 30 && c2cPayloads.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 20))
      }

      expect(identifyToken).toBe('QQBot qtok-ws')
      expect(identifyIntents).toBe(1 << 25)
      expect(sent).toHaveLength(1)
      expect(sent[0]?.text).toBe('hello via ws')
      expect(c2cPayloads[0]?.msg_id).toBe('q-ws-1')
      expect(c2cPayloads[0]?.msg_seq).toBe(1)

      // Next Douyin inbound should reuse the fresh passive reply slot with msg_seq=2
      await adapter.onInbound({
        ownerUid: '100',
        senderUid: '200',
        senderName: 'Alice',
        conversationId: '0:1:100:200',
        msgId: 'dy-1',
        text: 'hi back from douyin',
      })
      expect(c2cPayloads[1]?.msg_id).toBe('q-ws-1')
      expect(c2cPayloads[1]?.msg_seq).toBe(2)

      // If passive reply fails/expires, it should fall back cleanly to proactive push (no msg_id)
      failPassiveOnce = true
      await adapter.onInbound({
        ownerUid: '100',
        senderUid: '200',
        senderName: 'Alice',
        conversationId: '0:1:100:200',
        msgId: 'dy-2',
        text: 'second message',
      })
      expect(c2cPayloads[2]?.msg_id).toBe('q-ws-1')
      expect(c2cPayloads[3]?.msg_id).toBeUndefined()
    } finally {
      await adapter.stop()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      store.close()
    }
  })

  it('QqOfficialAdapter uploads share-card video media and forwards it to QQ C2C', async () => {
    const { store, bus, gateway, baseCfg } = makeEnv()
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-media-test-'))
    const mediaPath = path.join(tempDir, 'video.mp4')
    const videoBytes = Buffer.from('fake-douyin-video-bytes')
    fs.writeFileSync(mediaPath, videoBytes)

    const uploads: Array<Record<string, unknown>> = []
    const messages: Array<Record<string, unknown>> = []
    const qqFetch: FetchLike = async (url, init) => {
      const u = String(url)
      if (u.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'qtok-media', expires_in: 600 }))
      }
      if (u.endsWith('/files')) {
        uploads.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return new Response(JSON.stringify({ file_uuid: 'fu-1', file_info: 'file-info-1', ttl: 3600 }))
      }
      messages.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ id: `q-media-msg-${messages.length}` }))
    }
    gateway.downloadShareMedia = async (itemId) => ({
      itemId,
      kind: 'video',
      title: '自动下载测试视频',
      files: [{ kind: 'video', path: mediaPath, size: videoBytes.length, mime: 'video/mp4' }],
    })
    const adapter = new QqOfficialAdapter({
      config: {
        ...baseCfg.adapters.qqOfficial,
        enabled: true,
        appId: '1906844936',
        secret: 'fake-secret',
        openid: 'openid_1',
        wsEnabled: false,
        callbackPort: 0,
        shareMediaAutoSend: true,
      },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      fetchImpl: qqFetch,
      log: () => {},
    })

    try {
      await adapter.onInbound({
        ownerUid: '100',
        senderUid: '200',
        senderName: 'Alice',
        conversationId: '0:1:100:200',
        msgId: 'dy-share-1',
        text: '视频标题\nhttps://www.douyin.com/video/1234567890123456789',
        videoUrl: 'https://www.douyin.com/video/1234567890123456789',
        shareCard: {
          itemId: '1234567890123456789',
          title: '视频标题',
          link: 'https://www.douyin.com/video/1234567890123456789',
          messageType: 8,
        },
      })
      expect(messages).toHaveLength(2)
      expect(messages[0]?.msg_type).toBe(0)
      expect(String(messages[0]?.content)).toContain('https://www.douyin.com/video/1234567890123456789')
      expect(uploads).toHaveLength(1)
      expect(uploads[0]?.file_type).toBe(2)
      expect(uploads[0]?.srv_send_msg).toBe(false)
      expect(uploads[0]?.file_data).toBe(videoBytes.toString('base64'))
      expect(uploads[0]?.url).toBeUndefined()
      expect(messages[1]?.msg_type).toBe(7)
      expect(messages[1]?.media).toEqual({ file_info: 'file-info-1' })
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
      store.close()
    }
  })
})
