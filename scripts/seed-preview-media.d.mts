type Rgb = [number, number, number]

export const REVIEWER_EMAIL: string
export const REVIEWER_PASSWORD: string
export const ADMIN_EMAIL: string
export const TARGET_FOLDER: string
export const DOWNLOADER_NAME: string
export const USAGE: string

export const SEED: {
  movie: { folder: string; video: string; poster: string; fanart: string; colors: [Rgb, Rgb]; media: object }
  show: {
    folder: string
    poster: string
    fanart: string
    colors: [Rgb, Rgb]
    media: { tmdb: { id: number; type: 'tv' } } & object
    episodes: Array<{ season: number; episode: number; title: string; aired: string }>
  }
}

export function parseArgs(argv: string[]): { url: string | undefined; help: boolean }
export function assertSeedTarget(raw: string | undefined): string
export function gradientPng(width: number, height: number, colors: [Rgb, Rgb]): Uint8Array

export function seedPreviewMedia(options: {
  baseUrl: string
  adminPassword: string | undefined
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  log?: (line: string) => void
}): Promise<{ movie: 'seeded' | 'unchanged'; show: 'seeded' | 'unchanged' }>
