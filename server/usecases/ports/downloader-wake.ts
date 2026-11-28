// The wake channel between the server and its downloaders. A downloader keeps a
// wake socket open, and the server rings it when work for it arrives so it sends
// a heartbeat now instead of at its next poll (docs/design/downloader-wake.md).
export interface DownloaderWakeGateway {
  // Hands a WebSocket upgrade to the wake channel for the authenticated
  // downloader, or returns null where the runtime has no wake channel.
  connect(upgrade: Request, downloaderId: string): Promise<Response | null>
  // Rings the given downloaders, or every connected downloader when none are
  // given. Best effort: it never throws, and a downloader without a socket
  // still picks the work up at its next heartbeat.
  wake(downloaderIds?: readonly string[]): Promise<void>
}
