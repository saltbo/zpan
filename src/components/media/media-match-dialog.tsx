import { DirType } from '@shared/constants'
import type { MediaMetadata } from '@shared/schemas'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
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
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { clearMediaMatch, getMediaMatch, listObjectsByPath, setMediaMatch } from '@/lib/api'
import { parseTmdbLink, tmdbLink } from '@/lib/tmdb-link'

// What a match is set on: a video takes a movie, a folder a show. Artwork is
// picked from the images in `imageFolder`.
export interface MediaMatchTarget {
  id: string
  name: string
  kind: 'movie' | 'tvshow'
  imageFolder: string
}

interface MediaMatchDialogProps {
  target: MediaMatchTarget | null
  onOpenChange: (open: boolean) => void
  onCleared?: () => void
}

const NO_IMAGE = '__none__'

// The match a Files entry takes: a folder a show, with its own images; a video
// a movie, with the images beside it.
export function mediaMatchTargetFor(item: {
  id: string
  name: string
  parent: string
  dirtype: number
}): MediaMatchTarget {
  const isFolder = item.dirtype !== DirType.FILE
  return {
    id: item.id,
    name: item.name,
    kind: isFolder ? 'tvshow' : 'movie',
    imageFolder: isFolder ? (item.parent ? `${item.parent}/${item.name}` : item.name) : item.parent,
  }
}

export function mediaMatchQueryKey(id: string) {
  return ['objects', id, 'media'] as const
}

