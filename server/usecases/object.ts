// The objects resource usecase. Owns every business decision behind the
// /api/objects routes — upload sessions, listing, detail/download, rename/move,
// trash/restore, permanent purge, copy, and cross-space transfer — so the http
// handlers only parse the request, call these functions, and serialize the
// result.
//
// All port access lives here: the handler never reaches into `deps.<port>`.
// Expected failures the handler maps to a status code are returned as
// discriminated-union outcomes; the multipart upload-session validation keeps
// throwing ObjectUploadSessionError because the handler already maps its code to
// 404 / 409 / 502.

import { DirType } from '@shared/constants'
import type {
  ActorProfile,
  CompleteObjectUploadInput,
  ConflictStrategy,
  CreateMatterInput,
  PatchMatterInput,
  PresignObjectUploadPartsInput,
  TransferMatterInput,
} from '@shared/schemas'
import type { ObjectUploadInstructions } from '@shared/types'
import { hasMediaImages, metadataWithoutImages, remapMediaImages } from '../domain/media-metadata'
import { isTorrentKey } from '../domain/torrents'
import { buildObjectKey, fileExt } from '../lib/path-template'
import { resolveActorProfiles } from './audit-actors'
import type { Deps } from './deps'
import { assertFolderNotUsedByDownload, ensureDownloadFolderPath } from './downloads/download-folders'
import { assertTaskUploadAllowed } from './downloads/task-upload-guard'
import {
  chargedStorageId,
  duplicateMatterObject,
  isTorrentReference,
  releaseMatterObject,
  releaseMatterObjects,
} from './matter-objects'
import { findMissingParentFolder } from './parent-folder'
import {
  type ActorIdentity,
  type AppError,
  actorIdentityKey,
  badRequest,
  type DownloadTaskRecord,
  forbidden,
  insufficientCredits,
  type Matter,
  type MatterListFilters,
  type MatterRepo,
  noStorage,
  notFound,
  ObjectUploadSessionError,
  type QuotaRepo,
  quotaExceeded,
  type S3Gateway,
  type ShareRepo,
  type StorageRecord,
  type StorageRepo,
  type StorageUsageRepo,
  storageNotFound,
} from './ports'
import { StorageQuotaExceededError, withStorageUsageReservation } from './storage-usage'
import { confirmDownloadTraffic, meterDownloadTraffic, reverseDownloadTraffic } from './store/traffic-metering'
import {
  type FillPlacement,
  markFillObjectUploaded,
  placeFillFile,
  recordFillFile,
  recordFillFolder,
} from './torrents/fill-upload'
import { createTrafficEventId } from './transfer-activity'

export { ObjectUploadSessionError } from './ports'

// The copy request shape (mirrors copyMatterSchema; no shared type is exported).
export interface CopyObjectInput {
  copyFrom: string
  parent: string
  onConflict?: ConflictStrategy
}

// The caller identity, derived from the request principal. A download-task
// upload token acts on behalf of the task creator but is logged as the
// downloader and is constrained to its authorized target folder.
export type ObjectActor =
  | { kind: 'user'; userId: string; identity?: ActorIdentity }
  | {
      kind: 'download-task-upload'
      downloaderId: string
      taskId: string
      targetFolder: string
      createdByUserId: string
      identity?: ActorIdentity
    }

// The user id used to build object keys (whose owner is the task creator for
// agent uploads).
function ownerUserId(actor: ObjectActor): string {
  return actor.kind === 'download-task-upload' ? actor.createdByUserId : actor.userId
}

// The id recorded in the matter/activity log.
function actorLogId(actor: ObjectActor): string {
  return actor.kind === 'download-task-upload' ? `downloader:${actor.downloaderId}` : actor.userId
}

function creatorIdentity(actor: ObjectActor): ActorIdentity {
  if (actor.identity) return actor.identity
  return actor.kind === 'download-task-upload'
    ? { type: 'device', ref: actor.downloaderId, issuer: null }
    : { type: 'user', ref: actor.userId, issuer: null }
}

const ROLE_LEVELS: Record<string, number> = { owner: 3, admin: 3, editor: 2, viewer: 1, member: 1 }

// Whether the user may write (editor+) in the org. Personal orgs grant full
// access to their owner even without a member row.
export async function hasEditorAccess(
  deps: Pick<Deps, 'org'>,
  params: { orgId: string | null; userId: string | null },
): Promise<boolean> {
  const { orgId, userId } = params
  if (!orgId || !userId) return false
  const role = await deps.org.getMemberRole(orgId, userId)
  if (role !== null) return (ROLE_LEVELS[role] ?? 0) >= ROLE_LEVELS.editor
  return deps.org.isPersonalOrg(orgId)
}

function normalizeMatterPath(path: string): string {
  return path
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
    .join('/')
}

export function isWithinDownloadTarget(parent: string, targetFolder: string): boolean {
  const normalizedParent = normalizeMatterPath(parent)
  const normalizedTarget = normalizeMatterPath(targetFolder)
  if (!normalizedTarget) return true
  return normalizedParent === normalizedTarget || normalizedParent.startsWith(`${normalizedTarget}/`)
}

// ─── List ────────────────────────────────────────────────────────────────────

export type ListObjectsOutcome =
  | { ok: true; result: Awaited<ReturnType<Deps['matter']['list']>> }
  | { ok: false; error: AppError }

export async function listObjects(
  deps: Pick<Deps, 'matter' | 'org'>,
  params: {
    orgId: string
    userId: string
    boundOrgId?: string | null
    orgOverride?: string
    filters: MatterListFilters
  },
): Promise<ListObjectsOutcome> {
  let orgId = params.orgId
  // Optional org override so pickers (e.g. cross-space transfer) can browse
  // folders of another space the user has access to.
  if (params.orgOverride && params.orgOverride !== orgId) {
    if (params.boundOrgId) return { ok: false, error: forbidden() }
    if (!(await deps.org.canReadOrg(params.userId, params.orgOverride))) {
      return { ok: false, error: forbidden() }
    }
    orgId = params.orgOverride
  }
  const result = await deps.matter.list(orgId, params.filters)
  return { ok: true, result }
}

// ─── Create (folder, or file draft + size-decided upload) ─────────────────────

// The server picks the S3 mechanism by size: small objects use single PutObject,
// larger objects use S3 multipart with explicit part descriptors. Multipart
// defaults to automation-friendly 64 MiB chunks but grows when needed to respect
// S3's 10,000-part ceiling and 5 TiB single-object maximum.
const SINGLE_UPLOAD_MAX_BYTES = 64 * 1024 * 1024 // 64 MiB
const DEFAULT_MULTIPART_PART_SIZE_BYTES = 64 * 1024 * 1024 // 64 MiB
const MAX_UPLOAD_PARTS = 10_000
export const MAX_OBJECT_BYTES = 5 * 1024 * 1024 * 1024 * 1024 // 5 TiB
export const UPLOAD_PRESIGNED_URL_TTL_SECONDS = 15 * 60

export type CreateObjectOutcome =
  | { ok: true; matter: Matter }
  | { ok: true; matter: Matter; upload: ObjectUploadInstructions }
  | { ok: false; capacityRequired: { requestedBytes: number } }
  | { ok: false; error: AppError }

