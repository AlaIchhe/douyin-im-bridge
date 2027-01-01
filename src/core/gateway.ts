import fs from 'node:fs'
import path from 'node:path'
import { DouyinHttp, displayText, ImClient } from '@alemonjs/douyin/sdk'
import type { BridgeConfig } from '../config.js'
import { normalizeEpochMs } from '../plugins/daily-spark.js'
import type {
  DownloadedShareMedia,
  FetchLike,
  GatewayHealth,
  GatewayLike,
  HistoryMessage,
  InboundEvent,
  Logger,
  OutboundRequest,
  OutboundResult,
  PeerInfo,
} from '../types.js'
import { downloadBilibiliVideo, fetchBilibiliVideoInfo, resolveBilibiliVideoLink } from './bilibili-media.js'
import type { MessageBus } from './bus.js'
import { formatDynamicCard } from './dynamic-card.js'
import {
  downloadQqFile,
  downloadQqImage,
  downloadQqVideo,
  parseShareCardMetadata,
  resolveShareMedia,
} from './share-media.js'
import type { BridgeStore } from './store.js'
import { type CdpInspectResult, inspectCdpSession, sendMediaViaWebCdp, sendViaWebCdp } from './web-driver.js'

interface RawInboundMessage {
  serverMessageId?: string
  msgId?: string
  clientMessageId?: string
  senderUid?: string
  conversationId?: string
  conversationType?: number
  msgType?: number
  messageType?: number
  content?: string
  createTime?: number
}

/**
 * Hybrid Douyin Gateway:
 * - Inbound: @alemonjs/douyin/sdk ImClient (real-time WebSocket + chat history readback)
 * - Auth: Single-Login SSO from Chrome CDP cookies (with optional cookie-file fallback)
 * - Outbound: Official Douyin Web UI via Chrome CDP (bypasses SDK 10509 send restriction)
 */
export class DouyinGateway implements GatewayLike {
  readonly config: BridgeConfig
  readonly store: BridgeStore
  readonly bus: MessageBus
  readonly sendFn: typeof sendViaWebCdp
  readonly sendMediaFn: typeof sendMediaViaWebCdp
  readonly downloadBilibiliFn: typeof downloadBilibiliVideo
  readonly fetchImpl: FetchLike
  readonly inspectFn: typeof inspectCdpSession
  readonly log: Logger

  client: ImClient | null = null
  http: DouyinHttp | null = null
  ownerUid = ''
  readonly peers = new Map<string, PeerInfo>()
  private nameRetry?: NodeJS.Timeout
  started = false

  constructor({
    config,
    store,
    bus,
    sendFn = sendViaWebCdp,
    sendMediaFn = sendMediaViaWebCdp,
    downloadBilibiliFn = downloadBilibiliVideo,
    fetchImpl = fetch,
    inspectFn = inspectCdpSession,
    log = console.log,
  }: {
    config: BridgeConfig
    store: BridgeStore
    bus: MessageBus
    sendFn?: typeof sendViaWebCdp
    sendMediaFn?: typeof sendMediaViaWebCdp
    downloadBilibiliFn?: typeof downloadBilibiliVideo
    fetchImpl?: FetchLike
    inspectFn?: typeof inspectCdpSession
    log?: Logger
  }) {
    this.config = config
    this.store = store
    this.bus = bus
    this.sendFn = sendFn
    this.sendMediaFn = sendMediaFn
    this.downloadBilibiliFn = downloadBilibiliFn
    this.fetchImpl = fetchImpl
    this.inspectFn = inspectFn
    this.log = log
  }

