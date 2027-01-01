import fs from 'node:fs'
import path from 'node:path'
import WebSocket from 'ws'
import type { DiscordAdapterConfig } from '../config.js'
import { downloadExternalFile, downloadExternalImage, downloadExternalVideo } from '../core/share-media.js'
import type { FetchLike, InboundEvent, OutboundMedia, SystemAlert } from '../types.js'
import { BaseAdapter, type BaseAdapterOptions, formatOutboundConfirmation, isBilibiliVideoLinkText } from './base.js'

const DISCORD_API = 'https://discord.com/api/v10'
const DISCORD_GATEWAY = 'wss://gateway.discord.gg/?v=10&encoding=json'
const MIN_HEARTBEAT_MS = 5_000
const MAX_HEARTBEAT_MS = 300_000
const DEFAULT_HEARTBEAT_MS = 41_250
const DISCORD_MAX_UPLOAD_BYTES = 25 * 1024 * 1024

function isAllowedDiscordAttachmentUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return (
      u.protocol === 'https:' &&
      !u.port &&
      !u.username &&
      !u.password &&
      (u.hostname === 'cdn.discordapp.com' || u.hostname === 'media.discordapp.net')
    )
  } catch {
    return false
  }
}

export interface DiscordAttachment {
  id?: string
  url?: string
  content_type?: string
  filename?: string
  size?: number
}

export interface DiscordMessage {
  id: string
  channel_id: string
  author?: { id?: string; bot?: boolean }
  content?: string
  attachments?: DiscordAttachment[]
  message_reference?: { message_id?: string }
}

/**
 * Bidirectional Discord Bot Adapter (REST + Gateway WS v10 via `ws`).
 */
export class DiscordAdapter extends BaseAdapter<DiscordAdapterConfig> {
  private readonly fetchImpl: FetchLike
  private ws: WebSocket | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private seq: number | null = null
  private stopped = false

  constructor(opts: Omit<BaseAdapterOptions<DiscordAdapterConfig>, 'name'> & { fetchImpl?: FetchLike }) {
    super({ ...opts, name: 'discord' })
    this.fetchImpl = opts.fetchImpl || fetch
  }