export async function createObject(
  deps: Pick<
    Deps,
    'matter' | 'storages' | 's3' | 'objectUploadSessions' | 'downloaders' | 'downloadTasks' | 'quota' | 'torrents'
  >,
  params: { orgId: string; actor: ObjectActor; input: CreateMatterInput },
): Promise<CreateObjectOutcome> {
  const { orgId, actor, input } = params
  const createdBy = creatorIdentity(actor)
  const { name, type, dirtype, onConflict } = input
  let { parent } = input
  const isFolder = dirtype !== DirType.FILE
  const size = input.size ?? 0

  // A task filling a torrent stores its files under bt/ (ADR 0019).
  let task: DownloadTaskRecord | null = null
  let fill: FillPlacement | null = null
  if (actor.kind === 'download-task-upload') {
    if (input.storageId) {
      return { ok: false, error: forbidden('Storage selection is not allowed for task uploads') }
    }
    if (!isWithinDownloadTarget(parent, actor.targetFolder)) {
      return { ok: false, error: forbidden('Target folder is outside task authorization') }
    }
    task = await assertTaskUploadAllowed(deps as Deps, { taskId: actor.taskId, downloaderId: actor.downloaderId })
    parent = await ensureDownloadFolderPath(deps, {
      orgId,
      folderPath: parent,
      createdBy,
    })
  } else {
    const missingParent = await findMissingParentFolder(deps, { orgId, parent })
    if (missingParent) return { ok: false, error: missingParent }
  }

  // Reject oversize before creating anything, so no orphan draft is left behind.
  if (!isFolder && size > MAX_OBJECT_BYTES) {
    return { ok: false, error: badRequest('File exceeds the 5 TiB maximum', 'FILE_TOO_LARGE') }
  }

  const conflictPlan = isFolder
    ? null
    : await deps.matter.planConflictResolution(orgId, parent, name, onConflict ?? 'fail', { isFolder: false })

  if (task && conflictPlan) {
    fill = await placeFillFile(deps, task, {
      torrentPath: input.torrentPath,
      size,
      parent,
      name: conflictPlan.finalName,
    })
  }

  let storage: StorageRecord
  try {
    storage = fill ? fill.storage : await deps.storages.select(input.storageId)
  } catch (error) {
    if (error instanceof Error && error.message === 'No available storage') {
      return {
        ok: false,
        error: input.storageId ? noStorage('Storage is not active or has no available capacity') : noStorage(),
      }
    }
    throw error
  }

  if (!isFolder) {
    const requestedBytes = Math.max(0, size - (conflictPlan?.toTrash?.size ?? 0))
    if (!(await deps.quota.hasQuotaForBytes(orgId, requestedBytes))) {
      return { ok: false, capacityRequired: { requestedBytes } }
    }
  }

  const objectKey = isFolder
    ? ''
    : (fill?.objectKey ?? buildObjectKey({ uid: ownerUserId(actor), orgId, rawExt: fileExt(name) }))

  const matter = await deps.matter.create({
    orgId,
    name,
    type: isFolder ? 'folder' : (type ?? ''),
    size: isFolder ? 0 : size,
    dirtype,
    parent,
    object: objectKey,
    storageId: storage.id,
    status: isFolder ? 'active' : 'draft',
    createdByActorType: createdBy.type,
    createdByActorRef: createdBy.ref,
    createdByActorIssuer: createdBy.issuer,
    createdByTaskId: actor.kind === 'download-task-upload' ? actor.taskId : null,
    onConflict,
  })

  if (isFolder) {
    if (task) await recordFillFolder(deps, task, matter)
    return { ok: true, matter }
  }
  if (task && fill) await recordFillFile(deps, task, fill, matter)

  const upload = await prepareUpload(deps, {
    orgId,
    objectId: matter.id,
    storage,
    storageKey: objectKey,
    contentType: type,
    size,
    onConflict: onConflict ?? 'fail',
    actorId: actorLogId(actor),
  })
  return { ok: true, matter, upload }
}

export function matterCreatorIdentity(matter: Matter): ActorIdentity | null {
  if (!matter.createdByActorType || !matter.createdByActorRef) return null
  return {
    type: matter.createdByActorType as ActorIdentity['type'],
    ref: matter.createdByActorRef,
    issuer: matter.createdByActorIssuer ?? null,
  }
}

export type GetObjectCreatorOutcome = { ok: true; creator: ActorProfile } | { ok: false; error: AppError }

export async function getObjectCreator(
  deps: Pick<Deps, 'matter' | 'auditActorDirectory' | 'agentInfo'>,
  params: { orgId: string; objectId: string },
): Promise<GetObjectCreatorOutcome> {
  const matter = await deps.matter.get(params.objectId, params.orgId)
  if (!matter || matter.trashedAt != null) return { ok: false, error: notFound() }
  const identity = matterCreatorIdentity(matter)
  if (!identity) return { ok: false, error: notFound() }
  const profiles = await resolveActorProfiles(deps, [identity])
  const profile = profiles.get(actorIdentityKey(identity))
  if (!profile) return { ok: false, error: notFound() }
  return {
    ok: true,
    creator: {
      ...identity,
      name: profile.name,
      image: profile.image,
      ...(profile.profileUrl !== undefined ? { profileUrl: profile.profileUrl } : {}),
    },
  }
}

// Decides the S3 mechanism, presigns every URL up front, and records the upload
// session. The chosen onConflict is stored on the session so completion can apply
// a deferred 'replace' (createMatter keeps the incumbent until bytes land).
export async function prepareUpload(
  deps: Pick<Deps, 's3' | 'objectUploadSessions'>,
  params: {
    orgId: string
    objectId: string
    storage: StorageRecord
    storageKey: string
    contentType?: string
    size: number
    onConflict: ConflictStrategy
    actorId: string
  },
): Promise<ObjectUploadInstructions> {
  const { storage, storageKey, contentType, size } = params
  let uploadId: string | null = null
  let partSize: number
  let partCount: number
  let parts: ObjectUploadInstructions['parts']
  const headers = signedUploadHeaders(contentType)
  const presignedExpiresAt = new Date(Date.now() + UPLOAD_PRESIGNED_URL_TTL_SECONDS * 1000).toISOString()

  if (size <= SINGLE_UPLOAD_MAX_BYTES) {
    // Single PutObject — one presigned PUT, no S3 multipart overhead. When the
    // client supplied a content type it is signed and must be sent verbatim.
    partSize = size
    partCount = 1
    parts = [
      {
        partNumber: 1,
        url: await deps.s3.presignUpload(storage, storageKey, contentType, UPLOAD_PRESIGNED_URL_TTL_SECONDS),
        expiresAt: presignedExpiresAt,
        headers,
        offset: 0,
        length: size,
      },
    ]
  } else {
    partSize = Math.max(DEFAULT_MULTIPART_PART_SIZE_BYTES, Math.ceil(size / MAX_UPLOAD_PARTS))
    partCount = Math.ceil(size / partSize)
    try {
      uploadId = await deps.s3.createMultipartUpload(storage, storageKey, contentType)
    } catch (error) {
      throw new ObjectUploadSessionError(
        'storage_failure',
        `Storage multipart upload failed: ${(error as Error).message}`,
      )
    }
    const mpId = uploadId
    parts = await Promise.all(
      Array.from({ length: partCount }, async (_, i) => ({
        partNumber: i + 1,
        url: await deps.s3.presignUploadPart(storage, storageKey, mpId, i + 1, UPLOAD_PRESIGNED_URL_TTL_SECONDS),
        expiresAt: presignedExpiresAt,
        headers: {},
        offset: i * partSize,
        length: Math.min(partSize, size - i * partSize),
      })),
    )
  }

  const record = await deps.objectUploadSessions.create({
    orgId: params.orgId,
    objectId: params.objectId,
    storageId: storage.id,
    storageKey,
    uploadId,
    partSize,
    onConflict: params.onConflict,
    actorId: params.actorId,
  })
  return {
    sessionId: record.id,
    uploadId,
    mode: uploadId == null ? 'single' : 'multipart',
    partSize,
    partCount,
    expiresAt: record.expiresAt.toISOString(),
    presignedExpiresAt,
    requiredHeaders: uploadId == null ? headers : {},
    urls: parts.map((part) => part.url),
    parts,
    workflow: uploadWorkflow(params.objectId, record.id),
  }
}

