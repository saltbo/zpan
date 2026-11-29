// The live channel between the server, its downloaders and the browsers that
// view downloads (ADR 0025). A downloader keeps a socket open to be rung when
// work for it arrives and to report progress; a viewer keeps one to receive
// that progress for its workspace.
export interface DownloadHubGateway {
  // Hands a WebSocket upgrade to the hub for the authenticated downloader, or
  // returns null where the runtime has no hub.
  connectDownloader(upgrade: Request, downloaderId: string): Promise<Response | null>
  // Hands a WebSocket upgrade to the hub for a viewer of the organization's
  // downloads, or returns null where the runtime has no hub.
  connectViewer(upgrade: Request, orgId: string): Promise<Response | null>
  // Rings the given downloaders, or every connected downloader when none are
  // given. Best effort: it never throws, and a downloader without a socket
  // still picks the work up at its next heartbeat.
  wake(downloaderIds?: readonly string[]): Promise<void>
  // Tells the downloader filling a torrent that a player waits for one of its
  // pieces. Best effort, like wake.
  stream(downloaderId: string, taskId: string): Promise<void>
}
