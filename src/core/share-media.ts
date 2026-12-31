import fs from 'node:fs'
import path from 'node:path'
import { chromium, type Page, type Response as PlaywrightResponse } from 'playwright-core'
import type { DownloadedShareMedia, DownloadedShareMediaFile, FetchLike, Logger, ShareCardInfo } from '../types.js'

const SHARE_PAGE_PREFIX = 'https://www.douyin.com/video/'
const MAX_IMAGE_BYTES = 28 * 1024 * 1024
const MAX_VIDEO_BYTES = 95 * 1024 * 1024
const MAX_IMAGE_COUNT = 36
const MEDIA_HOST_SUFFIXES = [
  'douyin.com',
  'douyinvod.com',
  'douyinpic.com',
  'douyinstatic.com',
  'amemv.com',
  'snssdk.com',
] as const
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

class MediaTooLargeError extends Error {
  constructor() {
    super('media exceeds QQ single-upload limit')
    this.name = 'MediaTooLargeError'
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function positiveNumber(value: unknown, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function isAllowedDouyinMediaUrl(rawUrl: string): boolean {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  if (url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  return MEDIA_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
}

export function parseCommentCard(content: string, messageType?: number): ShareCardInfo | null {
  if (messageType !== 105 && !content.includes('10500')) return null
  let value: Record<string, unknown> | null
  try {
    value = asRecord(JSON.parse(content))
  } catch {
    return null
  }
  if (!value || (messageType !== 105 && Number(value.aweType) !== 10500)) return null
  const itemId = content.match(/"(?:itemId|item_id)"\s*:\s*"?(\d{10,25})\b/)?.[1] ?? ''
  const id = content.match(/"comment_id"\s*:\s*"?(\d{10,25})\b/)?.[1] ?? ''
  const imageUrls = allowedUrlsFromAddress(value.comment_url).slice(0, 3)
  const author = typeof value.comment_user_name === 'string' ? value.comment_user_name.trim().slice(0, 80) : ''
  const body = [value.comment, value.audio_text].find((v): v is string => typeof v === 'string' && !!v.trim())?.trim()
  const title = [
    `💬 分享评论${author ? ` · ${author}` : ''}`,
    body?.slice(0, 1500),
    imageUrls.length ? '[图片评论]' : !body ? '请到抖音查看原评论' : '',
  ]
    .filter(Boolean)
    .join('\n')
  return {
    itemId,
    title,
    link: itemId ? `${SHARE_PAGE_PREFIX}${itemId}` : '',
    messageType: 105,
    comment: { id, imageUrls },
  }
}

/**
 * Extract share-card metadata from the raw Douyin content JSON.
 * Real share cards use camelCase `itemId` (messageType 8/77, aweType 800),
 * while a few legacy messages use snake_case `item_id`.
 */
export function parseShareCardMetadata(content: string, messageType: number, fallbackTitle = ''): ShareCardInfo | null {
  if (!content) return null
  const comment = parseCommentCard(content, messageType)
  if (comment) return comment
  let value: Record<string, unknown> | null = null
  try {
    value = asRecord(JSON.parse(content))
  } catch {
    value = null
  }
  if (!value) return null
  const aweType = Number(value.aweType ?? value.awe_type ?? 0)
  const dynamicVideo =
    aweType === 11054 && (messageType === 110 || asRecord(value.im_dynamic_patch)?.card_key === 'msg_video')
  const hasSharePayload =
    (value.itemId !== undefined || value.item_id !== undefined) &&
    (value.awemeType !== undefined ||
      Boolean(asRecord(value.cover_url) || asRecord(value.cover_url_v2) || asRecord(value.content_thumb)))
  const isShare = messageType === 8 || messageType === 77 || aweType === 800 || dynamicVideo || hasSharePayload
  if (!isShare) return null

  // Prefer a regex match on the raw JSON to avoid precision loss for 19-digit ids
  // parsed through JSON numbers, and to support both camelCase and snake_case.
  const itemId =
    dynamicVideo && typeof value.item_id === 'string'
      ? value.item_id
      : (content.match(/"(?:itemId|item_id)"\s*:\s*"?(\d{10,25})"?/)?.[1] ??
        (typeof value.itemId === 'string' || typeof value.itemId === 'number'
          ? String(value.itemId)
          : typeof value.item_id === 'string' || typeof value.item_id === 'number'
            ? String(value.item_id)
            : ''))
  if (!/^\d{10,25}$/.test(itemId)) return null

  const description =
    dynamicVideo && typeof value.description === 'string'
      ? value.description.replace(/^\[分享视频\]/, '').trim() || '[分享视频]'
      : undefined
  const title =
    String(value.content_title ?? value.title ?? value.aweme_title ?? description ?? fallbackTitle ?? '')
      .trim()
      .slice(0, 300) || itemId
  return {
    itemId,
    title,
    link: `${SHARE_PAGE_PREFIX}${itemId}`,
    messageType,
  }
}

export function sniffMediaType(buf: Uint8Array): {
  ext: string
  mime: string
  kind: 'video' | 'image' | 'file'
} | null {
  const b = Buffer.from(buf)
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg', kind: 'image' }
  }
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { ext: '.png', mime: 'image/png', kind: 'image' }
  }
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF') {
    const marker = b.subarray(8, 12).toString('latin1')
    if (marker === 'WEBP') return { ext: '.webp', mime: 'image/webp', kind: 'image' }
    if (marker === 'WAVE') return { ext: '.wav', mime: 'audio/wav', kind: 'file' }
  }
  if (b.length >= 6) {
    const sig = b.subarray(0, 6).toString('latin1')
    if (sig === 'GIF87a' || sig === 'GIF89a') return { ext: '.gif', mime: 'image/gif', kind: 'image' }
  }
  if (b.length >= 8 && b.subarray(4, 8).toString('latin1') === 'ftyp') {
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1'].includes(b.toString('latin1', 8, 12)))
      return { ext: '.heic', mime: 'image/heic', kind: 'image' }
    return { ext: '.mp4', mime: 'video/mp4', kind: 'video' }
  }
  return null
}

function allowedUrlsFromAddress(address: unknown): string[] {
  const record = asRecord(address)
  if (!record) return []
  const list = record.url_list
  if (!Array.isArray(list)) return []
  return list.filter((u): u is string => typeof u === 'string' && isAllowedDouyinMediaUrl(u))
}

interface VideoCandidate {
  urls: string[]
  size: number
  width: number
  height: number
  bitRate: number
  h265: boolean
}

function collectVideoCandidates(detail: Record<string, unknown>): VideoCandidate[] {
  const video = asRecord(detail.video)
  if (!video) return []
  const candidates: VideoCandidate[] = []
  const seen = new Set<string>()
  const add = (address: unknown, meta: Partial<VideoCandidate> = {}) => {
    const addr = asRecord(address)
    const urls = allowedUrlsFromAddress(address)
    if (!urls[0] || seen.has(urls[0])) return
    seen.add(urls[0])
    candidates.push({
      urls,
      size: positiveNumber(meta.size ?? addr?.data_size),
      width: positiveNumber(meta.width ?? addr?.width),
      height: positiveNumber(meta.height ?? addr?.height),
      bitRate: positiveNumber(meta.bitRate),
      h265: Boolean(meta.h265),
    })
  }
  const bitRates = Array.isArray(video.bit_rate) ? video.bit_rate : []
  for (const raw of bitRates) {
    const entry = asRecord(raw)
    if (!entry) continue
    add(entry.play_addr, {
      size: positiveNumber(asRecord(entry.play_addr)?.data_size),
      width: positiveNumber(asRecord(entry.play_addr)?.width),
      height: positiveNumber(asRecord(entry.play_addr)?.height),
      bitRate: positiveNumber(entry.bit_rate),
      h265: Number(entry.is_h265 ?? 0) === 1,
    })
  }
  add(video.play_addr)

  const sized = candidates.filter((c) => c.size > 0)
  const unknown = candidates.filter((c) => c.size <= 0)
  sized.sort((a, b) => {
    const aFits = a.size <= MAX_VIDEO_BYTES ? 1 : 0
    const bFits = b.size <= MAX_VIDEO_BYTES ? 1 : 0
    if (aFits !== bFits) return bFits - aFits
    if (a.h265 !== b.h265) return Number(a.h265) - Number(b.h265)
    const scoreA = a.width * a.height * (a.bitRate || 1)
    const scoreB = b.width * b.height * (b.bitRate || 1)
    return scoreB - scoreA
  })
  return [...sized, ...unknown]
}

function detailScore(raw: Record<string, unknown>): number {
  const images = Array.isArray(raw.images) ? raw.images.length : 0
  const video = asRecord(raw.video)
  const bitRates = Array.isArray(video?.bit_rate) ? video.bit_rate.length : 0
  const playUrls = allowedUrlsFromAddress(video?.play_addr).length
  return images * 100 + bitRates * 10 + playUrls + (positiveNumber(video?.duration) > 0 ? 5 : 0)
}

async function fetchLimited(
  initialUrl: string,
  maxBytes: number,
  timeoutMs: number,
  headers: Record<string, string>,
  fetchImpl: FetchLike = fetch,
  allowed = isAllowedDouyinMediaUrl,
): Promise<{ buffer: Buffer; contentType: string }> {
  let currentUrl = initialUrl
  for (let redirect = 0; redirect <= 4; redirect++) {
    if (!allowed(currentUrl)) {
      throw new Error('blocked media URL')
    }
    const response = await fetchImpl(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location')
      if (!location) throw new Error(`redirect without location (${response.status})`)
      currentUrl = new URL(location, currentUrl).toString()
      continue
    }
    if (!response.ok) throw new Error(`media request failed: HTTP ${response.status}`)
    const lengthHeader = Number(response.headers.get('content-length') ?? 0)
    if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
      if (response.body) await response.body.cancel().catch(() => {})
      throw new MediaTooLargeError()
    }
    const reader = response.body?.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.length === 0) continue
        total += value.length
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new MediaTooLargeError()
        }
        chunks.push(value)
      }
    } else {
      const data = Buffer.from(await response.arrayBuffer())
      if (data.length > maxBytes) throw new MediaTooLargeError()
      chunks.push(data)
      total = data.length
    }
    return {
      buffer: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))),
      contentType: response.headers.get('content-type') ?? '',
    }
  }
  throw new Error('too many media redirects')
}

