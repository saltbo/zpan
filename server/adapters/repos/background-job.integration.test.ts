import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createTestApp } from '../../test/setup.js'
import { createBackgroundJobRepo } from './background-job'

describe('background job service', () => {
  it('creates, lists, and reads jobs with generic metadata and progress', async () => {
    const { db } = await createTestApp()
    const job = await createBackgroundJobRepo(db).create({
      orgId: 'org-service',
      userId: 'user-service',
      type: 'remote_download',
      targetFolder: 'folder-1',
      targetPath: '/downloads/file.zip',
      metadata: { sourceUrl: 'https://example.com/file.zip' },
      progress: { inputBytes: 1024, currentFilename: 'file.zip' },
    })

    const listed = await createBackgroundJobRepo(db).list('org-service', {
      type: 'remote_download',
      pageSize: 10,
    })
    const loaded = await createBackgroundJobRepo(db).get('org-service', job.id)

    expect(listed).toMatchObject({ nextBoundary: null, items: [{ id: job.id }] })
    expect(loaded).toMatchObject({
      id: job.id,
      type: 'remote_download',
      targetFolder: 'folder-1',
      targetPath: '/downloads/file.zip',
      metadata: { sourceUrl: 'https://example.com/file.zip' },
      progress: { inputBytes: 1024, currentFilename: 'file.zip' },
    })
  })

  it('summarizes active jobs without loading their rows', async () => {
    const { db } = await createTestApp()
    const repo = createBackgroundJobRepo(db)
    const queued = await repo.create({
      orgId: 'org-summary',
      userId: 'user-summary',
      type: 'remote_download',
      progress: { processedBytes: 10 },
    })
    const completed = await repo.create({
      orgId: 'org-summary',
      userId: 'user-summary',
      type: 'archive_compress',
      progress: { processedBytes: 20 },
    })
    await repo.update('org-summary', completed.id, { status: 'completed' })

    const before = await repo.activeSummary('org-summary')
    await repo.update('org-summary', queued.id, { progress: { processedBytes: 11 } })
    const after = await repo.activeSummary('org-summary')

    expect(before.count).toBe(1)
    expect(after.count).toBe(1)
    expect(after.fingerprint).not.toBe(before.fingerprint)
  })

  it('continues a keyset page without duplicates', async () => {
    const { db } = await createTestApp()
    const repo = createBackgroundJobRepo(db)
    for (const type of ['archive_compress', 'archive_extract', 'remote_download'] as const) {
      await repo.create({ orgId: 'org-page', userId: 'user-page', type })
    }

    const first = await repo.list('org-page', { pageSize: 1 })
    const rest = await repo.list('org-page', { pageSize: 10, after: first.nextBoundary ?? undefined })
    const ids = [...first.items, ...rest.items].map((job) => job.id)

    expect(first.nextBoundary).not.toBeNull()
    expect(ids).toHaveLength(3)
    expect(new Set(ids)).toHaveLength(3)
  })

  it('updates nullable fields and terminal timestamps explicitly', async () => {
    const { db } = await createTestApp()
    const job = await createBackgroundJobRepo(db).create({
      orgId: 'org-update',
      userId: 'user-update',
      type: 'archive_compress',
      progress: { currentFilename: 'old.txt' },
    })
    await createBackgroundJobRepo(db).update('org-update', job.id, {
      status: 'failed',
      errorMessage: 'first_failure',
      progress: { currentFilename: null },
      resultMetadata: { attempted: true },
    })

    const updated = await createBackgroundJobRepo(db).update('org-update', job.id, {
      errorMessage: null,
      resultMetadata: null,
    })

    expect(updated.status).toBe('failed')
    expect(updated.finishedAt).not.toBeNull()
    expect(updated.errorMessage).toBeNull()
    expect(updated.resultMetadata).toBeNull()
    expect(updated.progress.currentFilename).toBeNull()
  })

  it('cancels active cancelable jobs and rejects unsupported cancellation', async () => {
    const { db } = await createTestApp()
    const cancelable = await createBackgroundJobRepo(db).create({
      orgId: 'org-cancel',
      userId: 'user-cancel',
      type: 'archive_extract',
    })
    const blocked = await createBackgroundJobRepo(db).create({
      orgId: 'org-cancel',
      userId: 'user-cancel',
      type: 'archive_extract',
      cancelable: false,
    })

    await expect(createBackgroundJobRepo(db).cancel('org-cancel', cancelable.id)).resolves.toMatchObject({
      status: 'canceled',
    })
    await expect(createBackgroundJobRepo(db).cancel('org-cancel', blocked.id)).rejects.toMatchObject({
      code: 'not_cancelable',
    })
  })

  it('creates retries only for failed retryable jobs', async () => {
    const { db } = await createTestApp()
    const retryable = await createBackgroundJobRepo(db).create({
      orgId: 'org-retry',
      userId: 'user-retry',
      type: 'archive_extract',
      retryable: true,
    })
    const notRetryable = await createBackgroundJobRepo(db).create({
      orgId: 'org-retry',
      userId: 'user-retry',
      type: 'archive_extract',
    })
    await createBackgroundJobRepo(db).update('org-retry', retryable.id, { status: 'failed', errorMessage: 'bad_zip' })
    await createBackgroundJobRepo(db).update('org-retry', notRetryable.id, {
      status: 'failed',
      errorMessage: 'bad_zip',
    })

    const retry = await createBackgroundJobRepo(db).retry('org-retry', retryable.id)

    expect(retry).toMatchObject({ status: 'queued', retriedFromJobId: retryable.id, errorMessage: null })
    await expect(createBackgroundJobRepo(db).retry('org-retry', notRetryable.id)).rejects.toMatchObject({
      code: 'not_retryable',
    })
  })
})

describe('createMany', () => {
  it('skips a scan the active-scan unique index rejects and records changes only for created jobs', async () => {
    const { db } = await createTestApp()
    const repo = createBackgroundJobRepo(db)
    const scan = (libraryId: string) => ({
      orgId: 'org-scan',
      userId: 'user-scan',
      type: 'media_library_scan' as const,
      metadata: { type: 'media_library_scan', libraryId },
    })
    const active = await repo.create(scan('lib-busy'))

    const created = await repo.createMany([scan('lib-busy'), scan('lib-free')])

    expect(created.map((job) => job.metadata?.libraryId)).toEqual(['lib-free'])
    const changes = await db.all<{ resourceId: string }>(
      sql`SELECT resource_id AS resourceId FROM resource_changes WHERE resource_type = 'background_job' ORDER BY sequence`,
    )
    expect(changes.map((change) => change.resourceId)).toEqual([active.id, created[0].id])
  })
})
