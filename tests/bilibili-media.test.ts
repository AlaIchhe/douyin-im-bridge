import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  downloadBilibiliVideo,
  fetchBilibiliVideoInfo,
  isAllowedBilibiliMediaUrl,
  isPrivateOrReservedIp,
  parseDirectBilibiliVideoUrl,
  resolveBilibiliVideoLink,
} from '../src/core/bilibili-media.js'
import type { FetchLike } from '../src/types.js'

const BVID = 'BV1Ab2Cd3Ef4'
const MP4 = Buffer.alloc(2048, 0x2a)
MP4.writeUInt32BE(24, 0)
MP4.write('ftypisom', 4, 'latin1')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function makeFetch(calls: string[] = []): FetchLike {
  return async (input) => {
    const url = String(input)
    calls.push(url)
    if (url === 'https://b23.tv/short') {
      return new Response(null, {
        status: 302,
        headers: { location: `https://www.bilibili.com/video/${BVID}?p=1` },
      })
    }
    if (url === 'https://b23.tv/bad') {
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/video' } })
    }
    if (url.startsWith('https://api.bilibili.com/x/web-interface/view?')) {
      return jsonResponse({
        code: 0,
        data: {
          bvid: BVID,
          title: '测试视频',
          duration: 12,
          owner: { name: '测试 UP' },
          cid: 123,
          pages: [{ page: 1, cid: 123, part: '正片', dimension: { width: 1280, height: 720 } }],
          dimension: { width: 1280, height: 720 },
        },
      })
    }
    if (url.startsWith('https://api.bilibili.com/x/player/playurl?')) {
      return jsonResponse({
        code: 0,
        data: {
          quality: 64,
          durl: [
            {
              size: MP4.length,
              url: 'https://upos-sz.bilivideo.com/video.mp4',
              backup_url: ['https://backup.bilivideo.com/video.mp4'],
            },
          ],
        },
      })
    }
    if (url === 'https://upos-sz.bilivideo.com/video.mp4') {
      return new Response(MP4, {
        status: 200,
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(MP4.length) },
      })
    }
    return new Response('not found', { status: 404 })
  }
}

