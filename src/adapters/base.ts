import fs from 'node:fs'
import path from 'node:path'
import type { BridgeConfig } from '../config.js'
import type { MessageBus } from '../core/bus.js'
import { CommandEngine } from '../core/commands.js'
import { downloadCommentImage, downloadSticker } from '../core/share-media.js'
import type { BridgeStore } from '../core/store.js'
import type { FetchLike, GatewayLike, InboundEvent, Logger, OutboundResult, SystemAlert } from '../types.js'

export interface InboundMediaItem {
  kind: 'image' | 'video' | 'file'
  buffer?: Buffer
  path?: string
  fileName: string
  mime: string
  size: number
}

const BILIBILI_VIDEO_LINK_RE =
  /https?:\/\/(?:(?:www\.|m\.)?bilibili\.com\/video\/(?:BV[0-9A-Za-z]{10}|av[1-9]\d{0,19})|b23\.tv\/[^\s]+)/i

export function isBilibiliVideoLinkText(text: string): boolean {
  const trimmed = text.trim()
  return Boolean(trimmed) && !trimmed.startsWith('/dryrun') && BILIBILI_VIDEO_LINK_RE.test(trimmed)
}

export function formatOutboundConfirmation(result: OutboundResult): string {
  if (result.mediaKind === 'file') return `✅ 已发送文件给 ${result.nickname}`
  if (result.mediaKind === 'video') return `✅ 已发送视频给 ${result.nickname}`
  if (result.mediaKind === 'image') return `✅ 已发送图片给 ${result.nickname}`
  return `✅ 已回复 ${result.nickname}`
}

export interface BaseAdapterOptions<TConfig = unknown> {
  name: string
  config: TConfig
  rootConfig?: Partial<BridgeConfig>
  bus: MessageBus
  store: BridgeStore
  gateway: GatewayLike
  log?: Logger
}

export type ExternalTextResult =
  string | { sent: true; via: 'topic' | 'reply' | 'focus'; result: OutboundResult } | null

/**
 * Base adapter class for decoupled bidirectional messaging platforms.
 */
export class BaseAdapter<TConfig = unknown> {
  readonly name: string
  readonly config: TConfig
  readonly rootConfig: Partial<BridgeConfig>
  readonly bus: MessageBus
  readonly store: BridgeStore
  readonly gateway: GatewayLike
  readonly log: Logger
  readonly commands: CommandEngine

  private readonly _inboundHandler: (evt: InboundEvent) => void
  private readonly _alertHandler: (alert: SystemAlert) => void

