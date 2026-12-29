import { type Browser, chromium, type ElementHandle, type Locator, type Page } from 'playwright-core'
import type { ConversationAddress, HistoryMessage } from '../types.js'

/**
 * Isolated Douyin web selectors so UI changes can be patched in one place.
 */
export const WEB_SELECTORS = {
  loginPanel: '[id^=login-full-panel]:visible',
  imEntry: '[data-e2e=im-entry]',
  imDialog: '[data-e2e=im-dialog]',
  conversationItem: '[data-e2e=conversation-item]',
  conversationTitle: '.conversationConversationItemtitle',
  msgInput: '[data-e2e=msg-input]',
  editableBox: '[contenteditable=true]:visible',
  backBtn: '[class*=StackTitleBarbackBtn]:visible',
} as const

export interface CdpInspectResult {
  reachable: boolean
  loggedIn: boolean
  hasSession?: boolean
  loginVisible?: boolean
  ownerUid?: string
  webConversationIds?: string[]
  conversationNames?: Record<string, string>
  cookiesCount?: number
  cookieHeader?: string
  url?: string
  title?: string
  error?: string
}

export interface WebSendClient {
  getChatHistory(params: ConversationAddress & { count?: number }): Promise<HistoryMessage[]>
}

export interface WebSendOptions {
  cdpUrl?: string
  pageUrlPrefix?: string
  address: ConversationAddress
  uid: string
  owner: string
  text: string
  client?: WebSendClient | null
  dryRun?: boolean
  verifyDelivery?: boolean
  allowScrollSearch?: boolean
}

export interface WebSendResult {
  statusCode: number
  serverMessageId?: string
  verified?: boolean
  dryRun?: boolean
}

function extractRoomIdFromElement(el: Node): string | null {
  const record = el as unknown as Record<string, unknown>
  const fiberKey = Object.keys(record).find((k) => k.startsWith('__reactFiber'))
  let fiber = (fiberKey ? record[fiberKey] : null) as {
    return?: unknown
    memoizedProps?: { curConversation?: { id?: string }; conversation?: { id?: string } }
  } | null
  for (let n = 0; fiber && n < 8; n++, fiber = (fiber.return ?? null) as typeof fiber) {
    const props = fiber.memoizedProps
    const id = props?.curConversation?.id || props?.conversation?.id
    if (id) return id
  }
  return null
}

function findDouyinPages(browser: Browser, pageUrlPrefix = 'https://www.douyin.com/'): Page[] {
  const ctx = browser.contexts()[0]
  if (!ctx) return []
  return ctx.pages().filter((p) => p.url().startsWith(pageUrlPrefix))
}

/**
 * Inspect the running Chrome CDP session, extract cookies & current owner UID (Single-Login SSO).
 */
