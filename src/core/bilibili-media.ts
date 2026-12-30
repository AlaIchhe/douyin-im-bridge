import dns from 'node:dns/promises'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import type { FetchLike, Logger } from '../types.js'

export interface BilibiliVideoLink {
  bvid?: string
  aid?: string
  page: number
  canonicalUrl: string
}

export interface BilibiliVideoInfo extends BilibiliVideoLink {
  bvid: string
  cid: number
  title: string
  owner: string
  duration: number
  width: number
  height: number
  quality: number
  size: number
  urls: string[]
}

export interface DownloadedBilibiliVideo extends BilibiliVideoInfo {
  path: string
}

export interface BilibiliDownloadOptions {
  fetchImpl?: FetchLike
  lookupHost?: (hostname: string) => Promise<string[]>
  maxBytes?: number
  log?: Logger
}

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'
const PAGE_HOSTS = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'])
const SHORT_HOSTS = new Set(['b23.tv', 'www.b23.tv'])
const CDN_SUFFIXES = [
  'bilivideo.com',
  'bilivideo.cn',
  'hdslb.com',
  'biliapi.net',
  'biliapi.com',
  'bilibili.com',
  'akamaized.net',
] as const
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_VIDEO_BYTES = 500 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000
const inflight = new Map<string, Promise<DownloadedBilibiliVideo>>()

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function positiveNumber(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function parseStrictUrl(raw: string): URL | null {
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed)) return null
  try {
    return new URL(trimmed)
  } catch {
    return null
  }
}

function isAllowedPageHost(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  return PAGE_HOSTS.has(host) || SHORT_HOSTS.has(host)
}

export function parseDirectBilibiliVideoUrl(raw: string): BilibiliVideoLink | null {
  const url = parseStrictUrl(raw)
  if (!url) return null
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username || url.password) return null
  if (url.port && url.port !== '443' && url.port !== '80') return null
  if (!PAGE_HOSTS.has(url.hostname.toLowerCase())) return null
  const bvMatch = url.pathname.match(/^\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/)
  const avMatch = bvMatch ? null : url.pathname.match(/^\/video\/av([1-9]\d{0,19})(?:\/|$)/i)
  if (!bvMatch?.[1] && !avMatch?.[1]) return null
  let page = 1
  const pageParam = url.searchParams.get('p')
  if (pageParam !== null) {
    if (!/^[1-9]\d{0,2}$/.test(pageParam)) return null
    page = Number(pageParam)
    if (page > 999) return null
  }
  if (bvMatch?.[1]) {
    const bvid = bvMatch[1]
    return {
      bvid,
      page,
      canonicalUrl: `https://www.bilibili.com/video/${bvid}${page > 1 ? `?p=${page}` : ''}`,
    }
  }
  const aid = avMatch![1]!
  return {
    aid,
    page,
    canonicalUrl: `https://www.bilibili.com/video/av${aid}${page > 1 ? `?p=${page}` : ''}`,
  }
}

export function isAllowedBilibiliMediaUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  return CDN_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b, c] = parts as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
  if (a === 169 && b === 254) return true // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  if (a >= 224) return true // Multicast + reserved
  return false
}

function extractMappedIpv4(ip: string): string | null {
  const lower = ip.toLowerCase()
  if (!lower.startsWith('::ffff:')) return null
  const tail = lower.slice('::ffff:'.length)
  if (net.isIPv4(tail)) return tail
  const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (!hexMatch?.[1] || !hexMatch[2]) return null
  const hi = Number.parseInt(hexMatch[1], 16)
  const lo = Number.parseInt(hexMatch[2], 16)
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip =
    rawIp
      .trim()
      .replace(/^\[|\]$/g, '')
      .split('%')[0] ?? ''
  const ipVersion = net.isIP(ip)
  if (ipVersion === 4) return isPrivateOrReservedIpv4(ip)
  if (ipVersion === 6) {
    const mappedV4 = extractMappedIpv4(ip)
    if (mappedV4) return isPrivateOrReservedIpv4(mappedV4)
    const lower = ip.toLowerCase()
    if (lower === '::' || lower === '::1') return true
    if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true // ULA fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(lower)) return true // Link-local fe80::/10
    if (lower.startsWith('ff')) return true // Multicast ff00::/8
    if (lower.startsWith('2001:db8:') || lower.startsWith('2001:0db8:')) return true
    return false
  }
  return true
}

