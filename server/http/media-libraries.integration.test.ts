import { DirType, ZPAN_CLOUD_URL_DEFAULT } from '@shared/constants'
import { type MediaLibraryFeed, mediaLibraryFeedSchema } from '@shared/schemas'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { S3Service } from '../adapters/gateways/s3'
import { createBackgroundJobRepo } from '../adapters/repos/background-job'
import { createMatterRepo } from '../adapters/repos/matter'
import { createMediaLibraryRepo } from '../adapters/repos/media-library'
import { joinMatterPath, serializeMediaLibraryFeed } from '../domain/media-library'
import { adminHeaders, authedHeaders, createTestApp, seedProLicense } from '../test/setup'
import { createMediaLibraryIndex } from '../usecases/media-library-index'
import { sweepMediaLibraries } from '../usecases/media-library-scan'

type TestApp = Awaited<ReturnType<typeof createTestApp>>

const STORAGE_ID = 'media-storage'
const objects = new Map<string, Uint8Array>()

beforeEach(() => {
  objects.clear()
  vi.spyOn(S3Service.prototype, 'putObject').mockImplementation(async (_storage, key, body) => {
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer())
    objects.set(key, bytes)
    return bytes.byteLength
  })
  vi.spyOn(S3Service.prototype, 'deleteObject').mockImplementation(async (_storage, key) => {
    objects.delete(key)
  })
  vi.spyOn(S3Service.prototype, 'getObjectBody').mockImplementation(async (_storage, key) => {
    const bytes = objects.get(key)
    if (!bytes) throw new Error(`missing ${key}`)
    return bytes.slice()
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function setup(options: { licensed?: boolean; env?: Record<string, string> } = {}) {
  const testApp = await createTestApp(options.env)
  const email = 'media-owner@example.com'
  const session = await authedHeaders(testApp.app, email)
  const [owner] = await testApp.db.all<{ userId: string; orgId: string; slug: string }>(sql`
    SELECT u.id AS userId, o.id AS orgId, o.slug AS slug
    FROM user u
    INNER JOIN member m ON m.user_id = u.id
    INNER JOIN organization o ON o.id = m.organization_id
    WHERE u.email = ${email}
  `)
  const now = Date.now()
  await testApp.db.run(sql`
    INSERT INTO storages (id, bucket, endpoint, region, access_key, secret_key, file_path, custom_host, capacity, used, status, created_at, updated_at)
    VALUES (${STORAGE_ID}, 'bucket', 'https://s3.example.com', 'auto', 'ak', 'sk', '', '', 0, 0, 'active', ${now}, ${now})
  `)
  if (options.licensed ?? true) await seedProLicense(testApp.db)

  const matters = createMatterRepo(testApp.db)
  const add = (parent: string, name: string, kind: 'file' | 'folder' = 'file') =>
    matters.create({
      orgId: owner.orgId,
      name,
      type: kind === 'file' ? 'application/octet-stream' : 'folder',
      size: kind === 'file' ? 1000 + name.length : 0,
      dirtype: kind === 'file' ? DirType.FILE : DirType.USER_FOLDER,
      parent,
      object: kind === 'file' ? `objects/${name}` : '',
      storageId: STORAGE_ID,
      status: 'active',
    })

  return {
    ...testApp,
    ...owner,
    matters,
    add,
    headers: { ...session, 'Content-Type': 'application/json' },
    createLibrary: (folderId: string) =>
      testApp.app.request('/api/media-libraries', {
        method: 'POST',
        headers: { ...session, 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId }),
      }),
  }
}

// Inserts a library row and its empty index without the create-time checks or
// a first scan, the way a later move or restore can leave libraries.
async function seedLibrary(ctx: Awaited<ReturnType<typeof setup>>, folderId: string, createdAt: Date) {
  const createdBy = { type: 'user' as const, ref: ctx.userId, issuer: null }
  const library = await createMediaLibraryRepo(ctx.db).create({
    orgId: ctx.orgId,
    folderId,
    createdByUserId: ctx.userId,
    createdBy,
  })
  if (!library) throw new Error('library not created')
  const folder = await ctx.matters.get(folderId, ctx.orgId)
  if (!folder) throw new Error('library folder missing')
  const folderPath = joinMatterPath(folder.parent, folder.name)
  await createMediaLibraryIndex(
    ctx.deps,
    { orgId: ctx.orgId, userId: ctx.userId, createdBy },
    folderPath,
    serializeMediaLibraryFeed(
      { libraryId: library.id, folderPath, folderName: folder.name, generatedAt: new Date() },
      [],
    ),
  )
  await ctx.db.run(sql`UPDATE media_libraries SET created_at = ${createdAt.getTime()} WHERE id = ${library.id}`)
  return library
}

async function scanJobs(db: TestApp['db'], orgId: string) {
  return (await createBackgroundJobRepo(db).list(orgId, { type: 'media_library_scan', pageSize: 100 })).items
}

async function activeScans(db: TestApp['db'], libraryId: string) {
  return db.all<{ id: string }>(sql`
    SELECT id FROM background_jobs
    WHERE type = 'media_library_scan' AND status IN ('queued', 'running')
      AND json_extract(metadata, '$.libraryId') = ${libraryId}
  `)
}

async function waitForJob(db: TestApp['db'], orgId: string, jobId: string) {
  for (let i = 0; i < 50; i++) {
    const job = await createBackgroundJobRepo(db).get(orgId, jobId)
    if (job.status === 'completed' || job.status === 'failed') return job
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`Job ${jobId} did not finish`)
}

async function waitForScans(db: TestApp['db'], orgId: string) {
  const jobs = await scanJobs(db, orgId)
  return Promise.all(jobs.map((job) => waitForJob(db, orgId, job.id)))
}

async function readIndex(ctx: Awaited<ReturnType<typeof setup>>, folderPath: string) {
  const matter = await ctx.matters.findActiveConflict(ctx.orgId, folderPath, 'library.json')
  if (!matter) throw new Error('library.json not found')
  const bytes = objects.get(matter.object)
  if (!bytes) throw new Error(`index object ${matter.object} missing`)
  const feed: MediaLibraryFeed = mediaLibraryFeedSchema.parse(JSON.parse(new TextDecoder().decode(bytes)))
  return { matter, feed }
}

async function webDavKey(ctx: Awaited<ReturnType<typeof setup>>, objects: string[] = ['read']) {
  // biome-ignore lint/suspicious/noExplicitAny: better-auth plugin API is not fully typed
  const result = (await (ctx.auth.api as any).createApiKey({
    body: { configId: 'webdav', userId: ctx.userId, permissions: { objects } },
  })) as { key: string }
  return { Authorization: `Basic ${btoa(`media-owner@example.com:${result.key}`)}` }
}

describe('media libraries API', () => {
  it('marks a folder and writes a JSON Feed index served over WebDAV [spec: media-library/create-and-scan]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const inception = await ctx.add('Movies', 'Inception (2010).mkv')
    await ctx.add('Movies', 'notes.txt')
    await ctx.add('Movies', 'Shows', 'folder')
    await ctx.add('Movies/Shows', 'Season 1', 'folder')
    const episode = await ctx.add('Movies/Shows/Season 1', 'S01E02.mkv')

    const created = await ctx.createLibrary(movies.id)
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ folderId: movies.id, folderPath: 'Movies', scanning: true })
    expect(await ctx.matters.findActiveConflict(ctx.orgId, 'Movies', 'library.json')).toMatchObject({
      type: 'application/feed+json',
    })

    const [job] = await waitForScans(ctx.db, ctx.orgId)
    expect(job).toMatchObject({ status: 'completed', progress: { fileCount: 2 } })
    const { matter, feed } = await readIndex(ctx, 'Movies')
    expect(matter).toMatchObject({ type: 'application/feed+json', parent: 'Movies' })
    expect(feed.title).toBe('Movies')
    expect(feed.items.map((item) => [item.id, item.attachments[0].url, item._media])).toEqual([
      [inception.id, 'Inception%20(2010).mkv', { type: 'movie', title: 'Inception', year: 2010 }],
      [episode.id, 'Shows/Season%201/S01E02.mkv', { type: 'episode', title: 'Shows', season: 1, episode: 2 }],
    ])

    const list = await ctx.app.request('/api/media-libraries', { headers: ctx.headers })
    const listed = (await list.json()) as { items: { id: string; lastScannedAt: string | null }[] }
    expect(listed.items).toEqual([expect.objectContaining({ folderPath: 'Movies', scanning: false })])
    expect(listed.items[0].lastScannedAt).not.toBeNull()

    const dav = await webDavKey(ctx)
    const first = await ctx.app.request(`/dav/${ctx.slug}/Movies/library.json`, { headers: dav })
    expect(first.status).toBe(200)
    expect(mediaLibraryFeedSchema.parse(await first.json()).items).toHaveLength(2)
    const etag = first.headers.get('ETag')
    const revalidated = await ctx.app.request(`/dav/${ctx.slug}/Movies/library.json`, {
      headers: { ...dav, 'If-None-Match': etag ?? '' },
    })
    expect(revalidated.status).toBe(304)

    const removed = await ctx.app.request(`/api/media-libraries/${listed.items[0].id}`, {
      method: 'DELETE',
      headers: ctx.headers,
    })
    expect(removed.status).toBe(204)
    const after = (await (await ctx.app.request('/api/media-libraries', { headers: ctx.headers })).json()) as {
      items: unknown[]
    }
    expect(after.items).toEqual([])
    await expect(readIndex(ctx, 'Movies')).rejects.toThrow('library.json not found')
    expect(objects.has(matter.object)).toBe(false)
    await expect(ctx.matters.get(matter.id, ctx.orgId)).resolves.toBeNull()
  })

  it('rescans only after the subtree changes and rewrites the index in place [spec: media-library/sweep-rescans-on-change]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const old = await ctx.add('Movies', 'Old.Movie.1999.mkv')
    expect((await ctx.createLibrary(movies.id)).status).toBe(201)
    await waitForScans(ctx.db, ctx.orgId)
    const before = await readIndex(ctx, 'Movies')

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    expect(await scanJobs(ctx.db, ctx.orgId)).toHaveLength(1)

    // Age the existing rows so the rename below lands in a later second than
    // anything the first fingerprint saw.
    await ctx.db.run(sql`UPDATE matters SET updated_at = updated_at - 60 WHERE org_id = ${ctx.orgId}`)
    await ctx.matters.update(old.id, ctx.orgId, { name: 'Renamed.Movie.1999.mkv' })
    await ctx.add('Movies', 'Dune (2021).mkv')
    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    const jobs = await waitForScans(ctx.db, ctx.orgId)
    expect(jobs.map((job) => job.status)).toEqual(['completed', 'completed'])

    const after = await readIndex(ctx, 'Movies')
    expect(after.matter.id).toBe(before.matter.id)
    expect(after.matter.size).not.toBe(before.matter.size)
    expect(objects.has(before.matter.object)).toBe(false)
    expect(after.feed.items.map((item) => item.title)).toEqual(['Dune', 'Renamed Movie'])
    const children = await ctx.db.all<{ name: string }>(
      sql`SELECT name FROM matters WHERE org_id = ${ctx.orgId} AND parent = 'Movies' AND status = 'active' ORDER BY name`,
    )
    expect(children.map((child) => child.name)).toEqual(['Dune (2021).mkv', 'Renamed.Movie.1999.mkv', 'library.json'])

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    expect(await scanJobs(ctx.db, ctx.orgId)).toHaveLength(2)
  })

  it('keeps the index and its ETag when a scan finds the same videos [spec: media-library/unchanged-index-kept]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    await ctx.add('Movies', 'Dune (2021).mkv')
    expect((await ctx.createLibrary(movies.id)).status).toBe(201)
    await waitForScans(ctx.db, ctx.orgId)
    const before = await readIndex(ctx, 'Movies')
    const dav = await webDavKey(ctx, ['read', 'create', 'update'])
    const url = `/dav/${ctx.slug}/Movies/library.json`
    const etag = (await ctx.app.request(url, { headers: dav })).headers.get('ETag') ?? ''

    await ctx.add('Movies', 'notes.txt')
    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    const jobs = await waitForScans(ctx.db, ctx.orgId)
    expect(jobs.map((job) => job.status)).toEqual(['completed', 'completed'])
    expect(jobs[0]).toMatchObject({ resultMetadata: { matterId: before.matter.id, itemCount: 1 } })

    const after = await readIndex(ctx, 'Movies')
    expect(after.matter).toEqual(before.matter)
    expect(objects.has(before.matter.object)).toBe(true)
    const revalidated = await ctx.app.request(url, { headers: { ...dav, 'If-None-Match': etag } })
    expect(revalidated.status).toBe(304)

    // A hand edit leaves the videos as they were, so only the index's own
    // change can tell the scan that its bytes are no longer what it wrote.
    const edited = await ctx.app.request(url, {
      method: 'PUT',
      headers: { ...dav, 'Content-Type': 'application/feed+json' },
      body: JSON.stringify({ ...before.feed, items: [] }),
    })
    expect(edited.status).toBe(204)
    expect((await readIndex(ctx, 'Movies')).feed.items).toEqual([])
    await ctx.add('Movies', 'more-notes.txt')
    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    expect((await waitForScans(ctx.db, ctx.orgId)).map((job) => job.status)).toEqual([
      'completed',
      'completed',
      'completed',
    ])
    const restored = await readIndex(ctx, 'Movies')
    expect(restored.feed.items.map((item) => item.title)).toEqual(['Dune'])
  })

  it('rewrites the index as subtitles beside a video are added, renamed, and removed [spec: media-library/subtitle-changes-rescan]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    await ctx.add('Movies', 'Dune (2021).mkv')
    await ctx.add('Movies', 'Other.srt')
    expect((await ctx.createLibrary(movies.id)).status).toBe(201)
    await waitForScans(ctx.db, ctx.orgId)
    const attachments = async () =>
      (await readIndex(ctx, 'Movies')).feed.items.map((item) =>
        item.attachments.map(({ url, mime_type, _language }) => [url, mime_type, _language]),
      )
    expect(await attachments()).toEqual([[['Dune%20(2021).mkv', 'video/x-matroska', undefined]]])
    const sweep = async () => {
      await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
      const jobs = await waitForScans(ctx.db, ctx.orgId)
      expect(jobs.every((job) => job.status === 'completed')).toBe(true)
      return jobs.length
    }
    // Age the rows so each change lands in a later second than the fingerprint before it saw.
    const age = () => ctx.db.run(sql`UPDATE matters SET updated_at = updated_at - 60 WHERE org_id = ${ctx.orgId}`)

    await age()
    const subtitle = await ctx.add('Movies', 'Dune (2021).srt')
    await ctx.add('Movies', 'Dune (2021).zh-CN.ass')
    expect(await sweep()).toBe(2)
    expect(await attachments()).toEqual([
      [
        ['Dune%20(2021).mkv', 'video/x-matroska', undefined],
        ['Dune%20(2021).srt', 'application/x-subrip', undefined],
        ['Dune%20(2021).zh-CN.ass', 'text/x-ass', 'zh-CN'],
      ],
    ])
    const [item] = (await readIndex(ctx, 'Movies')).feed.items
    expect(item.attachments[1].size_in_bytes).toBe(subtitle.size)

    await age()
    await ctx.matters.update(subtitle.id, ctx.orgId, { name: 'Dune (2021).en.srt' })
    expect(await sweep()).toBe(3)
    expect(await attachments()).toEqual([
      [
        ['Dune%20(2021).mkv', 'video/x-matroska', undefined],
        ['Dune%20(2021).en.srt', 'application/x-subrip', 'en'],
        ['Dune%20(2021).zh-CN.ass', 'text/x-ass', 'zh-CN'],
      ],
    ])

    await age()
    expect(await ctx.matters.trash(ctx.orgId, subtitle.id)).not.toBeNull()
    expect(await sweep()).toBe(4)
    expect(await attachments()).toEqual([
      [
        ['Dune%20(2021).mkv', 'video/x-matroska', undefined],
        ['Dune%20(2021).zh-CN.ass', 'text/x-ass', 'zh-CN'],
      ],
    ])

    // Nothing changed: no scan, and the index keeps its version.
    const settled = await readIndex(ctx, 'Movies')
    expect(await sweep()).toBe(4)
    expect((await readIndex(ctx, 'Movies')).matter).toEqual(settled.matter)
  })

  it('rescans every library once after the feed format changes, writing only the feeds that came out different [spec: media-library/feed-format-rescan]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    await ctx.add('Movies', 'Dune (2021).mkv')
    await ctx.add('Movies', 'Dune (2021).zh-CN.ass')
    const shows = await ctx.add('', 'Shows', 'folder')
    await ctx.add('Shows', 'Severance.S01E01.mkv')
    expect((await ctx.createLibrary(movies.id)).status).toBe(201)
    expect((await ctx.createLibrary(shows.id)).status).toBe(201)
    expect(await waitForScans(ctx.db, ctx.orgId)).toHaveLength(2)

    // Leave both libraries as a scan under the previous feed format left them:
    // the stored fingerprint is the bare subtree fingerprint, and the Movies
    // index holds that format's feed, without attachments, under its digest.
    const repo = createMediaLibraryRepo(ctx.db)
    for (const folder of [movies, shows]) {
      const previous = await repo.fingerprint(ctx.orgId, folder.name)
      await ctx.db.run(sql`UPDATE media_libraries SET fingerprint = ${previous} WHERE folder_id = ${folder.id}`)
    }
    const stale = await readIndex(ctx, 'Movies')
    const previousFeed = { ...stale.feed, items: stale.feed.items.map((item) => ({ ...item, attachments: [] })) }
    objects.set(stale.matter.object, new TextEncoder().encode(JSON.stringify(previousFeed)))
    await ctx.db.run(sql`UPDATE media_libraries SET index_digest = 'previous-format' WHERE folder_id = ${movies.id}`)
    const shown = await readIndex(ctx, 'Shows')

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    const jobs = await waitForScans(ctx.db, ctx.orgId)
    expect(jobs.map((job) => job.status)).toEqual(['completed', 'completed', 'completed', 'completed'])
    expect((await readIndex(ctx, 'Movies')).feed.items.map((item) => item.attachments.map(({ url }) => url))).toEqual([
      ['Dune%20(2021).mkv', 'Dune%20(2021).zh-CN.ass'],
    ])
    // The Shows feed came out the same, so its index keeps its version.
    expect((await readIndex(ctx, 'Shows')).matter).toEqual(shown.matter)

    // One rescan per library: the next sweep skips both again.
    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    expect(await scanJobs(ctx.db, ctx.orgId)).toHaveLength(4)
  })

  it('publishes the tmdb id of a video from its file metadata at the next sweep, and nothing else from it [spec: media-library/index-tmdb-from-metadata]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const sintel = await ctx.add('Movies/Sintel (2010)', 'Sintel.2010.480p.mp4')
    await ctx.add('Movies', 'Dune (2021).mkv')
    expect((await ctx.createLibrary(movies.id)).status).toBe(201)
    await waitForScans(ctx.db, ctx.orgId)
    const before = await readIndex(ctx, 'Movies')
    expect(before.feed.items.map((item) => item._media)).toEqual([
      { type: 'movie', title: 'Dune', year: 2021 },
      { type: 'movie', title: 'Sintel', year: 2010 },
    ])

    // Age the rows so the metadata write lands in a later second than the fingerprint saw.
    await ctx.db.run(sql`UPDATE matters SET updated_at = updated_at - 60 WHERE org_id = ${ctx.orgId}`)
    const written = await ctx.matters.setMediaMetadata(
      ctx.orgId,
      sintel.id,
      {
        kind: 'movie',
        tmdb: { id: 45745, type: 'movie' },
        title: '寻龙记',
        originalTitle: 'Sintel',
        year: 2010,
        overview: 'A lonely young woman searches for her baby dragon.',
        genres: ['Animation'],
        runtime: 15,
        poster: 'poster00000000000000000',
      },
      { onlyIfAbsent: false },
    )
    expect(written).toBe(true)
    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    const jobs = await waitForScans(ctx.db, ctx.orgId)
    expect(jobs.map((job) => job.status)).toEqual(['completed', 'completed'])

    const after = await readIndex(ctx, 'Movies')
    expect(after.feed.items.map((item) => [item.content_text, item.title, item._media])).toEqual([
      ['Dune (2021).mkv', 'Dune', { type: 'movie', title: 'Dune', year: 2021 }],
      [
        'Sintel (2010)/Sintel.2010.480p.mp4',
        'Sintel',
        { type: 'movie', title: 'Sintel', year: 2010, tmdb: { id: 45745, type: 'movie' } },
      ],
    ])
    const text = new TextDecoder().decode(objects.get(after.matter.object))
    expect(text).not.toContain('寻龙记')
    expect(text).not.toContain('poster00000000000000000')
  })

  it('publishes the tmdb id an editor sets, and drops it once they clear it, at the next sweep [spec: file-metadata/editor-match] [spec: file-metadata/editor-clear]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const upload = await ctx.add('Movies', 'my-upload.mp4')
    expect((await ctx.createLibrary(movies.id)).status).toBe(201)
    await waitForScans(ctx.db, ctx.orgId)
    const tmdbIds = async () => (await readIndex(ctx, 'Movies')).feed.items.map((item) => item._media?.tmdb)
    // A write in the same second as the last fingerprint leaves it as it was
    // (ADR 0015), so the rows are aged after each write, each time further.
    let age = 0
    const sweep = async () => {
      age += 60
      await ctx.db.run(sql`UPDATE matters SET updated_at = updated_at - ${age} WHERE org_id = ${ctx.orgId}`)
      await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
      await waitForScans(ctx.db, ctx.orgId)
    }
    const url = `/api/objects/${upload.id}/metadata/media`

    const match = { kind: 'movie', tmdb: { id: 45745, type: 'movie' }, title: 'Sintel', year: 2010 }
    const put = await ctx.app.request(url, { method: 'PUT', headers: ctx.headers, body: JSON.stringify(match) })
    expect(put.status).toBe(200)
    await sweep()
    expect(await tmdbIds()).toEqual([{ id: 45745, type: 'movie' }])

    expect((await ctx.app.request(url, { method: 'DELETE', headers: ctx.headers })).status).toBe(204)
    await sweep()
    expect(await tmdbIds()).toEqual([undefined])
  })

  it('offers no server-side scraping endpoints or settings [spec: media-library/no-server-scraping]', async () => {
    const site = await createTestApp()
    const admin = await adminHeaders(site.app)
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const created = await ctx.createLibrary(movies.id)
    expect(created.status).toBe(201)
    const library = (await created.json()) as Record<string, unknown>
    expect(library).not.toHaveProperty('scraping')

    const scrape = await ctx.app.request(`/api/media-libraries/${library.id}/scrapes`, {
      method: 'POST',
      headers: ctx.headers,
    })
    expect(scrape.status).toBe(404)
    const settings = await site.app.request('/api/site/settings', { headers: admin })
    expect(settings.status).toBe(200)
    expect(await settings.json()).not.toHaveProperty('mediaScraping')
    const update = await site.app.request('/api/site/settings/media-scraping', {
      method: 'PUT',
      headers: { ...admin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'en-US', tmdbAccessToken: 'token' }),
    })
    expect(update.status).toBe(404)
    const spec = (await (await ctx.app.request('/api/openapi.json')).json()) as { paths: Record<string, unknown> }
    expect(Object.keys(spec.paths).filter((path) => /scrap/i.test(path))).toEqual([])
  })

  it('keeps the library when its first scan cannot be queued and lets the sweep scan it [spec: media-library/first-scan-enqueue-failure]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    await ctx.add('Movies', 'Dune (2021).mkv')
    vi.spyOn(ctx.deps.backgroundJobs, 'createMany').mockRejectedValueOnce(new Error('D1 unavailable'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    const created = await ctx.createLibrary(movies.id)
    expect(created.status).toBe(201)
    const library = (await created.json()) as { id: string; scanning: boolean }
    expect(library.scanning).toBe(false)
    expect(error).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`library=${library.id}.*D1 unavailable`)))

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    expect(await waitForScans(ctx.db, ctx.orgId)).toEqual([expect.objectContaining({ status: 'completed' })])
    expect((await readIndex(ctx, 'Movies')).feed.items.map((item) => item.title)).toEqual(['Dune'])
  })

  it('refuses a rescan while a scan holds the lease [spec: media-library/manual-rescan]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const created = (await (await ctx.createLibrary(movies.id)).json()) as { id: string }
    await waitForScans(ctx.db, ctx.orgId)

    const queued = await createBackgroundJobRepo(ctx.db).create({
      orgId: ctx.orgId,
      userId: ctx.userId,
      type: 'media_library_scan',
      metadata: { type: 'media_library_scan', libraryId: created.id },
    })
    const rescan = () =>
      ctx.app.request(`/api/media-libraries/${created.id}/scans`, { method: 'POST', headers: ctx.headers })

    const blocked = await rescan()
    expect(blocked.status).toBe(409)
    expect(await blocked.json()).toMatchObject({ error: { details: [{ reason: 'MEDIA_LIBRARY_SCAN_IN_PROGRESS' }] } })

    await ctx.db.run(
      sql`UPDATE background_jobs SET updated_at = ${Date.now() - 2 * 60 * 60 * 1000} WHERE id = ${queued.id}`,
    )
    const accepted = await rescan()
    expect(accepted.status).toBe(201)
    const job = (await accepted.json()) as { id: string; type: string }
    expect(job.type).toBe('media_library_scan')
    await expect(waitForJob(ctx.db, ctx.orgId, job.id)).resolves.toMatchObject({ status: 'completed' })
  })

  it('lets the sweep skip a library a rescan claimed after the sweep read it [spec: media-library/one-active-scan]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const created = (await (await ctx.createLibrary(movies.id)).json()) as { id: string }
    await waitForScans(ctx.db, ctx.orgId)
    await ctx.add('Movies', 'Dune (2021).mkv')
    const rescan = () =>
      ctx.app.request(`/api/media-libraries/${created.id}/scans`, { method: 'POST', headers: ctx.headers })
    const listForSweep = ctx.deps.mediaLibraries.listForSweep
    const responses: Response[] = []
    vi.spyOn(ctx.deps.mediaLibraries, 'listForSweep').mockImplementationOnce(async () => {
      const states = await listForSweep()
      responses.push(await rescan())
      return states
    })
    const dispatch = vi.spyOn(ctx.deps.jobQueue, 'dispatch').mockResolvedValue()
    const dispatchBatch = vi.spyOn(ctx.deps.jobQueue, 'dispatchBatch').mockResolvedValue()
    const error = vi.spyOn(console, 'error')

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })

    expect(responses.map((response) => response.status)).toEqual([201])
    expect(await activeScans(ctx.db, created.id)).toHaveLength(1)
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatchBatch).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('reports a scan in progress to a rescan the sweep beat to the insert [spec: media-library/one-active-scan]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const created = (await (await ctx.createLibrary(movies.id)).json()) as { id: string }
    await waitForScans(ctx.db, ctx.orgId)
    await ctx.add('Movies', 'Dune (2021).mkv')
    const get = ctx.deps.mediaLibraries.get
    vi.spyOn(ctx.deps.mediaLibraries, 'get').mockImplementationOnce(async (...args) => {
      const state = await get(...args)
      await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
      return state
    })
    vi.spyOn(ctx.deps.jobQueue, 'dispatchBatch').mockResolvedValue()

    const response = await ctx.app.request(`/api/media-libraries/${created.id}/scans`, {
      method: 'POST',
      headers: ctx.headers,
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { details: [{ reason: 'MEDIA_LIBRARY_SCAN_IN_PROGRESS' }] } })
    expect(await activeScans(ctx.db, created.id)).toHaveLength(1)
  })

  it('fails a rescan whose queue send failed so the next rescan is queued at once [spec: media-library/unsent-scan-releases-lease]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const created = (await (await ctx.createLibrary(movies.id)).json()) as { id: string }
    await waitForScans(ctx.db, ctx.orgId)
    vi.spyOn(ctx.deps.jobQueue, 'dispatch').mockRejectedValueOnce(new Error('queue unavailable'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const rescan = () =>
      ctx.app.request(`/api/media-libraries/${created.id}/scans`, { method: 'POST', headers: ctx.headers })

    expect((await rescan()).status).toBe(500)
    expect(await activeScans(ctx.db, created.id)).toEqual([])
    expect(
      (await scanJobs(ctx.db, ctx.orgId)).filter((job) => job.errorMessage === 'The scan could not be queued'),
    ).toHaveLength(1)

    const accepted = await rescan()
    expect(accepted.status).toBe(201)
    const job = (await accepted.json()) as { id: string }
    await expect(waitForJob(ctx.db, ctx.orgId, job.id)).resolves.toMatchObject({ status: 'completed' })
  })

  it('fails a sweep chunk whose queue send failed so the next sweep queues it at once [spec: media-library/unsent-scan-releases-lease]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    await ctx.add('Movies', 'Dune (2021).mkv')
    const library = await seedLibrary(ctx, movies.id, new Date())
    vi.spyOn(ctx.deps.jobQueue, 'dispatchBatch').mockRejectedValueOnce(new Error('queue unavailable'))
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    expect(await activeScans(ctx.db, library.id)).toEqual([])
    await expect(createMediaLibraryRepo(ctx.db).get(ctx.orgId, library.id)).resolves.toMatchObject({
      scanning: false,
    })

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    const jobs = await waitForScans(ctx.db, ctx.orgId)
    expect(jobs.map((job) => [job.status, job.errorMessage])).toEqual([
      ['completed', null],
      ['failed', 'The scan could not be queued'],
    ])
    expect((await readIndex(ctx, 'Movies')).feed.items.map((item) => item.title)).toEqual(['Dune'])
  })

  it('fails the scans a sweep chunk created when expiring a lapsed lease fails [spec: media-library/unsent-scan-releases-lease]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const shows = await ctx.add('', 'Shows', 'folder')
    const free = await seedLibrary(ctx, movies.id, new Date())
    const busy = await seedLibrary(ctx, shows.id, new Date(Date.now() - 1000))
    const stale = await createBackgroundJobRepo(ctx.db).create({
      orgId: ctx.orgId,
      userId: ctx.userId,
      type: 'media_library_scan',
      metadata: { type: 'media_library_scan', libraryId: busy.id },
    })
    await ctx.db.run(
      sql`UPDATE background_jobs SET updated_at = ${Date.now() - 2 * 60 * 60 * 1000} WHERE id = ${stale.id}`,
    )
    vi.spyOn(ctx.deps.mediaLibraries, 'expireScanLeases').mockRejectedValueOnce(new Error('D1 unavailable'))
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })

    expect(await activeScans(ctx.db, free.id)).toEqual([])
    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    expect(await activeScans(ctx.db, free.id)).toHaveLength(1)
    expect(await activeScans(ctx.db, busy.id)).toHaveLength(1)
    expect(await activeScans(ctx.db, busy.id)).not.toEqual([{ id: stale.id }])
  })

  it('rejects overlapping libraries and non-folders [spec: media-library/no-nesting]', async () => {
    const ctx = await setup()
    const media = await ctx.add('', 'Media', 'folder')
    const movies = await ctx.add('Media', 'Movies', 'folder')
    const other = await ctx.add('', 'Other', 'folder')
    const inner = await ctx.add('Other', 'Inner', 'folder')
    const archive = await ctx.add('', 'Archive', 'folder')
    const old = await ctx.add('Archive', 'Old', 'folder')
    const file = await ctx.add('', 'clip.mkv')

    expect((await ctx.createLibrary(media.id)).status).toBe(201)
    expect((await ctx.createLibrary(inner.id)).status).toBe(201)
    expect((await ctx.createLibrary(old.id)).status).toBe(201)
    await ctx.matters.trash(ctx.orgId, old.id)
    const reasons = []
    for (const id of [movies.id, other.id, media.id, archive.id]) {
      const res = await ctx.createLibrary(id)
      expect(res.status).toBe(409)
      reasons.push(((await res.json()) as { error: { details: { reason: string }[] } }).error.details[0].reason)
    }
    expect(reasons).toEqual([
      'MEDIA_LIBRARY_NESTED',
      'MEDIA_LIBRARY_NESTED',
      'MEDIA_LIBRARY_EXISTS',
      'MEDIA_LIBRARY_NESTED',
    ])
    expect((await ctx.createLibrary(file.id)).status).toBe(400)
    expect((await ctx.createLibrary('missing-folder')).status).toBe(404)
  })

  it('skips trashed library folders and drops libraries whose folder was purged [spec: media-library/sweep-lifecycle]', async () => {
    const ctx = await setup()
    const trashed = await ctx.add('', 'Trashed', 'folder')
    const purged = await ctx.add('', 'Purged', 'folder')
    const trashedLibrary = (await (await ctx.createLibrary(trashed.id)).json()) as { id: string }
    const purgedLibrary = (await (await ctx.createLibrary(purged.id)).json()) as { id: string }
    await waitForScans(ctx.db, ctx.orgId)

    await ctx.add('Trashed', 'New.Movie.2024.mkv')
    await ctx.matters.trash(ctx.orgId, trashed.id)
    const purgeIds = (await ctx.matters.collectForPurge(ctx.orgId, purged.id))?.map((matter) => matter.id) ?? []
    await ctx.matters.purge(ctx.orgId, purgeIds)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`library=${purgedLibrary.id}`))

    expect(await scanJobs(ctx.db, ctx.orgId)).toHaveLength(2)
    const libraries = createMediaLibraryRepo(ctx.db)
    await expect(libraries.get(ctx.orgId, trashedLibrary.id)).resolves.toMatchObject({ folder: { trashed: true } })
    await expect(libraries.get(ctx.orgId, purgedLibrary.id)).resolves.toBeNull()
  })

  it('keeps existing libraries visible and removable without a Pro or Business license [spec: media-library/requires-license]', async () => {
    const ctx = await setup({ licensed: false })
    const movies = await ctx.add('', 'Movies', 'folder')
    const shows = await ctx.add('', 'Shows', 'folder')
    const library = await seedLibrary(ctx, shows.id, new Date())

    const create = await ctx.createLibrary(movies.id)
    const rescan = await ctx.app.request(`/api/media-libraries/${library.id}/scans`, {
      method: 'POST',
      headers: ctx.headers,
    })
    expect([create.status, rescan.status]).toEqual([402, 402])
    expect(await create.json()).toMatchObject({
      error: { details: [{ reason: 'FEATURE_NOT_AVAILABLE', metadata: { feature: 'media_library' } }] },
    })
    expect(await scanJobs(ctx.db, ctx.orgId)).toEqual([])

    const list = await ctx.app.request('/api/media-libraries', { headers: ctx.headers })
    expect(list.status).toBe(200)
    expect(((await list.json()) as { items: unknown[] }).items).toEqual([
      expect.objectContaining({ id: library.id, folderPath: 'Shows' }),
    ])
    const removed = await ctx.app.request(`/api/media-libraries/${library.id}`, {
      method: 'DELETE',
      headers: ctx.headers,
    })
    expect(removed.status).toBe(204)
    expect(await ctx.db.all(sql`SELECT id FROM media_libraries`)).toEqual([])
    await expect(readIndex(ctx, 'Shows')).rejects.toThrow('library.json not found')
  })

  it('leaves libraries unscanned when the instance is not entitled [spec: media-library/sweep-requires-license]', async () => {
    const ctx = await setup({ licensed: false })
    const movies = await ctx.add('', 'Movies', 'folder')
    const library = await createMediaLibraryRepo(ctx.db).create({
      orgId: ctx.orgId,
      folderId: movies.id,
      createdByUserId: ctx.userId,
      createdBy: { type: 'user', ref: ctx.userId, issuer: null },
    })
    if (!library) throw new Error('library not created')
    await ctx.add('Movies', 'Dune (2021).mkv')

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })

    expect(await scanJobs(ctx.db, ctx.orgId)).toEqual([])
    await expect(createMediaLibraryRepo(ctx.db).get(ctx.orgId, library.id)).resolves.toMatchObject({
      fingerprint: null,
    })
  })

  it('trusts only certificates from the configured cloud when sweeping [spec: media-library/sweep-requires-license]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    expect((await ctx.createLibrary(movies.id)).status).toBe(201)
    await waitForScans(ctx.db, ctx.orgId)
    await ctx.add('Movies', 'Dune (2021).mkv')

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: 'https://staging-cloud.example' })
    expect(await scanJobs(ctx.db, ctx.orgId)).toHaveLength(1)

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    expect(await scanJobs(ctx.db, ctx.orgId)).toHaveLength(2)
  })

  it('lets only workspace editors mark folders [spec: media-library/editor-only]', async () => {
    const ctx = await setup()
    const teamId = 'media-team'
    await ctx.db.run(sql`
      INSERT INTO organization (id, name, slug, metadata) VALUES (${teamId}, 'Media Team', ${teamId}, '{"type":"team"}')
    `)
    const viewerEmail = 'media-viewer@example.com'
    const viewerSession = await authedHeaders(ctx.app, viewerEmail)
    await ctx.db.run(sql`
      INSERT INTO member (id, organization_id, user_id, role)
      SELECT 'media-team-viewer', ${teamId}, id, 'viewer' FROM user WHERE email = ${viewerEmail}
    `)
    const active = await ctx.app.request('/api/auth/organization/set-active', {
      method: 'POST',
      headers: { ...viewerSession, 'Content-Type': 'application/json' },
      body: JSON.stringify({ organizationId: teamId }),
    })
    const cookie = active.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ')
    const body = JSON.stringify({ folderId: 'any-folder' })

    const viewer = await ctx.app.request('/api/media-libraries', {
      method: 'POST',
      headers: { ...viewerSession, Cookie: cookie || viewerSession.Cookie, 'Content-Type': 'application/json' },
      body,
    })
    const anonymous = await ctx.app.request('/api/media-libraries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })

    expect([viewer.status, anonymous.status]).toEqual([403, 401])
  })

  it('rejects libraries when background jobs are disabled [spec: media-library/jobs-disabled]', async () => {
    const ctx = await setup({ env: { ZPAN_ARCHIVE_JOBS_ENABLED: 'false' } })
    const movies = await ctx.add('', 'Movies', 'folder')

    expect((await ctx.createLibrary(movies.id)).status).toBe(503)
    expect(await ctx.db.all(sql`SELECT id FROM media_libraries`)).toEqual([])
  })
  it('scans the older of two overlapping libraries and fails the newer one [spec: media-library/overlap-after-move]', async () => {
    const ctx = await setup()
    const media = await ctx.add('', 'Media', 'folder')
    const movies = await ctx.add('Media', 'Movies', 'folder')
    await ctx.add('Media/Movies', 'Dune (2021).mkv')
    const older = await seedLibrary(ctx, media.id, new Date(Date.now() - 60_000))
    const newer = await seedLibrary(ctx, movies.id, new Date())

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    const jobs = await waitForScans(ctx.db, ctx.orgId)

    const jobFor = (libraryId: string) => jobs.find((job) => job.metadata?.libraryId === libraryId)
    expect(jobFor(older.id)).toMatchObject({ status: 'completed' })
    expect(jobFor(newer.id)).toMatchObject({
      status: 'failed',
      errorMessage: 'Media library overlaps the older media library at "Media"',
    })
    expect((await readIndex(ctx, 'Media')).feed.items.map((item) => item.title)).toEqual(['Dune'])
    expect((await readIndex(ctx, 'Media/Movies')).feed.items).toEqual([])

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    expect(await scanJobs(ctx.db, ctx.orgId)).toHaveLength(2)
  })

  it('keeps queueing other chunks when one chunk of scans cannot be queued [spec: media-library/sweep-isolates-failures]', async () => {
    const ctx = await setup()
    const libraries = []
    for (let i = 0; i < 101; i++) {
      const folder = await ctx.add('', `Library ${i}`, 'folder')
      libraries.push(await seedLibrary(ctx, folder.id, new Date(Date.now() - i * 1000)))
    }
    vi.spyOn(ctx.deps.jobQueue, 'dispatchBatch').mockRejectedValueOnce(new Error('queue unavailable'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })).resolves.toBeUndefined()

    const logged = error.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('media_library.sweep.enqueue_error'))
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain('queue unavailable')
    const failed = new Set(/libraries=(\S+)/.exec(logged[0])?.[1].split(','))
    expect(failed.size).toBe(100)
    const queued = libraries.filter((library) => !failed.has(library.id))
    expect(queued).toHaveLength(1)
    const jobs = await ctx.db.all<{ id: string; libraryId: string }>(
      sql`SELECT id, json_extract(metadata, '$.libraryId') AS libraryId FROM background_jobs`,
    )
    const queuedJob = jobs.find((job) => job.libraryId === queued[0].id)
    if (!queuedJob) throw new Error('no scan job for the library in the chunk that was queued')
    expect(await waitForJob(ctx.db, ctx.orgId, queuedJob.id)).toMatchObject({ status: 'completed' })
  })

  it('still queues changed libraries when deleting dead ones fails [spec: media-library/sweep-isolates-failures]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const gone = await ctx.add('', 'Gone', 'folder')
    const changed = await seedLibrary(ctx, movies.id, new Date(Date.now() - 60_000))
    const dead = await seedLibrary(ctx, gone.id, new Date())
    const index = await ctx.matters.findActiveConflict(ctx.orgId, 'Gone', 'library.json')
    if (!index) throw new Error('index missing')
    await ctx.matters.update(index.id, ctx.orgId, { name: 'old-library.json' })
    vi.spyOn(ctx.deps.mediaLibraries, 'deleteMany').mockRejectedValueOnce(new Error('D1 unavailable'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })

    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`media_library.sweep.delete_error libraries=${dead.id} .*D1 unavailable`)),
    )
    const jobs = await waitForScans(ctx.db, ctx.orgId)
    expect(jobs.map((job) => [job.metadata?.libraryId, job.status])).toEqual([[changed.id, 'completed']])
  })

  it('retries a scan that failed on a transient error at the next sweep [spec: media-library/transient-scan-retry]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    await ctx.add('Movies', 'Dune (2021).mkv')
    const put = vi.mocked(S3Service.prototype.putObject)
    const store = put.getMockImplementation()
    if (!store) throw new Error('putObject is not mocked')
    put.mockImplementationOnce(store).mockRejectedValueOnce(new Error('S3 unavailable'))

    expect((await ctx.createLibrary(movies.id)).status).toBe(201)
    expect(await waitForScans(ctx.db, ctx.orgId)).toEqual([
      expect.objectContaining({ status: 'failed', errorMessage: 'S3 unavailable' }),
    ])

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    const jobs = await waitForScans(ctx.db, ctx.orgId)
    expect(jobs.map((job) => job.status).sort()).toEqual(['completed', 'failed'])
    expect((await readIndex(ctx, 'Movies')).feed.items.map((item) => item.title)).toEqual(['Dune'])
  })

  it('completes a rescan when the previous index object cannot be deleted [spec: media-library/index-cleanup-failure]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    expect((await ctx.createLibrary(movies.id)).status).toBe(201)
    await waitForScans(ctx.db, ctx.orgId)
    const before = await readIndex(ctx, 'Movies')

    await ctx.add('Movies', 'Dune (2021).mkv')
    vi.mocked(S3Service.prototype.deleteObject).mockRejectedValueOnce(new Error('S3 unavailable'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })

    const jobs = await waitForScans(ctx.db, ctx.orgId)
    expect(jobs.map((job) => job.status)).toEqual(['completed', 'completed'])
    expect((await readIndex(ctx, 'Movies')).feed.items.map((item) => item.title)).toEqual(['Dune'])
    expect(error).toHaveBeenCalledWith(expect.stringContaining(before.matter.object))
  })

  it.each([
    ['a user file', 'library.json', 'file'],
    ['a case-variant folder', 'Library.json', 'folder'],
  ] as const)('refuses a folder that already holds %s named library.json [spec: media-library/index-name-occupied]', async (_label, name, kind) => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const occupant = await ctx.add('Movies', name, kind)

    const res = await ctx.createLibrary(movies.id)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: { details: [{ reason: 'MEDIA_LIBRARY_INDEX_OCCUPIED' }] } })
    expect(await ctx.db.all(sql`SELECT id FROM media_libraries`)).toEqual([])
    expect(await scanJobs(ctx.db, ctx.orgId)).toEqual([])
    expect(await ctx.matters.findActiveConflict(ctx.orgId, 'Movies', 'library.json')).toMatchObject({
      id: occupant.id,
      type: occupant.type,
      object: occupant.object,
    })
    expect(S3Service.prototype.putObject).not.toHaveBeenCalled()
  })

  it('turns a library off when its library.json is deleted over WebDAV [spec: media-library/index-removed]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    await ctx.add('Movies', 'Dune (2021).mkv')
    const created = (await (await ctx.createLibrary(movies.id)).json()) as { id: string }
    await waitForScans(ctx.db, ctx.orgId)

    const dav = await webDavKey(ctx, ['read', 'delete'])
    const deleted = await ctx.app.request(`/dav/${ctx.slug}/Movies/library.json`, { method: 'DELETE', headers: dav })
    expect(deleted.status).toBe(204)
    await ctx.add('Movies', 'Arrival (2016).mkv')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })

    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(`library=${created.id} org=${ctx.orgId} reason=index_removed`),
    )
    await expect(createMediaLibraryRepo(ctx.db).get(ctx.orgId, created.id)).resolves.toBeNull()
    expect(await scanJobs(ctx.db, ctx.orgId)).toHaveLength(1)
    expect(await ctx.matters.findActiveConflict(ctx.orgId, 'Movies', 'library.json')).toBeNull()
  })

  it('ends a queued scan without recreating an index that was removed [spec: media-library/index-removed]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    const library = await seedLibrary(ctx, movies.id, new Date())
    const index = await ctx.matters.findActiveConflict(ctx.orgId, 'Movies', 'library.json')
    if (!index) throw new Error('index missing')
    await ctx.matters.update(index.id, ctx.orgId, { name: 'old-library.json' })
    vi.mocked(S3Service.prototype.putObject).mockClear()

    const rescan = await ctx.app.request(`/api/media-libraries/${library.id}/scans`, {
      method: 'POST',
      headers: ctx.headers,
    })
    expect(rescan.status).toBe(201)

    expect(await waitForScans(ctx.db, ctx.orgId)).toEqual([
      expect.objectContaining({
        status: 'failed',
        errorMessage: 'Media library index was removed, so the library was turned off',
      }),
    ])
    await expect(createMediaLibraryRepo(ctx.db).get(ctx.orgId, library.id)).resolves.toBeNull()
    expect(await ctx.matters.findActiveConflict(ctx.orgId, 'Movies', 'library.json')).toBeNull()
    expect(S3Service.prototype.putObject).not.toHaveBeenCalled()
  })

  it('holds the scan lease through a listing that outlasts it [spec: media-library/scan-holds-lease]', async () => {
    const ctx = await setup()
    const movies = await ctx.add('', 'Movies', 'folder')
    await ctx.add('Movies', 'Dune (2021).mkv')
    const library = await seedLibrary(ctx, movies.id, new Date())
    const listVideoFilesPage = ctx.deps.mediaLibraries.listVideoFilesPage
    vi.spyOn(ctx.deps.mediaLibraries, 'listVideoFilesPage').mockImplementation(async (...args) => {
      const files = await listVideoFilesPage(...args)
      await ctx.db.run(sql`UPDATE background_jobs SET updated_at = ${Date.now() - 2 * 60 * 60 * 1000}`)
      return files
    })
    const scanningAtWrite: boolean[] = []
    vi.mocked(S3Service.prototype.putObject).mockImplementationOnce(async (_storage, _key, body) => {
      const bytes = await new Response(body as ReadableStream).arrayBuffer()
      scanningAtWrite.push((await createMediaLibraryRepo(ctx.db).get(ctx.orgId, library.id))?.scanning ?? false)
      return bytes.byteLength
    })

    await sweepMediaLibraries(ctx.deps, { cloudBaseUrl: ZPAN_CLOUD_URL_DEFAULT })
    await waitForScans(ctx.db, ctx.orgId)

    expect(scanningAtWrite).toEqual([true])
  })
})
