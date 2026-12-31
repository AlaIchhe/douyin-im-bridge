import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

const HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/

const SparkFriendSchema = z.object({
  uid: z.string().min(1),
  message: z.string().default('🔥'),
})

export const BridgeConfigSchema = z.object({
  dataDir: z.string().default('./data'),
  timezoneOffsetHours: z.number().min(-12).max(14).default(8),
  douyin: z
    .object({
      cdpUrl: z.string().url().default('http://127.0.0.1:33818'),
      pageUrlPrefix: z.string().url().default('https://www.douyin.com/'),
      authMode: z.enum(['cdp', 'cookie-file']).default('cdp'),
      ownerUid: z.string().default(''),
      cookieFile: z.string().default(''),
      deviceId: z.string().default(''),
      sendMinIntervalMs: z.number().int().min(0).default(2000),
      verifyDelivery: z.boolean().default(true),
      allowScrollSearch: z.boolean().default(true),
    })
    .default(() => ({
      cdpUrl: 'http://127.0.0.1:33818',
      pageUrlPrefix: 'https://www.douyin.com/',
      authMode: 'cdp' as const,
      ownerUid: '',
      cookieFile: '',
      deviceId: '',
      sendMinIntervalMs: 2000,
      verifyDelivery: true,
      allowScrollSearch: true,
    })),
  adapters: z
    .object({
      webhook: z
        .object({
          enabled: z.boolean().default(false),
          host: z.string().default('127.0.0.1'),
          port: z.number().int().min(0).max(65535).default(18080),
          token: z.string().default(''),
          webhookUrl: z.string().default(''),
          webhookSecret: z.string().default(''),
          shareMediaAutoSend: z.boolean().default(false),
        })
        .default(() => ({
          enabled: false,
          host: '127.0.0.1',
          port: 18080,
          token: '',
          webhookUrl: '',
          webhookSecret: '',
          shareMediaAutoSend: false,
        })),
      telegram: z
        .object({
          enabled: z.boolean().default(false),
          botToken: z.string().default(''),
          apiBase: z.string().default('https://api.telegram.org'),
          chatId: z.union([z.string(), z.number()]).transform(String).default(''),
          useTopics: z.boolean().default(false),
          allowedUserIds: z.array(z.union([z.string(), z.number()]).transform(String)).default([]),
          pollIntervalMs: z.number().int().min(200).default(1500),
          shareMediaAutoSend: z.boolean().default(false),
        })
        .default(() => ({
          enabled: false,
          botToken: '',
          apiBase: 'https://api.telegram.org',
          chatId: '',
          useTopics: false,
          allowedUserIds: [],
          pollIntervalMs: 1500,
          shareMediaAutoSend: false,
        })),
      onebot11: z
        .object({
          enabled: z.boolean().default(false),
          mode: z.enum(['bridge-client', 'onebot-server']).default('bridge-client'),
          wsUrl: z.string().default('ws://127.0.0.1:3001'),
          accessToken: z.string().default(''),
          targetType: z.enum(['private', 'group']).default('private'),
          targetId: z.union([z.string(), z.number()]).transform(String).default(''),
          allowedUserIds: z.array(z.union([z.string(), z.number()]).transform(String)).default([]),
          serverHost: z.string().default('127.0.0.1'),
          serverPort: z.number().int().min(0).max(65535).default(18081),
          shareMediaAutoSend: z.boolean().default(false),
        })
        .default(() => ({
          enabled: false,
          mode: 'bridge-client' as const,
          wsUrl: 'ws://127.0.0.1:3001',
          accessToken: '',
          targetType: 'private' as const,
          targetId: '',
          allowedUserIds: [],
          serverHost: '127.0.0.1',
          serverPort: 18081,
          shareMediaAutoSend: false,
        })),
      discord: z
        .object({
          enabled: z.boolean().default(false),
          botToken: z.string().default(''),
          channelId: z.string().default(''),
          gatewayUrl: z.string().optional(),
          useThreads: z.boolean().default(true),
          allowedUserIds: z.array(z.union([z.string(), z.number()]).transform(String)).default([]),
          shareMediaAutoSend: z.boolean().default(false),
        })
        .default(() => ({
          enabled: false,
          botToken: '',
          channelId: '',
          useThreads: true,
          allowedUserIds: [],
          shareMediaAutoSend: false,
        })),
      feishu: z
        .object({
          enabled: z.boolean().default(false),
          appId: z.string().default(''),
          appSecret: z.string().default(''),
          receiveIdType: z.string().default('open_id'),
          receiveId: z.string().default(''),
          verificationToken: z.string().default(''),
          callbackHost: z.string().default('127.0.0.1'),
          callbackPort: z.number().int().min(0).max(65535).default(18082),
          allowedOpenIds: z.array(z.string()).default([]),
          shareMediaAutoSend: z.boolean().default(false),
        })
        .default(() => ({
          enabled: false,
          appId: '',
          appSecret: '',
          receiveIdType: 'open_id',
          receiveId: '',
          verificationToken: '',
          callbackHost: '127.0.0.1',
          callbackPort: 18082,
          allowedOpenIds: [],
          shareMediaAutoSend: false,
        })),
      qqOfficial: z
        .object({
          enabled: z.boolean().default(false),
          appId: z.string().default(''),
          secret: z.string().default(''),
          openid: z.string().default(''),
          shareMediaAutoSend: z.boolean().default(false),
          wsEnabled: z.boolean().default(true),
          gatewayUrl: z.string().optional(),
          intents: z
            .number()
            .int()
            .min(0)
            .default(1 << 25),
          callbackHost: z.string().default('127.0.0.1'),
          callbackPort: z.number().int().min(0).max(65535).default(0),
        })
        .default(() => ({
          enabled: false,
          appId: '',
          secret: '',
          openid: '',
          shareMediaAutoSend: false,
          wsEnabled: true,
          intents: 1 << 25,
          callbackHost: '127.0.0.1',
          callbackPort: 0,
        })),
    })
    .default(() => ({
      webhook: {
        enabled: false,
        host: '127.0.0.1',
        port: 18080,
        token: '',
        webhookUrl: '',
        webhookSecret: '',
        shareMediaAutoSend: false,
      },
      telegram: {
        enabled: false,
        botToken: '',
        apiBase: 'https://api.telegram.org',
        chatId: '',
        useTopics: false,
        allowedUserIds: [],
        pollIntervalMs: 1500,
        shareMediaAutoSend: false,
      },
      onebot11: {
        enabled: false,
        mode: 'bridge-client' as const,
        wsUrl: 'ws://127.0.0.1:3001',
        accessToken: '',
        targetType: 'private' as const,
        targetId: '',
        allowedUserIds: [],
        serverHost: '127.0.0.1',
        serverPort: 18081,
        shareMediaAutoSend: false,
      },
      discord: {
        enabled: false,
        botToken: '',
        channelId: '',
        useThreads: true,
        allowedUserIds: [],
        shareMediaAutoSend: false,
      },
      feishu: {
        enabled: false,
        appId: '',
        appSecret: '',
        receiveIdType: 'open_id',
        receiveId: '',
        verificationToken: '',
        callbackHost: '127.0.0.1',
        callbackPort: 18082,
        allowedOpenIds: [],
        shareMediaAutoSend: false,
      },
      qqOfficial: {
        enabled: false,
        appId: '',
        secret: '',
        openid: '',
        shareMediaAutoSend: false,
        wsEnabled: true,
        intents: 1 << 25,
        callbackHost: '127.0.0.1',
        callbackPort: 0,
      },
    })),
  plugins: z
    .object({
      dailySpark: z
        .object({
          enabled: z.boolean().default(false),
          windowStart: z.string().regex(HHMM_REGEX, 'must be HH:MM').default('00:05'),
          windowEnd: z.string().regex(HHMM_REGEX, 'must be HH:MM').default('23:45'),
          defaultMessage: z.string().default('🔥'),
          minJitterMs: z.number().int().min(0).default(5000),
          maxJitterMs: z.number().int().min(0).default(20000),
          friends: z.array(SparkFriendSchema).default([]),
        })
        .default(() => ({
          enabled: false,
          windowStart: '00:05',
          windowEnd: '23:45',
          defaultMessage: '🔥',
          minJitterMs: 5000,
          maxJitterMs: 20000,
          friends: [],
        })),
      authAlert: z
        .object({
          enabled: z.boolean().default(true),
          checkIntervalMs: z.number().int().min(1000).default(300000),
          cooldownMs: z.number().int().min(0).default(3600000),
        })
        .default(() => ({
          enabled: true,
          checkIntervalMs: 300000,
          cooldownMs: 3600000,
        })),
    })
    .default(() => ({
      dailySpark: {
        enabled: false,
        windowStart: '00:05',
        windowEnd: '23:45',
        defaultMessage: '🔥',
        minJitterMs: 5000,
        maxJitterMs: 20000,
        friends: [],
      },
      authAlert: {
        enabled: true,
        checkIntervalMs: 300000,
        cooldownMs: 3600000,
      },
    })),
})

