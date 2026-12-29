import path from 'node:path'
import type { BaseAdapter } from './adapters/base.js'
import { createEnabledAdapters } from './adapters/index.js'
import { type BridgeConfig, loadConfig } from './config.js'
import { MessageBus } from './core/bus.js'
import { DouyinGateway } from './core/gateway.js'
import { BridgeStore } from './core/store.js'
import type { BasePlugin } from './plugins/base.js'
import { createEnabledPlugins } from './plugins/index.js'
import type { Logger } from './types.js'

export { BaseAdapter, type BaseAdapterOptions, type ExternalTextResult } from './adapters/base.js'
export { DiscordAdapter } from './adapters/discord.js'
export { FeishuAdapter } from './adapters/feishu.js'
export { OneBot11Adapter } from './adapters/onebot11.js'
export { QqOfficialAdapter } from './adapters/qq-official.js'
export { TelegramAdapter } from './adapters/telegram.js'
export { WebhookAdapter } from './adapters/webhook.js'
export { type BridgeConfig, BridgeConfigSchema, loadConfig, parseConfig } from './config.js'
export { MessageBus, type OutboundHandler } from './core/bus.js'
export {
  CommandEngine,
  type ParsedSlashCommand,
  parseSlashCommand,
  SLASH_COMMANDS,
  type SlashCommandMeta,
} from './core/commands.js'
export { DouyinGateway } from './core/gateway.js'
export { BridgeStore } from './core/store.js'
export {
  type CdpInspectResult,
  inspectCdpSession,
  sendViaWebCdp,
  WEB_SELECTORS,
  type WebSendOptions,
  type WebSendResult,
} from './core/web-driver.js'
export { AuthAlertPlugin } from './plugins/auth-alert.js'
export { BasePlugin, type BasePluginOptions } from './plugins/base.js'
export { DailySparkPlugin } from './plugins/daily-spark.js'
export type * from './types.js'

export class BridgeApp {
  readonly config: BridgeConfig
  readonly log: Logger
  readonly store: BridgeStore
  readonly bus: MessageBus
  readonly gateway: DouyinGateway
  readonly adapters: BaseAdapter[]
  readonly plugins: BasePlugin[]
  private pruneTimer: NodeJS.Timeout | null = null

  constructor({
    config,
    configPath,
    log = console.log,
  }: {
    config?: BridgeConfig
    configPath?: string
    log?: Logger
  } = {}) {
    this.config = config || loadConfig(configPath)
    this.log = log
    const dbPath = path.join(this.config.dataDir, 'bridge.db')
    this.store = new BridgeStore(dbPath)
    this.bus = new MessageBus({
      store: this.store,
      sendMinIntervalMs: this.config.douyin.sendMinIntervalMs,
    })
    this.gateway = new DouyinGateway({
      config: this.config,
      store: this.store,
      bus: this.bus,
      log: this.log,
    })
    this.adapters = createEnabledAdapters({
      config: this.config,
      bus: this.bus,
      store: this.store,
      gateway: this.gateway,
      log: this.log,
    })
    this.plugins = createEnabledPlugins({
      config: this.config,
      bus: this.bus,
      store: this.store,
      gateway: this.gateway,
      log: this.log,
    })
  }

  async start(): Promise<void> {
    await this.gateway.start()
    for (const adapter of this.adapters) {
      await adapter.start()
    }
    for (const plugin of this.plugins) {
      await plugin.start()
    }
    this.pruneTimer = setInterval(
      () => {
        try {
          this.store.pruneOld()
        } catch {}
      },
      6 * 3600 * 1000,
    )
    this.log(
      `[bridge] started owner=${this.gateway.ownerUid} adapters=[${this.adapters.map((a) => a.name).join(',')}] plugins=[${this.plugins.map((p) => p.name).join(',')}]`,
    )
  }

  async stop(): Promise<void> {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer)
      this.pruneTimer = null
    }
    for (const plugin of [...this.plugins].reverse()) {
      await plugin.stop().catch(() => {})
    }
    for (const adapter of [...this.adapters].reverse()) {
      await adapter.stop().catch(() => {})
    }
    await this.gateway.stop().catch(() => {})
    this.store.close()
    this.log('[bridge] stopped cleanly')
  }
}
