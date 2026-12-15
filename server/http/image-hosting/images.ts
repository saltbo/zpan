import { z } from '@hono/zod-openapi'
import { AuthorizationScope } from '@shared/authorization'
import { IMAGE_UPLOAD_FORMATS, IMAGE_UPLOAD_TYPE_MESSAGE } from '@shared/image-hosting'
import { imageTokenSchema, opaqueIdSchema } from '@shared/schemas'
import { generateToken } from '../../../shared/ids'
import {
  ALLOWED_IMAGE_MIMES,
  createIhostImageSchema,
  ErrorReason,
  listIhostImagesSchema,
  MAX_IMAGE_SIZE,
} from '../../../shared/schemas'
import { buildImageUrl, validatePath } from '../../domain/image-hosting'
import { mapDomainError } from '../../lib/http-errors'
import { mimeToExt } from '../../lib/mime-utils'
import { authorize } from '../../middleware/authz'
import {
  confirmImageHosting,
  getImageHosting,
  listImageHostings,
  presignImageHostingUpload,
  removeImageHosting,
  requireImageHostingEnabled,
  uploadImageHosting,
} from '../../usecases/image-hosting/images'
import {
  AppError,
  badRequest,
  type ImageHostingRecord,
  msg,
  notFound,
  textMessage,
  unauthorized,
  unsupportedMediaType,
} from '../../usecases/ports'
import { authRoute, errorResponse, jsonBody, jsonContent } from '../openapi'
import {
  createdAtIdCursorCodec,
  decodeOptionalPageToken,
  encodeNextPageToken,
  pageQueryFingerprint,
} from '../page-token'
import { createRouter, validationError } from '../router'

