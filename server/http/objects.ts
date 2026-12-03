import { z } from '@hono/zod-openapi'
import { AuthorizationScope } from '@shared/authorization'
import { DirType } from '@shared/constants'
import {
  actorIdentitySchema,
  actorProfileSchema,
  completeObjectUploadSchema,
  copyObjectBodySchema,
  createMatterSchema,
  cursorPageQuerySchema,
  cursorPageSchema,
  errorResponseSchema,
  mediaMetadataSchema,
  objectUploadInstructionsSchema,
  opaqueIdSchema,
  patchMatterSchema,
  presignObjectUploadPartsResponseSchema,
  presignObjectUploadPartsSchema,
  transferMatterSchema,
} from '@shared/schemas'
import type { Context } from 'hono'
import { ZPAN_CLOUD_URL_DEFAULT } from '../../shared/constants'
import { buildErrorBody } from '../lib/http-errors'
import { transferAuditActor } from '../middleware/audit-transfers'
import { requestLanguage } from '../middleware/error-handler'
import { boundWorkspaceOrgId, type Env } from '../middleware/platform'
import { clearMediaMetadata, getMediaMetadata, setEditorMediaMetadata, setTaskMediaMetadata } from '../usecases/media'
import {
  abortUpload,
  authorizeTaskUploadAbort,
  authorizeTaskUploadConfirm,
  completeUpload,
  copyObject,
  createObject,
  deleteTaskUploadFile,
  getObject,
  getObjectCreator,
  isWithinDownloadTarget,
  listObjects,
  matterCreatorIdentity,
  type ObjectActor,
  ObjectUploadSessionError,
  presignUploadSessionParts,
  transferObject,
  trashObject,
  updateObject,
} from '../usecases/object'
import {
  badRequest,
  type ErrorText,
  forbidden,
  localizeMessage,
  type Matter,
  type MatterListItem,
  quotaExceeded,
  unauthorized,
} from '../usecases/ports'
import { describeCapacityRequirement } from '../usecases/store/store'
import {
  abortFillUpload,
  completeFillUpload,
  createFillFile,
  createFillFolder,
  deleteFillEntry,
  type ListFill,
  listFillEntries,
  listFillFor,
  presignFillParts,
  setFillMedia,
} from '../usecases/torrents/list-fill'
import { recordDownloadIssued } from '../usecases/transfer-activity'
import { authRoute, errorResponse, jsonBody, jsonContent } from './openapi'
import { decodeOptionalPageToken, directoryCursorCodec, encodeNextPageToken, pageQueryFingerprint } from './page-token'
import { createRouter } from './router'

