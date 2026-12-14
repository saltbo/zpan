import { z } from '@hono/zod-openapi'
import { AuthorizationScope } from '@shared/authorization'
import { WORKSPACE_AUTHORIZATION_DETAIL_TYPE } from '@shared/oauth'
import {
  type OAuthWorkspaceSelection,
  oauthConsentContextSchema,
  oauthConsentResultSchema,
  oauthConsentSubmitSchema,
  oauthGrantListSchema,
  opaqueIdSchema,
} from '@shared/schemas'
import { getOAuthConsentContext } from '../usecases/oauth-consent'
import { listOAuthGrants, revokeOAuthGrant } from '../usecases/oauth-grants'
import { badRequest } from '../usecases/ports'
import { authRoute, errorResponse, jsonBody, jsonContent } from './openapi'
import { createRouter } from './router'

const paramsSchema = z.object({ grantId: opaqueIdSchema })
const consentContextQuerySchema = z.object({ oauthQuery: z.string().min(1) })

const consentContextRoute = authRoute(
  { scopes: [AuthorizationScope.OAUTH_GRANTS_CREATE] },
  {
    operationId: 'getOAuthConsentContext',
    summary: 'Get pending OAuth consent context',
    tags: ['OAuth Apps'],
    method: 'get',
    path: '/oauth-consent',
    request: { query: consentContextQuerySchema },
    responses: {
      200: jsonContent(oauthConsentContextSchema, 'OAuth consent context'),
      400: errorResponse('Invalid OAuth request'),
      403: errorResponse('Workspace access is required'),
    },
  },
)

const consentSubmitRoute = authRoute(
  { scopes: [AuthorizationScope.OAUTH_GRANTS_CREATE] },
  {
    operationId: 'submitOAuthConsent',
    summary: 'Submit OAuth consent decision',
    tags: ['OAuth Apps'],
    method: 'post',
    path: '/oauth-consent',
    request: jsonBody(oauthConsentSubmitSchema),
    responses: {
      200: jsonContent(oauthConsentResultSchema, 'OAuth consent result'),
      400: errorResponse('Invalid OAuth request'),
      403: errorResponse('Workspace access is required'),
    },
  },
)

const listRoute = authRoute(
  { scopes: [AuthorizationScope.OAUTH_GRANTS_READ] },
  {
    operationId: 'listOAuthGrants',
    summary: 'List OAuth grants',
    tags: ['OAuth Apps'],
    method: 'get',
    path: '/oauth-grants',
    responses: {
      200: jsonContent(oauthGrantListSchema, 'OAuth grants'),
    },
  },
)

const revokeRoute = authRoute(
  { scopes: [AuthorizationScope.OAUTH_GRANTS_DELETE] },
  {
    operationId: 'revokeOAuthGrant',
    summary: 'Revoke an OAuth grant',
    tags: ['OAuth Apps'],
    method: 'delete',
    path: '/oauth-grants/{grantId}',
    request: { params: paramsSchema },
    responses: {
      204: { description: 'Revoked' },
      404: errorResponse('OAuth grant not found'),
    },
  },
)

const revokeWorkspaceRoute = authRoute(
  { scopes: [AuthorizationScope.OAUTH_GRANTS_DELETE] },
  {
    operationId: 'deleteOAuthGrantWorkspace',
    summary: 'Revoke one workspace of an OAuth grant',
    tags: ['OAuth Apps'],
    method: 'delete',
    path: '/oauth-grants/{grantId}/workspaces/{workspaceId}',
    request: { params: paramsSchema.extend({ workspaceId: opaqueIdSchema }) },
    responses: {
      204: { description: 'Workspace access revoked' },
      404: errorResponse('OAuth grant or revocable workspace not found'),
    },
  },
)

export const oauthGrants = createRouter()
  .openapi(consentContextRoute, async (c) => {
    const { oauthQuery } = c.req.valid('query')
    const context = await getOAuthConsentContext(c.get('deps'), {
      db: c.get('platform').db,
      userId: c.get('userId')!,
      oauthQuery,
    })
    return c.json(context, 200)
  })
  .openapi(consentSubmitRoute, async (c) => {
    const { accept, oauthQuery, workspaceIds } = c.req.valid('json')
    const context = await getOAuthConsentContext(c.get('deps'), {
      db: c.get('platform').db,
      userId: c.get('userId')!,
      oauthQuery,
    })
    const availableWorkspaceIds = new Set(context.workspaces.map((workspace) => workspace.id))
    if (accept && !isValidWorkspaceSelection(context.workspaceSelection, workspaceIds, availableWorkspaceIds)) {
      throw badRequest('Invalid workspace selection')
    }
    const headers = new Headers(c.req.raw.headers)
    headers.set('content-type', 'application/json')
    headers.delete('content-length')
    const response = await c.get('auth').handler(
      new Request(new URL('/api/auth/oauth2/consent', c.req.url), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          accept,
          oauth_query: oauthQuery,
          ...(context.workspaceSelection === 'none'
            ? {}
            : {
                authorization_details: workspaceIds.map((identifier) => ({
                  type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE,
                  identifier,
                })),
              }),
        }),
      }),
    )
    const body = await response.json().catch(() => null)
    if (!response.ok) return c.json(body ?? { error: response.statusText }, response.status as 400 | 403)
    return c.json(oauthConsentResultSchema.parse(body), 200)
  })
  .openapi(listRoute, async (c) => {
    const result = await listOAuthGrants(c.get('deps'), c.get('platform').db, { userId: c.get('userId')! })
    return c.json(result, 200)
  })
  .openapi(revokeRoute, async (c) => {
    const { grantId } = c.req.valid('param')
    await revokeOAuthGrant(c.get('deps'), c.get('platform').db, {
      userId: c.get('userId')!,
      grantId,
    })
    return c.body(null, 204)
  })
  .openapi(revokeWorkspaceRoute, async (c) => {
    await revokeOAuthGrant(c.get('deps'), c.get('platform').db, {
      userId: c.get('userId')!,
      ...c.req.valid('param'),
    })
    return c.body(null, 204)
  })

function isValidWorkspaceSelection(
  selection: OAuthWorkspaceSelection,
  workspaceIds: string[],
  available: ReadonlySet<string>,
): boolean {
  if (workspaceIds.some((id) => !available.has(id)) || new Set(workspaceIds).size !== workspaceIds.length) return false
  if (selection === 'none') return workspaceIds.length === 0
  if (selection === 'single') return workspaceIds.length === 1
  return workspaceIds.length > 0
}