export type BridgeConfig = z.infer<typeof BridgeConfigSchema>
export type WebhookAdapterConfig = BridgeConfig['adapters']['webhook']
export type TelegramAdapterConfig = BridgeConfig['adapters']['telegram']
export type OneBot11AdapterConfig = BridgeConfig['adapters']['onebot11']
export type DiscordAdapterConfig = BridgeConfig['adapters']['discord']
export type FeishuAdapterConfig = BridgeConfig['adapters']['feishu']
export type QqOfficialAdapterConfig = BridgeConfig['adapters']['qqOfficial']
export type DailySparkPluginConfig = BridgeConfig['plugins']['dailySpark']
export type AuthAlertPluginConfig = BridgeConfig['plugins']['authAlert']

export function parseConfig(raw: unknown = {}): BridgeConfig {
  return BridgeConfigSchema.parse(raw)
}

export function loadConfig(configPath?: string, env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const resolved = configPath || env.DOUYIN_BRIDGE_CONFIG || path.resolve(process.cwd(), 'config.json')
  let raw: Record<string, unknown> = {}
  if (fs.existsSync(resolved)) {
    raw = JSON.parse(fs.readFileSync(resolved, 'utf8')) as Record<string, unknown>
  }

  const parsed = parseConfig(raw)

  if (env.DOUYIN_DATA_DIR) parsed.dataDir = env.DOUYIN_DATA_DIR
  if (env.DOUYIN_CDP_URL) parsed.douyin.cdpUrl = env.DOUYIN_CDP_URL
  if (env.DOUYIN_OWNER_UID) parsed.douyin.ownerUid = env.DOUYIN_OWNER_UID
  if (env.DOUYIN_AUTH_MODE === 'cdp' || env.DOUYIN_AUTH_MODE === 'cookie-file') {
    parsed.douyin.authMode = env.DOUYIN_AUTH_MODE
  }
  if (env.DOUYIN_COOKIE_FILE) parsed.douyin.cookieFile = env.DOUYIN_COOKIE_FILE
  if (env.WEBHOOK_TOKEN) parsed.adapters.webhook.token = env.WEBHOOK_TOKEN
  if (env.WEBHOOK_PORT) parsed.adapters.webhook.port = Number(env.WEBHOOK_PORT)
  if (env.TELEGRAM_BOT_TOKEN) parsed.adapters.telegram.botToken = env.TELEGRAM_BOT_TOKEN
  if (env.DISCORD_BOT_TOKEN) parsed.adapters.discord.botToken = env.DISCORD_BOT_TOKEN

  return parseConfig(parsed)
}