function uploadWorkflow(objectId: string, sessionId: string): ObjectUploadInstructions['workflow'] {
  const sessionPath = `/api/objects/${objectId}/uploads/${sessionId}`
  return {
    version: '1',
    upload: {
      method: 'PUT',
      urlField: 'parts[].url',
      headersField: 'parts[].headers',
      fileOffsetField: 'parts[].offset',
      contentLengthField: 'parts[].length',
      etagHeader: 'ETag',
    },
    complete: {
      operationId: 'completeObjectUpload',
      method: 'POST',
      path: `${sessionPath}/completions`,
      partsBodyField: 'parts',
    },
    rePresign: {
      operationId: 'presignObjectUploadParts',
      method: 'POST',
      path: `${sessionPath}/parts`,
      partNumbersBodyField: 'partNumbers',
    },
    abort: {
      operationId: 'abortObjectUpload',
      method: 'DELETE',
      path: sessionPath,
    },
  }
}

export function signedUploadHeaders(contentType?: string): Record<string, string> {
  return contentType ? { 'content-type': contentType } : {}
}

export function uploadPartCount(size: number, partSize: number): number {
  if (partSize <= 0) return 1
  return Math.max(1, Math.ceil(size / partSize))
}

function normalizeETag(etag: string): string {
  return etag.trim().replace(/^"+|"+$/g, '')
}

export function validateCompletionParts(
  parts: CompleteObjectUploadInput['parts'],
  requiredPartCount: number,
): Array<{ partNumber: number; etag: string }> {
  const normalized = parts.map((part) => ({ partNumber: part.partNumber, etag: normalizeETag(part.etag) }))
  const seen = new Set<number>()
  for (const part of normalized) {
    if (part.partNumber < 1 || part.partNumber > requiredPartCount || seen.has(part.partNumber) || !part.etag) {
      throw new ObjectUploadSessionError('invalid_state', 'Upload completion parts do not match the session')
    }
    seen.add(part.partNumber)
  }
  if (seen.size !== requiredPartCount) {
    throw new ObjectUploadSessionError('invalid_state', 'Upload completion parts do not match the session')
  }
  return normalized.sort((a, b) => a.partNumber - b.partNumber)
}

// ─── Upload finalize / abort / re-presign ─────────────────────────────────────
// These throw ObjectUploadSessionError (not_found / invalid_state /
// storage_failure); the handler maps the code to 404 / 409 / 502.

async function loadObjectForUploadSession(
  deps: Pick<Deps, 'matter' | 'storages'>,
  orgId: string,
  objectId: string,
): Promise<{ matter: Matter; storage: StorageRecord }> {
  const matter = await deps.matter.get(objectId, orgId)
  if (!matter) throw new ObjectUploadSessionError('not_found')
  const storage = await deps.storages.get(matter.storageId)
  if (!storage) throw new ObjectUploadSessionError('not_found')
  return { matter, storage }
}

// Re-presign expired part URLs mid-upload. The happy path uses the URLs returned
// by createObject; this is the fallback for interrupted or long-running clients.
export async function presignUploadSessionParts(
  deps: Pick<Deps, 'matter' | 'storages' | 's3' | 'objectUploadSessions'>,
  params: {
    orgId: string
    objectId: string
    sessionId: string
    partNumbers: PresignObjectUploadPartsInput['partNumbers']
  },
): Promise<{
  uploadId: string | null
  mode: 'single' | 'multipart'
  partSize: number
  partCount: number
  presignedExpiresAt: string
  requiredHeaders: Record<string, string>
  parts: ObjectUploadInstructions['parts']
}> {
  const { matter, storage } = await loadObjectForUploadSession(deps, params.orgId, params.objectId)
  const record = await deps.objectUploadSessions.get(params.orgId, params.objectId, params.sessionId)
  if (!record) throw new ObjectUploadSessionError('not_found')
  if (record.status !== 'active' || record.expiresAt.getTime() <= Date.now()) {
    throw new ObjectUploadSessionError('invalid_state')
  }
  const partCount = uploadPartCount(matter.size ?? 0, record.partSize)
  if (new Set(params.partNumbers).size !== params.partNumbers.length) {
    throw new ObjectUploadSessionError('invalid_state', 'Duplicate part numbers are not allowed')
  }
  for (const partNumber of params.partNumbers) {
    if (partNumber < 1 || partNumber > partCount) {
      throw new ObjectUploadSessionError('invalid_state', 'Part number is outside this upload session')
    }
  }
  const presignedExpiresAt = new Date(Date.now() + UPLOAD_PRESIGNED_URL_TTL_SECONDS * 1000).toISOString()
  if (record.uploadId == null) {
    const headers = signedUploadHeaders(matter.type || undefined)
    const parts = await Promise.all(
      params.partNumbers.map(async (partNumber) => ({
        partNumber,
        url: await deps.s3.presignUpload(
          storage,
          record.storageKey,
          matter.type || undefined,
          UPLOAD_PRESIGNED_URL_TTL_SECONDS,
        ),
        expiresAt: presignedExpiresAt,
        headers,
        offset: 0,
        length: matter.size ?? 0,
      })),
    )
    return {
      uploadId: null,
      mode: 'single',
      partSize: record.partSize,
      partCount,
      presignedExpiresAt,
      requiredHeaders: headers,
      parts,
    }
  }
  const uploadId = record.uploadId
  const parts = await Promise.all(
    params.partNumbers.map(async (partNumber) => ({
      partNumber,
      url: await deps.s3.presignUploadPart(
        storage,
        record.storageKey,
        uploadId,
        partNumber,
        UPLOAD_PRESIGNED_URL_TTL_SECONDS,
      ),
      expiresAt: presignedExpiresAt,
      headers: {},
      offset: (partNumber - 1) * record.partSize,
      length: Math.min(record.partSize, (matter.size ?? 0) - (partNumber - 1) * record.partSize),
    })),
  )
  return {
    uploadId,
    mode: 'multipart',
    partSize: record.partSize,
    partCount,
    presignedExpiresAt,
    requiredHeaders: {},
    parts,
  }
}

export type CompleteUploadOutcome =
  | { ok: true; matter: Matter }
  | { ok: false; reason: 'not_found' }
  | { ok: false; error: AppError }

