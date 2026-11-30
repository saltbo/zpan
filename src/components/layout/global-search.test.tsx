import { DirType } from '@shared/constants'
import type { ObjectListItem } from '@shared/types'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, listObjectsByPath } from '@/lib/api'
import { GlobalSearchBar } from './global-search-bar'
import { matchesQuery } from './global-search-dialog'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  switchWorkspace: vi.fn(async () => true),
  activeOrg: { id: 'team-org', name: 'Design Team', slug: 't1', metadata: { type: 'team' } } as {
    id: string
    name: string
    slug: string
    metadata: Record<string, unknown>
  },
  orgs: [
    { id: 'personal-org', name: 'Personal Space', slug: 'u1', metadata: { type: 'personal' } },
    { id: 'team-org', name: 'Design Team', slug: 't1', metadata: { type: 'team' } },
    { id: 'ops-org', name: 'Ops', slug: 't2', metadata: { type: 'team' } },
  ],
}))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, string>) => (opts?.query ? `${key}:${opts.query}` : key),
  }),
}))

vi.mock('@/hooks/use-site-config', () => ({ useSiteConfig: () => ({ data: undefined }) }))

vi.mock('@/lib/auth-client', () => ({
  useActiveOrganization: () => ({ data: mocks.activeOrg }),
  useListOrganizations: () => ({ data: mocks.orgs }),
}))

vi.mock('@/components/team/use-switch-workspace', () => ({ useSwitchWorkspace: () => mocks.switchWorkspace }))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  listObjectsByPath: vi.fn(),
}))

function item(id: string, name: string, dirtype: number, parent = ''): ObjectListItem {
  return { id, name, dirtype, parent, type: dirtype === DirType.FILE ? 'text/plain' : 'folder', size: 1 } as never
}

const report = item('file-1', 'Design report.pdf', DirType.FILE, 'work/2026')
const designs = item('folder-1', 'designs', DirType.USER_FOLDER)

beforeAll(() => {
  // cmdk measures its list and scrolls the active item, which jsdom lacks.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never
  Element.prototype.scrollIntoView ??= () => {}
})

beforeEach(() => {
  vi.mocked(listObjectsByPath).mockResolvedValue({ items: [report, designs], nextPageToken: null })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function renderBar() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <GlobalSearchBar />
    </QueryClientProvider>,
  )
}

function openAndType(text: string) {
  fireEvent.click(screen.getByTestId('global-search'))
  const input = screen.getByRole('combobox')
  fireEvent.change(input, { target: { value: text } })
  return input
}

describe('header search', () => {
  it('opens from the bar and from Cmd+K or Ctrl+K, and Esc closes it [spec: header-search/open]', async () => {
    renderBar()
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(screen.getByTestId('global-search'))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText('search.hint')).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.keyDown(document, { key: 'k', metaKey: true })
    expect(screen.getByRole('dialog')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'k', metaKey: true })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.keyDown(document, { key: 'K', ctrlKey: true })
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('searches files of the active space and shows the folder of each result [spec: header-search/file-results]', async () => {
    renderBar()
    openAndType('design')

    const files = await screen.findAllByTestId('global-search-file')
    expect(listObjectsByPath).toHaveBeenCalledWith('', undefined, 20, { search: 'design' })
    expect(files).toHaveLength(2)
    expect(within(files[0]).getByText('Design report.pdf')).toBeTruthy()
    expect(within(files[0]).getByText('files.title / work / 2026')).toBeTruthy()
    expect(within(files[1]).getByText('files.title')).toBeTruthy()
  })

  it('opens a file in its folder with it selected, and a folder in its parent [spec: header-search/file-results]', async () => {
    renderBar()
    openAndType('design')
    fireEvent.click(await screen.findByText('Design report.pdf'))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/files', search: { path: 'work/2026', select: 'file-1' } })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    openAndType('design')
    fireEvent.click(await screen.findByText('designs'))
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: '/files', search: { path: undefined, select: 'folder-1' } })
  })

  it('finds teams and settings pages by name, grouped by kind [spec: header-search/teams-settings]', async () => {
    renderBar()
    openAndType('design')
    await screen.findAllByTestId('global-search-file')

    expect(screen.getByText('search.groupFiles')).toBeTruthy()
    expect(screen.getByText('search.groupTeams')).toBeTruthy()
    expect(screen.queryByText('Ops')).toBeNull()

    fireEvent.click(screen.getByText('Design Team'))
    await waitFor(() => expect(mocks.switchWorkspace).toHaveBeenCalledWith('team-org'))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/files' })

    openAndType('members')
    fireEvent.click(await screen.findByText('teams.tabMembers'))
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: '/teams/$teamId/members', params: { teamId: 'team-org' } })

    openAndType('API')
    expect(await screen.findByText('settings.tabApiKeys')).toBeTruthy()
    expect(screen.getByText('search.groupSettings')).toBeTruthy()
  })

  it('does not offer team members in the personal space [spec: header-search/teams-settings]', async () => {
    mocks.activeOrg = { id: 'personal-org', name: 'Personal Space', slug: 'u1', metadata: { type: 'personal' } }
    renderBar()
    openAndType('settings')
    await screen.findByText('teams.tabSettings')
    expect(screen.queryByText('teams.tabMembers')).toBeNull()
    mocks.activeOrg = { id: 'team-org', name: 'Design Team', slug: 't1', metadata: { type: 'team' } }
  })

  it('moves with the arrows and opens the highlighted result with Enter [spec: header-search/keyboard]', async () => {
    renderBar()
    const input = openAndType('design')
    await screen.findAllByTestId('global-search-file')

    const selected = () => screen.getByRole('option', { selected: true }).textContent
    expect(selected()).toContain('Design report.pdf')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(selected()).toContain('designs')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(selected()).toContain('Design Team')
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/files', search: { path: undefined, select: 'folder-1' } })
  })

  it('says when nothing matches [spec: header-search/states]', async () => {
    vi.mocked(listObjectsByPath).mockResolvedValue({ items: [], nextPageToken: null })
    renderBar()
    openAndType('zzz')
    expect(await screen.findByText('search.noResults:zzz')).toBeTruthy()
    expect(screen.getByText('search.noResultsHint')).toBeTruthy()
  })

  it('shows a failed file search inline with a retry [spec: header-search/states]', async () => {
    vi.mocked(listObjectsByPath).mockRejectedValueOnce(
      new ApiError(500, { error: { code: 500, message: 'Search is unavailable', reason: 'X' } } as never),
    )
    renderBar()
    openAndType('design')
    expect(await screen.findByText('Search is unavailable')).toBeTruthy()
    expect(screen.queryByText(/search.noResults/)).toBeNull()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    })
    expect(await screen.findByText('Design report.pdf')).toBeTruthy()
  })

  it('matches names ignoring case', () => {
    expect(matchesQuery('API Keys', 'api')).toBe(true)
    expect(matchesQuery('Profile', 'keys')).toBe(false)
  })
})