  constructor({ name, config, rootConfig = {}, bus, store, gateway, log = console.log }: BaseAdapterOptions<TConfig>) {
    this.name = name
    this.config = config
    this.rootConfig = rootConfig
    this.bus = bus
    this.store = store
    this.gateway = gateway
    this.log = log
    this.commands = new CommandEngine({
      adapterName: name,
      store,
      bus,
      gateway,
      rootConfig,
    })
    this._inboundHandler = (evt) => {
      Promise.resolve(this.onInbound(evt)).catch((err: unknown) => {
        this.log(`[adapter:${this.name}] onInbound error: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
    this._alertHandler = (alert) => {
      Promise.resolve(this.onAlert(alert)).catch((err: unknown) => {
        this.log(`[adapter:${this.name}] onAlert error: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
  }

  async start(): Promise<void> {
    this.bus.on('inbound', this._inboundHandler)
    this.bus.on('alert', this._alertHandler)
  }

  async stop(): Promise<void> {
    this.bus.off('inbound', this._inboundHandler)
    this.bus.off('alert', this._alertHandler)
  }

  async onInbound(_event: InboundEvent): Promise<void> {}

  async onAlert(_alert: SystemAlert): Promise<void> {}

  isAllowedUser(userId: string | number | undefined, allowList: readonly (string | number)[] | undefined): boolean {
    if (!Array.isArray(allowList) || allowList.length === 0) return true
    return allowList.map(String).includes(String(userId ?? ''))
  }

  formatInboundText(event: InboundEvent): string {
    const label = this.gateway.formatPeerLabel ? this.gateway.formatPeerLabel(event.senderUid) : event.senderName
    return `[抖音 · ${label}]\n${event.text}`
  }

  resolveTargetForExternal({
    replyToExternalId = null,
    topicId = null,
    contextId = 'default',
  }: {
    replyToExternalId?: string | null
    topicId?: string | null
    contextId?: string
  }): { uid: string; conversationId?: string } | null {
    if (topicId) {
      const mapped = this.store.getUidByTopic(this.name, topicId)
      if (mapped?.uid) return { uid: mapped.uid }
    }
    if (replyToExternalId) {
      const link = this.store.lookupMessageLink(this.name, replyToExternalId)
      return link?.uid ? { uid: link.uid, conversationId: link.conversationId } : null
    }
    const focusedUid = this.commands.getFocusedUid(contextId)
    return focusedUid ? { uid: focusedUid } : null
  }

  protected async resolveInboundMedia(event: InboundEvent, fetchImpl: FetchLike = fetch): Promise<InboundMediaItem[]> {
    if (event.messageType === 5) {
      const sticker = await downloadSticker(event.rawContent || '', fetchImpl)
      if (!sticker) return []
      const ext = path.extname(sticker.fileName).toLowerCase()
      const mime =
        ext === '.gif' ? 'image/gif' : ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
      return [{ kind: 'image', buffer: sticker.buffer, fileName: sticker.fileName, mime, size: sticker.buffer.length }]
    }
    const card = event.shareCard
    if (!card) return []
    try {
      const media = card.comment
        ? await downloadCommentImage(card, path.join(this.rootConfig.dataDir || './data', 'share-media'))
        : await this.gateway.downloadShareMedia?.(card.itemId)
      if (!media || media.files.length === 0) return []
      return media.files.map((file) => {
        const fileName = path.basename(file.path)
        const size = file.size || (fs.existsSync(file.path) ? fs.statSync(file.path).size : 0)
        return {
          kind: file.kind === 'video' ? 'video' : file.kind === 'image' ? 'image' : 'file',
          path: file.path,
          fileName,
          mime: file.mime || (file.kind === 'video' ? 'video/mp4' : 'application/octet-stream'),
          size,
        }
      })
    } catch (err) {
      this.log(
        `[adapter:${this.name}] share media resolve failed (${card.itemId}): ${err instanceof Error ? err.message : String(err)}`,
      )
      return []
    }
  }

  async handleExternalText({
    text,
    replyToExternalId = null,
    topicId = null,
    contextId = 'default',
  }: {
    text: string
    replyToExternalId?: string | null
    topicId?: string | null
    contextId?: string
  }): Promise<ExternalTextResult> {
    const raw = String(text || '').trim()
    if (!raw) return null

    const cmdReply = await this.commands.execute(raw, { topicId, contextId })
    if (cmdReply !== null) {
      return cmdReply
    }

    if (topicId) {
      const mapped = this.store.getUidByTopic(this.name, topicId)
      if (mapped?.uid) {
        const res = await this.bus.enqueueOutbound({ uid: mapped.uid, text: raw, source: this.name })
        return { sent: true, via: 'topic', result: res }
      }
    }

    if (replyToExternalId) {
      const link = this.store.lookupMessageLink(this.name, replyToExternalId)
      if (link?.uid) {
        const res = await this.bus.enqueueOutbound({
          uid: link.uid,
          conversationId: link.conversationId,
          text: raw,
          source: this.name,
        })
        return { sent: true, via: 'reply', result: res }
      }
    }

    const focusedUid = this.commands.getFocusedUid(contextId)
    if (focusedUid) {
      const res = await this.bus.enqueueOutbound({ uid: focusedUid, text: raw, source: `${this.name}:focus` })
      return { sent: true, via: 'focus', result: res }
    }

    return null
  }
}