// Finalizes a draft upload (draft → live). Multipart uploads are completed first,
// then every upload is HEADed so the persisted type matches the object's final
// metadata. Single PutObject uploads additionally verify the reported ETag.
export async function completeUpload(
  deps: Pick<
    Deps,
    'matter' | 'storages' | 's3' | 'objectUploadSessions' | 'quota' | 'storageUsage' | 'audit' | 'share' | 'torrents'
  >,
  params: {
    orgId: string
    objectId: string
    sessionId: string
    parts: CompleteObjectUploadInput['parts']
    actorId: string
  },
): Promise<CompleteUploadOutcome> {
  const { matter: sessionMatter, storage } = await loadObjectForUploadSession(deps, params.orgId, params.objectId)
  const record = await deps.objectUploadSessions.get(params.orgId, params.objectId, params.sessionId)
  if (!record) throw new ObjectUploadSessionError('not_found')
  const retryingCompletedMultipartActivation =
    record.status === 'completed' && record.uploadId != null && sessionMatter.status === 'draft'
  if (record.status === 'completed') {
    if (sessionMatter.status === 'active') return { ok: true, matter: sessionMatter }
    if (!retryingCompletedMultipartActivation) throw new ObjectUploadSessionError('invalid_state')
  }
  if (
    (record.status !== 'active' && !retryingCompletedMultipartActivation) ||
    record.expiresAt.getTime() <= Date.now()
  ) {
    throw new ObjectUploadSessionError('invalid_state')
  }

  const completedParts = validateCompletionParts(
    params.parts,
    uploadPartCount(sessionMatter.size ?? 0, record.partSize),
  )

  if (record.uploadId != null && !retryingCompletedMultipartActivation) {
    try {
      await deps.s3.completeMultipartUpload(storage, record.storageKey, record.uploadId, completedParts)
    } catch (error) {
      throw new ObjectUploadSessionError(
        'storage_failure',
        `Storage multipart upload complete failed: ${(error as Error).message}`,
      )
    }
    await deps.objectUploadSessions.setStatus(record.id, 'completed')
  }

  let head: { size: number; contentType?: string; etag: string }
  try {
    head = await deps.s3.headObject(storage, record.storageKey)
  } catch (error) {
    throw new ObjectUploadSessionError(
      'invalid_state',
      `Uploaded object not found: ${(error as Error).message}`,
      'object_not_found',
    )
  }
  if (record.uploadId == null) {
    const reported = completedParts[0]?.etag
    if (!reported || reported !== head.etag) {
      throw new ObjectUploadSessionError('invalid_state', 'Uploaded object ETag does not match', 'etag_mismatch')
    }
  }
  // Draft → live: reserve quota, apply the stored conflict strategy, activate.
  const { matter, quotaExceeded: exceeded } = await confirmUpload(deps, params.objectId, params.orgId, {
    onConflict: record.onConflict,
    contentType: head.contentType ?? null,
    purgeReplaced: (incumbent) => purgeRecursively(deps, params.orgId, [incumbent]).then(() => undefined),
  })
  if (exceeded) {
    return { ok: false, error: quotaExceeded() }
  }
  if (!matter) {
    return { ok: false, reason: 'not_found' }
  }
  if (record.uploadId == null) {
    await deps.objectUploadSessions.setStatus(record.id, 'completed')
  }
  // A fill task's upload landed under bt/: its torrent entry is uploaded.
  await markFillObjectUploaded(deps, { storageId: storage.id, objectKey: record.storageKey, size: head.size })
  return { ok: true, matter }
}

// Aborts an in-progress upload and discards the draft. Retries finish draft
// cleanup if a previous abort marked the session first; rejects active completions.
export async function abortUpload(
  deps: Pick<Deps, 'matter' | 'storages' | 's3' | 'objectUploadSessions'>,
  params: { orgId: string; objectId: string; sessionId: string; actorId: string; strictStorageCleanup?: boolean },
): Promise<void> {
  const record = await deps.objectUploadSessions.get(params.orgId, params.objectId, params.sessionId)
  if (!record) throw new ObjectUploadSessionError('not_found')
  if (record.status === 'aborted') {
    const sessionMatter = await deps.matter.get(params.objectId, params.orgId)
    if (sessionMatter?.status === 'draft') {
      await deps.matter.cancelDraft(params.objectId, params.orgId)
    }
    return
  }

  const { matter: sessionMatter, storage } = await loadObjectForUploadSession(deps, params.orgId, params.objectId)
  if (record.status === 'completed') {
    if (sessionMatter.status !== 'draft' || record.uploadId == null) {
      throw new ObjectUploadSessionError('invalid_state', 'Upload already completed')
    }
    try {
      await deps.s3.deleteObject(storage, record.storageKey)
    } catch (error) {
      throw new ObjectUploadSessionError('storage_failure', `Storage cleanup failed: ${(error as Error).message}`)
    }
    await deps.objectUploadSessions.setStatus(record.id, 'aborted')
    await deps.matter.cancelDraft(params.objectId, params.orgId)
    return
  }

  if (record.uploadId != null) {
    try {
      await deps.s3.abortMultipartUpload(storage, record.storageKey, record.uploadId)
    } catch (error) {
      throw new ObjectUploadSessionError(
        'storage_failure',
        `Storage multipart upload abort failed: ${(error as Error).message}`,
      )
    }
  } else {
    // Single PutObject: best-effort cleanup; the browser may abort before any
    // bytes reach S3.
    try {
      await deps.s3.deleteObject(storage, record.storageKey)
    } catch (error) {
      if (params.strictStorageCleanup) {
        throw new ObjectUploadSessionError('storage_failure', `Storage cleanup failed: ${(error as Error).message}`)
      }
    }
  }
  await deps.objectUploadSessions.setStatus(record.id, 'aborted')
  await deps.matter.cancelDraft(params.objectId, params.orgId)
}

// ─── Detail / download ────────────────────────────────────────────────────────

export type GetObjectOutcome =
  | { ok: true; matter: Matter }
  | {
      ok: true
      matter: Matter
      downloadUrl: string
      receipt: { bytes: number; storageId: string; trafficEventId: string }
    }
  | { ok: false; error: AppError }

// Loads an object; for files it meters egress (consume traffic quota → report to
// Cloud, refunding on a block) before presigning the download URL, refunding the
// quota if signing fails. The handler renders the JSON / 404 / 422 / 402
// responses; the metering decision and rollback live here.
export async function getObject(
  deps: Pick<
    Deps,
    'matter' | 'storages' | 's3' | 'quota' | 'licenseBinding' | 'licensingCloud' | 'cloudTrafficReports'
  >,
  params: { orgId: string; objectId: string; cloudBaseUrl: string },
): Promise<GetObjectOutcome> {
  const matter = await deps.matter.get(params.objectId, params.orgId)
  // Live objects only — a trashed object is fetched via GET /trash/objects/{id}.
  if (!matter || matter.trashedAt != null) return { ok: false, error: notFound() }
  if (matter.dirtype !== DirType.FILE || !matter.object) return { ok: true, matter }

  const storage = await deps.storages.get(matter.storageId)
  if (!storage) return { ok: false, error: storageNotFound() }

  const bytes = matter.size ?? 0
  const trafficEventId = createTrafficEventId()
  const metered = await meterDownloadTraffic(deps, {
    cloudBaseUrl: params.cloudBaseUrl,
    orgId: params.orgId,
    bytes,
    storage,
    source: 'object_download',
    sourceId: matter.id,
    eventId: trafficEventId,
  })
  if (!metered.ok) {
    return {
      ok: false,
      error:
        metered.reason === 'quota_exceeded'
          ? quotaExceeded('Traffic quota exceeded')
          : insufficientCredits('Insufficient credits', { metadata: { resource: 'storage_egress' } }),
    }
  }

  let downloadUrl: string
  try {
    downloadUrl = await deps.s3.presignDownload(storage, matter.object, matter.name)
  } catch (error) {
    await reverseDownloadTraffic(deps, { orgId: params.orgId, bytes, eventId: trafficEventId })
    throw error
  }
  try {
    await confirmDownloadTraffic(deps, { eventId: trafficEventId })
  } catch (error) {
    await reverseDownloadTraffic(deps, { orgId: params.orgId, bytes, eventId: trafficEventId })
    throw error
  }
  return { ok: true, matter, downloadUrl, receipt: { bytes, storageId: storage.id, trafficEventId } }
}

