import type { ActorType, ConflictStrategy, MatterMetadata, MediaMetadata } from '@shared/schemas'

export type { ConflictStrategy } from '@shared/schemas'

// ─── DTOs ──────────────────────────────────────────────────────────────────
// Plain record mirroring the `matters` table. Timestamps stay Date (the http
// layer serializes them). Drizzle row types never cross this port.

export interface Matter {
  id: string
  orgId: string
  alias: string
  name: string
  type: string
  size: number | null
  dirtype: number | null
  parent: string
  object: string
  storageId: string
  status: string
  trashedAt: number | null
  purgedAt: number | null
  createdByActorType?: string | null
  createdByActorRef?: string | null
  createdByActorIssuer?: string | null
  createdByTaskId?: string | null
  metadata?: MatterMetadata | null
  createdAt: Date
  updatedAt: Date
}

export interface MediaPageBoundary {
  createdAt: Date
  id: string
}

export interface EpisodePageBoundary {
  season: number
  episode: number
  id: string
}

export interface CreateMatterInput {
  orgId: string
  name: string
  type: string
  size?: number
  dirtype?: number
  parent?: string
  object: string
  storageId: string
  status: string
  createdByActorType?: ActorType | null
  createdByActorRef?: string | null
  createdByActorIssuer?: string | null
  createdByTaskId?: string | null
  metadata?: MatterMetadata | null
  /** How to handle name collision with an existing active sibling. Default 'fail'. */
  onConflict?: ConflictStrategy
}

// Live-object listing only (status='active' AND trashedAt IS NULL); the recycle
// bin is served separately by listTrashedRoots.
export interface MatterListFilters {
  parent?: string
  // The entry in `parent` with this name, compared case-insensitively.
  name?: string
  pageSize: number
  typeFilter?: string
  search?: string
  after?: {
    dirtype: number
    createdAt: Date
    id: string
  }
}

export interface MatterListItem extends Matter {
  hasChildren: boolean
}

export interface MatterListResult {
  items: MatterListItem[]
  nextBoundary: { dirtype: number; createdAt: Date; id: string } | null
}

export interface UpdateMatterInput {
  name?: string
  parent?: string
  onConflict?: ConflictStrategy
}

export interface CopyMatterOptions {
  onConflict?: ConflictStrategy
  createdByActorType?: ActorType | null
  createdByActorRef?: string | null
  createdByActorIssuer?: string | null
}

export interface ConflictResolveOptions {
  /** Exclude a specific row from the conflict check (rename/move cases). */
  excludeId?: string
  /** Incoming item is a folder — replace is disabled for folders. */
  isFolder?: boolean
}

/**
 * Planned resolution of a name conflict. Callers can inspect the plan, run their
 * own preconditions (quota, permissions), and commit it via `commitConflictPlan`.
 */
export interface ConflictPlan {
  finalName: string
  /** Row to trash when committing a 'replace' plan; null otherwise. */
  toTrash: Matter | null
}

// Thrown by conflict resolution when strategy='fail' or when 'replace' is
// rejected (folder source/target). Caught by lib/http-errors.ts and mapped to
// a 409 with the conflicting name/id.
export class NameConflictError extends Error {
  constructor(
    public readonly conflictingName: string,
    public readonly conflictingId: string,
  ) {
    super(`An item named '${conflictingName}' already exists in this location`)
    this.name = 'NameConflictError'
  }
}

