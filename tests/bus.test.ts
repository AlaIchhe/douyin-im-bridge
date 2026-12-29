import { describe, expect, it } from 'vitest'
import { MessageBus } from '../src/core/bus.js'
import { BridgeStore } from '../src/core/store.js'
import type { InboundEvent } from '../src/types.js'

describe('MessageBus', () => {
  it('prevents self-echo loops and deduplicates inbound messages', () => {
    const store = new BridgeStore(':memory:')
    const bus = new MessageBus({ store, sendMinIntervalMs: 0 })
    const received: InboundEvent[] = []
    bus.on('inbound', (e: InboundEvent) => received.push(e))

    expect(
      bus.emitInbound({
        ownerUid: '1',
        senderUid: '1',
        senderName: 'Me',
        conversationId: '0:1:1:2',
        msgId: 'm1',
        text: 'hi',
      }),
    ).toBe(false)

    expect(
      bus.emitInbound({
        ownerUid: '1',
        senderUid: '2',
        senderName: 'Alice',
        conversationId: '0:1:1:2',
        msgId: 'm2',
        text: 'hello',
      }),
    ).toBe(true)

    expect(
      bus.emitInbound({
        ownerUid: '1',
        senderUid: '2',
        senderName: 'Alice',
        conversationId: '0:1:1:2',
        msgId: 'm2',
        text: 'hello',
      }),
    ).toBe(false)

    expect(received).toHaveLength(1)
    store.close()
  })

  it('strictly serializes concurrent outbound requests in FIFO order', async () => {
    const store = new BridgeStore(':memory:')
    const bus = new MessageBus({ store, sendMinIntervalMs: 0, sleep: async () => {} })
    const events: string[] = []

    bus.setOutboundHandler(async (req) => {
      events.push(`start:${req.text}`)
      await new Promise((r) => setTimeout(r, 15))
      events.push(`end:${req.text}`)
      return {
        ok: true,
        uid: req.uid || '2',
        nickname: 'Peer',
        conversationId: '0:1:1:2',
        serverMessageId: `id-${req.text}`,
      }
    })

    const [r1, r2, r3] = await Promise.all([
      bus.enqueueOutbound({ uid: '2', text: 'A' }),
      bus.enqueueOutbound({ uid: '3', text: 'B' }),
      bus.enqueueOutbound({ uid: '4', text: 'C' }),
    ])

    expect(r1.serverMessageId).toBe('id-A')
    expect(r2.serverMessageId).toBe('id-B')
    expect(r3.serverMessageId).toBe('id-C')
    expect(events).toEqual(['start:A', 'end:A', 'start:B', 'end:B', 'start:C', 'end:C'])
    store.close()
  })
})