// ─── Trash listing / detail ─────────────────────────────────────────────────

// Lists trashed objects, ROOTS ONLY (a trashed folder shows one entry, not its
// cascade-marked subtree; an item trashed before its folder is its own entry).
// Paginated over the root set.
export async function listTrashedObjects(
  deps: Pick<Deps, 'matter'>,
  params: {
    orgId: string
    pageSize: number
    search?: string
    after?: { trashedAt: number; createdAt: Date; id: string }
  },
): Promise<{
  ok: true
  result: {
    items: Matter[]
    nextBoundary: { trashedAt: number; createdAt: Date; id: string } | null
  }
}> {
  const result = await deps.matter.listTrashedRootPage(params.orgId, {
    pageSize: params.pageSize,
    search: params.search,
    after: params.after,
  })
  return {
    ok: true,
    result,
  }
}

// Loads a single trashed object (GET /trash/objects/{id}); a live object is 404
// here (use GET /objects/{id}).
export async function getTrashObject(
  deps: Pick<Deps, 'matter'>,
  params: { orgId: string; objectId: string },
): Promise<{ ok: true; matter: Matter } | { ok: false; error: AppError }> {
  const matter = await deps.matter.get(params.objectId, params.orgId)
  if (!matter || matter.trashedAt == null) return { ok: false, error: notFound() }
  return { ok: true, matter }
}

// ─── Update / trash / restore ──────────────────────────────────────────────────

export type UpdateObjectOutcome = { ok: true; matter: Matter } | { ok: false; error: AppError }

export async function updateObject(
  deps: Pick<Deps, 'matter' | 'downloadTasks'>,
  params: { orgId: string; objectId: string; input: PatchMatterInput },
): Promise<UpdateObjectOutcome> {
  const { name, parent, onConflict } = params.input
  const existing = await deps.matter.get(params.objectId, params.orgId)
  if (!existing) return { ok: false, error: notFound() }
  if (parent !== undefined && parent !== existing.parent) {
    const missingParent = await findMissingParentFolder(deps, { orgId: params.orgId, parent })
    if (missingParent) return { ok: false, error: missingParent }
  }
  if ((name !== undefined && name !== existing.name) || (parent !== undefined && parent !== existing.parent)) {
    await assertFolderNotUsedByDownload(deps, { orgId: params.orgId, folder: existing })
  }
  const matter = await deps.matter.update(params.objectId, params.orgId, { name, parent, onConflict })
  return matter ? { ok: true, matter } : { ok: false, error: notFound() }
}

export type TrashObjectOutcome = { ok: true; matter: Matter } | { ok: false; error: AppError }

export async function trashObject(
  deps: Pick<Deps, 'matter' | 'downloadTasks'>,
  params: { orgId: string; objectId: string },
): Promise<TrashObjectOutcome> {
  const existing = await deps.matter.get(params.objectId, params.orgId)
  if (!existing) return { ok: false, error: notFound() }
  await assertFolderNotUsedByDownload(deps, { orgId: params.orgId, folder: existing })
  const matter = await deps.matter.trash(params.orgId, params.objectId)
  return matter ? { ok: true, matter } : { ok: false, error: notFound() }
}

export type RestoreObjectOutcome = { ok: true; matter: Matter } | { ok: false; error: AppError }

export async function restoreObject(
  deps: Pick<Deps, 'matter'>,
  params: { orgId: string; objectId: string; onConflict?: ConflictStrategy },
): Promise<RestoreObjectOutcome> {
  const matter = await deps.matter.restore(params.orgId, params.objectId, params.onConflict ?? 'fail')
  return matter ? { ok: true, matter } : { ok: false, error: notFound() }
}

// Authorizes a download-task-upload token to finalize a specific object: it may
// only complete its own draft (POST .../completions) and only within its target
// folder.
export type ConfirmAuthorizationOutcome = { ok: true } | { ok: false; error: AppError }

export async function authorizeTaskUploadConfirm(
  deps: Pick<Deps, 'matter' | 'downloaders' | 'downloadTasks'>,
  params: {
    orgId: string
    objectId: string
    taskId: string
    downloaderId: string
    targetFolder: string
  },
): Promise<ConfirmAuthorizationOutcome> {
  const matter = await deps.matter.get(params.objectId, params.orgId)
  if (!matter || !isWithinDownloadTarget(matter.parent, params.targetFolder)) {
    return { ok: false, error: forbidden() }
  }
  await assertTaskUploadAllowed(deps as Deps, { taskId: params.taskId, downloaderId: params.downloaderId })
  return { ok: true }
}

export async function authorizeTaskUploadAbort(
  deps: Pick<Deps, 'matter' | 'downloaders' | 'downloadTasks' | 'objectUploadSessions'>,
  params: {
    orgId: string
    objectId: string
    sessionId: string
    taskId: string
    downloaderId: string
    targetFolder: string
  },
): Promise<ConfirmAuthorizationOutcome> {
  const session = await deps.objectUploadSessions.get(params.orgId, params.objectId, params.sessionId)
  if (!session || session.createdBy !== `downloader:${params.downloaderId}`) {
    return { ok: false, error: forbidden() }
  }
  if (session?.status === 'aborted') {
    await assertTaskUploadAllowed(deps as Deps, { taskId: params.taskId, downloaderId: params.downloaderId })
    return { ok: true }
  }
  return authorizeTaskUploadConfirm(deps, params)
}

// A download task's upload token removes a file its own task created: the
// downloader's cleanup after a failed upload. The task never handed the file to
// the user, so it is purged rather than left in their trash, where it would
// still count against their quota. Folders stay, because another task may have
// joined a folder this one created.
export async function deleteTaskUploadFile(
  deps: Pick<Deps, 'matter' | 'downloaders' | 'downloadTasks' | 'storages' | 's3' | 'storageUsage' | 'share'>,
  params: { orgId: string; objectId: string; taskId: string; downloaderId: string },
): Promise<TrashObjectOutcome> {
  const { orgId, objectId } = params
  const matter = await deps.matter.get(objectId, orgId)
  if (!matter) return { ok: false, error: notFound() }
  if (matter.dirtype !== DirType.FILE || matter.createdByTaskId !== params.taskId) {
    return { ok: false, error: forbidden() }
  }
  await assertTaskUploadAllowed(deps as Deps, { taskId: params.taskId, downloaderId: params.downloaderId })
  const purged = await purgeTaskFile(deps, orgId, matter)
  return purged.ok ? { ok: true, matter } : { ok: false, error: notFound() }
}

