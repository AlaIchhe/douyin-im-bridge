import type { TelegramAdapterConfig } from '../config.js'
import { SLASH_COMMANDS } from '../core/commands.js'
import type { FetchLike, InboundEvent, SystemAlert } from '../types.js'
import { BaseAdapter, type BaseAdapterOptions } from './base.js'

export interface TelegramMessage {
  message_id: number
  chat: { id: number | string }
  from?: { id: number | string; is_bot?: boolean }
  message_thread_id?: number
  reply_to_message?: { message_id?: number }
  text?: string
}

interface TelegramUpdate {
  update_id: number
  message?: TelegramMessage
}

/**
 * Bidirectional Telegram Bot Adapter (native fetch long-polling + automatic setMyCommands).
 */
export class TelegramAdapter extends BaseAdapter<TelegramAdapterConfig> {
  private readonly fetchImpl: FetchLike
  private stopped = false
  private pollTimer: NodeJS.Timeout | null = null
  private offset = 0

  constructor(opts: Omit<BaseAdapterOptions<TelegramAdapterConfig>, 'name'> & { fetchImpl?: FetchLike }) {
    super({ ...opts, name: 'telegram' })
    this.fetchImpl = opts.fetchImpl || fetch
  }

  #apiUrl(method: string): string {
    const base = (this.config.apiBase || 'https://api.telegram.org').replace(/\/$/, '')
    return `${base}/bot${this.config.botToken}/${method}`
  }

  async apiCall<T = unknown>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
    const r = await this.fetchImpl(this.#apiUrl(method), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(35000),
    })
    const data = (await r.json()) as { ok?: boolean; result?: T; description?: string }
    if (!r.ok || !data.ok) {
      throw new Error(`Telegram ${method} failed: ${data.description || r.status}`)
    }
    return data.result as T
  }

  override async start(): Promise<void> {
    if (!this.config.botToken) throw new Error('telegram.botToken is required')
    await super.start()
    this.stopped = false
    const saved = this.store.getKv('telegram:offset')
    if (saved) this.offset = Number(saved) || 0
    await this.registerCommands().catch((err: unknown) => {
      this.log(`[adapter:telegram] setMyCommands skipped: ${err instanceof Error ? err.message : String(err)}`)
    })
    this.#schedulePoll(200)
    this.log(`[adapter:telegram] started (chatId=${this.config.chatId}, useTopics=${Boolean(this.config.useTopics)})`)
  }

  async registerCommands(): Promise<unknown> {
    return this.apiCall('setMyCommands', { commands: SLASH_COMMANDS })
  }

  #schedulePoll(delayMs: number): void {
    if (this.stopped) return
    this.pollTimer = setTimeout(async () => {
      try {
        await this.pollOnce()
      } catch (err) {
        this.log(`[adapter:telegram] poll error: ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        this.#schedulePoll(this.config.pollIntervalMs || 1500)
      }
    }, delayMs)
  }

  async pollOnce(): Promise<void> {
    const updates = await this.apiCall<TelegramUpdate[]>('getUpdates', {
      offset: this.offset,
      timeout: 20,
      allowed_updates: ['message'],
    })
    for (const u of updates) {
      if (u.update_id >= this.offset) {
        this.offset = u.update_id + 1
        this.store.setKv('telegram:offset', String(this.offset))
      }
      if (u.message) {
        await this.handleUpdateMessage(u.message)
      }
    }
  }

  async handleUpdateMessage(msg: TelegramMessage): Promise<void> {
    if (!msg.text || msg.from?.is_bot) return
    if (this.config.chatId && String(msg.chat?.id) !== String(this.config.chatId)) return
    if (!this.isAllowedUser(msg.from?.id, this.config.allowedUserIds)) return

    const replyId = msg.reply_to_message?.message_id ? String(msg.reply_to_message.message_id) : null
    const topicId = this.config.useTopics && msg.message_thread_id ? String(msg.message_thread_id) : null

    try {
      const reply = await this.handleExternalText({
        text: msg.text,
        replyToExternalId: replyId,
        topicId,
        contextId: String(msg.chat.id),
      })
      if (typeof reply === 'string') {
        await this.apiCall('sendMessage', {
          chat_id: msg.chat.id,
          message_thread_id: msg.message_thread_id || undefined,
          reply_to_message_id: msg.message_id,
          text: reply,
        })
      } else if (reply?.sent && !topicId) {
        await this.apiCall('sendMessage', {
          chat_id: msg.chat.id,
          reply_to_message_id: msg.message_id,
          text: `✅ 已回复 ${reply.result.nickname}`,
        })
      }
    } catch (err) {
      await this.apiCall('sendMessage', {
        chat_id: msg.chat.id,
        message_thread_id: msg.message_thread_id || undefined,
        reply_to_message_id: msg.message_id,
        text: `❌ 发送失败：${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  async #ensureTopic(event: InboundEvent): Promise<number> {
    const existing = this.store.getTopicByUid(this.name, event.senderUid)
    if (existing?.topicId) return Number(existing.topicId)
    const topic = await this.apiCall<{ message_thread_id: number }>('createForumTopic', {
      chat_id: this.config.chatId,
      name: `${event.senderName}`.slice(0, 120),
    })
    const tid = String(topic.message_thread_id)
    this.store.saveTopic(this.name, event.senderUid, tid, event.senderName)
    return Number(tid)
  }

  override async onInbound(event: InboundEvent): Promise<void> {
    if (!this.config.chatId) return
    const payload: Record<string, unknown> = {
      chat_id: this.config.chatId,
      text: this.config.useTopics ? event.text : this.formatInboundText(event),
    }
    if (this.config.useTopics) {
      payload.message_thread_id = await this.#ensureTopic(event)
    }
    const sent = await this.apiCall<{ message_id?: number }>('sendMessage', payload)
    if (sent?.message_id) {
      this.store.saveMessageLink(this.name, String(sent.message_id), event.senderUid, event.conversationId)
    }
  }

  override async onAlert(alert: SystemAlert): Promise<void> {
    if (!this.config.chatId) return
    await this.apiCall('sendMessage', {
      chat_id: this.config.chatId,
      text: `⚠️ [抖音网关告警] ${alert.message}`,
    })
  }

  override async stop(): Promise<void> {
    this.stopped = true
    await super.stop()
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
  }
}