export function MediaMatchDialog({ target, onOpenChange, onCleared }: MediaMatchDialogProps) {
  const { t } = useTranslation()
  const current = useQuery({
    queryKey: mediaMatchQueryKey(target?.id ?? ''),
    queryFn: () => getMediaMatch(target?.id as string),
    enabled: target !== null,
  })
  const images = useQuery({
    queryKey: ['objects', 'images', target?.imageFolder],
    queryFn: async () => {
      const page = await listObjectsByPath(target?.imageFolder ?? '', undefined, 100)
      return page.items.filter((item) => item.type.startsWith('image/'))
    },
    enabled: target !== null,
  })

  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        {target && (
          <>
            <DialogHeader>
              <DialogTitle className="break-all">
                {t(target.kind === 'movie' ? 'mediaMatch.movieTitle' : 'mediaMatch.showTitle', { name: target.name })}
              </DialogTitle>
              <DialogDescription>{t('mediaMatch.description')}</DialogDescription>
            </DialogHeader>
            {current.isPending ? (
              <p className="py-6 text-center text-sm text-muted-foreground" role="status">
                {t('common.loading')}
              </p>
            ) : (
              <MatchForm
                key={target.id}
                target={target}
                current={current.data ?? null}
                images={images.data ?? []}
                onClose={() => onOpenChange(false)}
                onCleared={onCleared}
              />
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

interface MatchFormProps {
  target: MediaMatchTarget
  current: MediaMetadata | null
  images: { id: string; name: string }[]
  onClose: () => void
  onCleared?: () => void
}

function MatchForm({ target, current, images, onClose, onCleared }: MatchFormProps) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const tmdbType = target.kind === 'movie' ? 'movie' : 'tv'
  // A match of the other kind, such as an episode on a video, is replaced
  // from scratch; only a match of this kind fills the form.
  const same = current && current.kind !== 'episode' && current.kind === target.kind ? current : null
  const initial = {
    link: same ? tmdbLink(tmdbType, same.tmdb.id) : '',
    title: same?.title ?? '',
    year: same?.year !== undefined ? String(same.year) : '',
    overview: same?.overview ?? '',
    poster: same?.poster ?? NO_IMAGE,
    fanart: same?.fanart ?? NO_IMAGE,
  }
  const [values, setValues] = useState(initial)
  const [submitted, setSubmitted] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const set = (field: keyof typeof initial) => (value: string) => setValues((prev) => ({ ...prev, [field]: value }))

  const tmdbId = parseTmdbLink(values.link, tmdbType)
  const year = values.year.trim()
  const errors = {
    link:
      tmdbId === null
        ? t(target.kind === 'movie' ? 'mediaMatch.movieLinkInvalid' : 'mediaMatch.showLinkInvalid')
        : null,
    title: values.title.trim() === '' ? t('mediaMatch.titleRequired') : null,
    year: year !== '' && !/^\d{4}$/.test(year) ? t('mediaMatch.yearInvalid') : null,
  }
  const valid = !errors.link && !errors.title && !errors.year
  const changed = JSON.stringify(values) !== JSON.stringify(initial)

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['media'] })
    void queryClient.invalidateQueries({ queryKey: mediaMatchQueryKey(target.id) })
  }
  const save = useMutation({
    mutationFn: (media: MediaMetadata) => setMediaMatch(target.id, media),
    onSuccess: () => {
      refresh()
      toast.success(t('mediaMatch.saved'))
      onClose()
    },
  })
  const clear = useMutation({
    mutationFn: () => clearMediaMatch(target.id),
    onSuccess: () => {
      refresh()
      toast.success(t('mediaMatch.cleared'))
      setConfirmClear(false)
      onClose()
      onCleared?.()
    },
  })

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    setSubmitted(true)
    if (!valid || tmdbId === null) return
    save.mutate(buildMedia(target.kind, tmdbId, values, same))
  }

  const imageOptions = (selected: string) => {
    const options = images.map((image) => ({ value: image.id, label: image.name }))
    if (selected !== NO_IMAGE && !images.some((image) => image.id === selected)) {
      options.unshift({ value: selected, label: t('mediaMatch.currentImage') })
    }
    return [{ value: NO_IMAGE, label: t('mediaMatch.noImage') }, ...options]
  }
  const folderName = target.imageFolder === '' ? t('mediaMatch.rootFolder') : `/${target.imageFolder}`
  const fieldError = (id: string, message: string | null) =>
    submitted && message ? (
      <p id={id} className="text-xs text-destructive">
        {message}
      </p>
    ) : null

  if (confirmClear) {
    return (
      <div className="flex flex-col gap-4">
        <div className="space-y-1.5">
          <p className="font-medium">{t('mediaMatch.clearConfirmTitle', { name: target.name })}</p>
          <p className="text-sm text-muted-foreground">
            {t(target.kind === 'movie' ? 'mediaMatch.clearMovieDescription' : 'mediaMatch.clearShowDescription')}
          </p>
        </div>
        {clear.error && <p className="text-sm text-destructive">{clear.error.message}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => setConfirmClear(false)}>
            {t('common.cancel')}
          </Button>
          <Button variant="destructive" disabled={clear.isPending} onClick={() => clear.mutate()}>
            {clear.isPending ? t('common.loading') : t('mediaMatch.clear')}
          </Button>
        </DialogFooter>
      </div>
    )
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4" noValidate>
      <div className="grid gap-1.5">
        <Label htmlFor="media-match-link">{t('mediaMatch.tmdbLink')}</Label>
        <Input
          id="media-match-link"
          value={values.link}
          onChange={(event) => set('link')(event.target.value)}
          placeholder={t(
            target.kind === 'movie' ? 'mediaMatch.movieLinkPlaceholder' : 'mediaMatch.showLinkPlaceholder',
          )}
          inputMode="url"
          aria-invalid={submitted && errors.link ? true : undefined}
          aria-describedby={submitted && errors.link ? 'media-match-link-error' : undefined}
        />
        {fieldError('media-match-link-error', errors.link)}
      </div>
      <div className="grid gap-4 sm:grid-cols-[1fr_7rem]">
        <div className="grid gap-1.5">
          <Label htmlFor="media-match-title">{t('mediaMatch.titleLabel')}</Label>
          <Input
            id="media-match-title"
            value={values.title}
            onChange={(event) => set('title')(event.target.value)}
            placeholder={t('mediaMatch.titlePlaceholder')}
            maxLength={500}
            aria-invalid={submitted && errors.title ? true : undefined}
            aria-describedby={submitted && errors.title ? 'media-match-title-error' : undefined}
          />
          {fieldError('media-match-title-error', errors.title)}
        </div>
        <div className="grid auto-rows-min gap-1.5">
          <Label htmlFor="media-match-year">{t('mediaMatch.year')}</Label>
          <Input
            id="media-match-year"
            value={values.year}
            onChange={(event) => set('year')(event.target.value)}
            placeholder={t('mediaMatch.yearPlaceholder')}
            inputMode="numeric"
            maxLength={4}
            aria-invalid={submitted && errors.year ? true : undefined}
            aria-describedby={submitted && errors.year ? 'media-match-year-error' : undefined}
          />
          {fieldError('media-match-year-error', errors.year)}
        </div>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="media-match-overview">{t('mediaMatch.overview')}</Label>
        <Textarea
          id="media-match-overview"
          value={values.overview}
          onChange={(event) => set('overview')(event.target.value)}
          placeholder={t('mediaMatch.overviewPlaceholder')}
          maxLength={8000}
          rows={3}
        />
      </div>
      <div className="grid gap-1.5">
        <div className="grid gap-4 sm:grid-cols-2">
          {(['poster', 'fanart'] as const).map((field) => (
            <div key={field} className="grid min-w-0 gap-1.5">
              <Label id={`media-match-${field}-label`}>{t(`mediaMatch.${field}`)}</Label>
              <Select value={values[field]} onValueChange={set(field)}>
                <SelectTrigger className="w-full" aria-labelledby={`media-match-${field}-label`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {imageOptions(values[field]).map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ))}
        </div>
        <p className="break-all text-xs text-muted-foreground">{t('mediaMatch.imagesHint', { folder: folderName })}</p>
      </div>
      {save.error && <p className="text-sm text-destructive">{save.error.message}</p>}
      <DialogFooter className="sm:justify-between">
        {current ? (
          <Button type="button" variant="ghost" className="text-destructive" onClick={() => setConfirmClear(true)}>
            {t('mediaMatch.clear')}
          </Button>
        ) : (
          <span />
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          <Button type="button" variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={save.isPending || !changed}>
            {save.isPending ? t('common.loading') : t('mediaMatch.save')}
          </Button>
        </div>
      </DialogFooter>
    </form>
  )
}

type FormValues = { title: string; year: string; overview: string; poster: string; fanart: string }

// The match the form describes. Details the form does not show, such as
// genres and runtime, are kept while the TMDB title stays the same; another
// title starts without them.
export function buildMedia(
  kind: MediaMatchTarget['kind'],
  tmdbId: number,
  values: FormValues,
  current: MediaMetadata | null,
): MediaMetadata {
  const kept =
    current && current.kind !== 'episode' && current.kind === kind && current.tmdb.id === tmdbId ? current : null
  const common = {
    title: values.title.trim(),
    ...(kept?.originalTitle ? { originalTitle: kept.originalTitle } : {}),
    ...(values.year.trim() ? { year: Number(values.year.trim()) } : {}),
    ...(values.overview.trim() ? { overview: values.overview.trim() } : {}),
    ...(kept?.genres ? { genres: kept.genres } : {}),
    ...(values.poster !== NO_IMAGE ? { poster: values.poster } : {}),
    ...(values.fanart !== NO_IMAGE ? { fanart: values.fanart } : {}),
  }
  if (kind === 'tvshow') return { kind, tmdb: { id: tmdbId, type: 'tv' }, ...common }
  const runtime = kept?.kind === 'movie' ? kept.runtime : undefined
  return { kind, tmdb: { id: tmdbId, type: 'movie' }, ...common, ...(runtime ? { runtime } : {}) }
}