// A canceled task's files never reached the user either, so they go the same
// way once the task settles to canceled. Its folders stay, as above.
export async function purgeCanceledTaskFiles(
  deps: Pick<Deps, 'matter' | 'storages' | 's3' | 'storageUsage' | 'share'>,
  orgId: string,
  taskId: string,
): Promise<void> {
  for (const matter of await deps.matter.listActiveFilesCreatedByTask(orgId, taskId)) {
    await purgeTaskFile(deps, orgId, matter)
  }
}

async function purgeTaskFile(
  deps: Pick<Deps, 'matter' | 'storages' | 's3' | 'storageUsage' | 'share'>,
  orgId: string,
  matter: Matter,
): Promise<DeleteObjectOutcome> {
  if (matter.trashedAt == null) await deps.matter.trash(orgId, matter.id)
  return deleteObject(deps, { orgId, objectId: matter.id })
}

// ─── Permanent delete (purge) ─────────────────────────────────────────────────

export type DeleteObjectOutcome =
  | { ok: true; id: string; purged: number }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_trashed' }

export async function deleteObject(
  deps: Pick<Deps, 'matter' | 'storages' | 's3' | 'storageUsage' | 'share'>,
  params: { orgId: string; objectId: string },
): Promise<DeleteObjectOutcome> {
  const ms = await deps.matter.collectForPurge(params.orgId, params.objectId)
  if (!ms) return { ok: false, reason: 'not_found' }
  // Only a trashed object can be permanently purged.
  if (ms[0].trashedAt == null) return { ok: false, reason: 'not_trashed' }
  const purged = await purgeRecursively(deps, params.orgId, ms)
  return { ok: true, id: ms[0].id, purged }
}

// ─── Copy (same org, quota-reserved) ──────────────────────────────────────────

export type CopyObjectOutcome = { ok: true; matter: Matter } | { ok: false; error: AppError }

export async function copyObject(
  deps: Pick<Deps, 'matter' | 'storages' | 's3' | 'quota' | 'storageUsage'>,
  params: { orgId: string; userId: string; actor?: ObjectActor; input: CopyObjectInput },
): Promise<CopyObjectOutcome> {
  const { orgId, userId, input } = params
  const identity = params.actor ? creatorIdentity(params.actor) : { type: 'user' as const, ref: userId, issuer: null }
  const { copyFrom, parent, onConflict } = input
  const source = await deps.matter.get(copyFrom, orgId)
  if (!source || source.trashedAt != null) return { ok: false, error: notFound() }
  const missingParent = await findMissingParentFolder(deps, { orgId, parent })
  if (missingParent) return { ok: false, error: missingParent }

  const sourceSize = source.size ?? 0
  const storage = source.object ? await deps.storages.get(source.storageId) : null
  if (source.object && !storage) return { ok: false, error: storageNotFound() }

  const copy = await withStorageUsageReservation(
    deps,
    { orgId, storageId: chargedStorageId(source), bytes: sourceSize },
    async (ctx) => {
      let newObject = ''
      if (source.object) {
        // storage is non-null here: a missing storage for an object-backed source
        // returns storage_not_found above.
        const objectStorage = storage as StorageRecord
        const duplicate = await duplicateMatterObject(deps.s3, {
          sourceStorage: objectStorage,
          sourceKey: source.object,
          targetStorage: objectStorage,
          uid: userId,
          orgId,
          name: source.name,
        })
        newObject = duplicate.key
        ctx.onRollback(() => releaseMatterObject(deps.s3, objectStorage, newObject))
      }
      return deps.matter.copy(source, parent, newObject, {
        onConflict,
        createdByActorType: identity.type,
        createdByActorRef: identity.ref,
        createdByActorIssuer: identity.issuer,
      })
    },
  )
  return { ok: true, matter: copy }
}

// ─── Cross-space transfer (copy / move into another org) ──────────────────────

export type TransferObjectResult = Awaited<ReturnType<typeof copyMatterToOrg>> & { sourceDeleted: boolean }

export type TransferObjectOutcome = { ok: true; result: TransferObjectResult } | { ok: false; error: AppError }

export async function transferObject(
  deps: Pick<Deps, 'matter' | 'storages' | 's3' | 'quota' | 'storageUsage' | 'share' | 'org' | 'downloadTasks'>,
  params: { orgId: string; userId: string; actor?: ObjectActor; objectId: string; input: TransferMatterInput },
): Promise<TransferObjectOutcome> {
  const { orgId, userId, objectId, input } = params
  const { targetOrgId, targetParent, mode } = input
  if (targetOrgId === orgId) return { ok: false, error: badRequest('Target must be a different space', 'SAME_ORG') }

  const source = await deps.matter.get(objectId, orgId)
  if (!source || source.status !== 'active' || source.trashedAt != null) return { ok: false, error: notFound() }

  // Copying out only needs read access on the source space (granted by the route
  // middleware); moving also trashes the source, which needs editor.
  if (mode === 'move' && !(await hasEditorAccess(deps, { orgId, userId }))) {
    return { ok: false, error: forbidden() }
  }
  if (mode === 'move') await assertFolderNotUsedByDownload(deps, { orgId, folder: source })
  if (!(await deps.org.canWriteToOrg(userId, targetOrgId))) {
    return { ok: false, error: forbidden() }
  }
  const missingParent = await findMissingParentFolder(deps, { orgId: targetOrgId, parent: targetParent })
  if (missingParent) return { ok: false, error: missingParent }

  const totalBytes = await deps.share.computeSourceBytes(source)
  if (!(await deps.share.hasQuotaForBytes(targetOrgId, totalBytes))) {
    return { ok: false, error: quotaExceeded() }
  }

  const result = await copyMatterToOrg(deps, {
    sourceMatter: source,
    currentUserId: userId,
    targetOrgId,
    targetParent,
    createdBy: params.actor ? creatorIdentity(params.actor) : undefined,
  })

  // Move = copy + delete source. Only delete when every file copied — a partial
  // copy must never destroy the originals. The source is purged (not trashed) so
  // its quota is actually released: trashed files still count toward usage, which
  // would otherwise double-charge the moved bytes in both spaces. The independent
  // copy already lives in the target space.
  let sourceDeleted = false
  if (mode === 'move' && result.skipped.length === 0) {
    const subtree = await deps.matter.collectForPurge(orgId, source)
    await purgeRecursively(deps, orgId, subtree)
    sourceDeleted = true
  }

  return { ok: true, result: { ...result, sourceDeleted } }
}

// ── upload confirmation (draft → active) ─────────────────────────────────────

// Quota-guarded draft→active confirmation. Composes the matter repo (conflict
// plan + draft activation) with the storage-usage reservation usecase, reaching
// the DB only through deps. Behavior preserved from the former matter service.
export type ConfirmUploadDeps = {
  matter: MatterRepo
  quota: QuotaRepo
  storageUsage: StorageUsageRepo
}

