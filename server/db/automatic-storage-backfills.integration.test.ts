import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

const MIGRATIONS_DIR = join(process.cwd(), 'migrations')
const TARGET = '0116_automatic-storage-backfills.sql'

function applyMigration(db: Database.Database, file: string): void {
  for (const statement of readFileSync(join(MIGRATIONS_DIR, file), 'utf-8').split('--> statement-breakpoint')) {
    db.exec(statement)
  }
}

function legacyDatabase(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = OFF')
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && f < TARGET)
    .sort()
  for (const file of files) applyMigration(db, file)

  const now = 1_700_000_000
  const storage = (id: string, status: string, checked: number | null) =>
    db
      .prepare(
        `INSERT INTO storages (id, bucket, endpoint, access_key, secret_key, status, status_checked_at, created_at, updated_at)
         VALUES (?, 'b', 'https://s3.example.com', 'k', 's', ?, ?, ?, ?)`,
      )
      .run(id, status, checked, now, now)
  storage('st-active', 'active', 1)
  storage('st-inactive', 'inactive', 2)
  storage('st-cors', 'cors', 3)
  storage('st-failed', 'failed', 4)
  storage('st-healthy', 'healthy', 5)

  db.prepare(
    `INSERT INTO organization (id, name, slug, created_at) VALUES ('org-1', 'One', 'one', ?), ('org-2', 'Two', 'two', ?)`,
  ).run(now * 1000, now * 1000)
  const matter = db.prepare(
    `INSERT INTO matters (id, org_id, alias, name, type, size, dirtype, parent, object, storage_id, status, created_at, updated_at)
     VALUES (?, 'org-1', ?, ?, ?, ?, 0, '', ?, 'st-active', 'active', ?, ?)`,
  )
  matter.run('m1', 'a1', 'p.png', 'image/png', 100, 'o1', now, now)
  matter.run('m2', 'a2', 'v.mp4', 'video/mp4', 1000, 'o2', now, now)
  matter.run('m3', 'a3', 'd.pdf', 'application/pdf', 10, 'o3', now, now)
  db.prepare(
    `INSERT INTO image_hostings (id, token, org_id, path, storage_id, storage_key, mime, size, status, created_at)
     VALUES ('ih1', 'tok1', 'org-1', 'x.png', 'st-active', 'k', 'image/png', 7, 'active', ?)`,
  ).run(now)
  return db
}

const breakdowns = (db: Database.Database) =>
  db
    .prepare(
      'SELECT org_id AS orgId, category, bytes, file_count AS files FROM storage_usage_breakdowns ORDER BY org_id, category',
    )
    .all()
const storages = (db: Database.Database) =>
  db
    .prepare(
      'SELECT id, enabled, status, status_reason AS reason, status_checked_at AS checked FROM storages ORDER BY id',
    )
    .all()

describe('migration 0116_automatic_storage_backfills', () => {
  it('keeps a switched-off storage disabled and normalizes legacy statuses [spec: storages/upgrade-keeps-disabled-storage]', () => {
    const db = legacyDatabase()
    try {
      applyMigration(db, TARGET)
      const expected = [
        { id: 'st-active', enabled: 1, status: 'unknown', reason: null, checked: null },
        { id: 'st-cors', enabled: 1, status: 'unhealthy', reason: 'cors', checked: 3 },
        { id: 'st-failed', enabled: 1, status: 'unhealthy', reason: 'unknown', checked: 4 },
        { id: 'st-healthy', enabled: 1, status: 'healthy', reason: null, checked: 5 },
        { id: 'st-inactive', enabled: 0, status: 'unknown', reason: null, checked: null },
      ]
      expect(storages(db)).toEqual(expected)

      applyMigration(db, TARGET)
      expect(storages(db)).toEqual(expected)
    } finally {
      db.close()
    }
  })

  it('fills the storage breakdown for existing workspaces and is a no-op on rerun [spec: storages/upgrade-fills-usage-breakdown]', () => {
    const db = legacyDatabase()
    try {
      expect(breakdowns(db)).toEqual([])
      applyMigration(db, TARGET)

      const rows = breakdowns(db) as Array<{ orgId: string; category: string; bytes: number; files: number }>
      expect(rows).toHaveLength(16)
      const org1 = Object.fromEntries(
        rows.filter((r) => r.orgId === 'org-1').map((r) => [r.category, [r.bytes, r.files]]),
      )
      expect(org1).toMatchObject({
        photos: [100, 1],
        videos: [1000, 1],
        documents: [10, 1],
        image_hosting: [7, 1],
        music: [0, 0],
      })
      expect(rows.filter((r) => r.orgId === 'org-2').every((r) => r.bytes === 0 && r.files === 0)).toBe(true)
      expect(
        db.prepare('SELECT COUNT(*) FROM storage_usage_breakdowns WHERE updated_at < 1700000000000').pluck().get(),
      ).toBe(0)

      const before = db.prepare('SELECT * FROM storage_usage_breakdowns ORDER BY org_id, category').all()
      applyMigration(db, TARGET)
      expect(db.prepare('SELECT * FROM storage_usage_breakdowns ORDER BY org_id, category').all()).toEqual(before)
    } finally {
      db.close()
    }
  })

  it('does nothing on a fresh database', () => {
    const db = new Database(':memory:')
    try {
      for (const file of readdirSync(MIGRATIONS_DIR)
        .filter((f) => f.endsWith('.sql'))
        .sort())
        applyMigration(db, file)
      expect(breakdowns(db)).toEqual([])
      expect(storages(db)).toEqual([])
    } finally {
      db.close()
    }
  })
})
