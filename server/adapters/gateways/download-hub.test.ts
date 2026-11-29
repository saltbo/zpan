import { describe, expect, it, vi } from 'vitest'
import type { Platform } from '../../platform/interface'
import {
  createDownloadHubGateway,
  DOWNLOAD_HUB_BINDING,
  DOWNLOAD_HUB_OBJECT_NAME,
  DOWNLOADER_ID_HEADER,
  VIEWER_ORG_ID_HEADER,
} from './download-hub'

function platformWith(bindings: Record<string, unknown>): Platform {
  return { db: {} as never, getEnv: () => undefined, getBinding: <T>(key: string) => bindings[key] as T | undefined }
}

function hubWith(stub: Record<string, unknown>) {
  const namespace = { idFromName: vi.fn(() => 'object-id'), get: vi.fn(() => stub) }
  return { namespace, gateway: createDownloadHubGateway(platformWith({ [DOWNLOAD_HUB_BINDING]: namespace })) }
}

describe('createDownloadHubGateway', () => {
  it('reaches no one where the runtime has no hub', async () => {
    const gateway = createDownloadHubGateway(platformWith({}))
    await expect(gateway.wake(['d1'])).resolves.toBeUndefined()
    await expect(gateway.stream('d1', 't1')).resolves.toBeUndefined()
  })

  it('rings the instance object with the given downloaders, or everyone', async () => {
    const wake = vi.fn(async () => 1)
    const { namespace, gateway } = hubWith({ wake })

    await gateway.wake(['d1', 'd2'])
    expect(namespace.idFromName).toHaveBeenCalledWith(DOWNLOAD_HUB_OBJECT_NAME)
    expect(namespace.get).toHaveBeenCalledWith('object-id')
    expect(wake).toHaveBeenLastCalledWith(['d1', 'd2'])

    await gateway.wake()
    expect(wake).toHaveBeenLastCalledWith(undefined)

    wake.mockClear()
    await gateway.wake([])
    expect(wake).not.toHaveBeenCalled()
  })

  it('tells the filling downloader that a player waits', async () => {
    const stream = vi.fn(async () => 1)
    const { gateway } = hubWith({ stream })
    await gateway.stream('d1', 't1')
    expect(stream).toHaveBeenCalledWith('d1', 't1')
  })

  it('hands an upgrade to the object as the authenticated downloader or viewer, or returns null without a hub', async () => {
    const upgrade = new Request('https://zpan.test/api/downloads/downloaders/me/wake-socket', {
      headers: {
        Authorization: 'Bearer secret',
        Cookie: 'session=secret',
        Upgrade: 'websocket',
        [DOWNLOADER_ID_HEADER]: 'forged',
        [VIEWER_ORG_ID_HEADER]: 'forged',
      },
    })
    const none = createDownloadHubGateway(platformWith({}))
    await expect(none.connectDownloader(upgrade, 'd1')).resolves.toBeNull()
    await expect(none.connectViewer(upgrade, 'o1')).resolves.toBeNull()

    const switched = new Response(null, { status: 200 })
    const fetch = vi.fn(async (_request: Request) => switched)
    const { gateway } = hubWith({ fetch })
    await expect(gateway.connectDownloader(upgrade, 'd1')).resolves.toBe(switched)
    const downloader = fetch.mock.calls[0][0]
    expect(downloader.url).toBe(upgrade.url)
    expect(downloader.headers.get('Authorization')).toBeNull()
    expect(downloader.headers.get('Cookie')).toBeNull()
    expect(downloader.headers.get('Upgrade')).toBe('websocket')
    expect(downloader.headers.get(DOWNLOADER_ID_HEADER)).toBe('d1')
    expect(downloader.headers.get(VIEWER_ORG_ID_HEADER)).toBeNull()

    await expect(gateway.connectViewer(upgrade, 'o1')).resolves.toBe(switched)
    const viewer = fetch.mock.calls[1][0]
    expect(viewer.headers.get(VIEWER_ORG_ID_HEADER)).toBe('o1')
    expect(viewer.headers.get(DOWNLOADER_ID_HEADER)).toBeNull()
    expect(viewer.headers.get('Cookie')).toBeNull()
  })

  it('logs and swallows a failed ring', async () => {
    const { gateway } = hubWith({
      wake: vi.fn().mockRejectedValue('down'),
      stream: vi.fn().mockRejectedValue(new Error('gone')),
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(gateway.wake()).resolves.toBeUndefined()
    await expect(gateway.stream('d1', 't1')).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('"error":"down"'))
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('"error":"gone"'))
    errorSpy.mockRestore()
  })
})