export interface ConfirmUploadOptions {
  onConflict?: ConflictStrategy
  teamQuotaEnabled?: boolean
  /** Undefined preserves the draft value; null records that storage returned no type. */
  contentType?: string | null
  /**
   * Overwrites the file being replaced: hard-purge it (delete row, S3 object,
   * shares). With it, a 'replace' frees the incumbent's quota so the upload is
   * charged as a net-size change — matching normal overwrite semantics. Without
   * it, replace falls back to trashing the incumbent.
   */
  purgeReplaced?: (incumbent: Matter) => Promise<void>
}

export async function confirmUpload(
  deps: ConfirmUploadDeps,
  id: string,
  orgId: string,
  opts: ConfirmUploadOptions = {},
): Promise<{ matter: Matter | null; quotaExceeded?: boolean }> {
  try {
    const existing = await deps.matter.get(id, orgId)
    if (!existing) return { matter: null }
    if (existing.status !== 'draft') return { matter: null }

    // Plan the overwrite now (side-effect-free). createMatter deferred it for
    // draft 'replace', so the incumbent is still active and the quota check
    // below accounts for its bytes being freed. The DB's partial unique index
    // fires on the status update as a final safety net against concurrent confirms.
    const plan = await deps.matter.planConflictResolution(
      orgId,
      existing.parent,
      existing.name,
      opts.onConflict ?? 'fail',
      { excludeId: existing.id, isFolder: false },
    )

    const bytes = existing.size ?? 0
    // Purging the incumbent frees its bytes, so only the net size increase needs
    // headroom; a final reconcile then sets usage to the exact active+trashed sum.
    const overwrites = plan.toTrash != null && opts.purgeReplaced != null
    const reserveBytes = overwrites ? Math.max(0, bytes - (plan.toTrash?.size ?? 0)) : bytes
    // An incumbent that references a torrent was never counted in its storage,
    // so the storage gains every byte of the new object.
    const referencesTorrent = overwrites && !!plan.toTrash && isTorrentKey(plan.toTrash.object)

    return await withStorageUsageReservation(
      { quota: deps.quota, storageUsage: deps.storageUsage },
      {
        orgId,
        storageId: existing.storageId,
        bytes: reserveBytes,
        teamQuotaEnabled: opts.teamQuotaEnabled ?? true,
        ...(referencesTorrent ? { storageBytes: bytes } : {}),
      },
      async () => {
        // Quota reserved — now safe to execute the overwrite (if any).
        if (plan.toTrash && opts.purgeReplaced) {
          await opts.purgeReplaced(plan.toTrash)
        } else {
          await deps.matter.commitConflictPlan(orgId, plan)
        }

        const now = new Date()
        const type = opts.contentType === undefined ? existing.type : (opts.contentType ?? '')
        const activated = await deps.matter.activateDraft(id, orgId, plan.finalName, type, now)
        if (!activated) {
          throw new Error('CONFIRM_UPLOAD_RACE')
        }

        // The purge reconciled usage before this row became active; recompute
        // once more so the new file's bytes are reflected.
        if (overwrites) await deps.storageUsage.reconcile(orgId, [existing.storageId])

        const confirmed = { ...existing, name: plan.finalName, type, status: 'active', updatedAt: now }

        return { matter: confirmed }
      },
    )
  } catch (error) {
    if (error instanceof StorageQuotaExceededError) return { matter: null, quotaExceeded: true }
    if (error instanceof Error && error.message === 'CONFIRM_UPLOAD_RACE') return { matter: null }
    throw error
  }
}

// ── recursive purge ──────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000
export const DEFAULT_TRASH_RETENTION_DAYS = 30

export type PurgeDeps = {
  s3: S3Gateway
  storages: StorageRepo
  storageUsage: StorageUsageRepo
  share: ShareRepo
  matter: MatterRepo
}

export async function purgeRecursively(deps: PurgeDeps, orgId: string, matters: Matter[]): Promise<number> {
  const keysByStorage = new Map<string, { storage: StorageRecord | null; keys: string[] }>()
  const affectedStorageIds = new Set<string>()

  for (const m of matters) {
    if (m.dirtype === DirType.FILE) affectedStorageIds.add(m.storageId)
    if (!m.object) continue
    let entry = keysByStorage.get(m.storageId)
    if (!entry) {
      const storage = await deps.storages.get(m.storageId)
      entry = { storage, keys: [] }
      keysByStorage.set(m.storageId, entry)
    }
    entry.keys.push(m.object)
  }

  for (const { storage, keys } of keysByStorage.values()) {
    if (storage) await releaseMatterObjects(deps.s3, storage, keys)
  }

  for (const m of matters) {
    await deps.share.revokeByMatter(m.id)
  }

  await deps.matter.purge(
    orgId,
    matters.map((m) => m.id),
  )
  if (affectedStorageIds.size > 0) await deps.storageUsage.reconcile(orgId, affectedStorageIds)
  return matters.length
}

/** Parses ZPAN_TRASH_RETENTION_DAYS; falls back to the default, 0 disables purge. */
export function resolveTrashRetentionDays(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_TRASH_RETENTION_DAYS
  const days = Number(raw)
  if (!Number.isFinite(days) || days < 0) return DEFAULT_TRASH_RETENTION_DAYS
  return Math.floor(days)
}

/**
 * Permanently purges trashed items older than `retentionDays` across all orgs,
 * reclaiming their quota. Retention of 0 disables auto-purge. Runs subtree at a
 * time via the same purge path as emptying the trash manually.
 */
export async function purgeExpiredTrash(deps: PurgeDeps, retentionDays: number, now = Date.now()): Promise<number> {
  if (retentionDays <= 0) return 0
  const cutoff = now - retentionDays * DAY_MS
  const orgIds = await deps.matter.listOrgIdsWithExpiredTrash(cutoff)

  let purged = 0
  for (const orgId of orgIds) {
    const roots = await deps.matter.listTrashedRoots(orgId)
    for (const root of roots) {
      if ((root.trashedAt ?? 0) >= cutoff) continue
      const matters = await deps.matter.collectForPurge(orgId, root.id)
      if (!matters) continue
      purged += await purgeRecursively(deps, orgId, matters)
    }
  }
  return purged
}

// ── save to drive ────────────────────────────────────────────────────────────

// Pure orchestration: copies a shared matter (file or folder) into another org,
// reserving target-org quota per file via withStorageUsageReservation. Reaches
// the outside world only through deps; matter creation goes through the matter
// repo port.

export type SaveToDriveDeps = {
  s3: S3Gateway
  storages: StorageRepo
  storageUsage: StorageUsageRepo
  quota: QuotaRepo
  share: ShareRepo
  matter: MatterRepo
}

export interface SaveShareInput {
  matter: Matter
  currentUserId: string
  targetOrgId: string
  targetParent: string
  teamQuotaEnabled?: boolean
  createdBy?: ActorIdentity
}

export interface SaveShareResult {
  saved: Matter[]
  skipped: Array<{ name: string; reason: string }>
}

export interface CopyMatterToOrgInput {
  sourceMatter: Matter
  currentUserId: string
  targetOrgId: string
  targetParent: string
  teamQuotaEnabled?: boolean
  createdBy?: ActorIdentity
}

// A matter copied into another space, keyed in a transfer by the source's id.
type MatterCopy = { source: Matter; copy: Matter }

function buildPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name
}

