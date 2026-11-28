import type { Platform } from '../../platform/interface'
import type { DownloaderWakeGateway } from '../../usecases/ports'

// The Durable Object namespace that holds every downloader's wake socket
// (workers/downloader-wake.ts). Runtimes without it ring no one.
export const DOWNLOADER_WAKE_BINDING = 'DOWNLOADER_WAKE'
// One object serves the instance: downloaders are few, and one ring reaches all
// of them without looking up which are online.
export const DOWNLOADER_WAKE_OBJECT_NAME = 'downloaders'
// Set on the upgrade after the app authenticated the downloader; the object
// trusts it because only this Worker can reach the object.
export const DOWNLOADER_ID_HEADER = 'X-ZPan-Downloader-Id'

export interface DownloaderWakeStub {
  fetch(request: Request): Promise<Response>
  wake(downloaderIds?: string[]): Promise<number>
}

export interface DownloaderWakeNamespace {
  idFromName(name: string): unknown
  get(id: unknown): DownloaderWakeStub
}

export function downloaderWakeStub(namespace: DownloaderWakeNamespace): DownloaderWakeStub {
  return namespace.get(namespace.idFromName(DOWNLOADER_WAKE_OBJECT_NAME))
}

export function createDownloaderWakeGateway(platform: Platform): DownloaderWakeGateway {
  return {
    async connect(upgrade, downloaderId) {
      const namespace = platform.getBinding<DownloaderWakeNamespace>(DOWNLOADER_WAKE_BINDING)
      if (!namespace) return null
      const headers = new Headers(upgrade.headers)
      headers.delete('Authorization')
      headers.set(DOWNLOADER_ID_HEADER, downloaderId)
      return downloaderWakeStub(namespace).fetch(new Request(upgrade.url, { method: 'GET', headers }))
    },

    async wake(downloaderIds) {
      const namespace = platform.getBinding<DownloaderWakeNamespace>(DOWNLOADER_WAKE_BINDING)
      if (!namespace) return
      if (downloaderIds && downloaderIds.length === 0) return
      try {
        await downloaderWakeStub(namespace).wake(downloaderIds ? [...downloaderIds] : undefined)
      } catch (error) {
        console.error(
          JSON.stringify({
            message: 'downloader.wake.error',
            error: error instanceof Error ? error.message : String(error),
          }),
        )
      }
    },
  }
}
