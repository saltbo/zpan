import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

type OrgQuotaRow = {
  id: string
  orgId: string
  quota: number
  used: number
  trafficQuota: number
  trafficUsed: number
  trafficPeriod: string
}

describe('migration 0022_kind_storm.sql', () => {
  const migrationPath = join(process.cwd(), 'migrations/0022_kind_storm.sql')
  const migration = readFileSync(migrationPath, 'utf-8')

  it('backfills org_quotas for organizations missing quota rows', () => {
    const db = new Database(':memory:')

    try {
      db.exec(`
        CREATE TABLE organization (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          slug TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL,
          updated_at INTEGER
        );
        CREATE TABLE org_quotas (
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL,
          quota INTEGER NOT NULL DEFAULT 0,
          used INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO organization (id, name, slug, created_at, updated_at)
        VALUES ('org-existing', 'Existing', 'existing', 1, 1),
               ('org-missing', 'Missing', 'missing', 1, 1);
        INSERT INTO org_quotas (id, org_id, quota, used)
        VALUES ('quota-existing', 'org-existing', 1024, 128);
      `)

      for (const statement of migration.split('--> statement-breakpoint')) {
        db.exec(statement)
      }

      const rows = db
        .prepare(
          `
            SELECT id, org_id AS orgId, quota, used, traffic_quota AS trafficQuota,
                   traffic_used AS trafficUsed, traffic_period AS trafficPeriod
            FROM org_quotas
            ORDER BY org_id
          `,
        )
        .all() as OrgQuotaRow[]

      expect(rows).toHaveLength(2)
      expect(rows[0]).toEqual({
        id: 'quota-existing',
        orgId: 'org-existing',
        quota: 1024,
        used: 128,
        trafficQuota: 0,
        trafficUsed: 0,
        trafficPeriod: '1970-01',
      })
      expect(rows[1]).toMatchObject({
        id: 'quota_org-missing',
        orgId: 'org-missing',
        quota: 0,
        used: 0,
        trafficQuota: 0,
        trafficUsed: 0,
      })
      expect(rows[1].trafficPeriod).toMatch(/^\d{4}-\d{2}$/)
    } finally {
      db.close()
    }
  })
})

describe('migration 0067_storage-health-status-default.sql', () => {
  const migrationPath = join(process.cwd(), 'migrations/0067_storage-health-status-default.sql')
  const migration = readFileSync(migrationPath, 'utf-8')

  it('rebuilds storages inside a transaction while preserving foreign key references', () => {
    const db = new Database(':memory:')

    try {
      db.pragma('foreign_keys = ON')
      db.exec(`
        CREATE TABLE storages (
          id TEXT PRIMARY KEY NOT NULL,
          provider TEXT DEFAULT '' NOT NULL,
          bucket TEXT NOT NULL,
          endpoint TEXT NOT NULL,
          region TEXT DEFAULT 'auto' NOT NULL,
          access_key TEXT NOT NULL,
          secret_key TEXT NOT NULL,
          file_path TEXT DEFAULT '' NOT NULL,
          custom_host TEXT DEFAULT '',
          capacity INTEGER DEFAULT 0 NOT NULL,
          egress_credit_billing_enabled INTEGER DEFAULT 0 NOT NULL,
          egress_credit_unit_bytes INTEGER DEFAULT 104857600 NOT NULL,
          egress_credit_per_unit INTEGER DEFAULT 1 NOT NULL,
          force_path_style INTEGER DEFAULT 1 NOT NULL,
          used INTEGER DEFAULT 0 NOT NULL,
          enabled INTEGER DEFAULT 1 NOT NULL,
          status TEXT DEFAULT 'active' NOT NULL,
          status_checked_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE matters (
          id TEXT PRIMARY KEY NOT NULL,
          storage_id TEXT NOT NULL REFERENCES storages(id)
        );
        INSERT INTO storages (
          id, bucket, endpoint, access_key, secret_key, status, created_at, updated_at
        ) VALUES (
          'storage-1', 'bucket', 'https://s3.example.com', 'key', 'secret', 'active', 1, 1
        );
        INSERT INTO matters (id, storage_id) VALUES ('matter-1', 'storage-1');
      `)

      db.exec('BEGIN')
      for (const statement of migration.split('--> statement-breakpoint')) db.exec(statement)
      db.exec('COMMIT')

      expect(db.prepare('SELECT storage_id FROM matters').pluck().get()).toBe('storage-1')
      expect(db.pragma('foreign_key_check')).toEqual([])
      db.exec(`
        INSERT INTO storages (
          id, bucket, endpoint, access_key, secret_key, created_at, updated_at
        ) VALUES (
          'storage-2', 'bucket-2', 'https://s3.example.com', 'key', 'secret', 2, 2
        )
      `)
      expect(db.prepare("SELECT status FROM storages WHERE id = 'storage-2'").pluck().get()).toBe('untested')
    } finally {
      db.close()
    }
  })
})

