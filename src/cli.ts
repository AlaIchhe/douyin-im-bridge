#!/usr/bin/env node
import path from 'node:path'
import {
  BridgeApp,
  type BridgeConfig,
  BridgeStore,
  DouyinGateway,
  inspectCdpSession,
  loadConfig,
  MessageBus,
} from './index.js'
import { formatLocalDateTime } from './plugins/daily-spark.js'

interface ParsedArgs {
  cmd: string
  flags: Record<string, string | boolean>
  positional: string[]
}

function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = { cmd: argv[0] || 'start', flags: {}, positional: [] }
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]
    if (!token) continue
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        args.flags[key] = next
        i++
      } else {
        args.flags[key] = true
      }
    } else {
      args.positional.push(token)
    }
  }
  return args
}

async function cmdDoctor(cfg: BridgeConfig): Promise<void> {
  console.log('=== douyin-im-bridge doctor ===')
  console.log('CDP URL:', cfg.douyin.cdpUrl)
  console.log('Auth Mode:', cfg.douyin.authMode)
  try {
    const info = await inspectCdpSession({
      cdpUrl: cfg.douyin.cdpUrl,
      pageUrlPrefix: cfg.douyin.pageUrlPrefix,
    })
    console.log('CDP Reachable:', info.reachable)
    console.log('Web Logged In:', info.loggedIn)
    console.log('Cookies Count:', info.cookiesCount ?? 0)
    console.log('Detected Owner UID:', info.ownerUid || '(none)')
    console.log('Visible Web Conversations:', info.webConversationIds?.length ?? 0)
    if (info.error) console.log('Note:', info.error)
  } catch (err) {
    console.error('CDP Check Failed:', err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  }
}

async function cmdFriends(cfg: BridgeConfig): Promise<void> {
  const store = new BridgeStore(':memory:')
  const bus = new MessageBus({ store })
  const gateway = new DouyinGateway({ config: cfg, store, bus, log: () => {} })
  try {
    await gateway.start()
    const friends = gateway.listFriends()
    console.table(friends.map((f) => ({ uid: f.uid, nickname: f.nickname, conversationId: f.conversationId })))
  } finally {
    await gateway.stop()
    store.close()
  }
}

async function cmdSend(cfg: BridgeConfig, flags: Record<string, string | boolean>): Promise<void> {
  const uid = typeof flags.uid === 'string' ? flags.uid : typeof flags.to === 'string' ? flags.to : ''
  const text = typeof flags.text === 'string' ? flags.text : ''
  const dryRun = Boolean(flags['dry-run'])
  if (!uid || !text) {
    console.error('Usage: douyin-im-bridge send --uid <uid|nickname> --text <message> [--dry-run]')
    process.exit(2)
  }
  const store = new BridgeStore(':memory:')
  const bus = new MessageBus({ store })
  const gateway = new DouyinGateway({ config: cfg, store, bus, log: () => {} })
  try {
    await gateway.start()
    const res = await bus.enqueueOutbound({ query: uid, text, dryRun, source: 'cli' })
    console.log(JSON.stringify(res, null, 2))
  } finally {
    await gateway.stop()
    store.close()
  }
}

function cmdSparkStatus(cfg: BridgeConfig): void {
  const dbPath = path.join(cfg.dataDir, 'bridge.db')
  const store = new BridgeStore(dbPath)
  try {
    const rows = store.listRecentSparkSchedules(10)
    if (!rows.length) {
      console.log('No spark schedules recorded yet.')
      return
    }
    for (const r of rows) {
      console.log(
        `${r.day}  runAt=${formatLocalDateTime(r.runAt, cfg.timezoneOffsetHours)}  done=${Boolean(r.done)}  summary=${r.summary || '-'}`,
      )
    }
  } finally {
    store.close()
  }
}

async function cmdStart(cfg: BridgeConfig): Promise<void> {
  const app = new BridgeApp({ config: cfg })
  const shutdown = async (): Promise<void> => {
    await app.stop()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
  await app.start()
}

const { cmd, flags } = parseArgs(process.argv.slice(2))
const cfgPath = typeof flags.config === 'string' ? flags.config : undefined
const cfg = loadConfig(cfgPath)

if (cmd === 'doctor') {
  await cmdDoctor(cfg)
} else if (cmd === 'friends') {
  await cmdFriends(cfg)
} else if (cmd === 'send') {
  await cmdSend(cfg, flags)
} else if (cmd === 'spark-status') {
  cmdSparkStatus(cfg)
} else if (cmd === 'start') {
  await cmdStart(cfg)
} else {
  console.log('Usage: douyin-im-bridge <start|doctor|friends|send|spark-status> [--config path/to/config.json]')
  process.exit(1)
}
