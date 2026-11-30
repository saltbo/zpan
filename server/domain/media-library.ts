import { DirType } from '@shared/constants'
import {
  MEDIA_LIBRARY_FEED_VERSION,
  type MediaInfo,
  type MediaLibraryFeed,
  type MediaLibraryFeedItem,
  type TmdbRef,
} from '@shared/schemas'
import { parseMediaPath } from './media-filename'

export const MEDIA_LIBRARY_INDEX_FILE = 'library.json'
export const MEDIA_LIBRARY_INDEX_MIME = 'application/feed+json'

// The index in the library root is also the library's on switch. Only a file
// named exactly library.json with the feed type counts: a case variant, a
// folder, or a file of another type means the index is gone and the library is
// off.
export function isMediaLibraryIndex(entry: { name: string; dirtype: number | null; type: string }): boolean {
  return (
    entry.name === MEDIA_LIBRARY_INDEX_FILE && entry.dirtype === DirType.FILE && entry.type === MEDIA_LIBRARY_INDEX_MIME
  )
}

// A queued or running scan older than this no longer blocks a new one, so a
// consumer that died mid-scan (or a Node restart that lost the in-process
// queue) cannot freeze a library forever.
export const MEDIA_LIBRARY_SCAN_LEASE_MS = 60 * 60 * 1000

const VIDEO_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  mkv: 'video/x-matroska',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv',
  webm: 'video/webm',
  ts: 'video/mp2t',
  m2ts: 'video/mp2t',
  mts: 'video/mp2t',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
  ogv: 'video/ogg',
  rmvb: 'application/vnd.rn-realmedia-vbr',
}

export const VIDEO_EXTENSIONS: readonly string[] = Object.keys(VIDEO_MIME_BY_EXTENSION)

// Uploads often store a generic MIME (WebDAV clients send octet-stream for .mkv),
// so the extension decides when the stored type is not a video type.
export function videoMimeType(name: string, storedType: string): string | null {
  if (storedType.startsWith('video/')) return storedType
  const dot = name.lastIndexOf('.')
  return dot > 0 ? (VIDEO_MIME_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? null) : null
}

// Subtitles beside a video: `<video stem>.<ext>` or `<video stem>.<language>.<ext>`.
const SUBTITLE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  srt: 'application/x-subrip',
  ass: 'text/x-ass',
  ssa: 'text/x-ssa',
  vtt: 'text/vtt',
  sub: 'text/x-microdvd',
}

export const SUBTITLE_EXTENSIONS: readonly string[] = Object.keys(SUBTITLE_MIME_BY_EXTENSION)

// A BCP 47-shaped tag such as en, chs, pt-BR or zh-Hans-CN.
const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i

// The name without its extension, which subtitles beside the video repeat.
export function videoStem(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

export interface SubtitleName {
  // The stems of the videos the subtitle may belong to, the more specific first.
  candidates: ReadonlyArray<{ stem: string; language?: string }>
  mimeType: string
}

// null when the name is not a subtitle. `Movie.en.srt` names the video stem
// `Movie.en` without a language, or else `Movie` in `en`.
export function parseSubtitleName(name: string): SubtitleName | null {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return null
  const mimeType = SUBTITLE_MIME_BY_EXTENSION[name.slice(dot + 1).toLowerCase()]
  if (!mimeType) return null
  const stem = name.slice(0, dot)
  const candidates: Array<{ stem: string; language?: string }> = [{ stem }]
  const tagDot = stem.lastIndexOf('.')
  const language = stem.slice(tagDot + 1)
  if (tagDot > 0 && LANGUAGE_TAG.test(language)) candidates.push({ stem: stem.slice(0, tagDot), language })
  return { candidates, mimeType }
}

export function joinMatterPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name
}

// Two library roots overlap when one contains the other; libraries never nest.
export function folderPathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

export interface MediaLibraryRoot {
  id: string
  createdAt: Date
  path: string
}

// Moves and restores can still make two libraries overlap after creation. The
// older one (createdAt, then id) keeps its index; the newer one is not scanned.
export function olderOverlappingLibrary<T extends MediaLibraryRoot>(
  library: MediaLibraryRoot,
  others: readonly T[],
): T | undefined {
  return others.find(
    (other) => other.id !== library.id && folderPathsOverlap(other.path, library.path) && precedes(other, library),
  )
}

function precedes(a: MediaLibraryRoot, b: MediaLibraryRoot): boolean {
  const delta = a.createdAt.getTime() - b.createdAt.getTime()
  return delta === 0 ? a.id < b.id : delta < 0
}

export interface MediaLibraryFile {
  id: string
  parent: string
  name: string
  type: string
  size: number | null
  updatedAt: Date
  // The match of the video's last scrape, when it found one.
  tmdb: TmdbRef | null
}

export interface MediaLibraryFeedSource {
  libraryId: string
  folderPath: string
  folderName: string
  generatedAt: Date
}

type LibraryRoot = Pick<MediaLibraryFeedSource, 'folderPath' | 'folderName'>

// What the filename and its folders inside the library say about a video. The
// library folder's own name counts as the outermost folder.
export function libraryMediaInfo(library: LibraryRoot, file: { parent: string; name: string }): MediaInfo {
  const path = libraryRelativePath(library, file)
  return parseMediaPath([library.folderName, ...path.split('/').slice(0, -1)], file.name)
}

function libraryRelativePath(library: LibraryRoot, file: { parent: string; name: string }): string {
  return joinMatterPath(file.parent, file.name).slice(library.folderPath.length + 1)
}

export interface MediaLibrarySubtitleFile {
  parent: string
  name: string
  size: number | null
}

type FeedAttachment = MediaLibraryFeedItem['attachments'][number]

