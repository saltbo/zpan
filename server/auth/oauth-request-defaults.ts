import { requestsOAuthApiScope, WORKSPACE_AUTHORIZATION_DETAIL_TYPE } from '../../shared/oauth'

/**
 * A generic OAuth client sends neither RFC 8707 `resource` nor RFC 9396 `authorization_details`. When an
 * authorization request asks for a ZPan API scope, default them to the API and to one workspace the user picks
 * at consent, so the code grant yields a JWT access token for the API. Sign-in-only requests are left alone.
 */
export function withApiAuthorizationDefaults<T extends Record<string, unknown>>(
  params: T,
  resourceAudience: string | undefined,
): T {
  const scope = typeof params.scope === 'string' ? params.scope : undefined
  if (!resourceAudience || !requestsOAuthApiScope(scope)) return params
  return {
    ...params,
    ...(params.resource === undefined ? { resource: resourceAudience } : {}),
    ...(params.authorization_details === undefined
      ? { authorization_details: JSON.stringify([{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE }]) }
      : {}),
  }
}
