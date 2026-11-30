import { DirType, ObjectStatus } from '@shared/constants'
import type { SQL } from 'drizzle-orm'
import {
  aliasedTable,
  and,
  asc,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  ne,
  or,
  sql,
} from 'drizzle-orm'
import { generateId, generateToken } from '../../../shared/ids'
import { matters } from '../../db/schema'
import {
  type AtomicQuery,
  D1_MAX_BOUND_PARAMS,
  executeWriteTransaction,
  executeWriteTransactionWithResults,
} from '../../db/transaction'
import { suggestRenamed } from '../../domain/matter-name-conflict'
import { chunk } from '../../lib/chunk'
import type { Database } from '../../platform/interface'
import type {
  ConflictPlan,
  ConflictResolveOptions,
  ConflictStrategy,
  CopyMatterOptions,
  CreateMatterInput,
  Matter,
  MatterListFilters,
  MatterListResult,
  MatterRepo,
  UpdateMatterInput,
} from '../../usecases/ports'
import { NameConflictError } from '../../usecases/ports'
import { resourceChangeQuery } from './resource-change'
import {
  matterActivationLedgerQuery,
  matterPurgeLedgerQuery,
  matterResizeLedgerQuery,
  storageUsageMutationQuery,
  storageUsageOpeningBalanceQuery,
} from './storage-usage-ledger'
import {
  matterAddedProjectionQueries,
  matterRemovedProjectionQueries,
  matterRestoredProjectionQueries,
  matterTrashedProjectionQueries,
} from './storage-usage-projection-mutations'

type MatterRow = typeof matters.$inferSelect

function toMatter(row: MatterRow): Matter {
  return row
}

function buildPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name
}

// A LIKE pattern for lowercase text containing `text`, with its wildcards escaped
// so `%` and `_` match themselves. Pair it with `ESCAPE '\\'`.
function containsPattern(text: string): string {
  return `%${text.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`
}

function nameContains(text: string): SQL {
  return sql`LOWER(${matters.name}) LIKE ${containsPattern(text)} ESCAPE '\\'`
}

function descendantParentCondition(folderPath: string): SQL {
  const prefix = `${folderPath}/`
  return sql`SUBSTR(${matters.parent}, 1, LENGTH(${prefix})) = ${prefix}`
}

function typeFilterCondition(typeFilter: string): SQL | undefined {
  switch (typeFilter) {
    case 'folder':
      return ne(matters.dirtype, DirType.FILE)
    case 'photos':
      return like(matters.type, 'image/%')
    case 'videos':
      return like(matters.type, 'video/%')
    case 'music':
      return like(matters.type, 'audio/%')
    case 'documents':
      return or(
        like(matters.type, 'application/pdf'),
        like(matters.type, 'application/msword'),
        like(matters.type, 'application/vnd.%'),
        like(matters.type, 'text/%'),
      )
    default:
      return undefined
  }
}

// An id list bound into one statement must leave room under D1's per-statement cap for
// the statement's other parameters (orgId, status, SET values), so lists are split.
const MATTER_IDS_PER_STATEMENT = D1_MAX_BOUND_PARAMS - 20

function idChunks(ids: string[]): string[][] {
  // Distinct first: IN de-duplicated a single list, but a duplicate split across two
  // chunks would be read twice (and, in purge, decremented twice).
  return chunk([...new Set(ids)], MATTER_IDS_PER_STATEMENT)
}
// SQLite and D1 name the violated index in the message; Drizzle wraps the
// driver error, so walk the cause chain.
function isActiveNameViolation(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    const message = e instanceof Error ? e.message : String(e)
    if (message.includes('matters_active_name_uniq')) return true
  }
  return false
}