// Where to look for the subtitles of a page of files: each video's folder and stem.
export function mediaLibraryVideoStems(files: readonly MediaLibraryFile[]): Array<{ parent: string; stem: string }> {
  return files.flatMap((file) =>
    videoMimeType(file.name, file.type) ? [{ parent: file.parent, stem: videoStem(file.name) }] : [],
  )
}

// The feed items for a page of files, in the same order; non-videos are
// dropped. Each subtitle in `subtitles` follows its video's own attachment, in
// the order given, and belongs to the video whose stem it names most exactly.
export function mediaLibraryFeedItems(
  library: LibraryRoot,
  files: readonly MediaLibraryFile[],
  subtitles: readonly MediaLibrarySubtitleFile[] = [],
): MediaLibraryFeedItem[] {
  const items: MediaLibraryFeedItem[] = []
  const byStem = new Map<string, MediaLibraryFeedItem[]>()
  for (const file of files) {
    const mimeType = videoMimeType(file.name, file.type)
    if (!mimeType) continue
    const media = libraryMediaInfo(library, file)
    const item: MediaLibraryFeedItem = {
      id: file.id,
      title: media.title || file.name,
      content_text: libraryRelativePath(library, file),
      date_modified: file.updatedAt.toISOString(),
      attachments: [attachment(library, file, mimeType)],
      _media: file.tmdb ? { ...media, tmdb: file.tmdb } : media,
    }
    items.push(item)
    const key = stemKey(file.parent, videoStem(file.name))
    byStem.set(key, [...(byStem.get(key) ?? []), item])
  }
  for (const subtitle of subtitles) {
    const parsed = parseSubtitleName(subtitle.name)
    if (!parsed) continue
    for (const { stem, language } of parsed.candidates) {
      const videos = byStem.get(stemKey(subtitle.parent, stem))
      if (!videos) continue
      const extra = attachment(library, subtitle, parsed.mimeType)
      for (const video of videos) video.attachments.push(language ? { ...extra, _language: language } : extra)
      break
    }
  }
  return items
}

function stemKey(parent: string, stem: string): string {
  return `${parent}\0${stem}`
}

function attachment(
  library: LibraryRoot,
  file: { parent: string; name: string; size: number | null },
  mimeType: string,
): FeedAttachment {
  return {
    url: libraryRelativePath(library, file).split('/').map(encodeURIComponent).join('/'),
    mime_type: mimeType,
    size_in_bytes: file.size ?? 0,
  }
}

// The feed as text chunks: the header, one chunk per non-empty page of items,
// then the footer. Their concatenation is exactly JSON.stringify of the whole
// feed, so a library of any size is written holding one page at a time.
export async function* serializeMediaLibraryFeed(
  library: MediaLibraryFeedSource,
  pages: AsyncIterable<readonly MediaLibraryFeedItem[]> | Iterable<readonly MediaLibraryFeedItem[]>,
): AsyncGenerator<string> {
  const empty: MediaLibraryFeed = {
    version: MEDIA_LIBRARY_FEED_VERSION,
    title: library.folderName,
    _zpan: { generatedAt: library.generatedAt.toISOString(), libraryId: library.libraryId },
    items: [],
  }
  const shell = JSON.stringify(empty)
  // items is the last key, so the shell ends with the empty array's `[]}`.
  yield shell.slice(0, -2)
  let separator = ''
  for await (const items of pages) {
    if (items.length === 0) continue
    yield separator + items.map((item) => JSON.stringify(item)).join(',')
    separator = ','
  }
  yield shell.slice(-2)
}

// The shape of library.json as this code writes it. Bump it whenever a change
// makes the same files produce a different feed, such as a new field or a new
// kind of attachment: the next sweep then rescans every library once, and a
// library whose feed comes out the same keeps its index untouched.
// 2: sidecar subtitles as attachments (#858).
export const MEDIA_LIBRARY_FEED_FORMAT = 2

// What a scan records and the sweep compares: the feed format it wrote with
// the subtree fingerprint it saw, so either one changing queues a scan.
export function mediaLibraryScanFingerprint(subtreeFingerprint: string): string {
  return `feed-${MEDIA_LIBRARY_FEED_FORMAT}:${subtreeFingerprint}`
}

export interface MediaLibrarySweepFacts<F extends { trashed: boolean }> {
  // null once the folder is purged.
  folder: F | null
  // The live library.json index exists in the library root.
  indexed: boolean
  // A scan holds the lease.
  scanning: boolean
  // mediaLibraryScanFingerprint of the last scan attempt.
  fingerprint: string | null
  // Fingerprint of the subtree now.
  subtreeFingerprint: string
}

export type MediaLibraryDeleteReason = 'folder_purged' | 'index_removed'

export type MediaLibrarySweepDecision<F> =
  | { action: 'delete'; reason: MediaLibraryDeleteReason }
  | { action: 'skip'; reason: 'folder_trashed' | 'scanning' | 'unchanged' }
  | { action: 'scan'; folder: F }

// A trashed folder is skipped before the index is checked, so a library in
// trash keeps its row and comes back when the folder is restored.
export function decideMediaLibrarySweep<F extends { trashed: boolean }>(
  facts: MediaLibrarySweepFacts<F>,
): MediaLibrarySweepDecision<F> {
  const { folder } = facts
  if (!folder) return { action: 'delete', reason: 'folder_purged' }
  if (folder.trashed) return { action: 'skip', reason: 'folder_trashed' }
  if (!facts.indexed) return { action: 'delete', reason: 'index_removed' }
  if (facts.scanning) return { action: 'skip', reason: 'scanning' }
  if (mediaLibraryScanFingerprint(facts.subtreeFingerprint) === facts.fingerprint) {
    return { action: 'skip', reason: 'unchanged' }
  }
  return { action: 'scan', folder }
}
