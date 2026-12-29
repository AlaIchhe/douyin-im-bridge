import type { BridgeConfig } from '../config.js'
import type { MessageBus } from '../core/bus.js'
import type { BridgeStore } from '../core/store.js'
import type { GatewayLike, Logger } from '../types.js'
import type { BaseAdapter } from './base.js'
import { DiscordAdapter } from './discord.js'
import { FeishuAdapter } from './feishu.js'
import { OneBot11Adapter } from './onebot11.js'
import { QqOfficialAdapter } from './qq-official.js'
import { TelegramAdapter } from './telegram.js'
import { WebhookAdapter } from './webhook.js'

export function createEnabledAdapters({
  config,
  bus,
  store,
  gateway,
  log = console.log,
}: {
  config: BridgeConfig
  bus: MessageBus
  store: BridgeStore
  gateway: GatewayLike
  log?: Logger
}): BaseAdapter[] {
  const instances: BaseAdapter[] = []
  const common = { rootConfig: config, bus, store, gateway, log }

  if (config.adapters.webhook.enabled) {
    instances.push(new WebhookAdapter({ ...common, config: config.adapters.webhook }))
  }
  if (config.adapters.onebot11.enabled) {
    instances.push(new OneBot11Adapter({ ...common, config: config.adapters.onebot11 }))
  }
  if (config.adapters.telegram.enabled) {
    instances.push(new TelegramAdapter({ ...common, config: config.adapters.telegram }))
  }
  if (config.adapters.discord.enabled) {
    instances.push(new DiscordAdapter({ ...common, config: config.adapters.discord }))
  }
  if (config.adapters.feishu.enabled) {
    instances.push(new FeishuAdapter({ ...common, config: config.adapters.feishu }))
  }
  if (config.adapters.qqOfficial.enabled) {
    instances.push(new QqOfficialAdapter({ ...common, config: config.adapters.qqOfficial }))
  }
  return instances
}
