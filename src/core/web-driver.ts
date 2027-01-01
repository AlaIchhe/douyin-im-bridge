import fs from 'node:fs/promises'
import path from 'node:path'
import { type Browser, chromium, type ElementHandle, type Locator, type Page } from 'playwright-core'
import type { ConversationAddress, HistoryMessage } from '../types.js'
import { MAX_FILE_BYTES } from './share-media.js'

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
  mediaFileInput: '.MsgInputFileUploadim-saas-fileUploader input[type=file].semi-upload-hidden-input',
  sendFileDialog: '.MsgInputSendFileModalbox',
  sendFileTitle: '.MsgInputSendFileModalitemContentTitle',
  sendFileConfirm: '.MsgInputSendFileModalbtnSure',
  sendFileCancel: '.MsgInputSendFileModalbtnCancle',
} as const

const MAX_WEB_MEDIA_BYTES = 500 * 1024 * 1024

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

export interface WebMediaSendOptions {
  cdpUrl?: string
  pageUrlPrefix?: string
  address: ConversationAddress
  uid: string
  owner: string
  mediaPath?: string
  image?: { buffer: Buffer; name: string; mimeType: string }
  file?: { buffer: Buffer; name: string; mimeType: string }
  client?: WebSendClient | null
  dryRun?: boolean
  verifyDelivery?: boolean
  allowScrollSearch?: boolean
}

interface PreparedConversation {
  browser: Browser
  page: Page
  panel: Locator
  room: Locator
  box: Locator
  verifyRecipient: () => Promise<void>
  readDraft: () => Promise<string>
}

function validAddress(id: string, owner: string, uid: string): boolean {
  return (
    /^\d+:\d+:\d+:\d+$/.test(String(id || '')) &&
    [String(owner), String(uid)].every((x) => id.split(':').slice(2).includes(x)) &&
    String(owner) !== String(uid)
  )
}

async function connectToTargetConversation({
  cdpUrl = 'http://127.0.0.1:33818',
  pageUrlPrefix = 'https://www.douyin.com/',
  address,
  allowScrollSearch = true,
}: {
  cdpUrl?: string
  pageUrlPrefix?: string
  address: ConversationAddress
  allowScrollSearch?: boolean
}): Promise<PreparedConversation> {
  const browser = await chromium.connectOverCDP(cdpUrl, { timeout: 5000 })
  try {
    const pages = findDouyinPages(browser, pageUrlPrefix)
    const p = pages[0]
    if (!p) throw new Error('no Douyin tab found')
    p.setDefaultTimeout(5000)
    await p.bringToFront()

    if (await p.locator(WEB_SELECTORS.loginPanel).count()) {
      throw new Error('login required')
    }

    const panel = p.locator(WEB_SELECTORS.imDialog)
    if (!(await panel.isVisible())) {
      await p.locator(WEB_SELECTORS.imEntry).click()
      await panel.waitFor({ state: 'visible' })
    }

    const id = address.conversationId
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
      // CDP may time out after dispatching the click. Never click again on
      // an uncertain page: wait for the actual room and verify its identity.
      try {
        await targetRow.click({ timeout: 10_000 })
      } catch (err) {
        if (!(err instanceof Error && err.name === 'TimeoutError')) throw err
      }
      await room.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {
        throw new Error('未发送：打开抖音会话超时，请稍后重试。')
      })
      if (
        (await room.evaluate(extractRoomIdFromElement)) !== id ||
        new URL(p.url()).origin !== 'https://www.douyin.com'
      ) {
        throw new Error('recipient mismatch')
      }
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

    return { browser, page: p, panel, room, box, verifyRecipient, readDraft }
  } catch (err) {
    await browser.close().catch(() => {})
    throw err
  }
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
  // Temporary tabs opened for share downloads may precede the IM tab.
  const isDetail = (p: Page) => /^\/(?:video|note)\//.test(new URL(p.url()).pathname)
  return ctx
    .pages()
    .filter((p) => p.url().startsWith(pageUrlPrefix))
    .sort((a, b) => Number(isDetail(a)) - Number(isDetail(b)))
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