describe('migration 0069_storage-health-status-vocabulary.sql', () => {
  const migrationPath = join(process.cwd(), 'migrations/0069_storage-health-status-vocabulary.sql')
  const migration = readFileSync(migrationPath, 'utf-8')

  it('changes the default with status_reason present and preserves foreign key references', () => {
    const db = new Database(':memory:')

    try {
      db.pragma('foreign_keys = ON')
      db.exec(`
        CREATE TABLE storages (
          id TEXT PRIMARY KEY NOT NULL,
          provider TEXT DEFAULT '' NOT NULL,
          bucket TEXT NOT NULL,
          endpoint TEXT NOT NULL,
          region TEXT DEFAULT 'auto' NOT NULL,
          access_key TEXT NOT NULL,
          secret_key TEXT NOT NULL,
          file_path TEXT DEFAULT '' NOT NULL,
          custom_host TEXT DEFAULT '',
          capacity INTEGER DEFAULT 0 NOT NULL,
          egress_credit_billing_enabled INTEGER DEFAULT 0 NOT NULL,
          egress_credit_unit_bytes INTEGER DEFAULT 104857600 NOT NULL,
          egress_credit_per_unit INTEGER DEFAULT 1 NOT NULL,
          force_path_style INTEGER DEFAULT 1 NOT NULL,
          used INTEGER DEFAULT 0 NOT NULL,
          enabled INTEGER DEFAULT 1 NOT NULL,
          status TEXT DEFAULT 'untested' NOT NULL,
          status_reason TEXT,
          status_checked_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE matters (
          id TEXT PRIMARY KEY NOT NULL,
          storage_id TEXT NOT NULL REFERENCES storages(id)
        );
        INSERT INTO storages (
          id, bucket, endpoint, access_key, secret_key, status, created_at, updated_at
        ) VALUES (
          'storage-1', 'bucket', 'https://s3.example.com', 'key', 'secret', 'healthy', 1, 1
        );
        INSERT INTO matters (id, storage_id) VALUES ('matter-1', 'storage-1');
      `)

      db.exec('BEGIN')
      for (const statement of migration.split('--> statement-breakpoint')) db.exec(statement)
      db.exec('COMMIT')

      expect(db.prepare('SELECT storage_id FROM matters').pluck().get()).toBe('storage-1')
      expect(db.pragma('foreign_key_check')).toEqual([])
      db.exec(`
        INSERT INTO storages (
          id, bucket, endpoint, access_key, secret_key, created_at, updated_at
        ) VALUES (
          'storage-2', 'bucket-2', 'https://s3.example.com', 'key', 'secret', 2, 2
        )
      `)
      expect(db.prepare("SELECT status FROM storages WHERE id = 'storage-2'").pluck().get()).toBe('unknown')
    } finally {
      db.close()
    }
  })
})

describe('migration 0097_better-auth-stable-account-id.sql', () => {
  const migrationPath = join(process.cwd(), 'migrations/0097_better-auth-stable-account-id.sql')
  const migration = readFileSync(migrationPath, 'utf-8').replaceAll('--> statement-breakpoint', '')

  it('keeps the deprecated issuer column and keys account identity by provider and account id', () => {
    const db = new Database(':memory:')

    try {
      db.exec(`
        CREATE TABLE account (
          id TEXT PRIMARY KEY NOT NULL,
          issuer TEXT DEFAULT '' NOT NULL,
          account_id TEXT NOT NULL,
          provider_id TEXT NOT NULL
        );
        CREATE UNIQUE INDEX account_issuer_providerAccountId_unique ON account (issuer, account_id);
        INSERT INTO account (id, issuer, account_id, provider_id) VALUES
          ('credential', 'local:credential', 'user-1', 'credential'),
          ('github', 'local:oauth:github', '42', 'github'),
          ('google', 'https://accounts.google.com', '42', 'google');
      `)

      db.exec(migration)

      // Old-shape rows survive untouched, including their issuer values.
      expect(db.prepare('SELECT * FROM account ORDER BY id').all()).toEqual([
        { id: 'credential', issuer: 'local:credential', account_id: 'user-1', provider_id: 'credential' },
        { id: 'github', issuer: 'local:oauth:github', account_id: '42', provider_id: 'github' },
        { id: 'google', issuer: 'https://accounts.google.com', account_id: '42', provider_id: 'google' },
      ])

      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'account' AND sql IS NOT NULL")
        .all()
      expect(indexes).toEqual([{ name: 'account_providerId_accountId_unique' }])

      // New code (better-auth 1.7.7) omits issuer; the column default keeps inserts valid.
      db.prepare('INSERT INTO account (id, account_id, provider_id) VALUES (?, ?, ?)').run('new', '7', 'github')
      expect(db.prepare('SELECT issuer FROM account WHERE id = ?').get('new')).toEqual({ issuer: '' })

      // Old code (still writing issuer) keeps working against the new index.
      db.prepare('INSERT INTO account (id, issuer, account_id, provider_id) VALUES (?, ?, ?, ?)').run(
        'old',
        'local:oauth:github',
        '8',
        'github',
      )

      expect(() =>
        db
          .prepare('INSERT INTO account (id, account_id, provider_id) VALUES (?, ?, ?)')
          .run('duplicate', '42', 'github'),
      ).toThrow(/UNIQUE constraint failed: account.provider_id, account.account_id/)
    } finally {
      db.close()
    }
  })
})