export function createMatterRepo(db: Database): MatterRepo {
  const matterChanges = (
    orgId: string,
    ids: string[],
    now: Date,
    action: string,
    changeType: 'upsert' | 'delete' = 'upsert',
  ) => [
    resourceChangeQuery(db, {
      scopeType: 'organization',
      scopeId: orgId,
      resourceType: 'matter',
      resourceId: ids.length === 1 ? ids[0]! : '*',
      changeType,
      action,
      metadata: ids.length === 1 ? undefined : { affectedCount: ids.length },
      occurredAt: now,
    }),
  ]

  async function getMatter(id: string, orgId: string): Promise<Matter | null> {
    const rows = await db
      .select()
      .from(matters)
      .where(and(eq(matters.id, id), eq(matters.orgId, orgId), isNull(matters.purgedAt)))
    return rows[0] ? toMatter(rows[0]) : null
  }

  function getDescendants(orgId: string, folderPath: string): Promise<MatterRow[]> {
    return db
      .select()
      .from(matters)
      .where(and(eq(matters.orgId, orgId), isNull(matters.purgedAt), descendantParentCondition(folderPath)))
  }

  function getDirectChildren(orgId: string, folderPath: string): Promise<MatterRow[]> {
    return db
      .select()
      .from(matters)
      .where(and(eq(matters.orgId, orgId), eq(matters.parent, folderPath), isNull(matters.purgedAt)))
  }

  function cascadeParentPathQueries(orgId: string, oldPath: string, newPath: string, now: Date): AtomicQuery[] {
    return [
      // Direct children: parent = oldPath → parent = newPath
      db
        .update(matters)
        .set({ parent: newPath, updatedAt: now })
        .where(and(eq(matters.orgId, orgId), eq(matters.parent, oldPath), isNull(matters.purgedAt))),
      // Deeper descendants: parent starts with 'oldPath/' → replace prefix.
      db
        .update(matters)
        .set({
          parent: sql`${newPath} || SUBSTR(${matters.parent}, LENGTH(${oldPath}) + 1)`,
          updatedAt: now,
        })
        .where(and(eq(matters.orgId, orgId), isNull(matters.purgedAt), descendantParentCondition(oldPath))),
    ]
  }

  /**
   * Finds the live sibling that would collide with `name` under `parent`.
   * Matching is case-insensitive (mirrors the DB's partial unique index on
   * LOWER(name)). Trashed rows are also status='active', so `trashedAt IS NULL`
   * keeps the recycle bin from blocking names. `excludeId` lets rename/move skip
   * the row being modified.
   */
  async function findActiveConflict(
    orgId: string,
    parent: string,
    name: string,
    excludeId?: string,
  ): Promise<Matter | null> {
    const conditions = [
      eq(matters.orgId, orgId),
      eq(matters.parent, parent),
      eq(matters.status, ObjectStatus.ACTIVE),
      isNull(matters.trashedAt),
      isNull(matters.purgedAt),
      sql`lower(${matters.name}) = lower(${name})`,
    ]
    if (excludeId) conditions.push(ne(matters.id, excludeId))
    const rows = await db
      .select()
      .from(matters)
      .where(and(...conditions))
      .limit(1)
    return rows[0] ? toMatter(rows[0]) : null
  }

  async function isLiveFolder(orgId: string, path: string): Promise<boolean> {
    if (!path) return true
    const slash = path.lastIndexOf('/')
    const name = path.slice(slash + 1)
    const folder = await findActiveConflict(orgId, slash === -1 ? '' : path.slice(0, slash), name)
    return folder != null && folder.dirtype !== DirType.FILE && folder.name === name
  }

  async function findAvailableName(
    orgId: string,
    parent: string,
    name: string,
    excludeId: string | undefined,
  ): Promise<string> {
    for (let i = 1; i <= 999; i++) {
      const candidate = suggestRenamed(name, i)
      const conflict = await findActiveConflict(orgId, parent, candidate, excludeId)
      if (!conflict) return candidate
    }
    throw new Error('Too many name conflicts to auto-rename')
  }

  /**
   * Build a resolution plan WITHOUT side effects. Safe to call and discard.
   *
   * Throws NameConflictError when strategy='fail' or when 'replace' is rejected
   * because the incoming or existing row is a folder (not supported in v1).
   */
  async function planConflictResolution(
    orgId: string,
    parent: string,
    name: string,
    strategy: ConflictStrategy,
    options: ConflictResolveOptions = {},
  ): Promise<ConflictPlan> {
    const existing = await findActiveConflict(orgId, parent, name, options.excludeId)
    if (!existing) return { finalName: name, toTrash: null }

    if (strategy === 'fail') {
      throw new NameConflictError(existing.name, existing.id)
    }

    if (strategy === 'replace') {
      const incomingIsFolder = options.isFolder === true
      const existingIsFolder = existing.dirtype !== DirType.FILE
      if (incomingIsFolder || existingIsFolder) {
        throw new NameConflictError(existing.name, existing.id)
      }
      return { finalName: name, toTrash: existing }
    }

    const renamed = await findAvailableName(orgId, parent, name, options.excludeId)
    return { finalName: renamed, toTrash: null }
  }

  async function trashForReplace(orgId: string, existing: Matter): Promise<void> {
    const now = new Date()
    await executeWriteTransaction(db, [
      ...matterTrashedProjectionQueries(db, orgId, [existing.id]),
      db
        .update(matters)
        .set({ trashedAt: now.getTime(), updatedAt: now })
        .where(and(eq(matters.id, existing.id), eq(matters.orgId, orgId), isNull(matters.purgedAt))),
    ])
  }

  /** Execute the side effects of a plan (trash the replaced row). */
  async function commitConflictPlan(orgId: string, plan: ConflictPlan): Promise<void> {
    if (plan.toTrash) {
      await trashForReplace(orgId, plan.toTrash)
    }
  }

  /**
   * Convenience for the common case: plan + commit back-to-back. Callers that
   * need to interleave checks (e.g. quota) between plan and commit should use
   * planConflictResolution / commitConflictPlan directly — see confirmUpload.
   */
  async function applyConflictResolution(
    orgId: string,
    parent: string,
    name: string,
    strategy: ConflictStrategy,
    options: ConflictResolveOptions = {},
  ): Promise<string> {
    const plan = await planConflictResolution(orgId, parent, name, strategy, options)
    await commitConflictPlan(orgId, plan)
    return plan.finalName
  }

  /**
   * The conflict pre-check and the write are separate statements, so two writers
   * can both pass the check and race on matters_active_name_uniq. The loser gets
   * the same NameConflictError the pre-check would have thrown (409), never a raw
   * constraint failure (500).
   */
  async function withNameUniqueness<T>(
    orgId: string,
    parent: string,
    name: string,
    excludeId: string | undefined,
    write: () => Promise<T>,
  ): Promise<T> {
    try {
      return await write()
    } catch (error) {
      if (!isActiveNameViolation(error)) throw error
      const winner = await findActiveConflict(orgId, parent, name, excludeId)
      throw new NameConflictError(winner?.name ?? name, winner?.id ?? '')
    }
  }

  function collectForPurge(orgId: string, idOrMatter: string): Promise<Matter[] | null>
  function collectForPurge(orgId: string, idOrMatter: Matter): Promise<Matter[]>
  async function collectForPurge(orgId: string, idOrMatter: string | Matter): Promise<Matter[] | null> {
    const existing = typeof idOrMatter === 'string' ? await getMatter(idOrMatter, orgId) : idOrMatter
    if (!existing) return null

    if (existing.dirtype === DirType.FILE) return [existing]

    const path = buildPath(existing.parent, existing.name)
    const children = await getDirectChildren(orgId, path)
    const descendants = await getDescendants(orgId, path)
    return [existing, ...children.map(toMatter), ...descendants.map(toMatter)]
  }

  async function writeCreated(row: MatterRow, isBillable: boolean, now: Date): Promise<void> {
    if (isBillable) {
      const writes: AtomicQuery[] = [
        storageUsageOpeningBalanceQuery(db, row.orgId, row.storageId, now),
        db.insert(matters).values(row),
        ...matterChanges(row.orgId, [row.id], now, 'created'),
        ...matterAddedProjectionQueries(db, row.orgId, row.id),
        ...(row.size && row.size > 0
          ? [
              storageUsageMutationQuery(db, {
                eventKey: `matter:${row.id}:activated`,
                orgId: row.orgId,
                storageId: row.storageId,
                resourceType: 'matter',
                resourceId: row.id,
                deltaBytes: row.size,
                reason: 'matter_activated',
                occurredAt: now,
              }),
            ]
          : []),
      ]
      await executeWriteTransaction(db, writes)
    } else {
      await executeWriteTransaction(db, [
        db.insert(matters).values(row),
        ...matterChanges(row.orgId, [row.id], now, 'created'),
      ])
    }
  }

  const repo: MatterRepo = {
    async create(input: CreateMatterInput): Promise<Matter> {
      const now = new Date()
      const isFolder = (input.dirtype ?? 0) !== DirType.FILE
      const parent = input.parent ?? ''

      // Resolve name collisions against existing active siblings BEFORE inserting —
      // for folders this prevents duplicates at creation; for files it catches the
      // conflict before the client wastes a large S3 upload.
      const plan = await planConflictResolution(input.orgId, parent, input.name, input.onConflict ?? 'fail', {
        isFolder,
      })
      // Overwriting the incumbent for a draft-file 'replace' is deferred to
      // confirmUpload (which purges it after the new bytes land). That keeps a
      // failed/abandoned upload from destroying the existing file, and lets the
      // replace be charged as a net-size change. Folders, active creates, and
      // rename commit their plan immediately.
      const deferOverwrite = !isFolder && input.status === 'draft' && plan.toTrash !== null
      if (!deferOverwrite) {
        await commitConflictPlan(input.orgId, plan)
      }
      const finalName = plan.finalName

      const row: MatterRow = {
        id: generateId(),
        orgId: input.orgId,
        alias: generateToken(11),
        name: finalName,
        type: input.type,
        size: input.size ?? 0,
        dirtype: input.dirtype ?? 0,
        parent,
        object: input.object,
        storageId: input.storageId,
        status: input.status,
        trashedAt: null,
        purgedAt: null,
        createdByActorType: input.createdByActorType ?? null,
        createdByActorRef: input.createdByActorRef ?? null,
        createdByActorIssuer: input.createdByActorIssuer ?? null,
        createdByTaskId: input.createdByTaskId ?? null,
        metadata: input.metadata ?? null,
        createdAt: now,
        updatedAt: now,
      }

      const isBillable = row.status === ObjectStatus.ACTIVE && row.dirtype === DirType.FILE
      await withNameUniqueness(row.orgId, row.parent, row.name, undefined, () => writeCreated(row, isBillable, now))
      return toMatter(row)
    },

    async list(orgId: string, filters: MatterListFilters): Promise<MatterListResult> {
      const childMatters = aliasedTable(matters, 'child')
      const folderPath = sql<string>`CASE
        WHEN ${matters.parent} = '' THEN ${matters.name}
        ELSE ${matters.parent} || '/' || ${matters.name}
      END`
      const hasFolderChildren = exists(
        db
          .select({ id: childMatters.id })
          .from(childMatters)
          .where(
            and(
              eq(childMatters.orgId, matters.orgId),
              eq(childMatters.parent, folderPath),
              ne(childMatters.dirtype, DirType.FILE),
              eq(childMatters.status, ObjectStatus.ACTIVE),
              isNull(childMatters.trashedAt),
              isNull(childMatters.purgedAt),
            ),
          )
          .limit(1),
      )
      // Live objects only. Trashed rows are status='active' too, so exclude them
      // by trashedAt; the recycle bin is served by listTrashedRoots.
      const conditions = [
        eq(matters.orgId, orgId),
        eq(matters.status, ObjectStatus.ACTIVE),
        isNull(matters.trashedAt),
        isNull(matters.purgedAt),
      ]
      const typeCond = filters.typeFilter ? typeFilterCondition(filters.typeFilter) : undefined
      if (filters.search) conditions.push(like(matters.name, `%${filters.search}%`))
      if (filters.name) conditions.push(sql`LOWER(${matters.name}) = LOWER(${filters.name})`)
      if (typeCond) {
        conditions.push(typeCond)
        if (filters.typeFilter !== 'folder') conditions.push(eq(matters.dirtype, DirType.FILE))
      }
      if (!filters.search && (!typeCond || filters.typeFilter === 'folder')) {
        conditions.push(eq(matters.parent, filters.parent ?? ''))
      }
      if (filters.after) {
        conditions.push(
          or(
            lt(matters.dirtype, filters.after.dirtype),
            and(
              eq(matters.dirtype, filters.after.dirtype),
              or(
                gt(matters.createdAt, filters.after.createdAt),
                and(eq(matters.createdAt, filters.after.createdAt), gt(matters.id, filters.after.id)),
              ),
            ),
          ) as SQL,
        )
      }
      const where = and(...conditions)

      const rows = await db
        .select({
          ...getTableColumns(matters),
          hasChildren: sql<number>`CASE
            WHEN ${matters.dirtype} = ${DirType.FILE} THEN 0
            ELSE ${hasFolderChildren}
          END`.as('has_children'),
        })
        .from(matters)
        .where(where)
        .orderBy(desc(matters.dirtype), asc(matters.createdAt), asc(matters.id))
        .limit(filters.pageSize + 1)

      const hasMore = rows.length > filters.pageSize
      const page = hasMore ? rows.slice(0, filters.pageSize) : rows
      const items = page.map(({ hasChildren, ...row }) => ({
        ...toMatter(row),
        hasChildren: Boolean(hasChildren),
      }))
      const last = page.at(-1)
      return {
        items,
        nextBoundary:
          hasMore && last ? { dirtype: last.dirtype ?? DirType.FILE, createdAt: last.createdAt, id: last.id } : null,
      }
    },

    get(id, orgId) {
      return getMatter(id, orgId)
    },

    async getMany(orgId, ids) {
      if (ids.length === 0) return []
      const rows = (
        await Promise.all(
          idChunks(ids).map((batch) =>
            db
              .select()
              .from(matters)
              .where(and(eq(matters.orgId, orgId), inArray(matters.id, batch), isNull(matters.purgedAt))),
          ),
        )
      ).flat()
      return rows.map(toMatter)
    },

    async update(id, orgId, input: UpdateMatterInput): Promise<Matter | null> {
      const existing = await getMatter(id, orgId)
      if (!existing) return null

      const now = new Date()
      const requestedName = input.name ?? existing.name
      const newParent = input.parent ?? existing.parent
      const isFolder = existing.dirtype !== DirType.FILE
      const renamed = input.name && input.name !== existing.name
      const moved = input.parent !== undefined && input.parent !== existing.parent

      // Guard: reject before touching descendants. Must happen after rename/move
      // detection but before cascading path updates.
      if (isFolder && (renamed || moved)) {
        const oldPath = buildPath(existing.parent, existing.name)
        if (newParent === oldPath || newParent.startsWith(`${oldPath}/`)) {
          throw new Error('Cannot move a folder into itself or its subfolder')
        }
      }

      // Resolve name conflict in the destination parent. Excludes self so a no-op
      // rename (A → A) is allowed.
      const newName =
        renamed || moved
          ? await applyConflictResolution(orgId, newParent, requestedName, input.onConflict ?? 'fail', {
              excludeId: existing.id,
              isFolder,
            })
          : requestedName

      // The row goes first and the descendants follow in the same transaction, so
      // losing a race for the name fails on the row and rewrites no descendant.
      await withNameUniqueness(orgId, newParent, newName, id, () =>
        executeWriteTransaction(db, [
          db
            .update(matters)
            .set({ name: newName, parent: newParent, updatedAt: now })
            .where(and(eq(matters.id, id), eq(matters.orgId, orgId), isNull(matters.purgedAt))),
          ...(isFolder && (renamed || moved)
            ? cascadeParentPathQueries(
                orgId,
                buildPath(existing.parent, existing.name),
                buildPath(newParent, newName),
                now,
              )
            : []),
          ...matterChanges(orgId, [id], now, moved ? 'moved' : renamed ? 'renamed' : 'updated'),
        ]),
      )

      const updated = { ...existing, name: newName, parent: newParent, updatedAt: now }

      return updated
    },

    async copy(source, targetParent, newObject, opts: CopyMatterOptions = {}): Promise<Matter> {
      const now = new Date()
      const isFolder = source.dirtype !== DirType.FILE
      // Default to 'rename' for copy — copying "foo.pdf" into the same folder almost
      // always means "make a duplicate", so the Finder-style auto-rename is the
      // intuitive default when the caller didn't pick a strategy.
      const finalName = await applyConflictResolution(
        source.orgId,
        targetParent,
        source.name,
        opts.onConflict ?? 'rename',
        {
          isFolder,
        },
      )

      const row: MatterRow = {
        id: generateId(),
        orgId: source.orgId,
        alias: generateToken(11),
        name: finalName,
        type: source.type,
        size: source.size,
        dirtype: source.dirtype,
        parent: targetParent,
        object: newObject,
        storageId: source.storageId,
        status: 'active',
        trashedAt: null,
        purgedAt: null,
        createdByActorType: opts.createdByActorType ?? null,
        createdByActorRef: opts.createdByActorRef ?? null,
        createdByActorIssuer: opts.createdByActorIssuer ?? null,
        createdByTaskId: null,
        // A copy describes the same content, so it keeps the metadata; its image
        // references still point at the original sidecars.
        metadata: source.metadata ?? null,
        createdAt: now,
        updatedAt: now,
      }

      const copyWrites: AtomicQuery[] = [
        storageUsageOpeningBalanceQuery(db, row.orgId, row.storageId, now),
        db.insert(matters).values(row),
        ...matterChanges(row.orgId, [row.id], now, 'copied'),
        ...(row.dirtype === DirType.FILE ? matterAddedProjectionQueries(db, row.orgId, row.id) : []),
        ...(row.dirtype === DirType.FILE && row.size && row.size > 0
          ? [
              storageUsageMutationQuery(db, {
                eventKey: `matter:${row.id}:activated`,
                orgId: row.orgId,
                storageId: row.storageId,
                resourceType: 'matter',
                resourceId: row.id,
                deltaBytes: row.size,
                reason: 'matter_activated',
                occurredAt: now,
              }),
            ]
          : []),
      ]
      await withNameUniqueness(row.orgId, row.parent, row.name, undefined, () =>
        executeWriteTransaction(db, copyWrites),
      )

      return toMatter(row)
    },

    async cancelDraft(id, orgId): Promise<Matter | null> {
      const existing = await getMatter(id, orgId)
      if (!existing || existing.status !== 'draft') return null

      const deleted = await db
        .delete(matters)
        .where(and(eq(matters.id, id), eq(matters.orgId, orgId), eq(matters.status, 'draft'), isNull(matters.purgedAt)))
        .returning({ id: matters.id })
      if (deleted.length !== 1) return null

      return existing
    },

    async trash(orgId, id): Promise<Matter | null> {
      const existing = await getMatter(id, orgId)
      if (!existing) return null
      if (existing.trashedAt != null) return existing // already in trash (idempotent)
      // Only live objects can be trashed; a draft is discarded via the upload session.
      if (existing.status !== ObjectStatus.ACTIVE) return null

      const now = new Date()
      let nowTs = now.getTime()
      const allIds = [existing.id]

      if (existing.dirtype !== DirType.FILE) {
        const path = buildPath(existing.parent, existing.name)
        const children = await getDirectChildren(orgId, path)
        const descendants = await getDescendants(orgId, path)
        const subtree = [...children, ...descendants]
        allIds.push(...subtree.map((m) => m.id))
        // trashedAt is what ties a row to the deletion that trashed it, so it must
        // differ from every earlier deletion inside this folder.
        for (const row of subtree) {
          if (row.trashedAt != null && row.trashedAt >= nowTs) nowTs = row.trashedAt + 1
        }
      }

      // Soft delete: mark trashedAt, keep status='active'. Only mark live rows so a
      // child already trashed earlier keeps its own trashedAt and stays its own
      // trash entry (#864).
      await executeWriteTransaction(db, [
        ...matterTrashedProjectionQueries(db, orgId, allIds),
        ...idChunks(allIds).map((batch) =>
          db
            .update(matters)
            .set({ trashedAt: nowTs, updatedAt: now })
            .where(
              and(
                inArray(matters.id, batch),
                eq(matters.orgId, orgId),
                eq(matters.status, ObjectStatus.ACTIVE),
                isNull(matters.trashedAt),
                isNull(matters.purgedAt),
              ),
            ),
        ),
        ...matterChanges(orgId, allIds, now, 'trashed', 'delete'),
      ])
      const trashed = { ...existing, trashedAt: nowTs, updatedAt: now }

      return trashed
    },

    async restore(orgId, id, onConflict: ConflictStrategy = 'fail'): Promise<Matter | null> {
      const existing = await getMatter(id, orgId)
      if (!existing) return null
      if (existing.trashedAt == null) return existing // not in trash → no-op

      // An item trashed before its folder can be restored while the folder is
      // still in trash. Its old location is not live, so it returns to the root.
      const parent = (await isLiveFolder(orgId, existing.parent)) ? existing.parent : ''

      // A same-named active item may have been created in the target parent
      // while this one sat in trash. Resolve before touching descendants so a
      // rejection doesn't leave folders half-restored.
      const isFolder = existing.dirtype !== DirType.FILE
      const finalName = await applyConflictResolution(orgId, parent, existing.name, onConflict, {
        excludeId: existing.id,
        isFolder,
      })

      const now = new Date()
      const allIds = [existing.id]

      if (isFolder) {
        const path = buildPath(existing.parent, existing.name)
        const children = await getDirectChildren(orgId, path)
        const descendants = await getDescendants(orgId, path)
        // Only what was trashed together with this folder comes back; an item
        // trashed earlier carries its own trashedAt and stays in trash (#864).
        allIds.push(...[...children, ...descendants].filter((m) => m.trashedAt === existing.trashedAt).map((m) => m.id))
      }

      // Rename/move + cascade parent paths BEFORE clearing trashedAt. While
      // everything is still in trash, these writes cannot violate the live-name
      // unique index (which excludes trashedAt IS NOT NULL), and no reader sees
      // descendants with stale paths in a live state.
      if (finalName !== existing.name || parent !== existing.parent) {
        await db
          .update(matters)
          .set({ name: finalName, parent, updatedAt: now })
          .where(and(eq(matters.id, existing.id), eq(matters.orgId, orgId), isNull(matters.purgedAt)))
        if (isFolder) {
          const oldPath = buildPath(existing.parent, existing.name)
          const newPath = buildPath(parent, finalName)
          await executeWriteTransaction(db, cascadeParentPathQueries(orgId, oldPath, newPath, now))
        }
      }

      // Clear the trash mark on what this deletion trashed (status is already 'active').
      await executeWriteTransaction(db, [
        ...matterRestoredProjectionQueries(db, orgId, allIds),
        ...idChunks(allIds).map((batch) =>
          db
            .update(matters)
            .set({ trashedAt: null, updatedAt: now })
            .where(
              and(
                inArray(matters.id, batch),
                eq(matters.orgId, orgId),
                isNotNull(matters.trashedAt),
                isNull(matters.purgedAt),
              ),
            ),
        ),
        ...matterChanges(orgId, allIds, now, 'restored'),
      ])

      const restored = { ...existing, name: finalName, parent, trashedAt: null, updatedAt: now }

      return restored
    },

    collectForPurge,

    async purge(orgId, ids): Promise<void> {
      if (ids.length === 0) return
      const rows = (
        await Promise.all(
          idChunks(ids).map((batch) =>
            db
              .select()
              .from(matters)
              .where(and(eq(matters.orgId, orgId), inArray(matters.id, batch), isNull(matters.purgedAt))),
          ),
        )
      ).flat()
      if (rows.length === 0) return

      const now = new Date()
      const storageIds = new Set(
        rows
          .filter((row) => row.dirtype === DirType.FILE && row.status === ObjectStatus.ACTIVE)
          .map((row) => row.storageId),
      )
      await executeWriteTransaction(db, [
        ...[...storageIds].map((storageId) => storageUsageOpeningBalanceQuery(db, orgId, storageId, now)),
        ...matterRemovedProjectionQueries(
          db,
          orgId,
          rows.map((row) => row.id),
        ),
        ...rows.map((row) => matterPurgeLedgerQuery(db, orgId, row.id, now)),
        ...idChunks(rows.map((row) => row.id)).map((batch) =>
          db
            .update(matters)
            .set({
              trashedAt: sql`COALESCE(${matters.trashedAt}, ${now.getTime()})`,
              purgedAt: now.getTime(),
              updatedAt: now,
            })
            .where(and(eq(matters.orgId, orgId), inArray(matters.id, batch), isNull(matters.purgedAt))),
        ),
        ...matterChanges(
          orgId,
          rows.map((row) => row.id),
          now,
          'purged',
          'delete',
        ),
      ])
    },

    async listActiveDescendants(orgId, parentPath): Promise<Matter[]> {
      // Exact-prefix match (SUBSTR), not LIKE — folder names can contain `_`/`%`,
      // which LIKE would treat as wildcards and over-match. Matches the rest of this repo.
      const rows = await db
        .select()
        .from(matters)
        .where(
          and(
            eq(matters.orgId, orgId),
            eq(matters.status, ObjectStatus.ACTIVE),
            isNull(matters.trashedAt),
            isNull(matters.purgedAt),
            descendantParentCondition(parentPath),
          ),
        )
      return rows.map(toMatter)
    },

    async listDraftsByObject(orgId, storageId, object): Promise<Matter[]> {
      const rows = await db
        .select()
        .from(matters)
        .where(
          and(
            eq(matters.orgId, orgId),
            eq(matters.storageId, storageId),
            eq(matters.object, object),
            eq(matters.status, ObjectStatus.DRAFT),
            isNull(matters.purgedAt),
          ),
        )
      return rows.map(toMatter)
    },

    async listActiveFilesCreatedByTask(orgId, taskId): Promise<Matter[]> {
      const rows = await db
        .select()
        .from(matters)
        .where(
          and(
            eq(matters.orgId, orgId),
            eq(matters.createdByTaskId, taskId),
            eq(matters.dirtype, DirType.FILE),
            eq(matters.status, ObjectStatus.ACTIVE),
            isNull(matters.purgedAt),
          ),
        )
      return rows.map(toMatter)
    },

    async trashByIds(orgId, ids): Promise<void> {
      if (ids.length === 0) return
      const now = new Date()
      await executeWriteTransaction(db, [
        ...matterTrashedProjectionQueries(db, orgId, ids),
        ...idChunks(ids).map((batch) =>
          db
            .update(matters)
            .set({ trashedAt: now.getTime(), updatedAt: now })
            .where(
              and(
                eq(matters.orgId, orgId),
                inArray(matters.id, batch),
                isNull(matters.trashedAt),
                isNull(matters.purgedAt),
              ),
            ),
        ),
        ...matterChanges(orgId, ids, now, 'trashed', 'delete'),
      ])
    },

    async restoreActiveByIds(orgId, ids): Promise<void> {
      if (ids.length === 0) return
      const now = new Date()
      await executeWriteTransaction(db, [
        ...matterRestoredProjectionQueries(db, orgId, ids),
        ...idChunks(ids).map((batch) =>
          db
            .update(matters)
            .set({ trashedAt: null, updatedAt: now })
            .where(
              and(
                eq(matters.orgId, orgId),
                inArray(matters.id, batch),
                isNotNull(matters.trashedAt),
                isNull(matters.purgedAt),
              ),
            ),
        ),
        ...matterChanges(orgId, ids, now, 'restored'),
      ])
    },

    async touch(orgId, id): Promise<void> {
      await db
        .update(matters)
        .set({ updatedAt: new Date() })
        .where(and(eq(matters.id, id), eq(matters.orgId, orgId), isNull(matters.purgedAt)))
    },

    async applyUpload(orgId, matter, fields): Promise<void> {
      const now = new Date()
      const writes: AtomicQuery[] = [
        storageUsageOpeningBalanceQuery(db, orgId, matter.storageId, now),
        ...matterRemovedProjectionQueries(db, orgId, [matter.id]),
        matterResizeLedgerQuery(db, orgId, matter.id, fields.size, now),
        db
          .update(matters)
          .set({ type: fields.type, size: fields.size, object: fields.object, metadata: null, updatedAt: now })
          .where(and(eq(matters.id, matter.id), eq(matters.orgId, orgId), isNull(matters.purgedAt))),
        ...matterAddedProjectionQueries(db, orgId, matter.id),
        ...matterChanges(orgId, [matter.id], now, 'updated'),
      ]
      await executeWriteTransaction(db, writes)
    },

    async listTrashedRoots(orgId): Promise<Matter[]> {
      const all = await db
        .select()
        .from(matters)
        .where(
          and(
            eq(matters.orgId, orgId),
            eq(matters.status, ObjectStatus.ACTIVE),
            isNotNull(matters.trashedAt),
            isNull(matters.purgedAt),
          ),
        )

      // A row is a root unless its parent was trashed by the same deletion; an
      // item trashed before its folder keeps its own entry (#864).
      // Keyed by path and trashedAt: two folders trashed at the same path are two deletions.
      const trashedKeys = new Set(all.map((m) => `${m.trashedAt}:${buildPath(m.parent, m.name)}`))
      return all
        .filter((m) => !trashedKeys.has(`${m.trashedAt}:${m.parent}`))
        .sort((a, b) => {
          const aTrashedAt = a.trashedAt ?? 0
          const bTrashedAt = b.trashedAt ?? 0
          if (aTrashedAt !== bTrashedAt) return bTrashedAt - aTrashedAt
          return b.createdAt.getTime() - a.createdAt.getTime()
        })
        .map(toMatter)
    },

    async listTrashedRootPage(orgId, opts) {
      const cursor = opts.after
        ? or(
            lt(matters.trashedAt, opts.after.trashedAt),
            and(
              eq(matters.trashedAt, opts.after.trashedAt),
              or(
                lt(matters.createdAt, opts.after.createdAt),
                and(eq(matters.createdAt, opts.after.createdAt), lt(matters.id, opts.after.id)),
              ),
            ),
          )
        : undefined
      const rows = await db
        .select()
        .from(matters)
        .where(
          and(
            eq(matters.orgId, orgId),
            eq(matters.status, ObjectStatus.ACTIVE),
            isNotNull(matters.trashedAt),
            isNull(matters.purgedAt),
            sql`NOT EXISTS (
              SELECT 1
              FROM matters AS trashed_parent
              WHERE trashed_parent.org_id = ${orgId}
                AND trashed_parent.status = ${ObjectStatus.ACTIVE}
                AND trashed_parent.trashed_at IS NOT NULL
                AND trashed_parent.purged_at IS NULL
                AND trashed_parent.trashed_at = ${matters.trashedAt}
                AND (
                  CASE
                    WHEN trashed_parent.parent = '' THEN trashed_parent.name
                    ELSE trashed_parent.parent || '/' || trashed_parent.name
                  END
                ) = ${matters.parent}
            )`,
            opts.search ? nameContains(opts.search) : undefined,
            cursor,
          ),
        )
        .orderBy(desc(matters.trashedAt), desc(matters.createdAt), desc(matters.id))
        .limit(opts.pageSize + 1)

      const hasMore = rows.length > opts.pageSize
      const page = hasMore ? rows.slice(0, opts.pageSize) : rows
      const last = page.at(-1)
      return {
        items: page.map(toMatter),
        nextBoundary:
          hasMore && last && last.trashedAt !== null
            ? { trashedAt: last.trashedAt, createdAt: last.createdAt, id: last.id }
            : null,
      }
    },

    async listOrgIdsWithExpiredTrash(cutoff): Promise<string[]> {
      const rows = await db
        .selectDistinct({ orgId: matters.orgId })
        .from(matters)
        .where(and(isNotNull(matters.trashedAt), isNull(matters.purgedAt), lt(matters.trashedAt, cutoff)))
      return rows.map((r) => r.orgId)
    },

    async listUnpurged(orgId, limit): Promise<Matter[]> {
      const rows = await db
        .select()
        .from(matters)
        .where(and(eq(matters.orgId, orgId), isNull(matters.purgedAt)))
        .limit(limit)
      return rows.map(toMatter)
    },

    findActiveConflict(orgId, parent, name, excludeId) {
      return findActiveConflict(orgId, parent, name, excludeId)
    },

    planConflictResolution(orgId, parent, name, strategy, options) {
      return planConflictResolution(orgId, parent, name, strategy, options)
    },

    commitConflictPlan(orgId, plan) {
      return commitConflictPlan(orgId, plan)
    },

    applyConflictResolution(orgId, parent, name, strategy, options) {
      return applyConflictResolution(orgId, parent, name, strategy, options)
    },

    async activateDraft(id, orgId, finalName, type, now): Promise<boolean> {
      const existing = await getMatter(id, orgId)
      if (!existing || existing.status !== 'draft') return false
      await executeWriteTransaction(db, [storageUsageOpeningBalanceQuery(db, orgId, existing.storageId, now)])
      const activateQuery = db
        .update(matters)
        .set({ name: finalName, type, status: 'active', updatedAt: now })
        .where(and(eq(matters.id, id), eq(matters.orgId, orgId), eq(matters.status, 'draft'), isNull(matters.purgedAt)))
        .returning({ id: matters.id })
      const writes: AtomicQuery[] = [activateQuery, matterActivationLedgerQuery(db, orgId, id, now)]
      writes.push(...matterChanges(orgId, [id], now, 'activated'))
      writes.push(...matterAddedProjectionQueries(db, orgId, id))
      const results = await withNameUniqueness(orgId, existing.parent, finalName, id, () =>
        executeWriteTransactionWithResults(db, writes, [0]),
      )
      const updated = results[0] as { id: string }[]
      return updated.length > 0
    },

    async setMediaMetadata(orgId, id, media, options): Promise<boolean> {
      const now = new Date()
      const conditions = [eq(matters.id, id), eq(matters.orgId, orgId), ...liveConditions()]
      if (options.onlyIfAbsent) conditions.push(sql`${matters.metadata} ->> '$.media' IS NULL`)
      const updateQuery = db
        .update(matters)
        .set({
          metadata: sql`json_set(COALESCE(${matters.metadata}, '{}'), '$.media', json(${JSON.stringify(media)}))`,
          updatedAt: now,
        })
        .where(and(...conditions))
        .returning({ id: matters.id })
      const results = await executeWriteTransactionWithResults(
        db,
        [updateQuery, ...matterChanges(orgId, [id], now, 'updated')],
        [0],
      )
      return (results[0] as { id: string }[]).length > 0
    },

    async correctMediaMetadata(orgId, id, media, episodes): Promise<boolean> {
      const now = new Date()
      const metadata =
        media === null
          ? sql`json_remove(${matters.metadata}, '$.media')`
          : sql`json_set(COALESCE(${matters.metadata}, '{}'), '$.media', json(${JSON.stringify(media)}))`
      const updateQuery = db
        .update(matters)
        .set({ metadata, updatedAt: now })
        .where(and(eq(matters.id, id), eq(matters.orgId, orgId), ...liveConditions()))
        .returning({ id: matters.id })
      const writes: AtomicQuery[] = [updateQuery, ...matterChanges(orgId, [id], now, 'updated')]
      if (episodes) {
        const episodeMetadata =
          episodes.toSeriesId === null
            ? sql`json_remove(${matters.metadata}, '$.media')`
            : sql`json_set(${matters.metadata}, '$.media', json_object(
                'kind', 'episode',
                'tmdb', json_object('id', ${episodes.toSeriesId}, 'type', 'tv'),
                'season', ${matters.metadata} ->> '$.media.season',
                'episode', ${matters.metadata} ->> '$.media.episode'
              ))`
        writes.push(
          db
            .update(matters)
            .set({ metadata: episodeMetadata, updatedAt: now })
            .where(
              and(
                eq(matters.orgId, orgId),
                eq(matters.dirtype, DirType.FILE),
                subtreeRange(episodes.folderPath),
                sql`${matters.metadata} ->> '$.media.kind' = 'episode'`,
                sql`${matters.metadata} ->> '$.media.tmdb.id' = ${episodes.fromSeriesId}`,
                ...liveConditions(),
              ),
            ),
          resourceChangeQuery(db, {
            scopeType: 'organization',
            scopeId: orgId,
            resourceType: 'matter',
            resourceId: '*',
            changeType: 'upsert',
            action: 'updated',
            occurredAt: now,
          }),
        )
      }
      const results = await executeWriteTransactionWithResults(db, writes, [0])
      return (results[0] as { id: string }[]).length > 0
    },

    async listMediaPage(orgId, params) {
      const conditions = [
        eq(matters.orgId, orgId),
        sql`${matters.metadata} ->> '$.media.kind' = ${params.kind}`,
        ...liveConditions(),
      ]
      if (params.search) {
        const pattern = containsPattern(params.search)
        conditions.push(sql`(
          LOWER(${matters.metadata} ->> '$.media.title') LIKE ${pattern} ESCAPE '\\'
          OR LOWER(COALESCE(${matters.metadata} ->> '$.media.originalTitle', '')) LIKE ${pattern} ESCAPE '\\'
        )`)
      }
      if (params.after) {
        conditions.push(
          or(
            lt(matters.createdAt, params.after.createdAt),
            and(eq(matters.createdAt, params.after.createdAt), lt(matters.id, params.after.id)),
          ) as SQL,
        )
      }
      const rows = await db
        .select()
        .from(matters)
        .where(and(...conditions))
        .orderBy(desc(matters.createdAt), desc(matters.id))
        .limit(params.pageSize + 1)
      const hasMore = rows.length > params.pageSize
      const items = (hasMore ? rows.slice(0, params.pageSize) : rows).map(toMatter)
      const last = items.at(-1)
      return { items, nextBoundary: hasMore && last ? { createdAt: last.createdAt, id: last.id } : null }
    },

    async listEpisodePage(orgId, params) {
      const season = sql<number>`${matters.metadata} ->> '$.media.season'`
      const episode = sql<number>`${matters.metadata} ->> '$.media.episode'`
      const conditions = [
        eq(matters.orgId, orgId),
        eq(matters.dirtype, DirType.FILE),
        subtreeRange(params.folderPath),
        sql`${matters.metadata} ->> '$.media.kind' = 'episode'`,
        ...liveConditions(),
      ]
      if (params.after) {
        const { season: afterSeason, episode: afterEpisode, id } = params.after
        conditions.push(sql`(${season}, ${episode}, ${matters.id}) > (${afterSeason}, ${afterEpisode}, ${id})`)
      }
      const rows = await db
        .select()
        .from(matters)
        .where(and(...conditions))
        .orderBy(asc(season), asc(episode), asc(matters.id))
        .limit(params.pageSize + 1)
      const hasMore = rows.length > params.pageSize
      const items = (hasMore ? rows.slice(0, params.pageSize) : rows).map(toMatter)
      const last = items.at(-1)
      const media = last?.metadata?.media
      return {
        items,
        nextBoundary:
          hasMore && last && media?.kind === 'episode'
            ? { season: media.season, episode: media.episode, id: last.id }
            : null,
      }
    },
  }

  return repo
}

// Matters anywhere under the folder at path: `parent` = path or starts with
// `path/`, as one range over the (org_id, parent) index rather than LIKE,
// since folder names may hold % or _. '0' is the code point right after '/',
// so under SQLite's binary collation [path, path0) holds path, every string
// starting with `path/`, and siblings such as `path-2` that sort before
// `path/`; the residual test drops those siblings.
function subtreeRange(path: string): SQL {
  return and(
    gte(matters.parent, path),
    lt(matters.parent, `${path}0`),
    or(eq(matters.parent, path), gte(matters.parent, `${path}/`)),
  ) as SQL
}

// Live matters, spelled with literals so SQLite can use the partial
// matters_media_kind_idx, whose WHERE a bound parameter would not imply.
function liveConditions(): SQL[] {
  return [sql`${matters.status} = 'active'`, isNull(matters.trashedAt), isNull(matters.purgedAt)]
}
