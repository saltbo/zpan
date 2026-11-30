import { describe, expect, it } from 'vitest'
import { parseTmdbLink, tmdbLink } from './tmdb-link'

describe('parseTmdbLink [spec: media-catalog/edit-match]', () => {
  it('reads the id of a title page link of the expected type, or a bare id', () => {
    expect(parseTmdbLink('https://www.themoviedb.org/movie/603-the-matrix', 'movie')).toBe(603)
    expect(parseTmdbLink(' themoviedb.org/tv/1399?language=zh-CN ', 'tv')).toBe(1399)
    expect(parseTmdbLink('https://www.themoviedb.org/movie/10378/images/posters', 'movie')).toBe(10378)
    expect(parseTmdbLink('45745', 'movie')).toBe(45745)
  })

  it('refuses a link to the other type, another site, or no id', () => {
    expect(parseTmdbLink('https://www.themoviedb.org/tv/1399', 'movie')).toBeNull()
    expect(parseTmdbLink('https://www.imdb.com/title/tt0133093/', 'movie')).toBeNull()
    expect(parseTmdbLink('https://www.themoviedb.org/movie/', 'movie')).toBeNull()
    expect(parseTmdbLink('0', 'movie')).toBeNull()
    expect(parseTmdbLink('', 'movie')).toBeNull()
  })

  it('writes the title page link back', () => {
    expect(tmdbLink('tv', 1399)).toBe('https://www.themoviedb.org/tv/1399')
  })
})