  async apiCall<T = Record<string, unknown>>(
    method: string,
    endpoint: string,
    body: Record<string, unknown> | null = null,
  ): Promise<T> {
    const r = await this.fetchImpl(`${DISCORD_API}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bot ${this.config.botToken}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    })
    const text = await r.text()
    const data = (text ? JSON.parse(text) : {}) as T & { message?: string }
    if (!r.ok) {
      throw new Error(`Discord ${method} ${endpoint} failed (${r.status}): ${data.message || text.slice(0, 120)}`)
    }
    return data
  }

  async #apiUpload<T = Record<string, unknown>>(
    endpoint: string,
    bytes: Buffer,
    fileName: string,
    mime: string,
    content = '',
  ): Promise<T> {
    const form = new FormData()
    if (content) form.append('payload_json', JSON.stringify({ content }))
    form.append('files[0]', new Blob([new Uint8Array(bytes)], { type: mime }), fileName)
    const r = await this.fetchImpl(`${DISCORD_API}${endpoint}`, {
      method: 'POST',
      headers: { Authorization: `Bot ${this.config.botToken}` },
      body: form,
      signal: AbortSignal.timeout(90_000),
    })
    const text = await r.text()
    const data = (text ? JSON.parse(text) : {}) as T & { message?: string }
    if (!r.ok) {
      throw new Error(`Discord upload ${endpoint} failed (${r.status}): ${data.message || text.slice(0, 120)}`)
    }
    return data
  }

  override async start(): Promise<void> {
    if (!this.config.botToken) throw new Error('discord.botToken is required')
    await super.start()
    this.stopped = false
    this.#connectGateway()
  }

  #connectGateway(): void {
    if (this.stopped) return
    const ws = new WebSocket(this.config.gatewayUrl || DISCORD_GATEWAY)
    this.ws = ws

    ws.on('message', async (raw) => {
      let pkt: { op?: number; s?: number | null; t?: string; d?: Record<string, unknown> }
      try {
        pkt = JSON.parse(raw.toString('utf8')) as typeof pkt
      } catch {
        return
      }
      if (pkt.s != null) this.seq = pkt.s

      if (pkt.op === 10) {
        const rawInterval = Number(pkt.d?.heartbeat_interval)
        const interval =
          Number.isFinite(rawInterval) && rawInterval >= MIN_HEARTBEAT_MS && rawInterval <= MAX_HEARTBEAT_MS
            ? Math.trunc(rawInterval)
            : DEFAULT_HEARTBEAT_MS
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
        this.heartbeatTimer = setInterval(() => {
          if (ws.readyState === 1) ws.send(JSON.stringify({ op: 1, d: this.seq }))
        }, interval)
        ws.send(
          JSON.stringify({
            op: 2,
            d: {
              token: this.config.botToken,
              intents: (1 << 9) | (1 << 12) | (1 << 15),
              properties: { os: process.platform, browser: 'douyin-im-bridge', device: 'douyin-im-bridge' },
            },
          }),
        )
      } else if (pkt.op === 0 && pkt.t === 'READY') {
        const user = pkt.d?.user as { username?: string } | undefined
        this.log(`[adapter:discord] gateway ready as ${user?.username || 'bot'}`)
      } else if (pkt.op === 0 && pkt.t === 'MESSAGE_CREATE' && pkt.d) {
        await this.handleDiscordMessage(pkt.d as unknown as DiscordMessage)
      }
    })

    ws.on('close', () => {
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this.#connectGateway(), 5000)
      }
    })

    ws.on('error', (err) => {
      this.log(`[adapter:discord] ws error: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  async handleDiscordMessage(msg: DiscordMessage): Promise<void> {
    if (!msg || msg.author?.bot) return
    if (!this.isAllowedUser(msg.author?.id, this.config.allowedUserIds)) return

    const channelId = String(msg.channel_id)
    const isThreadMapped = Boolean(this.store.getUidByTopic(this.name, channelId))
    if (this.config.channelId && channelId !== String(this.config.channelId) && !isThreadMapped) {
      return
    }

    const replyId = msg.message_reference?.message_id ? String(msg.message_reference.message_id) : null
    const topicId = isThreadMapped ? channelId : null
    const text = String(msg.content || '').trim()

    if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
      const isVideoAtt = (a: DiscordAttachment) => {
        const ct = String(a.content_type || '')
        const name = String(a.filename || '')
        return /^video\//i.test(ct) || /\.(?:mp4|mov|m4v)$/i.test(name)
      }
      const isImageAtt = (a: DiscordAttachment) => {
        const ct = String(a.content_type || '')
        const name = String(a.filename || '')
        return !isVideoAtt(a) && (/^image\//i.test(ct) || /\.(?:png|jpe?g|gif|webp)$/i.test(name))
      }
      const mediaAtts = msg.attachments
      if (text.startsWith('/')) {
        await this.apiCall('POST', `/channels/${channelId}/messages`, {
          content: '未发送：请将指令和媒体分开发送。',
          message_reference: { message_id: msg.id },
        })
        return
      }
      if (mediaAtts.length > 1) {
        await this.apiCall('POST', `/channels/${channelId}/messages`, {
          content: `未发送：请每次只发送一个附件（当前收到 ${mediaAtts.length} 个附件）。`,
          message_reference: { message_id: msg.id },
        })
        return
      }
      const target = this.resolveTargetForExternal({ replyToExternalId: replyId, topicId, contextId: channelId })
      if (!target) {
        await this.apiCall('POST', `/channels/${channelId}/messages`, {
          content: '未找到对应好友，请先 /chat <好友> 或在好友线程/引用回复中发送媒体。',
          message_reference: { message_id: msg.id },
        })
        return
      }
      const att = mediaAtts[0]!
      const isVideo = isVideoAtt(att)
      if (isVideo) {
        await this.apiCall('POST', `/channels/${channelId}/messages`, {
          content: '🎬 收到视频，正在下载并上传，请稍候…',
          message_reference: { message_id: msg.id },
        }).catch(() => {})
      }
      try {
        let media: OutboundMedia
        if (!att.url?.trim()) throw new Error('Discord 未提供附件下载地址')
        if (!isVideo && !isImageAtt(att)) {
          media = await downloadExternalFile(att.url.trim(), att.filename, {
            fetchImpl: this.fetchImpl,
            allowedUrl: isAllowedDiscordAttachmentUrl,
          })
        } else if (isVideo) {
          const video = await downloadExternalVideo(
            att.url.trim(),
            path.join(this.rootConfig.dataDir || './data', 'discord-media'),
            {
              fetchImpl: this.fetchImpl,
              allowedUrl: isAllowedDiscordAttachmentUrl,
              prefix: 'discord-video',
            },
          )
          media = { kind: 'video', filePath: video.path, cleanup: true }
        } else {
          const img = await downloadExternalImage(att.url.trim(), {
            fetchImpl: this.fetchImpl,
            allowedUrl: isAllowedDiscordAttachmentUrl,
            prefix: 'discord-img',
          })
          media = { kind: 'image', buffer: img.buffer, mimeType: img.mimeType, fileName: img.name }
        }
        const res = await this.bus.enqueueOutbound({
          uid: target.uid,
          conversationId: target.conversationId,
          text: '',
          media,
          source: this.name,
        })
        if (!isThreadMapped || text) {
          const note = text ? '（附带文字未随媒体发送）' : ''
          await this.apiCall('POST', `/channels/${channelId}/messages`, {
            content: `${formatOutboundConfirmation(res)}${note}`,
            message_reference: { message_id: msg.id },
          })
        }
      } catch (err) {
        await this.apiCall('POST', `/channels/${channelId}/messages`, {
          content: `❌ 发送失败：${err instanceof Error ? err.message : String(err)}`,
          message_reference: { message_id: msg.id },
        })
      }
      return
    }

    if (!text) return
    if (isBilibiliVideoLinkText(text)) {
      await this.apiCall('POST', `/channels/${channelId}/messages`, {
        content: '🎬 收到 B 站视频链接，正在下载并上传，请稍候…',
        message_reference: { message_id: msg.id },
      }).catch(() => {})
    }
    try {
      const reply = await this.handleExternalText({
        text,
        replyToExternalId: replyId,
        topicId,
        contextId: channelId,
      })
      if (typeof reply === 'string') {
        await this.apiCall('POST', `/channels/${channelId}/messages`, {
          content: reply,
          message_reference: { message_id: msg.id },
        })
      } else if (reply?.sent && !isThreadMapped) {
        await this.apiCall('POST', `/channels/${channelId}/messages`, {
          content: formatOutboundConfirmation(reply.result),
          message_reference: { message_id: msg.id },
        })
      }
    } catch (err) {
      await this.apiCall('POST', `/channels/${channelId}/messages`, {
        content: `❌ 发送失败：${err instanceof Error ? err.message : String(err)}`,
        message_reference: { message_id: msg.id },
      })
    }
  }

  async #ensureThread(event: InboundEvent): Promise<string> {
    const existing = this.store.getTopicByUid(this.name, event.senderUid)
    if (existing?.topicId) return existing.topicId
    const thread = await this.apiCall<{ id: string }>('POST', `/channels/${this.config.channelId}/threads`, {
      name: `${event.senderName}`.slice(0, 95),
      type: 11,
      auto_archive_duration: 1440,
    })
    this.store.saveTopic(this.name, event.senderUid, String(thread.id), event.senderName)
    return String(thread.id)
  }

  override async onInbound(event: InboundEvent): Promise<void> {
    if (!this.config.channelId) return
    const targetChannel = this.config.useThreads ? await this.#ensureThread(event) : this.config.channelId
    const content = this.config.useThreads ? event.text : this.formatInboundText(event)
    const sent = await this.apiCall<{ id?: string }>('POST', `/channels/${targetChannel}/messages`, { content })
    if (sent?.id) {
      this.store.saveMessageLink(this.name, String(sent.id), event.senderUid, event.conversationId)
    }
    if (!this.config.shareMediaAutoSend) return
    const mediaItems = await this.resolveInboundMedia(event, this.fetchImpl)
    for (const item of mediaItems) {
      try {
        const bytes = item.buffer ?? (item.path ? fs.readFileSync(item.path) : null)
        if (!bytes || bytes.length === 0) continue
        if (bytes.length > DISCORD_MAX_UPLOAD_BYTES) {
          this.log(`[adapter:discord] media too large (${bytes.length}B), skipping upload`)
          continue
        }
        const uploaded = await this.#apiUpload<{ id?: string }>(
          `/channels/${targetChannel}/messages`,
          bytes,
          item.fileName,
          item.mime,
        )
        if (uploaded?.id) {
          this.store.saveMessageLink(this.name, String(uploaded.id), event.senderUid, event.conversationId)
        }
      } catch (err) {
        this.log(
          `[adapter:discord] inbound media upload failed (${item.kind}): ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  override async onAlert(alert: SystemAlert): Promise<void> {
    if (!this.config.channelId) return
    await this.apiCall('POST', `/channels/${this.config.channelId}/messages`, {
      content: `⚠️ [抖音网关告警] ${alert.message}`,
    })
  }

  override async stop(): Promise<void> {
    this.stopped = true
    await super.stop()
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
  }
}
