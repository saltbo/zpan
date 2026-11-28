import { DurableObject } from 'cloudflare:workers'
import { DOWNLOADER_ID_HEADER } from '../server/adapters/gateways/downloader-wake'

export const WAKE_MESSAGE = 'wake'
export const PING_MESSAGE = 'ping'
export const PONG_MESSAGE = 'pong'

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
