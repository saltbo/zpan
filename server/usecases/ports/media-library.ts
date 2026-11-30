import type { TmdbRef } from '@shared/schemas'
import type { MediaLibrarySubtitleFile } from '../../domain/media-library'
import type { ActorIdentity } from './audit'
import type { Matter } from './matter'

export interface MediaLibraryRecord {
  id: string
  orgId: string
  folderId: string
  // mediaLibraryScanFingerprint of the last successful scan or deterministic failure.
  fingerprint: string | null
  lastScannedAt: Date | null
  // The feed the last scan wrote and the index version that write left; null
  // until a scan writes the index.
  writtenIndex: MediaLibraryWrittenIndex | null
  createdByUserId: string
  createdBy: ActorIdentity
  createdAt: Date
  updatedAt: Date
}

export interface MediaLibraryWrittenIndex {
  digest: string
  // indexVersion() of the index right after the write.
  version: string
}

export interface MediaLibraryFolder {
  path: string
  name: string
  trashed: boolean
}

export interface MediaLibraryState extends MediaLibraryRecord {
  // null once the folder row is purged.
  folder: MediaLibraryFolder | null
  // A scan job for this library is queued or running within the scan lease.
  scanning: boolean
}

export type MediaLibraryView = MediaLibraryState & { folder: MediaLibraryFolder }

// What the sweep needs to decide on a library, read for every library at once.
export interface MediaLibrarySweepState extends MediaLibraryState {
  // The live library.json index exists in the library root.
  indexed: boolean
  // fingerprint() of the folder subtree as it is now; meaningless once the folder is purged.
  subtreeFingerprint: string
}

export interface CreateMediaLibraryInput {
  orgId: string
  folderId: string
  createdByUserId: string
  createdBy: ActorIdentity
}

export type MediaLibraryFileCursor = Pick<Matter, 'parent' | 'name'>

// A video with the TMDB match from its file metadata (media.tmdb), for the index.
export type MediaLibraryVideo = Matter & { tmdb: TmdbRef | null }

export interface MediaLibraryRepo {
  // null when the folder already is a media library.
  create(input: CreateMediaLibraryInput): Promise<MediaLibraryRecord | null>
  get(orgId: string, id: string): Promise<MediaLibraryState | null>
  // Libraries whose folder still exists, newest first.
  list(
    orgId: string,
    opts: { pageSize: number; after?: { createdAt: Date; id: string } },
  ): Promise<{ items: MediaLibraryView[]; nextBoundary: { createdAt: Date; id: string } | null }>
  listByOrg(orgId: string): Promise<MediaLibraryState[]>
  // Every library on the instance, in one query whose bound parameters do not grow with the count.
  listForSweep(): Promise<MediaLibrarySweepState[]>
  delete(orgId: string, id: string): Promise<boolean>
  deleteMany(ids: readonly string[]): Promise<void>
  // Fails every queued or running scan, on the whole instance, whose lease
  // lapsed before `now`, so a new scan of its library can be queued.
  expireScanLeases(now: Date): Promise<void>
  recordScan(
    orgId: string,
    id: string,
    scan: { fingerprint: string; scannedAt?: Date; writtenIndex?: MediaLibraryWrittenIndex },
  ): Promise<void>
  // Cheap change detector over the live subtree, excluding the library.json
  // index. A metadata write bumps updated_at, so it is covered too.
  fingerprint(orgId: string, folderPath: string): Promise<string>
  // One page of the live files in the subtree with a video MIME type or
  // extension, ordered by (parent, name) under binary collation and starting
  // after the `after` file.
  listVideoFilesPage(
    orgId: string,
    folderPath: string,
    extensions: readonly string[],
    page: { after: MediaLibraryFileCursor | null; limit: number },
  ): Promise<MediaLibraryVideo[]>
  // The live files with one of the extensions whose name starts with
  // `<stem>.` in the video's folder, for every video given, ordered by
  // (parent, name). Its bound parameters do not grow with the video count.
  listSubtitleFiles(
    orgId: string,
    videos: ReadonlyArray<{ parent: string; stem: string }>,
    extensions: readonly string[],
  ): Promise<MediaLibrarySubtitleFile[]>
}
