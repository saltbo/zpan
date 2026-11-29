import { DurableObject } from 'cloudflare:workers'
import {
  type DownloaderHubMessage,
  type DownloadProgressReport,
  type DownloadTaskLive,
  type DownloadViewerMessage,
  downloadProgressReportSchema,
} from '@shared/schemas'
import { DOWNLOADER_ID_HEADER, VIEWER_ORG_ID_HEADER } from '../server/adapters/gateways/download-hub'
import { createDeps } from '../server/composition'
import { createCloudflarePlatform } from '../server/platform/cloudflare'
import type { Platform } from '../server/platform/interface'
import type { Deps } from '../server/usecases/deps'
import { recordDownloadProgress } from '../server/usecases/downloads/progress'

export const WAKE_MESSAGE = 'wake'
export const PING_MESSAGE = 'ping'
export const PONG_MESSAGE = 'pong'

const DOWNLOADER_TAG = 'downloader'
const VIEWER_TAG = 'viewer'
const downloaderTag = (id: string) => `downloader:${id}`
const orgTag = (orgId: string) => `org:${orgId}`

const MAX_REPORTS_PER_MESSAGE = 100

const HELLO: DownloaderHubMessage = { type: 'hello', features: ['progress', 'stream'] }

// The download hub (ADR 0025). Downloaders and the browsers that view
// downloads keep WebSockets here through the Hibernation API: an idle socket
// costs no duration, keepalive pings are answered by the runtime without waking
// the object, and outgoing messages are free.
//
// The hub rings a downloader when work for it arrives, tells it when a player
// waits for a piece it should upload, takes its progress reports, and relays
// the live progress to the viewers of each task's organization. The class keeps
// the name it had when it only rang downloaders, since renaming a Durable
// Object class takes a migration.
export class DownloaderWake extends DurableObject<Record<string, unknown>> {
  private runtime: { platform: Platform; deps: Deps } | undefined
  // Reports from one downloader are recorded in order, one batch at a time, so
  // two batches never race on the same task's billing.
  private readonly queues = new Map<string, Promise<void>>()

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_MESSAGE, PONG_MESSAGE))
  }

  async fetch(request: Request): Promise<Response> {
    const downloaderId = request.headers.get(DOWNLOADER_ID_HEADER)
    if (downloaderId) {
      // A reconnect replaces the downloader's earlier socket.
      for (const previous of this.ctx.getWebSockets(downloaderTag(downloaderId))) {
        previous.close(1000, 'replaced')
      }
      const pair = new WebSocketPair()
      this.ctx.acceptWebSocket(pair[1], [DOWNLOADER_TAG, downloaderTag(downloaderId)])
      pair[1].send(JSON.stringify(HELLO))
      return new Response(null, { status: 101, webSocket: pair[0] })
    }
    const orgId = request.headers.get(VIEWER_ORG_ID_HEADER)
    if (orgId) {
      const pair = new WebSocketPair()
      this.ctx.acceptWebSocket(pair[1], [VIEWER_TAG, orgTag(orgId)])
      return new Response(null, { status: 101, webSocket: pair[0] })
    }
    return new Response('Missing downloader or viewer', { status: 400 })
  }

  // Rings the given downloaders, or all of them. Returns how many sockets were rung.
  async wake(downloaderIds?: string[]): Promise<number> {
    const sockets = downloaderIds
      ? downloaderIds.flatMap((id) => this.ctx.getWebSockets(downloaderTag(id)))
      : this.ctx.getWebSockets(DOWNLOADER_TAG)
    return sendAll(sockets, WAKE_MESSAGE)
  }

  // Tells a downloader that a player waits for a piece of the task it fills.
  async stream(downloaderId: string, taskId: string): Promise<number> {
    const message: DownloaderHubMessage = { type: 'stream', taskId }
    return sendAll(this.ctx.getWebSockets(downloaderTag(downloaderId)), JSON.stringify(message))
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const downloaderId = this.downloaderOf(socket)
    // Viewers send only keepalive pings, which the auto-response answers.
    if (!downloaderId || typeof message !== 'string') return
    const reports = parseProgressReports(message)
    if (reports.length === 0) return
    const previous = this.queues.get(downloaderId) ?? Promise.resolve()
    const next = previous.then(() => this.recordProgress(downloaderId, reports))
    this.queues.set(downloaderId, next)
    try {
      await next
    } finally {
      if (this.queues.get(downloaderId) === next) this.queues.delete(downloaderId)
    }
  }

  async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code, 'closed')
    } catch {
      // Already closed.
    }
  }

  private downloaderOf(socket: WebSocket): string | null {
    const tag = this.ctx.getTags(socket).find((value) => value.startsWith(`${DOWNLOADER_TAG}:`))
    return tag ? tag.slice(DOWNLOADER_TAG.length + 1) : null
  }

  private async recordProgress(downloaderId: string, reports: DownloadProgressReport[]): Promise<void> {
    const { deps, platform } = this.app()
    let live: Awaited<ReturnType<typeof recordDownloadProgress>>
    try {
      live = await recordDownloadProgress(deps, platform, downloaderId, reports)
    } catch (error) {
      console.error(
        JSON.stringify({
          message: 'download_hub.progress.error',
          downloaderId,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
      return
    }
    const byOrg = new Map<string, DownloadTaskLive[]>()
    for (const { orgId, task } of live) {
      const tasks = byOrg.get(orgId)
      if (tasks) tasks.push(task)
      else byOrg.set(orgId, [task])
    }
    for (const [orgId, tasks] of byOrg) {
      const viewers = this.ctx.getWebSockets(orgTag(orgId))
      if (viewers.length === 0) continue
      const message: DownloadViewerMessage = { type: 'progress', tasks }
      sendAll(viewers, JSON.stringify(message))
    }
  }

  // The server's usecases, wired as in the Worker, with the hub reached
  // in-process: a suspension found while recording progress rings the
  // downloader from here.
  private app(): { platform: Platform; deps: Deps } {
    if (this.runtime) return this.runtime
    const platform = createCloudflarePlatform(this.env as never)
    const deps = createDeps(platform)
    deps.downloadHub = {
      connectDownloader: async () => null,
      connectViewer: async () => null,
      wake: async (ids) => {
        await this.wake(ids ? [...ids] : undefined)
      },
      stream: async (downloaderId, taskId) => {
        await this.stream(downloaderId, taskId)
      },
    }
    this.runtime = { platform, deps }
    return this.runtime
  }
}

function sendAll(sockets: WebSocket[], message: string): number {
  let sent = 0
  for (const socket of sockets) {
    try {
      socket.send(message)
      sent++
    } catch {
      // A socket closing under us: its peer reconnects.
    }
  }
  return sent
}

// The valid reports of a progress message; one malformed report does not cost
// the others.
export function parseProgressReports(message: string): DownloadProgressReport[] {
  if (message === PING_MESSAGE) return []
  let value: unknown
  try {
    value = JSON.parse(message)
  } catch {
    return []
  }
  if (typeof value !== 'object' || value === null) return []
  const { type, reports } = value as { type?: unknown; reports?: unknown }
  if (type !== 'progress' || !Array.isArray(reports)) return []
  return reports.slice(0, MAX_REPORTS_PER_MESSAGE).flatMap((report) => {
    const parsed = downloadProgressReportSchema.safeParse(report)
    return parsed.success ? [parsed.data] : []
  })
}
