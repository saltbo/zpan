import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { createDownloaderWakeGateway, DOWNLOADER_WAKE_BINDING } from '../server/adapters/gateways/downloader-wake'
import { createCloudflarePlatform } from '../server/platform/cloudflare'
import {
  DOWNLOADER_WAKE_PATH,
  handleDownloaderWakeRequest,
  PING_MESSAGE,
  PONG_MESSAGE,
  WAKE_MESSAGE,
} from './downloader-wake'

const wakeUrl = `https://zpan.test${DOWNLOADER_WAKE_PATH}`

function resolver(tokens: Record<string, string>) {
  return async (token: string) => (tokens[token] ? { downloaderId: tokens[token] } : null)
}

async function connect(downloaderId: string, token = `token-${downloaderId}`): Promise<WebSocket> {
  const res = await handleDownloaderWakeRequest(
    new Request(wakeUrl, { headers: { Upgrade: 'websocket', Authorization: `Bearer ${token}` } }),
    env as unknown as Record<string, unknown>,
    resolver({ [token]: downloaderId }),
  )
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
  it('rejects requests that are not an authenticated WebSocket upgrade', async () => {
    const bindings = env as unknown as Record<string, unknown>
    const noUpgrade = await handleDownloaderWakeRequest(new Request(wakeUrl), bindings, resolver({}))
    expect(noUpgrade.status).toBe(426)

    const post = await handleDownloaderWakeRequest(new Request(wakeUrl, { method: 'POST' }), bindings, resolver({}))
    expect(post.status).toBe(405)

    const badToken = await handleDownloaderWakeRequest(
      new Request(wakeUrl, { headers: { Upgrade: 'websocket', Authorization: 'Bearer nope' } }),
      bindings,
      resolver({}),
    )
    expect(badToken.status).toBe(401)
    expect(((await badToken.json()) as { error: { code: number } }).error.code).toBe(401)

    const noToken = await handleDownloaderWakeRequest(
      new Request(wakeUrl, { headers: { Upgrade: 'websocket' } }),
      bindings,
      resolver({}),
    )
    expect(noToken.status).toBe(401)
  })

  it('answers 501 where the deployment has no wake namespace', async () => {
    const res = await handleDownloaderWakeRequest(
      new Request(wakeUrl, { headers: { Upgrade: 'websocket', Authorization: 'Bearer t' } }),
      {},
      resolver({ t: 'd' }),
    )
    expect(res.status).toBe(501)
  })

  it('answers keepalive pings and rings the targeted downloaders', async () => {
    const first = await connect('wake-dl-1')
    const second = await connect('wake-dl-2')

    first.send(PING_MESSAGE)
    expect(await nextMessage(first)).toBe(PONG_MESSAGE)

    const gateway = createDownloaderWakeGateway(createCloudflarePlatform(env as never))
    const firstRing = nextMessage(first)
    const secondQuiet = silentFor(second, 300)
    await gateway.wake(['wake-dl-1'])
    expect(await firstRing).toBe(WAKE_MESSAGE)
    expect(await secondQuiet).toBe(true)

    const both = Promise.all([nextMessage(first), nextMessage(second)])
    await gateway.wake()
    expect(await both).toEqual([WAKE_MESSAGE, WAKE_MESSAGE])

    first.close(1000)
    second.close(1000)
  })

  it('replaces a downloader’s earlier socket when it reconnects', async () => {
    const old = await connect('wake-dl-3')
    const closed = new Promise<number>((resolve) => old.addEventListener('close', (event) => resolve(event.code)))
    const fresh = await connect('wake-dl-3')
    expect(await closed).toBe(1000)

    const ring = nextMessage(fresh)
    const namespace = (env as unknown as Record<string, unknown>)[DOWNLOADER_WAKE_BINDING]
    expect(namespace).toBeDefined()
    await createDownloaderWakeGateway(createCloudflarePlatform(env as never)).wake(['wake-dl-3'])
    expect(await ring).toBe(WAKE_MESSAGE)
    fresh.close(1000)
  })
})
