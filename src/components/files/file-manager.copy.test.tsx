import { DirType } from '@shared/constants'
import type { StorageObject } from '@shared/types'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, copyObject, findFolderByPath, listObjectsByPath } from '@/lib/api'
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
  copyObject: vi.fn(),
  listMediaLibraries: vi.fn().mockResolvedValue([]),
}))

function object(id: string, name: string, dirtype: number, parent = ''): StorageObject {
  return { id, name, dirtype, parent, type: dirtype === DirType.FILE ? 'text/plain' : 'folder', size: 1 } as never
}

const report = object('file-1', 'report.txt', DirType.FILE, 'work')
const notes = object('file-2', 'notes.txt', DirType.FILE, 'work')
const archive = object('folder-1', 'archive', DirType.USER_FOLDER, 'work')

function nameConflict(name: string) {
  return new ApiError(409, {
    error: {
      code: 409,
      message: 'conflict',
      status: 'ALREADY_EXISTS',
      details: [{ reason: 'NAME_CONFLICT', metadata: { conflictingName: name, conflictingId: 'x' } }],
    },
  } as never)
}

function renderWork() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <FileManager initialPath="work" />
    </QueryClientProvider>,
  )
}

async function rowOf(name: string) {
  return (await screen.findByText(name)).closest('tr') as HTMLElement
}

// The picker lists the root first; pick "work/archive" by opening "work" and choosing "archive".
async function pickFolder(dialog: HTMLElement, path: string[]) {
  for (const name of path.slice(0, -1)) {
    fireEvent.doubleClick(await within(dialog).findByRole('button', { name }))
  }
  fireEvent.click(await within(dialog).findByRole('button', { name: path.at(-1) }))
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(findFolderByPath).mockResolvedValue({ id: 'work-id' } as never)
  vi.mocked(listObjectsByPath).mockImplementation(async (path) => {
    if (path === '') return { items: [object('work-id', 'work', DirType.USER_FOLDER)], nextPageToken: null } as never
    if (path === 'work') return { items: [archive, report, notes], nextPageToken: null } as never
    return { items: [], nextPageToken: null } as never
  })
  vi.mocked(copyObject).mockResolvedValue({ id: 'copy' } as never)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('FileManager copy to folder [spec: objects/copy-to-folder]', () => {
  it('copies a file from its row menu into the folder picked in the move picker', async () => {
    renderWork()
    fireEvent.click(within(await rowOf('report.txt')).getByRole('menuitem', { name: 'files.copy' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('files.copyTo')).toBeTruthy()
    await pickFolder(dialog, ['work', 'archive'])
    fireEvent.click(within(dialog).getByRole('button', { name: 'files.copyHere' }))

    await waitFor(() => expect(copyObject).toHaveBeenCalledWith('file-1', 'work/archive', 'fail'))
    expect(copyObject).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByText('files.copyTo')).toBeNull())
  })

  it('copies every selected item from the selection toolbar', async () => {
    renderWork()
    fireEvent.click(within(await rowOf('report.txt')).getByRole('checkbox'))
    fireEvent.click(within(await rowOf('notes.txt')).getByRole('checkbox'))
    fireEvent.click(within(screen.getByTestId('files-toolbar-selection')).getByTitle('files.copy'))

    const dialog = await screen.findByRole('dialog')
    await pickFolder(dialog, ['work', 'archive'])
    fireEvent.click(within(dialog).getByRole('button', { name: 'files.copyHere' }))

    await waitFor(() => expect(copyObject).toHaveBeenCalledTimes(2))
    expect(copyObject).toHaveBeenCalledWith('file-1', 'work/archive', 'fail')
    expect(copyObject).toHaveBeenCalledWith('file-2', 'work/archive', 'fail')
  })

  it('keeps both or replaces when copying into the same folder', async () => {
    vi.mocked(copyObject)
      .mockRejectedValueOnce(nameConflict('report.txt'))
      .mockResolvedValueOnce({} as never)
    renderWork()
    fireEvent.click(within(await rowOf('report.txt')).getByRole('menuitem', { name: 'files.copy' }))

    const dialog = await screen.findByRole('dialog')
    await pickFolder(dialog, ['work'])
    fireEvent.click(within(dialog).getByRole('button', { name: 'files.copyHere' }))

    const conflict = await screen.findByText('files.conflictFileMessage')
    const conflictDialog = conflict.closest('[role="dialog"]') as HTMLElement
    expect(within(conflictDialog).getByRole('button', { name: 'files.conflictReplace' })).toBeTruthy()
    fireEvent.click(within(conflictDialog).getByRole('button', { name: 'files.conflictKeepBoth' }))

    await waitFor(() => expect(copyObject).toHaveBeenLastCalledWith('file-1', 'work', 'rename'))
  })

  it('offers no Replace when a copied folder clashes', async () => {
    vi.mocked(copyObject).mockRejectedValueOnce(nameConflict('archive'))
    renderWork()
    fireEvent.click(within(await rowOf('archive')).getByRole('menuitem', { name: 'files.copy' }))

    const dialog = await screen.findByRole('dialog')
    await pickFolder(dialog, ['work'])
    fireEvent.click(within(dialog).getByRole('button', { name: 'files.copyHere' }))

    const conflict = await screen.findByText('files.conflictFolderMessage')
    const conflictDialog = conflict.closest('[role="dialog"]') as HTMLElement
    expect(within(conflictDialog).queryByRole('button', { name: 'files.conflictReplace' })).toBeNull()
  })
})