  async #resolveAuth(): Promise<{ ownerUid: string; cookieHeader: string; deviceId?: string }> {
    const dy = this.config.douyin
    if (dy.authMode === 'cookie-file') {
      if (!dy.cookieFile || !fs.existsSync(dy.cookieFile)) {
        throw new Error(`cookie file not found: ${dy.cookieFile}`)
      }
      const raw = JSON.parse(fs.readFileSync(dy.cookieFile, 'utf8')) as {
        userId?: string
        cookie?: string
        device?: { deviceId?: string }
      }
      const ownerUid = String(dy.ownerUid || raw.userId || '')
      if (!/^\d+$/.test(ownerUid) || !raw.cookie) {
        throw new Error('cookie file missing userId or cookie')
      }
      return { ownerUid, cookieHeader: raw.cookie, deviceId: dy.deviceId || raw.device?.deviceId }
    }

    const info = await this.inspectFn({ cdpUrl: dy.cdpUrl, pageUrlPrefix: dy.pageUrlPrefix })
    if (!info.reachable) throw new Error(`Chrome CDP unreachable at ${dy.cdpUrl}`)
    if (!info.loggedIn || !info.cookieHeader) {
      throw new Error(`Douyin Web is not logged in (${info.error || 'login required'})`)
    }
    const ownerUid = String(dy.ownerUid || info.ownerUid || '')
    if (!/^\d+$/.test(ownerUid)) {
      throw new Error('Could not determine ownerUid from CDP page; please open IM dialog once or set douyin.ownerUid')
    }
    return { ownerUid, cookieHeader: info.cookieHeader, deviceId: dy.deviceId || undefined }
  }

  #inboundUid(raw: RawInboundMessage): string {
    const sender = String(raw.senderUid || '')
    // Android Frontier SDK skips UIDs shorter than 15 digits and can inherit
    // an unrelated envelope number. Only repair a verified one-to-one room.
    if (sender === this.ownerUid || !/^\d{15,}$/.test(sender) || this.ownerUid.length < 15) return sender
    const room = raw.conversationId || ''
    const match = /^0:1:(\d+):(\d+)$/.exec(room)
    if (!match) return sender
    const [, a, b] = match
    const uid = a === this.ownerUid ? b : b === this.ownerUid ? a : undefined
    if (!uid || uid.length >= 15) return sender
    const peer = this.peers.get(uid) ?? this.store.findPeer(room)
    return peer?.uid === uid && peer.conversationId === room ? uid : sender
  }

  #formatInboundMessage(raw: RawInboundMessage): InboundEvent {
    let text = ''
    let videoUrl = ''
    const contentStr = String(raw.content || '')
    const msgType = raw.msgType ?? raw.messageType ?? 7
    const dynamicCard = formatDynamicCard(contentStr)
    try {
      text = dynamicCard ?? (displayText(contentStr, msgType) || '')
    } catch {
      text = ''
    }
    if (!text) {
      try {
        const obj = JSON.parse(contentStr) as { text?: string; aweType?: unknown }
        text = obj.text || ''
      } catch {
        text = contentStr
      }
    }
    const shareCard = parseShareCardMetadata(contentStr, msgType, text)
    if (shareCard) {
      if (shareCard.comment || dynamicCard || msgType === 110 || !text || text === '[分享作品]') text = shareCard.title
      videoUrl = shareCard.link
    } else if (!dynamicCard) {
      const itemId = contentStr.match(/"(?:itemId|item_id)"\s*:\s*"?(\d{10,25})"?/)?.[1]
      if (itemId) {
        videoUrl = `https://www.douyin.com/video/${itemId}`
      }
    }
    const finalText =
      [text, videoUrl].filter(Boolean).join('\n').trim() || `[消息类型 ${raw.msgType ?? raw.messageType ?? 'unknown'}]`
    const senderUid = this.#inboundUid(raw)
    const peer = this.peers.get(senderUid) || this.store.findPeer(senderUid)
    return {
      msgId: String(raw.serverMessageId || raw.msgId || raw.clientMessageId || `${Date.now()}`),
      ownerUid: this.ownerUid,
      senderUid,
      senderName: peer?.nickname || senderUid,
      conversationId: String(raw.conversationId || peer?.conversationId || ''),
      conversationType: raw.conversationType ?? 1,
      text: finalText,
      videoUrl: videoUrl || null,
      shareCard,
      messageType: msgType,
      rawContent: contentStr,
      timestamp: normalizeEpochMs(raw.createTime) ?? Date.now(),
    }
  }

  async start(): Promise<void> {
    if (this.started) return
    const auth = await this.#resolveAuth()
    this.ownerUid = auth.ownerUid
    this.http = new DouyinHttp({ initialCookies: auth.cookieHeader })
    this.client = new ImClient({
      http: this.http,
      userId: this.ownerUid,
      cookies: this.http.getCookies(),
      deviceId: auth.deviceId,
    })

    this.client.on('error', (err: unknown) => {
      this.log(`[gateway] transport error: ${err instanceof Error ? err.message : String(err)}`)
    })
    this.client.on('close', () => {
      this.log('[gateway] IM WebSocket disconnected')
      this.bus.emitSystemAlert({
        level: 'warn',
        code: 'SDK_DISCONNECTED',
        message: '抖音 IM 接收连接已断开，请检查网络或重新登录。',
      })
    })
    this.client.on('message', (m: unknown) => {
      const msg = m as RawInboundMessage
      if ((msg.conversationType ?? 1) !== 1) return
      if (String(msg.senderUid) === this.ownerUid) return
      this.bus.emitInbound(this.#formatInboundMessage(msg))
    })

    await this.client.start()
    await this.refreshFriends()

    this.bus.setOutboundHandler((req) => this.#handleOutbound(req))
    this.started = true
    this.#scheduleNameRetry(0)
    this.log(`[gateway] connected owner=${this.ownerUid} friends=${this.peers.size}`)
  }

  // Chromium can expose the login cookies minutes before its IM list renders.
  #scheduleNameRetry(attempt: number): void {
    const delay = [10000, 30000, 60000, 120000, 240000][attempt]
    const dy = this.config.douyin
    if (
      !this.started ||
      !delay ||
      dy.authMode === 'cookie-file' ||
      !this.listFriends().some((p) => p.nickname === p.uid)
    )
      return
    this.nameRetry = setTimeout(async () => {
      try {
        const session = await this.inspectFn({ cdpUrl: dy.cdpUrl, pageUrlPrefix: dy.pageUrlPrefix })
        if (!this.started || !session.loggedIn) return
        for (const peer of this.peers.values()) {
          const name = session.conversationNames?.[peer.conversationId]?.trim()
          if (peer.nickname !== peer.uid || !name || name === peer.uid) continue
          this.store.upsertPeer({ ...peer, nickname: name })
          peer.nickname = name
        }
      } catch {
        this.log('[gateway] nickname sync unavailable')
      } finally {
        this.#scheduleNameRetry(attempt + 1)
      }
    }, delay).unref()
  }

  async refreshFriends(): Promise<PeerInfo[]> {
    if (!this.client) return []
    const list = await this.client.getFriendList()
    const dy = this.config.douyin
    let names: Record<string, string> = {}
    if (dy.authMode !== 'cookie-file' && list.some((f) => !f.nickname?.trim() || f.nickname === String(f.uid))) {
      const session = await this.inspectFn({ cdpUrl: dy.cdpUrl, pageUrlPrefix: dy.pageUrlPrefix }).catch(() => null)
      if (session?.loggedIn) names = session.conversationNames ?? {}
    }
    const cached = new Map(this.store.listPeers().map((p) => [p.uid, p]))
    this.peers.clear()
    for (const f of list) {
      const uid = String(f.uid)
      const conversationId = String(f.conversationId || '')
      const previous = cached.get(uid)
      const nickname = [
        f.nickname,
        names[conversationId],
        previous?.conversationId === conversationId ? previous.nickname : undefined,
      ]
        .map((name) => name?.trim())
        .find((name) => name && name !== uid)
      const peer: PeerInfo = {
        uid,
        nickname: nickname || uid,
        conversationId,
        conversationShortId: String(f.conversationShortId || ''),
        address:
          f.conversationId && f.conversationShortId
            ? {
                conversationId: String(f.conversationId),
                conversationShortId: String(f.conversationShortId),
                conversationType: 1,
              }
            : null,
      }
      this.peers.set(peer.uid, peer)
      this.store.upsertPeer(peer)
    }
    return this.listFriends()
  }

  async downloadShareMedia(itemId: string): Promise<DownloadedShareMedia | null> {
    if (!/^\d{10,25}$/.test(itemId)) return null
    const dy = this.config.douyin
    return resolveShareMedia({
      cdpUrl: dy.cdpUrl,
      pageUrlPrefix: dy.pageUrlPrefix,
      itemId,
      outputDir: path.join(this.config.dataDir || './data', 'share-media'),
      log: this.log,
    })
  }

  listFriends(): PeerInfo[] {
    return [...this.peers.values()].map((p) => ({
      uid: p.uid,
      nickname: p.nickname,
      conversationId: p.conversationId,
      conversationShortId: p.conversationShortId,
    }))
  }

  resolveTarget({
    uid,
    conversationId,
    query,
  }: {
    uid?: string
    conversationId?: string
    query?: string
  }): PeerInfo | null {
    if (uid && this.peers.has(String(uid))) return this.peers.get(String(uid)) ?? null
    if (conversationId) {
      for (const p of this.peers.values()) {
        if (p.conversationId === String(conversationId)) return p
      }
    }
    if (query) {
      const q = String(query).trim()
      const aliasedUid = this.store.resolveAlias(q)
      if (aliasedUid && this.peers.has(aliasedUid)) return this.peers.get(aliasedUid) ?? null
      if (this.peers.has(q)) return this.peers.get(q) ?? null
      const exactNames = [...this.peers.values()].filter((p) => p.nickname === q)
      if (exactNames.length === 1 && exactNames[0]) return exactNames[0]
      const stored = this.store.findPeer(q)
      if (stored && this.peers.has(stored.uid)) return this.peers.get(stored.uid) ?? null
    }
    return null
  }

  formatPeerLabel(uid: string): string {
    const peer = this.peers.get(String(uid)) || this.store.findPeer(String(uid))
    const aliases = this.store.getAliasesForUid(String(uid))
    const base = peer?.nickname || String(uid)
    if (aliases[0] && aliases[0] !== base) {
      return `${aliases[0]} (${base})`
    }
    return aliases[0] || base
  }

  async getChatHistory(
    targetQuery: string | { uid?: string; conversationId?: string; query?: string },
    count = 10,
  ): Promise<HistoryMessage[]> {
    if (!this.client) throw new Error('gateway client not connected')
    const peer =
      typeof targetQuery === 'string' ? this.resolveTarget({ query: targetQuery }) : this.resolveTarget(targetQuery)
    if (!peer?.address) throw new Error('peer address not found')
    const hist = (await this.client.getChatHistory({ ...peer.address, count })) as unknown as HistoryMessage[]
    return hist.map((m) => ({
      ...m,
      createTime: normalizeEpochMs(m.createTime) ?? 0,
    }))
  }

  async #handleOutbound(req: OutboundRequest): Promise<OutboundResult> {
    const peer = this.resolveTarget(req)
    if (!peer?.address) {
      throw new Error(`target friend not found: ${req.uid || req.conversationId || req.query}`)
    }
    const text = String(req.text || '').trim()
    const dy = this.config.douyin
    if (
      req.qqFile &&
      (req.media ||
        req.qqImageUrl ||
        req.qqVideoUrl ||
        text ||
        req.source !== 'qqOfficial' ||
        (req.conversationId && req.conversationId !== peer.conversationId))
    )
      throw new Error('invalid QQ file request')
    if (req.media) {
      if (req.conversationId && req.conversationId !== peer.conversationId) {
        throw new Error('invalid media destination')
      }
      if (req.media.kind === 'image' || req.media.kind === 'file') {
        if (!req.media.buffer || !req.media.mimeType || !req.media.fileName) {
          throw new Error('invalid outbound attachment payload')
        }
        const payload = { buffer: req.media.buffer, mimeType: req.media.mimeType, name: req.media.fileName }
        const result = await this.sendMediaFn({
          cdpUrl: dy.cdpUrl,
          pageUrlPrefix: dy.pageUrlPrefix,
          address: peer.address,
          uid: peer.uid,
          owner: this.ownerUid,
          ...(req.media.kind === 'file' ? { file: payload } : { image: payload }),
          client: this.client,
          dryRun: Boolean(req.dryRun),
          verifyDelivery: true,
          allowScrollSearch: dy.allowScrollSearch,
        })
        return {
          ok: true,
          uid: peer.uid,
          nickname: peer.nickname,
          conversationId: peer.conversationId,
          serverMessageId: result.serverMessageId || null,
          dryRun: Boolean(result.dryRun),
          mediaKind: req.media.kind,
        }
      }
      const videoPath = req.media.filePath
      if (!videoPath) throw new Error('invalid outbound video path')
      try {
        const result = await this.sendMediaFn({
          cdpUrl: dy.cdpUrl,
          pageUrlPrefix: dy.pageUrlPrefix,
          address: peer.address,
          uid: peer.uid,
          owner: this.ownerUid,
          mediaPath: videoPath,
          client: this.client,
          dryRun: Boolean(req.dryRun),
          verifyDelivery: req.verifyDelivery ?? dy.verifyDelivery,
          allowScrollSearch: dy.allowScrollSearch,
        })
        return {
          ok: true,
          uid: peer.uid,
          nickname: peer.nickname,
          conversationId: peer.conversationId,
          serverMessageId: result.serverMessageId || null,
          dryRun: Boolean(result.dryRun),
          mediaKind: 'video',
        }
      } finally {
        if (req.media.cleanup) {
          fs.rmSync(videoPath, { force: true })
        }
      }
    }
    if (req.qqImageUrl || req.qqFile) {
      if (
        text ||
        req.qqVideoUrl ||
        req.source !== 'qqOfficial' ||
        (req.conversationId && req.conversationId !== peer.conversationId)
      ) {
        throw new Error('invalid QQ image request')
      }
      const attachment = req.qqFile
        ? { file: await downloadQqFile(req.qqFile, this.fetchImpl) }
        : { image: await downloadQqImage(req.qqImageUrl ?? '', this.fetchImpl) }
      const result = await this.sendMediaFn({
        cdpUrl: dy.cdpUrl,
        pageUrlPrefix: dy.pageUrlPrefix,
        address: peer.address,
        uid: peer.uid,
        owner: this.ownerUid,
        ...attachment,
        client: this.client,
        dryRun: Boolean(req.dryRun),
        verifyDelivery: true,
        allowScrollSearch: dy.allowScrollSearch,
      })
      return {
        ok: true,
        uid: peer.uid,
        nickname: peer.nickname,
        conversationId: peer.conversationId,
        serverMessageId: result.serverMessageId || null,
        dryRun: Boolean(result.dryRun),
        mediaKind: req.qqFile ? 'file' : 'image',
      }
    }
    if (req.qqVideoUrl) {
      if (text || req.source !== 'qqOfficial' || (req.conversationId && req.conversationId !== peer.conversationId)) {
        throw new Error('invalid QQ video request')
      }
      const video = await downloadQqVideo(
        req.qqVideoUrl,
        path.join(this.config.dataDir || './data', 'qq-media'),
        this.fetchImpl,
        this.log,
      )
      try {
        const result = await this.sendMediaFn({
          cdpUrl: dy.cdpUrl,
          pageUrlPrefix: dy.pageUrlPrefix,
          address: peer.address,
          uid: peer.uid,
          owner: this.ownerUid,
          mediaPath: video.path,
          client: this.client,
          dryRun: Boolean(req.dryRun),
          verifyDelivery: true,
          allowScrollSearch: dy.allowScrollSearch,
        })
        return {
          ok: true,
          uid: peer.uid,
          nickname: peer.nickname,
          conversationId: peer.conversationId,
          serverMessageId: result.serverMessageId || null,
          dryRun: Boolean(result.dryRun),
          mediaKind: 'video',
        }
      } finally {
        fs.rmSync(video.path, { force: true })
      }
    }
    if (!text) throw new Error('empty outbound message')
    const bilibiliLink = await resolveBilibiliVideoLink(text, { fetchImpl: this.fetchImpl })
    if (bilibiliLink) {
      if (!peer.address) throw new Error('peer address not found')
      if (req.dryRun) {
        const info = await fetchBilibiliVideoInfo(text, { fetchImpl: this.fetchImpl })
        return {
          ok: true,
          uid: peer.uid,
          nickname: peer.nickname,
          conversationId: peer.conversationId,
          serverMessageId: null,
          dryRun: true,
          mediaKind: 'video',
          mediaTitle: info.title,
        }
      }
      const video = await this.downloadBilibiliFn(text, path.join(this.config.dataDir || './data', 'bilibili-media'), {
        fetchImpl: this.fetchImpl,
        log: this.log,
      })
      const result = await this.sendMediaFn({
        cdpUrl: dy.cdpUrl,
        pageUrlPrefix: dy.pageUrlPrefix,
        address: peer.address,
        uid: peer.uid,
        owner: this.ownerUid,
        mediaPath: video.path,
        client: this.client as unknown as {
          getChatHistory(params: {
            conversationId: string
            conversationShortId: string
            conversationType: number
            count?: number
          }): Promise<HistoryMessage[]>
        } | null,
        dryRun: false,
        verifyDelivery: req.verifyDelivery ?? dy.verifyDelivery,
        allowScrollSearch: dy.allowScrollSearch,
      })
      return {
        ok: true,
        uid: peer.uid,
        nickname: peer.nickname,
        conversationId: peer.conversationId,
        serverMessageId: result.serverMessageId || null,
        dryRun: Boolean(result.dryRun),
        mediaKind: 'video',
        mediaTitle: video.title,
      }
    }
    const result = await this.sendFn({
      cdpUrl: dy.cdpUrl,
      pageUrlPrefix: dy.pageUrlPrefix,
      address: peer.address,
      uid: peer.uid,
      owner: this.ownerUid,
      text,
      client: this.client as unknown as {
        getChatHistory(params: {
          conversationId: string
          conversationShortId: string
          conversationType: number
          count?: number
        }): Promise<HistoryMessage[]>
      } | null,
      dryRun: Boolean(req.dryRun),
      verifyDelivery: req.verifyDelivery ?? dy.verifyDelivery,
      allowScrollSearch: dy.allowScrollSearch,
    })
    return {
      ok: true,
      uid: peer.uid,
      nickname: peer.nickname,
      conversationId: peer.conversationId,
      serverMessageId: result.serverMessageId || null,
      dryRun: Boolean(result.dryRun),
    }
  }

  async getHealth(): Promise<GatewayHealth> {
    const dy = this.config.douyin
    let cdp: CdpInspectResult = { reachable: false, loggedIn: false }
    try {
      cdp = await this.inspectFn({ cdpUrl: dy.cdpUrl, pageUrlPrefix: dy.pageUrlPrefix })
    } catch (e) {
      cdp = { reachable: false, loggedIn: false, error: e instanceof Error ? e.message : String(e) }
    }
    return {
      ownerUid: this.ownerUid,
      sdkConnected: Boolean(this.client?.connected),
      friendsCount: this.peers.size,
      queueDepth: this.bus.getQueueDepth(),
      cdp: {
        reachable: cdp.reachable,
        loggedIn: cdp.loggedIn,
        webConversations: cdp.webConversationIds?.length ?? 0,
        error: cdp.error || null,
      },
    }
  }

  async stop(): Promise<void> {
    this.started = false
    clearTimeout(this.nameRetry)
    if (this.client) {
      try {
        this.client.stop()
      } catch {}
      this.client = null
    }
  }
}
