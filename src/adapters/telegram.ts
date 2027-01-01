import fs from 'node:fs'
import path from 'node:path'
import type { TelegramAdapterConfig } from '../config.js'
import { SLASH_COMMANDS } from '../core/commands.js'
import { downloadExternalFile, downloadExternalImage, downloadExternalVideo } from '../core/share-media.js'
import type { FetchLike, InboundEvent, OutboundMedia, SystemAlert } from '../types.js'
import { BaseAdapter, type BaseAdapterOptions, formatOutboundConfirmation, isBilibiliVideoLinkText } from './base.js'

const TELEGRAM_MAX_UPLOAD_BYTES = 50 * 1024 * 1024

export interface TelegramFileRef {
  file_id: string
  mime_type?: string
  file_name?: string
  file_size?: number
}

export interface TelegramSticker extends TelegramFileRef {
  is_animated?: boolean
  is_video?: boolean
}

export interface TelegramMessage {
  message_id: number
  chat: { id: number | string }
  from?: { id: number | string; is_bot?: boolean }
  message_thread_id?: number
  reply_to_message?: { message_id?: number }
  text?: string
  caption?: string
  photo?: TelegramFileRef[]
  video?: TelegramFileRef
  animation?: TelegramFileRef
  sticker?: TelegramSticker
  document?: TelegramFileRef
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

