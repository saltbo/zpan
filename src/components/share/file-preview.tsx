import type { ShareView } from '@shared/types'
import { useQuery } from '@tanstack/react-query'
import { AlertCircle, File } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { loadErrorMessage } from '@/components/errors/load-error-alert'
import { FilePreviewContent, type PreviewFile } from '@/components/preview/file-preview-content'
import { buildShareObjectUrl, resolveSharePreviewUrl } from '@/lib/api'
import { getPreviewType } from '@/lib/file-types'

// A preview grant stays valid for an hour; fetch a new one before it lapses
// rather than on every render or focus, since each grant counts as a preview.
const PREVIEW_GRANT_STALE_MS = 50 * 60 * 1000

export function isPreviewable(name: string, type: string): boolean {
  return getPreviewType(name, type) !== 'unsupported'
}

interface FilePreviewProps {
  token: string
  share: ShareView
}

export function FilePreview({ token, share }: FilePreviewProps) {
  const { t } = useTranslation()
  const previewType = getPreviewType(share.matter.name, share.matter.type)
  const previewable = previewType !== 'unsupported'
  const grant = useQuery({
    queryKey: ['share-preview', token, share.rootRef],
    queryFn: () => resolveSharePreviewUrl(token, share.rootRef),
    enabled: previewable,
    staleTime: PREVIEW_GRANT_STALE_MS,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const file: PreviewFile = {
    id: share.rootRef,
    name: share.matter.name,
    type: share.matter.type,
    size: share.matter.size,
    downloadUrl: buildShareObjectUrl(token, share.rootRef),
    previewUrl: grant.data,
  }

  let body = <FilePreviewContent file={file} previewType={previewType} />
  if (previewable && grant.isPending) {
    body = <p className="p-4 text-center text-muted-foreground">{t('common.loading')}</p>
  } else if (previewable && grant.isError) {
    body = (
      <div className="flex h-full min-h-64 flex-col items-center justify-center gap-3 p-8 text-center">
        <AlertCircle className="size-8 text-muted-foreground" aria-hidden="true" />
        <p className="max-w-sm text-sm text-muted-foreground">
          {loadErrorMessage(grant.error, t('preview.loadError'))}
        </p>
      </div>
    )
  }

  return (
    <section className="overflow-hidden rounded-xl border bg-background" aria-label={share.matter.name}>
      <header className="flex min-h-14 items-center border-b px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted">
            <File className="size-4 text-muted-foreground" aria-hidden="true" />
          </span>
          <strong className="truncate text-sm font-medium">{share.matter.name}</strong>
        </div>
      </header>
      <div className="h-[70dvh] min-h-[420px] overflow-auto bg-canvas">{body}</div>
    </section>
  )
}
