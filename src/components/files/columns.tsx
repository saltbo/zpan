import { DirType } from '@shared/constants'
import type { StorageObject } from '@shared/types'
import type { ColumnDef, Row } from '@tanstack/react-table'
import { Checkbox } from '@/components/ui/checkbox'
import { formatDate, formatSize } from '@/lib/format'
import { FileIcon } from './file-icon'
import { FileRowActions } from './file-row-actions'
import { ObjectCreatorAvatar } from './object-creator'
import type { FileActionHandlers } from './types'

function foldersFirstSort(rowA: Row<StorageObject>, rowB: Row<StorageObject>): number {
  const aIsFolder = rowA.original.dirtype !== DirType.FILE
  const bIsFolder = rowB.original.dirtype !== DirType.FILE
  if (aIsFolder !== bIsFolder) return aIsFolder ? -1 : 1
  return 0
}

interface ColumnOptions {
  selectionEnabled?: boolean
  // Set while searching: the folder each result is in, shown under its name.
  locationOf?: (item: StorageObject) => string
}

export function getColumns(
  handlers: FileActionHandlers,
  t: (key: string) => string,
  { selectionEnabled = true, locationOf }: ColumnOptions = {},
): ColumnDef<StorageObject>[] {
  const columns: ColumnDef<StorageObject>[] = [
    ...(selectionEnabled
      ? [
          {
            id: 'select',
            header: ({ table }) => (
              <Checkbox
                checked={table.getIsAllPageRowsSelected()}
                onCheckedChange={(v) => table.toggleAllPageRowsSelected(!!v)}
              />
            ),
            cell: ({ row }) => (
              <Checkbox
                checked={row.getIsSelected()}
                onCheckedChange={(v) => row.toggleSelected(!!v)}
                onClick={(e) => e.stopPropagation()}
              />
            ),
            size: 40,
            meta: { className: 'pl-4 pr-0' },
            enableSorting: false,
          } satisfies ColumnDef<StorageObject>,
        ]
      : []),
    {
      accessorKey: 'name',
      header: t('files.colName'),
      cell: ({ row }) => (
        <button
          type="button"
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 border-none bg-transparent p-0"
          onClick={() => handlers.onOpen(row.original)}
        >
          <FileIcon item={row.original} />
          {locationOf ? (
            <span className="flex min-w-0 flex-col items-start text-left">
              <span className="max-w-full truncate font-medium">{row.original.name}</span>
              <span className="max-w-full truncate text-xs text-muted-foreground" title={locationOf(row.original)}>
                {locationOf(row.original)}
              </span>
            </span>
          ) : (
            <span className="truncate font-medium">{row.original.name}</span>
          )}
        </button>
      ),
      sortingFn: (rowA, rowB, columnId) => {
        const folderOrder = foldersFirstSort(rowA, rowB)
        if (folderOrder !== 0) return folderOrder
        return rowA.getValue<string>(columnId).localeCompare(rowB.getValue<string>(columnId))
      },
      meta: { flex: true },
    },
    {
      accessorKey: 'size',
      header: t('files.colSize'),
      cell: ({ row }) => (row.original.dirtype !== DirType.FILE ? '—' : formatSize(row.original.size)),
      sortingFn: (rowA, rowB, columnId) => {
        const folderOrder = foldersFirstSort(rowA, rowB)
        if (folderOrder !== 0) return folderOrder
        return (rowA.getValue<number>(columnId) ?? 0) - (rowB.getValue<number>(columnId) ?? 0)
      },
      size: 96,
      meta: { className: 'hidden sm:table-cell' },
    },
    {
      accessorKey: 'updatedAt',
      header: t('files.colModified'),
      cell: ({ getValue }) => formatDate(getValue<string>()),
      sortingFn: (rowA, rowB, columnId) => {
        const folderOrder = foldersFirstSort(rowA, rowB)
        if (folderOrder !== 0) return folderOrder
        return new Date(rowA.getValue<string>(columnId)).getTime() - new Date(rowB.getValue<string>(columnId)).getTime()
      },
      size: 128,
      meta: { className: 'hidden truncate md:table-cell' },
    },
    {
      id: 'createdBy',
      header: t('files.colCreatedBy'),
      cell: ({ row }) => <ObjectCreatorAvatar item={row.original} />,
      size: 64,
      meta: { className: 'hidden text-center lg:table-cell' },
      enableSorting: false,
    },
  ]

  columns.push({
    id: 'actions',
    cell: ({ row }) => <FileRowActions item={row.original} handlers={handlers} />,
    size: 48,
    enableSorting: false,
    meta: { className: 'pr-2 text-right' },
  })

  return columns
}
