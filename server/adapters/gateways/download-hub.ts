import type { Platform } from '../../platform/interface'
import type { DownloadHubGateway } from '../../usecases/ports'

// The Durable Object namespace of the download hub (workers/download-hub.ts).
// Runtimes without it have no live channel. The binding and class keep the
// name they had when the object only rang downloaders, since renaming a
// Durable Object class takes a migration.
export const DOWNLOAD_HUB_BINDING = 'DOWNLOADER_WAKE'
// One object serves the instance: downloaders are few, and one ring reaches all
// of them without looking up which are online.
export const DOWNLOAD_HUB_OBJECT_NAME = 'downloaders'
// Set on an upgrade after the app authenticated it; the object trusts them
// because only this Worker can reach the object.
export const DOWNLOADER_ID_HEADER = 'X-ZPan-Downloader-Id'
export const VIEWER_ORG_ID_HEADER = 'X-ZPan-Viewer-Org-Id'

export interface DownloadHubStub {
  fetch(request: Request): Promise<Response>
  wake(downloaderIds?: string[]): Promise<number>
  stream(downloaderId: string, taskId: string): Promise<number>
}

export interface DownloadHubNamespace {
  idFromName(name: string): unknown
  get(id: unknown): DownloadHubStub
}

export function downloadHubStub(namespace: DownloadHubNamespace): DownloadHubStub {
  return namespace.get(namespace.idFromName(DOWNLOAD_HUB_OBJECT_NAME))
}

function logFailure(operation: string, error: unknown): void {
  console.error(
    JSON.stringify({
      message: `download_hub.${operation}.error`,
      error: error instanceof Error ? error.message : String(error),
    }),
  )
}

export function createDownloadHubGateway(platform: Platform): DownloadHubGateway {
  const namespace = () => platform.getBinding<DownloadHubNamespace>(DOWNLOAD_HUB_BINDING)

  async function connect(upgrade: Request, header: string, value: string): Promise<Response | null> {
    const hub = namespace()
    if (!hub) return null
    const headers = new Headers(upgrade.headers)
    headers.delete('Authorization')
    headers.delete('Cookie')
    headers.delete(DOWNLOADER_ID_HEADER)
    headers.delete(VIEWER_ORG_ID_HEADER)
    headers.set(header, value)
    return downloadHubStub(hub).fetch(new Request(upgrade.url, { method: 'GET', headers }))
  }

  return {
    connectDownloader: (upgrade, downloaderId) => connect(upgrade, DOWNLOADER_ID_HEADER, downloaderId),
    connectViewer: (upgrade, orgId) => connect(upgrade, VIEWER_ORG_ID_HEADER, orgId),

    async wake(downloaderIds) {
      const hub = namespace()
      if (!hub) return
      if (downloaderIds && downloaderIds.length === 0) return
      try {
        await downloadHubStub(hub).wake(downloaderIds ? [...downloaderIds] : undefined)
      } catch (error) {
        logFailure('wake', error)
      }
    },

    async stream(downloaderId, taskId) {
      const hub = namespace()
      if (!hub) return
      try {
        await downloadHubStub(hub).stream(downloaderId, taskId)
      } catch (error) {
        logFailure('stream', error)
      }
    },
  }
}
