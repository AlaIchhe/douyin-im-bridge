import { expect, it } from 'vitest'
import { formatDynamicCard } from '../src/core/dynamic-card.js'

it('renders spark invitations without interpreting template states or embedded IDs', () => {
  const raw = JSON.stringify({
    aweType: 110430,
    receiver_description: '邀请你孵化火人',
    im_dynamic_patch: { raw_data: { expire_toast: '邀请已失效', itemId: '1234567890123456789' } },
  })
  expect(formatDynamicCard(raw)).toBe('🔥 合养精灵邀请\n好友邀请你一起孵化小火人。请到抖音私信查看并处理。')
  expect(formatDynamicCard(raw, true)).toBe('🔥 已发出合养精灵邀请')
})

it('uses only short descriptions for other dynamic templates', () => {
  expect(
    formatDynamicCard(JSON.stringify({ im_dynamic_patch: {}, description: '发送', receiver_description: '收到' })),
  ).toBe('[抖音卡片] 收到')
  expect(formatDynamicCard(JSON.stringify({ im_dynamic_patch: {}, description: '{"internal":1}' }))).toBe(
    '[抖音卡片] 请在抖音私信中查看',
  )
  expect(formatDynamicCard('{"text":"合养精灵 110430"}')).toBeNull()
  expect(formatDynamicCard('{"aweType":800,"itemId":"1234567890123456789"}')).toBeNull()
  expect(formatDynamicCard('{im_dynamic_patch')).toBeNull()
})
