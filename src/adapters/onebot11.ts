import crypto from 'node:crypto'
import WebSocket, { WebSocketServer } from 'ws'
import type { OneBot11AdapterConfig } from '../config.js'
import type { InboundEvent, SystemAlert } from '../types.js'
import { BaseAdapter, type BaseAdapterOptions } from './base.js'

interface OneBotSegment {
  type: string
  data?: Record<string, unknown>
}

interface OneBotEvent {
  post_type?: string
  message_type?: string
  user_id?: string | number
  group_id?: string | number
  raw_message?: string
  message?: string | OneBotSegment[]
  echo?: string
  data?: { message_id?: string | number }
}

/**
 * Dual-mode OneBot v11 Adapter:
 * - mode="bridge-client": Connects to NapCat / Lagrange / LLOneBot WS
 * - mode="onebot-server": Exposes Douyin IM directly as an OneBot v11 WS Server for Koishi / NoneBot2 / AstrBot
 */
export class OneBot11Adapter extends BaseAdapter<OneBot11AdapterConfig> {
  private ws: WebSocket | null = null
  private wss: WebSocketServer | null = null
  private readonly serverClients = new Set<WebSocket>()
  private readonly pending = new Map<string, { resolve: (data: OneBotEvent) => void }>()
  private reconnectTimer: NodeJS.Timeout | null = null
  private stopped = false
  boundPort = 0

  constructor(opts: Omit<BaseAdapterOptions<OneBot11AdapterConfig>, 'name'>) {
    super({ ...opts, name: 'onebot11' })
  }

  override async start(): Promise<void> {
    await super.start()
    this.stopped = false
    if (this.config.mode === 'onebot-server') {
      await this.#startServerMode()
    } else {
      this.#connectClientMode()
    }
  }

  #connectClientMode(): void {
    if (this.stopped || !this.config.wsUrl) return
    const headers: Record<string, string> = {}
    if (this.config.accessToken) {
      headers.Authorization = `Bearer ${this.config.accessToken}`
    }
    const ws = new WebSocket(this.config.wsUrl, { headers })
    this.ws = ws

    ws.on('open', () => {
      this.log(`[adapter:onebot11] connected to ${this.config.wsUrl}`)
    })

    ws.on('message', async (raw) => {
      let data: OneBotEvent
      try {
        data = JSON.parse(raw.toString('utf8')) as OneBotEvent
      } catch {
        return
      }
      if (data.echo && this.pending.has(data.echo)) {
        const entry = this.pending.get(data.echo)
        this.pending.delete(data.echo)
        entry?.resolve(data)
        return
      }
      if (data.post_type === 'message') {
        await this.#handleOneBotIncomingMessage(data)
      }
    })

