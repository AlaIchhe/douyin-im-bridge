import crypto from 'node:crypto'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { type WebSocket, WebSocketServer } from 'ws'
import type { WebhookAdapterConfig } from '../config.js'
import type { InboundEvent, SystemAlert } from '../types.js'
import { BaseAdapter, type BaseAdapterOptions } from './base.js'

function readJsonBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > maxBytes) {
        req.destroy()
        reject(new Error('payload too large'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {})
      } catch {
        reject(new Error('invalid json'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(body)
}

function toPublicError(err: unknown): { status: number; code: string } {
  const msg = err instanceof Error ? err.message : ''
  if (msg === 'invalid json') return { status: 400, code: 'invalid_json' }
  if (msg === 'payload too large') return { status: 413, code: 'payload_too_large' }
  if (msg === 'empty outbound message') return { status: 400, code: 'empty_message' }
  if (msg.startsWith('target friend not found') || msg === 'peer address not found') {
    return { status: 404, code: 'peer_not_found' }
  }
  return { status: 400, code: 'request_failed' }
}

/**
 * Universal HTTP REST + Outbound Webhook (HMAC-SHA256) + Bidirectional WebSocket adapter.
 */
export class WebhookAdapter extends BaseAdapter<WebhookAdapterConfig> {
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  private readonly clients = new Set<WebSocket>()
  boundPort = 0

  constructor(opts: Omit<BaseAdapterOptions<WebhookAdapterConfig>, 'name'>) {
    super({ ...opts, name: 'webhook' })
  }

  #checkAuth(req: IncomingMessage, urlObj: URL): boolean {
    const token = this.config.token
    if (!token) return true
    const authHeader = req.headers.authorization || ''
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    const queryToken = urlObj.searchParams.get('token') || ''
    const candidate = bearer || queryToken
    if (!candidate) return false
    const a = Buffer.from(candidate)
    const b = Buffer.from(token)
    return a.length === b.length && crypto.timingSafeEqual(a, b)
  }

  override async start(): Promise<void> {
    await super.start()
    const host = this.config.host || '127.0.0.1'
    const port = Number(this.config.port ?? 18080)

    this.server = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
      if (!this.#checkAuth(req, urlObj)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' })
        return
      }

      try {
        if (req.method === 'GET' && urlObj.pathname === '/health') {
          const health = await this.gateway.getHealth()
          sendJson(res, 200, { ok: true, health })
          return
        }
        if (req.method === 'GET' && urlObj.pathname === '/friends') {
          sendJson(res, 200, { ok: true, friends: this.gateway.listFriends() })
          return
        }
        if (req.method === 'GET' && urlObj.pathname === '/history') {
          const uid = urlObj.searchParams.get('uid') || urlObj.searchParams.get('query') || ''
          const count = Math.min(50, Math.max(1, Number(urlObj.searchParams.get('count') || 10)))
          const history = await this.gateway.getChatHistory(uid, count)
          sendJson(res, 200, { ok: true, history })
          return
        }
        if (req.method === 'POST' && urlObj.pathname === '/send') {
          const body = await readJsonBody(req)
          const result = await this.bus.enqueueOutbound({
            uid: typeof body.uid === 'string' ? body.uid : undefined,
            conversationId: typeof body.conversationId === 'string' ? body.conversationId : undefined,
            query: typeof body.query === 'string' ? body.query : undefined,
            text: String(body.text ?? ''),
            dryRun: Boolean(body.dryRun),
            source: 'webhook-http',
          })
          sendJson(res, 200, result)
          return
        }
        if (req.method === 'POST' && urlObj.pathname === '/command') {
          const body = await readJsonBody(req)
          const reply = await this.commands.execute(String(body.command || body.text || ''), {
            contextId: typeof body.contextId === 'string' ? body.contextId : 'webhook',
          })
          sendJson(res, 200, { ok: true, reply })
          return
        }
        sendJson(res, 404, { ok: false, error: 'not_found' })
      } catch (err) {
        this.log(`[adapter:webhook] http error: ${err instanceof Error ? err.message : String(err)}`)
        const pub = toPublicError(err)
        sendJson(res, pub.status, { ok: false, error: pub.code })
      }
    })

    this.wss = new WebSocketServer({ noServer: true })
    this.server.on('upgrade', (req, socket, head) => {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
      if (urlObj.pathname !== '/ws' || !this.#checkAuth(req, urlObj)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
        socket.destroy()
        return
      }
      this.wss?.handleUpgrade(req, socket, head, (ws) => {
        this.wss?.emit('connection', ws, req)
      })
    })

    this.wss.on('connection', (ws) => {
      this.clients.add(ws)
      ws.send(JSON.stringify({ type: 'hello', ownerUid: this.gateway.ownerUid }))
      ws.on('close', () => this.clients.delete(ws))
      ws.on('message', async (raw) => {
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
        } catch {
          ws.send(JSON.stringify({ type: 'error', error: 'invalid json' }))
          return
        }
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', id: msg.id ?? null }))
          return
        }
        if (msg.type === 'friends') {
          ws.send(JSON.stringify({ type: 'friends', id: msg.id ?? null, friends: this.gateway.listFriends() }))
          return
        }
        if (msg.type === 'command') {
          try {
            const reply = await this.commands.execute(String(msg.command || msg.text || ''), {
              contextId: typeof msg.contextId === 'string' ? msg.contextId : 'webhook-ws',
            })
            ws.send(JSON.stringify({ type: 'command_result', id: msg.id ?? null, ok: true, reply }))
          } catch (err) {
            this.log(`[adapter:webhook] ws command error: ${err instanceof Error ? err.message : String(err)}`)
            ws.send(
              JSON.stringify({
                type: 'command_result',
                id: msg.id ?? null,
                ok: false,
                error: toPublicError(err).code,
              }),
            )
          }
          return
        }
        if (msg.type === 'send') {
          try {
            const result = await this.bus.enqueueOutbound({
              uid: typeof msg.uid === 'string' ? msg.uid : undefined,
              conversationId: typeof msg.conversationId === 'string' ? msg.conversationId : undefined,
              query: typeof msg.query === 'string' ? msg.query : undefined,
              text: String(msg.text ?? ''),
              dryRun: Boolean(msg.dryRun),
              source: 'webhook-ws',
            })
            ws.send(JSON.stringify({ type: 'send_result', id: msg.id ?? null, ...result }))
          } catch (err) {
            this.log(`[adapter:webhook] ws send error: ${err instanceof Error ? err.message : String(err)}`)
            ws.send(
              JSON.stringify({
                type: 'send_result',
                id: msg.id ?? null,
                ok: false,
                error: toPublicError(err).code,
              }),
            )
          }
        }
      })
    })

    await new Promise<void>((resolve, reject) => {
      const srv = this.server!
      srv.once('error', reject)
      srv.listen(port, host, () => {
        srv.off('error', reject)
        resolve()
      })
    })

    const addr = this.server.address()
    this.boundPort = typeof addr === 'object' && addr ? addr.port : port
    this.log(`[adapter:webhook] listening on http://${host}:${this.boundPort} (ws: /ws)`)
  }

  #broadcastWs(payload: unknown): void {
    const str = JSON.stringify(payload)
    for (const ws of this.clients) {
      if (ws.readyState === 1) ws.send(str)
    }
  }

  async #pushWebhook(payload: unknown): Promise<void> {
    const url = this.config.webhookUrl
    if (!url) return
    const body = JSON.stringify(payload)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.config.webhookSecret) {
      const sig = crypto.createHmac('sha256', this.config.webhookSecret).update(body).digest('hex')
      headers['X-Signature-256'] = `sha256=${sig}`
    }
    const r = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) })
    if (!r.ok) {
      throw new Error(`webhook POST ${r.status}`)
    }
  }

  override async onInbound(event: InboundEvent): Promise<void> {
    const payload = { type: 'message', data: event }
    this.#broadcastWs(payload)
    await this.#pushWebhook(payload)
  }

  override async onAlert(alert: SystemAlert): Promise<void> {
    const payload = { type: 'alert', data: alert }
    this.#broadcastWs(payload)
    await this.#pushWebhook(payload)
  }

  override async stop(): Promise<void> {
    await super.stop()
    for (const ws of this.clients) {
      try {
        ws.close()
      } catch {}
    }
    this.clients.clear()
    if (this.wss) {
      this.wss.close()
      this.wss = null
    }
    if (this.server) {
      const srv = this.server
      this.server = null
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  }
}