// The wire shape of a file/folder — exactly what the API serializes. Timestamps
// are strings here (the domain `Matter` carries them as `Date`); `toMatterDTO`
// below bridges the two, so this schema is provably what handlers return. Doc-only
// for the frontend (callers go through `unwrap<T>()`), but the single source the
// OpenAPI document and SDKs derive the `Matter` model from.
const matterSchema = z
  .object({
    id: opaqueIdSchema,
    orgId: opaqueIdSchema,
    alias: z.string(),
    name: z.string(),
    type: z.string(),
    size: z.number().int().nullable(),
    dirtype: z.number().int().nullable(),
    parent: z
      .string()
      .describe('Slash-delimited parent folder path relative to the workspace root; empty for root objects.'),
    object: z.string(),
    storageId: opaqueIdSchema,
    status: z.string(),
    trashedAt: z.number().int().nullable(),
    createdBy: actorIdentitySchema.nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('Matter')

type MatterDTO = z.infer<typeof matterSchema>

// The one place the domain `Matter` crosses to the wire: serialize `Date`
// timestamps to ISO strings, pass everything else through. Its return type is the
// schema's inferred type, so a drift between `Matter` and `matterSchema` is a
// compile error — not a silent lie in the document.
function toMatterDTO(m: Matter, createdBy: MatterDTO['createdBy']): MatterDTO {
  return {
    id: m.id,
    orgId: m.orgId,
    alias: m.alias,
    name: m.name,
    type: m.type,
    size: m.size,
    dirtype: m.dirtype,
    parent: m.parent,
    object: m.object,
    storageId: m.storageId,
    status: m.status,
    trashedAt: m.trashedAt,
    createdBy,
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.updatedAt.toISOString(),
  }
}

export async function createCapacityRequestHash(orgId: string, input: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify({ orgId, input, challengeId: crypto.randomUUID() }))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

const objectListItemSchema = matterSchema
  .extend({ hasChildren: z.boolean().describe('Whether this folder contains at least one child folder.') })
  .openapi('ObjectListItem')
type ObjectListItemDTO = z.infer<typeof objectListItemSchema>

function toObjectListItemDTO(item: MatterListItem, createdBy: MatterDTO['createdBy']): ObjectListItemDTO {
  return { ...toMatterDTO(item, createdBy), hasChildren: item.hasChildren }
}

function matterDTO(matter: Matter): MatterDTO {
  return toMatterDTO(matter, matterCreatorIdentity(matter))
}

const objectPageSchema = cursorPageSchema(objectListItemSchema, 'ObjectPage')

// POST / returns the created object plus, for a file draft, the upload
// instructions: the server-decided part size and the presigned URLs to PUT each
// slice to (1 URL = single PutObject, N URLs = multipart).
const objectCreateResultSchema = matterSchema.extend({ upload: objectUploadInstructionsSchema.optional() })
const CAPACITY_REQUIRED_MESSAGE: ErrorText =
  'This workspace does not have enough storage for this file. Upgrade its storage to continue.'

// 402 is the standard AIP-193 error (reason CAPACITY_REQUIRED, message in the
// request's language) plus the offer a client needs to buy capacity and retry.
const capacityRequiredSchema = errorResponseSchema
  .extend({
    requestHash: z.string(),
    requestedBytes: z.number().int().nonnegative(),
    usedBytes: z.number().int().nonnegative(),
    quotaBytes: z.number().int().nonnegative(),
    offers: z.array(
      z.object({
        resourceId: z.string(),
        productId: z.string(),
        priceId: z.string(),
        name: z.string(),
        description: z.string().nullable(),
        storageBytes: z.number().int().nonnegative(),
        amount: z.number().int().positive(),
        currency: z.string(),
        interval: z.string().nullable(),
        intervalCount: z.number().int().positive().nullable(),
        purchaseUrl: z.string(),
      }),
    ),
  })
  .openapi('CapacityRequired')

// GET /{id} returns the object plus, when egress is metered/allowed, a presigned
// download URL.
const objectWithDownloadSchema = matterSchema.extend({ downloadUrl: z.string().optional() })

// List endpoint reads query params ad-hoc; declared here for docs + RPC typing.
// The non-pagination filters are optional so callers may send any subset; `page`
// comes from the shared integer-coerced pagination schema. The file manager loads a
// whole folder client-side (no UI paging, FILES_PAGE_SIZE=500), so this list
// overrides the shared pageSize cap of 100 with a higher ceiling — the rest of the
// API keeps the 100 default. Live objects only — the recycle bin is GET /trash/objects.
const listObjectsQuerySchema = cursorPageQuerySchema.extend({
  parent: z
    .string()
    .describe('Slash-delimited parent folder path relative to the workspace root; empty for the root.')
    .optional(),
  path: z
    .string()
    .describe('Alias for parent: the slash-delimited parent folder path relative to the workspace root.')
    .optional(),
  name: z
    .string()
    .min(1)
    .describe('Only the live entry in the parent folder with this name, compared case-insensitively.')
    .optional(),
  type: z.string().optional(),
  search: z.string().optional(),
  orgId: opaqueIdSchema.optional(),
})

const idParam = z.object({ id: opaqueIdSchema })
const sessionParams = z.object({ id: opaqueIdSchema, uploadSessionId: opaqueIdSchema })
const abortUploadQuerySchema = z.object({
  strictStorageCleanup: z.enum(['1', 'true']).optional(),
})

// The caller acting on objects: a download-task-upload token acts on behalf of
// the task creator; otherwise it is the authenticated user.
function objectActor(c: Context<Env>): ObjectActor {
  const principal = c.get('principal')
  if (principal?.kind === 'download-task-upload') {
    return {
      kind: 'download-task-upload',
      downloaderId: principal.downloaderId,
      taskId: principal.taskId,
      targetFolder: principal.targetFolder,
      createdByUserId: principal.createdByUserId,
      identity: { type: 'device', ref: principal.downloaderId, issuer: null },
    }
  }
  const actor = c.get('authzContext').actor
  if (!actor) throw unauthorized()
  return {
    kind: 'user',
    userId: c.get('userId') as string,
    identity: { type: actor.type, ref: actor.ref, issuer: 'issuer' in actor ? (actor.issuer ?? null) : null },
  }
}

// The list-only fill a StremThru add's task upload token acts for
// (ADR 0019), or null for any other caller.
async function listFillOf(c: Context<Env>): Promise<ListFill | null> {
  const principal = c.get('principal')
  if (principal?.kind !== 'download-task-upload') return null
  return listFillFor(c.get('deps'), { taskId: principal.taskId, downloaderId: principal.downloaderId })
}

// The id recorded in matter/activity logs.
function actorId(c: Context<Env>): string {
  const principal = c.get('principal')
  if (principal?.kind === 'download-task-upload') return `downloader:${principal.downloaderId}`
  return c.get('userId') ?? 'system'
}

async function authorizeUploadSessionControl(
  c: Context<Env>,
  orgId: string,
  objectId: string,
  options: { uploadSessionId?: string } = {},
): Promise<void> {
  const principal = c.get('principal')
  if (principal?.kind !== 'download-task-upload') return
  if (options.uploadSessionId) {
    const authorized = await authorizeTaskUploadAbort(c.get('deps'), {
      orgId,
      objectId,
      sessionId: options.uploadSessionId,
      taskId: principal.taskId,
      downloaderId: principal.downloaderId,
      targetFolder: principal.targetFolder,
    })
    if (!authorized.ok) throw authorized.error
    return
  }
  const authorized = await authorizeTaskUploadConfirm(c.get('deps'), {
    orgId,
    objectId,
    taskId: principal.taskId,
    downloaderId: principal.downloaderId,
    targetFolder: principal.targetFolder,
  })
  if (!authorized.ok) throw authorized.error
}

const cloudBaseUrl = (c: Context<Env>) => c.get('platform').getEnv('ZPAN_CLOUD_URL') ?? ZPAN_CLOUD_URL_DEFAULT

const listRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_READ], minTeamRole: 'viewer', taskUpload: true },
  {
    operationId: 'listObjects',
    summary: 'List objects',
    tags: ['Objects'],
    method: 'get',
    path: '/',
    request: { query: listObjectsQuerySchema },
    responses: {
      200: jsonContent(objectPageSchema, 'Objects'),
      400: errorResponse('No active organization'),
      403: errorResponse('Forbidden'),
    },
  },
)

const createObjectRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_CREATE], minTeamRole: 'editor', taskUpload: true },
  {
    operationId: 'createObject',
    summary: 'Create object',
    description:
      'For a file, creates a draft and returns a self-contained direct-upload workflow. PUT each local file slice identified by upload.parts[].offset and upload.parts[].length to its presigned URL with the supplied headers, record each response ETag, then call upload.workflow.complete.operationId with every {partNumber, etag}. File bytes go directly to storage and never pass through ZPan. Use the advertised re-presign action for expired URLs and abort action to discard an unfinished draft.',
    tags: ['Objects'],
    method: 'post',
    path: '/',
    request: jsonBody(createMatterSchema, {
      name: 'notes.txt',
      type: 'text/plain',
      size: 12,
      parent: '',
      dirtype: 0,
      onConflict: 'fail',
    }),
    responses: {
      201: jsonContent(objectCreateResultSchema, 'Created object (folder, or file draft with upload instructions)'),
      402: jsonContent(capacityRequiredSchema, 'Additional workspace storage capacity is required'),
      400: errorResponse('No active organization or file too large'),
      403: errorResponse('Forbidden'),
      409: errorResponse('Name conflict, or the parent folder does not exist (PARENT_FOLDER_NOT_FOUND)'),
      422: errorResponse('Quota exceeded without an eligible capacity offer'),
      503: errorResponse('No storage configured'),
    },
  },
)

const presignPartsRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_CREATE], minTeamRole: 'editor', taskUpload: true },
  {
    operationId: 'presignObjectUploadParts',
    summary: 'Re-presign upload parts',
    description:
      'Returns replacement presigned PUT descriptors for the requested part numbers. Each descriptor includes the exact local file offset and length. Upload those slices, capture each response ETag, and finish through completeObjectUpload.',
    tags: ['Objects'],
    method: 'post',
    path: '/{id}/uploads/{uploadSessionId}/parts',
    request: { params: sessionParams, ...jsonBody(presignObjectUploadPartsSchema) },
    responses: {
      200: jsonContent(presignObjectUploadPartsResponseSchema, 'Presigned upload parts'),
      400: errorResponse('Invalid upload session'),
      403: errorResponse('Forbidden'),
      404: errorResponse('Not found'),
      502: errorResponse('Storage failure'),
    },
  },
)

const completionsRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_CREATE], minTeamRole: 'editor', taskUpload: true },
  {
    operationId: 'completeObjectUpload',
    summary: 'Complete upload',
    description:
      'Finalizes a direct upload after every advertised part has been PUT to storage. Send one {partNumber, etag} entry per part, using the ETag response header returned by storage.',
    tags: ['Objects'],
    method: 'post',
    path: '/{id}/uploads/{uploadSessionId}/completions',
    request: { params: sessionParams, ...jsonBody(completeObjectUploadSchema) },
    responses: {
      200: jsonContent(matterSchema, 'Finalized live object'),
      400: errorResponse('Invalid upload session'),
      403: errorResponse('Forbidden'),
      404: errorResponse('Not found'),
      422: errorResponse('Quota exceeded'),
      502: errorResponse('Storage failure'),
    },
  },
)

const abortUploadRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_CREATE], minTeamRole: 'editor', taskUpload: true },
  {
    operationId: 'abortObjectUpload',
    summary: 'Abort upload',
    tags: ['Objects'],
    method: 'delete',
    path: '/{id}/uploads/{uploadSessionId}',
    request: { params: sessionParams, query: abortUploadQuerySchema },
    responses: {
      204: { description: 'Aborted upload and discarded the draft' },
      400: errorResponse('Invalid upload session'),
      403: errorResponse('Forbidden'),
      404: errorResponse('Not found'),
      502: errorResponse('Storage cleanup failed'),
    },
  },
)

const getObjectRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_READ], minTeamRole: 'viewer' },
  {
    operationId: 'getObject',
    summary: 'Get object',
    tags: ['Objects'],
    method: 'get',
    path: '/{id}',
    request: { params: idParam },
    responses: {
      200: jsonContent(objectWithDownloadSchema, 'Object'),
      400: errorResponse('No active organization'),
      402: errorResponse('Insufficient credits'),
      404: errorResponse('Not found'),
      422: errorResponse('Traffic quota exceeded'),
    },
  },
)

const getObjectCreatorRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_READ], minTeamRole: 'viewer' },
  {
    operationId: 'getObjectCreator',
    summary: 'Get object creator',
    tags: ['Objects'],
    method: 'get',
    path: '/{id}/creator',
    request: { params: idParam },
    responses: {
      200: jsonContent(actorProfileSchema, 'Object creator profile'),
      400: errorResponse('No active organization'),
      404: errorResponse('Not found'),
    },
  },
)

const patchObjectRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_UPDATE], minTeamRole: 'editor' },
  {
    operationId: 'updateObject',
    summary: 'Update object',
    tags: ['Objects'],
    method: 'patch',
    path: '/{id}',
    request: { params: idParam, ...jsonBody(patchMatterSchema) },
    responses: {
      200: jsonContent(matterSchema, 'Updated object'),
      400: errorResponse('Bad request'),
      404: errorResponse('Not found'),
      409: errorResponse('Name conflict, or the destination folder does not exist (PARENT_FOLDER_NOT_FOUND)'),
    },
  },
)

const deleteObjectRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_DELETE], minTeamRole: 'editor', taskUpload: true },
  {
    operationId: 'deleteObject',
    summary: 'Delete object',
    tags: ['Objects'],
    method: 'delete',
    path: '/{id}',
    request: { params: idParam },
    responses: {
      // Soft delete: the object moves to trash (GET /trash/objects). Permanent
      // removal is DELETE /trash/objects/{id}. A download task's upload token
      // may remove only a file its own task created, and removes it permanently.
      204: { description: 'Object moved to trash' },
      400: errorResponse('No active organization'),
      403: errorResponse('Forbidden'),
      404: errorResponse('Not found'),
    },
  },
)

const copyObjectRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_UPDATE], minTeamRole: 'editor' },
  {
    operationId: 'copyObject',
    summary: 'Copy object',
    tags: ['Objects'],
    method: 'post',
    path: '/{id}/copies',
    request: { params: idParam, ...jsonBody(copyObjectBodySchema) },
    responses: {
      201: jsonContent(matterSchema, 'Copied object'),
      400: errorResponse('No active organization'),
      404: errorResponse('Not found'),
      409: errorResponse('Name conflict, or the destination folder does not exist (PARENT_FOLDER_NOT_FOUND)'),
    },
  },
)

const transferObjectRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_UPDATE], minTeamRole: 'viewer' },
  {
    operationId: 'transferObject',
    summary: 'Transfer object to another space',
    tags: ['Objects'],
    method: 'post',
    path: '/{id}/transfers',
    request: { params: idParam, ...jsonBody(transferMatterSchema) },
    responses: {
      201: jsonContent(
        z
          .object({
            saved: z.array(matterSchema),
            skipped: z.array(z.object({ name: z.string(), reason: z.string() })),
            sourceDeleted: z.boolean(),
          })
          .openapi('TransferResult'),
        'Transferred object',
      ),
      400: errorResponse('Invalid transfer target'),
      403: errorResponse('Forbidden'),
      404: errorResponse('Not found'),
      409: errorResponse('The destination folder does not exist (PARENT_FOLDER_NOT_FOUND)'),
      422: errorResponse('Quota exceeded'),
    },
  },
)

const mediaMetadataPath = '/{id}/metadata/media'

const getMediaMetadataRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_READ], minTeamRole: 'viewer' },
  {
    operationId: 'getObjectMediaMetadata',
    summary: 'Get media metadata',
    description: "The object's `media` file metadata: its movie, show or episode match.",
    tags: ['Objects'],
    method: 'get',
    path: mediaMetadataPath,
    request: { params: idParam },
    responses: {
      200: jsonContent(mediaMetadataSchema, 'The media metadata on the object'),
      403: errorResponse('Forbidden'),
      404: errorResponse('Not found, or the object has no media metadata'),
    },
  },
)

const putMediaMetadataRoute = authRoute(
  {
    scopes: [AuthorizationScope.OBJECTS_CREATE],
    minTeamRole: 'editor',
    taskUpload: true,
  },
  {
    operationId: 'replaceObjectMediaMetadata',
    summary: 'Set media metadata',
    description:
      "Sets the object's `media` file metadata. An editor of the workspace replaces whatever the object carries; image fields must name live images in the workspace, and a show folder moved to another series takes its episodes of the old series along. A download task's upload token may set it only on the objects its task uploaded and on a folder in its target folder that has no media metadata yet. Image fields are matter ids of the images.",
    tags: ['Objects'],
    method: 'put',
    path: mediaMetadataPath,
    request: { params: idParam, ...jsonBody(mediaMetadataSchema) },
    responses: {
      200: jsonContent(mediaMetadataSchema, 'The media metadata now on the object'),
      403: errorResponse('Forbidden'),
      404: errorResponse('Not found'),
      409: errorResponse('The folder already has media metadata'),
      422: errorResponse('An image field does not name an image in the workspace'),
    },
  },
)

