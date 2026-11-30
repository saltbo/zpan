import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, listTrash, purgeTrashObject } from '@/lib/api'
import { TrashPage } from './index'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => options,
}))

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
