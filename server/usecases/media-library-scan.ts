// Media library scans: enqueueing, the change-detection sweep, and the job
// processor that rewrites <library>/library.json when its feed changed. Scans
// never hook into write paths; the sweep compares a cheap subtree fingerprint
// instead, so uploads, WebDAV writes, and downloads into a library are all
// covered. A library whose index is gone is off: the sweep and the scan
// delete it and never recreate the index.

import type { MediaLibraryFeedItem, MediaLibraryScanJobRequest } from '@shared/schemas'
import type { BackgroundJob } from '@shared/types'
import { hasFeature } from '../domain/licensing'
import {
  decideMediaLibrarySweep,
  type MediaLibraryDeleteReason,
  type MediaLibraryFeedSource,
  type MediaLibraryRoot,
  mediaLibraryFeedItems,
  mediaLibraryScanFingerprint,
  mediaLibraryVideoStems,
  olderOverlappingLibrary,
  SUBTITLE_EXTENSIONS,
  serializeMediaLibraryFeed,
  VIDEO_EXTENSIONS,
} from '../domain/media-library'
import { chunk } from '../lib/chunk'
import { formatError } from '../lib/errors'
import type { Deps } from './deps'
import { MediaLibraryFeedDigest } from './media-library-feed-digest'
import { findMediaLibraryIndex, rewriteMediaLibraryIndex } from './media-library-index'
import {
  type ActorIdentity,
  BACKGROUND_JOB_DISPATCH_BATCH_LIMIT,
  type BackgroundJobMessage,
  type CreateBackgroundJobInput,
  type Matter,
  type MediaLibraryFileCursor,
  type MediaLibraryState,
  type MediaLibraryView,
  type MediaLibraryWrittenIndex,
  StorageQuotaExceededError,
} from './ports'
import { loadBindingState } from './site/licensing'

const SWEEP_ACTOR: ActorIdentity = { type: 'system', ref: null, issuer: null }

// Files listed per query while the index streams out. Each page binds the same
// parameters and is the most the scan holds in memory.
const SCAN_PAGE_SIZE = 1000
// The scan renews its lease after the first page and then every this many.
const LEASE_RENEWAL_PAGES = 10

// A failure that repeats until the library's files or the workspace change.
// Only these record the attempted fingerprint; any other failure leaves it, so
// the next sweep retries.
class MediaLibraryScanBlockedError extends Error {}

// null when another scan of the library is already queued or running: the
// active-scan unique index lets exactly one of two racing enqueues in.
export async function enqueueMediaLibraryScan(
  deps: Pick<Deps, 'mediaLibraries' | 'backgroundJobs' | 'jobQueue'>,
  input: { library: MediaLibraryView; userId: string; createdBy: ActorIdentity },
): Promise<BackgroundJob | null> {
  const { library, userId, createdBy } = input
  const [job] = await createScanJobs(
    deps,
    [{ library, userId }],
    ([message]) => deps.jobQueue.dispatch(message),
    createdBy,
  )
  return job ?? null
}

// Creates the scans the unique index admits and sends their messages. A
// refused scan may be blocked by a job whose lease lapsed, so those leases are
// expired and the refused scans tried once more; the usual enqueue, which
// nothing refuses, pays no extra write. Rows that were created but not sent
// are failed at once, so they stop holding the lease.
async function createScanJobs(
  deps: Pick<Deps, 'mediaLibraries' | 'backgroundJobs'>,
  scans: ReadonlyArray<{ library: MediaLibraryView; userId: string }>,
  send: (messages: BackgroundJobMessage<MediaLibraryScanJobRequest>[]) => Promise<void>,
  createdBy: ActorIdentity,
): Promise<BackgroundJob[]> {
  const create = (batch: typeof scans) =>
    deps.backgroundJobs.createMany(batch.map(({ library, userId }) => scanJobInput(library, userId)))
  const jobs = await create(scans)
  try {
    if (jobs.length < scans.length) {
      await deps.mediaLibraries.expireScanLeases(new Date())
      const created = new Set(jobs.map((job) => (job.metadata as MediaLibraryScanJobRequest).libraryId))
      jobs.push(...(await create(scans.filter(({ library }) => !created.has(library.id)))))
    }
    if (jobs.length > 0) await send(jobs.map((job) => scanMessage(job, createdBy)))
  } catch (error) {
    if (jobs.length > 0) await deps.backgroundJobs.failMany(jobs, 'The scan could not be queued')
    throw error
  }
  return jobs
}

