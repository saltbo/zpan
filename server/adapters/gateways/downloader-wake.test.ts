import { describe, expect, it, vi } from 'vitest'
import type { Platform } from '../../platform/interface'
import { createDownloaderWakeGateway, DOWNLOADER_WAKE_BINDING, DOWNLOADER_WAKE_OBJECT_NAME } from './downloader-wake'

function platformWith(bindings: Record<string, unknown>): Platform {
  return { db: {} as never, getEnv: () => undefined, getBinding: <T>(key: string) => bindings[key] as T | undefined }
}

describe('createDownloaderWakeGateway', () => {
  it('rings no one where the runtime has no wake namespace', async () => {
    await expect(createDownloaderWakeGateway(platformWith({})).wake(['d1'])).resolves.toBeUndefined()
  })

  it('rings the instance object with the given downloaders, or everyone', async () => {
    const wake = vi.fn(async () => 1)
    const namespace = { idFromName: vi.fn(() => 'object-id'), get: vi.fn(() => ({ wake })) }
    const gateway = createDownloaderWakeGateway(platformWith({ [DOWNLOADER_WAKE_BINDING]: namespace }))

    await gateway.wake(['d1', 'd2'])
    expect(namespace.idFromName).toHaveBeenCalledWith(DOWNLOADER_WAKE_OBJECT_NAME)
    expect(namespace.get).toHaveBeenCalledWith('object-id')
    expect(wake).toHaveBeenLastCalledWith(['d1', 'd2'])

    await gateway.wake()
    expect(wake).toHaveBeenLastCalledWith(undefined)

    wake.mockClear()
    await gateway.wake([])
    expect(wake).not.toHaveBeenCalled()
  })

  it('logs and swallows a failed ring', async () => {
    const namespace = {
      idFromName: () => 'object-id',
      get: () => ({ wake: vi.fn().mockRejectedValue('down') }),
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(
      createDownloaderWakeGateway(platformWith({ [DOWNLOADER_WAKE_BINDING]: namespace })).wake(),
    ).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('"error":"down"'))
    errorSpy.mockRestore()
  })
})
