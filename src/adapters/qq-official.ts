import fs from 'node:fs'
import http, { type Server } from 'node:http'
import path from 'node:path'
import {
  ApiClient,
  ChunkedMediaApi,
  LARGE_FILE_THRESHOLD,
  MediaFileType,
  TokenManager,
} from '@tencent-connect/qqbot-nodejs/protocol'
import WebSocket, { type RawData } from 'ws'
import type { QqOfficialAdapterConfig } from '../config.js'
import { downloadCommentImage, downloadSticker } from '../core/share-media.js'
import type { DownloadedShareMedia, FetchLike, InboundEvent, SystemAlert } from '../types.js'
import { BaseAdapter, type BaseAdapterOptions } from './base.js'

const QQ_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
const QQ_API_BASE = 'https://api.sgroup.qq.com'
const DEFAULT_INTENTS = 1 << 25 // GROUP_AND_C2C
const MIN_HEARTBEAT_MS = 5_000
const MAX_HEARTBEAT_MS = 300_000
const DEFAULT_HEARTBEAT_MS = 41_250
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const
const PASSIVE_REPLY_TTL_MS = 270_000 // 4.5 min (QQ C2C passive reply window is 5 min)
const PASSIVE_REPLY_MAX_SEQ = 5
const MAX_TRACKED_MSG_SEQS = 200
const QQ_MEDIA_UPLOAD_TIMEOUT_MS = 120_000
const QQ_MEDIA_MAX_BYTES: Record<QqMediaKind, number> = {
  image: 28 * 1024 * 1024,
  video: 95 * 1024 * 1024,
  file: 95 * 1024 * 1024,
}

type QqMediaKind = 'video' | 'image' | 'file'
const QQ_MEDIA_FILE_TYPES: Record<QqMediaKind, MediaFileType> = {
  image: MediaFileType.IMAGE,
  video: MediaFileType.VIDEO,
  file: MediaFileType.FILE,
}

const GatewayOp = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const

const FATAL_SESSION_CLOSE_CODES = new Set([4004, 4006, 4007, 4009])

export interface QqC2CEvent {
  id?: string
  author?: { id?: string; user_openid?: string }
  attachments?: { url?: string; content_type?: string; filename?: string }[]
  content?: string
  message_reference?: { message_id?: string }
}

interface QqGatewayPacket {
  op?: number
  s?: number | null
  t?: string
  d?: unknown
}

interface PassiveReplySlot {
  msgId: string
  receivedAt: number
  usedCount: number
}

function decodeWsData(raw: RawData): string {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf8')
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8')
  return Buffer.from(raw).toString('utf8')
}

/**
 * Bidirectional QQ Official Bot Adapter
 * (bots.qq.com AppAccessToken + Official WebSocket Gateway + C2C Private API + optional HTTP callback).
 */
export class QqOfficialAdapter extends BaseAdapter<QqOfficialAdapterConfig> {
  private readonly fetchImpl: FetchLike
  private token = ''
  private expiry = 0
  private server: Server | null = null
  private ws: WebSocket | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private awaitingHeartbeatAck = false
  private sessionId: string | null = null
  private seq: number | null = null
  private reconnectAttempt = 0
  private shouldRefreshToken = false
  private connecting = false
  private stopped = false
  private chunkedMediaApi: ChunkedMediaApi | null = null
  private readonly msgSeqMap = new Map<string, number>()
  private readonly lastInboundByOpenid = new Map<string, PassiveReplySlot>()
  private pendingMedia?: {
    kind: QqMediaKind
    fileName?: string
    code: string
    uid: string
    conversationId?: string
    url: string
    expires: number
    focus: string | null
  }
  boundPort = 0

  constructor(opts: Omit<BaseAdapterOptions<QqOfficialAdapterConfig>, 'name'> & { fetchImpl?: FetchLike }) {
    super({ ...opts, name: 'qqOfficial' })
    this.fetchImpl = opts.fetchImpl || fetch
  }