describe('Bilibili video URL handling', () => {
  it('accepts only direct Bilibili video URLs on trusted hosts', () => {
    expect(parseDirectBilibiliVideoUrl(`https://www.bilibili.com/video/${BVID}/?p=2`)).toEqual({
      bvid: BVID,
      page: 2,
      canonicalUrl: `https://www.bilibili.com/video/${BVID}?p=2`,
    })
    expect(parseDirectBilibiliVideoUrl('https://m.bilibili.com/video/av170001/?p=3')).toEqual({
      aid: '170001',
      page: 3,
      canonicalUrl: 'https://www.bilibili.com/video/av170001?p=3',
    })
    expect(parseDirectBilibiliVideoUrl('https://www.bilibili.com/video/AV170001')).toEqual({
      aid: '170001',
      page: 1,
      canonicalUrl: 'https://www.bilibili.com/video/av170001',
    })
    expect(parseDirectBilibiliVideoUrl('https://m.bilibili.com/video/av0')).toBeNull()
    expect(parseDirectBilibiliVideoUrl(`https://b23.tv/BV${BVID.slice(2)}`)).toBeNull()
    expect(parseDirectBilibiliVideoUrl('https://www.bilibili.com.evil.example/video/BV1Ab2Cd3Ef4')).toBeNull()
    expect(parseDirectBilibiliVideoUrl('https://www.bilibili.com/video/BV1Ab2Cd3Ef4 extra')).toBeNull()
    expect(isAllowedBilibiliMediaUrl('https://upos-sz.bilivideo.com/video.mp4')).toBe(true)
    expect(isAllowedBilibiliMediaUrl('http://upos-sz.bilivideo.com/video.mp4')).toBe(false)
    expect(isAllowedBilibiliMediaUrl('https://evil.example/video.mp4')).toBe(false)
  })

  it('resolves b23.tv short links only through trusted redirects', async () => {
    const calls: string[] = []
    const fetchImpl = makeFetch(calls)
    const resolved = await resolveBilibiliVideoLink('https://b23.tv/short', { fetchImpl })
    expect(resolved?.bvid).toBe(BVID)
    await expect(resolveBilibiliVideoLink('https://b23.tv/bad', { fetchImpl })).rejects.toThrow('B 站短链解析失败')
    expect(calls.some((url) => url === 'https://b23.tv/short')).toBe(true)
  })

  it('fetches video metadata and downloads a reusable MP4', async () => {
    const calls: string[] = []
    const fetchImpl = makeFetch(calls)
    const info = await fetchBilibiliVideoInfo(`https://www.bilibili.com/video/${BVID}`, { fetchImpl })
    expect(info).toMatchObject({
      bvid: BVID,
      title: '测试视频',
      owner: '测试 UP',
      width: 1280,
      height: 720,
      quality: 64,
      size: MP4.length,
    })
    expect(info.urls).toHaveLength(2)

    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-media-test-'))
    try {
      const first = await downloadBilibiliVideo(`https://www.bilibili.com/video/${BVID}`, outputDir, { fetchImpl })
      expect(first.path).toBe(path.join(outputDir, BVID, `${BVID}.mp4`))
      expect(fs.statSync(first.path).size).toBe(MP4.length)
      expect(fs.readFileSync(first.path).subarray(4, 8).toString('latin1')).toBe('ftyp')
      const downloadCalls = calls.filter((url) => url.endsWith('/video.mp4')).length
      expect(downloadCalls).toBe(1)

      const second = await downloadBilibiliVideo(`https://www.bilibili.com/video/${BVID}`, outputDir, { fetchImpl })
      expect(second.path).toBe(first.path)
      expect(calls.filter((url) => url.endsWith('/video.mp4')).length).toBe(downloadCalls)

      const viaAid = await downloadBilibiliVideo('https://m.bilibili.com/video/av170001', outputDir, { fetchImpl })
      expect(viaAid.bvid).toBe(BVID)
      expect(viaAid.path).toBe(first.path)
      expect(calls.some((url) => url.includes('/web-interface/view?aid=170001'))).toBe(true)
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true })
    }
  })

  it('rejects videos whose CDN URLs are not on trusted Bilibili hosts', async () => {
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input)
      if (url.includes('/web-interface/view')) {
        return jsonResponse({
          code: 0,
          data: { title: 'bad', duration: 1, cid: 1, pages: [{ page: 1, cid: 1 }] },
        })
      }
      return jsonResponse({
        code: 0,
        data: { quality: 64, durl: [{ size: 2048, url: 'https://evil.example/video.mp4' }] },
      })
    }
    await expect(fetchBilibiliVideoInfo(`https://www.bilibili.com/video/${BVID}`, { fetchImpl })).rejects.toThrow(
      'B 站视频下载地址不可用',
    )
  })

  it('follows public HTTPS 302 redirects from trusted Bilibili CDN nodes', async () => {
    const calls: string[] = []
    const baseFetch = makeFetch(calls)
    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input)
      if (url === 'https://upos-sz.bilivideo.com/video.mp4') {
        calls.push(url)
        return new Response(null, {
          status: 302,
          headers: { location: 'https://edge-node.example.com/upgcxcode/video.mp4' },
        })
      }
      if (url === 'https://edge-node.example.com/upgcxcode/video.mp4') {
        calls.push(url)
        return new Response(MP4, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(MP4.length) },
        })
      }
      return baseFetch(input, init)
    }

    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-redirect-ok-'))
    try {
      const video = await downloadBilibiliVideo(`https://www.bilibili.com/video/${BVID}`, outputDir, {
        fetchImpl,
        lookupHost: async () => ['114.114.114.114'],
      })
      expect(fs.statSync(video.path).size).toBe(MP4.length)
      expect(calls).toContain('https://edge-node.example.com/upgcxcode/video.mp4')
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true })
    }
  })

  it('blocks unsafe or private-network 302 redirect targets from CDN nodes', async () => {
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true)
    expect(isPrivateOrReservedIp('10.1.2.3')).toBe(true)
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true)
    expect(isPrivateOrReservedIp('172.16.0.1')).toBe(true)
    expect(isPrivateOrReservedIp('192.168.1.1')).toBe(true)
    expect(isPrivateOrReservedIp('::1')).toBe(true)
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true)
    expect(isPrivateOrReservedIp('114.114.114.114')).toBe(false)
    expect(isPrivateOrReservedIp('240e:ff:e020:9ae::')).toBe(false)

    const makeRedirectFetch = (location: string): FetchLike => {
      const baseFetch = makeFetch()
      return async (input, init) => {
        const url = String(input)
        if (url === 'https://upos-sz.bilivideo.com/video.mp4' || url === 'https://backup.bilivideo.com/video.mp4') {
          return new Response(null, { status: 302, headers: { location } })
        }
        return baseFetch(input, init)
      }
    }

    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-redirect-block-'))
    try {
      await expect(
        downloadBilibiliVideo(`https://www.bilibili.com/video/${BVID}`, outputDir, {
          fetchImpl: makeRedirectFetch('https://127.0.0.1/video.mp4'),
        }),
      ).rejects.toThrow('blocked private redirect media IP')

      await expect(
        downloadBilibiliVideo(`https://www.bilibili.com/video/${BVID}`, outputDir, {
          fetchImpl: makeRedirectFetch('http://edge-node.example.com/video.mp4'),
        }),
      ).rejects.toThrow('blocked unsafe redirect media URL')

      await expect(
        downloadBilibiliVideo(`https://www.bilibili.com/video/${BVID}`, outputDir, {
          fetchImpl: makeRedirectFetch('https://edge-node.example.com/video.mp4'),
          lookupHost: async () => ['10.0.0.5'],
        }),
      ).rejects.toThrow('blocked private redirect media IP')
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true })
    }
  })
})