function isQqImageUrl(raw: string): boolean {
  const u = new URL(raw)
  return (
    u.protocol === 'https:' &&
    !u.port &&
    !u.username &&
    !u.password &&
    /^(?:[a-z0-9-]+\.qpic\.cn|multimedia\.nt\.qq\.com(?:\.cn)?|(?:file|cdn)\.(?:qqbot|bot)\.qq\.com)$/.test(u.hostname)
  )
}

export async function downloadQqImage(raw: string, fetchImpl: FetchLike = fetch) {
  const url = raw.startsWith('//') ? `https:${raw}` : raw.replace(/^http:\/\//i, 'https://')
  const { buffer } = await fetchLimited(url, 10 * 1024 * 1024, 15000, {}, fetchImpl, isQqImageUrl).catch(() => {
    throw new Error('QQ 图片下载失败，请使用 10MB 以内的图片重新发送')
  })
  const type = sniffMediaType(buffer.subarray(0, 16))
  if (!type || !['.jpg', '.png', '.gif', '.webp'].includes(type.ext)) throw new Error('不支持的图片格式')
  return { buffer, mimeType: type.mime, name: `emoji-${crypto.randomUUID()}${type.ext}` }
}

export async function downloadSticker(content: string, fetchImpl: FetchLike = fetch) {
  let data: Record<string, unknown> | null
  try {
    data = asRecord(JSON.parse(content))
  } catch {
    return null
  }
  const urls = [...allowedUrlsFromAddress(data?.url), ...allowedUrlsFromAddress(data?.light_url)]
  for (const url of [...new Set(urls)].slice(0, 3)) {
    try {
      const { buffer } = await fetchLimited(url, MAX_IMAGE_BYTES, 10000, {}, fetchImpl)
      const type = sniffMediaType(buffer.subarray(0, 16))
      if (type?.kind === 'image' && type.ext !== '.heic') return { buffer, fileName: `sticker${type.ext}` }
    } catch {
      // Signed URLs can expire; try the next CDN without logging private URLs.
    }
  }
  return null
}

export async function downloadCommentImage(
  card: ShareCardInfo,
  outputDir: string,
): Promise<DownloadedShareMedia | null> {
  const comment = card.comment
  if (!comment?.imageUrls.length) return null
  if (!/^\d{10,25}$/.test(comment.id)) throw new Error('invalid comment ID')
  for (const url of comment.imageUrls.slice(0, 3)) {
    let buffer: Buffer
    try {
      buffer = (await fetchLimited(url, MAX_IMAGE_BYTES, 20000, {})).buffer
    } catch {
      continue
    }
    let type = sniffMediaType(buffer)
    if (type?.mime === 'image/heic') {
      const { default: convert } = await import('heic-convert')
      buffer = Buffer.from(await convert({ buffer, format: 'JPEG', quality: 0.92 }))
      type = sniffMediaType(buffer)
    }
    if (type?.kind !== 'image' || buffer.length > MAX_IMAGE_BYTES) continue
    const dir = path.join(outputDir, 'comments')
    await fs.promises.mkdir(dir, { recursive: true })
    const file = path.join(dir, comment.id + type.ext)
    await fs.promises.writeFile(file, buffer, { mode: 0o600 })
    return {
      itemId: card.itemId,
      kind: 'images',
      files: [{ kind: 'image', path: file, size: buffer.length, mime: type.mime }],
    }
  }
  throw new Error('comment image unavailable')
}

export interface ResolveShareMediaOptions {
  cdpUrl: string
  pageUrlPrefix?: string
  itemId: string
  outputDir: string
  log?: Logger
}

const inflight = new Map<string, Promise<DownloadedShareMedia | null>>()

/**
 * Resolve a Douyin share card's media (video or 图文 images) via the already
 * logged-in Chromium CDP page, download it locally and return safe file paths.
 * The approach mirrors CialloJS/douyin.ts's awemeDetail extraction while using
 * the existing browser session for authenticated requests and CDN fetching.
 */
export async function resolveShareMedia({
  cdpUrl,
  itemId,
  outputDir,
  log = console.log,
}: ResolveShareMediaOptions): Promise<DownloadedShareMedia | null> {
  if (!/^\d{10,25}$/.test(itemId)) throw new Error('invalid share itemId')
  const key = `${outputDir}:${itemId}`
  const running = inflight.get(key)
  if (running) return running
  const task = resolveShareMediaInner({ cdpUrl, itemId, outputDir, log }).finally(() => {
    inflight.delete(key)
  })
  inflight.set(key, task)
  return task
}

async function resolveShareMediaInner({
  cdpUrl,
  itemId,
  outputDir,
  log = console.log,
}: {
  cdpUrl: string
  itemId: string
  outputDir: string
  log?: Logger
}): Promise<DownloadedShareMedia | null> {
  const browser = await chromium.connectOverCDP(cdpUrl, { timeout: 8_000 })
  try {
    const context = browser.contexts()[0]
    if (!context) throw new Error('no browser context in CDP session')
    let page: Page | null = null
    const captured: { detail: Record<string, unknown> | null } = { detail: null }
    let browserUserAgent = ''
    let cookieHeader = ''
    try {
      page = await context.newPage()
      page.on('response', (response: PlaywrightResponse) => {
        void (async () => {
          try {
            const url = response.url()
            const pathname = new URL(url).pathname
            if (!pathname.includes('/aweme/v1/web/') || !pathname.includes('/aweme/detail')) return
            const json = (await response.json()) as unknown
            const envelope = asRecord(json)
            if (!envelope) return
            const direct = asRecord(envelope.aweme_detail)
            const many = Array.isArray(envelope.aweme_details)
              ? envelope.aweme_details.map((x) => asRecord(x)).filter((x): x is Record<string, unknown> => Boolean(x))
              : []
            const candidates = [direct, ...many].filter((x): x is Record<string, unknown> => Boolean(x))
            for (const candidate of candidates) {
              if (String(candidate.aweme_id ?? '') !== itemId) continue
              if (!captured.detail || detailScore(candidate) > detailScore(captured.detail)) {
                captured.detail = candidate
              }
            }
          } catch {
            // ignore unrelated/malformed JSON responses
          }
        })()
      })
      await page
        .goto(`${SHARE_PAGE_PREFIX}${itemId}`, { waitUntil: 'domcontentloaded', timeout: 30_000 })
        .catch((err: unknown) => {
          log(`[share-media] page load warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      for (let i = 0; i < 60 && !captured.detail; i++) {
        await page.waitForTimeout(200)
      }
      const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> =>
        Promise.race([p, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]).catch(() => fallback)
      browserUserAgent = await withTimeout(
        page.evaluate(() => navigator.userAgent),
        5_000,
        '',
      )
      const cookies = await withTimeout(
        context.cookies(['https://www.douyin.com', 'https://imapi.snssdk.com', 'https://frontier-im.douyin.com']),
        5_000,
        [],
      )
      cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
    } finally {
      if (page) {
        await Promise.race([page.close(), new Promise<void>((resolve) => setTimeout(resolve, 5_000))]).catch(() => {})
      }
    }

    const detail = captured.detail
    if (!detail) throw new Error('作品详情未加载（可能已删除、不可见，或需要重新登录抖音）')

    const record = detail as Record<string, unknown>
    const video = asRecord(record.video)
    const images = Array.isArray(record.images) ? record.images : []
    const awemeType = Number(record.aweme_type ?? 0)
    const isSlides =
      Boolean(record.is_slides) || awemeType === 68 || (images.length > 0 && positiveNumber(video?.duration) <= 0)
    const title = String(record.desc ?? '')
      .trim()
      .slice(0, 300)
    const itemDir = path.join(outputDir, itemId)
    fs.rmSync(itemDir, { recursive: true, force: true })
    fs.mkdirSync(itemDir, { recursive: true })

    const userAgent =
      browserUserAgent ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'
    const headers = {
      'User-Agent': userAgent,
      Referer: 'https://www.douyin.com/',
      Cookie: cookieHeader,
    }

    const saved: DownloadedShareMediaFile[] = []
    if (images.length > 0 && isSlides) {
      const count = Math.min(images.length, MAX_IMAGE_COUNT)
      for (let i = 0; i < count; i++) {
        const image = asRecord(images[i])
        if (!image) continue
        const urls = allowedUrlsFromAddress(image)
        for (const url of urls) {
          try {
            const { buffer } = await fetchLimited(url, MAX_IMAGE_BYTES, 45_000, headers)
            const sniffed = sniffMediaType(buffer)
            if (sniffed?.kind !== 'image') continue
            const fp = path.join(itemDir, `image-${i + 1}${sniffed.ext}`)
            fs.writeFileSync(fp, buffer)
            saved.push({
              kind: 'image',
              path: fp,
              size: buffer.length,
              mime: sniffed.mime,
              width: positiveNumber(image.width) || undefined,
              height: positiveNumber(image.height) || undefined,
            })
            break
          } catch (err) {
            if (err instanceof MediaTooLargeError) break
          }
        }
      }
      if (saved.length === 0) throw new Error('图文作品原图下载失败')
      return { itemId, kind: 'images', title, files: saved }
    }

    const candidates = collectVideoCandidates(record)
    let sawOverLimit = false
    let lastError: unknown = null
    for (const candidate of candidates) {
      if (candidate.size > MAX_VIDEO_BYTES) {
        sawOverLimit = true
        continue
      }
      for (const url of candidate.urls) {
        try {
          const { buffer } = await fetchLimited(url, MAX_VIDEO_BYTES, 90_000, headers)
          const sniffed = sniffMediaType(buffer)
          if (sniffed?.kind !== 'video') throw new Error('unexpected media signature')
          const fp = path.join(itemDir, 'video.mp4')
          fs.writeFileSync(fp, buffer)
          saved.push({
            kind: 'video',
            path: fp,
            size: buffer.length,
            mime: sniffed.mime,
            width: candidate.width || undefined,
            height: candidate.height || undefined,
          })
          return { itemId, kind: 'video', title, files: saved }
        } catch (err) {
          lastError = err
          if (err instanceof MediaTooLargeError) {
            sawOverLimit = true
            break
          }
        }
      }
    }
    if (sawOverLimit) throw new Error('视频文件超过 QQ 上传大小上限')
    throw new Error(lastError instanceof Error ? `视频下载失败：${lastError.message}` : '作品中没有可下载的视频')
  } finally {
    await browser.close().catch(() => {})
  }
}
