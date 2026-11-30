import { Archive, Copy, Download, FolderInput, LayoutGrid, List, Search, Share2, Trash2, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import type { ViewMode } from './hooks/use-view-mode'

interface FilesToolbarProps {
  viewMode: ViewMode
  onViewModeChange: (mode: ViewMode) => void
  // The search field, when the list offers one. `active` is set once a search applies.
  search?: { value: string; onChange: (value: string) => void; active: boolean }
  selectedCount: number
  // Undefined while the list has failed to load, so no count is claimed.
  totalItems?: number
  onBatchTrash?: () => void
  onBatchMove?: () => void
  onBatchCopy?: () => void
  onBatchDownload?: () => void
  onBatchCompress?: () => void
  onClearSelection?: () => void
  onShare?: () => void
}

export function FilesToolbar({
  viewMode,
  onViewModeChange,
  search,
  selectedCount,
  totalItems,
  onBatchTrash,
  onBatchMove,
  onBatchCopy,
  onBatchDownload,
  onBatchCompress,
  onClearSelection,
  onShare,
}: FilesToolbarProps) {
  const { t } = useTranslation()
  const selectionActive =
    selectedCount > 0 && !!(onBatchMove || onBatchCopy || onBatchTrash || onBatchCompress || onClearSelection)

  if (selectionActive) {
    return (
      <div data-testid="files-toolbar-selection" className="flex items-center gap-2 border-b bg-primary/5 px-4 py-2">
        <span className="text-sm font-medium">{t('files.selectedCount', { count: selectedCount })}</span>
        <div className="mx-1 h-5 w-px bg-border" />
        {onBatchMove && (
          <Button variant="outline" size="icon-sm" onClick={onBatchMove} title={t('files.moveTo')}>
            <FolderInput />
          </Button>
        )}
        {onBatchCopy && (
          <Button variant="outline" size="icon-sm" onClick={onBatchCopy} title={t('files.copy')}>
            <Copy />
          </Button>
        )}
        {onBatchDownload && (
          <Button variant="outline" size="icon-sm" onClick={onBatchDownload} title={t('files.download')}>
            <Download />
          </Button>
        )}
        {onBatchCompress && (
          <Button variant="outline" size="icon-sm" onClick={onBatchCompress} title={t('files.compress')}>
            <Archive />
          </Button>
        )}
        {selectedCount === 1 && onShare && (
          <Button variant="outline" size="icon-sm" onClick={onShare} title={t('files.share')}>
            <Share2 />
          </Button>
        )}
        {onBatchTrash && (
          <Button variant="outline" size="icon-sm" onClick={onBatchTrash} title={t('files.moveToTrash')}>
            <Trash2 className="text-destructive" />
          </Button>
        )}
        <div className="ml-auto flex items-center">
          {onClearSelection && (
            <Button variant="ghost" size="icon-sm" onClick={onClearSelection} title={t('common.cancel')}>
              <X />
            </Button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div
      data-testid="files-toolbar"
      className="flex items-center justify-between gap-2 border-b bg-background px-4 py-2"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {search && (
          <div className="relative w-full max-w-xs min-w-0">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={search.value}
              onChange={(event) => search.onChange(event.target.value)}
              placeholder={t('files.searchPlaceholder')}
              aria-label={t('files.search')}
              className="h-8 pl-8"
            />
          </div>
        )}
        <span className="shrink-0 text-sm text-muted-foreground">
          {totalItems !== undefined &&
            (search?.active ? t('files.searchCount', { count: totalItems }) : t('files.count', { count: totalItems }))}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={viewMode}
          onValueChange={(v) => v && onViewModeChange(v as ViewMode)}
          className="hidden sm:flex"
        >
          <ToggleGroupItem value="list" aria-label={t('files.listView')}>
            <List className="h-4 w-4" />
          </ToggleGroupItem>
          <ToggleGroupItem value="grid" aria-label={t('files.gridView')}>
            <LayoutGrid className="h-4 w-4" />
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
    </div>
  )
}
