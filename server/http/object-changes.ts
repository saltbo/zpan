import { z } from '@hono/zod-openapi'
import { AuthorizationScope } from '@shared/authorization'
import { cursorPageQuerySchema, cursorPageSchema, opaqueIdSchema } from '@shared/schemas'
import type { Platform } from '../platform/interface'
import { listObjectChanges, objectChangeResetRequired } from '../usecases/object-changes'
import { badRequest, type ObjectChangeCursor } from '../usecases/ports'
import { RESOURCE_CHANGE_RETENTION_MS } from '../usecases/resource-changes'
import { authRoute, errorResponse, jsonContent } from './openapi'
import { decodePageToken, encodePageToken, pageQueryFingerprint } from './page-token'
import { createRouter } from './router'

const cursorBoundary = z.object({
  after: z.number().int().nonnegative(),
  through: z.number().int().nonnegative().nullable(),
})

const item = z
  .object({
    id: opaqueIdSchema,
    revision: z.string().describe('Opaque revision of this recorded change.'),
    object: z
      .object({
        name: z.string(),
        parent: z.string().describe('Workspace-relative parent path, empty at the root.'),
        kind: z.enum(['file', 'folder']),
      })
      .nullable()
      .describe('Current live object metadata. Null is a tombstone for this ID.'),
  })
  .openapi('ObjectChange')

const page = cursorPageSchema(item, 'ObjectChangePage').extend({
  nextPageToken: z.string().nullable().describe('Continue this bounded replay window with pageToken.'),
  nextCheckpoint: z.string().nullable().describe('Save for the next poll, or take before the initial full walk.'),
})

const route = authRoute(
  { scopes: [AuthorizationScope.OBJECTS_READ], minTeamRole: 'viewer' },
  {
    operationId: 'listObjectChanges',
    summary: 'Checkpoint or list workspace object changes',
    description: [
      'Uses the active workspace for a session or the bound workspace for a credential. Requires workspace-wide `objects:read`.',
      'First call without `pageToken` to get an empty page with a checkpoint. Save it before walking `/api/objects`.',
      'After the walk, pass that checkpoint as `pageToken`. Follow `nextPageToken` until `nextCheckpoint` is returned. Exactly one is non-null.',
      'Apply entries in response order, using the object ID as the key. Folder moves and renames include each live descendant whose parent path changed.',
      'An entry resolves to current live metadata or a tombstone. The same ID can appear more than once.',
      'Save page progress with the corresponding index updates. A retry from the same token can safely reapply upserts and removals.',
      'Tokens expire after seven days. On `410 OBJECT_CHANGE_RESET_REQUIRED`, take a fresh checkpoint and rebuild the index.',
    ].join('\n\n'),
    tags: ['Objects'],
    method: 'get',
    path: '/',
    request: {
      query: cursorPageQuerySchema.extend({
        pageToken: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe('Checkpoint or continuation. Omit to take a checkpoint.'),
      }),
    },
    responses: {
      200: jsonContent(page, 'Checkpoint or page of workspace object changes'),
      400: errorResponse('Invalid page token or query'),
      401: errorResponse('Unauthorized'),
      403: errorResponse('Forbidden'),
      410: errorResponse('OBJECT_CHANGE_RESET_REQUIRED. Take a new checkpoint and perform a full walk.'),
    },
  },
)

async function decodeCursor(platform: Platform, pageToken: string, query: string): Promise<ObjectChangeCursor> {
  const boundary = cursorBoundary.safeParse(
    await decodePageToken(platform, pageToken, { query, onExpired: objectChangeResetRequired }),
  )
  if (!boundary.success || (boundary.data.through !== null && boundary.data.after > boundary.data.through)) {
    throw badRequest('Invalid page token', 'INVALID_PAGE_TOKEN')
  }
  return boundary.data
}

export default createRouter().openapi(route, async (c) => {
  c.header('Cache-Control', 'private, no-store')
  const orgId = c.get('orgId')
  if (!orgId) throw badRequest('No active organization')

  const platform = c.get('platform')
  const { pageToken, pageSize } = c.req.valid('query')
  const query = await pageQueryFingerprint({ orgId, feed: 'object-changes:v1' })
  const cursor = pageToken ? await decodeCursor(platform, pageToken, query) : null
  const {
    items,
    next: { after, through },
  } = await listObjectChanges(c.get('deps'), orgId, cursor, pageSize)
  const token = await encodePageToken(platform, {
    boundary: { after, through },
    query,
    ttlMs: RESOURCE_CHANGE_RETENTION_MS,
  })
  return c.json(
    {
      items: items.map(({ id, sequence, object }) => ({ id, revision: String(sequence), object })),
      nextPageToken: through === null ? null : token,
      nextCheckpoint: through === null ? token : null,
    },
    200,
  )
})
