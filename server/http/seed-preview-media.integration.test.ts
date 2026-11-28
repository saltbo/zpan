import { sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_EMAIL,
  assertSeedTarget,
  gradientPng,
  REVIEWER_EMAIL,
  REVIEWER_PASSWORD,
  SEED,
  seedPreviewMedia,
} from '../../scripts/seed-preview-media.mjs'
import { mediaMetadataSchema } from '../../shared/schemas/matter-metadata'
import { S3Service } from '../adapters/gateways/s3.js'
import { authedHeaders, createTestApp } from '../test/setup.js'

const BASE_URL = 'http://localhost:3000'
const ADMIN_PASSWORD = 'preview-admin-password'
const STORAGE_ID = 'seed-storage'

// Bytes the seed PUT to each presigned URL, keyed by object key, so the server's
// HEAD at completion sees what was uploaded.
let stored: Map<string, number>

beforeEach(() => {
  vi.restoreAllMocks()
  stored = new Map()
  vi.spyOn(S3Service.prototype, 'presignUpload').mockImplementation(
    async (_storage, key) => `https://s3.example.com/${encodeURIComponent(key)}`,
  )
  vi.spyOn(S3Service.prototype, 'presignInline').mockImplementation(
    async (_storage, key) => `https://images.example.com/${key}`,
  )
  vi.spyOn(S3Service.prototype, 'headObject').mockImplementation(async (_storage, key) => ({
    size: stored.get(key) ?? 0,
    etag: 'etag',
  }))
})

type Item = { id: string; path: string; media: Record<string, unknown>; posterUrl?: string; stillUrl?: string }

async function listOf(app: Awaited<ReturnType<typeof createTestApp>>['app'], path: string, headers: HeadersInit) {
  const res = await app.request(path, { headers })
  expect(res.status).toBe(200)
  return ((await res.json()) as { items: Item[] }).items
}

async function setup({ storageDown = false } = {}) {
  const { app, db } = await createTestApp({ DOWNLOAD_TOKEN_SECRET: 'test-download-token-secret' })
  const now = Date.now()
  await db.run(sql`
    INSERT INTO storages (
      id, bucket, endpoint, region, access_key, secret_key, file_path, custom_host,
      capacity, used, enabled, status, egress_credit_billing_enabled, egress_credit_unit_bytes,
      egress_credit_per_unit, created_at, updated_at
    )
    VALUES (${STORAGE_ID}, 'bucket', 'https://s3.amazonaws.com', 'us-east-1', 'AKIA', 'secret', '', '',
      0, 0, 1, 'untested', 0, ${100 * 1024 ** 2}, 1, ${now}, ${now})
  `)
  // The first account becomes the site admin, as on staging.
  await authedHeaders(app, ADMIN_EMAIL, ADMIN_PASSWORD)
  const reviewer = await authedHeaders(app, REVIEWER_EMAIL, REVIEWER_PASSWORD)

  const requests: string[] = []
  const fetchImpl = async (url: string, init: RequestInit) => {
    requests.push(`${init.method} ${url.replace(BASE_URL, '').split('?')[0]}`)
    if (url.startsWith(BASE_URL)) return app.request(url.slice(BASE_URL.length), init)
    if (storageDown) return new Response('unavailable', { status: 503 })
    const key = decodeURIComponent(new URL(url).pathname.slice(1))
    stored.set(key, (init.body as Uint8Array).byteLength)
    return new Response(null, { status: 200, headers: { ETag: '"etag"' } })
  }
  return { app, db, reviewer, fetchImpl, requests }
}

