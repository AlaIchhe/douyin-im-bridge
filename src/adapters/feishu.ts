import fs from 'node:fs'
import http, { type Server } from 'node:http'
import path from 'node:path'
import type { FeishuAdapterConfig } from '../config.js'
import { downloadExternalFile, downloadExternalImage, downloadExternalVideo } from '../core/share-media.js'
import type { FetchLike, InboundEvent, OutboundMedia, SystemAlert } from '../types.js'
import { BaseAdapter, type BaseAdapterOptions, formatOutboundConfirmation, isBilibiliVideoLinkText } from './base.js'

const FEISHU_API = 'https://open.feishu.cn/open-apis'
const FEISHU_MAX_IMAGE_BYTES = 10 * 1024 * 1024
const FEISHU_MAX_VIDEO_BYTES = 30 * 1024 * 1024

function isAllowedFeishuResourceUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && u.hostname === 'open.feishu.cn'
  } catch {
    return false
  }
}

export interface FeishuMessageEvent {
  sender?: { sender_id?: { open_id?: string } }
  message?: {
    message_id?: string
    message_type?: string
    parent_id?: string
    chat_id?: string
    content?: string
  }
}

/**
 * Bidirectional Feishu / Lark Bot Adapter.
 */
export class FeishuAdapter extends BaseAdapter<FeishuAdapterConfig> {
  private readonly fetchImpl: FetchLike
  private token = ''
  private tokenExpiry = 0
  private server: Server | null = null
  boundPort = 0

  constructor(opts: Omit<BaseAdapterOptions<FeishuAdapterConfig>, 'name'> & { fetchImpl?: FetchLike }) {
    super({ ...opts, name: 'feishu' })
    this.fetchImpl = opts.fetchImpl || fetch
  }

