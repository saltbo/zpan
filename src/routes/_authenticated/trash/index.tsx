import type { StorageObject } from '@shared/types'
import { keepPreviousData, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, useNavigate, useSearch } from '@tanstack/react-router'
import { Search, SearchX, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { z } from 'zod'
import { LoadErrorAlert } from '@/components/errors/load-error-alert'
import { NameConflictDialog } from '@/components/files/dialogs/name-conflict-dialog'
import { OperationProgress, type OperationProgressState } from '@/components/files/dialogs/operation-progress'
import { useConflictResolver, withConflictRetry } from '@/components/files/hooks/use-conflict-resolver'
import { PageHeader } from '@/components/layout/page-header'
import { TrashList } from '@/components/trash/trash-list'
import { TrashToolbar } from '@/components/trash/trash-toolbar'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useUrlText } from '@/hooks/use-url-text'
import { useInfiniteScroll } from '@/hooks/useInfiniteScroll'
import { useServerEventSubscription } from '@/hooks/useServerEvents'
import { listTrash, purgeTrashObject, restoreObject } from '@/lib/api'
import { textParam } from '@/lib/list-search'
import { runSequentialOperation } from '@/lib/sequential-operation'
import { outermostTrashEntryIds } from '@/lib/trash-purge'
import { cn } from '@/lib/utils'

export const trashSearchSchema = z.object({ q: textParam })

export const Route = createFileRoute('/_authenticated/trash/')({
  validateSearch: trashSearchSchema,
  component: TrashPage,
})

const QUERY_KEY = ['objects', 'trashed']
const PAGE_SIZE = 20

