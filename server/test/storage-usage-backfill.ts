import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import type { Database } from '../platform/interface'

const MIGRATION = 'migrations/0116_automatic-storage-backfills.sql'

export function storageUsageBackfillStatement(): string {
  const statements = readFileSync(join(process.cwd(), MIGRATION), 'utf-8').split('--> statement-breakpoint')
  return statements[1].trim()
}

/** Recompute every workspace's storage breakdown from matters and image_hostings, as the upgrade migration does. */
export async function rebuildStorageUsageBreakdowns(db: Database): Promise<void> {
  await db.run(sql`DELETE FROM storage_usage_breakdowns`)
  await db.run(sql.raw(storageUsageBackfillStatement()))
}
