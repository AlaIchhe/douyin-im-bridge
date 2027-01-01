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
import {
  decodeOutboundFile,
  downloadExternalFile,
  downloadQqFile,
  downloadQqImage,
  downloadQqVideo,
} from '../src/core/share-media.js'
import { BridgeStore } from '../src/core/store.js'
import { matchesFileReceipt } from '../src/core/web-driver.js'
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

  it('routes QQ file events without treating them as images and confirms captions only once', async () => {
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
    const file = { content_type: 'file', filename: '文档.pdf', url: 'https://multimedia.nt.qq.com.cn/file' }
    const evt = { author: { user_openid: 'me' }, attachments: [file] }
    try {
      store.setKv('focus:qqOfficial:me', '200')
      await adapter.handleC2CEvent({ ...evt, id: '1' })
      expect(sent[0]).toMatchObject({
        uid: '200',
        source: 'qqOfficial',
        qqFile: { url: file.url, name: file.filename },
      })
      await adapter.handleC2CEvent({ ...evt, id: '2', content: '说明' })
      expect(sent).toHaveLength(1)
      const content = replies.at(-1)?.split('\n').at(-1)
      expect(content).toMatch(/^\/file [0-9a-f]{8}$/)
      for (const id of ['3', '4']) await adapter.handleC2CEvent({ author: evt.author, id, content })
      expect(sent[1]).toEqual(sent[0])
      await adapter.handleC2CEvent({ ...evt, id: '5', attachments: [{ content_type: 'file' }] })
      expect(replies.at(-1)).toContain('文件下载地址')
      await adapter.handleC2CEvent({ ...evt, id: '6', attachments: [file, file] })
      expect(sent).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  it('rejects private file URLs, invalid names, malformed data and off-platform redirects', async () => {
    for (const value of ['', 'a', 'abcd!', 'Zg===', 'Zg=']) expect(() => decodeOutboundFile(value, 'a.txt')).toThrow()
    expect(() => decodeOutboundFile('YWJj', '../a.txt')).toThrow()
    let calls = 0
    const fetchImpl = async () => {
      calls++
      return Response.redirect('https://example.org/token')
    }
    await expect(downloadExternalFile('https://127.0.0.1/file', 'a.txt', { fetchImpl })).rejects.toThrow()
    expect(calls).toBe(0)
    await expect(
      downloadExternalFile('https://open.feishu.cn/file', 'a.txt', {
        fetchImpl,
        headers: { Authorization: 'test' },
        allowedUrl: () => true,
      }),
    ).rejects.toThrow()
    expect(calls).toBe(1)
  })

  it('bounds QQ downloads and requires matching file metadata for delivery', async () => {
    const file = { url: 'https://file.qqbot.qq.com/test', name: '示例.txt' }
    const fetchFile = async () => new Response('abc')
    expect(await downloadQqFile(file, fetchFile)).toMatchObject({ name: file.name, buffer: Buffer.from('abc') })
    await expect(downloadQqFile({ ...file, name: '../test' }, fetchFile)).rejects.toThrow()
    await expect(downloadQqFile(file, async () => Response.redirect('https://example.org'))).rejects.toThrow()
    await expect(
      downloadQqFile(file, async () => new Response('abc', { headers: { 'content-length': '30000000' } })),
    ).rejects.toThrow()
    expect(matchesFileReceipt(JSON.stringify({ text: file.name }), file.name, 3)).toBe(false)
    const receipt = JSON.stringify({ file_name: file.name, file_size: 3 })
    expect(matchesFileReceipt(receipt, file.name, 3)).toBe(true)
    expect(matchesFileReceipt(receipt, file.name, 4)).toBe(false)
  })

  it('routes QQ video attachments, requires /video confirmation for mixed captions, and validates downloadQqVideo', async () => {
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
    const videoFile = { url: 'https://multimedia.nt.qq.com.cn/video.mp4', content_type: 'video/mp4' }
    const author = { user_openid: 'me' }
    try {
      store.setKv('focus:qqOfficial:me', '200')
      await adapter.handleC2CEvent({ author, id: 'v1', content: '[视频]', attachments: [videoFile] })
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ uid: '200', text: '', qqVideoUrl: videoFile.url, source: 'qqOfficial' })

      await adapter.handleC2CEvent({ author, id: 'v2', content: '附带说明', attachments: [videoFile] })
      expect(sent).toHaveLength(1)
      const confirmCmd = replies.at(-1)?.split('\n').at(-1)
      expect(confirmCmd).toMatch(/^\/video [0-9a-f]{8}$/)
      await adapter.handleC2CEvent({ author, id: 'v3', content: confirmCmd })
      expect(sent).toHaveLength(2)
      expect(sent[1]).toMatchObject({ uid: '200', text: '', qqVideoUrl: videoFile.url })

      await adapter.handleC2CEvent({ author, id: 'v4', attachments: [{ content_type: 'video/mp4' }] })
      expect(replies.at(-1)).toContain('视频地址')
      await adapter.handleC2CEvent({
        author,
        id: 'v5',
        attachments: [videoFile, { url: 'https://c2cpicdw.qpic.cn/img', content_type: 'image/png' }],
      })
      expect(replies.at(-1)).toContain('分开发送')
      expect(sent).toHaveLength(2)
    } finally {
      store.close()
    }

    const mp4 = Buffer.alloc(128, 0)
    mp4.writeUInt32BE(24, 0)
    mp4.write('ftypisom', 4, 'latin1')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-video-dl-'))
    try {
      const ok = await downloadQqVideo(videoFile.url, tmpDir, async () => new Response(mp4))
      expect(ok.size).toBe(mp4.length)
      expect(fs.existsSync(ok.path)).toBe(true)
      await expect(
        downloadQqVideo(videoFile.url, tmpDir, async () => new Response('<html>bad</html>')),
      ).rejects.toThrow('不支持的视频格式')
      await expect(
        downloadQqVideo(videoFile.url, tmpDir, async () => Response.redirect('https://example.org/evil.mp4')),
      ).rejects.toThrow('受信任的 QQ 媒体域名')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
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

  it.each(['video', 'images'] as const)(
    'forwards the original %s after a QQ comment, even if its own image is invalid',
    async (kind) => {
      const { store, bus, gateway, baseCfg } = makeEnv()
      const itemId = '1234567890123456789'
      const calls: string[] = []
      const fileKind = kind === 'images' ? 'image' : 'video'
      gateway.downloadShareMedia = async (id) => {
        calls.push(id)
        return { itemId: id, kind, files: [{ kind: fileKind, path: 'mock', size: 10 }] }
      }
      const adapter = new QqOfficialAdapter({
        config: { ...baseCfg.adapters.qqOfficial, openid: 'me', shareMediaAutoSend: true },
        rootConfig: baseCfg,
        bus,
        store,
        gateway,
        log: () => {},
        fetchImpl: async () => {
          throw new Error('unexpected network')
        },
      })
      adapter.sendC2C = async () => {
        calls.push('text')
        return { id: 'text' }
      }
      adapter.sendMediaC2C = async (_openid, _path, mediaKind) => {
        calls.push(mediaKind)
        return { id: 'media', fileInfo: 'mock' }
      }
      const event = {
        ownerUid: '100',
        senderUid: '200',
        senderName: 'Alice',
        conversationId: '0:1:100:200',
        msgId: 'm1',
        messageType: 105,
        text: '分享评论',
      }
      try {
        for (const imageUrls of [[], ['https://example.org/not-used']]) {
          calls.length = 0
          await adapter.onInbound({
            ...event,
            shareCard: { itemId, title: '评论', link: '', comment: { id: 'invalid', imageUrls } },
          })
          expect(calls).toEqual(['text', itemId, fileKind])
          expect(store.lookupMessageLink('qqOfficial', 'media')?.uid).toBe('200')
        }
        calls.length = 0
        await adapter.onInbound({
          ...event,
          shareCard: { itemId: '', title: '评论', link: '', comment: { id: '', imageUrls: [] } },
        })
        expect(calls).toEqual(['text'])
      } finally {
        store.close()
      }
    },
  )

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

  it('TelegramAdapter supports bidirectional photos, videos, stickers, and share media auto-send', async () => {
    const { store, bus, gateway, baseCfg, sent } = makeEnv()
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-media-test-'))
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
    const mp4 = Buffer.alloc(128, 0)
    mp4.writeUInt32BE(24, 0)
    mp4.write('ftypisom', 4, 'latin1')
    const videoFile = path.join(tmpDir, 'share.mp4')
    fs.writeFileSync(videoFile, mp4)

    const calledMethods: string[] = []
    gateway.downloadShareMedia = async (itemId) => ({
      itemId,
      kind: 'video',
      title: '测试视频',
      files: [{ kind: 'video', path: videoFile, size: mp4.length, mime: 'video/mp4' }],
    })
    const adapter = new TelegramAdapter({
      config: {
        ...baseCfg.adapters.telegram,
        enabled: true,
        botToken: 'fake-tg-token',
        chatId: '-1001234',
        shareMediaAutoSend: true,
      },
      rootConfig: { ...baseCfg, dataDir: tmpDir },
      bus,
      store,
      gateway,
      log: () => {},
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes('/file/botfake-tg-token/photos/1.gif')) return new Response(gif)
        if (u.includes('/file/botfake-tg-token/videos/1.mp4')) return new Response(mp4)
        if (u.includes('/file/botfake-tg-token/documents/1.txt')) return new Response('abc')
        const method = u.split('/').at(-1) || ''
        calledMethods.push(method)
        if (method === 'getFile') {
          const filePath = ['photos/1.gif', 'videos/1.mp4', 'documents/1.txt'][
            calledMethods.filter((m) => m === 'getFile').length - 1
          ]
          return Response.json({ ok: true, result: { file_path: filePath } })
        }
        return Response.json({ ok: true, result: { message_id: calledMethods.length + 100 } })
      },
    })

    try {
      await adapter.onInbound({
        ownerUid: '100',
        senderUid: '200',
        senderName: 'Alice',
        conversationId: '0:1:100:200',
        msgId: 'tg-in-1',
        text: '测试视频',
        shareCard: {
          itemId: '1234567890123456789',
          title: '测试视频',
          link: 'https://www.douyin.com/video/1234567890123456789',
          messageType: 8,
        },
      })
      expect(calledMethods).toContain('sendVideo')

      store.setKv('focus:telegram:-1001234', '200')
      await adapter.handleUpdateMessage({
        message_id: 201,
        chat: { id: -1001234 },
        from: { id: 99 },
        photo: [{ file_id: 'photo-1' }],
      })
      await adapter.handleUpdateMessage({
        message_id: 202,
        chat: { id: -1001234 },
        from: { id: 99 },
        video: { file_id: 'video-1', mime_type: 'video/mp4' },
      })
      await adapter.handleUpdateMessage({
        message_id: 203,
        chat: { id: -1001234 },
        from: { id: 99 },
        document: { file_id: 'doc-1', file_name: '笔记.txt' },
      })
      expect(sent).toHaveLength(3)
      expect(sent[2]?.media).toMatchObject({ kind: 'file', fileName: '笔记.txt', buffer: Buffer.from('abc') })
      expect(sent[0]?.media).toMatchObject({ kind: 'image', mimeType: 'image/gif' })
      expect(sent[1]?.media).toMatchObject({ kind: 'video', cleanup: true })
      if (sent[1]?.media?.filePath) fs.rmSync(sent[1].media.filePath, { force: true })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
      store.close()
    }
  })

  it('DiscordAdapter supports bidirectional image/video attachments and share media auto-send', async () => {
    const { store, bus, gateway, baseCfg, sent } = makeEnv()
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-media-test-'))
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
    const mp4 = Buffer.alloc(128, 0)
    mp4.writeUInt32BE(24, 0)
    mp4.write('ftypisom', 4, 'latin1')
    const videoFile = path.join(tmpDir, 'share.mp4')
    fs.writeFileSync(videoFile, mp4)

    let multipartUploads = 0
    gateway.downloadShareMedia = async (itemId) => ({
      itemId,
      kind: 'video',
      title: '测试视频',
      files: [{ kind: 'video', path: videoFile, size: mp4.length, mime: 'video/mp4' }],
    })
    const adapter = new DiscordAdapter({
      config: {
        ...baseCfg.adapters.discord,
        enabled: true,
        botToken: 'fake-dc-token',
        channelId: 'chan-1',
        useThreads: false,
        shareMediaAutoSend: true,
      },
      rootConfig: { ...baseCfg, dataDir: tmpDir },
      bus,
      store,
      gateway,
      log: () => {},
      fetchImpl: async (url, init) => {
        const u = String(url)
        if (u === 'https://cdn.discordapp.com/attachments/1/a.gif') return new Response(gif)
        if (u === 'https://cdn.discordapp.com/attachments/1/v.mp4') return new Response(mp4)
        if (u === 'https://cdn.discordapp.com/attachments/1/test.txt') return new Response('abc')
        if (init?.body instanceof FormData) multipartUploads++
        return Response.json({ id: `dc-msg-${multipartUploads + 1}` })
      },
    })

    try {
      await adapter.onInbound({
        ownerUid: '100',
        senderUid: '200',
        senderName: 'Alice',
        conversationId: '0:1:100:200',
        msgId: 'dc-in-1',
        text: '测试视频',
        shareCard: {
          itemId: '1234567890123456789',
          title: '测试视频',
          link: 'https://www.douyin.com/video/1234567890123456789',
          messageType: 8,
        },
      })
      expect(multipartUploads).toBe(1)

      store.setKv('focus:discord:chan-1', '200')
      await adapter.handleDiscordMessage({
        id: 'dm-1',
        channel_id: 'chan-1',
        author: { id: 'u1' },
        attachments: [{ url: 'https://cdn.discordapp.com/attachments/1/a.gif', content_type: 'image/gif' }],
      })
      await adapter.handleDiscordMessage({
        id: 'dm-2',
        channel_id: 'chan-1',
        author: { id: 'u1' },
        attachments: [{ url: 'https://cdn.discordapp.com/attachments/1/v.mp4', content_type: 'video/mp4' }],
      })
      const att = { url: 'https://cdn.discordapp.com/attachments/1/test.txt', filename: 'test.txt' }
      const event = { channel_id: 'chan-1', author: { id: 'u1' } }
      await adapter.handleDiscordMessage({ ...event, id: 'dm-3', attachments: [att, att] })
      await adapter.handleDiscordMessage({ ...event, id: 'dm-4', attachments: [att] })
      expect(sent).toHaveLength(3)
      expect(sent[2]?.media).toMatchObject({ kind: 'file', fileName: 'test.txt', buffer: Buffer.from('abc') })
      expect(sent[0]?.media).toMatchObject({ kind: 'image', mimeType: 'image/gif' })
      expect(sent[1]?.media).toMatchObject({ kind: 'video', cleanup: true })
      if (sent[1]?.media?.filePath) fs.rmSync(sent[1].media.filePath, { force: true })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
      store.close()
    }
  })

  it('FeishuAdapter supports bidirectional image/video messages and share media auto-send', async () => {
    const { store, bus, gateway, baseCfg, sent } = makeEnv()
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-media-test-'))
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
    const mp4 = Buffer.alloc(128, 0)
    mp4.writeUInt32BE(24, 0)
    mp4.write('ftypisom', 4, 'latin1')
    const videoFile = path.join(tmpDir, 'share.mp4')
    fs.writeFileSync(videoFile, mp4)

    const sentMsgTypes: string[] = []
    gateway.downloadShareMedia = async (itemId) => ({
      itemId,
      kind: 'video',
      title: '测试视频',
      files: [{ kind: 'video', path: videoFile, size: mp4.length, mime: 'video/mp4' }],
    })
    const adapter = new FeishuAdapter({
      config: {
        ...baseCfg.adapters.feishu,
        enabled: true,
        appId: 'cli_test',
        appSecret: 'sec_test',
        receiveId: 'ou_1',
        callbackPort: 0,
        shareMediaAutoSend: true,
      },
      rootConfig: { ...baseCfg, dataDir: tmpDir },
      bus,
      store,
      gateway,
      log: () => {},
      fetchImpl: async (url, init) => {
        const u = String(url)
        if (u.includes('tenant_access_token'))
          return Response.json({ code: 0, tenant_access_token: 'tok', expire: 7200 })
        if (u.endsWith('/im/v1/files')) return Response.json({ code: 0, data: { file_key: 'fk-1' } })
        if (u.endsWith('/im/v1/images')) return Response.json({ code: 0, data: { image_key: 'ik-1' } })
        if (u.includes('/resources/img_key_1')) return new Response(gif)
        if (u.includes('/resources/vid_key_1')) return new Response(mp4)
        if (
          u.includes('/resources/doc_key_1?type=file') &&
          new Headers(init?.headers).get('Authorization') === 'Bearer tok'
        )
          return new Response('abc')
        if (u.includes('/im/v1/messages')) {
          const body = JSON.parse(String(init?.body || '{}')) as { msg_type?: string }
          if (body.msg_type) sentMsgTypes.push(body.msg_type)
          return Response.json({ code: 0, data: { message_id: `fm-${sentMsgTypes.length}` } })
        }
        return Response.json({ code: 0 })
      },
    })

    try {
      await adapter.onInbound({
        ownerUid: '100',
        senderUid: '200',
        senderName: 'Alice',
        conversationId: '0:1:100:200',
        msgId: 'fs-in-1',
        text: '测试视频',
        shareCard: {
          itemId: '1234567890123456789',
          title: '测试视频',
          link: 'https://www.douyin.com/video/1234567890123456789',
          messageType: 8,
        },
      })
      expect(sentMsgTypes).toEqual(['text', 'media'])

      store.setKv('focus:feishu:chat_1', '200')
      await adapter.handleFeishuEvent({
        sender: { sender_id: { open_id: 'ou_1' } },
        message: {
          message_id: 'om_1',
          chat_id: 'chat_1',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_key_1' }),
        },
      })
      await adapter.handleFeishuEvent({
        sender: { sender_id: { open_id: 'ou_1' } },
        message: {
          message_id: 'om_2',
          chat_id: 'chat_1',
          message_type: 'media',
          content: JSON.stringify({ file_key: 'vid_key_1' }),
        },
      })
      await adapter.handleFeishuEvent({
        sender: { sender_id: { open_id: 'ou_1' } },
        message: {
          message_id: 'om_3',
          chat_id: 'chat_1',
          message_type: 'file',
          content: JSON.stringify({ file_key: 'doc_key_1', file_name: 'a.txt' }),
        },
      })
      expect(sent).toHaveLength(3)
      expect(sent[2]?.media).toMatchObject({ kind: 'file', fileName: 'a.txt', buffer: Buffer.from('abc') })
      expect(sent[0]?.media).toMatchObject({ kind: 'image', mimeType: 'image/gif' })
      expect(sent[1]?.media).toMatchObject({ kind: 'video', cleanup: true })
      if (sent[1]?.media?.filePath) fs.rmSync(sent[1].media.filePath, { force: true })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
      store.close()
    }
  })

  it('OneBot11Adapter & WebhookAdapter support bidirectional base64/URL image and video media', async () => {
    const { store, bus, gateway, baseCfg, sent } = makeEnv()
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-wh-media-test-'))
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
    const mp4 = Buffer.alloc(128, 0)
    mp4.writeUInt32BE(24, 0)
    mp4.write('ftypisom', 4, 'latin1')

    const ob = new OneBot11Adapter({
      config: { ...baseCfg.adapters.onebot11, enabled: true, mode: 'onebot-server', serverPort: 0 },
      rootConfig: { ...baseCfg, dataDir: tmpDir },
      bus,
      store,
      gateway,
      log: () => {},
    })
    const wh = new WebhookAdapter({
      config: {
        ...baseCfg.adapters.webhook,
        enabled: true,
        port: 0,
        token: 'tok-media',
        shareMediaAutoSend: true,
      },
      rootConfig: { ...baseCfg, dataDir: tmpDir },
      bus,
      store,
      gateway,
      log: () => {},
      fetchImpl: async () => new Response(gif),
    })

    try {
      await ob.start()
      const ws = new WebSocket(`ws://127.0.0.1:${ob.boundPort}`)
      await new Promise<void>((resolve) => ws.once('open', resolve))
      const ackPromise = new Promise<Record<string, unknown>>((resolve) => {
        ws.on('message', (raw) => {
          const d = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
          if (d.echo === 'e-img') resolve(d)
        })
      })
      ws.send(
        JSON.stringify({
          action: 'send_private_msg',
          params: {
            user_id: '200',
            message: [{ type: 'image', data: { file: `base64://${gif.toString('base64')}` } }],
          },
          echo: 'e-img',
        }),
      )
      const ack = await ackPromise
      expect(ack.status).toBe('ok')
      for (const message of [
        '[CQ:file,file=base64://YWJj,name=a.txt]',
        [{ type: 'file', data: { file: 'base64://YWJj', name: 'a.txt' } }],
      ]) {
        const reply = new Promise<string>((resolve) =>
          ws.once('message', (raw) => resolve(JSON.parse(raw.toString()).status)),
        )
        ws.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: '200', message }, echo: 'file' }))
        expect(await reply).toBe('ok')
      }
      ws.close()

      await wh.start()
      const r = await fetch(`http://127.0.0.1:${wh.boundPort}/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-media', 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid: '200', videoBase64: mp4.toString('base64') }),
      })
      expect(r.status).toBe(200)
      const fileResponse = await fetch(`http://127.0.0.1:${wh.boundPort}/send`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-media', 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid: '200', fileBase64: 'YWJj', fileName: 'a.txt', dryRun: true }),
      })
      expect(fileResponse.status).toBe(200)
      expect(sent).toHaveLength(5)
      for (const i of [1, 2, 4])
        expect(sent[i]?.media).toMatchObject({ kind: 'file', fileName: 'a.txt', buffer: Buffer.from('abc') })
      expect(sent[4]?.dryRun).toBe(true)
      expect(sent[0]?.media).toMatchObject({ kind: 'image', mimeType: 'image/gif' })
      expect(sent[3]?.media).toMatchObject({ kind: 'video', cleanup: true })
      if (sent[3]?.media?.filePath) fs.rmSync(sent[3].media.filePath, { force: true })
    } finally {
      await ob.stop()
      await wh.stop()
      fs.rmSync(tmpDir, { recursive: true, force: true })
      store.close()
    }
  })
})