describe('migration 0098_drop-account-issuer.sql', () => {
  const migrationPath = join(process.cwd(), 'migrations/0098_drop-account-issuer.sql')
  const migration = readFileSync(migrationPath, 'utf-8').replaceAll('--> statement-breakpoint', '')

  it('drops the deprecated issuer column after 0097 without touching account identity', () => {
    const db = new Database(':memory:')

    try {
      // Post-0097 shape: issuer still present, unique index already on (provider_id, account_id).
      db.exec(`
        CREATE TABLE account (
          id TEXT PRIMARY KEY NOT NULL,
          issuer TEXT DEFAULT '' NOT NULL,
          account_id TEXT NOT NULL,
          provider_id TEXT NOT NULL
        );
        CREATE UNIQUE INDEX account_providerId_accountId_unique ON account (provider_id, account_id);
        INSERT INTO account (id, issuer, account_id, provider_id) VALUES
          ('credential', 'local:credential', 'user-1', 'credential'),
          ('github', 'local:oauth:github', '42', 'github'),
          ('new', '', '7', 'github');
      `)

      db.exec(migration)

      expect(db.prepare('SELECT * FROM account ORDER BY id').all()).toEqual([
        { id: 'credential', account_id: 'user-1', provider_id: 'credential' },
        { id: 'github', account_id: '42', provider_id: 'github' },
        { id: 'new', account_id: '7', provider_id: 'github' },
      ])
      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'account' AND sql IS NOT NULL")
        .all()
      expect(indexes).toEqual([{ name: 'account_providerId_accountId_unique' }])

      db.prepare('INSERT INTO account (id, account_id, provider_id) VALUES (?, ?, ?)').run('later', '8', 'github')
      expect(() =>
        db
          .prepare('INSERT INTO account (id, account_id, provider_id) VALUES (?, ?, ?)')
          .run('duplicate', '42', 'github'),
      ).toThrow(/UNIQUE constraint failed: account.provider_id, account.account_id/)
    } finally {
      db.close()
    }
  })
})

describe('migration 0089_better-auth-account-issuer-backfill.sql', () => {
  const migrationPath = join(process.cwd(), 'migrations/0089_better-auth-account-issuer-backfill.sql')
  const migration = readFileSync(migrationPath, 'utf-8')

  it('backfills legacy credential and OAuth issuers without overwriting explicit issuers', () => {
    const db = new Database(':memory:')

    try {
      db.exec(`
        CREATE TABLE account (
          id TEXT PRIMARY KEY NOT NULL,
          issuer TEXT DEFAULT '' NOT NULL,
          account_id TEXT NOT NULL,
          provider_id TEXT NOT NULL
        );
        CREATE UNIQUE INDEX account_issuer_providerAccountId_unique ON account (issuer, account_id);
        INSERT INTO account (id, issuer, account_id, provider_id) VALUES
          ('credential', '', 'user-1', 'credential'),
          ('github', '', 'github-user', 'github'),
          ('google', '', 'google-user', 'google'),
          ('explicit', 'https://issuer.example.com', 'subject-1', 'external');
      `)

      db.exec(migration)
      db.exec(migration)

      expect(db.prepare('SELECT id, issuer FROM account ORDER BY id').all()).toEqual([
        { id: 'credential', issuer: 'local:credential' },
        { id: 'explicit', issuer: 'https://issuer.example.com' },
        { id: 'github', issuer: 'local:oauth:github' },
        { id: 'google', issuer: 'https://accounts.google.com' },
      ])
      expect(() =>
        db
          .prepare('INSERT INTO account (id, issuer, account_id, provider_id) VALUES (?, ?, ?, ?)')
          .run('duplicate', 'local:oauth:github', 'github-user', 'github'),
      ).toThrow(/UNIQUE constraint failed/)
    } finally {
      db.close()
    }
  })

  it('fails before changing data when a legacy provider has no safe issuer mapping', () => {
    const db = new Database(':memory:')

    try {
      db.exec(`
        CREATE TABLE account (
          id TEXT PRIMARY KEY NOT NULL,
          issuer TEXT DEFAULT '' NOT NULL,
          account_id TEXT NOT NULL,
          provider_id TEXT NOT NULL
        );
        CREATE UNIQUE INDEX account_issuer_providerAccountId_unique ON account (issuer, account_id);
        INSERT INTO account (id, issuer, account_id, provider_id) VALUES
          ('credential', '', 'user-1', 'credential'),
          ('unknown', '', 'subject-1', 'unknown-provider');
      `)

      expect(() => db.exec(migration)).toThrow(/malformed JSON/)
      expect(db.prepare('SELECT id, issuer FROM account ORDER BY id').all()).toEqual([
        { id: 'credential', issuer: '' },
        { id: 'unknown', issuer: '' },
      ])
    } finally {
      db.close()
    }
  })
})

