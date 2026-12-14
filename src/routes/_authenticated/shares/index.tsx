import { keepPreviousData, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, useNavigate, useSearch } from '@tanstack/react-router'
import { ChevronDown, ClipboardCopy, FileIcon, FolderIcon, Globe2, Lock, Share2, XCircle } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { LoadErrorAlert } from '@/components/errors/load-error-alert'
import { PageHeader } from '@/components/layout/page-header'
import { RevokeConfirmDialog } from '@/components/shares/revoke-confirm-dialog'
import { ShareDetailPanel } from '@/components/shares/share-detail-panel'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useClipboard } from '@/hooks/use-clipboard'
import { useInfiniteScroll } from '@/hooks/useInfiniteScroll'
import { useServerEventSubscription } from '@/hooks/useServerEvents'
import { listReceivedShares, listShares, revokeShare, type ShareListItem, setSharePrivacy } from '@/lib/api'
import { cn } from '@/lib/utils'
import { computeDisplayStatus, type ShareDisplayStatus } from './-share-status'

export const Route = createFileRoute('/_authenticated/shares/')({
  validateSearch: (search: Record<string, unknown>) => ({
    status: (search.status as StatusFilter) ?? 'all',
    box: (search.box as ShareBox) ?? 'sent',
  }),
  component: SharesPage,
})

type StatusFilter = 'all' | ShareDisplayStatus
type ShareBox = 'sent' | 'received'

const PAGE_SIZE = 20

function getBackendStatus(filter: StatusFilter): 'active' | 'revoked' | undefined {
  if (filter === 'active' || filter === 'expired' || filter === 'exhausted') return 'active'
  if (filter === 'revoked') return 'revoked'
  return undefined
}

function canChangePrivacy(share: ShareListItem): boolean {
  return share.kind === 'landing' && share.recipientCount === 0 && share.status !== 'revoked'
}

