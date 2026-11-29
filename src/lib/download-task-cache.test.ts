import type { CursorPage, DownloadTask, DownloadTaskListItem } from '@shared/types'
import { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDownloadTask } from '@/lib/api'
import {
  applyLiveDownloadTasks,
  DOWNLOAD_TASKS_QUERY_KEY,
  matchesDownloadTaskQuery,
  removeDownloadTaskFromPages,
  syncDownloadTaskChange,
  updateDownloadTaskPages,
} from './download-task-cache'

vi.mock('@/lib/api', () => ({
  getDownloadTask: vi.fn(),
}))

function summary(
  id: string,
  state: DownloadTaskListItem['status']['state'] = 'downloading',
  category: string | null = 'movies',
  tags = ['linux'],
) {
  return {
    id,
    spec: {
      source: { type: 'http', uri: `https://example.com/${id}` },
      destination: { folder: 'Downloads', name: `${id}.bin` },
      labels: { category, tags },
    },
    status: {
      state,
      progress: {
        download: { bytes: 10, totalBytes: 100, bytesPerSecond: 2 },
        upload: { bytes: 0, totalBytes: 100, bytesPerSecond: 0 },
      },
      runtime: null,
    },
    createdAt: '2026-07-27T00:00:00.000Z',
  } satisfies DownloadTaskListItem
}

function detail(
  id: string,
  state: DownloadTaskListItem['status']['state'] = 'downloading',
  category: string | null = 'movies',
  tags = ['linux'],
) {
  const item = summary(id, state, category, tags)
  return {
    ...item,
    status: {
      ...item.status,
      attempt: 1,
      assignment: null,
      billing: { state: 'none', authorizedBytes: 0, chargedBytes: 0, chargedCredits: 0 },
      output: null,
      error: null,
      resolveStartedAt: null,
      resolveCompletedAt: null,
      downloadCompletedAt: null,
      ingestStartedAt: null,
      ingestCompletedAt: null,
      seedingStartedAt: null,
      seedingStoppedAt: null,
      startedAt: null,
      finishedAt: null,
      updatedAt: '2026-07-27T00:00:00.000Z',
    },
  } as DownloadTask
}

function pages(...items: DownloadTaskListItem[]) {
  return {
    pages: [{ items, nextPageToken: null }] satisfies CursorPage<DownloadTaskListItem>[],
    pageParams: [undefined],
  }
}