async function defaultLookupHost(hostname: string): Promise<string[]> {
  const records = await dns.lookup(hostname, { all: true, verbatim: true })
  return records.map((r) => r.address)
}

async function assertSafeRedirectMediaUrl(
  raw: string,
  lookupHost?: (hostname: string) => Promise<string[]>,
): Promise<void> {
  if (isAllowedBilibiliMediaUrl(raw)) return
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('blocked unsafe redirect media URL')
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('blocked unsafe redirect media URL')
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa')
  ) {
    throw new Error('blocked unsafe redirect media URL')
  }
  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) throw new Error('blocked private redirect media IP')
    return
  }
  if (!host.includes('.')) {
    throw new Error('blocked unsafe redirect media URL')
  }
  if (lookupHost) {
    const addresses = await lookupHost(host)
    if (!addresses.length || addresses.some((ip) => isPrivateOrReservedIp(ip))) {
      throw new Error('blocked private redirect media IP')
    }
  }
}

export async function resolveBilibiliVideoLink(
  raw: string,
  { fetchImpl = fetch }: { fetchImpl?: FetchLike } = {},
): Promise<BilibiliVideoLink | null> {
  const direct = parseDirectBilibiliVideoUrl(raw)
  if (direct) return direct
  const url = parseStrictUrl(raw)
  if (!url) return null
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username || url.password) return null
  if (!SHORT_HOSTS.has(url.hostname.toLowerCase())) return null
  if (url.pathname.length < 2) return null

  let current = url.toString()
  try {
    for (let hop = 0; hop <= 4; hop++) {
      const response = await fetchImpl(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(10_000),
      })
      if (REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => {})
        const location = response.headers.get('location')
        if (!location) throw new Error('缺少跳转地址')
        const next = new URL(location, current)
        if (!isAllowedPageHost(next) || (next.protocol !== 'https:' && next.protocol !== 'http:')) {
          throw new Error('跳转到了不受支持的地址')
        }
        if (next.username || next.password) throw new Error('跳转地址不合法')
        current = next.toString()
        const resolved = parseDirectBilibiliVideoUrl(current)
        if (resolved) return resolved
        continue
      }
      await response.body?.cancel().catch(() => {})
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const resolved = parseDirectBilibiliVideoUrl(current)
      if (resolved) return resolved
      throw new Error('未指向有效的视频页面')
    }
    throw new Error('跳转次数过多')
  } catch (err) {
    throw new Error(`B 站短链解析失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

async function requestJson(
  fetchImpl: FetchLike,
  url: string,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: {
      'User-Agent': USER_AGENT,
      Referer: 'https://www.bilibili.com/',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text()
  let body: Record<string, unknown> | null = null
  try {
    body = asRecord(JSON.parse(text))
  } catch {
    body = null
  }
  return { status: response.status, body }
}

export async function fetchBilibiliVideoInfo(
  rawUrl: string,
  { fetchImpl = fetch }: { fetchImpl?: FetchLike } = {},
): Promise<BilibiliVideoInfo> {
  const link = await resolveBilibiliVideoLink(rawUrl, { fetchImpl })
  if (!link) throw new Error('不是有效的 B 站视频链接')

  const viewQuery = link.bvid ? `bvid=${encodeURIComponent(link.bvid)}` : `aid=${encodeURIComponent(link.aid || '')}`
  const view = await requestJson(fetchImpl, `https://api.bilibili.com/x/web-interface/view?${viewQuery}`)
  if (!view.body || view.status >= 400) throw new Error(`B 站视频信息请求失败：HTTP ${view.status}`)
  if (Number(view.body.code) !== 0) {
    throw new Error(`B 站视频信息获取失败：${asString(view.body.message) || `code=${String(view.body.code)}`}`)
  }
  const data = asRecord(view.body.data)
  if (!data) throw new Error('B 站视频信息为空')
  const resolvedBvid = asString(data.bvid).trim() || link.bvid || ''
  if (!/^BV[0-9A-Za-z]{10}$/.test(resolvedBvid)) throw new Error('B 站视频缺少有效的 bvid')

  const pages = Array.isArray(data.pages)
    ? data.pages.map(asRecord).filter((item): item is Record<string, unknown> => Boolean(item))
    : []
  let pageInfo: Record<string, unknown> | null = null
  if (pages.length) {
    pageInfo = pages.find((item) => Number(item.page) === link.page) ?? null
    if (!pageInfo) throw new Error(`B 站视频不存在分P：${link.page}`)
  }
  const cid = positiveNumber(pageInfo?.cid ?? data.cid)
  if (!cid) throw new Error('B 站视频缺少 cid')
  const dimension = asRecord(pageInfo?.dimension) ?? asRecord(data.dimension)
  const owner = asRecord(data.owner)
  const baseTitle = asString(data.title).trim() || resolvedBvid
  const part = asString(pageInfo?.part).trim()
  const title = (pages.length > 1 && part ? `${baseTitle}（${part}）` : baseTitle).slice(0, 300)

  const play = await requestJson(
    fetchImpl,
    `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(resolvedBvid)}&cid=${cid}&qn=80&fnval=1&platform=html5&high_quality=1`,
  )
  if (!play.body || play.status >= 400) throw new Error(`B 站视频地址请求失败：HTTP ${play.status}`)
  if (Number(play.body.code) !== 0) {
    throw new Error(`B 站视频下载地址获取失败：${asString(play.body.message) || `code=${String(play.body.code)}`}`)
  }
  const playData = asRecord(play.body.data)
  const durls = Array.isArray(playData?.durl)
    ? playData.durl.map(asRecord).filter((item): item is Record<string, unknown> => Boolean(item))
    : []
  if (durls.length === 0) throw new Error('B 站未返回可下载视频')
  if (durls.length > 1) throw new Error('该 B 站视频包含多个分段，暂不支持发送')
  const first = durls[0]
  if (!first) throw new Error('B 站未返回可下载视频')
  const rawUrls: string[] = []
  const candidates = [first.url, ...(Array.isArray(first.backup_url) ? first.backup_url : [])]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && isAllowedBilibiliMediaUrl(candidate)) rawUrls.push(candidate)
  }
  const urls = [...new Set(rawUrls)]
  if (!urls.length) throw new Error('B 站视频下载地址不可用')

  return {
    bvid: resolvedBvid,
    ...(link.aid ? { aid: link.aid } : {}),
    page: link.page,
    canonicalUrl: `https://www.bilibili.com/video/${resolvedBvid}${link.page > 1 ? `?p=${link.page}` : ''}`,
    cid,
    title,
    owner: asString(owner?.name).trim(),
    duration: positiveNumber(data.duration),
    width: positiveNumber(dimension?.width),
    height: positiveNumber(dimension?.height),
    quality: positiveNumber(playData?.quality),
    size: positiveNumber(first.size),
    urls,
  }
}

