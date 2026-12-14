import { oauthProviderResourceClient } from '@better-auth/oauth-provider/resource-client'
import {
  AuthorizationScope,
  CANONICAL_AUTHORIZATION_SCOPES,
  isAuthorizationScope,
  permissionScopes,
} from '@shared/authorization'
import { isOAuthBrokerClient, oauthApiAudience } from '@shared/oauth'
import { parseWorkspaceAuthorizationDetails } from '@shared/schemas'
import { createDpopReplayStore } from 'better-auth/oauth2'
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { decodeJwt } from 'jose'
import {
  isDownloaderBootstrapRegistrationRequest,
  isLegacyDownloaderBootstrapSession,
  LEGACY_DOWNLOADER_CLIENT_ID,
  LEGACY_DOWNLOADER_REGISTER_SCOPE,
} from '../domain/legacy-downloader-bootstrap'
import { ApiKeyRateLimitError, AppError, rateLimited, textMessage, unauthorized } from '../usecases/ports'
import { anonymousAuthzContext, type Env } from './platform'

type SessionWithPlugins = {
  user: { id: string; role?: string }
  session: { activeOrganizationId?: string }
}

export const authMiddleware = createMiddleware<Env>(async (c, next) => {
  const authHeader = c.req.raw.headers.get('Authorization')
  if (authHeader?.startsWith('DPoP ')) {
    await authenticateOauthAccessToken(c, 'dpop')
    await next()
    return
  }
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim()
    if (await isOauthAccessTokenFromThisIssuer(c, token)) {
      await authenticateOauthAccessToken(c, 'bearer')
      await next()
      return
    }
    const platform = c.get('platform')
    const deps = c.get('deps')
    const taskUpload = await deps.downloadTokens.resolveTaskUploadToken(platform.db, platform, token)
    if (taskUpload) {
      c.set('principal', { ...taskUpload, kind: 'download-task-upload', authMethod: 'bearer' })
      c.set('authzContext', {
        credential: 'download-task-upload',
        userId: taskUpload.createdByUserId,
        workspace: { mode: 'bound', orgId: taskUpload.orgId },
        grantedScopes: new Set(taskUpload.scopes.filter(isAuthorizationScope)),
        actor: { type: 'device', ref: taskUpload.downloaderId },
        state: { downloaderId: taskUpload.downloaderId, taskId: taskUpload.taskId },
      })
      c.set('userId', null)
      c.set('userRole', null)
      c.set('orgId', taskUpload.orgId)
      await next()
      return
    }
    const downloader = await deps.downloadTokens.resolveDownloaderToken(platform, token)
    if (downloader) {
      c.set('principal', { kind: 'downloader', downloaderId: downloader.downloaderId, authMethod: 'bearer' })
      c.set('authzContext', {
        credential: 'downloader',
        userId: null,
        workspace: { mode: 'none', orgId: null },
        grantedScopes: new Set([
          AuthorizationScope.DOWNLOAD_TASKS_READ,
          AuthorizationScope.DOWNLOAD_TASKS_CANCEL,
          AuthorizationScope.DOWNLOADERS_UPDATE,
        ]),
        actor: { type: 'device', ref: downloader.downloaderId },
        state: {},
      })
      c.set('userId', null)
      c.set('userRole', null)
      c.set('orgId', null)
      await next()
      return
    }
    let apiKey: Awaited<ReturnType<typeof deps.apiKeys.verifyApiKey>>
    try {
      apiKey = await deps.apiKeys.verifyApiKey(c.get('auth'), platform.db, token)
    } catch (error) {
      if (error instanceof ApiKeyRateLimitError) {
        throw rateLimited(
          textMessage(error.message),
          error.retryAfterMs === undefined ? undefined : Math.ceil(error.retryAfterMs / 1000),
        )
      }
      throw error
    }
    if (apiKey) {
      if (await deps.userAdmin.isBanned(apiKey.referenceId)) throw unauthorized('Unauthorized')
      const role = (await deps.userAdmin.getSiteRole(apiKey.referenceId)) ?? undefined
      const orgId = apiKey.scope.mode === 'workspace' ? apiKey.scope.orgId : null
      const userId = apiKey.referenceId
      c.set('principal', {
        kind: 'api-key',
        keyId: apiKey.id,
        configId: apiKey.configId,
        orgId,
        userId,
        scope: apiKey.scope,
        permissions: apiKey.permissions,
        authMethod: 'api-key',
      })
      c.set('authzContext', {
        credential: 'api_key',
        userId,
        workspace: orgId ? { mode: 'bound', orgId } : { mode: 'none', orgId: null },
        grantedScopes: new Set(permissionScopes(apiKey.permissions)),
        actor: { type: 'api_key', ref: apiKey.id },
        state: { configId: apiKey.configId, enabled: true, role },
      })
      c.set('userId', userId)
      c.set('userRole', null)
      c.set('orgId', orgId)
      await next()
      return
    }
    const bootstrap = await deps.downloaderBootstrapCredentials.resolve(platform, token, new Date())
    if (bootstrap) {
      if (await deps.userAdmin.isBanned(bootstrap.userId)) throw unauthorized('Unauthorized')
      const role = (await deps.userAdmin.getSiteRole(bootstrap.userId)) ?? undefined
      c.set('userId', bootstrap.userId)
      c.set('userRole', null)
      c.set('orgId', null)
      c.set('principal', {
        kind: 'downloader-bootstrap',
        userId: bootstrap.userId,
        sessionToken: token,
        scope: LEGACY_DOWNLOADER_REGISTER_SCOPE,
        authMethod: 'bearer',
      })
      c.set('authzContext', {
        credential: 'downloader-bootstrap',
        userId: bootstrap.userId,
        workspace: { mode: 'none', orgId: null },
        grantedScopes: new Set([AuthorizationScope.DOWNLOADERS_CREATE]),
        actor: { type: 'user', ref: bootstrap.userId },
        state: { clientId: LEGACY_DOWNLOADER_CLIENT_ID, scope: LEGACY_DOWNLOADER_REGISTER_SCOPE, role },
      })
      if (!bootstrap.active || !isDownloaderBootstrapRegistrationRequest(c.req.method, c.req.path)) {
        throw unauthorized('Unauthorized')
      }
      await next()
      return
    }
    await next()
    return
  }

  const auth = c.get('auth')
  const result = (await auth.api.getSession({ headers: c.req.raw.headers })) as SessionWithPlugins | null
  if (isLegacyDownloaderBootstrapSession(result?.session)) throw unauthorized('Unauthorized')

  c.set('userId', result?.user?.id ?? null)
  c.set('userRole', result?.user?.role ?? null)

  if (result?.user?.id) {
    const orgId = result.session?.activeOrganizationId ?? (await c.get('deps').org.findPersonalOrg(result.user.id))
    c.set('orgId', orgId)
    c.set('principal', {
      kind: 'user',
      userId: result.user.id,
      role: result.user.role,
      orgId,
      authMethod: authHeader?.startsWith('Bearer ') ? 'bearer' : 'cookie',
    })
    c.set('authzContext', {
      credential: 'session',
      userId: result.user.id,
      workspace: { mode: 'selected', orgId },
      grantedScopes: new Set(CANONICAL_AUTHORIZATION_SCOPES),
      actor: { type: 'user', ref: result.user.id },
      state: { firstParty: true, role: result.user.role },
    })
  } else {
    c.set('orgId', null)
    c.set('principal', null)
    c.set('authzContext', anonymousAuthzContext())
  }

  await next()
})

