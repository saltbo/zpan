import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearMediaMatch, getMediaMatch, listObjectsByPath, setMediaMatch } from '@/lib/api'
import { buildMedia, MediaMatchDialog, type MediaMatchTarget, mediaMatchTargetFor } from './media-match-dialog'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key}:${JSON.stringify(values)}` : key),
  }),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getMediaMatch: vi.fn(),
  setMediaMatch: vi.fn(),
  clearMediaMatch: vi.fn(),
  listObjectsByPath: vi.fn(),
}))

const movieTarget: MediaMatchTarget = { id: 'video-1', name: 'bbb.mkv', kind: 'movie', imageFolder: 'Movies/BBB' }
const scraped = {
  kind: 'movie' as const,
  tmdb: { id: 1, type: 'movie' as const },
  title: 'Wrong Film',
  originalTitle: 'Wrong Film',
  year: 1999,
  genres: ['Drama'],
  runtime: 120,
  poster: 'wrong-poster',
}

function renderDialog(target: MediaMatchTarget, onCleared = vi.fn(), onOpenChange = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <MediaMatchDialog target={target} onOpenChange={onOpenChange} onCleared={onCleared} />
    </QueryClientProvider>,
  )
  return { onCleared, onOpenChange }
}

function images() {
  vi.mocked(listObjectsByPath).mockResolvedValue({
    items: [
      { id: 'poster-1', name: 'poster.jpg', type: 'image/jpeg' },
      { id: 'video-1', name: 'bbb.mkv', type: 'video/x-matroska' },
    ] as never,
    nextPageToken: null,
  })
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('media match dialog [spec: media-catalog/edit-match]', () => {
  it('starts from the current match and replaces it with the chosen TMDB title', async () => {
    images()
    vi.mocked(getMediaMatch).mockResolvedValue(scraped)
    vi.mocked(setMediaMatch).mockImplementation(async (_id, media) => media)
    const { onOpenChange } = renderDialog(movieTarget)

    const link = await screen.findByLabelText('mediaMatch.tmdbLink')
    expect(link).toHaveProperty('value', 'https://www.themoviedb.org/movie/1')
    expect(screen.getByLabelText('mediaMatch.titleLabel')).toHaveProperty('value', 'Wrong Film')
    expect(listObjectsByPath).toHaveBeenCalledWith('Movies/BBB', undefined, 100)

    fireEvent.change(link, { target: { value: 'https://www.themoviedb.org/movie/10378-big-buck-bunny' } })
    fireEvent.change(screen.getByLabelText('mediaMatch.titleLabel'), { target: { value: 'Big Buck Bunny' } })
    fireEvent.change(screen.getByLabelText('mediaMatch.year'), { target: { value: '2008' } })
    fireEvent.click(screen.getByRole('button', { name: 'mediaMatch.save' }))

    await waitFor(() =>
      expect(setMediaMatch).toHaveBeenCalledWith('video-1', {
        kind: 'movie',
        tmdb: { id: 10378, type: 'movie' },
        title: 'Big Buck Bunny',
        year: 2008,
        poster: 'wrong-poster',
      }),
    )
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it('shows field errors for a link of the other type and a missing title, and sends nothing', async () => {
    images()
    vi.mocked(getMediaMatch).mockResolvedValue(null)
    renderDialog(movieTarget)

    fireEvent.change(await screen.findByLabelText('mediaMatch.tmdbLink'), {
      target: { value: 'https://www.themoviedb.org/tv/1399' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'mediaMatch.save' }))

    expect(await screen.findByText('mediaMatch.movieLinkInvalid')).toBeTruthy()
    expect(screen.getByText('mediaMatch.titleRequired')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('mediaMatch.year'), { target: { value: '08' } })
    expect(screen.getByText('mediaMatch.yearInvalid')).toBeTruthy()
    expect(setMediaMatch).not.toHaveBeenCalled()
    // Nothing to clear on an unmatched video.
    expect(screen.queryByRole('button', { name: 'mediaMatch.clear' })).toBeNull()
  })

  it('clears the match after confirming', async () => {
    images()
    vi.mocked(getMediaMatch).mockResolvedValue({ kind: 'tvshow', tmdb: { id: 7, type: 'tv' }, title: 'Show' })
    vi.mocked(clearMediaMatch).mockResolvedValue(undefined)
    const { onCleared } = renderDialog({
      id: 'folder-1',
      name: 'Show (2020)',
      kind: 'tvshow',
      imageFolder: 'Show (2020)',
    })

    fireEvent.click(await screen.findByRole('button', { name: 'mediaMatch.clear' }))
    expect(screen.getByText('mediaMatch.clearShowDescription')).toBeTruthy()
    expect(clearMediaMatch).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'mediaMatch.clear' }))

    await waitFor(() => expect(clearMediaMatch).toHaveBeenCalledWith('folder-1'))
    await waitFor(() => expect(onCleared).toHaveBeenCalled())
  })

  it('keeps details the form does not show only while the TMDB title stays the same', () => {
    const values = { title: 'Wrong Film', year: '', overview: '', poster: '__none__', fanart: '__none__' }
    expect(buildMedia('movie', 1, values, scraped)).toEqual({
      kind: 'movie',
      tmdb: { id: 1, type: 'movie' },
      title: 'Wrong Film',
      originalTitle: 'Wrong Film',
      genres: ['Drama'],
      runtime: 120,
    })
    expect(buildMedia('movie', 2, values, scraped)).toEqual({
      kind: 'movie',
      tmdb: { id: 2, type: 'movie' },
      title: 'Wrong Film',
    })
    expect(buildMedia('tvshow', 1, values, scraped)).toEqual({
      kind: 'tvshow',
      tmdb: { id: 1, type: 'tv' },
      title: 'Wrong Film',
    })
  })

  it('shows why a clear failed and keeps the match', async () => {
    images()
    vi.mocked(getMediaMatch).mockResolvedValue(scraped)
    vi.mocked(clearMediaMatch).mockRejectedValue(new Error('Forbidden'))
    const { onCleared } = renderDialog(movieTarget)

    fireEvent.click(await screen.findByRole('button', { name: 'mediaMatch.clear' }))
    fireEvent.click(screen.getByRole('button', { name: 'mediaMatch.clear' }))

    expect(await screen.findByText('Forbidden')).toBeTruthy()
    expect(onCleared).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(await screen.findByLabelText('mediaMatch.tmdbLink')).toBeTruthy()
  })

  it('matches a Files video to a movie with the images beside it, and a folder to a show with its own', () => {
    expect(mediaMatchTargetFor({ id: 'v', name: 'a.mkv', parent: 'Movies', dirtype: 0 })).toEqual({
      id: 'v',
      name: 'a.mkv',
      kind: 'movie',
      imageFolder: 'Movies',
    })
    expect(mediaMatchTargetFor({ id: 'f', name: 'Show', parent: 'TV', dirtype: 1 }).imageFolder).toBe('TV/Show')
    expect(mediaMatchTargetFor({ id: 'f', name: 'Show', parent: '', dirtype: 1 })).toMatchObject({
      kind: 'tvshow',
      imageFolder: 'Show',
    })
  })
})