    ws.on('close', () => {
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this.#connectClientMode(), 5000)
      }
    })

    ws.on('error', (err) => {
      this.log(`[adapter:onebot11] ws error: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  #callOneBotAction(action: string, params: Record<string, unknown>): Promise<OneBotEvent> {
    return new Promise((resolve, reject) => {
      if (this.ws?.readyState !== 1) {
        reject(new Error('OneBot v11 WS not connected'))
        return
      }
      const echo = crypto.randomUUID()
      const timer = setTimeout(() => {
        this.pending.delete(echo)
        reject(new Error(`OneBot action timeout: ${action}`))
      }, 10000)
      this.pending.set(echo, {
        resolve: (res) => {
          clearTimeout(timer)
          resolve(res)
        },
      })
      this.ws.send(JSON.stringify({ action, params, echo }))
    })
  }

  async #handleOneBotIncomingMessage(evt: OneBotEvent): Promise<void> {
    const senderId = String(evt.user_id || '')
    if (!this.isAllowedUser(senderId, this.config.allowedUserIds)) return

    const targetType = this.config.targetType || 'private'
    const targetId = String(this.config.targetId || '')
    if (targetId) {
      if (targetType === 'group' && String(evt.group_id || '') !== targetId) return
      if (targetType === 'private' && senderId !== targetId) return
    }

    const rawMsg = typeof evt.raw_message === 'string' ? evt.raw_message : ''
    let replyId: string | null = null
    let text = rawMsg

    if (Array.isArray(evt.message)) {
      const replySeg = evt.message.find((s) => s.type === 'reply')
      if (replySeg?.data?.id) replyId = String(replySeg.data.id)
      text = evt.message
        .filter((s) => s.type === 'text')
        .map((s) => String(s.data?.text || ''))
        .join('')
        .trim()
    } else {
      const m = rawMsg.match(/\[CQ:reply,id=([^,\]]+)\]/)
      if (m?.[1]) {
        replyId = m[1]
        text = rawMsg.replace(/\[CQ:[^\]]+\]/g, '').trim()
      }
    }

    try {
      const contextId = evt.message_type === 'group' && evt.group_id ? `group:${evt.group_id}` : `user:${senderId}`
      const reply = await this.handleExternalText({ text, replyToExternalId: replyId, contextId })
      if (typeof reply === 'string') {
        await this.#sendBackOneBot(evt, reply)
      } else if (reply?.sent) {
        await this.#sendBackOneBot(evt, `✅ 已回复抖音好友 ${reply.result.nickname}`)
      }
    } catch (err) {
      await this.#sendBackOneBot(evt, `❌ 抖音发送失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async #sendBackOneBot(evt: OneBotEvent, text: string): Promise<void> {
    if (evt.message_type === 'group' && evt.group_id) {
      await this.#callOneBotAction('send_group_msg', { group_id: Number(evt.group_id), message: text })
    } else if (evt.user_id) {
      await this.#callOneBotAction('send_private_msg', { user_id: Number(evt.user_id), message: text })
    }
  }

  async #startServerMode(): Promise<void> {
    const host = this.config.serverHost || '127.0.0.1'
    const port = Number(this.config.serverPort ?? 18081)

    this.wss = new WebSocketServer({ host, port })
    this.wss.on('connection', (ws, req) => {
      if (this.config.accessToken) {
        const auth = req.headers.authorization || ''
        const url = new URL(req.url || '/', 'http://localhost')
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : url.searchParams.get('access_token') || ''
        if (token !== this.config.accessToken) {
          ws.close(1008, 'unauthorized')
          return
        }
      }
      this.serverClients.add(ws)
      ws.send(
        JSON.stringify({
          time: Math.floor(Date.now() / 1000),
          self_id: Number(this.gateway.ownerUid || 0),
          post_type: 'meta_event',
          meta_event_type: 'lifecycle',
          sub_type: 'connect',
        }),
      )
      ws.on('close', () => this.serverClients.delete(ws))
      ws.on('message', async (raw) => {
        let reqObj: { action?: string; params?: Record<string, unknown>; echo?: unknown }
        try {
          reqObj = JSON.parse(raw.toString('utf8')) as {
            action?: string
            params?: Record<string, unknown>
            echo?: unknown
          }
        } catch {
          return
        }
        const echo = reqObj.echo
        const respond = (ok: boolean, data: unknown, message = ''): void => {
          ws.send(
            JSON.stringify({
              status: ok ? 'ok' : 'failed',
              retcode: ok ? 0 : 1400,
              data,
              message,
              echo,
            }),
          )
        }
        try {
          if (reqObj.action === 'get_login_info') {
            respond(true, { user_id: Number(this.gateway.ownerUid || 0), nickname: 'DouyinBridge' })
            return
          }
          if (reqObj.action === 'get_friend_list') {
            respond(
              true,
              this.gateway
                .listFriends()
                .map((f) => ({ user_id: f.uid, nickname: f.nickname, remark: f.conversationId })),
            )
            return
          }
          if (reqObj.action === 'send_private_msg') {
            const p = reqObj.params || {}
            const msgField = p.message
            const text = Array.isArray(msgField)
              ? (msgField as OneBotSegment[])
                  .filter((s) => s.type === 'text')
                  .map((s) => String(s.data?.text || ''))
                  .join('')
              : String(msgField || '')
            const res = await this.bus.enqueueOutbound({ uid: String(p.user_id), text, source: 'onebot11-server' })
            respond(true, { message_id: res.serverMessageId })
            return
          }
          respond(false, null, `unsupported action: ${reqObj.action}`)
        } catch (err) {
          respond(false, null, err instanceof Error ? err.message : String(err))
        }
      })
    })

    await new Promise<void>((resolve) => this.wss!.once('listening', resolve))
    const addr = this.wss.address()
    this.boundPort = typeof addr === 'object' && addr ? addr.port : port
    this.log(`[adapter:onebot11] OneBot v11 server listening on ws://${host}:${this.boundPort}`)
  }

  override async onInbound(event: InboundEvent): Promise<void> {
    if (this.config.mode === 'onebot-server') {
      const obEvent = {
        time: Math.floor((event.timestamp || Date.now()) / 1000),
        self_id: Number(event.ownerUid || 0),
        post_type: 'message',
        message_type: 'private',
        sub_type: 'friend',
        message_id: event.msgId,
        user_id: event.senderUid,
        message: event.text,
        raw_message: event.text,
        sender: { user_id: event.senderUid, nickname: event.senderName },
      }
      const payload = JSON.stringify(obEvent)
      for (const ws of this.serverClients) {
        if (ws.readyState === 1) ws.send(payload)
      }
      return
    }

    const targetId = this.config.targetId
    if (!targetId) return
    const text = this.formatInboundText(event)
    const isGroup = this.config.targetType === 'group'
    const res = await this.#callOneBotAction(isGroup ? 'send_group_msg' : 'send_private_msg', {
      [isGroup ? 'group_id' : 'user_id']: Number(targetId),
      message: text,
    })
    const externalMsgId = res?.data?.message_id
    if (externalMsgId != null) {
      this.store.saveMessageLink(this.name, String(externalMsgId), event.senderUid, event.conversationId)
    }
  }

  override async onAlert(alert: SystemAlert): Promise<void> {
    if (this.config.mode === 'bridge-client' && this.config.targetId && this.ws?.readyState === 1) {
      const isGroup = this.config.targetType === 'group'
      await this.#callOneBotAction(isGroup ? 'send_group_msg' : 'send_private_msg', {
        [isGroup ? 'group_id' : 'user_id']: Number(this.config.targetId),
        message: `[抖音网关告警] ${alert.message}`,
      })
    }
  }

  override async stop(): Promise<void> {
    this.stopped = true
    await super.stop()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
    for (const ws of this.serverClients) {
      try {
        ws.close()
      } catch {}
    }
    this.serverClients.clear()
    if (this.wss) {
      const wss = this.wss
      this.wss = null
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  }
}