describe('seed:preview-media', () => {
  it('seeds a movie and a show with episodes into the reviewer space, through the downloader path', async () => {
    const { app, db, reviewer, fetchImpl, requests } = await setup()

    const result = await seedPreviewMedia({ baseUrl: BASE_URL, adminPassword: ADMIN_PASSWORD, fetch: fetchImpl })
    expect(result).toEqual({ movie: 'seeded', show: 'seeded' })

    const movies = await listOf(app, '/api/media/movies', reviewer)
    expect(movies).toHaveLength(1)
    expect(movies[0]).toMatchObject({
      path: `Preview Media/${SEED.movie.folder}/${SEED.movie.video}`,
      media: { kind: 'movie', title: 'Big Buck Bunny', year: 2008 },
      posterUrl: expect.any(String),
    })
    expect(movies[0].media.fanart).toEqual(expect.any(String))

    const shows = await listOf(app, '/api/media/shows', reviewer)
    expect(shows).toHaveLength(1)
    const show = shows[0]
    expect(show).toMatchObject({
      media: { kind: 'tvshow', title: 'ZPan Preview Series' },
      posterUrl: expect.any(String),
    })
    expect(show.media.fanart).toEqual(expect.any(String))
    const episodes = await listOf(app, `/api/media/shows/${show.id}/episodes`, reviewer)
    expect(episodes.map((e) => e.media)).toMatchObject([
      { season: 0, episode: 1 },
      { season: 1, episode: 1 },
      { season: 1, episode: 2 },
    ])
    expect(episodes.every((e) => e.stillUrl)).toBe(true)

    // Metadata went through the task-token route and nowhere else; the seed
    // downloader is gone and its task completed.
    expect(requests.filter((r) => r.startsWith('PUT /api/objects/') && r.endsWith('/metadata/media'))).toHaveLength(5)
    expect(await db.all(sql`SELECT id FROM downloaders`)).toEqual([])
    expect(await db.all(sql`SELECT status FROM download_tasks`)).toEqual([{ status: 'completed' }])
  })

  it('changes nothing on a second run', async () => {
    const { db, fetchImpl, requests } = await setup()
    await seedPreviewMedia({ baseUrl: BASE_URL, adminPassword: ADMIN_PASSWORD, fetch: fetchImpl })
    const count = async () => (await db.all(sql`SELECT id FROM matters`)).length
    const before = await count()
    requests.length = 0

    const result = await seedPreviewMedia({ baseUrl: BASE_URL, adminPassword: ADMIN_PASSWORD, fetch: fetchImpl })

    expect(result).toEqual({ movie: 'unchanged', show: 'unchanged' })
    expect(await count()).toBe(before)
    expect(requests.every((r) => r.startsWith('GET ') || r === 'POST /api/auth/sign-in/email')).toBe(true)
  })

  it('replaces a half-seeded show left by an interrupted run', async () => {
    const { app, db, reviewer, fetchImpl } = await setup()
    await seedPreviewMedia({ baseUrl: BASE_URL, adminPassword: ADMIN_PASSWORD, fetch: fetchImpl })
    const showFolder = SEED.show.folder
    await db.run(sql`UPDATE matters SET metadata = NULL WHERE name = ${showFolder}`)

    const result = await seedPreviewMedia({ baseUrl: BASE_URL, adminPassword: ADMIN_PASSWORD, fetch: fetchImpl })

    expect(result).toEqual({ movie: 'unchanged', show: 'seeded' })
    expect(await listOf(app, '/api/media/shows', reviewer)).toHaveLength(1)
    const trashed = await db.all(sql`SELECT id FROM matters WHERE name = ${showFolder} AND trashed_at IS NOT NULL`)
    expect(trashed).toHaveLength(1)
  })

  it('ends its task when an upload fails, so no downloader picks the task up later', async () => {
    const { db, fetchImpl } = await setup({ storageDown: true })

    await expect(
      seedPreviewMedia({ baseUrl: BASE_URL, adminPassword: ADMIN_PASSWORD, fetch: fetchImpl }),
    ).rejects.toThrow(/503/)

    expect(await db.all(sql`SELECT status FROM download_tasks`)).toEqual([{ status: 'failed' }])
    expect(await db.all(sql`SELECT id FROM downloaders`)).toEqual([])
  })
})

describe('seed:preview-media target', () => {
  it('accepts a branch preview and a local dev server', () => {
    expect(assertSeedTarget('https://t3-seed-zpan.saltbo.workers.dev/files')).toBe(
      'https://t3-seed-zpan.saltbo.workers.dev',
    )
    expect(assertSeedTarget('http://localhost:5173')).toBe('http://localhost:5173')
  })

  it('refuses production and every other host', () => {
    for (const url of [
      'https://drive.zpan.space',
      'https://zpan.saltbo.workers.dev',
      'https://evil-zpan.saltbo.workers.dev.example.com',
      'http://t3-seed-zpan.saltbo.workers.dev',
      'https://localhost',
    ]) {
      expect(() => assertSeedTarget(url)).toThrow(/Refusing/)
    }
    expect(() => assertSeedTarget(undefined)).toThrow(/--url is required/)
  })

  it('writes metadata the server accepts and real PNG images', () => {
    expect(mediaMetadataSchema.safeParse(SEED.movie.media).success).toBe(true)
    expect(mediaMetadataSchema.safeParse(SEED.show.media).success).toBe(true)
    const png = gradientPng(4, 3, SEED.movie.colors)
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const header = new DataView(png.buffer, png.byteOffset, png.byteLength)
    expect(header.getUint32(16)).toBe(4)
    expect(header.getUint32(20)).toBe(3)
  })
})
