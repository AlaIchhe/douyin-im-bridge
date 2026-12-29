import type { BridgeConfig } from '../config.js'
import type { MessageBus } from '../core/bus.js'
import type { BridgeStore } from '../core/store.js'
import type { GatewayLike, Logger } from '../types.js'
import { AuthAlertPlugin } from './auth-alert.js'
import type { BasePlugin } from './base.js'
import { DailySparkPlugin } from './daily-spark.js'

export function createEnabledPlugins({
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
}): BasePlugin[] {
  const instances: BasePlugin[] = []
  const common = { rootConfig: config, bus, store, gateway, log }

  // Always mount DailySparkPlugin so runtime `/spark on` works without restart;
  // it remains idle when disabled.
  instances.push(new DailySparkPlugin({ ...common, config: config.plugins.dailySpark }))

  if (config.plugins.authAlert.enabled) {
    instances.push(new AuthAlertPlugin({ ...common, config: config.plugins.authAlert }))
  }
  return instances
}
