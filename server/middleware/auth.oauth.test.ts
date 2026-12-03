import { AuthorizationScope } from '@shared/authorization'
import { WORKSPACE_AUTHORIZATION_DETAIL_TYPE } from '@shared/oauth'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AppError } from '../usecases/ports'
import { authMiddleware, mapOauthVerificationError } from './auth'
import type { Env } from './platform'

const verifyAccessTokenRequest = vi.hoisted(() => vi.fn())
const isJwtAccessTokenRevoked = vi.fn()
const recordGrantUsage = vi.fn()
const findClient = vi.fn()
const isBanned = vi.fn()
const getSiteRole = vi.fn()
const resolveTaskUploadToken = vi.fn()
const verifyApiKey = vi.fn()

vi.mock('@better-auth/oauth-provider/resource-client', () => ({
  oauthProviderResourceClient: () => ({
    getActions: () => ({ verifyAccessTokenRequest }),
  }),
}))

function createApp() {
  const app = new Hono<Env>()
  const errors: unknown[] = []
  app.onError((error) => {
    errors.push(error)
    const status = (error instanceof AppError ? error.httpStatus : 500) as ContentfulStatusCode
    return new Response(JSON.stringify({ message: error.message }), {
      status,
      headers: { 'Content-Type': 'application/json', ...(error instanceof AppError ? error.meta.headers : {}) },
    })
  })
  app.use('*', async (c, next) => {
    c.set('auth', {
      $context: Promise.resolve({ baseURL: 'https://files.example', internalAdapter: {} }),
    } as never)
    c.set('platform', { db: {} } as never)
    c.set('deps', {
      oauth: { findClient, isJwtAccessTokenRevoked, recordGrantUsage },
      userAdmin: { isBanned, getSiteRole },
      downloadTokens: { resolveTaskUploadToken, resolveDownloaderToken: vi.fn(async () => null) },
      apiKeys: { verifyApiKey },
      downloaderBootstrapCredentials: { resolve: vi.fn(async () => null) },
    } as never)
    await next()
  })
  app.use('*', authMiddleware)
  app.get('/api/test', (c) => c.json({ ok: true, principal: c.get('principal') }))
  return { app, errors }
}

