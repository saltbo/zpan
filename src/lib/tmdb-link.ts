export type TmdbType = 'movie' | 'tv'

const TMDB_URL = 'https://www.themoviedb.org'
const LINK_RE = /^(?:https?:\/\/)?(?:www\.)?themoviedb\.org\/(movie|tv)\/(\d+)(?:[-/?#].*)?$/

// The TMDB id a pasted title page link or a bare id names, for a title of
// `type`. A link to the other type, or anything else, gives null.
export function parseTmdbLink(input: string, type: TmdbType): number | null {
  const value = input.trim()
  let digits: string | undefined
  if (/^\d+$/.test(value)) {
    digits = value
  } else {
    const match = value.match(LINK_RE)
    if (match?.[1] === type) digits = match[2]
  }
  if (!digits) return null
  const id = Number(digits)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

export function tmdbLink(type: TmdbType, id: number): string {
  return `${TMDB_URL}/${type}/${id}`
}
