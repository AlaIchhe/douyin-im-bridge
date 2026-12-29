import { describe, expect, it } from 'vitest'
import { isAllowedDouyinMediaUrl, parseShareCardMetadata, sniffMediaType } from '../src/core/share-media.js'

describe('Douyin share-card parsing', () => {
  it('extracts camelCase itemId and content_title from messageType 8/77 cards', () => {
    const content = JSON.stringify({
      aweType: 800,
      is_slides: false,
      content_title: 'CS2 精彩片段',
      itemId: '1234567890123456789',
      share_id: '100_1_1234567890123456789',
    })
    expect(parseShareCardMetadata(content, 8)).toEqual({
      itemId: '1234567890123456789',
      title: 'CS2 精彩片段',
      link: 'https://www.douyin.com/video/1234567890123456789',
      messageType: 8,
    })
    expect(parseShareCardMetadata(content, 77)?.itemId).toBe('1234567890123456789')
  })

  it('preserves 19-digit ids even when item_id appears as a JSON number', () => {
    const content = '{"aweType":800,"item_id":1234567890123456789,"content_title":"legacy"}'
    expect(parseShareCardMetadata(content, 8)?.itemId).toBe('1234567890123456789')
    expect(parseShareCardMetadata(content, 8)?.title).toBe('legacy')
  })

  it('uses the title fallback and rejects non-share or missing-item cards', () => {
    expect(parseShareCardMetadata('{"aweType":800,"itemId":"1234567890123456789"}', 8, 'fallback title')?.title).toBe(
      'fallback title',
    )
    expect(parseShareCardMetadata('{"text":"hello","itemId":"1234567890123456789"}', 7)).toBeNull()
    expect(parseShareCardMetadata('{"aweType":800,"content_title":"no id"}', 8)).toBeNull()
    expect(parseShareCardMetadata('not json', 8)).toBeNull()
  })
})

describe('Douyin media URL validation', () => {
  it('allows HTTPS URLs on Douyin media hosts only', () => {
    expect(isAllowedDouyinMediaUrl('https://v11-weba.douyinvod.com/video/tos/cn')).toBe(true)
    expect(isAllowedDouyinMediaUrl('https://www.douyin.com/aweme/v1/play/?video_id=abc')).toBe(true)
    expect(isAllowedDouyinMediaUrl('https://p3-pc-sign.douyinpic.com/tos-cn-i/image.webp')).toBe(true)
    expect(isAllowedDouyinMediaUrl('https://douyinvod.com.evil.example/x')).toBe(false)
    expect(isAllowedDouyinMediaUrl('https://evil.example/?u=https://www.douyin.com')).toBe(false)
    expect(isAllowedDouyinMediaUrl('http://v11-weba.douyinvod.com/video/tos/cn')).toBe(false)
    expect(isAllowedDouyinMediaUrl('https://user:pass@www.douyin.com/x')).toBe(false)
    expect(isAllowedDouyinMediaUrl('not a url')).toBe(false)
  })
})

describe('media signature sniffing', () => {
  it('detects JPEG, PNG, WebP, GIF and MP4 headers', () => {
    expect(sniffMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.ext).toBe('.jpg')
    expect(sniffMediaType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.ext).toBe('.png')
    const webp = Buffer.from('524946460000000057454250', 'hex')
    expect(sniffMediaType(webp)?.mime).toBe('image/webp')
    expect(sniffMediaType(Buffer.from('GIF89a'))?.ext).toBe('.gif')
    const mp4 = Buffer.from('000000206674797069736f6d00000200', 'hex')
    expect(sniffMediaType(mp4)).toMatchObject({ ext: '.mp4', kind: 'video', mime: 'video/mp4' })
    expect(sniffMediaType(Buffer.from('plain text'))).toBeNull()
  })
})
