import { DurableObject } from 'cloudflare:workers'
import {
  DOWNLOADER_WAKE_BINDING,
  type DownloaderWakeNamespace,
  downloaderWakeStub,
} from '../server/adapters/gateways/downloader-wake'
import { buildErrorBody } from '../server/lib/http-errors'

export const DOWNLOADER_WAKE_PATH = '/api/downloads/downloaders/me/wake'
// Set by the Worker after it authenticated the downloader's token; the object
// trusts it because only the Worker can reach the object.
const DOWNLOADER_ID_HEADER = 'X-ZPan-Downloader-Id'
export const WAKE_MESSAGE = 'wake'
export const PING_MESSAGE = 'ping'
export const PONG_MESSAGE = 'pong'

type ResolveDownloaderToken = (token: string) => Promise<{ downloaderId: string } | null>

// Holds every downloader's wake socket through the Hibernation API: an idle
// socket costs no duration, and the downloader's keepalive pings are answered
// by the runtime without waking the object. A ring sends one message per
// socket; outgoing messages are free (docs/design/downloader-wake.md).
export class DownloaderWake extends DurableObject<Record<string, unknown>> {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_MESSAGE, PONG_MESSAGE))
  }

  async fetch(request: Request): Promise<Response> {
    const downloaderId = request.headers.get(DOWNLOADER_ID_HEADER)
    if (!downloaderId) return new Response('Missing downloader', { status: 400 })
    // A reconnect replaces the downloader's earlier socket.
    for (const previous of this.ctx.getWebSockets(downloaderId)) {
      previous.close(1000, 'replaced')
    }
    const pair = new WebSocketPair()
    this.ctx.acceptWebSocket(pair[1], [downloaderId])
    return new Response(null, { status: 101, webSocket: pair[0] })
  }

  // Rings the given downloaders, or all of them. Returns how many sockets were rung.
  async wake(downloaderIds?: string[]): Promise<number> {
    const sockets = downloaderIds ? downloaderIds.flatMap((id) => this.ctx.getWebSockets(id)) : this.ctx.getWebSockets()
    let rung = 0
    for (const socket of sockets) {
      try {
        socket.send(WAKE_MESSAGE)
        rung++
      } catch {
        // A socket closing under us: its downloader reconnects and polls.
      }
    }
    return rung
  }

  async webSocketMessage(): Promise<void> {
    // Downloaders send only keepalive pings, which the auto-response answers.
  }

  async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code, 'closed')
    } catch {
      // Already closed.
    }
  }
}

// Authenticates a downloader's wake socket before the app (and its middleware)
// sees the request, then hands the upgrade to the Durable Object.
export async function handleDownloaderWakeRequest(
  request: Request,
  env: Record<string, unknown>,
  resolveDownloaderToken: ResolveDownloaderToken,
): Promise<Response> {
  const namespace = env[DOWNLOADER_WAKE_BINDING] as DownloaderWakeNamespace | undefined
  if (!namespace) return wakeError(501, 'Wake sockets are not available on this deployment')
  if (request.method !== 'GET') return wakeError(405, 'Method not allowed')
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return wakeError(426, 'Expected a WebSocket upgrade')
  }
  const authorization = request.headers.get('Authorization')
  const token = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length).trim() : ''
  const downloader = token ? await resolveDownloaderToken(token) : null
  if (!downloader) return wakeError(401, 'Unauthorized')
  const headers = new Headers(request.headers)
  headers.delete('Authorization')
  headers.set(DOWNLOADER_ID_HEADER, downloader.downloaderId)
  const stub = downloaderWakeStub(namespace) as unknown as { fetch(request: Request): Promise<Response> }
  return stub.fetch(new Request(request.url, { method: 'GET', headers }))
}

function wakeError(status: number, message: string): Response {
  return Response.json(buildErrorBody(status, message), { status })
}