  #fileUrl(filePath: string): string {
    const base = (this.config.apiBase || 'https://api.telegram.org').replace(/\/$/, '')
    const clean = filePath.replace(/^\/+/, '')
    return `${base}/file/bot${this.config.botToken}/${clean}`
  }

  #isAllowedTelegramFileUrl(raw: string): boolean {
    try {
      const expected = new URL(this.config.apiBase || 'https://api.telegram.org')
      const actual = new URL(raw)
      return actual.origin === expected.origin
    } catch {
      return false
    }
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

  async #apiUpload<T = unknown>(
    method: string,
    fields: Record<string, string | number | undefined>,
    fileField: string,
    bytes: Buffer,
    fileName: string,
    mime: string,
  ): Promise<T> {
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined) form.append(k, String(v))
    }
    form.append(fileField, new Blob([new Uint8Array(bytes)], { type: mime }), fileName)
    const r = await this.fetchImpl(this.#apiUrl(method), {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(90_000),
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

  #extractIncomingMedia(msg: TelegramMessage): { kind: OutboundMedia['kind']; fileId: string } | null {
    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      const best = msg.photo[msg.photo.length - 1]
      if (best?.file_id) return { kind: 'image', fileId: best.file_id }
    }
    if (msg.sticker?.file_id && !msg.sticker.is_animated && !msg.sticker.is_video) {
      return { kind: 'image', fileId: msg.sticker.file_id }
    }
    if (msg.video?.file_id) {
      return { kind: 'video', fileId: msg.video.file_id }
    }
    if (msg.animation?.file_id) {
      const mime = String(msg.animation.mime_type || '')
      return { kind: /^image\//i.test(mime) ? 'image' : 'video', fileId: msg.animation.file_id }
    }
    if (msg.document?.file_id) {
      const mime = String(msg.document.mime_type || '')
      const name = String(msg.document.file_name || '')
      if (/^image\//i.test(mime) || /\.(?:png|jpe?g|gif|webp)$/i.test(name)) {
        return { kind: 'image', fileId: msg.document.file_id }
      }
      if (/^video\//i.test(mime) || /\.(?:mp4|mov|m4v)$/i.test(name)) {
        return { kind: 'video', fileId: msg.document.file_id }
      }
      return { kind: 'file', fileId: msg.document.file_id }
    }
    return null
  }

  async handleUpdateMessage(msg: TelegramMessage): Promise<void> {
    if (msg.from?.is_bot) return
    if (this.config.chatId && String(msg.chat?.id) !== String(this.config.chatId)) return
    if (!this.isAllowedUser(msg.from?.id, this.config.allowedUserIds)) return

    const replyId = msg.reply_to_message?.message_id ? String(msg.reply_to_message.message_id) : null
    const topicId = this.config.useTopics && msg.message_thread_id ? String(msg.message_thread_id) : null
    const contextId = String(msg.chat.id)
    const incomingMedia = this.#extractIncomingMedia(msg)

    if (incomingMedia) {
      const caption = String(msg.caption || '').trim()
      if (caption.startsWith('/')) {
        await this.apiCall('sendMessage', {
          chat_id: msg.chat.id,
          message_thread_id: msg.message_thread_id || undefined,
          reply_to_message_id: msg.message_id,
          text: '未发送：请将指令和媒体分开发送。',
        })
        return
      }
      const target = this.resolveTargetForExternal({ replyToExternalId: replyId, topicId, contextId })
      if (!target) {
        await this.apiCall('sendMessage', {
          chat_id: msg.chat.id,
          message_thread_id: msg.message_thread_id || undefined,
          reply_to_message_id: msg.message_id,
          text: '未找到对应好友，请先 /chat <好友> 或引用好友消息后再发送媒体。',
        })
        return
      }
      if (incomingMedia.kind === 'video') {
        await this.apiCall('sendMessage', {
          chat_id: msg.chat.id,
          message_thread_id: msg.message_thread_id || undefined,
          reply_to_message_id: msg.message_id,
          text: '🎬 收到视频，正在下载并上传，请稍候…',
        }).catch(() => {})
      }
      try {
        const fileMeta = await this.apiCall<{ file_path?: string }>('getFile', { file_id: incomingMedia.fileId })
        if (!fileMeta?.file_path) throw new Error('Telegram 未返回文件下载路径')
        const fileUrl = this.#fileUrl(fileMeta.file_path)
        let media: OutboundMedia
        if (incomingMedia.kind === 'file') {
          media = await downloadExternalFile(fileUrl, msg.document?.file_name, {
            fetchImpl: this.fetchImpl,
            allowedUrl: (u) => this.#isAllowedTelegramFileUrl(u),
          })
        } else if (incomingMedia.kind === 'image') {
          const img = await downloadExternalImage(fileUrl, {
            fetchImpl: this.fetchImpl,
            allowedUrl: (u) => this.#isAllowedTelegramFileUrl(u),
            prefix: 'tg-img',
          })
          media = { kind: 'image', buffer: img.buffer, mimeType: img.mimeType, fileName: img.name }
        } else {
          const video = await downloadExternalVideo(
            fileUrl,
            path.join(this.rootConfig.dataDir || './data', 'telegram-media'),
            {
              fetchImpl: this.fetchImpl,
              allowedUrl: (u) => this.#isAllowedTelegramFileUrl(u),
              prefix: 'tg-video',
            },
          )
          media = { kind: 'video', filePath: video.path, cleanup: true }
        }
        const res = await this.bus.enqueueOutbound({
          uid: target.uid,
          conversationId: target.conversationId,
          text: '',
          media,
          source: this.name,
        })
        if (!topicId || caption) {
          const note = caption ? '（附带文字未随媒体发送）' : ''
          await this.apiCall('sendMessage', {
            chat_id: msg.chat.id,
            message_thread_id: msg.message_thread_id || undefined,
            reply_to_message_id: msg.message_id,
            text: `${formatOutboundConfirmation(res)}${note}`,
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
      return
    }

    if (!msg.text) return
    if (isBilibiliVideoLinkText(msg.text)) {
      await this.apiCall('sendMessage', {
        chat_id: msg.chat.id,
        message_thread_id: msg.message_thread_id || undefined,
        reply_to_message_id: msg.message_id,
        text: '🎬 收到 B 站视频链接，正在下载并上传，请稍候…',
      }).catch(() => {})
    }

    try {
      const reply = await this.handleExternalText({
        text: msg.text,
        replyToExternalId: replyId,
        topicId,
        contextId,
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
          text: formatOutboundConfirmation(reply.result),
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
    const threadId = this.config.useTopics ? await this.#ensureTopic(event) : undefined
    const payload: Record<string, unknown> = {
      chat_id: this.config.chatId,
      text: this.config.useTopics ? event.text : this.formatInboundText(event),
    }
    if (threadId !== undefined) {
      payload.message_thread_id = threadId
    }
    const sent = await this.apiCall<{ message_id?: number }>('sendMessage', payload)
    if (sent?.message_id) {
      this.store.saveMessageLink(this.name, String(sent.message_id), event.senderUid, event.conversationId)
    }
    if (!this.config.shareMediaAutoSend) return
    const mediaItems = await this.resolveInboundMedia(event, this.fetchImpl)
    for (const item of mediaItems) {
      try {
        const bytes = item.buffer ?? (item.path ? fs.readFileSync(item.path) : null)
        if (!bytes || bytes.length === 0) continue
        if (bytes.length > TELEGRAM_MAX_UPLOAD_BYTES) {
          this.log(`[adapter:telegram] media too large (${bytes.length}B), skipping upload`)
          continue
        }
        const method = item.kind === 'video' ? 'sendVideo' : item.mime === 'image/gif' ? 'sendAnimation' : 'sendPhoto'
        const field = item.kind === 'video' ? 'video' : item.mime === 'image/gif' ? 'animation' : 'photo'
        const uploaded = await this.#apiUpload<{ message_id?: number }>(
          method,
          { chat_id: this.config.chatId, message_thread_id: threadId },
          field,
          bytes,
          item.fileName,
          item.mime,
        )
        if (uploaded?.message_id) {
          this.store.saveMessageLink(this.name, String(uploaded.message_id), event.senderUid, event.conversationId)
        }
      } catch (err) {
        this.log(
          `[adapter:telegram] inbound media upload failed (${item.kind}): ${err instanceof Error ? err.message : String(err)}`,
        )
      }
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
