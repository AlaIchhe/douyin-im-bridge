import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import WebSocket, { WebSocketServer } from 'ws'
import type { OneBot11AdapterConfig } from '../config.js'
import {
  decodeOutboundFile,
  downloadExternalFile,
  downloadExternalImage,
  downloadExternalVideo,
  validateOutboundImageBuffer,
  writeValidatedOutboundVideoBuffer,
} from '../core/share-media.js'
import type { FetchLike, InboundEvent, OutboundMedia, SystemAlert } from '../types.js'
import { BaseAdapter, type BaseAdapterOptions, formatOutboundConfirmation, isBilibiliVideoLinkText } from './base.js'

const ONEBOT_MAX_BASE64_MEDIA_BYTES = 25 * 1024 * 1024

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
  data?: { message_id?: string | number; url?: string; file?: string; file_name?: string }
}

function unescapeCqParam(value: string): string {
  return value.replaceAll('&amp;', '&').replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&#44;', ',')
}

interface OneBotMedia {
  kind: OutboundMedia['kind']
  source: string
  name?: string
  isFileId?: boolean
}

function extractOneBotMedia(message: string | OneBotSegment[] | undefined, rawMessage = ''): OneBotMedia[] {
  const items: OneBotMedia[] = []
  if (Array.isArray(message)) {
    for (const seg of message) {
      if (seg.type !== 'image' && seg.type !== 'video' && seg.type !== 'file') continue
      const url = typeof seg.data?.url === 'string' ? seg.data.url.trim() : ''
      const file = typeof seg.data?.file === 'string' ? seg.data.file.trim() : ''
      const fileId = seg.type === 'file' ? String(seg.data?.file_id ?? '').trim() : ''
      const isSource = /^(?:https?|base64):\/\//i.test(file)
      const chosen = url || (isSource ? file : fileId || file)
      if (!chosen && seg.type !== 'file') continue
      items.push({
        kind: seg.type,
        name: String(seg.data?.name || seg.data?.file_name || (!isSource && file !== fileId ? file : '')),
        source: chosen,
        isFileId: !url && !isSource,
      })
    }
    return items
  }
  const src = typeof message === 'string' && message ? message : rawMessage
  const cqRe = /\[CQ:(image|video|file),([^\]]+)\]/g
  for (const match of src.matchAll(cqRe)) {
    const kind = match[1]!
    const params = match[2] || ''
    const kv = new Map<string, string>()
    for (const part of params.split(',')) {
      const eq = part.indexOf('=')
      if (eq > 0) {
        kv.set(part.slice(0, eq).trim(), unescapeCqParam(part.slice(eq + 1).trim()))
      }
    }
    items.push(...extractOneBotMedia([{ type: kind, data: Object.fromEntries(kv) }]))
  }
  return items
}

/**
 * Dual-mode OneBot v11 Adapter:
 * - mode="bridge-client": Connects to NapCat / Lagrange / LLOneBot WS
 * - mode="onebot-server": Exposes Douyin IM directly as an OneBot v11 WS Server for Koishi / NoneBot2 / AstrBot
 */
export class OneBot11Adapter extends BaseAdapter<OneBot11AdapterConfig> {
  private readonly fetchImpl: FetchLike
  private ws: WebSocket | null = null
  private wss: WebSocketServer | null = null
  private readonly serverClients = new Set<WebSocket>()
  private readonly pending = new Map<string, { resolve: (data: OneBotEvent) => void }>()
  private reconnectTimer: NodeJS.Timeout | null = null
  private stopped = false
  boundPort = 0