function scanJobInput(library: MediaLibraryView, userId: string): CreateBackgroundJobInput {
  const request: MediaLibraryScanJobRequest = { type: 'media_library_scan', libraryId: library.id }
  return {
    orgId: library.orgId,
    userId,
    type: request.type,
    targetFolder: library.folder.path,
    metadata: request,
    cancelable: false,
  }
}

function scanMessage(job: BackgroundJob, createdBy: ActorIdentity): BackgroundJobMessage<MediaLibraryScanJobRequest> {
  const { libraryId } = job.metadata as MediaLibraryScanJobRequest
  return {
    jobId: job.id,
    orgId: job.orgId,
    userId: job.userId,
    createdBy,
    request: { type: 'media_library_scan', libraryId },
  }
}

// Runs on the 10-minute cron. Libraries stay in place when the license lapses;
// they just stop being scanned until the instance is entitled again. The cloud
// URL decides which certificate issuer is trusted, as in the licensing refresh.
//
// The sweep's database and queue calls do not grow with the library count, so a
// Workers invocation stays under its subrequest cap: one read for every library,
// one write for all dead ones, and per chunk of changed libraries one job write
// and one queue send; a chunk that meets a lapsed scan lease pays one write to
// expire it and one to retry. A failed chunk is logged and the others still go out.
export async function sweepMediaLibraries(
  deps: Pick<Deps, 'licenseBinding' | 'licenseCloudBaseUrl' | 'mediaLibraries' | 'backgroundJobs' | 'jobQueue'>,
  options: { cloudBaseUrl: string },
): Promise<void> {
  if (!hasFeature('media_library', await loadBindingState(deps, options))) return

  const dead: Array<{ library: MediaLibraryState; reason: MediaLibraryDeleteReason }> = []
  const changed: MediaLibraryView[] = []
  for (const library of await deps.mediaLibraries.listForSweep()) {
    const decision = decideMediaLibrarySweep(library)
    if (decision.action === 'delete') dead.push({ library, reason: decision.reason })
    if (decision.action === 'scan') changed.push({ ...library, folder: decision.folder })
  }

  if (dead.length > 0) await deleteDeadLibraries(deps, dead)
  for (const libraries of chunk(changed, BACKGROUND_JOB_DISPATCH_BATCH_LIMIT)) {
    await enqueueSweepScans(deps, libraries).catch((error: unknown) => {
      console.error(`media_library.sweep.enqueue_error libraries=${idList(libraries)} code=${formatError(error)}`)
    })
  }
}

async function deleteDeadLibraries(
  deps: Pick<Deps, 'mediaLibraries'>,
  dead: ReadonlyArray<{ library: MediaLibraryState; reason: MediaLibraryDeleteReason }>,
): Promise<void> {
  const libraries = dead.map(({ library }) => library)
  try {
    await deps.mediaLibraries.deleteMany(libraries.map((library) => library.id))
  } catch (error) {
    console.error(`media_library.sweep.delete_error libraries=${idList(libraries)} code=${formatError(error)}`)
    return
  }
  for (const { library, reason } of dead) {
    console.log(`media_library.sweep.deleted library=${library.id} org=${library.orgId} reason=${reason}`)
  }
}

