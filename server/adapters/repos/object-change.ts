import { DirType, ObjectStatus } from '@shared/constants'
import { eq, lt, sql } from 'drizzle-orm'
import { matters, objectChangePositions, objectChanges } from '../../db/schema'
import type { Database } from '../../platform/interface'
import type { ObjectChange, ObjectChangeRepo } from '../../usecases/ports'

type PageRow = {
  floor: number
  head: number
  through: number
  sequence: number | null
  id: string | null
  name: string | null
  parent: string | null
  dirtype: number | null
}

export function createObjectChangeRepo(db: Database): ObjectChangeRepo {
  return {
    async checkpoint(orgId) {
      const result = await db
        .select({ head: objectChangePositions.head })
        .from(objectChangePositions)
        .where(eq(objectChangePositions.orgId, orgId))
        .get()
      return result?.head ?? 0
    },

    async list(orgId, { after, through }, pageSize) {
      // Read the retention floor, high-water mark, and page from one snapshot.
      // A purge between separate reads could turn a gap into an apparent empty page.
      // The scalar bound lets SQLite stop the ordered workspace index scan at LIMIT.
      const rows = await db.all<PageRow>(sql`
        WITH position AS (
          SELECT COALESCE(head, 0) AS head, COALESCE(floor, 0) AS floor
          FROM (SELECT ${orgId} AS org_id) AS scope
          LEFT JOIN ${objectChangePositions} USING (org_id)
        ), bounds AS (
          SELECT head, floor, COALESCE(${through}, head) AS through FROM position
        ), page AS (
          SELECT ${objectChanges.sequence} AS sequence, ${objectChanges.objectId} AS id
          FROM ${objectChanges}
          WHERE ${objectChanges.orgId} = ${orgId}
            AND ${objectChanges.sequence} > ${after}
            AND ${objectChanges.sequence} <= (SELECT through FROM bounds WHERE ${after} >= floor AND through <= head)
          ORDER BY ${objectChanges.sequence}
          LIMIT ${pageSize + 1}
        )
        SELECT bounds.*, page.sequence, page.id,
          ${matters.name} AS name, ${matters.parent} AS parent, ${matters.dirtype} AS dirtype
        FROM bounds
        LEFT JOIN page ON TRUE
        LEFT JOIN ${matters} ON ${matters.id} = page.id
          AND ${matters.orgId} = ${orgId}
          AND ${matters.status} = ${ObjectStatus.ACTIVE}
          AND ${matters.trashedAt} IS NULL
          AND ${matters.purgedAt} IS NULL
        ORDER BY page.sequence
      `)
      const bounds = rows[0]!
      if (after < bounds.floor || after > bounds.head || bounds.through > bounds.head) return null

      const items: ObjectChange[] = []
      for (const row of rows.slice(0, pageSize)) {
        if (row.id === null || row.sequence === null) break
        items.push({
          sequence: row.sequence,
          id: row.id,
          object:
            row.name === null || row.parent === null
              ? null
              : {
                  name: row.name,
                  parent: row.parent,
                  kind: (row.dirtype ?? DirType.FILE) === DirType.FILE ? 'file' : 'folder',
                },
        })
      }
      const last = items.at(-1)
      const next =
        last && rows.length > pageSize
          ? { after: last.sequence, through: bounds.through }
          : { after: bounds.through, through: null }
      return { items, next }
    },

    async purgeBefore(cutoff) {
      await db.delete(objectChanges).where(lt(objectChanges.occurredAt, cutoff))
    },
  }
}