export async function inspectCdpSession({
  cdpUrl = 'http://127.0.0.1:33818',
  pageUrlPrefix = 'https://www.douyin.com/',
  timeoutMs = 5000,
}: {
  cdpUrl?: string
  pageUrlPrefix?: string
  timeoutMs?: number
} = {}): Promise<CdpInspectResult> {
  const browser = await chromium.connectOverCDP(cdpUrl, { timeout: timeoutMs })
  try {
    const ctx = browser.contexts()[0]
    if (!ctx) {
      return { reachable: true, loggedIn: false, error: 'no browser context' }
    }
    // CDP can be ready while the first tab is still navigating from about:blank.
    let page = findDouyinPages(browser, pageUrlPrefix)[0]
    const deadline = Date.now() + 15000
    while (!page && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      page = findDouyinPages(browser, pageUrlPrefix)[0]
    }
    if (!page) {
      return { reachable: true, loggedIn: false, error: 'no douyin tab open' }
    }
    const cookies = await ctx.cookies([
      'https://www.douyin.com',
      'https://imapi.snssdk.com',
      'https://frontier-im.douyin.com',
    ])
    const hasSession = cookies.some((c) => c.name === 'sessionid' || c.name === 'sessionid_ss')
    const loginVisible = (await page.locator(WEB_SELECTORS.loginPanel).count()) > 0
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ')

    if (hasSession && !loginVisible) {
      const panel = page.locator(WEB_SELECTORS.imDialog)
      if (!(await panel.isVisible().catch(() => false))) {
        await page
          .locator(WEB_SELECTORS.imEntry)
          .click({ timeout: 3000 })
          .catch(() => {})
        await page.waitForTimeout(800)
      }
    }

    if (hasSession && !loginVisible) {
      await page
        .locator(WEB_SELECTORS.conversationItem)
        .locator(WEB_SELECTORS.conversationTitle)
        .first()
        .waitFor({ state: 'attached', timeout: 2500 })
        .catch(() => {})
    }
    const domInfo = await page.evaluate((selectors) => {
      const items = [...document.querySelectorAll(selectors.conversationItem)]
      const convIds: string[] = []
      const conversationNames: Record<string, string> = {}
      for (const el of items) {
        const rec = el as unknown as Record<string, unknown>
        const k = Object.keys(rec).find((x) => x.startsWith('__reactFiber'))
        let f = (k ? rec[k] : null) as {
          return?: unknown
          memoizedProps?: { conversation?: { id?: string }; curConversation?: { id?: string } }
        } | null
        for (let n = 0; f && n < 8; n++, f = (f.return ?? null) as typeof f) {
          const id = f.memoizedProps?.conversation?.id || f.memoizedProps?.curConversation?.id
          if (id && /^\d+:\d+:\d+:\d+$/.test(id)) {
            convIds.push(id)
            const name = el.querySelector(selectors.conversationTitle)?.textContent?.trim()
            if (name) conversationNames[id] = name
            break
          }
        }
      }
      let ownerUid = ''
      const pairs = convIds.map((id) => id.split(':').slice(2))
      const firstPair = pairs[0]
      if (firstPair && pairs.length >= 2) {
        const common = firstPair.filter((u) => pairs.every((pair) => pair.includes(u)))
        if (common.length === 1 && common[0]) ownerUid = common[0]
      }
      if (!ownerUid) {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i)
          const v = key ? localStorage.getItem(key) || '' : ''
          const m = v.match(/"(?:user_id|uid)"\s*:\s*"?(\d{8,20})"?/)
          if (m?.[1]) {
            ownerUid = m[1]
            break
          }
        }
      }
      return { ownerUid, webConversationIds: convIds, conversationNames, title: document.title }
    }, WEB_SELECTORS)

    return {
      reachable: true,
      loggedIn: hasSession && !loginVisible,
      hasSession,
      loginVisible,
      ownerUid: domInfo.ownerUid,
      webConversationIds: domInfo.webConversationIds,
      conversationNames: domInfo.conversationNames,
      cookiesCount: cookies.length,
      cookieHeader,
      url: page.url(),
      title: domInfo.title,
    }
  } finally {
    await browser.close()
  }
}

async function locateConversationItem(
  panel: Locator,
  targetId: string,
  allowScrollSearch: boolean,
): Promise<ElementHandle<Node>> {
  const findVisible = async (): Promise<ElementHandle<Node>[]> => {
    const rows = panel.locator(`${WEB_SELECTORS.conversationItem}:visible`)
    const handles = await rows.elementHandles()
    const matches: ElementHandle<Node>[] = []
    for (const h of handles) {
      if ((await h.evaluate(extractRoomIdFromElement)) === targetId) {
        matches.push(h)
      }
    }
    return matches
  }

  let matches = await findVisible()
  if (matches.length === 1 && matches[0]) return matches[0]
  if (matches.length > 1) throw new Error('ambiguous conversation match')

  if (!allowScrollSearch) {
    throw new Error('conversation not found in visible list')
  }

  const scroller = await panel.evaluateHandle(() => {
    const first = document.querySelector('[data-e2e=conversation-item]')
    let node = first?.parentElement ?? null
    while (node && node !== document.body) {
      if (node.scrollHeight > node.clientHeight + 20) return node
      node = node.parentElement
    }
    return null
  })

  const hasScroller = await scroller.evaluate((el) => Boolean(el))
  if (!hasScroller) {
    throw new Error('conversation not found in list')
  }

  for (let step = 0; step < 12; step++) {
    const atEnd = await scroller.evaluate((el) => {
      if (!el) return true
      const prev = el.scrollTop
      el.scrollTop = Math.min(el.scrollTop + Math.max(240, el.clientHeight * 0.7), el.scrollHeight)
      return el.scrollTop === prev
    })
    await panel.page().waitForTimeout(350)
    matches = await findVisible()
    if (matches.length === 1 && matches[0]) return matches[0]
    if (atEnd) break
  }

  throw new Error('conversation not found after scrolling')
}