async function saveFile(
  deps: SaveToDriveDeps,
  sourceMatter: Matter,
  sourceStorage: StorageRecord,
  targetStorage: StorageRecord,
  currentUserId: string,
  targetOrgId: string,
  targetParent: string,
  teamQuotaEnabled = true,
  createdBy: ActorIdentity = { type: 'user', ref: currentUserId, issuer: null },
): Promise<Matter> {
  const bytes = sourceMatter.size ?? 0

  return withStorageUsageReservation(
    { quota: deps.quota, storageUsage: deps.storageUsage },
    {
      orgId: targetOrgId,
      storageId: isTorrentReference(sourceMatter.object, sourceStorage.id, targetStorage.id) ? null : targetStorage.id,
      bytes,
      teamQuotaEnabled,
    },
    async (ctx) => {
      const { key: dstKey } = await duplicateMatterObject(deps.s3, {
        sourceStorage,
        sourceKey: sourceMatter.object,
        targetStorage,
        uid: currentUserId,
        orgId: targetOrgId,
        name: sourceMatter.name,
      })
      ctx.onRollback(() => releaseMatterObject(deps.s3, targetStorage, dstKey))

      const newMatter = await deps.matter.create({
        orgId: targetOrgId,
        name: sourceMatter.name,
        type: sourceMatter.type,
        size: bytes,
        dirtype: DirType.FILE,
        parent: targetParent,
        object: dstKey,
        storageId: targetStorage.id,
        status: 'active',
        onConflict: 'rename',
        createdByActorType: createdBy.type,
        createdByActorRef: createdBy.ref,
        createdByActorIssuer: createdBy.issuer,
        metadata: metadataWithoutImages(sourceMatter.metadata),
      })

      return newMatter
    },
  )
}

async function saveFolderRecursive(
  deps: SaveToDriveDeps,
  sourceFolderMatter: Matter,
  sourceStorage: StorageRecord,
  targetStorage: StorageRecord,
  currentUserId: string,
  targetOrgId: string,
  targetParent: string,
  teamQuotaEnabled: boolean,
  createdBy: ActorIdentity,
  copies: Map<string, MatterCopy>,
): Promise<SaveShareResult> {
  const saved: Matter[] = []
  const skipped: Array<{ name: string; reason: string }> = []

  const rootFolder = await deps.matter.create({
    orgId: targetOrgId,
    name: sourceFolderMatter.name,
    type: 'folder',
    size: 0,
    dirtype: sourceFolderMatter.dirtype ?? undefined,
    parent: targetParent,
    object: '',
    storageId: targetStorage.id,
    status: 'active',
    onConflict: 'rename',
    createdByActorType: createdBy.type,
    createdByActorRef: createdBy.ref,
    createdByActorIssuer: createdBy.issuer,
    metadata: metadataWithoutImages(sourceFolderMatter.metadata),
  })
  saved.push(rootFolder)
  copies.set(sourceFolderMatter.id, { source: sourceFolderMatter, copy: rootFolder })

  const sourceRootPath = buildPath(sourceFolderMatter.parent, sourceFolderMatter.name)
  const targetRootPath = buildPath(targetParent, rootFolder.name)

  const queue: Array<{ sourcePath: string; targetPath: string }> = [
    { sourcePath: sourceRootPath, targetPath: targetRootPath },
  ]

  while (queue.length > 0) {
    const { sourcePath, targetPath } = queue.shift()!
    const children = await deps.share.listDirectActiveChildren(sourceFolderMatter.orgId, sourcePath)

    for (const child of children) {
      if (child.dirtype === DirType.FILE) {
        try {
          const newFile = await saveFile(
            deps,
            child,
            sourceStorage,
            targetStorage,
            currentUserId,
            targetOrgId,
            targetPath,
            teamQuotaEnabled,
            createdBy,
          )
          saved.push(newFile)
          copies.set(child.id, { source: child, copy: newFile })
        } catch (e) {
          skipped.push({ name: child.name, reason: (e as Error).message })
        }
      } else {
        const newFolder = await deps.matter.create({
          orgId: targetOrgId,
          name: child.name,
          type: 'folder',
          size: 0,
          dirtype: child.dirtype ?? undefined,
          parent: targetPath,
          object: '',
          storageId: targetStorage.id,
          status: 'active',
          onConflict: 'rename',
          createdByActorType: createdBy.type,
          createdByActorRef: createdBy.ref,
          createdByActorIssuer: createdBy.issuer,
          metadata: metadataWithoutImages(child.metadata),
        })
        saved.push(newFolder)
        copies.set(child.id, { source: child, copy: newFolder })
        queue.push({
          sourcePath: buildPath(child.parent, child.name),
          targetPath: buildPath(targetPath, newFolder.name),
        })
      }
    }
  }

  return { saved, skipped }
}

// Copy a file or folder (recursively) into another org. Quota is reserved in the
// target org per file; files that fail (e.g. quota) are reported in `skipped`
// rather than failing the whole operation.
export async function copyMatterToOrg(deps: SaveToDriveDeps, input: CopyMatterToOrgInput): Promise<SaveShareResult> {
  const { sourceMatter, currentUserId, targetOrgId, targetParent, teamQuotaEnabled = true, createdBy } = input

  const sourceStorage = await deps.storages.get(sourceMatter.storageId)
  if (!sourceStorage) throw new Error('Source storage not found')

  const targetStorage = await deps.storages.select()
  const identity = createdBy ?? { type: 'user', ref: currentUserId, issuer: null }

  const copies = new Map<string, MatterCopy>()
  let result: SaveShareResult
  if (sourceMatter.dirtype === DirType.FILE) {
    const newMatter = await saveFile(
      deps,
      sourceMatter,
      sourceStorage,
      targetStorage,
      currentUserId,
      targetOrgId,
      targetParent,
      teamQuotaEnabled,
      identity,
    )
    copies.set(sourceMatter.id, { source: sourceMatter, copy: newMatter })
    result = { saved: [newMatter], skipped: [] }
  } else {
    result = await saveFolderRecursive(
      deps,
      sourceMatter,
      sourceStorage,
      targetStorage,
      currentUserId,
      targetOrgId,
      targetParent,
      teamQuotaEnabled,
      identity,
      copies,
    )
  }

  await relinkMediaImages(deps, targetOrgId, copies)
  return result
}

// The copies carried their metadata without image references, since a sidecar
// may be copied after the video that names it. Now that every copy exists, each
// reference points at the copy of its image; one to an image that did not travel
// stays out, because the original lives in another space.
async function relinkMediaImages(
  deps: Pick<SaveToDriveDeps, 'matter'>,
  targetOrgId: string,
  copies: Map<string, MatterCopy>,
): Promise<void> {
  for (const { source, copy } of copies.values()) {
    const media = source.metadata?.media
    if (!media || !hasMediaImages(media)) continue
    const remapped = remapMediaImages(media, (imageId) => copies.get(imageId)?.copy.id)
    if (hasMediaImages(remapped)) {
      await deps.matter.setMediaMetadata(targetOrgId, copy.id, remapped, { onlyIfAbsent: false })
    }
  }
}

export async function saveShareToDrive(deps: SaveToDriveDeps, input: SaveShareInput): Promise<SaveShareResult> {
  const { matter: sourceMatter, ...rest } = input
  return copyMatterToOrg(deps, {
    ...rest,
    sourceMatter,
  })
}