async function attachMediaFile(page: Page, fileInput: Locator, mediaPath: string): Promise<void> {
  const marker = 'data-bridge-upload-target'
  await fileInput.evaluate((el, attr) => el.setAttribute(attr, 'pending'), marker)
  const cdp = await page.context().newCDPSession(page)
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: 0 })
    const { nodeId } = await cdp.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: `input[${marker}="pending"]`,
    })
    if (!nodeId) throw new Error('media upload input not found')
    // Chromium shares the container filesystem with this process, so pass
    // the path directly instead of Playwright's 50MB CDP file upload limit.
    await cdp.send('DOM.setFileInputFiles', { files: [mediaPath], nodeId })
  } finally {
    await cdp.detach().catch(() => {})
    await fileInput.evaluate((el, attr) => el.removeAttribute(attr), marker).catch(() => {})
  }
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
  if (!validAddress(id, owner, uid) || !String(text || '').trim()) {
    throw new Error('invalid destination or empty message')
  }

  const prepared = await connectToTargetConversation({
    cdpUrl,
    pageUrlPrefix,
    address,
    allowScrollSearch,
  })
  const { browser, page: p, box, verifyRecipient, readDraft } = prepared
  try {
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
    await browser.close().catch(() => {})
  }
}

export function matchesFileReceipt(content: string | undefined, name: string, size: number): boolean {
  try {
    const data = JSON.parse(content || '')
    const info = data.file_info ?? data.fileInfo ?? data.file ?? data
    const bytes = info.file_size ?? info.fileSize ?? info.size
    return (info.file_name ?? info.fileName ?? info.name) === name && (bytes == null || Number(bytes) === size)
  } catch {
    return false
  }
}

/**
 * Send an image, file or local MP4 through the Douyin Web private chat file uploader.
 * The uploader opens a confirmation dialog; dryRun attaches and cancels it
 * without clicking send, so recipient and UI checks can be tested safely.
 */
