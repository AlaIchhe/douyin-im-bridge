import { type Browser, chromium } from 'playwright-core'
import { afterEach, expect, it, vi } from 'vitest'
import { WEB_SELECTORS as s, sendViaWebCdp } from '../src/core/web-driver.js'

afterEach(() => {
  vi.restoreAllMocks()
})

const address = { conversationId: '0:1:100:200', conversationShortId: '1', conversationType: 1 as const }
const options = { address, owner: '100', uid: '200', text: 'not sent', dryRun: true }

function mockBrowser(roomId: string | null, draft = '') {
  const click = vi.fn(async () => {
    throw Object.assign(new Error('click timed out'), { name: 'TimeoutError' })
  })
  const row = { evaluate: async () => address.conversationId, click }
  const list = { first: () => ({ waitFor: async () => {} }), elementHandles: async () => [row] }
  const box = {
    waitFor: async () => {},
    innerText: async () => draft,
    locator: () => ({ count: async () => 0 }),
    click: vi.fn(),
    press: vi.fn(),
  }
  const room = {
    count: async () => 0,
    waitFor: async () => {
      if (!roomId) throw new Error('missing')
    },
    evaluate: async () => roomId,
    locator: () => box,
  }
  const panel = {
    isVisible: async () => true,
    locator: (selector: string) => (selector.startsWith(s.msgInput) ? room : list),
  }
  const main = {
    url: () => 'https://www.douyin.com/jingxuan',
    bringToFront: vi.fn(),
    setDefaultTimeout: vi.fn(),
    locator: (selector: string) => (selector === s.loginPanel ? { count: async () => 0 } : panel),
  }
  const detail = { url: () => 'https://www.douyin.com/note/123' }
  const browser = { contexts: () => [{ pages: () => [detail, main] }], close: async () => {} }
  vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser)
  return { main, click, box }
}

it('uses the main IM tab and accepts a timed-out click only after room verification', async () => {
  const { main, click, box } = mockBrowser(address.conversationId)
  await expect(sendViaWebCdp(options)).resolves.toMatchObject({ verified: true, dryRun: true })
  expect(main.bringToFront).toHaveBeenCalledOnce()
  expect(click).toHaveBeenCalledOnce()
  expect(box.press).not.toHaveBeenCalled()
})

it.each([
  [null, '', '打开抖音会话超时'],
  ['0:1:100:999', '', 'recipient mismatch'],
  [address.conversationId, 'draft', 'draft present'],
] as const)('stops before typing after an uncertain click: %s %s', async (id, draft, error) => {
  const { click, box } = mockBrowser(id, draft)
  await expect(sendViaWebCdp(options)).rejects.toThrow(error)
  expect(click).toHaveBeenCalledOnce()
  expect(box.click).not.toHaveBeenCalled()
  expect(box.press).not.toHaveBeenCalled()
})
