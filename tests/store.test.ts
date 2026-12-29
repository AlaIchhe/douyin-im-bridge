import { describe, expect, it } from 'vitest'
import { BridgeStore } from '../src/core/store.js'

describe('BridgeStore', () => {
  it('handles dedup, message links, topic maps, aliases, mute, peers, and spark schedules', () => {
    const store = new BridgeStore(':memory:')
    try {
      expect(store.markSeen('in:1:conv:100', 'in', 'conv', 1000)).toBe(true)
      expect(store.markSeen('in:1:conv:100', 'in', 'conv', 1001)).toBe(false)
      expect(store.isSeen('in:1:conv:100')).toBe(true)

      store.saveMessageLink('telegram', 'tg-42', '200', '0:1:100:200', 1000)
      expect(store.lookupMessageLink('telegram', 'tg-42')).toEqual({
        uid: '200',
        conversationId: '0:1:100:200',
      })

      store.saveTopic('telegram', '200', 'topic-99', 'Alice', 1000)
      expect(store.getTopicByUid('telegram', '200')).toEqual({ topicId: 'topic-99', nickname: 'Alice' })
      expect(store.getUidByTopic('telegram', 'topic-99')).toEqual({ uid: '200', nickname: 'Alice' })

      store.upsertPeer({ uid: '200', nickname: 'Alice', conversationId: '0:1:100:200', conversationShortId: '999' })
      store.setAlias('小明', '200')
      expect(store.findPeer('小明')?.uid).toBe('200')
      expect(store.findPeer('Alice')?.uid).toBe('200')
      expect(store.findPeer('200')?.nickname).toBe('Alice')

      store.mutePeer('200')
      expect(store.isPeerMuted('200')).toBe(true)
      expect(store.unmutePeer('200')).toBe(true)
      expect(store.isPeerMuted('200')).toBe(false)

      const s1 = store.saveSparkSchedule('2026-12-30', 123456789)
      const s2 = store.saveSparkSchedule('2026-12-30', 999999999)
      expect(s1.runAt).toBe(123456789)
      expect(s2.runAt).toBe(123456789)
      store.completeSparkSchedule('2026-12-30', [{ uid: '200', status: 'ok' }])
      expect(store.getSparkSchedule('2026-12-30')?.done).toBe(1)

      store.setKv('telegram:offset', '55')
      expect(store.getKv('telegram:offset')).toBe('55')
      expect(store.deleteKv('telegram:offset')).toBe(true)
      expect(store.getKv('telegram:offset')).toBeNull()
    } finally {
      store.close()
    }
  })
})
