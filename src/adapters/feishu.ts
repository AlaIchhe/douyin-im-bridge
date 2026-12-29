import http, { type Server } from 'node:http'
import type { FeishuAdapterConfig } from '../config.js'
import type { FetchLike, InboundEvent, SystemAlert } from '../types.js'
import { BaseAdapter, type BaseAdapterOptions } from './base.js'

const FEISHU_API = 'https://open.feishu.cn/open-apis'

export interface FeishuMessageEvent {
  sender?: { sender_id?: { open_id?: string } }
  message?: {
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

  async sendFeishuText(
    receiveIdType: string,
    receiveId: string,
    text: string,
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
          msg_type: 'text',
          content: JSON.stringify({ text }),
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
    if (msg?.message_type !== 'text') return
    if (!this.isAllowedUser(senderOpenId, this.config.allowedOpenIds)) return

    let text = ''
    try {
      text = (JSON.parse(msg.content || '{}') as { text?: string }).text || ''
    } catch {
      return
    }

    const parentId = msg.parent_id ? String(msg.parent_id) : null
    try {
      const reply = await this.handleExternalText({
        text,
        replyToExternalId: parentId,
        contextId: msg.chat_id || senderOpenId || 'default',
      })
      const targetType = msg.chat_id ? 'chat_id' : this.config.receiveIdType || 'open_id'
      const targetId = msg.chat_id || this.config.receiveId
      if (typeof reply === 'string' && targetId) {
        await this.sendFeishuText(targetType, targetId, reply)
      } else if (reply && typeof reply === 'object' && reply.sent && targetId) {
        await this.sendFeishuText(targetType, targetId, `✅ 已回复 ${reply.result.nickname}`)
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
    const data = await this.sendFeishuText(
      this.config.receiveIdType || 'open_id',
      this.config.receiveId,
      this.formatInboundText(event),
    )
    if (data?.message_id) {
      this.store.saveMessageLink(this.name, String(data.message_id), event.senderUid, event.conversationId)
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