describe('OAuth authentication middleware', () => {
  beforeEach(() => {
    verifyAccessTokenRequest.mockReset()
    isJwtAccessTokenRevoked.mockReset().mockResolvedValue(false)
    recordGrantUsage.mockReset().mockResolvedValue(true)
    findClient.mockReset().mockResolvedValue({ clientId: 'client-1', grantTypes: ['authorization_code'] })
    isBanned.mockReset().mockResolvedValue(false)
    getSiteRole.mockReset().mockResolvedValue('user')
    resolveTaskUploadToken.mockReset().mockResolvedValue(null)
    verifyApiKey.mockReset().mockResolvedValue(null)
  })

  it('authenticates a Bearer JWT from this issuer as an OAuth token without an actor', async () => {
    const { act: _act, ...standardPayload } = validPayload()
    verifyAccessTokenRequest.mockResolvedValue(standardPayload)

    const { app } = createApp()
    const response = await app.request('https://files.example/api/test', {
      headers: { Authorization: `Bearer ${unsignedJwt({ iss: 'https://files.example' })}` },
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      principal: {
        kind: 'oauth',
        authMethod: 'bearer',
        clientId: 'client-1',
        orgId: 'workspace-1',
        actorSubject: null,
        actorIssuer: null,
      },
    })
    expect(verifyAccessTokenRequest).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({
        verifyOptions: { audience: 'https://files.example/api', issuer: 'https://files.example' },
      }),
    )
    expect(resolveTaskUploadToken).not.toHaveBeenCalled()
    expect(recordGrantUsage).toHaveBeenCalledWith({}, expect.objectContaining({ workspaceId: 'workspace-1' }))
  })

  it('leaves other Bearer credentials to their own verifiers', async () => {
    const { app } = createApp()
    const foreign = await app.request('https://files.example/api/test', {
      headers: { Authorization: `Bearer ${unsignedJwt({ iss: 'https://elsewhere.example' })}` },
    })
    const apiKey = await app.request('https://files.example/api/test', {
      headers: { Authorization: 'Bearer zpanApiKey1234567890' },
    })

    expect(foreign.status).toBe(200)
    expect(apiKey.status).toBe(200)
    expect(verifyAccessTokenRequest).not.toHaveBeenCalled()
    expect(verifyApiKey).toHaveBeenCalledTimes(2)
  })

  it('answers a rejected Bearer OAuth token with a Bearer challenge', async () => {
    verifyAccessTokenRequest.mockResolvedValue({ ...validPayload(), authorization_details: [] })

    const { app, errors } = createApp()
    const response = await app.request('https://files.example/api/test', {
      headers: { Authorization: `Bearer ${unsignedJwt({ iss: 'https://files.example' })}` },
    })

    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toMatch(/^Bearer error="invalid_token"/)
    expect((errors[0] as AppError).meta.diagnostics?.reason).toBe('OAUTH_WORKSPACE_CLAIM_INVALID')
  })

  it('refuses a token without an actor from a client registered with the token-exchange grant', async () => {
    const { act: _act, ...subjectPayload } = validPayload()
    verifyAccessTokenRequest.mockResolvedValue(subjectPayload)
    findClient.mockResolvedValue({
      clientId: 'client-1',
      grantTypes: ['authorization_code', 'urn:ietf:params:oauth:grant-type:token-exchange'],
    })

    const { app, errors } = createApp()
    const response = await app.request('https://files.example/api/test', {
      headers: { Authorization: `Bearer ${unsignedJwt({ iss: 'https://files.example' })}` },
    })

    expect(response.status).toBe(401)
    expect((errors[0] as AppError).meta.diagnostics?.reason).toBe('OAUTH_ACTOR_REQUIRED')
    expect(recordGrantUsage).not.toHaveBeenCalled()
  })

  it('requires a complete actor when the token carries one', async () => {
    verifyAccessTokenRequest.mockResolvedValue({ ...validPayload(), act: { sub: 'agent-1' } })

    const { app, errors } = createApp()
    const response = await app.request('https://files.example/api/test', {
      headers: { Authorization: 'DPoP access-token', DPoP: 'proof' },
    })

    expect(response.status).toBe(401)
    expect((errors[0] as AppError).meta.diagnostics?.reason).toBe('OAUTH_ACTOR_ISSUER_MISSING')
  })

  it('records the matching grant when a DPoP token authenticates successfully', async () => {
    verifyAccessTokenRequest.mockResolvedValue(validPayload())

    const { app } = createApp()
    const response = await app.request('https://files.example/api/test', {
      headers: { Authorization: 'DPoP access-token', DPoP: 'proof' },
    })

    expect(response.status).toBe(200)
    expect(recordGrantUsage).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        clientId: 'client-1',
        userId: 'user-1',
        workspaceId: 'workspace-1',
        issuedAt: new Date(1_790_000_000 * 1000),
        now: expect.any(Date),
      }),
    )
  })

  it('rejects a valid token when its grant is no longer active', async () => {
    verifyAccessTokenRequest.mockResolvedValue(validPayload())
    recordGrantUsage.mockResolvedValue(false)

    const { app, errors } = createApp()
    const response = await app.request('https://files.example/api/test', {
      headers: { Authorization: 'DPoP access-token', DPoP: 'proof' },
    })

    expect(response.status).toBe(401)
    expect((errors[0] as AppError).meta.diagnostics?.reason).toBe('OAUTH_GRANT_INACTIVE')
  })

  it('rejects malformed workspace authorization details in an otherwise shaped token', async () => {
    verifyAccessTokenRequest.mockResolvedValue({
      sub: 'user-1',
      client_id: 'client-1',
      act: { sub: 'agent-1', iss: 'https://agent.example' },
      authorization_details: 'not-json',
    })

    const { app, errors } = createApp()
    const response = await app.request('https://files.example/api/test', {
      headers: { Authorization: 'DPoP access-token', DPoP: 'proof' },
    })
    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toContain('error="invalid_token"')
    await expect(response.json()).resolves.toEqual({ message: 'Unauthorized' })
    expect(errors[0]).toBeInstanceOf(AppError)
    expect((errors[0] as AppError).meta.diagnostics?.reason).toBe('OAUTH_WORKSPACE_CLAIM_INVALID')
  })

  it('preserves the standards-based verifier challenge and records a server-only DPoP diagnosis', () => {
    const mapped = mapOauthVerificationError(
      {
        status: 'UNAUTHORIZED',
        statusCode: 401,
        body: {
          error: 'invalid_dpop_proof',
          error_description: 'DPoP proof jti has already been used',
        },
        headers: {
          'WWW-Authenticate': 'DPoP error="invalid_dpop_proof", algs="ES256 EdDSA"',
        },
      },
      'https://files.example/api',
    )

    expect(mapped.httpStatus).toBe(401)
    expect(mapped.message).toBe('Unauthorized')
    expect(mapped.meta.headers?.['WWW-Authenticate']).toBe('DPoP error="invalid_dpop_proof", algs="ES256 EdDSA"')
    expect(mapped.meta.diagnostics).toEqual({
      reason: 'OAUTH_DPOP_REPLAY',
      message: 'DPoP proof jti has already been used',
    })
  })
})

function unsignedJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'EdDSA', typ: 'JWT' })}.${encode(payload)}.signature`
}

function validPayload() {
  return {
    sub: 'user-1',
    client_id: 'client-1',
    act: { sub: 'agent-1', iss: 'https://agent.example' },
    authorization_details: [{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: 'workspace-1' }],
    jti: 'token-1',
    iat: 1_790_000_000,
    scope: AuthorizationScope.OBJECTS_READ,
  }
}
