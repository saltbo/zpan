import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, listTrash, purgeTrashObject } from '@/lib/api'
import { routerSearch } from '@/test/router-search'
import { TrashPage, trashSearchSchema } from './index'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'query' in options ? `${key} ${JSON.stringify(options)}` : key,
  }),
}))

vi.mock('@tanstack/react-router', async () => {
  const { routerSearch } = await import('@/test/router-search')
  return {
    createFileRoute: () => (options: unknown) => options,
    useNavigate: routerSearch.useNavigate,
    useSearch: routerSearch.useSearch,
  }
})

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

vi.mock('@/hooks/useServerEvents', () => ({ useServerEventSubscription: vi.fn() }))

vi.mock('@/components/layout/page-header', () => ({
  PageHeader: ({ actions }: { actions?: React.ReactNode }) => actions ?? null,
}))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  listTrash: vi.fn(),
  purgeTrashObject: vi.fn(),
  restoreObject: vi.fn(),
}))

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <TrashPage />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  routerSearch.reset()
})

function trashed(id: string, name: string) {
  return {
    id,
    orgId: 'org',
    alias: id,
    name,
    type: 'text/plain',
    size: 10,
    dirtype: 0,
    parent: 'Docs',
    object: '',
    storageId: 's',
    status: 'active',
    trashedAt: 1_700_000_000_000,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

describe('Trash page search', () => {
  it('restores the search from the link and writes changes back [spec: file-search/trash-from-link]', async () => {
    vi.mocked(listTrash).mockImplementation(async ({ search } = {}) =>
      search === 'report'
        ? ({ items: [trashed('a', 'Q3 report.pdf')], nextPageToken: null } as never)
        : ({ items: [trashed('b', 'photo.jpg')], nextPageToken: null } as never),
    )
    routerSearch.reset(trashSearchSchema.parse({ q: 'report' }))
    renderPage()

    expect(await screen.findByText('Q3 report.pdf')).toBeTruthy()
    expect(listTrash).toHaveBeenCalledWith({ pageToken: undefined, pageSize: 20, search: 'report' })
    const field = screen.getByRole('searchbox', { name: 'trash.search' }) as HTMLInputElement
    expect(field.value).toBe('report')

    fireEvent.change(field, { target: { value: 'photo' } })
    expect(routerSearch.search).toEqual({ q: 'photo' })
    expect(routerSearch.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ replace: true }))
    expect(await screen.findByText('photo.jpg')).toBeTruthy()
  })

  it('says nothing in trash matches and clears the search on request [spec: file-search/no-match]', async () => {
    vi.mocked(listTrash).mockImplementation(async ({ search } = {}) =>
      search
        ? ({ items: [], nextPageToken: null } as never)
        : ({ items: [trashed('b', 'photo.jpg')], nextPageToken: null } as never),
    )
    routerSearch.reset(trashSearchSchema.parse({ q: 'zzz' }))
    renderPage()

    expect(await screen.findByText('trash.noMatchTitle {"query":"zzz"}')).toBeTruthy()
    expect(screen.queryByText('trash.placeholder')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'files.clearSearch' }))
    expect(routerSearch.search).toEqual({})
    expect(await screen.findByText('photo.jpg')).toBeTruthy()
  })
})

describe('Trash page load failure', () => {
  it('shows an inline alert with retry instead of the empty trash, and retry loads the list [spec: load-errors/trash-list]', async () => {
    vi.mocked(listTrash)
      .mockRejectedValueOnce(
        new ApiError(503, { error: { code: 503, message: 'Trash is unavailable', status: 'UNAVAILABLE' } }),
      )
      .mockResolvedValueOnce({ items: [], nextPageToken: null } as never)
    renderPage()

    expect(await screen.findByText('Trash is unavailable')).toBeTruthy()
    expect(screen.getByText('common.loadError.title')).toBeTruthy()
    expect(screen.queryByText('trash.placeholder')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))

    expect(await screen.findByText('trash.placeholder')).toBeTruthy()
    expect(screen.queryByText('common.loadError.title')).toBeNull()
    expect(listTrash).toHaveBeenCalledTimes(2)
  })
})

describe('Emptying the trash', () => {
  it('purges a folder once and skips the entry it already holds [spec: objects/purge-folder-with-earlier-trashed]', async () => {
    const entry = (id: string, name: string, parent: string, dirtype: number) => ({
      id,
      name,
      parent,
      dirtype,
      size: 0,
      type: dirtype === 0 ? 'text/plain' : 'folder',
      trashedAt: 1,
      createdAt: '2026-11-30T00:00:00Z',
      updatedAt: '2026-11-30T00:00:00Z',
    })
    vi.mocked(listTrash).mockResolvedValue({
      items: [entry('alpha', 'alpha', '', 1), entry('report', 'report.txt', 'alpha', 0)],
      nextPageToken: null,
    } as never)
    vi.mocked(purgeTrashObject).mockResolvedValue(undefined as never)
    renderPage()

    expect(await screen.findByText('report.txt')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'trash.empty' })[0]!)
    const buttons = await screen.findAllByRole('button', { name: 'trash.empty' })
    fireEvent.click(buttons.at(-1)!)

    await waitFor(() => expect(purgeTrashObject).toHaveBeenCalledTimes(1))
    expect(purgeTrashObject).toHaveBeenCalledWith('alpha')
  })
})
