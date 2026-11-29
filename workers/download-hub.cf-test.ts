import { env } from 'cloudflare:workers'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  createDownloadHubGateway,
  type DownloadHubNamespace,
  downloadHubStub,
  VIEWER_ORG_ID_HEADER,
} from '../server/adapters/gateways/download-hub'
import { createDeps } from '../server/composition'
import { createCloudflarePlatform } from '../server/platform/cloudflare'
import { createDownloader } from '../server/usecases/downloads/downloads'
import { generateId } from '../shared/ids'
import worker from './bootstrap'
import { PING_MESSAGE, PONG_MESSAGE, parseProgressReports, WAKE_MESSAGE } from './download-hub'

const testEnv = {
  ...env,
  BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET || 'ci-test-secret-that-is-at-least-32-chars',
} as unknown as Parameters<typeof worker.fetch>[1]
const wakeUrl = 'https://zpan.test/api/downloads/downloaders/me/wake-socket'
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
const platform = () => createCloudflarePlatform(testEnv as never)

async function registerDownloader(name: string): Promise<{ id: string; token: string }> {
  const p = platform()
  const { downloader, token } = await createDownloader(
    createDeps(p),
    p,
    {
      name,
      heartbeat: {
        version: 'test',
        hostname: name,
        platform: 'linux',
        arch: 'amd64',
        engine: 'http',
        capabilities: ['http'],
        maxConcurrentTasks: 1,
        currentTasks: 0,
        downloadBps: 0,
        uploadBps: 0,
        freeDiskBytes: 0,
      },
    },
    generateId(),
  )
  return { id: downloader.id, token }
}

function request(init: { token?: string; upgrade?: boolean; method?: string } = {}): Request {
  const headers: Record<string, string> = {}
  if (init.token) headers.Authorization = `Bearer ${init.token}`
  if (init.upgrade) headers.Upgrade = 'websocket'
  return new Request(wakeUrl, { method: init.method ?? 'GET', headers })
}

async function accept(res: Response): Promise<WebSocket> {
  expect(res.status).toBe(101)
  const socket = res.webSocket
  if (!socket) throw new Error('expected a WebSocket')
  socket.accept()
  return socket
}

// Connects a downloader and takes the hub's hello.
async function connect(token: string): Promise<WebSocket> {
  const socket = await accept(await worker.fetch(request({ token, upgrade: true }), testEnv, ctx))
  expect(JSON.parse(await nextMessage(socket))).toEqual({ type: 'hello', features: ['progress', 'stream'] })
  return socket
}

async function connectViewer(orgId: string): Promise<WebSocket> {
  const hub = downloadHubStub(testEnv.DOWNLOADER_WAKE as unknown as DownloadHubNamespace)
  const upgrade = new Request('https://zpan.test/api/downloads/progress-socket', {
    headers: { Upgrade: 'websocket', [VIEWER_ORG_ID_HEADER]: orgId },
  })
  return accept(await hub.fetch(upgrade))
}

function nextMessage(socket: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no message')), 2000)
    socket.addEventListener(
      'message',
      (event) => {
        clearTimeout(timer)
        resolve(String(event.data))
      },
      { once: true },
    )
  })
}

function silentFor(socket: WebSocket, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const onMessage = () => resolve(false)
    socket.addEventListener('message', onMessage, { once: true })
    setTimeout(() => {
      socket.removeEventListener('message', onMessage)
      resolve(true)
    }, ms)
  })
}

