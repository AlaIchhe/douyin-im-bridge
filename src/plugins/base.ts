import type { BridgeConfig } from '../config.js'
import type { MessageBus } from '../core/bus.js'
import type { BridgeStore } from '../core/store.js'
import type { GatewayLike, Logger } from '../types.js'

export interface BasePluginOptions<TConfig = unknown> {
  name: string
  config: TConfig
  rootConfig?: Partial<BridgeConfig>
  bus: MessageBus
  store: BridgeStore
  gateway: GatewayLike
  log?: Logger
}

export class BasePlugin<TConfig = unknown> {
  readonly name: string
  readonly config: TConfig
  readonly rootConfig: Partial<BridgeConfig>
  readonly bus: MessageBus
  readonly store: BridgeStore
  readonly gateway: GatewayLike
  readonly log: Logger

  constructor({ name, config, rootConfig = {}, bus, store, gateway, log = console.log }: BasePluginOptions<TConfig>) {
    this.name = name
    this.config = config
    this.rootConfig = rootConfig
    this.bus = bus
    this.store = store
    this.gateway = gateway
    this.log = log
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
}
