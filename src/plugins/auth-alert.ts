import type { AuthAlertPluginConfig } from '../config.js'
import { BasePlugin, type BasePluginOptions } from './base.js'

/**
 * Monitors Chrome CDP login state and SDK WebSocket connectivity,
 * broadcasting rate-limited alerts to all connected adapters when re-login is needed.
 */
export class AuthAlertPlugin extends BasePlugin<Partial<AuthAlertPluginConfig>> {
  private timer: NodeJS.Timeout | null = null
  private lastAlertAt = 0

  constructor(opts: Omit<BasePluginOptions<Partial<AuthAlertPluginConfig>>, 'name'>) {
    super({ ...opts, name: 'authAlert' })
  }

  async checkOnce(now = Date.now()): Promise<{ alerted: boolean; problems: string[] }> {
    const cooldown = Number(this.config.cooldownMs ?? 3600000)
    const health = await this.gateway.getHealth()
    const problems: string[] = []
    if (!health.sdkConnected) problems.push('IM SDK 接收通道离线')
    if (!health.cdp.reachable) problems.push('Chrome CDP 不可达')
    else if (!health.cdp.loggedIn) problems.push('抖音网页登录态已失效，请打开 noVNC 重新登录')

    if (problems.length > 0 && now - this.lastAlertAt >= cooldown) {
      this.lastAlertAt = now
      this.bus.emitSystemAlert({
        level: 'error',
        code: 'AUTH_OR_HEALTH_DEGRADED',
        message: problems.join('；'),
      })
      return { alerted: true, problems }
    }
    return { alerted: false, problems }
  }

  override async start(): Promise<void> {
    const intervalMs = Math.max(30000, Number(this.config.checkIntervalMs ?? 300000))
    this.timer = setInterval(() => {
      this.checkOnce(Date.now()).catch((err: unknown) => {
        this.log(`[plugin:authAlert] check error: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, intervalMs)
  }

  override async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