export function SharesPage() {
  const { t } = useTranslation()
  const { copy } = useClipboard()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { status: statusFilter, box } = useSearch({ from: '/_authenticated/shares/' })

  const [detailShare, setDetailShare] = useState<ShareListItem | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<ShareListItem | null>(null)

  const backendStatus = getBackendStatus(statusFilter)

  useServerEventSubscription('shares-page', ['share', 'matter', 'notification'], () => {
    queryClient.invalidateQueries({ queryKey: ['shares'] })
  })

  const sharesQuery = useInfiniteQuery({
    queryKey: ['shares', box, PAGE_SIZE, statusFilter],
    queryFn: async ({ pageParam }) => {
      if (box === 'received') return listReceivedShares(pageParam, PAGE_SIZE)
      const page = await listShares(pageParam, PAGE_SIZE, backendStatus)
      if (statusFilter === 'all' || statusFilter === 'revoked') return page
      return { ...page, items: page.items.filter((s) => computeDisplayStatus(s) === statusFilter) }
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextPageToken ?? undefined,
    // Keep the previous view's rows on screen while the next one loads, so the
    // page layout and the filter the user just picked stay in place.
    placeholderData: keepPreviousData,
  })
  const loadMoreRef = useInfiniteScroll<HTMLDivElement>({
    hasNextPage: sharesQuery.hasNextPage,
    isFetchingNextPage: sharesQuery.isFetchingNextPage,
    fetchNextPage: sharesQuery.fetchNextPage,
  })

  const revokeMutation = useMutation({
    mutationFn: (token: string) => revokeShare(token),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['shares'] })
      toast.success(t('shares.revokeSuccess'))
      setRevokeTarget(null)
    },
    onError: () => {
      toast.error(t('shares.revokeError'))
    },
  })

  const privacyMutation = useMutation({
    mutationFn: ({ token, private: isPrivate }: { token: string; private: boolean }) =>
      setSharePrivacy(token, isPrivate),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['shares'] })
      toast.success(t(variables.private ? 'shares.makePrivateSuccess' : 'shares.makePublicSuccess'))
    },
    onError: () => toast.error(t('shares.privacyError')),
  })

  const items = sharesQuery.data?.pages.flatMap((page) => page.items) ?? []
  const refreshing = sharesQuery.isPlaceholderData
  const bodyClass = cn('transition-opacity', refreshing && 'opacity-50')
  const loadFailed = sharesQuery.isError && !sharesQuery.data

  function setStatus(status: StatusFilter) {
    navigate({ to: '/shares', search: { status, box } })
  }

  function setBox(nextBox: ShareBox) {
    navigate({ to: '/shares', search: { status: 'all', box: nextBox } })
  }

  const statusLabel = {
    all: t('shares.filterAll'),
    active: t('shares.filterActive'),
    revoked: t('shares.filterRevoked'),
    expired: t('shares.filterExpired'),
    exhausted: t('shares.filterExhausted'),
  }[statusFilter]

  if (sharesQuery.isLoading) {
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
            label: t('shares.title'),
            icon: <Share2 className="size-4 text-muted-foreground" />,
          },
        ]}
      />

      <Card className="gap-0 overflow-hidden py-0 shadow-none">
        <div
          data-testid="shares-toolbar"
          className="flex items-center justify-between gap-2 border-b bg-background px-3 py-2"
        >
          <div className="flex items-center gap-2">
            <div className="flex items-center rounded-md border p-0.5">
              <Button
                variant={box === 'sent' ? 'secondary' : 'ghost'}
                size="sm"
                className="h-7"
                onClick={() => setBox('sent')}
              >
                {t('shares.boxSent')}
              </Button>
              <Button
                variant={box === 'received' ? 'secondary' : 'ghost'}
                size="sm"
                className="h-7"
                onClick={() => setBox('received')}
              >
                {t('shares.boxReceived')}
              </Button>
            </div>
            {box === 'sent' && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm" aria-label={t('shares.colStatus')}>
                    <span className="text-muted-foreground">{t('shares.colStatus')}:</span>
                    <span className="font-medium">{statusLabel}</span>
                    <ChevronDown className="text-muted-foreground" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuLabel>{t('shares.colStatus')}</DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  {(['all', 'active', 'revoked', 'expired', 'exhausted'] as const).map((key) => (
                    <DropdownMenuCheckboxItem
                      key={key}
                      checked={statusFilter === key}
                      onCheckedChange={() => setStatus(key)}
                    >
                      {
                        {
                          all: t('shares.filterAll'),
                          active: t('shares.filterActive'),
                          revoked: t('shares.filterRevoked'),
                          expired: t('shares.filterExpired'),
                          exhausted: t('shares.filterExhausted'),
                        }[key]
                      }
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          {!loadFailed && (
            <span className="text-sm text-muted-foreground">{t('shares.count', { count: items.length })}</span>
          )}
        </div>
        <div className="overflow-x-auto">
          {loadFailed ? (
            <div className="p-4">
              <LoadErrorAlert
                error={sharesQuery.error}
                onRetry={() => sharesQuery.refetch()}
                retrying={sharesQuery.isFetching}
              />
            </div>
          ) : box === 'received' ? (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50">
                  <th className="px-4 py-3 text-left font-medium">{t('shares.colFile')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('shares.colFrom')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('shares.colExpires')}</th>
                  <th className="px-4 py-3 text-right font-medium">{t('shares.colActions')}</th>
                </tr>
              </thead>
              <tbody aria-busy={refreshing} className={bodyClass}>
                {items.map((share) => (
                  <ReceivedShareRow key={share.token} share={share} />
                ))}
                {items.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-4 py-12 text-center text-muted-foreground">
                      <p className="font-medium">{t('shares.receivedEmptyState')}</p>
                      <p className="mt-1 text-xs">{t('shares.receivedEmptyStateHint')}</p>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50">
                  <th className="px-4 py-3 text-left font-medium">{t('shares.colFile')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('shares.colType')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('shares.colAccess')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('shares.colViews')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('shares.colDownloads')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('shares.colExpires')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('shares.colStatus')}</th>
                  <th className="px-4 py-3 text-right font-medium">{t('shares.colActions')}</th>
                </tr>
              </thead>
              <tbody aria-busy={refreshing} className={bodyClass}>
                {items.map((share) => (
                  <ShareTableRow
                    key={share.token}
                    share={share}
                    displayStatus={computeDisplayStatus(share)}
                    onRowClick={() => setDetailShare(share)}
                    onCopyUrl={() => {
                      const base = window.location.origin
                      const url = share.kind === 'landing' ? `${base}/s/${share.token}` : `${base}/r/${share.token}`
                      copy(url, 'shares.urlCopied')
                    }}
                    onRevoke={() => setRevokeTarget(share)}
                    onTogglePrivacy={() => privacyMutation.mutate({ token: share.token, private: !share.private })}
                    privacyPending={privacyMutation.isPending && privacyMutation.variables?.token === share.token}
                  />
                ))}
                {items.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-12 text-center text-muted-foreground">
                      <p className="font-medium">{t('shares.emptyState')}</p>
                      <p className="mt-1 text-xs">{t('shares.emptyStateHint')}</p>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      </Card>

      {sharesQuery.isFetchNextPageError ? (
        <LoadErrorAlert
          error={sharesQuery.error}
          onRetry={() => sharesQuery.fetchNextPage()}
          retrying={sharesQuery.isFetchingNextPage}
        />
      ) : (
        sharesQuery.hasNextPage && (
          <div ref={loadMoreRef} className="py-3 text-center text-sm text-muted-foreground">
            {sharesQuery.isFetchingNextPage ? t('common.loading') : ''}
          </div>
        )
      )}

      <ShareDetailPanel share={detailShare} onClose={() => setDetailShare(null)} />

      <RevokeConfirmDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => !open && setRevokeTarget(null)}
        filename={revokeTarget?.matter.name ?? ''}
        isPending={revokeMutation.isPending}
        onConfirm={() => revokeTarget && revokeMutation.mutate(revokeTarget.token)}
      />
    </div>
  )
}

// A received share is a link inbox entry: it opens the sharer's landing page,
// where the user can view, download, or save a copy to their own space.
function ReceivedShareRow({ share }: { share: ShareListItem }) {
  const { t } = useTranslation()
  const FileTypeIcon = share.matter.dirtype === 1 ? FolderIcon : FileIcon

  return (
    <tr className="border-b last:border-0 hover:bg-muted/30">
      <td className="px-4 py-3">
        <div className="flex items-center gap-2 min-w-0">
          <FileTypeIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate max-w-[200px] font-medium" title={share.matter.name}>
            {share.matter.name}
          </span>
        </div>
      </td>
      <td className="px-4 py-3 text-muted-foreground">{share.creatorName ?? '—'}</td>
      <td className="px-4 py-3 text-muted-foreground">{formatExpires(share.expiresAt, t)}</td>
      <td className="px-4 py-3 text-right">
        <Button asChild variant="outline" size="sm">
          <a href={`/s/${share.token}`} target="_blank" rel="noopener noreferrer">
            {t('shares.openShare')}
          </a>
        </Button>
      </td>
    </tr>
  )
}

function ShareTableRow({
  share,
  displayStatus,
  onRowClick,
  onCopyUrl,
  onRevoke,
  onTogglePrivacy,
  privacyPending,
}: {
  share: ShareListItem
  displayStatus: ShareDisplayStatus
  onRowClick: () => void
  onCopyUrl: () => void
  onRevoke: () => void
  onTogglePrivacy: () => void
  privacyPending: boolean
}) {
  const { t } = useTranslation()

  const typeChip =
    share.kind === 'landing'
      ? 'bg-blue-500/10 text-blue-700 dark:text-blue-400'
      : 'bg-orange-500/10 text-orange-700 dark:text-orange-400'

  const statusChip = {
    active: 'bg-green-500/10 text-green-700 dark:text-green-400',
    revoked: 'bg-muted text-muted-foreground',
    expired: 'bg-destructive/10 text-destructive',
    exhausted: 'bg-amber-500/10 text-amber-700 dark:text-amber-400',
  }[displayStatus]

  const statusLabel = {
    active: t('shares.statusActive'),
    revoked: t('shares.statusRevoked'),
    expired: t('shares.statusExpired'),
    exhausted: t('shares.statusExhausted'),
  }[displayStatus]

  const typeLabel =
    share.kind === 'direct'
      ? t('shares.typeDirect')
      : share.recipientCount > 0
        ? t('shares.typeTargeted')
        : t('shares.typePage')

  const accessLabel =
    share.recipientCount > 0 ? t('shares.accessTargeted', { count: share.recipientCount }) : t('shares.accessPublic')

  const downloadsLabel =
    share.downloadLimit != null ? `${share.downloads} / ${share.downloadLimit}` : String(share.downloads)

  const viewsLabel = share.kind === 'direct' ? '—' : String(share.views)

  const expiresLabel = formatExpires(share.expiresAt, t)

  const FileTypeIcon = share.matter.dirtype === 1 ? FolderIcon : FileIcon

  return (
    <tr className="border-b last:border-0 hover:bg-muted/30 cursor-pointer" onClick={onRowClick}>
      <td className="px-4 py-3">
        <div className="flex items-center gap-2 min-w-0">
          <FileTypeIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate max-w-[160px] font-medium" title={share.matter.name}>
            {share.matter.name}
          </span>
        </div>
      </td>
      <td className="px-4 py-3">
        <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${typeChip}`}>{typeLabel}</span>
      </td>
      <td className="px-4 py-3 text-muted-foreground">{accessLabel}</td>
      <td className="px-4 py-3 tabular-nums text-muted-foreground">{viewsLabel}</td>
      <td className="px-4 py-3 tabular-nums text-muted-foreground">{downloadsLabel}</td>
      <td className="px-4 py-3 text-muted-foreground">{expiresLabel}</td>
      <td className="px-4 py-3">
        <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${statusChip}`}>{statusLabel}</span>
      </td>
      <td className="px-4 py-3">
        {/* biome-ignore lint/a11y/noStaticElementInteractions: stop-propagation wrapper for action buttons */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: stop-propagation wrapper for action buttons */}
        <div className="flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={!canChangePrivacy(share) || privacyPending}
            onClick={onTogglePrivacy}
            title={t(share.private ? 'shares.makePublic' : 'shares.makePrivate')}
          >
            {share.private ? <Globe2 /> : <Lock />}
          </Button>
          <Button variant="ghost" size="icon-xs" onClick={onCopyUrl} title={t('shares.copyUrl')}>
            <ClipboardCopy />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={displayStatus !== 'active'}
            onClick={onRevoke}
            title={t('shares.revoke')}
          >
            <XCircle className={displayStatus === 'active' ? 'text-destructive' : ''} />
          </Button>
        </div>
      </td>
    </tr>
  )
}

function formatExpires(expiresAt: string | null, t: (key: string, opts?: Record<string, unknown>) => string): string {
  if (!expiresAt) return t('shares.expiresNever')

  const now = Date.now()
  const exp = new Date(expiresAt).getTime()
  const diffMs = exp - now
  const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24))

  if (diffMs > 0) {
    if (diffDays === 0) return t('shares.expiresInHours')
    return t('shares.expiresInDays', { count: diffDays })
  }

  const pastDays = Math.round(-diffDays)
  if (pastDays === 0) return t('shares.expiredToday')
  return t('shares.expiredDaysAgo', { count: pastDays })
}
