import { describe, expect, it } from 'vitest'
import { loadConfig, parseConfig } from '../src/config.js'

describe('BridgeConfigSchema (Zod 4)', () => {
  it('fills full defaults for empty input', () => {
    const cfg = parseConfig({})
    expect(cfg.dataDir).toBe('./data')
    expect(cfg.timezoneOffsetHours).toBe(8)
    expect(cfg.douyin.authMode).toBe('cdp')
    expect(cfg.adapters.webhook.port).toBe(18080)
    expect(cfg.plugins.dailySpark.windowStart).toBe('00:05')
  })

  it('rejects invalid HH:MM window format', () => {
    expect(() =>
      parseConfig({
        plugins: { dailySpark: { windowStart: '25:99' } },
      }),
    ).toThrow()
  })

  it('applies environment variable overrides cleanly', () => {
    const cfg = loadConfig('/nonexistent/config.json', {
      DOUYIN_CDP_URL: 'http://127.0.0.1:44444',
      WEBHOOK_TOKEN: 'env-secret',
      WEBHOOK_PORT: '19090',
    })
    expect(cfg.douyin.cdpUrl).toBe('http://127.0.0.1:44444')
    expect(cfg.adapters.webhook.token).toBe('env-secret')
    expect(cfg.adapters.webhook.port).toBe(19090)
  })
})
