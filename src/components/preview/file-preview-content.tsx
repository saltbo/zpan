import { DownloadIcon } from 'lucide-react'
import { lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { PreviewType } from '@/lib/file-types'
import type { SidecarSubtitle } from '@/lib/subtitles'

export interface PreviewFile {
  id: string
  name: string
  type: string
  size: number
  downloadUrl: string
  // Where a preview reads the file, when that differs from the download link: a
  // share previews through a grant that does not count against its download limit.
  previewUrl?: string
  subtitles?: SidecarSubtitle[]
}

export function previewSource(file: PreviewFile): string {
  return file.previewUrl ?? file.downloadUrl
}

const PdfPreview = lazy(() => import('./pdf-preview').then((m) => ({ default: m.PdfPreview })))
const OfficePreview = lazy(() => import('./office-preview').then((m) => ({ default: m.OfficePreview })))
const TextPreview = lazy(() => import('./text-preview').then((m) => ({ default: m.TextPreview })))
const NfoPreview = lazy(() => import('./nfo-preview').then((m) => ({ default: m.NfoPreview })))
const MediaPreview = lazy(() => import('./media-preview').then((m) => ({ default: m.MediaPreview })))

interface PreviewDownloadButtonProps {
  url: string
  filename: string
  compact?: boolean
}

export function PreviewDownloadButton({ url, filename, compact }: PreviewDownloadButtonProps) {
  const { t } = useTranslation()
  const label = t('preview.download')
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="outline" size={compact ? 'icon-xs' : 'icon-sm'} asChild>
          <a href={url} download={filename} target="_blank" rel="noopener noreferrer" aria-label={label} title={label}>
            <DownloadIcon className="size-4" />
            <span className="sr-only">{label}</span>
          </a>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

function FilePreviewContentInner({ file, previewType }: { file: PreviewFile; previewType: PreviewType }) {
  const { t } = useTranslation()
  const url = previewSource(file)

  switch (previewType) {
    case 'image':
      return <img src={url} alt={file.name} className="max-h-full w-full rounded-md object-contain" />
    case 'pdf':
      return <PdfPreview url={url} />
    case 'office':
      return <OfficePreview url={url} filename={file.name} />
    case 'markdown':
    case 'code':
    case 'text':
      return <TextPreview url={url} filename={file.name} previewType={previewType} />
    case 'nfo':
      return <NfoPreview url={url} />
    case 'audio':
    case 'video':
      return (
        <MediaPreview
          url={url}
          downloadUrl={file.downloadUrl}
          filename={file.name}
          previewType={previewType}
          subtitles={file.subtitles}
        />
      )
    default:
      return (
        <div className="flex h-full min-h-64 flex-col items-center justify-center gap-4 p-8 text-center">
          <p className="text-muted-foreground">{t('preview.unsupported')}</p>
          <PreviewDownloadButton url={file.downloadUrl} filename={file.name} />
        </div>
      )
  }
}

export function FilePreviewContent({ file, previewType }: { file: PreviewFile; previewType: PreviewType }) {
  const { t } = useTranslation()
  return (
    <Suspense fallback={<p className="p-4 text-center text-muted-foreground">{t('common.loading')}</p>}>
      <FilePreviewContentInner file={file} previewType={previewType} />
    </Suspense>
  )
}
