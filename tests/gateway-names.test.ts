import { ImClient } from '@alemonjs/douyin/sdk'
import { expect, it, vi } from 'vitest'
import { parseConfig } from '../src/config.js'
import { MessageBus } from '../src/core/bus.js'
import { DouyinGateway } from '../src/core/gateway.js'
import { BridgeStore } from '../src/core/store.js'

it('repairs inherited push IDs only in verified private rooms before mute and reply mapping', async () => {
  const ownerUid = '1000000000000001'
  const senderUid = '9000000000000002'
  const conversationId = `0:1:123456789012:${ownerUid}`
  const uid = '123456789012'
  const store = new BridgeStore(':memory:')
  const bus = new MessageBus({ store })
  const inbound = vi.fn()
  bus.on('inbound', inbound)
  const gateway = new DouyinGateway({
    config: parseConfig({}),
    store,
    bus,
    log: () => {},
    inspectFn: async () => ({ reachable: true, loggedIn: true, ownerUid, cookieHeader: 'test=1' }),
  })
  vi.spyOn(ImClient.prototype, 'start').mockResolvedValue(undefined)
  vi.spyOn(ImClient.prototype, 'stop').mockImplementation(() => {})
  vi.spyOn(ImClient.prototype, 'getFriendList').mockResolvedValue([
    { uid, nickname: 'Alice', conversationId, conversationShortId: '991' },
  ] as Awaited<ReturnType<ImClient['getFriendList']>>)
  try {
    await gateway.start()
    const msg = { senderUid, conversationId, msgId: '1', content: '{"text":"test"}' }
    const client = gateway.client as unknown as import('node:events').EventEmitter
    client.emit('message', msg)
    expect(inbound).toHaveBeenCalledWith(
      expect.objectContaining({ senderUid: uid, senderName: 'Alice', conversationId }),
    )
    store.mutePeer(uid)
    client.emit('message', { ...msg, msgId: '2' })
    client.emit('message', { ...msg, msgId: '3', senderUid: ownerUid })
    client.emit('message', { ...msg, msgId: '4', conversationType: 2 })
    expect(inbound).toHaveBeenCalledTimes(1)
    client.emit('message', { ...msg, conversationId: `0:1:${uid}:999` })
    expect(inbound).toHaveBeenLastCalledWith(expect.objectContaining({ senderUid }))
  } finally {
    await gateway.stop()
    vi.restoreAllMocks()
    store.close()
  }
})

it('passes files to the verified uploader without treating them as videos', async () => {
  const store = new BridgeStore(':memory:')
  const bus = new MessageBus({ store, sendMinIntervalMs: 0 })
  const sendMediaFn = vi.fn(async () => ({ statusCode: 0, dryRun: true }))
  const ownerUid = '1000000000000001'
  const uid = '123456789012'
  const conversationId = `0:1:${uid}:${ownerUid}`
  const gateway = new DouyinGateway({
    config: parseConfig({}),
    bus,
    store,
    sendMediaFn,
    log: () => {},
    inspectFn: async () => ({ reachable: true, loggedIn: true, ownerUid, cookieHeader: 'test=1' }),
  })
  vi.spyOn(ImClient.prototype, 'start').mockResolvedValue(undefined)
  vi.spyOn(ImClient.prototype, 'stop').mockImplementation(() => {})
  vi.spyOn(ImClient.prototype, 'getFriendList').mockResolvedValue([
    { uid, nickname: 'Alice', conversationId, conversationShortId: '991' },
  ] as Awaited<ReturnType<ImClient['getFriendList']>>)
  try {
    await gateway.start()
    const req = {
      uid,
      conversationId,
      source: 'telegram',
      text: '',
      dryRun: true,
      verifyDelivery: false,
      media: {
        kind: 'file' as const,
        fileName: 'a.txt',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('abc'),
      },
    }
    await expect(bus.enqueueOutbound(req)).resolves.toMatchObject({ mediaKind: 'file', dryRun: true })
    expect(sendMediaFn).toHaveBeenCalledWith(
      expect.objectContaining({
        uid,
        dryRun: true,
        verifyDelivery: true,
        file: { name: 'a.txt', buffer: req.media.buffer, mimeType: req.media.mimeType },
      }),
    )
    await expect(bus.enqueueOutbound({ ...req, conversationId: '0:1:100:999' })).rejects.toThrow()
    expect(sendMediaFn).toHaveBeenCalledTimes(1)
  } finally {
    await gateway.stop()
    vi.restoreAllMocks()
    store.close()
  }
})

it('matches web names by conversation, preserves SDK names and survives CDP outages', async () => {
  const store = new BridgeStore(':memory:')
  const inspectFn = vi
    .fn()
    .mockResolvedValueOnce({
      reachable: true,
      loggedIn: true,
      conversationNames: { '0:1:1:3': 'Other', '0:1:1:2': ' Alice ' },
    })
    .mockRejectedValue(new Error('offline'))
  const gateway = new DouyinGateway({ config: parseConfig({}), store, bus: new MessageBus({ store }), inspectFn })
  gateway.client = {
    getFriendList: async () => [
      { uid: '2', nickname: '2', conversationId: '0:1:1:2' },
      { uid: '3', nickname: 'Bob', conversationId: '0:1:1:3' },
      { uid: '4', nickname: '', conversationId: '0:1:1:4' },
    ],
  } as unknown as DouyinGateway['client']
  try {
    await gateway.refreshFriends()
    expect(gateway.formatPeerLabel('2')).toBe('Alice')
    expect(gateway.formatPeerLabel('3')).toBe('Bob')
    expect(gateway.formatPeerLabel('4')).toBe('4')
    await gateway.refreshFriends()
    expect(gateway.resolveTarget({ query: 'Alice' })?.uid).toBe('2')
    expect(store.findPeer('2')?.nickname).toBe('Alice')
  } finally {
    store.close()
  }
})