  async #getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.token && Date.now() < this.expiry) return this.token
    const r = await this.fetchImpl(QQ_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: this.config.appId, clientSecret: this.config.secret }),
      signal: AbortSignal.timeout(12_000),
    })
    const data = (await r.json()) as { access_token?: string; expires_in?: number | string }
    if (!r.ok || !data.access_token) {
      throw new Error(`QQ token failed: ${r.status}`)
    }
    this.token = data.access_token
    const ttlSec = Math.max(30, Number(data.expires_in || 600) - 60)
    this.expiry = Date.now() + ttlSec * 1000
    return this.token
  }

  async #getGatewayUrl(token: string): Promise<string> {
    if (this.config.gatewayUrl) return this.config.gatewayUrl
    const r = await this.fetchImpl(`${QQ_API_BASE}/gateway`, {
      method: 'GET',
      headers: {
        Authorization: `QQBot ${token}`,
        'X-Union-Appid': String(this.config.appId),
      },
      signal: AbortSignal.timeout(12_000),
    })
    const data = (await r.json()) as { url?: string; message?: string }
    if (!r.ok || !data.url) {
      throw new Error(`QQ getGateway failed: ${r.status}${data.message ? ` (${data.message})` : ''}`)
    }
    return data.url
  }

  #nextMsgSeq(msgId: string): number {
    const next = (this.msgSeqMap.get(msgId) ?? 0) + 1
    if (this.msgSeqMap.size >= MAX_TRACKED_MSG_SEQS && !this.msgSeqMap.has(msgId)) {
      const oldest = this.msgSeqMap.keys().next().value
      if (oldest) this.msgSeqMap.delete(oldest)
    }
    this.msgSeqMap.set(msgId, next)
    return next
  }

  #recordInboundSlot(openid: string, msgId: string): void {
    this.lastInboundByOpenid.set(openid, {
      msgId,
      receivedAt: Date.now(),
      usedCount: 0,
    })
  }

  async #postC2CPayload(
    openid: string,
    payload: Record<string, unknown>,
    msgId?: string,
    retriedAuth = false,
  ): Promise<{ id?: string }> {
    const token = await this.#getAccessToken(retriedAuth)
    const body: Record<string, unknown> = { ...payload }
    if (msgId) {
      body.msg_id = msgId
      body.msg_seq = this.#nextMsgSeq(msgId)
    }
    const r = await this.fetchImpl(`${QQ_API_BASE}/v2/users/${encodeURIComponent(openid)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `QQBot ${token}`,
        'X-Union-Appid': String(this.config.appId),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    })
    if (r.status === 401 && !retriedAuth) {
      this.token = ''
      this.expiry = 0
      return this.#postC2CPayload(openid, payload, msgId, true)
    }
    const text = await r.text()
    let data: { id?: string; code?: number; message?: string } = {}
    try {
      data = text ? (JSON.parse(text) as typeof data) : {}
    } catch {
      data = {}
    }
    if (!r.ok || !data.id) {
      const detail = data.message || (data.code != null ? `code=${data.code}` : text.slice(0, 120))
      throw new Error(`QQ sendC2C failed: ${r.status}${detail ? ` (${detail})` : ''}`)
    }
    return data
  }

  #postC2C(openid: string, content: string, msgId?: string, retriedAuth = false): Promise<{ id?: string }> {
    return this.#postC2CPayload(openid, { msg_type: 0, content }, msgId, retriedAuth)
  }

  #getChunkedMediaApi(): ChunkedMediaApi {
    if (!this.chunkedMediaApi) {
      this.chunkedMediaApi = new ChunkedMediaApi(new ApiClient(), new TokenManager())
    }
    return this.chunkedMediaApi
  }

  async sendC2C(openid: string, content: string, msgId?: string): Promise<{ id?: string }> {
    if (msgId) {
      const data = await this.#postC2C(openid, content, msgId)
      const slot = this.lastInboundByOpenid.get(openid)
      if (slot && slot.msgId === msgId) {
        slot.usedCount += 1
      }
      return data
    }

    const slot = this.lastInboundByOpenid.get(openid)
    if (slot && Date.now() - slot.receivedAt < PASSIVE_REPLY_TTL_MS && slot.usedCount < PASSIVE_REPLY_MAX_SEQ) {
      try {
        const data = await this.#postC2C(openid, content, slot.msgId)
        slot.usedCount += 1
        return data
      } catch (err) {
        this.lastInboundByOpenid.delete(openid)
        this.log(
          `[adapter:qqOfficial] passive reply slot expired/rejected, falling back to proactive push: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    return this.#postC2C(openid, content)
  }

  async #uploadC2CMedia(
    openid: string,
    fileType: number,
    fileData: string,
    fileName?: string,
    retriedAuth = false,
  ): Promise<string> {
    const token = await this.#getAccessToken(retriedAuth)
    const body: Record<string, unknown> = { file_type: fileType, srv_send_msg: false, file_data: fileData }
    if (fileType === QQ_MEDIA_FILE_TYPES.file && fileName) body.file_name = fileName
    const r = await this.fetchImpl(`${QQ_API_BASE}/v2/users/${encodeURIComponent(openid)}/files`, {
      method: 'POST',
      headers: {
        Authorization: `QQBot ${token}`,
        'X-Union-Appid': String(this.config.appId),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(QQ_MEDIA_UPLOAD_TIMEOUT_MS),
    })
    if (r.status === 401 && !retriedAuth) {
      this.token = ''
      this.expiry = 0
      return this.#uploadC2CMedia(openid, fileType, fileData, fileName, true)
    }
    const text = await r.text()
    let data: { file_info?: string; code?: number; message?: string } = {}
    try {
      data = text ? (JSON.parse(text) as typeof data) : {}
    } catch {
      data = {}
    }
    if (!r.ok || !data.file_info) {
      const detail = data.message || (data.code != null ? `code=${data.code}` : text.slice(0, 120))
      throw new Error(`QQ media upload failed: ${r.status}${detail ? ` (${detail})` : ''}`)
    }
    return data.file_info
  }

  async sendMediaC2C(
    openid: string,
    mediaPath: string | Buffer,
    mediaKind: QqMediaKind,
    opts: { msgId?: string; content?: string; fileName?: string } = {},
  ): Promise<{ id?: string; fileInfo: string }> {
    const buffer = typeof mediaPath === 'string' ? await fs.promises.readFile(mediaPath) : mediaPath
    if (buffer.length === 0) throw new Error('QQ media file is empty')
    if (buffer.length > QQ_MEDIA_MAX_BYTES[mediaKind]) {
      throw new Error(`QQ ${mediaKind} exceeds the upload size limit`)
    }
    const fileName = opts.fileName ?? (typeof mediaPath === 'string' ? path.basename(mediaPath) : 'media')
    const fileType = QQ_MEDIA_FILE_TYPES[mediaKind]
    let fileInfo: string
    if (buffer.length >= LARGE_FILE_THRESHOLD) {
      const uploaded = await this.#getChunkedMediaApi().uploadChunked({
        scope: 'c2c',
        targetId: openid,
        fileType,
        source: { kind: 'buffer', buffer, fileName },
        creds: { appId: this.config.appId, clientSecret: this.config.secret },
        fileName,
      })
      fileInfo = uploaded.file_info
    } else {
      fileInfo = await this.#uploadC2CMedia(openid, fileType, buffer.toString('base64'), fileName)
    }
    const payload: Record<string, unknown> = { msg_type: 7, media: { file_info: fileInfo } }
    if (opts.content) payload.content = opts.content

    if (opts.msgId) {
      const data = await this.#postC2CPayload(openid, payload, opts.msgId)
      const slot = this.lastInboundByOpenid.get(openid)
      if (slot && slot.msgId === opts.msgId) slot.usedCount += 1
      return { ...data, fileInfo }
    }

    const slot = this.lastInboundByOpenid.get(openid)
    if (slot && Date.now() - slot.receivedAt < PASSIVE_REPLY_TTL_MS && slot.usedCount < PASSIVE_REPLY_MAX_SEQ) {
      try {
        const data = await this.#postC2CPayload(openid, payload, slot.msgId)
        slot.usedCount += 1
        return { ...data, fileInfo }
      } catch (err) {
        this.lastInboundByOpenid.delete(openid)
        this.log(
          `[adapter:qqOfficial] passive media reply slot expired/rejected, falling back to proactive push: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    const data = await this.#postC2CPayload(openid, payload)
    return { ...data, fileInfo }
  }

  #clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    this.awaitingHeartbeatAck = false
  }

  #clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  #scheduleReconnect(delayOverrideMs?: number): void {
    if (this.stopped) return
    this.#clearReconnect()
    const idx = Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)
    const delay = delayOverrideMs ?? RECONNECT_DELAYS_MS[idx] ?? 5_000
    this.reconnectAttempt += 1
    this.log(`[adapter:qqOfficial] gateway reconnecting in ${delay}ms (attempt ${this.reconnectAttempt})`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.#connectGateway()
    }, delay)
  }

  async #connectGateway(): Promise<void> {
    if (this.stopped || this.connecting) return
    this.connecting = true
    this.#clearReconnect()
    this.#clearHeartbeat()

    try {
      const accessToken = await this.#getAccessToken(this.shouldRefreshToken)
      this.shouldRefreshToken = false
      if (this.stopped) return

      const wsUrl = await this.#getGatewayUrl(accessToken)
      if (this.stopped) return

      this.log(`[adapter:qqOfficial] connecting gateway ${wsUrl}`)
      const ws = new WebSocket(wsUrl)
      this.ws = ws

      ws.on('open', () => {
        if (ws !== this.ws) return
        this.connecting = false
      })

      ws.on('message', (raw) => {
        if (ws !== this.ws) return
        let pkt: QqGatewayPacket
        try {
          pkt = JSON.parse(decodeWsData(raw)) as QqGatewayPacket
        } catch {
          return
        }
        this.#handleGatewayPacket(ws, pkt, accessToken)
      })

      ws.on('close', (code, reasonBuf) => {
        if (ws !== this.ws) return
        this.ws = null
        this.connecting = false
        this.#clearHeartbeat()
        const reason = reasonBuf.toString('utf8')
        this.log(`[adapter:qqOfficial] gateway closed: ${code}${reason ? ` ${reason}` : ''}`)
        if (FATAL_SESSION_CLOSE_CODES.has(code)) {
          this.sessionId = null
          this.seq = null
          if (code === 4004) {
            this.token = ''
            this.expiry = 0
            this.shouldRefreshToken = true
          }
        }
        if (code === 4914 || code === 4915) {
          this.log(`[adapter:qqOfficial] gateway intents rejected (code=${code}); verify bot permissions/intents`)
        }
        if (!this.stopped) {
          this.#scheduleReconnect()
        }
      })

      ws.on('error', (err) => {
        if (ws !== this.ws) return
        this.log(`[adapter:qqOfficial] gateway ws error: ${err instanceof Error ? err.message : String(err)}`)
      })
    } catch (err) {
      this.connecting = false
      this.log(`[adapter:qqOfficial] gateway connect failed: ${err instanceof Error ? err.message : String(err)}`)
      if (!this.stopped) {
        this.#scheduleReconnect()
      }
    }
  }

  #handleGatewayPacket(ws: WebSocket, pkt: QqGatewayPacket, accessToken: string): void {
    if (typeof pkt.s === 'number') {
      this.seq = pkt.s
    }

    if (pkt.op === GatewayOp.HELLO) {
      const helloData = pkt.d as { heartbeat_interval?: number } | undefined
      const rawInterval = Number(helloData?.heartbeat_interval)
      const interval =
        Number.isFinite(rawInterval) && rawInterval >= MIN_HEARTBEAT_MS && rawInterval <= MAX_HEARTBEAT_MS
          ? Math.trunc(rawInterval)
          : DEFAULT_HEARTBEAT_MS

      this.#clearHeartbeat()
      this.heartbeatTimer = setInterval(() => {
        if (ws !== this.ws || ws.readyState !== WebSocket.OPEN) return
        if (this.awaitingHeartbeatAck) {
          this.log('[adapter:qqOfficial] gateway heartbeat ACK timeout, terminating zombie socket')
          ws.terminate()
          return
        }
        this.awaitingHeartbeatAck = true
        ws.send(JSON.stringify({ op: GatewayOp.HEARTBEAT, d: this.seq }))
      }, interval)

      if (this.sessionId && this.seq !== null) {
        ws.send(
          JSON.stringify({
            op: GatewayOp.RESUME,
            d: {
              token: `QQBot ${accessToken}`,
              session_id: this.sessionId,
              seq: this.seq,
            },
          }),
        )
      } else {
        const intents = Number.isInteger(this.config.intents) ? this.config.intents : DEFAULT_INTENTS
        ws.send(
          JSON.stringify({
            op: GatewayOp.IDENTIFY,
            d: {
              token: `QQBot ${accessToken}`,
              intents,
              shard: [0, 1],
            },
          }),
        )
      }
      return
    }

    if (pkt.op === GatewayOp.HEARTBEAT_ACK) {
      this.awaitingHeartbeatAck = false
      return
    }

    if (pkt.op === GatewayOp.RECONNECT) {
      this.log('[adapter:qqOfficial] gateway requested reconnect')
      ws.close(1000, 'reconnect')
      return
    }

    if (pkt.op === GatewayOp.INVALID_SESSION) {
      if (!pkt.d) {
        this.sessionId = null
        this.seq = null
        this.token = ''
        this.expiry = 0
        this.shouldRefreshToken = true
      }
      this.log(`[adapter:qqOfficial] invalid gateway session (resumable=${Boolean(pkt.d)})`)
      ws.close(1000, 'invalid_session')
      return
    }

    if (pkt.op === GatewayOp.DISPATCH) {
      if (pkt.t === 'READY') {
        const ready = pkt.d as { session_id?: string; user?: { username?: string } } | undefined
        if (ready?.session_id) this.sessionId = ready.session_id
        this.reconnectAttempt = 0
        this.log(
          `[adapter:qqOfficial] gateway ready as ${ready?.user?.username || this.config.appId} (session=${this.sessionId || 'none'})`,
        )
      } else if (pkt.t === 'RESUMED') {
        this.reconnectAttempt = 0
        this.log(`[adapter:qqOfficial] gateway resumed (session=${this.sessionId || 'none'})`)
      } else if (pkt.t === 'C2C_MESSAGE_CREATE' && pkt.d) {
        this.handleC2CEvent(pkt.d as QqC2CEvent).catch((err: unknown) => {
          this.log(`[adapter:qqOfficial] c2c error: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    }
  }

  override async start(): Promise<void> {
    if (!this.config.appId || !this.config.secret || !this.config.openid) {
      throw new Error('qqOfficial.appId, secret, and openid are required')
    }
    await super.start()
    this.stopped = false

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
        // Only accept attachments on the authenticated QQ gateway, not unsigned callbacks.
        if (
          body.t === 'C2C_MESSAGE_CREATE' &&
          body.d &&
          !body.d.attachments?.length &&
          !/^\/(?:image|video)\b/i.test(String(body.d.content || '').trim())
        ) {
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

    if (this.config.wsEnabled !== false) {
      void this.#connectGateway()
    }
  }

  async #sendImage(sender: string, id: string, uid: string, url: string, conversationId?: string): Promise<void> {
    let reply: string
    try {
      const result = await this.bus.enqueueOutbound({
        uid,
        conversationId,
        text: '',
        qqImageUrl: url,
        source: this.name,
      })
      reply = result.ok ? `✅ 已发送图片给 ${result.nickname}` : '图片发送未确认，请查看抖音记录。'
    } catch (err) {
      const reason = err instanceof Error ? err.message : ''
      const stage = reason.startsWith('QQ 图片下载失败')
        ? 'download'
        : reason === '不支持的图片格式'
          ? 'format'
          : reason.includes('draft')
            ? 'draft'
            : 'delivery'
      this.log(`[adapter:qqOfficial] image failed stage=${stage}`)
      reply =
        stage === 'download' || stage === 'format'
          ? '未发送：无法下载或识别图片，请改发 10MB 以内的 PNG、JPG、GIF 或 WebP 图片。'
          : stage === 'draft'
            ? '未发送：抖音输入框有草稿，请先处理草稿。'
            : '图片发送未确认，请先查看抖音记录，避免重复发送。'
    }
    await this.sendC2C(sender, reply, id)
  }

  async #sendVideo(sender: string, id: string, uid: string, url: string, conversationId?: string): Promise<void> {
    await this.sendC2C(sender, '🎬 收到 QQ 视频，正在下载并上传，请稍候…', id).catch(() => {})
    let reply: string
    try {
      const result = await this.bus.enqueueOutbound({
        uid,
        conversationId,
        text: '',
        qqVideoUrl: url,
        source: this.name,
      })
      reply = result.ok ? `✅ 已发送视频给 ${result.nickname}` : '视频发送未确认，请查看抖音记录。'
    } catch (err) {
      const reason = err instanceof Error ? err.message : ''
      const stage = reason.startsWith('QQ 视频下载失败')
        ? 'download'
        : reason === '不支持的视频格式' || reason === 'only MP4 videos are supported'
          ? 'format'
          : reason.includes('draft')
            ? 'draft'
            : 'delivery'
      this.log(`[adapter:qqOfficial] video failed stage=${stage}`)
      reply =
        stage === 'download' || stage === 'format'
          ? '未发送：无法下载或识别视频，请发送 500MB 以内的 MP4 视频。'
          : stage === 'draft'
            ? '未发送：抖音输入框有草稿，请先处理草稿。'
            : '视频发送未确认，请先查看抖音记录，避免重复发送。'
    }
    await this.sendC2C(sender, reply, id)
  }

  async #sendFile(
    sender: string,
    id: string,
    uid: string,
    url: string,
    name?: string,
    conversationId?: string,
  ): Promise<void> {
    let reply: string
    try {
      const result = await this.bus.enqueueOutbound({
        uid,
        conversationId,
        text: '',
        qqFile: { url, name },
        source: this.name,
      })
      reply = result.ok ? `✅ 已发送文件给 ${result.nickname}` : '文件发送未确认，请查看抖音记录。'
    } catch (err) {
      const reason = err instanceof Error ? err.message : ''
      if (reason === 'QQ 文件名无效') reply = '未发送：请简化文件名后重试。'
      else if (reason === 'QQ 文件下载失败')
        reply = '未发送：文件下载失败，请检查 QQ 链接是否有效，文件须非空且不超过 25MB。'
      else if (reason.includes('draft')) reply = '未发送：抖音输入框有草稿，请先处理草稿。'
      else reply = '文件发送未确认，请先查看抖音记录，避免重复发送。'
    }
    await this.sendC2C(sender, reply, id)
  }

  async handleC2CEvent(evt: QqC2CEvent): Promise<void> {
    const sender = evt.author?.user_openid || evt.author?.id || ''
    if (this.config.openid && sender !== this.config.openid) return
    if (evt.id && sender) {
      this.#recordInboundSlot(sender, evt.id)
    }
    const text = String(evt.content || '').trim()
    if (!evt.attachments?.length && /^\/(?:image|video|file)\b/i.test(text)) {
      if (!sender || !this.config.openid || !evt.id) return
      const pending = this.pendingMedia
      const expectedCmd = pending ? `/${pending.kind} ${pending.code}` : ''
      if (
        !pending ||
        pending.expires <= Date.now() ||
        text !== expectedCmd ||
        pending.focus !== this.commands.getFocusedUid(sender)
      ) {
        await this.sendC2C(sender, '未发送：确认码无效、已过期或锁定对象已变更。', evt.id)
        return
      }
      this.pendingMedia = undefined
      if (pending.kind === 'file') {
        await this.#sendFile(sender, evt.id, pending.uid, pending.url, pending.fileName, pending.conversationId)
      } else if (pending.kind === 'video') {
        await this.#sendVideo(sender, evt.id, pending.uid, pending.url, pending.conversationId)
      } else {
        await this.#sendImage(sender, evt.id, pending.uid, pending.url, pending.conversationId)
      }
      return
    }
    if (evt.attachments?.length) {
      if (!sender || !this.config.openid || !evt.id) return
      if (!this.store.markSeen(`qqOfficial:image:${evt.id}`, 'qq-image')) return
      this.pendingMedia = undefined
      const isVideoAtt = (f: { content_type?: string; filename?: string }) => {
        const ct = String(f.content_type || '').trim()
        const name = String(f.filename || '').trim()
        return (
          /^video(?:\/|$)/i.test(ct) ||
          ((!ct || /^(?:file$|application\/octet-stream)/i.test(ct)) && /\.(?:mp4|mov|m4v)$/i.test(name))
        )
      }
      const videoFiles = evt.attachments.filter(isVideoAtt)
      const fileFiles = evt.attachments.filter((f) => {
        const type = f.content_type?.trim() || ''
        if (isVideoAtt(f) || /^image(?:\/|$)/i.test(type)) return false
        if (/^file$/i.test(type)) return true
        if (!type || /^application\/octet-stream/i.test(type))
          return !!f.filename && !/\.(?:jpe?g|png|gif|webp)$/i.test(f.filename)
        return /^(?:application|text)\//i.test(type)
      })
      const imageFiles = evt.attachments.filter(
        (f) =>
          !isVideoAtt(f) &&
          !fileFiles.includes(f) &&
          (!f.content_type || /^(image(?:\/|$)|application\/octet-stream)/i.test(f.content_type)),
      )
      if (fileFiles.length && evt.attachments.length !== 1) {
        await this.sendC2C(sender, '未发送：请一次单独发送一个文件。', evt.id)
        return
      }
      const caption = text.replace(/[\u200b\ufeff\u200e\u200f]/g, '').trim()
      const types = evt.attachments.map((f) => String(f.content_type || 'none').slice(0, 32))
      const isVideo = videoFiles.length > 0 && imageFiles.length === 0
      const kind: QqMediaKind = fileFiles.length ? 'file' : isVideo ? 'video' : 'image'
      const files = kind === 'file' ? fileFiles : isVideo ? videoFiles : imageFiles
      const fileName = files[0]?.filename
      const urls = [...new Set(files.map((f) => f.url?.trim()).filter((u): u is string => !!u))]
      const noun = kind === 'file' ? '文件' : isVideo ? '视频' : '图片'
      const mixed =
        !!caption &&
        !(kind === 'file'
          ? caption === '[文件]'
          : isVideo
            ? /^\[(视频|短视频)\]$/i.test(caption)
            : /^\[(图片|表情|动画表情|表情包|动态表情|GIF|动图|QQ表情)\]$/i.test(caption))
      this.log(
        `[adapter:qqOfficial] media kind=${kind} attachments=${evt.attachments.length} types=${types.join(',')} urls=${urls.length} mixed=${mixed}`,
      )
      if (videoFiles.length > 0 && imageFiles.length > 0) {
        await this.sendC2C(sender, '未发送：请将图片和视频分开发送。', evt.id)
        return
      }
      const url = urls[0]
      if (!url || urls.length !== 1 || files.some((f) => !f.url?.trim())) {
        await this.sendC2C(
          sender,
          kind === 'file'
            ? '未发送：QQ 未提供可用的文件下载地址。'
            : isVideo
              ? urls.length > 1
                ? `未发送：QQ 返回了 ${urls.length} 个视频，请只选一个。`
                : '未发送：QQ 未提供可用的视频地址（QQ 官方机器人可能未对该视频下发下载链接）。'
              : urls.length > 1
                ? `未发送：QQ 返回了 ${urls.length} 张图片，请只选一张。`
                : '未发送：QQ 未提供可用的图片地址，请将表情保存为图片后发送。',
          evt.id,
        )
        return
      }
      if (caption.startsWith('/')) {
        await this.sendC2C(sender, `未发送：请将指令和${noun}分开发送。`, evt.id)
        return
      }
      const ref = evt.message_reference?.message_id
      const link = ref ? this.store.lookupMessageLink(this.name, ref) : null
      const uid = evt.message_reference ? link?.uid : this.commands.getFocusedUid(sender)
      if (!uid) {
        await this.sendC2C(sender, `未找到对应好友，请先 /chat <好友>，再单独发送${noun}。`, evt.id)
        return
      }
      if (mixed || files.length !== evt.attachments.length) {
        const code = crypto.randomUUID().slice(0, 8)
        const label = this.gateway.formatPeerLabel?.(uid) || uid
        this.pendingMedia = {
          kind,
          fileName,
          code,
          uid,
          url,
          conversationId: link?.conversationId,
          expires: Date.now() + 120000,
          focus: this.commands.getFocusedUid(sender),
        }
        await this.sendC2C(
          sender,
          `QQ 附带了文字或其他内容，尚未发送。仅发送${noun}给 ${label}？请在 2 分钟内回复：\n/${kind} ${code}`,
          evt.id,
        )
        return
      }
      if (kind === 'file') {
        await this.#sendFile(sender, evt.id, uid, url, fileName, link?.conversationId)
      } else if (isVideo) {
        await this.#sendVideo(sender, evt.id, uid, url, link?.conversationId)
      } else {
        await this.#sendImage(sender, evt.id, uid, url, link?.conversationId)
      }
      return
    }
    if (!text) return
    const isBilibiliVideoLink =
      /https?:\/\/(?:(?:www\.|m\.)?bilibili\.com\/video\/(?:BV[0-9A-Za-z]{10}|av[1-9]\d{0,19})|b23\.tv\/[^\s]+)/i.test(
        text,
      )
    if (isBilibiliVideoLink && !text.startsWith('/dryrun')) {
      await this.sendC2C(sender, '🎬 收到 B 站视频链接，正在下载并上传，请稍候…', evt.id).catch(() => {})
    }
    try {
      const reply = await this.handleExternalText({
        text,
        replyToExternalId: evt.message_reference?.message_id ?? null,
        contextId: sender || 'default',
      })
      if (typeof reply === 'string') {
        await this.sendC2C(sender, reply, evt.id)
      } else if (reply?.sent) {
        const confirmation =
          reply.result.mediaKind === 'video'
            ? `✅ 已发送视频给 ${reply.result.nickname}`
            : `✅ 已回复 ${reply.result.nickname}`
        await this.sendC2C(sender, confirmation, evt.id)
      } else {
        await this.sendC2C(
          sender,
          'ℹ️ 当前未锁定聊天对象，请发送 /chat <好友> 锁定，或使用 /to <好友> <内容> 发送（/help 查看指令）。',
          evt.id,
        )
      }
    } catch (err) {
      await this.sendC2C(sender, `❌ 发送失败：${err instanceof Error ? err.message : String(err)}`, evt.id)
    }
  }

  override formatInboundText(event: InboundEvent): string {
    const label = this.gateway.formatPeerLabel?.(event.senderUid) || event.senderName
    return `来自 ${label} ：\n${event.text}`
  }

  override async onInbound(event: InboundEvent): Promise<void> {
    const sent = await this.sendC2C(this.config.openid, this.formatInboundText(event))
    if (sent?.id) {
      this.store.saveMessageLink(this.name, String(sent.id), event.senderUid, event.conversationId)
    }
    await this.#maybeSendShareMedia(event)
  }

  async #maybeSendShareMedia(event: InboundEvent): Promise<void> {
    if (!this.config.shareMediaAutoSend) return
    if (event.messageType === 5) {
      const sticker = await downloadSticker(event.rawContent || '', this.fetchImpl)
      if (!sticker) return
      try {
        const sent = await this.sendMediaC2C(this.config.openid, sticker.buffer, 'image', {
          fileName: sticker.fileName,
        })
        if (sent.id) this.store.saveMessageLink(this.name, String(sent.id), event.senderUid, event.conversationId)
      } catch {
        this.log('[adapter:qqOfficial] sticker upload or delivery failed')
      }
      return
    }
    const card = event.shareCard
    if (!card) return
    const { itemId } = card
    const forward = async (media: DownloadedShareMedia | null | undefined) => {
      for (const file of media?.files ?? []) {
        const kind: QqMediaKind = file.kind === 'video' ? 'video' : file.kind === 'image' ? 'image' : 'file'
        try {
          const sent = await this.sendMediaC2C(this.config.openid, file.path, kind)
          if (sent.id) {
            this.store.saveMessageLink(this.name, String(sent.id), event.senderUid, event.conversationId)
          }
        } catch (err) {
          this.log(
            `[adapter:qqOfficial] share media send failed (${kind}): ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
    }
    // A comment image belongs to the reply, not to the original post.
    if (card.comment?.imageUrls.length) {
      try {
        await forward(await downloadCommentImage(card, path.join(this.rootConfig.dataDir || './data', 'share-media')))
      } catch {
        this.log('[adapter:qqOfficial] comment image unavailable, continuing with original post')
      }
    }
    if (!/^\d{10,25}$/.test(itemId)) return
    try {
      await forward(await this.gateway.downloadShareMedia?.(itemId))
    } catch (err) {
      this.log(
        `[adapter:qqOfficial] share media resolve failed (${itemId}): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  override async onAlert(alert: SystemAlert): Promise<void> {
    await this.sendC2C(this.config.openid, `⚠️ [抖音网关告警] ${alert.message}`)
  }

  override async stop(): Promise<void> {
    this.stopped = true
    this.#clearReconnect()
    this.#clearHeartbeat()
    if (this.ws) {
      const ws = this.ws
      this.ws = null
      ws.close(1000, 'shutdown')
    }
    this.connecting = false
    await super.stop()
    if (this.server) {
      const srv = this.server
      this.server = null
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  }
}
