import { EventEmitter } from 'node:events'
import type { InboundEvent, OutboundRequest, OutboundResult, SystemAlert } from '../types.js'
import type { BridgeStore } from './store.js'

interface QueueJob {
  request: OutboundRequest
  resolve: (result: OutboundResult) => void
  reject: (err: unknown) => void
}

export type OutboundHandler = (request: OutboundRequest) => Promise<OutboundResult>

/**
 * Decoupled bidirectional message bus with:
 * - Inbound dedup, peer mute filter, & self-echo anti-loop protection
 * - Strictly serialized FIFO outbound queue (protects single Chrome CDP UI tab)
 * - Configurable minimum interval rate limiting between sends
 */
export class MessageBus extends EventEmitter {
  private readonly store?: BridgeStore
  private readonly sendMinIntervalMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private outboundHandler: OutboundHandler | null = null
  private readonly queue: QueueJob[] = []
  private draining = false
  private lastSendTs = 0

  constructor({
    store,
    sendMinIntervalMs = 2000,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  }: {
    store?: BridgeStore
    sendMinIntervalMs?: number
    sleep?: (ms: number) => Promise<void>
  } = {}) {
    super()
    this.store = store
    this.sendMinIntervalMs = sendMinIntervalMs
    this.sleep = sleep
  }

  setOutboundHandler(fn: OutboundHandler): void {
    this.outboundHandler = fn
  }

  emitInbound(event: InboundEvent): boolean {
    if (!event?.conversationId || !event.senderUid) return false
    if (event.ownerUid && String(event.senderUid) === String(event.ownerUid)) {
      return false
    }
    if (this.store?.isPeerMuted(event.senderUid)) {
      return false
    }
    const dedupKey = `in:${event.ownerUid || '0'}:${event.conversationId}:${event.msgId}`
    if (this.store && !this.store.markSeen(dedupKey, 'in', event.conversationId, event.timestamp || Date.now())) {
      return false
    }
    this.emit('inbound', event)
    return true
  }

  enqueueOutbound(request: OutboundRequest): Promise<OutboundResult> {
    return new Promise((resolve, reject) => {
      this.queue.push({ request, resolve, reject })
      void this.#drain()
    })
  }

  async #drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()
        if (!job) break
        try {
          if (!this.outboundHandler) {
            throw new Error('outbound handler not registered')
          }
          const elapsed = Date.now() - this.lastSendTs
          if (this.lastSendTs > 0 && elapsed < this.sendMinIntervalMs) {
            await this.sleep(this.sendMinIntervalMs - elapsed)
          }
          const result = await this.outboundHandler(job.request)
          this.lastSendTs = Date.now()
          if (this.store && result?.serverMessageId) {
            this.store.markSeen(
              `out:${job.request.conversationId || job.request.uid}:${result.serverMessageId}`,
              'out',
              job.request.conversationId || null,
            )
          }
          this.emit('outbound', { request: job.request, result })
          job.resolve(result)
        } catch (err) {
          this.emit('outbound_error', { request: job.request, error: err })
          job.reject(err)
        }
      }
    } finally {
      this.draining = false
    }
  }

  emitSystemAlert(alert: Omit<SystemAlert, 'ts'>): void {
    const full: SystemAlert = {
      level: alert.level || 'warn',
      code: alert.code || 'SYSTEM_ALERT',
      message: alert.message || '',
      ts: Date.now(),
    }
    this.emit('alert', full)
  }

  getQueueDepth(): number {
    return this.queue.length
  }
}
