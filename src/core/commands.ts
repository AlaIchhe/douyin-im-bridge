import type { BridgeConfig, DailySparkPluginConfig } from '../config.js'
import {
  formatLocalDateTime,
  formatLocalDay,
  getSparkRuntimeState,
  normalizeEpochMs,
  pickRandomRunAt,
  saveSparkFriends,
  setSparkEnabled,
} from '../plugins/daily-spark.js'
import type { GatewayLike, HistoryMessage, PeerInfo } from '../types.js'
import type { MessageBus } from './bus.js'
import { formatDynamicCard } from './dynamic-card.js'
import { parseCommentCard } from './share-media.js'
import type { BridgeStore } from './store.js'

export interface SlashCommandMeta {
  command: string
  description: string
}

/**
 * Standard slash command catalog (also registered via Telegram setMyCommands).
 */
export const SLASH_COMMANDS: readonly SlashCommandMeta[] = [
  { command: 'help', description: '查看全部斜杠指令帮助' },
  { command: 'status', description: '查看网关、SDK、CDP 与火花状态' },
  { command: 'friends', description: '列出抖音好友（支持关键词筛选）' },
  { command: 'refresh', description: '立即重新同步抖音好友列表' },
  { command: 'to', description: '发送私信：/to <别名|UID|昵称> <内容>' },
  { command: 'chat', description: '锁定默认私聊对象，后续直接发消息' },
  { command: 'unfocus', description: '取消当前锁定的默认私聊对象' },
  { command: 'history', description: '查看聊天记录：/history [好友] [条数]' },
  { command: 'alias', description: '设置好友别名：/alias <好友> <别名>' },
  { command: 'aliases', description: '查看所有已设置的好友别名' },
  { command: 'unalias', description: '删除好友别名：/unalias <别名>' },
  { command: 'spark', description: '管理每日随机续火花（status/list/add/remove/on/off/send/reroll）' },
  { command: 'mute', description: '静音好友的入站转发通知' },
  { command: 'unmute', description: '取消静音好友' },
  { command: 'muted', description: '查看已静音的好友列表' },
  { command: 'dryrun', description: '演练发送校验（不输入不发消息）' },
  { command: 'whoami', description: '查看当前账号 UID 与会话上下文' },
]

export interface ParsedSlashCommand {
  name: string
  rest: string
}

const COMMAND_HEAD_REGEX = /^[/!]([a-zA-Z][a-zA-Z0-9_-]*)(?:@[a-zA-Z0-9_]+)?$/

/**
 * Parses `/cmd@bot arg1 arg2` or `!cmd arg1 arg2` in linear O(n) time, preserving multiline bodies.
 */
export function parseSlashCommand(input: string): ParsedSlashCommand | null {
  const raw = String(input || '').trim()
  if (!raw || (raw[0] !== '/' && raw[0] !== '!')) return null
  const wsIdx = raw.search(/\s/)
  const head = wsIdx === -1 ? raw : raw.slice(0, wsIdx)
  const rest = wsIdx === -1 ? '' : raw.slice(wsIdx).trim()
  const match = COMMAND_HEAD_REGEX.exec(head)
  if (!match?.[1]) return null
  return { name: match[1].toLowerCase(), rest }
}

function splitFirstToken(str: string): [string, string] {
  const trimmed = String(str || '').trim()
  if (!trimmed) return ['', '']
  const wsIdx = trimmed.search(/\s/)
  if (wsIdx === -1) return [trimmed, '']
  return [trimmed.slice(0, wsIdx), trimmed.slice(wsIdx).trim()]
}

function formatHistoryMessage(m: HistoryMessage, ownerUid: string, peerLabel: string, tzOffsetHours: number): string {
  const ts = normalizeEpochMs(m.createTime) ?? 0
  const timeStr = ts ? formatLocalDateTime(ts, tzOffsetHours).slice(5, 16) : '--:--'
  const who = String(m.senderUid) === String(ownerUid) ? '我' : peerLabel
  let text = String(m.content || '')
  const card = parseCommentCard(text)?.title ?? formatDynamicCard(text, String(m.senderUid) === String(ownerUid))
  if (card) return `[${timeStr}] ${who}: ${card.replaceAll('\n', ' ').slice(0, 120)}`
  try {
    const obj = JSON.parse(text) as {
      text?: string
      content_title?: string
      title?: string
      itemId?: string | number
      item_id?: string | number
    }
    const shareId = obj.itemId ?? obj.item_id
    text =
      obj.content_title || obj.title || obj.text || (shareId ? `[作品] https://www.douyin.com/video/${shareId}` : text)
  } catch {}
  return `[${timeStr}] ${who}: ${text.slice(0, 120)}`
}