// The stored image's wire shape — timestamps as ISO strings (the record carries
// them as Date).
const imageHostingSchema = z
  .object({
    id: opaqueIdSchema,
    orgId: opaqueIdSchema,
    token: imageTokenSchema,
    path: z.string(),
    url: z.string(),
    storageId: opaqueIdSchema,
    storageKey: z.string(),
    size: z.number().int(),
    mime: z.string(),
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
    status: z.string(),
    accessCount: z.number().int(),
    lastAccessedAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi('ImageHosting')

type ImageHostingDTO = z.infer<typeof imageHostingSchema>

function toImageHostingDTO(
  r: ImageHostingRecord,
  config: { customDomain: string | null; domainVerifiedAt: Date | null },
  origin: string,
): ImageHostingDTO {
  const tokenUrl = `${origin}/r/${r.token}.${mimeToExt(r.mime)}`
  return {
    ...r,
    url: buildImageUrl(config, r.path, tokenUrl),
    lastAccessedAt: r.lastAccessedAt ? r.lastAccessedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
  }
}

const imageDraftSchema = z
  .object({
    id: opaqueIdSchema,
    token: imageTokenSchema,
    path: z.string(),
    uploadUrl: z.string(),
    storageKey: z.string(),
  })
  .openapi('ImageHostingDraft')

const imageListSchema = z
  .object({ items: z.array(imageHostingSchema), nextPageToken: z.string().nullable() })
  .openapi('ImageHostingList')

// Derive a storage path from the upload's filename, falling back to a random name.
function deriveDefaultPath(filename: string, mime: string): string {
  if (!filename || filename === 'blob') return `image-${generateToken(9)}.${mimeToExt(mime)}`
  return filename.replace(/[/\\]/g, '_')
}

// Detect image MIME type from the first few bytes (magic numbers).
function detectMimeFromBytes(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return 'image/webp'
  return null
}

const presignRoute = authRoute(
  { scopes: [AuthorizationScope.IMAGES_CREATE], minTeamRole: 'editor' },
  {
    operationId: 'presignImageHostingUpload',
    summary: 'Presign an image upload',
    tags: ['Image Hosting'],
    method: 'post',
    path: '/images/presign',
    request: jsonBody(createIhostImageSchema),
    responses: {
      201: jsonContent(imageDraftSchema, 'Image upload draft'),
      400: errorResponse('No active organization or invalid path'),
      403: errorResponse('Image hosting not enabled'),
      413: errorResponse('File too large'),
      503: errorResponse('No storage configured'),
    },
  },
)

const listRoute = authRoute(
  { scopes: [AuthorizationScope.IMAGES_READ], minTeamRole: 'viewer' },
  {
    operationId: 'listImageHostings',
    summary: 'List hosted images',
    tags: ['Image Hosting'],
    method: 'get',
    path: '/images',
    request: { query: listIhostImagesSchema },
    responses: {
      200: jsonContent(imageListSchema, 'Hosted images'),
      400: errorResponse('No active organization'),
      403: errorResponse('Image hosting not enabled'),
    },
  },
)

const getRoute = authRoute(
  { scopes: [AuthorizationScope.IMAGES_READ], minTeamRole: 'viewer' },
  {
    operationId: 'getImageHosting',
    summary: 'Get a hosted image',
    tags: ['Image Hosting'],
    method: 'get',
    path: '/images/{id}',
    request: { params: z.object({ id: opaqueIdSchema }) },
    responses: {
      200: jsonContent(imageHostingSchema, 'Hosted image'),
      400: errorResponse('No active organization'),
      403: errorResponse('Image hosting not enabled'),
      404: errorResponse('Not found'),
    },
  },
)

const confirmRoute = authRoute(
  { scopes: [AuthorizationScope.IMAGES_UPDATE], minTeamRole: 'editor' },
  {
    operationId: 'confirmImageHosting',
    summary: 'Confirm an uploaded image',
    tags: ['Image Hosting'],
    method: 'put',
    path: '/images/{id}/status',
    request: { params: z.object({ id: opaqueIdSchema }) },
    responses: {
      200: jsonContent(imageHostingSchema, 'Confirmed image'),
      400: errorResponse('No active organization'),
      403: errorResponse('Image hosting not enabled'),
      404: errorResponse('Not found or not in draft status'),
      422: errorResponse('Quota exceeded'),
    },
  },
)

const deleteRoute = authRoute(
  { scopes: [AuthorizationScope.IMAGES_DELETE], minTeamRole: 'editor' },
  {
    operationId: 'deleteImageHosting',
    summary: 'Delete a hosted image',
    tags: ['Image Hosting'],
    method: 'delete',
    path: '/images/{id}',
    request: { params: z.object({ id: opaqueIdSchema }) },
    responses: {
      204: { description: 'Deleted' },
      400: errorResponse('No active organization'),
      403: errorResponse('Image hosting not enabled'),
      404: errorResponse('Not found'),
    },
  },
)

const app = createRouter()

// POST /images — external-tool upload endpoint (PicGo/ShareX multipart, uPic JSON
// base64). Tool-oriented and not RESTful, so it stays a plain route, excluded from
// the OpenAPI document / SDK. Registered as a statement so the `.openapi()` chain
// below keeps its typing.
app.post('/images', authorize({ scopes: [AuthorizationScope.IMAGES_UPLOAD] }), async (c) => {
  const orgId = c.get('orgId')
  if (!orgId) throw unauthorized()

  const contentType = c.req.header('Content-Type') ?? ''
  const enabled = await requireImageHostingEnabled(c.get('deps'), orgId)
  if (!enabled.ok) throw enabled.error
  const config = enabled.config

  let fileBytes: Uint8Array
  let fileName: string
  let fileMime: string
  let explicitPath: string | null = null

  if (contentType.includes('application/json')) {
    let body: Record<string, unknown>
    try {
      body = (await c.req.json()) as Record<string, unknown>
    } catch {
      throw badRequest('Invalid JSON body')
    }
    const b64 = body.file
    if (typeof b64 !== 'string' || !b64) throw badRequest('file field (base64 string) is required')
    try {
      fileBytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))
    } catch {
      throw badRequest('Invalid base64 in file field')
    }
    fileName = typeof body.filename === 'string' && body.filename ? body.filename : 'upload'
    fileMime = detectMimeFromBytes(fileBytes) || 'application/octet-stream'
    if (typeof body.path === 'string' && body.path) explicitPath = body.path
  } else if (contentType.includes('multipart/form-data')) {
    const contentLength = Number(c.req.header('Content-Length') ?? '0')
    if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_SIZE)
      throw new AppError(413, 'File exceeds the maximum allowed size', {
        reason: ErrorReason.PAYLOAD_TOO_LARGE,
        metadata: { maxBytes: String(MAX_IMAGE_SIZE) },
      })
    const formData = await c.req.formData()
    const file = formData.get('file')
    if (!(file instanceof File)) throw badRequest('file field is required')
    fileBytes = new Uint8Array(await file.arrayBuffer())
    fileName = file.name || 'upload'
    fileMime = file.type || ''
    const pathParam = formData.get('path')
    if (typeof pathParam === 'string' && pathParam) explicitPath = pathParam
  } else {
    throw unsupportedMediaType('Unsupported Content-Type. Use multipart/form-data or application/json with base64.')
  }

  if (fileBytes.byteLength > MAX_IMAGE_SIZE)
    throw new AppError(413, 'File exceeds the maximum allowed size', {
      reason: ErrorReason.PAYLOAD_TOO_LARGE,
      metadata: { maxBytes: String(MAX_IMAGE_SIZE) },
    })

  let mime = fileMime
  if (!mime || mime === 'application/octet-stream') mime = detectMimeFromBytes(fileBytes) || ''
  if (!mime || mime === 'application/octet-stream') {
    const ext = fileName.split('.').pop()?.toLowerCase()
    const extMap: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
    }
    mime = (ext && extMap[ext]) || mime || 'application/octet-stream'
  }
  if (mime === 'image/svg+xml') throw unsupportedMediaType('SVG images are not allowed')
  if (!(ALLOWED_IMAGE_MIMES as readonly string[]).includes(mime))
    throw new AppError(415, 'Unsupported media type', {
      reason: ErrorReason.UNSUPPORTED_MEDIA_TYPE,
      metadata: { allowedTypes: ALLOWED_IMAGE_MIMES.join(',') },
    })

  const requestedPath = explicitPath || deriveDefaultPath(fileName, mime)
  const pathErr = validatePath(requestedPath)
  if (pathErr) throw badRequest(textMessage(`${pathErr.error}: ${pathErr.detail}`))

  try {
    const result = await uploadImageHosting(c.get('deps'), {
      orgId,
      path: requestedPath,
      mime: mime as (typeof ALLOWED_IMAGE_MIMES)[number],
      bytes: fileBytes,
    })
    if (!result.ok) throw result.error
    const row = result.row
    const origin = new URL(c.req.url).origin
    const tokenUrl = `${origin}/r/${row.token}`
    const url = buildImageUrl(config, row.path, tokenUrl)
    return c.json(
      {
        data: {
          url,
          urlAlt: tokenUrl,
          markdown: `![](${url})`,
          html: `<img src="${url}" />`,
          bbcode: `[img]${url}[/img]`,
        },
      },
      201,
    )
  } catch (err) {
    const mapped = mapDomainError(err)
    if (mapped) return c.json(mapped.json, mapped.status)
    throw err
  }
})

