// Rings the downloaders that keep a wake socket open so they send a heartbeat
// now instead of at their next poll. Best effort: a downloader without a socket
// still picks the work up at its next heartbeat.
export interface DownloaderWakeGateway {
  // Wakes the given downloaders, or every connected downloader when none are
  // given. Never throws.
  wake(downloaderIds?: readonly string[]): Promise<void>
}