// Libraries a manual rescan claimed since the sweep read them are skipped by
// the unique index.
async function enqueueSweepScans(
  deps: Pick<Deps, 'mediaLibraries' | 'backgroundJobs' | 'jobQueue'>,
  libraries: readonly MediaLibraryView[],
): Promise<void> {
  await createScanJobs(
    deps,
    libraries.map((library) => ({ library, userId: library.createdByUserId })),
    (messages) => deps.jobQueue.dispatchBatch(messages),
    SWEEP_ACTOR,
  )
}

function idList(libraries: ReadonlyArray<{ id: string }>): string {
  return libraries.map((library) => library.id).join(',')
}

export async function processMediaLibraryScan(
  deps: Deps,
  message: BackgroundJobMessage<MediaLibraryScanJobRequest>,
): Promise<BackgroundJob> {
  const { orgId, jobId } = message
  // Only a queued job runs. A failed one lost its lease or its send and may
  // already have a successor; a running one is a redelivered message.
  const job = await deps.backgroundJobs.get(orgId, jobId)
  if (job.status !== 'queued') return job
  await deps.backgroundJobs.update(orgId, jobId, { status: 'running', startedAt: new Date() })
  try {
    const { index, itemCount } = await scanLibrary(deps, message)
    return await deps.backgroundJobs.update(orgId, jobId, {
      status: 'completed',
      progress: { fileCount: itemCount, currentFilename: null },
      resultMetadata: { matterId: index.id, itemCount },
      cancelable: false,
    })
  } catch (error) {
    return deps.backgroundJobs.update(orgId, jobId, {
      status: 'failed',
      errorMessage: (error as Error).message,
      retryable: false,
      cancelable: false,
    })
  }
}

async function scanLibrary(
  deps: Deps,
  message: BackgroundJobMessage<MediaLibraryScanJobRequest>,
): Promise<{ index: Matter; itemCount: number }> {
  const { orgId } = message
  const library = await deps.mediaLibraries.get(orgId, message.request.libraryId)
  if (!library) throw new Error('Media library not found')
  if (!library.folder) {
    await deps.mediaLibraries.delete(orgId, library.id)
    throw new Error('Media library folder no longer exists')
  }
  if (library.folder.trashed) throw new Error('Media library folder is in trash')
  const { path, name } = library.folder
  const existing = await findMediaLibraryIndex(deps, orgId, path)
  if (!existing) {
    await deps.mediaLibraries.delete(orgId, library.id)
    throw new Error('Media library index was removed, so the library was turned off')
  }

  // Taken before listing: a change that races the listing then shows up as a
  // fingerprint mismatch and triggers one more scan instead of being lost.
  const fingerprint = mediaLibraryScanFingerprint(await deps.mediaLibraries.fingerprint(orgId, path))
  try {
    await assertNoOlderOverlap(deps, orgId, { id: library.id, createdAt: library.createdAt, path })
    const source = { libraryId: library.id, folderPath: path, folderName: name, generatedAt: new Date() }
    // A first pass only hashes the listing, so a change outside the videos,
    // such as a new .txt, keeps the index and its ETag. Players then do not
    // download the whole feed again.
    const listed = new MediaLibraryFeedDigest(source)
    let itemCount = 0
    for await (const items of feedItemPages(deps, message, source)) {
      listed.add(items)
      itemCount += items.length
    }
    if (isWrittenIndex(library.writtenIndex, existing, listed.digest())) {
      await deps.mediaLibraries.recordScan(orgId, library.id, { fingerprint, scannedAt: new Date() })
      return { index: existing, itemCount }
    }

    // Hashed again as it is written: the files may have changed since the first pass.
    const written = new MediaLibraryFeedDigest(source)
    itemCount = 0
    const pages = feedItemPages(deps, message, source, (items) => {
      written.add(items)
      itemCount += items.length
    })
    const index = await writeIndex(deps, message, existing, serializeMediaLibraryFeed(source, pages))
    // The next scan compares this version to tell its own write from a later
    // one, such as a hand edit over WebDAV.
    const current = await findMediaLibraryIndex(deps, orgId, path)
    await deps.mediaLibraries.recordScan(orgId, library.id, {
      fingerprint,
      scannedAt: new Date(),
      ...(current?.object === index.object
        ? { writtenIndex: { digest: written.digest(), version: indexVersion(current) } }
        : {}),
    })
    await deps.webdavPath.invalidateFolders(orgId, [path])
    return { index, itemCount }
  } catch (error) {
    if (error instanceof MediaLibraryScanBlockedError) {
      await deps.mediaLibraries.recordScan(orgId, library.id, { fingerprint })
    }
    throw error
  }
}