type OauthAuthMethod = 'bearer' | 'dpop'

/**
 * Authenticates a ZPan OAuth access token for `/api`. A standard client presents it as a Bearer token; a
 * DPoP-bound token (Agent broker, or a client registered with `dpop_bound_access_tokens`) must come with the
 * DPoP scheme and a proof, which the verifier enforces from the token's `cnf` claim. The `act` claim is present
 * only on tokens from the broker's token exchange, and is then required to be complete and audited. A broker
 * (a client registered with the token-exchange grant) reaches `/api` only through that exchange, so its own
 * tokens without `act` are refused.
 */
async function authenticateOauthAccessToken(c: Context<Env>, authMethod: OauthAuthMethod) {
  const auth = c.get('auth')
  const authContext = await auth.$context
  const audience = oauthApiAudience(authContext.baseURL)
  let payload: Awaited<
    ReturnType<ReturnType<ReturnType<typeof oauthProviderResourceClient>['getActions']>['verifyAccessTokenRequest']>
  >
  try {
    payload = await oauthProviderResourceClient(auth)
      .getActions()
      .verifyAccessTokenRequest(c.req.raw, {
        verifyOptions: { audience, issuer: authContext.baseURL },
        dpop: { replayStore: createDpopReplayStore(authContext.internalAdapter) },
      })
  } catch (error) {
    if (isUnauthorizedApiError(error)) throw mapOauthVerificationError(error, audience, authMethod)
    throw error
  }
  const invalid = (diagnostic: string) => invalidOauthToken(audience, diagnostic, authMethod)
  const userId = typeof payload.sub === 'string' ? payload.sub : null
  const orgId = workspaceOrgIdFromClaim(payload.authorization_details)
  const clientId = typeof payload.client_id === 'string' ? payload.client_id : null
  const actorClaims = payload.act === undefined ? null : payload.act
  if (!userId) throw invalid('OAUTH_SUBJECT_MISSING')
  if (!orgId) throw invalid('OAUTH_WORKSPACE_CLAIM_INVALID')
  if (!clientId) throw invalid('OAUTH_CLIENT_ID_MISSING')
  let actor: { subject: string; issuer: string } | null = null
  if (actorClaims !== null) {
    const claims = actorClaims && typeof actorClaims === 'object' ? (actorClaims as Record<string, unknown>) : {}
    if (typeof claims.sub !== 'string') throw invalid('OAUTH_ACTOR_SUBJECT_MISSING')
    if (typeof claims.iss !== 'string') throw invalid('OAUTH_ACTOR_ISSUER_MISSING')
    actor = { subject: claims.sub, issuer: claims.iss }
  }
  if (typeof payload.jti !== 'string') throw invalid('OAUTH_TOKEN_ID_MISSING')
  if (typeof payload.iat !== 'number') throw invalid('OAUTH_TOKEN_ISSUED_AT_MISSING')
  const deps = c.get('deps')
  const db = c.get('platform').db
  if (!actor) {
    const client = await deps.oauth.findClient(db, clientId)
    if (!client || isOAuthBrokerClient(client.grantTypes)) throw invalid('OAUTH_ACTOR_REQUIRED')
  }
  if (await deps.oauth.isJwtAccessTokenRevoked(db, payload.jti)) throw invalid('OAUTH_TOKEN_REVOKED')
  if (await deps.userAdmin.isBanned(userId)) throw invalid('OAUTH_SUBJECT_BANNED')
  const grantActive = await deps.oauth.recordGrantUsage(db, {
    clientId,
    userId,
    workspaceId: orgId,
    ...(typeof payload.zpan_workspace_connection === 'string'
      ? { connectionId: payload.zpan_workspace_connection }
      : {}),
    issuedAt: new Date(payload.iat * 1000),
    now: new Date(),
  })
  if (!grantActive) throw invalid('OAUTH_GRANT_INACTIVE')
  const role = (await deps.userAdmin.getSiteRole(userId)) ?? undefined
  const scopes = typeof payload.scope === 'string' ? payload.scope.split(/\s+/).filter(isAuthorizationScope) : []
  c.set('principal', {
    kind: 'oauth',
    actorIssuer: actor?.issuer ?? null,
    actorSubject: actor?.subject ?? null,
    clientId,
    orgId,
    userId,
    scopes,
    authMethod,
  })
  c.set('authzContext', {
    credential: 'oauth',
    userId,
    workspace: { mode: 'bound', orgId },
    grantedScopes: new Set(scopes),
    actor: actor ? { type: 'oauth', ref: actor.subject, issuer: actor.issuer } : { type: 'oauth', ref: clientId },
    state: { clientId, role },
  })
  c.set('userId', userId)
  c.set('userRole', null)
  c.set('orgId', orgId)
}