export class CommandEngine {
  readonly adapterName: string
  readonly store: BridgeStore
  readonly bus: MessageBus
  readonly gateway: GatewayLike
  readonly rootConfig: Partial<BridgeConfig>

  constructor({
    adapterName,
    store,
    bus,
    gateway,
    rootConfig = {},
  }: {
    adapterName: string
    store: BridgeStore
    bus: MessageBus
    gateway: GatewayLike
    rootConfig?: Partial<BridgeConfig>
  }) {
    this.adapterName = adapterName
    this.store = store
    this.bus = bus
    this.gateway = gateway
    this.rootConfig = rootConfig
  }

  get tzOffsetHours(): number {
    return Number(this.rootConfig.timezoneOffsetHours ?? 8)
  }

  get sparkConfig(): Partial<DailySparkPluginConfig> {
    return this.rootConfig.plugins?.dailySpark ?? {}
  }

  focusKey(contextId = 'default'): string {
    return `focus:${this.adapterName}:${contextId}`
  }

  getFocusedUid(contextId = 'default'): string | null {
    return this.store.getKv(this.focusKey(contextId))
  }

  setFocusedUid(uid: string, contextId = 'default'): void {
    this.store.setKv(this.focusKey(contextId), String(uid))
  }

  clearFocusedUid(contextId = 'default'): boolean {
    return this.store.deleteKv(this.focusKey(contextId))
  }

