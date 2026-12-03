import { isOAuthBrokerClient, requestsOAuthApiScope, WORKSPACE_AUTHORIZATION_DETAIL_TYPE } from '../../shared/oauth'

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

/**
 * A client other than a broker holds one connection per workspace, and each authorization request without a
 * workspace identifier starts a connection the user picks a workspace for. Better Auth would otherwise skip the
 * consent page once any workspace is consented and silently reissue that workspace, so such requests always
 * prompt for consent. `prompt=none` is left alone: the client asked not to show a page.
 */
export function withWorkspacePicker<T extends Record<string, unknown>>(
  params: T,
  clientGrantTypes: readonly string[] | undefined,
): T {
  if (!clientGrantTypes || isOAuthBrokerClient(clientGrantTypes)) return params
  if (!requestsUnidentifiedWorkspace(params.authorization_details)) return params
  const prompts = typeof params.prompt === 'string' ? params.prompt.split(/\s+/).filter(Boolean) : []
  if (prompts.includes('none') || prompts.includes('consent')) return params
  return { ...params, prompt: [...prompts, 'consent'].join(' ') }
}

function requestsUnidentifiedWorkspace(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    const details = JSON.parse(value) as unknown
    return (
      Array.isArray(details) &&
      details.some(
        (detail) =>
          detail &&
          typeof detail === 'object' &&
          (detail as Record<string, unknown>).type === WORKSPACE_AUTHORIZATION_DETAIL_TYPE &&
          !(detail as Record<string, unknown>).identifier,
      )
    )
  } catch {
    return false
  }
}