/**
 * A Bearer credential is a ZPan OAuth access token when it is a JWT this auth server issued. Other Bearer
 * credentials (API keys, two-part downloader and task-upload tokens, bootstrap session tokens) are not JWTs.
 */
async function isOauthAccessTokenFromThisIssuer(c: Context<Env>, token: string): Promise<boolean> {
  if (token.split('.').length !== 3) return false
  let issuer: unknown
  try {
    issuer = decodeJwt(token).iss
  } catch {
    return false
  }
  return issuer === (await c.get('auth').$context).baseURL
}

function invalidOauthToken(resource: string, diagnostic: string, authMethod: OauthAuthMethod): AppError {
  return new AppError(401, 'Unauthorized', {
    diagnostics: { reason: diagnostic },
    headers: {
      'WWW-Authenticate': `${challengeScheme(authMethod)} error="invalid_token", resource_metadata="${resourceMetadataUrl(resource)}"`,
    },
  })
}

function challengeScheme(authMethod: OauthAuthMethod): string {
  return authMethod === 'dpop' ? 'DPoP' : 'Bearer'
}

export function mapOauthVerificationError(
  error: unknown,
  resource: string,
  authMethod: OauthAuthMethod = 'dpop',
): AppError {
  const candidate = error as Error & {
    body?: Record<string, unknown>
    headers?: HeadersInit
  }
  const description = oauthErrorDescription(candidate)
  const challenge = candidate.headers ? new Headers(candidate.headers).get('WWW-Authenticate') : null
  return new AppError(401, 'Unauthorized', {
    diagnostics: {
      reason: oauthDiagnosticReason(candidate.body?.error, description),
      message: description,
    },
    headers: {
      'WWW-Authenticate':
        challenge ?? `${challengeScheme(authMethod)} resource_metadata="${resourceMetadataUrl(resource)}"`,
    },
  })
}