describe('download task cache synchronization', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    vi.clearAllMocks()
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  })

  it('matches all supported list filters', () => {
    const task = summary('task-1')

    expect(matchesDownloadTaskQuery(task, [...DOWNLOAD_TASKS_QUERY_KEY, 'downloading', 'movies', 'linux'])).toBe(true)
    expect(matchesDownloadTaskQuery(task, [...DOWNLOAD_TASKS_QUERY_KEY, 'completed', 'movies', 'linux'])).toBe(false)
    expect(matchesDownloadTaskQuery(task, [...DOWNLOAD_TASKS_QUERY_KEY, 'downloading', 'shows', 'linux'])).toBe(false)
    expect(matchesDownloadTaskQuery(task, [...DOWNLOAD_TASKS_QUERY_KEY, 'downloading', 'movies', 'bsd'])).toBe(false)
  })

  it('patches an existing task and removes it when it leaves a filtered result', () => {
    const original = pages(summary('task-1'))
    const updated = summary('task-1', 'completed')

    expect(updateDownloadTaskPages(original, updated, DOWNLOAD_TASKS_QUERY_KEY)?.pages[0]?.items).toEqual([updated])
    expect(
      updateDownloadTaskPages(original, updated, [...DOWNLOAD_TASKS_QUERY_KEY, 'downloading'])?.pages[0]?.items,
    ).toEqual([])
    expect(removeDownloadTaskFromPages(original, 'task-1')?.pages[0]?.items).toEqual([])
  })

  it('updates only the changed list row and its detail cache from one detail request', async () => {
    const listKey = [...DOWNLOAD_TASKS_QUERY_KEY, '', '', '']
    const detailKey = ['download-task', 'task-1']
    queryClient.setQueryData(listKey, pages(summary('task-1'), summary('task-2')))
    queryClient.setQueryData(detailKey, { id: 'task-1' })
    const updatedDetail = detail('task-1', 'uploading')
    const updated = summary('task-1', 'uploading')
    vi.mocked(getDownloadTask).mockResolvedValue(updatedDetail)
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    const reset = vi.spyOn(queryClient, 'resetQueries')

    await syncDownloadTaskChange(queryClient, {
      resourceType: 'download_task',
      resourceId: 'task-1',
      changeType: 'upsert',
      action: 'updated',
    })

    expect(queryClient.getQueryData<ReturnType<typeof pages>>(listKey)?.pages[0]?.items).toEqual([
      updated,
      summary('task-2'),
    ])
    expect(reset).not.toHaveBeenCalled()
    expect(getDownloadTask).toHaveBeenCalledWith('task-1')
    expect(queryClient.getQueryData(detailKey)).toEqual(updatedDetail)
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: ['download-task-events', 'task-1'],
      exact: true,
    })
  })

  it('removes deleted task data from every related cache', async () => {
    const listKey = [...DOWNLOAD_TASKS_QUERY_KEY, '', '', '']
    queryClient.setQueryData(listKey, pages(summary('task-1'), summary('task-2')))
    queryClient.setQueryData(['download-task', 'task-1'], { id: 'task-1' })
    queryClient.setQueryData(['download-task-events', 'task-1'], { items: [] })

    await syncDownloadTaskChange(queryClient, {
      resourceType: 'download_task',
      resourceId: 'task-1',
      changeType: 'delete',
      action: 'deleted',
    })

    expect(queryClient.getQueryData<ReturnType<typeof pages>>(listKey)?.pages[0]?.items).toEqual([summary('task-2')])
    expect(queryClient.getQueryData(['download-task', 'task-1'])).toBeUndefined()
    expect(queryClient.getQueryData(['download-task-events', 'task-1'])).toBeUndefined()
  })

  it('treats an upsert whose authoritative detail is gone as a deletion', async () => {
    const listKey = [...DOWNLOAD_TASKS_QUERY_KEY, '', '', '']
    queryClient.setQueryData(listKey, pages(summary('task-1')))
    vi.mocked(getDownloadTask).mockRejectedValue(Object.assign(new Error('not found'), { status: 404 }))

    await syncDownloadTaskChange(queryClient, {
      resourceType: 'download_task',
      resourceId: 'task-1',
      changeType: 'upsert',
      action: 'updated',
    })

    expect(queryClient.getQueryData<ReturnType<typeof pages>>(listKey)?.pages[0]?.items).toEqual([])
  })

  it('resets a matching status query when a changed task enters the filter', async () => {
    const filteredKey = [...DOWNLOAD_TASKS_QUERY_KEY, 'downloading', '', '']
    queryClient.setQueryData(filteredKey, pages(summary('task-2')))
    vi.mocked(getDownloadTask).mockResolvedValue(detail('task-1'))
    const reset = vi.spyOn(queryClient, 'resetQueries')

    await syncDownloadTaskChange(queryClient, {
      resourceType: 'download_task',
      resourceId: 'task-1',
      changeType: 'upsert',
      action: 'status_changed',
    })

    expect(reset).toHaveBeenCalledWith({ queryKey: filteredKey, exact: true })
  })

  it('does not reset a filtered page for a routine update to an unloaded task', async () => {
    const filteredKey = [...DOWNLOAD_TASKS_QUERY_KEY, '', 'movies', '']
    queryClient.setQueryData(filteredKey, pages(summary('task-2')))
    vi.mocked(getDownloadTask).mockResolvedValue(detail('task-1'))
    const reset = vi.spyOn(queryClient, 'resetQueries')

    await syncDownloadTaskChange(queryClient, {
      resourceType: 'download_task',
      resourceId: 'task-1',
      changeType: 'upsert',
      action: 'updated',
    })

    expect(reset).not.toHaveBeenCalled()
  })

  it('resets matching lists when a task is created', async () => {
    const listKey = [...DOWNLOAD_TASKS_QUERY_KEY, '', '', '']
    queryClient.setQueryData(listKey, pages(summary('task-2')))
    vi.mocked(getDownloadTask).mockResolvedValue(detail('task-1'))
    const reset = vi.spyOn(queryClient, 'resetQueries')

    await syncDownloadTaskChange(queryClient, {
      resourceType: 'download_task',
      resourceId: 'task-1',
      changeType: 'upsert',
      action: 'created',
    })

    expect(reset).toHaveBeenCalledWith({ queryKey: listKey, exact: true })
  })

  it('resets all task lists for a wildcard change', async () => {
    const reset = vi.spyOn(queryClient, 'resetQueries')

    await syncDownloadTaskChange(queryClient, {
      resourceType: 'download_task',
      resourceId: '*',
      changeType: 'upsert',
      action: null,
    })

    expect(reset).toHaveBeenCalledWith({ queryKey: DOWNLOAD_TASKS_QUERY_KEY })
  })
})