describe('[CF] download hub sockets', () => {
  let first: { id: string; token: string }
  let second: { id: string; token: string }

  beforeAll(async () => {
    first = await registerDownloader('wake-cf-1')
    second = await registerDownloader('wake-cf-2')
  })

  it('rejects requests that are not an authenticated WebSocket upgrade', async () => {
    const noUpgrade = await worker.fetch(request({ token: first.token }), testEnv, ctx)
    expect(noUpgrade.status).toBe(426)
    expect(((await noUpgrade.json()) as { error: { status: string } }).error.status).toBe('FAILED_PRECONDITION')

    const badToken = await worker.fetch(request({ token: 'nope', upgrade: true }), testEnv, ctx)
    expect(badToken.status).toBe(401)

    const noToken = await worker.fetch(request({ upgrade: true }), testEnv, ctx)
    expect(noToken.status).toBe(401)
  })

  it('answers keepalive pings and rings the targeted downloaders', async () => {
    const a = await connect(first.token)
    const b = await connect(second.token)

    a.send(PING_MESSAGE)
    expect(await nextMessage(a)).toBe(PONG_MESSAGE)

    const gateway = createDownloadHubGateway(platform())
    const aRing = nextMessage(a)
    const bQuiet = silentFor(b, 300)
    await gateway.wake([first.id])
    expect(await aRing).toBe(WAKE_MESSAGE)
    expect(await bQuiet).toBe(true)

    const both = Promise.all([nextMessage(a), nextMessage(b)])
    await gateway.wake()
    expect(await both).toEqual([WAKE_MESSAGE, WAKE_MESSAGE])

    a.close(1000)
    b.close(1000)
  })

  it('replaces a downloader’s earlier socket when it reconnects', async () => {
    const old = await connect(first.token)
    const closed = new Promise<number>((resolve) => old.addEventListener('close', (event) => resolve(event.code)))
    const fresh = await connect(first.token)
    expect(await closed).toBe(1000)

    const ring = nextMessage(fresh)
    await createDownloadHubGateway(platform()).wake([first.id])
    expect(await ring).toBe(WAKE_MESSAGE)
    fresh.close(1000)
  })

  it('tells a downloader when a player waits for a piece [spec: download-tasks/stream-ring]', async () => {
    const socket = await connect(first.token)
    const ring = nextMessage(socket)
    await createDownloadHubGateway(platform()).stream(first.id, 'task-stream')
    expect(JSON.parse(await ring)).toEqual({ type: 'stream', taskId: 'task-stream' })
    socket.close(1000)
  })

  it('relays reported progress to the viewers of the task’s workspace only [spec: download-tasks/live-progress] [spec: download-tasks/live-progress-scope]', async () => {
    const orgId = generateId()
    const taskId = generateId()
    const now = new Date()
    await createDeps(platform()).downloadTasks.insert({
      id: taskId,
      orgId,
      createdByUserId: generateId(),
      sourceType: 'http',
      sourceUri: 'https://example.com/live.bin',
      displayName: 'live.bin',
      targetFolder: '',
      category: null,
      tags: [],
      assignedDownloaderId: first.id,
      status: 'downloading',
      assignedAt: now,
      now,
    })
    const downloader = await connect(first.token)
    const viewer = await connectViewer(orgId)
    const stranger = await connectViewer(generateId())

    // Rings reach downloaders, not viewers.
    const viewerQuiet = silentFor(viewer, 200)
    const ring = nextMessage(downloader)
    await createDownloadHubGateway(platform()).wake()
    expect(await ring).toBe(WAKE_MESSAGE)
    expect(await viewerQuiet).toBe(true)

    const pong = nextMessage(viewer)
    viewer.send(PING_MESSAGE)
    expect(await pong).toBe(PONG_MESSAGE)

    const relayed = nextMessage(viewer)
    const strangerQuiet = silentFor(stranger, 500)
    downloader.send(
      JSON.stringify({
        type: 'progress',
        reports: [
          { taskId: 'not-valid!', kind: 'download', progress: {} },
          {
            taskId,
            kind: 'download',
            progress: { download: { bytes: 2048, totalBytes: 4096, bytesPerSecond: 512 } },
            runtime: { engine: 'http', phase: 'downloading' },
          },
        ],
      }),
    )
    const message = JSON.parse(await relayed) as {
      type: string
      tasks: Array<{ id: string; state: string; progress: { download: { bytes: number } } }>
    }
    expect(message.type).toBe('progress')
    expect(message.tasks).toHaveLength(1)
    expect(message.tasks[0]).toMatchObject({
      id: taskId,
      state: 'downloading',
      progress: { download: { bytes: 2048 } },
    })
    expect(await strangerQuiet).toBe(true)

    downloader.close(1000)
    viewer.close(1000)
    stranger.close(1000)
  })

  it('refuses an upgrade that names neither a downloader nor a viewer', async () => {
    const hub = downloadHubStub(testEnv.DOWNLOADER_WAKE as unknown as DownloadHubNamespace)
    const res = await hub.fetch(new Request('https://zpan.test/', { headers: { Upgrade: 'websocket' } }))
    expect(res.status).toBe(400)
  })
})

describe('parseProgressReports', () => {
  it('keeps the valid reports of a progress message', () => {
    expect(parseProgressReports(PING_MESSAGE)).toEqual([])
    expect(parseProgressReports('nope')).toEqual([])
    expect(parseProgressReports('null')).toEqual([])
    expect(parseProgressReports(JSON.stringify({ type: 'other', reports: [] }))).toEqual([])
    expect(parseProgressReports(JSON.stringify({ type: 'progress', reports: 'x' }))).toEqual([])
    const valid = { taskId: 'abc123', kind: 'upload', progress: {} }
    expect(parseProgressReports(JSON.stringify({ type: 'progress', reports: [valid, { taskId: 1 }] }))).toEqual([valid])
  })
})
