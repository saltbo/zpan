import { describe, expect, it } from 'vitest'
import { type MediaLibraryFile, mediaLibraryFeedItems } from '../domain/media-library'
import { MediaLibraryFeedDigest } from './media-library-feed-digest'

function file(parent: string, name: string, overrides: Partial<MediaLibraryFile> = {}): MediaLibraryFile {
  return {
    id: `id-${name}`,
    parent,
    name,
    type: 'application/octet-stream',
    size: 10,
    updatedAt: new Date('2026-01-02T03:04:05.000Z'),
    tmdb: null,
    ...overrides,
  }
}

describe('MediaLibraryFeedDigest', () => {
  const movies = { libraryId: 'lib-1', folderPath: 'Media/Movies', folderName: 'Movies' }
  const dune = file('Media/Movies', 'Dune (2021).mkv')
  const sintel = file('Media/Movies', 'Sintel (2010).mp4')
  const digest = (library: typeof movies, ...pages: MediaLibraryFile[][]) => {
    const hash = new MediaLibraryFeedDigest(library)
    for (const page of pages) hash.add(mediaLibraryFeedItems(library, page))
    return hash.digest()
  }

  it('agrees for the same videos however they are paged, and ignores other files [spec: media-library/unchanged-index-kept]', () => {
    const notes = file('Media/Movies', 'notes.txt', { type: 'text/plain' })
    expect(digest(movies, [dune], [], [notes, sintel])).toBe(digest(movies, [dune, sintel]))
  })

  it('differs when a video, its metadata, or the library title changes [spec: media-library/unchanged-index-kept]', () => {
    const base = digest(movies, [dune, sintel])
    expect(digest(movies, [dune])).not.toBe(base)
    expect(digest(movies, [dune, { ...sintel, size: 11 }])).not.toBe(base)
    expect(digest(movies, [dune, { ...sintel, tmdb: { id: 45745, type: 'movie' } }])).not.toBe(base)
    expect(digest({ ...movies, folderName: 'Films' }, [dune, sintel])).not.toBe(base)
  })
})