describe('migration 0115_workspace-torrents-stored-status.sql', () => {
  const migration = readFileSync(join(process.cwd(), 'migrations/0115_workspace-torrents-stored-status.sql'), 'utf-8')

  it('keeps failed entries and marks every other entry active, also when run again', () => {
    const db = new Database(':memory:')

    try {
      db.exec(`
        CREATE TABLE workspace_torrents (id TEXT PRIMARY KEY, status TEXT NOT NULL, error TEXT);
        INSERT INTO workspace_torrents (id, status, error) VALUES
          ('resolving', 'resolving', NULL),
          ('downloading', 'downloading', NULL),
          ('ready', 'ready', NULL),
          ('failed', 'failed', 'disk full');
      `)

      db.exec(migration)
      db.exec(migration)

      expect(db.prepare('SELECT id, status, error FROM workspace_torrents ORDER BY id').all()).toEqual([
        { id: 'downloading', status: 'active', error: null },
        { id: 'failed', status: 'failed', error: 'disk full' },
        { id: 'ready', status: 'active', error: null },
        { id: 'resolving', status: 'active', error: null },
      ])
    } finally {
      db.close()
    }
  })
})

describe('migrations 0117 and 0118: one active scan per media library', () => {
  const migrations = ['0117_one-active-media-library-scan.sql', '0118_add-active-media-library-scan-index.sql'].map(
    (name) => readFileSync(join(process.cwd(), 'migrations', name), 'utf-8'),
  )

  it('fails all but the newest active scan of a library before creating the unique index [spec: media-library/one-active-scan-upgrade]', () => {
    const db = new Database(':memory:')
    try {
      db.exec(`
        CREATE TABLE background_jobs (
          id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, type TEXT NOT NULL,
          status TEXT NOT NULL, metadata TEXT, error_message TEXT,
          cancelable INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          finished_at INTEGER
        );
        INSERT INTO background_jobs (id, org_id, user_id, type, status, metadata, created_at, updated_at) VALUES
          ('old-queued', 'o', 'u', 'media_library_scan', 'queued', '{"type":"media_library_scan","libraryId":"lib-a"}', 1, 1),
          ('old-running', 'o', 'u', 'media_library_scan', 'running', '{"type":"media_library_scan","libraryId":"lib-a"}', 2, 2),
          ('newest', 'o', 'u', 'media_library_scan', 'queued', '{"type":"media_library_scan","libraryId":"lib-a"}', 3, 3),
          ('done', 'o', 'u', 'media_library_scan', 'completed', '{"type":"media_library_scan","libraryId":"lib-a"}', 4, 4),
          ('other-library', 'o', 'u', 'media_library_scan', 'running', '{"type":"media_library_scan","libraryId":"lib-b"}', 1, 1),
          ('archive', 'o', 'u', 'archive_extract', 'queued', '{"type":"archive_extract","matterId":"m"}', 1, 1);
      `)

      for (const migration of migrations) {
        for (const statement of migration.split('--> statement-breakpoint')) db.exec(statement)
      }

      expect(
        db.prepare('SELECT id, status, error_message AS errorMessage FROM background_jobs ORDER BY id').all(),
      ).toEqual([
        { id: 'archive', status: 'queued', errorMessage: null },
        { id: 'done', status: 'completed', errorMessage: null },
        { id: 'newest', status: 'queued', errorMessage: null },
        { id: 'old-queued', status: 'failed', errorMessage: 'Superseded by a newer scan of this media library' },
        { id: 'old-running', status: 'failed', errorMessage: 'Superseded by a newer scan of this media library' },
        { id: 'other-library', status: 'running', errorMessage: null },
      ])
      expect(() =>
        db.exec(`
          INSERT INTO background_jobs (id, org_id, user_id, type, status, metadata, created_at, updated_at)
          VALUES ('second', 'o', 'u', 'media_library_scan', 'queued', '{"type":"media_library_scan","libraryId":"lib-a"}', 5, 5)
        `),
      ).toThrow(/UNIQUE constraint failed/)
    } finally {
      db.close()
    }
  })
})
