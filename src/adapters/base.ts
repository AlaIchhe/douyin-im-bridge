import type { BridgeConfig } from '../config.js'
import type { MessageBus } from '../core/bus.js'
import { CommandEngine } from '../core/commands.js'
import type { BridgeStore } from '../core/store.js'
import type { GatewayLike, InboundEvent, Logger, OutboundResult, SystemAlert } from '../types.js'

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
