import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DirType, ObjectStatus } from '../../../shared/constants'
import { authedHeaders, createTestApp } from '../../test/setup'
import { expectStorageUsageConsistent } from '../../test/storage-usage-consistency'
import { createMatterRepo } from './matter'

// A file trashed before its folder is its own trash entry (#864): restoring the
// folder leaves it in the trash, and while the folder is trashed it is listed
// and restorable on its own.

async function setup() {
  const test = await createTestApp()
  await authedHeaders(test.app, 'nesting@example.com')
  const orgRows = await test.db.all<{ id: string }>(sql`SELECT id FROM organization LIMIT 1`)
  const orgId = orgRows[0].id
  const now = Date.now()
  await test.db.run(sql`
    INSERT INTO storages (
      id, bucket, endpoint, region, access_key, secret_key, file_path, custom_host,
      capacity, used, status, created_at, updated_at
    ) VALUES ('storage-1', 'bucket', 'https://s3.example.com', 'auto', 'key', 'secret', '', '', 0, 0, 'active', ${now}, ${now})
  `)
  const matter = createMatterRepo(test.db)
  const create = (name: string, parent: string, dirtype: number = DirType.FILE) =>
    matter.create({
      orgId,
      name,
      type: dirtype === DirType.FILE ? 'text/plain' : 'folder',
      size: dirtype === DirType.FILE ? 10 : 0,
      dirtype,
      parent,
      object: dirtype === DirType.FILE ? `${parent}/${name}` : '',
      storageId: 'storage-1',
      status: ObjectStatus.ACTIVE,
    })
  const alpha = await create('alpha', '', DirType.USER_FOLDER)
  const report = await create('report.txt', 'alpha')
  const kept = await create('report (1).txt', 'alpha')
  return { db: test.db, orgId, matter, alpha, report, kept }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('an item trashed before its folder', () => {
  it('stays in the trash when the folder is restored [spec: objects/restore-folder-keeps-earlier-trashed]', async () => {
    const { db, orgId, matter, alpha, report, kept } = await setup()
    await matter.trash(orgId, report.id)
    await matter.trash(orgId, alpha.id)

    await matter.restore(orgId, alpha.id)

    expect((await matter.get(alpha.id, orgId))?.trashedAt).toBeNull()
    expect((await matter.get(kept.id, orgId))?.trashedAt).toBeNull()
    expect((await matter.get(report.id, orgId))?.trashedAt).not.toBeNull()
    expect((await matter.listTrashedRoots(orgId)).map((m) => m.id)).toEqual([report.id])
    expect((await matter.listTrashedRootPage(orgId, { pageSize: 10 })).items.map((m) => m.id)).toEqual([report.id])
    await expectStorageUsageConsistent(db, orgId, 'restore folder keeps earlier-trashed child')
  })

  it('is listed as its own entry while its folder is in the trash [spec: objects/list-trashed-earlier-child]', async () => {
    const { orgId, matter, alpha, report } = await setup()
    await matter.trash(orgId, report.id)
    await matter.trash(orgId, alpha.id)

    expect((await matter.listTrashedRootPage(orgId, { pageSize: 10 })).items.map((m) => m.id)).toEqual([
      alpha.id,
      report.id,
    ])
    expect((await matter.listTrashedRoots(orgId)).map((m) => m.id)).toEqual([alpha.id, report.id])
  })

  it('is listed separately even when trashed in the same millisecond as its folder', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-30T10:00:00Z'))
    const { orgId, matter, alpha, report } = await setup()
    await matter.trash(orgId, report.id)
    await matter.trash(orgId, alpha.id)

    expect((await matter.listTrashedRootPage(orgId, { pageSize: 10 })).items.map((m) => m.id)).toEqual([
      alpha.id,
      report.id,
    ])
  })

  it('restored on its own while its folder is trashed lands at the drive root [spec: objects/restore-into-trashed-folder]', async () => {
    const { db, orgId, matter, alpha, report, kept } = await setup()
    await matter.trash(orgId, report.id)
    await matter.trash(orgId, alpha.id)

    const restored = await matter.restore(orgId, report.id)

    expect(restored).toMatchObject({ id: report.id, parent: '', name: 'report.txt', trashedAt: null })
    expect(await matter.get(report.id, orgId)).toMatchObject({ parent: '', trashedAt: null })
    expect((await matter.get(alpha.id, orgId))?.trashedAt).not.toBeNull()
    expect((await matter.get(kept.id, orgId))?.trashedAt).not.toBeNull()
    expect((await matter.listTrashedRoots(orgId)).map((m) => m.id)).toEqual([alpha.id])
    await expectStorageUsageConsistent(db, orgId, 'restore earlier-trashed child to root')
  })

  it('restored folder lands at the root with its own subtree only', async () => {
    const { db, orgId, matter, alpha } = await setup()
    const inner = await matter.create({
      orgId,
      name: 'inner',
      type: 'folder',
      size: 0,
      dirtype: DirType.USER_FOLDER,
      parent: 'alpha',
      object: '',
      storageId: 'storage-1',
      status: ObjectStatus.ACTIVE,
    })
    const deep = await matter.create({
      orgId,
      name: 'deep.txt',
      type: 'text/plain',
      size: 7,
      dirtype: DirType.FILE,
      parent: 'alpha/inner',
      object: 'alpha/inner/deep.txt',
      storageId: 'storage-1',
      status: ObjectStatus.ACTIVE,
    })
    const older = await matter.create({
      orgId,
      name: 'older.txt',
      type: 'text/plain',
      size: 3,
      dirtype: DirType.FILE,
      parent: 'alpha/inner',
      object: 'alpha/inner/older.txt',
      storageId: 'storage-1',
      status: ObjectStatus.ACTIVE,
    })
    await matter.trash(orgId, older.id)
    await matter.trash(orgId, inner.id)
    await matter.trash(orgId, alpha.id)

    await matter.restore(orgId, inner.id)

    expect(await matter.get(inner.id, orgId)).toMatchObject({ parent: '', trashedAt: null })
    expect(await matter.get(deep.id, orgId)).toMatchObject({ parent: 'inner', trashedAt: null })
    expect((await matter.get(older.id, orgId))?.parent).toBe('inner')
    expect((await matter.get(older.id, orgId))?.trashedAt).not.toBeNull()
    expect((await matter.listTrashedRoots(orgId)).map((m) => m.id).sort()).toEqual([alpha.id, older.id].sort())
    await expectStorageUsageConsistent(db, orgId, 'restore trashed subfolder to root')
  })

  it('is not listed apart from its folder when another folder of the same path is trashed', async () => {
    const { orgId, matter, alpha, report, kept } = await setup()
    await matter.trash(orgId, alpha.id)
    const again = await matter.create({
      orgId,
      name: 'alpha',
      type: 'folder',
      size: 0,
      dirtype: DirType.USER_FOLDER,
      parent: '',
      object: '',
      storageId: 'storage-1',
      status: ObjectStatus.ACTIVE,
    })
    await matter.trash(orgId, again.id)

    const roots = (await matter.listTrashedRoots(orgId)).map((m) => m.id)
    expect(roots.sort()).toEqual([alpha.id, again.id].sort())
    expect(roots).not.toContain(report.id)
    expect(roots).not.toContain(kept.id)
  })

  it('is purged exactly once with its folder [spec: objects/purge-folder-with-earlier-trashed]', async () => {
    const { db, orgId, matter, alpha, report, kept } = await setup()
    await matter.trash(orgId, report.id)
    await matter.trash(orgId, alpha.id)

    const subtree = await matter.collectForPurge(orgId, alpha.id)
    expect(subtree?.map((m) => m.id).sort()).toEqual([alpha.id, report.id, kept.id].sort())
    await matter.purge(
      orgId,
      (subtree ?? []).map((m) => m.id),
    )

    expect(await matter.collectForPurge(orgId, report.id)).toBeNull()
    expect(await matter.listTrashedRoots(orgId)).toEqual([])
    const ledger = await db.all<{ count: number }>(
      sql`SELECT COUNT(*) AS count FROM matters WHERE id = ${report.id} AND purged_at IS NOT NULL`,
    )
    expect(ledger[0].count).toBe(1)
    await expectStorageUsageConsistent(db, orgId, 'purge folder with earlier-trashed child')
  })
})