  async #getTenantToken(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpiry) return this.token
    const r = await this.fetchImpl(`${FEISHU_API}/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: this.config.appId, app_secret: this.config.appSecret }),
      signal: AbortSignal.timeout(12000),
    })
    const data = (await r.json()) as { code?: number; tenant_access_token?: string; expire?: number; msg?: string }
    if (!r.ok || data.code !== 0 || !data.tenant_access_token) {
      throw new Error(`Feishu token error: ${data.msg || r.status}`)
    }
    this.token = data.tenant_access_token
    this.tokenExpiry = Date.now() + Math.max(60, (data.expire || 7200) - 120) * 1000
    return this.token
  }

  async sendFeishuMessage(
    receiveIdType: string,
    receiveId: string,
    msgType: string,
    contentObj: Record<string, unknown>,
  ): Promise<{ message_id?: string } | undefined> {
    const token = await this.#getTenantToken()
    const r = await this.fetchImpl(
      `${FEISHU_API}/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          receive_id: receiveId,
          msg_type: msgType,
          content: JSON.stringify(contentObj),
        }),
        signal: AbortSignal.timeout(12000),
      },
    )
    const data = (await r.json()) as { code?: number; msg?: string; data?: { message_id?: string } }
    if (!r.ok || data.code !== 0) {
      throw new Error(`Feishu send failed: ${data.msg || r.status}`)
    }
    return data.data
  }

  async sendFeishuText(
    receiveIdType: string,
    receiveId: string,
    text: string,
  ): Promise<{ message_id?: string } | undefined> {
    return this.sendFeishuMessage(receiveIdType, receiveId, 'text', { text })
  }

  async #uploadFeishuImage(bytes: Buffer, fileName: string, mime: string): Promise<string> {
    const token = await this.#getTenantToken()
    const form = new FormData()
    form.append('image_type', 'message')
    form.append('image', new Blob([new Uint8Array(bytes)], { type: mime }), fileName)
    const r = await this.fetchImpl(`${FEISHU_API}/im/v1/images`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(60_000),
    })
    const data = (await r.json()) as { code?: number; msg?: string; data?: { image_key?: string } }
    if (!r.ok || data.code !== 0 || !data.data?.image_key) {
      throw new Error(`Feishu image upload failed: ${data.msg || r.status}`)
    }
    return data.data.image_key
  }

  async #uploadFeishuVideo(bytes: Buffer, fileName: string, mime: string): Promise<string> {
    const token = await this.#getTenantToken()
    const form = new FormData()
    form.append('file_type', 'mp4')
    form.append('file_name', fileName)
    form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), fileName)
    const r = await this.fetchImpl(`${FEISHU_API}/im/v1/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(90_000),
    })
    const data = (await r.json()) as { code?: number; msg?: string; data?: { file_key?: string } }
    if (!r.ok || data.code !== 0 || !data.data?.file_key) {
      throw new Error(`Feishu file upload failed: ${data.msg || r.status}`)
    }
    return data.data.file_key
  }

  override async start(): Promise<void> {
    if (!this.config.appId || !this.config.appSecret) {
      throw new Error('feishu.appId and feishu.appSecret are required')
    }
    await super.start()

    const host = this.config.callbackHost || '127.0.0.1'
    const port = Number(this.config.callbackPort ?? 18082)
    if (port > 0) {
      this.server = http.createServer(async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405).end()
          return
        }
        const chunks: Buffer[] = []
        for await (const c of req) chunks.push(Buffer.from(c))
        let body: {
          type?: string
          challenge?: string
          header?: { token?: string; event_type?: string }
          event?: FeishuMessageEvent
        }
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof body
        } catch {
          res.writeHead(400).end()
          return
        }

        if (body.type === 'url_verification' && body.challenge) {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ challenge: body.challenge }))
          return
        }

        if (this.config.verificationToken && body.header?.token !== this.config.verificationToken) {
          res.writeHead(403).end()
          return
        }

        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 0 }))
        if (body.header?.event_type === 'im.message.receive_v1' && body.event) {
          this.handleFeishuEvent(body.event).catch((err: unknown) => {
            this.log(`[adapter:feishu] event error: ${err instanceof Error ? err.message : String(err)}`)
          })
        }
      })

      await new Promise<void>((resolve, reject) => {
        const srv = this.server!
        srv.once('error', reject)
        srv.listen(port, host, () => {
          srv.off('error', reject)
          resolve()
        })
      })
      const addr = this.server.address()
      this.boundPort = typeof addr === 'object' && addr ? addr.port : port
      this.log(`[adapter:feishu] callback listening on http://${host}:${this.boundPort}`)
    }
  }

  async handleFeishuEvent(evt: FeishuMessageEvent): Promise<void> {
    const msg = evt?.message
    const senderOpenId = evt?.sender?.sender_id?.open_id || ''
    if (!msg?.message_type) return
    if (!this.isAllowedUser(senderOpenId, this.config.allowedOpenIds)) return

    const parentId = msg.parent_id ? String(msg.parent_id) : null
    const contextId = msg.chat_id || senderOpenId || 'default'
    const targetType = msg.chat_id ? 'chat_id' : this.config.receiveIdType || 'open_id'
    const targetId = msg.chat_id || this.config.receiveId

    if (msg.message_type === 'image' || msg.message_type === 'media' || msg.message_type === 'file') {
      let parsed: { image_key?: string; file_key?: string; file_name?: string } = {}
      try {
        parsed = JSON.parse(msg.content || '{}') as typeof parsed
      } catch {
        return
      }
      const isImage = msg.message_type === 'image'
      const fileKey = isImage ? parsed.image_key : parsed.file_key
      if (!fileKey || !msg.message_id) return
      const isVideo =
        msg.message_type === 'media' ||
        (msg.message_type === 'file' && /\.(?:mp4|mov|m4v)$/i.test(parsed.file_name || ''))
      const target = this.resolveTargetForExternal({ replyToExternalId: parentId, contextId })
      if (!target) {
        if (targetId) {
          await this.sendFeishuText(
            targetType,
            targetId,
            '未找到对应好友，请先 /chat <好友> 或引用好友消息后再发送媒体。',
          )
        }
        return
      }
      if (isVideo && targetId) {
        await this.sendFeishuText(targetType, targetId, '🎬 收到视频，正在下载并上传，请稍候…').catch(() => {})
      }
      try {
        const token = await this.#getTenantToken()
        const resType = isImage ? 'image' : 'file'
        const resourceUrl = `${FEISHU_API}/im/v1/messages/${encodeURIComponent(msg.message_id)}/resources/${encodeURIComponent(fileKey)}?type=${resType}`
        const headers = { Authorization: `Bearer ${token}` }
        let media: OutboundMedia
        if (msg.message_type === 'file' && !isVideo && !/\.(?:png|jpe?g|gif|webp)$/i.test(parsed.file_name || '')) {
          media = await downloadExternalFile(resourceUrl, parsed.file_name, {
            fetchImpl: this.fetchImpl,
            headers,
            allowedUrl: isAllowedFeishuResourceUrl,
          })
        } else if (isVideo) {
          const video = await downloadExternalVideo(
            resourceUrl,
            path.join(this.rootConfig.dataDir || './data', 'feishu-media'),
            {
              fetchImpl: this.fetchImpl,
              headers,
              allowedUrl: isAllowedFeishuResourceUrl,
              prefix: 'feishu-video',
            },
          )
          media = { kind: 'video', filePath: video.path, cleanup: true }
        } else {
          const img = await downloadExternalImage(resourceUrl, {
            fetchImpl: this.fetchImpl,
            headers,
            allowedUrl: isAllowedFeishuResourceUrl,
            prefix: 'feishu-img',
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
        if (targetId) {
          await this.sendFeishuText(targetType, targetId, formatOutboundConfirmation(res))
        }
      } catch (err) {
        if (targetId) {
          await this.sendFeishuText(
            targetType,
            targetId,
            `❌ 发送失败：${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
      return
    }

    if (msg.message_type !== 'text') return

    let text = ''
    try {
      text = (JSON.parse(msg.content || '{}') as { text?: string }).text || ''
    } catch {
      return
    }

    if (isBilibiliVideoLinkText(text) && targetId) {
      await this.sendFeishuText(targetType, targetId, '🎬 收到 B 站视频链接，正在下载并上传，请稍候…').catch(() => {})
    }
    try {
      const reply = await this.handleExternalText({
        text,
        replyToExternalId: parentId,
        contextId,
      })
      if (typeof reply === 'string' && targetId) {
        await this.sendFeishuText(targetType, targetId, reply)
      } else if (reply && typeof reply === 'object' && reply.sent && targetId) {
        await this.sendFeishuText(targetType, targetId, formatOutboundConfirmation(reply.result))
      }
    } catch (err) {
      if (this.config.receiveId) {
        await this.sendFeishuText(
          this.config.receiveIdType || 'open_id',
          this.config.receiveId,
          `❌ 发送失败：${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  override async onInbound(event: InboundEvent): Promise<void> {
    if (!this.config.receiveId) return
    const receiveIdType = this.config.receiveIdType || 'open_id'
    const data = await this.sendFeishuText(receiveIdType, this.config.receiveId, this.formatInboundText(event))
    if (data?.message_id) {
      this.store.saveMessageLink(this.name, String(data.message_id), event.senderUid, event.conversationId)
    }
    if (!this.config.shareMediaAutoSend) return
    const mediaItems = await this.resolveInboundMedia(event, this.fetchImpl)
    for (const item of mediaItems) {
      try {
        const bytes = item.buffer ?? (item.path ? fs.readFileSync(item.path) : null)
        if (!bytes || bytes.length === 0) continue
        if (item.kind === 'video') {
          if (bytes.length > FEISHU_MAX_VIDEO_BYTES) {
            this.log(`[adapter:feishu] video too large (${bytes.length}B), skipping upload`)
            continue
          }
          const fileKey = await this.#uploadFeishuVideo(bytes, item.fileName, item.mime)
          const sent = await this.sendFeishuMessage(receiveIdType, this.config.receiveId, 'media', {
            file_key: fileKey,
          })
          if (sent?.message_id) {
            this.store.saveMessageLink(this.name, String(sent.message_id), event.senderUid, event.conversationId)
          }
        } else if (item.kind === 'image') {
          if (bytes.length > FEISHU_MAX_IMAGE_BYTES) {
            this.log(`[adapter:feishu] image too large (${bytes.length}B), skipping upload`)
            continue
          }
          const imageKey = await this.#uploadFeishuImage(bytes, item.fileName, item.mime)
          const sent = await this.sendFeishuMessage(receiveIdType, this.config.receiveId, 'image', {
            image_key: imageKey,
          })
          if (sent?.message_id) {
            this.store.saveMessageLink(this.name, String(sent.message_id), event.senderUid, event.conversationId)
          }
        }
      } catch (err) {
        this.log(
          `[adapter:feishu] inbound media upload failed (${item.kind}): ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  override async onAlert(alert: SystemAlert): Promise<void> {
    if (!this.config.receiveId) return
    await this.sendFeishuText(
      this.config.receiveIdType || 'open_id',
      this.config.receiveId,
      `⚠️ [抖音网关告警] ${alert.message}`,
    )
  }

  override async stop(): Promise<void> {
    await super.stop()
    if (this.server) {
      const srv = this.server
      this.server = null
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  }
}
