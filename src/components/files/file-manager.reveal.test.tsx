import { DirType } from '@shared/constants'
import type { StorageObject } from '@shared/types'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { findFolderByPath, listObjectsByPath } from '@/lib/api'
import { FileManager } from './file-manager'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

vi.mock('@/hooks/useServerEvents', () => ({ useServerEventSubscription: vi.fn() }))

vi.mock('@/hooks/use-site-config', () => ({ useSiteConfig: () => ({ data: undefined }) }))

vi.mock('@/hooks/useEntitlement', () => ({
  useEntitlement: () => ({ isLoading: false, hasFeature: () => false }),
}))

vi.mock('@/hooks/use-workspace-role', () => ({ useWorkspaceRoleAtLeast: () => true }))

vi.mock('@/components/music/music-player-provider', () => ({ useMusicPlayer: () => ({}) }))

vi.mock('@/components/upload/upload-dropzone', () => ({
  UploadDropzone: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

vi.mock('./dnd-wrapper', () => ({
  DndWrapper: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock('@/components/layout/page-header', () => ({ PageHeader: () => null }))

vi.mock('./preview-file', () => ({
  resolvePreviewFile: vi.fn(async (item: StorageObject) => ({ name: item.name })),
  resolveSidecarSubtitles: vi.fn(async () => []),
}))

vi.mock('@/components/music/music-player-model', () => ({ isMusicPreviewFile: () => false }))

vi.mock('@/components/preview/file-preview-dialog', () => ({
  FilePreviewDialog: ({ file, open }: { file: { name: string } | null; open: boolean }) =>
    open && file ? <div data-testid="preview">{file.name}</div> : null,
}))

vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))

// Row menus render their items inline, so a row's Copy is a plain click.
vi.mock('@/components/ui/dropdown-menu', () => {
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  return {
    DropdownMenu: Pass,
    DropdownMenuTrigger: Pass,
    DropdownMenuContent: Pass,
    DropdownMenuSub: Pass,
    DropdownMenuSubContent: Pass,
    DropdownMenuSubTrigger: Pass,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuItem: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
      <button type="button" role="menuitem" onClick={onClick}>
        {children}
      </button>
    ),
  }
})

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  listObjectsByPath: vi.fn(),
  findFolderByPath: vi.fn(),
  listMediaLibraries: vi.fn().mockResolvedValue([]),
}))

function object(id: string, name: string, dirtype: number, parent = ''): StorageObject {
  return { id, name, dirtype, parent, type: dirtype === DirType.FILE ? 'text/plain' : 'folder', size: 1 } as never
}

const archive = object('folder-1', 'archive', DirType.USER_FOLDER, 'work')
const report = object('file-1', 'report.txt', DirType.FILE, 'work')
const later = object('file-9', 'later.txt', DirType.FILE, 'work')

beforeAll(() => {
  Element.prototype.scrollIntoView ??= () => {}
  // The list never scrolls in jsdom, so any later page loads only for the reveal.
  globalThis.IntersectionObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never
})

beforeEach(() => {
  localStorage.clear()
  vi.mocked(findFolderByPath).mockResolvedValue({ id: 'work-id' } as never)
  vi.mocked(listObjectsByPath).mockImplementation(async (_path, pageToken) =>
    pageToken === 'page-2'
      ? ({ items: [later], nextPageToken: null } as never)
      : ({ items: [archive, report], nextPageToken: 'page-2' } as never),
  )
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function renderRevealing(revealId: string, onRevealed = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <FileManager initialPath="work" revealId={revealId} onRevealed={onRevealed} />
    </QueryClientProvider>,
  )
  return onRevealed
}

async function rowOf(name: string) {
  const cells = await screen.findAllByText(name)
  return cells.map((cell) => cell.closest('tr')).find(Boolean) as HTMLElement
}

describe('FileManager reveals an item chosen in the header search [spec: header-search/reveal]', () => {
  it('selects a folder in its parent without opening it', async () => {
    const onRevealed = renderRevealing('folder-1')
    await waitFor(() => expect(onRevealed).toHaveBeenCalledTimes(1))
    expect((await rowOf('archive')).dataset.state).toBe('selected')
    expect((await rowOf('report.txt')).dataset.state).toBeUndefined()
    expect(screen.queryByTestId('preview')).toBeNull()
  })

  it('selects a file and opens its preview', async () => {
    const onRevealed = renderRevealing('file-1')
    expect((await screen.findByTestId('preview')).textContent).toBe('report.txt')
    expect((await rowOf('report.txt')).dataset.state).toBe('selected')
    expect(onRevealed).toHaveBeenCalledTimes(1)
  })

  it('loads further pages until the item is listed', async () => {
    renderRevealing('file-9')
    expect((await screen.findByTestId('preview')).textContent).toBe('later.txt')
    expect((await rowOf('later.txt')).dataset.state).toBe('selected')
  })

  it('gives up quietly when the item is no longer in the folder', async () => {
    const onRevealed = renderRevealing('gone')
    await waitFor(() => expect(onRevealed).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('preview')).toBeNull()
  })
})