  #resolvePeerOrThrow(query: string): PeerInfo {
    const q = String(query || '').trim()
    if (!q) throw new Error('缺少好友标识（支持别名 / UID / 昵称）')
    const resolved = this.gateway.resolveTarget ? this.gateway.resolveTarget({ query: q }) : null
    if (resolved) return resolved
    const aliasedUid = this.store.resolveAlias(q)
    const list = this.gateway.listFriends()
    const hit =
      list.find((f) => String(f.uid) === String(aliasedUid || q) || f.conversationId === q || f.nickname === q) ||
      this.store.findPeer(q)
    if (!hit) throw new Error(`未找到好友：${q}`)
    return hit
  }

  #label(uid: string): string {
    if (this.gateway.formatPeerLabel) return this.gateway.formatPeerLabel(uid)
    const aliases = this.store.getAliasesForUid(String(uid))
    const f = this.gateway.listFriends().find((x) => String(x.uid) === String(uid))
    const base = f?.nickname || String(uid)
    return aliases[0] && aliases[0] !== base ? `${aliases[0]} (${base})` : aliases[0] || base
  }

  async execute(
    rawText: string,
    {
      topicId = null,
      contextId = 'default',
      now = Date.now(),
    }: { topicId?: string | null; contextId?: string; now?: number } = {},
  ): Promise<string | null> {
    const parsed = parseSlashCommand(rawText)
    if (!parsed) return null

    const { name, rest } = parsed

    switch (name) {
      case 'help':
      case 'h':
        return this.#cmdHelp()
      case 'status':
        return this.#cmdStatus(contextId, now)
      case 'whoami':
        return this.#cmdWhoami(topicId, contextId)
      case 'friends':
      case 'ls':
        return this.#cmdFriends(rest)
      case 'refresh':
        return this.#cmdRefresh()
      case 'to':
      case 'send':
        return this.#cmdTo(rest)
      case 'chat':
      case 'use':
      case 'focus':
        return this.#cmdFocus(rest, contextId)
      case 'unfocus':
      case 'exit':
      case 'blur':
        return this.#cmdUnfocus(contextId)
      case 'history':
      case 'hist':
        return this.#cmdHistory(rest, topicId, contextId)
      case 'alias':
        return this.#cmdAlias(rest)
      case 'aliases':
        return this.#cmdAliases()
      case 'unalias':
        return this.#cmdUnalias(rest)
      case 'mute':
        return this.#cmdMute(rest)
      case 'unmute':
        return this.#cmdUnmute(rest)
      case 'muted':
        return this.#cmdMuted()
      case 'dryrun':
        return this.#cmdDryRun(rest)
      case 'spark':
        return this.#cmdSpark(rest, now)
      default:
        return `未知指令 /${name}，输入 /help 查看全部可用斜杠指令。`
    }
  }

  #cmdHelp(): string {
    return [
      '📖 douyin-im-bridge 指令列表（支持 / 或 ! 前缀）：',
      '',
      '【收发与会话】',
      '• /to <好友> <内容>  向指定好友发送私信（支持别名/UID/昵称；B站视频链接会自动下载并以视频发送）',
      '• /chat <好友>       锁定默认聊天对象，后续直接发纯文本即发送',
      '• /unfocus           取消默认锁定对象',
      '• /history [好友] [条数]  查看最近聊天记录（默认 5 条，最多 20 条）',
      '• /dryrun <好友> <内容>   无损发送演练（不输入不发消息，仅校验）',
      '',
      '【好友与别名】',
      '• /friends [关键词]  查看抖音好友列表（含别名与静音标记）',
      '• /refresh           立即重新同步抖音好友列表',
      '• /alias <好友> <别名>  为好友绑定短别名',
      '• /aliases           查看所有已设置别名',
      '• /unalias <别名>    删除别名',
      '• /mute <好友> / /unmute <好友> / /muted  静音控制',
      '',
      '【每日随机续火花】',
      '• /spark [status]    查看开关状态与今日随机触发时间',
      '• /spark list        查看自动续火花好友名单',
      '• /spark add <好友> [文案]   加入/更新续火花名单（默认 🔥）',
      '• /spark remove <好友>       移出续火花名单',
      '• /spark on | off    运行时开启或暂停每日自动续火花',
      '• /spark send <好友> [文案]  立即发送一次火花',
      '• /spark reroll      重抽今日随机发送时间（仅今日未执行时）',
      '',
      '【诊断】',
      '• /status            查看网关健康与连接状态',
      '• /whoami            查看当前账号 UID 与锁定上下文',
    ].join('\n')
  }

  async #cmdStatus(contextId: string, now: number): Promise<string> {
    const h = await this.gateway.getHealth()
    const focused = this.getFocusedUid(contextId)
    const { enabled, friends } = getSparkRuntimeState(this.store, this.sparkConfig)
    const todayStr = formatLocalDay(now, this.tzOffsetHours)
    const sched = this.store.getSparkSchedule(todayStr)
    const sparkLine = !enabled
      ? '已暂停'
      : sched?.done
        ? `今日已完成 (${todayStr})`
        : sched
          ? `待执行 ${formatLocalDateTime(sched.runAt, this.tzOffsetHours)}`
          : '待抽取时间'
    return [
      '📊 抖音网关状态：',
      `• 账号 UID: ${h.ownerUid || '(未知)'}`,
      `• SDK 接收: ${h.sdkConnected ? '✅ 在线' : '❌ 离线'}`,
      `• Chrome CDP: ${h.cdp?.reachable ? (h.cdp.loggedIn ? '✅ 已登录' : '⚠️ 未登录') : '❌ 不可达'}`,
      `• 已同步好友: ${h.friendsCount} 人`,
      `• 出站队列: ${h.queueDepth} 条`,
      `• 当前锁定对话: ${focused ? this.#label(focused) : '无'}`,
      `• 每日续火花: ${sparkLine}（名单 ${friends.length} 人）`,
    ].join('\n')
  }

  #cmdWhoami(topicId: string | null, contextId: string): string {
    const focused = this.getFocusedUid(contextId)
    const topicPeer = topicId ? this.store.getUidByTopic(this.adapterName, topicId) : null
    return [
      `👤 当前抖音账号 UID: ${this.gateway.ownerUid || '(未知)'}`,
      `🔌 当前适配器: ${this.adapterName}`,
      `📌 当前锁定好友: ${focused ? `${this.#label(focused)} (${focused})` : '无'}`,
      `🧵 当前话题绑定: ${topicPeer ? `${this.#label(topicPeer.uid)} (${topicPeer.uid})` : '无'}`,
    ].join('\n')
  }

  #cmdFriends(keyword: string): string {
    const kw = String(keyword || '')
      .trim()
      .toLowerCase()
    const list = this.gateway.listFriends()
    const filtered = list.filter((f) => {
      if (!kw) return true
      const aliases = this.store.getAliasesForUid(f.uid)
      return (
        String(f.uid).toLowerCase().includes(kw) ||
        String(f.nickname || '')
          .toLowerCase()
          .includes(kw) ||
        aliases.some((a) => a.toLowerCase().includes(kw))
      )
    })
    if (!filtered.length) {
      return kw ? `未找到匹配「${keyword}」的好友。` : '暂无已同步的抖音好友。'
    }
    const lines = filtered.map((f, i) => {
      const aliases = this.store.getAliasesForUid(f.uid)
      const muted = this.store.isPeerMuted(f.uid) ? ' [静音]' : ''
      const aliasTag = aliases.length ? ` [别名: ${aliases.join(',')}]` : ''
      return `${i + 1}. ${f.nickname} (uid: ${f.uid})${aliasTag}${muted}`
    })
    return `👥 抖音好友列表（${filtered.length} 人）：\n${lines.join('\n')}`
  }

  async #cmdRefresh(): Promise<string> {
    if (!this.gateway.refreshFriends) {
      return '当前网关不支持手动刷新好友列表。'
    }
    const list = await this.gateway.refreshFriends()
    return `🔄 已重新同步好友列表，当前共 ${list.length} 位好友。`
  }

  async #cmdTo(rest: string): Promise<string> {
    const [target, body] = splitFirstToken(rest)
    if (!target || !body) {
      return '用法：/to <别名|UID|昵称> <消息内容>'
    }
    const peer = this.#resolvePeerOrThrow(target)
    const res = await this.bus.enqueueOutbound({
      uid: peer.uid,
      conversationId: peer.conversationId,
      text: body,
      source: this.adapterName,
    })
    if (res.mediaKind === 'video') {
      return `✅ 已发送视频给 ${this.#label(res.uid || peer.uid)}${res.mediaTitle ? `：${res.mediaTitle}` : ''}`
    }
    return `✅ 已发送给 ${this.#label(res.uid || peer.uid)} (msgId: ${res.serverMessageId})`
  }

  #cmdFocus(rest: string, contextId: string): string {
    const [target] = splitFirstToken(rest)
    if (!target) {
      const current = this.getFocusedUid(contextId)
      return current
        ? `📌 当前已锁定：${this.#label(current)} (${current})。\n发送 /unfocus 取消锁定，或 /chat <好友> 切换。`
        : '用法：/chat <别名|UID|昵称>（锁定后直接发文本即可回复该好友）'
    }
    const peer = this.#resolvePeerOrThrow(target)
    this.setFocusedUid(peer.uid, contextId)
    return `📌 已锁定默认聊天对象：${this.#label(peer.uid)} (${peer.uid})。\n接下来直接发消息将自动发给对方，发 /unfocus 退出。`
  }

  #cmdUnfocus(contextId: string): string {
    const existed = this.clearFocusedUid(contextId)
    return existed ? '✅ 已取消默认聊天对象锁定。' : '当前未锁定任何聊天对象。'
  }

  async #cmdHistory(rest: string, topicId: string | null, contextId: string): Promise<string> {
    const parts = rest ? rest.split(/\s+/).filter(Boolean) : []
    let targetQuery = ''
    let count = 5

    const firstPart = parts[0]
    const secondPart = parts[1]

    if (parts.length === 0) {
      const topicPeer = topicId ? this.store.getUidByTopic(this.adapterName, topicId) : null
      targetQuery = topicPeer?.uid || this.getFocusedUid(contextId) || ''
    } else if (parts.length === 1 && firstPart && /^\d{1,2}$/.test(firstPart)) {
      count = Math.min(20, Math.max(1, Number(firstPart)))
      const topicPeer = topicId ? this.store.getUidByTopic(this.adapterName, topicId) : null
      targetQuery = topicPeer?.uid || this.getFocusedUid(contextId) || ''
    } else if (firstPart) {
      targetQuery = firstPart
      if (secondPart && /^\d+$/.test(secondPart)) {
        count = Math.min(20, Math.max(1, Number(secondPart)))
      }
    }

    if (!targetQuery) {
      return '用法：/history <别名|UID|昵称> [条数]（在已锁定会话或话题内可省略好友名）'
    }

    const peer = this.#resolvePeerOrThrow(targetQuery)
    const hist = await this.gateway.getChatHistory({ uid: peer.uid }, count)
    if (!hist?.length) {
      return `📜 与 ${this.#label(peer.uid)} 暂无历史消息。`
    }
    const label = this.#label(peer.uid)
    const sorted = [...hist]
      .sort((a, b) => (normalizeEpochMs(a.createTime) ?? 0) - (normalizeEpochMs(b.createTime) ?? 0))
      .slice(-count)
    const lines = sorted.map((m) => formatHistoryMessage(m, this.gateway.ownerUid, label, this.tzOffsetHours))
    return `📜 与 ${label} 的最近 ${lines.length} 条记录：\n${lines.join('\n')}`
  }

  #cmdAlias(rest: string): string {
    const [target, alias] = splitFirstToken(rest)
    if (!target || !alias || /\s/.test(alias)) {
      return '用法：/alias <好友UID|昵称> <短别名（不含空格）>'
    }
    const peer = this.#resolvePeerOrThrow(target)
    this.store.setAlias(alias, peer.uid)
    return `🏷️ 已设置别名：${alias} → ${peer.nickname} (${peer.uid})`
  }

  #cmdAliases(): string {
    const rows = this.store.listAliases()
    if (!rows.length) return '暂未设置任何好友别名，使用 /alias <好友> <别名> 添加。'
    return `🏷️ 已设置别名：\n${rows.map((r) => `• ${r.alias} → ${r.uid}`).join('\n')}`
  }

  #cmdUnalias(rest: string): string {
    const [alias] = splitFirstToken(rest)
    if (!alias) return '用法：/unalias <别名>'
    const ok = this.store.removeAlias(alias)
    return ok ? `✅ 已删除别名：${alias}` : `未找到别名：${alias}`
  }

  #cmdMute(rest: string): string {
    const [target] = splitFirstToken(rest)
    if (!target) return '用法：/mute <别名|UID|昵称>'
    const peer = this.#resolvePeerOrThrow(target)
    this.store.mutePeer(peer.uid)
    return `🔇 已静音 ${this.#label(peer.uid)} (${peer.uid})，不再转发其入站消息。`
  }

  #cmdUnmute(rest: string): string {
    const [target] = splitFirstToken(rest)
    if (!target) return '用法：/unmute <别名|UID|昵称>'
    const peer = this.#resolvePeerOrThrow(target)
    const ok = this.store.unmutePeer(peer.uid)
    return ok ? `🔔 已取消静音 ${this.#label(peer.uid)}。` : `${this.#label(peer.uid)} 当前未被静音。`
  }

  #cmdMuted(): string {
    const rows = this.store.listMutedPeers()
    if (!rows.length) return '当前没有已静音的好友。'
    return `🔇 已静音好友：\n${rows.map((r) => `• ${this.#label(r.uid)} (${r.uid})`).join('\n')}`
  }

  async #cmdDryRun(rest: string): Promise<string> {
    const [target, body] = splitFirstToken(rest)
    if (!target || !body) {
      return '用法：/dryrun <别名|UID|昵称> <演练内容>'
    }
    const peer = this.#resolvePeerOrThrow(target)
    const res = await this.bus.enqueueOutbound({
      uid: peer.uid,
      conversationId: peer.conversationId,
      text: body,
      dryRun: true,
      source: `${this.adapterName}:dryrun`,
    })
    const mediaNote =
      res.mediaKind === 'video'
        ? `\n🎬 B 站视频：${res.mediaTitle || '（元数据校验通过，正式发送时将下载并上传视频）'}`
        : ''
    return `🧪 演练校验通过（未输入、未发送）：目标 ${this.#label(res.uid || peer.uid)} (${peer.conversationId})${mediaNote}`
  }

  async #cmdSpark(rest: string, now: number): Promise<string> {
    const [sub, subRest] = splitFirstToken(rest)
    const action = (sub || 'status').toLowerCase()
    const state = getSparkRuntimeState(this.store, this.sparkConfig)
    const todayStr = formatLocalDay(now, this.tzOffsetHours)

    if (action === 'status') {
      const recent = this.store.listRecentSparkSchedules(3)
      const schedLines = recent.length
        ? recent.map(
            (r) => `• ${r.day}: ${formatLocalDateTime(r.runAt, this.tzOffsetHours)} [${r.done ? '已完成' : '待执行'}]`,
          )
        : ['• 暂无调度记录']
      return [
        `🔥 每日随机续火花状态：${state.enabled ? '✅ 已开启' : '⏸️ 已暂停'}`,
        `• 时间窗口: ${this.sparkConfig.windowStart || '00:05'} – ${this.sparkConfig.windowEnd || '23:45'}`,
        `• 好友名单: ${state.friends.length} 人`,
        '• 近期计划：',
        ...schedLines,
      ].join('\n')
    }

    if (action === 'list') {
      if (!state.friends.length) return '🔥 续火花名单为空，使用 /spark add <好友> [文案] 添加。'
      return (
        `🔥 续火花名单（${state.friends.length} 人）：\n` +
        state.friends.map((f, i) => `${i + 1}. ${this.#label(f.uid)} (${f.uid}) → ${f.message}`).join('\n')
      )
    }

    if (action === 'on' || action === 'off') {
      const next = action === 'on'
      setSparkEnabled(this.store, next)
      return next ? '✅ 已开启每日随机续火花。' : '⏸️ 已暂停每日随机续火花。'
    }

    if (action === 'add') {
      const [target, msg] = splitFirstToken(subRest)
      if (!target) return '用法：/spark add <别名|UID|昵称> [文案，默认 🔥]'
      const peer = this.#resolvePeerOrThrow(target)
      const text = msg || this.sparkConfig.defaultMessage || '🔥'
      const nextFriends = state.friends.filter((f) => String(f.uid) !== String(peer.uid))
      nextFriends.push({ uid: String(peer.uid), message: text })
      saveSparkFriends(this.store, nextFriends)
      return `✅ 已加入续火花名单：${this.#label(peer.uid)} → ${text}（当前共 ${nextFriends.length} 人）`
    }

    if (action === 'remove' || action === 'rm' || action === 'del') {
      const [target] = splitFirstToken(subRest)
      if (!target) return '用法：/spark remove <别名|UID|昵称>'
      let uid = target
      try {
        uid = this.#resolvePeerOrThrow(target).uid
      } catch {}
      const nextFriends = state.friends.filter((f) => String(f.uid) !== String(uid))
      if (nextFriends.length === state.friends.length) {
        return `续火花名单中未找到：${target}`
      }
      saveSparkFriends(this.store, nextFriends)
      return `✅ 已从续火花名单移出 ${this.#label(uid)}（剩余 ${nextFriends.length} 人）`
    }

    if (action === 'send') {
      const [target, msg] = splitFirstToken(subRest)
      if (!target) return '用法：/spark send <别名|UID|昵称> [文案，默认 🔥]'
      const peer = this.#resolvePeerOrThrow(target)
      const text = msg || this.sparkConfig.defaultMessage || '🔥'
      const res = await this.bus.enqueueOutbound({
        uid: peer.uid,
        conversationId: peer.conversationId,
        text,
        source: `${this.adapterName}:spark-send`,
      })
      return `🔥 已立即向 ${this.#label(peer.uid)} 发送「${text}」(msgId: ${res.serverMessageId})`
    }

    if (action === 'reroll') {
      const runAt = pickRandomRunAt(todayStr, {
        windowStart: this.sparkConfig.windowStart || '00:05',
        windowEnd: this.sparkConfig.windowEnd || '23:45',
        tzOffsetHours: this.tzOffsetHours,
        minMs: now + 60000,
      })
      const updated = this.store.updateSparkScheduleRunAt(todayStr, runAt)
      return `🎲 已重抽今日（${todayStr}）随机触发时间：${formatLocalDateTime(updated.runAt, this.tzOffsetHours)}`
    }

    return '用法：/spark [status|list|add|remove|on|off|send|reroll]'
  }
}
