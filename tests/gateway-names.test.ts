import { expect, it, vi } from 'vitest'
import { parseConfig } from '../src/config.js'
import { MessageBus } from '../src/core/bus.js'
import { DouyinGateway } from '../src/core/gateway.js'
import { BridgeStore } from '../src/core/store.js'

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