/**
 * Send a text message through the official Douyin Web UI via Chrome CDP,
 * with strict recipient verification, draft-empty guard, and optional SDK history readback.
 */
export async function sendViaWebCdp({
  cdpUrl = 'http://127.0.0.1:33818',
  pageUrlPrefix = 'https://www.douyin.com/',
  address,
  uid,
  owner,
  text,
  client = null,
  dryRun = false,
  verifyDelivery = true,
  allowScrollSearch = true,
}: WebSendOptions): Promise<WebSendResult> {
  const id = address?.conversationId
  if (
    !/^\d+:\d+:\d+:\d+$/.test(String(id || '')) ||
    ![String(owner), String(uid)].every((x) => id.split(':').slice(2).includes(x)) ||
    String(owner) === String(uid) ||
    !String(text || '').trim()
  ) {
    throw new Error('invalid destination or empty message')
  }

  const browser = await chromium.connectOverCDP(cdpUrl, { timeout: 5000 })
  try {
    const pages = findDouyinPages(browser, pageUrlPrefix)
    const p = pages[0]
    if (!p) throw new Error('no Douyin tab found')
    p.setDefaultTimeout(5000)

    if (await p.locator(WEB_SELECTORS.loginPanel).count()) {
      throw new Error('login required')
    }

    const panel = p.locator(WEB_SELECTORS.imDialog)
    if (!(await panel.isVisible())) {
      await p.locator(WEB_SELECTORS.imEntry).click()
      await panel.waitFor({ state: 'visible' })
    }

    const room = panel.locator(`${WEB_SELECTORS.msgInput}:visible`)
    if ((await room.count()) && (await room.evaluate(extractRoomIdFromElement)) !== id) {
      await panel.locator(WEB_SELECTORS.backBtn).click()
    }

    if (!(await room.count()) || (await room.evaluate(extractRoomIdFromElement)) !== id) {
      await panel.locator(`${WEB_SELECTORS.conversationItem}:visible`).first().waitFor()
      const targetRow = await locateConversationItem(panel, id, allowScrollSearch)
      if ((await targetRow.evaluate(extractRoomIdFromElement)) !== id) {
        throw new Error('conversation changed before click')
      }
      await targetRow.click({ timeout: 3000 })
    }

    const box = room.locator(WEB_SELECTORS.editableBox)
    await box.waitFor()

    const verifyRecipient = async (): Promise<void> => {
      const currentRoom = await room.evaluate(extractRoomIdFromElement)
      if (currentRoom !== id || new URL(p.url()).origin !== 'https://www.douyin.com') {
        throw new Error('recipient mismatch')
      }
    }

    const readDraft = async (): Promise<string> => (await box.innerText()).replace(/[\u200b\ufeff]/g, '').trim()

    await verifyRecipient()
    if ((await readDraft()) || (await box.locator('img,video').count())) {
      throw new Error('draft present in input box')
    }

    if (dryRun) {
      return { statusCode: 0, verified: true, dryRun: true }
    }

    let beforeIds = new Set<string>()
    if (verifyDelivery && client) {
      const before = await client.getChatHistory({ ...address, count: 10 })
      beforeIds = new Set(before.map((m) => String(m.msgId)))
    }

    await verifyRecipient()
    if (await readDraft()) throw new Error('draft changed before typing')
    await box.click()
    await p.keyboard.insertText(text)
    await verifyRecipient()
    if ((await readDraft()) !== text.trim()) {
      throw new Error('draft mismatch after insertText')
    }

    await box.press('Enter')

    if (verifyDelivery && client) {
      for (const waitMs of [1200, 2500, 4000]) {
        await p.waitForTimeout(waitMs)
        const hist = await client.getChatHistory({ ...address, count: 10 })
        const match = hist.find(
          (x) =>
            String(x.senderUid) === String(owner) &&
            x.msgId &&
            !beforeIds.has(String(x.msgId)) &&
            String(x.content || '').includes(text.trim()),
        )
        if (match?.msgId) {
          return { statusCode: 0, serverMessageId: String(match.msgId) }
        }
      }
      throw new Error('delivery unconfirmed by chat history')
    }

    return { statusCode: 0, serverMessageId: `cdp-${Date.now()}` }
  } finally {
    await browser.close()
  }
}