export interface MatterRepo {
  create(input: CreateMatterInput): Promise<Matter>
  list(orgId: string, filters: MatterListFilters): Promise<MatterListResult>
  get(id: string, orgId: string): Promise<Matter | null>
  getMany(orgId: string, ids: string[]): Promise<Matter[]>
  update(id: string, orgId: string, input: UpdateMatterInput): Promise<Matter | null>
  copy(source: Matter, targetParent: string, newObject: string, opts?: CopyMatterOptions): Promise<Matter>
  cancelDraft(id: string, orgId: string): Promise<Matter | null>
  trash(orgId: string, id: string): Promise<Matter | null>
  restore(orgId: string, id: string, onConflict?: ConflictStrategy): Promise<Matter | null>
  collectForPurge(orgId: string, idOrMatter: string): Promise<Matter[] | null>
  collectForPurge(orgId: string, idOrMatter: Matter): Promise<Matter[]>
  purge(orgId: string, ids: string[]): Promise<void>
  // Active descendants of a folder path (parent LIKE `${parentPath}/%`). Used by the
  // WebDAV recursive COPY/MOVE to enumerate a subtree.
  listActiveDescendants(orgId: string, parentPath: string): Promise<Matter[]>
  // Live files a download task created, by `createdByTaskId`.
  listActiveFilesCreatedByTask(orgId: string, taskId: string): Promise<Matter[]>
  // Drafts (uploads not yet completed) whose bytes go to an object of the storage.
  listDraftsByObject(orgId: string, storageId: string, object: string): Promise<Matter[]>
  // Raw bulk status flips for WebDAV COPY rollback/overwrite (no conflict handling).
  trashByIds(orgId: string, ids: string[]): Promise<void>
  restoreActiveByIds(orgId: string, ids: string[]): Promise<void>
  // Bump updatedAt only (WebDAV PROPPATCH touches the matter's mtime).
  touch(orgId: string, id: string): Promise<void>
  // Overwrite a file matter's content fields after a WebDAV PUT to an existing path.
  // Clears its metadata, since the old match may not describe the new content.
  applyUpload(orgId: string, matter: Matter, fields: { type: string; size: number; object: string }): Promise<void>
  listTrashedRoots(orgId: string): Promise<Matter[]>
  listTrashedRootPage(
    orgId: string,
    opts: { pageSize: number; search?: string; after?: { trashedAt: number; createdAt: Date; id: string } },
  ): Promise<{
    items: Matter[]
    nextBoundary: { trashedAt: number; createdAt: Date; id: string } | null
  }>
  /** Distinct orgIds holding at least one trashed matter older than the cutoff (epoch ms). */
  listOrgIdsWithExpiredTrash(cutoff: number): Promise<string[]>
  /** Up to `limit` of the org's matters not yet purged, in any status or place. */
  listUnpurged(orgId: string, limit: number): Promise<Matter[]>
  // Conflict-resolution primitives the confirmUpload usecase composes between
  // its quota reservation and the draft→active flip.
  findActiveConflict(orgId: string, parent: string, name: string, excludeId?: string): Promise<Matter | null>
  planConflictResolution(
    orgId: string,
    parent: string,
    name: string,
    strategy: ConflictStrategy,
    options?: ConflictResolveOptions,
  ): Promise<ConflictPlan>
  commitConflictPlan(orgId: string, plan: ConflictPlan): Promise<void>
  applyConflictResolution(
    orgId: string,
    parent: string,
    name: string,
    strategy: ConflictStrategy,
    options?: ConflictResolveOptions,
  ): Promise<string>
  /**
   * Flips a draft row to active under `finalName`, scoped to status='draft' as a
   * concurrent-confirm safety net. Returns false when no draft row matched (race).
   */
  activateDraft(id: string, orgId: string, finalName: string, type: string, now: Date): Promise<boolean>
  /**
   * Sets the `media` namespace of a live matter's metadata and bumps its
   * updatedAt. With onlyIfAbsent, a matter that already has `media` is left
   * alone. Returns whether a row was written.
   */
  setMediaMetadata(
    orgId: string,
    id: string,
    media: MediaMetadata,
    options: { onlyIfAbsent: boolean },
  ): Promise<boolean>
  /**
   * An editor's correction of a live matter's `media`: sets it, or removes it
   * when `media` is null, and bumps updatedAt. With `episodes`, the live
   * episodes under `folderPath` whose series is `fromSeriesId` change in the
   * same transaction: they move to `toSeriesId` keeping only their season and
   * episode numbers, or lose their `media` when `toSeriesId` is null. Returns
   * whether the matter was written.
   */
  correctMediaMetadata(
    orgId: string,
    id: string,
    media: MediaMetadata | null,
    episodes?: { folderPath: string; fromSeriesId: number; toSeriesId: number | null },
  ): Promise<boolean>
  // Live matters whose media.kind is `kind`, newest first (createdAt, then id).
  // A search keeps those whose media title or original title contains it,
  // ignoring case.
  listMediaPage(
    orgId: string,
    params: { kind: MediaMetadata['kind']; pageSize: number; after?: MediaPageBoundary; search?: string },
  ): Promise<{ items: Matter[]; nextBoundary: MediaPageBoundary | null }>
  // Live files with media.kind `episode` anywhere under the folder at
  // folderPath, ordered by season, episode, then id.
  listEpisodePage(
    orgId: string,
    params: { folderPath: string; pageSize: number; after?: EpisodePageBoundary },
  ): Promise<{ items: Matter[]; nextBoundary: EpisodePageBoundary | null }>
}