export async function sendMediaViaWebCdp({
  cdpUrl = 'http://127.0.0.1:33818',
  pageUrlPrefix = 'https://www.douyin.com/',
  address,
  uid,
  owner,
  mediaPath = '',
  image,
  file,
  client = null,
  dryRun = false,
  verifyDelivery = true,
  allowScrollSearch = true,
}: WebMediaSendOptions): Promise<WebSendResult> {
  const id = address?.conversationId
  if (!validAddress(id, owner, uid)) throw new Error('invalid destination')
  let size: number
  if (file) {
    size = file.buffer.length
    if (image || mediaPath || !size || size > MAX_FILE_BYTES || !file.name || /[\\/]/.test(file.name))
      throw new Error('invalid file')
    if (!dryRun && (!client || !verifyDelivery)) throw new Error('file delivery verification required')
  } else if (image) {
    size = image.buffer.length
    if (mediaPath || !size || size > 10 * 1024 * 1024 || !/^image\/(jpeg|png|gif|webp)$/.test(image.mimeType))
      throw new Error('invalid image')
    if (!dryRun && (!client || !verifyDelivery)) throw new Error('image delivery verification required')
  } else {
    if (!String(mediaPath || '').trim()) throw new Error('empty media path')

    let stat: Awaited<ReturnType<typeof fs.stat>>
    try {
      stat = await fs.stat(mediaPath)
    } catch {
      throw new Error('media file not found')
    }
    if (!stat.isFile() || stat.size === 0) throw new Error('media file is empty')
    if (stat.size > MAX_WEB_MEDIA_BYTES) throw new Error('media file exceeds the 500MB upload limit')
    const head = await fs.open(mediaPath, 'r').then(async (handle) => {
      try {
        const buffer = Buffer.alloc(16)
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
        return buffer.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    })
    if (head.length < 12 || head.subarray(4, 8).toString('latin1') !== 'ftyp') {
      throw new Error('only MP4 videos are supported')
    }
    size = Number(stat.size)
  }

  const prepared = await connectToTargetConversation({
    cdpUrl,
    pageUrlPrefix,
    address,
    allowScrollSearch,
  })
  const { browser, page: p, room, box, verifyRecipient, readDraft } = prepared
  const dialog = p.locator(WEB_SELECTORS.sendFileDialog)
  let confirmed = false
  let attached = false
  try {
    await verifyRecipient()
    if ((await readDraft()) || (await box.locator('img,video').count())) {
      throw new Error('draft present in input box')
    }
    if (await dialog.isVisible().catch(() => false)) throw new Error('media preview already open')

    let beforeIds = new Set<string>()
    if (!dryRun && verifyDelivery && client) {
      const before = await client.getChatHistory({ ...address, count: 10 })
      beforeIds = new Set(before.map((m) => String(m.msgId)))
    }

    const fileInput = room.locator(WEB_SELECTORS.mediaFileInput).first()
    if (!(await fileInput.count())) throw new Error('media upload input not found')
    const payload = image ?? file
    const fileName = payload?.name ?? path.basename(mediaPath)
    await verifyRecipient()
    if ((await readDraft()) || (await box.locator('img,video').count()))
      throw new Error('draft changed before attachment')
    if (payload) await fileInput.setInputFiles(payload)
    else await attachMediaFile(p, fileInput, mediaPath)
    attached = true
    await dialog.waitFor({ state: 'visible', timeout: 15_000 })
    const shownNames = (await dialog.locator(WEB_SELECTORS.sendFileTitle).allInnerTexts()).map((s) => s.trim())
    if (shownNames.length !== 1 || shownNames[0] !== fileName) throw new Error('media preview filename mismatch')
    if ((await readDraft()) || (await box.locator('img,video').count()))
      throw new Error('draft changed before confirmation')
    await verifyRecipient()

    if (dryRun) {
      await dialog.locator(WEB_SELECTORS.sendFileCancel).click()
      await dialog.waitFor({ state: 'hidden', timeout: 5000 })
      return { statusCode: 0, dryRun: true, verified: true }
    }

    await dialog.locator(WEB_SELECTORS.sendFileConfirm).click()
    confirmed = true

    if (verifyDelivery && client) {
      const maxWaitMs = image ? 45000 : Math.min(10 * 60_000, Math.max(180_000, Math.ceil(size / (1024 * 1024)) * 3000))
      const deadline = Date.now() + maxWaitMs
      let delay = 1500
      while (Date.now() < deadline) {
        await p.waitForTimeout(Math.min(delay, 10_000))
        const hist = await client.getChatHistory({ ...address, count: 10 })
        const match = hist.find(
          (x) =>
            String(x.senderUid) === String(owner) &&
            x.msgId &&
            !beforeIds.has(String(x.msgId)) &&
            (!image || Number(x.msgType) === 27) &&
            (!file || matchesFileReceipt(x.content, fileName, size)),
        )
        if (match?.msgId) return { statusCode: 0, serverMessageId: String(match.msgId) }
        delay = Math.min(10_000, delay + 1500)
      }
      throw new Error('media delivery unconfirmed by chat history')
    }

    const closed = await dialog
      .waitFor({ state: 'hidden', timeout: 300_000 })
      .then(() => true)
      .catch(() => false)
    if (!closed) throw new Error('video upload dialog did not close')
    return { statusCode: 0, serverMessageId: `cdp-media-${Date.now()}` }
  } finally {
    if (attached && !confirmed && (await dialog.isVisible().catch(() => false))) {
      await dialog
        .locator(WEB_SELECTORS.sendFileCancel)
        .click({ timeout: 2000 })
        .catch(() => {})
    }
    await browser.close().catch(() => {})
  }
}