const deleteMediaMetadataRoute = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_UPDATE], minTeamRole: 'editor' },
  {
    operationId: 'deleteObjectMediaMetadata',
    summary: 'Clear media metadata',
    description:
      "Clears the object's `media` file metadata, so it leaves Movies or TV Shows. A show folder's episodes of its series lose theirs too. No file is touched.",
    tags: ['Objects'],
    method: 'delete',
    path: mediaMetadataPath,
    request: { params: idParam },
    responses: {
      204: { description: 'Media metadata cleared' },
      403: errorResponse('Forbidden'),
      404: errorResponse('Not found, or the object has no media metadata'),
    },
  },
)

const app = createRouter()

const objects = app
  .openapi(listRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')

    const query = c.req.valid('query')
    const parent = query.path ?? query.parent ?? ''
    const principal = c.get('principal')
    if (principal?.kind === 'download-task-upload') {
      if (query.search !== undefined) throw forbidden('Search is not allowed for task uploads')
      if (!isWithinDownloadTarget(parent, principal.targetFolder)) {
        throw forbidden('Target folder is outside task authorization')
      }
      const fill = await listFillOf(c)
      if (fill) {
        const items = await listFillEntries(c.get('deps'), fill, {
          parent,
          name: query.name,
          pageSize: query.pageSize,
        })
        return c.json(
          { items: items.map((item) => toObjectListItemDTO(item, matterCreatorIdentity(item))), nextPageToken: null },
          200,
        )
      }
    }
    const fingerprint = await pageQueryFingerprint({
      orgId: query.orgId ?? orgId,
      parent,
      name: query.name ?? null,
      type: query.type ?? null,
      search: query.search ?? null,
      pageSize: query.pageSize,
    })
    const after = await decodeOptionalPageToken(c.get('platform'), query.pageToken, {
      query: fingerprint,
      codec: directoryCursorCodec,
    })
    const result = await listObjects(c.get('deps'), {
      orgId,
      userId: c.get('userId')!,
      boundOrgId: boundWorkspaceOrgId(c.get('authzContext')),
      orgOverride: query.orgId,
      filters: {
        parent,
        name: query.name,
        typeFilter: query.type,
        search: query.search,
        pageSize: query.pageSize,
        after,
      },
    })
    if (!result.ok) throw result.error
    return c.json(
      {
        items: result.result.items.map((item) => toObjectListItemDTO(item, matterCreatorIdentity(item))),
        nextPageToken: await encodeNextPageToken(c.get('platform'), result.result.nextBoundary, {
          query: fingerprint,
          codec: directoryCursorCodec,
        }),
      },
      200,
    )
  })
  .openapi(getObjectCreatorRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')
    const result = await getObjectCreator(c.get('deps'), {
      orgId,
      objectId: c.req.valid('param').id,
    })
    if (!result.ok) throw result.error
    return c.json(result.creator, 200)
  })
  .openapi(createObjectRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')

    const input = c.req.valid('json')
    if (input.storageId && c.get('userRole') !== 'admin') throw forbidden('Forbidden')

    // A StremThru add's task writes no drive rows: its uploads land in the
    // torrent's own layout (ADR 0019).
    const fill = await listFillOf(c)
    if (fill) {
      if (!isWithinDownloadTarget(input.parent ?? '', fill.task.targetFolder)) {
        throw forbidden('Target folder is outside task authorization')
      }
      if (input.dirtype !== DirType.FILE) {
        const folder = await createFillFolder(c.get('deps'), fill, { parent: input.parent ?? '', name: input.name })
        return c.json(matterDTO(folder), 201)
      }
      const created = await createFillFile(c.get('deps'), fill, {
        parent: input.parent ?? '',
        name: input.name,
        size: input.size ?? 0,
        torrentPath: input.torrentPath,
        onConflict: input.onConflict ?? 'fail',
        actorId: actorId(c),
      })
      return c.json({ ...matterDTO(created.matter), upload: created.upload }, 201)
    }
    const result = await createObject(c.get('deps'), { orgId, actor: objectActor(c), input })
    if (!result.ok) {
      if ('error' in result) throw result.error
      const capacity = await describeCapacityRequirement(c.get('deps'), cloudBaseUrl(c), {
        orgId,
        requestedBytes: result.capacityRequired.requestedBytes,
      })
      if (!capacity.ok) {
        // Paid capacity is optional: the quota is exhausted either way, so a
        // store that is unbound or unreachable falls back to the 422 contract.
        // A Cloud failure is logged rather than shown to the uploader.
        if (capacity.error.meta.reason !== 'QUOTA_STORE_BINDING_MISSING') {
          const detail = capacity.error.meta.diagnostics?.message ?? capacity.error.message
          console.error(`objects.capacity_offer_lookup_failed error=${detail}`)
        }
        throw quotaExceeded()
      }
      if (capacity.value.offers.length === 0) throw quotaExceeded()
      const requestHash = await createCapacityRequestHash(orgId, input)
      c.header('Vary', 'Accept-Language', { append: true })
      return c.json(
        {
          ...buildErrorBody(402, localizeMessage(CAPACITY_REQUIRED_MESSAGE, requestLanguage(c.req.raw)), {
            reason: 'CAPACITY_REQUIRED',
            status: 'RESOURCE_EXHAUSTED',
          }),
          requestHash,
          requestedBytes: capacity.value.requestedBytes,
          usedBytes: capacity.value.usedBytes,
          quotaBytes: capacity.value.quotaBytes,
          offers: capacity.value.offers,
        },
        402,
      )
    }
    const matter = matterDTO(result.matter)
    if ('upload' in result) return c.json({ ...matter, upload: result.upload }, 201)
    return c.json(matter, 201)
  })
  .openapi(presignPartsRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw new ObjectUploadSessionError('not_found')
    const objectId = c.req.valid('param').id
    const uploadSessionId = c.req.valid('param').uploadSessionId
    const fill = await listFillOf(c)
    if (fill) {
      const parts = await presignFillParts(c.get('deps'), fill, {
        objectId,
        sessionId: uploadSessionId,
        partNumbers: c.req.valid('json').partNumbers,
      })
      return c.json(parts, 200)
    }
    await authorizeUploadSessionControl(c, orgId, objectId, { uploadSessionId })
    const result = await presignUploadSessionParts(c.get('deps'), {
      orgId,
      objectId,
      sessionId: uploadSessionId,
      partNumbers: c.req.valid('json').partNumbers,
    })
    return c.json(result, 200)
  })
  // Finalize the upload (draft → live). The client has PUT every slice and read
  // its ETag; the server HEADs (single PutObject) or CompleteMultipartUpload,
  // then activates the draft. NameConflictError / StorageQuotaExceededError thrown
  // by the activation propagate to onError (409 / 422).
  .openapi(completionsRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw new ObjectUploadSessionError('not_found')
    const objectId = c.req.valid('param').id
    const uploadSessionId = c.req.valid('param').uploadSessionId
    const fill = await listFillOf(c)
    if (fill) {
      const matter = await completeFillUpload(c.get('deps'), fill, {
        objectId,
        sessionId: uploadSessionId,
        parts: c.req.valid('json').parts,
      })
      return c.json(matterDTO(matter), 200)
    }
    await authorizeUploadSessionControl(c, orgId, objectId, { uploadSessionId })

    const result = await completeUpload(c.get('deps'), {
      orgId,
      objectId,
      sessionId: uploadSessionId,
      parts: c.req.valid('json').parts,
      actorId: actorId(c),
    })
    if (!result.ok) {
      if ('error' in result) throw result.error // quota exceeded
      throw new ObjectUploadSessionError('not_found') // draft gone
    }
    return c.json(matterDTO(result.matter), 200)
  })
  .openapi(abortUploadRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw new ObjectUploadSessionError('not_found')
    const objectId = c.req.valid('param').id
    const uploadSessionId = c.req.valid('param').uploadSessionId
    const fill = await listFillOf(c)
    if (fill) {
      await abortFillUpload(c.get('deps'), fill, { objectId, sessionId: uploadSessionId })
      return c.body(null, 204)
    }
    await authorizeUploadSessionControl(c, orgId, objectId, { uploadSessionId })
    await abortUpload(c.get('deps'), {
      orgId,
      objectId,
      sessionId: uploadSessionId,
      actorId: actorId(c),
      strictStorageCleanup: c.req.valid('query').strictStorageCleanup !== undefined,
    })
    return c.body(null, 204)
  })
  .openapi(getObjectRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')

    const result = await getObject(c.get('deps'), {
      orgId,
      objectId: c.req.valid('param').id,
      cloudBaseUrl: cloudBaseUrl(c),
    })
    if (result.ok) {
      if ('downloadUrl' in result) {
        await recordDownloadIssued(
          c.get('deps'),
          transferAuditActor(c.get('principal')),
          'object_download',
          {
            orgId,
            targetType: 'file',
            targetId: result.matter.id,
            targetName: result.matter.name,
            bytes: result.receipt.bytes,
            source: 'object_download',
            metadata: { matterId: result.matter.id, storageId: result.receipt.storageId },
          },
          result.receipt.trafficEventId,
        )
        return c.json({ ...matterDTO(result.matter), downloadUrl: result.downloadUrl }, 200)
      }
      return c.json(matterDTO(result.matter), 200)
    }
    throw result.error
  })
  .openapi(patchObjectRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')
    const result = await updateObject(c.get('deps'), {
      orgId,
      objectId: c.req.valid('param').id,
      input: c.req.valid('json'),
    })
    if (!result.ok) throw result.error
    return c.json(matterDTO(result.matter), 200)
  })
  // Soft delete: move a live object to trash. Permanent removal is
  // DELETE /trash/objects/{id}; discarding a draft is DELETE /{id}/uploads/{sid}.
  .openapi(deleteObjectRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')
    const objectId = c.req.valid('param').id
    const principal = c.get('principal')
    const fill = await listFillOf(c)
    if (fill) {
      await deleteFillEntry(c.get('deps'), fill, objectId)
      return c.body(null, 204)
    }
    const result =
      principal?.kind === 'download-task-upload'
        ? await deleteTaskUploadFile(c.get('deps'), {
            orgId,
            objectId,
            taskId: principal.taskId,
            downloaderId: principal.downloaderId,
          })
        : await trashObject(c.get('deps'), { orgId, objectId })
    if (!result.ok) throw result.error
    return c.body(null, 204)
  })
  .openapi(copyObjectRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')

    const body = c.req.valid('json')
    const result = await copyObject(c.get('deps'), {
      orgId,
      userId: c.get('userId')!,
      actor: objectActor(c),
      input: { copyFrom: c.req.valid('param').id, parent: body.parent, onConflict: body.onConflict },
    })
    if (!result.ok) throw result.error
    return c.json(matterDTO(result.matter), 201)
  })
  .openapi(transferObjectRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')
    if (boundWorkspaceOrgId(c.get('authzContext'))) throw forbidden()

    const result = await transferObject(c.get('deps'), {
      orgId,
      userId: c.get('userId')!,
      actor: objectActor(c),
      objectId: c.req.valid('param').id,
      input: c.req.valid('json'),
    })
    if (!result.ok) throw result.error
    return c.json(
      {
        saved: result.result.saved.map(matterDTO),
        skipped: result.result.skipped,
        sourceDeleted: result.result.sourceDeleted,
      },
      201,
    )
  })
  .openapi(getMediaMetadataRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')
    return c.json(await getMediaMetadata(c.get('deps'), { orgId, objectId: c.req.valid('param').id }), 200)
  })
  .openapi(putMediaMetadataRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')
    const principal = c.get('principal')
    const objectId = c.req.valid('param').id
    const media = c.req.valid('json')
    if (principal?.kind !== 'download-task-upload') {
      await setEditorMediaMetadata(c.get('deps'), { orgId, objectId, media })
      return c.json(media, 200)
    }
    const fill = await listFillOf(c)
    if (fill) {
      await setFillMedia(c.get('deps'), fill, { objectId, media })
      return c.json(media, 200)
    }
    await setTaskMediaMetadata(c.get('deps'), {
      orgId,
      objectId,
      writer: {
        taskId: principal.taskId,
        downloaderId: principal.downloaderId,
        targetFolder: principal.targetFolder,
      },
      media,
    })
    return c.json(media, 200)
  })
  .openapi(deleteMediaMetadataRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')
    await clearMediaMetadata(c.get('deps'), { orgId, objectId: c.req.valid('param').id })
    return c.body(null, 204)
  })

export default objects