describe('applyLiveDownloadTasks [spec: download-tasks/live-progress-page]', () => {
  const live = (id: string, bytes: number, updatedAt = '2026-07-27T00:10:00.000Z') => ({
    id,
    state: 'downloading' as const,
    progress: {
      download: { bytes, totalBytes: 100, bytesPerSecond: 5 },
      upload: { bytes: 0, totalBytes: null, bytesPerSecond: 0 },
    },
    runtime: { phase: 'downloading' as const, etaSeconds: 9, torrent: { peers: 3 }, peers: [] },
    updatedAt,
  })

  it('updates the progress of the tasks on screen without touching their status', () => {
    const queryClient = new QueryClient()
    const listKey = [...DOWNLOAD_TASKS_QUERY_KEY, '', '', '']
    queryClient.setQueryData(listKey, {
      pages: [{ items: [summary('task-1', 'downloading'), summary('task-2')], nextPageToken: null }],
      pageParams: [undefined],
    })
    queryClient.setQueryData(['download-task', 'task-1'], detail('task-1', 'pausing'))

    applyLiveDownloadTasks(queryClient, [live('task-1', 60)])

    const pages = queryClient.getQueryData(listKey) as { pages: Array<{ items: DownloadTaskListItem[] }> }
    const [first, second] = pages.pages[0]?.items ?? []
    expect(first?.status.progress.download.bytes).toBe(60)
    expect(first?.status.runtime).toEqual({ phase: 'downloading', etaSeconds: 9, torrent: { peers: 3 } })
    expect(second?.status.progress.download.bytes).toBe(10)
    const task = queryClient.getQueryData(['download-task', 'task-1']) as DownloadTask
    expect(task.status.state).toBe('pausing')
    expect(task.status.progress.download.bytes).toBe(60)
    expect(task.status.runtime?.peers).toEqual([])
  })

  it('keeps a detail fetched after the progress was measured, and ignores tasks not on screen', () => {
    const queryClient = new QueryClient()
    const fresh = { ...detail('task-1'), status: { ...detail('task-1').status, updatedAt: '2026-07-27T00:20:00.000Z' } }
    queryClient.setQueryData(['download-task', 'task-1'], fresh)
    const listKey = [...DOWNLOAD_TASKS_QUERY_KEY, '', '', '']
    const list = { pages: [{ items: [summary('task-9')], nextPageToken: null }], pageParams: [undefined] }
    queryClient.setQueryData(listKey, list)

    applyLiveDownloadTasks(queryClient, [live('task-1', 60), { ...live('task-2', 1), runtime: null }])
    applyLiveDownloadTasks(queryClient, [])

    expect((queryClient.getQueryData(['download-task', 'task-1']) as DownloadTask).status.progress.download.bytes).toBe(
      10,
    )
    expect(queryClient.getQueryData(['download-task', 'task-2'])).toBeUndefined()
    expect(queryClient.getQueryData(listKey)).toBe(list)
  })

  it('clears the list runtime when the live task has none', () => {
    const queryClient = new QueryClient()
    const listKey = [...DOWNLOAD_TASKS_QUERY_KEY, '', '', '']
    queryClient.setQueryData(listKey, {
      pages: [{ items: [summary('task-1')], nextPageToken: null }],
      pageParams: [undefined],
    })
    applyLiveDownloadTasks(queryClient, [{ ...live('task-1', 70), runtime: null }])
    const pages = queryClient.getQueryData(listKey) as { pages: Array<{ items: DownloadTaskListItem[] }> }
    expect(pages.pages[0]?.items[0]?.status.runtime).toBeNull()
    expect(pages.pages[0]?.items[0]?.status.progress.download.bytes).toBe(70)
  })
})
