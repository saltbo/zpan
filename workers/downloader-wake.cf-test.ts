import { env } from 'cloudflare:workers'
import { beforeAll, describe, expect, it } from 'vitest'
import { createDownloaderWakeGateway } from '../server/adapters/gateways/downloader-wake'
import { createDeps } from '../server/composition'
import { createCloudflarePlatform } from '../server/platform/cloudflare'
import { createDownloader } from '../server/usecases/downloads/downloads'
import { generateId } from '../shared/ids'
import worker from './bootstrap'
import { PING_MESSAGE, PONG_MESSAGE, WAKE_MESSAGE } from './downloader-wake'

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

async function connect(token: string): Promise<WebSocket> {
  const res = await worker.fetch(request({ token, upgrade: true }), testEnv, ctx)
  expect(res.status).toBe(101)
  const socket = res.webSocket
  if (!socket) throw new Error('expected a WebSocket')
  socket.accept()
  return socket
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

describe('[CF] downloader wake sockets', () => {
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

    const gateway = createDownloaderWakeGateway(platform())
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
    await createDownloaderWakeGateway(platform()).wake([first.id])
    expect(await ring).toBe(WAKE_MESSAGE)
    fresh.close(1000)
  })
})
