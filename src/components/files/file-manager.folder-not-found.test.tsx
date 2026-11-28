import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { findFolderByPath, listObjectsByPath } from '@/lib/api'
import { FileManager } from './file-manager'

const navigate = vi.fn()

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

vi.mock('@/hooks/useServerEvents', () => ({ useServerEventSubscription: vi.fn() }))

vi.mock('@/hooks/use-site-config', () => ({ useSiteConfig: () => ({ data: undefined }) }))

vi.mock('@/hooks/useEntitlement', () => ({
  useEntitlement: () => ({ isLoading: false, hasFeature: () => false }),
}))

vi.mock('@/components/music/music-player-provider', () => ({ useMusicPlayer: () => ({}) }))

vi.mock('@/components/upload/upload-dropzone', () => ({
  UploadDropzone: ({ children }: { children: ReactNode }) => <div data-testid="dropzone">{children}</div>,
}))

vi.mock('./dnd-wrapper', () => ({
  DndWrapper: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock('./file-manager-dialogs', () => ({ FileManagerDialogs: () => null }))

vi.mock('@/components/layout/page-header', () => ({
  PageHeader: ({ actions }: { actions?: ReactNode }) => <div data-testid="header-actions">{actions}</div>,
}))

vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  listObjectsByPath: vi.fn(),
  findFolderByPath: vi.fn(),
  listMediaLibraries: vi.fn().mockResolvedValue([]),
}))

function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <FileManager initialPath={path} />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('FileManager at a folder that does not exist [spec: objects/folder-not-found]', () => {
  it('says the folder was not found, offers a way back, and offers no upload or new folder', async () => {
    vi.mocked(listObjectsByPath).mockResolvedValue({ items: [], nextPageToken: null } as never)
    vi.mocked(findFolderByPath).mockResolvedValue(null)
    renderAt('Docs/ghost')

    expect(await screen.findByText('files.folderNotFound.title')).toBeTruthy()
    expect(screen.queryByText('files.emptyState')).toBeNull()
    expect(screen.queryByText('files.newFolder')).toBeNull()
    expect(screen.queryByText('files.upload')).toBeNull()
    expect(screen.queryByTestId('dropzone')).toBeNull()
    expect(findFolderByPath).toHaveBeenCalledWith('Docs/ghost')

    fireEvent.click(screen.getByRole('button', { name: 'files.folderNotFound.back' }))
    expect(navigate).toHaveBeenCalledWith({ to: '/files', search: {} })
  })

  it('shows the normal empty state for an empty folder that exists', async () => {
    vi.mocked(listObjectsByPath).mockResolvedValue({ items: [], nextPageToken: null } as never)
    vi.mocked(findFolderByPath).mockResolvedValue({ id: 'f1', name: 'ghost', parent: 'Docs', dirtype: 1 } as never)
    renderAt('Docs/ghost')

    expect(await screen.findByText('files.emptyState')).toBeTruthy()
    expect(screen.queryByText('files.folderNotFound.title')).toBeNull()
    expect(screen.getByText('files.newFolder')).toBeTruthy()
    expect(screen.getByTestId('dropzone')).toBeTruthy()
  })

  it('does not look up the root', async () => {
    vi.mocked(listObjectsByPath).mockResolvedValue({ items: [], nextPageToken: null } as never)
    renderAt('')

    expect(await screen.findByText('files.emptyState')).toBeTruthy()
    expect(findFolderByPath).not.toHaveBeenCalled()
  })
})