async function readHeader(filePath: string): Promise<Buffer> {
  const handle = await fs.open(filePath, 'r')
  try {
    const buffer = Buffer.alloc(64)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function isMp4Header(head: Buffer): boolean {
  return head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp'
}

async function writeAll(handle: Awaited<ReturnType<typeof fs.open>>, data: Uint8Array): Promise<void> {
  let offset = 0
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset)
    if (bytesWritten <= 0) throw new Error('failed to write Bilibili video')
    offset += bytesWritten
  }
}

async function downloadToFile(
  url: string,
  tempPath: string,
  maxBytes: number,
  fetchImpl: FetchLike,
  lookupHost?: (hostname: string) => Promise<string[]>,
): Promise<number> {
  let currentUrl = url
  for (let redirect = 0; redirect <= 4; redirect++) {
    if (redirect === 0) {
      if (!isAllowedBilibiliMediaUrl(currentUrl)) throw new Error('blocked non-Bilibili media URL')
    } else {
      await assertSafeRedirectMediaUrl(currentUrl, lookupHost)
    }
    const response = await fetchImpl(currentUrl, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Referer: 'https://www.bilibili.com/',
        Accept: 'video/mp4,video/*,*/*',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    })
    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => {})
      const location = response.headers.get('location')
      if (!location) throw new Error(`B 站视频跳转缺少地址（HTTP ${response.status}）`)
      currentUrl = new URL(location, currentUrl).toString()
      continue
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`B 站视频下载失败：HTTP ${response.status}`)
    }
    const contentLength = Number(response.headers.get('content-length') ?? 0)
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw new Error('B 站视频超过大小上限')
    }

    const reader = response.body?.getReader()
    const handle = await fs.open(tempPath, 'w', 0o600)
    let total = 0
    try {
      if (!reader) {
        const buffer = Buffer.from(await response.arrayBuffer())
        total = buffer.length
        if (total > maxBytes) throw new Error('B 站视频超过大小上限')
        await writeAll(handle, buffer)
      } else {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value?.length) continue
          total += value.length
          if (total > maxBytes) {
            await reader.cancel().catch(() => {})
            throw new Error('B 站视频超过大小上限')
          }
          await writeAll(handle, value)
        }
      }
    } catch (err) {
      await handle.close().catch(() => {})
      await fs.rm(tempPath, { force: true }).catch(() => {})
      throw err
    }
    await handle.close()
    return total
  }
  throw new Error('B 站视频下载跳转次数过多')
}