const ihost = app
  .openapi(
    presignRoute,
    async (c) => {
      const orgId = c.get('orgId')
      if (!orgId) throw badRequest('No active organization')
      const enabled = await requireImageHostingEnabled(c.get('deps'), orgId)
      if (!enabled.ok) throw enabled.error

      const { path: requestedPath, mime, size } = c.req.valid('json')
      if (size > MAX_IMAGE_SIZE)
        throw new AppError(413, 'File exceeds the maximum allowed size', {
          reason: ErrorReason.PAYLOAD_TOO_LARGE,
          metadata: { maxBytes: String(MAX_IMAGE_SIZE) },
        })
      const pathErr = validatePath(requestedPath)
      if (pathErr) throw badRequest(textMessage(`${pathErr.error}: ${pathErr.detail}`))

      const result = await presignImageHostingUpload(c.get('deps'), { orgId, path: requestedPath, mime, size })
      if (!result.ok) throw result.error
      return c.json(result.result, 201)
    },
    (result) => {
      if (result.success) return undefined

      const error = validationError(result.error.issues)
      if (result.error.issues[0]?.path[0] !== 'mime') throw error
      throw new AppError(
        error.httpStatus,
        msg(IMAGE_UPLOAD_TYPE_MESSAGE.en, { formats: IMAGE_UPLOAD_FORMATS }),
        error.meta,
      )
    },
  )
  .openapi(listRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')
    const enabled = await requireImageHostingEnabled(c.get('deps'), orgId)
    if (!enabled.ok) throw enabled.error

    const { pathPrefix, pageToken, pageSize } = c.req.valid('query')
    const fingerprint = await pageQueryFingerprint({ orgId, pathPrefix: pathPrefix ?? null, pageSize })
    const after = await decodeOptionalPageToken(c.get('platform'), pageToken, {
      query: fingerprint,
      codec: createdAtIdCursorCodec,
    })
    const result = await listImageHostings(c.get('deps'), orgId, { pathPrefix, after, limit: pageSize })
    const origin = new URL(c.req.url).origin
    return c.json(
      {
        items: result.items.map((item) => toImageHostingDTO(item, enabled.config, origin)),
        nextPageToken: await encodeNextPageToken(c.get('platform'), result.nextBoundary, {
          query: fingerprint,
          codec: createdAtIdCursorCodec,
        }),
      },
      200,
    )
  })
  .openapi(getRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')
    const enabled = await requireImageHostingEnabled(c.get('deps'), orgId)
    if (!enabled.ok) throw enabled.error

    const row = await getImageHosting(c.get('deps'), c.req.valid('param').id, orgId)
    if (!row) throw notFound()
    return c.json(toImageHostingDTO(row, enabled.config, new URL(c.req.url).origin), 200)
  })
  .openapi(confirmRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')
    const enabled = await requireImageHostingEnabled(c.get('deps'), orgId)
    if (!enabled.ok) throw enabled.error

    const result = await confirmImageHosting(c.get('deps'), c.req.valid('param').id, orgId)
    if (!result.ok) throw result.error
    return c.json(toImageHostingDTO(result.row, enabled.config, new URL(c.req.url).origin), 200)
  })
  .openapi(deleteRoute, async (c) => {
    const orgId = c.get('orgId')
    if (!orgId) throw badRequest('No active organization')
    const enabled = await requireImageHostingEnabled(c.get('deps'), orgId)
    if (!enabled.ok) throw enabled.error

    const deleted = await removeImageHosting(c.get('deps'), c.req.valid('param').id, orgId)
    if (!deleted) throw notFound()
    return c.body(null, 204)
  })

export default ihost
