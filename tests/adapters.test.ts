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
import { downloadQqImage } from '../src/core/share-media.js'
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
  it('routes QQ images by reply or focus, never falls back from invalid replies or repeats', async () => {
    const { store, bus, gateway, baseCfg, sent } = makeEnv()
    const adapter = new QqOfficialAdapter({
      config: { ...baseCfg.adapters.qqOfficial, openid: 'me' },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      fetchImpl: async (u) =>
        String(u).includes('getAppAccessToken')
          ? Response.json({ access_token: 'mock', expires_in: 600 })
          : Response.json({ id: 'ok' }),
    })
    const url = 'https://c2cpicdw.qpic.cn/test'
    const evt = { id: 'a', author: { user_openid: 'me' }, attachments: [{ url, content_type: 'image/gif' }] }
    try {
      await adapter.handleC2CEvent(evt)
      store.setKv('focus:qqOfficial:me', '200')
      await adapter.handleC2CEvent({ ...evt, id: 'b' })
      await adapter.handleC2CEvent({ ...evt, id: 'b' })
      store.saveMessageLink('qqOfficial', 'previous', '201', '0:1:100:201')
      await adapter.handleC2CEvent({ ...evt, id: 'c', message_reference: { message_id: 'previous' } })
      await adapter.handleC2CEvent({ ...evt, id: 'd', message_reference: { message_id: 'unknown' } })
      await adapter.handleC2CEvent({ ...evt, id: 'e', content: '/dryrun Alice' })
      await adapter.handleC2CEvent({ ...evt, id: 'f', author: { user_openid: 'other' } })
      expect(sent).toEqual([
        expect.objectContaining({ uid: '200', qqImageUrl: url, source: 'qqOfficial' }),
        expect.objectContaining({ uid: '201', conversationId: '0:1:100:201', qqImageUrl: url }),
      ])
    } finally {
      store.close()
    }
  })

  it('handles QQ sticker markers and requires one-time confirmation for mixed captions', async () => {
    const { store, bus, gateway, baseCfg, sent } = makeEnv()
    const replies: string[] = []
    const adapter = new QqOfficialAdapter({
      config: { ...baseCfg.adapters.qqOfficial, openid: 'me' },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      log: () => {},
      fetchImpl: async (url, init) => {
        if (String(url).includes('getAppAccessToken')) return Response.json({ access_token: 'mock', expires_in: 600 })
        replies.push(JSON.parse(String(init?.body)).content)
        return Response.json({ id: 'ok' })
      },
    })
    const file = { url: 'https://c2cpicdw.qpic.cn/test', content_type: 'image/gif' }
    const author = { user_openid: 'me' }
    const evt = { author, attachments: [file] }
    try {
      store.setKv('focus:qqOfficial:me', '200')
      await adapter.handleC2CEvent({ ...evt, id: '1', content: '\u200b[表情包]', attachments: [file, file] })
      expect(sent).toHaveLength(1)
      await adapter.handleC2CEvent({ ...evt, id: '2', content: '附加说明' })
      expect(sent).toHaveLength(1)
      const content = replies.at(-1)?.split('\n').at(-1)
      expect(content).toMatch(/^\/image [0-9a-f]{8}$/)
      await adapter.handleC2CEvent({ author, id: '3', content })
      await adapter.handleC2CEvent({ author, id: '4', content })
      expect(sent).toHaveLength(2)
      expect(sent[1]).toMatchObject({ uid: '200', text: '', qqImageUrl: file.url })
      await adapter.handleC2CEvent({ ...evt, id: '5', content: '说明' })
      store.setKv('focus:qqOfficial:me', '201')
      await adapter.handleC2CEvent({ author, id: '6', content: replies.at(-1)?.split('\n').at(-1) })
      await adapter.handleC2CEvent({ ...evt, id: '7', attachments: [{}] })
      expect(replies.at(-1)).toContain('图片地址')
      await adapter.handleC2CEvent({ ...evt, id: '8', attachments: [file, { url: `${file.url}2` }] })
      expect(replies.at(-1)).toContain('2 张图片')
      expect(sent).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  it('checks QQ image bytes, limits and redirect hosts', async () => {
    const url = 'https://multimedia.nt.qq.com.cn/download'
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
    expect(await downloadQqImage(url, async () => new Response(gif))).toMatchObject({
      mimeType: 'image/gif',
      buffer: gif,
    })
    await expect(downloadQqImage(url, async () => new Response('not an image'))).rejects.toThrow()
    await expect(
      downloadQqImage(url, async () => new Response(gif, { headers: { 'content-length': '11000000' } })),
    ).rejects.toThrow()
    let requests = 0
    await expect(
      downloadQqImage(url, async () => {
        requests++
        return Response.redirect('https://example.org/private')
      }),
    ).rejects.toThrow()
    expect(requests).toBe(1)
  })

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
        appId: '100000001',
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
      expect(c2cPayloads[1]?.content).toBe('来自 Alice ：\nhi back from douyin')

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
      expect(c2cPayloads[3]?.content).toBe('来自 Alice ：\nsecond message')
    } finally {
      await adapter.stop()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      store.close()
    }
  })

  it('forwards original stickers with reply mapping and falls back to text for unusable images', async () => {
    const { store, bus, gateway, baseCfg } = makeEnv()
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
    const messages: Record<string, unknown>[] = []
    const uploads: Record<string, unknown>[] = []
    const requests: string[] = []
    const adapter = new QqOfficialAdapter({
      config: { ...baseCfg.adapters.qqOfficial, openid: 'test', shareMediaAutoSend: true },
      rootConfig: baseCfg,
      bus,
      store,
      gateway,
      fetchImpl: async (url, init) => {
        const u = String(url)
        requests.push(u)
        if (u.includes('getAppAccessToken')) return Response.json({ access_token: 'test', expires_in: 600 })
        if (u.endsWith('/bad')) return new Response('<html>')
        if (u.endsWith('/gif')) return new Response(gif)
        const body = JSON.parse(String(init?.body))
        if (u.endsWith('/files')) {
          uploads.push(body)
          return Response.json({ file_info: 'sticker-info' })
        }
        messages.push(body)
        return Response.json({ id: `m${messages.length}` })
      },
    })
    const event = {
      ownerUid: '100',
      senderUid: '200',
      senderName: 'Alice',
      conversationId: '0:1:100:200',
      msgId: 's',
      messageType: 5,
      text: '[表情]',
    }
    const bad = ['https://example.org/private', 'https://p.douyinpic.com/bad']
    try {
      await adapter.onInbound({
        ...event,
        rawContent: JSON.stringify({ url: { url_list: [...bad, 'https://p.douyinpic.com/gif'] } }),
      })
      expect(requests).not.toContain(bad[0])
      expect(uploads).toEqual([expect.objectContaining({ file_type: 1, file_data: gif.toString('base64') })])
      expect(messages[1]?.media).toEqual({ file_info: 'sticker-info' })
      expect(store.lookupMessageLink('qqOfficial', 'm2')?.uid).toBe('200')
      await adapter.onInbound({ ...event, rawContent: JSON.stringify({ url: { url_list: bad } }) })
      expect(messages).toHaveLength(3)
      expect(messages[2]?.content).toBe('来自 Alice ：\n[表情]')
    } finally {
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
        appId: '100000001',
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
