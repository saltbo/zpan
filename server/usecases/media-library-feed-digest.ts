import { createHash } from 'node:crypto'
import { MEDIA_LIBRARY_FEED_VERSION, type MediaLibraryFeedItem } from '@shared/schemas'
import type { MediaLibraryFeedSource } from '../domain/media-library'

// Hashes everything the feed says except generatedAt, page by page as the
// items are listed, so two scans of the same videos agree and the scan can
// tell whether the index needs a write without holding the whole feed.
export class MediaLibraryFeedDigest {
  private readonly hash = createHash('sha256')

  constructor(library: Pick<MediaLibraryFeedSource, 'libraryId' | 'folderName'>) {
    this.hash.update(JSON.stringify([MEDIA_LIBRARY_FEED_VERSION, library.folderName, library.libraryId]))
  }

  add(items: readonly MediaLibraryFeedItem[]): void {
    for (const item of items) this.hash.update(`,${JSON.stringify(item)}`)
  }

  digest(): string {
    return this.hash.digest('hex')
  }
}