function oauthErrorDescription(error: Error & { body?: Record<string, unknown> }): string {
  const description = error.body?.error_description
  if (typeof description === 'string' && description.length > 0) return description
  const bodyMessage = error.body?.message
  if (typeof bodyMessage === 'string' && bodyMessage.length > 0) return bodyMessage
  return error.message || 'OAuth access token verification failed'
}

function oauthDiagnosticReason(errorCode: unknown, description: string): string {
  const normalized = description.toLowerCase()
  if (normalized.includes('jti has already been used')) return 'OAUTH_DPOP_REPLAY'
  if (normalized.includes('iat is outside the accepted window')) return 'OAUTH_DPOP_PROOF_TIME_INVALID'
  if (normalized.includes('htu does not match')) return 'OAUTH_DPOP_URI_MISMATCH'
  if (normalized.includes('htm does not match')) return 'OAUTH_DPOP_METHOD_MISMATCH'
  if (normalized.includes('ath does not match')) return 'OAUTH_DPOP_TOKEN_HASH_MISMATCH'
  if (normalized.includes('key does not match the bound token')) return 'OAUTH_DPOP_KEY_MISMATCH'
  if (normalized.includes('proof header is required')) return 'OAUTH_DPOP_PROOF_MISSING'
  if (normalized.includes('token expired')) return 'OAUTH_TOKEN_EXPIRED'
  if (normalized.includes('invalid access token')) return 'OAUTH_TOKEN_INVALID'
  if (normalized.includes('missing authorization header')) return 'OAUTH_CREDENTIAL_MISSING'
  if (normalized.includes('authorization scheme')) return 'OAUTH_AUTHORIZATION_SCHEME_INVALID'
  if (errorCode === 'invalid_dpop_proof') return 'OAUTH_DPOP_PROOF_INVALID'
  if (errorCode === 'invalid_token') return 'OAUTH_TOKEN_INVALID'
  return 'OAUTH_TOKEN_VERIFICATION_FAILED'
}

function resourceMetadataUrl(resource: string): string {
  return new URL('/.well-known/oauth-protected-resource/api', resource).toString()
}

function isUnauthorizedApiError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { status?: unknown; statusCode?: unknown }
  return candidate.status === 'UNAUTHORIZED' || candidate.status === 401 || candidate.statusCode === 401
}

function workspaceOrgIdFromClaim(value: unknown): string | null {
  try {
    const details = parseWorkspaceAuthorizationDetails(value)
    return details.length === 1 ? (details[0].identifier ?? null) : null
  } catch {
    return null
  }
}