// The index is still the one the last scan wrote, and that feed hashed the same.
function isWrittenIndex(written: MediaLibraryWrittenIndex | null, index: Matter, digest: string): boolean {
  return !!written && written.digest === digest && written.version === indexVersion(index)
}

// What the index's WebDAV ETag is made of besides its id. updated_at has
// one-second precision, so the object and size count too.
function indexVersion(index: Matter): string {
  return `${index.object}:${index.size ?? 0}:${index.updatedAt.getTime()}`
}

// Pages the library's videos into feed items, each with the subtitles beside
// it, as the caller pulls them, and
// renews the scan lease on the way: listing or writing a large library can
// outlast it.
async function* feedItemPages(
  deps: Pick<Deps, 'mediaLibraries' | 'backgroundJobs'>,
  message: BackgroundJobMessage,
  source: MediaLibraryFeedSource,
  onPage?: (items: MediaLibraryFeedItem[]) => void,
): AsyncGenerator<MediaLibraryFeedItem[]> {
  const { orgId, jobId } = message
  let after: MediaLibraryFileCursor | null = null
  let fileCount = 0
  for (let page = 0; ; page++) {
    const files = await deps.mediaLibraries.listVideoFilesPage(orgId, source.folderPath, VIDEO_EXTENSIONS, {
      after,
      limit: SCAN_PAGE_SIZE,
    })
    const subtitles = await deps.mediaLibraries.listSubtitleFiles(
      orgId,
      mediaLibraryVideoStems(files),
      SUBTITLE_EXTENSIONS,
    )
    const items = mediaLibraryFeedItems(source, files, subtitles)
    fileCount += items.length
    if (page % LEASE_RENEWAL_PAGES === 0) {
      await deps.backgroundJobs.update(orgId, jobId, { progress: { fileCount, currentFilename: null } })
    }
    onPage?.(items)
    yield items
    if (files.length < SCAN_PAGE_SIZE) return
    after = files[files.length - 1]
  }
}

async function assertNoOlderOverlap(
  deps: Pick<Deps, 'mediaLibraries'>,
  orgId: string,
  library: MediaLibraryRoot,
): Promise<void> {
  const liveLibraries = (await deps.mediaLibraries.listByOrg(orgId)).flatMap((other) =>
    other.folder && !other.folder.trashed
      ? [{ id: other.id, createdAt: other.createdAt, path: other.folder.path }]
      : [],
  )
  const older = olderOverlappingLibrary(library, liveLibraries)
  if (older) {
    throw new MediaLibraryScanBlockedError(`Media library overlaps the older media library at "${older.path}"`)
  }
}

async function writeIndex(
  deps: Deps,
  message: BackgroundJobMessage,
  existing: Matter,
  feed: AsyncIterable<string>,
): Promise<Matter> {
  const storage = await deps.storages.get(existing.storageId)
  if (!storage) throw new MediaLibraryScanBlockedError('Storage for the media library index not found')
  return rewriteMediaLibraryIndex(deps, message, storage, existing, feed).catch((error: unknown) => {
    throw error instanceof StorageQuotaExceededError
      ? new MediaLibraryScanBlockedError('Quota exceeded for the media library index')
      : error
  })
}