export function TrashPage() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const search = useSearch({ from: '/_authenticated/trash/' }).q?.trim() ?? ''
  const [searchText, setSearchText] = useUrlText(search, (q) =>
    navigate({ to: '/trash', search: { q: q || undefined }, replace: true }),
  )
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [confirmDialog, setConfirmDialog] = useState<'delete' | 'empty' | null>(null)
  const [pendingDeleteIds, setPendingDeleteIds] = useState<string[]>([])
  const operationCancelRef = useRef(false)
  const [operationState, setOperationState] = useState<OperationProgressState | null>(null)
  const conflict = useConflictResolver()

  useServerEventSubscription('trash-page', ['matter'], () => {
    queryClient.invalidateQueries({ queryKey: QUERY_KEY })
  })

  const trashQuery = useInfiniteQuery({
    queryKey: [...QUERY_KEY, PAGE_SIZE, search],
    queryFn: ({ pageParam }) => listTrash({ pageToken: pageParam, pageSize: PAGE_SIZE, search }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextPageToken ?? undefined,
    placeholderData: keepPreviousData,
  })
  const loadMoreRef = useInfiniteScroll<HTMLDivElement>({
    hasNextPage: trashQuery.hasNextPage,
    isFetchingNextPage: trashQuery.isFetchingNextPage,
    fetchNextPage: trashQuery.fetchNextPage,
  })

  async function runTrashPageOperation(
    title: string,
    ids: string[],
    runItem: (id: string) => Promise<unknown>,
  ): Promise<void> {
    operationCancelRef.current = false
    const namesById = new Map(items.map((item) => [item.id, item.name]))
    setOperationState({
      title,
      total: ids.length,
      completed: 0,
      currentName: '',
      cancelRequested: false,
      finished: false,
      failures: [],
    })

    const result = await runSequentialOperation({
      items: ids,
      shouldCancel: () => operationCancelRef.current,
      onItemStart: (id) => {
        setOperationState((state) => (state ? { ...state, currentName: namesById.get(id) ?? id } : state))
      },
      onItemComplete: (_id, index) => {
        setOperationState((state) => (state ? { ...state, completed: index + 1 } : state))
      },
      onItemFailure: (id, error, index) => {
        setOperationState((state) =>
          state
            ? {
                ...state,
                completed: index + 1,
                failures: [
                  ...state.failures,
                  { name: namesById.get(id) ?? id, message: error.message || t('common.error') },
                ],
              }
            : state,
        )
      },
      runItem,
    })

    if (result.failed.length > 0) {
      setOperationState((state) => (state ? { ...state, finished: true, currentName: '' } : state))
      throw new Error(t('files.operationFailedSummary', { failed: result.failed.length, total: ids.length }))
    }
    setOperationState(null)
    if (result.cancelled) {
      toast.info(t('files.operationCancelled', { completed: result.completed, total: ids.length }))
    }
  }

  function requestOperationCancel() {
    operationCancelRef.current = true
    setOperationState((state) => (state ? { ...state, cancelRequested: true } : state))
  }

  function dismissOperation() {
    setOperationState(null)
    setConfirmDialog(null)
    setPendingDeleteIds([])
    setSelectedIds(new Set())
  }

  async function runRestore(ids: string[]) {
    conflict.reset()
    const showApplyToAll = ids.length > 1
    await runTrashPageOperation(t('trash.restore'), ids, async (id) => {
      const restored = await withConflictRetry(conflict.prompt, 'file', (strategy) => restoreObject(id, strategy), {
        showApplyToAll,
      })
      if (!restored) operationCancelRef.current = true
    })
  }

  const restoreMutation = useMutation({
    mutationFn: runRestore,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      setSelectedIds(new Set())
      toast.success(t('trash.restoreSuccess'))
    },
    onError: (err) => {
      toast.error(err.message)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: async (ids: string[]) => {
      const selected = new Set(ids)
      const targets = outermostTrashEntryIds(items.filter((item) => selected.has(item.id)))
      await runTrashPageOperation(t('trash.deletePermanently'), targets, (id) => purgeTrashObject(id))
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      queryClient.invalidateQueries({ queryKey: ['user', 'quota'] })
      setSelectedIds(new Set())
      setConfirmDialog(null)
      setPendingDeleteIds([])
      toast.success(t('trash.deleteSuccess'))
    },
    onError: (err) => {
      toast.error(err.message)
    },
  })

  const emptyTrashMutation = useMutation({
    // Trash lists roots only, so emptying = looping DELETE over every root (each
    // does the recursive subtree purge backend-side). Paginate to collect them all.
    mutationFn: async () => {
      const entries: StorageObject[] = []
      let pageToken: string | undefined
      do {
        const res = await listTrash({ pageToken, pageSize: 100 })
        entries.push(...res.items)
        pageToken = res.nextPageToken ?? undefined
      } while (pageToken)
      await runTrashPageOperation(t('trash.empty'), outermostTrashEntryIds(entries), (id) => purgeTrashObject(id))
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      queryClient.invalidateQueries({ queryKey: ['user', 'quota'] })
      setSelectedIds(new Set())
      setConfirmDialog(null)
      toast.success(t('trash.emptySuccess'))
    },
    onError: (err) => {
      toast.error(err.message)
    },
  })

  const items = trashQuery.data?.pages.flatMap((page) => page.items) ?? []

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new search starts a new selection
  useEffect(() => {
    setSelectedIds(new Set())
  }, [search])

  function handleToggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function handleToggleSelectAll() {
    if (selectedIds.size === items.length) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(items.map((item) => item.id)))
    }
  }

  function handleDeleteSelected() {
    setPendingDeleteIds([...selectedIds])
    setConfirmDialog('delete')
  }

  function handleDeleteSingle(id: string) {
    setPendingDeleteIds([id])
    setConfirmDialog('delete')
  }

  if (trashQuery.isLoading) {
    return (
      <div className="flex items-center justify-center py-20 text-muted-foreground">
        <p>{t('common.loading')}</p>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <PageHeader
        items={[
          {
            label: t('trash.title'),
            icon: <Trash2 className="size-4 text-muted-foreground" />,
          },
        ]}
        actions={
          <Button
            variant="destructive"
            size="sm"
            onClick={() => setConfirmDialog('empty')}
            disabled={(items.length === 0 && !search) || emptyTrashMutation.isPending}
          >
            <Trash2 />
            <span className="sr-only sm:not-sr-only">{t('trash.empty')}</span>
          </Button>
        }
      />

      <div className="relative max-w-sm">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search"
          value={searchText}
          onChange={(event) => setSearchText(event.target.value)}
          placeholder={t('trash.searchPlaceholder')}
          aria-label={t('trash.search')}
          className="h-9 pl-8"
        />
      </div>

      <TrashToolbar
        selectedCount={selectedIds.size}
        onRestore={() => restoreMutation.mutate([...selectedIds])}
        onDeletePermanently={handleDeleteSelected}
        isRestoring={restoreMutation.isPending}
        isDeleting={deleteMutation.isPending}
      />

      {trashQuery.isError && !trashQuery.data ? (
        <LoadErrorAlert
          error={trashQuery.error}
          onRetry={() => trashQuery.refetch()}
          retrying={trashQuery.isFetching}
        />
      ) : items.length === 0 && search ? (
        <div className="flex flex-col items-center justify-center gap-2 px-4 py-20 text-center text-muted-foreground">
          <SearchX className="h-16 w-16" />
          <p className="text-sm font-medium break-all text-foreground">{t('trash.noMatchTitle', { query: search })}</p>
          <p className="max-w-sm text-sm">{t('trash.noMatchHint')}</p>
          <Button variant="outline" size="sm" className="mt-2" onClick={() => setSearchText('')}>
            {t('files.clearSearch')}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-4 py-20 text-muted-foreground">
          <Trash2 className="h-16 w-16" />
          <p className="text-sm">{t('trash.placeholder')}</p>
        </div>
      ) : (
        <>
          <div
            aria-busy={trashQuery.isPlaceholderData}
            className={cn('transition-opacity', trashQuery.isPlaceholderData && 'opacity-50')}
          >
            <TrashList
              items={items}
              selectedIds={selectedIds}
              onToggleSelect={handleToggleSelect}
              onToggleSelectAll={handleToggleSelectAll}
              onRestore={(id) => restoreMutation.mutate([id])}
              onDeletePermanently={handleDeleteSingle}
            />
          </div>

          {trashQuery.isFetchNextPageError ? (
            <LoadErrorAlert
              error={trashQuery.error}
              onRetry={() => trashQuery.fetchNextPage()}
              retrying={trashQuery.isFetchingNextPage}
            />
          ) : (
            trashQuery.hasNextPage && (
              <div ref={loadMoreRef} className="py-3 text-center text-sm text-muted-foreground">
                {trashQuery.isFetchingNextPage ? t('common.loading') : ''}
              </div>
            )
          )}
        </>
      )}

      <Dialog
        open={confirmDialog === 'delete'}
        onOpenChange={(open) => {
          if (!open && operationState) {
            requestOperationCancel()
            return
          }
          if (!open) setConfirmDialog(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('trash.deleteTitle')}</DialogTitle>
            {!operationState && (
              <DialogDescription>{t('trash.confirmDelete', { count: pendingDeleteIds.length })}</DialogDescription>
            )}
          </DialogHeader>
          {operationState ? (
            <OperationProgress
              operation={operationState}
              onCancel={requestOperationCancel}
              onClose={dismissOperation}
            />
          ) : (
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmDialog(null)}>
                {t('common.cancel')}
              </Button>
              <Button
                variant="destructive"
                onClick={() => deleteMutation.mutate(pendingDeleteIds)}
                disabled={deleteMutation.isPending}
              >
                {deleteMutation.isPending ? t('common.loading') : t('trash.deletePermanently')}
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={!!operationState && confirmDialog !== 'delete'}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{operationState?.title}</DialogTitle>
          </DialogHeader>
          {operationState && (
            <OperationProgress
              operation={operationState}
              onCancel={requestOperationCancel}
              onClose={dismissOperation}
            />
          )}
        </DialogContent>
      </Dialog>

      <NameConflictDialog {...conflict.dialogState} />

      <Dialog open={confirmDialog === 'empty'} onOpenChange={(open) => !open && setConfirmDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('trash.emptyTitle')}</DialogTitle>
            <DialogDescription>{t('trash.confirmEmpty')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDialog(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={() => emptyTrashMutation.mutate()}
              disabled={emptyTrashMutation.isPending}
            >
              {emptyTrashMutation.isPending ? t('common.loading') : t('trash.empty')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
