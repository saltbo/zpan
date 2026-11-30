import { DirType } from '@shared/constants'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { findFolderByPath, listObjectsByPath } from '@/lib/api'
import { routerSearch } from '@/test/router-search'
import { FilesPage, filesSearchSchema } from './index'

vi.mock('@tanstack/react-router', async () => {
  const { routerSearch } = await import('@/test/router-search')
  return {
    createFileRoute: () => (options: unknown) => options,
    useNavigate: routerSearch.useNavigate,
    useSearch: routerSearch.useSearch,
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key),
  }),
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/hooks/useServerEvents', () => ({ useServerEventSubscription: vi.fn() }))
vi.mock('@/hooks/use-site-config', () => ({ useSiteConfig: () => ({ data: undefined }) }))
vi.mock('@/hooks/useEntitlement', () => ({
  useEntitlement: () => ({ isLoading: false, hasFeature: () => false }),
}))
vi.mock('@/components/music/music-player-provider', () => ({ useMusicPlayer: () => ({}) }))
vi.mock('@/components/upload/upload-dropzone', () => ({
  UploadDropzone: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/components/files/dnd-wrapper', () => ({
  DndWrapper: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock('@/components/files/file-manager-dialogs', () => ({ FileManagerDialogs: () => null }))
vi.mock('@/components/layout/page-header', () => ({ PageHeader: () => null }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  listObjectsByPath: vi.fn(),
  findFolderByPath: vi.fn(),
  listMediaLibraries: vi.fn().mockResolvedValue([]),
}))

function item(id: string, name: string, parent: string, dirtype: number = DirType.FILE) {
  return {
    id,
    orgId: 'org',
    alias: id,
    name,
    type: dirtype === DirType.FILE ? 'text/plain' : 'folder',
    size: 10,
    dirtype,
    parent,
    object: '',
    storageId: 's',
    status: 'active',
    trashedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    hasChildren: false,
    createdBy: null,
  }
}

function renderPage(search: Record<string, unknown>) {
  routerSearch.reset(filesSearchSchema.parse(search))
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <FilesPage />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  routerSearch.reset()
})

describe('My Files search', () => {
  it('restores the search from the link, says it covers all folders, and writes changes back [spec: file-search/files-from-link]', async () => {
    vi.mocked(listObjectsByPath).mockImplementation(async (_path, _token, _size, opts) =>
      opts?.search === 'report'
        ? ({
            items: [item('a', 'Annual report.pdf', 'Docs/Q3'), item('b', 'report.txt', '')],
            nextPageToken: null,
          } as never)
        : ({ items: [item('c', 'notes.txt', 'Docs')], nextPageToken: null } as never),
    )
    vi.mocked(findFolderByPath).mockResolvedValue(item('docs', 'Docs', '', DirType.USER_FOLDER) as never)

    renderPage({ path: 'Docs', q: 'report' })

    expect(await screen.findByText('Annual report.pdf')).toBeTruthy()
    expect(listObjectsByPath).toHaveBeenCalledWith('Docs', undefined, 100, { type: undefined, search: 'report' })
    const field = screen.getByRole('searchbox', { name: 'files.search' }) as HTMLInputElement
    expect(field.value).toBe('report')
    expect(field.placeholder).toBe('files.searchPlaceholder')
    expect(screen.getByText('files.searchCount {"count":2}')).toBeTruthy()
    // Each result names the folder it is in; one in the root names the root.
    const annual = screen.getByText('Annual report.pdf').closest('button') as HTMLElement
    expect(within(annual).getByText('Docs/Q3')).toBeTruthy()
    const root = screen.getByText('report.txt').closest('button') as HTMLElement
    expect(within(root).getByText('files.title')).toBeTruthy()

    fireEvent.change(field, { target: { value: 'notes' } })
    expect(routerSearch.search).toEqual({ path: 'Docs', q: 'notes' })
    expect(routerSearch.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ replace: true }))

    fireEvent.change(field, { target: { value: '' } })
    expect(routerSearch.search).toEqual({ path: 'Docs' })
    expect(await screen.findByText('notes.txt')).toBeTruthy()
    expect(screen.getByText('files.count {"count":1}')).toBeTruthy()
    expect(screen.queryByText('Docs/Q3')).toBeNull()
  })

  it('opens a folder found by search at its own path and clears the search [spec: file-search/open-result]', async () => {
    vi.mocked(listObjectsByPath).mockResolvedValue({
      items: [item('f', 'Invoices', 'Archive/2025', DirType.USER_FOLDER)],
      nextPageToken: null,
    } as never)

    renderPage({ q: 'invo' })

    fireEvent.click(await screen.findByText('Invoices'))
    await waitFor(() => expect(routerSearch.search).toEqual({ path: 'Archive/2025/Invoices' }))
  })

  it('says nothing matches and clears the search on request [spec: file-search/no-match]', async () => {
    vi.mocked(listObjectsByPath).mockImplementation(async (_path, _token, _size, opts) =>
      opts?.search
        ? ({ items: [], nextPageToken: null } as never)
        : ({ items: [item('c', 'notes.txt', '')], nextPageToken: null } as never),
    )

    renderPage({ q: 'zzz' })

    expect(await screen.findByText('files.noMatchTitle {"query":"zzz"}')).toBeTruthy()
    expect(screen.getByText('files.noMatchHint')).toBeTruthy()
    expect(screen.queryByText('files.emptyState')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'files.clearSearch' }))
    expect(routerSearch.search).toEqual({})
    expect(await screen.findByText('notes.txt')).toBeTruthy()
  })
})
