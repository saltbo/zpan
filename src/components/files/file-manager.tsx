import { DirType } from '@shared/constants'
import type { MediaLibrary } from '@shared/schemas'
import type { StorageObject } from '@shared/types'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import {
  getCoreRowModel,
  getSortedRowModel,
  type RowSelectionState,
  type SortingState,
  useReactTable,
} from '@tanstack/react-table'
import { ChevronDown, Clock3, FolderOpen, FolderPlus, FolderUp, FolderX, SearchX, Upload } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { LoadErrorAlert } from '@/components/errors/load-error-alert'
import { PageHeader, type PageHeaderItem } from '@/components/layout/page-header'
import { MediaMatchDialog, type MediaMatchTarget, mediaMatchTargetFor } from '@/components/media/media-match-dialog'
import { isMusicPreviewFile } from '@/components/music/music-player-model'
import { useMusicPlayer } from '@/components/music/music-player-provider'
import type { PreviewFile } from '@/components/preview/file-preview-content'
import { FilePreviewDialog } from '@/components/preview/file-preview-dialog'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { UploadDropzone, type UploadDropzoneHandle } from '@/components/upload/upload-dropzone'
import type { UploadRunnerContext } from '@/components/upload/upload-queue'
import { useSiteConfig } from '@/hooks/use-site-config'
import { useUrlText } from '@/hooks/use-url-text'
import { useWorkspaceRoleAtLeast } from '@/hooks/use-workspace-role'
import { useEntitlement } from '@/hooks/useEntitlement'
import { useInfiniteScroll } from '@/hooks/useInfiniteScroll'
import { useServerEventSubscription } from '@/hooks/useServerEvents'
import {
  copyObject,
  createBackgroundJob,
  createMediaLibrary,
  deleteMediaLibrary,
  deleteObject,
  findFolderByPath,
  getObject,
  listMediaLibraries,
  listObjectsByPath,
  scanMediaLibrary,
  updateObject,
} from '@/lib/api'
import { runSequentialOperation } from '@/lib/sequential-operation'
import { cn } from '@/lib/utils'
import { getColumns } from './columns'
import { MediaLibraryRemoveDialog } from './dialogs/media-library-remove-dialog'
import type { OperationProgressState } from './dialogs/operation-progress'
import { DndWrapper } from './dnd-wrapper'
import { FileDetailsSheet } from './file-details-sheet'
import { FileManagerDialogs, type FolderPick } from './file-manager-dialogs'
import { FilesGrid } from './files-grid'
import { FilesTable } from './files-table'
import { FilesToolbar } from './files-toolbar'
import { useConflictResolver, withConflictRetry } from './hooks/use-conflict-resolver'
import { useFileMutations } from './hooks/use-file-mutations'
import { useViewMode } from './hooks/use-view-mode'
import { resolvePreviewFile, resolveSidecarSubtitles } from './preview-file'
import { TransferSpaceDialog } from './transfer-space-dialog'
import type { BreadcrumbItem, FileActionHandlers, MediaLibraryActions } from './types'

const FILES_PAGE_SIZE = 100

const MEDIA_LIBRARY_REQUESTS: Record<'set' | 'rescan' | 'remove', (id: string) => Promise<unknown>> = {
  set: createMediaLibrary,
  rescan: scanMediaLibrary,
  remove: deleteMediaLibrary,
}

type MediaLibraryRequest = { type: keyof typeof MEDIA_LIBRARY_REQUESTS; id: string }

export interface FileManagerHeaderMeta {
  label: string
  icon?: ReactNode
}

interface FileManagerSurfaceProps {
  headerItems: PageHeaderItem[]
  headerDescription?: ReactNode
  headerMeta?: FileManagerHeaderMeta[]
  headerActions?: ReactNode
  children: ReactNode
  className?: string
}

