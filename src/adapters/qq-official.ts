import http, { type Server } from 'node:http'
import type { QqOfficialAdapterConfig } from '../config.js'
import type { FetchLike, InboundEvent, SystemAlert } from '../types.js'
import { BaseAdapter, type BaseAdapterOptions } from './base.js'

export interface QqC2CEvent {
  id?: string
  author?: { user_openid?: string }
  content?: string
}

/**
 * Bidirectional QQ Official Bot Adapter (bots.qq.com AppAccessToken + C2C Private API).
 */
export class QqOfficialAdapter extends BaseAdapter<QqOfficialAdapterConfig> {
  private readonly fetchImpl: FetchLike
  private token = ''
  private expiry = 0
  private server: Server | null = null
  boundPort = 0

  constructor(opts: Omit<BaseAdapterOptions<QqOfficialAdapterConfig>, 'name'> & { fetchImpl?: FetchLike }) {
    super({ ...opts, name: 'qqOfficial' })
    this.fetchImpl = opts.fetchImpl || fetch
  }

  async #getAccessToken(): Promise<string> {
    if (this.token && Date.now() < this.expiry) return this.token
    const r = await this.fetchImpl('https://bots.qq.com/app/getAppAccessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: this.config.appId, clientSecret: this.config.secret }),
      signal: AbortSignal.timeout(12000),
    })
    const data = (await r.json()) as { access_token?: string; expires_in?: number }
    if (!r.ok || !data.access_token) {
      throw new Error(`QQ token failed: ${r.status}`)
    }
    this.token = data.access_token
    this.expiry = Date.now() + (Number(data.expires_in || 600) - 60) * 1000
    return this.token
  }

  async sendC2C(openid: string, content: string, msgId?: string): Promise<{ id?: string }> {
    const token = await this.#getAccessToken()
    const payload: Record<string, unknown> = { msg_type: 0, content }
    if (msgId) payload.msg_id = msgId
    const r = await this.fetchImpl(`https://api.sgroup.qq.com/v2/users/${encodeURIComponent(openid)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `QQBot ${token}`,
        'X-Union-Appid': String(this.config.appId),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000),
    })
    const data = (await r.json()) as { id?: string }
    if (!r.ok || !data.id) {
      throw new Error(`QQ sendC2C failed: ${r.status}`)
    }
    return data
  }

  override async start(): Promise<void> {
    if (!this.config.appId || !this.config.secret || !this.config.openid) {
      throw new Error('qqOfficial.appId, secret, and openid are required')
    }
    await super.start()

    const host = this.config.callbackHost || '127.0.0.1'
    const port = Number(this.config.callbackPort ?? 0)
    if (port > 0) {
      this.server = http.createServer(async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405).end()
          return
        }
        const chunks: Buffer[] = []
        for await (const c of req) chunks.push(Buffer.from(c))
        let body: { t?: string; d?: QqC2CEvent }
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof body
        } catch {
          res.writeHead(400).end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ op: 12 }))
        if (body.t === 'C2C_MESSAGE_CREATE' && body.d) {
          this.handleC2CEvent(body.d).catch((err: unknown) => {
            this.log(`[adapter:qqOfficial] c2c error: ${err instanceof Error ? err.message : String(err)}`)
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
      this.log(`[adapter:qqOfficial] callback listening on http://${host}:${this.boundPort}`)
    }
  }

  async handleC2CEvent(evt: QqC2CEvent): Promise<void> {
    const sender = evt.author?.user_openid || ''
    if (this.config.openid && sender !== this.config.openid) return
    const text = String(evt.content || '').trim()
    if (!text) return
    try {
      const reply = await this.handleExternalText({ text, contextId: sender || 'default' })
      if (typeof reply === 'string') {
        await this.sendC2C(sender, reply, evt.id)
      } else if (reply?.sent) {
        await this.sendC2C(sender, `✅ 已回复 ${reply.result.nickname}`, evt.id)
      }
    } catch (err) {
      await this.sendC2C(sender, `❌ 发送失败：${err instanceof Error ? err.message : String(err)}`, evt.id)
    }
  }

  override async onInbound(event: InboundEvent): Promise<void> {
    const sent = await this.sendC2C(this.config.openid, this.formatInboundText(event))
    if (sent?.id) {
      this.store.saveMessageLink(this.name, String(sent.id), event.senderUid, event.conversationId)
    }
  }

  override async onAlert(alert: SystemAlert): Promise<void> {
    await this.sendC2C(this.config.openid, `⚠️ [抖音网关告警] ${alert.message}`)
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