  constructor(opts: Omit<BaseAdapterOptions<OneBot11AdapterConfig>, 'name'> & { fetchImpl?: FetchLike }) {
    super({ ...opts, name: 'onebot11' })
    this.fetchImpl = opts.fetchImpl || fetch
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

  async #resolveOneBotOutboundMedia(item: OneBotMedia): Promise<OutboundMedia> {
    let source = item.source.trim()
    let name = item.name
    if (item.kind === 'file' && item.isFileId) {
      if (!source || this.ws?.readyState !== 1) throw new Error('请提供文件下载地址或 Base64 数据')
      const info = await this.#callOneBotAction('get_file', { file_id: source })
      source = info.data?.url?.trim() || ''
      if (!source) throw new Error('OneBot 未提供文件下载地址')
      name ||= info.data?.file_name
    }
    if (item.isFileId && item.kind === 'image' && this.ws?.readyState === 1) {
      try {
        const info = await this.#callOneBotAction('get_image', { file: source })
        if (typeof info?.data?.url === 'string' && info.data.url.trim()) {
          source = info.data.url.trim()
        }
      } catch {
        // Fall through to validation error if source is not downloadable.
      }
    }
    if (source.startsWith('base64://')) {
      if (item.kind === 'file') return decodeOutboundFile(source.slice('base64://'.length), name)
      const buf = Buffer.from(source.slice('base64://'.length), 'base64')
      if (item.kind === 'image') {
        const img = validateOutboundImageBuffer(buf, 'ob-img')
        return { kind: 'image', buffer: img.buffer, mimeType: img.mimeType, fileName: img.name }
      }
      const video = await writeValidatedOutboundVideoBuffer(
        buf,
        path.join(this.rootConfig.dataDir || './data', 'onebot-media'),
        'ob-video',
      )
      return { kind: 'video', filePath: video.path, cleanup: true }
    }
    if (/^http:\/\//i.test(source)) {
      source = source.replace(/^http:\/\//i, 'https://')
    }
    if (item.kind === 'file') return downloadExternalFile(source, name, { fetchImpl: this.fetchImpl })
    if (item.kind === 'image') {
      const img = await downloadExternalImage(source, { fetchImpl: this.fetchImpl, prefix: 'ob-img' })
      return { kind: 'image', buffer: img.buffer, mimeType: img.mimeType, fileName: img.name }
    }
    const video = await downloadExternalVideo(source, path.join(this.rootConfig.dataDir || './data', 'onebot-media'), {
      fetchImpl: this.fetchImpl,
      prefix: 'ob-video',
    })
    return { kind: 'video', filePath: video.path, cleanup: true }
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
      }
      text = rawMsg.replace(/\[CQ:[^\]]+\]/g, '').trim()
    }

    const contextId = evt.message_type === 'group' && evt.group_id ? `group:${evt.group_id}` : `user:${senderId}`
    const mediaItems = extractOneBotMedia(evt.message, rawMsg)
    if (mediaItems.length > 0) {
      if (text.startsWith('/')) {
        await this.#sendBackOneBot(evt, '未发送：请将指令和媒体分开发送。')
        return
      }
      if (mediaItems.length > 1) {
        await this.#sendBackOneBot(evt, `未发送：请每次只发送一个附件（当前收到 ${mediaItems.length} 个）。`)
        return
      }
      const target = this.resolveTargetForExternal({ replyToExternalId: replyId, contextId })
      if (!target) {
        await this.#sendBackOneBot(evt, '未找到对应好友，请先 /chat <好友> 或引用好友消息后再发送媒体。')
        return
      }
      const item = mediaItems[0]!
      if (item.kind === 'video') {
        await this.#sendBackOneBot(evt, '🎬 收到视频，正在下载并上传，请稍候…').catch(() => {})
      }
      try {
        const media = await this.#resolveOneBotOutboundMedia(item)
        const res = await this.bus.enqueueOutbound({
          uid: target.uid,
          conversationId: target.conversationId,
          text: '',
          media,
          source: this.name,
        })
        const note = text ? '（附带文字未随媒体发送）' : ''
        await this.#sendBackOneBot(evt, `${formatOutboundConfirmation(res)}${note}`)
      } catch (err) {
        await this.#sendBackOneBot(evt, `❌ 抖音发送失败：${err instanceof Error ? err.message : String(err)}`)
      }
      return
    }

    if (!text) return
    if (isBilibiliVideoLinkText(text)) {
      await this.#sendBackOneBot(evt, '🎬 收到 B 站视频链接，正在下载并上传，请稍候…').catch(() => {})
    }

    try {
      const reply = await this.handleExternalText({ text, replyToExternalId: replyId, contextId })
      if (typeof reply === 'string') {
        await this.#sendBackOneBot(evt, reply)
      } else if (reply?.sent) {
        await this.#sendBackOneBot(evt, formatOutboundConfirmation(reply.result))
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
            const mediaItems = extractOneBotMedia(
              msgField as string | OneBotSegment[] | undefined,
              typeof msgField === 'string' ? msgField : '',
            )
            if (mediaItems.length > 0) {
              if (mediaItems.length > 1) {
                respond(false, null, 'only one media attachment per message is supported')
                return
              }
              const media = await this.#resolveOneBotOutboundMedia(mediaItems[0]!)
              const res = await this.bus.enqueueOutbound({
                uid: String(p.user_id),
                text: '',
                media,
                source: 'onebot11-server',
              })
              respond(true, { message_id: res.serverMessageId })
              return
            }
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
      const mediaSegments: OneBotSegment[] = []
      if (this.config.shareMediaAutoSend) {
        const items = await this.resolveInboundMedia(event, this.fetchImpl)
        for (const item of items) {
          const bytes = item.buffer ?? (item.path ? fs.readFileSync(item.path) : null)
          if (!bytes || bytes.length === 0 || bytes.length > ONEBOT_MAX_BASE64_MEDIA_BYTES) continue
          mediaSegments.push({
            type: item.kind === 'video' ? 'video' : 'image',
            data: { file: `base64://${bytes.toString('base64')}` },
          })
        }
      }
      const obEvent = {
        time: Math.floor((event.timestamp || Date.now()) / 1000),
        self_id: Number(event.ownerUid || 0),
        post_type: 'message',
        message_type: 'private',
        sub_type: 'friend',
        message_id: event.msgId,
        user_id: event.senderUid,
        message:
          mediaSegments.length > 0 ? [{ type: 'text', data: { text: event.text } }, ...mediaSegments] : event.text,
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
    if (!this.config.shareMediaAutoSend) return
    const mediaItems = await this.resolveInboundMedia(event, this.fetchImpl)
    for (const item of mediaItems) {
      try {
        const bytes = item.buffer ?? (item.path ? fs.readFileSync(item.path) : null)
        if (!bytes || bytes.length === 0) continue
        if (bytes.length > ONEBOT_MAX_BASE64_MEDIA_BYTES) {
          this.log(`[adapter:onebot11] media too large (${bytes.length}B), skipping upload`)
          continue
        }
        const seg: OneBotSegment = {
          type: item.kind === 'video' ? 'video' : 'image',
          data: { file: `base64://${bytes.toString('base64')}` },
        }
        const mediaRes = await this.#callOneBotAction(isGroup ? 'send_group_msg' : 'send_private_msg', {
          [isGroup ? 'group_id' : 'user_id']: Number(targetId),
          message: [seg],
        })
        const mediaMsgId = mediaRes?.data?.message_id
        if (mediaMsgId != null) {
          this.store.saveMessageLink(this.name, String(mediaMsgId), event.senderUid, event.conversationId)
        }
      } catch (err) {
        this.log(
          `[adapter:onebot11] inbound media send failed (${item.kind}): ${err instanceof Error ? err.message : String(err)}`,
        )
      }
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