async function downloadBilibiliVideoInner(
  rawUrl: string,
  outputDir: string,
  { fetchImpl = fetch, lookupHost, maxBytes = MAX_VIDEO_BYTES, log }: BilibiliDownloadOptions,
): Promise<DownloadedBilibiliVideo> {
  const info = await fetchBilibiliVideoInfo(rawUrl, { fetchImpl })
  if (info.size > maxBytes) {
    throw new Error(`B 站视频超过 ${Math.round(maxBytes / (1024 * 1024))}MB 上限`)
  }
  const dir = path.join(outputDir, info.bvid)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const filePath = path.join(dir, `${info.bvid}${info.page > 1 ? `-p${info.page}` : ''}.mp4`)
  try {
    const stat = await fs.stat(filePath)
    if (
      stat.isFile() &&
      stat.size > 1024 &&
      (info.size === 0 || stat.size === info.size) &&
      isMp4Header(await readHeader(filePath))
    ) {
      await fs.chmod(filePath, 0o600).catch(() => {})
      return { ...info, path: filePath, size: stat.size }
    }
  } catch {
    // Missing or unusable cache: download below.
  }

  log?.(
    `[bilibili] downloading ${info.bvid}${info.page > 1 ? ` p${info.page}` : ''}${info.size ? ` (${Math.round(info.size / (1024 * 1024))}MB)` : ''}`,
  )
  const effectiveLookup = lookupHost ?? (fetchImpl === fetch ? defaultLookupHost : undefined)
  let lastError: unknown = null
  for (const url of info.urls) {
    const tempPath = `${filePath}.part-${process.pid}-${Date.now()}`
    try {
      const size = await downloadToFile(url, tempPath, maxBytes, fetchImpl, effectiveLookup)
      if (size <= 1024 || !isMp4Header(await readHeader(tempPath))) {
        throw new Error('B 站返回的文件不是有效 MP4')
      }
      await fs.rm(filePath, { force: true })
      await fs.rename(tempPath, filePath)
      await fs.chmod(filePath, 0o600).catch(() => {})
      log?.(`[bilibili] saved ${info.bvid} (${Math.round(size / (1024 * 1024))}MB)`)
      return { ...info, path: filePath, size }
    } catch (err) {
      lastError = err
      log?.(`[bilibili] download failed ${info.bvid}: ${err instanceof Error ? err.message : String(err)}`)
      await fs.rm(tempPath, { force: true }).catch(() => {})
    }
  }
  throw lastError instanceof Error ? lastError : new Error('B 站视频下载失败')
}

export async function downloadBilibiliVideo(
  rawUrl: string,
  outputDir: string,
  options: BilibiliDownloadOptions = {},
): Promise<DownloadedBilibiliVideo> {
  const key = `${outputDir}:${rawUrl.trim()}`
  const running = inflight.get(key)
  if (running) return running
  const task = downloadBilibiliVideoInner(rawUrl, outputDir, options).finally(() => {
    inflight.delete(key)
  })
  inflight.set(key, task)
  return task
}