export function FileManagerSurface({
  headerItems,
  headerDescription,
  headerMeta = [],
  headerActions,
  children,
  className,
}: FileManagerSurfaceProps) {
  return (
    <Card className={cn('gap-0 overflow-hidden py-0 shadow-none', className)}>
      <div className="space-y-3 border-b bg-card px-4 py-3">
        <PageHeader items={headerItems} actions={headerActions} />
        {(headerDescription || headerMeta.length > 0) && (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            {headerDescription && (
              <div className="max-w-3xl text-sm leading-6 text-muted-foreground">{headerDescription}</div>
            )}
            {headerMeta.length > 0 && (
              <div className="flex shrink-0 flex-wrap gap-2">
                {headerMeta.map((item) => (
                  <span
                    key={item.label}
                    className="inline-flex max-w-full items-center gap-1.5 rounded-full border bg-background px-2.5 py-1 text-xs text-muted-foreground"
                  >
                    {item.icon ?? <Clock3 className="size-3 text-primary" />}
                    <span className="truncate">{item.label}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      {children}
    </Card>
  )
}

function pathToBreadcrumb(path: string, rootName: string): BreadcrumbItem[] {
  const root: BreadcrumbItem = { id: '', name: rootName }
  if (!path) return [root]
  const segments = path.split('/').filter(Boolean)
  let accumulated = ''
  return [
    root,
    ...segments.map((name) => {
      accumulated = accumulated ? `${accumulated}/${name}` : name
      return { id: accumulated, name }
    }),
  ]
}

interface FileManagerProps {
  initialPath?: string
  filterType?: string
  // The search from the link. With onSearchChange the list shows a search field;
  // a search lists matches from every folder of the space, not only this one.
  search?: string
  onSearchChange?: (value: string) => void
  rootName?: string
  onNavigatePath?: (path: string) => void
  dataSource?: {
    queryKeyPrefix: readonly unknown[]
    resourceTypes: string[]
    list: (
      path: string,
      opts: { filterType?: string; search?: string; pageToken?: string },
    ) => Promise<{ items: StorageObject[]; nextPageToken: string | null }>
    getPreviewFile?: (item: StorageObject) => Promise<PreviewFile | null>
    download?: (item: StorageObject) => Promise<void> | void
    upload?: (file: File, ctx: UploadRunnerContext) => Promise<void>
  }
  capabilities?: {
    selection?: boolean
    dragAndDrop?: boolean
    upload?: boolean
    createFolder?: boolean
    rename?: boolean
    copy?: boolean
    move?: boolean
    transfer?: boolean
    trash?: boolean
    share?: boolean
    copyUrl?: boolean
    delete?: boolean
    archive?: boolean
    mediaLibrary?: boolean
    mediaMatch?: boolean
  }
  emptyStateLabel?: string
  getThumbnailUrl?: (item: StorageObject) => string | null
  onDeleteItems?: (ids: string[]) => void
  onCopyUrl?: (item: StorageObject, format?: 'raw' | 'markdown' | 'html' | 'bbcode') => void
  viewModeStorageKey?: string
  headerDescription?: ReactNode
  headerMeta?: FileManagerHeaderMeta[]
  headerActions?: ReactNode
}

export function FileManager({
  initialPath,
  filterType,
  search,
  onSearchChange,
  rootName,
  onNavigatePath,
  dataSource,
  capabilities,
  emptyStateLabel,
  getThumbnailUrl,
  onDeleteItems,
  onCopyUrl,
  viewModeStorageKey,
  headerDescription,
  headerMeta,
  headerActions: extraHeaderActions,
}: FileManagerProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { data: siteConfig } = useSiteConfig()
  const backgroundJobsEnabled = siteConfig?.services.archive?.enabled !== false
  const canEditWorkspace = useWorkspaceRoleAtLeast('editor')
  const entitlement = useEntitlement()
  const dropzoneRef = useRef<UploadDropzoneHandle>(null)

  const currentPath = initialPath ?? ''
  const searchQuery = onSearchChange ? (search?.trim() ?? '') : ''
  const searching = searchQuery !== ''
  const [searchText, setSearchText] = useUrlText(search ?? '', (value) => onSearchChange?.(value))
  const resourceTypes = dataSource?.resourceTypes ?? ['matter']
  useServerEventSubscription('file-manager', resourceTypes, () => {
    void queryClient.invalidateQueries({ queryKey: dataSource?.queryKeyPrefix ?? ['objects'] })
  })
  const breadcrumb = pathToBreadcrumb(currentPath, rootName ?? t('files.title'))
  const resolvedCapabilities = useMemo(
    () => ({
      selection: capabilities?.selection ?? !dataSource,
      dragAndDrop: capabilities?.dragAndDrop ?? !dataSource,
      upload: capabilities?.upload ?? !dataSource,
      createFolder: capabilities?.createFolder ?? !dataSource,
      rename: capabilities?.rename ?? !dataSource,
      copy: capabilities?.copy ?? !dataSource,
      move: capabilities?.move ?? !dataSource,
      transfer: capabilities?.transfer ?? !dataSource,
      trash: capabilities?.trash ?? !dataSource,
      share: capabilities?.share ?? !dataSource,
      copyUrl: capabilities?.copyUrl ?? false,
      delete: capabilities?.delete ?? false,
      archive: backgroundJobsEnabled && (capabilities?.archive ?? !dataSource),
      mediaLibrary: backgroundJobsEnabled && (capabilities?.mediaLibrary ?? !dataSource),
      mediaMatch: canEditWorkspace && (capabilities?.mediaMatch ?? !dataSource),
    }),
    [capabilities, dataSource, backgroundJobsEnabled, canEditWorkspace],
  )
  const mediaLibraryEntitled = entitlement.hasFeature('media_library')
  const mediaLibrariesQuery = useQuery({
    queryKey: ['media-libraries'],
    queryFn: listMediaLibraries,
    enabled: resolvedCapabilities.mediaLibrary,
  })
  useServerEventSubscription('media-libraries', ['background_job'], () => {
    void queryClient.invalidateQueries({ queryKey: ['media-libraries'] })
  })

  const [viewMode, setViewMode] = useViewMode(viewModeStorageKey)
  const [sorting, setSorting] = useState<SortingState>(() => {
    try {
      const saved = localStorage.getItem('zpan-sort')
      return saved ? JSON.parse(saved) : []
    } catch {
      return []
    }
  })

  const handleSortingChange: typeof setSorting = (updater) => {
    setSorting((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater
      localStorage.setItem('zpan-sort', JSON.stringify(next))
      return next
    })
  }
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({})

  const [renameTarget, setRenameTarget] = useState<StorageObject | null>(null)
  const [deleteTargetIds, setDeleteTargetIds] = useState<string[]>([])
  const [folderPick, setFolderPick] = useState<FolderPick | null>(null)
  const [showNewFolder, setShowNewFolder] = useState(false)
  const [shareTarget, setShareTarget] = useState<StorageObject | null>(null)
  const [transferTarget, setTransferTarget] = useState<StorageObject | null>(null)
  const [mediaMatchTarget, setMediaMatchTarget] = useState<MediaMatchTarget | null>(null)
  const [detailsTarget, setDetailsTarget] = useState<StorageObject | null>(null)
  const [mediaLibraryRemoveTarget, setMediaLibraryRemoveTarget] = useState<MediaLibrary | null>(null)
  const [previewFile, setPreviewFile] = useState<PreviewFile | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [uploadMenuOpen, setUploadMenuOpen] = useState(false)
  const uploadMenuCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const musicPlayer = useMusicPlayer()

  const listKey = [...(dataSource?.queryKeyPrefix ?? ['objects', 'active', 'path']), currentPath, filterType ?? '']
  const query = useInfiniteQuery({
    queryKey: [...listKey, searchQuery],
    queryFn: ({ pageParam }) =>
      dataSource?.list(currentPath, { filterType, search: searchQuery || undefined, pageToken: pageParam }) ??
      listObjectsByPath(currentPath, pageParam, FILES_PAGE_SIZE, {
        type: filterType,
        search: searchQuery || undefined,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextPageToken ?? undefined,
    // While the search changes, the rows on screen stay, dimmed, until the new ones
    // arrive. Opening another folder shows the loading state instead.
    placeholderData: (previous, previousQuery) =>
      previousQuery && listKey.every((part, index) => previousQuery.queryKey[index] === part) ? previous : undefined,
  })
  // The listing of a path with no folder is empty, which would read as an empty
  // folder (issue #784). Children left under a missing folder by older writes
  // still list, so the not-found state is only for a path with nothing in it.
  const folderQuery = useQuery({
    queryKey: ['objects', 'folder', currentPath],
    queryFn: () => findFolderByPath(currentPath),
    enabled: !dataSource && currentPath !== '' && !searching,
  })
  const mutations = useFileMutations(currentPath)
  const conflict = useConflictResolver()
  const items = useMemo(() => query.data?.pages.flatMap((page) => page.items) ?? [], [query.data?.pages])
  const loadMoreRef = useInfiniteScroll<HTMLDivElement>({
    hasNextPage: query.hasNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
    fetchNextPage: query.fetchNextPage,
  })
  const operationCancelRef = useRef(false)
  const [operationState, setOperationState] = useState<OperationProgressState | null>(null)
  const archiveMutation = useMutation({
    mutationFn: (
      input: { type: 'archive_compress'; matterIds: string[] } | { type: 'archive_extract'; matterId: string },
    ) => createBackgroundJob(input),
    onMutate: () => {
      queryClient.setQueryData<number>(['background-jobs', 'active-count'], (count) => (count ?? 0) + 1)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['objects'] })
      queryClient.invalidateQueries({ queryKey: ['background-jobs'] })
      toast.success(t('tasks.created'), {
        action: {
          label: t('tasks.viewTasks'),
          onClick: () => navigate({ to: '/tasks' }),
        },
      })
    },
    onError: (err) => {
      queryClient.setQueryData<number>(['background-jobs', 'active-count'], (count) => Math.max(0, (count ?? 1) - 1))
      toast.error(err.message)
    },
  })

  const mediaLibraryMutation = useMutation({
    mutationFn: ({ type, id }: MediaLibraryRequest) => MEDIA_LIBRARY_REQUESTS[type](id),
    onSuccess: (_result, { type }) => {
      queryClient.invalidateQueries({ queryKey: ['media-libraries'] })
      queryClient.invalidateQueries({ queryKey: ['background-jobs'] })
      toast.success(t(`mediaLibrary.${type}Success`))
    },
    onError: (err) => toast.error(err.message),
  })
  const mediaLibraryActions = useMemo((): MediaLibraryActions | undefined => {
    if (!resolvedCapabilities.mediaLibrary || entitlement.isLoading) return undefined
    const libraries = new Map((mediaLibrariesQuery.data ?? []).map((library) => [library.folderId, library]))
    const request = mediaLibraryMutation.mutate
    return {
      locked: !mediaLibraryEntitled,
      libraryFor: (folder) => libraries.get(folder.id),
      onSet: (folder) => request({ type: 'set', id: folder.id }),
      onRescan: (library) => request({ type: 'rescan', id: library.id }),
      onRemove: setMediaLibraryRemoveTarget,
    }
  }, [
    resolvedCapabilities.mediaLibrary,
    entitlement.isLoading,
    mediaLibraryEntitled,
    mediaLibrariesQuery.data,
    mediaLibraryMutation.mutate,
  ])

  // biome-ignore lint/correctness/useExhaustiveDependencies: clear selection when the path or search changes
  useEffect(() => {
    setRowSelection({})
  }, [currentPath, searchQuery])

  useEffect(() => {
    return () => {
      if (uploadMenuCloseTimer.current) clearTimeout(uploadMenuCloseTimer.current)
    }
  }, [])

  const navigateToPath = useCallback(
    (path: string) => {
      if (onNavigatePath) {
        onNavigatePath(path)
        return
      }
      navigate({ to: '/files', search: path ? { path } : {} })
    },
    [navigate, onNavigatePath],
  )

  const handleOpen = useCallback(
    async (item: StorageObject) => {
      // A search result can sit in any folder, so it opens from its own parent.
      const folderPath = searching ? item.parent : currentPath
      if (item.dirtype !== DirType.FILE) {
        navigateToPath(folderPath ? `${folderPath}/${item.name}` : item.name)
        return
      }
      const listFolder = async (path: string) =>
        (dataSource ? await dataSource.list(path, {}) : await listObjectsByPath(path, undefined, FILES_PAGE_SIZE)).items
      try {
        const [file, subtitles] = await Promise.all([
          resolvePreviewFile(item, dataSource?.getPreviewFile),
          (searching ? listFolder(folderPath) : Promise.resolve(items)).then((siblings) =>
            resolveSidecarSubtitles({
              video: item,
              folderPath,
              siblings,
              listFolder,
              fromDataSource: dataSource?.getPreviewFile,
            }),
          ),
        ])
        if (!file) {
          toast.error(t('common.error'))
          return
        }
        if (isMusicPreviewFile(file)) {
          musicPlayer.play(file)
          return
        }
        setPreviewFile(subtitles.length > 0 ? { ...file, subtitles } : file)
        setPreviewOpen(true)
      } catch {
        toast.error(t('common.error'))
      }
    },
    [currentPath, dataSource, items, musicPlayer, navigateToPath, searching, t],
  )

  const handleDownload = useCallback(
    async (item: StorageObject) => {
      try {
        if (dataSource?.download) {
          await dataSource.download(item)
          return
        }
        const obj = await getObject(item.id)
        if (obj.downloadUrl) window.open(obj.downloadUrl, '_blank', 'noopener,noreferrer')
      } catch {
        toast.error(t('common.error'))
      }
    },
    [dataSource, t],
  )

  const handlers: FileActionHandlers = useMemo(
    () => ({
      onOpen: handleOpen,
      onDetails: setDetailsTarget,
      onRename: resolvedCapabilities.rename ? (item) => setRenameTarget(item) : undefined,
      onTrash: resolvedCapabilities.trash ? (item) => setDeleteTargetIds([item.id]) : undefined,
      onDelete: resolvedCapabilities.delete && onDeleteItems ? (item) => onDeleteItems([item.id]) : undefined,
      onCopy: resolvedCapabilities.copy ? (item) => setFolderPick({ mode: 'copy', ids: [item.id] }) : undefined,
      onMove: resolvedCapabilities.move ? (item) => setFolderPick({ mode: 'move', ids: [item.id] }) : undefined,
      onTransfer: resolvedCapabilities.transfer ? (item) => setTransferTarget(item) : undefined,
      onDownload: handleDownload,
      onShare: resolvedCapabilities.share ? (item) => setShareTarget(item) : undefined,
      onCopyUrl: resolvedCapabilities.copyUrl && onCopyUrl ? onCopyUrl : undefined,
      onCompress: resolvedCapabilities.archive
        ? (item) => archiveMutation.mutate({ type: 'archive_compress', matterIds: [item.id] })
        : undefined,
      onExtract: resolvedCapabilities.archive
        ? (item) => archiveMutation.mutate({ type: 'archive_extract', matterId: item.id })
        : undefined,
      mediaLibrary: mediaLibraryActions,
      onMediaMatch: resolvedCapabilities.mediaMatch
        ? (item) => setMediaMatchTarget(mediaMatchTargetFor(item))
        : undefined,
    }),
    [handleOpen, handleDownload, resolvedCapabilities, onDeleteItems, onCopyUrl, archiveMutation, mediaLibraryActions],
  )

  const rootLabel = rootName ?? t('files.title')
  const columns = useMemo(
    () =>
      getColumns(handlers, t, {
        selectionEnabled: resolvedCapabilities.selection,
        locationOf: searching ? (item) => item.parent || rootLabel : undefined,
      }),
    [handlers, resolvedCapabilities.selection, t, searching, rootLabel],
  )

  const table = useReactTable({
    data: items,
    columns,
    state: { sorting, rowSelection },
    onSortingChange: handleSortingChange,
    onRowSelectionChange: setRowSelection,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    enableRowSelection: resolvedCapabilities.selection,
    getRowId: (row) => row.id,
  })

  const selectedIds = useMemo(
    () => (resolvedCapabilities.selection ? Object.keys(rowSelection).filter((k) => rowSelection[k]) : []),
    [resolvedCapabilities.selection, rowSelection],
  )

  const handleToolbarShare = useCallback(() => {
    const id = selectedIds[0]
    const item = items.find((i) => i.id === id) ?? null
    setShareTarget(item)
  }, [selectedIds, items])

  const handleBatchCompress = useCallback(() => {
    archiveMutation.mutate({ type: 'archive_compress', matterIds: selectedIds })
  }, [archiveMutation, selectedIds])

  const runFileOperation = useCallback(
    async (
      title: string,
      ids: string[],
      action: (id: string) => Promise<unknown>,
      successMessage: string,
      invalidation: () => void = mutations.invalidate,
    ) => {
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
        runItem: action,
      })

      invalidation()
      if (result.failed.length > 0) {
        setOperationState((state) => (state ? { ...state, finished: true, currentName: '' } : state))
        toast.error(t('files.operationFailedSummary', { failed: result.failed.length, total: ids.length }))
        return result
      }
      setOperationState(null)
      if (result.cancelled) {
        toast.info(t('files.operationCancelled', { completed: result.completed, total: ids.length }))
        return result
      }
      toast.success(successMessage)
      return result
    },
    [items, mutations.invalidate, t],
  )

  function requestOperationCancel() {
    operationCancelRef.current = true
    setOperationState((state) => (state ? { ...state, cancelRequested: true } : state))
  }

  function dismissOperation() {
    setOperationState(null)
    if (deleteTargetIds.length > 0) setDeleteTargetIds([])
    if (folderPick) setFolderPick(null)
    setRowSelection({})
  }

  function handleFolderPickConfirm(targetPath: string) {
    if (!folderPick) return
    conflict.reset()
    const { mode, ids } = folderPick
    const showApplyToAll = ids.length > 1
    const copyKind = (id: string) =>
      items.find((item) => item.id === id)?.dirtype === DirType.FILE ? ('file' as const) : ('folder' as const)
    // A copy's server default auto-renames on a clash; asking first offers keep both or replace, as a move does.
    const run =
      mode === 'copy'
        ? (id: string) =>
            withConflictRetry(
              conflict.prompt,
              copyKind(id),
              (strategy) => copyObject(id, targetPath, strategy ?? 'fail'),
              {
                showApplyToAll,
              },
            )
        : (id: string) =>
            withConflictRetry(
              conflict.prompt,
              'file',
              (strategy) => updateObject(id, { parent: targetPath, onConflict: strategy }),
              { showApplyToAll },
            )
    runFileOperation(
      t(mode === 'copy' ? 'files.copyTo' : 'files.moveTo'),
      ids,
      run,
      t(mode === 'copy' ? 'files.copySuccess' : 'files.moveSuccess'),
    )
      .then(() => {
        setFolderPick(null)
        setRowSelection({})
      })
      .catch((err) => toast.error(err.message))
  }

  function handleDndDrop(fileIds: string[], targetFolderId: string) {
    conflict.reset()
    runFileOperation(
      t('files.moveTo'),
      fileIds,
      async (id) => {
        await withConflictRetry(conflict.prompt, 'file', (strategy) =>
          updateObject(id, { parent: targetFolderId, onConflict: strategy }),
        )
      },
      t('files.moveSuccess'),
    ).catch((err) => toast.error(err.message))
  }

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (!resolvedCapabilities.selection) return
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      if (e.key === 'Delete' && selectedIds.length > 0) setDeleteTargetIds(selectedIds)
      if (e.key === 'a' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        table.toggleAllPageRowsSelected(true)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [resolvedCapabilities.selection, selectedIds, table])

  if (query.isLoading || (folderQuery.isLoading && !searching)) {
    return (
      <div className="flex items-center justify-center py-20 text-muted-foreground">
        <p>{t('common.loading')}</p>
      </div>
    )
  }

  const headerItems: PageHeaderItem[] = breadcrumb.map((item, idx) => {
    const isRoot = idx === 0
    const isLast = idx === breadcrumb.length - 1
    return {
      label: item.name,
      icon: isRoot ? <FolderOpen className="size-4 text-muted-foreground" /> : undefined,
      onClick: !isLast ? () => navigateToPath(item.id) : undefined,
    }
  })

  const openUploadMenu = () => {
    if (uploadMenuCloseTimer.current) clearTimeout(uploadMenuCloseTimer.current)
    setUploadMenuOpen(true)
  }

  const scheduleUploadMenuClose = () => {
    if (uploadMenuCloseTimer.current) clearTimeout(uploadMenuCloseTimer.current)
    uploadMenuCloseTimer.current = setTimeout(() => setUploadMenuOpen(false), 180)
  }

  const handleUploadMenuOpenChange = (open: boolean) => {
    if (open) setUploadMenuOpen(true)
  }

  const handleUploadFile = () => {
    setUploadMenuOpen(false)
    dropzoneRef.current?.openFileDialog()
  }

  const handleUploadFolder = () => {
    setUploadMenuOpen(false)
    dropzoneRef.current?.openDirectoryDialog()
  }

  const folderMissing = !searching && folderQuery.data === null && items.length === 0
  const canCreateFolder = resolvedCapabilities.createFolder && !folderMissing
  const canUpload = resolvedCapabilities.upload && !folderMissing

  const fileActions =
    canCreateFolder || canUpload || extraHeaderActions ? (
      <>
        {extraHeaderActions}
        {canCreateFolder && (
          <Button variant="outline" size="sm" onClick={() => setShowNewFolder(true)}>
            <FolderPlus />
            <span className="sr-only sm:not-sr-only">{t('files.newFolder')}</span>
          </Button>
        )}
        {canUpload && (
          <DropdownMenu modal={false} open={!dataSource && uploadMenuOpen} onOpenChange={handleUploadMenuOpenChange}>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                onPointerEnter={openUploadMenu}
                onPointerLeave={scheduleUploadMenuClose}
                onClick={handleUploadFile}
              >
                <Upload />
                <span className="sr-only sm:not-sr-only">{t('files.upload')}</span>
                {!dataSource && <ChevronDown className="size-3.5" />}
              </Button>
            </DropdownMenuTrigger>
            {!dataSource && (
              <DropdownMenuContent
                align="end"
                onPointerEnter={openUploadMenu}
                onPointerLeave={scheduleUploadMenuClose}
                onCloseAutoFocus={(event) => event.preventDefault()}
              >
                <DropdownMenuItem onSelect={handleUploadFile}>
                  <Upload />
                  {t('files.upload')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={handleUploadFolder}>
                  <FolderUp />
                  {t('files.uploadFolder')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            )}
          </DropdownMenu>
        )}
      </>
    ) : null

  const listFailed = query.isError && !query.data

  const content = (
    <div className="space-y-4">
      <FileManagerSurface
        headerItems={headerItems}
        headerDescription={headerDescription}
        headerMeta={headerMeta}
        headerActions={fileActions}
      >
        <FilesToolbar
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          search={onSearchChange ? { value: searchText, onChange: setSearchText, active: searching } : undefined}
          selectedCount={selectedIds.length}
          totalItems={listFailed ? undefined : items.length}
          onBatchTrash={resolvedCapabilities.trash ? () => setDeleteTargetIds(selectedIds) : undefined}
          onBatchMove={resolvedCapabilities.move ? () => setFolderPick({ mode: 'move', ids: selectedIds }) : undefined}
          onBatchCopy={resolvedCapabilities.copy ? () => setFolderPick({ mode: 'copy', ids: selectedIds }) : undefined}
          onBatchCompress={resolvedCapabilities.archive ? handleBatchCompress : undefined}
          onClearSelection={resolvedCapabilities.selection ? () => setRowSelection({}) : undefined}
          onShare={resolvedCapabilities.share ? handleToolbarShare : undefined}
        />

        {listFailed ? (
          <div className="p-4">
            <LoadErrorAlert error={query.error} onRetry={() => query.refetch()} retrying={query.isFetching} />
          </div>
        ) : folderMissing ? (
          <div className="flex flex-col items-center justify-center gap-3 py-20 text-center text-muted-foreground">
            <FolderX className="h-16 w-16" />
            <p className="font-medium text-foreground">{t('files.folderNotFound.title')}</p>
            <p className="text-sm">{t('files.folderNotFound.description')}</p>
            <Button variant="outline" size="sm" onClick={() => navigateToPath('')}>
              {t('files.folderNotFound.back', { name: rootName ?? t('files.title') })}
            </Button>
          </div>
        ) : items.length === 0 && searching ? (
          <div className="flex flex-col items-center justify-center gap-2 px-4 py-20 text-center text-muted-foreground">
            <SearchX className="h-16 w-16" />
            <p className="text-sm font-medium break-all text-foreground">
              {t('files.noMatchTitle', { query: searchQuery })}
            </p>
            <p className="max-w-sm text-sm">{t('files.noMatchHint')}</p>
            <Button variant="outline" size="sm" className="mt-2" onClick={() => setSearchText('')}>
              {t('files.clearSearch')}
            </Button>
          </div>
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-4 py-20 text-muted-foreground">
            <FolderOpen className="h-16 w-16" />
            <p className="text-sm">{emptyStateLabel ?? t('files.emptyState')}</p>
          </div>
        ) : viewMode === 'list' ? (
          <div aria-busy={query.isPlaceholderData} className={cn(query.isPlaceholderData && 'opacity-50')}>
            <FilesTable
              table={table}
              handlers={handlers}
              selectedIds={selectedIds}
              dragAndDropEnabled={resolvedCapabilities.dragAndDrop}
              selectionEnabled={resolvedCapabilities.selection}
            />
          </div>
        ) : (
          <div aria-busy={query.isPlaceholderData} className={cn('p-4', query.isPlaceholderData && 'opacity-50')}>
            <FilesGrid
              table={table}
              handlers={handlers}
              selectedIds={selectedIds}
              dragAndDropEnabled={resolvedCapabilities.dragAndDrop}
              selectionEnabled={resolvedCapabilities.selection}
              getThumbnailUrl={getThumbnailUrl}
              locationOf={searching ? (item) => item.parent || rootLabel : undefined}
            />
          </div>
        )}
        {query.isFetchNextPageError ? (
          <div className="p-4">
            <LoadErrorAlert
              error={query.error}
              onRetry={() => query.fetchNextPage()}
              retrying={query.isFetchingNextPage}
            />
          </div>
        ) : (
          query.hasNextPage && (
            <div ref={loadMoreRef} className="py-3 text-center text-sm text-muted-foreground">
              {query.isFetchingNextPage ? t('common.loading') : ''}
            </div>
          )
        )}
      </FileManagerSurface>

      {resolvedCapabilities.rename ||
      resolvedCapabilities.createFolder ||
      resolvedCapabilities.trash ||
      resolvedCapabilities.move ||
      resolvedCapabilities.copy ||
      resolvedCapabilities.share ? (
        <FileManagerDialogs
          renameTarget={renameTarget}
          onRenameClose={() => setRenameTarget(null)}
          onRenameConfirm={(name) => {
            if (!renameTarget) return
            const kind = renameTarget.dirtype === DirType.FILE ? 'file' : 'folder'
            conflict.reset()
            withConflictRetry(conflict.prompt, kind, (strategy) =>
              mutations.renameMutation.mutateAsync({ id: renameTarget.id, name, onConflict: strategy }),
            )
              .then(() => setRenameTarget(null))
              .catch((err) => toast.error(err.message))
          }}
          renamePending={mutations.renameMutation.isPending}
          showNewFolder={showNewFolder}
          onNewFolderClose={() => setShowNewFolder(false)}
          onNewFolderConfirm={(name) => {
            conflict.reset()
            withConflictRetry(conflict.prompt, 'folder', (strategy) =>
              mutations.createFolderMutation.mutateAsync({ name, onConflict: strategy }),
            )
              .then(() => setShowNewFolder(false))
              .catch((err) => toast.error(err.message))
          }}
          newFolderPending={mutations.createFolderMutation.isPending}
          deleteTargetIds={deleteTargetIds}
          operation={operationState}
          onOperationCancel={requestOperationCancel}
          onOperationDismiss={dismissOperation}
          onDeleteClose={() => setDeleteTargetIds([])}
          onDeleteConfirm={() => {
            const ids = [...deleteTargetIds]
            runFileOperation(t('files.moveToTrash'), ids, (id) => deleteObject(id), t('files.trashSuccess'))
              .then(() => {
                setDeleteTargetIds([])
                setRowSelection({})
              })
              .catch((err) => toast.error(err.message))
          }}
          deletePending={!!operationState}
          folderPick={folderPick}
          onFolderPickClose={() => setFolderPick(null)}
          onFolderPickConfirm={handleFolderPickConfirm}
          folderPickPending={!!operationState}
          shareTarget={shareTarget}
          onShareClose={() => setShareTarget(null)}
          conflictDialogState={conflict.dialogState}
        />
      ) : null}

      <MediaMatchDialog target={mediaMatchTarget} onOpenChange={(open) => !open && setMediaMatchTarget(null)} />
      <TransferSpaceDialog
        item={transferTarget}
        onOpenChange={(open) => {
          if (!open) setTransferTarget(null)
        }}
        onCompleted={() => mutations.invalidate()}
      />

      <FilePreviewDialog file={previewFile} open={previewOpen} onOpenChange={setPreviewOpen} />
      <FileDetailsSheet
        item={detailsTarget}
        mediaLibrary={mediaLibraryActions}
        onOpenChange={(open) => {
          if (!open) setDetailsTarget(null)
        }}
      />
      <MediaLibraryRemoveDialog
        library={mediaLibraryRemoveTarget}
        isPending={mediaLibraryMutation.isPending}
        onCancel={() => setMediaLibraryRemoveTarget(null)}
        onConfirm={(library) =>
          mediaLibraryMutation.mutate(
            { type: 'remove', id: library.id },
            { onSettled: () => setMediaLibraryRemoveTarget(null) },
          )
        }
      />
    </div>
  )

  if (folderMissing || (!resolvedCapabilities.upload && !resolvedCapabilities.dragAndDrop)) {
    return content
  }

  return (
    <UploadDropzone
      ref={dropzoneRef}
      parent={currentPath}
      onUploadComplete={dataSource?.upload ? () => query.refetch() : () => mutations.invalidate()}
      uploadFn={dataSource?.upload ? (file, ctx) => dataSource.upload!(file, ctx) : undefined}
      conflictPrompt={dataSource?.upload ? undefined : conflict.prompt}
      onConflictBatchStart={dataSource?.upload ? undefined : conflict.reset}
    >
      {resolvedCapabilities.dragAndDrop ? <DndWrapper onDrop={handleDndDrop}>{content}</DndWrapper> : content}
    </UploadDropzone>
  )
}
