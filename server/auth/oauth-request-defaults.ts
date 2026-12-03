import { isOAuthBrokerClient, requestsOAuthApiScope, WORKSPACE_AUTHORIZATION_DETAIL_TYPE } from '../../shared/oauth'

/**
 * A generic OAuth client sends neither RFC 8707 `resource` nor RFC 9396 `authorization_details`. When an
 * authorization request asks for a ZPan API scope, default them to the API and to one workspace the user picks
 * at consent, so the code grant yields a JWT access token for the API. An empty `authorization_details` list
 * counts as absent, since an API token always names its workspace. Sign-in-only requests are left alone.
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
    ...(isEmptyDetails(params.authorization_details)
      ? { authorization_details: JSON.stringify([{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE }]) }
      : {}),
  }
}

/**
 * A client other than a broker holds one connection per workspace, all stored in one consent whose scopes are
 * those of its latest connection. If Better Auth skipped the consent page because an earlier consent covers the
 * request, a connection could combine one workspace with scopes the user granted only for another, or silently
 * reuse a workspace when the user meant to add one. Such a client's API requests therefore always show the
 * consent page, and `prompt=none` cannot be honored: the result is `consent_required`.
 */
export function withWorkspaceConsent<T extends Record<string, unknown>>(
  params: T,
  clientGrantTypes: readonly string[] | undefined,
): { params: T; consentRequired: boolean } {
  if (!clientGrantTypes || isOAuthBrokerClient(clientGrantTypes)) return { params, consentRequired: false }
  if (!requestsWorkspace(params.authorization_details)) return { params, consentRequired: false }
  const prompts = typeof params.prompt === 'string' ? params.prompt.split(/\s+/).filter(Boolean) : []
  if (prompts.includes('none')) return { params, consentRequired: true }
  if (prompts.includes('consent')) return { params, consentRequired: false }
  return { params: { ...params, prompt: [...prompts, 'consent'].join(' ') }, consentRequired: false }
}

function parseDetails(value: unknown): unknown[] | null {
  if (typeof value !== 'string') return null
  try {
    const details = JSON.parse(value) as unknown
    return Array.isArray(details) ? details : null
  } catch {
    return null
  }
}

function isEmptyDetails(value: unknown): boolean {
  return value === undefined || parseDetails(value)?.length === 0
}

function requestsWorkspace(value: unknown): boolean {
  return (
    parseDetails(value)?.some(
      (detail) =>
        Boolean(detail) &&
        typeof detail === 'object' &&
        (detail as Record<string, unknown>).type === WORKSPACE_AUTHORIZATION_DETAIL_TYPE,
    ) ?? false
  )
}
